import sys
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from setups import evaluate_setups, signal_outcome, summarize_signals, _find_box  # noqa: E402
from store import Store  # noqa: E402
import tempfile  # noqa: E402

IST = ZoneInfo("Asia/Kolkata")


def at(day, hour, minute):
    return int(datetime(2026, 11, day, hour, minute, tzinfo=IST).timestamp())


def flat_day(day, low, high, minutes=375, volume=1000):
    """Bars oscillating inside [low, high]; each 5m bar spans most of the band."""
    start, bars = at(day, 9, 15), []
    for i in range(minutes):
        phase = i % 5
        price = low + (high - low) * (0.2, 0.8, 0.5, 0.9, 0.1)[phase]
        bars.append({"time": start + i * 60, "open": price, "high": price + 1, "low": price - 1,
                     "close": price, "volume": volume})
    return bars


def chain(atm=25200, expiry="20 NOV 2026", ce_oi=None, pe_oi=None, intraday=None, iv=15.0, gex=None):
    rows = []
    for strike in range(24600, 25850, 50):
        rows.append({"strike": strike, "ce": {"oi": (ce_oi or {}).get(strike, 1000)},
                     "pe": {"oi": (pe_oi or {}).get(strike, 1000)}})
    return {"expiry": expiry, "atm": atm, "rows": rows, "analytics": {"atmIv": iv},
            "intraday": intraday or {}, "gex": gex or {}}


def direction(**scores):
    keys = ("trend", "vwap", "volume", "opening_range", "expansion")
    return {"factors": [{"key": key, "score": scores.get(key)} for key in keys]}


def by_key(result):
    return {item["key"]: item for item in result["setups"]}


class RangeBreakoutTest(unittest.TestCase):
    def setUp(self):
        self.prior = flat_day(12, 25000, 25150)
        # Today: 09:15–10:29 inside 25200–25230, then a strong 10:30–10:34 bar up to 25275.
        self.today = flat_day(13, 25200, 25230, minutes=75)
        start = at(13, 10, 30)
        for i, close in enumerate((25235, 25245, 25255, 25265, 25274)):
            self.today.append({"time": start + i * 60, "open": close - 8, "high": close + 1, "low": close - 9,
                               "close": close, "volume": 3000})
        self.future = [{**bar, "close": bar["close"] + 40, "high": bar["high"] + 40, "low": bar["low"] + 40,
                        "open": bar["open"] + 40} for bar in self.prior + self.today]
        self.now = at(13, 10, 35) + 20

    def test_compressed_range_breaks_up_with_volume_and_room(self):
        result = evaluate_setups(self.prior + self.today, self.future,
                                 chain(ce_oi={25400: 9e6}, pe_oi={25000: 9e6}), direction(), self.now)
        setup = by_key(result)["range_breakout"]
        self.assertEqual(setup["side"], "CE")
        failed = [check["label"] for check in setup["checks"] if check["ok"] is not True]
        self.assertEqual(failed, [], setup["checks"])
        self.assertEqual(setup["state"], "ready")
        self.assertEqual(setup["at"], at(13, 10, 35))
        self.assertGreater(setup["room"], 100)
        self.assertNotIn(by_key(result)["level_reversal"]["state"], ("ready", "watch"),
                         "a breakout through a level is not a reversal")

    def test_a_strike_wall_just_ahead_blocks_the_buy(self):
        result = evaluate_setups(self.prior + self.today, self.future,
                                 chain(ce_oi={25300: 9e6}), direction(), self.now)
        setup = by_key(result)["range_breakout"]
        room = next(check for check in setup["checks"] if check["label"] == "Room to next level")
        self.assertFalse(room["ok"])
        self.assertEqual(setup["state"], "watch")

    def test_stale_bars_make_every_setup_unavailable(self):
        result = evaluate_setups(self.prior + self.today, self.future, chain(), direction(), self.now + 3600)
        self.assertFalse(result["fresh"])
        self.assertTrue(all(item["state"] == "unavailable" for item in result["setups"]))

    def test_expiry_day_afternoon_fails_the_buyer_window(self):
        today = flat_day(17, 25200, 25230, minutes=270)
        start = at(17, 13, 45)
        for i, close in enumerate((25235, 25245, 25255, 25265, 25274)):
            today.append({"time": start + i * 60, "open": close - 8, "high": close + 1, "low": close - 9,
                          "close": close, "volume": 3000})
        prior = flat_day(16, 25000, 25150)
        setup = by_key(evaluate_setups(prior + today, prior + today, chain(expiry="17 NOV 2026"),
                                       direction(), at(17, 13, 50) + 20))["range_breakout"]
        window = next(check for check in setup["checks"] if check["label"] == "Buyer time window")
        self.assertFalse(window["ok"])
        self.assertIn("Expiry day", window["detail"])

    def test_box_search_stops_at_the_first_wide_bar(self):
        bars = [{"high": 110, "low": 100}] * 8 + [{"high": 104, "low": 101}] * 6
        self.assertEqual(_find_box(bars, 10, 25000)[2], 14)
        self.assertIsNone(_find_box([{"high": 200, "low": 100}] * 8, 10, 25000))


class LevelReversalTest(unittest.TestCase):
    def test_rejection_at_a_call_oi_strike_with_writers_adding(self):
        prior = flat_day(12, 25000, 25150)
        today = flat_day(13, 25230, 25270, minutes=60)
        start = at(13, 10, 15)
        path = [(25270, 25285, 25265, 25282), (25282, 25296, 25278, 25290), (25290, 25298, 25285, 25294),
                (25294, 25297, 25285, 25288), (25288, 25290, 25280, 25284),           # 10:15 bar: tests 25,300
                (25284, 25288, 25279, 25281), (25281, 25283, 25268, 25270), (25270, 25272, 25262, 25264),
                (25264, 25266, 25258, 25260), (25260, 25262, 25255, 25258),           # 10:20 bar: drifting off
                (25258, 25259, 25248, 25250), (25250, 25252, 25240, 25242), (25242, 25244, 25235, 25238),
                (25238, 25240, 25232, 25234), (25234, 25236, 25228, 25230)]           # 10:25 bar: closes below prior low
        for i, (o, h, l, c) in enumerate(path):
            today.append({"time": start + i * 60, "open": o, "high": h, "low": l, "close": c, "volume": 1500})
        intraday = {"rows": [{"strike": 25300, "ceWindow": 450000, "peWindow": -1000}]}
        result = evaluate_setups(prior + today, prior + today,
                                 chain(ce_oi={25300: 9e6}, pe_oi={25000: 9e6}, intraday=intraday),
                                 direction(trend=3), at(13, 10, 30) + 20)
        setup = by_key(result)["level_reversal"]
        self.assertEqual(setup["side"], "PE")
        self.assertEqual(setup["level"]["strike"], 25300)
        writers = next(check for check in setup["checks"] if check["label"] == "Writers defending the strike")
        self.assertTrue(writers["ok"], writers)
        self.assertEqual([c["label"] for c in setup["checks"] if c["ok"] is not True], [], setup["checks"])


class OutcomeTest(unittest.TestCase):
    def test_outcome_reports_spot_and_premium_path_in_the_signals_favour(self):
        fired = at(13, 10, 35)
        spot = [{"time": fired + i * 60, "open": 0, "high": 25300 - i + 5, "low": 25300 - i - 5,
                 "close": 25300 - i} for i in range(31)]
        option = [{"time": fired + i * 60, "open": 0, "high": 100 + i + 2, "low": 100 + i - 3,
                   "close": 100 + i} for i in range(31)]
        signal = {"firedAt": fired, "side": "PE", "spot": 25300,
                  "legs": [{"role": "atm", "symbol": "PE1", "strike": 25300, "premium": 100}]}
        result = signal_outcome(signal, spot, {"PE1": option}, fired + 31 * 60 + 60)
        self.assertTrue(result["complete"])
        self.assertEqual(result["spot15"], 14)
        self.assertEqual(result["spot30"], 29)
        self.assertEqual(result["options"]["atm"]["p15"], 14.0)
        self.assertEqual(result["options"]["atm"]["mae"], -3.0)
        self.assertFalse(signal_outcome(signal, spot, {}, fired + 600)["complete"])


class SignalStoreTest(unittest.TestCase):
    def test_signals_dedupe_and_summarize(self):
        with tempfile.TemporaryDirectory() as folder:
            store = Store(Path(folder) / "t.sqlite3")
            signal = {"setup": "range_breakout", "name": "Range breakout", "side": "CE", "firedAt": 1000, "legs": []}
            self.assertTrue(store.put_signal(signal))
            self.assertFalse(store.put_signal(signal), "the same bar is recorded once")
            saved = store.signals(0)
            self.assertEqual(len(saved), 1)
            store.set_signal_outcome(saved[0]["id"], {"complete": True, "spot30": 12, "options": {"atm": {"p15": 8, "p30": -2, "mfe": 15, "mae": -4}}})
            self.assertEqual(store.last_signal_times(0), {("range_breakout", "CE"): 1000})
            stats = summarize_signals(store.signals(0))
            self.assertEqual(stats[0]["win15"], 100)
            self.assertEqual(stats[0]["avgMfe"], 15)
            entry_id = store.put_journal({"openedAt": 5, "side": "PE", "strike": 25200, "qty": 75, "entry": 100})
            store.put_journal({"id": entry_id, "openedAt": 5, "side": "PE", "strike": 25200, "qty": 75, "entry": 100, "exit": 120})
            self.assertEqual(store.journal()[0]["exit"], 120)
            self.assertTrue(store.delete_journal(entry_id))
            self.assertEqual(store.journal(), [])
            store.close()


if __name__ == "__main__":
    unittest.main()
