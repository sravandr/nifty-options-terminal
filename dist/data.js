import { bucketOf } from './session.js';
/** @typedef {'CE'|'PE'} OptionSide */
/** @typedef {{time:number,open:number,high:number,low:number,close:number}} Candle */
/** @typedef {{side:OptionSide,strike:number,expiry:string,ltp:number,bid:number,ask:number,oi:number,oiChange:number,volume:number,iv:number,delta:number,theta:number}} OptionQuote */
/** @typedef {{strike:number,ce:OptionQuote,pe:OptionQuote}} ChainRow */
/** @typedef {{label:string,value:number,tone:string}} GexLevel */

export let EXPIRIES = ['29 SEP 2026','06 OCT 2026','13 OCT 2026'];
export let SPOT = 25428.65;
export let FUTURE = 25447.20;
export let ATM = 25450;
export let AS_OF = '25 Sep 2026 · 15:24 IST';
export const TIMEFRAMES = ['1m','5m','15m','1h','1D'];
// A missing value prints as a dash; it must never throw or print "null".
export const fmt = (n,d=2) => n===null||n===undefined||Number.isNaN(n)?'—':n.toLocaleString('en-IN',{minimumFractionDigits:d,maximumFractionDigits:d});
/** The one compact number format: thousands (K), lakhs (L), crores (Cr); a dash when missing. */
export function compactAmount(value){
  if(typeof value!=='number'||!Number.isFinite(value))return '—';
  const abs=Math.abs(value),sign=value<0?'−':'';
  return abs>=1e7?`${sign}${fmt(abs/1e7,2)}Cr`:abs>=1e5?`${sign}${fmt(abs/1e5,1)}L`:abs>=1e3?`${sign}${fmt(abs/1e3,1)}K`:`${sign}${fmt(abs,0)}`;
}
export const short = compactAmount;
/** Size of a value relative to the largest one shown (0–1), for shading and bar lengths. */
export const scaleShare=(value,max)=>Number.isFinite(value)&&value!==null&&max>0?Math.min(1,Math.abs(value)/max):0;
const round=(n,d=2)=>Number(n.toFixed(d));
const expiryWeight=e=>Math.max(0,fixtureExpiries.indexOf(e));

/** @param {OptionSide} side @param {number} strike @param {string} expiry @returns {OptionQuote} */
function demoOptionQuote(side,strike,expiry){
  const distance=strike-fixtureAtm;
  const intrinsic=side==='CE'?Math.max(0,fixtureSpot-strike):Math.max(0,strike-fixtureSpot);
  const timeValue=(78+expiryWeight(expiry)*31)*Math.exp(-Math.abs(distance)/300);
  const ltp=round(intrinsic+timeValue+4+Math.sin(strike/70+expiryWeight(expiry))*2);
  const spread=round(Math.max(.65,ltp*.009));
  const oi=Math.round((68+165*Math.exp(-Math.abs(distance)/270)+Math.abs(Math.sin(strike/48))*72)*1000*(side==='PE'?.94+expiryWeight(expiry)*.04:1));
  const oiChange=Math.round((Math.sin(strike/66+(side==='CE'?.4:1.7))*22+(side==='PE'?9:3))*1000);
  const signedDelta=.5-Math.atan(distance/180)/Math.PI;
  return {side,strike,expiry,ltp,bid:round(ltp-spread/2),ask:round(ltp+spread/2),oi,oiChange,volume:Math.round(oi*(.45+Math.abs(Math.cos(strike/95))*.6)),iv:round(11.6+Math.abs(distance)/215+expiryWeight(expiry)*.5+(side==='PE'?1.2:0),1),delta:round(side==='CE'?signedDelta:signedDelta-1,2),theta:round(-(3.8+timeValue/32+expiryWeight(expiry)*.6),2)};
}

/** @param {string} expiry @returns {ChainRow[]} */
function demoOptionChain(expiry){return Array.from({length:19},(_,i)=>{const strike=fixtureAtm+(i-9)*50;return {strike,ce:demoOptionQuote('CE',strike,expiry),pe:demoOptionQuote('PE',strike,expiry)}})}

const start=Math.floor(Date.parse('2026-09-25T03:45:00Z')/1000);
/** @param {'future'|'spot'|'vix'|'option'} kind @param {string} expiry @param {OptionSide} side @param {number} strike @returns {Candle[]} */
function fiveMinuteCandles(kind,expiry,side,strike){
  const selected=demoOptionQuote(side,strike,expiry);
  const base=kind==='future'?25350:kind==='spot'?25330:kind==='vix'?12.9:Math.max(9,selected.ltp*.6);
  const drift=kind==='vix'?-.008:kind==='option'?(side==='CE'?.95:-.43):1.55;
  const amp=kind==='vix'?.1:kind==='option'?3.9:9.8;
  let previous=base;
  const series=Array.from({length:74},(_,i)=>{const wave=Math.sin(i*.31+(kind==='future'?.35:kind==='vix'?1.7:0))*amp;const impulse=Math.cos(i*.91+(side==='PE'?1.8:.3))*amp*.48;const open=previous;const close=Math.max(1,open+drift+wave*.32+impulse*.46);const wick=Math.abs(Math.sin(i*1.73))*amp*.75+amp*.2;previous=close;return {time:start+i*300,open,high:Math.max(open,close)+wick,low:Math.max(.1,Math.min(open,close)-wick*.77),close}});
  const target=kind==='future'?fixtureFuture:kind==='spot'?fixtureSpot:kind==='vix'?12.84:selected.ltp;
  const scale=target/series.at(-1).close;
  return series.map(p=>({time:p.time,open:round(p.open*scale),high:round(p.high*scale),low:round(p.low*scale),close:round(p.close*scale)}));
}

function aggregate(series,size){
  const result=[];
  for(let i=0;i<series.length;i+=size){
    const group=series.slice(i,i+size);
    result.push({time:group[0].time,open:group[0].open,high:Math.max(...group.map(p=>p.high)),low:Math.min(...group.map(p=>p.low)),close:group.at(-1).close});
  }
  return result;
}

function oneMinuteCandles(series){
  return series.flatMap((parent,i)=>{
    const range=parent.high-parent.low;
    let previous=parent.open;
    return Array.from({length:5},(_,j)=>{
      const close=j===4?parent.close:Math.max(parent.low,Math.min(parent.high,parent.open+(parent.close-parent.open)*(j+1)/5+Math.sin(i*1.7+j*2.1)*range*.08));
      const high=j===1?parent.high:Math.min(parent.high,Math.max(previous,close)+range*.06);
      const low=j===3?parent.low:Math.max(parent.low,Math.min(previous,close)-range*.06);
      const candle={time:parent.time+j*60,open:round(previous),high:round(high),low:round(low),close:round(close)};
      previous=close;
      return candle;
    });
  });
}

function priorTradingDays(count){
  const days=[];
  for(let offset=1;days.length<count;offset++){
    const day=new Date((start-offset*86400)*1000).getUTCDay();
    if(day!==0&&day!==6)days.unshift(start-offset*86400);
  }
  return days;
}

function historicalCandles(series,kind,timeframe){
  const first=series[0],last=series.at(-1);
  const span=kind==='vix'?.2:kind==='option'?Math.max(4,first.open*.08):35;
  if(timeframe==='1h'){
    const days=priorTradingDays(4),history=[];
    let previous=Math.max(.1,first.open-span*1.8);
    days.forEach((day,d)=>{
      for(let hour=0;hour<7;hour++){
        const i=d*7+hour,target=first.open-span*(1.6-i/28)+Math.sin(i*.57)*span*.4;
        const close=Math.max(.1,target),wick=span*(.25+Math.abs(Math.cos(i*.9))*.18);
        history.push({time:day+hour*3600,open:round(previous),high:round(Math.max(previous,close)+wick),low:round(Math.max(.1,Math.min(previous,close)-wick)),close:round(close)});
        previous=close;
      }
    });
    return [...history,...aggregate(series,12)];
  }
  const days=priorTradingDays(24),history=[];
  let previous=Math.max(.1,first.open-span*2);
  days.forEach((day,i)=>{
    const target=Math.max(.1,first.open-span*(1.8-i/24)+Math.sin(i*.7)*span*.55);
    const wick=span*(.45+Math.abs(Math.cos(i*.61))*.4);
    history.push({time:day,open:round(previous),high:round(Math.max(previous,target)+wick),low:round(Math.max(.1,Math.min(previous,target)-wick)),close:round(target)});
    previous=target;
  });
  return [...history,{time:first.time,open:first.open,high:Math.max(...series.map(p=>p.high)),low:Math.min(...series.map(p=>p.low)),close:last.close}];
}

const candleCache=new Map();
/** @param {'future'|'spot'|'vix'|'option'} kind @param {string} expiry @param {OptionSide} side @param {number} strike @param {'1m'|'5m'|'15m'|'1h'|'1D'} timeframe @returns {Candle[]} */
function demoCandles(kind,expiry=fixtureExpiries[0],side='CE',strike=fixtureAtm,timeframe='5m'){
  const frame=TIMEFRAMES.includes(timeframe)?timeframe:'5m';
  const key=`${kind}|${expiry}|${side}|${strike}|${frame}`;
  if(candleCache.has(key))return candleCache.get(key);
  const base=fiveMinuteCandles(kind,expiry,side,strike);
  const result=frame==='1m'?oneMinuteCandles(base):frame==='15m'?aggregate(base,3):frame==='1h'||frame==='1D'?historicalCandles(base,kind,frame):base;
  candleCache.set(key,result);
  return result;
}

/** @param {string} expiry */
function demoGexSnapshot(expiry){
  const shift=expiryWeight(expiry)*50;
  const levels=[{label:'CALL WALL',value:25600+shift,tone:'call'},{label:'SPOT',value:fixtureSpot,tone:'spot'},{label:'GEX FLIP',value:25370+shift,tone:'flip'},{label:'PUT WALL',value:25200+shift,tone:'put'}];
  const profile=Array.from({length:13},(_,i)=>{const strike=25150+i*50;const call=round(14+58*Math.exp(-Math.pow((strike-(25600+shift))/150,2))+Math.sin(i*2)*5,1);const put=round(-12-51*Math.exp(-Math.pow((strike-(25200+shift))/150,2))+Math.cos(i*1.4)*4,1);return {strike,call,put,net:round(call+put,1)}});
  return {levels,profile};
}

function demoAnalysisSnapshot(expiry){const w=expiryWeight(expiry),near=demoOptionChain(expiry).filter(r=>Math.abs(r.strike-fixtureAtm)<=100),peChange=near.reduce((sum,r)=>sum+r.pe.oiChange,0),ceChange=near.reduce((sum,r)=>sum+r.ce.oiChange,0),signed=n=>`${n>=0?'+':'−'}${short(Math.abs(n))}`;return [
  {label:'ATM IV',value:`${round(12.2+w*.5,1)}%`,change:'+0.6 pp',tone:'up',target:'volatility'},
  {label:'NEAR-ATM ΔOI',value:`${signed(peChange)} PE`,change:`CE ${signed(ceChange)}`,tone:'up',target:'positioning'},
  {label:'25Δ SKEW',value:`${round(2.4+w*.3,1)} pp`,change:'+0.3 pp',tone:'up',target:'volatility'},
  {label:'OI PCR',value:`${round(.94+w*.04,2)}`,change:'+0.05 today',tone:'up',target:'positioning'},
]}

/** Data-layer seam: replace these fixture methods with a timestamped market feed later. */
const fixtureExpiries=[...EXPIRIES],fixtureSpot=SPOT,fixtureFuture=FUTURE,fixtureAtm=ATM,fixtureAsOf=AS_OF;
let feed=null;
const liveBars=new Map();
// Only option candles depend on expiry, side and strike. Spot, futures and VIX must not be keyed by the
// current ATM or selected expiry, or a chain refresh or expiry switch would hide their loaded history.
// A futures rollover is still detected by symbol in setLiveState.
const key=(kind,expiry,side,strike)=>kind==='option'?`${kind}|${expiry}|${side}|${strike}`:`${kind}|||`;
const stamp=t=>new Date(t*1000).toLocaleString('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit',hour12:false})+' IST';
let generation=0;
// Each live record keeps a revision log of the earliest candle time touched by each
// change, so aggregated timeframes and indicators only recompute the changed tail.
function makeRecord(symbol,bars,historyComplete){return {symbol,bars,historyComplete,gen:++generation,rev:0,edits:[],frames:new Map()}}
function touch(record,time){record.rev++;record.edits.push({rev:record.rev,time});if(record.edits.length>512)record.edits.splice(0,256)}
function changedSince(record,gen,rev){
  if(!record||record.gen!==gen)return -Infinity;
  if(rev===record.rev)return null;
  if(!record.edits.length||record.edits[0].rev>rev+1)return -Infinity;
  let earliest=Infinity;for(const edit of record.edits)if(edit.rev>rev&&edit.time<earliest)earliest=edit.time;
  return earliest;
}
const firstAtOrAfter=(rows,time)=>{let low=0,high=rows.length;while(low<high){const mid=(low+high)>>1;if(rows[mid].time<time)low=mid+1;else high=mid}return low};
export const dataMode=()=>feed?.mode||'demo';
export const marketStatus=()=>feed;
export const directionSnapshot=()=>feed?.direction;
export const chainTrend=expiry=>feed?.trends?.[expiry]||[];
export function setLiveState(next){
  feed=next;
  if(!next?.chain)return;
  for(const [id, record] of liveBars){
    const [kind, expiry, side, strike] = id.split('|');
    const chain = next.chains?.[expiry] || (next.chain.expiry === expiry ? next.chain : null);
    const expected = kind==='spot'?'NSE:NIFTY50-INDEX':kind==='vix'?'NSE:INDIAVIX-INDEX':
      kind==='future'?next.futureSymbol:chain?.rows.find(row=>row.strike===Number(strike))?.[side.toLowerCase()]?.symbol;
    if((kind==='future'||expected) && record.symbol!==expected)liveBars.delete(id);
  }
  EXPIRIES=next.expiries?.length?next.expiries:fixtureExpiries;
  SPOT=next.quotes?.['NSE:NIFTY50-INDEX']?.ltp||next.chain.spot;
  FUTURE=next.quotes?.[next.futureSymbol]?.ltp??null;
  ATM=next.chain.atm;
  AS_OF=stamp(next.chain.observedAt);
}
/** Apply one routine chain refresh without replacing the rest of the live state. */
export function updateLiveChain(expiry,chain,trend){
  if(!feed||!chain)return false;
  feed.chains={...(feed.chains||{}),[expiry]:chain};
  if(trend)feed.trends={...(feed.trends||{}),[expiry]:trend};
  if(feed.expiry===expiry||feed.chain?.expiry===expiry){
    feed.chain=chain;feed.chainAt=chain.observedAt;
    ATM=chain.atm;AS_OF=stamp(chain.observedAt);
    if(!feed.quotes?.['NSE:NIFTY50-INDEX']?.ltp)SPOT=chain.spot;
    return true;
  }
  return false;
}
function applyLiveBar(symbol,bar){
  if(!bar)return;
  for(const record of liveBars.values())if(record.symbol===symbol){
    const bars=record.bars,last=bars.at(-1);
    if(!last||bar.time>last.time)bars.push(bar);
    else if(bar.time===last.time)bars[bars.length-1]=bar;
    else{const i=firstAtOrAfter(bars,bar.time);if(bars[i]?.time===bar.time)bars[i]=bar;else bars.splice(i,0,bar)}
    touch(record,bar.time);
  }
}
/** `closed` holds each finished minute's final candle; it is applied before the forming candles. */
export function updateLiveQuotes(quotes,forming,lastTick,closed){
  if(!feed)return;
  Object.assign(feed.quotes,quotes);
  feed.lastTick=lastTick;
  SPOT=feed.quotes['NSE:NIFTY50-INDEX']?.ltp||SPOT;
  FUTURE=feed.quotes[feed.futureSymbol]?.ltp??FUTURE;
  for(const [symbol,bars] of Object.entries(closed||{}))for(const bar of bars||[])applyLiveBar(symbol,bar);
  for(const [symbol,bar] of Object.entries(forming||{}))applyLiveBar(symbol,bar);
}
export function setLiveHistory(kind,expiry,side,strike,symbol,bars,historyComplete=false){
  const id=key(kind,expiry,side,strike),record=liveBars.get(id),previous=record?.bars||[];
  const sorted=[...bars].sort((a,b)=>a.time-b.time);
  const changed=record?.symbol!==symbol||record?.historyComplete!==historyComplete||previous.length!==sorted.length||previous.some((bar,i)=>Object.keys(bar).some(field=>bar[field]!==sorted[i]?.[field]));
  if(changed||!record)liveBars.set(id,makeRecord(symbol,sorted,historyComplete));
  return changed||!previous.length;
}
/** Replace only candles at or after `since` (an incremental /api/history?since= reply). */
export function mergeLiveHistory(kind,expiry,side,strike,symbol,bars,since,historyComplete=false){
  const id=key(kind,expiry,side,strike),record=liveBars.get(id);
  if(!record||record.symbol!==symbol||!Number.isFinite(since))return setLiveHistory(kind,expiry,side,strike,symbol,bars,historyComplete);
  const tail=[...bars].sort((a,b)=>a.time-b.time),from=firstAtOrAfter(record.bars,since);
  const old=record.bars.slice(from);
  let first=0;
  while(first<old.length&&first<tail.length&&Object.keys(old[first]).every(field=>old[first][field]===tail[first][field])&&
        Object.keys(tail[first]).length===Object.keys(old[first]).length)first++;
  const completeChanged=record.historyComplete!==historyComplete;
  record.historyComplete=historyComplete;
  if(first===old.length&&first===tail.length)return completeChanged;
  record.bars=record.bars.slice(0,from).concat(tail);
  touch(record,Math.min(old[first]?.time??Infinity,tail[first]?.time??Infinity));
  return true;
}
/** Every series with loaded candles, whether or not a chart is showing it. */
export function loadedSeries(){
  return [...liveBars].map(([id,record])=>{const [kind,expiry,side,strike]=id.split('|');
    return {kind,expiry,side,strike:Number(strike)||null,symbol:record.symbol,last:record.bars.at(-1)?.time??null}});
}
export const lastLiveCandleTime=(kind,expiry,side,strike)=>liveBars.get(key(kind,expiry,side,strike))?.bars.at(-1)?.time??null;
export const hasLiveCandles=(kind,expiry,side,strike)=>liveBars.has(key(kind,expiry,side,strike));
export const liveHistoryComplete=(kind,expiry,side,strike)=>liveBars.get(key(kind,expiry,side,strike))?.historyComplete===true;
// A live bid or ask of 0 means the book has none: show it. Only a field the socket did not send keeps the chain's value.
const liveSide=(live,saved)=>live===null||live===undefined||live===''||!Number.isFinite(Number(live))?saved:Number(live);
export function optionQuote(side,strike,expiry){
  const chain=feed?.chains?.[expiry]||(feed?.chain?.expiry===expiry?feed.chain:null);
  if(chain){
    const row=chain.rows.find(r=>r.strike===Number(strike));
    if(row){const value={...row[side.toLowerCase()]},quote=feed.quotes?.[value.symbol];
      if(quote){value.ltp=quote.ltp;value.bid=liveSide(quote.bid,value.bid);value.ask=liveSide(quote.ask,value.ask)}
      return value}
  }
  // Demo fixtures are for demo mode only. With a live feed, an unknown contract has no data.
  return feed?.chain?missingQuote(side,strike,expiry):demoOptionQuote(side,strike,expiry);
}
function missingQuote(side,strike,expiry){
  return {side,strike:Number(strike),expiry,symbol:'',missing:true,ltp:null,bid:null,ask:null,oi:null,oiChange:null,volume:null,iv:null,delta:null,theta:null};
}
export function optionChain(expiry){
  const chain=feed?.chains?.[expiry]||(feed?.chain?.expiry===expiry?feed.chain:null);
  if(chain)return chain.rows.map(r=>({strike:r.strike,ce:optionQuote('CE',r.strike,expiry),pe:optionQuote('PE',r.strike,expiry)}));
  return feed?.chain?[]:demoOptionChain(expiry);
}
function aggregateLive(bars,frame){
  if(frame==='1m')return bars.slice();
  const output=[];let previous=null;
  for(const bar of bars){
    const bucket=bucketOf(bar.time,frame);
    if(bucket!==previous){output.push({...bar,time:bucket});previous=bucket}
    else{const last=output.at(-1);last.high=Math.max(last.high,bar.high);last.low=Math.min(last.low,bar.low);last.close=bar.close;last.volume=(last.volume||0)+(bar.volume||0)}
  }
  return output;
}
function liveFrame(id,record,frame){
  const cached=record.frames.get(frame);
  if(cached&&cached.gen===record.gen&&cached.rev===record.rev)return cached.points;
  let points;
  const since=cached?changedSince(record,cached.gen,cached.rev):-Infinity;
  if(since===null)points=cached.points;
  else if(!Number.isFinite(since))points=aggregateLive(record.bars,frame);
  else{
    // Re-aggregate only from the bucket containing the earliest change.
    const bucket=bucketOf(since,frame),keep=firstAtOrAfter(cached.points,bucket);
    points=cached.points.slice(0,keep).concat(aggregateLive(record.bars.slice(firstAtOrAfter(record.bars,bucket)),frame));
  }
  points.meta={id,gen:record.gen,rev:record.rev,frame};
  record.frames.set(frame,{gen:record.gen,rev:record.rev,points});
  return points;
}
/** Index of the first candle in `next` that may differ from `previous` (0 = everything). */
export function candleChangeIndex(previous,next){
  const a=previous?.meta,b=next?.meta;
  if(!a||!b||a.id!==b.id||a.frame!==b.frame||a.gen!==b.gen)return 0;
  if(a.rev===b.rev)return next.length;
  const record=liveBars.get(b.id);if(!record)return 0;
  const since=changedSince(record,a.gen,a.rev);
  if(since===null)return next.length;
  if(!Number.isFinite(since))return 0;
  return Math.min(firstAtOrAfter(next,bucketOf(since,b.frame)),previous.length);
}
export function candles(kind,expiry=feed?.expiry||EXPIRIES[0],side='CE',strike=ATM,timeframe='5m'){
  const id=key(kind,expiry,side,strike),record=liveBars.get(id);
  return record?liveFrame(id,record,TIMEFRAMES.includes(timeframe)?timeframe:'5m'):feed?.chain?[]:demoCandles(kind,expiry,side,strike,timeframe);
}
export function gexSnapshot(expiry){return feed?.chains?.[expiry]?.gex||(feed?.chain?.expiry===expiry?feed.chain.gex:feed?.chain?{levels:[],profile:[],curve:[],method:'Waiting for the selected expiry chain snapshot.'}:demoGexSnapshot(expiry))}
export function displayGexProfile(profile,rows){
  const valid=rows?.length?new Set(rows.filter(row=>Number(row.ce?.iv)>0||Number(row.pe?.iv)>0).map(row=>row.strike)):null;
  return (profile||[]).filter(point=>(!valid||valid.has(point.strike))&&
    (Math.abs(point.call||0)>0||Math.abs(point.put||0)>0||Math.abs(point.net||0)>0));
}
/** Drop near-zero strikes from both ends; keep every strike between, and the levels with one strike of padding. */
export function trimGexProfile(profile,levels=[],threshold=.02){
  const points=profile||[],size=p=>Math.abs(p.call||0)+Math.abs(p.put||0),max=Math.max(0,...points.map(size));
  if(points.length<3||!(max>0))return points;
  let first=points.findIndex(p=>size(p)>=max*threshold),last=points.length-1-[...points].reverse().findIndex(p=>size(p)>=max*threshold);
  for(const value of (levels||[]).map(level=>Number(level.value)).filter(Number.isFinite)){
    const index=points.findIndex(p=>p.strike>=value);
    if(index<0)last=points.length-1;else{first=Math.min(first,Math.max(0,index-1));last=Math.max(last,index)}
  }
  return points.slice(Math.max(0,first-1),Math.min(points.length,last+2));
}
/** The `count` plotted strikes nearest spot, in strike order: a fixed-size window for the GEX levels panel. */
export function gexWindow(profile,rows,spot,count=10){
  const visible=displayGexProfile(profile,rows);
  if(!Number.isFinite(spot))return visible.slice(0,count);
  return [...visible].sort((a,b)=>Math.abs(a.strike-spot)-Math.abs(b.strike-spot)||a.strike-b.strike).slice(0,count).sort((a,b)=>a.strike-b.strike);
}
export function compactGexProfile(profile,levels,rows){
  const visible=displayGexProfile(profile,rows);
  const values=(levels||[]).map(level=>Number(level.value)).filter(Number.isFinite);
  const strikes=[...new Set((profile||[]).map(point=>Number(point.strike)).filter(Number.isFinite))].sort((a,b)=>a-b);
  if(!visible.length||!values.length||strikes.length<2)return visible;
  const steps=strikes.slice(1).map((strike,index)=>strike-strikes[index]).filter(step=>step>0);
  const step=Math.min(...steps),anchor=strikes[0];
  const lower=anchor+(Math.floor((Math.min(...values)-anchor)/step)-1)*step;
  const upper=anchor+(Math.ceil((Math.max(...values)-anchor)/step)+1)*step;
  return visible.filter(point=>point.strike>=lower&&point.strike<=upper);
}
export function analysisSnapshot(expiry){
  const a=feed?.chains?.[expiry]?.analytics||(feed?.chain?.expiry===expiry?feed.chain.analytics:null);
  if(!a&&feed?.chain)return ['ATM IV','NEAR-ATM ΔOI','25Δ SKEW','OI PCR'].map((label,i)=>({label,value:'—',change:'Waiting for chain',target:i%3?'positioning':'volatility'}));
  if(!a)return demoAnalysisSnapshot(expiry);
  const signed=n=>`${n>=0?'+':'−'}${short(Math.abs(n))}`;
  return [{label:'ATM IV',value:a.atmIv?`${fmt(a.atmIv,1)}%`:'—',change:'Chain snapshot',target:'volatility'},
    {label:'NEAR-ATM ΔOI',value:`${signed(a.nearPeOiChange)} PE`,change:`CE ${signed(a.nearCeOiChange)}`,target:'positioning'},
    {label:'25Δ SKEW',value:a.skew===null?'—':`${fmt(a.skew,1)} pp`,change:'PE − CE',target:'volatility'},
    {label:'OI PCR',value:a.pcr===null?'—':fmt(a.pcr,2),change:a.coverage,target:'positioning'}];
}
export const demoMarket={expiries:fixtureExpiries,timeframes:TIMEFRAMES,asOf:fixtureAsOf,spot:fixtureSpot,future:fixtureFuture,atm:fixtureAtm,
  optionChain:demoOptionChain,candles:demoCandles,gexSnapshot:demoGexSnapshot,analysisSnapshot:demoAnalysisSnapshot};
