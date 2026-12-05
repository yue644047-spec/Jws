import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { createLiveCaptureBridge } = createRequire(import.meta.url)('../live-capture.cjs');

test('only explicitly listed live companion windows can be captured', async () => {
  let authorized = true;
  const thumbnail = { isEmpty: () => false, getSize: () => ({ width: 1200, height: 800 }), toDataURL: () => 'data:image/png;base64,frame' };
  const sources = [{ id: 'private', name: '私人的其他窗口', thumbnail }, { id: 'companion', name: '抖音直播伴侣', thumbnail }];
  const bridge = createLiveCaptureBridge({ getSources: async () => sources }, () => { if (!authorized) throw new Error('来源无权访问'); });
  await assert.rejects(bridge.frame({}, 'companion'), /先选择/u);
  assert.deepEqual(await bridge.list({}), [{ id: 'companion', title: '抖音直播伴侣' }]);
  await assert.rejects(bridge.frame({}, 'private'), /先选择/u);
  assert.equal((await bridge.frame({}, 'companion')).width, 1200);
  sources[1].name = '其他窗口'; await assert.rejects(bridge.frame({}, 'companion'), /不可用/u);
  authorized = false; await assert.rejects(bridge.list({}), /无权/u);
});
