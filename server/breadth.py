"""Equal-count NIFTY 50 breadth from an official roster and FYERS quotes."""

import csv
import io
import math
import re


NIFTY50_CSV_URL = "https://nsearchives.nseindia.com/content/indices/ind_nifty50list.csv"


def parse_constituents(csv_text: str) -> list[str]:
    rows = csv.DictReader(io.StringIO(csv_text.lstrip("\ufeff")))
    symbols = []
    for row in rows:
        symbol = (row.get("Symbol") or "").strip().upper()
        series = (row.get("Series") or "EQ").strip().upper()
        if not re.fullmatch(r"[A-Z0-9&.\-]+", symbol) or series != "EQ":
            raise ValueError("Invalid NIFTY 50 constituent CSV")
        symbols.append(f"NSE:{symbol}-EQ")
    if len(symbols) != 50 or len(set(symbols)) != 50:
        raise ValueError("NIFTY 50 constituent CSV must contain 50 unique EQ stocks")
    return symbols


def count_breadth(symbols: list[str], response: dict, observed_at: int) -> dict:
    requested = set(symbols)
    if len(requested) != 50:
        raise ValueError("Breadth requires a verified 50-stock roster")
    advances = declines = unchanged = 0
    seen = set()
    for item in response.get("d") or []:
        if not isinstance(item, dict) or item.get("s") != "ok":
            continue
        values = item.get("v") or {}
        symbol = item.get("n") or values.get("symbol")
        if symbol not in requested or symbol in seen:
            continue
        try:
            price = float(values.get("lp"))
            previous = float(values.get("prev_close_price"))
        except (TypeError, ValueError):
            continue
        if not math.isfinite(price) or not math.isfinite(previous) or price <= 0 or previous <= 0:
            continue
        seen.add(symbol)
        if price > previous:
            advances += 1
        elif price < previous:
            declines += 1
        else:
            unchanged += 1
    return {"advances": advances, "declines": declines, "unchanged": unchanged,
            "coverage": len(seen), "total": 50, "observedAt": int(observed_at)}
