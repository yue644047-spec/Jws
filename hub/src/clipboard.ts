import { Operations } from './lifecycle.ts';
import { spawn } from 'node:child_process';
import type { Item } from './store.ts';

export type ClipboardWriter = (value: string) => Promise<void>;

export const writeWindowsClipboard: ClipboardWriter = value => new Promise((resolve, reject) => {
  if (process.platform !== 'win32') { reject(new Error('仅支持 Windows 剪贴板')); return; }
  const processHandle = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-Command',
    '[Console]::InputEncoding=New-Object System.Text.UTF8Encoding; $value = [Console]::In.ReadToEnd(); Set-Clipboard -Value $value'], {
    windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'],
  });
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; processHandle.kill(); }, 5000);
  processHandle.once('error', error => { clearTimeout(timeout); reject(error); });
  processHandle.once('close', code => {
    clearTimeout(timeout);
    if (timedOut) reject(new Error('剪贴板写入超时')); else if (code === 0) resolve(); else reject(new Error('剪贴板写入失败'));
  });
  processHandle.stdin.on('error', () => { /* Process failure is reported by close/error. */ });
  // Keep codes off command lines, tool output, and logs.
  processHandle.stdin.end(value);
});

export class CodeClipboard {
  private operations = new Operations();
  private enabled: boolean;
  private writer: ClipboardWriter;
  private pending?: Item;
  private running = false;
  private stopped = false;
  private lastValue = '';
  private lastCopiedAt = 0;
  private lastCreatedAt = 0;
  private error = '';
  constructor(enabled: boolean, writer: ClipboardWriter = writeWindowsClipboard) {
    this.enabled = enabled;
    this.writer = writer;
  }
  offer(item: Item): void {
    if (!this.enabled || this.stopped || item.kind !== 'notification' || !item.signals?.verificationCode) return;
    if (this.pending && this.pending.createdAt > item.createdAt) return;
    this.pending = item;
    void this.operations.track(this.drain());
  }
  status() { return { enabled: this.enabled, lastCopiedAt: this.lastCopiedAt, error: this.error }; }
  stop(): void { this.stopped = true; this.pending = undefined; }
  async dispose(): Promise<void> { this.stop(); await this.operations.idle(); }
  private async drain(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      while (this.pending && !this.stopped) {
        const item = this.pending; this.pending = undefined;
        const code = item.signals!.verificationCode!;
        const now = Date.now();
        if (code.validUntil <= now || item.createdAt > now + 30000 ||
            now - item.createdAt > 10 * 60000 || item.createdAt < this.lastCreatedAt ||
            (this.lastValue === code.value && now - this.lastCopiedAt < 10 * 60000)) continue;
        try {
          await this.writer(code.value);
          this.lastCopiedAt = Date.now(); this.lastCreatedAt = item.createdAt; this.lastValue = code.value; this.error = '';
        } catch { this.error = '验证码已归档，但电脑剪贴板写入失败'; }
      }
    } finally { this.running = false; }
  }
}
