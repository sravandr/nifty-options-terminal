const component=(key,label,weight,score,value,detail)=>({key,label,weight,score,value,detail});
const band=score=>score<1.75?'Very poor fit':score<2.50?'Poor fit':score<3.50?'Mixed':score<4.25?'Favorable fit':'Strong fit';
const finitePositive=value=>Number.isFinite(Number(value))&&Number(value)>0;
const sessionDay=time=>new Date((time+19800)*1000).toISOString().slice(0,10);

function premiumResponse(spotBars,optionBars,side,spread,asOf){
  if(!Array.isArray(spotBars)||!Array.isArray(optionBars))return null;
  const spot=new Map(spotBars.map(bar=>[bar.time,bar]));
  const option=new Map(optionBars.map(bar=>[bar.time,bar]));
  const common=[...option.keys()].filter(time=>spot.has(time)&&Number.isFinite(time)&&
    (!Number.isFinite(asOf)||time+60<=asOf)).sort((a,b)=>a-b);
  const end=common.at(-1),start=end-900,recent=end-300;
  if(!Number.isFinite(end)||!spot.has(start)||!option.has(start)||!spot.has(recent)||!option.has(recent)||
     sessionDay(start)!==sessionDay(end)||Number.isFinite(asOf)&&asOf-end>180)return null;
  // Sparse history cannot mimic a 15-minute move.
  for(let time=start;time<=end;time+=60)if(!spot.has(time)||!option.has(time))return null;
  const spotMove=Number(spot.get(end).close)-Number(spot.get(start).close);
  const optionMove=Number(option.get(end).close)-Number(option.get(start).close);
  const fiveMinuteMove=Number(option.get(end).close)-Number(option.get(recent).close);
  if(![spotMove,optionMove,fiveMinuteMove].every(Number.isFinite)||!finitePositive(option.get(start).close))return null;
  const aligned=(side==='CE'?spotMove:-spotMove)>0;
  const score=!aligned?(optionMove>0?2:1):optionMove>=2*spread&&fiveMinuteMove>0?5:
    optionMove>=spread?4:optionMove>0?3:2;
  return {score,value:optionMove,detail:`15m NIFTY ${spotMove>=0?'+':''}${spotMove.toFixed(2)} · option ${optionMove>=0?'+':''}${optionMove.toFixed(2)} · 5m option ${fiveMinuteMove>=0?'+':''}${fiveMinuteMove.toFixed(2)} · spread ${spread.toFixed(2)} · as of ${new Date(end*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit'})} IST`};
}

export function contractAttractiveness(quote,{spotBars,optionBars,asOf}={}){
  const bid=Number(quote?.bid),ask=Number(quote?.ask);
  const mid=finitePositive(bid)&&finitePositive(ask)&&ask>=bid?(bid+ask)/2:null;
  const spread=mid?ask-bid:null;
  const response=spread===null?null:premiumResponse(spotBars,optionBars,quote?.side,spread,asOf);

  const theta=Number(quote?.theta);
  const burden=mid&&Number.isFinite(theta)&&theta<0?Math.abs(theta)/mid*100:null;
  const t=burden===null?null:burden<=.75?5:burden<=1.5?4:burden<=2.5?3:burden<=4?2:1;

  const delta=Number(quote?.delta),side=quote?.side;
  const absoluteDelta=Number.isFinite(delta)&&((side==='CE'&&delta>0)||(side==='PE'&&delta<0))?Math.abs(delta):null;
  const d=absoluteDelta===null?null:absoluteDelta>=.50?5:absoluteDelta>=.40?4:absoluteDelta>=.30?3:absoluteDelta>=.20?2:1;

  const spreadPercent=mid?spread/mid*100:null;
  const l=spreadPercent===null?null:spreadPercent<=1?5:spreadPercent<=2.5?4:spreadPercent<=5?3:spreadPercent<=10?2:1;
  const components=[
    component('premium','15m premium confirmation',.50,response?.score??null,response?.value??null,response?.detail??'Needs 16 matching, recent, completed 1m NIFTY and option candles'),
    component('theta','Daily theta burden',.10,t,burden,burden===null?'Needs negative chain theta and bid/ask':`Daily theta burden ${burden.toFixed(2)}% of mid; structural cost, not a 15m forecast`),
    component('delta','Delta responsiveness',.15,d,absoluteDelta,absoluteDelta===null?'Needs a valid signed chain delta':`|Delta| ${absoluteDelta.toFixed(2)}; chain snapshot`),
    component('liquidity','Execution spread',.25,l,spreadPercent,spreadPercent===null?'Needs valid bid/ask':`Bid–ask spread ${spreadPercent.toFixed(2)}% of mid`),
  ];
  const missing=components.filter(item=>item.score===null).map(item=>item.key);
  const score=missing.length?null:Math.round(components.reduce((sum,item)=>sum+item.weight*item.score,0)*100)/100;
  return {available:score!==null,score,label:score===null?'Awaiting data':band(score),
          components,missing,method:'Intraday fit = 0.50P + 0.10T + 0.15D + 0.25L. P compares the last 15 completed 1m spot/option candles with execution spread; T and D use the chain snapshot. Heuristic, not backtested or a trade signal.'};
}
