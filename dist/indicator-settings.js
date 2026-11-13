import { INDICATORS, EMA_COLORS, defaultIndicatorSettings, normalizeIndicatorSettings } from './indicators.js';

const STORAGE_KEY = 'terminal-chart-indicators-v1';
const CHART_IDS = ['future','spot','vix','ce','pe'];
const preferences = new Map();
try {
  const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
  for (const id of CHART_IDS) if (saved[id]) preferences.set(id, normalizeIndicatorSettings(saved[id]));
} catch { /* Storage may be blocked; session preferences still work. */ }

export function chartIndicatorSettings(id) { return normalizeIndicatorSettings(preferences.get(id)); }
export function setChartIndicatorSettings(id, config) {
  if (!CHART_IDS.includes(id)) return;
  preferences.set(id, normalizeIndicatorSettings(config));
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(preferences))); } catch {}
}
export function activeIndicatorCount(id) {
  const settings = chartIndicatorSettings(id);
  return INDICATORS.filter(study => settings[study.key].enabled && (study.key !== 'ema' || settings.ema.lines.some(Boolean))).length;
}

const labels = { future: 'NIFTY Futures', spot: 'NIFTY Spot', vix: 'India VIX', ce: 'CE premium', pe: 'PE premium' };
export function indicatorSettingsDialog(id, input = chartIndicatorSettings(id)) {
  const settings = normalizeIndicatorSettings(input);
  const cards = INDICATORS.map(study => {
    const config = settings[study.key];
    const fields = study.fields.map(field => `<label>${field.label}<input type="number" name="${study.key}-${field.key}" value="${config[field.key]}" min="${field.min}" max="${field.max}" step="${field.step}" required></label>`).join('');
    const emas = study.key === 'ema' ? `<div class="ema-settings">${config.periods.map((length, i) => `<div><label class="ema-line-switch" style="--study-color:${EMA_COLORS[i]}"><input type="checkbox" name="ema-line-${i}" ${config.lines[i] ? 'checked' : ''}><i></i>EMA ${i + 1}</label><label><span class="sr-only">EMA ${i + 1} period</span><input type="number" name="ema-period-${i}" value="${length}" min="1" max="1000" step="1" required></label></div>`).join('')}</div>` : '';
    return `<fieldset class="study-settings"><legend><label><input type="checkbox" name="${study.key}-enabled" ${config.enabled ? 'checked' : ''}>${study.label}</label></legend><p>${study.description}</p>${fields ? `<div class="study-inputs">${fields}</div>` : ''}${emas}</fieldset>`;
  }).join('');
  return `<div class="indicator-backdrop" data-action="close-indicators"></div><section class="indicator-dialog" role="dialog" aria-modal="true" aria-labelledby="indicator-dialog-title"><form data-indicator-form="${id}"><div class="indicator-dialog-head"><div><span class="eyebrow">CHART OVERLAYS</span><h2 id="indicator-dialog-title">${labels[id]} indicators</h2><p>Settings are saved for this chart across timeframes and reloads.</p></div><button type="button" class="icon-button" data-action="close-indicators" aria-label="Close indicators">×</button></div><div class="indicator-dialog-body">${cards}<p class="study-note">Periods count chart candles. Lines begin after enough history is loaded. Values on the forming candle update live.</p></div><div class="indicator-dialog-footer"><button type="button" class="small-button" data-action="reset-indicators" data-id="${id}">Reset defaults</button><span></span><button type="button" class="small-button" data-action="close-indicators">Cancel</button><button type="submit" class="small-button indicator-apply">Apply to chart</button></div></form></section>`;
}

export function indicatorSettingsFromForm(form) {
  const fields = new FormData(form), settings = defaultIndicatorSettings();
  for (const study of INDICATORS) {
    const config = settings[study.key]; config.enabled = fields.has(`${study.key}-enabled`);
    for (const field of study.fields) config[field.key] = Number(fields.get(`${study.key}-${field.key}`));
  }
  settings.ema.periods = settings.ema.periods.map((value, i) => Number(fields.get(`ema-period-${i}`)));
  settings.ema.lines = settings.ema.lines.map((value, i) => fields.has(`ema-line-${i}`));
  return normalizeIndicatorSettings(settings);
}
