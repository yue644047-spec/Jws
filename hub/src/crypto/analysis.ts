import { COINS } from './types.ts';
import type { Candle, Coin, Evidence, Forecast, IntelligenceSnapshot, News, Observation, Outlook, Positioning, Report, Review, SourceStatus } from './types.ts';
import { DAY, HOUR, MACROS, hash } from './sources.ts';
import { technicalAnalysis } from './technical.ts';
import { weightPreview } from './weights.ts';
const average=(values:number[])=>values.reduce((a,b)=>a+b,0)/values.length;
const pct=(a:number,b:number)=>(a/b-1)*100;
export const BIAS_LABEL={bullish:'趋势条件偏强',bearish:'趋势条件偏弱',mixed:'多空条件分歧',insufficient:'资料不足，暂不判断'};
export const HORIZONS=[{days:1,flatBand:1},{days:3,flatBand:2.5},{days:7,flatBand:5},{days:30,flatBand:10}];
function hourlyIndicators(input:Candle[],now:number):NonNullable<Outlook['hourly']>{
  const rows=[...new Map(input.filter(row=>row.closeAt<=now&&row.closeAt===row.at+HOUR&&row.at%HOUR===0&&Number.isFinite(row.close)&&row.close>0).map(row=>[row.at,row])).values()].sort((a,b)=>a.at-b.at);
  let start=rows.length-1;while(start>0&&rows[start].at-rows[start-1].at===HOUR)start--;
  const run=rows.slice(Math.max(0,start)),last=run.at(-1),enough=run.length>=25;
  const fresh=!!last&&enough&&now-last.closeAt<=2*HOUR;
  let rsi14:number|null=null;
  if(enough){let gain=0,loss=0;for(let i=1;i<=14;i++){const delta=run[i].close-run[i-1].close;gain+=Math.max(0,delta);loss+=Math.max(0,-delta);}gain/=14;loss/=14;
    for(let i=15;i<run.length;i++){const delta=run[i].close-run[i-1].close;gain=(gain*13+Math.max(0,delta))/14;loss=(loss*13+Math.max(0,-delta))/14;}
    rsi14=gain===0&&loss===0?50:loss===0?100:gain===0?0:100-100/(1+gain/loss);
  }
  let volumeRatio24h:number|null=null;
  const volumes=run.slice(-48).map(row=>row.volume);
  if(volumes.length===48&&volumes.every(value=>typeof value==='number'&&Number.isFinite(value)&&value>=0)){
    const previous=(volumes.slice(0,24) as number[]).reduce((sum,n)=>sum+n,0),current=(volumes.slice(24) as number[]).reduce((sum,n)=>sum+n,0);if(previous>0)volumeRatio24h=current/previous;
  }
  const last25=run.slice(-25);
  const volatility24h=enough?Math.sqrt(last25.slice(1).reduce((sum,row,i)=>sum+Math.log(row.close/last25[i].close)**2,0))*100:null;
  return{asOf:last?.closeAt??null,close:last?.close??null,return24h:enough?pct(last!.close,run.at(-25)!.close):null,ma6:enough?average(run.slice(-6).map(row=>row.close)):null,ma24:enough?average(run.slice(-24).map(row=>row.close)):null,rsi14,volatility24h,volumeRatio24h,fresh};
}
export function analyze(input:{at:number;candles:Partial<Record<Coin,Candle[]>>;hourly?:Partial<Record<Coin,Candle[]>>;fourHourly?:Partial<Record<Coin,Candle[]>>;positioning?:Partial<Record<Coin,Positioning>>;intelligence?:IntelligenceSnapshot;spots?:Partial<Record<Coin,{price:number;at:number}>>;series:Record<string,Observation[]>;news:News[];sources:SourceStatus[]}):Report {
  const {at,candles,series,news,sources}=input;
  const evidence:Evidence[]=[];
  const macro=MACROS.map(spec=>{
    const rows=series[spec.id]??[], latest=rows.at(-1), old=rows.at(-6);
    const stale=!latest||at-Date.parse(latest.date+'T00:00:00Z')>spec.maxAgeDays*DAY;
    const change5=latest&&old?(spec.rate?latest.value-old.value:pct(latest.value,old.value)):null;
    const url='https://fred.stlouisfed.org/series/'+spec.id;
    if(latest)evidence.push({id:'macro-'+spec.id,title:spec.name,url,at:Date.parse(latest.date+'T00:00:00Z'),kind:'macro',text:latest.date+'：'+latest.value+(spec.rate?'%；近五个有效观测变化 ':'；近五个有效观测变化 ')+(change5===null?'资料不足':change5.toFixed(2)+(spec.rate?' 个百分点':'%'))+(stale?'；数据已过期':'')});
    return{id:spec.id,name:spec.name,date:latest?.date??null,value:latest?.value??null,change5,stale,url};
  });
  const recent=news.filter(row=>{const time=row.publishedAt??row.updatedAt;return typeof time==='number'&&Number.isFinite(time)&&time<=at&&at-time<=14*DAY;});
  const freshNews=recent.filter(row=>at-(row.publishedAt??row.updatedAt!)<=3*DAY);
  const international=(n:News)=>n.sourceIds.some(id=>['bbc-world','bbc-business','dw-world','aljazeera'].includes(id));
  const preferred=[...freshNews.filter(row=>row.type==='official').slice(0,6),...freshNews.filter(international).slice(0,8),...COINS.flatMap(c=>freshNews.filter(row=>row.coins.includes(c)&&!international(row)&&row.type==='media').slice(0,2)),...freshNews.filter(row=>row.type==='project').slice(0,4),...freshNews,...recent.filter(row=>row.type==='official').slice(0,6),...recent];
  const context=[...new Map(preferred.map(row=>[row.id,row])).values()].slice(0,24);
  for(const row of context){const zh=row.chinese&&['translated','original-zh'].includes(row.chinese.status)?row.chinese:null;evidence.push({id:row.id,title:zh?.title??row.title,text:(zh?.excerpt??row.excerpt)+(row.publishedAt===null?'（来源未提供发布时间，仅作背景）':''),url:row.url,at:row.publishedAt,kind:'news',sourceType:row.type,coins:row.coins});}
  const outlooks:Outlook[]=COINS.map(coin=>{
    const rows=candles[coin]??[], last=rows.at(-1);
    const window=rows.slice(-61), contiguous=window.every((row,i)=>!i||row.at-window[i-1].at===DAY);
    const fresh=!!last&&at-last.closeAt<=2*DAY;
    const enough=rows.length>=61&&contiguous;
    const ma20=enough?average(rows.slice(-20).map(x=>x.close)):null,ma60=enough?average(rows.slice(-60).map(x=>x.close)):null;
    const return7d=enough?pct(last!.close,rows.at(-8)!.close):null,return30d=enough?pct(last!.close,rows.at(-31)!.close):null;
    const reasons:Outlook['reasons']=[]; let score=0;
    const add=(text:string,evidenceIds:string[],weight:number)=>{reasons.push({text,evidenceIds});score+=weight;};
    const priceId='price-'+coin;
    const hourly=hourlyIndicators(input.hourly?.[coin]??[],at);
    const technical=technicalAnalysis(input.hourly?.[coin]??[],rows,at,input.fourHourly?.[coin]),positioning=input.positioning?.[coin];
    if(technical.frames.some(f=>f.close!==null))evidence.push({id:'structure-'+coin,title:coin+' 多周期结构与关键价位',url:'https://www.okx.com/trade-spot/'+coin.toLowerCase()+'-usdt',at:technical.frames[0].at,kind:'price',text:technical.reason+'；'+technical.frames.map(f=>f.period+'：'+(f.fresh?'有效':'不足或过期')+'，方向'+f.direction+'，EMA12/26 '+f.ema12+'/'+f.ema26+'，MACD/信号 '+f.macd+'/'+f.signal+'，RSI14 '+f.rsi14+'，ATR14 '+f.atr14+'，前20根支撑/压力 '+f.support+'/'+f.resistance).join('；')});
    if(positioning)evidence.push({id:'positioning-'+coin,title:coin+' 永续资金费率与持仓',url:'https://www.okx.com/trade-swap/'+coin.toLowerCase()+'-usdt-swap',at:positioning.openInterestAt??positioning.fundingAt??null,kind:'price',text:'资金费率 '+(positioning.fundingRate===undefined?'缺失':(positioning.fundingRate*100).toFixed(5)+'%')+'；未平仓名义金额 '+(positioning.openInterestUsd??'缺失')+' 美元；较上次快照变化 '+(positioning.openInterestChangePct?.toFixed(2)??'尚无可比样本')+'%；不是买卖方向或爆仓数据'});
    if(hourly.close!==null)evidence.push({id:'hourly-'+coin,title:coin+' 已收盘小时线技术指标',url:'https://www.okx.com/trade-spot/'+coin.toLowerCase()+'-usdt',at:hourly.asOf,kind:'price',text:'小时收盘 '+hourly.close+' USDT；过去24小时变化 '+(hourly.return24h?.toFixed(2)??'不足')+'%；小时MA6 '+(hourly.ma6?.toFixed(2)??'不足')+'；小时MA24 '+(hourly.ma24?.toFixed(2)??'不足')+'；RSI14 '+(hourly.rsi14?.toFixed(2)??'不足')+'；过去24小时实现波动率 '+(hourly.volatility24h?.toFixed(2)??'不足')+'%；24小时量比 '+(hourly.volumeRatio24h?.toFixed(2)??'不足')+(hourly.fresh?'':'；小时线不足、间断或过期，不能据此发布1天预测')});
    const spot=input.spots?.[coin];if(spot)evidence.push({id:'spot-'+coin,title:coin+' 预测起点现价',url:'https://www.okx.com/trade-spot/'+coin.toLowerCase()+'-usdt',at:spot.at,kind:'price',text:'预测参考现价 '+spot.price+' USDT；采样时间 '+new Date(spot.at).toISOString()+'。不是过去日线收盘价。'});
    if(last)evidence.push({id:priceId,title:coin+' 已收盘 UTC 日线',url:'https://www.okx.com/trade-spot/'+coin.toLowerCase()+'-usdt',at:last.closeAt,kind:'price',text:'收盘 '+last.close+' USDT；MA20 '+(ma20?.toFixed(2)??'不足')+'；MA60 '+(ma60?.toFixed(2)??'不足')+'；七日变化 '+(return7d?.toFixed(2)??'不足')+'%；三十日变化 '+(return30d?.toFixed(2)??'不足')+'%'});
    if(fresh&&enough){
      add(last!.close>=ma20!?'收盘保持在 20 日均线上方':'收盘低于 20 日均线',[priceId],last!.close>=ma20!?1:-1);
      add(ma20!>=ma60!?'20 日均线高于或等于 60 日均线':'20 日均线低于 60 日均线',[priceId],ma20!>=ma60!?1:-1);
      if(Math.abs(return30d!)>3)add('三十日收盘变化 '+return30d!.toFixed(2)+'%',[priceId],return30d!>0?1:-1);
    } else add(!last?'日线来源不可用':!fresh?'日线已过期，停止方向判断':'连续日线不足，停止方向判断',last?[priceId]:[],0);
    const valid=macro.filter(x=>!x.stale&&x.change5!==null);
    const equities=valid.filter(x=>['SP500','NASDAQCOM'].includes(x.id));
    if(equities.length===2){const direction=equities.every(x=>x.change5!>0)?1:equities.every(x=>x.change5!<0)?-1:0;
      add(direction>0?'两项美股指数近五个观测同向走强':direction<0?'两项美股指数近五个观测同向走弱':'美股指数方向分歧',equities.map(x=>'macro-'+x.id),direction);
    }
    for(const row of valid.filter(x=>['DGS10','DTWEXBGS'].includes(x.id))){
      const threshold=row.id==='DGS10'?.1:.5; const weight=Math.abs(row.change5!)+1e-9>=threshold?(row.change5!>0?-1:1):0;
      add(row.name+'近五个观测'+(row.change5!>=0?'上升':'下降')+'，'+(weight<0?'按规则计入风险资产逆风':weight>0?'按规则计入风险资产顺风':'变化未达到本规则门槛'),['macro-'+row.id],weight);
    }
    const bias=!fresh||!enough?'insufficient':score>=2?'bullish':score<=-2?'bearish':'mixed';
    const quality=!fresh?'stale':!enough||valid.length<4?'partial':'complete';
    return{coin,bias,score,asOf:last?.closeAt??null,close:last?.close??null,spot:input.spots?.[coin]?.price??null,spotAt:input.spots?.[coin]?.at??null,ma20,ma60,return7d,return30d,quality,reasons,hourly,technical,positioning,
      bullish:[],bearish:[],modelSummary:null,predictions:([1] as const).map(days=>({days,direction:'insufficient' as const,confidence:'low' as const,thesis:'尚未生成本轮1天模型走向预测',trigger:'等待技术面、消息面与复盘反馈综合判断',invalidation:'现价或小时线不足时暂停预测',risks:['模型不可用或数据不完整'],evidenceIds:hourly.close!==null?['hourly-'+coin]:last?[priceId]:[],basis:'unavailable' as const})),scenarios: [
        {name:'上行情景',trigger:'连续收盘保持在 MA20 上方、MA20 高于 MA60，且美股与流动性条件共同改善。',invalidation:'收盘跌回 MA20 下方，或政策与宏观证据转向。'},
        {name:'下行情景',trigger:'收盘跌破 MA20 且 MA20 低于 MA60，同时美股走弱或美元、利率逆风增加。',invalidation:'收盘重回 MA20 上方，并有宏观条件改善支持。'},
        {name:'震荡情景',trigger:'价格趋势与宏观信号分歧，或关键政策事件方向尚待证据确认。',invalidation:'价格与宏观条件形成同向证据；资料过期时暂停判断。'}]};
  });
  const {news:_news,busy:_busy,...intelligence}=input.intelligence??{};
  const report:Report={version:1,id:hash(String(at)+JSON.stringify(evidence)),at,mode:'rules',sources,evidence,news:context,outlooks,macro,stages:[],modelError:'',horizons:HORIZONS,...(input.intelligence?{intelligence:intelligence as Report['intelligence']}:{})};
  for(const out of report.outlooks)out.weightPreview=weightPreview(out.coin,report);return report;
}
export function reviewReports(reports:Forecast[], candles:Partial<Record<Coin,Candle[]>>, existing:Review[], now:number,hourly:Partial<Record<Coin,Candle[]>>={}):Review[]{
  const rows=[...existing], seen=new Set(rows.map(x=>x.reportId+':'+x.coin+':'+x.days));
  for(const report of reports)for(const outlook of report.outlooks)for(const horizon of report.horizons){
    const key=report.id+':'+outlook.coin+':'+horizon.days,targetAt=report.at+horizon.days*DAY;
    const prediction=outlook.predictions?.find(p=>p.days===horizon.days);
    if(seen.has(key)||targetAt>now||!outlook.close||(outlook.predictions?(!prediction||prediction.basis!=='model'||prediction.direction==='insufficient'):outlook.bias==='insufficient'))continue;
    const candidates=horizon.days===1?(hourly[outlook.coin]??[]):(candles[outlook.coin]??[]),tolerance=horizon.days===1?HOUR:DAY;
    const end=candidates.filter(x=>Number.isFinite(x.close)&&x.close>0&&x.closeAt>=targetAt&&x.closeAt<=now&&x.closeAt-targetAt<=tolerance&&(horizon.days!==1||(x.closeAt===x.at+HOUR&&x.at%HOUR===0))).sort((a,b)=>a.closeAt-b.closeAt)[0];
    if(!end)continue;
    const change=pct(end.close,outlook.close),outcome=change>horizon.flatBand?'up':change< -horizon.flatBand?'down':'flat';
    const matched=prediction?(prediction.direction==='range'?outcome==='flat':prediction.direction===outcome):(outlook.bias==='mixed'?null:outlook.bias==='bullish'?outcome==='up':outcome==='down');
    rows.push({reportId:report.id,coin:outlook.coin,days:horizon.days,targetAt,evaluatedAt:now,priceAt:end.closeAt,start:outlook.close,end:end.close,change,bias:outlook.bias,outcome,matched,predictionDirection:prediction?.direction,basis:prediction?'model':'legacy-rules',dailyKey:report.dailyKey,primary:report.primary});seen.add(key);
  }
  return rows;
}
