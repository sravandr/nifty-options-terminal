import { compactAmount } from './data.js';

// OI build-up from the chain snapshot: premium change and OI change versus the previous close.
const LABELS = {
  LB: ['Long build-up', 'Premium and open interest both rose'],
  SB: ['Short build-up', 'Premium fell while open interest rose'],
  SC: ['Short covering', 'Premium rose while open interest fell'],
  LU: ['Long unwinding', 'Premium and open interest both fell'],
};

/** @returns {'LB'|'SB'|'SC'|'LU'|null} */
export function buildUp(quote) {
  const price = Number(quote?.ltpChange), oi = Number(quote?.oiChange);
  if (quote?.ltpChange === null || quote?.ltpChange === undefined || !Number.isFinite(price) || !Number.isFinite(oi) || !price || !oi) return null;
  return oi > 0 ? (price > 0 ? 'LB' : 'SB') : (price > 0 ? 'SC' : 'LU');
}

/** values: also state the premium and OI changes in the tooltip (used where the chain row is not on screen). */
export function buildUpTag(quote, { values = false, since = 'the previous close' } = {}) {
  const code = buildUp(quote);
  if (!code) return '';
  const [label, detail] = LABELS[code];
  const price = Number(quote.ltpChange), oi = Number(quote.oiChange);
  const numbers = values ? ` (premium ${price > 0 ? '+' : '−'}${Math.abs(price).toFixed(2)}, OI ${oi > 0 ? '+' : ''}${compactAmount(oi)})` : '';
  return ` <small class="build-up ${code.toLowerCase()}" title="${label}: ${detail} versus ${since}${numbers} (chain snapshot).">${code}</small>`;
}
