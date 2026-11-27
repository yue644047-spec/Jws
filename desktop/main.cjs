const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, nativeImage } = require('electron');
const { spawn } = require('node:child_process');
const { join, resolve, isAbsolute, extname } = require('node:path');
const { existsSync, mkdirSync, statSync, appendFileSync } = require('node:fs');

const ROOT = resolve(__dirname, '..');
const DATA = process.env.WORKBENCH_DATA_DIR || join(ROOT, 'hub/data/workbench');
const LOG_DIR = join(ROOT, 'artifacts/desktop');
/** `workbench` opens the personal workbench on Jws; `panel` opens the Jws panel only. */
const VIEW = (process.env.WORKBENCH_VIEW || 'workbench').toLowerCase() === 'panel' ? 'panel' : 'workbench';
app.setName('个人工作台');
app.commandLine.appendSwitch('force-renderer-accessibility');
app.setPath('userData', join(DATA, 'electron'));
let window = null, panelWindow = null, tray = null, backend = null, workbenchHost = null;
let panelUrl = null, quitting = false, stopped = false;
mkdirSync(LOG_DIR, { recursive: true });
function log(message) { appendFileSync(join(LOG_DIR, 'desktop.log'), new Date().toISOString() + ' ' + message + '\n'); }
function show() { if (window) { window.show(); if (window.isMinimized()) window.restore(); window.focus(); } }

if (!app.requestSingleInstanceLock()) { app.quit(); }
else {
  app.on('second-instance', show);
  app.whenReady().then(start).catch(error => {
    log('启动失败：' + error.message);
    dialog.showErrorBox('个人工作台未启动', error.message + '\n\n日志：' + join(LOG_DIR, 'desktop.log'));
    app.quit();
  });
}

function launchBackend() {
  return new Promise((resolveReady, reject) => {
    const node = process.env.WORKBENCH_NODE || 'node';
    const env = { ...process.env, WORKBENCH_DATA_DIR: DATA }; delete env.ELECTRON_RUN_AS_NODE;
    backend = spawn(node, [join(__dirname, 'server.mjs')], { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let ready = false, stderr = '';
    const timer = setTimeout(() => { reject(new Error('等待本机工作台服务就绪超时')); }, 20000);
    backend.stdout.on('data', chunk => { log(String(chunk).replace(/token=[a-f0-9]+/g, 'token=[已隐藏]')); });
    backend.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-3000); log(String(chunk).replace(/sk-[\w-]{8,}/gi, '[已隐藏]')); });
    backend.on('message', message => {
      if (message?.type !== 'ready' || ready) return;
      try {
        const url = new URL(message.url);
        if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:') throw new Error('工作台返回了无效本机地址');
        ready = true; clearTimeout(timer); resolveReady(message.url);
      } catch (error) { clearTimeout(timer); reject(error); }
    });
    backend.once('error', error => { clearTimeout(timer); reject(error); });
    backend.once('close', code => {
      clearTimeout(timer);
      if (!ready) reject(new Error('工作台服务启动失败，请查看 artifacts/desktop/desktop.log'));
      else if (!quitting) {
        log('本机服务意外退出：' + code);
        dialog.showErrorBox('工作台服务已停止', '请重新打开个人工作台。已保存的交办和资料仍保留。');
        app.quit();
      }
    });
  });
}

/**
 * Start the personal workbench host: Jws owns the address and the launch
 * token, the host forwards data calls to the DSH kernel.
 */
function launchPersonalWorkbench() {
  return new Promise((resolveReady, reject) => {
    const node = process.env.WORKBENCH_NODE || 'node';
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    workbenchHost = spawn(node, [join(ROOT, 'workbench/start.mjs'), '--port', '0'], {
      cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let ready = false, output = '', stderr = '';
    const settle = (error, url) => {
      if (ready) return;
      ready = true;
      clearTimeout(timer);
      if (error) reject(error); else resolveReady(url);
    };
    const timer = setTimeout(() => settle(new Error('等待个人工作台就绪超时：DSH 内核没有响应')), 45000);
    workbenchHost.stdout.on('data', chunk => {
      output += chunk;
      const matched = /__JWS_WORKBENCH_URL__ (\S+)/.exec(output);
      if (!matched) return;
      try {
        const url = new URL(matched[1]);
        if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:') throw new Error('个人工作台返回了无效本机地址');
        settle(null, matched[1]);
      } catch (error) { settle(error); }
    });
    workbenchHost.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); log('[workbench] ' + String(chunk).trim()); });
    workbenchHost.once('error', error => settle(error));
    workbenchHost.once('close', code => {
      if (ready) { if (!quitting) log('个人工作台宿主退出：' + code); return; }
      settle(new Error('个人工作台宿主未能启动：' + (stderr.trim().split('\n').pop() || ('退出码 ' + code))));
    });
  });
}

function harden(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    try { const parsed = new URL(url); if (['https:', 'http:'].includes(parsed.protocol)) void shell.openExternal(parsed.href); } catch { /* Invalid URLs never reach the operating system. */ }
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', event => event.preventDefault());
}

/** Page origin the main window is allowed to navigate inside; null while booting. */
let mainOrigin = null;

/** Shown while a kernel this app owns is still starting; a bare window would look frozen. */
const BOOT_PAGE = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<style>html,body{height:100%;margin:0;background:#141918;color:#c9d8ce;font:14px/1.6 "Segoe UI","Microsoft YaHei",sans-serif}
main{height:100%;display:grid;place-content:center;gap:14px;text-align:center}
.bar{width:220px;height:2px;background:#22302a;border-radius:2px;overflow:hidden;margin:0 auto}
.bar i{display:block;width:40%;height:100%;background:#b3dfc6;animation:run 1.4s ease-in-out infinite}
@keyframes run{0%{transform:translateX(-100%)}100%{transform:translateX(350%)}}
small{color:#7f948a}</style></head>
<body><main><div>正在启动个人工作台</div><div class="bar"><i></i></div><small>首次启动要带起内核，约 20 到 40 秒</small></main></body></html>`);

function createMainWindow(title) {
  const iconPath = join(__dirname, 'assets/workbench.png');
  window = new BrowserWindow({
    title, width: 1440, height: 920, minWidth: 850, minHeight: 620,
    backgroundColor: '#141918', show: false, autoHideMenuBar: true,
    ...(existsSync(iconPath) ? { icon: iconPath } : {}),
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#101514', symbolColor: '#b9c8be', height: 36 },
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false }
  });
  harden(window.webContents);
  window.webContents.on('will-navigate', (event, target) => {
    if (mainOrigin === null || new URL(target).origin !== mainOrigin) event.preventDefault();
  });
  window.once('ready-to-show', show);
  window.on('close', event => { if (!quitting && tray) { event.preventDefault(); window.hide(); } });
  window.on('closed', () => { window = null; });
  return window.loadURL(BOOT_PAGE);
}

/** Load the real page and keep navigation inside its origin from then on. */
async function loadMainPage(url, title) {
  mainOrigin = new URL(url).origin;
  window.setTitle(title);
  await window.loadURL(url);
  if (process.env.WORKBENCH_SCREENSHOT) {
    const target = process.env.WORKBENCH_SCREENSHOT;
    const delay = Number(process.env.WORKBENCH_SCREENSHOT_DELAY_MS || 3500);
    setTimeout(async () => {
      try {
        const { writeFileSync } = require('node:fs');
        writeFileSync(target, (await window.webContents.capturePage()).toPNG());
        log('已截图：' + target);
      } catch (error) { log('截图失败：' + error.message); }
    }, Number.isFinite(delay) && delay > 0 ? delay : 3500);
  }
}

/** The Jws panel stays one tray click away when the workbench owns the window. */
function openPanel() {
  if (panelWindow) { panelWindow.show(); panelWindow.focus(); return; }
  if (!panelUrl) return;
  const origin = new URL(panelUrl).origin;
  const iconPath = join(__dirname, 'assets/workbench.png');
  panelWindow = new BrowserWindow({
    title: 'Jws 面板 · DeepSeek Harness', width: 1180, height: 860, minWidth: 820, minHeight: 600,
    backgroundColor: '#141918', show: false, autoHideMenuBar: true,
    ...(existsSync(iconPath) ? { icon: iconPath } : {}),
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#101514', symbolColor: '#b9c8be', height: 36 },
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false }
  });
  harden(panelWindow.webContents);
  panelWindow.webContents.on('will-navigate', (event, target) => { if (new URL(target).origin !== origin) event.preventDefault(); });
  panelWindow.once('ready-to-show', () => panelWindow.show());
  panelWindow.on('closed', () => { panelWindow = null; });
  void panelWindow.loadURL(panelUrl);
}

/**
 * The Jws panel is the main window in `panel` view and a separate window in
 * `workbench` view; both are legitimate senders as long as the page origin is
 * the panel server's.
 */
function panelHost() {
  const panelOrigin = panelUrl ? new URL(panelUrl).origin : null;
  for (const candidate of [panelWindow, window]) {
    if (!candidate || candidate.isDestroyed()) continue;
    try {
      if (new URL(candidate.webContents.getURL()).origin === panelOrigin) return candidate;
    } catch { /* a window still on about:blank is not the panel */ }
  }
  return undefined;
}

function assertPanelSender(event) {
  const host = panelHost();
  const panelOrigin = panelUrl ? new URL(panelUrl).origin : null;
  if (!host || event.sender !== host.webContents || event.senderFrame !== host.webContents.mainFrame
    || new URL(event.senderFrame.url).origin !== panelOrigin) throw new Error('不接受此页面的桌面请求');
}
function installIpc() {
  ipcMain.handle('workbench:directory', async event => {
    assertPanelSender(event);
    const target = panelHost() ?? window;
    const result = await dialog.showOpenDialog(target, { title: '选择工作目录', properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  });
  ipcMain.handle('workbench:open', async (event, path) => {
    assertPanelSender(event);
    if (typeof path !== 'string' || !isAbsolute(path) || /^\\\\/.test(path) || !existsSync(path)) throw new Error('这个本机路径不可用');
    const resolved = resolve(path), info = statSync(resolved);
    if (!info.isDirectory() && !['.md', '.txt', '.pdf', '.docx', '.xlsx', '.png', '.jpg', '.csv'].includes(extname(resolved).toLowerCase())) throw new Error('此文件类型不能从工作台直接打开');
    const result = await shell.openPath(resolved); if (result) throw new Error('系统未能打开这个路径：' + result);
  });
  ipcMain.on('workbench:badge', (event, count) => {
    try {
      assertPanelSender(event);
      const value = Number.isSafeInteger(count) && count > 0 ? Math.min(count, 999) : 0;
      tray?.setToolTip('个人工作台 · ' + (value ? value + ' 项待执行或执行中' : '本机待命'));
    } catch (error) {
      // A badge from an unexpected page must never take the whole app down.
      log('忽略来源不明的角标请求：' + error.message);
    }
  });
}

async function start() {
  log('启动：视图=' + VIEW + '，Electron=' + process.versions.electron);
  installIpc();
  Menu.setApplicationMenu(null);
  // Show the window before the kernel work so a first launch never looks frozen.
  await createMainWindow('个人工作台 · Jws');
  createTray();

  panelUrl = await launchBackend();
  let url = panelUrl;
  let title = '个人工作台 · DeepSeek Harness';
  if (VIEW === 'workbench') {
    try {
      url = await launchPersonalWorkbench();
      title = '个人工作台 · Jws';
      log('个人工作台由 Jws 托管：' + new URL(url).origin);
    } catch (error) {
      log('个人工作台未能由 Jws 托管：' + error.message + '；回退到 Jws 面板');
      url = panelUrl;
      title = 'Jws 面板 · 个人工作台未连接';
    }
  }
  await loadMainPage(url, title);
  if (process.env.WORKBENCH_DEVTOOLS === '1') window.webContents.openDevTools({ mode: 'detach' });
  // The workbench owns the main window; the Jws panel stays one tray click away.
  if (process.env.WORKBENCH_PANEL_ON_START === '1') openPanel();
}

function createTray() {
  const iconPath = join(__dirname, 'assets/workbench.png');
  if (!existsSync(iconPath)) return;
  tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: 20, height: 20 }));
  tray.setToolTip('个人工作台 · 本机待命');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开个人工作台', click: show },
    { label: '打开 Jws 面板', click: openPanel },
    { type: 'separator' },
    { label: '退出工作台', click: () => app.quit() },
  ]));
  tray.on('double-click', show);
}

app.on('activate', show);
app.on('window-all-closed', () => { if (!tray) app.quit(); });

/** Terminate a child tree on Windows; the host has no state to flush. */
function killTree(pid) {
  return new Promise(resolveKill => {
    if (process.platform !== 'win32') { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } resolveKill(); return; }
    const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', resolveKill);
    killer.on('close', resolveKill);
  });
}

app.on('before-quit', event => {
  if (stopped) return;
  event.preventDefault(); if (quitting) return; quitting = true;
  void (async () => {
    if (workbenchHost && workbenchHost.exitCode === null && workbenchHost.pid) await killTree(workbenchHost.pid);
    const child = backend;
    if (child && child.exitCode === null) {
      const exit = new Promise(resolveExit => child.once('close', resolveExit));
      if (child.connected) child.send({ type: 'shutdown' });
      let timeout;
      const graceful = await Promise.race([exit.then(() => true), new Promise(resolveTimeout => { timeout = setTimeout(() => resolveTimeout(false), 18000); })]);
      clearTimeout(timeout);
      if (!graceful && child.pid) await killTree(child.pid);
    }
    stopped = true; tray?.destroy(); app.quit();
  })();
});
