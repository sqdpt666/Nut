// 牢坚果 desktop widget renderer. The window label is `widget-<kind>-<id>`;
// content is always fetched through the backend so locking the vault or
// deleting the record is reflected immediately, and no decrypted content is
// ever kept in window storage or preferences.
const tauri = window.__TAURI__;
const invoke = tauri.core.invoke;
const currentWindow = tauri.window.getCurrentWindow();
const root = document.getElementById('widget');
const toastRoot = document.getElementById('wg-toast');

const rest = currentWindow.label.startsWith('widget-') ? currentWindow.label.slice(7) : '';
const kind = rest.startsWith('task-') ? 'task' : rest.startsWith('note-') ? 'note' : '';
const id = kind ? rest.slice(kind.length + 1) : '';

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const errText = e => typeof e === 'string' ? e : (e?.message || '操作未完成，请重试');
const icon = (name, cls = '') => `<svg class="icon ${cls}" aria-hidden="true"><use href="#w-${name}"></use></svg>`;
const QUADS = [
  { cls: 'q1', short: '立即做', title: '重要且紧急' },
  { cls: 'q2', short: '计划做', title: '重要不紧急' },
  { cls: 'q3', short: '委托处理', title: '紧急不重要' },
  { cls: 'q4', short: '稍后做', title: '不重要不紧急' },
];
const CATS = ['资料', '网址', '数据', '素材', '笔记', '其他'];
const pad = n => String(n).padStart(2, '0');
const fmtShort = ms => {
  const d = new Date(Number(ms));
  if (!Number.isFinite(d.getTime())) return '—';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
function todayIso() { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function hostLabel(url) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return '来源网址'; } }

let payload = null;
let layer = 'desktop';
let signature = '';
let toastTimer = null;
const busy = new Set();

function toast(message) {
  if (!toastRoot) return;
  toastRoot.textContent = message;
  toastRoot.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastRoot.classList.remove('show'), 3200);
}

function barHtml() {
  const top = layer === 'top';
  return `<header class="wg-bar" id="wg-bar">
    <span class="wg-mark" data-tauri-drag-region>${icon('lock')}</span>
    <span class="wg-kind" data-tauri-drag-region>${kind === 'task' ? '任务挂件' : '笔记挂件'}<em class="wg-layer-tag ${top ? 'top' : ''}">${top ? '置顶最上层' : '贴在桌面'}</em></span>
    <span class="wg-grip" data-tauri-drag-region></span>
    <div class="wg-bar-actions">
      <button type="button" class="wg-bar-btn ${top ? 'active' : 'desktop-layer'}" data-wg="pin" title="${top ? '当前：置顶最上层（悬浮在其他窗口之上）· 点击改为贴在桌面' : '当前：贴在桌面（会被普通窗口覆盖）· 点击置顶最上层'}" aria-label="${top ? '当前置顶最上层，点击切换为贴在桌面' : '当前贴在桌面，点击切换为置顶最上层'}" aria-pressed="${top}">${icon(top ? 'pin' : 'desktop')}</button>
      <button type="button" class="wg-bar-btn" data-wg="open" title="在牢坚果中打开这条记录" aria-label="在牢坚果中打开">${icon('open')}</button>
      <button type="button" class="wg-bar-btn wg-close" data-wg="close" title="取消固定并关闭挂件" aria-label="取消固定并关闭挂件">${icon('close')}</button>
    </div>
  </header>`;
}
function stateHtml(kindName, title, text, actionLabel, action, art = 'warn', iconName = 'lock', extra = '') {
  return `${barHtml()}<div class="wg-state"><span class="wg-state-art ${art === 'warn' ? 'warn' : ''}">${icon(iconName)}</span><h2>${esc(title)}</h2><p>${esc(text)}</p>${action ? `<button type="button" class="wg-btn ${action === 'unlock' ? 'primary' : ''}" data-wg="${action}">${action === 'unlock' ? icon('lock') : ''}${esc(actionLabel)}</button>` : ''}${extra}</div>`;
}
function taskHtml(task) {
  const quad = QUADS[Math.max(0, Math.min(3, Number(task.quadrant) - 1))] || QUADS[3];
  const today = todayIso();
  const overdue = !task.completed && task.dueDate && task.dueDate <= today;
  const dueLabel = !task.dueDate ? '' : task.dueDate === today ? `今天截止 · ${task.dueDate}` : task.dueDate < today ? `已逾期 · ${task.dueDate}` : task.dueDate;
  const chips = [
    task.dueDate ? `<span class="wg-chip ${overdue ? 'urgent' : task.dueDate === today ? 'warn' : ''}">${icon('calendar')}${esc(dueLabel)}</span>` : '',
    task.source ? `<span class="wg-chip">来源 · ${esc(task.source)}</span>` : '',
    (task.noteIds || []).length ? `<span class="wg-chip">${icon('notes')}${task.noteIds.length} 条关联笔记</span>` : '',
    (task.materials || []).length ? `<span class="wg-chip">${icon('clip')}${task.materials.length} 份资料</span>` : '',
  ].join('');
  return `${barHtml()}
    <main class="wg-body">
      <div class="wg-task-row">
        <button type="button" class="wg-check ${task.completed ? 'on' : ''}" data-wg="toggle" title="${task.completed ? '恢复为未完成' : '标记为已完成'}" aria-label="${task.completed ? '恢复为未完成' : '标记为已完成'}" aria-pressed="${task.completed}">${task.completed ? icon('check') : ''}</button>
        <div class="wg-check-wrap">
          <div class="wg-tags"><span class="wg-q ${quad.cls}">Q${Number(task.quadrant) || 1} · ${quad.short}</span>${task.completed ? '<span class="wg-done-pill">已完成</span>' : ''}</div>
          <h1 class="wg-title ${task.completed ? 'done' : ''}" title="${esc(task.title)}">${esc(task.title)}</h1>
        </div>
      </div>
      <p class="wg-text ${task.details ? '' : 'empty'}">${task.details ? esc(task.details) : '没有补充详情，可在牢坚果中编辑补充。'}</p>
      ${chips.trim() ? `<div class="wg-meta">${chips}</div>` : ''}
    </main>
    <footer class="wg-foot"><span>更新于 ${esc(fmtShort(task.updatedAt))}</span><span class="wg-brandtext">${icon('shield')}牢坚果 · 任务</span></footer>`;
}
function noteHtml(note) {
  const catIndex = Math.max(0, CATS.indexOf(note.category));
  const body = note.body ? esc(note.body) : '<span class="muted">这条笔记还没有正文，可在牢坚果中编辑补充。</span>';
  const materials = (note.materials || []).length;
  const meta = materials ? `<span class="wg-chip">${icon('clip')}${materials} 份挂载资料</span>` : '';
  return `${barHtml()}
    <main class="wg-body">
      <div class="wg-note-head"><span class="wg-cat ${catIndex ? 'c' + catIndex : ''}">${esc(note.category || '资料')}</span><time class="wg-note-time">更新于 ${esc(fmtShort(note.updatedAt))}</time></div>
      <h1 class="wg-title wg-note-title" title="${esc(note.title)}">${esc(note.title)}</h1>
      ${note.sourceUrl ? `<button type="button" class="wg-url" data-wg="url" title="在系统浏览器中打开来源网址">${icon('globe')}<span>${esc(note.sourceUrl)}</span>${icon('open')}</button>` : ''}
      <div class="wg-note-body">${body}</div>
      ${meta ? `<div class="wg-meta">${meta}</div>` : ''}
    </main>
    <footer class="wg-foot"><span>来自本机保险库</span><span class="wg-brandtext">${icon('shield')}牢坚果 · 笔记</span></footer>`;
}
function paint() {
  if (!payload) return;
  root.dataset.kind = kind;
  let html = '';
  if (payload.state === 'ok' && kind === 'task' && payload.task) html = taskHtml(payload.task);
  else if (payload.state === 'ok' && kind === 'note' && payload.note) html = noteHtml(payload.note);
    else if (payload.state === 'locked') html = stateHtml('locked', '已锁定', '在主窗口输入主密码后自动恢复', '打开主窗口解锁', 'unlock', 'calm', 'lock');
    else if (payload.state === 'missing') html = stateHtml('missing', '记录已不存在', '对应的任务或笔记已被删除', '取消固定', 'close', 'warn', 'close');
    else if (payload.state === 'error') html = stateHtml('error', '暂时无法读取', payload.message || '请稍后重试', '重试', 'retry', 'warn', 'refresh');
  else html = stateHtml('loading', '正在准备挂件', '请稍候…', '', '', 'calm', 'lock');
  root.innerHTML = html;
}
async function refresh(force = false) {
  if (!kind || !id) { payload = { state: 'missing' }; paint(); return; }
  let next;
  try { next = await invoke('widget_get', { kind, id }); }
  catch (e) { next = { state: 'error', message: errText(e) }; }
  const nextLayer = next?.layer === 'top' ? 'top' : next?.layer === 'desktop' ? 'desktop' : layer;
  const nextSignature = JSON.stringify([next, nextLayer]);
  if (!force && nextSignature === signature) { layer = nextLayer; return; }
  signature = nextSignature;
  payload = next;
  layer = nextLayer;
  paint();
}
async function loadLayer() {
  try {
    const list = await invoke('widget_list');
    const pref = (Array.isArray(list) ? list : []).find(item => item.kind === kind && item.id === id);
    if (pref) layer = pref.layer === 'top' ? 'top' : pref.layer === 'desktop' ? 'desktop' : (pref.pinned !== false ? 'top' : 'desktop');
  } catch {}
}
async function startDragging() {
  try { await currentWindow.startDragging(); } catch {}
}

root.addEventListener('mousedown', e => {
  if (e.button !== 0) return;
  if (e.target.closest('button')) return;
  if (e.target.closest('.wg-bar')) { e.preventDefault(); void startDragging(); }
});
root.addEventListener('click', async e => {
  const button = e.target.closest('[data-wg]');
  if (!button || button.disabled) return;
  const action = button.dataset.wg;
  if (action === 'pin') {
    if (busy.has('pin')) return; busy.add('pin');
    const nextLayer = layer === 'top' ? 'desktop' : 'top';
    try {
      const reply = await invoke('widget_set_layer', { kind, id, layer: nextLayer });
      layer = reply?.layer === 'top' ? 'top' : 'desktop';
      signature = ''; await refresh(true);
      toast(layer === 'top' ? '已置顶最上层' : '已贴在桌面');
    } catch (err) { toast(errText(err)); }
    finally { busy.delete('pin'); }
    return;
  }
  if (action === 'open' || action === 'unlock') { try { await invoke('widget_focus_main', { kind, id }); } catch (err) { toast(errText(err)); } return; }
  if (action === 'close') { try { await invoke('widget_close', { kind, id }); } catch (err) { toast(errText(err)); } return; }
  if (action === 'retry') { signature = ''; await refresh(true); return; }
  if (action === 'toggle') {
    if (busy.has('toggle')) return; busy.add('toggle');
    try {
      const reply = await invoke('widget_toggle_task', { id });
      toast(reply?.completed ? '已完成' : '已恢复为未完成');
      signature = ''; await refresh(true);
    } catch (err) { toast(errText(err)); }
    finally { busy.delete('toggle'); }
    return;
  }
  if (action === 'url') {
    const url = payload?.note?.sourceUrl;
    if (!url || !/^https?:\/\//i.test(url)) return;
      try { await tauri.opener.openUrl(url); } catch (err) { toast('无法打开网址'); }
  }
});

if (!kind || !id) {
  payload = { state: 'missing' }; paint();
} else {
  void (async () => {
    await loadLayer();
    await refresh(true);
    setInterval(() => { if (!document.hidden) void refresh(); }, 900);
  })();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(true); });
window.addEventListener('focus', () => { void refresh(true); });
