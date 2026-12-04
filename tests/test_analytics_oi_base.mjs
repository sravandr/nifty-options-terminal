// Analytics: OI change by strike can be read since the open (FYERS, the default) or since the previous snapshot;
// NIFTY vs option premiums carries a time axis.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLiveState, compactAmount } from '../dist/data.js';
import { timeAxis } from '../dist/charts.js';

const at = (hh, mm) => Date.parse(`2026-12-04T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`) / 1000;
const strikes = [25700, 25750, 25800, 25850, 25900];
const leg = (side, strike) => ({ side, strike, expiry: 'E1', symbol: `S${strike}${side}`, ltp: 100, ltpChange: 2, bid: 99, ask: 101,
  oi: 3_000_000 + strike, oiChange: 400_000, volume: 10, iv: 12, delta: side === 'CE' ? .5 : -.5, theta: -9 });
const chain = {
  expiry: 'E1', observedAt: at(10, 57), spot: 25790, atm: 25800,
  rows: strikes.map(strike => ({ strike, ce: leg('CE', strike), pe: leg('PE', strike) })),
  gex: { levels: [], profile: [] }, analytics: { atmIv: 12, nearCeOiChange: 0, nearPeOiChange: 0, skew: 0, pcr: 1, coverage: 'test' },
  // The previous snapshot (10:54): CE OI 20,000 lower at ₹95, PE OI 15,000 higher at ₹104 (both now ₹100).
  // Rows are [ceOi, peOi, ceVolume, peVolume, ceLtp, peLtp].
  intraday: { bases: { prev: { t: at(10, 54), rows: Object.fromEntries(strikes.map(strike => [String(strike), [3_000_000 + strike - 20_000, 3_000_000 + strike + 15_000, 5, 5, 95, 104]])) } } },
};
const feed = { mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes: {}, futureSymbol: 'F', trends: {} };

function page(stored) {
  setLiveState(structuredClone(feed));
  const root = { innerHTML: '', listeners: new Map(), addEventListener(event, handler) { this.listeners.set(event, [...(this.listeners.get(event) || []), handler]); } };
  globalThis.localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1600, innerHeight: 900, addEventListener() {} };
  globalThis.location = { hash: '#/analytics', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => String(url) === '/api/state' ? { ok: true, json: async () => feed } : { ok: false, status: 503, text: async () => '' };
  globalThis.WebSocket = class { constructor() { this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const click = (action, value) => root.listeners.get('click')[0]({ target: { closest: selector => selector === '[data-action]' ? { dataset: { action, value } } : null } });
  return { root, click };
}
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
const oiCard = html => { const start = html.indexOf('oi-card'); return html.slice(start, html.indexOf('</section>', start)); };

test('OI change by strike: since the open by default, the previous snapshot on request, and the choice is remembered', async () => {
  const stored = new Map();
  const { root, click } = page(stored);
  await import('../dist/app.js?oi-base-test');
  await settle();
  let card = oiCard(root.innerHTML);
  assert.match(card, /data-action="oi-change-base" data-value="open"[^>]*aria-pressed="true"/);
  assert.equal((card.match(new RegExp(`<b>${compactAmount(400_000)}`, 'g')) || []).length, 10);      // FYERS oich, both sides
  assert.equal((card.match(/class="build-up lb"/g) || []).length, 10);                              // FYERS: premium +2, OI +4L
  assert.match(card, /versus the previous close/);
  assert.doesNotMatch(card, /<span class="cut"/);                                                   // no cuts since the close
  assert.match(card, /since the previous session's close/i);
  click('oi-change-base', 'prev');
  card = oiCard(root.innerHTML);
  assert.match(card, /data-action="oi-change-base" data-value="prev"[^>]*aria-pressed="true"/);
  assert.equal((card.match(new RegExp(`<b>${compactAmount(20_000)}[ <]`, 'g')) || []).length, 5);       // CE +20K
  assert.equal((card.match(new RegExp(`<b>${compactAmount(-15_000)}[ <]`, 'g')) || []).length, 5);      // PE −15K
  // Tags read the same baseline as the numbers: CE premium +5 with OI added = LB; PE premium −4 with OI cut = LU.
  assert.equal((card.match(/class="build-up lb"/g) || []).length, 5);
  assert.equal((card.match(/class="build-up lu"/g) || []).length, 5);
  assert.match(card, /title="Long build-up:[^"]*versus the previous snapshot at 10:54/);
  assert.doesNotMatch(card, /versus the previous close/);
  // Cuts are drawn differently from adds: the five PE bars.
  assert.equal((card.match(/<span class="cut"/g) || []).length, 5);
  assert.match(card, /previous snapshot at 10:54/);
  await new Promise(resolve => setTimeout(resolve, 350));                                          // layout is saved after 300 ms
  assert.match(stored.get('terminal-layout-v1'), /"oiChangeBase":"prev"/);
});

test('without a previous snapshot the change is shown as unavailable, not as zero', async () => {
  const stored = new Map([['terminal-layout-v1', JSON.stringify({ oiChangeBase: 'prev' })]]);
  const original = feed.chain.intraday;
  feed.chain = { ...feed.chain, intraday: { bases: { prev: null } } };
  feed.chains = { E1: feed.chain };
  const { root } = page(stored);
  await import('../dist/app.js?oi-base-missing-test');
  await settle();
  const card = oiCard(root.innerHTML);
  assert.match(card, /No previous snapshot yet/);
  assert.equal((card.match(/<b>—<\/b>/g) || []).length, 10);
  feed.chain = { ...feed.chain, intraday: original };
  feed.chains = { E1: feed.chain };
});

test('a saved baseline without premiums still shows the OI change, without tags', async () => {
  const stored = new Map([['terminal-layout-v1', JSON.stringify({ oiChangeBase: 'prev' })]]);
  const original = feed.chain.intraday;
  feed.chain = { ...feed.chain, intraday: { bases: { prev: { t: at(10, 54), rows: Object.fromEntries(strikes.map(strike => [String(strike), [3_000_000 + strike - 20_000, 3_000_000 + strike + 15_000, 5, 5]])) } } } };
  feed.chains = { E1: feed.chain };
  const { root } = page(stored);
  await import('../dist/app.js?oi-base-no-premium-test');
  await settle();
  const card = oiCard(root.innerHTML);
  assert.equal((card.match(new RegExp(`<b>${compactAmount(20_000)}</b>`, 'g')) || []).length, 5);
  assert.doesNotMatch(card, /class="build-up/);
  feed.chain = { ...feed.chain, intraday: original };
  feed.chains = { E1: feed.chain };
});

test('time axis: labels on the hour plus the first bar, placed where the chart draws those times', () => {
  const series = [{ points: [{ time: at(9, 15), value: 100 }, { time: at(12, 0), value: 101 }, { time: at(15, 25), value: 102 }] }];
  const html = timeAxis(series, 680, 28);
  const labels = [...html.matchAll(/left:([\d.]+)%">([^<]+)</g)].map(([, left, text]) => [Number(left), text]);
  assert.deepEqual(labels.map(([, text]) => text), ['09:15', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00']);
  assert.ok(labels.every(([left], i) => i === 0 || left > labels[i - 1][0]));
  assert.equal(labels[0][0], +(28 / 680 * 100).toFixed(2));                     // the first bar sits at the left padding
  assert.equal(timeAxis([{ points: [] }], 680, 28), '');
});

test('the NIFTY vs option premiums card shows the time axis', async () => {
  const stored = new Map();
  const { root } = page(stored);
  setLiveState(null);                                                                    // demo session, with demo candles
  globalThis.fetch = async () => ({ ok: false, status: 503, text: async () => '' });     // demo session
  await import('../dist/app.js?premium-axis-test');
  await settle();
  const start = root.innerHTML.indexOf('premium-card'), card = root.innerHTML.slice(start, root.innerHTML.indexOf('</section>', start));
  assert.match(card, /<div class="time-axis"/);
  assert.ok((card.match(/<span style="left:/g) || []).length >= 3);
});
