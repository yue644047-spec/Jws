import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHotModuleReloader } from '../hot-server.mjs';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await wait(40);
  }
  return false;
}

test('文件改动后用新模块的产物替换旧产物，宿主不需要重启', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-hot-'));
  const file = join(dir, 'route.mjs');
  writeFileSync(file, 'export const create = () => "v1";\n');
  const swaps = [];
  const reloader = createHotModuleReloader({
    file,
    load: module => module.create(),
    onSwap: value => swaps.push(value),
    debounceMs: 20,
  });
  try {
    writeFileSync(file, 'export const create = () => "v2";\n');
    assert.equal(await waitFor(() => swaps.includes('v2')), true, '没有收到新版本');
    assert.deepEqual(swaps, ['v2']);
  } finally {
    reloader.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('新模块编译失败时保留上一版，只上报错误', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jws-hot-'));
  const file = join(dir, 'route.mjs');
  writeFileSync(file, 'export const create = () => "ok";\n');
  const swaps = [];
  const errors = [];
  const reloader = createHotModuleReloader({
    file,
    load: module => module.create(),
    onSwap: value => swaps.push(value),
    onError: error => errors.push(error.message),
    debounceMs: 20,
  });
  try {
    writeFileSync(file, 'export const create = () => {\n');
    assert.equal(await waitFor(() => errors.length > 0), true, '没有上报热替换失败');
    assert.deepEqual(swaps, [], '失败时不得替换正在服务的产物');
    assert.match(errors[0] ?? '', /./u);
  } finally {
    reloader.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
