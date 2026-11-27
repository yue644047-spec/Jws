import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

export function atomicWrite(path: string, content: string | Uint8Array): void {
  const temp = path + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    writeFileSync(temp, content, { mode: 0o600, flush: true });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}
