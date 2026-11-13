import test from 'node:test';
import assert from 'node:assert/strict';
import { candles, candleChangeIndex, mergeLiveHistory, setLiveHistory, setLiveState, updateLiveQuotes, updateLiveChain, lastLiveCandleTime, demoMarket, EXPIRIES, ATM } from '../dist/data.js';
import { buildUp, buildUpTag } from '../dist/build-up.js';

const start = Date.parse('2026-09-28T09:15:00+05:30') / 1000;
const bar = (i, price = 100 + i) => ({ time: start + i * 60, open: price, high: price + 1, low: price - 1, close: price + .5, volume: 10 });

function fullAggregate(bars, frame) {
  const span = { '5m': 300, '15m': 900, '1h': 3600, '1D': 86400 }[frame], anchor = frame === '1h' ? 555 * 60 : 0;
  const out = []; let previous = null;
  for (const item of bars) {
    const bucket = Math.floor((item.time + 19800 - anchor) / span) * span - 19800 + anchor;
    if (bucket !== previous) { out.push({ ...item, time: bucket }); previous = bucket; }
    else { const last = out.at(-1); last.high = Math.max(last.high, item.high); last.low = Math.min(last.low, item.low); last.close = item.close; last.volume += item.volume; }
  }
  return out;
}

test('incremental timeframe aggregation matches a full rebuild through live ticks', () => {
  const expiry = 'incremental-test', symbol = 'NSE:INCR-TEST';
  const chain = { expiry, atm: ATM, spot: 25000, observedAt: start, rows: demoMarket.optionChain(EXPIRIES[0]) };
  setLiveState({ mode: 'live', market: 'open', expiry, expiries: [expiry], chain, chains: { [expiry]: chain }, quotes: {} });
  const history = Array.from({ length: 200 }, (_, i) => bar(i));
  setLiveHistory('spot', expiry, 'CE', ATM, symbol, history);
  let seed = 3; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const frames = ['1m', '5m', '15m', '1h', '1D'];
  let previous = Object.fromEntries(frames.map(frame => [frame, candles('spot', expiry, 'CE', ATM, frame)]));
  const truth = history.map(item => ({ ...item }));
  for (let step = 0; step < 300; step++) {
    const index = 199 + Math.floor(step / 3) - (rnd() < .1 ? 3 : 0);
    const forming = { ...bar(index, 100 + rnd() * 10), volume: Math.round(rnd() * 20) };
    updateLiveQuotes({}, { [symbol]: forming }, forming.time);
    const at = truth.findIndex(item => item.time === forming.time);
    if (at >= 0) truth[at] = forming; else { truth.push(forming); truth.sort((a, b) => a.time - b.time); }
    for (const frame of frames) {
      const next = candles('spot', expiry, 'CE', ATM, frame);
      const expected = frame === '1m' ? truth : fullAggregate(truth, frame);
      assert.deepEqual(next.map(({ time, open, high, low, close, volume }) => ({ time, open, high, low, close, volume })),
        expected.map(({ time, open, high, low, close, volume }) => ({ time, open, high, low, close, volume })), `${frame} step ${step}`);
      const changed = candleChangeIndex(previous[frame], next);
      for (let i = 0; i < Math.min(changed, previous[frame].length); i++) assert.equal(previous[frame][i], next[i], `${frame} prefix ${i}`);
      assert.notEqual(next, previous[frame], 'a changed series is a new array so charts can rebase their view');
      previous[frame] = next;
    }
  }
  assert.equal(candles('spot', expiry, 'CE', ATM, '5m'), candles('spot', expiry, 'CE', ATM, '5m'), 'unchanged candles are cached');
  setLiveState(null);
});

test('incremental history replaces only candles after the audit start', () => {
  const expiry = 'merge-test', symbol = 'NSE:MERGE';
  setLiveHistory('option', expiry, 'CE', 1, symbol, Array.from({ length: 10 }, (_, i) => bar(i)));
  const before = candles('option', expiry, 'CE', 1, '1m');
  assert.equal(mergeLiveHistory('option', expiry, 'CE', 1, symbol, [bar(6), bar(7), bar(8), bar(9)], start + 360), false);
  assert.equal(candles('option', expiry, 'CE', 1, '1m'), before);
  assert.equal(mergeLiveHistory('option', expiry, 'CE', 1, symbol, [bar(6), { ...bar(7), close: 1 }, bar(8), bar(9), bar(10)], start + 360), true);
  const after = candles('option', expiry, 'CE', 1, '1m');
  assert.equal(after.length, 11);
  assert.equal(after[7].close, 1);
  assert.equal(candleChangeIndex(before, after), 7);
  assert.equal(lastLiveCandleTime('option', expiry, 'CE', 1), start + 600);
  // A different contract is a full replacement.
  assert.equal(mergeLiveHistory('option', expiry, 'CE', 1, 'NSE:OTHER', [bar(0)], start), true);
  assert.equal(candles('option', expiry, 'CE', 1, '1m').length, 1);
});

test('a routine chain refresh updates one expiry without replacing live state', () => {
  const expiry = EXPIRIES[0], rows = demoMarket.optionChain(expiry);
  const chain = { expiry, atm: ATM, spot: 25000, observedAt: 1000, rows };
  const other = { expiry: 'LATER', atm: ATM, spot: 25000, observedAt: 1000, rows };
  setLiveState({ mode: 'live', market: 'open', expiry, expiries: [expiry, 'LATER'], chain, chains: { [expiry]: chain, LATER: other }, futureSymbol: 'NSE:FUT', quotes: { 'NSE:FUT': { ltp: 25010 } }, trends: {} });
  assert.equal(updateLiveChain('LATER', { ...other, observedAt: 1180 }, [{ time: 1180, pcr: 1 }]), false);
  assert.equal(updateLiveChain(expiry, { ...chain, observedAt: 1180, atm: ATM + 50 }), true);
  setLiveState(null);
});

test('OI build-up classifies premium and OI changes and stays silent without data', () => {
  assert.equal(buildUp({ ltpChange: 2, oiChange: 100 }), 'LB');
  assert.equal(buildUp({ ltpChange: -2, oiChange: 100 }), 'SB');
  assert.equal(buildUp({ ltpChange: 2, oiChange: -100 }), 'SC');
  assert.equal(buildUp({ ltpChange: -2, oiChange: -100 }), 'LU');
  assert.equal(buildUp({ ltpChange: null, oiChange: 100 }), null);
  assert.equal(buildUp({ oiChange: 100 }), null);
  assert.equal(buildUp({ ltpChange: 0, oiChange: 100 }), null);
  assert.match(buildUpTag({ ltpChange: 1, oiChange: 1 }), /class="build-up lb" title="Long build-up/);
  assert.equal(buildUpTag({}), '');
});

test('layout choices persist across reloads and chain refreshes avoid full renders', async () => {
  const saved = new Map([['terminal-layout-v1', JSON.stringify({ chartColumns: [40, 35, 25], split: [55, 23, 22], scalperMode: false,
    timeframes: { spot: '15m', future: 'bogus' }, pinned: ['x|y|z', 7], gexOverlay: true })]]);
  globalThis.localStorage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value) };
  const expiry = EXPIRIES[0], rows = demoMarket.optionChain(expiry);
  const chain = { expiry, atm: ATM, spot: 25000, observedAt: 1000000, rows, gex: demoMarket.gexSnapshot(expiry),
    analytics: { atmIv: 12, nearCeOiChange: 0, nearPeOiChange: 0, skew: 0, pcr: 1, coverage: 'test' } };
  const feed = { mode: 'live', market: 'open', expiry, expiries: [expiry, 'LATER'], chain, chains: { [expiry]: chain }, quotes: {}, trends: {} };
  let renders = 0, html = '';
  const root = { get innerHTML() { return html; }, set innerHTML(value) { renders++; html = value; }, addEventListener() {} };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1920, addEventListener() {} };
  globalThis.location = { hash: '#/', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => String(url) === '/api/state' ? { ok: true, json: async () => feed } : { ok: false, status: 503, text: async () => '' };
  let socket;
  globalThis.WebSocket = class { constructor() { socket = this; this.readyState = 1; } };
  try {
    await import('../dist/app.js?layout-test');
    await new Promise(resolve => setImmediate(resolve));
    assert.match(html, /grid-template-columns:minmax\(0,40fr\) 6px minmax\(0,35fr\) 6px minmax\(0,25fr\)/);
    assert.match(html, /data-chart-id="spot"[^>]*data-timeframe="15m"/);
    assert.match(html, /data-chart-id="future"[^>]*data-timeframe="5m"/);
    assert.match(html, /gex-overlay-toggle active/);
    assert.match(html, /grid-template-columns:52fr 6px 24fr 6px 24fr/, 'the old saved default moves to the new one');
    const before = renders;
    socket.onmessage({ data: JSON.stringify({ type: 'chain', expiry: 'LATER', chain: { ...chain, expiry: 'LATER' }, selected: false, trend: [] }) });
    socket.onmessage({ data: JSON.stringify({ type: 'chain', expiry, chain: { ...chain, observedAt: 1000180 }, selected: true, trend: [] }) });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(renders, before, 'terminal panels refresh in place instead of re-rendering the page');
    await new Promise(resolve => setTimeout(resolve, 350));
    const stored = JSON.parse(saved.get('terminal-layout-v1'));
    assert.deepEqual(stored.chartColumns, [40, 35, 25]);
    assert.deepEqual(stored.pinned, []);
    assert.deepEqual(stored.split, [52, 24, 24]);
  } finally { delete globalThis.localStorage; }
});

test('volume bars are off by default and draw only when enabled', async () => {
  const { drawVolume, chartVolumeEnabled, setChartVolumeEnabled } = await import('../dist/charts.js');
  assert.equal(chartVolumeEnabled(), false);
  const rects = [], ctx = new Proxy({ fillRect(x, y, w, h) { rects.push({ y, h, color: this.fillStyle }); } }, { get: (t, k) => t[k] ?? (() => {}) });
  const plot = { x: 8, y: 10, w: 300, h: 200 }, c = { up: 'UP', down: 'DOWN' };
  const visible = [{ open: 1, close: 2, volume: 100 }, { open: 2, close: 1, volume: 50 }, { open: 1, close: 1, volume: 0 }];
  assert.equal(drawVolume(ctx, plot, visible, 0, i => 20 + i * 10, 10, c), 2);
  assert.deepEqual(rects.map(r => [r.color, Math.round(r.h)]), [['UP', 36], ['DOWN', 18]]);
  assert.ok(rects.every(r => r.y + r.h === plot.y + plot.h));
  assert.equal(drawVolume(ctx, plot, [{ open: 1, close: 2 }], 0, () => 0, 10, c), 0);
  const saved = new Map(); globalThis.localStorage = { getItem: k => saved.get(k) ?? null, setItem: (k, v) => saved.set(k, v) };
  try { setChartVolumeEnabled(true); assert.equal(saved.get('terminal-chart-volume-v1'), 'true'); setChartVolumeEnabled(false); }
  finally { delete globalThis.localStorage; }
});

test('spot, futures and VIX history survives an ATM change from a chain refresh', () => {
  const expiry = 'atm-shift-test';
  const bar = { time: 1000020, open: 1, high: 2, low: 1, close: 2, volume: 0 };
  setLiveHistory('spot', expiry, 'CE', 22800, 'NSE:NIFTY50-INDEX', [bar]);
  assert.equal(candles('spot', expiry, 'CE', 22650, '1m').length, 1);
  assert.equal(candles('spot', expiry, 'CE', undefined, '1m').length, 1);
  setLiveHistory('option', expiry, 'CE', 22800, 'NSE:OPT', [bar]);
  assert.equal(candles('option', expiry, 'CE', 22650, '1m').length, 0);
});

test('spot, futures and VIX history is shared across expiries', () => {
  const bar = { time: 1000080, open: 1, high: 2, low: 1, close: 2, volume: 0 };
  setLiveHistory('vix', 'EXPIRY A', 'CE', 1, 'NSE:INDIAVIX-INDEX', [bar]);
  assert.equal(candles('vix', 'EXPIRY B', 'PE', 2, '1m').length, 1);
});
