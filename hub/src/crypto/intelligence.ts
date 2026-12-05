import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWrite } from '../atomic.ts';
import { CALENDAR_SOURCES, parseBlsCalendar, parseFedCalendar } from './calendar.ts';
import { updateGlobalEvents } from './events.ts';
import { DAY, fetchText, mergeNews, parseFeed, WATCH_FEEDS } from './sources.ts';
import type { CalendarEvent, EarlyAlert, GlobalEvent, IntelligenceSnapshot, News, SourceStatus } from './types.ts';
type State={version:1;at:number|null;calendarAt:number|null;initialized:boolean;news:News[];events:GlobalEvent[];calendar:CalendarEvent[];sources:SourceStatus[];outbox:EarlyAlert[];calendarSent:string[];error:string};
export const INTELLIGENCE_NEWS_INTERVAL=1800000,INTELLIGENCE_EVENT_NEWS_INTERVAL=300000,INTELLIGENCE_CALENDAR_INTERVAL=6*3600000;
export class GlobalIntelligence{
  private root:string;private state:State;private timer?:ReturnType<typeof setInterval>;private flight:Promise<void>|null=null;private controller?:AbortController;private stopped=false;
  private clock:()=>number;private fetcher:typeof fetchText;private deliver:(alert:EarlyAlert)=>Promise<void>;
  constructor(root:string,clock:()=>number,fetcher:typeof fetchText,deliver:(alert:EarlyAlert)=>Promise<void>){
    this.clock=clock;this.fetcher=fetcher;this.deliver=deliver;
    this.root=join(root,'intelligence');mkdirSync(this.root,{recursive:true});const file=join(this.root,'state.json');
    this.state=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{version:1,at:null,calendarAt:null,initialized:false,news:[],events:[],calendar:[],sources:[],outbox:[],calendarSent:[],error:''};
    if(this.state.version!==1||!Array.isArray(this.state.events)||!Array.isArray(this.state.calendar)||!Array.isArray(this.state.outbox))throw new Error('国际事件状态无效，原件保留');
  }
  private save(){atomicWrite(join(this.root,'state.json'),JSON.stringify(this.state,null,2)+'\n');
    atomicWrite(join(this.root,'events.md'),'# 国际事件持续跟踪\n\n关键词初筛不等于事实核验，事件风险不等于价格预测。\n\n'+this.state.events.map(e=>'## '+e.title+'\n\n状态：'+({watch:'观察',escalating:'升级报道',easing:'缓和报道',ongoing:'持续',expired:'过期'})[e.stage]+'；来源：'+e.publishers.join('、')+'\n\n首次发现：'+new Date(e.firstSeenAt).toISOString()+'；最新发布时间：'+new Date(e.publishedAt).toISOString()+'\n\n'+e.description+'\n\n'+e.url).join('\n\n')+'\n');
    atomicWrite(join(this.root,'calendar.md'),'# 官方经济事件日程\n\n日期随官方更新；来源未给时刻的不显示精确倒计时。\n\n'+this.state.calendar.map(e=>'- '+e.title+' · '+new Date(e.at).toISOString()+' · '+(e.timePrecision==='day'?'仅日期':'精确到分钟')+' · '+e.url+'\n  '+e.note).join('\n')+'\n');}
  snapshot():IntelligenceSnapshot{return{at:this.state.at,busy:!!this.flight,newsIntervalMs:INTELLIGENCE_NEWS_INTERVAL,calendarIntervalMs:INTELLIGENCE_CALENDAR_INTERVAL,sources:structuredClone(this.state.sources),events:structuredClone(this.state.events),calendar:structuredClone(this.state.calendar),news:structuredClone(this.state.news),error:this.state.error};}
  start(){if(this.timer)return;this.stopped=false;this.timer=setInterval(()=>void this.check().catch(error=>this.reportFailure(error)),60000);this.timer.unref?.();void this.check().catch(error=>this.reportFailure(error));}
  private reportFailure(error:unknown){this.state.error='国际事件检查未完成：'+(error instanceof Error?error.message.slice(0,500):'后台处理失败');}
  resume(){this.stopped=false;}
  stop(){this.stopped=true;if(this.timer)clearInterval(this.timer);this.timer=undefined;this.controller?.abort();}
  async dispose(): Promise<void> { this.stop(); if (this.flight) await this.flight; }
  check(force=false):Promise<void>{if(this.stopped)return Promise.resolve();if(this.flight)return this.flight;this.flight=this.run(force).finally(()=>{this.flight=null;});return this.flight;}
  async ingest(news:News[]){if(this.stopped)return;const now=this.clock(),result=updateGlobalEvents(this.state.events,news,now,!this.state.initialized);this.state.events=result.events;this.state.news=mergeNews(this.state.news,news,now);this.state.initialized=true;this.state.outbox.push(...result.alerts);this.save();await this.flush();}
  private reminders(now:number){for(const e of this.state.calendar){const left=e.at-now;if(left<=0||now-e.observedAt>2*DAY)continue;const phase=left<=3600000&&e.timePrecision==='minute'?'ahead-1h':left<=DAY?'ahead-24h':null;if(!phase)continue;const key='calendar:'+e.id+':'+phase;if(this.state.calendarSent.includes(key))continue;
      this.state.calendarSent.push(key);this.state.outbox.push({key,title:'事前提醒：'+e.title,reason:e.title+'将在'+(e.timePrecision==='day'?'官方所列日期':'北京时间 '+new Date(e.at+8*3600000).toISOString().replace('T',' ').slice(0,16))+'公布或举行。\n'+e.note+'\n'+e.url+'\n此为日程风险提醒，公布结果尚未知；不会预先断言涨跌。',at:now,publishedAt:null,evidenceIds:[],eventId:'calendar:'+e.id,scheduledAt:e.at,phase,priority:'normal',expiresAt:e.at});}
    this.state.calendarSent=this.state.calendarSent.slice(-1000);}
  private async flush(){for(const alert of [...this.state.outbox]){if(this.stopped)return;await this.deliver(alert);this.state.outbox=this.state.outbox.filter(row=>row.key!==alert.key);this.save();}}
  private effectiveNewsInterval(now:number):number{const nearEvent=this.state.calendar.some(e=>Math.abs(e.at-now)<=6*3600000);return nearEvent?INTELLIGENCE_EVENT_NEWS_INTERVAL:INTELLIGENCE_NEWS_INTERVAL;}
  private async run(force:boolean){this.controller=new AbortController();const signal=AbortSignal.any([this.controller.signal,AbortSignal.timeout(70000)]),now=this.clock();try{
      if(force||this.state.at===null||now-this.state.at>=this.effectiveNewsInterval(now)){const incoming:News[]=[],statuses:SourceStatus[]=[];let next=0;
        await Promise.all(Array.from({length:3},async()=>{while(next<WATCH_FEEDS.length&&!signal.aborted){const source=WATCH_FEEDS[next++];try{const news=parseFeed(await this.fetcher(source.url,signal),source,this.clock());incoming.push(...news);statuses.push({id:source.id,name:source.name,url:source.url,kind:source.type,ok:true,count:news.length,at:this.clock(),error:''});}catch(e){statuses.push({id:source.id,name:source.name,url:source.url,kind:source.type,ok:false,count:0,at:this.clock(),error:e instanceof Error?e.message:'快讯读取失败'});}}}));
        if(signal.aborted)return;const result=updateGlobalEvents(this.state.events,incoming,this.clock(),!this.state.initialized);this.state.events=result.events;this.state.news=mergeNews(this.state.news,incoming,this.clock());this.state.outbox.push(...result.alerts);this.state.initialized=true;this.state.at=this.clock();this.state.sources=[...statuses,...this.state.sources.filter(s=>s.id.startsWith('calendar-'))];this.save();await this.flush();
      }
      if(force||this.state.calendarAt===null||now-this.state.calendarAt>=INTELLIGENCE_CALENDAR_INTERVAL){const calendar:CalendarEvent[]=[],statuses:SourceStatus[]=[];for(const source of CALENDAR_SOURCES){try{const text=await this.fetcher(source.url,signal),rows=source.id==='calendar-bls'?parseBlsCalendar(text,this.clock()):parseFedCalendar(text,this.clock());calendar.push(...rows);statuses.push({...source,kind:'calendar',ok:true,count:rows.length,at:this.clock(),error:''});}catch(e){calendar.push(...this.state.calendar.filter(row=>row.source===(source.id==='calendar-bls'?'美国劳工统计局':'美联储')));statuses.push({...source,kind:'calendar',ok:false,count:0,at:this.clock(),error:e instanceof Error?e.message:'日历读取失败'});}}
        if(signal.aborted)return;this.state.calendar=calendar.filter(e=>e.at>=this.clock()-DAY).sort((a,b)=>a.at-b.at);this.state.calendarAt=this.clock();this.state.sources=[...this.state.sources.filter(s=>!s.id.startsWith('calendar-')),...statuses];
      }
      this.reminders(this.clock());this.state.error=this.state.sources.some(s=>!s.ok)?'部分国际来源或日程不可用，见来源状态':'';this.save();await this.flush();
    }catch(e){if(!this.stopped){this.state.error=e instanceof Error?e.message:'国际事件扫描失败';this.save();}}finally{if(signal.aborted&&!this.stopped){this.state.error='本轮国际扫描超时或中断，保留上次结果；不代表已取得最新消息';this.save();}this.controller=undefined;}}
}
