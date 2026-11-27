import { Agent, request } from 'node:https';
import { FEEDS, fredUrl } from '../hub/src/crypto/sources.ts';
const agent=new Agent({proxyEnv:process.env});
const urls=[['fred',fredUrl('SP500',Date.now())],...FEEDS.filter(s=>['bls','coindesk','ethereum'].includes(s.id)).map(s=>[s.id,s.url])];
await Promise.all(urls.map(async([id,url])=>{
  const result=await new Promise(resolve=>{
    const started=Date.now();
    const req=request(url,{agent,signal:AbortSignal.timeout(40000),headers:{'user-agent':'Jws/0.6 personal local research',accept:'*/*'}},res=>{
      let size=0;res.on('data',chunk=>size+=chunk.length);res.on('end',()=>resolve({id,status:res.statusCode,bytes:size,location:res.headers.location,ms:Date.now()-started}));res.on('error',()=>resolve({id,error:'read-error'}));
    });req.on('error',()=>resolve({id,error:'timeout-or-connect',ms:Date.now()-started}));req.end();
  });console.log(JSON.stringify(result));
}));agent.destroy();
