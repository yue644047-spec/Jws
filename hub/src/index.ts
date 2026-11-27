import { loadConfig } from './config.ts';
import { createHub } from './server.ts';
import { createDashboard } from './dashboard.ts';
const args = process.argv.slice(2);
if (args.length && (args[0] !== '--config' || !args[1] || args.length !== 2)) {
  console.error('用法：node src/index.ts [--config 配置文件路径]');
  process.exit(1);
}
try {
  const cfg = loadConfig(args[1]);
  const { server, mobileAdminToken } = createHub(cfg);
  const dashboard = cfg.dashboardPort ? createDashboard(cfg,cfg.port,mobileAdminToken) : null;
  dashboard?.on('error', error => console.error('Jws 工作台未启动：' + error.message));
  server.on('error', error => { console.error('Jws 启动失败：' + error.message); process.exitCode = 1; });
  server.listen(cfg.port, cfg.host, () => {
    console.log('Jws 接收服务已启动：http://' + cfg.host + ':' + cfg.port);
    console.log('手机填写可访问的接收地址及 hub/config.json 中的 token。');
    dashboard?.listen(cfg.dashboardPort, '127.0.0.1', () => console.log('Jws 私人工作台：http://127.0.0.1:' + cfg.dashboardPort));
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
    server.close();
    dashboard?.close();
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  });
} catch (error) {
  console.error('Jws 启动失败：' + (error instanceof Error ? error.message : '配置或存储不可用'));
  process.exitCode = 1;
}
