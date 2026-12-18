"""Local, read-only FYERS collector and browser API for the Terminal prototype."""

from __future__ import annotations

import asyncio
import bisect
import contextlib
import json
import math
import logging
import os
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
from collections import deque
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import requests
import aiohttp
from aiohttp import WSCloseCode, WSMsgType, web
from fyers_apiv3 import fyersModel
from fyers_apiv3.FyersWebsocket import data_ws

from analytics import (FUTURE_LOOKBACK_DAYS, _lite, anchor_time, atm_iv_at_spot, directional_meter, intraday_context,
                       normalize_chain, realized_volatility_20, session_strike_oi, straddle_at_spot)
from breadth import NIFTY50_CSV_URL, count_breadth, parse_constituents
from indices import WATCH_INDICES, parse_index_quotes
import market_profile as mp
from news import NewsCache
from setups import evaluate_setups, signal_outcome, summarize_signals
from market_session import OPEN_MINUTE, close_minute, is_session_time, session_bounds, session_minutes
from store import CANDLE_FIELDS, Store, merge_candle
from straddle import rolling_straddle
from tape import BROAD_STRIKES, build_tape, strikes_around, tape_window
from trading import OrderRejected, TradingDesk, contract_specs, max_order_quantity
from live import FyersBroker, public_ip_status
from server_config import (HOST, LIVE_SQUARE_OFF, PORT, REDIRECT, STATIC_IP, TRADING_CONFIG, check_trading_config,
                           square_off_minute)


NEWS_CACHE_KEY = web.AppKey("news_cache", NewsCache)


ROOT = Path(__file__).resolve().parent.parent
LOCAL = ROOT / ".local"
IST = ZoneInfo("Asia/Kolkata")
SPOT = "NSE:NIFTY50-INDEX"
VIX = "NSE:INDIAVIX-INDEX"
LOG = logging.getLogger("terminal")
HISTORY_LOOKBACK_DAYS = 93
HISTORY_CHUNK_DAYS = 30
HISTORY_AUDIT_INTERVAL = 900
BREADTH_INTERVAL = 900          # NIFTY 50 breadth: one refresh per clock quarter-hour from 09:15 IST
INDEX_INTERVAL = 30             # Watchlist indices: one batched quotes call every 30 s while the market is open
BREADTH_RETRY = 300             # a failed refresh retries within its quarter-hour after 5 minutes


def breadth_slot(now: datetime) -> str | None:
    """The clock-aligned 15-minute slot (09:15, 09:30 … 15:30 IST) containing `now`, or None outside the session."""
    minutes = now.hour * 60 + now.minute
    if now.weekday() >= 5 or not OPEN_MINUTE <= minutes < close_minute(now.timestamp()):
        return None
    start = OPEN_MINUTE + (minutes - OPEN_MINUTE) // 15 * 15
    return f"{now.date().isoformat()} {start // 60:02d}:{start % 60:02d}"


def seconds_to_next_slot(now: datetime) -> float:
    """Seconds until just after the next quarter-hour boundary (:00, :15, :30, :45)."""
    into = (now.minute % 15) * 60 + now.second + now.microsecond / 1e6
    return 15 * 60 - into + 3
CHAIN_INTERVAL = 180
# The selected expiry and the nearest few refresh every CHAIN_INTERVAL; later
# (mostly monthly/quarterly) expiries change slowly and refresh less often.
NEAR_EXPIRY_COUNT = 3
FAR_EXPIRY_INTERVAL = 900
# Optional ceiling for the market socket. 0 subscribes every active watch.
SOCKET_SYMBOL_LIMIT = int(os.environ.get("TERMINAL_SOCKET_LIMIT", "0") or 0)
# Market socket hygiene. FyersDataSocket is a process-wide singleton that keeps one topic-id ->
# symbol table. Two live connections behind it (a second login, an SDK auto-reconnect racing
# ours) or subscription changes on a live connection make it label one contract's ticks with
# another contract's symbol. So every connection is a fresh object opened here, subscribed once
# in a single request, and replaced (never edited) when new contracts are needed.
SOCKET_MARGIN_STRIKES = 4      # extra strikes beyond ±BROAD_STRIKES so ATM drift needs no rebuild
SOCKET_REBUILD_GAP = 15        # seconds between rebuilds; doubles while ticks stay mislabelled
SOCKET_REBUILD_MAX_GAP = 300
SOCKET_RECONNECT_DELAYS = (3, 5, 10, 20, 30, 60)
SOCKET_SILENCE_LIMIT = 45      # seconds without any tick in an open session before reconnecting
CROSSED_TICK_MIN_VOLUME = 1000 # two contracts reporting the same day volume, trade time and price


QUOTE_FIELDS = (("avg_trade_price", "vwap"), ("tot_buy_qty", "buyQty"), ("tot_sell_qty", "sellQty"),
                ("bid_size", "bidSize"), ("ask_size", "askSize"), ("open_price", "open"),
                ("high_price", "high"), ("low_price", "low"), ("prev_close_price", "prevClose"),
                ("vol_traded_today", "volume"), ("chp", "changePercent"))
INTRADAY_WINDOW = 30 * 60
IV_ANCHOR_OK = lambda lite: atm_iv_at_spot(lite) is not None
EM_ANCHOR_OK = lambda lite: straddle_at_spot(lite)[0] is not None
SIGNAL_COOLDOWN = 20 * 60          # one signal per setup and side per 20 minutes
SIGNAL_LOOKBACK_DAYS = 30
# Live mode: orders are blocked while this machine's public IP differs from TERMINAL_STATIC_IP (checked at
# start, after each login and every IP_CHECK_INTERVAL seconds).
IP_CHECK_INTERVAL = 600
PUBLIC_IP_URLS = ("https://api.ipify.org", "https://checkip.amazonaws.com")
ORDER_SOCKET_RETRY = 60        # seconds between restarts of an order socket that gave up reconnecting
SPECS_FILE = "contract-specs.json"


# Feed freshness is measured on this monotonic clock from when ticks arrive, never by comparing
# the exchange's timestamps with the PC's wall clock (the two can differ by many seconds).
_monotonic = time.monotonic
STALE_AFTER = 15               # seconds without a tick before the feed reads "stale"
CLOCK_OFFSET_WINDOW = 60       # seconds a measured exchange-vs-PC clock offset stays in use
CLOCK_OFFSET_LIMIT = 120       # a larger difference is an old trade time, not a clock reading


# A 1-minute candle is kept only inside the session (09:15-15:45 IST; 15:40 before 7 Dec 2026, see market_session).
is_market_candle_time = is_session_time


class RateGate:
    """Shared conservative budget, including concurrent history requests."""

    def __init__(self, clock=time.monotonic):
        self.clock = clock
        self.lock = asyncio.Lock()
        self.second = deque()
        self.minute = deque()
        self.day = deque()

    async def acquire(self):
        async with self.lock:
            while True:
                now = self.clock()
                for queue, window in ((self.second, 1), (self.minute, 60), (self.day, 86400)):
                    while queue and queue[0] <= now - window:
                        queue.popleft()
                if len(self.second) < 5 and len(self.minute) < 120 and len(self.day) < 5000:
                    for queue in (self.second, self.minute, self.day):
                        queue.append(now)
                    return
                delays = [queue[0] + window - now for queue, window, cap in
                          ((self.second, 1, 5), (self.minute, 60, 120), (self.day, 86400, 5000))
                          if len(queue) >= cap]
                await asyncio.sleep(max(.05, min(delays)))

    async def try_acquire_low_priority(self) -> bool:
        """Reserve a single optional request only with ample FYERS budget left."""
        async with self.lock:
            now = self.clock()
            for queue, window in ((self.second, 1), (self.minute, 60), (self.day, 86400)):
                while queue and queue[0] <= now - window:
                    queue.popleft()
            if len(self.second) >= 4 or len(self.minute) >= 40 or len(self.day) >= 4500:
                return False
            for queue in (self.second, self.minute, self.day):
                queue.append(now)
            return True


def select_nifty_future(master: dict, now: float) -> str:
    candidates = []
    for symbol, item in master.items():
        if not re.fullmatch(r"NSE:NIFTY\d{2}[A-Z]{3}FUT", symbol):
            continue
        try:
            epoch = float(item.get("expiryDate"))
        except (TypeError, ValueError):
            continue
        if epoch > now:
            candidates.append((epoch, symbol))
    if not candidates:
        raise RuntimeError("No active NIFTY futures symbol in FYERS master")
    return min(candidates)[1]


_WEEKLY_MONTH = {**{str(n): n for n in range(1, 10)}, "O": 10, "N": 11, "D": 12}
_MONTHS = {name: n for n, name in enumerate(
    ("JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"), 1)}


def symbol_expiry(symbol: str):
    """(year, month, day) of a NIFTY option symbol; day is None for a monthly contract. None if unrecognised."""
    weekly = re.fullmatch(r"NSE:NIFTY(\d\d)([1-9OND])(\d\d)\d+(?:CE|PE)", symbol or "")
    if weekly:
        return 2000 + int(weekly[1]), _WEEKLY_MONTH[weekly[2]], int(weekly[3])
    monthly = re.fullmatch(r"NSE:NIFTY(\d\d)([A-Z]{3})\d+(?:CE|PE)", symbol or "")
    if monthly and monthly[2] in _MONTHS:
        return 2000 + int(monthly[1]), _MONTHS[monthly[2]], None
    return None


def chain_matches_expiry(chain: dict, expiry: str) -> bool:
    """False only when the chain's contracts clearly belong to another expiry."""
    try:
        wanted = datetime.strptime(expiry, "%d %b %Y")
    except ValueError:
        return True
    rows = chain.get("rows") or []
    found = symbol_expiry(rows[len(rows) // 2]["ce"].get("symbol")) if rows else None
    if found is None:
        return True
    return found[:2] == (wanted.year, wanted.month) and found[2] in (None, wanted.day)


def _master_future(path: Path, download: bool) -> str:
    """Download (when due) and scan the large FYERS master off the event loop.

    The same pass saves NIFTY contract details (lot size, tick, freeze quantity, price bands) for
    order checks, so they always come from FYERS' own data and are never hard-coded.
    """
    if download:
        response = requests.get("https://public.fyers.in/sym_details/NSE_FO_sym_master.json", timeout=30)
        response.raise_for_status()
        path.write_bytes(response.content)
    master = json.loads(path.read_bytes())
    symbol = select_nifty_future(master, time.time())
    _save_specs(path.parent / SPECS_FILE, contract_specs(master))
    del master
    return symbol


def _save_specs(path: Path, specs: dict):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(specs, separators=(",", ":")), encoding="utf-8")
    temp.replace(path)


def _specs_from_master(path: Path) -> dict:
    """Contract details from an already-downloaded master (first start after upgrading)."""
    specs = contract_specs(json.loads(path.read_bytes()))
    _save_specs(path.parent / SPECS_FILE, specs)
    return specs


def _finite(value):
    if isinstance(value, float):
        return value if value == value and value not in (float("inf"), float("-inf")) else None
    if isinstance(value, dict):
        return {key: _finite(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_finite(item) for item in value]
    return value


def _close_socket(sock):
    """Close one FYERS data connection (blocking: it joins the SDK's threads)."""
    with contextlib.suppress(Exception):
        sock.close_connection()


def safe_dumps(value) -> str:
    """Strict JSON: a NaN or infinity anywhere becomes null instead of breaking the browser's parser."""
    try:
        return json.dumps(value, separators=(",", ":"), allow_nan=False)
    except ValueError:
        return json.dumps(_finite(value), separators=(",", ":"), allow_nan=False)


def json_response(payload, status: int = 200):
    """Compact, compressed JSON (large candle and chain payloads shrink ~5–10×)."""
    response = web.json_response(payload, status=status, dumps=safe_dumps)
    response.enable_compression()
    return response


class Collector:
    def __init__(self):
        self.store = Store(LOCAL / "terminal.sqlite3")
        self.gate = RateGate()
        self.app_id = os.environ.get("FYERS_APP_ID", "").strip()
        self.secret = os.environ.get("FYERS_SECRET_ID", "").strip()
        self.token = ""
        self.fyers = None
        self.socket = None
        self.socket_online = False
        self.socket_id = 0             # callbacks from any older connection are ignored
        self.feed_lock = asyncio.Lock()
        self.loop = None
        self.tasks: list[asyncio.Task] = []
        self.feed_tasks: list[asyncio.Task] = []
        self.clients: set[web.WebSocketResponse] = set()
        self.changed_quotes: dict[str, dict] = {}
        self.quotes: dict[str, dict] = {}
        self.pending_candles: dict[tuple[str, int], dict] = {}
        self.tick_state: dict[str, dict] = {}
        self.subscribed: set[str] = set()
        self.expiry_map: dict[str, str] = {}
        self.chain_fetched_at: dict[str, float] = {}
        self.expiry = self.store.meta("selected_expiry") or ""
        self.chain = self.store.latest_chain(self.expiry) if self.expiry else self.store.latest_chain()
        self.chains = {self.chain["expiry"]: self.chain} if self.chain else {}
        self.future_symbol = self.store.meta("future_symbol") or ""
        self.last_structure = None
        self.last_tick = 0
        self.error = ""
        self.market = "unknown"
        self.backfilling: set[str] = set()
        self.last_history_fetch: dict[str, float] = {}
        self.last_history_success: set[str] = set()
        self.history_wakeup = asyncio.Event()
        self.history_audit_running = False
        self.history_sync_at = int(self.store.meta("history_sync_at") or 0)
        self.history_sync_error = ""
        self.chain_refreshing = False
        self.auth_state = ""
        self.generation = 0
        self.watch_order: list[str] = list(dict.fromkeys(json.loads(
            self.store.meta("watched_symbols") or "[]")))
        self.watched: set[str] = set(self.watch_order)
        self.last_status_notice = None
        self.last_status_poll = 0.0
        self.breadth_roster = json.loads(self.store.meta("nifty50_roster") or "[]")
        roster_valid = len(self.breadth_roster) == 50 and len(set(self.breadth_roster)) == 50
        if not roster_valid:
            self.breadth_roster = parse_constituents(
                (ROOT / "server" / "nifty50_seed.csv").read_text(encoding="utf-8-sig"))
        self.breadth_roster_date = (self.store.meta("nifty50_roster_date") or "") if roster_valid else ""
        self.breadth = json.loads(self.store.meta("nifty50_breadth") or "null")
        self.indices = json.loads(self.store.meta("watch_indices") or "null")
        self.indices_at = None
        self.breadth_last_attempt = -BREADTH_INTERVAL
        self.breadth_roster_attempt = -1800.0
        self.specs = json.loads((LOCAL / SPECS_FILE).read_text(encoding="utf-8")) if (LOCAL / SPECS_FILE).exists() else {}
        self.desk = TradingDesk(LOCAL, specs=self.contract_spec, quotes=self.quotes.get,
                                spot=lambda: (self.quotes.get(SPOT) or {}).get("ltp"), configured=TRADING_CONFIG)
        self.desk.listeners.append(self.trading_changed)
        self.trading_dirty = False
        if TRADING_CONFIG == "live":
            self.desk.live_square_off = square_off_minute(LIVE_SQUARE_OFF)
        self.order_socket = None
        self.order_socket_at = 0.0
        self.live_syncing = False

    # Live trading (Stage 2) ---------------------------------------------------------------------
    async def check_public_ip(self) -> dict:
        """This machine's public IP against TERMINAL_STATIC_IP (no account details are sent)."""
        ip, error = None, ""
        for url in PUBLIC_IP_URLS:
            try:
                async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=6)) as session:
                    async with session.get(url) as response:
                        text = (await response.text()).strip()
                if re.fullmatch(r"[0-9A-Fa-f:.]{3,45}", text):
                    ip = text
                    break
                error = "unexpected reply"
            except Exception as exc:
                error = exc.__class__.__name__
        status = public_ip_status(ip, STATIC_IP, error)
        self.desk.set_live_ip(status)
        if not status["ok"]:
            LOG.warning("live: %s", status["note"])
        return status

    async def ip_loop(self):
        while True:
            await self.check_public_ip()
            await asyncio.sleep(IP_CHECK_INTERVAL)

    async def start_live(self):
        """After each FYERS login on a server configured for Live: check the IP, start (or refresh) Live
        mode with a FYERS broker, and open the order-update socket."""
        if TRADING_CONFIG != "live" or not self.token:
            return
        try:
            await self.check_public_ip()
            broker = FyersBroker(None, self.contract_spec, self.make_model())
            data = await asyncio.to_thread(broker.fetch)
            self.desk.start_live(broker, sync=data)
            self.desk.set_live_login(True)
            await self.start_order_socket()
        except Exception as exc:
            LOG.exception("live start failed")
            self.desk.set_live_login(False, f"Live start failed: {exc}")

    async def start_order_socket(self):
        """FYERS' order-update socket (orders and trades). Its callbacks run on the SDK's thread and are
        handed to the event loop; while it is down the order and trade books are read every few seconds."""
        from fyers_apiv3.FyersWebsocket import order_ws
        loop = asyncio.get_running_loop()
        self.order_socket_at = time.monotonic()
        old, self.order_socket = self.order_socket, None
        if old is not None:
            with contextlib.suppress(Exception):
                await asyncio.wait_for(asyncio.to_thread(old.close_connection), 5)
        holder = {}
        def later(handler):
            return lambda message=None: loop.call_soon_threadsafe(handler, message)
        def opened():
            with contextlib.suppress(Exception):
                holder["socket"].subscribe(data_type="OnOrders,OnTrades")
            loop.call_soon_threadsafe(self.order_socket_state, True)
        socket_ = order_ws.FyersOrderSocket(
            access_token=f"{self.app_id}:{self.token}", write_to_file=False, log_path=str(LOCAL),
            on_orders=later(self.on_live_order), on_trades=later(self.on_live_trade),
            on_positions=lambda message: None, on_general=lambda message: None,
            on_error=later(lambda message: LOG.warning("order socket error: %s", message)),
            on_connect=opened, on_close=later(lambda message: self.order_socket_state(False)), reconnect=True)
        holder["socket"] = socket_
        self.order_socket = socket_
        await asyncio.to_thread(socket_.connect)

    def order_socket_state(self, up: bool):
        broker = self.desk.broker
        if self.desk.mode == "live" and getattr(broker, "socket_up", None) != up:
            broker.socket_up = up
            LOG.info("order socket %s", "connected" if up else "disconnected")
            self.trading_changed("live-socket")

    def on_live_order(self, message):
        if self.desk.mode == "live":
            try:
                self.desk.broker.on_order_message(message)
            except Exception:
                LOG.exception("order update failed")

    def on_live_trade(self, message):
        if self.desk.mode == "live":
            try:
                self.desk.broker.on_trade_message(message)
            except Exception:
                LOG.exception("trade update failed")

    def live_watch(self):
        """From the flush loop: the order socket's health and the order/trade book reads."""
        broker = self.desk.broker
        socket_ = self.order_socket
        connected = False
        if socket_ is not None:
            with contextlib.suppress(Exception):
                connected = bool(socket_.is_connected())
        self.order_socket_state(connected)
        if not connected and self.token and time.monotonic() - self.order_socket_at >= ORDER_SOCKET_RETRY:
            self.tasks.append(asyncio.create_task(self.start_order_socket()))
        if not self.live_syncing and broker.sync_due(time.time()):
            self.live_syncing = True
            self.tasks.append(asyncio.create_task(self.live_sync()))

    async def live_sync(self):
        try:
            data = await asyncio.to_thread(self.desk.broker.fetch)
            if self.desk.mode == "live":
                self.desk.recheck_live(data)
        except Exception:
            LOG.exception("live sync failed")
        finally:
            self.live_syncing = False

    # Trading ------------------------------------------------------------------------------------
    def contract_spec(self, symbol: str):
        return getattr(self, "specs", {}).get(symbol)

    def trading_changed(self, reason: str):
        """Orders, fills or settings changed: send the page a fresh snapshot on the next flush."""
        self.trading_dirty = True
        if reason in ("place", "fill", "mode") and getattr(self, "socket_online", False):
            if self.desk.symbols() - getattr(self, "subscribed", set()):
                self.refresh_subscriptions()

    async def load_specs(self):
        """Build contract details from a master downloaded before this version, once."""
        master = LOCAL / "NSE_FO_sym_master.json"
        if self.specs or not master.exists():
            return
        with contextlib.suppress(Exception):
            self.specs = await asyncio.to_thread(_specs_from_master, master)

    # In-memory candle cache ---------------------------------------------------
    # Spot and futures 1m history is read every minute by the directional meter.
    # Keep it in memory, fold completed stream minutes in, and reload only after a
    # history audit rewrites the symbol.
    def recent_candles(self, symbol: str, days: int = HISTORY_LOOKBACK_DAYS) -> list[dict]:
        cache = self.__dict__.setdefault("_candle_cache", {})
        start = int(time.time()) - days * 86400
        entry = cache.get(symbol)
        if entry is None or entry["from"] > start:
            # Rows saved outside the session by earlier versions (pre-open, after-hours) are not read back.
            entry = {"from": start - 86400, "rows": [row for row in self.store.candles(symbol, start - 86400)
                                                     if is_session_time(row["time"])]}
            cache[symbol] = entry
        rows = entry["rows"]
        if rows and rows[0]["time"] < start - 2 * 86400:
            del rows[:bisect.bisect_left(rows, start - 86400, key=lambda row: row["time"])]
            entry["from"] = start - 86400
        return rows[bisect.bisect_left(rows, start, key=lambda row: row["time"]):]

    def _cache_store(self, symbol: str, candles: list[dict]):
        """Put candles as saved by Store.put_candles into the cache (no merging here)."""
        entry = self.__dict__.get("_candle_cache", {}).get(symbol)
        if entry is None:
            return
        rows = entry["rows"]
        for candle in sorted(candles, key=lambda item: item["time"]):
            row = {key: candle.get(key, 0) for key in CANDLE_FIELDS}
            index = bisect.bisect_left(rows, candle["time"], key=lambda item: item["time"])
            if index < len(rows) and rows[index]["time"] == candle["time"]:
                rows[index] = row
            else:
                rows.insert(index, row)

    def overlay_pending(self, symbol: str, bars: list[dict], start: int = 0, end: int | None = None) -> list[dict]:
        """Saved candles with this symbol's unsaved minutes folded in by the shared merge rule."""
        pieces = sorted((candle for (name, _), candle in self.pending_candles.items()
                         if name == symbol and candle["time"] >= start and (end is None or candle["time"] < end)),
                        key=lambda item: item["time"])
        if not pieces:
            return bars
        merged = {bar["time"]: bar for bar in bars}
        for piece in pieces:
            saved = merged.get(piece["time"])
            if saved is not None:
                saved = {**saved, "source": self.store.candle_source(symbol, piece["time"])}
            merged[piece["time"]] = merge_candle(saved, piece)
        return [merged[moment] for moment in sorted(merged)]

    def _cache_invalidate(self, symbol: str):
        self.__dict__.get("_candle_cache", {}).pop(symbol, None)

    # State -------------------------------------------------------------------
    def status_mode(self):
        received = getattr(self, "last_tick_received", None)
        age = _monotonic() - received if received is not None else 1e9
        return "setup" if not self.app_id or not self.secret else "login" if not self.token else (
            "live" if self.socket_online and age < STALE_AFTER else "stale" if self.socket_online else "offline")

    def exchange_now(self) -> float:
        """The exchange's clock, estimated from recent tick timestamps; the PC clock when none are recent."""
        offset, at = getattr(self, "clock_offset", (0.0, None))
        return time.time() + (offset if at is not None and _monotonic() - at <= 2 * CLOCK_OFFSET_WINDOW else 0.0)

    def _note_clock(self, timestamp: int, received: float):
        """Track how far exchange timestamps run from the PC clock (largest recent value: least delay)."""
        offset, now = timestamp - received, _monotonic()
        if abs(offset) > CLOCK_OFFSET_LIMIT:
            return
        held, at = getattr(self, "clock_offset", (0.0, None))
        if at is None or offset > held or now - at > CLOCK_OFFSET_WINDOW:
            self.clock_offset = (offset, now)

    def activity(self):
        return {"history": bool(getattr(self, "history_audit_running", False)),
                "chain": bool(getattr(self, "chain_refreshing", False)),
                "historySyncedAt": self.history_sync_at,
                "historyError": self.history_sync_error}

    async def announce_activity(self):
        await self.broadcast({"type": "activity", "activity": self.activity()})

    def summary(self):
        mode = self.status_mode()
        now = int(time.time())
        spot_history = self.recent_candles(SPOT)
        return {"mode": mode, "market": self.market, "lastTick": self.last_tick,
                "activity": self.activity(),
                "breadth": self.breadth,
                "indices": getattr(self, "indices", None),
                "chainAt": self.chain["observedAt"] if self.chain else None,
                "error": self.error, "expiry": self.expiry,
                "expiries": list(self.expiry_map) or ([self.chain["expiry"]] if self.chain else []),
                "chain": self.chain, "chains": self.chains, "quotes": self.quotes,
                "futureSymbol": self.future_symbol,
                "trends": {expiry: self.store.chain_trend(expiry) for expiry in self.chains},
                "direction": self.direction(spot_history, now),
                "setups": self.setups if getattr(self, "setups", None) else self.setup_snapshot(now=now),
                "realizedVolatility20": realized_volatility_20(spot_history, now),
                "trading": self.desk.snapshot() if getattr(self, "desk", None) else {"mode": "none"}}

    def structure(self):
        return (tuple(self.expiry_map), self.expiry, self.future_symbol)

    # The direction score rescans months of 1-minute candles (about half a second). It is
    # computed at most once per minute for unchanged candles, and from the feed and the API it
    # runs in a worker thread (direction_async) so ticks are not held up on the event loop.
    def _direction_inputs(self, spot_history, now):
        if not self.chain or not self.future_symbol:
            return [], [], ("empty",)
        spot = spot_history if spot_history is not None else self.recent_candles(SPOT)
        future = self.recent_candles(self.future_symbol, FUTURE_LOOKBACK_DAYS)
        mark = lambda rows: (len(rows), rows[-1]["time"], rows[-1]["close"], rows[-1].get("volume")) if rows else (0,)
        return spot, future, (now // 60, self.future_symbol, mark(spot), mark(future))

    def direction(self, spot_history=None, now=None):
        now = int(now or time.time())
        spot, future, key = self._direction_inputs(spot_history, now)
        memo = getattr(self, "_direction_memo", None)
        if memo and memo[0] == key:
            return memo[1]
        result = directional_meter(spot, future, now=now)
        self._direction_memo = (key, result)
        return result

    async def direction_async(self, now=None):
        """direction() with the calculation in a worker thread; inputs are snapshotted on the loop first."""
        now = int(now or time.time())
        spot, future, key = self._direction_inputs(None, now)
        memo = getattr(self, "_direction_memo", None)
        if memo and memo[0] == key:
            return memo[1]
        result = await asyncio.to_thread(directional_meter, list(spot), list(future), now=now)
        self._direction_memo = (key, result)
        return result

    async def summary_async(self):
        await self.direction_async()
        return self.summary()

    async def _analyse(self, now: int):
        """Direction and setups for a completed minute, broadcast when ready."""
        self.analysis_running = True
        try:
            direction = await self.direction_async(now)
            self.setups = self.setup_snapshot(direction, now)
            self.record_signals(self.setups)
            await self.broadcast({"type": "analysis", "direction": direction, "setups": self.setups})
        except Exception:
            LOG.exception("analysis failed")
        finally:
            self.analysis_running = False

    # Setups -------------------------------------------------------------------
    # Evaluated once per completed minute from the in-memory candle cache (about 3 ms);
    # nothing here runs per tick or touches FYERS.
    def setup_snapshot(self, direction=None, now=None):
        if not self.chain or not self.future_symbol:
            return None
        now = int(now or time.time())
        try:
            spot = self.recent_candles(SPOT)
            spot = spot[bisect.bisect_left(spot, now - 6 * 86400, key=lambda row: row["time"]):]
            future = self.recent_candles(self.future_symbol, FUTURE_LOOKBACK_DAYS)
            return evaluate_setups(spot, future, self.chain, direction or self.direction(None, now), now)
        except Exception:
            LOG.exception("setup evaluation failed")
            return None

    def record_signals(self, snapshot: dict | None):
        """Save each newly ready setup once (forward test). Only from a live, fresh feed."""
        if not snapshot or not snapshot.get("fresh") or self.status_mode() != "live" or self.market != "open":
            return
        last = self.__dict__.get("signal_last")
        if last is None:
            last = self.signal_last = self.store.last_signal_times(int(time.time()) - 86400)
        rows = sorted(self.chain.get("rows") or [], key=lambda row: row["strike"])
        strikes = [row["strike"] for row in rows]
        step = min((b - a for a, b in zip(strikes, strikes[1:]) if b > a), default=50)
        for setup in snapshot["setups"]:
            if setup["state"] != "ready" or not setup.get("side") or not setup.get("at"):
                continue
            key = (setup["key"], setup["side"])
            if setup["at"] - last.get(key, 0) < SIGNAL_COOLDOWN:
                continue
            side = setup["side"].lower()
            atm = self.chain.get("atm")
            legs = []
            for role, strike in (("atm", atm), ("itm1", atm - step if side == "ce" else atm + step)):
                row = next((item for item in rows if item["strike"] == strike), None)
                symbol = row[side].get("symbol") if row else None
                if not symbol:
                    continue
                premium = (self.quotes.get(symbol) or {}).get("ltp") or row[side].get("ltp")
                legs.append({"role": role, "strike": strike, "symbol": symbol, "premium": premium})
            signal = {"setup": setup["key"], "name": setup["name"], "side": setup["side"], "firedAt": setup["at"],
                      "expiry": self.chain.get("expiry"), "spot": snapshot.get("spot"), "level": setup.get("level"),
                      "summary": setup.get("summary"), "room": setup.get("room"), "invalidation": setup.get("invalidation"),
                      "checks": setup.get("checks"), "legs": legs}
            with contextlib.suppress(Exception):
                if self.store.put_signal(signal):
                    LOG.info("setup signal: %s %s at %s", setup["name"], setup["side"], setup["at"])
                last[key] = setup["at"]

    def signal_log(self, days: int) -> dict:
        """Signals with outcomes; finished outcomes are computed once and saved. Runs in a worker thread."""
        now = int(time.time())
        signals = self.store.signals(now - days * 86400)
        for signal in signals:
            if signal.get("outcome", {}) and signal["outcome"].get("complete"):
                continue
            fired = int(signal["firedAt"])
            if now < fired + 60:
                continue
            symbols = [SPOT] + [leg["symbol"] for leg in signal.get("legs") or []]
            bars = self.store.candles_between(symbols, fired - 60, fired + 31 * 60)
            outcome = signal_outcome(signal, bars.get(SPOT, []), bars, now)
            signal["outcome"] = outcome
            if outcome.get("complete"):
                self.store.set_signal_outcome(signal["id"], outcome)
        return {"signals": signals, "stats": summarize_signals(signals), "days": days}

    async def call(self, method: str, data=None):
        if not self.fyers:
            raise RuntimeError("FYERS login required")
        for attempt in range(3):
            await self.gate.acquire()
            result = await asyncio.to_thread(getattr(self.fyers, method), data) if data is not None else \
                     await asyncio.to_thread(getattr(self.fyers, method))
            if result.get("s") == "ok" or result.get("code") in (200, 201):
                return result
            # Newly listed options have no candles in earlier audit windows.
            # FYERS reports this as a normal empty range, without a numeric code.
            if method == "history" and result.get("s") == "no_data":
                return {"candles": []}
            code = result.get("code")
            if code in (-8, -15, -16, -17, 401):
                self.token = ""
                self.fyers = None
                self.error = "FYERS session expired. Log in again."
                raise RuntimeError(self.error)
            if code not in (429, -429):
                raise RuntimeError(result.get("message") or f"FYERS {method} failed: {code}")
            await asyncio.sleep(min(30, 2 ** attempt * 5))
        raise RuntimeError("FYERS rate limit; collection paused")

    def make_model(self):
        # SDK request logs belong in ignored .local/, not the project root.
        return fyersModel.FyersModel(client_id=self.app_id, token=self.token, log_path=str(LOCAL))

    async def load_token(self):
        path = LOCAL / "auth.json"
        if not path.exists() or not self.app_id or not self.secret:
            return
        try:
            saved = json.loads(path.read_text())
            if saved.get("appId") != self.app_id or saved.get("date") != datetime.now(IST).date().isoformat():
                return
            self.token = saved["token"]
            self.fyers = self.make_model()
            await self.call("get_profile")
            await self.start_feed()
        except Exception:
            self.token = ""
            self.fyers = None
        if self.token:
            await self.start_live()

    async def login(self, code: str):
        session = fyersModel.SessionModel(client_id=self.app_id, secret_key=self.secret,
                    redirect_uri=REDIRECT, response_type="code", grant_type="authorization_code")
        session.set_token(code)
        response = await asyncio.to_thread(session.generate_token)
        if response.get("s") != "ok" or not response.get("access_token"):
            raise RuntimeError(response.get("message") or "FYERS login failed")
        self.token = response["access_token"]
        self.fyers = self.make_model()
        LOCAL.mkdir(exist_ok=True)
        (LOCAL / "auth.json").write_text(json.dumps({"appId": self.app_id, "token": self.token,
                                    "date": datetime.now(IST).date().isoformat()}))
        self.error = ""
        await self.start_feed()
        await self.start_live()

    async def start_feed(self):
        # Two logins in quick succession (a double-clicked FYERS callback) must not run two feed
        # start-ups side by side: that is how two data connections ended up behind one socket.
        lock = self.__dict__.get("feed_lock")
        if lock is None:
            lock = self.feed_lock = asyncio.Lock()
        async with lock:
            await self._start_feed()

    async def _start_feed(self):
        self.generation += 1
        generation = self.generation
        # A re-login must not leave the previous generation's loops calling FYERS
        # until their next sleep ends.
        for task in self.feed_tasks:
            task.cancel()
        self.feed_tasks = []
        old = self.socket
        self.socket_id = getattr(self, "socket_id", 0) + 1     # silence the old connection now
        self.socket = None
        self.socket_online = False
        self.subscribed = set()
        if old is not None:
            await asyncio.to_thread(_close_socket, old)
        if self.store.meta("future_resolution_date") != datetime.now(IST).date().isoformat():
            self.future_symbol = ""
        # Refresh the chain and futures contract before the socket and history
        # worker can subscribe to yesterday's expired instruments.
        self.chain_refreshing = True
        await self.announce_activity()
        try:
            await self.fetch_chain()
        except Exception as exc:
            self.error = f"Contract refresh: {exc}"
            LOG.warning(self.error)
        finally:
            self.chain_refreshing = False
            await self.announce_activity()
        self._open_socket()
        self.feed_tasks = [asyncio.create_task(self.chain_loop(generation)),
                           asyncio.create_task(self.market_loop(generation)),
                           asyncio.create_task(self.history_audit_loop(generation)),
                           asyncio.create_task(self.breadth_loop(generation)),
                           asyncio.create_task(self.index_loop(generation))]
        self.history_wakeup.set()

    # Market socket lifecycle --------------------------------------------------
    def _open_socket(self):
        """Open a brand-new FYERS data connection; any previous one is already silenced.

        FyersDataSocket is a singleton: constructing it again re-initialises the live object, so
        the class slot is cleared first and every connection gets its own object and topic table.
        The SDK's own reconnect is off; socket_closed and the silence watchdog reconnect here, so a
        connection never comes back with a half-reset table or alongside a second one.
        """
        self.socket_id = getattr(self, "socket_id", 0) + 1
        sid, loop = self.socket_id, self.loop

        def relay(handler):
            def send(*args):
                with contextlib.suppress(RuntimeError):     # event loop already closed (shutdown)
                    loop.call_soon_threadsafe(self._socket_event, sid, handler, *args)
            return send

        data_ws.FyersDataSocket._instance = None
        sock = data_ws.FyersDataSocket(
            access_token=f"{self.app_id}:{self.token}", write_to_file=False,
            litemode=False, reconnect=False, log_path=str(LOCAL),
            on_connect=relay(self.socket_opened), on_message=relay(self.tick),
            on_error=relay(self.socket_error), on_close=relay(self.socket_closed))
        self.socket = sock
        self.socket_online = False
        self.subscribed = set()
        self.feed_suspect = False
        self.socket_opened_at = _monotonic()
        threading.Thread(target=sock.connect, daemon=True, name=f"fyers-data-socket-{sid}").start()

    def _socket_event(self, sid: int, handler, *args):
        # A connection that has been replaced keeps delivering for a moment; drop all of it.
        if sid == getattr(self, "socket_id", 0):
            handler(*args)

    def restart_socket(self, reason: str, force: bool = False):
        """Replace the market connection with a fresh one (rate limited unless `force`)."""
        if not getattr(self, "fyers", None) or getattr(self, "loop", None) is None:
            return
        now = _monotonic()
        pending = getattr(self, "socket_restart_pending", None)
        wait = getattr(self, "socket_restart_at", -1e9) + getattr(self, "socket_restart_gap", SOCKET_REBUILD_GAP) - now
        if wait > 0 and not force:
            if pending is None:
                self.socket_restart_pending = self.loop.call_later(wait, self._pending_restart, reason)
            return
        if pending is not None:
            pending.cancel()
        self.socket_restart_pending = None
        self.socket_restart_at = now
        LOG.warning("rebuilding market socket: %s", reason)
        old = self.socket
        self._open_socket()
        if old is not None:
            # close_connection joins the SDK's threads (up to ~10 s); never on the event loop.
            threading.Thread(target=_close_socket, args=(old,), daemon=True, name="fyers-socket-close").start()

    def _pending_restart(self, reason: str):
        self.socket_restart_pending = None
        self.restart_socket(reason)

    def socket_opened(self):
        LOG.info("market socket connect callback; refreshing subscriptions")
        self.socket_online = True
        self.socket_reconnects = 0
        self.subscribed = set()
        # Volume traded while disconnected must not land in the first minute after reconnecting;
        # the history audit fills those minutes with FYERS' own volume.
        for state in self.__dict__.get("tick_state", {}).values():
            state["volume"] = None
        self.__dict__.get("tick_prints", {}).clear()
        self.refresh_subscriptions()
        self.history_wakeup.set()

    def socket_error(self, error):
        text = str(error)
        # FYERS also reports rejected requests (e.g. code -300 "Please provide a valid symbol" for one
        # subscribe/unsubscribe) through on_error while the connection keeps streaming. Those must not
        # mark the feed offline, or every later subscription change is skipped.
        rejected = (isinstance(error, dict) and error.get("s") == "error") or \
            (isinstance(error, str) and "'s': 'error'" in error and "'code'" in error)
        if rejected:
            add, remove = getattr(self, "last_subscription_change", ((), ()))
            LOG.warning("market socket request rejected: %s (last change add=%s remove=%s)",
                        text[:200], sorted(add), sorted(remove))
            return
        self.error = f"Market socket: {text[:140]}"
        LOG.warning(self.error)
        self.socket_online = False

    def socket_closed(self, message=None):
        LOG.warning("market socket closed")
        self.socket_online = False
        if not getattr(self, "fyers", None) or getattr(self, "loop", None) is None:
            return
        attempt = getattr(self, "socket_reconnects", 0)
        self.socket_reconnects = attempt + 1
        delay = SOCKET_RECONNECT_DELAYS[min(attempt, len(SOCKET_RECONNECT_DELAYS) - 1)]
        self.loop.call_later(delay, self._reconnect, self.socket_id)

    def _reconnect(self, sid: int):
        if sid == getattr(self, "socket_id", 0) and not self.socket_online:
            self.restart_socket("connection closed", force=True)

    def socket_watchdog(self):
        """Reconnect a connection that went silent during the session (it may never report closing)."""
        if not getattr(self, "fyers", None) or not getattr(self, "socket", None) or self.market != "open":
            return
        if not is_session_time(int(time.time())):
            return
        received = getattr(self, "last_tick_received", None)
        quiet_since = max(received or 0.0, getattr(self, "socket_opened_at", 0.0))
        if _monotonic() - quiet_since > SOCKET_SILENCE_LIMIT:
            self.restart_socket(f"no ticks for {SOCKET_SILENCE_LIMIT}s", force=True)
            self.socket_opened_at = _monotonic()     # wait a full window before the next attempt

    def wanted_symbols(self):
        active = {leg["symbol"] for expiry, chain in self.chains.items()
                  if expiry in self.expiry_map for row in chain["rows"]
                  for leg in (row["ce"], row["pe"])}
        symbols = {SPOT, VIX}
        if self.future_symbol and self.store.meta("future_resolution_date") == datetime.now(IST).date().isoformat():
            symbols.add(self.future_symbol)
        if self.chain and self.chain["expiry"] in self.expiry_map:
            # ATM ±10 strikes: the tape shows ±5 but counts broad volume spikes over ±10.
            for row in strikes_around(self.chain, BROAD_STRIKES):
                symbols.update((row["ce"]["symbol"], row["pe"]["symbol"]))
        # Contracts with open paper/live orders or positions (they count against the socket limit).
        desk = getattr(self, "desk", None)
        if desk is not None:
            symbols.update(desk.symbols())
        symbols = {s for s in symbols if s}
        # Watched contracts: most recently viewed first, so an optional socket
        # ceiling (TERMINAL_SOCKET_LIMIT) keeps the newest watches streaming.
        order = getattr(self, "watch_order", None) or sorted(self.watched)
        for symbol in reversed(order):
            if SOCKET_SYMBOL_LIMIT and len(symbols) >= SOCKET_SYMBOL_LIMIT:
                break
            if symbol in self.watched and symbol in active:
                symbols.add(symbol)
        return symbols

    def prune_watches(self):
        """Forget watches whose contracts have expired (all live expiries are loaded)."""
        if not self.expiry_map or any(expiry not in self.chains for expiry in self.expiry_map):
            return
        for expiry in [expiry for expiry in self.chains if expiry not in self.expiry_map]:
            del self.chains[expiry]
        active = {leg["symbol"] for chain in self.chains.values()
                  for row in chain["rows"] for leg in (row["ce"], row["pe"])}
        kept = [symbol for symbol in self.watch_order if symbol in active]
        if kept != self.watch_order:
            LOG.info("pruned %d expired watched contracts", len(self.watch_order) - len(kept))
            self.watch_order = kept
            self.watched = set(kept)
            self.store.put_meta("watched_symbols", json.dumps(kept))

    def subscription_target(self, wanted: set[str]) -> set[str]:
        """What a fresh connection subscribes: the wanted set plus SOCKET_MARGIN_STRIKES more strikes
        each side, so the ATM can drift that far before the connection must be replaced."""
        target = set(wanted)
        chain = getattr(self, "chain", None)
        if chain and chain.get("expiry") in getattr(self, "expiry_map", {}):
            for row in strikes_around(chain, BROAD_STRIKES + SOCKET_MARGIN_STRIKES):
                if SOCKET_SYMBOL_LIMIT and len(target) >= SOCKET_SYMBOL_LIMIT:
                    break
                target.update(s for s in (row["ce"].get("symbol"), row["pe"].get("symbol")) if s)
        return target

    def refresh_subscriptions(self):
        if not self.socket_online or not self.socket:
            return
        wanted = self.wanted_symbols()
        if not self.subscribed:
            # A fresh connection: everything in ONE request (the SDK remembers only the latest
            # request's symbols, and its unsubscribe works only for those).
            target = self.subscription_target(wanted)
            self.subscribed = target
            self.last_subscription_change = (tuple(sorted(target)), ())
            LOG.info("market socket subscriptions: %d symbols in one request", len(target))
            self._socket_subscribe(self.socket, sorted(target))
            return
        # Contracts no longer wanted simply keep streaming until the next fresh connection; the
        # SDK cannot unsubscribe them reliably. New contracts are never added to a live connection
        # (FYERS then mislabels ticks between contracts): the connection is replaced instead.
        missing = wanted - self.subscribed
        if missing:
            self.restart_socket(f"{len(missing)} new contract(s) {sorted(missing)[:4]}")

    def _socket_subscribe(self, sock, symbols: list[str]):
        def send():
            with contextlib.suppress(Exception):
                sock.subscribe(symbols=symbols, data_type="SymbolUpdate")
        loop = getattr(self, "loop", None)
        if loop is not None and loop.is_running():
            # The SDK's subscribe makes a blocking HTTP call and sleeps 0.5 s: keep it off the event loop.
            threading.Thread(target=send, daemon=True, name="fyers-subscribe").start()
        else:
            send()

    def _crossed_tick(self, symbol: str, message: dict, price: float, traded) -> str | None:
        """The other contract whose last update this one exactly repeats, if any.

        Two different contracts never report the same day volume, trade time and price together;
        when they do, the socket is labelling ticks with the wrong symbol.
        """
        if symbol in (SPOT, VIX) or traded is None:
            return None
        try:
            volume = float(message.get("vol_traded_today") or 0)
        except (TypeError, ValueError):
            return None
        if volume < CROSSED_TICK_MIN_VOLUME:
            return None
        prints = self.__dict__.setdefault("tick_prints", {})
        key = (volume, traded, price)
        other = prints.get(key)
        if len(prints) > 50_000:
            prints.clear()
        prints[key] = symbol
        return other if other and other != symbol else None

    def feed_crossed(self, symbol: str, other: str):
        """Ticks are being labelled with the wrong contract: stop using them and reconnect."""
        if not getattr(self, "feed_suspect", False):
            LOG.error("market socket is mixing contracts (%s repeats %s); rebuilding the connection",
                      symbol, other)
        self.feed_suspect = True
        # Forming minutes may already hold the other contract's prices; the audit refills them.
        for key in [key for key in self.pending_candles if key[0] not in (SPOT, VIX)]:
            del self.pending_candles[key]
        gap = getattr(self, "socket_restart_gap", SOCKET_REBUILD_GAP)
        if _monotonic() - getattr(self, "socket_restart_at", -1e9) < 2 * gap + 30:
            # It came back right after a rebuild: back off rather than reconnect in a loop.
            self.socket_restart_gap = min(SOCKET_REBUILD_MAX_GAP, gap * 2)
        self.restart_socket(f"{symbol} repeated {other}'s tick")
        self.schedule_repair()

    def schedule_repair(self):
        """Re-audit the streamed contracts once the current minute has closed on FYERS' side."""
        loop = getattr(self, "loop", None)
        if loop is None or getattr(self, "repair_pending", False):
            return
        self.repair_pending = True

        def repair():
            self.repair_pending = False
            for symbol in self.subscribed | self.wanted_symbols():
                if symbol not in (SPOT, VIX):
                    self.last_history_fetch.pop(symbol, None)
            self.history_wakeup.set()

        loop.call_later(75, repair)

    def tick(self, message: dict):
        if not isinstance(message, dict):
            return
        symbol = message.get("symbol")
        price = message.get("ltp")
        if not symbol or price is None:
            return
        try:
            price = float(price)
            traded = message.get("last_traded_time")
            traded = int(float(traded)) if traded not in (None, "") else None
            timestamp = traded or int(float(message.get("exch_feed_time") or time.time()))
        except (TypeError, ValueError):
            return
        if price <= 0:
            return
        # Data is arriving, so the connection is up even if an earlier error marked it offline.
        if not getattr(self, "socket_online", True) and getattr(self, "socket", None) is not None:
            self.socket_online = True
            LOG.info("market socket data resumed; refreshing subscriptions")
            self.refresh_subscriptions()
        other = self._crossed_tick(symbol, message, price, traded)
        if other:
            self.feed_crossed(symbol, other)
            return
        if getattr(self, "feed_suspect", False) and symbol not in (SPOT, VIX):
            return      # until the replacement connection opens, contract ticks cannot be trusted
        quote = {"symbol": symbol, "ltp": price, "bid": message.get("bid_price"),
                 "ask": message.get("ask_price"), "time": timestamp}
        # Full-mode option/futures updates also carry order flow and day statistics.
        for field, name in QUOTE_FIELDS:
            value = message.get(field)
            if value is not None:
                quote[name] = value
        self.quotes[symbol] = quote
        self.changed_quotes[symbol] = quote
        received = time.time()
        if not received - 90 * 86400 <= timestamp <= received + 60:
            return
        if not is_market_candle_time(timestamp):
            return
        # Paper fills: one set lookup per tick; only symbols with open orders go further.
        desk = self.__dict__.get("desk")
        if desk is not None and symbol in desk.watching:
            desk.on_quote(symbol, quote)
        self.last_tick = max(self.last_tick, timestamp)
        self.last_tick_received = _monotonic()
        self._note_clock(timestamp, received)
        # Per-minute traded volume from the cumulative day volume. The first update
        # after a (re)start has no baseline and contributes nothing.
        states = self.__dict__.setdefault("tick_state", {})
        previous = states.get(symbol)
        try:
            day_volume = float(message["vol_traded_today"]) if message.get("vol_traded_today") is not None else None
        except (TypeError, ValueError):
            day_volume = None
        delta = 0.0
        if previous and day_volume is not None and previous.get("volume") is not None and \
                day_volume >= previous["volume"]:
            delta = day_volume - previous["volume"]
        states[symbol] = {"traded": traded, "price": price,
                          "volume": day_volume if day_volume is not None else (previous or {}).get("volume")}
        # A bid/ask-only update repeats the previous trade's time and price. It must
        # not create (or extend) a candle in that old minute.
        if previous and traded is not None and traded == previous.get("traded") and \
                price == previous.get("price") and not delta:
            return
        minute = timestamp - timestamp % 60
        key = (symbol, minute)
        candle = self.pending_candles.get(key)
        if not candle:
            candle = {"time": minute, "open": price, "high": price, "low": price,
                      "close": price, "volume": delta}
            self.pending_candles[key] = candle
        else:
            candle["high"] = max(candle["high"], price)
            candle["low"] = min(candle["low"], price)
            candle["close"] = price
            candle["volume"] = (candle.get("volume") or 0) + delta

    async def flush_loop(self):
        while True:
            await asyncio.sleep(.5)
            if time.monotonic() - self.last_status_poll >= 5:
                self.last_status_poll = time.monotonic()
                self.socket_watchdog()
                notice = (self.status_mode(), self.market, self.error,
                          self.history_audit_running, self.chain_refreshing)
                if notice != self.last_status_notice:
                    self.last_status_notice = notice
                    await self.broadcast({"type": "status", "mode": notice[0],
                                          "market": notice[1], "error": notice[2],
                                          "lastTick": self.last_tick,
                                          "activity": self.activity()})
            desk = self.__dict__.get("desk")
            if desk is not None and desk.mode != "none":
                try:
                    desk.housekeeping()
                    if desk.mode == "live":
                        self.live_watch()
                except Exception:
                    LOG.exception("trading housekeeping failed")
            # Also in Normal mode: a live server's login and IP status reach the page before Live starts.
            if desk is not None and self.trading_dirty:
                self.trading_dirty = False
                await self.broadcast({"type": "trading", "trading": desk.snapshot()})
            # The minute ends on the exchange's clock: a PC clock running ahead must not close it early.
            cutoff = int(self.exchange_now()) // 60 * 60
            complete = {}
            for (symbol, minute), candle in list(self.pending_candles.items()):
                if minute < cutoff:
                    complete.setdefault(symbol, []).append(candle)
                    del self.pending_candles[(symbol, minute)]
            for symbol, candles in complete.items():
                # What was saved is what the cache and the browser get: a late piece of an
                # already-saved minute comes back merged with it, not as a fragment.
                complete[symbol] = self.store.put_candles(symbol, candles, "stream")
                self._cache_store(symbol, complete[symbol])
            if complete and not getattr(self, "analysis_running", False):
                # Not awaited: quotes and closed candles go out now, the analysis follows when ready.
                self.analysis_task = asyncio.create_task(self._analyse(int(time.time())))
            if self.changed_quotes or complete:
                changed = self.changed_quotes
                self.changed_quotes = {}
                # Only the current minute is "forming". An older pending piece is a late fragment
                # of a saved minute; it reaches the browser merged, through "closed", on the next flush.
                forming = {symbol: self.pending_candles.get((symbol, quote["time"] - quote["time"] % 60))
                           if quote["time"] >= cutoff else None for symbol, quote in changed.items()}
                message = {"type": "quotes", "quotes": changed, "forming": forming, "lastTick": self.last_tick}
                # A finished minute is no longer pending, so "forming" cannot carry its last ticks.
                # Send the final candle itself; the browser replaces the one it was building.
                if complete:
                    message["closed"] = complete
                await self.broadcast(message)

    async def broadcast(self, message: dict):
        if self.clients:
            payload = safe_dumps(message)
            for client in list(self.clients):
                with contextlib.suppress(Exception):
                    await client.send_str(payload)

    async def market_loop(self, generation: int):
        while self.fyers and generation == self.generation:
            try:
                response = await self.call("market_status")
                statuses = (response.get("marketStatus") or response.get("data") or [])
                if isinstance(statuses, list):
                    nse = [x for x in statuses if x.get("exchange") in ("NSE", 10)]
                    self.market = "open" if any(x.get("status") == "OPEN" for x in nse) else "closed"
            except Exception as exc:
                self.error = str(exc)
            await asyncio.sleep(300)

    async def resolve_future(self):
        path = LOCAL / "NSE_FO_sym_master.json"
        today = datetime.now(IST).date().isoformat()
        download = self.store.meta("master_date") != today or not path.exists()
        # The master is ~90 MB of JSON: download and parse it in a worker thread.
        self.future_symbol = await asyncio.to_thread(_master_future, path, download)
        with contextlib.suppress(OSError, ValueError):
            self.specs = json.loads((LOCAL / SPECS_FILE).read_text(encoding="utf-8"))
        if download:
            self.store.put_meta("master_date", today)
        self.store.put_meta("future_symbol", self.future_symbol)
        self.store.put_meta("future_resolution_date", today)

    async def fetch_chain(self, target: str | None = None):
        params = {"symbol": SPOT, "strikecount": 50, "greeks": "1"}
        chosen = target or self.expiry
        # The expiry this request asks for. It is fixed here, before the network call: the
        # selection can change while the call is in flight, and the reply must keep this label.
        requested = chosen if chosen and chosen in self.expiry_map else None
        if requested:
            params["timestamp"] = self.expiry_map[requested]
        response = await self.call("optionchain", params)
        data = response.get("data") or {}
        mapping = {datetime.strptime(item["date"], "%d-%m-%Y").strftime("%d %b %Y").upper(): str(item["expiry"])
                   for item in sorted(data.get("expiryData", []), key=lambda x: int(x.get("expiry") or 0))
                   if item.get("date") and item.get("expiry")}
        if mapping:
            self.expiry_map = mapping
        if not self.expiry or self.expiry not in self.expiry_map:
            self.expiry = next(iter(self.expiry_map), self.expiry)
        if not self.expiry:
            raise RuntimeError("FYERS returned no active expiry")
        # A request without an expiry (the list was not known yet) returns the nearest one.
        label = requested or next(iter(mapping), None) or chosen or self.expiry
        # Modelling a chain (gamma, GEX flip scan) takes about 0.3 s: keep it off the event loop.
        chain = await asyncio.to_thread(normalize_chain, response, label, int(time.time()))
        if not chain_matches_expiry(chain, label):
            raise ValueError(f"FYERS returned another expiry's contracts for {label}; snapshot discarded")
        with contextlib.suppress(Exception):
            chain["intraday"] = await self.intraday_for(chain)
        self.chains[chain["expiry"]] = chain
        self.chain_fetched_at[chain["expiry"]] = time.time()
        if chain["expiry"] == self.expiry:
            self.chain = chain
        await asyncio.to_thread(self.store.put_chain, chain, response)
        self.store.put_meta("selected_expiry", self.expiry)
        if not self.future_symbol or self.store.meta("future_resolution_date") != datetime.now(IST).date().isoformat():
            try:
                await self.resolve_future()
            except Exception as exc:
                self.error = f"Futures symbol: {exc}"
        self.refresh_subscriptions()
        structure = self.structure()
        if structure != self.last_structure:
            # Expiry list, selection or futures contract changed: the browser needs everything.
            self.last_structure = structure
            await self.broadcast({"type": "snapshot", "state": self.summary()})
        else:
            # Routine refresh: only this expiry's chain and trend (no full-state storm).
            await self.broadcast({"type": "chain", "expiry": chain["expiry"], "chain": chain,
                                  "selected": chain["expiry"] == self.expiry,
                                  "trend": self.store.chain_trend(chain["expiry"])})
        self.history_wakeup.set()

    async def intraday_for(self, chain: dict) -> dict:
        """Compare a fresh chain with the session's first snapshot and ~30 minutes ago."""
        histories = self.__dict__.setdefault("chain_history", {})
        expiry, now = chain["expiry"], chain["observedAt"]
        start, end = session_bounds(now)
        history = histories.get(expiry)
        if history is None or history["start"] != start:
            opening, earlier, previous, iv_anchor, em_anchor = await asyncio.to_thread(
                self._load_intraday, expiry, start, end, now)
            history = {"start": start, "open": opening, "recent": deque([earlier] if earlier else []),
                       "last": previous, "ivAnchor": iv_anchor, "emAnchor": em_anchor}
            histories[expiry] = history
        current = _lite(chain)
        if history["open"] is None and start <= now <= end:
            history["open"] = current
        # Vol drift and the expected move are measured from the first usable snapshot from 09:45.
        if anchor_time(now) <= now <= end:
            if history["ivAnchor"] is None and IV_ANCHOR_OK(current):
                history["ivAnchor"] = current
            if history["emAnchor"] is None and EM_ANCHOR_OK(current):
                history["emAnchor"] = current
        recent = history["recent"]
        earlier = None
        for item in recent:
            if item["t"] <= now - INTRADAY_WINDOW:
                earlier = item
        earlier = earlier or (recent[0] if recent else None)
        if start <= now <= end:
            recent.append(current)
        while len(recent) > 1 and recent[1]["t"] <= now - INTRADAY_WINDOW:
            recent.popleft()
        previous = history.get("last")
        previous = previous if previous and previous["t"] < now else None
        history["last"] = current
        return intraday_context(chain, history["open"], earlier, previous=previous,
                                iv_anchor=history["ivAnchor"], em_anchor=history["emAnchor"])

    def _load_intraday(self, expiry: str, start: int, end: int, now: int):
        opening = self.store.session_snapshot(expiry, start, min(end, now))
        earlier = self.store.session_snapshot(expiry, start, now - INTRADAY_WINDOW, latest=True)
        previous = self.store.session_snapshot(expiry, start, now - 1, latest=True)
        lites = tuple(_lite(item) if item else None for item in (opening, earlier, previous))
        return (*lites, self._find_anchor(expiry, now, end, IV_ANCHOR_OK),
                self._find_anchor(expiry, now, end, EM_ANCHOR_OK))

    def _find_anchor(self, expiry: str, now: int, end: int, usable, tries: int = 20):
        """After a restart: the first saved snapshot from 09:45 that `usable` accepts (a few tries)."""
        cursor = anchor_time(now)
        for _ in range(tries):
            item = self.store.session_snapshot(expiry, cursor, min(end, now - 1))
            if not item:
                return None
            lite = _lite(item)
            if usable(lite):
                return lite
            cursor = item["observedAt"] + 1
        return None

    def due_expiries(self, now: float | None = None) -> list[str]:
        now = now or time.time()
        ordered = [expiry for expiry in self.expiry_map if expiry != self.expiry]
        near = set(list(self.expiry_map)[:NEAR_EXPIRY_COUNT])
        return [expiry for expiry in ordered
                if expiry in near or now - self.chain_fetched_at.get(expiry, 0) >= FAR_EXPIRY_INTERVAL - 5]

    async def chain_loop(self, generation: int):
        while self.fyers and generation == self.generation:
            try:
                now = datetime.now(IST)
                if self.market == "closed" and self.chain and datetime.fromtimestamp(self.chain["observedAt"],IST).date() == now.date():
                    await asyncio.sleep(60)
                    continue
                self.chain_refreshing = True
                await self.announce_activity()
                await self.fetch_chain()
                for expiry in self.due_expiries():
                    await self.fetch_chain(expiry)
                self.prune_watches()
                self.error = ""
            except Exception as exc:
                self.error = str(exc)
                LOG.warning("chain fetch: %s", exc)
            finally:
                if self.chain_refreshing:
                    self.chain_refreshing = False
                    await self.announce_activity()
            await asyncio.sleep(CHAIN_INTERVAL)

    async def backfill(self, symbol: str, force: bool = False):
        if (not symbol or symbol in self.backfilling or not self.fyers or
                (not force and time.time() - self.last_history_fetch.get(symbol, 0) < 300)):
            return symbol in self.last_history_success
        self.backfilling.add(symbol)
        try:
            now = int(time.time())
            earliest = now - HISTORY_LOOKBACK_DAYS * 86400
            today = datetime.now(IST).date().isoformat()
            full_key = f"history_deep_audit:{symbol}"
            end_key = f"history_audit_until:{symbol}"
            full_due = self.store.meta(full_key) != today
            last_audit = int(self.store.meta(end_key) or 0)
            # A daily deep sweep checks the whole three-month range, including old
            # gaps. Between sweeps, the two-day overlap repairs missed live minutes.
            from_time = earliest if full_due else max(earliest, min(now - 2 * 86400, last_audit - 3600))
            cursor = from_time
            while cursor < now:
                end = min(cursor + HISTORY_CHUNK_DAYS * 86400, now)
                response = await self.call("history", {"symbol": symbol, "resolution": "1",
                    "date_format": "0", "range_from": str(cursor), "range_to": str(end),
                    "cont_flag": "0"})
                bars = []
                for item in response.get("candles", []):
                    if len(item) >= 6:
                        bar = dict(zip(("time", "open", "high", "low", "close", "volume"), item[:6]))
                        if int(bar["time"]) < now - now % 60 and is_market_candle_time(int(bar["time"])):
                            bars.append(bar)
                self.store.put_candles(symbol, bars, "history")
                self.store.put_meta(end_key, str(end))
                cursor = end
            self._cache_invalidate(symbol)
            if full_due:
                self.store.put_meta(f"history_covered_from:{symbol}", str(earliest))
                self.store.put_meta(full_key, today)
            await self.broadcast({"type": "history", "symbol": symbol, "from": from_time})
            self.last_history_success.add(symbol)
            return True
        except Exception as exc:
            self.error = f"History {symbol}: {exc}"
            self.history_sync_error = str(exc)
            LOG.warning(self.error)
            return False
        finally:
            self.last_history_fetch[symbol] = time.time()
            self.backfilling.discard(symbol)

    async def history_audit_loop(self, generation: int):
        while self.fyers and generation == self.generation:
            self.history_wakeup.clear()
            symbols=sorted(self.wanted_symbols())
            if any(time.time() - self.last_history_fetch.get(symbol, 0) >= 300 for symbol in symbols):
                self.history_audit_running = True
                await self.announce_activity()
            try:
                complete = bool(symbols)
                for symbol in symbols:
                    if not self.fyers or generation != self.generation:
                        return
                    complete = await self.backfill(symbol) and complete
                if complete:
                    self.history_sync_at = int(time.time())
                    self.store.put_meta("history_sync_at", str(self.history_sync_at))
                    self.history_sync_error = ""
                    self._direction_memo = None      # the audit may have rewritten earlier candles
                    await self.broadcast({"type": "analysis", "direction": await self.direction_async(),
                                          "realizedVolatility20": realized_volatility_20(
                                              self.recent_candles(SPOT))})
            finally:
                if self.history_audit_running:
                    self.history_audit_running = False
                    await self.announce_activity()
            try:
                await asyncio.wait_for(self.history_wakeup.wait(), timeout=HISTORY_AUDIT_INTERVAL)
            except asyncio.TimeoutError:
                pass

    async def refresh_breadth_roster(self):
        today = datetime.now(IST).date().isoformat()
        if self.breadth_roster_date == today:
            return bool(self.breadth_roster)
        if time.monotonic() - self.breadth_roster_attempt < 1800:
            return bool(self.breadth_roster)
        self.breadth_roster_attempt = time.monotonic()
        try:
            response = await asyncio.to_thread(requests.get, NIFTY50_CSV_URL, timeout=10,
                                               headers={"User-Agent": "Mozilla/5.0", "Referer": "https://www.nseindia.com/"})
            response.raise_for_status()
            symbols = parse_constituents(response.text)
        except Exception as exc:
            LOG.info("NIFTY 50 roster refresh deferred; using last verified list: %s", exc)
            return bool(self.breadth_roster)
        self.breadth_roster = symbols
        self.breadth_roster_date = today
        self.store.put_meta("nifty50_roster", json.dumps(symbols))
        self.store.put_meta("nifty50_roster_date", today)
        return True

    async def refresh_breadth_if_idle(self, now: datetime | None = None) -> bool:
        now = now or datetime.now(IST)
        market_minutes = now.hour * 60 + now.minute
        slot = breadth_slot(now)
        if (not self.fyers or self.market != "open" or self.status_mode() != "live" or
                not OPEN_MINUTE <= market_minutes < close_minute(now.timestamp()) or slot is None or
                slot == getattr(self, "breadth_slot_done", None) or
                time.monotonic() < getattr(self, "breadth_retry_at", 0.0) or
                self.chain_refreshing or self.history_audit_running):
            return False
        try:
            if not await self.refresh_breadth_roster() or not self.breadth_roster:
                return False
            # Recheck after NSE's download before taking any FYERS capacity.
            if self.status_mode() != "live" or self.chain_refreshing or self.history_audit_running or \
                    not await self.gate.try_acquire_low_priority():
                return False
            self.breadth_last_attempt = time.monotonic()
            self.breadth_slot_done = slot
            response = await asyncio.to_thread(
                self.fyers.quotes, {"symbols": ",".join(self.breadth_roster)})
            if response.get("s") != "ok":
                raise ValueError(response.get("message") or "FYERS breadth quotes unavailable")
            snapshot = count_breadth(self.breadth_roster, response, int(time.time()))
            if snapshot["coverage"]:
                self.breadth = snapshot
                self.store.put_meta("nifty50_breadth", json.dumps(snapshot))
                await self.broadcast({"type": "breadth", "breadth": snapshot})
            return True
        except Exception as exc:
            # Breadth is optional. It must never set the main collector error or sync status.
            self.breadth_slot_done = None
            self.breadth_retry_at = time.monotonic() + BREADTH_RETRY
            LOG.info("breadth refresh deferred: %s", exc)
            return False

    # Watchlist indices -------------------------------------------------------
    # One batched REST quotes call (not the socket): no candles, no history, and an unknown
    # symbol only blanks its own row. Every 30 s while the market is open; once a day otherwise.
    def indices_due(self, now: float | None = None) -> bool:
        now = _monotonic() if now is None else now
        snapshot = getattr(self, "indices", None)
        if not snapshot:
            return True
        if self.market == "open":
            at = getattr(self, "indices_at", None)
            return at is None or now - at >= INDEX_INTERVAL
        today = datetime.now(IST).date()
        return datetime.fromtimestamp(snapshot.get("observedAt") or 0, IST).date() != today

    async def refresh_indices(self) -> bool:
        if not self.fyers or not await self.gate.try_acquire_low_priority():
            return False
        try:
            response = await asyncio.to_thread(self.fyers.quotes, {"symbols": ",".join(symbol for symbol, _ in WATCH_INDICES)})
            if response.get("s") != "ok":
                raise ValueError(response.get("message") or "FYERS index quotes unavailable")
            snapshot = parse_index_quotes(response, int(time.time()))
        except Exception as exc:
            # Optional, like breadth: it never sets the collector's error.
            LOG.info("watchlist index refresh deferred: %s", exc)
            return False
        if snapshot["missing"] and snapshot["missing"] != getattr(self, "indices_missing_logged", None):
            self.indices_missing_logged = snapshot["missing"]
            LOG.warning("FYERS returned no quote for watchlist indices: %s", ", ".join(snapshot["missing"]))
        self.indices, self.indices_at = snapshot, _monotonic()
        self.store.put_meta("watch_indices", json.dumps(snapshot))
        await self.broadcast({"type": "indices", "indices": snapshot})
        return True

    async def index_loop(self, generation: int):
        while self.fyers and generation == self.generation:
            if self.indices_due():
                await self.refresh_indices()
            await asyncio.sleep(5)

    async def breadth_loop(self, generation: int):
        while self.fyers and generation == self.generation:
            await self.refresh_breadth_if_idle()
            # Wake just after each quarter-hour so the refresh lands on the clock; otherwise
            # recheck every minute (a busy chain refresh or history audit defers it).
            await asyncio.sleep(min(60.0, seconds_to_next_slot(datetime.now(IST))))


collector = Collector()


async def state(request):
    return json_response(await collector.summary_async())


async def auth_start(request):
    if not collector.app_id or not collector.secret:
        raise web.HTTPBadRequest(text="Set FYERS_APP_ID and FYERS_SECRET_ID before login")
    collector.auth_state = secrets.token_urlsafe(24)
    session = fyersModel.SessionModel(client_id=collector.app_id,
        secret_key=collector.secret, redirect_uri=REDIRECT, response_type="code",
        state=collector.auth_state, grant_type="authorization_code")
    raise web.HTTPFound(session.generate_authcode())


async def auth_callback(request):
    if not collector.auth_state or request.query.get("state") != collector.auth_state:
        raise web.HTTPForbidden(text="Invalid login state")
    collector.auth_state = ""
    code = request.query.get("auth_code") or request.query.get("code")
    if not code:
        raise web.HTTPBadRequest(text="FYERS did not return an auth code")
    try:
        await collector.login(code)
    except Exception as exc:
        raise web.HTTPBadRequest(text=f"FYERS login failed: {exc}") from exc
    raise web.HTTPFound("/")


async def history(request):
    kind = request.query.get("kind")
    if kind not in ("spot", "future", "vix", "option"):
        raise web.HTTPBadRequest(text="Invalid chart kind")
    symbol = {"spot": SPOT, "future": collector.future_symbol, "vix": VIX}.get(kind)
    if kind == "option":
        side = request.query.get("side")
        try:
            strike = int(request.query.get("strike", ""))
        except ValueError as exc:
            raise web.HTTPBadRequest(text="Invalid strike") from exc
        expiry = request.query.get("expiry") or collector.expiry
        chain = collector.chains.get(expiry) or (
            collector.chain if collector.chain and collector.chain["expiry"] == expiry
            else await asyncio.to_thread(collector.store.latest_chain, expiry))
        row = next((r for r in (chain or {}).get("rows", []) if r["strike"] == strike), None)
        symbol = row.get(side.lower(), {}).get("symbol") if row and side in ("CE", "PE") else ""
    if not symbol:
        raise web.HTTPNotFound(text="Contract not available in saved chain")
    try:
        since = max(0, int(request.query.get("since") or 0))
    except ValueError as exc:
        raise web.HTTPBadRequest(text="Invalid since") from exc
    if collector.fyers and time.time() - collector.last_history_fetch.get(symbol, 0) > 300:
        collector.history_wakeup.set()
    start = max(int(time.time()) - HISTORY_LOOKBACK_DAYS * 86400, since)
    if symbol in (SPOT, collector.future_symbol):
        cached = collector.recent_candles(symbol)
        stored = cached[bisect.bisect_left(cached, start, key=lambda row: row["time"]):]
    else:
        stored = await asyncio.to_thread(collector.store.candles, symbol, start)
    bars = [bar for bar in stored if is_market_candle_time(int(bar["time"]))]
    return json_response({"symbol": symbol, "candles": collector.overlay_pending(symbol, bars, start),
                          "since": since or None,
                          "historyComplete": collector.store.meta(f"history_deep_audit:{symbol}") is not None,
                          "asOf": int(time.time())})


async def gex_session(request):
    expiry = request.query.get("expiry", "")
    chain = collector.chains.get(expiry) or await asyncio.to_thread(collector.store.latest_chain, expiry)
    if not chain:
        raise web.HTTPNotFound(text="Expiry has no saved chain")
    points = await asyncio.to_thread(collector.store.gex_session, expiry, chain["observedAt"])
    session_start, session_end = session_bounds(chain["observedAt"])
    return json_response({"expiry": expiry, "points": points,
                          "observedAt": chain["observedAt"],
                          "sessionStart": session_start, "sessionEnd": session_end})


TAPE_PAST_CACHE = 12          # past-day tapes kept in memory (they no longer change)
TAPE_PAST_TTL = 1800          # seconds; a later history audit can still correct old minutes


def tape_dates(expiry: str) -> list[str]:
    """Navigable dates for the tape: the selected expiry's own week (see tape.tape_window)."""
    cache = collector.__dict__.setdefault("tape_known", {"at": 0.0, "expiries": []})
    if time.monotonic() - cache["at"] > 600:
        cache["expiries"], cache["at"] = collector.store.known_expiries(), time.monotonic()
    saved = collector.store.saved_dates(expiry, int(time.time()) - 14 * 86400)
    return tape_window(expiry, datetime.fromtimestamp(time.time(), IST).date(), saved, cache["expiries"])


def tape_symbols(chain: dict) -> list[str]:
    """Option symbols for ATM ±10 (rows ±5, broad-spike counts ±10) plus the spot index."""
    return [row[side]["symbol"] for row in strikes_around(chain, BROAD_STRIKES)
            for side in ("ce", "pe") if row[side].get("symbol")] + [SPOT]


async def tape(request):
    """Strike × time tape for ATM ±5 strikes of one expiry (spikes counted over ±10), plus spot."""
    expiry = request.query.get("expiry", "") or collector.expiry
    try:
        minutes = int(request.query.get("tf", "5"))
    except ValueError as exc:
        raise web.HTTPBadRequest(text="Invalid timeframe") from exc
    if minutes not in (5, 15):
        raise web.HTTPBadRequest(text="Timeframe must be 5 or 15 minutes")
    chain = collector.chains.get(expiry) or await asyncio.to_thread(collector.store.latest_chain, expiry)
    if not chain:
        raise web.HTTPNotFound(text="Expiry has no saved chain")
    dates = await asyncio.to_thread(tape_dates, expiry)
    latest_start, latest_end = session_bounds(chain["observedAt"])
    latest_day = datetime.fromtimestamp(latest_start, IST).date().isoformat()
    if latest_day not in dates:
        dates = sorted(set(dates) | {latest_day})
    requested = request.query.get("date") or latest_day
    if requested not in dates:
        raise web.HTTPBadRequest(text="Date outside this expiry's tape window")
    past = requested != latest_day
    if past:
        key = (expiry, requested, minutes)
        store = collector.__dict__.setdefault("tape_past", {})
        hit = store.get(key)
        if hit and time.monotonic() - hit[0] < TAPE_PAST_TTL:
            return json_response({**hit[1], "dates": dates})
        noon = int(datetime.fromisoformat(requested).replace(hour=12, tzinfo=IST).timestamp())
        start, end = session_bounds(noon)
        day_chain = await asyncio.to_thread(collector.store.session_snapshot, expiry, start, end, True)
        if not day_chain:
            raise web.HTTPNotFound(text="No saved chain for that date")
        series = await asyncio.to_thread(collector.store.session_oi_compact, expiry, start, end)
        symbols = tape_symbols(day_chain)
        candles = await asyncio.to_thread(collector.store.candles_between, symbols, start, end + 60)
        payload = await asyncio.to_thread(build_tape, day_chain, candles, series, start, end, minutes,
                                          spot_symbol=SPOT)
        payload.update(date=requested, past=True)
        store[key] = (time.monotonic(), payload)
        while len(store) > TAPE_PAST_CACHE:
            store.pop(min(store, key=lambda item: store[item][0]))
        return json_response({**payload, "dates": dates})
    start, end = latest_start, latest_end
    cache = collector.__dict__.setdefault("tape_oi", {})
    entry = cache.get(expiry)
    if entry is None or entry["start"] != start:
        entry = {"start": start, "series": [], "last": -1}
        cache[expiry] = entry
    fresh = await asyncio.to_thread(collector.store.session_oi_compact, expiry, start, end, entry["last"])
    if fresh:
        entry["series"].extend(fresh)
        entry["last"] = fresh[-1][0]
    symbols = tape_symbols(chain)
    candles = await asyncio.to_thread(collector.store.candles_between, symbols, start, end + 60)
    for symbol in candles:
        candles[symbol] = collector.overlay_pending(symbol, candles[symbol], start, end)
    payload = await asyncio.to_thread(build_tape, chain, candles, entry["series"], start,
                                      int(time.time()), minutes, spot_symbol=SPOT)
    payload.update(date=latest_day, past=False, dates=dates)
    return json_response(payload)


async def straddle(request):
    """Rolling ATM straddle and its VWAP through the latest session of one expiry."""
    expiry = request.query.get("expiry", "") or collector.expiry
    chain = collector.chains.get(expiry) or await asyncio.to_thread(collector.store.latest_chain, expiry)
    if not chain:
        raise web.HTTPNotFound(text="Expiry has no saved chain")
    start, end = session_bounds(chain["observedAt"])
    symbols = tape_symbols(chain)
    candles = await asyncio.to_thread(collector.store.candles_between, symbols, start, end)
    for symbol in candles:
        candles[symbol] = collector.overlay_pending(symbol, candles[symbol], start, end)
    payload = await asyncio.to_thread(rolling_straddle, chain, candles, SPOT, start, end)
    return json_response({**payload, "expiry": expiry, "observedAt": chain["observedAt"]})


# Market profile ---------------------------------------------------------------
PROFILE_ROWS = (5, 10, 20, 25)
PROFILE_DAYS = (5, 7, 10)
PROFILE_LOOKBACK = 20            # sessions read for untested POCs and poor highs/lows
PROFILE_CACHE_SECONDS = 900      # a history audit can still fill a past minute; re-read completed days after this


def profile_bars(day: int, mode: str, candles: dict[str, list[dict]]) -> tuple[list[dict], list[dict], str | None]:
    """(price bars, price-aligned futures volume bars, front contract) for one session."""
    spot = [bar for bar in candles.get(SPOT, []) if is_session_time(bar["time"])]
    contracts = {symbol: [bar for bar in candles.get(symbol, []) if is_session_time(bar["time"])] for symbol in mp.future_candidates(day)}
    contract = mp.front_contract(contracts)
    future = contracts.get(contract, []) if contract else []
    if mode == "spot":
        return spot, mp.shift_to_spot(future, spot), contract
    return future, future, contract


def profile_session(day: int, mode: str, row: int, candles: dict[str, list[dict]], live: bool) -> dict | None:
    """One session's profile from its saved (and, today, pending) candles; None when there is no data."""
    price, volume, contract = profile_bars(day, mode, candles)
    if not price:
        return None
    start = mp.session_open(day)
    return {**mp.build_day(price, volume, row, start), "kind": "day", "span": 1, "day": day,
            "date": mp.day_date(day).isoformat(), "start": start, "contract": contract, "live": live}


def parse_profile_layout(query) -> tuple[list[list[str]], dict[str, str]]:
    """merge=d1,d2;d3,d4,d5 (groups of ISO dates) and split=d1:G,d2:C (a date and the first letter of its second part)."""
    merges, splits = [], {}
    for group in filter(None, (query.get("merge") or "").split(";")):
        dates = group.split(",")
        if len(dates) < 2 or len(dates) > 10:
            raise ValueError("merge")
        for item in dates:
            datetime.strptime(item, "%Y-%m-%d")
        merges.append(dates)
    for item in filter(None, (query.get("split") or "").split(",")):
        date, _, letter = item.partition(":")
        datetime.strptime(date, "%Y-%m-%d")
        if letter not in mp.LETTERS[1:]:
            raise ValueError("split")
        splits[date] = letter
    return merges, splits


def apply_profile_layout(shown: list[dict], merges, splits, mode: str, row: int, read_candles, memo=None) -> tuple[list[dict], list[str]]:
    """The columns to draw: merged groups become one composite, split sessions two parts; anything invalid is noted and drawn as is.

    memo(key, live, build) may cache what build() returns for columns made of completed sessions only."""
    memo = memo or (lambda key, live, build: build())
    index = {session["date"]: i for i, session in enumerate(shown)}
    notes, group_at, merged = [], {}, set()
    for dates in merges:
        positions = [index.get(date) for date in dates]
        if None in positions:
            continue                                                  # not all drawn (paged away): draw the days apart
        if positions != list(range(positions[0], positions[0] + len(positions))):
            notes.append(f"Merge {dates[0]}…{dates[-1]} skipped: the sessions are not next to each other")
            continue
        days = [shown[i] for i in positions]
        if mode == "futures" and len({day["contract"] for day in days}) > 1:
            notes.append(f"Merge {dates[0]}…{dates[-1]} skipped in futures mode: it crosses a contract rollover")
            continue
        if merged & set(positions):
            continue
        group_at[positions[0]] = days
        merged.update(positions)
    entries, i = [], 0
    while i < len(shown):
        if i in group_at:
            days = group_at[i]

            def composite(days=days):
                price, volume = [], []
                for day in days:
                    day_price, day_volume, _ = profile_bars(day["day"], mode, read_candles(day["day"]))
                    price += day_price
                    volume += day_volume
                return {**mp.build_day(price, volume, row, days[0]["start"]), "kind": "composite", "span": len(days),
                        "dates": [day["date"] for day in days], "date": days[0]["date"], "dateEnd": days[-1]["date"],
                        "starts": [day["start"] for day in days], "day": days[-1]["day"], "start": days[0]["start"],
                        "contract": days[-1]["contract"], "live": any(day["live"] for day in days),
                        "ibHigh": None, "ibLow": None}
            entries.append(memo(("merge", mode, row, tuple(day["day"] for day in days)), any(day["live"] for day in days), composite))
            i += len(days)
            continue
        session = shown[i]
        letter = splits.get(session["date"])
        parts = []
        if letter:
            def split(session=session, letter=letter):
                price, volume, _ = profile_bars(session["day"], mode, read_candles(session["day"]))
                pieces = list(zip(mp.split_bars(price, session["start"], letter), mp.split_bars(volume, session["start"], letter), mp.part_label(letter)))
                if not all(piece[0] for piece in pieces):
                    return []
                built = [{**mp.build_day(part_price, part_volume, row, session["start"]), "kind": "part", "span": 1, "part": label,
                          "splitAt": letter, "date": session["date"], "day": session["day"], "start": session["start"],
                          "contract": session["contract"], "live": session["live"] and label.endswith("M")}
                         for part_price, part_volume, label in pieces]
                built[1]["ibHigh"] = built[1]["ibLow"] = None                # the first hour belongs to the first part
                return built
            parts = memo(("split", mode, row, session["day"], letter), session["live"], split)
            if parts:
                parts[0]["rollover"] = session.get("rollover", False)
        entries += parts or [session]
        i += 1
    return entries, notes


async def market_profile(request):
    """Split market profile: the last sessions (oldest first), key levels and the previous month's range."""
    query = request.query
    mode = query.get("mode", "spot")
    try:
        row, days = int(query.get("row", 10)), int(query.get("days", 7))
        before = mp.day_number(datetime.strptime(query["before"], "%Y-%m-%d").date()) if query.get("before") else None
        merges, splits = parse_profile_layout(query)
    except ValueError as exc:
        raise web.HTTPBadRequest(text="Invalid profile request") from exc
    if mode not in ("spot", "futures") or row not in PROFILE_ROWS or days not in PROFILE_DAYS:
        raise web.HTTPBadRequest(text="Invalid profile request")
    now = time.time()
    today = (int(now) + mp.IST_OFFSET) // 86400
    last_day = min(today, before - 1) if before is not None else today
    store = collector.store
    cache = collector.__dict__.setdefault("profile_cache", {})
    first = await asyncio.to_thread(store.first_candle_time, SPOT)
    if first is None:
        return json_response({"mode": mode, "row": row, "days": days, "sessions": [], "entries": [], "layoutNotes": [],
                              "levels": [], "month": None, "spot": None, "hasEarlier": False, "asOf": int(now)})
    earliest = (int(first) + mp.IST_OFFSET) // 86400
    # Today folds in minutes not saved yet (on the event loop); past sessions are read in a worker thread and cached.
    today_session, today_candles = None, None
    today_open = mp.session_open(today)
    if last_day == today and mp.is_weekday_day(today) and now >= today_open:
        candles = await asyncio.to_thread(store.candles_between, [SPOT] + mp.future_candidates(today), today_open, today_open + session_minutes(today_open) * 60)
        today_candles = {symbol: collector.overlay_pending(symbol, bars, today_open, today_open + session_minutes(today_open) * 60) for symbol, bars in candles.items()}
        today_session = await asyncio.to_thread(profile_session, today, mode, row, today_candles, now < today_open + session_minutes(today_open) * 60 + 600)
    month_start, month_end, month_name = mp.previous_month(last_day)

    def load(day):
        if day == today:
            return today_session
        key = (mode, row, day)
        hit = cache.get(key)
        if hit and now - hit[0] < PROFILE_CACHE_SECONDS:
            return hit[1]
        start = mp.session_open(day)
        session = profile_session(day, mode, row, store.candles_between([SPOT] + mp.future_candidates(day), start, start + session_minutes(start) * 60), False)
        cache[key] = (now, session)
        return session

    sessions = await asyncio.to_thread(mp.collect_sessions, load, last_day, max(days, PROFILE_LOOKBACK), earliest, month_start)
    previous_contract = None
    for session in sessions:
        session["rollover"] = previous_contract is not None and session["contract"] is not None and session["contract"] != previous_contract
        previous_contract = session["contract"] or previous_contract
    in_month = [session for session in sessions if month_start <= session["day"] <= month_end]
    month = {"label": month_name, "high": max(item["high"] for item in in_month), "low": min(item["low"] for item in in_month)} if in_month else None
    shown = sessions[-days:]
    spot = shown[-1]["close"] if shown else None
    levels = mp.key_levels(sessions[-PROFILE_LOOKBACK:], row, spot, month)

    # Merges and splits re-read only the sessions they touch (today from the candles already in hand).
    def read_candles(day):
        if day == today and today_candles is not None:
            return today_candles
        start = mp.session_open(day)
        return store.candles_between([SPOT] + mp.future_candidates(day), start, start + session_minutes(start) * 60)
    # Columns made of completed sessions are cached like the sessions themselves; one that includes today is rebuilt.
    def memo(key, live, build):
        covered = key[3] if isinstance(key[3], tuple) else (key[3],)
        if live or today in covered:
            return build()
        hit = cache.get(key)
        if hit and now - hit[0] < PROFILE_CACHE_SECONDS:
            return hit[1]
        value = build()
        cache[key] = (now, value)
        return value
    entries, notes = (await asyncio.to_thread(apply_profile_layout, shown, merges, splits, mode, row, read_candles, memo)
                      if merges or splits else (shown, []))
    return json_response({"mode": mode, "row": row, "days": days, "sessions": shown, "entries": entries, "layoutNotes": notes,
                          "levels": levels, "month": month, "spot": spot,
                          "hasEarlier": bool(shown) and shown[0]["day"] > earliest, "asOf": int(now)})

async def chain_session(request):
    """Straddle, expected move, ATM IV, PCR and max pain through the latest session."""
    expiry = request.query.get("expiry", "")
    chain = collector.chains.get(expiry) or await asyncio.to_thread(collector.store.latest_chain, expiry)
    if not chain:
        raise web.HTTPNotFound(text="Expiry has no saved chain")
    rows = await asyncio.to_thread(collector.store.chain_session, expiry, chain["observedAt"])
    session_start, session_end = session_bounds(chain["observedAt"])
    keys = ("observedAt", "spot", "atm", "straddle", "atmIv", "pcr", "nearOi", "maxPain", "maxCeOi", "maxPeOi", "future")
    points = [{("time" if key == "observedAt" else key): row.get(key) for key in keys} for row in rows]
    return json_response({"expiry": expiry, "points": points, "observedAt": chain["observedAt"],
                          "sessionStart": session_start, "sessionEnd": session_end,
                          "strikeOi": session_strike_oi(rows, chain)})


async def select_expiry(request):
    body = await request.json()
    expiry = body.get("expiry")
    if expiry not in collector.expiry_map:
        raise web.HTTPBadRequest(text="Expiry not available")
    collector.expiry = expiry
    collector.store.put_meta("selected_expiry", expiry)
    if collector.fyers:
        await collector.fetch_chain()
    return json_response(await collector.summary_async())


async def watch_contract(request):
    body = await request.json()
    expiry, side = body.get("expiry"), body.get("side")
    try:
        strike = int(body.get("strike"))
    except (TypeError, ValueError) as exc:
        raise web.HTTPBadRequest(text="Invalid strike") from exc
    chain = collector.chains.get(expiry) or collector.store.latest_chain(expiry)
    row = next((r for r in (chain or {}).get("rows", []) if r["strike"] == strike), None)
    symbol = row.get(side.lower(), {}).get("symbol") if row and side in ("CE", "PE") else ""
    if not symbol:
        raise web.HTTPNotFound(text="Contract unavailable")
    collector.watched.add(symbol)
    if symbol in collector.watch_order:
        collector.watch_order.remove(symbol)
    collector.watch_order.append(symbol)
    collector.store.put_meta("watched_symbols", json.dumps(collector.watch_order))
    collector.refresh_subscriptions()
    collector.history_wakeup.set()
    return web.json_response({"symbol": symbol})


async def setup_log(request):
    try:
        days = max(1, min(90, int(request.query.get("days", SIGNAL_LOOKBACK_DAYS))))
    except ValueError as exc:
        raise web.HTTPBadRequest(text="Invalid days") from exc
    return json_response(await asyncio.to_thread(collector.signal_log, days))


def clean_journal(body: dict) -> dict:
    """Validate one journal entry; the browser is trusted only for these fields."""
    def number(key, required=True, positive=True):
        value = body.get(key)
        if value in (None, ""):
            if required:
                raise ValueError(f"{key} is required")
            return None
        value = float(value)
        if not math.isfinite(value) or (positive and value <= 0):
            raise ValueError(f"{key} must be a positive number")
        return value
    side = body.get("side")
    if side not in ("CE", "PE"):
        raise ValueError("side must be CE or PE")
    entry = {"openedAt": int(number("openedAt")), "closedAt": int(number("closedAt", False) or 0) or None,
             "expiry": str(body.get("expiry") or "")[:20], "side": side, "strike": number("strike"),
             "qty": int(number("qty")), "entry": number("entry"), "exit": number("exit", False),
             "setup": str(body.get("setup") or "")[:40] or None, "note": str(body.get("note") or "")[:500],
             "withBias": body.get("withBias") if body.get("withBias") in ("with", "against", "none") else None}
    context = body.get("context")
    if isinstance(context, dict) and len(json.dumps(context)) <= 4000:
        entry["context"] = context
    if body.get("id") not in (None, ""):
        entry["id"] = int(body["id"])
    return entry


async def journal_list(request):
    return json_response({"entries": await asyncio.to_thread(collector.store.journal)})


async def journal_save(request):
    try:
        entry = clean_journal(await request.json())
    except (ValueError, TypeError) as exc:
        raise web.HTTPBadRequest(text=str(exc)) from exc
    try:
        entry_id = await asyncio.to_thread(collector.store.put_journal, entry)
    except KeyError as exc:
        raise web.HTTPNotFound(text="Journal entry not found") from exc
    return json_response({"id": entry_id})


async def journal_delete(request):
    try:
        entry_id = int((await request.json()).get("id"))
    except (TypeError, ValueError) as exc:
        raise web.HTTPBadRequest(text="Invalid id") from exc
    if not await asyncio.to_thread(collector.store.delete_journal, entry_id):
        raise web.HTTPNotFound(text="Journal entry not found")
    return json_response({"deleted": entry_id})


# Trading ------------------------------------------------------------------------
# Orders go through collector.desk (server/trading.py). Normal mode refuses every order action;
# Paper mode simulates FYERS locally. Live mode is never settable from here.
EXIT_PACE = 1 / 3          # seconds between the orders of one "exit all" (inside the order-rate cap)


async def _body(request) -> dict:
    try:
        body = await request.json()
    except (ValueError, TypeError) as exc:
        raise web.HTTPBadRequest(text="JSON body required") from exc
    if not isinstance(body, dict):
        raise web.HTTPBadRequest(text="JSON object required")
    return body


def trading_reply(payload: dict | None = None, status: int = 200):
    return json_response({**(payload or {}), "trading": collector.desk.snapshot()}, status=status)


def trading_error(exc: Exception):
    return trading_reply({"error": str(exc)}, status=400)


async def announce_trading():
    collector.trading_dirty = False
    await collector.broadcast({"type": "trading", "trading": collector.desk.snapshot()})


async def trading_state(request):
    return trading_reply()


async def trading_history(request):
    return json_response(await asyncio.to_thread(collector.desk.history))


async def trading_spec(request):
    symbol = request.query.get("symbol", "")
    spec = collector.contract_spec(symbol)
    if not spec:
        raise web.HTTPNotFound(text=f"No FYERS contract details for {symbol}")
    return json_response({"symbol": symbol, **spec, "maxQty": max_order_quantity(spec)})


async def trading_mode(request):
    mode = (await _body(request)).get("mode")
    try:
        collector.desk.set_mode(mode)
    except OrderRejected as exc:
        return trading_error(exc)
    collector.refresh_subscriptions()
    await announce_trading()
    return trading_reply()


async def trading_risk(request):
    try:
        collector.desk.update_settings(await _body(request))
    except OrderRejected as exc:
        return trading_error(exc)
    return trading_reply()


async def trading_kill(request):
    try:
        result = collector.desk.set_kill(bool((await _body(request)).get("on")))
    except OrderRejected as exc:
        return trading_error(exc)
    await announce_trading()
    return trading_reply(result)


async def order_place(request):
    try:
        order = collector.desk.place(await _body(request))
    except OrderRejected as exc:
        return trading_error(exc)
    return trading_reply({"order": order})


async def order_modify(request):
    body = await _body(request)
    try:
        order = collector.desk.modify(str(body.get("id") or ""), body)
    except OrderRejected as exc:
        return trading_error(exc)
    return trading_reply({"order": order})


async def order_chase(request):
    """Move a pending exit (a stuck stop-loss, say) to the bid or ask so it fills now."""
    body = await _body(request)
    try:
        order = collector.desk.chase(str(body.get("id") or ""))
    except OrderRejected as exc:
        return trading_error(exc)
    return trading_reply({"order": order})


async def live_arm(request):
    """The start lock: allow new live positions once the start-up check has been reviewed."""
    body = await _body(request)
    try:
        collector.desk.arm_live(bool(body.get("acknowledge")))
    except OrderRejected as exc:
        return trading_error(exc)
    return trading_reply()


async def live_recheck(request):
    """Check the public IP and read FYERS again, then redo the start-up check."""
    await collector.check_public_ip()
    if collector.desk.mode == "live":
        try:
            data = await asyncio.to_thread(collector.desk.broker.fetch)
            collector.desk.recheck_live(data)
        except Exception as exc:
            return trading_error(exc)
    return trading_reply()


async def position_protect(request):
    """Set, move or remove an open position's stop-loss and target ({symbol, productType, stopLoss?, target?})."""
    body = await _body(request)
    changes = {key: body[key] for key in ("stopLoss", "target") if key in body}
    try:
        result = collector.desk.protect(str(body.get("symbol") or ""), str(body.get("productType") or ""), changes)
    except OrderRejected as exc:
        return trading_error(exc)
    return trading_reply({"protection": result})


async def order_cancel(request):
    body = await _body(request)
    ids = [str(body["id"])] if body.get("id") else \
        [o["id"] for o in collector.desk.broker.orders() if o["status"] == 6] if body.get("all") else []
    if not ids:
        raise web.HTTPBadRequest(text="id or all required")
    done, errors = [], []
    for index, order_id in enumerate(ids):
        if index:
            await asyncio.sleep(EXIT_PACE)
        try:
            done.append(collector.desk.cancel(order_id)["id"])
        except OrderRejected as exc:
            errors.append(f"{order_id}: {exc}")
    return trading_reply({"cancelled": done, **({"error": "; ".join(errors)} if errors else {})},
                         status=400 if errors and not done else 200)


async def position_exit(request):
    """Close one position (symbol and productType) or all of them with limit orders at the bid/ask."""
    body = await _body(request)
    if not body.get("all") and not body.get("symbol"):
        raise web.HTTPBadRequest(text="symbol or all required")
    requests = collector.desk.exit_orders(None if body.get("all") else body.get("symbol"), body.get("productType"))
    if not requests:
        return trading_reply({"error": "No open position with a live price to exit"}, status=400)
    batch = str(body.get("clientId") or secrets.token_hex(6))[:40]
    placed, errors = [], []
    for index, order in enumerate(requests):
        if index:
            await asyncio.sleep(EXIT_PACE)
        try:
            placed.append(collector.desk.place({**order, "clientId": f"exit-{batch}-{order['symbol']}-{order['productType']}",
                                                "tag": "exit"}))
        except OrderRejected as exc:
            errors.append(f"{order['symbol']}: {exc}")
    return trading_reply({"orders": placed, **({"error": "; ".join(errors)} if errors else {})},
                         status=400 if errors and not placed else 200)


# Backtest -----------------------------------------------------------------------
# A separate, below-normal-priority process with a read-only database connection. It is
# refused during market hours (09:00–15:45 IST on weekdays) and stopped if the market opens.
BACKTEST_RESULT = LOCAL / "backtest-result.json"
BACKTEST_PROGRESS = LOCAL / "backtest-progress.json"


def backtest_blocked(now: float | None = None) -> str:
    local = datetime.fromtimestamp(now or time.time(), IST)
    minute = local.hour * 60 + local.minute
    if local.weekday() < 5 and 9 * 60 <= minute <= 15 * 60 + 45:
        return "Backtests run outside market hours (after 15:45 IST or before 09:00) so they cannot slow the live feed."
    return ""


def read_json(path: Path):
    with contextlib.suppress(OSError, ValueError):
        return json.loads(path.read_text(encoding="utf-8"))
    return None


async def watch_backtest(process):
    """Stop the backtest if the market opens; otherwise wait for it to finish."""
    while process.returncode is None:
        if backtest_blocked():
            LOG.info("stopping backtest: market hours")
            with contextlib.suppress(ProcessLookupError):
                process.terminate()
            BACKTEST_PROGRESS.write_text(json.dumps({"running": False, "error": "Stopped: market hours began."}), encoding="utf-8")
            break
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(process.wait(), 10)
    collector.backtest_process = None


async def backtest_status(request):
    process = getattr(collector, "backtest_process", None)
    progress = read_json(BACKTEST_PROGRESS) or {}
    # Polls while running pass result=0: the saved result can be large, so it is read only when asked.
    result = await asyncio.to_thread(read_json, BACKTEST_RESULT) if request.query.get("result") != "0" else None
    return json_response({"running": process is not None and process.returncode is None, "progress": progress,
                          "blocked": backtest_blocked(), "result": result})


async def backtest_start(request):
    reason = backtest_blocked()
    if reason:
        raise web.HTTPConflict(text=reason)
    process = getattr(collector, "backtest_process", None)
    if process is not None and process.returncode is None:
        raise web.HTTPConflict(text="A backtest is already running")
    try:
        days = max(5, min(120, int((await request.json()).get("days", 40))))
    except (TypeError, ValueError) as exc:
        raise web.HTTPBadRequest(text="Invalid days") from exc
    BACKTEST_PROGRESS.write_text(json.dumps({"running": True, "stage": "Starting", "done": 0, "total": days,
                                             "startedAt": int(time.time())}), encoding="utf-8")
    flags = getattr(subprocess, "BELOW_NORMAL_PRIORITY_CLASS", 0) if os.name == "nt" else 0
    process = await asyncio.create_subprocess_exec(
        sys.executable, str(ROOT / "server" / "backtest.py"), "--db", str(LOCAL / "terminal.sqlite3"),
        "--days", str(days), "--out", str(BACKTEST_RESULT), "--progress", str(BACKTEST_PROGRESS),
        cwd=str(ROOT), stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        **({"creationflags": flags} if flags else {}))
    if os.name != "nt":
        with contextlib.suppress(OSError):
            os.setpriority(os.PRIO_PROCESS, process.pid, 10)
    collector.backtest_process = process
    collector.tasks.append(asyncio.create_task(watch_backtest(process)))
    return json_response({"started": True, "days": days})


async def stream(request):
    ws = web.WebSocketResponse(heartbeat=20)
    await ws.prepare(request)
    collector.clients.add(ws)
    await ws.send_str(safe_dumps({"type": "snapshot", "state": await collector.summary_async()}))
    try:
        async for message in ws:
            if message.type == WSMsgType.ERROR:
                break
    finally:
        collector.clients.discard(ws)
    return ws


async def index(request):
    return web.FileResponse(ROOT / "dist" / "index.html")


async def news(request):
    return web.json_response(await request.app[NEWS_CACHE_KEY].snapshot())


async def backfill_summaries():
    with contextlib.suppress(Exception):
        created = await asyncio.to_thread(collector.store.ensure_recent_summaries)
        if created:
            LOG.info("created %d chain summaries for the latest saved session", created)


async def startup(app):
    collector.loop = asyncio.get_running_loop()
    collector.tasks.append(asyncio.create_task(collector.flush_loop()))
    collector.tasks.append(asyncio.create_task(collector.load_token()))
    collector.tasks.append(asyncio.create_task(backfill_summaries()))
    collector.tasks.append(asyncio.create_task(collector.load_specs()))
    if TRADING_CONFIG == "live":
        collector.tasks.append(asyncio.create_task(collector.ip_loop()))


async def shutdown(app):
    """Runs first on Ctrl+C. Browser live-update sockets never end on their own, and aiohttp
    waits for open handlers before exiting, so close them (and stop the loops) right away."""
    for task in collector.tasks + collector.feed_tasks + [getattr(collector, "analysis_task", None)]:
        if task is not None:
            task.cancel()
    process = getattr(collector, "backtest_process", None)
    if process is not None and process.returncode is None:
        with contextlib.suppress(ProcessLookupError):
            process.terminate()
    if collector.socket:
        with contextlib.suppress(Exception):
            collector.socket.close_connection()
    if getattr(collector, "order_socket", None) is not None:
        with contextlib.suppress(Exception):
            await asyncio.wait_for(asyncio.to_thread(collector.order_socket.close_connection), 3)
    clients = list(collector.clients)
    collector.clients.clear()
    for ws in clients:
        with contextlib.suppress(Exception):
            await asyncio.wait_for(ws.close(code=WSCloseCode.GOING_AWAY, message=b"server shutdown"), 2)


async def cleanup(app):
    for task in collector.tasks + collector.feed_tasks:
        task.cancel()
    if collector.socket:
        with contextlib.suppress(Exception):
            collector.socket.close_connection()


@web.middleware
async def revalidate_static(request, handler):
    """App files must be re-checked on every load (a cheap 304 when unchanged); otherwise the
    browser can keep running an old module such as tape.js after the files are updated."""
    response = await handler(request)
    if not request.path.startswith("/api/") and isinstance(response, web.StreamResponse):
        response.headers.setdefault("Cache-Control", "no-cache")
    return response


def make_app():
    app = web.Application(middlewares=[revalidate_static])
    app[NEWS_CACHE_KEY] = NewsCache()
    app.router.add_get("/api/state", state)
    app.router.add_get("/api/auth/start", auth_start)
    app.router.add_get("/api/auth/callback", auth_callback)
    app.router.add_get("/api/history", history)
    app.router.add_get("/api/gex-session", gex_session)
    app.router.add_get("/api/chain-session", chain_session)
    app.router.add_get("/api/tape", tape)
    app.router.add_get("/api/straddle", straddle)
    app.router.add_get("/api/profile", market_profile)
    app.router.add_get("/api/news", news)
    app.router.add_post("/api/selection", select_expiry)
    app.router.add_post("/api/watch", watch_contract)
    app.router.add_get("/api/setups/log", setup_log)
    app.router.add_get("/api/journal", journal_list)
    app.router.add_post("/api/journal", journal_save)
    app.router.add_post("/api/journal/delete", journal_delete)
    app.router.add_get("/api/backtest", backtest_status)
    app.router.add_post("/api/backtest", backtest_start)
    app.router.add_get("/api/trading", trading_state)
    app.router.add_get("/api/trading/history", trading_history)
    app.router.add_get("/api/trading/spec", trading_spec)
    app.router.add_post("/api/trading/mode", trading_mode)
    app.router.add_post("/api/trading/risk", trading_risk)
    app.router.add_post("/api/trading/kill", trading_kill)
    app.router.add_post("/api/orders", order_place)
    app.router.add_post("/api/orders/modify", order_modify)
    app.router.add_post("/api/orders/cancel", order_cancel)
    app.router.add_post("/api/orders/chase", order_chase)
    app.router.add_post("/api/positions/protect", position_protect)
    app.router.add_post("/api/trading/live/arm", live_arm)
    app.router.add_post("/api/trading/live/recheck", live_recheck)
    app.router.add_post("/api/positions/exit", position_exit)
    app.router.add_get("/api/stream", stream)
    app.router.add_get("/", index)
    app.router.add_static("/", ROOT / "dist")
    app.on_startup.append(startup)
    app.on_shutdown.append(shutdown)
    app.on_cleanup.append(cleanup)
    return app


def ensure_port_free(port: int, host: str = HOST):
    with socket.socket(socket.AF_INET6 if ":" in host else socket.AF_INET, socket.SOCK_STREAM) as probe:
        try:
            probe.bind((host, port))
        except OSError:
            raise SystemExit(f"Port {port} is already in use. Stop the existing Terminal service "
                             "or set TERMINAL_PORT to another port.") from None


if __name__ == "__main__":
    check_trading_config()
    LOCAL.mkdir(exist_ok=True)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s",
                        handlers=[logging.FileHandler(LOCAL / "terminal.log"), logging.StreamHandler()])
    ensure_port_free(PORT)
    # Short grace period: requests in flight get a few seconds, not aiohttp's default 60.
    web.run_app(make_app(), host=HOST, port=PORT, print=lambda line: LOG.info(line),
                shutdown_timeout=5)
