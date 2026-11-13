const escapeHtml=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const fmtTime=timestamp=>timestamp?new Date(timestamp*1000).toLocaleString('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}):'Unknown time';
const safeUrl=value=>{try{const url=new URL(value);return ['https:','http:'].includes(url.protocol)?url.href:null}catch{return null}};
const STORAGE_KEY='terminal-news-seen-v1';
const MAX_KNOWN=500;
export const newsItemKey=item=>`${item.feed||''}|${item.url||''}|${item.title||''}`;

function newsRow(item,stale,newKeys){
  const url=safeUrl(item.url);if(!url)return '';
  const key=newsItemKey(item),isNew=!stale&&newKeys.has(key);
  return `<article class="news-item ${isNew?'news-item-new':''}"><div class="news-item-meta"><span>${escapeHtml(item.source)}</span><time datetime="${new Date(item.publishedAt*1000).toISOString()}">${fmtTime(item.publishedAt)} IST</time>${isNew?'<span class="news-new-tag">NEW</span>':''}${stale?'<span class="news-stale-tag">Cached</span>':''}</div><a href="${escapeHtml(url)}" data-news-key="${escapeHtml(key)}" target="_blank" rel="noopener noreferrer">${escapeHtml(item.title)} <span aria-hidden="true">↗</span></a></article>`;
}

function newsSection(label,kicker,items,empty,sources,newKeys){
  return `<section class="panel news-section"><div class="feature-head"><div><span class="eyebrow">${kicker}</span><h2>${label}</h2></div><span class="news-count">${items.length} ${items.length===1?'item':'items'}</span></div>${items.length?`<div class="news-list">${items.map(item=>newsRow(item,sources?.[item.feed]?.stale,newKeys)).join('')}</div>`:`<p class="news-section-empty">${empty}</p>`}</section>`;
}

export function renderNewsPage(data,error,loading=false,newKeys=new Set()){
  const items=Array.isArray(data?.items)?data.items:[],notices=Array.isArray(data?.notices)?data.notices:[],globalItems=Array.isArray(data?.globalItems)?data.globalItems:[];
  const sources=error&&data?Object.fromEntries(Object.entries(data.sources||{}).map(([name,state])=>[name,{...state,stale:true}])):data?.sources||{},pulse=sources.pulse;
  const status=!data?(loading?'Loading RSS headlines…':error?'News service unavailable':'Waiting for news'):
    pulse?.stale?'Pulse feed delayed · showing cached headlines':`Pulse updated ${fmtTime(pulse?.updatedAt)} IST`;
  const feedLabels={pulse:'Zerodha Pulse',zerodha:'Zerodha Bulletin',nse:'NSE',rbi:'RBI',cnbc:'CNBC Top News',bloomberg:'Bloomberg Markets'};
  const failures=Object.entries(sources).filter(([,state])=>state?.stale).map(([name])=>feedLabels[name]||name);
  const now=items.filter(item=>item.section==='now');
  const context=items.filter(item=>item.section==='context');
  const sourceLine=data?`<div class="news-sources" aria-label="Feed refresh times">${Object.entries({pulse:'Pulse',zerodha:'Zerodha Bulletin',nse:'NSE',rbi:'RBI',cnbc:'CNBC Top News',bloomberg:'Bloomberg Markets'}).map(([key,label])=>`<span class="${sources[key]?.stale?'stale':''}"><b>${label}</b> ${sources[key]?.updatedAt?`${fmtTime(sources[key].updatedAt)} IST`:'Unavailable'}${sources[key]?.stale?' · delayed':''}</span>`).join('')}</div>`:'';
  const visibleNew=[...items,...notices,...globalItems].filter(item=>!sources[item.feed]?.stale&&newKeys.has(newsItemKey(item))).length;
  return `<div class="detail-page news-page"><div class="page-heading"><div><div class="eyebrow">INTRADAY CONTEXT</div><h1>News</h1><p>Index, F&amp;O and market-moving updates from Zerodha Pulse, official notices, and select global markets.</p></div><div class="page-actions"><span class="news-feed-status ${pulse?.stale?'stale':''}" role="status">${escapeHtml(status)}</span>${visibleNew?`<button type="button" class="small-button news-mark-seen" data-action="news-mark-all-seen">Mark ${visibleNew} new as seen</button>`:''}</div></div>${sourceLine}${error?`<p class="news-error" role="alert">${escapeHtml(error)}${data?' Showing the last available feed.':''}</p>`:''}${failures.length?`<p class="news-source-warning">Feed delayed: ${failures.map(escapeHtml).join(', ')}. Check each article’s publication time.</p>`:''}<div class="news-layout"><div class="news-primary">${newsSection('Market now','CURRENT SESSION',now,'No matching current-session headlines in the feed.',sources,newKeys)}${newsSection('Market context','RECENT HEADLINES',context,'No additional index or options headlines in the feed.',sources,newKeys)}</div><div class="news-secondary">${newsSection('Trading notices','ZERODHA · NSE · RBI',notices,'No relevant official notices in the last seven days.',sources,newKeys)}${newsSection('Global markets','US · WORLD',globalItems,'No major US or global market headlines in the last 36 hours.',sources,newKeys)}</div></div><p class="news-footnote">Publication times are shown in IST. Headlines provide context, not trade signals; RSS updates may arrive after market moves.</p></div>`;
}

export function createNewsController({fetcher=fetch,clock=Date.now,isActive,onChange,setTimer=setInterval,clearTimer=clearInterval,storage}={}){
  let active=false,timer=null,pending=false,lastAttempt=-Infinity,data=null,error=null;
  if(storage===undefined){try{storage=globalThis.localStorage}catch{storage=null}}
  let saved=null;
  try{saved=JSON.parse(storage?.getItem(STORAGE_KEY)||'null')}catch{}
  let hasBaseline=Array.isArray(saved?.known);
  const known=hasBaseline?saved.known.filter(key=>typeof key==='string').slice(-MAX_KNOWN):[];
  const knownSet=new Set(known);
  const newKeys=new Set(Array.isArray(saved?.unread)?saved.unread.filter(key=>knownSet.has(key)):[]);
  const persist=()=>{try{storage?.setItem(STORAGE_KEY,JSON.stringify({known,unread:[...newKeys]}))}catch{}};
  function record(result){
    const fresh=[...result.items,...result.notices,...result.globalItems].filter(item=>result.sources?.[item.feed]?.updatedAt&&!result.sources[item.feed].stale);
    if(!fresh.length&&!hasBaseline)return;
    let changed=!hasBaseline;
    for(const item of fresh){
      const key=newsItemKey(item);
      if(knownSet.has(key))continue;
      known.push(key);knownSet.add(key);
      if(hasBaseline)newKeys.add(key);
      changed=true;
    }
    hasBaseline=true;
    while(known.length>MAX_KNOWN){const old=known.shift();knownSet.delete(old);newKeys.delete(old)}
    if(changed)persist();
  }
  async function refresh(){
    if(!active||!isActive()||pending||clock()-lastAttempt<180_000)return;
    lastAttempt=clock();pending=true;
    try{
      const response=await fetcher('/api/news');
      if(!response.ok)throw new Error('News request failed');
      const result=await response.json();
      if(!result||!Array.isArray(result.items)||!Array.isArray(result.notices))throw new Error('Invalid news response');
      result.globalItems=Array.isArray(result.globalItems)?result.globalItems:[];
      record(result);
      data=result;error=null;
    }catch{
      error='Could not refresh news.';
    }finally{
      pending=false;if(active&&isActive())onChange();
    }
  }
  function start(){if(active||!isActive())return;active=true;timer=setTimer(refresh,60_000);refresh()}
  function stop(){active=false;if(timer!==null){clearTimer(timer);timer=null}}
  function markSeen(key){if(!newKeys.delete(key))return false;persist();return true}
  function markAllSeen(keys=[...newKeys]){let changed=false;for(const key of keys)changed=newKeys.delete(key)||changed;if(changed)persist()}
  return {start,stop,refresh,markSeen,markAllSeen,getState:()=>({data,error,loading:pending,newKeys:new Set(newKeys)})};
}
