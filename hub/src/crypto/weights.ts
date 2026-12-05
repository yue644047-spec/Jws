import type { Coin, FactorAnalysis, Report } from './types.ts';
const clamp=(n:number,min:number,max:number)=>Math.max(min,Math.min(max,n));
export const DYNAMIC_WEIGHT_POLICY='event-regime-adaptive-2';
export const NEWS_WINDOW_MS=7*24*3600000;
export const MAJOR_EVENT_WINDOW_MS=7*24*3600000;
export const NEWS_DECAY_HOURS=72;
export function requiredGlobalEvidence(coin:Coin,report:Report):string[]{const events=report.intelligence?.events.filter(e=>e.coins.includes(coin)&&e.stage==='escalating'&&e.risk==='downside'&&e.severity===3&&e.publishedAt<=report.at&&report.at-e.publishedAt<=MAJOR_EVENT_WINDOW_MS)??[];return report.evidence.filter(n=>n.kind==='news'&&n.at!==null&&n.at<=report.at&&report.at-n.at<=MAJOR_EVENT_WINDOW_MS&&events.some(e=>e.newsIds.includes(n.id))).sort((a,b)=>b.at!-a.at!).slice(0,8).map(n=>n.id);}
export function dynamicWeights(f:FactorAnalysis,coin:Coin,report:Report):Pick<FactorAnalysis,'weights'|'weightPolicy'>{
  const out=report.outlooks.find(o=>o.coin===coin)!,structure=out.technical,regime=structure?.regime??'insufficient';
  const selected=report.evidence.filter(e=>f.news.evidenceIds.includes(e.id)&&e.kind==='news'&&e.at!==null&&e.at<=report.at&&report.at-e.at<=NEWS_WINDOW_MS&&(!e.coins||e.coins.includes(coin)));
  const factors=report.intelligence?.events.filter(e=>e.coins.includes(coin)&&e.stage!=='expired'&&e.newsIds.some(id=>selected.some(n=>n.id===id)))??[];
  const newest=selected.length?Math.max(...selected.map(e=>e.at!)):null,age=newest===null?null:(report.at-newest)/3600000,recency=age===null?0:Math.exp(-age/NEWS_DECAY_HOURS);
  const sourceQuality=selected.length?Math.max(...selected.map(e=>e.sourceType==='official'?1:e.sourceType==='project'?.8:.65)):0;
  const publishers=new Set(selected.map(e=>{try{return new URL(e.url).hostname.replace(/^(?:www\.|feeds\.)/,'').replace(/.*bbc(?:i)?\.co\.uk/,'bbc');}catch{return e.url;}})).size;
  const corroboration=clamp((publishers-1)*.12,0,.3),severity=factors.length?Math.max(...factors.map(e=>e.severity/3)):f.news.impact==='major'?.8:.25;
  const novelty=f.news.surprise==='high'?1.15:f.news.surprise==='expected'?.7:.85,absorption=f.news.pricedIn==='high'?.4:f.news.pricedIn==='partial'?.7:f.news.pricedIn==='low'?1:.8;
  const learned=(report.learning as {byCoin?:{coin:Coin;recommendedWeights:{news:number;technical:number};sampleCount:number}[]}|undefined)?.byCoin?.find(c=>c.coin===coin),historyNews=learned&&learned.sampleCount>=10?clamp(learned.recommendedWeights.news/60,.8,1.2):1,historyTech=learned&&learned.sampleCount>=10?clamp(learned.recommendedWeights.technical/40,.8,1.2):1;
  const short=structure?.frames.find(f=>f.period==='1h'),volume=short?.volumeRatio??out.hourly?.volumeRatio24h??null;
  let technicalStrength=(out.hourly?.fresh?.65:.1)+(structure?.agreement??.3)*.6+(regime==='trend'?.45:regime==='range'?.05:regime==='volatile'?-.15:0)+(volume!==null&&volume>=1.2?.2:0);
  const p=out.positioning;if(p?.openInterestChangePct!==undefined&&Math.abs(p.openInterestChangePct)>=10)technicalStrength+=.1;
  technicalStrength=Math.max(.15,technicalStrength)*historyTech;
  const newsStrength=f.news.impact==='none'||!selected.length?0:(.15+recency*(sourceQuality+corroboration+severity*2.5))*novelty*absorption*(f.news.impact==='major'?1.35:1)*(regime==='volatile'?1.15:1)*historyNews;
  const news=newsStrength===0?0:Math.round(clamp(100*newsStrength/(newsStrength+technicalStrength),5,95));
  const reasons=[newest===null?'无有效新消息，消息权重为0':'有效消息距分析时点'+age!.toFixed(1)+'小时；按时效连续衰减',regime==='trend'?'多周期趋势同向，提高技术参考作用':regime==='volatile'?'波动放大，提高事件风险参考作用':regime==='range'?'技术结构分歧或震荡，降低方向确信':'多周期技术资料不足',f.news.pricedIn==='high'?'模型评估已较充分消化，降低消息作用':f.news.pricedIn==='partial'?'模型评估已部分消化':f.news.pricedIn==='low'?'模型评估尚未充分消化，仍需后续验证':'价格消化程度不明确，保守处理',f.news.surprise==='high'?'模型判断冲击超出预期，尚非实测市场一致预期':f.news.surprise==='expected'?'模型判断事件较符合预期':'缺少市场一致预期数据，不假设消息超预期',historyNews!==1||historyTech!==1?'已到期日样本表现提供有限校正':'历史样本不足或尚无可用校正，不据此拟合准确率'];
  return{weights:{news,technical:100-news},weightPolicy:{version:DYNAMIC_WEIGHT_POLICY,regime,reasons,newsStrength:Math.round(newsStrength*1000)/1000,technicalStrength:Math.round(technicalStrength*1000)/1000}};
}
export function weightPreview(coin:Coin,report:Report):FactorAnalysis{const evidence=report.evidence.filter(e=>e.kind==='news'&&e.at!==null&&e.at<=report.at&&report.at-e.at<=NEWS_WINDOW_MS&&(!e.coins||e.coins.includes(coin))),out=report.outlooks.find(o=>o.coin===coin)!,f:FactorAnalysis={technical:{direction:out.technical?.direction??'insufficient',reason:out.technical?.reason??'结构资料不足',evidenceIds:['structure-'+coin]},news:{direction:'insufficient',impact:evidence.length?'normal':'none',reason:'供模型参考，须基于实际引用重新评估事件强度与价格消化程度',evidenceIds:evidence.map(e=>e.id),surprise:'unclear',pricedIn:'unclear'},weights:{news:0,technical:100},fusionReason:'动态参考不是方向预测，最终按引用消息重新计算'};return{...f,...dynamicWeights(f,coin,report)};}
