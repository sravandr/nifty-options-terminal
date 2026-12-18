"""Live trading through FYERS (Stage 2): the ``fyers`` broker, the start-up check and the public-IP check.

The live broker keeps the same order and trade records as the paper broker (so the desk, risk limits,
charges, exits and the page work unchanged), but orders go to FYERS and their state comes back from
FYERS: from the order-update socket while it is connected, and from the order book and trade book,
read every few seconds whenever the socket is down (and every half minute in any case).

Identity: every order carries its terminal ID as the FYERS ``orderTag`` (letters and digits only, as
FYERS requires), so an order whose reply was lost (code 201 or a timeout) is found in the order book
instead of being sent twice, and an order placed outside the terminal (FYERS web or app) is recognised
as such: it is shown, flagged in the start-up check, and never managed.

A fill reaches the desk (which then places the stop-loss and target, or cancels the other half of an
OCO pair) only once the trades for it have arrived, so positions are never read from an order update
that is ahead of the trade book.

FYERS facts used here (API v3 docs, read 17 Dec 2026): order status 1 cancelled, 2 filled, 4 transit,
5 rejected, 6 pending, 7 expired; ``orderDateTime`` like ``02-Aug-2023 13:01:42`` (IST); success codes
1101 (placed, modified) and 1103 (cancelled); code 201: not acknowledged, check the order book before
placing again; ``orderTag`` 1-30 letters or digits, returned with a ``1:`` prefix.
"""

from __future__ import annotations

import re
import time
from datetime import datetime

from trading import (BUY, CANCELLED, FILLED, IST, LIMIT, PENDING, REJECTED, STOP_LIMIT, TRANSIT, OrderRejected,
                     PaperBroker, _float, check_trigger)

FYERS_STATUS = {1: CANCELLED, 2: FILLED, 4: TRANSIT, 5: REJECTED, 6: PENDING, 7: CANCELLED}
SYNC_FAST = 3            # seconds between order/trade book reads while the order socket is down
SYNC_SLOW = 30           # and in any case, so a missed socket message is caught within half a minute
LOST_ORDER_SECONDS = 30  # an order FYERS never confirmed and its order book does not show is marked rejected
TIME_FORMATS = ("%d-%b-%Y %H:%M:%S", "%d-%m-%Y %H:%M:%S", "%Y-%m-%d %H:%M:%S")


def order_tag(order_id: str) -> str:
    """The FYERS orderTag for a terminal order ID: letters and digits only, at most 30."""
    return re.sub(r"[^A-Za-z0-9]", "", str(order_id))[:30]


def tag_value(value) -> str:
    """A tag as FYERS returns it (``1:LV26121700012``), without the prefix."""
    text = str(value or "")
    return text.split(":", 1)[1] if re.match(r"^\d+:", text) else text


def parse_time(value, fallback: float) -> float:
    """FYERS times: ``02-Aug-2023 13:01:42`` (IST), or epoch seconds or milliseconds."""
    number = _float(value)
    if number:
        return number / 1000 if number > 1e12 else number
    for fmt in TIME_FORMATS:
        try:
            return datetime.strptime(str(value).strip(), fmt).replace(tzinfo=IST).timestamp()
        except (TypeError, ValueError):
            continue
    return fallback


def _int(value) -> int:
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return 0


def fyers_error(response: dict, action: str) -> str:
    message = str(response.get("message") or f"{action} refused").strip()
    code = response.get("code")
    return f"FYERS: {message}" + (f" (code {code})" if code not in (None, "") else "")


class FyersBroker(PaperBroker):
    """Orders through a FYERS client (``fyersModel.FyersModel``, or the fake one in the tests).

    Exchange rules are still checked here first (lot size, tick, maximum quantity, band, session
    hours), so a mistake is refused at once with a clear reason instead of a FYERS error code.
    """

    mode = "live"

    def __init__(self, record, specs, client, clock=time.time):
        super().__init__(record, specs, clock=clock)
        self.client = client
        self.by_broker: dict[str, str] = {}     # FYERS order ID -> terminal ID
        self.by_tag: dict[str, str] = {}        # orderTag -> terminal ID
        self.seen_trades: set[str] = set()
        self.notified: dict[str, tuple] = {}
        self.socket_up = False
        self.last_sync = 0.0
        self.sync_error = ""
        self.positions_seen: list[dict] | None = None   # FYERS netPositions at the last read
        self.funds_seen: dict | None = None

    # Calls ---------------------------------------------------------------------------------
    def _call(self, method: str, data: dict | None = None) -> dict:
        try:
            response = getattr(self.client, method)(data) if data is not None else getattr(self.client, method)()
        except Exception as exc:                      # network error or timeout: the outcome is unknown
            return {"s": "error", "code": None, "message": f"no reply from FYERS ({exc.__class__.__name__})", "lost": True}
        if not isinstance(response, dict):
            return {"s": "error", "code": None, "message": "unexpected reply from FYERS", "lost": True}
        return response

    # Actions -------------------------------------------------------------------------------
    def place(self, order: dict) -> dict:
        quote = order.get("quote")
        order = {key: value for key, value in order.items() if key != "quote"}
        try:
            self.check(order)
            if not order.get("role"):
                check_trigger(order, _float((quote or {}).get("ltp")))
        except OrderRejected as exc:
            rejected = {**order, "status": REJECTED, "message": str(exc), "filledQty": 0, "tradedPrice": None,
                        "updatedAt": self.clock()}
            self._apply("rejected", rejected["id"], {"order": rejected})
            raise
        # Recorded before it is sent: if the terminal stops mid-call, the log still shows the attempt.
        sent = {**order, "status": TRANSIT, "message": "Sent to FYERS", "filledQty": 0, "tradedPrice": None,
                "triggered": order["type"] == LIMIT, "updatedAt": self.clock(), "brokerId": None}
        self._apply("placed", order["id"], {"order": sent})
        request = {"symbol": order["symbol"], "qty": order["qty"], "type": order["type"], "side": order["side"],
                   "productType": order["productType"], "limitPrice": order["limitPrice"],
                   "stopPrice": order.get("stopPrice") or 0, "validity": "DAY", "disclosedQty": 0,
                   "offlineOrder": False, "orderTag": order_tag(order["id"])}
        response = self._call("place_order", request)
        if response.get("s") == "ok" and response.get("id"):
            self._apply("acked", order["id"], {"brokerId": str(response["id"])})
        elif response.get("lost") or response.get("code") == 201:
            # The reply was lost: look for the order by its tag rather than sending it again.
            book = self._call("orderbook")
            found = [o for o in book.get("orderBook") or [] if tag_value(o.get("orderTag")) == order_tag(order["id"])]
            if found:
                self.apply_order(found[0])
            else:
                self._apply("update", order["id"], {"message": "FYERS did not confirm the order; checking its order book"})
        else:
            message = fyers_error(response, "Order")
            self._apply("update", order["id"], {"status": REJECTED, "message": message})
            raise OrderRejected(message)
        return self._orders[order["id"]]

    def modify(self, order_id: str, changes: dict) -> dict:
        order = self._orders.get(order_id)
        if not order:
            raise OrderRejected("Order not found")
        if order.get("external"):
            raise OrderRejected("This order was placed outside the terminal; change it on FYERS")
        if order["status"] != PENDING:
            raise OrderRejected(f"Order is {order['status'] == TRANSIT and 'not yet confirmed by FYERS' or 'not pending'}; only pending orders can be modified")
        trial = {**order, **{k: v for k, v in changes.items() if v is not None}}
        trial["qty"] = int(trial["qty"])
        if trial["qty"] <= order["filledQty"]:
            raise OrderRejected("Quantity must stay above what has filled")
        self.check(trial)
        request = {"id": order["brokerId"], "type": trial["type"], "limitPrice": trial["limitPrice"], "qty": trial["qty"]}
        if trial["type"] == STOP_LIMIT:
            request["stopPrice"] = trial["stopPrice"]
        response = self._call("modify_order", request)
        if response.get("s") != "ok":
            raise OrderRejected(fyers_error(response, "Modify"))
        self._apply("modified", order_id, {"limitPrice": trial["limitPrice"], "qty": trial["qty"],
                                           "stopPrice": trial.get("stopPrice")})
        return self._orders[order_id]

    def cancel(self, order_id: str, reason: str = "Cancelled by user") -> dict:
        order = self._orders.get(order_id)
        if not order:
            raise OrderRejected("Order not found")
        if order.get("external"):
            raise OrderRejected("This order was placed outside the terminal; cancel it on FYERS")
        if order["status"] != PENDING:
            raise OrderRejected("Only pending orders can be cancelled")
        response = self._call("cancel_order", {"id": order["brokerId"]})
        if response.get("s") != "ok":
            raise OrderRejected(fyers_error(response, "Cancel"))
        self._apply("cancelled", order_id, {"message": reason})
        return self._orders[order_id]

    def fill_now(self, order, price, reason):
        raise OrderRejected("Live orders fill at the exchange; use a limit order")

    # Ticks: only to notice a stop-loss trigger (FYERS has no status for it) -------------------
    def on_quote(self, symbol: str, quote: dict):
        orders = self.working.get(symbol)
        ltp = _float(quote.get("ltp"))
        if not orders or not ltp:
            return
        for order in list(orders):
            if order["type"] == STOP_LIMIT and not order.get("triggered") and order.get("stopPrice"):
                if (order["side"] == BUY and ltp >= order["stopPrice"]) or (order["side"] != BUY and ltp <= order["stopPrice"]):
                    self._apply("triggered", order["id"], {"ltp": ltp})

    # Updates from FYERS --------------------------------------------------------------------
    def on_order_message(self, message):
        """The order socket's order event, as the SDK passes it: ``{"s": "ok", "orders": {...}}``."""
        data = message.get("orders") if isinstance(message, dict) else None
        if isinstance(data, dict) and data:
            self.apply_order(data)

    def on_trade_message(self, message):
        data = message.get("trades") if isinstance(message, dict) else None
        if isinstance(data, dict) and data:
            self.apply_trade(data)

    def _ours(self, broker_id: str, tag) -> str | None:
        return self.by_broker.get(broker_id) or self.by_tag.get(tag_value(tag))

    def _adopt(self, broker_id: str, f: dict) -> str:
        """An order placed outside the terminal: shown and checked, never managed."""
        order_id = f"FY{broker_id}"
        if order_id not in self._orders:
            spec = self.specs(f.get("symbol")) or {}
            side = BUY if _int(f.get("side")) == 1 else -1
            kind = _int(f.get("type") or f.get("orderType")) or LIMIT
            order = {"id": order_id, "clientId": None, "symbol": f.get("symbol"), "side": side, "type": kind,
                     "qty": _int(f.get("qty") or f.get("tradedQty")), "limitPrice": _float(f.get("limitPrice")) or _float(f.get("tradePrice")),
                     "stopPrice": _float(f.get("stopPrice")) or None, "productType": f.get("productType") or "INTRADAY",
                     "label": spec.get("label") or f.get("symbol"), "lot": spec.get("lot"),
                     "placedAt": parse_time(f.get("orderDateTime"), self.clock()), "tag": "outside", "parent": None,
                     "role": None, "external": True, "status": PENDING, "message": "Placed outside the terminal",
                     "filledQty": 0, "tradedPrice": None, "triggered": True, "brokerId": broker_id, "updatedAt": self.clock()}
            self._apply("placed", order_id, {"order": order})
        return order_id

    def apply_order(self, f: dict):
        broker_id = str(f.get("id") or "")
        if not broker_id:
            return
        order_id = self._ours(broker_id, f.get("orderTag")) or self._adopt(broker_id, f)
        order = self._orders[order_id]
        status = FYERS_STATUS.get(_int(f.get("status")), order["status"])
        changes = {"brokerId": broker_id, "status": status, "filledQty": max(order["filledQty"], _int(f.get("filledQty"))),
                   "tradedPrice": _float(f.get("tradedPrice")) or order.get("tradedPrice"),
                   "message": str(f.get("message") or "") or order.get("message", ""),
                   "qty": _int(f.get("qty")) or order["qty"], "limitPrice": _float(f.get("limitPrice")) or order["limitPrice"]}
        if _float(f.get("stopPrice")):
            changes["stopPrice"] = _float(f.get("stopPrice"))
        if _int(f.get("status")) == 7:
            changes["message"] = changes["message"] or "Expired"
        if any(order.get(key) != value for key, value in changes.items()):
            self._apply("update", order_id, changes)
        self._notify(order_id)

    def apply_trade(self, f: dict):
        number = str(f.get("tradeNumber") or "")
        if not number or number in self.seen_trades:
            return
        broker_id = str(f.get("orderNumber") or "")
        order_id = self._ours(broker_id, f.get("orderTag")) or self._adopt(broker_id, f)
        self._apply("trade", order_id, {"tradeId": number, "qty": _int(f.get("tradedQty")),
                                        "price": _float(f.get("tradePrice")),
                                        "at": parse_time(f.get("orderDateTime"), self.clock())})
        self._notify(order_id)

    def _notify(self, order_id: str):
        """Tell the desk about a fill once the trades for it are here (positions come from trades)."""
        order = self._orders.get(order_id)
        if order is None:
            return
        traded = sum(t["qty"] for t in self._trades if t["orderId"] == order_id)
        if traded <= 0 or (order["status"] == FILLED and traded < order["qty"]):
            return
        key = (traded, order["status"])
        if self.notified.get(order_id) == key:
            return
        self.notified[order_id] = key
        for listener in self.listeners:
            listener("fill", order, {"qty": traded})

    # State ---------------------------------------------------------------------------------
    def _apply(self, event, order_id, data, at=None, replaying=False):
        if event not in ("acked", "update", "trade"):
            super()._apply(event, order_id, data, at=at, replaying=replaying)
            self._map(order_id)
            return
        at = self.clock() if at is None else at
        if not replaying:
            self.record(event, order_id, data)
        order = self._orders.get(order_id)
        if order is None:
            return
        if event == "acked":
            order["brokerId"] = data["brokerId"]
            if order["status"] == TRANSIT:
                order["status"] = PENDING
                order["message"] = ""
        elif event == "update":
            order.update(data)
        elif event == "trade":
            self.seen_trades.add(data["tradeId"])
            if not any(t["tradeId"] == data["tradeId"] for t in self._trades):
                self._trades.append({"tradeId": data["tradeId"], "orderId": order_id, "symbol": order["symbol"],
                                     "side": order["side"], "productType": order["productType"], "qty": data["qty"],
                                     "price": data["price"], "at": data.get("at") or at, "label": order.get("label"),
                                     "tag": order.get("tag")})
                self._trades.sort(key=lambda t: t["at"])
        order["updatedAt"] = at
        self._map(order_id)
        self._index(order_id)
        if not replaying and event != "trade":
            for listener in self.listeners:
                listener(event, order, data)

    def _map(self, order_id: str):
        order = self._orders.get(order_id)
        if order is None:
            return
        self.by_tag[order_tag(order_id)] = order_id
        if order.get("brokerId"):
            self.by_broker[str(order["brokerId"])] = order_id

    def _index(self, order_id: str):
        # Orders sent but not yet confirmed count as open too: their symbol stays on the market socket.
        order = self._orders.get(order_id)
        if order is None:
            return
        symbol = order["symbol"]
        orders = [o for o in self.working.get(symbol, []) if o["id"] != order_id]
        if order["status"] in (PENDING, TRANSIT) and not order.get("external"):
            orders.append(order)
        if orders:
            self.working[symbol] = orders
        else:
            self.working.pop(symbol, None)
        self.watching = set(self.working)

    def replay(self, event: dict):
        if event["event"] in ("placed", "rejected", "modified", "cancelled", "triggered", "acked", "update", "trade"):
            self._apply(event["event"], event["orderId"], event["data"], at=event["at"], replaying=True)

    def settle(self):
        """After replaying the log: what the desk has already been told about."""
        for order_id, order in self._orders.items():
            traded = sum(t["qty"] for t in self._trades if t["orderId"] == order_id)
            if traded:
                self.notified[order_id] = (traded, order["status"])

    # Order book / trade book reads ---------------------------------------------------------
    def sync_due(self, now: float) -> bool:
        open_orders = any(o["status"] in (PENDING, TRANSIT) for o in self._orders.values())
        gap = SYNC_FAST if (not self.socket_up and open_orders) else SYNC_SLOW
        return now - self.last_sync >= gap

    def fetch(self) -> dict:
        """Network only (safe on a worker thread): the order book, trade book, positions and funds."""
        return {"orders": self._call("orderbook"), "trades": self._call("tradebook"),
                "positions": self._call("positions"), "funds": self._call("funds"), "at": self.clock()}

    def apply_sync(self, data: dict):
        """Bring the records up to date with what FYERS reports (run on the event loop)."""
        errors = []
        orders, trades = data.get("orders") or {}, data.get("trades") or {}
        if orders.get("s") == "ok":
            book = orders.get("orderBook") or []
            for f in book:
                self.apply_order(f)
            tags = {tag_value(f.get("orderTag")) for f in book}
            for order in list(self._orders.values()):
                if (order["status"] == TRANSIT and not order.get("brokerId") and order_tag(order["id"]) not in tags
                        and data.get("at", self.clock()) - (order.get("placedAt") or 0) >= LOST_ORDER_SECONDS):
                    self._apply("update", order["id"], {"status": REJECTED, "message": "Not in FYERS' order book: the order did not reach FYERS"})
        else:
            errors.append(fyers_error(orders, "Order book"))
        if trades.get("s") == "ok":
            for f in sorted(trades.get("tradeBook") or [], key=lambda t: parse_time(t.get("orderDateTime"), 0)):
                self.apply_trade(f)
        else:
            errors.append(fyers_error(trades, "Trade book"))
        positions = data.get("positions") or {}
        if positions.get("s") == "ok":
            self.positions_seen = list(positions.get("netPositions") or [])
        else:
            errors.append(fyers_error(positions, "Positions"))
        funds = data.get("funds") or {}
        if funds.get("s") == "ok":
            rows = {str(row.get("title") or "").strip().lower(): _float(row.get("equityAmount")) for row in funds.get("fund_limit") or []}
            self.funds_seen = {"total": rows.get("total balance"), "used": rows.get("utilized amount"),
                               "available": rows.get("available balance")}
        else:
            errors.append(fyers_error(funds, "Funds"))
        self.sync_error = "; ".join(errors)
        self.last_sync = data.get("at", self.clock())

    def sync(self):
        self.apply_sync(self.fetch())


def reconcile(book: dict, broker: FyersBroker, specs) -> list[dict]:
    """The start-up check: where FYERS and the terminal's records differ, and what is unprotected.

    Each issue is ``{"kind", "text", ...}``: ``read`` (FYERS could not be read), ``position`` (net
    quantities differ), ``outside`` (an open order placed outside the terminal) and ``unprotected``
    (an open position with no working stop-loss)."""
    issues = []
    if broker.sync_error:
        issues.append({"kind": "read", "text": f"Could not read everything from FYERS: {broker.sync_error}"})
    label = lambda symbol: (specs(symbol) or {}).get("label") or symbol
    ours = {key: p["netQty"] for key, p in book.items() if p["netQty"]}
    if broker.positions_seen is not None:
        theirs = {(p.get("symbol"), p.get("productType")): _int(p.get("netQty")) for p in broker.positions_seen if _int(p.get("netQty"))}
        for key in sorted(set(ours) | set(theirs)):
            if ours.get(key, 0) != theirs.get(key, 0):
                issues.append({"kind": "position", "symbol": key[0], "productType": key[1], "fyers": theirs.get(key, 0),
                               "terminal": ours.get(key, 0),
                               "text": f"{label(key[0])} {key[1]}: FYERS shows {theirs.get(key, 0):+d}, the terminal's records {ours.get(key, 0):+d}"})
        held = theirs
    else:
        held = ours
    for order in broker.orders():
        if order.get("external") and order["status"] == PENDING:
            issues.append({"kind": "outside", "id": order["id"],
                           "text": f"Open order {order.get('brokerId')} for {label(order['symbol'])} was placed outside the terminal: shown, not managed"})
    stops = {(o["symbol"], o["productType"]) for o in broker.orders() if o["status"] in (PENDING, TRANSIT)
             and o.get("type") == STOP_LIMIT and (o.get("role") == "stop" or o.get("external"))}
    for key, qty in sorted(held.items()):
        if qty and key not in stops:
            issues.append({"kind": "unprotected", "symbol": key[0], "productType": key[1],
                           "text": f"{label(key[0])} {key[1]} ({qty:+d}) has no working stop-loss"})
    return issues


def public_ip_status(ip: str | None, expected: str, error: str = "", at: float | None = None) -> dict:
    """Whether this machine's public IP is the one whitelisted on the FYERS trading app."""
    ip = (ip or "").strip()
    expected = (expected or "").strip()
    ok = bool(ip) and bool(expected) and ip == expected
    if not expected:
        note = "TERMINAL_STATIC_IP is not set: the whitelisted IP is unknown"
    elif not ip:
        note = f"Could not read this server's public IP{f' ({error})' if error else ''}"
    elif ok:
        note = f"Public IP {ip} is the whitelisted IP"
    else:
        note = f"Public IP {ip} is not the whitelisted {expected}: FYERS will reject orders from here"
    return {"ip": ip or None, "expected": expected or None, "ok": ok, "note": note, "at": at or time.time()}
