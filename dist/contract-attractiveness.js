const component=(key,label,weight,score,value,detail)=>({key,label,weight,score,value,detail});
const band=score=>score<1.75?'Very poor':score<2.50?'Poor':score<3.50?'Fair':score<4.25?'Good':'Excellent';
const finitePositive=value=>Number.isFinite(Number(value))&&Number(value)>0;
const sessionDay=time=>new Date((time+19800)*1000).toISOString().slice(0,10);
const TRADING_MINUTES=375,HORIZON=15;
// Premium response needs 16 one-minute closes; a short tail keeps per-tick work constant
// instead of scanning the full multi-week 1m history.
const TAIL=40;

export function premiumResponse(spotBars,optionBars,side,spread,asOf){
  if(!Array.isArray(spotBars)||!Array.isArray(optionBars)||!(spread>=0))return null;
  const spot=new Map(spotBars.slice(-TAIL).map(bar=>[bar.time,bar]));
  const option=new Map(optionBars.slice(-TAIL).map(bar=>[bar.time,bar]));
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
  return {score,value:optionMove,end,detail:`15m NIFTY ${spotMove>=0?'+':''}${spotMove.toFixed(2)} · option ${optionMove>=0?'+':''}${optionMove.toFixed(2)} · 5m option ${fiveMinuteMove>=0?'+':''}${fiveMinuteMove.toFixed(2)} · spread ${spread.toFixed(2)} · as of ${new Date(end*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit'})} IST`};
}

/** NIFTY points the option must gain through delta just to pay 15 minutes of theta, vs the 15-minute 1σ move. */
export function thetaHurdle(quote,spot){
  const theta=Number(quote?.theta),delta=Math.abs(Number(quote?.delta)),iv=Number(quote?.iv);
  if(!Number.isFinite(theta)||theta>=0||!(delta>0)||!finitePositive(iv)||!finitePositive(spot))return null;
  const points=Math.abs(theta)*HORIZON/TRADING_MINUTES/delta;
  const sigma=spot*iv/100*Math.sqrt(HORIZON/(252*TRADING_MINUTES));
  return {points,sigma,ratio:points/sigma*100};
}

/**
 * Contract quality (cost and responsiveness) plus a separate 15-minute premium response.
 * Quality = 0.45L + 0.35D + 0.20T. Premium response is a short-horizon direction reading,
 * so it is reported beside the quality score instead of inside it.
 */
export function contractAttractiveness(quote,{spotBars,optionBars,asOf,spot}={}){
  const bid=Number(quote?.bid),ask=Number(quote?.ask);
  const mid=finitePositive(bid)&&finitePositive(ask)&&ask>=bid?(bid+ask)/2:null;
  const spread=mid?ask-bid:null;
  const response=spread===null?null:premiumResponse(spotBars,optionBars,quote?.side,spread,asOf);

  const hurdle=thetaHurdle(quote,Number(spot));
  const t=hurdle===null?null:hurdle.ratio<=5?5:hurdle.ratio<=10?4:hurdle.ratio<=20?3:hurdle.ratio<=35?2:1;

  const delta=Number(quote?.delta),side=quote?.side;
  const absoluteDelta=Number.isFinite(delta)&&((side==='CE'&&delta>0)||(side==='PE'&&delta<0))?Math.abs(delta):null;
  const d=absoluteDelta===null?null:absoluteDelta>=.50?5:absoluteDelta>=.40?4:absoluteDelta>=.30?3:absoluteDelta>=.20?2:1;

  const spreadPercent=mid?spread/mid*100:null;
  const l=spreadPercent===null?null:spreadPercent<=1?5:spreadPercent<=2.5?4:spreadPercent<=5?3:spreadPercent<=10?2:1;
  const components=[
    component('liquidity','Execution spread',.45,l,spreadPercent,spreadPercent===null?'Needs valid bid/ask':`Bid–ask spread ${spreadPercent.toFixed(2)}% of mid`),
    component('delta','Delta responsiveness',.35,d,absoluteDelta,absoluteDelta===null?'Needs a valid signed chain delta':`|Delta| ${absoluteDelta.toFixed(2)}; chain snapshot`),
    component('theta','15m theta hurdle',.20,t,hurdle?.ratio??null,hurdle===null?'Needs negative chain theta, delta, IV and spot':
      `15 min of theta needs ${hurdle.points.toFixed(2)} NIFTY pts through delta = ${hurdle.ratio.toFixed(1)}% of the 15m 1σ move (${hurdle.sigma.toFixed(1)} pts)`),
  ];
  const missing=components.filter(item=>item.score===null).map(item=>item.key);
  const score=missing.length?null:Math.round(components.reduce((sum,item)=>sum+item.weight*item.score,0)*100)/100;
  return {available:score!==null,score,label:score===null?'Awaiting data':band(score),components,missing,
          response:response?{score:response.score,value:response.value,detail:response.detail}:
            {score:null,value:null,detail:'Needs 16 matching, recent, completed 1m NIFTY and option candles'},
          method:'Contract quality = 0.45L + 0.35D + 0.20T: L execution spread, D |delta|, T 15-minute theta hurdle versus the 15-minute 1σ move. Premium response (last 15 completed 1m candles) is shown separately. Heuristic, not backtested or a trade signal.'};
}
