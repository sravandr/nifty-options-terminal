"""Rolling ATM straddle with its session VWAP (server/straddle.py and /api/straddle)."""
import asyncio
import sys
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from straddle import rolling_straddle

IST = ZoneInfo("Asia/Kolkata")
SPOT = "NSE:NIFTY50-INDEX"
START = int(datetime(2026, 11, 27, 9, 15, tzinfo=IST).timestamp())
END = START + 385 * 60


def bar(minute, close, volume=0):
    return {"time": START + minute * 60, "open": close, "high": close, "low": close, "close": close, "volume": volume}


def chain(strikes=(24950, 25000, 25050, 25100, 25150)):
    return {"expiry": "02 DEC 2026", "atm": 25050, "observedAt": START + 3600,
            "rows": [{"strike": s, "ce": {"symbol": f"C{s}"}, "pe": {"symbol": f"P{s}"}} for s in strikes]}


class RollingStraddleTests(unittest.TestCase):
    def test_atm_rolls_with_spot_and_vwap_weights_by_combined_volume(self):
        candles = {
            SPOT: [bar(0, 25040), bar(1, 25060), bar(2, 25080)],          # ATM 25050, 25050, 25100
            "C25050": [bar(0, 100, 10), bar(1, 90, 30)], "P25050": [bar(0, 80, 10), bar(1, 85, 10)],
            "C25100": [bar(2, 70, 20)], "P25100": [bar(2, 110, 20)],
        }
        result = rolling_straddle(chain(), candles, SPOT, START, END)
        points = result["points"]
        self.assertEqual([p["atm"] for p in points], [25050, 25050, 25100])
        self.assertEqual([p["straddle"] for p in points], [180, 175, 180])
        self.assertEqual([p["volume"] for p in points], [20, 40, 40])
        # VWAP: (180*20 + 175*40 + 180*40) / 100
        self.assertAlmostEqual(points[-1]["vwap"], (180 * 20 + 175 * 40 + 180 * 40) / 100)
        self.assertEqual(points[0]["vwap"], 180)
        self.assertEqual(result["latest"]["side"], "above" if 180 > points[-1]["vwap"] else "below")

    def test_a_leg_without_a_trade_that_minute_keeps_its_last_price_and_adds_no_volume(self):
        candles = {SPOT: [bar(0, 25040), bar(1, 25045)],
                   "C25050": [bar(0, 100, 10), bar(1, 104, 6)], "P25050": [bar(0, 80, 10)]}
        points = rolling_straddle(chain(), candles, SPOT, START, END)["points"]
        self.assertEqual([(p["ce"], p["pe"], p["straddle"], p["volume"]) for p in points], [(100, 80, 180, 20), (104, 80, 184, 6)])

    def test_minutes_without_a_price_for_both_legs_or_outside_the_strike_range_are_left_out(self):
        candles = {SPOT: [bar(0, 25040), bar(1, 25400), bar(2, 25040)],   # 25400 is beyond the listed strikes
                   "C25050": [bar(0, 100, 10), bar(2, 101, 5)], "P25050": [bar(2, 79, 5)]}
        points = rolling_straddle(chain(), candles, SPOT, START, END)["points"]
        self.assertEqual([p["time"] for p in points], [START + 120])

    def test_side_and_since_track_the_latest_crossing_of_vwap(self):
        candles = {SPOT: [bar(m, 25040) for m in range(4)],
                   "C25050": [bar(0, 100, 10), bar(1, 120, 10), bar(2, 80, 10), bar(3, 70, 10)],
                   "P25050": [bar(m, 100, 10) for m in range(4)]}
        latest = rolling_straddle(chain(), candles, SPOT, START, END)["latest"]
        self.assertEqual(latest["side"], "below")
        self.assertEqual(latest["since"], START + 120)          # first minute of the current run below VWAP
        self.assertEqual(latest["atm"], 25050)

    def test_session_bounds_and_empty_inputs(self):
        candles = {SPOT: [bar(-1, 25040), bar(385, 25040)], "C25050": [bar(-1, 1, 1), bar(385, 1, 1)], "P25050": [bar(-1, 1, 1), bar(385, 1, 1)]}
        result = rolling_straddle(chain(), candles, SPOT, START, END)
        self.assertEqual(result["points"], [])
        self.assertIsNone(result["latest"])
        self.assertEqual(rolling_straddle({"rows": []}, {}, SPOT, START, END)["points"], [])


class StraddleRouteTests(unittest.TestCase):
    def test_route_reads_saved_candles_for_the_expiry_session(self):
        import tempfile
        import service
        from service import LOCAL, Store

        async def run(store):
            collector = service.Collector.__new__(service.Collector)
            collector.store, collector.pending_candles = store, {}
            the_chain = {**chain(), "spot": 25040}
            collector.chains = {"02 DEC 2026": the_chain}
            store.put_candles(SPOT, [bar(0, 25040), bar(1, 25060)], "history")
            store.put_candles("C25050", [bar(0, 100, 10), bar(1, 90, 30)], "history")
            store.put_candles("P25050", [bar(0, 80, 10), bar(1, 85, 10)], "history")
            collector.pending_candles = {("C25050", START + 120): bar(2, 95, 5), ("P25050", START + 120): bar(2, 86, 5),
                                         (SPOT, START + 120): bar(2, 25050)}
            original = service.collector
            service.collector = collector
            try:
                request = type("Request", (), {"query": {"expiry": "02 DEC 2026"}})()
                response = await service.straddle(request)
            finally:
                service.collector = original
            import json
            data = json.loads(response.body if isinstance(response.body, (bytes, str)) else response.body._value)
            self.assertEqual([p["straddle"] for p in data["points"]], [180, 175, 181])
            self.assertEqual((data["sessionStart"], data["sessionEnd"]), (START, END))
            self.assertEqual(data["expiry"], "02 DEC 2026")

        with tempfile.NamedTemporaryFile(dir=LOCAL, suffix=".sqlite3", delete=False) as temp:
            path = Path(temp.name)
        store = Store(path)
        try:
            asyncio.run(run(store))
        finally:
            store.close()
            for suffix in ("", "-wal", "-shm"):
                Path(str(path) + suffix).unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
