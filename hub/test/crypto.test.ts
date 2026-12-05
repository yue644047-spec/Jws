import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { defaults } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { createHub } from '../src/server.ts';
import { CryptoService } from '../src/crypto/service.ts';
import { analyze, reviewReports } from '../src/crypto/analysis.ts';
import { DAY, HOUR, FEEDS, mergeNews, parseCandles, parseCsv, parseFeed, parseSpot, publicUrl, redirectTarget } from '../src/crypto/sources.ts';
import { apiModel, validateModel, validatePredictions } from '../src/crypto/model.ts';
import { COINS } from '../src/crypto/types.ts';
import type { Coin, Forecast, Report } from '../src/crypto/types.ts';
import type { ModelCall } from '../src/crypto/model.ts';
const initial=Date.parse('2026-11-22T12:00:00Z');
function predictionRows(coin:Coin){return [{days:1,direction:'down',confidence:'medium',thesis:'小时技术与消息共同影响未来方向',trigger:'观察后续价格与消息确认',invalidation:'若技术或消息逆转则失效',risks:['资料可能更新或预测有误'],evidenceIds:['price-'+coin],factors:{technical:{direction:'down',reason:'短线技术条件转弱',evidenceIds:['hourly-'+coin]},news:{direction:'insufficient',impact:'none',reason:'没有可确认的独立新消息',evidenceIds:[]},fusionReason:'暂无有效新消息，按小时技术判断'}}];}
function goodModel(){return {coins:COINS.map(coin=>({coin,summary:'未来1天条件判断',bullish:[{text:'现有证据',evidenceIds:['price-'+coin]}],bearish:[],predictions:predictionRows(coin)}))};}
function bars(now=initial,fall=false){const today=Math.floor(now/DAY)*DAY;return JSON.stringify({code:'0',data:Array.from({length:100},(_,i)=>{const at=today-(100-i)*DAY,c=fall?250-i:100+i;return[String(at),String(c),String(c+2),String(c-2),String(c),'1','1','1','1'];}).reverse()});}
function hours(now=initial){const hour=3600000,today=Math.floor(now/hour)*hour;return JSON.stringify({code:'0',data:Array.from({length:100},(_,i)=>{const at=today-(100-i)*hour,c=100+i;return[String(at),String(c),String(c+2),String(c-2),String(c),'10','1','1','1'];}).reverse()});}
function csv(id:string,now=initial){return 'observation_date,'+id+'\n'+Array.from({length:20},(_,i)=>new Date(now-(25-i)*DAY).toISOString().slice(0,10)+','+(id==='DGS10'?4:id==='DTWEXBGS'?100:100+i)).join('\n');}
function feed(now=initial,title='Bitcoin policy outlook',url='https://www.coindesk.com/one'){return '<?xml version="1.0"?><rss><channel><item><title><![CDATA['+title+']]></title><link>'+url+'</link><description>Monetary policy and risk conditions; not a trade instruction.</description><pubDate>'+new Date(now-3600000).toUTCString()+'</pubDate></item></channel></rss>';}
function fixture(options:{model?:ModelCall;ai?:boolean;desktop?:boolean;notify?:()=>Promise<void>}={}){
  const dir=mkdtempSync(join(tmpdir(),'jws-crypto-'));let now=initial,fall=false,newArticle=false,articleTitle='Presidential election policy and Bitcoin';const failed=new Set<string>();
  const cfg={...defaults(),dataDir:dir,demo:true,enableAi:options.ai??false,desktopReminders:options.desktop??false,copyVerificationCodes:false,external:{...defaults().external,enabled:false}};
  const sources=new Store(dir,()=>now);
  const fetcher=async(url:string)=>{
    if([...failed].some(key=>url.includes(key)))throw new Error('来源故障');
    if(url.includes('history-candles'))return url.includes('bar=1H')?hours(Math.min(now,Number(new URL(url).searchParams.get('after'))||now)):bars(now,fall);
    if(url.includes('/ticker?')){const coin=COINS.find(c=>url.includes(c+'-USDT'))!;return JSON.stringify({code:'0',data:[{instId:coin+'-USDT',last:'222',ts:String(now)}]});}
    if(url.includes('fredgraph'))return csv(new URL(url).searchParams.get('id')!,now);
    return feed(now,newArticle?articleTitle:'Bitcoin policy outlook',newArticle?'https://www.coindesk.com/two':'https://www.coindesk.com/one');
  };
  const service=new CryptoService(cfg,sources,{clock:()=>now,fetchText:fetcher,model:options.model,notify:options.notify});
  return{dir,cfg,sources,fetcher,service,failed,setNow:(v:number)=>{now=v;},setFall:()=>{fall=true;},newArticle:(title='Presidential election policy and Bitcoin')=>{newArticle=true;articleTitle=title;},clean:()=>{service.stop();rmSync(dir,{recursive:true,force:true});}};
}
test('只使用已收盘日线，拒绝坏数据、未收盘和未来数据',()=>{
  const raw=JSON.parse(bars());raw.data.unshift([String(Math.floor(initial/DAY)*DAY),'200','202','198','201','0','0','0','0']);
  const parsed=parseCandles(JSON.stringify(raw),initial);assert.equal(parsed.length,100);assert.ok(parsed.at(-1)!.closeAt<=initial);
  raw.data[1][4]='NaN';assert.equal(parseCandles(JSON.stringify(raw),initial).length,99);
  assert.throws(()=>parseCandles('{"code":"500","data":[]}',initial));
  assert.throws(()=>parseSpot(JSON.stringify({code:'0',data:[{instId:'ETH-USDT',last:'2',ts:initial}]}),'BTC',initial));
});
test('宏观 CSV 忽略缺失、无效和未来日期，保留真实观测日期',()=>{
  const rows=parseCsv('observation_date,DGS10\n2026-11-20,4.2\n2026-11-21,.\n2026-11-22,\n2026-11-23,9\n2026-11-32,1','DGS10',initial);
  assert.deepEqual(rows,[{date:'2026-11-20',value:4.2}]);assert.throws(()=>parseCsv('<html>blocked</html>','DGS10',initial));
});
test('RSS 与 Atom 清理标签，不虚构发布时间，拒绝实体声明和非公开链接',()=>{
  const rows=parseFeed(feed(),FEEDS[3],initial);assert.equal(rows.length,1);assert.equal(rows[0].type,'media');assert.deepEqual(rows[0].coins,['BTC']);
  const atom='<feed><entry><title>Ethereum upgrade</title><link href="https://blog.ethereum.org/test"/><summary>Protocol change</summary><updated>2026-11-21T10:00:00Z</updated></entry></feed>';
  assert.equal(parseFeed(atom,FEEDS[5],initial)[0].publishedAt,null);
  assert.equal(parseFeed(feed(initial+10*DAY),FEEDS[3],initial).length,0);
  assert.throws(()=>parseFeed('<!DOCTYPE rss><rss></rss>',FEEDS[3],initial));
  for(const url of ['javascript:alert(1)','https://127.0.0.1/x','https://localhost/x','https://user:pass@example.com'])assert.equal(publicUrl(url),null);
});
test('跨来源的相同标题归为一条，保留发布者和第一次观察时间',()=>{
  const first=parseFeed(feed(),FEEDS[3],initial),second=parseFeed(feed(initial,'Bitcoin policy outlook','https://www.federalreserve.gov/two'),FEEDS[0],initial+1);
  const merged=mergeNews(first,second,initial+2);assert.equal(merged.length,1);assert.equal(merged[0].publishers.length,2);assert.equal(merged[0].observedAt,initial);
});

test('允许来源的 HTTPS 规范地址跳转，拒绝跨站、凭据和无限跳转',()=>{
  assert.equal(redirectTarget('https://blog.ethereum.org/feed.xml','/en/feed.xml',0),'https://blog.ethereum.org/en/feed.xml');
  assert.equal(redirectTarget('https://www.coindesk.com/rss/','https://coindesk.com/rss',0),'https://coindesk.com/rss');
  for(const target of ['http://blog.ethereum.org/rss','https://example.com/rss','https://user:pass@blog.ethereum.org/rss'])assert.throws(()=>redirectTarget('https://blog.ethereum.org/feed.xml',target,0),/范围/);
  assert.throws(()=>redirectTarget('https://blog.ethereum.org/feed.xml','/feed.xml',2),/范围/);
});

test('新闻聚焦三币和宏观，修正 Ether 归属并保留同一链接的最新摘要',()=>{
  assert.deepEqual(parseFeed(feed(initial,'Ether treasury faces pressure'),FEEDS[3],initial)[0].coins,['ETH']);
  const other=feed(initial,'XRP ETF assets fall').replace('Monetary policy and risk conditions; not a trade instruction.','XRP trading activity');
  assert.equal(parseFeed(other,FEEDS[3],initial).length,0);
  const first=parseFeed(feed(),FEEDS[3],initial),update=parseFeed(feed(initial,'Bitcoin policy update'),FEEDS[3],initial+1000);
  const merged=mergeNews(first,update,initial+1000);assert.equal(merged[0].title,'Bitcoin policy update');assert.equal(merged[0].observedAt,initial);
  const policy=JSON.stringify({results:[{title:'Presidential determination on wildfire suppression',html_url:'https://www.federalregister.gov/one',publication_date:'2026-11-20'}]});
  assert.equal(parseFeed(policy,FEEDS[2],initial).length,0);
});
test('真实采集到研判快照，使用现价作为复盘起点；相同证据不重复生成报告',async()=>{
  const f=fixture({model:async()=>goodModel()});try{await f.service.check();const data=f.service.status(),report=data.report!;assert.equal(report.outlooks.length,3);assert.ok(report.outlooks.every(o=>o.bias==='bullish'&&o.quality==='complete'));assert.equal(data.alerts.length,0,'首次检查只建立基线');
    const bytes=readFileSync(join(f.dir,'crypto','reports',report.id+'.json'),'utf8');const disk=JSON.parse(readFileSync(join(f.dir,'crypto','state.json'),'utf8'));assert.equal(disk.forecasts[0].outlooks[0].close,222,'不能使用较早的日线收盘冒充预测起点');
    await f.service.check();assert.deepEqual(f.service.status().report!.evidence,report.evidence);assert.equal(f.service.status().reports.length,1);assert.equal(readFileSync(join(f.dir,'crypto','reports',report.id+'.json'),'utf8'),bytes);
  }finally{f.clean();}
});
test('一个币或宏观来源失败时独立降级，不使用陈旧价格继续给方向',async()=>{
  const f=fixture();try{f.failed.add('instId=ZEC');f.failed.add('id=SP500');await f.service.check();const r=f.service.status().report!;assert.equal(r.outlooks.find(x=>x.coin==='ZEC')!.bias,'insufficient');assert.equal(r.outlooks.find(x=>x.coin==='BTC')!.quality,'partial');assert.ok(r.sources.some(x=>!x.ok));
    const old=parseCandles(bars(initial-10*DAY),initial);const r2=analyze({at:initial,candles:{BTC:old},series:{},news:[],sources:[]});assert.equal(r2.outlooks[0].bias,'insufficient');
    const series=Object.fromEntries(['SP500','NASDAQCOM','DTWEXBGS','DGS10'].map(id=>[id,parseCsv(csv(id,id==='DTWEXBGS'?initial-3*DAY:initial),id,initial)]));
    const weekly=analyze({at:initial,candles:{BTC:parseCandles(bars(),initial)},series,news:[],sources:[]});assert.equal(weekly.outlooks[0].quality,'complete','美元数据正常发布滞后不应冒充来源故障');
    series.DTWEXBGS=parseCsv(csv('DTWEXBGS',initial-8*DAY),'DTWEXBGS',initial);assert.equal(analyze({at:initial,candles:{BTC:parseCandles(bars(),initial)},series,news:[],sources:[]}).outlooks[0].quality,'partial');
  }finally{f.clean();}
});
test('研究、反向复核与综合说明按顺序执行，未知引用不能进入报告',async()=>{
  const calls:string[]=[];const good=(role:string)=>({coins:COINS.map(coin=>({coin,summary:role+' 基于现有证据，条件变化仍需核对',bullish:[{text:'价格条件支持',evidenceIds:['price-'+coin]}],bearish:[],predictions:predictionRows(coin)}))});
  const f=fixture({ai:true,model:async(role)=>{calls.push(role);return good(role);}});
  try{await f.service.check();assert.deepEqual(calls,['research','critic','synthesis']);const r=f.service.status().report!;assert.equal(r.mode,'model-api');assert.deepEqual(r.collaboration!.map(x=>x.role),calls);const bad=good('bad');bad.coins[0].bullish[0].evidenceIds=['invented'];assert.throws(()=>validateModel(bad,r),/不存在/);}finally{f.clean();}
  const bad=fixture({ai:true,model:async()=>{throw new Error('模型不可用');}});try{await bad.service.check();assert.equal(bad.service.status().report!.mode,'rules');assert.match(bad.service.status().report!.modelError,/不可用/);}finally{bad.clean();}
});

test('模型 API 使用短证据编号，前序产物与返回引用均映射回原始来源',async()=>{
  const f=fixture();try{
    const credentialFile=join(f.dir,'model.env');writeFileSync(credentialFile,'DEEPSEEK_API_KEY=sk-fixturecredential000001\n');
    const cfg={...f.cfg,modelApi:{provider:'DeepSeek' as const,baseUrl:'https://api.deepseek.com/v1',model:'deepseek-fixture',credentialFile,credentialIndex:0,credentialField:'DEEPSEEK_API_KEY' as const}};
    const report=analyze({at:initial,candles:Object.fromEntries(COINS.map(coin=>[coin,parseCandles(bars(),initial)])),series:{},news:[],sources:[]});
    const aliases=COINS.map(coin=>'E'+(report.evidence.findIndex(e=>e.id==='price-'+coin)+1));
    let sent:any;const call=apiModel(cfg,async(_url,_key,body)=>{sent=body;return{choices:[{finish_reason:'stop',message:{content:JSON.stringify({coins:COINS.map((coin,i)=>({coin,summary:'公开证据',bullish:[{text:'条件',evidenceIds:[aliases[i]]}],bearish:[]}))})}}]};});
    const result=validateModel(await call('critic',{evidence:report.evidence,research:[{bullish:[{evidenceIds:['price-BTC']}]}]},new AbortController().signal),report);
    const wire=JSON.parse(sent.messages[1].content);assert.equal(wire.evidence[0].id,'E1');assert.deepEqual(wire.research[0].bullish[0].evidenceIds,[aliases[0]]);
    assert.equal(sent.thinking.type,'disabled');assert.ok(!sent.messages[1].content.includes('sk-fixture'));assert.deepEqual(result.map(row=>row.bullish[0].evidenceIds[0]),COINS.map(coin=>'price-'+coin));
  }finally{f.clean();}
});

test('错误引用只修正一次，修正有效后继续协作；持续错误会有界降级',async()=>{
  const calls:string[]=[];let first=true;
  const f=fixture({model:async(role)=>{calls.push(role);const value={coins:COINS.map(coin=>({coin,summary:'有条件判断',bullish:[{text:'证据条件',evidenceIds:['price-'+coin]}],bearish:[],predictions:predictionRows(coin)}))};if(first){first=false;value.coins[0].bullish[0].evidenceIds=['invented'];}return value;}});
  try{await f.service.check();assert.deepEqual(calls,['research','research','critic','synthesis']);assert.equal(f.service.status().report!.mode,'model-api');assert.equal(f.service.status().report!.modelRepairs,1);}finally{f.clean();}
  let attempts=0;const bad=fixture({model:async()=>{attempts++;return{coins:COINS.map(coin=>({coin,summary:'无效',bullish:[{text:'错误引用',evidenceIds:['invented']}],bearish:[]}))};}});
  try{await bad.service.check();assert.equal(attempts,2);assert.equal(bad.service.status().report!.mode,'rules');assert.equal(bad.service.status().report!.collaboration?.length??0,0);}finally{bad.clean();}
});
test('到期之前不复盘；使用未来真实收盘并保留首次评估，分歧不伪造命中',()=>{
  const forecasts:Forecast[]=[{id:'test',at:initial,outlooks:[{coin:'BTC',bias:'bullish',close:100},{coin:'ETH',bias:'mixed',close:100}],horizons:[{days:7,flatBand:3}]}];
  const candle={at:initial+6*DAY,closeAt:initial+7*DAY,open:110,high:112,low:108,close:110};
  assert.equal(reviewReports(forecasts,{BTC:[candle]},[],initial+6*DAY).length,0);
  const rows=reviewReports(forecasts,{BTC:[candle],ETH:[candle]},[],initial+8*DAY);assert.equal(rows[0].matched,true);assert.equal(rows[1].matched,null);
  assert.deepEqual(reviewReports(forecasts,{BTC:[{...candle,close:50}]},rows,initial+9*DAY),rows);
});

test('模型只发布1天预测，技术与消息分开保存，拒绝旧周期和无效引用',async()=>{
  const f=fixture({model:async()=>({coins:COINS.map(coin=>({coin,summary:'未来条件判断',bullish:[{text:'现有证据',evidenceIds:['price-'+coin]}],bearish:[],predictions:predictionRows(coin)}))})});
  try{
    await f.service.check();const r=f.service.status().report!;assert.equal(r.mode,'model-api');assert.equal(r.outlooks[0].bias,'bullish');assert.deepEqual(r.outlooks[0].predictions!.map(p=>p.direction),['down']);
    const disk=JSON.parse(readFileSync(join(f.dir,'crypto','state.json'),'utf8'));assert.deepEqual(disk.forecasts[0].outlooks[0].predictions.map((p:any)=>p.direction),['down']);assert.equal(disk.forecasts[0].primary,true);assert.equal(disk.forecasts[0].outlooks[0].predictions[0].factors.weights.technical,100);
    assert.throws(()=>validatePredictions([predictionRows('BTC')[0],predictionRows('BTC')[0]],'BTC',r),/1天/);
    const invalid=predictionRows('BTC');invalid[0].evidenceIds=['imaginary'];assert.throws(()=>validatePredictions(invalid,'BTC',r),/预测/);
    const unavailable=structuredClone(r);unavailable.outlooks[0].spot=null;assert.ok(validatePredictions(predictionRows('BTC'),'BTC',unavailable).every(p=>p.direction==='insufficient'&&p.basis==='unavailable'));
    assert.match(readFileSync(join(f.dir,'crypto','reports',r.id+'.md'),'utf8'),/未来1天：下跌/);assert.ok(readFileSync(join(f.dir,'crypto','observations',r.id+'.json'),'utf8').includes('宏观序列'));
  }finally{f.clean();}
});

test('复盘按各周期模型预测核对，震荡预测可计命中，旧规则单列',()=>{
  const forecasts:Forecast[]=[{id:'model',at:initial,outlooks:[{coin:'BTC',bias:'bullish',close:100,predictions:[{days:7,direction:'down',basis:'model'},{days:30,direction:'range',basis:'model'}]}],horizons:[{days:7,flatBand:3},{days:30,flatBand:8}]}];
  const bar=(days:number,close:number)=>({at:initial+(days-1)*DAY,closeAt:initial+days*DAY,open:close,high:close,low:close,close});
  const rows=reviewReports(forecasts,{BTC:[bar(7,80),bar(30,102)]},[],initial+31*DAY);assert.deepEqual(rows.map(r=>r.matched),[true,true]);assert.deepEqual(rows.map(r=>r.predictionDirection),['down','range']);assert.ok(rows.every(r=>r.basis==='model'));
  assert.deepEqual(reviewReports(forecasts,{BTC:[bar(7,120),bar(30,150)]},rows,initial+32*DAY),rows);
});

test('每天每币首份有效预测冻结；日内修订不重复评分，次日已实现误差进入新预测',async()=>{
  const feedbackCounts:number[]=[];const f=fixture({model:async(_role,input)=>{feedbackCounts.push((input as any).learning.sampleCount);return goodModel();}});
  try{
    await f.service.check();const first=f.service.status().report!,file=join(f.dir,'crypto','daily','2026-11-22','BTC.json'),bytes=readFileSync(file,'utf8');assert.equal(first.daily?.primary,true);assert.equal(f.service.status().learning.sampleCount,0);
    f.setNow(initial+3600000);await f.service.check();assert.equal(f.service.status().report!.daily?.primary,false);assert.equal(JSON.parse(readFileSync(join(f.dir,'crypto','state.json'),'utf8')).forecasts.length,1);assert.equal(readFileSync(file,'utf8'),bytes);
    f.setNow(initial+DAY+3600000);await f.service.check();const status=f.service.status();assert.equal(status.reviewStats.dailyEvaluated,3);assert.equal(status.learning.sampleCount,3);assert.equal(feedbackCounts.at(-1),3);assert.equal(status.report!.daily?.primary,true);assert.equal(readFileSync(file,'utf8'),bytes);assert.ok(readFileSync(join(f.dir,'crypto','daily','2026-11-22','BTC-review.md'),'utf8').includes('实际变化'));
    const reopened=new CryptoService(f.cfg,f.sources,{clock:()=>initial+DAY+3600000,fetchText:f.fetcher,model:async()=>goodModel()});try{await reopened.check();assert.equal(reopened.status().reviewStats.dailyEvaluated,3);assert.equal(JSON.parse(readFileSync(join(f.dir,'crypto','state.json'),'utf8')).forecasts.length,2);assert.equal(readFileSync(file,'utf8'),bytes);}finally{reopened.stop();}
  }finally{f.clean();}
});

test('模型跨北京时间午夜完成时，正式日样本归属实际发布日',async()=>{
  const before=Date.parse('2026-11-22T23:59:55+08:00'),after=before+10000;
  const f=fixture({model:async(role)=>{if(role==='synthesis')f.setNow(after);return goodModel();}});
  try{f.setNow(before);await f.service.check();const report=f.service.status().report!;assert.equal(report.daily?.key,'2026-11-23');assert.equal(report.forecastAt,after);assert.ok(readFileSync(join(f.dir,'crypto','daily','2026-11-23','BTC.md'),'utf8').includes('正式日预测'));}finally{f.clean();}
});

test('仅有更新时间的资讯不能作为72小时内新发布的消息因子',()=>{
  const report=analyze({at:initial,candles:{},series:{},sources:[],news:[{id:'updated-only',title:'更新时间不能代替发布',excerpt:'背景资料',url:'https://example.com/news',sourceIds:[],publishers:[],type:'media',publishedAt:null,updatedAt:initial-1000,observedAt:initial,topics:[],coins:['BTC']}]});
  assert.equal(report.evidence.find(e=>e.id==='updated-only')!.at,null);
});

test('消息新鲜且重大时权重可覆盖反向技术信号，过期消息不能冒充新催化',async()=>{
  const f=fixture();try{await f.service.check();const r=f.service.status().report!,news=r.evidence.find(e=>e.kind==='news')!,p=predictionRows('BTC')[0];
    Object.assign(p,{direction:'up',factors:{technical:{direction:'down',reason:'小时技术仍偏弱',evidenceIds:['hourly-BTC']},news:{direction:'up',impact:'major',surprise:'high',pricedIn:'low',reason:'新政策改变风险预期，仍需核验消化程度',evidenceIds:[news.id]},fusionReason:'重大新消息主导，覆盖反向技术信号'}});
    const result=validatePredictions([p],'BTC',r)[0];assert.equal(result.direction,'up');assert.ok(result.factors!.weights.news>=65);assert.equal(result.factors!.weights.news+result.factors!.weights.technical,100);
    const stale=structuredClone(r);stale.evidence.find(e=>e.id===news.id)!.at=initial-8*DAY;assert.throws(()=>validatePredictions([p],'BTC',stale),/7天/);
    p.direction='down';assert.throws(()=>validatePredictions([p],'BTC',r),/重大消息/);
    p.factors.news.direction='insufficient';assert.throws(()=>validatePredictions([p],'BTC',r),/重大消息/);
    p.direction='insufficient';assert.equal(validatePredictions([p],'BTC',r)[0].factors!.weights.news,result.factors!.weights.news);
    p.factors.news.impact='normal';assert.ok(validatePredictions([p],'BTC',r)[0].factors!.weights.news<result.factors!.weights.news);
    const unrelated=structuredClone(r);unrelated.evidence.find(e=>e.id===news.id)!.coins=['ETH'];assert.throws(()=>validatePredictions([p],'BTC',unrelated),/7天/);
  }finally{f.clean();}
});

test('兼容接口把融合理由放在prediction层时原样归一；缺失内容仍拒绝',async()=>{
  const f=fixture();try{await f.service.check();const r=f.service.status().report!,p:any=predictionRows('BTC')[0],reason=p.factors.fusionReason;p.fusionReason=reason;delete p.factors.fusionReason;
    assert.equal(validatePredictions([p],'BTC',r)[0].factors!.fusionReason,reason);delete p.fusionReason;assert.throws(()=>validatePredictions([p],'BTC',r),/fusionReason/);
  }finally{f.clean();}
});

test('停机超过小时线窗口后自动补取到期价格，不用当前价格代替历史结果',async()=>{
  const f=fixture({model:async()=>goodModel()});try{await f.service.check();f.setNow(initial+6*DAY);await f.service.check();assert.equal(f.service.status().reviewStats.dailyEvaluated,3);assert.ok(f.service.status().report!.sources.some(s=>s.id==='review-hourly-BTC'&&s.ok));}finally{f.clean();}
});
test('新政策事件预警持久化、去重、可标记已读，重启不会重发旧消息',async()=>{
  const f=fixture();try{await f.service.check();f.newArticle();f.setNow(initial+3600000);await f.service.check();let data=f.service.status();assert.equal(data.alerts.length,1);assert.ok(data.alerts[0].itemId);assert.equal(f.sources.stats().total,1);
    const id=data.alerts[0].id;f.service.readAlert(id);await f.service.check();data=f.service.status();assert.equal(data.alerts.length,1);
    const reopened=new CryptoService(f.cfg,f.sources,{clock:()=>initial+7200000,fetchText:f.fetcher});assert.equal(reopened.status().alerts[0].readAt,initial+3600000);assert.equal(reopened.status().alerts[0].id,id);reopened.stop();
  }finally{f.clean();}
});
test('静默期保留预警，非静默时按每日额度请求提醒；不伪造用户已读',async()=>{
  let count=0;const f=fixture({desktop:true,notify:async()=>{count++;}});try{await f.service.check();f.newArticle();f.setNow(Date.parse('2026-11-22T23:30:00+08:00'));await f.service.check();assert.equal(count,0);
    f.setNow(Date.parse('2026-11-23T08:30:00+08:00'));await f.service.flushAlerts();assert.equal(count,1);assert.equal(f.service.status().alerts[0].delivery,'sent');assert.equal(f.service.status().alerts[0].readAt,null);
  }finally{f.clean();}
});

test('到价规则和趋势事件共用提醒开关、每日额度及可回查的原始来源',async()=>{
  let count=0;const f=fixture({desktop:true,notify:async()=>{count++;}});
  try{
    await f.service.check();f.service.settings({dailyLimit:1});
    const item=f.sources.receive({kind:'notification',source:'okx',device:'desktop-okx',clientId:'threshold-one',title:'BTC 到价',text:'公开行情触发关注条件'});
    await f.service.marketAlert(item.ack.id);await f.service.marketAlert(item.ack.id);assert.equal(count,1);assert.equal(f.service.status().alerts.length,1);assert.equal(f.service.status().alerts[0].itemId,item.ack.id);
    f.newArticle();f.setNow(initial+3600000);await f.service.check();assert.equal(f.service.status().alerts.length,2);assert.equal(count,1,'到价提醒已用完当天共同额度');
    f.service.settings({notify:false,dailyLimit:3});
    const second=f.sources.receive({kind:'notification',source:'okx',device:'desktop-okx',clientId:'threshold-two',title:'ETH 到价',text:'另一条关注条件'});
    await f.service.marketAlert(second.ack.id);assert.equal(count,1,'关闭电脑预警后到价规则也不弹窗');assert.equal(f.service.status().alerts.length,3);
  }finally{f.clean();}
});

test('采到新事件后中断，重启仍会处理该事件并保留原文链接',async()=>{
  let block=false,entered!:()=>void;const barrier=new Promise<void>(resolve=>{entered=resolve;});
  const f=fixture({model:async(role,_input,signal)=>{
    if(block){entered();await new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('stopped')),{once:true}));}
    return {coins:COINS.map(coin=>({coin,summary:role,bullish:[{text:'条件',evidenceIds:['price-'+coin]}],bearish:[],predictions:predictionRows(coin)}))};
  }});
  try{
    await f.service.check();f.newArticle();f.setNow(initial+3600000);block=true;const running=f.service.check();await barrier;f.service.stop();await running;
    const reopened=new CryptoService(f.cfg,f.sources,{clock:()=>initial+7200000,fetchText:f.fetcher});
    try{await reopened.check();assert.equal(reopened.status().alerts.length,1);assert.match(reopened.status().alerts[0].reason,/https:\/\/www.coindesk.com\/two/);}finally{reopened.stop();}
  }finally{f.clean();}
});

test('模型研判卡住期间独立快讯仍能先发战争风险、跟进停火变化，不等待技术面变坏',async()=>{
  let block=false,entered!:()=>void;const barrier=new Promise<void>(resolve=>{entered=resolve;});
  const f=fixture({model:async(_role,_input,signal)=>{if(block){entered();await new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('stopped')),{once:true}));}return goodModel();}});
  try{await f.service.check();block=true;f.setNow(initial+HOUR);f.newArticle('Iran launches missile attacks as conflict escalates');const running=f.service.check();await barrier;
    assert.equal(f.service.status().busy,true);assert.ok(f.service.status().alerts.some(a=>a.phase&&a.title.includes('下行风险初报')));assert.equal(f.service.status().report!.outlooks[0].bias,'bullish','技术趋势未转弱也能发风险提醒');
    f.setNow(initial+HOUR+20*60000);f.newArticle('Iran and Israel agree ceasefire peace deal');await f.service.checkIntelligence(true);assert.ok(f.service.status().alerts.some(a=>a.phase&&a.title.includes('缓和信号')));assert.equal(f.service.status().busy,true);f.service.stop();await running;
  }finally{f.clean();}
});

test('模型上下文同时保留国际事件和官方宏观资料，不能被大量币圈标题挤掉',()=>{
  const crypto=Array.from({length:40},(_,i)=>parseFeed(feed(initial,'Bitcoin upgrade event '+i,'https://www.coindesk.com/'+i),FEEDS[3],initial)[0]);
  const world=parseFeed(feed(initial,'Iran launches missile attacks','https://www.bbc.com/world/one'),FEEDS.find(s=>s.id==='bbc-world')!,initial)[0];
  const official=parseFeed(feed(initial,'Federal Open Market Committee minutes','https://www.federalreserve.gov/important'),FEEDS[0],initial)[0];
  const report=analyze({at:initial,candles:{},series:{},news:[...crypto,world,official],sources:[]});assert.ok(report.evidence.some(e=>e.id===world.id));assert.ok(report.evidence.some(e=>e.id===official.id));assert.ok(report.news.length<=24);
});

test('媒体消息较多时，模型上下文仍保留近期官方宏观证据',()=>{
  const media=Array.from({length:30},(_,i)=>parseFeed(feed(initial,'Bitcoin event '+i,'https://www.coindesk.com/'+i),FEEDS[3],initial)[0]);
  const official=parseFeed(feed(initial-3600000,'Federal Open Market Committee minutes','https://www.federalreserve.gov/important'),FEEDS[0],initial)[0];
  const report=analyze({at:initial,candles:{},series:{},news:[...media,official],sources:[]});
  assert.equal(report.news.length,24);assert.ok(report.evidence.some(row=>row.id===official.id));
});

test('超过一万条复盘后仍保留预测队列对应的首次评估',async()=>{
  const f=fixture();try{
    await f.service.check();const path=join(f.dir,'crypto','state.json'),state=JSON.parse(readFileSync(path,'utf8'));
    state.forecasts=Array.from({length:2000},(_,i)=>({id:'history-'+i,at:initial-40*DAY,outlooks:COINS.map(coin=>({coin,bias:'bullish',close:100})),horizons:[{days:7,flatBand:3},{days:30,flatBand:8}]}));
    state.reviews=state.forecasts.flatMap((row:Forecast)=>row.outlooks.flatMap(out=>row.horizons.map(h=>({reportId:row.id,coin:out.coin,days:h.days,targetAt:row.at+h.days*DAY,evaluatedAt:initial-DAY,priceAt:row.at+h.days*DAY,start:100,end:110,change:10,bias:'bullish',outcome:'up',matched:true}))));
    writeFileSync(path,JSON.stringify(state));const reopened=new CryptoService(f.cfg,f.sources,{clock:()=>initial,fetchText:f.fetcher});
    try{await reopened.check();assert.equal(reopened.status().reviewStats.evaluated,12000);assert.equal(reopened.status().reviewStats.pending,0);assert.equal(JSON.parse(readFileSync(path,'utf8')).reviews[0].end,110);}finally{reopened.stop();}
  }finally{f.clean();}
});
test('中断的运行与提醒可见；坏状态文件保留并报错',async()=>{
  const f=fixture();try{await f.service.check();const path=join(f.dir,'crypto','state.json'),state=JSON.parse(readFileSync(path,'utf8'));state.run.status='running';writeFileSync(path,JSON.stringify(state));
    const reopened=new CryptoService(f.cfg,f.sources);assert.equal(reopened.status().run!.status,'interrupted');reopened.stop();writeFileSync(path,'broken');assert.throws(()=>new CryptoService(f.cfg,f.sources));assert.equal(readFileSync(path,'utf8'),'broken');
  }finally{f.clean();}
});
test('HTTP 鉴权、异步检查、历史报告与设置边界',async()=>{
  const f=fixture();const hub=createHub({...f.cfg,port:0,host:'127.0.0.1',token:'crypto-test-token-0123456789'}, {startScheduler:false,crypto:{clock:()=>initial,fetchText:f.fetcher}});
  hub.server.listen(0,'127.0.0.1');await once(hub.server,'listening');const addr=hub.server.address() as {port:number};const url='http://127.0.0.1:'+addr.port;
  const headers={authorization:'Bearer crypto-test-token-0123456789','content-type':'application/json'};
  try{assert.equal((await fetch(url+'/api/crypto')).status,401);const trigger=await fetch(url+'/api/crypto/check',{method:'POST',headers,body:'{}'});assert.equal(trigger.status,202);await hub.cryptoAgent.check();
    const data=await(await fetch(url+'/api/crypto',{headers})).json();assert.equal(data.report.outlooks.length,3);assert.equal((await fetch(url+'/api/crypto/reports/'+data.report.id,{headers})).status,200);
    const bad=await fetch(url+'/api/crypto/settings',{method:'POST',headers,body:JSON.stringify({url:'http://localhost'})});assert.equal(bad.status,400);
  }finally{await new Promise<void>(resolve=>hub.server.close(()=>resolve()));f.clean();}
});
test('历史预警缺失 itemId 但收集箱已有同 clientId 记录时自动回绑而不崩溃',async()=>{
  const f=fixture();try{
    const alertId='a1b2c3d4e5f6a1b2c3d4e5f6';
    const ack=f.sources.receive({kind:'notification',source:'crypto-agent',app:'币圈 Agent',device:'desktop-crypto',clientId:alertId,title:'重要事件观察：测试',text:'原因\n报告：oldreportid00000000000001',createdAt:initial-1000});
    const path=join(f.dir,'crypto','state.json');
    mkdirSync(join(f.dir,'crypto'),{recursive:true});
    writeFileSync(path,JSON.stringify({version:1,settings:{enabled:true,intervalMs:1800000,useModel:false,notify:false,dailyLimit:3},run:null,latest:null,reports:[],news:[],processedNews:[],alerts:[{id:alertId,reportId:'newreportid00000000000002',at:initial-1000,expiresAt:initial+DAY,title:'重要事件观察：测试',reason:'原因',evidenceIds:[],itemId:null,readAt:null,delivery:'pending',attempts:0,lastAttemptAt:null,sentAt:null,error:''}],forecasts:[],reviews:[],lastNotifyAt:0,noticeDay:'',noticeCount:0}));
    const reopened=new CryptoService(f.cfg,f.sources,{clock:()=>initial,fetchText:f.fetcher});
    try{
      await reopened.flushAlerts();
      assert.equal(reopened.status().alerts[0].itemId,ack.ack.id);
    }finally{reopened.stop();}
  }finally{f.clean();}
});
