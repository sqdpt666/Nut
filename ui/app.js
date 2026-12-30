// 牢坚果 UI. Backend IPC and native clipboard are the only operating-system interfaces.
// 0.7.0 access model: opening the app needs no password by default. Password
// protection is opt-in with ONE master password; there is no access password
// and no per-record verification mode.
const { invoke } = window.__TAURI__.core;
window.__keynestSyncReload = async () => {
  if (!state.unlocked) return;
  try { const entries = await invoke('sync_entries'); syncUiReloadEntries(entries); }
  catch (e) { toast('已同步，但界面刷新失败：' + messageOf(e), 'warn'); }
  try { await window.__keynestWork?.reloadFromVault?.(); } catch {}
};

const $ = (selector, root = document) => root.querySelector(selector);
const icon = (name, cls = '') => `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
const esc = (text) => String(text ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const messageOf = e => typeof e === 'string' ? e : (e?.message || '操作未完成，请重试');
const chars = s => Array.from(s).length;
const fmtDate = (time) => Number.isFinite(Number(time)) ? new Intl.DateTimeFormat('zh-CN', {year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(Number(time))).replaceAll('/', '-') : '—';
const fmtWhen = (time) => {
  const ms = Number(time);
  if (!Number.isFinite(ms)) return '—';
  const d = new Date(ms), now = new Date();
  if (!Number.isFinite(d.getTime())) return '—';
  const pad = n => String(n).padStart(2, '0');
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(now) - day(d)) / 86400000);
  if (diff === 0) return `今天 ${hm}`;
  if (diff === 1) return `昨天 ${hm}`;
  if (d.getFullYear() === now.getFullYear()) return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const hostOf = text => {
  try {
    const q = /^[a-z][a-z\d+.-]*:/i.test(text) ? text : `https://${text}`;
    return new URL(q).hostname.replace(/^www\./,'') || '';
  } catch { return text.replace(/^[a-z]+:\/\//i, '').split(/[/?#]/)[0]; }
};
const avatarTone = (name) => {
  const letter = Array.from(name.trim())[0] || '·';
  return {tone: `a${[...name].reduce((n, c) => n + c.codePointAt(0), 0) % 6}`, letter: /[a-z\d]/i.test(letter) ? letter.toUpperCase() : letter};
};
const avatar = (account, size = '') => {
  const { tone, letter } = avatarTone(account || '账户');
  return `<span class="avatar ${tone} ${size}" aria-hidden="true">${esc(letter)}</span>`;
};
const maybeLink = (text) => {
  const q = text.trim();
  if (!q) return esc(text);
  const uri = /^https?:\/\//i.test(q) ? q : (/^[\p{L}\p{N}\-.]+(?::\d+)?(?:\/|$)/u.test(q) ? `https://${q}` : '');
  if (!uri) return esc(text);
  try {
    const url = new URL(uri);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return esc(text);
    return `<a href="#" class="record-link" data-action="open-site" data-href="${esc(url.href)}" title="在系统默认浏览器中打开">${esc(text)}</a>`;
  } catch { return esc(text); }
};
const icons = { copy:'复制', view:'查看', edit:'编辑', delete:'删除', warning:'警示', close:'关闭', lock:'锁定', unlock:'解锁', refresh:'刷新', next:'继续', plus:'新建', settings:'设置' };
const button = (label, {action, kind = 'secondary', icon: glyph, title = label, disabled = false, extra = '', type = 'button'} = {}) =>
  `<button type="${type}" class="btn ${kind} ${extra}" ${action ? `data-action="${action}"` : ''} title="${esc(title)}" ${disabled ? 'disabled' : ''}>${glyph ? icon(glyph) : ''}<span>${esc(label)}</span></button>`;
const iconButton = (glyph, label, action, extra = '') =>
  `<button type="button" class="icon-btn ${extra}" data-action="${action}" title="${esc(label)}" aria-label="${esc(label)}">${icon(glyph)}</button>`;
const helpTip = (text, label = '说明') => `<button type="button" class="help-tip" data-help="${esc(text)}" aria-label="${esc(label)}">?</button>`;
const banner = (message, kind = 'error') => `<div class="${kind === 'error' ? 'error-banner' : `info-banner ${kind}`}" role="${kind === 'error' ? 'alert' : 'status'}">${icon(kind === 'error' ? 'alert' : 'info')}<span>${esc(message)}</span></div>`;
const brand = (light = false) => `<span class="brand ${light ? 'brand-light' : 'brand-symbol'}"><span class="brand-mark">${icon('nut')}</span><span>牢坚果</span></span>`;
const passwords = options => {
  const toggle = options.toggle === false ? '' : `<button type="button" class="icon-btn" data-action="toggle-pass" aria-label="显示密码" aria-pressed="false" title="显示密码">${icon('eye')}</button>`;
  return `<div class="input-wrap ${options.prefix ? 'has-prefix' : ''} ${options.toggle === false ? 'plain-input' : ''}">${options.prefix ? `<span class="leading-icon">${icon(options.prefix)}</span>` : ''}<input type="${options.type || 'password'}" id="${options.id}" name="${options.name || options.id}" ${options.value != null && options.value !== '' ? `value="${esc(options.value)}"` : ''} autocomplete="${options.autocomplete || 'off'}" spellcheck="false" autocapitalize="off" placeholder="${esc(options.placeholder || '')}" aria-label="${esc(options.label || options.placeholder || '')}" ${options.minlength ? `minlength="${options.minlength}"` : ''} ${options.maxlength ? `maxlength="${options.maxlength}"` : ''} ${options.disabled ? 'disabled' : ''} ${options.extra || ''} />${toggle}</div>`;
};
const field = (label, id, {value = '', placeholder = '', type = 'text', required = false, remove = false, hint = '', max = null, extra = '', prefix = null} = {}) =>
  `<div class="field"><label for="${id}">${esc(label)}${required ? '<span class="required" aria-label="必填">必填</span>' : ''}</label><div class="input-wrap ${prefix ? 'has-prefix' : ''}">${prefix ? `<span class="leading-icon">${icon(prefix)}</span>` : ''}<input id="${id}" name="${id}" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" autocapitalize="off" spellcheck="false" ${remove ? 'data-remove' : ''} ${max ? `maxlength="${max}"` : ''} ${required ? 'required' : ''} ${extra} /></div>${hint ? `<span class="hint">${esc(hint)}</span>` : ''}</div>`;
const stepInput = value => `<div class="input-wrap"><input type="number" id="random-length" aria-label="密码长度" value="${value}" min="8" max="128" /><button type="button" class="step-down" data-action="length-down" aria-label="减少一位长度">−</button><button type="button" class="step-up" data-action="length-up" aria-label="增加一位长度">+</button></div>`;

const PAGE_META = {
  accounts: { label: '账户管理', glyph: 'user', desc: '密码 · 网址 · 备注' },
  tasks: { label: '任务管理', glyph: 'task', desc: '四象限待办' },
  notes: { label: '笔记管理', glyph: 'notes', desc: '资料与网址' },
};
const normalizePage = page => (Object.hasOwn(PAGE_META, page) ? page : 'accounts');
const WIDGET_LAYERS = {
  desktop: { label: '贴在桌面', glyph: 'monitor', desc: '桌面层 · 会被窗口覆盖' },
  top: { label: '置顶最上层', glyph: 'pin', desc: '悬浮层 · 始终在最前' },
};
const normalizeWidgetLayer = layer => (layer === 'top' ? 'top' : 'desktop');
const EXIT_MODES = {
  direct: { label: '直接退出', glyph: 'power', desc: '关闭窗口后结束应用' },
  tray: { label: '最小化托盘', glyph: 'tray', desc: '隐藏主窗口，在托盘继续运行' },
};
const normalizeExitMode = mode => (mode === 'tray' ? 'tray' : 'direct');
const normalizeHints = hints => ({ masterHint: hints?.masterHint || '' });

let state;
let runId = 0;
let dialog = null;
let generator = null;
let exitPrompt = null;
let toastCounter = 0;
let autoUnlockAttempt = null;
let lockEpoch = 0;
let pendingAndroidLock = null;
const SIDEBAR_PREF = 'keynest.sidebarCollapsed';

function freshState() {
  let collapsed = false;
  try { collapsed = localStorage.getItem(SIDEBAR_PREF) === '1'; } catch {}
  return {
    view:'loading', version:'', path:'', initialized:false, unlocked:false, recoveryPending:false, passwordProtected:false, schema:null, defaultPage:'accounts', lastPage:null, widgetLayer:'desktop', exitMode:'direct', askOnExit:true, exitSaving:false, widgets:[], sidebarCollapsed:collapsed,
    entries:[], search:'', selectedId:null, draft:null, savedKey:'', saving:false, editingId:null, passwordVisible:false, detailError:'', mobileDetail:false,
    authError:'', attempt:0, busy:false,
    patterns:[],
    hints:normalizeHints(null), unlockHintRevealed:false,
    pendingRecord:null,
  };
}
state = freshState();

function setActivePage(page) {
  if (page === 'accounts' || page === 'tasks' || page === 'notes') state.lastPage = page;
}
window.__keynestWorkPageChanged = page => setActivePage(page);
window.__keynestWorkClosed = () => setActivePage('accounts');

function toast(message, kind = 'success') {
  const root = $('#toast-root');
  // One quiet status line at a time: newest feedback replaces the previous one.
  root.replaceChildren();
  const node = document.createElement('div');
  node.className = `toast ${kind}`;
  node.dataset.toast = String(++toastCounter);
  node.innerHTML = `${icon(kind === 'success' ? 'check' : 'alert')}<span>${esc(message)}</span>`;
  root.append(node);
  setTimeout(() => { if (node.isConnected) node.remove(); }, kind === 'error' ? 5600 : 3000);
}
window.toast = toast;

const cli = async (name, args = {}) => {
  let timeout;
  const deadline = new Promise((_, reject) => { timeout = setTimeout(() => reject('操作等待超时，请稍后重试'), 30000); });
  try { return await Promise.race([invoke(name, args), deadline]); }
  finally { clearTimeout(timeout); }
};

function draftFor(entry) { return {account:entry.account, password:entry.password, url:entry.url, notes:entry.notes, hint:entry.hint || ''}; }
function normalized(draft) { return {account:draft.account.trim(), password:draft.password, url:draft.url.trim(), notes:draft.notes.trim().replace(/\r\n/g,'\n'), hint:String(draft.hint || '').trim()}; }
function draftKey(draft) { return JSON.stringify(normalized(draft)); }
function isDirty() { return Boolean(state.draft && draftKey(state.draft) !== state.savedKey); }
const selectedSummary = () => state.entries.find(e => e.id === state.selectedId) || null;
const selected = () => selectedSummary();
function applySidebarState() {
  document.body.classList.toggle('sidebar-collapsed', Boolean(state.sidebarCollapsed));
  const btn = $('.side-toggle');
  if (btn) {
    const label = state.sidebarCollapsed ? '展开侧栏' : '收起侧栏';
    btn.title = label; btn.setAttribute('aria-label', label); btn.setAttribute('aria-expanded', String(!state.sidebarCollapsed));
  }
}

function closeGenerator() {
  const hadTarget = Boolean(generator?.target);
  generator = null;
  if (state.view === 'vault' && hadTarget) {
    state.passwordVisible = false;
    render();
  } else {
    renderOverlay();
  }
}
function tryCloseGenerator() {
  if (!generator) return;
  const candidate = generator.target === 'edit' ? $('#edit-password') : null;
  if (state.view === 'vault' && generator.target && candidate && candidate.value !== generator.initialValue) {
    dialog = {type:'discard-generator'}; renderOverlay(); return;
  }
  const hadTarget = Boolean(generator.target);
  clearGenerator();
  if (state.view === 'vault' && hadTarget) {
    state.passwordVisible = false;
    render();
    $('#edit-password')?.focus();
    return;
  }
  renderOverlay();
}
function clearGenerator() {
  const value = generator?.preview?.password;
  if (generator && value) { generator.preview.password = ''; generator.preview.strength = null; }
  generator = null;
}
function closeSpecificDialog() {
  const old = dialog;
  dialog = null;
  if (old && typeof old === 'object' && Array.isArray(old.vals)) old.vals.fill('');
  renderOverlay();
}
function attemptLeave(action) {
  if (isDirty()) { dialog = {type:'discard', leave:action}; renderOverlay(); return; }
  runLeave(action);
}
async function revokeSensitiveView() {
  state.passwordVisible = false;
  state.editingId = null;
  state.detailError = '';
  if (!state.unlocked) {
    state.entries = [];
    state.draft = null; state.savedKey = '';
    state.selectedId = null;
    dialog = null; clearGenerator();
  }
  render();
}

// ---------- bootstrap & session ----------
async function getStatus() {
  const info = await cli('bootstrap');
  state.version = info.version; state.path = info.vault.path;
  state.initialized = Boolean(info.vault.initialized);
  state.recoveryPending = Boolean(info.vault.recoveryPending);
  state.schema = info.vault.schema ?? null;
  state.passwordProtected = Boolean(info.passwordProtected);
  state.defaultPage = normalizePage(info.defaultPage);
  state.widgetLayer = normalizeWidgetLayer(info.widgetLayer);
  state.exitMode = normalizeExitMode(info.exitMode);
  state.askOnExit = info.askOnExit !== false;
  state.widgets = Array.isArray(info.widgets) ? info.widgets : [];
  state.unlocked = state.initialized && Boolean(info.vault.unlocked);
  state.hints = normalizeHints(info.vault.hints);
  state.unlockHintRevealed = false;
  if (!state.initialized) state.view = 'create';
  else if (state.unlocked) state.view = 'vault';
  else if (state.passwordProtected) state.view = 'unlock';
  else state.view = 'loading';
}
async function refreshHints() {
  try {
    const info = await cli('bootstrap');
    state.hints = normalizeHints(info.vault.hints);
    state.passwordProtected = Boolean(info.passwordProtected);
    if (info.vault.path) state.path = info.vault.path;
    return state.hints;
  } catch { return state.hints; }
}
async function startup() {
  try {
    await getStatus();
    if (state.initialized && !state.passwordProtected && !state.unlocked) { await autoUnlock('startup'); return; }
    if (state.view === 'vault') {
      // Reloading the webview while the backend vault is already unlocked must
      // still repopulate the account list before rendering the shell.
      try { state.entries = await cli('sync_entries'); } catch (e) { state.detailError = messageOf(e); }
      enterVaultData(); render(); afterVaultReady(); return;
    }
  } catch (e) { state.view = 'fatal'; state.initialized = false; state.detailError = messageOf(e); }
  render();
}
startup();

function enterVaultData() {
  state.passwordVisible = false;
  state.selectedId = state.entries[0]?.id || null;
  state.mobileDetail = false; state.busy = false; state.unlockHintRevealed = false;
  state.search = ''; state.authError = ''; state.draft = null; state.savedKey = ''; state.detailError = ''; state.editingId = null;
}
function afterVaultReady() {
  void refreshPatterns();
  if (state.pendingRecord) { const pending = state.pendingRecord; state.pendingRecord = null; void openRecordInApp(pending); return; }
  void openDefaultPage();
}
async function openDefaultPage() {
  if (!state.unlocked) return;
  try {
    const page = state.lastPage || state.defaultPage;
    if (page === 'tasks' || page === 'notes') {
      await window.__keynestWork?.open(page);
    } else {
      if (window.__keynestWork?.isOpen?.()) {
        window.__keynestWork.close();
        if (window.__keynestWork?.isOpen?.()) return;
      }
      setActivePage('accounts');
    }
  } catch {}
}

// Passwordless vaults unlock silently with the device token wrapped into the
// vault's local slot. Manual locks and automatic locks both recover this way.
async function autoUnlock(source = 'resume') {
  if (state.passwordProtected || state.unlocked || !state.initialized) return false;
  if (autoUnlockAttempt) return await autoUnlockAttempt;
  const epoch = lockEpoch;
  state.view = 'loading'; state.busy = false; state.authError = '';
  render();
  const attempt = (async () => {
    try {
      const reply = await cli('unlock_passwordless');
      if (epoch !== lockEpoch || state.passwordProtected) {
        try { await cli('lock_vault'); } catch {}
        if (!state.passwordProtected && document.hasFocus() && !state.unlocked && state.view === 'loading') {
          setTimeout(() => { if (!state.passwordProtected && document.hasFocus() && !state.unlocked && state.view === 'loading') void tryAutoResume(); }, 60);
        }
        return false;
      }
      state.unlocked = true; state.initialized = true;
      state.path = reply.path; state.entries = reply.entries || [];
      enterVaultData();
      state.view = 'vault';
      pendingAndroidLock = null;
      render();
      if (source === 'resume') toast('已恢复会话');
      afterVaultReady();
      return true;
    } catch (e) {
      if (epoch !== lockEpoch) return false;
      state.unlocked = false; state.entries = []; state.busy = false;
      state.draft = null; state.savedKey = ''; state.selectedId = null; state.editingId = null; state.passwordVisible = false;
      state.detailError = ''; state.search = ''; state.patterns = []; state.unlockHintRevealed = false;
      dialog = null; clearGenerator(); window.__keynestWork?.handleLocked?.(); syncUiDismissOnLock();
      if (state.schema !== null && state.schema !== 7) {
        // A legacy password-protected vault whose old 免密 token failed still
        // has password slots: offer the password fallback and migrate.
        state.passwordProtected = true; state.view = 'unlock';
        state.authError = '本机免密凭证已失效，请输入你原先使用的密码解锁；升级后只需保留一个主密码。';
      } else {
        state.view = 'token-lost';
        state.detailError = messageOf(e);
      }
      render();
      return false;
    }
  })();
  autoUnlockAttempt = attempt;
  try { return await attempt; } finally { if (autoUnlockAttempt === attempt) autoUnlockAttempt = null; }
}
async function tryAutoResume() {
  if (state.passwordProtected || state.unlocked || !state.initialized || state.view !== 'loading') return false;
  if (pendingAndroidLock) {
    const pending = pendingAndroidLock;
    try { await pending; } catch {}
    if (pendingAndroidLock === pending) pendingAndroidLock = null;
    if (state.passwordProtected || state.unlocked || state.view !== 'loading') return false;
  }
  return await autoUnlock('resume');
}

async function submitAuth() {
  if (state.busy || (state.view !== 'create' && state.view !== 'unlock')) return;
  const mode = state.view, attempt = state.attempt;
  if (mode === 'create') {
    state.busy = true; state.authError = ''; render();
    try {
      const reply = await cli('initialize_vault');
      state.unlocked = true; state.initialized = true; state.passwordProtected = false; state.schema = 7;
      state.path = reply.path; state.entries = reply.entries || [];
      enterVaultData();
      state.view = 'vault'; state.busy = false;
      pendingAndroidLock = null;
      render();
    toast('保险库已创建 · 默认无需密码');
      afterVaultReady();
      if (state.defaultPage === 'accounts') $('#search')?.focus();
    } catch (e) {
      state.busy = false;
      if (state.view === 'create' && state.attempt === attempt) { state.authError = messageOf(e); render(); }
    }
    return;
  }
  const input = $('#unlock-password');
  if (!input || !input.value) { showAuthError('请输入主密码后再继续'); input?.focus(); return; }
  const password = input.value;
  state.busy = true; state.authError = ''; render();
  try {
    const reply = await cli('unlock_vault', { password });
    state.unlocked = true; state.initialized = true; state.passwordProtected = true;
    state.path = reply.path; state.entries = reply.entries || [];
    enterVaultData();
    state.view = 'vault'; state.busy = false;
    pendingAndroidLock = null;
    render();
    toast('已解锁');
    afterVaultReady();
  } catch (e) {
    state.busy = false;
    if (state.view === 'unlock' && state.attempt === attempt) {
      state.authError = messageOf(e); render();
      $('#unlock-password')?.focus();
    }
  }
}
function showAuthError(message) {
  state.authError = message;
  const node = $('#auth-error'); if (node) { node.innerHTML = banner(message); node.hidden = false; }
}

async function refreshStatus() {
  const info = await cli('bootstrap');
  state.initialized = Boolean(info.vault.initialized); state.unlocked = Boolean(info.vault.unlocked);
  state.passwordProtected = Boolean(info.passwordProtected); state.path = info.vault.path;
  state.hints = normalizeHints(info.vault.hints);
  if (!state.unlocked) await revokeSensitiveView();
  return info;
}

async function lockNow(requireSaved = true) {
  if (state.busy || !state.passwordProtected) return;
  if (requireSaved && isDirty()) { state.detailError = '当前有未保存的修改，请先保存或撤销修改再锁定。'; renderDetailState(); return; }
  if (dialog && isDirty()) { dialog = null; renderOverlay(); }
  lockEpoch++;
  pendingAndroidLock = null;
  state.busy = true;
  try {
    await cli('lock_vault');
    window.__keynestWork?.handleLocked?.();
    state.unlocked = false; state.view = 'unlock'; state.authError = ''; state.busy = false;
    state.patterns = []; state.unlockHintRevealed = false;
    dialog = null; clearGenerator();
    await revokeSensitiveView(); $('#unlock-password')?.focus();
    toast('已锁定', 'warn');
  } catch (e) { state.busy = false; toast(messageOf(e), 'error'); render(); }
}

async function refreshPatterns() {
  if (!state.unlocked) { state.patterns = []; return; }
  try { state.patterns = await cli('patterns_list'); } catch { state.patterns = []; }
  if (generator?.tab === 'pattern') renderOverlay();
}

function openVaultDialog(type, data = {}) {
  if (state.busy) return;
  dialog = {type, ...data}; renderOverlay();
  const first = $('.modal-backdrop input:not([disabled]), .modal-backdrop select'); first?.focus();
}

// ---------- auth page ----------
function authPage() {
  const isCreate = state.view === 'create';
  const pathButton = (label) => `${state.path ? `<button type="button" class="path-button" data-action="choose-path" ${state.busy ? 'disabled' : ''} title="${esc(state.path)}">${icon('folder')}<span>${label}</span><span class="path">${esc(state.path)}</span></button>` : ''}`;
  const left = isCreate
    ? `<div class="hero"><h1>把密码、任务和笔记，<br/>收进<span class="hero-em">自己的巢。</span></h1></div>`
    : `<div class="hero"><h1>钥匙只有一把，<br/>回来只需<span class="hero-em">一个主密码。</span></h1></div>`;
  const right = isCreate
    ? `<div class="auth-top"><div class="step-label"><i class="current"></i><span>新建保险库</span></div><span class="status-tag">${icon('lock')}本机离线</span></div>
      <div class="auth-title-row"><h2>创建你的保险库</h2>${helpTip('无需设置密码，创建后自动进入。共用电脑可在「设置 → 访问保护」中开启主密码。')}</div>
      <form class="auth-form" id="auth-form" novalidate autocomplete="off">
        <div class="create-points" aria-label="默认特性">
          <div class="create-point"><span class="create-point-icon">${icon('unlock')}</span><strong>无需密码</strong></div>
          <div class="create-point"><span class="create-point-icon">${icon('shield')}</span><strong>本机加密</strong></div>
          <div class="create-point"><span class="create-point-icon">${icon('key')}</span><strong>可加主密码</strong></div>
        </div>
        <div id="auth-error" role="alert" ${!state.authError ? 'hidden' : ''}>${state.authError ? banner(state.authError) : ''}</div>
        ${button(state.busy ? '正在创建…' : '创建并开始使用', {type:'submit',kind:'primary',icon:'next',extra:'full auth-actions',disabled:state.busy})}
      </form>
      ${pathButton('保存位置')}`
    : `<div class="auth-top"><div class="step-label"><i></i><i class="current"></i><span>解锁保险库</span></div><span class="status-tag">${icon('lock')}本机离线</span></div>
      <div class="auth-title-row"><h2>欢迎回来</h2>${helpTip('一个主密码解锁全部内容；明文仅在解锁期间驻留内存，忘记主密码无法找回。')}</div>
      <form class="auth-form" id="auth-form" novalidate autocomplete="off">
        <div class="field"><label for="unlock-password">主密码</label>${passwords({id:'unlock-password',placeholder:'输入主密码',autocomplete:'off',label:'主密码',extra:'autofocus'})}</div>
        ${state.hints.masterHint ? `<div class="auth-hint-control"><button type="button" class="link auth-hint-toggle" id="unlock-hint-toggle" data-action="toggle-unlock-hint" aria-expanded="${state.unlockHintRevealed}" aria-controls="unlock-hint-slot">${icon(state.unlockHintRevealed ? 'eye-off' : 'key')}<span>${state.unlockHintRevealed ? '隐藏密码提示' : '查看主密码提示'}</span></button><div id="unlock-hint-slot">${state.unlockHintRevealed ? hintPanelHtml(state.hints.masterHint) : ''}</div></div>` : ''}
        <div id="auth-error" role="alert" ${!state.authError ? 'hidden' : ''}>${state.authError ? banner(state.authError) : ''}</div>
        ${button(state.busy ? '正在解锁…' : '解锁保险库', {type:'submit',kind:'primary',icon:'unlock',extra:'full auth-actions',disabled:state.busy})}
      </form>
      ${state.recoveryPending ? `<div class="banner-standalone">${banner('上次写入尚未完成。恢复上一版，或选择其他保险库文件。','warn')}</div>
        <div class="row gap-8"><button type="button" class="btn secondary sm" data-action="recover-vault">${icon('refresh')}恢复上一版</button><button type="button" class="btn ghost sm" data-action="choose-path">${icon('folder')}选择其他文件</button></div>` : pathButton('数据文件')}`;
  return `<main class="auth-frame ${isCreate ? 'auth-create' : 'auth-unlock'}">
    <section class="auth-brand" aria-label="牢坚果">
      <div class="auth-brand-top">${brand(true)}${left}</div>
      <div class="brand-foot"><div class="secure-line">${icon('shield')}<span>本机离线 · 自主掌控</span></div></div>
    </section>
    <section class="auth-panel"><div class="auth-inner">
      <div class="auth-mobile-brand">${brand(false)}</div>
      ${right}
      <div class="auth-foot"><span>${icon('shield')}AES-256-GCM</span><span class="dot"></span><span>不连接云端</span><span class="dot"></span><span>牢坚果 ${esc(state.version)}</span></div>
    </div></section>
  </main>`;
}
function hintPanelHtml(hint) {
  return `<div class="unlock-hint-panel" role="status"><strong>主密码提示</strong><p>${esc(hint)}</p><small>明文提示 · 仅作回忆线索，不能解锁</small></div>`;
}
function paintHintToggle(buttonId, slotId, hint, expanded) {
  const buttonEl = $('#' + buttonId), slot = $('#' + slotId);
  if (!buttonEl || !slot || !hint) return;
  buttonEl.setAttribute('aria-expanded', String(expanded));
  buttonEl.innerHTML = `${icon(expanded ? 'eye-off' : 'key')}<span>${expanded ? '隐藏密码提示' : '查看主密码提示'}</span>`;
  slot.innerHTML = expanded ? hintPanelHtml(hint) : '';
}
function toggleUnlockHint() {
  const hint = state.hints.masterHint; if (!hint) return;
  state.unlockHintRevealed = !state.unlockHintRevealed;
  paintHintToggle('unlock-hint-toggle', 'unlock-hint-slot', hint, state.unlockHintRevealed);
}
function renderTokenLost() {
  return `<main class="auth-frame token-lost"><section class="token-lost-card" role="alert">
    <span class="token-lost-art">${icon('lock')}</span>
    <h1>无法自动打开保险库</h1>
    <p class="token-lost-detail">${esc(state.detailError || '本机随机凭证缺失或已失效。')}</p>
    <p>这个保险库没有开启主密码保护。可恢复本机设置后重试，或选择其他保险库文件。</p>
    <div class="token-lost-actions">
      ${button('重试', {action:'retry-start', icon:'refresh', kind:'primary'})}
      ${button('选择其他保险库文件', {action:'choose-path', icon:'folder', kind:'secondary'})}
    </div>
    <p class="token-lost-tip">${icon('info')}<span>建议开启主密码保护。</span></p>
  </section></main>`;
}

function navButton(text, glyph, action, extra = '', count = null) {
  const current = extra.split(/\s+/).includes('current') ? ' aria-current="page"' : '';
  return `<button type="button" class="nav-item ${extra}" data-action="${action}" title="${esc(text)}"${current}>${icon(glyph)}<span class="nav-label">${esc(text)}</span>${count === null ? '' : `<span class="nav-count" aria-label="${count} 项">${count}</span>`}</button>`;
}
function sideGuide() {
  if (state.passwordProtected) {
    return `<div class="side-guide is-protected"><button type="button" class="side-guide-link" data-action="open-access" title="管理访问保护"><span class="side-guide-icon">${icon('shield')}</span><span class="side-guide-copy"><strong>主密码保护中</strong><small>管理访问保护</small></span>${icon('chevron', 'side-guide-go')}</button></div>`;
  }
  return `<div class="side-guide is-open"><button type="button" class="side-guide-link" data-action="open-access" title="开启主密码保护"><span class="side-guide-icon">${icon('unlock')}</span><span class="side-guide-copy"><strong>打开无需密码</strong><small>开启主密码保护</small></span>${icon('chevron', 'side-guide-go')}</button></div>`;
}
function shell(inner = '', single = false) {
  return `<div class="shell ${single ? 'shell-single' : ''}">
    <aside class="sidebar">
      <div class="side-top">
        <div class="side-topline">${brand(true)}<button type="button" class="side-toggle" data-action="toggle-sidebar" title="${state.sidebarCollapsed ? '展开侧栏' : '收起侧栏'}" aria-label="${state.sidebarCollapsed ? '展开侧栏' : '收起侧栏'}" aria-expanded="${!state.sidebarCollapsed}">${icon('chevron')}</button></div>
        <nav class="side-nav" aria-label="保险库导航">
          <div class="side-lab">工作台</div>
          ${navButton('账户管理', 'user', 'focus-list', 'current nav-accounts', state.view === 'vault' ? state.entries.length : null)}
          ${navButton('任务管理', 'task', 'open-work-tasks')}
          ${navButton('笔记管理', 'notes', 'open-work-notes')}
        </nav>
        ${sideGuide()}
      </div>
      <nav class="side-bottom" aria-label="工具与设置">
        ${navButton('生成密码', 'wand', 'open-generator')}
        ${navButton('设备同步', 'globe', 'open-sync', 'nav-sync', null)}
        ${navButton('设置', 'settings', 'open-access')}
        ${state.passwordProtected ? navButton('立即锁定', 'lock', 'lock-vault', 'side-lock', null) : ''}
      </nav>
    </aside>
    ${inner}
  </div>`;
}

// ---------- accounts ----------
function visibleEntries() {
  const q = state.search.trim().toLocaleLowerCase();
  if (!q) return state.entries;
  return state.entries.filter(entry => [entry.account, entry.url, hostOf(entry.url)].some(s => s.toLocaleLowerCase().includes(q)));
}
function listCard(entry) {
  const host = hostOf(entry.url);
  const selected = entry.id === state.selectedId && !state.editingId;
  return `<div class="card-wrap">
    <button type="button" data-action="select-entry" data-id="${esc(entry.id)}" class="card ${selected ? 'selected' : ''}" aria-pressed="${selected}" title="${esc(entry.account)}">
      ${avatar(entry.account)}
      <span class="card-body"><span class="card-name">${esc(entry.account)}</span><span class="card-host">${esc(host || '未填写网址')}</span></span>
    </button>
    <button type="button" class="card-quick" data-action="quick-copy-password" data-id="${esc(entry.id)}" title="复制密码" aria-label="复制「${esc(entry.account)}」的密码">${icon('copy')}</button>
  </div>`;
}
function listPane(entries) {
  const query = state.search.trim();
  return `<section class="list-pane" aria-label="账户管理">
    <div class="list-top">
      <div class="list-title"><div class="list-heading"><h1>账户管理</h1><span class="list-count">${state.entries.length ? (query ? `${entries.length} 项匹配` : `${state.entries.length} 个账户`) : '从这里开始'}</span></div>${button('新建账户',{action:'new-entry',icon:'plus',kind:'primary sm',extra:'list-new',title:'新建账户（Ctrl+N）'})}</div>
      <div class="searchbox">${icon('search')}<input id="search" type="search" autocomplete="off" spellcheck="false" placeholder="搜索账户或网站" aria-label="搜索账户或网站" aria-keyshortcuts="Control+K" maxlength="256" value="${esc(state.search)}" />${state.search ? `<button type="button" class="icon-btn clear-search" data-action="clear-search" aria-label="清空搜索" title="清空搜索">${icon('close')}</button>` : '<kbd class="search-kbd" aria-hidden="true">Ctrl K</kbd>'}</div>
    </div>
    <div class="list-scroll">
      ${entries.length ? `${entries.map(listCard).join('')}` :
        `<div class="list-empty"><span class="empty-symbol">${icon(query ? 'search' : 'key')}</span><h3>${query ? '没有找到匹配的账户' : '还没有账户记录'}</h3><p>${query ? '换个关键词试试。' : '添加第一个账户，把登录信息收好。'}</p>${query ? button('清空搜索',{action:'clear-search',icon:'close',kind:'secondary sm'}) : button('新建账户',{action:'new-entry',icon:'plus',kind:'primary sm'})}</div>`}
    </div>
    <div class="list-bottom">${icon('lock')}<span>AES-256 加密存储</span></div>
  </section>`;
}
function detailEmpty() {
  const any = state.entries.length > 0;
  return `<div class="detail-empty">
    <div class="welcome-art" aria-hidden="true"><span class="halo"></span><div class="main-art">${icon('lock')}</div><span class="art-chip key">${icon('key')}</span><span class="art-chip link">${icon('globe')}</span></div>
    <div class="welcome-copy"><h2>${any ? '选择一个账户' : '还没有账户'}</h2></div>
    ${!any ? button('新建账户', {action:'new-entry',icon:'plus',kind:'primary',extra:'welcome-button'}) : ''}
  </div>`;
}
function detailMessage() {
  const el = $('#detail-message');
  if (!el || !state.draft) return;
  if (state.detailError) { el.className='detail-message'; el.innerHTML=`${icon('alert')}<span>${esc(state.detailError)}</span>`; return; }
  const dirty = isDirty();
  el.className = `detail-message ${dirty ? 'dirty' : ''}`;
  const editing = Boolean(state.editingId);
  el.innerHTML = dirty ? `${icon('edit')}<span>有未保存的修改</span>` : (!editing && state.savedKey) ? `${icon('check')}<span>已加密保存</span>` : '';
}
function renderDetailState() {
  const el = $('#detail-state');
  if (!el) return;
  const edit = state.editingId === (selected()?.id || 'new');
  const dirty = isDirty();
  const fresh = state.editingId === 'new';
  el.className = `detail-save-state ${dirty ? 'dirty' : ''}`;
  el.innerHTML = state.saving ? `${icon('refresh','spin')}<span class="state-label">正在加密保存…</span>` : dirty ? '<span class="unsaved-dot"></span><span class="state-label">修改尚未保存</span>' : edit ? (fresh ? `${icon('edit')}<span class="state-label">填写后保存</span>` : `${icon('shield')}<span class="state-label">已加密保存</span>`) : `${icon('shield')}<span class="state-label">保险库已解锁</span>`;
  const save = $('#detail-pane [data-action="save-entry"]');
  if (save) save.disabled = state.saving || !dirty;
  if (!state.detailError) {
    const errorBox = $('#detail-error');
    if (errorBox) { errorBox.hidden = true; errorBox.innerHTML = ''; }
  }
  detailMessage();
}
function renderDetail() {
  const el = $('#detail-pane'); if (!el) return;
  const summary = selectedSummary();
  const mode = state.editingId === (summary?.id || 'new') && state.draft ? 'edit' : summary ? 'view' : 'empty';
  el.innerHTML = `<header class="detail-top"><button type="button" class="icon-btn mobile-back" data-action="mobile-back" aria-label="返回账户列表" title="返回账户列表">${icon('back')}</button><div class="detail-breadcrumb"><span>我的保险库</span><span class="slash">/</span><span class="current">${mode === 'edit' ? state.editingId === 'new' ? '新建账户' : '编辑账户' : mode === 'view' ? '账户详情' : '概览'}</span></div><div class="detail-save-state" id="detail-state"></div></header>
    ${mode === 'edit' ? editPane() : mode === 'view' ? viewPane(summary) : detailEmpty()}`;
  renderDetailState();
}
function viewPane(entry) {
  const external = entry.url && maybeLink(entry.url) !== esc(entry.url);
  return `<article class="detail-content">
    <div class="record-head">${avatar(entry.account,'xl')}<div class="record-heading"><div class="record-title-row"><h2 class="record-title not-account" title="${esc(entry.account)}">${esc(entry.account)}</h2><button type="button" class="icon-btn record-copy" data-action="copy-account" title="复制账户" aria-label="复制账户">${icon('copy')}</button></div><p class="record-subtitle">${esc(hostOf(entry.url) || '未填写登录网址')}</p></div>
      <div class="record-menu">${button('编辑', {action:'edit-entry',icon:'edit',kind:'secondary sm',title:'编辑账户、密码、提示、网址和备注'})}${button('删除', {action:'delete-entry',icon:'trash',kind:'danger-outline sm'})}</div>
    </div>
    ${state.detailError ? `<div class="banner-standalone">${banner(state.detailError)}</div>` : ''}
    <section class="secret-card ${state.passwordVisible ? '' : 'hide-secret'}" aria-label="账户密码">
      <div class="secret-card-label">${icon('key')}<span>密码</span>${state.passwordVisible ? '<span class="mask-badge">已显示</span>' : '<span class="mask-badge">默认遮挡</span>'}</div>
      <div class="secret-value-area"><div class="secret-value ${state.passwordVisible ? '' : 'masked'}" id="saved-password" ${state.passwordVisible ? 'role="text"' : 'aria-label="密码已遮挡"'}>${state.passwordVisible ? esc(entry.password) : '•'.repeat(12)}</div>
        <div class="secret-actions">${button('复制', {action:'copy-entry-password',icon:'copy',kind: state.passwordVisible ? 'sm' : 'primary sm',extra:'copy-now',title:state.passwordVisible ? '复制密码' : '复制密码（保持遮挡）'})}${state.passwordVisible ? button('隐藏', {action:'reveal-password',icon:'eye-off',kind:'sm'}) : button('查看', {action:'reveal-password',icon:'eye',kind:'sm',title:'查看密码',extra:'reveal-now'})}</div>
      </div>
    </section>
    <div class="secret-below"><button type="button" class="gen-link" data-action="generate-for-edit">${icon('wand')}<span class="long-label">重新生成密码</span><span class="short-label">重设密码</span></button></div>
    <section class="record-panel account-info" aria-label="账户信息">
      <div class="info-row">
        <div class="info-label">${icon('globe')}<span>登录网址</span></div>
        <div class="info-value info-url">${entry.url ? `<span class="info-url-text">${external ? maybeLink(entry.url) : esc(entry.url)}</span><span class="info-actions">${external ? `<button type="button" class="icon-btn" data-action="open-site" data-href="${esc(entry.url)}" title="在浏览器中打开" aria-label="在浏览器中打开">${icon('external')}</button>` : ''}<button type="button" class="icon-btn" data-action="copy-url" title="复制网址" aria-label="复制网址">${icon('copy')}</button></span>` : '<span class="info-empty">未填写</span>'}</div>
      </div>
      <div class="info-row account-hint-panel">
        <div class="info-label">${icon('key')}<span>密码提示</span>${helpTip('提示加密保存，仅在解锁后可见。')}</div>
        <div class="info-value">${entry.hint ? esc(entry.hint) : '<span class="info-empty">暂未填写</span>'}</div>
      </div>
      <div class="info-row">
        <div class="info-label">${icon('notes')}<span>备注</span></div>
        <div class="info-value notes-text">${entry.notes ? entry.notes.split(/\n/).map(maybeLink).join('<br/>') : '<span class="info-empty">暂未填写</span>'}</div>
      </div>
    </section>
    <div class="detail-footer"><span class="timestamp">创建于 ${fmtDate(entry.createdAt)}<br/>最近更新于 ${fmtDate(entry.updatedAt)}</span><div id="detail-message" class="detail-message"></div></div>
  </article>`;
}
function editPane() {
  const draft = state.draft, fresh = state.editingId === 'new';
  return `<form class="detail-content" id="entry-form" novalidate autocomplete="off">
    <div class="record-head">${avatar(draft.account || '账户','xl')}<div class="record-heading"><h2 class="record-title not-account">${fresh ? '新建账户' : '编辑账户'}</h2></div></div>
    <div id="detail-error" ${!state.detailError ? 'hidden' : ''}>${state.detailError ? banner(state.detailError) : ''}</div>
    <div class="record-panel entry-panel">
      <div class="fields-grid">
        <div class="field span-two"><label for="edit-account">账户 <span class="required">必填</span></label>${passwords({id:'edit-account',type:'text',value:draft.account,placeholder:'name@example.com 或用户名',autocomplete:'off',maxlength:256,prefix:'user',disabled:state.saving,toggle:false})}</div>
        <div class="field span-two"><div class="field-head"><label for="edit-password">密码 <span class="required">必填</span></label><div class="field-tools">${button('规律生成',{action:'generate-for-edit',icon:'wand',kind:'soft sm'})}${button('随机生成',{action:'quick-random',icon:'dice',kind:'secondary sm',title:'立即生成 20 位随机强密码并填入'})}</div></div>
          ${passwords({id:'edit-password',type:state.passwordVisible ? 'text' : 'password',value:draft.password,placeholder:'输入或生成密码',autocomplete:'new-password',maxlength:128,prefix:'key',disabled:state.saving})}
        </div>
        <div class="field"><label for="edit-url">网址 <span class="hint">选填</span></label>${passwords({id:'edit-url',type:'text',value:draft.url,placeholder:'https://example.com',prefix:'globe',autocomplete:'url',maxlength:2048,disabled:state.saving,toggle:false})}</div>
        <div class="field"><label for="edit-hint">账户密码提示 <span class="hint">选填 · 加密同步</span></label><input id="edit-hint" type="text" value="${esc(draft.hint || '')}" maxlength="80" autocomplete="off" spellcheck="false" placeholder="网站首字母 + 纪念日" ${state.saving ? 'disabled' : ''} /></div>
        <div class="field span-two"><label for="edit-notes">备注 <span class="hint">选填</span></label><textarea id="edit-notes" rows="4" maxlength="10000" placeholder="恢复邮箱、账号用途、到期提醒…" ${state.saving ? 'disabled' : ''}>${esc(draft.notes)}</textarea></div>
      </div>
    </div>
    <div class="detail-footer"><div id="detail-message" class="detail-message"></div>
      <div class="action-group">${button('取消',{action:'cancel-edit',kind:'ghost',disabled:state.saving})}${button(state.saving ? '保存中…' : fresh ? '保存并查看' : '保存修改',{action:'save-entry',kind:'primary',icon:'check',disabled:state.saving || !isDirty()})}</div>
    </div>
  </form>`;
}
function renderVault() {
  document.body.classList.toggle('mobile-detail', Boolean(state.mobileDetail));
  $('#app').innerHTML = shell(`${listPane(visibleEntries())}<section class="detail-pane" id="detail-pane" aria-label="账户详情"></section>`);
  renderDetail();
}
function renderError() {
  if (state.view === 'loading') return `<div class="loading"><span class="lock-orbit">${icon('nut')}</span><p>正在准备你的保险库…</p></div>`;
  if (state.view === 'fatal') return `<div class="loading"><div class="fatal-panel">${banner(state.detailError)}${button('重试',{action:'retry-start',icon:'refresh',kind:'secondary',disabled:state.busy})}</div></div>`;
  if (state.view === 'token-lost') return renderTokenLost();
  return authPage();
}
function render() {
  applySidebarState();
  document.body.classList.toggle('mobile-detail', Boolean(state.view === 'vault' && state.unlocked && state.mobileDetail));
  const root = $('#app'); const current = document.activeElement;
  const focus = state.view !== 'vault' && current?.id ? {id:current.id, name:current.name, start:current.selectionStart, end:current.selectionEnd} : null;
  root.setAttribute('aria-busy', String(state.view === 'loading' || state.busy));
  if (state.view === 'vault') renderVault(); else root.innerHTML = renderError();
  if (focus) {
    const el = document.getElementById(focus.id);
    if (el && el.name === focus.name) { el.focus(); if (focus.start != null && typeof focus.start === 'number') { try { el.setSelectionRange(focus.start, focus.end); } catch {} } }
  }
  renderOverlay();
}

// ---------- dialogs ----------
function modalHead(glyph, title) {
  return `<div class="dialog-head"><span class="dialog-head-icon">${glyph && glyph.length <= 12 && /^[a-z-]+$/.test(glyph) ? icon(glyph) : glyph}</span><span class="dialog-heading"><h2 id="dialog-title">${title}</h2></span><button type="button" class="icon-btn" data-action="close-dialog" aria-label="关闭对话框">${icon('close')}</button></div>`;
}
function defaultPageOptions() {
  return Object.entries(PAGE_META).map(([key, meta]) => `<button type="button" class="page-choice ${state.defaultPage === key ? 'active' : ''}" data-action="set-default-page" data-page="${key}" aria-pressed="${state.defaultPage === key}"><span class="page-choice-icon">${icon(meta.glyph)}</span><span class="page-choice-body"><strong>${esc(meta.label)}</strong></span><span class="page-choice-check">${state.defaultPage === key ? icon('check') : ''}</span></button>`).join('');
}
function widgetLayerOptions() {
  return Object.entries(WIDGET_LAYERS).map(([key, meta]) => `<button type="button" class="layer-choice ${state.widgetLayer === key ? 'active' : ''}" data-action="set-widget-layer" data-layer="${key}" aria-pressed="${state.widgetLayer === key}"><span class="layer-choice-icon layer-diagram ${key}" aria-hidden="true"><i class="ld-win"></i><i class="ld-card"></i></span><span class="layer-choice-body"><strong>${esc(meta.label)}</strong><small>${esc(meta.desc)}</small></span><span class="layer-choice-check">${state.widgetLayer === key ? icon('check') : ''}</span></button>`).join('');
}
function exitModeOptions() {
  return Object.entries(EXIT_MODES).map(([key, meta]) => `<button type="button" class="layer-choice exit-choice ${state.exitMode === key ? 'active' : ''}" data-action="set-exit-mode" data-mode="${key}" aria-pressed="${state.exitMode === key}" ${state.exitSaving ? 'disabled' : ''}><span class="exit-choice-icon ${key}" aria-hidden="true">${icon(meta.glyph)}</span><span class="layer-choice-body"><strong>${esc(meta.label)}</strong><small>${esc(meta.desc)}</small></span><span class="layer-choice-check">${state.exitMode === key ? icon('check') : ''}</span></button>`).join('');
}
function passwordDialogFields(type, d) {
  const v = d.vals || [];
  if (type === 'enable-password') return `
    <div class="field"><label for="master-set">主密码 <span class="hint">至少 8 个字符</span></label>${passwords({id:'master-set',value:v[0],placeholder:'输入主密码',autocomplete:'new-password',maxlength:128,prefix:'key'})}</div>
    <div class="field"><label for="master-set-confirm">再次输入主密码</label>${passwords({id:'master-set-confirm',value:v[1],placeholder:'与上面输入一致',autocomplete:'new-password',maxlength:128})}</div>
    <div class="field"><label for="master-set-hint">密码提示 <span class="hint">选填 · 解锁前可见</span></label><input id="master-set-hint" type="text" maxlength="80" autocomplete="off" spellcheck="false" value="${esc(v[2] || '')}" placeholder="不要写密码本身" /></div>`;
  if (type === 'change-master') return `
    <div class="field"><label for="master-current">当前主密码</label>${passwords({id:'master-current',value:v[0],placeholder:'验证当前主密码',autocomplete:'current-password',maxlength:128})}</div>
    <div class="field"><label for="master-next">新主密码</label>${passwords({id:'master-next',value:v[1],placeholder:'8–128 个字符',autocomplete:'new-password',maxlength:128,prefix:'key'})}</div>
    <div class="field"><label for="master-confirm">再次输入新主密码</label>${passwords({id:'master-confirm',value:v[2],placeholder:'与新主密码一致',autocomplete:'new-password',maxlength:128})}</div>`;
  if (type === 'disable-password') return `
    <div class="field"><label for="disable-current">当前主密码 <span class="required">必填</span></label>${passwords({id:'disable-current',value:v[0],placeholder:'输入当前主密码',autocomplete:'current-password',maxlength:128})}</div>`;
  if (type === 'hint') return `
    <div class="field"><label for="hint-current">当前主密码 <span class="required">必填</span></label>${passwords({id:'hint-current',value:v[0],placeholder:'输入当前主密码',autocomplete:'current-password',maxlength:128})}</div>
    <div class="field"><label for="hint-value">主密码提示 <span class="hint">选填 · 留空即清除</span></label><input id="hint-value" type="text" maxlength="80" autocomplete="off" spellcheck="false" value="${esc(v[1] ?? state.hints.masterHint)}" placeholder="不要写密码本身" /></div>
    <div class="info-banner warn">${icon('info')}<span>提示以明文保存 · 请勿填写密码本身</span></div>`;
  return '';
}
function pinnedWidgetsSection() {
  const pinned = Array.isArray(dialog?.pinned) ? dialog.pinned : [];
  const rows = pinned.map(item => {
    const task = item.kind === 'task';
    const title = item.title || (task ? '未命名任务' : '未命名笔记');
    return `<div class="pinned-row">
      <span class="pinned-kind">${icon(task ? 'task' : 'notes')}</span>
      <span class="pinned-copy"><strong title="${esc(title)}">${esc(title)}</strong><small>${task ? '桌面任务卡' : '桌面便签'} · ${item.layer === 'top' ? '置顶最上层' : '贴在桌面'}</small></span>
      <button type="button" class="btn ghost sm pinned-remove" data-action="unpin-widget" data-kind="${task ? 'task' : 'note'}" data-id="${esc(item.id)}" title="从桌面移出，记录仍保留">${icon('close')}<span>移出</span></button>
    </div>`;
  }).join('');
  return `<section class="settings-section pinned-section" aria-label="桌面挂件">
    <div class="settings-head"><span class="settings-icon pinned-icon">${icon('pin')}</span><div><div class="settings-title-row"><h3>桌面挂件</h3>${helpTip('已固定在桌面的任务与笔记。任务共用一张任务卡，笔记各是一张便签；在这里可以把它们从桌面移出，记录本身会保留。')}</div></div><span class="settings-badge ${pinned.length ? 'on' : ''}">${pinned.length ? `已固定 ${pinned.length} 项` : '暂无固定'}</span></div>
    ${pinned.length ? `<div class="pinned-list">${rows}</div>` : '<p class="pinned-empty">还没有固定内容。在任务或笔记详情中点击「挂到桌面」，即可放到桌面随时查看。</p>'}
  </section>`;
}
function specificDialog() {
  if (!dialog) return '';
  if (dialog.type === 'delete') {
    const target = state.entries.find(e => e.id === dialog.id);
    if (!target) { dialog = null; return ''; }
    return `<div class="dialog compact warning" role="alertdialog" aria-modal="true" aria-labelledby="dialog-title">
      ${modalHead('trash','删除这个账户？')}
      <div class="dialog-scroll"><p class="dialog-body-text">删除后无法恢复。</p><div class="delete-summary">${avatar(target.account)}<div class="grow"><div class="delete-summary-name">${esc(target.account)}</div><div class="delete-summary-sec">${esc(hostOf(target.url) || '未填写网址')}</div></div></div>${dialog.error ? `<div style="margin-top:16px">${banner(dialog.error)}</div>`:''}</div>
      <div class="dialog-foot"><button type="button" class="btn ghost dialog-background" data-action="close-dialog">取消</button>${button('确认删除',{action:'confirm-delete',icon:'trash',kind:'danger-fill delete-go',disabled:dialog.busy})}</div>
    </div>`;
  }
  if (dialog.type === 'discard') {
    return `<div class="dialog compact" role="dialog" aria-modal="true" aria-labelledby="dialog-title">${modalHead('edit','放弃未保存的修改？')}<div class="dialog-scroll"><p class="dialog-body-text">当前修改尚未保存。</p></div>
      <div class="dialog-foot"><button type="button" class="btn secondary" data-action="close-dialog">继续编辑</button>${button('放弃修改',{action:'confirm-discard',kind:'danger-fill'})}</div></div>`;
  }
  if (dialog.type === 'discard-generator') {
    return `<div class="dialog compact" role="dialog" aria-modal="true" aria-labelledby="dialog-title">${modalHead('wand','不使用这个密码？')}<div class="dialog-scroll"><p class="dialog-body-text">生成结果尚未填入。</p></div>
      <div class="dialog-foot"><button type="button" class="btn secondary" data-action="close-discard-generator">继续生成</button>${button('丢弃生成结果',{action:'confirm-generator-discard',kind:'danger-fill'})}</div></div>`;
  }
  if (dialog.type === 'leave-access') {
    return `<div class="dialog compact" role="dialog" aria-modal="true" aria-labelledby="dialog-title">${modalHead('shield','保存账户密码？')}<div class="dialog-scroll"><p class="dialog-body-text">账户密码尚未保存。</p></div><div class="dialog-foot"><button type="button" class="btn ghost" data-action="close-dialog">暂不保存</button>${button('保存修改',{action:'save-entry',icon:'check',kind:'primary'})}</div></div>`;
  }
  if (dialog.type === 'settings') {
    const prot = state.passwordProtected;
    return `<div class="dialog settings-dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
      ${modalHead('settings','设置')}
      <div class="dialog-scroll settings-scroll">
        <section class="settings-section" aria-label="默认展示页面">
          <div class="settings-head"><span class="settings-icon">${icon('monitor')}</span><div><div class="settings-title-row"><h3>默认展示页面</h3>${helpTip('下次启动应用时默认进入的页面，仅保存在本机。')}</div></div></div>
          <div class="page-choices" role="group" aria-label="选择默认展示页面">${defaultPageOptions()}</div>
        </section>
        <section class="settings-section widget-layer-section" aria-label="桌面挂件层级">
          <div class="settings-head"><span class="settings-icon layer-icon">${icon('pin')}</span><div><div class="settings-title-row"><h3>桌面挂件层级</h3>${helpTip('贴在桌面：位于普通窗口下方，不抢焦点。置顶最上层：始终悬浮在最前。修改会立即应用到全部挂件，并仅保存在本机。')}</div></div><span class="settings-badge ${state.widgetLayer === 'top' ? 'top' : 'desk'}">${WIDGET_LAYERS[state.widgetLayer].label}</span></div>
          <div class="layer-choices" role="group" aria-label="选择桌面挂件层级">${widgetLayerOptions()}</div>
        </section>
        ${pinnedWidgetsSection()}
        <section class="settings-section exit-section" aria-label="退出设置">
          <div class="settings-head"><span class="settings-icon exit-icon">${icon('power')}</span><div><div class="settings-title-row"><h3>退出设置</h3>${helpTip('关闭主窗口时的处理方式。开启「退出时询问」后，每次关闭都会先弹出确认框；在确认框中勾选「不再询问」并选择操作，会自动更新这里的退出模式和询问开关。')}</div></div><span class="settings-badge ${state.askOnExit ? 'on' : ''}">${state.askOnExit ? '每次询问' : EXIT_MODES[state.exitMode].label}</span></div>
          <div class="exit-mode-head"><span>退出模式</span><small>${state.askOnExit ? '每次询问开启时，以确认框中的选择为准' : '关闭主窗口时立即生效'}</small></div>
          <div class="layer-choices" role="group" aria-label="选择退出模式">${exitModeOptions()}</div>
          <div class="exit-ask-row">
            <label class="check"><input type="checkbox" id="setting-ask-on-exit" ${state.askOnExit ? 'checked' : ''} ${state.exitSaving ? 'disabled' : ''}/><span><strong>退出时询问</strong><small>${state.askOnExit ? '默认每次询问 · 关闭窗口时弹出确认框' : '已关闭询问 · 关闭窗口时不再弹出确认框'}</small></span></label>
          </div>
        </section>
        <section class="settings-section" aria-label="访问保护">
          <div class="settings-head"><span class="settings-icon ${prot ? 'is-on' : ''}">${icon(prot ? 'lock' : 'unlock')}</span><div><div class="settings-title-row"><h3>访问保护</h3>${helpTip(prot ? '启动、重启、锁定后只需输入一个主密码；失焦会自动锁定。' : '数据以 AES-256-GCM 加密保存在本机，并由本机凭证自动解锁。共用电脑建议开启主密码保护。')}</div></div><span class="settings-badge ${prot ? 'on' : ''}">${prot ? '已开启 · 一个主密码' : '默认 · 无需密码'}</span></div>
          ${prot ? `<div class="settings-protect on"><div class="protect-facts"><span>${icon('check')}启动需主密码</span><span>${icon('check')}解锁一次看全部</span><span>${icon('lock')}锁定 / 失焦自动保护</span></div><div class="settings-actions">${button('修改主密码',{action:'change-master',icon:'key',kind:'secondary sm'})}${button('关闭密码保护',{action:'disable-password',icon:'unlock',kind:'danger-outline sm'})}</div></div>`
      : `<div class="settings-protect"><div class="protect-facts"><span>${icon('unlock')}打开无需密码</span><span>${icon('shield')}AES-256-GCM 加密</span><span title="随机凭证保存在本机设置；能使用这台电脑及当前系统账户的人可直接查看数据">${icon('monitor')}本机凭证自动解锁</span></div><div class="settings-actions">${button('开启密码保护',{action:'enable-password',icon:'lock',kind:'primary sm'})}</div></div>`}
        </section>
        ${prot ? `<section class="settings-section" aria-label="密码提示">
          <div class="settings-head"><span class="settings-icon hint-icon">${icon('key')}</span><div><div class="settings-title-row"><h3>密码提示</h3>${helpTip('解锁前可在登录页主动查看；提示以明文保存，不能用于解锁。')}</div></div><span class="hint-public-badge">明文 · 不能解锁</span></div>
          <div class="hint-summary">${state.hints.masterHint ? `<p class="hint-summary-text">${esc(state.hints.masterHint)}</p>` : '<p class="hint-summary-empty">尚未设置提示</p>'}${button(state.hints.masterHint ? '修改提示' : '设置提示',{action:'edit-hint',icon:'edit',kind:'secondary sm'})}</div>
        </section>` : ''}
        ${window.__keynestUpdate ? window.__keynestUpdate.section() : ''}
        <p class="settings-footnote">${icon('folder')}<span>保险库位置：<code title="${esc(state.path)}">${esc(state.path)}</code><br/>牢坚果 ${esc(state.version)}</span></p>
      </div>
      <div class="dialog-foot"><button type="button" class="btn secondary" data-action="close-dialog">完成</button></div>
    </div>`;
  }
  if (dialog.type === 'enable-password' || dialog.type === 'change-master' || dialog.type === 'disable-password' || dialog.type === 'hint') {
    const meta = {
      'enable-password': { glyph: 'shield', title: '开启密码保护', submit: dialog.busy ? '正在开启…' : '开启密码保护', btnIcon: 'lock' },
      'change-master': { glyph: 'key', title: '修改主密码', submit: dialog.busy ? '正在更新…' : '更新主密码', btnIcon: 'check' },
      'disable-password': { glyph: 'unlock', title: '关闭密码保护', submit: dialog.busy ? '正在关闭…' : '确认关闭密码保护', btnIcon: 'unlock' },
      'hint': { glyph: 'key', title: state.hints.masterHint ? '修改密码提示' : '设置密码提示', submit: dialog.busy ? '正在保存…' : '保存密码提示', btnIcon: 'check' },
    }[dialog.type];
    const notice = dialog.type === 'enable-password'
      ? `<div class="info-banner warn">${icon('info')}<span>忘记无法找回 · 提示为明文，勿写密码本身</span></div>`
      : dialog.type === 'disable-password'
        ? `<div class="info-banner warn">${icon('info')}<span>关闭后，这台电脑的使用者可直接查看全部内容</span></div>`
        : dialog.type === 'change-master'
          ? `<div class="info-banner">${icon('info')}<span>下次解锁使用新主密码 · 当前会话保持解锁</span></div>`
          : '';
    return `<div class="dialog" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
      ${modalHead(meta.glyph, meta.title)}
      <form id="dialog-form" novalidate autocomplete="off" class="dialog-form-wrap"><div class="dialog-scroll">
        <div class="dialog-form">
          ${dialog.error ? banner(dialog.error) : ''}
          ${passwordDialogFields(dialog.type, dialog)}
          ${notice}
        </div>
      </div><div class="dialog-foot">${button('取消',{action:'close-dialog',kind:'ghost'})}${button(meta.submit,{type:'submit',kind:'primary',icon:meta.btnIcon,disabled:dialog.busy})}</div>
      </form>
    </div>`;
  }
  return '';
}

// ---------- password generator (local, deterministic rules + OS random) ----------
const patternLabels = {domain:'主站名',host:'完整主机名',subdomain:'子域标签',base:'基础域名',extension:'后缀',path:'首段路径'};
const registrableBase = host => {
  const labels = host.split('.').filter(Boolean);
  if (labels.length <= 2) return host;
  const second = labels.at(-2), top = labels.at(-1);
  const multi = [
    ['uk','co org ac gov'], ['cn','com net org gov'], ['hk','com org edu gov'], ['tw','com org edu gov'],
    ['jp','co ne ac or'], ['au','com net org edu'], ['nz','co net org'], ['br','com net org'],
    ['in','co net org'], ['kr','co or ne'], ['sg','com org edu'], ['za','co org'],
    ['mx','com org'], ['ar','com org'], ['tr','com org'],
  ].some(([suffix, seconds]) => suffix === top && seconds.split(' ').includes(second));
  const suffixLabels = multi ? 2 : 1;
  return labels.length > suffixLabels + 1 ? labels.slice(-(suffixLabels + 1)).join('.') : host;
};
const patternExample = p => {
  const policy = p.policy || {};
  const fixedOnly = !p.url.trim() && p.source === 'domain' && Boolean(p.extra);
  let chars;
  if (fixedOnly) chars = [...p.prefix, ...p.extra];
  else {
    const raw = p.url.trim() || 'github.com';
    const candidate = /^[a-z][a-z\d+.-]*:/i.test(raw) ? raw : `https://${raw}`;
    const hostname = hostOf(candidate) || 'github.com';
    const labels = hostname.split('.').filter(Boolean);
    const base = registrableBase(hostname), baseLabels = base.split('.').length;
    const source = p.source === 'domain' ? base.split('.')[0]
      : p.source === 'host' ? hostname
      : p.source === 'base' ? base
      : p.source === 'extension' ? (labels.at(-1) || '')
      : p.source === 'subdomain' ? (labels.length > baseLabels ? labels[labels.length - baseLabels - 1] : 'www')
      : (() => { try { return new URL(candidate).pathname.split('/').find(Boolean) || ''; } catch { return ''; } })();
    const sourceWithCase = p.source === 'path' ? source : source.toLowerCase();
    const component = [...sourceWithCase].filter(c => /[a-zA-Z0-9]/.test(c)).map(c => {
      if (!p.avoidAmbiguous) return c;
      if (c === '0' || c === 'O' || c === 'o') return 'X';
      if (c === '1' || c === 'l' || c === 'I') return 'A';
      return c;
    }).slice(0, p.length);
    while (component.length < p.length) component.push(policy.forbidSymbols ? 'X' : '-');
    chars = [...p.prefix, ...component, ...p.extra];
  }
  if (policy.forbidSymbols) chars = chars.filter(c => /[a-zA-Z0-9]/.test(c));
  if (!chars.length) return '规则结果：<code></code>（当前字符要求下没有可用字符，请修改规则）';
  const alpha = chars.map((c,i) => /[a-zA-Z]/.test(c) ? i : -1).filter(i => i >= 0);
  const hasUpper = () => alpha.some(i => /[A-Z]/.test(chars[i]));
  const hasLower = () => alpha.some(i => /[a-z]/.test(chars[i]));
  if (policy.requireUpper && policy.requireLower) {
    if (alpha.length < 2) return '规则结果：<code></code>（同时要求大小写时，规律至少需要两个英文字母）';
    if (!hasUpper()) chars[alpha.at(-1)] = chars[alpha.at(-1)].toUpperCase();
    if (!hasLower()) {
      const i = alpha.find(i => /[A-Z]/.test(chars[i]));
      const other = alpha.find(j => j !== i);
      if (!/[a-z]/.test(chars[other])) { chars[i] = chars[i].toLowerCase(); chars[other] = chars[other].toUpperCase(); }
    }
  } else if (policy.requireUpper && !hasUpper()) {
    if (!alpha.length) return '规则结果：<code></code>（规律中没有英文字母，无法满足大写要求）';
    chars[alpha[0]] = chars[alpha[0]].toUpperCase();
  } else if (policy.requireLower && !hasLower()) {
    if (!alpha.length) return '规则结果：<code></code>（规律中没有英文字母，无法满足小写要求）';
    chars[alpha[0]] = chars[alpha[0]].toLowerCase();
  }
  const guessed = chars.join(''), tag = s => `<code>${esc(s)}</code>`;
  return `规则结果：${tag(guessed)}${!p.url.trim() ? '（未填网址，使用示例域名 github.com）' : ''}`;
};
function generatorMarkup() {
  if (!generator) return '';
  const g = generator, isPattern = g.tab === 'pattern', p = g.preview?.password;
  const opts = g.random;
  const randomPreset = opts.upper && opts.lower && opts.digits && opts.symbols ? 'all'
    : opts.upper && opts.lower && opts.digits && !opts.symbols ? 'alnum'
    : opts.upper && opts.lower && !opts.digits && !opts.symbols ? 'letters' : 'custom';
  const strength = g.preview?.strength;
  const preview = `<section class="gen-preview" aria-label="生成的密码">
    <span class="gen-preview-label">${icon(isPattern?'format':'dice')}<span>${isPattern?'按规律生成':'随机强密码'} · 预览</span></span>
    <div class="gen-result" id="generator-result" aria-live="polite">${esc(p || '正在生成…')}</div>
    ${strength ? `<div class="gen-strength ${isPattern && (strength.entropy_bits || 0) < 45 ? 'severe' : ''}"><span class="strength-tag">${esc(strength.label)}</span>${isPattern ? `<span>约 ${Math.round(strength.entropy_bits ?? 0)} bits 的猜测空间</span><span class="sep">·</span><span>${esc(strength.detail)}</span>` : `<span>约 ${Math.round(strength.entropy_bits)} bits 熵</span><span class="sep">·</span><span>${esc(strength.detail)}</span>`}</div>` : ''}
  </section>`;
  const randomControls = `<div id="random-controls">
    <div class="gen-block">
      <div class="gen-section-title">${icon('key')}<span>密码长度</span><span class="gen-range">8–128 位</span></div>
      <div class="stepper">${stepInput(opts.length)}</div>
    </div>
    <div class="gen-block" style="margin-bottom:7px">
      <div class="gen-section-title">${icon('check')}<span>包含的字符类型</span></div>
      <div class="gen-presets" aria-label="常用字符要求"><button type="button" class="gen-preset ${randomPreset==='all'?'active':''}" data-action="random-preset" data-preset="all" aria-pressed="${randomPreset==='all'}">全部字符</button><button type="button" class="gen-preset ${randomPreset==='alnum'?'active':''}" data-action="random-preset" data-preset="alnum" aria-pressed="${randomPreset==='alnum'}">字母数字 · 无符号</button><button type="button" class="gen-preset ${randomPreset==='letters'?'active':''}" data-action="random-preset" data-preset="letters" aria-pressed="${randomPreset==='letters'}">仅字母</button></div>
      <div class="checks">${[
        ['upper','大写字母','A–Z'],['lower','小写字母','a–z'],['digits','数字','0–9'],['symbols','特殊符号','! @ # …']
      ].map(([key,label,hint]) => `<label class="check"><input type="checkbox" data-random="${key}" ${opts[key] ? 'checked' : ''}/><span>${label}<small>${hint}</small></span></label>`).join('')}</div>
    </div>
    <div class="gen-note">${icon('shield')}<span>系统安全随机 · <strong>每种已选字符至少一次</strong></span></div>
  </div>`;
  const savedRules = state.patterns.length ? `<div class="gen-block saved-rules">
    <div class="gen-section-title">${icon('notes')}<span>已记住的规律</span><span class="saved-count">${state.patterns.length}</span></div>
    <div class="saved-rule-list">${state.patterns.map(r => `<div class="saved-rule ${g.ruleId===r.id?'current':''}"><button type="button" class="saved-rule-main" data-action="use-pattern-rule" data-id="${esc(r.id)}"><strong>${esc(r.name)}</strong><small>${esc(r.options.prefix)} + ${esc(r.options.url || '固定规则')}</small></button><button type="button" class="saved-rule-del" data-action="forget-pattern" data-id="${esc(r.id)}" title="不再记住这条规律" aria-label="不再记住：${esc(r.name)}">${icon('trash')}</button></div>`).join('')}</div>
  </div>` : '';
  const patternControls = `<div id="pattern-controls" class="gen-pattern-view">
    ${savedRules}
    <div class="gen-block">
      <div class="gen-section-title">${icon('format')}<span>固定前缀 + 网址信息</span></div>
      <div class="gen-columns">
        <div class="field"><label for="new-pattern-prefix">固定前缀</label>${passwords({id:'new-pattern-prefix',type:'text',value:g.pattern.prefix,placeholder:'例如 Nest-',maxlength:128,toggle:false})}</div>
        <div class="field"><label for="new-pattern-extra">结尾字符 <span class="hint">选填</span></label>${passwords({id:'new-pattern-extra',type:'text',value:g.pattern.extra,placeholder:'例如 ! 或 2026',maxlength:128,toggle:false})}</div>
      </div>
      <div class="field"><label for="new-pattern-url">网址</label>${passwords({id:'new-pattern-url',type:'text',value:g.pattern.url,placeholder:'https://example.com',prefix:'globe',maxlength:2048,toggle:false})}</div>
      <div class="gen-columns">
        <div class="field"><label for="pattern-source">网址来源</label><select id="pattern-source">${Object.entries(patternLabels).map(([k,v]) => `<option value="${k}" ${g.pattern.source === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
        <div class="field"><label for="pattern-length">网址字段长度</label><input class="control num-input" id="pattern-length" type="number" min="3" max="128" value="${g.pattern.length}"/></div>
      </div>
      <div class="preset-explain" id="pattern-explain">${patternExample(g.pattern)}</div>
    </div>
    <div class="gen-block" style="margin-bottom:7px">
      <div class="gen-section-title">${icon('check')}<span>字符要求</span></div>
      <div class="checks pattern-policy-checks">
        <label class="check"><input id="pattern-require-upper" type="checkbox" ${g.pattern.policy?.requireUpper ? 'checked' : ''}/><span>包含大写字母<small>至少一个 A–Z</small></span></label>
        <label class="check"><input id="pattern-require-lower" type="checkbox" ${g.pattern.policy?.requireLower ? 'checked' : ''}/><span>包含小写字母<small>至少一个 a–z</small></span></label>
      </div>
      <label class="check" style="margin-top:10px"><input id="pattern-forbid-symbols" type="checkbox" ${g.pattern.policy?.forbidSymbols ? 'checked' : ''}/><span>不能有特殊符号<small>仅字母数字，补位用 X</small></span></label>
      <label class="check" style="margin-top:10px"><input id="pattern-ambiguous" type="checkbox" ${g.pattern.avoidAmbiguous ? 'checked' : ''}/><span>避开易混淆字符<small>0/O/o → X，1/l/I → A</small></span></label>
      <div class="gen-note" style="margin-top:13px">${icon('info')}<span>同一规则始终生成同一结果 ${helpTip('仅读取域名或路径；需要随机密码请切换到「随机强密码」。')}</span></div>
    </div>
    <div class="gen-block remember-pattern" style="margin-bottom:7px">
      <div class="gen-section-title">${icon('shield')}<span>记住这条规律</span></div>
      <div class="remember-row"><input id="pattern-rule-name" type="text" maxlength="40" autocomplete="off" placeholder="例如：公司邮箱规则" value="${esc(g.ruleName || '')}" aria-label="规律名称"/><button type="button" class="btn ${g.ruleId?'secondary':'soft'} sm" data-action="remember-pattern" ${state.unlocked && !g.remembering ? '' : 'disabled'}>${g.remembering ? '保存中…' : g.ruleId ? '更新规律' : '记住规律'}</button></div>
      <p class="remember-hint">${state.unlocked ? (g.ruleId ? '修改后点「更新规律」' : '仅保存在本机') : '解锁后可保存'}</p>
    </div>
  </div>`;
  return `<div class="generator-backdrop" data-action="close-generator"></div><aside class="generator-panel" role="dialog" aria-modal="true" aria-labelledby="dialog-title">
    ${modalHead('wand','密码生成器')}
    <div class="gen-body">
      <div class="gen-tabs" role="tablist" aria-label="生成方式"><button type="button" role="tab" class="gen-tab ${!isPattern ? 'active' : ''}" aria-selected="${!isPattern}" data-action="generator-tab" data-tab="random">${icon('dice')}随机强密码</button><button type="button" role="tab" class="gen-tab ${isPattern ? 'active' : ''}" aria-selected="${isPattern}" data-action="generator-tab" data-tab="pattern">${icon('format')}按规律生成</button></div>
      ${preview}${isPattern ? patternControls : randomControls}
    </div>
    <div class="gen-foot">${button(g.tab === 'random' ? '重新生成' : '应用当前规则',{action:'regenerate-password',icon:'refresh',kind:'secondary'})}${button(g.target ? '填入密码' : '复制密码',{action:g.target?'fill-generated':'copy-generator-password',icon:g.target?'check':'copy',kind:'primary',disabled:!p})}</div>
  </aside>`;
}
function renderOverlay() {
  const target = $('#overlay-root');
  if (!target) return;
  // Opening or refreshing a modal dismisses stale transient feedback behind it.
  if (dialog) $('#toast-root')?.replaceChildren();
  const previous = document.activeElement;
  const keepId = previous && target.contains(previous) ? previous.id : '';
  let selection = null;
  if (keepId) { try { selection = [previous.selectionStart, previous.selectionEnd]; } catch {} }
  let html = '';
  if (dialog && state.unlocked) html = `<div class="modal-backdrop">${specificDialog()}</div>`;
  else if (generator) html = generatorMarkup();
  target.innerHTML = html ? html.replace(/<div class="generator-backdrop"[^>]*><\/div>/, '') : '';
  target.classList.toggle('generator-open', Boolean(generator && !(dialog && state.unlocked)));
  target.classList.toggle('modal-open', Boolean(dialog && state.unlocked));
  if (keepId && target.querySelector(`#${CSS.escape(keepId)}`)) {
    const restored = document.getElementById(keepId);
    restored.focus();
    if (selection && typeof selection[0] === 'number') { try { restored.setSelectionRange(selection[0], selection[1]); } catch {} }
  } else if (target.querySelector('.generator-panel')) {
    const first = $('.generator-panel .gen-tab.active, .generator-panel input, .generator-panel select', target);
    first?.focus();
  } else if (dialog?.type !== 'settings' && target.querySelector('.dialog input:not([disabled])')) {
    $('.dialog input:not([disabled])', target)?.focus();
  } else if (target.querySelector('.dialog')) {
    const dlg = target.querySelector('.dialog');
    dlg.setAttribute('tabindex', '-1');
    dlg.focus({ preventScroll: true });
  }
}

// ---------- exit confirmation ----------
function exitPromptMarkup() {
  const busy = Boolean(exitPrompt.busy);
  const disabled = busy ? 'disabled' : '';
  return `<div class="exit-backdrop"><div class="dialog compact exit-dialog" role="alertdialog" aria-modal="true" aria-labelledby="exit-dialog-title" aria-describedby="exit-dialog-desc" tabindex="-1">
    <div class="dialog-head"><span class="dialog-head-icon exit-head-icon">${icon('power')}</span><span class="dialog-heading"><h2 id="exit-dialog-title">确认退出嘛？</h2></span></div>
    <div class="dialog-scroll">
      <p class="dialog-body-text" id="exit-dialog-desc">请选择退出方式。最小化托盘后，应用会继续在后台运行，可从系统托盘重新打开。</p>
      ${exitPrompt.error ? `<div class="exit-error">${banner(exitPrompt.error)}</div>` : ''}
      <label class="check exit-remember"><input type="checkbox" id="exit-remember" ${exitPrompt.remember ? 'checked' : ''} ${disabled}/><span>不再询问<small>记住本次选择，可在设置中修改</small></span></label>
    </div>
    <div class="dialog-foot exit-foot">
      <button type="button" class="btn ghost" id="exit-cancel" data-exit-action="cancel" ${disabled}>取消</button>
      <button type="button" class="btn danger-fill exit-direct" id="exit-direct" data-exit-action="exit" ${disabled}>${icon('power')}<span>${busy && exitPrompt.pending === 'exit' ? '正在退出…' : '直接退出'}</span></button>
      <button type="button" class="btn primary" id="exit-tray" data-exit-action="tray" ${disabled}>${icon('tray')}<span>${busy && exitPrompt.pending === 'tray' ? '正在最小化…' : '最小化托盘'}</span></button>
    </div>
  </div></div>`;
}
function renderExitPrompt() {
  const root = $('#exit-root');
  if (!root) return;
  const previousId = exitPrompt && root.contains(document.activeElement) ? document.activeElement.id : '';
  root.innerHTML = exitPrompt ? exitPromptMarkup() : '';
  root.classList.toggle('open', Boolean(exitPrompt));
  if (!exitPrompt) return;
  if (previousId) {
    const restored = document.getElementById(previousId);
    if (restored && !restored.disabled) { restored.focus({ preventScroll: true }); return; }
  }
  if (!exitPrompt.busy) $('#exit-cancel')?.focus({ preventScroll: true });
  else $('#exit-root .dialog')?.focus?.({ preventScroll: true });
}
function openExitPrompt() {
  if (exitPrompt) return;
  hideHelp();
  const active = document.activeElement;
  exitPrompt = { remember:false, busy:false, pending:'', error:'', restoreFocus: active instanceof HTMLElement && active !== document.body ? active : null };
  renderExitPrompt();
}
function dismissExitPrompt() {
  const restore = exitPrompt?.restoreFocus;
  exitPrompt = null;
  renderExitPrompt();
  if (restore?.isConnected) { try { restore.focus({ preventScroll: true }); } catch {} }
}
async function handleExitAction(action) {
  if (!exitPrompt || exitPrompt.busy) return;
  if (action === 'cancel') { dismissExitPrompt(); return; }
  if (action !== 'exit' && action !== 'tray') return;
  const remember = Boolean($('#exit-remember')?.checked ?? exitPrompt.remember);
  exitPrompt.remember = remember;
  exitPrompt.busy = true; exitPrompt.pending = action; exitPrompt.error = '';
  renderExitPrompt();
  try {
    if (action === 'exit') {
      // 直接退出时进程会立即结束，不通过带超时的 cli 包装。
      await invoke('resolve_exit', { action, remember });
    } else {
      await cli('resolve_exit', { action, remember });
      if (remember) { state.exitMode = 'tray'; state.askOnExit = false; }
      exitPrompt = null;
      renderExitPrompt();
    }
  } catch (e) {
    if (!exitPrompt) return;
    exitPrompt.busy = false; exitPrompt.pending = ''; exitPrompt.error = messageOf(e);
    renderExitPrompt();
  }
}
function openGenerator(tab = 'random', target = null) {
  if (dialog || generator) return;
  const existing = selected(), draft = state.draft;
  const url = draft?.url || existing?.url || '';
  const prefix = draft?.account?.trim().replace(/\s+/g,'').slice(0, 12) || '';
  generator = {
    tab, target, initialValue: target === 'edit' ? (draft?.password || '') : '',
    random:{length:20,upper:true,lower:true,digits:true,symbols:true},
    pattern:{prefix:prefix ? `${prefix}-` : 'Nest-',url,length:6,source:'domain',extra:'!',avoidAmbiguous:true,policy:{requireUpper:false,requireLower:false,forbidSymbols:false}},
    preview:null,request:0,ruleId:null,ruleName:'',remembering:false,
  };
  renderOverlay();
  regenerate();
  if (state.unlocked) void refreshPatterns();
}
async function regenerate() {
  if (!generator) return;
  const g = generator, id = ++g.request, pattern = g.tab === 'pattern';
  try {
    const args = pattern ? g.pattern : g.random;
    const result = await cli(pattern ? 'generate_pattern_password' : 'generate_random_password', {options:structuredClone(args)});
    if (g !== generator || id !== g.request) return;
    g.preview = result; g.error = '';
  } catch (e) {
    if (g !== generator || id !== g.request) return;
    g.preview = null; g.error = messageOf(e);
  }
  if (g === generator) updateGeneratorPreview();
}
function updateGeneratorPreview() {
  if (!generator) return;
  if (generator.tab === 'pattern') {
    const explain = $('#pattern-explain'); if (explain) explain.innerHTML = generator.error ? banner(generator.error) : patternExample(generator.pattern);
  }
  const panel = $('.gen-body'); if (!panel || !generator) return;
  const fresh = document.createElement('div');
  fresh.innerHTML = generatorMarkup();
  const target = $('.gen-preview', fresh).outerHTML;
  $('.gen-preview', panel).outerHTML = target;
  const resultEl = $('#generator-result'); if (resultEl) resultEl.innerHTML = generator.error ? `无法生成：${esc(generator.error)}` : esc(generator.preview?.password || '正在生成…');
  const fill = $('.gen-foot button[data-action]:last-child'); if (fill) fill.disabled = !generator.preview?.password;
}
function syncRandomOptions() {
  if (!generator) return;
  const opts = generator.random;
  opts.length = Math.max(8,Math.min(128,Math.round(Number($('#random-length').value)||20)));
  for (const input of document.querySelectorAll('[data-random]')) opts[input.dataset.random] = input.checked;
  regenerate();
}
function syncPatternOptions() {
  if (!generator) return;
  const p = generator.pattern;
  p.prefix = $('#new-pattern-prefix').value;
  p.url = $('#new-pattern-url').value;
  p.source = $('#pattern-source').value;
  p.length = Math.max(3,Math.min(128,Math.round(Number($('#pattern-length').value)||6)));
  p.extra = $('#new-pattern-extra').value;
  p.avoidAmbiguous = $('#pattern-ambiguous').checked;
  p.policy ||= {};
  p.policy.requireUpper = $('#pattern-require-upper').checked;
  p.policy.requireLower = $('#pattern-require-lower').checked;
  p.policy.forbidSymbols = $('#pattern-forbid-symbols').checked;
  regenerate();
}
function useGeneratorPassword() {
  if (!generator?.preview?.password) return;
  const password = generator.preview.password, target = generator.target;
  clearGenerator();
  if (target === 'edit' && state.draft) {
    state.draft.password = password; const el = $('#edit-password'); if (el) el.value = password;
    state.detailError = ''; renderDetailState(); renderOverlay();
  $('#edit-password')?.focus(); toast('新密码已填入 · 请保存');
    return;
  }
  renderOverlay();
}
async function copyText(text, message = '已复制到剪贴板') {
  try {
    if (window.__TAURI__?.clipboardManager?.writeText) await window.__TAURI__.clipboardManager.writeText(text);
    else await navigator.clipboard.writeText(text);
    toast(message);
  } catch { toast('无法访问剪贴板，请手动选择文本复制', 'error'); }
}

// ---------- account editing ----------
function beginDraft(entry = null) {
  if (!state.unlocked || state.saving) return;
  dialog = null; clearGenerator();
  state.editingId = entry?.id || 'new'; state.passwordVisible = false;
  state.draft = draftFor(entry || {account:'',password:'',url:'',notes:''});
  // A brand-new form starts clean; it only becomes dirty once the user edits it.
  state.savedKey = draftKey(state.draft);
  state.detailError = ''; state.selectedId = entry?.id || null;
  state.mobileDetail = true;
  render();
  $('#edit-account')?.focus();
}
function cancelEdit(ask = true) {
  if (!state.draft || state.saving) return;
  if (ask && isDirty()) { dialog = {type:'discard', leave:'cancel-edit'}; renderOverlay(); return; }
  const fresh = state.editingId === 'new';
  const wasId = state.selectedId || state.editingId;
  state.draft = null; state.editingId = null; state.detailError = ''; state.passwordVisible = false; state.savedKey = '';
  if (fresh) state.selectedId = state.entries.find(e => e.id === wasId)?.id || state.entries[0]?.id || null;
  render();
}
async function saveDraft() {
  if (!state.draft || state.saving || !state.unlocked) return;
  if (dialog?.type === 'leave-access') { dialog = null; renderOverlay(); }
  if (!isDirty()) return;
  const draft = normalized(state.draft), input = state.draft;
  if (!draft.account) { state.detailError = '请填写账户名（用户名或邮箱）'; renderDetailState(); $('#edit-account')?.focus(); return; }
  if (!draft.password) { state.detailError = '请填写密码，或使用随机 / 规律密码生成器'; renderDetailState(); $('#edit-password')?.focus(); return; }
  state.saving = true; state.detailError = ''; renderDetail();
  const newRecord = state.editingId === 'new', id = state.selectedId;
  try {
    if (newRecord) {
      const response = await cli('create_entry', {entry:draft});
      if (state.draft !== input) return;
      state.entries.push(response);
      state.selectedId = response.id; state.editingId = response.id;
    } else if (!id) return;
    else {
      const response = await cli('update_entry', {id, entry:draft});
      if (state.draft !== input) return;
      const index = state.entries.findIndex(e => e.id === id);
      if (index >= 0) state.entries[index] = response;
    }
    state.saving = false; state.passwordVisible = false;
    state.draft = null; state.editingId = null; state.savedKey = '';
    clearGenerator(); render();
    toast(newRecord ? '账户已添加' : '修改已保存');
  } catch (e) {
    state.saving = false; state.detailError = messageOf(e); renderDetail();
  }
}
async function quickRandomFill() {
  if (!state.unlocked || !state.draft || state.saving) return;
  try {
    const result = await cli('generate_random_password', {options:{length:20,upper:true,lower:true,digits:true,symbols:true}});
    if (!state.draft || !state.unlocked) return;
    state.passwordVisible = false; state.draft.password = result.password; state.detailError = '';
    renderDetail(); $('#edit-notes')?.focus();
    toast('已填入 20 位随机密码 · 请保存');
  } catch (e) { toast(messageOf(e), 'error'); }
}
async function confirmDelete() {
  if (!dialog || dialog.type !== 'delete' || dialog.busy || !state.unlocked) return;
  dialog.busy = true; dialog.error = ''; renderOverlay();
  const signature = dialog, id = dialog.id;
  try {
    await cli('delete_entry', {id});
    if (dialog === signature && state.unlocked) {
      state.entries = state.entries.filter(e => e.id !== id);
      if (state.selectedId === id) { state.selectedId = state.entries[0]?.id || null; state.draft = null; state.savedKey = ''; }
      dialog = null; state.passwordVisible = false; state.detailError = '';
      state.mobileDetail = false;
      render(); toast('账户已删除'); $('#search')?.focus();
    }
  } catch (e) { if (dialog === signature) { dialog.busy = false; dialog.error = messageOf(e); renderOverlay(); } }
}
async function runLeave(action) {
  dialog = null;
  if (action === 'lock-vault') return lockNow(false);
  if (action === 'editing-replace') { toast('已保留当前未保存的编辑'); renderOverlay(); return; }
  if (action === 'access' || action === 'settings') {
    state.draft = null; state.editingId = null; state.savedKey = ''; state.passwordVisible = false; state.detailError = '';
    render(); return await openSettingsDialog();
  }
  if (action === 'cancel-edit') cancelEdit(false);
  if (action === 'mobile-back') {
    state.mobileDetail = false; state.passwordVisible = false;
    if (state.draft) cancelEdit(false); else render();
  }
}

// ---------- settings & password protection ----------
async function openSettingsDialog() {
  if (!state.unlocked || state.busy) return;
  if (isDirty()) { dialog = {type:'discard', leave:'settings'}; renderOverlay(); return; }
  try {
    const loaded = await cli('bootstrap');
    if (!state.unlocked) return;
    state.passwordProtected = Boolean(loaded.passwordProtected);
    state.defaultPage = normalizePage(loaded.defaultPage);
    state.widgetLayer = normalizeWidgetLayer(loaded.widgetLayer);
    state.exitMode = normalizeExitMode(loaded.exitMode);
    state.askOnExit = loaded.askOnExit !== false;
    state.exitSaving = false;
    state.widgets = Array.isArray(loaded.widgets) ? loaded.widgets : state.widgets;
    state.hints = normalizeHints(loaded.vault.hints);
    clearGenerator();
    $('#toast-root')?.replaceChildren();
    const pinned = [];
    try {
      const [list, work] = await Promise.all([cli('widget_list'), cli('work_get')]);
      const titles = new Map([
        ...((work?.tasks || []).map(t => [`task:${t.id}`, t.title])),
        ...((work?.notes || []).map(n => [`note:${n.id}`, n.title])),
      ]);
      for (const widget of (Array.isArray(list) ? list : [])) {
        if (!widget || !['task', 'note'].includes(widget.kind) || !widget.id) continue;
        if (pinned.some(item => item.kind === widget.kind && item.id === widget.id)) continue;
        pinned.push({ kind: widget.kind, id: widget.id, title: titles.get(`${widget.kind}:${widget.id}`) || '', layer: widget.layer === 'top' || widget.pinned === true ? 'top' : 'desktop' });
      }
    } catch {}
    if (!state.unlocked) return;
    dialog = {type:'settings', vals:[], pinned}; renderOverlay();
  } catch (e) { toast(messageOf(e), 'error'); }
}
async function setDefaultPage(page) {
  if (!PAGE_META[page] || dialog?.type !== 'settings') return;
  if (state.defaultPage === page) { toast(`当前默认展示页面已是「${PAGE_META[page].label}」`); return; }
  try {
    const result = await cli('set_default_page', {page});
    state.defaultPage = normalizePage(result.defaultPage);
    renderOverlay();
    toast(`默认展示页面已设为「${PAGE_META[state.defaultPage].label}」，下次打开应用时生效`);
  } catch (e) { toast(messageOf(e), 'error'); }
}
async function setWidgetLayer(layer) {
  if (!WIDGET_LAYERS[layer] || dialog?.type !== 'settings') return;
  if (state.widgetLayer === layer) { toast(`挂件层级当前已是「${WIDGET_LAYERS[layer].label}」`); return; }
  try {
    const result = await cli('set_default_widget_layer', {layer});
    state.widgetLayer = normalizeWidgetLayer(result.widgetLayer);
    if (Array.isArray(result.widgets)) state.widgets = result.widgets;
    renderOverlay();
    const count = Number(result.applied) || 0;
    toast(`挂件层级：「${WIDGET_LAYERS[state.widgetLayer].label}」${count ? ` · ${count} 个已生效` : ' · 已设为新挂件默认'}`);
  } catch (e) { toast(messageOf(e), 'error'); }
}
async function setExitMode(mode) {
  if (!EXIT_MODES[mode] || dialog?.type !== 'settings' || state.exitSaving) return;
  if (state.exitMode === mode) { toast(`退出模式当前已是「${EXIT_MODES[mode].label}」`); return; }
  const previous = { exitMode: state.exitMode, askOnExit: state.askOnExit };
  state.exitMode = mode; state.exitSaving = true; renderOverlay();
  try {
    const result = await cli('set_exit_preferences', { exitMode: state.exitMode, askOnExit: state.askOnExit });
    state.exitMode = normalizeExitMode(result.exitMode);
    state.askOnExit = result.askOnExit !== false;
    state.exitSaving = false;
    if (dialog?.type === 'settings') renderOverlay();
    toast(state.askOnExit ? `退出模式已设为「${EXIT_MODES[state.exitMode].label}」，关闭窗口时仍会先询问` : `退出模式已设为「${EXIT_MODES[state.exitMode].label}」`);
  } catch (e) {
    state.exitMode = previous.exitMode; state.askOnExit = previous.askOnExit; state.exitSaving = false;
    if (dialog?.type === 'settings') renderOverlay();
    toast(messageOf(e), 'error');
  }
}
async function setExitAsk(ask) {
  if (dialog?.type !== 'settings' || state.exitSaving) return;
  const previous = { exitMode: state.exitMode, askOnExit: state.askOnExit };
  state.askOnExit = Boolean(ask); state.exitSaving = true; renderOverlay();
  try {
    const result = await cli('set_exit_preferences', { exitMode: state.exitMode, askOnExit: state.askOnExit });
    state.exitMode = normalizeExitMode(result.exitMode);
    state.askOnExit = result.askOnExit !== false;
    state.exitSaving = false;
    if (dialog?.type === 'settings') renderOverlay();
    toast(state.askOnExit ? '已开启退出询问 · 每次关闭窗口都会弹出确认框' : `已关闭退出询问 · 关闭窗口将使用「${EXIT_MODES[state.exitMode].label}」`);
  } catch (e) {
    state.exitMode = previous.exitMode; state.askOnExit = previous.askOnExit; state.exitSaving = false;
    if (dialog?.type === 'settings') renderOverlay();
    toast(messageOf(e), 'error');
  }
}
async function submitPasswordDialog() {
  const d = dialog;
  if (!d || d.busy || !['enable-password','change-master','disable-password','hint'].includes(d.type)) return;
  const fields = d.type === 'enable-password' ? ['master-set','master-set-confirm','master-set-hint']
    : d.type === 'change-master' ? ['master-current','master-next','master-confirm']
    : d.type === 'disable-password' ? ['disable-current'] : ['hint-current','hint-value'];
  d.vals ||= [];
  fields.forEach((id, i) => { d.vals[i] = document.getElementById(id)?.value ?? ''; });
  let bad = '', focusId = '';
  if (d.type === 'enable-password') {
    const [next, confirm] = d.vals;
    if (!next) { bad = '请输入要设置的主密码'; focusId = 'master-set'; }
    else if (chars(next) < 8) { bad = '主密码至少需要 8 个字符'; focusId = 'master-set'; }
    else if (next !== confirm) { bad = '两次输入的主密码不一致'; focusId = 'master-set-confirm'; }
  } else if (d.type === 'change-master') {
    const [current, next, confirm] = d.vals;
    if (!current) { bad = '请输入当前主密码'; focusId = 'master-current'; }
    else if (!next) { bad = '请输入新的主密码'; focusId = 'master-next'; }
    else if (chars(next) < 8) { bad = '新主密码至少需要 8 个字符'; focusId = 'master-next'; }
    else if (next === current) { bad = '新主密码不能与当前主密码相同'; focusId = 'master-next'; }
    else if (next !== confirm) { bad = '两次输入的新主密码不一致'; focusId = 'master-confirm'; }
  } else if (d.type === 'disable-password') {
    if (!d.vals[0]) { bad = '请输入当前主密码确认'; focusId = 'disable-current'; }
  } else if (d.type === 'hint') {
    if (!d.vals[0]) { bad = '请输入当前主密码确认'; focusId = 'hint-current'; }
  }
  if (bad) { d.error = bad; renderOverlay(); $('#' + focusId)?.focus(); return; }
  d.error = ''; d.busy = true; renderOverlay();
  try {
    if (d.type === 'enable-password') {
      const master = d.vals[0], hint = (d.vals[2] || '').trim();
      await cli('enable_password_protection', {master});
      if (dialog !== d) return;
      state.passwordProtected = true;
      if (hint) {
        try { const saved = await cli('set_password_hints', {master, masterHint:hint}); state.hints = normalizeHints(saved); }
        catch (e) { toast('密码保护已开启，但提示保存失败：' + messageOf(e), 'warn'); }
      } else { state.hints = {masterHint:''}; }
      await refreshHints();
      d.vals.fill(''); dialog = null;
      render();
      toast('已开启密码保护 · 下次打开只需这一个主密码');
      void window.__keynestWork?.refreshPins?.();
      return;
    }
    if (d.type === 'change-master') {
      await cli('change_master', {current:d.vals[0], next:d.vals[1]});
      if (dialog !== d) return;
      d.vals.fill(''); dialog = null;
      await refreshHints(); render();
      toast('主密码已更新 · 下次解锁用新密码');
      return;
    }
    if (d.type === 'disable-password') {
      const result = await cli('disable_password_protection', {master:d.vals[0]});
      if (dialog !== d) return;
      state.passwordProtected = Boolean(result.passwordProtected);
      state.hints = normalizeHints(result.vault?.hints);
      state.unlockHintRevealed = false;
      d.vals.fill(''); dialog = null;
      render();
      toast('已关闭密码保护 · 打开不再需要密码');
      void window.__keynestWork?.refreshPins?.();
      return;
    }
    // hint
    const hint = (d.vals[1] || '').trim();
    const saved = await cli('set_password_hints', {master:d.vals[0], masterHint:hint || null});
    if (dialog !== d) return;
    state.hints = normalizeHints(saved);
    d.vals.fill(''); dialog = null;
    render();
    toast(hint ? '密码提示已保存' : '已清除密码提示');
  } catch (e) {
    if (dialog !== d) return;
    d.busy = false; d.error = messageOf(e); renderOverlay();
  }
}

// ---------- action routing ----------
async function handleAction(action, el, event) {
  const entry = selected();
  switch (action) {
    case 'focus-list':
      if (window.__keynestWork?.isOpen()) {
        window.__keynestWork.close();
        if (window.__keynestWork.isOpen()) break;
      }
      setActivePage('accounts');
      if (state.mobileDetail && !isDirty()) { state.mobileDetail = false; render(); }
      $('#search')?.focus(); break;
    case 'toggle-sidebar':
      state.sidebarCollapsed = !state.sidebarCollapsed;
      try { localStorage.setItem(SIDEBAR_PREF, state.sidebarCollapsed ? '1' : '0'); } catch {}
      applySidebarState();
      break;
    case 'toggle-unlock-hint': toggleUnlockHint(); break;
    case 'mobile-back': attemptLeave('mobile-back'); break;
    case 'clear-search': state.search = ''; render(); $('#search')?.focus(); break;
    case 'new-entry':
      if (state.busy) break;
      if (isDirty()) { dialog = {type:'discard', leave:'editing-replace'}; renderOverlay(); }
      else beginDraft();
      break;
    case 'select-entry': {
      const next = state.entries.find(e => e.id === el.dataset.id);
      if (!next) break;
      if (next.id === state.selectedId && !state.editingId) {
        // On a phone the first record is selected by default; tapping it must
        // still open the single-column detail pane.
        if (!state.mobileDetail) { state.mobileDetail = true; state.passwordVisible = false; render(); }
        break;
      }
      if (isDirty()) { attemptLeave('editing-replace'); break; }
      state.selectedId = next.id; state.editingId = null; state.draft = null; state.passwordVisible = false; state.detailError = ''; state.savedKey = '';
      state.mobileDetail = true;
      clearGenerator(); render();
      break;
    }
    case 'edit-entry': if (entry) beginDraft(entry); break;
    case 'reveal-password':
      if (!entry || !state.unlocked) break;
      state.passwordVisible = !state.passwordVisible; renderDetail();
      break;
    case 'copy-entry-password': if (entry && state.unlocked) await copyText(entry.password, '账户密码已复制'); break;
    case 'quick-copy-password': {
      const target = state.entries.find(e => e.id === el.dataset.id);
      if (target && state.unlocked) await copyText(target.password, `已复制「${target.account}」的密码`);
      break;
    }
    case 'copy-account': if (entry) await copyText(entry.account, '账户已复制'); break;
    case 'copy-url': if (entry?.url) await copyText(entry.url, '网址已复制'); break;
    case 'open-site': {
      const raw = (el.dataset.href || '').trim();
      if (!raw) break;
      const candidate = /^[a-z][a-z\d+.-]*:/i.test(raw) ? raw : `https://${raw}`;
      let url;
      try { url = new URL(candidate); } catch { break; }
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) break;
      try {
        if (window.__TAURI__?.opener?.openUrl) await window.__TAURI__.opener.openUrl(url.href);
        else toast('在浏览器中打开：' + url.href);
      } catch { toast('请手动复制网址到浏览器打开', 'warn'); }
      break;
    }
    case 'delete-entry': if (entry) openVaultDialog('delete', {id:entry.id, error:'', busy:false}); break;
    case 'confirm-delete': await confirmDelete(); break;
    case 'generate-for-edit':
      if (!state.unlocked || state.saving) break;
      if (!state.draft) { if (!entry) break; beginDraft(entry); }
      openGenerator(state.draft.url ? 'pattern' : 'random', 'edit');
      break;
    case 'quick-random': await quickRandomFill(); break;
    case 'save-entry':
      if (dialog?.type === 'discard' && dialog.leave === 'editing-replace') { dialog = null; renderOverlay(); await saveDraft(); if (!isDirty()) beginDraft(); }
      else if (!dialog) await saveDraft();
      break;
    case 'cancel-edit': cancelEdit(true); break;
    case 'close-dialog':
      if (dialog?.busy) break;
      if (dialog?.type === 'discard-generator') { dialog = null; renderOverlay(); break; }
      if (generator) { dialog = null; closeGenerator(); break; }
      closeSpecificDialog(); break;
    case 'confirm-discard': if (dialog?.type === 'discard') await runLeave(dialog.leave); break;
    case 'confirm-generator-discard': dialog = null; closeGenerator(); break;
    case 'close-discard-generator': dialog = null; renderOverlay(); break;
    case 'close-generator':
      if (dialog?.type === 'discard-generator') { dialog = null; renderOverlay(); } else { tryCloseGenerator(); }
      break;
    case 'open-generator': openGenerator(); break;
    case 'open-access': await openSettingsDialog(); break;
    case 'unpin-widget': {
      if (!state.unlocked || dialog?.type !== 'settings' || !el.dataset.id) break;
      const targetKind = el.dataset.kind === 'note' ? 'note' : 'task';
      const targetId = el.dataset.id;
      try {
        await cli('widget_close', { kind: targetKind, id: targetId });
        dialog.pinned = (dialog.pinned || []).filter(item => !(item.kind === targetKind && item.id === targetId));
        renderOverlay();
        void window.__keynestWork?.refreshPins?.();
        toast(targetKind === 'task' ? '已从桌面任务卡移出这项任务' : '已从桌面收回这张便签');
      } catch (e) { toast(messageOf(e), 'error'); }
      break;
    }
    case 'set-default-page': await setDefaultPage(el.dataset.page); break;
    case 'set-widget-layer': await setWidgetLayer(el.dataset.layer); break;
    case 'set-exit-mode': await setExitMode(el.dataset.mode); break;
    case 'enable-password': openVaultDialog('enable-password', {vals:['','',''], error:'', busy:false}); break;
    case 'disable-password': openVaultDialog('disable-password', {vals:[''], error:'', busy:false}); break;
    case 'change-master': openVaultDialog('change-master', {vals:['','',''], error:'', busy:false}); break;
    case 'edit-hint': openVaultDialog('hint', {vals:['', state.hints.masterHint], error:'', busy:false}); break;
    case 'open-sync':
      if (!state.unlocked) break;
      await window.__keynestSync?.open(); break;
    case 'open-work-tasks':
    case 'open-work-notes':
      if (state.busy || dialog || generator) break;
    if (isDirty()) { toast('请先保存或取消当前修改', 'warn'); break; }
      {
        const wasOpen = Boolean(window.__keynestWork?.isOpen?.());
        await window.__keynestWork?.open(action === 'open-work-tasks' ? 'tasks' : 'notes');
        if (!wasOpen && window.__keynestWork?.isOpen?.()) setActivePage(action === 'open-work-tasks' ? 'tasks' : 'notes');
      }
      break;
    case 'lock-vault': await lockNow(true); break;
    case 'choose-path': {
      if (state.busy) break;
      state.busy = true;
      try {
        const loaded = await cli('choose_vault_path');
        state.busy = false;
        if (!loaded) break;
        dialog = null; clearGenerator();
        await getStatus();
        if (state.initialized && !state.passwordProtected && !state.unlocked) { await autoUnlock('startup'); break; }
        render();
        if (state.view === 'unlock') $('#unlock-password')?.focus();
      } catch (e) { state.busy = false; toast(messageOf(e), 'error'); render(); }
      break;
    }
    case 'recover-vault':
      state.busy = true;
      try {
        await cli('recover_vault');
        dialog = null; state.busy = false;
        await getStatus();
        if (state.initialized && !state.passwordProtected && !state.unlocked) { await autoUnlock('startup'); break; }
        render(); toast('已恢复上一版备份，请解锁检查');
      } catch (e) { state.busy = false; showAuthError(messageOf(e)); render(); }
      break;
    case 'retry-start': state.busy = true; state.view = 'loading'; state.authError = ''; render(); await startup(); break;
    case 'toggle-pass': {
      const input = el.closest('.input-wrap').querySelector('input'); const visible = input.type === 'password';
      input.type = visible ? 'text' : 'password'; el.innerHTML = icon(visible ? 'eye-off' : 'eye');
      el.title = visible ? '隐藏密码' : '显示密码'; el.setAttribute('aria-label', el.title); el.setAttribute('aria-pressed', String(visible));
      if (input.id === 'edit-password') { state.passwordVisible = visible; renderDetailState(); }
      break;
    }
    case 'generator-tab': {
      if (!generator || generator.tab === el.dataset.tab) break;
      if (generator.preview) generator.preview.password = '';
      generator.preview = null; generator.tab = el.dataset.tab; generator.request++; renderOverlay(); regenerate(); break;
    }
    case 'regenerate-password': await regenerate(); break;
    case 'random-preset': {
      if (!generator || generator.tab !== 'random') break;
      const preset = el.dataset.preset;
      generator.random.upper = true; generator.random.lower = true;
      generator.random.digits = preset !== 'letters';
      generator.random.symbols = preset === 'all';
      generator.preview = null; renderOverlay(); await regenerate();
      $(`.generator-panel .gen-preset[data-preset="${preset}"]`)?.focus(); break;
    }
    case 'remember-pattern': {
      if (!generator || generator.tab !== 'pattern' || generator.remembering) break;
      if (!state.unlocked) { toast('解锁保险库后再保存规律', 'warn'); break; }
      syncPatternOptions();
      const name = $('#pattern-rule-name')?.value?.trim() || '';
      if (!name) { toast('请先给这条规律起个名字', 'warn'); $('#pattern-rule-name')?.focus(); break; }
      generator.ruleName = name; generator.remembering = true; renderOverlay();
      const signature = generator;
      try {
        const result = await cli('pattern_remember', { input: { id: signature.ruleId || null, name, options: structuredClone(signature.pattern) } });
        if (generator !== signature) break;
        state.patterns = result.patterns || [];
        signature.ruleId = result.saved?.id || signature.ruleId; signature.ruleName = result.saved?.name || name;
        signature.remembering = false; renderOverlay();
      toast('规律已加密保存在本机');
      } catch (e) { if (generator === signature) { signature.remembering = false; renderOverlay(); toast(messageOf(e), 'error'); } }
      break;
    }
    case 'use-pattern-rule': {
      if (!generator) break;
      const rule = state.patterns.find(r => r.id === el.dataset.id); if (!rule) break;
      generator.tab = 'pattern'; generator.pattern = structuredClone(rule.options);
      generator.pattern.policy ||= { requireUpper:false, requireLower:false, forbidSymbols:false };
      generator.ruleId = rule.id; generator.ruleName = rule.name; generator.preview = null; generator.request++;
      renderOverlay(); await regenerate();
      toast(`已载入规律「${rule.name}」`); break;
    }
    case 'forget-pattern': {
      if (!generator) break;
      const id = el.dataset.id;
      try {
        state.patterns = await cli('pattern_forget', { id });
        if (generator.ruleId === id) { generator.ruleId = null; generator.ruleName = ''; }
    renderOverlay(); toast('已忘记这条规律');
      } catch (e) { toast(messageOf(e), 'error'); }
      break;
    }
    case 'length-down': case 'length-up':
      if (!generator) break;
      generator.random.length = Math.max(8, Math.min(128, generator.random.length + (action === 'length-up' ? 1 : -1)));
      $('#random-length').value = generator.random.length; regenerate(); break;
    case 'copy-generator-password': if (generator?.preview?.password) await copyText(generator.preview.password, '密码已复制到剪贴板'); break;
    case 'fill-generated': useGeneratorPassword(); break;
    default: break;
  }
}

// ---------- widget handoff ----------
async function openRecordInApp(target) {
  if (!target || !['task','note'].includes(target.kind) || !state.unlocked) return;
    if (isDirty()) { toast('请先保存或取消当前修改', 'warn'); return; }
  state.pendingRecord = null;
  setActivePage(target.kind === 'task' ? 'tasks' : 'notes');
  try {
    await window.__keynestWork?.open(target.kind === 'task' ? 'tasks' : 'notes');
    await window.__keynestWork?.openRecord?.(target.kind, target.id);
  } catch (e) { toast('无法在应用内打开该记录：' + messageOf(e), 'error'); }
}

// ---------- DOM event wiring ----------
function activeTrapRoot() {
  if (exitPrompt) return $('#exit-root .dialog');
  const syncEl = $('#sync-panel');
  if (syncEl && syncEl.getAttribute('aria-hidden') === 'false') return syncEl;
  if (dialog && state.unlocked) return $('.modal-backdrop .dialog');
  if (generator) return $('.generator-panel');
  if (window.__keynestWork?.isOpen?.()) return $('#work-root .wk-modal');
  return null;
}
function trapTabKey(e) {
  const root = activeTrapRoot();
  if (!root) return;
  const nodes = Array.from(root.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])'))
    .filter(el => !el.hasAttribute('hidden') && (el.offsetWidth > 0 || el.offsetHeight > 0 || el === document.activeElement));
  if (!nodes.length) { e.preventDefault(); return; }
  const first = nodes[0], last = nodes[nodes.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && (active === first || !root.contains(active))) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && (active === last || !root.contains(active))) { e.preventDefault(); first.focus(); }
}
document.addEventListener('click', e => {
  const el = e.target;
  if (!el || !el.classList) return;
  if (el.classList.contains('modal-backdrop') && dialog && !dialog.busy) {
    if (dialog.type === 'discard-generator') { dialog = null; renderOverlay(); }
    else closeSpecificDialog();
    return;
  }
  if (el.id === 'overlay-root' && generator && !dialog) tryCloseGenerator();
});
document.addEventListener('click', e => {
  const target = e.target;
  if (!(target instanceof Element)) return;
  if (target.classList.contains('exit-backdrop')) {
    if (exitPrompt && !exitPrompt.busy) dismissExitPrompt();
    return;
  }
  const btn = target.closest('#exit-root [data-exit-action]');
  if (btn && !btn.disabled) void handleExitAction(btn.dataset.exitAction);
});
document.addEventListener('change', e => {
  if (e.target?.id === 'exit-remember' && exitPrompt) exitPrompt.remember = e.target.checked;
  else if (e.target?.id === 'setting-ask-on-exit') void setExitAsk(e.target.checked);
});
document.addEventListener('click', e => {
  const target = e.target.closest('[data-action]');
  if (!target || target.disabled) return;
  const action = target.dataset.action;
  if (action === 'open-site' || action === 'quick-random') e.preventDefault();
  if (target.closest('#sync-panel') && !target.dataset.syncAction) return;
  if ($('#sync-panel')?.getAttribute('aria-hidden') === 'false' && !target.dataset.syncAction && !target.closest('.modal-backdrop')) return;
  if ($('#overlay-root').classList.contains('modal-open') && !target.closest('.modal-backdrop')) return;
  if ($('#overlay-root').classList.contains('generator-open') && !target.closest('.generator-panel') && !target.closest('[data-action="open-generator"]')) return;
  void handleAction(action, target, e);
});
document.addEventListener('keydown', e => {
  if (e.key === 'Tab') { trapTabKey(e); return; }
  if (exitPrompt) {
    if (e.key === 'Escape' && !exitPrompt.busy) { e.preventDefault(); hideHelp(); dismissExitPrompt(); }
    return;
  }
  if (e.key === 'Escape') {
    hideHelp();
    if (generator && !dialog) { e.preventDefault(); tryCloseGenerator(); }
    else if (window.__keynestSync?.isOpen() && !dialog) { e.preventDefault(); window.__keynestSync.close(); }
    else if (dialog && !dialog.busy) {
      e.preventDefault();
      if (dialog.type === 'discard-generator') { dialog = null; renderOverlay(); }
      else { clearGenerator(); closeSpecificDialog(); }
    }
    return;
  }
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'k') {
    if (dialog || generator || window.__keynestSync?.isOpen?.()) return;
    if (window.__keynestWork?.isOpen?.()) { e.preventDefault(); window.__keynestWork.focusSearch?.(); return; }
    if (state.view === 'vault' && state.unlocked) { e.preventDefault(); const s = $('#search'); s?.focus(); s?.select?.(); }
    return;
  }
  if (mod && e.key.toLowerCase() === 'n') {
    if (dialog || generator || window.__keynestSync?.isOpen?.()) return;
    if (window.__keynestWork?.isOpen?.()) { e.preventDefault(); window.__keynestWork.newRecord?.(); return; }
    if (state.view === 'vault' && state.unlocked) {
      e.preventDefault();
      if (state.busy || state.draft) return;
      if (isDirty()) { toast('请先保存或取消当前修改', 'warn'); return; }
      beginDraft();
    }
    return;
  }
  if (mod && e.key.toLowerCase() === 's' && state.view === 'vault' && state.editingId) {
    e.preventDefault(); void saveDraft();
  }
});
document.addEventListener('submit', e => {
  e.preventDefault();
  if (e.target.id === 'auth-form') void submitAuth();
  else if (e.target.id === 'dialog-form') void submitPasswordDialog();
  else if (e.target.id === 'entry-form') void saveDraft();
});
document.addEventListener('input', e => {
  const el = e.target;
  if (generator && !dialog && ['new-pattern-prefix','new-pattern-url','new-pattern-extra','pattern-length'].includes(el.id)) { syncPatternOptions(); return; }
  if (window.__keynestSync?.isOpen() && !dialog) return;
  if (el.id === 'search' && state.view === 'vault') {
    state.search = el.value;
    const list = $('.list-pane'), caret = el.selectionStart;
    if (list) list.outerHTML = listPane(visibleEntries());
    const input = $('#search'); input.focus(); input.setSelectionRange(caret, caret);
    return;
  }
  if (dialog && ['master-set','master-set-confirm','master-set-hint','master-current','master-next','master-confirm','disable-current','hint-current','hint-value'].includes(el.id)) {
    const fields = dialog.type === 'enable-password' ? ['master-set','master-set-confirm','master-set-hint']
      : dialog.type === 'change-master' ? ['master-current','master-next','master-confirm']
      : dialog.type === 'disable-password' ? ['disable-current'] : ['hint-current','hint-value'];
    if (fields.includes(el.id)) { dialog.vals ||= []; dialog.vals[fields.indexOf(el.id)] = el.value; }
    return;
  }
  if (state.view === 'vault' && state.draft) {
    if (el.id === 'edit-account') state.draft.account = el.value;
    else if (el.id === 'edit-password') state.draft.password = el.value;
    else if (el.id === 'edit-url') state.draft.url = el.value;
    else if (el.id === 'edit-notes') state.draft.notes = el.value;
    else if (el.id === 'edit-hint') state.draft.hint = el.value;
    else return;
    state.detailError = ''; renderDetailState(); return;
  }
});
document.addEventListener('change', e => {
  const el = e.target;
  if (['random-length','pattern-length','pattern-source','pattern-ambiguous','pattern-require-upper','pattern-require-lower','pattern-forbid-symbols'].includes(el.id)) {
    if (el.id === 'random-length') syncRandomOptions(); else syncPatternOptions();
  }
});

// ---------- backend events ----------
if (window.__TAURI__?.event?.listen) {
  window.__TAURI__.event.listen('exit-requested', () => { openExitPrompt(); }).catch(() => {});
  window.__TAURI__.event.listen('vault-locked', () => {
    window.__keynestWork?.handleLocked?.();
    const auto = !state.passwordProtected;
    const wasUnlocked = state.unlocked;
    if (!wasUnlocked && !auto) return;
    lockEpoch++;
    state.unlocked = false; state.view = auto ? 'loading' : 'unlock'; state.authError = ''; state.busy = false;
    state.entries = []; state.draft = null; state.savedKey = ''; state.selectedId = null;
    state.editingId = null; state.passwordVisible = false; state.detailError = ''; state.search = '';
    state.patterns = []; state.unlockHintRevealed = false;
    dialog = null; clearGenerator();
    syncUiDismissOnLock();
    render();
    if (auto) {
      if (!pendingAndroidLock && document.hasFocus()) {
        setTimeout(() => { if (!state.passwordProtected && document.hasFocus() && !state.unlocked && state.view === 'loading') void tryAutoResume(); }, 80);
      }
      return;
    }
    if (!wasUnlocked) return;
    toast('已自动锁定', 'warn');
  }).catch(() => {});
  window.__TAURI__.event.listen('widget-open-record', ev => {
    const payload = ev.payload;
    if (!payload || !['task','note'].includes(payload.kind)) return;
    if (!state.unlocked) { state.pendingRecord = {kind:payload.kind, id:payload.id}; return; }
    void openRecordInApp({kind:payload.kind, id:payload.id});
  }).catch(() => {});
  window.__TAURI__.event.listen('vault-record-changed', ev => {
    if (!state.unlocked) return;
    if (ev.payload?.kind === 'task' || ev.payload?.kind === 'note') void window.__keynestWork?.reloadFromVault?.();
    if (ev.payload?.kind === 'entry') { void cli('sync_entries').then(entries => syncUiReloadEntries(entries)).catch(() => {}); }
  }).catch(() => {});
  window.__TAURI__.event.listen('widget-list-changed', () => {
    void window.__keynestWork?.refreshPins?.();
  }).catch(() => {});
}
if (typeof window !== 'undefined') window.__keynestIsProtected = () => state.passwordProtected;

window.addEventListener('focus', () => { if (!state.passwordProtected && !state.unlocked && state.view === 'loading') void tryAutoResume(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.passwordProtected && !state.unlocked && state.view === 'loading') void tryAutoResume(); });

// Contextual "?" help tips: one floating tooltip shared by every surface.
let helpTrigger = null;
function helpBubble() {
  let el = document.getElementById('help-tip-pop');
  if (!el) {
    el = document.createElement('div');
    el.id = 'help-tip-pop';
    el.className = 'help-tip-pop';
    el.setAttribute('role', 'tooltip');
    document.body.append(el);
  }
  return el;
}
function showHelp(trigger) {
  const text = trigger?.dataset?.help;
  if (!text) return;
  const pop = helpBubble();
  pop.textContent = text;
  pop.classList.add('show');
  helpTrigger = trigger;
  trigger.setAttribute('aria-describedby', 'help-tip-pop');
  const r = trigger.getBoundingClientRect();
  const p = pop.getBoundingClientRect();
  let left = r.left + r.width / 2 - p.width / 2;
  left = Math.max(10, Math.min(window.innerWidth - p.width - 10, left));
  let top = r.bottom + 8;
  if (top + p.height > window.innerHeight - 10) top = Math.max(10, r.top - p.height - 8);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;
}
function hideHelp() {
  if (helpTrigger) helpTrigger.removeAttribute('aria-describedby');
  helpTrigger = null;
  document.getElementById('help-tip-pop')?.classList.remove('show');
}
document.addEventListener('mouseover', e => { const t = e.target.closest?.('[data-help]'); if (t) showHelp(t); });
document.addEventListener('mouseout', e => { const t = e.target.closest?.('[data-help]'); if (t && !t.contains(e.relatedTarget)) hideHelp(); });
document.addEventListener('focusin', e => { const t = e.target.closest?.('[data-help]'); if (t && t.matches(':focus-visible')) showHelp(t); });
document.addEventListener('focusout', e => { if (e.target.closest?.('[data-help]')) hideHelp(); });
document.addEventListener('click', e => {
  const t = e.target.closest?.('[data-help]');
  if (!t) { hideHelp(); return; }
  e.preventDefault();
  const pop = document.getElementById('help-tip-pop');
  if (helpTrigger === t && pop?.classList.contains('show')) hideHelp(); else showHelp(t);
});
window.addEventListener('scroll', hideHelp, true);
window.addEventListener('resize', hideHelp);

document.addEventListener('contextmenu', e => {
  const text = e.target.closest('input,textarea,button');
  if (text || window.__TAURI__) e.preventDefault();
});

function syncUiPanelOpen() { const el = document.getElementById('sync-panel'); return Boolean(el && el.getAttribute('aria-hidden') === 'false'); }
function syncUiReloadEntries(entries) {
  if (!state.unlocked || !Array.isArray(entries)) return;
  state.entries = entries;
  if (!state.entries.some(e => e.id === state.selectedId)) state.selectedId = state.entries[0]?.id || null;
  if (state.editingId && state.editingId !== 'new' && !state.entries.some(e => e.id === state.editingId)) { state.editingId = null; state.draft = null; state.savedKey = ''; }
  if (state.view === 'vault') render();
}
function syncUiDismissOnLock() {
  if (state.unlocked) return;
  dialog = null; clearGenerator();
  if (syncUiPanelOpen()) window.__TAURI__?.core?.invoke('sync_cancel_invite').catch(() => {});
}

window.__keynestAndroidLock = () => {
  lockEpoch++;
  if (window.__TAURI__?.core?.invoke) pendingAndroidLock = window.__TAURI__.core.invoke('android_lock_on_pause').catch(() => false);
  window.__keynestWork?.handleLocked?.();
  if (state.unlocked) {
    state.unlocked = false; state.view = state.passwordProtected ? 'unlock' : 'loading'; state.entries = [];
    state.draft = null; state.savedKey = ''; state.selectedId = null;
    state.editingId = null; state.passwordVisible = false;
    state.patterns = []; state.unlockHintRevealed = false;
    dialog = null; clearGenerator(); syncUiDismissOnLock(); render();
  }
};
window.__keynestLockNow = () => lockNow(true);
window.__keynestIsPerView = () => false;
window.__keynestIsPasswordless = () => !state.passwordProtected;
window.__keynestAutoResume = () => tryAutoResume();
