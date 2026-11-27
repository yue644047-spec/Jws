import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { defaults } from '../src/config.ts';
import { createHub } from '../src/server.ts';
import { createDashboard } from '../src/dashboard.ts';
import { MobileService, mobileEndpoint } from '../src/mobile/service.ts';
import type { MobileNotice } from '../src/mobile/service.ts';
import { mac, noticeAad, open, pairId, pairKey, seal, subkey } from '../src/mobile/crypto.ts';

const initial = Date.parse('2026-11-24T12:00:00+08:00');
type Session = {deviceId:string;token:string;key:string;serverAt:number};
function fixture() {
  const dir=mkdtempSync(join(tmpdir(),'jws-phone-'));let now=initial;
  const cfg={...defaults(),dataDir:dir,host:'127.0.0.1',port:0,token:'test-global-token',demo:true,enableAi:false,copyVerificationCodes:false,desktopReminders:false,external:{...defaults().external,enabled:false}};
  let service=new MobileService(cfg,()=>now);
  return {cfg,dir,clock:()=>now,set:(at:number)=>{now=at;},get service(){return service;},restart:()=>{service.stop();service=new MobileService(cfg,()=>now);},clean:()=>{service.stop();rmSync(dir,{recursive:true,force:true});}};
}
function register(service:MobileService,clientId='android-install-1') {
  const pair=service.issuePair({endpoint:'https://phone.example.test'});
  const request={pairId:pairId(pair.pairingCode),envelope:seal(pairKey(pair.pairingCode),{clientId,label:'测试手机',platform:'android'},'jws-pair-request-v1\n'+pair.pairId)};
  const reply=service.pair(request,'test-local');
  const session=open(pairKey(pair.pairingCode),reply,'jws-pair-reply-v1\n'+pair.pairId) as Session;
  return {pair,request,reply,session};
}
function pollArgs(session:Session,at:number,waitMs=0) {
  const nonce=randomBytes(18).toString('base64url'),deviceId=session.deviceId;
  return {deviceId,at,nonce,waitMs,proof:mac(Buffer.from(session.key,'base64'),['jws-poll-v1',deviceId,at,nonce].join('\n'))};
}
function unpack(session:Session,args:ReturnType<typeof pollArgs>,reply:{payload:string;proof:string}) {
  assert.equal(reply.proof,mac(Buffer.from(session.key,'base64'),'jws-receive-v1\n'+args.nonce+'\n'+reply.payload));
  return JSON.parse(Buffer.from(reply.payload,'base64').toString('utf8'));
}
async function poll(service:MobileService,session:Session,at:number) {const args=pollArgs(session,at);return unpack(session,args,await service.poll(session.token,args));}
function notice(at:number,key='event-1',category:MobileNotice['category']='crypto'):MobileNotice {
  return {key,category,title:'测试风险变化',body:'中文提醒：核对消息来源与影响。',createdAt:at,expiresAt:at+86400000};
}
function ack(service:MobileService,s:Session,id:string,status:string,at:number) {
  const proof=mac(Buffer.from(s.key,'base64'),['jws-ack-v1',s.deviceId,id,status,at].join('\n'));
  const reply=service.ack(s.token,{id,status,clientAt:at,proof});
  assert.equal(reply.proof,mac(Buffer.from(s.key,'base64'),['jws-ack-reply-v1',id,status,at,reply.payload].join('\n')));
  return JSON.parse(Buffer.from(reply.payload,'base64').toString('utf8'));
}

test('一次配对加密传输、丢失响应可恢复，另一个请求不能重用配对码',()=>{
  const f=fixture();try{
    const r=register(f.service);
    assert.equal(r.pair.pairingCode.length,22);
    assert.ok(!JSON.stringify(r.request).includes(r.pair.pairingCode));
    assert.ok(!JSON.stringify(r.reply).includes(r.session.token));
    assert.deepEqual(f.service.pair(r.request,'test-local'),r.reply);
    assert.throws(()=>f.service.pair({...r.request,envelope:seal(pairKey(r.pair.pairingCode),{clientId:'another-install',label:'另一台',platform:'android'},'jws-pair-request-v1\n'+r.pair.pairId)},'test-local'),/已使用/);
    const status=JSON.stringify(f.service.status());
    for(const secret of [r.pair.pairingCode,r.session.token,r.session.key])assert.ok(!status.includes(secret),'管理状态不能泄露连接凭据');
    f.restart();assert.equal(f.service.authenticate(r.session.token).id,r.session.deviceId);
    const expired=f.service.issuePair({});f.set(f.clock()+31*60000);
    assert.throws(()=>f.service.pair({pairId:expired.pairId,envelope:r.request.envelope},'test-local'),/失效/);
  }finally{f.clean();}
});

test('手机仅接收密文；签名、nonce、设备归属和加密上下文均校验',async()=>{
  const f=fixture();try{
    const a=register(f.service).session,b=register(f.service,'android-install-2').session;
    const queued=f.service.enqueue(notice(f.clock()));assert.equal(queued.targets,2);
    const args=pollArgs(a,f.clock());
    await assert.rejects(f.service.poll(a.token,{...args,proof:'forged'}),/签名/);
    const wire=await f.service.poll(a.token,args),data=unpack(a,args,wire);
    assert.ok(!JSON.stringify(wire).includes('中文提醒'));
    assert.equal(data.messages.length,1);
    const packet=data.messages[0],key=subkey(Buffer.from(a.key,'base64'),'jws-content-key-v1');
    const text=open(key,packet.envelope,noticeAad(a.deviceId,packet.id,packet.createdAt,packet.expiresAt));
    assert.equal(text.body,notice(f.clock()).body);
    assert.throws(()=>open(key,packet.envelope,noticeAad(b.deviceId,packet.id,packet.createdAt,packet.expiresAt)));
    await assert.rejects(f.service.poll(a.token,args),/已使用/);
    await assert.rejects(f.service.poll(b.token,pollArgs(a,f.clock())),/签名/);
    assert.throws(()=>f.service.ack(b.token,{id:packet.id,status:'displayed',clientAt:f.clock(),proof:mac(Buffer.from(a.key,'base64'),['jws-ack-v1',a.deviceId,packet.id,'displayed',f.clock()].join('\n'))}),/签名/);
  }finally{f.clean();}
});

test('掉线和电脑重启保留原提醒；发布与打开回执独立且幂等',async()=>{
  const f=fixture();try{
    const s=register(f.service).session,queued=f.service.enqueue(notice(f.clock()));
    assert.equal(f.service.enqueue(notice(f.clock())).id,queued.id);
    const first=await poll(f.service,s,f.clock());
    assert.equal(f.service.status().notices[0].targets[0].displayedAt,null);
    f.restart();const retry=await poll(f.service,s,f.clock());
    assert.deepEqual(retry.messages[0].envelope,first.messages[0].envelope);
    ack(f.service,s,queued.id!,'displayed',f.clock());
    const posted=f.service.status().notices[0].targets[0];assert.equal(posted.displayedAt,f.clock());assert.equal(posted.openedAt,null);
    assert.equal((await poll(f.service,s,f.clock())).messages.length,0);
    f.set(f.clock()+1000);ack(f.service,s,queued.id!,'opened',f.clock());
    const opened=f.clock();f.set(f.clock()+1000);ack(f.service,s,queued.id!,'opened',f.clock());
    ack(f.service,s,queued.id!,'blocked',f.clock());
    f.restart();assert.equal(f.service.status().notices.length,1);
    assert.equal(f.service.status().notices[0].targets[0].openedAt,opened);
    assert.equal(f.service.status().devices[0].lastOpenedAt,opened);
    assert.equal(f.service.status().devices[0].error,'');
  }finally{f.clean();}
});

test('通知被关闭时保留错误和待送状态，恢复后可再次下发',async()=>{
  const f=fixture();try{
    const s=register(f.service).session,id=f.service.enqueue(notice(f.clock())).id!;
    await poll(f.service,s,f.clock());ack(f.service,s,id,'blocked',f.clock());
    assert.equal((await poll(f.service,s,f.clock())).messages.length,0);
    assert.match(f.service.status().devices[0].error,/通知/);
    f.set(f.clock()+61000);assert.equal((await poll(f.service,s,f.clock())).messages.length,1);
    ack(f.service,s,id,'displayed',f.clock());assert.equal(f.service.status().devices[0].error,'');
  }finally{f.clean();}
});

test('静默、过期与动态额度控制自动提醒，显式测试可在静默时验收',async()=>{
  const f=fixture();try{
    const s=register(f.service).session;let limit=1;f.service.setCryptoPolicy(()=>({notify:true,dailyLimit:limit}));
    f.service.enqueue(notice(f.clock(),'one'));f.service.enqueue(notice(f.clock(),'two'));
    let data=await poll(f.service,s,f.clock());assert.equal(data.messages.length,1);ack(f.service,s,data.messages[0].id,'displayed',f.clock());
    assert.equal((await poll(f.service,s,f.clock())).messages.length,0);
    limit=2;assert.equal(f.service.status().cryptoDailyLimit,2);data=await poll(f.service,s,f.clock());assert.equal(data.messages.length,1);ack(f.service,s,data.messages[0].id,'displayed',f.clock());
    f.set(Date.parse('2026-11-24T23:30:00+08:00'));f.service.enqueue(notice(f.clock(),'night','task'));
    assert.equal((await poll(f.service,s,f.clock())).messages.length,0);
    f.service.test(s.deviceId);data=await poll(f.service,s,f.clock());assert.equal(data.messages.length,1);
    const text=open(subkey(Buffer.from(s.key,'base64'),'jws-content-key-v1'),data.messages[0].envelope,noticeAad(s.deviceId,data.messages[0].id,data.messages[0].createdAt,data.messages[0].expiresAt));assert.equal(text.category,'test');
    ack(f.service,s,data.messages[0].id,'displayed',f.clock());
    f.set(Date.parse('2026-11-25T08:00:00+08:00'));assert.equal((await poll(f.service,s,f.clock())).messages.length,1);
    f.set(f.clock()+2*86400000);assert.equal((await poll(f.service,s,f.clock())).messages.length,0);
  }finally{f.clean();}
});

test('长轮询被新提醒唤醒；暂停、撤销和重新配对生效，不补发配对前积压',async()=>{
  const f=fixture();try{
    const s=register(f.service).session;
    assert.equal(f.service.enqueue(notice(f.clock()-1,'before-pair')).queued,false);
    const args=pollArgs(s,f.clock(),10000),pending=f.service.poll(s.token,args);
    f.service.enqueue(notice(f.clock()));assert.equal(unpack(s,args,await pending).messages.length,1);
    f.service.settings({enabled:false});assert.equal((await poll(f.service,s,f.clock())).enabled,false);
    assert.throws(()=>f.service.test(s.deviceId),/总开关/);
    assert.throws(()=>f.service.settings({enabled:true,endpoint:'http://public.example.test'}),/HTTPS/);
    assert.equal(f.service.status().settings.enabled,false,'设置验证失败不能部分保存');
    const updated=register(f.service).session;
    assert.throws(()=>f.service.authenticate(s.token),/失效/);
    f.service.revoke(updated.deviceId);assert.throws(()=>f.service.authenticate(updated.token),/失效/);
  }finally{f.clean();}
});

test('公网入口只接受 HTTPS，伪装内网地址不能降级到 HTTP',()=>{
  for(const input of ['http://8.8.8.8','http://10.example.com','http://192.168.evil.com','https://user:pass@example.com','https://example.com?token=x'])assert.throws(()=>mobileEndpoint(input));
  assert.equal(mobileEndpoint('https://phone.example.com/'),'https://phone.example.com');
  for(const input of ['http://192.168.1.5:7788','http://10.0.0.2:7788','http://127.0.0.1:7788'])assert.equal(mobileEndpoint(input),input);
});

test('设备凭据无权访问归档或管理；本机网关可配对并核对回执',async()=>{
  const f=fixture(),hub=createHub(f.cfg,{clock:f.clock,startScheduler:false});let dashboard:ReturnType<typeof createDashboard>|undefined;
  hub.server.listen(0,'127.0.0.1');await once(hub.server,'listening');const addr=hub.server.address();assert.ok(addr&&typeof addr!=='string');const root='http://127.0.0.1:'+addr.port;
  try{
    const r=register(hub.mobile),s=r.session;
    const apk=resolve(import.meta.dirname,'../../artifacts/android/Jws-android-debug.apk');
    const download=await fetch(root+'/api/mobile/android.apk');
    if(existsSync(apk)){assert.equal(download.status,200);assert.equal(download.headers.get('content-type'),'application/vnd.android.package-archive');assert.deepEqual(Buffer.from(await download.arrayBuffer()),readFileSync(apk));}
    else assert.equal(download.status,404);
    assert.equal((await fetch(root+'/api/mobile/android.apk/anything')).status,401,'下载路由不能用于读取其他路径');
    assert.equal((await fetch(root+'/api/items',{headers:{authorization:'Bearer '+s.token}})).status,401);
    assert.equal((await fetch(root+'/api/mobile/admin',{headers:{authorization:'Bearer '+f.cfg.token}})).status,403);
    const malformed=await fetch(root+'/api/mobile/admin',{headers:{authorization:'Bearer '+f.cfg.token,'x-jws-desktop-admin':'é'.repeat(hub.mobileAdminToken.length)}});assert.equal(malformed.status,403);
    dashboard=createDashboard(f.cfg,addr.port,hub.mobileAdminToken);dashboard.listen(0,'127.0.0.1');await once(dashboard,'listening');const ui=dashboard.address();assert.ok(ui&&typeof ui!=='string');const uiRoot='http://127.0.0.1:'+ui.port;
    const testResponse=await fetch(uiRoot+'/api/mobile/admin/devices/'+s.deviceId+'/test',{method:'POST',headers:{origin:uiRoot,'content-type':'application/json'},body:'{}'});assert.equal(testResponse.status,200);
    const args=pollArgs(s,f.clock());const pollResponse=await fetch(root+'/api/mobile/deliveries?'+new URLSearchParams({deviceId:s.deviceId,at:String(args.at),nonce:args.nonce,waitMs:'0'}),{headers:{authorization:'Bearer '+s.token,'x-jws-proof':args.proof}});assert.equal(pollResponse.status,200);const received=unpack(s,args,await pollResponse.json());assert.equal(received.messages.length,1);
    const id=received.messages[0].id,status='displayed',clientAt=f.clock(),proof=mac(Buffer.from(s.key,'base64'),['jws-ack-v1',s.deviceId,id,status,clientAt].join('\n'));
    const reply=await fetch(root+'/api/mobile/ack',{method:'POST',headers:{authorization:'Bearer '+s.token,'content-type':'application/json'},body:JSON.stringify({id,status,clientAt,proof})});assert.equal(reply.status,200);
    const view=await (await fetch(uiRoot+'/api/mobile/admin')).json();assert.equal(view.notices[0].targets[0].displayedAt,f.clock());
    const denied=await fetch(uiRoot+'/api/mobile/admin/pair',{method:'POST',headers:{origin:'https://untrusted.example','content-type':'application/json'},body:'{}'});assert.equal(denied.status,403);
    assert.equal((await fetch(uiRoot+'/mobile.js')).status,200);
  }finally{hub.mobile.stop();if(dashboard)await new Promise<void>(resolve=>dashboard!.close(()=>resolve()));await new Promise<void>(resolve=>hub.server.close(()=>resolve()));f.clean();}
});

test('事项在关闭电脑通知时仍能提交手机，发布后才记录手机送达',async()=>{
  const f=fixture(),hub=createHub(f.cfg,{clock:f.clock,startScheduler:false});
  try{
    const s=register(hub.mobile).session;
    const received=hub.store.receive({kind:'text',source:'workbench',text:'提醒我今天12点发测试资料',device:'test',clientId:'due-1',createdAt:f.clock()});hub.assistant.ingest(hub.store.get(received.ack.id)!);
    await hub.reminders.tick(f.clock());
    assert.equal(hub.mobile.status().notices.length,1);
    assert.equal(hub.mobile.status().notices[0].category,'task');
    assert.equal(hub.mobile.status().notices[0].targets[0].displayedAt,null);
    assert.equal((await poll(hub.mobile,s,f.clock())).messages.length,1);
  }finally{hub.reminders.stop();hub.cryptoAgent.stop();hub.mobile.stop();f.clean();}
});

test('币圈同时提醒电脑和手机时共用每日额度，暂停预警会停止下发',async()=>{
  const f=fixture();let desktop=0;
  const hub=createHub({...f.cfg,desktopReminders:true},{clock:f.clock,startScheduler:false,notify:async()=>{desktop++;}});
  try{
    const s=register(hub.mobile).session;
    for(let i=0;i<5;i++){
      f.set(initial+i*11*60000);
      const received=hub.store.receive({kind:'text',source:'okx',title:'测试行情 '+i,text:'测试条件变化 '+i,device:'test-market',clientId:'market-'+i,createdAt:f.clock()});
      await hub.cryptoAgent.marketAlert(received.ack.id);
    }
    assert.equal(desktop,3);assert.equal(hub.mobile.status().notices.length,3);
    assert.equal(hub.cryptoAgent.status().alerts.filter(a=>a.delivery==='sent').length,3);
    assert.equal((await poll(hub.mobile,s,f.clock())).messages.length,3);
    hub.cryptoAgent.settings({notify:false});
    assert.equal((await poll(hub.mobile,s,f.clock())).messages.length,0);
    await hub.cryptoAgent.flushAlerts();assert.equal(desktop,3);
  }finally{hub.cryptoAgent.stop();hub.mobile.stop();f.clean();}
});
