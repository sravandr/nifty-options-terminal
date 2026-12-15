"""Replay stored sessions through the live setup rules (server/setups.py).

Runs as its own low-priority process, started from the Strategies page outside market hours.
It opens the database read-only, so it never blocks the collector's writes.

    python server/backtest.py --days 40 --out .local/backtest-result.json --progress .local/backtest-progress.json

Approximations versus the live run (also written into the result):
- Chains come from the saved per-snapshot summaries (OI for ATM ± 20 strikes, GEX walls, flip, ATM IV),
  not full chains. The ~30-minute OI change per strike is the difference between two summaries.
- The modeled GEX curve is not stored: net gamma is taken as negative below the flip, positive above.
- The futures contract for a day is the stored NIFTY future with the most bars that day.
- Setups are evaluated at each 5-minute bar close (live evaluates every minute, but every rule
  reads completed 5m bars, so the triggers are the same).
"""
from __future__ import annotations

import argparse
import bisect
import json
import sqlite3
import sys
import time
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parent))

from analytics import FUTURE_LOOKBACK_DAYS, directional_meter  # noqa: E402
from market_session import IST_OFFSET, OPEN_MINUTE, close_minute, close_seconds_sql, minute_of_day, session_minutes  # noqa: E402
from setups import evaluate_setups, signal_outcome, summarize_signals  # noqa: E402
from store import decode_payload  # noqa: E402

IST = ZoneInfo("Asia/Kolkata")
SPOT = "NSE:NIFTY50-INDEX"
COOLDOWN = 20 * 60
FIELDS = ("time", "open", "high", "low", "close", "volume")
MONTHS = ("JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC")
APPROXIMATIONS = [
    "Chains are rebuilt from saved snapshot summaries (OI for ATM ± 20 strikes, GEX walls and flip, ATM IV).",
    "The 30-minute OI change per strike is the difference between two saved summaries about 30 minutes apart.",
    "Net gamma is taken as negative below the GEX flip and positive above it; the modeled curve is not stored.",
    "The futures contract for each day is the stored NIFTY future with the most bars that day.",
    "Signals use the current rule thresholds; option outcomes need saved 1-minute candles for that contract.",
]


def connect(path: Path) -> sqlite3.Connection:
    return sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True, timeout=30)


def candles(db, symbol: str, start: int, end: int) -> list[dict]:
    # Session candles only (09:15 to the day's close, see market_session): rows saved outside it by earlier versions are skipped.
    rows = db.execute("SELECT time,open,high,low,close,volume FROM candles WHERE symbol=? AND time>=? AND time<? "
                      f"AND (time+?)%86400 >= ? AND (time+?)%86400 < {close_seconds_sql('time')} ORDER BY time",
                      (symbol, start, end, IST_OFFSET, OPEN_MINUTE * 60, IST_OFFSET)).fetchall()
    return [dict(zip(FIELDS, row)) for row in rows]


def session_days(spot: list[dict], days: int, today: date) -> list[date]:
    counts: dict[date, int] = {}
    for bar in spot:
        local = datetime.fromtimestamp(bar["time"], IST)
        if OPEN_MINUTE <= minute_of_day(bar["time"]) < close_minute(bar["time"]):
            counts[local.date()] = counts.get(local.date(), 0) + 1
    return [day for day in sorted(counts) if counts[day] >= 300 and day < today][-days:]


def future_symbols(first: date, last: date) -> list[str]:
    symbols, month = [], date(first.year, first.month, 1)
    while month <= date(last.year, last.month, 1) + timedelta(days=62):
        symbols.append(f"NSE:NIFTY{month.year % 100:02d}{MONTHS[month.month - 1]}FUT")
        month = date(month.year + (month.month // 12), month.month % 12 + 1, 1)
    return symbols


def day_bounds(day: date) -> tuple[int, int]:
    start = int(datetime(day.year, day.month, day.day, 9, 15, tzinfo=IST).timestamp())
    return start, start + session_minutes(start) * 60


def expiry_date(expiry: str) -> date | None:
    try:
        return datetime.strptime(expiry, "%d %b %Y").date()
    except ValueError:
        return None


def summaries_for_day(db, expiries: list[str], day: date) -> tuple[str | None, list[dict]]:
    """The nearest expiry on or after the day that has saved summaries during that session."""
    start, end = day_bounds(day)
    for expiry in expiries:
        when = expiry_date(expiry)
        if when is None or when < day:
            continue
        rows = db.execute("SELECT data FROM chain_summary WHERE expiry=? AND observed_at>=? AND observed_at<=? ORDER BY observed_at",
                          (expiry, start - 600, end)).fetchall()
        if len(rows) >= 10:
            return expiry, [json.loads(raw) for (raw,) in rows]
    return None, []


def symbol_map(db, expiry: str, day: date) -> dict:
    start, end = day_bounds(day)
    row = db.execute("SELECT payload FROM chain_snapshots WHERE expiry=? AND observed_at>=? AND observed_at<=? ORDER BY observed_at DESC LIMIT 1",
                     (expiry, start, end)).fetchone()
    chain = decode_payload(row[0]) if row else None
    return {float(item["strike"]): (item["ce"].get("symbol"), item["pe"].get("symbol")) for item in (chain or {}).get("rows") or []}


def chain_from_summary(summary: dict, earlier: dict | None, expiry: str) -> dict:
    def strike(key):
        value = float(key)
        return int(value) if value.is_integer() else value
    current = {strike(key): value for key, value in (summary.get("strikeOi") or {}).items()}
    before = {strike(key): value for key, value in ((earlier or {}).get("strikeOi") or {}).items()}
    rows = [{"strike": key, "ce": {"oi": value[0]}, "pe": {"oi": value[1]}} for key, value in sorted(current.items())]
    window = [{"strike": key, "ceWindow": value[0] - before[key][0], "peWindow": value[1] - before[key][1]}
              for key, value in current.items() if key in before] if earlier else []
    flip = summary.get("flip")
    levels = [{"tone": tone, "value": summary.get(field)} for tone, field in (("call", "callWall"), ("put", "putWall"), ("flip", "flip"))
              if summary.get(field)]
    curve = [{"spot": flip - 2000, "net": -1.0}, {"spot": flip, "net": 0.0}, {"spot": flip + 2000, "net": 1.0}] if flip else []
    return {"expiry": expiry, "atm": summary.get("atm"), "rows": rows, "analytics": {"atmIv": summary.get("atmIv")},
            "gex": {"levels": levels, "flip": flip, "curve": curve,
                    # Summaries from v4 on carry coverage and regime; older ones are not judged on them.
                    **({"coverage": {"ok": summary["gexCoverageOk"], "pct": summary.get("gexCoverage")}}
                       if summary.get("gexCoverageOk") is not None else {}),
                    **({"netToGross": summary["netToGross"], "regime": summary.get("regime")}
                       if summary.get("netToGross") is not None else {})},
            "intraday": {"rows": window}}


def premium_at(bars: list[dict], fired: int) -> float | None:
    bar = next((item for item in bars if item["time"] == fired - 60), None)
    return bar["close"] if bar else None


def replay_day(db, day: date, spot: list[dict], spot_times: list[int], futures: dict[str, list[dict]],
               expiries: list[str]) -> tuple[list[dict], dict]:
    start, end = day_bounds(day)
    expiry, summaries = summaries_for_day(db, expiries, day)
    info = {"date": day.isoformat(), "expiry": expiry, "summaries": len(summaries), "signals": 0, "future": None}
    if not summaries:
        info["skipped"] = "No saved chain summaries"
        return [], info
    counts = {symbol: sum(1 for bar in bars if start <= bar["time"] < end) for symbol, bars in futures.items()}
    future_symbol = max(counts, key=counts.get) if counts and max(counts.values()) >= 300 else None
    if not future_symbol:
        info["skipped"] = "No futures candles"
        return [], info
    info["future"] = future_symbol
    future = [bar for bar in futures[future_symbol] if start - FUTURE_LOOKBACK_DAYS * 86400 <= bar["time"] < end]
    future_times = [bar["time"] for bar in future]
    summary_times = [item["observedAt"] for item in summaries]
    symbols = symbol_map(db, expiry, day)
    last_fired: dict[tuple[str, str], int] = {}
    signals = []
    for close in range(start + 5 * 60, end + 1, 300):
        now = close + 20
        long_from = bisect.bisect_left(spot_times, start - 65 * 86400)
        short_from = bisect.bisect_left(spot_times, start - 6 * 86400)
        upto = bisect.bisect_left(spot_times, now)
        spot_long, spot_short = spot[long_from:upto], spot[short_from:upto]
        fut = future[:bisect.bisect_left(future_times, now)]
        index = bisect.bisect_right(summary_times, now) - 1
        if index < 0:
            continue
        summary = summaries[index]
        earlier_index = bisect.bisect_right(summary_times, summary["observedAt"] - 30 * 60) - 1
        chain = chain_from_summary(summary, summaries[earlier_index] if earlier_index >= 0 else None, expiry)
        direction = directional_meter(spot_long, fut, now=now)
        snapshot = evaluate_setups(spot_short, fut, chain, direction, now)
        if not snapshot.get("fresh"):
            continue
        for setup in snapshot["setups"]:
            if setup["state"] != "ready" or not setup.get("side") or setup.get("at") != close:
                continue
            key = (setup["key"], setup["side"])
            if close - last_fired.get(key, 0) < COOLDOWN:
                continue
            last_fired[key] = close
            side = setup["side"]
            atm = chain.get("atm")
            strikes = sorted(symbols)
            step = min((b - a for a, b in zip(strikes, strikes[1:]) if b > a), default=50)
            legs = []
            for role, strike in (("atm", atm), ("itm1", atm - step if side == "CE" else atm + step)):
                pair = symbols.get(float(strike)) if strike is not None else None
                symbol = pair[0 if side == "CE" else 1] if pair else None
                if symbol:
                    legs.append({"role": role, "strike": strike, "symbol": symbol, "premium": None})
            signal = {"setup": setup["key"], "name": setup["name"], "side": side, "firedAt": close, "expiry": expiry,
                      "spot": snapshot.get("spot"), "level": setup.get("level"), "summary": setup.get("summary"),
                      "room": setup.get("room"), "direction": {"score": direction.get("score"), "action": direction.get("action")},
                      "legs": legs}
            option_bars = {}
            for leg in legs:
                bars = candles(db, leg["symbol"], close - 120, close + 31 * 60)
                option_bars[leg["symbol"]] = bars
                leg["premium"] = premium_at(bars, close)
            window = spot[bisect.bisect_left(spot_times, close - 60):bisect.bisect_left(spot_times, close + 31 * 60)]
            signal["outcome"] = signal_outcome(signal, window, option_bars, close + 32 * 60)
            signals.append(signal)
    info["signals"] = len(signals)
    return signals, info


def run(db_path: Path, days: int, out: Path, progress: Path | None = None, today: date | None = None) -> dict:
    started = time.time()
    today = today or datetime.now(IST).date()
    db = connect(db_path)

    def report(**values):
        if progress:
            progress.write_text(json.dumps({"running": True, "startedAt": int(started), **values}), encoding="utf-8")

    report(stage="Loading candles", done=0, total=days)
    first_needed = datetime.combine(today - timedelta(days=int(days * 1.6) + 80), datetime.min.time(), IST)
    spot = candles(db, SPOT, int(first_needed.timestamp()), int(datetime.combine(today, datetime.min.time(), IST).timestamp()))
    spot_times = [bar["time"] for bar in spot]
    sessions = session_days(spot, days, today)
    futures = {}
    if sessions:
        lo, hi = day_bounds(sessions[0])[0] - (FUTURE_LOOKBACK_DAYS + 1) * 86400, day_bounds(sessions[-1])[1]
        for symbol in future_symbols(sessions[0], sessions[-1]):
            bars = candles(db, symbol, lo, hi)
            if bars:
                futures[symbol] = bars
    expiries = sorted((row[0] for row in db.execute("SELECT DISTINCT expiry FROM chain_summary")),
                      key=lambda value: expiry_date(value) or date.max)
    signals, per_day = [], []
    for number, day in enumerate(sessions, 1):
        report(stage=f"Replaying {day.isoformat()}", done=number - 1, total=len(sessions))
        day_signals, info = replay_day(db, day, spot, spot_times, futures, expiries)
        signals.extend(day_signals)
        per_day.append(info)
    db.close()
    replayed = [info for info in per_day if not info.get("skipped")]
    with_options = sum(1 for signal in signals if (signal["outcome"].get("options") or {}).get("atm"))
    result = {"generatedAt": int(time.time()), "seconds": round(time.time() - started, 1), "daysRequested": days,
              "sessions": len(sessions), "replayed": len(replayed), "from": sessions[0].isoformat() if sessions else None,
              "to": sessions[-1].isoformat() if sessions else None, "signals": sorted(signals, key=lambda item: -item["firedAt"]),
              "stats": summarize_signals(signals), "optionCoverage": with_options, "perDay": per_day,
              "approximations": APPROXIMATIONS}
    temporary = out.with_suffix(".tmp")
    temporary.write_text(json.dumps(result), encoding="utf-8")
    temporary.replace(out)
    if progress:
        progress.write_text(json.dumps({"running": False, "finishedAt": int(time.time()), "done": len(sessions),
                                        "total": len(sessions)}), encoding="utf-8")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--db", default=str(Path(__file__).resolve().parent.parent / ".local" / "terminal.sqlite3"))
    parser.add_argument("--days", type=int, default=40)
    parser.add_argument("--out", required=True)
    parser.add_argument("--progress")
    args = parser.parse_args()
    progress = Path(args.progress) if args.progress else None
    try:
        run(Path(args.db), max(1, min(120, args.days)), Path(args.out), progress)
    except Exception as exc:   # surface the failure to the page instead of a silent exit
        if progress:
            progress.write_text(json.dumps({"running": False, "error": f"{type(exc).__name__}: {exc}"}), encoding="utf-8")
        raise


if __name__ == "__main__":
    main()
