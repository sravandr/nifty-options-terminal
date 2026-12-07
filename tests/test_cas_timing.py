"""From 7 Dec 2026 the NSE closing auction is 15:30-15:40 and NIFTY F&O trades until 15:45 IST.

The session closes at 15:45 from that day on; days before it keep their 15:40 close.
"""
import sqlite3
import sys
import unittest
from datetime import date, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

import analytics
import backtest
import market_session as session
import service
import setups
import tape

IST = ZoneInfo("Asia/Kolkata")
NEW_DAY, OLD_DAY = date(2026, 12, 7), date(2026, 12, 4)       # Monday (first new day), Friday before it


def at(day: date, hour: int, minute: int) -> int:
    return int(datetime(day.year, day.month, day.day, hour, minute, tzinfo=IST).timestamp())


def bar(time: int, price: float = 100.0) -> dict:
    return {"time": time, "open": price, "high": price, "low": price, "close": price, "volume": 10}


class SessionCloseByDateTests(unittest.TestCase):
    def test_constants_describe_the_new_rules(self):
        self.assertEqual((session.OPEN_MINUTE, session.OLD_CLOSE_MINUTE, session.CLOSE_MINUTE, session.SESSION_MINUTES),
                         (555, 940, 945, 390))
        self.assertEqual(session.CAS_CHANGE_DAY, (NEW_DAY - date(1970, 1, 1)).days)

    def test_close_minute_switches_on_7_december(self):
        self.assertEqual(session.close_minute(at(OLD_DAY, 12, 0)), 940)
        self.assertEqual(session.close_minute(at(NEW_DAY, 0, 0)), 945)
        self.assertEqual(session.session_minutes(at(OLD_DAY, 9, 15)), 385)
        self.assertEqual(session.session_minutes(at(NEW_DAY, 9, 15)), 390)

    def test_session_time_and_bounds(self):
        self.assertTrue(session.is_session_time(at(NEW_DAY, 15, 44)))
        self.assertFalse(session.is_session_time(at(NEW_DAY, 15, 45)))
        self.assertFalse(session.is_session_time(at(OLD_DAY, 15, 40)))
        self.assertFalse(session.is_session_time(at(OLD_DAY, 15, 44)))
        self.assertEqual(session.session_bounds(at(NEW_DAY, 12, 0)), (at(NEW_DAY, 9, 15), at(NEW_DAY, 15, 45)))
        self.assertEqual(session.session_bounds(at(OLD_DAY, 12, 0)), (at(OLD_DAY, 9, 15), at(OLD_DAY, 15, 40)))
        self.assertIs(service.is_market_candle_time, session.is_session_time)

    def test_sql_close_expression_matches_close_minute(self):
        db = sqlite3.connect(":memory:")
        for moment in (at(OLD_DAY, 12, 0), at(NEW_DAY, 12, 0)):
            (seconds,) = db.execute(f"SELECT {session.close_seconds_sql('?')}", (moment,)).fetchone()
            self.assertEqual(seconds, session.close_minute(moment) * 60)


class CallersUseTheDaysCloseTests(unittest.TestCase):
    def test_backtest_day_bounds_and_candles(self):
        self.assertEqual(backtest.day_bounds(NEW_DAY), (at(NEW_DAY, 9, 15), at(NEW_DAY, 15, 45)))
        self.assertEqual(backtest.day_bounds(OLD_DAY), (at(OLD_DAY, 9, 15), at(OLD_DAY, 15, 40)))
        db = sqlite3.connect(":memory:")
        db.execute("CREATE TABLE candles (symbol TEXT, time INTEGER, open REAL, high REAL, low REAL, close REAL, volume REAL)")
        times = [at(OLD_DAY, 15, 39), at(OLD_DAY, 15, 42), at(NEW_DAY, 15, 42), at(NEW_DAY, 15, 45)]
        db.executemany("INSERT INTO candles VALUES ('S',?,1,1,1,1,1)", [(t,) for t in times])
        kept = [row["time"] for row in backtest.candles(db, "S", times[0], times[-1] + 60)]
        self.assertEqual(kept, [at(OLD_DAY, 15, 39), at(NEW_DAY, 15, 42)])

    def test_backtest_session_days_counts_the_new_last_minutes(self):
        new = [bar(at(NEW_DAY, 9, 15) + 60 * i) for i in range(390)]
        old = [bar(at(OLD_DAY, 9, 15) + 60 * i) for i in range(390)]           # 5 minutes past 15:40 are not session
        days = backtest.session_days(old + new, 5, date(2026, 12, 8))
        self.assertEqual(days, [OLD_DAY, NEW_DAY])

    def test_breadth_slot_covers_15_30_to_15_45_from_7_december(self):
        self.assertEqual(service.breadth_slot(datetime(2026, 12, 7, 15, 44, tzinfo=IST)), "2026-12-07 15:30")
        self.assertIsNone(service.breadth_slot(datetime(2026, 12, 7, 15, 45, tzinfo=IST)))
        self.assertIsNone(service.breadth_slot(datetime(2026, 12, 4, 15, 42, tzinfo=IST)))

    def test_tape_buckets_keep_the_new_last_minutes(self):
        start = at(NEW_DAY, 9, 15)
        cells = tape.bucket_series([bar(at(NEW_DAY, 15, 44), 120)], start, 300, 78)
        self.assertEqual(cells[77][3], 120)
        old_start = at(OLD_DAY, 9, 15)
        self.assertEqual(tape.bucket_series([bar(at(OLD_DAY, 15, 42))], old_start, 300, 78), [None] * 78)

    def test_analytics_intraday_minutes_stop_at_the_days_close(self):
        new = [bar(at(NEW_DAY, 15, 43)), bar(at(NEW_DAY, 15, 45))]
        _, minutes = analytics._intraday_minutes(new, at(NEW_DAY, 16, 0), at(NEW_DAY, 16, 0))
        self.assertEqual(list(minutes), [at(NEW_DAY, 15, 43)])
        old = [bar(at(OLD_DAY, 15, 39)), bar(at(OLD_DAY, 15, 43))]
        _, minutes = analytics._intraday_minutes(old, at(OLD_DAY, 16, 0), at(OLD_DAY, 16, 0))
        self.assertEqual(list(minutes), [at(OLD_DAY, 15, 39)])

    def test_setups_context_ends_at_the_days_close(self):
        self.assertEqual(setups.Context([], [], None, None, at(NEW_DAY, 12, 0)).end, at(NEW_DAY, 15, 45))
        self.assertEqual(setups.Context([], [], None, None, at(OLD_DAY, 12, 0)).end, at(OLD_DAY, 15, 40))


if __name__ == "__main__":
    unittest.main()
