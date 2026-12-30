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
  { n: 1, cls: 'q1', short: '立即做', title: '重要且紧急' },
  { n: 2, cls: 'q2', short: '计划做', title: '重要不紧急' },
  { n: 3, cls: 'q3', short: '委托处理', title: '紧急不重要' },
  { n: 4, cls: 'q4', short: '稍后做', title: '不重要不紧急' },
];
const CATS = ['资料', '网址', '数据', '素材', '笔记', '其他'];
const TONES = ['sage', 'sky', 'amber', 'lilac', 'rose', 'slate'];
const toneForCategory = category => { const i = CATS.indexOf(category); return i < 0 ? 'slate' : TONES[i]; };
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
// Local view state for the task board (never persisted, never holds decrypted text).
let filter = 'all';           // all | today | done
const expanded = new Set();   // task ids whose details are unfolded
let adding = false;           // quick-add form is open
let pendingFocus = false;     // focus the quick-add input after the next paint
let promotedForInput = false; // desktop-layer card was lifted to type, park it again afterwards
let quickQuadrant = 2;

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
      <button type="button" class="wg-bar-btn ${top ? 'is-top' : 'is-desktop'}" data-wg="pin" title="${top ? '当前：置顶最上层（悬浮在其他窗口之上）· 点击改回贴在桌面' : '当前：贴在桌面（会被普通窗口覆盖）· 点击置顶最上层'}" aria-label="${top ? '当前置顶最上层，点击切换为贴在桌面' : '当前贴在桌面，点击切换为置顶最上层'}" aria-pressed="${top}">${icon(top ? 'pin' : 'desktop')}</button>
      <button type="button" class="wg-bar-btn" data-wg="open" data-id="${esc(openId)}" title="${isBoard ? (count > 1 ? '在牢坚果中打开第一项任务' : '在牢坚果中打开这条任务') : '在牢坚果中打开这条笔记'}" aria-label="在牢坚果中打开">${icon('open')}</button>
      <button type="button" class="wg-bar-btn" data-wg="collapse" title="收起为贴边细条" aria-label="收起挂件">${icon('chevron-up')}</button>
      <button type="button" class="wg-bar-btn wg-close" data-wg="close" title="${isBoard ? '取消固定全部任务并关闭任务卡（任务本身会保留）' : '取消固定并关闭这个便签（笔记会保留）'}" aria-label="${isBoard ? '取消固定全部任务并关闭任务卡' : '取消固定并关闭挂件'}">${icon('close')}</button>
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
  return `${barHtml()}<div class="wg-state"><span class="wg-state-art ${art === 'warn' ? 'warn' : ''}">${icon(iconName)}</span><h2>${esc(title)}</h2>${text ? `<p>${esc(text)}</p>` : ''}${extra}${action ? `<button type="button" class="wg-btn ${action === 'unlock' ? 'primary' : ''}" data-wg="${action}">${action === 'unlock' ? icon('lock') : ''}${esc(actionLabel)}</button>` : ''}</div>`;
}

// ---------- task board ----------
function dueInfo(task) {
  if (!task.dueDate || task.completed) return null;
  const today = todayIso();
  if (task.dueDate === today) return { label: `今天截止 · ${task.dueDate}`, tone: 'today' };
  if (task.dueDate < today) {
    const days = Math.round((new Date(today) - new Date(task.dueDate)) / 86400000);
    return { label: `${Number.isFinite(days) && days > 0 ? `已逾期 ${days} 天` : '已逾期'} · ${task.dueDate}`, tone: 'urgent' };
  }
  const days = Math.round((new Date(task.dueDate) - new Date(today)) / 86400000);
  if (days === 1) return { label: `明天截止 · ${task.dueDate}`, tone: '' };
  return { label: task.dueDate, tone: '' };
}
function progressHtml(tasks) {
  const done = tasks.filter(t => t.completed).length;
  const pct = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
  return `<div class="wg-progress" role="progressbar" aria-label="任务完成进度" aria-valuemin="0" aria-valuemax="${tasks.length}" aria-valuenow="${done}" aria-valuetext="已完成 ${done} / ${tasks.length} 项"><i style="width:${pct}%"></i></div>`;
}
function filterCounts(tasks) {
  const today = todayIso();
  return {
    all: tasks.length,
    today: tasks.filter(t => !t.completed && t.dueDate && t.dueDate <= today).length,
    done: tasks.filter(t => t.completed).length,
  };
}
function filterHtml(tasks) {
  const counts = filterCounts(tasks);
  return [['all', '全部'], ['today', '今天'], ['done', '已完成']].map(([key, label]) => `<button type="button" class="wg-filter-btn ${filter === key ? 'active' : ''}" role="tab" aria-selected="${filter === key}" data-wg="filter" data-filter="${key}">${label}<b>${counts[key]}</b></button>`).join('');
}
function taskCardHtml(task) {
  const n = Math.max(1, Math.min(4, Number(task.quadrant) || 1));
  const quad = QUADS[n - 1];
  const due = dueInfo(task);
  const notes = (task.noteIds || []).length;
  const mats = (task.materials || []).length;
  const open = expanded.has(task.id);
  const hasMore = Boolean(task.details || notes || mats || task.source);
  const meta = [
    `<span class="wg-q ${quad.cls}">Q${n} · ${quad.short}</span>`,
    due ? `<span class="wg-due-chip ${due.tone}">${icon('calendar')}${esc(due.label)}</span>` : '',
    notes ? `<span class="wg-attach" title="${notes} 条关联笔记">${icon('notes')}${notes}</span>` : '',
    mats ? `<span class="wg-attach" title="${mats} 份资料">${icon('clip')}${mats}</span>` : '',
  ].join('');
  const chips = [
    task.source ? `<span class="wg-chip">来源 · ${esc(task.source)}</span>` : '',
    notes ? `<span class="wg-chip">${icon('notes')}${notes} 条关联笔记</span>` : '',
    mats ? `<span class="wg-chip">${icon('clip')}${mats} 份资料</span>` : '',
  ].join('');
  return `<article class="wg-board-item ${task.completed ? 'is-done' : ''}" role="listitem" data-task-id="${esc(task.id)}">
    <div class="wg-task-row">
      <button type="button" class="wg-check ${task.completed ? 'on' : ''}" data-wg="toggle" data-id="${esc(task.id)}" title="${task.completed ? '恢复为未完成' : '标记为已完成'}" aria-label="${task.completed ? '恢复为未完成' : '标记为已完成'}：${esc(task.title)}" aria-pressed="${Boolean(task.completed)}">${task.completed ? icon('check') : ''}</button>
      <div class="wg-check-wrap">
        <div class="wg-title-row">
          <button type="button" class="wg-title-link" data-wg="open-task" data-id="${esc(task.id)}" title="在牢坚果中打开：${esc(task.title)}"><span class="wg-title ${task.completed ? 'done' : ''}">${esc(task.title)}</span></button>
          ${hasMore ? `<button type="button" class="wg-expand" data-wg="expand-task" data-id="${esc(task.id)}" aria-expanded="${open}" aria-label="${open ? '收起详情' : '展开详情'}" title="${open ? '收起详情' : '展开详情'}">${icon('chevron-down')}</button>` : ''}
          <button type="button" class="wg-unpin" data-wg="unpin" data-id="${esc(task.id)}" aria-label="从桌面移出：${esc(task.title)}" title="从桌面移出这项任务（仍保留在牢坚果中）">${icon('close')}</button>
        </div>
        <div class="wg-tags">${meta}</div>
        <div class="wg-details ${open ? 'is-open' : ''}"><div class="wg-details-inner">
          <div class="wg-text ${task.details ? '' : 'empty'}">${task.details ? richHtml(task.details) : '暂无补充详情'}</div>
          ${chips ? `<div class="wg-meta">${chips}</div>` : ''}
        </div></div>
      </div>
    </div>
  </article>`;
}
function emptyBoardHtml() {
  if (filter === 'today') return `<div class="wg-board-empty">${icon('calendar')}<strong>今天没有到期任务</strong><small>可以切换到「全部」查看其他待办，或现在添加一项。</small><button type="button" class="wg-link-btn" data-wg="filter" data-filter="all">查看全部任务</button></div>`;
  if (filter === 'done') return `<div class="wg-board-empty">${icon('check')}<strong>还没有已完成任务</strong><small>勾选一项任务，它会带着完成记录出现在这里。</small><button type="button" class="wg-link-btn" data-wg="filter" data-filter="all">查看待办任务</button></div>`;
  return `<div class="wg-board-empty">${icon('notes')}<strong>还没有任务</strong><small>在下面写下一件要做的事，回车即可添加到桌面卡。</small></div>`;
}
function quickAddHtml() {
  if (!adding) {
    return `<div class="wg-quick"><button type="button" class="wg-add-btn" data-wg="quick-add" title="在当前任务卡添加一项待办">${icon('plus')}<span>添加任务</span></button></div>`;
  }
  const opts = QUADS.map(q => `<option value="${q.n}" ${quickQuadrant === q.n ? 'selected' : ''}>Q${q.n}</option>`).join('');
  return `<div class="wg-quick"><form class="wg-quick-form" id="wg-quick-form" novalidate>
    <select class="wg-quick-q" id="wg-quick-q" title="新任务放到哪个象限" aria-label="新任务所在象限">${opts}</select>
    <input class="wg-quick-input" id="wg-quick-input" type="text" maxlength="160" autocomplete="off" placeholder="写下待办，回车添加" aria-label="任务标题" />
    <button type="submit" class="wg-quick-submit">添加</button>
  </form></div>`;
}
function taskBoardHtml(tasks) {
  const today = todayIso();
  let visible = tasks;
  if (filter === 'today') visible = tasks.filter(t => !t.completed && t.dueDate && t.dueDate <= today);
  else if (filter === 'done') visible = tasks.filter(t => t.completed);
  else visible = tasks.slice().sort((a, b) => Number(Boolean(a.completed)) - Number(Boolean(b.completed)));
  let rows = '';
  let sepShown = false;
  for (const task of visible) {
    if (filter === 'all' && task.completed && !sepShown) { rows += `<div class="wg-done-sep" aria-hidden="true"><span>已完成</span><i></i></div>`; sepShown = true; }
    rows += taskCardHtml(task);
  }
  if (!visible.length) rows = emptyBoardHtml();
  return `${barHtml()}
    ${progressHtml(tasks)}
    <div class="wg-toolbar"><div class="wg-filter" role="tablist" aria-label="筛选任务">${filterHtml(tasks)}</div></div>
    <main class="wg-body">
      <div class="wg-board ${visible.length ? '' : 'is-empty'}" role="list" aria-label="桌面任务">${rows}</div>
    </main>
    ${quickAddHtml()}`;
}

// ---------- note card ----------
function noteHtml(note) {
  const materials = note.materials || [];
  const body = note.body ? richHtml(note.body) : '<span class="muted">暂无正文</span>';
  const files = materials.map(m => {
    const local = m.local || {};
    const mode = local.available === false ? '文件不可用' : (local.modeLabel || '关联资料');
    return `<button type="button" class="wg-file" data-wg="open-note" title="在牢坚果中查看这条笔记及其资料"><span class="wg-file-icon">${icon('file')}</span><span class="wg-file-text"><strong>${esc(m.name || '未命名资料')}</strong><small>${esc(mode)}</small></span>${icon('arrow', 'wg-file-go')}</button>`;
  }).join('');
  const filesHtml = materials.length ? `<section class="wg-files" aria-label="关联资料"><h3 class="wg-files-head">${icon('folder')}<span>关联资料</span><b>${materials.length}</b></h3><div class="wg-file-list">${files}</div></section>` : '';
  return `${barHtml()}
    <main class="wg-body">
      <div class="wg-note-head"><span class="wg-cat">${esc(note.category || '资料')}</span><time class="wg-note-time">更新于 ${esc(fmtShort(note.updatedAt))}</time></div>
      <h1 class="wg-title wg-note-title" title="${esc(note.title)}">${esc(note.title)}</h1>
      ${note.sourceUrl ? `<button type="button" class="wg-url" data-wg="url" title="${esc(note.sourceUrl)}（在浏览器中打开）">${icon('globe')}<span>${esc(note.sourceUrl)}</span>${icon('open')}</button>` : ''}
      <div class="wg-note-body">${body}</div>
      ${filesHtml}
    </main>`;
}

function paint() {
  if (!payload) return;
  root.dataset.kind = kind;
  root.dataset.collapsed = collapsed ? 'true' : 'false';
  root.dataset.dock = dock;
  root.classList.toggle('wg-is-collapsed', collapsed);
  root.classList.toggle('wg-vertical', collapsed && (dock === 'left' || dock === 'right'));
  if (payload.state === 'ok' && kind === 'note' && payload.note) root.dataset.tone = toneForCategory(payload.note.category);
  else delete root.dataset.tone;

  const oldBody = root.querySelector('.wg-body');
  const scrollTop = oldBody ? oldBody.scrollTop : 0;
  const oldInput = root.querySelector('#wg-quick-input');
  const inputFocused = Boolean(oldInput && document.activeElement === oldInput);
  const draft = oldInput ? oldInput.value : '';
  const selStart = oldInput?.selectionStart ?? null;

  let html = '';
  if (collapsed) html = compactHtml();
  else if (payload.state === 'ok' && kind === 'task' && Array.isArray(payload.tasks)) html = taskBoardHtml(payload.tasks);
  else if (payload.state === 'ok' && kind === 'note' && payload.note) html = noteHtml(payload.note);
  else if (payload.state === 'locked') html = stateHtml('locked', '已锁定', '在主窗口输入主密码后自动恢复', '打开主窗口解锁', 'unlock', 'calm', 'lock');
  else if (payload.state === 'missing') html = stateHtml('missing', isBoard ? '任务已不存在' : '记录已不存在', '对应的任务或笔记已被删除', isBoard ? '取消固定全部任务' : '取消固定', 'close', 'warn', 'close');
  else if (payload.state === 'error') html = stateHtml('error', '暂时无法读取', payload.message || '请稍后重试', '重试', 'retry', 'warn', 'refresh');
  else html = stateHtml('loading', '正在准备挂件', '', '', '', 'calm', 'lock', '<div class="wg-skeleton" aria-hidden="true"><i></i><i></i><i></i></div>');
  root.innerHTML = html;

  const nextBody = root.querySelector('.wg-body');
  if (nextBody && !collapsed) nextBody.scrollTop = scrollTop;
  if (adding && !collapsed) {
    const input = root.querySelector('#wg-quick-input');
    if (input) {
      if (draft) input.value = draft;
      if (pendingFocus || inputFocused) {
        input.focus();
        if (selStart != null) { try { input.setSelectionRange(selStart, selStart); } catch {} }
      }
    }
  }
  pendingFocus = false;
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

// While typing in a desktop-layer card it floats briefly so the keyboard works;
// finishing, cancelling or leaving an empty input parks it back on the desktop.
async function beginQuickAdd() {
  if (adding || busy.has('add')) return;
  if (layer === 'desktop') {
    try {
      await invoke('widget_set_layer', { kind, id: firstTaskId(), layer: 'top' });
      layer = 'top';
      promotedForInput = true;
      try { if (typeof currentWindow.setFocus === 'function') await currentWindow.setFocus(); } catch {}
      toast('正在输入 · 添加后自动落回桌面');
    } catch (err) { toast(errText(err)); return; }
  }
  adding = true; pendingFocus = true; paint();
}
async function parkIfPromoted() {
  if (!promotedForInput) return;
  promotedForInput = false;
  if (layer !== 'top') return;
  try {
    await invoke('widget_set_layer', { kind, id: firstTaskId(), layer: 'desktop' });
    layer = 'desktop';
  } catch {}
}
async function submitQuickAdd() {
  if (busy.has('add') || !adding) return;
  const input = root.querySelector('#wg-quick-input');
  const title = (input?.value || '').trim();
  if (!title) { toast('先写下要添加的任务'); input?.focus(); return; }
  const qEl = root.querySelector('#wg-quick-q');
  quickQuadrant = Number(qEl?.value) || quickQuadrant || 2;
  busy.add('add');
  try {
    await invoke('widget_add_task', { title, quadrant: quickQuadrant });
    adding = false; pendingFocus = false;
    if (filter === 'done') filter = 'all';
    await parkIfPromoted();
    signature = ''; await refresh(true);
    toast('已添加到桌面任务卡');
  } catch (err) { toast(errText(err)); }
  finally { busy.delete('add'); }
}
async function cancelQuickAdd() {
  if (!adding) return;
  adding = false; pendingFocus = false;
  await parkIfPromoted();
  signature = ''; await refresh(true);
}

root.addEventListener('mousedown', e => {
  if (e.button !== 0) return;
  if (e.target.closest('button, input, select, a')) return;
  if (e.target.closest('.wg-bar, .wg-compact')) { e.preventDefault(); void startDragging(); }
});
root.addEventListener('change', e => {
  if (e.target?.id === 'wg-quick-q') quickQuadrant = Number(e.target.value) || quickQuadrant || 2;
});
root.addEventListener('submit', e => {
  if (e.target?.id !== 'wg-quick-form') return;
  e.preventDefault();
  void submitQuickAdd();
});
root.addEventListener('click', async e => {
  const button = e.target.closest('[data-wg]');
  if (!button || button.disabled) return;
  const action = button.dataset.wg;
  const targetId = button.dataset.id || (isBoard ? firstTaskId() : id);
  if (action === 'filter') { filter = ['all', 'today', 'done'].includes(button.dataset.filter) ? button.dataset.filter : 'all'; paint(); return; }
  if (action === 'expand-task') {
    const tid = button.dataset.id;
    if (!tid) return;
    if (expanded.has(tid)) expanded.delete(tid); else expanded.add(tid);
    paint();
    return;
  }
  if (action === 'quick-add') { await beginQuickAdd(); return; }
  if (action === 'pin') {
    if (busy.has('pin')) return; busy.add('pin');
    promotedForInput = false; adding = false;
    const nextLayer = layer === 'top' ? 'desktop' : 'top';
    try {
      const reply = await invoke('widget_set_layer', { kind, id: targetId, layer: nextLayer });
      layer = reply?.layer === 'top' ? 'top' : 'desktop';
      signature = ''; await refresh(true);
      toast(layer === 'top' ? '已置顶最上层' : '已贴回桌面');
    } catch (err) { toast(errText(err)); }
    finally { busy.delete('pin'); }
    return;
  }
  if (action === 'collapse' || action === 'expand') {
    if (busy.has('collapse')) return; busy.add('collapse');
    promotedForInput = false; adding = false; expanded.clear();
    const nextCollapsed = action === 'collapse';
    try {
      const reply = await invoke('widget_set_collapsed', { kind, id: targetId, collapsed: nextCollapsed });
      collapsed = Boolean(reply?.collapsed);
      dock = normalizeDock(reply?.dock);
      signature = ''; await refresh(true);
      toast(nextCollapsed ? '已收起为贴边细条' : '已展开挂件');
    } catch (err) { toast(errText(err)); }
    finally { busy.delete('collapse'); }
    return;
  }
  if (action === 'open' || action === 'unlock' || action === 'open-task' || action === 'open-note') {
    try { await invoke('widget_focus_main', { kind, id: targetId }); } catch (err) { toast(errText(err)); }
    return;
  }
  if (action === 'close') {
    promotedForInput = false; adding = false;
    try { await invoke('widget_close', { kind, id: isBoard ? '' : id }); } catch (err) { toast(errText(err)); }
    return;
  }
  if (action === 'unpin') {
    if (busy.has('unpin')) return; busy.add('unpin');
    try {
      await invoke('widget_close', { kind: 'task', id: targetId });
      expanded.delete(targetId);
      signature = ''; await refresh(true);
      toast('已从桌面移出 · 任务仍保留在牢坚果中');
    } catch (err) { toast(errText(err)); }
    finally { busy.delete('unpin'); }
    return;
  }
  if (action === 'retry') { signature = ''; await refresh(true); return; }
  if (action === 'toggle') {
    if (busy.has('toggle')) return; busy.add('toggle');
    try {
      const reply = await invoke('widget_toggle_task', { id: targetId });
      toast(reply?.completed ? '已完成 · 可在「已完成」中查看' : '已恢复为未完成');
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

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && adding) { e.preventDefault(); void cancelQuickAdd(); }
});
window.addEventListener('blur', () => {
  if (!adding || !promotedForInput) return;
  setTimeout(() => {
    if (!adding || !promotedForInput) return;
    const input = root.querySelector('#wg-quick-input');
    if (!input || !input.value.trim()) void cancelQuickAdd();
  }, 180);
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
  // A background layer change repaints the card; module-level view state (filter,
  // unfolded details) survives because paint() reads it every time.
  tauri.event.listen('widget-refresh', () => { void refresh(); }).catch(() => {});
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && !adding) void refresh(true); });
window.addEventListener('focus', () => { if (!adding) void refresh(true); });
