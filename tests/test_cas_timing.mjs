// From 7 Dec 2026 the NSE closing auction is 15:30-15:40 and NIFTY F&O trades until 15:45 IST.
// The browser session closes at 15:45 from that day on; days before it keep their 15:40 close.
import test from 'node:test';
import assert from 'node:assert/strict';

const at = (day, hh, mm) => Date.parse(`2026-12-${String(day).padStart(2, '0')}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+05:30`) / 1000;
const NEW = 7, OLD = 4;   // Monday 7 Dec (first new day), Friday 4 Dec

test('session constants describe the new rules and the switch day', async () => {
  const session = await import('../dist/session.js');
  assert.deepEqual([session.OPEN_MINUTE, session.OLD_CLOSE_MINUTE, session.CLOSE_MINUTE, session.SESSION_MINUTES], [555, 940, 945, 390]);
  assert.equal(session.CAS_CHANGE_DAY, session.sessionDay(at(NEW, 0, 0)));
  assert.deepEqual([session.closeMinute(at(OLD, 12, 0)), session.closeMinute(at(NEW, 12, 0))], [940, 945]);
  assert.deepEqual([session.sessionMinutes(at(OLD, 9, 15)), session.sessionMinutes(at(NEW, 9, 15))], [385, 390]);
});

test('in-session test, close and bar close times follow the day', async () => {
  const session = await import('../dist/session.js');
  assert.deepEqual([at(NEW, 15, 44), at(NEW, 15, 45)].map(session.inSession), [true, false]);
  assert.deepEqual([at(OLD, 15, 39), at(OLD, 15, 40), at(OLD, 15, 44)].map(session.inSession), [true, false, false]);
  assert.equal(session.sessionClose(at(NEW, 12, 0)), at(NEW, 15, 45));
  assert.equal(session.sessionClose(at(OLD, 12, 0)), at(OLD, 15, 40));
  assert.equal(session.barCloseTime(at(NEW, 15, 15), '1h'), at(NEW, 15, 45));
  assert.equal(session.barCloseTime(at(NEW, 15, 30), '15m'), at(NEW, 15, 45));
  assert.equal(session.barCloseTime(at(NEW, 15, 40), '5m'), at(NEW, 15, 45));
  assert.equal(session.barCloseTime(at(NEW, 0, 0), '1D'), at(NEW, 15, 45));
  assert.equal(session.barCloseTime(at(OLD, 15, 15), '1h'), at(OLD, 15, 40));
  assert.equal(session.barCloseTime(at(OLD, 0, 0), '1D'), at(OLD, 15, 40));
});

test('minutes left, 1σ scaling and session response use the day\'s close', async () => {
  const { sessionMinutesLeft, remainingDayRange, sessionResponse } = await import('../dist/intraday.js');
  assert.equal(sessionMinutesLeft(at(NEW, 15, 40)), 5);
  assert.equal(sessionMinutesLeft(at(NEW, 15, 45)), 0);
  assert.equal(sessionMinutesLeft(at(OLD, 15, 40)), 0);
  assert.equal(remainingDayRange(25000, 12, 390).move.toFixed(4), (25000 * .12 * Math.sqrt(1 / 252)).toFixed(4));
  const bar = (time, close) => ({ time, open: close, high: close, low: close, close, volume: 1 });
  const fresh = sessionResponse({ NIFTY: [bar(at(NEW, 9, 15), 100), bar(at(NEW, 15, 44), 101)] });
  assert.equal(fresh.lines[0].points.length, 2);
  const past = sessionResponse({ NIFTY: [bar(at(OLD, 9, 15), 100), bar(at(OLD, 15, 39), 101), bar(at(OLD, 15, 42), 102)] });
  assert.deepEqual(past.lines[0].points.map(point => point.value), [100, 101]);
});
