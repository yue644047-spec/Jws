import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createWorkbenchHost, derivePreviewToken } from './host.mjs';
import { RemoteBrainClient } from './server/brain-client.ts';
import { resolveStudioConfig } from './server/config.ts';
import { createStudioApiHandler } from './server/handler.ts';
import { createPipelineRunners } from './server/runners.ts';
import { StudioService } from './server/studio.ts';
import { TrafficGuard } from './server/traffic.ts';
import { LiveWorkspaceMonitor } from './server/watcher.ts';
import { LiveInteractionService } from './server/live-interaction.ts';
import { AgentDocsService } from './server/agent-docs.ts';
import { QaTemplateService } from './server/qa-templates.ts';
import { DirectorService } from './server/director-engine.ts';
import { VoiceLiveAddonService } from './server/voice-live-addon.ts';
import { createHotModuleReloader } from './hot-server.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const LOCAL_DIST = join(import.meta.dirname, 'dist');
const FRONTEND_DIR = join(import.meta.dirname, 'frontend');
const VITE_BIN = join(FRONTEND_DIR, 'node_modules/vite/bin/vite.js');
const ANSI_ESCAPE = /\x1b\[[0-9;]*m/gu;
const VITE_URL_PATTERN = /(http:\/\/127\.0\.0\.1:\d+)/iu;

function argument(name) {
  const index = process.argv.indexOf('--' + name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function say(message) {
  process.stdout.write(message + '\n');
}

function log(message) {
  process.stderr.write('[workbench] ' + message + '\n');
}

function stopProcess(pid) {
  if (!pid) return;
  if (process.platform !== 'win32') {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
    return;
  }
  spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
}

function freePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(error => (error ? rejectPort(error) : resolvePort(port)));
    });
  });
}

/** 探测端口是否已被占用（用于在构造 Hub 实例前判断独立 Hub 是否已运行）。 */
function isPortInUse(port, host) {
  return new Promise(resolveUsed => {
    const server = createServer();
    server.once('error', err => {
      resolveUsed(Boolean(err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')));
    });
    server.listen(port, host, () => {
      server.close(() => resolveUsed(false));
    });
  });
}

/** 等待端口释放：自动重启时旧进程的监听 socket 可能尚未关闭，最多等待 timeoutMs。 */
async function waitPortFree(port, host, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await isPortInUse(port, host))) return true;
    await new Promise(resolveWait => setTimeout(resolveWait, 120));
  }
  return !(await isPortInUse(port, host));
}

/**
 * 选择工作台监听端口：优先复用上次运行记录的端口。
 *
 * 以前每次启动都用 freePort() 取随机端口，导致 `node --watch` 自动重启后地址变化：
 * 浏览器标签页里的 Vite 客户端会一直探测旧端口，永远等不到服务恢复，只能手动刷新。
 * 复用端口后重启地址不变，Vite 客户端探测成功会自动 location.reload()。
 */
async function resolveStablePort() {
  let previous = 0;
  try {
    const raw = JSON.parse(readFileSync(join(import.meta.dirname, 'runtime.json'), 'utf8'));
    const matched = /:(\d+)\/?$/u.exec(String(raw.origin ?? ''));
    if (matched) previous = Number(matched[1]);
  } catch {
    // 首次运行、文件不存在或内容损坏时回落到随机端口。
  }
  if (previous > 0 && (await waitPortFree(previous, '127.0.0.1'))) return previous;
  return await freePort();
}

/**
 * 复用上次运行自动生成的启动 token，仅用于开发模式的自动重启。
 *
 * 端口复用解决的是「浏览器找不到服务」，但 token 每次随机重生会让找到服务后依旧 401，
 * 旧标签页自动 reload 完还是打不开。开发模式沿用上次 token 后，重启即无感继续。
 * 只接受上次自动生成的 64 位十六进制值：显式 `--token` 或环境变量始终优先，
 * 非开发模式也不走这条路径，避免磁盘上的旧值变成长期有效凭据。
 */
function reusePreviousDevToken() {
  try {
    const raw = JSON.parse(readFileSync(join(import.meta.dirname, 'runtime.json'), 'utf8'));
    const token = new URL(String(raw.url ?? '')).searchParams.get('token');
    return token !== null && /^[\da-f]{64}$/u.test(token) ? token : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 校验占用端口的进程身份：只有确认它是同一数据目录的 Jws Hub 时才允许复用，
 * 否则工作台必须停止共享写入，避免把数据写进别人的目录。
 */
async function probeHubIdentity(cfg) {
  const url = `http://${cfg.host}:${String(cfg.port)}/api/identity`;
  try {
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${cfg.token}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return { ok: false, reason: `身份接口返回 HTTP ${String(res.status)}` };
    const body = await res.json();
    if (body?.service !== 'jws-hub') return { ok: false, reason: '占用端口的服务不是 Jws Hub' };
    const remote = typeof body.dataDir === 'string' ? resolve(body.dataDir) : '';
    const local = resolve(cfg.dataDir);
    if (!remote || remote !== local) {
      return { ok: false, reason: `数据目录不一致（远端 ${remote || '未知'}，本地 ${local}）` };
    }
    return { ok: true, pid: body.pid ?? null, dataDir: remote };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/** 把独立 Hub 的 HTTP 接口包装成与本地 Hub 相同的 handle(req, res) 形态。 */
function createRemoteHubHandle(cfg, identity) {
  const origin = `http://${cfg.host}:${String(cfg.port)}`;
  return async (req, res) => {
    const target = new URL(req.url ?? '/', origin);
    const headers = { ...req.headers, authorization: `Bearer ${cfg.token}` };
    delete headers.host;
    delete headers['content-length'];
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    try {
      const upstream = await fetch(target, {
        method: req.method,
        headers,
        body,
        signal: AbortSignal.timeout(30_000),
      });
      const payload = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') ?? 'application/json',
        'content-length': payload.length,
      });
      res.end(payload);
    } catch (error) {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        error: '独立 Hub 转发失败：' + (error instanceof Error ? error.message : String(error)),
        hubPid: identity.pid ?? null,
      }));
    }
  };
}

async function spawnVite({ hmrTargetOrigin, hmrSecret }) {
  if (!existsSync(VITE_BIN)) {
    throw new Error('找不到 Vite：' + VITE_BIN);
  }
  const port = await freePort();
  const env = {
    ...process.env,
    JWS_HMR_TARGET: hmrTargetOrigin,
    JWS_HMR_SECRET: hmrSecret,
  };
  return await new Promise((resolveVite, rejectVite) => {
    const child = spawn(process.execPath, [VITE_BIN, '--host', '127.0.0.1', '--port', String(port), '--strictPort'], {
      cwd: FRONTEND_DIR,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let settled = false;
    let buffer = '';
    let tail = '';
    const finish = (error, url) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectVite(error);
      else resolveVite({ child, url });
    };
    const timer = setTimeout(() => {
      finish(new Error('等待 Vite 实时热更新服务器超时；末行：' + (tail.trim().split('\n').pop() ?? '（无输出）')));
    }, 30_000);
    const watch = chunk => {
      const clean = String(chunk).replace(ANSI_ESCAPE, '');
      buffer += clean;
      tail = (tail + clean).slice(-4000);
      const matched = VITE_URL_PATTERN.exec(buffer);
      if (matched) finish(null, matched[1]);
    };
    child.stdout.on('data', watch);
    child.stderr.on('data', watch);
    child.once('error', error => finish(error));
    child.once('close', code => finish(new Error('Vite 提前退出（' + String(code) + '）：' + (tail.trim().split('\n').pop() ?? ''))));
  });
}

async function bootHub(config, runners, enableMobilePort) {
  const { loadConfig } = await import(pathToFileURL(join(ROOT, 'hub', 'src', 'config.ts')).href);
  const { createHub } = await import(pathToFileURL(join(ROOT, 'hub', 'src', 'server.ts')).href);

  const cfg = loadConfig(config.hubConfigPath);
  cfg.dataDir = config.hubDataDir;
  cfg.dashboardPort = 0;

  if (cfg.enableAi) {
    cfg.modelApi = cfg.modelApi;
  }

  // 先探测端口：若独立 Hub 已占用，则不再构造第二个 Hub 实例。
  // 两个实例各自缓存整份 hub/data 并整体写回，会互相覆盖用户数据。
  if (enableMobilePort && (await isPortInUse(cfg.port, cfg.host))) {
    const identity = await probeHubIdentity(cfg);
    if (identity.ok) {
      log(`手机接入端口 ${cfg.port} 已由同一数据目录的独立 Hub 占用（pid ${identity.pid}）：工作台复用其服务，不再构造第二个 Hub 实例`);
      return {
        instance: null,
        // 通过受鉴权本机接口复用独立 Hub 的知识大脑，工作台不直接读写 local-brain.json。
        brain: new RemoteBrainClient({ origin: `http://${cfg.host}:${String(cfg.port)}`, token: cfg.token }),
        reused: true,
        delegate: {
          handle: createRemoteHubHandle(cfg, identity),
          token: cfg.token,
          adminToken: null,
        },
      };
    }
    log(
      `手机接入端口 ${cfg.port} 已被占用，但无法确认占用进程是同一数据目录的 Hub（${identity.reason}）：` +
        '工作台停止共享写入，避免覆盖 hub/data',
    );
    return { instance: null, brain: null, reused: false, reason: identity.reason, delegate: null };
  }

  const hub = createHub(cfg, { startScheduler: false });
  if (enableMobilePort) {
    const listenError = await new Promise(resolveListen => {
      const onError = (err) => {
        if (err && err.code === 'EADDRINUSE') {
          log(`手机接入端口 ${cfg.port} 在启动瞬间被占用：已停止本地 Hub，避免并发写入覆盖 hub/data`);
        } else {
          log('Hub 手机接入监听未启动：' + (err?.message ?? '未知错误'));
        }
        resolveListen(err ?? new Error('listen failed'));
      };
      hub.server.once('error', onError);
      hub.server.listen(cfg.port, cfg.host, () => {
        hub.server.off('error', onError);
        hub.start();
        log(`Hub 数据与手机接入已就绪：${cfg.host}:${cfg.port}`);
        resolveListen(null);
      });
    });
    if (listenError) {
      // 监听失败：立即释放实例，避免它继续持有并写入共享数据目录。
      try { await hub.dispose?.(); } catch { /* ignore */ }
      // 并发启动竞态：可能是另一个独立 Hub 刚抢占了端口，重新校验身份后决定是否复用。
      const identity = await probeHubIdentity(cfg);
      if (identity.ok) {
        log(`手机接入端口 ${cfg.port} 在启动瞬间被独立 Hub 抢占（pid ${identity.pid}）：改为复用其服务`);
        return {
          instance: null,
          brain: new RemoteBrainClient({ origin: `http://${cfg.host}:${String(cfg.port)}`, token: cfg.token }),
          reused: true,
          delegate: {
            handle: createRemoteHubHandle(cfg, identity),
            token: cfg.token,
            adminToken: null,
          },
        };
      }
      return { instance: null, brain: null, reused: false, reason: identity.reason, delegate: null };
    }
  } else {
    hub.work.start();
  }

  return {
    instance: hub,
    // 同进程复用 Hub 已创建的知识大脑实例：两个实例各自缓存整份数据并整体写回会互相覆盖。
    brain: hub.brain ?? null,
    reused: false,
    delegate: {
      handle: hub.handle,
      token: cfg.token,
      adminToken: hub.mobileAdminToken,
    },
  };
}

async function main() {
  const devMode = process.argv.includes('--dev') || process.env.JWS_WORKBENCH_DEV === '1';
  const requestedPort = Number(argument('port') ?? 0);
  const disableMobile = process.argv.includes('--no-mobile');

  if (!devMode && !existsSync(join(LOCAL_DIST, 'index.html'))) {
    throw new Error('找不到前端构建产物：' + LOCAL_DIST + '（先运行 node workbench/sync-dist.mjs）');
  }

  const config = resolveStudioConfig({ jwsRoot: ROOT });
  const monitor = new LiveWorkspaceMonitor();
  const traffic = new TrafficGuard(config.hubDataDir);
  const runners = createPipelineRunners(config, traffic);

  // 先启动 Hub，再构造 StudioService：StudioService 必须复用 Hub 的知识大脑实例，
  // 否则两个实例会各自缓存整份 hub/data 并整体写回，互相覆盖用户数据。
  let hubBundle = null;
  try {
    hubBundle = await bootHub(config, runners, !disableMobile);
  } catch (error) {
    log('Hub 加载警告：' + (error instanceof Error ? error.message : String(error)));
  }

  // 独立 Hub 已占用端口时，工作台不得自建知识大脑实例写入同一 hub/data：
  // 能确认身份时通过本机接口复用；无法确认时显式传 null 降级为只读并记录真实原因。
  const brainUnavailable = !hubBundle && !disableMobile
    ? `独立 Hub 已占用手机接入端口，工作台不写入共享知识大脑数据，避免覆盖独立 Hub 的数据${hubBundle?.reason ? `（${hubBundle.reason}）` : ''}`
    : undefined;
  if (brainUnavailable) log(brainUnavailable);

  const studio = new StudioService(
    config,
    runners,
    monitor,
    traffic,
    hubBundle ? hubBundle.brain : brainUnavailable ? null : undefined,
    brainUnavailable,
  );

  const hostPort = requestedPort > 0 ? requestedPort : await resolveStablePort();
  const hostOrigin = `http://127.0.0.1:${String(hostPort)}`;
  // 显式 --token / 环境变量优先；开发模式其次复用上次自动生成的 token，最后才随机。
  const token = argument('token')
    ?? process.env.JWS_WORKBENCH_TOKEN
    ?? (devMode ? reusePreviousDevToken() : undefined)
    ?? randomBytes(32).toString('hex');
  const hmrSecret = randomBytes(24).toString('hex');
  const previewToken = derivePreviewToken(token);
  const live = new LiveInteractionService(config.studioDataDir, {
    cwd: config.jwsRoot,
    model: request => runners.runDeepSeek(request),
    context: threadId => {
      if (!threadId) return { projectName: '研发直播', topic: '直播问答', status: 'idle', stages: [] };
      const thread = studio.getThread(threadId);
      return {
        projectName: thread.projectName,
        topic: thread.title,
        status: thread.status,
        stages: thread.stages.map(stage => ({ title: stage.title, status: stage.status })),
      };
    },
  });

  const agentDocs = new AgentDocsService({
    libraryRoot: join(config.jwsRoot, 'agent.md'),
    allowedRoots: [config.projectsRoot, config.jwsRoot],
  });
  const qaTemplates = new QaTemplateService(config.studioDataDir);
  const director = new DirectorService(config, runners);
  director.recoverOnBoot();
  const voiceLive = new VoiceLiveAddonService({ config, director });

  const routerOptions = {
    config,
    studio,
    monitor,
    hub: hubBundle?.delegate ?? null,
    devMode,
    previewToken,
    live,
    agentDocs,
    qaTemplates,
    director,
    voiceLive,
  };
  let activeApiHandler = createStudioApiHandler(routerOptions);
  // 宿主持有的是这个固定转发函数：热替换只换 activeApiHandler，HTTP/SSE 服务与状态实例都不重建。
  const apiHandler = (req, res) => activeApiHandler(req, res);

  // 开发模式下只对无状态的 route 层做进程内热替换：改 handler.ts 不再重启宿主，
  // 正在执行的线程与已建立的 SSE 连接都保留。其余后端文件仍由 node --watch 重启。
  const routeReloader = devMode
    ? createHotModuleReloader({
      file: join(import.meta.dirname, 'server', 'handler.ts'),
      load: module => (typeof module.createStudioApiHandler === 'function'
        ? module.createStudioApiHandler(routerOptions)
        : undefined),
      onSwap: handler => {
        activeApiHandler = handler;
        monitor.recordHmr({
          kind: 'update',
          summary: '后端路由层已热替换：进程未重启，进行中的任务与 SSE 连接保留',
          modules: ['workbench/server/handler.ts'],
          cwd: config.jwsRoot,
        });
      },
      onError: ({ message }) => {
        monitor.recordHmr({
          kind: 'error',
          summary: '路由热替换失败，继续使用上一版：' + message,
          modules: ['workbench/server/handler.ts'],
          cwd: config.jwsRoot,
        });
      },
      log,
    })
    : null;

  let viteOwned = null;
  let devUrl = argument('dev-url') ?? process.env.JWS_WORKBENCH_DEV_URL;
  if (devMode && devUrl === undefined) {
    log('启动 Vite 实时热更新服务器：' + FRONTEND_DIR);
    viteOwned = await spawnVite({ hmrTargetOrigin: hostOrigin, hmrSecret });
    devUrl = viteOwned.url;
    log('Vite 实时热更新已就绪：' + devUrl);
  }

  const host = createWorkbenchHost({
    distDir: LOCAL_DIST,
    ...(devUrl === undefined ? {} : { devUrl }),
    apiHandler,
    monitor,
    token,
    hmrSecret,
    previewToken,
    log,
  });
  await host.listen(hostPort);
  const launchUrl = host.launchUrl(hostOrigin);

  mkdirSync(import.meta.dirname, { recursive: true });
  writeFileSync(join(import.meta.dirname, 'runtime.json'), JSON.stringify({
    url: launchUrl,
    origin: hostOrigin,
    devMode: devUrl !== undefined,
    devUrl: devUrl ?? null,
    vitePid: viteOwned?.child.pid ?? null,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  }, null, 2) + '\n');

  monitor.recordHmr({
    kind: 'connected',
    summary: devMode ? '已挂载 Vite 实时热更新 + 工作区代码监听' : '已启动静态构建工作台 + 工作区代码监听',
    modules: [],
    cwd: config.jwsRoot,
  });

  say('个人工作台（Jws v2' + (devUrl === undefined ? '' : ' · 实时热更新') + '）：' + launchUrl);
  say('__JWS_WORKBENCH_URL__ ' + launchUrl);

  let stopping = false;
  const stop = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    routeReloader?.dispose();
    live.dispose();
    monitor.dispose();
    if (viteOwned?.child.pid !== undefined) stopProcess(viteOwned.child.pid);
    await Promise.allSettled([
      host.close(),
      director.dispose(),
      runners.dispose(),
      hubBundle?.instance?.dispose?.() ?? Promise.resolve(),
    ]);
    process.exit(code);
  };

  process.on('SIGINT', () => { void stop(0); });
  process.on('SIGTERM', () => { void stop(0); });
  process.on('disconnect', () => { void stop(0); });
  viteOwned?.child.once('close', code => {
    if (stopping) return;
    log('Vite 退出：' + String(code) + '；工作台关闭');
    void stop(1);
  });
}

export { isPortInUse, probeHubIdentity, createRemoteHubHandle };

// 仅在作为入口直接运行时启动；被测试 import 时不启动服务。
if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    log('启动失败：' + (error instanceof Error ? error.message : String(error)));
    process.exit(1);
  });
}
