// Strategies page: live setup checklists, the forward-test signal log and the trade journal.
// Pure rendering: app.js passes the live snapshot, cached log/journal data and helpers.
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
const finite = value => typeof value === 'number' && Number.isFinite(value);
const num = (value, digits = 0) => finite(value) ? new Intl.NumberFormat('en-IN', {minimumFractionDigits: digits, maximumFractionDigits: digits}).format(value) : '—';
const signed = (value, digits = 1, suffix = '') => finite(value) ? `${value > 0 ? '+' : value < 0 ? '−' : ''}${num(Math.abs(value), digits)}${suffix}` : '—';
const tone = value => !finite(value) || value === 0 ? '' : value > 0 ? 'positive' : 'negative';
const clock = seconds => finite(seconds) ? new Date(seconds * 1000).toLocaleTimeString('en-IN', {timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false}) : '—';
import { sessionDay, inSession } from './session.js';
const day = seconds => new Date(seconds * 1000).toLocaleDateString('en-IN', {timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short'});

export const SETUP_GUIDE = {
  range_breakout: 'Compressed 30–120 min range, then an expansion bar closing beyond it on volume. Your main setup: buy the side of the break, stop back inside the box.',
  opening_range: 'First break of the 09:15–09:30 range, held or on volume, with VWAP agreeing. Only until 11:30: late breaks rarely pay option buyers.',
  trend_pullback: 'Trend and VWAP aligned, a dip to VWAP or the 5m 20 EMA, then a bar that resumes the trend. Stop just through the level.',
  level_reversal: 'Rejection at a key level — strike OI walls, GEX walls, previous-day or opening-range extremes, VWAP — with writers adding OI at that strike.',
  momentum_burst: 'A 5m bar of at least twice the average range closing at its extreme on 2× volume. Fast scalp; needs the premium to respond at once.',
  gamma_breakdown: 'Spot breaks below the modeled GEX flip into negative gamma, where moves tend to extend. Put side only.',
};
export const SETUP_NAMES = [['range_breakout', 'Range breakout'], ['opening_range', 'Opening range breakout'], ['trend_pullback', 'Trend pullback'],
  ['level_reversal', 'Key-level reversal'], ['momentum_burst', 'Momentum burst'], ['gamma_breakdown', 'Negative-gamma breakdown']].map(([key, name]) => ({key, name}));
const STATE = {ready: ['Ready', 'ready'], watch: ['Triggered · checks open', 'watch'], forming: ['Forming', 'forming'],
  off: ['Off', 'off'], unavailable: ['No data', 'off']};

export const readyCount = snapshot => (snapshot?.setups || []).filter(setup => setup.state === 'ready').length;

const CHART_W = 340, CHART_H = 132, PAD = {left: 4, right: 86, top: 8, bottom: 16};
/** Today's 5m NIFTY bars with the setup's level, stop, target and signal bar. Empty string when there is nothing to draw. */
export function setupChart(setup, bars, {spot} = {}) {
  const last = bars?.at(-1);
  if (!last) return '';
  const today = bars.filter(bar => sessionDay(bar.time) === sessionDay(last.time) && inSession(bar.time));
  if (!today.length) return '';
  const sign = setup.side === 'PE' ? -1 : 1;
  const target = finite(setup.room) && finite(spot) ? spot + sign * setup.room : null;
  const lows = today.map(bar => bar.low), highs = today.map(bar => bar.high);
  let lo = Math.min(...lows), hi = Math.max(...highs);
  for (const value of [setup.level?.price, setup.invalidation]) if (finite(value)) { lo = Math.min(lo, value); hi = Math.max(hi, value); }
  // A target further than the bars' own range is pinned to the edge, so the bars stay readable.
  const reach = Math.max(hi - lo, 20);
  const targetFits = finite(target) && target <= hi + reach && target >= lo - reach;
  if (targetFits) { lo = Math.min(lo, target); hi = Math.max(hi, target); }
  const margin = (hi - lo) * .06 || 5; lo -= margin; hi += margin;
  const plotW = CHART_W - PAD.left - PAD.right, plotH = CHART_H - PAD.top - PAD.bottom;
  const slots = Math.max(today.length, 24), step = plotW / slots, body = Math.max(1.5, step * .62);
  const x = i => PAD.left + step * (i + .5), y = value => PAD.top + (hi - value) / (hi - lo) * plotH;
  const candles = today.map((bar, i) => {
    const up = bar.close >= bar.open, top = y(Math.max(bar.open, bar.close)), height = Math.max(1, Math.abs(y(bar.open) - y(bar.close)));
    return `<g class="setup-candle ${up ? 'up' : 'down'}"><line x1="${x(i).toFixed(1)}" x2="${x(i).toFixed(1)}" y1="${y(bar.high).toFixed(1)}" y2="${y(bar.low).toFixed(1)}"/><rect x="${(x(i) - body / 2).toFixed(1)}" y="${top.toFixed(1)}" width="${body.toFixed(1)}" height="${height.toFixed(1)}"/></g>`;
  }).join('');
  const lines = [];
  if (finite(setup.level?.price)) lines.push({cls: 'level', y: y(setup.level.price), label: `Level ${num(setup.level.price)}`});
  if (finite(setup.invalidation)) lines.push({cls: 'stop', y: y(setup.invalidation), label: `Stop ${num(setup.invalidation)}`});
  if (finite(target)) lines.push({cls: 'target', y: targetFits ? y(target) : target > hi ? PAD.top + 2 : PAD.top + plotH - 2,
    label: `Target ${num(target)}${targetFits ? '' : target > hi ? ' ↑' : ' ↓'}`});
  // Labels sit at least 10 px apart, top to bottom.
  [...lines].sort((a, b) => a.y - b.y).forEach((line, i, sorted) => { line.labelY = i ? Math.max(line.y, sorted[i - 1].labelY + 10) : line.y; });
  const drawn = lines.map(line => `<line class="setup-line ${line.cls}" x1="${PAD.left}" x2="${CHART_W - PAD.right + 4}" y1="${line.y.toFixed(1)}" y2="${line.y.toFixed(1)}"/><text class="setup-label ${line.cls}" x="${CHART_W - PAD.right + 7}" y="${(line.labelY + 3.5).toFixed(1)}">${esc(line.label)}</text>`).join('');
  // The signal bar: `at` is its close, so the bar starts 5 minutes earlier.
  const signalIndex = finite(setup.at) ? today.findIndex(bar => bar.time === setup.at - 300) : -1;
  const signal = signalIndex >= 0 ? `<rect class="setup-signal ${setup.side === 'PE' ? 'pe' : 'ce'}" x="${(x(signalIndex) - step / 2).toFixed(1)}" y="${PAD.top}" width="${step.toFixed(1)}" height="${plotH}"/>` : '';
  const ticks = [today[0], today[Math.floor(today.length / 2)], last].filter((bar, i, all) => all.indexOf(bar) === i)
    .map((bar, i, shown) => `<text class="setup-axis" x="${x(today.indexOf(bar)).toFixed(1)}" y="${CHART_H - 4}" text-anchor="${!i ? 'start' : i === shown.length - 1 ? 'end' : 'middle'}">${clock(bar.time)}</text>`).join('');
  return `<svg class="setup-chart" viewBox="0 0 ${CHART_W} ${CHART_H}" role="img" aria-label="${esc(setup.name)}: today's 5-minute NIFTY bars with level, stop and target">${signal}${candles}${drawn}${ticks}</svg>`;
}

function check(item) {
  const mark = item.ok === true ? '✓' : item.ok === false ? '✗' : '–';
  return `<li class="${item.ok === true ? 'ok' : item.ok === false ? 'fail' : 'unknown'}"><b>${mark}</b><span>${esc(item.label)}</span><small>${esc(item.detail)}</small></li>`;
}

function suggestion(setup, suggest, tradeButton) {
  if (!setup.side || !['ready', 'watch', 'forming'].includes(setup.state) || !suggest) return '';
  const pick = suggest(setup.side);
  if (!pick) return '';
  // "Trade this" appears only on a Ready setup while trading (Paper or Live) is on.
  const trade = setup.state === 'ready' && tradeButton ? tradeButton(setup, pick) : '';
  return `<div class="setup-pick" title="${esc(pick.why)}"><span>Contract</span><b>${setup.side} ${num(pick.strike)}</b><em>${esc(pick.tag)}</em><span>LTP ₹${num(pick.ltp, 2)}</span><strong class="${pick.score >= 3.5 ? 'positive' : pick.score < 2.5 ? 'negative' : ''}">Quality ${finite(pick.score) ? pick.score.toFixed(2) : '—'}</strong><span>15m resp ${pick.response ?? '—'}/5</span>${trade}</div>`;
}

export function renderSetupCard(setup, {suggest, roomNeeded, bars, spot, tradeButton} = {}) {
  const [label, cls] = STATE[setup.state] || STATE.off;
  const side = setup.side ? `<span class="setup-side ${setup.side === 'CE' ? 'ce' : 'pe'}">${setup.side}</span>` : '';
  const facts = [
    setup.level ? `Level <b>${esc(setup.level.label || num(setup.level.price, 1))}</b>` : '',
    finite(setup.room) ? `Room <b>${num(setup.room)}</b> pts${finite(roomNeeded) ? ` / needs ${num(roomNeeded)}` : ''}` : setup.room === null && setup.state === 'ready' ? 'Room <b>open</b>' : '',
    finite(setup.invalidation) ? `Invalid beyond <b>${num(setup.invalidation, 1)}</b>` : '',
    finite(setup.at) ? `Bar <b>${clock(setup.at)}</b>` : '',
  ].filter(Boolean).join(' · ');
  return `<article class="panel setup-card state-${cls}" data-setup="${esc(setup.key)}"><header><div><h3>${esc(setup.name)}</h3><p>${esc(setup.summary || '')}</p></div><div class="setup-status">${side}<span class="setup-state ${cls}">${label}</span></div></header>${facts ? `<div class="setup-facts">${facts}</div>` : ''}${['ready', 'watch', 'forming'].includes(setup.state) ? setupChart(setup, bars, {spot}) : ''}${setup.checks?.length ? `<ul class="setup-checks">${setup.checks.map(check).join('')}</ul>` : ''}${suggestion(setup, suggest, tradeButton)}<p class="setup-guide">${esc(SETUP_GUIDE[setup.key] || '')}</p></article>`;
}

export function renderSetupGrid(snapshot, helpers = {}) {
  if (!snapshot) return `<div class="setup-grid"><div class="mini-empty">Setups need the FYERS live feed, a chain snapshot and today's candles.</div></div>`;
  const order = {ready: 0, watch: 1, forming: 2, off: 3, unavailable: 4};
  const bars = helpers.bars?.() || [];
  const cards = [...(snapshot.setups || [])].sort((a, b) => (order[a.state] ?? 5) - (order[b.state] ?? 5)).map(setup =>
    renderSetupCard(setup, {...helpers, roomNeeded: snapshot.roomNeeded, bars, spot: snapshot.spot})).join('');
  const head = `<div class="setup-grid-head"><span>${snapshot.fresh ? `Evaluated on the 5m bar closing ${clock(snapshot.at)} IST · spot ${num(snapshot.spot, 1)} · avg 5m bar ${num(snapshot.barRange)} pts` : 'Waiting for fresh completed 5m bars'}</span><span>${readyCount(snapshot)} ready</span></div>`;
  return `<div class="setup-grid">${head}<div class="setup-cards">${cards}</div></div>`;
}

export function renderLevels(snapshot) {
  const levels = snapshot?.levels || [], spot = snapshot?.spot;
  if (!levels.length || !finite(spot)) return '';
  const sorted = [...levels].sort((a, b) => b.price - a.price);
  const rows = sorted.map(level => {
    const distance = level.price - spot;
    return `<tr class="${level.strike ? 'strike-level' : ''}"><td>${num(level.price, 1)}</td><td>${esc(level.label)}</td><td>${esc(level.kind)}</td><td class="${tone(distance)}">${signed(distance, 0)}</td></tr>`;
  });
  const below = sorted.findIndex(level => level.price < spot);
  rows.splice(below < 0 ? rows.length : below, 0, `<tr class="spot-row"><td>${num(spot, 1)}</td><td>Spot</td><td></td><td></td></tr>`);
  return `<section class="panel strategy-card levels-card"><div class="feature-head"><div><span class="eyebrow">WITHIN 400 PTS</span><h2>Key levels</h2></div></div><table class="levels-table"><thead><tr><th>PRICE</th><th>LEVEL</th><th>TYPE</th><th>VS SPOT</th></tr></thead><tbody>${rows.join('')}</tbody></table><p class="panel-note">Strike levels (OI concentrations and GEX walls) are highlighted. Rules use these for room-to-target and reversals.</p></section>`;
}

export function statsTable(stats) {
  return `<table class="signal-stats"><thead><tr><th>SETUP</th><th>SIGNALS</th><th>DONE</th><th title="Share of finished signals whose ATM premium was higher 15 minutes later">WIN 15M</th><th>ATM 15M</th><th>ATM 30M</th><th title="Best ATM premium within 30 minutes">MAX GAIN</th><th title="Worst ATM premium within 30 minutes">MAX DRAWDOWN</th><th>NIFTY 30M</th></tr></thead><tbody>${stats.map(item =>
    `<tr><td>${esc(item.name)}</td><td>${item.signals}</td><td>${item.complete}</td><td>${item.win15 === null ? '—' : `${item.win15}%`}</td><td class="${tone(item.avgP15)}">${signed(item.avgP15, 1, '%')}</td><td class="${tone(item.avgP30)}">${signed(item.avgP30, 1, '%')}</td><td class="positive">${signed(item.avgMfe, 1, '%')}</td><td class="negative">${signed(item.avgMae, 1, '%')}</td><td class="${tone(item.avgSpot30)}">${signed(item.avgSpot30, 0)}</td></tr>`).join('')}</tbody></table>`;
}

export function signalTable(signals, limit = 60) {
  const rows = (signals || []).slice(0, limit).map(signal => {
    const outcome = signal.outcome || {}, atm = outcome.options?.atm || {};
    return `<tr><td>${day(signal.firedAt)} ${clock(signal.firedAt)}</td><td>${esc(signal.name)}</td><td><span class="setup-side ${signal.side === 'CE' ? 'ce' : 'pe'}">${signal.side}</span></td><td>${atm.strike ?? signal.legs?.[0]?.strike ? `${num(atm.strike ?? signal.legs?.[0]?.strike)} @ ₹${num(atm.entry ?? signal.legs?.[0]?.premium, 2)}` : '—'}</td><td class="${tone(atm.p15)}">${signed(atm.p15, 1, '%')}</td><td class="${tone(atm.p30)}">${signed(atm.p30, 1, '%')}</td><td class="positive">${signed(atm.mfe, 1, '%')}</td><td class="negative">${signed(atm.mae, 1, '%')}</td><td class="${tone(outcome.spot30)}">${signed(outcome.spot30, 0)}</td><td>${outcome.complete ? '' : '<em>running</em>'}</td></tr>`;
  }).join('');
  return rows ? `<div class="signal-scroll"><table class="signal-table"><thead><tr><th>FIRED</th><th>SETUP</th><th>SIDE</th><th>ATM ENTRY</th><th>15M</th><th>30M</th><th>MAX GAIN</th><th>MAX DD</th><th>NIFTY 30M</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '';
}

export function renderSignalLog(log) {
  const head = `<div class="feature-head"><div><span class="eyebrow">FORWARD TEST · LAST ${log?.days || 30} DAYS</span><h2>Signal log</h2></div></div>`;
  if (!log) return `<section class="panel strategy-card signal-card">${head}<div class="mini-empty">Loading…</div></section>`;
  if (log.error) return `<section class="panel strategy-card signal-card">${head}<div class="mini-empty">Signal log unavailable: ${esc(log.error)}</div></section>`;
  const stats = log.stats?.length ? statsTable(log.stats) :
    '<div class="mini-empty">No signals yet. Each setup that turns Ready during a live session is recorded once (20-minute cooldown per side).</div>';
  return `<section class="panel strategy-card signal-card">${head}${stats}${signalTable(log.signals)}<p class="panel-note">Entry is the ATM premium at the signal bar's close. Percentages are premium changes 15 and 30 minutes later, and the best and worst premium within 30 minutes; NIFTY 30M is points in the signal's direction. Outcomes are computed when this page loads, from saved candles, not during trading. Small samples are noise: read these after a few weeks.</p></section>`;
}

export function renderBacktest(backtest, days = 40) {
  const head = `<div class="feature-head"><div><span class="eyebrow">STORED SESSIONS · OUTSIDE MARKET HOURS</span><h2>Backtest</h2></div></div>`;
  if (!backtest) return `<section class="panel strategy-card backtest-card">${head}<div class="mini-empty">Loading…</div></section>`;
  if (backtest.error) return `<section class="panel strategy-card backtest-card">${head}<div class="mini-empty">Backtest unavailable: ${esc(backtest.error)}</div></section>`;
  const {running, progress = {}, blocked, result} = backtest;
  const choice = [20, 40, 60, 90].map(value => `<option value="${value}" ${value === Number(days) ? 'selected' : ''}>${value} sessions</option>`).join('');
  const controls = `<div class="backtest-controls"><select data-backtest-days ${running ? 'disabled' : ''}>${choice}</select><button type="button" class="primary-button" data-action="backtest-run" ${running || blocked ? 'disabled' : ''}>${running ? 'Running…' : 'Run backtest'}</button><span>${esc(blocked || 'Runs in a separate low-priority process (about 5–10 s per session).')}</span></div>`;
  const share = progress.total ? Math.round(100 * (progress.done || 0) / progress.total) : 0;
  const status = running ? `<div class="backtest-progress"><span style="width:${share}%"></span></div><p class="backtest-stage">${esc(progress.stage || 'Starting')} · ${progress.done || 0} / ${progress.total || '—'} sessions</p>` :
    progress.error ? `<p class="journal-error">Last run failed: ${esc(progress.error)}</p>` : '';
  let body = '<div class="mini-empty">No backtest yet.</div>';
  if (result) {
    const total = result.signals?.length || 0;
    body = `<p class="backtest-summary">${result.replayed} of ${result.sessions} sessions replayed (${esc(result.from || '—')} to ${esc(result.to || '—')}) · ${total} signals · ATM premium data for ${result.optionCoverage} · run ${day(result.generatedAt)} ${clock(result.generatedAt)} in ${num(result.seconds, 0)} s</p>${result.stats?.length ? statsTable(result.stats) : '<div class="mini-empty">No setup turned Ready in the replayed sessions.</div>'}<details class="backtest-details"><summary>Signals and method</summary>${signalTable(result.signals, 200)}<ul>${(result.approximations || []).map(item => `<li>${esc(item)}</li>`).join('')}</ul><p>${(result.perDay || []).filter(item => item.skipped).length} sessions skipped: ${esc((result.perDay || []).filter(item => item.skipped).map(item => `${item.date} (${item.skipped})`).join(', ') || 'none')}</p></details>`;
  }
  return `<section class="panel strategy-card backtest-card">${head}${controls}${status}${body}<p class="panel-note">Replays saved 1-minute candles and chain summaries through the same rules as the live setups, at each 5-minute bar close, with the same 20-minute cooldown. Outcomes use saved option candles where they exist; signals without them still report NIFTY points. History is limited to what the collector has saved.</p></section>`;
}

/** Closed-trade P&L in rupees for a long option: (exit − entry) × quantity. */
export const tradePnl = trade => finite(trade.exit) && finite(trade.entry) && finite(trade.qty) ? (trade.exit - trade.entry) * trade.qty : null;

export function journalStats(entries) {
  const closed = (entries || []).filter(trade => finite(trade.exit));
  const pnl = closed.map(tradePnl).filter(finite);
  const wins = pnl.filter(value => value > 0);
  const group = key => {
    const map = new Map();
    for (const trade of closed) {
      const name = key(trade) || '—', item = map.get(name) || {name, trades: 0, wins: 0, pnl: 0};
      const value = tradePnl(trade);
      item.trades++; item.wins += value > 0 ? 1 : 0; item.pnl += value || 0; map.set(name, item);
    }
    return [...map.values()].sort((a, b) => b.trades - a.trades);
  };
  return {trades: closed.length, open: (entries || []).length - closed.length, winRate: pnl.length ? wins.length / pnl.length * 100 : null,
    pnl: pnl.reduce((sum, value) => sum + value, 0), avgWin: wins.length ? wins.reduce((a, b) => a + b, 0) / wins.length : null,
    avgLoss: pnl.length > wins.length ? pnl.filter(value => value <= 0).reduce((a, b) => a + b, 0) / (pnl.length - wins.length) : null,
    bySetup: group(trade => trade.setup), byBias: group(trade => ({with: 'With bias', against: 'Against bias', none: 'No bias'})[trade.withBias])};
}

export function renderJournal(journal, draft, {expiries = [], setups = [], ltp} = {}) {
  const head = `<div class="feature-head"><div><span class="eyebrow">YOUR TRADES</span><h2>Trade journal</h2></div></div>`;
  const options = (values, selected) => values.map(([value, label]) => `<option value="${esc(value)}" ${String(value) === String(selected) ? 'selected' : ''}>${esc(label)}</option>`).join('');
  const form = `<div class="journal-form" data-journal-form><label>SIDE<select data-field="side">${options([['CE', 'CE'], ['PE', 'PE']], draft.side)}</select></label><label>STRIKE<input data-field="strike" type="number" step="50" value="${esc(draft.strike)}"></label><label>EXPIRY<select data-field="expiry">${options(expiries.map(item => [item, item]), draft.expiry)}</select></label><label>QTY<input data-field="qty" type="number" min="1" step="1" value="${esc(draft.qty)}"></label><label>ENTRY ₹<span class="journal-entry"><input data-field="entry" type="number" step="0.05" min="0" value="${esc(draft.entry)}"><button type="button" class="ghost-button" data-action="journal-ltp" title="Use the contract's live price">LTP${finite(ltp) ? ` ${num(ltp, 2)}` : ''}</button></span></label><label>SETUP<select data-field="setup">${options([['', 'Discretionary'], ...setups.map(item => [item.key, item.name])], draft.setup)}</select></label><label class="journal-note">NOTE<input data-field="note" type="text" maxlength="500" value="${esc(draft.note)}" placeholder="Why this trade, what would invalidate it"></label><button type="button" class="primary-button" data-action="journal-add">Add trade</button></div>${draft.error ? `<p class="journal-error">${esc(draft.error)}</p>` : ''}`;
  if (!journal) return `<section class="panel strategy-card journal-card">${head}${form}<div class="mini-empty">Loading…</div></section>`;
  if (journal.error) return `<section class="panel strategy-card journal-card">${head}${form}<div class="mini-empty">Journal unavailable: ${esc(journal.error)}</div></section>`;
  const entries = journal.entries || [], stats = journalStats(entries);
  const kpis = `<div class="journal-kpis"><div><span>CLOSED</span><b>${stats.trades}</b><small>${stats.open} open</small></div><div><span>WIN RATE</span><b>${stats.winRate === null ? '—' : `${Math.round(stats.winRate)}%`}</b><small>avg win ₹${num(stats.avgWin)} · avg loss ₹${num(stats.avgLoss)}</small></div><div><span>NET P&amp;L</span><b class="${tone(stats.pnl)}">₹${signed(stats.pnl, 0)}</b><small>Long options: (exit − entry) × qty</small></div><div><span>BY BIAS</span><b>${stats.byBias.map(item => `${esc(item.name)} ${item.trades ? Math.round(item.wins / item.trades * 100) : 0}%`).join(' · ') || '—'}</b><small>Win rate with vs against the directional bias at entry</small></div></div>`;
  const bySetup = stats.bySetup.length ? `<p class="journal-setups">${stats.bySetup.map(item => `<span>${esc(setups.find(setup => setup.key === item.name)?.name || (item.name === '—' ? 'Discretionary' : item.name))}: ${item.trades} trades · ${Math.round(item.wins / item.trades * 100)}% · <b class="${tone(item.pnl)}">₹${signed(item.pnl, 0)}</b></span>`).join('')}</p>` : '';
  const rows = entries.map(trade => {
    const pnl = tradePnl(trade), open = !finite(trade.exit);
    const setupName = setups.find(setup => setup.key === trade.setup)?.name || trade.setup || 'Discretionary';
    const exitCell = open ? `<span class="journal-exit"><input type="number" step="0.05" min="0" data-exit-for="${trade.id}" placeholder="Exit ₹"><button type="button" class="ghost-button" data-action="journal-close" data-id="${trade.id}">Close</button></span>` : `₹${num(trade.exit, 2)}`;
    return `<tr class="${open ? 'open-trade' : ''}"><td>${day(trade.openedAt)} ${clock(trade.openedAt)}</td><td><span class="setup-side ${trade.side === 'CE' ? 'ce' : 'pe'}">${trade.side}</span> ${num(trade.strike)} <small>${esc(trade.expiry)}</small></td><td>${trade.qty}</td><td>₹${num(trade.entry, 2)}</td><td>${exitCell}</td><td class="${tone(pnl)}">${pnl === null ? '—' : `₹${signed(pnl, 0)}`}</td><td>${esc(setupName)}${trade.withBias ? ` <small>${esc(({with: 'with bias', against: 'against bias', none: 'no bias'})[trade.withBias])}</small>` : ''}</td><td class="journal-note-cell" title="${esc(trade.note)}">${esc(trade.note)}</td><td><button type="button" class="ghost-button danger" data-action="journal-delete" data-id="${trade.id}" data-confirm="${draft.confirmDelete === trade.id ? 'yes' : ''}">${draft.confirmDelete === trade.id ? 'Confirm delete' : 'Delete'}</button></td></tr>`;
  }).join('');
  const table = rows ? `<div class="signal-scroll"><table class="journal-table"><thead><tr><th>OPENED</th><th>CONTRACT</th><th>QTY</th><th>ENTRY</th><th>EXIT</th><th>P&amp;L</th><th>SETUP</th><th>NOTE</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<div class="mini-empty">No trades yet. Adding one saves the direction score, the setups that were ready and the contract quality at that moment.</div>';
  return `<section class="panel strategy-card journal-card">${head}${form}${kpis}${bySetup}${table}</section>`;
}

export function renderStrategiesPage({header, snapshot, live, helpers, log, journal, draft, expiries, backtest, backtestDays}) {
  const setups = SETUP_NAMES;
  return `<div class="detail-page strategies-page">${header}<section class="strategy-section"><div class="section-title"><span class="eyebrow">LIVE · ONCE PER COMPLETED MINUTE</span><h2>Setups</h2></div>${live && snapshot === undefined ? '<div class="setup-grid"><div class="mini-empty">This collector predates setups; restart it (python server/service.py) to evaluate them.</div></div>' : live ? renderSetupGrid(snapshot, helpers) : '<div class="setup-grid"><div class="mini-empty">Setups are evaluated from the FYERS live feed. Demo data has no setups.</div></div>'}</section><div class="strategy-columns">${renderSignalLog(log)}${renderLevels(snapshot)}</div>${renderBacktest(backtest, backtestDays)}${renderJournal(journal, draft, {expiries, setups, ltp: helpers?.ltp?.(draft)})}</div>`;
}
