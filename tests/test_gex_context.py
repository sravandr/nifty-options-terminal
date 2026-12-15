"""Vol drift, the expiry-day expected move and DEX (items around the GEX map)."""
import sys
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from analytics import (anchor_time, atm_iv_at_spot, dex_model, expected_move, intraday_context,  # noqa: E402
                       normalize_chain, straddle_at_spot, vol_drift)
from service import EM_ANCHOR_OK, IV_ANCHOR_OK, Collector  # noqa: E402

IST = ZoneInfo("Asia/Kolkata")


def ist(day, hour, minute):
    return int(datetime(2026, 12, day, hour, minute, tzinfo=IST).timestamp())


def lite(t, spot, ivs=None, quotes=None):
    """A _lite() snapshot, strikes 24800–25200. ivs: strike → (ce_iv, pe_iv); quotes: strike → (ce_bid, ce_ask, pe_bid, pe_ask)."""
    rows = {}
    for strike in range(24800, 25201, 50):
        ce_iv, pe_iv = (ivs or {}).get(strike, (13.0, 13.0))
        quote = (quotes or {}).get(strike, (60.0, 60.5, 50.0, 50.5))
        rows[strike] = (1000, 1000, ce_iv, pe_iv, quote[0], quote[2], 0, 0, *quote)
    return {"t": t, "spot": spot, "atm": min(rows, key=lambda k: abs(k - spot)), "atmIv": 13.0, "rows": rows}


class VolDriftTest(unittest.TestCase):
    def test_atm_iv_is_interpolated_to_spot_and_skips_unusable_sides(self):
        snap = lite(0, 25025, {25000: (12.0, 12.0), 25050: (14.0, 0.0)})
        self.assertAlmostEqual(atm_iv_at_spot(snap), 13.0)
        self.assertAlmostEqual(atm_iv_at_spot(lite(0, 25000, {25000: (12.0, 14.0)})), 13.0)

    def test_too_few_usable_ivs_is_unavailable(self):
        dead = {strike: (0.0, 0.0) for strike in range(24800, 25201, 50)}
        dead[25000] = (13.0, 13.0)
        self.assertIsNone(atm_iv_at_spot(lite(0, 25010, dead)))

    def test_labels_against_a_relative_band(self):
        anchor = lite(ist(11, 9, 45), 25000, {25000: (20.0, 20.0)})
        flat = vol_drift(lite(ist(11, 11, 0), 25000, {25000: (20.9, 20.9)}), anchor)
        self.assertEqual((flat["label"], flat["change"], flat["threshold"]), ("flat", .9, 1.0))
        self.assertEqual(vol_drift(lite(0, 25000, {25000: (21.0, 21.0)}), anchor)["label"], "rising")
        self.assertEqual(vol_drift(lite(0, 25000, {25000: (18.5, 18.5)}), anchor)["label"], "falling")
        low = lite(0, 25000, {25000: (8.0, 8.0)})
        self.assertEqual(vol_drift(lite(0, 25000, {25000: (8.4, 8.4)}), low)["threshold"], .5)
        self.assertIsNone(vol_drift(anchor, None)["label"])


class ExpectedMoveTest(unittest.TestCase):
    def test_straddle_uses_mids_interpolated_to_spot(self):
        quotes = {25000: (60, 61, 50, 51), 25050: (40, 41, 70, 71)}    # straddles 111 and 111 → 111
        move, strikes = straddle_at_spot(lite(0, 25020, quotes=quotes))
        self.assertEqual((round(move, 2), strikes), (111.0, [25000, 25050]))
        quotes = {25000: (60, 61, 50, 51), 25050: (50, 51, 70, 71)}    # 111 and 121 → 115 at 2/5 of the way
        self.assertAlmostEqual(straddle_at_spot(lite(0, 25020, quotes=quotes))[0], 115.0)

    def test_a_wide_or_empty_quote_fails_with_a_reason(self):
        wide = {25000: (40, 61, 50, 51)}
        move, reason = straddle_at_spot(lite(0, 25000, quotes=wide))
        self.assertIsNone(move)
        self.assertIn("25%", reason)
        self.assertIsNone(straddle_at_spot(lite(0, 25000, quotes={25000: (0, 0, 50, 51)}))[0])
        old = lite(0, 25000)
        old["rows"] = {k: v[:8] for k, v in old["rows"].items()}
        self.assertEqual(straddle_at_spot(old), (None, "Snapshot has no bid and ask."))

    def test_band_only_on_expiry_day_and_fixed_at_the_anchor(self):
        anchor = lite(ist(15, 9, 47), 25000, quotes={25000: (60, 61, 50, 51)})
        later = lite(ist(15, 12, 0), 25100, quotes={25100: (30, 31, 20, 21)})
        band = expected_move(later, anchor, "15 DEC 2026")
        self.assertEqual((band["move"], band["low"], band["high"], band["moveNow"], band["at"]),
                         (111.0, 24889.0, 25111.0, 51.0, ist(15, 9, 47)))
        self.assertIsNone(expected_move(later, anchor, "22 DEC 2026"))
        self.assertIn("09:45", expected_move(later, None, "15 DEC 2026")["reason"])

    def test_intraday_context_carries_both(self):
        chain = {"expiry": "15 DEC 2026", "observedAt": ist(15, 12, 0), "spot": 25000, "atm": 25000,
                 "analytics": {"atmIv": 13.0},
                 "rows": [{"strike": k, "ce": {"oi": 1, "iv": 13.0, "ltp": 60, "bid": 60, "ask": 61},
                           "pe": {"oi": 1, "iv": 13.0, "ltp": 50, "bid": 50, "ask": 51}} for k in range(24800, 25201, 50)]}
        anchor = lite(ist(15, 9, 47), 25000)
        result = intraday_context(chain, None, None, iv_anchor=anchor, em_anchor=anchor)
        self.assertEqual(result["volDrift"]["label"], "flat")
        self.assertEqual(result["expectedMove"]["move"], 110.5)

    def test_anchor_clock_and_restart_search(self):
        self.assertEqual(anchor_time(ist(15, 13, 0)), ist(15, 9, 45))
        bad = {"observedAt": ist(15, 9, 46), "spot": 25000, "atm": 25000, "analytics": {},
               "rows": [{"strike": 25000, "ce": {"oi": 1, "iv": 13, "ltp": 60, "bid": 0, "ask": 0},
                         "pe": {"oi": 1, "iv": 13, "ltp": 50, "bid": 50, "ask": 51}}]}
        good = {**bad, "observedAt": ist(15, 9, 49),
                "rows": [{**bad["rows"][0], "ce": {**bad["rows"][0]["ce"], "bid": 60, "ask": 61}}]}
        saved = [bad, good]
        store = SimpleNamespace(session_snapshot=lambda expiry, start, end, latest=False:
                                next((item for item in saved if start <= item["observedAt"] <= end), None))
        fake = SimpleNamespace(store=store)
        found = Collector._find_anchor(fake, "15 DEC 2026", ist(15, 12, 0), ist(15, 15, 30), EM_ANCHOR_OK)
        self.assertEqual(found["t"], ist(15, 9, 49))
        self.assertIsNone(Collector._find_anchor(fake, "15 DEC 2026", ist(15, 9, 40), ist(15, 15, 30), IV_ANCHOR_OK))


class DexTest(unittest.TestCase):
    def fyers(self, ce_oi, pe_oi):
        legs = [{"option_type": "", "ltp": 25000}]
        for strike in range(24500, 25501, 50):
            for side, oi in (("CE", ce_oi), ("PE", pe_oi)):
                legs.append({"option_type": side, "strike_price": strike, "symbol": f"T{strike}{side}", "ltp": 50,
                             "oi": oi, "oich": 0, "greeks": {"iv": 13, "gamma": .001, "delta": .5}})
        return {"s": "ok", "data": {"optionsChain": legs}}

    def test_dex_sizes_each_side_and_nets_them(self):
        dex = normalize_chain(self.fyers(1000, 1000), "15 DEC 2026", ist(11, 10, 0))["gex"]["dex"]
        self.assertGreater(dex["call"], 0)
        self.assertGreater(dex["put"], 0)
        self.assertAlmostEqual(dex["net"], dex["call"] - dex["put"], places=1)
        # Strikes symmetric around spot: call deltas and |put| deltas sum to the same, so net ≈ 0.
        self.assertLess(abs(dex["net"]), .05 * dex["call"])

    def test_an_atm_call_carries_about_half_its_notional(self):
        rows = [{"strike": 25000, "ce": {"oi": 100, "iv": 13}, "pe": {"oi": 0, "iv": 13}}]
        dex = dex_model(rows, 25000, 7 / 365)
        self.assertAlmostEqual(dex["call"] / (100 * 25000), .5, delta=.01)
        self.assertEqual(dex["put"], 0)
        self.assertIsNone(dex_model(rows, 25000, 0))


if __name__ == "__main__":
    unittest.main()
