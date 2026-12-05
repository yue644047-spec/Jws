import { Operations } from '../lifecycle.ts';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import { atomicWrite } from '../atomic.ts';
import type { Store } from '../store.ts';
import type { Notifier } from '../assistant/notify.ts';
import { dayKey, isQuiet } from '../assistant/time.ts';
import { analyze, BIAS_LABEL, reviewReports } from './analysis.ts';
import { candleUrl, DAY, FEEDS, fetchText, fredUrl, hash, hourlyUrl, MACROS, mergeNews, parseCandles, parseHourlyCandles, parseCsv, parseFeed, parseSpot, spotUrl } from './sources.ts';
import { buildDailyFeedback } from './learning.ts';
import { GlobalIntelligence } from './intelligence.ts';
import { fundingUrl, interestUrl, parseFunding, parseInterest } from './positioning.ts';
import { requiredGlobalEvidence, weightPreview } from './weights.ts';
import { feedbackMarkdown, reportMarkdown, writeDailyArchives } from './daily-export.ts';
import { apiModel, MODEL_PROMPT_VERSION, validateModel } from './model.ts';
import type { ModelCall } from './model.ts';
import { ChineseArchive } from './localize.ts';
import type { LocalizeCall } from './localize.ts';
import type { MobileNotice } from '../mobile/service.ts';
import { COINS } from './types.ts';
import type { Alert, Candle, Coin, CryptoRun, CryptoSettings, EarlyAlert, Forecast, News, Observation, Positioning, Report, Review, SourceStatus } from './types.ts';

type State={version:1;settings:CryptoSettings;run:CryptoRun|null;latest:string|null;reports:{id:string;at:number;mode:string}[];
  news:News[];processedNews?:string[];alerts:Alert[];forecasts:Forecast[];reviews:Review[];lastNotifyAt:number;noticeDay:string;noticeCount:number};
export class CryptoError extends Error {status:number;constructor(status:number,message:string){super(message);this.status=status;}}
export type CryptoOptions={clock?:()=>number;fetchText?:(url:string,signal?:AbortSignal)=>Promise<string>;model?:ModelCall;translate?:LocalizeCall;notify?:Notifier;mobile?:(notice:MobileNotice)=>{queued:boolean};mobileAvailable?:()=>boolean;mobileEligible?:(createdAt:number)=>boolean};
export const DEFAULT_CRYPTO:CryptoSettings={enabled:true,intervalMs:1_800_000,useModel:true,notify:true,dailyLimit:3};
export function validateSettings(value:unknown):CryptoSettings {
  const row=value as CryptoSettings;
  if(!row||typeof row.enabled!=='boolean'||typeof row.useModel!=='boolean'||typeof row.notify!=='boolean'||!Number.isInteger(row.intervalMs)||row.intervalMs<900_000||row.intervalMs>DAY||!Number.isInteger(row.dailyLimit)||row.dailyLimit<0||row.dailyLimit>10)throw new CryptoError(400,'币圈设置无效：间隔需 15 分钟至 24 小时，每日提醒上限 0–10');
  return{enabled:row.enabled,intervalMs:row.intervalMs,useModel:row.useModel,notify:row.notify,dailyLimit:row.dailyLimit};
}
export class CryptoService {
  private operations = new Operations();
  private cfg:Config;private store:Store;private options:CryptoOptions;private clock:()=>number;private fetchText:NonNullable<CryptoOptions['fetchText']>;
  private root:string;private state:State;private timer?:ReturnType<typeof setInterval>;private deliveryTimer?:ReturnType<typeof setInterval>;
  private chineseArchive:ChineseArchive;
  private intelligence:GlobalIntelligence;
  private busy=false;private stopped=false;private controller?:AbortController;private flight:Promise<void>|null=null;private delivering=false;
  constructor(cfg:Config,store:Store,options:CryptoOptions={}){
    this.cfg=cfg;this.store=store;this.options=options;this.clock=options.clock??Date.now;this.fetchText=options.fetchText??fetchText;
    this.root=join(cfg.dataDir,'crypto');mkdirSync(join(this.root,'reports'),{recursive:true});
    mkdirSync(join(this.root,'observations'),{recursive:true});this.chineseArchive=new ChineseArchive(this.root,cfg,{clock:this.clock,translate:options.translate});
    const path=join(this.root,'state.json');
    if(existsSync(path)){
      this.state=JSON.parse(readFileSync(path,'utf8'));
      if(this.state.version!==1||!Array.isArray(this.state.reports)||!Array.isArray(this.state.alerts)||!Array.isArray(this.state.forecasts)||!Array.isArray(this.state.reviews)||!Array.isArray(this.state.news))throw new Error('币圈状态文件无效，原文件已保留');
      this.state.settings=validateSettings(this.state.settings);
      this.state.processedNews??=this.state.news.map(row=>row.id);
      if(this.state.run?.status==='running'){this.state.run.status='interrupted';this.state.run.error='上次运行中断，保留历史报告；可重新检查';this.state.run.finishedAt=this.clock();}
      for(const alert of this.state.alerts)if(alert.delivery==='sending'){alert.delivery='uncertain';alert.error='上次提醒期间中断，未自动重复发送';}
      this.save();
    }else this.state={version:1,settings:{...DEFAULT_CRYPTO},run:null,latest:null,reports:[],news:[],processedNews:[],alerts:[],forecasts:[],reviews:[],lastNotifyAt:0,noticeDay:'',noticeCount:0};
    this.intelligence=new GlobalIntelligence(this.root,this.clock,this.fetchText,alert=>this.earlyAlert(alert));this.exportDaily();
  }
  private reportFailure(error:unknown){if(!this.state.run)return;this.state.run.status='failed';this.state.run.error='后台检查未完成：'+(error instanceof Error?error.message.slice(0,500):'处理失败');this.state.run.finishedAt=this.clock();try{this.save();}catch(saveError){this.state.run.error+='；失败状态保存未完成：'+(saveError instanceof Error?saveError.message.slice(0,200):'写入失败');}}
  private save(){atomicWrite(join(this.root,'state.json'),JSON.stringify(this.state,null,2)+'\n');}
  start(){this.stopped=false;this.intelligence.resume();if(this.timer||!this.state.settings.enabled||this.cfg.demo)return;
    this.intelligence.start();
    this.timer=setInterval(()=>{void this.check().catch(error=>this.reportFailure(error));},this.state.settings.intervalMs);this.timer.unref?.();
    this.deliveryTimer=setInterval(()=>{void this.flushAlerts().catch(error=>this.reportFailure(error));},60_000);this.deliveryTimer.unref?.();
    void this.check().catch(error=>this.reportFailure(error));
  }
  stop(){this.stopped=true;this.intelligence.stop();if(this.timer)clearInterval(this.timer);if(this.deliveryTimer)clearInterval(this.deliveryTimer);this.timer=undefined;this.deliveryTimer=undefined;
    this.controller?.abort();if(this.busy&&this.state.run){this.state.run.status='interrupted';this.state.run.error='运行已停止，上次完整报告保留';this.state.run.finishedAt=this.clock();this.save();}}
  async dispose(): Promise<void> {
    let stopError: unknown;
    try { this.stop(); } catch (error) { stopError = error; }
    await Promise.allSettled([this.intelligence.dispose(), ...(this.flight ? [this.flight] : [])]);
    await this.operations.idle();
    if (stopError) throw stopError;
  }
  settings(input:unknown){if(this.busy)throw new CryptoError(409,'本轮正在运行，完成后再修改设置');
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(key=>!Object.keys(DEFAULT_CRYPTO).includes(key)))throw new CryptoError(400,'包含未知的币圈设置');
    const settings=validateSettings({...this.state.settings,...input});this.state.settings=settings;this.save();this.stop();this.start();return settings;
  }
  status(){const report=this.state.latest?this.report(this.state.latest):null;
    const reviewed=new Set(this.state.reviews.map(r=>r.reportId+':'+r.coin+':'+r.days));
    const pending=(modelOnly=false)=>this.state.forecasts.reduce((count,f)=>count+f.outlooks.filter(x=>x.close).reduce((sum,o)=>sum+f.horizons.filter(h=>{const p=o.predictions?.find(p=>p.days===h.days);return !reviewed.has(f.id+':'+o.coin+':'+h.days)&&(o.predictions?!!p&&p.basis==='model'&&p.direction!=='insufficient':!modelOnly&&o.bias!=='insufficient');}).length,0),0);
    const scored=this.state.reviews.filter(x=>x.matched!==null);
    const modelReviews=this.state.reviews.filter(r=>r.basis==='model');
    const dailyReviews=modelReviews.filter(r=>r.days===1&&r.primary===true);
    const learning=buildDailyFeedback(this.state.forecasts,this.state.reviews,this.clock());
    const {news:_watchNews,...intelligence}=this.intelligence.snapshot();
    return{settings:this.state.settings,busy:this.busy,run:this.state.run,report,intelligence,news:this.state.news.slice(0,100),reports:this.state.reports.slice(0,60),alerts:this.state.alerts.slice(0,100),
      learning,dailySamples:this.state.forecasts.filter(f=>f.primary===true&&f.dailyKey).slice(-14).reverse(),
      reviews:this.state.reviews.slice(-100).reverse(),reviewStats:{evaluated:this.state.reviews.length,directional:scored.length,matched:scored.filter(x=>x.matched).length,pending:pending(),modelPending:pending(true),modelEvaluated:modelReviews.length,modelMatched:modelReviews.filter(r=>r.matched).length,modelDirectional:modelReviews.filter(r=>['up','down'].includes(r.predictionDirection??'')).length,dailyEvaluated:dailyReviews.length,dailyMatched:dailyReviews.filter(r=>r.matched).length,dailyPending:this.state.forecasts.filter(f=>f.primary&&f.dailyKey).reduce((n,f)=>n+f.outlooks.filter(o=>o.close&&o.predictions?.some(p=>p.days===1&&p.basis==='model'&&p.direction!=='insufficient')&&!reviewed.has(f.id+':'+o.coin+':1')).length,0)},
      localization:{total:this.state.news.length,ready:this.state.news.filter(n=>['translated','original-zh'].includes(n.chinese?.status??'')).length,failed:this.state.news.filter(n=>n.chinese?.status==='failed').length},
      delivery:{desktop:this.cfg.desktopReminders,mobile:this.options.mobileAvailable?.()??false},model:this.cfg.modelApi?{provider:this.cfg.modelApi.provider,model:this.cfg.modelApi.model}:null,modelApiError:this.cfg.modelApiError??null,modeDescription:'国际事件每5分钟独立扫描，官方日程事前提醒；按时效、来源、消化判断和多周期状态动态分配技术/消息作用；每日到期复盘，权重不是概率'};
  }
  report(id:string):Report {if(!/^[a-f0-9]{24}$/.test(id))throw new CryptoError(400,'报告标识无效');const file=join(this.root,'reports',id+'.json');if(!existsSync(file))throw new CryptoError(404,'报告不存在');return JSON.parse(readFileSync(file,'utf8'));}
  readAlert(id:string){const alert=this.state.alerts.find(x=>x.id===id);if(!alert)throw new CryptoError(404,'提醒不存在');alert.readAt=this.clock();this.save();return alert;}
  notificationPolicy(){return{notify:this.state.settings.notify,dailyLimit:this.state.settings.dailyLimit};}
  async marketAlert(itemId:string){
    if(this.stopped)return;const item=this.store.get(itemId);if(!item||item.source!=='okx')return;
    const id=hash('market:'+item.id);if(this.state.alerts.some(row=>row.id===id))return;
    const now=this.clock();this.state.alerts.unshift({id,reportId:this.state.latest,at:now,expiresAt:now+DAY,title:item.title,reason:item.text,evidenceIds:[],itemId:item.id,readAt:null,delivery:'pending',attempts:0,lastAttemptAt:null,sentAt:null,error:''});
    this.state.alerts=this.state.alerts.slice(0,500);this.save();await this.flushAlerts();
  }
  requestCheck(){if(!this.busy&&!this.stopped)void this.check(true).catch(error=>this.reportFailure(error));return this.state.run;}
  async checkIntelligence(force=false){await this.intelligence.check(force);}
  private async earlyAlert(a:EarlyAlert){if(this.stopped)return;const id=hash('early:'+a.key);if(this.state.alerts.some(row=>row.id===id))return;
    if(a.phase==='ahead-1h')for(const old of this.state.alerts)if(old.eventId===a.eventId&&old.phase==='ahead-24h'&&['pending','failed'].includes(old.delivery)){old.delivery='expired';old.error='已由更临近的1小时提醒替代';}
    this.state.alerts.unshift({id,reportId:this.state.latest,at:a.at,expiresAt:a.expiresAt,title:a.title,reason:a.reason,evidenceIds:a.evidenceIds,itemId:null,readAt:null,delivery:'pending',attempts:0,lastAttemptAt:null,sentAt:null,error:'',phase:a.phase,eventId:a.eventId,scheduledAt:a.scheduledAt,publishedAt:a.publishedAt,priority:a.priority});this.state.alerts=this.state.alerts.slice(0,500);this.save();await this.flushAlerts();}
  async check(forceModel=false):Promise<void>{if(this.flight)return this.flight;if(this.stopped)return;
    this.flight=this.run(forceModel).finally(()=>{this.flight=null;});return this.flight;
  }
  private stage(role:string,status:'running'|'done'|'degraded'|'failed',summary:string){
    const run=this.state.run!;const found=run.stages.find(x=>x.role===role);if(found)Object.assign(found,{status,summary,at:this.clock()});else run.stages.push({role,status,summary,at:this.clock()});this.save();
  }
  private async run(forceModel:boolean){this.busy=true;const now=this.clock();this.controller=new AbortController();const signal=this.controller.signal;
    const deadline=setTimeout(()=>this.controller?.abort(),480_000);deadline.unref?.();
    this.state.run={id:hash('run-'+now),startedAt:now,finishedAt:null,status:'running',stages:[],error:''};
    try {
      this.save();
      this.stage('国际事件','running','独立快讯与官方日历检查；风险初报不等待模型研判');
      await this.intelligence.check(forceModel);if(signal.aborted)return;
      this.stage('国际事件',this.intelligence.snapshot().error?'degraded':'done','每5分钟扫描国际与政策来源，日程提前提醒；消息初报不等于事实核验');
      this.stage('采集','running','并行读取三币已收盘小时线、日线、宏观观测与公开资讯');
      const candles:Partial<Record<Coin,Candle[]>>={},hourly:Partial<Record<Coin,Candle[]>>={},fourHourly:Partial<Record<Coin,Candle[]>>={},positioning:Partial<Record<Coin,Positioning>>={},spots:Partial<Record<Coin,{price:number;at:number}>>={},series:Record<string,Observation[]>={},incoming:News[]=[],sources:SourceStatus[]=[];
      const previousReport=this.state.latest?this.report(this.state.latest):null;
      const tasks=[
        ...COINS.map(coin=>({id:'price-'+coin,name:coin+' UTC 日线',url:candleUrl(coin),kind:'price',parse:(text:string)=>{candles[coin]=parseCandles(text,now);return candles[coin]!.length;}})),
        ...COINS.map(coin=>({id:'hourly-'+coin,name:coin+' 已收盘小时线',url:hourlyUrl(coin),kind:'price',parse:(text:string)=>{hourly[coin]=parseHourlyCandles(text,now);return hourly[coin]!.length;}})),
        ...COINS.map(coin=>({id:'four-hour-'+coin,name:coin+' 已收盘4小时线',url:hourlyUrl(coin).replace('bar=1H','bar=4H'),kind:'price',parse:(text:string)=>{fourHourly[coin]=parseCandles(text,now,4*3600000);return fourHourly[coin]!.length;}})),
        ...COINS.map(coin=>({id:'funding-'+coin,name:coin+' 永续资金费率',url:fundingUrl(coin),kind:'price',parse:(text:string)=>{positioning[coin]={...positioning[coin],...parseFunding(text,coin,this.clock())};return 1;}})),
        ...COINS.map(coin=>({id:'interest-'+coin,name:coin+' 永续持仓量',url:interestUrl(coin),kind:'price',parse:(text:string)=>{positioning[coin]={...positioning[coin],...parseInterest(text,coin,this.clock(),previousReport?.outlooks.find(o=>o.coin===coin)?.positioning)};return 1;}})),
        ...COINS.map(coin=>({id:'spot-'+coin,name:coin+' 研判起点现价',url:spotUrl(coin),kind:'price',parse:(text:string)=>{spots[coin]=parseSpot(text,coin,now);return 1;}})),
        ...MACROS.map(spec=>({id:'macro-'+spec.id,name:spec.name,url:fredUrl(spec.id,now),kind:'macro',parse:(text:string)=>{series[spec.id]=parseCsv(text,spec.id,now);return series[spec.id].length;}})),
        ...FEEDS.map(source=>({id:source.id,name:source.name,url:source.url,kind:source.type,parse:(text:string)=>{const rows=parseFeed(text,source,now);incoming.push(...rows);return rows.length;}}))
      ];
      let next=0;
      await Promise.all(Array.from({length:4},async()=>{while(next<tasks.length&&!signal.aborted){const task=tasks[next++];try{const text=await this.fetchText(task.url,signal);if(signal.aborted)break;const count=task.parse(text);sources.push({id:task.id,name:task.name,url:task.url,kind:task.kind,ok:true,at:this.clock(),error:'',count});}catch(error){if(signal.aborted)break;sources.push({id:task.id,name:task.name,url:task.url,kind:task.kind,ok:false,at:this.clock(),error:error instanceof Error?error.message:'采集失败',count:0});}}}));
      if(signal.aborted)return;
      const previousNews=this.state.news, oldIds=new Set(this.state.processedNews);this.state.news=mergeNews(previousNews,[...incoming,...this.intelligence.snapshot().news],now);
      this.stage('采集',sources.some(x=>!x.ok)?'degraded':'done',sources.filter(x=>x.ok).length+'/'+sources.length+' 个来源成功；失败来源不会补造数据');
      this.stage('中文归档','running','自动翻译新增与已采集资讯，中文主档和原文分别保存');
      this.state.news=await this.chineseArchive.process(this.state.news,signal);if(signal.aborted)return;
      await this.intelligence.ingest(this.state.news);if(signal.aborted)return;
      const ready=this.state.news.filter(n=>['translated','original-zh'].includes(n.chinese?.status??'')).length;
      atomicWrite(join(this.root,'news','index.md'),'# 中文资讯索引\n\n已中文化 '+ready+'/'+this.state.news.length+' 条。原始标题与摘要保存在 news-original 目录。\n\n'+this.state.news.map(n=>'- ['+((n.chinese?.title||'待中文化资讯').replace(/[\r\n\[\]<>]/g,' '))+']('+n.id+'.md) · '+n.publishers.join('、')).join('\n')+'\n');
      this.stage('中文归档',ready===this.state.news.length?'done':'degraded',ready+'/'+this.state.news.length+' 条资讯已中文存储，其余待翻译或重试');
      await Promise.all(COINS.map(async coin=>{const source=sources.find(s=>s.id==='spot-'+coin)!;try{const quote=parseSpot(await this.fetchText(spotUrl(coin),signal),coin,this.clock());if(signal.aborted)return;spots[coin]=quote;Object.assign(source,{ok:true,at:this.clock(),count:1,error:''});}catch(error){if(signal.aborted)return;delete spots[coin];Object.assign(source,{ok:false,at:this.clock(),count:0,error:error instanceof Error?error.message:'预测现价刷新失败'});}}));if(signal.aborted)return;
      const completed=new Set(this.state.reviews.map(r=>r.reportId+':'+r.coin+':'+r.days));
      for(const coin of COINS){const target=this.state.forecasts.filter(f=>f.primary&&f.horizons.some(h=>h.days===1)&&f.at+DAY<=this.clock()&&f.outlooks.some(o=>o.coin===coin&&o.predictions?.some(p=>p.days===1&&p.basis==='model'&&p.direction!=='insufficient'))&&!completed.has(f.id+':'+coin+':1')).map(f=>f.at+DAY).sort((a,b)=>a-b).find(t=>!(hourly[coin]??[]).some(c=>c.closeAt>=t&&c.closeAt<=this.clock()&&c.closeAt-t<=3600000));
        if(!target)continue;const url=hourlyUrl(coin)+'&after='+(target+2*3600000);try{const rows=parseHourlyCandles(await this.fetchText(url,signal),this.clock());if(signal.aborted)return;hourly[coin]=[...new Map([...(hourly[coin]??[]),...rows].map(c=>[c.at,c])).values()].sort((a,b)=>a.at-b.at);sources.push({id:'review-hourly-'+coin,name:coin+' 到期复盘历史小时线',url,kind:'price',ok:true,count:rows.length,at:this.clock(),error:''});}catch(error){if(signal.aborted)return;sources.push({id:'review-hourly-'+coin,name:coin+' 到期复盘历史小时线',url,kind:'price',ok:false,count:0,at:this.clock(),error:error instanceof Error?error.message:'历史复盘取价失败'});}}
      this.stage('证据整理','done','按链接与相同标题归并，保留发布者、发布时间、采集时间和来源类别');
      const report=analyze({at:this.clock(),candles,hourly,fourHourly,positioning,intelligence:this.intelligence.snapshot(),spots,series,news:this.state.news,sources});
      report.model=this.state.settings.useModel&&this.cfg.modelApi?{provider:this.cfg.modelApi.provider,model:this.cfg.modelApi.model,promptVersion:MODEL_PROMPT_VERSION}:null;
      const previous=this.state.latest?this.report(this.state.latest):null;
      const forecastIds=new Set(this.state.forecasts.map(row=>row.id));
      this.state.reviews=reviewReports(this.state.forecasts,candles,this.state.reviews,report.at,hourly).filter(row=>forecastIds.has(row.reportId));
      report.learning=buildDailyFeedback(this.state.forecasts,this.state.reviews,report.at);report.daily={key:dayKey(report.at,this.cfg.timeZone),primary:false,primaryCoins:[]};
      for(const o of report.outlooks)o.weightPreview=weightPreview(o.coin,report);
      mkdirSync(join(this.root,'learning'),{recursive:true});atomicWrite(join(this.root,'learning','latest.json'),JSON.stringify(report.learning,null,2)+'\n');atomicWrite(join(this.root,'learning','latest.md'),feedbackMarkdown(report.learning as ReturnType<typeof buildDailyFeedback>));
      this.stage('每日反馈','done','仅使用已到期且已取价的正式日样本，分技术/消息比较误判并校正下一轮参考权重');
      const fingerprint=(r:Report)=>hash(JSON.stringify({e:r.evidence,m:r.model??null,l:(r.learning as {byCoin?:unknown[]}|undefined)?.byCoin,d:r.daily?.key,q:r.outlooks.map(o=>[o.coin,o.bias,o.quality]),s:r.sources.map(s=>[s.id,s.ok]).sort()}));
      const modelEnabled=!!(this.cfg.modelApi||this.options.model);
      const retryModel=previous?.mode==='rules'&&this.state.settings.useModel&&modelEnabled&&(forceModel||now-previous.at>=3_600_000);
      if(previous&&!retryModel&&fingerprint(previous)===fingerprint(report)){
        this.stage('趋势研判','done','证据与数据质量未变化，复用已有不可变报告');this.stage('复盘','done','检查到期判断，保存已具备对应价格的结果');
        this.queueAlerts(previous,previous,this.state.news.filter(row=>!oldIds.has(row.id)),now);this.state.processedNews=this.state.news.map(row=>row.id);
        this.state.run!.status='done';this.state.run!.finishedAt=this.clock();this.save();this.exportDaily();await this.flushAlerts();return;
      }
      this.stage('趋势研判',report.outlooks.some(x=>x.bias==='insufficient')?'degraded':'done','按连续日线、20/60 日均线与美股、美元、利率规则形成条件判断');
      if(this.state.settings.useModel&&modelEnabled&&report.evidence.length){
        const call=this.options.model??apiModel(this.cfg);let research:unknown=null,critic:unknown=null,repairUsed=false;
        for(const role of ['research','critic','synthesis']){
          const label=({research:'资讯研究',critic:'反向复核',synthesis:'走向预测'})[role]!;
          this.stage(label,'running','调用已配置的模型 API；仅发送公开行情与资讯证据，全部引用须可回查');
          try{const input={at:report.at,horizons:report.horizons,learning:report.learning,international:{events:report.intelligence?.events.filter(e=>e.newsIds.some(id=>report.evidence.some(x=>x.id===id))).slice(0,10).map(e=>({title:e.title,category:e.category,stage:e.stage,risk:e.risk,severity:e.severity,publishedAt:e.publishedAt,publishers:e.publishers,evidenceIds:e.newsIds.filter(id=>report.evidence.some(x=>x.id===id)),note:'关键词初筛，不是独立事实核验'})),calendar:report.intelligence?.calendar.filter(e=>e.at>=report.at&&e.at-report.at<14*DAY).slice(0,6)},evidence:report.evidence.map(e=>({...e,text:e.text.slice(0,700),ageHours:e.at===null?null:Math.round((report.at-e.at)/360000)/10,usableForNewsFactor:e.kind==='news'&&e.at!==null&&e.at<=report.at&&report.at-e.at<=72*3600000})),baseline:report.outlooks.map(o=>({coin:o.coin,currentRuleBias:o.bias,quality:o.quality,spot:o.spot,spotAt:o.spotAt,hourly:o.hourly,technical:o.technical,positioning:o.positioning,dynamicWeightPreview:o.weightPreview,close:o.close,ma20:o.ma20,ma60:o.ma60,pastReturn7d:o.return7d,pastReturn30d:o.return30d})),research,critic};
            Object.assign(input,{requiredSharedRisk:COINS.map(coin=>({coin,evidenceIds:requiredGlobalEvidence(coin,report),instruction:'若列表非空，消息面至少评估并引用其中一项；不能因无专属消息填none，可用normal和insufficient表达方向不明'}))});
            const raw=await call(role,input,signal);if(signal.aborted)return;
            let result;try{result=validateModel(raw,report,role==='synthesis');}catch(error){
              mkdirSync(join(this.root,'rejected'),{recursive:true});atomicWrite(join(this.root,'rejected',report.id+'-'+role+'.json'),JSON.stringify({valid:false,role,at:this.clock(),reason:error instanceof Error?error.message:'输出校验失败',output:JSON.stringify(raw).slice(0,50000)},null,2)+'\n');
              if(repairUsed)throw error;repairUsed=true;report.modelRepairs=1;this.stage(label,'running','结构或引用未通过，进行本轮唯一一次修正');
              const repaired=await call(role,{...input,repair:{reason:error instanceof Error?error.message:'结构或引用无效',allowedEvidenceIds:report.evidence.map(e=>e.id),rejected:raw}},signal);
              if(signal.aborted)return;result=validateModel(repaired,report,role==='synthesis');
            }
            (report.collaboration??=[]).push({role,at:this.clock(),outlooks:result});
            if(role==='research')research=result;else if(role==='critic')critic=result;else{for(const row of result){const out=report.outlooks.find(x=>x.coin===row.coin)!;out.bullish=row.bullish;out.bearish=row.bearish;out.modelSummary=row.summary;out.predictions=row.predictions;}report.mode='model-api';report.forecastAt=this.clock();}
            this.stage(label,'done','结构与引用校验通过；模型说明与规则方向分别保存');
          }catch(error){if(signal.aborted)return;report.modelError=error instanceof Error?error.message:'模型 API 不可用';this.stage(label,'degraded',report.modelError+'；保留规则研判和原始证据');break;}
        }
      }else {
        if(this.state.settings.useModel&&!modelEnabled)report.modelError=this.cfg.modelApiError??'尚未配置已验证的 DeepSeek API';
        this.stage('资讯研究','degraded',report.modelError||'模型未启用或无可用证据；新闻只作为待研判的发布内容，不按标题断言利好利空');
      }
      this.stage('预警','done','检查重要新事件与趋势条件改变；首次采集只建立基线');
      this.stage('复盘','done','1天正式样本到期后以目标时刻之后首个小时收盘核对，最多延后1小时；不重复计入日内更新');
      report.daily.key=dayKey(report.forecastAt??report.at,this.cfg.timeZone);
      const primary=report.outlooks.filter(o=>o.spot&&o.predictions?.some(p=>p.days===1&&p.basis==='model'&&p.direction!=='insufficient')&&!this.state.forecasts.some(f=>f.primary&&f.dailyKey===report.daily!.key&&f.outlooks.some(old=>old.coin===o.coin)));
      report.daily.primaryCoins=primary.map(o=>o.coin);report.daily.primary=primary.length>0;
      report.stages=structuredClone(this.state.run!.stages);
      atomicWrite(join(this.root,'reports',report.id+'.json'),JSON.stringify(report,null,2)+'\n');
      atomicWrite(join(this.root,'learning',report.id+'.json'),JSON.stringify(report.learning,null,2)+'\n');
      atomicWrite(join(this.root,'reports',report.id+'.md'),this.markdown(report));
      const chineseBars=(data:Partial<Record<Coin,Candle[]>>)=>Object.fromEntries(COINS.map(c=>[c,(data[c]??[]).map(r=>({开盘时间:r.at,收盘时间:r.closeAt,开盘:r.open,最高:r.high,最低:r.low,收盘:r.close,成交量:r.volume??null}))]));
      atomicWrite(join(this.root,'observations',report.id+'.json'),JSON.stringify({采集时间:new Date(now).toISOString(),报告编号:report.id,小时线:chineseBars(hourly),四小时线:chineseBars(fourHourly),日线:chineseBars(candles),合约公开快照:positioning,参考现价:spots,宏观序列:MACROS.map(m=>({名称:m.name,编号:m.id,观测:(series[m.id]??[]).map(r=>({日期:r.date,数值:r.value}))}))},null,2)+'\n');
      this.state.latest=report.id;this.state.reports.unshift({id:report.id,at:report.at,mode:report.mode});this.state.reports=this.state.reports.slice(0,500);
      if(primary.length)this.state.forecasts.push({id:report.id,at:report.forecastAt??report.at,dailyKey:report.daily.key,primary:true,promptVersion:MODEL_PROMPT_VERSION,model:this.cfg.modelApi?.model??'injected',outlooks:primary.map(({coin,bias,spot,spotAt,predictions})=>({coin,bias,close:spot,anchorAt:spotAt,predictions:structuredClone(predictions??[])})),horizons:report.horizons});
      this.state.forecasts=this.state.forecasts.filter(x=>x.at>=now-90*DAY).slice(-5000);
      if(previous)this.queueAlerts(report,previous,this.state.news.filter(x=>!oldIds.has(x.id)),now);
      this.state.processedNews=this.state.news.map(row=>row.id);
      this.state.run!.status='done';this.state.run!.finishedAt=this.clock();this.save();this.exportDaily();await this.flushAlerts();
    }catch(error){if(!signal.aborted){this.state.run!.status='failed';this.state.run!.error=error instanceof Error?error.message:'运行失败';this.state.run!.finishedAt=this.clock();this.save();}}
    finally{clearTimeout(deadline);this.busy=false;if(signal.aborted){this.state.run!.status='interrupted';this.state.run!.error=this.stopped?'运行已停止；上次完整报告保留':'本轮超过八分钟预算，已中断；上次完整报告保留';this.state.run!.finishedAt=this.clock();if(!this.stopped)this.save();}}
  }
  private queueAlerts(report:Report,previous:Report,news:News[],now:number){
    const add=(key:string,title:string,reason:string,ids:string[])=>{const id=hash(key);if(this.state.alerts.some(x=>x.id===id))return;this.state.alerts.unshift({id,reportId:report.id,at:now,expiresAt:now+DAY,title,reason,evidenceIds:ids,itemId:null,readAt:null,delivery:'pending',attempts:0,lastAttemptAt:null,sentAt:null,error:''});};
    for(const out of report.outlooks){const old=previous.outlooks.find(x=>x.coin===out.coin);if(out.quality==='complete'&&old&&old.bias!=='insufficient'&&old.bias!==out.bias&&['bullish','bearish'].includes(out.bias))
      add(out.coin+':'+out.bias+':'+out.asOf,out.coin+' '+BIAS_LABEL[out.bias],out.reasons.map(x=>x.text).join('；'),out.reasons.flatMap(x=>x.evidenceIds));}
    for(const out of report.outlooks)for(const p of out.predictions??[]){const old=previous.outlooks.find(o=>o.coin===out.coin)?.predictions?.find(o=>o.days===p.days);
      if(old?.basis==='model'&&p.basis==='model'&&out.quality==='complete'&&p.confidence!=='low'&&old.direction!==p.direction&&['up','down'].includes(p.direction))add('forecast:'+out.coin+':'+p.days+':'+p.direction+':'+out.asOf,out.coin+' 未来'+p.days+'天预测转为'+(p.direction==='up'?'上涨':'下跌'),p.thesis+'；触发：'+p.trigger+'；失效：'+p.invalidation,p.evidenceIds);
    }
    for(const row of news)if(!this.state.alerts.some(a=>a.phase&&a.evidenceIds.includes(row.id))&&row.publishedAt!==null&&now-row.publishedAt<=DAY&&row.topics.some(x=>['利率与流动性','选举与政策','监管与机构'].includes(x)))
      add('news:'+row.id,'重要事件待关注：'+(row.chinese?.title||'新资讯待中文转写').slice(0,55),row.publishers.join('、')+'发布；需结合原文和预期判断影响，不能仅按标题判断涨跌\n'+(row.chinese?.excerpt||'中文转写未完成，请查看原文')+'\n'+row.url,[row.id]);
    this.state.alerts=this.state.alerts.slice(0,500);
  }
  flushAlerts(): Promise<void> { return this.operations.track(this.deliverAlerts()); }
  private async deliverAlerts(){if(this.delivering||this.stopped)return;this.delivering=true;
    try{const now=this.clock(),day=dayKey(now,this.cfg.timeZone);if(this.state.noticeDay!==day){this.state.noticeDay=day;this.state.noticeCount=0;}
      const deliveryQueue=[...this.state.alerts].sort((a,b)=>Number(b.priority==='high')-Number(a.priority==='high')||b.at-a.at);
      for(const alert of deliveryQueue){
        if(alert.eventId?.startsWith('calendar:')&&['pending','failed'].includes(alert.delivery)){const current=this.intelligence.snapshot().calendar.find(e=>'calendar:'+e.id===alert.eventId);if(!current||current.at!==alert.scheduledAt||now-current.observedAt>2*DAY){alert.delivery='expired';alert.error='官方日程已取消、变更或来源过期';this.save();}}
        if(!alert.itemId){const existingId=this.store.findByReceipt('desktop-crypto',alert.id);if(existingId){alert.itemId=existingId;this.save();}else{const ack=this.store.receive({kind:'notification',source:'crypto-agent',app:'币圈 Agent',device:'desktop-crypto',clientId:alert.id,title:alert.title,text:alert.reason+'\n报告：'+alert.reportId,createdAt:alert.at});alert.itemId=ack.ack.id;this.save();}}
        if(alert.expiresAt<now&&['pending','failed'].includes(alert.delivery)){alert.delivery='expired';this.save();continue;}
        const phoneReady=!!this.options.mobile&&(this.options.mobileEligible?.(alert.at)??false),desktopReady=this.cfg.desktopReminders&&!!this.options.notify;
        if(!this.state.settings.notify||(!desktopReady&&!phoneReady)||!['pending','failed'].includes(alert.delivery)||alert.attempts>=3||alert.readAt||isQuiet(now,this.cfg.timeZone,this.cfg.quietHours)||this.state.noticeCount>=this.state.settings.dailyLimit||now-this.state.lastNotifyAt<600_000||(alert.lastAttemptAt!==null&&now-alert.lastAttemptAt<300_000))continue;
        alert.delivery='sending';alert.attempts++;alert.lastAttemptAt=now;this.state.noticeCount++;this.state.lastNotifyAt=now;this.save();
        let accepted=false,partialFailure=false;
        if(phoneReady)try{accepted=this.options.mobile!({key:'crypto:'+alert.id,category:'crypto',title:alert.title.slice(0,180),body:alert.reason.slice(0,6000),createdAt:alert.at,expiresAt:alert.expiresAt,ref:alert.id,priority:alert.priority??'normal'}).queued;}catch{partialFailure=true;}
        if(desktopReady)try{await this.options.notify!({title:'Jws · '+alert.title,text:alert.reason});accepted=true;}catch{partialFailure=true;}
        if(accepted){alert.delivery='sent';alert.sentAt=this.clock();alert.error=partialFailure?'部分提醒通道未提交成功，手机送达以回执为准':'';}else{alert.delivery='failed';alert.error='提醒通道提交失败，应用内记录仍保留';}if(this.stopped)return;this.save();
      }
    }finally{this.delivering=false;}
  }
  private exportDaily(){writeDailyArchives(this.root,this.state.forecasts,this.state.reviews);}
  private markdown(r:Report){return reportMarkdown(r);}
}
