'use strict';
const cryptoView = {data:null,loading:false,at:0,signature:'',openDetails:new Set()};
const cryptoBias={bullish:'趋势条件偏强',bearish:'趋势条件偏弱',mixed:'多空条件分歧',insufficient:'资料不足'};
const cryptoDirection={up:'上涨',down:'下跌',range:'区间震荡',insufficient:'暂不预测'};
const cryptoConfidence={low:'低',medium:'中',high:'高'};
const cryptoSourceType={official:'官方发布',media:'媒体报道',project:'项目方公告'};
const cryptoNewsImpact={major:'重大消息',normal:'常规消息',none:'缺少有效新消息'};
const cryptoEventStage={watch:'观察',escalating:'升级报道',easing:'缓和报道',ongoing:'持续跟踪',expired:'过期'};
const cryptoRegime={trend:'多周期趋势',range:'分歧或震荡',volatile:'波动放大',insufficient:'结构资料不足'};
function cryptoHorizon(days){return Number(days)===1?'未来 1 天（24 小时）':'未来 '+days+' 天';}
function cryptoFactorDirection(value){return cryptoDirection[value]??(value==='flat'?'区间震荡':'未提供');}
function cryptoWeights(weights){return weights&&Number.isFinite(weights.news)&&Number.isFinite(weights.technical)?'消息面 '+weights.news+'% / 技术面 '+weights.technical+'%（参考权重，非概率）':'参考权重尚未生成';}
function cryptoDate(at){return at?time(at):'发布时间未提供';}
function cryptoNumber(value){return typeof value==='number'&&Number.isFinite(value)?marketNumber(value):'—';}
function cryptoLink(title,url){const a=node('a','text-button',title);a.href=url;a.target='_blank';a.rel='noopener noreferrer';return a;}
function rememberCryptoDetails(){for(const detail of document.querySelectorAll('[data-crypto-detail-key]')){const key=detail.dataset.cryptoDetailKey;if(detail.open)cryptoView.openDetails.add(key);else cryptoView.openDetails.delete(key);}}
function cryptoDetails(key,label){const detail=document.createElement('details');detail.dataset.cryptoDetailKey=key;detail.open=cryptoView.openDetails.has(key);detail.append(node('summary','',label));detail.addEventListener('toggle',()=>{if(detail.open)cryptoView.openDetails.add(key);else cryptoView.openDetails.delete(key);});return detail;}
function cryptoChinese(news){const translated=news.chinese,ready=translated&&['translated','original-zh'].includes(translated.status)&&typeof translated.title==='string'&&translated.title.trim();return{ready:!!ready,title:ready?translated.title:news.title,excerpt:ready?translated.excerpt:news.excerpt,label:ready?(translated.status==='original-zh'?'原文为中文':'中文已存储'):translated?.status==='failed'?'翻译失败':'待翻译'};}
function cryptoEvidenceText(report,e){const news=report.news?.find(row=>row.id===e.id),zh=news?cryptoChinese(news):null;return(zh?.ready?zh.title:e.title)+'\n'+cryptoDate(e.at)+'\n'+(zh?.ready?zh.excerpt:e.text)+'\n'+e.url+(news&&zh?.ready?'\n原文：'+news.title+'\n'+news.excerpt:'');}
function cryptoPredictionText(prediction,at){const available=prediction?.basis==='model'&&prediction.direction!=='insufficient',f=prediction.factors;return cryptoHorizon(prediction.days)+'：'+(available?cryptoDirection[prediction.direction]:'暂不预测')+'\n截至 '+cryptoDate(at+prediction.days*86400000)+(available?'；主观把握 '+(cryptoConfidence[prediction.confidence]??'未提供')+'（非概率）':'')+'\n'+prediction.thesis+'\n触发条件：'+prediction.trigger+'\n失效条件：'+prediction.invalidation+'\n风险：'+(prediction.risks??[]).join('；')+(f?'\n\n消息面：'+cryptoFactorDirection(f.news?.direction)+' · '+(cryptoNewsImpact[f.news?.impact]??'强度未提供')+'\n'+(f.news?.reason??'')+'\n技术面：'+cryptoFactorDirection(f.technical?.direction)+'\n'+(f.technical?.reason??'')+'\n'+cryptoWeights(f.weights)+'\n综合理由：'+(f.fusionReason??''):'')+'\n证据：'+(prediction.evidenceIds??[]).join(', ');}
function renderCryptoFactors(prediction,report,out){const f=prediction.factors;if(!f)return null;const panel=node('section','crypto-factor-grid');panel.append(node('p','crypto-prediction-meta',cryptoWeights(f.weights)));
  for(const [key,label] of [['news','消息面'],['technical','技术面']]){const factor=f[key],block=node('div','crypto-factor');if(!factor)continue;block.append(node('strong','',label+'：'+cryptoFactorDirection(factor.direction)+(key==='news'?' · '+(cryptoNewsImpact[factor.impact]??'强度未提供'):'')),node('p','',factor.reason??''));if(factor.evidenceIds?.length)block.append(button(label+'依据','text-button',()=>cryptoEvidence(report,factor.evidenceIds)));panel.append(block);}
  if(f.fusionReason)panel.append(node('p','', '综合判断：'+f.fusionReason));
  if(f.weightPolicy){const detail=cryptoDetails('weights-'+out.coin,'动态权重依据 · '+(cryptoRegime[f.weightPolicy.regime]??'未分类'));for(const reason of f.weightPolicy.reasons??[])detail.append(node('p','muted',reason));detail.append(node('small','muted','算法版本 '+f.weightPolicy.version+'；可回查的启发式融合，不是已校准的概率。'));panel.append(detail);}
  if(f.news?.impact==='major'&&f.weights?.news>f.weights?.technical)panel.append(node('small','muted','本次重大消息占主要参考作用，技术信号不单独否决消息影响。'));
  return panel;
}
function cryptoEvidence(report,ids){
  const rows=ids.map(id=>report.evidence.find(e=>e.id===id)).filter(Boolean);
  $('#source-title').textContent='判断依据';$('#source-meta').textContent='报告时间 '+cryptoDate(report.at);
  $('#source-body').textContent=rows.map(e=>cryptoEvidenceText(report,e)).join('\n\n');$('#source-dialog').showModal();
}
async function refreshCrypto(force=false){if(cryptoView.loading||(!force&&Date.now()-cryptoView.at<(cryptoView.data?.busy?2000:15000)))return;cryptoView.loading=true;
  try{cryptoView.data=await api('/api/crypto');cryptoView.at=Date.now();renderCrypto(force);}
  catch(e){$('#crypto-status').textContent='币圈 Agent 暂不可用：'+e.message;}
  finally{cryptoView.loading=false;}
}
function renderCrypto(force=false){const data=cryptoView.data,signature=JSON.stringify(data);if(!force&&signature===cryptoView.signature)return;cryptoView.signature=signature;
  const report=data.report,run=data.run,reusedReport=!!report&&run?.status==='done'&&Number.isFinite(run.startedAt)&&run.startedAt>(report.forecastAt??report.at);rememberCryptoDetails();
  $('#crypto-updated').textContent=report?'报告 '+cryptoDate(report.forecastAt??report.at):'等待首次检查';
  $('#crypto-check').disabled=data.busy;$('#crypto-check').textContent=data.busy?'正在检查…':'立即检查';
  $('#crypto-pause').disabled=data.busy;$('#crypto-pause').textContent=data.settings.enabled?'暂停自动检查':'开启自动检查';
  for(const [id,key] of [['crypto-model','useModel'],['crypto-notify','notify']]){const input=$('#'+id);input.checked=data.settings[key];input.disabled=data.busy;}
  const status=$('#crypto-status');status.replaceChildren();
  status.append(node('span','',data.settings.enabled?'自动检查 · 每 '+Math.round(data.settings.intervalMs/60000)+' 分钟':'自动检查已暂停'));
  const modelPredictions=(report?.outlooks??[]).flatMap(out=>out.predictions??[]).filter(row=>row.days===1&&row.basis==='model'&&row.direction!=='insufficient').length;
  status.append(node('span','',modelPredictions===3?'DeepSeek 未来 24 小时预测已生成':modelPredictions?'24 小时预测 · '+modelPredictions+'/3 项可用':report?.mode==='model-api'?'这份报告尚无可用的 1 天预测':'规则分析，1 天模型预测尚不可用'));
  if(report?.daily)status.append(node('span','',report.daily.key+' · '+(report.daily.primary?'包含每日正式样本':'本轮未新增正式日样本')));
  if(reusedReport)status.append(node('span','muted','本轮复用 '+cryptoDate(report.forecastAt??report.at)+' 的已有判断，不新增每日样本'));
  if(data.model)status.append(node('span','',data.model.provider+' / '+data.model.model));
  if(data.localization)status.append(node('span',data.localization.ready===data.localization.total?'':'crypto-warning','中文已存储 '+data.localization.ready+'/'+data.localization.total+' 条资讯'));
  if(data.intelligence)status.append(node('span','', '国际快讯每 '+Math.round(data.intelligence.newsIntervalMs/60000)+' 分钟 · '+(data.intelligence.busy?'正在扫描':'最近 '+cryptoDate(data.intelligence.at))));
  if(data.delivery)status.append(node('span','',data.delivery.mobile?'手机提醒通道已配对 · 送达见手机回执':'手机尚未配对 · 在「手机提醒」中连接'));
  if(!data.model&&data.settings.useModel&&!report?.modelError)status.append(node('span','crypto-warning',data.modelApiError||'DeepSeek API 尚未通过连接验证'));
  if(report?.modelError)status.append(node('span','crypto-warning','模型 API 降级：'+report.modelError));
  if(report?.sources.some(s=>!s.ok))status.append(node('span','crypto-warning',report.sources.filter(s=>!s.ok).length+' 个来源不可用，见来源健康'));
  if(run?.error)status.append(node('span','crypto-warning',run.error));
  $('#crypto-stages').replaceChildren(...(run?.stages??[]).map(stage=>{const chip=node('div','crypto-stage '+stage.status);chip.title=stage.summary;const label=stage.status==='running'?'进行中':stage.status==='done'?(stage.role==='采集'?stage.summary.split(' ')[0]+' 来源':'已完成'):stage.status==='failed'?'失败':'已降级';chip.append(node('strong','',stage.role),node('small','',label));return chip;}));
  renderCryptoIntelligence(data);
  const grid=$('#crypto-outlooks');
  if(!report)grid.replaceChildren(node('p','market-empty','首次检查会自动读取公开日线、宏观观测与资讯，完成后在这里显示三币条件研判。'));
  else grid.replaceChildren(...report.outlooks.map(out=>{
    const card=node('article','crypto-card');card.dataset.coin=out.coin;card.append(node('h3','',out.coin));
    if(report.daily){const primary=Array.isArray(report.daily.primaryCoins)?report.daily.primaryCoins.includes(out.coin):report.daily.primary,available=out.predictions?.some(p=>p.days===1&&p.basis==='model'&&p.direction!=='insufficient');card.append(node('small','muted','本币 '+report.daily.key+(primary?' 正式预测 · 冻结后不改写':available?' 日内滚动判断 · 不重复计入每日样本':' 本轮暂不形成正式日样本')));}
    card.append(node('div','crypto-anchor',out.spot==null?'缺少有效预测起点现价':marketNumber(out.spot)+' USDT · 预测起点现价'));
    card.append(node('p','muted',out.spotAt?'取价 '+cryptoDate(out.spotAt)+' · 预测发布 '+cryptoDate(report.forecastAt??report.at):'现价不可用时暂停未来走势预测'));
    const forecasts=node('div','crypto-predictions');
    for(const days of [1]){
      const prediction=out.predictions?.find(row=>row.days===days),available=prediction?.basis==='model'&&prediction.direction!=='insufficient';
      const row=node('section','crypto-prediction'),heading=node('div','crypto-section-head');heading.append(node('strong','',cryptoHorizon(days)+'预测'),node('strong','crypto-prediction-direction '+(available?prediction.direction:'insufficient'),available?cryptoDirection[prediction.direction]:'暂不预测'));row.append(heading);
      row.append(node('p','crypto-prediction-meta','截至 '+cryptoDate((report.forecastAt??report.at)+days*86400000)+(available?' · 主观把握 '+(cryptoConfidence[prediction.confidence]??'未提供')+'（非概率）':'')));
      row.append(node('p','',prediction?.thesis??'这份旧版报告未包含 1 天预测，更新检查后生成；历史 7 天、30 天记录仍按原周期保留。'));
      if(prediction){const factors=renderCryptoFactors(prediction,report,out);if(factors)row.append(factors);}
      if(prediction){const details=cryptoDetails(out.coin+'-forecast-'+days,'预测条件、风险与证据');details.append(node('p','','触发条件：'+prediction.trigger),node('p','','失效条件：'+prediction.invalidation));if(prediction.risks?.length){details.append(node('h4','','主要风险'));const risks=node('ul');for(const risk of prediction.risks)risks.append(node('li','',risk));details.append(risks);}if(prediction.evidenceIds?.length)details.append(button('预测依据','text-button',()=>cryptoEvidence(report,prediction.evidenceIds)));row.append(details);}
      forecasts.append(row);
    }
    card.append(forecasts,node('p','crypto-bias '+out.bias,'当前规则趋势：'+cryptoBias[out.bias]),node('p','muted','过去 7 天 '+(out.return7d==null?'—':out.return7d.toFixed(2)+'%')+' / 过去 30 天 '+(out.return30d==null?'—':out.return30d.toFixed(2)+'%')));
    if(out.hourly){const h=out.hourly;card.append(node('p','muted','小时技术面 · 截止 '+cryptoDate(h.asOf)+' · 24 小时动量 '+(h.return24h==null?'—':h.return24h.toFixed(2)+'%')+' · RSI14 '+(h.rsi14==null?'—':h.rsi14.toFixed(1))+' · 24 小时波动 '+(h.volatility24h==null?'—':h.volatility24h.toFixed(2)+'%')));}
    const details=cryptoDetails(out.coin+'-research','研究摘要、相反证据与规则依据');
    details.append(node('p','muted','日线截止 '+cryptoDate(out.asOf)+' · '+(out.quality==='complete'?'价格与宏观观测齐备':out.quality==='stale'?'日线过期':'存在资料缺口')),node('p','',out.close==null?'暂无有效日线收盘价':marketNumber(out.close)+' USDT · 已收盘日线'));
    if(out.hourly)details.append(node('p','muted','小时 MA6 '+(out.hourly.ma6==null?'—':marketNumber(out.hourly.ma6))+' / MA24 '+(out.hourly.ma24==null?'—':marketNumber(out.hourly.ma24))+' · 24 小时量能比 '+(out.hourly.volumeRatio24h==null?'—':out.hourly.volumeRatio24h.toFixed(2))));
    if(out.technical){details.append(node('h4','','多周期结构 · '+(cryptoRegime[out.technical.regime]??'未分类')),node('p','muted',out.technical.reason));for(const f of out.technical.frames??[]){const row=node('div','crypto-tech-frame');row.append(node('strong','',({'1h':'1小时','4h':'4小时','1d':'日线'})[f.period]+' · '+(f.fresh?cryptoFactorDirection(f.direction):'不足或过期')),node('p','muted','EMA12/26 '+cryptoNumber(f.ema12)+' / '+cryptoNumber(f.ema26)+' · RSI14 '+cryptoNumber(f.rsi14)),node('p','muted','MACD / 信号 '+cryptoNumber(f.macd)+' / '+cryptoNumber(f.signal)+' · ATR14 '+cryptoNumber(f.atr14)),node('p','muted','前20根支撑 / 压力 '+cryptoNumber(f.support)+' / '+cryptoNumber(f.resistance)));details.append(row);}}
    if(out.positioning){const p=out.positioning;details.append(node('h4','','合约公开快照'),node('p','muted','资金费率 '+(p.fundingRate===undefined?'缺失':(p.fundingRate*100).toFixed(5)+'%')+' · 取价 '+cryptoDate(p.fundingAt)),node('p','muted','未平仓名义金额 '+(p.openInterestUsd===undefined?'缺失':marketNumber(p.openInterestUsd)+' 美元')+(p.openInterestChangePct===undefined?'；尚无可比变化样本':'；较 '+cryptoDate(p.previousAt)+' 变化 '+p.openInterestChangePct.toFixed(2)+'%')+'。此数据不代表买卖方向，未包含爆仓数据。'));}
    if(out.modelSummary)details.append(node('small','muted','DeepSeek 研究摘要'),node('p','crypto-model-summary',out.modelSummary));
    for(const [label,rows] of [['顺风证据',out.bullish],['逆风与相反证据',out.bearish]]){if(rows.length){details.append(node('h4','',label));for(const row of rows){const p=node('p','',row.text+' ');p.append(button('来源','text-button',()=>cryptoEvidence(report,row.evidenceIds)));details.append(p);}}}
    for(const scenario of out.scenarios){details.append(node('h4','',scenario.name),node('p','',scenario.trigger),node('p','muted','失效条件：'+scenario.invalidation));}
    details.append(node('h4','','完整规则依据'));for(const row of out.reasons){const p=node('p','',row.text+' ');if(row.evidenceIds.length)p.append(button('来源','text-button',()=>cryptoEvidence(report,row.evidenceIds)));details.append(p);}card.append(details);return card;
  }));
  $('#crypto-macro').replaceChildren(...(report?.macro??[]).map(row=>{const block=node('div','crypto-row');block.append(cryptoLink(row.name,row.url),node('strong','',row.value===null?'—':marketNumber(row.value)+(row.id==='DGS10'?'%':'')),node('span','muted',(row.date??'无观测')+(row.stale?' · 过期或缺失':'')),node('span','muted','五个观测变化 '+(row.change5===null?'—':row.change5.toFixed(2)+(row.id==='DGS10'?' 个百分点':'%'))));return block;}));
  const alerts=$('#crypto-alerts');alerts.replaceChildren();
  if(!data.alerts.length)alerts.append(node('p','market-empty','尚无重要变化预警。首次检查建立基线，避免把旧消息重新推送。'));
  for(const alert of data.alerts.slice(0,10)){const block=node('div','crypto-news-row');block.append(node('strong','',alert.title),node('p','',alert.reason));const foot=node('div','crypto-section-head');foot.append(node('small','muted',cryptoDate(alert.at)+' · '+({pending:'已记录，等待提醒条件',sending:'正在提交提醒通道',sent:'已提交提醒通道',failed:'提醒通道提交失败',uncertain:'上次提醒结果待核对',expired:'提醒已过期'})[alert.delivery]));if(alert.reportId)foot.append(button('查看报告','text-button',()=>void showCryptoReport(alert.reportId)));if(alert.itemId)foot.append(button('查看来源','text-button',()=>void showSource(alert.itemId)));if(!alert.readAt)foot.append(button('标记已读','text-button',async()=>{try{await api('/api/crypto/alerts/'+alert.id+'/read',{});await refreshCrypto(true);}catch(e){toast(e.message,true);}}));else foot.append(node('small','muted','已读'));block.append(foot);alerts.append(block);}
  renderCryptoNews();
  $('#crypto-history').replaceChildren(...data.reports.slice(0,12).map(row=>{const block=node('div','crypto-section-head crypto-history-row');block.append(node('span','',cryptoDate(row.at)),node('small','muted',row.mode==='model-api'?'模型 API':'规则研判'),button('查看快照','text-button',()=>void showCryptoReport(row.id)));return block;}));
  const stats=data.reviewStats,dailyCount=stats.dailyEvaluated??0,otherCount=Math.max(0,stats.evaluated-dailyCount);
  const pending=Number.isFinite(stats.dailyPending)?'正式 1 天预测 '+stats.dailyPending+' 条等待到期或对应小时价格。':'等待每日正式样本统计。';
  $('#crypto-review-summary').textContent=(dailyCount?'每日正式预测已核对 '+dailyCount+' 条，命中 '+(stats.dailyMatched??0)+' 条。':'尚无到期的正式 1 天预测，需满 24 小时且取得对应价格后才能复盘。')+pending+(otherCount?'另保留 '+otherCount+' 条历史或日内记录，不混入每日反馈样本。':'')+'主观把握与历史命中都不是上涨概率，准确度是否改善仍需后续检验。';
  $('#crypto-reviews').replaceChildren(...data.reviews.slice(0,10).map(row=>{const model=row.basis==='model',daily=model&&row.days===1&&row.primary===true,direction=model?(cryptoDirection[row.predictionDirection]??'方向未记录'):'规则趋势';const result=row.matched===null?'未计入命中':row.matched?(row.predictionDirection==='range'?'区间命中':'方向命中'):(row.predictionDirection==='range'?'区间未命中':'方向未命中');return node('div','crypto-row',(daily?'每日正式预测':model?'历史 / 日内模型记录':'旧版规则')+' · '+row.coin+' · '+row.days+' 天 · '+direction+' · 实际 '+row.change.toFixed(2)+'% · '+result+' · 取价 '+cryptoDate(row.priceAt));}));
  renderCryptoLearning(data);
  $('#crypto-sources').replaceChildren(...(report?.sources??[]).map(source=>{const row=node('div','crypto-source');row.append(cryptoLink(source.name,source.url),node('span',source.ok?'':'crypto-warning',source.ok?'成功 · '+source.count+' 条':source.error),node('small','muted',cryptoDate(source.at)));return row;}));
}
function renderCryptoIntelligence(data){
  const root=$('#crypto-intelligence'),calendar=$('#crypto-calendar'),snapshot=data.intelligence;if(!root||!calendar)return;root.replaceChildren();calendar.replaceChildren();
  if(!snapshot){root.append(node('p','muted','国际事件模块等待首次检查。'));calendar.append(node('p','muted','官方日程等待首次读取。'));return;}
  const ready=(snapshot.sources??[]).filter(s=>s.ok).length;root.append(node('p','muted','快讯来源 '+ready+'/'+(snapshot.sources?.length??0)+' 连通 · 最近扫描 '+cryptoDate(snapshot.at)+'。发布与发现之间可能有订阅延迟。'));
  if(snapshot.error)root.append(node('p','crypto-warning',snapshot.error));for(const source of (snapshot.sources??[]).filter(s=>!s.ok))root.append(node('p','crypto-warning',source.name+'：'+source.error));
  const events=(snapshot.events??[]).filter(e=>e.stage!=='expired').slice(0,8);if(!events.length)root.append(node('p','market-empty','暂无可跟踪的国际主题；没有事件不代表全球没有风险。'));
  for(const event of events){const row=node('article','crypto-news-row');row.append(node('strong','',event.title),node('small','muted',(cryptoEventStage[event.stage]??event.stage)+' · '+(event.risk==='downside'?'下行风险场景':event.risk==='relief'?'缓和信号':'方向待判断')+' · '+event.publishers.join('、')),node('p','muted',event.description),node('small','muted','来源时间 '+cryptoDate(event.publishedAt)+' · 首次发现 '+cryptoDate(event.firstSeenAt)));
    row.append(button('查看事件演变','text-button',()=>{$('#source-title').textContent=event.title;$('#source-meta').textContent='风险筛查主题 · 不等于事实核验';$('#source-body').textContent='首次发现 '+cryptoDate(event.firstSeenAt)+'\n来源 '+event.publishers.join('、')+'\n'+event.url+'\n\n'+(event.history??[]).map(h=>'发现 '+cryptoDate(h.at)+' / 来源 '+cryptoDate(h.publishedAt)+' · '+(cryptoEventStage[h.stage]??h.stage)+' · '+(h.risk==='downside'?'下行风险场景':h.risk==='relief'?'缓和信号':'方向待判断')).join('\n');$('#source-dialog').showModal();}));root.append(row);}
  const upcoming=(snapshot.calendar??[]).filter(e=>e.at>=Date.now()).slice(0,8);if(!upcoming.length)calendar.append(node('p','market-empty','当前没有已取得的未来官方日程；来源覆盖与时效见状态。'));
  for(const event of upcoming){const row=node('article','crypto-news-row'),when=event.timePrecision==='day'?new Date(event.at).toLocaleDateString('zh-CN',{timeZone:'America/New_York'})+'（美东日期，时刻未提供）':cryptoDate(event.at)+'（北京时间）';row.append(cryptoLink(event.title,event.url),node('strong','',when),node('small','muted',event.source+' · 更新 '+cryptoDate(event.observedAt)),node('p','muted',event.note));if(Date.now()-event.observedAt>172800000)row.append(node('p','crypto-warning','来源已过期，暂停事前提醒'));calendar.append(row);}
}
function renderCryptoLearning(data){
  const learning=$('#crypto-learning'),daily=$('#crypto-daily'),feedback=data.learning;
  if(learning){learning.replaceChildren();
    if(!feedback)learning.append(node('p','muted','每日复盘反馈正在准备；不会使用未到期结果或补造历史样本。'));
    else{
      learning.append(node('p','muted',feedback.sampleCount?'已完成 '+feedback.sampleCount+' 条真实每日样本。只统计反馈截止时间以前已完成的结果，供后续预测参考，不回写旧预测；误判原因仍是待验证假设。':'目前完成样本为 0，等待首个 24 小时正式预测到期。不会把日内多次更新当作多个独立日样本。'));
      if(feedback.note)learning.append(node('p','muted',feedback.note));
      for(const item of feedback.byCoin??[]){const block=node('article','crypto-feedback-coin');block.append(node('h4','',item.coin+' · '+item.sampleCount+' 条已完成日样本'),node('p','',item.sampleCount?'正式预测命中 '+item.matched+'/'+item.sampleCount:'尚无已完成样本，暂不报告命中率'),node('p','muted','历史表现先验：'+cryptoWeights(item.recommendedWeights)+'；本轮最终比例另按事件与技术状态动态计算。'),node('p','muted','分项判断对照：消息面 '+(item.news?.correct??0)+'/'+(item.news?.samples??0)+'；技术面 '+(item.technical?.correct??0)+'/'+(item.technical?.samples??0)+'。这不等于消息或技术面的因果贡献。'));
        if(item.lessons?.length){const list=node('ul');for(const lesson of item.lessons)list.append(node('li','',lesson));block.append(list);}
        if(item.recentErrors?.length){const details=cryptoDetails('learning-'+item.coin,'近期误判与原始判断');for(const error of item.recentErrors.slice(0,3)){const row=node('div','crypto-news-row');row.append(node('p','',cryptoDate(error.at)+' · 原预测 '+cryptoFactorDirection(error.predicted)+' / 实际 '+cryptoFactorDirection(error.actual)));if(error.thesis)row.append(node('p','muted','当时理由：'+error.thesis));if(/^[a-f0-9]{24}$/.test(error.reportId??''))row.append(button('查看原判断','text-button',()=>void showCryptoReport(error.reportId)));details.append(row);}block.append(details);}learning.append(block);
      }
      learning.append(node('small','muted','反馈截止 '+cryptoDate(feedback.asOf)+' · '+(feedback.policyVersion??'策略版本未提供')+'。权重调整是经验校正，不代表模型已重新训练或准确率必然提高。'));
    }
  }
  if(daily){daily.replaceChildren(node('p','muted','每天每币第一份有效 1 天预测形成正式样本并冻结。日内滚动判断仍可查看，但不重复计入每日成绩。'));
    const samples=(data.dailySamples??[]).filter(sample=>sample.primary===true).slice(0,14);
    if(!samples.length)daily.append(node('p','market-empty','尚未形成每日正式样本；模型和数据可用后会自动记录。'));
    for(const sample of samples){const block=node('article','crypto-daily-sample');block.append(node('strong','',(sample.dailyKey??'正式日样本')+' · 发布 '+cryptoDate(sample.at)));
      for(const out of sample.outlooks??[]){const p=out.predictions?.find(p=>p.days===1&&p.basis==='model'&&p.direction!=='insufficient');if(!p)continue;block.append(node('p','',out.coin+' · 24 小时预测 '+cryptoFactorDirection(p.direction)+' · 参考现价 '+(out.close==null?'缺失':marketNumber(out.close)+' USDT')+' · 到期 '+cryptoDate(sample.at+86400000)));}
      if(/^[a-f0-9]{24}$/.test(sample.id??''))block.append(button('查看冻结判断','text-button',()=>void showCryptoReport(sample.id)));daily.append(block);
    }
  }
}
function renderCryptoNews(){rememberCryptoDetails();const container=$('#crypto-news'),coin=$('#crypto-coin').value,query=$('#crypto-search').value.trim().toLowerCase();const rows=(cryptoView.data?.news??[]).filter(x=>(!coin||x.coins.includes(coin))&&(!query||(x.title+' '+x.excerpt+' '+(x.chinese?.title??'')+' '+(x.chinese?.excerpt??'')+' '+x.topics.join(' ')).toLowerCase().includes(query))).slice(0,35);
  if(!rows.length){container.replaceChildren(node('p','market-empty','暂无符合筛选条件的事件；来源不可用时会显示在来源健康中。'));return;}
  container.replaceChildren(...rows.map(news=>{const row=node('article','crypto-news-row'),zh=cryptoChinese(news);const date=news.publishedAt?(news.datePrecision==='day'?new Date(news.publishedAt).toISOString().slice(0,10)+'（发布日期）':cryptoDate(news.publishedAt)):news.updatedAt?cryptoDate(news.updatedAt)+'（来源更新时间）':'发布时间未提供';row.append(node('small','crypto-news-meta',(cryptoSourceType[news.type]??news.type)+' · '+news.publishers.join('、')+' · '+date),node('small',zh.ready?'muted':'crypto-warning',zh.label),cryptoLink(zh.title,news.url),node('p','',(zh.excerpt??'').slice(0,400)),node('small','muted',news.topics.join(' / ')+' · 相关 '+news.coins.join('、')+(news.sourceIds.length>1?' · 相同标题已归并':'')));const original=cryptoDetails('news-'+news.id,'查看原文与来源');original.classList.add('crypto-news-original');original.append(node('p','',news.title),node('p','',news.excerpt),cryptoLink('打开原文',news.url));if(news.chinese?.at)original.append(node('small','muted','中文处理时间 '+cryptoDate(news.chinese.at)));if(news.chinese?.status==='failed')original.append(node('p','crypto-warning','本条中文转换失败，保留原文等待重试。'));row.append(original);return row;}));
}
async function showCryptoReport(id){try{const r=await api('/api/crypto/reports/'+id);$('#source-title').textContent='币圈预测与研判快照';$('#source-meta').textContent=cryptoDate(r.forecastAt??r.at)+' · '+r.id+(r.daily?' · '+r.daily.key+' · '+(r.daily.primary?'每日正式样本':'日内更新'):'');$('#source-body').textContent=r.outlooks.map(o=>o.coin+'\n'+(o.predictions?.length?o.predictions.map(p=>cryptoPredictionText(p,r.forecastAt??r.at)).join('\n\n'):'旧版报告：未生成模型未来走势预测。')+'\n\n当前规则趋势：'+cryptoBias[o.bias]+'\n过去 7 天 '+(o.return7d==null?'—':o.return7d.toFixed(2)+'%')+'；过去 30 天 '+(o.return30d==null?'—':o.return30d.toFixed(2)+'%')+'\n'+o.reasons.map(x=>x.text).join('\n')+'\n研究摘要：'+(o.modelSummary??'无模型补充')).join('\n\n')+'\n\n协作产物\n'+(r.collaboration??[]).map(step=>step.role+' · '+cryptoDate(step.at)+'\n'+step.outlooks.map(o=>o.coin+'：'+o.summary+'\n'+[...o.bullish,...o.bearish].map(p=>p.text+' ['+p.evidenceIds.join(', ')+']').join('\n')+(o.predictions?.length?'\n'+o.predictions.map(p=>cryptoPredictionText(p,r.forecastAt??r.at)).join('\n'):'' )).join('\n')).join('\n\n')+'\n\n当时证据\n'+r.evidence.map(e=>e.id+' '+cryptoEvidenceText(r,e)).join('\n\n');$('#source-dialog').showModal();}catch(e){toast(e.message,true);}}
async function cryptoSettings(values){try{await api('/api/crypto/settings',values);await refreshCrypto(true);}catch(e){toast(e.message,true);await refreshCrypto(true);}}
$('#crypto-check').addEventListener('click',async()=>{try{await api('/api/crypto/check',{});await refreshCrypto(true);}catch(e){toast(e.message,true);}});
$('#crypto-pause').addEventListener('click',()=>void cryptoSettings({enabled:!cryptoView.data?.settings.enabled}));
$('#crypto-model').addEventListener('change',e=>void cryptoSettings({useModel:e.target.checked}));
$('#crypto-notify').addEventListener('change',e=>void cryptoSettings({notify:e.target.checked}));
$('#crypto-coin').addEventListener('change',renderCryptoNews);$('#crypto-search').addEventListener('input',renderCryptoNews);
if(location.hash==='#market')void refreshCrypto(true);
