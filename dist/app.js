import { EXPIRIES, TIMEFRAMES, SPOT, FUTURE, ATM, AS_OF, fmt, short, scaleShare, compactAmount, optionQuote, optionChain, candles, gexSnapshot, displayGexProfile, gexWindow, analysisSnapshot, dataMode, marketStatus, trimGexProfile, chainTrend, setLiveState, updateLiveChain, updateLiveQuotes, setLiveHistory, mergeLiveHistory, loadedSeries, lastLiveCandleTime, hasLiveCandles, liveHistoryComplete } from './data.js';
import { renderBreadthWidget } from './breadth.js';
import { volDriftCard, dexCard, combinedDex, expectedMoveCard, expectedMoveLevels, expectedMoveEdges, levelShifts, istDate } from './gex-context.js';
import { gammaCurveChart, gexSessionChart, netGammaChart } from './gex-charts.js';
import { buildUp, buildUpTag } from './build-up.js';
import { renderLiveFlow, renderOiFlowCard, sessionResponse, staleQuote, wallShift } from './intraday.js';
import { renderTapeSection, setTapeExpand, setupTape } from './tape.js';
import { setChartTradeLines, setupCandleCharts, destroyCandleCharts, redrawCandleCharts, refreshCandleCharts, resetChartViews, jumpToLatestChart, chartGridEnabled, setChartGridEnabled, chartVolumeEnabled, setChartVolumeEnabled, sparkline, multiLine, multiLineByTime, timeAxis, bars } from './charts.js';
import { renderContractAttractiveness, renderDirection, renderQuickAnalysis } from './quick-analysis.js';
import { renderStrikeOiCard } from './strike-oi.js';
import { renderStraddleCard } from './straddle.js';
import { readyCount, renderBacktest, renderSetupGrid, renderStrategiesPage } from './strategies.js';
import { renderProfilePage, fitRowPx, spotOffset, placeCrosshair, PROFILE_DEFAULTS, PROFILE_ROWS, PROFILE_DAYS, PROFILE_ZOOMS, normalizeLayout, layoutParams, profileHit, profileMenuItems, applyProfileAction } from './market-profile.js';
import { contractAttractiveness } from './contract-attractiveness.js';
import { directionState } from './quick-analysis.js';
import { chartIndicatorSettings, setChartIndicatorSettings, activeIndicatorCount, indicatorSettingsDialog, indicatorSettingsFromForm } from './indicator-settings.js';
import { defaultIndicatorSettings } from './indicators.js';
import { PROFILE_COMPARISONS, spotProfileSettings, setSpotProfileSettings, spotProfileSnapshot } from './oi-profile.js';
import { createNewsController, renderNewsPage } from './news.js';
import { healthPill, healthPanel } from './health.js';
import { tradingOf, tradingOn, tradeStrip, modeSwitch, tradeButtons, newTicket, renewTicketId, renderTicket, renderTicketPreview, ticketPreview, ticketRequest, ticketPrice, renderTradesPage, livePositions, dayPnl, dayGross, dayCharges, pnlParts, renderTicketBook, ticketProblem, autoLimit, roundTick, TRADE_TABS } from './trading.js';

const icons={
  terminal:'<path d="M3 3v18h18"/><path d="m6 15 4-4 3 2 5-7"/>',chain:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16m6-16v16"/>',gex:'<path d="M3 20V4h18"/><path d="M6 15h3v-5H6zM11 17h3V7h-3zM16 13h3V5h-3z"/>',analytics:'<path d="M4 20V9m6 11V4m6 16v-8m4 8V7"/>',strategies:'<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',news:'<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 8h6M7 12h4M7 16h4m4-8h3v8h-3z"/>',watchlist:'<path d="M5 4h14v16l-7-4-7 4z"/>',sun:'<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',moon:'<path d="M20 15.4A8 8 0 0 1 8.6 4 8 8 0 1 0 20 15.4z"/>',arrow:'<path d="M5 12h14m-6-6 6 6-6 6"/>',cross:'<circle cx="12" cy="12" r="7"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/>',close:'<path d="M18 6 6 18M6 6l12 12"/>',expand:'<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/>',pin:'<path d="M9 3h6l-1 6 3 3v2H7v-2l3-3zM12 14v7"/>',chevron:'<path d="m6 9 6 6 6-6"/>',left:'<path d="m15 18-6-6 6-6"/>',right:'<path d="m9 18 6-6-6-6"/>',clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',info:'<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>'
};
icons.trades='<path d="M4 17l5-5 4 4 7-8"/><path d="M14 8h6v6"/>';
icons.profile='<path d="M4 4v16"/><path d="M7 6h5M7 9h9M7 12h13M7 15h8M7 18h4"/>';
icons.settings='<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2" fill="var(--surface-low)"/><circle cx="15" cy="17" r="2" fill="var(--surface-low)"/>';
const icon=(name,size=18)=>`<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
const nav=[['/','Terminal','terminal'],['/option-chain','Option Chain','chain'],['/gex','GEX','gex'],['/analytics','Analytics','analytics'],['/market-profile','Market Profile','profile'],['/strategies','Strategies','strategies'],['/news','News','news'],['/watchlist','Watchlist','watchlist'],['/trades','Trades','trades']];
const state={expiry:EXPIRIES[0],ce:ATM,pe:ATM,timeframes:{future:'5m',spot:'5m',vix:'5m',ce:'5m',pe:'5m'},timeframeMenu:null,indicatorMenu:false,indicatorDraft:null,gexOverlay:false,scalperMode:false,chartsOnly:false,settingsOpen:false,chartColumns:[36,36,28],scalperColumns:[33,34,33],spotRows:[72,28],optionRows:[50,50],layoutRows:[62,38],chainTab:'chain',insightTab:'quick',oiStrikeMode:'oi',oiChangeBase:'open',detail:null,fyersSetupOpen:false,pinned:[],draft:{'/option-chain':{expiry:EXPIRIES[0],ce:ATM,pe:ATM},'/gex':{expiry:EXPIRIES[0],scope:'single'},'/analytics':{expiry:EXPIRIES[0]}},chainRange:41,status:'demo',statusMenu:false,expanded:null,split:[52,24,24],splitNarrow:[65,35],previousNarrow:window.innerWidth<1500};
const root=document.getElementById('app');
// Layout, chart and comparison choices persist per browser (storage may be blocked).
const LAYOUT_KEY='terminal-layout-v1';
const layoutKeys=['timeframes','gexOverlay','scalperMode','chartsOnly','chartColumns','scalperColumns','spotRows','optionRows','layoutRows','split','splitNarrow','chainRange','pinned','chainTab','insightTab','oiStrikeMode','oiChangeBase'];
function loadLayout(){
  try{
    const saved=JSON.parse(localStorage.getItem(LAYOUT_KEY)||'{}');
    for(const name of layoutKeys){
      if(!(name in saved))continue;
      // 55/23/22 was the old default, saved on every render; only widths the user dragged are kept.
      if(name==='split'&&String(saved.split)==='55,23,22')continue;
      const fallback=state[name],value=saved[name];
      if(name==='pinned'){if(Array.isArray(value)&&value.every(item=>typeof item==='string'&&item.split('|').length===3))state.pinned=value.slice(-6)}
      else if(name==='timeframes'){for(const id of Object.keys(fallback))if(TIMEFRAMES.includes(value?.[id]))fallback[id]=value[id]}
      else if(name==='chainRange'){if([11,21,41,'full'].includes(value))state.chainRange=value}
      else if(name==='chainTab'){if(['chain','compare'].includes(value))state.chainTab=value}
      else if(name==='insightTab'){if(['quick','gex'].includes(value))state.insightTab=value}
      else if(name==='oiStrikeMode'){if(['oi','change'].includes(value))state.oiStrikeMode=value}
      else if(name==='oiChangeBase'){if(['open','prev'].includes(value))state.oiChangeBase=value}
      else if(Array.isArray(fallback)){if(Array.isArray(value)&&value.length===fallback.length&&value.every(n=>Number.isFinite(n)&&n>0&&n<100))state[name]=value.slice()}
      else if(typeof fallback==='boolean'&&typeof value==='boolean')state[name]=value;
    }
  }catch{}
}
let layoutTimer=null;
function saveLayout(){
  clearTimeout(layoutTimer);
  layoutTimer=setTimeout(()=>{try{localStorage.setItem(LAYOUT_KEY,JSON.stringify(Object.fromEntries(layoutKeys.map(name=>[name,state[name]]))))}catch{}},300);
  layoutTimer?.unref?.();
}
loadLayout();
// Spot-crossing alerts for the selected expiry's modeled GEX levels.
const ALERT_KEY='terminal-level-alerts-v1';
let levelAlerts=false;try{levelAlerts=localStorage.getItem(ALERT_KEY)==='true'}catch{}
const alertSide=new Map(),alertAt=new Map(),emEdgeState={};
// Toasts stack bottom-right; a new toast replaces an older one of the same kind only.
function showToast(title,body,{kind='level',className='',duration=9000,href=null}={}){
  const host=document.body;if(!host?.appendChild)return;
  let stack=document.querySelector?.('.toast-stack');
  if(!stack){stack=document.createElement('div');stack.className='toast-stack';host.appendChild(stack)}
  if(kind==='level')stack.querySelectorAll?.('.level-toast[data-kind="level"]').forEach(item=>item.remove());
  const toast=document.createElement('div');toast.className=`level-toast ${className}`;toast.dataset.kind=kind;toast.setAttribute('role','status');
  toast.innerHTML=`<strong>${escapeHtml(title)}</strong><span>${escapeHtml(body)}</span>`;
  if(href){toast.classList.add('clickable');toast.title=href==='#/trades'?'Open Trades':'Open Strategies';toast.addEventListener?.('click',()=>{location.hash=href;toast.remove()})}
  stack.appendChild(toast);setTimeout(()=>toast.remove(),duration);
  try{if(document.hidden&&typeof Notification!=='undefined'&&Notification.permission==='granted')new Notification(title,{body,tag:`${kind}|${title}`})}catch{}
}
// Setup alerts: a setup turning Ready on a live, open market (same 20-minute cooldown per setup and side as the signal log).
const SETUP_ALERT_KEY='terminal-setup-alerts-v1';
let setupAlerts=true;try{setupAlerts=localStorage.getItem(SETUP_ALERT_KEY)!=='false'}catch{}
const setupAlertAt=new Map();
function checkSetupAlerts(previous){
  const feed=marketStatus(),snapshot=feed?.setups;
  if(!setupAlerts||!snapshot?.fresh||feed.mode!=='live'||feed.market!=='open')return;
  for(const setup of snapshot.setups||[]){
    if(setup.state!=='ready'||!setup.side||!Number.isFinite(setup.at))continue;
    const before=(previous?.setups||[]).find(item=>item.key===setup.key);
    if(before?.state==='ready'&&before.side===setup.side&&before.at===setup.at)continue;
    const id=`${setup.key}|${setup.side}`;
    if(setup.at-(setupAlertAt.get(id)||0)<1200)continue;
    setupAlertAt.set(id,setup.at);
    const pick=suggestContract(setup.side,candles('spot',feed.expiry||state.expiry,'CE',ATM,'1m'));
    const contract=pick?` · ${setup.side} ${fmt(pick.strike,0)} ${pick.tag} ₹${fmt(pick.ltp)} · quality ${Number.isFinite(pick.score)?pick.score.toFixed(2):'—'}`:'';
    const room=Number.isFinite(setup.room)?` · room ${fmt(setup.room,0)} pts`:'';
    showToast(`${setup.name} · ${setup.side} ready`,`${setup.summary||''}${room}${contract}`,
      {kind:'setup',className:`setup-toast ${setup.side==='CE'?'side-ce':'side-pe'}`,duration:20000,href:'#/strategies'});
  }
}
function checkLevelAlerts(){
  const feed=marketStatus();
  if(!levelAlerts||!feed?.chain||feed.market!=='open'||!Number.isFinite(SPOT))return;
  for(const level of gexSnapshot(state.expiry).levels||[]){
    if(level.tone==='spot'||!Number.isFinite(level.value))continue;
    const id=`${state.expiry}|${level.tone}`,side=SPOT>=level.value?1:-1,previous=alertSide.get(id);
    alertSide.set(id,side);
    if(previous===undefined||previous===side||Date.now()-(alertAt.get(id)||0)<300000)continue;
    alertAt.set(id,Date.now());
    showToast(`NIFTY ${side>0?'above':'below'} ${{call:'call wall',put:'put wall',flip:'GEX flip'}[level.tone]||level.label} ${fmt(level.value,0)}`,
      `Spot ${fmt(SPOT)} · ${state.expiry} · modeled level from the latest chain snapshot`);
  }
  const band=expectedMoveLevels(feed.chains);
  if(band.length)for(const hit of expectedMoveEdges(emEdgeState,{day:istDate(Math.floor(Date.now()/1000)),spot:SPOT,high:band[0].value,low:band[1].value}))
    showToast(`NIFTY reached the ${hit.edge} expected move ${fmt(hit.price,0)}`,`Spot ${fmt(SPOT)} · 0DTE straddle band fixed at 09:45 · once per edge today`);
}
// Level moved and held: a wall at a new strike, or the flip 0.3% away, for 15 minutes of chain snapshots.
const SHIFT_ALERT_KEY='terminal-shift-alerts-v1';
let shiftAlerts=false;try{shiftAlerts=localStorage.getItem(SHIFT_ALERT_KEY)==='true'}catch{}
const shiftState=new Map();
function checkShiftAlerts(expiry){
  const feed=marketStatus(),chain=feed?.chains?.[expiry];
  if(!shiftAlerts||expiry!==state.expiry||!chain?.gex||feed.mode!=='live'||feed.market!=='open')return;
  if(chain.gex.coverage&&chain.gex.coverage.ok===false)return;      // poor IV coverage: the levels are not trusted
  const tone=name=>chain.gex.levels?.find(level=>level.tone===name)?.value??null;
  if(!shiftState.has(expiry))shiftState.set(expiry,{});
  for(const move of levelShifts(shiftState.get(expiry),{day:istDate(chain.observedAt),t:chain.observedAt,callWall:tone('call'),putWall:tone('put'),flip:tone('flip')}))
    showToast(`${move.level[0].toUpperCase()}${move.level.slice(1)} moved ${fmt(move.from,0)} → ${fmt(move.to,0)}`,
      `Held since ${new Date(move.since*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false})} IST · ${expiry} · modeled level`,{kind:'shift',duration:15000});
}
const getRoute=()=>{const raw=(location.hash||'#/').slice(1);return nav.some(([path])=>path===raw)?raw:'/'};
const newsController=createNewsController({isActive:()=>getRoute()==='/news'&&!document.hidden,
  onChange:()=>{if(getRoute()==='/news'&&!document.hidden)render()}});
const toQuote=(side,strike,expiry)=>optionQuote(side,Number(strike),expiry);
const k=q=>`${q.expiry}|${q.side}|${q.strike}`;
const badge=(label,tone)=>`<span class="badge ${tone}"><i></i>${label}</span>`;
const opt=e=>EXPIRIES.map(x=>`<option value="${x}" ${x===e?'selected':''}>${x}</option>`).join('');
const arrow=icon('arrow',14);
const quickAnalysis=()=>renderQuickAnalysis({expiry:state.expiry,ce:state.ce,pe:state.pe,arrow});
const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const pageHeader=(kicker,title,description,actions='')=>`<div class="page-heading"><div><div class="eyebrow">${kicker}</div><h1>${title}</h1><p>${description}</p></div><div class="page-actions">${actions}</div></div>`;
const activityLabel=activity=>activity?.history&&activity?.chain?'Filling history and refreshing chain':activity?.history?'Filling chart history':activity?.chain?'Refreshing option chain':'';
const activityStatus=activity=>{
  if(!activity)return {label:'Demo data; no background history sync',short:'Demo only',tone:'pending'};
  const active=activityLabel(activity);
  if(active)return {label:active,short:'Syncing',tone:'active'};
  if(activity?.historyError)return {label:`History sync issue: ${activity.historyError}`,short:'Sync issue',tone:'error'};
  if(activity?.historySyncedAt){
    const date=new Date(activity.historySyncedAt*1000),day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'});
    const current=day.format(date)===day.format(new Date());
    return {label:`History ${current?'synced':'last synced'} ${date.toLocaleString('en-IN',{timeZone:'Asia/Kolkata'})} IST`,short:current?'Synced':'Last sync',tone:current?'synced':'pending'};
  }
  return {label:'History sync pending',short:'Sync pending',tone:'pending'};
};

function healthInput(){
  const feed=marketStatus(),mode=dataMode();
  return {mode,market:feed?.market,online:navigator.onLine,activity:feed?.activity,activityText:activityStatus(feed?.activity).label,error:feed?.error||'',lastTick:feed?.lastTick,chainAt:mode==='demo'?'demo':AS_OF,open:state.healthOpen};
}
const healthMarkup=()=>{const input=healthInput();return healthPill(input)+(state.healthOpen?healthPanel(input):'')};
function header(){
  const theme=document.documentElement.dataset.theme;
  const feed=marketStatus(),mode=dataMode();
  const connectAction=mode==='setup'?'<button type="button" class="small-button" data-action="show-fyers-setup">Connect FYERS</button>':mode==='login'?'<a class="small-button" href="/api/auth/start">Connect FYERS</a>':'';
  const strip=tradeStrip(tradingOf(feed),feed?.quotes),modes=`<div class="top-center">${feed?modeSwitch(tradingOf(feed)):''}</div>`;
  return `<header class="topbar${strip?' trading-on':''}"><div class="top-left"><span class="brand-word">Terminal</span><span class="header-rule"></span><span class="underlying-name">NIFTY 50</span><label class="header-expiry"><span class="sr-only">Terminal expiry</span><select data-action="terminal-expiry">${opt(state.expiry)}</select>${icon('chevron',13)}</label></div>${modes}<div class="top-right">${strip}<div class="health-wrap">${healthMarkup()}</div>${connectAction}<button type="button" class="top-icon-button" data-action="settings" title="Chart settings" aria-label="Chart settings" aria-expanded="${state.settingsOpen}">${icon('settings',18)}</button><button type="button" class="top-icon-button" data-action="theme" title="Toggle theme" aria-label="Toggle theme">${icon(theme==='dark'?'sun':'moon',18)}</button></div></header>`;
}
function sidebar(route){const live=!!marketStatus()?.chain;return `<aside class="sidebar"><div class="sidebar-brand" aria-label="Terminal home"><svg width="28" height="28" viewBox="0 0 32 32" fill="none"><rect width="32" height="32" rx="9" fill="var(--accent)"/><path d="M5 20h7l4-10 5 14 3-7h4" stroke="#07191c" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg></div><nav aria-label="Main navigation">${nav.filter(([path])=>path!=='/trades'||tradingOn(marketStatus())).map(([path,label,ic])=>`<a href="#${path}" class="nav-button ${route===path?'active':''}" aria-label="${label}" title="${label}">${icon(ic,19)}<span>${label}</span>${path==='/strategies'?setupBadge():''}</a>`).join('')}</nav><div class="sidebar-bottom"><span class="sidebar-demo" title="${live?'FYERS data':'Demo data'}">${live?'F':'D'}</span></div></aside>`}
function fyersSetupDialog(){return `<div class="drawer-backdrop" data-action="close-fyers-setup"></div><aside class="detail-drawer fyers-setup-drawer" role="dialog" aria-modal="true" aria-label="Connect FYERS setup"><div class="drawer-head"><div><span class="eyebrow">LOCAL DATA CONNECTION</span><h2>Connect FYERS</h2><p>The collector needs your FYERS app credentials before login can begin.</p></div><button type="button" class="icon-button" data-action="close-fyers-setup" aria-label="Close FYERS setup">${icon('close',18)}</button></div><ol class="setup-steps"><li>In your FYERS developer app, set the redirect URL to <code>http://127.0.0.1:4174/api/auth/callback</code>.</li><li>Stop the running service with Ctrl+C. In the same PowerShell window, set the two variables below and start it again.</li></ol><pre class="setup-command"><code>$env:FYERS_APP_ID = '&lt;your app ID&gt;'
$env:FYERS_SECRET_ID = '&lt;your secret ID&gt;'
python server/service.py</code></pre><p class="drawer-note">Reload this page after restarting. The Connect FYERS button will then open FYERS login. Keep your app secret in the local terminal; do not paste it into this page.</p></aside>`}
function chartSettingsDialog(){return `<div class="settings-backdrop" data-action="close-settings"></div><section class="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="chart-settings-title"><div class="settings-dialog-head"><div><span class="eyebrow">CHART PREFERENCES</span><h2 id="chart-settings-title">Chart settings</h2></div><button type="button" class="icon-button" data-action="close-settings" aria-label="Close chart settings">${icon('close',18)}</button></div><label class="settings-row"><input type="checkbox" data-action="chart-grid" ${chartGridEnabled()?'checked':''}><span><strong>Show chart grid</strong><small>Standard price and time grid only. 5-minute and hourly guides stay visible.</small></span></label><label class="settings-row"><input type="checkbox" data-action="volume" ${chartVolumeEnabled()?'checked':''}><span><strong>Show volume</strong><small>Volume bars at the foot of the Futures, CE and PE charts, and V in the crosshair readout. Live minutes use FYERS' cumulative day volume. Spot and VIX have no traded volume.</small></span></label><label class="settings-row"><input type="checkbox" data-action="level-alerts" ${levelAlerts?'checked':''}><span><strong>GEX level alerts</strong><small>Notify when NIFTY spot crosses the selected expiry's call wall, put wall or flip during market hours (at most once per level every 5 minutes), and on expiry day when it reaches an edge of the 09:45 expected move (once per edge).</small></span></label><label class="settings-row"><input type="checkbox" data-action="shift-alerts" ${shiftAlerts?'checked':''}><span><strong>GEX level shift alerts</strong><small>Notify when the selected expiry's call or put wall moves to a new strike, or the flip moves 0.3% or more, and the new level holds for 15 minutes of chain snapshots. Skipped while IV coverage is under 98%.</small></span></label><label class="settings-row"><input type="checkbox" data-action="setup-alerts" ${setupAlerts?'checked':''}><span><strong>Setup alerts</strong><small>Notify when a Strategies setup turns Ready on the live feed, with the side, room and suggested contract (at most once per setup and side every 20 minutes). Click the notice to open Strategies.</small></span></label><label class="settings-row profile-strike-setting"><span><strong>Spot profile strike levels</strong><small>Total nearest strikes around the current NIFTY spot price (1–50).</small></span><input type="number" min="1" max="50" step="1" value="${spotProfileSettings().strikeCount}" data-action="profile-strike-count" aria-label="Spot profile strike levels"></label><label class="settings-row"><input type="checkbox" data-action="profile-poc-path" ${profilePrefs.pocPath?'checked':''}><span><strong>Market profile: developing POC</strong><small>Colour the letter of each half hour at the row that was the POC after it.</small></span></label><label class="settings-row profile-strike-setting"><span><strong>Market profile row size</strong><small>Points per price row on the Market Profile page.</small></span><select data-action="profile-row" aria-label="Market profile row size">${PROFILE_ROWS.map(value=>`<option value="${value}" ${value===profilePrefs.row?'selected':''}>${value} pts</option>`).join('')}</select></label><label class="settings-row profile-strike-setting"><span><strong>Market profile sessions</strong><small>Sessions drawn side by side (levels always look back 20 sessions).</small></span><select data-action="profile-days" aria-label="Market profile sessions">${PROFILE_DAYS.map(value=>`<option value="${value}" ${value===profilePrefs.days?'selected':''}>${value} sessions</option>`).join('')}</select></label></section>`}
function shell(route,body){return `${sidebar(route)}<div class="main-shell">${header()}<main class="main-content">${body}</main></div>${state.detail?detailDrawer():''}${state.fyersSetupOpen?fyersSetupDialog():''}${state.indicatorMenu?indicatorSettingsDialog(state.indicatorMenu,state.indicatorDraft):''}${state.settingsOpen?chartSettingsDialog():''}${state.ticket?ticketDrawer():''}`}

// Session change vs the previous close from the FYERS quote. Loaded chart history spans weeks,
// so its first candle is not a valid base. Demo data keeps the fixture's own first open.
function dayChange(kind,expiry=state.expiry,side='CE',strike=ATM){
  const feed=marketStatus();
  if(!feed?.chain){const base=candles(kind,expiry,side,strike),last=base.at(-1);return last&&base.length?(last.close/base[0].open-1)*100:null}
  const symbol=kind==='spot'?'NSE:NIFTY50-INDEX':kind==='vix'?'NSE:INDIAVIX-INDEX':kind==='future'?feed.futureSymbol:optionQuote(side,strike,expiry).symbol;
  const quote=feed.quotes?.[symbol],reported=quote?.changePercent;
  if(reported!==null&&reported!==undefined&&reported!==''&&Number.isFinite(Number(reported)))return Number(reported);
  const ltp=Number(quote?.ltp),prev=Number(quote?.prevClose);
  return ltp>0&&prev>0?(ltp/prev-1)*100:null;
}
const pctText=pct=>pct===null?'':`${pct>=0?'+':''}${pct.toFixed(2)}%`;
// The one source for a chart's header price: the live quote, else the last loaded candle's close.
function chartHeaderPrice(kind,expiry,side,strike,timeframe='5m'){
  const feed=marketStatus(),last=candles(kind,expiry,side||'CE',Number(strike)||ATM,timeframe).at(-1)?.close??null;
  if(!feed?.chain)return last;
  const quotes=feed.quotes||{};
  const live=kind==='option'?optionQuote(side,Number(strike),expiry).ltp:quotes[kind==='spot'?'NSE:NIFTY50-INDEX':kind==='vix'?'NSE:INDIAVIX-INDEX':feed.futureSymbol]?.ltp;
  return Number.isFinite(live)?live:last;
}
// The one writer: every update of a chart's header price and day change goes through here.
function writeChartHeader(panel){
  const d=panel?.querySelector('.candle-canvas')?.dataset;if(!d)return;
  const price=chartHeaderPrice(d.kind,d.expiry,d.side,d.strike,d.timeframe||'5m'),label=panel.querySelector('.chart-price strong');
  if(label&&Number.isFinite(price)){const text=fmt(price);if(label.textContent!==text)label.textContent=text}
  const pct=dayChange(d.kind,d.expiry,d.side||'CE',Number(d.strike)||ATM),pctLabel=panel.querySelector('.chart-price span');
  if(pctLabel){const text=pctText(pct);if(pctLabel.textContent!==text){pctLabel.textContent=text;pctLabel.className=pct===null?'':pct>=0?'positive':'negative'}}
}
const basisTone=value=>!Number.isFinite(value)||value===0?'':value>0?'positive':'negative';
function chartPanel(id,kind,label,subtitle,side='',strike='',compact=false){
  const timeframe=state.timeframes[id],points=candles(kind,state.expiry,side||'CE',Number(strike)||ATM,timeframe),last=points.at(-1),pct=last?dayChange(kind,state.expiry,side||'CE',Number(strike)||ATM):null,headerPrice=chartHeaderPrice(kind,state.expiry,side,strike,timeframe);
  const available=optionChain(state.expiry),minStrike=available[0]?.strike??Infinity,maxStrike=available.at(-1)?.strike??-Infinity,value=Number(strike);
  const title=kind==='option'?`<div class="option-title-line"><button type="button" class="strike-step" data-action="step-strike" data-side="${side}" data-step="-1" aria-label="Previous ${side} strike, ${fmt(value-50,0)}" title="Previous strike" ${value<=minStrike?'disabled':''}>${icon('left',14)}</button><strong>${label}</strong><span class="chart-build-up" data-side="${side}">${chartBuildUp(side,value)}</span><button type="button" class="strike-step" data-action="step-strike" data-side="${side}" data-step="1" aria-label="Next ${side} strike, ${fmt(value+50,0)}" title="Next strike" ${value>=maxStrike?'disabled':''}>${icon('right',14)}</button></div>`:`<strong>${label}</strong>`;
  const menuOpen=state.timeframeMenu===id,indicatorsOpen=state.indicatorMenu===id;
  const profile=spotProfileSettings();
  const profileStatus=id==='spot'?spotProfileStatus():'';
  const profileControl=id==='spot'?`<label class="spot-profile-control"><span class="sr-only">Spot profile metric</span><select data-action="spot-profile-mode" aria-label="Spot profile metric"><option value="off" ${profile.mode==='off'?'selected':''}>Profile Off</option><option value="oi" ${profile.mode==='oi'?'selected':''}>OI Profile</option><option value="volume" ${profile.mode==='volume'?'selected':''}>Volume Profile</option></select></label>${profile.mode!=='off'&&marketStatus()?.chain?`<label class="spot-profile-control"><span class="sr-only">Profile change baseline</span><select data-action="spot-profile-compare" aria-label="Profile change baseline" title="Brighter bar tips show growth since the baseline; dashed outlines show where a bar has shrunk from. The three largest changes are labelled; hover a bar for exact values.">${Object.entries(PROFILE_COMPARISONS).map(([value,label])=>`<option value="${value}" ${profile.compare===value?'selected':''}>${label}</option>`).join('')}</select></label>`:''}${profileStatus}`:'';
  const timeframeWidget=`<div class="chart-tools"><div class="timeframe-widget ${menuOpen?'open':''}"><button type="button" class="timeframe-trigger" data-action="toggle-timeframe" data-id="${id}" aria-label="${label} timeframe: ${timeframe}" aria-expanded="${menuOpen}">${timeframe}${icon('chevron',11)}</button>${menuOpen?`<div class="timeframe-menu" role="group" aria-label="${label} timeframe choices">${TIMEFRAMES.map(frame=>`<button type="button" data-action="set-timeframe" data-id="${id}" data-value="${frame}" aria-pressed="${timeframe===frame}" class="${timeframe===frame?'active':''}">${frame==='1D'?'Daily':frame}</button>`).join('')}</div>`:''}</div><div class="indicator-widget ${indicatorsOpen?'open':''}"><button type="button" class="timeframe-trigger indicator-trigger" data-action="toggle-indicators" data-id="${id}" aria-expanded="${indicatorsOpen}">Indicators${activeIndicatorCount(id)?` <span class="indicator-count">${activeIndicatorCount(id)}</span>`:''}</button></div>${profileControl}</div>`;
  const gexOverlay=id==='spot'&&state.gexOverlay;
  const loaded=hasLiveCandles(kind,state.expiry,side||'CE',Number(strike)||ATM);
  const source=!marketStatus()?.chain?'DEMO':loaded?liveHistoryComplete(kind,state.expiry,side||'CE',Number(strike)||ATM)?'FYERS':'FYERS · PARTIAL HISTORY':'FYERS · LOADING HISTORY';
  return `<section class="chart-panel ${compact?'chart-compact':''} ${kind==='option'?'option-chart':''} ${state.expanded===id?'chart-expanded':''}" aria-label="${label} chart"><div class="chart-heading"><div class="chart-title">${title}<span>${subtitle}</span></div><div class="chart-price"><strong>${Number.isFinite(headerPrice)?fmt(headerPrice):'—'}</strong><span class="${pct===null?'':pct>=0?'positive':'negative'}">${pct===null?'':`${pct>=0?'+':''}${pct.toFixed(2)}%`}</span></div>${id==='spot'?`<button type="button" class="gex-overlay-toggle ${gexOverlay?'active':''}" data-action="toggle-gex-overlay" aria-pressed="${gexOverlay}" title="Show call wall, put wall and gamma flip on NIFTY Spot">GEX</button>`:''}${kind==='option'&&tradingOn(marketStatus())?chartTradeButton(side,value):''}${kind==='option'?`<button type="button" class="chart-icon" data-action="show-detail" data-side="${side}" data-strike="${strike}" data-expiry="${state.expiry}" aria-label="Details for ${label}" title="Contract details">${icon('info',14)}</button>`:''}<button type="button" class="chart-icon" data-action="expand-chart" data-id="${id}" aria-label="${state.expanded===id?'Restore':'Expand'} ${label} chart" title="${state.expanded===id?'Restore':'Expand'} chart">${icon('expand',14)}</button></div>${timeframeWidget}<div class="chart-study-legend" hidden aria-label="Active indicator values"></div><canvas class="candle-canvas" data-chart-id="${id}" data-kind="${kind}" data-expiry="${state.expiry}" data-side="${side}" data-strike="${strike}" data-timeframe="${timeframe}" data-gex-overlay="${gexOverlay}" aria-label="${label} ${timeframe} candlestick chart"></canvas><button type="button" class="chart-jump-latest" data-action="jump-latest" data-id="${id}" aria-label="Jump to latest ${label} candle" title="Jump to latest candle" hidden>»</button><span class="chart-watermark">${source} · ${timeframe.toUpperCase()}${loaded?` · ${points.length} candles`:''}</span></section>`;
}
// LB / SB / SC / LU for the CE or PE chart's strike, from the latest chain snapshot (same rule as the option chain).
function chartBuildUp(side,strike){return buildUpTag(optionQuote(side,Number(strike),state.expiry),{values:true})}
function spotProfileStatus(){
  const profile=spotProfileSettings();if(profile.mode==='off')return '';
  const profileData=spotProfileSnapshot(state.expiry,SPOT,profile);
  const baseClock=profileData?.baseAt?new Date(profileData.baseAt*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false}):'';
  const changeNote=baseClock?` · Δ vs ${baseClock}`:profile.compare!=='off'&&!profileData?.demo?' · Δ waiting for a baseline':'';
  const profileStamp=profileData?.observedAt?new Date(profileData.observedAt*1000).toLocaleString('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}):'';
  return `<span class="spot-profile-status" title="${profileData.available?`${profile.mode==='oi'?'Open interest':'Traded volume'} · ${profile.strikeCount} nearest strikes · ${state.expiry} · ${profileData.demo?'Demo data':`FYERS chain ${profileStamp} IST`}`:`${profile.mode==='oi'?'Open interest':'Volume'} unavailable for ${state.expiry}: ${profileData.reason}`}">${profileData.available?`<i class="profile-ce"></i>CE <i class="profile-pe"></i>PE <span>${profile.strikeCount} · ${profileData.demo?'Demo':`${profileStamp} IST`}${changeNote}</span>`:`Profile unavailable · ${profileData.reason}`}</span>`;
}
function compactChain(){
  const rows=optionChain(state.expiry).filter(r=>Math.abs(r.strike-ATM)<=250);
  const qcell=q=>`<button type="button" class="quote-grid ${q.side==='CE'?'call-quote':''} ${state[q.side.toLowerCase()]===q.strike?'selected':''}" data-action="select-contract" data-side="${q.side}" data-strike="${q.strike}" title="Show ${q.strike} ${q.side} chart">${q.side==='CE'?`<span>${fmt(q.ask-q.bid)}</span><span class="${q.oiChange>=0?'positive':'negative'}">${short(q.oiChange)}</span><span>${short(q.oi)}</span><b class="${staleQuote(q)?'stale-quote':''}">${fmt(q.ltp)}</b>`:`<b class="${staleQuote(q)?'stale-quote':''}">${fmt(q.ltp)}</b><span>${short(q.oi)}</span><span class="${q.oiChange>=0?'positive':'negative'}">${short(q.oiChange)}</span><span>${fmt(q.ask-q.bid)}</span>`}</button>`;
  const table=`<div class="chain-table-wrap"><table class="chain-table compact-table"><thead><tr><th colspan="4" class="ce-heading">CALLS · CE</th><th class="strike-heading">STRIKE</th><th colspan="4" class="pe-heading">PUTS · PE</th></tr><tr class="sub-head"><th>SPR</th><th>ΔOI</th><th>OI</th><th>LTP</th><th></th><th>LTP</th><th>OI</th><th>ΔOI</th><th>SPR</th></tr></thead><tbody>${rows.map(r=>`<tr class="${r.strike===ATM?'atm-row':''}"><td colspan="4" class="quote-td">${qcell(r.ce)}</td><td class="strike-cell">${fmt(r.strike,0)} ${r.strike===ATM?'<em>ATM</em>':''}</td><td colspan="4" class="quote-td">${qcell(r.pe)}</td></tr>`).join('')}</tbody></table></div>`;
  const compare=state.pinned.length?`<div class="compare-list">${state.pinned.map(key=>{const [expiry,side,strike]=key.split('|'),q=toQuote(side,strike,expiry);return `<div class="compare-row"><button type="button" data-action="show-detail" data-side="${side}" data-strike="${strike}" data-expiry="${expiry}"><b>${fmt(Number(strike),0)} ${side}</b><span>${expiry}</span></button><strong>₹${fmt(q.ltp)}</strong><span>${q.missing?'No live data':`${q.iv}% IV`}</span><button type="button" data-action="pin" data-side="${side}" data-strike="${strike}" data-expiry="${expiry}" aria-label="Unpin ${strike} ${side}">${icon('close',14)}</button></div>`}).join('')}</div>`:`<div class="mini-empty">${icon('pin',20)}<span>Pin contracts from the detail drawer to compare them here.</span></div>`;
  return `<section class="panel chain-panel"><div class="panel-header"><div><span class="eyebrow">NIFTY · ${state.expiry}</span><h2>Option chain</h2></div><div class="panel-actions"><span class="chain-asof">${marketStatus()?.chain?'FYERS · '+AS_OF:'DEMO SNAPSHOT'}</span><button class="small-button" type="button" data-action="reset-atm">${icon('cross',14)} ATM</button><a class="text-link" href="#/option-chain">Full chain ${arrow}</a></div></div><div class="tab-bar"><button type="button" data-action="chain-tab" data-value="chain" class="${state.chainTab==='chain'?'active':''}">Chain</button><button type="button" data-action="chain-tab" data-value="compare" class="${state.chainTab==='compare'?'active':''}">Compare ${state.pinned.length?`(${state.pinned.length})`:''}</button></div>${state.chainTab==='chain'?table:compare}</section>`;
}
const orderedGexLevels=levels=>[...levels].sort((a,b)=>b.value-a.value);
const gexExposureFormat=new Intl.NumberFormat('en-IN',{notation:'compact',maximumFractionDigits:2});
function gexExposureMetrics(profile){
  const totals=profile.reduce((sum,point)=>{sum.call+=point.call;sum.put+=point.put;sum.net+=point.net;return sum},{call:0,put:0,net:0});
  const gross=Math.abs(totals.call)+Math.abs(totals.put);
  const ratioPercent=gross>0?Math.min(100,Math.abs(totals.net)/gross*100):null;
  return {net:totals.net,ratioPercent,netLabel:gexExposureFormat.format(totals.net),
    ratioLabel:ratioPercent===null?'—':ratioPercent>0&&ratioPercent<.1?'&lt;0.1%':`${ratioPercent.toFixed(1)}%`};
}
function gexCoverageCard(coverage,combined){
  if(!coverage)return `<div><span>IV COVERAGE</span><b>—</b><small>Not measured for this snapshot</small></div>`;
  const label=coverage.pct===null?'Unknown':`${coverage.pct.toFixed(coverage.pct>=99.95?0:1)}%`;
  const detail=coverage.pct===null?`${coverage.leftOut} legs with OI have no IV to borrow`:coverage.estimated?`${coverage.estimated} legs with OI lack usable IV`:'Every leg with OI has usable IV';
  const verdict=coverage.ok?'':` · under ${coverage.minPct}%: GEX levels not used by setups`;
  return `<div class="${coverage.ok?'':'gex-coverage-low'}"><span>IV COVERAGE</span><b title="Share of the estimated |GEX| within ±${coverage.bandPct}% of spot held by legs with their own usable IV${combined?' (lowest expiry)':''}">${label}</b><small>${detail}${verdict}</small></div>`;
}
const gexMetricHistory=new Map();
const gexSessionDate=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'});
function trackGexSnapshot(expiry){
  const feed=marketStatus(),chain=feed?.chains?.[expiry]||(feed?.chain?.expiry===expiry?feed.chain:null);
  const observedAt=Number(chain?.observedAt),profile=chain?.gex?.profile;
  if(!Number.isFinite(observedAt)||observedAt<=0||!Array.isArray(profile)||!profile.length)return null;
  const prior=gexMetricHistory.get(expiry);
  if(prior?.observedAt===observedAt&&prior.profile===profile)return prior;
  const sameDay=prior&&gexSessionDate.format(new Date(prior.observedAt*1000))===gexSessionDate.format(new Date(observedAt*1000));
  const previous=prior?.observedAt===observedAt?prior.previous:prior&&observedAt>prior.observedAt&&sameDay?prior.metrics:null;
  const next={observedAt,profile,metrics:gexExposureMetrics(profile),previous};
  gexMetricHistory.set(expiry,next);
  return next;
}
function gexMetricDirection(current,previous,currentLabel,previousLabel){
  if(!Number.isFinite(current)||!Number.isFinite(previous))return '';
  if(currentLabel===previousLabel)return 'flat';
  return current>previous?'up':'down';
}
function miniGexMetrics(profile,history){
  const {net,netLabel,ratioPercent,ratioLabel}=history?.metrics||gexExposureMetrics(profile);
  const previous=history?.previous;
  const netDirection=gexMetricDirection(net,previous?.net,netLabel,previous?.netLabel);
  const ratioDirection=gexMetricDirection(ratioPercent,previous?.ratioPercent,ratioLabel,previous?.ratioLabel);
  const pill=(label,value,direction,description,priorValue,valueClass='')=>{
    const change=direction==='up'?'increased':direction==='down'?'decreased':direction==='flat'?'unchanged':'awaiting a previous chain snapshot';
    const title=escapeHtml(`${description}. ${change}${priorValue?` from ${priorValue}`:''}.`);
    return `<span class="gex-metric-pill ${direction||'pending'}" title="${title}"><span><small>${label}</small><b${valueClass?` class="${valueClass}"`:''}>${value}</b></span>${direction?`<i aria-hidden="true">${direction==='up'?'↑':direction==='down'?'↓':'→'}</i><span class="sr-only">${change}</span>`:''}</span>`;
  };
  return `<div class="gex-header-metrics">${pill('NET',`${net>0?'+':''}${netLabel}`,netDirection,'Modeled net GEX across this expiry',previous?.netLabel,net>=0?'positive':'negative')}${pill('RATIO',ratioLabel,ratioDirection,'Net-to-gross ratio = |Net GEX| / (|Call GEX| + |Put GEX|)',previous?.ratioLabel)}</div>`;
}
function gexStructureSummary(levels){
  const spot=levels.find(l=>l.tone==='spot'),flip=levels.find(l=>l.tone==='flip'),call=levels.find(l=>l.tone==='call'),put=levels.find(l=>l.tone==='put');
  if(!spot||!call||!put)return 'Gamma exposure is unavailable for this snapshot.';
  if(!flip)return `No modeled flip within the sampled strikes. Spot is closer to the ${Math.abs(spot.value-call.value)<Math.abs(spot.value-put.value)?'call':'put'} wall.`;
  const gap=Math.abs(spot.value-flip.value),nearest=Math.abs(spot.value-call.value)<Math.abs(spot.value-put.value)?'call wall':'put wall';
  const position=spot.value>=flip.value?'above':'below',regime=spot.value>=flip.value?'positive':'negative';
  return `Spot is ${position} the flip by ${fmt(gap,0)} pts; the ${nearest} is closer. The estimated model places spot on the ${regime}-gamma side.`;
}
function miniGex(){
  const {levels:rawLevels,profile,method}=gexSnapshot(state.expiry),levels=orderedGexLevels(rawLevels);
  if(!profile?.length)return `<section class="panel gex-panel"><div class="panel-header"><div><span class="eyebrow">${state.expiry}</span><h2>GEX levels</h2></div><a href="#/gex" class="icon-link" aria-label="Open GEX page">${arrow}</a></div><p class="gex-structure-summary">${method||'Waiting for a complete chain snapshot with Greeks.'}</p></section>`;
  const metricHistory=trackGexSnapshot(state.expiry);
  // A fixed window of 10 strikes centred on spot: never a few stretched bars, never the whole chain.
  const visible=gexWindow(profile,marketStatus()?.chains?.[state.expiry]?.rows,levels.find(l=>l.tone==='spot')?.value??SPOT);
  const chart=visible.length?bars(visible.map(p=>({label:fmt(p.strike,0),strike:p.strike,value:p.net})),680,80,levels,true):'<span class="gex-empty">No strikes with usable IV and gamma exposure.</span>';
  return `<section class="panel gex-panel"><div class="panel-header"><div class="gex-header-title"><span class="eyebrow">${marketStatus()?.chains?.[state.expiry]?'ESTIMATED':'DEMO'} · ${state.expiry}</span><h2>GEX levels</h2></div><div class="gex-header-actions">${miniGexMetrics(profile,metricHistory)}<a href="#/gex" class="icon-link" aria-label="Open GEX page">${arrow}</a></div></div><div class="gex-levels">${levels.map(l=>`<div class="gex-level ${l.tone}"><span>${l.label}</span><b>${fmt(l.value,l.tone==='spot'?2:0)}</b></div>`).join('')}</div><div class="mini-gex-profile">${chart}</div><p class="gex-structure-summary">${gexStructureSummary(levels)}</p><p class="panel-foot">${marketStatus()?.chains?.[state.expiry]?`Chain ${AS_OF} · ${visible.length} of ${profile.length} strikes plotted`:'Illustrative exposure'}</p></section>`;
}
function lowerPanels(){const narrow=window.innerWidth<1500;const shares=narrow?state.splitNarrow:state.split;const cols=narrow?`${shares[0]}fr 6px ${shares[1]}fr`:`${shares[0]}fr 6px ${shares[1]}fr 6px ${shares[2]}fr`;return `<div class="lower-row ${narrow?'narrow':''}" style="grid-template-columns:${cols}">${compactChain()}<div class="split-handle" data-split="0" role="separator" aria-label="Resize lower panels" tabindex="0"></div>${narrow?`<div class="insight-wrap"><div class="insight-tab-bar"><button type="button" data-action="insight-tab" data-value="quick" class="${state.insightTab==='quick'?'active':''}">Quick analysis</button><button type="button" data-action="insight-tab" data-value="gex" class="${state.insightTab==='gex'?'active':''}">GEX</button></div>${state.insightTab==='quick'?quickAnalysis():miniGex()}</div>`:`${miniGex()}<div class="split-handle" data-split="1" role="separator" aria-label="Resize lower panels" tabindex="0"></div>${quickAnalysis()}`}</div>`}
function chartDivider(index,labels,group='chartColumns'){return `<div class="chart-split-handle col-split" data-chart-split="${group}" data-index="${index}" role="separator" aria-orientation="vertical" aria-label="Resize ${labels}" tabindex="0"></div>`}
function terminalCharts(){
  if(state.scalperMode){const shares=state.scalperColumns;return `<div class="chart-grid scalper-grid" style="grid-template-columns:minmax(0,${shares[0]}fr) 6px minmax(0,${shares[1]}fr) 6px minmax(0,${shares[2]}fr)">${chartPanel('ce','option',`${fmt(state.ce,0)} CE`,`${state.expiry} · Call premium`,'CE',state.ce)}${chartDivider(0,'CE and Spot charts','scalperColumns')}${chartPanel('spot','spot','NIFTY Spot','NIFTY 50 index')}${chartDivider(1,'Spot and PE charts','scalperColumns')}${chartPanel('pe','option',`${fmt(state.pe,0)} PE`,`${state.expiry} · Put premium`,'PE',state.pe)}</div>`}
  const shares=state.chartColumns;return `<div class="chart-grid" style="grid-template-columns:minmax(0,${shares[0]}fr) 6px minmax(0,${shares[1]}fr) 6px minmax(0,${shares[2]}fr)">${chartPanel('future','future','NIFTY Futures','Near month · NSE')}${chartDivider(0,'Futures and Spot charts')}<div class="chart-stack spot-stack" style="grid-template-rows:minmax(0,${state.spotRows[0]}fr) 6px minmax(0,${state.spotRows[1]}fr)">${chartPanel('spot','spot','NIFTY Spot','NIFTY 50 index')}<div class="chart-split-handle row-split" data-chart-split="spotRows" data-index="0" role="separator" aria-orientation="horizontal" aria-label="Resize Spot and VIX charts" tabindex="0"></div>${chartPanel('vix','vix','India VIX','Volatility index','', '',true)}</div>${chartDivider(1,'Spot and Options charts')}<div class="chart-stack option-stack" style="grid-template-rows:minmax(0,${state.optionRows[0]}fr) 6px minmax(0,${state.optionRows[1]}fr)">${chartPanel('ce','option',`${fmt(state.ce,0)} CE`,`${state.expiry} · Call premium`,'CE',state.ce,true)}<div class="chart-split-handle row-split" data-chart-split="optionRows" data-index="0" role="separator" aria-orientation="horizontal" aria-label="Resize CE and PE charts" tabindex="0"></div>${chartPanel('pe','option',`${fmt(state.pe,0)} PE`,`${state.expiry} · Put premium`,'PE',state.pe,true)}</div></div>`;
}
function breadthWidget(){return renderBreadthWidget(marketStatus()?.breadth,marketStatus()?.market)}
function refreshBreadthUi(){const widget=document.querySelector('.breadth-widget');if(!widget)return;const html=breadthWidget();if(widget.__html!==html){widget.outerHTML=html;const fresh=document.querySelector('.breadth-widget');if(fresh)fresh.__html=html}}
function terminal(){const chartMin=window.innerWidth<1500?310:350,lowerMin=window.innerWidth<1500?270:305,futureReady=!marketStatus()?.chain||!!marketStatus()?.quotes?.[marketStatus()?.futureSymbol],chainFuture=marketStatus()?.chain?.future;return `<div class="terminal-page ${state.chartsOnly?'charts-only':''}" style="grid-template-rows:${state.chartsOnly?'48px minmax(0,1fr)':`48px minmax(${chartMin}px,${state.layoutRows[0]}fr) 6px minmax(${lowerMin}px,${state.layoutRows[1]}fr)`}"><div class="market-strip"><div class="strip-context"><span class="eyebrow">MARKET WORKSPACE</span><strong>NIFTY intraday</strong><span class="strip-rule"></span><span>Spot <b>${fmt(SPOT)}</b></span><span>Futures <b ${!futureReady&&chainFuture?'title="From the FYERS chain snapshot; live futures quote unavailable"':''}>${futureReady?fmt(FUTURE):chainFuture?fmt(chainFuture):'—'}</b></span><span>Basis <b class="${basisTone(futureReady?FUTURE-SPOT:chainFuture?chainFuture-SPOT:NaN)}">${futureReady?`${FUTURE-SPOT>=0?'+':''}${fmt(FUTURE-SPOT)}`:chainFuture?`${chainFuture-SPOT>=0?'+':''}${fmt(chainFuture-SPOT)}`:'—'}</b></span></div>${breadthWidget()}<div class="strip-actions"><button type="button" class="small-button" data-action="reset-chart-panes">Reset panes</button><button type="button" class="small-button" data-action="toggle-charts-only" aria-pressed="${state.chartsOnly}">${state.chartsOnly?'Show Panels':'Expand Charts'}</button><label class="scalper-toggle"><input type="checkbox" data-action="scalper-mode" ${state.scalperMode?'checked':''}><span>Scalper Mode</span></label><button type="button" class="small-button" data-action="reset-atm">${icon('cross',14)} Reset ATM</button></div></div>${terminalCharts()}${state.chartsOnly?'':`<div class="layout-split-handle" role="separator" aria-orientation="horizontal" aria-label="Resize chart workspace and option panels" tabindex="0"></div>${lowerPanels()}`}</div>`}

function detailDrawer(){const q=state.detail;if(!q)return '';const current=toQuote(q.side,q.strike,q.expiry),pinned=state.pinned.includes(k(q)),live=!!marketStatus()?.chain;return `<div class="drawer-backdrop" data-action="close-detail"></div><aside class="detail-drawer" role="dialog" aria-modal="true" aria-label="Contract details"><div class="drawer-head"><div><span class="eyebrow">CONTRACT DETAILS · ${live?'FYERS':'DEMO'}</span><h2>NIFTY ${fmt(q.strike,0)} ${q.side}</h2><p>${q.expiry} · ${live?'Chain '+AS_OF:'Intraday snapshot'}</p></div><button type="button" class="icon-button" data-action="close-detail" aria-label="Close details">${icon('close',18)}</button></div><div class="drawer-price">₹${fmt(current.ltp)} <span>last traded</span></div><div class="detail-grid">${[['Bid',`₹${fmt(current.bid)}`],['Ask',`₹${fmt(current.ask)}`],['Spread',current.missing?'—':`₹${fmt(current.ask-current.bid)}`],['Volume',fmt(current.volume,0)],['Open interest',fmt(current.oi,0)],['OI change',fmt(current.oiChange,0)],['Implied vol.',current.missing?'—':`${current.iv}%`],['Delta',current.missing?'—':String(current.delta)],['Theta',current.missing?'—':String(current.theta)],['Lot size',live?'See contract master':'Demo']].map(([a,b])=>`<div><span>${a}</span><b>${b}</b></div>`).join('')}</div><button type="button" class="primary-button" data-action="pin" data-side="${q.side}" data-strike="${q.strike}" data-expiry="${q.expiry}">${icon('pin',16)} ${pinned?'Remove from comparison':'Pin to comparison'}</button><p class="drawer-note">${current.missing?'No live data for this contract yet: its expiry chain has not loaded, or the strike is outside the fetched range.':live?'OI and Greeks reflect the latest chain snapshot.':'Illustrative quotes and greeks.'} ${tradingOn(marketStatus())?'Orders: use the B / S buttons or Trade to open the order ticket.':'No orders can be placed from this terminal.'}</p></aside>`}

const chainSource=expiry=>marketStatus()?.chains?.[expiry]?'FYERS':marketStatus()?.chain?'FYERS · waiting for chain':'demo';
function detailedChain(){
  const draft=state.draft['/option-chain'],allRows=optionChain(draft.expiry),count=state.chainRange,draftAtm=marketStatus()?.chains?.[draft.expiry]?.atm||ATM,rows=count==='full'?allRows:allRows.filter(r=>Math.abs(r.strike-draftAtm)<=((count-1)/2)*50);
  const metrics=analysisSnapshot(draft.expiry);
  const head=pageHeader('DETAILED CONTRACT VIEW','Option chain','Strike-by-strike NIFTY quotes, positioning and implied volatility.',`<label class="field-select">RANGE <select data-action="chain-range">${[11,21,41,'full'].map(n=>`<option value="${n}" ${count===n?'selected':''}>${n==='full'?'Full':n+' strikes'}</option>`).join('')}</select></label><label class="field-select">EXPIRY <select data-action="draft-expiry" data-page="/option-chain">${opt(draft.expiry)}</select>${icon('chevron',14)}</label><button type="button" class="primary-button" data-action="apply-chain">Use on Terminal ${arrow}</button>`);
  const summary=`<div class="summary-strip"><div><span>UNDERLYING</span><b>${fmt(SPOT)}</b><small>NIFTY 50 · ${marketStatus()?.chain?'FYERS':'DEMO'}</small></div><div><span>SELECTED CE</span><b>${fmt(draft.ce,0)}</b><small>₹${fmt(optionQuote('CE',draft.ce,draft.expiry).ltp)} LTP</small></div><div><span>SELECTED PE</span><b>${fmt(draft.pe,0)}</b><small>₹${fmt(optionQuote('PE',draft.pe,draft.expiry).ltp)} LTP</small></div><div><span>OI PCR</span><b>${metrics[3].value}</b><small>Selected expiry · ${chainSource(draft.expiry)}</small></div><div><span>ATM IV</span><b>${metrics[0].value}</b><small>${marketStatus()?.chains?.[draft.expiry]?'FYERS chain':marketStatus()?.chain?'Waiting for chain':'Illustrative'}</small></div></div>`;
  const trading=tradingOn(marketStatus());
  const maxOi=Math.max(0,...rows.flatMap(r=>[r.ce.oi,r.pe.oi]).filter(Number.isFinite)),heat=q=>(scaleShare(q.oi,maxOi)*.23).toFixed(3);
  const sideCells=(q,selected)=>`<td class="heat-cell ${selected?'cell-selected':''}" style="--heat:${heat(q)}"><button type="button" data-action="draft-contract" data-side="${q.side}" data-strike="${q.strike}" class="${staleQuote(q)?'stale-quote':''}" ${staleQuote(q)?`title="${staleQuote(q)}"`:''}>${fmt(q.ltp)}</button></td><td>${fmt(q.bid)}</td><td>${fmt(q.ask)}</td><td class="heat-cell" style="--heat:${heat(q)}">${short(q.oi)}</td><td class="${q.oiChange>=0?'positive':'negative'}">${short(q.oiChange)}${buildUpTag(q)}</td><td>${short(q.volume)}</td><td>${q.iv}%</td><td><button type="button" class="row-detail" data-action="show-detail" data-side="${q.side}" data-strike="${q.strike}" data-expiry="${draft.expiry}" aria-label="Details for ${q.strike} ${q.side}">${icon('info',14)}</button></td>${trading?`<td class="trade-cell">${tradeButtons(q.symbol,`NIFTY ${fmt(q.strike,0)} ${q.side} · ${draft.expiry}`)}</td>`:''}`;
  return `<div class="detail-page chain-detail-page">${head}${summary}<section class="panel detail-table-panel"><div class="detail-panel-head"><div><h2>Full option chain</h2><p>OI intensity is shaded; select a quote, then apply it to the Terminal. Dimmed LTPs are stale (no trades today, or last trade outside the current bid/ask). ΔOI tags: LB long build-up, SB short build-up, SC short covering, LU long unwinding (premium and OI versus the previous close, from the chain snapshot).</p></div><span class="demo-pill">${rows.length} STRIKES · ${chainSource(draft.expiry).toUpperCase()}</span></div><div class="full-chain-scroll"><table class="full-chain-table"><thead><tr><th colspan="${trading?9:8}" class="ce-heading">CALLS · CE</th><th class="strike-heading">STRIKE</th><th colspan="${trading?9:8}" class="pe-heading">PUTS · PE</th></tr><tr><th>LTP</th><th>BID</th><th>ASK</th><th>OI</th><th>ΔOI</th><th>VOL</th><th>IV</th><th></th>${trading?'<th></th>':''}<th></th><th>LTP</th><th>BID</th><th>ASK</th><th>OI</th><th>ΔOI</th><th>VOL</th><th>IV</th><th></th>${trading?'<th></th>':''}</tr></thead><tbody>${rows.map(r=>`<tr class="${r.strike===draftAtm?'atm-row':''}">${sideCells(r.ce,draft.ce===r.strike)}<td class="strike-cell">${fmt(r.strike,0)} ${r.strike===draftAtm?'<em>ATM</em>':''}</td>${sideCells(r.pe,draft.pe===r.strike)}</tr>`).join('')}</tbody></table></div></section></div>`;
}

function combinedGexSnapshots(snapshots,reference){
  const usable=snapshots.filter(s=>s.profile?.length);
  if(!usable.length)return {profile:[],curve:[],levels:[],method:'No expiry has usable gamma and OI data.'};
  const withCurve=usable.filter(s=>s.curve?.length);
  const byStrike=new Map();
  for(const snapshot of usable)for(const point of snapshot.profile){
    const sum=byStrike.get(point.strike)||{strike:point.strike,call:0,put:0,net:0};
    sum.call+=point.call;sum.put+=point.put;sum.net+=point.net;byStrike.set(point.strike,sum)
  }
  const profile=[...byStrike.values()].sort((a,b)=>a.strike-b.strike);
  const lower=withCurve.length?Math.max(...withCurve.map(s=>s.curve[0].spot)):Infinity;
  const upper=withCurve.length?Math.min(...withCurve.map(s=>s.curve.at(-1).spot)):-Infinity;
  const base=(reference.curve?.length?reference.curve:withCurve[0]?.curve||[]).filter(p=>p.spot>=lower&&p.spot<=upper);
  const nearest=(curve,spot)=>curve.reduce((best,p)=>Math.abs(p.spot-spot)<Math.abs(best.spot-spot)?p:best,curve[0]).net;
  const curve=base.map(p=>({spot:p.spot,net:withCurve.reduce((sum,s)=>sum+nearest(s.curve,p.spot),0)}));
  const spot=reference.levels?.find(l=>l.tone==='spot')?.value||SPOT;
  const call=profile.reduce((best,p)=>p.call>best.call?p:best,profile[0]).strike;
  const put=profile.reduce((best,p)=>p.put<best.put?p:best,profile[0]).strike;
  const crossings=[];
  for(let i=1;i<curve.length;i++){const a=curve[i-1],b=curve[i];if(a.net===0||a.net*b.net<0)crossings.push(a.net===0?a.spot:a.spot+(b.spot-a.spot)*Math.abs(a.net)/(Math.abs(a.net)+Math.abs(b.net)))}
  const flip=crossings.length?crossings.reduce((best,x)=>Math.abs(x-spot)<Math.abs(best-spot)?x:best):withCurve.length?null:reference.levels?.find(l=>l.tone==='flip')?.value||null;
  const levels=[{label:'CALL WALL',value:call,tone:'call'},{label:'SPOT',value:spot,tone:'spot'},...(flip===null?[]:[{label:'GEX FLIP',value:flip,tone:'flip'}]),{label:'PUT WALL',value:put,tone:'put'}];
  const coverages=usable.map(s=>s.coverage);
  // The weakest expiry speaks for the sum: an unknown share first, else the lowest one.
  const coverage=coverages.length&&coverages.every(Boolean)?(coverages.find(c=>c.pct===null)||coverages.reduce((low,c)=>c.pct<low.pct?c:low)):null;
  return {profile,curve,levels,flip,coverage,method:withCurve.length?`Estimated sum across ${withCurve.length} expiries. Call gamma × OI is positive and put gamma × OI negative; each expiry is modeled with constant IV and zero interest. Dealer positioning is unknown.`:`Illustrative sum across ${usable.length} demo expiries.`};
}
const gexSessionCache = new Map();
async function loadGexSession() {
  if (getRoute() !== '/gex' || !marketStatus()?.chain) return;
  const expiry = state.draft['/gex'].expiry;
  const observedAt = marketStatus()?.chains?.[expiry]?.observedAt;
  if (!observedAt) return;
  const cached = gexSessionCache.get(expiry);
  if (cached?.observedAt === observedAt || cached?.loading === observedAt) return;
  gexSessionCache.set(expiry, {...cached, loading: observedAt});
  try {
    const response = await fetch(`/api/gex-session?${new URLSearchParams({expiry})}`);
    if (!response.ok) throw new Error(`Session history request failed (${response.status})`);
    const data = await response.json();
    if (gexSessionCache.get(expiry)?.loading !== observedAt) return;
    gexSessionCache.set(expiry, {observedAt: data.observedAt, points: data.points,
      sessionStart: data.sessionStart, sessionEnd: data.sessionEnd});
  } catch (error) {
    gexSessionCache.set(expiry, {observedAt, points: cached?.points || [], error: error.message});
  }
  if (getRoute() === '/gex' && state.draft['/gex'].expiry === expiry) render();
}
// Expandable page panels (GEX, Analytics): the same overlay and toggle as the Terminal charts (state.expanded).
// An expanded chart is redrawn at the overlay's size rather than stretched.
const panelExpanded=id=>state.expanded===id;
function expandButton(id,label){const open=panelExpanded(id);return `<button type="button" class="chart-icon panel-expand" data-action="expand-chart" data-id="${id}" aria-label="${open?'Restore':'Expand'} ${label}" title="${open?'Restore':'Expand'} panel">${icon('expand',14)}</button>`}
/** Drawing size for an expanded panel's chart: the overlay (90% of the window) less padding and the panel's own header and notes. */
function expandedSize(reserve=170){return {width:Math.round(window.innerWidth*.9)-30,height:Math.max(320,Math.round(window.innerHeight*.9)-reserve)}}
const expandedAttrs=(id,reserve)=>panelExpanded(id)?` style="--expanded-chart-h:${expandedSize(reserve).height}px"`:'';
const expandedClass=id=>panelExpanded(id)?' panel-expanded':'';
function gexSessionPanel(title, eyebrow, chart, legend, note, id = null) {
  return `<section class="panel feature-panel gex-session-panel${id?expandedClass(id):''}"${id?expandedAttrs(id):''}><div class="feature-head"><div><span class="eyebrow">${eyebrow}</span><h2>${title}</h2></div><div class="feature-tools"><span class="legend">${legend}</span>${id?expandButton(id,title):''}</div></div><div class="feature-chart">${chart || '<div class="gex-session-empty">No saved GEX snapshots for this session yet.</div>'}</div><p class="panel-note">${note}</p></section>`;
}
function detailedGex(){
  const draft=state.draft['/gex'],selected=gexSnapshot(draft.expiry),all=EXPIRIES.map(gexSnapshot),one=draft.scope==='all'?combinedGexSnapshots(all,selected):selected,profile=one.profile||[];
  const chainRows=draft.scope==='all'?Object.values(marketStatus()?.chains||{}).flatMap(chain=>chain.rows||[]):marketStatus()?.chains?.[draft.expiry]?.rows;
  const visibleProfile=displayGexProfile(profile,chainRows);
  const levels=orderedGexLevels(one.levels);
  const head=pageHeader('POSITIONING MODEL','Gamma exposure','Inspect the modeled gamma profile and the levels around spot.',`<div class="segmented"><button type="button" data-action="gex-scope" data-value="single" class="${draft.scope==='single'?'active':''}">Selected expiry</button><button type="button" data-action="gex-scope" data-value="all" class="${draft.scope==='all'?'active':''}">Several expiries</button></div><label class="field-select">EXPIRY <select data-action="draft-expiry" data-page="/gex">${opt(draft.expiry)}</select>${icon('chevron',14)}</label><button type="button" class="primary-button" data-action="apply-gex">Use on Terminal ${arrow}</button>`);
  if(!visibleProfile.length)return `<div class="detail-page gex-detail-page">${head}<section class="panel method-card"><h2>GEX unavailable</h2><p>${profile.length?'No strikes with usable IV and gamma exposure.':one.method||'Waiting for a complete FYERS chain snapshot with Greeks.'}</p></section></div>`;
  const plotted=trimGexProfile(visibleProfile,one.levels);
  const barValues=plotted.map(p=>({label:fmt(p.strike,0),strike:p.strike,value:p.net}));
  const demoCurve=Array.from({length:31},(_,i)=>{const spot=25050+i*30;return {spot,net:Math.tanh((spot-(levels.find(l=>l.tone==='flip')?.value||25370))/170)*42+Math.sin(i*.46)*4}});
  const curve=one.curve?.length?one.curve:marketStatus()?.chain?[]:demoCurve;
  const flip=one.flip??levels.find(l=>l.tone==='flip')?.value??null;
  const curveWidth=Math.max(320,window.innerWidth<1100?window.innerWidth-110:Math.round((window.innerWidth-140)/2.1)-30);
  const modeled=gammaCurveChart(curve,{flip,spot:levels.find(l=>l.tone==='spot')?.value,...(panelExpanded('gex-curve')?expandedSize(200):{width:curveWidth})});
  // List High and Low in the order they appear on the curve, left to right.
  const extremaItems=modeled.high?[['high','High',modeled.high],['low','Low',modeled.low]].sort((a,b)=>a[2].spot-b[2].spot):[];
  const extrema=extremaItems.length?`<div class="gex-extrema">${extremaItems.map(([tone,label,point])=>`<span class="${tone}">${label} <b>${fmt(point.spot,1)}</b> <small>${gexExposureFormat.format(point.net)}</small></span>`).join('')}</div>`:'';
  const spot=levels.find(l=>l.tone==='spot')?.value;
  const {net,ratioPercent,ratioLabel,netLabel}=gexExposureMetrics(profile);
  const displayPercent=ratioPercent===null?null:Math.round(ratioPercent*10)/10;
  const ratioInterpretation=displayPercent===null?'No modeled exposure':displayPercent<10?'Very high modeled cancellation':displayPercent<25?'Substantial modeled cancellation':displayPercent<50?'Moderate modeled cancellation':displayPercent<75?'One side dominates modeled exposure':'Very little modeled cancellation';
  const flipDistance=Number.isFinite(spot)&&Number.isFinite(flip)?`${fmt(Math.abs(spot-flip),1)} pts ${spot>=flip?'above':'below'}`:'No flip sampled';
  const coverageCard=gexCoverageCard(one.coverage,draft.scope==='all');
  const metrics=`<div class="gex-key-metrics"><div><span>MODELED NET GEX</span><b class="${net>=0?'positive':'negative'}" title="${fmt(net,2)}">${netLabel}</b><small>Sum across displayed strikes</small></div><div><span>NET-TO-GROSS RATIO</span><b title="|Net GEX| / (|Call GEX| + |Put GEX|)">${ratioLabel}</b><small>${ratioInterpretation}${ratioPercent===null?'':' · illustrative band'}</small></div><div><span>SPOT FROM FLIP</span><b>${flipDistance}</b><small>Current modeled zero crossing</small></div>${coverageCard}</div>`;
  const cached=gexSessionCache.get(draft.expiry),points=cached?.points||[];
  const status=cached?.error?`Session history unavailable: ${escapeHtml(cached.error)}`:cached?.loading?'Loading saved chain snapshots…':points.length?`${points.length} saved snapshots · ${new Date(points[0].time*1000).toLocaleDateString('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short',year:'numeric'})} · ${new Date(points[0].time*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit'})}–${new Date(points.at(-1).time*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit'})} IST`:'Waiting for saved FYERS chain snapshots.';
  const sessionNote=`${status} Plots use ${draft.expiry} snapshots at the collector's chain refresh times. Gaps stay open; no historical levels are inferred between missing snapshots.`;
  const levelsLegend='<i style="background:#39bea3"></i> Call wall <i style="background:#e07883"></i> Put wall <i style="background:#77b8e7"></i> Spot <i style="background:#e6b766"></i> Flip';
  const exposureLegend='<i style="background:#5ccfc1"></i> Net <i style="background:#39bea3"></i> Call <i style="background:#e07883"></i> Put';
  const sessionRange={sessionStart:cached?.sessionStart,sessionEnd:cached?.sessionEnd,
    width:Math.max(340,window.innerWidth-(window.innerWidth<850?80:140))};
  const feedNow=marketStatus(),contextRow=feedNow?.chains?`<div class="gex-key-metrics gex-context-metrics">${volDriftCard(feedNow.chains,EXPIRIES,feedNow.chains[draft.expiry]?.observedAt||Math.floor(Date.now()/1000))}${dexCard(draft.scope==='all'?combinedDex(all):one.dex,draft.scope==='all')}${expectedMoveCard(feedNow.chains)}</div>`:'';
  const levelHistory=metrics+contextRow+gexSessionPanel('Walls, spot and flip through the session','SAVED CHAIN SNAPSHOTS',gexSessionChart(points,['callWall','putWall','spot','flip'],panelExpanded('gex-levels')?{...sessionRange,...expandedSize()}:sessionRange),levelsLegend,sessionNote,'gex-levels');
  const netChart=netGammaChart(points,panelExpanded('gex-net')?{...sessionRange,...expandedSize()}:sessionRange),netClock=netChart.latest?new Date(netChart.latest.time*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false}):'';
  const netLatest=netChart.latest?`Latest <b class="${netChart.latest.value>=0?'positive':'negative'}">${netChart.latest.value>0?'+':''}${compactAmount(netChart.latest.value)}</b> at ${netClock} IST: ${netChart.latest.value>=0?'positive gamma, where the model expects hedging to dampen moves':'negative gamma, where the model expects hedging to extend moves'}. `:'';
  const netHistory=gexSessionPanel('Net gamma through the session','SAVED CHAIN SNAPSHOTS',netChart.svg,'<i style="background:#26b99a"></i> Positive <i style="background:#e17178"></i> Negative',`${netLatest}${status} Net GEX is call GEX plus put GEX (put GEX is negative) at spot for each saved snapshot, on its own scale. A model estimate, not observed dealer positioning.`,'gex-net');
  const exposureHistory=gexSessionPanel('Gamma exposure through the session','SAVED CHAIN SNAPSHOTS',gexSessionChart(points,['netGex','callGex','putGex'],{...sessionRange,exposure:true}),exposureLegend,`${status} Call GEX is positive, put GEX negative, and net GEX is their sum. These are modeled exposures, not observed dealer positions.`);
  return `<div class="detail-page gex-detail-page">${head}<div class="gex-summary-cards">${levels.map(l=>`<div class="panel level-card ${l.tone}"><span>${l.label}</span><b>${fmt(l.value,l.tone==='spot'?2:0)}</b><small>${l.tone==='spot'?'Reference price':draft.scope==='all'?'Combined expiries · modeled':'Selected expiry · modeled'}</small></div>`).join('')}</div><div class="gex-detail-grid"><section class="panel feature-panel${expandedClass('gex-bars')}"${expandedAttrs('gex-bars')}><div class="feature-head"><div><span class="eyebrow">STRIKE DISTRIBUTION</span><h2>Gamma by strike</h2></div><div class="feature-tools"><span class="legend"><i class="legend-plus"></i> Positive <i class="legend-minus"></i> Negative</span>${expandButton('gex-bars','Gamma by strike')}</div></div><div class="feature-chart">${panelExpanded('gex-bars')?bars(barValues,expandedSize().width,expandedSize().height,levels):bars(barValues,740,310,levels)}</div><p class="panel-note">${draft.scope==='all'?'Estimated sum across displayed expiries.':(marketStatus()?.chains?.[draft.expiry]?'Estimated profile for ':'Illustrative profile for ')+draft.expiry+'.'} ${plotted.length} of ${profile.length} strikes plotted (strikes with usable IV, trimmed where exposure is under 2% of the largest strike). Colored vertical markers show the call wall, spot, flip and put wall for the displayed scope. Bars show modeled net exposure, not observed dealer inventory.</p></section><section class="panel feature-panel${expandedClass('gex-curve')}"${expandedAttrs('gex-curve',200)}><div class="feature-head"><div><span class="eyebrow">HYPOTHETICAL SPOT</span><h2>Gamma flip curve</h2></div>${expandButton('gex-curve','Gamma flip curve')}</div><div class="feature-chart">${modeled.svg||'<div class="gex-session-empty">No modeled curve for this expiry range.</div>'}</div>${extrema}<p class="panel-note">${flip===null?'No flip in sampled range.':'The zero crossing is a model estimate; it shifts with expiry scope and assumptions.'} High and low mark the highest and lowest modeled net exposure on the sampled price curve.</p></section></div><div class="gex-session-stack">${levelHistory}${netHistory}${exposureHistory}</div><div class="method-card panel"><div>${icon('info',18)}<strong>About this ${marketStatus()?.chains?.[draft.expiry]?'estimate':'demo model'}</strong></div><p>${marketStatus()?.chains?.[draft.expiry]?one.method+' Source: FYERS option chain at '+AS_OF+'. Coverage: '+one.profile.length+' sampled strikes, '+visibleProfile.length+' plotted; scope '+(draft.scope==='all'?'all available expiries':draft.expiry)+'.':'Public open interest does not identify who holds each side of a contract. These GEX levels are illustrative demo values.'} The ratio bands describe modeled call/put offset only. A low ratio can still conceal large exposure at individual strikes. These bands are illustrative, not validated trading thresholds or a measure of dealer hedging strength.</p></div></div>`;
}
function detailedAnalytics(){
  const draft=state.draft['/analytics'],rows=optionChain(draft.expiry),ce=candles('option',draft.expiry,'CE',state.ce),pe=candles('option',draft.expiry,'PE',state.pe),spot=candles('spot');
  const live=!!marketStatus()?.chain,historyReady=!live||[spot,ce,pe].every(series=>series.length>0);
  const metrics=analysisSnapshot(draft.expiry),changeText=v=>v===null?'—':`${v>=0?'+':'−'}${Math.abs(v).toFixed(2)}%`,changeClass=v=>v===null?'':v>=0?'positive':'negative';
  // Loaded history spans weeks: compare the latest session only, each line from its own first bar that day, on one time axis.
  const session=sessionResponse({NIFTY:spot,CE:ce,PE:pe}),[spotLine,ceLine,peLine]=session.lines;
  const spotChange=spotLine.change,ceChange=ceLine.change,peChange=peLine.change;
  const sessionDate=session.start?new Date(session.start*1000).toLocaleDateString('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short'}):'';
  const response=historyReady?multiLineByTime([{name:'NIFTY',points:spotLine.points,color:'#69aee5'},{name:'CE',points:ceLine.points,color:'#34bfa4'},{name:'PE',points:peLine.points,color:'#e17884'}],680,270):'<div class="mini-empty">Loading FYERS candle history for the selected contracts.</div>';
  const smile=side=>rows.filter(r=>Number(r[side].iv)>0).map(r=>({time:r.strike,value:Number(r[side].iv)})),skew=multiLineByTime([{name:'Call IV',points:smile('ce'),color:'#34bfa4'},{name:'Put IV',points:smile('pe'),color:'#e17884'}],580,250);
  const trend=chainTrend(draft.expiry),pcr=trend.length?trend.map(x=>x.pcr||0):dataMode()==='demo'?Array.from({length:30},(_,i)=>.82+i*.004+Math.sin(i*.67)*.035):[],oi=trend.length?trend.map(x=>x.nearOi):dataMode()==='demo'?Array.from({length:30},(_,i)=>50+i*.9+Math.cos(i*.45)*4):[];
  const oiMapRows=rows.filter(r=>Math.abs(r.strike-(marketStatus()?.chains?.[draft.expiry]?.atm||ATM))<=250);
  const oiChain=marketStatus()?.chains?.[draft.expiry],oiPrev=oiChain?.intraday?.bases?.prev,oiPrevAt=oiPrev&&oiPrev.t!==oiChain?.observedAt?oiPrev.t:null,oiSinceOpen=state.oiChangeBase!=='prev';
  const oiBaseValue=(r,side,index)=>{const raw=oiPrevAt?oiPrev.rows?.[String(r.strike)]?.[index+(side==='ce'?0:1)]:null,value=Number(raw);return raw!==null&&raw!==undefined&&Number.isFinite(value)?value:null};
  const oiDelta=(r,side)=>{if(oiSinceOpen)return r[side].oiChange;const base=oiBaseValue(r,side,0),now=Number(r[side].oi);return base!==null&&Number.isFinite(now)?now-base:null};
  // Build-up tags use the same baseline as the numbers: the previous close, or the previous snapshot's OI and premium.
  const oiTag=(r,side)=>{if(oiSinceOpen)return buildUpTag(r[side]);const base=oiBaseValue(r,side,4),now=Number(r[side].ltp);
    return base!==null&&base>0&&Number.isFinite(now)&&now>0?buildUpTag({ltpChange:now-base,oiChange:oiDelta(r,side)},{since:`the previous snapshot at ${oiClock(oiPrevAt)}`}):''};
  const oiBar=(r,side,max)=>{const delta=oiDelta(r,side);return `<span${delta<0?' class="cut"':''} style="width:${scaleShare(delta,max)*100}%"></span>`};
  const oiClock=t=>new Date(t*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false});
  const oiBaseButton=(value,label)=>`<button type="button" data-action="oi-change-base" data-value="${value}" class="${state.oiChangeBase===value?'active':''}" aria-pressed="${state.oiChangeBase===value}">${label}</button>`;
  const oiMapMax=Math.max(0,...oiMapRows.flatMap(r=>[Math.abs(oiDelta(r,'ce')),Math.abs(oiDelta(r,'pe'))]).filter(Number.isFinite));
  const head=pageHeader('INTRADAY CONTEXT','Analytics','Premium response, volatility and positioning in one view.',`<label class="field-select">EXPIRY <select data-action="draft-expiry" data-page="/analytics">${opt(draft.expiry)}</select>${icon('chevron',14)}</label><button type="button" class="primary-button" data-action="apply-analytics">Use on Terminal ${arrow}</button>`);
  return `<div class="detail-page analytics-page">${head}<div class="analytics-context"><span>${icon('clock',15)} ${live?(historyReady?'5-minute session · FYERS':'FYERS history loading'):'5-minute demo session'}</span><span>Selected CE <b>${fmt(state.ce,0)}</b></span><span>Selected PE <b>${fmt(state.pe,0)}</b></span><span>Expiry <b>${draft.expiry}</b></span><span>As of <b>${AS_OF}</b></span></div>${(setTapeExpand({expanded:panelExpanded('tape'),button:expandButton('tape','Options tape')}),renderTapeSection(draft.expiry))}<div class="analytics-grid"><section id="premium" class="panel analytics-card premium-card"><div class="feature-head"><div><span class="eyebrow">PRICE RESPONSE</span><h2>NIFTY vs option premiums</h2></div><span class="legend"><i style="background:#69aee5"></i> NIFTY <i class="legend-plus"></i> CE <i class="legend-minus"></i> PE</span></div><p class="card-subtitle">${historyReady?`Indexed to 100 at each line's first bar of the ${sessionDate} ${live?'FYERS':'demo'} session`:'Waiting for FYERS candle history'}</p><div class="analytics-chart">${response}</div>${historyReady?timeAxis([spotLine,ceLine,peLine],680,28):''}<div class="card-footer"><span class="${changeClass(spotChange)}">NIFTY ${historyReady?changeText(spotChange):'—'}</span><span class="${changeClass(ceChange)}">CE ${historyReady?changeText(ceChange):'—'}</span><span class="${changeClass(peChange)}">PE ${historyReady?changeText(peChange):'—'}</span></div></section>${straddleCardHtml(draft.expiry,live)}<div class="analytics-pair"><section id="volatility" class="panel analytics-card vol-card"><div class="feature-head"><div><span class="eyebrow">VOLATILITY</span><h2>IV and skew</h2></div><span class="legend"><i class="legend-plus"></i> CE <i class="legend-minus"></i> PE</span></div><p class="card-subtitle">Selected-expiry smile · India VIX is a separate 30-day measure</p><div class="analytics-chart">${skew}</div><div class="card-footer"><span>ATM IV <b>${metrics[0].value}</b></span><span>25Δ skew <b>${metrics[2].value}</b></span></div></section><section class="panel analytics-card pcr-card"><div class="feature-head"><div><span class="eyebrow">PUT / CALL BALANCE</span><h2>PCR and OI trend</h2></div></div><div class="pcr-number"><strong>${metrics[3].value}</strong><span>OI PCR · selected expiry</span></div><div class="dual-spark"><div><span>PCR today</span>${sparkline(pcr,'#69aee5',310,75)}</div><div><span>Near-ATM OI</span>${sparkline(oi,'#5ccfc1',310,75)}</div></div><p class="panel-note">Ratio = total put OI ÷ total call OI for the selected expiry. OI alone does not show trade direction.</p></section></div><section id="positioning" class="panel analytics-card oi-card"><div class="feature-head"><div><span class="eyebrow">POSITIONING</span><h2>OI change by strike</h2></div><div class="oi-base-tools"><div class="segmented oi-base-toggle">${oiBaseButton('open','Since open')}${oiBaseButton('prev','Last snapshot')}</div><span class="subtle-tag">NEAR ATM</span></div></div><p class="card-subtitle">${oiSinceOpen?'Open interest change since the previous session\'s close (FYERS) · selected expiry':oiPrevAt?`Open interest change since the previous snapshot at ${oiClock(oiPrevAt)} · selected expiry`:'No previous snapshot yet · selected expiry'}</p><div class="oi-map"><div class="oi-map-head"><span>CE ΔOI</span><span>STRIKE</span><span>PE ΔOI</span></div>${oiMapRows.map(r=>{const max=oiMapMax;return `<div class="oi-map-row"><div class="oi-bar-left">${oiBar(r,'ce',max)}<b>${short(oiDelta(r,'ce'))}${oiTag(r,'ce')}</b></div><strong>${fmt(r.strike,0)}</strong><div class="oi-bar-right">${oiBar(r,'pe',max)}<b>${short(oiDelta(r,'pe'))}${oiTag(r,'pe')}</b></div></div>`}).join('')}</div></section>${chainSessionCard(draft.expiry)}${renderStrikeOiCard(chainSessionCache.get(draft.expiry),{live:!!marketStatus()?.chains?.[draft.expiry],mode:state.oiStrikeMode,width:Math.max(340,Math.min(760,Math.round((window.innerWidth-200)/2))),button:expandButton('strike-oi','OI by strike through the session'),...(panelExpanded('strike-oi')?{expanded:true,width:Math.round((expandedSize().width-16)/2),height:expandedSize(330).height}:{})})}${renderOiFlowCard(draft.expiry)}</div></div>`;
}

// Rolling ATM straddle vs VWAP (Analytics). Refetched at most once a minute while the market is open.
const straddleCache=new Map();
const straddleWidth=()=>Math.max(340,Math.min(760,Math.round((window.innerWidth-200)/2)));
const straddleCardHtml=(expiry,live)=>renderStraddleCard(straddleCache.get(expiry),{live,width:straddleWidth(),
  ...(panelExpanded('straddle')?{...expandedSize(230),expanded:true}:{}),button:expandButton('straddle','ATM straddle vs VWAP')});
async function loadStraddle(force=false){
  if(getRoute()!=='/analytics'||!marketStatus()?.chain)return;
  const expiry=state.draft['/analytics'].expiry,cached=straddleCache.get(expiry);
  if(cached?.loading||cached?.data&&!force&&(marketStatus()?.market!=='open'||Date.now()-cached.fetchedAt<60000))return;
  // A failed request waits a minute: re-rendering to show the error must not ask again at once.
  if(cached?.error&&!force&&Date.now()-(cached.errorAt||0)<60000)return;
  straddleCache.set(expiry,{...cached,loading:true});
  try{
    const response=await fetch(`/api/straddle?${new URLSearchParams({expiry})}`);
    if(!response.ok)throw new Error(`${response.status}`);
    straddleCache.set(expiry,{data:await response.json(),fetchedAt:Date.now()});
  }catch(error){straddleCache.set(expiry,{...cached,loading:false,error:error.message,errorAt:Date.now()})}
  if(getRoute()!=='/analytics'||state.draft['/analytics'].expiry!==expiry)return;
  // Replace only the card, so the tape and the page keep their place.
  const card=document.querySelector('.straddle-card'),html=straddleCardHtml(expiry,true);
  if(card)card.outerHTML=html;else render();
}
const straddleTimer=setInterval(()=>{if(getRoute()==='/analytics'&&marketStatus()?.market==='open'&&!document.hidden)loadStraddle(true)},60000);straddleTimer.unref?.();
const chainSessionCache=new Map();
async function loadChainSession(){
  if(getRoute()!=='/analytics'||!marketStatus()?.chain)return;
  const expiry=state.draft['/analytics'].expiry,observedAt=marketStatus()?.chains?.[expiry]?.observedAt;
  if(!observedAt)return;
  const cached=chainSessionCache.get(expiry);
  if(cached?.observedAt===observedAt||cached?.loading===observedAt)return;
  chainSessionCache.set(expiry,{...cached,loading:observedAt});
  try{
    const response=await fetch(`/api/chain-session?${new URLSearchParams({expiry})}`);
    if(!response.ok)throw new Error(`Session request failed (${response.status})`);
    const data=await response.json();
    if(chainSessionCache.get(expiry)?.loading!==observedAt)return;
    chainSessionCache.set(expiry,{observedAt:data.observedAt,points:data.points,sessionStart:data.sessionStart,sessionEnd:data.sessionEnd,strikeOi:data.strikeOi});
  }catch(error){chainSessionCache.set(expiry,{observedAt,points:cached?.points||[],error:error.message})}
  if(getRoute()==='/analytics'&&state.draft['/analytics'].expiry===expiry)render();
}
function chainSessionCard(expiry){
  const live=!!marketStatus()?.chains?.[expiry];
  const head=`<div class="feature-head"><div><span class="eyebrow">SAVED CHAIN SNAPSHOTS</span><h2>Straddle, IV and PCR through the session</h2></div></div>`;
  if(!live)return `<section class="panel analytics-card session-card">${head}<div class="mini-empty">Available with FYERS chain snapshots.</div></section>`;
  const cached=chainSessionCache.get(expiry),points=cached?.points||[],latest=[...points].reverse().find(p=>Number.isFinite(p.straddle));
  const width=Math.max(300,Math.min(560,Math.round((window.innerWidth-160)/4)));
  const range={sessionStart:cached?.sessionStart,sessionEnd:cached?.sessionEnd,width,height:150};
  const chart=(key,label,digits,keys=[key])=>`<div class="session-metric"><span>${label}</span>${gexSessionChart(points,keys,{...range,digits})||'<div class="gex-session-empty">No saved values yet.</div>'}</div>`;
  const intraday=marketStatus()?.chains?.[expiry]?.intraday,openClock=intraday?.openAt?new Date(intraday.openAt*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false}):'';
  const straddleNow=latest&&intraday?.straddleStrike===latest.atm?latest.straddle:null,straddleDay=Number.isFinite(straddleNow)&&intraday?.straddleOpen>0?straddleNow-intraday.straddleOpen:null;
  const signedText=(v,d,u='')=>`${v>=0?'+':'−'}${fmt(Math.abs(v),d)}${u}`;
  const shiftText=(label,shift)=>!shift?`${label} —`:shift.moved?`${label} ${fmt(shift.from,0)} → <b>${fmt(shift.to,0)}</b> since ${new Date(shift.since*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false})}`:`${label} <b>${fmt(shift.to,0)}</b> unchanged`;
  const walls=`<p class="wall-shift" title="Strikes holding the largest call and put open interest. Large call OI often acts as resistance and large put OI as support; they are positioning measurements, not guarantees.">${shiftText('Call OI wall',wallShift(points,'maxCeOi'))} · ${shiftText('Put OI wall',wallShift(points,'maxPeOi'))}</p>`;
  const move=latest?`±${fmt(latest.straddle,1)} pts (${fmt(latest.straddle/latest.spot*100,2)}%)`:'—';
  const status=cached?.error?`Session history unavailable: ${escapeHtml(cached.error)}`:cached?.loading?'Loading saved chain summaries…':`${points.length} saved snapshots for ${expiry}.`;
  return `<section class="panel analytics-card session-card">${head}<div class="session-kpis"><div><span>ATM STRADDLE · IMPLIED MOVE</span><b>${move}</b><small>${latest?`ATM ${fmt(latest.atm,0)} CE + PE premium${Number.isFinite(straddleDay)?` · ${signedText(straddleDay,1)} since ${openClock}`:''}; a rough market-implied move to expiry, not a forecast`:'Waiting for an ATM CE and PE price'}</small></div><div><span>MAX PAIN</span><b>${latest?.maxPain?fmt(latest.maxPain,0):'—'}</b><small>Strike with the lowest total option value at expiry, from chain OI</small></div><div><span>ATM IV</span><b>${Number.isFinite(latest?.atmIv)?`${fmt(latest.atmIv,1)}%`:'—'}</b><small>Mean of ATM CE and PE IV${Number.isFinite(intraday?.atmIvDay)?` · ${signedText(intraday.atmIvDay,1,' pp')} since ${openClock}`:''}</small></div></div>${walls}<div class="session-metrics">${chart('straddle','ATM straddle (₹)',1)}${chart('atmIv','ATM IV (%)',2)}${chart('pcr','OI PCR',2)}${chart('maxCeOi','OI walls · call (red) / put (green)',0,['maxCeOi','maxPeOi'])}</div><p class="panel-note">${status} Gaps stay open where no snapshot was saved.</p></section>`;
}

// Market profile -----------------------------------------------------------------
const PROFILE_KEY='terminal.profile';
const profilePrefs=(()=>{let saved={};try{saved=JSON.parse(localStorage.getItem(PROFILE_KEY)||'{}')||{}}catch{}
  return {mode:['spot','futures'].includes(saved.mode)?saved.mode:PROFILE_DEFAULTS.mode,row:PROFILE_ROWS.includes(saved.row)?saved.row:PROFILE_DEFAULTS.row,
    days:PROFILE_DAYS.includes(saved.days)?saved.days:PROFILE_DAYS.includes(PROFILE_DEFAULTS.days)?PROFILE_DEFAULTS.days:7,rowPx:PROFILE_ZOOMS.includes(saved.rowPx)?saved.rowPx:PROFILE_DEFAULTS.rowPx,pocPath:typeof saved.pocPath==='boolean'?saved.pocPath:PROFILE_DEFAULTS.pocPath}})();
const profileData={data:null,error:null,loading:false,key:null,base:null,errorAt:0,fetchedAt:0,befores:[],centred:null};
function saveProfilePrefs(){try{localStorage.setItem(PROFILE_KEY,JSON.stringify(profilePrefs))}catch{}}
const profileBefore=()=>profileData.befores.at(-1)||null;
function profileBaseQuery(){const query=new URLSearchParams({mode:profilePrefs.mode,row:String(profilePrefs.row),days:String(profilePrefs.days)});const before=profileBefore();if(before)query.set('before',before);return query}
// Merges and splits go to the server; the letter-column view is drawn here only.
const PROFILE_LAYOUT_KEY='terminal.profile.layout';
let profileLayout=(()=>{try{return normalizeLayout(JSON.parse(localStorage.getItem(PROFILE_LAYOUT_KEY)||'{}'))}catch{return normalizeLayout({})}})();
let profileMenu=null,profilePressedAt=0;
function saveProfileLayout(){try{localStorage.setItem(PROFILE_LAYOUT_KEY,JSON.stringify(profileLayout))}catch{}}
function profileQuery(){const query=profileBaseQuery(),{merge,split}=layoutParams(profileLayout);if(merge)query.set('merge',merge);if(split)query.set('split',split);return query.toString()}
const profileLive=()=>dataMode()!=='demo'&&!!marketStatus()?.chain;
const profileWidth=()=>Math.max(600,(document.querySelector('.main-content')?.clientWidth||window.innerWidth-120)-72);
function profileChartWidth(){return panelExpanded('market-profile')?expandedSize().width:profileWidth()}
function marketProfilePage(){
  return renderProfilePage({header:pageHeader('AUCTION STRUCTURE','Market Profile','Time and futures volume at each price for the latest sessions, with value areas, structure and untested levels.'),
    data:profileData.data,error:profileData.error,loading:profileData.loading,prefs:profilePrefs,width:profileChartWidth(),rowPx:profilePrefs.rowPx,
    expanded:panelExpanded('market-profile'),expandButton:expandButton('market-profile','market profile'),live:profileLive(),paged:profileData.befores.length>0,
    layout:profileLayout,menu:profileMenu});
}
let profileCross=null;            // the market profile crosshair's last position (SVG units), while the mouse is over it
// Keep the reader's place in the chart across a refresh; the first draw of a request centres spot.
function redrawProfile(){
  const scroller=document.querySelector('.mp-scroll'),place=scroller?{top:scroller.scrollTop,left:scroller.scrollLeft}:null;
  render();
  const next=document.querySelector('.mp-scroll');if(!next)return;
  if(profileCross)placeCrosshair(document.querySelector('.mp-chart'),profileCross);   // a refresh keeps the crosshair where it was
  if(place&&profileData.centred===profileData.key){next.scrollTop=place.top;next.scrollLeft=place.left;return}
  const offset=spotOffset(profileData.data,profilePrefs.rowPx);
  if(offset!==null){next.scrollTop=Math.max(0,offset-next.clientHeight/2);next.scrollLeft=next.scrollWidth}
  profileData.centred=profileData.key;
}
async function loadProfile(force=false){
  if(!profileLive()||profileData.loading)return;
  const key=profileQuery();
  if(!force&&profileData.key===key&&(profileData.data||profileData.error&&Date.now()-profileData.errorAt<60000))return;
  const base=profileBaseQuery().toString(),sameBase=profileData.base===base;
  profileData.loading=true;if(profileData.key!==key){if(!sameBase){profileData.data=null;profileData.centred=null}else if(profileData.centred===profileData.key)profileData.centred=key;profileData.error=null}profileData.key=key;profileData.base=base;
  try{const response=await fetch(`/api/profile?${key}`);if(!response.ok)throw new Error(`${response.status} ${await response.text()}`);
    const data=await response.json();if(profileData.key===key){profileData.data=data;profileData.error=null;profileData.fetchedAt=Date.now()}}
  catch(error){if(profileData.key===key){profileData.error=error.message;profileData.errorAt=Date.now()}}
  finally{profileData.loading=false}
  if(getRoute()==='/market-profile')redrawProfile();
  if(profileQuery()!==key&&getRoute()==='/market-profile')loadProfile();               // the layout or range changed while this loaded
}
// Refresh every 10 s while the page is open and visible on a live market (latest sessions only); nothing on other pages.
// Coming back to the page, or to the browser tab, refreshes at once when the data is 10 s old.
const PROFILE_REFRESH_MS=10000;
const profileRefreshing=()=>getRoute()==='/market-profile'&&marketStatus()?.market==='open'&&!profileBefore()&&!document.hidden;
const profileStale=()=>profileRefreshing()&&Date.now()-profileData.fetchedAt>=PROFILE_REFRESH_MS;
const profileTimer=setInterval(()=>{if(profileRefreshing())loadProfile(true)},PROFILE_REFRESH_MS);profileTimer.unref?.();
document.addEventListener('visibilitychange',()=>{if(profileStale())loadProfile(true)});
// Strategies --------------------------------------------------------------------
const setupBadge=()=>{const count=readyCount(marketStatus()?.setups);return `<b class="nav-badge" ${count?'':'hidden'} title="${count} setup${count===1?'':'s'} ready">${count||''}</b>`};
const strategyData={log:null,logAt:0,journal:null,journalAt:0,loading:false,backtest:null,backtestDays:40,backtestTimer:null};
const journalDraft={side:'CE',strike:'',expiry:'',qty:'',entry:'',setup:'',note:'',error:'',confirmDelete:null};
function strikeStep(expiry){const rows=optionChain(expiry).map(row=>row.strike);return Math.min(...rows.slice(1).map((strike,i)=>strike-rows[i]).filter(step=>step>0),50)}
// Best of ATM / ITM 1 / OTM 1 by contract quality, preferring |delta| ≥ 0.40 so the premium follows the move.
function suggestContract(side,spotBars){
  const feed=marketStatus(),expiry=feed?.expiry||state.expiry,atm=feed?.chains?.[expiry]?.atm??ATM,step=strikeStep(expiry),asOf=feed?.lastTick||Date.now()/1000;
  const sign=side==='CE'?-1:1;
  const picks=[[atm,'ATM'],[atm+sign*step,'ITM 1'],[atm-sign*step,'OTM 1']].map(([strike,tag])=>{
    const quote=optionQuote(side,strike,expiry);if(!quote?.symbol&&marketStatus()?.chain)return null;
    const fit=contractAttractiveness(quote,{spotBars,optionBars:candles('option',expiry,side,strike,'1m'),asOf,spot:SPOT});
    const delta=fit.components.find(part=>part.key==='delta')?.value;
    return {strike,tag,ltp:quote.ltp,score:fit.score,response:fit.response.score,delta,why:`${fit.method} |Delta| ${Number.isFinite(delta)?delta.toFixed(2):'—'}`};
  }).filter(pick=>pick&&Number.isFinite(pick.score));
  if(!picks.length)return null;
  return picks.sort((a,b)=>((b.delta>=.4)-(a.delta>=.4))||b.score-a.score)[0];
}
function setupHelpers(){
  let spotBars=null;
  const expiry=marketStatus()?.expiry||state.expiry;
  return {suggest:side=>suggestContract(side,spotBars??=candles('spot',marketStatus()?.expiry||state.expiry,'CE',ATM,'1m')),
    tradeButton:tradingOn(marketStatus())?(setup,pick)=>{const q=optionQuote(setup.side,pick.strike,expiry);return q?.symbol?`<button type="button" class="small-button trade-this" data-action="open-ticket" data-side="BUY" data-symbol="${escapeHtml(q.symbol)}" data-label="${escapeHtml(`NIFTY ${fmt(pick.strike,0)} ${setup.side} · ${expiry}`)}" data-source="${escapeHtml(setup.key)}" title="Open the order ticket for the suggested contract">Trade this</button>`:''}:null,
    bars:()=>candles('spot',marketStatus()?.expiry||state.expiry,'CE',ATM,'5m'),
    ltp:draft=>{const strike=Number(draft.strike);return strike?optionQuote(draft.side,strike,draft.expiry||state.expiry).ltp:null}};
}
function strategiesPage(){
  if(!journalDraft.strike)journalDraft.strike=String(journalDraft.side==='CE'?state.ce:state.pe);
  if(!journalDraft.expiry)journalDraft.expiry=state.expiry;
  if(!journalDraft.qty){try{journalDraft.qty=localStorage.getItem('terminal.journal.qty')||''}catch{}}
  const live=dataMode()!=='demo'&&!!marketStatus()?.chain;
  return renderStrategiesPage({header:pageHeader('OPTION-BUYING WORKFLOW','Strategies','Live setup checklists, a forward test of every signal, and your trade journal.'),
    snapshot:marketStatus()?.setups,live,helpers:setupHelpers(),log:strategyData.log,journal:strategyData.journal,draft:journalDraft,expiries:EXPIRIES,
    backtest:strategyData.backtest,backtestDays:strategyData.backtestDays});
}
// Backtest status: full result once, then light polls (no result) every 3 s while a run is going.
async function loadBacktest(full=true){
  clearTimeout(strategyData.backtestTimer);strategyData.backtestTimer=null;
  const wasRunning=!!strategyData.backtest?.running;
  try{
    const response=await fetch(`/api/backtest${full?'':'?result=0'}`);if(!response.ok)throw new Error(`${response.status} ${await response.text()}`);
    const data=await response.json();strategyData.backtest=full?data:{...data,result:strategyData.backtest?.result??null};
  }catch(error){strategyData.backtest={error:error.message}}
  if(wasRunning&&!strategyData.backtest.running&&!full)return loadBacktest(true);
  if(getRoute()!=='/strategies')return;
  const card=document.querySelector('.backtest-card');if(card)card.outerHTML=renderBacktest(strategyData.backtest,strategyData.backtestDays);
  if(strategyData.backtest.running)strategyData.backtestTimer=setTimeout(()=>loadBacktest(false),3000);
}
async function loadStrategyData(force=false){
  if(strategyData.loading||!marketStatus()?.chain)return;
  const now=Date.now(),wantLog=force||now-strategyData.logAt>180000,wantJournal=force||!strategyData.journal;
  if(!wantLog&&!wantJournal)return;
  strategyData.loading=true;
  const get=async url=>{const response=await fetch(url);if(!response.ok)throw new Error(`${response.status} ${await response.text()}`);return response.json()};
  try{
    const [log,journal]=await Promise.all([wantLog?get('/api/setups/log?days=30').catch(error=>({error:error.message})):null,wantJournal?get('/api/journal').catch(error=>({error:error.message})):null]);
    if(log){strategyData.log=log;strategyData.logAt=Date.now()}
    if(journal){strategyData.journal=journal;strategyData.journalAt=Date.now()}
  }finally{strategyData.loading=false}
  if(getRoute()==='/strategies')render();
}
// A new analysis: refresh the badge, and on the Strategies page only the setup cards.
function refreshSetupUi(previous){
  const badge=document.querySelector('.nav-badge');if(badge)badge.outerHTML=setupBadge();
  if(getRoute()!=='/strategies')return;
  const grid=document.querySelector('.setup-grid');
  if(grid&&dataMode()!=='demo')grid.outerHTML=renderSetupGrid(marketStatus()?.setups,setupHelpers());
  // A setup that just turned ready was saved by the collector; show it in the log.
  const fired=(marketStatus()?.setups?.setups||[]).some(setup=>setup.state==='ready'&&!(previous?.setups||[]).some(old=>old.key===setup.key&&old.state==='ready'));
  if(fired)setTimeout(()=>loadStrategyData(true),3000);
}
async function journalRequest(url,body){
  const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  if(!response.ok)throw new Error(await response.text()||`Request failed (${response.status})`);
  return response.json();
}
async function reloadJournal(){
  try{strategyData.journal=await (await fetch('/api/journal')).json()}catch(error){strategyData.journal={error:error.message}}
  if(getRoute()==='/strategies')render();
}
// Major NIFTY indices (live data only), from the collector's batched quotes; a missing quote shows dashes.
function watchIndexRows(){
  const snapshot=marketStatus()?.chain?marketStatus()?.indices:null;
  if(!snapshot?.rows?.length)return '';
  const clock=new Date(snapshot.observedAt*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false});
  return '<div class="watch-group" role="separator">NIFTY indices</div>'+snapshot.rows.map(row=>{
    const pct=Number.isFinite(row.changePercent)?row.changePercent:null;
    const move=pct===null?'—':`${pct>=0?'+':'−'}${Math.abs(pct).toFixed(2)}%`,tone=pct===null||pct===0?'':pct>0?'positive':'negative';
    return `<div class="watch-row"><strong>${escapeHtml(row.name)}<small>Index · FYERS quotes · ${clock}</small></strong><span>${Number.isFinite(row.ltp)?fmt(row.ltp):'—'}</span><b class="${tone}">${move}</b></div>`;
  }).join('');
}
// Trading (Paper / Live) ------------------------------------------------------------------------
// Everything here is drawn only while trading is on; in Normal mode the page looks exactly as before.
const tradeUi={tab:'positions',history:null,historyAt:0,historyLoading:false,notice:'',edit:null,riskDraft:null,protect:null};
/** A contract's live quote merged over its chain snapshot (bid, ask, LTP). */
function quoteFor(symbol){
  const feed=marketStatus(),live=feed?.quotes?.[symbol],leg=contractOf(symbol)?.leg;
  const pick=(key)=>{const value=Number(live?.[key]);return value>0?value:Number(leg?.[key])>0?Number(leg[key]):null};
  return {ltp:pick('ltp'),bid:pick('bid'),ask:pick('ask')};
}
/** Lines for a chart: the open position (average price, live net P&L), its working orders (SL and TGT can be
 * dragged), a pending entry's planned SL / TGT (also draggable), and today's fills as ▲ / ▼ marks.
 * Runs on every draw of every chart, so it returns at once when trading is off or there is nothing to show. */
function chartTradeLines(inst){
  const feed=marketStatus(),trading=tradingOf(feed);if(!tradingOn(feed)||(!trading.openPositions&&!trading.openOrders&&!trading.trades?.length))return [];
  const d=inst.canvas?.dataset||{},symbol=inst.kind==='future'?feed.futureSymbol:inst.kind==='option'?optionQuote(d.side,Number(d.strike),inst.expiry)?.symbol:null;
  if(!symbol)return [];
  const lines=[],money=v=>`${v>0?'+':v<0?'−':''}₹${Math.abs(v).toLocaleString('en-IN',{maximumFractionDigits:0})}`;
  for(const p of livePositions(trading,feed.quotes||{}))if(p.symbol===symbol&&p.netQty)
    lines.push({price:p.avgPrice,strong:true,color:p.unrealized>=0?'#34bfa4':'#e07883',label:`${p.netQty>0?'LONG':'SHORT'} ${Math.abs(p.netQty)} @ ${fmt(p.avgPrice)} · ${money(p.unrealized)}`,
      close:{symbol:p.symbol,productType:p.productType,label:p.label,long:p.netQty>0}});
  const tick=(trading.positions||[]).find(p=>p.symbol===symbol)?.tick||.05;
  for(const o of trading.orders||[])if(o.symbol===symbol&&o.status===6){
    const qty=o.qty-(o.filledQty||0),buy=o.side===1,price=o.type===4&&!o.triggered?o.stopPrice:o.limitPrice;
    const name=o.role==='stop'?'SL':o.role==='target'?'TGT':`${buy?'BUY':'SELL'}${o.type===4&&!o.triggered?' TRG':''}`;
    const movable=(o.role==='stop'&&!o.triggered)||o.role==='target';
    lines.push({price,dash:[6,4],color:o.role==='stop'?'#e07883':o.role==='target'?'#34bfa4':'#e3b341',label:`${name} ${qty} @ ${fmt(price)}`,
      ...(movable?{drag:{id:o.id,role:o.role,name,symbol:o.symbol,productType:o.productType,tick}}:{})});
    for(const [key,role,label,color] of [['stopLoss','plan-stop','SL plan','#e07883'],['target','plan-target','TGT plan','#34bfa4']])
      if(!o.role&&o.exits?.[key]>0)lines.push({price:o.exits[key],dash:[2,4],color,label:`${label} @ ${fmt(o.exits[key])}`,drag:{id:o.id,role,name:label,exits:o.exits,tick}});
  }
  for(const t of trading.trades||[])if(t.symbol===symbol)lines.push({mark:true,time:t.at,price:t.price,side:t.side});
  return lines;
}
// Dragging an SL / TGT line moves that stop-loss or target (a planned one on a pending entry, too).
function chartLineDrag(drag,price){
  const plan=drag.role.startsWith('plan-'),field=drag.role.endsWith('stop')?'stopLoss':'target';
  const request=plan?tradingRequest('/api/orders/modify',{id:drag.id,exits:{stopLoss:drag.exits?.stopLoss??null,target:drag.exits?.target??null,[field]:price}})
    :tradingRequest('/api/positions/protect',{symbol:drag.symbol,productType:drag.productType,[field]:price});
  request.then(()=>showToast(`${drag.name} moved`,`${field==='stopLoss'?'Stop-loss':'Target'} now ₹${fmt(price)}.`,{kind:'order',className:'order-toast',duration:4000,href:'#/trades'}))
    .catch(error=>{showToast(`${drag.name} not moved`,error.message,{kind:'order',className:'order-toast',duration:9000,href:'#/trades'});redrawCandleCharts()});
}
// ✕ on a chart's position line: exits at the bid / ask with a limit order, like the Exit buttons.
function chartLineClose(close){
  tradingRequest('/api/positions/exit',{symbol:close.symbol,productType:close.productType,clientId:`${Date.now()}`})
    .then(()=>showToast('Exit sent',`Exit order for ${close.label||close.symbol} placed at the ${close.long?'bid':'ask'}.`,{kind:'order',className:'order-toast',duration:6000,href:'#/trades'}))
    .catch(error=>showToast('Exit failed',error.message,{kind:'order',className:'order-toast',duration:9000,href:'#/trades'}));
}
setChartTradeLines(chartTradeLines,chartLineClose,chartLineDrag);
function contractOf(symbol){
  for(const [expiry,chain] of Object.entries(marketStatus()?.chains||{}))for(const row of chain.rows||[])
    for(const side of ['ce','pe'])if(row[side]?.symbol===symbol)return {expiry,side:side.toUpperCase(),strike:row.strike,leg:row[side]};
  return null;
}
function chartTradeButton(side,strike){
  const q=optionQuote(side,Number(strike),state.expiry);if(!q?.symbol)return '';
  return `<button type="button" class="chart-trade" data-action="open-ticket" data-side="BUY" data-symbol="${escapeHtml(q.symbol)}" data-label="${escapeHtml(`NIFTY ${fmt(Number(strike),0)} ${side} · ${state.expiry}`)}" title="Open the order ticket for ${fmt(Number(strike),0)} ${side}">Trade</button>`;
}
function ticketDrawer(){return renderTicket(state.ticket,{trading:tradingOf(marketStatus()),quote:quoteFor(state.ticket.symbol),spot:SPOT,quotes:marketStatus()?.quotes||{}})}
function tradesPage(){
  const trading=tradingOf(marketStatus());
  return renderTradesPage({trading,quotes:marketStatus()?.quotes||{},tab:tradeUi.tab,history:tradeUi.history,notice:tradeUi.notice,edit:tradeUi.edit,riskDraft:tradeUi.riskDraft,protect:tradeUi.protect,
    header:pageHeader('ORDERS · POSITIONS · RISK','Trades',trading.mode==='none'?'Trading is off. Switch to Paper mode to practise with simulated orders.':`${trading.mode==='live'?'Live':'Paper'} orders, positions, tradebook, P&L and risk limits.`)});
}
// A redraw must not take the cursor out of a field being typed in (ticket, risk form, order edit).
function captureFocus(){
  const active=document.activeElement,data=active?.dataset;if(!data)return null;
  const key=['ticketField','riskField','orderEdit','protectEdit'].find(name=>name in data);if(!key)return null;
  let start=null,end=null;try{start=active.selectionStart;end=active.selectionEnd}catch{}
  return {selector:`[data-${key.replace(/[A-Z]/g,c=>'-'+c.toLowerCase())}="${data[key]}"]`,start,end};
}
function restoreFocus(focus){
  if(!focus)return;const node=document.querySelector?.(focus.selector);if(!node)return;
  node.focus?.();try{if(focus.start!==null)node.setSelectionRange(focus.start,focus.end)}catch{}
}
function applyTrading(trading){
  const current=marketStatus();if(!current||!trading)return;
  const before=tradingOf(current).mode;setLiveState({...current,trading});
  if(trading.mode!==before){if(trading.mode==='none')state.ticket=null;render();return}
  refreshTradingUi();
}
function refreshTradingUi(){
  const trading=tradingOf(marketStatus()),quotes=marketStatus()?.quotes||{};
  const strip=document.querySelector('.trade-strip');if(strip)strip.outerHTML=tradeStrip(trading,quotes);
  if(getRoute()==='/trades'){const page=document.querySelector('.trades-page');
    // Leave the page alone while a field on it is being edited; the next update or tab click redraws it.
    if(page&&!page.contains?.(document.activeElement))page.outerHTML=tradesPage();
    if(['pnl','tradebook'].includes(tradeUi.tab))loadTradeHistory(true)}
  if(state.ticket){const preview=document.querySelector('.ticket-preview');if(preview)preview.outerHTML=renderTicketPreview(state.ticket,{trading,quote:quoteFor(state.ticket.symbol),spot:SPOT});
    const book=document.querySelector('.ticket-book');if(book)book.outerHTML=renderTicketBook(trading,quotes,state.ticket.symbol)}
  redrawCandleCharts();
}
// Each quotes message: the strip's P&L, the Positions tab's live columns and the ticket's bid/LTP/ask.
function refreshTradingLive(){
  const feed=marketStatus(),trading=tradingOf(feed);if(!tradingOn(feed))return;
  const quotes=feed.quotes||{},pnl=dayPnl(trading,quotes),money=v=>`${v>0?'+':v<0?'−':''}₹${Math.abs(v).toLocaleString('en-IN',{maximumFractionDigits:0})}`;
  const strip=document.querySelector('[data-strip-pnl]');if(strip){strip.textContent=money(pnl);strip.className=pnl>0?'positive':pnl<0?'negative':''}
  const gross=dayGross(trading,quotes),charges=dayCharges(trading);
  document.querySelectorAll('[data-pnl-parts]').forEach(node=>{node.textContent=pnlParts(gross,charges,Number(node.dataset.pnlParts)||0)});
  if((getRoute()==='/trades'&&tradeUi.tab==='positions')||state.ticket){
    const twoDp=v=>`${v>0?'+':v<0?'−':''}₹${Math.abs(v).toLocaleString('en-IN',{minimumFractionDigits:2,maximumFractionDigits:2})}`,cls=v=>v>0?'positive':v<0?'negative':'';
    for(const p of livePositions(trading,quotes)){
      for(const row of document.querySelectorAll(`[data-position="${p.symbol}|${p.productType}"]`)){
        const set=(selector,text,tone)=>{const cell=row.querySelector(selector);if(cell){cell.textContent=text;if(tone!==undefined)cell.className=tone}};
        set('[data-ltp]',p.ltp!==null?`₹${fmt(p.ltp)}`:'—');if(p.netQty)set('[data-unrealized]',twoDp(p.unrealized),cls(p.unrealized));set('[data-pnl]',twoDp(p.pnl),cls(p.pnl));const net=row.querySelector('[data-pnl]');if(net?.title?.startsWith('Net ('))net.title=`Net ${pnlParts(p.gross,p.chargesToday,2)}: gross − today's charges`;
      }
    }
    for(const selector of ['[data-total-pnl]','[data-summary-pnl]']){const node=document.querySelector(selector);if(node){node.textContent=twoDp(pnl);node.className=cls(pnl)}}
  }
  if(state.ticket){
    const quote=quoteFor(state.ticket.symbol);
    document.querySelectorAll('[data-ticket-quote]').forEach(node=>{const value=quote[node.dataset.ticketQuote];node.textContent=Number.isFinite(value)?fmt(value):'—'});
    if(state.ticket.orderType!=='SL'&&state.ticket.priceMode!=='manual'){const input=document.querySelector('[data-ticket-field="price"]'),price=ticketPrice(state.ticket,quote);if(input&&document.activeElement!==input)input.value=Number.isFinite(price)?price.toFixed(2):''}
    const preview=document.querySelector('.ticket-preview');if(preview)preview.outerHTML=renderTicketPreview(state.ticket,{trading,quote,spot:SPOT});
  }
}
async function tradingRequest(url,body){
  const response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  let data=null;try{data=await response.json()}catch{}
  if(data?.trading)applyTrading(data.trading);
  if(!response.ok)throw new Error(data?.error||`Request failed (${response.status})`);
  return data;
}
async function loadTradeHistory(force=false){
  if(tradeUi.historyLoading||(!force&&tradeUi.history&&Date.now()-tradeUi.historyAt<30000))return;
  tradeUi.historyLoading=true;
  try{const response=await fetch('/api/trading/history');if(!response.ok)throw new Error(`${response.status}`);tradeUi.history=await response.json()}
  catch(error){tradeUi.history={error:error.message}}
  finally{tradeUi.historyLoading=false;tradeUi.historyAt=Date.now()}
  if(getRoute()==='/trades'&&['pnl','tradebook'].includes(tradeUi.tab)){const page=document.querySelector('.trades-page');if(page)page.outerHTML=tradesPage()}
}
async function openTicket({symbol,label,side,source}){
  if(!tradingOn(marketStatus())||!symbol)return;
  state.detail=null;state.ticket=newTicket({symbol,label,side,source});render();
  const contract=contractOf(symbol);if(contract)watchContract(contract.expiry,contract.side,contract.strike);
  const ticket=state.ticket;
  try{const response=await fetch(`/api/trading/spec?${new URLSearchParams({symbol})}`);
    if(!response.ok)throw new Error(await response.text()||`Contract details unavailable (${response.status})`);
    ticket.spec=await response.json();if(ticket.spec.label)ticket.label=ticket.spec.label}
  catch(error){ticket.specError=error.message}
  if(state.ticket===ticket)render();
}
async function sendTicket(){
  const ticket=state.ticket;if(!ticket||ticket.sending)return;
  const trading=tradingOf(marketStatus()),quote=quoteFor(ticket.symbol),preview=ticketPreview(ticket,quote,SPOT);
  ticket.error='';ticket.message='';
  const problem=ticketProblem(ticket,quote,preview);if(problem){ticket.error=problem;render();return}
  if(trading.settings?.confirm!==false&&!ticket.confirming){ticket.confirming=true;render();return}
  ticket.sending=true;ticket.confirming=false;render();
  try{
    const data=await tradingRequest('/api/orders',ticketRequest(ticket,quote)),order=data.order;
    const filled=order.status===2;
    showToast(`${trading.mode==='live'?'Live':'Paper'} ${order.side===1?'buy':'sell'} ${filled?'filled':'order placed'}`,
      `${order.qty} ${order.label||order.symbol} · ${filled?`filled at ₹${fmt(order.tradedPrice)}`:order.type===4?`trigger ₹${fmt(order.stopPrice)}, limit ₹${fmt(order.limitPrice)}, waiting`:`limit ₹${fmt(order.limitPrice)}, pending`} · ${order.id}`,{kind:'order',className:'order-toast',duration:8000,href:'#/trades'});
    // The ticket stays open: its positions list shows the new position, with Exit.
    ticket.message=filled?`Filled: ${order.qty} at ₹${fmt(order.tradedPrice)} (${order.id})`:`${order.type===4?'Trigger order waiting':'Order pending'} (${order.id})`;renewTicketId(ticket);
  }catch(error){
    ticket.error=error.message;
    // The server kept the rejected order under this ID; the next attempt needs a new one. A lost
    // connection keeps it, so resending can never place the order twice.
    if(!/Failed to fetch|NetworkError|network/i.test(error.message))renewTicketId(ticket);
  }finally{ticket.sending=false}
  render();
}
function setupTradingEvents(){
  root.addEventListener('input',e=>{
    const field=e.target.dataset?.ticketField,ticket=state.ticket;
    if(field&&ticket){ticket[field]=e.target.value;ticket.confirming=false;
      if(field==='price'&&ticket.orderType==='SL')ticket.limitEdited=true;
      else if(field==='price'){ticket.priceMode='manual';document.querySelectorAll('.ticket-quote-cell').forEach(cell=>cell.classList.toggle('active',false))}
      if(field==='trigger'&&!ticket.limitEdited){const input=document.querySelector('[data-ticket-field="price"]'),limit=autoLimit(ticket);if(input)input.value=Number.isFinite(limit)?limit.toFixed(2):''}
      const preview=document.querySelector('.ticket-preview');if(preview)preview.outerHTML=renderTicketPreview(ticket,{trading:tradingOf(marketStatus()),quote:quoteFor(ticket.symbol),spot:SPOT});
      document.querySelector('.ticket-confirm')?.remove();return}
    const risk=e.target.dataset?.riskField;if(risk){tradeUi.riskDraft={...(tradeUi.riskDraft||{}),[risk]:e.target.type==='checkbox'?e.target.checked:e.target.value};return}
    const edit=e.target.dataset?.orderEdit;if(edit&&tradeUi.edit)tradeUi.edit[edit]=e.target.value;
    const guard=e.target.dataset?.protectEdit;if(guard&&tradeUi.protect)tradeUi.protect[guard]=e.target.value;
  });
  root.addEventListener('change',e=>{const risk=e.target.dataset?.riskField;if(risk)tradeUi.riskDraft={...(tradeUi.riskDraft||{}),[risk]:e.target.type==='checkbox'?e.target.checked:e.target.value}});
  root.addEventListener('click',async e=>{
    const target=e.target.closest('[data-action]');if(!target)return;
    const action=target.dataset.action,ticket=state.ticket,redrawPage=()=>{const page=document.querySelector('.trades-page');if(page)page.outerHTML=tradesPage();else render()};
    if(action==='open-ticket'){e.preventDefault();openTicket({symbol:target.dataset.symbol,label:target.dataset.label,side:target.dataset.side,source:target.dataset.source||''});return}
    if(action==='close-ticket'){state.ticket=null;render();return}
    if(action==='ticket-side'&&ticket){ticket.side=target.dataset.value;if(ticket.priceMode!=='manual')ticket.priceMode=ticket.side==='SELL'?'bid':'ask';ticket.confirming=false;render();return}
    if(action==='ticket-price-mode'&&ticket){
      if(ticket.orderType==='SL'){const value=Number(quoteFor(ticket.symbol)?.[target.dataset.value]);if(value>0)ticket.trigger=roundTick(value,ticket.spec?.tick||.05).toFixed(2)}
      else ticket.priceMode=target.dataset.value;
      ticket.confirming=false;render();return}
    if(action==='ticket-type'&&ticket){ticket.orderType=target.dataset.value==='SL'?'SL':'LIMIT';ticket.limitEdited=false;ticket.price='';if(ticket.orderType==='LIMIT'&&ticket.priceMode==='manual')ticket.priceMode=ticket.side==='SELL'?'bid':'ask';ticket.confirming=false;ticket.error='';render();return}
    if(action==='ticket-product'&&ticket){ticket.product=target.dataset.value;ticket.confirming=false;render();return}
    if(action==='ticket-send'){sendTicket();return}
    if(action==='trades-tab'){if(TRADE_TABS.some(([value])=>value===target.dataset.value)){tradeUi.tab=target.dataset.value;tradeUi.edit=null;tradeUi.notice=''}
      redrawPage();if(['pnl','tradebook'].includes(tradeUi.tab))loadTradeHistory();return}
    const inTicket=!!target.closest?.('.order-ticket');
    const act=async(run,{after}={})=>{tradeUi.notice='';if(inTicket&&state.ticket)state.ticket.error='';target.disabled=true;
      try{await run();after?.()}catch(error){if(inTicket&&state.ticket){state.ticket.error=error.message;render()}else tradeUi.notice=error.message}finally{target.disabled=false}
      if(getRoute()==='/trades')redrawPage()};
    if(action==='trade-mode'){const mode=target.dataset.value;await act(()=>tradingRequest('/api/trading/mode',{mode}));return}
    if(action==='trade-kill'&&target.dataset.arm==='1'&&target.dataset.armed!=='1'){target.dataset.armed='1';const text=target.innerHTML;target.textContent='Click again to turn the kill switch on';setTimeout(()=>{if(target.isConnected!==false){target.dataset.armed='';target.innerHTML=text}},4000);return}
    if(action==='live-arm'){const acknowledge=!!document.querySelector('[data-live-ack]')?.checked;await act(()=>tradingRequest('/api/trading/live/arm',{acknowledge}));return}
    if(action==='live-recheck'){await act(()=>tradingRequest('/api/trading/live/recheck',{}));return}
    if(action==='trade-kill'){await act(()=>tradingRequest('/api/trading/kill',{on:target.dataset.value==='on'}));return}
    if(action==='trade-risk-save'){const draft=tradeUi.riskDraft||{};await act(()=>tradingRequest('/api/trading/risk',draft),{after:()=>{tradeUi.riskDraft=null}});return}
    if(action==='trade-exit'){await act(()=>tradingRequest('/api/positions/exit',{symbol:target.dataset.symbol,productType:target.dataset.product,clientId:`${Date.now()}`}));return}
    if(action==='trade-exit-all'){if(target.dataset.armed!=='1'){target.dataset.armed='1';target.textContent='Click again to exit all';setTimeout(()=>{if(target.isConnected!==false){target.dataset.armed='';target.textContent='Exit all'}},4000);return}
      await act(()=>tradingRequest('/api/positions/exit',{all:true,clientId:`${Date.now()}`}));return}
    if(action==='order-cancel'){await act(()=>tradingRequest('/api/orders/cancel',{id:target.dataset.id}));return}
    if(action==='order-cancel-all'){await act(()=>tradingRequest('/api/orders/cancel',{all:true}));return}
    if(action==='order-edit'){const order=tradingOf(marketStatus()).orders?.find(o=>o.id===target.dataset.id);if(order){tradeUi.edit={id:order.id,price:String(order.limitPrice),qty:String(order.qty),trigger:order.stopPrice!=null?String(order.stopPrice):'',entry:!order.role,stopLoss:order.exits?.stopLoss>0?String(order.exits.stopLoss):'',target:order.exits?.target>0?String(order.exits.target):''};redrawPage()}return}
    if(action==='order-edit-cancel'){tradeUi.edit=null;redrawPage();return}
    if(action==='stuck-exit'){target.disabled=true;try{await tradingRequest('/api/orders/chase',{id:target.dataset.id})}catch(error){showToast('Exit failed',error.message,{kind:'order',className:'order-toast',duration:9000,href:'#/trades'})}finally{target.disabled=false}return}
    const positionOf=key=>(tradingOf(marketStatus()).positions||[]).find(p=>`${p.symbol}|${p.productType}`===key);
    if(action==='protect-edit'){const p=positionOf(target.dataset.key);if(p){tradeUi.protect={key:target.dataset.key,stopLoss:p.stopLoss>0?String(p.stopLoss):'',target:p.target>0?String(p.target):''};redrawPage()}return}
    if(action==='protect-cancel'){tradeUi.protect=null;redrawPage();return}
    if(action==='protect-save'&&tradeUi.protect){const guard=tradeUi.protect,[symbol,productType]=guard.key.split('|');try{
      const value=key=>{const text=String(guard[key]||'').trim();if(text&&!(Number(text)>0))throw new Error(`${key==='stopLoss'?'Stop-loss':'Target'} must be a price (or empty for none)`);return text?Number(text):null};
      await tradingRequest('/api/positions/protect',{symbol,productType,stopLoss:value('stopLoss'),target:value('target')});tradeUi.protect=null}catch(error){guard.error=error.message}redrawPage();return}
    if(action==='protect-breakeven'){const [symbol,productType]=target.dataset.key.split('|');await act(()=>tradingRequest('/api/positions/protect',{symbol,productType,stopLoss:Number(target.dataset.price)}));return}
    if(action==='order-save'&&tradeUi.edit){const edit=tradeUi.edit;try{
      if(edit.entry)for(const [key,name] of [['stopLoss','Stop-loss'],['target','Target']]){const value=String(edit[key]||'').trim();if(value&&!(Number(value)>0))throw new Error(`${name} must be a price (or empty for none)`)}
      await tradingRequest('/api/orders/modify',{id:edit.id,limitPrice:Number(edit.price),qty:Number(edit.qty),...(edit.trigger?{stopPrice:Number(edit.trigger)}:{}),
      ...(edit.entry?{exits:{stopLoss:String(edit.stopLoss||'').trim()?Number(edit.stopLoss):null,target:String(edit.target||'').trim()?Number(edit.target):null}}:{})});tradeUi.edit=null}catch(error){edit.error=error.message}redrawPage();return}
  });
}
function basicPage(route){
  if(route==='/strategies')return strategiesPage();
  if(route==='/market-profile')return marketProfilePage();
  if(route==='/news'){const {data,error,loading,newKeys}=newsController.getState();return renderNewsPage(data,error,loading,newKeys)}
  if(route==='/trades')return tradesPage();
  const trading=tradingOn(marketStatus()),futureTrade=trading&&marketStatus()?.futureSymbol?tradeButtons(marketStatus().futureSymbol,'NIFTY Futures'):'';
  const quoteMove=kind=>{const change=dayChange(kind);return change===null?'—':`${change>=0?'+':'−'}${Math.abs(change).toFixed(2)}%`};
  return `<div class="detail-page basic-page">${pageHeader('MARKET WATCH','Watchlist','A quick view of related indices and pinned option contracts.')}<div class="basic-grid"><section class="panel watch-card"><div class="feature-head"><div><span class="eyebrow">INDICES · ${marketStatus()?.chain?'FYERS':'DEMO'}</span><h2>Related markets</h2></div></div>${[['NIFTY 50',fmt(SPOT),quoteMove('spot')],['NIFTY Futures',marketStatus()?.chain&&!marketStatus()?.quotes?.[marketStatus()?.futureSymbol]?'—':fmt(FUTURE),quoteMove('future'),futureTrade],...(marketStatus()?.chain?[]:[['BANKNIFTY','54,128.40','+0.21%']]),['India VIX',marketStatus()?.chain?(marketStatus()?.quotes?.['NSE:INDIAVIX-INDEX']?.ltp?fmt(marketStatus().quotes['NSE:INDIAVIX-INDEX'].ltp):marketStatus()?.chain?.vix?fmt(marketStatus().chain.vix):'—'):'12.84',quoteMove('vix')]].map(([n,p,c,extra=''])=>`<div class="watch-row"><strong>${n}</strong><span>${p}</span><b class="${c.startsWith('+')?'positive':'negative'}">${c}</b>${extra}</div>`).join('')}${watchIndexRows()}</section><section class="panel watch-card"><div class="feature-head"><div><span class="eyebrow">PINNED CONTRACTS</span><h2>Options to compare</h2></div></div>${state.pinned.length?state.pinned.map(key=>{const [expiry,side,strike]=key.split('|'),q=toQuote(side,strike,expiry);return `<div class="watch-row"><strong>${fmt(Number(strike),0)} ${side}<small>${expiry}</small></strong><span>₹${fmt(q.ltp)}</span>${trading?tradeButtons(q.symbol,`NIFTY ${fmt(Number(strike),0)} ${side} · ${expiry}`):''}<button type="button" class="row-detail" data-action="show-detail" data-side="${side}" data-strike="${strike}" data-expiry="${expiry}">${icon('arrow',16)}</button></div>`}).join(''):'<div class="mini-empty">No contracts pinned yet. Open a contract detail to add one.</div>'}</section></div></div>`;
}

// Scroll positions of every scrolled element, keyed by tag/classes and position among matches.
// render() rebuilds the page from HTML; without this every re-render on the same page jumps to the top.
const escapeClass=name=>typeof CSS!=='undefined'&&CSS.escape?CSS.escape(name):name.replace(/[^\w-]/g,'\\$&');
const scrollKey=node=>node.tagName.toLowerCase()+[...node.classList].map(name=>`.${escapeClass(name)}`).join('');
function captureScroll(){
  if(typeof root.querySelectorAll!=='function')return null;
  const saved=[],seen=new Map();
  for(const node of root.querySelectorAll('*')){
    if(!node.scrollTop&&!node.scrollLeft)continue;
    let key,index;try{key=scrollKey(node);index=[...document.querySelectorAll(key)].indexOf(node)}catch{continue}
    if(index>=0&&!seen.has(`${key}|${index}`)){seen.set(`${key}|${index}`,1);saved.push([key,index,node.scrollTop,node.scrollLeft])}
  }
  return {saved,x:window.scrollX,y:window.scrollY};
}
function restoreScroll({saved,x,y}){
  for(const [key,index,top,left] of saved){let node;try{node=document.querySelectorAll(key)[index]}catch{continue}if(node){node.scrollTop=top;node.scrollLeft=left}}
  if(x||y)window.scrollTo(x,y);
}
let renderedRoute=null;const tabScroll={};
function render(){
  destroyCandleCharts();const route=getRoute(),scroll=route===renderedRoute?captureScroll():null,focus=captureFocus();let body;
  try{body=route==='/'?terminal():route==='/option-chain'?detailedChain():route==='/gex'?detailedGex():route==='/analytics'?detailedAnalytics():basicPage(route)}
  catch(error){console.error('Page render failed:',error);body='<div class="detail-page basic-page"><section class="panel basic-card"><h1>Page temporarily unavailable</h1><p>Refresh the page to retry. Other pages remain available in the sidebar.</p></section></div>'}
  root.innerHTML=shell(route,body);
  restoreFocus(focus);
  if(route==='/'){setupCandleCharts();setupChartSplitters();setupLayoutSplitter()}setupSplitters();
  ensureVisibleHistory();
  if(route==='/gex')loadGexSession();
  if(route==='/analytics'){loadChainSession();loadStraddle();setupTape(state.draft['/analytics'].expiry)}
  if(route==='/market-profile')loadProfile(route!==renderedRoute&&profileStale());
  if(route==='/trades'&&['pnl','tradebook'].includes(tradeUi.tab))loadTradeHistory();
  if(route==='/strategies'){loadStrategyData();if(!strategyData.backtest||strategyData.backtest.running&&!strategyData.backtestTimer)loadBacktest(!strategyData.backtest)}
  // Same page: keep the reader's place, once sections filled in above have their final height. A new page starts at the top.
  if(scroll)restoreScroll(scroll);else if(renderedRoute!==null&&(window.scrollX||window.scrollY))window.scrollTo(0,0);renderedRoute=route;
  if(route==='/analytics'&&window.__analyticsFocus){const target=document.getElementById(window.__analyticsFocus);target?.scrollIntoView({behavior:'smooth',block:'center'});window.__analyticsFocus=null}
  saveLayout();
  if(route==='/news'&&!document.hidden)newsController.start();else newsController.stop();
}

const historyPending=new Set();
const historyAttemptAt=new Map();
const watchedContracts=new Set();
async function watchContract(expiry,side,strike){
  if(!marketStatus()?.chain)return;
  const key=`${expiry}|${side}|${strike}`;if(watchedContracts.has(key))return;
  watchedContracts.add(key);
  try{const response=await fetch('/api/watch',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({expiry,side,strike})});
    if(!response.ok)watchedContracts.delete(key)}catch{watchedContracts.delete(key)}
}
async function loadHistory(kind,expiry,side,strike,force=false,since=null){
  if(!marketStatus()?.chain)return;
  const key=`${kind}|${expiry}|${side}|${strike}`;
  if(historyPending.has(key)||(!force&&(hasLiveCandles(kind,expiry,side,strike)||Date.now()-(historyAttemptAt.get(key)||0)<60000)))return;
  historyPending.add(key);
  historyAttemptAt.set(key,Date.now());
  try{
    const query=new URLSearchParams({kind,expiry,side,strike:String(strike)});
    // A history audit only rewrites recent candles: fetch from that point, not all 93 days.
    const last=force&&hasLiveCandles(kind,expiry,side,strike)?lastLiveCandleTime(kind,expiry,side,strike):null;
    const from=Number.isFinite(last)?Math.min(last,Number.isFinite(since)&&since>0?since:last-2*86400):null;
    if(Number.isFinite(from))query.set('since',String(Math.max(0,Math.floor(from))));
    const response=await fetch(`/api/history?${query}`);
    if(!response.ok)throw new Error(await response.text());
    const result=await response.json();
    if(result.candles?.length||Number.isFinite(result.since)&&hasLiveCandles(kind,expiry,side,strike)){
      const changed=Number.isFinite(result.since)
        ?mergeLiveHistory(kind,expiry,side,strike,result.symbol,result.candles||[],result.since,result.historyComplete===true)
        :setLiveHistory(kind,expiry,side,strike,result.symbol,result.candles,result.historyComplete===true);
      if(changed){
        if(getRoute()==='/'){
          refreshCandleCharts();
          if(kind==='spot'||kind==='option'&&expiry===state.expiry&&
             (side==='CE'&&strike===state.ce||side==='PE'&&strike===state.pe)){
            refreshContractQuality();
          }
          document.querySelectorAll('.candle-canvas').forEach(canvas=>{
            const d=canvas.dataset;
            if(d.kind!==kind||d.expiry!==expiry||(kind==='option'&&(d.side!==side||Number(d.strike)!==strike)))return;
            const points=candles(kind,expiry,side,strike,d.timeframe||'5m'),panel=canvas.closest('.chart-panel');
            const watermark=panel?.querySelector('.chart-watermark');
            if(watermark)watermark.textContent=`FYERS${result.historyComplete?'':' · PARTIAL HISTORY'} · ${(d.timeframe||'5m').toUpperCase()} · ${points.length} candles`;
            writeChartHeader(panel);
          });
        }else if(getRoute()==='/analytics')render();
        else if(getRoute()==='/strategies'&&kind==='spot'){const grid=document.querySelector('.setup-grid');if(!grid)render();else if(dataMode()!=='demo')grid.outerHTML=renderSetupGrid(marketStatus()?.setups,setupHelpers())}
      }
    }else if(getRoute()==='/'){
      document.querySelectorAll('.candle-canvas').forEach(canvas=>{
        const d=canvas.dataset;
        if(d.kind!==kind||d.expiry!==expiry||(kind==='option'&&(d.side!==side||Number(d.strike)!==strike)))return;
        const watermark=canvas.closest('.chart-panel')?.querySelector('.chart-watermark');
        if(watermark)watermark.textContent=`FYERS HISTORY UNAVAILABLE · ${(d.timeframe||'5m').toUpperCase()}`;
      });
    }
  }catch(error){console.warn('History load:',error)}finally{historyPending.delete(key)}
}
// Refetch recent candles for every loaded series, not only the charts on screen: a series viewed
// earlier keeps receiving live bars and would otherwise never get audited or missed minutes.
function refreshLoadedHistory(since,symbol=null){
  for(const series of loadedSeries()){
    if(symbol&&series.symbol!==symbol)continue;
    if(series.kind==='option')loadHistory('option',series.expiry,series.side,series.strike,true,since);
    else loadHistory(series.kind,state.expiry,'CE',ATM,true,since);
  }
}
function ensureVisibleHistory(){
  if(!marketStatus()?.chain)return;
  document.querySelectorAll('.candle-canvas').forEach(canvas=>{const d=canvas.dataset;if(d.kind==='option')watchContract(d.expiry,d.side,Number(d.strike));loadHistory(d.kind,d.expiry,d.side||'CE',Number(d.strike)||ATM)});
  if(getRoute()==='/'){
    loadHistory('spot',state.expiry,'CE',ATM);
    for(const [side,strike] of [['CE',state.ce],['PE',state.pe]]){watchContract(state.expiry,side,strike);loadHistory('option',state.expiry,side,strike)}
  }
  if(getRoute()==='/strategies')loadHistory('spot',state.expiry,'CE',ATM);
  if(getRoute()==='/analytics'){
    loadHistory('spot',state.expiry,'CE',ATM);
    loadHistory('option',state.expiry,'CE',state.ce);
    loadHistory('option',state.expiry,'PE',state.pe);
  }
}
let lastWatchlistRender=0;
function refreshLiveUi(changedQuotes={}){
  refreshTradingLive();
  if(state.healthOpen)refreshHealthUi();
  if(getRoute()==='/option-chain'){
    const expiry=state.draft['/option-chain'].expiry;
    document.querySelectorAll('[data-action="draft-contract"]').forEach(button=>{
      const q=optionQuote(button.dataset.side,Number(button.dataset.strike),expiry),cell=button.closest('td');
      button.textContent=fmt(q.ltp);
      const stale=staleQuote(q);button.classList.toggle('stale-quote',!!stale);if(stale)button.title=stale;else button.removeAttribute('title');
      if(cell?.nextElementSibling)cell.nextElementSibling.textContent=fmt(q.bid);
      if(cell?.nextElementSibling?.nextElementSibling)cell.nextElementSibling.nextElementSibling.textContent=fmt(q.ask);
    });
    const summary=document.querySelector('.summary-strip');
    if(summary){summary.children[0]?.querySelector('b')?.replaceChildren(document.createTextNode(fmt(SPOT)));summary.children[1]?.querySelector('small')?.replaceChildren(document.createTextNode(`₹${fmt(optionQuote('CE',state.draft['/option-chain'].ce,expiry).ltp)} LTP`));summary.children[2]?.querySelector('small')?.replaceChildren(document.createTextNode(`₹${fmt(optionQuote('PE',state.draft['/option-chain'].pe,expiry).ltp)} LTP`))}
    return;
  }
  if(getRoute()==='/watchlist'&&Date.now()-lastWatchlistRender>=2000){lastWatchlistRender=Date.now();render();return}
  if(getRoute()!=='/'){return}
  refreshCandleCharts();
  document.querySelectorAll('.chart-panel').forEach(writeChartHeader);
  document.querySelectorAll('.quote-grid').forEach(button=>{
    const q=optionQuote(button.dataset.side,Number(button.dataset.strike),state.expiry),items=button.children;
    if(q.side==='CE'){items[0].textContent=fmt(q.ask-q.bid);items[3].textContent=fmt(q.ltp)}
    else{items[0].textContent=fmt(q.ltp);items[3].textContent=fmt(q.ask-q.bid)}
  });
  const context=document.querySelector('.strip-context');if(context){const values=context.querySelectorAll('span b');if(values.length>=3){const ready=!!marketStatus()?.quotes?.[marketStatus()?.futureSymbol];values[0].textContent=fmt(SPOT);values[1].textContent=ready?fmt(FUTURE):'—';values[2].textContent=ready?`${FUTURE-SPOT>=0?'+':''}${fmt(FUTURE-SPOT)}`:'—';values[2].className=basisTone(ready?FUTURE-SPOT:NaN)}}
  const flow=document.querySelector('.live-flow');
  if(flow&&Date.now()-(flow.__renderedAt||0)>=1000){const html=renderLiveFlow({expiry:state.expiry,ce:state.ce,pe:state.pe});if(flow.__html!==html){flow.outerHTML=html;const fresh=document.querySelector('.live-flow');if(fresh){fresh.__html=html;fresh.__renderedAt=Date.now()}}else flow.__renderedAt=Date.now()}
  const selected=[optionQuote('CE',state.ce,state.expiry).symbol,optionQuote('PE',state.pe,state.expiry).symbol];
  const section=document.querySelector('.contract-attractiveness');
  if(section&&selected.some(symbol=>symbol&&changedQuotes[symbol])&&Date.now()-(section.__renderedAt||0)>=1000)refreshContractQuality(section);
}
// Spread-driven; at most once a second, and the DOM is touched only when the markup changes.
function refreshContractQuality(section=document.querySelector('.contract-attractiveness')){
  if(!section)return;
  const html=renderContractAttractiveness({expiry:state.expiry,ce:state.ce,pe:state.pe});
  if(section.__html!==html){section.outerHTML=html;section=document.querySelector('.contract-attractiveness')}
  if(section){section.__html=html;section.__renderedAt=Date.now()}
}
function refreshStatusUi(){refreshHealthUi();refreshBreadthUi()}
function refreshActivityUi(){refreshHealthUi()}
function refreshHealthUi(){
  const wrap=document.querySelector('.health-wrap');if(!wrap)return;
  const html=healthMarkup();if(wrap.__html!==html){wrap.innerHTML=html;wrap.__html=html}
}
async function selectTerminalExpiry(expiry,resetPair=false){
  if(!marketStatus()?.chain){if(resetPair){state.ce=ATM;state.pe=ATM;render()}return}
  try{const response=await fetch('/api/selection',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({expiry})});
    if(response.ok){setLiveState(await response.json());trackGexSnapshot(state.expiry);if(resetPair){state.ce=ATM;state.pe=ATM}render()}}
  catch(error){console.warn('Expiry selection:',error)}
}
// Routine per-expiry chain refreshes arrive one by one; update only what shows them.
const chainUiDue=new Set();let chainUiTimer=null;
function scheduleChainUi(expiry){
  chainUiDue.add(expiry);
  if(chainUiTimer)return;
  chainUiTimer=setTimeout(()=>{chainUiTimer=null;const due=new Set(chainUiDue);chainUiDue.clear();refreshChainUi(due)},150);
}
function refreshChainUi(expiries){
  const route=getRoute();
  if(route==='/'){
    if(!expiries.has(state.expiry))return;
    const lower=document.querySelector('.lower-row');
    if(lower){
      // Keep the reader's place in scrolled panels across the 3-minute chain refresh.
      const scrolls=['.chain-table-wrap','.quick-panel','.compare-list'].map(selector=>[selector,document.querySelector(selector)?.scrollTop||0]);
      lower.outerHTML=lowerPanels();setupSplitters();
      for(const [selector,top] of scrolls){const node=document.querySelector(selector);if(node&&top)node.scrollTop=top}
    }
    const profileCaption=document.querySelector('.spot-profile-status');
    if(profileCaption)profileCaption.outerHTML=spotProfileStatus();
    // The CE/PE chart headers are not rebuilt on a chain refresh: update their build-up tags in place.
    document.querySelectorAll('.chart-build-up').forEach(tag=>{const html=chartBuildUp(tag.dataset.side,state[tag.dataset.side.toLowerCase()]);if(tag.innerHTML!==html)tag.innerHTML=html});
    if(document.querySelector('.health-wrap'))refreshLiveUi();
    redrawCandleCharts();
    return;
  }
  if(route==='/watchlist'){render();return}
  const draft=route==='/option-chain'?state.draft['/option-chain'].expiry:route==='/gex'?state.draft['/gex'].expiry:route==='/analytics'?state.draft['/analytics'].expiry:null;
  if(draft&&(expiries.has(draft)||route==='/gex'&&state.draft['/gex'].scope==='all'))render();
}
let feedSocket=null,feedLostAt=null;
function connectFeed(){
  if(feedSocket&&feedSocket.readyState<=1)return;
  feedSocket=new WebSocket(`${location.protocol==='https:'?'wss':'ws'}://${location.host}/api/stream`);
  feedSocket.onmessage=event=>{
    const message=JSON.parse(event.data);
    if(message.type==='snapshot'){
      const wasDemo=!marketStatus()?.chain,oldExpiry=state.expiry,oldFuture=marketStatus()?.futureSymbol;
      setLiveState(message.state);
      if(wasDemo||oldFuture!==message.state.futureSymbol||oldExpiry!==message.state.expiry)resetChartViews();
      if(wasDemo||!EXPIRIES.includes(oldExpiry)){state.expiry=message.state.expiry||EXPIRIES[0];state.ce=ATM;state.pe=ATM;
        Object.values(state.draft).forEach(d=>{d.expiry=state.expiry;if('ce'in d){d.ce=ATM;d.pe=ATM}})}
      state.pinned=state.pinned.filter(item=>EXPIRIES.includes(item.split('|')[0]));
      trackGexSnapshot(state.expiry);
      render();
      // Back after a dropped connection: minutes sent meanwhile were missed, so reload from just before the drop.
      if(feedLostAt!==null){const since=feedLostAt-600;feedLostAt=null;refreshLoadedHistory(since)}
    }else if(message.type==='chain'){
      const selected=updateLiveChain(message.expiry,message.chain,message.trend);
      if(selected)trackGexSnapshot(message.expiry);
      checkShiftAlerts(message.expiry);
      scheduleChainUi(message.expiry);
    }else if(message.type==='quotes'){
      // Status badges change through 'status' messages; quotes only touch prices and charts.
      updateLiveQuotes(message.quotes,message.forming,message.lastTick,message.closed);refreshLiveUi(message.quotes);checkLevelAlerts();
    }else if(message.type==='status'){
      const current=marketStatus();if(current){setLiveState({...current,mode:message.mode,market:message.market,error:message.error,lastTick:message.lastTick,activity:message.activity||current.activity});refreshStatusUi()}
    }else if(message.type==='activity'){
      const current=marketStatus();if(current){setLiveState({...current,activity:message.activity});refreshActivityUi()}
    }else if(message.type==='indices'){
      const current=marketStatus();if(current){setLiveState({...current,indices:message.indices});if(getRoute()==='/watchlist')render()}
    }else if(message.type==='breadth'){
      const current=marketStatus();if(current){setLiveState({...current,breadth:message.breadth});refreshBreadthUi()}
    }else if(message.type==='analysis'){
      const current=marketStatus();if(current){const previousSetups=current.setups;setLiveState({...current,direction:message.direction,...('setups' in message?{setups:message.setups}:{}),...('realizedVolatility20' in message?{realizedVolatility20:message.realizedVolatility20}:{})});refreshSetupUi(previousSetups);checkSetupAlerts(previousSetups);
        // Replace only the direction block: the panel keeps its scroll position and open evidence.
        const old=document.querySelector('.qa-direction');if(old&&getRoute()==='/'){old.outerHTML=renderDirection({evidenceOpen:!!old.querySelector('.factor-details')?.open});refreshContractQuality()}}
    }else if(message.type==='trading'){
      applyTrading(message.trading);
    }else if(message.type==='history'){
      refreshLoadedHistory(message.from,message.symbol);
    }
  };
  feedSocket.onclose=()=>{feedLostAt??=Math.floor(Date.now()/1000);const current=marketStatus();if(current){setLiveState({...current,mode:'offline',activity:{history:false,chain:false}});render()}setTimeout(connectFeed,3000)};
}
async function bootLive(){
  try{const response=await fetch('/api/state');if(!response.ok)return;
    const live=await response.json();setLiveState(live);resetChartViews();
    if(live.chain){state.expiry=live.expiry||live.chain.expiry;state.ce=ATM;state.pe=ATM;Object.values(state.draft).forEach(d=>{d.expiry=state.expiry;if('ce'in d){d.ce=ATM;d.pe=ATM}})}
    trackGexSnapshot(state.expiry);
    render();connectFeed();
  }catch(error){console.info('FYERS service unavailable; using demo data')}
}

function setupSplitters(){
  document.querySelectorAll('.split-handle').forEach(handle=>{
    const index=Number(handle.dataset.split),row=handle.parentElement,narrow=row.classList.contains('narrow');
    const shares=narrow?state.splitNarrow:state.split,minA=index===0?48:15,minB=narrow?22:index===0?15:18;
    handle.setAttribute('aria-orientation','vertical');
    handle.setAttribute('aria-valuemin',String(minA));
    handle.setAttribute('aria-valuemax',String(shares[index]+shares[index+1]-minB));
    const apply=(start,delta)=>{
      const pair=start[index]+start[index+1],a=Math.max(minA,Math.min(start[index]+delta,pair-minB));
      shares[index]=a;shares[index+1]=pair-a;
      row.style.gridTemplateColumns=narrow?`${shares[0]}fr 6px ${shares[1]}fr`:`${shares[0]}fr 6px ${shares[1]}fr 6px ${shares[2]}fr`;
      handle.setAttribute('aria-valuenow',String(Math.round(a)));
      redrawCandleCharts();saveLayout();
    };
    handle.setAttribute('aria-valuenow',String(Math.round(shares[index])));
    handle.addEventListener('keydown',e=>{if(e.key!=='ArrowLeft'&&e.key!=='ArrowRight')return;e.preventDefault();apply([...shares],e.key==='ArrowRight'?2:-2)});
    handle.addEventListener('pointerdown',e=>{
      e.preventDefault();handle.setPointerCapture(e.pointerId);
      const startX=e.clientX,start=[...shares],width=row.clientWidth;
      const move=ev=>apply(start,(ev.clientX-startX)/width*100);
      const up=()=>{handle.removeEventListener('pointermove',move);handle.removeEventListener('pointerup',up);handle.removeEventListener('pointercancel',up)};
      handle.addEventListener('pointermove',move);handle.addEventListener('pointerup',up);handle.addEventListener('pointercancel',up);
    });
  });
}

// Pointer drag for a splitter: one update per animation frame, layout saved on release.
function trackSplitDrag(handle,e,axis,onDelta){
  e.preventDefault();handle.setPointerCapture(e.pointerId);
  const origin=axis==='x'?e.clientX:e.clientY;let pending=null,frame=0;
  const flush=()=>{frame=0;if(pending!==null)onDelta(pending)};
  const move=ev=>{pending=(axis==='x'?ev.clientX:ev.clientY)-origin;if(!frame)frame=requestAnimationFrame(flush)};
  const up=()=>{if(frame){cancelAnimationFrame(frame);flush()}handle.removeEventListener('pointermove',move);handle.removeEventListener('pointerup',up);handle.removeEventListener('pointercancel',up);saveLayout()};
  handle.addEventListener('pointermove',move);handle.addEventListener('pointerup',up);handle.addEventListener('pointercancel',up);
}

function setupChartSplitters(){
  document.querySelectorAll('.chart-split-handle').forEach(handle=>{
    const group=handle.dataset.chartSplit,index=Number(handle.dataset.index),shares=state[group],axis=group==='chartColumns'||group==='scalperColumns'?'x':'y',container=handle.parentElement;
    // Skip a malformed chart divider without aborting setup for lower-panel splitters.
    if(!Array.isArray(shares))return;
    handle.setAttribute('aria-valuemin','20');handle.setAttribute('aria-valuemax','80');handle.setAttribute('aria-valuenow',String(Math.round(shares[index])));
    // delta is in share units; the shares of one container sum to 100.
    const apply=(start,step,save=true)=>{
      const pair=start[index]+start[index+1];
      const low=group==='chartColumns'?20:group==='spotRows'?45:25,otherLow=group==='chartColumns'?20:group==='spotRows'?10:25,high=group==='chartColumns'?65:group==='spotRows'?90:75;
      const a=Math.max(low,Math.min(high,start[index]+step)),limited=Math.max(low,Math.min(pair-otherLow,a));
      shares[index]=limited;shares[index+1]=pair-limited;
      if(group==='chartColumns'||group==='scalperColumns')container.style.gridTemplateColumns=`minmax(0,${shares[0]}fr) 6px minmax(0,${shares[1]}fr) 6px minmax(0,${shares[2]}fr)`;
      else container.style.gridTemplateRows=`minmax(0,${shares[0]}fr) 6px minmax(0,${shares[1]}fr)`;
      handle.setAttribute('aria-valuenow',String(Math.round(limited)));redrawCandleCharts();if(save)saveLayout();
    };
    handle.addEventListener('keydown',e=>{const positive=axis==='x'?e.key==='ArrowRight':e.key==='ArrowDown',negative=axis==='x'?e.key==='ArrowLeft':e.key==='ArrowUp';if(!positive&&!negative)return;e.preventDefault();apply([...shares],positive?2:-2)});
    handle.addEventListener('pointerdown',e=>{
      // Tracks share the container minus the 6px dividers, so one pixel is total ÷ track pixels.
      const start=[...shares],total=start.reduce((sum,value)=>sum+value,0);
      const track=Math.max(1,(axis==='x'?container.clientWidth:container.clientHeight)-(start.length-1)*6);
      trackSplitDrag(handle,e,axis,px=>apply(start,px/track*total,false));
    });
  });
}

function setupLayoutSplitter(){
  const handle=document.querySelector('.layout-split-handle'),layout=handle?.parentElement;if(!handle||!layout)return;
  const shares=state.layoutRows;
  handle.setAttribute('aria-valuemin','35');handle.setAttribute('aria-valuemax','75');handle.setAttribute('aria-valuenow',String(Math.round(shares[0])));
  const apply=(start,step,save=true)=>{const pair=start[0]+start[1],next=Math.max(35,Math.min(75,start[0]+step)),a=Math.max(35,Math.min(pair-25,next)),chartMin=window.innerWidth<1500?310:350,lowerMin=window.innerWidth<1500?270:305;shares[0]=a;shares[1]=pair-a;layout.style.gridTemplateRows=`48px minmax(${chartMin}px,${shares[0]}fr) 6px minmax(${lowerMin}px,${shares[1]}fr)`;handle.setAttribute('aria-valuenow',String(Math.round(a)));redrawCandleCharts();if(save)saveLayout()};
  handle.addEventListener('keydown',e=>{if(e.key!=='ArrowUp'&&e.key!=='ArrowDown')return;e.preventDefault();apply([...shares],e.key==='ArrowUp'?-3:3)});
  handle.addEventListener('pointerdown',e=>{const start=[...shares],pair=start[0]+start[1],extent=Math.max(1,layout.querySelector('.chart-grid').clientHeight+layout.querySelector('.lower-row').clientHeight);trackSplitDrag(handle,e,'y',px=>apply(start,px/extent*pair,false))});
}

root.addEventListener('click',e=>{const target=e.target.closest('[data-action]');if(target?.dataset.action==='profile-menu'){profileMenuAction(target.dataset.value,target.dataset.letter);return}
  if(profileMenu&&!e.target.closest('.mp-menu')){closeProfileMenu();if(!target)return}
  if(!target){if(e.target.closest('.indicator-dialog'))return;if((state.timeframeMenu&&!e.target.closest('.timeframe-widget'))||(state.indicatorMenu&&!e.target.closest('.indicator-widget'))){state.timeframeMenu=null;state.indicatorMenu=false;render()}return}const action=target.dataset.action,side=target.dataset.side,strike=Number(target.dataset.strike),expiry=target.dataset.expiry;let rerender=true;
  if(action!=='toggle-timeframe'&&action!=='set-timeframe')state.timeframeMenu=null;
  if(!['toggle-indicators','reset-indicators'].includes(action))state.indicatorMenu=false;
  if(action==='theme'){const next=document.documentElement.dataset.theme==='dark'?'light':'dark';document.documentElement.dataset.theme=next;try{localStorage.setItem('terminal-theme',next)}catch{}}
  else if(action==='health')state.healthOpen=!state.healthOpen;
  else if(action==='settings')state.settingsOpen=!state.settingsOpen;
  else if(action==='close-settings')state.settingsOpen=false;
  else if(action==='show-fyers-setup'){state.detail=null;state.fyersSetupOpen=true}
  else if(action==='close-fyers-setup')state.fyersSetupOpen=false;
  else if(action==='news-mark-all-seen')newsController.markAllSeen([...document.querySelectorAll('.news-item-new [data-news-key]')].map(link=>link.dataset.newsKey));
  else if(action==='status-menu')state.statusMenu=!state.statusMenu;
  else if(action==='set-status'){state.status=target.dataset.value;state.statusMenu=false}
  else if(action==='reset-chart-panes'){state.layoutRows=[62,38];resetChartViews();if(state.scalperMode)state.scalperColumns=[33,34,33];else{state.chartColumns=[36,36,28];state.spotRows=[72,28];state.optionRows=[50,50]}}
  else if(action==='toggle-charts-only')state.chartsOnly=!state.chartsOnly;
  else if(action==='jump-latest'){jumpToLatestChart(target.dataset.id);rerender=false}
  else if(action==='reset-atm'){state.ce=ATM;state.pe=ATM}
  else if(action==='chain-tab'){
    // Each tab keeps its own scroll position: the chain table is rebuilt when you come back to it.
    const wrap=document.querySelector(state.chainTab==='chain'?'.chain-table-wrap':'.compare-list');if(wrap)tabScroll[state.chainTab]=wrap.scrollTop;
    state.chainTab=target.dataset.value;render();
    const next=document.querySelector(state.chainTab==='chain'?'.chain-table-wrap':'.compare-list');if(next&&tabScroll[state.chainTab])next.scrollTop=tabScroll[state.chainTab];
    return;
  }
  else if(action==='insight-tab')state.insightTab=target.dataset.value;
  else if(action==='oi-change-base'){if(['open','prev'].includes(target.dataset.value)){state.oiChangeBase=target.dataset.value;saveLayout()}}
  else if(action==='oi-strike-mode'){if(['oi','change'].includes(target.dataset.value)){state.oiStrikeMode=target.dataset.value;saveLayout()}}
  else if(action==='select-contract')state[side.toLowerCase()]=strike;
  else if(action==='step-strike'){const rows=optionChain(state.expiry),strikes=rows.map(r=>r.strike),next=strikes.indexOf(state[side.toLowerCase()])+Number(target.dataset.step);if(strikes.length)state[side.toLowerCase()]=strikes[Math.max(0,Math.min(strikes.length-1,next))]}
  else if(action==='chain-range')state.chainRange=target.dataset.value==='full'?'full':Number(target.dataset.value);
  else if(action==='toggle-timeframe')state.timeframeMenu=state.timeframeMenu===target.dataset.id?null:target.dataset.id;
  else if(action==='toggle-indicators'){state.indicatorMenu=target.dataset.id;state.indicatorDraft=chartIndicatorSettings(target.dataset.id)}
  else if(action==='reset-indicators'){state.indicatorMenu=target.dataset.id;state.indicatorDraft=defaultIndicatorSettings()}
  else if(action==='close-indicators'){state.indicatorMenu=false;state.indicatorDraft=null}
  else if(action==='toggle-gex-overlay')state.gexOverlay=!state.gexOverlay;
  else if(action==='set-timeframe'){if(TIMEFRAMES.includes(target.dataset.value))state.timeframes[target.dataset.id]=target.dataset.value;state.timeframeMenu=null}
  else if(action==='draft-contract')state.draft['/option-chain'][side.toLowerCase()]=strike;
  else if(action==='show-detail')state.detail=toQuote(side,strike,expiry||state.expiry);
  else if(action==='close-detail')state.detail=null;
  else if(action==='pin'){const selectedExpiry=expiry||state.expiry,key=k(toQuote(side,strike,selectedExpiry));state.pinned=state.pinned.includes(key)?state.pinned.filter(x=>x!==key):[...state.pinned,key].slice(-6);if(state.pinned.includes(key)){watchContract(selectedExpiry,side,strike);loadHistory('option',selectedExpiry,side,strike)}}
  else if(action==='apply-chain'){const d=state.draft['/option-chain'];state.expiry=d.expiry;state.ce=d.ce;state.pe=d.pe;selectTerminalExpiry(d.expiry);location.hash='#/';return}
  else if(action==='apply-gex'){state.expiry=state.draft['/gex'].expiry;selectTerminalExpiry(state.expiry,true);location.hash='#/';return}
  else if(action==='apply-analytics'){state.expiry=state.draft['/analytics'].expiry;selectTerminalExpiry(state.expiry,true);location.hash='#/';return}
  else if(action==='gex-scope')state.draft['/gex'].scope=target.dataset.value;
  else if(action==='expand-chart')state.expanded=state.expanded===target.dataset.id?null:target.dataset.id;
  else if(action==='profile-mode'){if(['spot','futures'].includes(target.dataset.value)&&profilePrefs.mode!==target.dataset.value){profilePrefs.mode=target.dataset.value;saveProfilePrefs();loadProfile()}}
  else if(action==='profile-zoom'){const value=target.dataset.value,index=PROFILE_ZOOMS.indexOf(profilePrefs.rowPx);
    profilePrefs.rowPx=value==='fit'?fitRowPx(profileData.data,panelExpanded('market-profile')?expandedSize().height:Math.max(320,window.innerHeight-330)):PROFILE_ZOOMS[Math.max(0,Math.min(PROFILE_ZOOMS.length-1,(index<0?4:index)+Number(value)))];
    saveProfilePrefs();profileData.centred=null;redrawProfile();return}
  else if(action==='profile-earlier'){const first=profileData.data?.sessions?.[0]?.date;if(first){profileData.befores.push(first);loadProfile()}}
  else if(action==='profile-later'){profileData.befores.pop();loadProfile()}
  else if(action==='profile-latest'){profileData.befores=[];loadProfile()}
  else rerender=false;
  if(rerender){render();if(state.indicatorMenu)document.querySelector('.indicator-dialog input')?.focus();else if(action==='close-indicators')document.querySelector(`[data-action="toggle-indicators"][data-id="${target.dataset.id||target.closest('.indicator-dialog')?.querySelector('form')?.dataset.indicatorForm}"]`)?.focus()}
});
function markNewsLinkSeen(event){
  const link=event.target.closest('[data-news-key]');
  if(!link||!newsController.markSeen(link.dataset.newsKey))return;
  const row=link.closest('.news-item');row?.classList.remove('news-item-new');row?.querySelector('.news-new-tag')?.remove();
  const button=document.querySelector('.news-mark-seen'),remaining=document.querySelectorAll('.news-item-new').length;
  if(button){if(remaining)button.textContent=`Mark ${remaining} new as seen`;else button.remove()}
}
function openProfileMenu(svg,clientX,clientY){
  const entries=profileData.data?.entries?.length?profileData.data.entries:profileData.data?.sessions;if(!entries?.length)return false;
  const box=svg.getBoundingClientRect(),scale=(Number(svg.getAttribute('width'))||box.width)/(box.width||1);
  const columns=[...svg.querySelectorAll('g.mp-day')].map(g=>({index:Number(g.dataset.index),x0:Number(g.dataset.x0),w:Number(g.dataset.w),letterX:Number(g.dataset.letterX),charW:Number(g.dataset.charW),spread:g.dataset.spread==='1'}));
  const geometry={columns,top:Number(svg.dataset.top),row:Number(svg.dataset.row),rowPx:Number(svg.dataset.rowPx),header:Number(svg.dataset.header)};
  const hit=profileHit(entries,geometry,(clientX-box.left)*scale,(clientY-box.top)*scale);if(!hit)return false;
  const items=profileMenuItems({entries,index:hit.index,layout:profileLayout,mode:profileData.data.mode,letter:hit.letter});
  profileMenu={x:Math.max(4,Math.min(clientX,window.innerWidth-236)),y:Math.max(4,Math.min(clientY,window.innerHeight-34*items.length-70)),hit,items,entries};
  redrawProfile();return true;
}
function closeProfileMenu(){if(!profileMenu)return false;profileMenu=null;redrawProfile();return true}
function profileMenuAction(action,letter){
  const menu=profileMenu;if(!menu)return;profileMenu=null;
  const before=profileQuery();
  profileLayout=applyProfileAction(profileLayout,action,{entries:menu.entries,index:menu.hit.index,letter});saveProfileLayout();
  if(profileQuery()!==before)loadProfile();
  redrawProfile();
}
root.addEventListener('contextmenu',e=>{const svg=e.target.closest?.('.mp-chart');if(!svg)return;
  if(Date.now()-profilePressedAt<800){e.preventDefault();return}                  // the long press already opened it
  if(openProfileMenu(svg,e.clientX,e.clientY))e.preventDefault()});
let profilePress=null;
root.addEventListener('pointerdown',e=>{if(e.pointerType!=='touch'&&e.pointerType!=='pen')return;const svg=e.target.closest?.('.mp-chart');if(!svg)return;
  clearTimeout(profilePress?.timer);const x=e.clientX,y=e.clientY;profilePress={x,y,timer:setTimeout(()=>{profilePress=null;if(openProfileMenu(svg,x,y))profilePressedAt=Date.now()},550)}});
const cancelProfilePress=e=>{if(!profilePress)return;if(e.type==='pointermove'&&Math.hypot(e.clientX-profilePress.x,e.clientY-profilePress.y)<10)return;clearTimeout(profilePress.timer);profilePress=null};
['pointermove','pointerup','pointercancel'].forEach(type=>root.addEventListener(type,cancelProfilePress));
window.addEventListener('keydown',e=>{if(e.key==='Escape')closeProfileMenu()});
// Market profile crosshair (mouse only): follows the pointer with the price on the axis, for reading levels.
root.addEventListener('pointermove',e=>{
  if(e.pointerType&&e.pointerType!=='mouse')return;
  const svg=e.target.closest?.('.mp-chart');if(!svg){if(profileCross){profileCross=null;placeCrosshair(document.querySelector('.mp-chart'),null)}return}
  const box=svg.getBoundingClientRect(),scale=(Number(svg.getAttribute('width'))||box.width)/(box.width||1);
  profileCross={x:(e.clientX-box.left)*scale,y:(e.clientY-box.top)*scale};placeCrosshair(svg,profileCross);
});
root.addEventListener('pointerout',e=>{const svg=e.target.closest?.('.mp-chart');if(svg&&!svg.contains(e.relatedTarget)){profileCross=null;placeCrosshair(svg,null)}});
root.addEventListener('click',markNewsLinkSeen);
root.addEventListener('auxclick',markNewsLinkSeen);
root.addEventListener('submit',e=>{
  const form=e.target.closest('[data-indicator-form]');if(!form)return;
  e.preventDefault();if(!form.reportValidity())return;
  const id=form.dataset.indicatorForm;setChartIndicatorSettings(id,indicatorSettingsFromForm(form));
  state.indicatorMenu=false;state.indicatorDraft=null;render();
  document.querySelector(`[data-action="toggle-indicators"][data-id="${id}"]`)?.focus();
});
root.addEventListener('change',e=>{const target=e.target;if(target.dataset.action==='volume'){setChartVolumeEnabled(target.checked)}else if(target.dataset.action==='setup-alerts'){setupAlerts=target.checked;try{localStorage.setItem(SETUP_ALERT_KEY,String(setupAlerts))}catch{}try{if(setupAlerts&&typeof Notification!=='undefined'&&Notification.permission==='default')Notification.requestPermission()}catch{}}else if(target.dataset.action==='shift-alerts'){shiftAlerts=target.checked;shiftState.clear();try{localStorage.setItem(SHIFT_ALERT_KEY,String(shiftAlerts))}catch{}try{if(shiftAlerts&&typeof Notification!=='undefined'&&Notification.permission==='default')Notification.requestPermission()}catch{}}else if(target.dataset.action==='level-alerts'){levelAlerts=target.checked;alertSide.clear();try{localStorage.setItem(ALERT_KEY,String(levelAlerts))}catch{}try{if(levelAlerts&&typeof Notification!=='undefined'&&Notification.permission==='default')Notification.requestPermission()}catch{}}else if(target.dataset.action==='chart-grid'){setChartGridEnabled(target.checked)}else if(target.dataset.action==='spot-profile-mode'){setSpotProfileSettings({mode:target.value});render()}else if(target.dataset.action==='spot-profile-compare'){setSpotProfileSettings({compare:target.value});const caption=document.querySelector('.spot-profile-status');if(caption)caption.outerHTML=spotProfileStatus();redrawCandleCharts()}else if(target.dataset.action==='profile-strike-count'){setSpotProfileSettings({strikeCount:target.value});render()}else if(target.dataset.action==='profile-poc-path'){profilePrefs.pocPath=target.checked;saveProfilePrefs();if(getRoute()==='/market-profile')redrawProfile()}else if(target.dataset.action==='profile-row'){const value=Number(target.value);if(PROFILE_ROWS.includes(value)){profilePrefs.row=value;saveProfilePrefs();profileData.befores=[];render();if(getRoute()==='/market-profile')loadProfile()}}else if(target.dataset.action==='profile-days'){const value=Number(target.value);if(PROFILE_DAYS.includes(value)){profilePrefs.days=value;saveProfilePrefs();profileData.befores=[];render();if(getRoute()==='/market-profile')loadProfile()}}else if(target.dataset.action==='scalper-mode'){state.scalperMode=target.checked;render()}else if(target.dataset.action==='terminal-expiry'){state.expiry=target.value;selectTerminalExpiry(state.expiry,true);render()}else if(target.dataset.action==='chain-range'){state.chainRange=target.value==='full'?'full':Number(target.value);render()}else if(target.dataset.action==='draft-expiry'){const d=state.draft[target.dataset.page];d.expiry=target.value;if(target.dataset.page==='/option-chain'){d.ce=marketStatus()?.chains?.[d.expiry]?.atm||ATM;d.pe=d.ce}render()}});
root.addEventListener('click',e=>{const link=e.target.closest('[data-focus]');if(link){window.__analyticsFocus=link.dataset.focus;setTimeout(()=>{if(getRoute()==='/analytics'){document.getElementById(link.dataset.focus)?.scrollIntoView({behavior:'smooth',block:'center'});window.__analyticsFocus=null}},30)}});
// Journal form and buttons: registered after the page's main listeners.
function setupJournalEvents(){
root.addEventListener('input',e=>{const field=e.target.dataset?.field;if(field&&e.target.closest('[data-journal-form]'))journalDraft[field]=e.target.value});
root.addEventListener('change',e=>{if(e.target.matches?.('[data-backtest-days]')){strategyData.backtestDays=Number(e.target.value)||40;return}
  const field=e.target.dataset?.field;if(!field||!e.target.closest('[data-journal-form]'))return;journalDraft[field]=e.target.value;
  if(field==='side'||field==='expiry'||field==='strike')render()});
root.addEventListener('click',async e=>{
  const run=e.target.closest('[data-action="backtest-run"]');
  if(run){run.disabled=true;
    try{const response=await fetch('/api/backtest',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({days:strategyData.backtestDays})});
      if(!response.ok)throw new Error(await response.text())}
    catch(error){strategyData.backtest={...strategyData.backtest,running:false,progress:{error:error.message}};const card=document.querySelector('.backtest-card');if(card)card.outerHTML=renderBacktest(strategyData.backtest,strategyData.backtestDays);return}
    loadBacktest(false);return}
  const target=e.target.closest('[data-action^="journal-"]');if(!target)return;
  const action=target.dataset.action;
  if(action==='journal-ltp'){const ltp=setupHelpers().ltp(journalDraft);if(Number.isFinite(ltp)){journalDraft.entry=String(ltp);render()}return}
  if(action==='journal-add'){
    const strike=Number(journalDraft.strike),qty=Number(journalDraft.qty),entry=Number(journalDraft.entry);
    if(!(strike>0)||!(qty>0)||!(entry>0)){journalDraft.error='Strike, quantity and entry price are required.';render();return}
    const {dir,bias}=directionState(),quote=optionQuote(journalDraft.side,strike,journalDraft.expiry),feed=marketStatus();
    const fit=contractAttractiveness(quote,{spotBars:candles('spot',journalDraft.expiry,'CE',ATM,'1m'),optionBars:candles('option',journalDraft.expiry,journalDraft.side,strike,'1m'),asOf:feed?.lastTick||Date.now()/1000,spot:SPOT});
    const context={spot:SPOT,direction:dir?.available?{score:dir.score,sentiment:dir.sentiment,action:dir.action}:null,
      setupsReady:(feed?.setups?.setups||[]).filter(setup=>setup.state==='ready').map(setup=>`${setup.key}:${setup.side}`),quality:fit.score,response:fit.response.score};
    try{
      await journalRequest('/api/journal',{openedAt:Math.floor(Date.now()/1000),side:journalDraft.side,strike,expiry:journalDraft.expiry,qty,entry,
        setup:journalDraft.setup||null,note:journalDraft.note,withBias:bias===null?'none':bias===journalDraft.side?'with':'against',context});
      try{localStorage.setItem('terminal.journal.qty',String(qty))}catch{}
      Object.assign(journalDraft,{entry:'',note:'',error:''});
    }catch(error){journalDraft.error=error.message}
    await reloadJournal();return;
  }
  const id=Number(target.dataset.id),trade=strategyData.journal?.entries?.find(item=>item.id===id);if(!trade)return;
  if(action==='journal-close'){
    const input=document.querySelector(`[data-exit-for="${id}"]`),value=Number(input?.value)||optionQuote(trade.side,trade.strike,trade.expiry).ltp;
    if(!(value>0)){journalDraft.error='Enter an exit price.';render();return}
    try{await journalRequest('/api/journal',{...trade,exit:value,closedAt:Math.floor(Date.now()/1000)});journalDraft.error=''}catch(error){journalDraft.error=error.message}
    await reloadJournal();return;
  }
  if(action==='journal-delete'){
    if(journalDraft.confirmDelete!==id){journalDraft.confirmDelete=id;render();return}
    journalDraft.confirmDelete=null;
    try{await journalRequest('/api/journal/delete',{id})}catch(error){journalDraft.error=error.message}
    await reloadJournal();
  }
});
}
setupJournalEvents();
setupTradingEvents();
window.addEventListener('keydown',e=>{
  if(!state.indicatorMenu||e.key!=='Tab')return;
  const controls=[...document.querySelectorAll('.indicator-dialog button,.indicator-dialog input')],first=controls[0],last=controls.at(-1);
  if(e.shiftKey&&document.activeElement===first){e.preventDefault();last?.focus()}
  else if(!e.shiftKey&&document.activeElement===last){e.preventDefault();first?.focus()}
});
window.addEventListener('hashchange',()=>{state.timeframeMenu=null;state.indicatorMenu=false;state.expanded=null;render()});
document.addEventListener('visibilitychange',()=>{if(getRoute()==='/news'){if(document.hidden)newsController.stop();else{newsController.start();render()}}});
window.addEventListener('online',render);window.addEventListener('offline',render);
window.addEventListener('keydown',e=>{if(e.key==='Escape'&&state.ticket){state.ticket=null;render()}else if(e.key==='Escape'&&state.healthOpen){state.healthOpen=false;render()}});
window.addEventListener('keydown',e=>{if(e.key==='Escape'&&(state.detail||state.fyersSetupOpen||state.expanded||state.statusMenu||state.timeframeMenu||state.indicatorMenu||state.settingsOpen)){state.detail=null;state.fyersSetupOpen=false;state.expanded=null;state.statusMenu=false;state.timeframeMenu=null;state.indicatorMenu=false;state.settingsOpen=false;render()}});
window.addEventListener('resize',()=>{const narrow=window.innerWidth<1500;if(narrow!==state.previousNarrow){state.previousNarrow=narrow;render()}});
const breadthAgeTimer=setInterval(refreshBreadthUi,60_000);breadthAgeTimer.unref?.();
render();
bootLive();
