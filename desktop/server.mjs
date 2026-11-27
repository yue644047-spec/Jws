import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkbenchService, WorkbenchError } from './core/service.mjs';
import { JarvisBridge } from './core/jarvis.mjs';
import { parseInputDocument } from './core/documents.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const ASSETS = {
  '/': ['desktop/ui/index.html', 'text/html'],
  '/ui/app.js': ['desktop/ui/app.js', 'text/javascript'],
  '/ui/style.css': ['desktop/ui/style.css', 'text/css'],
  '/ui/bridge.css': ['desktop/ui/bridge.css', 'text/css'],
  '/app.js': ['web/app.js', 'text/javascript'], '/crypto.js': ['web/crypto.js', 'text/javascript'],
  '/mobile.js': ['web/mobile.js', 'text/javascript'], '/style.css': ['web/style.css', 'text/css']
};
const JARVIS_ROUTE = /^\/api\/(?:health|assistant(?:\/check)?|tasks(?:\/[a-z0-9]+)?|items(?:\/(?:bulk|[a-z0-9]+(?:\/retry)?))?|stats|memory|external|crypto(?:\/[a-zA-Z0-9/-]+)?|capture\/status|work(?:\/[a-zA-Z0-9/-]+)?|mobile\/(?:admin(?:\/[a-zA-Z0-9/-]+)?|android\.apk)|raw\/[a-zA-Z0-9._-]+)$/;

function equal(a, b) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); }
async function body(req) {
  let size = 0, chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > 1024 * 1024) throw new WorkbenchError(413, '请求超过 1 MiB'); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new WorkbenchError(400, 'JSON 格式不正确'); }
}
async function withDocument(value, kernelRoot) {
  if (value && typeof value === 'object' && value.document !== undefined) {
    try { value.inputDocument = await parseInputDocument(value.document, kernelRoot); }
    catch (error) { throw new WorkbenchError(400, error instanceof Error ? error.message : '需求文档不可读取'); }
    delete value.document;
  }
  return value;
}

export function createWorkbenchServer({ root = ROOT, dataDir, service, bridge, token = randomBytes(32).toString('hex'), onShutdown } = {}) {
  const workbench = service ?? new WorkbenchService({ root, dataDir: dataDir ?? join(root, 'hub/data/workbench') });
  const jarvis = bridge ?? new JarvisBridge(root);
  const server = createServer(async (req, res) => {
    const json = (status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); };
    res.setHeader('cache-control', 'no-store'); res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'self'");
    try {
      const address = server.address(); const port = address?.port;
      const allowed = [`127.0.0.1:${port}`, `localhost:${port}`];
      const origin = req.headers.origin;
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') || !allowed.includes(req.headers.host ?? '') || req.headers.forwarded || req.headers['x-forwarded-host'] || req.headers['x-forwarded-for'] || req.headers['sec-fetch-site'] === 'cross-site' || (origin && !allowed.some(host => origin === 'http://' + host))) { json(403, { error: '工作台只接受本机同源请求' }); return; }
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/launch' && req.method === 'GET') {
        if (!equal(url.searchParams.get('token') ?? '', token)) { json(401, { error: '桌面会话无效' }); return; }
        res.writeHead(303, { location: '/', 'set-cookie': 'jws-workbench=' + token + '; HttpOnly; SameSite=Strict; Path=/' }); res.end(); return;
      }
      const cookie = req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith('jws-workbench='))?.slice('jws-workbench='.length) ?? '';
      if (!equal(cookie, token)) { json(401, { error: '请从个人工作台桌面入口打开' }); return; }
      if (!['GET', 'HEAD', 'POST', 'PATCH'].includes(req.method ?? '')) { json(405, { error: '不支持的方法' }); return; }
      if (['POST', 'PATCH'].includes(req.method) && (!origin || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? ''))) { json(403, { error: '修改操作需由工作台发送 JSON' }); return; }
      const path = url.pathname;
      if (path === '/api/workbench' && req.method === 'GET') { json(200, workbench.status()); return; }
      if (path === '/api/workbench/library' && req.method === 'GET') {
        const library = await workbench.library(url.searchParams.get('refresh') === '1');
        json(200, { ...library, notes: library.notes.map(({ content, ...note }) => ({ ...note, excerpt: content?.slice(0, 100) ?? '' })) }); return;
      }
      if (path === '/api/workbench/note' && req.method === 'GET') {
        const library = await workbench.library();
        const note = library.notes.find(note => note.id === url.searchParams.get('id'));
        if (!note) throw new WorkbenchError(404, '这份资料不存在');
        json(200, note); return;
      }
      if (path === '/api/workbench/summary' && req.method === 'GET') { json(200, await jarvis.summary()); return; }
      if (path === '/api/workbench/tasks' && req.method === 'POST') { json(201, workbench.createTask(await withDocument(await body(req), workbench.settings.kernelRoot))); return; }
      const task = path.match(/^\/api\/workbench\/tasks\/([a-f0-9]{24})(?:\/(act))?$/);
      if (task && req.method === 'GET' && !task[2]) { json(200, workbench.detail(task[1])); return; }
      if (task && req.method === 'POST' && task[2] === 'act') { json(200, workbench.act(task[1], await withDocument(await body(req), workbench.settings.kernelRoot))); return; }
      if (path === '/api/workbench/settings' && req.method === 'POST') { json(200, workbench.saveSettings(await body(req))); return; }
      if (path === '/api/workbench/notes' && req.method === 'POST') { json(200, workbench.saveNote(await body(req))); return; }
      if (path === '/api/workbench/check' && req.method === 'POST') { await body(req); json(200, await workbench.checkKernel()); return; }
      if (path === '/api/workbench/recover' && req.method === 'POST') { await body(req); json(200, workbench.recoverScheduler()); return; }
      if (path === '/api/workbench/shutdown' && req.method === 'POST' && onShutdown) { await body(req); json(202, { accepted: true }); onShutdown(); return; }
      if (JARVIS_ROUTE.test(path)) {
        // The mobile administration API is served by the existing loopback admin gateway.
        if (path.startsWith('/api/mobile/admin')) {
          await jarvis.ready(); const cfg = jarvis.config();
          if (!cfg.dashboardPort) throw new WorkbenchError(503, '请先启用 Jws 的本机工作台端口');
          const response = await fetch(`http://127.0.0.1:${cfg.dashboardPort}${req.url}`, { method: req.method, headers: { origin: `http://127.0.0.1:${cfg.dashboardPort}`, 'content-type': 'application/json' }, ...(['POST', 'PATCH'].includes(req.method) ? { body: JSON.stringify(await body(req)) } : {}), signal: AbortSignal.timeout(45000) });
          res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' }); res.end(Buffer.from(await response.arrayBuffer())); return;
        }
        const response = await jarvis.request(req.url, { method: req.method, ...(['POST', 'PATCH'].includes(req.method) ? { body: JSON.stringify(await body(req)) } : {}) });
        res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' }); res.end(Buffer.from(await response.arrayBuffer())); return;
      }
      if (path === '/jarvis' && req.method === 'GET') {
        const html = readFileSync(join(root, 'web/index.html'), 'utf8').replace('</head>', '<link rel="stylesheet" href="/ui/bridge.css"></head>').replace('<body>', '<body class="workbench-embedded">');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); return;
      }
      if (ASSETS[path] && req.method === 'GET') {
        const [file, type] = ASSETS[path];
        res.writeHead(200, { 'content-type': type + '; charset=utf-8' }); res.end(readFileSync(join(root, file))); return;
      }
      json(404, { error: '这个入口不存在' });
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      json(error instanceof WorkbenchError ? error.status : 502, { error: error instanceof WorkbenchError ? error.message : '本机服务暂不可用，请检查连接或稍后重试' });
    }
  });
  server.requestTimeout = 45000;
  server.on('close', () => { void workbench.stop(); });
  return { server, service: workbench, bridge: jarvis, token };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const runtime = createWorkbenchServer({ dataDir: process.env.WORKBENCH_DATA_DIR, onShutdown: () => process.emit('SIGTERM') });
  runtime.server.listen(0, '127.0.0.1', () => {
    const port = runtime.server.address().port;
    runtime.service.start();
    process.send?.({ type: 'ready', url: `http://127.0.0.1:${port}/launch?token=${runtime.token}`, port });
    // A browser-only development launch prints its private URL; the desktop IPC launch does not.
    if (!process.send) console.log(`个人工作台：http://127.0.0.1:${port}/launch?token=${runtime.token}`);
  });
  let stopping = false;
  async function stop() {
    if (stopping) return; stopping = true;
    await runtime.service.stop();
    runtime.server.close(); runtime.server.closeAllConnections(); process.exitCode = 0;
    process.disconnect?.();
  }
  process.on('SIGTERM', () => { void stop(); }); process.on('SIGINT', () => { void stop(); });
  process.on('message', message => { if (message?.type === 'shutdown') void stop(); });
  process.on('disconnect', () => { void stop(); });
}
