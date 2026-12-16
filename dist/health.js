// Top bar health pill: one dot and one word for "can I trust what I'm seeing?", replacing the separate
// Synced, Market open, Online and data-source pills. Click it for the full detail.
const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const SOURCE={live:'FYERS live',stale:'FYERS: no ticks for 15 s',offline:'Collector not connected to FYERS',setup:'FYERS app details not set',login:'FYERS login required',demo:'Demo data (collector not reachable)'};
const time=at=>at?new Date(at*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',second:'2-digit'}):'—';

/** The pill's word and tone. Problems win over everything else; a closed market is quiet, not a warning. */
export function healthStatus({mode='demo',market,online=true,activity}={}){
  const syncing=!!(activity?.history||activity?.chain);
  if(!online)return {word:'Offline',tone:'red',why:'Your browser is offline'};
  if(mode==='login')return {word:'Login needed',tone:'red',why:SOURCE.login};
  if(mode==='setup')return {word:'FYERS setup',tone:'red',why:SOURCE.setup};
  if(mode==='demo')return {word:'Demo data',tone:'amber',why:SOURCE.demo};
  if(market==='closed')return {word:'Closed',tone:'neutral',syncing,why:'Market closed'};
  if(mode==='offline')return {word:'Offline',tone:'red',why:SOURCE.offline};
  if(mode==='stale')return {word:'Stale',tone:'amber',why:SOURCE.stale};
  if(activity?.historyError)return {word:'Sync issue',tone:'amber',why:`History sync issue: ${activity.historyError}`};
  return {word:'Live',tone:'green',syncing,why:syncing?'Live; refreshing in the background':'Everything is up to date'};
}

export function healthPill(input){
  const status=healthStatus(input);
  return `<button type="button" class="health-pill ${status.tone}${status.syncing?' syncing':''}" data-action="health" aria-expanded="${!!input?.open}" aria-haspopup="dialog" title="${esc(status.why)}: click for details"><i></i><span>${esc(status.word)}</span></button>`;
}

/** The detail panel: one row per check, each with its own tone. */
export function healthPanel({mode='demo',market,online=true,activity,activityText='',error='',lastTick,chainAt,connect=''}={}){
  const row=(label,value,tone,note='')=>`<div class="health-row"><i class="${tone}"></i><span>${label}</span><b>${esc(value)}</b>${note?`<small>${esc(note)}</small>`:''}</div>`;
  const syncing=activity?.history||activity?.chain;
  return `<div class="health-backdrop" data-action="health"></div><section class="health-panel" role="dialog" aria-label="Connection and data status">
${row('Data source',SOURCE[mode]||mode,mode==='live'?'green':['stale','demo'].includes(mode)?'amber':'red',error)}
${row('Market',market==='open'?'Open':market==='closed'?'Closed':'Unknown',market==='open'?'green':'neutral')}
${row('Browser',online?'Online':'Offline',online?'green':'red')}
${row('History',activityText||'—',activity?.historyError?'amber':syncing?'amber':activity?'green':'neutral')}
${row('Last price',time(lastTick),'neutral')}${row('Chain as of',chainAt||'—','neutral')}${connect?`<div class="health-action">${connect}</div>`:''}</section>`;
}
