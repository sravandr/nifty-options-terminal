import asyncio
import json
import socket
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from analytics import directional_meter, normalize_chain, realized_volatility_20
from service import (HISTORY_CHUNK_DAYS, HISTORY_LOOKBACK_DAYS, LOCAL, SPOT, VIX, Collector, RateGate, Store,
                     ensure_port_free, is_market_candle_time, make_app, select_nifty_future)


def sample_chain():
    legs = [{"option_type": "", "ltp": 25010}]
    for strike in range(24750, 25251, 50):
        for side in ("CE", "PE"):
            legs.append({"option_type": side, "strike_price": strike,
                         "symbol": f"NSE:TEST{strike}{side}", "ltp": 100,
                         "bid": 99, "ask": 101, "oi": 1000 + abs(strike - 25000),
                         "oich": 30 if side == "PE" else -10, "volume": 150,
                         "greeks": {"iv": 12 if side == "CE" else 14,
                                    "delta": .25 if side == "CE" else -.25,
                                    "gamma": .001, "theta": -2, "vega": 8}})
    return {"s": "ok", "data": {"optionsChain": legs, "indiavixData": {"ltp": 14}}}


def completed_spot_sessions(before_day, count=21):
    days = []
    day = before_day - timedelta(days=1)
    while len(days) < count:
        if day.weekday() < 5:
            days.append(day)
        day -= timedelta(days=1)
    bars = []
    for index, day in enumerate(reversed(days)):
        start = datetime(day.year, day.month, day.day, 9, 15,
                         tzinfo=ZoneInfo("Asia/Kolkata")).timestamp()
        for minute in range(375):
            close = 95 + index * .5 + minute * .002
            bars.append({"time": int(start) + minute * 60, "open": close - .002,
                         "high": close + .05, "low": close - .05,
                         "close": close, "volume": 0})
    return bars


class SnapshotTests(unittest.TestCase):
    def test_chain_normalization_and_gex_coverage(self):
        result = normalize_chain(sample_chain(), "29 SEP 2026", 1000)
        self.assertEqual(len(result["rows"]), 11)
        self.assertEqual(result["atm"], 25000)
        self.assertEqual(result["analytics"]["nearCeOiChange"], -50)
        self.assertEqual(result["analytics"]["nearPeOiChange"], 150)
        self.assertAlmostEqual(result["analytics"]["pcr"], 1)
        self.assertEqual(len(result["gex"]["profile"]), 11)
        self.assertIn("dealer positioning is unknown", result["gex"]["method"])
        self.assertTrue(all(24750 <= level["value"] <= 25250 for level in result["gex"]["levels"] if level["tone"] != "spot"))

    def test_wide_chain_retains_full_range_and_missing_greeks_are_unavailable(self):
        response = sample_chain()
        legs = response["data"]["optionsChain"]
        for strike in list(range(22500, 24750, 50)) + list(range(25300, 27501, 50)):
            for side in ("CE", "PE"):
                legs.append({"option_type": side, "strike_price": strike,
                             "symbol": f"NSE:TEST{strike}{side}", "ltp": 10,
                             "oi": 500, "oich": 0, "greeks": {"iv": 12, "gamma": .001}})
        wide = normalize_chain(response, "29 SEP 2026", 1000)
        self.assertEqual(len(wide["rows"]), 101)
        self.assertEqual(sum(abs(row["strike"] - wide["atm"]) <= 250 for row in wide["rows"]), 11)
        for leg in legs:
            leg.pop("greeks", None)
        no_greeks = normalize_chain(response, "29 SEP 2026", 1001)
        self.assertEqual(no_greeks["gex"]["profile"], [])
        self.assertIn("unavailable", no_greeks["gex"]["method"])

    def test_completed_candle_votes_and_storage_retention(self):
        bars = [{"time": 1000 + i * 60, "open": 100 + i, "high": 101 + i,
                 "low": 99 + i, "close": 100 + i, "volume": 1} for i in range(50)]
        # Test the storage contract separately from the wall clock used by the meter.
        with tempfile.NamedTemporaryFile(dir=LOCAL, suffix=".sqlite3", delete=False) as temp:
            path = Path(temp.name)
        try:
            store = Store(path)
            store.put_candles("A", bars, "history")
            store.put_candles("A", [dict(bars[-1], close=200)], "stream")
            self.assertEqual(len(store.candles("A")), 50)
            self.assertEqual(store.candles("A")[-1]["close"], 200)
            first = normalize_chain(sample_chain(), "29 SEP 2026", 1000)
            second = normalize_chain(sample_chain(), "06 OCT 2026", 2000)
            store.put_chain(first, sample_chain())
            store.put_chain(second)
            self.assertEqual(store.latest_chain(first["expiry"])["observedAt"], 1000)
            self.assertEqual(store.latest_chain(second["expiry"])["observedAt"], 2000)
            self.assertEqual(len(store.latest_raw_chain(first["expiry"])["data"]["optionsChain"]), 23)
            store.close()
        finally:
            path.unlink(missing_ok=True)

    def test_gex_session_projects_saved_models_without_recalculation(self):
        with tempfile.NamedTemporaryFile(dir=LOCAL, suffix=".sqlite3", delete=False) as temp:
            path = Path(temp.name)
        try:
            store = Store(path)
            expiry = "29 SEP 2026"
            morning = int(datetime(2026, 9, 21, 9, 18, tzinfo=ZoneInfo("Asia/Kolkata")).timestamp())
            later = morning + 180
            next_day = morning + 86400
            first = normalize_chain(sample_chain(), expiry, morning)
            second = normalize_chain(sample_chain(), expiry, later)
            third = normalize_chain(sample_chain(), expiry, next_day)
            second["gex"]["levels"] = [level for level in second["gex"]["levels"] if level["tone"] != "flip"]
            for chain in (first, second, third):
                store.put_chain(chain)
            points = store.gex_session(expiry, later)
            self.assertEqual([point["time"] for point in points], [morning, later])
            self.assertEqual(points[0]["callWall"], first["gex"]["levels"][0]["value"])
            self.assertIsNone(points[1]["flip"])
            self.assertAlmostEqual(points[0]["netGex"],
                                   sum(row["net"] for row in first["gex"]["profile"]), places=2)
            store.close()
        finally:
            path.unlink(missing_ok=True)

    def test_rate_gate_is_conservative(self):
        async def run():
            gate = RateGate()
            for _ in range(5):
                await gate.acquire()
            self.assertEqual(len(gate.second), 5)
            self.assertEqual(len(gate.minute), 5)
        asyncio.run(run())

    def test_initial_history_backfill_ignores_recent_stream_candle(self):
        async def run(path):
            collector = Collector.__new__(Collector)
            collector.store = Store(path)
            collector.fyers = object()
            collector.backfilling = set()
            collector.last_history_fetch = {}
            collector.last_history_success = set()
            collector.history_sync_error = ""
            collector.error = ""
            symbol = "NSE:TESTCE"
            now = int(time.time())
            recent = {"time": now - 60, "open": 10, "high": 10, "low": 10, "close": 10, "volume": 0}
            collector.store.put_candles(symbol, [recent], "stream")
            requests = []

            async def call(method, params):
                requests.append(params)
                historical = int(datetime(2026, 9, 25, 15, 20, tzinfo=ZoneInfo("Asia/Kolkata")).timestamp())
                return {"candles": [[historical, 8, 9, 7, 8, 1]]}

            async def broadcast(_message):
                pass

            collector.call = call
            collector.broadcast = broadcast
            await collector.backfill(symbol)
            self.assertLessEqual(int(requests[0]["range_from"]), now - HISTORY_LOOKBACK_DAYS * 86400 + 10)
            self.assertEqual(len(requests), 4)
            self.assertTrue(all(int(item["range_to"]) - int(item["range_from"]) <=
                                HISTORY_CHUNK_DAYS * 86400 for item in requests))
            self.assertIsNotNone(collector.store.meta(f"history_covered_from:{symbol}"))
            self.assertEqual(len(collector.store.candles(symbol)), 2)
            initial_requests = len(requests)
            await collector.backfill(symbol, force=True)
            self.assertEqual(len(requests), initial_requests + 1)
            self.assertGreaterEqual(int(requests[-1]["range_from"]), now - 2 * 86400 - 3600)
            collector.store.put_meta(f"history_deep_audit:{symbol}", "2000-01-01")
            await collector.backfill(symbol, force=True)
            self.assertLessEqual(int(requests[-4]["range_from"]), now - HISTORY_LOOKBACK_DAYS * 86400 + 10)
            collector.store.close()

        with tempfile.NamedTemporaryFile(dir=LOCAL, suffix=".sqlite3", delete=False) as temp:
            path = Path(temp.name)
        try:
            asyncio.run(run(path))
        finally:
            path.unlink(missing_ok=True)

    def test_new_option_backfill_skips_prelisting_no_data(self):
        async def run(path):
            collector = Collector.__new__(Collector)
            collector.store = Store(path)
            collector.backfilling = set()
            collector.last_history_fetch = {}
            collector.last_history_success = set()
            collector.history_sync_error = ""
            collector.error = ""
            symbol = "NSE:NIFTY26O0622700CE"
            now = int(time.time())
            market_day = datetime.now(ZoneInfo("Asia/Kolkata")).replace(
                hour=9, minute=15, second=0, microsecond=0)
            while market_day.weekday() >= 5 or market_day.timestamp() >= now:
                market_day -= timedelta(days=1)
            market_bar = int(market_day.timestamp())
            calls = []

            class Gate:
                async def acquire(self):
                    pass

            class Fyers:
                def history(self, params):
                    calls.append(params)
                    if int(params["range_to"]) < now - 2 * 86400:
                        return {"s": "no_data", "code": None}
                    return {"s": "ok", "candles": [[market_bar, 100, 101, 99, 100, 4]]}

            async def broadcast(_message):
                pass

            collector.gate = Gate()
            collector.fyers = Fyers()
            collector.broadcast = broadcast
            self.assertTrue(await collector.backfill(symbol))
            self.assertEqual(len(calls), 4)
            self.assertEqual(len(collector.store.candles(symbol)), 1)
            self.assertEqual(collector.history_sync_error, "")
            self.assertIsNotNone(collector.store.meta(f"history_deep_audit:{symbol}"))
            collector.store.close()

        with tempfile.NamedTemporaryFile(dir=LOCAL, suffix=".sqlite3", delete=False) as temp:
            path = Path(temp.name)
        try:
            asyncio.run(run(path))
        finally:
            path.unlink(missing_ok=True)

    def test_invalid_socket_timestamps_do_not_become_candles(self):
        market_day = ZoneInfo("Asia/Kolkata")
        self.assertTrue(is_market_candle_time(int(datetime(2026, 9, 25, 15, 20, tzinfo=market_day).timestamp())))
        self.assertFalse(is_market_candle_time(int(datetime(2026, 9, 25, 17, 45, tzinfo=market_day).timestamp())))
        collector = Collector.__new__(Collector)
        collector.quotes = {}
        collector.changed_quotes = {}
        collector.pending_candles = {}
        collector.last_tick = 0
        collector.tick({"symbol": "NSE:INDIAVIX-INDEX", "ltp": 12.16,
                        "last_traded_time": 315513000})
        self.assertEqual(collector.quotes["NSE:INDIAVIX-INDEX"]["ltp"], 12.16)
        self.assertEqual(collector.pending_candles, {})
        self.assertEqual(collector.last_tick, 0)

    def test_history_audit_runs_without_a_browser_request(self):
        async def run():
            collector = Collector.__new__(Collector)
            collector.fyers = object()
            collector.generation = 1
            collector.history_wakeup = asyncio.Event()
            collector.last_history_fetch = {}
            collector.history_sync_at = 0
            collector.history_sync_error = ""
            collector.wanted_symbols = lambda: {"NSE:TEST"}
            visited = []
            activities = []

            async def broadcast(message):
                activities.append(message["activity"]["history"])

            async def backfill(symbol):
                visited.append(symbol)
                collector.fyers = None
                collector.history_wakeup.set()

            collector.backfill = backfill
            collector.broadcast = broadcast
            await asyncio.wait_for(collector.history_audit_loop(1), timeout=1)
            self.assertEqual(visited, ["NSE:TEST"])
            self.assertEqual(activities, [True, False])

        asyncio.run(run())

    def test_history_audit_records_completed_sync(self):
        async def run(path):
            collector = Collector.__new__(Collector)
            collector.store = Store(path)
            collector.fyers = object()
            collector.generation = 1
            collector.history_wakeup = asyncio.Event()
            collector.last_history_fetch = {}
            collector.history_sync_at = 0
            collector.history_sync_error = ""
            collector.wanted_symbols = lambda: {"NSE:TEST"}
            async def direction_async(now=None):      # the audit computes direction off the event loop
                return {"available": False}
            collector.direction_async = direction_async
            messages = []

            async def backfill(_symbol):
                collector.fyers = None
                collector.history_wakeup.set()
                return True

            async def broadcast(message):
                messages.append(message)

            collector.backfill = backfill
            collector.broadcast = broadcast
            await asyncio.wait_for(collector.history_audit_loop(1), timeout=1)
            self.assertGreater(collector.history_sync_at, 0)
            self.assertEqual(int(collector.store.meta("history_sync_at")), collector.history_sync_at)
            self.assertTrue(any(item["type"] == "analysis" for item in messages))
            self.assertEqual(messages[-1]["activity"]["history"], False)
            collector.store.close()

        with tempfile.NamedTemporaryFile(dir=LOCAL, suffix=".sqlite3", delete=False) as temp:
            path = Path(temp.name)
        try:
            asyncio.run(run(path))
        finally:
            path.unlink(missing_ok=True)

    def test_futures_rollover_ignores_expired_and_other_indices(self):
        master = {"NSE:NIFTY26SEPFUT": {"expiryDate": "1000"},
                  "NSE:NIFTY26OCTFUT": {"expiryDate": "2000"},
                  "NSE:NIFTY26NOVFUT": {"expiryDate": "3000"},
                  "NSE:BANKNIFTY26SEPFUT": {"expiryDate": "1600"}}
        self.assertEqual(select_nifty_future(master, 1500), "NSE:NIFTY26OCTFUT")

    def test_subscription_set_omits_expired_cached_contracts(self):
        collector = Collector.__new__(Collector)
        collector.expiry_map = {}
        collector.future_symbol = "NSE:NIFTY26SEPFUT"
        collector.chain = {"expiry": "29 SEP 2026", "atm": 22700,
                           "rows": [{"strike": 22700,
                                     "ce": {"symbol": "NSE:NIFTY26SEP22700CE"},
                                     "pe": {"symbol": "NSE:NIFTY26SEP22700PE"}}]}
        collector.chains = {collector.chain["expiry"]: collector.chain}
        collector.watched = {"NSE:NIFTY26SEP22700CE"}

        class StoreStub:
            def meta(self, _key):
                return "2026-09-29"

        collector.store = StoreStub()
        self.assertEqual(collector.wanted_symbols(), {SPOT, VIX})

    def test_directional_weighted_factors_and_missing_inputs(self):
        now = int(datetime(2026, 9, 28, 11, 45, tzinfo=ZoneInfo("Asia/Kolkata")).timestamp()) + 1
        base = now // 60 * 60 - 150 * 60
        def series(step, volume):
            return [{"time": base + i * 60, "open": 100 + step * i,
                     "high": 101 + step * i, "low": 99 + step * i,
                     "close": 100 + step * (i + 1), "volume": volume}
                    for i in range(150)]
        result = directional_meter(series(.1, 0), series(.1, 100), now=now)
        self.assertTrue(result["available"])
        self.assertEqual(len(result["factors"]), 5)
        self.assertEqual([factor["key"] for factor in result["factors"]],
                         ["trend", "vwap", "volume", "opening_range", "expansion"])
        self.assertEqual([factor["weight"] for factor in result["factors"]], [.30, .20, .20, .15, .15])
        self.assertEqual(result["factors"][0]["score"], 5)
        self.assertEqual(result["factors"][2]["score"], 4)
        self.assertEqual(result["missing"], ["expansion"])
        self.assertEqual(result["factors"][1]["score"], 5)
        self.assertEqual(result["factors"][3]["score"], 5)
        self.assertFalse(result["complete"])
        self.assertEqual(result["action"], "No trade / wait")
        self.assertAlmostEqual(result["score"], 4.5)

    def test_directional_full_score_and_bands(self):
        now = int(datetime(2026, 9, 28, 12, 0, tzinfo=ZoneInfo("Asia/Kolkata")).timestamp()) + 1
        base = int(datetime(2026, 9, 28, 9, 15, tzinfo=ZoneInfo("Asia/Kolkata")).timestamp())
        def series(step, volume):
            return [{"time": base + i * 60, "open": 100 + step * i,
                     "close": 100 + step * (i + 1), "volume": volume}
                    for i in range(165)]
        history = completed_spot_sessions(datetime(2026, 9, 28).date())
        result = directional_meter(history + series(.1, 0), series(.1, 100),
                                   now=now)
        self.assertTrue(result["complete"])
        self.assertEqual(result["factors"][-1]["key"], "expansion")
        self.assertTrue(1 <= result["factors"][-1]["score"] <= 5)
        self.assertAlmostEqual(result["score"], round(sum(f["weight"] * f["score"] for f in result["factors"]), 2))
        self.assertIn(result["action"], ("CE bias", "Strong CE bias"))
        rv = realized_volatility_20(history, now=now)
        self.assertIsNotNone(rv)
        self.assertGreater(rv["value"], 0)
        self.assertIsNone(realized_volatility_20(history[:10 * 375], now=now))
        from analytics import _sentiment
        for score, label in ((1.75, "Strongly bearish"), (1.76, "Bearish"),
                             (2.49, "Bearish"), (2.50, "Neutral"),
                             (3.49, "Neutral"), (3.50, "Bullish"),
                             (4.24, "Bullish"), (4.25, "Strongly bullish")):
            self.assertEqual(_sentiment(score)[1], label)

    def test_directional_expansion_respects_impulse_and_range(self):
        now = int(datetime(2026, 9, 28, 12, 0, tzinfo=ZoneInfo("Asia/Kolkata")).timestamp()) + 1
        base = int(datetime(2026, 9, 28, 9, 15, tzinfo=ZoneInfo("Asia/Kolkata")).timestamp())
        history = completed_spot_sessions(datetime(2026, 9, 28).date())
        def intraday(step):
            return [{"time": base + i * 60, "open": 100 + step * i,
                     "close": 100 + step * (i + 1)} for i in range(165)]
        bullish = directional_meter(history + intraday(.1), [], now=now)["factors"][-1]
        bearish = directional_meter(history + intraday(-.1), [], now=now)["factors"][-1]
        self.assertGreater(bullish["score"], 4.5)
        self.assertLess(bearish["score"], 1.5)
        self.assertIn("ATR20", bullish["evidence"])

    def test_directional_does_not_score_gapped_candles(self):
        now = int(time.time()) // 900 * 900 + 1
        bars = [{"time": now - i * 300 - 60, "open": 100, "close": 101,
                 "volume": 100} for i in range(30)]
        result = directional_meter(bars, bars, now=now)
        self.assertFalse(result["available"])
        self.assertEqual(result["factors"][0]["score"], None)
        self.assertEqual(result["action"], "No trade / wait")

    def test_intraday_factors_bull_bear_neutral_and_session_guards(self):
        from analytics import _vwap_factor, _opening_range_factor
        start = int(datetime(2026, 9, 28, 9, 15, tzinfo=ZoneInfo("Asia/Kolkata")).timestamp())
        def series(step=0, count=60, volume=100):
            return [{"time": start + i * 60, "open": 100 + step * i,
                     "high": 100.1 + step * i, "low": 99.9 + step * i,
                     "close": 100 + step * i, "volume": volume} for i in range(count)]
        now = start + 60 * 60 + 1
        for factor in (_vwap_factor, _opening_range_factor):
            self.assertEqual(factor(series(.1), now)["score"], 5)
            self.assertEqual(factor(series(-.1), now)["score"], 1)
            self.assertEqual(factor(series(), now)["score"], 3)
            self.assertIsNone(factor(series(.1), now + 3600)["score"])
            self.assertIsNone(factor(series(.1), now + 86400)["score"])
            self.assertIsNone(factor(series(.1)[1:], now)["score"])
        self.assertIsNone(_vwap_factor(series(.1, volume=0), now)["score"])
        self.assertIsNone(_vwap_factor(series(.1)[:30] + series(.1)[31:], now)["score"])
        self.assertIsNone(_opening_range_factor(series(.1, count=15), start + 15 * 60 + 1)["score"])
        self.assertEqual(_opening_range_factor(series(.1, count=20), start + 20 * 60 + 1)["score"], 4)
        # A forming minute or yesterday's volume cannot change today's score.
        forming = {"time": start + 60 * 60, "close": 10000, "volume": 999999}
        yesterday = [{**bar, "time": bar["time"] - 86400, "volume": 999999} for bar in series(-.1)]
        for factor in (_vwap_factor, _opening_range_factor):
            expected = factor(series(.1), now)
            self.assertEqual(factor(yesterday + series(.1) + [forming], now), expected)
        # A one-bar breakout earns only 4; consecutive closes earn 5.
        single = series()
        for bar in single[-5:]:
            bar.update(open=102, high=102.1, low=101.9, close=102)
        self.assertEqual(_opening_range_factor(single, now)["score"], 4)
        self.assertEqual(_vwap_factor(single, now)["score"], 4)
        # Gaps in the immediately preceding bar cannot confirm a hold.
        gapped = series(.1)[:52] + series(.1)[53:]
        self.assertEqual(_opening_range_factor(gapped, now)["score"], 4)
        # Duplicates must not inflate session volume or opening range coverage.
        for factor in (_vwap_factor, _opening_range_factor):
            self.assertEqual(factor(series(.1) + series(.1), now), factor(series(.1), now))
        # Breakout fails back into the range; direction becomes neutral.
        failed = series(.1)
        for bar in failed[-5:]:
            bar.update(open=100, high=100.1, low=99.9, close=100)
        self.assertEqual(_opening_range_factor(failed, now)["score"], 3)

    def test_local_api_serves_state_and_rejects_invalid_history_kind(self):
        from aiohttp.test_utils import TestClient, TestServer

        async def run():
            async with TestClient(TestServer(make_app())) as client:
                response = await client.get("/api/state")
                self.assertEqual(response.status, 200)
                payload = await response.json()
                self.assertIn("mode", payload)
                self.assertIn("chain", payload)
                self.assertEqual(set(payload["activity"]), {"history", "chain", "historySyncedAt", "historyError"})
                response = await client.get("/api/history?kind=invalid")
                self.assertEqual(response.status, 400)

        asyncio.run(run())

    def test_duplicate_service_port_has_clear_error(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as occupied:
            occupied.bind(("127.0.0.1", 0))
            occupied.listen()
            port = occupied.getsockname()[1]
            with self.assertRaisesRegex(SystemExit, f"Port {port} is already in use"):
                ensure_port_free(port)


if __name__ == "__main__":
    unittest.main()
