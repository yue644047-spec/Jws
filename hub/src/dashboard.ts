import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import type { Config } from './config.ts';

/** A separate loopback-only UI gateway. The phone receiver never exposes this unauthenticated view. */
export function createDashboard(cfg: Config, upstreamPort = cfg.port, mobileAdminToken = '') {
  const root = resolve(import.meta.dirname, '../../web');
  const assets: Record<string, [string, string]> = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/crypto.js': ['crypto.js', 'text/javascript'], '/mobile.js': ['mobile.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
  const dashboard = createServer(async (req, res) => {
    const address = dashboard.address();
    const port = address && typeof address !== 'string' ? address.port : cfg.dashboardPort;
    const allowed = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
    const origin = req.headers.origin;
    const remote = req.socket.remoteAddress ?? '';
    const reject = (status: number, error: string) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error })); };
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote) || !allowed.includes(req.headers.host ?? '') ||
        req.headers.forwarded || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] ||
        (origin && !allowed.some(host => origin === 'http://' + host)) || req.headers['sec-fetch-site'] === 'cross-site') {
      reject(403, '工作台仅允许本机同源访问'); return;
    }
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    try {
      if (path.startsWith('/api/')) {
        if (!['GET', 'HEAD', 'POST', 'PATCH'].includes(req.method ?? '')) { reject(405, '不支持的方法'); return; }
        if (['POST', 'PATCH'].includes(req.method ?? '') && (!origin || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))) {
          reject(403, '修改操作需要本机页面发起 JSON 请求'); return;
        }
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 20 * 1024 * 1024) { reject(413, '请求过大'); return; }
          chunks.push(chunk);
        }
        const response = await fetch(`http://127.0.0.1:${upstreamPort}${req.url}`, { method: req.method,
          headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json', ...(mobileAdminToken?{'x-jws-desktop-admin':mobileAdminToken}:{}) },
          body: ['POST', 'PATCH'].includes(req.method ?? '') ? Buffer.concat(chunks) : undefined,
          redirect: 'error', signal: AbortSignal.timeout(45000) });
        res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
        res.end(Buffer.from(await response.arrayBuffer())); return;
      }
      if (!assets[path] || req.method !== 'GET') { reject(404, '页面不存在'); return; }
      const [file, type] = assets[path];
      res.writeHead(200, { 'content-type': type + '; charset=utf-8' });
      res.end(readFileSync(join(root, file)));
    } catch { if (!res.headersSent) reject(502, '接收服务暂不可达，请稍后重试'); else res.end(); }
  });
  return dashboard;
}
