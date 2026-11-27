import { existsSync, readFileSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

/** Reuse the existing receiver or start one owned detached process, never a second data writer. */
export class JarvisBridge {
  constructor(root, { autoStart = true } = {}) { this.root = root; this.autoStart = autoStart; this.readyPromise = null; this.error = null; }
  config() {
    const path = join(this.root, 'hub/config.json');
    if (!existsSync(path)) return null;
    const cfg = JSON.parse(readFileSync(path, 'utf8'));
    if (!Number.isInteger(cfg.port) || typeof cfg.token !== 'string') throw new Error('Jws 接收端配置不完整');
    return cfg;
  }
  async probe() {
    const cfg = this.config(); if (!cfg) return false;
    let response;
    try { response = await fetch(`http://127.0.0.1:${cfg.port}/api/health`, { signal: AbortSignal.timeout(1500) }); }
    catch { return false; }
    const health = await response.json();
    if (health.protocol !== 'jws-push-v1') throw new Error('Jws 端口被其他服务占用');
    const authenticated = await fetch(`http://127.0.0.1:${cfg.port}/api/stats`, { headers: { authorization: 'Bearer ' + cfg.token }, signal: AbortSignal.timeout(1500) });
    if (!authenticated.ok) throw new Error('当前接收端与本工作区配置不匹配');
    return true;
  }
  async ready() {
    if (!this.readyPromise) this.readyPromise = this.connect().catch(error => { this.readyPromise = null; this.error = error.message; throw error; });
    return this.readyPromise;
  }
  async connect() {
    if (await this.probe()) { this.error = null; return; }
    if (!this.autoStart) throw new Error('Jws 接收端尚未启动');
    const logs = join(this.root, 'artifacts/desktop'); mkdirSync(logs, { recursive: true });
    const out = openSync(join(logs, 'jarvis.stdout.log'), 'a'), err = openSync(join(logs, 'jarvis.stderr.log'), 'a');
    const child = spawn(process.execPath, [join(this.root, 'hub/src/index.ts')], { cwd: this.root, detached: true, windowsHide: true, stdio: ['ignore', out, err] });
    closeSync(out); closeSync(err);
    let failure = null;
    child.once('error', error => { failure = error; }); child.unref();
    for (let attempt = 0; attempt < 40; attempt++) {
      if (failure) throw failure;
      if (await this.probe()) { this.error = null; return; }
      if (child.exitCode !== null) throw new Error('Jws 接收端启动失败，请查看 artifacts/desktop 中的日志');
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    throw new Error('等待 Jws 接收端就绪超时');
  }
  async request(path, { method = 'GET', body } = {}) {
    await this.ready();
    const cfg = this.config();
    const response = await fetch(`http://127.0.0.1:${cfg.port}${path}`, {
      method, headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' },
      ...(body ? { body } : {}), redirect: 'error', signal: AbortSignal.timeout(45000)
    });
    return response;
  }
  async summary() {
    try {
      const [assistant, crypto] = await Promise.all(['/api/assistant', '/api/crypto'].map(async path => { const response = await this.request(path); if (!response.ok) throw new Error('模块暂不可读'); return response.json(); }));
      return { available: true, assistant, crypto, error: null };
    } catch (error) { return { available: false, error: error.message }; }
  }
}
