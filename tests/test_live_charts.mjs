import test from 'node:test';
import assert from 'node:assert/strict';
import { bars, barCloseTime, barCountdown, normalizeChartView, rebaseChartView, synchronizedChartView, defaultChartView, resetChartViews, setChartGridEnabled, setupCandleCharts, refreshCandleCharts, destroyCandleCharts } from '../dist/charts.js';
import { ATM, EXPIRIES, candles, compactGexProfile, demoMarket, displayGexProfile, hasLiveCandles, setLiveHistory, setLiveState } from '../dist/data.js';
import { renderDirection, renderQuickAnalysis } from '../dist/quick-analysis.js';
import { contractAttractiveness, thetaHurdle } from '../dist/contract-attractiveness.js';

test('contract quality scores cost and responsiveness; premium response is reported separately', () => {
  const start=Date.parse('2026-09-30T10:00:00+05:30')/1000;
  const bars=(first,last)=>Array.from({length:16},(_,i)=>({time:start+i*60,close:first+(last-first)*i/15}));
  const spotDown=bars(22800,22750),spotUp=bars(22800,22850);
  const premiumUp=bars(200,220),premiumDown=bars(200,180);
  const quote={side:'PE',theta:-60,delta:-.52,iv:12,bid:199,ask:201};
  const inputs={spotBars:spotDown,optionBars:premiumUp,asOf:start+16*60,spot:22800};
  const pe=contractAttractiveness(quote,inputs);
  assert.deepEqual(pe.components.map(part=>part.key),['liquidity','delta','theta']);
  assert.deepEqual(pe.components.map(part=>part.score),[5,5,3]);
  assert.equal(pe.score,4.6);
  assert.equal(pe.label,'Excellent');
  assert.equal(pe.response.score,5);
  const ce=contractAttractiveness({...quote,side:'CE',delta:.52},inputs);
  assert.equal(ce.response.score,2);
  assert.equal(ce.score,pe.score,'quality does not depend on the recent direction');
  assert.equal(contractAttractiveness({...quote,side:'CE',delta:.52},{...inputs,spotBars:spotUp}).response.score,5);
  assert.equal(contractAttractiveness(quote,{...inputs,optionBars:premiumDown}).response.score,2);
  const sparse=contractAttractiveness(quote,{...inputs,optionBars:premiumUp.slice(1)});
  assert.equal(sparse.response.score,null);
  assert.equal(sparse.available,true);
  assert.equal(contractAttractiveness(quote,{...inputs,asOf:start+20*60}).response.score,null);
  assert.equal(contractAttractiveness(quote,{...inputs,optionBars:[...premiumUp,{time:start+16*60,close:1}]}).response.score,5);
  const older=Array.from({length:5000},(_,i)=>({time:start-(5000-i)*60,close:22900}));
  assert.equal(contractAttractiveness(quote,{...inputs,spotBars:[...older,...spotDown]}).response.score,5,'long histories use only the recent tail');
  assert.equal(contractAttractiveness({...quote,theta:0},inputs).available,false);
  assert.equal(contractAttractiveness(quote).available,false);
});

test('theta hurdle compares 15 minutes of theta through delta with the 15-minute 1σ move', () => {
  const hurdle=thetaHurdle({theta:-60,delta:.5,iv:12},22800);
  assert.ok(Math.abs(hurdle.points-60*15/390/.5)<1e-9);
  assert.ok(Math.abs(hurdle.sigma-22800*.12*Math.sqrt(15/(252*390)))<1e-9);
  assert.equal(thetaHurdle({theta:-60,delta:.5,iv:0},22800),null);
  assert.equal(thetaHurdle({theta:5,delta:.5,iv:12},22800),null);
});

test('quick analysis keeps five bars and identifies provisional factor scores', () => {
  const expiry = EXPIRIES[0], chain = { expiry, atm: ATM, spot: 25000, observedAt: 1000000,
    rows: demoMarket.optionChain(expiry), gex: demoMarket.gexSnapshot(expiry),
    analytics: { atmIv: 12, nearCeOiChange: 0, nearPeOiChange: 0, skew: 0, pcr: 1, coverage: 'test' } };
  const factors = ['trend','vwap','volume','opening_range','expansion'].map((key,index) =>
    ({ key, label: key, weight: [.30,.20,.20,.15,.15][index],
      score: [5,null,4,null,null][index], evidence: 'Measured or awaiting data' }));
  setLiveState({ mode: 'live', market: 'open', expiry, expiries: [expiry], chain,
    chains: { [expiry]: chain }, quotes: {}, trends: {},
    direction: { available: true, complete: false, score: 3.8, scoreRange: [2.8,4.8],
      step: 3, sentiment: 'Bullish', action: 'No trade / wait', factors,
      missing: ['vwap','opening_range','expansion'], method: 'Weighted factor score' } });
  const html = renderQuickAnalysis({ expiry, ce: ATM, pe: ATM, arrow: '' });
  assert.equal((html.match(/class="factor-cell/g)||[]).length, 5);
  assert.equal((html.match(/<i class=/g)||[]).length, 5);
  assert.match(html, /3\.80 \/ 5 · provisional/);
  assert.match(html, /No trade \/ wait/);
  assert.match(html, /possible range 2\.80–4\.80/);
  assert.match(html, /Contract quality/);
  assert.match(html, /15M RESP/);
  assert.match(html, /<b>W<\/b>/);
  assert.match(html, /<b>R<\/b>/);
  assert.match(html, /0\.20W/);
  assert.match(html, /0\.15R/);
  assert.doesNotMatch(html, /NEAR-ATM ΔOI|OI PCR|Option-buy quality/);
  setLiveState(null);
});

test('complete intraday direction shows a bias only during a live open market', () => {
  const expiry = EXPIRIES[0], chain = { expiry, atm: ATM, spot: 25000, observedAt: 1000000,
    rows: demoMarket.optionChain(expiry), gex: demoMarket.gexSnapshot(expiry),
    analytics: { atmIv: 12, nearCeOiChange: 0, nearPeOiChange: 0, skew: 0, pcr: 1 } };
  const factors = ['trend','vwap','volume','opening_range','expansion'].map((key,index) =>
    ({ key, label: key, weight: [.30,.20,.20,.15,.15][index], score: 5, evidence: 'Completed candles' }));
  const feed = { mode: 'live', market: 'open', expiry, expiries: [expiry], chain,
    chains: { [expiry]: chain }, quotes: {}, trends: {},
    direction: { available: true, complete: true, score: 5, step: 4,
      sentiment: 'Strongly bullish', action: 'Strong CE bias', factors, missing: [], method: 'Weighted' } };
  const render = () => renderQuickAnalysis({ expiry, ce: ATM, pe: ATM, arrow: '' });
  setLiveState(feed);
  assert.match(render(), /Strong CE bias/);
  assert.match(render(), /contract-assessment with-bias"><div class="contract-assessment-main"><span class="ca-name"><b>CE<\/b>/);
  assert.match(render(), /<b>PE<\/b>[^]*?Against/);
  assert.doesNotMatch(render(), /provisional|factor-cell missing/);
  for (const patch of [{ market: 'closed' }, { mode: 'stale' }]) {
    setLiveState({ ...feed, ...patch });
    assert.match(render(), /No trade \/ wait/);
    assert.doesNotMatch(render(), /With bias|Against/);
  }
  setLiveState({ ...feed, direction: { ...feed.direction, score: 3, step: 2, sentiment: 'Neutral', action: 'No trade / wait' } });
  assert.match(renderDirection(), /score-meter neutral/);
  assert.match(renderDirection({ evidenceOpen: true }), /<details class="factor-details" open>/);
  assert.doesNotMatch(renderDirection(), /factor-details" open/);
  setLiveState(null);
});

test('a sparse chart cannot inherit an out-of-range window from another chart', () => {
  const futureWindow = { start: 40, end: 60 };
  assert.deepEqual(normalizeChartView(futureWindow, 61), futureWindow);
  assert.deepEqual(normalizeChartView(futureWindow, 1), { start: 0, end: 0 });
  assert.deepEqual(normalizeChartView(futureWindow, 2), { start: 0, end: 1 });
});

test('chart permits a bounded future margin and counts down to the bar close', () => {
  assert.deepEqual(normalizeChartView({ start: 80, end: 100 }, 100, 20), { start: 80, end: 100 });
  assert.deepEqual(normalizeChartView({ start: 1000, end: 1020 }, 100, 20), { start: 99, end: 119 });
  assert.equal(barCountdown(1000, '5m', 1010), '04:50');
  assert.equal(barCountdown(1000, '5m', 1300), '');
  const day = Math.floor(new Date('2026-09-30T09:15:00+05:30').getTime()/1000);
  assert.equal(new Date(barCloseTime(day, '1D')*1000).toISOString(), '2026-09-30T10:10:00.000Z');   // 15:40 IST
});

test('a new live candle preserves space to the right of the latest bar', () => {
  const previous=Array.from({length:100},(_,i)=>({time:i*300}));
  const next=[...previous,{time:30000}];
  const view={start:84,end:104};
  assert.deepEqual(rebaseChartView(view,previous,next,'5m'),{start:85,end:105});
  assert.equal(view.end-(next.length-1),5);
});

test('dragging into future space synchronizes every chart window', () => {
  const points=Array.from({length:100},(_,i)=>({time:i*300}));
  const source={start:84,end:104};
  assert.deepEqual(synchronizedChartView(points,source,'5m',points,{start:84,end:99},'5m'),source);
  assert.deepEqual(synchronizedChartView(points,source,'5m',points.slice(0,98),{start:82,end:97},'5m'),source);
  assert.deepEqual(synchronizedChartView(points,source,'5m',[points[99]],{start:0,end:0},'5m'),{start:0,end:5});
  assert.deepEqual(synchronizedChartView(points,{start:40,end:60},'5m',points,{start:40,end:60},'5m'),{start:40,end:60});
});

test('a new chart leaves about 45% of its width empty right of the latest candle', () => {
  assert.deepEqual(defaultChartView(300,'1m'),{start:240,end:349});     // 110 bars wide, 50 of them empty
  assert.deepEqual(defaultChartView(300,'5m'),{start:256,end:335});     // 80 wide, 36 empty
  assert.deepEqual(defaultChartView(10,'5m'),{start:0,end:45});         // few candles: the space stays
  // That much space survives normalising, and a same-timeframe chart copies it (no 30-bar cap).
  assert.deepEqual(normalizeChartView({start:240,end:349},300,55),{start:240,end:349});
  const points=Array.from({length:300},(_,i)=>({time:i*60}));
  assert.deepEqual(synchronizedChartView(points,{start:240,end:349},'1m',points,{start:200,end:299},'1m'),{start:240,end:349});
});

test('hiding the standard grid keeps the custom time guides', () => {
  const expiry='grid-guide-test',start=Date.parse('2026-09-30T09:15:00+05:30')/1000;
  const candles20=Array.from({length:20},(_,i)=>({time:start+i*60,open:100,high:101,low:99,close:100,volume:1}));
  setLiveHistory('spot',expiry,'CE',ATM,'NSE:NIFTY50-INDEX',candles20);
  const strokes=[];
  const ctx=new Proxy({stroke(){strokes.push(this.strokeStyle)},measureText:text=>({width:text.length*6})},
    {get:(target,key)=>target[key]??(()=>{})});
  const canvas={dataset:{kind:'spot',chartId:'spot',expiry,timeframe:'1m',gexOverlay:'false'},isConnected:true,style:{},clientWidth:400,
    getBoundingClientRect:()=>({width:400,height:240,left:0,top:0}),getContext:()=>ctx,
    addEventListener(){},removeEventListener(){},closest:()=>null};
  globalThis.document={documentElement:{dataset:{theme:'dark'}},querySelectorAll:()=>[canvas]};
  globalThis.window={devicePixelRatio:1};
  globalThis.ResizeObserver=class {observe(){} disconnect(){}};
  try{
    setChartGridEnabled(false);resetChartViews();setupCandleCharts();
    assert.ok(strokes.includes('#405967'),'5-minute guide remains visible');
    assert.ok(strokes.includes('#617984'),'hourly guide remains visible');
    assert.ok(!strokes.includes('#22313a'),'standard grid is hidden');
  }finally{destroyCandleCharts();resetChartViews();setChartGridEnabled(true)}
});

test('compact GEX draws negative exposure below zero and aligns strike markers', () => {
  const profile = [
    { label: '23000', strike: 23000, value: -100 },
    { label: '23050', strike: 23050, value: 0 },
    { label: '23100', strike: 23100, value: 50 },
  ];
  const chart = bars(profile, 680, 80, [{ label: 'Put wall', value: 23000, tone: 'put' }], true);
  const rectangles = [...chart.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)"/g)];
  assert.equal(rectangles.length, 3);
  assert.equal(Number(rectangles[0][2]), 40);
  assert.ok(Number(rectangles[2][2]) < 40);
  assert.match(chart, /<line x1="117\.33333333333333" x2="117\.33333333333333" y1="4"/);
});

test('GEX display omits strikes without IV or modeled exposure', () => {
  const profile = [
    { strike: 23000, call: 0, put: 0, net: 0 },
    { strike: 23050, call: 10, put: -5, net: 5 },
    { strike: 23100, call: 0, put: -8, net: -8 },
    { strike: 23150, call: 0, put: 0, net: 0 },
  ];
  const rows = [
    { strike: 23000, ce: { iv: 0 }, pe: { iv: 0 } },
    { strike: 23050, ce: { iv: 12 }, pe: { iv: 12 } },
    { strike: 23100, ce: { iv: 0 }, pe: { iv: 11 } },
    { strike: 23150, ce: { iv: 15 }, pe: { iv: 15 } },
  ];
  assert.deepEqual(displayGexProfile(profile, rows).map(point => point.strike), [23050, 23100]);
});

test('compact GEX covers the four levels with one strike of padding', () => {
  const profile = Array.from({ length: 13 }, (_, index) => ({ strike: 22750 + index * 50, call: 10, put: -5, net: 5 }));
  const levels = [
    { label: 'Put wall', value: 23000 }, { label: 'Flip', value: 23131 },
    { label: 'Spot', value: 23140.5 }, { label: 'Call wall', value: 23200 },
  ];
  const rows = profile.map(point => ({ strike: point.strike, ce: { iv: point.strike === 23100 ? 0 : 12 }, pe: { iv: point.strike === 23100 ? 0 : 12 } }));
  assert.deepEqual(compactGexProfile(profile, levels, rows).map(point => point.strike),
    [22950, 23000, 23050, 23150, 23200, 23250]);
});

test('unchanged history does not trigger a chart rebuild', () => {
  const bar = { time: 1000000, open: 10, high: 11, low: 9, close: 10.5, volume: 5 };
  assert.equal(setLiveHistory('spot', 'test', 'CE', 1, 'NSE:TEST', [bar]), true);
  assert.equal(setLiveHistory('spot', 'test', 'CE', 1, 'NSE:TEST', [{ ...bar }]), false);
  assert.equal(candles('spot', 'test', 'CE', 1, '1m').length, 1);
  assert.equal(setLiveHistory('spot', 'test', 'CE', 1, 'NSE:TEST', [{ ...bar, close: 10.6 }]), true);
});

test('a futures rollover discards candles from the prior contract', () => {
  const expiry=EXPIRIES[0],chain={expiry,atm:ATM,spot:25000,observedAt:1000000,
    rows:demoMarket.optionChain(expiry),gex:demoMarket.gexSnapshot(expiry)};
  const bar={time:1000000,open:10,high:11,low:9,close:10,volume:5};
  setLiveHistory('future',expiry,'CE',ATM,'NSE:NIFTY26SEPFUT',[bar]);
  setLiveState({mode:'live',market:'open',expiry,expiries:[expiry],chain,chains:{[expiry]:chain},
    futureSymbol:'NSE:NIFTY26OCTFUT',quotes:{}});
  assert.equal(hasLiveCandles('future',expiry,'CE',ATM),false);
  assert.deepEqual(candles('future',expiry,'CE',ATM),[]);
  assert.equal(setLiveHistory('future',expiry,'CE',ATM,'NSE:NIFTY26OCTFUT',[bar]),true);
  setLiveState(null);
});

test('a one-candle spot pane and a longer futures pane accept chart gestures', () => {
  const expiry = 'chart-gesture-test';
  const bar = (time, price) => ({ time, open: price, high: price + 1, low: price - 1, close: price + .5, volume: 1 });
  setLiveHistory('spot', expiry, 'CE', ATM, 'NSE:SPOT-TEST', [bar(1000000, 100)]);
  setLiveHistory('future', expiry, 'CE', ATM, 'NSE:FUT-TEST', Array.from({ length: 61 }, (_, i) => bar(1000000 + i * 300, 100 + i)));
  const context = new Proxy({ measureText: text => ({ width: text.length * 6 }) }, { get: (target, property) => target[property] ?? (() => {}) });
  const canvas = kind => {
    const listeners = new Map();
    return {
      dataset: { kind, expiry, timeframe: '5m' }, isConnected: true, style: {}, clientWidth: 400,
      getBoundingClientRect: () => ({ width: 400, height: 240, left: 0, top: 0 }),
      getContext: () => context, setPointerCapture: () => {},
      addEventListener: (event, handler) => listeners.set(event, handler),
      removeEventListener: event => listeners.delete(event),
      fire: (event, extra = {}) => listeners.get(event)?.({ clientX: 120, clientY: 100, pointerId: 1, deltaY: -1, preventDefault() {}, ...extra }),
    };
  };
  const spot = canvas('spot'), future = canvas('future');
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, querySelectorAll: () => [spot, future] };
  globalThis.window = { devicePixelRatio: 1 };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  try {
    assert.doesNotThrow(() => setupCandleCharts());
    for (const pane of [spot, future]) {
      assert.doesNotThrow(() => pane.fire('pointermove'));
      assert.doesNotThrow(() => pane.fire('pointerdown'));
      assert.doesNotThrow(() => pane.fire('pointermove', { clientX: 140, clientY: 120 }));
      assert.doesNotThrow(() => pane.fire('pointerup'));
      assert.doesNotThrow(() => pane.fire('wheel'));
    }
    setLiveHistory('future', expiry, 'CE', ATM, 'NSE:FUT-TEST',
      Array.from({ length: 1000 }, (_, i) => bar(1000000 + (i - 939) * 300, 100 + i)));
    assert.doesNotThrow(() => refreshCandleCharts());
    assert.doesNotThrow(() => future.fire('wheel'));
  } finally {
    destroyCandleCharts();
  }
});

test('a dragged price scale survives chart rebuilds and GEX overlay changes', () => {
  const expiry='manual-price-scale-test',start=1000000;
  const bars=Array.from({length:25},(_,i)=>({time:start+i*300,open:100+i,high:102+i,low:98+i,close:101+i,volume:1}));
  const chain={expiry,atm:ATM,spot:100,observedAt:start,
    rows:[{strike:100,ce:{oi:20,volume:200},pe:{oi:30,volume:300}},
      {strike:150,ce:{oi:10,volume:100},pe:{oi:15,volume:150}}],
    gex:{levels:[{label:'Call wall',tone:'call',value:200}],profile:[]}};
  setLiveState({mode:'live',market:'open',expiry,expiries:[expiry],chain,chains:{[expiry]:chain},quotes:{}});
  setLiveHistory('spot',expiry,'CE',ATM,'NSE:NIFTY50-INDEX',bars);
  const labels=[],profileColors=[],handlers=new Map(),ctx=new Proxy({
    fillText:text=>labels.push(String(text)),fillRect(){profileColors.push(this.fillStyle)},
    measureText:text=>({width:text.length*6})},{get:(target,key)=>target[key]??(()=>{})});
  const canvas={dataset:{kind:'spot',chartId:'spot',expiry,timeframe:'5m',gexOverlay:'false'},isConnected:true,style:{},clientWidth:400,
    getBoundingClientRect:()=>({width:400,height:240,left:0,top:0}),getContext:()=>ctx,setPointerCapture:()=>{},
    addEventListener:(event,handler)=>handlers.set(event,handler),removeEventListener:event=>handlers.delete(event),
    closest:()=>null};
  globalThis.document={documentElement:{dataset:{theme:'dark'}},querySelectorAll:()=>[canvas]};
  globalThis.window={devicePixelRatio:1};
  globalThis.ResizeObserver=class {observe(){} disconnect(){}};
  try{
    resetChartViews();setupCandleCharts();
    assert.ok(profileColors.includes('#e17178'));
    assert.ok(profileColors.includes('#26b99a'));
    const before=labels.slice(0,5);labels.length=0;
    handlers.get('pointerdown')({clientX:390,clientY:100,pointerId:1});
    handlers.get('pointermove')({clientX:390,clientY:150,pointerId:1});
    handlers.get('pointerup')();
    const dragged=labels.slice(0,5);
    assert.notDeepEqual(dragged,before);
    labels.length=0;destroyCandleCharts();canvas.dataset.gexOverlay='true';setupCandleCharts();
    assert.deepEqual(labels.slice(0,5),dragged);
  }finally{destroyCandleCharts();resetChartViews();setLiveState(null)}
});

test('returning to Terminal renders with only one live spot candle', async () => {
  const expiry = EXPIRIES[0], rows = demoMarket.optionChain(expiry);
  const chain = { expiry, atm: ATM, spot: 25000, observedAt: 1000000, rows,
    gex: { ...demoMarket.gexSnapshot(expiry), coverage: { pct: 96.4, ok: false, minPct: 98, bandPct: 5, estimated: 3, leftOut: 0 } },
    analytics: { atmIv: 12, nearCeOiChange: 0, nearPeOiChange: 0, skew: 0, pcr: 1, coverage: 'test' } };
  setLiveState({ mode: 'stale', market: 'closed', activity: { history: true, chain: false }, expiry, expiries: [expiry], chain, chains: { [expiry]: chain },
    futureSymbol: 'NSE:FUT-TEST', quotes: { 'NSE:NIFTY50-INDEX': { ltp: 25000 }, 'NSE:FUT-TEST': { ltp: 25010 } }, trends: {} });
  setLiveHistory('spot', expiry, 'CE', ATM, 'NSE:NIFTY50-INDEX', [{ time: 1000000, open: 25000, high: 25001, low: 24999, close: 25000, volume: 1 }]);
  const events = new Map(), rootListeners = new Map(), root = { innerHTML: '',
    addEventListener(event,handler){rootListeners.set(event,[...(rootListeners.get(event)||[]),handler])} };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1920, addEventListener: (event, handler) => events.set(event, handler) };
  globalThis.location = { hash: '#/gex', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async () => { throw new Error('No network in UI test'); };
  await import('../dist/app.js');
  assert.match(root.innerHTML, /Gamma exposure/);
  assert.match(root.innerHTML, /class="health-pill neutral syncing"[^>]*><i><\/i><span>Closed<\/span>/);
  const detailRatio = root.innerHTML.match(/NET-TO-GROSS RATIO<\/span><b[^>]*>([^<]+)<\/b>/)?.[1];
  const detailNet = root.innerHTML.match(/MODELED NET GEX<\/span><b[^>]*>([^<]+)<\/b>/)?.[1];
  assert.ok(detailRatio && detailNet);
  assert.match(root.innerHTML, /<div class="gex-key-metrics gex-context-metrics"><div><span>VOL DRIFT<\/span>.*<span>NET DEX<\/span>.*<span>EXPECTED MOVE<\/span>/);
  assert.match(root.innerHTML, /<div class="gex-coverage-low"><span>IV COVERAGE<\/span><b[^>]*>96\.4%<\/b><small>3 legs with OI lack usable IV · under 98%: GEX levels not used by setups<\/small>/);
  location.hash = '#/';
  assert.doesNotThrow(() => events.get('hashchange')());
  assert.match(root.innerHTML, /class="terminal-page\s*"/);
  assert.doesNotMatch(root.innerHTML, /Page temporarily unavailable/);
  assert.match(root.innerHTML, /grid-template-columns:52fr 6px 24fr 6px 24fr/);
  assert.match(root.innerHTML, /class="gex-header-metrics"/);
  assert.ok(root.innerHTML.includes(`<small>NET</small><b class="positive">+${detailNet}</b>`));
  assert.ok(root.innerHTML.includes(`<small>RATIO</small><b>${detailRatio}</b>`));
  assert.match(root.innerHTML, /data-action="spot-profile-mode"/);
  rootListeners.get('click')[0]({target:{closest:()=>({dataset:{action:'settings'}})}});
  assert.match(root.innerHTML, /value="10" data-action="profile-strike-count"/);
  rootListeners.get('change')[0]({target:{dataset:{action:'profile-strike-count'},value:'12'}});
  assert.match(root.innerHTML, /value="12" data-action="profile-strike-count"/);
  rootListeners.get('change')[0]({target:{dataset:{action:'spot-profile-mode'},value:'volume'}});
  assert.match(root.innerHTML, /value="volume" selected>Volume Profile/);
  rootListeners.get('change')[0]({target:{dataset:{action:'profile-strike-count'},value:'10'}});
  rootListeners.get('change')[0]({target:{dataset:{action:'spot-profile-mode'},value:'oi'}});
  window.innerWidth = 1200;
  events.get('resize')();
  assert.match(root.innerHTML, /grid-template-columns:65fr 6px 35fr/);
});

test('status and activity messages update the top-bar health pill', async () => {
  const expiry = EXPIRIES[0], chain = {
    expiry, atm: ATM, spot: 25000, observedAt: 1000000, rows: demoMarket.optionChain(expiry),
    gex: demoMarket.gexSnapshot(expiry), analytics: { atmIv: 12, nearCeOiChange: 0, nearPeOiChange: 0, skew: 0, pcr: 1, coverage: 'test' },
  };
  const feed = { mode: 'stale', market: 'closed', activity: { history: true, chain: false },
    expiry, expiries: [expiry], chain, chains: { [expiry]: chain }, quotes: {}, trends: {} };
  const root = { innerHTML: '', addEventListener() {} };
  const wrap = { innerHTML: '' };
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: selector => selector === '.health-wrap' ? wrap : null,
    addEventListener() {} };
  globalThis.window = { innerWidth: 1920, addEventListener() {} };
  globalThis.location = { hash: '#/gex', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => String(url).startsWith('/api/gex-session')
    ? { ok: false, status: 503 } : { ok: true, json: async () => feed };
  let socket;
  globalThis.WebSocket = class { constructor() { socket = this; this.readyState = 1; } };
  await import('../dist/app.js?activity-test');
  await new Promise(resolve => setImmediate(resolve));
  assert.match(root.innerHTML, /<div class="health-wrap"><button type="button" class="health-pill neutral syncing"[^>]*><i><\/i><span>Closed</);
  assert.doesNotMatch(root.innerHTML.match(/<header.*<\/header>/s)[0], /background-activity|top-status|>Market closed<|>Online</);
  socket.onmessage({ data: JSON.stringify({ type: 'status', mode: 'live', market: 'open', error: '', lastTick: 1000000 }) });
  assert.match(wrap.innerHTML, /class="health-pill green syncing"[^>]*title="Live; refreshing in the background: click for details"><i><\/i><span>Live</);
  socket.onmessage({ data: JSON.stringify({ type: 'status', mode: 'stale', market: 'open', error: '', lastTick: 1000000 }) });
  assert.match(wrap.innerHTML, /class="health-pill amber"[^>]*><i><\/i><span>Stale</);
  socket.onmessage({ data: JSON.stringify({ type: 'status', mode: 'live', market: 'open', error: '', lastTick: 1000000 }) });
  socket.onmessage({ data: JSON.stringify({ type: 'activity', activity: { history: false, chain: false, historySyncedAt: Math.floor(Date.now()/1000) } }) });
  assert.match(wrap.innerHTML, /class="health-pill green"[^>]*title="Everything is up to date/);
  socket.onmessage({ data: JSON.stringify({ type: 'activity', activity: { history: false, chain: false, historyError: 'timeout' } }) });
  assert.match(wrap.innerHTML, /class="health-pill amber"[^>]*title="History sync issue: timeout[^>]*><i><\/i><span>Sync issue</);
  socket.onmessage({ data: JSON.stringify({ type: 'status', mode: 'offline', market: 'open', error: 'socket closed', lastTick: 1000000 }) });
  assert.match(wrap.innerHTML, /class="health-pill red"[^>]*><i><\/i><span>Offline</);
});

test('GEX header pills compare distinct chain snapshots even when the page was elsewhere', async () => {
  const expiry = EXPIRIES[0], rows = demoMarket.optionChain(expiry);
  const makeChain = (observedAt, putFactor, callFactor=1) => ({
    expiry, atm: ATM, spot: 25000, observedAt, rows,
    gex: { ...demoMarket.gexSnapshot(expiry), profile: [60,40].map((baseCall,i) => {
      const call=baseCall*callFactor;
      return {
      strike: rows[i].strike, call, put: -call*putFactor, net: call*(1-putFactor),
      };
    }) },
  });
  const makeFeed = chain => ({ mode: 'live', market: 'open', expiry, expiries: [expiry],
    chain, chains: { [expiry]: chain }, quotes: {}, trends: {} });
  const first = makeFeed(makeChain(1000000,.9));
  setLiveState(first);
  const root = { innerHTML: '', addEventListener() {} }, events = new Map();
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root,
    querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.window = { innerWidth: 1920, addEventListener: (event,handler) => events.set(event,handler) };
  globalThis.location = { hash: '#/gex', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async url => String(url)==='/api/state' ? { ok: true, json: async () => first }
    : String(url).startsWith('/api/history') ? { ok: true, json: async () => ({ candles: [] }) }
    : { ok: false, status: 503 };
  let socket;
  globalThis.WebSocket = class { constructor() { socket = this; this.readyState = 1; } };
  await import('../dist/app.js?gex-pill-test');
  await new Promise(resolve => setImmediate(resolve));
  location.hash = '#/';events.get('hashchange')();
  assert.match(root.innerHTML, /gex-metric-pill pending/);
  assert.doesNotMatch(root.innerHTML, /gex-metric-pill up|gex-metric-pill down/);
  location.hash = '#/gex';events.get('hashchange')();
  const second = makeFeed(makeChain(1000180,.5));
  socket.onmessage({ data: JSON.stringify({ type: 'snapshot', state: second }) });
  location.hash = '#/';events.get('hashchange')();
  assert.match(root.innerHTML, /gex-metric-pill up[^>]*><span><small>NET<\/small><b class="positive">\+50<\/b><\/span><i aria-hidden="true">↑/);
  assert.match(root.innerHTML, /gex-metric-pill up[^>]*><span><small>RATIO<\/small><b>33\.3%<\/b><\/span><i aria-hidden="true">↑/);
  socket.onmessage({ data: JSON.stringify({ type: 'snapshot', state: second }) });
  assert.match(root.innerHTML, /gex-metric-pill up/);
  const third = makeFeed(makeChain(1000360,.65,2));
  socket.onmessage({ data: JSON.stringify({ type: 'snapshot', state: third }) });
  assert.match(root.innerHTML, /gex-metric-pill up[^>]*><span><small>NET<\/small><b class="positive">\+70<\/b><\/span><i aria-hidden="true">↑/);
  assert.match(root.innerHTML, /gex-metric-pill down[^>]*><span><small>RATIO<\/small><b>21\.2%<\/b><\/span><i aria-hidden="true">↓/);
  const fourth = makeFeed(makeChain(1000540,.8));
  socket.onmessage({ data: JSON.stringify({ type: 'snapshot', state: fourth }) });
  assert.match(root.innerHTML, /gex-metric-pill down[^>]*><span><small>NET<\/small><b class="positive">\+20<\/b><\/span><i aria-hidden="true">↓/);
  assert.match(root.innerHTML, /gex-metric-pill down[^>]*><span><small>RATIO<\/small><b>11\.1%<\/b><\/span><i aria-hidden="true">↓/);
  const nextDay = makeFeed(makeChain(1000540+86400,.9));
  socket.onmessage({ data: JSON.stringify({ type: 'snapshot', state: nextDay }) });
  assert.match(root.innerHTML, /gex-metric-pill pending/);
  assert.doesNotMatch(root.innerHTML, /gex-metric-pill up|gex-metric-pill down/);
});

test('a setup turning ready raises one alert per setup and side', async () => {
  const expiry = EXPIRIES[0], chain = {
    expiry, atm: ATM, spot: 25000, observedAt: 1000000, rows: demoMarket.optionChain(expiry),
    gex: demoMarket.gexSnapshot(expiry), analytics: { atmIv: 12, nearCeOiChange: 0, nearPeOiChange: 0, skew: 0, pcr: 1, coverage: 'test' },
  };
  const feed = { mode: 'live', market: 'open', activity: { history: false, chain: false },
    expiry, expiries: [expiry], chain, chains: { [expiry]: chain }, quotes: {}, trends: {}, setups: { fresh: true, setups: [] } };
  const root = { innerHTML: '', addEventListener() {} };
  const toasts = [];
  const stack = { querySelectorAll: () => [], appendChild: node => toasts.push(node) };
  const element = () => ({ dataset: {}, classList: { add() {} }, setAttribute() {}, addEventListener() {}, remove() {} });
  globalThis.document = { documentElement: { dataset: { theme: 'dark' } }, getElementById: () => root, hidden: false,
    querySelectorAll: () => [], querySelector: selector => selector === '.toast-stack' ? stack : null,
    createElement: element, body: { appendChild() {} }, addEventListener() {} };
  globalThis.window = { innerWidth: 1920, addEventListener() {} };
  globalThis.location = { hash: '#/', protocol: 'http:', host: '127.0.0.1:4174' };
  globalThis.fetch = async () => ({ ok: true, json: async () => feed });
  let socket;
  globalThis.WebSocket = class { constructor() { socket = this; this.readyState = 1; } };
  await import('../dist/app.js?setup-alert-test');
  await new Promise(resolve => setImmediate(resolve));
  const ready = at => ({ type: 'analysis', direction: null, setups: { fresh: true, at, setups: [
    { key: 'range_breakout', name: 'Range breakout', state: 'ready', side: 'CE', at, summary: '45-min range broke up', room: 120, checks: [] }] } });
  socket.onmessage({ data: JSON.stringify(ready(1000500)) });
  assert.equal(toasts.length, 1);
  assert.match(toasts[0].innerHTML, /Range breakout · CE ready/);
  assert.match(toasts[0].innerHTML, /room 120 pts/);
  assert.match(toasts[0].className, /setup-toast side-ce/);
  socket.onmessage({ data: JSON.stringify(ready(1000500)) });
  socket.onmessage({ data: JSON.stringify(ready(1000800)) });
  assert.equal(toasts.length, 1, 'same setup and side within 20 minutes alerts once');
  socket.onmessage({ data: JSON.stringify(ready(1001800)) });
  assert.equal(toasts.length, 2, 'after the cooldown it alerts again');
});
