import { spawn } from 'node:child_process';
export type ReminderNotice = { title: string; text: string };
export type Notifier = (notice: ReminderNotice) => Promise<void>;

/** Local Windows tray notification; message text is data on stdin, never script source. */
export const notifyWindows: Notifier = notice => new Promise((resolve, reject) => {
  if (process.platform !== 'win32') { reject(new Error('桌面提醒仅支持 Windows')); return; }
  const script = `$ErrorActionPreference='Stop'; [Console]::InputEncoding=New-Object System.Text.UTF8Encoding; Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; ` +
    `$notice=[Console]::In.ReadToEnd() | ConvertFrom-Json; $icon=New-Object System.Windows.Forms.NotifyIcon; ` +
    `try { $icon.Icon=[System.Drawing.SystemIcons]::Information; $icon.Text='Jws 贾维斯'; $icon.Visible=$true; ` +
    `$icon.ShowBalloonTip(5000,[string]$notice.title,[string]$notice.text,[System.Windows.Forms.ToolTipIcon]::Info); ` +
    `Start-Sleep -Seconds 5 } finally { $icon.Dispose() }`;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command', script], {
    windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
  });
  const timer = setTimeout(() => { child.kill(); reject(new Error('系统提醒超时')); }, 12000);
  child.once('error', error => { clearTimeout(timer); reject(error); });
  child.once('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('系统提醒未能显示')); });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({ title: notice.title.slice(0, 60), text: notice.text.slice(0, 220) }));
});
