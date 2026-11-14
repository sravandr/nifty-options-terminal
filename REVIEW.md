# NIFTY Terminal: whole-codebase review

Reviewed on 14 Nov 2026 (a Saturday, market closed) at commit `5ef8ccc`, branch `fable-review`. No source file was changed.

**How to read this.** Each finding is marked:

- **Reproduced**: I ran it and saw the wrong result (script, running app, or your saved database).
- **Read**: found by reading the code; not executed.

**What I ran.**

- `node --test tests/*.mjs`: 81 pass. `python -B -m unittest discover -s tests -p test_*.py`: 89 pass.
- `python server/service.py` with no FYERS credentials in the shell, so it served saved data only and made no broker calls. Pages opened in a browser.
- Read-only queries on `.local/terminal.sqlite3` (3.18 M candles, 45,220 chain snapshots).
- Repro scripts against the real modules, using temporary databases.

**What I did not do.** No live-market run: every feed finding comes from simulated ticks. I did not open `.local/auth.json` or the FYERS logs.

**The short version.** All 170 tests pass and none of them catches the bugs below, because they test functions one at a time with demo-sized numbers. The bugs live in the joins: collector to browser, saved candle to live candle, demo data to live data.

---

## 1. Architecture map

Two processes' worth of code, no build step:

- **Collector** (`server/`, Python, aiohttp, one process). `service.py` (1,423 lines) holds a single `Collector` object that does everything: FYERS login, market socket, candle building, chain polling, history audit, setups, signal log, HTTP and WebSocket API.
- **Browser app** (`dist/`, plain ES modules). `app.js` (116 KB) holds page state, HTML templates, fetching and events. `data.js` is the data layer, `charts.js` the canvas renderer, `indicators.js` the overlays.
- **Storage**: SQLite in `.local/terminal.sqlite3` (1.07 GB).

```mermaid
flowchart LR
  subgraph FYERS
    WS[Market socket<br/>ticks]
    REST[REST: optionchain,<br/>history, quotes, market_status]
  end
  subgraph Collector["server/service.py (one event loop)"]
    TICK["tick()<br/>quotes + pending 1m candles<br/>volume = day-volume delta"]
    FLUSH["flush_loop() every 0.5 s<br/>completed minute -> SQLite + cache<br/>then direction + setups"]
    CHAIN["chain_loop() every 3 min<br/>normalize_chain + GEX"]
    AUDIT["history_audit_loop() every 15 min<br/>FYERS 1m history overwrites stream rows"]
    DB[(SQLite: candles,<br/>chain snapshots, summaries)]
  end
  subgraph Browser["dist/"]
    DATA["data.js<br/>liveBars per symbol,<br/>aggregate 1m -> 5m/15m/1h/1D"]
    CH["charts.js + indicators.js<br/>canvas"]
    APP["app.js<br/>pages, panels, patch-on-tick"]
  end
  WS --> TICK --> FLUSH --> DB
  REST --> CHAIN --> DB
  REST --> AUDIT --> DB
  FLUSH -- "WS: quotes + forming bar, analysis" --> DATA
  CHAIN -- "WS: chain / snapshot" --> DATA
  DB -- "GET /api/history, /api/tape,<br/>/api/chain-session" --> DATA
  DATA --> CH
  DATA --> APP
```

**Price path.** FYERS tick → `Collector.tick` (`service.py:571`) updates `quotes[symbol]` and a pending 1-minute candle keyed by the trade's minute → `flush_loop` (`service.py:639`) saves finished minutes and broadcasts changed quotes plus the forming candle → `updateLiveQuotes` (`data.js:190`) patches the browser's 1-minute array → `aggregateLive` (`data.js:250`) builds the chart timeframe → `draw` (`charts.js:199`).

**Volume path.** Per-minute volume is the change in FYERS' cumulative day volume between ticks (`service.py:611-620`). The 15-minute audit later replaces those minutes with FYERS' own history (`store.py:114`).

**Entry points.** `python server/service.py`; `python server/backtest.py`; `dist/index.html` → `app.js`; `scripts/*.py|ps1`.

**Claude API.** There is none. See section 4.

---

## 2. Correctness bugs, by severity

### High: a trader sees a wrong number

**H1. A chain can be saved and shown under the wrong expiry.** *Reproduced.*
`server/service.py:707-721`, `server/analytics.py:144`

- **Root cause.** `fetch_chain` decides which expiry to *request* before the network call, but decides what to *label* the reply after it, from whatever `self.expiry` is by then. `normalize_chain` stamps the label it is handed and never checks the contracts in the reply.
- **Scenario 1, restart.** You had 20 OCT selected (not the front week). The collector restarts, so its expiry list is empty and the request goes out with no expiry. FYERS answers with the front week. Result in my repro: label `20 OCT 2026`, contracts inside `13OCT2026`, saved to SQLite under 20 OCT.
- **Scenario 2, switch during a refresh.** The 3-minute refresh of 13 OCT is in flight; you pick 20 OCT; the 13 OCT reply lands last. Result: selected 20 OCT, chain on screen is 13 OCT's, and the only snapshot saved is 13 OCT's data filed under 20 OCT.
- **Damage.** Wrong OI, IV, GEX walls and symbols for the selected expiry until the next refresh. The bad snapshot stays in the database and can become the session's "since open" baseline for OI flow and the straddle.
- **In your data.** I scanned every snapshot from the last 20 days and the first snapshots after all 132 process starts: no mislabelled chain. You have kept the front expiry selected, so this has not bitten yet.

**H2. The chart misses the last half-second of every minute.** *Reproduced.*
`server/service.py:652-673`, `dist/data.js:196-205`

- **Root cause.** `flush_loop` first deletes finished minutes from `pending_candles`, then builds the browser message by looking the same candles up again. For a quote whose trade was in the minute just finished, the lookup returns nothing, so the browser never gets that minute's final state.
- **Scenario.** Futures trade 101 at 10:00:58 (broadcast at 10:00:59.4), then 104.5 at 10:00:59 on 900 more volume. Saved candle: high 104.5, close 104.5, volume 1,400. Chart candle: high 101, close 101, volume 500. Header price says 104.5 while the candle beside it closed at 101.
- **Damage.** Every 1m close, and so every 5m/15m/1h close, high, low and volume on a live chart can be off by the final ticks. Indicators and the 15m premium response read those bars. It heals only when the 15-minute audit triggers a refetch, and only for charts on screen at that moment (see H3).

**H3. After a reconnect the chart keeps a hole.** *Read.*
`dist/app.js:686-694`, `dist/app.js:527`, `dist/app.js:712-715`

- **Root cause.** When the browser's WebSocket drops (server restart, laptop sleep) it reconnects and gets a fresh snapshot, but candle history is only fetched when a chart has *no* candles (`loadHistory` returns early on `hasLiveCandles`). Minutes missed while disconnected are never requested.
- **Second path.** The audit's `history` message only refreshes charts currently on screen. A strike you viewed earlier keeps its unaudited live bars until you reload the page.
- **Damage.** Missing minutes, wrong aggregated bars and wrong indicator values, with a "Live" badge, for up to 15 minutes or until reload.

**H4. Analytics "NIFTY vs option premiums" shows three months, labelled as today.** *Reproduced in the running app.*
`dist/app.js:347-352`

- **Root cause.** `candles('spot')` returns the whole loaded history (up to 93 days), and `performance()` divides the last close by the first.
- **Seen.** Under "5-minute session · FYERS" and "Indexed to 100 at the start of the visible FYERS session": NIFTY +3.38%, CE +1586.50%, PE −89.34%.
- **Also wrong.** The three lines are plotted by array index, not time, and the series have different lengths, so the same x position is a different date on each line.

**H5. Live mode silently shows demo numbers.** *Reproduced.*
`dist/data.js:241`, `dist/data.js:246`, `dist/data.js:321`

- **Root cause.** `optionQuote`, `optionChain` and `analysisSnapshot` fall back to the demo fixture whenever the live lookup finds nothing, instead of returning "no data".
- **Seen.** With a live chain loaded: a strike outside the loaded chain returns LTP 17.79, OI 159,134, IV 14.2 (fixture math, no symbol). An expiry whose chain has not arrived returns a 19-strike demo chain.
- **Where it shows.** Pinned contracts and the Watchlist, the detail drawer, the Option Chain page right after choosing a far expiry, journal "LTP", the suggested contract.

### Medium

**M6. Stream volume is merged with MAX, so split minutes lose volume.** *Reproduced.*
`server/store.py:121-124`, `server/service.py:264-266`

- A minute that reaches storage in two pieces keeps the larger piece's volume instead of the sum. In the repro a late 300-lot tick left the minute at 1,400 instead of 1,700.
- Pieces happen on a late tick after the flush, a collector restart mid-minute, or a PC clock running ahead of the exchange (see M12).
- The audit repairs symbols it still audits. In your database 4,345 in-session candles older than three days are still stream-sourced, across 127 option symbols that left the audited set.

**M7. Futures volume checks use "2 calendar days", which breaks Mondays and inflates every open.** *Reproduced on your saved data.*
`server/service.py:315`, `server/service.py:327`, `server/analytics.py:540-555`, `server/setups.py:134-135`, `server/setups.py:192-199`

- **Monday.** Two calendar days back is the weekend, so the volume factor has no baseline until 21 bars exist. On Mon 9 Nov it was unavailable until 11:01, so Direction stayed "No trade / wait" and the opening-range setup (valid only to 11:30) could barely fire. Same after any holiday.
- **Other days.** The first bars are compared with yesterday's afternoon. Wed 11 Nov 09:21: "volume 12.34× prior 20 bars", V = 5. Every opening bar passes the 1.3×/1.5×/2× setup volume checks for that reason alone.

**M8. Demo-sized constants applied to live OI.** *Reproduced in the running app.*
`dist/app.js:260`, `dist/app.js:356`, `dist/data.js:14`

- FYERS OI is in units; near-ATM ΔOI in your last chain is 13.3 M. The Analytics ΔOI bars divide by a fixed 30,000: 9 of 11 bars were pinned at 100%.
- The Option Chain heat shading divides OI by a fixed 400,000, so nearly every cell is at full heat.
- `short()` only knows "K": 7.5 M prints as `7500.0K`.

**M9. Price axis: rounded labels at unrounded positions, and the GEX overlay squeezes the candles.** *Reproduced (labels); read (overlay).*
`dist/charts.js:221`, `dist/charts.js:255`, `dist/charts.js:270`, `dist/charts.js:53-54`

- The axis draws 5 evenly spaced prices and rounds spot and futures labels to whole points. On a 12-point view the line labelled `25,428` is at 25,428.25 and `25,425` is at 25,425.20. The last-price and crosshair tags also drop the decimals (25,428.65 shows as 25,429).
- With the GEX overlay on, the call wall, put wall and flip are forced into the y-range. Walls a few hundred points away flatten the candles.

**M10. The chart header price has three writers and two sources.** *Read.*
`dist/app.js:170`, `dist/app.js:557`, `dist/app.js:607-608`

- First render writes the last candle's close; each tick writes the quote LTP; each history reload writes the candle close again. With H2 these disagree every minute, so the number depends on which code ran last.

**M11. "Market hours" means three different things, and off-hours candles are stored.** *Reproduced in your database.*
`server/service.py:86-89` (09:00–15:40) vs `server/store.py:34-38`, `server/analytics.py:393-401`, `dist/indicators.js:144` (09:15–15:30)

- Stored outside 09:15–15:29: spot 387 candles (09:03 to 17:45), VIX 263 (one at 00:00), futures 545 (to 15:39, from FYERS history).
- `/api/history` filters to 09:00–15:40, so charts show pre-open and post-close bars on days the collector ran live and not on other days. The analytics cache (`service.py:243`) is not filtered at all.
- On the 12 most recent days the day's last bar equals the 15:29 close, so daily closes were not affected. 5-minute buckets and day bar counts are.

**M12. "Live or stale" compares the exchange's clock with your PC's clock.** *Read; I did not measure your clock.*
`server/service.py:276-278`, `server/service.py:652`

- If the PC clock is more than 15 s ahead of the exchange, the feed reads "stale" all day even while ticks arrive: no signals are logged, breadth stops, Direction never issues a bias.
- If it is a few seconds ahead, each minute is flushed early and the rest arrives as fragments, which loses volume through M6.

### Low

| # | What | Where | Status |
|---|---|---|---|
| L13 | ATM IV is the mean of CE and PE IV even when one is 0, which halves it. Spot silently falls back to the middle strike when FYERS omits it. | `analytics.py:184`, `analytics.py:158-159` | Read |
| L14 | A live bid or ask of 0 (no quote) is replaced by the old chain value. | `data.js:238` | Read |
| L15 | 1h bar countdown assumes 60 minutes; at 15:20 the day's last bar shows `55:00` with 10 minutes left. | `charts.js:67` | Reproduced |
| L16 | Basis is always styled green, even when negative. | `app.js:251` | Read |
| L17 | One `self.error` string is shared by five loops; the chain loop clears errors set by the others. | `service.py:691`, `734`, `803-805`, `852` | Read |
| L18 | A partial in-flight candle replaces a complete saved one in `/api/history`, in the tape, and in the browser. | `service.py:1017-1019`, `1113-1115`, `data.js:201` | Read |
| L19 | Autostart task: a 2-day time limit plus "ignore new instance" and a process that never exits means day 2 is skipped and day 3 races the kill. The task is not installed on this PC today. | `scripts/install-autostart.ps1:10-11` | Read |
| L20 | Backtest feeds the direction score 65 days of spot; live feeds 93. The 60-day return and long EMAs differ, so backtest signals are not the live rules. | `backtest.py:153` | Read |
| L21 | Importing `service` for tests builds the real `Collector`, opens the production database and runs DDL on it; test databases are created inside `.local/`. | `service.py:954` | Seen during the test run |

### Checked and found correct

- 5m, 15m, 1h and daily buckets are aligned to IST and the 09:15 open (`data.js:249`).
- Bid/ask-only updates do not create or change candles; a reconnect drops the volume baseline; the audit overwrites stream rows.
- Non-finite numbers are sent as `null`.
- No credentials in tracked files; FYERS keys come from environment variables.

---

## 3. Structural problems: why the same bugs keep coming back

**1. Every calculation exists several times, each slightly different.**

| Calculation | Copies | Where |
|---|---|---|
| Time bucketing | 4 | `data.js:249`, `indicators.js:127`, `analytics.py:280`, `tape.py:34` |
| Session and market hours | 36 lines of literal `555`, `930`, `375`, `9 * 60`, `15 * 60` | across `server/` and `dist/` (M11, L15) |
| VWAP | 5 | chart overlay, direction factor, setups, tape, plus FYERS' own in Live flow. The chart's futures VWAP and Live flow's "vs VWAP" are different numbers for the same contract. |
| K / L / Cr formatting | 5 | `data.js:14`, `charts.js:120`, `intraday.js:7`, `tape.js:28`, `strike-oi.js:5` |
| `escapeHtml` | 6 | one per UI module |

Fixing one copy leaves the others, which is how a "fixed" bug reappears on a different page.

**2. There are two candle pipelines with four different merge rules.**
Saved candles and in-flight candles are merged in `store.py:121`, `service.py:256`, `service.py:1017` and `data.js:196`, each with its own rule. H2, H3, M6 and L18 are all this one seam. Nothing states what a finished minute is or guarantees the browser ends up with the saved one.

**3. There is no single answer to "what is the price of X".**
Spot comes from the module global `SPOT`, the quote, `chain.spot` (up to 3 minutes old) or the last candle close, chosen ad hoc per call site (M10). `SPOT`, `FUTURE`, `ATM` and `EXPIRIES` are mutable exported globals in `data.js`.

**4. Demo data lives inside the live accessors.**
"No live value" and "demo mode" are the same code path (H5), and display constants were tuned on demo numbers (M8). Your earlier spot-scaling bug is this class.

**5. `app.js` renders twice.**
`render()` rebuilds the whole page from templates. Then about ten `refresh…Ui` functions patch the same DOM on each tick by position (`items[3]`, `values[2]`, `summary.children[1]`). Every template change needs a matching patch change, and nothing checks that they agree (M10, L16).

**6. The chart has no layout model.**
The plot margins `8`, `10`, `66`, `36` are typed out in `draw` and again in five pointer handlers (`charts.js:208`, `374-393`). Volume is painted over the bottom 18% of the price pane rather than in its own pane (`charts.js:82`). Any layout change has to be repeated by hand in every handler, which is why volume display kept needing fixes.

**7. `Collector` is one 1,400-line object with hidden state.**
Feed, candles, chain, signals, breadth and HTTP share one class. Seven attributes are created on first use through `self.__dict__.setdefault` or `getattr` defaults, because tests build the object with `__new__` and skip `__init__`. The real object and the tested object are not the same shape.

**8. The tests cannot see these bugs.**
There is no test that pushes ticks in at one end and asserts what the chart array holds at the other, and fixtures use demo-scale OI.

---

## 4. Claude API usage

**There is no Claude API code to review.** I searched tracked files, both branches and all three commits, the ignored folders (`.local/` backups, `output/`, `tmp/`), and the old Codex worktree for `anthropic`, `claude` and `sk-ant-`: no matches. The `anthropic` package is not installed. The only AI-related name is `.openai/hosting.json`, a hosting config.

So cost, error handling, prompt robustness and key handling cannot be assessed. If the chart-analysis feature lives in another folder or was never committed, point me to it.

---

## 5. Performance hotspots on live updates

Measured on this PC against your database.

**Collector (everything below blocks the one event loop, so ticks and browser updates wait):**

| What | Cost | How often |
|---|---|---|
| `directional_meter` over 24,001 spot bars | 484 ms | every completed minute (`service.py:663`), right at the candle close; again on every browser connect and expiry change (`service.py:302`) |
| `normalize_chain` including the GEX flip scan (500 price samples × 101 strikes × 2 sides) | 293 ms per expiry | 4 expiries every 3 min (about 1.2 s); all 18 every 15 min (about 5 s, in 0.3 s slices) (`service.py:721`) |
| `/api/history` market-hours filter | 45 ms per request, plus serialising up to 36,000 bars | each chart load |
| Summary + compression in `put_chain` | 12 ms, plus the SQLite write | each chain |

**Browser:**

- `optionQuote` does a linear search of the chain per call; `chartPanel` calls `optionChain` five times per render just to read the first and last strike (`app.js:160`), about 20,000 row comparisons each.
- `refreshLiveUi` runs every 0.5 s and re-queries the DOM for every quote cell.
- Each chart frame re-sorts 101 strikes for the profile (`charts.js:238`) and allocates arrays with spread for the price range (`charts.js:54`).
- `render()` destroys and rebuilds every chart on almost any click.

**Storage:** 1.07 GB, 45,220 raw chain responses kept forever.

---

## 6. Proposed refactor plan

Small steps, each shippable alone, each with a failing test first. Order is by trader impact per unit of risk.

| Step | Change | Fixes | Risk |
|---|---|---|---|
| 1 | Label a chain from the expiry it was requested for, and reject a reply whose contracts do not belong to that expiry. | H1 | Low. One function. |
| 2 | Send each minute's final candle to the browser when it closes. | H2, most of M10 | Low to medium. One new field in an existing message. |
| 3 | On WebSocket reconnect, and on every `history` message, refetch the tail for all loaded symbols, not only charts on screen. | H3 | Low. More requests after a reconnect. |
| 4 | Analytics premium card: today's session only, plotted by time. | H4 | Low. |
| 5 | Live accessors return "no data" instead of demo fixtures; the UI shows "—". | H5 | Medium. Many callers assume a quote object; each needs a check. |
| 6 | One candle-merge function on the server, used by storage, cache, history and tape; stream pieces add volume. | M6, L18 | Medium. Touches stored data rules. |
| 7 | One session-calendar module in Python and one in JS (session bounds, in-session test, bucket). Replace the literals. | M11, L15 | Medium. Wide but mechanical. Needs decision Q2. |
| 8 | Futures look-back counted in sessions, not calendar days; a stated volume baseline at the open. | M7 | Medium. **Changes scores and setup triggers**; needs decision Q3. |
| 9 | Scale OI displays to the visible maximum; one number formatter. | M8 | Low. |
| 10 | Price axis: round tick values, decimals per instrument; GEX overlay policy. | M9 | Low to medium. Needs decisions Q4 and Q5. |
| 11 | One function writes the chart header price. | M10, L16 | Low. |
| 12 | Decide "stale" from when ticks were received, not exchange time vs PC time. | M12 | Medium. Changes when signals and bias switch on. |
| 13 | ATM IV and bid/ask fallbacks. | L13, L14 | Low. |
| 14 | Take direction and GEX off the event loop (worker thread, or keep daily aggregates instead of rescanning 93 days). | Section 5 | Medium. Concurrency. |
| 15 | Structure, later and optional: split `app.js` and `Collector`; no module-level collector so tests stop touching the real database; fix the autostart task. | Section 3, L17, L19, L21 | Higher. No visible change. |

Steps 1 to 5 remove every High finding and do not depend on each other.

---

## Decisions (answered 14 Nov 2026)

1. **Claude API.** Not used in this project; FYERS is the only external API. Section 4 stands as "nothing to review".
2. **Session hours.** Every day is 09:15–15:40 IST everywhere (the closing auction session extended the day). Pre-open candles (09:00–09:14) are dropped from charts and calculations. This applies in step 7.
3. **Volume baseline at the open.** Left to me. Chosen: compare each 5-minute futures bar with the same 5-minute slot averaged over the previous 5 sessions, falling back to the prior 20 bars counted in sessions (never calendar days) when fewer than 3 such sessions are saved. This removes both the Monday gap and the "every opening bar is a spike" artefact. It changes the V factor and the setup volume checks. This applies in step 8.
4. **GEX display.** The GEX levels bar panel on the Terminal page shows a fixed window of about 10 strikes centred on spot. The wall lines on the NIFTY Spot candle chart stay as they are. This applies in step 10.
5. **Spot and futures axis.** No decimals. Tick values will be round numbers so a whole-point label sits exactly on its line. This applies in step 10.

Steps run: 1 to 14 in order, one commit each.

---

## Fix log (steps 1 to 14 done on branch `fable-review`)

Each step is one commit with a failing test written first. Tests are in `tests/test_review_fixes.py` and `tests/test_review_fixes.mjs`. After step 14: 95 Node tests and 118 Python tests pass.

| Step | Finding | Status |
|---|---|---|
| 1 | H1 chain filed under the wrong expiry | Fixed |
| 2 | H2 chart missed the last half-second of each minute | Fixed |
| 3 | H3 hole after a reconnect; off-screen series never refreshed | Fixed |
| 4 | H4 Analytics premium card showed months as "session" | Fixed |
| 5 | H5 demo numbers in live mode | Fixed |
| 6 | M6, L18 split minutes lost volume; fragments replaced saved candles | Fixed |
| 7 | M11, L15 session hours in 36 places; now 09:15–15:40 in one module per side | Fixed |
| 8 | M7 Monday volume gap and "every open is a spike" | Fixed (changes the V factor and setup volume checks) |
| 9 | M8 OI shading and bars pinned at full on live data | Fixed |
| 10 | M9 axis labels off their lines; GEX levels panel now 10 strikes around spot | Fixed. Spot and futures tags stay without decimals (decision 5). The wall lines on the candle chart still stretch its price axis (not changed, decision 4). |
| 11 | M10, L16 header price had three writers; basis always green | Fixed |
| 12 | M12 stale/live depended on the PC clock | Fixed |
| 13 | L13, L14 ATM IV halved; zero bid replaced; chain without spot | Fixed |
| 14 | Section 5 direction score and chain modelling blocked the event loop | Fixed |

Not done (step 15, optional): splitting `app.js` and `Collector`, the shared `self.error` string (L17), the autostart task (L19), backtest look-back differing from live (L20), tests opening the production database (L21). VWAP is still computed in five places.

Not verified: nothing here has run against a live FYERS session. The feed fixes (steps 1, 2, 3, 6, 12) are tested with simulated ticks only.
