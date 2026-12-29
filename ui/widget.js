// 牢坚果 desktop widget renderer. Task widgets share one board window
// (`widget-task-<id>`) that can contain many pinned tasks; note widgets keep
// one window per note. The window label only selects the record kind, while
// all content is fetched through the backend so locking the vault or deleting
// a record is reflected immediately. No decrypted content is kept in window
// storage or preferences.
const tauri = window.__TAURI__;
const invoke = tauri.core.invoke;
const currentWindow = tauri.window.getCurrentWindow();
const root = document.getElementById('widget');
const toastRoot = document.getElementById('wg-toast');

const rest = currentWindow.label.startsWith('widget-') ? currentWindow.label.slice(7) : '';
const kind = rest.startsWith('task-') ? 'task' : rest.startsWith('note-') ? 'note' : '';
const id = kind ? rest.slice(kind.length + 1) : '';
const isBoard = kind === 'task';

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
const normalizeDock = value => ['left', 'right', 'top', 'bottom'].includes(value) ? value : '';
const DOCK_LABELS = { left: '左侧', right: '右侧', top: '顶部', bottom: '底部' };

const IMAGE_RE = /!\[([^\]]*)\]\((data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+)\)/g;
function richHtml(value) {
  const text = String(value ?? '');
  let html = '', last = 0, match;
  IMAGE_RE.lastIndex = 0;
  while ((match = IMAGE_RE.exec(text))) {
    if (match.index > last) html += esc(text.slice(last, match.index));
    html += `<figure class="wg-inline-figure"><img src="${esc(match[2])}" alt="${esc(match[1] || '图片')}" loading="lazy" /></figure>`;
    last = match.index + match[0].length;
  }
  if (last < text.length) html += esc(text.slice(last));
  return html;
}
let payload = null;
let layer = 'desktop';
let collapsed = false;
let dock = '';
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
const firstTaskId = () => payload?.tasks?.[0]?.id || id;
const taskCount = () => (Array.isArray(payload?.tasks) ? payload.tasks.length : 0);

function barHtml() {
  const top = layer === 'top';
  const count = isBoard ? taskCount() : 0;
  const openId = isBoard ? firstTaskId() : id;
  return `<header class="wg-bar" id="wg-bar">
    <span class="wg-mark" data-tauri-drag-region>${icon('nut')}</span>
    <span class="wg-kind" data-tauri-drag-region>${isBoard ? '任务挂件' : '笔记挂件'}${isBoard && count ? `<b class="wg-count">${count}</b>` : ''}<em class="wg-layer-tag ${top ? 'top' : ''}">${top ? '置顶最上层' : '贴在桌面'}</em></span>
    <span class="wg-grip" data-tauri-drag-region></span>
    <div class="wg-bar-actions">
      <button type="button" class="wg-bar-btn ${top ? 'active' : 'desktop-layer'}" data-wg="pin" title="${top ? '当前：置顶最上层（悬浮在其他窗口之上）· 点击改为贴在桌面' : '当前：贴在桌面（会被普通窗口覆盖）· 点击置顶最上层'}" aria-label="${top ? '当前置顶最上层，点击切换为贴在桌面' : '当前贴在桌面，点击切换为置顶最上层'}" aria-pressed="${top}">${icon(top ? 'pin' : 'desktop')}</button>
      <button type="button" class="wg-bar-btn" data-wg="open" data-id="${esc(openId)}" title="${isBoard ? (count > 1 ? '在牢坚果中打开第一项任务' : '在牢坚果中打开这条任务') : '在牢坚果中打开这条笔记'}" aria-label="在牢坚果中打开">${icon('open')}</button>
      <button type="button" class="wg-bar-btn" data-wg="collapse" title="收起挂件" aria-label="收起挂件">${icon('chevron-up')}</button>
      <button type="button" class="wg-bar-btn wg-close" data-wg="close" title="${isBoard ? '取消固定全部任务并关闭任务卡' : '取消固定并关闭挂件'}" aria-label="${isBoard ? '取消固定全部任务并关闭任务卡' : '取消固定并关闭挂件'}">${icon('close')}</button>
    </div>
  </header>`;
}
function compactLabel() {
  if (!payload) return '正在载入';
  if (payload.state === 'ok' && isBoard) return `任务 · ${taskCount()} 项`;
  if (payload.state === 'ok') return '笔记';
  if (payload.state === 'locked') return '已锁定';
  if (payload.state === 'missing') return isBoard ? '任务卡' : '笔记';
  if (payload.state === 'error') return '读取失败';
  return '正在载入';
}
function compactHtml() {
  const vertical = dock === 'left' || dock === 'right';
  return `<div class="wg-compact" data-vertical="${vertical}">
    <span class="wg-mark" data-tauri-drag-region>${icon('nut')}</span>
    <span class="wg-compact-label" data-tauri-drag-region title="${esc(compactLabel())}">${esc(compactLabel())}</span>
    <div class="wg-compact-actions">
      <button type="button" class="wg-compact-btn" data-wg="expand" title="展开挂件" aria-label="展开挂件">${icon('chevron-down')}</button>
      <button type="button" class="wg-compact-btn wg-close" data-wg="close" title="${isBoard ? '取消固定全部任务并关闭任务卡' : '取消固定并关闭挂件'}" aria-label="${isBoard ? '取消固定全部任务并关闭任务卡' : '取消固定并关闭挂件'}">${icon('close')}</button>
    </div>
  </div>`;
}
function stateHtml(kindName, title, text, actionLabel, action, art = 'warn', iconName = 'lock', extra = '') {
  return `${barHtml()}<div class="wg-state"><span class="wg-state-art ${art === 'warn' ? 'warn' : ''}">${icon(iconName)}</span><h2>${esc(title)}</h2><p>${esc(text)}</p>${action ? `<button type="button" class="wg-btn ${action === 'unlock' ? 'primary' : ''}" data-wg="${action}">${action === 'unlock' ? icon('lock') : ''}${esc(actionLabel)}</button>` : ''}${extra}</div>`;
}
function taskCardHtml(task) {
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
  return `<article class="wg-board-item ${task.completed ? 'is-done' : ''}" data-task-id="${esc(task.id)}">
    <div class="wg-task-row">
      <button type="button" class="wg-check ${task.completed ? 'on' : ''}" data-wg="toggle" data-id="${esc(task.id)}" title="${task.completed ? '恢复为未完成' : '标记为已完成'}" aria-label="${task.completed ? '恢复为未完成' : '标记为已完成'}" aria-pressed="${task.completed}">${task.completed ? icon('check') : ''}</button>
      <div class="wg-check-wrap">
        <div class="wg-tags"><span class="wg-q ${quad.cls}">Q${Number(task.quadrant) || 1} · ${quad.short}</span>${task.completed ? '<span class="wg-done-pill">已完成</span>' : ''}</div>
        <button type="button" class="wg-title-link" data-wg="open-task" data-id="${esc(task.id)}" title="在牢坚果中打开：${esc(task.title)}"><span class="wg-title ${task.completed ? 'done' : ''}">${esc(task.title)}</span></button>
      </div>
    </div>
    <p class="wg-text ${task.details ? '' : 'empty'}">${task.details ? richHtml(task.details) : '暂无详情'}</p>
    ${chips.trim() ? `<div class="wg-meta">${chips}</div>` : ''}
  </article>`;
}
function taskBoardHtml(tasks) {
  const list = tasks.map(taskCardHtml).join('');
  return `${barHtml()}
    <main class="wg-body"><div class="wg-board">${list || '<div class="wg-state"><h2>暂无任务</h2></div>'}</div></main>
    <footer class="wg-foot"><span>${tasks.length > 1 ? `${tasks.length} 项任务` : '更新于 ' + esc(fmtShort(tasks[0]?.updatedAt))}</span><span class="wg-brandtext">${icon('shield')}牢坚果 · 任务</span></footer>`;
}
function noteHtml(note) {
  const catIndex = Math.max(0, CATS.indexOf(note.category));
  const body = note.body ? richHtml(note.body) : '<span class="muted">暂无正文</span>';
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
    <footer class="wg-foot"><span></span><span class="wg-brandtext">${icon('shield')}牢坚果 · 笔记</span></footer>`;
}
function paint() {
  if (!payload) return;
  root.dataset.kind = kind;
  root.dataset.collapsed = collapsed ? 'true' : 'false';
  root.dataset.dock = dock;
  root.classList.toggle('wg-is-collapsed', collapsed);
  root.classList.toggle('wg-vertical', collapsed && (dock === 'left' || dock === 'right'));
  if (collapsed) { root.innerHTML = compactHtml(); return; }
  let html = '';
  if (payload.state === 'ok' && kind === 'task' && Array.isArray(payload.tasks)) html = taskBoardHtml(payload.tasks);
  else if (payload.state === 'ok' && kind === 'note' && payload.note) html = noteHtml(payload.note);
  else if (payload.state === 'locked') html = stateHtml('locked', '已锁定', '在主窗口输入主密码后自动恢复', '打开主窗口解锁', 'unlock', 'calm', 'lock');
  else if (payload.state === 'missing') html = stateHtml('missing', kind === 'task' ? '任务已不存在' : '记录已不存在', '对应的任务或笔记已被删除', isBoard ? '取消固定全部任务' : '取消固定', 'close', 'warn', 'close');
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
  const nextCollapsed = Boolean(next?.collapsed);
  const nextDock = normalizeDock(next?.dock);
  const previousDock = dock;
  const nextSignature = JSON.stringify([next, nextLayer, nextCollapsed, nextDock]);
  if (!force && nextSignature === signature) {
    layer = nextLayer; collapsed = nextCollapsed; dock = nextDock;
    return;
  }
  signature = nextSignature;
  payload = next;
  layer = nextLayer;
  collapsed = nextCollapsed;
  dock = nextDock;
  if (previousDock !== dock && dock) toast(`已吸附到屏幕${DOCK_LABELS[dock]}`);
  paint();
}
async function loadLayer() {
  try {
    const list = await invoke('widget_list');
    const pref = (Array.isArray(list) ? list : []).find(item => item.kind === kind && (isBoard || item.id === id));
    if (pref) {
      layer = pref.layer === 'top' ? 'top' : pref.layer === 'desktop' ? 'desktop' : (pref.pinned !== false ? 'top' : 'desktop');
      collapsed = Boolean(pref.collapsed);
      dock = normalizeDock(pref.dock);
    }
  } catch {}
}
async function startDragging() {
  try {
    await currentWindow.startDragging();
  } catch {}
}

root.addEventListener('mousedown', e => {
  if (e.button !== 0) return;
  if (e.target.closest('button')) return;
  if (e.target.closest('.wg-bar, .wg-compact')) { e.preventDefault(); void startDragging(); }
});
root.addEventListener('click', async e => {
  const button = e.target.closest('[data-wg]');
  if (!button || button.disabled) return;
  const action = button.dataset.wg;
  const targetId = button.dataset.id || (isBoard ? firstTaskId() : id);
  if (action === 'pin') {
    if (busy.has('pin')) return; busy.add('pin');
    const nextLayer = layer === 'top' ? 'desktop' : 'top';
    try {
      const reply = await invoke('widget_set_layer', { kind, id: targetId, layer: nextLayer });
      layer = reply?.layer === 'top' ? 'top' : 'desktop';
      signature = ''; await refresh(true);
      toast(layer === 'top' ? '已置顶最上层' : '已贴在桌面');
    } catch (err) { toast(errText(err)); }
    finally { busy.delete('pin'); }
    return;
  }
  if (action === 'collapse' || action === 'expand') {
    if (busy.has('collapse')) return; busy.add('collapse');
    const nextCollapsed = action === 'collapse';
    try {
      const reply = await invoke('widget_set_collapsed', { kind, id: targetId, collapsed: nextCollapsed });
      collapsed = Boolean(reply?.collapsed);
      dock = normalizeDock(reply?.dock);
      signature = ''; await refresh(true);
      toast(nextCollapsed ? '已收起挂件' : '已展开挂件');
    } catch (err) { toast(errText(err)); }
    finally { busy.delete('collapse'); }
    return;
  }
  if (action === 'open' || action === 'unlock') {
    try { await invoke('widget_focus_main', { kind, id: targetId }); } catch (err) { toast(errText(err)); }
    return;
  }
  if (action === 'open-task') {
    try { await invoke('widget_focus_main', { kind: 'task', id: targetId }); } catch (err) { toast(errText(err)); }
    return;
  }
  if (action === 'close') {
    try { await invoke('widget_close', { kind, id: isBoard ? '' : id }); } catch (err) { toast(errText(err)); }
    return;
  }
  if (action === 'retry') { signature = ''; await refresh(true); return; }
  if (action === 'toggle') {
    if (busy.has('toggle')) return; busy.add('toggle');
    try {
      const reply = await invoke('widget_toggle_task', { id: targetId });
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
if (tauri.event?.listen) {
  tauri.event.listen('widget-refresh', () => { void refresh(); }).catch(() => {});
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(true); });
window.addEventListener('focus', () => { void refresh(true); });
