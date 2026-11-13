// Options tape: ATM ±5 strikes × time. One row per strike with CE volume drawn up from the
// centre line and PE volume drawn down; colour is the bucket's premium direction and an amber
// cap marks a volume spike. LTP / Chg / Chg% show the same grid as tinted numbers.
import { fmt, marketStatus } from './data.js';

const STORAGE_KEY = 'terminal-tape-v1';
const OPTIONS = {
  tf: [['5', '5m'], ['15', '15m']],
  spot: [['on', 'Spot'], ['off', 'Spot']],
  show: [['both', 'Both'], ['ce', 'CE'], ['pe', 'PE']],
  display: [['ribbon', 'Ribbons'], ['bubble', 'Bubbles'], ['ltp', 'LTP'], ['chg', 'Chg'], ['chgp', 'Chg%']],
  density: [['compact', 'Compact'], ['medium', 'Medium']],
};
const DEFAULTS = { tf: '5', spot: 'on', show: 'both', display: 'ribbon', density: 'compact' };
const REFRESH_MS = 15000;
const FETCH_TIMEOUT_MS = 20000;
const FETCH_RETRIES = 2;
const F = { open: 0, high: 1, low: 2, close: 3, volume: 4, vwap: 5, change: 6, oi: 7, oiChange: 8, spike: 9, setup: 10 };
// A "broad spike" bucket: at least this share of the visible contracts (and at least 3) spiked together.
export const BROAD_SHARE = .3, BROAD_MIN = 3;
const SETUPS = { LB: 'Long build-up', SB: 'Short build-up', SC: 'Short covering', LU: 'Long unwinding' };

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const finite = value => typeof value === 'number' && Number.isFinite(value);
// Cached formatters: building an Intl formatter per cell (toLocaleString) made text modes ~10× slower.
const formatters = [0, 1, 2].map(digits => new Intl.NumberFormat('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits }));
const num = (value, digits = 2) => formatters[digits].format(value);
export function amount(value) {
  if (!finite(value)) return '—';
  const abs = Math.abs(value), sign = value < 0 ? '−' : '';
  return abs >= 1e7 ? `${sign}${fmt(abs / 1e7, 2)}Cr` : abs >= 1e5 ? `${sign}${fmt(abs / 1e5, 1)}L` : abs >= 1e3 ? `${sign}${fmt(abs / 1e3, 1)}K` : `${sign}${fmt(abs, 0)}`;
}
const clockFormat = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const clockText = seconds => clockFormat.format(seconds * 1000);
const clock = seconds => new Date(seconds * 1000).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });

function readSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) =>
      [key, OPTIONS[key].some(([option]) => option === saved[key]) ? saved[key] : value]));
  } catch { return { ...DEFAULTS }; }
}
let settings = readSettings();
export const tapeSettings = () => ({ ...settings });
export function setTapeSettings(patch) {
  for (const [key, value] of Object.entries(patch || {})) if (OPTIONS[key]?.some(([option]) => option === value)) settings[key] = value;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); } catch {}
  return tapeSettings();
}

const cache = new Map();
// date: null follows the latest session (live); an ISO date shows that saved past session.
const mounted = { expiry: null, date: null, panel: null, follow: true, scrollLeft: 0, hover: null };
const cacheKey = (expiry, tf, date = null) => `${expiry}|${tf}|${date || 'latest'}`;
const datesByExpiry = new Map();
const dayFormat = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', weekday: 'short', day: '2-digit', month: 'short' });
const dayLabel = iso => dayFormat.format(new Date(`${iso}T00:00:00Z`));

/** Change versus the previous bucket's close, as a percentage of that close. */
export function changePercent(cell) {
  const close = cell?.[F.close], change = cell?.[F.change];
  return finite(close) && finite(change) && close - change > 0 ? change / (close - change) * 100 : null;
}

/** Bucket volume relative to the average of the contract's previous (up to 20) traded buckets. */
export function volumeMultiple(cells, index) {
  const cell = cells?.[index];
  if (!cell || !(cell[F.volume] > 0)) return null;
  const prior = cells.slice(0, index).filter(item => item && item[F.volume] > 0).slice(-20).map(item => item[F.volume]);
  return prior.length >= 5 ? cell[F.volume] / (prior.reduce((sum, value) => sum + value, 0) / prior.length) : null;
}

export function renderTapeSection(expiry) {
  const live = !!marketStatus()?.chain;
  const controls = Object.entries(OPTIONS).map(([key, options]) => key === 'spot'
    ? `<div class="segmented tape-segment" role="group" aria-label="Spot row"><button type="button" data-tape-key="spot" data-tape-value="${settings.spot === 'on' ? 'off' : 'on'}" class="${settings.spot === 'on' ? 'active' : ''}" aria-pressed="${settings.spot === 'on'}" title="Show NIFTY spot for each bucket">Spot</button></div>`
    : `<div class="segmented tape-segment" role="group" aria-label="Tape ${key}">${options.map(([value, label]) =>
      `<button type="button" data-tape-key="${key}" data-tape-value="${value}" class="${settings[key] === value ? 'active' : ''}" aria-pressed="${settings[key] === value}">${label}</button>`).join('')}</div>`).join('');
  const legend = settings.display === 'ribbon' || settings.display === 'bubble'
    ? `<span class="tape-legend"><i class="up"></i>premium up <i class="down"></i>premium down <i class="spike${settings.display === 'bubble' ? ' ring' : ''}"></i>volume spike <i class="spike broad"></i>broad spike (≥30% of ATM ±10 contracts) · ${settings.display === 'bubble'
      ? `bubble area = volume${settings.show === 'both' ? ' · CE top, PE bottom of each strike' : ''}`
      : settings.show === 'both' ? 'CE volume above the line, PE below' : `${settings.show.toUpperCase()} volume`}</span>`
    : `<span class="tape-legend">${settings.show === 'both' ? 'CE top · PE bottom of each strike' : settings.show.toUpperCase()} · tint = change vs previous bucket</span>`;
  const body = live
    ? `<div class="tape-body"><canvas class="tape-labels" aria-hidden="true"></canvas><div class="tape-scroll"><canvas class="tape-canvas" role="img" aria-label="Options tape for ${escapeHtml(expiry)}: strikes by time"></canvas></div><div class="tape-tip" hidden></div></div>`
    : '<div class="mini-empty">Available with FYERS data: the tape is built from saved 1-minute option candles and chain snapshots.</div>';
  return `<section class="panel tape-panel" data-expiry="${escapeHtml(expiry)}"><div class="tape-head"><div><span class="eyebrow">STRIKE × TIME · ATM ±5 · SPIKES ACROSS ±10</span><h2>Options tape</h2></div><div class="tape-session"><span class="tape-nav" role="group" aria-label="Tape session"><button type="button" data-tape-nav="prev" aria-label="Previous session" disabled>‹</button><b class="tape-date">—</b><button type="button" data-tape-nav="next" aria-label="Next session" disabled>›</button><button type="button" data-tape-nav="today" class="tape-today" disabled>Today</button></span><span class="tape-status"></span></div></div><div class="tape-subhead">${legend}<div class="tape-controls">${controls}</div></div>${body}<p class="panel-note tape-note">Premium direction is the option's own: a rising PE premium usually means NIFTY fell. Spike = bucket volume ≥ 2× the contract's average of its previous 20 traded buckets; a broad spike counts ATM ±10 strikes, including ones not shown. OI and setups use the latest 3-minute chain snapshot in each bucket; heuristics, not signals.</p></section>`;
}

function colors() {
  const light = document.documentElement?.dataset?.theme === 'light';
  return { bg: light ? '#ffffff' : '#101a21', grid: light ? '#e8edf1' : '#1f2d35', line: light ? '#cfd9df' : '#2c3d47',
    text: light ? '#5d717e' : '#879aa7', strong: light ? '#1d2a33' : '#d9e3e8', up: '#26b99a', down: '#e17178', flat: '#7d8f9b',
    spike: '#e6b766', atm: light ? 'rgba(40,125,167,.08)' : 'rgba(92,207,193,.07)', live: light ? 'rgba(230,183,102,.12)' : 'rgba(230,183,102,.08)',
    hover: light ? 'rgba(0,0,0,.05)' : 'rgba(255,255,255,.05)' };
}

function geometry(data, panel) {
  const medium = settings.density === 'medium', both = settings.show === 'both';
  const bubble = settings.display === 'bubble', text = settings.display !== 'ribbon' && !bubble;
  const rowH = (both ? 34 : text ? 22 : 26) * (medium ? 1.35 : 1);
  const minCol = text ? (medium ? 62 : 52) : bubble ? (medium ? 26 : 18) : (medium ? 22 : 14);
  const scroll = panel.querySelector('.tape-scroll');
  const available = Math.max(200, scroll.clientWidth || 800);
  const colW = Math.max(minCol, available / data.columns);
  const spotH = settings.spot === 'on' && Array.isArray(data.spot) ? (medium ? 34 : 26) : 0;
  return { rowH, colW, header: 22, spotH, width: Math.max(available, Math.ceil(colW * data.columns)), height: 22 + spotH + rowH * data.rows.length + 2, both, text, bubble };
}

function sides() { return settings.show === 'both' ? ['ce', 'pe'] : [settings.show]; }

function prepare(canvas, width, height) {
  const dpr = window.devicePixelRatio || 1;
  canvas.style.width = `${width}px`; canvas.style.height = `${height}px`;
  const w = Math.round(width * dpr), h = Math.round(height * dpr);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

export function drawTape(panel, data) {
  const grid = panel.querySelector('.tape-canvas'), labels = panel.querySelector('.tape-labels');
  if (!grid || !labels || !data?.rows?.length) return;
  const g = geometry(data, panel), c = colors(), span = data.minutes * 60;
  const rows = [...data.rows].reverse(); // highest strike on top, like a price axis
  const ctx = prepare(grid, g.width, g.height);
  ctx.fillStyle = c.bg; ctx.fillRect(0, 0, g.width, g.height);
  const broad = broadSpikes(data, sides());
  // Broad-spike columns: amber band through the grid and a marker under the time label.
  for (const [i] of broad) {
    ctx.globalAlpha = .13; ctx.fillStyle = c.spike; ctx.fillRect(i * g.colW, g.header, g.colW, g.height - g.header);
    ctx.globalAlpha = 1; ctx.fillRect(i * g.colW + 1, g.header - 3, g.colW - 2, 3);
  }
  // Time header and hourly guides.
  ctx.font = '600 10px Segoe UI, Arial'; ctx.fillStyle = c.text; ctx.textAlign = 'center';
  const every = Math.max(1, Math.ceil(44 / g.colW));
  for (let i = 0; i < data.columns; i++) {
    const t = data.sessionStart + i * span, x = i * g.colW;
    const minute = Math.round((t - data.sessionStart) / 60) + 555;
    if ((minute - 555) % 60 === 0 && i) { ctx.fillStyle = c.line; ctx.fillRect(Math.round(x), g.header, 1, g.height - g.header); ctx.fillStyle = c.text; }
    if (broad.has(i)) { ctx.font = '800 10px Segoe UI, Arial'; ctx.fillStyle = c.spike; ctx.fillText(clockText(t), x + g.colW / 2, 15); ctx.font = '600 10px Segoe UI, Arial'; ctx.fillStyle = c.text; }
    else if (i % every === 0 && ![...broad.keys()].some(j => Math.abs(j - i) * g.colW < 40)) ctx.fillText(clockText(t), x + g.colW / 2, 15);
  }
  const now = Date.now() / 1000, liveIndex = !data.past && marketStatus()?.market === 'open' ? Math.floor((now - data.sessionStart) / span) : -1;
  if (liveIndex >= 0 && liveIndex < data.columns) { ctx.fillStyle = c.live; ctx.fillRect(liveIndex * g.colW, g.header, g.colW, g.height - g.header); }
  if (mounted.hover && mounted.hover.panel === panel) { ctx.fillStyle = c.hover; ctx.fillRect(mounted.hover.col * g.colW, g.header, g.colW, g.height - g.header); }
  // Volume scale shared by every row and side (square-root so quiet strikes stay visible).
  let maxVolume = 0;
  for (const row of rows) for (const side of sides()) for (const cell of row[side].cells) if (cell && cell[F.volume] > maxVolume) maxVolume = cell[F.volume];
  if (g.spotH) drawSpotRow(ctx, data, g, c);
  rows.forEach((row, r) => {
    const top = g.header + g.spotH + r * g.rowH;
    if (row.strike === data.atm) { ctx.fillStyle = c.atm; ctx.fillRect(0, top, g.width, g.rowH); }
    ctx.fillStyle = c.grid; ctx.fillRect(0, top + g.rowH - 1, g.width, 1);
    const mid = top + g.rowH / 2;
    if (g.both && !g.text && !g.bubble) { ctx.fillStyle = c.line; ctx.fillRect(0, Math.round(mid), g.width, 1); }
    for (const side of sides()) {
      const cells = row[side].cells, upward = side === 'ce' || !g.both;
      const base = g.both ? mid : top + g.rowH - 3, room = (g.both ? g.rowH / 2 : g.rowH - 2) - 3;
      cells.forEach((cell, i) => {
        if (!cell) return;
        const x = i * g.colW, direction = cell[F.close] - cell[F.open];
        const color = direction > 0 ? c.up : direction < 0 ? c.down : c.flat;
        if (g.text) {
          const pct = changePercent(cell), cellTop = g.both ? (side === 'ce' ? top : mid) : top, cellH = g.both ? g.rowH / 2 : g.rowH;
          if (finite(pct) && pct !== 0) { ctx.globalAlpha = Math.min(.42, .08 + Math.abs(pct) / 25); ctx.fillStyle = pct > 0 ? c.up : c.down; ctx.fillRect(x + 1, cellTop + 1, g.colW - 2, cellH - 2); ctx.globalAlpha = 1; }
          const value = settings.display === 'ltp' ? num(cell[F.close], 2) : settings.display === 'chg'
            ? (finite(cell[F.change]) ? `${cell[F.change] > 0 ? '+' : ''}${num(cell[F.change], 2)}` : '—')
            : (finite(pct) ? `${pct > 0 ? '+' : ''}${num(pct, 1)}%` : '—');
          const font = cell[F.spike] ? '700 10px Segoe UI, Arial' : '500 10px Segoe UI, Arial';
          ctx.fillStyle = cell[F.spike] ? c.spike : c.strong; if (ctx.font !== font) ctx.font = font; ctx.textAlign = 'center';
          ctx.fillText(value, x + g.colW / 2, cellTop + cellH / 2 + 3.5);
          return;
        }
        const volume = cell[F.volume];
        if (g.bubble) {
          // Area ∝ volume: radius scales with the square root of the volume share.
          const cy = g.both ? (side === 'ce' ? top + g.rowH / 4 : mid + g.rowH / 4) : mid;
          const maxR = Math.max(2, Math.min(g.colW / 2, g.both ? g.rowH / 4 : g.rowH / 2) - 1.5);
          const radius = volume > 0 && maxVolume > 0 ? Math.max(1.5, Math.sqrt(volume / maxVolume) * maxR) : 1;
          const cx = x + g.colW / 2;
          ctx.globalAlpha = volume > 0 ? .88 : .4; ctx.fillStyle = color;
          ctx.beginPath(); ctx.arc(cx, cy, radius, 0, Math.PI * 2); ctx.fill();
          ctx.globalAlpha = 1;
          if (cell[F.spike]) { ctx.strokeStyle = c.spike; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.arc(cx, cy, radius + 2, 0, Math.PI * 2); ctx.stroke(); }
          return;
        }
        if (!(volume > 0) || !(maxVolume > 0)) { ctx.fillStyle = color; ctx.globalAlpha = .5; ctx.fillRect(x + g.colW * .3, upward ? base - 1 : base, g.colW * .4, 1); ctx.globalAlpha = 1; return; }
        const height = Math.max(1.5, Math.sqrt(volume / maxVolume) * room), barW = Math.max(2, g.colW * .62), left = x + (g.colW - barW) / 2;
        ctx.globalAlpha = .88; ctx.fillStyle = color;
        ctx.fillRect(left, upward ? base - height : base + 1, barW, height);
        ctx.globalAlpha = 1;
        if (cell[F.spike]) { ctx.fillStyle = c.spike; ctx.fillRect(left - 1, upward ? base - height - 3 : base + 1 + height, barW + 2, 2.5); }
      });
    }
  });
  // Fixed strike labels.
  const lctx = prepare(labels, 74, g.height);
  lctx.fillStyle = c.bg; lctx.fillRect(0, 0, 74, g.height);
  lctx.font = '800 9px Segoe UI, Arial'; lctx.fillStyle = c.text; lctx.textAlign = 'left'; lctx.fillText('STRIKE', 8, 15);
  if (g.spotH) {
    lctx.fillStyle = c.line; lctx.fillRect(0, g.header + g.spotH - 1, 74, 1);
  }
  rows.forEach((row, r) => {
    const top = g.header + g.spotH + r * g.rowH, mid = top + g.rowH / 2, atm = row.strike === data.atm;
    if (atm) { lctx.fillStyle = c.atm; lctx.fillRect(0, top, 74, g.rowH); }
    lctx.fillStyle = c.grid; lctx.fillRect(0, top + g.rowH - 1, 74, 1);
    lctx.font = `${atm ? 800 : 600} 11px Segoe UI, Arial`; lctx.fillStyle = atm ? '#5ccfc1' : c.strong; lctx.textAlign = 'left';
    lctx.fillText(fmt(row.strike, 0), 8, mid + 4);
    if (g.both) { lctx.font = '700 8px Segoe UI, Arial'; lctx.fillStyle = c.up; lctx.textAlign = 'right'; lctx.fillText('CE', 70, mid - 4); lctx.fillStyle = c.down; lctx.fillText('PE', 70, mid + 10); }
    if (atm) { lctx.font = '800 7px Segoe UI, Arial'; lctx.fillStyle = '#5ccfc1'; lctx.textAlign = 'left'; lctx.fillText('ATM', 8, mid + 13); }
  });
  panel.__tapeGeometry = { ...g, rows, broad };
}

/** Columns where many visible contracts spiked together: Map(column → {count, total}). */
export function broadSpikes(data, visibleSides = ['ce', 'pe']) {
  const result = new Map(), wide = data?.broad;
  for (let i = 0; i < (data?.columns || 0); i++) {
    let count = 0, total = 0;
    // The server counts ATM ±10 strikes (rows shown are ±5), so a shift of the visible window
    // does not flip a column; older payloads fall back to the visible rows.
    if (wide) for (const side of visibleSides) { count += wide[side]?.spikes?.[i] || 0; total += wide[side]?.traded?.[i] || 0; }
    else for (const row of data.rows) for (const side of visibleSides) {
      const cell = row[side]?.cells?.[i];
      if (!cell) continue;
      total++;
      if (cell[F.spike]) count++;
    }
    if (count >= BROAD_MIN && count >= total * BROAD_SHARE) result.set(i, { count, total });
  }
  return result;
}

/** Spot row: each bucket's close as a fixed-size number (no shared price scale, so nothing
 * shrinks as the session range widens). Narrow columns use a smaller font, then drop the
 * thousands separator, then label every n-th bucket; hover still shows every bucket. */
function drawSpotRow(ctx, data, g, c) {
  const top = g.header, h = g.spotH, cells = data.spot;
  ctx.fillStyle = c.line; ctx.fillRect(0, top + h - 1, g.width, 1);
  let widest = 0;
  for (const cell of cells) if (cell && finite(cell[3]) && cell[3] > widest) widest = cell[3];
  if (!widest) return;
  const styles = [['600 10px Segoe UI, Arial', true], ['600 9px Segoe UI, Arial', true], ['600 9px Segoe UI, Arial', false]];
  const text = (value, grouped) => grouped ? num(value, 0) : String(Math.round(value));
  let font, grouped, width;
  for ([font, grouped] of styles) {
    ctx.font = font; width = ctx.measureText(text(widest, grouped)).width;
    if (width <= g.colW - 3) break;
  }
  const every = width <= g.colW - 3 ? 1 : Math.ceil((width + 6) / g.colW);
  ctx.textAlign = 'center';
  cells.forEach((cell, i) => {
    if (!cell || !finite(cell[3]) || i % every) return;
    ctx.fillStyle = !finite(cell[4]) || cell[4] === 0 ? c.strong : cell[4] > 0 ? c.up : c.down;
    ctx.fillText(text(cell[3], grouped), i * g.colW + g.colW / 2, top + h / 2 + 3.5);
  });
}

function spotCard(data, col, broad) {
  const cell = data.spot?.[col], start = data.sessionStart + col * data.minutes * 60;
  const head = `NIFTY spot · ${clock(start)}–${clock(start + data.minutes * 60)}`;
  if (!cell) return `<strong>${head}</strong><span>No spot candles saved in this bucket.</span>`;
  const line = (label, value, tone = '') => `<span><em>${label}</em><b class="${tone}">${value}</b></span>`;
  const change = cell[4], tone = !finite(change) || change === 0 ? '' : change > 0 ? 'positive' : 'negative';
  return `<strong>${head}</strong>` +
    line('Close', `${fmt(cell[3], 2)}${finite(change) ? ` (${change > 0 ? '+' : ''}${fmt(change, 2)})` : ''}`, tone) +
    line('Open', fmt(cell[0], 2)) + line('High / Low', `${fmt(cell[1], 2)} / ${fmt(cell[2], 2)}`) +
    (broad ? line('Broad spike', `${broad.count} of ${broad.total} contracts`, 'spike') : '');
}

function hoverCard(data, row, side, col, broad) {
  const cell = row[side].cells[col];
  const start = data.sessionStart + col * data.minutes * 60, head = `${fmt(row.strike, 0)} ${side.toUpperCase()} · ${clock(start)}–${clock(start + data.minutes * 60)}`;
  if (!cell) return `<strong>${head}</strong><span>No trades saved in this bucket.</span>${broad ? `<span><em>Broad spike</em><b class="spike">${broad.count} of ${broad.total} contracts</b></span>` : ''}`;
  const pct = changePercent(cell), multiple = volumeMultiple(row[side].cells, col), vwap = cell[F.vwap];
  const line = (label, value, tone = '') => `<span><em>${label}</em><b class="${tone}">${value}</b></span>`;
  const tone = value => !finite(value) || value === 0 ? '' : value > 0 ? 'positive' : 'negative';
  return `<strong>${head}</strong>` +
    line('Close', `₹${fmt(cell[F.close], 2)} ${finite(cell[F.change]) ? `(${cell[F.change] > 0 ? '+' : ''}${fmt(cell[F.change], 2)}${finite(pct) ? `, ${pct > 0 ? '+' : ''}${fmt(pct, 1)}%` : ''})` : ''}`, tone(cell[F.change])) +
    line('High / Low', `${fmt(cell[F.high], 2)} / ${fmt(cell[F.low], 2)}`) +
    line('Volume', `${amount(cell[F.volume])}${finite(multiple) ? ` · ${fmt(multiple, 1)}× avg` : ''}${cell[F.spike] ? ' · spike' : ''}`, cell[F.spike] ? 'spike' : '') +
    line('VWAP', finite(vwap) ? `${fmt(vwap, 2)} · ${cell[F.close] >= vwap ? 'above' : 'below'}` : '—', finite(vwap) ? (cell[F.close] >= vwap ? 'positive' : 'negative') : '') +
    line('OI', `${amount(cell[F.oi])}${finite(cell[F.oiChange]) ? ` · Δ ${cell[F.oiChange] > 0 ? '+' : ''}${amount(cell[F.oiChange])}` : ''}`, tone(cell[F.oiChange])) +
    line('Setup', cell[F.setup] ? SETUPS[cell[F.setup]] : '—') +
    (broad ? line('Broad spike', `${broad.count} of ${broad.total} contracts`, 'spike') : '');
}

function bind(panel) {
  if (panel.__tapeBound) return;
  panel.__tapeBound = true;
  panel.addEventListener('click', event => {
    const nav = event.target.closest?.('[data-tape-nav]');
    if (nav) { navigate(nav.dataset.tapeNav); return; }
    const button = event.target.closest?.('[data-tape-key]');
    if (!button) return;
    setTapeSettings({ [button.dataset.tapeKey]: button.dataset.tapeValue });
    const fresh = renderTapeSection(mounted.expiry);
    panel.outerHTML = fresh;
    setupTape(mounted.expiry);
  });
  const scroll = panel.querySelector('.tape-scroll'), grid = panel.querySelector('.tape-canvas'), tip = panel.querySelector('.tape-tip');
  if (!scroll || !grid || !tip) return;
  if (typeof ResizeObserver === 'function') {
    let width = scroll.clientWidth;
    new ResizeObserver(() => {
      if (scroll.clientWidth === width || !panel.isConnected) return;
      width = scroll.clientWidth;
      const data = cache.get(cacheKey(mounted.expiry, settings.tf, mounted.date))?.data;
      if (data) drawTape(panel, data);
    }).observe(scroll);
  }
  scroll.addEventListener('scroll', () => {
    mounted.scrollLeft = scroll.scrollLeft;
    mounted.follow = scroll.scrollLeft + scroll.clientWidth >= scroll.scrollWidth - 4;
  });
  grid.addEventListener('pointermove', event => {
    const g = panel.__tapeGeometry, data = cache.get(cacheKey(mounted.expiry, settings.tf, mounted.date))?.data;
    if (!g || !data) return;
    const rect = grid.getBoundingClientRect(), x = event.clientX - rect.left, y = event.clientY - rect.top;
    const col = Math.floor(x / g.colW), inSpot = y >= g.header && y < g.header + g.spotH;
    const r = Math.floor((y - g.header - g.spotH) / g.rowH);
    if (y < g.header || col < 0 || col >= data.columns || (!inSpot && (r < 0 || r >= g.rows.length))) { tip.hidden = true; return; }
    const changed = mounted.hover?.col !== col;
    mounted.hover = { panel, col };
    if (inSpot) tip.innerHTML = spotCard(data, col, g.broad?.get(col));
    else {
      const row = g.rows[r], side = g.both ? ((y - g.header - g.spotH - r * g.rowH) < g.rowH / 2 ? 'ce' : 'pe') : settings.show;
      tip.innerHTML = hoverCard(data, row, side, col, g.broad?.get(col));
    }
    tip.hidden = false;
    const host = panel.querySelector('.tape-body').getBoundingClientRect();
    const left = event.clientX - host.left + 16, top = event.clientY - host.top + 12;
    tip.style.left = `${Math.min(left, host.width - tip.offsetWidth - 8)}px`;
    tip.style.top = `${Math.min(top, host.height - tip.offsetHeight - 4)}px`;
    if (changed) drawTape(panel, data);
  });
  grid.addEventListener('pointerleave', () => {
    tip.hidden = true; mounted.hover = null;
    const data = cache.get(cacheKey(mounted.expiry, settings.tf, mounted.date))?.data;
    if (data) drawTape(panel, data);
  });
}

/** The session being shown and its neighbours within this expiry's window. */
function position() {
  const dates = datesByExpiry.get(mounted.expiry) || [];
  const current = mounted.date || dates.at(-1) || null, index = dates.indexOf(current);
  return { dates, current, index, prev: index > 0 ? dates[index - 1] : null, next: index >= 0 && index < dates.length - 1 ? dates[index + 1] : null };
}

function navigate(direction) {
  const { dates, prev, next } = position();
  const target = direction === 'prev' ? prev : direction === 'next' ? next : null;
  if (direction !== 'today' && !target) return;
  mounted.date = direction === 'today' || target === dates.at(-1) ? null : target;
  mounted.follow = true; mounted.hover = null;
  const panel = document.querySelector('.tape-panel');
  if (panel) paint(panel, cache.get(cacheKey(mounted.expiry, settings.tf, mounted.date)));
  loadTape(mounted.expiry);
}

function updateNav(panel, data) {
  if (data?.dates) datesByExpiry.set(mounted.expiry, data.dates);
  const { current, prev, next } = position(), past = !!mounted.date;
  const label = panel.querySelector('.tape-date');
  if (label) label.textContent = current ? `${dayLabel(current)}${past ? ' · past session' : ''}` : '—';
  panel.classList.toggle('tape-past', past);
  const set = (name, enabled) => { const button = panel.querySelector(`[data-tape-nav="${name}"]`); if (button) button.disabled = !enabled; };
  set('prev', !!prev); set('next', !!next); set('today', past);
}

function paint(panel, entry) {
  const status = panel.querySelector('.tape-status');
  updateNav(panel, entry?.data);
  if (status) status.textContent = entry?.error ? `Tape unavailable: ${entry.error}` : entry?.data
    ? `${entry.data.expiry} · ${entry.data.columns} × ${entry.data.minutes}m buckets · ${entry.data.past ? 'saved session' : `updated ${clock(entry.fetchedAt / 1000)} IST`}`
    : 'Loading saved candles…';
  if (!entry?.data) {
    // Do not leave another session's grid on screen while this one loads.
    const grid = panel.querySelector('.tape-canvas');
    grid?.getContext?.('2d')?.clearRect?.(0, 0, grid.width, grid.height);
    return;
  }
  drawTape(panel, entry.data);
  const scroll = panel.querySelector('.tape-scroll');
  if (scroll) scroll.scrollLeft = mounted.follow ? scroll.scrollWidth : mounted.scrollLeft;
}

export async function loadTape(expiry, force = false) {
  if (!marketStatus()?.chain || !expiry) return;
  const date = expiry === mounted.expiry ? mounted.date : null;
  const key = cacheKey(expiry, settings.tf, date), entry = cache.get(key);
  // A request that never settles must not block this key for the rest of the page's life.
  const inFlight = entry?.loading && Date.now() - (entry.loadingSince || 0) < FETCH_TIMEOUT_MS + 1000;
  // A past session does not change: fetch it once per page load.
  if (inFlight || (date && entry?.data) || (!force && entry?.data && Date.now() - entry.fetchedAt < REFRESH_MS)) return;
  const previous = entry?.loading ? { ...entry, loading: false } : entry;
  cache.set(key, { ...previous, loading: true, loadingSince: Date.now() });
  const abort = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = abort ? setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS) : null;
  try {
    const query = { expiry, tf: settings.tf };
    if (date) query.date = date;
    const response = await fetch(`/api/tape?${new URLSearchParams(query)}`, abort ? { signal: abort.signal } : undefined);
    if (!response.ok) throw new Error(`${response.status}`);
    cache.set(key, { data: await response.json(), fetchedAt: Date.now() });
  } catch (error) {
    const retries = (previous?.retries || 0) + 1;
    const retry = !previous?.data && retries <= FETCH_RETRIES;
    const reason = error?.name === 'AbortError' ? 'timed out' : error.message;
    cache.set(key, { ...previous, loading: false, retries, error: retry ? `${reason}, retrying…` : reason, fetchedAt: previous?.fetchedAt || 0 });
    // Retry only while the same view is still on screen; a past day has no refresh timer of its own.
    if (retry) setTimeout(() => {
      if (key === cacheKey(mounted.expiry, settings.tf, mounted.date) && mounted.panel?.isConnected) loadTape(expiry);
    }, 2000 * retries);
  } finally {
    if (timer) clearTimeout(timer);
  }
  const panel = document.querySelector('.tape-panel');
  if (panel && panel.dataset.expiry === expiry && key === cacheKey(mounted.expiry, settings.tf, mounted.date)) paint(panel, cache.get(key));
}

/** Call after the Analytics page renders: draws from cache at once, then refreshes if stale. */
export function setupTape(expiry) {
  const panel = document.querySelector('.tape-panel');
  if (!panel) return;
  if (mounted.expiry !== expiry) { mounted.follow = true; mounted.scrollLeft = 0; mounted.date = null; }
  mounted.expiry = expiry; mounted.panel = panel; mounted.hover = null;
  bind(panel);
  paint(panel, cache.get(cacheKey(expiry, settings.tf, mounted.date)));
  loadTape(expiry);
}

// While the tape is on screen and the market is open, refresh it every 15 seconds.
const refreshTimer = setInterval(() => {
  const panel = mounted.panel;
  if (!panel?.isConnected || mounted.date || document.visibilityState === 'hidden' || marketStatus()?.market !== 'open') return;
  loadTape(mounted.expiry, true);
}, REFRESH_MS);
refreshTimer.unref?.();
