"""Paper trading: order lifecycle, exchange-rule rejections, fills, risk limits, the order log."""
import json
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

import trading
from trading import (BUY, SELL, CANCELLED, FILLED, PENDING, REJECTED, OrderRejected, TradingDesk, TradingDisabled,
                     build_positions, trade_charges, check_trigger, contract_specs, daily_pnl, max_order_quantity)

IST = ZoneInfo("Asia/Kolkata")
CE = "NSE:NIFTY26D2225000CE"
PE = "NSE:NIFTY26D2225000PE"
FUT = "NSE:NIFTY26DECFUT"
SPECS = {
    CE: {"lot": 65, "tick": 0.05, "freeze": 1755, "upper": 900.0, "lower": 0.05, "expiry": 1798000000, "label": "NIFTY 22 Dec 26 25000 CE"},
    PE: {"lot": 65, "tick": 0.05, "freeze": 1755, "upper": 900.0, "lower": 0.05, "expiry": 1798000000, "label": "NIFTY 22 Dec 26 25000 PE"},
    FUT: {"lot": 65, "tick": 0.1, "freeze": 1755, "upper": 28000.0, "lower": 23000.0, "expiry": 1798538400, "label": "NIFTY 29 Dec 26 FUT"},
}


class Clock:
    def __init__(self, at):
        self.now = at
        self.mono = 1000.0

    def __call__(self):
        return self.now

    def monotonic(self):
        return self.mono


def at(hour, minute, day=16):
    return datetime(2026, 12, day, hour, minute, tzinfo=IST).timestamp()


class DeskCase(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.local = Path(self.dir.name)
        self.clock = Clock(at(10, 0))
        self.quotes = {}
        self.desk = self.make()
        self.desk.set_mode("paper")
        self.ids = 0

    def make(self):
        return TradingDesk(self.local, specs=SPECS.get, quotes=self.quotes.get, spot=lambda: 25000.0,
                           clock=self.clock, monotonic=self.clock.monotonic)

    def tearDown(self):
        if self.desk.log:
            self.desk.log.close()
        self.dir.cleanup()

    def order(self, **changes):
        self.ids += 1
        self.clock.mono += 1                      # one action a second: never the rate cap unless a test wants it
        request = {"clientId": f"c{self.ids}", "symbol": CE, "side": "BUY", "qty": 65, "limitPrice": 100.0,
                   "productType": "INTRADAY", **changes}
        return self.desk.place(request)

    def tick(self, symbol=CE, ltp=None, bid=None, ask=None):
        quote = {"ltp": ltp, "bid": bid, "ask": ask}
        self.quotes[symbol] = quote
        if symbol in self.desk.watching:
            self.desk.on_quote(symbol, quote)


class LifecycleTests(DeskCase):
    def test_limit_order_rests_then_fills_when_the_ask_reaches_it(self):
        placed = self.order()
        self.assertEqual(placed["status"], PENDING)
        self.assertIn(CE, self.desk.watching)
        self.tick(ltp=101, bid=100.5, ask=101.5)
        self.assertEqual(self.desk.find(placed["id"])["status"], PENDING)
        self.tick(ltp=100, bid=99.5, ask=99.9)
        filled = self.desk.find(placed["id"])
        self.assertEqual((filled["status"], filled["filledQty"], filled["tradedPrice"]), (FILLED, 65, 99.9))
        self.assertNotIn(CE, self.desk.watching)
        self.assertEqual(self.desk.snapshot()["positions"][0]["netQty"], 65)

    def test_a_trade_through_the_limit_fills_at_the_limit(self):
        placed = self.order()
        self.tick(ltp=99.5, bid=None, ask=None)
        self.assertEqual(self.desk.find(placed["id"])["tradedPrice"], 100.0)

    def test_marketable_order_fills_at_once_from_the_latest_quote(self):
        self.quotes[CE] = {"ltp": 98, "bid": 97.9, "ask": 98.1}
        placed = self.order()
        self.assertEqual((placed["status"], placed["tradedPrice"]), (FILLED, 98.1))

    def test_sell_fills_at_the_bid(self):
        self.quotes[CE] = {"ltp": 98, "bid": 97.9, "ask": 98.1}
        self.order()
        sold = self.order(side="SELL", limitPrice=97.0)
        self.assertEqual(sold["tradedPrice"], 97.9)
        position = self.desk.snapshot()["positions"][0]
        self.assertEqual((position["netQty"], position["realizedToday"]), (0, round((97.9 - 98.1) * 65, 2)))

    def test_slippage_makes_the_price_worse_but_never_past_the_limit(self):
        self.desk.update_settings({"slippageTicks": 2})
        self.quotes[CE] = {"ltp": 98, "bid": 97.9, "ask": 98.0}
        self.assertEqual(self.order(limitPrice=100.0)["tradedPrice"], 98.1)
        self.assertEqual(self.order(limitPrice=98.05)["tradedPrice"], 98.05)

    def test_modify_and_cancel(self):
        placed = self.order(limitPrice=90.0)
        self.clock.mono += 1
        modified = self.desk.modify(placed["id"], {"limitPrice": 92.5, "qty": 130})
        self.assertEqual((modified["limitPrice"], modified["qty"]), (92.5, 130))
        self.clock.mono += 1
        cancelled = self.desk.cancel(placed["id"])
        self.assertEqual(cancelled["status"], CANCELLED)
        self.assertNotIn(CE, self.desk.watching)
        self.clock.mono += 1
        with self.assertRaisesRegex(OrderRejected, "only pending"):
            self.desk.cancel(placed["id"])

    def test_status_names_include_partial_and_trigger_pending(self):
        names = {o["id"]: o["statusName"] for o in self.desk.snapshot()["orders"]}
        self.assertEqual(names, {})
        stop = self.order(type="SL", limitPrice=105.0, stopPrice=104.0)
        self.assertEqual(self.desk.snapshot()["orders"][0]["statusName"], "trigger pending")
        self.tick(ltp=104.2, bid=104.1, ask=104.3)
        self.assertEqual(self.desk.find(stop["id"])["status"], FILLED)
        self.assertEqual(trading._public({"status": PENDING, "filledQty": 65})["statusName"], "partial")

    def test_trigger_entry_follows_the_fyers_rule(self):
        self.tick(ltp=100.0, bid=99.9, ask=100.1)
        with self.assertRaisesRegex(OrderRejected, "buy trigger must be above the last price"):
            self.order(type="SL", limitPrice=100.5, stopPrice=99.5)
        buy = self.order(type="SL", limitPrice=103.0, stopPrice=102.0)     # buy a breakout above the LTP
        self.assertEqual(buy["statusName"] if "statusName" in buy else trading._public(buy)["statusName"], "trigger pending")
        self.clock.mono += 1
        with self.assertRaisesRegex(OrderRejected, "buy trigger must be above"):
            self.desk.modify(buy["id"], {"stopPrice": 99.0, "limitPrice": 103.0})
        self.tick(ltp=102.1, bid=102.0, ask=102.2)
        self.assertEqual(self.desk.find(buy["id"])["status"], FILLED)
        self.assertEqual(self.desk.find(buy["id"])["tradedPrice"], 102.2)
        with self.assertRaisesRegex(OrderRejected, "sell trigger must be below"):
            self.order(type="SL", side="SELL", limitPrice=102.0, stopPrice=103.0)
        check_trigger({"type": 4, "side": BUY, "stopPrice": 99.0}, None)         # no last price: not checked

    def test_snapshot_pnl_is_net_of_charges(self):
        self.tick(ltp=100.0, bid=99.9, ask=100.0)
        self.order(limitPrice=100.0)
        self.tick(ltp=110.0, bid=110.0, ask=110.1)
        self.order(side="SELL", limitPrice=110.0)
        snap = self.desk.snapshot()
        gross = 650.0
        self.assertGreater(snap["charges"], 0)
        self.assertAlmostEqual(snap["dayPnl"], round(gross - snap["charges"], 2), places=2)
        self.assertAlmostEqual(sum(snap["chargeParts"].values()), snap["charges"], places=1)
        self.assertEqual(snap["positions"][0]["chargesToday"], snap["charges"])
        self.assertAlmostEqual(snap["funds"]["realized"], round(gross - snap["charges"], 2), places=2)
        self.assertEqual(self.desk.history()["days"][0]["net"], round(gross - snap["charges"], 2))

    def test_charges_and_positions_are_worked_out_again_only_after_a_fill_or_a_new_day(self):
        self.tick(ltp=100.0, bid=99.9, ask=100.0)
        self.order(limitPrice=100.0)
        calls = []
        real = trading.trade_charges
        trading.trade_charges = lambda trades, *a, **k: calls.append(len(trades)) or real(trades, *a, **k)
        self.desk._ledger_cache = None                                     # count from an empty cache
        try:
            first = self.desk.snapshot()
            self.desk.snapshot(); self.desk.positions(); self.desk.history()
            self.assertEqual(calls, [1])                                   # one computation for all four
            self.desk.positions()[(CE, "INTRADAY")]["netQty"] = 999       # a caller's change never reaches the cache
            self.assertEqual(self.desk.snapshot()["positions"][0]["netQty"], 65)
            self.tick(ltp=110.0, bid=110.0, ask=110.1)
            self.order(side="SELL", limitPrice=110.0)                      # a fill: worked out again
            after = self.desk.snapshot()
            self.assertEqual(calls, [1, 2])
            self.assertGreater(after["charges"], first["charges"])
            self.clock.now = at(10, 0, day=17)                             # a new day: today's figures start again
            self.assertEqual(self.desk.snapshot()["charges"], 0)
            self.assertEqual(calls, [1, 2, 2])
        finally:
            trading.trade_charges = real

    def test_repeated_client_id_never_sends_twice(self):
        first = self.desk.place({"clientId": "same", "symbol": CE, "side": "BUY", "qty": 65, "limitPrice": 90})
        again = self.desk.place({"clientId": "same", "symbol": CE, "side": "BUY", "qty": 65, "limitPrice": 90})
        self.assertTrue(again["duplicate"])
        self.assertEqual(again["id"], first["id"])
        self.assertEqual(len([o for o in self.desk.broker.orders()]), 1)

    def test_order_ids_are_unique_and_survive_a_restart(self):
        first = self.order(limitPrice=90.0)["id"]
        self.desk.log.close()
        self.desk = self.make()                  # the saved mode is paper: the log is replayed
        self.assertEqual(self.desk.mode, "paper")
        self.assertEqual(self.desk.find(first)["status"], PENDING)
        second = self.order(limitPrice=90.0)["id"]
        self.assertNotEqual(first, second)
        self.assertTrue(first.startswith("PP261216-") and second.startswith("PP261216-"))


class RejectionTests(DeskCase):
    def rejected(self, pattern, **changes):
        with self.assertRaisesRegex(OrderRejected, pattern):
            self.order(**changes)
        order = self.desk.snapshot()["orders"][0]
        self.assertEqual(order["status"], REJECTED)
        return order

    def test_exchange_rules(self):
        self.rejected("whole lots of 65", qty=100)
        self.rejected("steps of ₹0.05", limitPrice=100.03)
        self.rejected("outside the day's band", limitPrice=950.0)
        self.desk.update_settings({"maxLotsPerOrder": 30, "capital": 5e6})     # the risk limit is checked first
        self.rejected("maximum per order", qty=65 * 27)
        self.rejected("No FYERS contract details", symbol="NSE:NIFTY26D2299999CE")
        with self.assertRaisesRegex(OrderRejected, "Market orders are not allowed"):
            self.order(type="MARKET")

    def test_futures_use_their_own_tick(self):
        self.rejected("steps of ₹0.1", symbol=FUT, limitPrice=25000.05)

    def test_market_closed(self):
        self.clock.now = at(16, 0)
        self.rejected("Market closed")

    def test_max_quantity_is_below_the_freeze_quantity(self):
        self.assertEqual(max_order_quantity(SPECS[CE]), 1690)          # 26 lots of 65 (freeze 1755 = 27 lots)
        self.desk.update_settings({"maxLotsPerOrder": 30, "capital": 5e6})
        self.assertEqual(self.order(qty=1690, limitPrice=10.0)["status"], PENDING)


class RiskTests(DeskCase):
    def test_lots_per_order(self):
        self.desk.update_settings({"maxLotsPerOrder": 2})
        with self.assertRaisesRegex(OrderRejected, "3 lots is above the limit of 2"):
            self.order(qty=195)

    def test_open_positions_limit_allows_exits(self):
        self.desk.update_settings({"maxOpenPositions": 1})
        self.quotes[CE] = {"ltp": 98, "bid": 97.9, "ask": 98.1}
        self.quotes[PE] = {"ltp": 50, "bid": 49.9, "ask": 50.1}
        self.order()
        with self.assertRaisesRegex(OrderRejected, "1 open positions; the limit is 1"):
            self.order(symbol=PE)
        self.assertEqual(self.order(side="SELL", limitPrice=97.0)["status"], FILLED)

    def test_funds(self):
        self.desk.update_settings({"capital": 10000})
        with self.assertRaisesRegex(OrderRejected, "Insufficient funds"):
            self.order(qty=650)

    def test_kill_switch_cancels_and_blocks_new_exposure_but_not_exits(self):
        self.quotes[CE] = {"ltp": 98, "bid": 97.9, "ask": 98.1}
        self.order()
        resting = self.order(symbol=PE, limitPrice=10.0)
        result = self.desk.set_kill(True)
        self.assertEqual(result["cancelled"], [resting["id"]])
        with self.assertRaisesRegex(OrderRejected, "kill switch is on"):
            self.order(symbol=PE, limitPrice=10.0)
        self.assertEqual(self.order(side="SELL", limitPrice=97.0)["status"], FILLED)
        self.desk.set_kill(False)
        self.assertEqual(self.order(symbol=PE, limitPrice=10.0)["status"], PENDING)

    def test_daily_loss_limit(self):
        self.desk.update_settings({"maxDailyLoss": 1000})
        self.quotes[CE] = {"ltp": 98, "bid": 97.9, "ask": 98.1}
        self.order()
        self.quotes[CE] = {"ltp": 80, "bid": 79.9, "ask": 80.1}      # open loss (80 - 98.1) x 65 = -1,176.5
        with self.assertRaisesRegex(OrderRejected, "loss has reached"):
            self.order(symbol=PE, limitPrice=10.0)
        self.assertTrue(self.desk.snapshot()["lossLocked"])
        self.assertEqual(self.order(side="SELL", limitPrice=79.0)["status"], FILLED)

    def test_order_rate_cap(self):
        for n in range(trading.ORDER_RATE_PER_SECOND):
            self.desk.place({"clientId": f"r{n}", "symbol": CE, "side": "BUY", "qty": 65, "limitPrice": 50})
        with self.assertRaisesRegex(OrderRejected, "rate limit"):
            self.desk.place({"clientId": "r-last", "symbol": CE, "side": "BUY", "qty": 65, "limitPrice": 50})
        self.clock.mono += 1.01
        self.assertEqual(self.desk.place({"clientId": "r-after", "symbol": CE, "side": "BUY", "qty": 65,
                                          "limitPrice": 50})["status"], PENDING)

    def test_settings_are_validated_and_kept(self):
        with self.assertRaisesRegex(OrderRejected, "maxLotsPerOrder must be between"):
            self.desk.update_settings({"maxLotsPerOrder": 0})
        self.desk.update_settings({"maxDailyLoss": 2500})
        self.desk.log.close()
        self.desk = self.make()
        self.assertEqual(self.desk.settings["maxDailyLoss"], 2500)


class ExitPlanTests(DeskCase):
    def test_stop_loss_and_target_become_an_oco_pair_after_the_fill(self):
        self.quotes[CE] = {"ltp": 98, "bid": 97.9, "ask": 98.1}
        entry = self.order(exits={"stopLoss": 90.0, "target": 120.0})
        self.assertEqual(entry["status"], FILLED)
        exits = {o["role"]: o for o in self.desk.broker.orders() if o.get("role")}
        self.assertEqual(set(exits), {"target", "stop"})
        self.assertEqual((exits["target"]["side"], exits["target"]["limitPrice"]), (SELL, 120.0))
        self.assertEqual((exits["stop"]["type"], exits["stop"]["stopPrice"], exits["stop"]["limitPrice"]), (4, 90.0, 87.3))
        self.tick(ltp=89.5, bid=89.4, ask=89.6)                     # the stop triggers and fills at the bid
        self.assertEqual(self.desk.find(exits["stop"]["id"])["status"], FILLED)
        self.assertEqual(self.desk.find(exits["target"]["id"])["status"], CANCELLED)
        self.assertEqual(self.desk.snapshot()["positions"][0]["netQty"], 0)

    def test_a_pending_entry_s_stop_loss_and_target_can_be_changed(self):
        self.quotes[CE] = {"ltp": 98, "bid": 97.9, "ask": 98.1}
        entry = self.order(limitPrice=95.0)                         # waits below the ask
        self.clock.mono += 1
        changed = self.desk.modify(entry["id"], {"exits": {"stopLoss": 90.0, "target": 110.0}})
        self.assertEqual(changed["exits"], {"stopLoss": 90.0, "target": 110.0})
        self.assertEqual(changed["limitPrice"], 95.0)               # only the plan changed
        self.assertEqual(self.desk.snapshot()["orders"][0]["exits"], {"stopLoss": 90.0, "target": 110.0})
        self.clock.mono += 1
        with self.assertRaisesRegex(OrderRejected, "Stop-loss must be below"):
            self.desk.modify(entry["id"], {"exits": {"stopLoss": 96.0}})
        self.clock.mono += 1
        with self.assertRaisesRegex(OrderRejected, "Target must be above"):   # a new limit is checked against the plan
            self.desk.modify(entry["id"], {"limitPrice": 112.0})
        self.clock.mono += 1
        self.desk.modify(entry["id"], {"limitPrice": 96.0, "exits": {"stopLoss": 91.0}})   # target removed
        self.desk.log.close()
        self.desk = self.make()                                      # the changed plan survives a restart
        self.assertEqual(self.desk.plans[entry["id"]], {"stopLoss": 91.0, "target": None})
        self.tick(ltp=95.9, bid=95.8, ask=96.0)                      # fills: only the stop is placed
        exits = {o["role"]: o for o in self.desk.broker.orders() if o.get("role")}
        self.assertEqual(set(exits), {"stop"})
        self.assertEqual(exits["stop"]["stopPrice"], 91.0)
        self.clock.mono += 1
        with self.assertRaisesRegex(OrderRejected, "only on an entry order that is still pending"):
            self.desk.modify(exits["stop"]["id"], {"exits": {"target": 100.0}})
        self.clock.mono += 1
        other = self.order(limitPrice=90.0, exits={"stopLoss": 85.0})
        self.clock.mono += 1
        self.assertNotIn("exits", self.desk.modify(other["id"], {"exits": None}))   # cleared
        self.assertNotIn(other["id"], self.desk.plans)

    def test_exit_prices_must_be_on_the_right_side(self):
        with self.assertRaisesRegex(OrderRejected, "Stop-loss must be below"):
            self.order(exits={"stopLoss": 110.0})
        with self.assertRaisesRegex(OrderRejected, "Target must be above"):
            self.order(exits={"target": 90.0})

    def test_intraday_square_off_at_15_20(self):
        self.quotes[CE] = {"ltp": 98, "bid": 97.9, "ask": 98.1}
        self.order()
        self.order(symbol=PE, limitPrice=10.0, productType="INTRADAY")
        self.order(productType="MARGIN", limitPrice=99.0)
        self.clock.now = at(15, 20)
        self.quotes[CE] = {"ltp": 105, "bid": 104.9, "ask": 105.1}
        self.desk.housekeeping()
        book = self.desk.positions()
        self.assertEqual(book[(CE, "INTRADAY")]["netQty"], 0)
        self.assertEqual(book[(CE, "INTRADAY")]["realizedToday"], round((105 - 98.1) * 65, 2))
        self.assertEqual(book[(CE, "MARGIN")]["netQty"], 65)               # carry-forward stays
        self.assertFalse(any(o["status"] == PENDING and o["productType"] == "INTRADAY" for o in self.desk.broker.orders()))

    def test_exit_orders_close_at_the_bid(self):
        self.quotes[CE] = {"ltp": 98, "bid": 97.9, "ask": 98.1}
        self.order()
        self.assertEqual(self.desk.exit_orders(), [{"symbol": CE, "side": SELL, "type": 1, "qty": 65,
                                                    "limitPrice": 97.9, "productType": "INTRADAY"}])


class ModeAndLogTests(DeskCase):
    def test_normal_mode_refuses_everything_and_shows_nothing(self):
        self.desk.set_mode("none")
        self.assertEqual(self.desk.snapshot(), {"mode": "none", "configured": None})
        with self.assertRaises(TradingDisabled):
            self.order()
        self.assertEqual(self.desk.symbols(), set())
        self.assertEqual(json.loads((self.local / "trading-mode.json").read_text())["mode"], "none")

    def test_live_cannot_be_set_from_the_page(self):
        with self.assertRaisesRegex(OrderRejected, "server's configuration"):
            self.desk.set_mode("live")

    def test_switching_to_normal_needs_no_open_orders(self):
        placed = self.order(limitPrice=90.0)
        with self.assertRaisesRegex(OrderRejected, "Cancel the open paper orders"):
            self.desk.set_mode("none")
        self.clock.mono += 1
        self.desk.cancel(placed["id"])
        self.desk.set_mode("none")
        self.desk.set_mode("paper")
        self.assertEqual(self.desk.find(placed["id"])["status"], CANCELLED)

    def test_the_log_is_append_only(self):
        self.order(limitPrice=90.0)
        db = sqlite3.connect(self.local / "trading-paper.sqlite3")
        with self.assertRaisesRegex(sqlite3.DatabaseError, "append-only"):
            db.execute("UPDATE order_log SET event='x'")
        with self.assertRaisesRegex(sqlite3.DatabaseError, "append-only"):
            db.execute("DELETE FROM order_log")
        events = [row[0] for row in db.execute("SELECT event FROM order_log ORDER BY seq")]
        db.close()
        self.assertEqual(events, ["placed"])

    def test_paper_records_are_kept_apart_from_live(self):
        self.order(limitPrice=90.0)
        self.assertTrue((self.local / "trading-paper.sqlite3").exists())
        self.assertFalse((self.local / "trading-live.sqlite3").exists())

    def test_symbols_to_stream(self):
        self.quotes[CE] = {"ltp": 98, "bid": 97.9, "ask": 98.1}
        self.order()
        self.order(symbol=PE, limitPrice=10.0)
        self.assertEqual(self.desk.symbols(), {CE, PE})


class PositionTests(unittest.TestCase):
    def test_average_cost_and_crossing_zero(self):
        now = at(11, 0)
        trades = [{"symbol": CE, "productType": "INTRADAY", "side": BUY, "qty": 130, "price": 100, "at": now},
                  {"symbol": CE, "productType": "INTRADAY", "side": BUY, "qty": 65, "price": 106, "at": now},
                  {"symbol": CE, "productType": "INTRADAY", "side": SELL, "qty": 260, "price": 110, "at": now}]
        p = build_positions(trades, now)[(CE, "INTRADAY")]
        self.assertEqual((p["netQty"], p["avgPrice"], p["realized"]), (-65, 110, 195 * 8))
        self.assertEqual(daily_pnl(trades), [{"date": "2026-12-16", "realized": 1560.0, "trades": 3, "turnover": 48490.0,
                                              "charges": 134.68, "net": 1425.32}])
        self.assertEqual((p["charges"], p["chargesToday"]), (134.68, 134.68))

    def test_charges_per_trade(self):
        # Worked by hand: a ₹13,000 option buy and a ₹28,600 option sell, each its own order. Option brokerage
        # is a flat ₹20 an order (FYERS), not 0.03%: buy 20 + exch 4.6189 (0.03503% + IPFT 0.0005%) + SEBI 0.013
        # + stamp 0.39 + GST 4.4337 (18% of brokerage, exchange and SEBI).
        buy, sell = trade_charges([
            {"orderId": "A", "symbol": CE, "side": BUY, "qty": 130, "price": 100},
            {"orderId": "B", "symbol": CE, "side": SELL, "qty": 260, "price": 110}])
        self.assertEqual((buy["brokerage"], buy["stt"], buy["stamp"]), (20.0, 0, 0.39))
        self.assertAlmostEqual(buy["exchange"], 4.6189, places=4)
        self.assertAlmostEqual(buy["total"], 29.4556, places=3)
        self.assertEqual((sell["stt"], sell["stamp"], sell["brokerage"]), (42.9, 0, 20.0))
        self.assertAlmostEqual(sell["total"], 78.5244, places=3)
        # One lot bought and sold at ₹180: ₹40 brokerage, ₹17.55 STT, ₹8.31 exchange + SEBI, ₹8.70 GST, ₹0.35 stamp.
        round_trip = trade_charges([{"orderId": "X", "symbol": CE, "side": BUY, "qty": 65, "price": 180},
                                    {"orderId": "Y", "symbol": CE, "side": SELL, "qty": 65, "price": 180}])
        self.assertAlmostEqual(sum(t["total"] for t in round_trip), 74.94, places=2)
        # The user's FYERS net-P&L table (16 Dec 2026), row by row, to the paisa.
        def total(symbol, legs):
            fills = [{"orderId": f"o{i}", "symbol": symbol, "side": s, "qty": q, "price": p} for i, (s, q, p) in enumerate(legs)]
            return round(sum(c["total"] for c in trade_charges(fills)), 2)
        self.assertEqual(total("NSE:NIFTY26D2225700PE", [(BUY, 65, 121.20), (SELL, 65, 118.95)]), 65.60)
        self.assertEqual(total("NSE:NIFTY26D2225900CE", [(BUY, 65, 110.00), (SELL, 65, 110.75)]), 64.25)
        self.assertEqual(total("NSE:NIFTY26D2225600PE", [(BUY, 65, 118.275), (BUY, 65, 118.275),
                                                         (SELL, 65, 123.575), (SELL, 65, 123.575)]), 132.18)
        # Brokerage is ₹20 at most per order, shared across its fills by value.
        fills = trade_charges([{"orderId": "C", "symbol": CE, "side": BUY, "qty": 650, "price": 200},
                               {"orderId": "C", "symbol": CE, "side": BUY, "qty": 650, "price": 200}])
        self.assertEqual([f["brokerage"] for f in fills], [10.0, 10.0])
        future = trade_charges([{"orderId": "D", "symbol": "NSE:NIFTY26DECFUT", "side": SELL, "qty": 65, "price": 26000}])[0]
        self.assertAlmostEqual(future["stt"], 65 * 26000 * 0.0005)
        self.assertEqual(future["brokerage"], 20.0)
        small = trade_charges([{"orderId": "E", "symbol": "NSE:NIFTY26DECFUT", "side": BUY, "qty": 1, "price": 26000}])[0]
        self.assertAlmostEqual(small["brokerage"], 7.8)                 # futures: 0.03% when below ₹20

    def test_contract_specs_from_the_fyers_master(self):
        master = {CE: {"underSym": "NIFTY", "minLotSize": 65, "tickSize": 0.05, "qtyFreeze": "1755",
                       "upperPrice": 6607.8, "lowerPrice": 5246.9, "expiryDate": "1797933600",
                       "symbolDetails": "NIFTY 22 Dec 26 25000 CE"},
                  "NSE:BANKNIFTY26DECFUT": {"underSym": "BANKNIFTY", "minLotSize": 30, "tickSize": 0.05}}
        self.assertEqual(contract_specs(master), {CE: {"lot": 65, "tick": 0.05, "freeze": 1755, "upper": 6607.8,
                                                       "lower": 5246.9, "expiry": 1797933600,
                                                       "label": "NIFTY 22 Dec 26 25000 CE"}})


class RealisticFillTests(DeskCase):
    def quote(self, **q):
        self.quotes[CE] = q
        if CE in self.desk.watching:
            self.desk.on_quote(CE, q)

    def test_a_buy_fills_only_the_lots_quoted_at_the_ask_and_waits_for_the_rest(self):
        placed = self.order(qty=195)                                       # 3 lots resting at 100
        self.quote(ltp=100.2, bid=100.0, ask=100.0, askSize=140)           # 2 lots on offer (140 // 65)
        order = self.desk.find(placed["id"])
        self.assertEqual((order["status"], order["filledQty"]), (PENDING, 130))
        self.quote(ltp=100.0, bid=99.9, ask=100.0, askSize=30)             # less than a lot: nothing
        self.assertEqual(self.desk.find(placed["id"])["filledQty"], 130)
        self.quote(ltp=100.0, bid=99.9, ask=99.95, askSize=500)
        order = self.desk.find(placed["id"])
        self.assertEqual((order["status"], order["filledQty"]), (FILLED, 195))
        self.assertEqual(self.desk.snapshot()["positions"][0]["netQty"], 195)

    def test_a_touch_of_the_limit_is_not_a_fill_but_a_tick_through_is(self):
        placed = self.order()
        self.quote(ltp=100.0)                                             # traded at the limit: still queued
        self.assertEqual(self.desk.find(placed["id"])["status"], PENDING)
        self.quote(ltp=99.95)                                             # a tick through: filled at the limit
        self.assertEqual(self.desk.find(placed["id"])["tradedPrice"], 100.0)

    def test_the_touch_model_fills_on_a_touch(self):
        self.desk.update_settings({"fillModel": "touch"})
        placed = self.order(qty=195)
        self.quote(ltp=100.0)
        self.assertEqual(self.desk.find(placed["id"])["status"], FILLED)
        with self.assertRaises(OrderRejected):
            self.desk.update_settings({"fillModel": "magic"})
        self.assertEqual(self.desk.snapshot()["settings"]["fillModel"], "touch")


class ProtectionTests(DeskCase):
    def long(self):
        self.quotes[CE] = {"ltp": 100.0, "bid": 99.9, "ask": 100.0}
        self.order(limitPrice=100.0)
        return self.desk.snapshot()["positions"][0]

    def test_an_open_position_gets_a_stop_loss_and_target_then_moves_and_removes_them(self):
        self.assertIsNone(self.long()["stopLoss"])
        self.clock.mono += 1
        result = self.desk.protect(CE, "INTRADAY", {"stopLoss": 90.0, "target": 120.0})
        self.assertEqual((result["stopLoss"], result["target"]), (90.0, 120.0))
        stop = self.desk.find(result["stopId"])
        self.assertEqual((stop["side"], stop["type"], stop["qty"], stop["limitPrice"]), (SELL, 4, 65, 87.3))
        self.tick(ltp=104.0, bid=103.9, ask=104.0)                       # in profit: the stop can go to breakeven
        self.clock.mono += 1
        moved = self.desk.protect(CE, "INTRADAY", {"stopLoss": 100.0})       # breakeven: modified in place
        self.assertEqual((moved["stopId"], moved["stopLoss"], moved["target"]), (result["stopId"], 100.0, 120.0))
        self.assertEqual(self.desk.find(result["stopId"])["limitPrice"], 97.0)
        self.clock.mono += 1
        removed = self.desk.protect(CE, "INTRADAY", {"target": None})
        self.assertIsNone(removed["target"])
        self.assertEqual(self.desk.find(result["targetId"])["status"], CANCELLED)
        position = self.desk.snapshot()["positions"][0]
        self.assertEqual((position["stopLoss"], position["target"]), (100.0, None))

    def test_the_stop_loss_closes_the_position_and_cancels_the_target(self):
        self.long()
        self.clock.mono += 1
        result = self.desk.protect(CE, "INTRADAY", {"stopLoss": 95.0, "target": 110.0})
        self.tick(ltp=94.5, bid=94.5, ask=94.6)
        self.assertEqual(self.desk.find(result["stopId"])["status"], FILLED)
        self.assertEqual(self.desk.find(result["targetId"])["status"], CANCELLED)
        self.assertEqual(self.desk.snapshot()["positions"][0]["netQty"], 0)

    def test_prices_on_the_wrong_side_of_the_last_price_are_refused(self):
        self.long()
        for changes, message in (({"stopLoss": 100.5}, "below the last price"), ({"target": 99.0}, "above the last price"),
                                 ({"stopLoss": 90.03}, "steps of")):
            self.clock.mono += 1
            with self.assertRaisesRegex(OrderRejected, message):
                self.desk.protect(CE, "INTRADAY", changes)
        with self.assertRaisesRegex(OrderRejected, "No open position"):
            self.desk.protect(PE, "INTRADAY", {"stopLoss": 50.0})

    def test_a_short_position_s_stop_sits_above(self):
        self.quotes[CE] = {"ltp": 100.0, "bid": 100.0, "ask": 100.1}
        self.order(side="SELL", limitPrice=100.0)
        self.clock.mono += 1
        result = self.desk.protect(CE, "INTRADAY", {"stopLoss": 110.0, "target": 80.0})
        stop = self.desk.find(result["stopId"])
        self.assertEqual((stop["side"], stop["limitPrice"]), (BUY, 113.3))

    def test_a_stop_that_gaps_past_its_limit_is_flagged_and_exit_now_fills_it(self):
        self.long()
        self.clock.mono += 1
        stop_id = self.desk.protect(CE, "INTRADAY", {"stopLoss": 95.0})["stopId"]
        self.tick(ltp=90.0, bid=90.0, ask=90.1)                           # triggered, but 90 is below the 92.15 limit
        self.assertEqual(self.desk.find(stop_id)["status"], PENDING)
        self.desk.housekeeping()
        self.assertEqual(self.desk.snapshot()["stuckStops"], [])           # not yet: under three seconds
        changes = []
        self.desk.listeners.append(changes.append)
        self.clock.now += 4
        self.desk.housekeeping()
        stuck = self.desk.snapshot()["stuckStops"]
        self.assertEqual([(s["id"], s["ltp"]) for s in stuck], [(stop_id, 90.0)])
        self.assertIn("stuck", changes)
        with self.assertRaisesRegex(OrderRejected, "already triggered"):
            self.desk.protect(CE, "INTRADAY", {"stopLoss": 85.0})
        self.clock.mono += 1
        self.desk.chase(stop_id)
        order = self.desk.find(stop_id)
        self.assertEqual((order["status"], order["tradedPrice"]), (FILLED, 90.0))
        self.assertEqual(self.desk.snapshot()["positions"][0]["netQty"], 0)
        self.desk.housekeeping()
        self.assertEqual(self.desk.snapshot()["stuckStops"], [])

    def test_only_orders_that_reduce_a_position_can_be_chased(self):
        placed = self.order(limitPrice=90.0)
        with self.assertRaisesRegex(OrderRejected, "reduces a position"):
            self.desk.chase(placed["id"])


class StatsTests(unittest.TestCase):
    def trade(self, side, qty, price, minute, symbol=CE, tag=None):
        return {"tradeId": f"t{minute}", "orderId": f"o{minute}", "symbol": symbol, "productType": "INTRADAY",
                "side": side, "qty": qty, "price": price, "at": at(10, minute), "tag": tag}

    def test_round_trips_split_on_a_flip_and_add_up_to_the_day(self):
        trades = [self.trade(BUY, 130, 100, 0, tag="ORB"), self.trade(SELL, 65, 110, 5), self.trade(SELL, 130, 120, 10),
                  self.trade(BUY, 65, 100, 20)]
        trips = trading.round_trips(trades)
        self.assertEqual([(t["side"], t["qty"], t["tag"], t["gross"]) for t in trips],
                         [("LONG", 130, "ORB", 65 * 10 + 65 * 20), ("SHORT", 65, None, 65 * 20)])
        total = sum(t["net"] for t in trips)
        self.assertAlmostEqual(total, daily_pnl(trades)[0]["net"], places=1)

    def test_stats_report_win_rate_expectancy_and_drawdown(self):
        trades = []
        for i, (entry, exit_, tag) in enumerate([(100, 110, "ORB"), (100, 90, "ORB"), (100, 95, None), (100, 120, None)]):
            trades += [self.trade(BUY, 65, entry, i * 10, tag=tag), self.trade(SELL, 65, exit_, i * 10 + 5)]
        stats = trading.trip_stats(trading.round_trips(trades))
        self.assertEqual((stats["trips"], stats["wins"], stats["winRate"], stats["sessions"]), (4, 2, 0.5, 1))
        nets = [t["net"] for t in sorted(trading.round_trips(trades), key=lambda t: t["closed"])]
        self.assertEqual(stats["maxDrawdown"], round(-(nets[1] + nets[2]), 2))
        self.assertEqual(stats["expectancy"], round(sum(nets) / 4, 2))
        self.assertEqual(set(stats["bySetup"]), {"ORB", "manual"})
        self.assertEqual(stats["bySetup"]["ORB"]["trips"], 2)
        self.assertEqual(set(stats["byHour"]), {"10:00"})


if __name__ == "__main__":
    unittest.main()
