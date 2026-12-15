"""GEX data quality: expiry clock floor, IV coverage, net-to-gross regime and the setup gates on them."""
import sys
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from analytics import (MIN_YEARS, chain_summary, gex_coverage, gex_regime, normalize_chain,  # noqa: E402
                       years_to_expiry)
from backtest import chain_from_summary  # noqa: E402
from setups import Context, build_levels, gamma_breakdown  # noqa: E402

IST = ZoneInfo("Asia/Kolkata")
EXPIRY = "15 DEC 2026"
YEAR = 31557600


def ist(day, hour, minute):
    return int(datetime(2026, 12, day, hour, minute, tzinfo=IST).timestamp())


def fyers_chain(spot=25000, iv=None, oi=None):
    """FYERS-shaped chain, strikes 24000–26000; iv/oi map (strike, side) to overrides."""
    legs = [{"option_type": "", "ltp": spot}]
    for strike in range(24000, 26001, 50):
        for side in ("CE", "PE"):
            legs.append({"option_type": side, "strike_price": strike, "symbol": f"NSE:T{strike}{side}",
                         "ltp": 50, "oi": (oi or {}).get((strike, side), 100000), "oich": 0,
                         "greeks": {"iv": (iv or {}).get((strike, side), 13), "gamma": .001, "delta": .5}})
    return {"s": "ok", "data": {"optionsChain": legs}}


class ExpiryClockTest(unittest.TestCase):
    def test_expiry_day_last_hour_is_not_floored_to_an_hour(self):
        self.assertAlmostEqual(years_to_expiry(EXPIRY, ist(15, 15, 0)) * YEAR, 30 * 60, delta=1)
        self.assertAlmostEqual(years_to_expiry(EXPIRY, ist(15, 15, 20)) * YEAR, 10 * 60, delta=1)

    def test_floor_is_five_minutes_and_applies_after_settlement(self):
        self.assertAlmostEqual(years_to_expiry(EXPIRY, ist(15, 15, 28)), MIN_YEARS)
        self.assertAlmostEqual(years_to_expiry(EXPIRY, ist(15, 15, 40)), MIN_YEARS)
        self.assertAlmostEqual(MIN_YEARS * YEAR, 300, delta=1)


class CoverageTest(unittest.TestCase):
    observed = ist(13, 10, 0)

    def coverage(self, **kw):
        return normalize_chain(fyers_chain(**kw), EXPIRY, self.observed)["gex"]["coverage"]

    def test_full_iv_is_full_coverage(self):
        cov = self.coverage()
        self.assertEqual((cov["pct"], cov["ok"], cov["estimated"], cov["leftOut"]), (100.0, True, 0, 0))

    def test_missing_near_the_money_iv_fails(self):
        missing = {(strike, "CE"): 0 for strike in (24950, 25000, 25050)}
        cov = self.coverage(iv=missing)
        self.assertEqual(cov["estimated"], 3)
        self.assertLess(cov["pct"], 98)
        self.assertFalse(cov["ok"])

    def test_missing_deep_iv_barely_counts(self):
        cov = self.coverage(iv={(24000, "PE"): 0, (26000, "CE"): 0})
        self.assertEqual(cov["estimated"], 2)
        self.assertGreater(cov["pct"], 99.9)
        self.assertTrue(cov["ok"])

    def test_out_of_range_iv_is_missing_and_zero_oi_is_ignored(self):
        cov = self.coverage(iv={(25000, "CE"): 900, (25000, "PE"): 0}, oi={(25000, "PE"): 0})
        self.assertEqual(cov["estimated"], 1)
        chain = normalize_chain(fyers_chain(iv={(25000, "CE"): 900}), EXPIRY, self.observed)
        atm = next(p for p in chain["gex"]["profile"] if p["strike"] == 25000)
        self.assertEqual(atm["call"], 0)

    def test_no_donor_iv_leaves_coverage_unknown(self):
        rows = [{"strike": 25000, "ce": {"iv": 0, "oi": 10}, "pe": {"iv": 0, "oi": 10}}]
        cov = gex_coverage(rows, 25000, .01)
        self.assertEqual((cov["pct"], cov["ok"], cov["leftOut"]), (None, False, 2))


class RegimeTest(unittest.TestCase):
    def test_regime_bands(self):
        self.assertEqual(gex_regime(5, 100), (.05, "mixed"))
        self.assertEqual(gex_regime(-30, 100), (.3, "negative"))
        self.assertEqual(gex_regime(30, 100), (.3, "positive"))
        self.assertEqual(gex_regime(0, 0), (None, None))

    def test_chain_and_summary_carry_regime_and_coverage(self):
        chain = normalize_chain(fyers_chain(oi={(s, "PE"): 300000 for s in range(24000, 26001, 50)}),
                                EXPIRY, ist(13, 10, 0))
        self.assertEqual(chain["gex"]["regime"], "negative")
        summary = chain_summary(chain)
        self.assertEqual((summary["regime"], summary["gexCoverage"], summary["gexCoverageOk"]),
                         ("negative", 100.0, True))
        self.assertAlmostEqual(summary["netToGross"], .5, places=2)

    def test_summary_of_an_old_snapshot_measures_coverage_from_rows(self):
        chain = normalize_chain(fyers_chain(), EXPIRY, ist(13, 10, 0))
        for key in ("coverage", "netToGross", "regime"):
            chain["gex"].pop(key)
        summary = chain_summary(chain)
        self.assertEqual(summary["gexCoverage"], 100.0)
        self.assertEqual(summary["regime"], "mixed")    # equal call and put OI nearly cancel


def bars(day, closes):
    start = ist(day, 9, 15)
    out = []
    for i, close in enumerate(closes):
        for minute in range(5):
            out.append({"time": start + (i * 5 + minute) * 60, "open": close, "high": close + 3,
                        "low": close - 3, "close": close, "volume": 1000})
    return out


class SetupGateTest(unittest.TestCase):
    def setUp(self):
        prior = bars(10, [25200 + (i % 4) * 10 for i in range(75)])
        self.spot = prior + bars(11, [25260] * 10 + [25120])
        self.future = [{**bar, "volume": 5000 if bar["time"] >= ist(11, 10, 5) else 1000} for bar in self.spot]
        self.now = ist(11, 10, 10) + 20

    def chain(self, **gex):
        curve = [{"spot": 24000, "net": -5.0}, {"spot": 25200, "net": 0.0}, {"spot": 26500, "net": 5.0}]
        return {"expiry": EXPIRY, "atm": 25100, "rows": [], "analytics": {"atmIv": 13},
                "gex": {"flip": 25200, "curve": curve,
                        "levels": [{"tone": "call", "value": 25500}, {"tone": "put", "value": 24700},
                                   {"tone": "flip", "value": 25200}], **gex}}

    def test_failed_coverage_drops_gex_levels(self):
        bad = build_levels(self.chain(coverage={"ok": False, "pct": 91.0}), 25100, [])
        self.assertEqual(bad, [])
        good = build_levels(self.chain(coverage={"ok": True, "pct": 99.5}), 25100, [])
        self.assertEqual([level["price"] for level in good], [24700, 25200, 25500])
        self.assertEqual(len(build_levels(self.chain(), 25100, [])), 3, "no verdict: not judged")

    def test_breakdown_is_unavailable_on_failed_coverage(self):
        ctx = Context(self.spot, self.future, self.chain(coverage={"ok": False, "pct": 91.0}), None, self.now)
        result = gamma_breakdown(ctx)
        self.assertEqual(result["state"], "unavailable")
        self.assertIn("91.0%", result["summary"])

    def test_breakdown_requires_net_gamma_to_matter(self):
        mixed = gamma_breakdown(Context(self.spot, self.future,
                                        self.chain(netToGross=.04, regime="mixed"), None, self.now))
        check = next(c for c in mixed["checks"] if c["label"] == "Net gamma large enough to matter")
        self.assertFalse(check["ok"])
        self.assertNotEqual(mixed["state"], "ready")
        strong = gamma_breakdown(Context(self.spot, self.future,
                                         self.chain(netToGross=.4, regime="negative"), None, self.now))
        check = next(c for c in strong["checks"] if c["label"] == "Net gamma large enough to matter")
        self.assertTrue(check["ok"])
        old = gamma_breakdown(Context(self.spot, self.future, self.chain(), None, self.now))
        self.assertNotIn("Net gamma large enough to matter", [c["label"] for c in old["checks"]])

    def test_backtest_chain_carries_new_summary_fields_only_when_present(self):
        summary = {"flip": 25200, "callWall": 25500, "putWall": 24700, "atm": 25100, "strikeOi": {},
                   "gexCoverage": 92.0, "gexCoverageOk": False, "netToGross": .05, "regime": "mixed"}
        gex = chain_from_summary(summary, None, EXPIRY)["gex"]
        self.assertEqual(gex["coverage"], {"ok": False, "pct": 92.0})
        self.assertEqual((gex["netToGross"], gex["regime"]), (.05, "mixed"))
        old = chain_from_summary({"flip": 25200, "atm": 25100, "strikeOi": {}}, None, EXPIRY)["gex"]
        self.assertNotIn("coverage", old)
        self.assertNotIn("regime", old)


if __name__ == "__main__":
    unittest.main()
