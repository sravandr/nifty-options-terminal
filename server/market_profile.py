"""Market profile: TPO letters per half hour, volume at price, value area and profile structure.

Pure functions over saved 1-minute candles. One session (09:15-15:45 IST; 15:40 before 7 Dec 2026) has 13 periods,
A (09:15) to M (15:15-15:45, which includes the closing auction). Prices are bucketed into rows
of `row` points; a row is labelled by its lower bound, so row 25,750 covers 25,750-25,759.99.

Volume always comes from NIFTY futures (the index itself has no traded volume). In spot mode the
futures bars are moved onto spot prices by each minute's basis (futures close - spot close).
"""

from __future__ import annotations

import math
from datetime import date, timedelta

from market_session import IST_OFFSET, OPEN_MINUTE

LETTERS = "ABCDEFGHIJKLM"
PERIOD = 30 * 60
VALUE_AREA = .70
MONTHS = ("JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC")


def session_open(day: int) -> int:
    """09:15 IST on IST day number `day`."""
    return day * 86400 - IST_OFFSET + OPEN_MINUTE * 60


def day_date(day: int) -> date:
    return date(1970, 1, 1) + timedelta(days=day)


def day_number(when: date) -> int:
    return (when - date(1970, 1, 1)).days


def previous_month(day: int) -> tuple[int, int, str]:
    """(first day, last day, short name) of the calendar month before the one containing `day`."""
    first_this = day_date(day).replace(day=1)
    last = first_this - timedelta(days=1)
    return day_number(last.replace(day=1)), day_number(last), last.strftime("%b")


def is_weekday_day(day: int) -> bool:
    return day_date(day).weekday() < 5


def future_candidates(day: int) -> list[str]:
    """The NIFTY monthly futures that can be the front contract on `day`: this month's and next month's."""
    current = day_date(day)
    following = (current.replace(day=1) + timedelta(days=32)).replace(day=1)
    return [f"NSE:NIFTY{when.year % 100:02d}{MONTHS[when.month - 1]}FUT" for when in (current, following)]


def front_contract(bars_by_symbol: dict[str, list[dict]]) -> str | None:
    """The contract that traded the most volume that day (the front month, including around rollover)."""
    totals = {symbol: sum(bar.get("volume") or 0 for bar in bars) for symbol, bars in bars_by_symbol.items() if bars}
    totals = {symbol: total for symbol, total in totals.items() if total > 0}
    return max(totals, key=totals.get) if totals else None


def shift_to_spot(future: list[dict], spot: list[dict]) -> list[dict]:
    """Futures bars moved onto spot prices by each minute's basis; a minute without a spot bar uses the last basis."""
    spot_close = {bar["time"]: bar["close"] for bar in spot}
    basis = next((bar["close"] - spot_close[bar["time"]] for bar in future if bar["time"] in spot_close), None)
    if basis is None:
        return []
    shifted = []
    for bar in future:
        if bar["time"] in spot_close:
            basis = bar["close"] - spot_close[bar["time"]]
        shifted.append({"time": bar["time"], "open": bar["open"] - basis, "high": bar["high"] - basis,
                        "low": bar["low"] - basis, "close": bar["close"] - basis, "volume": bar.get("volume") or 0})
    return shifted


def _bucket(price: float, row: int) -> int:
    return int(math.floor(price / row) * row)


def _developing_poc(tpo: dict[int, set[tuple[int, int]]], price_bars: list[dict], row: int) -> list[list]:
    """[letter, POC] after each period: the POC from that period's letters and all before, ties to the row nearest
    the middle of the range so far (the session rule), so the last step is the session POC. Empty for a composite,
    whose sessions reuse the letters."""
    periods = sorted({period for held in tpo.values() for period in held})
    if len({opened for opened, _ in periods}) != 1:
        return []
    extremes: dict[tuple[int, int], tuple[float, float]] = {}
    for bar in price_bars:
        opened = _bar_open(bar["time"])
        key = (opened, _period(bar["time"], opened))
        high, low = extremes.get(key, (bar["high"], bar["low"]))
        extremes[key] = (max(high, bar["high"]), min(low, bar["low"]))
    counts: dict[int, int] = {}
    path, high, low = [], float("-inf"), float("inf")
    for period in periods:
        for price, held in tpo.items():
            if period in held:
                counts[price] = counts.get(price, 0) + 1
        high, low = max(high, extremes[period][0]), min(low, extremes[period][1])
        best = max(counts.values())
        path.append([LETTERS[period[1]], _nearest_middle([price for price, count in counts.items() if count == best], (high + low) / 2, row)])
    return path


def _nearest_middle(candidates: list[int], middle: float, row: int) -> int:
    return min(candidates, key=lambda price: (abs(price + row / 2 - middle), price))


def _value_area(counts: dict[int, int], prices: list[int], poc: int) -> tuple[int, int]:
    """70% of TPOs around the POC, adding the larger of the next two rows above or below each step."""
    total, index = sum(counts.values()), prices.index(poc)
    low = high = index
    inside = counts[poc]
    while inside < VALUE_AREA * total and (low > 0 or high < len(prices) - 1):
        above = sum(counts[prices[i]] for i in range(high + 1, min(high + 3, len(prices))))
        below = sum(counts[prices[i]] for i in range(max(low - 2, 0), low))
        if high < len(prices) - 1 and (above >= below or low == 0):
            step = min(2, len(prices) - 1 - high)
            inside += above
            high += step
        else:
            step = min(2, low)
            inside += below
            low -= step
    return prices[low], prices[high]


def _runs(prices: list[int], row: int) -> list[dict]:
    """Consecutive rows (ascending) as {"from", "to"} zones."""
    runs = []
    for price in prices:
        if runs and price - runs[-1]["to"] == row:
            runs[-1]["to"] = price
        else:
            runs.append({"from": price, "to": price})
    return runs


def _bar_open(time: float) -> int:
    """09:15 IST on the day of `time`."""
    return session_open((int(time) + IST_OFFSET) // 86400)


def _period(time: float, opened: int) -> int:
    return min(max(int(time - opened) // PERIOD, 0), len(LETTERS) - 1)


def split_bars(bars: list[dict], start: int, letter: str) -> tuple[list[dict], list[dict]]:
    """A session's bars before the half hour `letter` and from it on."""
    cut = start + LETTERS.index(letter) * PERIOD
    return [bar for bar in bars if bar["time"] < cut], [bar for bar in bars if bar["time"] >= cut]


def part_label(letter: str) -> tuple[str, str]:
    """Labels for the two parts of a split at `letter`: ("A–F", "G–M"), or ("A", "B–M")."""
    index = LETTERS.index(letter)
    first = LETTERS[0] if index == 1 else f"{LETTERS[0]}–{LETTERS[index - 1]}"
    return first, f"{letter}–{LETTERS[-1]}"


def build_day(price_bars: list[dict], volume_bars: list[dict], row: int, start: int) -> dict:
    """A profile from 1-minute price bars and (already price-aligned) futures volume bars.

    Usually one session. Bars from several sessions make a composite: each session's letters count
    separately (two sessions' A periods are two TPOs), and the VWAP runs on from the first session.
    """
    tpo: dict[int, set[tuple[int, int]]] = {}
    for bar in price_bars:
        opened = _bar_open(bar["time"])
        period = (opened, _period(bar["time"], opened))
        for price in range(_bucket(bar["low"], row), _bucket(bar["high"], row) + 1, row):
            tpo.setdefault(price, set()).add(period)
    volume: dict[int, float] = {}
    for bar in volume_bars:
        rows = range(_bucket(bar["low"], row), _bucket(bar["high"], row) + 1, row)
        share = (bar.get("volume") or 0) / len(rows)
        for price in rows:
            volume[price] = volume.get(price, 0) + share
    prices = sorted(tpo)
    counts = {price: len(tpo[price]) for price in prices}
    high, low = max(bar["high"] for bar in price_bars), min(bar["low"] for bar in price_bars)
    middle = (high + low) / 2
    best = max(counts.values())
    poc = _nearest_middle([price for price in prices if counts[price] == best], middle, row)
    val, vah = _value_area(counts, prices, poc)
    poc_path = _developing_poc(tpo, price_bars, row)
    traded = {price: amount for price, amount in volume.items() if amount > 0}
    vpoc = _nearest_middle([price for price, amount in traded.items() if amount == max(traded.values())], middle, row) if traded else None
    # Structure: tails are 2+ single-letter rows at an extreme; a poor extreme has 2+ letters at the very edge.
    tails, tail_rows = [], set()
    for side, ordered in (("high", prices[::-1]), ("low", prices)):
        run = []
        for price in ordered:
            if counts[price] != 1:
                break
            run.append(price)
        if len(run) >= 2 and len(run) < len(prices):
            tails.append({"side": side, "from": min(run), "to": max(run)})
            tail_rows.update(run)
    poor = {"high": counts[prices[-1]] >= 2, "low": counts[prices[0]] >= 2}
    singles = [zone for zone in _runs([price for price in prices if counts[price] == 1 and price not in tail_rows], row)
               if zone["to"] > zone["from"]]
    # Session VWAP from the volume bars, sampled at each 5-minute bucket.
    vwap, total_value, total_volume, samples = [], 0.0, 0.0, {}
    for bar in volume_bars:
        amount = bar.get("volume") or 0
        if amount <= 0:
            continue
        total_value += (bar["high"] + bar["low"] + bar["close"]) / 3 * amount
        total_volume += amount
        opened = _bar_open(bar["time"])
        samples[opened + (int(bar["time"] - opened) // 300) * 300] = round(total_value / total_volume, 2)
    vwap = [[moment, value] for moment, value in sorted(samples.items())]
    ib = [bar for bar in price_bars if bar["time"] < start + 2 * PERIOD]
    return {
        "rows": [{"price": price, "tpo": "".join(LETTERS[p] for _, p in sorted(tpo[price])), "volume": round(volume.get(price, 0))}
                 for price in reversed(prices)],
        "open": price_bars[0]["open"], "close": price_bars[-1]["close"], "high": high, "low": low,
        "poc": poc, "vah": vah, "val": val, "vpoc": vpoc, "pocPath": poc_path,
        "ibHigh": max(bar["high"] for bar in ib) if ib else None, "ibLow": min(bar["low"] for bar in ib) if ib else None,
        "tails": tails, "poor": poor, "singles": singles, "vwap": vwap,
        "minutes": len(price_bars), "totalVolume": round(sum(volume.values())),
        "periods": _period(price_bars[-1]["time"], _bar_open(price_bars[-1]["time"])) + 1,
    }


def collect_sessions(load_day, last_day: int, count: int, earliest_day: int, until_day: int | None = None) -> list[dict]:
    """Sessions ending on `last_day`, oldest first: at least `count` of them, and back to `until_day` when given.

    `load_day(day)` returns a session or None (a holiday or a day without data). Nothing before `earliest_day` is read.
    """
    sessions, day = [], last_day
    while (len(sessions) < count or (until_day is not None and day >= until_day)) and day >= earliest_day:
        if is_weekday_day(day):
            session = load_day(day)
            if session is not None:
                sessions.append(session)
        day -= 1
    return sessions[::-1]


def _touched(session: dict, price: float, row: int) -> bool:
    return session["low"] < price + row and session["high"] >= price


def key_levels(sessions: list[dict], row: int, spot: float | None, month: dict | None = None) -> list[dict]:
    """Levels for the table and chart: today's developing profile, yesterday's, untested POCs and poor extremes."""
    if not sessions:
        return []
    levels = []

    def add(price, label, kind):
        if price is not None:
            levels.append({"price": price, "label": label, "kind": kind,
                           "distance": round(price - spot, 2) if spot is not None else None})
    latest = sessions[-1]
    name = "Today" if latest.get("live") else latest.get("date", "Latest")
    add(latest.get("poc"), f"{name} POC", "POC")
    add(latest.get("vah"), f"{name} VAH", "VAH")
    add(latest.get("val"), f"{name} VAL", "VAL")
    add(latest.get("ibHigh"), f"{name} IB high", "IB high")
    add(latest.get("ibLow"), f"{name} IB low", "IB low")
    if len(sessions) > 1:
        previous = sessions[-2]
        add(previous["high"], "Previous day high", "Previous day high")
        add(previous["low"], "Previous day low", "Previous day low")
        add(previous.get("poc"), "Previous day POC", "Previous day POC")
        add(previous.get("vah"), "Previous day VAH", "Previous day VAH")
        add(previous.get("val"), "Previous day VAL", "Previous day VAL")
    for index, session in enumerate(sessions[:-1]):
        later = sessions[index + 1:]
        if index < len(sessions) - 2 and session.get("poc") is not None and not any(_touched(item, session["poc"], row) for item in later):
            add(session["poc"], f"{session['date']} POC", "Naked POC")
        if session["poor"].get("high") and not any(item["high"] > session["high"] for item in later):
            add(session["high"], f"{session['date']} poor high", "Poor high")
        if session["poor"].get("low") and not any(item["low"] < session["low"] for item in later):
            add(session["low"], f"{session['date']} poor low", "Poor low")
    for session in sessions[-2:]:
        for zone in session.get("singles") or []:
            add(zone["from"], f"{session.get('date')} single prints {zone['from']:,}-{zone['to'] + row:,}", "Single prints")
    if month:
        add(month.get("high"), f"{month.get('label', 'Previous month')} high", "Month high")
        add(month.get("low"), f"{month.get('label', 'Previous month')} low", "Month low")
    return sorted(levels, key=lambda item: -item["price"])
