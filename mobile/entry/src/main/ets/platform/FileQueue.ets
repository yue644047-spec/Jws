import { fileIo } from '@kit.CoreFileKit';
import { util } from '@kit.ArkTS';
import { QueueRecord, QueueStorage } from '../core/Outbox';

export function writeAtomic(path: string, value: string): void {
  const temporary = path + '.part';
  const file = fileIo.openSync(temporary, fileIo.OpenMode.CREATE | fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.TRUNC);
  try {
    const bytes = new util.TextEncoder().encodeInto(value);
    if (fileIo.writeSync(file.fd, bytes.buffer) !== bytes.byteLength) {
      throw new Error('本地文件未写入完整，原记录已保留');
    }
    fileIo.fsyncSync(file.fd);
  } finally { fileIo.closeSync(file); }
  fileIo.renameSync(temporary, path);
}

export class FileQueue implements QueueStorage {
  root: string;
  constructor(root: string) {
    this.root = root;
    if (!fileIo.accessSync(root)) fileIo.mkdirSync(root, true);
    for (const name of ['pending', 'images']) {
      if (!fileIo.accessSync(root + '/' + name)) fileIo.mkdirSync(root + '/' + name);
    }
  }
  private name(id: string): string {
    if (!/^[A-Za-z0-9._:-]+$/.test(id)) throw new Error('本地记录标识不正确');
    return this.root + '/pending/' + id + '.json';
  }
  list(): QueueRecord[] {
    const rows: QueueRecord[] = [];
    for (const name of fileIo.listFileSync(this.root + '/pending')) {
      if (!name.endsWith('.json')) continue;
      const row = JSON.parse(fileIo.readTextSync(this.root + '/pending/' + name)) as QueueRecord;
      if (row.clientId + '.json' !== name || !row.device || typeof row.createdAt !== 'number' ||
        typeof row.attempts !== 'number' || typeof row.nextAttemptAt !== 'number') {
        throw new Error('本地队列存在无效记录，已保留以便检查');
      }
      rows.push(row);
    }
    return rows;
  }
  save(row: QueueRecord): void { writeAtomic(this.name(row.clientId), JSON.stringify(row)); }
  acknowledge(row: QueueRecord): void {
    fileIo.unlinkSync(this.name(row.clientId));
    // 接收确认后先移除队列标记，图片清理失败不影响已确认的发送结果。
    if (row.imageFile && /^[A-Za-z0-9._-]+\.png$/.test(row.imageFile)) {
      try { fileIo.unlinkSync(this.root + '/images/' + row.imageFile); } catch {}
    }
  }
  readImage(name: string): ArrayBuffer {
    if (!/^[A-Za-z0-9._-]+\.png$/.test(name)) throw new Error('图片路径不正确');
    const file = fileIo.openSync(this.root + '/images/' + name, fileIo.OpenMode.READ_ONLY);
    try {
      const size = fileIo.statSync(file.fd).size;
      if (size <= 0 || size > 8 * 1024 * 1024) throw new Error('图片大小不正确');
      const data = new ArrayBuffer(size);
      const count = fileIo.readSync(file.fd, data);
      if (count !== size) throw new Error('图片未读取完整');
      return data;
    } finally { fileIo.closeSync(file); }
  }
}
