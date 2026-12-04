// Market Profile page: split TPO profiles on one shared price axis, futures volume at price, and key levels.
// Pure rendering: app.js fetches /api/profile and passes the payload, preferences and sizes.
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
const finite = value => typeof value === 'number' && Number.isFinite(value);
const num = (value, digits = 0) => finite(value) ? new Intl.NumberFormat('en-IN', {minimumFractionDigits: 0, maximumFractionDigits: digits}).format(value) : '—';
const signed = value => finite(value) ? `${value > 0 ? '+' : value < 0 ? '−' : ''}${num(Math.abs(value))}` : '—';
const f1 = value => value.toFixed(1);

export const PROFILE_ROWS = [5, 10, 20, 25];
export const PROFILE_DAYS = [5, 7, 10];
export const PROFILE_ZOOMS = [4, 6, 8, 10, 12, 14, 16, 20];
export const PROFILE_DEFAULTS = {mode: 'spot', row: 10, days: 7, rowPx: 12};
const SESSION_SECONDS = 385 * 60;
const MIN_COL = 170, AXIS = 64, HEADER = 8, FOOT = 10, HEAD_H = 22;
const LETTER_ROWS = 9;                       // below this many pixels per row, letters become blocks

/** Price bounds of the drawn sessions, padded by one row each side, in row units. */
function bounds(data) {
  const row = data.row, sessions = data.sessions || [];
  const hi = Math.max(...sessions.map(item => item.high)), lo = Math.min(...sessions.map(item => item.low));
  const top = Math.floor(hi / row) * row + 2 * row, bottom = Math.floor(lo / row) * row - row;
  return {top, bottom, rows: Math.round((top - bottom) / row)};
}

/** Largest zoom (pixels per row) that fits every drawn row into `height`. */
export function fitRowPx(data, height) {
  if (!data?.sessions?.length) return PROFILE_DEFAULTS.rowPx;
  const {rows} = bounds(data), room = height - HEAD_H - HEADER - FOOT;
  return [...PROFILE_ZOOMS].reverse().find(px => px * rows <= room) ?? PROFILE_ZOOMS[0];
}

/** The key a layout uses for an entry: its date, or its dates joined for a composite. */
export const entryKey = entry => entry.kind === 'composite' ? entry.dates.join(',') : entry.date;
const entryLabel = entry => entry.kind === 'composite' ? `${entry.date.slice(5)} → ${entry.dateEnd.slice(5)} · ${entry.span} days`
  : `${entry.date.slice(5)}${entry.kind === 'part' ? ` ${entry.part}` : ''}${entry.live ? ' LIVE' : ''}`;

/** Letters of a row placed in their half-hour columns (A first), with spaces where a period did not trade there. */
function spreadLetters(tpo) {
  const slots = Array(13).fill(' ');
  for (const letter of tpo) slots['ABCDEFGHIJKLM'.indexOf(letter)] = letter;
  return slots.join('').replace(/\s+$/, '');
}

export function profileChart(data, {width = 1200, rowPx = PROFILE_DEFAULTS.rowPx, splitView = new Set()} = {}) {
  const sessions = data?.sessions || [], entries = data?.entries?.length ? data.entries : sessions;
  if (!sessions.length) return '';
  const row = data.row, {top, bottom, rows} = bounds(data), heads = [];
  const slots = entries.reduce((sum, entry) => sum + (entry.span || 1), 0);
  const total = Math.max(Math.round(width), slots * MIN_COL + AXIS);
  const colW = (total - AXIS) / slots, height = HEADER + rows * rowPx + FOOT;
  const y = price => HEADER + (top - price) / row * rowPx;
  const letters = rowPx >= LETTER_ROWS, font = Math.min(11, rowPx - 1), baseCharW = letters ? font * .62 : Math.max(2, Math.min(6, (colW * .62) / 13));
  const volW = colW * .26, parts = [];
  // Axis grid: a label at least every 36 px, on round prices.
  const step = Math.max(1, Math.ceil(36 / rowPx));
  for (let price = bottom; price <= top; price += row) {
    if (Math.round((price - bottom) / row) % step) continue;
    parts.push(`<line class="mp-grid" x1="0" x2="${total - AXIS}" y1="${f1(y(price))}" y2="${f1(y(price))}"/><text class="mp-axis" x="${total - AXIS + 6}" y="${f1(y(price) + 3.5)}">${num(price)}</text>`);
  }
  let slot = 0;
  entries.forEach((session, index) => {
    const span = session.span || 1, x0 = slot * colW, w = span * colW, letterX = x0 + volW + 8, out = [];
    slot += span;
    const composite = session.kind === 'composite', spread = !composite && splitView.has(entryKey(session));
    // A composite's rows hold every merged session's letters: shrink them to fit its wider column, or draw blocks.
    const longest = Math.max(1, ...session.rows.map(item => item.tpo.length));
    const charW = composite ? Math.min(baseCharW, (w - volW - 30) / longest) : baseCharW;
    const asLetters = letters && charW >= font * .5, areaW = (composite ? longest : 13) * charW;
    const maxVol = Math.max(0, ...session.rows.map(item => item.volume || 0));
    const tpoCount = session.rows.reduce((sum, item) => sum + item.tpo.length, 0);
    out.push(`<line class="mp-sep" x1="${f1(x0)}" x2="${f1(x0)}" y1="0" y2="${height}"/>`);
    heads.push(`<line class="mp-sep" x1="${f1(x0)}" x2="${f1(x0)}" y1="0" y2="${HEAD_H}"/><text class="mp-date${session.live ? ' live' : ''}${composite ? ' composite' : ''}" x="${f1(x0 + 8)}" y="15">${esc(entryLabel(session))}</text>`);
    if (data.mode === 'futures' && session.rollover) heads.push(`<text class="mp-roll" x="${f1(x0 + w - 6)}" y="15" text-anchor="end">ROLL → ${esc((session.contract || '').slice(-6, -3))}</text>`);
    if (finite(session.vah) && finite(session.val)) {
      out.push(`<rect class="mp-va" x="${f1(letterX - 3)}" y="${f1(y(session.vah + row))}" width="${f1(areaW + 6)}" height="${f1(y(session.val) - y(session.vah + row))}"/>`);
    }
    if (finite(session.poc)) out.push(`<rect class="mp-poc-row" x="${f1(letterX - 3)}" y="${f1(y(session.poc + row))}" width="${f1(areaW + 6)}" height="${rowPx}"/>`);
    for (const item of session.rows) {
      const top_ = y(item.price + row), inVa = item.price >= session.val && item.price <= session.vah, poc = item.price === session.poc;
      if (maxVol > 0 && item.volume > 0) {
        out.push(`<rect class="mp-vol${item.price === session.vpoc ? ' vpoc' : ''}" x="${f1(x0 + 4)}" y="${f1(top_ + .5)}" width="${f1(Math.max(1, item.volume / maxVol * (volW - 4)))}" height="${f1(Math.max(1, rowPx - 1))}"/>`);
      }
      const cls = `${inVa ? ' va' : ''}${poc ? ' poc' : ''}`, text = spread ? spreadLetters(item.tpo) : item.tpo;
      if (asLetters) out.push(`<text class="mp-tpo${cls}" x="${f1(letterX)}" data-price="${item.price}" y="${f1(y(item.price) - (rowPx - font) / 2 - 1)}" font-size="${font}" textLength="${f1(text.length * charW)}"${spread ? ' xml:space="preserve"' : ''}>${esc(text)}</text>`);
      else if (spread) {
        for (const letter of item.tpo) out.push(`<rect class="mp-block${cls}" x="${f1(letterX + 'ABCDEFGHIJKLM'.indexOf(letter) * charW)}" data-price="${item.price}" y="${f1(top_ + .5)}" width="${f1(Math.max(1, charW - .5))}" height="${f1(Math.max(1, rowPx - 1))}"/>`);
      } else out.push(`<rect class="mp-block${cls}" x="${f1(letterX)}" data-price="${item.price}" y="${f1(top_ + .5)}" width="${f1(item.tpo.length * charW)}" height="${f1(Math.max(1, rowPx - 1))}"/>`);
    }
    for (const tail of session.tails || []) {
      out.push(`<line class="mp-tail" x1="${f1(letterX - 5)}" x2="${f1(letterX - 5)}" y1="${f1(y(tail.to + row))}" y2="${f1(y(tail.from))}"><title>${tail.side === 'high' ? 'Selling' : 'Buying'} tail</title></line>`);
    }
    for (const zone of session.singles || []) {
      out.push(`<rect class="mp-single" x="${f1(letterX - 3)}" y="${f1(y(zone.to + row))}" width="${f1(areaW + 6)}" height="${f1(y(zone.from) - y(zone.to + row))}"><title>Single prints ${num(zone.from)}–${num(zone.to + row)}</title></rect>`);
    }
    // Poor extremes: labelled just right of that row's letters, inside the column.
    const after = item => Math.min(letterX + ((spread ? spreadLetters(item?.tpo || '') : item?.tpo) || '').length * charW + 14, x0 + w - 44);
    if (session.poor?.high) out.push(`<text class="mp-poor" x="${f1(after(session.rows[0]))}" y="${f1(y(session.rows[0].price) - (rowPx - 9) / 2 - 1)}">poor high</text>`);
    if (session.poor?.low) out.push(`<text class="mp-poor" x="${f1(after(session.rows.at(-1)))}" y="${f1(y(session.rows.at(-1).price) - (rowPx - 9) / 2 - 1)}">poor low</text>`);
    // TPO count above the profile.
    out.push(`<text class="mp-count" x="${f1(letterX)}" y="${f1(Math.max(HEADER + 8, y(session.rows[0].price + row) - 4))}">TPOs: ${tpoCount}</text>`);
    // Open and close: small markers left and right of the letters.
    out.push(`<path class="mp-open" d="M${f1(letterX - 10)} ${f1(y(session.open) - 3)}l4 3-4 3z"><title>Open ${num(session.open, 2)}</title></path>`);
    out.push(`<path class="mp-close" d="M${f1(letterX + areaW + 10)} ${f1(y(session.close) - 3)}l-4 3 4 3z"><title>Close ${num(session.close, 2)}</title></path>`);
    if (session.vwap?.length > 1) {
      // A composite's VWAP runs on across its sessions: each point sits in its own session's slice of the column.
      const starts = session.starts || [session.start];
      const xOf = time => { let k = starts.length - 1; while (k > 0 && time < starts[k]) k--; return x0 + (k + (time - starts[k]) / SESSION_SECONDS) * colW; };
      out.push(`<polyline class="mp-vwap" points="${session.vwap.map(([time, value]) => `${f1(xOf(time))},${f1(y(value))}`).join(' ')}"><title>${composite ? 'VWAP anchored at the first merged session' : 'VWAP'}</title></polyline>`);
    }
    parts.push(`<g class="mp-day" data-index="${index}" data-key="${esc(entryKey(session))}" data-kind="${esc(session.kind || 'day')}" data-date="${esc(session.date)}" data-x0="${f1(x0)}" data-w="${f1(w)}" data-letter-x="${f1(letterX)}" data-char-w="${charW.toFixed(3)}" data-spread="${spread ? 1 : 0}">${out.join('')}</g>`);
  });
  // Lines across every session: previous day's high and low, the previous month's range, and spot.
  const line = (cls, price, label) => {
    if (!finite(price) || price < bottom || price > top) return;
    parts.push(`<line class="mp-ref ${cls}" x1="0" x2="${total - AXIS}" y1="${f1(y(price))}" y2="${f1(y(price))}"/><text class="mp-ref-label ${cls}" x="${total - AXIS - 6}" y="${f1(y(price) - 3)}" text-anchor="end">${esc(label)} ${num(price)}</text>`);
  };
  const previous = sessions.length > 1 ? sessions.at(-2) : null;
  if (previous) { line('pdh', previous.high, 'PDH'); line('pdl', previous.low, 'PDL'); }
  if (data.month) { line('month-high', data.month.high, `${data.month.label} high`); line('month-low', data.month.low, `${data.month.label} low`); }
  if (finite(data.spot)) {
    const sy = y(data.spot);
    parts.push(`<line class="mp-spot" x1="0" x2="${total - AXIS}" y1="${f1(sy)}" y2="${f1(sy)}"/><rect class="mp-spot-tag" x="${total - AXIS + 2}" y="${f1(sy - 8)}" width="${AXIS - 4}" height="16" rx="3"/><text class="mp-spot-text" x="${total - AXIS + 6}" y="${f1(sy + 4)}">${num(data.spot)}</text>`);
  }
  // Dates sit in their own strip that stays in view while the prices scroll.
  const head = `<svg class="mp-head" width="${total}" height="${HEAD_H}" viewBox="0 0 ${total} ${HEAD_H}" aria-hidden="true">${heads.join('')}</svg>`;
  return `${head}<svg class="mp-chart" width="${total}" height="${Math.round(height)}" viewBox="0 0 ${total} ${Math.round(height)}" data-top="${top}" data-row="${row}" data-row-px="${rowPx}" data-header="${HEADER}" role="img" aria-label="Market profile, ${sessions.length} sessions">${parts.join('')}</svg>`;
}

/** Spot's vertical position in the chart, for scrolling it into view. */
export function spotOffset(data, rowPx) {
  if (!data?.sessions?.length || !finite(data.spot)) return null;
  const {top} = bounds(data);
  return HEADER + (top - data.spot) / data.row * rowPx;
}

export function profileLevelsTable(levels, {spot} = {}) {
  const sorted = [...(levels || [])].sort((a, b) => b.price - a.price);
  const rows = sorted.map(level => `<tr class="mp-level ${esc(level.kind.toLowerCase().replace(/[^a-z]+/g, '-'))}"><td>${num(level.price, 2)}</td><td>${esc(level.label)}</td><td>${esc(level.kind)}</td><td class="${level.distance > 0 ? 'positive' : level.distance < 0 ? 'negative' : ''}">${signed(level.distance)}</td></tr>`);
  if (finite(spot)) {
    const below = sorted.findIndex(level => level.price < spot);
    rows.splice(below < 0 ? rows.length : below, 0, `<tr class="spot-row"><td>${num(spot, 2)}</td><td>Spot</td><td></td><td></td></tr>`);
  }
  return rows.length ? `<table class="levels-table mp-levels"><thead><tr><th>PRICE</th><th>LEVEL</th><th>TYPE</th><th>VS SPOT</th></tr></thead><tbody>${rows.join('')}</tbody></table>` : '<div class="mini-empty">No levels yet.</div>';
}

export function renderProfilePage({header, data, error, loading, prefs, width, rowPx, expanded = false, expandButton = '', live = true, paged = false}) {
  const modeButton = (value, label) => `<button type="button" class="${prefs.mode === value ? 'active' : ''}" data-action="profile-mode" data-value="${value}" aria-pressed="${prefs.mode === value}">${label}</button>`;
  const tools = `<div class="mp-tools"><div class="segmented mp-mode">${modeButton('spot', 'Spot')}${modeButton('futures', 'Futures')}</div>
    <div class="mp-zoom"><button type="button" class="ghost-button" data-action="profile-zoom" data-value="-1" aria-label="Zoom out">−</button><span class="mp-zoom-value">${rowPx}</span><button type="button" class="ghost-button" data-action="profile-zoom" data-value="1" aria-label="Zoom in">+</button><button type="button" class="ghost-button" data-action="profile-zoom" data-value="fit">Fit</button></div>
    <div class="mp-paging"><button type="button" class="ghost-button" data-action="profile-earlier" ${data?.hasEarlier ? '' : 'disabled'}>◀ Earlier</button><button type="button" class="ghost-button" data-action="profile-later" ${paged ? '' : 'disabled'}>Later ▶</button><button type="button" class="ghost-button" data-action="profile-latest" ${paged ? '' : 'disabled'}>Latest</button></div>${expandButton}</div>`;
  const source = prefs.mode === 'spot' ? 'NIFTY SPOT · VOLUME FROM FUTURES, SHIFTED BY BASIS' : 'NIFTY FUTURES · FRONT MONTH';
  let body;
  if (!live) body = '<div class="mini-empty">Market profile is built from the collector\'s saved candles. Connect the FYERS live feed to use it; demo data has no profile.</div>';
  else if (error) body = `<div class="mini-empty">Market profile unavailable: ${esc(error)}</div>`;
  else if (!data) body = `<div class="mini-empty">${loading ? 'Loading…' : 'Waiting for data…'}</div>`;
  else if (!data.sessions?.length) body = '<div class="mini-empty">No saved sessions yet.</div>';
  else body = `<div class="mp-scroll">${profileChart(data, {width, rowPx})}</div>`;
  const chartPanel = `<section class="panel mp-panel${expanded ? ' panel-expanded' : ''}"><div class="feature-head"><div><span class="eyebrow">${source} · ROW ${prefs.row} PTS · ${prefs.days} SESSIONS</span><h2>Split profile</h2></div>${tools}</div>${body}<p class="panel-note">Letters are half-hour periods (A = 09:15 … M = 15:15–15:40). Shaded: value area (70% of TPOs); highlighted row: TPO POC; bars on the left: futures volume at price, orange = volume POC; blue line: session VWAP from futures. Bars at the column edge mark tails; purple bands are single prints. Row size and the number of sessions are in Chart settings.</p></section>`;
  const levels = data?.sessions?.length ? `<section class="panel mp-levels-card"><div class="feature-head"><div><span class="eyebrow">LATEST SESSION · LAST 20 SESSIONS</span><h2>Profile levels</h2></div></div>${profileLevelsTable(data.levels, {spot: data.spot})}<p class="panel-note">Naked POCs are earlier POCs no later session has traded through; poor highs and lows are flat extremes no later session has taken out. Distances are from the latest close${data.mode === 'spot' ? ' (spot)' : ' (futures)'}.</p></section>` : '';
  return `<div class="detail-page market-profile-page">${header}${chartPanel}${levels}</div>`;
}
