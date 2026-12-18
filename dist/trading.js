// Trading UI: the order ticket drawer, the Trades page and the top bar strip.
// Pure functions of the collector's trading snapshot (/api/state → trading) and live quotes.
// In Normal mode (trading.mode === 'none') nothing here is drawn anywhere except the Trades page,
// which only offers the switch to Paper mode.

const esc=value=>String(value??'').replace(/[&<>"']/g,char=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const finite=Number.isFinite;
const num=(value,digits=2)=>finite(value)?value.toLocaleString('en-IN',{minimumFractionDigits:digits,maximumFractionDigits:digits}):'—';
const rupees=(value,digits=0)=>finite(value)?`${value<0?'−':''}₹${Math.abs(value).toLocaleString('en-IN',{minimumFractionDigits:digits,maximumFractionDigits:digits})}`:'—';
const signed=(value,digits=0)=>finite(value)?`${value>0?'+':value<0?'−':''}₹${Math.abs(value).toLocaleString('en-IN',{minimumFractionDigits:digits,maximumFractionDigits:digits})}`:'—';
const tone=value=>!finite(value)||value===0?'':value>0?'positive':'negative';
const clock=seconds=>finite(seconds)?new Date(seconds*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}):'—';
const SIDE={1:'BUY','-1':'SELL'};
const POWER='<svg class="power-icon" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 3v8"/><path d="M6.3 7.2a8 8 0 1 0 11.4 0"/></svg>';
const STATUS_TONE={filled:'filled',pending:'pending',partial:'pending','trigger pending':'pending',rejected:'rejected',cancelled:'cancelled',transit:'pending'};
export const SHORT_MARGIN_RATE=.12;      // approximate, as the collector's paper funds check
export const TRADE_TABS=[['positions','Positions'],['orders','Orders'],['tradebook','Tradebook'],['pnl','PnL history'],['risk','Risk']];

export const tradingOf=feed=>feed?.trading||{mode:'none'};
export const tradingOn=feed=>['paper','live'].includes(tradingOf(feed).mode);
const modeLabel=mode=>mode==='live'?'LIVE':mode==='paper'?'PAPER':'NORMAL';
const ltpOf=(quotes,symbol)=>{const value=Number(quotes?.[symbol]?.ltp);return value>0?value:null};

/** Positions with live P&L from the latest quotes: unrealised = (LTP − average) × net quantity;
 * gross = realised today + unrealised; net = gross − today's charges on that contract. */
export function livePositions(trading,quotes={}){
  return (trading?.positions||[]).map(p=>{
    const ltp=ltpOf(quotes,p.symbol),unrealized=p.netQty&&ltp!==null?(ltp-p.avgPrice)*p.netQty:0,gross=(p.realizedToday||0)+unrealized;
    return {...p,ltp,unrealized,gross,pnl:gross-(p.chargesToday||0)};
  });
}
/** Today's net P&L (after charges). */
export function dayPnl(trading,quotes={}){return livePositions(trading,quotes).reduce((sum,p)=>sum+p.pnl,0)}
export function dayGross(trading,quotes={}){return livePositions(trading,quotes).reduce((sum,p)=>sum+p.gross,0)}
export function dayCharges(trading){return (trading?.positions||[]).reduce((sum,p)=>sum+(p.chargesToday||0),0)}
/** `(+₹1,560 − ₹80.76)`: gross less charges, shown in brackets after a net P&L. */
export function pnlParts(gross,charges,digits=0){
  const money=v=>`₹${Math.abs(v).toLocaleString('en-IN',{minimumFractionDigits:digits,maximumFractionDigits:digits})}`;
  return `(${gross>0?'+':gross<0?'−':''}${money(gross)} − ${money(charges||0)})`;
}
const partsTag=(gross,charges,digits,live=true)=>`<small class="pnl-parts"${live?` data-pnl-parts="${digits}"`:''} title="Gross P&amp;L − charges">${pnlParts(gross,charges,digits)}</small>`;

/** Charges for one order (same rates and formula as the collector's), for the ticket's estimate. */
export function orderCharges({symbol,side,qty,price},rates){
  if(!rates||!(qty>0)||!(price>0))return NaN;
  const value=qty*price,kind=/(CE|PE)$/.test(symbol||'')?rates.option:rates.future,buy=side==='BUY'||side===1;
  // Options: a flat ₹20 an order; futures: ₹20 or 0.03%, whichever is lower.
  const brokerage=kind.brokerageRate==null?rates.brokerage:Math.min(rates.brokerage,value*kind.brokerageRate),exchange=value*kind.exchange,sebi=value*rates.sebi;
  return brokerage+(buy?0:value*kind.stt)+exchange+sebi+(buy?value*kind.stamp:0)+(brokerage+exchange+sebi)*rates.gst;
}

/** Normal / Paper / Live switch: centred in the top bar and on the Trades page. Live is never set from the page. */
export function modeSwitch(trading){
  const mode=trading?.mode||'none';
  if(trading?.configured==='live'||mode==='live')return '<span class="badge red mode-live-badge" title="Live mode is set in the server\'s configuration"><i></i>LIVE (server config)</span>';
  return `<div class="segmented trade-mode-toggle" role="group" aria-label="Trading mode"><button type="button" data-action="trade-mode" data-value="none" class="${mode==='none'?'active':''}" aria-pressed="${mode==='none'}" title="Normal: no trading">Normal</button><button type="button" data-action="trade-mode" data-value="paper" class="${mode==='paper'?'active paper':''}" aria-pressed="${mode==='paper'}" title="Paper: simulated orders filled from live ticks; nothing is sent to FYERS">Paper</button><button type="button" disabled title="Live mode is set only in the server's configuration (Stage 2), never from the page">Live</button></div>`;
}

/** Top bar strip: `PAPER · P&L +₹1,240 · 2 open` (net of charges), with KILL or LOSS LIMIT when either applies. Hidden in Normal mode. */
export function tradeStrip(trading,quotes={}){
  if(!['paper','live'].includes(trading?.mode))return '';
  const pnl=dayPnl(trading,quotes),open=trading.openPositions||0,orders=trading.openOrders||0;
  const live=trading.mode==='live'?trading.live||{}:null;
  const locked=live&&!live.armed?'<b class="strip-kill" title="Live: new positions wait for the start-up check (Trades page)">LOCKED</b>':'';
  const badIp=live&&live.ip&&!live.ip.ok?'<b class="strip-kill" title="This server\'s public IP is not the one whitelisted on FYERS">IP ✗</b>':'';
  const stuck=trading.stuckStops?.length?'<b class="strip-kill strip-stuck" title="A stop-loss triggered but has not filled">SL NOT FILLED</b>':'';
  const flag=trading.kill?`<b class="strip-kill" title="Kill switch on (turn it off on the Trades page)">${POWER} KILL</b>`:trading.lossLocked?'<b class="strip-kill" title="Daily loss limit reached">LOSS LIMIT</b>':'';
  return `<div class="trade-strip ${trading.mode}" data-trade-strip><a href="#/trades" class="trade-strip-link" title="Open Trades: today's net P&amp;L (after charges), open positions and orders"><b class="trade-mode">${modeLabel(trading.mode)}</b><span>P&amp;L <b class="${tone(pnl)}" data-strip-pnl>${signed(pnl)}</b> ${partsTag(dayGross(trading,quotes),dayCharges(trading),0)}</span><span>${open} open${orders?` · ${orders} order${orders===1?'':'s'}`:''}</span>${badIp}${locked}${stuck}${flag}</a>${stuckAlert(trading)}</div>`;
}

/** A stop-loss whose trigger was hit but whose limit the price jumped past: the position is unprotected
 * until it fills. Shown over every page with one button that moves the order to the bid / ask. */
export function stuckAlert(trading){
  const stuck=trading?.stuckStops||[];if(!stuck.length)return '';
  return `<div class="stuck-alert" role="alert">${stuck.map(o=>`<div class="stuck-row"><span><b>Stop-loss not filled:</b> ${esc(shortLabel(o.label||o.symbol))} triggered at ₹${num(o.stopPrice)}, limit ₹${num(o.limitPrice)}${finite(o.ltp)?`, last ₹${num(o.ltp)}`:''}. The position is not protected.</span><button type="button" class="small-button danger" data-action="stuck-exit" data-id="${esc(o.id)}" title="Move this order's limit to the ${o.side===-1?'bid':'ask'} so it fills now">Exit now</button></div>`).join('')}</div>`;
}

/** Hover B / S buttons for a row (Option Chain, Watchlist). */
export function tradeButtons(symbol,label){
  if(!symbol)return '';
  const attrs=`data-symbol="${esc(symbol)}" data-label="${esc(label)}"`;
  return `<span class="trade-hover"><button type="button" class="trade-b" data-action="open-ticket" data-side="BUY" ${attrs} title="Buy ${esc(label)}" aria-label="Buy ${esc(label)}">B</button><button type="button" class="trade-s" data-action="open-ticket" data-side="SELL" ${attrs} title="Sell ${esc(label)}" aria-label="Sell ${esc(label)}">S</button></span>`;
}

// Order ticket ----------------------------------------------------------------------------------
const newClientId=()=>{try{return crypto.randomUUID()}catch{return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2,10)}`}};
export function newTicket({symbol,label,side='BUY',source=''}){
  return {symbol,label:label||symbol,side:side==='SELL'?'SELL':'BUY',lots:'1',orderType:'SL',priceMode:side==='SELL'?'bid':'ask',price:'',trigger:'',limitEdited:false,
    stopLoss:'',target:'',product:'MARGIN',clientId:newClientId(),spec:null,error:'',message:'',sending:false,confirming:false,source};
}
export const renewTicketId=ticket=>{ticket.clientId=newClientId();return ticket};
export const roundTick=(price,tick=.05)=>Math.round(Math.round(price/tick)*tick*100)/100;
export const TRIGGER_BUFFER=.0015;         // a trigger order's limit starts 0.15% (at least 2 ticks) beyond the trigger
/** The limit a trigger order gets until the limit is typed: trigger + buffer for a buy, − buffer for a sell. */
export function autoLimit(ticket){
  const trigger=Number(ticket.trigger),tick=ticket.spec?.tick||.05;
  if(!(trigger>0))return NaN;
  // Whole ticks, to the nearest: 170 → 0.255 → 5 ticks → 170.25.
  const ticks=Math.max(2,Math.round(trigger*TRIGGER_BUFFER/tick)),base=Math.round(trigger/tick);
  return roundTick(Math.max(tick,(ticket.side==='BUY'?base+ticks:base-ticks)*tick),tick);
}
/** The limit price the ticket would send: for a limit order the chosen quote side or what was typed;
 * for a trigger order the typed limit, or the automatic one beyond the trigger. */
export function ticketPrice(ticket,quote){
  if(ticket.orderType==='SL')return ticket.limitEdited?Number(ticket.price):autoLimit(ticket);
  if(ticket.priceMode==='manual')return Number(ticket.price);
  const value=Number(quote?.[ticket.priceMode]);
  return value>0?roundTick(value,ticket.spec?.tick||.05):NaN;
}
/** Quantity, approximate margin, charges, and the risk and reward to the stop-loss and target.
 * A trigger order is expected to fill near its trigger, so risk and reward are measured from there. */
export function ticketPreview(ticket,quote,spot,rates){
  const lot=ticket.spec?.lot,lots=Number(ticket.lots),qty=lot&&Number.isInteger(lots)&&lots>0?lots*lot:NaN;
  const price=ticketPrice(ticket,quote),buy=ticket.side==='BUY',option=/(CE|PE)$/.test(ticket.symbol||'');
  const trigger=ticket.orderType==='SL'?Number(ticket.trigger):NaN,entry=trigger>0?trigger:price;
  const margin=!(price>0)||!(qty>0)?NaN:option&&buy?price*qty:(option&&spot>0?spot:price)*qty*SHORT_MARGIN_RATE;
  const stop=Number(ticket.stopLoss),target=Number(ticket.target),dir=buy?1:-1;
  const exit=target>0?target:entry,charges=orderCharges({symbol:ticket.symbol,side:ticket.side,qty,price:entry},rates)+orderCharges({symbol:ticket.symbol,side:buy?'SELL':'BUY',qty,price:exit},rates);
  return {qty,price,trigger,entry,margin,approx:!(option&&buy),charges,breakeven:finite(charges)&&entry>0&&qty>0?roundTick(entry+dir*charges/qty,ticket.spec?.tick||.05):NaN,
    risk:stop>0&&entry>0&&qty>0?(entry-stop)*dir*qty:NaN,reward:target>0&&entry>0&&qty>0?(target-entry)*dir*qty:NaN};
}
export function ticketRequest(ticket,quote){
  const preview=ticketPreview(ticket,quote),trigger=ticket.orderType==='SL';
  const exits={...(Number(ticket.stopLoss)>0?{stopLoss:Number(ticket.stopLoss)}:{}),...(Number(ticket.target)>0?{target:Number(ticket.target)}:{})};
  return {clientId:ticket.clientId,symbol:ticket.symbol,side:ticket.side,type:trigger?'SL':'LIMIT',qty:preview.qty,limitPrice:preview.price,
    ...(trigger?{stopPrice:preview.trigger}:{}),productType:ticket.product,...(Object.keys(exits).length?{exits}:{}),...(ticket.source?{tag:ticket.source}:{})};
}
/** What is wrong with the ticket before it is sent ('' when nothing). Mirrors the collector's checks that need the last price. */
export function ticketProblem(ticket,quote,preview){
  if(!(preview.qty>0))return 'Enter a whole number of lots.';
  if(ticket.orderType==='SL'){
    const trigger=preview.trigger,ltp=Number(quote?.ltp);
    if(!(trigger>0))return 'Enter a trigger price.';
    if(ltp>0&&ticket.side==='BUY'&&trigger<=ltp)return `A buy trigger must be above the last price (₹${num(ltp)}); for a lower price use a limit order.`;
    if(ltp>0&&ticket.side==='SELL'&&trigger>=ltp)return `A sell trigger must be below the last price (₹${num(ltp)}); for a higher price use a limit order.`;
    if(!(preview.price>0))return 'Enter a limit price.';
    if(ticket.side==='BUY'&&preview.price<trigger)return 'A buy trigger order needs its limit at or above the trigger.';
    if(ticket.side==='SELL'&&preview.price>trigger)return 'A sell trigger order needs its limit at or below the trigger.';
    return '';
  }
  return preview.price>0?'':'Enter a limit price (or pick bid, LTP or ask).';
}
/** Quantity, margin, charges, risk and reward block (redrawn alone while typing, so the inputs keep focus). */
export function renderTicketPreview(ticket,{trading,quote,spot}){
  const preview=ticketPreview(ticket,quote,spot,trading?.chargeRates),spec=ticket.spec;
  const facts=[['Quantity',finite(preview.qty)?`${preview.qty.toLocaleString('en-IN')} (${ticket.lots} × ${spec?.lot})`:'—'],
    [preview.approx?'Margin ≈':'Premium',rupees(preview.margin)],['Available',rupees(trading?.funds?.available)],
    ['Charges ≈ in + out',rupees(preview.charges,2),'Brokerage, STT, exchange, SEBI, stamp duty and GST for this entry and its exit (at the target, or at the entry price)'],
    ['Risk to stop',finite(preview.risk)?rupees(preview.risk):'—'],['Reward to target',finite(preview.reward)?rupees(preview.reward):'—'],
    ['R : R',finite(preview.risk)&&finite(preview.reward)&&preview.risk>0?`1 : ${(preview.reward/preview.risk).toFixed(2)}`:'—'],
    ['Breakeven',finite(preview.breakeven)?`₹${num(preview.breakeven)}`:'—','The exit price that covers the charges']];
  return `<div class="detail-grid ticket-preview">${facts.map(([label,value,title])=>`<div${title?` title="${esc(title)}"`:''}><span>${label}</span><b>${value}</b></div>`).join('')}</div>`;
}
const shortLabel=label=>String(label||'').replace(/^NIFTY\s+/,'');
/** Open positions (with Exit) and pending orders (with Cancel), under the ticket. The ticket's contract comes first. */
export function renderTicketBook(trading,quotes={},symbol=''){
  const positions=livePositions(trading,quotes).filter(p=>p.netQty).sort((a,b)=>(b.symbol===symbol)-(a.symbol===symbol));
  const orders=(trading?.orders||[]).filter(o=>o.status===6).sort((a,b)=>(b.symbol===symbol)-(a.symbol===symbol));
  const rows=positions.map(p=>`<div class="book-row ${p.symbol===symbol?'current':''}" data-position="${esc(p.symbol)}|${esc(p.productType)}"><div><b>${esc(shortLabel(p.label))}</b><small><span class="${tone(p.netQty)}">${p.netQty>0?'+':''}${p.netQty}</span> @ ₹${num(p.avgPrice)} · ${p.productType==='MARGIN'?'carry':'intraday'}${protectText(p)?` · ${protectText(p)}`:' · <span class="negative">no SL</span>'}</small></div><div class="book-figures"><small data-ltp>${p.ltp!==null?`₹${num(p.ltp)}`:'—'}</small><b class="${tone(p.pnl)}" data-pnl title="Net ${esc(pnlParts(p.gross,p.chargesToday,2))}: gross − today's charges">${signed(p.pnl,2)}</b></div><button type="button" class="small-button" data-action="trade-exit" data-symbol="${esc(p.symbol)}" data-product="${esc(p.productType)}" title="Exit at the ${p.netQty>0?'bid':'ask'} with a limit order">Exit</button></div>`).join('');
  const pending=orders.map(o=>`<div class="book-row order"><div><b>${esc(shortLabel(o.label||o.symbol))}</b><small><span class="${o.side===1?'positive':'negative'}">${SIDE[o.side]}</span> ${o.qty-(o.filledQty||0)} · ${o.type===4?`trg ₹${num(o.stopPrice)} lmt ₹${num(o.limitPrice)}`:`lmt ₹${num(o.limitPrice)}`}${o.role?` · ${esc(o.role)}`:''}${planText(o.exits)?` · ${planText(o.exits)}`:''}</small></div><div class="book-figures"><span class="order-status pending">${esc(o.statusName||'pending')}</span></div><button type="button" class="small-button" data-action="order-cancel" data-id="${esc(o.id)}">Cancel</button></div>`).join('');
  return `<section class="ticket-book"><div class="book-head"><span class="eyebrow">OPEN POSITIONS</span><a href="#/trades" class="book-link">Trades page</a></div>${rows||'<p class="book-empty">No open positions.</p>'}${pending?`<div class="book-head"><span class="eyebrow">OPEN ORDERS</span></div>${pending}`:''}</section>`;
}
export function renderTicket(ticket,{trading,quote,spot,quotes={}}){
  if(!ticket)return '';
  const live=trading?.mode==='live',preview=ticketPreview(ticket,quote,spot,trading?.chargeRates),spec=ticket.spec,buy=ticket.side==='BUY',trigger=ticket.orderType==='SL';
  const quoteCell=(key,label)=>`<button type="button" class="ticket-quote-cell ${!trigger&&ticket.priceMode===key?'active':''}" data-action="ticket-price-mode" data-value="${key}" title="${trigger?`Use as the trigger`:`Use as the limit price`}"><span>${label}</span><b data-ticket-quote="${key}">${num(Number(quote?.[key]))}</b></button>`;
  const maxLots=spec?.maxQty&&spec?.lot?Math.floor(spec.maxQty/spec.lot):null;
  const field=(name,label,value,extra='')=>`<label class="ticket-field"><span>${label}</span><input data-ticket-field="${name}" value="${esc(value)}" inputmode="decimal" autocomplete="off" ${extra}></label>`;
  const priceValue=finite(preview.price)?preview.price.toFixed(2):ticket.price;
  const rules=spec?`Lot ${spec.lot} · tick ₹${spec.tick} · max ${maxLots??'—'} lots per order${finite(spec.lower)&&finite(spec.upper)?` · band ₹${num(spec.lower)}–₹${num(spec.upper)}`:''}`:ticket.specError?esc(ticket.specError):'Loading contract details…';
  const verb=live?`Place LIVE ${ticket.side.toLowerCase()} order`:`${ticket.confirming?'Confirm':'Place'} ${buy?'buy':'sell'} ${trigger?'trigger ':''}order`;
  const priceText=trigger?`trigger ₹${num(preview.trigger)}, limit ₹${num(preview.price)}`:`₹${num(preview.price)} limit`;
  const confirm=ticket.confirming?`<div class="ticket-confirm" role="alert">${ticket.side} ${finite(preview.qty)?preview.qty.toLocaleString('en-IN'):'—'} ${esc(ticket.label)}, ${priceText}, ${ticket.product}${Number(ticket.stopLoss)>0?` · stop ₹${num(Number(ticket.stopLoss))}`:''}${Number(ticket.target)>0?` · target ₹${num(Number(ticket.target))}`:''}. Click again to send.</div>`:'';
  const ltp=Number(quote?.ltp),triggerHelp=buy?`Buys when the price rises to the trigger${ltp>0?` (above ₹${num(ltp)})`:''}`:`Sells when the price falls to the trigger${ltp>0?` (below ₹${num(ltp)})`:''}`;
  const prices=trigger?`${field('trigger','Trigger ₹',ticket.trigger,`placeholder="${buy?'above':'below'} LTP" title="${esc(triggerHelp)}"`)}${field('price',`Limit ₹${ticket.limitEdited?'':' <small>auto</small>'}`,priceValue,`title="Starts ${TRIGGER_BUFFER*100}% (at least 2 ticks) ${buy?'above':'below'} the trigger; type to set your own"`)}`
    :`${field('lots','Lots',ticket.lots,`inputmode="numeric" ${maxLots?`title="At most ${maxLots} lots per order"`:''}`)}${field('price','Limit price ₹',priceValue,`title="Steps of ₹${spec?.tick||.05}"`)}`;
  return `<aside class="detail-drawer order-ticket ${live?'live':'paper'} ${buy?'buy':'sell'}" role="dialog" aria-modal="false" aria-label="Order ticket"><div class="drawer-head"><div><span class="eyebrow">ORDER TICKET · ${modeLabel(trading?.mode)}</span><h2>${esc(ticket.label)}</h2><p>${rules}</p></div><button type="button" class="icon-button" data-action="close-ticket" aria-label="Close order ticket" title="Close (Esc)">✕</button></div>
<div class="ticket-sides segmented"><button type="button" data-action="ticket-side" data-value="BUY" class="${buy?'active buy':''}" aria-pressed="${buy}">Buy</button><button type="button" data-action="ticket-side" data-value="SELL" class="${!buy?'active sell':''}" aria-pressed="${!buy}">Sell</button></div>
<div class="ticket-quotes">${quoteCell('bid','Bid')}${quoteCell('ltp','LTP')}${quoteCell('ask','Ask')}</div>
<div class="ticket-type segmented"><button type="button" data-action="ticket-type" data-value="LIMIT" class="${!trigger?'active':''}" aria-pressed="${!trigger}" title="Fills at your price or better">Limit</button><button type="button" data-action="ticket-type" data-value="SL" class="${trigger?'active':''}" aria-pressed="${trigger}" title="Stop-limit: waits for the price to reach the trigger, then works as a limit order">Trigger (SL)</button></div>
${trigger?`<div class="ticket-grid three">${field('lots','Lots',ticket.lots,`inputmode="numeric" ${maxLots?`title="At most ${maxLots} lots per order"`:''}`)}${prices}</div><div class="ticket-grid">`:`<div class="ticket-grid">${prices}`}${field('stopLoss','Stop-loss ₹',ticket.stopLoss,'placeholder="optional"')}${field('target','Target ₹',ticket.target,'placeholder="optional"')}</div>
<div class="ticket-product segmented"><button type="button" data-action="ticket-product" data-value="INTRADAY" class="${ticket.product==='INTRADAY'?'active':''}" title="Closed automatically from 15:20 IST">Intraday</button><button type="button" data-action="ticket-product" data-value="MARGIN" class="${ticket.product==='MARGIN'?'active':''}" title="Carried forward">Margin (carry)</button></div>
${renderTicketPreview(ticket,{trading,quote,spot})}
${ticket.error?`<p class="ticket-error" role="alert">${esc(ticket.error)}</p>`:''}${ticket.message?`<p class="ticket-message" role="status">${esc(ticket.message)}</p>`:''}${confirm}
<button type="button" class="primary-button ticket-send ${buy?'buy':'sell'}" data-action="ticket-send" ${ticket.sending||!spec?'disabled':''}>${ticket.sending?'Sending…':verb}</button>
<p class="drawer-note">${live?'Real money: this order goes to FYERS.':'Paper: simulated from live ticks; nothing is sent to FYERS.'} Stop-loss and target become exit orders (one cancels the other) once the entry fills.</p>
${renderTicketBook(trading,quotes,ticket.symbol)}</aside>`;
}

// Trades page -----------------------------------------------------------------------------------
const orderPrice=o=>o.type===4?`₹${num(o.limitPrice)} <small>trg ₹${num(o.stopPrice)}</small>`:`₹${num(o.limitPrice)}`;
/** `SL ₹90.00 · TGT ₹110.00`: an entry's stop-loss and target, placed when it fills. */
const protectText=p=>planText({stopLoss:p.stopLoss,target:p.target});
const breakevenPrice=p=>{const tick=p.tick||.05;return Number((Math.round(p.avgPrice/tick)*tick).toFixed(2))};
const planText=exits=>[exits?.stopLoss>0?`SL ₹${num(exits.stopLoss)}`:'',exits?.target>0?`TGT ₹${num(exits.target)}`:''].filter(Boolean).join(' · ');
function protectCell(p,protect){
  if(!p.netQty)return '<td></td>';
  const key=`${p.symbol}|${p.productType}`;
  if(protect?.key===key)return `<td class="order-actions protect-edit"><input class="order-edit" data-protect-edit="stopLoss" value="${esc(protect.stopLoss??'')}" inputmode="decimal" placeholder="SL" aria-label="Stop-loss" title="Stop-loss trigger (empty: none)"><input class="order-edit" data-protect-edit="target" value="${esc(protect.target??'')}" inputmode="decimal" placeholder="Target" aria-label="Target" title="Target (empty: none)"><button type="button" class="small-button" data-action="protect-save" data-key="${esc(key)}">Save</button><button type="button" class="small-button" data-action="protect-cancel">✕</button>${protect.error?`<small class="negative">${esc(protect.error)}</small>`:''}</td>`;
  const be=breakevenPrice(p),inProfit=p.unrealized>0;
  return `<td class="order-actions"><span class="protect-text">${protectText(p)||'<span class="negative">no SL</span>'}</span><button type="button" class="small-button" data-action="protect-edit" data-key="${esc(key)}" title="Set or change this position's stop-loss and target">${p.stopLoss||p.target?'Edit':'Add'}</button><button type="button" class="small-button" data-action="protect-breakeven" data-key="${esc(key)}" data-price="${be}" ${inProfit&&p.stopLoss!==be?'':'disabled'} title="${inProfit?`Move the stop-loss to the average price, ₹${num(be)}`:'Only while the position is in profit'}">BE</button></td>`;
}
function positionsTab(trading,quotes,protect){
  const rows=livePositions(trading,quotes);
  if(!rows.length)return '<div class="mini-empty">No positions today. Open the order ticket from the B / S buttons on the Option Chain or Watchlist, "Trade" on the CE / PE charts, or "Trade this" on a Ready setup.</div>';
  const total=rows.reduce((sum,p)=>sum+p.pnl,0),gross=rows.reduce((sum,p)=>sum+p.gross,0),charges=rows.reduce((sum,p)=>sum+(p.chargesToday||0),0);
  const body=rows.map(p=>`<tr data-position="${esc(p.symbol)}|${esc(p.productType)}"><td><b>${esc(p.label)}</b><small>${esc(p.productType)}${p.expired?' · expired':''}</small></td><td class="${tone(p.netQty)}">${p.netQty}${p.lot?` <small>${Math.abs(p.netQty)/p.lot} lot${Math.abs(p.netQty)/p.lot===1?'':'s'}</small>`:''}</td><td>${p.netQty?`₹${num(p.avgPrice)}`:'—'}</td><td data-ltp>${p.ltp!==null?`₹${num(p.ltp)}`:'—'}</td><td class="${tone(p.unrealized)}" data-unrealized>${p.netQty?signed(p.unrealized,2):'—'}</td><td class="${tone(p.realizedToday)}">${signed(p.realizedToday,2)}</td><td>${rupees(p.chargesToday||0,2)}</td><td class="${tone(p.pnl)}" data-pnl><b>${signed(p.pnl,2)}</b></td>${protectCell(p,protect)}<td>${p.netQty?`<button type="button" class="small-button" data-action="trade-exit" data-symbol="${esc(p.symbol)}" data-product="${esc(p.productType)}">Exit</button>`:''}</td></tr>`).join('');
  return `<div class="trades-toolbar"><span>Today's net P&amp;L <b class="${tone(total)}" data-total-pnl>${signed(total,2)}</b> ${partsTag(gross,charges,2)}</span><button type="button" class="small-button danger" data-action="trade-exit-all" ${rows.some(p=>p.netQty)?'':'disabled'}>Exit all</button></div><div class="trades-scroll"><table class="trades-table"><thead><tr><th>CONTRACT</th><th>NET QTY</th><th>AVG</th><th>LTP</th><th>UNREALISED</th><th>REALISED</th><th>CHARGES</th><th>NET P&amp;L</th><th>SL / TARGET</th><th></th></tr></thead><tbody>${body}</tbody></table></div><p class="panel-note">SL / Target works on an open position: the stop-loss is a stop-limit order 3% beyond its trigger and the target a limit order; when one fills the other is cancelled. BE moves the stop-loss to the average price. Drag the SL and TGT lines on a chart to move them. Exit places a limit order at the bid (long) or ask (short). Unrealised P&amp;L uses the live last price. Net P&amp;L is realised plus unrealised, less today's charges on the trades made so far (brokerage, STT, exchange, SEBI, stamp duty and GST); the exit's charges are added when it fills.</p>`;
}
function ordersTab(trading,edit){
  const orders=trading?.orders||[];
  if(!orders.length)return '<div class="mini-empty">No orders today.</div>';
  const open=orders.filter(o=>o.status===6).length;
  const body=orders.map(o=>{
    const editing=edit?.id===o.id,status=o.statusName||'pending';
    const actions=o.status===6?(editing?`${o.type===4&&!o.triggered?`<input class="order-edit" data-order-edit="trigger" value="${esc(edit.trigger)}" inputmode="decimal" aria-label="New trigger price" title="Trigger">`:''}<input class="order-edit" data-order-edit="price" value="${esc(edit.price)}" inputmode="decimal" aria-label="New limit price"><input class="order-edit qty" data-order-edit="qty" value="${esc(edit.qty)}" inputmode="numeric" aria-label="New quantity">${o.role?'':`<input class="order-edit" data-order-edit="stopLoss" value="${esc(edit.stopLoss??'')}" inputmode="decimal" placeholder="SL" aria-label="Stop-loss" title="Stop-loss, placed when the order fills (empty: none)"><input class="order-edit" data-order-edit="target" value="${esc(edit.target??'')}" inputmode="decimal" placeholder="Target" aria-label="Target" title="Target, placed when the order fills (empty: none)">`}<button type="button" class="small-button" data-action="order-save" data-id="${esc(o.id)}">Save</button><button type="button" class="small-button" data-action="order-edit-cancel">✕</button>`:`<button type="button" class="small-button" data-action="order-edit" data-id="${esc(o.id)}">Modify</button><button type="button" class="small-button" data-action="order-cancel" data-id="${esc(o.id)}">Cancel</button>`):'';
    return `<tr><td>${clock(o.placedAt)}</td><td><b>${esc(o.label||o.symbol)}</b><small>${esc(o.id)}${o.role?` · ${esc(o.role)}`:''}${o.tag?` · ${esc(o.tag)}`:''}</small></td><td class="${o.side===1?'positive':'negative'}">${SIDE[o.side]}</td><td>${o.type===4?'SL-L':'LIMIT'} <small>${esc(o.productType)}</small></td><td>${o.filledQty||0} / ${o.qty}</td><td>${orderPrice(o)}${finite(o.tradedPrice)?`<small>avg ₹${num(o.tradedPrice)}</small>`:''}${o.status===6&&planText(o.exits)?`<small class="order-plan">${planText(o.exits)}</small>`:''}</td><td><span class="order-status ${STATUS_TONE[status]||''}">${esc(status)}</span>${o.message?`<small>${esc(o.message)}</small>`:''}</td><td class="order-actions">${actions}</td></tr>`;
  }).join('');
  return `<div class="trades-toolbar"><span>${open} open order${open===1?'':'s'} · limit and stop-limit only · at most ${trading?.rateLimit||4} order actions a second</span><button type="button" class="small-button" data-action="order-cancel-all" ${open?'':'disabled'}>Cancel all</button></div>${edit?.error?`<p class="ticket-error">${esc(edit.error)}</p>`:''}<div class="trades-scroll"><table class="trades-table"><thead><tr><th>TIME</th><th>CONTRACT</th><th>SIDE</th><th>TYPE</th><th>FILLED</th><th>PRICE</th><th>STATUS</th><th></th></tr></thead><tbody>${body}</tbody></table></div>`;
}
function tradesTab(trades){
  if(!trades?.length)return '<div class="mini-empty">No trades yet.</div>';
  const day=t=>new Date(t.at*1000).toLocaleDateString('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short'});
  return `<div class="trades-scroll"><table class="trades-table"><thead><tr><th>DATE</th><th>TIME</th><th>CONTRACT</th><th>SIDE</th><th>QTY</th><th>PRICE</th><th>VALUE</th><th>CHARGES</th><th>ORDER</th></tr></thead><tbody>${trades.map(t=>`<tr><td>${day(t)}</td><td>${clock(t.at)}</td><td><b>${esc(t.label||t.symbol)}</b><small>${esc(t.productType)}</small></td><td class="${t.side===1?'positive':'negative'}">${SIDE[t.side]}</td><td>${t.qty}</td><td>₹${num(t.price)}</td><td>${rupees(t.qty*t.price)}</td><td>${finite(t.charges)?rupees(t.charges,2):'—'}</td><td><small>${esc(t.orderId)}</small></td></tr>`).join('')}</tbody></table></div>`;
}
export const GO_LIVE_SESSIONS=20;
const pct=value=>finite(value)?`${Math.round(value*100)}%`:'—';
function statsBlock(stats){
  if(!stats?.trips)return '';
  const card=(label,value,note='',cls='')=>`<div><span>${label}</span><b class="${cls}">${value}</b>${note?`<small>${note}</small>`:''}</div>`;
  const ready=stats.sessions>=GO_LIVE_SESSIONS&&stats.expectancy>0;
  const table=(title,groups,label)=>{const rows=Object.entries(groups||{});if(!rows.length)return '';
    return `<div class="stats-table"><span class="eyebrow">${title}</span><table class="trades-table"><thead><tr><th>${label}</th><th>TRIPS</th><th>WIN RATE</th><th>EXPECTANCY</th><th>NET</th></tr></thead><tbody>${rows.map(([name,g])=>`<tr><td>${esc(name)}</td><td>${g.trips}</td><td>${pct(g.winRate)}</td><td class="${tone(g.expectancy)}">${signed(g.expectancy,0)}</td><td class="${tone(g.net)}">${signed(g.net,0)}</td></tr>`).join('')}</tbody></table></div>`};
  return `<div class="summary-strip stats-strip">${card('ROUND TRIPS',String(stats.trips),`${stats.wins} won · ${stats.losses} lost · ${stats.sessions} session${stats.sessions===1?'':'s'}`)}${card('WIN RATE',pct(stats.winRate))}${card('AVG WIN / LOSS',`${signed(stats.avgWin??0,0)} / ${signed(stats.avgLoss??0,0)}`)}${card('EXPECTANCY',signed(stats.expectancy,0),'net per round trip, after charges',tone(stats.expectancy))}${card('PROFIT FACTOR',finite(stats.profitFactor)?stats.profitFactor.toFixed(2):'—','gross wins ÷ gross losses, net')}${card('MAX DRAWDOWN',rupees(-stats.maxDrawdown,0),'largest fall of the running net',stats.maxDrawdown?'negative':'')}</div>
<p class="go-live ${ready?'ready':''}"><b>Go-live check:</b> ${Math.min(stats.sessions,GO_LIVE_SESSIONS)} of ${GO_LIVE_SESSIONS} sessions ${stats.sessions>=GO_LIVE_SESSIONS?'✓':'·'} expectancy after charges ${signed(stats.expectancy,0)} ${stats.expectancy>0?'✓':'✗'} — ${ready?'paper results support moving to live.':'keep trading on paper.'}</p>
<div class="stats-tables">${table('BY SETUP',stats.bySetup,'SETUP')}${table('BY HOUR OPENED (IST)',stats.byHour,'HOUR')}</div>`;
}
function pnlTab(history,mode){
  if(!history)return '<div class="mini-empty">Loading P&amp;L history…</div>';
  if(history.error)return `<div class="mini-empty">P&amp;L history unavailable: ${esc(history.error)}</div>`;
  const days=history.days||[];
  if(!days.length)return '<div class="mini-empty">No closed trades yet.</div>';
  const net=d=>finite(d.net)?d.net:d.realized-(d.charges||0);
  let running=0,gross=0,charges=0;const rows=days.map(d=>{running+=net(d);gross+=d.realized;charges+=d.charges||0;return {...d,net:net(d),running}}).reverse();
  const wins=days.filter(d=>net(d)>0).length;
  return `${statsBlock(history.stats)}<div class="trades-toolbar"><span>${days.length} trading day${days.length===1?'':'s'} · ${wins} green · net <b class="${tone(running)}">${signed(running,2)}</b> ${partsTag(gross,charges,2,false)}</span></div><div class="trades-scroll"><table class="trades-table"><thead><tr><th>DAY</th><th>GROSS</th><th>CHARGES</th><th>NET</th><th>CUMULATIVE NET</th><th>TRADES</th><th>TURNOVER</th></tr></thead><tbody>${rows.map(d=>`<tr><td>${esc(d.date)}</td><td class="${tone(d.realized)}">${signed(d.realized,2)}</td><td>${rupees(d.charges||0,2)}</td><td class="${tone(d.net)}"><b>${signed(d.net,2)}</b></td><td class="${tone(d.running)}">${signed(d.running,2)}</td><td>${d.trades}</td><td>${rupees(d.turnover)}</td></tr>`).join('')}</tbody></table></div><p class="panel-note">Realised P&amp;L per day of closed trades; charges are brokerage, STT, exchange, SEBI, stamp duty and GST at the 2026 NSE / FYERS rates (approximate: the broker's contract note is the record). ${mode==='paper'?'Paper results are kept in their own log (.local/trading-paper.sqlite3) and never enter live history or the trade journal.':'Record trades with context in the Strategies journal.'}</p>`;
}
function riskTab(trading,riskDraft){
  const s={...(trading?.settings||{}),...(riskDraft||{})};
  const input=(key,label,help,step='1')=>`<label class="settings-row profile-strike-setting"><span><strong>${label}</strong><small>${help}</small></span><input type="number" min="0" step="${step}" data-risk-field="${key}" value="${esc(s[key]??'')}" aria-label="${label}"></label>`;
  const paperFields=`${input('capital','Paper capital (₹)','Starting funds for the paper account; realised P&L is added.','10000')}${input('slippageTicks','Paper slippage (ticks)','Makes each paper fill this many ticks worse, never past the limit.')}<label class="settings-row profile-strike-setting"><span><strong>Paper fills</strong><small>Realistic: a limit fills only for the lots quoted at the bid / ask, or when the price trades a tick through it. Touch: fills in full as soon as the price touches the limit (optimistic).</small></span><select data-risk-field="fillModel" aria-label="Paper fills">${[['realistic','Realistic'],['touch','Touch (optimistic)']].map(([value,label])=>`<option value="${value}" ${(s.fillModel||'realistic')===value?'selected':''}>${label}</option>`).join('')}</select></label>`;
  return `<div class="risk-grid"><section class="kill-card ${trading?.kill?'on':''}"><div><span class="eyebrow">KILL SWITCH</span><h3>${trading?.kill?'On: new positions are blocked':'Off'}</h3><p>Turning it on cancels every open order that would add to a position and refuses new ones. Orders that reduce a position, and working stop-loss and target exits, stay allowed so you can still flatten.</p></div><button type="button" class="kill-button ${trading?.kill?'on':''}" data-action="trade-kill" data-value="${trading?.kill?'off':'on'}" data-arm="${trading?.kill?'':'1'}">${POWER} ${trading?.kill?'Turn off':'Turn on'}</button></section>
<section class="risk-form">${input('maxDailyLoss','Maximum loss per day (₹)','Realised plus open loss today, after charges. When reached, only orders that reduce a position are allowed for the rest of the day.','500')}${input('maxLotsPerOrder','Maximum lots per order','Also capped by the exchange maximum quantity per order.')}${input('maxOpenPositions','Maximum open positions','Contracts with a non-zero net quantity; exits are always allowed.')}${trading?.mode==='live'?'':paperFields}<label class="settings-row"><input type="checkbox" data-risk-field="confirm" ${s.confirm!==false?'checked':''}><span><strong>Confirm each order</strong><small>The ticket asks for a second click before sending.</small></span></label><div class="risk-actions"><button type="button" class="primary-button" data-action="trade-risk-save">Save limits</button>${trading?.lossLocked?'<span class="order-status rejected">Daily loss limit reached</span>':''}</div></section></div><p class="panel-note">Always on: at most ${trading?.rateLimit||4} order actions a second (well below the exchange's 10), a unique ID on every order so a double-click or retry never sends it twice, and an order log that is only ever added to. INTRADAY positions are closed from 15:20 IST; unfilled day orders expire at the close.</p>`;
}
const timeText=at=>finite(at)&&at>0?new Date(at*1000).toLocaleTimeString('en-IN',{timeZone:'Asia/Kolkata',hour12:false}):'—';
const check=(ok,text)=>`<li class="${ok?'ok':'bad'}"><b>${ok?'✓':'✗'}</b> ${text}</li>`;
/** Live mode status. Before the FYERS login: what is configured. After it, until started: the start-up check
 * (public IP, FYERS reads, order updates, and where FYERS and the terminal differ) with Start live trading.
 * Once started: one status line. */
export function livePanel(trading){
  const live=trading?.live;if(!live)return '';
  const ip=live.ip,ipLine=ip?check(ip.ok,esc(ip.note)):check(false,'Public IP not checked yet');
  if(trading.mode!=='live')return `<section class="panel live-panel"><span class="eyebrow">LIVE · SERVER CONFIG</span><h2>Live mode is configured on this server</h2><ul class="live-checks">${check(!!live.login,live.login?'Logged in to FYERS':'Not logged in: use <b>Connect FYERS</b> in the top bar (once a day). Live starts after the login.')}${ipLine}</ul>${live.message?`<p class="ticket-error">${esc(live.message)}</p>`:''}</section>`;
  const issues=live.issues||[],socket=live.socket?'Order updates: connected':'Order updates: socket down, reading FYERS\' order book every 3 seconds';
  const read=live.syncError?check(false,`FYERS read at ${timeText(live.lastSync)}: ${esc(live.syncError)}`):check(!!live.lastSync,`Orders, trades, positions and funds read from FYERS at ${timeText(live.lastSync)}`);
  const list=issues.length?`<ul class="live-issues">${issues.map(i=>`<li class="${esc(i.kind)}">${esc(i.text)}</li>`).join('')}</ul>`:'';
  if(live.armed)return `<div class="live-status ${issues.length?'warn':''}"><b>LIVE</b><span>${ip?.ok?'IP ✓':'IP ✗'}</span><span>${live.socket?'order updates connected':'order updates: polling FYERS'}</span><span>FYERS read ${timeText(live.lastSync)}</span><span>square-off ${esc(live.squareOff||'15:15')}</span>${list}</div>`;
  return `<section class="panel live-panel locked"><span class="eyebrow">LIVE · START-UP CHECK</span><h2>Review before trading</h2><ul class="live-checks">${ipLine}${read}${check(true,socket)}${check(!issues.length,issues.length?`${issues.length} thing${issues.length===1?'':'s'} to review:`:'FYERS and the terminal agree, and every open position has a stop-loss')}</ul>${list}<p class="panel-note">Until you start, only orders that reduce a position are accepted. Live starts with tight limits (1 lot per order, 2 open positions, ₹3,000 daily loss); raise them on the Risk tab once the first days go as expected. Orders placed on FYERS web or app are shown but never changed by the terminal.</p><div class="live-actions">${issues.length?'<label class="live-ack"><input type="checkbox" data-live-ack> I have read the points above</label>':''}<button type="button" class="small-button" data-action="live-recheck">Check again</button><button type="button" class="primary-button danger" data-action="live-arm" ${ip?.ok?'':'disabled'}>Start live trading</button></div></section>`;
}
export function renderTradesPage({trading,quotes={},tab='positions',history=null,header='',notice='',edit=null,riskDraft=null,protect=null}){
  const mode=trading?.mode||'none';
  const toggle=modeSwitch(trading);
  const note=notice?`<p class="ticket-error" role="alert">${esc(notice)}</p>`:'';
  if(mode==='none'&&trading?.live)return `<div class="detail-page trades-page">${header}<div class="trades-mode-row">${toggle}</div>${note}${livePanel(trading)}</div>`;
  if(mode==='none')return `<div class="detail-page trades-page">${header}<div class="trades-mode-row">${toggle}</div>${note}<section class="panel trades-intro"><h2>Trading is off (Normal mode)</h2><p>The terminal looks as before: no order buttons and no trading strip; only the Normal / Paper / Live switch in the top bar. Switch to <b>Paper</b> to practise with simulated orders filled from the live FYERS ticks. Paper orders follow FYERS' rules: limit orders only, whole lots, ₹0.05 steps, the exchange's maximum quantity per order and price bands, and your risk limits. Nothing is sent to FYERS.</p></section></div>`;
  const panel=tab==='orders'?ordersTab(trading,edit):tab==='tradebook'?tradesTab(history?.trades||trading?.trades):tab==='pnl'?pnlTab(history,mode):tab==='risk'?riskTab(trading,riskDraft):positionsTab(trading,quotes,protect);
  const funds=trading?.funds||{};
  const summary=`<div class="summary-strip trades-summary"><div><span>MODE</span><b class="trade-mode-text ${mode}">${modeLabel(mode)}</b><small>${trading.kill?'Kill switch on':trading.lossLocked?'Loss limit reached':'Trading allowed'}</small></div><div><span>TODAY'S NET P&amp;L</span><b class="${tone(dayPnl(trading,quotes))}" data-summary-pnl>${signed(dayPnl(trading,quotes),2)}</b>${partsTag(dayGross(trading,quotes),dayCharges(trading),2)}</div><div><span>OPEN</span><b>${trading.openPositions||0} positions</b><small>${trading.openOrders||0} open orders</small></div><div><span>AVAILABLE</span><b>${rupees(funds.available)}</b><small>${funds.approximate===false?`Used ${rupees(funds.used)} of ${rupees(funds.capital)} (FYERS)`:`Used ≈ ${rupees(funds.used)} of ${rupees((funds.capital||0)+(funds.realized||0))}`}</small></div></div>`;
  const kill=`<button type="button" class="kill-button compact ${trading.kill?'on':''}" data-action="trade-kill" data-value="${trading.kill?'off':'on'}" data-arm="${trading.kill?'':'1'}" title="${trading.kill?'Kill switch is on: click to allow new positions again':'Cancels orders that add to positions and blocks new ones; click twice to turn on'}">${POWER} ${trading.kill?'Kill switch ON · turn off':'Kill switch'}</button>`;
  return `<div class="detail-page trades-page">${header}<div class="trades-mode-row">${toggle}${kill}</div>${note}${livePanel(trading)}${summary}<section class="panel trades-panel"><div class="tab-bar">${TRADE_TABS.map(([value,label])=>`<button type="button" data-action="trades-tab" data-value="${value}" class="${tab===value?'active':''}">${label}${value==='orders'&&trading.openOrders?` (${trading.openOrders})`:''}</button>`).join('')}</div><div class="trades-body">${panel}</div></section></div>`;
}
