// Intraday option analytics from FYERS socket order flow and saved chain snapshots.
// Every value here is a market measurement or a heuristic, not a trade signal.
import { ATM, FUTURE, SPOT, fmt, marketStatus, optionQuote } from './data.js';
import { CLOSE_MINUTE, OPEN_MINUTE, SESSION_MINUTES, sessionOpen } from './session.js';

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
// K / L / Cr (en-IN's compact notation writes thousands as "T", which reads like trillion).
const compact = { format: value => { const abs = Math.abs(value);
  return abs >= 1e7 ? `${fmt(value / 1e7, 2)}Cr` : abs >= 1e5 ? `${fmt(value / 1e5, 1)}L` : abs >= 1e3 ? `${fmt(value / 1e3, 1)}K` : fmt(value, 0); } };
const finite = value => typeof value === 'number' && Number.isFinite(value);
const num = value => (value === null || value === undefined || value === '') ? NaN : Number(value);
const signed = (value, digits = 1, suffix = '') => finite(value) ? `${value > 0 ? '+' : value < 0 ? '−' : ''}${fmt(Math.abs(value), digits)}${suffix}` : '—';
const signedCompact = value => finite(value) && value !== 0 ? `${value > 0 ? '+' : '−'}${compact.format(Math.abs(value))}` : finite(value) ? '0' : '—';
const tone = value => !finite(value) || value === 0 ? '' : value > 0 ? 'positive' : 'negative';
const clock = seconds => new Date(seconds * 1000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const SESSION_CLOSE = CLOSE_MINUTE;
const TRADING_MINUTES = SESSION_MINUTES;

/** Why a quote's last price should not be read as current ('' when it looks fine). */
export function staleQuote(quote) {
  const ltp = num(quote?.ltp), bid = num(quote?.bid), ask = num(quote?.ask), volume = num(quote?.volume);
  if (finite(volume) && volume <= 0) return 'No trades today; last price is from an earlier session';
  if (finite(ltp) && bid > 0 && ask > 0 && ask >= bid) {
    const tolerance = Math.max(.1, (bid + ask) / 2 * .005);
    if (ltp < bid - tolerance || ltp > ask + tolerance) return 'Last trade is outside the current bid/ask';
  }
  return '';
}

/** Minutes left in today's NSE session, or 0 outside it. */
export function sessionMinutesLeft(now = Date.now() / 1000) {
  const local = new Date((now + 19800) * 1000), minute = local.getUTCHours() * 60 + local.getUTCMinutes() + local.getUTCSeconds() / 60;
  const day = local.getUTCDay();
  if (day === 0 || day === 6 || minute < OPEN_MINUTE || minute >= SESSION_CLOSE) return 0;
  return SESSION_CLOSE - minute;
}

/** One-standard-deviation spot range for the rest of today's session from annualized ATM IV. */
export function remainingDayRange(spot, atmIv, minutesLeft) {
  if (!(spot > 0) || !(atmIv > 0) || !(minutesLeft > 0)) return null;
  const move = spot * atmIv / 100 * Math.sqrt(minutesLeft / (252 * TRADING_MINUTES));
  return { low: spot - move, high: spot + move, move };
}

/** Points NIFTY must move in `minutes` (through delta) to cover the spread plus theta decay. */
export function breakevenMove(quote, minutes = 15) {
  const theta = Math.abs(num(quote?.theta)), delta = Math.abs(num(quote?.delta)), bid = num(quote?.bid), ask = num(quote?.ask);
  if (!finite(theta) || !(delta > 0) || !(bid > 0) || !(ask >= bid)) return null;
  const cost = (ask - bid) + theta * minutes / TRADING_MINUTES;
  return { points: cost / delta, cost, thetaHour: theta / (TRADING_MINUTES / 60) };
}

/** Order-flow measures from a FYERS full-mode socket quote. */
export function flowMeasures(quote) {
  const ltp = num(quote?.ltp), vwap = num(quote?.vwap), buy = num(quote?.buyQty), sell = num(quote?.sellQty);
  const bidSize = num(quote?.bidSize), askSize = num(quote?.askSize), high = num(quote?.high), low = num(quote?.low), prev = num(quote?.prevClose);
  return {
    ltp,
    vwapGap: ltp > 0 && vwap > 0 ? (ltp / vwap - 1) * 100 : null,
    buyShare: buy >= 0 && sell >= 0 && buy + sell > 0 ? buy / (buy + sell) * 100 : null,
    book: bidSize > 0 && askSize > 0 ? bidSize / askSize : null,
    rangePosition: high > low && finite(ltp) ? Math.max(0, Math.min(100, (ltp - low) / (high - low) * 100)) : null,
    change: finite(num(quote?.changePercent)) ? num(quote.changePercent) : prev > 0 && ltp > 0 ? (ltp / prev - 1) * 100 : null,
  };
}

function flowRow(label, quote, extra = '') {
  const m = flowMeasures(quote);
  const imbalance = m.buyShare === null ? '<span class="flow-muted">—</span>' :
    `<span class="flow-bar" title="Pending buy quantity ${Math.round(m.buyShare)}% vs sell ${Math.round(100 - m.buyShare)}% (FYERS total buy/sell quantity)"><i style="width:${m.buyShare.toFixed(1)}%"></i></span><b class="${m.buyShare >= 55 ? 'positive' : m.buyShare <= 45 ? 'negative' : ''}">${Math.round(m.buyShare)}%</b>`;
  const range = m.rangePosition === null ? '—' : `${Math.round(m.rangePosition)}%`;
  return `<div class="flow-row"><span class="flow-name">${label}</span><b class="flow-ltp">${finite(m.ltp) ? fmt(m.ltp) : '—'}</b>` +
    `<span class="${tone(m.vwapGap)}" title="Last price vs this contract's day VWAP (FYERS average trade price)">${signed(m.vwapGap, 2, '%')}</span>` +
    `<span class="flow-imbalance">${imbalance}</span>` +
    `<span title="Top-of-book bid size ÷ ask size">${m.book === null ? '—' : `${fmt(m.book, m.book >= 10 ? 0 : 1)}×`}</span>` +
    `<span title="Position in today's high–low range">${range}</span>` +
    `<span class="${tone(m.change)}" title="Change vs previous close">${signed(m.change, 1, '%')}</span>${extra}</div>`;
}

export function renderLiveFlow({ expiry, ce, pe }, now = Date.now() / 1000) {
  const feed = marketStatus(), chain = feed?.chains?.[expiry] || (feed?.chain?.expiry === expiry ? feed.chain : null);
  const head = '<div class="contract-assessment-head"><strong>Live flow</strong><span>socket · measurements</span></div>';
  if (!feed?.chain || !chain) return `<section class="live-flow" aria-label="Live order flow">${head}<span class="contract-assessment-foot">Available with the FYERS live feed and a chain snapshot for ${escapeHtml(expiry)}.</span></section>`;
  const quotes = feed.quotes || {}, ceQuote = optionQuote('CE', ce, expiry), peQuote = optionQuote('PE', pe, expiry);
  const costs = quote => {
    const result = breakevenMove(quote, 15);
    return result ? `<small class="flow-cost" title="θ per trading hour ≈ |theta| ÷ ${(SESSION_MINUTES / 60).toFixed(2)} h (FYERS daily theta, chain snapshot). Breakeven ≈ (spread + 15 min of theta) ÷ |delta|; a rough cost hurdle, not a target.">θ ₹${fmt(result.thetaHour, 2)}/h · needs ${fmt(result.points, 1)} pts in 15m</small>` : '';
  };
  const rows = [
    flowRow('FUT', quotes[feed.futureSymbol] || {}),
    flowRow(`CE ${fmt(Number(ce), 0)}`, { ...(quotes[ceQuote.symbol] || {}), ltp: ceQuote.ltp }, costs(ceQuote)),
    flowRow(`PE ${fmt(Number(pe), 0)}`, { ...(quotes[peQuote.symbol] || {}), ltp: peQuote.ltp }, costs(peQuote)),
  ].join('');
  const intraday = chain.intraday, atm = chain.atm ?? ATM;
  const atmCe = optionQuote('CE', atm, expiry), atmPe = optionQuote('PE', atm, expiry);
  const straddle = atmCe.ltp > 0 && atmPe.ltp > 0 ? atmCe.ltp + atmPe.ltp : null;
  const straddleOpen = intraday?.straddleStrike === atm ? intraday.straddleOpen : null;
  const straddleChange = finite(straddle) && straddleOpen > 0 ? straddle - straddleOpen : null;
  const atmIv = chain.analytics?.atmIv;
  const range = feed.market === 'open' ? remainingDayRange(SPOT, atmIv, sessionMinutesLeft(now)) : null;
  const since = intraday?.openAt ? clock(intraday.openAt) : null;
  const basis = finite(FUTURE) && finite(SPOT) ? FUTURE - SPOT : chain.analytics?.basis;
  const kpis = `<div class="flow-kpis">` +
    `<span title="Live ATM ${fmt(atm, 0)} CE + PE. Change compares the same strike at the session's first saved snapshot.">Straddle <b>${finite(straddle) ? fmt(straddle, 1) : '—'}</b> <em class="${tone(straddleChange)}">${finite(straddleChange) ? `${signed(straddleChange, 1)} since ${since}` : ''}</em></span>` +
    `<span title="ATM IV from the latest chain snapshot vs the session's first snapshot">ATM IV <b>${finite(atmIv) && atmIv > 0 ? `${fmt(atmIv, 1)}%` : '—'}</b> <em class="${tone(intraday?.atmIvDay)}">${finite(intraday?.atmIvDay) ? `${signed(intraday.atmIvDay, 1, ' pp')}` : ''}</em></span>` +
    `<span title="One standard deviation of NIFTY over the rest of today's session from annualized ATM IV (252 days × ${SESSION_MINUTES} minutes). About two days in three stay inside; not a forecast.">Rest of day 1σ <b>${range ? `${fmt(range.low, 0)}–${fmt(range.high, 0)}` : '—'}</b> <em>${range ? `±${fmt(range.move, 0)}` : feed.market === 'open' ? 'session over' : 'market closed'}</em></span>` +
    `<span title="Futures minus spot">Basis <b class="${tone(basis)}">${finite(basis) ? signed(basis, 1) : '—'}</b></span></div>`;
  const header = '<div class="flow-row flow-header"><span></span><span>LTP</span><span>vs VWAP</span><span>Buy share</span><span>Book</span><span>Range</span><span>Chg</span></div>';
  return `<section class="live-flow" aria-label="Live order flow">${head}${header}${rows}${kpis}<span class="contract-assessment-foot">Buy share = FYERS total buy ÷ (buy + sell) pending quantity. Book = bid size ÷ ask size. Order-book quantities can be withdrawn; read them as pressure, not commitment.</span></section>`;
}

/**
 * Each series over the latest session only (the IST day of the first series' last bar, 09:15-15:40),
 * indexed to 100 at that series' own first bar of the session. A series with no bar that day has
 * no points and a null change.
 */
export function sessionResponse(seriesByName) {
  const names = Object.keys(seriesByName || {}), last = (seriesByName[names[0]] || []).at(-1);
  if (!last) return { start: null, lines: names.map(name => ({ name, points: [], change: null })) };
  const start = sessionOpen(last.time);
  const lines = names.map(name => {
    const bars = (seriesByName[name] || []).filter(bar => bar.time >= start && bar.time < start + SESSION_MINUTES * 60);
    const base = bars[0]?.close;
    if (!(base > 0)) return { name, points: [], change: null };
    return { name, points: bars.map(bar => ({ time: bar.time, value: bar.close / base * 100 })), change: (bars.at(-1).close / base - 1) * 100 };
  });
  return { start, lines };
}

/** First and last values of an OI-wall strike through the session's summary points. */
export function wallShift(points, key) {
  const values = (points || []).filter(point => finite(point?.[key]));
  if (!values.length) return null;
  const first = values[0], last = values.at(-1);
  return { from: first[key], to: last[key], since: first.time, moved: first[key] !== last[key] };
}

function topList(items, label, side) {
  if (!items?.length) return `<span class="flow-muted">${label}: —</span>`;
  return `<span><em>${label}</em> ${items.map(item => `<b class="${item.change > 0 ? (side === 'ce' ? 'negative' : 'positive') : ''}">${fmt(item.strike, 0)} ${signedCompact(item.change)}</b>`).join(' · ')}</span>`;
}

export function renderOiFlowCard(expiry) {
  const feed = marketStatus(), chain = feed?.chains?.[expiry];
  const head = '<div class="feature-head"><div><span class="eyebrow">INTRADAY POSITIONING</span><h2>OI flow during the session</h2></div></div>';
  const intraday = chain?.intraday;
  if (!intraday?.rows?.length) return `<section class="panel analytics-card oi-flow-card">${head}<div class="mini-empty">${chain ? 'Waiting for a second chain snapshot this session.' : 'Available with FYERS chain snapshots.'}</div></section>`;
  const window = intraday.windowMinutes, since = clock(intraday.openAt), atm = chain.atm;
  const top = intraday.top || {};
  const lists = `<div class="oi-flow-top">${topList(top.ceAddWindow, `Calls added · ${window}m`, 'ce')}${topList(top.peAddWindow, `Puts added · ${window}m`, 'pe')}${topList(top.ceCutWindow, `Calls cut · ${window}m`, 'ce')}${topList(top.peCutWindow, `Puts cut · ${window}m`, 'pe')}</div>`;
  const rows = intraday.rows.filter(row => Math.abs(row.strike - atm) <= 350).map(row => {
    const ivs = [row.ceIvDay, row.peIvDay].filter(finite), iv = ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : null;
    return `<tr class="${row.strike === atm ? 'atm-row' : ''}"><td class="${tone(row.ceWindow)}">${signedCompact(row.ceWindow)}</td><td class="${tone(row.ceDay)}">${signedCompact(row.ceDay)}</td><td class="strike-cell">${fmt(row.strike, 0)}${row.strike === atm ? ' <em>ATM</em>' : ''}</td><td class="${tone(row.peDay)}">${signedCompact(row.peDay)}</td><td class="${tone(row.peWindow)}">${signedCompact(row.peWindow)}</td><td>${signed(iv, 2)}</td></tr>`;
  }).join('');
  const table = `<div class="full-chain-scroll"><table class="oi-flow-table"><thead><tr><th>CE ΔOI ${window}m</th><th>CE ΔOI since ${since}</th><th>STRIKE</th><th>PE ΔOI since ${since}</th><th>PE ΔOI ${window}m</th><th title="FYERS publishes one IV per strike for CE and PE">IV Δ (pp)</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  return `<section class="panel analytics-card oi-flow-card">${head}${lists}${table}<p class="panel-note">Open-interest change versus the session's first saved snapshot (${since} IST) and versus about ${window} minutes ago, in units. Rising call OI with a falling premium usually means call writing (resistance); rising put OI with a falling premium usually means put writing (support). IV Δ is in percentage points since ${since}. Measurements from 3-minute chain snapshots, not trade signals.</p></section>`;
}
