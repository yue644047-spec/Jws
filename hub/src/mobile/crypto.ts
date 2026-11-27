import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
export type CipherEnvelope={v:1;iv:string;ciphertext:string;tag:string};
export const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
export const pairKey=(code:string)=>createHash('sha256').update('jws-pair-key-v1\n'+code).digest();
export const pairId=(code:string)=>sha('jws-pair-id-v1\n'+code).slice(0,32);
export const subkey=(key:Buffer,label:string)=>createHmac('sha256',key).update(label).digest();
export function mac(key:Buffer,value:string){return createHmac('sha256',subkey(key,'jws-auth-key-v1')).update(value).digest('base64');}
export function equal(a:unknown,b:unknown){if(typeof a!=='string'||typeof b!=='string')return false;const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
export function seal(key:Buffer,value:unknown,aad:string):CipherEnvelope{const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(Buffer.from(aad));const bytes=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);return{v:1,iv:iv.toString('base64'),ciphertext:bytes.toString('base64'),tag:cipher.getAuthTag().toString('base64')};}
function decoded(value:unknown,max:number){if(typeof value!=='string'||value.length>max||!/^[-A-Za-z0-9+/]*={0,2}$/.test(value))throw new Error('加密数据无效');const b=Buffer.from(value,'base64');if(b.toString('base64')!==value)throw new Error('编码无效');return b;}
export function open(key:Buffer,raw:unknown,aad:string):any{const e=raw as CipherEnvelope;if(!e||e.v!==1)throw new Error('加密协议无效');const iv=decoded(e.iv,32),tag=decoded(e.tag,32),ct=decoded(e.ciphertext,32768);if(iv.length!==12||tag.length!==16)throw new Error('加密参数无效');const decipher=createDecipheriv('aes-256-gcm',key,iv);decipher.setAAD(Buffer.from(aad));decipher.setAuthTag(tag);return JSON.parse(Buffer.concat([decipher.update(ct),decipher.final()]).toString('utf8'));}
export function noticeAad(deviceId:string,id:string,createdAt:number,expiresAt:number){return['jws-notice-v1',deviceId,id,createdAt,expiresAt].join('\n');}
