// Top bar health pill: one word and tone from the data source, market, browser and history sync.
import test from 'node:test';
import assert from 'node:assert/strict';
import { healthStatus, healthPill, healthPanel } from '../dist/health.js';

test('health pill picks the most important state', () => {
  const word = input => { const s = healthStatus(input); return `${s.word}/${s.tone}`; };
  assert.equal(word({ mode: 'live', market: 'open' }), 'Live/green');
  assert.equal(word({ mode: 'live', market: 'open', online: false }), 'Offline/red');
  assert.equal(word({ mode: 'login', market: 'closed' }), 'Login needed/red');
  assert.equal(word({ mode: 'setup', market: 'open' }), 'FYERS setup/red');
  assert.equal(word({ mode: 'demo' }), 'Demo data/amber');
  assert.equal(word({ mode: 'stale', market: 'closed' }), 'Closed/neutral');
  assert.equal(word({ mode: 'offline', market: 'closed' }), 'Closed/neutral');
  assert.equal(word({ mode: 'offline', market: 'open' }), 'Offline/red');
  assert.equal(word({ mode: 'stale', market: 'open' }), 'Stale/amber');
  assert.equal(word({ mode: 'live', market: 'open', activity: { historyError: 'x' } }), 'Sync issue/amber');
  assert.equal(healthStatus({ mode: 'live', market: 'open', activity: { chain: true } }).syncing, true);
});

test('health pill and panel markup', () => {
  assert.match(healthPill({ mode: 'live', market: 'open', open: true }), /class="health-pill green" data-action="health" aria-expanded="true"/);
  const panel = healthPanel({ mode: 'stale', market: 'open', online: true, activity: { history: true }, activityText: 'Filling chart history', error: 'no ticks <15s>', lastTick: 0, chainAt: '10:00' });
  assert.match(panel, /data-action="health"><\/div><section class="health-panel" role="dialog"/);
  assert.match(panel, /<i class="amber"><\/i><span>Data source<\/span><b>FYERS: no ticks for 15 s<\/b><small>no ticks &lt;15s&gt;<\/small>/);
  assert.match(panel, /<span>Market<\/span><b>Open<\/b>/);
  assert.match(panel, /<span>Browser<\/span><b>Online<\/b>/);
  assert.match(panel, /<i class="amber"><\/i><span>History<\/span><b>Filling chart history<\/b>/);
  assert.match(panel, /<span>Chain as of<\/span><b>10:00<\/b>/);
});
