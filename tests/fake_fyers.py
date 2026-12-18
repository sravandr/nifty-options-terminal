"""A fake FYERS order API for the tests: the same method names, requests and replies as
``fyersModel.FyersModel`` (API v3 docs, read 17 Dec 2026), and order-socket messages shaped as the SDK
passes them on (``{"s": "ok", "orders": {...}}``). Nothing here talks to FYERS.

Scripting: ``refuse_next(code, message)`` makes the next order action fail; ``lose_next()`` makes the next
placement raise as if the reply never arrived (the order still reaches the book); ``fill(id, qty, price)``
fills an order and returns the socket messages FYERS would send; ``outside_order(...)`` adds an order as if
placed on FYERS web.
"""
from __future__ import annotations

import itertools
from datetime import datetime
from zoneinfo import ZoneInfo

IST = ZoneInfo("Asia/Kolkata")


class FakeFyers:
    def __init__(self, clock):
        self.clock = clock
        self.ids = itertools.count(26121700000001)
        self.trade_ids = itertools.count(90000001)
        self.book: dict[str, dict] = {}
        self.trades: list[dict] = []
        self.carried: list[dict] = []          # positions from earlier days, as netPositions rows
        self.calls: list[tuple[str, dict | None]] = []
        self.refusal = None
        self.losing = False
        self.down = False                     # every call raises (no network)
        self.funds_rows = [{"id": 1, "title": "Total Balance", "equityAmount": 200000.0},
                           {"id": 2, "title": "Utilized Amount", "equityAmount": 12000.0},
                           {"id": 10, "title": "Available Balance", "equityAmount": 188000.0}]

    def _stamp(self) -> str:
        return datetime.fromtimestamp(self.clock(), IST).strftime("%d-%b-%Y %H:%M:%S")

    def _check(self, name, data=None):
        self.calls.append((name, data))
        if self.down:
            raise ConnectionError("network unreachable")

    def refuse_next(self, code=-99, message="Order rejected by RMS"):
        self.refusal = {"s": "error", "code": code, "message": message}

    def lose_next(self):
        self.losing = True

    # Orders ------------------------------------------------------------------------------
    def place_order(self, data):
        self._check("place_order", data)
        if self.refusal:
            refusal, self.refusal = self.refusal, None
            return refusal
        order_id = str(next(self.ids))
        self.book[order_id] = {"id": order_id, "symbol": data["symbol"], "qty": data["qty"], "remainingQuantity": data["qty"],
                               "filledQty": 0, "status": 6, "message": "", "limitPrice": data["limitPrice"],
                               "stopPrice": data.get("stopPrice") or 0, "productType": data["productType"], "type": data["type"],
                               "side": data["side"], "orderValidity": data.get("validity", "DAY"), "tradedPrice": 0,
                               "orderDateTime": self._stamp(), "orderTag": f"1:{data['orderTag']}", "source": "API"}
        if self.losing:
            self.losing = False
            raise TimeoutError("read timed out")
        return {"s": "ok", "code": 1101, "message": f"Order submitted successfully. Your Order Ref. No.{order_id}", "id": order_id}

    def modify_order(self, data):
        self._check("modify_order", data)
        if self.refusal:
            refusal, self.refusal = self.refusal, None
            return refusal
        order = self.book.get(str(data.get("id")))
        if not order:
            return {"s": "error", "code": -51, "message": "Invalid order id"}
        if order["status"] != 6:
            return {"s": "error", "code": -50, "message": "Only pending orders can be modified"}
        for key in ("limitPrice", "stopPrice", "qty"):
            if key in data:
                order[key] = data[key]
        order["remainingQuantity"] = order["qty"] - order["filledQty"]
        return {"s": "ok", "code": 1101, "message": "Successfully modified order", "id": order["id"]}

    def cancel_order(self, data):
        self._check("cancel_order", data)
        order = self.book.get(str(data.get("id")))
        if not order:
            return {"s": "error", "code": -51, "message": "Invalid order id"}
        if order["status"] != 6:
            return {"s": "error", "code": -50, "message": "Only pending orders can be cancelled"}
        order["status"] = 1
        return {"s": "ok", "code": 1103, "message": "Successfully cancelled order", "id": order["id"]}

    # Exchange side -----------------------------------------------------------------------
    def fill(self, order_id: str, qty: int | None = None, price: float | None = None) -> tuple[dict, dict]:
        """Fill (part of) an order; returns the order and trade socket messages, in that order."""
        order = self.book[order_id]
        qty = qty or order["qty"] - order["filledQty"]
        price = order["limitPrice"] if price is None else price
        done = order["filledQty"]
        order["tradedPrice"] = round((order["tradedPrice"] * done + price * qty) / (done + qty), 4)
        order["filledQty"] = done + qty
        order["remainingQuantity"] = order["qty"] - order["filledQty"]
        if order["filledQty"] >= order["qty"]:
            order["status"] = 2
        trade = {"symbol": order["symbol"], "orderDateTime": self._stamp(), "orderNumber": order_id,
                 "tradeNumber": str(next(self.trade_ids)), "exchangeOrderNo": f"1100000{order_id[-6:]}", "tradePrice": price,
                 "tradeValue": round(price * qty, 2), "tradedQty": qty, "side": order["side"], "productType": order["productType"],
                 "orderTag": order["orderTag"], "segment": 11, "exchange": 10}
        self.trades.append(trade)
        return {"s": "ok", "orders": dict(order)}, {"s": "ok", "trades": dict(trade)}

    def reject(self, order_id: str, message="RED:Margin Shortfall") -> dict:
        order = self.book[order_id]
        order.update({"status": 5, "message": message})
        return {"s": "ok", "orders": dict(order)}

    def outside_order(self, symbol, side, qty, limit, product="INTRADAY") -> str:
        order_id = str(next(self.ids))
        self.book[order_id] = {"id": order_id, "symbol": symbol, "qty": qty, "remainingQuantity": qty, "filledQty": 0,
                               "status": 6, "message": "", "limitPrice": limit, "stopPrice": 0, "productType": product,
                               "type": 1, "side": side, "tradedPrice": 0, "orderDateTime": self._stamp(),
                               "orderTag": "2:Untagged", "source": "W"}
        return order_id

    # Reads -------------------------------------------------------------------------------
    def orderbook(self, data=None):
        self._check("orderbook")
        return {"s": "ok", "code": 200, "message": "", "orderBook": [dict(o) for o in self.book.values()]}

    def tradebook(self):
        self._check("tradebook")
        return {"s": "ok", "code": 200, "message": "", "tradeBook": [dict(t) for t in self.trades]}

    def positions(self):
        self._check("positions")
        net: dict[tuple, int] = {}
        for row in self.carried:
            net[(row["symbol"], row["productType"])] = net.get((row["symbol"], row["productType"]), 0) + row["netQty"]
        for t in self.trades:
            key = (t["symbol"], t["productType"])
            net[key] = net.get(key, 0) + t["tradedQty"] * t["side"]
        rows = [{"symbol": s, "productType": p, "id": f"{s}-{p}", "netQty": q, "qty": abs(q)} for (s, p), q in net.items()]
        return {"s": "ok", "code": 200, "message": "", "netPositions": rows,
                "overall": {"count_total": len(rows), "count_open": sum(1 for r in rows if r["netQty"])}}

    def funds(self):
        self._check("funds")
        return {"s": "ok", "code": 200, "message": "", "fund_limit": self.funds_rows}
