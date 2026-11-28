// Feature tests: build-up tags on the CE/PE chart headers, the net gamma session chart and the
// rolling ATM straddle with VWAP.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLiveState } from '../dist/data.js';

const at = (hh, mm) => Date.parse(`2026-11-27T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`) / 1000;
const leg = (side, strike, ltpChange, oiChange) => ({ side, strike, expiry: 'E1', symbol: `S${strike}${side}`, ltp: 100, ltpChange,
  bid: 99, ask: 101, oi: 5e6, oiChange, volume: 10, iv: 12, delta: side === 'CE' ? .5 : -.5, theta: -9 });
function makeChain(changes, observedAt = at(11, 0)) {
  const rows = [25000, 25050, 25100].map(strike => {
    const [ceLtp, ceOi, peLtp, peOi] = changes[strike] || [null, 0, null, 0];
    return { strike, ce: leg('CE', strike, ceLtp, ceOi), pe: leg('PE', strike, peLtp, peOi) };
  });
  return { expiry: 'E1', observedAt, spot: 25040, atm: 25050, rows, gex: { levels: [], profile: [] },
    analytics: { atmIv: 12, nearCeOiChange: 0, nearPeOiChange: 0, skew: 0, pcr: 1, coverage: 'test' } };
}
function fakePage(hash, feed, extra = {}) {
  const root = { innerHTML: '', addEventListener() {} }, events = new Map(), sockets = [];
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: extra.querySelectorAll || (() => []), querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1920, addEventListener: (event, handler) => events.set(event, handler) };
  globalThis.location = { hash, protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = extra.fetch || (async url => String(url) === '/api/state' ? { ok: true, json: async () => feed } : { ok: false, status: 503, text: async () => '' });
  globalThis.WebSocket = class { constructor() { sockets.push(this); this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  return { root, events, sockets };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

// 1. Build-up tags on the CE and PE chart headers ---------------------------------
test('CE and PE chart headers show the selected strike build-up tag and update with the chain', async () => {
  // 25050 CE: premium down, OI up (short build-up). 25050 PE: premium up, OI down (short covering).
  const chain = makeChain({ 25050: [-5.5, 4e5, 3.25, -3e5] });
  const feed = { mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes: {}, futureSymbol: 'F', trends: {} };
  setLiveState(feed);
  const spans = { CE: { dataset: { side: 'CE' }, innerHTML: '' }, PE: { dataset: { side: 'PE' }, innerHTML: '' } };
  const page = fakePage('#/', feed, { querySelectorAll: selector => selector === '.chart-build-up' ? Object.values(spans) : [] });
  await import('../dist/app.js?build-up-header-test');
  await settle();
  const header = side => page.root.innerHTML.match(new RegExp(`aria-label="25,050 ${side} chart">.*?class="chart-price">.*?</strong>`, 's'))?.[0] || '';
  // The tag sits immediately before the header price.
  assert.match(header('CE'), /<div class="chart-price"><span class="chart-build-up" data-side="CE">\s*<small class="build-up sb"[^>]*>SB<\/small><\/span><strong>/);
  assert.match(header('PE'), /<div class="chart-price"><span class="chart-build-up" data-side="PE">\s*<small class="build-up sc"[^>]*>SC<\/small><\/span><strong>/);
  assert.equal((header('CE').match(/chart-build-up/g) || []).length, 1);
  assert.match(header('CE'), /title="Short build-up: [^"]*premium −5\.50, OI \+4\.0L/);
  // The next 3-minute chain snapshot turns the CE into a long build-up and leaves the PE with no premium change.
  const next = makeChain({ 25050: [2, 1e5, null, -3e5] }, at(11, 3));
  page.sockets[0].onmessage({ data: JSON.stringify({ type: 'chain', expiry: 'E1', chain: next, selected: true, trend: [] }) });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.match(spans.CE.innerHTML, />LB<\/small>/);
  assert.equal(spans.PE.innerHTML, '');
});

test('the header tag is not hidden by the option chart rule that hides price-area spans', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../dist/styles.css', import.meta.url), 'utf8');
  assert.match(css, /\.option-chart \.chart-price span\{display:none\}/);              // still hides the % change
  assert.match(css, /\.option-chart \.chart-price \.chart-build-up\{display:inline-flex/); // more specific: shows the tag
});

// 2. Net gamma through the session ------------------------------------------------
test('net gamma chart is scaled to net alone, green above zero and red below, with gaps left open', async () => {
  const { netGammaChart } = await import('../dist/gex-charts.js');
  const point = (time, netGex) => ({ time, netGex, callGex: 5e9, putGex: -5e9 });
  const points = [point(at(9, 18), 4e7), point(at(9, 21), 1e7), point(at(9, 24), -2e7), point(at(9, 27), -3e7),
    point(at(10, 30), 2e7), point(at(10, 33), 3e7)];                       // 63-minute gap before 10:30
  const chart = netGammaChart(points, { sessionStart: at(9, 15), sessionEnd: at(15, 40), width: 600, height: 200 });
  assert.match(chart.svg, /<clipPath id="[^"]+-above">/);
  assert.match(chart.svg, /fill="#26b99a"/);
  assert.match(chart.svg, /fill="#e17178"/);
  // Each of the two segments (split at the gap) draws its line green above zero and red below.
  assert.equal((chart.svg.match(/class="net-gamma-line positive"[^>]*stroke="#26b99a"[^>]*clip-path="url\(#[^)]+-above\)"/g) || []).length, 2);
  assert.equal((chart.svg.match(/class="net-gamma-line negative"[^>]*stroke="#e17178"[^>]*clip-path="url\(#[^)]+-below\)"/g) || []).length, 2);
  // Axis labels follow net values (tens of crores of rupees), not the billions of call/put GEX.
  const labels = [...chart.svg.matchAll(/text-anchor="end"[^>]*>([^<]+)</g)].map(match => match[1]);
  assert.ok(labels.some(label => /Cr$/.test(label)));
  assert.ok(labels.every(label => !/[0-9]{3},[0-9]{3}Cr/.test(label)), labels.join(' | '));
  assert.deepEqual(chart.latest, { time: at(10, 33), value: 3e7 });
  assert.equal(netGammaChart([], {}).svg, '');
});

test('GEX page shows the net gamma panel from the saved session', async () => {
  const chain = makeChain({});
  chain.gex = { levels: [{ label: 'CALL WALL', value: 25100, tone: 'call' }, { label: 'SPOT', value: 25040, tone: 'spot' }, { label: 'PUT WALL', value: 25000, tone: 'put' }],
    profile: [25000, 25050, 25100].map((strike, i) => ({ strike, call: 10 + i, put: -12, net: i - 2 })), curve: [], method: 'test' };
  const feed = { mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes: {}, futureSymbol: 'F', trends: {} };
  setLiveState(feed);
  const points = [{ time: at(9, 18), netGex: -2e7, callGex: 5e9, putGex: -5e9, callWall: 25100, putWall: 25000, spot: 25040, flip: 25060 },
    { time: at(9, 21), netGex: 1e7, callGex: 5e9, putGex: -5e9, callWall: 25100, putWall: 25000, spot: 25070, flip: 25060 }];
  const page = fakePage('#/gex', feed, { fetch: async url => String(url) === '/api/state' ? { ok: true, json: async () => feed }
    : String(url).startsWith('/api/gex-session') ? { ok: true, json: async () => ({ expiry: 'E1', points, observedAt: chain.observedAt, sessionStart: at(9, 15), sessionEnd: at(15, 40) }) }
    : { ok: false, status: 503, text: async () => '' } });
  await import('../dist/app.js?net-gamma-page-test');
  await settle(); await settle();
  assert.match(page.root.innerHTML, /<h2>Net gamma through the session<\/h2>/);
  assert.match(page.root.innerHTML, /Latest <b class="positive">\+1\.00Cr<\/b> at 09:21/);
  const order = ['Walls, spot and flip through the session', 'Net gamma through the session', 'Gamma exposure through the session'].map(title => page.root.innerHTML.indexOf(title));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
});

// 3. Rolling ATM straddle with VWAP -----------------------------------------------
const straddlePoints = () => [
  { time: at(9, 15), atm: 25050, straddle: 180, vwap: 180, volume: 20 },
  { time: at(9, 16), atm: 25050, straddle: 190, vwap: 186, volume: 30 },
  { time: at(9, 17), atm: 25100, straddle: 170, vwap: 180, volume: 40 },
  { time: at(9, 30), atm: 25100, straddle: 168, vwap: 176, volume: 40 },   // 13-minute gap before this
];
test('straddle chart draws straddle and VWAP, shades buyer and seller runs, counts ATM changes', async () => {
  const { straddleChart } = await import('../dist/straddle.js');
  const svg = straddleChart(straddlePoints(), { sessionStart: at(9, 15), sessionEnd: at(15, 40), width: 600, height: 220 });
  assert.equal((svg.match(/class="straddle-line"/g) || []).length, 2);           // split at the gap
  assert.equal((svg.match(/class="straddle-vwap"/g) || []).length, 2);
  assert.match(svg, /class="straddle-zone buyers"/);
  assert.match(svg, /class="straddle-zone sellers"/);
  const { atmChanges } = await import('../dist/straddle.js');
  assert.equal(atmChanges(straddlePoints()), 1);
  assert.equal(straddleChart([], {}), '');
});

test('straddle card states where the straddle is against VWAP and what that favours', async () => {
  const { renderStraddleCard } = await import('../dist/straddle.js');
  const data = { points: straddlePoints(), sessionStart: at(9, 15), sessionEnd: at(15, 40), method: 'm',
    latest: { ...straddlePoints()[3], side: 'below', since: at(9, 17) } };
  const html = renderStraddleCard({ data }, { live: true, width: 600 });
  assert.match(html, /<h2>ATM straddle vs VWAP<\/h2>/);
  assert.match(html, /Straddle <b>168\.00<\/b>/);
  assert.match(html, /VWAP <b>176\.00<\/b>/);
  assert.match(html, /class="straddle-verdict sellers"[^>]*>Below VWAP since 09:17 · premiums decaying, favours sellers</);
  assert.match(html, /ATM <b>25,100<\/b>/);
  assert.match(html, /The ATM strike changed 1 time this session/);
  assert.match(renderStraddleCard({ data: { ...data, latest: { ...data.latest, side: 'above' } } }, { live: true }), /favours buyers/);
  assert.match(renderStraddleCard(null, { live: false }), /Available with FYERS data/);
  assert.match(renderStraddleCard({ loading: true }, { live: true }), /Loading/);
  assert.match(renderStraddleCard({ error: '503' }, { live: true }), /unavailable: 503/);
});

test('Analytics page loads the straddle for the selected expiry and shows the card', async () => {
  const chain = makeChain({});
  const feed = { mode: 'live', market: 'closed', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes: {}, futureSymbol: 'F', trends: {} };
  setLiveState(feed);
  const requested = [];
  const data = { points: straddlePoints(), sessionStart: at(9, 15), sessionEnd: at(15, 40), method: 'm', expiry: 'E1',
    latest: { ...straddlePoints()[3], side: 'below', since: at(9, 17) } };
  const page = fakePage('#/analytics', feed, { fetch: async url => {
    const text = String(url);
    if (text === '/api/state') return { ok: true, json: async () => feed };
    if (text.startsWith('/api/straddle')) { requested.push(text); return { ok: true, json: async () => data }; }
    return { ok: false, status: 503, text: async () => '' };
  } });
  await import('../dist/app.js?straddle-page-test');
  await settle(); await settle();
  assert.deepEqual(requested, ['/api/straddle?expiry=E1']);
  assert.match(page.root.innerHTML, /class="panel analytics-card straddle-card"/);
  assert.match(page.root.innerHTML, /favours sellers/);
});
