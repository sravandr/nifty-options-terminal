// Session OI for the current ATM and three strikes on each side, from saved chain summaries.
const finite = value => typeof value === 'number' && Number.isFinite(value);
const number = (value, digits = 0) => new Intl.NumberFormat('en-IN', {minimumFractionDigits: digits, maximumFractionDigits: digits}).format(value);
// K / L / Cr; en-IN's own compact notation writes thousands as "T".
export const compactOi = value => {
  const abs = Math.abs(value), sign = value < 0 ? '−' : '';
  return sign + (abs >= 1e7 ? `${number(abs / 1e7, 2)}Cr` : abs >= 1e5 ? `${number(abs / 1e5, 1)}L` : abs >= 1e3 ? `${number(abs / 1e3, 1)}K` : number(abs));
};
const signedOi = value => !finite(value) ? '—' : value === 0 ? '0' : `${value > 0 ? '+' : ''}${compactOi(value)}`;
const clock = seconds => new Date(seconds * 1000).toLocaleTimeString('en-IN', {timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false});
const GAP = 12 * 60;
const ITM = ['#c9a6f2', '#a27fd6', '#7d61b0'], OTM = ['#7cc0ee', '#559bcc', '#3f7aa6'], ATM_COLOR = '#e6b766';

/** Moneyness of a strike for one side: offset 0 is ATM; CE strikes below ATM and PE strikes above are ITM. */
export function moneyness(strike, atm, side, step) {
  const offset = Math.round((strike - atm) / (step || 1));
  if (offset === 0) return {tag: 'ATM', color: ATM_COLOR, distance: 0};
  const itm = side === 'CE' ? offset < 0 : offset > 0, distance = Math.abs(offset);
  return {tag: `${itm ? 'ITM' : 'OTM'} ${distance}`, color: (itm ? ITM : OTM)[Math.min(distance, 3) - 1], distance, itm};
}

/** One line per strike: OI (or change since the strike's first saved value) at each snapshot. */
export function strikeOiLines(data, side, mode = 'oi') {
  const strikes = data?.strikes || [], series = (data?.series || []).filter(point => finite(point?.time)).sort((a, b) => a.time - b.time);
  const column = side === 'CE' ? 0 : 1, atm = data?.atm;
  const steps = strikes.slice(1).map((strike, index) => strike - strikes[index]).filter(step => step > 0);
  const step = steps.length ? Math.min(...steps) : 1;
  return strikes.map((strike, index) => {
    const raw = series.map(point => {
      const pair = point.oi?.[index], value = Array.isArray(pair) ? Number(pair[column]) : NaN;
      return {time: point.time, value: Number.isFinite(value) ? value : null};
    });
    const first = raw.find(point => point.value !== null), last = [...raw].reverse().find(point => point.value !== null);
    const values = mode === 'change' && first ? raw.map(point => ({time: point.time, value: point.value === null ? null : point.value - first.value})) : raw;
    return {strike, ...moneyness(strike, atm, side, step), values,
      latest: last?.value ?? null, change: first && last ? last.value - first.value : null, since: first?.time ?? null};
  });
}

export function strikeOiChart(lines, {mode = 'oi', width = 620, height = 220, sessionStart = null, sessionEnd = null, side = 'CE'} = {}) {
  const points = lines.flatMap(line => line.values.filter(point => point.value !== null));
  if (!points.length) return '';
  const left = 58, right = 14, top = 12, bottom = 30;
  const values = points.map(point => point.value), times = lines.flatMap(line => line.values.map(point => point.time));
  const low = Math.min(...values, mode === 'change' ? 0 : Infinity), high = Math.max(...values, mode === 'change' ? 0 : -Infinity);
  const padding = (high - low || Math.abs(high) || 1) * .08, min = low - padding, max = high + padding;
  const start = finite(sessionStart) ? sessionStart : Math.min(...times);
  const end = finite(sessionEnd) && sessionEnd > start ? sessionEnd : Math.max(...times);
  const x = time => left + (time - start) / (end - start || 1) * (width - left - right);
  const y = value => top + (max - value) / (max - min) * (height - top - bottom);
  const grid = Array.from({length: 5}, (_, index) => {
    const value = min + (max - min) * index / 4, ordinate = y(value).toFixed(1);
    return `<line x1="${left}" x2="${width - right}" y1="${ordinate}" y2="${ordinate}" stroke="var(--line)"/><text x="${left - 7}" y="${(+ordinate + 3).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="9">${mode === 'change' ? signedOi(value) : compactOi(value)}</text>`;
  }).join('');
  const axis = Array.from({length: 7}, (_, index) => {
    const time = start + (end - start) * index / 6;
    return `<text x="${x(time).toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="var(--muted)" font-size="9">${clock(time)}</text>`;
  }).join('');
  const zero = mode === 'change' && min < 0 && max > 0 ? `<line x1="${left}" x2="${width - right}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}" stroke="var(--line-strong)" stroke-dasharray="4 4"/>` : '';
  // Far strikes first so the ATM line is drawn on top.
  const ordered = [...lines].sort((a, b) => b.distance - a.distance);
  const paths = ordered.map(line => {
    const segments = [];
    let current = [], previous = null;
    for (const point of line.values) {
      if (point.value === null || (previous && point.time - previous.time > GAP)) { if (current.length) segments.push(current); current = []; }
      if (point.value !== null) current.push([x(point.time), y(point.value)]);
      previous = point;
    }
    if (current.length) segments.push(current);
    const widthPx = line.distance === 0 ? 2.6 : 1.7;
    return `<g><title>${side} ${line.strike} · ${line.tag}</title>${segments.map(segment => segment.length > 1 ?
      `<path d="${segment.map(([a, b], index) => `${index ? 'L' : 'M'}${a.toFixed(1)} ${b.toFixed(1)}`).join(' ')}" fill="none" stroke="${line.color}" stroke-width="${widthPx}" stroke-linejoin="round" stroke-linecap="round"/>` :
      `<circle cx="${segment[0][0].toFixed(1)}" cy="${segment[0][1].toFixed(1)}" r="2.5" fill="${line.color}"/>`).join('')}</g>`;
  }).join('');
  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="${side} open interest by strike through the session" font-family="Segoe UI, Arial, sans-serif">${grid}${zero}${paths}${axis}</svg>`;
}

function legend(lines) {
  const rows = [...lines].sort((a, b) => b.strike - a.strike).map(line =>
    `<div class="strike-oi-row ${line.distance === 0 ? 'atm' : ''}"><i style="background:${line.color}"></i><b>${number(line.strike)}</b><span>${line.tag}</span><span>${finite(line.latest) ? compactOi(line.latest) : '—'}</span><span class="${finite(line.change) && line.change !== 0 ? (line.change > 0 ? 'positive' : 'negative') : ''}">${signedOi(line.change)}</span></div>`).join('');
  return `<div class="strike-oi-legend"><div class="strike-oi-row head"><i></i><b>STRIKE</b><span></span><span>OI</span><span>Δ SESSION</span></div>${rows}</div>`;
}

export function renderStrikeOiCard(cached, {live = true, mode = 'oi', width = 620} = {}) {
  const toggle = `<div class="segmented strike-oi-toggle" role="group" aria-label="OI display">${[['oi', 'Open interest'], ['change', 'Change since open']].map(([value, label]) =>
    `<button type="button" data-action="oi-strike-mode" data-value="${value}" class="${mode === value ? 'active' : ''}" aria-pressed="${mode === value}">${label}</button>`).join('')}</div>`;
  const head = `<div class="feature-head"><div><span class="eyebrow">SAVED CHAIN SNAPSHOTS</span><h2>OI by strike through the session</h2></div>${live ? toggle : ''}</div>`;
  if (!live) return `<section class="panel analytics-card strike-oi-card">${head}<div class="mini-empty">Available with FYERS chain snapshots.</div></section>`;
  const data = cached?.strikeOi, range = {mode, width, height: 220, sessionStart: cached?.sessionStart, sessionEnd: cached?.sessionEnd};
  const panel = side => {
    const lines = strikeOiLines(data, side, mode);
    const chart = strikeOiChart(lines, {...range, side});
    return `<div class="strike-oi-panel"><span class="strike-oi-title ${side === 'CE' ? 'call' : 'put'}">${side === 'CE' ? 'CALLS · CE' : 'PUTS · PE'} ${mode === 'change' ? 'OI CHANGE' : 'OI'}</span>${chart || '<div class="gex-session-empty">No saved values yet.</div>'}${lines.length ? legend(lines) : ''}</div>`;
  };
  const series = data?.series || [];
  const status = cached?.points && !data ? 'This collector predates the per-strike OI feed; restart it (python server/service.py) to load this chart.' : cached?.error ? `Session history unavailable: ${cached.error.replace(/[&<>"']/g, '')}.` : cached?.loading && !series.length ? 'Loading saved chain summaries…' :
    series.length ? `${series.length} snapshots · ${clock(series[0].time)}–${clock(series.at(-1).time)} IST.` : 'Waiting for saved chain snapshots.';
  const note = `${status} Strikes are the current ATM ${finite(data?.atm) ? number(data.atm) : ''} and three listed strikes each side, fixed for the whole session so each line is one contract; when ATM moves, the set re-centres on the next snapshot. Δ session = latest OI minus the strike's first saved OI today. Rising OI with a falling premium usually means writing; OI alone does not show direction. Gaps stay open where no snapshot was saved.`;
  return `<section class="panel analytics-card strike-oi-card">${head}<div class="strike-oi-panels">${panel('CE')}${panel('PE')}</div><p class="panel-note">${note}</p></section>`;
}
