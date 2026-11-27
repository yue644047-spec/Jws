export class QueueRecord {
  clientId: string = '';
  device: string = '';
  kind: string = 'text';
  source: string = 'harmonyos';
  app: string = '';
  title: string = '';
  text: string = '';
  url: string = '';
  imageFile: string = '';
  createdAt: number = 0;
  attempts: number = 0;
  nextAttemptAt: number = 0;
  blocked: boolean = false;
  lastError: string = '';
}

export class PushResult {
  accepted: boolean = false;
  id: string = '';
  clientId: string = '';
  device: string = '';
  retryable: boolean = true;
  error: string = '';
}

export interface QueueStorage {
  list(): QueueRecord[];
  save(record: QueueRecord): void;
  acknowledge(record: QueueRecord): void;
}
export interface PushTransport { send(record: QueueRecord): Promise<PushResult>; }
export class SyncResult {
  sent: number = 0;
  remaining: number = 0;
  blocked: number = 0;
  error: string = '';
}

/** 与 ArkTS 平台无关的实际发送逻辑，供真机和 Node 故障恢复测试共同使用。 */
export class Outbox {
  private storage: QueueStorage;
  private transport: PushTransport;
  private busy: boolean = false;

  constructor(storage: QueueStorage, transport: PushTransport) {
    this.storage = storage;
    this.transport = transport;
  }
  retryNow(): void {
    // 仅重置重试元数据，clientId、device 与内容保持不变。
    for (const row of this.storage.list()) {
      row.blocked = false;
      row.nextAttemptAt = 0;
      this.storage.save(row);
    }
  }
  async flush(now: number = Date.now()): Promise<SyncResult> {
    const result = new SyncResult();
    if (this.busy) return result;
    this.busy = true;
    try {
      const rows = this.storage.list().sort((a: QueueRecord, b: QueueRecord) => a.createdAt - b.createdAt);
      let processed = 0;
      for (const row of rows) {
        if (row.blocked || row.nextAttemptAt > now) continue;
        if (processed >= 30) break;
        processed++;
        let reply = new PushResult();
        try { reply = await this.transport.send(row); }
        catch { reply.error = '发送未完成，记录已保留'; }
        if (reply.accepted && reply.id.length > 0 && reply.clientId === row.clientId && reply.device === row.device) {
          // 接收确认必须对应当前记录；网络恢复不意味着已送达。
          this.storage.acknowledge(row);
          result.sent++;
        } else {
          if (reply.accepted) {
            reply.error = '接收确认与本地记录不匹配';
            reply.retryable = false;
          }
          row.attempts++;
          row.nextAttemptAt = now + Math.min(300000, 5000 * Math.pow(2, Math.min(row.attempts - 1, 6)));
          row.blocked = !reply.retryable;
          row.lastError = reply.error || '电脑尚未确认接收';
          this.storage.save(row);
          result.error = row.lastError;
          // 网络或配置错误不需要对剩余所有记录重复发起请求。
          break;
        }
      }
      const remaining = this.storage.list();
      result.remaining = remaining.length;
      result.blocked = remaining.filter((row: QueueRecord) => row.blocked).length;
      return result;
    } finally { this.busy = false; }
  }
}
