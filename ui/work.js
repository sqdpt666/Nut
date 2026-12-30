// 牢坚果 workspace: four-quadrant tasks, source notes and local material mounts.
// Runs in the same embedded WebView as app.js; uses only explicit Tauri IPC.
const workRoot = document.getElementById('work-root');
if (workRoot) {
  const workInvoke = (name, args = {}) => window.__TAURI__.core.invoke(name, args);
  const wEsc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const wIcon = (name, cls = '') => `<svg class="icon ${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
  const wErr = e => typeof e === 'string' ? e : (e?.message || '操作未完成，请重试');
  const wHelp = (text, label = '说明') => `<button type="button" class="help-tip" data-help="${wEsc(text)}" aria-label="${wEsc(label)}">?</button>`;
  const W = {
    open: false, tab: 'tasks', data: null, loading: false, busy: false, error: '', notice: '',
    editing: null, selectedTaskId: null, selectedNoteId: null, mobileDetail: false,
    taskQuery: '', noteQuery: '', noteCategory: '全部', showDone: false, confirm: null,
    verifiedTask: null, verifiedNote: null, taskToken: null, noteToken: null, verifying: false,
    pins: new Set(), resume: null,
  };
  const perView = () => typeof window.__keynestIsPerView === 'function' && window.__keynestIsPerView();
  let noticeTimer = 0;
  const QUADS = [
    { n: 1, cls: 'q1', short: '立即做', title: '重要且紧急', sub: '马上处理', hint: '客户催办、故障、今天必须交付的事' },
    { n: 2, cls: 'q2', short: '计划做', title: '重要不紧急', sub: '安排推进', hint: '长期项目、准备资料、能力建设' },
    { n: 3, cls: 'q3', short: '委托处理', title: '紧急不重要', sub: '快速处理或委托', hint: '临时打扰、可转交的琐事' },
    { n: 4, cls: 'q4', short: '稍后做', title: '不重要不紧急', sub: '减少或延后', hint: '有空再看，不让它挤占今天' },
  ];
  const CATS = ['资料', '网址', '数据', '素材', '笔记', '其他'];
  const catClass = cat => 'cat-' + Math.max(0, CATS.indexOf(cat));
  const fmtTime = ms => {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return '—';
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const fmtShort = ms => {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return '—';
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const todayIso = () => { const d = new Date(); const p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
  const nf = text => String(text || '').toLocaleLowerCase();
  const WORK_BODY_MAX = 2000000;
  const IMAGE_RE = /!\[([^\]]*)\]\((data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+)\)/g;
  const plainBody = text => String(text ?? '').replace(/!\[[^\]]*\]\(data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+\)/g, '[图片]');
  const hasRichImages = text => {
    IMAGE_RE.lastIndex = 0;
    const yes = IMAGE_RE.test(String(text ?? ''));
    IMAGE_RE.lastIndex = 0;
    return yes;
  };
  const richTextHtml = (text, emptyHtml = '') => {
    const value = String(text ?? '');
    if (!value.trim()) return emptyHtml;
    let html = '', last = 0, match;
    IMAGE_RE.lastIndex = 0;
    while ((match = IMAGE_RE.exec(value))) {
      if (match.index > last) html += wEsc(value.slice(last, match.index));
      html += `<figure class="wk-inline-figure"><img src="${match[2]}" alt="${wEsc(match[1] || '图片')}" loading="lazy" /></figure>`;
      last = match.index + match[0].length;
    }
    if (last < value.length) html += wEsc(value.slice(last));
    return html || emptyHtml;
  };
  const snippet = (text, max = 82) => { const clean = plainBody(text).replace(/\s+/g, ' ').trim(); const chars = Array.from(clean); return chars.length > max ? chars.slice(0, max).join('') + '…' : clean; };

  function taskById(id) { return (W.data?.tasks || []).find(t => t.id === id) || null; }
  function noteById(id) { return (W.data?.notes || []).find(n => n.id === id) || null; }
  function fullTask(id) { return W.verifiedTask?.id === id ? W.verifiedTask : taskById(id); }
  function fullNote(id) { return W.verifiedNote?.id === id ? W.verifiedNote : noteById(id); }
  async function endGrant(token) { if (token) { try { await workInvoke('end_view', { token }); } catch {} } }
  function clearTaskVerification(revoke = true) {
    const token = W.taskToken;
    W.verifiedTask = null; W.taskToken = null;
    if (revoke && token) void endGrant(token);
  }
  function clearNoteVerification(revoke = true) {
    const token = W.noteToken;
    W.verifiedNote = null; W.noteToken = null;
    if (revoke && token) void endGrant(token);
  }
  function clearVerifications(revoke = true) { clearTaskVerification(revoke); clearNoteVerification(revoke); }
  async function verifyTaskFor(id, label = '', force = false) {
    const summary = taskById(id); if (!summary) return null;
    if (!perView()) return taskById(id);
    if (!force && W.verifiedTask?.id === id && W.taskToken) return W.verifiedTask;
    if (W.verifying) return null;
    W.verifying = true;
    try {
      const reply = await window.__keynestVerifyView({ kind: 'task', id, label: label || `查看任务「${summary.title}」的详情、备注与资料` });
      if (!reply?.task || !reply.token) return null;
      const old = W.taskToken;
      W.verifiedTask = reply.task; W.taskToken = reply.token;
      if (old && old !== reply.token) void endGrant(old);
      return reply.task;
    } finally { W.verifying = false; }
  }
  async function verifyNoteFor(id, label = '', force = false) {
    const summary = noteById(id); if (!summary) return null;
    if (!perView()) return noteById(id);
    if (!force && W.verifiedNote?.id === id && W.noteToken) return W.verifiedNote;
    if (W.verifying) return null;
    W.verifying = true;
    try {
      const reply = await window.__keynestVerifyView({ kind: 'note', id, label: label || `查看笔记「${summary.title}」的正文、资料与引用` });
      if (!reply?.note || !reply.token) return null;
      const old = W.noteToken;
      W.verifiedNote = reply.note; W.noteToken = reply.token;
      if (old && old !== reply.token) void endGrant(old);
      return reply.note;
    } finally { W.verifying = false; }
  }
  function absorbWorkResult(response, kind = null) {
    if (!response) return;
    W.data = response;
    if (!perView()) return;
    if (kind === 'task' && response.task) { W.verifiedTask = response.task; if (response.viewToken) W.taskToken = response.viewToken; }
    if (kind === 'note' && response.note) { W.verifiedNote = response.note; if (response.viewToken) W.noteToken = response.viewToken; }
  }
  function noteMap() { return new Map((W.data?.notes || []).map(n => [n.id, n])); }
  function guardDirty() {
    if (W.editing?.dirty) {
      W.notice = '';
      W.error = '当前有未保存的修改。请先点击“保存”，或点击“取消”放弃修改后再切换。';
      render();
      return false;
    }
    return true;
  }
  function clearMessages() { W.error = ''; W.notice = ''; }
  function payloadFromTask(t, overrides = {}) {
    return { title: t.title, details: t.details || '', quadrant: Number(t.quadrant), source: t.source || '', dueDate: t.dueDate || '', completed: Boolean(t.completed), noteIds: [...(t.noteIds || [])], ...overrides };
  }
  function payloadFromNote(n) { return { title: n.title, body: n.body || '', sourceUrl: n.sourceUrl || '', category: n.category || '资料' }; }

  async function refreshWorkspace(message = '') {
    try {
      const view = await workInvoke('work_get');
      if (!W.open) return;
      W.data = view;
      if (message) W.notice = message;
      W.error = '';
      reconcileSelection();
    } catch (e) { W.error = wErr(e); }
    render();
  }
  async function refreshPins(shouldRender = true) {
    try {
      const list = await workInvoke('widget_list');
      W.pins = new Set((Array.isArray(list) ? list : []).map(widget => `${widget.kind}:${widget.id}`));
    } catch { /* desktop widgets are optional; keep the current pin hints */ }
    if (shouldRender && W.open) render();
  }
  const isPinned = (kind, id) => W.pins.has(`${kind}:${id}`);
  function reconcileSelection() {
    if (!W.data) return;
    if (W.selectedTaskId && !taskById(W.selectedTaskId)) { W.selectedTaskId = null; if (!W.editing && W.tab === 'tasks') W.mobileDetail = false; }
    if (W.selectedNoteId && !noteById(W.selectedNoteId)) { W.selectedNoteId = null; if (!W.editing && W.tab === 'notes') W.mobileDetail = false; }
    if (W.editing?.id) {
      const exists = W.editing.kind === 'task' ? taskById(W.editing.id) : noteById(W.editing.id);
      if (!exists && !W.editing.dirty) { W.editing = null; W.error = '正在编辑的记录已被其他设备删除，或已不存在。'; W.mobileDetail = false; }
    }
  }

  async function open(tab = 'tasks') {
    if (!workRoot || !window.__TAURI__) return;
    if (W.open) { if ((tab === 'tasks' || tab === 'notes') && tab !== W.tab) await switchTab(tab); return; }
    const nextTab = tab === 'notes' ? 'notes' : 'tasks';
    const resume = W.resume && W.resume.tab === nextTab ? W.resume : null;
    if (W.resume && !resume) W.resume = null;
    W.open = true; W.tab = nextTab; W.data = null; W.editing = null;
    if (resume) {
      W.selectedTaskId = resume.selectedTaskId || null;
      W.selectedNoteId = resume.selectedNoteId || null;
      W.mobileDetail = Boolean(resume.mobileDetail);
      W.resume = null;
    } else {
      W.mobileDetail = false;
    }
    W.confirm = null;
    W.error = ''; W.notice = ''; W.busy = false; W.loading = true; W.taskQuery = ''; W.noteQuery = ''; W.noteCategory = '全部'; W.showDone = false;
    clearVerifications(false);
    workRoot.setAttribute('aria-hidden', 'false'); document.body.classList.add('work-open');
    window.__keynestWorkPageChanged?.(W.tab);
    render();
    try { W.data = await workInvoke('work_get'); await refreshPins(false); reconcileSelection(); }
    catch (e) { W.error = wErr(e); }
    finally { W.loading = false; render(); }
  }
  function clearDecryptedDom() {
    workRoot.setAttribute('aria-hidden', 'true');
    workRoot.innerHTML = '';
    document.body.classList.remove('work-open');
  }
  function handleLocked() {
    if (W.open) {
      W.resume = {
        tab: W.tab, selectedTaskId: W.selectedTaskId, selectedNoteId: W.selectedNoteId,
        mobileDetail: Boolean(W.mobileDetail),
      };
    }
    W.open = false; W.data = null; W.editing = null; W.selectedTaskId = null; W.selectedNoteId = null;
    W.confirm = null; W.busy = false; W.loading = false; W.error = ''; W.notice = ''; W.taskQuery = ''; W.noteQuery = ''; W.mobileDetail = false;
    clearVerifications(false); W.verifying = false;
    clearDecryptedDom();
  }
  async function reloadFromVault() {
    if (!W.open || !window.__TAURI__) return;
    try {
      const view = await workInvoke('work_get'); if (!W.open) return;
      W.data = view; await refreshPins(false);
      if (perView()) {
        clearVerifications();
        if (W.selectedTaskId && !taskById(W.selectedTaskId)) W.selectedTaskId = null;
        if (W.selectedNoteId && !noteById(W.selectedNoteId)) W.selectedNoteId = null;
        if (!W.editing) W.mobileDetail = false;
      }
      reconcileSelection(); render();
    }
    catch (e) { if (W.open) { W.error = wErr(e); render(); } }
  }
  function close() {
    if (!W.open || !guardDirty()) return;
    W.open = false; W.data = null; W.editing = null; W.confirm = null;
    clearVerifications(); clearDecryptedDom(); syncNav(null);
    window.__keynestWorkClosed?.();
  }
  async function lock() {
    if (W.editing?.dirty) { W.error = '当前有未保存的修改，请先保存或取消再锁定。'; render(); return; }
    if (typeof window.__keynestLockNow === 'function') { await window.__keynestLockNow(); if (W.open) handleLocked(); return; }
    try { await workInvoke('lock_vault'); } catch (e) { W.error = wErr(e); render(); return; }
    handleLocked();
  }
  async function switchTab(tab) {
    if (tab !== 'tasks' && tab !== 'notes') return;
    if (tab === W.tab) return;
    if (!guardDirty()) return;
    if (perView()) {
      if (W.tab === 'tasks') clearTaskVerification();
      else clearNoteVerification();
    }
    W.tab = tab; W.editing = null; W.confirm = null; W.mobileDetail = false; clearMessages(); render();
    window.__keynestWorkPageChanged?.(W.tab);
  }

  function syncNav(tab) {
    const items = document.querySelectorAll('.sidebar .nav-item');
    items.forEach(item => {
      const action = item.dataset.action;
      if (action === 'focus-list') item.classList.toggle('current', !tab);
      if (action === 'open-work-tasks') item.classList.toggle('current', tab === 'tasks');
      if (action === 'open-work-notes') item.classList.toggle('current', tab === 'notes');
    });
  }
  function render() {
    if (!W.open) return;
    if (W.notice) {
      const shown = W.notice;
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => { if (W.notice === shown) { W.notice = ''; if (W.open) render(); } }, 2600);
    } else clearTimeout(noticeTimer);
    syncNav(W.tab);
    const view = W.data ? renderPage() : (W.loading ? `<div class="wk-loading"><span class="wk-spinner">${wIcon('refresh')}</span><p>正在打开牢坚果工作区…</p></div>` : '');
    const banners = `${W.error ? `<div class="wk-banner error" role="alert">${wIcon('alert')}<span>${wEsc(W.error)}</span><button type="button" class="wk-icon-btn" data-work-action="clear-banner" aria-label="关闭提示">${wIcon('close')}</button></div>` : ''}${W.notice ? `<div class="wk-banner" role="status">${wIcon('check')}<span>${wEsc(W.notice)}</span><button type="button" class="wk-icon-btn" data-work-action="clear-banner" aria-label="关闭提示">${wIcon('close')}</button></div>` : ''}`;
    workRoot.innerHTML = `<div class="wk-app">${renderHeader()}${banners ? `<div class="wk-banner-wrap">${banners}</div>` : ''}<main class="wk-main" aria-busy="${W.busy || W.loading}">${view}</main>${renderConfirm()}</div>`;
    if (W.confirm) workRoot.querySelector('.wk-modal [data-work-action="cancel-confirm"]')?.focus();
  }
  function renderHeader() {
    const tasks = W.data?.tasks || []; const notes = W.data?.notes || [];
    const openTasks = tasks.filter(t => !t.completed).length;
    const protectedMode = typeof window.__keynestIsProtected === 'function' ? window.__keynestIsProtected() : true;
    return `<header class="wk-top">
      <div class="wk-brand"><span class="wk-brand-mark">${wIcon('nut')}</span><div><strong>牢坚果</strong><small>任务 · 笔记 · 资料</small></div></div>
      <nav class="wk-tabs" aria-label="工作区模块">
        <button type="button" class="wk-tab ${W.tab === 'tasks' ? 'active' : ''}" data-work-action="switch-tab" data-tab="tasks" ${W.tab === 'tasks' ? 'aria-current="page"' : ''}>${wIcon('task')}<span>任务</span>${W.data ? `<em>${openTasks}</em>` : ''}</button>
        <button type="button" class="wk-tab ${W.tab === 'notes' ? 'active' : ''}" data-work-action="switch-tab" data-tab="notes" ${W.tab === 'notes' ? 'aria-current="page"' : ''}>${wIcon('notes')}<span>笔记</span>${W.data ? `<em>${notes.length}</em>` : ''}</button>
      </nav>
      <div class="wk-top-actions">
        <button type="button" class="wk-head-btn" data-work-action="open-sync" title="局域网设备同步" aria-label="设备同步">${wIcon('globe')}<span>设备同步</span></button>
        <button type="button" class="wk-head-btn" data-work-action="close-work" title="返回账户管理" aria-label="返回账户管理">${wIcon('back')}<span>返回账户</span></button>
        ${protectedMode ? `<button type="button" class="wk-head-btn wk-lock-btn" data-work-action="lock-work" title="立即锁定" aria-label="立即锁定">${wIcon('lock')}</button>` : ''}
      </div>
    </header>`;
  }
  function renderConfirm() {
    if (!W.confirm) return '';
    let iconName = 'alert'; let title = '确认操作'; let text = ''; let confirmLabel = '确认'; let action = 'confirm-delete';
    if (W.confirm.type === 'discard') { iconName = 'edit'; title = '放弃未保存的修改？'; text = '放弃后无法恢复。'; confirmLabel = '放弃修改'; action = 'confirm-discard'; }
    else if (W.confirm.kind === 'task') { title = '删除这项任务？'; text = `「${W.confirm.title}」将从所有设备删除，并解除资料引用。本机文件保留。`; confirmLabel = '删除任务'; }
    else if (W.confirm.kind === 'note') { title = '删除这条笔记？'; text = `「${W.confirm.title}」将从所有设备删除，并解除任务引用。本机文件保留。`; confirmLabel = '删除笔记'; }
    return `<div class="wk-modal-backdrop" data-work-action="cancel-confirm"><div class="wk-modal" role="alertdialog" aria-modal="true" aria-labelledby="wk-modal-title"><span class="wk-modal-icon">${wIcon(iconName)}</span><h3 id="wk-modal-title">${wEsc(title)}</h3><p>${wEsc(text)}</p><div class="wk-modal-actions"><button type="button" class="wk-btn" data-work-action="cancel-confirm">取消</button><button type="button" class="wk-btn wk-danger" data-work-action="${action}">${wEsc(confirmLabel)}</button></div></div></div>`;
  }
  function renderPage() {
    if (W.tab === 'notes') return renderNotesPage();
    return renderTasksPage();
  }

  // ---------- Tasks ----------
  function taskHaystack(t, notes) {
    return nf([t.title, plainBody(t.details), t.source, t.dueDate, ...(t.materials || []).map(m => m.name), ...(t.noteIds || []).map(id => notes.get(id)?.title || '')].join(' '));
  }
  function dueBadge(t) {
    if (!t.dueDate || t.completed) return '';
    const today = todayIso();
    let label = t.dueDate;
    let urgent = t.dueDate <= today;
    if (t.dueDate === today) label = '今天截止';
    else if (t.dueDate < today) {
      const days = Math.round((new Date(today) - new Date(t.dueDate)) / 86400000);
      label = Number.isFinite(days) && days > 0 ? `已逾期 ${days} 天` : '已逾期';
    } else {
      const days = Math.round((new Date(t.dueDate) - new Date(today)) / 86400000);
      if (days === 1) label = '明天截止';
    }
    return `<span class="wk-chip wk-due ${urgent ? 'urgent' : ''}" title="${wEsc(t.dueDate)}">${wIcon('calendar')}${wEsc(label)}</span>`;
  }
  function dueOrder(t) {
    const due = t.dueDate || '9999-99-99';
    return `${due}|${String(9999999999999 - Number(t.updatedAt || 0)).padStart(13, '0')}`;
  }
  function taskCard(t, notes, done = false) {
    const liveNotes = (t.noteIds || []).filter(id => notes.has(id)).length;
    const mats = (t.materials || []).length;
    const meta = `${t.source ? `<span class="wk-chip">${wEsc(t.source)}</span>` : ''}${dueBadge(t)}${liveNotes ? `<span class="wk-chip">${wIcon('notes')}${liveNotes} 条笔记</span>` : ''}${mats ? `<span class="wk-chip">${wIcon('clip')}${mats} 份资料</span>` : ''}`;
    const quad = done ? `<span class="wk-qbadge ${QUADS[t.quadrant - 1]?.cls || 'q4'}">Q${Number(t.quadrant)}</span>` : '';
    return `<div class="wk-task-card ${done ? 'is-done' : ''}">
      <button type="button" class="wk-task-open" data-work-action="open-task" data-id="${wEsc(t.id)}" aria-label="查看任务：${wEsc(t.title)}">
        <span class="wk-task-line">${quad}<span class="wk-task-title">${wEsc(t.title)}</span>${isPinned('task', t.id) ? `<span class="wk-pin-mark" title="已挂到桌面任务卡" aria-label="已挂到桌面">${wIcon('pin')}</span>` : ''}</span>
        ${meta.trim() ? `<span class="wk-task-meta">${meta}</span>` : ''}
      </button>
      <button type="button" class="wk-round ${done ? 'checked' : ''}" data-work-action="toggle-task" data-id="${wEsc(t.id)}" title="${done ? '恢复为未完成' : '标记为已完成'}" aria-label="${done ? '恢复为未完成' : '标记为已完成'}：${wEsc(t.title)}">${done ? wIcon('check') : ''}</button>
    </div>`;
  }
  function renderTasksPage() {
    const tasks = W.data.tasks; const notes = noteMap();
    const q = nf(W.taskQuery).trim();
    const visible = tasks.filter(t => !q || taskHaystack(t, notes).includes(q));
    const open = visible.filter(t => !t.completed);
    const done = visible.filter(t => t.completed).sort((a, b) => b.updatedAt - a.updatedAt);
    const matrix = QUADS.map(quad => {
      const list = open.filter(t => Number(t.quadrant) === quad.n).sort((a, b) => dueOrder(a).localeCompare(dueOrder(b)));
      const empty = q ? `<p class="wk-quad-empty">无匹配任务</p>` : `<button type="button" class="wk-quad-empty wk-quad-quick" data-work-action="new-task" data-quadrant="${quad.n}" title="在「${quad.short}」新建任务">${wIcon('plus')}<span>添加任务</span></button>`;
      return `<section class="wk-quad ${quad.cls}" aria-label="${quad.title}">
        <header class="wk-quad-head"><span class="wk-quad-num">Q${quad.n}</span><div class="wk-quad-title"><h2>${quad.short}</h2><p><span class="wk-quad-long">${quad.title} · </span>${list.length} 项</p></div><button type="button" class="wk-quad-add" data-work-action="new-task" data-quadrant="${quad.n}" title="在「${quad.short}」新建任务" aria-label="在「${quad.short}」新建任务">${wIcon('plus')}</button></header>
        <div class="wk-quad-list">${list.length ? list.map(t => taskCard(t, notes)).join('') : empty}</div>
      </section>`;
    }).join('');
    const noMatches = tasks.length > 0 && visible.length === 0;
    const doneSection = W.showDone ? `<section class="wk-done-section"><header><h3>已完成 <span>${done.length}</span></h3><p>可随时恢复</p></header>${done.length ? `<div class="wk-done-list">${done.map(t => taskCard(t, notes, true)).join('')}</div>` : `<p class="wk-done-empty">${q ? '没有匹配的已完成任务' : '还没有已完成任务'}</p>`}</section>` : '';
    let detail = '';
    if (W.editing?.kind === 'task') detail = renderTaskEditor();
    else if (W.selectedTaskId && taskById(W.selectedTaskId)) {
      const summary = taskById(W.selectedTaskId);
      const verified = perView() ? (W.verifiedTask?.id === summary.id ? W.verifiedTask : null) : summary;
      detail = verified ? renderTaskView(verified, notes) : renderLockedWorkDetail('task', summary);
    } else detail = renderEmptyDetail('task');
    const hasDetail = Boolean(W.editing?.kind === 'task' || (W.selectedTaskId && taskById(W.selectedTaskId)));
    return `<div class="wk-page wk-tasks ${hasDetail ? 'has-detail' : ''} ${W.mobileDetail ? 'wk-detail-open' : ''}">
      <section class="wk-board-pane">
        <header class="wk-page-head"><div class="wk-page-title"><h1>四象限任务</h1>${wHelp('按重要与紧急程度把任务放进四个象限；点象限右上角的 + 可直接在该象限新建。')}</div><button type="button" class="wk-btn wk-primary" data-work-action="new-task" title="新建任务（Ctrl+N）" ${W.busy ? 'disabled' : ''}>${wIcon('plus')}<span>新建任务</span></button></header>
        <div class="wk-toolbar">
          <label class="wk-search">${wIcon('search')}<input id="wk-task-search" type="search" autocomplete="off" spellcheck="false" maxlength="120" placeholder="搜索任务、来源、笔记或资料" value="${wEsc(W.taskQuery)}" aria-label="搜索任务" aria-keyshortcuts="Control+K" />${W.taskQuery ? '' : '<kbd class="search-kbd" aria-hidden="true">Ctrl K</kbd>'}</label>
          <button type="button" class="wk-filter-toggle ${W.showDone ? 'active' : ''}" data-work-action="toggle-done" ${W.busy ? 'disabled' : ''} aria-pressed="${W.showDone}">${wIcon('check')}<span>已完成 ${tasks.filter(t => t.completed).length} 项</span><small>${W.showDone ? '收起' : '展开'}</small></button>
        </div>
        ${noMatches ? `<div class="wk-no-match">${wIcon('search')}<span>没有匹配「${wEsc(W.taskQuery.trim())}」的任务</span><button type="button" class="wk-link-btn" data-work-action="clear-task-search">清空搜索</button></div>` : ''}
        <div class="wk-matrix">${matrix}</div>
        ${doneSection}
      </section>
      <aside class="wk-detail-pane" aria-label="任务详情">${detail}</aside>
    </div>`;
  }
  function renderEmptyDetail(kind, withCta = true) {
    const task = kind === 'task';
    return `<div class="wk-empty-detail"><div class="wk-empty-art">${wIcon(task ? 'task' : 'notes')}</div><h2>${task ? '选择一项任务' : '选择一条笔记'}</h2><p>${task ? '从看板中点选任务，查看详情与资料。' : '从左侧选一条查看，或新建一条笔记。'}</p>${task || !withCta ? '' : `<button type="button" class="wk-btn wk-primary wk-empty-cta" data-work-action="new-note">${wIcon('plus')}<span>新建笔记</span></button>`}</div>`;
  }
  function renderLockedWorkDetail(kind, summary) {
    const task = kind === 'task';
    return `<div class="wk-empty-detail wk-verified-prompt"><div class="wk-empty-art wk-lock-art">${wIcon('shield')}</div><h2>这次查看需要验证</h2><p>为保护${task ? '任务' : '笔记'}「${wEsc(summary.title)}」的${task ? '详情、资料与关联内容' : '正文、资料与引用'}，请重新解锁保险库。</p><button type="button" class="wk-btn wk-primary" data-work-action="${task ? 'verify-task' : 'verify-note'}" data-id="${wEsc(summary.id)}">${wIcon('unlock')}解锁并查看</button></div>`;
  }
  function renderTaskView(t, notes) {
    const linked = (t.noteIds || []).map(id => notes.get(id)).filter(Boolean);
    const linkedHtml = linked.length ? linked.map(n => `<button type="button" class="wk-link-note" data-work-action="open-note" data-id="${wEsc(n.id)}">${wIcon('notes')}<span><strong>${wEsc(n.title)}</strong><small>${wEsc(n.category)} · ${wEsc(perView() ? '打开时验证并查看正文' : snippet(n.body, 54) || '暂无正文')}</small></span>${wIcon('chevron')}</button>`).join('') : '<p class="wk-hint">暂无关联笔记</p>';
    return `<article class="wk-detail wk-task-view">
      <header class="wk-detail-top"><button type="button" class="wk-icon-btn wk-mobile-back" data-work-action="task-back" aria-label="返回任务看板">${wIcon('back')}</button><div class="wk-detail-context"><span class="wk-context">任务详情</span><span class="wk-status-pill ${t.completed ? 'done' : ''}" id="wk-task-status-pill">${t.completed ? '已完成' : '进行中'}</span></div><div class="wk-detail-actions"><button type="button" class="wk-btn wk-sm wk-pin-toggle ${isPinned('task', t.id) ? 'is-pinned' : ''}" data-work-action="pin-task" data-id="${wEsc(t.id)}" title="${isPinned('task', t.id) ? '取消桌面挂件' : '挂到桌面'}" aria-pressed="${isPinned('task', t.id)}" ${W.busy ? 'disabled' : ''}>${wIcon('pin')}<span>${isPinned('task', t.id) ? '已挂桌面' : '挂到桌面'}</span></button><button type="button" class="wk-btn wk-sm" data-work-action="edit-task" data-id="${wEsc(t.id)}" ${W.busy ? 'disabled' : ''}>${wIcon('edit')}编辑</button><button type="button" class="wk-btn wk-sm wk-danger-ghost" data-work-action="delete-task" data-id="${wEsc(t.id)}" ${W.busy ? 'disabled' : ''}>${wIcon('trash')}删除</button></div></header>
      <div class="wk-detail-title-row" title="双击内容直接编辑"><span class="wk-qbadge ${QUADS[t.quadrant - 1]?.cls || 'q4'}">Q${t.quadrant}</span><h2>${wEsc(t.title)}</h2></div>
      <div class="wk-quad-caption">${wEsc(QUADS[t.quadrant - 1]?.title || '')} · ${wEsc(QUADS[t.quadrant - 1]?.short || '')}</div>
      <div class="wk-detail-body ${t.details ? '' : 'muted'}" title="双击内容直接编辑">${t.details ? richTextHtml(t.details) : '暂无补充详情'}</div>
      <dl class="wk-facts"><div><dt>来源</dt><dd>${t.source ? wEsc(t.source) : '<span class="muted">未填写</span>'}</dd></div><div><dt>截止日期</dt><dd>${t.dueDate ? `<span class="${!t.completed && t.dueDate < todayIso() ? 'wk-overdue' : ''}">${wEsc(t.dueDate)}</span>` : '<span class="muted">未设置</span>'}</dd></div><div><dt>最近更新</dt><dd title="${wEsc(fmtTime(t.updatedAt))}">${wEsc(fmtShort(t.updatedAt))}</dd></div></dl>
      <div class="wk-detail-foot"><button type="button" class="wk-toggle-done ${t.completed ? 'done' : ''}" data-work-action="toggle-task" data-id="${wEsc(t.id)}" ${W.busy ? 'disabled' : ''}>${wIcon('check')}<span>${t.completed ? '标记为未完成' : '标记为已完成'}</span></button></div>
      ${renderMaterials('task', t.id, t.materials || [])}
      <section class="wk-linked"><header><h3>${wIcon('notes')}关联笔记 <span>${linked.length}</span>${wHelp('删除笔记会自动解除链接。')}</h3></header>${linkedHtml}</section>
    </article>`;
  }
  function renderTaskEditor() {
    const e = W.editing; const d = e.draft; const existing = e.id ? fullTask(e.id) : null;
    const notes = W.data.notes || [];
    const linkedChecks = notes.length ? `<div class="wk-note-picks">${notes.map(n => `<label class="wk-check-card"><input type="checkbox" name="wk-task-note" value="${wEsc(n.id)}" ${d.noteIds.includes(n.id) ? 'checked' : ''} /><span>${wIcon('notes')}<span><strong>${wEsc(n.title)}</strong><small>${wEsc(n.category)} · ${wEsc(perView() ? '打开时验证并查看正文' : snippet(n.body, 42) || '暂无正文')}</small></span></label>`).join('')}</div>` : '<p class="wk-hint">暂无笔记</p>';
    const qOptions = QUADS.map(q => `<label class="wk-quad-option ${q.cls}"><input type="radio" name="wk-task-quadrant" value="${q.n}" ${Number(d.quadrant) === q.n ? 'checked' : ''} /><span><b>Q${q.n} · ${q.short}</b><small>${q.title}</small></span></label>`).join('');
    return `<form class="wk-detail wk-editor" id="wk-task-form" novalidate>
      <header class="wk-detail-top"><button type="button" class="wk-icon-btn wk-mobile-back" data-work-action="cancel-edit" aria-label="取消并返回">${wIcon('back')}</button><div class="wk-detail-context"><span class="wk-context">${e.id ? '编辑任务' : '新建任务'}</span></div></header>
      <div class="wk-field"><label for="wk-task-title">任务标题 <em>必填</em></label><input id="wk-task-title" type="text" maxlength="160" autocomplete="off" placeholder="输入任务标题" value="${wEsc(d.title)}" /></div>
      <fieldset class="wk-field wk-quad-pick"><legend>放在哪个象限？</legend><div class="wk-quad-grid">${qOptions}</div></fieldset>
      <div class="wk-two"><div class="wk-field"><label for="wk-task-source">任务来源 <span>选填</span></label><input id="wk-task-source" type="text" maxlength="40" list="wk-source-list" autocomplete="off" placeholder="口头 / 微信 / ERP / 邮件" value="${wEsc(d.source)}" /><datalist id="wk-source-list"><option value="口头"></option><option value="微信"></option><option value="ERP"></option><option value="邮件"></option><option value="会议"></option><option value="其他"></option></datalist></div><div class="wk-field"><label for="wk-task-due">截止日期 <span>选填</span></label><input id="wk-task-due" type="date" value="${wEsc(d.dueDate)}" /></div></div>
      <label class="wk-complete-check"><input id="wk-task-completed" type="checkbox" ${d.completed ? 'checked' : ''} /><span>${wIcon('check')}已完成</span></label>
      <div class="wk-field wk-body-field"><label for="wk-task-details">补充详情 <span>选填 · 可直接粘贴图片</span></label><textarea id="wk-task-details" class="wk-rich-input" rows="5" maxlength="${WORK_BODY_MAX}" placeholder="补充说明，或直接粘贴图片…">${wEsc(d.details)}</textarea><div class="wk-rich-preview" data-rich-preview="task" aria-label="补充详情预览" ${hasRichImages(d.details) ? '' : 'hidden'}>${richTextHtml(d.details)}</div></div>
      <section class="wk-linked"><header><h3>可作为依据的笔记 <span>${notes.length}</span>${wHelp('勾选后可在任务详情中直接打开。')}</h3></header>${linkedChecks}</section>
      ${existing ? renderMaterials('task', existing.id, existing.materials || []) : renderPendingMaterials('任务')}
      <footer class="wk-editor-foot"><span class="wk-unsaved ${e.dirty ? 'dirty' : ''}">${e.dirty ? '有未保存的修改' : ''}</span><div><button type="button" class="wk-btn" data-work-action="cancel-edit">取消</button><button type="button" class="wk-btn wk-primary" data-work-action="save-task" ${W.busy ? 'disabled' : ''}>保存任务</button></div></footer>
    </form>`;
  }

  // ---------- Notes ----------
  function noteHaystack(n) { return nf([n.title, plainBody(n.body), n.sourceUrl, n.category, ...(n.materials || []).map(m => m.name)].join(' ')); }
  function noteCard(n, selected) {
    return `<button type="button" class="wk-note-card ${selected ? 'selected' : ''}" data-work-action="open-note" data-id="${wEsc(n.id)}" aria-pressed="${selected}">
      <span class="wk-note-card-top"><span class="wk-cat ${catClass(n.category)}">${wEsc(n.category)}</span><time>${wEsc(fmtShort(n.updatedAt))}</time></span>
      <strong>${wEsc(n.title)}</strong><span class="wk-note-preview">${wEsc(perView() ? (W.verifiedNote?.id === n.id ? (snippet(W.verifiedNote.body, 74) || '暂无正文') : '验证后查看正文') : (snippet(n.body, 74) || '暂无正文'))}</span>
      <span class="wk-note-card-foot">${n.sourceUrl ? `<span>${wIcon('globe')}${wEsc(hostLabel(n.sourceUrl))}</span>` : ''}${(n.materials || []).length ? `<span>${wIcon('clip')}${n.materials.length} 份资料</span>` : ''}${isPinned('note', n.id) ? `<span class="wk-pin-mark" title="已挂到桌面便签">${wIcon('pin')}桌面</span>` : ''}</span>
    </button>`;
  }
  function hostLabel(url) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return '来源网址'; } }
  function renderNotesPage() {
    const notes = [...W.data.notes].sort((a, b) => b.updatedAt - a.updatedAt);
    const q = nf(W.noteQuery).trim();
    const filtered = notes.filter(n => (W.noteCategory === '全部' || n.category === W.noteCategory) && (!q || noteHaystack(n).includes(q)));
    const list = filtered.map(n => noteCard(n, n.id === W.selectedNoteId && !W.editing)).join('');
    let detail = '';
    if (W.editing?.kind === 'note') detail = renderNoteEditor();
    else if (W.selectedNoteId && noteById(W.selectedNoteId)) {
      const summary = noteById(W.selectedNoteId);
      const verified = perView() ? (W.verifiedNote?.id === summary.id ? W.verifiedNote : null) : summary;
      detail = verified ? renderNoteView(verified) : renderLockedWorkDetail('note', summary);
    } else detail = renderEmptyDetail('note', notes.length > 0);
    const emptyList = notes.length === 0 && !W.editing && !W.selectedNoteId;
    return `<div class="wk-page wk-notes ${emptyList ? 'is-empty' : ''} ${W.mobileDetail ? 'wk-detail-open' : ''}">
      <aside class="wk-note-list-pane">
        <header class="wk-page-head"><div class="wk-page-title"><h1>笔记与资料</h1>${wHelp('正文加密保存并同步；挂载的本机文件只同步名称。')}</div><button type="button" class="wk-btn wk-primary" data-work-action="new-note" title="新建笔记（Ctrl+N）" ${W.busy ? 'disabled' : ''}>${wIcon('plus')}<span>新建笔记</span></button></header>
        <div class="wk-note-tools"><label class="wk-search">${wIcon('search')}<input id="wk-note-search" type="search" autocomplete="off" spellcheck="false" maxlength="120" placeholder="搜索标题或正文" value="${wEsc(W.noteQuery)}" aria-label="搜索笔记" aria-keyshortcuts="Control+K" /></label><select id="wk-note-category" class="wk-select wk-cat-select" aria-label="按分类筛选">${['全部', ...CATS].map(c => `<option value="${wEsc(c)}" ${W.noteCategory === c ? 'selected' : ''}>${c === '全部' ? '全部分类' : wEsc(c)}</option>`).join('')}</select></div>
        <div class="wk-note-list">${list || `<div class="wk-list-empty">${wIcon(notes.length ? 'search' : 'notes')}<h3>${notes.length ? '没有匹配的笔记' : '还没有笔记'}</h3>${notes.length ? '' : `<button type="button" class="wk-btn wk-primary wk-sm" data-work-action="new-note">${wIcon('plus')}新建笔记</button>`}</div>`}</div>
      </aside>
      <section class="wk-note-detail-pane" aria-label="笔记详情">${detail}</section>
    </div>`;
  }
  function renderNoteView(n) {
    const users = (W.data.tasks || []).filter(t => (t.noteIds || []).includes(n.id));
    const usedBy = users.length ? users.map(t => `<button type="button" class="wk-link-note" data-work-action="open-task" data-id="${wEsc(t.id)}">${wIcon('task')}<span><strong>${wEsc(t.title)}</strong><small>${wEsc(QUADS[t.quadrant - 1]?.title || '')} · ${t.completed ? '已完成' : '进行中'}</small></span>${wIcon('chevron')}</button>`).join('') : '<p class="wk-hint">暂无引用</p>';
    return `<article class="wk-detail wk-note-view">
      <header class="wk-detail-top"><button type="button" class="wk-icon-btn wk-mobile-back" data-work-action="note-back" aria-label="返回笔记列表">${wIcon('back')}</button><div><span class="wk-cat ${catClass(n.category)}">${wEsc(n.category)}</span><span class="wk-updated">更新于 ${wEsc(fmtTime(n.updatedAt))}</span></div><div class="wk-detail-actions"><button type="button" class="wk-btn wk-sm wk-pin-toggle ${isPinned('note', n.id) ? 'is-pinned' : ''}" data-work-action="pin-note" data-id="${wEsc(n.id)}" title="${isPinned('note', n.id) ? '取消桌面挂件' : '挂到桌面'}" aria-pressed="${isPinned('note', n.id)}" ${W.busy ? 'disabled' : ''}>${wIcon('pin')}<span>${isPinned('note', n.id) ? '已挂桌面' : '挂到桌面'}</span></button><button type="button" class="wk-btn wk-sm" data-work-action="edit-note" data-id="${wEsc(n.id)}" ${W.busy ? 'disabled' : ''}>${wIcon('edit')}编辑</button><button type="button" class="wk-btn wk-sm wk-danger-ghost" data-work-action="delete-note" data-id="${wEsc(n.id)}" ${W.busy ? 'disabled' : ''}>${wIcon('trash')}删除</button></div></header>
      <h2 class="wk-note-title" title="双击内容直接编辑">${wEsc(n.title)}</h2>
      ${n.sourceUrl ? `<button type="button" class="wk-source-link" data-work-action="open-url" data-url="${wEsc(n.sourceUrl)}" title="${wEsc(n.sourceUrl)}">${wIcon('globe')}<span>${wEsc(n.sourceUrl)}</span>${wIcon('arrow')}</button>` : ''}
      <div class="wk-note-body" title="双击内容直接编辑">${n.body ? richTextHtml(n.body) : '<p class="muted">暂无正文</p>'}</div>
      ${renderMaterials('note', n.id, n.materials || [])}
      <section class="wk-linked"><header><h3>被这些任务引用 <span>${users.length}</span>${wHelp('任务只保存引用；删除笔记会自动解除链接。')}</h3></header>${usedBy}</section>
    </article>`;
  }
  function renderNoteEditor() {
    const e = W.editing; const d = e.draft; const existing = e.id ? fullNote(e.id) : null;
    return `<form class="wk-detail wk-editor wk-note-editor" id="wk-note-form" novalidate>
      <header class="wk-detail-top"><button type="button" class="wk-icon-btn wk-mobile-back" data-work-action="cancel-edit" aria-label="取消并返回">${wIcon('back')}</button><div class="wk-detail-context"><span class="wk-context">${e.id ? '编辑笔记' : '新建笔记'}</span></div></header>
      <div class="wk-field"><label for="wk-note-title">笔记标题 <em>必填</em></label><input id="wk-note-title" type="text" maxlength="200" autocomplete="off" placeholder="输入笔记标题" value="${wEsc(d.title)}" /></div>
      <div class="wk-two"><div class="wk-field"><label for="wk-note-category-input">分类</label><select id="wk-note-category-input" class="wk-select">${CATS.map(c => `<option value="${c}" ${d.category === c ? 'selected' : ''}>${c}</option>`).join('')}</select></div><div class="wk-field"><label for="wk-note-url">参考网址 <span>选填</span></label><input id="wk-note-url" type="url" maxlength="2048" autocomplete="off" spellcheck="false" placeholder="https://…" value="${wEsc(d.sourceUrl)}" /></div></div>
      <div class="wk-field wk-body-field"><label for="wk-note-body">正文 <span>可直接粘贴图片</span></label><textarea id="wk-note-body" class="wk-rich-input" rows="13" maxlength="${WORK_BODY_MAX}" placeholder="输入正文，或直接粘贴图片…">${wEsc(d.body)}</textarea><div class="wk-rich-preview" data-rich-preview="note" aria-label="正文预览" ${hasRichImages(d.body) ? '' : 'hidden'}>${richTextHtml(d.body)}</div></div>
      ${existing ? renderMaterials('note', existing.id, existing.materials || []) : renderPendingMaterials('笔记')}
      <footer class="wk-editor-foot"><span class="wk-unsaved ${e.dirty ? 'dirty' : ''}">${e.dirty ? '有未保存的修改' : ''}</span><div><button type="button" class="wk-btn" data-work-action="cancel-edit">取消</button><button type="button" class="wk-btn wk-primary" data-work-action="save-note" ${W.busy ? 'disabled' : ''}>保存笔记</button></div></footer>
    </form>`;
  }

  // ---------- Materials ----------
  function renderPendingMaterials(subject) {
    return `<section class="wk-materials"><header><h3>${wIcon('clip')}资料挂载</h3><span class="wk-count">0 份</span></header><p class="wk-materials-empty">${W.data?.localFiles ? '保存后可添加资料' : '手机端仅显示资料名称'}</p></section>`;
  }
  function renderMaterials(kind, ownerId, materials) {
    const localFiles = Boolean(W.data?.localFiles);
    const items = (materials || []).map(m => {
      const local = m.local;
      if (!local) {
        const bindBtn = (mode, label) => `<button type="button" class="wk-tiny-btn" data-work-action="bind-material" data-kind="${kind}" data-id="${wEsc(ownerId)}" data-material="${wEsc(m.id)}" data-mode="${mode}" ${W.busy ? 'disabled' : ''}>${label}</button>`;
        return `<div class="wk-material remote"><span class="wk-material-icon">${wIcon('clip')}</span><div class="wk-material-info"><strong>${wEsc(m.name)}</strong><small>${wIcon('globe')}仅名称 · 本机未挂载</small></div><div class="wk-material-actions">${localFiles ? bindBtn('link', '映射到本机') + bindBtn('copy', '复制到本机') + bindBtn('move', '移动到本机') : '<span class="wk-tiny-note">仅名称</span>'}</div></div>`;
      }
      const path = String(local.path || '');
      const shortPath = path.length > 58 ? '…' + path.slice(-57) : path;
      return `<div class="wk-material ${local.available ? '' : 'missing'}"><span class="wk-material-icon">${wIcon('folder')}</span><div class="wk-material-info"><strong>${wEsc(m.name)}</strong><small><span class="wk-mode-badge">${wEsc(local.modeLabel || local.mode)}</span>${local.available ? (local.managed ? '资料目录副本' : '本机原文件') : '文件不可用'}</small><code title="${wEsc(path)}">${wEsc(shortPath)}</code></div><div class="wk-material-actions"><button type="button" class="wk-tiny-btn danger" data-work-action="detach-material" data-kind="${kind}" data-id="${wEsc(ownerId)}" data-material="${wEsc(m.id)}" ${W.busy ? 'disabled' : ''}>解除</button></div></div>`;
    }).join('');
    const add = localFiles ? `<div class="wk-material-add"><button type="button" class="wk-btn wk-sm" data-work-action="attach-material" data-kind="${kind}" data-id="${wEsc(ownerId)}" data-mode="link" ${W.busy ? 'disabled' : ''} title="只记录原文件位置">${wIcon('clip')}映射文件</button><button type="button" class="wk-btn wk-sm" data-work-action="attach-material" data-kind="${kind}" data-id="${wEsc(ownerId)}" data-mode="copy" ${W.busy ? 'disabled' : ''} title="复制到资料目录，原文件保留">${wIcon('copy')}复制进来</button><button type="button" class="wk-btn wk-sm" data-work-action="attach-material" data-kind="${kind}" data-id="${wEsc(ownerId)}" data-mode="move" ${W.busy ? 'disabled' : ''} title="移动到资料目录，原位置不再保留">${wIcon('arrow')}移动进来</button></div>` : '';
    const tip = wHelp('资料只同步名称；映射保留原文件，复制或移入会保存到资料目录（不额外加密）；解除引用不会删除文件。');
    return `<section class="wk-materials" aria-label="资料挂载"><header><h3>${wIcon('clip')}资料挂载 ${tip}</h3><span class="wk-count">${(materials || []).length} 份</span></header>${items ? `<div class="wk-material-list">${items}</div>` : `<p class="wk-materials-empty">${localFiles ? '暂无资料' : '暂无资料 · 仅同步名称'}</p>`}${add}</section>`;
  }

  // ---------- Actions ----------
  function beginTaskEdit(id, quadrant = 2, focusField = 'title') {
    if (!id && perView()) clearTaskVerification();
    const t = id ? fullTask(id) : null;
    const targetQuad = Number(quadrant) >= 1 && Number(quadrant) <= 4 ? Number(quadrant) : 2;
    W.editing = { kind: 'task', id: t?.id || null, dirty: false, draft: t ? payloadFromTask(t) : { title: '', details: '', quadrant: targetQuad, source: '', dueDate: '', completed: false, noteIds: [] } };
    W.selectedTaskId = t?.id || null; W.mobileDetail = true; clearMessages(); render();
    setTimeout(() => {
      const el = document.getElementById(focusField === 'details' ? 'wk-task-details' : 'wk-task-title');
      el?.focus();
      if (focusField === 'details' && el) { try { el.setSelectionRange(el.value.length, el.value.length); } catch {} }
    }, 0);
  }
  function beginNoteEdit(id, focusField = 'title') {
    if (!id && perView()) clearNoteVerification();
    const n = id ? fullNote(id) : null;
    W.editing = { kind: 'note', id: n?.id || null, dirty: false, draft: n ? payloadFromNote(n) : { title: '', body: '', sourceUrl: '', category: '资料' } };
    W.selectedNoteId = n?.id || null; W.mobileDetail = true; clearMessages(); render();
    setTimeout(() => {
      const el = document.getElementById(focusField === 'body' ? 'wk-note-body' : 'wk-note-title');
      el?.focus();
      if (focusField === 'body' && el) { try { el.setSelectionRange(el.value.length, el.value.length); } catch {} }
    }, 0);
  }
  function readTaskForm() {
    const val = id => document.getElementById(id)?.value || '';
    const quadrant = Number(document.querySelector('input[name="wk-task-quadrant"]:checked')?.value || 0);
    const noteIds = Array.from(document.querySelectorAll('input[name="wk-task-note"]:checked')).map(el => el.value);
    return { title: val('wk-task-title'), details: val('wk-task-details'), quadrant, source: val('wk-task-source'), dueDate: val('wk-task-due'), completed: Boolean(document.getElementById('wk-task-completed')?.checked), noteIds };
  }
  function readNoteForm() {
    const val = id => document.getElementById(id)?.value || '';
    return { title: val('wk-note-title'), category: val('wk-note-category-input'), sourceUrl: val('wk-note-url'), body: val('wk-note-body') };
  }
  function syncDraftFromDom() {
    if (!W.editing) return;
    if (W.editing.kind === 'task') {
      const d = W.editing.draft;
      const val = id => document.getElementById(id)?.value;
      if (val('wk-task-title') !== undefined) d.title = val('wk-task-title');
      if (val('wk-task-details') !== undefined) d.details = val('wk-task-details');
      if (val('wk-task-source') !== undefined) d.source = val('wk-task-source');
      if (val('wk-task-due') !== undefined) d.dueDate = val('wk-task-due');
      d.completed = Boolean(document.getElementById('wk-task-completed')?.checked);
      d.quadrant = Number(document.querySelector('input[name="wk-task-quadrant"]:checked')?.value || d.quadrant || 2);
      d.noteIds = Array.from(document.querySelectorAll('input[name="wk-task-note"]:checked')).map(el => el.value);
    } else {
      const d = W.editing.draft;
      const val = id => document.getElementById(id)?.value;
      if (val('wk-note-title') !== undefined) d.title = val('wk-note-title');
      if (val('wk-note-body') !== undefined) d.body = val('wk-note-body');
      if (val('wk-note-url') !== undefined) d.sourceUrl = val('wk-note-url');
      if (val('wk-note-category-input') !== undefined) d.category = val('wk-note-category-input');
    }
  }
  function updateRichPreview(kind) {
    const preview = document.querySelector(`[data-rich-preview="${kind}"]`);
    if (!preview || !W.editing) return;
    const value = kind === 'task' ? W.editing.draft.details : W.editing.draft.body;
    const show = hasRichImages(value);
    preview.hidden = !show;
    preview.innerHTML = show ? richTextHtml(value) : '';
  }
  function markEditingDirty() {
    if (!W.editing) return;
    syncDraftFromDom(); W.editing.dirty = true;
    const marker = document.querySelector('.wk-editor .wk-unsaved');
    if (marker) { marker.textContent = '有未保存的修改'; marker.classList.add('dirty'); }
    updateRichPreview(W.editing.kind);
  }
  const MAX_CLIPBOARD_DATA_URL = 240000;
  function fileAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });
  }
  function loadEditorImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片格式无法识别'));
      img.src = src;
    });
  }
  async function clipboardImageDataUrl(file) {
    if (!file || !/^image\/(?:png|jpeg|jpg|webp|bmp|gif)$/i.test(file.type || '')) throw new Error('不支持该图片格式');
    if (file.size > 30 * 1024 * 1024) throw new Error('图片超过 30MB');
    const src = await fileAsDataUrl(file);
    const img = await loadEditorImage(src);
    const sourceW = img.naturalWidth || 1, sourceH = img.naturalHeight || 1;
    const longest = Math.max(sourceW, sourceH);
    let maxSide = Math.min(1920, longest);
    let quality = 0.86;
    let mime = file.type === 'image/png' && file.size <= 140 * 1024 ? 'image/png' : 'image/jpeg';
    for (let attempt = 0; attempt < 10; attempt++) {
      const scale = Math.min(1, maxSide / longest);
      const width = Math.max(1, Math.round(sourceW * scale)), height = Math.max(1, Math.round(sourceH * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width; canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('无法处理图片');
      if (mime === 'image/jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, width, height); }
      ctx.drawImage(img, 0, 0, width, height);
      let url;
      try { url = canvas.toDataURL(mime, quality); }
      catch { mime = 'image/jpeg'; url = canvas.toDataURL(mime, quality); }
      if (/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(url) && url.length <= MAX_CLIPBOARD_DATA_URL) return url;
      if (mime === 'image/png') mime = 'image/jpeg';
      maxSide = Math.max(320, Math.round(maxSide * 0.8));
      quality = Math.max(0.55, quality - 0.06);
    }
    throw new Error('图片压缩后仍然过大');
  }
  function insertAtTextSelection(editor, text) {
    const start = editor.selectionStart ?? editor.value.length;
    const end = editor.selectionEnd ?? start;
    const before = editor.value.slice(0, start), after = editor.value.slice(end);
    const prefix = before && !before.endsWith('\n') ? '\n' : '';
    const suffix = after && !after.startsWith('\n') ? '\n' : '';
    editor.setRangeText(`${prefix}${text}${suffix}`, start, end, 'end');
    editor.dispatchEvent(new Event('input', { bubbles: true }));
  }
  async function saveTask() {
    if (!W.editing || W.editing.kind !== 'task' || W.busy) return;
    const editing = W.editing; const payload = readTaskForm();
    const isNew = !editing.id; const known = new Set((W.data?.tasks || []).map(t => t.id));
    W.busy = true; W.error = ''; W.notice = '';
    try {
      const response = isNew ? await workInvoke('work_task_create', { input: payload }) : await workInvoke('work_task_update', { id: editing.id, input: payload });
      let savedId = editing.id;
      if (isNew) { const created = response.tasks.find(t => !known.has(t.id)); savedId = created?.id || response.task?.id || null; if (perView()) clearTaskVerification(); }
      absorbWorkResult(response, 'task');
      W.editing = null; W.selectedTaskId = savedId; W.mobileDetail = true; W.notice = isNew ? '任务已创建' : '任务已保存';
    } catch (e) { W.error = wErr(e); }
    finally { W.busy = false; render(); }
  }
  async function saveNote() {
    if (!W.editing || W.editing.kind !== 'note' || W.busy) return;
    const editing = W.editing; const payload = readNoteForm();
    const isNew = !editing.id; const known = new Set((W.data?.notes || []).map(n => n.id));
    W.busy = true; W.error = ''; W.notice = '';
    try {
      const response = isNew ? await workInvoke('work_note_create', { input: payload }) : await workInvoke('work_note_update', { id: editing.id, input: payload });
      let savedId = editing.id;
      if (isNew) { const created = response.notes.find(n => !known.has(n.id)); savedId = created?.id || response.note?.id || null; if (perView()) clearNoteVerification(); }
      absorbWorkResult(response, 'note');
      W.editing = null; W.selectedNoteId = savedId; W.mobileDetail = true; W.notice = '笔记已保存';
    } catch (e) { W.error = wErr(e); }
    finally { W.busy = false; render(); }
  }
  async function toggleTask(id) {
    if (W.busy || W.verifying) return;
    let t = fullTask(id); if (!t) return;
    if (perView() && !(W.verifiedTask?.id === id && W.taskToken)) {
      const ok = await verifyTaskFor(id, `更改任务「${t.title}」的完成状态`);
      if (!ok) return;
      t = fullTask(id); if (!t) return;
    }
    const wasOpen = W.selectedTaskId === id && W.mobileDetail;
    W.busy = true; W.error = ''; W.notice = '';
    try {
      const response = await workInvoke('work_task_update', { id, input: payloadFromTask(t, { completed: !t.completed }) });
      absorbWorkResult(response, 'task');
      if (perView() && !wasOpen) clearTaskVerification();
      W.notice = t.completed ? '已恢复为未完成' : '已完成 · 移入已完成列表';
    }
    catch (e) { W.error = wErr(e); }
    finally { W.busy = false; render(); }
  }
  async function doDelete() {
    const c = W.confirm;
    if (!c || c.type !== 'delete' || W.busy) return;
    W.confirm = null; W.busy = true; W.error = ''; W.notice = '';
    try {
      const token = c.kind === 'task' ? W.taskToken : W.noteToken;
      const response = c.kind === 'task' ? await workInvoke('work_task_delete', { id: c.id }) : await workInvoke('work_note_delete', { id: c.id });
      absorbWorkResult(response, null);
      if (c.kind === 'task') { clearTaskVerification(false); if (W.selectedTaskId === c.id) W.selectedTaskId = null; W.notice = '任务已删除 · 本机资料保留'; }
      else { clearNoteVerification(false); if (W.selectedNoteId === c.id) W.selectedNoteId = null; W.notice = '笔记已删除 · 任务引用已解除'; }
      W.editing = null; W.mobileDetail = false;
    } catch (e) { W.error = wErr(e); }
    finally { W.busy = false; render(); }
  }
  async function attachMaterial(kind, id, mode) {
    if (W.busy) return;
    const token = kind === 'task' ? W.taskToken : W.noteToken;
    if (perView() && !token) { W.error = '本次验证已失效，请关闭详情后重新验证再挂载资料。'; render(); return; }
    W.busy = true; W.error = ''; W.notice = '';
    try {
      const response = await workInvoke('work_material_pick', { ownerKind: kind, ownerId: id, mode });
      if (response) { absorbWorkResult(response, kind); const labels = { link: '已映射原文件 · 仅同步名称', copy: '已复制到资料目录 · 仅同步名称', move: '已移入资料目录 · 仅同步名称' }; W.notice = labels[mode] || '资料已挂载'; }
    } catch (e) { W.error = wErr(e); }
    finally { W.busy = false; render(); }
  }
  async function bindMaterial(kind, id, materialId, mode) {
    if (W.busy) return;
    const token = kind === 'task' ? W.taskToken : W.noteToken;
    if (perView() && !token) { W.error = '本次验证已失效，请关闭详情后重新验证再关联资料。'; render(); return; }
    W.busy = true; W.error = ''; W.notice = '';
    try {
      const response = await workInvoke('work_material_bind', { ownerKind: kind, ownerId: id, materialId, mode });
      if (response) { absorbWorkResult(response, kind); W.notice = '已在本机挂载 · 仅同步名称'; }
    } catch (e) { W.error = wErr(e); }
    finally { W.busy = false; render(); }
  }
  async function detachMaterial(kind, id, materialId) {
    if (W.busy) return;
    const token = kind === 'task' ? W.taskToken : W.noteToken;
    if (perView() && !token) { W.error = '本次验证已失效，请关闭详情后重新验证再解除资料。'; render(); return; }
    W.busy = true; W.error = ''; W.notice = '';
    try { const response = await workInvoke('work_material_detach', { ownerKind: kind, ownerId: id, materialId }); absorbWorkResult(response, kind); W.notice = '已解除引用 · 文件仍保留'; }
    catch (e) { W.error = wErr(e); }
    finally { W.busy = false; render(); }
  }
  async function openNoteUrl(url) {
    if (!/^https?:\/\//i.test(url || '')) { W.error = '只允许打开 http 或 https 网址。'; render(); return; }
    try { if (window.__TAURI__?.opener?.openUrl) await window.__TAURI__.opener.openUrl(url); else window.open(url, '_blank', 'noopener'); }
    catch (e) { W.error = '无法打开来源网址：' + wErr(e); render(); }
  }
  // Pin / unpin the currently viewed record as an always-on-top desktop widget.
  async function togglePin(kind, id) {
    if (W.busy) return;
    const record = kind === 'task' ? taskById(id) : noteById(id);
    if (!record) { W.error = '这条记录不存在或已被删除。'; render(); return; }
    const key = `${kind}:${id}`;
    const pinned = W.pins.has(key);
    W.busy = true; W.error = ''; W.notice = '';
    try {
      if (pinned) {
        await workInvoke('widget_close', { kind, id });
        W.pins.delete(key);
        W.notice = kind === 'task' ? '已从桌面任务卡移出 · 任务仍保留' : '已从桌面收回便签 · 笔记仍保留';
      } else {
        const result = await workInvoke('widget_open', { kind, id });
        W.pins.add(key);
        W.notice = result?.existing
          ? (kind === 'task' ? '已在桌面任务卡中' : '便签已在桌面显示')
          : (kind === 'task' ? '已加入桌面任务卡 · 可直接勾选、筛选和添加任务' : '已挂到桌面 · 便签可拖动、收起，资料可直接点开');
      }
    } catch (e) { W.error = wErr(e); }
    finally { W.busy = false; render(); }
  }
  async function openRecord(kind, id) {
    if (!workRoot || !window.__TAURI__) return;
    if (kind !== 'task' && kind !== 'note') return;
    if (!W.open) await open(kind === 'task' ? 'tasks' : 'notes');
    if (!W.open || !W.data) return;
    if (W.editing?.dirty) {
      W.notice = '当前有未保存的修改，已保留；请先保存或取消，再打开挂件对应的记录。'; render(); return;
    }
    W.editing = null; W.confirm = null; clearMessages();
    if (kind === 'task') {
      if (!taskById(id)) { W.error = '这条任务不存在或已被删除。'; render(); return; }
      W.tab = 'tasks'; W.selectedTaskId = id; W.selectedNoteId = null;
    } else {
      if (!noteById(id)) { W.error = '这条笔记不存在或已被删除。'; render(); return; }
      W.tab = 'notes'; W.selectedNoteId = id; W.selectedTaskId = null;
    }
    W.mobileDetail = true; render();
    window.__keynestWorkPageChanged?.(W.tab);
  }
  function mobileBack(kind) {
    if (!guardDirty()) return;
    if (W.editing) { W.editing = null; clearMessages(); }
    if (kind === 'task') { W.selectedTaskId = null; clearTaskVerification(); } else { W.selectedNoteId = null; clearNoteVerification(); }
    W.mobileDetail = false; render();
  }
  function cancelEditing() {
    const wasNew = !W.editing?.id; const kind = W.editing?.kind;
    W.editing = null; W.confirm = null; clearMessages();
    if (wasNew) { if (kind === 'task') { W.selectedTaskId = null; if (perView()) clearTaskVerification(); } else { W.selectedNoteId = null; if (perView()) clearNoteVerification(); } W.mobileDetail = false; }
    render();
  }

  async function action(name, el) {
    switch (name) {
      case 'close-work': close(); break;
      case 'lock-work': await lock(); break;
      case 'open-sync': await window.__keynestSync?.open(); break;
      case 'switch-tab': await switchTab(el.dataset.tab); break;
      case 'clear-banner': clearMessages(); render(); break;
      case 'clear-task-search': W.taskQuery = ''; render(); break;
      case 'new-task': if (!guardDirty()) break; beginTaskEdit(null, Number(el.dataset.quadrant) || 2); break;
      case 'open-task': {
        if (W.busy || W.verifying) break;
        if (W.editing && W.editing.kind === 'task' && !W.editing.dirty) W.editing = null; else if (!guardDirty()) break;
        const t = taskById(el.dataset.id); if (!t) break;
        if (perView()) { const verified = await verifyTaskFor(t.id, '', true); if (!verified) break; }
        if (W.tab === 'tasks' && el.closest('.wk-link-note')) W.editing = null;
        W.tab = 'tasks'; W.selectedTaskId = t.id;
        W.editing = W.editing?.kind === 'note' && W.editing.dirty ? W.editing : null;
        if (W.verifiedNote || W.noteToken) clearNoteVerification();
        W.mobileDetail = true; clearMessages(); window.__keynestWorkPageChanged?.('tasks'); render(); break;
      }
      case 'verify-task': {
        if (W.verifying) break;
        const t = await verifyTaskFor(el.dataset.id, `查看任务「${taskById(el.dataset.id)?.title || ''}」的详情与资料`, true);
        if (t) { W.tab = 'tasks'; W.selectedTaskId = t.id; W.mobileDetail = true; clearMessages(); window.__keynestWorkPageChanged?.('tasks'); render(); }
        break;
      }
      case 'edit-task': {
        if (!guardDirty()) break;
        if (perView() && !(W.verifiedTask?.id === el.dataset.id && W.taskToken)) {
          const verified = await verifyTaskFor(el.dataset.id, `编辑任务「${taskById(el.dataset.id)?.title || ''}」`);
          if (!verified) break;
        }
        beginTaskEdit(el.dataset.id); break;
      }
      case 'save-task': await saveTask(); break;
      case 'delete-task': if (!guardDirty()) break; { const t = fullTask(el.dataset.id); if (t && (!perView() || (W.verifiedTask?.id === t.id && W.taskToken))) { W.confirm = { type: 'delete', kind: 'task', id: t.id, title: t.title }; render(); } } break;
      case 'toggle-task': await toggleTask(el.dataset.id); break;
      case 'toggle-done': W.showDone = !W.showDone; render(); break;
      case 'task-back': mobileBack('task'); break;
      case 'new-note': if (!guardDirty()) break; beginNoteEdit(null); break;
      case 'open-note': {
        if (W.busy || W.verifying) break;
        if (W.editing && W.editing.kind === 'note' && !W.editing.dirty) W.editing = null; else if (!guardDirty()) break;
        const n = noteById(el.dataset.id); if (!n) break;
        if (perView()) { const verified = await verifyNoteFor(n.id, '', true); if (!verified) break; }
        W.tab = 'notes'; W.selectedNoteId = n.id;
        W.editing = W.editing?.kind === 'task' && W.editing.dirty ? W.editing : null;
        if (W.verifiedTask || W.taskToken) clearTaskVerification();
        W.mobileDetail = true; clearMessages(); window.__keynestWorkPageChanged?.('notes'); render(); break;
      }
      case 'verify-note': {
        if (W.verifying) break;
        const n = await verifyNoteFor(el.dataset.id, `查看笔记「${noteById(el.dataset.id)?.title || ''}」的正文与资料`, true);
        if (n) { W.tab = 'notes'; W.selectedNoteId = n.id; W.mobileDetail = true; clearMessages(); window.__keynestWorkPageChanged?.('notes'); render(); }
        break;
      }
      case 'edit-note': {
        if (!guardDirty()) break;
        if (perView() && !(W.verifiedNote?.id === el.dataset.id && W.noteToken)) {
          const verified = await verifyNoteFor(el.dataset.id, `编辑笔记「${noteById(el.dataset.id)?.title || ''}」`);
          if (!verified) break;
        }
        beginNoteEdit(el.dataset.id); break;
      }
      case 'save-note': await saveNote(); break;
      case 'delete-note': if (!guardDirty()) break; { const n = fullNote(el.dataset.id); if (n && (!perView() || (W.verifiedNote?.id === n.id && W.noteToken))) { W.confirm = { type: 'delete', kind: 'note', id: n.id, title: n.title }; render(); } } break;
      case 'note-back': mobileBack('note'); break;
      case 'pin-task': await togglePin('task', el.dataset.id); break;
      case 'pin-note': await togglePin('note', el.dataset.id); break;
      case 'cancel-edit': if (W.editing?.dirty) { W.confirm = { type: 'discard' }; render(); } else cancelEditing(); break;
      case 'confirm-discard': cancelEditing(); break;
      case 'cancel-confirm': W.confirm = null; render(); break;
      case 'confirm-delete': await doDelete(); break;
      case 'attach-material': await attachMaterial(el.dataset.kind, el.dataset.id, el.dataset.mode); break;
      case 'bind-material': await bindMaterial(el.dataset.kind, el.dataset.id, el.dataset.material, el.dataset.mode); break;
      case 'detach-material': await detachMaterial(el.dataset.kind, el.dataset.id, el.dataset.material); break;
      case 'open-url': await openNoteUrl(el.dataset.url); break;
      default: break;
    }
  }

  document.addEventListener('click', e => {
    if (!W.open) return;
    const el = e.target.closest('[data-work-action]');
    if (!el) return;
    if (el.classList.contains('wk-modal-backdrop') && e.target.closest('.wk-modal')) return;
    if (el.disabled) return;
    e.preventDefault();
    void action(el.dataset.workAction, el);
  });
  document.addEventListener('input', e => {
    if (!W.open) return;
    const el = e.target;
    if (el.id === 'wk-task-search') { W.taskQuery = el.value; const pos = el.selectionStart; render(); const next = document.getElementById('wk-task-search'); if (next) { next.focus(); try { next.setSelectionRange(pos, pos); } catch {} } return; }
    if (el.id === 'wk-note-search') { W.noteQuery = el.value; const pos = el.selectionStart; render(); const next = document.getElementById('wk-note-search'); if (next) { next.focus(); try { next.setSelectionRange(pos, pos); } catch {} } return; }
    if (W.editing && el.closest('.wk-editor')) markEditingDirty();
  });
  document.addEventListener('change', e => {
    if (!W.open) return;
    const el = e.target;
    if (el.id === 'wk-note-category') { W.noteCategory = el.value; render(); return; }
    if (W.editing && el.closest('.wk-editor')) markEditingDirty();
  });
  document.addEventListener('paste', async e => {
    if (!W.open || !W.editing) return;
    const editor = e.target?.closest?.('.wk-rich-input');
    if (!editor) return;
    const files = [];
    for (const item of Array.from(e.clipboardData?.items || [])) {
      if (item.kind === 'file' && /^image\//i.test(item.type || '')) {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (!files.length) {
      for (const file of Array.from(e.clipboardData?.files || [])) {
        if (/^image\//i.test(file.type || '')) files.push(file);
      }
    }
    if (!files.length) return;
    e.preventDefault();
    const editorId = editor.id, kind = W.editing.kind;
    try {
      const tokens = [];
      for (const file of files.slice(0, 6)) tokens.push(`![图片](${await clipboardImageDataUrl(file)})`);
      const current = document.getElementById(editorId);
      if (!current || !W.editing) return;
      const payload = tokens.join('\n');
      if (current.value.length + payload.length + 2 > WORK_BODY_MAX) throw new Error('内容已达长度上限，无法再粘贴图片');
      insertAtTextSelection(current, payload);
      markEditingDirty();
      window.toast?.(tokens.length > 1 ? `已粘贴 ${tokens.length} 张图片` : '图片已粘贴');
    } catch (err) {
      window.toast?.('粘贴图片失败：' + wErr(err), 'error');
    }
  });
  document.addEventListener('dblclick', e => {
    if (!W.open || W.editing || W.busy || W.verifying) return;
    if (e.target.closest('button, a, input, textarea, select, [contenteditable="true"], .wk-editor, [data-work-action]')) return;
    const taskView = e.target.closest('.wk-task-view');
    if (taskView && W.selectedTaskId && taskById(W.selectedTaskId)) {
      if (!guardDirty()) return;
      beginTaskEdit(W.selectedTaskId, undefined, e.target.closest('.wk-detail-body') ? 'details' : 'title');
      return;
    }
    const noteView = e.target.closest('.wk-note-view');
    if (noteView && W.selectedNoteId && noteById(W.selectedNoteId)) {
      if (!guardDirty()) return;
      beginNoteEdit(W.selectedNoteId, e.target.closest('.wk-note-body') ? 'body' : 'title');
    }
  });
  document.addEventListener('submit', e => { if (W.open && e.target.closest('#work-root')) e.preventDefault(); });
  document.addEventListener('keydown', e => {
    if (!W.open) return;
    if (e.key === 'Escape') {
      if (W.confirm) { W.confirm = null; render(); e.preventDefault(); }
      else if (!W.editing && W.mobileDetail) { if (W.tab === 'tasks') mobileBack('task'); else mobileBack('note'); e.preventDefault(); }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && W.editing) {
      e.preventDefault();
      if (W.editing.kind === 'task') void saveTask(); else void saveNote();
    }
  });
  if (window.__TAURI__?.event?.listen) {
    window.__TAURI__.event.listen('vault-locked', () => { if (W.open) handleLocked(); }).catch(() => {});
  }
  function focusSearch() {
    if (!W.open) return;
    const el = document.getElementById(W.tab === 'notes' ? 'wk-note-search' : 'wk-task-search');
    el?.focus(); el?.select?.();
  }
  function newRecord() {
    if (!W.open || !W.data || W.editing || W.busy) return;
    if (!guardDirty()) return;
    if (W.tab === 'notes') beginNoteEdit(null); else beginTaskEdit(null, 2);
  }
  window.__keynestWork = { open, close, handleLocked, reloadFromVault, openRecord, refreshPins: () => refreshPins(true), isOpen: () => W.open, focusSearch, newRecord };
}
