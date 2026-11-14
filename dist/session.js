// The NSE session, defined once for the browser: 09:15-15:40 IST (the day ends with the
// closing session). Time-of-day tests, candle buckets and bar close times all come from here.
// IST has no daylight saving, so arithmetic on epoch seconds is exact.
export const IST_OFFSET = 19800;
export const OPEN_MINUTE = 9 * 60 + 15;
export const CLOSE_MINUTE = 15 * 60 + 40;
export const SESSION_MINUTES = CLOSE_MINUTE - OPEN_MINUTE;

/** Minutes since IST midnight. */
export const istMinute = time => Math.floor(((time + IST_OFFSET) % 86400) / 60);
/** IST day number; equal for two times on the same IST date. */
export const sessionDay = time => Math.floor((time + IST_OFFSET) / 86400);
/** True for a time (or a 1-minute candle start) inside 09:15-15:40 IST. */
export const inSession = time => { const minute = istMinute(time); return minute >= OPEN_MINUTE && minute < CLOSE_MINUTE; };
export const sessionOpen = time => sessionDay(time) * 86400 - IST_OFFSET + OPEN_MINUTE * 60;
export const sessionClose = time => sessionDay(time) * 86400 - IST_OFFSET + CLOSE_MINUTE * 60;

const SPANS = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '1D': 86400 };
export const frameSeconds = frame => SPANS[frame] || 300;

/** Start of the chart bucket containing `time`. Hourly buckets start at the 09:15 open; daily at IST midnight. */
export function bucketOf(time, frame) {
  if (frame === '1m' || !SPANS[frame]) return time;
  const span = SPANS[frame], anchor = frame === '1h' ? OPEN_MINUTE * 60 : 0;
  return Math.floor((time + IST_OFFSET - anchor) / span) * span - IST_OFFSET + anchor;
}

/** When the bar that starts at `time` closes: never later than the session close. */
export function barCloseTime(time, frame) {
  const close = sessionClose(time);
  if (frame === '1D') return close;
  const end = time + frameSeconds(frame);
  return time < close ? Math.min(end, close) : end;
}
