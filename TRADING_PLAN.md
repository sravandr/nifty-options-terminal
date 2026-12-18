# Trading plan: order placement, paper trading and live trading

Status: **Stage 1 built and tested (16 Dec 2026). Stage 2 built (17 Dec 2026), tested against a fake FYERS API, not yet checked live.** Stage 1: Paper mode, the broker interface, risk limits, kill switch, order-rate cap, unique order IDs, the append-only order log, the trading API, the order ticket, the Trades page, the top bar strip, charges and net P&L, chart lines (draggable SL/TGT, fill markers), realistic paper fills, the stuck stop-loss alert, SL/target on open positions and round-trip stats with a go-live check (`server/trading.py`, `dist/trading.js`). Stage 2: the `fyers` broker with order tags, lost-reply recovery, the order-update socket and book reads (`server/live.py`), the fake FYERS order API (`tests/fake_fyers.py`), the Live start lock with the start-up check, the public-IP check, the live square-off from 15:15, the Live panel on the Trades page, and deploy files for a Mumbai server (AWS or Oracle) and the home-PC fallback (`deploy/`). Not yet done: the Paper live-session checklist below, the server itself, the FYERS trading app, and the go-live checklist. Left to build: the journal link for live P&L history.

## Goal

Add order placement, positions, PnL, a tradebook and the features that come with them, without forking the terminal. Every analysis feature, past and future, keeps working the same in every mode. Only order *execution* differs.

## Decisions

1. **One codebase, one branch, one folder.** There will be no trading branch, no copied files, and no `if cloud:` checks scattered through the code. The mode is a per-machine setting.
2. **Three modes.**

   | Mode | UI | Orders go to | FYERS app | Static IP |
   |---|---|---|---|---|
   | **Normal** | Exactly as today; no trading UI | Nowhere | Current data app | No |
   | **Paper** | Trading UI, amber `PAPER` badge | Local simulator | Current data app | No |
   | **Live** | Trading UI, red `LIVE` badge | FYERS | New trading app | Yes |

3. **Switching between Normal and Paper** is a toggle in the app, with no restart.
4. **Live mode is set only in the server's config**, never by a UI toggle. The server refuses to start in Live mode without the trading app's credentials. Live runs only on the cloud server; the local terminal keeps the current data app in every mode.
5. **Build in two stages, back to back**, before the Claude subscription pauses:
   - **Stage 1:** the broker layer, Paper mode and every shared trading feature. It is usable on its own.
   - **Stage 2:** the live FYERS part and the cloud setup files, marked *built, not yet checked live* until the go-live checklist passes.
6. **Cloud hosting is set up later**, when live trading is wanted, possibly a month or more away. Until then the terminal runs in Normal or Paper mode.

## Architecture

### Broker interface (server)
All order actions go through a single interface with three implementations: `none`, `paper` and `fyers`. Its operations are: place, modify, cancel, list orders, list positions, list trades, funds/margin, and an order-update stream. The order ticket, Trades page, PnL, risk limits and journal links are written once against this interface.

### Paper mode must behave like FYERS from day one
- Same order lifecycle as FYERS: pending, partially filled, filled, rejected, cancelled. FYERS product types (intraday or margin) and FYERS symbol format.
- **Limit orders only.** Market orders are not allowed for retail algos.
- Price in steps of ₹0.05. Quantity in whole lots, with the lot size read from FYERS data and never hard-coded. The exchange's maximum quantity per order and price bands are enforced.
- Rejections are simulated too: lot size, price band, risk limits.
- Fills: a limit order fills when the last traded price (or the bid/ask) crosses the limit, with an optional slippage setting. Queue position, partial fills and price impact are not modelled, so results on illiquid strikes look better than reality.
- A paper order for a symbol the collector isn't streaming adds a subscription, which counts against `TERMINAL_SOCKET_LIMIT`.
- Fill checks run on ticks the collector already receives and must stay cheap; the charts must not slow down.
- **Paper and live records are kept separate.** Paper PnL never appears in live history or the journal.

### Safety (all modes that trade)
- Kill switch, maximum loss per day, maximum lots per order, maximum open positions.
- A hard order-rate cap well below 10 orders per second. Below 10 per second, the algo doesn't have to be registered with the exchange.
- A unique ID on every order, so a double-click or retry can never send it twice.
- An order log that is only ever added to.
- At startup in Live mode, check FYERS's actual orders and positions against the app's records.
- A confirmation step before each order at first; it can be removed later for algos.

### Configuration and credentials
- Credentials stay in environment variables (`FYERS_APP_ID`, `FYERS_SECRET_ID`) per machine, never in tracked files. The trading app's credentials exist only on the cloud server.
- Each machine keeps its own ignored data folder (`.local/` locally).
- `/api/state` tells the page the mode (`none`, `paper` or `live`); the page shows or hides the trading UI from that.

## UI

No existing page gets heavier. There are three entry points:

1. **Order ticket: a slide-in drawer**, reusing the detail-drawer pattern. It opens from:
   - Option Chain: B and S buttons on a row, shown only on hover.
   - Terminal page: a "Trade" button on the CE and PE chart headers.
   - Strategies: "Trade this" on a *Ready* setup, with the suggested contract and side filled in.
   - Watchlist: hover B and S buttons.

   Its fields are: buy or sell, contract, lots, limit price (LTP, bid or ask), stop-loss and target, and a margin and risk preview. In Live mode it has a red border and its button reads "Place LIVE order".
2. **New sidebar page "Trades"** (9 pages instead of 8), with tabs:
   - Positions: live PnL, exit, exit all.
   - Orders: open orders, modify, cancel.
   - Tradebook.
   - PnL history, linked to the existing journal.
   - Risk: limits and the kill switch. These do not go in Chart settings.
   - Algos: switch each one on or off, its status and log (Stage 2 or later).

   The Normal/Paper toggle lives on this page.
3. **Top bar strip**, for example `PAPER · P&L +₹1,240 · 2 open · ⏻`. It opens Trades and is hidden in Normal mode.

Optional: entry, stop-loss and target lines on the CE, PE and Futures charts, with a switch in Chart settings that is **off by default**.

## Stages

### Before starting
- Commit outstanding work. *(Done: 9ab0093.)*
- Fix the stale test `test_review_fixes.py::SessionCalendarTests::test_saved_off_session_candles_are_not_read_back`. It still expects the 15:40 close; the session closes at 15:45 from 7 Dec 2026.

### Stage 1: Paper mode and shared features
1. Broker interface, with the `none` and `paper` implementations.
2. Order lifecycle, exchange-rule checks, risk limits, kill switch, unique order IDs, an order log that is only added to, and storage kept separate from live.
3. Server API for orders, positions, trades and PnL, plus the mode in `/api/state`.
4. Order ticket drawer and its entry points.
5. Trades page and the top bar strip.
6. Tests: lifecycle, rejections, fills, risk limits, a Normal-mode check that nothing changes, and UI tests.
7. README section, then commit.

### Stage 2: Live FYERS part and cloud files
1. The `fyers` broker implementation: place, modify, cancel, reads and the order-update stream.
2. A fake FYERS order API for tests, built from FYERS's documented requests, responses and error codes.
3. The Live-mode start lock (config only, trading app credentials required) and the check of positions and orders at startup.
4. Cloud setup files: Linux service definition, startup script, Tailscale setup guide.
5. README: Live mode marked *built, not yet checked live*, with the go-live checklist below. Then commit.

Built as planned, with these choices: the server runs the whole terminal (data and orders through the one trading app); it is reached through an SSH tunnel on port 4180 (Tailscale optional), so the home collector on 4174 can keep running; FYERS' own reads are the record for funds; orders placed outside the terminal are shown, never changed.

### Handover
Before the subscription pauses, update this file's Status line and the README: what's built, what's tested, what's left.

## Cloud hosting (later)

SEBI's rule applies to the public IP that orders come from, not to where the UI runs. FYERS has limited older API apps to data only since 1 Apr 2026; a static IP is needed only for an app that places orders. The static IP must be unique to you; a family-member exception exists.

| Option | Cost | Latency per order | Notes |
|---|---|---|---|
| **A. Whole terminal on a Mumbai server** (AWS EC2 with an Elastic IP, or Lightsail) | ~₹500–1,500/month | <10 ms | Recommended for live algos; keeps running when the PC is off |
| A. Oracle Cloud free tier, Mumbai or Hyderabad | ₹0 | <10 ms | Free VMs can be reclaimed; sign-up and capacity can be difficult |
| **B. Order relay on Google Cloud's free e2-micro** (US region) | ~$3–4/month for the IPv4 address | ~250 ms | Too small to host the terminal; fine for manual orders and slow algos |
| C. Static IP from the home internet provider | ~₹100–500/month | Lowest | Depends on home power and internet |

Whichever option is used:
- Never expose the terminal on a public port. Reach it through Tailscale or an SSH tunnel; with a tunnel, the `127.0.0.1` OAuth redirect still works.
- Log in to FYERS daily through the browser. Do not automate the login with a stored TOTP.
- Set a billing budget alert.

The code is the same whatever the host. Moving hosts means changing the whitelisted IP and the server.

## Live-session checklist (before Stage 2)

One full market day in Paper mode, Realistic fills, watching for each item and noting anything that differs. Stage 2 builds on all of them.

1. **Start-up (before 09:15).** The collector reads the symbol master: `.local/contract-specs.json` is rewritten today; the ticket shows the right lot (65), tick (₹0.05) and maximum quantity for an ATM CE and the futures.
2. **Entries.** A limit buy below the ask rests as *pending* and fills when the ask comes down to it; a large order on a far strike fills in parts (*partial*). A trigger buy above the LTP shows *trigger pending*, then fills once the price trades through.
3. **Exits.** An entry with a stop-loss and target gets both exits when it fills; moving them (Edit, BE, dragging the chart lines) changes the working orders; when one fills the other is cancelled.
4. **Stop-loss gap.** If a stop-loss triggers in a fast move and does not fill within 3 seconds, the red banner appears; Exit now fills it at the bid.
5. **Charges.** A round trip's charges in the Tradebook match the FYERS charge calculator for the same prices.
6. **15:20.** INTRADAY positions are closed at the last price and INTRADAY orders cancelled; MARGIN positions stay open.
7. **After the close.** Unfilled day orders expire; the PnL history day row and the stats count the day; a restart of the collector rebuilds the same orders, positions and P&L from the log.

Note anything that differs in this file before starting Stage 2.

## Go-live checklist (Stage 2 to real money)

1. Create the FYERS trading app, whitelist the static IP, and set the credentials on the server.
2. Log in; read positions, orders and funds.
3. Place **one** 1-lot limit order far from the price, then cancel it.
4. Place a small real order and exit it.
5. Trigger the kill switch and confirm it stops everything.
6. Only then use Live mode normally. Update the README status.

## To verify (unknowns)

- Whether the current **data app** can read orders, positions, the tradebook and funds from a home IP. If it can, Paper and Normal modes could show real positions read-only.
- Whether the data app can use FYERS's margin calculator API. If not, Paper mode shows an approximate margin.
- Whether FYERS counts rate limits and socket limits per app or per user, for when the local and cloud collectors run at the same time.
- Whether FYERS accepts a non-India (US-region) IP, if option B is chosen.
- The error FYERS returns for an order from a non-whitelisted IP (the terminal blocks orders itself when the public IP differs, so this is only a second line).
- FYERS' intraday square-off time for F&O (the terminal squares off from 15:15; `TERMINAL_LIVE_SQUARE_OFF` changes it).
- That the order-update socket's messages match the SDK's documented mapping (order `status`, `filledQty`, `tradedPrice`; trade `tradeNumber`, `orderNumber`): check the first live order's log entries.
- Whether an order's tag comes back exactly as sent (with FYERS' `1:` prefix); a lost reply is found by it.
- Any new SEBI or exchange requirement, such as an algo ID on each order, and changes to the `fyers-apiv3` package between building and going live.

## Sources

- FYERS: [new SEBI rules for retail algo trading from 1 Apr 2026](https://support.fyers.in/portal/en/kb/articles/what-are-the-new-sebi-rules-for-retail-algo-trading-from-april-01-2026)
- FYERS community: [static IP for data-only apps](https://fyers.in/community/t/is-a-static-ip-required-for-data-only-applications-historical-market-depth-tbt-under-the-new-sebi-guidelines/22865)
- FYERS: [activating the new app for API trading](https://support.fyers.in/portal/en/kb/articles/how-do-i-activate-the-new-app-for-api-trading-after-april-1-2026)
- FYERS: [common static IP for family members](https://support.fyers.in/portal/en/kb/articles/how-to-enable-a-common-static-ip-address-for-family-members-retail-algo-regulations)
- NSE: [Retail Algo FAQ](https://nsearchives.nseindia.com/web/sites/default/files/inline-files/FAQ_Retail_Algo_03112025_NSE.pdf)
