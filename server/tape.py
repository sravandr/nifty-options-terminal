"""Strike × time option tape: bucketed premium, volume, VWAP and OI for strikes around ATM.

Pure functions over saved 1-minute candles and chain-snapshot OI; nothing here calls FYERS.
Spikes and setup labels are transparent heuristics, not trade signals.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta

from market_session import session_minutes

SPIKE_MULTIPLE = 2.0      # bucket volume vs the contract's average of earlier buckets
SPIKE_LOOKBACK = 20       # earlier non-empty buckets averaged
SPIKE_MIN_HISTORY = 5     # need this many earlier buckets before flagging a spike
BROAD_STRIKES = 10         # broad spikes are counted over ATM ±10 strikes; rows shown stay ±5


def strikes_around(chain: dict, count: int = 5) -> list[dict]:
    """The ATM row and `count` listed strikes on each side, in ascending strike order."""
    rows = sorted(chain.get("rows") or [], key=lambda row: row["strike"])
    if not rows:
        return []
    atm = chain.get("atm")
    index = min(range(len(rows)), key=lambda i: abs(rows[i]["strike"] - (atm if atm is not None else rows[len(rows) // 2]["strike"])))
    return rows[max(0, index - count): index + count + 1]


def _setup(price_change, oi_change):
    if not price_change or not oi_change:
        return None
    return ("LB" if price_change > 0 else "SB") if oi_change > 0 else ("SC" if price_change > 0 else "LU")


def bucket_series(minutes: list[dict], start: int, span: int, columns: int) -> list[list | None]:
    """[open, high, low, close, volume, vwap] per bucket; vwap is the session VWAP at the bucket's end."""
    cells: list[list | None] = [None] * columns
    weighted = traded = 0.0
    for bar in sorted(minutes, key=lambda item: item["time"]):
        t = int(bar["time"])
        if t < start or t >= start + session_minutes(start) * 60:
            continue
        index = (t - start) // span
        if index >= columns:
            continue
        high, low, close = float(bar["high"]), float(bar["low"]), float(bar["close"])
        volume = max(0.0, float(bar.get("volume") or 0))
        if volume > 0:
            weighted += (high + low + close) / 3 * volume
            traded += volume
        vwap = round(weighted / traded, 2) if traded > 0 else None
        cell = cells[index]
        if cell is None:
            cells[index] = [float(bar["open"]), high, low, close, volume, vwap]
        else:
            cell[1] = max(cell[1], high)
            cell[2] = min(cell[2], low)
            cell[3] = close
            cell[4] += volume
            cell[5] = vwap
    return cells


def build_side(minutes: list[dict], oi_points: list[tuple[int, float]], start: int, span: int,
               columns: int, previous_close: float | None = None) -> list[list | None]:
    """Cells: [open, high, low, close, volume, vwap, change, oi, oiChange, spike, setup].

    change compares the bucket close with the previous traded bucket's close (or the previous
    session's close for the first bucket). oi is the latest chain snapshot before the bucket
    ends; oiChange is its change over the bucket.
    """
    cells = bucket_series(minutes, start, span, columns)
    points = sorted(oi_points)
    pointer, known, last_close, history = 0, None, previous_close, []
    output: list[list | None] = []
    for index, cell in enumerate(cells):
        end = start + (index + 1) * span
        before = known
        while pointer < len(points) and points[pointer][0] < end:
            known = points[pointer][1]
            pointer += 1
        if cell is None:
            output.append(None)
            continue
        change = round(cell[3] - last_close, 2) if last_close else None
        oi_change = (known - before) if known is not None and before is not None else None
        prior = [value for value in history[-SPIKE_LOOKBACK:] if value > 0]
        spike = int(len(prior) >= SPIKE_MIN_HISTORY and cell[4] > 0 and
                    cell[4] >= SPIKE_MULTIPLE * sum(prior) / len(prior))
        output.append([round(cell[0], 2), round(cell[1], 2), round(cell[2], 2), round(cell[3], 2),
                       int(cell[4]) if float(cell[4]).is_integer() else cell[4], cell[5], change,
                       known, oi_change, spike, _setup(change, oi_change)])
        history.append(cell[4])
        last_close = cell[3]
    return output


def spike_flags(minutes: list[dict], start: int, span: int, columns: int) -> list[int | None]:
    """Per bucket: 1 spike, 0 traded without a spike, None no trades (same rule as build_side)."""
    flags: list[int | None] = []
    history: list[float] = []
    for cell in bucket_series(minutes, start, span, columns):
        if cell is None:
            flags.append(None)
            continue
        prior = [value for value in history[-SPIKE_LOOKBACK:] if value > 0]
        flags.append(int(len(prior) >= SPIKE_MIN_HISTORY and cell[4] > 0 and
                         cell[4] >= SPIKE_MULTIPLE * sum(prior) / len(prior)))
        history.append(cell[4])
    return flags


def spot_series(minutes: list[dict], start: int, span: int, columns: int) -> list[list | None]:
    """[open, high, low, close, change] per bucket; change is versus the previous bucket's close."""
    output: list[list | None] = []
    last_close = None
    for cell in bucket_series(minutes, start, span, columns):
        if cell is None:
            output.append(None)
            continue
        change = round(cell[3] - last_close, 2) if last_close else None
        output.append([round(cell[0], 2), round(cell[1], 2), round(cell[2], 2), round(cell[3], 2), change])
        last_close = cell[3]
    return output


def build_tape(chain: dict, candles: dict[str, list[dict]], oi_series: list[tuple[int, dict]],
               start: int, now: int, minutes: int = 5, count: int = 5, wide: int = BROAD_STRIKES,
               spot_symbol: str | None = None) -> dict:
    """oi_series: [(observed_at, {strike: (ce_oi, pe_oi)})] for this expiry's session.

    Rows cover ATM ±count. Broad-spike counts cover ATM ±wide (strikes with no saved candles
    simply do not count). spot_symbol's candles, when given, become a per-bucket spot row.
    """
    span = minutes * 60
    last = max([start] + [int(bar["time"]) for bars in candles.values() for bar in bars])
    horizon = min(max(now, last + 60), start + session_minutes(start) * 60)
    columns = max(1, -(-(horizon - start) // span))
    shown = {row["strike"] for row in strikes_around(chain, count)}
    broad = {side: {"spikes": [0] * columns, "traded": [0] * columns} for side in ("ce", "pe")}

    def tally(side: str, flags) -> None:
        counts = broad[side]
        for index, flag in enumerate(flags):
            if flag is not None:
                counts["traded"][index] += 1
                counts["spikes"][index] += flag

    rows = []
    for row in strikes_around(chain, max(count, wide)):
        if row["strike"] not in shown:
            for side in ("ce", "pe"):
                tally(side, spike_flags(candles.get(row[side].get("symbol") or "", []), start, span, columns))
            continue
        sides = {}
        for side, slot in (("ce", 0), ("pe", 1)):
            leg = row[side]
            symbol = leg.get("symbol") or ""
            points = [(t, values[row["strike"]][slot]) for t, values in oi_series if row["strike"] in values]
            change = leg.get("ltpChange")
            previous_close = leg["ltp"] - change if change is not None and leg.get("ltp") else None
            cells = build_side(candles.get(symbol, []), points, start, span, columns, previous_close)
            day_volume = sum(cell[4] for cell in cells if cell)
            sides[side] = {"symbol": symbol, "cells": cells, "volume": day_volume}
            tally(side, [None if cell is None else cell[9] for cell in cells])
        rows.append({"strike": row["strike"], **sides})
    spot = spot_series(candles.get(spot_symbol, []), start, span, columns) if spot_symbol else None
    return {"expiry": chain.get("expiry"), "atm": chain.get("atm"), "observedAt": chain.get("observedAt"),
            "sessionStart": start, "minutes": minutes, "columns": columns, "rows": rows,
            "broad": {"strikes": wide, **broad}, "spot": spot,
            "fields": ["open", "high", "low", "close", "volume", "vwap", "change", "oi", "oiChange", "spike", "setup"],
            "method": f"{minutes}-minute buckets from saved 1-minute candles. Spike: volume ≥ {SPIKE_MULTIPLE:g}× the "
                      f"average of the contract's previous {SPIKE_LOOKBACK} non-empty buckets (needs {SPIKE_MIN_HISTORY}). "
                      "OI is the latest 3-minute chain snapshot at the bucket's end. Setup: LB/SB/SC/LU from the bucket's "
                      "premium change and OI change. Heuristics, not signals."}


def _expiry_date(expiry: str) -> date | None:
    try:
        return datetime.strptime(expiry, "%d %b %Y").date()
    except (TypeError, ValueError):
        return None


def tape_window(expiry: str, today: date, saved: list[str], known_expiries: list[str]) -> list[str]:
    """Dates the tape may show for this expiry (oldest first, newest last).

    While the selected expiry is the front weekly (today is on or after the day following the
    previous expiry), every saved day of that week. Otherwise the latest saved day and the one
    before it. Days without saved chains are never offered.
    """
    expiry_day = _expiry_date(expiry)
    candidates = sorted(day for day in saved if day <= today.isoformat())
    if not candidates or expiry_day is None:
        return candidates[-1:]
    earlier = [d for d in (_expiry_date(name) for name in known_expiries) if d and d < expiry_day]
    previous = max(earlier) if earlier else expiry_day - timedelta(days=7)
    week_start = previous + timedelta(days=1)
    if today >= week_start:
        window = [day for day in candidates if day >= week_start.isoformat()]
        return window or candidates[-1:]
    return candidates[-2:]
