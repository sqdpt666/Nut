// 应用内在线升级界面。与 src/update.rs 的 update_status / update_check / update_install 配套：
// 检查 GitHub Releases 清单 → 用户确认 → 下载（后端自动验签）→ 安装 → 重启。
// 所有来自更新清单的文本（版本说明、错误信息）都先转义再写入 DOM。
const updateInvoke = window.__TAURI__?.core?.invoke;
const updateListen = window.__TAURI__?.event?.listen;

const UPDATE_BUSY = ['checking', 'preparing', 'downloading', 'verifying', 'installing', 'restarting'];
const UPDATE_BADGE = {
  idle: ['未检查', 'update'],
  checking: ['检查中', 'update busy'],
  available: ['发现新版本', 'on'],
  preparing: ['更新中', 'update busy'],
  downloading: ['更新中', 'update busy'],
  verifying: ['更新中', 'update busy'],
  installing: ['更新中', 'update busy'],
  restarting: ['更新中', 'update busy'],
  upToDate: ['已是最新', 'on'],
  error: ['更新未完成', 'warn'],
};

let updateStatus = null;
let updateReady = false;
let updatePending = false;

const updateEsc = (text) => String(text ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const updateHelp = (text, label = '说明') => `<button type="button" class="help-tip" data-help="${updateEsc(text)}" aria-label="${updateEsc(label)}">?</button>`;
const updateIcon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
const updateBytes = (n) => {
  n = Math.max(0, Number(n) || 0);
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
};
const updateWhen = (unixSeconds) => {
  const ms = Number(unixSeconds) * 1000;
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try { return new Intl.DateTimeFormat('zh-CN', {year:'numeric', month:'2-digit', day:'2-digit'}).format(new Date(ms)); } catch { return ''; }
};
const updateIsBusy = () => UPDATE_BUSY.includes(updateStatus?.phase);
const updateVersionLabel = (version) => 'v' + String(version || '').replace(/^v/i, '');

function updateCheckButton(label = '检查更新', kind = 'primary') {
  return `<button type="button" class="btn ${kind} sm" data-update-action="check">${updateIcon('refresh')}<span>${updateEsc(label)}</span></button>`;
}
function updateInstallButton(label, version) {
  return `<button type="button" class="btn primary sm" data-update-action="install" data-version="${updateEsc(version || '')}">${updateIcon('refresh')}<span>${updateEsc(label)}</span></button>`;
}

function updateBody(s) {
  const version = s.version ? updateVersionLabel(s.version) : '';
  const current = updateVersionLabel(s.currentVersion || '0.0.0');
  switch (s.phase) {
    case 'checking':
      return `<div class="update-card"><div class="update-state"><span class="update-spinner" aria-hidden="true"></span><div><strong>正在检查更新…</strong><small>读取 GitHub Releases 最新版本</small></div></div></div>`;
    case 'available': {
      const notes = s.notes ? `<div class="update-notes" tabindex="0" role="region" aria-label="更新说明">${updateEsc(s.notes)}</div>` : '';
      const when = updateWhen(s.publishedAt);
      return `<div class="update-card is-available">
        <div class="update-version"><strong>发现新版本 ${updateEsc(version)}</strong><small>当前 ${updateEsc(current)}${when ? ` · 发布于 ${updateEsc(when)}` : ''}</small></div>
        ${notes}
        <p class="update-notice">${updateIcon('info')}<span>下载后校验签名并安装，应用会重启一次。</span></p>
        <div class="update-actions">${updateInstallButton('下载并安装更新', s.version)}${updateCheckButton('重新检查', 'secondary')}</div>
      </div>`;
    }
    case 'preparing':
      return `<div class="update-card"><div class="update-state" role="status"><span class="update-spinner" aria-hidden="true"></span><div><strong>正在确认更新版本…</strong><small>核对更新清单与版本号</small></div></div></div>`;
    case 'downloading': {
      const downloaded = Math.max(0, Number(s.downloaded) || 0);
      const total = Number(s.total) > 0 ? Number(s.total) : 0;
      const pct = total ? Math.max(0, Math.min(100, Math.round(downloaded / total * 100))) : 0;
      const amount = total ? `${updateBytes(downloaded)} / ${updateBytes(total)}` : `已下载 ${updateBytes(downloaded)}`;
      const bar = total
        ? `<div class="update-progress" role="progressbar" aria-label="更新包下载进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><i style="width:${pct}%"></i></div><span class="update-sub">${updateEsc(amount)}</span>`
        : `<div class="update-progress indeterminate" role="progressbar" aria-label="更新包下载进度"><i></i></div><span class="update-sub">${updateEsc(amount)} · 服务器未提供安装包总大小</span>`;
      return `<div class="update-card is-progress" role="status">
        <div class="update-progress-head"><strong>正在下载 ${updateEsc(version)}</strong><span>${total ? updateEsc(pct + '%') : ''}</span></div>
        ${bar}
        <p class="update-notice">${updateIcon('info')}<span>下载完成后校验签名，不通过不会安装。</span></p>
      </div>`;
    }
    case 'verifying':
      return `<div class="update-card"><div class="update-state" role="status"><span class="update-spinner" aria-hidden="true"></span><div><strong>正在校验更新包…</strong><small>minisign 验签与版本核对</small></div></div></div>`;
    case 'installing':
      return `<div class="update-card"><div class="update-state" role="status"><span class="update-spinner" aria-hidden="true"></span><div><strong>签名校验通过，正在安装 ${updateEsc(version)}…</strong><small>安装完成后自动重启，请勿手动关闭</small></div></div></div>`;
    case 'restarting':
      return `<div class="update-card"><div class="update-state" role="status"><span class="update-spinner" aria-hidden="true"></span><div><strong>安装完成，正在重启应用…</strong></div></div></div>`;
    case 'upToDate':
      return `<div class="update-card">
        <div class="update-state"><span aria-hidden="true">${updateIcon('check')}</span><div><strong>当前已是最新版本 ${updateEsc(current)}</strong></div></div>
        <div class="update-actions">${updateCheckButton('重新检查', 'secondary')}</div>
      </div>`;
    case 'error': {
      const fromCheck = !s.failedStage || s.failedStage === 'check';
      const title = fromCheck ? '检查更新失败'
        : s.failedStage === 'prepare' ? '获取更新信息失败'
        : s.failedStage === 'verify' ? '更新包校验失败'
        : s.failedStage === 'install' ? '安装更新失败'
        : '下载更新失败';
      const retry = !fromCheck && s.version ? updateInstallButton('重试下载并安装', s.version) : updateCheckButton('重新检查', 'primary');
      const secondary = !fromCheck && s.version ? updateCheckButton('重新检查', 'secondary') : '';
      return `<div class="update-card is-error" role="alert">
        <div class="update-error-head">${updateIcon('alert')}<div><strong>${updateEsc(title)}</strong><small>${updateEsc(s.error || '更新未完成，请稍后重试')}</small></div></div>
        <div class="update-actions">${retry}${secondary}</div>
      </div>`;
    }
    default:
      return `<div class="update-card">
        <div class="update-line"><strong>当前版本 ${updateEsc(current)}</strong><span class="update-hint">仅手动联网检查</span></div>
        <div class="update-actions">${updateCheckButton('检查更新', 'primary')}</div>
      </div>`;
  }
}

function updateInner() {
  const s = updateStatus;
  let [badgeText, badgeClass] = s ? (UPDATE_BADGE[s.phase] || UPDATE_BADGE.idle) : ['读取中', 'update busy'];
  if (s?.phase === 'error') {
    const checkFailed = !s.failedStage || s.failedStage === 'check';
    [badgeText, badgeClass] = [checkFailed ? '检查失败' : '更新未完成', 'warn'];
  }
  const body = (updateReady && s)
    ? updateBody(s)
    : `<div class="update-card"><div class="update-state"><span class="update-spinner" aria-hidden="true"></span><div><strong>正在读取版本信息…</strong></div></div></div>`;
  return `<div class="settings-head">
      <span class="settings-icon update-icon">${updateIcon('refresh')}</span>
      <div><div class="settings-title-row"><h3>关于与更新</h3>${updateHelp('检查 GitHub Releases 上的正式版；确认后下载、校验签名、安装并重启。仅手动操作时联网。')}</div></div>
      <span class="settings-badge ${badgeClass}">${updateEsc(badgeText)}</span>
    </div>
    ${body}
    <p class="settings-footnote update-foot">${updateIcon('shield')}<span>minisign 签名校验通过后才会安装</span></p>`;
}

/** 设置对话框渲染时调用：返回「关于与更新」分区；移动端或已确认不支持时返回空串。 */
function updateSection() {
  if (updateStatus && updateStatus.supported === false) return '';
  return `<section class="settings-section update-section" id="update-section" aria-label="关于与更新">${updateInner()}</section>`;
}

function updatePaint() {
  const el = document.getElementById('update-section');
  if (!el) return;
  if (updateStatus && updateStatus.supported === false) { el.remove(); return; }
  // 只替换分区内部，保持设置面板的滚动位置与焦点所在的其他控件不动。
  el.innerHTML = updateInner();
}

function setUpdateStatus(next) {
  if (!next || typeof next !== 'object') return;
  updateStatus = next;
  updateReady = true;
  updatePaint();
}

async function updateCheck() {
  if (!updateInvoke || updateIsBusy() || updatePending) return;
  updatePending = true;
  try {
    const result = await updateInvoke('update_check');
    if (result) setUpdateStatus(result);
  } catch (err) {
    // 后端失败前已经广播 error 状态；若事件还没到达，这里兜底展示。
    if (updateStatus?.phase !== 'error' && !updateIsBusy()) {
      setUpdateStatus({ ...(updateStatus || { supported: true, currentVersion: '' }), phase:'error', failedStage:'check', version:null, notes:null, error: typeof err === 'string' ? err : (err?.message || '检查更新失败，请稍后重试') });
    }
  } finally {
    updatePending = false;
  }
}

async function updateInstall(version) {
  if (!updateInvoke || !version || updateIsBusy() || updatePending) return;
  updatePending = true;
  try {
    await updateInvoke('update_install', { version });
  } catch (err) {
    // Windows 上安装器启动后进程会退出，IPC 可能因此断开；只有非进行中阶段才当作失败展示。
    if (updateStatus?.phase !== 'error' && !updateIsBusy()) {
      setUpdateStatus({ ...(updateStatus || { supported: true, currentVersion: '' }), phase:'error', failedStage: updateStatus?.version ? 'install' : 'check', error: typeof err === 'string' ? err : (err?.message || '安装更新失败，请稍后重试') });
    }
  } finally {
    updatePending = false;
  }
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-update-action]');
  if (!el || el.disabled) return;
  e.preventDefault();
  if (el.dataset.updateAction === 'check') void updateCheck();
  else if (el.dataset.updateAction === 'install') void updateInstall(el.dataset.version || '');
});

if (updateInvoke) {
  if (updateListen) updateListen('update-status', (ev) => { setUpdateStatus(ev.payload); }).catch(() => {});
  updateInvoke('update_status').then(setUpdateStatus).catch(() => {});
}

window.__keynestUpdate = { section: updateSection, check: updateCheck, install: updateInstall, paint: updatePaint, get status() { return updateStatus; } };
