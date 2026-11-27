import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Agent, request } from 'node:https';
export type ModelApiConfig={provider:'DeepSeek';baseUrl:string;model:string;credentialFile:string;credentialIndex:number;credentialField?:'DEEPSEEK_API_KEY'};
export const MODEL_API_PATH=join(import.meta.dirname,'../model-api.json');
export const MODEL_API_STATUS_PATH=join(import.meta.dirname,'../model-api-status.json');
export function readModelApiError():string|undefined {
  if(!existsSync(MODEL_API_STATUS_PATH))return undefined;
  try{const status=JSON.parse(readFileSync(MODEL_API_STATUS_PATH,'utf8'));return status.ok===false?(status.httpStatus===500?'桌面 API 网关返回 HTTP 500，尚未通过 DeepSeek 连接验证':'桌面 API 网关尚未通过 DeepSeek 连接验证'):undefined;}catch{return '模型连接验证记录不可用';}
}
export function readModelApiConfig(path=MODEL_API_PATH):ModelApiConfig|undefined{
  if(!existsSync(path))return undefined;
  const raw=JSON.parse(readFileSync(path,'utf8')),url=new URL(raw.baseUrl);
  if(raw.provider!=='DeepSeek'||url.protocol!=='https:'||url.username||url.password||url.search||url.hash||typeof raw.model!=='string'||!raw.model.toLowerCase().includes('deepseek')||!/^[-\w./:]{1,160}$/.test(raw.model)||typeof raw.credentialFile!=='string'||!Number.isInteger(raw.credentialIndex)||raw.credentialIndex<0||(raw.credentialField!==undefined&&raw.credentialField!=='DEEPSEEK_API_KEY'))throw new Error('DeepSeek API 配置无效');
  return{provider:'DeepSeek',baseUrl:url.href.replace(/\/$/,''),model:raw.model,credentialFile:resolve(raw.credentialFile),credentialIndex:raw.credentialIndex,...(raw.credentialField?{credentialField:raw.credentialField}:{})};
}
export function readCredentialText(path:string):string{
  const bytes=readFileSync(path);let text=bytes[0]===255&&bytes[1]===254?bytes.toString('utf16le'):bytes.toString('utf8');
  if(text.includes('\uFFFD'))text=new TextDecoder('gb18030').decode(bytes);return text;
}
export function credentialFor(config:ModelApiConfig):string{
  const text=readCredentialText(config.credentialFile);
  if(config.credentialField){
    const match=text.match(/^\s*DEEPSEEK_API_KEY\s*=\s*(.+?)\s*$/m);let key=match?.[1]??'';
    if((key.startsWith('"')&&key.endsWith('"'))||(key.startsWith("'")&&key.endsWith("'")))key=key.slice(1,-1);
    if(key.length<16||/\s/.test(key))throw new Error('本机 DeepSeek 密钥配置不可用');return key;
  }
  const keys=text.match(/\bsk-[A-Za-z0-9_-]{12,}\b/g)??[];
  const key=keys[config.credentialIndex];if(!key)throw new Error('桌面 API 文件中的指定密钥不可用');return key;
}
const agent=new Agent({keepAlive:true,maxSockets:2,proxyEnv:process.env});
export async function modelRequest(url:string,key:string,body:unknown,signal?:AbortSignal):Promise<Record<string,any>>{
  if(new URL(url).protocol!=='https:')throw new Error('模型 API 必须使用 HTTPS');
  const payload=body===undefined?undefined:JSON.stringify(body);
  return new Promise((resolve,reject)=>{
    const req=request(url,{agent,method:payload?'POST':'GET',signal:AbortSignal.any([AbortSignal.timeout(45000),...(signal?[signal]:[])]),headers:{authorization:'Bearer '+key,accept:'application/json',...(payload?{'content-type':'application/json','content-length':Buffer.byteLength(payload)}:{})}},res=>{
      if(res.statusCode!==200){res.resume();const error=Object.assign(new Error('模型 API 返回 HTTP '+res.statusCode),{status:res.statusCode});reject(error);return;}
      let text='',size=0;res.setEncoding('utf8');res.on('data',chunk=>{size+=Buffer.byteLength(chunk);if(size>1_000_000){res.destroy(new Error('模型 API 响应过大'));return;}text+=chunk;});
      res.on('end',()=>{try{if(text.includes(key))throw new Error('模型 API 响应含敏感凭据，已拒绝保存');resolve(JSON.parse(text));}catch{reject(new Error('模型 API 响应格式无效或含敏感信息'));}});res.on('error',()=>reject(new Error('模型 API 响应读取失败')));
    });req.on('error',error=>reject(new Error(error.name==='AbortError'?'模型 API 请求已中断或超时':'模型 API 连接失败')));if(payload)req.write(payload);req.end();
  });
}
