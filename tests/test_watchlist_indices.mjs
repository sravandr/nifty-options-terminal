// Watchlist: major NIFTY indices from the collector's batched quotes, after the existing rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLiveState } from '../dist/data.js';

test('Watchlist lists the major NIFTY indices after NIFTY 50, futures and VIX', async () => {
  const at = Date.parse('2026-12-01T11:00:00+05:30') / 1000;
  const chain = { expiry: 'E1', observedAt: at, spot: 25040, atm: 25050, rows: [], gex: { levels: [], profile: [] }, analytics: {} };
  const indices = { observedAt: at + 25, missing: ['NSE:NIFTYIT-INDEX'], rows: [
    { symbol: 'NSE:NIFTYBANK-INDEX', name: 'NIFTY Bank', ltp: 55550.25, change: 550.25, changePercent: 1.0005 },
    { symbol: 'NSE:FINNIFTY-INDEX', name: 'NIFTY Financial Services', ltp: 26010.5, change: -120.4, changePercent: -0.4607 },
    { symbol: 'NSE:NIFTYIT-INDEX', name: 'NIFTY IT', ltp: null, change: null, changePercent: null },
  ] };
  const feed = { mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], futureSymbol: 'F', trends: {}, indices,
    quotes: { 'NSE:NIFTY50-INDEX': { ltp: 25040, changePercent: .2 }, F: { ltp: 25070, changePercent: .25 }, 'NSE:INDIAVIX-INDEX': { ltp: 12.5, changePercent: -1 } } };
  setLiveState(feed);
  const root = { innerHTML: '', addEventListener() {} };
  let socket;
  globalThis.localStorage = { getItem: () => null, setItem() {} };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1600, innerHeight: 900, addEventListener() {} };
  globalThis.location = { hash: '#/watchlist', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => String(url) === '/api/state' ? { ok: true, json: async () => feed } : { ok: false, status: 503, text: async () => '' };
  globalThis.WebSocket = class { constructor() { socket = this; this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  await import('../dist/app.js?watchlist-indices-test');
  for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve));
  const card = root.innerHTML.slice(root.innerHTML.indexOf('Related markets'));
  const names = [...card.slice(0, card.indexOf('</section>')).matchAll(/<div class="watch-row"><strong>([^<]+)/g)].map(match => match[1]);
  assert.deepEqual(names, ['NIFTY 50', 'NIFTY Futures', 'India VIX', 'NIFTY Bank', 'NIFTY Financial Services', 'NIFTY IT']);
  assert.match(card, /NIFTY Bank<small>[^<]*<\/small><\/strong><span>55,550.25<\/span><b class="positive">\+1\.00%<\/b>/);
  assert.match(card, /NIFTY Financial Services<small>[^<]*<\/small><\/strong><span>26,010.50<\/span><b class="negative">−0\.46%<\/b>/);
  assert.match(card, /NIFTY IT<small>[^<]*<\/small><\/strong><span>—<\/span><b class="">—<\/b>/);
  assert.match(card, /FYERS quotes · 11:00/);
  // A labelled separator sits between India VIX and the first index row.
  assert.match(card, /India VIX<\/strong>.*?<\/div><div class="watch-group" role="separator">NIFTY indices<\/div><div class="watch-row"><strong>NIFTY Bank/s);
  assert.doesNotMatch(card, /BANKNIFTY/);                    // the demo row is not shown with live data
  // A fresh index snapshot from the collector redraws the page.
  const next = { ...indices, observedAt: at + 55, rows: indices.rows.map(row => row.ltp ? { ...row, ltp: row.ltp + 10 } : row) };
  socket.onmessage({ data: JSON.stringify({ type: 'indices', indices: next }) });
  assert.match(root.innerHTML, /<span>55,560.25<\/span>/);
});
