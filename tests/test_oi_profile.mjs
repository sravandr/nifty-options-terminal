import test from 'node:test';
import assert from 'node:assert/strict';
import { setLiveState } from '../dist/data.js';
import { drawSpotProfile } from '../dist/charts.js';
import { nearestProfileStrikes, setSpotProfileSettings, spotProfileSettings, spotProfileSnapshot } from '../dist/oi-profile.js';

const row=(strike,ce,pe,ceVolume=ce*3,peVolume=pe*3)=>
  ({strike,ce:{oi:ce,volume:ceVolume},pe:{oi:pe,volume:peVolume}});

test('nearest strike count is total, tie breaks lower, and chain boundaries are respected',()=>{
  const rows=[22550,22600,22650,22700,22750,22800,22850].map(strike=>row(strike,1,1));
  assert.deepEqual(nearestProfileStrikes(rows,22725,4).map(x=>x.strike),[22650,22700,22750,22800]);
  assert.deepEqual(nearestProfileStrikes(rows,22725,1).map(x=>x.strike),[22700]);
  assert.deepEqual(nearestProfileStrikes(rows,22540,10).map(x=>x.strike),rows.map(x=>x.strike));
  assert.deepEqual(nearestProfileStrikes(rows,22725,0).map(x=>x.strike),[22700]);
});

test('profile switches between OI and volume, follows spot and expiry, and never fills missing live data with demo',()=>{
  const first={expiry:'TEST A',observedAt:1000,spot:22700,atm:22700,
    rows:[row(22650,10,20,100,200),row(22700,30,40,300,400),row(22750,50,60,500,600)]};
  const second={expiry:'TEST B',observedAt:2000,spot:22800,atm:22800,
    rows:[row(22750,7,8,70,80),row(22800,9,10,90,100)]};
  setLiveState({mode:'live',market:'open',expiry:first.expiry,expiries:[first.expiry,second.expiry],
    chain:first,chains:{[first.expiry]:first,[second.expiry]:second},quotes:{}});
  try{
    const oi=spotProfileSnapshot(first.expiry,22710,{mode:'oi',strikeCount:2});
    assert.deepEqual(oi.rows.map(x=>x.strike),[22700,22750]);
    assert.equal(oi.max,60);
    assert.equal(oi.observedAt,1000);
    assert.deepEqual(spotProfileSnapshot(first.expiry,22745,{mode:'oi',strikeCount:2}).rows.map(x=>x.strike),[22700,22750]);
    const volume=spotProfileSnapshot(first.expiry,22745,{mode:'volume',strikeCount:2});
    assert.equal(volume.max,600);
    assert.equal(volume.rows.at(-1).pe,600);
    assert.deepEqual(spotProfileSnapshot(second.expiry,22800,{mode:'oi',strikeCount:10}).rows.map(x=>x.strike),[22750,22800]);
    assert.equal(spotProfileSnapshot('MISSING',22700,{mode:'oi',strikeCount:10}).available,false);
    assert.equal(spotProfileSnapshot(first.expiry,22700,{mode:'off',strikeCount:10}).rows.length,0);
    const refreshed={...first,observedAt:3000,rows:[row(22700,100,200)]};
    setLiveState({mode:'live',market:'open',expiry:first.expiry,expiries:[first.expiry],
      chain:refreshed,chains:{[first.expiry]:refreshed},quotes:{}});
    assert.equal(spotProfileSnapshot(first.expiry,22700,{mode:'oi',strikeCount:10}).max,200);
    const empty={...refreshed,rows:[row(22700,0,0)]};
    setLiveState({mode:'live',market:'open',expiry:first.expiry,expiries:[first.expiry],
      chain:empty,chains:{[first.expiry]:empty},quotes:{}});
    assert.equal(spotProfileSnapshot(first.expiry,22700,{mode:'oi',strikeCount:10}).available,false);
  }finally{setLiveState(null)}
});

test('profile preferences persist and strike count is bounded',async()=>{
  const previous=globalThis.localStorage,values=new Map();
  globalThis.localStorage={getItem:key=>values.get(key)??null,setItem:(key,value)=>values.set(key,value)};
  try{
    assert.deepEqual(setSpotProfileSettings({mode:'volume',strikeCount:60}),{mode:'volume',strikeCount:50,compare:'window'});
    assert.equal(setSpotProfileSettings({strikeCount:-3}).strikeCount,1);
    assert.equal(setSpotProfileSettings({mode:'oi',strikeCount:10}).strikeCount,10);
    const loaded=await import('../dist/oi-profile.js?settings-reload');
    assert.deepEqual(loaded.spotProfileSettings(),{mode:'oi',strikeCount:10,compare:'window'});
  }finally{setSpotProfileSettings({mode:'oi',strikeCount:10});globalThis.localStorage=previous}
});

test('profile bars share a maximum, use FYERS colors and stay inside the plot',()=>{
  const drawn=[],ctx={save(){},restore(){},beginPath(){},rect(){},clip(){},
    fillRect(x,y,width,height){drawn.push({x,y,width,height,color:this.fillStyle})}};
  const plot={x:8,y:10,w:300,h:200},profile={available:true,max:20,
    rows:[{strike:22700,ce:10,pe:20},{strike:22800,ce:4,pe:0}]};
  assert.equal(drawSpotProfile(ctx,plot,strike=>strike===22700?100:240,profile),1);
  assert.equal(drawn.length,2);
  assert.deepEqual(drawn.map(x=>x.color),['#e17178','#26b99a']);
  assert.equal(drawn[0].width,36);
  assert.equal(drawn[1].width,72);
  assert.ok(drawn.every(x=>x.x+x.width===308));
  drawn.length=0;
  assert.equal(drawSpotProfile(ctx,plot,()=>100,{...profile,available:false}),0);
  assert.equal(drawn.length,0);
});

test('profile change markers: brighter tip for growth, dashed outline for decline, top-3 labels', () => {
  const rects = [], strokes = [], texts = [];
  const ctx = { save() {}, restore() {}, beginPath() {}, rect() {}, clip() {}, setLineDash() {},
    fillRect(x, y, width, height) { rects.push({ x, width, color: this.fillStyle }); },
    strokeRect(x, y, width) { strokes.push({ x, width, color: this.strokeStyle }); },
    fillText(text) { texts.push(String(text)); }, measureText: text => ({ width: text.length * 6 }) };
  const plot = { x: 8, y: 10, w: 300, h: 200 };
  const profile = { available: true, max: 200, scale: 200, rows: [
    { strike: 22700, ce: 200, pe: 100, ceBase: 100, peBase: 150 },
    { strike: 22750, ce: 50, pe: 20, ceBase: 50, peBase: 10 },
    { strike: 22800, ce: 10, pe: 30, ceBase: 5, peBase: 40 } ] };
  const y = { 22700: 50, 22750: 100, 22800: 150 };
  assert.equal(drawSpotProfile(ctx, plot, strike => y[strike], profile), 3);
  // 22700 CE grew 100 → 200: base segment plus a bright tip of the same width.
  assert.deepEqual(rects.slice(0, 2).map(r => [r.color, r.width]), [['#e17178', 36], ['#ffa4a9', 36]]);
  // 22700 PE shrank 150 → 100: current bar plus a dashed outline out to 150.
  assert.ok(strokes.some(s => s.color === '#26b99a' && Math.abs(s.width - 17) < 1));
  assert.deepEqual(texts, ['+100', '−50', '+10']);
  assert.equal(profile.drawn.rows.length, 3);
});

test('profile snapshot carries the selected comparison baseline', () => {
  const chain = { expiry: 'BASE', observedAt: 2000, spot: 22700, atm: 22700, rows: [row(22700, 30, 40, 300, 400)],
    intraday: { bases: { window: { t: 1000, rows: { 22700: [20, 50, 250, 350] } }, prev: { t: 1900, rows: { 22700: [29, 41, null, null] } }, open: null } } };
  setLiveState({ mode: 'live', market: 'open', expiry: 'BASE', expiries: ['BASE'], chain, chains: { BASE: chain }, quotes: {} });
  try {
    const oi = spotProfileSnapshot('BASE', 22700, { mode: 'oi', strikeCount: 1, compare: 'window' });
    assert.deepEqual([oi.rows[0].ceBase, oi.rows[0].peBase, oi.baseAt, oi.scale], [20, 50, 1000, 50]);
    const volume = spotProfileSnapshot('BASE', 22700, { mode: 'volume', strikeCount: 1, compare: 'window' });
    assert.deepEqual([volume.rows[0].ceBase, volume.rows[0].peBase], [250, 350]);
    assert.equal(spotProfileSnapshot('BASE', 22700, { mode: 'volume', strikeCount: 1, compare: 'prev' }).rows[0].ceBase, null);
    assert.equal(spotProfileSnapshot('BASE', 22700, { mode: 'oi', strikeCount: 1, compare: 'open' }).baseAt, null);
    assert.equal(spotProfileSnapshot('BASE', 22700, { mode: 'oi', strikeCount: 1, compare: 'off' }).rows[0].ceBase, null);
  } finally { setLiveState(null); }
});
