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
  const header = side => page.root.innerHTML.match(new RegExp(`aria-label="25,050 ${side} chart">.*?</div></div>`, 's'))?.[0] || '';
  assert.match(header('CE'), /class="chart-build-up" data-side="CE">\s*<small class="build-up sb"[^>]*>SB<\/small>/);
  assert.match(header('PE'), /class="chart-build-up" data-side="PE">\s*<small class="build-up sc"[^>]*>SC<\/small>/);
  assert.match(header('CE'), /title="Short build-up: [^"]*premium −5\.50, OI \+4\.0L/);
  // The next 3-minute chain snapshot turns the CE into a long build-up and leaves the PE with no premium change.
  const next = makeChain({ 25050: [2, 1e5, null, -3e5] }, at(11, 3));
  page.sockets[0].onmessage({ data: JSON.stringify({ type: 'chain', expiry: 'E1', chain: next, selected: true, trend: [] }) });
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.match(spans.CE.innerHTML, />LB<\/small>/);
  assert.equal(spans.PE.innerHTML, '');
});
