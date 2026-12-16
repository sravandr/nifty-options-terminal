// Normal mode: no trading UI except the centred Normal / Paper / Live switch in the top bar. No order
// buttons, strip or Trades sidebar item; the sidebar keeps its 8 pages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLiveState } from '../dist/data.js';

test('Normal mode shows no trading UI on any page', async () => {
  const at = Date.parse('2026-12-16T11:00:00+05:30') / 1000;
  const leg = (side, strike) => ({ side, strike, expiry: '22 DEC 2026', symbol: `NSE:NIFTY26D22${strike}${side}`, ltp: 100, bid: 99.5, ask: 100.5, oi: 1000, oiChange: 50, volume: 500, iv: 14, delta: .5, theta: -5 });
  const rows = [24950, 25000, 25050].map(strike => ({ strike, ce: leg('CE', strike), pe: leg('PE', strike) }));
  const chain = { expiry: '22 DEC 2026', observedAt: at, spot: 25010, atm: 25000, rows, gex: { levels: [], profile: [] }, analytics: {} };
  const feed = { mode: 'live', market: 'open', chain, chains: { '22 DEC 2026': chain }, expiry: '22 DEC 2026', expiries: ['22 DEC 2026'], futureSymbol: 'F', trends: {},
    quotes: { 'NSE:NIFTY50-INDEX': { ltp: 25010 }, F: { ltp: 25060 } }, trading: { mode: 'none', configured: null } };
  setLiveState(feed);
  const root = { innerHTML: '', addEventListener() {} };
  const windowListeners = {};
  globalThis.localStorage = { getItem: key => key === 'terminal-layout-v1' ? JSON.stringify({ pinned: ['22 DEC 2026|CE|25000'] }) : null, setItem() {} };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1600, innerHeight: 900, addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn); } };
  globalThis.location = { hash: '#/', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => String(url) === '/api/state' ? { ok: true, json: async () => feed } : { ok: false, status: 503, text: async () => '', json: async () => ({}) };
  globalThis.WebSocket = class { constructor() { this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  await import('../dist/app.js?trading-normal-test');
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  for (const route of ['/', '/option-chain', '/gex', '/analytics', '/market-profile', '/strategies', '/news', '/watchlist']) {
    location.hash = `#${route}`; windowListeners.hashchange.forEach(fn => fn()); await settle();
    assert.doesNotMatch(root.innerHTML, /trade-strip|open-ticket|trade-cell|chart-trade|order-ticket|Trade this/, route);
    assert.equal((root.innerHTML.match(/class="nav-button/g) || []).length, 8, route);
    assert.doesNotMatch(root.innerHTML, /href="#\/trades"/, route);
    assert.match(root.innerHTML, /<div class="top-center"><div class="segmented trade-mode-toggle"[^>]*><button type="button" data-action="trade-mode" data-value="none" class="active"/, route);
    assert.doesNotMatch(root.innerHTML, /Page temporarily unavailable/, route);
  }
  location.hash = '#/trades'; windowListeners.hashchange.forEach(fn => fn()); await settle();
  assert.match(root.innerHTML, /Trading is off \(Normal mode\)/);
  assert.match(root.innerHTML, /data-action="trade-mode" data-value="paper"/);
});
