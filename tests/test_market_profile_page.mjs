// Market Profile page: shared-axis split profiles, levels table, mode toggle, settings, zoom and paging.
import test from 'node:test';
import assert from 'node:assert/strict';
import { profileChart, profileLevelsTable, fitRowPx, PROFILE_ZOOMS, crosshairPrice, placeCrosshair } from '../dist/market-profile.js';
import { setLiveState } from '../dist/data.js';

const open = (d) => Date.parse(`2026-12-0${d}T09:15:00+05:30`) / 1000;
const session = (d, low, extra = {}) => ({
  day: 20788 + d, date: `2026-12-0${d}`, start: open(d), open: low + 5, close: low + 35, high: low + 49, low,
  poc: low + 20, vah: low + 30, val: low + 10, vpoc: low + 20, ibHigh: low + 40, ibLow: low, contract: 'NSE:NIFTY26DECFUT',
  rows: [40, 30, 20, 10, 0].map(offset => ({ price: low + offset, tpo: offset === 20 ? 'ABCDE' : offset === 0 ? 'A' : 'ABC', volume: offset === 20 ? 900 : 100 })),
  tails: [], poor: { high: false, low: false }, singles: [], vwap: [[open(d), low + 20], [open(d) + 300, low + 22]],
  minutes: 385, totalVolume: 1300, periods: 13, live: false, rollover: false,
  pocPath: [['A', low + 40]],                              // A coloured on the top row
  ...extra,
});
const data = {
  mode: 'spot', row: 10, days: 7, spot: 25135, hasEarlier: true, month: { label: 'Nov', high: 25500, low: 24000 },
  sessions: [session(1, 25000), session(2, 25050, { rollover: true, poor: { high: true, low: false }, tails: [{ side: 'low', from: 25050, to: 25060 }],
    singles: [{ from: 25070, to: 25080 }] }), session(3, 25080, { live: true })],
  levels: [{ price: 25149, label: 'Previous day high', kind: 'Previous day high', distance: 14 }, { price: 25120, label: 'Today POC', kind: 'POC', distance: -15 },
    { price: 25050, label: '2026-12-02 poor low', kind: 'Poor low', distance: -85 }],
};
const texts = svg => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map(match => match[1]);

test('one column per session on a shared price axis, letters, value area, POC and VWAP', () => {
  const svg = profileChart(data, { width: 1400, rowPx: 12 });
  assert.equal((svg.match(/class="mp-day"/g) || []).length, 3);
  assert.match(svg, /<svg class="mp-chart" width="1400" height="\d+"/);
  assert.ok(texts(svg).includes('ABCDE'));
  assert.equal((svg.match(/class="mp-va"/g) || []).length, 3);
  assert.equal((svg.match(/class="mp-poc-row"/g) || []).length, 3);
  assert.equal((svg.match(/class="mp-vwap"/g) || []).length, 3);
  assert.equal((svg.match(/class="mp-vol vpoc"/g) || []).length, 3);
  // The same price sits at the same height in every column: 25,090 is a row in days 2 and 3.
  const ys = [...svg.matchAll(/data-price="25090" y="([\d.]+)"/g)].map(m => m[1]);
  assert.ok(ys.length >= 2 && ys.every(y => y === ys[0]), JSON.stringify(ys));
  assert.ok(texts(svg).some(t => /12-03.*LIVE/.test(t)));
});

test('structure, reference lines and spot are marked', () => {
  const svg = profileChart(data, { width: 1400, rowPx: 12 });
  assert.match(svg, /class="mp-tail"/);
  assert.match(svg, /class="mp-single"/);
  assert.ok(texts(svg).includes('poor high'));
  assert.match(svg, /class="mp-ref pdh"/);           // previous day (12-02) high 25,099
  assert.match(svg, /class="mp-ref pdl"/);
  assert.doesNotMatch(svg, /class="mp-ref month/);   // November's range is far outside the drawn prices
  assert.match(svg, /class="mp-spot"/);
  assert.ok(texts(svg).includes('25,135'));
});

test('the rollover marker shows only in futures mode', () => {
  assert.doesNotMatch(profileChart(data, { width: 1400, rowPx: 12 }), /mp-roll/);
  assert.match(profileChart({ ...data, mode: 'futures' }, { width: 1400, rowPx: 12 }), /class="mp-roll"/);
});

test('small rows draw blocks instead of letters; narrow screens keep a readable column width', () => {
  const svg = profileChart(data, { width: 1400, rowPx: 6 });
  assert.ok(!texts(svg).includes('ABCDE'));
  assert.match(svg, /class="mp-block/);
  const narrow = profileChart(data, { width: 360, rowPx: 12 });
  assert.ok(Number(narrow.match(/width="(\d+)"/)[1]) >= 3 * 170);
});

test('Fit picks the largest zoom that shows every session in the given height', () => {
  const rows = (25140 - 24990) / 10;                  // 24,990-25,140 with one spare row below and two above
  const px = fitRowPx(data, 200);
  assert.ok(PROFILE_ZOOMS.includes(px));
  assert.ok(px * rows + 40 <= 200 || px === PROFILE_ZOOMS[0]);
  assert.ok(fitRowPx(data, 2000) > px);
});

test('levels table is sorted by price with the spot row placed between', () => {
  const html = profileLevelsTable(data.levels, { spot: 25135 });
  const order = [...html.matchAll(/<tr[^>]*><td>([^<]+)<\/td>/g)].map(m => m[1]);
  assert.deepEqual(order, ['25,149', '25,135', '25,120', '25,050']);
  assert.match(html, /class="positive">\+14/);
  assert.match(html, /class="negative">−85/);
});

test('the page loads, switches mode, changes settings and pages back', async () => {
  const chain = { expiry: 'E1', observedAt: open(3), spot: 25135, atm: 25150, rows: [], gex: { levels: [], profile: [] }, analytics: {} };
  const feed = { mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1'], quotes: {}, futureSymbol: 'F', trends: {} };
  setLiveState(feed);
  const root = { innerHTML: '', listeners: new Map(), addEventListener(event, handler) { this.listeners.set(event, [...(this.listeners.get(event) || []), handler]); } };
  const stored = new Map(), requests = [];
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
      return { ok: true, json: async () => ({ ...data, mode: query.get('mode'), row: Number(query.get('row')), days: Number(query.get('days')) }) };
    }
    return { ok: false, status: 503, text: async () => '' };
  };
  globalThis.WebSocket = class { constructor() { this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  await import('../dist/app.js?market-profile-test');
  const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)); };
  await settle();
  const click = (action, dataset = {}) => root.listeners.get('click')[0]({ target: { closest: selector => selector === '[data-action]' ? { dataset: { action, ...dataset } } : null } });
  const change = (action, value) => root.listeners.get('change')[0]({ target: { dataset: { action }, value, matches: () => false } });
  assert.match(root.innerHTML, /href="#\/market-profile"/);
  assert.ok(requests.includes('/api/profile?mode=spot&row=10&days=7'), requests.join(' '));
  assert.match(root.innerHTML, /<svg class="mp-chart"/);
  assert.match(root.innerHTML, /data-action="expand-chart" data-id="market-profile"/);
  click('profile-mode', { value: 'futures' }); await settle();
  assert.ok(requests.includes('/api/profile?mode=futures&row=10&days=7'));
  assert.match(stored.get('terminal.profile'), /"mode":"futures"/);
  // Row size and sessions live in Chart settings.
  click('settings'); await settle();
  assert.match(root.innerHTML, /data-action="profile-row"/);
  change('profile-row', '20'); await settle();
  change('profile-days', '10'); await settle();
  assert.ok(requests.includes('/api/profile?mode=futures&row=20&days=10'), requests.join(' '));
  click('profile-earlier'); await settle();
  assert.ok(requests.some(url => url === '/api/profile?mode=futures&row=20&days=10&before=2026-12-01'), requests.join(' '));
  // Developing POC: on by default, switched off in Chart settings and remembered.
  assert.match(root.innerHTML, /<tspan class="mp-dpoc">A<\/tspan>/);
  assert.match(root.innerHTML, /data-action="profile-poc-path" checked/);
  root.listeners.get('change')[0]({ target: { dataset: { action: 'profile-poc-path' }, checked: false, matches: () => false } }); await settle();
  assert.doesNotMatch(root.innerHTML, /mp-dpoc/);
  assert.match(stored.get('terminal.profile'), /"pocPath":false/);
  const zoom = root.innerHTML.match(/class="mp-zoom-value">(\d+)/)?.[1];
  click('profile-zoom', { value: '1' });
  assert.ok(Number(root.innerHTML.match(/class="mp-zoom-value">(\d+)/)[1]) > Number(zoom));
});

test('a composite spans its sessions\' columns; split parts get their own labelled columns', () => {
  const [d1, d2, d3] = data.sessions;
  const composite = { ...d1, kind: 'composite', span: 2, dates: [d1.date, d2.date], date: d1.date, dateEnd: d2.date, starts: [d1.start, d2.start],
    rows: [{ price: 25040, tpo: 'ABCDEABCDE', volume: 500 }, { price: 25030, tpo: 'ABAB', volume: 100 }], ibHigh: null, ibLow: null,
    vwap: [[d1.start, 25020], [d2.start, 25030]] };
  const svg = profileChart({ ...data, entries: [composite, { ...d3, kind: 'part', part: 'A–F', span: 1, live: false }, { ...d3, kind: 'part', part: 'G–M', span: 1, live: true }] },
    { width: 1400, rowPx: 12 });
  const groups = [...svg.matchAll(/<g class="mp-day" data-index="(\d)" data-key="([^"]+)" data-kind="(\w+)"[^>]*data-x0="([\d.]+)" data-w="([\d.]+)"/g)]
    .map(([, index, key, kind, x0, w]) => ({ index: +index, key, kind, x0: +x0, w: +w }));
  assert.deepEqual(groups.map(g => [g.kind, g.key]), [['composite', '2026-12-01,2026-12-02'], ['part', '2026-12-03'], ['part', '2026-12-03']]);
  assert.ok(Math.abs(groups[0].w - 2 * groups[1].w) < .2);                        // two sessions wide
  assert.ok(Math.abs(groups[1].x0 - groups[0].w) < .2);
  assert.ok(texts(svg).includes('12-01 → 12-02 · 2 days'));
  assert.ok(texts(svg).includes('12-03 A–F'));
  assert.ok(texts(svg).includes('12-03 G–M LIVE'));
  assert.ok(texts(svg).includes('TPOs: 14'));                                      // 10 + 4 letters in the composite
  assert.match(svg, /<title>VWAP anchored at the first merged session<\/title>/);
});

test('every profile shows its TPO count', () => {
  const svg = profileChart(data, { width: 1400, rowPx: 12 });
  assert.equal(texts(svg).filter(t => t === 'TPOs: 15').length, 3);               // 3 + 3 + 5 + 3 + 1 per fixture session
});

test('split view places each letter in its half-hour column', () => {
  const day = { ...data.sessions[2], pocPath: [], rows: [{ price: 25120, tpo: 'AE', volume: 10 }, { price: 25110, tpo: 'ABCDE', volume: 10 }] };
  const packed = profileChart({ ...data, sessions: [data.sessions[0], day] }, { width: 1400, rowPx: 12 });
  const spread = profileChart({ ...data, sessions: [data.sessions[0], day] }, { width: 1400, rowPx: 12, splitView: new Set([day.date]) });
  assert.ok(texts(packed).includes('AE'));
  assert.ok(texts(spread).includes('A   E'));
  assert.match(spread, /data-key="2026-12-03"[^>]*data-spread="1"/);
  assert.match(spread, /data-key="2026-12-01"[^>]*data-spread="0"/);
  // Blocks keep the columns too: one block per letter.
  const blocks = profileChart({ ...data, sessions: [data.sessions[0], day] }, { width: 1400, rowPx: 6, splitView: new Set([day.date]) });
  assert.equal((blocks.match(/class="mp-block[^"]*" x="[\d.]+" data-price="25120"/g) || []).length, 2);
});

test('developing POC: each step\'s letter is coloured on its row; no line is drawn', () => {
  // POC 25,030 after A and B, then 25,020 from C on (fixture rows: 25,030 'ABC', 25,020 'ABCDE').
  const moving = { ...data.sessions[0], pocPath: [['A', 25030], ['B', 25030], ['C', 25020], ['D', 25020], ['E', 25020]] };
  const svg = profileChart({ ...data, sessions: [moving] }, { width: 1400, rowPx: 12 });
  const row = price => svg.match(new RegExp(`<text class="mp-tpo[^"]*" [^>]*data-price="${price}"[^>]*>(.*?)</text>`))[1];
  assert.equal(row(25030), '<tspan class="mp-dpoc">A</tspan><tspan class="mp-dpoc">B</tspan>C');
  assert.equal(row(25020), 'AB<tspan class="mp-dpoc">C</tspan><tspan class="mp-dpoc">D</tspan><tspan class="mp-dpoc">E</tspan>');
  assert.equal(row(25040), 'ABC');
  assert.doesNotMatch(svg, /<polyline class="mp-dpoc/);
  // Off: plain letters. Composites have no developing POC.
  const off = profileChart({ ...data, sessions: [moving] }, { width: 1400, rowPx: 12, pocPath: false });
  assert.doesNotMatch(off, /mp-dpoc/);
  const composite = profileChart({ ...data, sessions: [moving], entries: [{ ...moving, kind: 'composite', span: 1, dates: [moving.date], dateEnd: moving.date, starts: [moving.start] }] }, { width: 1400, rowPx: 12 });
  assert.doesNotMatch(composite, /mp-dpoc/);
});

test('the crosshair reads prices on the axis scale and moves its layer by transforms only', () => {
  const svg = profileChart(data, { width: 1400, rowPx: 12 });
  // A separate layer after the SVG (inside one wrapper), not part of the SVG: moving it never repaints the profile.
  assert.match(svg, /<div class="mp-chart-wrap"><svg class="mp-chart"[\s\S]*<\/svg><div class="mp-cross" aria-hidden="true">/);
  assert.doesNotMatch(svg.match(/<svg class="mp-chart"[\s\S]*<\/svg>/)[0], /mp-cross/);
  const attrs = Object.fromEntries([...svg.match(/<svg class="mp-chart"[^>]*>/)[0].matchAll(/data-([a-z-]+)="([^"]*)"/g)].map(m => [m[1], Number(m[2])]));
  const geometry = { top: attrs.top, row: attrs.row, rowPx: attrs['row-px'], header: attrs.header };
  // Every axis label sits 3.5 px below its price line: the crosshair on that line reads the label's price.
  const labels = [...svg.matchAll(/<text class="mp-axis" x="[\d.]+" y="([\d.]+)">([\d,]+)<\/text>/g)];
  assert.ok(labels.length > 3);
  for (const [, y, label] of labels) assert.equal(crosshairPrice(geometry, Number(y) - 3.5), Number(label.replace(/,/g, '')));
  assert.equal(crosshairPrice(geometry, geometry.header + geometry.rowPx / 2), geometry.top - 5);   // half a 10-point row
  // placeCrosshair on small stand-ins for the SVG and its layer.
  const node = () => ({ style: {}, textContent: '' });
  const parts = { '.mp-cross-h': node(), '.mp-cross-v': node(), '.mp-cross-tag': node() };
  const classes = new Set();
  const cross = { classList: { add: c => classes.add(c), remove: c => classes.delete(c) }, querySelector: sel => parts[sel] };
  const el = { dataset: { top: String(attrs.top), row: '10', rowPx: '12', header: String(attrs.header), axisX: '1336' },
    getAttribute: () => '500', parentNode: { querySelector: sel => sel === '.mp-cross' ? cross : null } };
  const y = geometry.header + 24;                                    // two rows down
  assert.equal(placeCrosshair(el, { x: 200, y }), attrs.top - 20);
  assert.ok(classes.has('on'));
  assert.equal(parts['.mp-cross-h'].style.transform, `translateY(${y.toFixed(1)}px)`);
  assert.equal(parts['.mp-cross-v'].style.transform, 'translateX(200.0px)');
  assert.equal(parts['.mp-cross-v'].style.visibility, 'visible');
  assert.equal(parts['.mp-cross-tag'].style.transform, `translateY(${(y - 8).toFixed(1)}px)`);
  assert.equal(parts['.mp-cross-tag'].textContent, new Intl.NumberFormat('en-IN').format(attrs.top - 20));
  placeCrosshair(el, { x: 1350, y });                               // over the price axis: no vertical line
  assert.equal(parts['.mp-cross-v'].style.visibility, 'hidden');
  assert.equal(placeCrosshair(el, null), null);
  assert.ok(!classes.has('on'));
});
