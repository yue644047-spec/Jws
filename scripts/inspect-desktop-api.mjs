import { readFileSync } from 'node:fs';
const file='C:/Users/Administrator/Desktop/api/api.txt';
const bytes=readFileSync(file);let text=bytes[0]===255&&bytes[1]===254?bytes.toString('utf16le'):bytes.toString('utf8');
if(text.includes('\uFFFD'))text=new TextDecoder('gb18030').decode(bytes);
const keys=[...text.matchAll(/\bsk-[A-Za-z0-9_-]{12,}\b/g)];
const endpoints=[...text.matchAll(/https?:\/\/[^\s"'<>]+/gi)].flatMap(m=>{try{const u=new URL(m[0]);return[{origin:u.origin,path:['/','/v1','/chat/completions','/v1/chat/completions'].includes(u.pathname)?u.pathname:'(自定义路径)'}];}catch{return[];}});
console.log(JSON.stringify({file,deepseekMention:/deepseek/i.test(text),credentials:keys.map((m,index)=>({index,nearDeepseek:/deepseek/i.test(text.slice(Math.max(0,m.index-160),m.index))})),endpoints,models:[...new Set(text.match(/deepseek-(?:chat|reasoner|flash|v\d[\w.-]*)/gi)??[])]}));
