import asyncio
import sys
import unittest
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from breadth import count_breadth, parse_constituents
from service import BREADTH_INTERVAL, Collector, RateGate, breadth_slot, seconds_to_next_slot


SYMBOLS = [f"NSE:TEST{i}-EQ" for i in range(50)]


class BreadthTests(unittest.TestCase):
    def test_bundled_official_roster_has_50_stocks(self):
        seed = Path(__file__).resolve().parents[1] / "server" / "nifty50_seed.csv"
        self.assertEqual(len(parse_constituents(seed.read_text(encoding="utf-8-sig"))), 50)

    def test_constituents_are_verified_before_use(self):
        csv_text = "Company Name,Industry,Symbol,Series\n" + "".join(
            f"Test {i},Finance,TEST{i},EQ\n" for i in range(50))
        self.assertEqual(parse_constituents(csv_text), SYMBOLS)
        with self.assertRaises(ValueError):
            parse_constituents(csv_text.replace("TEST49", "TEST48"))
        with self.assertRaises(ValueError):
            parse_constituents(csv_text.replace("TEST49,EQ", "TEST49,BE"))

    def test_counts_previous_close_and_marks_missing_coverage(self):
        rows = [{"n": symbol, "s": "ok", "v": {"lp": 101 if i < 20 else 99 if i < 45 else 100,
                                              "prev_close_price": 100}}
                for i, symbol in enumerate(SYMBOLS)]
        result = count_breadth(SYMBOLS, {"d": rows}, 123)
        self.assertEqual((result["advances"], result["declines"], result["unchanged"],
                          result["coverage"]), (20, 25, 5, 50))
        partial = count_breadth(SYMBOLS, {"d": rows[:-1] + [dict(rows[0])]}, 124)
        self.assertEqual(partial["coverage"], 49)
        self.assertEqual(partial["unchanged"], 4)

    def test_low_priority_gate_preserves_capacity(self):
        async def scenario():
            gate = RateGate()
            self.assertTrue(await gate.try_acquire_low_priority())
            gate.minute.extend([gate.clock()] * 39)
            self.assertFalse(await gate.try_acquire_low_priority())
            self.assertEqual(len(gate.minute), 40)
        asyncio.run(scenario())

    def test_roster_download_failure_retains_verified_list(self):
        async def scenario():
            collector = Collector.__new__(Collector)
            collector.breadth_roster = SYMBOLS
            collector.breadth_roster_date = ""
            collector.breadth_roster_attempt = 0
            with patch("service.requests.get", side_effect=TimeoutError("offline")):
                self.assertTrue(await collector.refresh_breadth_roster())
            self.assertEqual(collector.breadth_roster, SYMBOLS)
        asyncio.run(scenario())

    def test_busy_primary_work_skips_optional_request_and_retains_snapshot(self):
        async def scenario():
            collector = Collector.__new__(Collector)
            collector.fyers = SimpleNamespace(quotes=lambda _: self.fail("breadth quote called"))
            collector.market = "open"
            collector.status_mode = lambda: "live"
            collector.breadth_last_attempt = -BREADTH_INTERVAL
            collector.chain_refreshing = True
            collector.history_audit_running = False
            collector.breadth_roster = SYMBOLS
            collector.breadth = {"coverage": 50, "observedAt": 100}
            collector.error = "primary status"
            collector.refresh_breadth_roster = AsyncMock(return_value=True)
            collector.gate = SimpleNamespace(try_acquire_low_priority=AsyncMock(return_value=True))
            collector.broadcast = AsyncMock()
            now = datetime(2026, 10, 7, 10, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
            self.assertFalse(await collector.refresh_breadth_if_idle(now))
            collector.chain_refreshing = False
            collector.history_audit_running = True
            self.assertFalse(await collector.refresh_breadth_if_idle(now))
            self.assertEqual(collector.error, "primary status")
            self.assertEqual(collector.breadth["observedAt"], 100)
            collector.refresh_breadth_roster.assert_not_awaited()
            collector.gate.try_acquire_low_priority.assert_not_awaited()
        asyncio.run(scenario())

    def test_idle_refresh_persists_snapshot_without_touching_primary_status(self):
        async def scenario():
            records = {}
            calls = []
            response = {"s": "ok", "d": [
                {"n": symbol, "s": "ok", "v": {"lp": 101, "prev_close_price": 100}}
                for symbol in SYMBOLS]}
            collector = Collector.__new__(Collector)
            collector.fyers = SimpleNamespace(quotes=lambda payload: (calls.append(payload), response)[1])
            collector.market = "open"
            collector.status_mode = lambda: "live"
            collector.breadth_last_attempt = -BREADTH_INTERVAL
            collector.chain_refreshing = False
            collector.history_audit_running = False
            collector.breadth_roster = SYMBOLS
            collector.breadth = None
            collector.error = "primary status"
            collector.store = SimpleNamespace(put_meta=lambda key, value: records.__setitem__(key, value))
            collector.refresh_breadth_roster = AsyncMock(return_value=True)
            collector.gate = SimpleNamespace(try_acquire_low_priority=AsyncMock(return_value=True))
            collector.broadcast = AsyncMock()
            now = datetime(2026, 10, 7, 10, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
            self.assertTrue(await collector.refresh_breadth_if_idle(now))
            self.assertEqual(calls, [{"symbols": ",".join(SYMBOLS)}])
            self.assertEqual(collector.breadth["advances"], 50)
            self.assertIn("nifty50_breadth", records)
            self.assertEqual(collector.error, "primary status")
            collector.broadcast.assert_awaited_once()
            self.assertFalse(await collector.refresh_breadth_if_idle(now))
        asyncio.run(scenario())

    def test_stale_socket_skips_breadth_even_when_other_work_is_idle(self):
        async def scenario():
            collector = Collector.__new__(Collector)
            collector.fyers = SimpleNamespace(quotes=lambda _: self.fail("breadth quote called"))
            collector.market = "open"
            collector.status_mode = lambda: "stale"
            collector.breadth_last_attempt = -BREADTH_INTERVAL
            collector.chain_refreshing = False
            collector.history_audit_running = False
            collector.refresh_breadth_roster = AsyncMock(return_value=True)
            collector.gate = SimpleNamespace(try_acquire_low_priority=AsyncMock(return_value=True))
            now = datetime(2026, 10, 7, 10, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
            self.assertFalse(await collector.refresh_breadth_if_idle(now))
            collector.refresh_breadth_roster.assert_not_awaited()
            collector.gate.try_acquire_low_priority.assert_not_awaited()
        asyncio.run(scenario())

    def test_breadth_slots_follow_the_clock_from_0915(self):
        ist = ZoneInfo("Asia/Kolkata")
        at = lambda h, m, s=0: datetime(2026, 11, 13, h, m, s, tzinfo=ist)
        self.assertIsNone(breadth_slot(at(9, 14, 59)))
        self.assertEqual(breadth_slot(at(9, 15)), "2026-11-13 09:15")
        self.assertEqual(breadth_slot(at(9, 29, 59)), "2026-11-13 09:15")
        self.assertEqual(breadth_slot(at(9, 30)), "2026-11-13 09:30")
        self.assertEqual(breadth_slot(at(13, 12)), "2026-11-13 13:00")
        self.assertEqual(breadth_slot(at(15, 29)), "2026-11-13 15:15")
        self.assertEqual(breadth_slot(at(15, 39)), "2026-11-13 15:30")
        self.assertIsNone(breadth_slot(at(15, 40)))
        self.assertIsNone(breadth_slot(datetime(2026, 11, 14, 10, 0, tzinfo=ist)), "Saturday")
        self.assertEqual(seconds_to_next_slot(at(13, 12, 0)), 3 * 60 + 3)
        self.assertEqual(seconds_to_next_slot(at(9, 15, 3)), 15 * 60)

    def test_one_refresh_per_quarter_hour_regardless_of_start_time(self):
        async def scenario():
            calls = []
            response = {"s": "ok", "d": [{"n": symbol, "s": "ok", "v": {"lp": 101, "prev_close_price": 100}} for symbol in SYMBOLS]}
            collector = Collector.__new__(Collector)
            collector.fyers = SimpleNamespace(quotes=lambda payload: (calls.append(payload), response)[1])
            collector.market = "open"
            collector.status_mode = lambda: "live"
            collector.chain_refreshing = collector.history_audit_running = False
            collector.breadth_roster = SYMBOLS
            collector.breadth = None
            collector.store = SimpleNamespace(put_meta=lambda key, value: None)
            collector.refresh_breadth_roster = AsyncMock(return_value=True)
            collector.gate = SimpleNamespace(try_acquire_low_priority=AsyncMock(return_value=True))
            collector.broadcast = AsyncMock()
            ist = ZoneInfo("Asia/Kolkata")
            # Started mid-slot at 13:07: refreshes for the 13:00 slot, then not again until 13:15.
            self.assertTrue(await collector.refresh_breadth_if_idle(datetime(2026, 11, 13, 13, 7, tzinfo=ist)))
            self.assertFalse(await collector.refresh_breadth_if_idle(datetime(2026, 11, 13, 13, 14, 59, tzinfo=ist)))
            self.assertTrue(await collector.refresh_breadth_if_idle(datetime(2026, 11, 13, 13, 15, 3, tzinfo=ist)))
            self.assertEqual(len(calls), 2)
        asyncio.run(scenario())

    def test_failed_refresh_retries_in_the_same_slot_after_five_minutes(self):
        async def scenario():
            collector = Collector.__new__(Collector)
            collector.fyers = SimpleNamespace(quotes=lambda payload: {"s": "error", "message": "busy"})
            collector.market = "open"
            collector.status_mode = lambda: "live"
            collector.chain_refreshing = collector.history_audit_running = False
            collector.breadth_roster = SYMBOLS
            collector.refresh_breadth_roster = AsyncMock(return_value=True)
            collector.gate = SimpleNamespace(try_acquire_low_priority=AsyncMock(return_value=True))
            now = datetime(2026, 11, 13, 10, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
            self.assertFalse(await collector.refresh_breadth_if_idle(now))
            self.assertIsNone(collector.breadth_slot_done)
            self.assertFalse(await collector.refresh_breadth_if_idle(now), "waits 5 minutes before retrying")
            collector.breadth_retry_at = 0
            collector.fyers = SimpleNamespace(quotes=lambda payload: {"s": "ok", "d": []})
            collector.breadth, collector.store, collector.broadcast = None, SimpleNamespace(put_meta=lambda *a: None), AsyncMock()
            self.assertTrue(await collector.refresh_breadth_if_idle(now))
            self.assertEqual(collector.breadth_slot_done, "2026-11-13 10:00")
        asyncio.run(scenario())


if __name__ == "__main__":
    unittest.main()
