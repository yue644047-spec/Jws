import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { display } from '@kit.ArkUI';
import capture from 'libjws_capture.so';
import { Outbox, QueueRecord } from '../core/Outbox';
import { FileQueue, writeAtomic } from './FileQueue';
import { CollectorSettings, HubTransport, validEndpoint } from './HubTransport';

export class CaptureStatus {
  active: boolean = false;
  state: number = -1;
  frames: number = 0;
  lastCaptureAt: number = 0;
  error: string = '';
}
export class CollectorService {
  settings: CollectorSettings = new CollectorSettings();
  queue?: FileQueue;
  transport?: HubTransport;
  outbox?: Outbox;
  message: string = '填写电脑接收地址后即可开始';
  sent: number = 0;
  pending: number = 0;
  blocked: number = 0;
  private settingsPath: string = '';
  private timer: number = -1;
  private syncing: boolean = false;

  initialize(filesDir: string): void {
    if (this.queue) return;
    this.settingsPath = filesDir + '/jws-settings.json';
    if (fileIo.accessSync(this.settingsPath)) {
      this.settings = JSON.parse(fileIo.readTextSync(this.settingsPath)) as CollectorSettings;
    }
    if (!this.settings.device) this.settings.device = util.generateRandomUUID();
    this.queue = new FileQueue(filesDir + '/outbox');
    this.transport = new HubTransport(this.settings, this.queue);
    this.outbox = new Outbox(this.queue, this.transport);
    writeAtomic(this.settingsPath, JSON.stringify(this.settings));
    this.refresh();
    this.timer = setInterval(() => { this.sync(); }, 5000);
    this.sync();
  }
  save(endpoint: string, token: string, interval: number): void {
    endpoint = endpoint.trim().replace(/\/+$/, '');
    if (!validEndpoint(endpoint)) throw new Error('接收地址应以 http:// 或 https:// 开头');
    if (token.trim().length < 16) throw new Error('接收密钥至少需要 16 个字符');
    if (!Number.isInteger(interval) || interval < 5 || interval > 3600) throw new Error('采集间隔需在 5–3600 秒之间');
    if (this.syncing) throw new Error('正在上报，请稍后保存设置');
    this.settings.endpoint = endpoint;
    this.settings.token = token.trim();
    this.settings.intervalSeconds = interval;
    writeAtomic(this.settingsPath, JSON.stringify(this.settings));
    this.outbox?.retryNow();
    this.message = '设置已保存，采集间隔在下次开始时生效';
    this.sync();
  }
  addText(text: string): void {
    if (!text.trim()) throw new Error('请先输入内容');
    if (text.length > 200000) throw new Error('内容过长');
    const row = new QueueRecord();
    row.clientId = 'text-' + util.generateRandomUUID();
    row.device = this.settings.device;
    row.text = text;
    row.createdAt = Date.now();
    this.queue?.save(row);
    this.message = '已保存到手机';
    this.refresh();
    this.sync();
  }
  startCapture(): void {
    if (!this.queue) throw new Error('手机存储尚未初始化');
    const screen = display.getDefaultDisplaySync();
    const scale = Math.min(1, 1600 / Math.max(screen.width, screen.height));
    const width = Math.max(2, Math.floor(screen.width * scale / 2) * 2);
    const height = Math.max(2, Math.floor(screen.height * scale / 2) * 2);
    const code = capture.start(this.queue.root, this.settings.device, width, height, this.settings.intervalSeconds);
    if (code !== 0) throw new Error('屏幕采集启动失败，错误码：' + code.toString());
    this.message = '请在系统弹窗中允许屏幕采集，随后可切换到其他应用';
  }
  stopCapture(): void { capture.stop(); this.message = '已停止屏幕采集，待发送记录继续保留'; }
  captureStatus(): CaptureStatus { return JSON.parse(capture.status()) as CaptureStatus; }
  refresh(): void {
    const rows = this.queue?.list() ?? [];
    this.pending = rows.length;
    this.blocked = rows.filter((row: QueueRecord) => row.blocked).length;
  }
  async checkConnection(): Promise<void> {
    this.message = await this.transport?.check() ?? '尚未初始化';
  }
  async sync(force: boolean = false): Promise<void> {
    if (this.syncing || !this.outbox) return;
    this.syncing = true;
    try {
      if (force) this.outbox.retryNow();
      if (!this.settings.endpoint || !this.settings.token) { this.refresh(); return; }
      const result = await this.outbox.flush();
      this.sent += result.sent;
      this.pending = result.remaining;
      this.blocked = result.blocked;
      if (result.error) this.message = result.error;
      else if (result.sent > 0) this.message = '电脑已确认接收 ' + result.sent.toString() + ' 条';
    } catch { this.message = '本地队列暂不可用，原始文件已保留'; }
    finally { this.syncing = false; }
  }
  shutdown(): void {
    capture.stop();
    if (this.timer >= 0) clearInterval(this.timer);
    this.timer = -1;
  }
}
export const collectorService: CollectorService = new CollectorService();
