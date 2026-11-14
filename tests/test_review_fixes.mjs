// Regression tests for the browser-side bugs listed in REVIEW.md (grouped by fix step).
import test from 'node:test';
import assert from 'node:assert/strict';
import { candles, setLiveHistory, setLiveState, updateLiveQuotes } from '../dist/data.js';

const minute = Date.parse('2026-11-13T10:00:00+05:30') / 1000;
const row = strike => ({ strike,
  ce: { side: 'CE', strike, expiry: 'E1', symbol: `S${strike}CE`, ltp: 100, bid: 99, ask: 101, oi: 5e6, oiChange: 4e5, volume: 10, iv: 12, delta: .5, theta: -9 },
  pe: { side: 'PE', strike, expiry: 'E1', symbol: `S${strike}PE`, ltp: 90, bid: 89, ask: 91, oi: 6e6, oiChange: -3e5, volume: 10, iv: 12, delta: -.5, theta: -9 } });
export function liveState(extra = {}) {
  const chain = { expiry: 'E1', observedAt: minute, spot: 25040, atm: 25050, rows: [25000, 25050, 25100].map(row), gex: { levels: [], profile: [] }, analytics: {} };
  setLiveState({ mode: 'live', market: 'open', chain, chains: { E1: chain }, expiry: 'E1', expiries: ['E1', 'E2'], quotes: {}, futureSymbol: 'F', trends: {}, ...extra });
  return chain;
}

// Step 2 (H2) ------------------------------------------------------------------
test('a closed minute from the collector replaces the forming candle the chart was holding', () => {
  liveState();
  setLiveHistory('future', 'E1', 'CE', 25050, 'F', [{ time: minute - 60, open: 99, high: 100, low: 99, close: 100, volume: 800 }], true);
  const forming = { time: minute, open: 100, high: 101, low: 100, close: 101, volume: 500 };
  updateLiveQuotes({ F: { symbol: 'F', ltp: 101, time: minute + 58 } }, { F: forming }, minute + 58);
  const final = { time: minute, open: 100, high: 104.5, low: 100, close: 104.5, volume: 1400 };
  updateLiveQuotes({ F: { symbol: 'F', ltp: 104.5, time: minute + 59 } }, { F: null }, minute + 59, { F: [final] });
  assert.deepEqual({ ...candles('future', 'E1', 'CE', 25050, '1m').at(-1) }, final);
  // The next minute's forming candle is appended after it; the closed one stays intact.
  const next = { time: minute + 60, open: 104.5, high: 105, low: 104, close: 104.8, volume: 60 };
  updateLiveQuotes({ F: { symbol: 'F', ltp: 104.8, time: minute + 62 } }, { F: next }, minute + 62, {});
  const bars = candles('future', 'E1', 'CE', 25050, '1m');
  assert.deepEqual([bars.at(-2).close, bars.at(-1).close], [104.5, 104.8]);
  assert.equal(candles('future', 'E1', 'CE', 25050, '5m').at(-1).high, 105);
});
