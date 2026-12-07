// Market Profile refresh: every 10 s while the page is open on a live market; nothing on other pages;
// an immediate refresh on coming back once the data is 10 s old.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { setLiveState } from '../dist/data.js';

const open = d => Date.parse(`2026-12-0${d}T09:15:00+05:30`) / 1000;
const session = (d, low) => ({
  kind: 'day', span: 1, day: 20788 + d, date: `2026-12-0${d}`, start: open(d), open: low + 5, close: low + 35, high: low + 49, low,
  poc: low + 20, vah: low + 30, val: low + 10, vpoc: low + 20, ibHigh: low + 40, ibLow: low, contract: 'NSE:NIFTY26DECFUT',
  rows: [40, 30, 20, 10, 0].map(offset => ({ price: low + offset, tpo: 'ABC', volume: 100 })), pocPath: [],
  tails: [], poor: { high: false, low: false }, singles: [], vwap: [], minutes: 385, totalVolume: 1300, periods: 13, live: false, rollover: false,
});
const data = { mode: 'spot', row: 10, days: 7, spot: 25135, hasEarlier: true, month: null, levels: [], sessions: [session(1, 25000), session(2, 25050)], layoutNotes: [] };

test('the profile refreshes every 10 s on its page, not on other pages, and at once on return when 10 s old', async () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.parse('2026-12-07T10:00:00+05:30') });
  const chain = { expiry: 'E1', observedAt: open(2), spot: 25135, atm: 25150, rows: [], gex: { levels: [], profile: [] }, analytics: {} };
  const feed = { mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes: {}, futureSymbol: 'F', trends: {} };
  setLiveState(feed);
  const root = { innerHTML: '', listeners: new Map(), addEventListener(event, handler) { this.listeners.set(event, [...(this.listeners.get(event) || []), handler]); } };
  const windowListeners = new Map(), documentListeners = new Map(), stored = new Map();
  let profileRequests = 0;
  globalThis.localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root, hidden: false,
    querySelectorAll: () => [], querySelector: () => null, addEventListener(event, handler) { documentListeners.set(event, [...(documentListeners.get(event) || []), handler]); } };
  globalThis.window = { innerWidth: 1600, innerHeight: 900, addEventListener(event, handler) { windowListeners.set(event, [...(windowListeners.get(event) || []), handler]); } };
  globalThis.location = { hash: '#/market-profile', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => {
    const text = String(url);
    if (text === '/api/state') return { ok: true, json: async () => feed };
    if (text.startsWith('/api/profile')) { profileRequests++; return { ok: true, json: async () => data }; }
    return { ok: false, status: 503, text: async () => '' };
  };
  globalThis.WebSocket = class { constructor() { this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  try {
    await import('../dist/app.js?market-profile-refresh-test');
    const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
    const go = async hash => { location.hash = hash; for (const handler of windowListeners.get('hashchange') || []) handler(); await settle(); };
    const wait = async ms => { mock.timers.tick(ms); await settle(); };
    await settle();
    assert.equal(profileRequests, 1);
    await wait(9_000);
    assert.equal(profileRequests, 1);
    await wait(1_000);
    assert.equal(profileRequests, 2);                                              // 10 s on the page
    await wait(10_000);
    assert.equal(profileRequests, 3);
    // Elsewhere: nothing in the background.
    await go('#/analytics');
    await wait(60_000);
    assert.equal(profileRequests, 3);
    // Back after a minute: fetched at once.
    await go('#/market-profile');
    assert.equal(profileRequests, 4);
    // A quick look away and back (under 10 s) does not fetch again.
    await wait(3_000);
    await go('#/analytics');
    await go('#/market-profile');
    assert.equal(profileRequests, 4);
    // A hidden browser tab pauses; showing it again refreshes once the data is 10 s old.
    document.hidden = true;
    await wait(30_000);
    assert.equal(profileRequests, 4);
    document.hidden = false;
    for (const handler of documentListeners.get('visibilitychange') || []) handler();
    await settle();
    assert.equal(profileRequests, 5);
    // Paged back to older sessions: no refresh (they do not change).
    root.listeners.get('click')[0]({ target: { closest: selector => selector === '[data-action]' ? { dataset: { action: 'profile-earlier' } } : null } });
    await settle();
    const paged = profileRequests;
    await wait(30_000);
    assert.equal(profileRequests, paged);
  } finally {
    mock.timers.reset();
  }
});
