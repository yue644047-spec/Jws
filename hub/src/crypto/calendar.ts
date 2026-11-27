import type { CalendarEvent } from './types.ts';
import { DAY, hash, plain } from './sources.ts';
export const CALENDAR_SOURCES=[{id:'calendar-bls',name:'美国劳工统计局发布日程',url:'https://www.bls.gov/schedule/news_release/bls.ics'},{id:'calendar-fed',name:'美联储FOMC会议日程',url:'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm'}];
function zonedTime(raw:string,zone:string):number|null{
  const m=raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);if(!m)return null;
  const [,y,mo,d,h,mi,s,z]=m,target=Date.UTC(+y,+mo-1,+d,+h,+mi,+s);if(z)return Number.isFinite(target)&&new Date(target).toISOString().slice(0,19).replace(/[-:]/g,'')===raw.slice(0,15)?target:null;
  if(!['US-Eastern','America/New_York','UTC'].includes(zone))return null;
  const formatter=new Intl.DateTimeFormat('en-CA',{timeZone:zone==='US-Eastern'?'America/New_York':zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  let guess=target;for(let i=0;i<3;i++){const p=Object.fromEntries(formatter.formatToParts(guess).map(p=>[p.type,p.value]));const local=Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);guess+=target-local;}
  const p=Object.fromEntries(formatter.formatToParts(guess).map(p=>[p.type,p.value]));return p.year===y&&p.month===mo&&p.day===d&&p.hour===h&&p.minute===mi&&p.second===s?guess:null;
}
const names:[RegExp,string][]=[[/^Consumer Price Index$/i,'美国CPI通胀数据'],[/^Producer Price Index$/i,'美国PPI通胀数据'],[/^Employment Situation$/i,'美国非农就业与失业率'],[/^Job Openings and Labor Turnover Survey$/i,'美国职位空缺JOLTS'],[/^Employment Cost Index$/i,'美国就业成本指数'],[/^Productivity and Costs/i,'美国生产率与成本'],[/^U.S. Import and Export Price Indexes$/i,'美国进出口价格指数']];
export function parseBlsCalendar(text:string,now:number):CalendarEvent[]{
  if(!text.includes('BEGIN:VCALENDAR'))throw new Error('BLS日历不是iCalendar格式');
  const rows:CalendarEvent[]=[],unfolded=text.replace(/\r?\n[ \t]/g,'');
  for(const block of unfolded.matchAll(/BEGIN:VEVENT\r?\n([\s\S]*?)END:VEVENT/g)){
    const lines=block[1].split(/\r?\n/),summary=lines.find(l=>l.startsWith('SUMMARY:'))?.slice(8).replace(/\\[,;]/g,m=>m.slice(1))??'',name=names.find(([re])=>re.test(summary))?.[1];if(!name||lines.some(l=>l==='STATUS:CANCELLED'))continue;
    const start=lines.find(l=>l.startsWith('DTSTART')),m=start?.match(/^DTSTART(?:;TZID=([^:;]+))?:(\d{8}T\d{6}Z?)$/);if(!m||(!m[1]&&!m[2].endsWith('Z')))continue;
    const at=zonedTime(m[2],m[1]??'UTC');if(at===null||at<now-DAY||at>now+90*DAY)continue;
    const uid=lines.find(l=>l.startsWith('UID:'))?.slice(4)??name;
    rows.push({id:hash('bls:'+uid+':'+at),title:name,at,source:'美国劳工统计局',url:CALENDAR_SOURCES[0].url,observedAt:now,timePrecision:'minute',note:'官方发布计划；公布值与市场预期尚未接入，不能预先判断利好利空'});
  }
  return [...new Map(rows.map(r=>[r.id,r])).values()].sort((a,b)=>a.at-b.at);
}
export function parseFedCalendar(text:string,now:number):CalendarEvent[]{
  const rows:CalendarEvent[]=[],months=['January','February','March','April','May','June','July','August','September','October','November','December'];
  const sections=[...text.matchAll(/(\d{4}) FOMC Meetings/g)];if(!sections.length)throw new Error('FOMC日历结构已变化');
  for(let i=0;i<sections.length;i++){const year=+sections[i][1];if(year<new Date(now).getUTCFullYear()-1||year>new Date(now).getUTCFullYear()+1)continue;const section=text.slice(sections[i].index!,sections[i+1]?.index??text.length);
    const pattern=/<div[^>]*class="[^"]*fomc-meeting__month[^\"]*"[^>]*>([\s\S]*?)<\/div>[\s\S]*?<div[^>]*class="[^"]*fomc-meeting__date[^\"]*"[^>]*>([\s\S]*?)<\/div>/g;
    for(const m of section.matchAll(pattern)){const monthText=plain(m[1]),month=months.indexOf(monthText),date=plain(m[2]).replace(/\*/g,'');if(month<0||!/^\d{1,2}(?:-\d{1,2})?$/.test(date))continue;const day=Number(date.split('-').at(-1)),raw=String(year)+String(month+1).padStart(2,'0')+String(day).padStart(2,'0')+'T000000',at=zonedTime(raw,'America/New_York');if(at===null||at<now-DAY||at>now+90*DAY)continue;
      rows.push({id:hash('fomc:'+year+':'+month+':'+day),title:'美联储FOMC会议结束日',at,source:'美联储',url:CALENDAR_SOURCES[1].url,observedAt:now,timePrecision:'day',note:'来源列会议日期，未提供本次声明具体时刻；按美国东部日期提醒，不伪造精确倒计时'});
    }
  }
  return [...new Map(rows.map(r=>[r.id,r])).values()].sort((a,b)=>a.at-b.at);
}
