import { compactAmount } from './data.js';

const finite = value => typeof value === 'number' && Number.isFinite(value);
const price = value => new Intl.NumberFormat('en-IN', {maximumFractionDigits: 1}).format(value);
const compact = value => new Intl.NumberFormat('en-IN', {notation: 'compact', maximumFractionDigits: 1}).format(value);
const time = seconds => new Date(seconds * 1000).toLocaleTimeString('en-IN',
  {timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false});
const colors = {callWall: '#39bea3', putWall: '#e07883', spot: '#77b8e7',
  flip: '#e6b766', netGex: '#5ccfc1', callGex: '#39bea3', putGex: '#e07883',
  straddle: '#77b8e7', atmIv: '#e6b766', pcr: '#bd94ee', maxPain: '#e07883',
  maxCeOi: '#e07883', maxPeOi: '#39bea3'};

/** Plot stored chain summaries. Missing values and long collection gaps stay visibly open. */
export function gexSessionChart(points, keys, {exposure = false, width = 900, height = 260,
  sessionStart = null, sessionEnd = null, digits = null} = {}) {
  const rows = (points || []).filter(row => finite(row.time)).sort((a, b) => a.time - b.time);
  const values = rows.flatMap(row => keys.map(key => row[key]).filter(finite));
  if (!rows.length || !values.length) return '';
  const left = 70, right = 20, top = 15, bottom = 36;
  const low = Math.min(...values, exposure ? 0 : Infinity);
  const high = Math.max(...values, exposure ? 0 : -Infinity);
  const padding = (high - low || Math.abs(high) || 1) * .08;
  const min = low - padding, max = high + padding;
  const start = finite(sessionStart) ? sessionStart : rows[0].time;
  const end = finite(sessionEnd) && sessionEnd > start ? sessionEnd : rows.at(-1).time;
  const x = timestamp => left + (timestamp - start) / (end - start || 1) * (width - left - right);
  const y = value => top + (max - value) / (max - min) * (height - top - bottom);
  const format = exposure ? compact : Number.isInteger(digits) ? value => new Intl.NumberFormat('en-IN',
    {minimumFractionDigits: digits, maximumFractionDigits: digits}).format(value) : price;
  const grids = Array.from({length: 5}, (_, index) => {
    const value = min + (max - min) * index / 4, ordinate = y(value);
    return `<line x1="${left}" x2="${width - right}" y1="${ordinate}" y2="${ordinate}" stroke="var(--line)"/>` +
      `<text x="${left - 8}" y="${ordinate + 3}" text-anchor="end" fill="var(--muted)" font-size="9">${format(value)}</text>`;
  }).join('');
  const times = Array.from({length: 7}, (_, index) => {
    const timestamp = start + (end - start) * index / 6, abscissa = x(timestamp);
    return `<text x="${abscissa}" y="${height - 8}" text-anchor="middle" fill="var(--muted)" font-size="9">${time(timestamp)}</text>`;
  }).join('');
  const zero = exposure && min < 0 && max > 0 ?
    `<line x1="${left}" x2="${width - right}" y1="${y(0)}" y2="${y(0)}" stroke="var(--line-strong)" stroke-dasharray="4 4"/>` : '';
  const lines = keys.map(key => {
    const paths = [];
    let current = [];
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index], previous = rows[index - 1];
      if (!finite(row[key]) || (previous && row.time - previous.time > 12 * 60)) {
        if (current.length) paths.push(current);
        current = [];
      }
      if (finite(row[key])) current.push([x(row.time), y(row[key])]);
    }
    if (current.length) paths.push(current);
    return paths.map(path => path.length > 1 ?
      `<path d="${path.map(([a, b], index) => `${index ? 'L' : 'M'}${a.toFixed(2)} ${b.toFixed(2)}`).join(' ')}" fill="none" stroke="${colors[key]}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>` :
      `<circle cx="${path[0][0]}" cy="${path[0][1]}" r="3" fill="${colors[key]}"/>`).join('');
  }).join('');
  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="${exposure ? 'Session gamma exposure' : 'Session GEX levels'} chart" font-family="Segoe UI, Arial, sans-serif">${grids}${zero}${lines}${times}</svg>`;
}

let netGammaId = 0;
const GAP = 12 * 60;
/**
 * Net GEX through the session on its own scale: the area above zero in green (modeled positive
 * gamma), below zero in red (negative gamma). Gaps over 12 minutes between snapshots stay open.
 * Returns {svg, latest: {time, value}}.
 */
export function netGammaChart(points, {width = 900, height = 220, sessionStart = null, sessionEnd = null} = {}) {
  const rows = (points || []).filter(row => finite(row.time) && finite(row.netGex)).sort((a, b) => a.time - b.time);
  if (!rows.length) return {svg: '', latest: null};
  const left = 70, right = 20, top = 15, bottom = 36;
  const values = rows.map(row => row.netGex);
  const low = Math.min(0, ...values), high = Math.max(0, ...values);
  const padding = (high - low || Math.abs(high) || 1) * .1, min = low - padding, max = high + padding;
  const start = finite(sessionStart) ? sessionStart : rows[0].time;
  const end = finite(sessionEnd) && sessionEnd > start ? sessionEnd : rows.at(-1).time;
  const x = timestamp => left + (timestamp - start) / (end - start || 1) * (width - left - right);
  const y = value => top + (max - value) / (max - min) * (height - top - bottom);
  const zero = y(0), id = `net-gamma-${++netGammaId}`;
  const segments = [];
  for (const row of rows) {
    const previous = segments.at(-1)?.at(-1);
    if (!previous || row.time - previous.time > GAP) segments.push([]);
    segments.at(-1).push(row);
  }
  const grids = Array.from({length: 5}, (_, index) => {
    const value = min + (max - min) * index / 4, ordinate = y(value).toFixed(1);
    return `<line x1="${left}" x2="${width - right}" y1="${ordinate}" y2="${ordinate}" stroke="var(--line)"/>` +
      `<text x="${left - 8}" y="${(+ordinate + 3).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="9">${compactAmount(value)}</text>`;
  }).join('');
  const times = Array.from({length: 7}, (_, index) => {
    const timestamp = start + (end - start) * index / 6;
    return `<text x="${x(timestamp).toFixed(1)}" y="${height - 8}" text-anchor="middle" fill="var(--muted)" font-size="9">${time(timestamp)}</text>`;
  }).join('');
  const shapes = segments.map(segment => {
    const line = segment.map((row, index) => `${index ? 'L' : 'M'}${x(row.time).toFixed(2)} ${y(row.netGex).toFixed(2)}`).join(' ');
    if (segment.length === 1) {
      const row = segment[0];
      return `<circle cx="${x(row.time).toFixed(2)}" cy="${y(row.netGex).toFixed(2)}" r="3" fill="${row.netGex >= 0 ? '#26b99a' : '#e17178'}"/>`;
    }
    const area = `${line} L${x(segment.at(-1).time).toFixed(2)} ${zero.toFixed(2)} L${x(segment[0].time).toFixed(2)} ${zero.toFixed(2)} Z`;
    return `<path d="${area}" fill="#26b99a" fill-opacity=".28" clip-path="url(#${id}-above)"/>` +
      `<path d="${area}" fill="#e17178" fill-opacity=".28" clip-path="url(#${id}-below)"/>` +
      // The line itself turns red where net gamma is below zero.
      `<path class="net-gamma-line positive" d="${line}" fill="none" stroke="#26b99a" stroke-width="2" stroke-linejoin="round" clip-path="url(#${id}-above)"/>` +
      `<path class="net-gamma-line negative" d="${line}" fill="none" stroke="#e17178" stroke-width="2" stroke-linejoin="round" clip-path="url(#${id}-below)"/>`;
  }).join('');
  const clips = `<defs><clipPath id="${id}-above"><rect x="0" y="0" width="${width}" height="${zero.toFixed(2)}"/></clipPath>` +
    `<clipPath id="${id}-below"><rect x="0" y="${zero.toFixed(2)}" width="${width}" height="${(height - zero).toFixed(2)}"/></clipPath></defs>`;
  const axis = `<line x1="${left}" x2="${width - right}" y1="${zero.toFixed(1)}" y2="${zero.toFixed(1)}" stroke="var(--line-strong)" stroke-dasharray="4 4"/>`;
  const last = rows.at(-1);
  return {svg: `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="Net gamma exposure through the session" font-family="Segoe UI, Arial, sans-serif">${clips}${grids}${shapes}${axis}${times}</svg>`,
    latest: {time: last.time, value: last.netGex}};
}

/** The x coordinates use the actual modeled price samples, including the final one. */
export function gammaCurveChart(curve, {flip = null, spot = null, width = 620, height = 310} = {}) {
  const rows = (curve || []).filter(point => finite(point.spot) && finite(point.net));
  if (rows.length < 2) return {svg: '', high: null, low: null};
  const high = rows.reduce((best, point) => point.net > best.net ? point : best, rows[0]);
  const low = rows.reduce((best, point) => point.net < best.net ? point : best, rows[0]);
  const left = 54, right = 18, top = 24, bottom = 38;
  const minX = Math.min(...rows.map(point => point.spot)), maxX = Math.max(...rows.map(point => point.spot));
  const minY = Math.min(0, ...rows.map(point => point.net));
  const maxY = Math.max(0, ...rows.map(point => point.net));
  const padY = (maxY - minY || 1) * .08;
  const x = value => left + (value - minX) / (maxX - minX || 1) * (width - left - right);
  const y = value => top + (maxY + padY - value) / (maxY - minY + 2 * padY) * (height - top - bottom);
  const horizontal = Array.from({length: 5}, (_, index) => {
    const value = minY + (maxY - minY) * index / 4;
    return `<line x1="${left}" x2="${width - right}" y1="${y(value)}" y2="${y(value)}" stroke="var(--line)"/>` +
      `<text x="${left - 7}" y="${y(value) + 3}" text-anchor="end" fill="var(--muted)" font-size="8">${compact(value)}</text>`;
  }).join('');
  const ticks = Array.from({length: 7}, (_, index) => {
    const value = minX + (maxX - minX) * index / 6, abscissa = x(value);
    return `<line x1="${abscissa}" x2="${abscissa}" y1="${height - bottom}" y2="${height - bottom + 4}" stroke="var(--muted)"/>` +
      `<text x="${abscissa}" y="${height - 9}" text-anchor="middle" fill="var(--muted)" font-size="8">${price(value)}</text>`;
  }).join('');
  const path = rows.map((point, index) => `${index ? 'L' : 'M'}${x(point.spot).toFixed(2)} ${y(point.net).toFixed(2)}`).join(' ');
  const markers = [['High', high, '#39bea3'], ['Low', low, '#e07883']].map(([label, point, color]) =>
    `<circle cx="${x(point.spot)}" cy="${y(point.net)}" r="4" fill="${color}"><title>${label}: ${price(point.spot)} · ${compact(point.net)}</title></circle>`).join('');
  const flipMark = finite(flip) && flip >= minX && flip <= maxX ?
    `<line x1="${x(flip)}" x2="${x(flip)}" y1="${top}" y2="${height - bottom}" stroke="${colors.flip}" stroke-dasharray="5 4"><title>GEX flip ${price(flip)}</title></line>` : '';
  const spotMark = finite(spot) && spot >= minX && spot <= maxX ?
    `<line x1="${x(spot)}" x2="${x(spot)}" y1="${top}" y2="${height - bottom}" stroke="${colors.spot}" stroke-dasharray="3 5"><title>Spot ${price(spot)}</title></line>` : '';
  return {svg: `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" role="img" aria-label="Modeled gamma exposure by hypothetical spot price" font-family="Segoe UI, Arial, sans-serif">${horizontal}<line x1="${left}" x2="${width - right}" y1="${y(0)}" y2="${y(0)}" stroke="var(--line-strong)"/>${flipMark}${spotMark}<path d="${path}" fill="none" stroke="#5ccfc1" stroke-width="2.5" stroke-linejoin="round"/>${markers}${ticks}</svg>`, high, low};
}
