import { spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { mac, open, pairId, pairKey, seal, subkey } from '../hub/src/mobile/crypto.ts';

const root = resolve(import.meta.dirname, '..');
const output = join(root, 'artifacts', 'android-core-test-' + Date.now());
mkdirSync(output, { recursive: true });
const core = join(root, 'android/app/src/main/java/com/jws/collector/core');
const executable = name => process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', name + (process.platform === 'win32' ? '.exe' : '')) : name;
function run(name, args) {
  const result = spawnSync(executable(name), args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
run('javac', ['--release', '17', '-encoding', 'UTF-8', '-d', output,
  ...readdirSync(core).filter(name => name.endsWith('.java')).map(name => join(core, name)),
  join(root, 'android/test/CoreTest.java'),join(root,'android/test/PhoneCoreTest.java')]);
run('java', ['-cp', output, 'CoreTest', join(output, 'data')]);
const key=randomBytes(32),code=randomBytes(16).toString('base64url'),aad='jws-notice-v1\ntest-device\ntest-notice\n1234\n5678';
const payload={title:'中文提醒',body:'这是合成测试数据。🌏',createdAt:1234,expiresAt:5678};
const sign='jws-poll-v1\ntest-device\n1234\nsynthetic-nonce',envelope=seal(subkey(key,'jws-content-key-v1'),payload,aad);
const b64=value=>Buffer.from(value).toString('base64');
const fields={root:key.toString('base64'),code:b64(code),aad:b64(aad),json:b64(JSON.stringify(payload)),sign:b64(sign),pairId:pairId(code),pairKey:pairKey(code).toString('base64'),proof:mac(key,sign),iv:envelope.iv,ciphertext:envelope.ciphertext,tag:envelope.tag};
const input=join(output,'node-wire.properties'),reply=join(output,'java-wire.properties');
writeFileSync(input,Object.entries(fields).map(([k,v])=>k+'='+v).join('\n')+'\n');
run('java',['-cp',output,'PhoneCoreTest',input,reply,join(output,'phone-data')]);
const java=Object.fromEntries(readFileSync(reply,'utf8').split(/\r?\n/).filter(line=>line&&!line.startsWith('#')).map(line=>{const at=line.indexOf('=');return[line.slice(0,at),line.slice(at+1).replace(/\\=/g,'=')];}));
assert.deepEqual(open(subkey(key,'jws-content-key-v1'),{v:1,iv:java.iv,ciphertext:java.ciphertext,tag:java.tag},aad),payload);
assert.equal(java.proof,mac(key,sign));
console.log('Node verified the Android-generated AES-GCM packet and authentication proof.');
