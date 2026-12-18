"""Order placement: one broker interface, a paper simulator that follows FYERS' rules, risk limits
and an order log that is only ever added to.

Layers
------
* ``Broker`` is the interface every order goes through: place, modify, cancel, orders, trades,
  positions, funds, and an order-update stream (``on_event``). ``NoneBroker`` (Normal mode) refuses
  every action; ``PaperBroker`` simulates FYERS locally. A ``fyers`` broker is Stage 2.
* ``TradingDesk`` sits in front of the broker and is the same in every mode: unique order IDs,
  repeat-request protection, the order-rate cap, risk limits, the kill switch, stop-loss/target
  exit orders, intraday square-off, and the append-only log.

Paper and live keep separate files (``trading-paper.sqlite3`` / ``trading-live.sqlite3`` in
``.local/``), so paper results never appear in live history.

FYERS conventions kept here: side 1 = buy, -1 = sell; order type 1 = limit, 4 = stop-limit (2 market
and 3 stop-market are refused); status 1 cancelled, 2 filled, 4 transit, 5 rejected, 6 pending
(partially filled is 6 with a filled quantity); product types INTRADAY and MARGIN.
"""

from __future__ import annotations

import json
import math
import sqlite3
import threading
import time
from collections import deque
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from market_session import close_minute, ist_day, is_session_time, minute_of_day

IST = ZoneInfo("Asia/Kolkata")
MODES = ("none", "paper", "live")
BUY, SELL = 1, -1
LIMIT, STOP_LIMIT = 1, 4
PRODUCTS = ("INTRADAY", "MARGIN")
STATUS = {1: "cancelled", 2: "filled", 4: "transit", 5: "rejected", 6: "pending"}
CANCELLED, FILLED, TRANSIT, REJECTED, PENDING = 1, 2, 4, 5, 6
ORDER_RATE_PER_SECOND = 4          # hard cap on order actions, well below the exchange's 10/s
SQUARE_OFF_MINUTE = 15 * 60 + 20   # INTRADAY positions are closed from 15:20 IST, as FYERS does
LIVE_SQUARE_OFF_MINUTE = 15 * 60 + 15   # live: exit orders from 15:15, ahead of the broker's own square-off
SQUARE_OFF_CHASE_SECONDS = 20      # a live square-off order not filled by then is moved to the bid / ask
# Live starts with tight limits; raise them on the Risk tab once the first live days have gone as expected.
LIVE_DEFAULTS = {"maxDailyLoss": 3000.0, "maxLotsPerOrder": 1, "maxOpenPositions": 2}
STOP_LIMIT_BUFFER = 0.03           # an exit stop's limit sits 3% beyond its trigger
STUCK_STOP_SECONDS = 3             # a triggered stop-loss still unfilled after this long is flagged on the page
FILL_MODELS = ("realistic", "touch")
SHORT_MARGIN_RATE = 0.12           # approximate SPAN + exposure for short options and futures
DEFAULT_SETTINGS = {"capital": 500000.0, "maxDailyLoss": 10000.0, "maxLotsPerOrder": 10,
                    "maxOpenPositions": 5, "slippageTicks": 0, "confirm": True,
                    "fillModel": "realistic"}
SETTING_LIMITS = {"capital": (10000, 1e9), "maxDailyLoss": (0, 1e8), "maxLotsPerOrder": (1, 500),
                  "maxOpenPositions": (1, 100), "slippageTicks": (0, 50)}


class OrderRejected(Exception):
    """An order refused before it reaches the broker, or by the (simulated) exchange."""


class TradingDisabled(OrderRejected):
    """Normal mode: there is nowhere to send orders."""


# Contract details -------------------------------------------------------------------------------
def contract_specs(master: dict) -> dict:
    """NIFTY options and futures from the FYERS symbol master: lot size, tick, freeze quantity, bands."""
    specs = {}
    for symbol, item in master.items():
        if item.get("underSym") != "NIFTY" or not symbol.startswith("NSE:NIFTY"):
            continue
        try:
            lot = int(item.get("minLotSize") or 0)
            tick = float(item.get("tickSize") or 0)
        except (TypeError, ValueError):
            continue
        if lot <= 0 or tick <= 0:
            continue
        number = lambda key: _float(item.get(key))
        specs[symbol] = {"lot": lot, "tick": tick, "freeze": int(number("qtyFreeze") or 0),
                         "upper": number("upperPrice"), "lower": number("lowerPrice"),
                         "expiry": int(number("expiryDate") or 0),
                         "label": item.get("symbolDetails") or item.get("symDetails") or symbol}
    return specs


def _float(value):
    try:
        value = float(value)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


def max_order_quantity(spec: dict) -> int | None:
    """Largest quantity one order may carry: whole lots strictly below the exchange freeze quantity.

    NSE rejects an order at or above the freeze quantity; FYERS' master gives that quantity. Keeping
    strictly below it is conservative by at most one lot if FYERS' figure is already the maximum.
    """
    freeze, lot = spec.get("freeze") or 0, spec["lot"]
    return (freeze - 1) // lot * lot if freeze > lot else None


def on_tick(price: float, tick: float) -> bool:
    return abs(round(price / tick) * tick - price) < 1e-6


def round_tick(price: float, tick: float) -> float:
    return round(round(price / tick) * tick, 2)


# Append-only log --------------------------------------------------------------------------------
class TradeLog:
    """SQLite order log. Rows can only be added: triggers refuse UPDATE and DELETE."""

    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = path
        self.lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("PRAGMA synchronous=NORMAL")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS order_log (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, at REAL NOT NULL, event TEXT NOT NULL,
                order_id TEXT, data TEXT NOT NULL);
            CREATE TRIGGER IF NOT EXISTS order_log_no_update BEFORE UPDATE ON order_log
                BEGIN SELECT RAISE(ABORT, 'the order log is append-only'); END;
            CREATE TRIGGER IF NOT EXISTS order_log_no_delete BEFORE DELETE ON order_log
                BEGIN SELECT RAISE(ABORT, 'the order log is append-only'); END;
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """)

    def append(self, event: str, order_id: str | None, data: dict, at: float) -> int:
        with self.lock:
            cursor = self.db.execute("INSERT INTO order_log(at, event, order_id, data) VALUES (?,?,?,?)",
                                     (at, event, order_id, json.dumps(data, separators=(",", ":"))))
            return cursor.lastrowid

    def events(self) -> list[dict]:
        with self.lock:
            rows = self.db.execute("SELECT seq, at, event, order_id, data FROM order_log ORDER BY seq").fetchall()
        return [{"seq": seq, "at": at, "event": event, "orderId": order_id, "data": json.loads(data)}
                for seq, at, event, order_id, data in rows]

    def setting(self, key: str, default=None):
        with self.lock:
            row = self.db.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else default

    def put_setting(self, key: str, value):
        with self.lock:
            self.db.execute("INSERT INTO settings(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                            (key, json.dumps(value)))

    def close(self):
        with self.lock:
            self.db.close()


# Positions --------------------------------------------------------------------------------------
# Charges on each executed trade, NSE F&O through FYERS (2026 rates; approximate: the broker's contract
# note is the record). Brokerage is per executed order: ₹20 or 0.03% of its value, whichever is lower.
# STT is on the sell side, stamp duty on the buy side; GST is 18% of brokerage, exchange and SEBI fees.
CHARGE_RATES = {
    # Brokerage per executed order: options a flat ₹20; futures ₹20 or 0.03% of the value, whichever is lower.
    "brokerage": 20.0, "sebi": 0.000001, "gst": 0.18,
    # Exchange includes NSE's IPFT charge (options ₹0.50 a lakh = 0.0005%; futures ₹0.10 a lakh = 0.0001%).
    "option": {"stt": 0.0015, "exchange": 0.0003503 + 0.000005, "stamp": 0.00003},
    "future": {"stt": 0.0005, "exchange": 0.0000173 + 0.000001, "stamp": 0.00002, "brokerageRate": 0.0003},
}
CHARGE_PARTS = ("brokerage", "stt", "exchange", "sebi", "stamp", "gst")


def trade_charges(trades: list[dict], rates: dict = CHARGE_RATES) -> list[dict]:
    """Charges for each trade, in order: {brokerage, stt, exchange, sebi, stamp, gst, total}. An order's
    brokerage (on its whole filled value) is shared across its fills by value."""
    order_of = lambda index, trade: trade.get("orderId") or f"#{index}"
    order_value: dict[str, float] = {}
    for index, trade in enumerate(trades):
        key = order_of(index, trade)
        order_value[key] = order_value.get(key, 0.0) + trade["qty"] * trade["price"]
    out = []
    for index, trade in enumerate(trades):
        value = trade["qty"] * trade["price"]
        kind = rates["option"] if str(trade["symbol"]).endswith(("CE", "PE")) else rates["future"]
        whole = order_value[order_of(index, trade)]
        rate = kind.get("brokerageRate")
        per_order = rates["brokerage"] if rate is None else min(rates["brokerage"], whole * rate)
        brokerage = per_order * (value / whole if whole else 0)
        part = {"brokerage": brokerage, "stt": value * kind["stt"] if trade["side"] == SELL else 0.0,
                "exchange": value * kind["exchange"], "sebi": value * rates["sebi"],
                "stamp": value * kind["stamp"] if trade["side"] == BUY else 0.0}
        part["gst"] = (part["brokerage"] + part["exchange"] + part["sebi"]) * rates["gst"]
        part["total"] = sum(part.values())
        out.append({key: round(value, 4) for key, value in part.items()})
    return out


def build_positions(trades: list[dict], now: float, charges: list[dict] | None = None) -> dict[tuple[str, str], dict]:
    """Average-cost positions per (symbol, product) from fills in time order.

    A fill that reduces the position realises (price - average) x quantity; one that crosses
    through zero opens the remainder at its own price. `charges` (from trade_charges) is worked
    out here when not given.
    """
    today = ist_day(now)
    book: dict[tuple[str, str], dict] = {}
    charges = trade_charges(trades) if charges is None else charges
    for trade, charge in zip(trades, charges):
        key = (trade["symbol"], trade["productType"])
        p = book.setdefault(key, {"symbol": trade["symbol"], "productType": trade["productType"], "netQty": 0,
                                  "avgPrice": 0.0, "realized": 0.0, "realizedToday": 0.0, "buyQty": 0,
                                  "sellQty": 0, "buyValue": 0.0, "sellValue": 0.0, "charges": 0.0,
                                  "chargesToday": 0.0})
        qty, price, side = trade["qty"], trade["price"], trade["side"]
        cost = charge["total"]
        p["charges"] += cost
        if ist_day(trade["at"]) == today:
            p["chargesToday"] += cost
            if side == BUY:
                p["buyQty"] += qty; p["buyValue"] += qty * price
            else:
                p["sellQty"] += qty; p["sellValue"] += qty * price
        signed = qty * side
        net = p["netQty"]
        if net == 0 or (net > 0) == (signed > 0):
            total = abs(net) + qty
            p["avgPrice"] = (abs(net) * p["avgPrice"] + qty * price) / total
            p["netQty"] = net + signed
            continue
        closing = min(qty, abs(net))
        gain = (price - p["avgPrice"]) * closing * (1 if net > 0 else -1)
        p["realized"] += gain
        if ist_day(trade["at"]) == today:
            p["realizedToday"] += gain
        p["netQty"] = net + signed
        if p["netQty"] == 0:
            p["avgPrice"] = 0.0
        elif (p["netQty"] > 0) != (net > 0):
            p["avgPrice"] = price          # crossed through zero: the rest is a new position
    for p in book.values():
        p["realized"] = round(p["realized"], 2)
        p["realizedToday"] = round(p["realizedToday"], 2)
        p["charges"] = round(p["charges"], 2)
        p["chargesToday"] = round(p["chargesToday"], 2)
        p["avgPrice"] = round(p["avgPrice"], 4)
    return book


def daily_pnl(trades: list[dict], charges: list[dict] | None = None) -> list[dict]:
    """Realised profit per IST day (average-cost), with the day's charges and the net, oldest first."""
    days: dict[int, dict] = {}
    book: dict[tuple[str, str], list] = {}
    charges = trade_charges(trades) if charges is None else charges
    for trade, charge in zip(trades, charges):
        key = (trade["symbol"], trade["productType"])
        net, avg = book.get(key, (0, 0.0))
        qty, price, side = trade["qty"], trade["price"], trade["side"]
        day = days.setdefault(ist_day(trade["at"]), {"realized": 0.0, "trades": 0, "turnover": 0.0, "charges": 0.0})
        day["trades"] += 1
        day["charges"] += charge["total"]
        day["turnover"] += qty * price
        signed = qty * side
        if net == 0 or (net > 0) == (signed > 0):
            avg = (abs(net) * avg + qty * price) / (abs(net) + qty)
            net += signed
        else:
            closing = min(qty, abs(net))
            day["realized"] += (price - avg) * closing * (1 if net > 0 else -1)
            crossed = abs(signed) > abs(net)
            net += signed
            avg = price if crossed else (0.0 if net == 0 else avg)
        book[key] = (net, avg)
    out = []
    for number in sorted(days):
        date = datetime.fromtimestamp(number * 86400, IST).date().isoformat()
        day = days[number]
        out.append({"date": date, "realized": round(day["realized"], 2), "trades": day["trades"],
                    "turnover": round(day["turnover"], 2), "charges": round(day["charges"], 2),
                    "net": round(day["realized"] - day["charges"], 2)})
    return out


def round_trips(trades: list[dict], charges: list[dict] | None = None) -> list[dict]:
    """Each position from flat back to flat, with its gross and net profit (average-cost) and charges.

    A trade that flips a position closes one round trip and opens the next; its charges are split by
    quantity. The setup is the tag of the order that opened the position; still-open positions are left out.
    """
    charges = trade_charges(trades) if charges is None else charges
    open_: dict[tuple[str, str], dict] = {}
    done = []
    for trade, charge in sorted(zip(trades, charges), key=lambda pair: pair[0]["at"]):
        key = (trade["symbol"], trade["productType"])
        qty, price, signed = trade["qty"], trade["price"], trade["qty"] * trade["side"]
        trip = open_.get(key)
        cost = charge["total"]
        if trip is None or (trip["net"] > 0) == (signed > 0):
            if trip is None:
                trip = open_[key] = {"symbol": trade["symbol"], "label": trade.get("label") or trade["symbol"],
                                     "productType": trade["productType"], "side": "LONG" if signed > 0 else "SHORT",
                                     "opened": trade["at"], "tag": trade.get("tag") or None, "net": 0, "avg": 0.0,
                                     "gross": 0.0, "charges": 0.0, "qty": 0}
            trip["avg"] = (abs(trip["net"]) * trip["avg"] + qty * price) / (abs(trip["net"]) + qty)
            trip["net"] += signed
            trip["qty"] = max(trip["qty"], abs(trip["net"]))
            trip["charges"] += cost
            continue
        closing = min(qty, abs(trip["net"]))
        trip["gross"] += (price - trip["avg"]) * closing * (1 if trip["net"] > 0 else -1)
        trip["charges"] += cost * closing / qty
        trip["net"] += closing * (1 if signed > 0 else -1)
        if trip["net"] == 0:
            open_.pop(key)
            done.append({"symbol": trip["symbol"], "label": trip["label"], "productType": trip["productType"],
                         "side": trip["side"], "qty": trip["qty"], "tag": trip["tag"], "opened": trip["opened"],
                         "closed": trade["at"], "gross": round(trip["gross"], 2), "charges": round(trip["charges"], 2),
                         "net": round(trip["gross"] - trip["charges"], 2)})
            rest = qty - closing
            if rest:
                open_[key] = {"symbol": trip["symbol"], "label": trip["label"], "productType": trip["productType"],
                              "side": "LONG" if signed > 0 else "SHORT", "opened": trade["at"],
                              "tag": trade.get("tag") or None, "net": rest * (1 if signed > 0 else -1),
                              "avg": price, "gross": 0.0, "charges": cost * rest / qty, "qty": rest}
    return done


def _summary(trips: list[dict]) -> dict:
    wins = [t["net"] for t in trips if t["net"] > 0]
    losses = [t["net"] for t in trips if t["net"] <= 0]
    total = sum(t["net"] for t in trips)
    return {"trips": len(trips), "wins": len(wins), "losses": len(losses),
            "winRate": round(len(wins) / len(trips), 4) if trips else None,
            "avgWin": round(sum(wins) / len(wins), 2) if wins else None,
            "avgLoss": round(sum(losses) / len(losses), 2) if losses else None,
            "expectancy": round(total / len(trips), 2) if trips else None, "net": round(total, 2)}


def trip_stats(trips: list[dict]) -> dict:
    """Win rate, average win and loss, expectancy (net per round trip, after charges) and the largest
    drawdown of the running net, overall and by setup and by the hour the trip was opened (IST)."""
    ordered = sorted(trips, key=lambda t: t["closed"])
    peak = running = drawdown = 0.0
    for trip in ordered:
        running += trip["net"]
        peak = max(peak, running)
        drawdown = max(drawdown, peak - running)
    gains = sum(t["net"] for t in trips if t["net"] > 0)
    pains = -sum(t["net"] for t in trips if t["net"] < 0)
    groups = lambda key: {name: _summary([t for t in trips if key(t) == name])
                          for name in sorted({key(t) for t in trips}, key=str)}
    hour = lambda t: datetime.fromtimestamp(t["opened"], IST).strftime("%H:00")
    return {**_summary(trips), "maxDrawdown": round(drawdown, 2),
            "profitFactor": round(gains / pains, 2) if pains else None,
            "best": max((t["net"] for t in trips), default=None), "worst": min((t["net"] for t in trips), default=None),
            "sessions": len({ist_day(t["closed"]) for t in trips}),
            "bySetup": groups(lambda t: t["tag"] or "manual"), "byHour": groups(hour)}


def check_trigger(order: dict, ltp: float | None):
    """FYERS' rule for a stop-limit entry: a buy triggers above the last price, a sell below it."""
    if order.get("type") != STOP_LIMIT or not ltp:
        return
    stop = order.get("stopPrice")
    if order["side"] == BUY and stop <= ltp:
        raise OrderRejected(f"A buy trigger must be above the last price (₹{ltp:g}); for a lower price use a limit order")
    if order["side"] == SELL and stop >= ltp:
        raise OrderRejected(f"A sell trigger must be below the last price (₹{ltp:g}); for a higher price use a limit order")


# Brokers ----------------------------------------------------------------------------------------
class Broker:
    """The interface every order action goes through."""

    mode = "none"
    watching: set[str] = frozenset()

    def place(self, order: dict) -> dict: raise NotImplementedError
    def modify(self, order_id: str, changes: dict) -> dict: raise NotImplementedError
    def cancel(self, order_id: str, reason: str = "Cancelled by user") -> dict: raise NotImplementedError
    def orders(self) -> list[dict]: return []
    def trades(self) -> list[dict]: return []
    def on_quote(self, symbol: str, quote: dict): return None
    def replay(self, event: dict): return None


class NoneBroker(Broker):
    """Normal mode: no trading. Every order action is refused."""

    def place(self, order):
        raise TradingDisabled("Trading is off (Normal mode)")

    def modify(self, order_id, changes):
        raise TradingDisabled("Trading is off (Normal mode)")

    def cancel(self, order_id, reason="Cancelled by user"):
        raise TradingDisabled("Trading is off (Normal mode)")


class PaperBroker(Broker):
    """A local simulator that applies the exchange's rules and fills limit orders from live ticks.

    Fills (fill model "realistic", the default): a buy fills when the ask reaches its limit, at the ask,
    for at most the quantity quoted at the ask (whole lots; the rest waits for later ticks, so thin
    strikes fill partly); without an ask it fills only when the last trade is a full tick through
    the limit, since a touch alone leaves a resting order in the queue. Sells mirror this with the
    bid. Fill model "touch" (the older, optimistic one) fills everything as soon as the last trade
    reaches the limit. An optional slippage of N ticks makes the price worse, never past the limit.
    Queue position and price impact are not modelled beyond this.
    State is rebuilt at start-up from the order log; every change is written there first.
    """

    mode = "paper"

    def __init__(self, record, specs, clock=time.time, slippage=lambda: 0, fill_model=lambda: "touch"):
        self.record = record            # record(event, order_id, data) -> appends to the log
        self.specs = specs              # specs(symbol) -> contract details or None
        self.clock = clock
        self.slippage = slippage
        self.fill_model = fill_model
        self._orders: dict[str, dict] = {}
        self._trades: list[dict] = []
        self.working: dict[str, list[dict]] = {}   # symbol -> open orders (the tick path reads only this)
        self.watching: set[str] = set()
        self.listeners = []

    # Exchange rules -------------------------------------------------------------------------
    def check(self, order: dict):
        spec = self.specs(order["symbol"])
        if not spec:
            raise OrderRejected(f"No FYERS contract details for {order['symbol']} (symbol master not loaded)")
        if order["type"] not in (LIMIT, STOP_LIMIT):
            raise OrderRejected("Only limit orders are allowed; market orders are not allowed for retail algos")
        if not is_session_time(self.clock()):
            raise OrderRejected("Market closed: orders are accepted 09:15–15:45 IST on trading days")
        if spec.get("expiry") and spec["expiry"] < self.clock():
            raise OrderRejected("Contract has expired")
        lot, tick = spec["lot"], spec["tick"]
        if order["qty"] <= 0 or order["qty"] % lot:
            raise OrderRejected(f"Quantity must be whole lots of {lot}")
        top = max_order_quantity(spec)
        if top is not None and order["qty"] > top:
            raise OrderRejected(f"Quantity {order['qty']} is above the maximum per order ({top}, {top // lot} lots)")
        for name in ("limitPrice", "stopPrice"):
            price = order.get(name)
            if name == "stopPrice" and order["type"] != STOP_LIMIT:
                continue
            if price is None or price <= 0:
                raise OrderRejected(f"{'Limit' if name == 'limitPrice' else 'Trigger'} price is required")
            if not on_tick(price, tick):
                raise OrderRejected(f"Price must be in steps of ₹{tick:g}")
            lower, upper = spec.get("lower"), spec.get("upper")
            if lower is not None and upper is not None and not lower <= price <= upper:
                raise OrderRejected(f"Price ₹{price:g} is outside the day's band ₹{lower:g}–₹{upper:g}")
        if order["type"] == STOP_LIMIT:
            if order["side"] == BUY and order["stopPrice"] > order["limitPrice"]:
                raise OrderRejected("A buy stop-limit needs its limit at or above the trigger")
            if order["side"] == SELL and order["stopPrice"] < order["limitPrice"]:
                raise OrderRejected("A sell stop-limit needs its limit at or below the trigger")

    # Actions --------------------------------------------------------------------------------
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
        placed = {**order, "status": PENDING, "message": "", "filledQty": 0, "tradedPrice": None,
                  "triggered": order["type"] == LIMIT, "updatedAt": self.clock()}
        self._apply("placed", placed["id"], {"order": placed})
        if quote:
            self.on_quote(order["symbol"], quote)
        return self._orders[placed["id"]]

    def modify(self, order_id: str, changes: dict) -> dict:
        order = self._orders.get(order_id)
        if not order:
            raise OrderRejected("Order not found")
        if order["status"] != PENDING:
            raise OrderRejected(f"Order is {STATUS[order['status']]}; only pending orders can be modified")
        trial = {**order, **{k: v for k, v in changes.items() if v is not None}}
        trial["qty"] = int(trial["qty"])
        if trial["qty"] <= order["filledQty"]:
            raise OrderRejected("Quantity must stay above what has filled")
        self.check(trial)
        self._apply("modified", order_id, {"limitPrice": trial["limitPrice"], "qty": trial["qty"],
                                           "stopPrice": trial.get("stopPrice")})
        return self._orders[order_id]

    def cancel(self, order_id: str, reason: str = "Cancelled by user") -> dict:
        order = self._orders.get(order_id)
        if not order:
            raise OrderRejected("Order not found")
        if order["status"] != PENDING:
            raise OrderRejected(f"Order is {STATUS[order['status']]}; only pending orders can be cancelled")
        self._apply("cancelled", order_id, {"message": reason})
        return self._orders[order_id]

    def fill_now(self, order: dict, price: float, reason: str) -> dict:
        """An immediate fill at a known price (intraday square-off); recorded like any order."""
        placed = {**order, "status": PENDING, "message": reason, "filledQty": 0, "tradedPrice": None,
                  "triggered": True, "updatedAt": self.clock()}
        self._apply("placed", placed["id"], {"order": placed})
        self._fill(self._orders[placed["id"]], price)
        return self._orders[placed["id"]]

    def orders(self) -> list[dict]:
        return list(self._orders.values())

    def trades(self) -> list[dict]:
        return list(self._trades)

    # Ticks ----------------------------------------------------------------------------------
    def on_quote(self, symbol: str, quote: dict):
        """Called for each tick of a symbol with open orders: a few comparisons, no I/O unless it fills."""
        orders = self.working.get(symbol)
        if not orders:
            return
        ltp, bid, ask = _float(quote.get("ltp")), _float(quote.get("bid")), _float(quote.get("ask"))
        if not ltp or ltp <= 0:
            return
        realistic = self.fill_model() == "realistic"
        for order in list(orders):
            side, limit = order["side"], order["limitPrice"]
            if not order["triggered"]:
                stop = order["stopPrice"]
                if (side == BUY and ltp >= stop) or (side == SELL and ltp <= stop):
                    self._apply("triggered", order["id"], {"ltp": ltp})
                else:
                    continue
            spec = self.specs(order["symbol"]) or {"tick": 0.05, "lot": 1}
            quoted, size = (ask, quote.get("askSize")) if side == BUY else (bid, quote.get("bidSize"))
            through = spec["tick"] if realistic else 0       # how far the last trade must pass the limit
            if quoted and quoted > 0 and (quoted <= limit if side == BUY else quoted >= limit):
                price = quoted
            elif (ltp <= limit - through) if side == BUY else (ltp >= limit + through):
                price, size = limit, None
            else:
                continue
            qty = order["qty"] - order["filledQty"]
            size = _float(size)
            if realistic and size is not None:
                lot = spec.get("lot") or 1
                qty = min(qty, int(size // lot) * lot)
                if qty <= 0:
                    continue
            self._fill(order, price, qty)

    def _fill(self, order: dict, price: float, qty: int | None = None):
        spec = self.specs(order["symbol"]) or {"tick": 0.05}
        tick = spec["tick"]
        slip = (self.slippage() or 0) * tick
        if slip:
            price = min(order["limitPrice"], price + slip) if order["side"] == BUY else max(order["limitPrice"], price - slip)
        price = round_tick(price, tick)
        qty = order["qty"] - order["filledQty"] if qty is None else qty
        trade_id = f"{order['id']}-T{len([t for t in self._trades if t['orderId'] == order['id']]) + 1}"
        self._apply("fill", order["id"], {"tradeId": trade_id, "qty": qty, "price": price})

    # State ----------------------------------------------------------------------------------
    def _apply(self, event: str, order_id: str, data: dict, at: float | None = None, replaying: bool = False):
        at = self.clock() if at is None else at
        if not replaying:
            self.record(event, order_id, data)
        if event in ("placed", "rejected"):
            order = dict(data["order"])
            order.pop("quote", None)
            self._orders[order_id] = order
        else:
            order = self._orders.get(order_id)
            if order is None:
                return
            if event == "modified":
                order.update({k: v for k, v in data.items() if v is not None})
            elif event == "cancelled":
                order["status"] = CANCELLED
                order["message"] = data.get("message", "")
            elif event == "triggered":
                order["triggered"] = True
                order["triggeredAt"] = at
            elif event == "fill":
                qty, price = data["qty"], data["price"]
                done = order["filledQty"]
                order["tradedPrice"] = round(((order["tradedPrice"] or 0) * done + price * qty) / (done + qty), 4)
                order["filledQty"] = done + qty
                if order["filledQty"] >= order["qty"]:
                    order["status"] = FILLED
                self._trades.append({"tradeId": data["tradeId"], "orderId": order_id, "symbol": order["symbol"],
                                     "side": order["side"], "productType": order["productType"], "qty": qty,
                                     "price": price, "at": at, "label": order.get("label"),
                                     "tag": order.get("tag")})
            order["updatedAt"] = at
        self._index(order_id)
        if not replaying:
            for listener in self.listeners:
                listener(event, self._orders.get(order_id), data)

    def _index(self, order_id: str):
        order = self._orders.get(order_id)
        if order is None:
            return
        symbol = order["symbol"]
        orders = [o for o in self.working.get(symbol, []) if o["id"] != order_id]
        if order["status"] == PENDING:
            orders.append(order)
        if orders:
            self.working[symbol] = orders
        else:
            self.working.pop(symbol, None)
        self.watching = set(self.working)

    def replay(self, event: dict):
        if event["event"] in ("placed", "rejected", "modified", "cancelled", "triggered", "fill"):
            self._apply(event["event"], event["orderId"], event["data"], at=event["at"], replaying=True)


# The desk ---------------------------------------------------------------------------------------
class TradingDesk:
    """Mode, risk limits and the order log, in front of whichever broker the mode uses."""

    def __init__(self, local: Path, specs=None, quotes=None, spot=None, clock=time.time,
                 monotonic=time.monotonic, configured: str | None = None):
        self.local = local
        self.clock = clock
        self.monotonic = monotonic
        self.specs = specs or (lambda symbol: None)
        self.quotes = quotes or (lambda symbol: None)
        self.spot = spot or (lambda: None)
        self.configured = configured or ""          # "live" only from the server config (Stage 2)
        self.live_square_off = LIVE_SQUARE_OFF_MINUTE
        # Before Live mode starts (no FYERS login yet): what the page shows about it.
        self.live_status = {"login": False, "ip": None, "message": ""} if self.configured == "live" else None
        self.listeners = []
        self.recent_actions: deque = deque()
        self.deferred: list[dict] = []
        self.square_off_day = None
        self.log: TradeLog | None = None
        self.mode = "none"
        self._reset()
        self.meta_path = local / "trading-mode.json"
        saved = None
        try:
            saved = json.loads(self.meta_path.read_text(encoding="utf-8")).get("mode")
        except (OSError, ValueError, AttributeError):
            pass
        if self.configured == "live":
            saved = "none"          # a live server never runs paper; Live starts after the FYERS login
        self.set_mode(saved if saved in ("none", "paper") else "none", persist=False)

    # Mode -----------------------------------------------------------------------------------
    def set_mode(self, mode: str, persist: bool = True):
        if mode == "live":
            raise OrderRejected("Live mode is set only in the server's configuration, never from the page")
        if mode not in ("none", "paper"):
            raise OrderRejected("Unknown trading mode")
        if self.configured == "live" and mode != "none":
            raise OrderRejected("This server is configured for Live trading; Paper mode runs on another machine")
        if self.mode == "live":
            raise OrderRejected("Live mode stays on until the server is restarted without TERMINAL_TRADING_MODE=live")
        if mode == self.mode and (mode == "none" or self.log is not None):
            return
        if self.mode == "paper" and mode == "none" and any(o["status"] == PENDING for o in self.broker.orders()):
            raise OrderRejected("Cancel the open paper orders before switching to Normal mode")
        if self.log is not None:
            self.log.close()
            self.log = None
        self.mode = mode
        self._reset()
        if mode == "paper":
            self.log = TradeLog(self.local / "trading-paper.sqlite3")
            self.settings.update(self.log.setting("risk", {}) or {})
            self.kill = bool(self.log.setting("kill", False))
            broker = PaperBroker(self._record, self.specs, clock=self.clock,
                                 slippage=lambda: self.settings.get("slippageTicks", 0),
                                 fill_model=lambda: self.settings.get("fillModel", "realistic"))
            for event in self.log.events():
                broker.replay(event)
                self._replay(event)
            broker.listeners.append(self._broker_event)
            self.broker = broker
        if persist:
            self.local.mkdir(parents=True, exist_ok=True)
            self.meta_path.write_text(json.dumps({"mode": mode}), encoding="utf-8")
        self._changed("mode")

    def _reset(self):
        self.broker: Broker = NoneBroker()
        self.clients: dict[str, str] = {}
        self.rejects: list[dict] = []
        self.plans: dict[str, dict] = {}
        self._ledger_cache: tuple | None = None
        self._stuck: tuple = ()
        self.live: dict | None = None
        self.deferred = []
        self.kill = False
        self.loss_lock_day = None
        self.counter = 0
        self.settings = dict(DEFAULT_SETTINGS)

    def _record(self, event: str, order_id: str | None, data: dict):
        if self.log is not None:
            self.log.append(event, order_id, data, self.clock())

    def _replay(self, event: dict):
        name, data = event["event"], event["data"]
        if name in ("placed", "rejected", "reject"):
            order = data["order"]
            if order.get("clientId"):
                self.clients[order["clientId"]] = order["id"]
            self.counter = max(self.counter, _order_number(order["id"]))
            if name == "reject":
                self.rejects.append(order)
        elif name == "plan":
            self.plans[event["orderId"]] = data
        elif name == "plan-done":
            self.plans.pop(event["orderId"], None)

    # Listeners ------------------------------------------------------------------------------
    def _changed(self, reason: str):
        for listener in self.listeners:
            listener(reason)

    def _broker_event(self, event: str, order: dict | None, data: dict):
        if event == "fill" and order is not None:
            self._after_fill(order)
        self._changed(event)

    # Ticks ----------------------------------------------------------------------------------
    @property
    def watching(self) -> set[str]:
        return self.broker.watching

    def on_quote(self, symbol: str, quote: dict):
        self.broker.on_quote(symbol, quote)

    def symbols(self) -> set[str]:
        """Contracts the market socket must stream: open orders and open positions."""
        if self.mode == "none":
            return set()
        held = {key[0] for key, p in self._ledger()["book"].items() if p["netQty"]}
        return set(self.broker.watching) | held

    # Orders ---------------------------------------------------------------------------------
    def _rate_ok(self) -> bool:
        now = self.monotonic()
        while self.recent_actions and self.recent_actions[0] <= now - 1:
            self.recent_actions.popleft()
        if len(self.recent_actions) >= ORDER_RATE_PER_SECOND:
            return False
        self.recent_actions.append(now)
        return True

    def _new_id(self) -> str:
        self.counter += 1
        stamp = datetime.fromtimestamp(self.clock(), IST).strftime("%y%m%d")
        return f"{'PP' if self.mode == 'paper' else 'LV'}{stamp}-{self.counter:05d}"

    def place(self, request: dict) -> dict:
        """Validate, risk-check and send one order. A repeated clientId returns the first result."""
        if self.mode == "none":
            raise TradingDisabled("Trading is off (Normal mode)")
        if self.mode == "live" and not ((self.live_status or {}).get("ip") or {}).get("ok"):
            raise OrderRejected(((self.live_status or {}).get("ip") or {}).get("note") or "This server's public IP has not been checked yet")
        client = str(request.get("clientId") or "").strip()[:64]
        if not client:
            raise OrderRejected("clientId is required (it stops a double-click sending an order twice)")
        if client in self.clients:
            existing = self.find(self.clients[client])
            return {**(existing or {}), "duplicate": True}
        order = self._clean(request)
        order["id"] = self._new_id()
        order["clientId"] = client
        self.clients[client] = order["id"]
        try:
            if not self._rate_ok():
                raise OrderRejected(f"Order rate limit: at most {ORDER_RATE_PER_SECOND} order actions a second")
            self._risk(order)
        except OrderRejected as exc:
            self._reject(order, str(exc))
            raise
        plan = request.get("exits")
        sent = self.broker.place({**order, "quote": self.quotes(order["symbol"])})
        if plan and sent["status"] != REJECTED:
            self.plans[order["id"]] = plan
            self._record("plan", order["id"], plan)
            if sent["status"] == FILLED:
                self._after_fill(sent)
        self._changed("place")
        return sent

    def _reject(self, order: dict, reason: str):
        rejected = {**order, "status": REJECTED, "message": reason, "filledQty": 0, "tradedPrice": None,
                    "updatedAt": self.clock(), "source": "desk"}
        self.rejects.append(rejected)
        self._record("reject", order["id"], {"order": rejected})
        self._changed("reject")

    def _clean(self, request: dict) -> dict:
        symbol = str(request.get("symbol") or "")
        if not symbol.startswith("NSE:NIFTY"):
            raise OrderRejected("Only NIFTY options and futures can be traded here")
        side = request.get("side")
        side = BUY if side in (1, "1", "BUY", "buy") else SELL if side in (-1, "-1", "SELL", "sell") else None
        if side is None:
            raise OrderRejected("Side must be BUY or SELL")
        kind = request.get("type", LIMIT)
        kind = {"LIMIT": LIMIT, "SL": STOP_LIMIT, "STOP_LIMIT": STOP_LIMIT, "MARKET": 2, "SL-M": 3}.get(kind, kind)
        try:
            kind = int(kind)
            qty = int(request.get("qty"))
        except (TypeError, ValueError) as exc:
            raise OrderRejected("Quantity must be a whole number") from exc
        if kind in (2, 3):
            raise OrderRejected("Market orders are not allowed for retail algos; use a limit price")
        product = request.get("productType") or "INTRADAY"
        if product not in PRODUCTS:
            raise OrderRejected("Product type must be INTRADAY or MARGIN")
        limit, stop = _float(request.get("limitPrice")), _float(request.get("stopPrice"))
        spec = self.specs(symbol) or {}
        exits = request.get("exits")
        if exits is not None:
            exits = self._clean_exits(exits, side, limit, spec.get("tick", 0.05))
            request["exits"] = exits
        return {"symbol": symbol, "side": side, "type": kind, "qty": qty, "limitPrice": limit,
                "stopPrice": stop if kind == STOP_LIMIT else None, "productType": product,
                "label": spec.get("label") or symbol, "lot": spec.get("lot"), "placedAt": self.clock(),
                "tag": str(request.get("tag") or "")[:40] or None,
                "parent": request.get("parent"), "role": request.get("role")}

    @staticmethod
    def _clean_exits(exits, side, limit, tick):
        if not isinstance(exits, dict):
            raise OrderRejected("Exit plan must have stopLoss and/or target")
        stop, target = _float(exits.get("stopLoss")), _float(exits.get("target"))
        if stop is None and target is None:
            return None
        for name, price in (("Stop-loss", stop), ("Target", target)):
            if price is not None and (price <= 0 or not on_tick(price, tick)):
                raise OrderRejected(f"{name} must be a positive price in steps of ₹{tick:g}")
        if limit is not None:
            if stop is not None and ((side == BUY and stop >= limit) or (side == SELL and stop <= limit)):
                raise OrderRejected(f"Stop-loss must be {'below' if side == BUY else 'above'} the limit price")
            if target is not None and ((side == BUY and target <= limit) or (side == SELL and target >= limit)):
                raise OrderRejected(f"Target must be {'above' if side == BUY else 'below'} the limit price")
        return {"stopLoss": stop, "target": target}

    def find(self, order_id: str) -> dict | None:
        for order in self.broker.orders():
            if order["id"] == order_id:
                return order
        return next((order for order in self.rejects if order["id"] == order_id), None)

    def modify(self, order_id: str, changes: dict) -> dict:
        if self.mode == "none":
            raise TradingDisabled("Trading is off (Normal mode)")
        if not self._rate_ok():
            raise OrderRejected(f"Order rate limit: at most {ORDER_RATE_PER_SECOND} order actions a second")
        clean = {"limitPrice": _float(changes.get("limitPrice")), "stopPrice": _float(changes.get("stopPrice"))}
        if changes.get("qty") not in (None, ""):
            try:
                clean["qty"] = int(changes["qty"])
            except (TypeError, ValueError) as exc:
                raise OrderRejected("Quantity must be a whole number") from exc
        order = self.find(order_id)
        if order and "qty" in clean:
            spec = self.specs(order["symbol"]) or {}
            lots = clean["qty"] / (spec.get("lot") or 1)
            if lots > self.settings["maxLotsPerOrder"]:
                raise OrderRejected(f"Risk: {lots:g} lots is above the limit of {self.settings['maxLotsPerOrder']} per order")
        if order and order.get("type") == STOP_LIMIT and not order.get("triggered") and not order.get("role"):
            stop = clean["stopPrice"] if clean["stopPrice"] is not None else order["stopPrice"]
            check_trigger({**order, "stopPrice": stop}, _float((self.quotes(order["symbol"]) or {}).get("ltp")))
        # The stop-loss and target of an entry still waiting to fill (its exit plan): set, changed or removed
        # with `exits`, and checked against the order's limit price, new or current.
        plan_given = "exits" in changes
        plan = self.plans.get(order_id)
        if plan_given or plan:
            if plan_given and (not order or order["status"] != PENDING or order.get("role")):
                raise OrderRejected("Stop-loss and target can be changed only on an entry order that is still pending")
            limit = clean["limitPrice"] if clean["limitPrice"] is not None else order["limitPrice"]
            tick = (self.specs(order["symbol"]) or {}).get("tick", 0.05)
            plan = self._clean_exits((changes.get("exits") or {}) if plan_given else plan, order["side"], limit, tick)
        prices = clean["limitPrice"] is not None or clean["stopPrice"] is not None or "qty" in clean
        result = self.broker.modify(order_id, clean) if prices or not plan_given else order
        if plan_given:
            if plan:
                self.plans[order_id] = plan
                self._record("plan", order_id, plan)
            elif self.plans.pop(order_id, None) is not None:
                self._record("plan-done", order_id, {})
        self._changed("modify")
        return {**result, **({"exits": self.plans[order_id]} if order_id in self.plans else {})}

    def cancel(self, order_id: str, reason: str = "Cancelled by user") -> dict:
        if self.mode == "none":
            raise TradingDisabled("Trading is off (Normal mode)")
        if not self._rate_ok():
            raise OrderRejected(f"Order rate limit: at most {ORDER_RATE_PER_SECOND} order actions a second")
        result = self.broker.cancel(order_id, reason)
        self._changed("cancel")
        return result

    # Risk -----------------------------------------------------------------------------------
    def _ledger(self) -> dict:
        """Trades with their charges, the positions built from them, and today's priced trades. Trades are
        only ever appended, so this is worked out again only after a new fill, a new day or a new broker;
        snapshots, risk checks and page loads in between reuse it."""
        trades = self.broker.trades()
        now = self.clock()
        key = (id(self.broker), len(trades), trades[-1].get("tradeId") if trades else None, ist_day(now))
        if self._ledger_cache is None or self._ledger_cache[0] != key:
            charges = trade_charges(trades)
            today = key[3]
            todays = [(t, c) for t, c in zip(trades, charges) if ist_day(t["at"]) == today]
            self._ledger_cache = (key, {"trades": trades, "charges": charges, "todays": todays,
                                        "book": build_positions(trades, now, charges), "daily": None, "trips": None})
        return self._ledger_cache[1]

    def positions(self) -> dict[tuple[str, str], dict]:
        # Copies, so a caller can never change the cached book.
        return {key: dict(p) for key, p in self._ledger()["book"].items()}

    def _reducing(self, order: dict, book) -> bool:
        held = book.get((order["symbol"], order["productType"]))
        net = held["netQty"] if held else 0
        return net != 0 and (net > 0) != (order["side"] > 0) and order["qty"] <= abs(net)

    def day_pnl(self, book=None) -> float:
        """Today's net profit: realised plus open (unrealised at the last price), less today's charges."""
        book = self.positions() if book is None else book
        total = 0.0
        for p in book.values():
            total += p["realizedToday"] - p["chargesToday"]
            if p["netQty"]:
                ltp = _float((self.quotes(p["symbol"]) or {}).get("ltp"))
                if ltp:
                    total += (ltp - p["avgPrice"]) * p["netQty"]
        return round(total, 2)

    def loss_locked(self, book=None) -> bool:
        if self.loss_lock_day == ist_day(self.clock()):
            return True
        limit = self.settings.get("maxDailyLoss") or 0
        if limit and self.day_pnl(book) <= -limit:
            self.loss_lock_day = ist_day(self.clock())
            self._record("loss-limit", None, {"pnl": self.day_pnl(book), "limit": limit})
            return True
        return False

    def _risk(self, order: dict):
        book = self.positions()
        reducing = self._reducing(order, book)
        if order.get("role") in ("target", "stop", "square-off") or not order.get("lot"):
            return            # exits the desk itself places; an unknown contract is refused by the broker
        if self.mode == "live" and not (self.live or {}).get("armed") and not reducing:
            raise OrderRejected("Live trading is locked until the start-up check is reviewed (Trades page → Start live trading)")
        if self.kill and not reducing:
            raise OrderRejected("Risk: the kill switch is on; only orders that reduce a position are allowed")
        if self.loss_locked(book) and not reducing:
            raise OrderRejected(f"Risk: today's loss has reached the ₹{self.settings['maxDailyLoss']:,.0f} limit")
        lot = order.get("lot") or 1
        lots = order["qty"] / lot
        if lots > self.settings["maxLotsPerOrder"]:
            raise OrderRejected(f"Risk: {lots:g} lots is above the limit of {self.settings['maxLotsPerOrder']} per order")
        if reducing:
            return
        held = (order["symbol"], order["productType"]) in book and book[(order["symbol"], order["productType"])]["netQty"]
        if not held:
            open_count = sum(1 for p in book.values() if p["netQty"] and not self._expired(p["symbol"]))
            if open_count >= self.settings["maxOpenPositions"]:
                raise OrderRejected(f"Risk: {open_count} open positions; the limit is {self.settings['maxOpenPositions']}")
        funds = self.funds(book)
        need = self.margin(order)
        if need is not None and need > funds["available"]:
            raise OrderRejected(f"Insufficient funds: needs about ₹{need:,.0f}, ₹{funds['available']:,.0f} available")

    def _expired(self, symbol: str) -> bool:
        spec = self.specs(symbol) or {}
        return bool(spec.get("expiry")) and spec["expiry"] < self.clock()

    def margin(self, order: dict) -> float | None:
        """Approximate margin: premium for bought options; 12% of the notional for short options and futures."""
        price = order.get("limitPrice")
        if not price:
            return None
        option = order["symbol"].endswith(("CE", "PE"))
        if option and order["side"] == BUY:
            return round(price * order["qty"], 2)
        base = _float(self.spot()) if option else price
        return round((base or price) * order["qty"] * SHORT_MARGIN_RATE, 2) if base or price else None

    def funds(self, book=None) -> dict:
        book = self.positions() if book is None else book
        seen = getattr(self.broker, "funds_seen", None) if self.mode == "live" else None
        if seen and seen.get("available") is not None:
            realized = sum(p["realizedToday"] - p["chargesToday"] for p in book.values())
            return {"capital": seen.get("total") or 0.0, "realized": round(realized, 2), "used": seen.get("used") or 0.0,
                    "available": seen["available"], "approximate": False, "source": "FYERS"}
        realized = sum(p["realized"] - p["charges"] for p in book.values())
        used = 0.0
        for p in book.values():
            if p["netQty"] and not self._expired(p["symbol"]):
                used += self.margin({"symbol": p["symbol"], "side": BUY if p["netQty"] > 0 else SELL,
                                     "qty": abs(p["netQty"]), "limitPrice": p["avgPrice"]}) or 0
        for order in self.broker.orders():
            if order["status"] == PENDING and not self._reducing(order, book):
                used += self.margin({**order, "qty": order["qty"] - order["filledQty"]}) or 0
        capital = float(self.settings["capital"])
        return {"capital": capital, "realized": round(realized, 2), "used": round(used, 2),
                "available": round(capital + realized - used, 2), "approximate": True}

    def set_kill(self, on: bool) -> dict:
        if self.mode == "none":
            raise TradingDisabled("Trading is off (Normal mode)")
        self.kill = bool(on)
        self.log.put_setting("kill", self.kill)
        self._record("kill", None, {"on": self.kill})
        cancelled = []
        if self.kill:
            book = self.positions()
            for order in self.broker.orders():
                if order["status"] == PENDING and not self._reducing(order, book):
                    self.broker.cancel(order["id"], "Kill switch")
                    cancelled.append(order["id"])
        self._changed("kill")
        return {"kill": self.kill, "cancelled": cancelled}

    def update_settings(self, changes: dict) -> dict:
        if self.mode == "none":
            raise TradingDisabled("Trading is off (Normal mode)")
        updated = dict(self.settings)
        for key, (low, high) in SETTING_LIMITS.items():
            if key not in changes or changes[key] in (None, ""):
                continue
            value = _float(changes[key])
            if value is None or not low <= value <= high:
                raise OrderRejected(f"{key} must be between {low:g} and {high:g}")
            updated[key] = int(value) if key in ("maxLotsPerOrder", "maxOpenPositions", "slippageTicks") else value
        if "confirm" in changes:
            updated["confirm"] = bool(changes["confirm"])
        if changes.get("fillModel") not in (None, ""):
            if changes["fillModel"] not in FILL_MODELS:
                raise OrderRejected("fillModel must be realistic or touch")
            updated["fillModel"] = changes["fillModel"]
        self.settings = updated
        self.log.put_setting("risk", updated)
        self._record("settings", None, updated)
        self._changed("settings")
        return updated

    # Exit orders (stop-loss / target) and square-off ---------------------------------------
    def _after_fill(self, order: dict):
        if order["status"] == FILLED and order["id"] in self.plans:
            plan = self.plans.pop(order["id"])
            self._record("plan-done", order["id"], {})
            spec = self.specs(order["symbol"]) or {"tick": 0.05}
            side = -order["side"]
            group = f"oco-{order['id']}"
            if plan.get("target") is not None:
                self._send_auto({"symbol": order["symbol"], "side": side, "type": LIMIT, "qty": order["qty"],
                                 "limitPrice": plan["target"], "productType": order["productType"],
                                 "parent": group, "role": "target"})
            if plan.get("stopLoss") is not None:
                trigger = plan["stopLoss"]
                limit = stop_limit_price(trigger, side, spec["tick"])
                self._send_auto({"symbol": order["symbol"], "side": side, "type": STOP_LIMIT, "qty": order["qty"],
                                 "limitPrice": limit, "stopPrice": trigger, "productType": order["productType"],
                                 "parent": group, "role": "stop"})
        parent = order.get("parent")
        if order["status"] == FILLED and parent and str(parent).startswith("oco-") and order.get("role") in ("target", "stop"):
            for other in self.broker.orders():
                if other.get("parent") == parent and other["id"] != order["id"] and other["status"] == PENDING:
                    self.broker.cancel(other["id"], f"{'Target' if order['role'] == 'target' else 'Stop-loss'} filled (OCO)")
        # A position closed some other way must not leave its stop or target working: they would open a new one.
        held = self.positions().get((order["symbol"], order["productType"]))
        if not held or not held["netQty"]:
            for other in self.broker.orders():
                if other["status"] == PENDING and other.get("role") in ("target", "stop") and \
                        other["symbol"] == order["symbol"] and other["productType"] == order["productType"]:
                    self.broker.cancel(other["id"], "Position closed")

    def _send_auto(self, request: dict):
        """An order the desk places itself: it waits for the rate cap instead of being refused."""
        request = {**request, "clientId": f"auto-{request['role']}-{request['parent']}-{self.counter + 1}"}
        if not self._rate_ok():
            self.deferred.append(request)
            return
        self._place_auto(request)

    def _place_auto(self, request: dict):
        try:
            order = self._clean(request)
            order["id"] = self._new_id()
            order["clientId"] = request["clientId"]
            self.clients[order["clientId"]] = order["id"]
            self.broker.place({**order, "quote": self.quotes(order["symbol"])})
        except OrderRejected:
            pass                                       # recorded as a rejected order by the broker

    def housekeeping(self):
        """Called about twice a second from the collector: deferred exit orders, loss limit, square-off."""
        if self.mode == "none":
            return
        while self.deferred and self._rate_ok():
            self._place_auto(self.deferred.pop(0))
        now = self.clock()
        day = ist_day(now)
        closed = not is_session_time(now)
        for orders in list(self.broker.working.values()) if self.mode == "paper" else ():
            for order in list(orders):
                placed = order.get("placedAt") or now
                if ist_day(placed) < day or (closed and minute_of_day(now) >= close_minute(now) and ist_day(placed) == day):
                    self.broker.cancel(order["id"], "Expired: a day order not filled by the close")
        stuck = tuple(o["id"] for o in self.stuck_stops())
        if stuck != self._stuck:
            self._stuck = stuck
            self._changed("stuck")
        cutoff = self.live_square_off if self.mode == "live" else SQUARE_OFF_MINUTE
        if self.square_off_day != day and is_session_time(now) and minute_of_day(now) >= cutoff:
            self.square_off_day = day
            self.square_off(f"Intraday square-off {cutoff // 60}:{cutoff % 60:02d}")
        if self.mode == "live":
            # A live square-off order still waiting after a while is moved to the bid / ask.
            for order in self.broker.orders():
                if order["status"] == PENDING and order.get("role") == "square-off" and \
                        now - max(order.get("placedAt") or now, order.get("chasedAt") or 0) >= SQUARE_OFF_CHASE_SECONDS:
                    order["chasedAt"] = now
                    try:
                        self.chase(order["id"])
                    except OrderRejected:
                        pass

    def square_off(self, reason: str):
        """Cancel open INTRADAY orders and close INTRADAY positions: on paper at the last traded price;
        live with limit orders at the bid (longs) or ask (shorts), moved there again if still waiting."""
        for order in self.broker.orders():
            if order["status"] == PENDING and order["productType"] == "INTRADAY" and not order.get("external"):
                try:
                    self.broker.cancel(order["id"], reason)
                except OrderRejected:
                    pass
        if self.mode == "live":
            for request in self.exit_orders(product="INTRADAY"):
                self._send_auto({**request, "role": "square-off", "parent": "square-off", "tag": "squareoff"})
            self._changed("square-off")
            return
        for (symbol, product), p in self.positions().items():
            if product != "INTRADAY" or not p["netQty"]:
                continue
            ltp = _float((self.quotes(symbol) or {}).get("ltp"))
            if not ltp:
                continue
            spec = self.specs(symbol) or {}
            order = {"id": self._new_id(), "clientId": f"square-off-{symbol}-{self.counter}", "symbol": symbol,
                     "side": SELL if p["netQty"] > 0 else BUY, "type": LIMIT, "qty": abs(p["netQty"]),
                     "limitPrice": ltp, "stopPrice": None, "productType": product, "label": spec.get("label") or symbol,
                     "lot": spec.get("lot"), "placedAt": self.clock(), "role": "square-off", "parent": None, "tag": None}
            if self.mode == "paper":
                self.broker.fill_now(order, ltp, reason)
        self._changed("square-off")

    def exit_orders(self, symbol: str | None = None, product: str | None = None) -> list[dict]:
        """Limit orders that close open positions at the bid (longs) or ask (shorts), else the LTP."""
        requests = []
        for (sym, prod), p in self.positions().items():
            if not p["netQty"] or (symbol and sym != symbol) or (product and prod != product):
                continue
            quote = self.quotes(sym) or {}
            spec = self.specs(sym) or {"tick": 0.05}
            long = p["netQty"] > 0
            price = _float(quote.get("bid" if long else "ask")) or _float(quote.get("ltp"))
            if not price:
                continue
            requests.append({"symbol": sym, "side": SELL if long else BUY, "type": LIMIT, "qty": abs(p["netQty"]),
                             "limitPrice": round_tick(price, spec["tick"]), "productType": prod})
        return requests

    # Live mode (Stage 2) -------------------------------------------------------------------
    def start_live(self, broker, sync: dict | None = None):
        """Switch to Live mode with a FYERS broker, after the FYERS login. Only a server configured with
        TERMINAL_TRADING_MODE=live can do this. Orders and trades are rebuilt from the live log, brought
        up to date from FYERS, and checked (see live.reconcile); new positions stay locked until the
        check is reviewed on the Trades page (arm_live)."""
        if self.configured != "live":
            raise OrderRejected("Live mode is set only in the server's configuration")
        if self.mode == "live":
            self.broker.client = broker.client        # a new day's login: same records, new token
            self.recheck_live(sync)
            return
        if self.log is not None:
            self.log.close()
        self.mode = "live"
        self._reset()
        self.log = TradeLog(self.local / "trading-live.sqlite3")
        self.settings.update(LIVE_DEFAULTS)
        self.settings.update(self.log.setting("risk", {}) or {})
        self.kill = bool(self.log.setting("kill", False))
        broker.record = self._record
        for event in self.log.events():
            broker.replay(event)
            self._replay(event)
        broker.settle()
        broker.listeners.append(self._broker_event)
        self.broker = broker
        self.live = {"armed": False, "startedAt": self.clock(), "issues": [], "checkedAt": None, "seen": {}}
        self._record("live-start", None, {})
        self.recheck_live(sync)
        self._changed("mode")

    def recheck_live(self, sync: dict | None = None):
        """Read FYERS (or use a read already made) and redo the start-up check."""
        from live import reconcile
        if sync is None:
            self.broker.sync()
        else:
            self.broker.apply_sync(sync)
        issues = reconcile(self.positions(), self.broker, self.specs)
        if self.live["armed"]:
            # Once trading, a position difference is reported only if it is still there at the next read:
            # the trade book and positions can be a moment apart around a fill.
            seen = self.live.get("seen") or {}
            keys = {issue["text"] for issue in issues}
            issues = [i for i in issues if i["kind"] != "position" or i["text"] in seen]
            self.live["seen"] = {key: True for key in keys}
        self.live["issues"] = issues
        self.live["checkedAt"] = self.clock()
        self._changed("live-check")

    def arm_live(self, acknowledge: bool = False) -> dict:
        """The start lock: new positions are allowed once the start-up check has been reviewed."""
        if self.mode != "live":
            raise OrderRejected("Live mode is not running (log in to FYERS first)")
        ip = (self.live_status or {}).get("ip") or {}
        if not ip.get("ok"):
            raise OrderRejected(ip.get("note") or "This server's public IP has not been checked yet")
        if self.live["issues"] and not acknowledge:
            raise OrderRejected("Review the start-up check: tick that you have read it, then start")
        self.live["armed"] = True
        self._record("live-armed", None, {"issues": [i["text"] for i in self.live["issues"]]})
        self._changed("live-armed")
        return self.live

    def set_live_ip(self, status: dict):
        if self.live_status is None:
            return
        before = (self.live_status.get("ip") or {}).get("ok")
        self.live_status["ip"] = status
        if before != status.get("ok"):
            if self.log is not None and self.mode == "live":
                self._record("live-ip", None, status)
            self._changed("live-ip")

    def set_live_login(self, logged_in: bool, message: str = ""):
        if self.live_status is not None:
            self.live_status.update({"login": logged_in, "message": message})
            self._changed("live-login")

    def _live_view(self) -> dict:
        broker = self.broker
        return {**(self.live_status or {}), **(self.live or {}), "socket": getattr(broker, "socket_up", False),
                "lastSync": getattr(broker, "last_sync", None) or None, "syncError": getattr(broker, "sync_error", ""),
                "squareOff": f"{self.live_square_off // 60}:{self.live_square_off % 60:02d}"}

    # Protection on open positions ---------------------------------------------------------
    def stuck_stops(self) -> list[dict]:
        """Stop-loss exits whose trigger was hit but which have not filled for STUCK_STOP_SECONDS: the price
        went past their limit, so the position is no longer protected."""
        now = self.clock()
        return [o for o in self.broker.orders()
                if o["status"] == PENDING and o.get("role") == "stop" and o.get("triggered")
                and now - (o.get("triggeredAt") or now) >= STUCK_STOP_SECONDS]

    def chase(self, order_id: str) -> dict:
        """Move a pending exit's limit to the current bid (selling) or ask (buying), so it fills now."""
        order = self.find(order_id)
        if not order or order["status"] != PENDING:
            raise OrderRejected("Order is not pending")
        book = self.positions()
        if not (order.get("role") in ("stop", "target") or self._reducing(order, book)):
            raise OrderRejected("Only an order that reduces a position can be moved to the market price")
        quote = self.quotes(order["symbol"]) or {}
        tick = (self.specs(order["symbol"]) or {}).get("tick", 0.05)
        price = _float(quote.get("bid" if order["side"] == SELL else "ask")) or _float(quote.get("ltp"))
        if not price:
            raise OrderRejected("No live price for this contract")
        if order.get("type") == STOP_LIMIT and order.get("stopPrice"):
            # A stop-limit's limit may not pass its trigger the wrong way.
            price = min(price, order["stopPrice"]) if order["side"] == SELL else max(price, order["stopPrice"])
        result = self.modify(order_id, {"limitPrice": round_tick(price, tick)})
        self.broker.on_quote(order["symbol"], quote)
        self._changed("chase")
        return self.find(order_id) or result

    def exits_for(self, symbol: str, product: str) -> dict:
        """The pending stop-loss and target orders protecting one position."""
        found = {"stop": [], "target": []}
        for o in self.broker.orders():
            if o["status"] == PENDING and o.get("role") in found and o["symbol"] == symbol and o["productType"] == product:
                found[o["role"]].append(o)
        return found

    def protect(self, symbol: str, product: str, changes: dict) -> dict:
        """Set, move or remove the stop-loss and target of an open position. `changes` holds stopLoss and/or
        target: a price, or None to remove it; a key that is absent is left as it is. A single existing
        exit order is modified in place (keeping its queue position); otherwise exits are placed afresh."""
        if self.mode == "none":
            raise TradingDisabled("Trading is off (Normal mode)")
        held = self.positions().get((symbol, product))
        if not held or not held["netQty"]:
            raise OrderRejected("No open position to protect")
        long = held["netQty"] > 0
        side, qty = (SELL if long else BUY), abs(held["netQty"])
        spec = self.specs(symbol) or {}
        tick = spec.get("tick", 0.05)
        ltp = _float((self.quotes(symbol) or {}).get("ltp"))
        wanted = {}
        for key, role in (("stopLoss", "stop"), ("target", "target")):
            if key not in changes:
                continue
            price = _float(changes[key]) if changes[key] not in (None, "") else None
            if price is not None:
                if price <= 0 or not on_tick(price, tick):
                    raise OrderRejected(f"{'Stop-loss' if role == 'stop' else 'Target'} must be a positive price in steps of ₹{tick:g}")
                if ltp:
                    below = (role == "stop") == long          # long stop and short target sit below the price
                    if below and price >= ltp:
                        raise OrderRejected(f"{'Stop-loss' if role == 'stop' else 'Target'} must be below the last price ₹{ltp:g}")
                    if not below and price <= ltp:
                        raise OrderRejected(f"{'Stop-loss' if role == 'stop' else 'Target'} must be above the last price ₹{ltp:g}")
            wanted[role] = price
        if not wanted:
            raise OrderRejected("Give a stop-loss and/or target")
        existing = self.exits_for(symbol, product)
        group = next((o["parent"] for os in existing.values() for o in os if str(o.get("parent") or "").startswith("oco-")),
                     None) or f"oco-pos-{symbol}-{product}-{self.counter + 1}"
        for role, price in wanted.items():
            orders = existing[role]
            if role == "stop" and any(o.get("triggered") for o in orders):
                raise OrderRejected("The stop-loss has already triggered; use Exit now instead")
            if price is None:
                for o in orders:
                    self.cancel(o["id"], "Removed by user")
                continue
            prices = ({"stopPrice": price, "limitPrice": stop_limit_price(price, side, tick)} if role == "stop"
                      else {"limitPrice": price})
            if len(orders) == 1 and orders[0]["side"] == side:
                self.modify(orders[0]["id"], {**prices, **({"qty": qty} if orders[0]["qty"] != qty else {})})
                continue
            for o in orders:
                self.cancel(o["id"], "Replaced")
            self.place({"clientId": f"protect-{role}-{symbol}-{product}-{self.counter + 1}", "symbol": symbol,
                        "side": side, "type": STOP_LIMIT if role == "stop" else LIMIT, "qty": qty,
                        "productType": product, "parent": group, "role": role, "tag": "protect", **prices})
        self._changed("protect")
        return self._protection(symbol, product)

    def _protection(self, symbol: str, product: str) -> dict:
        found = self.exits_for(symbol, product)
        stop, target = found["stop"][:1], found["target"][:1]
        return {"stopLoss": stop[0]["stopPrice"] if stop else None, "stopId": stop[0]["id"] if stop else None,
                "target": target[0]["limitPrice"] if target else None, "targetId": target[0]["id"] if target else None}

    # Views ----------------------------------------------------------------------------------
    def snapshot(self) -> dict:
        """What the page needs: mode, limits, today's orders and trades, positions and funds."""
        if self.mode == "none":
            return {"mode": "none", "configured": self.configured or None,
                    **({"live": dict(self.live_status)} if self.live_status is not None else {})}
        now = self.clock()
        today = ist_day(now)
        book = self.positions()
        orders = [o for o in self.broker.orders() + self.rejects
                  if ist_day(o.get("updatedAt") or o.get("placedAt") or 0) == today or o["status"] == PENDING]
        orders.sort(key=lambda o: o.get("placedAt") or 0, reverse=True)
        positions = [{**p, "label": (self.specs(p["symbol"]) or {}).get("label") or p["symbol"],
                      "lot": (self.specs(p["symbol"]) or {}).get("lot"), "tick": (self.specs(p["symbol"]) or {}).get("tick"),
                      "expired": self._expired(p["symbol"]),
                      **(self._protection(p["symbol"], p["productType"]) if p["netQty"] else {})}
                     for p in book.values() if p["netQty"] or p["realizedToday"] or p["buyQty"] or p["sellQty"]]
        stuck = []
        for o in self.stuck_stops():
            quote = self.quotes(o["symbol"]) or {}
            stuck.append({"id": o["id"], "symbol": o["symbol"], "label": o.get("label") or o["symbol"],
                          "productType": o["productType"], "side": o["side"], "stopPrice": o.get("stopPrice"),
                          "limitPrice": o["limitPrice"], "ltp": _float(quote.get("ltp")),
                          "since": o.get("triggeredAt")})
        todays = self._ledger()["todays"]
        trades = [{**t, "charges": c["total"]} for t, c in todays]
        parts = {key: round(sum(c[key] for _, c in todays), 2) for key in CHARGE_PARTS}
        return {"mode": self.mode, "configured": self.configured or None, "settings": self.settings,
                "kill": self.kill, "lossLocked": self.loss_locked(book), "rateLimit": ORDER_RATE_PER_SECOND,
                "orders": [{**_public(o), **({"exits": self.plans[o["id"]]} if o["id"] in self.plans else {})}
                           for o in orders[:300]], "positions": positions,
                "trades": sorted(trades, key=lambda t: t["at"], reverse=True),
                "funds": self.funds(book), "dayPnl": self.day_pnl(book),
                "charges": round(sum(t["charges"] for t in trades), 2), "chargeParts": parts,
                "chargeRates": CHARGE_RATES,
                "stuckStops": stuck,
                **({"live": self._live_view()} if self.mode == "live" else {}),
                "openOrders": sum(1 for o in orders if o["status"] == PENDING),
                "openPositions": sum(1 for p in positions if p["netQty"])}

    def history(self) -> dict:
        ledger = self._ledger()
        trades, charges = ledger["trades"], ledger["charges"]
        if ledger["daily"] is None:
            ledger["daily"] = daily_pnl(trades, charges)
        if ledger.get("trips") is None:
            ledger["trips"] = round_trips(trades, charges)
        trips = ledger["trips"]
        recent = [{**t, "charges": c["total"]} for t, c in zip(trades[-2000:], charges[-2000:])]
        return {"mode": self.mode, "days": ledger["daily"], "trades": recent[::-1],
                "stats": trip_stats(trips), "trips": trips[-500:][::-1]}


def stop_limit_price(trigger: float, side: int, tick: float) -> float:
    """An exit stop's limit: STOP_LIMIT_BUFFER beyond the trigger, so it fills in an ordinary fast move."""
    buffer = max(tick, trigger * STOP_LIMIT_BUFFER)
    return round_tick(max(tick, trigger - buffer) if side == SELL else trigger + buffer, tick)


def _order_number(order_id: str) -> int:
    try:
        return int(str(order_id).rsplit("-", 1)[1])
    except (IndexError, ValueError):
        return 0


def _public(order: dict) -> dict:
    status = order["status"]
    name = STATUS.get(status, "pending")
    if status == PENDING and order.get("filledQty"):
        name = "partial"
    if status == PENDING and order.get("type") == STOP_LIMIT and not order.get("triggered"):
        name = "trigger pending"
    return {**order, "statusName": name}
