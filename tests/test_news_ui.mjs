import test from 'node:test';
import assert from 'node:assert/strict';
import {createNewsController,newsItemKey,renderNewsPage} from '../dist/news.js';

const sample={items:[{title:'Nifty <script>alert(1)</script> & Sensex',url:'https://example.com/news?x=1&y=2',source:'Example',feed:'pulse',publishedAt:1791779400,section:'now'}],notices:[],globalItems:[],sources:{pulse:{stale:false,updatedAt:1791779400}}};

test('headline markup is escaped and original article link is safe',()=>{
  const html=renderNewsPage(sample,null);
  assert.match(html,/Nifty &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; Sensex/);
  assert.doesNotMatch(html,/<script>/);
  assert.match(html,/rel="noopener noreferrer"/);
  assert.match(html,/x=1&amp;y=2/);
  const unsafe=renderNewsPage({...sample,items:[{...sample.items[0],url:'javascript:alert(1)'}]},null);
  assert.doesNotMatch(unsafe,/href="javascript:/);
});

test('cached headlines and source delay are labeled',()=>{
  const html=renderNewsPage({...sample,sources:{pulse:{stale:true,updatedAt:1791779400}}},'Could not refresh news.',false,new Set([newsItemKey(sample.items[0])]));
  assert.match(html,/showing cached headlines/);
  assert.match(html,/Cached/);
  assert.match(html,/last available feed/);
  assert.doesNotMatch(html,/news-item-new/);
  const nowSection=html.slice(html.indexOf('Market now'),html.indexOf('Market context'));
  assert.match(nowSection,/Nifty &lt;script&gt;/);
  assert.match(nowSection,/Cached/);
});

test('a failed news request labels the last successful result as cached',()=>{
  const html=renderNewsPage(sample,'Could not refresh news.',false,new Set([newsItemKey(sample.items[0])]));
  assert.match(html,/Cached/);
  assert.match(html,/Feed delayed: Zerodha Pulse/);
  assert.doesNotMatch(html,/news-item-new/);
});

test('global headlines appear below notices and are escaped and marked cached when delayed',()=>{
  const globalItem={title:'US stocks <rally> & oil',url:'https://cnbc.com/world',source:'CNBC',feed:'cnbc',publishedAt:1791779400};
  const data={...sample,globalItems:[globalItem],sources:{...sample.sources,cnbc:{stale:true,updatedAt:1791779400}}};
  const html=renderNewsPage(data,null,false,new Set([newsItemKey(globalItem)]));
  assert.ok(html.indexOf('Trading notices')<html.indexOf('Global markets'));
  assert.match(html,/US stocks &lt;rally&gt; &amp; oil/);
  assert.match(html,/Cached/);
  assert.doesNotMatch(html,/Mark 1 new as seen/);
});

test('controller requests only on active visible News page and respects cadence',async()=>{
  let now=0,visible=false,route='/';
  let timer,changes=0,calls=0;
  const controller=createNewsController({clock:()=>now,isActive:()=>visible&&route==='/news',
    fetcher:async()=>{calls++;return {ok:true,json:async()=>sample}},
    onChange:()=>changes++,setTimer:fn=>{timer=fn;return 1},clearTimer:()=>{timer=null}});
  controller.start();assert.equal(calls,0);
  route='/news';visible=true;controller.start();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);assert.equal(changes,1);
  now=120_000;await timer();assert.equal(calls,1);
  visible=false;controller.stop();now=240_000;assert.equal(timer,null);
  await controller.refresh();assert.equal(calls,1);
  visible=true;controller.start();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,2);
  route='/';controller.stop();now=500_000;await controller.refresh();assert.equal(calls,2);
});

test('new items are highlighted after baseline and stay new until opened',async()=>{
  const values=new Map(),storage={getItem:key=>values.get(key)||null,setItem:(key,value)=>values.set(key,value)};
  let now=0,payload=sample;
  const controller=createNewsController({storage,clock:()=>now,isActive:()=>true,
    fetcher:async()=>({ok:true,json:async()=>payload}),onChange:()=>{},
    setTimer:()=>1,clearTimer:()=>{}});
  controller.start();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(controller.getState().newKeys.size,0);
  const latest={...sample.items[0],title:'Fresh Nifty options update',url:'https://example.com/latest'};
  payload={...sample,items:[latest,...sample.items]};now=180_000;
  await controller.refresh();
  assert.deepEqual([...controller.getState().newKeys],[newsItemKey(latest)]);
  const html=renderNewsPage(payload,null,false,controller.getState().newKeys);
  assert.match(html,/news-item-new/);
  assert.match(html,/>NEW</);
  assert.match(html,/Mark 1 new as seen/);
  const restored=createNewsController({storage,isActive:()=>false,onChange:()=>{}});
  assert.ok(restored.getState().newKeys.has(newsItemKey(latest)));
  assert.equal(restored.markSeen(newsItemKey(latest)),true);
  assert.equal(restored.getState().newKeys.size,0);
  controller.markSeen(newsItemKey(latest));
  now=360_000;await controller.refresh();
  assert.equal(controller.getState().newKeys.size,0);
});

test('a delayed source cannot create a false new badge',async()=>{
  let now=0,payload=sample;
  const controller=createNewsController({storage:{getItem:()=>null,setItem:()=>{}},clock:()=>now,isActive:()=>true,
    fetcher:async()=>({ok:true,json:async()=>payload}),onChange:()=>{},
    setTimer:()=>1,clearTimer:()=>{}});
  controller.start();await new Promise(resolve=>setImmediate(resolve));
  const latest={...sample.items[0],title:'New RBI policy headline',url:'https://example.com/policy'};
  payload={...sample,items:[latest,...sample.items],sources:{pulse:{stale:true,updatedAt:sample.sources.pulse.updatedAt}}};
  now=180_000;await controller.refresh();
  assert.equal(controller.getState().newKeys.size,0);
  payload={...payload,sources:{pulse:{stale:false,updatedAt:sample.sources.pulse.updatedAt+180}}};
  now=360_000;await controller.refresh();
  assert.ok(controller.getState().newKeys.has(newsItemKey(latest)));
  controller.markAllSeen();assert.equal(controller.getState().newKeys.size,0);
});

test('new global headlines use the existing read state',async()=>{
  let now=0,payload=sample;
  const controller=createNewsController({storage:{getItem:()=>null,setItem:()=>{}},clock:()=>now,isActive:()=>true,
    fetcher:async()=>({ok:true,json:async()=>payload}),onChange:()=>{},setTimer:()=>1,clearTimer:()=>{}});
  controller.start();await new Promise(resolve=>setImmediate(resolve));
  const globalItem={title:'US stocks fall after inflation report',url:'https://cnbc.com/us-stocks',source:'CNBC',feed:'cnbc',publishedAt:1791779400};
  payload={...sample,globalItems:[globalItem],sources:{...sample.sources,cnbc:{stale:false,updatedAt:1791779400}}};
  now=180_000;await controller.refresh();
  assert.ok(controller.getState().newKeys.has(newsItemKey(globalItem)));
});
