# Prompt: build a NIFTY Options Terminal (local FYERS collector + browser workspace)

> Paste everything below the line into an AI coding assistant (Claude Code or similar), working in an empty folder.
> The app is large, so the prompt asks for a phased build: let the assistant finish and test each phase before starting the next.
> Things you will probably want to customise are marked **[CUSTOMISE]**.

---

## 0. What you are building

Build **Terminal**, a private, single-user, **read-only** intraday workspace for NIFTY 50 index options on NSE. It has two parts and no build step:

1. **Collector**: one Python 3.11+ process (`server/service.py`, aiohttp). It logs in to the **FYERS API v3** (`fyers-apiv3` package), streams market ticks over the FYERS data socket, builds 1-minute candles, polls the option chain, audits candle history, computes analytics, stores everything in SQLite and serves the browser app plus a JSON/WebSocket API on `http://127.0.0.1:4174/`.
2. **Browser app**: plain ES modules in `dist/` (`index.html`, `app.js`, `styles.css` and focused modules). There is no framework and no bundler. Charts are drawn on `<canvas>` and small charts are inline SVG.

Hard rules:

- **There are no order actions anywhere.** The app is analysis only. Say "No orders can be placed from this terminal" in the contract drawer.
- **Demo mode:** without FYERS credentials the service still runs and serves a clearly labelled demo interface built from a fixture (a "D" badge, a "Demo data" status pill and "DEMO" labels on panels). Opening `dist/index.html` through `python -m http.server 4174 --directory dist` must also work in demo-only mode.
- **Never substitute demo values for missing live data.** When live data is missing, show "—", "unavailable", "loading" or "waiting for…" with a reason.
- Credentials come only from the environment variables `FYERS_APP_ID` and `FYERS_SECRET_ID`, never from the browser or tracked files. The daily token, SQLite database, symbol master, logs and FYERS SDK logs all live in an ignored `.local/` folder.
- Port: `TERMINAL_PORT` (default 4174). The OAuth redirect is `http://127.0.0.1:{PORT}/api/auth/callback`. If the port is in use, refuse to start with a clear message (run only one collector per port).
- Server JSON is strict: every non-finite number is sent as `null` (use a `safe_dumps` helper).
- All times are IST (`Asia/Kolkata`, no DST, so plain epoch arithmetic with a +19800 s offset is exact).
- Dependencies: `fyers-apiv3`, `aiohttp`, `requests`. Only the standard library otherwise (sqlite3, zlib, zoneinfo, xml.etree).

## 1. Repository layout

```
server/
  service.py          Collector class, FYERS login/socket/loops, HTTP + WS API, app startup
  store.py            SQLite store (thread-local connections, WAL), candle merge rules
  market_session.py   session hours, defined once
  analytics.py        chain normalisation, Black-Scholes gamma, GEX model, directional meter, intraday context, summaries
  setups.py           the six option-buyer setups, signal outcomes, stats
  backtest.py         offline replay of setups over stored sessions (also a CLI)
  market_profile.py   TPO / volume profile builder
  tape.py             options tape (volume/premium grid per strike and bucket)
  straddle.py         rolling ATM straddle vs its VWAP
  breadth.py          NIFTY 50 advances/declines
  indices.py          watchlist index list + quote parsing
  news.py             RSS cache with relevance filtering
  nifty50_seed.csv    bundled NIFTY 50 roster (NSE CSV format) as a first-run fallback
dist/
  index.html  styles.css  app.js
  session.js  data.js  charts.js  indicators.js  indicator-settings.js
  gex-charts.js  oi-profile.js  build-up.js  contract-attractiveness.js  quick-analysis.js
  intraday.js  strike-oi.js  straddle.js  tape.js  breadth.js  market-profile.js  strategies.js  news.js
scripts/
  install-autostart.ps1  remove-autostart.ps1  compact-snapshots.py  verify-project.py
tests/                 node --test *.mjs and python unittest test_*.py
README.md  .gitignore  (.local/ ignored)
```

## 2. Session hours (one definition, mirrored in Python and JS)

`server/market_session.py` and `dist/session.js` hold the only definition **[CUSTOMISE if NSE changes hours]**:

- Weekdays only. Open 09:15 IST.
- Close **15:45** IST (390 minutes) from **7 Dec 2026**. Earlier days close at **15:40** (385 minutes), so older saved history reads as it did before.
- Export `OPEN_MINUTE`, `close_minute(ts)`, `is_session_time(ts)`, `session_bounds(day)`, `session_minutes(ts)` and `ist_day(ts)`.
- Ticks or candles outside the session never create candles. Candles saved outside the session are ignored when read.
- Everything uses these values: candles, chart buckets, bar countdowns, VWAP, the tape, breadth, theta per trading minute and 1σ ranges.
- Expiring options stop trading at 15:30 on expiry day, but their charts still run to the session close.

## 3. Storage (`server/store.py`)

SQLite at `.local/terminal.sqlite3`. Each thread gets its own connection (`threading.local`) with WAL mode and `synchronous=NORMAL`. Tables:

```sql
candles(symbol TEXT, time INTEGER, open REAL, high REAL, low REAL, close REAL, volume REAL DEFAULT 0, source TEXT, PRIMARY KEY(symbol,time))
chain_snapshots(expiry TEXT, observed_at INTEGER, payload TEXT, PRIMARY KEY(expiry,observed_at))      -- normalised chain, zlib-compressed JSON
raw_chain_snapshots(expiry TEXT, observed_at INTEGER, payload TEXT, PRIMARY KEY(expiry,observed_at))  -- full original FYERS response, zlib JSON
chain_summary(expiry TEXT, observed_at INTEGER, data TEXT, PRIMARY KEY(expiry,observed_at))          -- small per-snapshot summary for session charts
metadata(key TEXT PRIMARY KEY, value TEXT)                                                             -- selected expiry, future symbol, watched symbols, roster, breadth, indices, last audit time…
setup_signals(id INTEGER PRIMARY KEY, setup TEXT, side TEXT, fired_at INTEGER, data TEXT, outcome TEXT, UNIQUE(setup,side,fired_at))
journal(id INTEGER PRIMARY KEY, opened_at INTEGER, data TEXT)
```

- Compressed and uncompressed payloads must both be readable.
- Nothing is deleted automatically.
- **Candle merge rule:** a `source="history"` candle (from the FYERS history API) is authoritative. A live minute never replaces an audited candle's open and never lowers its volume. Stream minutes add volume.
- **Chain summary** (versioned, upgraded automatically when an old row is first read) holds: spot, ATM, ATM IV, PCR, ATM straddle, max pain, call/put OI walls, GEX levels (call wall, put wall, flip), net GEX at spot, per-strike CE/PE OI (plus LTP and IV) for ATM ±20 strikes, and near-ATM OI.

## 4. FYERS integration (`service.py`)

### Login
- `GET /api/auth/start` creates a random `state` and redirects to the FYERS auth URL.
- `GET /api/auth/callback` checks the `state`, exchanges the code for an access token, saves the token with its IST date in `.local/auth.json` (valid only for the same IST day, so the collector can restart) and redirects to `/`.
- The status mode is one of `demo` (no credentials), `setup`, `login` (credentials but no valid token), `live` or `stale` (no tick for 15 s, measured on a monotonic clock, never by comparing exchange timestamps with the PC clock).

### Rate limiting
- Use a `RateGate` around every REST call.
- Optional jobs (breadth, indices) use `try_acquire_low_priority()` so they only use spare capacity, and they never set the collector error.

### Symbols
- Spot is `NSE:NIFTY50-INDEX` and VIX is `NSE:INDIAVIX-INDEX`.
- The nearest NIFTY future is resolved from the FYERS symbol master (cached in `.local/`).
- Option symbols come from the chain response.

### Market socket
- Use `data_ws.FyersDataSocket` in full mode. Subscribe to spot, VIX, the current future, ATM ±10 CE/PE of the selected expiry plus 4 extra strikes of margin, and every viewed or pinned contract in a live expiry.
- `TERMINAL_SOCKET_LIMIT` (0 = unlimited) caps the list. Core symbols get priority, then the most recently viewed contracts.
- **Never edit a live connection.** The SDK socket is a process-wide singleton that mislabels ticks after per-symbol subscribe/unsubscribe calls. Subscribe once in a single request. When new symbols are needed, open a fresh connection and close the old one, at most once every 15 s (back off up to 300 s). Ignore callbacks from older connection ids.
- Reconnect delays are 3/5/10/20/30/60 s. A watchdog reconnects after 45 s of silence during an open session.
- **Crossed-tick safety net:** if two different contracts report the same day volume (≥ 1000), trade time and price, drop contract ticks, rebuild the connection and re-audit the affected minutes.
- Map these quote fields: `avg_trade_price→vwap`, `tot_buy_qty→buyQty`, `tot_sell_qty→sellQty`, `bid_size→bidSize`, `ask_size→askSize`, `open_price/high_price/low_price/prev_close_price`, `vol_traded_today→volume`, `chp→changePercent`.

### Tick → candle
- Each tick updates `quotes[symbol]` and a pending 1-minute candle keyed by the trade's minute.
- Every update contributes to the minute's high and low.
- Minute volume is the change in the cumulative day volume. The first update after a restart has no baseline.
- A bid/ask-only update that repeats the previous trade does not create or alter a candle.

### Loops (asyncio tasks, restarted per login "generation")
- `flush_loop` runs every 0.5 s. It saves completed minutes to SQLite and the in-memory cache, then broadcasts changed quotes plus the forming candle.
- On each completed minute, `_analyse()` runs the directional meter and setup evaluation and broadcasts an `analysis` message.
- `chain_loop`: every 180 s, fetch the FYERS option chain at the maximum range (ATM ±50 strikes) for the selected expiry and the nearest 3 expiries. Fetch later expiries every 900 s. For each chain:
  - normalise it
  - save the normalised, raw and summary rows
  - broadcast `chain` for that expiry only (send a full `snapshot` only when the expiry list, selected expiry or future changes)
  - check FYERS market status and do not keep re-fetching after a closed-market snapshot
- `history_audit_loop`: for every active symbol (spot, VIX, future, ATM ±5 and ATM ±10 of the selected expiry, selected and pinned contracts), request FYERS 1-minute history.
  - Check the last 93 days in 30-day chunks once per IST day, and the last 2 days every 15 minutes.
  - Upsert missing or corrected candles, then broadcast `history`.
  - Store the last successful audit time.
  - The top bar shows a pulsing activity indicator while auditing or refreshing, **Synced** after success and **Sync issue** on failure.
- `breadth_loop`: once per clock quarter-hour (09:15, 09:30 … a few seconds after the boundary), make one batched quotes call for the 50 NIFTY constituents.
  - Wait until the chain refresh and history audit are idle. Retry after 5 minutes on failure.
  - Verify the roster from NSE's CSV (`ind_nifty50list.csv`), falling back to the bundled seed.
  - Show "Stale" once the data is more than 30 minutes old.
- `index_loop`: every 30 s while the market is open (once a day otherwise), make one batched quotes call for `WATCH_INDICES` **[CUSTOMISE]**: NIFTY Bank, Financial Services, Midcap Select, Next 50, IT, Auto, Pharma, FMCG, Metal.
- Keep an in-memory candle cache for spot and futures 1-minute history (the meter reads it every minute). Reload a symbol only after an audit rewrites it.

## 5. HTTP + WebSocket API

| Route | Purpose |
|---|---|
| `GET /` | `dist/index.html` (static files from `dist/`, revalidated, no stale cache) |
| `GET /api/state` | full summary: mode, market, error, expiries, selected expiry, futureSymbol, quotes, chains by expiry (with gex, analytics, intraday bases), trends, direction, setups, breadth, indices, activity |
| `GET /api/auth/start`, `/api/auth/callback` | FYERS OAuth |
| `GET /api/history?symbol=&from=` | saved 1m candles (plus pending minutes) |
| `GET /api/gex-session?expiry=` | per-snapshot GEX levels/exposure for the latest session |
| `GET /api/chain-session?expiry=` | per-snapshot summary series incl. `strikeOi` |
| `GET /api/tape?expiry=&date=&bucket=` | options tape grid |
| `GET /api/straddle?expiry=` | rolling ATM straddle vs VWAP |
| `GET /api/profile?mode=&row=&days=&before=&merge=&split=` | market profile sessions |
| `GET /api/news` | filtered RSS items |
| `POST /api/selection` | select expiry (persisted) |
| `POST /api/watch` | add a viewed contract to the socket watch list |
| `GET /api/setups/log?days=30` | signal log + stats |
| `GET/POST /api/journal`, `POST /api/journal/delete` | trade journal |
| `GET/POST /api/backtest` | backtest status / start `{"days":40}` |
| `GET /api/stream` | WebSocket; first message `snapshot`, then `quotes`, `chain`, `analysis`, `history`, `status`, `activity`, `breadth`, `indices` |

## 6. Analytics (`analytics.py`)

### Chain normalisation
Each FYERS leg becomes this row shape:

```
{side, strike, expiry, symbol, ltp, ltpChange (ltpch), bid, ask, oi, oiChange (oich), volume, iv, delta, gamma, gammaFyers, theta, vega}
```

- Rows are `{strike, ce, pe}`, paired only.
- Reject the chain if there is no spot price.
- ATM is the strike nearest to spot.
- FYERS rounds gamma to 3 decimals, so recompute gamma from FYERS' IV with zero-rate Black-Scholes and keep FYERS' value as `gammaFyers`.
- The `analytics` block holds:
  - atmIv
  - near-ATM (±100) CE/PE OI change
  - 25-delta skew (PE IV − CE IV)
  - PCR from FYERS' whole-expiry `callOi`/`putOi`, falling back to the fetched strikes, with a scope label
  - basis from `fp`
  - a coverage label
- Also keep `vix`, `future` (`fp`) and max pain (the strike with the lowest total option value at expiry).

### GEX (estimate)
- Calls count as positive and puts as negative: `gamma × OI × spot² × 0.01`. FYERS OI is in units, so no lot multiplier.
- The call and put walls are the strikes with the largest exposure on each side.
- **Flip:** rescale gamma across hypothetical spots (constant IV, zero rate) and find the zero crossing. Show no flip if there is no crossing.
- Return `levels`, `profile` (per strike call/put/net) and `curve` (net vs spot).
- Graphs omit strikes with zero IV on both sides or zero exposure.

### Directional meter: Quick Analysis
Five factors, each scored 1–5. Score = `0.30T + 0.20W + 0.20V + 0.15R + 0.15O`.

**Bands:** 1.00–1.75 strongly bearish · 1.76–2.49 bearish · 2.50–3.49 neutral · 3.50–4.24 bullish · 4.25–5.00 strongly bullish.

**T (trend):**
- completed 5m and 15m spot candles
- 20/50/200 EMAs
- intraday structure and breakouts
- 5/20/60-day returns

**W (futures session VWAP alignment):**
- VWAP = HLC3 × volume from 09:15 through the latest completed 5m futures bar
- 0.03% deadband
- scores 4/2 above/below VWAP, and 3 inside the deadband
- upgrades to 5/1 when 3 closes hold on that side and the 10-minute VWAP slope agrees
- requires at least 15 uninterrupted minutes and positive volume in the last three 5m bars

**V (price–volume):**
- completed futures 5m bars
- the latest volume compared with the prior 20 bars

**R (opening range breakout):**
- the range is the high/low of 09:15–09:29
- buffer = max(5% of the width, 0.01% of spot)
- after the first post-09:30 5m bar: 4/2 for a close beyond the buffer, 5/1 for two consecutive closes holding outside, 3 back inside

**O (expansion):**
- latest 5m spot close vs the previous close, using a 20-session ATR and the position in the 20-day range
- `O = clamp(3 + 2(0.60·tanh(impulse) + 0.40·rangePosition), 1, 5)`
- needs 21 prior sessions

**Missing or stale inputs:**
- An unavailable factor gets no score.
- The panel shows a **provisional** score (with 3 substituted for each missing factor) and the full possible range.
- The action stays **No trade / wait** until every factor is measured and the feed is fresh.
- Otherwise the action is a CE bias or a PE bias.

### Contract quality
Score the selected CE and PE with the same rules:

`0.45·liquidity + 0.35·|delta| + 0.20·theta hurdle`

- **Liquidity** = spread % of mid: ≤1 → 5, ≤2.5 → 4, ≤5 → 3, ≤10 → 2, else 1.
- **|Delta|:** ≥0.50 → 5, ≥0.40 → 4, ≥0.30 → 3, ≥0.20 → 2.
- **Theta hurdle** = `|θ|×15/375 ÷ |δ|` as a % of the 15-minute 1σ move `spot×IV×√(15/(252×375))`: ≤5% → 5, ≤10% → 4, ≤20% → 3, ≤35% → 2.
- **Labels:** Excellent ≥4.25, Good, Fair, Poor, Very poor.
- **15m response (1–5):** 16 matching 1-minute spot/option closes over the last 15 minutes.
  - If the underlying moved in the option's favour: 5 = premium gain ≥ 2× spread and a rising last 5 minutes; 4 = gain ≥ 1 spread; 3 = any gain.
  - Against the move: 2 for a premium gain, 1 otherwise.
- **Bias column:** "With bias" or "Against".

### Intraday context
- For each chain, keep the session's first ("open") snapshot and the snapshot from about 30 minutes earlier ("window") as compact bases.
- Use them for OI flow, profile deltas and the 30-minute OI change per strike.

### Build-up tags
These use `ltpch` and `oich` vs the previous close:
- **LB** (long build-up): premium up, OI up
- **SB** (short build-up): premium down, OI up
- **SC** (short covering): premium up, OI down
- **LU** (long unwinding): premium down, OI down

## 7. Frontend shell

`index.html` sets the theme from `localStorage['terminal-theme']` before CSS loads and mounts `<div id="app">`. `app.js` renders HTML strings into it.

### State and rendering
- One `state` object. `render()` rebuilds the page.
- **Scroll preservation:** capture the scroll position of every scrolled element (keyed by tag + classes + index) before a re-render and restore it after. A route change starts at the top.
- Live updates **patch** the DOM (chart headers, chain cells, panels) instead of re-rendering.
- Charts redraw at most once per animation frame, and only the charts whose candles changed.
- A tick recomputes only the forming candle's aggregation and its indicator values.

### Routing
Hash routing. The left icon sidebar (60 px; tooltips on hover; active bar in accent colour) contains:

```
/ Terminal · /option-chain Option Chain · /gex GEX · /analytics Analytics · /market-profile Market Profile
· /strategies Strategies (green badge = count of Ready setups) · /news News · /watchlist Watchlist
```

The sidebar foot shows an "F" or "D" badge (FYERS or demo data).

### Top bar
It shows:
- "Terminal | NIFTY 50" and an expiry select
- the activity indicator, market status badge, Online/Offline badge, a **Connect FYERS** button (setup mode opens a help drawer with the env-var commands; login mode links to `/api/auth/start`) and the status pill (Demo data / FYERS setup / Login required / Live / Stale / Offline, with the error as its tooltip)
- "Price HH:MM:SS · Chain <as-of>"
- a chart settings gear and a theme toggle

### Visual style
- Dense, dark trading-terminal look. Inter / Segoe UI at 14 px base. Small uppercase eyebrow labels (10 px, 800 weight, letter-spacing). Rounded panels.
- Dark tokens: `--bg:#0b141a --surface:#111d25 --surface-hi:#17252e --surface-low:#0f1920 --line:#24343e --line-strong:#39505d --text:#e8f1f4 --muted:#8ba0ac --muted2:#647a87 --accent:#5ccfc1 --blue:#77b8e7 --green:#39bea3 --red:#e07883 --amber:#e6b766`.
- Light theme: `--bg:#eef3f6 --surface:#fff --text:#18303b --accent:#158d83 --green:#138c73 --red:#c95560 --amber:#a46812` and so on. **[CUSTOMISE brand]**
- The logo is a rounded square in the accent colour with a pulse line.

### Persistence
Save these in browser `localStorage`, with versioned keys:
- pane sizes, timeframes, Scalper Mode, Expand Charts
- GEX overlay, chain range, pinned contracts
- indicator settings per chart slot, chart settings
- tape and profile preferences and profile layouts

## 8. Terminal page (`/`)

The layout is a grid: a 48 px market strip, the chart workspace, a draggable horizontal splitter, then the lower panels.

### Market strip
- "MARKET WORKSPACE · NIFTY intraday", Spot, Futures (falling back to the chain's `fp` with a tooltip) and Basis.
- The **NIFTY 50 breadth** widget: an equal-count advancers/decliners/unchanged bar, with coverage and Stale/partial labels.
- Buttons: Reset panes, **Expand Charts**/Show Panels, the **Scalper Mode** checkbox and **Reset ATM**.

### Charts
- **Normal layout:** three resizable columns.
  1. NIFTY Futures
  2. NIFTY Spot over India VIX (resizable rows)
  3. ATM CE over ATM PE (resizable rows)
- **Scalper Mode:** CE | Spot | PE.

Each chart panel contains:
- **Title:** for options, ‹ › strike steppers (step = 50) and the build-up tag. The subtitle shows the expiry.
- **Header price** (live quote, else the last close) and the day change % versus the previous close (FYERS `changePercent`, else ltp/prevClose).
- On Spot: a **GEX** overlay toggle that draws the call wall, put wall and flip lines.
- On options: an ⓘ button that opens the contract drawer.
- An expand button and a timeframe menu: `1m 5m 15m 1h Daily`.
- An **Indicators** button with an active-count badge.
- A source watermark: DEMO / FYERS / FYERS · PARTIAL HISTORY / FYERS · LOADING HISTORY.
- A "»" jump-to-latest button.

### Canvas candle chart (`charts.js`)
- Candlesticks with the price scale on the right and a time axis.
- Drag to pan, wheel to zoom, and a draggable price scale.
- A crosshair with an OHLC(V) readout.
- An optional grid. The 5-minute and hourly guides stay visible.
- A bar-close countdown.
- Optional volume bars (Futures/CE/PE only; off by default).
- Higher timeframes are aggregated from 1-minute candles on session boundaries.
- Views stay synchronised when the timeframe changes.

### Spot OI/Volume profile
A selector on the Spot chart: **Profile Off / OI Profile / Volume Profile** (default OI).
- It shows the N nearest strikes to spot (1–50, default 10, set in Chart settings) as horizontal bars from the right edge: CE (red) above PE (green), on a shared scale. The bars never change the chart's price scale.
- A second selector sets the change baseline: **Δ 30 min** (default) / Δ last snapshot / Δ since open / No change.
  - Growth is drawn as a brighter bar tip.
  - A decline is a dashed outline out to the former length.
  - The three largest changes are labelled.
  - Hovering a bar shows a tooltip.
- The caption shows the snapshot time and the baseline time.

### Indicators (`indicators.js` + `indicator-settings.js`)
- A pure registry of overlays. All start disabled.
- **Bollinger Bands:** 20-bar SMA, 2 population standard deviations.
- **Supertrend:** 10-bar Wilder ATR × 3. Do not connect the line across trend flips.
- **Five SMA-seeded EMAs:** 9/21/50/100/200, each one hideable, in colours `#e6b766 #77b8e7 #bd94ee #f28c68 #65bbb4`.
- **Session VWAP:** HLC3 × volume, resetting each IST session.
  - Hidden on Daily charts.
  - Needs positive volume, so it shows "unavailable" for Spot and VIX.
  - Shows a partial-history note if the history starts after 09:15.
- **Donchian:** 20 bars, including the current bar, plus a midpoint.
- Lookbacks use the full loaded history and do not restart on pan or zoom.
- Settings are per chart slot. The dialog has Apply to chart / Cancel / Reset defaults.
- A legend shows the active values.

### Lower panels
Three resizable columns. Below 1500 px wide there are two: the chain plus a tabbed Quick analysis | GEX panel.

**Compact chain (ATM ±5):**
- **Chain** and **Compare** tabs, each keeping its own scroll position.
- Clicking a quote selects that CE or PE for the charts.
- Stale LTPs are dimmed: the contract has not traded today, or its last trade is outside the current bid/ask.

**Mini GEX:**
- net GEX, the net-to-gross ratio and the walls/flip versus spot
- a compact profile around spot

**Quick analysis**, top to bottom:
1. **Direction:** sentiment, score, a five-step meter and an action pill (green for a CE bias, red for a PE bias, grey for no trade).
2. The five factor cells, coloured by score.
3. A collapsible **Factor evidence** section.
4. A **Contract quality** table for the CE and PE: score, label, components, 15m response and Bias. These rows redraw at most once a second.
5. **Live flow** (live feed only), for the futures, CE and PE:
   - LTP vs the day VWAP
   - buy share = buy qty ÷ (buy + sell qty)
   - bid size ÷ ask size
   - position in the day's high–low range
   - change vs the previous close
   - for options: θ per hour and the 15-minute breakeven ≈ (spread + 15 minutes of θ) ÷ |δ|

   Below the rows:
   - the ATM straddle and its change since the first snapshot
   - ATM IV and its change since the open
   - the rest-of-day 1σ range = spot × IV × √(minutes left ÷ (252 × 375))
   - basis

When a new analysis arrives, only the Direction block redraws.

### Other Terminal pieces
- **Contract drawer:** bid, ask, spread, volume, OI, ΔOI, IV, delta, theta and a Pin to comparison button.
- **Alerts** (toasts stacked bottom-right, plus desktop notifications when the tab is hidden and permission is granted):
  - **GEX level alerts:** spot crosses the call wall, put wall or flip, at most once per level every 5 minutes.
  - **Setup alerts** (on by default): a setup turns Ready. Shows the side, summary, room and suggested contract, at most once per setup and side every 20 minutes. The toast stays for 20 s; clicking it opens Strategies.
- **Chart settings dialog:**
  - grid
  - show volume
  - GEX level alerts
  - setup alerts
  - profile strike count
  - market profile row size, sessions and developing POC

## 9. Option Chain page (`/option-chain`)

- **Header:** range (11 / 21 / 41 strikes / Full), an expiry select and **Use on Terminal →**, which applies the draft expiry and contracts to the Terminal.
- **Summary strip:** underlying, selected CE, selected PE, OI PCR and ATM IV.
- **Full table:**
  - CE side: LTP, bid, ask, OI, ΔOI with its build-up tag, volume, IV, ⓘ
  - a centre STRIKE column with an ATM marker
  - the PE side mirrored
  - OI heat shading
  - stale LTPs dimmed

## 10. GEX page (`/gex`)

- Scope: Selected expiry / Several expiries (sums the profiles and curves).
- Key metrics: modeled net GEX, net-to-gross ratio with an interpretation, and spot distance from the flip.
- A per-strike net GEX bar chart, trimmed around the levels.
- A modeled gamma curve (net vs spot) with the flip, spot and high/low extrema.
- **Session charts** from `/api/gex-session`:
  - a **net gamma** line, green above zero and red below
  - a three-line exposure chart (call, put, net)
  - levels through the session
  - gaps stay open
- A method note: this is an estimate and dealer inventory is unknown.

## 11. Analytics page (`/analytics`)

From top to bottom:

1. **Options tape** (`/api/tape`, from saved 1m candles only):
   - ATM ±5 strikes in 5- or 15-minute buckets.
   - Views:
     - **Ribbons:** CE volume drawn up and PE volume down, square-root scaled, coloured by the bucket's premium direction.
     - **Bubbles:** area proportional to volume.
     - **LTP / Chg / Chg%:** numeric grids.
   - **Spike:** bucket volume ≥ 2× the contract's average over its previous 20 traded buckets (once it has 5). Shown as an amber cap.
   - **Broad spike:** at least 30% (and at least 3) of the ATM ±10 contracts that traded in the bucket spiked together. Gets an amber column band.
   - A CE/PE/Both filter.
   - A **Spot** row: bucket close tinted by its change.
   - Hover card: OHLC, volume and its multiple of the average, the contract's session VWAP, OI/ΔOI from the chain snapshot in that bucket, and the build-up tag.
   - **‹ date ›** steps through earlier saved sessions of that expiry's week. Past sessions are cached and do not refresh.
   - Refreshes every 15 s while the market is open.
2. **NIFTY vs CE vs PE** premium response, indexed to 100 for the latest session.
3. **ATM straddle vs VWAP** (`/api/straddle`):
   - ATM is re-picked each minute from the spot close.
   - VWAP is weighted by the CE + PE volume.
   - Shows the current side ("expanding, favours buyers" / "decaying, favours sellers") and since when.
4. **IV smile and skew** (CE IV and PE IV by strike).
5. **PCR trend and near-ATM OI trend** through the session.
6. **ATM straddle, ATM IV and PCR series, plus max pain**, from the chain summaries.
7. **OI map** around ATM:
   - ΔOI bars with build-up tags
   - a toggle for the baseline: previous close or previous snapshot
8. **OI by strike through the session** (`strike-oi.js`):
   - ATM ± 3 strikes, in CE and PE panels
   - amber = ATM, violet = ITM, blue = OTM
   - an absolute / change-since-first-snapshot toggle
   - a legend with the latest value and its change
   - gaps over 12 minutes stay open
9. **OI flow card:**
   - largest call/put additions and cuts over about 30 minutes
   - IV change since the open
   - the call/put OI walls and how they moved

## 12. Market Profile page (`/market-profile`)

`market_profile.py` + `/api/profile`, built from saved 1m candles only.

### What is drawn
- The latest N sessions (5/7/10, default 7) side by side on one shared price axis.
- Row size 5/10/20/25 points (default 10). Each row is labelled by its lower bound.

### Letters
- One TPO letter per half hour: A = 09:15–09:45 … M = 15:15–15:45.
- Each session gets a value area (70%, grown from the POC by adding the larger of the next two rows above or below) and a TPO POC.
- Left bars show futures volume at price, with the volume POC in orange.
- Green marks tails, purple bands mark single prints, and flat extremes are labelled "poor high"/"poor low".
- Open/close markers and the session VWAP line.
- **Developing POC:** after each half hour, colour that period's letter amber on the row that was the POC at the time. This can be switched off.
- Lines across the chart: previous day high/low, previous month high/low and the last price.

### Spot / Futures toggle
- **Spot:** letters come from spot; futures volume and VWAP are shifted onto spot prices by each minute's basis.
- **Futures:** uses the front-month contract (the one with the most volume that day). Mark the "ROLL" day.

### Controls
- − / + / Fit zoom. Below 9 px per row, letters become blocks.
- ◀ Earlier / Later ▶ / Latest paging.

### Right-click menu (long-press on touch)
- Split this profile / Split all / Unsplit: lay the letters out in their half-hour columns. Browser only.
- Split at letter X / Join split: two profiles, each with its own value area and POC.
- Merge left/right (up to 10 sessions) / Unmerge: a composite profile. Refused across a futures roll.
- Reset layout. Layouts are saved by date.

### Profile levels table
- the latest POC, value area and initial balance
- the previous day's high, low, POC and value area
- naked POCs and untested poor highs/lows from the last 20 sessions
- single prints
- the previous month's range
- each level's distance from the last close

### Performance
- Completed sessions are cached on the server for 15 minutes.
- Refresh every 10 s while the page is visible on a live market.
- Coming back to the page refreshes at once if the data is at least 10 s old.

## 13. Strategies page (`/strategies`)

### Live setup cards
`setups.py` evaluates the setups once per completed minute, from the cached candles and the latest chain. It must not call FYERS.

**Shared filters:**
- **Buyer time window:** 09:20–14:45, or 09:20–13:30 on expiry day.
- **Room to the next level:** ≥ max(25 pts, 0.75 × the 30-minute 1σ move from ATM IV).

**Key levels:**
- the top 3 CE OI strikes (resistance) and top 3 PE OI strikes (support) within 600 pts
- the GEX walls and flip
- the previous day's high/low
- the opening range high/low
- the spot-equivalent futures VWAP

**Average bar:** the average 5m bar range of the previous 20 bars. Every rule uses completed bars only.

**The six setups:**

1. **Range breakout:**
   - A box of 6–24 bars, width ≤ 3 × the average bar and ≤ 0.5% of spot.
   - The breakout close is beyond the box by max(10% of the width, 0.02% of spot).
   - The breakout bar's range is ≥ 1.2 × the average and it closes in its outer 30%.
   - Futures volume ≥ 1.3× the prior 20 bars.
2. **Opening range breakout:**
   - The opening range is ≤ 0.6% of spot.
   - The break happened in the last two bars and held for 2 closes, or broke on ≥ 1.5× volume.
   - W agrees.
   - Before 11:30.
3. **Trend pullback:**
   - T and W are aligned (≥4/≥4 or ≤2/≤2).
   - The pullback touched VWAP or the 20 EMA without a close through it.
   - The latest bar resumes the trend.
4. **Key-level reversal** (PE at resistance, CE at support):
   - Price tested the level and closed back away from it.
   - A rejection bar.
   - Writers defending the strike: OI added at that strike over the 30-minute window.
   - Not against a maximal trend.
5. **Momentum burst:**
   - Bar range ≥ 2× the average, closing in its outer 25%, on ≥ 2× volume.
   - O agrees (≥3.5 / ≤2.5).
6. **Negative-gamma breakdown** (PE only):
   - Spot closes below the flip after closing above it within the last 6 bars.
   - Net gamma is negative.
   - Volume ≥ 1.2×.

**States:** Ready · Triggered · checks open · Forming · Off · No data.

**Each card shows:**
- the checklist, level, room vs need and an invalidation price
- the **suggested contract**: the best of ATM / ITM 1 / OTM 1 by contract quality, preferring |δ| ≥ 0.40
- for active cards, a mini 5m chart with the trigger (amber), stop (red, dashed) and target (green, dashed)

### Signal log (forward test)
- Record a signal when a setup turns Ready on a live market. Cooldown 20 minutes per setup and side.
- Outcome:
  - NIFTY points after 15 and 30 minutes, and the best/worst within 30 minutes
  - the ATM premium change after 15 and 30 minutes, and its best/worst within 30 minutes
- Outcomes are computed in a worker thread when the page loads, then saved.
- The stats table shows, per setup, the % of signals whose premium was higher after 15 minutes, plus the averages.

### Trade journal
- **Add a trade:** side, strike, expiry, quantity, entry (an **LTP** button fills the live price), setup and a note.
- Snapshot the context at entry: spot, the direction score and action, the Ready setups, the contract's quality and response, and with/against/without bias.
- **Close:** enter an exit price; blank uses the live price.
- **Delete:** needs a second click to confirm.
- **Stats:** win rate, average win/loss, net P&L before charges, and results by setup and by bias.

### Backtest
- `backtest.py` replays the last 20/40/60/90 sessions through the same rules.
- It runs only outside weekdays 09:00–15:45. If that window begins, stop a running backtest.
- It runs as a separate below-normal-priority process with a read-only database connection.
- Chains are rebuilt from the summaries. Approximations are listed with each result.
- Progress is polled every 3 s.
- The result goes to `.local/backtest-result.json`. CLI: `python server/backtest.py --days 40 --out …`.

## 14. News and Watchlist

### News (`news.py` + `news.js`)
- An on-demand RSS cache with per-feed TTLs **[CUSTOMISE feeds]**:
  - Zerodha Pulse (180 s)
  - Zerodha Market Intel bulletin
  - NSE circulars
  - RBI press releases
  - CNBC markets
  - Bloomberg markets
- Size limit: 512 KB per feed.
- Keep items that match market-relevant terms: NIFTY/Sensex/Bank Nifty, F&O, expiry, VIX, FII/DII, RBI policy, CPI/GDP, Fed, crude, yields, rupee.
- Keep heavyweight-stock moves.
- Exclude personal-finance noise: MF/SIP, IPOs, tips and so on.
- In the browser: poll while the page is active, highlight new items and remember the ones already seen.

### Watchlist
- NIFTY 50, futures, India VIX and the `WATCH_INDICES` rows: last price and change vs the previous close. Show dashes for missing symbols.
- Pinned contracts, each with its LTP and a detail button.

## 15. Scripts, tests, docs

- `scripts/install-autostart.ps1` registers a Windows scheduled task at 09:00 IST on weekdays to run `python server/service.py` from the checkout while the user is signed in. `remove-autostart.ps1` removes it.
- `scripts/compact-snapshots.py` takes `--dry-run`, `--thin-raw-older-than DAYS` (keep one raw response per 15 minutes) and `--vacuum`.
- `scripts/verify-project.py [--url http://127.0.0.1:4174]` checks local imports and links in `dist/` and, if the server is running, that the served files match on disk.
- Tests:
  - `node --test tests/*.mjs` for indicators, aggregation, chart views, profile layout, tape, news UI, contract scoring and live-update patching
  - `python -B -m unittest discover -s tests -p test_*.py` for chain normalisation, GEX, meter factors, the store merge rules, setups, backtest, profile, tape, straddle, breadth, indices, news, session-hours boundaries and the API in demo mode
  - Test the **joins** too, not only single functions: collector → browser messages, saved candle → live candle, and demo → live.
- `README.md` documents running the app, session hours, collection, every formula above and validation. `.gitignore` covers `.local/`, `__pycache__/`, `*.pyc`, `*.log`, `*.zip` and `*.7z`.

## 16. Build order (finish and test each phase before moving on)

1. **Skeleton + demo:** `market_session`, store, `service.py` serving `dist/` with `/api/state` in demo mode. Build the shell (sidebar, top bar, theme, routing) and a demo fixture in `data.js`.
2. **Charts:** canvas candle renderer, timeframes, pan/zoom/crosshair, the Terminal layout with splitters and Scalper Mode, indicators and indicator settings.
3. **FYERS live path:** login, socket (fresh connection per change), tick → candle, flush loop, the WebSocket stream, the browser live patching, the history audit and `/api/history`.
4. **Chain + GEX:** chain loop, normalisation, GEX, summaries, the compact chain, the Option Chain page, the GEX page, the spot OI profile and build-up tags.
5. **Quick analysis:** directional meter, contract quality, live flow, alerts.
6. **Analytics:** tape, straddle, strike OI, OI flow, IV smile, PCR.
7. **Market Profile**, then **Strategies** (setups, log, journal, backtest).
8. **Breadth, indices, news, watchlist**, then scripts, README and the full test suites.

**Acceptance:**
- Both test suites pass.
- `verify-project.py` passes.
- The app runs fully in demo mode without credentials.
- With credentials, the first market-hours run should be checked against real FYERS responses: field names, Greek units, OI units, the VIX history, futures resolution, reconnection and the history-to-live candle hand-off.
