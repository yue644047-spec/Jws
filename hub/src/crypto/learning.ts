import { COINS } from './types.ts';
import type { Coin, Forecast, Review } from './types.ts';

type Direction='up'|'down'|'range';
type Outcome='up'|'down'|'flat';
type Factor={direction:string;reason?:string;evidenceIds?:string[]};
type Factors={technical?:Factor;news?:Factor&{impact?:string};weights?:{news:number;technical:number};fusionReason?:string};
type DailyPrediction={days:number;direction:string;basis:string;thesis?:string;confidence?:string;evidenceIds?:string[];factors?:Factors};
type DailyForecast={id:string;at:number;dailyKey?:string;primary?:boolean;outlooks:{coin:Coin;close:number|null;predictions?:DailyPrediction[]}[];horizons:{days:number;flatBand:number}[]};
type DailyReview=Review&{dailyKey?:string;primary?:boolean};
type Sample={forecast:DailyForecast;prediction:DailyPrediction;review:DailyReview;predicted:Direction;actual:Outcome;matched:boolean};
type FactorScore={samples:number;correct:number};
export type DailyCoinFeedback={
  coin:Coin;sampleCount:number;matched:number;technical:FactorScore;news:FactorScore;
  recommendedWeights:{news:number;technical:number};
  confusion:Record<Direction,Record<Outcome,number>>;lessons:string[];
  recentErrors:{reportId:string;dailyKey:string;at:number;predicted:Direction;actual:Outcome;change:number;thesis:string;
    technicalDirection:string;newsDirection:string;dominantFactor:'news'|'technical'|'balanced'|'unavailable'}[];
};
export type DailyFeedback={asOf:number;policyVersion:string;sampleCount:number;byCoin:DailyCoinFeedback[];note:string};
export const DAILY_FEEDBACK_POLICY='daily-factor-feedback-1';
const directions=new Set(['up','down','range']);
const outcomes=new Set(['up','down','flat']);
const timestamp=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>0;
const validKey=(key:unknown):key is string=>typeof key==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(key)&&Number.isFinite(Date.parse(key+'T00:00:00Z'))&&new Date(Date.parse(key+'T00:00:00Z')).toISOString().slice(0,10)===key;
const safeId=(value:unknown):value is string=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,80}$/.test(value);
const text=(value:unknown,max=180)=>typeof value==='string'?value.replace(/[\x00-\x1f]/g,' ').replace(/\s+/g,' ').trim().slice(0,max):'';
const matches=(direction:string,outcome:Outcome)=>direction==='range'?outcome==='flat':direction===outcome;
function validFactor(value:Factor|undefined):value is Factor&{direction:Direction}{
  return !!value&&directions.has(value.direction)&&!!text(value.reason)&&Array.isArray(value.evidenceIds)&&value.evidenceIds.length>0&&value.evidenceIds.length<=8&&value.evidenceIds.every(safeId);
}
function dominant(factors:Factors|undefined):'news'|'technical'|'balanced'|'unavailable'{
  const weights=factors?.weights;if(!weights||![weights.news,weights.technical].every(n=>Number.isFinite(n)&&n>=0&&n<=100)||Math.abs(weights.news+weights.technical-100)>1e-6)return 'unavailable';
  return weights.news>weights.technical?'news':weights.news<weights.technical?'technical':'balanced';
}
function emptyConfusion():Record<Direction,Record<Outcome,number>>{
  return{up:{up:0,down:0,flat:0},down:{up:0,down:0,flat:0},range:{up:0,down:0,flat:0}};
}
/** Only already-observed, frozen primary daily outcomes may affect a new forecast. */
export function buildDailyFeedback(forecasts:Forecast[],reviews:Review[],asOf:number):DailyFeedback {
  if(!timestamp(asOf))throw new Error('复盘反馈截止时间无效');
  const primary=new Map<string,{forecast:DailyForecast;prediction:DailyPrediction;coin:Coin;start:number}>();
  // Choose the first eligible primary BEFORE looking at its result. A later
  // same-day winner must never replace an earlier unavailable or losing review.
  for(const forecast of [...forecasts as unknown as DailyForecast[]].sort((a,b)=>a.at-b.at||a.id.localeCompare(b.id))){
    if(forecast.primary!==true||!validKey(forecast.dailyKey)||!safeId(forecast.id)||!timestamp(forecast.at)||forecast.at>asOf||!forecast.horizons?.some(h=>h.days===1&&Number.isFinite(h.flatBand)&&h.flatBand>=0))continue;
    for(const outlook of forecast.outlooks??[]){
      const prediction=outlook.predictions?.find(p=>p.days===1);
      if(!COINS.includes(outlook.coin)||!prediction||prediction.basis!=='model'||!directions.has(prediction.direction)||typeof outlook.close!=='number'||!Number.isFinite(outlook.close)||outlook.close<=0)continue;
      const key=forecast.dailyKey+':'+outlook.coin;if(!primary.has(key))primary.set(key,{forecast,prediction,coin:outlook.coin,start:outlook.close});
    }
  }
  const firstReviews=new Map<string,DailyReview>();
  for(const review of [...reviews as DailyReview[]].sort((a,b)=>a.evaluatedAt-b.evaluatedAt)){
    if(review.days!==1||review.basis!=='model'||review.primary!==true||!validKey(review.dailyKey)||!safeId(review.reportId)||![review.targetAt,review.priceAt,review.evaluatedAt].every(timestamp)||review.targetAt>asOf||review.priceAt>asOf||review.evaluatedAt>asOf)continue;
    const key=review.reportId+':'+review.coin+':1';if(!firstReviews.has(key))firstReviews.set(key,review);
  }
  const bySamples=new Map<Coin,Sample[]>(COINS.map(coin=>[coin,[]]));
  for(const {forecast,prediction,coin,start} of primary.values()){
    const review=firstReviews.get(forecast.id+':'+coin+':1');
    if(!review||review.dailyKey!==forecast.dailyKey||review.predictionDirection!==prediction.direction||review.targetAt!==forecast.at+86400000||review.priceAt<review.targetAt||review.priceAt-review.targetAt>3600000||review.evaluatedAt<review.priceAt||!outcomes.has(review.outcome)||![review.start,review.end,review.change].every(Number.isFinite)||review.start<=0||review.end<=0||Math.abs(review.start-start)>Math.max(1e-8,start*1e-10))continue;
    const change=(review.end/review.start-1)*100,band=forecast.horizons.find(h=>h.days===1)!.flatBand;
    const actual:Outcome=change>band?'up':change< -band?'down':'flat';
    const predicted=prediction.direction as Direction,matched=matches(predicted,actual);
    if(actual!==review.outcome||Math.abs(change-review.change)>1e-7||review.matched!==matched)continue;
    bySamples.get(coin)!.push({forecast,prediction,review,predicted,actual,matched});
  }
  const byCoin=COINS.map(coin=>{
    const samples=bySamples.get(coin)!.sort((a,b)=>b.forecast.at-a.forecast.at).slice(0,60);
    const technical:FactorScore={samples:0,correct:0},news:FactorScore={samples:0,correct:0},confusion=emptyConfusion();
    let disagreements=0;
    for(const sample of samples){
      confusion[sample.predicted][sample.actual]++;
      const factors=sample.prediction.factors,t=factors?.technical,n=factors?.news;
      if(validFactor(t)){technical.samples++;if(matches(t.direction,sample.actual))technical.correct++;}
      if(validFactor(n)&&['major','normal'].includes(n.impact??'')){news.samples++;if(matches(n.direction,sample.actual))news.correct++;}
      if(!sample.matched&&validFactor(t)&&validFactor(n)&&['major','normal'].includes(n.impact??'')&&t.direction!==n.direction)disagreements++;
    }
    let newsWeight=60;
    if(technical.samples>=10&&news.samples>=10){
      const newsRate=(news.correct+5)/(news.samples+10),technicalRate=(technical.correct+5)/(technical.samples+10);
      newsWeight=Math.max(40,Math.min(75,Math.round(60+30*(newsRate-technicalRate))));
    }
    const matched=samples.filter(row=>row.matched).length;
    const lessons:string[]=samples.length?['最近'+samples.length+'个到期的一日主预测命中'+matched+'个；这是已发生结果，不代表未来概率。']:['尚无可用的一日主预测复盘，等待真实到期样本。'];
    if(technical.samples<10||news.samples<10)lessons.push('消息面有效样本'+news.samples+'个，技术面'+technical.samples+'个；两者均满10个前保留消息60、技术40的默认建议。');
    else lessons.push('按收缩估计的因素表现小幅校正：建议消息'+newsWeight+'、技术'+(100-newsWeight)+'，效果需由后续样本检验。');
    if(disagreements)lessons.push('误差假设（待验证）：'+disagreements+'次失误伴随消息与技术分歧，需重新核对消息时效与意外程度，不能据此断言因果。');
    else if(matched<samples.length)lessons.push('误差假设（待验证）：可能遗漏新变化或低估波动，不能仅凭涨跌认定错误原因。');
    const recentErrors=samples.filter(row=>!row.matched).slice(0,5).map(row=>({reportId:row.forecast.id,dailyKey:row.forecast.dailyKey!,at:row.forecast.at,predicted:row.predicted,actual:row.actual,change:Math.round(row.review.change*10000)/10000,thesis:text(row.prediction.thesis),technicalDirection:validFactor(row.prediction.factors?.technical)?row.prediction.factors!.technical!.direction:'insufficient',newsDirection:validFactor(row.prediction.factors?.news)?row.prediction.factors!.news!.direction:'insufficient',dominantFactor:dominant(row.prediction.factors)}));
    return{coin,sampleCount:samples.length,matched,technical,news,recommendedWeights:{news:newsWeight,technical:100-newsWeight},confusion,lessons,recentErrors};
  });
  return{asOf,policyVersion:DAILY_FEEDBACK_POLICY,sampleCount:byCoin.reduce((sum,row)=>sum+row.sampleCount,0),byCoin,note:'只使用截止时点前已完成的一日主预测复盘，每币每日最多一个样本，最近最多60个；权重是启发式反馈建议，不是概率、基础模型训练或准确率提升保证。'};
}
