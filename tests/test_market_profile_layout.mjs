// Market Profile layout: the right-click menu's split, merge and letter-column actions, saved per date and sent to the server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { profileChart, profileHit, profileMenuItems, applyProfileAction, normalizeLayout, layoutParams, spreadKeys, profileMenuHtml, EMPTY_LAYOUT } from '../dist/market-profile.js';
import { setLiveState } from '../dist/data.js';

const open = d => Date.parse(`2026-12-0${d}T09:15:00+05:30`) / 1000;
const session = (d, low, extra = {}) => ({
  kind: 'day', span: 1, day: 20788 + d, date: `2026-12-0${d}`, start: open(d), open: low + 5, close: low + 35, high: low + 49, low,
  poc: low + 20, vah: low + 30, val: low + 10, vpoc: low + 20, ibHigh: low + 40, ibLow: low, contract: 'NSE:NIFTY26DECFUT',
  rows: [40, 30, 20, 10, 0].map(offset => ({ price: low + offset, tpo: offset === 20 ? 'ABCDE' : offset === 0 ? 'A' : 'ABC', volume: offset === 20 ? 900 : 100 })),
  tails: [], poor: { high: false, low: false }, singles: [], vwap: [[open(d), low + 20], [open(d) + 300, low + 22]],
  minutes: 385, totalVolume: 1300, periods: 13, live: false, rollover: false, ...extra,
});
const sessions = [session(1, 25000), session(2, 25050), session(3, 25080, { live: true })];
const data = { mode: 'spot', row: 10, days: 7, spot: 25135, hasEarlier: false, month: null, levels: [], sessions, entries: sessions, layoutNotes: [] };
const layout = (extra = {}) => normalizeLayout({ ...EMPTY_LAYOUT, ...extra });
const item = (items, action) => items.find(entry => entry.action === action);

// Geometry the app reads off the SVG's data attributes.
function geometryOf(svg) {
  const chart = svg.match(/<svg class="mp-chart"[^>]*>/)[0], attr = (tag, name) => Number(tag.match(new RegExp(`data-${name}="([^"]+)"`))[1]);
  const columns = [...svg.matchAll(/<g class="mp-day"[^>]*>/g)].map(([tag]) => ({ index: attr(tag, 'index'), x0: attr(tag, 'x0'), w: attr(tag, 'w'),
    letterX: attr(tag, 'letter-x'), charW: attr(tag, 'char-w'), spread: attr(tag, 'spread') === 1 }));
  return { columns, top: attr(chart, 'top'), row: attr(chart, 'row'), rowPx: attr(chart, 'row-px'), header: attr(chart, 'header') };
}

test('a point in the chart maps to its profile, price row and letter', () => {
  const geometry = geometryOf(profileChart(data, { width: 1400, rowPx: 12 }));
  const second = geometry.columns[1], rowY = price => geometry.header + (geometry.top - price - geometry.row) / geometry.row * geometry.rowPx + geometry.rowPx / 2;
  // 25,070 on 2 Dec trades ABCDE: the fourth letter is D.
  let hit = profileHit(sessions, geometry, second.letterX + 3.5 * second.charW, rowY(25070));
  assert.deepEqual([hit.index, hit.price, hit.tpo, hit.letter], [1, 25070, 'ABCDE', 'D']);
  // Past the end of the letters: the profile and row, no letter.
  hit = profileHit(sessions, geometry, second.letterX + 8 * second.charW, rowY(25070));
  assert.deepEqual([hit.index, hit.letter], [1, null]);
  // In the letter-column view a slot is a period: 'ABC' has nothing in E's column.
  const spread = geometryOf(profileChart(data, { width: 1400, rowPx: 12, splitView: new Set(['2026-12-02']) })).columns[1];
  assert.equal(profileHit(sessions, { ...geometry, columns: [geometry.columns[0], spread, geometry.columns[2]] }, spread.letterX + 4.5 * spread.charW, rowY(25080)).letter, null);
  assert.equal(profileHit(sessions, { ...geometry, columns: [geometry.columns[0], spread, geometry.columns[2]] }, spread.letterX + 4.5 * spread.charW, rowY(25070)).letter, 'E');
  assert.equal(profileHit(sessions, geometry, -5, rowY(25070)), null);
});

test('menu items: split this/all, split at the letter, merge either side, reset', () => {
  const items = profileMenuItems({ entries: sessions, index: 1, layout: layout(), mode: 'spot', letter: 'D' });
  assert.deepEqual(items.map(entry => entry.label), ['Split this profile', 'Split all profiles', 'Split at letter D', 'Merge profile left', 'Merge profile right', 'Reset layout']);
  assert.ok(item(items, 'reset-layout').disabled);
  assert.ok(!item(items, 'merge-left').disabled && !item(items, 'merge-right').disabled);
  // Edges have no neighbour; A cannot start a second part; no letter means nothing to split at.
  const first = profileMenuItems({ entries: sessions, index: 0, layout: layout(), mode: 'spot', letter: 'A' });
  assert.ok(item(first, 'merge-left').disabled);
  assert.ok(item(first, 'split-at').disabled);
  assert.match(item(first, 'split-at').title, /first letter/);
  assert.ok(item(profileMenuItems({ entries: sessions, index: 2, layout: layout(), mode: 'spot', letter: null }), 'merge-right').disabled);
  assert.ok(item(profileMenuItems({ entries: sessions, index: 2, layout: layout(), mode: 'spot', letter: null }), 'split-at').disabled);
});

test('futures mode will not merge across a contract rollover; spot mode will', () => {
  const rolled = [sessions[0], { ...sessions[1], contract: 'NSE:NIFTY27JANFUT', rollover: true }, sessions[2]];
  assert.ok(item(profileMenuItems({ entries: rolled, index: 1, layout: layout(), mode: 'futures', letter: null }), 'merge-left').disabled);
  assert.match(item(profileMenuItems({ entries: rolled, index: 1, layout: layout(), mode: 'futures', letter: null }), 'merge-left').title, /rollover/);
  assert.ok(!item(profileMenuItems({ entries: rolled, index: 1, layout: layout(), mode: 'spot', letter: null }), 'merge-left').disabled);
});

test('merging, unmerging, splitting at a letter and joining', () => {
  let next = applyProfileAction(layout(), 'merge-left', { entries: sessions, index: 1 });
  assert.deepEqual(next.merges, [['2026-12-01', '2026-12-02']]);
  // A composite merged again takes in the next session; its own group is replaced.
  const composite = { ...sessions[0], kind: 'composite', span: 2, dates: ['2026-12-01', '2026-12-02'], dateEnd: '2026-12-02' };
  const entries = [composite, sessions[2]];
  next = applyProfileAction(next, 'merge-right', { entries, index: 0 });
  assert.deepEqual(next.merges, [['2026-12-01', '2026-12-02', '2026-12-03']]);
  const merged = { ...composite, span: 3, dates: next.merges[0] };
  const menu = profileMenuItems({ entries: [merged], index: 0, layout: next, mode: 'spot', letter: 'B' });
  assert.ok(item(menu, 'spread-this').disabled);                   // no single session to lay out
  assert.ok(item(menu, 'split-at').disabled);
  assert.ok(item(menu, 'unmerge'));
  assert.deepEqual(applyProfileAction(next, 'unmerge', { entries: [merged], index: 0 }).merges, []);
  // Split at a letter, then join.
  next = applyProfileAction(layout(), 'split-at', { entries: sessions, index: 2, letter: 'G' });
  assert.deepEqual(next.splits, { '2026-12-03': 'G' });
  const parts = [sessions[0], sessions[1], { ...sessions[2], kind: 'part', part: 'A–F' }, { ...sessions[2], kind: 'part', part: 'G–M' }];
  const partMenu = profileMenuItems({ entries: parts, index: 3, layout: next, mode: 'spot', letter: 'H' });
  assert.ok(item(partMenu, 'join-split'));
  assert.ok(!item(partMenu, 'split-at'));
  assert.ok(item(partMenu, 'merge-left').disabled);               // the other part of the same session: use Join split
  assert.deepEqual(applyProfileAction(next, 'join-split', { entries: parts, index: 3 }).splits, {});
  // Merging a split session merges whole days and drops the split.
  next = applyProfileAction(next, 'merge-left', { entries: parts, index: 2 });
  assert.deepEqual([next.merges, next.splits], [[['2026-12-02', '2026-12-03']], {}]);
});

test('letter columns: one profile, all of them, and one back out of all', () => {
  let next = applyProfileAction(layout(), 'spread-this', { entries: sessions, index: 1 });
  assert.deepEqual([...spreadKeys(next, sessions)], ['2026-12-02']);
  next = applyProfileAction(next, 'spread-all', { entries: sessions, index: 0 });
  assert.deepEqual([...spreadKeys(next, sessions)].sort(), ['2026-12-01', '2026-12-02', '2026-12-03']);
  assert.equal(item(profileMenuItems({ entries: sessions, index: 0, layout: next, mode: 'spot', letter: null }), 'unspread-this').label, 'Unsplit this profile');
  next = applyProfileAction(next, 'unspread-this', { entries: sessions, index: 0 });
  assert.equal(next.spreadAll, false);
  assert.deepEqual([...spreadKeys(next, sessions)].sort(), ['2026-12-02', '2026-12-03']);
  assert.deepEqual(applyProfileAction(next, 'reset-layout', { entries: sessions, index: 0 }), { ...EMPTY_LAYOUT, merges: [], splits: {}, spread: [] });
});

test('saved layouts are validated and turned into query parameters', () => {
  const saved = normalizeLayout({ merges: [['2026-12-01', '2026-12-02'], ['bad'], ['2026-12-03']], splits: { '2026-12-03': 'G', '2026-12-04': 'A', x: 'B' }, spread: ['2026-12-01', 5], spreadAll: 'yes' });
  assert.deepEqual(saved, { merges: [['2026-12-01', '2026-12-02']], splits: { '2026-12-03': 'G' }, spread: ['2026-12-01'], spreadAll: false });
  assert.deepEqual(layoutParams(saved), { merge: '2026-12-01,2026-12-02', split: '2026-12-03:G' });
  assert.deepEqual(layoutParams(layout()), { merge: '', split: '' });
});

test('the menu heading shows the row\'s TPO count', () => {
  const html = profileMenuHtml({ x: 10, y: 20, hit: { entry: sessions[1], price: 25070, tpo: 'ABCDE', letter: 'D' }, items: profileMenuItems({ entries: sessions, index: 1, layout: layout(), mode: 'spot', letter: 'D' }) });
  assert.match(html, /25,070 · TPO: 5 · D/);
  assert.match(html, /data-value="split-at" data-letter="D"/);
  assert.match(html, /data-value="reset-layout" disabled/);
  // Only an unavailable item explains itself on hover.
  assert.doesNotMatch(html, /data-value="merge-left"[^>]*title=/);
  assert.match(profileMenuHtml({ x: 0, y: 0, hit: { entry: sessions[0], price: 25000, tpo: 'A', letter: 'A' }, items: profileMenuItems({ entries: sessions, index: 0, layout: layout(), mode: 'spot', letter: 'A' }) }), /data-value="merge-left" disabled title="No profile to the left"/);
});

test('the page: right-click opens the menu; merge and split go to the server and are remembered; letter columns redraw only', async () => {
  const chain = { expiry: 'E1', observedAt: open(3), spot: 25135, atm: 25150, rows: [], gex: { levels: [], profile: [] }, analytics: {} };
  const feed = { mode: 'live', market: 'closed', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes: {}, futureSymbol: 'F', trends: {} };
  setLiveState(feed);
  const root = { innerHTML: '', listeners: new Map(), addEventListener(event, handler) { this.listeners.set(event, [...(this.listeners.get(event) || []), handler]); } };
  const stored = new Map(), requests = [];
  // The chart SVG, read back from the page's HTML, answers the app's hit-test questions.
  const svgOf = () => {
    const html = root.innerHTML, tag = html.match(/<svg class="mp-chart"[^>]*>/)[0], value = name => tag.match(new RegExp(`${name}="([^"]+)"`))[1];
    const groups = [...html.matchAll(/<g class="mp-day" ([^>]*)>/g)].map(([, attrs]) => ({ dataset: Object.fromEntries([...attrs.matchAll(/data-([\w-]+)="([^"]*)"/g)].map(([, key, v]) => [key.replace(/-(\w)/g, (_, c) => c.toUpperCase()), v])) }));
    return { getBoundingClientRect: () => ({ left: 100, top: 200, width: Number(value('width')) }), getAttribute: name => value(name),
      querySelectorAll: () => groups, dataset: { top: value('data-top'), row: value('data-row'), rowPx: value('data-row-px'), header: value('data-header') } };
  };
  globalThis.localStorage = { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1600, innerHeight: 900, addEventListener() {} };
  globalThis.location = { hash: '#/market-profile', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => {
    const text = String(url); requests.push(text);
    if (text === '/api/state') return { ok: true, json: async () => feed };
    if (text.startsWith('/api/profile')) {
      const query = new URLSearchParams(text.split('?')[1]);
      const entries = query.get('merge') ? [{ ...sessions[0], kind: 'composite', span: 2, dates: ['2026-12-01', '2026-12-02'], dateEnd: '2026-12-02', starts: [open(1), open(2)] }, sessions[2]] : sessions;
      return { ok: true, json: async () => ({ ...data, entries }) };
    }
    return { ok: false, status: 503, text: async () => '' };
  };
  globalThis.WebSocket = class { constructor() { this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  await import('../dist/app.js?market-profile-layout-test');
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  const rightClick = (x, y) => { const svg = svgOf(); let prevented = false;
    root.listeners.get('contextmenu')[0]({ target: { closest: selector => selector === '.mp-chart' ? svg : null }, clientX: 100 + x, clientY: 200 + y, preventDefault: () => { prevented = true; } });
    return prevented; };
  const choose = (value, letter) => root.listeners.get('click')[0]({ target: { closest: selector => selector === '[data-action]' ? { dataset: { action: 'profile-menu', value, letter } } : null } });
  const geometry = geometryOf(root.innerHTML), second = geometry.columns[1];
  const rowY = price => geometry.header + (geometry.top - price - geometry.row) / geometry.row * geometry.rowPx + geometry.rowPx / 2;

  assert.ok(rightClick(second.letterX + 3.5 * second.charW, rowY(25070)));
  assert.match(root.innerHTML, /class="mp-menu"/);
  assert.match(root.innerHTML, /TPO: 5 · D/);
  // Letter columns: drawn here, nothing fetched.
  const before = requests.length;
  choose('spread-this'); await settle();
  assert.doesNotMatch(root.innerHTML, /class="mp-menu"/);
  assert.match(root.innerHTML, /data-key="2026-12-02"[^>]*data-spread="1"/);
  assert.equal(requests.length, before);
  // Merge left: the server builds the composite; the layout is saved.
  rightClick(second.letterX + 3.5 * second.charW, rowY(25070));
  choose('merge-left'); await settle();
  assert.ok(requests.includes('/api/profile?mode=spot&row=10&days=7&merge=2026-12-01%2C2026-12-02'), requests.join(' '));
  assert.match(root.innerHTML, /data-kind="composite"/);
  assert.match(stored.get('terminal.profile.layout'), /"merges":\[\["2026-12-01","2026-12-02"\]\]/);
  // Split the last session at the clicked letter.
  const g = geometryOf(root.innerHTML), last = g.columns[1];
  rightClick(last.letterX + 1.5 * last.charW, rowY(25100));     // 25,100 on 3 Dec trades ABCDE: B
  assert.match(root.innerHTML, /Split at letter B/);
  choose('split-at', 'B'); await settle();
  assert.ok(requests.some(url => url.endsWith('&merge=2026-12-01%2C2026-12-02&split=2026-12-03%3AB')), requests.join(' '));
  // Outside the profiles the browser's own menu is left alone.
  assert.equal(rightClick(-50, 10), false);
});
