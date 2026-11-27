import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { networkInterfaces } from 'node:os';
import type { Config } from '../config.ts';
import { atomicWrite } from '../atomic.ts';
import { dayKey, isQuiet } from '../assistant/time.ts';
import { equal, mac, noticeAad, open, pairId, pairKey, seal, sha, subkey } from './crypto.ts';
import type { CipherEnvelope } from './crypto.ts';
export type MobileNotice={key:string;category:'crypto'|'task'|'test';title:string;body:string;createdAt:number;expiresAt:number;ref?:string;priority?:'normal'|'high'};
type Device={id:string;clientId:string;label:string;platform:'android'|'harmony';tokenHash:string;key:string;createdAt:number;lastSeenAt:number|null;lastDisplayedAt:number|null;lastOpenedAt:number|null;revokedAt:number|null;error:string};
type Pair={id:string;code?:string;expiresAt:number;consumedAt:number|null;requestHash?:string;reply?:CipherEnvelope};
type Target={deviceId:string;envelope:CipherEnvelope;displayedAt:number|null;openedAt:number|null;blockedAt:number|null;attempts:number;lastOfferedAt:number|null};
type Notice=MobileNotice&{id:string;releasedAt:number|null;targets:Target[]};
type State={version:1;settings:{enabled:boolean;endpoint:string};pairs:Pair[];devices:Device[];notices:Notice[];quotas:{day:string;crypto:number;task:number}};
export class MobileError extends Error{status:number;constructor(status:number,message:string){super(message);this.status=status;}}
export function mobileEndpoint(value:unknown):string{
  if(typeof value!=='string'||value.length>300)throw new MobileError(400,'请填写有效接收根地址');
  try{
    const u=new URL(value.trim());
    if(u.username||u.password||u.search||u.hash||!['http:','https:'].includes(u.protocol))throw 0;
    const h=u.hostname.toLowerCase(),ip=h.split('.').map(Number),ipv4=/^\d+\.\d+\.\d+\.\d+$/.test(h)&&ip.every(n=>n>=0&&n<=255);
    const local=h==='localhost'||h==='[::1]'||ipv4&&(ip[0]===127||ip[0]===10||ip[0]===192&&ip[1]===168||ip[0]===172&&ip[1]>=16&&ip[1]<=31)||h.endsWith('.local')||(!h.includes('.')&&!h.includes(':'));
    if(u.protocol==='http:'&&!local)throw 0;
    return u.href.replace(/\/+$/,'');
  }catch{throw new MobileError(400,'公网地址必须使用HTTPS，地址内不要附加密码、密钥或查询参数');}
}
export class MobileService{
  private file:string;private state:State;private cfg:Config;private clock:()=>number;private waiters=new Map<string,()=>void>();private nonces=new Map<string,number>();private attempts=new Map<string,{at:number;count:number}>();
  private cryptoPolicy?:()=>{notify:boolean;dailyLimit:number};
  constructor(cfg:Config,clock=Date.now){this.cfg=cfg;this.clock=clock;const dir=join(cfg.dataDir,'mobile');mkdirSync(dir,{recursive:true});this.file=join(dir,'state.json');this.state=existsSync(this.file)?JSON.parse(readFileSync(this.file,'utf8')):{version:1,settings:{enabled:true,endpoint:''},pairs:[],devices:[],notices:[],quotas:{day:'',crypto:0,task:0}};if(this.state.version!==1||!Array.isArray(this.state.devices)||!Array.isArray(this.state.notices)||!Array.isArray(this.state.pairs))throw new Error('手机提醒状态无效，原文件保留');}
  private save(){atomicWrite(this.file,JSON.stringify(this.state,null,2)+'\n');}
  private prune(){const now=this.clock();this.state.pairs=this.state.pairs.filter(p=>p.expiresAt>now).slice(-10);this.state.notices=this.state.notices.filter(n=>n.expiresAt>now-7*86400000).slice(-1000);for(const [key,at]of this.nonces)if(now-at>600000)this.nonces.delete(key);if(this.attempts.size>500)this.attempts.clear();}
  status(){const now=this.clock(),active=this.state.devices.filter(d=>d.revokedAt===null);return{settings:{...this.state.settings},quietHours:this.cfg.quietHours,timeZone:this.cfg.timeZone,cryptoDailyLimit:this.cryptoPolicy?.().dailyLimit??3,taskDailyLimit:this.cfg.dailyReminderLimit,transport:'encrypted-long-poll',vendorPush:false,available:this.state.settings.enabled&&active.length>0,pairings:this.state.pairs.map(({id,expiresAt,consumedAt})=>({id,expiresAt,consumedAt})),devices:this.state.devices.map(({id,label,platform,createdAt,lastSeenAt,lastDisplayedAt,lastOpenedAt,revokedAt,error})=>({id,label,platform,createdAt,lastSeenAt,lastDisplayedAt,lastOpenedAt,revokedAt,error,connected:revokedAt===null&&lastSeenAt!==null&&now-lastSeenAt<90000})),notices:this.state.notices.slice(-50).reverse().map(n=>({id:n.id,category:n.category,title:n.title,createdAt:n.createdAt,expiresAt:n.expiresAt,releasedAt:n.releasedAt,targets:n.targets.map(t=>({...t,envelope:undefined}))})),suggestedEndpoints:Object.values(networkInterfaces()).flatMap(items=>(items??[]).filter(i=>!i.internal&&i.family==='IPv4').map(i=>'http://'+i.address+':'+this.cfg.port))};}
  available(){return this.state.settings.enabled&&this.state.devices.some(d=>d.revokedAt===null);}
  eligible(at:number){return this.state.settings.enabled&&this.state.devices.some(d=>d.revokedAt===null&&d.createdAt<=at);}
  setCryptoPolicy(policy:()=>{notify:boolean;dailyLimit:number}){this.cryptoPolicy=policy;}
  settings(raw:unknown){const r=raw as Record<string,unknown>;if(!r||typeof r!=='object'||Array.isArray(r)||Object.keys(r).some(k=>!['enabled','endpoint'].includes(k)))throw new MobileError(400,'手机提醒设置无效');const next={...this.state.settings};if(r.enabled!==undefined){if(typeof r.enabled!=='boolean')throw new MobileError(400,'开关无效');next.enabled=r.enabled;}if(r.endpoint!==undefined)next.endpoint=mobileEndpoint(r.endpoint);this.state.settings=next;this.save();this.wake();return this.status();}
  issuePair(raw:unknown){this.prune();const r=raw as {endpoint?:unknown};const endpoint=mobileEndpoint(r?.endpoint??this.state.settings.endpoint);this.state.settings.endpoint=endpoint;this.state.pairs=this.state.pairs.filter(p=>p.consumedAt!==null);const code=randomBytes(16).toString('base64url'),id=pairId(code),expiresAt=this.clock()+30*60000;this.state.pairs.push({id,code,expiresAt,consumedAt:null});this.save();return{protocol:'jws-mobile-pair-v1',endpoint,pairId:id,pairingCode:code,expiresAt};}
  pair(raw:unknown,address:string){this.prune();const now=this.clock(),limit=this.attempts.get(address);if(limit&&now-limit.at<60000&&limit.count>=10)throw new MobileError(429,'配对尝试过多，请稍后再试');this.attempts.set(address,{at:limit&&now-limit.at<60000?limit.at:now,count:limit&&now-limit.at<60000?limit.count+1:1});const r=raw as {pairId?:unknown;envelope?:unknown};if(!r||typeof r.pairId!=='string'||!/^[a-f0-9]{32}$/.test(r.pairId))throw new MobileError(400,'配对请求无效');const p=this.state.pairs.find(p=>p.id===r.pairId&&p.expiresAt>now);if(!p)throw new MobileError(401,'配对码已失效，请在电脑重新生成');const requestHash=sha(JSON.stringify(raw));if(p.consumedAt!==null){if(p.requestHash===requestHash&&p.reply)return p.reply;throw new MobileError(409,'配对码已使用');}
    let input:any;try{input=open(pairKey(p.code!),r.envelope,'jws-pair-request-v1\n'+p.id);}catch{throw new MobileError(401,'配对校验失败，请核对配对文件或配对码');}
    if(!input||typeof input.clientId!=='string'||!/^[A-Za-z0-9_-]{8,80}$/.test(input.clientId)||typeof input.label!=='string'||!input.label.trim()||input.label.length>80||!['android','harmony'].includes(input.platform))throw new MobileError(400,'设备信息无效');
    if(this.state.devices.filter(d=>d.revokedAt===null&&d.clientId!==input.clientId).length>=8)throw new MobileError(409,'设备已达8台，请先撤销旧设备');
    const token=randomBytes(32).toString('base64url'),key=randomBytes(32),device:Device={id:randomBytes(16).toString('hex'),clientId:input.clientId,label:input.label.trim(),platform:input.platform,tokenHash:sha(token),key:key.toString('base64'),createdAt:now,lastSeenAt:null,lastDisplayedAt:null,lastOpenedAt:null,revokedAt:null,error:''};
    // A re-pair replaces the credentials for the same app installation.
    for(const d of this.state.devices)if(d.clientId===device.clientId&&d.revokedAt===null)d.revokedAt=now;
    this.state.devices.push(device);const reply=seal(pairKey(p.code!),{protocol:'jws-mobile-session-v1',deviceId:device.id,token,key:device.key,serverAt:now},'jws-pair-reply-v1\n'+p.id);p.consumedAt=now;p.requestHash=requestHash;p.reply=reply;delete p.code;this.save();this.wake();return reply;
  }
  authenticate(token:string){const hash=sha(token),device=this.state.devices.find(d=>d.revokedAt===null&&equal(d.tokenHash,hash));if(!device)throw new MobileError(401,'设备连接已失效，请重新配对');return device;}
  revoke(id:string){const d=this.state.devices.find(d=>d.id===id);if(!d)throw new MobileError(404,'设备不存在');d.revokedAt=this.clock();this.save();this.wake();return{revoked:true};}
  enqueue(input:MobileNotice,targetId?:string,force=false){this.prune();if(!this.state.settings.enabled&&!force)return{queued:false,targets:0};if(!input||!['crypto','task','test'].includes(input.category)||!input.key||input.key.length>200||!input.title?.trim()||input.title.length>180||!input.body||input.body.length>6000||!Number.isFinite(input.createdAt)||!Number.isFinite(input.expiresAt)||input.expiresAt<=this.clock()||input.expiresAt>this.clock()+7*86400000)throw new MobileError(400,'提醒内容或有效期无效');const id=sha('mobile-notice:'+input.key).slice(0,32),existing=this.state.notices.find(n=>n.id===id);if(existing)return{queued:true,id,targets:existing.targets.length};
    const devices=this.state.devices.filter(d=>d.revokedAt===null&&(!targetId||d.id===targetId)&&(force||d.createdAt<=input.createdAt));if(!devices.length)return{queued:false,targets:0};const targets=devices.map(d=>({deviceId:d.id,envelope:seal(subkeyContent(d.key),{id,title:input.title,body:input.body,category:input.category,ref:input.ref??'',createdAt:input.createdAt,expiresAt:input.expiresAt},noticeAad(d.id,id,input.createdAt,input.expiresAt)),displayedAt:null,openedAt:null,blockedAt:null,attempts:0,lastOfferedAt:null}));this.state.notices.push({...input,id,releasedAt:force?this.clock():null,targets});this.save();this.wake();return{queued:true,id,targets:targets.length};}
  test(deviceId:string){if(!this.state.settings.enabled)throw new MobileError(409,'请先开启手机提醒总开关');if(!this.state.devices.some(d=>d.id===deviceId&&d.revokedAt===null))throw new MobileError(404,'请先完成手机配对');const now=this.clock(),recent=this.state.notices.some(n=>n.category==='test'&&now-n.createdAt<30000);if(recent)throw new MobileError(429,'测试通知间隔至少30秒');return this.enqueue({key:'test:'+randomBytes(12).toString('hex'),category:'test',title:'Jws 手机推送连通测试',body:'这是一条从你的电脑发出的测试提醒。请点击通知，电脑端会记录打开回执。',createdAt:now,expiresAt:now+30*60000,priority:'normal'},deviceId,true);}
  private wake(){for(const done of this.waiters.values())done();this.waiters.clear();}
  stop(){this.wake();}
  private visible(device:Device){const now=this.clock();if(device.revokedAt!==null)throw new MobileError(401,'设备已撤销');if(!this.state.settings.enabled)return[];const day=dayKey(now,this.cfg.timeZone);if(this.state.quotas.day!==day)this.state.quotas={day,crypto:0,task:0};let changed=false;const rows=[];const ordered=[...this.state.notices].sort((a,b)=>Number(b.priority==='high')-Number(a.priority==='high')||a.createdAt-b.createdAt);
    for(const n of ordered){const t=n.targets.find(t=>t.deviceId===device.id),cryptoPolicy=this.cryptoPolicy?.();if(!t||t.displayedAt!==null||n.expiresAt<=now||t.blockedAt!==null&&now-t.blockedAt<60000||n.category!=='test'&&isQuiet(now,this.cfg.timeZone,this.cfg.quietHours)||n.category==='crypto'&&cryptoPolicy?.notify===false)continue;if(n.releasedAt===null){if(n.category==='crypto'&&this.state.quotas.crypto>=(cryptoPolicy?.dailyLimit??3)||n.category==='task'&&this.state.quotas.task>=this.cfg.dailyReminderLimit)continue;n.releasedAt=now;if(n.category!=='test')this.state.quotas[n.category]++;changed=true;}rows.push({id:n.id,deviceId:device.id,createdAt:n.createdAt,expiresAt:n.expiresAt,envelope:t.envelope});if(rows.length>=10)break;}
    if(changed)this.save();return rows;}
  async poll(token:string,raw:{deviceId:string;at:number;nonce:string;proof:string;waitMs:number},signal?:AbortSignal){this.prune();const d=this.authenticate(token),now=this.clock(),key=Buffer.from(d.key,'base64');if(raw.deviceId!==d.id||!Number.isSafeInteger(raw.at)||Math.abs(now-raw.at)>10*60000||!/^[-A-Za-z0-9_]{16,64}$/.test(raw.nonce)||!equal(mac(key,['jws-poll-v1',d.id,raw.at,raw.nonce].join('\n')),raw.proof))throw new MobileError(401,'设备签名或时钟校验失败');const nonceKey=d.id+':'+raw.nonce;if(this.nonces.has(nonceKey))throw new MobileError(409,'请求已使用，请重试');this.nonces.set(nonceKey,now);d.lastSeenAt=now;this.save();let rows=this.visible(d);
    if(!rows.length&&raw.waitMs>0){if(this.waiters.has(d.id))throw new MobileError(409,'已有接收连接');await new Promise<void>(resolve=>{let timer:ReturnType<typeof setTimeout>;const done=()=>{clearTimeout(timer);this.waiters.delete(d.id);signal?.removeEventListener('abort',done);resolve();};timer=setTimeout(done,Math.min(15000,raw.waitMs));timer.unref?.();this.waiters.set(d.id,done);if(signal?.aborted)done();else signal?.addEventListener('abort',done,{once:true});});rows=this.visible(d);}
    for(const row of rows){const t=this.state.notices.find(n=>n.id===row.id)!.targets.find(t=>t.deviceId===d.id)!;t.lastOfferedAt=this.clock();t.attempts++;}this.save();const payload=Buffer.from(JSON.stringify({protocol:'jws-mobile-deliveries-v1',deviceId:d.id,serverAt:this.clock(),enabled:this.state.settings.enabled,messages:rows})).toString('base64');return{payload,proof:mac(key,'jws-receive-v1\n'+raw.nonce+'\n'+payload)};
  }
  ack(token:string,raw:unknown){
    const d=this.authenticate(token),r=raw as {id:string;status:string;clientAt:number;proof:string};
    if(!r||typeof r.id!=='string'||!/^[a-f0-9]{32}$/.test(r.id)||!['displayed','opened','blocked'].includes(r.status)||!Number.isSafeInteger(r.clientAt)||!equal(mac(Buffer.from(d.key,'base64'),['jws-ack-v1',d.id,r.id,r.status,r.clientAt].join('\n')),r.proof))throw new MobileError(401,'回执签名无效');
    const n=this.state.notices.find(n=>n.id===r.id),t=n?.targets.find(t=>t.deviceId===d.id);
    if(!n||!t)throw new MobileError(404,'提醒不存在');
    const now=this.clock();d.lastSeenAt=now;
    if(r.status==='blocked'){
      if(t.displayedAt===null){t.blockedAt=now;d.error='手机通知权限或通知渠道被关闭';}
    }else{
      t.displayedAt??=now;d.lastDisplayedAt=Math.max(d.lastDisplayedAt??0,t.displayedAt);d.error='';
      if(r.status==='opened'){t.openedAt??=now;d.lastOpenedAt=Math.max(d.lastOpenedAt??0,t.openedAt);}
    }
    this.save();
    const payload=Buffer.from(JSON.stringify({accepted:true,id:n.id,status:r.status,serverAt:now})).toString('base64');
    return{payload,proof:mac(Buffer.from(d.key,'base64'),['jws-ack-reply-v1',r.id,r.status,r.clientAt,payload].join('\n'))};
  }
}
function subkeyContent(key:string){return subkey(Buffer.from(key,'base64'),'jws-content-key-v1');}
