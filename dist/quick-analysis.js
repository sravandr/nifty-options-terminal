import { AS_OF, ATM, candles, dataMode, directionSnapshot, marketStatus, optionQuote } from './data.js';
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

function factorStrip(factors){
  return `<div class="factor-strip" aria-label="Weighted directional factors">${factors.map(f=>
    `<span class="factor-cell ${f.score===null?'missing':''}" title="${escapeHtml(`${f.label} · ${Math.round(f.weight*100)}% · ${f.evidence}`)}"><b>${shortNames[f.key]||'?'}</b><strong>${f.score===null?'—':Number(f.score).toFixed(f.key==='expansion'?2:0)}</strong></span>`).join('')}</div>`;
}

function factorDetails(factors,dir){
  return `<details class="factor-details"><summary>Directional factor evidence</summary><div>${factors.map(f=>
    `<p><b>${escapeHtml(f.label)} · ${Math.round(f.weight*100)}%</b><span>${f.score===null?'—':Number(f.score).toFixed(f.key==='expansion'?2:0)} / 5</span><small>${escapeHtml(f.evidence)}</small></p>`).join('')}<p class="factor-formula">S = 0.30T + 0.20W + 0.20V + 0.15R + 0.15O${dir?.scoreRange&&!dir.complete?` · possible range ${dir.scoreRange[0].toFixed(2)}–${dir.scoreRange[1].toFixed(2)}`:''}</p></div></details>`;
}

export function renderContractAttractiveness({expiry,ce,pe}){
  const live=dataMode()!=='demo'&&!!marketStatus()?.chain;
  const spotBars=candles('spot',expiry,'CE',ATM,'1m');
  const asOf=live?(marketStatus()?.lastTick||Date.now()/1000):undefined;
  const rows=[['CE',ce],['PE',pe]].map(([side,strike])=>{
    const quote=optionQuote(side,strike,expiry),assessment=contractAttractiveness(quote,{
      spotBars,optionBars:candles('option',expiry,side,strike,'1m'),asOf});
    const tone=assessment.score===null?'muted':assessment.score<2.5?'negative':assessment.score>=3.5?'positive':'neutral';
    const parts=assessment.components.map(part=>`<span title="${escapeHtml(`${part.label} · ${Math.round(part.weight*100)}% · ${part.detail}`)}">${part.key[0].toUpperCase()} ${part.score??'—'}</span>`).join('');
    const state=live&&marketStatus()?.mode!=='live'||live&&marketStatus()?.market!=='open'?' · snapshot':'';
    return `<div class="contract-assessment"><div class="contract-assessment-main"><span><b>${side}</b> ${Number(strike).toLocaleString('en-IN')}</span><strong class="${tone}" title="${escapeHtml(assessment.method)}">${assessment.score===null?'— / 5':`${assessment.score.toFixed(2)} / 5`} <small>${assessment.label}${state}</small></strong></div><div class="contract-components">${parts}</div></div>`;
  }).join('');
  const source=live?`P: 15m candles · T/D: chain ${AS_OF} · L: spread · heuristic`:'Illustrative intraday contract data';
  return `<section class="contract-attractiveness" aria-label="Intraday contract fit"><div class="contract-assessment-head"><strong>Intraday contract fit</strong><span>CE / PE · same rules</span></div>${rows}<span class="contract-assessment-foot">${source}</span></section>`;
}

export function renderQuickAnalysis({expiry,ce,pe,arrow}){
  const live=dataMode()!=='demo'&&!!marketStatus()?.chain;
  const dir=live?directionSnapshot():demoDirection;
  const valid=!!dir?.available&&Number.isFinite(dir.score);
  const actionable=valid&&dir.complete&&(!live||marketStatus()?.mode==='live'&&marketStatus()?.market==='open');
  const step=valid?dir.step:null;
  const factors=dir?.factors||[];
  const sentiment=valid?dir.sentiment:'Unavailable';
  const action=actionable?dir.action:'No trade / wait';
  const title=valid?`${dir.method} ${factors.map(f=>`${f.label}: ${f.score??'unavailable'}`).join('; ')}`:dir?.method||'Waiting for measured factors';
  const pending=dir?.missing?.length||0;
  const notice=live&&!valid?'Awaiting completed candle evidence':live&&pending?`Provisional · ${pending} factor${pending===1?'':'s'} awaiting data`:'';
  return `<section class="panel quick-panel"><div class="panel-header"><div><span class="eyebrow">WEIGHTED 1–5 · ${live?'FYERS':'ILLUSTRATIVE'}</span><h2>Quick analysis</h2></div><a href="#/analytics" class="icon-link" aria-label="Open Analytics page">${arrow}</a></div><div class="direction-row"><div><span class="muted-label">DIRECTIONAL CONTEXT</span><strong>${escapeHtml(sentiment)}</strong><span class="direction-score">${valid?`${dir.score.toFixed(2)} / 5${actionable?'':' · provisional'}`:'Awaiting evidence'}</span><small class="direction-action">${escapeHtml(action)}</small></div><div class="score-meter ${step!==null&&step<2?'bearish':''} ${!actionable?'provisional':''}" role="img" aria-label="Five-step directional meter: ${escapeHtml(sentiment)}" title="${escapeHtml(title)}">${[0,1,2,3,4].map(i=>`<i class="${i===step?'on':''}"></i>`).join('')}</div></div>${factorStrip(factors)}${notice?`<div class="direction-notice">${escapeHtml(notice)}</div>`:''}${renderContractAttractiveness({expiry,ce,pe})}${live?renderLiveFlow({expiry,ce,pe}):''}${factorDetails(factors,dir)}</section>`;
}
