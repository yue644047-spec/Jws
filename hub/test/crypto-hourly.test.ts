import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze, HORIZONS, reviewReports } from '../src/crypto/analysis.ts';
import { DAY, HOUR, hourlyUrl, parseCandles, parseHourlyCandles } from '../src/crypto/sources.ts';
import type { Candle, Forecast, News } from '../src/crypto/types.ts';

const now=Date.parse('2026-11-22T12:30:00Z');
function hours(count=72,step=1,clock=now):Candle[]{
  const lastClose=Math.floor(clock/HOUR)*HOUR;
  return Array.from({length:count},(_,i)=>{const at=lastClose-(count-i)*HOUR,close=100+i*step;return{at,closeAt:at+HOUR,open:close,high:close+1,low:close-1,close,volume:i>=count-24?2:1};});
}
function payload(rows:Candle[]){return JSON.stringify({code:'0',data:rows.map(r=>[String(r.at),String(r.open),String(r.high),String(r.low),String(r.close),String(r.volume??0),'1','1','1']).reverse()});}
function report(hourly:Candle[]){return analyze({at:now,candles:{},hourly:{BTC:hourly},spots:{BTC:{price:172,at:now}},series:{},news:[],sources:[]});}

test('小时线只接受已完成的1小时K线，不能误用日线周期',()=>{
  const data=JSON.parse(payload(hours()));
  data.data.unshift([String(Math.floor(now/HOUR)*HOUR),'200','201','199','200','10','1','1','0']);
  data.data.push([String(Math.floor(now/HOUR)*HOUR+HOUR),'200','201','199','200','10','1','1','1']);
  const parsed=parseHourlyCandles(JSON.stringify(data),now);assert.equal(parsed.length,72);assert.ok(parsed.every(r=>r.closeAt-r.at===HOUR&&r.closeAt<=now));assert.ok(parsed.some(r=>r.volume===2));
  const fourHourRows=hours(48,1).filter(r=>r.at%(4*HOUR)===0).map(r=>({...r,closeAt:r.at+4*HOUR}));assert.ok(parseCandles(payload(fourHourRows),now,4*HOUR).every(r=>r.closeAt-r.at===4*HOUR));assert.throws(()=>parseCandles(payload(hours()),now,12345),/不支持/);
  assert.ok(hourlyUrl('BTC').includes('bar=1H'));assert.ok(hourlyUrl('BTC').includes('limit=100'));assert.equal(parseCandles(payload(hours()),now).length<parsed.length,true);
});

test('缺失、负数和null成交量保持未知，实际零成交量保留',()=>{
  const raw=JSON.parse(payload(hours(4)));raw.data[0][5]=null;raw.data[1][5]='-1';raw.data[2][5]='';raw.data[3][5]='0';
  const rows=parseHourlyCandles(JSON.stringify(raw),now);assert.equal(rows.filter(r=>r.volume!==undefined).length,1);assert.equal(rows[0].volume,0);
});

test('1天技术证据包含24小时动量、短均线、RSI、波动率与量比',()=>{
  const r=report(hours()),technical=r.outlooks[0].hourly!;
  assert.deepEqual(HORIZONS,[{days:1,flatBand:1},{days:3,flatBand:2.5},{days:7,flatBand:5},{days:30,flatBand:10}]);assert.equal(technical.fresh,true);assert.equal(technical.close,171);
  assert.ok(Math.abs(technical.return24h!-(171/147-1)*100)<1e-9);assert.equal(technical.ma6,168.5);assert.equal(technical.ma24,159.5);assert.equal(technical.rsi14,100);assert.equal(technical.volumeRatio24h,2);assert.ok(technical.volatility24h!>0);
  assert.ok(r.evidence.some(e=>e.id==='hourly-BTC'&&e.text.includes('过去24小时')));assert.deepEqual(r.outlooks[0].predictions!.map(p=>p.days),[1]);
});

test('RSI处理持续下跌与无变化，未知量比不制造无限值',()=>{
  assert.equal(report(hours(48,-.5)).outlooks[0].hourly!.rsi14,0);
  const flat=hours(48,0).map(row=>({...row,volume:0})),t=report(flat).outlooks[0].hourly!;assert.equal(t.rsi14,50);assert.equal(t.return24h,0);assert.equal(t.volatility24h,0);assert.equal(t.volumeRatio24h,null);
});

test('小时线缺口、数据不足和过期不能标为可用，未来价格不参与技术计算',()=>{
  const all=hours(),gap=all.filter((_,i)=>i!==60);
  assert.equal(report(gap).outlooks[0].hourly!.fresh,false);assert.equal(report(hours(24)).outlooks[0].hourly!.fresh,false);assert.equal(report(hours(72,1,now-3*HOUR)).outlooks[0].hourly!.fresh,false);
  const future={...all.at(-1)!,at:Math.floor(now/HOUR)*HOUR,closeAt:Math.floor(now/HOUR)*HOUR+HOUR,close:10000};
  assert.deepEqual(report([...all,future]).outlooks[0].hourly,report(all).outlooks[0].hourly);
});

test('当日消息优先于旧背景，排除未来发布时间并保存来源类别',()=>{
  function news(id:string,at:number,type:News['type']):News{return{id,title:'宏观消息'+id,excerpt:'公开摘要',url:'https://example.com/'+id,sourceIds:[id],publishers:['公开来源'],type,publishedAt:at,observedAt:now,topics:['选举与政策'],coins:['BTC']};}
  const old=Array.from({length:30},(_,i)=>news('old-'+i,now-10*DAY,'official')),fresh=news('fresh',now-HOUR,'media'),future=news('future',now+HOUR,'official');
  const r=analyze({at:now,candles:{},series:{},news:[...old,fresh,future],sources:[]});
  assert.ok(r.news.some(row=>row.id==='fresh'));assert.ok(!r.news.some(row=>row.id==='future'));assert.equal(r.evidence.find(row=>row.id==='fresh')!.sourceType,'media');assert.deepEqual(r.evidence.find(row=>row.id==='fresh')!.coins,['BTC']);
});

function dailyForecast():Forecast{return{id:'primary-report',at:now,primary:true,dailyKey:'2026-11-22',outlooks:[{coin:'BTC',bias:'bearish',close:100,predictions:[{days:1,direction:'up',basis:'model'}]}],horizons:[{days:1,flatBand:1}]};}
function outcome(closeAt:number,close=102):Candle{return{at:closeAt-HOUR,closeAt,open:close,high:close,low:close,close};}

test('1天复盘仅用目标后首个完成小时收盘，保留实际时间和每日样本身份',()=>{
  const f=dailyForecast(),target=f.at+DAY,next=Math.ceil(target/HOUR)*HOUR;
  assert.equal(reviewReports([f],{},[],next-1,{BTC:[outcome(next)]}).length,0,'尚未闭合的目标小时不能提前评分');
  const rows=reviewReports([f],{},[],next+HOUR,{BTC:[outcome(next+HOUR,110),outcome(next)]});
  assert.equal(rows.length,1);assert.equal(rows[0].priceAt,next);assert.equal(rows[0].targetAt,target);assert.equal(rows[0].matched,true);assert.equal(rows[0].dailyKey,'2026-11-22');assert.equal(rows[0].primary,true);assert.equal(rows[0].basis,'model');
  assert.deepEqual(reviewReports([f],{},rows,next+2*HOUR,{BTC:[outcome(next,50)]}),rows,'首次评估不可被后续数据覆盖');
});

test('1天缺少对应小时价格时继续等待，不拿日收盘或更晚价格替代',()=>{
  const f=dailyForecast(),target=f.at+DAY,next=Math.ceil(target/HOUR)*HOUR;
  const daily={at:Math.floor(target/DAY)*DAY,closeAt:Math.floor(target/DAY)*DAY+DAY,open:100,high:105,low:95,close:103};
  assert.equal(reviewReports([f],{BTC:[daily]},[],target+2*DAY).length,0);
  assert.equal(reviewReports([f],{},[],target+3*HOUR,{BTC:[outcome(next+HOUR)]}).length,0,'超过目标一小时的价格不能取代缺失记录');
  assert.equal(reviewReports([f],{},[],target+2*DAY,{BTC:[daily]}).length,0,'放进小时数据参数的日K线也不能被误用');
});

test('原7天/30天模型历史仍按原日线与原门槛复盘',()=>{
  const f:Forecast={id:'legacy-model',at:now,outlooks:[{coin:'BTC',bias:'bullish',close:100,predictions:[{days:7,direction:'range',basis:'model'}]}],horizons:[{days:7,flatBand:3}]};
  const next=Math.ceil((now+7*DAY)/DAY)*DAY,bar={at:next-DAY,closeAt:next,open:102,high:102,low:102,close:102};
  const rows=reviewReports([f],{BTC:[bar]},[],next);assert.equal(rows.length,1);assert.equal(rows[0].days,7);assert.equal(rows[0].matched,true);assert.equal(rows[0].primary,undefined);
});
