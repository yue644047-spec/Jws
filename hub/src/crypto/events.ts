import { COINS } from './types.ts';
import type { EarlyAlert, GlobalEvent, News } from './types.ts';
import { DAY, hash, HOUR } from './sources.ts';
type Classification={key:string;category:string;title:string;stage:GlobalEvent['stage'];risk:GlobalEvent['risk'];severity:1|2|3};
function classify(n:News):Classification|null{
  const text=n.title+' '+n.excerpt,title=n.title;
  const geo=/\b(iran|israel|hormuz|middle east|gaza|lebanon)\b|伊朗|以色列|霍尔木兹|中东|加沙|黎巴嫩/i.test(text)?['middle-east','中东与伊朗局势']: /\b(russia|ukraine|nato)\b|俄罗斯|乌克兰|北约/i.test(text)?['europe','俄乌与欧洲安全局势']:/\btaiwan\b|台海|台湾/i.test(text)?['taiwan','台海局势']:/\b(india|pakistan)\b|印度|巴基斯坦/i.test(text)?['south-asia','南亚安全局势']:/\b(korea|korean)\b|朝鲜|韩国/i.test(text)?['korea','朝鲜半岛局势']:/\b(venezuela|cuba|caribbean)\b|委内瑞拉|古巴|加勒比/i.test(text)?['americas','美洲安全局势']:/\b(sudan|congo|ethiopia)\b|苏丹|刚果|埃塞俄比亚/i.test(text)?['africa','非洲安全局势']:n.topics.includes('地缘冲突')&&/\b(war|military|missiles?|airstrikes?|ceasefire)\b|战争|军事|导弹|空袭|停火/i.test(title)?['other-'+hash(title.toLowerCase()).slice(0,12),'国际军事与安全事项']:null;
  if(geo&&n.topics.includes('地缘冲突')&&/\b(war|military|army|navy|naval|conflict|strikes?|attacks?|missiles?|invasion|ceasefire|truce|peace|blockade|nuclear|defen[cs]e|security|hostilit\w*)\b|战争|军事|军方|海军|冲突|袭击|空袭|导弹|入侵|停火|和平|封锁|核武|国防|安全局势/i.test(text)){
    const stopping=/\b(?:halts?|stops?|suspends?|ends?) (?:all |new )?(?:airstrikes?|attacks?|military strikes|hostilities)\b|停止空袭|停止袭击|结束敌对行动/i.test(title);
    const escalation=!stopping&&/\b(attacks?|strikes?|airstrikes?|missiles?|inva(?:de|des|sion)|escalat\w*|ceasefire (?:collapses|violat\w*)|blockade)\b|发动袭击|空袭|导弹|升级|停火破裂|封锁/i.test(title)&&!/\b(no|denies?|rules out|averts?) (?:new )?(?:attacks?|strikes?|war)\b|否认.*袭击|排除.*战争/i.test(title)&&!/\b(workers?|labor|union)\b.{0,30}\bstrikes?\b/i.test(title);
    const easing=!escalation&&(stopping||/\b(ceasefire|peace deal|peace agreement|truce|de-escalat\w*|talks resume)\b|达成停火|停火协议|和平协议|局势缓和/i.test(title));
    return{key:'geo-'+geo[0],category:'地缘冲突',title:geo[1],stage:escalation?'escalating':easing?'easing':'ongoing',risk:escalation?'downside':easing?'relief':'uncertain',severity:escalation?3:easing?2:2};
  }
  if(/\b(elections?|midterms?|ballots?|vote count|electoral)\b|中期选举|大选|计票/i.test(text))return{key:'election-'+(/\b(us|u\.s\.|american|congress|trump|democrat|republican)\b|美国|国会/i.test(text)?'us':hash(title).slice(0,8)),category:'选举与政策',title:/\b(us|u\.s\.|american|congress|trump|democrat|republican)\b|美国|国会/i.test(text)?'美国选举与政策变化':'国际选举与政策变化',stage:'watch',risk:'uncertain',severity:2};
  if(n.topics.includes('国际贸易与制裁'))return{key:'trade-'+(geo?.[0]??'global'),category:'国际贸易与制裁',title:geo?geo[1]+'：制裁与贸易':'国际关税、制裁与能源供应',stage:/\b(lifts?|removes?|scraps?|suspends?)\b|取消|解除/i.test(title)?'easing':'watch',risk:/\b(lifts?|removes?|scraps?|suspends?)\b|取消|解除/i.test(title)?'relief':'uncertain',severity:/\b(embargo|blockade|crisis)\b|禁运|封锁|危机/i.test(title)?3:2};
  if(n.topics.includes('利率与流动性'))return{key:'monetary',category:'利率与流动性',title:'央行利率与流动性',stage:'watch',risk:'uncertain',severity:2};
  if(n.topics.includes('通胀与就业'))return{key:'inflation-jobs',category:'通胀与就业',title:'通胀与就业数据变化',stage:'watch',risk:'uncertain',severity:2};
  if(n.topics.includes('全球金融风险'))return{key:'global-markets',category:'全球金融风险',title:'全球股市、美元与金融风险',stage:/\b(crisis|default|collapse|crash)\b|危机|违约|暴跌/i.test(title)?'escalating':'watch',risk:/\b(crisis|default|collapse|crash)\b|危机|违约|暴跌/i.test(title)?'downside':'uncertain',severity:/\b(crisis|default|collapse|crash)\b|危机|违约|暴跌/i.test(title)?3:1};
  return null;
}
const publisher=(s:string)=>s.startsWith('BBC')?'BBC':s;
export function updateGlobalEvents(previous:GlobalEvent[],news:News[],now:number,bootstrap=false):{events:GlobalEvent[];alerts:EarlyAlert[]}{
  const map=new Map(previous.map(e=>[e.id,structuredClone(e)])),changed=new Set<string>();
  // Reconcile derived topic state when a prior classifier treated an unrelated
  // country mention as a conflict update. Original reports/history stay intact.
  for(const e of map.values()){const last=news.find(n=>n.url===e.url&&n.publishedAt===e.publishedAt),lastClass=last?classify(last):null;if(!last||lastClass&&hash('global-event:'+lastClass.key)===e.id)continue;
    const candidates=news.filter(n=>n.publishedAt!==null&&n.publishedAt<=now&&now-n.publishedAt<=7*DAY).map(n=>({n,c:classify(n)})).filter(x=>x.c&&hash('global-event:'+x.c.key)===e.id).sort((a,b)=>b.n.publishedAt!-a.n.publishedAt!);const head=candidates[0];if(!head?.c)continue;
    Object.assign(e,{stage:head.c.stage,risk:head.c.risk,severity:head.c.severity,publishedAt:head.n.publishedAt,url:head.n.url,sourceType:head.n.type,description:head.n.chinese?.title||'相关公开报道待中文转写与核验'});e.history.push({at:now,publishedAt:head.n.publishedAt!,stage:head.c.stage,risk:head.c.risk,newsId:head.n.id});e.history=e.history.slice(-32);
  }
  for(const n of [...news].sort((a,b)=>(a.publishedAt??0)-(b.publishedAt??0))){
    if(n.publishedAt===null||n.publishedAt>now||now-n.publishedAt>7*DAY)continue;const c=classify(n);if(!c)continue;
    const id=hash('global-event:'+c.key),old=map.get(id),version=hash(JSON.stringify([n.id,n.title,n.excerpt,n.publishedAt,n.updatedAt]));
    if(old&&n.publishedAt>=old.publishedAt&&n.chinese&&['translated','original-zh'].includes(n.chinese.status))old.description=n.chinese.title;
    if(old?.seenVersions?.includes(version))continue;
    const latest=!old||n.publishedAt>=old.publishedAt;
    const history={at:now,publishedAt:n.publishedAt,stage:c.stage,risk:c.risk,newsId:n.id};
    const event:GlobalEvent=old??{id,category:c.category,title:c.title,stage:c.stage,risk:c.risk,severity:c.severity,firstSeenAt:now,updatedAt:now,publishedAt:n.publishedAt,newsIds:[],publishers:[],sourceType:n.type,coins:[...COINS],url:n.url,description:'',history:[]};
    event.newsIds=[...new Set([...event.newsIds,n.id])].slice(-80);event.seenVersions=[...(event.seenVersions??[]),version].slice(-256);event.publishers=[...new Set([...event.publishers,...n.publishers.map(publisher)])].slice(0,12);event.updatedAt=now;
    if(latest){Object.assign(event,{stage:c.stage,risk:c.risk,severity:c.severity,publishedAt:n.publishedAt,url:n.url,sourceType:n.type});event.description=n.chinese&&['translated','original-zh'].includes(n.chinese.status)?n.chinese.title:'从公开报道识别的'+c.category+'观察事项，具体内容待中文转写与核验';event.history.push(history);event.history=event.history.slice(-32);}
    map.set(id,event);changed.add(id);
  }
  const alerts:EarlyAlert[]=[];
  for(const e of map.values()){
    if(now-e.publishedAt>7*DAY){e.stage='expired';continue;}
    const key=[e.id,e.stage,e.risk,e.severity,Math.floor(e.publishedAt/(4*HOUR))].join(':');
    if(bootstrap){e.lastAlertKey=key;continue;}
    if(!changed.has(e.id)||e.lastAlertKey===key||now-e.publishedAt>2*HOUR)continue;
    const initial=!e.lastAlertKey;e.lastAlertKey=key;
    if(e.severity<2)continue;
    const risk=e.risk==='downside'?'下行风险初报':e.risk==='relief'?'缓和信号待核验':'重要事件观察';
    alerts.push({key:'event:'+key,title:risk+'：'+e.title,reason:e.title+'出现新报道；'+(e.publishers.length>=2?'已有多个发布者报道，仍不等于独立事实核验。':'当前为单一来源报道，尚未交叉核验。')+(e.risk==='downside'?'先纳入下行情景，不等待技术面转弱；不代表价格必然下跌。':e.risk==='relief'?'需重新检查已有下行风险判断。':'事件本身不自动等于利好或利空。')+'\n来源：'+e.publishers.join('、')+'\n'+e.url+'\n此为关键词风险筛查初报，后续模型将结合价格和原文摘要复核。',at:now,publishedAt:e.publishedAt,evidenceIds:e.newsIds.slice(-6),eventId:e.id,phase:initial?'initial':'update',priority:e.severity===3?'high':'normal',expiresAt:now+DAY});
  }
  return{events:[...map.values()].filter(e=>now-e.updatedAt<=30*DAY).sort((a,b)=>b.publishedAt-a.publishedAt).slice(0,80),alerts};
}
