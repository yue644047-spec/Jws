const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, nativeImage, globalShortcut, desktopCapturer } = require('electron');
const { createLiveCaptureBridge } = require('./live-capture.cjs');
const { spawn } = require('node:child_process');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const http = require('node:http');
const { join, resolve, isAbsolute, extname } = require('node:path');
const { existsSync, mkdirSync, statSync, appendFileSync, writeFileSync, rmSync } = require('node:fs');

const ROOT = resolve(__dirname, '..');
const DATA = process.env.WORKBENCH_DATA_DIR || join(ROOT, 'hub/data/workbench');
const LOG_DIR = join(ROOT, 'artifacts/desktop');
const WAKE_FILE = join(LOG_DIR, 'wake.json');
const DEV_MODE = process.env.WORKBENCH_DEV === '1';

app.setName('Jws 个人工作台');
app.commandLine.appendSwitch('force-renderer-accessibility');
app.setPath('userData', join(DATA, 'electron'));

let window = null;
let liveAudienceWindow = null;
let tray = null;
let workbenchHost = null;
let wakeServer = null;
let mainOrigin = null;
let mainPageUrl = null;
let mainPageTitle = 'Jws Studio';
let quitting = false;
let stopped = false;

mkdirSync(LOG_DIR, { recursive: true });

function log(message) {
  appendFileSync(join(LOG_DIR, 'desktop.log'), `${new Date().toISOString()} ${message}\n`);
}

function show() {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  if (!window.isVisible()) window.show();
  window.setAlwaysOnTop(true);
  window.moveTop();
  app.focus({ steal: true });
  window.focus();
  window.setAlwaysOnTop(false);
}

async function ensureShownWindow() {
  if (!window || window.isDestroyed()) {
    await createMainWindow(mainPageTitle);
    if (mainPageUrl) {
      await loadMainPage(mainPageUrl, mainPageTitle);
    }
  }
  show();
}

function startWakeServer() {
  const secret = randomBytes(24).toString('hex');
  wakeServer = http.createServer((req, res) => {
    if (req.url === '/wake' && req.method === 'POST') {
      const candidate = typeof req.headers['x-jws-wake-secret'] === 'string' ? req.headers['x-jws-wake-secret'] : '';
      const left = Buffer.from(candidate, 'utf8');
      const right = Buffer.from(secret, 'utf8');
      if (left.byteLength !== right.byteLength || !timingSafeEqual(left, right)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      log('通过本机唤醒通道前置显示主窗口');
      void ensureShownWindow()
        .then(() => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, pid: process.pid }));
        })
        .catch(err => {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        });
      return;
    }
    res.writeHead(404).end();
  });
  wakeServer.listen(0, '127.0.0.1', () => {
    const addr = wakeServer.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    if (port > 0) {
      writeFileSync(WAKE_FILE, JSON.stringify({ pid: process.pid, port, secret, startedAt: Date.now() }) + '\n');
    }
  });
}

if (!app.requestSingleInstanceLock()) {
  log('检测到已有工作台实例运行，通知前置显示并退出当前重复进程');
  app.quit();
} else {
  app.on('second-instance', () => {
    log('收到重复启动信号，唤醒主窗口到前台');
    void ensureShownWindow().catch(error => log('唤醒主窗口失败：' + error.message));
  });
  app.whenReady().then(start).catch(error => {
    log('启动失败：' + error.message);
    dialog.showErrorBox('Jws 工作台未能启动', `${error.message}\n\n日志：${join(LOG_DIR, 'desktop.log')}`);
    app.quit();
  });
}

function launchStudioHost() {
  return new Promise((resolveReady, reject) => {
    const node = process.env.WORKBENCH_NODE || 'node';
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    // 开发模式下让宿主进程自己监听源码变更。桌面壳是直接 spawn start.mjs 的，
    // 不经过 pnpm run dev，少了这个开关时后端 .ts 改动一行都不会重载，
    // 而前端 .tsx 走 Vite HMR 会立刻生效，于是界面看起来「已经是最新代码」。
    // 但 --watch 有个硬代价：agent 正在跑一轮任务时保存后端 .ts，宿主会被就地重启，
    // 这一轮执行直接断开，线程停在 running + interruptKind=cancelled 的矛盾状态，
    // 界面上表现为一直转圈。所以改为显式开启：需要后端热重载时设 WORKBENCH_WATCH=1。
    const watchHost = DEV_MODE && process.env.WORKBENCH_WATCH === '1';
    const args = [
      ...(watchHost ? ['--watch'] : []),
      join(ROOT, 'workbench/start.mjs'),
      '--port',
      '0',
      ...(DEV_MODE ? ['--dev'] : []),
    ];
    workbenchHost = spawn(node, args, {
      cwd: ROOT,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let ready = false;
    let stderr = '';
    const settle = (error, url) => {
      if (ready) return;
      ready = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolveReady(url);
    };
    const timer = setTimeout(() => {
      settle(new Error('等待工作台服务就绪超时'));
    }, 45_000);
    workbenchHost.stdout.on('data', chunk => {
      // 宿主 stdout 也进桌面日志：--watch 重启时 Node 只在 stdout 打印 Restarting，
      // 以前这里静默丢弃，排查「改了代码到底有没有重载」时看不到任何痕迹。
      for (const line of String(chunk).split(/\r?\n/u)) {
        const text = line.trim();
        if (!text) continue;
        log('[host] ' + text);
        const matched = /__JWS_WORKBENCH_URL__ (\S+)/u.exec(text);
        if (!matched) continue;
        let parsed;
        try {
          parsed = new URL(matched[1]);
          if (parsed.hostname !== '127.0.0.1' || parsed.protocol !== 'http:') {
            throw new Error('工作台返回了无效本机地址');
          }
        } catch (error) {
          settle(error);
          continue;
        }
        if (ready) {
          // --watch 重启会重新挑端口、重新签发 token，旧地址立刻失效。
          // 以前这里只认第一次出现的地址，窗口会静默停在已死的 origin 上。
          void adoptHostPage(parsed.href);
          continue;
        }
        settle(null, parsed.href);
      }
    });
    workbenchHost.stderr.on('data', chunk => {
      stderr = (stderr + chunk).slice(-4000);
      log('[workbench] ' + String(chunk).trim());
    });
    workbenchHost.once('error', error => settle(error));
    workbenchHost.once('close', code => {
      if (ready) {
        if (!quitting) log('工作台宿主意外退出：' + code);
        return;
      }
      settle(new Error('工作台宿主未能启动：' + (stderr.trim().split('\n').pop() || ('退出码 ' + code))));
    });
  });
}

// --watch 重启宿主后，端口和 launch token 都是新的，必须把窗口切到新地址，
// 否则界面表面还在、接口全部 401/连接被拒，看起来像「代码没生效」。
async function adoptHostPage(href) {
  if (mainPageUrl === href) return;
  mainPageUrl = href;
  mainOrigin = new URL(href).origin;
  log('宿主已重启，切换窗口地址：' + mainOrigin);
  if (!window || window.isDestroyed()) return;
  try {
    await window.loadURL(href);
    if (liveAudienceWindow && !liveAudienceWindow.isDestroyed()) {
      await liveAudienceWindow.loadURL(new URL('/?liveAudience=1', mainOrigin).href);
    }
  } catch (error) {
    log('切换窗口地址失败：' + error.message);
  }
}

function harden(contents) {
  contents.setWindowOpenHandler(({ url }) => {
    try {
      const parsed = new URL(url);
      if (['https:', 'http:'].includes(parsed.protocol)) void shell.openExternal(parsed.href);
    } catch { /* ignore invalid external URL */ }
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', event => event.preventDefault());
}

const BOOT_PAGE = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<style>html,body{height:100%;margin:0;background:#fafafa;color:#1f1f1f;font:13.5px/1.6 "Segoe UI","Microsoft YaHei UI",sans-serif}
main{height:100%;display:grid;place-content:center;gap:12px;text-align:center}
.bar{width:180px;height:2px;background:#e6e7ea;border-radius:2px;overflow:hidden;margin:0 auto}
.bar i{display:block;width:40%;height:100%;background:#2f6feb;animation:run 1s ease-in-out infinite}
@keyframes run{0%{transform:translateX(-100%)}100%{transform:translateX(350%)}}
small{color:#767a82}</style></head>
<body><main><div>正在打开 Jws Studio</div><div class="bar"><i></i></div><small>个人总控 · 币圈研究 · 协作工作台</small></main></body></html>`);

function createMainWindow(title) {
  const iconPath = join(__dirname, 'assets/workbench.png');
  window = new BrowserWindow({
    title,
    width: 1480,
    height: 940,
    minWidth: 920,
    minHeight: 620,
    backgroundColor: '#fafafa',
    show: false,
    autoHideMenuBar: true,
    ...(existsSync(iconPath) ? { icon: iconPath } : {}),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#fafafa', symbolColor: '#1f1f1f', height: 40 },
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  harden(window.webContents);
  window.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = input.key.toLowerCase();
    if (key === 'f5' || ((input.control || input.meta) && !input.shift && !input.alt && key === 'r')) {
      event.preventDefault();
      window.webContents.reloadIgnoringCache();
      return;
    }
    if (key === 'f12' || ((input.control || input.meta) && input.shift && key === 'i')) {
      event.preventDefault();
      window.webContents.toggleDevTools();
    }
  });
  window.webContents.on('will-navigate', (event, target) => {
    if (mainOrigin === null || new URL(target).origin !== mainOrigin) event.preventDefault();
  });
  window.once('ready-to-show', show);
  window.on('closed', () => { window = null; });
  return window.loadURL(BOOT_PAGE);
}

function assertAuthorizedSender(event) {
  if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
    throw new Error('不接受此页面的桌面请求');
  }
  if (!mainOrigin || new URL(event.senderFrame.url).origin !== mainOrigin) {
    throw new Error('来源域无权访问桌面接口');
  }
}

function installIpc() {
  const capture = createLiveCaptureBridge(desktopCapturer, assertAuthorizedSender);
  ipcMain.handle('workbench:live-sources', event => capture.list(event));
  ipcMain.handle('workbench:live-frame', (event, id) => capture.frame(event, id));
  ipcMain.handle('workbench:live-start-ocr', event => {
    assertAuthorizedSender(event);
    const executable = join(ROOT, 'artifacts/live-interaction/umi/Umi-OCR_Rapid_v2.1.5/Umi-OCR.exe');
    if (!existsSync(executable)) throw new Error('识别服务尚未安装，请运行 scripts/setup-live-ocr.ps1');
    return new Promise((resolveStart, rejectStart) => {
      const child = spawn(executable, ['--hide'], { cwd: resolve(executable, '..'), windowsHide: true, stdio: 'ignore' });
      child.once('error', () => rejectStart(new Error('识别服务未能启动，请检查本机安装')));
      child.once('spawn', () => resolveStart({ started: true }));
    });
  });
  ipcMain.handle('workbench:live-audience', async event => {
    assertAuthorizedSender(event);
    if (liveAudienceWindow && !liveAudienceWindow.isDestroyed()) { liveAudienceWindow.show(); liveAudienceWindow.focus(); return; }
    liveAudienceWindow = new BrowserWindow({ title: 'Jws 直播字幕', width: 1120, height: 680, autoHideMenuBar: true, backgroundColor: '#111827', webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
    harden(liveAudienceWindow.webContents);
    liveAudienceWindow.webContents.on('will-navigate', (navigation, target) => { if (new URL(target).origin !== mainOrigin) navigation.preventDefault(); });
    liveAudienceWindow.on('closed', () => { liveAudienceWindow = null; });
    await liveAudienceWindow.loadURL(new URL('/?liveAudience=1', mainOrigin).href);
  });
  ipcMain.handle('workbench:directory', async event => {
    assertAuthorizedSender(event);
    const result = await dialog.showOpenDialog(window, { title: '选择项目目录', properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0];
  });

  ipcMain.handle('workbench:open', async (event, targetPath) => {
    assertAuthorizedSender(event);
    if (typeof targetPath !== 'string' || !isAbsolute(targetPath) || /^\\\\/.test(targetPath) || !existsSync(targetPath)) {
      throw new Error('这个本机路径不可用');
    }
    const resolved = resolve(targetPath);
    const info = statSync(resolved);
    if (!info.isDirectory() && !['.md', '.txt', '.pdf', '.docx', '.xlsx', '.png', '.jpg', '.csv'].includes(extname(resolved).toLowerCase())) {
      throw new Error('此文件类型不能从工作台直接打开');
    }
    const result = await shell.openPath(resolved);
    if (result) throw new Error('系统未能打开这个路径：' + result);
  });

  ipcMain.on('workbench:badge', (event, count) => {
    try {
      assertAuthorizedSender(event);
      const value = Number.isSafeInteger(count) && count > 0 ? Math.min(count, 999) : 0;
      tray?.setToolTip('Jws Studio · ' + (value ? `${value} 项运行中` : '待命'));
    } catch { /* ignore invalid sender */ }
  });

  ipcMain.on('workbench:theme', (event, dark) => {
    try {
      assertAuthorizedSender(event);
      if (process.platform === 'win32' && window && !window.isDestroyed()) {
        window.setTitleBarOverlay(
          dark
            ? { color: '#111317', symbolColor: '#eceef2', height: 40 }
            : { color: '#fafafa', symbolColor: '#1f1f1f', height: 40 },
        );
      }
    } catch { /* ignore */ }
  });
}

async function loadMainPage(url, title) {
  mainOrigin = new URL(url).origin;
  window.setTitle(title);
  await window.loadURL(url);
  if (process.env.WORKBENCH_SCREENSHOT) {
    const target = process.env.WORKBENCH_SCREENSHOT;
    const delay = Number(process.env.WORKBENCH_SCREENSHOT_DELAY_MS || 2500);
    setTimeout(async () => {
      try {
        writeFileSync(target, (await window.webContents.capturePage()).toPNG());
        log('已截图：' + target);
      } catch (error) {
        log('截图失败：' + error.message);
      }
    }, Number.isFinite(delay) && delay > 0 ? delay : 2500);
  }
}

function createTray() {
  const iconPath = join(__dirname, 'assets/workbench.png');
  if (!existsSync(iconPath)) return;
  tray = new Tray(nativeImage.createFromPath(iconPath).resize({ width: 20, height: 20 }));
  tray.setToolTip('Jws Studio · 本机待命');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 Jws 工作台', click: show },
    { label: '重新加载页面 (Ctrl+R)', click: () => { window?.webContents.reloadIgnoringCache(); } },
    { label: '切换开发者工具 (F12)', click: () => { window?.webContents.toggleDevTools(); } },
    { type: 'separator' },
    { label: '退出工作台', click: () => app.quit() },
  ]));
  tray.on('double-click', show);
}

async function start() {
  log(`启动：Jws Studio (dev=${String(DEV_MODE)}, Electron=${process.versions.electron})`);
  installIpc();
  Menu.setApplicationMenu(null);
  startWakeServer();
  await createMainWindow('Jws Studio');
  createTray();

  const url = await launchStudioHost();
  const title = DEV_MODE ? 'Jws Studio（实时热更新）' : 'Jws Studio';
  mainPageTitle = title;
  // 宿主可能在就绪信号之后又被 --watch 重启过一次，此时 adoptHostPage 已写入新地址。
  const target = mainPageUrl ?? url;
  mainPageUrl = target;
  log('工作台已就绪：' + new URL(target).origin);
  await loadMainPage(target, title);
  try {
    globalShortcut.register('Alt+Space', () => {
      show();
    });
  } catch { /* ignore if occupied by another app */ }
  show();
  if (process.env.WORKBENCH_DEVTOOLS === '1') {
    window.webContents.openDevTools({ mode: 'detach' });
  }
}

app.on('activate', show);
app.on('window-all-closed', () => {
  app.quit();
});

function killTree(pid) {
  return new Promise(resolveKill => {
    if (process.platform !== 'win32') {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
      resolveKill();
      return;
    }
    const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', resolveKill);
    killer.on('close', resolveKill);
  });
}

app.on('before-quit', event => {
  if (stopped) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  void (async () => {
    try { globalShortcut.unregisterAll(); } catch { /* ignore */ }
    try { rmSync(WAKE_FILE, { force: true }); } catch { /* ignore */ }
    try { wakeServer?.close(); } catch { /* ignore */ }
    if (workbenchHost && workbenchHost.exitCode === null && workbenchHost.pid) {
      await killTree(workbenchHost.pid);
    }
    stopped = true;
    app.quit();
  })();
});
