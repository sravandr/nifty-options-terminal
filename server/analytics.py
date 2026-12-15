"""Read-only calculations over FYERS option-chain and candle snapshots."""

from __future__ import annotations

import math
import statistics
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

from market_session import session_bounds, session_start


def _number(value, default=0.0):
    try:
        result = float(value)
        return result if math.isfinite(result) else default
    except (TypeError, ValueError):
        return default


def _optional(value):
    """A finite number, or None when the provider omitted the field."""
    if value is None or value == "":
        return None
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if math.isfinite(result) else None


IST = ZoneInfo("Asia/Kolkata")
SUMMARY_VERSION = 4  # 4: GEX coverage, net-to-gross and regime
SUMMARY_OI_STRIKES = 20  # per-strike OI kept in each summary row: ATM ± this many strikes


# Expiring NSE index options stop trading at 15:30 IST, and their final settlement price is the
# index VWAP over 15:00–15:30. That holds from 7 Dec 2026 too: only non-expiring contracts now
# trade until 15:45. So the option clock still ends at 15:30 even though the session closes later.
EXPIRY_CLOCK = (15, 30)
# Smallest time to expiry the gamma model uses: 5 minutes. A 1-hour floor understated ATM gamma
# for the whole last hour of expiry day, when it peaks. The floor only keeps the formula finite.
MIN_YEARS = 5 / (60 * 24 * 365.25)
IV_MIN, IV_MAX = 1.0, 500.0     # FYERS IV is in percent; outside this range it is a bad print, not a market
COVERAGE_BAND = .05             # coverage is measured on strikes within ±5% of spot
COVERAGE_MIN_PCT = 98.0         # legs with their own usable IV must hold this share of the estimated |GEX|
MIXED_NET_TO_GROSS = .10        # below this, net GEX is a small residual of two large opposite books


def years_to_expiry(expiry: str, at: float) -> float:
    try:
        hour, minute = EXPIRY_CLOCK
        expiry_day = datetime.strptime(expiry, "%d %b %Y").replace(hour=hour, minute=minute, tzinfo=ZoneInfo("Asia/Kolkata"))
        return max((expiry_day.timestamp() - at) / 31557600, MIN_YEARS)
    except ValueError:
        return 7 / 365


def _iv_ok(iv: float) -> bool:
    return IV_MIN <= iv <= IV_MAX


def _max_pain(rows: list[dict]):
    """Strike with the lowest total expiry value of all open contracts (one pass, running totals).

    At settle S: calls below S pay Σ oi·(S − K); puts above S pay Σ oi·(K − S).
    """
    ordered = sorted(rows, key=lambda row: row["strike"])
    strikes = [row["strike"] for row in ordered]
    ce = [row["ce"].get("oi", 0) for row in ordered]
    pe = [row["pe"].get("oi", 0) for row in ordered]
    if not ordered or sum(ce) + sum(pe) <= 0:
        return None
    put_count, put_weighted = sum(pe), sum(o * k for o, k in zip(pe, strikes))
    call_count = call_weighted = 0.0
    best, best_value = None, None
    for strike, call_oi, put_oi in zip(strikes, ce, pe):
        put_count -= put_oi                     # puts strictly above this strike remain
        put_weighted -= put_oi * strike
        value = strike * call_count - call_weighted + put_weighted - strike * put_count
        if best_value is None or value < best_value:
            best, best_value = strike, value
        call_count += call_oi                   # this strike's calls pay from the next strike up
        call_weighted += call_oi * strike
    return best


def session_strike_oi(points: list[dict], chain: dict, count: int = 3) -> dict:
    """CE/PE OI of the current ATM and `count` listed strikes on each side through the session.

    Reads the per-strike OI already kept in each summary row; no chain is re-parsed.
    The strike set is fixed by the latest chain's ATM, so each line is one contract.
    """
    rows = sorted(chain.get("rows") or [], key=lambda row: row["strike"])
    atm = chain.get("atm")
    if not rows or atm is None:
        return {"atm": atm, "strikes": [], "series": []}
    index = min(range(len(rows)), key=lambda i: abs(rows[i]["strike"] - atm))
    selected = rows[max(0, index - count): index + count + 1]
    keys = [str(row["strike"]) for row in selected]
    series = []
    for point in points:
        observed, strike_oi = point.get("observedAt"), point.get("strikeOi")
        if not observed or not strike_oi:
            continue
        series.append({"time": observed, "oi": [strike_oi.get(key) for key in keys]})
    return {"atm": rows[index]["strike"], "strikes": [row["strike"] for row in selected], "series": series}


def chain_summary(chain: dict) -> dict:
    """Compact, per-snapshot values used by session charts and trends.

    Stored next to each chain snapshot so session views never re-parse full chains.
    """
    rows = chain.get("rows") or []
    analytics = chain.get("analytics") or {}
    atm = chain.get("atm")
    atm_row = next((row for row in rows if row["strike"] == atm), None)
    straddle = None
    if atm_row and atm_row["ce"].get("ltp", 0) > 0 and atm_row["pe"].get("ltp", 0) > 0:
        straddle = round(atm_row["ce"]["ltp"] + atm_row["pe"]["ltp"], 2)
    max_pain = _max_pain(rows)
    gex = chain.get("gex") or {}
    profile = gex.get("profile") or []
    levels = {item.get("tone"): item.get("value") for item in gex.get("levels") or []}
    gex_ok = bool(profile) and all(tone in levels for tone in ("call", "put", "spot"))
    coverage = gex.get("coverage")
    if coverage is None and gex_ok and chain.get("spot") and chain.get("expiry") and chain.get("observedAt"):
        # Snapshots saved before coverage existed: measure it from the saved rows.
        coverage = gex_coverage(rows, chain["spot"], years_to_expiry(chain["expiry"], chain["observedAt"]))
    if "regime" in gex:
        net_to_gross, regime = gex.get("netToGross"), gex.get("regime")
    else:
        net_to_gross, regime = gex_regime(sum(p["net"] for p in profile),
                                          sum(abs(p["call"]) + abs(p["put"]) for p in profile))
    near_ce, near_pe = analytics.get("nearCeOiChange"), analytics.get("nearPeOiChange")
    # OI "walls": strikes holding the most call and put open interest.
    max_ce = max(rows, key=lambda row: row["ce"].get("oi", 0), default=None)
    max_pe = max(rows, key=lambda row: row["pe"].get("oi", 0), default=None)
    # Compact per-strike OI so session views (the options tape) never decode full chains.
    ordered = sorted(rows, key=lambda row: row["strike"])
    centre = min(range(len(ordered)), key=lambda i: abs(ordered[i]["strike"] - (atm or 0))) if ordered else 0
    strike_oi = {str(row["strike"]): [row["ce"].get("oi", 0), row["pe"].get("oi", 0)]
                 for row in ordered[max(0, centre - SUMMARY_OI_STRIKES): centre + SUMMARY_OI_STRIKES + 1]}
    return {"v": SUMMARY_VERSION, "expiry": chain.get("expiry"), "observedAt": chain.get("observedAt"),
            "strikeOi": strike_oi,
            "maxCeOi": max_ce["strike"] if max_ce and max_ce["ce"].get("oi", 0) > 0 else None,
            "maxPeOi": max_pe["strike"] if max_pe and max_pe["pe"].get("oi", 0) > 0 else None,
            "future": chain.get("future"),
            "spot": chain.get("spot"), "atm": atm, "pcr": analytics.get("pcr"),
            "nearOi": (near_ce + near_pe) if near_ce is not None and near_pe is not None else None,
            "atmIv": analytics.get("atmIv") or None, "straddle": straddle, "maxPain": max_pain,
            "gexOk": gex_ok, "callWall": levels.get("call"), "putWall": levels.get("put"),
            "gexSpot": levels.get("spot"), "flip": levels.get("flip"),
            "gexCoverage": (coverage or {}).get("pct"),
            "gexCoverageOk": (coverage or {}).get("ok") if coverage else None,
            "netToGross": net_to_gross if gex_ok else None, "regime": regime if gex_ok else None,
            "callGex": round(sum(p["call"] for p in profile), 2) if gex_ok else None,
            "putGex": round(sum(p["put"] for p in profile), 2) if gex_ok else None,
            "netGex": round(sum(p["net"] for p in profile), 2) if gex_ok else None}


def normalize_chain(response: dict, expiry: str, observed_at: int, lot_size: int = 1) -> dict:
    data = response.get("data") or {}
    legs = data.get("optionsChain") or []
    spot_entry = next((x for x in legs if x.get("option_type") == ""), {})
    spot = _number(spot_entry.get("ltp"))
    by_strike: dict[int, dict] = {}
    for leg in legs:
        side = leg.get("option_type")
        if side not in ("CE", "PE"):
            continue
        strike = int(_number(leg.get("strike_price")))
        greeks = leg.get("greeks") or {}
        fyers_gamma = _number(greeks.get("gamma"))
        by_strike.setdefault(strike, {})[side.lower()] = {
            "side": side, "strike": strike, "expiry": expiry,
            "symbol": leg.get("symbol") or "", "ltp": _number(leg.get("ltp")),
            # FYERS ltpch: premium change versus the previous close (None when omitted).
            "ltpChange": _optional(leg.get("ltpch")),
            "bid": _number(leg.get("bid")), "ask": _number(leg.get("ask")),
            "oi": _number(leg.get("oi")), "oiChange": _number(leg.get("oich")),
            "volume": _number(leg.get("volume")), "iv": _number(greeks.get("iv")),
            "delta": _number(greeks.get("delta")), "gamma": fyers_gamma, "gammaFyers": fyers_gamma,
            "theta": _number(greeks.get("theta")), "vega": _number(greeks.get("vega")),
        }
    rows = [{"strike": strike, "ce": pair["ce"], "pe": pair["pe"]}
            for strike, pair in sorted(by_strike.items()) if "ce" in pair and "pe" in pair]
    if not rows:
        raise ValueError("FYERS returned no paired option strikes")
    if not spot:
        # Without the underlying price, ATM, gamma and every level would be guesses.
        raise ValueError("FYERS chain has no spot price; snapshot discarded")
    atm = min(rows, key=lambda row: abs(row["strike"] - spot))["strike"]
    # FYERS rounds gamma to 3 decimals (ATM 0.00098 arrives as 0.001; 0.00036 as 0).
    # Recompute it from FYERS' own IV with zero-rate Black–Scholes; keep FYERS' value as gammaFyers.
    years = years_to_expiry(expiry, observed_at)
    for row in rows:
        for side in ("ce", "pe"):
            leg = row[side]
            if _iv_ok(leg["iv"]):
                leg["gamma"] = round(_gamma(row["strike"], spot, leg["iv"], years), 8)
    gex = gex_model(rows, spot, expiry, lot_size, observed_at)
    near = [r for r in rows if abs(r["strike"] - atm) <= 100]
    call_oi = sum(r["ce"]["oi"] for r in rows)
    put_oi = sum(r["pe"]["oi"] for r in rows)
    # FYERS callOi/putOi cover every listed strike of the expiry, not only the fetched ±50.
    call_total, put_total = _optional(data.get("callOi")), _optional(data.get("putOi"))
    whole_expiry = bool(call_total and put_total and call_total > 0 and put_total > 0)
    future = _optional(spot_entry.get("fp"))
    future = future if future and future > 0 else None
    atm_row = next(r for r in rows if r["strike"] == atm)
    skew_ce = min((r["ce"] for r in rows if r["ce"]["delta"] > 0),
                  key=lambda x: abs(x["delta"] - .25), default=None)
    skew_pe = min((r["pe"] for r in rows if r["pe"]["delta"] < 0),
                  key=lambda x: abs(x["delta"] + .25), default=None)
    analytics = {
        "atmIv": _mean_positive(atm_row["ce"]["iv"], atm_row["pe"]["iv"]),
        "nearCeOiChange": sum(r["ce"]["oiChange"] for r in near),
        "nearPeOiChange": sum(r["pe"]["oiChange"] for r in near),
        "skew": (skew_pe["iv"] - skew_ce["iv"]) if skew_ce and skew_pe else None,
        "pcr": put_total / call_total if whole_expiry else put_oi / call_oi if call_oi else None,
        "pcrScope": "expiry" if whole_expiry else "strikes",
        "callOiTotal": call_total if whole_expiry else call_oi,
        "putOiTotal": put_total if whole_expiry else put_oi,
        "basis": round(future - spot, 2) if future and spot else None,
        "coverage": f"{rows[0]['strike']}–{rows[-1]['strike']} · {len(rows)} strikes",
    }
    return {"expiry": expiry, "observedAt": observed_at, "spot": spot,
            "vix": _number((data.get("indiavixData") or {}).get("ltp")),
            "atm": atm, "rows": rows, "gex": gex, "analytics": analytics, "future": future,
            "lotSize": lot_size}


def _mean_positive(*values: float) -> float:
    """Mean of the values that are present (> 0); 0 when none is. A missing IV must not halve the other."""
    present = [value for value in values if value > 0]
    return sum(present) / len(present) if present else 0.0


def _gamma(strike: float, spot: float, iv: float, years: float) -> float:
    if spot <= 0 or strike <= 0 or iv <= 0 or years <= 0:
        return 0.0
    volatility = iv / 100
    d1 = (math.log(spot / strike) + .5 * volatility * volatility * years) / (volatility * math.sqrt(years))
    return math.exp(-.5 * d1 * d1) / (spot * volatility * math.sqrt(2 * math.pi * years))


def gex_model(rows: list[dict], spot: float, expiry: str, lot_size: int = 1,
              observed_at: float | None = None) -> dict:
    """Illustrative call-positive/put-negative 1%-move gamma exposure.

    FYERS OI is in units (underlying quantity), confirmed against a live sample,
    so lot_size stays 1 and exposure is in rupees per 1% spot move. Leg gamma is
    recomputed from FYERS IV in normalize_chain; the scenario curve rescales it
    with a zero-rate Black–Scholes gamma ratio.
    """
    years = years_to_expiry(expiry, observed_at if observed_at is not None
                            else datetime.now(timezone.utc).timestamp())

    def exposure(row, side, scenario):
        # Leg gamma is Black–Scholes gamma from FYERS IV (see normalize_chain), so the scenario
        # gamma is computed directly. Rescaling a rounded gamma by a ratio of tiny gammas could
        # produce 0 × inf = NaN for deep strikes near expiry. Legs without IV carry no exposure.
        leg = row[side]
        if not _iv_ok(leg["iv"]):
            return 0.0
        return _gamma(row["strike"], scenario, leg["iv"], years) * leg["oi"] * lot_size * scenario * scenario * .01

    coverage = gex_coverage(rows, spot, years)
    if any(not any(row[side]["gamma"] > 0 and row[side]["oi"] > 0 for row in rows)
           for side in ("ce", "pe")):
        return {"levels": [], "profile": [], "curve": [], "flip": None, "coverage": coverage,
                "netToGross": None, "regime": None,
                "method": "GEX unavailable: FYERS supplied no positive gamma and OI pairs for both option sides."}

    profile = []
    net_total = gross_total = 0.0
    for row in rows:
        call = exposure(row, "ce", spot)
        put = -exposure(row, "pe", spot)
        net_total += call + put
        gross_total += abs(call) + abs(put)
        profile.append({"strike": row["strike"], "call": round(call, 2),
                        "put": round(put, 2), "net": round(call + put, 2)})
    if not profile:
        return {"levels": [], "profile": [], "method": ""}
    net_to_gross, regime = gex_regime(net_total, gross_total)
    dex = dex_model(rows, spot, years)
    call_wall = max(profile, key=lambda p: p["call"])["strike"]
    put_wall = min(profile, key=lambda p: p["put"])["strike"]
    lo, hi = profile[0]["strike"], profile[-1]["strike"]
    step = max(1.0, min(10.0, (hi - lo) / 200))
    samples = []
    price = float(lo)
    while price <= hi:
        samples.append((price, sum(exposure(row, "ce", price) - exposure(row, "pe", price) for row in rows)))
        price += step
    crossings = []
    for (x0, y0), (x1, y1) in zip(samples, samples[1:]):
        if y0 == 0 or y0 * y1 < 0:
            crossings.append(x0 if y0 == 0 else x0 + (x1 - x0) * abs(y0) / (abs(y0) + abs(y1)))
    flip = min(crossings, key=lambda x: abs(x - spot)) if crossings else None
    levels = [{"label": "CALL WALL", "value": call_wall, "tone": "call"},
              {"label": "SPOT", "value": spot, "tone": "spot"}]
    if flip is not None:
        levels.append({"label": "GEX FLIP", "value": round(flip, 1), "tone": "flip"})
    levels.append({"label": "PUT WALL", "value": put_wall, "tone": "put"})
    return {"levels": levels, "profile": profile, "flip": flip,
            "curve": [{"spot": round(x, 1), "net": round(y, 2)} for x, y in samples],
            "coverage": coverage, "netToGross": net_to_gross, "regime": regime, "dex": dex,
            "method": "Estimated: CE gamma × OI − PE gamma × OI, scaled to a 1% spot move. "
                      "Gamma is recomputed from FYERS IV because FYERS rounds gamma to 3 decimals. "
                      "Legs with IV outside 1–500% carry no exposure; coverage is the share of the "
                      "estimated |GEX| within ±5% of spot held by legs with their own usable IV. "
                      "Walls are largest side exposures. Flip uses constant IV, zero interest "
                      "and Black–Scholes gamma rescaling; dealer positioning is unknown."}


def _delta(strike: float, spot: float, iv: float, years: float, side: str) -> float:
    """Zero-rate Black–Scholes delta: N(d1) for a call, N(d1) − 1 for a put."""
    volatility = iv / 100
    d1 = (math.log(spot / strike) + .5 * volatility * volatility * years) / (volatility * math.sqrt(years))
    call = .5 * (1 + math.erf(d1 / math.sqrt(2)))
    return call if side == "ce" else call - 1


def dex_model(rows: list[dict], spot: float, years: float) -> dict | None:
    """Delta exposure from open interest: delta × OI × spot, in rupees of NIFTY.

    Same IV, clock and zero-rate assumption as the GEX model; legs without usable IV are left out.
    A put's delta is negative, so net = call delta exposure − put delta exposure, with no extra sign
    flip. It sizes the open positions' delta at today's price; it is not a flow measure and says
    nothing about who holds them.
    """
    if spot <= 0 or years <= 0:
        return None
    call = put = 0.0
    for row in rows:
        for side in ("ce", "pe"):
            leg = row[side]
            if leg.get("oi", 0) <= 0 or not _iv_ok(leg.get("iv", 0)):
                continue
            size = _delta(row["strike"], spot, leg["iv"], years, side) * leg["oi"] * spot
            if side == "ce":
                call += size
            else:
                put += size
    return {"net": round(call + put, 2), "call": round(call, 2), "put": round(abs(put), 2)}


def gex_regime(net: float, gross: float) -> tuple[float | None, str | None]:
    """(|net| / gross, regime). Regime is "mixed" when net is under 10% of gross: the call and put
    sides then offset more than 9 to 1, so the sign of net is a small residual, not a regime."""
    if gross <= 0:
        return None, None
    ratio = abs(net) / gross
    regime = "mixed" if ratio < MIXED_NET_TO_GROSS else "positive" if net > 0 else "negative"
    return round(ratio, 4), regime


def gex_coverage(rows: list[dict], spot: float, years: float, band: float = COVERAGE_BAND) -> dict:
    """Share of the estimated |GEX| within ±band of spot held by legs with their own usable IV.

    A leg with OI but no usable IV carries no exposure in the model. Its exposure is estimated here
    with the IV of the nearest strike of the same side that has one (else of either side), so a
    missing near-the-money IV weighs far more than a missing deep one. Zero OI carries no exposure.
    A leg with OI and no IV anywhere to borrow leaves the share unknown (pct None, ok False).
    """
    donors = {side: [(row["strike"], row[side]["iv"]) for row in rows if _iv_ok(row[side].get("iv", 0))]
              for side in ("ce", "pe")}
    either = donors["ce"] + donors["pe"]
    total = held = 0.0
    estimated = left_out = 0
    for row in rows:
        if spot <= 0 or abs(row["strike"] / spot - 1) > band + 1e-12:
            continue
        for side in ("ce", "pe"):
            leg = row[side]
            if leg.get("oi", 0) <= 0:
                continue
            if _iv_ok(leg.get("iv", 0)):
                size = _gamma(row["strike"], spot, leg["iv"], years) * leg["oi"]
                total += size
                held += size
                continue
            pool = donors[side] or either
            if not pool:
                left_out += 1
                continue
            iv = min(pool, key=lambda donor: (abs(donor[0] - row["strike"]), donor[0]))[1]
            total += _gamma(row["strike"], spot, iv, years) * leg["oi"]
            estimated += 1
    ratio = held / total if total > 0 and not left_out else None
    pct = round(100 * ratio, 2) if ratio is not None else None
    return {"pct": pct, "ok": ratio is not None and ratio * 100 >= COVERAGE_MIN_PCT,
            "minPct": COVERAGE_MIN_PCT, "bandPct": round(band * 100, 1),
            "estimated": estimated, "leftOut": left_out}


FACTOR_WEIGHTS = {"trend": .30, "vwap": .20, "volume": .20,
                  "opening_range": .15, "expansion": .15}
FACTOR_NAMES = {"trend": "Trend & momentum", "vwap": "Futures session VWAP alignment",
                "volume": "Price–volume confirmation", "opening_range": "Opening range breakout & hold",
                "expansion": "Volatility-adjusted expansion"}
SENTIMENTS = ((1.75, "Strongly bearish", "Strong PE bias"),
              (2.49, "Bearish", "PE bias"), (3.49, "Neutral", "No trade / wait"),
              (4.24, "Bullish", "CE bias"), (5.0, "Strongly bullish", "Strong CE bias"))


def _completed(candles: list[dict], minutes: int, now: int) -> list[dict]:
    """Build completed exchange-time buckets; never score a forming bar."""
    buckets = {}
    span = minutes * 60
    for bar in sorted(candles, key=lambda item: item["time"]):
        start = int(bar["time"]) // span * span
        if start + span > now:
            continue
        item = buckets.get(start)
        if item is None:
            buckets[start] = {"time": start, "open": _number(bar.get("open"), bar["close"]),
                              "high": _number(bar.get("high"), bar["close"]),
                              "low": _number(bar.get("low"), bar["close"]),
                              "close": _number(bar["close"]), "volume": _number(bar.get("volume")),
                              "count": 1}
        else:
            item["high"] = max(item["high"], _number(bar.get("high"), bar["close"]))
            item["low"] = min(item["low"], _number(bar.get("low"), bar["close"]))
            item["close"] = _number(bar["close"])
            item["volume"] += _number(bar.get("volume"))
            item["count"] += 1
    return [bar for bar in buckets.values() if bar["count"] >= minutes]


VOLUME_SESSIONS = 5            # same-slot baseline: this many earlier sessions
VOLUME_MIN_SESSIONS = 3        # fewer than this and the prior-bars fallback is used
VOLUME_FALLBACK_BARS = 20
# Calendar days of futures candles the volume baseline needs: 5 sessions plus weekends and holidays.
FUTURE_LOOKBACK_DAYS = 14


def volume_baseline(five: list[dict], bar_time: int, fallback_minimum: int = 16) -> tuple[float | None, str | None]:
    """Average volume to judge the completed 5m bar starting at `bar_time` against, and a label for it.

    Volume has a strong time-of-day shape (heavy open and close), so the bar is compared with the
    same 5-minute slot on the previous VOLUME_SESSIONS sessions. With fewer than VOLUME_MIN_SESSIONS
    of those saved, it falls back to the VOLUME_FALLBACK_BARS traded bars before it, counted
    across sessions (never calendar days), needing at least `fallback_minimum` of them.
    """
    today = session_start(bar_time)
    slot = bar_time - today
    same = [bar["volume"] for bar in five
            if bar["time"] < today and bar["time"] - session_start(bar["time"]) == slot and bar["volume"] > 0][-VOLUME_SESSIONS:]
    if len(same) >= VOLUME_MIN_SESSIONS:
        return sum(same) / len(same), f"same time, previous {len(same)} sessions"
    prior = [bar["volume"] for bar in five if bar["time"] < bar_time and bar["volume"] > 0][-VOLUME_FALLBACK_BARS:]
    if len(prior) >= fallback_minimum:
        return sum(prior) / len(prior), f"prior {VOLUME_FALLBACK_BARS} bars"
    return None, None


def _ema(values: list[float], length: int) -> float:
    average = sum(values[:length]) / length
    for value in values[length:]:
        average += (value - average) * 2 / (length + 1)
    return average


def _daily_sessions(candles: list[dict], now: int) -> list[dict]:
    sessions = {}
    for bar in sorted(candles, key=lambda item: item["time"]):
        timestamp = int(bar["time"])
        if timestamp + 60 > now:
            continue
        local = datetime.fromtimestamp(timestamp, ZoneInfo("Asia/Kolkata"))
        day = local.date()
        item = sessions.get(day)
        if item is None:
            sessions[day] = {"date": day, "open": _number(bar.get("open"), bar["close"]),
                             "high": _number(bar.get("high"), bar["close"]),
                             "low": _number(bar.get("low"), bar["close"]),
                             "close": _number(bar["close"]), "count": 1,
                             "lastTime": timestamp, "lastMinute": local.hour * 60 + local.minute}
        else:
            item["high"] = max(item["high"], _number(bar.get("high"), bar["close"]))
            item["low"] = min(item["low"], _number(bar.get("low"), bar["close"]))
            item["close"] = _number(bar["close"])
            item["count"] += 1
            item["lastTime"] = timestamp
            item["lastMinute"] = local.hour * 60 + local.minute
    return list(sessions.values())


def realized_volatility_20(spot_1m: list[dict], now: int | None = None) -> dict | None:
    """Historical 20-session RV proxy, annualized from complete daily log returns."""
    now = int(now or datetime.now(timezone.utc).timestamp())
    complete = [day for day in _daily_sessions(spot_1m, now)
                if day["count"] >= 330 and day["lastMinute"] >= 15 * 60 + 29]
    if len(complete) < 21:
        return None
    closes = [day["close"] for day in complete[-21:]]
    if any(close <= 0 for close in closes):
        return None
    returns = [math.log(right / left) for left, right in zip(closes, closes[1:])]
    value = statistics.stdev(returns) * math.sqrt(252) * 100
    return {"value": round(value, 4), "observedAt": complete[-1]["lastTime"],
            "sessions": 20, "method": "20 completed trading-session log returns × √252; historical RV proxy, not a forecast."}


def _expansion_factor(spot_1m: list[dict], five: list[dict], now: int) -> dict:
    if not five or now - five[-1]["time"] > 12 * 60:
        return _factor("expansion", None, "Waiting for a fresh completed 5m spot candle")
    latest = five[-1]
    current_date = datetime.fromtimestamp(latest["time"], ZoneInfo("Asia/Kolkata")).date()
    sessions = _daily_sessions(spot_1m, latest["time"] + 300)
    prior = [day for day in sessions if day["date"] < current_date
             and day["count"] >= 330 and day["lastMinute"] >= 15 * 60 + 29]
    current = next((day for day in sessions if day["date"] == current_date), None)
    if len(prior) < 21 or not current:
        return _factor("expansion", None, "Needs 21 completed spot sessions for ATR20 and the 20-day range")
    window = prior[-21:]
    ranges = [max(day["high"] - day["low"], abs(day["high"] - previous["close"]),
                  abs(day["low"] - previous["close"]))
              for previous, day in zip(window, window[1:])]
    atr = sum(ranges) / 20
    range_high = max([day["high"] for day in prior[-19:]] + [current["high"]])
    range_low = min([day["low"] for day in prior[-19:]] + [current["low"]])
    if atr <= 0 or range_high <= range_low:
        return _factor("expansion", None, "ATR20 or the 20-day range is zero")
    impulse = (latest["close"] - prior[-1]["close"]) / atr
    position = max(-1.0, min(1.0, 2 * (latest["close"] - range_low) / (range_high - range_low) - 1))
    score = round(max(1.0, min(5.0, 3 + 2 * (.60 * math.tanh(impulse) + .40 * position))), 2)
    return _factor("expansion", score,
                   f"Spot vs prior close {latest['close'] - prior[-1]['close']:+.1f} pts; "
                   f"ATR20 {atr:.1f}; impulse {impulse:+.2f}; 20-day range position {position:+.2f}",
                   latest["time"] + 300)


def _factor(key: str, score: float | None, evidence: str, observed_at: int | None = None) -> dict:
    return {"key": key, "label": FACTOR_NAMES[key], "weight": FACTOR_WEIGHTS[key],
            "score": score, "evidence": evidence, "observedAt": observed_at}


def _sentiment(score: float) -> tuple[int, str, str]:
    for step, (limit, label, action) in enumerate(SENTIMENTS):
        if score <= limit + 1e-9:
            return step, label, action
    return 4, SENTIMENTS[-1][1], SENTIMENTS[-1][2]


def _intraday_minutes(candles: list[dict], now: int, end: int) -> tuple[int, dict]:
    """Completed, unique minutes from today's NSE session only."""
    start, close = session_bounds(now)
    bars = {int(bar["time"]): bar for bar in candles
            if start <= int(bar["time"]) < min(close, end)
            and int(bar["time"]) % 60 == 0 and int(bar["time"]) + 60 <= now}
    return start, bars


def _vwap_factor(future_1m: list[dict], now: int) -> dict:
    five = _completed(future_1m, 5, now)
    if not five or not 0 <= now - (five[-1]["time"] + 300) <= 7 * 60:
        return _factor("vwap", None, "Waiting for fresh completed futures 5m candles")
    end = five[-1]["time"] + 300
    start, minutes = _intraday_minutes(future_1m, now, end)
    expected = list(range(start, end, 60))
    if end > session_bounds(start)[1] or len(expected) < 15 or any(t not in minutes for t in expected):
        return _factor("vwap", None, "Needs uninterrupted futures minutes from 09:15 IST (at least 15 minutes)")
    if any(_number(minutes[t].get("volume"), -1) < 0 for t in expected):
        return _factor("vwap", None, "Invalid futures volume in session history")
    cumulative, weighted, values = 0.0, 0.0, {}
    for t in expected:
        bar = minutes[t]
        volume = _number(bar.get("volume"))
        typical = (_number(bar.get("high"), bar["close"]) +
                   _number(bar.get("low"), bar["close"]) + _number(bar["close"])) / 3
        cumulative += volume
        weighted += typical * volume
        if cumulative > 0:
            values[t + 60] = weighted / cumulative
    recent = [bar for bar in five if start <= bar["time"] < end][-3:]
    if len(recent) < 3 or any(bar["volume"] <= 0 or bar["time"] + 300 not in values for bar in recent):
        return _factor("vwap", None, "Needs positive futures volume in the last three completed 5m bars")
    vwap = values[end]
    tolerance = max(abs(vwap) * .0003, .01)
    distances = [bar["close"] - values[bar["time"] + 300] for bar in recent]
    side = 1 if distances[-1] > tolerance else -1 if distances[-1] < -tolerance else 0
    slope = vwap - values[recent[0]["time"] + 300]
    held = bool(side and all(side * distance > tolerance for distance in distances))
    confirmed = held and side * slope > tolerance
    score = 3 + side * (2 if confirmed else 1)
    return _factor("vwap", score,
                   f"Futures session VWAP {vwap:.2f}; close {recent[-1]['close']:.2f}; "
                   f"distance {distances[-1]:+.2f} pts; 10m VWAP slope {slope:+.2f}; "
                   f"3 closes held on side: {'yes' if held else 'no'}; deadband {tolerance:.2f} pts",
                   end)


def _opening_range_factor(spot_1m: list[dict], now: int) -> dict:
    five = _completed(spot_1m, 5, now)
    if not five or not 0 <= now - (five[-1]["time"] + 300) <= 7 * 60:
        return _factor("opening_range", None, "Waiting for a fresh completed spot 5m candle")
    end = five[-1]["time"] + 300
    start, minutes = _intraday_minutes(spot_1m, now, end)
    opening_end = start + 15 * 60
    if end < opening_end + 300 or end > session_bounds(start)[1]:
        return _factor("opening_range", None, "Waiting for the first completed 5m close after 09:30 IST")
    if any(t not in minutes for t in range(start, opening_end, 60)):
        return _factor("opening_range", None, "Opening range needs all 09:15–09:29 IST spot minutes")
    opening = [minutes[t] for t in range(start, opening_end, 60)]
    high = max(_number(bar.get("high"), bar["close"]) for bar in opening)
    low = min(_number(bar.get("low"), bar["close"]) for bar in opening)
    if high <= low:
        return _factor("opening_range", None, "Opening range has no measurable width")
    buffer = max((high - low) * .05, abs(five[-1]["close"]) * .0001)
    recent = [bar for bar in five if opening_end <= bar["time"] < end][-2:]
    side = lambda bar: 1 if bar["close"] > high + buffer else -1 if bar["close"] < low - buffer else 0
    direction = side(recent[-1])
    held = bool(direction and len(recent) == 2 and
                recent[-1]["time"] - recent[-2]["time"] == 300 and side(recent[-2]) == direction)
    score = 3 + direction * (2 if held else 1)
    state = "upside breakout" if direction > 0 else "downside breakout" if direction < 0 else "inside range / buffer"
    return _factor("opening_range", score,
                   f"09:15–09:30 IST spot range {low:.2f}–{high:.2f}; buffer {buffer:.2f} pts; "
                   f"close {recent[-1]['close']:.2f}; {state}; 2 consecutive closes held: {'yes' if held else 'no'}",
                   end)


def directional_meter(spot_1m: list[dict], future_1m: list[dict],
                      ce_1m: list[dict] | None = None, pe_1m: list[dict] | None = None,
                      *, now: int | None = None) -> dict:
    """Weighted 1–5 sentiment. Unmeasured factors stay visible but cannot issue a trade bias.

    VWAP and opening range use completed current-session candles already collected.
    Missing or stale session evidence never becomes a directional vote.
    """
    now = int(now or datetime.now(timezone.utc).timestamp())
    five = _completed(spot_1m, 5, now)
    fifteen = _completed(spot_1m, 15, now)
    future_five = _completed(future_1m, 5, now)
    factors = []
    fresh = bool(five and fifteen and now - five[-1]["time"] <= 12 * 60
                 and now - fifteen[-1]["time"] <= 32 * 60)
    if fresh and len(five) >= 2 and len(fifteen) >= 2:
        signals = []
        details = []
        for label, series in (("5m", five), ("15m", fifteen)):
            change = (series[-1]["close"] / series[-2]["close"] - 1) * 100
            signals.append(1 if change > .03 else -1 if change < -.03 else 0)
            details.append(f"{label} {change:+.2f}%")
            closes = [bar["close"] for bar in series]
            for length in (20, 50, 200):
                if len(closes) < length + 4:
                    continue
                ema = _ema(closes, length)
                prior = _ema(closes[:-4], length)
                signals.extend((1 if closes[-1] > ema * 1.0003 else -1 if closes[-1] < ema * .9997 else 0,
                                1 if ema > prior else -1 if ema < prior else 0))
                details.append(f"{label} {length} EMA {'rising' if ema > prior else 'falling'}")
        if len(five) >= 11:
            recent, earlier = five[-5:], five[-10:-5]
            higher = (min(bar["low"] for bar in recent) > min(bar["low"] for bar in earlier)
                      and max(bar["high"] for bar in recent) > max(bar["high"] for bar in earlier))
            lower = (min(bar["low"] for bar in recent) < min(bar["low"] for bar in earlier)
                     and max(bar["high"] for bar in recent) < max(bar["high"] for bar in earlier))
            signals.append(1 if higher else -1 if lower else 0)
            details.append("higher highs/lows" if higher else "lower highs/lows" if lower else "mixed swing structure")
        if len(five) >= 21:
            prior_high = max(bar["high"] for bar in five[-21:-1])
            prior_low = min(bar["low"] for bar in five[-21:-1])
            breakout = 1 if five[-1]["close"] > prior_high else -1 if five[-1]["close"] < prior_low else 0
            signals.append(breakout)
            details.append("20-bar breakout" if breakout > 0 else "20-bar breakdown" if breakout < 0 else "inside 20-bar range")
        daily = {}
        for candle in sorted(spot_1m, key=lambda item: item["time"]):
            if candle["time"] + 60 <= now:
                day = datetime.fromtimestamp(candle["time"], timezone.utc).astimezone(
                    ZoneInfo("Asia/Kolkata")).date()
                daily[day] = _number(candle["close"])
        daily_closes = list(daily.values())
        for period in (5, 20, 60):
            if len(daily_closes) <= period:
                continue
            change = (daily_closes[-1] / daily_closes[-period-1] - 1) * 100
            deadband = .15 if period == 5 else .4 if period == 20 else .8
            signals.append(1 if change > deadband else -1 if change < -deadband else 0)
            details.append(f"{period}d {change:+.1f}%")
        mean = sum(signals) / len(signals)
        trend_score = 5 if mean >= .7 else 4 if mean >= .25 else 3 if mean > -.25 else 2 if mean > -.7 else 1
        factors.append(_factor("trend", trend_score, "; ".join(details), five[-1]["time"] + 300))
    else:
        factors.append(_factor("trend", None, "Waiting for fresh completed 5m and 15m spot candles"))

    factors.append(_vwap_factor(future_1m, now))

    if future_five and now - future_five[-1]["time"] <= 12 * 60:
        latest = future_five[-1]
        average, basis = volume_baseline(future_five, latest["time"])
        change = (latest["close"] / latest["open"] - 1) * 100 if latest["open"] else 0
        if average and latest["volume"] > 0:
            ratio = latest["volume"] / average
            direction = 1 if change > .03 else -1 if change < -.03 else 0
            conviction = 2 if ratio >= 1.5 else 1 if ratio >= .8 else 0
            score = 3 + direction * conviction
            factors.append(_factor("volume", score,
                                   f"Futures 5m {change:+.2f}%; volume {ratio:.2f}× {basis}",
                                   latest["time"] + 300))
        else:
            factors.append(_factor("volume", None, "Futures volume history is incomplete"))
    else:
        factors.append(_factor("volume", None, "Waiting for a fresh completed futures 5m bar"))

    factors.append(_opening_range_factor(spot_1m, now))
    factors.append(_expansion_factor(spot_1m, five, now))

    measured = [factor for factor in factors if factor["score"] is not None]
    missing = [factor["key"] for factor in factors if factor["score"] is None]
    if not measured:
        return {"available": False, "score": None, "step": None, "sentiment": "Unavailable",
                "action": "No trade / wait", "factors": factors, "missing": missing,
                "method": "30% trend + 20% futures session VWAP + 20% price–volume + 15% opening range breakout/hold + 15% directional expansion."}
    # A neutral 3 is used only to show a provisional central estimate. The full
    # possible range is returned so the UI can avoid issuing a directional action.
    score = round(sum(f["weight"] * (f["score"] if f["score"] is not None else 3)
                      for f in factors), 2)
    minimum = round(sum(f["weight"] * (f["score"] if f["score"] is not None else 1)
                        for f in factors), 2)
    maximum = round(sum(f["weight"] * (f["score"] if f["score"] is not None else 5)
                        for f in factors), 2)
    step, sentiment, action = _sentiment(score)
    return {"available": True, "complete": not missing, "score": score,
            "scoreRange": [minimum, maximum], "step": step, "sentiment": sentiment,
            "action": action if not missing else "No trade / wait", "factors": factors,
            "missing": missing, "method": "30% trend + 20% futures session VWAP + 20% price–volume + "
            "15% opening range breakout/hold + 15% directional expansion. Missing factors use neutral 3 for the "
            "provisional score; directional action waits for complete evidence."}


def _lite(chain: dict) -> dict:
    """Per-strike OI, IV and premium kept in memory for intraday comparisons."""
    return {"t": chain["observedAt"], "spot": chain.get("spot"), "atm": chain.get("atm"),
            "atmIv": (chain.get("analytics") or {}).get("atmIv"),
            "rows": {row["strike"]: (row["ce"]["oi"], row["pe"]["oi"], row["ce"]["iv"], row["pe"]["iv"],
                                     row["ce"]["ltp"], row["pe"]["ltp"],
                                     row["ce"].get("volume", 0), row["pe"].get("volume", 0),
                                     row["ce"].get("bid", 0), row["ce"].get("ask", 0),
                                     row["pe"].get("bid", 0), row["pe"].get("ask", 0))
                     for row in chain.get("rows") or []}}


def _profile_base(lite: dict | None, atm, strikes: int = 25) -> dict | None:
    """Per strike near ATM: [ceOi, peOi, ceVolume, peVolume, ceLtp, peLtp].

    Used for the spot-chart profile's change markers and the Analytics OI change and build-up tags.
    """
    if not lite or atm is None:
        return None
    pick = lambda values, index: values[index] if len(values) > index else None
    return {"t": lite["t"], "rows": {str(strike): [values[0], values[1], pick(values, 6), pick(values, 7),
                                                    pick(values, 4), pick(values, 5)]
                                     for strike, values in lite["rows"].items()
                                     if abs(strike - atm) <= strikes * 50}}


def intraday_context(chain: dict, opening: dict | None, earlier: dict | None, strikes: int = 10,
                     previous: dict | None = None, iv_anchor: dict | None = None,
                     em_anchor: dict | None = None) -> dict:
    """OI added or cut since the session's first snapshot and over the recent window,
    IV change since the open, the current ATM straddle's opening price, vol drift and the
    expiry-day expected move.

    opening/earlier/previous are _lite() snapshots of the same expiry and session; iv_anchor and
    em_anchor are the first snapshots from 09:45 usable for vol drift and the expected move.
    """
    current = _lite(chain)
    opening = opening or current
    earlier = earlier or opening
    atm = current["atm"]
    rows = []
    for strike, (ce_oi, pe_oi, ce_iv, pe_iv, *_rest) in sorted(current["rows"].items()):
        if atm is None or abs(strike - atm) > strikes * 50:
            continue
        o, e = opening["rows"].get(strike), earlier["rows"].get(strike)
        rows.append({"strike": strike,
                     "ceDay": ce_oi - o[0] if o else None, "peDay": pe_oi - o[1] if o else None,
                     "ceWindow": ce_oi - e[0] if e else None, "peWindow": pe_oi - e[1] if e else None,
                     "ceIvDay": round(ce_iv - o[2], 2) if o and o[2] > 0 and ce_iv > 0 else None,
                     "peIvDay": round(pe_iv - o[3], 2) if o and o[3] > 0 and pe_iv > 0 else None})

    def top(key, reverse):
        values = [(row["strike"], row[key]) for row in rows if row[key]]
        values = [item for item in values if (item[1] > 0) == reverse]
        return [{"strike": strike, "change": change} for strike, change in
                sorted(values, key=lambda item: item[1], reverse=reverse)[:3]]

    straddle_open = None
    at_open = opening["rows"].get(atm)
    if at_open and at_open[4] > 0 and at_open[5] > 0:
        straddle_open = round(at_open[4] + at_open[5], 2)
    return {"openAt": opening["t"], "windowAt": earlier["t"],
            "windowMinutes": round((current["t"] - earlier["t"]) / 60),
            "spotOpen": opening["spot"], "atmIvOpen": opening["atmIv"],
            "atmIvDay": round(current["atmIv"] - opening["atmIv"], 2)
                        if current["atmIv"] and opening["atmIv"] else None,
            "straddleOpen": straddle_open, "straddleStrike": atm, "rows": rows,
            "volDrift": vol_drift(current, iv_anchor),
            "expectedMove": expected_move(current, em_anchor, chain.get("expiry") or ""),
            # Baselines for the spot-profile change markers: previous snapshot, ~30 min, session open.
            "bases": {"prev": _profile_base(previous, atm), "window": _profile_base(earlier, atm),
                      "open": _profile_base(opening, atm)},
            "top": {"ceAddWindow": top("ceWindow", True), "peAddWindow": top("peWindow", True),
                    "ceCutWindow": top("ceWindow", False), "peCutWindow": top("peWindow", False),
                    "ceAddDay": top("ceDay", True), "peAddDay": top("peDay", True)}}


# Vol drift and expected move ----------------------------------------------------
# Both are measured from a fixed reference: the first usable snapshot from 09:45 IST, 30 minutes
# after the open (Edge GEX Lab uses 10:00 New York, the same offset), so the opening auction and
# the first half hour's quote noise do not set the baseline.
ANCHOR_CLOCK = (9, 45)
VOL_DRIFT_BAND = .05             # strikes bracketing spot, and the usable IVs counted, lie within ±5% of spot
VOL_DRIFT_MIN_USABLE = 4         # fewer usable CE + PE IVs in that band: unavailable, never a guess
VOL_DRIFT_FLAT_MIN_PTS = .5      # flat while |change| < max(0.5 vol point, 5% of the reference IV)
VOL_DRIFT_FLAT_REL = .05
EM_MAX_SPREAD = .25              # a straddle leg's (ask − bid) may be at most 25% of its mid


def anchor_time(at: float) -> int:
    """09:45 IST on the session day of `at`."""
    day = datetime.fromtimestamp(at, IST)
    return int(day.replace(hour=ANCHOR_CLOCK[0], minute=ANCHOR_CLOCK[1], second=0, microsecond=0).timestamp())


def atm_iv_at_spot(lite: dict | None) -> float | None:
    """ATM IV interpolated in strike between the two strikes bracketing spot.

    A strike's IV is the mean of its usable CE and PE IVs (1–500%). Unlike analytics.atmIv (the ATM
    strike's own IV) it does not jump when spot crosses to a new ATM strike.
    """
    spot = (lite or {}).get("spot")
    if not spot:
        return None
    band = [(strike, values) for strike, values in lite["rows"].items() if abs(strike / spot - 1) <= VOL_DRIFT_BAND]
    if sum(_iv_ok(values[2]) + _iv_ok(values[3]) for _, values in band) < VOL_DRIFT_MIN_USABLE:
        return None
    priced = []
    for strike, values in sorted(band):
        ivs = [iv for iv in (values[2], values[3]) if _iv_ok(iv)]
        if ivs:
            priced.append((strike, sum(ivs) / len(ivs)))
    below = [item for item in priced if item[0] <= spot]
    above = [item for item in priced if item[0] >= spot]
    if not below or not above:
        return None
    (k0, iv0), (k1, iv1) = below[-1], above[0]
    return iv0 if k0 == k1 else iv0 + (iv1 - iv0) * (spot - k0) / (k1 - k0)


def vol_drift(current: dict, anchor: dict | None) -> dict:
    """Is ATM IV rising or falling since 09:45? Change in vol points, label against a relative band."""
    if anchor is None:
        return {"label": None, "reason": "Measured from the first usable snapshot from 09:45 IST."}
    reference, now = atm_iv_at_spot(anchor), atm_iv_at_spot(current)
    if reference is None or now is None:
        return {"label": None, "reason": "Too few usable IVs near spot."}
    change = round(now - reference, 1)                 # the label reads the change as displayed
    threshold = max(VOL_DRIFT_FLAT_MIN_PTS, VOL_DRIFT_FLAT_REL * reference)
    label = "flat" if abs(change) < threshold else "rising" if change > 0 else "falling"
    return {"iv": round(now, 2), "ivRef": round(reference, 2), "refAt": anchor["t"], "change": change,
            "threshold": round(threshold, 2), "label": label}


def _mid(bid: float, ask: float) -> float | None:
    if bid > 0 and ask >= bid and ask - bid <= EM_MAX_SPREAD * (bid + ask) / 2:
        return (bid + ask) / 2
    return None


def straddle_at_spot(lite: dict | None) -> tuple[float | None, object]:
    """(CE mid + PE mid interpolated to spot between the bracketing strikes, [k0, k1]) or (None, reason)."""
    spot = (lite or {}).get("spot")
    strikes = sorted((lite or {}).get("rows") or {})
    below, above = [k for k in strikes if k <= (spot or 0)], [k for k in strikes if k >= (spot or 0)]
    if not spot or not below or not above:
        return None, "No strikes on both sides of spot."
    k0, k1 = below[-1], above[0]
    prices = []
    for strike in (k0, k1):
        values = lite["rows"][strike]
        if len(values) < 12:
            return None, "Snapshot has no bid and ask."
        ce, pe = _mid(values[8], values[9]), _mid(values[10], values[11])
        if ce is None or pe is None:
            return None, "A leg near the money has no usable bid and ask (or a spread over 25% of its mid)."
        prices.append(ce + pe)
    move = prices[0] if k0 == k1 else prices[0] + (prices[1] - prices[0]) * (spot - k0) / (k1 - k0)
    return move, [k0, k1]


def expected_move(current: dict, anchor: dict | None, expiry: str) -> dict | None:
    """Expiry day only: the 0DTE ATM straddle at 09:45, as a band around that moment's spot.

    The price of the rest of the day's move (mean absolute move plus the sellers' premium), not a
    one standard deviation band and not a forecast. None on any other day (no 0DTE).
    """
    try:
        expiry_day = datetime.strptime(expiry, "%d %b %Y").date()
    except ValueError:
        return None
    if datetime.fromtimestamp(current["t"], IST).date() != expiry_day:
        return None
    if anchor is None:
        return {"reason": "Fixed at the first snapshot from 09:45 IST with clean quotes."}
    move, strikes = straddle_at_spot(anchor)
    if move is None:
        return {"reason": strikes}
    spot = anchor["spot"]
    now_move, _ = straddle_at_spot(current)
    return {"at": anchor["t"], "spot": spot, "move": round(move, 1), "low": round(spot - move, 1),
            "high": round(spot + move, 1), "strikes": strikes,
            "moveNow": round(now_move, 1) if now_move is not None else None}
