// Trading UI: the ticket's preview and request, live P&L, the top strip, the Trades page, and the
// entry points (Option Chain, Watchlist, CE/PE charts, Strategies) in Paper mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setLiveState } from '../dist/data.js';
import { livePositions, dayPnl, tradeStrip, modeSwitch, tradeButtons, newTicket, ticketPreview, ticketRequest, ticketPrice, renderTicket, renderTradesPage } from '../dist/trading.js';
import { renderSetupCard } from '../dist/strategies.js';

const CE = 'NSE:NIFTY26D2225000CE', FUT = 'NSE:NIFTY26DECFUT';
const spec = { symbol: CE, lot: 65, tick: 0.05, maxQty: 1690, lower: 0.05, upper: 900, label: 'NIFTY 22 Dec 26 25000 CE' };
const paper = (extra = {}) => ({ mode: 'paper', configured: null, settings: { capital: 500000, maxDailyLoss: 10000, maxLotsPerOrder: 10, maxOpenPositions: 5, slippageTicks: 0, confirm: true },
  kill: false, lossLocked: false, rateLimit: 4, funds: { capital: 500000, realized: 0, used: 6500, available: 493500 }, openOrders: 0, openPositions: 1,
  orders: [], trades: [], positions: [{ symbol: CE, productType: 'INTRADAY', netQty: 65, avgPrice: 100, realizedToday: -130, label: spec.label, lot: 65 }], ...extra });

test('live positions and day P&L use the latest quotes', () => {
  const quotes = { [CE]: { ltp: 110 } };
  const [p] = livePositions(paper(), quotes);
  assert.equal(p.unrealized, 650);
  assert.equal(p.pnl, 520);
  assert.equal(dayPnl(paper(), quotes), 520);
  assert.equal(dayPnl(paper(), {}), -130);              // no price yet: only the realised part
});

test('the top strip is hidden in Normal mode and summarises Paper mode', () => {
  assert.equal(tradeStrip({ mode: 'none' }, {}), '');
  const strip = tradeStrip(paper({ openOrders: 2 }), { [CE]: { ltp: 120 } });
  assert.match(strip, /class="trade-strip paper" data-trade-strip><a href="#\/trades"/);
  assert.match(strip, /data-action="trade-kill" data-value="on"/);
  assert.match(strip, /<b class="trade-mode">PAPER<\/b>/);
  assert.match(strip, /P&amp;L <b class="positive" data-strip-pnl>\+₹1,170<\/b>/);
  assert.match(strip, /1 open · 2 orders/);
  assert.match(tradeStrip(paper({ kill: true }), {}), /strip-kill-button on" data-action="trade-kill" data-value="off".* KILL/);
  assert.match(modeSwitch({ mode: 'none' }), /data-value="none" class="active".*data-value="paper" class="".*disabled[^>]*>Live/);
  assert.match(modeSwitch(paper()), /data-value="paper" class="active paper"/);
  assert.match(modeSwitch({ mode: 'none', configured: 'live' }), /LIVE \(server config\)/);
  assert.doesNotMatch(modeSwitch({ mode: 'none', configured: 'live' }), /data-action="trade-mode"/);
  assert.match(tradeStrip({ ...paper(), mode: 'live' }, {}), /trade-strip live.*LIVE/);
});

test('the ticket sends whole lots at a tick-rounded limit with its exits', () => {
  const ticket = { ...newTicket({ symbol: CE, label: 'x', side: 'BUY' }), spec, lots: '2', stopLoss: '90', target: '130' };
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
  const ticket = { ...newTicket({ symbol: CE, label: spec.label, side: 'SELL' }), spec };
  const html = renderTicket(ticket, { trading: paper(), quote: { bid: 99, ltp: 100, ask: 101 }, spot: 25000 });
  assert.match(html, /class="detail-drawer order-ticket paper sell"/);
  assert.match(html, /Lot 65 · tick ₹0.05 · max 26 lots per order · band ₹0.05–₹900.00/);
  assert.match(html, /data-ticket-field="price" value="99.00"/);
  assert.match(html, /Place sell order/);
  assert.match(html, /Paper order: simulated locally/);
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
  assert.match(page, /data-action="trade-exit" data-symbol="NSE:NIFTY26D2225000CE" data-product="INTRADAY"/);
  const orders = renderTradesPage({ trading: paper({ openOrders: 1, orders: [
    { id: 'PP261216-00002', symbol: CE, label: spec.label, side: 1, type: 4, qty: 65, filledQty: 0, limitPrice: 92, stopPrice: 90, productType: 'INTRADAY', status: 6, statusName: 'trigger pending', role: 'stop', placedAt: 1797394000 },
    { id: 'PP261216-00001', symbol: CE, label: spec.label, side: -1, type: 1, qty: 65, filledQty: 0, limitPrice: 100.03, productType: 'INTRADAY', status: 5, statusName: 'rejected', message: 'Price must be in steps of ₹0.05', placedAt: 1797393900 }] }), tab: 'orders' });
  assert.match(orders, /SL-L <small>INTRADAY<\/small>.*₹92.00 <small>trg ₹90.00<\/small>.*trigger pending.*data-action="order-cancel" data-id="PP261216-00002"/s);
  assert.match(orders, /order-status rejected">rejected<\/span><small>Price must be in steps of ₹0.05/);
  const risk = renderTradesPage({ trading: paper({ kill: true }), tab: 'risk' });
  assert.match(risk, /kill-card on/);
  assert.match(risk, /data-action="trade-kill" data-value="off"/);
  assert.match(risk, /data-risk-field="maxDailyLoss" value="10000"/);
  const pnl = renderTradesPage({ trading: paper(), tab: 'pnl', history: { days: [{ date: '2026-12-15', realized: 1000, trades: 2, turnover: 1 }, { date: '2026-12-16', realized: -400, trades: 2, turnover: 1 }] } });
  assert.match(pnl, /2 trading days · 1 green · total <b class="positive">\+₹600.00<\/b>/);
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
