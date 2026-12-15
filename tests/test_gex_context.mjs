import test from 'node:test';
import assert from 'node:assert/strict';
import { volDriftExpiry, volDriftCard, dexCard, combinedDex, expectedMoveCard, expectedMoveLevels, expectedMoveEdges,
  levelShifts, SHIFT_RULES, istDate, weekdaysAfter, expiryDate } from '../dist/gex-context.js';

const ist = (day, hour, minute) => Date.UTC(2026, 11, day, hour - 5, minute - 30) / 1000;
const EXPIRIES = ['15 DEC 2026', '22 DEC 2026', '29 DEC 2026'];

test('vol drift skips an expiry with fewer than 3 sessions left', () => {
  assert.equal(weekdaysAfter(expiryDate('11 DEC 2026'), expiryDate('15 DEC 2026')), 2);   // Fri → Mon, Tue
  assert.equal(volDriftExpiry(EXPIRIES, ist(9, 10, 0)), '15 DEC 2026');                     // Wed: Thu Fri Mon Tue
  assert.equal(volDriftExpiry(EXPIRIES, ist(11, 10, 0)), '22 DEC 2026');                    // Fri
  assert.equal(volDriftExpiry(EXPIRIES, ist(15, 10, 0)), '22 DEC 2026');                    // expiry day
  assert.equal(istDate(ist(11, 0, 10)), Date.UTC(2026, 11, 11), 'IST date, not UTC date');
});

test('vol drift card reads the chosen expiry and its reason when unavailable', () => {
  const chains = { '22 DEC 2026': { intraday: { volDrift: { iv: 13.1, ivRef: 14.3, refAt: ist(11, 9, 47), change: -1.2, threshold: .72, label: 'falling' } } } };
  const html = volDriftCard(chains, EXPIRIES, ist(11, 12, 0));
  assert.match(html, /class="vol-drift falling"/);
  assert.match(html, /Falling −1\.2 pt/);
  assert.match(html, /14\.3% at 09:47 · 22 DEC 2026/);
  assert.match(volDriftCard({ '22 DEC 2026': { intraday: { volDrift: { label: null, reason: 'Too few usable IVs near spot.' } } } }, EXPIRIES, ist(11, 12, 0)), /Too few usable IVs/);
});

test('DEX card and the multi-expiry sum', () => {
  assert.match(dexCard({ net: -2.5e9, call: 4e9, put: 6.5e9 }), /class="negative">−250\.00Cr<\/span>/);
  assert.match(dexCard(null), /Not modeled/);
  const a = { profile: [1], dex: { net: 1, call: 3, put: 2 } }, b = { profile: [1], dex: { net: -2, call: 1, put: 3 } };
  assert.deepEqual(combinedDex([a, b, { profile: [] }]), { net: -1, call: 4, put: 5 });
  assert.equal(combinedDex([a, { profile: [1] }]), null, 'an expiry without DEX makes the sum unknown');
});

test('expected move card, chart levels and edges', () => {
  const move = { at: ist(15, 9, 47), spot: 25000, move: 111, low: 24889, high: 25111, moveNow: 60 };
  const chains = { '15 DEC 2026': { intraday: { expectedMove: move } }, '22 DEC 2026': { intraday: { expectedMove: null } } };
  assert.match(expectedMoveCard(chains), /±111\.0 pts<\/b><small>24,889–25,111 from spot 25,000\.0 at 09:47 · straddle now 60\.0/);
  assert.match(expectedMoveCard({}), /Expiry days only/);
  assert.match(expectedMoveCard({ '15 DEC 2026': { intraday: { expectedMove: { reason: 'Snapshot has no bid and ask.' } } } }), /no bid and ask/);
  assert.deepEqual(expectedMoveLevels(chains).map(level => [level.label, level.value, level.tone]), [['EM HIGH', 25111, 'em'], ['EM LOW', 24889, 'em']]);
  assert.deepEqual(expectedMoveLevels({}), []);
  const state = {}, day = Date.UTC(2026, 11, 15), band = { day, low: 24889, high: 25111 };
  assert.deepEqual(expectedMoveEdges(state, { ...band, spot: 25000 }), [], 'first sight arms the edges');
  assert.deepEqual(expectedMoveEdges(state, { ...band, spot: 25120 }), [{ edge: 'upper', price: 25111 }]);
  assert.deepEqual(expectedMoveEdges(state, { ...band, spot: 25000 }), []);
  assert.deepEqual(expectedMoveEdges(state, { ...band, spot: 25130 }), [], 'once per edge');
  assert.deepEqual(expectedMoveEdges(state, { ...band, spot: 24880 }), [{ edge: 'lower', price: 24889 }]);
  const late = {};
  assert.deepEqual(expectedMoveEdges(late, { ...band, spot: 25200 }), [], 'page opened above the band: no alert');
  assert.deepEqual(expectedMoveEdges(late, { ...band, spot: 24800 }), [{ edge: 'lower', price: 24889 }]);
});

test('a wall move is announced only after it holds for 15 minutes', () => {
  const state = {}, day = 1, t0 = ist(11, 10, 0), step = 180;
  const feed = (i, callWall, putWall = 24500, flip = 25000) => levelShifts(state, { day, t: t0 + i * step, callWall, putWall, flip });
  assert.deepEqual(feed(0, 25500), []);
  assert.deepEqual(feed(1, 25600), [], 'new strike: candidate only');
  assert.deepEqual(feed(2, 25500), [], 'undone: no alert');
  for (let i = 3; i < 8; i++) assert.deepEqual(feed(i, 25600), [], `held ${(i - 3) * step / 60} min`);
  const moved = feed(8, 25600);                                  // 15 min after the candidate began at i = 3
  assert.equal(SHIFT_RULES.holdSeconds, 5 * step);
  assert.deepEqual(moved, [{ level: 'call wall', from: 25500, to: 25600, since: t0 + 3 * step }]);
  assert.deepEqual(feed(9, 25600), [], 'announced once');
});

test('the flip must move 0.3% and hold; a new day starts fresh', () => {
  const state = {}, t0 = ist(11, 10, 0);
  const feed = (i, flip, day = 1) => levelShifts(state, { day, t: t0 + i * 300, callWall: 25500, putWall: 24500, flip });
  feed(0, 25000);
  for (let i = 1; i <= 4; i++) assert.deepEqual(feed(i, 25070), [], '0.28%: not a move');
  assert.deepEqual(feed(5, 24900), [], 'candidate down');
  assert.deepEqual(feed(6, 24910), []);
  assert.deepEqual(feed(7, 24920), []);
  assert.deepEqual(feed(8, 24920), [{ level: 'GEX flip', from: 25000, to: 24920, since: t0 + 5 * 300 }]);
  assert.deepEqual(feed(9, 24000, 2), [], 'next day: baseline only');
});
