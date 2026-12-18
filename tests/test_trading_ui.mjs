// Trading UI: the ticket's preview and request, live P&L, the top strip, the Trades page, and the
// entry points (Option Chain, Watchlist, CE/PE charts, Strategies) in Paper mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLiveState } from '../dist/data.js';
import { livePanel, livePositions, dayPnl, dayGross, orderCharges, autoLimit, ticketProblem, renderTicketBook, tradeStrip, modeSwitch, tradeButtons, newTicket, ticketPreview, ticketRequest, ticketPrice, renderTicket, renderTradesPage } from '../dist/trading.js';
import { renderSetupCard } from '../dist/strategies.js';

const CE = 'NSE:NIFTY26D2225000CE', FUT = 'NSE:NIFTY26DECFUT';
const spec = { symbol: CE, lot: 65, tick: 0.05, maxQty: 1690, lower: 0.05, upper: 900, label: 'NIFTY 22 Dec 26 25000 CE' };
const paper = (extra = {}) => ({ mode: 'paper', configured: null, settings: { capital: 500000, maxDailyLoss: 10000, maxLotsPerOrder: 10, maxOpenPositions: 5, slippageTicks: 0, confirm: true },
  kill: false, lossLocked: false, rateLimit: 4, funds: { capital: 500000, realized: 0, used: 6500, available: 493500 }, openOrders: 0, openPositions: 1,
  orders: [], trades: [], charges: 0, positions: [{ symbol: CE, productType: 'INTRADAY', netQty: 65, avgPrice: 100, realizedToday: -130, label: spec.label, lot: 65 }], ...extra });
const RATES = { brokerage: 20, sebi: 0.000001, gst: 0.18,
  option: { stt: 0.0015, exchange: 0.0003553, stamp: 0.00003 }, future: { stt: 0.0005, exchange: 0.0000183, stamp: 0.00002, brokerageRate: 0.0003 } };

test('live positions and day P&L use the latest quotes', () => {
  const quotes = { [CE]: { ltp: 110 } };
  const [p] = livePositions(paper(), quotes);
  assert.equal(p.unrealized, 650);
  assert.equal(p.pnl, 520);
  assert.equal(dayPnl(paper(), quotes), 520);
  assert.equal(dayPnl(paper(), {}), -130);              // no price yet: only the realised part
  // Net of today's charges on the contract; gross before them.
  const charged = paper({ positions: [{ ...paper().positions[0], chargesToday: 25.5 }] });
  assert.equal(dayPnl(charged, quotes), 494.5);
  assert.equal(dayGross(charged, quotes), 520);
});

test('order charges match the collector\'s formula', () => {
  // ₹13,000 option buy: brokerage a flat ₹20, exchange 4.6189 (with IPFT), SEBI 0.013, stamp 0.39, GST 18% of the first three.
  assert.ok(Math.abs(orderCharges({ symbol: CE, side: 'BUY', qty: 130, price: 100 }, RATES) - 29.4556) < .001);
  assert.ok(Math.abs(orderCharges({ symbol: CE, side: 'SELL', qty: 260, price: 110 }, RATES) - 78.5244) < .001);
  assert.ok(Math.abs(orderCharges({ symbol: 'NSE:NIFTY26DECFUT', side: 'BUY', qty: 1, price: 26000 }, RATES) - 10.3161) < .001);
  assert.ok(Number.isNaN(orderCharges({ symbol: CE, side: 'BUY', qty: 65, price: 100 }, null)));
});

test('a trigger (stop-limit) ticket: auto limit, FYERS trigger rule, request', () => {
  const quote = { bid: 99.9, ltp: 100, ask: 100.1 };
  const ticket = { ...newTicket({ symbol: CE, label: 'x', side: 'BUY' }), spec, orderType: 'SL', trigger: '105' };
  assert.equal(autoLimit(ticket), 105.15);                         // 0.15% above, to the nearest tick
  assert.equal(autoLimit({ ...ticket, trigger: '170' }), 170.25);
  assert.equal(autoLimit({ ...ticket, trigger: '20' }), 20.1);     // at least 2 ticks
  assert.equal(autoLimit({ ...ticket, side: 'SELL', trigger: '95' }), 94.85);
  const preview = ticketPreview(ticket, quote, 25000, RATES);
  assert.equal(preview.price, 105.15);
  assert.equal(preview.entry, 105);
  assert.ok(preview.charges > 0 && preview.breakeven > 105);
  assert.equal(ticketProblem(ticket, quote, preview), '');
  const request = ticketRequest(ticket, quote);
  assert.deepEqual({ type: request.type, stopPrice: request.stopPrice, limitPrice: request.limitPrice }, { type: 'SL', stopPrice: 105, limitPrice: 105.15 });
  const below = { ...ticket, trigger: '99' };
  assert.match(ticketProblem(below, quote, ticketPreview(below, quote)), /buy trigger must be above the last price/);
  const typed = { ...ticket, limitEdited: true, price: '104' };
  assert.match(ticketProblem(typed, quote, ticketPreview(typed, quote)), /limit at or above the trigger/);
  assert.match(ticketProblem({ ...ticket, trigger: '' }, quote, ticketPreview({ ...ticket, trigger: '' }, quote)), /Enter a trigger price/);
  const html = renderTicket(ticket, { trading: paper(), quote, spot: 25000 });
  assert.match(html, /data-action="ticket-type" data-value="SL" class="active"/);
  assert.match(html, /data-ticket-field="trigger" value="105"/);
  assert.match(html, /data-ticket-field="price" value="105.15"/);
  assert.match(html, /Place buy trigger order/);
});

test('the ticket lists open positions with Exit and open orders with Cancel', () => {
  const trading = paper({ orders: [{ id: 'PP-2', symbol: CE, label: spec.label, side: 1, type: 4, qty: 65, filledQty: 0, limitPrice: 106, stopPrice: 105, status: 6, statusName: 'trigger pending' }] });
  const book = renderTicketBook(trading, { [CE]: { ltp: 110 } }, CE);
  assert.match(book, /book-row current" data-position="NSE:NIFTY26D2225000CE\|INTRADAY"/);
  assert.match(book, /\+65<\/span> @ ₹100.00/);
  assert.match(book, /data-pnl title="Net \(\+₹520.00 − ₹0.00\): gross − today's charges">\+₹520.00/);
  assert.match(book, /data-action="trade-exit" data-symbol="NSE:NIFTY26D2225000CE" data-product="INTRADAY"/);
  assert.match(book, /OPEN ORDERS.*trg ₹105.00 lmt ₹106.00.*data-action="order-cancel" data-id="PP-2"/s);
  assert.match(renderTicketBook(paper({ positions: [] }), {}, CE), /No open positions/);
  const html = renderTicket({ ...newTicket({ symbol: CE, label: 'x' }), spec }, { trading, quote: {}, spot: 0, quotes: {} });
  assert.match(html, /<aside class="detail-drawer order-ticket paper buy" role="dialog" aria-modal="false"/);
  assert.doesNotMatch(html, /drawer-backdrop/);                  // the charts stay visible and usable
  assert.match(html, /class="ticket-book"/);
});

test('the top strip is hidden in Normal mode and summarises Paper mode', () => {
  assert.equal(tradeStrip({ mode: 'none' }, {}), '');
  const strip = tradeStrip(paper({ openOrders: 2 }), { [CE]: { ltp: 120 } });
  assert.match(strip, /class="trade-strip paper" data-trade-strip><a href="#\/trades"/);
  assert.doesNotMatch(strip, /data-action="trade-kill"/);         // the kill switch lives on the Trades page only
  assert.match(strip, /<b class="trade-mode">PAPER<\/b>/);
  assert.match(strip, /P&amp;L <b class="positive" data-strip-pnl>\+₹1,170<\/b>/);
  assert.match(strip, /data-strip-pnl>\+₹1,170<\/b> <small class="pnl-parts" data-pnl-parts="0"[^>]*>\(\+₹1,170 − ₹0\)<\/small>/);
  assert.match(strip, /1 open · 2 orders/);
  assert.match(tradeStrip(paper({ kill: true }), {}), /<b class="strip-kill"[^>]*>.* KILL<\/b>/);
  assert.doesNotMatch(tradeStrip(paper({ kill: true }), {}), /data-action/);
  assert.match(modeSwitch({ mode: 'none' }), /data-value="none" class="active".*data-value="paper" class="".*disabled[^>]*>Live/);
  assert.match(modeSwitch(paper()), /data-value="paper" class="active paper"/);
  assert.match(modeSwitch({ mode: 'none', configured: 'live' }), /LIVE \(server config\)/);
  assert.doesNotMatch(modeSwitch({ mode: 'none', configured: 'live' }), /data-action="trade-mode"/);
  assert.match(tradeStrip({ ...paper(), mode: 'live' }, {}), /trade-strip live.*LIVE/);
});

test('a new ticket starts as a trigger order on Margin', () => {
  const ticket = newTicket({ symbol: CE, label: 'x', side: 'BUY' });
  assert.equal(ticket.orderType, 'SL');
  assert.equal(ticket.product, 'MARGIN');
  const html = renderTicket({ ...ticket, spec }, { trading: paper(), quote: { bid: 99, ltp: 100, ask: 101 }, spot: 25000 });
  assert.match(html, /data-action="ticket-type" data-value="SL" class="active"/);
  assert.match(html, /data-action="ticket-product" data-value="MARGIN" class="active"/);
  assert.match(html, /data-ticket-field="trigger" value=""/);
});

test('the ticket sends whole lots at a tick-rounded limit with its exits', () => {
  const ticket = { ...newTicket({ symbol: CE, label: 'x', side: 'BUY' }), spec, orderType: 'LIMIT', product: 'INTRADAY', lots: '2', stopLoss: '90', target: '130' };
  const quote = { bid: 99.92, ltp: 100, ask: 100.13 };
  assert.equal(ticket.priceMode, 'ask');
  assert.equal(ticketPrice(ticket, quote), 100.15);
  const preview = ticketPreview(ticket, quote, 25000);
  assert.equal(preview.qty, 130);
  const near = (a, b) => assert.ok(Math.abs(a - b) < .01, `${a} ≈ ${b}`);
  near(preview.margin, 100.15 * 130);
  near(preview.risk, 10.15 * 130);
  near(preview.reward, 29.85 * 130);
  const request = ticketRequest(ticket, quote);
  assert.deepEqual({ ...request, clientId: 'id' }, { clientId: 'id', symbol: CE, side: 'BUY', type: 'LIMIT', qty: 130, limitPrice: 100.15,
    productType: 'INTRADAY', exits: { stopLoss: 90, target: 130 } });
  assert.ok(ticket.clientId.length >= 8);
  // A sell of an option uses the approximate 12% margin on the underlying.
  const sell = { ...ticket, side: 'SELL', priceMode: 'bid' };
  assert.equal(ticketPreview(sell, quote, 25000).margin, 25000 * 130 * .12);
  assert.ok(ticketPreview(sell, quote, 25000).approx);
});

test('the ticket drawer: paper and live variants, confirmation', () => {
  const ticket = { ...newTicket({ symbol: CE, label: spec.label, side: 'SELL' }), spec, orderType: 'LIMIT' };
  const html = renderTicket(ticket, { trading: paper(), quote: { bid: 99, ltp: 100, ask: 101 }, spot: 25000 });
  assert.match(html, /class="detail-drawer order-ticket paper sell"/);
  assert.match(html, /Lot 65 · tick ₹0.05 · max 26 lots per order · band ₹0.05–₹900.00/);
  assert.match(html, /data-ticket-field="price" value="99.00"/);
  assert.match(html, /Place sell order/);
  assert.match(html, /Paper: simulated from live ticks/);
  assert.match(renderTicket({ ...ticket, confirming: true }, { trading: paper(), quote: {}, spot: 0 }), /class="ticket-confirm".*Click again to send/s);
  const live = renderTicket(ticket, { trading: { ...paper(), mode: 'live' }, quote: {}, spot: 0 });
  assert.match(live, /order-ticket live/);
  assert.match(live, /Place LIVE sell order/);
  assert.match(renderTicket({ ...ticket, spec: null }, { trading: paper(), quote: {}, spot: 0 }), /data-action="ticket-send" disabled/);
});

test('the Trades page: Normal-mode switch, tabs, positions, orders, risk', () => {
  const normal = renderTradesPage({ trading: { mode: 'none' } });
  assert.match(normal, /Trading is off \(Normal mode\)/);
  assert.match(normal, /data-action="trade-mode" data-value="paper"/);
  assert.match(normal, /<button type="button" disabled title="Live mode is set only in the server's configuration/);
  const page = renderTradesPage({ trading: paper(), quotes: { [CE]: { ltp: 110 } } });
  assert.match(page, /Positions<\/button><button type="button" data-action="trades-tab" data-value="orders"/);
  assert.match(page, /data-position="NSE:NIFTY26D2225000CE\|INTRADAY"/);
  assert.match(page, /data-pnl><b>\+₹520.00<\/b>/);
  assert.match(page, /<th>CHARGES<\/th><th>NET P&amp;L<\/th>/);
  assert.match(page, /TODAY'S NET P&amp;L<\/span><b class="positive" data-summary-pnl>\+₹520.00<\/b><small class="pnl-parts" data-pnl-parts="2"[^>]*>\(\+₹520.00 − ₹0.00\)/);
  assert.match(page, /data-total-pnl>\+₹520.00<\/b> <small class="pnl-parts" data-pnl-parts="2"[^>]*>\(\+₹520.00 − ₹0.00\)/);
  assert.match(page, /class="kill-button compact " data-action="trade-kill" data-value="on" data-arm="1"/);
  assert.match(page, /data-action="trade-exit" data-symbol="NSE:NIFTY26D2225000CE" data-product="INTRADAY"/);
  const orders = renderTradesPage({ trading: paper({ openOrders: 1, orders: [
    { id: 'PP261216-00002', symbol: CE, label: spec.label, side: 1, type: 4, qty: 65, filledQty: 0, limitPrice: 92, stopPrice: 90, productType: 'INTRADAY', status: 6, statusName: 'trigger pending', role: 'stop', placedAt: 1797394000 },
    { id: 'PP261216-00001', symbol: CE, label: spec.label, side: -1, type: 1, qty: 65, filledQty: 0, limitPrice: 100.03, productType: 'INTRADAY', status: 5, statusName: 'rejected', message: 'Price must be in steps of ₹0.05', placedAt: 1797393900 }] }), tab: 'orders' });
  assert.match(orders, /SL-L <small>INTRADAY<\/small>.*₹92.00 <small>trg ₹90.00<\/small>.*trigger pending.*data-action="order-cancel" data-id="PP261216-00002"/s);
  assert.match(orders, /order-status rejected">rejected<\/span><small>Price must be in steps of ₹0.05/);
  // A pending entry shows its stop-loss and target, and Modify can change them; an exit order (role) cannot have its own.
  const entry = { id: 'PP-9', symbol: CE, label: spec.label, side: 1, type: 1, qty: 65, filledQty: 0, limitPrice: 95, productType: 'MARGIN', status: 6, statusName: 'pending', placedAt: 1797394000, exits: { stopLoss: 90, target: null } };
  const planned = renderTradesPage({ trading: paper({ openOrders: 1, orders: [entry] }), tab: 'orders' });
  assert.match(planned, /<small class="order-plan">SL ₹90.00<\/small>/);
  const editing = renderTradesPage({ trading: paper({ openOrders: 1, orders: [entry] }), tab: 'orders', edit: { id: 'PP-9', price: '95', qty: '65', stopLoss: '90', target: '' } });
  assert.match(editing, /data-order-edit="stopLoss" value="90"/);
  assert.match(editing, /data-order-edit="target" value=""/);
  const stopEdit = renderTradesPage({ trading: paper({ openOrders: 1, orders: [{ ...entry, role: 'stop', type: 4, stopPrice: 90, exits: undefined }] }), tab: 'orders', edit: { id: 'PP-9', price: '89', qty: '65', trigger: '90' } });
  assert.doesNotMatch(stopEdit, /data-order-edit="stopLoss"/);
  assert.match(renderTicketBook(paper({ positions: [], orders: [entry] }), {}, CE), /lmt ₹95.00 · SL ₹90.00/);
  const risk = renderTradesPage({ trading: paper({ kill: true }), tab: 'risk' });
  assert.match(risk, /kill-card on/);
  assert.match(risk, /data-action="trade-kill" data-value="off"/);
  assert.match(risk, /data-risk-field="maxDailyLoss" value="10000"/);
  const pnl = renderTradesPage({ trading: paper(), tab: 'pnl', history: { days: [{ date: '2026-12-15', realized: 1000, trades: 2, turnover: 1, charges: 60, net: 940 }, { date: '2026-12-16', realized: -400, trades: 2, turnover: 1, charges: 50, net: -450 }] } });
  assert.match(pnl, /2 trading days · 1 green · net <b class="positive">\+₹490.00<\/b> <small class="pnl-parts" title="Gross P&amp;L − charges">\(\+₹600.00 − ₹110.00\)<\/small>/);
  assert.match(pnl, /<th>GROSS<\/th><th>CHARGES<\/th><th>NET<\/th><th>CUMULATIVE NET<\/th>/);
  assert.match(pnl, /never enter live history or the trade journal/);
});

test('Strategies: "Trade this" only on a Ready setup', () => {
  const pick = { strike: 25000, tag: 'ATM', ltp: 100, score: 4, response: 4, why: '' };
  const tradeButton = setup => `<button data-trade="${setup.key}">Trade this</button>`;
  const card = state => renderSetupCard({ key: 'orb', name: 'ORB', side: 'CE', state, checks: [] }, { suggest: () => pick, tradeButton });
  assert.match(card('ready'), /data-trade="orb">Trade this/);
  assert.doesNotMatch(card('watch'), /Trade this/);
  assert.doesNotMatch(renderSetupCard({ key: 'orb', name: 'ORB', side: 'CE', state: 'ready', checks: [] }, { suggest: () => pick }), /Trade this/);
});

test('Paper mode adds the entry points; the ticket opens from a B button', async () => {
  const at = Date.parse('2026-12-16T11:00:00+05:30') / 1000;
  const leg = (side, strike) => ({ side, strike, expiry: '22 DEC 2026', symbol: `NSE:NIFTY26D22${strike}${side}`, ltp: 100, bid: 99.5, ask: 100.5, oi: 1000, oiChange: 50, volume: 500, iv: 14, delta: .5, theta: -5 });
  const rows = [24950, 25000, 25050].map(strike => ({ strike, ce: leg('CE', strike), pe: leg('PE', strike) }));
  const chain = { expiry: '22 DEC 2026', observedAt: at, spot: 25010, atm: 25000, rows, gex: { levels: [], profile: [] }, analytics: {} };
  const feed = { mode: 'live', market: 'open', chain, chains: { '22 DEC 2026': chain }, expiry: '22 DEC 2026', expiries: ['22 DEC 2026'], futureSymbol: FUT, trends: {},
    quotes: { 'NSE:NIFTY50-INDEX': { ltp: 25010 }, [FUT]: { ltp: 25060 }, [CE]: { ltp: 110, bid: 109.9, ask: 110.1 } }, trading: paper() };
  setLiveState(feed);
  const root = { innerHTML: '', listeners: {}, addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); } };
  const windowListeners = {};
  let socket;
  globalThis.localStorage = { getItem: key => key === 'terminal-layout-v1' ? JSON.stringify({ pinned: ['22 DEC 2026|PE|25000'] }) : null, setItem() {} };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1600, innerHeight: 900, addEventListener(type, fn) { (windowListeners[type] ||= []).push(fn); } };
  globalThis.location = { hash: '#/', protocol: 'http:', host: '127.0.0.1:4174' };
  const requests = [];
  globalThis.fetch = async url => {
    requests.push(String(url));
    if (String(url) === '/api/state') return { ok: true, json: async () => feed };
    if (String(url).startsWith('/api/trading/spec')) return { ok: true, json: async () => spec };
    return { ok: false, status: 503, text: async () => '', json: async () => ({}) };
  };
  globalThis.WebSocket = class { constructor() { socket = this; this.readyState = 1; } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  await import('../dist/app.js?trading-ui-test');
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
  const go = async hash => { location.hash = hash; windowListeners.hashchange.forEach(fn => fn()); await settle(); };
  await settle();
  // Terminal: the strip, the Trades nav item and the CE / PE "Trade" buttons.
  assert.match(root.innerHTML, /class="top-center">.*data-value="paper" class="active paper".*class="trade-strip paper"/s);
  assert.match(root.innerHTML, /href="#\/trades" class="nav-button /);
  assert.equal((root.innerHTML.match(/class="chart-trade" data-action="open-ticket"/g) || []).length, 2);
  // Option Chain: a B / S column on each side.
  await go('#/option-chain');
  assert.equal((root.innerHTML.match(/<td class="trade-cell">/g) || []).length, 6);
  assert.match(root.innerHTML, /data-action="open-ticket" data-side="BUY" data-symbol="NSE:NIFTY26D2225000CE" data-label="NIFTY 25,000 CE · 22 DEC 2026"/);
  // Watchlist: the futures row and pinned contracts.
  await go('#/watchlist');
  assert.match(root.innerHTML, /NIFTY Futures<\/strong>.*data-symbol="NSE:NIFTY26DECFUT" data-label="NIFTY Futures"/s);
  assert.match(root.innerHTML, /data-symbol="NSE:NIFTY26D2225000PE"/);
  // Clicking B opens the drawer and loads the contract's FYERS details.
  const click = target => root.listeners.click.forEach(fn => fn({ target: { closest: selector => selector === '[data-action]' ? target : null }, preventDefault() {} }));
  click({ dataset: { action: 'open-ticket', symbol: CE, side: 'BUY', label: 'NIFTY 25,000 CE · 22 DEC 2026' } });
  await settle();
  assert.ok(requests.some(url => url === `/api/trading/spec?symbol=${encodeURIComponent(CE)}`));
  assert.match(root.innerHTML, /order-ticket paper buy/);
  assert.match(root.innerHTML, /<h2>NIFTY 22 Dec 26 25000 CE<\/h2>/);
  assert.match(root.innerHTML, /data-ticket-quote="ask">110.10/);
  // Switching to Normal (a trading message from the collector) removes everything and closes the ticket.
  socket.onmessage({ data: JSON.stringify({ type: 'trading', trading: { mode: 'none', configured: null } }) });
  assert.doesNotMatch(root.innerHTML, /trade-strip|order-ticket|open-ticket|href="#\/trades"/);
  assert.match(root.innerHTML, /class="top-center">.*data-value="none" class="active"/s);
});

test('chart trade lines: a line with a label inside the range, an edge label with an arrow outside it', async () => {
  const { drawTradeLines } = await import('../dist/charts.js');
  const texts = [], strokes = [];
  const ctx = { save() {}, restore() {}, setLineDash() {}, beginPath() {}, moveTo(x, y) { strokes.push(y); }, lineTo() {}, stroke() {}, fillRect() {},
    measureText: text => ({ width: text.length * 6 }), fillText(text) { texts.push(text); } };
  const plot = { x: 8, y: 10, w: 300, h: 200 }, yOf = price => 10 + (120 - price) / 40 * 200;   // 80–120 visible
  const drawn = drawTradeLines(ctx, plot, yOf, [{ price: 100, label: 'LONG 65 @ 100.00 · +₹520 net', color: '#34bfa4', strong: true },
    { price: 130, label: 'TGT 65 @ 130.00', color: '#34bfa4', dash: [6, 4] }, { price: 70, label: 'SL 65 @ 70.00', color: '#e07883' }, { price: NaN, label: 'x' }]);
  assert.equal(drawn, 3);
  assert.deepEqual(texts, ['LONG 65 @ 100.00 · +₹520 net', '▲ TGT 65 @ 130.00', '▼ SL 65 @ 70.00']);
  assert.equal(strokes.length, 1);                                  // only the visible price gets a line
  // A closable position line gets a ✕ box after its label, reported as a hit area (one click exits).
  const hits = [];texts.length = 0;
  drawTradeLines({ ...ctx, strokeRect() {} }, plot, yOf, [{ price: 100, label: 'LONG', color: '#34bfa4', close: { symbol: CE, productType: 'MARGIN' } }], hits);
  assert.deepEqual(texts, ['LONG', '✕']);
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0].close, { symbol: CE, productType: 'MARGIN' });
  assert.equal(hits[0].x + hits[0].w, plot.x + plot.w - 4);         // right-aligned beside the axis
});

test('chart: a draggable line reports a grab area along the line and on its label; fills are drawn on their bars', async () => {
  const { drawTradeLines, drawTradeMarks, barIndexAt } = await import('../dist/charts.js');
  const ctx = { save() {}, restore() {}, setLineDash() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, fillRect() {}, closePath() {}, fill() {},
    measureText: text => ({ width: text.length * 6 }), fillText() {} };
  const plot = { x: 8, y: 10, w: 300, h: 200 }, yOf = price => 10 + (120 - price) / 40 * 200;
  const hits = [], drag = { id: 'PP1', role: 'stop', name: 'SL', tick: 0.05 };
  drawTradeLines(ctx, plot, yOf, [{ price: 90, label: 'SL 65 @ 90.00', color: '#e07883', drag }, { price: 70, label: 'off', color: '#e07883', drag },
    { mark: true, time: 100, price: 95, side: 1 }], hits);
  assert.equal(hits.length, 2);                                     // the line (±4 px) and its label; none for the off-range one
  assert.ok(hits.every(h => h.drag === drag && h.price === 90));
  assert.deepEqual([hits[0].x, hits[0].w, hits[0].y, hits[0].h], [8, 300, Math.round(yOf(90)) - 4, 8]);
  const points = [{ time: 0 }, { time: 60 }, { time: 120 }];
  assert.deepEqual([barIndexAt(points, -5), barIndexAt(points, 0), barIndexAt(points, 119), barIndexAt(points, 500)], [-1, 0, 1, 2]);
  const marks = [{ time: 61, price: 95, side: 1 }, { time: 130, price: 100, side: -1 }, { time: 125, price: 300, side: 1 }, { time: -10, price: 95, side: 1 }];
  assert.equal(drawTradeMarks({ ...ctx }, plot, yOf, i => 8 + i * 10, points, 0, 2, marks, 10), 2);   // off-range price and pre-chart time skipped
});

test('positions: stop-loss and target with Add / Edit and BE; the editor; and an unprotected warning in the book', () => {
  const quotes = { [CE]: { ltp: 110 } };
  const bare = renderTradesPage({ trading: paper(), quotes });
  assert.match(bare, /SL \/ TARGET/);
  assert.match(bare, /no SL<\/span><\/span><button[^>]*data-action="protect-edit"[^>]*>Add</);
  assert.match(bare, /data-action="protect-breakeven" data-key="NSE:NIFTY26D2225000CE\|INTRADAY" data-price="100" (?!disabled)/);
  const guarded = paper({ positions: [{ ...paper().positions[0], stopLoss: 95, target: 130, tick: 0.05 }] });
  const page = renderTradesPage({ trading: guarded, quotes });
  assert.match(page, /SL ₹95\.00 · TGT ₹130\.00<\/span><button[^>]*>Edit</);
  const losing = renderTradesPage({ trading: guarded, quotes: { [CE]: { ltp: 90 } } });
  assert.match(losing, /data-action="protect-breakeven"[^>]*disabled title="Only while the position is in profit"/);
  const editing = renderTradesPage({ trading: guarded, quotes, protect: { key: `${CE}|INTRADAY`, stopLoss: '96', target: '', error: 'Stop-loss must be below the last price ₹95' } });
  assert.match(editing, /data-protect-edit="stopLoss" value="96"/);
  assert.match(editing, /data-action="protect-save"/);
  assert.match(editing, /Stop-loss must be below the last price/);
  assert.match(renderTicketBook(paper(), quotes), /intraday · <span class="negative">no SL<\/span>/);
  assert.match(renderTicketBook(guarded, quotes), /intraday · SL ₹95\.00 · TGT ₹130\.00/);
});

test('a stop-loss that triggered but did not fill is flagged in the strip with an Exit now button', () => {
  const stuck = paper({ stuckStops: [{ id: 'PP261216-00004', symbol: CE, label: spec.label, side: -1, stopPrice: 95, limitPrice: 92.15, ltp: 90 }] });
  const strip = tradeStrip(stuck, {});
  assert.match(strip, /SL NOT FILLED/);
  assert.match(strip, /role="alert".*22 Dec 26 25000 CE triggered at ₹95\.00, limit ₹92\.15, last ₹90\.00/);
  assert.match(strip, /data-action="stuck-exit" data-id="PP261216-00004" title="Move this order's limit to the bid/);
  assert.doesNotMatch(tradeStrip(paper(), {}), /stuck|NOT FILLED/);
});

test('PnL history shows round-trip stats, the go-live check and breakdowns; the Risk tab chooses the fill model', () => {
  const stats = { trips: 4, wins: 2, losses: 2, winRate: 0.5, avgWin: 1200, avgLoss: -500, expectancy: 350, net: 1400, maxDrawdown: 800, profitFactor: 2.4,
    sessions: 3, bySetup: { ORB: { trips: 2, winRate: 1, expectancy: 900, net: 1800 }, manual: { trips: 2, winRate: 0, expectancy: -200, net: -400 } }, byHour: { '10:00': { trips: 4, winRate: 0.5, expectancy: 350, net: 1400 } } };
  const page = renderTradesPage({ trading: paper(), tab: 'pnl', history: { days: [{ date: '2026-12-16', realized: 1600, charges: 200, net: 1400, trades: 8, turnover: 50000 }], stats } });
  assert.match(page, /ROUND TRIPS<\/span><b class="">4<\/b><small>2 won · 2 lost · 3 sessions/);
  assert.match(page, /WIN RATE<\/span><b class="">50%/);
  assert.match(page, /EXPECTANCY<\/span><b class="positive">\+₹350/);
  assert.match(page, /MAX DRAWDOWN<\/span><b class="negative">−₹800/);
  assert.match(page, /Go-live check:<\/b> 3 of 20 sessions · expectancy after charges \+₹350 ✓ — keep trading on paper/);
  assert.match(page, /BY SETUP.*<td>ORB<\/td><td>2<\/td><td>100%<\/td>/s);
  assert.match(page, /BY HOUR OPENED \(IST\).*<td>10:00<\/td>/s);
  const ready = renderTradesPage({ trading: paper(), tab: 'pnl', history: { days: [{ date: '2026-12-16', realized: 1, charges: 0, net: 1, trades: 2, turnover: 1 }], stats: { ...stats, sessions: 25 } } });
  assert.match(ready, /class="go-live ready".*paper results support moving to live/);
  const risk = renderTradesPage({ trading: paper(), tab: 'risk' });
  assert.match(risk, /<select data-risk-field="fillModel"[^>]*><option value="realistic" selected>Realistic<\/option><option value="touch" >Touch/);
});

test('chart: labels pinned to the same edge, or at close prices, are stacked instead of overlapping', async () => {
  const { drawTradeLines } = await import('../dist/charts.js');
  const boxes = [];
  const ctx = { save() {}, restore() {}, setLineDash() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, strokeRect() {}, fillText() {},
    measureText: text => ({ width: text.length * 6 }), fillRect(x, y, w, h) { if (h === 16 && w > 16) boxes.push(y); } };
  const plot = { x: 8, y: 10, w: 300, h: 200 }, yOf = price => 10 + (120 - price) / 40 * 200;
  drawTradeLines(ctx, plot, yOf, [{ price: 50, label: 'LONG', color: '#34bfa4' }, { price: 50, label: 'SL', color: '#e07883' },
    { price: 100, label: 'BUY 65', color: '#fff' }, { price: 100.5, label: 'TGT 65', color: '#fff' }]);
  assert.equal(boxes[0], plot.y + plot.h - 16);                    // the first keeps the edge
  assert.equal(boxes[1], plot.y + plot.h - 34);                    // the second sits just above it
  assert.ok(Math.abs(boxes[2] - boxes[3]) >= 17);
  assert.ok(boxes.every(y => y >= plot.y && y <= plot.y + plot.h - 16));
});

test('Live: before the login, the start-up check with Start live trading, then one status line', () => {
  const ipOk = { ok: true, note: 'Public IP 203.0.113.7 is the whitelisted IP' }, ipBad = { ok: false, note: 'Public IP 198.51.100.1 is not the whitelisted 203.0.113.7: FYERS will reject orders from here' };
  const waiting = renderTradesPage({ trading: { mode: 'none', configured: 'live', live: { login: false, ip: ipOk, message: '' } } });
  assert.match(waiting, /Live mode is configured on this server/);
  assert.match(waiting, /class="bad"><b>✗<\/b> Not logged in: use <b>Connect FYERS<\/b>/);
  assert.doesNotMatch(waiting, /Switch to <b>Paper<\/b>/);
  const issues = [{ kind: 'unprotected', text: 'NIFTY 22 Dec 26 25000 CE MARGIN (+130) has no working stop-loss' }];
  const locked = paper({ mode: 'live', live: { armed: false, ip: ipOk, socket: false, lastSync: 1797393600, issues, squareOff: '15:15' } });
  const page = renderTradesPage({ trading: locked });
  assert.match(page, /START-UP CHECK/);
  assert.match(page, /socket down, reading FYERS' order book every 3 seconds/);
  assert.match(page, /1 thing to review:.*<li class="unprotected">NIFTY 22 Dec 26 25000 CE MARGIN \(\+130\) has no working stop-loss<\/li>/s);
  assert.match(page, /<input type="checkbox" data-live-ack> I have read the points above/);
  assert.match(page, /data-action="live-arm" >Start live trading/);
  assert.match(tradeStrip(locked, {}), /LOCKED/);
  const wrongIp = renderTradesPage({ trading: paper({ mode: 'live', live: { ...locked.live, ip: ipBad, issues: [] } }) });
  assert.match(wrongIp, /data-action="live-arm" disabled>Start live trading/);
  assert.match(wrongIp, /FYERS and the terminal agree/);
  assert.match(tradeStrip(paper({ mode: 'live', live: { armed: true, ip: ipBad } }), {}), /IP ✗/);
  const armed = paper({ mode: 'live', live: { armed: true, ip: ipOk, socket: true, lastSync: 1797393600, issues: [], squareOff: '15:15' }, funds: { capital: 200000, used: 12000, available: 188000, approximate: false } });
  const on = renderTradesPage({ trading: armed });
  assert.match(on, /<div class="live-status "><b>LIVE<\/b><span>IP ✓<\/span><span>order updates connected<\/span>.*square-off 15:15/);
  assert.doesNotMatch(on, /Start live trading/);
  assert.match(on, /Used ₹12,000 of ₹2,00,000 \(FYERS\)/);
  assert.doesNotMatch(tradeStrip(armed, {}), /LOCKED|IP ✗/);
  const risk = renderTradesPage({ trading: armed, tab: 'risk' });
  assert.doesNotMatch(risk, /Paper capital|fillModel|slippageTicks/);
  assert.match(risk, /data-risk-field="maxDailyLoss"/);
  assert.equal(livePanel(paper()), '');
});
