"""Regression tests for the bugs listed in REVIEW.md (one class per fix step)."""
import asyncio
import json
import sys
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

import service
from service import LOCAL, Collector, Store, safe_dumps

IST = ZoneInfo("Asia/Kolkata")
EXPIRIES = ["13 OCT 2026", "20 OCT 2026", "27 OCT 2026"]
# FYERS weekly option symbols: NSE:NIFTY + YY + month code (1-9, O, N, D) + DD + strike + side.
SYMBOL_PREFIX = {"13 OCT 2026": "NSE:NIFTY26O13", "20 OCT 2026": "NSE:NIFTY26O20", "27 OCT 2026": "NSE:NIFTY26OCT"}


class TempStore:
    def __enter__(self):
        with tempfile.NamedTemporaryFile(dir=LOCAL, suffix=".sqlite3", delete=False) as temp:
            self.path = Path(temp.name)
        self.store = Store(self.path)
        return self.store

    def __exit__(self, *_):
        self.store.close()
        for suffix in ("", "-wal", "-shm"):
            Path(str(self.path) + suffix).unlink(missing_ok=True)


def chain_response(expiry):
    legs = [{"option_type": "", "ltp": 25010}]
    for strike in range(24750, 25251, 50):
        for side in ("CE", "PE"):
            legs.append({"option_type": side, "strike_price": strike, "symbol": f"{SYMBOL_PREFIX[expiry]}{strike}{side}",
                         "ltp": 100, "bid": 99, "ask": 101, "oi": 1000, "oich": 30, "volume": 150,
                         "greeks": {"iv": 12, "delta": .25 if side == "CE" else -.25, "gamma": .001, "theta": -2, "vega": 8}})
    return {"s": "ok", "data": {"optionsChain": legs, "indiavixData": {"ltp": 14},
            "expiryData": [{"date": datetime.strptime(e, "%d %b %Y").strftime("%d-%m-%Y"), "expiry": str(i + 1)}
                           for i, e in enumerate(EXPIRIES)]}}


def chain_collector(store):
    collector = Collector.__new__(Collector)
    collector.store, collector.chains, collector.chain = store, {}, None
    collector.expiry_map, collector.chain_fetched_at = {}, {}
    collector.future_symbol = "NSE:NIFTY26OCTFUT"
    store.put_meta("future_resolution_date", datetime.now(IST).date().isoformat())
    collector.last_structure, collector.socket_online, collector.socket = None, False, None
    collector.history_wakeup = asyncio.Event()
    collector.watched, collector.watch_order = set(), []
    collector.summary = lambda: {"full": True}

    async def broadcast(message):
        pass
    collector.broadcast = broadcast
    return collector


def first_symbol(chain):
    return chain["rows"][0]["ce"]["symbol"]


class ChainLabelTests(unittest.TestCase):
    """Step 1 (H1): a chain is filed under the expiry it was requested for, never another one."""

    def test_restart_with_a_later_expiry_selected_does_not_mislabel_the_front_week(self):
        async def run(store):
            collector = chain_collector(store)
            collector.expiry = "20 OCT 2026"          # restored from saved metadata; the expiry list is still empty

            async def call(method, params):
                by_stamp = {None: "13 OCT 2026", "1": "13 OCT 2026", "2": "20 OCT 2026", "3": "27 OCT 2026"}
                return chain_response(by_stamp[params.get("timestamp")])   # no timestamp: FYERS sends the nearest expiry
            collector.call = call
            await collector.fetch_chain()
            self.assertIsNone(store.latest_chain("20 OCT 2026"))
            self.assertTrue(first_symbol(store.latest_chain("13 OCT 2026")).startswith("NSE:NIFTY26O13"))
            self.assertIsNone(collector.chain)       # the selected expiry has no chain yet
            await collector.fetch_chain()            # the next refresh knows the expiry list
            self.assertEqual(collector.chain["expiry"], "20 OCT 2026")
            self.assertTrue(first_symbol(collector.chain).startswith("NSE:NIFTY26O20"))

        with TempStore() as store:
            asyncio.run(run(store))

    def test_switching_expiry_during_a_refresh_keeps_each_chain_under_its_own_expiry(self):
        async def run(store):
            collector = chain_collector(store)
            collector.expiry_map = {e: str(i + 1) for i, e in enumerate(EXPIRIES)}
            collector.expiry = "13 OCT 2026"
            gate = asyncio.Event()

            async def call(method, params):
                expiry = EXPIRIES[int(params["timestamp"]) - 1]
                if expiry == "13 OCT 2026":
                    await gate.wait()
                return chain_response(expiry)
            collector.call = call
            routine = asyncio.create_task(collector.fetch_chain())
            await asyncio.sleep(0)
            collector.expiry = "20 OCT 2026"
            await collector.fetch_chain()
            gate.set()
            await routine
            self.assertEqual(collector.chain["expiry"], "20 OCT 2026")
            self.assertTrue(first_symbol(collector.chain).startswith("NSE:NIFTY26O20"))
            self.assertTrue(first_symbol(store.latest_chain("13 OCT 2026")).startswith("NSE:NIFTY26O13"))
            self.assertTrue(first_symbol(store.latest_chain("20 OCT 2026")).startswith("NSE:NIFTY26O20"))

        with TempStore() as store:
            asyncio.run(run(store))

    def test_reply_for_a_different_expiry_is_rejected_not_saved(self):
        async def run(store):
            collector = chain_collector(store)
            collector.expiry_map = {e: str(i + 1) for i, e in enumerate(EXPIRIES)}
            collector.expiry = "20 OCT 2026"

            async def call(method, params):
                return chain_response("13 OCT 2026")   # FYERS ignores the requested expiry
            collector.call = call
            with self.assertRaises(ValueError):
                await collector.fetch_chain()
            self.assertIsNone(store.latest_chain("20 OCT 2026"))
            self.assertIsNone(collector.chain)

        with TempStore() as store:
            asyncio.run(run(store))

    def test_symbol_expiry_reads_weekly_and_monthly_contracts(self):
        self.assertEqual(service.symbol_expiry("NSE:NIFTY26O1325000CE"), (2026, 10, 13))
        self.assertEqual(service.symbol_expiry("NSE:NIFTY2611725150PE"), (2026, 1, 17))
        self.assertEqual(service.symbol_expiry("NSE:NIFTY26NOV25150CE"), (2026, 11, None))
        self.assertIsNone(service.symbol_expiry("NSE:TEST25000CE"))


def flush_collector(store):
    collector = Collector.__new__(Collector)
    collector.store, collector.quotes, collector.changed_quotes, collector.pending_candles = store, {}, {}, {}
    collector.last_tick, collector.last_status_poll, collector.last_status_notice = 0, time.monotonic(), None
    collector.app_id = collector.secret = collector.token = "x"
    collector.socket_online, collector.socket, collector.market, collector.error = True, object(), "open", ""
    collector.history_audit_running = collector.chain_refreshing = False
    collector.history_sync_at, collector.history_sync_error = 0, ""
    collector.chain, collector.future_symbol, collector.clients = None, "", set()
    collector.subscribed = set()
    collector.refresh_subscriptions = lambda: None
    collector.sent = []

    async def broadcast(message):
        collector.sent.append(json.loads(safe_dumps(message)))
    collector.broadcast = broadcast
    return collector


async def one_flush(collector):
    task = asyncio.create_task(collector.flush_loop())
    await asyncio.sleep(.62)
    task.cancel()


class FakeClock:
    """Replaces service.time.time for the duration of a test."""
    def __init__(self, now):
        self.now = now

    def __enter__(self):
        self.real = service.time.time
        service.time.time = lambda: self.now
        return self

    def __exit__(self, *_):
        service.time.time = self.real


class FinalCandleTests(unittest.TestCase):
    """Step 2 (H2): the browser receives each minute's final candle, including its last ticks."""

    def test_ticks_in_the_last_half_second_reach_the_browser(self):
        async def run(store):
            collector = flush_collector(store)
            minute = int(datetime(2026, 11, 13, 10, 0, tzinfo=IST).timestamp())
            with FakeClock(minute + 30.0) as clock:
                collector.tick({"symbol": "F", "ltp": 100.0, "last_traded_time": minute + 30, "vol_traded_today": 1000})
                collector.tick({"symbol": "F", "ltp": 101.0, "last_traded_time": minute + 58, "vol_traded_today": 1500})
                clock.now = minute + 59.4
                await one_flush(collector)
                collector.tick({"symbol": "F", "ltp": 104.5, "last_traded_time": minute + 59, "vol_traded_today": 2400})
                clock.now = minute + 60.2
                await one_flush(collector)
            stored = store.candles("F")[0]
            self.assertEqual((stored["high"], stored["close"], stored["volume"]), (104.5, 104.5, 1400))
            closed = [bar for message in collector.sent if message["type"] == "quotes"
                      for bar in (message.get("closed") or {}).get("F", [])]
            self.assertEqual(len(closed), 1)
            self.assertEqual({key: closed[0][key] for key in ("time", "open", "high", "low", "close", "volume")}, stored)

        with TempStore() as store:
            asyncio.run(run(store))

    def test_a_minute_that_closes_without_new_quotes_is_still_sent(self):
        async def run(store):
            collector = flush_collector(store)
            minute = int(datetime(2026, 11, 13, 10, 0, tzinfo=IST).timestamp())
            with FakeClock(minute + 30.0) as clock:
                collector.tick({"symbol": "F", "ltp": 100.0, "last_traded_time": minute + 30, "vol_traded_today": 1000})
                await one_flush(collector)
                collector.sent.clear()
                clock.now = minute + 75.0
                await one_flush(collector)
            closed = [message["closed"] for message in collector.sent if message["type"] == "quotes" and message.get("closed")]
            self.assertEqual([list(item) for item in closed], [["F"]])

        with TempStore() as store:
            asyncio.run(run(store))


class CandleMergeTests(unittest.TestCase):
    """Step 6 (M6, L18): one merge rule; pieces of a split minute add their volume."""

    def test_two_stream_pieces_of_one_minute_add_volume(self):
        with TempStore() as store:
            first = {"time": 600, "open": 100, "high": 101, "low": 99, "close": 100.5, "volume": 500}
            late = {"time": 600, "open": 104, "high": 104, "low": 98, "close": 104, "volume": 200}
            store.put_candles("A", [first], "stream")
            merged = store.put_candles("A", [late], "stream")
            expected = {"time": 600, "open": 100, "high": 104, "low": 98, "close": 104, "volume": 700}
            self.assertEqual(merged, [expected])
            self.assertEqual(store.candles("A"), [expected])

    def test_stream_piece_never_changes_an_audited_candles_volume_or_open(self):
        with TempStore() as store:
            store.put_candles("A", [{"time": 600, "open": 100, "high": 105, "low": 95, "close": 102, "volume": 900}], "history")
            merged = store.put_candles("A", [{"time": 600, "open": 101, "high": 106, "low": 101, "close": 101, "volume": 300}], "stream")
            self.assertEqual(merged, [{"time": 600, "open": 100, "high": 106, "low": 95, "close": 101, "volume": 900}])
            self.assertEqual(store.candle_source("A", 600), "history")

    def test_late_tick_adds_volume_and_the_browser_gets_the_merged_candle(self):
        async def run(store):
            collector = flush_collector(store)
            minute = int(datetime(2026, 11, 13, 10, 0, tzinfo=IST).timestamp())
            with FakeClock(minute + 30.0) as clock:
                collector.tick({"symbol": "F", "ltp": 100.0, "last_traded_time": minute + 30, "vol_traded_today": 1000})
                collector.tick({"symbol": "F", "ltp": 101.0, "last_traded_time": minute + 58, "vol_traded_today": 1500})
                collector.tick({"symbol": "F", "ltp": 104.5, "last_traded_time": minute + 59, "vol_traded_today": 2400})
                clock.now = minute + 60.2
                await one_flush(collector)
                collector.sent.clear()
                # A tick for 10:00 arrives after that minute was saved.
                collector.tick({"symbol": "F", "ltp": 104.0, "last_traded_time": minute + 59, "vol_traded_today": 2700})
                clock.now = minute + 60.9
                await one_flush(collector)
            expected = {"time": minute, "open": 100.0, "high": 104.5, "low": 100.0, "close": 104.0, "volume": 1700.0}
            self.assertEqual(store.candles("F"), [expected])
            quotes = [message for message in collector.sent if message["type"] == "quotes"]
            self.assertEqual([message["closed"]["F"] for message in quotes if message.get("closed")], [[expected]])
            # The fragment itself is never offered as the forming candle.
            self.assertTrue(all(not message["forming"].get("F") for message in quotes))
            self.assertEqual(collector.recent_candles("F"), [expected])

        with TempStore() as store:
            asyncio.run(run(store))

    def test_history_overlay_merges_a_pending_piece_into_the_saved_minute(self):
        with TempStore() as store:
            collector = Collector.__new__(Collector)
            collector.store = store
            saved = {"time": 600, "open": 100, "high": 104.5, "low": 100, "close": 104.5, "volume": 1400}
            store.put_candles("F", [saved], "stream")
            piece = {"time": 600, "open": 104, "high": 104, "low": 104, "close": 104, "volume": 300}
            newer = {"time": 660, "open": 105, "high": 105, "low": 105, "close": 105, "volume": 10}
            collector.pending_candles = {("F", 600): piece, ("F", 660): newer, ("G", 600): piece}
            bars = collector.overlay_pending("F", store.candles("F"))
            self.assertEqual(bars, [{"time": 600, "open": 100, "high": 104.5, "low": 100, "close": 104, "volume": 1700}, newer])
            self.assertEqual(store.candles("F"), [saved])     # the overlay itself saves nothing


if __name__ == "__main__":
    unittest.main()
