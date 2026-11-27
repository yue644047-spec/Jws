import { resolve, join } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createWorkbenchServer } from '../desktop/server.mjs';

const root = resolve(import.meta.dirname, '..');
const previous = process.argv.includes('--reuse') ? JSON.parse(readFileSync(join(root, 'artifacts/desktop/ui-preview.json'), 'utf8')).dataDir : null;
if (previous && !resolve(previous).startsWith(join(root, 'artifacts', 'workbench-ui-'))) throw new Error('测试资料目录不在指定工作区内');
const dataDir = previous ?? join(root, 'artifacts', 'workbench-ui-' + Date.now());
const runtime = createWorkbenchServer({ root, dataDir });
runtime.server.listen(0, '127.0.0.1', () => {
  const port = runtime.server.address().port;
  const record = { url: `http://127.0.0.1:${port}/launch?token=${runtime.token}`, port, token: runtime.token, dataDir };
  mkdirSync(join(root, 'artifacts/desktop'), { recursive: true });
  writeFileSync(join(root, 'artifacts/desktop/ui-preview.json'), JSON.stringify(record, null, 2), { mode: 0o600 });
  runtime.service.start();
  console.log('独立工作台验证服务已启动，端口 ' + port);
});
async function stop() { await runtime.service.stop(); runtime.server.closeAllConnections(); runtime.server.close(); }
process.on('SIGINT', () => { void stop(); }); process.on('SIGTERM', () => { void stop(); });
