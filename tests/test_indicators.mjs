import test from 'node:test';
import assert from 'node:assert/strict';
import { ema, bollinger, supertrend, donchian, sessionVwap, calculateIndicators, defaultIndicatorSettings, normalizeIndicatorSettings } from '../dist/indicators.js';
import { chartIndicatorSettings, setChartIndicatorSettings, activeIndicatorCount, indicatorSettingsDialog } from '../dist/indicator-settings.js';

const closeTo = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);
const bars = closes => closes.map((close,i) => ({time:i*60,open:close,high:close+1,low:close-1,close,volume:10}));
const start = Date.parse('2026-09-28T09:15:00+05:30') / 1000;

test('EMAs wait for a complete SMA seed and update without looking ahead', () => {
  const points = bars([1,2,3,4,5]);
  assert.deepEqual(ema(points,3), [null,null,2,3,4]);
  assert.deepEqual(ema(points,1), [1,2,3,4,5]);
  assert.deepEqual(ema(points,9), [null,null,null,null,null]);
  assert.deepEqual(ema(bars([1,2,3,NaN,4,5,6]),3), [null,null,2,null,null,null,5]);
  assert.deepEqual(ema(points.slice(0,4),3), ema(points,3).slice(0,4));
});

test('Bollinger uses population deviation with stable small ranges at index prices', () => {
  const b = bollinger(bars([1,2,3,4]),3,2);
  assert.deepEqual(b.middle, [null,null,2,3]);
  closeTo(b.upper[2], 2+2*Math.sqrt(2/3));
  closeTo(b.lower[3], 3-2*Math.sqrt(2/3));
  const flat = bollinger(bars([25000,25000,25000]),3,2);
  assert.equal(flat.upper[2],25000);assert.equal(flat.lower[2],25000);
  const narrow = bollinger(bars([25000,25000.01,25000.02]),3,2);
  closeTo(narrow.upper[2],25000.01+2*Math.sqrt(.0002/3));
});

test('Donchian evicts old extremes and includes the current candle', () => {
  const points = bars([1,5,2,3,4]);
  const d = donchian(points,3);
  assert.deepEqual(d.upper,[null,null,6,6,5]);
  assert.deepEqual(d.lower,[null,null,0,1,1]);
  assert.equal(d.middle[4],3);
  assert.deepEqual(donchian(points,1).upper, points.map(bar=>bar.high));
});

test('Supertrend uses Wilder ATR and flips on a close beyond the trailing band', () => {
  const points = bars([10,11,12,20,18,5,7]);
  const s = supertrend(points,3,1);
  assert.deepEqual(s.atr.slice(0,3),[null,null,2]);
  closeTo(s.atr[3],13/3);closeTo(s.atr[4],35/9);
  assert.equal(s.down[2],14);
  closeTo(s.up[3],20-13/3);
  assert.equal(s.down[3],null);assert.equal(s.up[5],null);
  assert.ok(s.down[5]>5);
  // Earlier values do not change when new bars arrive.
  assert.deepEqual(supertrend(points.slice(0,5),3,1).up,s.up.slice(0,5));
});

test('VWAP weights HLC3 from minutes rather than aggregated bars and resets by IST session', () => {
  const minutes = [
    {time:start,high:12,low:8,close:10,volume:100},
    {time:start+60,high:24,low:16,close:20,volume:300},
    {time:start+300,high:32,low:28,close:30,volume:100},
    {time:start+86400,high:52,low:48,close:50,volume:50},
  ];
  const points = [{time:start},{time:start+300},{time:start+86400}];
  const result = sessionVwap(points,minutes,'5m');
  assert.deepEqual(result.values,[17.5,20,50]);
  assert.deepEqual(result.notes,[]);
  const hourly = sessionVwap([{time:start}], minutes.slice(0,3), '1h');
  assert.deepEqual(hourly.values,[20]);
  assert.deepEqual(sessionVwap([{time:start}],minutes,'1D').values,[null]);
});

test('VWAP does not invent volume and flags partial session history', () => {
  const points = bars([10,20]).map((bar,i)=>({...bar,time:start+i*60}));
  const zero = sessionVwap(points,points.map(bar=>({...bar,volume:0})),'1m');
  assert.deepEqual(zero.values,[null,null]);assert.match(zero.notes[0],/traded volume/);
  const missing = sessionVwap(points,points.map(({volume,...bar})=>bar),'1m');
  assert.deepEqual(missing.values,[null,null]);
  const partial = sessionVwap(points.slice(1),points.slice(1),'1m');
  assert.deepEqual(partial.values,[20]);assert.match(partial.notes[0],/after 09:15/);
});

test('registry provides the five requested overlays and independent EMA line controls', () => {
  const config=defaultIndicatorSettings();
  assert.deepEqual(config.ema.periods,[9,21,50,100,200]);
  assert.equal(calculateIndicators(bars([1,2,3]),config).series.length,0);
  for(const study of Object.values(config))study.enabled=true;
  const points=bars(Array.from({length:210},(_,i)=>100+i));
  const result=calculateIndicators(points,config,{frame:'5m',minutes:[]});
  assert.equal(result.series.length,14);
  assert.ok(result.series.find(series=>series.key==='ema-4').values[199]>0);
  config.ema.lines[1]=false;
  assert.ok(!calculateIndicators(points,config).series.some(series=>series.key==='ema-1'));
  const normalized=normalizeIndicatorSettings({ema:{enabled:true,periods:[0,'21',1.2,Infinity,5000]},bollinger:{enabled:true,length:-1,multiplier:0}});
  assert.deepEqual(normalized.ema.periods,[9,21,50,100,200]);
  assert.equal(normalized.bollinger.length,20);assert.equal(normalized.bollinger.multiplier,2);
});

test('chart settings are independent, defensive copies and persist through storage reload', async () => {
  const saved = new Map();
  globalThis.localStorage={getItem:key=>saved.get(key)||null,setItem:(key,value)=>saved.set(key,value)};
  const config=defaultIndicatorSettings();config.ema.enabled=true;config.ema.periods[0]=12;
  setChartIndicatorSettings('future',config);
  assert.equal(activeIndicatorCount('future'),1);assert.equal(activeIndicatorCount('pe'),0);
  config.ema.periods[0]=15;
  assert.equal(chartIndicatorSettings('future').ema.periods[0],12);
  const read=chartIndicatorSettings('future');read.ema.periods[0]=30;
  assert.equal(chartIndicatorSettings('future').ema.periods[0],12);
  const reloaded=await import('../dist/indicator-settings.js?storage-test');
  assert.equal(reloaded.chartIndicatorSettings('future').ema.periods[0],12);
  setChartIndicatorSettings('__proto__',config);
  assert.equal(activeIndicatorCount('__proto__'),0);
  delete globalThis.localStorage;
});

test('settings dialog exposes constrained inputs for all five EMA periods', () => {
  const html=indicatorSettingsDialog('spot');
  assert.match(html,/NIFTY Spot indicators/);
  for(let i=0;i<5;i++)assert.match(html,new RegExp(`name="ema-period-${i}" value="${[9,21,50,100,200][i]}"`));
  assert.match(html,/name="bollinger-length" value="20"/);
  assert.match(html,/name="supertrend-length" value="10"/);
  assert.match(html,/name="donchian-length" value="20"/);
  assert.match(html,/Apply to chart/);
});

test('enabled overlays redraw on live candle updates and stay usable during chart gestures', async () => {
  const { setLiveHistory } = await import('../dist/data.js');
  const { setupCandleCharts, refreshCandleCharts, destroyCandleCharts } = await import('../dist/charts.js');
  const settings = defaultIndicatorSettings(); settings.ema.enabled=true;
  settings.ema.periods=[3,4,5,6,7]; settings.ema.lines=[true,false,false,false,false];
  settings.vwap.enabled=true;setChartIndicatorSettings('future',settings);
  const history = bars(Array.from({length:60},(_,i)=>100+i*.1)).map((bar,i)=>({...bar,time:start+i*60}));
  setLiveHistory('future','overlays-test','CE',1,'NSE:OVERLAY-FUT',history);
  const paths = [], context = new Proxy({ measureText: text=>({width:text.length*6}), stroke() { paths.push(this.strokeStyle); } },{get:(target,key)=>target[key]??(()=>{})});
  const listeners = new Map(),legend={innerHTML:'',hidden:true};
  const canvas={dataset:{kind:'future',chartId:'future',expiry:'overlays-test',side:'CE',strike:'1',timeframe:'5m'},isConnected:true,style:{},clientWidth:400,
    getBoundingClientRect:()=>({width:400,height:240,left:0,top:0}),getContext:()=>context,setPointerCapture(){},
    closest:()=>({querySelector:()=>legend}),addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:name=>listeners.delete(name)};
  globalThis.document={documentElement:{dataset:{theme:'dark'}},querySelectorAll:()=>[canvas]};
  globalThis.window={devicePixelRatio:1};globalThis.ResizeObserver=class{observe(){}disconnect(){}};
  try {
    setupCandleCharts();
    assert.ok(paths.includes('#e6b766'));assert.ok(paths.includes('#d388d7'));
    assert.match(legend.innerHTML,/EMA 3/);assert.match(legend.innerHTML,/Session VWAP/);
    assert.doesNotMatch(legend.innerHTML,/unavailable/);
    const original=legend.innerHTML;
    setLiveHistory('future','overlays-test','CE',1,'NSE:OVERLAY-FUT',history.map((bar,i)=>i===59?{...bar,close:130,high:131}:bar));
    refreshCandleCharts();assert.notEqual(legend.innerHTML,original);
    const event={clientX:180,clientY:100,pointerId:1,deltaY:-1,preventDefault(){}};
    for(const name of ['pointermove','wheel','pointerdown','pointermove','pointerup'])assert.doesNotThrow(()=>listeners.get(name)(event));
  } finally {destroyCandleCharts();setChartIndicatorSettings('future',defaultIndicatorSettings());delete globalThis.document;delete globalThis.window;delete globalThis.ResizeObserver;}
});
