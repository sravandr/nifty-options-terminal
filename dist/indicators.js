// Pure calculations and a registry: add future overlays here without changing the canvas renderer.
// Each overlay is a resumable forward pass ("engine"). A live tick that only changes the
// forming candle restores the state saved before that candle and recomputes one bar,
// instead of re-running every lookback over the full loaded history.
const empty = points => Array(points.length).fill(null);
const finite = Number.isFinite;
export const EMA_COLORS = ['#e6b766','#77b8e7','#bd94ee','#f28c68','#65bbb4'];

function emaEngine(length) {
  const alpha = 2 / (length + 1), values = [];
  let average = null, seed = [];
  return {
    outputs: { values },
    step(points, i) {
      const bar = points[i];
      values[i] = null;
      if (!finite(bar.close)) { average = null; seed = []; return; }
      if (average === null) {
        seed.push(bar.close);
        if (seed.length < length) return;
        average = seed.reduce((sum, value) => sum + value, 0) / length;
        seed = [];
      } else average += alpha * (bar.close - average);
      values[i] = average;
    },
    save: () => ({ average, seed: seed.slice() }),
    restore(state) { average = state.average; seed = state.seed.slice(); },
  };
}

function bollingerEngine(length, multiplier) {
  const middle = [], upper = [], lower = [];
  let sum = 0, squares = 0, origin = null, run = 0;
  return {
    outputs: { middle, upper, lower },
    step(points, i) {
      const bar = points[i];
      middle[i] = upper[i] = lower[i] = null;
      if (!finite(bar.close)) { sum = squares = run = 0; origin = null; return; }
      origin ??= bar.close;
      const delta = bar.close - origin;
      sum += delta; squares += delta * delta; run++;
      if (run > length) {
        const previous = points[i - length].close - origin;
        sum -= previous; squares -= previous * previous;
      }
      if (run < length) return;
      const mean = sum / length, deviation = Math.sqrt(Math.max(0, squares / length - mean * mean));
      middle[i] = origin + mean;
      upper[i] = middle[i] + multiplier * deviation;
      lower[i] = middle[i] - multiplier * deviation;
    },
    save: () => ({ sum, squares, origin, run }),
    restore(state) { ({ sum, squares, origin, run } = state); },
  };
}

function supertrendEngine(length, multiplier) {
  const up = [], down = [], atr = [];
  let average = null, sum = 0, count = 0, upper = null, lower = null, direction = -1, previousClose = null;
  return {
    outputs: { up, down, atr },
    step(points, i) {
      const bar = points[i];
      up[i] = down[i] = atr[i] = null;
      if (![bar.high, bar.low, bar.close].every(finite)) {
        average = upper = lower = previousClose = null; sum = count = 0; direction = -1; return;
      }
      const range = previousClose === null ? bar.high - bar.low :
        Math.max(bar.high - bar.low, Math.abs(bar.high - previousClose), Math.abs(bar.low - previousClose));
      if (average === null) {
        sum += range; count++;
        if (count < length) { previousClose = bar.close; return; }
        average = sum / length;
      } else average = (average * (length - 1) + range) / length;
      atr[i] = average;
      const midpoint = (bar.high + bar.low) / 2;
      const basicUpper = midpoint + multiplier * average, basicLower = midpoint - multiplier * average;
      const nextUpper = upper === null || basicUpper < upper || previousClose > upper ? basicUpper : upper;
      const nextLower = lower === null || basicLower > lower || previousClose < lower ? basicLower : lower;
      if (upper !== null) direction = direction < 0 ? (bar.close > nextUpper ? 1 : -1) : (bar.close < nextLower ? -1 : 1);
      upper = nextUpper; lower = nextLower;
      (direction > 0 ? up : down)[i] = direction > 0 ? lower : upper;
      previousClose = bar.close;
    },
    save: () => ({ average, sum, count, upper, lower, direction, previousClose }),
    restore(state) { ({ average, sum, count, upper, lower, direction, previousClose } = state); },
  };
}

function donchianEngine(length) {
  const upper = [], lower = [], middle = [];
  let highs = [], lows = [], hi = 0, lo = 0, run = 0;
  return {
    outputs: { upper, lower, middle },
    step(points, i) {
      const bar = points[i];
      upper[i] = lower[i] = middle[i] = null;
      if (![bar.high, bar.low].every(finite)) { highs = []; lows = []; hi = lo = run = 0; return; }
      while (highs.length > hi && points[highs.at(-1)].high <= bar.high) highs.pop();
      while (lows.length > lo && points[lows.at(-1)].low >= bar.low) lows.pop();
      highs.push(i); lows.push(i);
      while (highs[hi] <= i - length) hi++;
      while (lows[lo] <= i - length) lo++;
      // Drop evicted indices so the deques (and saved states) stay window-sized.
      if (hi > 256) { highs = highs.slice(hi); hi = 0; }
      if (lo > 256) { lows = lows.slice(lo); lo = 0; }
      if (++run < length) return;
      upper[i] = points[highs[hi]].high; lower[i] = points[lows[lo]].low;
      middle[i] = (upper[i] + lower[i]) / 2;
    },
    save: () => ({ highs: highs.slice(hi), lows: lows.slice(lo), run }),
    restore(state) { highs = state.highs.slice(); lows = state.lows.slice(); hi = lo = 0; run = state.run; },
  };
}

function runEngine(engine, points) {
  for (let i = 0; i < points.length; i++) engine.step(points, i);
  return engine.outputs;
}
export const ema = (points, length) => runEngine(emaEngine(length), points).values;
export const bollinger = (points, length, multiplier) => runEngine(bollingerEngine(length, multiplier), points);
export const supertrend = (points, length, multiplier) => runEngine(supertrendEngine(length, multiplier), points);
export const donchian = (points, length) => runEngine(donchianEngine(length), points);

export const sessionDay = time => Math.floor((time + 19800) / 86400);
function bucket(time, frame) {
  const span = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600 }[frame];
  const anchor = frame === '1h' ? 555 * 60 : 0;
  return Math.floor((time + 19800 - anchor) / span) * span - 19800 + anchor;
}
const firstAtOrAfter = (rows, time) => {
  let low = 0, high = rows.length;
  while (low < high) { const mid = (low + high) >> 1; if (rows[mid].time < time) low = mid + 1; else high = mid; }
  return low;
};

function vwapBuckets(minutes, frame, from = 0) {
  const atBucket = new Map();
  let day = null, weighted = 0, volume = 0, invalid = false, partial = false;
  for (let index = from; index < minutes.length; index++) {
    const bar = minutes[index];
    const localMinute = Math.floor(((bar.time + 19800) % 86400) / 60);
    if (localMinute < 555 || localMinute >= 930) continue;
    const nextDay = sessionDay(bar.time);
    if (nextDay !== day) {
      day = nextDay; weighted = volume = 0; invalid = false;
      if (localMinute > 555) partial = true;
    }
    if (!finite(bar.volume) || bar.volume < 0 || ![bar.high, bar.low, bar.close].every(finite)) invalid = true;
    if (!invalid && bar.volume > 0) {
      weighted += (bar.high + bar.low + bar.close) / 3 * bar.volume;
      volume += bar.volume;
    }
    atBucket.set(bucket(bar.time, frame), !invalid && volume > 0 ? weighted / volume : null);
  }
  return { atBucket, partial };
}

export function sessionVwap(points, minutes, frame) {
  const values = empty(points), notes = [];
  if (frame === '1D') return { values, notes: ['Session VWAP is available on intraday timeframes.'] };
  const { atBucket, partial } = vwapBuckets(minutes, frame);
  points.forEach((bar, i) => { values[i] = atBucket.get(bar.time) ?? null; });
  if (!values.some(finite)) notes.push('VWAP unavailable: no traded volume in loaded candles.');
  else if (partial) notes.push('VWAP uses loaded history; some sessions start after 09:15 IST.');
  return { values, notes };
}

/** VWAP resets every session, so a live update only re-runs the latest session. */
function updateSessionVwap(values, points, minutes, frame) {
  values.length = points.length;
  if (frame === '1D' || !minutes.length) { for (let i = 0; i < points.length; i++) values[i] ??= null; return; }
  const last = minutes.at(-1), sessionStart = (sessionDay(last.time) * 86400) - 19800;
  const { atBucket } = vwapBuckets(minutes, frame, firstAtOrAfter(minutes, sessionStart));
  for (let i = firstAtOrAfter(points, sessionStart); i < points.length; i++) values[i] = atBucket.get(points[i].time) ?? null;
  for (let i = 0; i < points.length; i++) values[i] ??= null;
}

const period = (key, label, value) => ({ key, label, value, min: 1, max: 1000, step: 1 });
const multiplier = value => ({ key: 'multiplier', label: 'Multiplier', value, min: .1, max: 20, step: .1 });
const line = (key, label, color, values, extra = {}) => ({ key, label, color, values, ...extra });

export const INDICATORS = [
  { key: 'bollinger', label: 'Bollinger Bands', description: 'SMA of close ± population standard deviation.',
    fields: [period('length', 'Period', 20), multiplier(2)],
    engines: config => [bollingerEngine(config.length, config.multiplier)],
    series([b], config) {
      const name = `BB ${config.length}/${config.multiplier}`;
      return [line('bb-upper', `${name} upper`, '#79aee8', b.upper), line('bb-mid', `${name} basis`, '#79aee8', b.middle, { dash: [3,3] }), line('bb-lower', `${name} lower`, '#79aee8', b.lower)];
    } },
  { key: 'supertrend', label: 'Supertrend', description: 'Wilder ATR bands with separate up/down trend lines.',
    fields: [period('length', 'ATR period', 10), multiplier(3)],
    engines: config => [supertrendEngine(config.length, config.multiplier)],
    series([s], config) {
      const name = `ST ${config.length}/${config.multiplier}`;
      return [line('st-up', `${name} ↑`, '#26b99a', s.up, { width: 2 }), line('st-down', `${name} ↓`, '#e17178', s.down, { width: 2 })];
    } },
  { key: 'ema', label: 'Multiple EMA', description: 'Five independent close-price EMAs. Uncheck any line to hide it.', fields: [],
    engines: config => config.periods.flatMap((length, i) => config.lines[i] ? [Object.assign(emaEngine(length), { index: i, length })] : []),
    series(outputs, config, engines) { return outputs.map((out, n) => line(`ema-${engines[n].index}`, `EMA ${engines[n].length}`, EMA_COLORS[engines[n].index], out.values)); } },
  { key: 'vwap', label: 'VWAP', description: 'Session HLC3 × volume, reset at 09:15 IST. Uses loaded 1-minute candles.', fields: [],
    session: true },
  { key: 'donchian', label: 'Donchian Channel', description: 'Highest high / lowest low of the last N bars, including the current bar.',
    fields: [period('length', 'Period', 20)],
    engines: config => [donchianEngine(config.length)],
    series([d], config) {
      const name = `DC ${config.length}`;
      return [line('dc-upper', `${name} upper`, '#65bbb4', d.upper, { dash: [5,3] }), line('dc-mid', `${name} basis`, '#65bbb4', d.middle, { dash: [2,4] }), line('dc-lower', `${name} lower`, '#65bbb4', d.lower, { dash: [5,3] })];
    } },
];

export function defaultIndicatorSettings() {
  return Object.fromEntries(INDICATORS.map(study => [study.key, { enabled: false,
    ...Object.fromEntries(study.fields.map(field => [field.key, field.value])),
    ...(study.key === 'ema' ? { periods: [9,21,50,100,200], lines: [true,true,true,true,true] } : {}) }]));
}

function bounded(value, fallback, min, max, integer = false) {
  const number = Number(value);
  return value === '' || value === null || !finite(number) || number < min || number > max || integer && !Number.isInteger(number) ? fallback : number;
}
export function normalizeIndicatorSettings(input) {
  const result = defaultIndicatorSettings();
  for (const study of INDICATORS) {
    const supplied = input?.[study.key];
    if (!supplied || typeof supplied !== 'object') continue;
    const config = result[study.key]; config.enabled = supplied.enabled === true;
    for (const field of study.fields) config[field.key] = bounded(supplied[field.key], field.value, field.min, field.max, field.step === 1);
    if (study.key === 'ema') {
      config.periods = config.periods.map((value, i) => bounded(supplied.periods?.[i], value, 1, 1000, true));
      config.lines = config.lines.map((value, i) => typeof supplied.lines?.[i] === 'boolean' ? supplied.lines[i] : value);
    }
  }
  return result;
}

/**
 * Incremental indicator state for one chart. `update(points, changedFrom)` accepts the
 * index of the first candle that differs from the previous call; when only the forming
 * candle (or newly appended candles) changed, it resumes from the saved state.
 */
export function createIndicatorRunner(points, input, context = {}) {
  const config = normalizeIndicatorSettings(input), series = [], notes = [];
  const engines = [], vwapSeries = [];
  let frame = context.frame || '5m';
  for (const study of INDICATORS) {
    if (!config[study.key].enabled) continue;
    if (study.session) {
      const result = sessionVwap(points, context.minutes || points, frame);
      const vwap = line('vwap', 'Session VWAP', '#d388d7', result.values, { breakSession: true, width: 2 });
      series.push(vwap); vwapSeries.push(vwap); notes.push(...result.notes);
      continue;
    }
    const studyEngines = study.engines(config[study.key]);
    engines.push(...studyEngines);
    series.push(...study.series(studyEngines.map(engine => engine.outputs), config[study.key], studyEngines));
  }
  let current = points, checkpoint = null, checkpointIndex = 0;
  const advance = (from, to) => { for (const engine of engines) for (let i = from; i < to; i++) engine.step(current, i); };
  const save = index => { checkpoint = engines.map(engine => engine.save()); checkpointIndex = index; };
  // Engine state is closure-private; keep each engine's empty state to restart from index 0.
  const initial = engines.map(engine => engine.save());
  const full = () => {
    if (!engines.length) return;
    engines.forEach((engine, n) => engine.restore(initial[n]));
    const last = current.length - 1;
    if (last < 0) { for (const s of series) if (!s.breakSession) s.values.length = 0; save(0); return; }
    advance(0, last); save(last); advance(last, last + 1);
    for (const s of series) if (!s.breakSession) s.values.length = current.length;
  };
  full();
  return {
    studies: { series, notes },
    update(next, changedFrom = 0, nextContext = context) {
      frame = nextContext.frame || frame;
      const previous = current;
      current = next;
      if (engines.length) {
        const resumable = checkpoint && changedFrom >= checkpointIndex && next.length >= checkpointIndex &&
          previous.length >= checkpointIndex;
        if (!resumable) full();
        else {
          const last = next.length - 1;
          engines.forEach((engine, n) => engine.restore(checkpoint[n]));
          if (last >= checkpointIndex) { advance(checkpointIndex, last); save(last); advance(last, last + 1); }
          for (const s of series) if (!s.breakSession) s.values.length = next.length;
        }
      }
      for (const vwap of vwapSeries) {
        const minutes = nextContext.minutes || next;
        if (changedFrom <= 0 || !previous.length) {
          const result = sessionVwap(next, minutes, frame);
          vwap.values.length = 0; vwap.values.push(...result.values);
          notes.length = 0; notes.push(...result.notes);
        } else updateSessionVwap(vwap.values, next, minutes, frame);
      }
      return this.studies;
    },
  };
}

export function calculateIndicators(points, input, context = {}) {
  return createIndicatorRunner(points, input, context).studies;
}
