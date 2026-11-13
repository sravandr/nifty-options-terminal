import { optionChain, marketStatus } from './data.js';

const STORAGE_KEY='terminal-spot-profile-v1';
const modes=new Set(['off','oi','volume']);
// Baseline for the change markers: ~30 minutes ago, previous chain snapshot, session open, or none.
export const PROFILE_COMPARISONS={window:'Δ 30 min',prev:'Δ last snapshot',open:'Δ since open',off:'No change'};
const comparisons=new Set(Object.keys(PROFILE_COMPARISONS));
const countValue=value=>value!==null&&String(value).trim()!==''&&Number.isFinite(Number(value))?
  Math.max(1,Math.min(50,Math.trunc(Number(value)))):10;
function readSettings(){
  try{
    const saved=JSON.parse(localStorage.getItem(STORAGE_KEY)||'{}');
    return {mode:modes.has(saved.mode)?saved.mode:'oi',strikeCount:countValue(saved.strikeCount),
      compare:comparisons.has(saved.compare)?saved.compare:'window'};
  }catch{return {mode:'oi',strikeCount:10,compare:'window'}}
}
let settings=readSettings();
export const spotProfileSettings=()=>({...settings});
export function setSpotProfileSettings(patch){
  settings={mode:modes.has(patch.mode)?patch.mode:settings.mode,
    strikeCount:patch.strikeCount===undefined?settings.strikeCount:countValue(patch.strikeCount),
    compare:comparisons.has(patch.compare)?patch.compare:settings.compare};
  try{localStorage.setItem(STORAGE_KEY,JSON.stringify(settings))}catch{}
  return spotProfileSettings();
}

export function nearestProfileStrikes(rows,spot,count=10){
  if(!Array.isArray(rows)||!Number.isFinite(Number(spot))||Number(spot)<=0)return [];
  return rows.filter(row=>Number.isFinite(Number(row?.strike)))
    .sort((a,b)=>Math.abs(Number(a.strike)-spot)-Math.abs(Number(b.strike)-spot)||Number(a.strike)-Number(b.strike))
    .slice(0,countValue(count)).sort((a,b)=>Number(a.strike)-Number(b.strike));
}

export function spotProfileSnapshot(expiry,spot,config=spotProfileSettings()){
  if(config.mode==='off')return {rows:[],max:0,available:false,reason:'Off',observedAt:null,demo:false};
  const feed=marketStatus(),live=!!feed?.chain;
  const chain=live?(feed.chains?.[expiry]||(feed.chain?.expiry===expiry?feed.chain:null)):null;
  if(live&&!chain)return {rows:[],max:0,available:false,reason:'Chain unavailable',observedAt:null,demo:false};
  const sourceRows=live?chain.rows:optionChain(expiry);
  const selected=nearestProfileStrikes(sourceRows,spot,config.strikeCount);
  const metric=config.mode;
  // Server baselines: [ceOi, peOi, ceVolume, peVolume] per strike at the comparison snapshot.
  const compare=config.compare||'window',base=compare!=='off'?chain?.intraday?.bases?.[compare]:null;
  const baseAt=base&&base.t!==chain?.observedAt?base.t:null,offset=metric==='oi'?0:2;
  const rows=selected.map(row=>{
    const value=side=>{const raw=Number(row[side]?.[metric]);return Number.isFinite(raw)&&raw>=0?raw:null};
    const previous=baseAt?base.rows?.[String(row.strike)]:null;
    const baseValue=index=>{const raw=Number(previous?.[index]);return previous&&previous[index]!==null&&Number.isFinite(raw)&&raw>=0?raw:null};
    return {strike:Number(row.strike),ce:value('ce'),pe:value('pe'),ceBase:baseValue(offset),peBase:baseValue(offset+1)};
  });
  const max=Math.max(0,...rows.flatMap(row=>[row.ce,row.pe].filter(Number.isFinite)));
  // Bars and markers share one scale; a shrunken bar's former length can exceed today's maximum.
  const scale=Math.max(max,...rows.flatMap(row=>[row.ceBase,row.peBase].filter(Number.isFinite)));
  return {rows,max,scale,available:rows.length>0&&max>0,
    reason:rows.length?max>0?'':'No usable values':'No strikes',
    observedAt:chain?.observedAt??null,demo:!live,compare,baseAt,metric};
}
