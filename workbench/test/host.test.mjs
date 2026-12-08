﻿﻿﻿import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createWorkbenchHost } from '../host.mjs';
import { LiveWorkspaceMonitor } from '../server/watcher.ts';
import { RemoteBrainClient } from '../server/brain-client.ts';
import { defaults } from '../../hub/src/config.ts';
import { createHub } from '../../hub/src/server.ts';

/** 构造一个只监听本机随机端口、数据目录隔离的 Hub 配置。 */
function makeHubConfig(dataDir, port) {
  const cfg = defaults();
  cfg.host = '127.0.0.1';
  cfg.port = port;
  cfg.dashboardPort = 0;
  cfg.dataDir = dataDir;
  cfg.enableAi = false;
  cfg.external = { ...cfg.external, enabled: false };
  cfg.desktopReminders = false;
  return cfg;
}

/** 启动一个真实 Hub 并等待监听就绪。 */
async function startRealHub(cfg) {
  const hub = createHub(cfg, { startScheduler: false });
  await new Promise((resolveListen, rejectListen) => {
    hub.server.once('error', rejectListen);
    hub.server.listen(cfg.port, cfg.host, () => {
      hub.server.off('error', rejectListen);
      resolveListen();
    });
  });
  return hub;
}

function makeDistDir() {
  const dir = mkdtempSync(join(tmpdir(), 'jws-host-dist-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><h1>jws studio</h1>');
  writeFileSync(join(dir, 'assets/app-1.js'), 'console.log(1)');
  return dir;
}

async function acquireCookie(host) {
  const origin = 'http://127.0.0.1:' + String(host.server.address().port);
  const res = await fetch(host.launchUrl(origin), { redirect: 'manual' });
  assert.equal(res.status, 303);
  return { origin, cookie: res.headers.getSetCookie()[0].split(';')[0] };
}

test('requires valid launch cookie and serves static assets cleanly', async () => {
  const distDir = makeDistDir();
  const host = createWorkbenchHost({ distDir });
  try {
    await host.listen();
    const { origin, cookie } = await acquireCookie(host);

    const denied = await fetch(origin + '/');
    assert.equal(denied.status, 401);

    const deniedPreview = await fetch(origin + '/preview/bad-token/x/demo.html');
    assert.equal(deniedPreview.status, 401);

    const wrong = await fetch(origin + '/launch?token=invalid', { redirect: 'manual' });
    assert.equal(wrong.status, 401);

    const shell = await fetch(origin + '/', { headers: { cookie } });
    assert.equal(shell.status, 200);
    assert.match(await shell.text(), /jws studio/);

    const asset = await fetch(origin + '/assets/app-1.js', { headers: { cookie } });
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  } finally {
    await host.close();
    rmSync(distDir, { recursive: true, force: true });
  }
});

test('handles /api/* routes directly and forwards non-API + HMR WebSockets to devUrl', async () => {
  const distDir = makeDistDir();
  const monitor = new LiveWorkspaceMonitor();

  const viteMock = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><h1>vite hmr live</h1>');
  });
  viteMock.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n');
    socket.on('data', chunk => socket.write('hmr:' + chunk));
  });
  await new Promise(resolveListen => viteMock.listen(0, '127.0.0.1', resolveListen));

  const devUrl = 'http://127.0.0.1:' + String(viteMock.address().port);
  const host = createWorkbenchHost({
    distDir,
    devUrl,
    monitor,
    apiHandler: async (req, res) => {
      if (req.url === '/api/studio/ping') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ pong: true }));
        return true;
      }
      return false;
    },
  });

  try {
    await host.listen();
    const { origin, cookie } = await acquireCookie(host);

    const pageRes = await fetch(origin + '/', { headers: { cookie } });
    assert.equal(pageRes.status, 200);
    assert.match(await pageRes.text(), /vite hmr live/);

    const apiRes = await fetch(origin + '/api/studio/ping', { headers: { cookie } });
    assert.equal(apiRes.status, 200);
    assert.deepEqual(await apiRes.json(), { pong: true });

    const unauthTelemetry = await fetch(origin + '/api/hmr-telemetry', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'update', modules: ['src/App.tsx'] }),
    });
    assert.equal(unauthTelemetry.status, 401);

    const okTelemetry = await fetch(origin + '/api/hmr-telemetry', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-jws-hmr-secret': host.hmrSecret,
      },
      body: JSON.stringify({ kind: 'update', summary: '热替换 src/App.tsx', modules: ['src/App.tsx'], durationMs: 4 }),
    });
    assert.equal(okTelemetry.status, 200);
    const hmrList = monitor.getHmrHistory();
    assert.equal(hmrList.length, 1);
    assert.equal(hmrList[0].modules[0], 'src/App.tsx');

    const wsEcho = await new Promise((resolveWs, rejectWs) => {
      const sock = connect(host.server.address().port, '127.0.0.1', () => {
        sock.write(
          `GET /?token=vite HTTP/1.1\r\nhost: 127.0.0.1\r\nupgrade: websocket\r\nconnection: Upgrade\r\ncookie: ${cookie}\r\n\r\n`,
        );
      });
      let acc = '';
      sock.on('data', chunk => {
        acc += chunk.toString('utf8');
        if (acc.includes('101 Switching') && !acc.includes('hmr:ping')) sock.write('ping');
        if (acc.includes('hmr:ping')) {
          sock.once('close', () => resolveWs(acc));
          sock.destroy();
        }
      });
      sock.on('error', rejectWs);
    });
    assert.match(wsEcho, /hmr:ping/);
  } finally {
    monitor.dispose();
    viteMock.closeAllConnections();
    viteMock.close();
    await host.close();
    await new Promise(r => setTimeout(r, 60));
    rmSync(distDir, { recursive: true, force: true });
  }
});

test('probeHubIdentity only trusts a same-dataDir Jws Hub and remote handle forwards with token', async () => {
  const { probeHubIdentity, createRemoteHubHandle } = await import('../start.mjs');
  const dataDir = mkdtempSync(join(tmpdir(), 'jws-hub-identity-'));
  const token = 'identity-token';
  const seen = [];
  const upstream = createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization });
    if (req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: '接收密钥不正确' }));
      return;
    }
    if (req.url === '/api/identity') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'jws-hub', dataDir, pid: 4242 }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ forwarded: req.url }));
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const port = upstream.address().port;
  try {
    const cfg = { host: '127.0.0.1', port, token, dataDir };
    const identity = await probeHubIdentity(cfg);
    assert.equal(identity.ok, true);
    assert.equal(identity.pid, 4242);
    assert.equal(identity.dataDir, dataDir);

    const wrongDir = await probeHubIdentity({ ...cfg, dataDir: join(dataDir, 'other') });
    assert.equal(wrongDir.ok, false);
    assert.match(wrongDir.reason, /数据目录不一致/);

    const wrongToken = await probeHubIdentity({ ...cfg, token: 'bad' });
    assert.equal(wrongToken.ok, false);

    const handle = createRemoteHubHandle(cfg, identity);
    const res = await new Promise(resolve => {
      const fakeRes = {
        statusCode: 0,
        headers: {},
        body: '',
        writeHead(code, headers) { this.statusCode = code; this.headers = headers; },
        end(payload) { this.body = payload.toString('utf8'); resolve(this); },
      };
      handle({ url: '/api/health', method: 'GET', headers: {}, [Symbol.asyncIterator]: async function* () {} }, fakeRes);
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(JSON.parse(res.body), { forwarded: '/api/health' });
    const forwarded = seen.find(s => s.url === '/api/health');
    assert.equal(forwarded.auth, 'Bearer ' + token);
  } finally {
    upstream.closeAllConnections();
    upstream.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('RemoteBrainClient reuses a real Hub brain over the authenticated local API without overwriting data', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'jws-hub-reuse-'));
  const cfg = makeHubConfig(dataDir, 0);
  const hub = await startRealHub(cfg);
  const port = hub.server.address().port;
  try {
    // 独立 Hub 自己先写入一条数据，模拟“用户已有知识”。
    await hub.brain.remember({
      scopeType: 'global',
      kind: 'fact',
      title: '独立 Hub 既有事实',
      content: '这条记录由独立 Hub 写入，工作台复用后不得覆盖。',
    });

    // 工作台侧通过受鉴权本机接口复用同一知识大脑。
    const client = new RemoteBrainClient({ origin: `http://127.0.0.1:${String(port)}`, token: cfg.token });
    const created = await client.remember({
      scopeType: 'project',
      scopeId: 'jws',
      kind: 'lesson',
      title: '工作台写入的教训',
      content: '复用独立 Hub 时，工作台必须经受鉴权接口写入。',
      tags: ['workbench'],
    });
    assert.equal(created.title, '工作台写入的教训');

    const recalled = await client.recall({ query: '独立 Hub 既有事实', graphHops: 0 });
    const titles = [...recalled.global, ...recalled.domain, ...recalled.project].map(hit => hit.entry.title);
    assert.ok(titles.includes('独立 Hub 既有事实'), '复用后必须仍能检索到独立 Hub 既有数据');

    const stats = await client.stats();
    assert.ok(stats.totalEntries >= 2, '两条记录都必须落盘，不能被覆盖');

    // 独立 Hub 自身视角同样能看到工作台写入的记录，证明是同一份数据。
    // 该记录写在 project 作用域，检索时必须带上同一个 projectId 才会命中。
    const fromHub = await hub.brain.recall({ query: '工作台写入的教训', projectId: 'jws', graphHops: 0 });
    const hubTitles = [...fromHub.global, ...fromHub.domain, ...fromHub.project].map(hit => hit.entry.title);
    assert.ok(hubTitles.includes('工作台写入的教训'));

    // 错误 token 必须被拒绝，避免任意本机进程读写知识大脑。
    const denied = new RemoteBrainClient({ origin: `http://127.0.0.1:${String(port)}`, token: 'x'.repeat(32) });
    await assert.rejects(() => denied.recall({ query: '任意' }), /HTTP 401/u);
  } finally {
    await hub.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('concurrent startup reuses the running Hub instead of starting a second reminder service', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'jws-hub-concurrent-'));
  const cfg = makeHubConfig(dataDir, 0);
  const first = await startRealHub(cfg);
  const port = first.server.address().port;
  const shared = { ...cfg, port };
  try {
    const { isPortInUse, probeHubIdentity } = await import('../start.mjs');

    // 端口已被占用：工作台必须在构造第二个 Hub 之前就发现，并确认身份后复用。
    assert.equal(await isPortInUse(port, cfg.host), true);
    const identity = await probeHubIdentity(shared);
    assert.equal(identity.ok, true);
    assert.equal(identity.pid, process.pid);

    // 第二个 Hub 若强行监听同一端口必须失败，证明提醒服务不会被重复启动。
    const second = createHub(shared, { startScheduler: false });
    const listenError = await new Promise(resolveListen => {
      second.server.once('error', resolveListen);
      second.server.listen(port, cfg.host, () => resolveListen(null));
    });
    assert.equal(listenError?.code, 'EADDRINUSE');
    await second.dispose();

    // 复用后数据仍只有一份：写入后重启读取不丢失。
    const client = new RemoteBrainClient({ origin: `http://127.0.0.1:${String(port)}`, token: cfg.token });
    await client.remember({ scopeType: 'global', kind: 'fact', title: '并发启动写入', content: '并发启动时只允许一个实例写入。' });
    await first.dispose();

    const reopened = await startRealHub(shared);
    try {
      const stats = await reopened.brain.stats();
      assert.ok(stats.totalEntries >= 1, '重启后数据不得丢失');
    } finally {
      await reopened.dispose();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('concurrent workbench clients writing through one Hub keep every entry and never clobber each other', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'jws-hub-isolation-'));
  const cfg = makeHubConfig(dataDir, 0);
  const hub = await startRealHub(cfg);
  const port = hub.server.address().port;
  const origin = `http://127.0.0.1:${String(port)}`;
  try {
    // 三个独立工作台客户端同时复用同一个 Hub，模拟多项目并行开发。
    const clients = [0, 1, 2].map(() => new RemoteBrainClient({ origin, token: cfg.token }));
    const writes = [];
    for (const [clientIndex, client] of clients.entries()) {
      for (let i = 0; i < 5; i += 1) {
        writes.push(client.remember({
          scopeType: 'project',
          scopeId: `project-${String(clientIndex)}`,
          kind: 'fact',
          title: `并发写入 ${String(clientIndex)}-${String(i)}`,
          content: `客户端 ${String(clientIndex)} 的第 ${String(i)} 条记录，必须独立保留。`,
        }));
      }
    }
    const created = await Promise.all(writes);
    assert.equal(created.length, 15);
    assert.equal(new Set(created.map(entry => entry.id)).size, 15, '每条并发写入都必须拿到独立 id');

    // 全部落盘：任何一条都不能被其他客户端的写入覆盖。
    const stats = await clients[0].stats();
    assert.equal(stats.totalEntries, 15, '并发写入后条目数必须等于写入次数');

    // 项目作用域隔离：检索某个项目时不得混入其他项目的记录。
    // 检索本身有 token 预算与相关性截断，所以只断言“不串项目”，不断言条数。
    for (const [clientIndex, client] of clients.entries()) {
      const recalled = await client.recall({ query: '并发写入', projectId: `project-${String(clientIndex)}`, graphHops: 0 });
      const titles = [...recalled.global, ...recalled.domain, ...recalled.project].map(hit => hit.entry.title);
      assert.ok(titles.length > 0, `项目 project-${String(clientIndex)} 必须能检索到自己的记录`);
      assert.ok(titles.every(title => title.startsWith(`并发写入 ${String(clientIndex)}-`)), '不得检索到其他项目的记录');
    }

    // 重启后数据仍在，证明写入真的落到了 Hub 的磁盘状态而不是内存副本。
    await hub.dispose();
    const reopened = await startRealHub({ ...cfg, port });
    try {
      const statsAfter = await reopened.brain.stats();
      assert.equal(statsAfter.totalEntries, 15, '重启后并发写入的记录不得丢失');
    } finally {
      await reopened.dispose();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('an untrusted process on the hub port is rejected and never shares the data directory', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'jws-hub-untrusted-'));
  const impostor = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, service: 'jws-hub', dataDir: join(dataDir, 'elsewhere'), pid: 999 }));
  });
  await new Promise(r => impostor.listen(0, '127.0.0.1', r));
  const port = impostor.address().port;
  try {
    const { probeHubIdentity } = await import('../start.mjs');
    const cfg = { host: '127.0.0.1', port, token: 'y'.repeat(32), dataDir };
    const identity = await probeHubIdentity(cfg);
    assert.equal(identity.ok, false);
    assert.match(identity.reason, /数据目录不一致/u);
  } finally {
    impostor.closeAllConnections();
    impostor.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
