"""Intraday option-buying setups evaluated from completed candles and the latest chain.

Pure functions: the collector calls evaluate_setups() once per completed minute, and the
same code can replay stored history later. Nothing here runs per tick. Every rule is a
transparent heuristic tuned for long options (needs a fast move, room to the next level,
and time before theta and the close); none is backtested.
"""
from __future__ import annotations

import math
from datetime import datetime
from zoneinfo import ZoneInfo

from analytics import FUTURE_LOOKBACK_DAYS, _completed, _daily_sessions, _ema, _number, volume_baseline
from market_session import minute_of_day as _minute_of_day, session_bounds, session_minutes

IST = ZoneInfo("Asia/Kolkata")
BUYER_START, BUYER_END = 9 * 60 + 20, 14 * 60 + 45   # avoid the first 5 minutes and the last 45
EXPIRY_DAY_END = 13 * 60 + 30                        # expiry-day afternoons: theta and gamma swamp entries
ORB_END = 11 * 60 + 30
SETUPS = (
    ("range_breakout", "Range breakout"),
    ("opening_range", "Opening range breakout"),
    ("trend_pullback", "Trend pullback"),
    ("level_reversal", "Key-level reversal"),
    ("momentum_burst", "Momentum burst"),
    ("gamma_breakdown", "Negative-gamma breakdown"),
)
NAMES = dict(SETUPS)


def _clock(timestamp: int) -> str:
    return datetime.fromtimestamp(timestamp, IST).strftime("%H:%M")


def _check(label: str, ok, detail: str = "") -> dict:
    return {"label": label, "ok": ok, "detail": detail}


def _result(key: str, state: str, side: str | None = None, checks=None, summary: str = "",
            at: int | None = None, level: dict | None = None, room: float | None = None,
            invalidation: float | None = None) -> dict:
    return {"key": key, "name": NAMES[key], "state": state, "side": side, "checks": checks or [],
            "summary": summary, "at": at, "level": level,
            "room": round(room, 1) if room is not None and math.isfinite(room) else None,
            "invalidation": round(invalidation, 2) if invalidation is not None else None}


def _vwap(future_today: list[dict]) -> float | None:
    volume = weighted = 0.0
    for bar in future_today:
        size = _number(bar.get("volume"))
        if size <= 0:
            continue
        typical = (_number(bar.get("high"), bar["close"]) + _number(bar.get("low"), bar["close"]) + _number(bar["close"])) / 3
        volume += size
        weighted += typical * size
    return weighted / volume if volume > 0 else None


def _factor_scores(direction: dict | None) -> dict:
    return {factor["key"]: factor.get("score") for factor in (direction or {}).get("factors") or []}


def build_levels(chain: dict | None, spot: float, extra: list[dict]) -> list[dict]:
    """Key levels: strike OI concentrations, GEX walls and flip, plus price levels passed in."""
    levels = [level for level in extra if level.get("price") and math.isfinite(level["price"])]
    if chain:
        rows = sorted(chain.get("rows") or [], key=lambda row: row["strike"])
        near = [row for row in rows if abs(row["strike"] - spot) <= 600]
        for side, kind in (("ce", "resistance"), ("pe", "support")):
            ranked = sorted((row for row in near if _number(row[side].get("oi")) > 0),
                            key=lambda row: _number(row[side].get("oi")), reverse=True)[:3]
            for rank, row in enumerate(ranked, 1):
                levels.append({"price": float(row["strike"]), "label": f"{side.upper()} OI #{rank} {row['strike']:,.0f}",
                               "kind": kind, "strike": row["strike"], "oiSide": side, "oi": _number(row[side].get("oi"))})
        # GEX walls and flip from a chain with poor IV coverage are not used as levels.
        tones = {item.get("tone"): item.get("value") for item in (chain.get("gex") or {}).get("levels") or []} \
            if _gex_trusted(chain) else {}
        for tone, label, kind in (("call", "Call GEX wall", "resistance"), ("put", "Put GEX wall", "support"),
                                  ("flip", "GEX flip", "pivot")):
            value = _number(tones.get(tone), float("nan"))
            if math.isfinite(value) and value > 0:
                levels.append({"price": value, "label": f"{label} {value:,.0f}", "kind": kind,
                               "strike": value if tone != "flip" else None,
                               "oiSide": "ce" if tone == "call" else "pe" if tone == "put" else None})
    # One entry per price: a strike that is both an OI level and a GEX wall keeps the OI label.
    unique = {}
    for level in levels:
        unique.setdefault(round(level["price"], 1), level)
    return sorted(unique.values(), key=lambda level: level["price"])


def _room(levels: list[dict], price: float, side: str, buffer: float) -> tuple[float, dict | None]:
    if side == "CE":
        ahead = [level for level in levels if level["price"] > price + buffer]
        target = min(ahead, key=lambda level: level["price"]) if ahead else None
        return (target["price"] - price if target else math.inf), target
    ahead = [level for level in levels if level["price"] < price - buffer]
    target = max(ahead, key=lambda level: level["price"]) if ahead else None
    return (price - target["price"] if target else math.inf), target


class Context:
    """Everything the rules read, built once per evaluation from completed bars only."""

    def __init__(self, spot_1m: list[dict], future_1m: list[dict], chain: dict | None,
                 direction: dict | None, now: int):
        self.now = now
        self.start, self.end = session_bounds(now)
        start = self.start
        in_session = lambda bar: start <= int(bar["time"]) < self.end and int(bar["time"]) + 60 <= now
        self.spot_today = [bar for bar in spot_1m if in_session(bar)]
        self.future_today = [bar for bar in future_1m if in_session(bar)]
        recent = [bar for bar in spot_1m if int(bar["time"]) >= start - 5 * 86400]
        self.five = [bar for bar in _completed(self.spot_today, 5, now)]
        history_five = _completed([bar for bar in recent if int(bar["time"]) + 60 <= now], 5, now)
        self.history_five = history_five
        # Average 5m bar range of the 20 bars before the latest: today's bars once there are 10,
        # so yesterday's afternoon does not set today's yardstick.
        today_ranges = [bar["high"] - bar["low"] for bar in self.five[:-1][-20:]]
        ranges = today_ranges if len(today_ranges) >= 10 else [bar["high"] - bar["low"] for bar in history_five[-21:-1]]
        self.bar_range = sum(ranges) / len(ranges) if len(ranges) >= 10 else None
        closes = [bar["close"] for bar in history_five]
        self.ema20 = _ema(closes, 20) if len(closes) >= 24 else None
        self.future_five = {bar["time"]: bar for bar in _completed(
            [bar for bar in future_1m if int(bar["time"]) >= start - FUTURE_LOOKBACK_DAYS * 86400], 5, now)}
        self.future_five_list = [self.future_five[key] for key in sorted(self.future_five)]
        self.spot = self.five[-1]["close"] if self.five else None
        prior = [day for day in _daily_sessions(recent, start) if day["date"] < datetime.fromtimestamp(start, IST).date()
                 and day["count"] >= 300]
        self.pdh, self.pdl = (prior[-1]["high"], prior[-1]["low"]) if prior else (None, None)
        opening = [bar for bar in self.spot_today if int(bar["time"]) < start + 15 * 60]
        self.or_high = max(_number(bar.get("high"), bar["close"]) for bar in opening) if len(opening) == 15 else None
        self.or_low = min(_number(bar.get("low"), bar["close"]) for bar in opening) if len(opening) == 15 else None
        vwap = _vwap(self.future_today)
        basis = None
        if self.future_today and self.spot_today:
            spot_close = {int(bar["time"]): bar["close"] for bar in self.spot_today[-5:]}
            for bar in reversed(self.future_today[-5:]):
                if int(bar["time"]) in spot_close:
                    basis = bar["close"] - spot_close[int(bar["time"])]
                    break
        self.vwap = vwap - basis if vwap is not None and basis is not None else None
        self.chain = chain
        self.scores = _factor_scores(direction)
        iv = _number(((chain or {}).get("analytics") or {}).get("atmIv"), 0)
        self.sigma30 = self.spot * iv / 100 * math.sqrt(30 / (252 * session_minutes(start))) if self.spot and iv > 0 else None
        try:
            expiry = datetime.strptime((chain or {}).get("expiry", ""), "%d %b %Y").date()
        except ValueError:
            expiry = None
        self.expiry_today = expiry == datetime.fromtimestamp(now, IST).date()
        extra = []
        for price, label, kind in ((self.pdh, "Previous day high", "resistance"), (self.pdl, "Previous day low", "support"),
                                   (self.or_high, "Opening range high", "resistance"), (self.or_low, "Opening range low", "support"),
                                   (self.vwap, "VWAP (spot-equivalent)", "pivot")):
            if price:
                extra.append({"price": float(price), "label": f"{label} {price:,.0f}", "kind": kind, "strike": None, "oiSide": None})
        self.levels = build_levels(chain, self.spot, extra) if self.spot else []
        self.oi_window = {row["strike"]: row for row in ((chain or {}).get("intraday") or {}).get("rows") or []}

    # Shared buyer filters ----------------------------------------------------
    def room_needed(self) -> float:
        if self.sigma30:
            return max(25.0, .75 * self.sigma30)
        return max(25.0, 2 * (self.bar_range or 15))

    def buffer(self) -> float:
        return max(self.spot * .0002, .15 * (self.bar_range or 10))

    def window_check(self, at: int) -> dict:
        minute = _minute_of_day(at)
        if self.expiry_today and minute > EXPIRY_DAY_END:
            return _check("Buyer time window", False, f"Expiry day after 13:30 IST ({_clock(at)}): theta and gamma dominate")
        ok = BUYER_START <= minute <= BUYER_END
        return _check("Buyer time window", ok, f"{_clock(at)} IST; entries 09:20–14:45{' (expiry day until 13:30)' if self.expiry_today else ''}")

    def room_check(self, price: float, side: str) -> tuple[dict, float]:
        room, target = _room(self.levels, price, side, self.buffer())
        need = self.room_needed()
        detail = (f"{room:.0f} pts to {target['label']}" if target else "No mapped level ahead") + f"; needs ≥ {need:.0f} (0.75 × 30m 1σ)"
        return _check("Room to next level", room >= need, detail), room

    def volume_ratio(self, time: int) -> float | None:
        return self._volume(time)[0]

    def _volume(self, time: int) -> tuple[float | None, str | None]:
        """(ratio, baseline label): the same baseline as the direction score's volume factor."""
        bar = self.future_five.get(time)
        if not bar or bar["volume"] <= 0:
            return None, None
        average, basis = volume_baseline(self.future_five_list, time, fallback_minimum=10)
        return (bar["volume"] / average, basis) if average else (None, None)

    def volume_check(self, time: int, minimum: float) -> dict:
        ratio, basis = self._volume(time)
        return _check(f"Futures volume ≥ {minimum:g}× average", None if ratio is None else ratio >= minimum,
                      "Needs saved futures 5m bars from earlier sessions" if ratio is None else f"{ratio:.2f}× {basis}")


def _ready(checks: list[dict]) -> bool:
    return all(check["ok"] is True for check in checks)


def _strong_close(bar: dict, side: str, share: float = .30) -> bool:
    span = bar["high"] - bar["low"]
    if span <= 0:
        return False
    position = (bar["close"] - bar["low"]) / span
    return position >= 1 - share if side == "CE" else position <= share


def _find_box(bars: list[dict], bar_range: float, spot: float) -> tuple[float, float, int] | None:
    """Longest run (6–24 bars, 30–120 min) ending at the last bar whose width stays compressed."""
    best = None
    limit = min(3 * bar_range, spot * .005)
    for count in range(6, min(24, len(bars)) + 1):
        window = bars[-count:]
        high, low = max(bar["high"] for bar in window), min(bar["low"] for bar in window)
        if high - low <= limit:
            best = (high, low, count)
        else:
            break
    return best


def range_breakout(ctx: Context) -> dict:
    key = "range_breakout"
    if not ctx.bar_range or len(ctx.five) < 7:
        return _result(key, "unavailable", summary="Needs 7 completed 5m bars today and 10 bars of range history")
    for lag in (0, 1):
        index = len(ctx.five) - 1 - lag
        bar, box = ctx.five[index], _find_box(ctx.five[:index], ctx.bar_range, ctx.spot)
        if not box:
            continue
        high, low, count = box
        width = high - low
        buffer = max(.1 * width, ctx.spot * .0002)
        direction = 1 if bar["close"] > high + buffer else -1 if bar["close"] < low - buffer else 0
        if not direction:
            continue
        side = "CE" if direction > 0 else "PE"
        edge = high if direction > 0 else low
        held = lag == 0 or direction * (ctx.five[-1]["close"] - edge) > 0
        if not held:
            continue
        span = bar["high"] - bar["low"]
        room_check, room = ctx.room_check(ctx.five[-1]["close"], side)
        checks = [
            _check("Consolidation ≥ 30 min", True, f"{count * 5} min box {low:,.1f}–{high:,.1f} ({width:.0f} pts ≤ 3 × {ctx.bar_range:.0f}-pt avg bar)"),
            _check("Close beyond box + buffer", True, f"{_clock(bar['time'] + 300)} close {bar['close']:,.1f}; buffer {buffer:.1f}" + (" · held next bar" if lag else "")),
            _check("Expansion bar ≥ 1.2 × avg range", span >= 1.2 * ctx.bar_range, f"{span:.0f} pts vs {ctx.bar_range:.0f}"),
            _check("Close near the bar's extreme", _strong_close(bar, side), "Top 30% for CE, bottom 30% for PE"),
            ctx.volume_check(bar["time"], 1.3),
            room_check,
            ctx.window_check(bar["time"] + 300),
        ]
        return _result(key, "ready" if _ready(checks) else "watch", side, checks,
                       f"{count * 5}-min range broke {'up' if direction > 0 else 'down'} at {_clock(bar['time'] + 300)}",
                       bar["time"] + 300, {"price": edge, "label": f"Box {'high' if direction > 0 else 'low'} {edge:,.1f}"},
                       room, low if direction > 0 else high)
    box = _find_box(ctx.five, ctx.bar_range, ctx.spot)
    if box:
        high, low, count = box
        close, width = ctx.five[-1]["close"], high - low
        side = "CE" if close >= high - .25 * width else "PE" if close <= low + .25 * width else None
        return _result(key, "forming", side, [
            _check("Consolidation ≥ 30 min", True, f"{count * 5} min box {low:,.1f}–{high:,.1f} ({width:.0f} pts)"),
            _check("Close beyond box + buffer", False, f"Last close {close:,.1f}")],
            f"Compressed {count * 5}-min range; watching {low:,.0f} / {high:,.0f}", ctx.five[-1]["time"] + 300,
            {"price": high if side != "PE" else low, "label": "Box edge"})
    return _result(key, "off", summary="No compressed 30-minute range")


def opening_range(ctx: Context) -> dict:
    key = "opening_range"
    if ctx.or_high is None or not ctx.five:
        return _result(key, "unavailable", summary="Needs all 09:15–09:29 spot minutes and a completed 5m bar")
    high, low = ctx.or_high, ctx.or_low
    width = high - low
    buffer = max(width * .05, ctx.spot * .0001)
    after = [bar for bar in ctx.five if bar["time"] >= ctx.start + 15 * 60]
    if not after:
        return _result(key, "off", summary="Waiting for the first 5m close after 09:30")
    side_of = lambda bar: 1 if bar["close"] > high + buffer else -1 if bar["close"] < low - buffer else 0
    first = next((index for index, bar in enumerate(after) if side_of(bar)), None)
    latest = after[-1]
    if first is None or side_of(latest) == 0:
        close = latest["close"]
        side = "CE" if close >= high - .2 * width else "PE" if close <= low + .2 * width else None
        state = "forming" if side and _minute_of_day(latest["time"] + 300) <= ORB_END else "off"
        return _result(key, state, side, [], f"Opening range {low:,.0f}–{high:,.0f} ({width:.0f} pts)",
                       latest["time"] + 300, {"price": high if side != "PE" else low, "label": "Opening range edge"})
    direction = side_of(after[first])
    side = "CE" if direction > 0 else "PE"
    fresh = len(after) - 1 - first <= 1 and side_of(latest) == direction
    bar = after[first]
    held = len(after) - 1 - first == 1 and side_of(after[first + 1]) == direction
    ratio = ctx.volume_ratio(bar["time"])
    vwap_score = ctx.scores.get("vwap")
    room_check, room = ctx.room_check(latest["close"], side)
    checks = [
        _check("Opening range ≤ 0.6% of spot", width <= ctx.spot * .006, f"{low:,.1f}–{high:,.1f} ({width:.0f} pts)"),
        _check("First break in the last 2 bars", fresh, f"First close beyond at {_clock(bar['time'] + 300)}"),
        _check("Held 2 closes or volume ≥ 1.5×", held or (ratio is not None and ratio >= 1.5),
               f"{'held' if held else 'not yet held'}; volume {('%.2f×' % ratio) if ratio is not None else '—'}"),
        _check("VWAP side agrees", None if vwap_score is None else (vwap_score >= 4 if direction > 0 else vwap_score <= 2),
               f"W = {vwap_score if vwap_score is not None else '—'}"),
        room_check,
        _check("Before 11:30 IST", _minute_of_day(latest["time"] + 300) <= ORB_END, f"{_clock(latest['time'] + 300)} IST"),
        ctx.window_check(latest["time"] + 300),
    ]
    edge = high if direction > 0 else low
    return _result(key, "ready" if _ready(checks) else "watch" if fresh else "off", side, checks,
                   f"Opening range broke {'up' if direction > 0 else 'down'} at {_clock(bar['time'] + 300)}",
                   latest["time"] + 300, {"price": edge, "label": f"Opening range {'high' if direction > 0 else 'low'} {edge:,.1f}"},
                   room, low if direction > 0 else high)


def trend_pullback(ctx: Context) -> dict:
    key = "trend_pullback"
    trend, vwap_score, expansion = ctx.scores.get("trend"), ctx.scores.get("vwap"), ctx.scores.get("expansion")
    if trend is None or vwap_score is None or len(ctx.five) < 5 or not ctx.bar_range:
        return _result(key, "unavailable", summary="Needs trend (T) and VWAP (W) factors and 5 completed 5m bars")
    side = "CE" if trend >= 4 and vwap_score >= 4 else "PE" if trend <= 2 and vwap_score <= 2 else None
    if not side:
        return _result(key, "off", summary=f"No aligned trend (T {trend}, W {vwap_score})")
    supports = [value for value in (ctx.vwap, ctx.ema20) if value]
    if not supports:
        return _result(key, "unavailable", side, summary="Needs VWAP or the 5m 20 EMA")
    sign = 1 if side == "CE" else -1
    # The dynamic level nearest the trend side: the higher of VWAP/EMA in an uptrend, the lower in a downtrend.
    support = max(supports) if side == "CE" else min(supports)
    tolerance = max(ctx.spot * .0004, .25 * ctx.bar_range)
    pullback = ctx.five[-5:-1]
    touched = any((bar["low"] - support if side == "CE" else support - bar["high"]) <= tolerance for bar in pullback)
    intact = all(sign * (bar["close"] - support) > -tolerance for bar in pullback)
    latest, previous = ctx.five[-1], ctx.five[-2]
    resumed = (latest["close"] > previous["high"] and latest["close"] > latest["open"]) if side == "CE" else \
              (latest["close"] < previous["low"] and latest["close"] < latest["open"])
    room_check, room = ctx.room_check(latest["close"], side)
    checks = [
        _check("Trend and VWAP aligned", True, f"T {trend}, W {vwap_score}"),
        _check("Pulled back to VWAP / 20 EMA", touched, f"Level {support:,.1f}; tolerance {tolerance:.0f} pts"),
        _check("Structure held (no close through)", intact, "Last 4 completed 5m closes"),
        _check("Resumption bar", resumed, f"{_clock(latest['time'] + 300)} close {latest['close']:,.1f} vs prior {'high' if side == 'CE' else 'low'}"),
        _check("Expansion not opposing", None if expansion is None else (expansion >= 3 if side == "CE" else expansion <= 3),
               f"O = {expansion if expansion is not None else '—'}"),
        room_check,
        ctx.window_check(latest["time"] + 300),
    ]
    state = "ready" if _ready(checks) else "forming" if touched and intact else "watch"
    return _result(key, state, side, checks, f"{'Up' if side == 'CE' else 'Down'}trend pullback to {support:,.0f}",
                   latest["time"] + 300, {"price": support, "label": "VWAP / 20 EMA"}, room, support - sign * tolerance)


def level_reversal(ctx: Context) -> dict:
    key = "level_reversal"
    if len(ctx.five) < 4 or not ctx.bar_range or not ctx.levels:
        return _result(key, "unavailable", summary="Needs 4 completed 5m bars and mapped levels")
    proximity = max(ctx.spot * .0003, .2 * ctx.bar_range)
    pierce = max(ctx.spot * .001, .5 * ctx.bar_range)
    buffer = ctx.buffer()
    recent, latest = ctx.five[-3:], ctx.five[-1]
    before = ctx.five[-4]["close"]   # where price came from: a reversal approaches the level from the other side
    span = latest["high"] - latest["low"]
    candidates = []
    for level in ctx.levels:
        price = level["price"]
        if level["kind"] in ("resistance", "pivot"):
            high = max(bar["high"] for bar in recent)
            if before <= price - buffer and price - proximity <= high <= price + pierce and latest["close"] <= price - buffer:
                candidates.append(("PE", level, high))
        if level["kind"] in ("support", "pivot"):
            low = min(bar["low"] for bar in recent)
            if before >= price + buffer and price - pierce <= low <= price + proximity and latest["close"] >= price + buffer:
                candidates.append(("CE", level, low))
    if not candidates:
        near = [level for level in ctx.levels if abs(level["price"] - latest["close"]) <= 2 * proximity + buffer]
        if near:
            level = min(near, key=lambda item: abs(item["price"] - latest["close"]))
            side = "PE" if level["price"] >= latest["close"] else "CE"
            return _result(key, "forming", side, [], f"Testing {level['label']}", latest["time"] + 300, level)
        return _result(key, "off", summary="No key level tested in the last 15 minutes")
    # Prefer strike levels (OI) and then the level closest to the extreme that touched it.
    side, level, extreme = min(candidates, key=lambda item: (item[1].get("strike") is None, abs(item[2] - item[1]["price"])))
    if span > 0:
        wick = (latest["high"] - max(latest["open"], latest["close"])) if side == "PE" else (min(latest["open"], latest["close"]) - latest["low"])
        rejection = wick / span >= .4 or (latest["close"] < ctx.five[-2]["low"] if side == "PE" else latest["close"] > ctx.five[-2]["high"])
    else:
        rejection = False
    strike = level.get("strike")
    defended = None
    detail = "Not a strike level"
    if strike:
        nearest = min(ctx.oi_window, key=lambda value: abs(value - strike)) if ctx.oi_window else None
        row = ctx.oi_window.get(nearest) if nearest is not None and abs(nearest - strike) <= 50 else None
        change = row.get("ceWindow" if side == "PE" else "peWindow") if row else None
        defended = None if change is None else change > 0
        detail = "No intraday OI window yet" if change is None else f"{'CE' if side == 'PE' else 'PE'} OI at {nearest:,.0f} {change:+,.0f} over ~30 min"
    trend = ctx.scores.get("trend")
    room_check, room = ctx.room_check(latest["close"], side)
    checks = [
        _check("Tested a key level", True, f"{level['label']}; {'high' if side == 'PE' else 'low'} {extreme:,.1f}"),
        _check("Closed back away", True, f"{_clock(latest['time'] + 300)} close {latest['close']:,.1f}"),
        _check("Rejection bar", rejection, "Wick ≥ 40% of the bar or close beyond the prior bar"),
        _check("Writers defending the strike", defended, detail),
        _check("Not against a strong trend", None if trend is None else (trend < 5 if side == "PE" else trend > 1), f"T = {trend if trend is not None else '—'}"),
        room_check,
        ctx.window_check(latest["time"] + 300),
    ]
    invalid = level["price"] + (pierce if side == "PE" else -pierce)
    return _result(key, "ready" if _ready(checks) else "watch", side, checks,
                   f"{'Rejected' if side == 'PE' else 'Held'} {level['label']}", latest["time"] + 300, level, room, invalid)


def momentum_burst(ctx: Context) -> dict:
    key = "momentum_burst"
    if len(ctx.five) < 2 or not ctx.bar_range:
        return _result(key, "unavailable", summary="Needs completed 5m bars and range history")
    bar = ctx.five[-1]
    span = bar["high"] - bar["low"]
    if span < 2 * ctx.bar_range:
        return _result(key, "off", summary=f"Last 5m bar {span:.0f} pts; needs ≥ {2 * ctx.bar_range:.0f}")
    side = "CE" if bar["close"] > bar["open"] else "PE"
    expansion = ctx.scores.get("expansion")
    room_check, room = ctx.room_check(bar["close"], side)
    checks = [
        _check("Bar range ≥ 2 × average", True, f"{span:.0f} pts vs {ctx.bar_range:.0f}"),
        _check("Close in the bar's outer 25%", _strong_close(bar, side, .25), f"Close {bar['close']:,.1f}"),
        ctx.volume_check(bar["time"], 2.0),
        _check("Expansion factor agrees", None if expansion is None else (expansion >= 3.5 if side == "CE" else expansion <= 2.5), f"O = {expansion if expansion is not None else '—'}"),
        room_check,
        ctx.window_check(bar["time"] + 300),
    ]
    return _result(key, "ready" if _ready(checks) else "watch", side, checks,
                   f"{span:.0f}-pt {'up' if side == 'CE' else 'down'} bar at {_clock(bar['time'] + 300)}",
                   bar["time"] + 300, None, room, bar["low"] if side == "CE" else bar["high"])


def _net_gamma_at(chain: dict | None, price: float) -> float | None:
    curve = (chain or {}).get("gex", {}).get("curve") or []
    points = sorted((point["spot"], point["net"]) for point in curve if "spot" in point and "net" in point)
    for (x0, y0), (x1, y1) in zip(points, points[1:]):
        if x0 <= price <= x1:
            return y0 + (y1 - y0) * (price - x0) / (x1 - x0 or 1)
    return None


def _regime_check(gex: dict) -> dict:
    ratio = gex["netToGross"]
    return _check("Net gamma large enough to matter", gex.get("regime") != "mixed",
                  f"Net/gross {ratio * 100:.1f}%" + (" (under 10%: calls and puts largely offset)"
                                                     if gex.get("regime") == "mixed" else ""))


def _gex_trusted(chain: dict | None) -> bool:
    """False only when the chain carries a coverage verdict and it failed. Chains without one
    (backtests over summaries saved before coverage existed) are not judged."""
    coverage = ((chain or {}).get("gex") or {}).get("coverage")
    return not coverage or coverage.get("ok") is not False


def gamma_breakdown(ctx: Context) -> dict:
    key = "gamma_breakdown"
    gex = (ctx.chain or {}).get("gex") or {}
    flip = _number(gex.get("flip"), float("nan"))
    if not math.isfinite(flip) or len(ctx.five) < 3:
        return _result(key, "unavailable", summary="Needs a modeled GEX flip and 3 completed 5m bars")
    if not _gex_trusted(ctx.chain):
        pct = gex["coverage"].get("pct")
        return _result(key, "unavailable", summary=(
            f"GEX coverage {pct:.1f}% is under {gex['coverage'].get('minPct', 98):.0f}%: flip not trusted"
            if pct is not None else "GEX coverage unknown: flip not trusted"))
    buffer = ctx.buffer()
    latest = ctx.five[-1]
    level = {"price": flip, "label": f"GEX flip {flip:,.0f}"}
    above_before = any(bar["close"] >= flip for bar in ctx.five[-7:-1])
    if latest["close"] >= flip:
        state = "forming" if latest["close"] - flip <= 2 * buffer + .5 * (ctx.bar_range or 0) else "off"
        return _result(key, state, "PE" if state == "forming" else None, [],
                       f"Spot {latest['close'] - flip:+.0f} pts from the flip", latest["time"] + 300, level)
    crossed = above_before and latest["close"] < flip - buffer
    if not crossed:
        return _result(key, "off", summary="Below the flip without a fresh cross")
    net = _net_gamma_at(ctx.chain, latest["close"])
    room_check, room = ctx.room_check(latest["close"], "PE")
    checks = [
        _check("Crossed below the GEX flip", True, f"{_clock(latest['time'] + 300)} close {latest['close']:,.1f} vs flip {flip:,.1f}"),
        _check("Modeled net gamma negative here", None if net is None else net < 0, "Moves tend to extend below the flip" if net is None or net < 0 else "Curve not negative at spot"),
        *([_regime_check(gex)] if gex.get("netToGross") is not None else []),
        ctx.volume_check(latest["time"], 1.2),
        room_check,
        ctx.window_check(latest["time"] + 300),
    ]
    return _result(key, "ready" if _ready(checks) else "watch", "PE", checks, f"Broke below GEX flip {flip:,.0f}",
                   latest["time"] + 300, level, room, flip + buffer)


RULES = (range_breakout, opening_range, trend_pullback, level_reversal, momentum_burst, gamma_breakdown)


def evaluate_setups(spot_1m: list[dict], future_1m: list[dict], chain: dict | None,
                    direction: dict | None, now: int) -> dict:
    """All setups for the current session. Outside the session every setup is 'off'."""
    ctx = Context(spot_1m, future_1m, chain, direction, now)
    if not ctx.five or now - (ctx.five[-1]["time"] + 300) > 7 * 60:
        return {"at": now, "fresh": False, "setups": [_result(key, "unavailable", summary="Waiting for fresh completed 5m spot bars")
                                                       for key, _ in SETUPS], "levels": []}
    results = []
    for rule in RULES:
        try:
            results.append(rule(ctx))
        except (ValueError, ZeroDivisionError, KeyError, TypeError) as exc:   # one bad rule never hides the rest
            results.append(_result(rule.__name__, "unavailable", summary=f"Rule error: {exc}"))
    levels = [{key: level.get(key) for key in ("price", "label", "kind", "strike")} for level in ctx.levels
              if abs(level["price"] - ctx.spot) <= 400]
    return {"at": ctx.five[-1]["time"] + 300, "fresh": True, "spot": ctx.spot, "roomNeeded": round(ctx.room_needed(), 1),
            "barRange": round(ctx.bar_range, 1) if ctx.bar_range else None, "setups": results, "levels": levels}


# Forward test -------------------------------------------------------------------
def signal_outcome(signal: dict, spot_bars: list[dict], option_bars: dict[str, list[dict]], now: int) -> dict:
    """What happened 15 and 30 minutes after a signal: NIFTY points in the signal's favour and
    the option premium path (entry = premium at the signal). Complete once 30 minutes have passed."""
    fired, sign = int(signal["firedAt"]), 1 if signal["side"] == "CE" else -1
    horizon = fired + 30 * 60

    def at(bars, minutes):
        target = fired + minutes * 60 - 60      # the 1m bar that closes at fired + minutes
        value = next((bar["close"] for bar in bars if int(bar["time"]) == target), None)
        if value is None:
            earlier = [bar for bar in bars if target - 180 <= int(bar["time"]) <= target]
            value = earlier[-1]["close"] if earlier else None
        return value

    window = [bar for bar in spot_bars if fired <= int(bar["time"]) < horizon]
    entry_spot = signal.get("spot")
    result = {"complete": now >= horizon + 60}
    if entry_spot and window:
        result["spot15"] = round(sign * (at(spot_bars, 15) - entry_spot), 1) if at(spot_bars, 15) is not None else None
        result["spot30"] = round(sign * (at(spot_bars, 30) - entry_spot), 1) if at(spot_bars, 30) is not None else None
        best = max(bar["high"] for bar in window) if sign > 0 else min(bar["low"] for bar in window)
        worst = min(bar["low"] for bar in window) if sign > 0 else max(bar["high"] for bar in window)
        result["spotMfe"] = round(sign * (best - entry_spot), 1)
        result["spotMae"] = round(sign * (worst - entry_spot), 1)
    options = {}
    for leg in signal.get("legs") or []:
        bars, entry = option_bars.get(leg["symbol"]) or [], leg.get("premium")
        path = [bar for bar in bars if fired <= int(bar["time"]) < horizon]
        if not entry or entry <= 0 or not path:
            continue
        p15, p30 = at(bars, 15), at(bars, 30)
        options[leg["role"]] = {
            "strike": leg["strike"], "entry": entry,
            "p15": None if p15 is None else round((p15 / entry - 1) * 100, 1),
            "p30": None if p30 is None else round((p30 / entry - 1) * 100, 1),
            "mfe": round((max(bar["high"] for bar in path) / entry - 1) * 100, 1),
            "mae": round((min(bar["low"] for bar in path) / entry - 1) * 100, 1)}
    result["options"] = options
    return result


def summarize_signals(signals: list[dict]) -> list[dict]:
    """Per-setup forward-test summary from finished outcomes (ATM leg premium, NIFTY points)."""
    groups: dict[str, dict] = {}
    for signal in signals:
        group = groups.setdefault(signal["setup"], {"setup": signal["setup"], "name": signal.get("name") or NAMES.get(signal["setup"], signal["setup"]),
                                                     "signals": 0, "complete": 0, "p15": [], "p30": [], "mfe": [], "mae": [], "spot30": []})
        group["signals"] += 1
        outcome = signal.get("outcome") or {}
        if not outcome.get("complete"):
            continue
        group["complete"] += 1
        atm = (outcome.get("options") or {}).get("atm") or {}
        for key in ("p15", "p30", "mfe", "mae"):
            if atm.get(key) is not None:
                group[key].append(atm[key])
        if outcome.get("spot30") is not None:
            group["spot30"].append(outcome["spot30"])
    mean = lambda values: round(sum(values) / len(values), 1) if values else None
    result = []
    for group in groups.values():
        p15 = group["p15"]
        result.append({"setup": group["setup"], "name": group["name"], "signals": group["signals"], "complete": group["complete"],
                       "win15": round(100 * sum(1 for value in p15 if value > 0) / len(p15)) if p15 else None,
                       "avgP15": mean(p15), "avgP30": mean(group["p30"]), "avgMfe": mean(group["mfe"]),
                       "avgMae": mean(group["mae"]), "avgSpot30": mean(group["spot30"])})
    order = [key for key, _ in SETUPS]
    return sorted(result, key=lambda item: order.index(item["setup"]) if item["setup"] in order else 99)
