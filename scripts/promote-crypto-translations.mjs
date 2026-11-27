import { readdirSync, readFileSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { resolve, join, sep } from 'node:path';
import { loadConfig } from '../hub/src/config.ts';
const workspace=resolve(import.meta.dirname,'..'),source=join(workspace,'artifacts/crypto-live/crypto'),target=resolve(loadConfig().dataDir,'crypto');
if(!target.startsWith(workspace+sep))throw new Error('缓存目标不在本工作区内，未复制');
for(const dir of ['news','news-original'])mkdirSync(join(target,dir),{recursive:true});
let promoted=0;
for(const file of readdirSync(join(source,'news')).filter(f=>/^[a-f0-9]{24}\.json$/.test(f))){
  const row=JSON.parse(readFileSync(join(source,'news',file),'utf8'));
  if(row.id!==file.slice(0,-5)||row.language!=='zh-CN'||!['translated','original-zh'].includes(row.chinese?.status)||!/^\w{24}$/.test(row.chinese?.sourceHash??''))continue;
  const files=[['news',file],['news',row.id+'.md'],['news-original',row.id+'.json'],['news-original',row.id+'-'+row.chinese.sourceHash+'.json']];
  for(const [dir,name] of files)if(existsSync(join(source,dir,name))&&!existsSync(join(target,dir,name)))copyFileSync(join(source,dir,name),join(target,dir,name));
  promoted++;
}
console.log(JSON.stringify({validatedChineseCacheEntries:promoted,existingFilesPreserved:true}));
