import { defaults } from '../hub/src/config.ts';
import { Store } from '../hub/src/store.ts';
import { CryptoService } from '../hub/src/crypto/service.ts';
import { readModelApiConfig } from '../hub/src/model-api.ts';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ChineseArchive } from '../hub/src/crypto/localize.ts';
import { atomicWrite } from '../hub/src/atomic.ts';
const cfg={...defaults(),modelApi:process.argv.includes('--rules-only')?undefined:readModelApiConfig(),dataDir:resolve('artifacts/crypto-live'),enableAi:false,desktopReminders:false,copyVerificationCodes:false};
if(process.argv.includes('--localize-only')){
  const root=join(cfg.dataDir,'crypto'),file=join(root,'state.json'),state=JSON.parse(readFileSync(file,'utf8'));
  state.news=await new ChineseArchive(root,cfg).process(state.news,AbortSignal.timeout(120000));atomicWrite(file,JSON.stringify(state,null,2)+'\n');
  const ready=state.news.filter(n=>['translated','original-zh'].includes(n.chinese?.status)).length;console.log(JSON.stringify({ready,total:state.news.length,errors:state.news.filter(n=>n.chinese?.status==='failed').map(n=>({id:n.id,error:n.chinese.error}))}));process.exit(ready===state.news.length?0:1);
}
const service=new CryptoService(cfg,new Store(cfg.dataDir));
const timer=setInterval(()=>{const status=service.status();console.log(JSON.stringify({busy:status.busy,stages:status.run?.stages.map(s=>({role:s.role,status:s.status}))}));},10000);timer.unref();
try{await service.check(true);const status=service.status();console.log(JSON.stringify({status:status.run?.status,report:status.report?.id,mode:status.report?.mode,modelError:status.report?.modelError,daily:status.report?.daily,learning:status.learning,reviewStats:status.reviewStats,intelligence:status.intelligence,sources:status.report?.sources.map(s=>({id:s.id,ok:s.ok,count:s.count,error:s.error})),coins:status.report?.outlooks.map(o=>({coin:o.coin,bias:o.bias,quality:o.quality,asOf:o.asOf,hasSpot:o.spot!==null,technical:o.technical,positioning:o.positioning,predictions:o.predictions})),localization:status.localization,news:status.news.length,translationErrors:status.news.filter(n=>n.chinese?.status==='failed').map(n=>({id:n.id,error:n.chinese?.error}))},null,2));if(status.run?.status!=='done'||(!process.argv.includes('--rules-only')&&(status.report?.mode!=='model-api'||!status.report?.outlooks.every(o=>o.predictions?.length===1&&o.predictions[0].days===1&&o.predictions[0].factors?.weightPolicy)||status.localization.ready!==status.localization.total)))process.exitCode=1;}
finally{clearInterval(timer);service.stop();}
