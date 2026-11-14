import test from 'node:test';
import assert from 'node:assert/strict';
import { breakevenMove, flowMeasures, remainingDayRange, sessionMinutesLeft, staleQuote, wallShift, renderLiveFlow, renderOiFlowCard } from '../dist/intraday.js';
import { setLiveState, demoMarket, EXPIRIES, ATM } from '../dist/data.js';

test('stale quotes: no trades today or last trade outside bid/ask', () => {
  // The live FYERS sample: 20300 PE last 2.15, bid 5.05, ask 13.75, volume 0.
  assert.match(staleQuote({ ltp: 2.15, bid: 5.05, ask: 13.75, volume: 0 }), /No trades today/);
  assert.match(staleQuote({ ltp: 2.15, bid: 5.05, ask: 13.75, volume: 10 }), /outside/);
  // The live ATM PE: last 200.35 equals the bid.
  assert.equal(staleQuote({ ltp: 200.35, bid: 200.35, ask: 201.45, volume: 168197900 }), '');
  assert.equal(staleQuote({ ltp: 100, bid: 0, ask: 0, volume: 5 }), '');
});

test('order-flow measures from FYERS full-mode fields', () => {
  const m = flowMeasures({ ltp: 110, vwap: 100, buyQty: 750, sellQty: 250, bidSize: 300, askSize: 100, high: 120, low: 100, prevClose: 88 });
  assert.equal(Math.round(m.vwapGap), 10);
  assert.equal(m.buyShare, 75);
  assert.equal(m.book, 3);
  assert.equal(m.rangePosition, 50);
  assert.equal(m.change, 25);
  assert.deepEqual(Object.values(flowMeasures({ ltp: 10 })).slice(1), [null, null, null, null, null]);
});

test('breakeven move and theta per hour use the live ATM sample', () => {
  // 22800 CE: theta −13.36/day, delta .45, bid 135.40, ask 135.95.
  const result = breakevenMove({ theta: -13.36, delta: .45, bid: 135.4, ask: 135.95 }, 15);
  assert.ok(Math.abs(result.thetaHour - 13.36 / (385 / 60)) < 1e-9);
  assert.ok(Math.abs(result.points - (.55 + 13.36 * 15 / 385) / .45) < 1e-9);
  assert.equal(breakevenMove({ theta: -1, delta: 0, bid: 1, ask: 2 }), null);
});

test('rest-of-day range shrinks through the session and is zero outside it', () => {
  const at = (h, m) => Date.parse(`2026-10-21T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00+05:30`) / 1000;
  assert.equal(sessionMinutesLeft(at(9, 15)), 385);
  assert.equal(sessionMinutesLeft(at(15, 0)), 40);
  assert.equal(sessionMinutesLeft(at(16, 0)), 0);
  assert.equal(sessionMinutesLeft(Date.parse('2026-10-24T11:00:00+05:30') / 1000), 0);
  const full = remainingDayRange(22800, 13.9, 385), late = remainingDayRange(22800, 13.9, 30);
  assert.ok(Math.abs(full.move - 22800 * .139 / Math.sqrt(252)) < 1e-6);
  assert.ok(late.move < full.move / 3);
  assert.equal(remainingDayRange(22800, 13.9, 0), null);
});

test('OI wall shift reports first and last strikes', () => {
  assert.deepEqual(wallShift([{ time: 1, maxPeOi: 22600 }, { time: 2, maxPeOi: null }, { time: 3, maxPeOi: 22700 }], 'maxPeOi'),
    { from: 22600, to: 22700, since: 1, moved: true });
  assert.equal(wallShift([], 'maxPeOi'), null);
});

test('live flow and OI flow render from a live feed', () => {
  const expiry = EXPIRIES[0], rows = demoMarket.optionChain(expiry);
  const ce = rows.find(r => r.strike === ATM).ce;
  const chain = { expiry, atm: ATM, spot: 25000, observedAt: 1000, rows: rows.map(r => ({ ...r, ce: { ...r.ce, symbol: `C${r.strike}` }, pe: { ...r.pe, symbol: `P${r.strike}` } })),
    analytics: { atmIv: 13.9, basis: 20 },
    intraday: { openAt: 900, windowAt: 950, windowMinutes: 30, atmIvDay: .8, straddleOpen: 300, straddleStrike: ATM,
      rows: [{ strike: ATM, ceDay: 500000, peDay: -20000, ceWindow: 100000, peWindow: null, ceIvDay: .5, peIvDay: .4 }],
      top: { ceAddWindow: [{ strike: ATM, change: 100000 }], peAddWindow: [], ceCutWindow: [], peCutWindow: [] } } };
  setLiveState({ mode: 'live', market: 'closed', expiry, expiries: [expiry], chain, chains: { [expiry]: chain }, futureSymbol: 'F',
    quotes: { F: { ltp: 25020, vwap: 25000, buyQty: 600, sellQty: 400 }, [`C${ATM}`]: { ltp: ce.ltp, buyQty: 1, sellQty: 3 } } });
  const html = renderLiveFlow({ expiry, ce: ATM, pe: ATM });
  assert.match(html, /Live flow/);
  assert.match(html, /\+0\.08%/);
  assert.match(html, /60%/);
  assert.match(html, /needs [\d.]+ pts in 15m/);
  assert.match(html, /\+0\.8 pp/);
  assert.match(html, /market closed/);
  const card = renderOiFlowCard(expiry);
  assert.match(card, /Calls added · 30m/);
  assert.match(card, /\+5\.0L/);
  setLiveState(null);
});
