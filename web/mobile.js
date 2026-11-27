'use strict';
const phoneState = { data: null, loading: false, initialized: false, pairing: null };
const phoneTime = at => at ? new Intl.DateTimeFormat('zh-CN', {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit'}).format(at) : '尚无记录';

async function refreshMobile() {
  if (phoneState.loading) return;
  phoneState.loading = true;
  try { phoneState.data = await api('/api/mobile/admin'); renderMobile(); }
  catch (error) { $('#mobile-summary').textContent = error.message; }
  finally { phoneState.loading = false; }
}
function renderMobile() {
  const data = phoneState.data;
  if (!data) return;
  if (!phoneState.initialized) {
    $('#phone-endpoint').value = data.settings.endpoint;
    $('#phone-enabled').checked = data.settings.enabled;
    phoneState.initialized = true;
  }
  const active = data.devices.filter(d => !d.revokedAt), connected = active.filter(d => d.connected).length;
  $('#mobile-summary').textContent = !data.settings.enabled ? '手机提醒已暂停' : active.length ? `${connected} / ${active.length} 台设备最近有连接` : '等待首次配对';
  $('#phone-policy').textContent = `普通提醒遵守静默 ${data.quietHours[0]}:00–${data.quietHours[1]}:00；币圈每天最多 ${data.cryptoDailyLimit} 条。测试通知会立即尝试送达。`;
  const download=$('#phone-apk-link');
  if(data.settings.endpoint){download.href=data.settings.endpoint+'/api/mobile/android.apk';download.textContent='手机浏览器下载安卓更新包：'+download.href;download.classList.remove('hidden');}else download.classList.add('hidden');
  if (phoneState.pairing) {
    const record = data.pairings.find(p => p.id === phoneState.pairing.pairId);
    if (record?.consumedAt || phoneState.pairing.expiresAt <= Date.now() || !record) {
      $('#phone-pair-result').textContent = record?.consumedAt ? '手机已完成配对，可以发送测试通知。' : '配对文件已过期，请重新生成。';
      phoneState.pairing = null; $('#phone-pair-code').textContent = ''; $('#phone-pairing').classList.add('hidden');
    }
  }
  const devices = $('#phone-devices'); devices.replaceChildren();
  if (!active.length) devices.append(node('p','muted','生成配对文件，在手机 Jws 首页导入并开启接收。'));
  for (const d of active) {
    const row = node('div','phone-device');
    const heading = node('div','crypto-section-head'); heading.append(node('strong','',d.label), node('span','phone-state'+(d.connected?' online':''),d.connected?'最近在线':'暂未连接'));
    row.append(heading, node('p','muted','最近连接 · '+phoneTime(d.lastSeenAt)), node('p','muted','通知发布 · '+phoneTime(d.lastDisplayedAt)+'　打开 · '+phoneTime(d.lastOpenedAt)));
    if (d.error) row.append(node('p','crypto-warning',d.error));
    const actions = node('div','detail-actions');
    actions.append(button('发送测试通知','button',async event => {
      const control = event.currentTarget; control.disabled = true;
      try { await api('/api/mobile/admin/devices/'+d.id+'/test',{}); toast('测试已入队，等待手机回执'); await refreshMobile(); }
      catch (error) { toast(error.message,true); } finally { control.disabled = false; }
    }), button('撤销配对','text-button',async () => {
      if (!confirm('撤销后，这台手机将停止接收，需要重新配对。继续？')) return;
      try { await api('/api/mobile/admin/devices/'+d.id+'/revoke',{}); toast('设备配对已撤销'); await refreshMobile(); }
      catch (error) { toast(error.message,true); }
    }));
    row.append(actions); devices.append(row);
  }
  const receipts = $('#phone-receipts'); receipts.replaceChildren();
  if (!data.notices.length) receipts.append(node('p','muted','完成配对后先发一条测试通知；自动预警和事项提醒也会留在这里。'));
  for (const notice of data.notices) {
    const row = node('div','phone-receipt');
    row.append(node('div','phone-receipt-title',notice.title), node('time','muted',phoneTime(notice.createdAt)));
    const targets = node('div','phone-receipt-targets');
    for (const target of notice.targets) {
      const device = data.devices.find(d => d.id === target.deviceId);
      const label = target.openedAt ? '已打开 · '+phoneTime(target.openedAt) : target.displayedAt ? '系统已发布 · '+phoneTime(target.displayedAt) : device?.revokedAt ? '设备已撤销' : notice.expiresAt <= Date.now() ? '已过期，未确认送达' : target.blockedAt ? '手机通知被关闭' : target.lastOfferedAt ? '已下发，等待手机确认' : '待发送';
      targets.append(node('span',target.openedAt||target.displayedAt?'phone-state online':'phone-state',(device?.label||'手机')+' · '+label));
    }
    row.append(targets); receipts.append(row);
  }
}
function downloadPhonePair() {
  const pair = phoneState.pairing;
  if (!pair || pair.expiresAt <= Date.now()) { toast('请重新生成配对文件',true); return; }
  const url = URL.createObjectURL(new Blob([JSON.stringify(pair,null,2)],{type:'application/json'}));
  const link = document.createElement('a'); link.href=url; link.download='Jws-phone-pairing.jwspair'; link.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
}
$('#phone-settings-form').addEventListener('submit',async event => {
  event.preventDefault();
  try { await api('/api/mobile/admin/settings',{enabled:$('#phone-enabled').checked,endpoint:$('#phone-endpoint').value}); toast('手机提醒设置已保存'); await refreshMobile(); }
  catch (error) { toast(error.message,true); }
});
$('#phone-create-pair').addEventListener('click',async event => {
  if (!$('#phone-endpoint').reportValidity()) return;
  const control = event.currentTarget; control.disabled = true;
  try {
    phoneState.pairing = await api('/api/mobile/admin/pair',{endpoint:$('#phone-endpoint').value});
    $('#phone-pair-code').textContent = phoneState.pairing.pairingCode;
    $('#phone-pair-expiry').textContent = '有效至 '+phoneTime(phoneState.pairing.expiresAt)+'；配对文件可连接你的电脑，请只交给自己的手机。';
    $('#phone-pair-result').textContent=''; $('#phone-pairing').classList.remove('hidden'); downloadPhonePair(); await refreshMobile();
  } catch (error) { toast(error.message,true); } finally { control.disabled=false; }
});
$('#phone-download-pair').addEventListener('click',downloadPhonePair);
if (state.view === 'mobile') void refreshMobile();
