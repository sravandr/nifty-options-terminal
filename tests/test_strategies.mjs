import test from 'node:test';
import assert from 'node:assert/strict';
import { journalStats, readyCount, renderJournal, renderLevels, renderSetupCard, renderSetupGrid, renderSignalLog, tradePnl } from '../dist/strategies.js';

const ready = {key: 'range_breakout', name: 'Range breakout', state: 'ready', side: 'CE', at: 1794550500,
  summary: '45-min range broke up at 11:05', room: 120, invalidation: 25210, level: {price: 25230, label: 'Box high 25,230'},
  checks: [{label: 'Consolidation ≥ 30 min', ok: true, detail: '45 min box'}, {label: 'Futures volume ≥ 1.3× average', ok: null, detail: 'Needs data'}]};

test('setup card shows state, side, checks and the suggested contract', () => {
  const html = renderSetupCard(ready, {roomNeeded: 50, suggest: side => ({strike: 25200, tag: 'ATM', ltp: 150.5, score: 4.4, response: 5, why: side})});
  assert.match(html, /state-ready/);
  assert.match(html, /setup-side ce">CE/);
  assert.match(html, /Room <b>120<\/b> pts \/ needs 50/);
  assert.match(html, /<li class="ok"><b>✓<\/b>/);
  assert.match(html, /<li class="unknown"><b>–<\/b>/);
  assert.match(html, /CE 25,200/);
  assert.match(html, /Quality 4\.40/);
  assert.doesNotMatch(renderSetupCard({...ready, state: 'off', side: null}, {suggest: () => ({})}), /setup-pick/);
});

test('grid puts ready setups first and counts them', () => {
  const snapshot = {fresh: true, at: 1794550500, spot: 25240, barRange: 18, roomNeeded: 50,
    setups: [{key: 'momentum_burst', name: 'Momentum burst', state: 'off', checks: []}, ready]};
  assert.equal(readyCount(snapshot), 1);
  const html = renderSetupGrid(snapshot);
  assert.ok(html.indexOf('Range breakout') < html.indexOf('Momentum burst'));
  assert.match(html, /1 ready/);
  assert.match(renderSetupGrid(null), /FYERS live feed/);
});

test('levels table places spot between levels above and below', () => {
  const html = renderLevels({spot: 25240, levels: [{price: 25300, label: 'CE OI #1 25,300', kind: 'resistance', strike: 25300},
    {price: 25150, label: 'Previous day low', kind: 'support', strike: null}]});
  assert.ok(html.indexOf('25,300.0') < html.indexOf('spot-row') && html.indexOf('spot-row') < html.indexOf('25,150.0'));
  assert.match(html, /strike-level/);
});

test('signal log shows per-setup stats and running signals', () => {
  const html = renderSignalLog({days: 30, stats: [{name: 'Range breakout', signals: 3, complete: 2, win15: 50, avgP15: 4.2, avgP30: -1, avgMfe: 18, avgMae: -9, avgSpot30: 12}],
    signals: [{firedAt: 1794550500, name: 'Range breakout', side: 'PE', legs: [{strike: 25200, premium: 120}], outcome: {complete: false, options: {}}}]});
  assert.match(html, /50%/);
  assert.match(html, /\+4\.2%/);
  assert.match(html, /<em>running<\/em>/);
  assert.match(renderSignalLog({error: 'boom'}), /unavailable: boom/);
});

test('journal stats split wins, P&L and bias', () => {
  const entries = [{id: 1, side: 'CE', strike: 25200, qty: 75, entry: 100, exit: 120, setup: 'range_breakout', withBias: 'with', openedAt: 1},
    {id: 2, side: 'PE', strike: 25200, qty: 75, entry: 100, exit: 90, setup: null, withBias: 'against', openedAt: 2},
    {id: 3, side: 'CE', strike: 25250, qty: 75, entry: 80, exit: null, openedAt: 3}];
  assert.equal(tradePnl(entries[0]), 1500);
  const stats = journalStats(entries);
  assert.equal(stats.trades, 2);
  assert.equal(stats.open, 1);
  assert.equal(stats.winRate, 50);
  assert.equal(stats.pnl, 750);
  const html = renderJournal({entries}, {side: 'CE', strike: '25200', expiry: 'X', qty: '75', entry: '', setup: '', note: '', confirmDelete: 2},
    {expiries: ['X'], setups: [{key: 'range_breakout', name: 'Range breakout'}], ltp: 101.25});
  assert.match(html, /data-action="journal-close" data-id="3"/);
  assert.match(html, /Confirm delete/);
  assert.match(html, /LTP 101\.25/);
  assert.match(html, /Range breakout: 1 trades · 100%/);
});

test('backtest panel shows the market-hours block, progress and results', async () => {
  const { renderBacktest } = await import('../dist/strategies.js');
  const blocked = renderBacktest({running: false, blocked: 'Backtests run outside market hours', progress: {}, result: null});
  assert.match(blocked, /data-action="backtest-run" disabled/);
  assert.match(blocked, /outside market hours/);
  const running = renderBacktest({running: true, blocked: '', progress: {stage: 'Replaying 2026-11-10', done: 3, total: 12}, result: null}, 60);
  assert.match(running, /width:25%/);
  assert.match(running, /value="60" selected/);
  const done = renderBacktest({running: false, blocked: '', progress: {}, result: {replayed: 9, sessions: 10, from: '2026-10-30', to: '2026-11-12',
    optionCoverage: 3, generatedAt: 1794553154, seconds: 61, signals: [], approximations: ['Chains are rebuilt'], perDay: [{date: '2026-11-03', skipped: 'No futures candles'}],
    stats: [{name: 'Range breakout', signals: 4, complete: 4, win15: 75, avgP15: 5, avgP30: 7, avgMfe: 20, avgMae: -6, avgSpot30: 18}]}});
  assert.match(done, /9 of 10 sessions replayed/);
  assert.match(done, /75%/);
  assert.match(done, /2026-11-03 \(No futures candles\)/);
});
