import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { defaults } from '../src/config.ts';
import { ChineseArchive } from '../src/crypto/localize.ts';
import type { LocalizeCall } from '../src/crypto/localize.ts';
import type { News } from '../src/crypto/types.ts';
const now=Date.parse('2026-11-22T08:00:00Z');
function news(index=0):News{return{id:createHash('sha256').update('news-'+index).digest('hex').slice(0,24),title:'BTC reaches 60,000',excerpt:'The project holds $54 million, up 9%.',url:'https://example.com/news/'+index,sourceIds:['media'],publishers:['公开新闻源'],type:'media',publishedAt:now-1000,observedAt:now,topics:['币种与技术'],coins:['BTC']};}
function fixture(translate?:LocalizeCall){const root=mkdtempSync(join(tmpdir(),'jws-chinese-'));return{root,service:new ChineseArchive(root,defaults(),{clock:()=>now,translate}),cleanup:()=>rmSync(root,{recursive:true,force:true})};}
const successful=(rows:{id:string;title:string;excerpt:string}[])=>({translations:rows.map(row=>({id:row.id,title:row.title.includes('61,000')?'BTC 价格升至6.1万美元':'BTC 价格升至6万美元',excerpt:'项目持有5400万美元，增长9%。'}))});

test('自动生成中文 JSON 与 Markdown，保留原文，重启复用缓存并识别源内容更新',async()=>{
  let calls=0;const translate:LocalizeCall=async rows=>{calls++;return successful(rows);};const f=fixture(translate),source=news();
  try{
    const [row]=await f.service.process([source],new AbortController().signal);assert.equal(row.chinese!.status,'translated');assert.equal(row.chinese!.title,'BTC 价格升至6万美元');assert.equal(row.title,source.title);
    const document=JSON.parse(readFileSync(join(f.root,'news',row.id+'.json'),'utf8'));assert.equal(document.title,row.chinese!.title);assert.equal(document.language,'zh-CN');assert.equal(document.source.url,source.url);
    assert.match(readFileSync(join(f.root,'news',row.id+'.md'),'utf8'),/项目持有5400万美元/);assert.equal(JSON.parse(readFileSync(join(f.root,'news-original',row.id+'.json'),'utf8')).title,source.title);
    const reopened=new ChineseArchive(f.root,defaults(),{translate,clock:()=>now+1000});await reopened.process([source],new AbortController().signal);assert.equal(calls,1);
    const [updated]=await reopened.process([{...source,title:'BTC reaches 61,000'}],new AbortController().signal);assert.equal(calls,2);assert.equal(updated.chinese!.title,'BTC 价格升至6.1万美元');assert.equal(readdirSync(join(f.root,'news-original')).length,3,'两份源内容版本和一个当前版本引用');
  }finally{f.cleanup();}
});

test('没有模型时保留英文原文且标为待处理，中文原文直接归档',async()=>{
  const f=fixture();try{
    const original={...news(1),title:'比特币 BTC 价格保持稳定',excerpt:'价格为6万美元，市场仍需观察。'};
    const rows=await f.service.process([news(),original],new AbortController().signal);assert.equal(rows[0].chinese!.status,'pending');assert.equal(rows[1].chinese!.status,'original-zh');
    const pending=JSON.parse(readFileSync(join(f.root,'news',rows[0].id+'.json'),'utf8'));assert.equal(pending.language,null);assert.equal(pending.title,'资讯待中文化');assert.ok(!pending.excerpt.includes('The project'));
  }finally{f.cleanup();}
});

test('错误数字、英文未翻译、重复或缺失 ID 不会被标为中文成功，其他条目照常保存',async()=>{
  const rows=[news(),news(1),news(2),news(3),news(4)];
  const f=fixture(async batch=>({translations:batch.flatMap(row=>row.id===rows[0].id?[successful([row]).translations[0]]:row.id===rows[1].id?[{id:row.id,title:'BTC 价格升至7万美元',excerpt:'项目持有5400万美元，增长9%。'}]:row.id===rows[2].id?[{id:row.id,title:row.title,excerpt:row.excerpt}]:row.id===rows[3].id?[successful([row]).translations[0],successful([row]).translations[0]]:[{id:'not-an-input-id',title:'错误内容',excerpt:'无对应来源'}])}));
  try{
    const result=await f.service.process(rows,new AbortController().signal);assert.equal(result[0].chinese!.status,'translated');assert.ok(result.slice(1).every(row=>row.chinese!.status==='failed'));
    const recovered=new ChineseArchive(f.root,defaults(),{translate:async batch=>successful(batch),clock:()=>now+2000});const next=await recovered.process(rows,new AbortController().signal);assert.ok(next.every(row=>row.chinese!.status==='translated'));
  }finally{f.cleanup();}
});

test('中文数字与范围、EIP 编号保持数值含义，不误把连字符当成负数',async()=>{
  const source={...news(),title:'EIP-8037/EIP-8038 update for Q3',excerpt:'The October 27-28 meeting concerns 10-year rates.'};
  const f=fixture(async rows=>({translations:[{id:rows[0].id,title:'EIP-8037与EIP-8038第三季度更新',excerpt:'10月27日至28日会议关注十年期利率。'}]}));
  try{const [result]=await f.service.process([source],new AbortController().signal);assert.equal(result.chinese!.status,'translated');}finally{f.cleanup();}
});

test('保留已缓存成功项，允许带中文的技术专名标题，并为明确中文币名补注原有代码',async()=>{
  let calls=0;const first=news(),btc={...news(1),title:'Bitcoin tanks below $57,000 for the first time in two years',excerpt:"BTC's sell-off deepened with prices under $57,000."};
  const technical={...news(2),title:'EIP-8037/EIP-8038 Glamsterdam',excerpt:'Ethereum upgrade changes protocol behavior.'},english={...news(3),title:'EIP-8037/EIP-8038 Glamsterdam',excerpt:'Ethereum upgrade changes protocol behavior.'};
  const f=fixture(async rows=>{calls++;return{translations:rows.map(row=>row.id===first.id?successful([row]).translations[0]:row.id===btc.id?{id:row.id,title:'比特币两年来首次跌破5.7万美元',excerpt:'比特币跌势加深，价格低于5.7万美元。'}:row.id===technical.id?{id:row.id,title:'EIP-8037/EIP-8038 Glamsterdam升级',excerpt:'以太坊升级改变协议行为。'}:{id:row.id,title:row.title,excerpt:'以太坊升级改变协议行为。'})};});
  try{
    await f.service.process([first],new AbortController().signal);const initialCache=readFileSync(join(f.root,'news',first.id+'.json'),'utf8');
    const rows=await f.service.process([first,btc,technical,english],new AbortController().signal);assert.equal(calls,3,'新资料一次正常调用、纯英文失败项只修正一次');assert.equal(readFileSync(join(f.root,'news',first.id+'.json'),'utf8'),initialCache);
    assert.equal(rows[1].chinese!.status,'translated');assert.match(rows[1].chinese!.title,/比特币（BTC）/);assert.equal(rows[2].chinese!.status,'translated');assert.equal(rows[3].chinese!.status,'failed','纯英文标题仍不能冒充已中文化');
  }finally{f.cleanup();}
});

test('专名英文标题按明确失败原因修正一次，26条有效缓存不重翻',async()=>{
  const cached=Array.from({length:26},(_,i)=>news(i)),technical={...news(100),title:'EIP-8037/EIP-8038 Glamsterdam',excerpt:'Ethereum upgrade changes protocol behavior.'};let calls=0,repairReason='';
  const f=fixture(async batch=>{calls++;return{translations:batch.map(row=>{
    if(row.id!==technical.id)return successful([row]).translations[0];
    if(row.repair){repairReason=row.repair;return{id:row.id,title:'Glamsterdam升级：EIP-8037/EIP-8038相关说明',excerpt:'以太坊升级改变协议行为。'};}
    return{id:row.id,title:row.title,excerpt:'以太坊升级改变协议行为。'};
  })};});
  try{
    await f.service.process(cached,new AbortController().signal);const priorCalls=calls,prior=readFileSync(join(f.root,'news',cached[0].id+'.json'),'utf8');
    const rows=await f.service.process([...cached,technical],new AbortController().signal);assert.equal(calls-priorCalls,2);assert.match(repairReason,/标题未完成中文转换/);assert.ok(rows.every(row=>row.chinese!.status==='translated'));assert.equal(readFileSync(join(f.root,'news',cached[0].id+'.json'),'utf8'),prior);
    await f.service.process([...cached,technical],new AbortController().signal);assert.equal(calls-priorCalls,2,'修正成功的结果也从缓存复用');
  }finally{f.cleanup();}
});

test('持续失败只追加一个修正批次且最多6条，服务限流不立即重试',async()=>{
  let calls=0,repairCalls=0,repairSize=0;const f=fixture(async rows=>{calls++;if(rows.some(row=>row.repair)){repairCalls++;repairSize=rows.length;}return{translations:rows.map(row=>({id:row.id,title:row.title,excerpt:'项目持有5400万美元，增长9%。'}))};});
  try{const rows=await f.service.process(Array.from({length:13},(_,i)=>news(i)),new AbortController().signal);assert.equal(calls,4);assert.equal(repairCalls,1);assert.equal(repairSize,6);assert.ok(rows.every(row=>row.chinese!.status==='failed'));assert.ok(rows.every(row=>row.chinese!.error?.includes('标题未完成中文转换')));}finally{f.cleanup();}
  let attempts=0;const rateLimited=fixture(async()=>{attempts++;throw Object.assign(new Error('rate-limit'),{status:429});});
  try{const [row]=await rateLimited.service.process([news()],new AbortController().signal);assert.equal(attempts,1);assert.equal(row.chinese!.status,'failed');assert.match(row.chinese!.error!,/HTTP 429/);}finally{rateLimited.cleanup();}
});

test('停止后忽略迟到的模型结果，不再写文件',async()=>{
  let release!:(value:unknown)=>void,entered!:()=>void;const barrier=new Promise<void>(resolve=>{entered=resolve;});
  const f=fixture(async()=>{entered();return new Promise(resolve=>{release=resolve;});}),source=news(),controller=new AbortController();
  try{
    const processing=f.service.process([source],controller.signal);await barrier;const path=join(f.root,'news',source.id+'.json'),before=readFileSync(path,'utf8');controller.abort();release(successful([source]));await assert.rejects(processing);
    assert.equal(readFileSync(path,'utf8'),before);assert.equal(JSON.parse(before).chinese.status,'pending');
  }finally{f.cleanup();}
});

test('一轮最多转换48条、并发最多2批，未完成项下轮自动补齐',async()=>{
  let active=0,peak=0,calls=0;const f=fixture(async rows=>{calls++;active++;peak=Math.max(peak,active);await new Promise(resolve=>setImmediate(resolve));active--;return successful(rows);});
  try{
    const input=Array.from({length:49},(_,i)=>news(i)),first=await f.service.process(input,new AbortController().signal);assert.equal(calls,8);assert.equal(peak,2);assert.equal(first.filter(row=>row.chinese!.status==='translated').length,48);assert.equal(first[48].chinese!.status,'pending');
    const second=await f.service.process(input,new AbortController().signal);assert.equal(calls,9);assert.ok(second.every(row=>row.chinese!.status==='translated'));
  }finally{f.cleanup();}
});
