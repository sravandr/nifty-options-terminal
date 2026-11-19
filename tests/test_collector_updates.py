import asyncio
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from analytics import chain_summary, normalize_chain
from service import LOCAL, SPOT, VIX, Collector, Store
from store import decode_payload, encode_payload

IST = ZoneInfo("Asia/Kolkata")


def sample_chain(ltp_change=None):
    legs = [{"option_type": "", "ltp": 25010}]
    for strike in range(24750, 25251, 50):
        for side in ("CE", "PE"):
            leg = {"option_type": side, "strike_price": strike, "symbol": f"NSE:TEST{strike}{side}",
                   "ltp": 100 if strike == 25000 else 50, "bid": 99, "ask": 101,
                   "oi": 1000 + abs(strike - 25000), "oich": 30, "volume": 150,
                   "greeks": {"iv": 12, "delta": .25 if side == "CE" else -.25,
                              "gamma": .001, "theta": -2, "vega": 8}}
            if ltp_change is not None:
                leg["ltpch"] = ltp_change
            legs.append(leg)
    return {"s": "ok", "data": {"optionsChain": legs, "indiavixData": {"ltp": 14}}}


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


class StreamCandleTests(unittest.TestCase):
    def test_stream_minute_never_wipes_audited_volume_or_open(self):
        with TempStore() as store:
            bar = {"time": 1_000_020, "open": 100, "high": 105, "low": 95, "close": 102, "volume": 900}
            store.put_candles("A", [bar], "history")
            store.put_candles("A", [{"time": 1_000_020, "open": 101, "high": 101, "low": 101,
                                     "close": 101, "volume": 0}], "stream")
            saved = store.candles("A")[0]
            self.assertEqual((saved["open"], saved["high"], saved["low"], saved["close"], saved["volume"]),
                             (100, 105, 95, 101, 900))
            with store.connect() as db:
                self.assertEqual(db.execute("SELECT source FROM candles").fetchone()[0], "history")
            # Audited history remains authoritative.
            store.put_candles("A", [dict(bar, close=103, volume=950)], "history")
            self.assertEqual(store.candles("A")[0]["volume"], 950)

    def _collector(self):
        collector = Collector.__new__(Collector)
        collector.quotes, collector.changed_quotes, collector.pending_candles = {}, {}, {}
        collector.last_tick = 0
        return collector

    def test_bid_ask_repeat_is_ignored_and_volume_comes_from_day_total(self):
        import service
        collector = self._collector()
        minute = int(datetime(2026, 9, 28, 10, 0, tzinfo=IST).timestamp())
        original_time = service.time.time
        service.time.time = lambda: minute + 3600
        try:
            collector.tick({"symbol": "X", "ltp": 10, "last_traded_time": minute + 5, "vol_traded_today": 1000})
            collector.tick({"symbol": "X", "ltp": 11, "last_traded_time": minute + 20, "vol_traded_today": 1075})
            # Same trade repeated with a new bid/ask: no candle mutation.
            collector.pending_candles[("X", minute)]["close"] = 11
            collector.tick({"symbol": "X", "ltp": 11, "last_traded_time": minute + 20,
                            "vol_traded_today": 1075, "bid_price": 10.9, "ask_price": 11.1})
            # Ten minutes later only the quote changes; the old trade minute is untouched.
            collector.pending_candles.clear()
            collector.tick({"symbol": "X", "ltp": 11, "last_traded_time": minute + 20,
                            "vol_traded_today": 1075, "bid_price": 10.8})
            self.assertEqual(collector.pending_candles, {})
            collector.tick({"symbol": "X", "ltp": 12, "last_traded_time": minute + 70, "vol_traded_today": 1100})
            candle = collector.pending_candles[("X", minute + 60)]
            self.assertEqual((candle["open"], candle["close"], candle["volume"]), (12, 12, 25))
            self.assertEqual(collector.quotes["X"]["bid"], None)
        finally:
            service.time.time = original_time

    def test_reconnect_drops_the_volume_baseline(self):
        import service
        collector = self._collector()
        collector.subscribed = set()
        collector.refresh_subscriptions = lambda: None
        collector.history_wakeup = asyncio.Event()
        minute = int(datetime(2026, 9, 28, 10, 0, tzinfo=IST).timestamp())
        original_time = service.time.time
        service.time.time = lambda: minute + 3600
        try:
            collector.tick({"symbol": "X", "ltp": 10, "last_traded_time": minute + 5, "vol_traded_today": 1000})
            collector.socket_opened()
            collector.tick({"symbol": "X", "ltp": 11, "last_traded_time": minute + 300, "vol_traded_today": 9000})
            self.assertEqual(collector.pending_candles[("X", minute + 300)]["volume"], 0)
            collector.tick({"symbol": "X", "ltp": 12, "last_traded_time": minute + 310, "vol_traded_today": 9050})
            self.assertEqual(collector.pending_candles[("X", minute + 300)]["volume"], 50)
        finally:
            service.time.time = original_time

    def test_first_tick_has_no_volume_baseline(self):
        import service
        collector = self._collector()
        minute = int(datetime(2026, 9, 28, 10, 0, tzinfo=IST).timestamp())
        original_time = service.time.time
        service.time.time = lambda: minute + 3600
        try:
            collector.tick({"symbol": "X", "ltp": 10, "last_traded_time": minute + 5, "vol_traded_today": 5000})
            self.assertEqual(collector.pending_candles[("X", minute)]["volume"], 0)
        finally:
            service.time.time = original_time


class SnapshotStorageTests(unittest.TestCase):
    def test_payloads_are_compressed_and_legacy_text_rows_still_read(self):
        with TempStore() as store:
            chain = normalize_chain(sample_chain(), "29 SEP 2026", 1000)
            store.put_chain(chain, sample_chain())
            with store.connect() as db:
                payload, = db.execute("SELECT payload FROM raw_chain_snapshots").fetchone()
                self.assertIsInstance(payload, bytes)
                self.assertLess(len(payload), len(str(sample_chain())) / 3)
                db.execute("INSERT INTO chain_snapshots VALUES (?,?,?)",
                           ("29 SEP 2026", 2000, '{"expiry":"29 SEP 2026","observedAt":2000,"rows":[]}'))
            self.assertEqual(store.latest_chain("29 SEP 2026")["observedAt"], 2000)
            self.assertEqual(decode_payload(encode_payload({"a": 1})), {"a": 1})

    def test_summary_carries_straddle_max_pain_and_build_up_inputs(self):
        chain = normalize_chain(sample_chain(ltp_change=-3.5), "29 SEP 2026", 1000)
        summary = chain_summary(chain)
        self.assertEqual(summary["straddle"], 200)
        self.assertEqual(summary["maxPain"], 25000)
        self.assertTrue(summary["gexOk"])
        self.assertEqual(chain["rows"][0]["ce"]["ltpChange"], -3.5)
        self.assertIsNone(normalize_chain(sample_chain(), "29 SEP 2026", 1000)["rows"][0]["ce"]["ltpChange"])

    def test_trend_and_session_use_summaries_and_backfill_old_rows(self):
        with TempStore() as store:
            expiry = "29 SEP 2026"
            morning = int(datetime(2026, 9, 21, 9, 18, tzinfo=IST).timestamp())
            for offset in (0, 180, 86400):
                store.put_chain(normalize_chain(sample_chain(), expiry, morning + offset))
            # A pre-upgrade snapshot without a summary row is summarized on demand.
            legacy = normalize_chain(sample_chain(), expiry, morning + 360)
            with store.connect() as db:
                db.execute("INSERT INTO chain_snapshots VALUES (?,?,?)",
                           (expiry, legacy["observedAt"], encode_payload(legacy)))
            self.assertEqual([p["time"] for p in store.chain_trend(expiry)], [morning + 86400])
            session = store.chain_session(expiry, morning)
            self.assertEqual([p["observedAt"] for p in session], [morning, morning + 180, morning + 360])
            self.assertEqual(len(store.gex_session(expiry, morning)), 3)

    def test_candle_time_index_is_dropped(self):
        with TempStore() as store:
            with store.connect() as db:
                names = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='index'")}
            self.assertNotIn("candles_time", names)


class ChainCadenceTests(unittest.TestCase):
    def _collector(self):
        collector = Collector.__new__(Collector)
        collector.expiry_map = {e: str(i) for i, e in enumerate(
            ["06 OCT 2026", "13 OCT 2026", "20 OCT 2026", "27 OCT 2026", "29 DEC 2026"])}
        collector.expiry = "13 OCT 2026"
        collector.chain_fetched_at = {}
        return collector

    def test_far_expiries_refresh_less_often(self):
        collector = self._collector()
        now = 10_000.0
        self.assertEqual(collector.due_expiries(now), ["06 OCT 2026", "20 OCT 2026", "27 OCT 2026", "29 DEC 2026"])
        collector.chain_fetched_at = {e: now - 200 for e in collector.expiry_map}
        self.assertEqual(collector.due_expiries(now), ["06 OCT 2026", "20 OCT 2026"])
        collector.chain_fetched_at["29 DEC 2026"] = now - 900
        self.assertIn("29 DEC 2026", collector.due_expiries(now))

    def test_routine_refresh_sends_one_chain_not_full_snapshot(self):
        async def run(store):
            collector = self._collector()
            collector.store = store
            collector.chains, collector.chain = {}, None
            collector.future_symbol = "NSE:NIFTY26OCTFUT"
            store.put_meta("future_resolution_date", datetime.now(IST).date().isoformat())
            collector.last_structure = None
            collector.socket_online = False
            collector.history_wakeup = asyncio.Event()
            collector.summary = lambda: {"full": True}
            messages = []
            expiries = list(collector.expiry_map)

            async def broadcast(message):
                messages.append(message)

            async def call(method, params):
                response = sample_chain()
                response["data"]["expiryData"] = [
                    {"date": datetime.strptime(e, "%d %b %Y").strftime("%d-%m-%Y"), "expiry": i + 1}
                    for i, e in enumerate(expiries)]
                return response

            collector.broadcast, collector.call = broadcast, call
            await collector.fetch_chain()
            await collector.fetch_chain("20 OCT 2026")
            await collector.fetch_chain()
            self.assertEqual([m["type"] for m in messages], ["snapshot", "chain", "chain"])
            self.assertEqual(messages[1]["expiry"], "20 OCT 2026")
            self.assertFalse(messages[1]["selected"])
            self.assertTrue(messages[2]["selected"])
            collector.expiry = "20 OCT 2026"
            await collector.fetch_chain()
            self.assertEqual(messages[-1]["type"], "snapshot")

        with TempStore() as store:
            asyncio.run(run(store))


class WatchTests(unittest.TestCase):
    def test_expired_watches_are_pruned_once_all_expiries_are_loaded(self):
        with TempStore() as store:
            collector = Collector.__new__(Collector)
            collector.store = store
            collector.expiry_map = {"13 OCT 2026": "1"}
            live = {"rows": [{"strike": 1, "ce": {"symbol": "LIVE-CE"}, "pe": {"symbol": "LIVE-PE"}}]}
            collector.chains = {"13 OCT 2026": live, "06 OCT 2026": {"rows": [
                {"strike": 1, "ce": {"symbol": "OLD-CE"}, "pe": {"symbol": "OLD-PE"}}]}}
            collector.watch_order = ["OLD-CE", "LIVE-PE"]
            collector.watched = set(collector.watch_order)
            collector.prune_watches()
            self.assertEqual(collector.watch_order, ["LIVE-PE"])
            self.assertEqual(store.meta("watched_symbols"), '["LIVE-PE"]')
            self.assertNotIn("06 OCT 2026", collector.chains)

    def test_optional_socket_limit_keeps_newest_watches(self):
        import service
        collector = Collector.__new__(Collector)
        rows = [{"strike": 30000 + i * 50, "ce": {"symbol": f"W{i}CE"}, "pe": {"symbol": f"W{i}PE"}}
                for i in range(10)]
        collector.chain = None
        collector.chains = {"20 OCT 2026": {"rows": rows}}
        collector.expiry_map = {"20 OCT 2026": "1"}
        collector.future_symbol = ""
        collector.store = type("S", (), {"meta": lambda self, key: None})()
        collector.watch_order = [leg["symbol"] for row in rows for leg in (row["ce"], row["pe"])]
        collector.watched = set(collector.watch_order)
        original = service.SOCKET_SYMBOL_LIMIT
        service.SOCKET_SYMBOL_LIMIT = 5
        try:
            wanted = collector.wanted_symbols()
            self.assertEqual(len(wanted), 5)
            self.assertTrue({SPOT, VIX, "W9PE", "W9CE", "W8PE"} == wanted)
        finally:
            service.SOCKET_SYMBOL_LIMIT = original


class FeedTaskTests(unittest.TestCase):
    def test_relogin_cancels_previous_generation_loops(self):
        async def run():
            collector = Collector.__new__(Collector)
            collector.generation = 0
            sleeper = asyncio.create_task(asyncio.sleep(60))
            collector.feed_tasks = [sleeper]
            collector.socket = None
            collector.store = type("S", (), {"meta": lambda self, key: datetime.now(IST).date().isoformat()})()

            class Stop(Exception):
                pass

            async def announce():
                raise Stop

            collector.announce_activity = announce
            with self.assertRaises(Stop):
                await collector.start_feed()
            await asyncio.sleep(0)
            self.assertTrue(sleeper.cancelled())
            self.assertEqual(collector.feed_tasks, [])

        asyncio.run(run())


class CandleCacheTests(unittest.TestCase):
    def test_cache_folds_stream_minutes_and_reloads_after_audit(self):
        with TempStore() as store:
            collector = Collector.__new__(Collector)
            collector.store = store
            # Candles are read back only inside the session: use noon of the latest finished weekday.
            day = datetime.now(IST).replace(hour=12, minute=0, second=0, microsecond=0) - timedelta(days=1)
            while day.weekday() >= 5:
                day -= timedelta(days=1)
            now = int(day.timestamp())
            store.put_candles(SPOT, [{"time": now - 120, "open": 1, "high": 2, "low": 1, "close": 2, "volume": 0}], "history")
            self.assertEqual(len(collector.recent_candles(SPOT)), 1)
            # Stream minutes are merged once, by the store; the cache takes what was saved.
            collector._cache_store(SPOT, store.put_candles(SPOT, [
                {"time": now - 60, "open": 3, "high": 3, "low": 3, "close": 3, "volume": 0},
                {"time": now - 120, "open": 9, "high": 5, "low": 0.5, "close": 4, "volume": 0}], "stream"))
            rows = collector.recent_candles(SPOT)
            self.assertEqual([(r["time"], r["open"], r["high"], r["low"], r["close"]) for r in rows],
                             [(now - 120, 1, 5, .5, 4), (now - 60, 3, 3, 3, 3)])
            store.put_candles(SPOT, [{"time": now - 180, "open": 1, "high": 1, "low": 1, "close": 1, "volume": 0}], "history")
            self.assertEqual(len(collector.recent_candles(SPOT)), 2)  # cached until invalidated
            collector._cache_invalidate(SPOT)
            self.assertEqual(len(collector.recent_candles(SPOT)), 3)  # reloaded from the store


class ApiTests(unittest.TestCase):
    def test_history_since_and_chain_session_routes(self):
        from aiohttp.test_utils import TestClient, TestServer
        from service import make_app

        async def run():
            async with TestClient(TestServer(make_app())) as client:
                response = await client.get("/api/history?kind=spot&since=abc")
                self.assertEqual(response.status, 400)
                response = await client.get("/api/history?kind=spot&since=1", headers={"Accept-Encoding": "gzip"})
                self.assertEqual(response.status, 200)
                self.assertEqual((await response.json())["since"], 1)
                response = await client.get("/api/chain-session?expiry=NOPE")
                self.assertEqual(response.status, 404)

        asyncio.run(run())


class OptionDataTests(unittest.TestCase):
    """Behaviour confirmed against a live FYERS sample (21 OCT 2026, 27 OCT expiry)."""

    def _live_like(self):
        response = sample_chain()
        response["data"]["callOi"], response["data"]["putOi"] = 235947595, 164982545
        response["data"]["optionsChain"][0].update(fp=25040.5)
        for leg in response["data"]["optionsChain"][1:]:
            leg["greeks"]["gamma"] = round(leg["greeks"]["gamma"], 3)
        return response

    def test_gamma_is_recomputed_from_iv_and_fyers_value_is_kept(self):
        chain = normalize_chain(self._live_like(), "29 SEP 2026", int(datetime(2026, 9, 23, 15, 30, tzinfo=IST).timestamp()))
        atm = next(row for row in chain["rows"] if row["strike"] == 25000)
        far = next(row for row in chain["rows"] if row["strike"] == 24750)
        self.assertEqual(atm["ce"]["gammaFyers"], .001)
        self.assertNotEqual(atm["ce"]["gamma"], .001)
        self.assertGreater(atm["ce"]["gamma"], far["ce"]["gamma"])
        self.assertIn("recomputed from FYERS IV", chain["gex"]["method"])

    def test_whole_expiry_pcr_and_basis_from_chain_fields(self):
        chain = normalize_chain(self._live_like(), "29 SEP 2026", 1000)
        self.assertAlmostEqual(chain["analytics"]["pcr"], 164982545 / 235947595)
        self.assertEqual(chain["analytics"]["pcrScope"], "expiry")
        self.assertEqual(chain["future"], 25040.5)
        self.assertEqual(chain["analytics"]["basis"], 30.5)
        plain = normalize_chain(sample_chain(), "29 SEP 2026", 1000)
        self.assertEqual(plain["analytics"]["pcrScope"], "strikes")
        self.assertIsNone(plain["future"])

    def test_intraday_context_reports_oi_flow_and_opening_values(self):
        from analytics import _lite, intraday_context
        opening = normalize_chain(sample_chain(), "29 SEP 2026", 1000)
        earlier = normalize_chain(sample_chain(), "29 SEP 2026", 1100)
        current = normalize_chain(sample_chain(), "29 SEP 2026", 2900)
        row = next(r for r in current["rows"] if r["strike"] == 25050)
        row["ce"]["oi"] += 500
        row["pe"]["oi"] -= 200
        next(r for r in earlier["rows"] if r["strike"] == 25050)["ce"]["oi"] += 300
        context = intraday_context(current, _lite(opening), _lite(earlier))
        flow = next(r for r in context["rows"] if r["strike"] == 25050)
        self.assertEqual((flow["ceDay"], flow["ceWindow"], flow["peDay"]), (500, 200, -200))
        self.assertEqual(context["top"]["ceAddDay"][0], {"strike": 25050, "change": 500})
        self.assertEqual(context["top"]["peCutWindow"][0]["strike"], 25050)
        self.assertEqual(context["straddleOpen"], 200)
        self.assertEqual(context["windowMinutes"], 30)

    def test_collector_tracks_session_open_and_window(self):
        async def run(store):
            collector = Collector.__new__(Collector)
            collector.store = store
            expiry = "29 SEP 2026"
            day = datetime(2026, 9, 23, 9, 18, tzinfo=IST)
            first = normalize_chain(sample_chain(), expiry, int(day.timestamp()))
            store.put_chain(first)
            results = []
            for minutes in (3, 33, 36, 63):
                chain = normalize_chain(sample_chain(), expiry, int(day.timestamp()) + minutes * 60)
                chain["rows"][5]["ce"]["oi"] += minutes
                results.append(await collector.intraday_for(chain))
            self.assertTrue(all(item["openAt"] == first["observedAt"] for item in results))
            self.assertEqual([item["windowMinutes"] for item in results], [3, 30, 33, 30])

        with TempStore() as store:
            asyncio.run(run(store))

    def test_profile_bases_track_previous_window_and_open(self):
        async def run(store):
            collector = Collector.__new__(Collector)
            collector.store = store
            expiry = "29 SEP 2026"
            day = int(datetime(2026, 9, 23, 9, 18, tzinfo=IST).timestamp())
            results = []
            for minutes in (0, 3, 33):
                chain = normalize_chain(sample_chain(), expiry, day + minutes * 60)
                for row in chain["rows"]:
                    row["ce"]["oi"] += minutes
                    row["pe"]["volume"] += minutes * 10
                results.append(await collector.intraday_for(chain))
                store.put_chain(chain)
            bases = results[-1]["bases"]
            self.assertEqual(bases["prev"]["t"], day + 180)
            self.assertEqual(bases["window"]["t"], day + 180)
            self.assertEqual(bases["open"]["t"], day)
            self.assertEqual(bases["prev"]["rows"]["25000"][0], 1000 + 3)
            self.assertEqual(bases["open"]["rows"]["25000"][3], 150)
            self.assertIsNone(results[0]["bases"]["prev"])
            # A restart reloads the previous snapshot from the database.
            collector.chain_history = {}
            chain = normalize_chain(sample_chain(), expiry, day + 36 * 60)
            reloaded = await collector.intraday_for(chain)
            self.assertEqual(reloaded["bases"]["prev"]["t"], day + 33 * 60)

        with TempStore() as store:
            asyncio.run(run(store))

    def test_old_summaries_are_upgraded_with_oi_walls(self):
        with TempStore() as store:
            chain = normalize_chain(sample_chain(), "29 SEP 2026", int(datetime(2026, 9, 21, 10, 0, tzinfo=IST).timestamp()))
            store.put_chain(chain)
            with store.connect() as db:
                db.execute("UPDATE chain_summary SET data=json_remove(data,'$.v','$.maxCeOi')")
            session = store.chain_session("29 SEP 2026", chain["observedAt"])
            self.assertEqual(session[0]["v"], __import__("analytics").SUMMARY_VERSION)
            self.assertEqual(session[0]["maxCeOi"], 24750)

    def test_socket_order_flow_fields_reach_the_browser_quote(self):
        collector = Collector.__new__(Collector)
        collector.quotes, collector.changed_quotes, collector.pending_candles = {}, {}, {}
        collector.last_tick = 0
        collector.tick({"symbol": "X", "ltp": 10, "last_traded_time": 1, "avg_trade_price": 9.5,
                        "tot_buy_qty": 700, "tot_sell_qty": 300, "bid_size": 50, "ask_size": 25,
                        "high_price": 12, "low_price": 8, "prev_close_price": 11})
        quote = collector.quotes["X"]
        self.assertEqual((quote["vwap"], quote["buyQty"], quote["sellQty"], quote["bidSize"], quote["high"]),
                         (9.5, 700, 300, 50, 12))


class SocketErrorTests(unittest.TestCase):
    def _collector(self):
        collector = Collector.__new__(Collector)
        collector.quotes, collector.changed_quotes, collector.pending_candles = {}, {}, {}
        collector.last_tick, collector.error = 0, ""
        collector.subscribed = set()
        calls = []

        class Socket:
            def subscribe(self, symbols, data_type):
                calls.append(("sub", tuple(symbols)))

            def unsubscribe(self, symbols, data_type):
                calls.append(("unsub", tuple(symbols)))

        collector.socket, collector.socket_online = Socket(), True
        return collector, calls

    def test_rejected_request_keeps_the_feed_online(self):
        collector, _ = self._collector()
        collector.socket_error({"code": -300, "message": "Please provide a valid symbol", "s": "error"})
        self.assertTrue(collector.socket_online)
        collector.socket_error("{'code': -300, 'message': 'Please provide a valid symbol', 's': 'error'}")
        self.assertTrue(collector.socket_online)
        collector.socket_error("Connection to remote host was lost.")
        self.assertFalse(collector.socket_online)

    def test_a_fresh_connection_subscribes_everything_in_one_request(self):
        collector, calls = self._collector()
        collector.wanted_symbols = lambda: {"A", "B"}
        collector.refresh_subscriptions()
        self.assertEqual(calls, [("sub", ("A", "B"))])
        self.assertEqual(collector.subscribed, {"A", "B"})

    def test_a_live_connection_is_replaced_not_edited(self):
        # Adding (or removing) contracts on a live FYERS connection mislabels ticks between
        # contracts, and the SDK's unsubscribe never reaches FYERS. New contracts mean a new
        # connection; contracts no longer wanted simply keep streaming.
        collector, calls = self._collector()
        restarts = []
        collector.restart_socket = lambda reason, force=False: restarts.append(reason)
        collector.subscribed = {"OLD", "A"}
        collector.wanted_symbols = lambda: {"A"}
        collector.refresh_subscriptions()
        self.assertEqual((calls, restarts), ([], []))
        collector.wanted_symbols = lambda: {"A", "B"}
        collector.refresh_subscriptions()
        self.assertEqual(calls, [])
        self.assertEqual(len(restarts), 1)
        self.assertIn("'B'", restarts[0])

    def test_a_fresh_connection_adds_a_margin_of_strikes(self):
        collector, calls = self._collector()
        rows = [{"strike": 25000 + i * 50, "ce": {"symbol": f"C{i}"}, "pe": {"symbol": f"P{i}"}}
                for i in range(41)]
        collector.chain = {"expiry": "E", "atm": 26000, "rows": rows}
        collector.expiry_map = {"E": "1"}
        collector.wanted_symbols = lambda: {"C20", "P20"}
        collector.refresh_subscriptions()
        sent = set(calls[0][1])
        # ATM row 20 and BROAD_STRIKES + SOCKET_MARGIN_STRIKES (10 + 4) strikes each side.
        self.assertEqual(sent, {f"{side}{i}" for side in "CP" for i in range(6, 35)})

    def test_ticks_from_a_replaced_connection_are_ignored(self):
        collector, _ = self._collector()
        collector.socket_id = 2
        seen = []
        collector._socket_event(1, seen.append, "old")
        collector._socket_event(2, seen.append, "new")
        self.assertEqual(seen, ["new"])

    def test_every_connection_is_a_new_sdk_object(self):
        import asyncio
        from fyers_apiv3.FyersWebsocket import data_ws
        collector, _ = self._collector()
        collector.app_id, collector.token, collector.socket_id = "APP", "TOKEN", 0
        collector.loop = asyncio.new_event_loop()
        try:
            with patch("service.threading.Thread"):        # never open a real FYERS connection
                collector._open_socket()
                first, first_id = collector.socket, collector.socket_id
                collector._open_socket()
            self.assertIsNot(collector.socket, first)       # the SDK class is a singleton
            self.assertEqual(collector.socket_id, first_id + 1)
            self.assertFalse(collector.socket_online)
            self.assertEqual(collector.subscribed, set())
        finally:
            collector.loop.close()
            data_ws.FyersDataSocket._instance = None

    def test_a_tick_repeating_another_contract_stops_the_stream_and_reconnects(self):
        collector, _ = self._collector()
        collector.socket_online = True
        restarts, repairs = [], []
        collector.restart_socket = lambda reason, force=False: restarts.append(reason)
        collector.schedule_repair = lambda: repairs.append(1)
        now = int(time.time()) - 5
        base = {"last_traded_time": now, "vol_traded_today": 34_680_945, "ltp": 235.2}
        with patch("service.is_market_candle_time", return_value=True):
            collector.tick({"symbol": "NSE:X25150CE", **base})
            collector.tick({"symbol": "NSE:X25150CE", **base})          # the same contract again is fine
            self.assertEqual(restarts, [])
            collector.tick({"symbol": "NSE:X25250CE", **base})          # another contract, identical tick
            self.assertEqual(len(restarts), 1)
            self.assertEqual(repairs, [1])
            self.assertNotIn("NSE:X25250CE", collector.quotes)
            self.assertFalse(any(key[0] != SPOT for key in collector.pending_candles))
            # Until the replacement connection opens, contract ticks are dropped; the index is not.
            collector.tick({"symbol": "NSE:X25300CE", "last_traded_time": now, "vol_traded_today": 5_000, "ltp": 201})
            collector.tick({"symbol": SPOT, "last_traded_time": now, "ltp": 25300})
            self.assertNotIn("NSE:X25300CE", collector.quotes)
            self.assertIn(SPOT, collector.quotes)

    def test_small_matching_volumes_are_not_treated_as_crossed(self):
        collector, _ = self._collector()
        collector.restart_socket = lambda reason, force=False: self.fail("no rebuild expected")
        now = int(time.time()) - 5
        with patch("service.is_market_candle_time", return_value=True):
            collector.tick({"symbol": "A", "last_traded_time": now, "vol_traded_today": 65, "ltp": .05})
            collector.tick({"symbol": "B", "last_traded_time": now, "vol_traded_today": 65, "ltp": .05})
        self.assertIn("B", collector.quotes)

    def test_arriving_data_restores_an_offline_feed(self):
        collector, calls = self._collector()
        collector.socket_online = False
        collector.wanted_symbols = lambda: {"NEW"}
        collector.tick({"symbol": "X", "ltp": 10, "last_traded_time": 1})
        self.assertTrue(collector.socket_online)
        self.assertEqual(calls, [("sub", ("NEW",))])


class FiniteJsonTests(unittest.TestCase):
    def test_non_finite_numbers_become_null(self):
        import json
        from service import safe_dumps
        self.assertEqual(json.loads(safe_dumps({"a": [1.5, float("nan"), {"b": float("inf")}], "c": (2, float("-inf"))})),
                         {"a": [1.5, None, {"b": None}], "c": [2, None]})

    def test_deep_strikes_near_expiry_give_finite_gex(self):
        import math
        response = sample_chain()
        for leg in response["data"]["optionsChain"][1:]:
            leg["strike_price"] = leg["strike_price"] - 4000 if leg["option_type"] == "CE" else leg["strike_price"] + 4000
        for strike in range(24750, 25251, 50):
            for side in ("CE", "PE"):
                response["data"]["optionsChain"].append({"option_type": side, "strike_price": strike, "symbol": f"X{strike}{side}",
                    "ltp": 1, "oi": 1000, "greeks": {"iv": 9, "gamma": 0.001, "delta": .5 if side == "CE" else -.5}})
        expiry_close = int(datetime(2026, 9, 29, 15, 29, tzinfo=IST).timestamp())
        chain = normalize_chain(response, "29 SEP 2026", expiry_close)
        values = [p[k] for p in chain["gex"]["profile"] for k in ("call", "put", "net")] + \
                 [p["net"] for p in chain["gex"]["curve"]]
        self.assertTrue(values and all(math.isfinite(v) for v in values))


if __name__ == "__main__":
    unittest.main()
