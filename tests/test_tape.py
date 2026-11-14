import asyncio
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from tape import build_side, build_tape, bucket_series, strikes_around

IST = ZoneInfo("Asia/Kolkata")
START = int(datetime(2026, 10, 22, 9, 15, tzinfo=IST).timestamp())


def minutes(count, price=100.0, step=0.0, volume=10, first=0):
    return [{"time": START + (first + i) * 60, "open": price + step * i, "high": price + step * i + 1,
             "low": price + step * i - 1, "close": price + step * (i + 1), "volume": volume}
            for i in range(count)]


class TapeTests(unittest.TestCase):
    def test_buckets_aggregate_minutes_and_track_session_vwap(self):
        cells = bucket_series(minutes(10, step=1), START, 300, 3)
        self.assertEqual(cells[0][:5], [100, 105, 99, 105, 50])
        self.assertEqual(cells[1][3], 110)
        self.assertIsNone(cells[2])
        typical = [((100 + i + 1) + (100 + i - 1) + (100 + i + 1)) / 3 for i in range(10)]
        self.assertAlmostEqual(cells[1][5], round(sum(typical) / 10, 2))

    def test_spike_needs_history_and_double_the_average(self):
        bars = minutes(40, volume=10) + [dict(bar, volume=100) for bar in minutes(5, first=40)]
        cells = build_side(bars, [], START, 300, 9)
        self.assertEqual([cell[9] for cell in cells], [0] * 8 + [1])
        # Without five earlier buckets a big bucket is not called a spike.
        early = build_side(minutes(10, volume=10) + [dict(b, volume=100) for b in minutes(5, first=10)], [], START, 300, 3)
        self.assertEqual(early[2][9], 0)

    def test_oi_change_and_setup_per_bucket(self):
        oi = [(START + 100, 1000), (START + 280, 1100), (START + 460, 1050)]
        cells = build_side(minutes(10, step=1), oi, START, 300, 2, previous_close=95)
        self.assertEqual(cells[0][6], 10)          # 105 vs previous close 95
        self.assertEqual((cells[0][7], cells[0][8]), (1100, None))
        self.assertEqual((cells[1][7], cells[1][8]), (1050, -50))
        self.assertEqual(cells[1][10], "SC")        # premium up, OI down

    def test_tape_rows_are_atm_plus_minus_five_with_columns_to_now(self):
        rows = [{"strike": 22000 + i * 50, "ce": {"symbol": f"C{i}", "ltp": 10, "ltpChange": 1},
                 "pe": {"symbol": f"P{i}", "ltp": 10, "ltpChange": None}} for i in range(30)]
        chain = {"expiry": "27 OCT 2026", "atm": 22700, "observedAt": START + 3600, "rows": rows}
        self.assertEqual([row["strike"] for row in strikes_around(chain)], list(range(22450, 22951, 50)))
        tape = build_tape(chain, {"C14": minutes(30)}, [(START + 60, {22700: (5, 6)})], START, START + 3600 + 30)
        self.assertEqual(tape["columns"], 13)
        atm = next(row for row in tape["rows"] if row["strike"] == 22700)
        self.assertEqual(atm["ce"]["volume"], 300)
        self.assertEqual(atm["ce"]["cells"][0][7], 5)
        self.assertIsNone(atm["pe"]["cells"][0])
        closed = build_tape(chain, {}, [], START, START + 86400)
        self.assertEqual(closed["columns"], 77)   # 385 session minutes / 5

    def test_broad_counts_cover_atm_plus_minus_ten_but_rows_stay_five(self):
        rows = [{"strike": 22000 + i * 50, "ce": {"symbol": f"C{i}", "ltp": 10, "ltpChange": 0},
                 "pe": {"symbol": f"P{i}", "ltp": 10, "ltpChange": 0}} for i in range(30)]
        chain = {"expiry": "27 OCT 2026", "atm": 22700, "observedAt": START, "rows": rows}
        spiky = minutes(40, volume=10) + [dict(bar, volume=100) for bar in minutes(5, first=40)]
        # C14 is ATM (shown); C20 is ATM+6 and C24 ATM+10 (counted, not shown); C25 is outside ±10.
        candles = {"C14": spiky, "C20": spiky, "C24": spiky, "C25": spiky, "P14": minutes(45, volume=10),
                   "NSE:SPOT": minutes(45, step=1)}
        tape = build_tape(chain, candles, [], START, START + 45 * 60, spot_symbol="NSE:SPOT")
        self.assertEqual(len(tape["rows"]), 11)
        self.assertEqual(tape["broad"]["strikes"], 10)
        self.assertEqual(tape["broad"]["ce"]["spikes"][8], 3)     # C14, C20, C24; not C25
        self.assertEqual(tape["broad"]["ce"]["traded"][8], 3)
        self.assertEqual((tape["broad"]["pe"]["spikes"][8], tape["broad"]["pe"]["traded"][8]), (0, 1))
        self.assertEqual(tape["spot"][0][:4], [100, 105, 99, 105])
        self.assertIsNone(tape["spot"][0][4])
        self.assertEqual(tape["spot"][1][4], 5)
        self.assertIsNone(build_tape(chain, candles, [], START, START + 60)["spot"])


class TapeApiTests(unittest.TestCase):
    def test_tape_route_validates_input(self):
        from aiohttp.test_utils import TestClient, TestServer
        from service import make_app

        async def run():
            async with TestClient(TestServer(make_app())) as client:
                self.assertEqual((await client.get("/api/tape?expiry=X&tf=3")).status, 400)
                self.assertEqual((await client.get("/api/tape?expiry=NOPE&tf=5")).status, 404)

        asyncio.run(run())


class TapeWindowTests(unittest.TestCase):
    def setUp(self):
        from tape import tape_window
        self.window = tape_window
        self.saved = ["2026-10-22", "2026-10-23", "2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29",
                      "2026-10-30", "2026-11-02", "2026-11-03"]
        self.known = ["27 OCT 2026", "03 NOV 2026", "10 NOV 2026", "24 NOV 2026"]

    def test_expiry_day_reaches_back_to_the_wednesday_after_the_previous_expiry(self):
        from datetime import date
        self.assertEqual(self.window("03 NOV 2026", date(2026, 11, 3), self.saved, self.known),
                         ["2026-10-28", "2026-10-29", "2026-10-30", "2026-11-02", "2026-11-03"])
        self.assertEqual(self.window("03 NOV 2026", date(2026, 10, 29), self.saved, self.known),
                         ["2026-10-28", "2026-10-29"])

    def test_a_later_expiry_offers_only_the_previous_saved_day(self):
        from datetime import date
        self.assertEqual(self.window("10 NOV 2026", date(2026, 10, 29), self.saved, self.known),
                         ["2026-10-28", "2026-10-29"])
        self.assertEqual(self.window("24 NOV 2026", date(2026, 10, 29), self.saved, self.known),
                         ["2026-10-28", "2026-10-29"])

    def test_without_a_known_previous_expiry_the_week_is_seven_days_back(self):
        from datetime import date
        self.assertEqual(self.window("03 NOV 2026", date(2026, 11, 3), self.saved, ["03 NOV 2026"]),
                         ["2026-10-28", "2026-10-29", "2026-10-30", "2026-11-02", "2026-11-03"])
        self.assertEqual(self.window("03 NOV 2026", date(2026, 11, 3), [], self.known), [])


class CompactOiTests(unittest.TestCase):
    def test_summary_rows_carry_strike_oi_and_old_rows_upgrade(self):
        from analytics import normalize_chain
        from service import LOCAL
        from store import Store
        from test_collector_updates import sample_chain
        with tempfile.NamedTemporaryFile(dir=LOCAL, suffix=".sqlite3", delete=False) as temp:
            path = Path(temp.name)
        store = Store(path)
        try:
            chain = normalize_chain(sample_chain(), "29 SEP 2026", START + 600)
            store.put_chain(chain)
            with store.connect() as db:
                db.execute("UPDATE chain_summary SET data=json_set(json_remove(data,'$.strikeOi'),'$.v',2)")
            series = store.session_oi_compact("29 SEP 2026", START, START + 375 * 60)
            self.assertEqual(series[0][0], START + 600)
            self.assertEqual(series[0][1][25000], (1000, 1000))
            self.assertEqual(len(series[0][1]), 11)
        finally:
            store.close()
            for suffix in ("", "-wal", "-shm"):
                Path(str(path) + suffix).unlink(missing_ok=True)


class SavedDateTests(unittest.TestCase):
    def test_only_days_with_in_session_snapshots_count(self):
        from service import LOCAL
        from store import Store
        with tempfile.NamedTemporaryFile(dir=LOCAL, suffix=".sqlite3", delete=False) as temp:
            path = Path(temp.name)
        store = Store(path)
        try:
            def at(day, hour, minute):
                return int(datetime(2026, 10, day, hour, minute, tzinfo=IST).timestamp())
            rows = [("E", at(28, 10, 0)), ("E", at(28, 10, 3)),      # trading day
                    ("E", at(31, 10, 0)),                            # Saturday start-up snapshot
                    ("E", at(29, 8, 50)), ("E", at(29, 16, 0)),      # outside session hours
                    ("E", at(30, 9, 15)), ("E", at(30, 15, 30))]     # session edges count
            with store.connect() as db:
                db.executemany("INSERT INTO chain_snapshots VALUES (?,?,'{}')", rows)
            self.assertEqual(store.saved_dates("E", 0), ["2026-10-28", "2026-10-30"])
        finally:
            store.close()
            for suffix in ("", "-wal", "-shm"):
                Path(str(path) + suffix).unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
