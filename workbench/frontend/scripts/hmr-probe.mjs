/**
 * HMR 边界探针：真实启动 Vite（middleware 模式，不占用端口），逐个改动模块，
 * 回答「这一次改动在代码层会走到哪一步」：
 *   accept 已注入  该模块自带 React Refresh 边界，改动只重渲染受影响组件，状态保留
 *   无 accept      改动沿 import 链冒泡到最近的边界模块，同样不整页刷新
 *   full-reload    Vite 判定无法收敛，整页刷新，组件状态全部丢失
 *
 * 用法：node scripts/hmr-probe.mjs src/components/AppNavigation.tsx src/styles/studio.css
 * 不传参数时探测默认清单。
 */
import { createServer as createSink } from 'node:http';
import { resolve } from 'node:path';
import { createServer } from 'vite';

const DEFAULT_TARGETS = [
  '/src/components/AppNavigation.tsx',
  '/src/components/ThreadWorkspace.tsx',
  '/src/App.tsx',
  '/src/threadPresentation.ts',
  '/src/styles/studio.css',
];

const received = [];
const sink = createSink((req, res) => {
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    try {
      received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch {
      // 忽略无法解析的遥测负载
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
});
await new Promise(resolveListen => sink.listen(0, '127.0.0.1', resolveListen));
process.env.JWS_HMR_TARGET = 'http://127.0.0.1:' + String(sink.address().port);
process.env.JWS_HMR_SECRET = 'hmr-probe-secret';

const root = process.cwd();
const server = await createServer({
  root,
  configFile: resolve(root, 'vite.config.ts'),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});

const targets = process.argv.slice(2).length > 0 ? process.argv.slice(2) : DEFAULT_TARGETS;
const rows = [];
for (const target of targets) {
  const url = target.startsWith('/') ? target : '/' + target;
  received.length = 0;
  let boundary = false;
  try {
    const transformed = await server.transformRequest(url);
    // @vitejs/plugin-react 只在模块能整体热替换时注入这段 accept。
    boundary = typeof transformed?.code === 'string' && transformed.code.includes('import.meta.hot.accept');
  } catch (error) {
    rows.push([url, '转化失败', error instanceof Error ? error.message : String(error)]);
    continue;
  }
  server.watcher.emit('change', resolve(root, '.' + url));
  const deadline = Date.now() + 4000;
  while (received.length === 0 && Date.now() < deadline) {
    await new Promise(resolveWait => setTimeout(resolveWait, 60));
  }
  const event = received.find(item => item.kind === 'update' || item.kind === 'full-reload');
  const verdict = event === undefined
    ? '未收到遥测'
    : event.kind === 'full-reload'
      ? '整页刷新（状态丢失）'
      : boundary
        ? '接受级热替换（accept 已注入）'
        : '冒泡到最近边界（无 accept）';
  rows.push([url, verdict, event?.summary ?? '']);
}

const width = Math.max(...rows.map(row => row[0].length));
for (const [file, verdict, detail] of rows) {
  process.stdout.write(file.padEnd(width + 2) + verdict.padEnd(24) + detail + '\n');
}

await server.close();
await new Promise(resolveClose => {
  sink.closeAllConnections?.();
  sink.close(resolveClose);
});
process.exit(0);
