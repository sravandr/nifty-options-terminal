"""Live mode against the fake FYERS order API: orders, fills from the order socket and from the order
book, lost replies, restart, the start-up check, the start lock, the public-IP check and square-off."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import live
from fake_fyers import FakeFyers
from live import FyersBroker, order_tag, parse_time, public_ip_status, tag_value
from test_trading import CE, PE, SPECS, Clock, at
from trading import BUY, CANCELLED, FILLED, PENDING, REJECTED, SELL, OrderRejected, TradingDesk


class LiveCase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.local = Path(self.dir.name)
        self.clock = Clock(at(10, 0))
        self.quotes = {CE: {"ltp": 100.0, "bid": 99.95, "ask": 100.0}, PE: {"ltp": 80.0, "bid": 79.95, "ask": 80.0}}
        self.fyers = FakeFyers(self.clock)
        self.ids = 0
        self.desk = self.start()

    def start(self, ip_ok=True, arm=True):
        desk = TradingDesk(self.local, specs=SPECS.get, quotes=self.quotes.get, spot=lambda: 25000.0,
                           clock=self.clock, monotonic=self.clock.monotonic, configured="live")
        desk.set_live_ip(public_ip_status("203.0.113.7" if ip_ok else "198.51.100.1", "203.0.113.7"))
        desk.start_live(FyersBroker(None, SPECS.get, self.fyers, clock=self.clock))
        if arm and ip_ok:
            desk.arm_live(acknowledge=True)
        return desk

    def tearDown(self):
        if self.desk.log:
            self.desk.log.close()
        self.dir.cleanup()

    def order(self, **changes):
        self.ids += 1
        self.clock.mono += 1
        return self.desk.place({"clientId": f"c{self.ids}", "symbol": CE, "side": "BUY", "qty": 65, "limitPrice": 100.0,
                                "productType": "INTRADAY", **changes})

    def fyers_id(self, order):
        return self.desk.find(order["id"])["brokerId"]

    def deliver(self, *messages):
        for message in messages:
            if "orders" in message:
                self.desk.broker.on_order_message(message)
            else:
                self.desk.broker.on_trade_message(message)


class OrderTests(LiveCase):
    def test_an_order_goes_to_fyers_with_the_terminal_id_as_its_tag(self):
        placed = self.order()
        name, request = self.fyers.calls[-1]
        self.assertEqual(name, "place_order")
        self.assertEqual(request["orderTag"], order_tag(placed["id"]))
        self.assertRegex(request["orderTag"], r"^LV\d{11}$")                     # letters and digits only
        self.assertEqual((request["type"], request["side"], request["validity"], request["offlineOrder"]), (1, BUY, "DAY", False))
        self.assertEqual((placed["status"], placed["brokerId"]), (PENDING, "26121700000001"))
        self.assertIn(CE, self.desk.watching)

    def test_a_fyers_refusal_is_shown_with_its_message_and_code(self):
        self.fyers.refuse_next(-99, "RED:Margin Shortfall")
        with self.assertRaisesRegex(OrderRejected, r"FYERS: RED:Margin Shortfall \(code -99\)"):
            self.order()
        rejected = self.desk.snapshot()["orders"][0]
        self.assertEqual((rejected["status"], rejected["message"]), (REJECTED, "FYERS: RED:Margin Shortfall (code -99)"))

    def test_exchange_rules_are_checked_before_anything_is_sent(self):
        with self.assertRaisesRegex(OrderRejected, "whole lots"):
            self.order(qty=60)
        self.assertNotIn("place_order", [name for name, _ in self.fyers.calls])

    def test_a_lost_reply_finds_the_order_by_its_tag_instead_of_sending_it_again(self):
        self.fyers.lose_next()
        placed = self.order()
        self.assertEqual([name for name, _ in self.fyers.calls].count("place_order"), 1)
        self.assertEqual((placed["status"], placed["brokerId"]), (PENDING, "26121700000001"))

    def test_an_order_fyers_never_received_is_marked_rejected_after_a_check(self):
        self.fyers.down = True
        placed = self.order()
        self.assertEqual(placed["status"], 4)                                   # transit: outcome unknown
        self.fyers.down = False
        self.clock.now += 31
        self.desk.broker.sync()
        order = self.desk.find(placed["id"])
        self.assertEqual(order["status"], REJECTED)
        self.assertIn("did not reach FYERS", order["message"])

    def test_modify_and_cancel_use_the_fyers_order_id(self):
        placed = self.order(limitPrice=95.0)
        self.clock.mono += 1
        self.desk.modify(placed["id"], {"limitPrice": 96.0})
        self.assertEqual(self.fyers.calls[-1], ("modify_order", {"id": placed["brokerId"], "type": 1, "limitPrice": 96.0, "qty": 65}))
        self.clock.mono += 1
        self.desk.cancel(placed["id"])
        self.assertEqual(self.fyers.calls[-1], ("cancel_order", {"id": placed["brokerId"]}))
        self.assertEqual(self.desk.find(placed["id"])["status"], CANCELLED)
        self.assertNotIn(CE, self.desk.watching)


class FillTests(LiveCase):
    def test_exits_are_placed_only_once_the_trade_has_arrived(self):
        entry = self.order(exits={"stopLoss": 90.0, "target": 120.0})
        order_message, trade_message = self.fyers.fill(self.fyers_id(entry), price=99.9)
        self.deliver(order_message)                         # FYERS says filled, but no trade yet
        self.assertFalse([o for o in self.desk.broker.orders() if o.get("role")])
        self.assertEqual(self.desk.find(entry["id"])["status"], FILLED)
        self.deliver(trade_message)
        exits = {o["role"]: o for o in self.desk.broker.orders() if o.get("role")}
        self.assertEqual(set(exits), {"stop", "target"})
        self.assertEqual(self.desk.snapshot()["positions"][0]["netQty"], 65)
        self.assertTrue(all(o["brokerId"] for o in exits.values()))
        # The target fills at FYERS: the stop is cancelled there too.
        self.deliver(*self.fyers.fill(exits["target"]["brokerId"]))
        self.assertEqual(self.fyers.book[exits["stop"]["brokerId"]]["status"], 1)
        self.assertEqual(self.desk.snapshot()["positions"][0]["netQty"], 0)

    def test_a_trade_ahead_of_its_order_update_and_repeated_messages_count_once(self):
        entry = self.order()
        order_message, trade_message = self.fyers.fill(self.fyers_id(entry), qty=65)
        self.deliver(trade_message, trade_message, order_message, order_message)
        self.assertEqual(len(self.desk.broker.trades()), 1)
        self.assertEqual(self.desk.snapshot()["positions"][0]["netQty"], 65)

    def test_without_the_socket_fills_come_from_the_order_and_trade_books(self):
        entry = self.order(exits={"stopLoss": 90.0})
        self.fyers.fill(self.fyers_id(entry))                # messages lost: the socket is down
        self.assertTrue(self.desk.broker.sync_due(self.clock.now + 3))
        self.desk.broker.sync()
        self.assertEqual(self.desk.find(entry["id"])["status"], FILLED)
        self.assertEqual([o["role"] for o in self.desk.broker.orders() if o.get("role")], ["stop"])
        self.desk.broker.socket_up = True
        self.assertFalse(self.desk.broker.sync_due(self.clock.now + 3))      # with the socket: every 30 s
        self.assertTrue(self.desk.broker.sync_due(self.clock.now + 30))

    def test_a_restart_rebuilds_orders_and_positions_without_placing_exits_again(self):
        entry = self.order(exits={"stopLoss": 90.0, "target": 120.0})
        self.deliver(*self.fyers.fill(self.fyers_id(entry)))
        before = len(self.fyers.book)
        self.desk.log.close()
        self.desk = self.start()
        self.assertEqual(len(self.fyers.book), before)
        self.assertEqual(self.desk.snapshot()["positions"][0]["netQty"], 65)
        self.assertEqual(sorted(o.get("role") or "" for o in self.desk.broker.orders()), ["", "stop", "target"])
        self.assertEqual(self.desk.snapshot()["live"]["issues"], [])

    def test_funds_come_from_fyers(self):
        self.desk.broker.sync()
        funds = self.desk.snapshot()["funds"]
        self.assertEqual((funds["available"], funds["used"], funds["approximate"], funds["source"]), (188000.0, 12000.0, False, "FYERS"))

    def test_a_triggered_stop_that_does_not_fill_is_flagged(self):
        entry = self.order(exits={"stopLoss": 95.0})
        self.deliver(*self.fyers.fill(self.fyers_id(entry)))
        stop = next(o for o in self.desk.broker.orders() if o.get("role") == "stop")
        self.quotes[CE] = {"ltp": 90.0, "bid": 90.0, "ask": 90.1}
        self.desk.on_quote(CE, self.quotes[CE])             # FYERS has no "triggered" status: the price tells
        self.clock.now += 4
        self.desk.housekeeping()
        self.assertEqual([s["id"] for s in self.desk.snapshot()["stuckStops"]], [stop["id"]])
        self.clock.mono += 1
        self.desk.chase(stop["id"])
        self.assertEqual(self.fyers.book[stop["brokerId"]]["limitPrice"], 90.0)


class StartTests(LiveCase):
    def test_new_positions_wait_for_the_start_up_check_but_exits_do_not(self):
        self.desk.log.close()
        self.desk = self.start(arm=False)
        with self.assertRaisesRegex(OrderRejected, "locked until the start-up check"):
            self.order()
        self.desk.arm_live()
        self.assertEqual(self.order()["status"], PENDING)
        self.assertEqual(self.desk.settings["maxLotsPerOrder"], 1)            # live starts with tight limits

    def test_the_check_reports_outside_orders_unknown_positions_and_missing_stop_losses(self):
        self.desk.log.close()
        self.fyers.outside_order(PE, SELL, 65, 85.0)
        self.fyers.carried.append({"symbol": CE, "productType": "MARGIN", "netQty": 130})
        self.desk = self.start(arm=False)
        kinds = sorted(issue["kind"] for issue in self.desk.snapshot()["live"]["issues"])
        self.assertEqual(kinds, ["outside", "position", "unprotected"])
        texts = " | ".join(issue["text"] for issue in self.desk.snapshot()["live"]["issues"])
        self.assertIn("FYERS shows +130, the terminal's records +0", texts)
        with self.assertRaisesRegex(OrderRejected, "tick that you have read it"):
            self.desk.arm_live()
        self.assertTrue(self.desk.arm_live(acknowledge=True)["armed"])
        outside = next(o for o in self.desk.broker.orders() if o.get("external"))
        with self.assertRaisesRegex(OrderRejected, "outside the terminal"):
            self.desk.cancel(outside["id"])

    def test_a_wrong_public_ip_blocks_every_order_and_the_start(self):
        self.desk.log.close()
        self.desk = self.start(ip_ok=False, arm=False)
        with self.assertRaisesRegex(OrderRejected, "not the whitelisted 203.0.113.7"):
            self.desk.arm_live(acknowledge=True)
        with self.assertRaisesRegex(OrderRejected, "not the whitelisted"):
            self.order()
        self.assertNotIn("place_order", [name for name, _ in self.fyers.calls])

    def test_paper_mode_is_refused_on_a_live_server(self):
        with self.assertRaisesRegex(OrderRejected, "configured for Live"):
            self.desk.set_mode("paper")
        fresh = TradingDesk(self.local / "other", configured="live")
        self.assertEqual(fresh.snapshot(), {"mode": "none", "configured": "live", "live": {"login": False, "ip": None, "message": ""}})
        with self.assertRaisesRegex(OrderRejected, "configured for Live"):
            fresh.set_mode("paper")

    def test_intraday_positions_are_squared_off_from_15_15_with_limit_orders(self):
        entry = self.order()
        self.deliver(*self.fyers.fill(self.fyers_id(entry)))
        self.clock.now = at(15, 16)
        self.clock.mono += 5
        self.desk.housekeeping()
        exit_ = next(o for o in self.desk.broker.orders() if o.get("role") == "square-off")
        self.assertEqual((exit_["side"], exit_["limitPrice"], exit_["type"]), (SELL, 99.95, 1))
        self.quotes[CE] = {"ltp": 99.0, "bid": 98.9, "ask": 99.0}
        self.clock.now += 21
        self.clock.mono += 5
        self.desk.housekeeping()                                   # still waiting: moved to the bid
        self.assertEqual(self.fyers.book[exit_["brokerId"]]["limitPrice"], 98.9)


class HelperTests(unittest.TestCase):
    def test_tags_times_and_the_ip_check(self):
        self.assertEqual(order_tag("LV261217-00012"), "LV26121700012")
        self.assertEqual(tag_value("1:LV26121700012"), "LV26121700012")
        self.assertEqual(tag_value("2:Untagged"), "Untagged")
        self.assertEqual(parse_time("16-Dec-2026 10:00:00", 0), at(10, 0))
        self.assertEqual(parse_time("16-12-2026 10:00:00", 0), at(10, 0))
        self.assertEqual(parse_time(1797393600000, 0), 1797393600)
        self.assertEqual(parse_time("garbage", 5.0), 5.0)
        self.assertTrue(public_ip_status("203.0.113.7", "203.0.113.7")["ok"])
        self.assertIn("not set", public_ip_status("203.0.113.7", "")["note"])
        self.assertIn("Could not read", public_ip_status(None, "203.0.113.7", "timeout")["note"])


if __name__ == "__main__":
    unittest.main()
