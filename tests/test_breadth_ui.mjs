import test from 'node:test';
import assert from 'node:assert/strict';
import { renderBreadthWidget } from '../dist/breadth.js';

const at=Date.parse('2026-10-07T10:00:00+05:30')/1000;

test('breadth bar shows all three categories and full coverage',()=>{
  const html=renderBreadthWidget({advances:20,declines:25,unchanged:5,coverage:50,total:50,observedAt:at},'open',at*1000+60_000);
  assert.match(html,/20 advances, 25 declines, 5 unchanged; 50 of 50/);
  assert.match(html,/breadth-up" style="width:40%/);
  assert.match(html,/breadth-down" style="width:50%/);
  assert.match(html,/breadth-flat" style="width:10%/);
  assert.match(html,/<small>10:00 IST<\/small>/);
  assert.doesNotMatch(html,/Stale|breadth-unavailable/);
});

test('breadth labels partial, stale, closed and unavailable states',()=>{
  const value={advances:20,declines:24,unchanged:5,coverage:49,total:50,observedAt:at};
  assert.match(renderBreadthWidget(value,'open',at*1000+60_000),/49\/50/);
  assert.match(renderBreadthWidget(value,'open',at*1000+3_700_000),/Stale/);
  assert.doesNotMatch(renderBreadthWidget(value,'open',at*1000+20*60_000),/Stale/,'one 15-minute refresh late is not stale');
  assert.match(renderBreadthWidget(value,'open',at*1000+31*60_000),/Stale/,'two missed 15-minute refreshes is stale');
  assert.match(renderBreadthWidget(value,'closed',at*1000+3_700_000),/Last session/);
  assert.match(renderBreadthWidget(value,'closed',at*1000+3_700_000),/Last 10:00 · 49\/50/);
  assert.match(renderBreadthWidget(null,'open',at*1000),/breadth-unavailable/);
});
