// Real WebView2 acceptance for the four interaction enhancements:
// multi-task desktop board, edge snap + collapse, remembered workspace page,
// double-click editing and pasted images in task/note editors.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const exe = process.env.KEYNEST_E2E_EXE || resolve(root, 'target/debug/keynest.exe');
const out = resolve(root, '.test-results', 'features');
const shots = resolve(root, '.screenshots');
mkdirSync(out, { recursive: true }); mkdirSync(shots, { recursive: true });
const vault = resolve(out, 'features-e2e.kv'); const prefsPath = resolve(out, 'preferences.json'); const port = 9366;
const MASTER = 'Synthetic features master 29!';
const TASK_A = '任务卡：核对客户回款';
const TASK_B = '任务卡：整理交付清单';
const TASK_A_DETAILS = '任务卡详情 A：先核对回款，再同步财务。';
const TASK_B_DETAILS = '任务卡详情 B：确认仓库交付顺序。';
const NOTE_TITLE = '图片笔记：现场照片';
const NOTE_BODY = '现场记录如下：';
const N = JSON.stringify; const sleep = ms => new Promise(r => setTimeout(r, ms));
let child = null; const clients = []; let passed = 0;

class CDP {
  constructor(url, label = '') { this.url = url; this.label = label; this.id = 0; this.pending = new Map(); this.errors = []; }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((ok, bad) => { this.ws.addEventListener('open', ok, { once: true }); this.ws.addEventListener('error', () => bad(new Error('CDP socket failed')), { once: true }); });
    this.ws.addEventListener('message', ev => {
      const m = JSON.parse(String(ev.data));
      if (m.id) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result); }
      else if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; this.errors.push(d.exception?.description || d.text); }
      else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') this.errors.push(this.label + ': ' + m.params.entry.text);
    });
    for (const method of ['Runtime.enable', 'Log.enable', 'Page.enable']) await this.send(method);
    clients.push(this);
  }
  send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++this.id; this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async ev(expression) { const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.exceptionDetails) throw new Error(`[${this.label}] Browser expression failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`); return r.result.value; }
  async wait(expr, timeout = 15000, label = expr) {
    const until = Date.now() + timeout;
    while (Date.now() < until) { try { if (await this.ev(`Boolean(${expr})`)) return; } catch {} await sleep(100); }
    let detail = ''; try { detail = (await this.ev('document.body?.innerText?.slice(0,1400) || ""')).replace(/\s+/g, ' '); } catch {}
    throw new Error(`等待超时[${this.label}]：${label}；页面：${detail}`);
  }
  async click(sel) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing ${sel}');if(e.disabled)throw new Error('disabled ${sel}');e.click();return true;})()`); }
  async fill(sel, val) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing field ${sel}');const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;if(set)set.call(e,${N(val)});else e.value=${N(val)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`); }
  async text(sel) { return await this.ev(`document.querySelector(${N(sel)})?.innerText?.trim() ?? null`); }
  async shot(name, pause = 300) { await sleep(pause); const r = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true }); writeFileSync(resolve(shots, name + '.png'), Buffer.from(r.data, 'base64')); }
  close() { try { this.ws?.close(); } catch {} }
}
function stage(title) { passed++; process.stdout.write('PASS ' + title + '\n'); }
async function pages() { try { return await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch { return []; } }
async function attachWhere(predicate, labelName, timeout = 20000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    for (const page of (await pages()).filter(p => p.type === 'page' && p.webSocketDebuggerUrl)) {
      let probe = null;
      try {
        probe = new CDP(page.webSocketDebuggerUrl, 'probe');
        await probe.connect();
        const actual = await probe.ev('window.__TAURI__?.window?.getCurrentWindow?.().label ?? ""');
        if (predicate(actual)) {
          clients.splice(clients.indexOf(probe), 1);
          clients.push(probe); probe.label = labelName;
          return probe;
        }
      } catch {}
      if (probe) { probe.close(); clients.splice(clients.indexOf(probe), 1); }
    }
    await sleep(220);
  }
  throw new Error('找不到窗口：' + labelName);
}
const attachLabel = (label, name = label) => attachWhere(actual => actual === label, name);
const attachPrefix = (prefix, name = prefix) => attachWhere(actual => actual.startsWith(prefix), name);
async function labels() {
  const list = [];
  for (const p of (await pages()).filter(p => p.type === 'page')) {
    let probe = null;
    try { probe = new CDP(p.webSocketDebuggerUrl, 'probe'); await probe.connect(); list.push(await probe.ev('window.__TAURI__?.window?.getCurrentWindow?.().label ?? ""')); }
    catch {} finally { if (probe) { probe.close(); clients.splice(clients.indexOf(probe), 1); } }
  }
  return list;
}
async function launch() {
  child = spawn(exe, ['--vault', vault], { cwd: root, stdio: 'ignore', env: { ...process.env, KEYNEST_E2E_PREFERENCES_PATH: prefsPath, WEBVIEW2_USER_DATA_FOLDER: resolve(out, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
  const main = await attachLabel('main');
  await main.wait('document.readyState === "complete" && !!document.querySelector("#app")');
  return main;
}
async function stopChild() {
  for (const c of clients.splice(0)) c.close();
  if (child && child.exitCode === null) { child.kill(); await new Promise(r => { const t = setTimeout(r, 3500); child.once('exit', () => { clearTimeout(t); r(); }); }); }
  child = null;
  for (let i = 0; i < 40; i++) { const list = await pages(); if (!list.some(p => p.type === 'page')) break; await sleep(150); }
  await sleep(350);
}
const readPrefs = () => JSON.parse(readFileSync(prefsPath, 'utf8'));
let main = null;
const invoke = async (name, args = {}) => await main.ev(`window.__TAURI__.core.invoke(${N(name)}, ${N(args)})`);
const workGet = async () => await invoke('work_get');
async function quiet(page) { try { await page.ev(`document.getElementById('toast-root')?.replaceChildren(); document.getElementById('wg-toast')?.classList.remove('show'); document.querySelector('#work-root .wk-banner [data-work-action="clear-banner"]')?.click();`); await sleep(80); } catch {} }
async function pasteImage(page, selector) {
  return await page.ev(`(async()=>{
    const el=document.querySelector(${N(selector)}); if(!el) throw new Error('missing ${selector}');
    el.focus();
    const canvas=document.createElement('canvas'); canvas.width=160; canvas.height=100;
    const ctx=canvas.getContext('2d'); ctx.fillStyle='#1f6f63'; ctx.fillRect(0,0,160,100); ctx.fillStyle='#f5f0df'; ctx.fillRect(14,14,132,22); ctx.fillStyle='#d7b875'; ctx.fillRect(14,48,92,10);
    const blob=await new Promise(r=>canvas.toBlob(r,'image/png'));
    const file=new File([blob],'paste.png',{type:'image/png'});
    const dt=new DataTransfer(); dt.items.add(file);
    const event=new Event('paste',{bubbles:true,cancelable:true});
    Object.defineProperty(event,'clipboardData',{value:dt});
    el.dispatchEvent(event);
    return {items:dt.items.length};
  })()`);
}
async function moveWindow(page, x, y) {
  return await page.ev(`(async()=>{
    const w=window.__TAURI__.window.getCurrentWindow();
    if (window.__TAURI__.window.LogicalPosition) {
      await w.setPosition(new window.__TAURI__.window.LogicalPosition(${x},${y}));
    } else {
      await window.__TAURI__.core.invoke('plugin:window|set_position',{label:w.label,value:{Logical:{x:${x},y:${y}}}});
    }
    return true;
  })()`);
}

async function run() {
  if (!existsSync(exe)) throw new Error('missing executable ' + exe);
  for (const p of [vault, vault + '.bak', vault + '.new', prefsPath]) rmSync(p, { force: true });
  rmSync(resolve(out, 'webview'), { recursive: true, force: true });

  main = await launch();
  await main.wait('!!document.querySelector("#auth-form")', 12000, 'create form');
  await main.click('#auth-form button[type=submit]');
  await main.wait('!!document.querySelector(".shell .list-pane") && !document.querySelector("#auth-form")', 18000, 'vault created');

  // ---------- Task creation, double-click edit, pasted image ----------
  await main.click('.sidebar [data-action="open-work-tasks"]');
  await main.wait('!!document.querySelector("#work-root[aria-hidden=false] .wk-tasks")', 12000, 'tasks workspace');
  async function createTask(title, details, quadrant) {
    await main.click('.wk-page-head [data-work-action="new-task"]');
    await main.wait('!!document.querySelector("#wk-task-title")', 8000, 'task editor');
    await main.fill('#wk-task-title', title);
    await main.fill('#wk-task-details', details);
    await main.click(`input[name="wk-task-quadrant"][value="${quadrant}"]`);
    await main.click('.wk-editor .wk-editor-foot [data-work-action="save-task"]');
    await main.wait(`!!document.querySelector('.wk-task-view h2') && document.querySelector('.wk-task-view h2')?.innerText.includes(${N(title)})`, 12000, 'task saved ' + title);
  }
  await createTask(TASK_A, TASK_A_DETAILS, 1);
  await createTask(TASK_B, TASK_B_DETAILS, 2);
  let view = await workGet();
  let taskA = view.tasks.find(t => t.title === TASK_A);
  let taskB = view.tasks.find(t => t.title === TASK_B);
  assert.ok(taskA && taskB);
  const taskAId = taskA.id, taskBId = taskB.id;

  // Double-click the existing task body: editor opens and the body is focused.
  await main.ev(`document.querySelector('.wk-task-view .wk-detail-body').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await main.wait('!!document.querySelector("#wk-task-details")', 6000, 'task editor from dblclick');
  assert.equal(await main.ev('document.activeElement?.id'), 'wk-task-details', 'task body focused after double click');
  assert.equal(await main.ev('document.querySelector("#wk-task-title")?.value'), TASK_B, 'editor is for selected task');
  await pasteImage(main, '#wk-task-details');
  await main.wait(`!!document.querySelector('[data-rich-preview="task"]:not([hidden]) img')`, 8000, 'task image preview');
  assert.ok((await main.ev('document.querySelector("#wk-task-details").value')).includes('data:image/png;base64,'), 'task details contain pasted image');
  await main.click('.wk-editor .wk-editor-foot [data-work-action="save-task"]');
  await main.wait(`!!document.querySelector('.wk-task-view .wk-detail-body img')`, 12000, 'task image rendered in view');
  view = await workGet(); taskB = view.tasks.find(t => t.id === taskBId);
  assert.ok(taskB.details.includes('data:image/png;base64,'), 'task image persisted encrypted');
  await quiet(main); await main.shot('features-01-task-image', 250);

  // Double-click task title opens edit with title focused, then cancel.
  await main.ev(`document.querySelector('.wk-task-view h2').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await main.wait('!!document.querySelector("#wk-task-title")', 6000, 'task title edit');
  assert.equal(await main.ev('document.activeElement?.id'), 'wk-task-title');
  await main.click('.wk-editor .wk-editor-foot [data-work-action="cancel-edit"]');
  await main.wait('!!document.querySelector(".wk-task-view")', 6000, 'task edit cancelled');
  stage('双击任务内容进入编辑并聚焦正文/标题；任务详情可粘贴图片、预览、保存并在详情中显示');

  // ---------- Note creation, double-click edit, pasted image, tab memory ----------
  await main.click('.sidebar [data-action="open-work-notes"]');
  await main.wait('!!document.querySelector("#work-root[aria-hidden=false] .wk-notes")', 10000, 'notes workspace');
  await main.click('[data-work-action="new-note"]');
  await main.wait('!!document.querySelector("#wk-note-title")', 8000, 'note editor');
  await main.fill('#wk-note-title', NOTE_TITLE); await main.fill('#wk-note-body', NOTE_BODY);
  await main.click('.wk-note-editor .wk-editor-foot [data-work-action="save-note"]');
  await main.wait(`!!document.querySelector('.wk-note-view h2') && document.querySelector('.wk-note-view h2')?.innerText.includes(${N(NOTE_TITLE)})`, 12000, 'note saved');
  view = await workGet(); const noteId = view.notes[0].id;
  await main.ev(`document.querySelector('.wk-note-view .wk-note-body').dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
  await main.wait('!!document.querySelector("#wk-note-body")', 6000, 'note editor from dblclick');
  assert.equal(await main.ev('document.activeElement?.id'), 'wk-note-body', 'note body focused after double click');
  await pasteImage(main, '#wk-note-body');
  await main.wait(`!!document.querySelector('[data-rich-preview="note"]:not([hidden]) img')`, 8000, 'note image preview');
  assert.ok((await main.ev('document.querySelector("#wk-note-body").value')).includes('data:image/png;base64,'), 'note body contains pasted image');
  await main.click('.wk-note-editor .wk-editor-foot [data-work-action="save-note"]');
  await main.wait(`!!document.querySelector('.wk-note-view .wk-note-body img')`, 12000, 'note image rendered in view');
  view = await workGet(); assert.ok(view.notes[0].body.includes('data:image/png;base64,'));
  await quiet(main); await main.shot('features-02-note-image', 250);

  // Switching workspace tabs remembers each page's selected record.
  await main.click('.wk-tab[data-tab="tasks"]');
  await main.wait(`!!document.querySelector(".wk-tasks .wk-task-view h2") && document.querySelector('.wk-tasks .wk-task-view h2')?.innerText.includes(${N(TASK_B)})`, 8000, 'task page selection remembered');
  assert.ok(await main.ev(`document.querySelector('.wk-task-view .wk-detail-body img')`), 'task image still rendered after tab return');
  await main.click('.wk-tab[data-tab="notes"]');
  await main.wait(`!!document.querySelector(".wk-notes .wk-note-view h2") && document.querySelector('.wk-notes .wk-note-view h2')?.innerText.includes(${N(NOTE_TITLE)})`, 8000, 'note page selection remembered');
  assert.ok(await main.ev(`document.querySelector('.wk-note-view .wk-note-body img')`), 'note image still rendered after tab return');
  stage('双击笔记内容进入编辑并聚焦正文；笔记支持粘贴图片、预览、保存与显示；任务/笔记标签切换保留各自选中页面');

  // ---------- Shared multi-task desktop board ----------
  await main.click('.wk-tab[data-tab="tasks"]');
  await main.wait('!!document.querySelector(".wk-tasks")', 8000, 'tasks for pinning');
  await main.click(`[data-work-action="open-task"][data-id="${taskAId}"]`);
  await main.wait(`document.querySelector('.wk-task-view h2')?.innerText.includes(${N(TASK_A)})`, 8000, 'task A view');
  await main.click('[data-work-action="pin-task"]');
  await main.wait(`document.querySelector('[data-work-action="pin-task"]')?.innerText.includes('已挂桌面')`, 8000, 'task A pinned');
  let widgets = await invoke('widget_list');
  assert.equal(widgets.filter(w => w.kind === 'task').length, 1);
  let board = await attachPrefix('widget-task-', 'widget-task');
  await board.wait(`document.querySelectorAll('.wg-board-item').length === 1 && document.querySelector('#widget')?.innerText.includes(${N(TASK_A)})`, 12000, 'first board task rendered');
  const boardLabel = await board.ev('window.__TAURI__.window.getCurrentWindow().label');
  await main.click(`[data-work-action="open-task"][data-id="${taskBId}"]`);
  await main.wait(`document.querySelector('.wk-task-view h2')?.innerText.includes(${N(TASK_B)})`, 8000, 'task B view');
  await main.click('[data-work-action="pin-task"]');
  await main.wait(`document.querySelector('[data-work-action="pin-task"]')?.innerText.includes('已挂桌面')`, 8000, 'task B pinned');
  await board.wait(`document.querySelectorAll('.wg-board-item').length === 2 && document.querySelector('#widget')?.innerText.includes(${N(TASK_A)}) && document.querySelector('#widget')?.innerText.includes(${N(TASK_B)})`, 12000, 'both tasks in one board');
  assert.ok(await board.ev(`document.querySelector('.wg-board-item img')`), 'task board renders pasted image');
  widgets = await invoke('widget_list');
  assert.equal(widgets.filter(w => w.kind === 'task').length, 2, 'two task pin preferences');
  assert.equal((await labels()).filter(l => l.startsWith('widget-task-')).length, 1, 'only one task board window exists');
  assert.equal(await board.text('.wg-count'), '2', 'board header shows task count');
  await quiet(board); await board.shot('features-03-task-board', 400);

  // Removing one task from the main UI keeps the board open for the other.
  await main.click(`[data-work-action="open-task"][data-id="${taskAId}"]`);
  await main.wait(`document.querySelector('.wk-task-view h2')?.innerText.includes(${N(TASK_A)})`, 8000, 'task A view again');
  assert.ok((await main.text('[data-work-action="pin-task"]')).includes('已挂桌面'));
  await main.click('[data-work-action="pin-task"]');
  await main.wait(`!document.querySelector('[data-work-action="pin-task"]')?.innerText.includes('已挂桌面')`, 8000, 'task A unpinned');
  await board.wait(`document.querySelectorAll('.wg-board-item').length === 1 && document.querySelector('#widget')?.innerText.includes(${N(TASK_B)}) && !document.querySelector('#widget')?.innerText.includes(${N(TASK_A)})`, 8000, 'board keeps remaining task');
  widgets = await invoke('widget_list');
  assert.ok(widgets.some(w => w.kind === 'task' && w.id === taskBId) && !widgets.some(w => w.kind === 'task' && w.id === taskAId), 'only B remains pinned');
  await main.click('[data-work-action="pin-task"]');
  await main.wait(`document.querySelector('[data-work-action="pin-task"]')?.innerText.includes('已挂桌面')`, 8000, 'task A re-pinned');
  await board.wait(`document.querySelectorAll('.wg-board-item').length === 2`, 8000, 'board has two tasks again');
  stage('任务挂件聚合为单一任务卡窗口：固定两条任务只开一个窗口、同窗显示标题/详情/图片、计数为 2；移除一条后卡片保留其余任务，不关闭窗口');

  // ---------- Snap to screen edge, collapse and expand ----------
  await moveWindow(board, 8, 140);
  await sleep(350);
  const snap = await invoke('widget_snap', { kind: 'task', id: taskAId });
  assert.equal(snap.dock, 'left', 'snap command docks near left edge');
  await board.wait('document.querySelector("#widget")?.dataset.dock === "left"', 6000, 'widget reflects left dock');
  let prefs = readPrefs(); let taskPrefs = prefs.widgets.filter(w => w.kind === 'task');
  assert.ok(taskPrefs.every(w => w.dock === 'left' && Math.abs(w.x) <= 2), 'all shared task prefs persisted left dock');
  assert.equal(taskPrefs.length, 2);
  await board.click('[data-wg="collapse"]');
  await board.wait('!!document.querySelector(".wg-compact")', 8000, 'task board collapsed');
  assert.equal(await board.ev('document.body.innerText.includes("任务 · 2 项")'), true, 'compact strip shows task count');
  let dims = await board.ev('({w: innerWidth, h: innerHeight})');
  assert.ok(dims.w <= 70 && dims.h >= 120 && dims.h <= 230, `vertical compact dimensions (${dims.w}x${dims.h})`);
  prefs = readPrefs(); taskPrefs = prefs.widgets.filter(w => w.kind === 'task');
  assert.ok(taskPrefs.every(w => w.collapsed === true && w.dock === 'left' && w.width >= 272 && w.height >= 168), 'collapse persists without overwriting expanded geometry');
  // Move the compact vertical strip near the top edge: snapping changes it to
  // a horizontal compact bar, then back to the left edge as a vertical strip.
  await moveWindow(board, 200, 6);
  await sleep(250);
  let compactSnap = await invoke('widget_snap', { kind: 'task', id: taskAId });
  assert.equal(compactSnap.dock, 'top');
  assert.ok(compactSnap.width >= 200 && compactSnap.height <= 70, `compact strip resized horizontally (${compactSnap.width}x${compactSnap.height})`);
  await board.wait('document.querySelector("#widget")?.dataset.dock === "top" && !document.querySelector("#widget")?.classList.contains("wg-vertical")', 6000, 'compact strip docked top');
  await moveWindow(board, 6, 150);
  await sleep(250);
  compactSnap = await invoke('widget_snap', { kind: 'task', id: taskAId });
  assert.equal(compactSnap.dock, 'left');
  assert.ok(compactSnap.width <= 70 && compactSnap.height >= 120, `compact strip resized vertically (${compactSnap.width}x${compactSnap.height})`);
  await board.wait('document.querySelector("#widget")?.dataset.dock === "left" && document.querySelector("#widget")?.classList.contains("wg-vertical")', 6000, 'compact strip docked left again');
  await quiet(board); await board.shot('features-04-widget-collapsed', 300);
  await board.click('[data-wg="expand"]');
  await board.wait(`!!document.querySelector('.wg-board') && document.querySelectorAll('.wg-board-item').length === 2`, 8000, 'task board expanded');
  dims = await board.ev('({w: innerWidth, h: innerHeight})');
  assert.ok(dims.w >= 272 && dims.h >= 168, `expanded dimensions restored (${dims.w}x${dims.h})`);
  prefs = readPrefs(); taskPrefs = prefs.widgets.filter(w => w.kind === 'task');
  assert.ok(taskPrefs.every(w => w.collapsed === false && w.dock === 'left' && Math.abs(w.x) <= 2), 'expand restores docked expanded geometry');
  await quiet(board); await board.shot('features-05-widget-snapped', 300);
  stage('挂件拖到左边框附近可吸附并持久化 dock=left；收起为纵向紧凑条并保留展开尺寸，展开后恢复原来的卡片宽高和贴边位置');

  // Collapse again and verify persistence through a cold restart.
  await board.click('[data-wg="collapse"]');
  await board.wait('!!document.querySelector(".wg-compact")', 8000, 'collapsed for restart');
  await stopChild();
  main = await launch();
  await main.wait('!!document.querySelector(".shell .list-pane")', 20000, 'passwordless restart');
  board = await attachPrefix('widget-task-', 'widget-task-restored');
  await board.wait('!!document.querySelector(".wg-compact")', 12000, 'collapsed state restored after restart');
  assert.equal(await board.ev('document.body.innerText.includes("任务 · 2 项")'), true, 'restored compact strip still knows both tasks');
  prefs = readPrefs(); assert.ok(prefs.widgets.filter(w => w.kind === 'task').every(w => w.collapsed && w.dock === 'left'));
  await board.click('[data-wg="expand"]');
  await board.wait(`!!document.querySelector('.wg-board') && document.querySelectorAll('.wg-board-item').length === 2`, 8000, 'expanded after restart');
  dims = await board.ev('({w: innerWidth, h: innerHeight})');
  assert.ok(dims.w >= 272 && dims.h >= 168, `expanded geometry restored after restart (${dims.w}x${dims.h})`);
  stage('挂件吸附边、收缩状态与展开几何在冷重启后恢复：重启先显示贴边紧凑条，展开后仍是两条任务的完整卡片');

  // ---------- Remember page and selected record across app switch lock/unlock ----------
  await main.click('.sidebar [data-action="open-work-tasks"]');
  await main.wait('!!document.querySelector("#work-root[aria-hidden=false] .wk-tasks")', 12000, 'tasks reopened');
  await main.click(`[data-work-action="open-task"][data-id="${taskBId}"]`);
  await main.wait(`document.querySelector('.wk-task-view h2')?.innerText.includes(${N(TASK_B)})`, 8000, 'task B selected before lock');
  // Enable password protection through the real settings UI (default landing page stays accounts).
  await main.click('.sidebar [data-action="open-access"]');
  await main.wait('!!document.querySelector(".settings-dialog")', 8000, 'settings dialog');
  await main.click('.settings-protect [data-action="enable-password"]');
  await main.wait('!!document.querySelector("#master-set")', 6000, 'enable password dialog');
  await main.fill('#master-set', MASTER); await main.fill('#master-set-confirm', MASTER);
  await main.click('#dialog-form button[type=submit]');
  await main.wait('!document.querySelector(".dialog")', 20000, 'password enabled');
  assert.ok((await main.text('.toast')).includes('已开启密码保护'));
  // Lock (the same path used by switching away to another app) and unlock.
  await main.click('.sidebar [data-action="lock-vault"]');
  await main.wait('!!document.querySelector("#unlock-password") && !document.querySelector(".shell")', 12000, 'lock shows unlock page');
  await main.fill('#unlock-password', MASTER);
  await main.click('#auth-form button[type=submit]');
  await main.wait(`!!document.querySelector('#work-root[aria-hidden=false] .wk-tasks') && document.querySelector('.wk-tasks .wk-task-view h2')?.innerText.includes(${N(TASK_B)})`, 20000, 'previous task page restored after unlock');
  assert.ok(await main.ev(`document.querySelector('.wk-tab.active')?.dataset.tab === 'tasks'`), 'workspace tab restored to tasks');
  assert.ok((await main.text('.wk-task-view h2')).includes(TASK_B), 'selected task restored after unlock');
  await quiet(main); await main.shot('features-06-page-restored', 300);

  // Closing the shared board unpins all remaining tasks.
  await board.click('[data-wg="close"]');
  for (let i = 0; i < 60; i++) { widgets = await invoke('widget_list'); if (!widgets.some(w => w.kind === 'task')) break; await sleep(150); }
  assert.ok(!widgets.some(w => w.kind === 'task'), 'closing board removes all task pin prefs');
  await main.wait(`!document.querySelector('[data-work-action="pin-task"]')?.innerText.includes('已挂桌面')`, 8000, 'main pin button reverts after board close');
  stage('切换应用锁定再解锁后记住之前的工作区页面与选中任务（不回到默认账户页）；关闭任务卡会取消全部任务固定');

  const errors = [...new Set(clients.flatMap(c => c.errors))];
  assert.deepEqual(errors, [], 'no console errors / uncaught exceptions');
  stage('全过程无控制台错误或未捕获异常');
  process.stdout.write(`\nALL ${passed} STAGES PASSED\n`);
}

let failed = null;
try { await run(); }
catch (e) { failed = e; console.error('\nE2E FAILED:', e?.stack || e); }
finally { try { await stopChild(); } catch {} }
if (failed) process.exitCode = 1;
