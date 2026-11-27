import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

const args=process.argv.slice(2),index=args.indexOf('--endpoint');
if(index<0||!args[index+1])throw new Error('Usage: node scripts/prepare-phone-pairing.mjs --endpoint https://your-public-root');
const ui='http://127.0.0.1:7787';
const response=await fetch(ui+'/api/mobile/admin/pair',{method:'POST',headers:{origin:ui,'content-type':'application/json'},body:JSON.stringify({endpoint:args[index+1]}),signal:AbortSignal.timeout(10000)});
const pair=await response.json();
if(!response.ok)throw new Error(pair.error||'Pairing setup failed');
if(pair.protocol!=='jws-mobile-pair-v1'||!/^[-A-Za-z0-9_]{22}$/.test(pair.pairingCode))throw new Error('Unexpected pairing protocol');
const directory=resolve(import.meta.dirname,'../artifacts/android');mkdirSync(directory,{recursive:true});
const output=join(directory,'Jws-phone-pairing.jwspair');writeFileSync(output,JSON.stringify(pair,null,2)+'\n',{mode:0o600});
console.log(JSON.stringify({file:output,endpoint:pair.endpoint,expiresAt:new Date(pair.expiresAt).toISOString(),note:'Pairing secret saved to file; not printed.'},null,2));
