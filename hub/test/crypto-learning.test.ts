import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDailyFeedback } from '../src/crypto/learning.ts';
import type { Forecast, Review } from '../src/crypto/types.ts';
const DAY=86400000,now=Date.parse('2026-11-22T12:00:00Z');
function row(index=0,options:{predicted?:string;actual?:'up'|'down'|'flat';technical?:string;news?:string;impact?:string;primary?:boolean;age?:number}={}){
  const at=now-(options.age??index+3)*DAY,key=new Date(at).toISOString().slice(0,10),predicted=options.predicted??'up',actual=options.actual??'up';
  const close=actual==='up'?105:actual==='down'?95:100;
  const forecast={id:'report-'+index,at,dailyKey:key,primary:options.primary??true,outlooks:[{coin:'BTC',bias:'bullish',close:100,predictions:[{days:1,direction:predicted,basis:'model',thesis:'根据当时公开资料作出的预测',confidence:'medium',evidenceIds:['price-BTC','news-one'],factors:{technical:{direction:options.technical??'up',reason:'价格证据',evidenceIds:['price-BTC']},news:{direction:options.news??'up',impact:options.impact??'normal',reason:'当时的消息证据',evidenceIds:['news-one']},weights:{news:60,technical:40},fusionReason:'结合两类证据'}}]}],horizons:[{days:1,flatBand:1}]} as unknown as Forecast;
  const review={reportId:forecast.id,coin:'BTC',days:1,targetAt:at+DAY,evaluatedAt:at+DAY+3600000,priceAt:at+DAY,start:100,end:close,change:actual==='up'?5:actual==='down'?-5:0,bias:'bullish',outcome:actual,matched:predicted==='range'?actual==='flat':predicted===actual,predictionDirection:predicted,basis:'model',primary:true,dailyKey:key} as unknown as Review;
  return{forecast,review};
}
const btc=(f:ReturnType<typeof buildDailyFeedback>)=>f.byCoin.find(c=>c.coin==='BTC')!;

test('反馈只使用已成熟的一日主预测；未来、旧周期和日内记录全部排除',()=>{
  const valid=row(),future=row(1,{age:0}),intraday=row(2,{primary:false}),old=row(3),legacy=row(4);
  (old.forecast.outlooks[0].predictions![0] as any).days=7;old.forecast.horizons=[{days:7,flatBand:3}];old.review.days=7;
  legacy.review.basis='legacy-rules';
  const input=[valid,future,intraday,old,legacy],result=buildDailyFeedback(input.map(r=>r.forecast),input.map(r=>r.review),now);
  assert.equal(result.sampleCount,1);assert.equal(btc(result).matched,1);assert.deepEqual(btc(result).recommendedWeights,{news:60,technical:40});assert.equal(result.byCoin.length,3);
  assert.throws(()=>buildDailyFeedback([],[],NaN),/截止时间/);
});

test('每日主样本先按发布时间冻结，不会挑选同日后来获胜的版本或重复复盘',()=>{
  const first=row(1,{predicted:'down'}),later=row(2,{predicted:'up'});(later.forecast as any).dailyKey=(first.forecast as any).dailyKey;later.forecast.at=first.forecast.at+3600000;
  Object.assign(later.review,{dailyKey:(first.forecast as any).dailyKey,targetAt:later.forecast.at+DAY,priceAt:later.forecast.at+DAY,evaluatedAt:later.forecast.at+DAY+3600000});
  const revised={...first.review,matched:true,end:95,change:-5,outcome:'down',evaluatedAt:first.review.evaluatedAt+3600000} as Review;
  const result=btc(buildDailyFeedback([later.forecast,first.forecast],[later.review,revised,first.review],now));
  assert.equal(result.sampleCount,1);assert.equal(result.matched,0);assert.equal(result.recentErrors[0].reportId,first.forecast.id);assert.equal(result.confusion.down.up,1);
  assert.equal(buildDailyFeedback([later.forecast,first.forecast],[later.review],now).sampleCount,0,'不能因最早主样本暂无复盘而改用同日其他样本');
});

test('未到目标、结果价格在未来或观察时间不一致，不得流入反馈',()=>{
  const a=row(1),b=row(2),c=row(3),d=row(4),late=row(5),wrongHorizon=row(50);a.review.priceAt=now+1;b.review.evaluatedAt=now+1;c.review.priceAt=c.review.targetAt-1;d.review.start=101;late.review.priceAt+=DAY;late.review.evaluatedAt=late.review.priceAt+1000;
  wrongHorizon.review.targetAt=wrongHorizon.forecast.at+7*DAY;wrongHorizon.review.priceAt=wrongHorizon.review.targetAt;wrongHorizon.review.evaluatedAt=wrongHorizon.review.priceAt+1000;
  const rows=[a,b,c,d,late,wrongHorizon];assert.equal(buildDailyFeedback(rows.map(r=>r.forecast),rows.map(r=>r.review),now).sampleCount,0);
});

test('消息与技术分别对真实结果评分，样本不足时不调权；震荡预测按平盘命中',()=>{
  const rows=Array.from({length:9},(_,i)=>row(i,{technical:'down',news:'up'}));const range=row(20,{predicted:'range',actual:'flat',technical:'insufficient',impact:'none'});rows.push(range);
  const result=btc(buildDailyFeedback(rows.map(r=>r.forecast),rows.map(r=>r.review),now));
  assert.equal(result.sampleCount,10);assert.equal(result.matched,10);assert.deepEqual(result.technical,{samples:9,correct:0});assert.deepEqual(result.news,{samples:9,correct:9});assert.deepEqual(result.recommendedWeights,{news:60,technical:40});assert.equal(result.confusion.range.flat,1);
});

test('足量因素样本使用贝叶斯收缩后小幅调权，消息权重有上下界',()=>{
  const betterNews=Array.from({length:20},(_,i)=>row(i,{technical:'down',news:'up'})),betterTech=Array.from({length:20},(_,i)=>row(i,{technical:'up',news:'down'}));
  const a=btc(buildDailyFeedback(betterNews.map(r=>r.forecast),betterNews.map(r=>r.review),now));
  const b=btc(buildDailyFeedback(betterTech.map(r=>r.forecast),betterTech.map(r=>r.review),now));
  assert.deepEqual(a.recommendedWeights,{news:75,technical:25});assert.deepEqual(b.recommendedWeights,{news:40,technical:60});assert.match(a.lessons.join(''),/后续样本检验/);
});

test('窗口与误判输出有界，保持输入不变且不带入任意额外字段',()=>{
  const rows=Array.from({length:80},(_,i)=>row(i,{predicted:'down',technical:'down',news:'up'}));
  (rows[0].forecast as any).privateWork='PRIVATE_SENTINEL';(rows[0].forecast.outlooks[0].predictions![0] as any).thesis='公开条件。'.repeat(200);
  const forecasts=rows.map(r=>r.forecast),reviews=rows.map(r=>r.review),before=JSON.stringify({forecasts,reviews}),result=buildDailyFeedback(forecasts,reviews,now),part=btc(result);
  assert.equal(part.sampleCount,60);assert.equal(part.recentErrors.length,5);assert.equal(part.recentErrors[0].thesis.length,180);assert.ok(!JSON.stringify(result).includes('PRIVATE_SENTINEL'));assert.equal(JSON.stringify({forecasts,reviews}),before);assert.match(part.lessons.join(''),/误差假设（待验证）/);
});
