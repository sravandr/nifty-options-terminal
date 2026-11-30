// Analytics IV smile: strikes without an IV are left out, not drawn as 0%.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLiveState } from '../dist/data.js';

test('IV smile skips strikes with no IV and plots the rest by strike', async () => {
  const at = Date.parse('2026-11-30T11:00:00+05:30') / 1000;
  const ivs = { 24900: [0, 16], 24950: [14, 15], 25000: [13, 14], 25050: [12.5, 13.5], 25100: [13, 14], 25150: [0, 0] };
  const leg = (side, strike, iv) => ({ side, strike, expiry: 'E1', symbol: `S${strike}${side}`, ltp: 100, bid: 99, ask: 101,
    oi: 1e6, oiChange: 1e5, volume: 10, iv, delta: side === 'CE' ? .5 : -.5, theta: -9 });
  const rows = Object.entries(ivs).map(([strike, [ce, pe]]) => ({ strike: Number(strike), ce: leg('CE', Number(strike), ce), pe: leg('PE', Number(strike), pe) }));
  const chain = { expiry: 'E1', observedAt: at, spot: 25040, atm: 25050, rows, gex: { levels: [], profile: [] },
    analytics: { atmIv: 13, nearCeOiChange: 0, nearPeOiChange: 0, skew: 0, pcr: 1, coverage: 'test' } };
  const feed = { mode: 'live', market: 'closed', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes: {}, futureSymbol: 'F', trends: {} };
  setLiveState(feed);
  const root = { innerHTML: '', addEventListener() {} };
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1600, innerHeight: 900, addEventListener() {} };
  globalThis.location = { hash: '#/analytics', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => String(url) === '/api/state' ? { ok: true, json: async () => feed } : { ok: false, status: 503, text: async () => '' };
  globalThis.WebSocket = class { constructor() { this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  await import('../dist/app.js?iv-smile-test');
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  const card = root.innerHTML.slice(root.innerHTML.indexOf('vol-card'));
  const lines = [...card.slice(0, card.indexOf('</section>')).matchAll(/<polyline points="([^"]+)"[^>]*stroke="([^"]+)"/g)]
    .map(([, points, color]) => ({ color, points: points.trim().split(' ').map(pair => pair.split(',').map(Number)) }));
  const call = lines.find(line => line.color === '#34bfa4'), put = lines.find(line => line.color === '#e17884');
  assert.equal(call.points.length, 4);                 // 24950-25100: 24900 and 25150 have no CE IV
  assert.equal(put.points.length, 5);                  // 24900-25100: 25150 has no PE IV
  // Shared strike axis: the CE line starts one strike to the right of the PE line.
  assert.ok(call.points[0][0] > put.points[0][0]);
  assert.equal(call.points.at(-1)[0], put.points.at(-1)[0]);
  // The lowest IV (12.5%) is the lowest point; nothing is pulled down to a 0% floor below it.
  const bottom = Math.max(...[...call.points, ...put.points].map(([, y]) => y));
  assert.equal(call.points.find(([, y]) => y === bottom)?.[0], call.points[2][0]);
});
