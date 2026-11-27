import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { credentialFor, readModelApiConfig } from '../src/model-api.ts';

test('API 配置仅保存凭据引用，支持 UTF-16 旧文件与独立 env 文件',()=>{
  const dir=mkdtempSync(join(tmpdir(),'jws-model-api-'));
  try{
    const credentialFile=join(dir,'api.txt'),configFile=join(dir,'config.json');
    const first='sk-fixturecredential000001',second='sk-fixturecredential000002';
    writeFileSync(credentialFile,'\uFEFF'+first+'\r\n'+second,'utf16le');
    const config={provider:'DeepSeek',baseUrl:'https://api.example.com/v1/',model:'deepseek-fixture',credentialFile,credentialIndex:1};
    writeFileSync(configFile,JSON.stringify(config));
    const loaded=readModelApiConfig(configFile)!;
    assert.equal(loaded.baseUrl,'https://api.example.com/v1');assert.equal(credentialFor(loaded),second);
    assert.ok(!readFileSync(configFile,'utf8').includes(first));assert.ok(!JSON.stringify(loaded).includes(second));
    const envFile=join(dir,'model.env');writeFileSync(envFile,'DEEPSEEK_API_KEY="'+first+'"\n');
    assert.equal(credentialFor({...loaded,credentialFile:envFile,credentialField:'DEEPSEEK_API_KEY'}),first);
    writeFileSync(envFile,'DEEPSEEK_API_KEY=\n');assert.throws(()=>credentialFor({...loaded,credentialFile:envFile,credentialField:'DEEPSEEK_API_KEY'}),/不可用/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});

test('拒绝明文远程接口、URL 内凭据与未识别的模型配置',()=>{
  const dir=mkdtempSync(join(tmpdir(),'jws-model-config-')),file=join(dir,'config.json');
  const config={provider:'DeepSeek',baseUrl:'https://api.example.com/v1',model:'deepseek-fixture',credentialFile:join(dir,'api.txt'),credentialIndex:0};
  try{
    assert.equal(readModelApiConfig(join(dir,'missing.json')),undefined);
    for(const baseUrl of ['http://api.example.com/v1','https://user:password@api.example.com/v1','https://api.example.com/v1?key=anything']){
      writeFileSync(file,JSON.stringify({...config,baseUrl}));assert.throws(()=>readModelApiConfig(file),/无效/);
    }
    writeFileSync(file,JSON.stringify({...config,model:'other-provider'}));assert.throws(()=>readModelApiConfig(file),/无效/);
  }finally{rmSync(dir,{recursive:true,force:true});}
});
