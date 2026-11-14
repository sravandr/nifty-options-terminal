import json
import sys
import tempfile
import time
import unittest
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from backtest import chain_from_summary, future_symbols, run  # noqa: E402
from store import Store  # noqa: E402
from test_setups import at, flat_day  # noqa: E402


def breakout_day(day):
    bars = flat_day(day, 25200, 25230, minutes=75)
    start = at(day, 10, 30)
    for i, close in enumerate((25235, 25245, 25255, 25265, 25274)):
        bars.append({"time": start + i * 60, "open": close - 8, "high": close + 1, "low": close - 9, "close": close, "volume": 3000})
    for i in range(295):   # drift up for the rest of the session so the outcome is positive
        price = 25274 + i * 0.3
        bars.append({"time": start + (5 + i) * 60, "open": price, "high": price + 1, "low": price - 1, "close": price, "volume": 1000})
    return bars


def chain(day, minute, expiry):
    rows = []
    for strike in range(24800, 25650, 50):
        rows.append({"strike": strike,
                     "ce": {"oi": 9e6 if strike == 25400 else 1000, "ltp": 100, "iv": 15, "symbol": f"NSE:NIFTY26NOV{strike}CE"},
                     "pe": {"oi": 1000, "ltp": 100, "iv": 15, "symbol": f"NSE:NIFTY26NOV{strike}PE"}})
    return {"expiry": expiry, "observedAt": at(day, 9, 15) + minute * 60, "atm": 25250, "spot": 25250, "rows": rows,
            "analytics": {"atmIv": 15, "pcr": 1, "nearCeOiChange": 0, "nearPeOiChange": 0}, "gex": {}}


class BacktestTest(unittest.TestCase):
    def test_replays_a_breakout_day_with_option_outcomes(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "t.sqlite3"
            store = Store(path)
            spot = []
            for day in (9, 10, 11):
                spot += flat_day(day, 25000, 25150)
            spot += breakout_day(12)
            store.put_candles("NSE:NIFTY50-INDEX", spot, "history")
            store.put_candles("NSE:NIFTY26NOVFUT", [{**bar, "close": bar["close"] + 40, "high": bar["high"] + 40,
                                                     "low": bar["low"] + 40, "open": bar["open"] + 40} for bar in spot], "history")
            fired = at(12, 10, 35)
            store.put_candles("NSE:NIFTY26NOV25250CE", [{"time": fired - 60 + i * 60, "open": 100 + i, "high": 101 + i, "low": 99 + i,
                                                        "close": 100 + i, "volume": 10} for i in range(40)], "history")
            for minute in range(0, 375, 3):
                store.put_chain(chain(12, minute, "17 NOV 2026"))
            store.close()
            out = Path(folder) / "result.json"
            started = time.perf_counter()
            result = run(path, 5, out, Path(folder) / "progress.json", today=date(2026, 11, 13))
            elapsed = time.perf_counter() - started
            self.assertEqual(result["replayed"], 1, result["perDay"])
            breakout = [signal for signal in result["signals"] if signal["setup"] == "range_breakout"]
            self.assertEqual(len(breakout), 1, [s["setup"] for s in result["signals"]])
            self.assertEqual(breakout[0]["firedAt"], fired)
            self.assertEqual(breakout[0]["outcome"]["options"]["atm"]["entry"], 100)
            self.assertEqual(breakout[0]["outcome"]["options"]["atm"]["p15"], 15.0)
            self.assertEqual(json.loads(out.read_text())["signals"][0]["setup"], result["signals"][0]["setup"])
            self.assertFalse(json.loads((Path(folder) / "progress.json").read_text())["running"])
            print(f"\nbacktest replay: {elapsed:.2f}s for {result['sessions']} sessions")

    def test_chain_from_summary_derives_the_oi_window_and_gamma_side(self):
        now = {"atm": 25200, "atmIv": 14, "flip": 25100, "callWall": 25400, "strikeOi": {"25200": [500, 300]}}
        before = {"strikeOi": {"25200": [200, 400]}}
        chain = chain_from_summary(now, before, "17 NOV 2026")
        self.assertEqual(chain["intraday"]["rows"], [{"strike": 25200, "ceWindow": 300, "peWindow": -100}])
        self.assertEqual(chain["gex"]["curve"][0]["net"], -1.0)
        self.assertEqual(future_symbols(date(2026, 11, 3), date(2026, 12, 20))[:3],
                         ["NSE:NIFTY26NOVFUT", "NSE:NIFTY26DECFUT", "NSE:NIFTY27JANFUT"])


if __name__ == "__main__":
    unittest.main()
