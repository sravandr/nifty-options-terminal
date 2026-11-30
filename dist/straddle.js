// Rolling ATM straddle (ATM CE + PE premium, ATM re-picked each minute) against its session VWAP.
// Above VWAP, premiums are expanding: conditions favour option buyers. Below, they are decaying:
// conditions favour sellers. Data comes from /api/straddle (saved 1-minute candles).
import { fmt } from './data.js';

const finite = value => typeof value === 'number' && Number.isFinite(value);
const clock = seconds => new Date(seconds * 1000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const GAP = 5 * 60;
const COLORS = { straddle: '#77b8e7', vwap: '#e6b766', buyers: '#26b99a', sellers: '#e17178' };

/** Number of times the ATM strike changed through the session. */
export const atmChanges = points => (points || []).slice(1).filter((point, index) => point.atm !== points[index].atm).length;

/** Straddle and VWAP lines on a session time axis; the space between them is shaded by who it favours. */
export function straddleChart(points, { width = 760, height = 240, sessionStart = null, sessionEnd = null } = {}) {
  const rows = (points || []).filter(point => finite(point.time) && finite(point.straddle)).sort((a, b) => a.time - b.time);
  if (!rows.length) return '';
  const left = 58, right = 16, top = 14, bottom = 30;
  const values = rows.flatMap(point => [point.straddle, point.vwap].filter(finite));
  const low = Math.min(...values), high = Math.max(...values), padding = (high - low || Math.abs(high) || 1) * .08;
  const min = low - padding, max = high + padding;
  const start = finite(sessionStart) ? sessionStart : rows[0].time;
  const end = finite(sessionEnd) && sessionEnd > start ? sessionEnd : rows.at(-1).time;
  const x = time => left + (time - start) / (end - start || 1) * (width - left - right);
  const y = value => top + (max - value) / (max - min) * (height - top - bottom);
  const segments = [];
  for (const point of rows) {
    const previous = segments.at(-1)?.at(-1);
    if (!previous || point.time - previous.time > GAP) segments.push([]);
    segments.at(-1).push(point);
  }
  const line = (segment, key) => segment.filter(point => finite(point[key])).map((point, index) => `${index ? 'L' : 'M'}${x(point.time).toFixed(2)} ${y(point[key]).toFixed(2)}`).join(' ');
  // Shaded runs: close a polygon each time the straddle crosses its VWAP (at the interpolated crossing).
  const zones = [];
  for (const segment of segments) {
    let run = [], side = null;
    const flush = () => {
      if (run.length > 1) {
        const upper = run.map(([time, straddle]) => `${x(time).toFixed(2)} ${y(straddle).toFixed(2)}`);
        const lower = [...run].reverse().map(([time, , vwap]) => `${x(time).toFixed(2)} ${y(vwap).toFixed(2)}`);
        zones.push(`<path class="straddle-zone ${side}" d="M${upper.join(' L')} L${lower.join(' L')} Z" fill="${COLORS[side]}" fill-opacity=".22"/>`);
      }
      run = [];
    };
    let previous = null;
    for (const point of segment) {
      if (!finite(point.vwap)) { flush(); previous = null; side = null; continue; }
      const difference = point.straddle - point.vwap, current = difference > 0 ? 'buyers' : difference < 0 ? 'sellers' : side;
      if (previous && current && side && current !== side) {
        const before = previous.straddle - previous.vwap, share = before / (before - difference);
        const time = previous.time + (point.time - previous.time) * share, value = previous.vwap + (point.vwap - previous.vwap) * share;
        run.push([time, value, value]); flush(); run.push([time, value, value]);
      }
      side = current ?? side;
      run.push([point.time, point.straddle, point.vwap]);
      previous = point;
    }
    flush();
  }
  const grid = Array.from({ length: 5 }, (_, index) => {
    const value = min + (max - min) * index / 4, ordinate = y(value).toFixed(1);
    return `<line x1="${left}" x2="${width - right}" y1="${ordinate}" y2="${ordinate}" stroke="var(--line)"/><text x="${left - 7}" y="${(+ordinate + 3).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="9">${fmt(value, 1)}</text>`;
  }).join('');
  const axis = Array.from({ length: 7 }, (_, index) => {
    const time = start + (end - start) * index / 6;
    return `<text x="${x(time).toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="var(--muted)" font-size="9">${clock(time)}</text>`;
  }).join('');
  const lines = segments.map(segment => {
    const vwap = line(segment, 'vwap');
    return `${vwap ? `<path class="straddle-vwap" d="${vwap}" fill="none" stroke="${COLORS.vwap}" stroke-width="1.8" stroke-dasharray="5 3"/>` : ''}` +
      `<path class="straddle-line" d="${line(segment, 'straddle')}" fill="none" stroke="${COLORS.straddle}" stroke-width="2.2" stroke-linejoin="round"/>`;
  }).join('');
  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="Rolling ATM straddle and its VWAP through the session" font-family="Segoe UI, Arial, sans-serif">${grid}${zones.join('')}${lines}${axis}</svg>`;
}

/** The Analytics card. cached: {data, loading, error} from /api/straddle. */
export function renderStraddleCard(cached, { live = true, width = 760, height = 240, expanded = false, button = null } = {}) {
  const head = `<div class="feature-head"><div><span class="eyebrow">ROLLING ATM · 1-MINUTE</span><h2>ATM straddle vs VWAP</h2></div><div class="feature-tools"><span class="legend"><i style="background:${COLORS.straddle}"></i> Straddle <i style="background:${COLORS.vwap}"></i> VWAP <i style="background:${COLORS.buyers}"></i> Above: buyers <i style="background:${COLORS.sellers}"></i> Below: sellers</span>${button ?? `<button type="button" class="chart-icon panel-expand" data-action="expand-chart" data-id="straddle" aria-label="Expand ATM straddle vs VWAP" title="Expand panel"></button>`}</div></div>`;
  const wrap = body => `<section class="panel analytics-card straddle-card${expanded ? ' panel-expanded' : ''}"${expanded ? ` style="--expanded-chart-h:${height}px"` : ''}>${head}${body}</section>`;
  if (!live) return wrap('<div class="mini-empty">Available with FYERS data: built from saved 1-minute ATM option candles.</div>');
  const data = cached?.data, latest = data?.latest;
  if (!data) return wrap(`<div class="mini-empty">${cached?.error ? `Straddle unavailable: ${escapeHtml(cached.error)}` : 'Loading saved candles…'}</div>`);
  if (!latest) return wrap('<div class="mini-empty">No ATM straddle minutes saved for this session yet.</div>');
  const first = data.points[0], change = latest.straddle - first.straddle;
  const verdict = latest.side === 'above' ? ['buyers', `Above VWAP since ${clock(latest.since)} · premiums expanding, favours buyers`]
    : latest.side === 'below' ? ['sellers', `Below VWAP since ${clock(latest.since)} · premiums decaying, favours sellers`] : ['', 'At VWAP'];
  const kpis = `<div class="straddle-kpis"><span>Straddle <b>${fmt(latest.straddle)}</b></span><span>VWAP <b>${finite(latest.vwap) ? fmt(latest.vwap) : '—'}</b></span><span>ATM <b>${fmt(latest.atm, 0)}</b></span><span>Since ${clock(first.time)} <b class="${change > 0 ? 'positive' : change < 0 ? 'negative' : ''}">${change > 0 ? '+' : change < 0 ? '−' : ''}${fmt(Math.abs(change))}</b></span><span class="straddle-verdict ${verdict[0]}" title="${escapeHtml(data.method)}">${verdict[1]}</span></div>`;
  const chart = straddleChart(data.points, { width, height, sessionStart: data.sessionStart, sessionEnd: data.sessionEnd });
  return wrap(`${kpis}<div class="analytics-chart">${chart}</div><p class="panel-note">${escapeHtml(data.method)} The ATM strike changed ${atmChanges(data.points)} time${atmChanges(data.points) === 1 ? '' : 's'} this session; at each change the straddle can step by the difference between the two strikes' straddles. As of ${clock(latest.time)} IST.</p>`);
}
