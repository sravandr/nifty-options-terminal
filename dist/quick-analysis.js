import { AS_OF, ATM, SPOT, candles, dataMode, directionSnapshot, marketStatus, optionQuote } from './data.js';
import { contractAttractiveness } from './contract-attractiveness.js';
import { renderLiveFlow } from './intraday.js';

const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const shortNames={trend:'T',vwap:'W',volume:'V',opening_range:'R',expansion:'O'};
const demoFactors=[
  ['trend','Trend & momentum',.30,5],
  ['vwap','Futures session VWAP alignment',.20,4],
  ['volume','Price–volume confirmation',.20,5],
  ['opening_range','Opening range breakout & hold',.15,4],
  ['expansion','Volatility-adjusted expansion',.15,3],
];
const demoDirection={available:true,complete:true,score:4.35,step:4,
  sentiment:'Strongly bullish',action:'Strong CE bias',
  factors:demoFactors.map(([key,label,weight,score])=>({key,label,weight,score,evidence:'Illustrative demo input'})),
  missing:[],method:'Illustrative weighted example; no live scoring.'};
const isLive=()=>dataMode()!=='demo'&&!!marketStatus()?.chain;
const scoreText=(f)=>f.score===null?'—':Number(f.score).toFixed(f.key==='expansion'?2:0);
const toneOf=score=>score===null||score===undefined?'muted':score<2.5?'negative':score>=3.5?'positive':'neutral';

/** Current direction, whether it may issue a bias, and which option side that bias favors. */
export function directionState(){
  const live=isLive(),dir=live?directionSnapshot():demoDirection;
  const valid=!!dir?.available&&Number.isFinite(dir.score);
  const actionable=valid&&dir.complete&&(!live||marketStatus()?.mode==='live'&&marketStatus()?.market==='open');
  const bias=actionable?(/\bCE\b/.test(dir.action)?'CE':/\bPE\b/.test(dir.action)?'PE':null):null;
  return {live,dir,valid,actionable,bias};
}

function factorStrip(factors){
  return `<div class="factor-strip" aria-label="Weighted directional factors">${factors.map(f=>
    `<span class="factor-cell ${f.score===null?'missing':''} tone-${toneOf(f.score)}" title="${escapeHtml(`${f.label} · ${Math.round(f.weight*100)}% · ${f.evidence}`)}"><b>${shortNames[f.key]||'?'}</b><strong>${scoreText(f)}</strong></span>`).join('')}</div>`;
}

function factorDetails(factors,dir,open){
  return `<details class="factor-details"${open?' open':''}><summary>Factor evidence</summary><div>${factors.map(f=>
    `<p><b>${shortNames[f.key]||'?'} · ${escapeHtml(f.label)} · ${Math.round(f.weight*100)}%</b><span>${scoreText(f)} / 5</span><small>${escapeHtml(f.evidence)}</small></p>`).join('')}<p class="factor-formula">S = 0.30T + 0.20W + 0.20V + 0.15R + 0.15O${dir?.scoreRange&&!dir.complete?` · possible range ${dir.scoreRange[0].toFixed(2)}–${dir.scoreRange[1].toFixed(2)}`:''}</p></div></details>`;
}

/** Direction block; replaced alone when a new analysis arrives so scroll and open evidence survive. */
export function renderDirection({evidenceOpen=false}={}){
  const {live,dir,valid,actionable,bias}=directionState();
  const step=valid?dir.step:null,factors=dir?.factors||[];
  const sentiment=valid?dir.sentiment:'Unavailable';
  const action=actionable?dir.action:'No trade / wait';
  const title=valid?`${dir.method} ${factors.map(f=>`${f.label}: ${f.score??'unavailable'}`).join('; ')}`:dir?.method||'Waiting for measured factors';
  const pending=dir?.missing?.length||0;
  const notice=live&&!valid?'Awaiting completed candle evidence':live&&pending?`Provisional · ${pending} factor${pending===1?'':'s'} awaiting data`:'';
  const meterTone=step===null?'':step<2?'bearish':step===2?'neutral':'';
  const actionTone=bias==='CE'?'positive':bias==='PE'?'negative':'muted';
  return `<div class="qa-direction"><div class="direction-row"><div class="direction-main"><span class="muted-label">DIRECTION</span><strong class="direction-sentiment">${escapeHtml(sentiment)}</strong><span class="direction-score">${valid?`${dir.score.toFixed(2)} / 5${actionable?'':' · provisional'}`:'Awaiting evidence'}</span></div><div class="direction-side"><div class="score-meter ${meterTone} ${!actionable?'provisional':''}" role="img" aria-label="Five-step directional meter: ${escapeHtml(sentiment)}" title="${escapeHtml(title)}">${[0,1,2,3,4].map(i=>`<i class="${i===step?'on':''}"></i>`).join('')}</div><span class="direction-action ${actionTone}">${escapeHtml(action)}</span></div></div>${factorStrip(factors)}${notice?`<div class="direction-notice">${escapeHtml(notice)}</div>`:''}${factorDetails(factors,dir,evidenceOpen)}</div>`;
}

export function renderContractAttractiveness({expiry,ce,pe}){
  const {live,bias}=directionState();
  const spotBars=candles('spot',expiry,'CE',ATM,'1m');
  const asOf=live?(marketStatus()?.lastTick||Date.now()/1000):undefined;
  const snapshot=live&&(marketStatus()?.mode!=='live'||marketStatus()?.market!=='open');
  const rows=[['CE',ce],['PE',pe]].map(([side,strike])=>{
    const quote=optionQuote(side,strike,expiry),assessment=contractAttractiveness(quote,{
      spotBars,optionBars:candles('option',expiry,side,strike,'1m'),asOf,spot:SPOT});
    const response=assessment.response;
    const biasTag=bias===null?'<span class="ca-bias muted" title="Direction has no actionable bias">—</span>':
      bias===side?'<span class="ca-bias positive" title="This side matches the directional bias">With bias</span>':
      '<span class="ca-bias negative" title="This side opposes the directional bias">Against</span>';
    const parts=assessment.components.map(part=>`<span title="${escapeHtml(`${part.label} · ${Math.round(part.weight*100)}% · ${part.detail}`)}">${part.key[0].toUpperCase()} ${part.score??'—'}</span>`).join('');
    return `<div class="contract-assessment ${bias===side?'with-bias':''}"><div class="contract-assessment-main"><span class="ca-name"><b>${side}</b> ${Number(strike).toLocaleString('en-IN')}</span>${biasTag}<span class="ca-response ${toneOf(response.score)}" title="${escapeHtml(`15m premium response · ${response.detail}`)}">${response.score??'—'}<small>/5</small></span><strong class="ca-quality ${toneOf(assessment.score)}" title="${escapeHtml(assessment.method)}">${assessment.score===null?'—':assessment.score.toFixed(2)} <small>${assessment.label}${snapshot?' · snapshot':''}</small></strong></div><div class="contract-components">${parts}</div></div>`;
  }).join('');
  const head='<div class="contract-assessment-main ca-header"><span>CONTRACT</span><span>BIAS</span><span title="Premium move over the last 15 completed 1m candles, in the option\'s favor">15M RESP</span><span>QUALITY</span></div>';
  const source=live?`Quality: L spread · D delta · T 15m theta vs 1σ · chain ${AS_OF} · Response: last 15 × 1m candles · heuristic`:'Illustrative intraday contract data';
  return `<section class="contract-attractiveness" aria-label="Contract quality"><div class="contract-assessment-head"><strong>Contract quality</strong><span>CE / PE · same rules</span></div>${head}${rows}<span class="contract-assessment-foot">${source}</span></section>`;
}

export function renderQuickAnalysis({expiry,ce,pe,arrow}){
  const live=isLive();
  return `<section class="panel quick-panel"><div class="panel-header"><div><span class="eyebrow">WEIGHTED 1–5 · ${live?'FYERS':'ILLUSTRATIVE'}</span><h2>Quick analysis</h2></div><a href="#/analytics" class="icon-link" aria-label="Open Analytics page">${arrow}</a></div>${renderDirection()}${renderContractAttractiveness({expiry,ce,pe})}${live?renderLiveFlow({expiry,ce,pe}):''}</section>`;
}
