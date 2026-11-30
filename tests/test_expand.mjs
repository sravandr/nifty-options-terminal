// Expandable panels on the GEX and Analytics pages, and the IV skew + PCR pair on Analytics.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLiveState } from '../dist/data.js';

const at = (hh, mm) => Date.parse(`2026-11-27T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`) / 1000;
const strikes = [24950, 25000, 25050, 25100, 25150];
const leg = (side, strike) => ({ side, strike, expiry: 'E1', symbol: `S${strike}${side}`, ltp: 100, ltpChange: 1, bid: 99, ask: 101,
  oi: 5e6, oiChange: 1e5, volume: 10, iv: 12, delta: side === 'CE' ? .5 : -.5, theta: -9 });
const chain = {
  expiry: 'E1', observedAt: at(11, 0), spot: 25040, atm: 25050,
  rows: strikes.map(strike => ({ strike, ce: leg('CE', strike), pe: leg('PE', strike) })),
  gex: { levels: [{ label: 'CALL WALL', value: 25100, tone: 'call' }, { label: 'SPOT', value: 25040, tone: 'spot' }, { label: 'GEX FLIP', value: 25060, tone: 'flip' }, { label: 'PUT WALL', value: 25000, tone: 'put' }],
    profile: strikes.map((strike, i) => ({ strike, call: 10 + i, put: -12, net: i - 2 })),
    curve: [{ spot: 24950, net: -5 }, { spot: 25050, net: 0 }, { spot: 25150, net: 5 }], flip: 25060, method: 'test' },
  analytics: { atmIv: 12, nearCeOiChange: 0, nearPeOiChange: 0, skew: 0, pcr: 1, coverage: 'test' },
};
const feed = { mode: 'live', market: 'closed', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes: {}, futureSymbol: 'F', trends: {} };
const sessionPoints = [{ time: at(9, 18), netGex: -2e7, callGex: 5e9, putGex: -5e9, callWall: 25100, putWall: 25000, spot: 25040, flip: 25060 },
  { time: at(9, 21), netGex: 1e7, callGex: 5e9, putGex: -5e9, callWall: 25100, putWall: 25000, spot: 25070, flip: 25060 }];
const straddle = { points: [{ time: at(9, 15), atm: 25050, straddle: 180, vwap: 180, volume: 1 }, { time: at(9, 16), atm: 25050, straddle: 175, vwap: 178, volume: 1 }],
  sessionStart: at(9, 15), sessionEnd: at(15, 40), method: 'm', latest: { time: at(9, 16), atm: 25050, straddle: 175, vwap: 178, side: 'below', since: at(9, 16) } };

function page(hash) {
  setLiveState(structuredClone(feed));
  const root = { innerHTML: '', listeners: new Map(), addEventListener(event, handler) { this.listeners.set(event, [...(this.listeners.get(event) || []), handler]); } };
  const events = new Map();
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1600, innerHeight: 900, addEventListener: (event, handler) => events.set(event, handler) };
  globalThis.location = { hash, protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => {
    const text = String(url);
    if (text === '/api/state') return { ok: true, json: async () => feed };
    if (text.startsWith('/api/gex-session')) return { ok: true, json: async () => ({ expiry: 'E1', points: sessionPoints, observedAt: chain.observedAt, sessionStart: at(9, 15), sessionEnd: at(15, 40) }) };
    if (text.startsWith('/api/straddle')) return { ok: true, json: async () => straddle };
    if (text.startsWith('/api/chain-session')) return { ok: true, json: async () => ({ points: [], strikeOi: { atm: 25050, strikes: [25000, 25050, 25100], series: [{ time: at(9, 18), oi: [[1, 2], [3, 4], [5, 6]] }] }, sessionStart: at(9, 15), sessionEnd: at(15, 40), observedAt: chain.observedAt }) };
    return { ok: false, status: 503, text: async () => '' };
  };
  globalThis.WebSocket = class { constructor() { this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const click = (action, id) => root.listeners.get('click')[0]({ target: { closest: selector => selector === '[data-action]' ? { dataset: { action, id } } : null } });
  return { root, events, click };
}
const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
// The section that carries a given expand button.
const sectionFor = (html, id) => {
  const button = html.indexOf(`data-action="expand-chart" data-id="${id}"`);
  if (button < 0) return null;
  const start = html.lastIndexOf('<section', button);
  return html.slice(start, html.indexOf('</section>', button) + 10);
};
// The chart's own SVG (icons are 24x24).
const viewBox = html => [...html.matchAll(/viewBox="0 0 (\d+) (\d+)"/g)].map(match => match.slice(1).map(Number)).find(([w]) => w > 100);

const GEX_PANELS = ['gex-bars', 'gex-curve', 'gex-levels', 'gex-net'];
const ANALYTICS_PANELS = ['tape', 'straddle', 'strike-oi'];

test('GEX page: the four detail panels expand into the overlay and redraw at the larger size', async () => {
  const { root, events, click } = page('#/gex');
  await import('../dist/app.js?expand-gex-test');
  await settle();
  for (const id of GEX_PANELS) assert.ok(sectionFor(root.innerHTML, id), `${id} has an expand button`);
  assert.equal((root.innerHTML.match(/data-action="expand-chart"/g) || []).length, GEX_PANELS.length);   // nothing else expands
  for (const id of GEX_PANELS) {
    const before = sectionFor(root.innerHTML, id);
    assert.doesNotMatch(before, /panel-expanded/);
    click('expand-chart', id);
    const expanded = sectionFor(root.innerHTML, id);
    assert.match(expanded, /class="[^"]*panel-expanded/, id);
    assert.match(expanded, /aria-label="Restore [^"]*"/, id);
    const [smallW, smallH] = viewBox(before), [bigW, bigH] = viewBox(expanded);
    // Full-width panels get taller; half-width ones get wider and taller.
    assert.ok(bigH > smallH && bigW >= Math.min(smallW, 1400), `${id}: ${smallW}x${smallH} -> ${bigW}x${bigH}`);
    // Drawn for the overlay: 90% of the window less the panel's padding, so the SVG is not stretched.
    assert.ok(bigW >= 1300 && bigW <= 1600 * .9, `${id} width ${bigW}`);
    assert.equal((root.innerHTML.match(/panel-expanded/g) || []).length, 1, 'only one panel at a time');
    click('expand-chart', id);
    assert.doesNotMatch(sectionFor(root.innerHTML, id), /panel-expanded/);
  }
  // Esc and leaving the page close it.
  click('expand-chart', 'gex-net');
  assert.match(root.innerHTML, /panel-expanded/);
  events.get('keydown')({ key: 'Escape' });
  assert.doesNotMatch(root.innerHTML, /panel-expanded/);
  click('expand-chart', 'gex-net');
  location.hash = '#/analytics'; events.get('hashchange')();
  location.hash = '#/gex'; events.get('hashchange')();
  assert.doesNotMatch(root.innerHTML, /panel-expanded/);
});

test('Analytics page: tape, straddle and OI-by-strike expand; the rest do not', async () => {
  const { root, click } = page('#/analytics');
  await import('../dist/app.js?expand-analytics-test');
  await settle();
  for (const id of ANALYTICS_PANELS) assert.ok(sectionFor(root.innerHTML, id), `${id} has an expand button`);
  assert.equal((root.innerHTML.match(/data-action="expand-chart"/g) || []).length, ANALYTICS_PANELS.length);
  click('expand-chart', 'straddle');
  const expanded = sectionFor(root.innerHTML, 'straddle');
  assert.match(expanded, /class="panel analytics-card straddle-card panel-expanded"/);
  const [w, h] = viewBox(expanded);
  assert.ok(w >= 1300 && h >= 450, `straddle ${w}x${h}`);
  click('expand-chart', 'strike-oi');
  const oi = sectionFor(root.innerHTML, 'strike-oi');
  assert.match(oi, /panel-expanded/);
  const boxes = [...oi.matchAll(/viewBox="0 0 (\d+) (\d+)"/g)].map(match => match.slice(1).map(Number)).filter(([bw]) => bw > 100);
  assert.equal(boxes.length, 2);
  assert.ok(boxes.every(([bw, bh]) => bw >= 600 && bh >= 400), JSON.stringify(boxes));
  assert.doesNotMatch(sectionFor(root.innerHTML, 'straddle'), /panel-expanded/);
  click('expand-chart', 'tape');
  assert.match(root.innerHTML, /class="panel tape-panel panel-expanded"/);
});

test('an expanded straddle card stays expanded when its minute refresh replaces it', async () => {
  const { renderStraddleCard } = await import('../dist/straddle.js');
  const html = renderStraddleCard({ data: straddle }, { live: true, width: 1410, height: 600, expanded: true });
  assert.match(html, /class="panel analytics-card straddle-card panel-expanded"/);
  assert.deepEqual(viewBox(html), [1410, 600]);
  assert.match(renderStraddleCard({ data: straddle }, { live: true }), /aria-label="Expand ATM straddle vs VWAP"/);
});

test('IV skew and PCR share the left column, beside OI change by strike', async () => {
  const { root } = page('#/analytics');
  await import('../dist/app.js?pair-layout-test');
  await settle();
  const html = root.innerHTML;
  const pair = html.indexOf('<div class="analytics-pair">');
  assert.ok(pair > 0);
  const vol = html.indexOf('vol-card', pair), pcr = html.indexOf('pcr-card', pair), close = html.indexOf('</section></div>', pcr);
  assert.ok(vol > pair && pcr > vol && close > pcr, 'vol-card then pcr-card inside the pair');
  assert.ok(html.indexOf('oi-card') > close, 'OI change by strike follows the pair');
});

test('a failing straddle request is not retried in a loop', async () => {
  const { root } = page('#/analytics');
  const requests = [];
  const base = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).startsWith('/api/straddle')) { requests.push(url); return { ok: false, status: 404, text: async () => '' }; }
    return base(url);
  };
  globalThis.document.querySelector = () => null;      // the card is not found, so the loader falls back to a full render
  await import('../dist/app.js?straddle-retry-test');
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.length, 1);
  assert.match(root.innerHTML, /Straddle unavailable: 404/);
});
