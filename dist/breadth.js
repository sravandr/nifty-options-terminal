export function renderBreadthWidget(breadth, market, now=Date.now()){
  const at=Number(breadth?.observedAt)||0;
  if(!at||!Number.isFinite(breadth?.coverage)||breadth.coverage<1)return '<div class="breadth-widget breadth-unavailable" aria-label="NIFTY 50 breadth unavailable"><span>NIFTY 50 breadth</span><b>—</b></div>';
  const a=Math.max(0,Math.min(50,Number(breadth.advances)||0)),d=Math.max(0,Math.min(50,Number(breadth.declines)||0)),u=Math.max(0,Math.min(50,Number(breadth.unchanged)||0));
  const coverage=a+d+u,partial=coverage<50,closed=market==='closed';
  const today=dateInIst(now),snapshotDay=dateInIst(at*1000);
  // Refreshed every 15 minutes: two missed refreshes (30 min) is stale.
  const stale=!closed&&(now/1000-at>1800||snapshotDay!==today);
  const when=new Date(at*1000).toLocaleString('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit',hour12:false});
  const status=[closed?'Last session':stale?'Stale':'',partial?`${coverage}/50`:''].filter(Boolean).join(' · '),label=`NIFTY 50 breadth: ${a} advances, ${d} declines, ${u} unchanged; ${coverage} of 50 stocks; ${when} IST${status?`; ${status}`:''}`;
  const shortWhen=snapshotDay===today?new Date(at*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false}):when;
  const caption=closed?`Last ${shortWhen}${partial?` · ${coverage}/50`:''}`:status?`${shortWhen} · ${status}`:`${shortWhen} IST`;
  return `<div class="breadth-widget ${stale?'breadth-stale':''}" role="img" aria-label="${label}" title="${label}"><span class="breadth-name">NIFTY 50</span><span class="breadth-bar" aria-hidden="true"><i class="breadth-up" style="width:${a*2}%"></i><i class="breadth-down" style="width:${d*2}%"></i><i class="breadth-flat" style="width:${u*2}%"></i></span><span class="breadth-counts"><b class="positive">${a}↑</b><b class="negative">${d}↓</b>${u?`<b>${u}=</b>`:''}</span><small>${caption}</small></div>`;
}

function dateInIst(timestamp){
  return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(timestamp);
}
