import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyze } from '../src/crypto/analysis.ts';
import { technicalAnalysis, fourHourBars } from '../src/crypto/technical.ts';
import { parseFunding, parseInterest } from '../src/crypto/positioning.ts';
import { dynamicWeights } from '../src/crypto/weights.ts';
import { validatePredictions } from '../src/crypto/model.ts';
import { updateGlobalEvents } from '../src/crypto/events.ts';
import { DAY, HOUR } from '../src/crypto/sources.ts';
import type { Candle, FactorAnalysis, News, Report } from '../src/crypto/types.ts';
const now=Date.parse('2026-11-23T12:00Z');
function bars(period=HOUR,count=120,flat=false):Candle[]{const last=Math.floor(now/period)*period;return Array.from({length:count},(_,i)=>{const at=last-(count-i)*period,close=flat?100:100+i*.1;return{at,closeAt:at+period,open:close,close,high:close+.2,low:close-.2,volume:i===count-1?30:10};});}
function report():Report{const n:News={id:'war-news',title:'Iran launches missile attacks',excerpt:'Published report',url:'https://example.com/war',sourceIds:['bbc-world'],publishers:['BBC 国际'],type:'media',publishedAt:now-60000,observedAt:now,coins:['BTC','ETH','ZEC'],topics:['地缘冲突']};const events=updateGlobalEvents([],[n],now).events;return analyze({at:now,candles:{BTC:bars(DAY),ETH:bars(DAY,120,true)},hourly:{BTC:bars(),ETH:bars(HOUR,120,true)},fourHourly:{BTC:bars(4*HOUR),ETH:bars(4*HOUR,120,true)},spots:{BTC:{price:112,at:now},ETH:{price:100,at:now}},series:{},news:[n],sources:[],intelligence:{at:now,busy:false,newsIntervalMs:300000,calendarIntervalMs:21600000,sources:[],events,calendar:[],news:[n],error:''}});}
function factors():FactorAnalysis{return{technical:{direction:'up',reason:'多周期技术支持',evidenceIds:['hourly-BTC']},news:{direction:'down',impact:'major',reason:'重大冲击但仍需核验',evidenceIds:['war-news'],surprise:'high',pricedIn:'low'},weights:{news:60,technical:40},fusionReason:'综合对照技术和消息'};}

test('多周期MACD、ATR和前20根关键价位使用已完成K线；未来极值不能污染支撑压力',()=>{
  const hours=bars(),r=technicalAnalysis(hours,bars(DAY),now,bars(4*HOUR));assert.equal(r.frames.length,3);assert.ok(r.frames.every(f=>f.fresh&&f.ema12!==null&&f.ema26!==null&&f.macd!==null&&f.signal!==null&&f.atr14!==null));assert.equal(r.regime,'trend');assert.equal(r.agreement,1);assert.equal(r.frames[0].resistance,Math.max(...hours.slice(-21,-1).map(c=>c.high)));
  const future={...hours.at(-1)!,at:now,closeAt:now+HOUR,high:9999,close:9999};assert.deepEqual(technicalAnalysis([...hours,future],bars(DAY),now,bars(4*HOUR)),r);
});
test('4小时聚合仅接受四根连续已闭合小时线；缺口与样本不足明确降级',()=>{
  const h=bars(HOUR,120);assert.equal(fourHourBars(h,now).length,30);assert.equal(fourHourBars(h.filter((_,i)=>i!==5),now).length<30,true);
  assert.equal(technicalAnalysis(h.slice(-10),[],now).regime,'insufficient');assert.equal(technicalAnalysis(h.slice(0,-10),bars(DAY),now).frames[0].fresh,false);
});
test('动态权重随消息衰减、价格消化和市场阶段变化，不被固定在60/40或70/30',()=>{
  const r=report(),f=factors(),fresh=dynamicWeights(f,'BTC',r);assert.ok(fresh.weights.news>60);assert.equal(fresh.weights.news+fresh.weights.technical,100);
  const aged=structuredClone(r);aged.evidence.find(e=>e.id==='war-news')!.at=now-60*HOUR;assert.ok(dynamicWeights(f,'BTC',aged).weights.news<fresh.weights.news);
  const priced=structuredClone(f);priced.news.pricedIn='high';assert.ok(dynamicWeights(priced,'BTC',r).weights.news<fresh.weights.news);
  assert.notEqual(dynamicWeights(f,'ETH',r).weights.news,fresh.weights.news,'各币结构不同，不能复制同一比例');
});
test('消息缺失、未来时间、过期或币种不相关时，不能靠major标签强行加权',()=>{
  for(const update of [{at:now+1},{at:now-169*HOUR},{coins:['ZEC']}]){const r=report();Object.assign(r.evidence.find(e=>e.id==='war-news')!,update);assert.equal(dynamicWeights(factors(),'BTC',r).weights.news,0);}
  const f=factors();f.news.impact='none';assert.equal(dynamicWeights(f,'BTC',report()).weights.news,0);
});
test('重大共同国际风险不能被无币种专属消息的理由排除；可评估后保留不确定方向',()=>{
  const r=report(),f=factors();f.news={direction:'insufficient',impact:'none',reason:'无专属新消息',evidenceIds:[]};const prediction={days:1,direction:'range',confidence:'low',thesis:'未来走势分歧',trigger:'等待证据变化',invalidation:'条件改变后失效',risks:['波动风险'],evidenceIds:['hourly-BTC'],factors:f};
  assert.throws(()=>validatePredictions([prediction],'BTC',r),/共同国际风险/);
  f.news={direction:'insufficient',impact:'normal',reason:'共同地缘风险影响仍不确定',evidenceIds:['war-news']};assert.ok(validatePredictions([prediction],'BTC',r)[0].factors!.weights.news>0);
});
test('历史校正只读取已完成反馈摘要，样本不足不对权重过拟合',()=>{
  const r=report(),f=factors(),base=dynamicWeights(f,'BTC',r).weights.news;
  r.learning={byCoin:[{coin:'BTC',sampleCount:9,recommendedWeights:{news:75,technical:25}}]};assert.equal(dynamicWeights(f,'BTC',r).weights.news,base);
  (r.learning as any).byCoin[0].sampleCount=10;assert.ok(dynamicWeights(f,'BTC',r).weights.news>base);
});
test('资金费率与合约持仓严格校验标的和时间；持仓变化不冒充24小时变化',()=>{
  const data=(value:object)=>JSON.stringify({code:'0',data:[{instId:'BTC-USDT-SWAP',ts:String(now),...value}]}),funding=parseFunding(data({fundingRate:'0.0001'}),'BTC',now);assert.equal(funding.fundingRate,.0001);
  const first=parseInterest(data({oiUsd:'2000000'}),'BTC',now);assert.equal(first.openInterestChangePct,undefined);
  const second=parseInterest(data({oiUsd:'2200000',ts:String(now+HOUR)}),'BTC',now+HOUR,first);assert.ok(Math.abs(second.openInterestChangePct!-10)<1e-8);assert.equal(second.previousAt,now);
  assert.throws(()=>parseInterest(data({oiUsd:'NaN'}),'BTC',now));assert.throws(()=>parseFunding(data({fundingRate:''}),'BTC',now));assert.throws(()=>parseFunding(data({fundingRate:'.1'}),'ETH',now));assert.throws(()=>parseFunding(data({fundingRate:'.1',ts:String(now-DAY)}),'BTC',now));
});
