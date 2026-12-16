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
                clock.now = minute + 58.3
                collector.tick({"symbol": "F", "ltp": 101.0, "last_traded_time": minute + 58, "vol_traded_today": 1500})
                clock.now = minute + 59.4
                await one_flush(collector)
                clock.now = minute + 59.7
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
                clock.now = minute + 59.8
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


class SessionCalendarTests(unittest.TestCase):
    """Step 7 (M11): the session is 09:15-15:40 IST on weekdays before 7 Dec 2026, defined once."""

    @staticmethod
    def at(hour, minute, day=13):
        return int(datetime(2026, 11, day, hour, minute, tzinfo=IST).timestamp())

    def test_session_minutes_and_bounds(self):
        import market_session as session
        self.assertEqual((session.OPEN_MINUTE, session.close_minute(self.at(12, 0)), session.session_minutes(self.at(12, 0))), (555, 940, 385))
        self.assertFalse(session.is_session_time(self.at(9, 14)))
        self.assertTrue(session.is_session_time(self.at(9, 15)))
        self.assertTrue(session.is_session_time(self.at(15, 39)))
        self.assertFalse(session.is_session_time(self.at(15, 40)))
        self.assertFalse(session.is_session_time(self.at(10, 0, day=14)))        # Saturday
        self.assertEqual(session.session_bounds(self.at(12, 0)), (self.at(9, 15), self.at(15, 40)))
        self.assertEqual(session.minute_of_day(self.at(15, 39) + 59), 939)
        # Every module reads the same definition.
        import analytics, backtest, setups, store, tape
        self.assertIs(store.session_bounds, session.session_bounds)
        self.assertIs(service.is_market_candle_time, session.is_session_time)
        self.assertIs(analytics.session_bounds, session.session_bounds)
        self.assertIs(setups.session_bounds, session.session_bounds)
        self.assertIs(tape.session_minutes, session.session_minutes)
        self.assertEqual(backtest.day_bounds(datetime(2026, 11, 13).date()), (self.at(9, 15), self.at(15, 40)))

    def test_pre_open_ticks_make_no_candle_and_closing_session_ticks_do(self):
        collector = Collector.__new__(Collector)
        collector.quotes, collector.changed_quotes, collector.pending_candles = {}, {}, {}
        collector.last_tick, collector.socket_online, collector.socket = 0, True, object()
        with FakeClock(self.at(15, 36)):
            collector.tick({"symbol": "S", "ltp": 25000.0, "exch_feed_time": self.at(9, 5)})
            self.assertEqual(collector.pending_candles, {})
            self.assertEqual(collector.quotes["S"]["ltp"], 25000.0)             # the quote itself is still shown
            collector.tick({"symbol": "S", "ltp": 25010.0, "exch_feed_time": self.at(15, 35)})
            self.assertEqual(list(collector.pending_candles), [("S", self.at(15, 35))])
            collector.tick({"symbol": "S", "ltp": 25020.0, "exch_feed_time": self.at(15, 40)})
            self.assertEqual(list(collector.pending_candles), [("S", self.at(15, 35))])

    def test_saved_off_session_candles_are_not_read_back(self):
        with TempStore() as store:
            collector = Collector.__new__(Collector)
            collector.store = store
            day = datetime.now(IST).replace(hour=12, minute=0, second=0, microsecond=0)
            while day.weekday() >= 5 or day.timestamp() > time.time() - 86400:
                day = day.replace(day=day.day) - __import__("datetime").timedelta(days=1)
            at = lambda hour, minute: int(day.replace(hour=hour, minute=minute).timestamp())
            bar = lambda moment: {"time": moment, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 0}
            # The day's close is 15:45 from 7 Dec 2026 (15:40 before): its last in-session candle starts a minute earlier.
            close = service.close_minute(day.timestamp())
            last, after = at(close // 60, close % 60 - 1), at(close // 60, close % 60)
            store.put_candles("S", [bar(at(9, 5)), bar(at(9, 15)), bar(last), bar(after), bar(at(17, 45))], "history")
            self.assertEqual([row["time"] for row in collector.recent_candles("S")], [at(9, 15), last])

    def test_breadth_runs_through_the_closing_session(self):
        self.assertEqual(service.breadth_slot(datetime(2026, 11, 13, 15, 35, tzinfo=IST)), "2026-11-13 15:30")
        self.assertIsNone(service.breadth_slot(datetime(2026, 11, 13, 15, 40, tzinfo=IST)))
        self.assertIsNone(service.breadth_slot(datetime(2026, 11, 13, 9, 14, tzinfo=IST)))

    def test_tape_covers_the_whole_session(self):
        from tape import build_tape
        start = self.at(9, 15)
        bar = lambda moment, volume: {"time": moment, "open": 10, "high": 11, "low": 9, "close": 10, "volume": volume}
        chain = {"expiry": "17 NOV 2026", "atm": 25000, "observedAt": self.at(15, 39), "rows": [
            {"strike": 25000, "ce": {"symbol": "C", "ltp": 10}, "pe": {"symbol": "P", "ltp": 10}}]}
        tape = build_tape(chain, {"C": [bar(start, 5), bar(self.at(15, 37), 7)], "P": []}, [], start, self.at(16, 0), 5)
        self.assertEqual(tape["columns"], 77)                                    # 385 minutes / 5
        self.assertEqual(tape["rows"][0]["ce"]["cells"][76][4], 7)               # the 15:35 bucket


def futures_sessions(days, today_minutes, open_volume=1000, quiet_volume=100, today_open_volume=None):
    """1m futures candles: `days` full earlier sessions (heavy first 5 minutes) and the first minutes of today.

    days/today are (year, month, day) tuples. Price drifts up 3 points a minute so the bar direction is positive.
    """
    bars = []
    *earlier, today = days
    for index, day in enumerate(days):
        start = int(datetime(*day, 9, 15, tzinfo=IST).timestamp())
        count = today_minutes if day == today else 385
        for minute in range(count):
            heavy = open_volume if day != today or today_open_volume is None else today_open_volume
            price = 25000 + index * 10 + minute * 3
            bars.append({"time": start + minute * 60, "open": price, "high": price + 3, "low": price - 1,
                         "close": price + 3, "volume": heavy if minute < 5 else quiet_volume})
    return bars


WEEK = [(2026, 11, 2), (2026, 11, 3), (2026, 11, 4), (2026, 11, 5), (2026, 11, 6)]
MONDAY = (2026, 11, 9)


class VolumeBaselineTests(unittest.TestCase):
    """Step 8 (M7): volume is compared with the same 5-minute slot of earlier sessions."""

    def test_monday_opening_bar_is_scored_against_last_weeks_opening_bars(self):
        from analytics import directional_meter
        future = futures_sessions(WEEK + [MONDAY], today_minutes=6)
        now = int(datetime(*MONDAY, 9, 21, 5, tzinfo=IST).timestamp())
        factor = next(f for f in directional_meter([], future, now=now)["factors"] if f["key"] == "volume")
        # 5 x 1000 today against an average of 5 x 1000 at 09:15 on the five earlier sessions.
        self.assertIsNotNone(factor["score"], factor["evidence"])
        self.assertIn("1.00×", factor["evidence"])
        self.assertIn("same time", factor["evidence"])
        self.assertEqual(factor["score"], 4)          # up bar on ordinary volume: mild, not a spike

    def test_an_ordinary_open_is_not_a_spike_against_yesterdays_afternoon(self):
        from analytics import volume_baseline, _completed
        future = futures_sessions(WEEK + [MONDAY], today_minutes=6)
        now = int(datetime(*MONDAY, 9, 21, 5, tzinfo=IST).timestamp())
        five = _completed(future, 5, now)
        average, label = volume_baseline(five, five[-1]["time"])
        self.assertEqual(average, 5000)
        self.assertIn("5 sessions", label)
        # A truly heavy open still reads as heavy.
        heavy = _completed(futures_sessions(WEEK + [MONDAY], today_minutes=6, today_open_volume=3000), 5, now)
        self.assertEqual(heavy[-1]["volume"] / volume_baseline(heavy, heavy[-1]["time"])[0], 3.0)

    def test_falls_back_to_prior_bars_counted_across_sessions_when_history_is_short(self):
        from analytics import volume_baseline, _completed
        future = futures_sessions([(2026, 11, 6), MONDAY], today_minutes=6)      # one earlier session only
        now = int(datetime(*MONDAY, 9, 21, 5, tzinfo=IST).timestamp())
        five = _completed(future, 5, now)
        average, label = volume_baseline(five, five[-1]["time"])
        self.assertEqual(average, 500)                 # Friday's last 20 bars: 5 x 100
        self.assertIn("prior 20 bars", label)
        self.assertEqual(volume_baseline(five[-3:], five[-1]["time"], fallback_minimum=10), (None, None))

    def test_setups_use_the_same_baseline(self):
        from setups import Context
        future = futures_sessions(WEEK + [MONDAY], today_minutes=6)
        now = int(datetime(*MONDAY, 9, 21, 5, tzinfo=IST).timestamp())
        context = Context([], future, None, None, now)
        bar_time = int(datetime(*MONDAY, 9, 15, tzinfo=IST).timestamp())
        self.assertEqual(context.volume_ratio(bar_time), 1.0)
        self.assertIn("same time", context.volume_check(bar_time, 1.3)["detail"])
        self.assertFalse(context.volume_check(bar_time, 1.3)["ok"])

    def test_collector_gives_the_calculations_enough_sessions(self):
        collector = Collector.__new__(Collector)
        collector.chain, collector.future_symbol = {"expiry": "17 NOV 2026", "rows": []}, "FUT"
        asked = []

        def recent_candles(symbol, days=93):
            asked.append((symbol, days))
            return []
        collector.recent_candles = recent_candles
        collector.direction(None, 1_800_000_000)
        collector.setup_snapshot({"factors": []}, 1_800_000_000)
        future_days = [days for symbol, days in asked if symbol == "FUT"]
        self.assertEqual(len(future_days), 2)
        self.assertTrue(all(days >= 10 for days in future_days), future_days)   # covers 5 sessions plus weekends and holidays


class ClockSkewTests(unittest.TestCase):
    """Step 12 (M12): live/stale and the minute boundary do not depend on the PC clock matching the exchange."""

    def setUp(self):
        self.real_monotonic = service._monotonic
        self.mono = 1000.0
        service._monotonic = lambda: self.mono

    def tearDown(self):
        service._monotonic = self.real_monotonic

    @staticmethod
    def collector():
        collector = Collector.__new__(Collector)
        collector.quotes, collector.changed_quotes, collector.pending_candles = {}, {}, {}
        collector.last_tick, collector.socket_online, collector.socket = 0, True, object()
        collector.app_id = collector.secret = collector.token = "x"
        return collector

    def test_feed_is_live_while_ticks_arrive_even_if_the_pc_clock_is_20_seconds_ahead(self):
        collector = self.collector()
        exchange = int(datetime(2026, 11, 13, 10, 0, 30, tzinfo=IST).timestamp())
        with FakeClock(exchange + 20.0):                       # PC clock 20 s ahead of the exchange
            collector.tick({"symbol": "S", "ltp": 25000.0, "exch_feed_time": exchange})
            self.assertEqual(collector.status_mode(), "live")
            self.mono += 14
            self.assertEqual(collector.status_mode(), "live")
            self.mono += 2                                     # 16 s with no tick received
            self.assertEqual(collector.status_mode(), "stale")
            collector.tick({"symbol": "S", "ltp": 25001.0, "exch_feed_time": exchange + 16})
            self.assertEqual(collector.status_mode(), "live")

    def test_a_collector_that_never_received_a_tick_is_not_live(self):
        collector = self.collector()
        self.assertEqual(collector.status_mode(), "stale")

    def test_exchange_clock_estimate_follows_recent_ticks_and_ignores_old_trade_times(self):
        collector = self.collector()
        exchange = int(datetime(2026, 11, 13, 10, 0, 30, tzinfo=IST).timestamp())
        with FakeClock(exchange + 5.0):                        # PC clock 5 s ahead
            self.assertEqual(collector.exchange_now(), exchange + 5.0)     # no tick yet: the PC clock
            collector.tick({"symbol": "S", "ltp": 25000.0, "exch_feed_time": exchange})
            self.assertEqual(collector.exchange_now(), exchange)
            # An illiquid option reports a trade from 40 minutes ago: not a clock reading.
            collector.tick({"symbol": "O", "ltp": 12.0, "last_traded_time": exchange - 2400})
            self.assertEqual(collector.exchange_now(), exchange)
            self.mono += 300                                   # no ticks for 5 minutes: fall back to the PC clock
            self.assertEqual(collector.exchange_now(), exchange + 5.0)

    def test_minute_is_not_closed_early_when_the_pc_clock_is_ahead(self):
        async def run(store):
            collector = flush_collector(store)
            minute = int(datetime(2026, 11, 13, 10, 0, tzinfo=IST).timestamp())
            with FakeClock(minute + 57.0 + 5) as clock:        # exchange 10:00:57, PC 10:01:02
                collector.tick({"symbol": "F", "ltp": 100.0, "last_traded_time": minute + 57, "vol_traded_today": 1000})
                await one_flush(collector)
                self.assertEqual(store.candles("F"), [])       # the exchange minute has not ended
                self.assertIn(("F", minute), collector.pending_candles)
                clock.now = minute + 61.0 + 5                  # exchange 10:01:01
                collector.tick({"symbol": "F", "ltp": 101.0, "last_traded_time": minute + 61, "vol_traded_today": 1100})
                await one_flush(collector)
                self.assertEqual([bar["time"] for bar in store.candles("F")], [minute])

        with TempStore() as store:
            service._monotonic = self.real_monotonic           # the event loop needs the real clock
            asyncio.run(run(store))


class ChainValueTests(unittest.TestCase):
    """Step 13 (L13): ATM IV with one side missing, and a chain without a spot price."""

    @staticmethod
    def response(ce_iv=12, pe_iv=12, spot=25010):
        response = chain_response("13 OCT 2026")
        for leg in response["data"]["optionsChain"]:
            if leg.get("strike_price") == 25000:
                leg["greeks"]["iv"] = ce_iv if leg["option_type"] == "CE" else pe_iv
        if spot is None:
            response["data"]["optionsChain"] = [leg for leg in response["data"]["optionsChain"] if leg["option_type"]]
        return response

    def test_atm_iv_uses_only_the_sides_that_have_an_iv(self):
        from analytics import normalize_chain
        atm_iv = lambda **kw: normalize_chain(self.response(**kw), "13 OCT 2026", 1_800_000_000)["analytics"]["atmIv"]
        self.assertEqual(atm_iv(ce_iv=12, pe_iv=14), 13)
        self.assertEqual(atm_iv(ce_iv=0, pe_iv=14), 14)        # was 7: half the real IV
        self.assertEqual(atm_iv(ce_iv=12, pe_iv=0), 12)
        self.assertEqual(atm_iv(ce_iv=0, pe_iv=0), 0)

    def test_a_chain_without_a_spot_price_is_rejected(self):
        from analytics import normalize_chain
        with self.assertRaisesRegex(ValueError, "spot"):
            normalize_chain(self.response(spot=None), "13 OCT 2026", 1_800_000_000)


async def longest_pause(work, tick=.01):
    """Run `work` while a heartbeat ticks on the event loop; return the longest gap between heartbeats."""
    worst, running = 0.0, True

    async def heartbeat():
        nonlocal worst
        last = time.perf_counter()
        while running:
            await asyncio.sleep(tick)
            now = time.perf_counter()
            worst = max(worst, now - last)
            last = now
    beat = asyncio.create_task(heartbeat())
    await asyncio.sleep(0)          # let the heartbeat start before the work begins
    try:
        await work()
    finally:
        running = False
        await beat
    return worst


class EventLoopTests(unittest.TestCase):
    """Step 14: heavy calculations run off the event loop, so ticks and browser updates are not held up."""

    def test_direction_score_does_not_block_the_loop_and_is_still_broadcast(self):
        real = service.directional_meter

        def slow(*args, **kwargs):
            time.sleep(.4)
            return real(*args, **kwargs)

        async def run(store):
            collector = flush_collector(store)
            collector.chain, collector.future_symbol = {"expiry": "17 NOV 2026", "rows": [], "atm": 25000}, "FUT"
            minute = int(datetime(2026, 11, 13, 10, 0, tzinfo=IST).timestamp())
            with FakeClock(minute + 30.0) as clock:
                collector.tick({"symbol": "F", "ltp": 100.0, "last_traded_time": minute + 30, "vol_traded_today": 1000})
                clock.now = minute + 61.0

                async def work():
                    task = asyncio.create_task(collector.flush_loop())
                    await asyncio.sleep(1.2)
                    task.cancel()
                pause = await longest_pause(work)
            self.assertLess(pause, .2, f"event loop paused {pause:.2f}s")
            analysis = [message for message in collector.sent if message["type"] == "analysis"]
            self.assertEqual(len(analysis), 1)
            self.assertIn("direction", analysis[0])
            self.assertIn("setups", analysis[0])

        service.directional_meter = slow
        try:
            with TempStore() as store:
                asyncio.run(run(store))
        finally:
            service.directional_meter = real

    def test_chain_modelling_does_not_block_the_loop(self):
        real = service.normalize_chain

        def slow(*args, **kwargs):
            time.sleep(.4)
            return real(*args, **kwargs)

        async def run(store):
            collector = chain_collector(store)
            collector.expiry_map = {e: str(i + 1) for i, e in enumerate(EXPIRIES)}
            collector.expiry = "13 OCT 2026"

            async def call(method, params):
                return chain_response("13 OCT 2026")
            collector.call = call
            pause = await longest_pause(collector.fetch_chain)
            self.assertLess(pause, .2, f"event loop paused {pause:.2f}s")
            self.assertEqual(collector.chain["expiry"], "13 OCT 2026")
            self.assertIsNotNone(store.latest_chain("13 OCT 2026"))

        service.normalize_chain = slow
        try:
            with TempStore() as store:
                asyncio.run(run(store))
        finally:
            service.normalize_chain = real

    def test_direction_is_computed_once_per_minute_for_unchanged_candles(self):
        real, calls = service.directional_meter, []

        def counting(*args, **kwargs):
            calls.append(kwargs.get("now"))
            return real(*args, **kwargs)

        service.directional_meter = counting
        try:
            collector = Collector.__new__(Collector)
            collector.chain, collector.future_symbol = {"expiry": "17 NOV 2026", "rows": []}, "FUT"
            candles = {"NSE:NIFTY50-INDEX": [{"time": 600, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 0}], "FUT": []}
            collector.recent_candles = lambda symbol, days=93: candles[symbol]
            first = collector.direction(None, 1_800_000_010)
            self.assertIs(collector.direction(None, 1_800_000_050), first)        # same minute, same candles
            self.assertEqual(len(calls), 1)
            collector.direction(None, 1_800_000_070)                              # next minute
            self.assertEqual(len(calls), 2)
            candles["NSE:NIFTY50-INDEX"] = candles["NSE:NIFTY50-INDEX"] + [{"time": 660, "open": 1, "high": 1, "low": 1, "close": 2, "volume": 0}]
            collector.direction(None, 1_800_000_075)                              # a new candle arrived
            self.assertEqual(len(calls), 3)
        finally:
            service.directional_meter = real


if __name__ == "__main__":
    unittest.main()
