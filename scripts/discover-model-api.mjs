import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { homedir } from 'node:os';
const safeUrl=value=>{try{const u=new URL(value.trim().replace(/^["']|["']$/g,''));return{origin:u.origin,path:u.pathname,hasCredentials:!!(u.username||u.password)};}catch{return null;}};
for(const key of Object.keys(process.env).filter(x=>/OPENAI|MODEL|LLM|BASE_URL|API_BASE/i.test(x))){const value=process.env[key];console.log(JSON.stringify({scope:'process',key,present:!!value,endpoint:/URL|BASE|ENDPOINT/i.test(key)?safeUrl(value):undefined}));}
const paths=[resolve('.env'),resolve('hub/.env'),resolve(homedir(),'.env'),resolve(homedir(),'.codex/config.toml'),resolve(homedir(),'.config/opencode/opencode.json')];
for(const path of paths){
 if(!existsSync(path)){console.log(JSON.stringify({file:path,exists:false}));continue;}
 const text=readFileSync(path,'utf8');console.log(JSON.stringify({file:path,exists:true,bytes:Buffer.byteLength(text)}));
 for(const match of text.matchAll(/https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?[^\s"'<>]*/g))console.log(JSON.stringify({file:path,localEndpoint:safeUrl(match[0])}));
 for(const line of text.split(/\r?\n/)){
   const pair=line.match(/^\s*([A-Za-z_][A-Za-z0-9_.-]*)\s*[:=]\s*(.*?)\s*,?\s*$/);
   if(!pair)continue;const [,key,value]=pair;
   if(/key|token|secret|password/i.test(key))console.log(JSON.stringify({file:path,key,present:!!value.replace(/["'\s,]/g,'')}));
   else if(/base_url|endpoint|api_url/i.test(key))console.log(JSON.stringify({file:path,key,endpoint:safeUrl(value)}));
   else if(/^(model|model_provider|wire_api)$/.test(key))console.log(JSON.stringify({file:path,key,value:value.replace(/["',]/g,'').slice(0,100)}));
 }
}
if(existsSync('D:/app'))console.log(JSON.stringify({candidateProjects:readdirSync('D:/app',{withFileTypes:true}).filter(x=>x.isDirectory()&&/proxy|gateway|router|api/i.test(x.name)).map(x=>x.name)}));
