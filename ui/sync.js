// 牢坚果 LAN sync panel. Runs inside the same embedded WebView as the vault UI.
// All encryption and merging is performed by the Rust core in src/sync.rs.

let syncState = { view: null, invite: null, pending: [], statusMessage: '', error: '', busy: false, manualTarget: '', receiveCode: '', revealedCode: false, nameEditing: false, timer: null };
function syncEsc(text) { return String(text ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function syncIcon(name) { return `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`; }
function syncFormatTime(ms) { return ms ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(Number(ms))).replaceAll('/', '-') : '尚未同步'; }
async function syncInvoke(name, args = {}) { return await window.__TAURI__.core.invoke(name, args); }
function syncPanelOpen() { const el = document.getElementById('sync-panel'); return Boolean(el && el.getAttribute('aria-hidden') === 'false'); }
function syncRender() {
  const root = document.getElementById('sync-panel');
  if (!root) return;
  const v = syncState.view;
  const button = (action, label, kind, attrs = '') => '<button type="button" class="btn ' + kind + '" data-sync-action="' + action + '" ' + attrs + '>' + label + '</button>';
  const close = '<button class="icon-btn" data-sync-action="close" type="button" aria-label="关闭设备同步">' + syncIcon('close') + '</button>';
  if (!v) { root.innerHTML = '<div class="sync-heading"><h2>设备同步</h2>' + close + '</div><div class="sync-body"><p class="muted">正在读取同步状态…</p></div>'; return; }
  const pendingRows = syncState.pending.map(p => '<div class="sync-pending"><div><strong>' + syncEsc(p.name) + '</strong><small>新设备请求配对</small></div><div class="row gap-8">' + button('accept','确认配对','sm soft','data-id="' + syncEsc(p.deviceId) + '"') + button('reject','拒绝','sm ghost','data-id="' + syncEsc(p.deviceId) + '"') + '</div></div>').join('');
  const paired = v.peers.filter(p => !p.online);
  const peers = paired.map(p => '<div class="sync-peer"><span class="sync-peer-dot"></span><div class="sync-peer-main"><strong>' + syncEsc(p.name) + '</strong><small>上次同步：' + syncFormatTime(p.lastSync) + '</small></div>' + button('sync-peer','同步','sm secondary','data-id="' + syncEsc(p.deviceId) + '"') + '<button type="button" class="icon-btn danger" data-sync-action="remove-peer" data-id="' + syncEsc(p.deviceId) + '" aria-label="移除设备 ' + syncEsc(p.name) + '" title="移除配对">' + syncIcon('trash') + '</button></div>').join('');
  let inviteArea = '';
  if (syncState.invite) {
    const inv = syncState.invite;
    const addresses = inv.addresses.map(a => '<code>' + syncEsc(a) + '</code>').join(' ');
    inviteArea = '<div class="sync-invite"><div class="sync-qr">' + inv.qrSvg + '</div><div class="sync-invite-info"><h4>用另一台设备的牢坚果扫码或粘贴邀请串</h4><p>一次性邀请在约 ' + Math.ceil(inv.expiresInSecs) + ' 秒后失效。请确认对方也连接同一个 Wi‑Fi。</p><p class="sync-addresses">' + addresses + '</p><div class="row gap-8">' + button('copy-invite', syncIcon('copy') + ' 复制邀请串', 'sm secondary') + button('cancel-invite', '停止邀请', 'sm ghost') + '</div></div></div>';
  }
  const busy = syncState.busy ? 'disabled' : '';
  const online = syncState.pending.length;
  const inviteSection = '<section class="sync-card"><div class="sync-card-head"><div><h3>邀请另一台设备</h3><small>适合电脑邀请手机或另一台电脑；对方必须已解锁</small></div></div>' + (inviteArea || '<div class="row gap-8 sync-actions-row">' + button('start-invite', syncIcon('plus') + ' 生成配对二维码', 'primary', busy) + '<span class="small muted">仅在专用/家庭网络使用</span></div>') + '</section>';
  const pendingSection = pendingRows ? '<section class="sync-card sync-pending-wrap"><h3>新设备正在请求</h3>' + pendingRows + '</section>' : '';
  const html = [
    '<div class="sync-heading"><div><div class="eyebrow">DEVICE SYNC · 仅局域网</div><h2>设备同步 <button type="button" class="link-inline" data-sync-action="refresh" title="刷新状态与配对邀请" aria-label="刷新设备同步">刷新</button></h2><p class="sync-sub">不经过云端，也不要求注册账号。只在保险库解锁且应用处于前台时同步。</p></div>' + close + '</div>',
    '<div class="sync-body">',
    '<section class="sync-card"><div class="sync-card-head"><div><h3>这台设备</h3><small>名称会显示在已配对设备中</small></div></div><input id="sync-device-name" class="sync-input" type="text" maxlength="40" value="' + syncEsc(v.deviceName) + '" aria-label="设备名称" /><div class="sync-meta"><span>' + (online ? online + ' 台新设备等待确认' : (paired.length ? '已配对 ' + paired.length + ' 台设备' : '尚未配对其他设备')) + '</span><span>' + (v.listening ? '局域网监听已启动' : '局域网监听未启动') + '</span></div></section>',
    inviteSection,
    pendingSection,
    '<section class="sync-card"><div class="sync-card-head"><div><h3>加入另一台设备的邀请</h3><small>粘贴对方显示的邀请串，两端连接同一个 Wi‑Fi/热点</small></div></div><textarea id="sync-invite-code" class="sync-input sync-code-input" rows="3" spellcheck="false" autocomplete="off" placeholder="keynest://pair/2/…" aria-label="配对邀请串">' + syncEsc(syncState.receiveCode) + '</textarea><div class="row gap-8 sync-actions-row">' + button('pair-code', syncIcon('link') + ' 发送配对请求', 'primary', busy) + button('paste-code', syncIcon('copy') + ' 从剪贴板粘贴', 'secondary', busy) + button('scan-qr', syncIcon('globe') + ' 相机扫码', 'secondary') + '</div></section>',
    '<section class="sync-card"><div class="sync-card-head"><div><h3>已配对设备</h3><small>' + (paired.length ? '确认对方在线、地址与当前 Wi‑Fi 一致后同步' : '配对后可在这里同步或移除设备') + '</small></div></div>' + (peers || '<p class="small muted sync-empty">还没有已配对设备。配对一次即可在各自改动的记录间合并同步。</p>') + '<div class="sync-manual"><label for="sync-manual-target">同步地址</label><div class="row gap-8"><input id="sync-manual-target" class="sync-input" type="text" inputmode="decimal" spellcheck="false" placeholder="192.168.1.10:45678" value="' + syncEsc(syncState.manualTarget) + '" aria-label="手动同步地址" />' + button('sync-manual', '连接', 'secondary', busy) + '</div><small>对方显示的地址可能包含多个网卡地址；若超时，请换用同一 Wi‑Fi 的地址。</small></div></section>',
    syncState.error ? '<div class="sync-message error" role="alert">' + syncEsc(syncState.error) + '</div>' : '',
    syncState.statusMessage ? '<div class="sync-message" role="status">' + syncEsc(syncState.statusMessage) + '</div>' : '',
    '<p class="sync-footnote">' + syncIcon('shield') + ' 使用 Noise 双向认证和端到端加密；同一 Wi‑Fi 本身不视为可信。配对密钥只保存在加密保险库中。</p>',
    '</div>'
  ].join('\n');
  root.innerHTML = html;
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
  syncState.invite = null; syncState.statusMessage = ''; syncState.error = '';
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
  syncState.invite = null;
}
async function syncAction(action, el) {
  if (action === 'close') { syncClose(); return; }
  if (action === 'rename') { syncState.nameEditing = true; document.getElementById('sync-device-name')?.focus(); return; }
  if (action === 'start-invite') {
    syncState.busy = true; syncState.error = ''; syncRender();
    try { const name = document.getElementById('sync-device-name')?.value?.trim() || '我的设备'; syncState.invite = await syncInvoke('sync_start_invite', { name }); await syncRefresh('邀请已生成；另一台设备配对后请在电脑上确认'); }
    catch (e) { syncState.error = typeof e === 'string' ? e : (e?.message || String(e)); } finally { syncState.busy = false; syncRender(); }
    return;
  }
  if (action === 'cancel-invite') { try { await syncInvoke('sync_cancel_invite'); } catch {} syncState.invite = null; await syncRefresh('已停止邀请'); return; }
  if (action === 'copy-invite') { if (syncState.invite) { try { await window.__TAURI__.clipboardManager.writeText(syncState.invite.code); syncState.statusMessage = '邀请串已复制'; syncRender(); } catch { syncState.error = '无法复制邀请串，请手动选择'; syncRender(); } } return; }
  if (action === 'refresh') { try { const inv = await syncInvoke('sync_invite'); syncState.invite = inv; await syncRefresh(); } catch (e) { syncState.error = String(e); syncRender(); } return; }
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
      if (scanned && scanned.content) { syncState.receiveCode = scanned.content; syncState.statusMessage = '已识别二维码，点击“配对并同步”继续'; syncRender(); }
    } catch (e) { syncState.error = '无法打开相机扫码：' + (e?.message || String(e)) + '。可以改用复制/粘贴邀请串。'; syncRender(); }
    return;
  }  if (action === 'pair-code') {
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
  if (action === 'remove-peer') { if (!confirm(`移除设备「${el.dataset.name}」的配对？丢失设备上的旧数据不会自动清除。`)) return; try { await syncInvoke('sync_remove_peer', { deviceId: el.dataset.id }); await syncRefresh('已移除设备配对'); } catch (e) { syncState.error = typeof e === 'string' ? e : String(e); syncRender(); } return; }
  if (action === 'sync-peer' || action === 'sync-manual') {
    let target = action === 'sync-peer' ? (syncState.view.peers.find(p => p.deviceId === el.dataset.id)?.address || '') : (document.getElementById('sync-manual-target')?.value || '').trim();
    if (action === 'sync-peer' && !target) { target = prompt('请输入对方打开的同步地址（IP:端口）') || ''; }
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
  window.__TAURI__.event.listen('vault-locked', () => { syncState.invite = null; syncState.receiveCode = ''; syncState.busy = false; syncState.view = null; syncState.statusMessage = ''; syncState.error = ''; if (syncPanelOpen()) { syncClose(); } }).catch(() => {});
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
