import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseBlsCalendar, parseFedCalendar } from '../src/crypto/calendar.ts';
import { updateGlobalEvents } from '../src/crypto/events.ts';
import { GlobalIntelligence } from '../src/crypto/intelligence.ts';
import { DAY, HOUR, topicsFor, parseFeed, FEEDS } from '../src/crypto/sources.ts';
import type { EarlyAlert, News } from '../src/crypto/types.ts';
const now=Date.parse('2026-11-23T00:00:00Z');
function news(id:string,title='Iran launches missile attacks as conflict escalates',at=now-60000):News{return{id,title,excerpt:'Public news summary',url:'https://example.com/'+id,sourceIds:['bbc-world'],publishers:['BBC 国际'],type:'media',publishedAt:at,observedAt:now,topics:topicsFor(title),coins:['BTC','ZEC','ETH']};}
const ics=(start:string,summary='Consumer Price Index',uid='release')=>'BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:'+uid+'\nDTSTART'+start+'\nSUMMARY:'+summary+'\nEND:VEVENT\nEND:VCALENDAR';

test('战争升级先进入下行风险初报，不需要行情或模型；未来与无发布时间条目不触发',()=>{
  const result=updateGlobalEvents([], [news('iran')],now);assert.equal(result.events[0].stage,'escalating');assert.equal(result.events[0].risk,'downside');assert.equal(result.alerts.length,1);assert.match(result.alerts[0].reason,/单一来源|尚未交叉核验/);assert.match(result.alerts[0].reason,/不等待技术面/);
  const unknown=news('unknown');unknown.publishedAt=null;assert.equal(updateGlobalEvents([], [unknown,news('future',undefined,now+HOUR)],now).alerts.length,0);
  assert.ok(!topicsFor('Federal Reserve Chair Warsh speaks').includes('地缘冲突'));
});
test('首次扫描建立基线；同一事件重复报道去重，更新为停火后撤下旧升级状态',()=>{
  const first=news('iran'),base=updateGlobalEvents([], [first],now,true);assert.equal(base.alerts.length,0);
  assert.equal(updateGlobalEvents(base.events,[first],now+HOUR).alerts.length,0);
  const next=news('ceasefire','Iran and Israel agree ceasefire peace deal',now+HOUR-1000),updated=updateGlobalEvents(base.events,[next],now+HOUR);
  assert.equal(updated.events.length,1);assert.equal(updated.events[0].stage,'easing');assert.equal(updated.events[0].risk,'relief');assert.equal(updated.alerts.length,1);assert.ok(updated.events[0].history.length>=2);assert.equal(updated.events[0].firstSeenAt,now);
  const late=updateGlobalEvents(updated.events,[news('late','Iran launches attacks',now-1000)],now+HOUR+1000);assert.equal(late.events[0].stage,'easing','迟到的旧消息不能覆盖较新的缓和状态');
});
test('同一链接改标题和内容仍能更新事件；BBC两个栏目不算两个发布者',()=>{
  const first=news('same'),base=updateGlobalEvents([], [first],now,true),next={...first,title:'Iran and Israel agree ceasefire',publishedAt:now+1000,publishers:['BBC 商业经济']};
  const result=updateGlobalEvents(base.events,[next],now+2000);assert.equal(result.events[0].stage,'easing');assert.equal(result.events[0].publishers.length,1);assert.equal(result.events[0].newsIds.length,1);assert.equal(result.alerts.length,1);
});
test('选举属于高影响观察，不按事件名称永久判利空；长期无更新事件会过期',()=>{
  const result=updateGlobalEvents([], [news('election','US midterm election results announced')],now);assert.equal(result.events[0].risk,'uncertain');assert.equal(result.events[0].stage,'watch');
  assert.equal(updateGlobalEvents(result.events,[],now+8*DAY).events[0].stage,'expired');
});
test('仅提到俄罗斯的矿产背景不能覆盖俄乌冲突升级；停止袭击不误判为升级',()=>{
  const first=news('war','Russian missile attacks on Ukraine escalate'),base=updateGlobalEvents([],[first],now,true);
  const unrelated=news('minerals','How the US China and Russia compete for Africa mineral wealth',now+1000);const next=updateGlobalEvents(base.events,[unrelated],now+2000);assert.equal(next.events.find(e=>e.id===base.events[0].id)!.stage,'escalating');
  const legacy=structuredClone(base.events);Object.assign(legacy[0],{stage:'ongoing',risk:'uncertain',url:unrelated.url,publishedAt:unrelated.publishedAt});assert.equal(updateGlobalEvents(legacy,[first,unrelated],now+2000).events[0].stage,'escalating','已保存的错误背景分类也应能按原始证据校正');
  assert.equal(updateGlobalEvents([],[news('halt','Iran stops attacks after peace agreement')],now).events[0].stage,'easing');
});
test('国际订阅保留地缘政治、关税与股市资讯，排除娱乐体育；币种范围覆盖共同宏观风险',()=>{
  const xml='<rss><channel>'+['Iran launches missile attacks','Stock market reels amid recession worries','Football team wins cup'].map((t,i)=>'<item><title>'+t+'</title><link>https://example.com/'+i+'</link><pubDate>'+new Date(now-60000).toUTCString()+'</pubDate></item>').join('')+'</channel></rss>';
  const rows=parseFeed(xml,FEEDS.find(f=>f.id==='bbc-world')!,now);assert.equal(rows.length,2);assert.deepEqual(rows[0].coins,['BTC','ZEC','ETH']);
});
test('BLS日历正确换算美东冬令/夏令时，未知时区、无时区和取消项不猜测',()=>{
  const winter=parseBlsCalendar(ics(';TZID=US-Eastern:20261125T083000'),now);assert.equal(winter[0].at,Date.parse('2026-11-25T13:30:00Z'));assert.equal(winter[0].title,'美国CPI通胀数据');
  const summer=parseBlsCalendar(ics(';TZID=America/New_York:20260715T083000'),Date.parse('2026-07-14T00:00Z'));assert.equal(summer[0].at,Date.parse('2026-07-15T12:30:00Z'));
  assert.equal(parseBlsCalendar(ics(';TZID=Unknown:20261125T083000'),now).length,0);assert.equal(parseBlsCalendar(ics(':20261125T083000'),now).length,0);
  assert.equal(parseBlsCalendar(ics(';TZID=US-Eastern:20261125T083000').replace('END:VEVENT','STATUS:CANCELLED\nEND:VEVENT'),now).length,0);
  assert.equal(parseBlsCalendar(ics(';TZID=US-Eastern:20261131T083000'),now).length,0);
});
test('FOMC日历不把会议日期伪造为精确声明时刻，跨月异常日期宁可跳过',()=>{
  const html='2026 FOMC Meetings<div class="fomc-meeting__month"><strong>December</strong></div><div class="fomc-meeting__date">8-9*</div>';
  const rows=parseFedCalendar(html,now);assert.equal(rows.length,1);assert.equal(rows[0].timePrecision,'day');assert.match(rows[0].note,/未提供|未.*时刻/);assert.equal(rows[0].at,Date.parse('2026-12-09T05:00:00Z'));assert.throws(()=>parseFedCalendar('broken',now));
});
test('官方日程24小时和1小时分层预警，重启不重复提醒；日程取消后不继续使用',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'jws-intel-'));let time=now,calendar=ics(':20261123T120000Z'),sent:EarlyAlert[]=[];
  const fetcher=async(url:string)=>url.endsWith('.ics')?calendar:url.includes('fomccalendars')?'2026 FOMC Meetings':'<rss><channel></channel></rss>';
  const agent=new GlobalIntelligence(dir,()=>time,fetcher,async a=>{sent.push(a);});
  try{await agent.check();assert.equal(sent.length,1);assert.equal(sent[0].phase,'ahead-24h');time=Date.parse('2026-11-23T11:30Z');await agent.check();assert.equal(sent.length,2);assert.equal(sent[1].phase,'ahead-1h');agent.stop();
    const reopened=new GlobalIntelligence(dir,()=>time,fetcher,async a=>{sent.push(a);});try{await reopened.check();assert.equal(sent.length,2);calendar=ics(':20261123T120000Z').replace('END:VEVENT','STATUS:CANCELLED\nEND:VEVENT');await reopened.check(true);assert.equal(reopened.snapshot().calendar.length,0);}finally{reopened.stop();}
    assert.ok(readFileSync(join(dir,'intelligence','calendar.md'),'utf8').includes('官方经济事件日程'));
  }finally{agent.stop();rmSync(dir,{recursive:true,force:true});}
});
test('扫描与预警分开持久化，交付失败后重启补投，初报去重由稳定ID保护',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'jws-intel-outbox-'));let time=now,newItem=false,fail=true,sent=0;
  const fetcher=async(url:string)=>url.endsWith('.ics')?'BEGIN:VCALENDAR\nEND:VCALENDAR':url.includes('fomccalendars')?'2026 FOMC Meetings':'<rss><channel>'+(newItem?'<item><title>Iran launches missile attacks</title><link>https://example.com/new</link><pubDate>'+new Date(time-1000).toUTCString()+'</pubDate></item>':'')+'</channel></rss>';
  const deliver=async()=>{if(fail)throw new Error('模拟交付中断');sent++;},agent=new GlobalIntelligence(dir,()=>time,fetcher,deliver);
  try{await agent.check();newItem=true;time+=35*60000;await agent.check();assert.equal(sent,0);agent.stop();fail=false;
    const reopened=new GlobalIntelligence(dir,()=>time,fetcher,deliver);try{await reopened.check();assert.equal(sent,1);await reopened.check(true);assert.equal(sent,1);}finally{reopened.stop();}
  }finally{agent.stop();rmSync(dir,{recursive:true,force:true});}
});
