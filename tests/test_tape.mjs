import test from 'node:test';
import assert from 'node:assert/strict';
import { amount, changePercent, volumeMultiple, renderTapeSection, drawTape, setTapeSettings, tapeSettings } from '../dist/tape.js';
import { setLiveState } from '../dist/data.js';

const cell = (close, change, volume, spike = 0) => [change < 0 ? close + 1 : close - 1, close + 1, close - 2, close, volume, close, change, 1000, 10, spike, 'LB'];

test('tape helpers: change %, volume multiple and K/L/Cr amounts', () => {
  assert.equal(changePercent(cell(110, 10, 5)), 10);
  assert.equal(changePercent(cell(110, null, 5)), null);
  const cells = [cell(1, 0, 10), cell(1, 0, 10), null, cell(1, 0, 10), cell(1, 0, 10), cell(1, 0, 10), cell(1, 0, 40)];
  assert.equal(volumeMultiple(cells, 6), 4);
  assert.equal(volumeMultiple(cells, 3), null);
  assert.deepEqual([amount(950), amount(15300), amount(-250000), amount(17300000)], ['950', '15.3K', '−2.5L', '1.73Cr']);
});

test('tape section renders controls, and draws ribbons with spike caps', () => {
  const chain = { expiry: 'T', atm: 100, rows: [], observedAt: 1 };
  setLiveState({ mode: 'live', market: 'closed', expiry: 'T', expiries: ['T'], chain, chains: { T: chain }, quotes: {} });
  try {
    setTapeSettings({ tf: '5', show: 'both', display: 'ribbon', density: 'compact' });
    const html = renderTapeSection('T');
    assert.match(html, /Options tape/);
    assert.match(html, /data-tape-key="display" data-tape-value="chgp"/);
    assert.match(html, /class="tape-canvas"/);
    assert.match(html, /data-tape-nav="prev"[^>]*disabled/);
    assert.match(html, /data-tape-nav="today"/);
    const fills = [];
    const ctx = new Proxy({ fillRect(x, y, w, h) { fills.push({ color: this.fillStyle, h }); }, measureText: t => ({ width: t.length * 6 }) },
      { get: (target, key) => target[key] ?? (() => {}) });
    const canvas = () => ({ style: {}, getContext: () => ctx });
    const grid = canvas(), labels = canvas();
    const panel = { querySelector: selector => selector === '.tape-canvas' ? grid : selector === '.tape-labels' ? labels : { clientWidth: 600 } };
    globalThis.window = { devicePixelRatio: 1 };
    globalThis.document = { documentElement: { dataset: { theme: 'dark' } } };
    const data = { expiry: 'T', atm: 100, minutes: 5, columns: 3, sessionStart: 1000, rows: [
      { strike: 100, ce: { cells: [cell(10, 1, 100), null, cell(9, -1, 400, 1)] }, pe: { cells: [cell(5, 0, 50), null, null] } }] };
    drawTape(panel, data);
    assert.ok(fills.some(f => f.color === '#e6b766'), 'spike cap drawn');
    assert.ok(fills.some(f => f.color === '#26b99a') && fills.some(f => f.color === '#e17178'));
    assert.equal(panel.__tapeGeometry.rows.length, 1);
    assert.equal(grid.style.width, '600px');
  } finally { setLiveState(null); delete globalThis.window; delete globalThis.document; }
});

test('tape settings reject unknown values', () => {
  setTapeSettings({ tf: '1', display: 'bubbles' });
  assert.equal(tapeSettings().tf, '5');
  assert.equal(tapeSettings().display, 'ribbon');
});

test('bubbles: area follows volume and spikes get an amber ring', () => {
  const chain = { expiry: 'T', atm: 100, rows: [], observedAt: 1 };
  setLiveState({ mode: 'live', market: 'closed', expiry: 'T', expiries: ['T'], chain, chains: { T: chain }, quotes: {} });
  const arcs = [], strokes = [];
  const ctx = new Proxy({ arc(x, y, r) { arcs.push(r); }, stroke() { strokes.push(this.strokeStyle); }, measureText: t => ({ width: t.length * 6 }) },
    { get: (target, key) => target[key] ?? (() => {}) });
  const canvas = () => ({ style: {}, getContext: () => ctx });
  const grid = canvas(), labels = canvas();
  const panel = { querySelector: s => s === '.tape-canvas' ? grid : s === '.tape-labels' ? labels : { clientWidth: 600 } };
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } } };
  try {
    setTapeSettings({ display: 'bubble', show: 'ce', density: 'compact' });
    drawTape(panel, { expiry: 'T', atm: 100, minutes: 5, columns: 2, sessionStart: 1000, rows: [
      { strike: 100, ce: { cells: [cell(10, 1, 100), cell(9, -1, 400, 1)] }, pe: { cells: [null, null] } }] });
    assert.ok(Math.abs(arcs[1] / arcs[0] - 2) < 1e-9, 'four times the volume, twice the radius');
    assert.deepEqual(strokes, ['#e6b766']);
    assert.match(renderTapeSection('T'), /bubble area = volume/);
  } finally { setTapeSettings({ display: 'ribbon', show: 'both' }); setLiveState(null); delete globalThis.window; delete globalThis.document; }
});

test('broad spikes: a column is flagged when at least 30% (and 3) of visible contracts spike', async () => {
  const { broadSpikes } = await import('../dist/tape.js');
  const spike = cell(10, 1, 100, 1), quiet = cell(10, 1, 100, 0);
  const rows = Array.from({ length: 5 }, (_, r) => ({ strike: r,
    ce: { cells: [r < 3 ? spike : quiet, r < 2 ? spike : quiet] }, pe: { cells: [quiet, r < 1 ? spike : null] } }));
  const data = { columns: 2, rows };
  assert.deepEqual([...broadSpikes(data).entries()], [[0, { count: 3, total: 10 }], [1, { count: 3, total: 6 }]]);
  assert.deepEqual([...broadSpikes(data, ['ce']).entries()], [[0, { count: 3, total: 5 }]]);
  assert.equal(broadSpikes(data, ['pe']).size, 0);
});

test('broad spikes use the server ATM ±10 counts, per visible side', async () => {
  const { broadSpikes } = await import('../dist/tape.js');
  // Visible rows alone would flag nothing; the wider counts decide.
  const data = { columns: 2, rows: [{ strike: 1, ce: { cells: [null, null] }, pe: { cells: [null, null] } }],
    broad: { strikes: 10, ce: { spikes: [12, 2], traded: [21, 21] }, pe: { spikes: [2, 1], traded: [20, 2] } } };
  assert.deepEqual([...broadSpikes(data).entries()], [[0, { count: 14, total: 41 }]]);
  assert.deepEqual([...broadSpikes(data, ['ce']).entries()], [[0, { count: 12, total: 21 }]]);
  assert.equal(broadSpikes(data, ['pe']).size, 0);
});

test('spot toggle sits between the timeframe and CE/PE groups and is on by default', () => {
  const chain = { expiry: 'T', atm: 100, rows: [], observedAt: 1 };
  setLiveState({ mode: 'live', market: 'closed', expiry: 'T', expiries: ['T'], chain, chains: { T: chain }, quotes: {} });
  try {
    assert.equal(tapeSettings().spot, 'on');
    const html = renderTapeSection('T');
    const tf = html.indexOf('data-tape-value="15"'), spot = html.indexOf('data-tape-key="spot"'), show = html.indexOf('data-tape-key="show"');
    assert.ok(tf < spot && spot < show);
    assert.match(html, /data-tape-key="spot" data-tape-value="off" class="active"/);
    setTapeSettings({ spot: 'off' });
    assert.match(renderTapeSection('T'), /data-tape-key="spot" data-tape-value="on" class=""/);
  } finally { setTapeSettings({ spot: 'on' }); setLiveState(null); }
});
