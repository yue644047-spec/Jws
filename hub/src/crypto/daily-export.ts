import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../atomic.ts';
import type { Forecast, Prediction, Report, Review } from './types.ts';
import type { DailyFeedback } from './learning.ts';
const label={up:'上涨',down:'下跌',range:'区间震荡',insufficient:'暂不预测'};
function predictionText(p:Prediction){return'### 未来'+p.days+'天：'+label[p.direction]+'\n\n'+p.thesis+'\n\n触发：'+p.trigger+'\n\n失效：'+p.invalidation+'\n\n风险：'+p.risks.join('；')+'\n\n'+(p.factors?'技术面：'+label[p.factors.technical.direction]+'；'+p.factors.technical.reason+'\n\n消息面：'+label[p.factors.news.direction]+'；'+p.factors.news.reason+'\n\n参考权重：消息'+p.factors.weights.news+'% / 技术'+p.factors.weights.technical+'%（不是概率）\n\n'+(p.factors.weightPolicy?'动态权重算法：'+p.factors.weightPolicy.version+'\n\n'+p.factors.weightPolicy.reasons.map(reason=>'- '+reason).join('\n')+'\n\n':'')+'综合：'+p.factors.fusionReason+'\n\n':'')+'依据：'+p.evidenceIds.join('、')+'\n\n';}
export function feedbackMarkdown(f:DailyFeedback){return'# 每日复盘反馈\n\n截至：'+new Date(f.asOf).toISOString()+'\n\n真实已完成日样本：'+f.sampleCount+'\n\n'+f.note+'\n\n'+f.byCoin.map(c=>'## '+c.coin+'\n\n样本：'+c.sampleCount+'；命中：'+c.matched+'\n\n消息面：'+c.news.correct+'/'+c.news.samples+'；技术面：'+c.technical.correct+'/'+c.technical.samples+'\n\n历史表现先验：消息'+c.recommendedWeights.news+'% / 技术'+c.recommendedWeights.technical+'%（最终比例另按本轮事件与技术动态计算）\n\n'+c.lessons.map(l=>'- '+l).join('\n')).join('\n\n')+'\n';}
export function reportMarkdown(r:Report){return'# 未来1天预测与每日反馈\n\n发布：'+new Date(r.forecastAt??r.at).toISOString()+'\n\n每日样本：'+(r.daily?.key??'未设定')+'；'+(r.daily?.primary?'含首次有效正式日样本':'日内更新，不重复计入样本')+'\n\n未来24小时以±1%区分涨跌与震荡；预测、主观把握和参考权重均不保证结果。\n\n'+r.outlooks.map(o=>'## '+o.coin+'\n\n参考现价：'+o.spot+' USDT；取价：'+(o.spotAt?new Date(o.spotAt).toISOString():'缺失')+'\n\n'+(o.predictions??[]).map(predictionText).join('\n')+'\n小时线：'+JSON.stringify(o.hourly??{})+'\n\n'+o.reasons.map(p=>'- '+p.text).join('\n')).join('\n\n')+'\n\n'+(r.learning?feedbackMarkdown(r.learning as DailyFeedback):'')+'\n## 当时中文证据\n\n'+r.evidence.map(e=>'['+e.id+'] '+e.title+'\n\n'+e.text+'\n\n'+e.url).join('\n\n')+'\n';}
function frozen(file:string,content:string){if(existsSync(file))return;try{writeFileSync(file,content,{flag:'wx'});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}}
export function writeDailyArchives(root:string,forecasts:Forecast[],reviews:Review[]){
  const rows=forecasts.filter(f=>f.primary&&/^\d{4}-\d{2}-\d{2}$/.test(f.dailyKey??'')&&/^[a-f0-9]{24}$/.test(f.id));
  for(const f of rows){const dir=join(root,'daily',f.dailyKey!);mkdirSync(dir,{recursive:true});
    for(const o of f.outlooks){if(!['BTC','ZEC','ETH'].includes(o.coin))continue;const p=o.predictions?.find(p=>p.days===1&&p.basis==='model'&&p.direction!=='insufficient');if(!p)continue;
      frozen(join(dir,o.coin+'.json'),JSON.stringify({日期:f.dailyKey,币种:o.coin,报告编号:f.id,预测发布时间:f.at,到期时间:f.at+86400000,参考价格:o.close,取价时间:o.anchorAt,预测:p,模型:f.model,策略版本:f.promptVersion},null,2)+'\n');
      frozen(join(dir,o.coin+'.md'),'# '+f.dailyKey+' '+o.coin+' 正式日预测\n\n发布：'+new Date(f.at).toISOString()+'\n\n到期：'+new Date(f.at+86400000).toISOString()+'\n\n参考价格：'+o.close+' USDT\n\n'+predictionText(p as Prediction));
      const review=reviews.find(r=>r.primary&&r.days===1&&r.reportId===f.id&&r.coin===o.coin);if(review){frozen(join(dir,o.coin+'-review.json'),JSON.stringify(review,null,2)+'\n');frozen(join(dir,o.coin+'-review.md'),'# '+f.dailyKey+' '+o.coin+' 到期复盘\n\n预测：'+label[review.predictionDirection??'insufficient']+'\n\n实际变化：'+review.change.toFixed(3)+'%\n\n结果：'+(review.matched?'命中':'未命中')+'\n\n实际取价：'+new Date(review.priceAt).toISOString()+'\n\n误判原因仅作为下一轮待检验假设，不能事后改写原预测。\n');}
    }
  }
  if(rows.length){mkdirSync(join(root,'daily'),{recursive:true});atomicWrite(join(root,'daily','index.md'),'# 正式日预测与到期复盘\n\n每天每币仅第一份有效预测计入日样本，日内修订不重复评分。\n\n'+rows.slice().reverse().flatMap(f=>f.outlooks.filter(o=>['BTC','ZEC','ETH'].includes(o.coin)).map(o=>'- ['+f.dailyKey+' '+o.coin+']('+f.dailyKey+'/'+o.coin+'.md)')).join('\n')+'\n');}
}
