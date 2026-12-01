"""Major NIFTY indices for the Watchlist, from one batched FYERS quotes call.

These are read with the REST quotes endpoint (like breadth), not the market socket: they need no
candles or history, and a symbol FYERS does not recognise only leaves its own row blank instead
of disturbing the live chart feed.
"""

from __future__ import annotations

import math

# (FYERS symbol, display name). NIFTY 50 and India VIX are already on the Watchlist from the socket.
WATCH_INDICES = (
    ("NSE:NIFTYBANK-INDEX", "NIFTY Bank"),
    ("NSE:FINNIFTY-INDEX", "NIFTY Financial Services"),
    ("NSE:MIDCPNIFTY-INDEX", "NIFTY Midcap Select"),
    ("NSE:NIFTYNXT50-INDEX", "NIFTY Next 50"),
    ("NSE:NIFTYIT-INDEX", "NIFTY IT"),
    ("NSE:NIFTYAUTO-INDEX", "NIFTY Auto"),
    ("NSE:NIFTYPHARMA-INDEX", "NIFTY Pharma"),
    ("NSE:NIFTYFMCG-INDEX", "NIFTY FMCG"),
    ("NSE:NIFTYMETAL-INDEX", "NIFTY Metal"),
)


def _number(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def parse_index_quotes(response: dict, observed_at: int, indices=WATCH_INDICES) -> dict:
    """{"observedAt", "rows": [{symbol, name, ltp, change, changePercent, prevClose, high, low}], "missing": [...]}.

    Every configured index gets a row, in the configured order; one FYERS did not return (or rejected)
    has null values and is listed in "missing".
    """
    found = {}
    for item in response.get("d") or []:
        if not isinstance(item, dict) or item.get("s") != "ok":
            continue
        values = item.get("v") or {}
        symbol = item.get("n") or values.get("symbol")
        ltp = _number(values.get("lp"))
        if symbol and ltp is not None and ltp > 0:
            previous = _number(values.get("prev_close_price"))
            change = _number(values.get("ch"))
            percent = _number(values.get("chp"))
            if change is None and previous:
                change = ltp - previous
            if percent is None and previous:
                percent = (ltp / previous - 1) * 100
            found[symbol] = {"ltp": ltp, "change": change, "changePercent": percent, "prevClose": previous,
                             "high": _number(values.get("high_price")), "low": _number(values.get("low_price"))}
    rows, missing = [], []
    for symbol, name in indices:
        quote = found.get(symbol)
        if quote is None:
            missing.append(symbol)
        rows.append({"symbol": symbol, "name": name, **(quote or {"ltp": None, "change": None, "changePercent": None,
                                                                    "prevClose": None, "high": None, "low": None})})
    return {"observedAt": int(observed_at), "rows": rows, "missing": missing}
