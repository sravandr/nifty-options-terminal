"""Rolling ATM straddle (ATM CE + ATM PE premium) through the session, with its session VWAP.

The ATM strike is re-picked each minute from the NIFTY spot close, so the line follows the
straddle a trader would actually look at. A straddle above its VWAP means premiums are
expanding (conditions favour option buyers); below it, premiums are decaying (favour sellers).
Pure function over saved 1-minute candles; nothing here calls FYERS.
"""

from __future__ import annotations

from market_session import is_session_time
from tape import BROAD_STRIKES, strikes_around


def rolling_straddle(chain: dict, candles: dict[str, list[dict]], spot_symbol: str, start: int, end: int) -> dict:
    """Points {time, atm, ce, pe, straddle, volume, vwap} for each session minute with spot and both legs priced.

    A leg that did not trade in a minute keeps its last price from earlier in the session and adds no
    volume. Minutes whose spot is outside the listed strikes, or before both legs have a price, are left
    out. VWAP weights each minute's straddle price by the combined CE + PE volume traded that minute.
    """
    legs = {row["strike"]: (row["ce"].get("symbol"), row["pe"].get("symbol"))
            for row in strikes_around(chain, BROAD_STRIKES) if row["ce"].get("symbol") and row["pe"].get("symbol")}
    strikes = sorted(legs)
    step = min((b - a for a, b in zip(strikes, strikes[1:]) if b > a), default=50)
    in_session = lambda bar: start <= int(bar["time"]) < end and is_session_time(int(bar["time"]))
    by_minute: dict[int, dict[str, dict]] = {}
    for symbol in {symbol for pair in legs.values() for symbol in pair}:
        for bar in candles.get(symbol) or []:
            if in_session(bar):
                by_minute.setdefault(int(bar["time"]), {})[symbol] = bar
    spot = sorted((bar for bar in candles.get(spot_symbol) or [] if in_session(bar)), key=lambda bar: bar["time"])
    last: dict[str, float] = {}
    traded = weighted = 0.0
    points, side, since = [], None, None
    pending = sorted(by_minute)
    cursor = 0
    for spot_bar in spot:
        minute = int(spot_bar["time"])
        # Carry each leg's latest price forward through every minute up to this one.
        while cursor < len(pending) and pending[cursor] <= minute:
            for symbol, bar in by_minute[pending[cursor]].items():
                last[symbol] = float(bar["close"])
            cursor += 1
        if not strikes:
            break
        price = float(spot_bar["close"])
        atm = min(strikes, key=lambda strike: (abs(strike - price), strike))
        if abs(atm - price) > step:
            continue
        ce_symbol, pe_symbol = legs[atm]
        if ce_symbol not in last or pe_symbol not in last:
            continue
        now = by_minute.get(minute, {})
        volume = sum(max(0.0, float((now.get(symbol) or {}).get("volume") or 0)) for symbol in (ce_symbol, pe_symbol))
        straddle = round(last[ce_symbol] + last[pe_symbol], 2)
        traded += volume
        weighted += straddle * volume
        vwap = round(weighted / traded, 2) if traded > 0 else None
        points.append({"time": minute, "atm": atm, "ce": last[ce_symbol], "pe": last[pe_symbol],
                       "straddle": straddle, "volume": volume, "vwap": vwap})
        if vwap is not None and straddle != vwap:
            current = "above" if straddle > vwap else "below"
            if current != side:
                side, since = current, minute
    latest = None
    if points:
        point = points[-1]
        latest = {**point, "side": side, "since": since}
    return {"points": points, "latest": latest, "sessionStart": start, "sessionEnd": end,
            "method": "ATM CE + ATM PE premium, with ATM re-picked each minute from the NIFTY spot close. "
                      "VWAP weights each minute's straddle by the CE + PE volume traded that minute; a leg "
                      "with no trade keeps its last price. Above VWAP, premiums are expanding (favours "
                      "buyers); below, they are decaying (favours sellers). A reading, not a signal."}
