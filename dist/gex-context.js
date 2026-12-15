// GEX context around the map: vol drift, delta exposure (DEX), the expiry-day expected move, and the
// rules for "level moved and held" and "expected move edge" alerts. Pure functions over the live
// feed's chains; no DOM, so the tests can run them on recorded values. Context only, not trade calls.
import { fmt, compactAmount } from './data.js';

const MONTHS = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
const IST_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
const DAY_MS = 86400000;
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
export const clockIst = seconds => new Date(seconds * 1000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const signed = (value, digits) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${fmt(Math.abs(value), digits)}`;
const card = (label, value, detail, { title = '', className = '' } = {}) =>
  `<div${className ? ` class="${className}"` : ''}><span>${label}</span><b${title ? ` title="${escapeHtml(title)}"` : ''}>${value}</b><small>${detail}</small></div>`;

/** "15 DEC 2026" → UTC midnight of that date, or null. */
export function expiryDate(label) {
  const match = /^(\d{2}) ([A-Z]{3}) (\d{4})$/.exec(label || '');
  return match && match[2] in MONTHS ? Date.UTC(Number(match[3]), MONTHS[match[2]], Number(match[1])) : null;
}
/** The IST session date of `seconds`, as UTC midnight. */
export function istDate(seconds) {
  const [year, month, day] = IST_DAY.format(new Date(seconds * 1000)).split('-').map(Number);
  return Date.UTC(year, month - 1, day);
}
/** Weekdays after `from` up to and including `to` (exchange holidays are not known here). */
export function weekdaysAfter(from, to) {
  let count = 0;
  for (let t = from + DAY_MS; t <= to; t += DAY_MS) { const weekday = new Date(t).getUTCDay(); if (weekday > 0 && weekday < 6) count++; }
  return count;
}

// Vol drift -------------------------------------------------------------------------------------
// Read on the nearest expiry with at least three more sessions to run (weekdays, holidays aside), never
// on the one about to expire: its IV swings with the last days' time decay, not with the market's fear.
export const VOL_DRIFT_MIN_SESSIONS = 3;
export function volDriftExpiry(expiries, nowSeconds) {
  const today = istDate(nowSeconds);
  return (expiries || []).find(expiry => { const day = expiryDate(expiry); return day !== null && weekdaysAfter(today, day) >= VOL_DRIFT_MIN_SESSIONS; }) ?? null;
}
export function volDriftCard(chains, expiries, nowSeconds) {
  const expiry = volDriftExpiry(expiries, nowSeconds), drift = expiry ? chains?.[expiry]?.intraday?.volDrift : null;
  const title = 'ATM IV interpolated to spot between the two bracketing strikes (mean of usable CE and PE IV), against the first usable snapshot from 09:45 IST. Flat while the change is under max(0.5 pt, 5% of the reference IV). Context only.';
  if (!expiry) return card('VOL DRIFT', '—', 'No expiry with 3 or more sessions left', { title });
  if (!drift) return card('VOL DRIFT', '—', `${expiry} · waiting for a chain snapshot`, { title });
  if (!drift.label) return card('VOL DRIFT', '—', `${expiry} · ${escapeHtml(drift.reason)}`, { title });
  const word = drift.label[0].toUpperCase() + drift.label.slice(1);
  return card('VOL DRIFT', `${word} ${signed(drift.change, 1)} pt`,
    `ATM IV ${fmt(drift.iv, 1)}% vs ${fmt(drift.ivRef, 1)}% at ${clockIst(drift.refAt)} · ${expiry} · flat within ±${fmt(drift.threshold, 2)}`,
    { title, className: `vol-drift ${drift.label}` });
}

// DEX ---------------------------------------------------------------------------------------------
export function dexCard(dex, combined = false) {
  const title = 'Delta × OI × spot over every leg with usable IV (zero-rate Black–Scholes, same IV and clock as GEX). A put\'s delta is negative, so net = call delta exposure − put delta exposure. It sizes the open positions, not today\'s flow, and says nothing about who holds them.';
  if (!dex) return card('NET DEX', '—', 'Not modeled for this snapshot', { title });
  return card('NET DEX', `<span class="${dex.net >= 0 ? 'positive' : 'negative'}">${compactAmount(dex.net)}</span>`,
    `Calls ${compactAmount(dex.call)} · puts ${compactAmount(dex.put)}${combined ? ' · summed over expiries' : ''}`, { title });
}
export function combinedDex(snapshots) {
  const usable = snapshots.map(snapshot => snapshot?.dex).filter(Boolean);
  if (!usable.length || usable.length !== snapshots.filter(snapshot => snapshot?.profile?.length).length) return null;
  return usable.reduce((sum, dex) => ({ net: sum.net + dex.net, call: sum.call + dex.call, put: sum.put + dex.put }), { net: 0, call: 0, put: 0 });
}

// Expected move -----------------------------------------------------------------------------------
/** The expiring chain's expected move today ({expiry, move}), or null when no chain expires today. */
export function expectedMoveToday(chains) {
  for (const [expiry, chain] of Object.entries(chains || {})) {
    const move = chain?.intraday?.expectedMove;
    if (move) return { expiry, move };
  }
  return null;
}
export function expectedMoveCard(chains) {
  const title = 'The 0DTE ATM straddle (CE mid + PE mid, interpolated to spot) at the first snapshot from 09:45 IST with clean quotes, drawn around that moment\'s spot. It is the price of the rest of the day\'s move, not a one standard deviation band and not a forecast.';
  const today = expectedMoveToday(chains);
  if (!today) return card('EXPECTED MOVE', '—', 'Expiry days only: the 0DTE ATM straddle at 09:45', { title });
  const { expiry, move } = today;
  if (!Number.isFinite(move.move)) return card('EXPECTED MOVE', '—', `${expiry} · ${escapeHtml(move.reason)}`, { title });
  const now = Number.isFinite(move.moveNow) ? ` · straddle now ${fmt(move.moveNow, 1)}` : '';
  return card('EXPECTED MOVE', `±${fmt(move.move, 1)} pts`,
    `${fmt(move.low, 0)}–${fmt(move.high, 0)} from spot ${fmt(move.spot, 1)} at ${clockIst(move.at)}${now}`, { title });
}
/** Chart levels for the band (the GEX overlay draws them). */
export function expectedMoveLevels(chains) {
  const move = expectedMoveToday(chains)?.move;
  if (!Number.isFinite(move?.low) || !Number.isFinite(move?.high)) return [];
  return [{ label: 'EM HIGH', value: move.high, tone: 'em' }, { label: 'EM LOW', value: move.low, tone: 'em' }];
}
/** Price reaching an edge of the band: once per edge per band (one band per expiry day). */
export function expectedMoveEdges(state, { day, spot, low, high }) {
  const out = [];
  if (!Number.isFinite(spot)) return out;
  // A new day or a new band: an edge spot is already past is old news, not an alert.
  const band = `${day}|${low}|${high}`;
  if (state.band !== band) { state.band = band; state.up = spot >= high; state.down = spot <= low; return out; }
  if (Number.isFinite(high) && !state.up && spot >= high) { state.up = true; out.push({ edge: 'upper', price: high }); }
  if (Number.isFinite(low) && !state.down && spot <= low) { state.down = true; out.push({ edge: 'lower', price: low }); }
  return out;
}

// Level moved and held --------------------------------------------------------------------------
// After Edge GEX Lab's churn study: half of all wall changes undo within 15 minutes, so a wall's new
// strike, or a flip shift of 0.3% or more, is announced only once it has held that long. Fed one sample per
// chain snapshot (every ~3 minutes); `t` is the snapshot time in seconds.
export const SHIFT_RULES = { holdSeconds: 15 * 60, flipMovePct: .003 };
export function levelShifts(state, { day, t, callWall, putWall, flip }) {
  if (state.day !== day) { state.day = day; state.walls = { call: { announced: null, candidate: null }, put: { announced: null, candidate: null } }; state.flip = { base: null, candidate: null }; }
  const out = [];
  for (const [side, value] of [['call', callWall], ['put', putWall]]) {
    const wall = state.walls[side];
    if (!Number.isFinite(value)) { wall.candidate = null; continue; }
    if (wall.announced === null) { wall.announced = value; continue; }
    if (value === wall.announced) { wall.candidate = null; continue; }
    if (!wall.candidate || wall.candidate.value !== value) { wall.candidate = { value, since: t }; continue; }
    if (t - wall.candidate.since >= SHIFT_RULES.holdSeconds) {
      out.push({ level: `${side} wall`, from: wall.announced, to: value, since: wall.candidate.since });
      wall.announced = value; wall.candidate = null;
    }
  }
  const tracked = state.flip;
  if (!Number.isFinite(flip)) tracked.candidate = null;
  else if (tracked.base === null) tracked.base = flip;
  else {
    const change = (flip - tracked.base) / tracked.base;
    if (Math.abs(change) < SHIFT_RULES.flipMovePct) tracked.candidate = null;
    else {
      const sign = Math.sign(change);
      if (!tracked.candidate || tracked.candidate.sign !== sign) tracked.candidate = { sign, since: t };
      else if (t - tracked.candidate.since >= SHIFT_RULES.holdSeconds) {
        out.push({ level: 'GEX flip', from: tracked.base, to: flip, since: tracked.candidate.since });
        tracked.base = flip; tracked.candidate = null;
      }
    }
  }
  return out;
}
