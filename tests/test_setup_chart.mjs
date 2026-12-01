// Strategies: each active setup card draws today's 5m NIFTY bars with its level, stop, target and signal bar.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderSetupCard, setupChart } from '../dist/strategies.js';
import { setLiveState } from '../dist/data.js';

const at = (hh, mm, day = 1) => Date.parse(`2026-12-0${day}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`) / 1000;
// Yesterday's last bars, then today 09:15-10:10 (12 bars) drifting up from 25000.
const bars = [
  ...[15, 20].map(mm => ({ time: at(15, mm, 1), open: 24900, high: 24910, low: 24890, close: 24905, volume: 1 })),
  ...Array.from({ length: 12 }, (_, i) => ({ time: at(9, 15, 2) + i * 300, open: 25000 + i * 5, high: 25012 + i * 5, low: 24995 + i * 5, close: 25008 + i * 5, volume: 1 })),
];
const setup = { key: 'range_breakout', name: 'Range breakout', state: 'ready', side: 'CE', summary: 's', checks: [],
  at: at(10, 0, 2), level: { price: 25040, label: 'Box high 25,040.0' }, room: 40, invalidation: 25010 };
const yOf = (svg, cls) => Number(svg.match(new RegExp(`<line class="${cls}"[^>]*y1="([\\d.]+)"`))?.[1]);

test('the chart shows only today\'s session bars and marks level, stop, target and the signal bar', () => {
  const svg = setupChart(setup, bars, { spot: 25063 });
  assert.equal((svg.match(/class="setup-candle /g) || []).length, 12);
  assert.match(svg, /class="setup-line level"/);
  assert.match(svg, /class="setup-line stop"/);
  assert.match(svg, /class="setup-line target"/);
  assert.match(svg, /class="setup-signal ce"/);
  // Price runs upward on screen: target (25103) above level (25040) above stop (25010).
  const level = yOf(svg, 'setup-line level'), stop = yOf(svg, 'setup-line stop'), target = yOf(svg, 'setup-line target');
  assert.ok(target < level && level < stop, `${target} < ${level} < ${stop}`);
  assert.match(svg, /Target 25,103/);
  assert.match(svg, /Stop 25,010/);
});

test('a PE target sits below spot; open room draws no target line', () => {
  const pe = setupChart({ ...setup, side: 'PE', level: { price: 25050, label: 'Box low' }, invalidation: 25075, room: 30 }, bars, { spot: 25063 });
  assert.ok(yOf(pe, 'setup-line target') > yOf(pe, 'setup-line level'));
  assert.match(pe, /Target 25,033/);
  assert.doesNotMatch(setupChart({ ...setup, room: null }, bars, { spot: 25063 }), /setup-line target/);
});

test('a far target is pinned to the chart edge instead of squashing the bars', () => {
  const svg = setupChart({ ...setup, room: 2000 }, bars, { spot: 25063 });
  assert.match(svg, /Target 27,063 ↑/);
  const target = yOf(svg, 'setup-line target');
  assert.ok(target <= 12, `pinned near the top: ${target}`);
});

test('cards draw the chart only for active setups with bars', () => {
  assert.match(renderSetupCard(setup, { bars, spot: 25063 }), /<svg class="setup-chart"/);
  assert.doesNotMatch(renderSetupCard({ ...setup, state: 'off', side: null }, { bars, spot: 25063 }), /setup-chart/);
  assert.doesNotMatch(renderSetupCard(setup, { bars: [], spot: 25063 }), /setup-chart/);
  assert.doesNotMatch(renderSetupCard(setup, {}), /setup-chart/);
});

test('the Strategies page loads NIFTY history and draws it on the setup cards', async () => {
  const chain = { expiry: 'E1', observedAt: at(10, 6, 2), spot: 25063, atm: 25050, rows: [], gex: { levels: [], profile: [] }, analytics: {} };
  const feed = { mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes: {}, futureSymbol: 'F', trends: {},
    setups: { at: at(10, 10, 2), fresh: true, spot: 25063, roomNeeded: 30, barRange: 15, setups: [setup], levels: [] } };
  setLiveState(feed);
  const root = { innerHTML: '', addEventListener() {} };
  const requests = [];
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1600, innerHeight: 900, addEventListener() {} };
  globalThis.location = { hash: '#/strategies', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => {
    const text = String(url); requests.push(text);
    if (text === '/api/state') return { ok: true, json: async () => feed };
    if (text.startsWith('/api/history') && text.includes('kind=spot')) return { ok: true, json: async () => ({ symbol: 'NSE:NIFTY50-INDEX', candles: bars, historyComplete: true }) };
    return { ok: false, status: 503, text: async () => '' };
  };
  globalThis.WebSocket = class { constructor() { this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  await import('../dist/app.js?setup-chart-test');
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(requests.some(url => url.startsWith('/api/history') && url.includes('kind=spot')), 'spot history requested');
  const card = root.innerHTML.slice(root.innerHTML.indexOf('data-setup="range_breakout"'));
  assert.match(card.slice(0, card.indexOf('</article>')), /<svg class="setup-chart"/);
});
