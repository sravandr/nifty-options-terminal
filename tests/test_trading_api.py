"""Trading routes, the mode in /api/state, and the tick-path fill check in the collector."""
import asyncio
import sys
import tempfile
import time
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

import service
from service import Collector, check_trading_config
from test_trading import CE, PE, SPECS, Clock, at
from trading import TradingDesk

IST = ZoneInfo("Asia/Kolkata")


def past_session_moment():
    """12:00 IST on the latest weekday at least a day ago (inside the session, never in the future)."""
    day = datetime.now(IST).replace(hour=12, minute=0, second=0, microsecond=0) - timedelta(days=1)
    while day.weekday() >= 5:
        day -= timedelta(days=1)
    return int(day.timestamp())


class TradingApiTests(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.clock = Clock(at(10, 0))
        self.collector = service.collector
        self.saved = (self.collector.desk, self.collector.specs, dict(self.collector.quotes))
        self.collector.specs = SPECS
        self.collector.desk = TradingDesk(Path(self.dir.name), specs=self.collector.contract_spec,
                                          quotes=self.collector.quotes.get, clock=self.clock,
                                          monotonic=self.clock.monotonic)
        self.collector.desk.listeners.append(self.collector.trading_changed)

    def tearDown(self):
        if self.collector.desk.log:
            self.collector.desk.log.close()
        self.collector.desk, self.collector.specs, quotes = self.saved
        self.collector.quotes.clear()
        self.collector.quotes.update(quotes)
        self.dir.cleanup()

    def run_client(self, steps):
        from aiohttp.test_utils import TestClient, TestServer

        async def noop(*_):
            return None

        async def run():
            with patch.object(Collector, "load_token", noop), patch.object(Collector, "load_specs", noop):
                async with TestClient(TestServer(service.make_app())) as client:
                    await steps(client)

        asyncio.run(run())

    def test_normal_mode_then_paper_orders_through_the_api(self):
        async def steps(client):
            state = await (await client.get("/api/state")).json()
            self.assertEqual(state["trading"], {"mode": "none", "configured": None})
            refused = await client.post("/api/orders", json={"clientId": "a", "symbol": CE, "side": "BUY", "qty": 65, "limitPrice": 100})
            self.assertEqual(refused.status, 400)
            self.assertIn("Normal mode", (await refused.json())["error"])
            live = await client.post("/api/trading/mode", json={"mode": "live"})
            self.assertEqual(live.status, 400)
            self.assertIn("server's configuration", (await live.json())["error"])

            paper = await (await client.post("/api/trading/mode", json={"mode": "paper"})).json()
            self.assertEqual(paper["trading"]["mode"], "paper")
            placed = await client.post("/api/orders", json={"clientId": "a", "symbol": CE, "side": "BUY", "qty": 65,
                                                            "limitPrice": 100, "exits": {"stopLoss": 90, "target": 120}})
            self.assertEqual(placed.status, 200)
            body = await placed.json()
            order = body["order"]
            self.assertEqual((order["status"], body["trading"]["openOrders"]), (6, 1))
            again = await (await client.post("/api/orders", json={"clientId": "a", "symbol": CE, "side": "BUY", "qty": 65,
                                                                   "limitPrice": 100})).json()
            self.assertTrue(again["order"]["duplicate"])

            self.clock.mono += 1
            modified = await (await client.post("/api/orders/modify", json={"id": order["id"], "limitPrice": 101})).json()
            self.assertEqual(modified["order"]["limitPrice"], 101)
            bad = await client.post("/api/orders", json={"clientId": "b", "symbol": CE, "side": "BUY", "qty": 100, "limitPrice": 100})
            self.assertIn("whole lots of 65", (await bad.json())["error"])

            # A tick fills it; the stop-loss and target follow as an OCO pair.
            self.collector.quotes[CE] = {"ltp": 100.5, "bid": 100.4, "ask": 100.6}
            self.collector.desk.on_quote(CE, {"ltp": 100.9, "bid": 100.8, "ask": 101.0})
            state = await (await client.get("/api/trading")).json()
            roles = sorted(o.get("role") or "" for o in state["trading"]["orders"] if o["status"] == 6)
            self.assertEqual(roles, ["stop", "target"])
            self.assertEqual(state["trading"]["positions"][0]["netQty"], 65)

            self.clock.mono += 1
            exited = await (await client.post("/api/positions/exit", json={"all": True, "clientId": "x"})).json()
            self.assertEqual(exited["orders"][0]["status"], 2)
            self.assertEqual(exited["trading"]["openPositions"], 0)
            self.assertEqual(exited["trading"]["openOrders"], 0)          # the exit filled; target and stop cancelled

            kill = await (await client.post("/api/trading/kill", json={"on": True})).json()
            self.assertTrue(kill["trading"]["kill"])
            risk = await client.post("/api/trading/risk", json={"maxOpenPositions": 0})
            self.assertEqual(risk.status, 400)
            risk = await (await client.post("/api/trading/risk", json={"maxOpenPositions": 3})).json()
            self.assertEqual(risk["trading"]["settings"]["maxOpenPositions"], 3)

            history = await (await client.get("/api/trading/history")).json()
            self.assertEqual(len(history["days"]), 1)
            spec = await (await client.get(f"/api/trading/spec?symbol={CE}")).json()
            self.assertEqual((spec["lot"], spec["maxQty"]), (65, 1690))
            self.assertEqual((await client.get("/api/trading/spec?symbol=NSE:X")).status, 404)

            normal = await (await client.post("/api/trading/mode", json={"mode": "none"})).json()
            self.assertEqual(normal["trading"]["mode"], "none")

        self.run_client(steps)

    def test_live_is_refused_in_the_server_config(self):
        with self.assertRaisesRegex(SystemExit, "Stage 2"):
            check_trading_config("live")
        with self.assertRaisesRegex(SystemExit, "not a trading mode"):
            check_trading_config("demo")
        check_trading_config("")


class TickPathTests(unittest.TestCase):
    def bare(self, desk):
        collector = Collector.__new__(Collector)
        collector.quotes, collector.changed_quotes, collector.pending_candles = {}, {}, {}
        collector.last_tick = 0
        collector.desk = desk
        return collector

    def test_ticks_fill_open_paper_orders_and_skip_everything_else(self):
        moment = past_session_moment()
        with tempfile.TemporaryDirectory() as folder:
            clock = Clock(moment)
            desk = TradingDesk(Path(folder), specs=SPECS.get, quotes=lambda s: None, clock=clock, monotonic=clock.monotonic)
            desk.set_mode("paper")
            collector = self.bare(desk)
            seen = []
            desk.on_quote = lambda symbol, quote, original=desk.on_quote: (seen.append(symbol), original(symbol, quote))
            placed = desk.place({"clientId": "t", "symbol": CE, "side": "BUY", "qty": 65, "limitPrice": 100})
            message = lambda symbol, ltp: {"symbol": symbol, "ltp": ltp, "bid_price": ltp - .1, "ask_price": ltp + .05,
                                           "last_traded_time": moment, "vol_traded_today": 10}
            collector.tick(message(PE, 50))                    # no open order: not even looked at
            collector.tick(message(CE, 102))
            self.assertEqual(seen, [CE])
            self.assertEqual(desk.find(placed["id"])["status"], 6)
            collector.tick(message(CE, 99.9))
            self.assertEqual(desk.find(placed["id"])["status"], 2)
            collector.tick(message(CE, 98))                    # filled: nothing is watched any more
            self.assertEqual(seen, [CE, CE])
            desk.log.close()

    def test_normal_mode_tick_path_does_nothing_extra(self):
        with tempfile.TemporaryDirectory() as folder:
            desk = TradingDesk(Path(folder), specs=SPECS.get)
            self.assertEqual((desk.mode, desk.watching, desk.symbols()), ("none", frozenset(), set()))
            self.assertFalse((Path(folder) / "trading-paper.sqlite3").exists())


if __name__ == "__main__":
    unittest.main()
