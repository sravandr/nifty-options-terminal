import { SPOT, candles, candleChangeIndex, compactAmount, fmt, gexSnapshot, marketStatus } from './data.js';
import { createIndicatorRunner, sessionDay } from './indicators.js';
import { OPEN_MINUTE, barCloseTime, closeMinute, frameSeconds, istMinute } from './session.js';
export { barCloseTime };
import { chartIndicatorSettings } from './indicator-settings.js';
import { spotProfileSnapshot } from './oi-profile.js';
import { expectedMoveLevels } from './gex-context.js';

const viewByChart=new Map();
// Indicator state survives page re-renders: reopening a menu or switching pages does not
// recompute every lookback when the candles have not changed.
const studyCache=new Map();
const priceScaleByChart=new Map();
const state={hoverTime:null,hoverPrice:null,active:null,pan:null,dragLine:null};
let instances=[];
let gridEnabled=true;
try{gridEnabled=localStorage.getItem('terminal-chart-grid-v1')!=='false'}catch{}
export function chartGridEnabled(){return gridEnabled}
// Trading lines (open position, working orders) come from the page: chart -> [{price,label,color,dash,strong}].
// A line with `close` gets a small ✕ box after its label; clicking it calls the page's close handler with `line.close`.
// A line with `drag` ({id,name,tick,...}) can be dragged up or down; on release the page's drag handler gets
// (line.drag, new price). An entry with `mark` ({mark:true,time,price,side}) is a fill, drawn as ▲ / ▼ on its bar.
let tradeLines=null,tradeLineClose=null,tradeLineDrag=null;
export function setChartTradeLines(provider,onClose=null,onDrag=null){tradeLines=typeof provider==='function'?provider:null;tradeLineClose=typeof onClose==='function'?onClose:null;tradeLineDrag=typeof onDrag==='function'?onDrag:null}
/** Horizontal trade lines with a label at the right of the plot, beside the price axis; one off the visible
 * range is pinned to the top or bottom edge with an arrow instead of a line. Labels that would overlap (two lines
 * at close prices, or both pinned to the same edge) are stacked one above the other. Returns the number drawn;
 * the ✕ boxes drawn (for closable lines) are left in `hits` as {x,y,w,h,close}. */
export function drawTradeLines(ctx,plot,yOf,lines,hits=[]){
  let drawn=0;const taken=[];
  ctx.save();ctx.font='600 10px Segoe UI, Arial';
  for(const line of lines){
    if(line.mark||!Number.isFinite(line.price))continue;
    const y=yOf(line.price),above=y<plot.y,below=y>plot.y+plot.h,inside=!above&&!below;
    if(inside){ctx.save();ctx.setLineDash(line.dash||[]);ctx.strokeStyle=line.color;ctx.lineWidth=line.strong?1.6:1.2;ctx.beginPath();ctx.moveTo(plot.x,Math.round(y)+.5);ctx.lineTo(plot.x+plot.w,Math.round(y)+.5);ctx.stroke();ctx.restore()}
    const text=`${above?'▲ ':below?'▼ ':''}${line.label}`,width=Math.ceil(ctx.measureText(text).width)+10,wanted=Math.max(plot.y,Math.min(plot.y+plot.h-16,y-8));
    let labelY=wanted;
    for(let step=1;taken.some(t=>Math.abs(t-labelY)<17)&&step<40;step++){
      const offset=Math.ceil(step/2)*18*(step%2?-1:1),next=wanted+offset;
      if(next>=plot.y&&next<=plot.y+plot.h-16)labelY=next;
    }
    taken.push(labelY);
    const box=line.close?16:0,gap=box?2:0;
    const labelX=Math.max(plot.x+4,plot.x+plot.w-width-gap-box-4);
    ctx.fillStyle=line.color;ctx.globalAlpha=inside?.92:.75;ctx.fillRect(labelX,labelY,width,16);ctx.globalAlpha=1;
    ctx.fillStyle=line.text||'#0b1214';ctx.fillText(text,labelX+5,labelY+11.5);drawn++;
    if(line.drag&&inside){hits.push({x:plot.x,y:Math.round(y)-4,w:plot.w,h:8,drag:line.drag,price:line.price});hits.push({x:labelX,y:labelY,w:width,h:16,drag:line.drag,price:line.price})}
    if(box){
      const x=labelX+width+gap;
      ctx.fillStyle='#0b1214';ctx.fillRect(x,labelY,box,16);ctx.strokeStyle=line.color;ctx.lineWidth=1;ctx.strokeRect(x+.5,labelY+.5,box-1,15);
      ctx.fillStyle=line.color;ctx.textAlign='center';ctx.fillText('✕',x+box/2,labelY+11.5);ctx.textAlign='left';
      hits.push({x,y:labelY,w:box,h:16,close:line.close});
    }
  }
  ctx.restore();return drawn;
}
/** The bar a time falls in: the last bar that starts at or before it (-1 when before the first). */
export function barIndexAt(points,time){
  let low=0,high=points.length-1,found=-1;
  while(low<=high){const mid=(low+high)>>1;if(points[mid].time<=time){found=mid;low=mid+1}else high=mid-1}
  return found;
}
/** Fills on the chart: ▲ (buy) with its tip at the fill price, ▼ (sell) likewise, beside the bar it happened in. */
export function drawTradeMarks(ctx,plot,yOf,xOf,points,s,e,marks,step){
  let drawn=0;
  ctx.save();
  for(const mark of marks){
    const index=barIndexAt(points,mark.time);if(index<s||index>e||!Number.isFinite(mark.price))continue;
    const y=yOf(mark.price);if(y<plot.y||y>plot.y+plot.h)continue;
    const x=xOf(index)-Math.max(4,Math.min(10,step*.6))/2-5,buy=mark.side===1,size=5;
    ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(x-size,buy?y+size*1.6:y-size*1.6);ctx.lineTo(x+size,buy?y+size*1.6:y-size*1.6);ctx.closePath();
    ctx.fillStyle=buy?'#34bfa4':'#e07883';ctx.strokeStyle='#0b1214';ctx.lineWidth=1;ctx.fill();ctx.stroke();drawn++;
  }
  ctx.restore();return drawn;
}
/** While a trade line is being dragged its price (and label) follow the pointer. */
function withDraggedLine(inst,lines){
  const drag=state.dragLine;if(drag?.inst!==inst)return lines;
  return lines.map(line=>line.drag?.id===drag.drag.id&&line.drag?.role===drag.drag.role?{...line,price:drag.price,label:`${line.drag.name||''} → ${fmt(drag.price,2)}`}:line);
}
// Volume bars and the crosshair V readout (Futures and options only); off unless enabled.
let volumeEnabled=false;
try{volumeEnabled=localStorage.getItem('terminal-chart-volume-v1')==='true'}catch{}
export function chartVolumeEnabled(){return volumeEnabled}
export function setChartVolumeEnabled(value){volumeEnabled=Boolean(value);try{localStorage.setItem('terminal-chart-volume-v1',String(volumeEnabled))}catch{}redrawCandleCharts()}
const hasVolume=kind=>kind==='future'||kind==='option';
export function setChartGridEnabled(value){gridEnabled=Boolean(value);try{localStorage.setItem('terminal-chart-grid-v1',String(gridEnabled))}catch{}redrawCandleCharts()}

const colors=()=>{const light=document.documentElement.dataset.theme==='light';return {bg:light?'#fff':'#101a21',grid:light?'#e8edf1':'#22313a',text:light?'#667988':'#879aa7',up:'#26b99a',down:'#e17178',cross:light?'#7c91a0':'#a6b8c2',crossTag:light?'#405967':'#58798a',last:light?'#ddebf1':'#254456',blue:light?'#287da7':'#77b8e7',amber:light?'#a46812':'#e6b766',guide5:light?'#a3b3bc':'#405967',guideHour:light?'#7c909b':'#617984'}};
const clamp=(n,a,b)=>Math.max(a,Math.min(b,n));
const timeLabel=(t,frame='5m')=>new Date(t*1000).toLocaleString('en-IN',{timeZone:'Asia/Kolkata',day:frame==='1h'||frame==='1D'?'2-digit':undefined,month:frame==='1h'||frame==='1D'?'short':undefined,hour:frame==='1D'?undefined:'2-digit',minute:frame==='1D'?undefined:'2-digit',hour12:false});
const axisLabel=(t,frame)=>frame==='1h'?new Date(t*1000).toLocaleString('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'2-digit',hour:'2-digit',hour12:false}).replace(',',''):timeLabel(t,frame);

/**
 * Round price-axis values inside [lo, hi]: steps of 1, 2 or 5 × 10ⁿ, never finer than the label's
 * decimals (whole points for spot and futures, 0.1 for options, 0.01 for VIX). A label therefore
 * states exactly the price its grid line is drawn at.
 */
export function priceTicks(lo,hi,kind,most=8){
  const digits=kind==='vix'?2:kind==='option'?1:0,finest=10**-digits,range=hi-lo;
  if(!(range>0)||!Number.isFinite(range))return {ticks:[],digits};
  // The finest round step that fits at most `most` labels.
  let step=finest;
  search:for(let power=Math.floor(Math.log10(range))-2;;power++)for(const multiple of [1,2,5]){
    step=multiple*10**power;
    if(step>=finest-1e-12&&Math.floor(hi/step+1e-9)-Math.ceil(lo/step-1e-9)+1<=most)break search;
  }
  const ticks=[];
  for(let n=Math.ceil(lo/step-1e-9);n*step<=hi+1e-9;n++)ticks.push(Number((n*step).toFixed(digits)));
  return {ticks:ticks.filter(value=>value>=lo&&value<=hi),digits};
}
export function normalizeChartView(view,length,rightPadding=0){
  const max=Math.max(0,length-1),limit=max+rightPadding,span=clamp((view?.end??max)-(view?.start??0),0,limit);
  const start=clamp(Math.round(view?.start??0),0,Math.min(max,limit-span));
  return {start,end:start+span};
}
// Empty space allowed to the right of the last candle: up to half the window, so the latest candle can sit
// mid-chart, clear of the trade labels and the OI profile.
const rightPadding=view=>Math.max(5,Math.round((view.end-view.start+1)*.5));
/** A new chart's window: the latest candle a little past the middle (45% of the width is empty to its right). */
export const RIGHT_SPACE=.45;
const DEFAULT_WINDOW={'1m':110,'5m':80,'15m':64,'1h':56};
export function defaultChartView(length,frame){
  const total=DEFAULT_WINDOW[frame]??Math.max(20,length),pad=Math.round(total*RIGHT_SPACE),end=Math.max(0,length-1)+pad;
  return {start:Math.max(0,end-total+1),end};
}
/** A bar's time, or for an index past the last bar (the empty space on the right) the time it would have. */
const timeAt=(points,index,frame)=>points[index]?.time??(points.at(-1).time+(index-(points.length-1))*frameSeconds(frame));
/** The bar index for a time: past the last bar it continues into the empty space at one bar per frame. */
function hoverIndex(points,time,frame){
  const last=points.at(-1).time;
  if(time>last)return {index:points.length-1+Math.round((time-last)/frameSeconds(frame)),distance:0};
  return nearestIndex(points,time);
}
function viewFor(inst){
  let view=viewByChart.get(inst.viewKey);
  if(!view){view=defaultChartView(inst.points.length,inst.frame);viewByChart.set(inst.viewKey,view)}
  Object.assign(view,normalizeChartView(view,inst.points.length,rightPadding(view)));
  return view;
}

function nearestIndex(points,time){
  if(!points.length)return {index:0,distance:Infinity};
  let low=0,high=points.length-1;
  while(low<high){const mid=(low+high)>>1;if(points[mid].time<time)low=mid+1;else high=mid}
  let index=low;
  if(index>0&&Math.abs(points[index-1].time-time)<=Math.abs(points[index].time-time))index--;
  return {index,distance:Math.abs(points[index].time-time)};
}

function priceDomain(inst,view){
  const s=view.start,e=Math.min(view.end,inst.points.length-1),visible=inst.points.slice(s,e+1);
  // The expected move band (expiry days only) rides with the GEX overlay, whichever expiry is shown.
  const levels=inst.gexOverlay?[...gexSnapshot(inst.expiry).levels.filter(l=>l.tone!=='spot'),...expectedMoveLevels(marketStatus()?.chains)]:[];
  // Trade lines within 25% of the last price widen the range so the position and its orders stay in view.
  const trade=tradeLines?tradeLines(inst)||[]:[],last=inst.points.at(-1)?.close,near=trade.filter(l=>!l.mark&&Number.isFinite(l.price)&&last>0&&Math.abs(l.price-last)<=last*.25).map(l=>l.price);
  let ymin=Math.min(...visible.map(p=>p.low),...levels.map(l=>l.value),...near),ymax=Math.max(...visible.map(p=>p.high),...levels.map(l=>l.value),...near);
  for(const series of inst.studies.series)for(let i=s;i<=e;i++){const value=series.values[i];if(Number.isFinite(value)){ymin=Math.min(ymin,value);ymax=Math.max(ymax,value)}}
  const pad=(ymax-ymin)*.11||1;
  const center=(ymin+ymax)/2+(inst.priceOffset||0),half=(ymax-ymin+pad*2)/(2*(inst.priceZoom||1));
  const manual=priceScaleByChart.get(inst.viewKey);
  return {s,e,visible,levels,trade,lo:manual?manual.center-manual.range/2:center-half,hi:manual?manual.center+manual.range/2:center+half};
}

export function barCountdown(time,frame,now=Math.floor(Date.now()/1000)){
  const close=barCloseTime(time,frame),seconds=close-now;
  if(now<time||seconds<=0||seconds>86400)return '';
  const hh=Math.floor(seconds/3600),mm=Math.floor(seconds%3600/60),ss=seconds%60;
  return hh?`${hh}:${String(mm).padStart(2,'0')}:${String(ss).padStart(2,'0')}`:`${String(mm).padStart(2,'0')}:${String(ss).padStart(2,'0')}`;
}

/** Volume histogram in the bottom 18% of the plot, scaled to the largest visible bar. */
export function drawVolume(ctx,plot,visible,s,xOf,step,c){
  let max=0;for(const p of visible){const v=Number(p.volume);if(Number.isFinite(v)&&v>max)max=v}
  if(max<=0)return 0;
  const height=plot.h*.18,base=plot.y+plot.h,bodyW=Math.max(2,Math.min(10,step*.6));let drawn=0;
  ctx.save();ctx.globalAlpha=.38;
  visible.forEach((p,j)=>{const v=Number(p.volume);if(!Number.isFinite(v)||v<=0)return;const h=Math.max(1,v/max*height);
    ctx.fillStyle=p.close>=p.open?c.up:c.down;ctx.fillRect(Math.round(xOf(s+j)-bodyW/2),base-h,bodyW,h);drawn++});
  ctx.restore();return drawn;
}

function drawIndicators(inst, ctx, plot, s, e, xOf, yOf) {
  ctx.save();ctx.beginPath();ctx.rect(plot.x,plot.y,plot.w,plot.h);ctx.clip();
  for(const series of inst.studies.series){
    ctx.strokeStyle=series.color;ctx.lineWidth=series.width||1.25;ctx.setLineDash(series.dash||[]);ctx.beginPath();
    let previous=null;
    for(let i=Math.max(0,s-1);i<=Math.min(inst.points.length-1,e+1);i++){
      const value=series.values[i];
      if(!Number.isFinite(value)){previous=null;continue}
      const breaks=previous===null||series.breakSession&&sessionDay(inst.points[i].time)!==sessionDay(inst.points[previous].time);
      if(breaks)ctx.moveTo(xOf(i),yOf(value));else ctx.lineTo(xOf(i),yOf(value));
      previous=i;
    }
    ctx.stroke();
  }
  ctx.restore();
}
function updateStudyLegend(inst){
  const legend=inst.canvas.closest?.('.chart-panel')?.querySelector?.('.chart-study-legend');
  if(!legend)return;
  let index=inst.points.length-1;
  if(state.hoverTime!==null){const near=nearestIndex(inst.points,state.hoverTime);if(near.distance<=({ '1m':60,'5m':300,'15m':900,'1h':3600,'1D':86400 }[inst.frame]))index=near.index}
  const series=inst.studies.series.filter(series=>!series.key.startsWith('st-')||Number.isFinite(series.values[index])||!inst.studies.series.some(other=>other.key.startsWith('st-')&&Number.isFinite(other.values[index])));
  const html=series.map(series=>`<span style="--study-color:${series.color}" title="${series.label}: ${Number.isFinite(series.values[index])?'value at selected candle':'Waiting for sufficient history or volume'}"><i></i>${series.label} <b>${Number.isFinite(series.values[index])?fmt(series.values[index],2):'—'}</b></span>`).join('')+inst.studies.notes.map(note=>`<span class="study-unavailable" title="${note}">${note}</span>`).join('');
  if(legend.innerHTML!==html)legend.innerHTML=html;
  legend.hidden=!html;
}

const PROFILE_COLORS={ce:['#e17178','#ffa4a9'],pe:['#26b99a','#6fe6c8']};
export const profileAmount=compactAmount;
/**
 * OI/volume bars at the right edge. When the profile carries a comparison baseline,
 * growth since the baseline is a brighter tip and a decline is a dashed outline to the
 * former length; the three largest changes get a small label. Returns rows drawn and
 * records their geometry in profile.drawn for the hover readout.
 */
export function drawSpotProfile(ctx,plot,yOf,profile){
  if(!profile?.available||!Number.isFinite(profile.max)||profile.max<=0)return 0;
  const scale=Number.isFinite(profile.scale)&&profile.scale>=profile.max?profile.scale:profile.max;
  const visible=profile.rows.map(row=>({...row,y:yOf(row.strike)}))
    .filter(row=>row.y>=plot.y&&row.y<=plot.y+plot.h);
  if(!visible.length)return 0;
  const sortedY=visible.map(row=>row.y).sort((a,b)=>a-b);
  const gaps=sortedY.slice(1).map((y,i)=>y-sortedY[i]).filter(gap=>gap>0);
  const rowGap=gaps.length?Math.min(...gaps):20;
  const barH=Math.max(1,Math.min(6,rowGap*.34)),gap=Math.min(2,rowGap*.1);
  const maxWidth=Math.min(120,plot.w*.24),right=plot.x+plot.w,widthOf=value=>maxWidth*value/scale;
  const changes=[];
  ctx.save();ctx.beginPath();ctx.rect(plot.x,plot.y,plot.w,plot.h);ctx.clip();
  for(const row of visible){
    for(const [side,value,base,y] of [['ce',row.ce,row.ceBase,row.y-gap/2-barH],['pe',row.pe,row.peBase,row.y+gap/2]]){
      const [color,bright]=PROFILE_COLORS[side],hasBase=Number.isFinite(base);
      const width=Number.isFinite(value)&&value>0?widthOf(value):0,baseWidth=hasBase?widthOf(base):0;
      ctx.globalAlpha=.72;ctx.fillStyle=color;
      if(hasBase&&width>baseWidth){
        if(baseWidth>0)ctx.fillRect(right-baseWidth,y,baseWidth,barH);
        ctx.globalAlpha=1;ctx.fillStyle=bright;ctx.fillRect(right-width,y,width-baseWidth,barH);
      }else if(width>0)ctx.fillRect(right-width,y,width,barH);
      if(hasBase&&baseWidth>width+.5){
        ctx.globalAlpha=.8;ctx.strokeStyle=color;ctx.lineWidth=1;ctx.setLineDash?.([2,2]);
        ctx.strokeRect?.(right-baseWidth+.5,y+.5,baseWidth-width-1,Math.max(1,barH-1));ctx.setLineDash?.([]);
      }
      // CE labels sit just above the CE bar and PE labels just below the PE bar (text baseline).
      if(hasBase&&Number.isFinite(value)&&value!==base)changes.push({side,change:value-base,x:right-Math.max(width,baseWidth),y:side==='ce'?y-2:y+barH+8});
    }
  }
  // Label only the three largest changes, skipping any whose text would overlap a label already placed.
  const placed=[];
  ctx.globalAlpha=1;ctx.font='600 9px Segoe UI, Arial';ctx.textAlign='right';
  for(const item of changes.sort((a,b)=>Math.abs(b.change)-Math.abs(a.change))){
    if(placed.length>=3)break;
    if(placed.some(y=>Math.abs(y-item.y)<9))continue;
    placed.push(item.y);
    ctx.fillStyle=PROFILE_COLORS[item.side][1];
    ctx.fillText(`${item.change>0?'+':''}${profileAmount(item.change)}`,item.x-3,item.y);
  }
  ctx.textAlign='left';
  ctx.restore();
  profile.drawn={rows:visible,left:right-maxWidth,right,rowGap};
  return visible.length;
}
/** Hover readout for the profile row under the pointer: values, baseline and change. */
function drawProfileReadout(ctx,plot,profile,x,y,c){
  const zone=profile?.drawn;if(!zone||x<zone.left-8||x>zone.right)return false;
  const row=zone.rows.reduce((best,item)=>Math.abs(item.y-y)<Math.abs(best.y-y)?item:best,zone.rows[0]);
  if(!row||Math.abs(row.y-y)>Math.max(8,zone.rowGap/2))return false;
  const metric=profile.metric==='volume'?'Volume':'OI';
  const when=profile.baseAt?new Date(profile.baseAt*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false}):null;
  const line=(side,value,base)=>{
    if(!Number.isFinite(value))return `${side} —`;
    if(!Number.isFinite(base))return `${side} ${profileAmount(value)}`;
    const change=value-base,pct=base>0?` (${change>=0?'+':'−'}${fmt(Math.abs(change)/base*100,1)}%)`:'';
    return `${side} ${profileAmount(value)}   ${change>=0?'+':''}${profileAmount(change)}${pct}`;
  };
  const lines=[`${fmt(row.strike,0)} · ${metric}${when?` · Δ vs ${when}`:''}`,line('CE',row.ce,row.ceBase),line('PE',row.pe,row.peBase)];
  ctx.save();ctx.font='600 10px Segoe UI, Arial';
  const width=Math.max(...lines.map(text=>ctx.measureText(text).width))+14,height=lines.length*14+8;
  const boxX=Math.max(plot.x,zone.left-width-10),boxY=Math.min(Math.max(plot.y,row.y-height/2),plot.y+plot.h-height);
  ctx.globalAlpha=.94;ctx.fillStyle=c.bg;ctx.fillRect(boxX,boxY,width,height);
  ctx.globalAlpha=1;ctx.strokeStyle=c.cross;ctx.lineWidth=1;ctx.strokeRect?.(boxX+.5,boxY+.5,width-1,height-1);
  lines.forEach((text,i)=>{ctx.fillStyle=i===0?c.text:i===1?PROFILE_COLORS.ce[1]:PROFILE_COLORS.pe[1];ctx.fillText(text,boxX+7,boxY+15+i*14)});
  ctx.restore();
  return true;
}

function draw(inst){
  const {canvas,points,kind,frame}=inst;
  if(!canvas.isConnected)return;
  const rect=canvas.getBoundingClientRect();if(rect.width<30||rect.height<30)return;
  const dpr=window.devicePixelRatio||1,pixelWidth=Math.round(rect.width*dpr),pixelHeight=Math.round(rect.height*dpr);
  // Resizing the backing store reallocates it; only do that when the size changed.
  if(canvas.width!==pixelWidth)canvas.width=pixelWidth;
  if(canvas.height!==pixelHeight)canvas.height=pixelHeight;
  const ctx=canvas.getContext('2d');ctx.setTransform(dpr,0,0,dpr,0,0);
  const w=rect.width,h=rect.height,plot={x:8,y:10,w:w-66,h:h-36},c=colors();
  ctx.fillStyle=c.bg;ctx.fillRect(0,0,w,h);
  updateStudyLegend(inst);
  const jump=canvas.closest?.('.chart-panel')?.querySelector?.('.chart-jump-latest');
  if(!points.length)return;
  const view=viewFor(inst),{s,e,visible,levels,trade,lo,hi}=priceDomain(inst,view),n=view.end-view.start+1;
  if(jump)jump.hidden=view.end>=points.length-1;
  const yOf=v=>plot.y+(hi-v)/(hi-lo)*plot.h,xOf=i=>plot.x+(i-s+.5)*plot.w/n,step=plot.w/n;
  const showChartGrid=gridEnabled;
  ctx.strokeStyle=c.grid;ctx.lineWidth=1;ctx.font='11px Segoe UI, Arial';ctx.fillStyle=c.text;
  const axis=priceTicks(lo,hi,kind);
  for(const value of axis.ticks){
    const y=Math.round(yOf(value));
    if(showChartGrid){ctx.beginPath();ctx.moveTo(plot.x,y+.5);ctx.lineTo(plot.x+plot.w,y+.5);ctx.stroke()}
    ctx.fillText(fmt(value,axis.digits),plot.x+plot.w+8,y+4);
  }
  for(let i=s;i<=view.end;i+=Math.max(1,Math.ceil(n/(frame==='1h'?4:6)))){
    const x=xOf(i);
    if(showChartGrid){ctx.beginPath();ctx.moveTo(x+.5,plot.y);ctx.lineTo(x+.5,plot.y+plot.h);ctx.stroke()}
    ctx.fillText(axisLabel(timeAt(points,i,frame),frame),Math.max(5,x-(frame==='1h'?23:14)),h-7);
  }
  const showFiveMinuteGuides=frame==='1m',showHourlyGuides=frame==='1m'||frame==='5m'||frame==='15m';
  if(showFiveMinuteGuides||showHourlyGuides){
    visible.forEach((point,j)=>{
      const minute=istMinute(point.time);if(minute<OPEN_MINUTE||minute>closeMinute(point.time))return;
      const fromOpen=minute-OPEN_MINUTE,isFive=showFiveMinuteGuides&&fromOpen%5===0,isHour=showHourlyGuides&&fromOpen%60===0;
      if(!isFive&&!isHour)return;
      const x=xOf(s+j);ctx.save();ctx.strokeStyle=isHour?c.guideHour:c.guide5;ctx.globalAlpha=isHour ? 0.46 : 0.28;ctx.lineWidth=isHour?1.35:1;
      ctx.beginPath();ctx.moveTo(Math.round(x)+.5,plot.y);ctx.lineTo(Math.round(x)+.5,plot.y+plot.h);ctx.stroke();ctx.restore();
    });
  }
  const profile=kind==='spot'?spotProfileSnapshot(inst.expiry,SPOT):null;
  if(profile)drawSpotProfile(ctx,plot,yOf,profile);
  if(volumeEnabled&&hasVolume(kind))drawVolume(ctx,plot,visible,s,xOf,step,c);
  visible.forEach((p,j)=>{
    const x=xOf(s+j),up=p.close>=p.open,bodyW=Math.max(2,Math.min(10,step*.6));
    ctx.strokeStyle=up?c.up:c.down;ctx.fillStyle=ctx.strokeStyle;ctx.lineWidth=1;
    ctx.beginPath();ctx.moveTo(Math.round(x)+.5,yOf(p.high));ctx.lineTo(Math.round(x)+.5,yOf(p.low));ctx.stroke();
    const top=Math.min(yOf(p.open),yOf(p.close)),bh=Math.max(2,Math.abs(yOf(p.open)-yOf(p.close)));
    ctx.fillRect(Math.round(x-bodyW/2),top,bodyW,bh);
  });
  drawIndicators(inst,ctx,plot,s,e,xOf,yOf);
  levels.forEach(level=>{const y=yOf(level.value);if(y<plot.y||y>plot.y+plot.h)return;const color=level.tone==='call'?c.up:level.tone==='put'?c.down:level.tone==='em'?c.blue||'#77b8e7':c.amber;ctx.save();ctx.setLineDash(level.tone==='em'?[2,4]:[5,4]);ctx.strokeStyle=color;ctx.lineWidth=1.5;ctx.beginPath();ctx.moveTo(plot.x,y+.5);ctx.lineTo(plot.x+plot.w,y+.5);ctx.stroke();ctx.restore();ctx.fillStyle=color;ctx.font='700 9px Segoe UI, Arial';ctx.fillText(level.label,plot.x+5,y-3)});
  const marks=trade.filter(l=>l.mark);if(marks.length)drawTradeMarks(ctx,plot,yOf,xOf,points,s,e,marks,step);
  inst.tradeHits=[];if(trade.length)drawTradeLines(ctx,plot,yOf,withDraggedLine(inst,trade),inst.tradeHits);
  const last=points.at(-1),lastY=yOf(last.close),countdown=marketStatus()?.market==='open'?barCountdown(last.time,frame):'';
  inst.drawnCountdown=countdown;
  if(lastY>=plot.y&&lastY<=plot.y+plot.h){
    ctx.save();ctx.setLineDash([3,3]);ctx.strokeStyle=c.last;ctx.beginPath();ctx.moveTo(plot.x,lastY+.5);ctx.lineTo(plot.x+plot.w,lastY+.5);ctx.stroke();ctx.restore();
    ctx.fillStyle=last.close>=last.open?c.up:c.down;ctx.fillRect(plot.x+plot.w+1,lastY-(countdown?16:9),62,countdown?32:18);
    ctx.fillStyle='#fff';ctx.font='600 11px Segoe UI, Arial';ctx.fillText(fmt(last.close,kind==='vix'?2:kind==='option'?1:0),plot.x+plot.w+5,lastY+(countdown?-2:4));
    if(countdown){ctx.font='600 9px Segoe UI, Arial';ctx.fillText(countdown,plot.x+plot.w+5,lastY+11)}
  }
  if(state.hoverTime!==null){
    const {index,distance}=hoverIndex(points,state.hoverTime,frame);
    const tolerance=frame==='1D'?86400:frame==='1h'?3600:frame==='15m'?900:frame==='5m'?300:60;
    if(index>=s&&index<=view.end&&distance<=tolerance){
      // Past the last candle (the empty space) there is no bar: the crosshair and its time and price tags only.
      const x=xOf(index),p=points[index],time=timeAt(points,index,frame);ctx.save();ctx.setLineDash([4,3]);ctx.strokeStyle=c.cross;
      ctx.beginPath();ctx.moveTo(x+.5,plot.y);ctx.lineTo(x+.5,plot.y+plot.h);ctx.stroke();
      const activeCross=state.active===inst,crossPrice=activeCross?clamp(state.hoverPrice??p?.close??points.at(-1).close,lo,hi):null,crossY=activeCross?yOf(crossPrice):null;
      if(activeCross){ctx.beginPath();ctx.moveTo(plot.x,crossY+.5);ctx.lineTo(plot.x+plot.w,crossY+.5);ctx.stroke()}
      ctx.restore();
      if(activeCross){
        const axisX=plot.x+plot.w+1,axisW=w-axisX,labelY=clamp(crossY,plot.y+9,plot.y+plot.h-9);
        ctx.fillStyle=c.crossTag;ctx.fillRect(axisX,labelY-9,axisW,18);
        ctx.fillStyle='#fff';ctx.font='600 10px Segoe UI, Arial';ctx.textAlign='center';ctx.fillText(fmt(crossPrice,kind==='vix'?2:kind==='option'?1:0),axisX+axisW/2,labelY+3.5);ctx.textAlign='left';
      }
      ctx.fillStyle=c.text;ctx.font='600 11px Segoe UI, Arial';
      if(p)ctx.fillText(`${timeLabel(p.time,frame)}  O ${fmt(p.open)}  H ${fmt(p.high)}  L ${fmt(p.low)}  C ${fmt(p.close)}${volumeEnabled&&hasVolume(kind)&&Number.isFinite(Number(p.volume))?`  V ${fmt(Number(p.volume),0)}`:''}`,14,40);
      const label=timeLabel(time,frame);ctx.font='600 10px Segoe UI, Arial';
      const labelWidth=Math.ceil(ctx.measureText(label).width)+12,labelHeight=18,labelX=clamp(x-labelWidth/2,plot.x,plot.x+plot.w-labelWidth),labelY=plot.y+plot.h+4;
      ctx.fillStyle=c.crossTag;ctx.fillRect(labelX,labelY,labelWidth,labelHeight);
      ctx.fillStyle='#fff';ctx.textAlign='center';ctx.fillText(label,labelX+labelWidth/2,labelY+12.5);ctx.textAlign='left';
    }
  }
  if(profile&&state.active===inst&&Number.isFinite(state.hoverX))drawProfileReadout(ctx,plot,profile,state.hoverX,state.hoverY,c);
}

const drawAll=()=>{pendingDraw.clear();instances.forEach(draw)};
// Pointer moves and live ticks can arrive far faster than the display refreshes.
// Coalesce redraws to one per animation frame (synchronous where rAF is unavailable).
const pendingDraw=new Set();let frameRequested=false;
function scheduleDraw(targets=instances){
  if(typeof requestAnimationFrame!=='function'){targets.forEach(draw);return}
  targets.forEach(inst=>pendingDraw.add(inst));
  if(frameRequested)return;
  frameRequested=true;
  requestAnimationFrame(()=>{frameRequested=false;const due=[...pendingDraw];pendingDraw.clear();due.forEach(inst=>instances.includes(inst)&&draw(inst))});
}
const tradeHitAt=(inst,x,y)=>tradeLineClose?(inst.tradeHits||[]).find(h=>h.close&&x>=h.x-2&&x<=h.x+h.w+2&&y>=h.y-2&&y<=h.y+h.h+2):null;
const dragHitAt=(inst,x,y)=>tradeLineDrag?(inst.tradeHits||[]).find(h=>h.drag&&x>=h.x&&x<=h.x+h.w&&y>=h.y&&y<=h.y+h.h):null;
export function synchronizedChartView(source,sourceView,sourceFrame,target,targetView,targetFrame){
  if(!source.length||!target.length)return null;
  const first=source[clamp(sourceView.start,0,source.length-1)].time;
  const sourceMargin=Math.max(0,sourceView.end-(source.length-1));
  const last=sourceMargin
    ?source.at(-1).time+sourceMargin*frameSeconds(sourceFrame)
    :source[clamp(sourceView.end,0,source.length-1)].time;
  if(last<target[0].time)return null;
  const start=nearestIndex(target,first).index;
  const targetStep=frameSeconds(targetFrame);
  const margin=Math.min(rightPadding(sourceView),Math.max(0,
    Math.ceil(sourceMargin*frameSeconds(sourceFrame)/targetStep),
    Math.ceil((last-target.at(-1).time)/targetStep)));
  const end=margin?target.length-1+margin:nearestIndex(target,last).index;
  return normalizeChartView({start,end:Math.max(start,end)},target.length,
    Math.max(rightPadding(targetView),margin));
}
/** Scrolling or zooming one chart moves the others on the same timeframe only (5m with 5m, 1m with 1m),
 * so a 1m option chart never squeezes the 5m Futures and Spot charts. */
function syncVisibleTime(inst,view){
  if(!inst.points.length)return;
  for(const other of instances){
    if(other===inst||!other.points.length||other.frame!==inst.frame)continue;
    const target=viewFor(other),next=synchronizedChartView(
      inst.points,view,inst.frame,other.points,target,other.frame);
    if(next)Object.assign(target,next);
  }
}

export function rebaseChartView(view,previous,next,frame){
  if(!view||!next.length)return view;
  const span=view.end-view.start;
  if(!previous.length){
    Object.assign(view,defaultChartView(next.length,frame));
  }else if(view.end>=previous.length-1){
    // Keep any user-chosen space to the right of the last candle as live bars arrive.
    const margin=view.end-(previous.length-1);
    view.end=next.length-1+margin;
    view.start=Math.max(0,view.end-span);
  }else{
    const first=previous[clamp(view.start,0,previous.length-1)]?.time;
    const last=previous[clamp(view.end,0,previous.length-1)]?.time;
    if(first!==undefined&&last!==undefined){
      view.start=nearestIndex(next,first).index;
      view.end=Math.max(view.start,nearestIndex(next,last).index);
    }
  }
  return Object.assign(view,normalizeChartView(view,next.length,rightPadding(view)));
}

export function setupCandleCharts(){
  destroyCandleCharts();
  instances=[...document.querySelectorAll('.candle-canvas')].map(canvas=>{
    const {kind,expiry,side,strike,timeframe}=canvas.dataset,frame=timeframe||'5m';
    let points=candles(kind,expiry,side||'CE',Number(strike)||undefined,frame);
    const viewKey=`${kind}|${kind==='option'?`${expiry}|${side}|${strike}`:''}|${frame}`;
    const inst={canvas,kind,frame,points,expiry,viewKey,gexOverlay:canvas.dataset.gexOverlay==='true',observer:null,cleanup:null};
    const chartId=canvas.dataset.chartId||(kind==='option'?side?.toLowerCase():kind);
    inst.indicatorConfig=chartIndicatorSettings(chartId);
    const context=()=>({frame,minutes:inst.indicatorConfig.vwap.enabled?candles(kind,expiry,side||'CE',Number(strike)||undefined,'1m'):[]});
    const studyKey=`${chartId}|${viewKey}|${JSON.stringify(inst.indicatorConfig)}`;
    const cached=studyCache.get(studyKey);
    if(cached&&cached.points===points)inst.runner=cached.runner;
    else if(cached&&points.meta){inst.runner=cached.runner;inst.runner.update(points,candleChangeIndex(cached.points,points),context())}
    else inst.runner=createIndicatorRunner(points,inst.indicatorConfig,context());
    studyCache.set(studyKey,{runner:inst.runner,points});
    if(studyCache.size>40)studyCache.delete(studyCache.keys().next().value);
    inst.studies=inst.runner.studies;
    inst.updatePoints=next=>{
      if(next===points)return false;
      const view=viewByChart.get(viewKey);
      if(view)rebaseChartView(view,points,next,frame);
      inst.runner.update(next,candleChangeIndex(points,next),context());
      points=next;inst.points=next;inst.studies=inst.runner.studies;
      studyCache.set(studyKey,{runner:inst.runner,points});
      return true;
    };
    const observer=new ResizeObserver(()=>draw(inst));observer.observe(canvas);inst.observer=observer;
    const onMove=e=>{
      const rect=canvas.getBoundingClientRect(),view=viewFor(inst),plotW=rect.width-66,plotH=rect.height-36,x=e.clientX-rect.left,y=e.clientY-rect.top;
      if(state.pan?.inst===inst){
        if(state.pan.mode==='pan'){const delta=Math.round((state.pan.x-e.clientX)/plotW*(state.pan.end-state.pan.start+1)),span=state.pan.end-state.pan.start;view.start=clamp(state.pan.start+delta,0,Math.max(0,points.length-1+rightPadding(view)-span));view.end=view.start+span;if(state.pan.wasManual||Math.abs(e.clientY-state.pan.y)>2)priceScaleByChart.set(viewKey,{center:state.pan.manual.center+(e.clientY-state.pan.y)*state.pan.manual.range/plotH,range:state.pan.manual.range});if(delta)syncVisibleTime(inst,view)}
        else if(state.pan.mode==='price')priceScaleByChart.set(viewKey,{center:state.pan.center,range:state.pan.range/clamp(Math.exp((state.pan.y-e.clientY)*.008),.25,8)});
        else if(state.pan.mode==='time'){const span0=state.pan.end-state.pan.start,max=Math.max(0,points.length-1),limit=max+rightPadding(view),span=clamp(Math.round(span0*Math.exp((e.clientX-state.pan.x)*.006)),Math.min(6,max),limit);view.start=clamp(Math.round(state.pan.center-span/2),0,Math.min(max,limit-span));view.end=view.start+span;syncVisibleTime(inst,view)}
      }
      if(state.dragLine?.inst===inst){
        const domain=priceDomain(inst,view),tick=state.dragLine.drag.tick||.05,raw=domain.hi-(clamp(y,10,10+plotH)-10)/plotH*(domain.hi-domain.lo);
        state.dragLine.price=Math.max(tick,Math.round(raw/tick)*tick);canvas.style.cursor='ns-resize';scheduleDraw([inst]);return}
      if(!state.pan&&tradeHitAt(inst,x,y)){canvas.style.cursor='pointer';return}
      if(!state.pan&&dragHitAt(inst,x,y)){canvas.style.cursor='ns-resize';return}
      if(x>=rect.width-66){canvas.style.cursor='ns-resize';state.hoverTime=null;state.hoverPrice=null;state.active=null;scheduleDraw();return}
      if(y>=10+plotH){canvas.style.cursor='ew-resize';state.hoverTime=null;state.hoverPrice=null;state.active=null;scheduleDraw();return}
      canvas.style.cursor=state.pan?'grabbing':'crosshair';
      const index=clamp(Math.floor((x-8)/plotW*(view.end-view.start+1))+view.start,view.start,view.end);
      const domain=priceDomain(inst,view),crossY=clamp(y,10,10+plotH);
      state.hoverX=x;state.hoverY=y;
      if(!points.length)return;state.hoverTime=timeAt(points,index,frame);state.hoverPrice=domain.hi-(crossY-10)/plotH*(domain.hi-domain.lo);state.active=inst;scheduleDraw();
    };
    const onLeave=()=>{if(state.pan?.inst!==inst){state.hoverTime=null;state.hoverPrice=null;state.active=null;scheduleDraw()}};
    const onDown=e=>{const rect=canvas.getBoundingClientRect(),view=viewFor(inst),x=e.clientX-rect.left,y=e.clientY-rect.top,hit=tradeHitAt(inst,x,y);
      if(hit){e.preventDefault?.();e.stopPropagation?.();tradeLineClose?.(hit.close);return}
      const grab=dragHitAt(inst,x,y);
      if(grab){e.preventDefault?.();state.dragLine={inst,drag:grab.drag,price:grab.price,origin:grab.price};canvas.setPointerCapture?.(e.pointerId);canvas.style.cursor='ns-resize';return}
      const plotH=rect.height-36,domain=priceDomain(inst,view),manual=priceScaleByChart.get(viewKey);let mode='pan';if(x>=rect.width-66)mode='price';else if(y>=10+plotH)mode='time';state.pan=mode==='price'?{inst,mode,x:e.clientX,y:e.clientY,center:(domain.lo+domain.hi)/2,range:domain.hi-domain.lo}:mode==='time'?{inst,mode,x:e.clientX,center:(view.start+view.end)/2,start:view.start,end:view.end}:{inst,mode,x:e.clientX,y:e.clientY,start:view.start,end:view.end,manual:manual?{...manual}:{center:(domain.lo+domain.hi)/2,range:domain.hi-domain.lo},wasManual:!!manual};canvas.setPointerCapture(e.pointerId);canvas.style.cursor=mode==='price'?'ns-resize':mode==='time'?'ew-resize':'grabbing'};
    const onUp=()=>{
      const drag=state.dragLine;state.pan=null;canvas.style.cursor='crosshair';
      if(drag?.inst===inst){state.dragLine=null;scheduleDraw([inst]);if(Math.abs(drag.price-drag.origin)>=(drag.drag.tick||.05)/2)tradeLineDrag?.(drag.drag,Number(drag.price.toFixed(2)))}
    };
    const onWheel=e=>{
      e.preventDefault();const view=viewFor(inst),span=view.end-view.start,max=Math.max(0,points.length-1),limit=max+rightPadding(view),min=Math.min(max,frame==='1m'?24:frame==='5m'?14:6);
      const next=clamp(span+(e.deltaY>0?6:-6),min,limit),ratio=clamp((e.clientX-canvas.getBoundingClientRect().left-8)/(canvas.clientWidth-66),0,1),center=view.start+span*ratio;
      view.start=clamp(Math.round(center-next*ratio),0,Math.min(max,limit-next));view.end=view.start+next;syncVisibleTime(inst,view);scheduleDraw();
    };
    canvas.addEventListener('pointermove',onMove);canvas.addEventListener('pointerleave',onLeave);canvas.addEventListener('pointerdown',onDown);canvas.addEventListener('pointerup',onUp);canvas.addEventListener('wheel',onWheel,{passive:false});
    inst.cleanup=()=>{observer.disconnect();canvas.removeEventListener('pointermove',onMove);canvas.removeEventListener('pointerleave',onLeave);canvas.removeEventListener('pointerdown',onDown);canvas.removeEventListener('pointerup',onUp);canvas.removeEventListener('wheel',onWheel)};
    return inst;
  });
  drawAll();
}
export function redrawCandleCharts(){scheduleDraw()}
/** Pull the latest candles; only charts whose candles changed recompute and redraw. */
export function refreshCandleCharts(){
  const changed=instances.filter(inst=>{const d=inst.canvas.dataset;return inst.updatePoints(candles(inst.kind,inst.expiry,d.side||'CE',Number(d.strike)||undefined,inst.frame))});
  if(changed.length)scheduleDraw(changed);
  return changed.length;
}
export function jumpToLatestChart(id){const inst=instances.find(item=>item.canvas.dataset.chartId===id);if(!inst||!inst.points.length)return;const view=viewFor(inst),span=view.end-view.start;view.end=inst.points.length-1+Math.round((span+1)*RIGHT_SPACE);view.start=Math.max(0,view.end-span);scheduleDraw()}
export function resetChartViews(){viewByChart.clear();priceScaleByChart.clear();drawAll()}
export function destroyCandleCharts(){instances.forEach(i=>i.cleanup?.());instances=[];state.pan=null;state.active=null;state.hoverTime=null;state.hoverPrice=null}
// Redraw only charts whose bar-close countdown label changed, including when a bar closes
// or the market closes (so a stale "00:01" never stays on screen).
const countdownTimer=setInterval(()=>{
  if(!instances.length||document.visibilityState==='hidden')return;
  const open=marketStatus()?.market==='open';
  const due=instances.filter(inst=>inst.points.length&&(open?barCountdown(inst.points.at(-1).time,inst.frame):'')!==(inst.drawnCountdown??''));
  if(due.length)scheduleDraw(due);
},1000);
countdownTimer.unref?.();

function linePoints(values,w,h,pad=16){const min=Math.min(...values),max=Math.max(...values),range=max-min||1;return values.map((v,i)=>`${pad+i*(w-2*pad)/Math.max(1,values.length-1)},${pad+(max-v)/range*(h-2*pad)}`).join(' ')}
export function sparkline(values,color='#56b8d2',w=220,h=58){return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Trend chart"><path d="M 0 ${h-1} H ${w}" stroke="var(--line)" stroke-width="1"/><polyline points="${linePoints(values,w,h,4)}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>`}
export function multiLine(series,w=600,h=225){const pad=28;const all=series.flatMap(s=>s.values),min=Math.min(...all),max=Math.max(...all),range=max-min||1;const grid=[0,.25,.5,.75,1].map(k=>`<line x1="${pad}" x2="${w-pad}" y1="${pad+k*(h-2*pad)}" y2="${pad+k*(h-2*pad)}" stroke="var(--line)"/>`).join('');const lines=series.map(s=>{const pts=s.values.map((v,i)=>`${pad+i*(w-2*pad)/Math.max(1,s.values.length-1)},${pad+(max-v)/range*(h-2*pad)}`).join(' ');return `<polyline points="${pts}" fill="none" stroke="${s.color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>`}).join('');return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="${series.map(s=>s.name).join(', ')} comparison chart">${grid}${lines}</svg>`}
/** Lines of {time,value} points on one shared x axis (time, or any number such as a strike), so series of different lengths stay aligned. */
export function multiLineByTime(series,w=600,h=225){
  const pad=28,all=series.flatMap(s=>s.points);
  if(!all.length)return '';
  const min=Math.min(...all.map(p=>p.value)),max=Math.max(...all.map(p=>p.value)),range=max-min||1;
  const t0=Math.min(...all.map(p=>p.time)),t1=Math.max(...all.map(p=>p.time)),span=t1-t0||1;
  const grid=[0,.25,.5,.75,1].map(k=>`<line x1="${pad}" x2="${w-pad}" y1="${pad+k*(h-2*pad)}" y2="${pad+k*(h-2*pad)}" stroke="var(--line)"/>`).join('');
  const lines=series.filter(s=>s.points.length).map(s=>`<polyline points="${s.points.map(p=>`${(pad+(p.time-t0)/span*(w-2*pad)).toFixed(2)},${(pad+(max-p.value)/range*(h-2*pad)).toFixed(2)}`).join(' ')}" fill="none" stroke="${s.color}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>`).join('');
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="${series.map(s=>s.name).join(', ')} comparison chart">${grid}${lines}</svg>`;
}
/** Time labels under a multiLineByTime chart (same width and padding): the first bar, then each IST hour. */
export function timeAxis(series,w=600,pad=28){
  const times=series.flatMap(s=>(s.points||[]).map(p=>p.time));
  if(!times.length)return '';
  const t0=Math.min(...times),t1=Math.max(...times),span=t1-t0||1;
  const clock=t=>new Date(t*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false});
  const left=t=>+((pad+(t-t0)/span*(w-2*pad))/w*100).toFixed(2);
  const ticks=[t0];
  // IST is UTC+5:30, so an IST hour starts where (time + 19800) is a multiple of 3600. Skip one within 20 minutes of the first bar.
  for(let t=t0-(t0+19800)%3600+3600;t<=t1;t+=3600)if(t-t0>=1200)ticks.push(t);
  return `<div class="time-axis">${ticks.map(t=>`<span style="left:${left(t)}%">${clock(t)}</span>`).join('')}</div>`;
}
export function bars(values,w=680,h=240,markers=[],compact=false){
  const pad=compact?6:32,max=Math.max(...values.map(v=>Math.abs(v.value)),1),step=(w-2*pad)/values.length;
  const barsMarkup=values.map((v,i)=>{const x=pad+i*step+step*.17,bh=Math.abs(v.value)/max*(h*(compact?.4:.37)),y=v.value>=0?h/2-bh:h/2;return `<rect x="${x}" y="${y}" width="${step*.66}" height="${bh}" rx="${compact?1:2}" fill="${v.value>=0?'#34bfa4':'#da747b'}"><title>${v.label}: ${v.value}</title></rect>`}).join('');
  // Label as many strikes as fit (about 46 px each), preferring round strikes.
  const strideOf=()=>{const fit=Math.max(1,Math.floor((w-2*pad)/46)),need=Math.ceil(values.length/fit);return [1,2,4,5,10,20,40,50,100].find(n=>n>=need)||need};
  const stride=compact?1:strideOf(),gap=values.length>1?Math.abs(values[1].strike-values[0].strike)||50:50;
  const labelled=(v,i)=>Number.isFinite(v.strike)?Math.round(v.strike/gap)%stride===0:i%stride===0;
  const labels=compact?'':values.map((v,i)=>labelled(v,i)?`<text x="${pad+(i+.5)*step}" y="${h-6}" fill="var(--muted)" font-size="10" text-anchor="middle">${v.label}</text>`:'').join('');
  const minStrike=values[0]?.strike,maxStrike=values.at(-1)?.strike;
  const markerColors={call:'#39bea3',spot:'#77b8e7',flip:'#e6b766',put:'#e07883'};
  const markerPosition=value=>{
    if(values.length===1)return 0;
    for(let i=0;i<values.length-1;i++){
      if(value<=values[i+1].strike){const gap=values[i+1].strike-values[i].strike||1;return i+clamp((value-values[i].strike)/gap,0,1)}
    }
    return values.length-1;
  };
  const markerLines=markers.filter(m=>m.value>=minStrike&&m.value<=maxStrike).map(m=>{const x=pad+step*(.5+markerPosition(m.value)),color=markerColors[m.tone];return `<line x1="${x}" x2="${x}" y1="${compact?4:10}" y2="${compact?h-4:h-25}" stroke="${color}" stroke-width="${compact?2.5:2}" stroke-dasharray="5 4" opacity=".95"><title>${m.label}: ${fmt(m.value,m.tone==='spot'?2:0)}</title></line>${compact?`<circle cx="${x}" cy="4" r="3" fill="${color}"/>`:''}`}).join('');
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Gamma by strike bar chart with GEX level markers"><line x1="${pad}" x2="${w-pad}" y1="${h/2}" y2="${h/2}" stroke="var(--line-strong)"/>${barsMarkup}${markerLines}${labels}</svg>`;
}
