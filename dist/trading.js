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

/** Positions with live P&L from the latest quotes (unrealised = (LTP − average) × net quantity). */
export function livePositions(trading,quotes={}){
  return (trading?.positions||[]).map(p=>{
    const ltp=ltpOf(quotes,p.symbol),unrealized=p.netQty&&ltp!==null?(ltp-p.avgPrice)*p.netQty:0;
    return {...p,ltp,unrealized,pnl:(p.realizedToday||0)+unrealized};
  });
}
export function dayPnl(trading,quotes={}){return livePositions(trading,quotes).reduce((sum,p)=>sum+p.pnl,0)}

/** Top bar Paper switch, on every page and in every mode. In Live mode (server config) it is a fixed LIVE badge. */
export function paperToggle(trading){
  if(trading?.configured==='live'||trading?.mode==='live')return '<span class="paper-toggle live" title="Live mode is set in the server\'s configuration">LIVE</span>';
  const on=trading?.mode==='paper';
  return `<label class="paper-toggle ${on?'on':''}" title="${on?'Paper trading is on: switch off to return to Normal mode':'Switch on paper trading: simulated orders, nothing is sent to FYERS'}"><input type="checkbox" data-action="paper-toggle" ${on?'checked':''} aria-label="Paper trading"><span>Paper</span></label>`;
}

/** Top bar strip: `PAPER · P&L +₹1,240 · 2 open · ⏻` (⏻ is the kill switch). Hidden in Normal mode. */
export function tradeStrip(trading,quotes={}){
  if(!['paper','live'].includes(trading?.mode))return '';
  const pnl=dayPnl(trading,quotes),open=trading.openPositions||0,orders=trading.openOrders||0;
  const kill=`<button type="button" class="strip-kill-button ${trading.kill?'on':''}" data-action="trade-kill" data-value="${trading.kill?'off':'on'}" title="${trading.kill?'Kill switch is ON: new positions blocked. Click to turn it off':'Kill switch: click to cancel orders that add to positions and block new ones'}" aria-label="Kill switch ${trading.kill?'on':'off'}" aria-pressed="${!!trading.kill}">${POWER}${trading.kill?' KILL':''}</button>`;
  const limit=trading.lossLocked?'<b class="strip-kill" title="Daily loss limit reached">LOSS LIMIT</b>':'';
  return `<div class="trade-strip ${trading.mode}" data-trade-strip><a href="#/trades" class="trade-strip-link" title="Open Trades: today's P&amp;L (before charges), open positions and orders"><b class="trade-mode">${modeLabel(trading.mode)}</b><span>P&amp;L <b class="${tone(pnl)}" data-strip-pnl>${signed(pnl)}</b></span><span>${open} open${orders?` · ${orders} order${orders===1?'':'s'}`:''}</span>${limit}</a>${kill}</div>`;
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
  return {symbol,label:label||symbol,side:side==='SELL'?'SELL':'BUY',lots:'1',priceMode:side==='SELL'?'bid':'ask',price:'',stopLoss:'',target:'',
    product:'INTRADAY',clientId:newClientId(),spec:null,error:'',message:'',sending:false,confirming:false,source};
}
export const renewTicketId=ticket=>{ticket.clientId=newClientId();return ticket};
export const roundTick=(price,tick=.05)=>Math.round(Math.round(price/tick)*tick*100)/100;
/** The limit price the ticket would send: the chosen quote side rounded to the tick, or what was typed. */
export function ticketPrice(ticket,quote){
  if(ticket.priceMode==='manual')return Number(ticket.price);
  const value=Number(quote?.[ticket.priceMode]);
  return value>0?roundTick(value,ticket.spec?.tick||.05):NaN;
}
/** Quantity, approximate margin, and the risk and reward to the stop-loss and target. */
export function ticketPreview(ticket,quote,spot){
  const lot=ticket.spec?.lot,lots=Number(ticket.lots),qty=lot&&Number.isInteger(lots)&&lots>0?lots*lot:NaN;
  const price=ticketPrice(ticket,quote),buy=ticket.side==='BUY',option=/(CE|PE)$/.test(ticket.symbol||'');
  const margin=!(price>0)||!(qty>0)?NaN:option&&buy?price*qty:(option&&spot>0?spot:price)*qty*SHORT_MARGIN_RATE;
  const stop=Number(ticket.stopLoss),target=Number(ticket.target),dir=buy?1:-1;
  return {qty,price,margin,approx:!(option&&buy),
    risk:stop>0&&price>0&&qty>0?(price-stop)*dir*qty:NaN,reward:target>0&&price>0&&qty>0?(target-price)*dir*qty:NaN};
}
export function ticketRequest(ticket,quote){
  const preview=ticketPreview(ticket,quote);
  const exits={...(Number(ticket.stopLoss)>0?{stopLoss:Number(ticket.stopLoss)}:{}),...(Number(ticket.target)>0?{target:Number(ticket.target)}:{})};
  return {clientId:ticket.clientId,symbol:ticket.symbol,side:ticket.side,type:'LIMIT',qty:preview.qty,limitPrice:preview.price,
    productType:ticket.product,...(Object.keys(exits).length?{exits}:{}),...(ticket.source?{tag:ticket.source}:{})};
}
/** Quantity, margin, risk and reward block (redrawn alone while typing, so the inputs keep focus). */
export function renderTicketPreview(ticket,{trading,quote,spot}){
  const preview=ticketPreview(ticket,quote,spot),spec=ticket.spec;
  const facts=[['Quantity',finite(preview.qty)?`${preview.qty.toLocaleString('en-IN')} (${ticket.lots} × ${spec?.lot})`:'—'],
    [preview.approx?'Margin ≈':'Premium',rupees(preview.margin)],['Available',rupees(trading?.funds?.available)],
    ['Risk to stop',finite(preview.risk)?rupees(preview.risk):'—'],['Reward to target',finite(preview.reward)?rupees(preview.reward):'—'],
    ['R : R',finite(preview.risk)&&finite(preview.reward)&&preview.risk>0?`1 : ${(preview.reward/preview.risk).toFixed(2)}`:'—']];
  return `<div class="detail-grid ticket-preview">${facts.map(([label,value])=>`<div><span>${label}</span><b>${value}</b></div>`).join('')}</div>`;
}
export function renderTicket(ticket,{trading,quote,spot}){
  if(!ticket)return '';
  const live=trading?.mode==='live',preview=ticketPreview(ticket,quote,spot),spec=ticket.spec,buy=ticket.side==='BUY';
  const quoteCell=(key,label)=>`<button type="button" class="ticket-quote-cell ${ticket.priceMode===key?'active':''}" data-action="ticket-price-mode" data-value="${key}"><span>${label}</span><b data-ticket-quote="${key}">${num(Number(quote?.[key]))}</b></button>`;
  const maxLots=spec?.maxQty&&spec?.lot?Math.floor(spec.maxQty/spec.lot):null;
  const field=(name,label,value,extra='')=>`<label class="ticket-field"><span>${label}</span><input data-ticket-field="${name}" value="${esc(value)}" inputmode="decimal" autocomplete="off" ${extra}></label>`;
  const priceValue=ticket.priceMode==='manual'?ticket.price:finite(preview.price)?preview.price.toFixed(2):'';
  const rules=spec?`Lot ${spec.lot} · tick ₹${spec.tick} · max ${maxLots??'—'} lots per order${finite(spec.lower)&&finite(spec.upper)?` · band ₹${num(spec.lower)}–₹${num(spec.upper)}`:''}`:ticket.specError?esc(ticket.specError):'Loading contract details…';
  const verb=live?`Place LIVE ${ticket.side.toLowerCase()} order`:`${ticket.confirming?'Confirm':'Place'} ${ticket.side==='BUY'?'buy':'sell'} order`;
  const confirm=ticket.confirming?`<div class="ticket-confirm" role="alert">${ticket.side} ${finite(preview.qty)?preview.qty.toLocaleString('en-IN'):'—'} ${esc(ticket.label)} at ₹${num(preview.price)} limit, ${ticket.product}${Number(ticket.stopLoss)>0?` · stop ₹${num(Number(ticket.stopLoss))}`:''}${Number(ticket.target)>0?` · target ₹${num(Number(ticket.target))}`:''}. Click again to send.</div>`:'';
  return `<div class="drawer-backdrop" data-action="close-ticket"></div><aside class="detail-drawer order-ticket ${live?'live':'paper'} ${buy?'buy':'sell'}" role="dialog" aria-modal="true" aria-label="Order ticket"><div class="drawer-head"><div><span class="eyebrow">ORDER TICKET · ${modeLabel(trading?.mode)}</span><h2>${esc(ticket.label)}</h2><p>${rules}</p></div><button type="button" class="icon-button" data-action="close-ticket" aria-label="Close order ticket">✕</button></div>
<div class="ticket-sides segmented"><button type="button" data-action="ticket-side" data-value="BUY" class="${buy?'active buy':''}" aria-pressed="${buy}">Buy</button><button type="button" data-action="ticket-side" data-value="SELL" class="${!buy?'active sell':''}" aria-pressed="${!buy}">Sell</button></div>
<div class="ticket-quotes">${quoteCell('bid','Bid')}${quoteCell('ltp','LTP')}${quoteCell('ask','Ask')}</div>
<div class="ticket-grid">${field('lots','Lots',ticket.lots,`inputmode="numeric" ${maxLots?`title="At most ${maxLots} lots per order"`:''}`)}${field('price','Limit price ₹',priceValue,`title="Limit orders only; steps of ₹${spec?.tick||.05}"`)}${field('stopLoss','Stop-loss ₹',ticket.stopLoss,'placeholder="optional"')}${field('target','Target ₹',ticket.target,'placeholder="optional"')}</div>
<div class="ticket-product segmented"><button type="button" data-action="ticket-product" data-value="INTRADAY" class="${ticket.product==='INTRADAY'?'active':''}" title="Closed automatically from 15:20 IST">Intraday</button><button type="button" data-action="ticket-product" data-value="MARGIN" class="${ticket.product==='MARGIN'?'active':''}" title="Carried forward">Margin (carry)</button></div>
${renderTicketPreview(ticket,{trading,quote,spot})}
${ticket.error?`<p class="ticket-error" role="alert">${esc(ticket.error)}</p>`:''}${ticket.message?`<p class="ticket-message" role="status">${esc(ticket.message)}</p>`:''}${confirm}
<button type="button" class="primary-button ticket-send ${buy?'buy':'sell'}" data-action="ticket-send" ${ticket.sending||!spec?'disabled':''}>${ticket.sending?'Sending…':verb}</button>
<p class="drawer-note">${live?'Real money: this order goes to FYERS.':'Paper order: simulated locally from live ticks; nothing is sent to FYERS.'} A stop-loss or target becomes a stop-limit and a limit exit order (one cancels the other) once the entry fills. Margin for sells and futures is approximate (12% of the notional).</p></aside>`;
}

// Trades page -----------------------------------------------------------------------------------
const orderPrice=o=>o.type===4?`₹${num(o.limitPrice)} <small>trg ₹${num(o.stopPrice)}</small>`:`₹${num(o.limitPrice)}`;
function positionsTab(trading,quotes){
  const rows=livePositions(trading,quotes);
  if(!rows.length)return '<div class="mini-empty">No positions today. Open the order ticket from the B / S buttons on the Option Chain or Watchlist, "Trade" on the CE / PE charts, or "Trade this" on a Ready setup.</div>';
  const total=rows.reduce((sum,p)=>sum+p.pnl,0);
  const body=rows.map(p=>`<tr data-position="${esc(p.symbol)}|${esc(p.productType)}"><td><b>${esc(p.label)}</b><small>${esc(p.productType)}${p.expired?' · expired':''}</small></td><td class="${tone(p.netQty)}">${p.netQty}${p.lot?` <small>${Math.abs(p.netQty)/p.lot} lot${Math.abs(p.netQty)/p.lot===1?'':'s'}</small>`:''}</td><td>${p.netQty?`₹${num(p.avgPrice)}`:'—'}</td><td data-ltp>${p.ltp!==null?`₹${num(p.ltp)}`:'—'}</td><td class="${tone(p.unrealized)}" data-unrealized>${p.netQty?signed(p.unrealized,2):'—'}</td><td class="${tone(p.realizedToday)}">${signed(p.realizedToday,2)}</td><td class="${tone(p.pnl)}" data-pnl><b>${signed(p.pnl,2)}</b></td><td>${p.netQty?`<button type="button" class="small-button" data-action="trade-exit" data-symbol="${esc(p.symbol)}" data-product="${esc(p.productType)}">Exit</button>`:''}</td></tr>`).join('');
  return `<div class="trades-toolbar"><span>Today's P&amp;L <b class="${tone(total)}" data-total-pnl>${signed(total,2)}</b> <small>before charges</small></span><button type="button" class="small-button danger" data-action="trade-exit-all" ${rows.some(p=>p.netQty)?'':'disabled'}>Exit all</button></div><div class="trades-scroll"><table class="trades-table"><thead><tr><th>CONTRACT</th><th>NET QTY</th><th>AVG</th><th>LTP</th><th>UNREALISED</th><th>REALISED</th><th>P&amp;L</th><th></th></tr></thead><tbody>${body}</tbody></table></div><p class="panel-note">Exit places a limit order at the bid (long) or ask (short). Unrealised P&amp;L uses the live last price.</p>`;
}
function ordersTab(trading,edit){
  const orders=trading?.orders||[];
  if(!orders.length)return '<div class="mini-empty">No orders today.</div>';
  const open=orders.filter(o=>o.status===6).length;
  const body=orders.map(o=>{
    const editing=edit?.id===o.id,status=o.statusName||'pending';
    const actions=o.status===6?(editing?`<input class="order-edit" data-order-edit="price" value="${esc(edit.price)}" inputmode="decimal" aria-label="New limit price"><input class="order-edit qty" data-order-edit="qty" value="${esc(edit.qty)}" inputmode="numeric" aria-label="New quantity"><button type="button" class="small-button" data-action="order-save" data-id="${esc(o.id)}">Save</button><button type="button" class="small-button" data-action="order-edit-cancel">✕</button>`:`<button type="button" class="small-button" data-action="order-edit" data-id="${esc(o.id)}">Modify</button><button type="button" class="small-button" data-action="order-cancel" data-id="${esc(o.id)}">Cancel</button>`):'';
    return `<tr><td>${clock(o.placedAt)}</td><td><b>${esc(o.label||o.symbol)}</b><small>${esc(o.id)}${o.role?` · ${esc(o.role)}`:''}${o.tag?` · ${esc(o.tag)}`:''}</small></td><td class="${o.side===1?'positive':'negative'}">${SIDE[o.side]}</td><td>${o.type===4?'SL-L':'LIMIT'} <small>${esc(o.productType)}</small></td><td>${o.filledQty||0} / ${o.qty}</td><td>${orderPrice(o)}${finite(o.tradedPrice)?`<small>avg ₹${num(o.tradedPrice)}</small>`:''}</td><td><span class="order-status ${STATUS_TONE[status]||''}">${esc(status)}</span>${o.message?`<small>${esc(o.message)}</small>`:''}</td><td class="order-actions">${actions}</td></tr>`;
  }).join('');
  return `<div class="trades-toolbar"><span>${open} open order${open===1?'':'s'} · limit and stop-limit only · at most ${trading?.rateLimit||4} order actions a second</span><button type="button" class="small-button" data-action="order-cancel-all" ${open?'':'disabled'}>Cancel all</button></div>${edit?.error?`<p class="ticket-error">${esc(edit.error)}</p>`:''}<div class="trades-scroll"><table class="trades-table"><thead><tr><th>TIME</th><th>CONTRACT</th><th>SIDE</th><th>TYPE</th><th>FILLED</th><th>PRICE</th><th>STATUS</th><th></th></tr></thead><tbody>${body}</tbody></table></div>`;
}
function tradesTab(trades){
  if(!trades?.length)return '<div class="mini-empty">No trades yet.</div>';
  const day=t=>new Date(t.at*1000).toLocaleDateString('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short'});
  return `<div class="trades-scroll"><table class="trades-table"><thead><tr><th>DATE</th><th>TIME</th><th>CONTRACT</th><th>SIDE</th><th>QTY</th><th>PRICE</th><th>VALUE</th><th>ORDER</th></tr></thead><tbody>${trades.map(t=>`<tr><td>${day(t)}</td><td>${clock(t.at)}</td><td><b>${esc(t.label||t.symbol)}</b><small>${esc(t.productType)}</small></td><td class="${t.side===1?'positive':'negative'}">${SIDE[t.side]}</td><td>${t.qty}</td><td>₹${num(t.price)}</td><td>${rupees(t.qty*t.price)}</td><td><small>${esc(t.orderId)}</small></td></tr>`).join('')}</tbody></table></div>`;
}
function pnlTab(history,mode){
  if(!history)return '<div class="mini-empty">Loading P&amp;L history…</div>';
  if(history.error)return `<div class="mini-empty">P&amp;L history unavailable: ${esc(history.error)}</div>`;
  const days=history.days||[];
  if(!days.length)return '<div class="mini-empty">No closed trades yet.</div>';
  let running=0;const rows=days.map(d=>{running+=d.realized;return {...d,running}}).reverse();
  const wins=days.filter(d=>d.realized>0).length;
  return `<div class="trades-toolbar"><span>${days.length} trading day${days.length===1?'':'s'} · ${wins} green · total <b class="${tone(running)}">${signed(running,2)}</b> realised, before charges</span></div><div class="trades-scroll"><table class="trades-table"><thead><tr><th>DAY</th><th>REALISED</th><th>CUMULATIVE</th><th>TRADES</th><th>TURNOVER</th></tr></thead><tbody>${rows.map(d=>`<tr><td>${esc(d.date)}</td><td class="${tone(d.realized)}">${signed(d.realized,2)}</td><td class="${tone(d.running)}">${signed(d.running,2)}</td><td>${d.trades}</td><td>${rupees(d.turnover)}</td></tr>`).join('')}</tbody></table></div><p class="panel-note">${mode==='paper'?'Paper results are kept in their own log (.local/trading-paper.sqlite3) and never enter live history or the trade journal.':'Realised P&amp;L per day, before charges. Record trades with context in the Strategies journal.'}</p>`;
}
function riskTab(trading,riskDraft){
  const s={...(trading?.settings||{}),...(riskDraft||{})};
  const input=(key,label,help,step='1')=>`<label class="settings-row profile-strike-setting"><span><strong>${label}</strong><small>${help}</small></span><input type="number" min="0" step="${step}" data-risk-field="${key}" value="${esc(s[key]??'')}" aria-label="${label}"></label>`;
  return `<div class="risk-grid"><section class="kill-card ${trading?.kill?'on':''}"><div><span class="eyebrow">KILL SWITCH</span><h3>${trading?.kill?'On: new positions are blocked':'Off'}</h3><p>Turning it on cancels every open order that would add to a position and refuses new ones. Orders that reduce a position, and working stop-loss and target exits, stay allowed so you can still flatten.</p></div><button type="button" class="kill-button ${trading?.kill?'on':''}" data-action="trade-kill" data-value="${trading?.kill?'off':'on'}">${POWER} ${trading?.kill?'Turn off':'Turn on'}</button></section>
<section class="risk-form">${input('maxDailyLoss','Maximum loss per day (₹)','Realised plus open loss today. When reached, only orders that reduce a position are allowed for the rest of the day.','500')}${input('maxLotsPerOrder','Maximum lots per order','Also capped by the exchange maximum quantity per order.')}${input('maxOpenPositions','Maximum open positions','Contracts with a non-zero net quantity; exits are always allowed.')}${input('capital','Paper capital (₹)','Starting funds for the paper account; realised P&L is added.','10000')}${input('slippageTicks','Paper slippage (ticks)','Makes each paper fill this many ticks worse, never past the limit.')}<label class="settings-row"><input type="checkbox" data-risk-field="confirm" ${s.confirm!==false?'checked':''}><span><strong>Confirm each order</strong><small>The ticket asks for a second click before sending.</small></span></label><div class="risk-actions"><button type="button" class="primary-button" data-action="trade-risk-save">Save limits</button>${trading?.lossLocked?'<span class="order-status rejected">Daily loss limit reached</span>':''}</div></section></div><p class="panel-note">Always on: at most ${trading?.rateLimit||4} order actions a second (well below the exchange's 10), a unique ID on every order so a double-click or retry never sends it twice, and an order log that is only ever added to. INTRADAY positions are closed from 15:20 IST; unfilled day orders expire at the close.</p>`;
}
export function renderTradesPage({trading,quotes={},tab='positions',history=null,header='',notice='',edit=null,riskDraft=null}){
  const mode=trading?.mode||'none',configured=trading?.configured;
  const toggle=configured==='live'?'<span class="badge red"><i></i>LIVE (server config)</span>':`<div class="segmented trade-mode-toggle" role="group" aria-label="Trading mode"><button type="button" data-action="trade-mode" data-value="none" class="${mode==='none'?'active':''}" aria-pressed="${mode==='none'}">Normal</button><button type="button" data-action="trade-mode" data-value="paper" class="${mode==='paper'?'active paper':''}" aria-pressed="${mode==='paper'}">Paper</button><button type="button" disabled title="Live mode is set only in the server's configuration (Stage 2), never from this page">Live</button></div>`;
  const note=notice?`<p class="ticket-error" role="alert">${esc(notice)}</p>`:'';
  if(mode==='none')return `<div class="detail-page trades-page">${header}<div class="trades-mode-row">${toggle}</div>${note}<section class="panel trades-intro"><h2>Trading is off (Normal mode)</h2><p>The terminal looks as before: no order buttons and no trading strip; only the Paper switch in the top bar. Switch to <b>Paper</b> to practise with simulated orders filled from the live FYERS ticks. Paper orders follow FYERS' rules: limit orders only, whole lots, ₹0.05 steps, the exchange's maximum quantity per order and price bands, and your risk limits. Nothing is sent to FYERS.</p></section></div>`;
  const panel=tab==='orders'?ordersTab(trading,edit):tab==='tradebook'?tradesTab(history?.trades||trading?.trades):tab==='pnl'?pnlTab(history,mode):tab==='risk'?riskTab(trading,riskDraft):positionsTab(trading,quotes);
  const funds=trading?.funds||{};
  const summary=`<div class="summary-strip trades-summary"><div><span>MODE</span><b class="trade-mode-text ${mode}">${modeLabel(mode)}</b><small>${trading.kill?'Kill switch on':trading.lossLocked?'Loss limit reached':'Trading allowed'}</small></div><div><span>TODAY'S P&amp;L</span><b class="${tone(dayPnl(trading,quotes))}" data-summary-pnl>${signed(dayPnl(trading,quotes),2)}</b><small>Before charges</small></div><div><span>OPEN</span><b>${trading.openPositions||0} positions</b><small>${trading.openOrders||0} open orders</small></div><div><span>AVAILABLE</span><b>${rupees(funds.available)}</b><small>Used ≈ ${rupees(funds.used)} of ${rupees((funds.capital||0)+(funds.realized||0))}</small></div></div>`;
  return `<div class="detail-page trades-page">${header}<div class="trades-mode-row">${toggle}</div>${note}${summary}<section class="panel trades-panel"><div class="tab-bar">${TRADE_TABS.map(([value,label])=>`<button type="button" data-action="trades-tab" data-value="${value}" class="${tab===value?'active':''}">${label}${value==='orders'&&trading.openOrders?` (${trading.openOrders})`:''}</button>`).join('')}</div><div class="trades-body">${panel}</div></section></div>`;
}
