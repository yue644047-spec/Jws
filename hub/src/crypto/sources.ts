import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { setGlobalProxyFromEnv } from 'node:http';
import type { Candle, Coin, News, Observation } from './types.ts';
export const DAY = 86_400_000;
export const HOUR = 3_600_000;
export const hash = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 24);
export const FEEDS = [
  { id: 'fed', name: '美联储货币政策', url: 'https://www.federalreserve.gov/feeds/press_monetary.xml', type: 'official' },
  { id: 'bls', name: '美国劳工统计局', url: 'https://www.bls.gov/feed/bls_latest.rss', type: 'official' },
  { id: 'policy', name: '美国总统文件 Federal Register', url: 'https://www.federalregister.gov/api/v1/documents.json?conditions%5Btype%5D%5B%5D=PRESDOCU&per_page=20&order=newest', type: 'official' },
  { id: 'coindesk', name: 'CoinDesk 报道', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/', type: 'media' },
  { id: 'zcash', name: 'Zcash 官方节点发布', url: 'https://github.com/zcash/zcash/releases.atom', type: 'project' },
  { id: 'ethereum', name: 'Ethereum Foundation 公告', url: 'https://blog.ethereum.org/feed.xml', type: 'project' },
  { id: 'bbc-world', name: 'BBC 国际', url: 'https://feeds.bbci.co.uk/news/world/rss.xml', type: 'media' },
  { id: 'bbc-business', name: 'BBC 商业经济', url: 'https://feeds.bbci.co.uk/news/business/rss.xml', type: 'media' },
  { id: 'dw-world', name: '德国之声国际', url: 'https://rss.dw.com/rdf/rss-en-world', type: 'media' },
  { id: 'aljazeera', name: '半岛电视台国际', url: 'https://www.aljazeera.com/xml/rss/all.xml', type: 'media' }
] as const;
export const WATCH_FEEDS=FEEDS.filter(s=>['bbc-world','bbc-business','dw-world','aljazeera','fed','bls','policy'].includes(s.id));
export const MACROS = [
  { id: 'SP500', name: '标普 500', rate: false, maxAgeDays:7 }, { id: 'NASDAQCOM', name: '纳斯达克综合', rate: false, maxAgeDays:7 },
  { id: 'DTWEXBGS', name: '广义美元指数', rate: false, maxAgeDays:12 }, { id: 'DGS10', name: '美国十年期国债收益率', rate: true, maxAgeDays:7 }
];
export const fredUrl = (id: string, now: number) => 'https://fred.stlouisfed.org/graph/fredgraph.csv?id=' + id + '&cosd=' + new Date(now-120*DAY).toISOString().slice(0,10);
export const candleUrl = (coin: Coin) => 'https://www.okx.com/api/v5/market/history-candles?instId=' + coin + '-USDT&bar=1Dutc&limit=100';
export const hourlyUrl = (coin:Coin) => 'https://www.okx.com/api/v5/market/history-candles?instId='+coin+'-USDT&bar=1H&limit=100';
export const spotUrl = (coin:Coin) => 'https://www.okx.com/api/v5/market/ticker?instId='+coin+'-USDT';
export function parseSpot(text:string,coin:Coin,now:number):{price:number;at:number}{
  const raw=JSON.parse(text), row=raw?.data?.[0];const price=Number(row?.last),at=Number(row?.ts);
  if(raw.code!=='0'||row?.instId!==coin+'-USDT'||!Number.isFinite(price)||price<=0||!Number.isFinite(at)||at>now+300_000||now-at>600_000)throw new Error('现价标的、价格或时间无效');
  return{price,at};
}
// Configure before the first request. Public fetch respects existing proxies;
// the hub and local models keep their direct loopback/LAN connections.
if(process.env.HTTPS_PROXY||process.env.https_proxy||process.env.HTTP_PROXY||process.env.http_proxy){
  setGlobalProxyFromEnv({...process.env,no_proxy:[process.env.no_proxy??process.env.NO_PROXY,'127.0.0.1','localhost','::1','10.0.0.0-10.255.255.255','172.16.0.0-172.31.255.255','192.168.0.0-192.168.255.255'].filter(Boolean).join(',')});
}
export function redirectTarget(from:string,location:string,hops:number):string {
  const start=new URL(from),next=new URL(location,start);
  if(hops>=2||next.protocol!=='https:'||next.username||next.password||next.port||next.hostname.replace(/^www\./,'')!==start.hostname.replace(/^www\./,''))throw new Error('来源重定向超出允许范围');
  return next.href;
}
export async function fetchText(url: string, signal?: AbortSignal, hops=0): Promise<string> {
  if(new URL(url).protocol!=='https:')throw new Error('公开来源必须使用 HTTPS');
  const response=await fetch(url,{redirect:'manual',signal:AbortSignal.any([AbortSignal.timeout(30000),...(signal?[signal]:[])]),headers:{'user-agent':'Jws/0.6 personal local research',accept:'application/json, application/xml, text/csv, text/xml;q=0.9, */*;q=0.5'}});
  const location=response.headers.get('location');
  if([301,302,307,308].includes(response.status)&&location){await response.body?.cancel();return fetchText(redirectTarget(url,location,hops),signal,hops+1);}
  if(response.status!==200){await response.body?.cancel();throw new Error('HTTP '+response.status);}
  if(!response.body)throw new Error('来源返回空响应');
  const reader=response.body.getReader(),chunks:Uint8Array[]=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>2_000_000){await reader.cancel();throw new Error('来源响应超过 2 MB');}chunks.push(value);}}
  finally{reader.releaseLock();}
  return Buffer.concat(chunks).toString('utf8');
}
export function parseCandles(text: string, now: number, period=DAY): Candle[] {
  if(![DAY,HOUR,4*HOUR].includes(period))throw new Error('不支持的行情周期');
  const label=period===HOUR?'小时线':period===4*HOUR?'4小时线':'日线';
  const raw=JSON.parse(text); if(raw?.code!=='0' || !Array.isArray(raw.data)) throw new Error('OKX '+label+'响应无效');
  const rows=new Map<number,Candle>();
  for(const row of raw.data) {
    if(!Array.isArray(row)||row[8]!=='1') continue;
    const [at,open,high,low,close]=row.slice(0,5).map(Number);
    if(!Number.isFinite(at)||at<=0||at%period!==0||at+period>now||![open,high,low,close].every(x=>Number.isFinite(x)&&x>0)||high<Math.max(open,close)||low>Math.min(open,close)||low>high) continue;
    const volume=Number(row[5]);
    rows.set(at,{at,closeAt:at+period,open,high,low,close,...((typeof row[5]==='string'||typeof row[5]==='number')&&row[5]!==''&&Number.isFinite(volume)&&volume>=0?{volume}:{})});
  }
  const result=[...rows.values()].sort((a,b)=>a.at-b.at);
  if(!result.length) throw new Error('没有有效的已收盘 UTC '+label);
  return result;
}
export const parseHourlyCandles=(text:string,now:number)=>parseCandles(text,now,HOUR);
export function parseCsv(text: string, id: string, now: number): Observation[] {
  const lines=text.replace(/^\uFEFF/,'').trim().split(/\r?\n/);
  const header=lines.shift()?.replaceAll('"','').split(',');
  if(!header||header.length!==2||header[1]!==id) throw new Error('FRED CSV 表头无效');
  const values=new Map<string,number>();
  for(const line of lines) {
    const [date,raw]=line.replaceAll('"','').split(',');
    if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!raw?.trim()||raw==='.')continue;
    const at=Date.parse(date+'T00:00:00Z'), value=Number(raw);
    if(Number.isFinite(at)&&new Date(at).toISOString().slice(0,10)===date&&at<=now&&Number.isFinite(value)&&value>=0)values.set(date,value);
  }
  const result=[...values].map(([date,value])=>({date,value})).sort((a,b)=>a.date.localeCompare(b.date));
  if(!result.length) throw new Error('FRED 没有有效观测值');
  return result;
}
export function plain(text: string): string {
  return text.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1').replace(/<[^>]*>/g,' ').replace(/&(?:#(x[0-9a-f]+|\d+)|amp|lt|gt|quot|apos|nbsp);/gi,(entity,n)=> {
    if(n){ const code=n[0].toLowerCase()==='x'?parseInt(n.slice(1),16):Number(n); return code>0&&code<=0x10ffff ? String.fromCodePoint(code):''; }
    return ({'&amp;':'&','&lt;':'<','&gt;':'>','&quot;':'"','&apos;':"'",'&nbsp;':' '} as Record<string,string>)[entity.toLowerCase()]??'';
  }).replace(/<[^>]*>/g,' ').replace(/[\x00-\x1f]/g,' ').replace(/\s+/g,' ').trim();
}
export function publicUrl(value: string, base?: string): string | null {
  try {const u=new URL(value,base);if(u.protocol!=='https:'||u.username||u.password||isIP(u.hostname)||u.hostname==='localhost'||u.hostname.endsWith('.local')||u.port)return null;
    u.hash=''; for(const key of [...u.searchParams.keys()])if(/^(utm_|fbclid|gclid)/i.test(key))u.searchParams.delete(key);return u.href;
  } catch{return null;}
}
const field=(xml:string,tag:string)=>xml.match(new RegExp('<'+tag+'(?:\\s[^>]*)?>([\\s\\S]*?)<\\/'+tag+'>','i'))?.[1]??'';
export function topicsFor(value: string): string[] {
  const rules: [string,RegExp][]=[['利率与流动性',/fomc|federal open market|federal reserve|interest rate|monetary policy|quantitative|rate cut|rate hike|美联储|降息|加息/i],['通胀与就业',/inflation|consumer price|employment|payroll|labor market|通胀|非农|就业|CPI\b/i],['选举与政策',/election|president|tariff|executive order|congress|选举|总统|关税|国会/i],['监管与机构',/\bsec\b|\betf\b|regulat|court|custody|监管|法院|机构/i],['币种与技术',/bitcoin|ethereum|\bether\b|zcash|\bbtc\b|\beth\b|\bzec\b|protocol|upgrade|privacy|比特币|以太坊|隐私/i]];
  rules.push(['地缘冲突',/\b(war|wars|warfare|military|airstrikes?|missiles?|invasion|ceasefire|truce|iran|hormuz|nuclear|russia|ukraine|israel|taiwan)\b|战争|军事|袭击|停火|伊朗|霍尔木兹|核武|乌克兰|以色列|台海/i],['国际贸易与制裁',/\b(sanctions?|tariffs?|embargo|trade war|export controls?|shipping|oil|opec|energy crisis)\b|制裁|禁运|关税|出口管制|航运|石油/i],['全球金融风险',/\b(stock market|stocks|equities|nasdaq|s&p|bond yields?|dollar|banking crisis|default|recession|financial crisis|liquidity)\b|美股|股市|美元|债务违约|衰退|金融危机/i]);
  return rules.filter(([,re])=>re.test(value)).map(([label])=>label);
}
const policyFocus=/tariff|sanction|trade|treasury|economic|monetary|energy|petroleum|\boil\b|digital asset|cryptocurrenc|bitcoin|ethereum|financial|bank|\btax\b|fiscal|budget|election|supply chain|关税|制裁|贸易|经济|能源|财政|选举/i;
function coinScope(text:string,sourceIds:string[],topics:string[]):Coin[]{
  const direct=(['BTC','ZEC','ETH'] as Coin[]).filter(c=>new RegExp(({BTC:'bitcoin|\\bbtc\\b|比特币',ETH:'ethereum|\\bether\\b|\\beth\\b|以太坊',ZEC:'zcash|\\bzec\\b|隐私币'})[c],'i').test(text));
  if(sourceIds.includes('zcash')&&!direct.includes('ZEC'))direct.push('ZEC');
  if(sourceIds.includes('ethereum')&&!direct.includes('ETH'))direct.push('ETH');
  if(direct.length)return direct;
  const macro=topics.some(t=>['利率与流动性','通胀与就业','选举与政策'].includes(t));
  if(!macro&&/\bxrp\b|ripple|solana|\bsol\b|dogecoin|\bdoge\b|chainflip|\bflip\b|cardano|\bada\b|\bbnb\b/i.test(text))return[];
  return ['BTC','ZEC','ETH'];
}
function normalizeNews(row:News):News|null{
  const text=row.title+' '+row.excerpt;
  if(row.sourceIds.length===1&&row.sourceIds[0]==='policy'&&!policyFocus.test(text))return null;
  const topics=[...new Set([...row.topics,...topicsFor(text)])];
  if(!topics.length&&row.sourceIds.includes('fed'))topics.push('利率与流动性');
  if(!topics.length&&row.sourceIds.includes('bls'))topics.push('通胀与就业');
  const coins=coinScope(text,row.sourceIds,topics);return coins.length?{...row,topics,coins}:null;
}
export function parseFeed(xml:string, source:{id:string;name:string;url:string;type:News['type']}, now:number): News[] {
  if(source.id==='policy'&&xml.trim().startsWith('{')){
    const raw=JSON.parse(xml);if(!Array.isArray(raw.results))throw new Error('总统文件 API 响应无效');
    return raw.results.flatMap((row:Record<string,unknown>)=>{
      const title=plain(String(row.title??'')).slice(0,250),excerpt=plain(String(row.abstract??'')).slice(0,900),url=publicUrl(String(row.html_url??''));
      const date=String(row.publication_date??''),publishedAt=/^\d{4}-\d{2}-\d{2}$/.test(date)?Date.parse(date+'T00:00:00Z'):NaN,topics=topicsFor(title+' '+excerpt);
      if(!title||!url||!topics.length||!policyFocus.test(title+' '+excerpt)||!Number.isFinite(publishedAt)||publishedAt>now||now-publishedAt>45*DAY)return[];
      return[{id:hash(url),title,excerpt,url,sourceIds:[source.id],publishers:[source.name],type:source.type,publishedAt,updatedAt:null,datePrecision:'day' as const,observedAt:now,topics,coins:['BTC','ZEC','ETH'] as Coin[]}];
    }).slice(0,30);
  }
  if(/<!DOCTYPE|<!ENTITY/i.test(xml)||!/<(?:rss|feed|rdf:RDF)\b/i.test(xml))throw new Error('不是受支持的 RSS / Atom');
  const result: News[]=[];
  for(const m of xml.matchAll(/<(?:item|entry)(?:\s[^>]*)?>[\s\S]*?<\/(?:item|entry)>/gi)){
    const entry=m[0], title=plain(field(entry,'title')).slice(0,250);
    const link=plain(field(entry,'link'))||entry.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?\s*>/i)?.[1]||'';
    const url=publicUrl(link,source.url); if(!title||!url)continue;
    const date=plain(field(entry,'pubDate')||field(entry,'published')||field(entry,'dc:date'));
    const at=Date.parse(date), publishedAt=Number.isFinite(at)?at:null,updated=Date.parse(plain(field(entry,'updated'))),updatedAt=Number.isFinite(updated)?updated:null;
    const sourceTime=publishedAt??updatedAt;
    if(sourceTime!==null&&(sourceTime>now+300_000||sourceTime<now-45*DAY))continue;
    const excerpt=plain(field(entry,'description')||field(entry,'summary')||field(entry,'content:encoded')||field(entry,'content')).slice(0,900);
    const topics=topicsFor(title+' '+excerpt);if(!topics.length && !['fed','bls','zcash','ethereum'].includes(source.id))continue;
    if(!topics.length&&source.type==='project')topics.push('币种与技术');
    if(!topics.length&&source.id==='fed')topics.push('利率与流动性');
    if(!topics.length&&source.id==='bls')topics.push('通胀与就业');
    const text=title+' '+excerpt;
    const coins=coinScope(text,[source.id],topics);if(!coins.length)continue;
    result.push({id:hash(url),title,excerpt,url,sourceIds:[source.id],publishers:[source.name],type:source.type,publishedAt,updatedAt,datePrecision:publishedAt===null?'unknown':'time',observedAt:now,topics,coins});
    if(result.length>=(['bbc-world','bbc-business','dw-world','aljazeera'].includes(source.id)?16:30))break;
  }
  return result;
}
export function mergeNews(previous:News[], incoming:News[], now:number): News[] {
  previous=previous.map(normalizeNews).filter((x):x is News=>x!==null);incoming=incoming.map(normalizeNews).filter((x):x is News=>x!==null);
  const rows=new Map(previous.map(row=>[row.id,{...row,sourceIds:[...row.sourceIds],publishers:[...row.publishers]}]));
  const titles=new Map([...rows.values()].map(row=>[row.title.toLowerCase().replace(/[^\p{L}\p{N}]/gu,''),row.id]));
  for(const row of incoming){ const title=row.title.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');const key=rows.has(row.id)?row.id:titles.get(title)??row.id;
    const old=rows.get(key),sameUrl=old?.id===row.id;
    if(sameUrl&&old!.title!==row.title){const oldTitle=old!.title.toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');if(titles.get(oldTitle)===key)titles.delete(oldTitle);}
    rows.set(key,old?{...old,...(sameUrl?{title:row.title,excerpt:row.excerpt,updatedAt:row.updatedAt,topics:row.topics,coins:row.coins}:{}),sourceIds:[...new Set([...old.sourceIds,...row.sourceIds])],publishers:[...new Set([...old.publishers,...row.publishers])]}:row);titles.set(title,key);
  }
  return [...rows.values()].map(normalizeNews).filter((x):x is News=>x!==null).filter(x=>(x.publishedAt??x.updatedAt??x.observedAt)>=now-45*DAY).sort((a,b)=>(b.publishedAt??b.updatedAt??b.observedAt)-(a.publishedAt??a.updatedAt??a.observedAt)).slice(0,300);
}
