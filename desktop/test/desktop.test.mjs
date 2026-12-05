import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const DESKTOP_DIR = resolve(import.meta.dirname, '..');
const JWS_ROOT = resolve(DESKTOP_DIR, '..');

test('desktop main.cjs compiles cleanly and contains no legacy dual-backend references', () => {
  const mainPath = join(DESKTOP_DIR, 'main.cjs');
  const check = spawnSync(process.execPath, ['--check', mainPath], { encoding: 'utf8', windowsHide: true });
  assert.equal(check.status, 0, check.stderr);

  const source = readFileSync(mainPath, 'utf8');
  assert.doesNotMatch(source, /server\.mjs/);
  assert.doesNotMatch(source, /workbench-panel/);
  assert.match(source, /workbench\/start\.mjs/);
  assert.match(source, /workbench:theme/);
  assert.match(source, /wake\.json/);
  assert.match(source, /\/wake/);
  assert.doesNotMatch(source, /window\.hide\(\)/);
});

test('Start-Workbench.ps1 parses cleanly and handles wake plus stale singleton recovery', () => {
  const scriptPath = join(JWS_ROOT, 'Start-Workbench.ps1');
  const script = readFileSync(scriptPath, 'utf8');
  assert.match(script, /wake\.json/);
  assert.match(script, /SingletonLock/);
  assert.match(script, /SingletonSocket/);
  assert.match(script, /SingletonCookie/);

  if (process.platform === 'win32') {
    const parse = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `$err = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${scriptPath.replaceAll("'", "''")}', [ref]$null, [ref]$err); if ($err -and $err.Count -gt 0) { $err | ForEach-Object { Write-Error $_.Message }; exit 1 }`,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(parse.status, 0, parse.stderr || parse.stdout);
  }
});

test('desktop preload.cjs compiles cleanly and exposes studio bridge methods', () => {
  const preloadPath = join(DESKTOP_DIR, 'preload.cjs');
  const check = spawnSync(process.execPath, ['--check', preloadPath], { encoding: 'utf8', windowsHide: true });
  assert.equal(check.status, 0, check.stderr);

  const source = readFileSync(preloadPath, 'utf8');
  assert.match(source, /pickDirectory/);
  assert.match(source, /openPath/);
  assert.match(source, /setTitleBarTheme/);
});

test('desktop launcher executable passes self-check if built', () => {
  const exe = join(JWS_ROOT, 'artifacts', 'desktop', '个人工作台.exe');
  if (!existsSync(exe)) return;
  execFileSync(exe, ['--check'], { windowsHide: true });
});
