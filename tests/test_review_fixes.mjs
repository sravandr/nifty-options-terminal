// Regression tests for the browser-side bugs listed in REVIEW.md (grouped by fix step).
import test from 'node:test';
import assert from 'node:assert/strict';
import { candles, setLiveHistory, setLiveState, updateLiveQuotes } from '../dist/data.js';

const minute = Date.parse('2026-11-13T10:00:00+05:30') / 1000;
const row = strike => ({ strike,
  ce: { side: 'CE', strike, expiry: 'E1', symbol: `S${strike}CE`, ltp: 100, bid: 99, ask: 101, oi: 5e6, oiChange: 4e5, volume: 10, iv: 12, delta: .5, theta: -9 },
  pe: { side: 'PE', strike, expiry: 'E1', symbol: `S${strike}PE`, ltp: 90, bid: 89, ask: 91, oi: 6e6, oiChange: -3e5, volume: 10, iv: 12, delta: -.5, theta: -9 } });
export function liveState(extra = {}) {
  const chain = { expiry: 'E1', observedAt: minute, spot: 25040, atm: 25050, rows: [25000, 25050, 25100].map(row), gex: { levels: [], profile: [] }, analytics: {} };
  setLiveState({ mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1', 'E2'], quotes: {}, futureSymbol: 'F', trends: {}, ...extra });
  return chain;
}

// Step 2 (H2) ------------------------------------------------------------------
test('a closed minute from the collector replaces the forming candle the chart was holding', () => {
  liveState();
  setLiveHistory('future', 'E1', 'CE', 25050, 'F', [{ time: minute - 60, open: 99, high: 100, low: 99, close: 100, volume: 800 }], true);
  const forming = { time: minute, open: 100, high: 101, low: 100, close: 101, volume: 500 };
  updateLiveQuotes({ F: { symbol: 'F', ltp: 101, time: minute + 58 } }, { F: forming }, minute + 58);
  const final = { time: minute, open: 100, high: 104.5, low: 100, close: 104.5, volume: 1400 };
  updateLiveQuotes({ F: { symbol: 'F', ltp: 104.5, time: minute + 59 } }, { F: null }, minute + 59, { F: [final] });
  assert.deepEqual({ ...candles('future', 'E1', 'CE', 25050, '1m').at(-1) }, final);
  // The next minute's forming candle is appended after it; the closed one stays intact.
  const next = { time: minute + 60, open: 104.5, high: 105, low: 104, close: 104.8, volume: 60 };
  updateLiveQuotes({ F: { symbol: 'F', ltp: 104.8, time: minute + 62 } }, { F: next }, minute + 62, {});
  const bars = candles('future', 'E1', 'CE', 25050, '1m');
  assert.deepEqual([bars.at(-2).close, bars.at(-1).close], [104.5, 104.8]);
  assert.equal(candles('future', 'E1', 'CE', 25050, '5m').at(-1).high, 105);
});

// Step 3 (H3) ------------------------------------------------------------------
test('after the feed reconnects, every loaded series refetches its recent candles, on screen or not', async () => {
  const chain = liveState();
  const feed = { mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1', 'E2'], quotes: {}, futureSymbol: 'F', trends: {} };
  const old = Math.floor(Date.now() / 1000) - 3600;
  const bars = [{ time: old, open: 1, high: 2, low: 1, close: 2, volume: 5 }];
  setLiveHistory('spot', 'E1', 'CE', 25050, 'NSE:NIFTY50-INDEX', bars, true);
  setLiveHistory('option', 'E1', 'PE', 25000, 'S25000PE', bars, true);   // viewed earlier, not on screen now
  const root = { innerHTML: '', addEventListener() {} }, requested = [];
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1920, addEventListener() {} };
  globalThis.location = { hash: '#/gex', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => {
    const text = String(url);
    if (text.startsWith('/api/history')) {
      const query = new URLSearchParams(text.split('?')[1]); requested.push(query);
      const symbol = query.get('kind') === 'option' ? `S${query.get('strike')}${query.get('side')}` : query.get('kind') === 'spot' ? 'NSE:NIFTY50-INDEX' : 'F';
      return { ok: true, json: async () => ({ symbol, candles: bars, since: Number(query.get('since')) || null, historyComplete: true }) };
    }
    return text === '/api/state' ? { ok: true, json: async () => feed } : { ok: false, status: 503, text: async () => '' };
  };
  const sockets = [];
  globalThis.WebSocket = class { constructor() { sockets.push(this); this.readyState = 1; } };
  const realTimeout = globalThis.setTimeout;
  await import('../dist/app.js?reconnect-test');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sockets.length, 1);
  sockets[0].onmessage({ data: JSON.stringify({ type: 'snapshot', state: feed }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requested.length, 0, 'a first connection has nothing to repair');
  // The connection drops and comes back.
  globalThis.setTimeout = (fn, ms) => ms === 3000 ? realTimeout(fn, 0) : realTimeout(fn, ms);
  try {
    sockets[0].readyState = 3; sockets[0].onclose();
    await new Promise(resolve => realTimeout(resolve, 20));
  } finally { globalThis.setTimeout = realTimeout; }
  assert.equal(sockets.length, 2);
  sockets[1].onmessage({ data: JSON.stringify({ type: 'snapshot', state: feed }) });
  await new Promise(resolve => setImmediate(resolve));
  const kinds = requested.map(query => `${query.get('kind')}${query.get('kind') === 'option' ? `|${query.get('side')}|${query.get('strike')}` : ''}`).sort();
  assert.deepEqual(kinds, ['future', 'option|PE|25000', 'spot']);   // 'future' was loaded by the test above
  assert.ok(requested.every(query => Number(query.get('since')) > 0));
  // A history audit for a symbol that is loaded but not on screen is refetched too.
  requested.length = 0;
  sockets[1].onmessage({ data: JSON.stringify({ type: 'history', symbol: 'S25000PE', from: old - 600 }) });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requested.map(query => `${query.get('side')}|${query.get('strike')}|${query.get('since')}`), [`PE|25000|${old - 600}`]);
});

// Step 4 (H4) ------------------------------------------------------------------
test('premium response covers only the latest session and carries real times', async () => {
  const { sessionResponse } = await import('../dist/intraday.js');
  const { multiLineByTime } = await import('../dist/charts.js');
  const day1 = Date.parse('2026-11-12T09:15:00+05:30') / 1000, day2 = Date.parse('2026-11-13T09:15:00+05:30') / 1000;
  const series = (first, values) => values.map((close, i) => ({ time: first + i * 300, open: close, high: close, low: close, close }));
  const spot = [...series(day1, [24000, 24100]), ...series(day2, [25000, 25100, 25250])];
  const ce = [...series(day1, [10, 12]), ...series(day2 + 300, [200, 220])];      // first trade today at 09:20
  const pe = series(day1, [300, 280]);                                           // no trade today
  const result = sessionResponse({ NIFTY: spot, CE: ce, PE: pe });
  assert.equal(result.start, day2);
  const [nifty, call, put] = result.lines;
  assert.equal(nifty.change.toFixed(4), '1.0000');          // 25250 / 25000, not 25250 / 24000
  assert.equal(call.change.toFixed(4), '10.0000');          // 220 / 200, not 220 / 10
  assert.equal(put.change, null);
  assert.deepEqual(nifty.points.map(point => point.time), [day2, day2 + 300, day2 + 600]);
  assert.equal(nifty.points[0].value, 100);
  assert.deepEqual(call.points.map(point => point.time), [day2 + 300, day2 + 600]);
  // Lines are placed by time: the CE line starts one bar to the right of the NIFTY line.
  const svg = multiLineByTime(result.lines.map(line => ({ name: line.name, color: '#000', points: line.points })), 600, 200);
  const starts = [...svg.matchAll(/points="([\d.]+),/g)].map(match => Number(match[1]));
  assert.equal(starts.length, 2);
  assert.ok(starts[1] > starts[0]);
});

// Step 5 (H5) ------------------------------------------------------------------
test('live mode reports missing data instead of demo fixture numbers', async () => {
  const { optionQuote, optionChain, analysisSnapshot, fmt, short } = await import('../dist/data.js');
  liveState();
  const outside = optionQuote('CE', 26000, 'E1');
  assert.equal(outside.missing, true);
  assert.deepEqual([outside.ltp, outside.bid, outside.ask, outside.oi, outside.iv], [null, null, null, null, null]);
  assert.deepEqual([outside.side, outside.strike, outside.expiry], ['CE', 26000, 'E1']);
  assert.deepEqual(optionChain('E2'), []);                       // expiry whose chain has not arrived
  assert.ok(analysisSnapshot('E2').every(item => item.value === '—'));
  assert.equal(optionQuote('CE', 25050, 'E1').ltp, 100);          // a loaded contract is unaffected
  assert.equal(fmt(null), '—');
  assert.equal(fmt(undefined, 0), '—');
  assert.equal(short(null), '—');
  assert.equal(fmt(1234.5), '1,234.50');
  setLiveState(null);
  assert.ok(optionQuote('CE', 26000, 'E1').ltp > 0);             // demo mode still has its fixture
  assert.equal(optionChain('E2').length, 19);
});

test('pages render a pinned or selected contract that has no live data as dashes', async () => {
  const chain = liveState();
  const feed = { mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1', 'E2'], quotes: {}, futureSymbol: 'F', trends: {} };
  const root = { innerHTML: '', addEventListener() {} }, events = new Map();
  globalThis.localStorage = { getItem: key => key === 'terminal-layout-v1' ? JSON.stringify({ pinned: ['E1|CE|26000', 'E2|PE|25000'] }) : null, setItem() {} };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1920, addEventListener: (event, handler) => events.set(event, handler) };
  globalThis.location = { hash: '#/watchlist', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => String(url) === '/api/state' ? { ok: true, json: async () => feed } : { ok: false, status: 503, text: async () => '' };
  globalThis.WebSocket = class { constructor() { this.readyState = 1; } };
  try {
    await import('../dist/app.js?missing-data-test');
    await new Promise(resolve => setImmediate(resolve));
    assert.doesNotMatch(root.innerHTML, /Page temporarily unavailable/);
    assert.match(root.innerHTML, /26,000 CE/);
    assert.match(root.innerHTML, /₹—/);
    assert.doesNotMatch(root.innerHTML, /17\.79/);               // the demo fixture's price for 26000 CE
    for (const hash of ['#/', '#/option-chain', '#/analytics']) {
      location.hash = hash; events.get('hashchange')();
      assert.doesNotMatch(root.innerHTML, /Page temporarily unavailable/, hash);
      assert.doesNotMatch(root.innerHTML, /null|undefined|NaN/, hash);
    }
  } finally { delete globalThis.localStorage; }
});

// Step 7 (M11, L15) -------------------------------------------------------------
test('the session is 09:15-15:40 IST before 7 Dec 2026 in one browser module', async () => {
  const session = await import('../dist/session.js');
  const at = (hh, mm) => Date.parse(`2026-11-13T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`) / 1000;
  assert.deepEqual([session.OPEN_MINUTE, session.closeMinute(at(12, 0)), session.sessionMinutes(at(12, 0))], [555, 940, 385]);
  assert.deepEqual([at(9, 14), at(9, 15), at(15, 39), at(15, 40)].map(session.inSession), [false, true, true, false]);
  assert.equal(session.istMinute(at(15, 39)), 939);
  assert.equal(session.bucketOf(at(15, 37), '5m'), at(15, 35));
  assert.equal(session.bucketOf(at(15, 37), '15m'), at(15, 30));
  assert.equal(session.bucketOf(at(15, 37), '1h'), at(15, 15));
  assert.equal(session.bucketOf(at(15, 37), '1D'), at(0, 0));
  // The day's last hourly bar (15:15) and the daily bar both close at 15:40.
  assert.equal(session.barCloseTime(at(15, 15), '1h'), at(15, 40));
  assert.equal(session.barCloseTime(at(14, 15), '1h'), at(15, 15));
  assert.equal(session.barCloseTime(at(0, 0), '1D'), at(15, 40));
  assert.equal(session.barCloseTime(at(15, 35), '5m'), at(15, 40));
  const charts = await import('../dist/charts.js');
  assert.equal(charts.barCountdown(at(15, 15), '1h', at(15, 20)), '20:00');
  const { sessionMinutesLeft, remainingDayRange } = await import('../dist/intraday.js');
  assert.equal(sessionMinutesLeft(at(15, 35)), 5);
  assert.equal(sessionMinutesLeft(at(15, 40)), 0);
  assert.equal(sessionMinutesLeft(at(9, 14)), 0);
  assert.equal(remainingDayRange(25000, 12, 390).move.toFixed(4), (25000 * .12 * Math.sqrt(1 / 252)).toFixed(4));
});

test('session VWAP uses 09:15-15:40 and ignores pre-open bars', async () => {
  const { sessionVwap } = await import('../dist/indicators.js');
  const at = (hh, mm) => Date.parse(`2026-11-13T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`) / 1000;
  const bar = (time, price, volume) => ({ time, open: price, high: price, low: price, close: price, volume });
  const minutes = [bar(at(9, 10), 500, 1000), bar(at(9, 15), 100, 10), bar(at(15, 35), 200, 30)];
  const { values } = sessionVwap(minutes, minutes, '1m');
  assert.deepEqual(values, [null, 100, 175]);
});

// Step 9 (M8) ------------------------------------------------------------------
test('one compact formatter writes thousands, lakhs and crores', async () => {
  const { compactAmount, short } = await import('../dist/data.js');
  assert.deepEqual([950, 15300, -250000, 7500000, 17300000, 0].map(compactAmount), ['950', '15.3K', '−2.5L', '75.0L', '1.73Cr', '0']);
  assert.deepEqual([compactAmount(null), compactAmount(NaN), compactAmount(undefined)], ['—', '—', '—']);
  assert.equal(short, compactAmount);
  const { profileAmount } = await import('../dist/charts.js');
  const { amount } = await import('../dist/tape.js');
  const { compactOi } = await import('../dist/strike-oi.js');
  for (const format of [profileAmount, amount, compactOi]) assert.equal(format(-1234567), '−12.3L');
});

test('OI shading and change bars scale to the largest value on screen, not a demo-sized constant', async () => {
  const { scaleShare } = await import('../dist/data.js');
  assert.deepEqual([scaleShare(5e6, 1e7), scaleShare(-2e7, 1e7), scaleShare(5, 0), scaleShare(null, 10)], [.5, 1, 0, 0]);
  // FYERS OI is in units: millions near ATM.
  const strikes = [24900, 24950, 25000, 25050, 25100, 25150, 25200];
  const leg = (side, strike, i) => ({ side, strike, expiry: 'E1', symbol: `S${strike}${side}`, ltp: 100, bid: 99, ask: 101,
    oi: (i + 1) * 1e6, oiChange: (i - 3) * 4e5, volume: 10, iv: 12, delta: side === 'CE' ? .5 : -.5, theta: -9 });
  const chain = { expiry: 'E1', observedAt: minute, spot: 25040, atm: 25050, rows: strikes.map((strike, i) => ({ strike, ce: leg('CE', strike, i), pe: leg('PE', strike, i) })),
    gex: { levels: [], profile: [] }, analytics: { atmIv: 12, nearCeOiChange: 0, nearPeOiChange: 0, skew: 0, pcr: 1, coverage: 'test' } };
  const feed = { mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes: {}, futureSymbol: 'F', trends: {} };
  setLiveState(feed);
  const root = { innerHTML: '', addEventListener() {} }, events = new Map();
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1920, addEventListener: (event, handler) => events.set(event, handler) };
  globalThis.location = { hash: '#/option-chain', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => String(url) === '/api/state' ? { ok: true, json: async () => feed } : { ok: false, status: 503, text: async () => '' };
  globalThis.WebSocket = class { constructor() { this.readyState = 1; } };
  await import('../dist/app.js?oi-scale-test');
  await new Promise(resolve => setImmediate(resolve));
  const heats = [...root.innerHTML.matchAll(/--heat:([\d.]+)/g)].map(match => Number(match[1]));
  assert.ok(heats.length >= 14);
  assert.equal(Math.max(...heats), .23);                     // the largest OI on screen gets full shading
  assert.ok(Math.min(...heats) < .05, `smallest heat ${Math.min(...heats)}`);   // 1M of 7M
  assert.match(root.innerHTML, />70\.0L</);                  // 7,000,000, not "7000.0K"
  location.hash = '#/analytics'; events.get('hashchange')();
  const widths = [...root.innerHTML.matchAll(/oi-bar-left"><span(?: class="cut")? style="width:([\d.]+)%/g)].map(match => Number(match[1]));
  assert.equal(widths.length, 7);
  assert.equal(Math.max(...widths), 100);
  assert.ok(widths.filter(width => width === 100).length <= 2, `widths ${widths}`);   // only the largest change fills the bar
  assert.ok(widths.includes(0));
});

// Step 10 (M9) -----------------------------------------------------------------
test('price axis ticks are round values, so a label without decimals sits exactly on its line', async () => {
  const { priceTicks } = await import('../dist/charts.js');
  const { fmt } = await import('../dist/data.js');
  const check = (lo, hi, kind, digits) => {
    const axis = priceTicks(lo, hi, kind);
    assert.equal(axis.digits, digits);
    assert.ok(axis.ticks.length >= 2 && axis.ticks.length <= 8, `${kind}: ${axis.ticks}`);
    const steps = axis.ticks.slice(1).map((value, i) => +(value - axis.ticks[i]).toFixed(6));
    assert.equal(new Set(steps).size, 1, `${kind}: uneven ${axis.ticks}`);
    for (const value of axis.ticks) {
      assert.ok(value >= lo && value <= hi);
      assert.equal(Number(fmt(value, digits).replace(/,/g, '')), value, `${kind}: label ${fmt(value, digits)} is not ${value}`);
    }
    return axis.ticks;
  };
  // The 12-point spot view from the review: labels used to be 25,428 for 25,428.25.
  assert.deepEqual(check(25419.1, 25431.3, 'spot', 0), [25420, 25422, 25424, 25426, 25428, 25430]);
  check(25419.1, 25421.4, 'future', 0);          // a very tight view still uses whole points
  check(24800, 25650, 'spot', 0);
  check(100.2, 103.7, 'option', 1);
  check(12.81, 12.93, 'vix', 2);
  assert.deepEqual(priceTicks(5, 5, 'spot').ticks, []);
});

test('the GEX levels panel shows a fixed window of 10 strikes centred on spot', async () => {
  const { gexWindow } = await import('../dist/data.js');
  const profile = Array.from({ length: 41 }, (_, i) => ({ strike: 24000 + i * 50, call: 10 + i, put: -5, net: 5 + i }));
  const strikes = spot => gexWindow(profile, null, spot).map(point => point.strike);
  assert.deepEqual(strikes(25040), [24800, 24850, 24900, 24950, 25000, 25050, 25100, 25150, 25200, 25250]);
  assert.deepEqual(strikes(25001), [24800, 24850, 24900, 24950, 25000, 25050, 25100, 25150, 25200, 25250].map(s => s - 50 + 50));
  assert.equal(strikes(24010).length, 10);                         // near the edge of the chain: still 10
  assert.deepEqual(strikes(24010).slice(0, 2), [24000, 24050]);
  // Strikes without usable IV are not plotted and do not take a slot.
  const rows = profile.map(point => ({ strike: point.strike, ce: { iv: point.strike === 25000 ? 0 : 12 }, pe: { iv: point.strike === 25000 ? 0 : 12 } }));
  const filtered = gexWindow(profile, rows, 25040).map(point => point.strike);
  assert.equal(filtered.length, 10);
  assert.ok(!filtered.includes(25000));
  assert.deepEqual(gexWindow([], null, 25040), []);
});

test('Terminal GEX panel plots 10 bars even when the walls are far from spot', async () => {
  const strikes = Array.from({ length: 41 }, (_, i) => 24000 + i * 50);
  const leg = (side, strike) => ({ side, strike, expiry: 'E1', symbol: `S${strike}${side}`, ltp: 100, bid: 99, ask: 101, oi: 1e6, oiChange: 1e5, volume: 10, iv: 12, delta: side === 'CE' ? .5 : -.5, theta: -9 });
  const gex = { profile: strikes.map((strike, i) => ({ strike, call: 10 + i, put: -5, net: 5 + i })), curve: [], method: 'test',
    levels: [{ label: 'CALL WALL', value: 26000, tone: 'call' }, { label: 'SPOT', value: 25040, tone: 'spot' }, { label: 'PUT WALL', value: 24000, tone: 'put' }] };
  const chain = { expiry: 'E1', observedAt: minute, spot: 25040, atm: 25050, rows: strikes.map(strike => ({ strike, ce: leg('CE', strike), pe: leg('PE', strike) })),
    gex, analytics: { atmIv: 12, nearCeOiChange: 0, nearPeOiChange: 0, skew: 0, pcr: 1, coverage: 'test' } };
  const feed = { mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes: {}, futureSymbol: 'F', trends: {} };
  setLiveState(feed);
  const root = { innerHTML: '', addEventListener() {} };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1920, addEventListener() {} };
  globalThis.location = { hash: '#/', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => String(url) === '/api/state' ? { ok: true, json: async () => feed } : { ok: false, status: 503, text: async () => '' };
  globalThis.WebSocket = class { constructor() { this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  await import('../dist/app.js?gex-window-test');
  await new Promise(resolve => setImmediate(resolve));
  const panel = root.innerHTML.match(/class="mini-gex-profile">(.*?)<\/svg>/s)?.[1] || '';
  assert.equal((panel.match(/<rect /g) || []).length, 10);
  assert.match(root.innerHTML, /10 of 41 strikes plotted/);
  assert.match(root.innerHTML, /CALL WALL<\/span><b>26,000<\/b>/);   // the wall value is still listed
});

// Step 11 (M10, L16) -----------------------------------------------------------
test('chart header price has one source: the live quote, else the last candle; basis colour follows its sign', async () => {
  const chain = liveState();
  const quotes = { 'NSE:NIFTY50-INDEX': { symbol: 'NSE:NIFTY50-INDEX', ltp: 25010.5 }, F: { symbol: 'F', ltp: 25000 } };
  const feed = { mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes, futureSymbol: 'F', trends: {} };
  setLiveState(feed);
  const bar = close => [{ time: minute, open: close, high: close, low: close, close, volume: 1 }];
  setLiveHistory('spot', 'E1', 'CE', 25050, 'NSE:NIFTY50-INDEX', bar(24990), true);   // candle close differs from the quote
  setLiveHistory('vix', 'E1', 'CE', 25050, 'NSE:INDIAVIX-INDEX', bar(13.25), true);    // no VIX quote yet
  const root = { innerHTML: '', addEventListener() {} };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1920, addEventListener() {} };
  globalThis.location = { hash: '#/', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => String(url) === '/api/state' ? { ok: true, json: async () => feed } : { ok: false, status: 503, text: async () => '' };
  globalThis.WebSocket = class { constructor() { this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  await import('../dist/app.js?header-price-test');
  await new Promise(resolve => setImmediate(resolve));
  const header = label => root.innerHTML.match(new RegExp(`aria-label="${label} chart">.*?<div class="chart-price"><strong>([^<]+)</strong>`, 's'))?.[1];
  assert.equal(header('NIFTY Spot'), '25,010.50');      // the quote, not the candle's 24,990.00
  assert.equal(header('NIFTY Futures'), '25,000.00');
  assert.equal(header('India VIX'), '13.25');           // no quote: the last candle
  assert.match(root.innerHTML, /Basis <b class="negative">−?-?10\.50<\/b>/);
});

// Step 13 (L14) ----------------------------------------------------------------
test('a live bid or ask of zero is shown as zero, not replaced by the old chain value', async () => {
  const { optionQuote } = await import('../dist/data.js');
  liveState({ quotes: { S25050CE: { symbol: 'S25050CE', ltp: 98, bid: 0, ask: 97.5 }, S25050PE: { symbol: 'S25050PE', ltp: 88, bid: null, ask: undefined } } });
  const ce = optionQuote('CE', 25050, 'E1'), pe = optionQuote('PE', 25050, 'E1');
  assert.deepEqual([ce.ltp, ce.bid, ce.ask], [98, 0, 97.5]);      // no bid in the book
  assert.deepEqual([pe.ltp, pe.bid, pe.ask], [88, 89, 91]);       // the socket sent no bid/ask: keep the chain's
});
