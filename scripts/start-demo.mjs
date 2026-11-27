import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { once } from 'node:events';
import { defaults } from '../hub/src/config.ts';
import { createHub } from '../hub/src/server.ts';
import { createDashboard } from '../hub/src/dashboard.ts';
import { atomicWrite } from '../hub/src/atomic.ts';
import { localParts } from '../hub/src/assistant/time.ts';

const root = resolve(import.meta.dirname, '..');
const dataDir = join(root, 'artifacts/jarvis-demo');
mkdirSync(dataDir, { recursive: true });
const cfg = { ...defaults(), host: '127.0.0.1', port: 7789, dashboardPort: 7790, dataDir,
  enableAi: false, desktopReminders: false, copyVerificationCodes: false, demo: true };
const hub = createHub(cfg);
const dashboard = createDashboard(cfg);
for (const server of [hub.server, dashboard]) server.on('error', error => { console.error('演示服务未启动：' + error.message); process.exitCode = 1; });
hub.server.listen(cfg.port, cfg.host); await once(hub.server, 'listening');
dashboard.listen(cfg.dashboardPort, '127.0.0.1'); await once(dashboard, 'listening');
const seedFile = join(dataDir, 'seed.json');
const day = localParts(Date.now(), cfg.timeZone).hour >= 18 ? '明天' : '今天';
const messages = existsSync(seedFile) ? JSON.parse(readFileSync(seedFile, 'utf8')) : [
  { kind: 'text', text: '北辰项目报价资料：版本 B。范围包括设备清单、安装说明与交付安排。王工关注交付范围的差异，请核对最终版本。', title: '北辰项目 · 报价资料版本 B' },
  { kind: 'text', text: `我答应王工${day}18点前发北辰项目的报价资料。`, title: '给王工的资料承诺' },
  { kind: 'text', text: '明天下午三点和李经理讨论海岚项目的合同。', title: '海岚项目合同沟通' },
  { kind: 'notification', app: 'sms', text: '您的包裹已到达。请于明天19点前取件，取件码3-2-5678。', title: '快递取件通知' },
  { kind: 'notification', app: 'demo.chat', title: '项目群', text: '我答应王工明天准备另一份合同资料。' }
].map((row, index) => ({ source: 'demo', device: 'demo-phone', clientId: 'demo-source-' + index, createdAt: Date.now(), ...row }));
if (!existsSync(seedFile)) atomicWrite(seedFile, JSON.stringify(messages, null, 2));
for (const message of messages) {
  const response = await fetch(`http://127.0.0.1:${cfg.port}/api/items`, { method: 'POST',
    headers: { authorization: 'Bearer ' + cfg.token, 'content-type': 'application/json' }, body: JSON.stringify(message) });
  if (!response.ok) throw new Error('演示来源导入失败：' + response.status);
}
// 协作演示只种一次：重启时复用已有数据，不重复交办。
if (!hub.work.overview().roots.some(root => root.title.includes('北辰项目'))) {
  hub.work.submit({ text: `我答应王工${day}18点前发北辰项目的报价资料，按版本 B 核对后准备` });
}
console.log('Jarvis 演示工作台：http://127.0.0.1:' + cfg.dashboardPort);
console.log('演示数据独立保存在 artifacts/jarvis-demo；不会发送系统提醒或修改剪贴板。');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  hub.server.close(); dashboard.close();
  hub.server.closeIdleConnections(); dashboard.closeIdleConnections();
  setTimeout(() => process.exit(0), 1000).unref();
});
