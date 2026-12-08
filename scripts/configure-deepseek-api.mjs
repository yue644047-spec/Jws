import { readCredentialText, credentialFor, modelRequest, MODEL_API_PATH, MODEL_API_STATUS_PATH } from '../hub/src/model-api.ts';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEEPSEEK_MODELS } from '../workbench/shared/models.ts';
const args=process.argv.slice(2),options={};
for(let i=0;i<args.length;i+=2){if(!['--base-url','--model','--credential-file'].includes(args[i])||!args[i+1])throw new Error('参数仅支持接口地址、模型名和凭据文件路径');options[args[i]]=args[i+1];}
const credentialFile=resolve(options['--credential-file']??'C:/Users/Administrator/Desktop/api/api.txt');
const text=readCredentialText(credentialFile),env=/^\s*DEEPSEEK_API_KEY\s*=/m.test(text);
const keys=env?[credentialFor({credentialFile,credentialField:'DEEPSEEK_API_KEY',credentialIndex:0})]:(text.match(/\bsk-[A-Za-z0-9_-]{12,}\b/g)??[]);
const address=options['--base-url']??text.match(/https:\/\/[^\s"'<>]+/i)?.[0],requested=options['--model'];
if(!keys.length||!address)throw new Error('本机凭据文件或接口地址未配置；未输出文件内容');
const url=new URL(address);if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw new Error('接口地址必须是没有凭据和查询参数的 HTTPS 地址');
if(requested&&(!/deepseek/i.test(requested)||!/^[-\w./:]{1,160}$/.test(requested)))throw new Error('请填写服务商提供的 DeepSeek 模型 ID');
const baseUrl=url.href.replace(/\/$/,'');let configured=false,lastStatus=null;
function save(model,index,ids){
  const config={provider:'DeepSeek',baseUrl,model,credentialFile,credentialIndex:index,...(env?{credentialField:'DEEPSEEK_API_KEY'}:{})};
  writeFileSync(MODEL_API_PATH,JSON.stringify(config,null,2)+'\n',{mode:0o600});
  writeFileSync(MODEL_API_STATUS_PATH,JSON.stringify({ok:true,at:Date.now(),model})+'\n');
  console.log(JSON.stringify({configured:true,origin:url.origin,model,deepseekModels:ids,credentialStored:false,credentialReferenced:true}));configured=true;
}
// A supplied model is checked directly. Model discovery never prints response
// bodies or keys, and credentials are loaded only from the specified file.
for(let index=0;index<keys.length&&!configured;index++){
  let candidates=requested?[requested]:[];
  if(!requested){
    try{
      const response=await modelRequest(baseUrl+'/models',keys[index],undefined);
      const ids=(response.data??[]).map(row=>row.id).filter(id=>typeof id==='string'&&/deepseek/i.test(id)&&/^[-\w./:]{1,160}$/.test(id));
      if(ids.length){
        const preferences=[...DEEPSEEK_MODELS,'deepseek-v4-flash','deepseek-v4-flash-vision-exp'];
        candidates=[preferences.find(p=>ids.includes(p))??ids.find(id=>!/reasoner|thinking|r1/i.test(id))??ids[0]];
      }
    }catch(error){lastStatus=error.status??null;console.log(JSON.stringify({credentialIndex:index,status:lastStatus,error:'模型列表验证未通过；未输出密钥或正文'}));}
  }
  for(const candidate of candidates){
    try{
      const response=await modelRequest(baseUrl+'/chat/completions',keys[index],{model:candidate,messages:[{role:'user',content:'Reply OK.'}],max_tokens:16,stream:false,...(url.hostname==='api.deepseek.com'?{thinking:{type:'disabled'}}:{})});
      if(!response.choices?.length)throw new Error('模型未返回有效对话响应');
      save(candidate,index,[typeof response.model==='string'&&/^[-\w./:]{1,160}$/.test(response.model)?response.model:candidate]);break;
    }catch(error){lastStatus=error.status??null;console.log(JSON.stringify({credentialIndex:index,candidate,status:lastStatus,error:'短请求验证未通过；未输出密钥或正文'}));}
  }
}
if(!configured){writeFileSync(MODEL_API_STATUS_PATH,JSON.stringify({ok:false,at:Date.now(),httpStatus:lastStatus})+'\n');process.exitCode=1;}
