// 牢坚果 LAN sync panel. Runs inside the same embedded WebView as the vault UI.
// All encryption and merging is performed by the Rust core in src/sync.rs.

let syncState = { view: null, invite: null, pending: [], statusMessage: '', error: '', busy: false, manualTarget: '', receiveCode: '', revealedCode: false, nameEditing: false, timer: null, confirmRemove: null };
function syncEsc(text) { return String(text ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function syncHelp(text, label = '说明') { return `<button type="button" class="help-tip" data-help="${syncEsc(text)}" aria-label="${syncEsc(label)}">?</button>`; }
function syncIcon(name, cls = '') { return `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`; }
function syncFormatTime(ms) { return ms ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(Number(ms))).replaceAll('/', '-') : '尚未同步'; }
async function syncInvoke(name, args = {}) { return await window.__TAURI__.core.invoke(name, args); }
function syncPanelOpen() { const el = document.getElementById('sync-panel'); return Boolean(el && el.getAttribute('aria-hidden') === 'false'); }

function syncRender() {
  const root = document.getElementById('sync-panel');
  if (!root) return;
  const v = syncState.view;
  const button = (action, label, kind, attrs = '') => `<button type="button" class="btn ${kind}" data-sync-action="${action}" ${attrs}>${label}</button>`;
  const close = `<button class="icon-btn sync-close" data-sync-action="close" type="button" aria-label="关闭设备同步" title="关闭设备同步（Esc）">${syncIcon('close')}</button>`;
  if (!v) {
    root.innerHTML = `<div class="sync-heading"><div><div class="sync-title-row"><h2>设备同步</h2></div></div>${close}</div><div class="sync-body"><p class="sync-message" role="status">正在读取同步状态…</p></div>`;
    return;
  }

  const pendingRows = syncState.pending.map(p => `<div class="sync-pending"><div class="sync-pending-main"><strong>${syncEsc(p.name)}</strong><small>等待确认</small></div><div class="sync-pending-actions">${button('accept','确认配对','sm primary',`data-id="${syncEsc(p.deviceId)}"`)}${button('reject','拒绝','sm ghost',`data-id="${syncEsc(p.deviceId)}"`)}</div></div>`).join('');
  const paired = v.peers.filter(p => !p.online);
  const peers = paired.map(p => {
    const id = syncEsc(p.deviceId);
    const confirming = syncState.confirmRemove === p.deviceId;
    const actions = confirming
      ? button('confirm-remove-peer','确认移除','sm danger-outline',`data-id="${id}"`) + button('cancel-remove-peer','取消','sm ghost',`data-id="${id}"`)
      : button('sync-peer','立即同步','sm secondary',`data-id="${id}"`) + `<button type="button" class="icon-btn danger" data-sync-action="remove-peer" data-id="${id}" data-name="${syncEsc(p.name)}" aria-label="移除设备 ${syncEsc(p.name)}" title="移除配对">${syncIcon('trash')}</button>`;
    return `<div class="sync-peer"><span class="sync-peer-dot" aria-hidden="true"></span><div class="sync-peer-main"><strong>${syncEsc(p.name)}</strong><small>上次同步：${syncFormatTime(p.lastSync)}</small></div><div class="sync-peer-actions">${actions}</div></div>`;
  }).join('');

  let inviteArea = '';
  if (syncState.invite) {
    const inv = syncState.invite;
    const addresses = inv.addresses.map(a => `<code>${syncEsc(a)}</code>`).join(' ');
    inviteArea = `<div class="sync-invite"><div class="sync-qr" aria-label="配对二维码">${inv.qrSvg}</div><div class="sync-invite-info"><h4>用另一台设备扫码或粘贴邀请串</h4><p>约 ${Math.ceil(inv.expiresInSecs)} 秒后失效</p><p class="sync-addresses">${addresses}</p><div class="sync-actions-row">${button('copy-invite', syncIcon('copy') + ' 复制邀请串', 'sm secondary')}${button('cancel-invite', '停止邀请', 'sm ghost')}</div></div></div>`;
  }
  const busy = syncState.busy ? 'disabled' : '';
  const online = syncState.pending.length;
  const inviteSection = `<section class="sync-card sync-invite-card ${syncState.invite ? 'is-wide' : ''}"><div class="sync-card-head"><div><div class="sync-card-title"><h3>邀请另一台设备</h3>${syncHelp('一次性邀请约 120 秒后失效，仅在专用或家庭网络使用。配对后自动合并账户、任务与笔记；资料文件只同步名称。')}</div></div></div>${inviteArea || `<div class="sync-actions-row">${button('start-invite', syncIcon('plus') + ' 生成配对二维码', 'primary', busy)}</div>`}</section>`;
  const joinSection = `<section class="sync-card sync-join-card ${syncState.invite ? 'is-wide' : ''}"><div class="sync-card-head"><div><div class="sync-card-title"><h3>加入另一台设备的邀请</h3>${syncHelp('粘贴对方屏幕上的邀请串，或使用相机扫码；两端需连接同一个 Wi‑Fi 或热点。')}</div></div></div><textarea id="sync-invite-code" class="sync-input sync-code-input" rows="3" spellcheck="false" autocomplete="off" placeholder="keynest://pair/2/…" aria-label="配对邀请串">${syncEsc(syncState.receiveCode)}</textarea><div class="sync-actions-row sync-join-actions">${button('pair-code', syncIcon('link') + ' 发送配对请求', 'primary', busy)}${button('paste-code', syncIcon('copy') + ' 粘贴邀请串', 'secondary', busy)}${button('scan-qr', syncIcon('globe') + ' 相机扫码', 'secondary')}</div></section>`;
  const pendingSection = pendingRows ? `<section class="sync-card sync-pending-wrap" aria-label="待确认的设备"><div class="sync-card-head"><div><h3>新设备正在请求配对</h3></div><span class="sync-count warn">${online} 台待确认</span></div>${pendingRows}</section>` : '';
  const message = (syncState.error ? `<div class="sync-message error" role="alert">${syncIcon('alert')}<span>${syncEsc(syncState.error)}</span></div>` : '') + (syncState.statusMessage ? `<div class="sync-message" role="status">${syncIcon('check')}<span>${syncEsc(syncState.statusMessage)}</span></div>` : '');
  const manual = `<div class="sync-manual"><div class="sync-manual-label"><label for="sync-manual-target">手动连接地址</label>${syncHelp('对方可能显示多个网卡地址；若超时，请换用同一 Wi‑Fi 的地址。')}</div><div class="sync-manual-row"><input id="sync-manual-target" class="sync-input" type="text" inputmode="decimal" spellcheck="false" placeholder="192.168.1.10:45678" value="${syncEsc(syncState.manualTarget)}" aria-label="手动同步地址" />${button('sync-manual', '连接', 'secondary', busy)}</div></div>`;
  const pairedSection = `<section class="sync-card"><div class="sync-card-head"><div><div class="sync-card-title"><h3>已配对设备</h3>${syncHelp('确认对方在线并连接同一个 Wi‑Fi 后点「立即同步」。首次配对后即可合并账户、任务与笔记。')}</div></div><span class="sync-count">${paired.length} 台</span></div>${peers || '<p class="sync-empty">暂无已配对设备</p>'}${manual}</section>`;

  root.innerHTML = [
    `<div class="sync-heading"><div class="sync-heading-main"><div class="sync-title-row"><h2>设备同步</h2><span class="sync-tag">${syncIcon('shield')}仅局域网</span><button type="button" class="sync-refresh" data-sync-action="refresh" title="刷新状态与配对邀请" aria-label="刷新设备同步">${syncIcon('refresh')}<span>刷新</span></button></div><p class="sync-sub">不经过云端，仅在局域网内直接同步。</p></div>${close}</div>`,
    '<div class="sync-body">',
    message,
    `<section class="sync-card sync-device-card"><div class="sync-device-row"><div class="sync-card-head"><div><div class="sync-card-title"><h3>这台设备</h3>${syncHelp('设备名会显示在已配对设备中，修改后自动保存。')}</div></div></div><input id="sync-device-name" class="sync-input sync-device-name" type="text" maxlength="40" value="${syncEsc(v.deviceName)}" placeholder="例如：客厅电脑" aria-label="设备名称" /><div class="sync-meta"><span>${online ? online + ' 台新设备等待确认' : (paired.length ? '已配对 ' + paired.length + ' 台设备' : '尚未配对其他设备')}</span><span>${v.listening ? '局域网监听已启动' : '局域网监听未启动'}</span></div></div></section>`,
    pendingSection,
    `<div class="sync-grid">${inviteSection}${joinSection}</div>`,
    pairedSection,
    `<p class="sync-footnote">${syncIcon('shield')}<span>Noise 双向认证 · 端到端加密</span>${syncHelp('同一 Wi‑Fi 本身不视为可信；配对密钥只保存在加密保险库中。')}</p>`,
    '</div>'
  ].join('\n');
}

async function syncRefresh(message) {
  if (!window.__TAURI__) return;
  try {
    syncState.view = await syncInvoke('sync_status');
    syncState.pending = syncState.view.peers.filter(p => p.online);
    // The backend is authoritative: after a device sends a pairing request the
    // one-time invite is consumed, even if this JS copy still held it. Keeping
    // stale invite state would make "close" look like it should cancel pairing.
    if (syncState.view.listening) {
      try { syncState.invite = (await syncInvoke('sync_invite')) || null; } catch { syncState.invite = null; }
    } else {
      syncState.invite = null;
    }
    if (syncState.confirmRemove && !syncState.pending.some(p => p.deviceId === syncState.confirmRemove) && !syncState.view.peers.some(p => p.deviceId === syncState.confirmRemove && !p.online)) syncState.confirmRemove = null;
    if (message !== undefined) syncState.statusMessage = message;
    syncState.error = '';
  } catch (e) { syncState.error = typeof e === 'string' ? e : (e?.message || String(e)); }
  syncRender();
}

async function syncOpen() {
  const root = document.getElementById('sync-panel');
  if (!root) return;
  root.style.display = 'flex';
  root.setAttribute('aria-hidden', 'false');
  document.body.classList.add('sync-open');
  syncState.invite = null; syncState.statusMessage = ''; syncState.error = ''; syncState.confirmRemove = null;
  await syncRefresh();
  clearInterval(syncState.timer);
  syncState.timer = setInterval(async () => {
    if (!syncPanelOpen()) { clearInterval(syncState.timer); return; }
    try {
      const view = await syncInvoke('sync_status'); const changed = JSON.stringify(view) !== JSON.stringify(syncState.view);
      if (changed) { syncState.view = view; syncState.pending = view.peers.filter(p => p.online); syncRender(); }
      if (syncState.invite && syncState.invite.expiresInSecs > 0) { syncState.invite.expiresInSecs = Math.max(0, syncState.invite.expiresInSecs - 2); if (syncState.invite.expiresInSecs === 0) { syncState.invite = null; syncRefresh('邀请已过期，请重新生成'); } else { const n = root.querySelector('.sync-invite-info p'); if (n) n.textContent = n.textContent.replace(/约 \d+ 秒/, `约 ${Math.ceil(syncState.invite.expiresInSecs)} 秒`); } }
    } catch {}
  }, 2000);
}

function syncClose() {
  const root = document.getElementById('sync-panel');
  if (!root) return;
  root.style.display = 'none'; root.setAttribute('aria-hidden', 'true'); document.body.classList.remove('sync-open');
  clearInterval(syncState.timer); syncState.timer = null;
  if (syncState.invite) { window.__TAURI__?.core?.invoke('sync_cancel_invite').catch(() => {}); }
  syncState.invite = null; syncState.confirmRemove = null;
}

async function syncAction(action, el) {
  if (action === 'close') { syncClose(); return; }
  if (action === 'refresh') { try { const inv = await syncInvoke('sync_invite'); syncState.invite = inv; await syncRefresh(); } catch (e) { syncState.error = String(e); syncRender(); } return; }
  if (action === 'start-invite') {
    syncState.busy = true; syncState.error = ''; syncRender();
    try { const name = document.getElementById('sync-device-name')?.value?.trim() || '我的设备'; syncState.invite = await syncInvoke('sync_start_invite', { name }); await syncRefresh('邀请已生成；另一台设备配对后请在这里确认'); }
    catch (e) { syncState.error = typeof e === 'string' ? e : (e?.message || String(e)); } finally { syncState.busy = false; syncRender(); }
    return;
  }
  if (action === 'cancel-invite') { try { await syncInvoke('sync_cancel_invite'); } catch {} syncState.invite = null; await syncRefresh('已停止邀请'); return; }
  if (action === 'copy-invite') { if (syncState.invite) { try { await window.__TAURI__.clipboardManager.writeText(syncState.invite.code); syncState.statusMessage = '邀请串已复制'; syncRender(); } catch { syncState.error = '无法复制邀请串，请手动选择'; syncRender(); } } return; }
  if (action === 'scan-qr') {
    try {
      const core = window.__TAURI__.core;
      syncState.error = ''; syncRender();
      const permission = await core.invoke('plugin:barcode-scanner|check_permissions');
      if (!permission || permission.camera !== 'granted') {
        const asked = await core.invoke('plugin:barcode-scanner|request_permissions');
        if (!asked || asked.camera !== 'granted') { syncState.error = '相机权限未授予。请在系统设置中允许牢坚果使用相机，或直接粘贴对方的邀请串。'; syncRender(); return; }
      }
      const scanned = await core.invoke('plugin:barcode-scanner|scan', { formats: ['QR_CODE'], windowed: false });
      if (scanned && scanned.content) { syncState.receiveCode = scanned.content; syncState.statusMessage = '已识别二维码，点击「发送配对请求」继续'; syncRender(); }
    } catch (e) { syncState.error = '无法打开相机扫码：' + (e?.message || String(e)) + '。可以改用复制或粘贴邀请串。'; syncRender(); }
    return;
  }
  if (action === 'pair-code') {
    const code = (document.getElementById('sync-invite-code')?.value || '').trim(); syncState.receiveCode = code;
    if (!code) { syncState.error = '请先粘贴对方的配对邀请串'; syncRender(); return; }
    syncState.busy = true; syncState.error = ''; syncRender();
    try { const out = await syncInvoke('sync_pair', { code }); syncState.receiveCode = ''; await syncRefresh(out.message); syncState.busy = false; syncRender(); await syncReloadVault(); }
    catch (e) { syncState.error = typeof e === 'string' ? e : (e?.message || String(e)); syncState.busy = false; syncRender(); }
    return;
  }
  if (action === 'paste-code') { try { const text = await window.__TAURI__.clipboardManager.readText(); if (text) { syncState.receiveCode = text; syncRender(); } } catch { syncState.error = '无法读取剪贴板，请直接粘贴到输入框'; syncRender(); } return; }
  if (action === 'accept' || action === 'reject') {
    try { if (action === 'accept') await syncInvoke('sync_accept_pending', { deviceId: el.dataset.id }); else await syncInvoke('sync_reject_pending', { deviceId: el.dataset.id }); syncState.invite = null; await syncRefresh(action === 'accept' ? '已确认新设备，等待对方下次同步' : '已拒绝配对请求'); } catch (e) { syncState.error = typeof e === 'string' ? e : String(e); syncRender(); } return;
  }
  if (action === 'remove-peer') { syncState.confirmRemove = el.dataset.id; syncRender(); return; }
  if (action === 'cancel-remove-peer') { syncState.confirmRemove = null; syncRender(); return; }
  if (action === 'confirm-remove-peer') {
    try { await syncInvoke('sync_remove_peer', { deviceId: el.dataset.id }); syncState.confirmRemove = null; await syncRefresh('已移除设备配对'); }
    catch (e) { syncState.error = typeof e === 'string' ? e : String(e); syncRender(); }
    return;
  }
  if (action === 'sync-peer' || action === 'sync-manual') {
    let target = action === 'sync-peer' ? (syncState.view.peers.find(p => p.deviceId === el.dataset.id)?.address || '') : (document.getElementById('sync-manual-target')?.value || '').trim();
    if (action === 'sync-peer' && !target) {
      syncState.manualTarget = ''; syncState.error = '这台设备还没有记录同步地址。请在下方填写对方显示的地址后点「连接」。'; syncRender();
      document.getElementById('sync-manual-target')?.focus();
      return;
    }
    if (!target) { syncState.error = '请输入对方的同步地址，例如 192.168.1.10:45678'; syncRender(); return; }
    syncState.manualTarget = target; syncState.busy = true; syncState.error = ''; syncRender();
    try { const out = await syncInvoke('sync_now', { target, deviceId: action === 'sync-peer' ? el.dataset.id : null }); await syncRefresh(out.message); syncState.busy = false; syncRender(); await syncReloadVault(); }
    catch (e) { syncState.error = typeof e === 'string' ? e : (e?.message || String(e)); syncState.busy = false; syncRender(); }
    return;
  }
}

document.addEventListener('click', e => {
  const el = e.target.closest('[data-sync-action]');
  if (el) { e.preventDefault(); void syncAction(el.dataset.syncAction, el); }
});
document.addEventListener('input', e => { if (e.target.id === 'sync-invite-code') syncState.receiveCode = e.target.value; else if (e.target.id === 'sync-manual-target') syncState.manualTarget = e.target.value; });
document.addEventListener('change', async e => {
  if (e.target.id === 'sync-device-name') { try { await syncInvoke('sync_device_name', { name: e.target.value }); await syncRefresh('设备名称已保存'); } catch (err) { syncState.error = typeof err === 'string' ? err : String(err); syncRender(); } }
});
if (window.__TAURI__?.event?.listen) {
  window.__TAURI__.event.listen('sync-event', ev => {
    const p = ev.payload || {};
    if (p.kind === 'pairPending') { window.__keynestSync.onPending(p); return; }
    if (p.kind === 'sync') {
      // A peer may push records while this app is in the background of the
      // dialog. Always reread the encrypted vault so the visible list matches.
      if (syncPanelOpen()) syncRefresh(p.message || '');
      void syncReloadVault();
      return;
    }
    if (!syncPanelOpen()) { return; }
    if (p.kind === 'peerAccepted') syncRefresh(p.message || '');
    else if (p.kind === 'expired' || p.kind === 'stopped') { syncState.invite = null; syncRefresh(p.message || ''); }
  }).catch(() => {});
  window.__TAURI__.event.listen('vault-locked', () => { syncState.invite = null; syncState.receiveCode = ''; syncState.busy = false; syncState.view = null; syncState.statusMessage = ''; syncState.error = ''; syncState.confirmRemove = null; if (syncPanelOpen()) { syncClose(); } }).catch(() => {});
}
// Narrow UI bridge for app.js command routing and native events.
window.__keynestSync = {
  open: () => syncOpen(),
  close: () => syncClose(),
  isOpen: () => syncPanelOpen(),
  onPending: (event) => { if (event?.kind === 'pairPending') { syncRefresh('有新的配对请求，请确认'); if (!syncPanelOpen()) toast('新的设备同步请求：打开“设备同步”确认或拒绝', 'warn'); } },
};
async function syncReloadVault() {
  if (typeof window.__keynestSyncReload === 'function') await window.__keynestSyncReload();
}
