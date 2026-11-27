import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, join, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '../mobile');
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).filter(e =>
    !['build', '.hvigor', '.idea', 'oh_modules', 'node_modules', '.gradle', '.cxx'].includes(e.name)).flatMap(e =>
    e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]);
}
const all = files(root);
const configs = all.filter(p => /\.json5?$/.test(p));
const parsed = new Map(configs.map(p => [p, JSON.parse(readFileSync(p, 'utf8'))]));
const strings = new Set();
const colors = new Set();
for (const object of parsed.values()) {
  for (const entry of object.string ?? []) strings.add(entry.name);
  for (const entry of object.color ?? []) colors.add(entry.name);
}
const media = new Set(all.filter(p => /[\\/]media[\\/]/.test(p)).map(p => p.split(/[\\/]/).at(-1).replace(/\.[^.]+$/, '')));
const profiles = new Set(all.filter(p => /[\\/]profile[\\/]/.test(p)).map(p => p.split(/[\\/]/).at(-1).replace(/\.[^.]+$/, '')));
for (const [path, object] of parsed) {
  const text = JSON.stringify(object);
  for (const match of text.matchAll(/\$(string|color|media|profile):([A-Za-z0-9_]+)/g)) {
    const set = { string: strings, color: colors, media, profile: profiles }[match[1]];
    assert.ok(set.has(match[2]), '缺少资源 ' + match[0] + '，来源 ' + path);
  }
}
const modulePath = join(root, 'entry/src/main/module.json5');
const module = parsed.get(modulePath).module;
for (const ability of module.abilities) {
  assert.ok(existsSync(resolve(dirname(modulePath), ability.srcEntry)), '缺少 Ability 源文件');
}
for (const page of parsed.get(join(root, 'entry/src/main/resources/base/profile/main_pages.json')).src) {
  assert.ok(existsSync(join(root, 'entry/src/main/ets', page + '.ets')), '缺少页面 ' + page);
}
assert.ok(existsSync(join(root, 'entry/src/main/cpp/CMakeLists.txt')));
assert.ok(existsSync(join(root, 'entry/src/main/cpp/capture.cpp')));
assert.ok(module.requestPermissions.some(p => p.name === 'ohos.permission.INTERNET'));
console.log('鸿蒙工程静态检查通过：' + configs.length + ' 个配置文件、资源引用和入口路径有效。');

const android = resolve(import.meta.dirname, '../android');
const androidFiles = files(join(android, 'app/src/main'));
const manifest = readFileSync(join(android, 'app/src/main/AndroidManifest.xml'), 'utf8');
for (const entry of manifest.matchAll(/<(?:activity|service|receiver)\s+android:name="\.([A-Za-z0-9_]+)"/g)) {
  assert.ok(existsSync(join(android, 'app/src/main/java/com/jws/collector', entry[1] + '.java')), '缺少安卓入口 ' + entry[1]);
}
for (const permission of ['INTERNET', 'ACCESS_NETWORK_STATE', 'FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_MEDIA_PROJECTION', 'RECEIVE_SMS', 'RECEIVE_BOOT_COMPLETED']) {
  assert.ok(manifest.includes('android.permission.' + permission + '"'), '缺少安卓权限 ' + permission);
}
assert.ok(manifest.includes('android:foregroundServiceType="mediaProjection"'));
assert.ok(manifest.includes('android.permission.BIND_NOTIFICATION_LISTENER_SERVICE'));
assert.ok(manifest.includes('android.permission.BROADCAST_SMS'));
assert.ok(manifest.includes('android.provider.Telephony.SMS_RECEIVED'));
assert.ok(manifest.includes('android:allowBackup="false"'), '设备标识和接收密钥不能被系统备份到其他安装');
const androidResources = { string: new Set(), style: new Set(), drawable: new Set() };
for (const path of androidFiles.filter(p => p.endsWith('.xml'))) {
  const xml = readFileSync(path, 'utf8');
  for (const match of xml.matchAll(/<(string|style)\s+name="([^"]+)"/g)) androidResources[match[1]].add(match[2]);
  if (path.includes('drawable')) androidResources.drawable.add(basename(path, '.xml'));
}
for (const path of androidFiles.filter(p => /\.(xml|java)$/.test(p))) {
  const content = readFileSync(path, 'utf8');
  for (const match of content.matchAll(/(?:@|\bR\.)(string|style|drawable)[/.]([A-Za-z0-9_]+)/g)) {
    assert.ok(androidResources[match[1]].has(match[2]), '缺少安卓资源 ' + match[0] + '，来源 ' + path);
  }
}
const wrapper = join(android, 'gradle/wrapper/gradle-wrapper.jar');
assert.equal(createHash('sha256').update(readFileSync(wrapper)).digest('hex'),
  '81a82aaea5abcc8ff68b3dfcb58b3c3c429378efd98e7433460610fecd7ae45f', 'Gradle 官方 wrapper 校验不符');
for (const path of ['gradlew', 'gradlew.bat', 'gradle/wrapper/gradle-wrapper.properties', 'settings.gradle', 'app/build.gradle']) {
  assert.ok(existsSync(join(android, path)), '缺少安卓构建配置 ' + path);
}
console.log('安卓工程静态检查通过：入口、资源、权限、构建配置和 Gradle wrapper 校验有效。');
console.log('静态检查不替代平台 SDK 编译、签名或真机验证。');
