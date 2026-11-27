import { Agent, request } from 'node:https';
import { readCredentialText } from '../hub/src/model-api.ts';
const raw=readCredentialText('C:/Users/Administrator/Desktop/api/api.txt');
const keys=raw.match(/\bsk-[A-Za-z0-9_-]{12,}\b/g)??[];
const address=raw.match(/https:\/\/[^\s"'<>]+/i)?.[0];
if(!address)throw new Error('未找到接口地址');
const base=new URL(address);if(base.username||base.password||base.search||base.hash)throw new Error('接口地址需核对');
const agent=new Agent({proxyEnv:process.env});
for(let index=0;index<keys.length;index++){
  const result=await new Promise(resolve=>{
    const req=request(base.href.replace(/\/$/,'')+'/models',{agent,headers:{authorization:'Bearer '+keys[index],accept:'application/json'},signal:AbortSignal.timeout(20000)},res=>{
      let body='',size=0;res.setEncoding('utf8');res.on('data',chunk=>{size+=chunk.length;if(size<200000)body+=chunk;});
      res.on('end',()=>{
        const classes=[['balance',/quota|balance|credit|余额|额度|欠费/i],['credential',/invalid.*(?:token|key)|unauthoriz|无效.*(?:令牌|密钥)|令牌不存在/i],['upstream',/upstream|channel|渠道|上游/i],['access',/forbidden|access.denied|permission|权限|拒绝/i],['proxy',/proxy|gateway|代理|网关/i],['not-found',/not.found|404|不存在/i],['user-missing',/用户.*不存在|user.*(?:not.found|not.exist)/i],['route-missing',/Cannot GET|endpoint|路由|接口.*不存在/i],['model-missing',/model.*not.found|模型.*不存在/i],['database',/database|sql|数据库/i]];
        let shape=[];try{const json=JSON.parse(body);shape=Object.entries(json).flatMap(([name,value])=>name==='error'&&value&&typeof value==='object'?Object.keys(value).filter(k=>/^[a-z_]{1,30}$/.test(k)).map(k=>'error.'+k):/^[a-z_]{1,30}$/.test(name)?[name]:[]);}catch{}
        resolve({credentialIndex:index,status:res.statusCode,contentType:res.headers['content-type'],responseBytes:size,categories:classes.filter(([,pattern])=>pattern.test(body)).map(([name])=>name),shape});
      });res.on('error',()=>resolve({credentialIndex:index,error:'response-error'}));
    });req.on('error',()=>resolve({credentialIndex:index,error:'connection-error'}));req.end();
  });console.log(JSON.stringify(result));
}
agent.destroy();
