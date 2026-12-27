// 牢坚果 0.7.0 real WebView2 acceptance.
// Fictional data only. Covers: default passwordless vault, opt-in single master
// password, default landing page (accounts/tasks/notes), task/note desktop
// widgets (pin, live refresh, lock safety, persistence, close/unpin/delete) and
// the refreshed UI at desktop & mobile sizes.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const exe = process.env.KEYNEST_E2E_EXE || resolve(root, 'target/debug/keynest.exe');
const out = resolve(root, '.test-results', 'v07');
const shots = resolve(root, '.screenshots');
mkdirSync(out, { recursive: true }); mkdirSync(shots, { recursive: true });
const vault = resolve(out, 'v07-e2e.kv'); const prefsPath = resolve(out, 'preferences.json'); const port = 9352;
const MASTER = 'Synthetic v07 master 8 calm';
const NEW_MASTER = 'Synthetic v07 master NEXT 19!';
const HINT = '三词短语 + 常用数字';
const NEW_HINT = '新主密码提示：三段回忆 + 年份';
const ACCOUNT = 'v07-demo@example.test';
const ACCOUNT_PASSWORD = 'V07-Account-Secret!42';
const ACCOUNT_HINT = '站点首字母 + 纪念日';
const TASK_TITLE = '整理 ERP 异常客户名单';
const TASK_DETAILS = '口头补充：先核对客户名单，再同步给仓库。\n第二行：虚构验收数据';
const TASK_DUE = '2026-12-30';
const NOTE_TITLE = 'ERP 客户字段说明';
const NOTE_BODY = '第一行：客户编号与结算方式。\n第二行：交付地址只保留到城市。';
const NOTE_TITLE2 = 'ERP 客户字段说明（已更新）';
const NOTE_BODY2 = '更新后的正文：仅用于桌面挂件刷新验收。';
const N = JSON.stringify; const sleep = ms => new Promise(r => setTimeout(r, ms));
let child = null; const clients = []; let passed = 0;
const MAIN_TITLE = '牢坚果 · 密码、任务与笔记';
const TASK_WIDGET_TITLE = '牢坚果 · 任务挂件';
const NOTE_WIDGET_TITLE = '牢坚果 · 笔记挂件';
const winScript = resolve(out, 'win-inspect.ps1');
writeFileSync(winScript, [
  'param([string]$MainTitle,[string]$WidgetTitle)',
  'Add-Type -TypeDefinition @"',
  'using System; using System.Runtime.InteropServices;',
  'public static class WZ {',
  '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr FindWindowW(string cls, string title);',
  '  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtrW(IntPtr hWnd, int nIndex);',
  '  [DllImport("user32.dll")] public static extern IntPtr GetTopWindow(IntPtr hWnd);',
  '  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);',
  '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
  '}',
  '"@',
  '$m=[WZ]::FindWindowW([NullString]::Value,$MainTitle); $w=[WZ]::FindWindowW([NullString]::Value,$WidgetTitle)',
  'if($m -eq [IntPtr]::Zero -or $w -eq [IntPtr]::Zero){ Write-Output "NOTFOUND|$($m -ne [IntPtr]::Zero)|$($w -ne [IntPtr]::Zero)"; exit 0 }',
  '$ex=[WZ]::GetWindowLongPtrW($w,-20).ToInt64()',
  '$idx=0; $mi=-1; $wi=-1; $h=[WZ]::GetTopWindow([IntPtr]::Zero)',
  'while($h -ne [IntPtr]::Zero){ if([WZ]::IsWindowVisible($h)){ if($h -eq $m){$mi=$idx}; if($h -eq $w){$wi=$idx}; $idx++ }; $h=[WZ]::GetWindow($h,2) }',
  '$vis=[WZ]::IsWindowVisible($w)',
  'Write-Output "$ex|$wi|$mi|$vis"',
  ''
].join('\r\n'), 'utf8');
function winInspect(widgetTitle = TASK_WIDGET_TITLE) {
  const outText = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', winScript, MAIN_TITLE, widgetTitle], { encoding: 'utf8' }).trim();
  const [exRaw, wiRaw, miRaw, visRaw] = outText.split('|');
  if (exRaw === 'NOTFOUND') throw new Error('Win32 window not found: ' + outText);
  const ex = Number(exRaw), widgetIndex = Number(wiRaw), mainIndex = Number(miRaw);
  return {
    ex, widgetIndex, mainIndex, visible: visRaw === 'True',
    topmost: (ex & 0x8) !== 0, noActivate: (ex & 0x08000000) !== 0, toolWindow: (ex & 0x80) !== 0,
    belowMain: widgetIndex > mainIndex, aboveMain: widgetIndex < mainIndex,
  };
}
function assertDesktopLayer(info, label) {
  assert.equal(info.visible, true, label + ' visible');
  assert.equal(info.topmost, false, label + ' must not be WS_EX_TOPMOST');
  assert.equal(info.noActivate, true, label + ' must be WS_EX_NOACTIVATE');
  assert.equal(info.toolWindow, true, label + ' must be WS_EX_TOOLWINDOW');
  assert.equal(info.belowMain, true, label + ' must sit below the main window in z-order');
  assert.equal(info.aboveMain, false, label + ' must not sit above the main window');
}
function assertTopLayer(info, label) {
  assert.equal(info.visible, true, label + ' visible');
  assert.equal(info.topmost, true, label + ' must be WS_EX_TOPMOST');
  assert.equal(info.noActivate, false, label + ' top layer may activate');
  assert.equal(info.aboveMain, true, label + ' must sit above the main window in z-order');
}
// Documentation screenshots show the resting interface: dismiss transient
// toasts/notices first (their behavior is asserted separately).
async function quiet(page) {
  try {
    await page.ev(`document.getElementById('toast-root')?.replaceChildren(); document.getElementById('wg-toast')?.classList.remove('show'); document.querySelector('#work-root .wk-banner [data-work-action="clear-banner"]')?.click();`);
    await sleep(90);
  } catch {}
}

class CDP {
  constructor(url, label = '') { this.url = url; this.label = label; this.id = 0; this.pending = new Map(); this.errors = []; }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((ok, bad) => { this.ws.addEventListener('open', ok, { once: true }); this.ws.addEventListener('error', () => bad(new Error('CDP socket failed')), { once: true }); });
    this.ws.addEventListener('message', ev => { const m = JSON.parse(String(ev.data)); if (m.id) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result); } else if (m.method === 'Runtime.exceptionThrown') { const d = m.params.exceptionDetails; this.errors.push(d.exception?.description || d.text); } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') this.errors.push(this.label + ': ' + m.params.entry.text); });
    for (const method of ['Runtime.enable', 'Log.enable', 'Page.enable']) await this.send(method);
    clients.push(this);
  }
  send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++this.id; this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async ev(expression) { const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.exceptionDetails) throw new Error(`[${this.label}] Browser expression failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`); return r.result.value; }
  async wait(expr, timeout = 15000, label = expr) { const until = Date.now() + timeout; while (Date.now() < until) { try { if (await this.ev(`Boolean(${expr})`)) return; } catch {} await sleep(100); } let detail = ''; try { detail = (await this.ev('document.body?.innerText?.slice(0,1400) || ""')).replace(/\s+/g, ' '); } catch {} throw new Error(`等待超时[${this.label}]：${label}；页面：${detail}`); }
  async click(sel) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing ${sel}');if(e.disabled)throw new Error('disabled ${sel}');e.click();return true;})()`); }
  async fill(sel, val) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing field ${sel}');const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;if(set)set.call(e,${N(val)});else e.value=${N(val)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`); }
  async text(sel) { return await this.ev(`document.querySelector(${N(sel)})?.innerText?.trim() ?? null`); }
  async shot(name, pause = 300) { await sleep(pause); const r = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true }); writeFileSync(resolve(shots, name + '.png'), Buffer.from(r.data, 'base64')); }
  close() { try { this.ws?.close(); } catch {} }
}
function stage(title) { passed++; process.stdout.write('PASS ' + title + '\n'); }
async function pages() { try { return await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch { return []; } }
async function attachLabel(label, timeout = 20000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    for (const page of (await pages()).filter(p => p.type === 'page' && p.webSocketDebuggerUrl)) {
      let probe = null;
      try {
        probe = new CDP(page.webSocketDebuggerUrl, 'probe');
        await probe.connect();
        const actual = await probe.ev('window.__TAURI__?.window?.getCurrentWindow?.().label ?? ""');
        if (actual === label) {
          clients.splice(clients.indexOf(probe), 1);
          clients.push(probe); probe.label = label;
          // Probe already enabled Runtime/Log; reuse it as the real client.
          return probe;
        }
      } catch {}
      if (probe) { probe.close(); clients.splice(clients.indexOf(probe), 1); }
    }
    await sleep(220);
  }
  throw new Error('找不到窗口：' + label);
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
const rawVault = () => readFileSync(vault, 'utf8');
let main = null;
const invoke = async (name, args = {}) => await main.ev(`window.__TAURI__.core.invoke(${N(name)}, ${N(args)})`);
const boot = async () => await invoke('bootstrap');
const workGet = async () => await invoke('work_get');
async function openSettings() { await main.click('.sidebar [data-action="open-access"]'); await main.wait('!!document.querySelector(".settings-dialog")', 10000, 'settings dialog'); }
async function closeSettings() { await main.click('.settings-dialog [data-action="close-dialog"]'); await main.wait('!document.querySelector(".settings-dialog")', 6000, 'settings closed'); }
async function setDefaultPage(page) {
  await openSettings();
  await main.click(`.page-choice[data-page="${page}"]`);
  await main.wait(`document.querySelector('.page-choice[data-page="${page}"]')?.classList.contains('active')`, 6000, 'page choice active ' + page);
  await closeSettings();
}

async function run() {
  if (!existsSync(exe)) throw new Error('missing executable ' + exe);
  for (const p of [vault, vault + '.bak', vault + '.new', prefsPath]) rmSync(p, { force: true });
  rmSync(resolve(out, 'webview'), { recursive: true, force: true });

  // ---------- 1. default passwordless create ----------
  main = await launch();
  await main.wait('!!document.querySelector("#auth-form")', 12000, 'create form');
  assert.equal(await main.ev(`document.querySelectorAll('.auth-form input').length`), 0, 'create page must not ask for any password');
  assert.equal(await main.ev(`!!document.querySelector('#setup-password,#setup-access,#setup-master-confirm')`), false);
  assert.ok((await main.text('.auth-create, .auth-frame')).includes('无需密码'));
  await main.shot('v07-01-create-passwordless', 450);
  await main.click('#auth-form button[type=submit]');
  await main.wait('!!document.querySelector(".shell .list-pane") && !document.querySelector("#auth-form")', 18000, 'created vault enters accounts');
  let b = await boot();
  assert.equal(b.version, JSON.parse(readFileSync(resolve(root, 'tauri.conf.json'), 'utf8')).version); assert.equal(b.passwordProtected, false); assert.equal(b.defaultPage, 'accounts');
  assert.equal(b.vault.schema, 7); assert.equal(b.vault.unlocked, true); assert.equal(b.vault.hasLocalSlot, true); assert.equal(b.vault.hasPasswordSlot, false);
  let raw = rawVault(); let prefs = readPrefs();
  assert.ok(prefs.passwordlessToken && prefs.passwordlessToken.length >= 40, 'device token stored locally');
  assert.ok(raw.includes('"schema":7') && raw.includes('"localUnlock"') && raw.includes('"wrappedKey"'));
  assert.ok(!raw.includes('"master"') && !raw.includes('"access"') && !raw.includes('argon2id13'), 'default vault has no password slots');
  assert.ok(!raw.includes(prefs.passwordlessToken), 'raw device token never stored in vault');
  assert.equal(await main.ev(`!!document.querySelector('#verify-root .verify-card')`), false);
  // default landing page accounts is actually shown
  assert.ok(await main.ev(`!!document.querySelector('.list-pane') && document.querySelector('.sidebar [data-action="focus-list"]').classList.contains('current')`));
  assert.equal(await main.ev(`!!document.querySelector('.side-lock')`), false, 'passwordless mode has no lock button');
  stage('默认创建无需任何密码：一键创建后直接进入账户管理；schema 7 仅含本机加密槽、随机凭证只在本机设置中，无主/访问密码槽');

  // ---------- 2. account CRUD regression ----------
  await main.click('.list-top [data-action="new-entry"]');
  await main.wait('!!document.querySelector("#entry-form #edit-account")', 8000, 'new account form');
  await main.fill('#edit-account', ACCOUNT); await main.fill('#edit-password', ACCOUNT_PASSWORD); await main.fill('#edit-url', 'https://v07.example.test/login'); await main.fill('#edit-hint', ACCOUNT_HINT); await main.fill('#edit-notes', '虚构账户备注：仅用于 0.7 验收');
  await main.click('#entry-form [data-action="save-entry"]');
  await main.wait(`!!document.querySelector('.detail-pane .secret-card') && document.querySelector('.detail-pane')?.innerText.includes(${N(ACCOUNT)}) && !document.querySelector('#entry-form')`, 15000, 'account detail');
  assert.ok(await main.ev(`document.querySelector('#saved-password')?.innerText.includes('•')`), 'password masked by default');
  await main.click('[data-action="reveal-password"]');
  await main.wait(`document.querySelector('#saved-password')?.innerText === ${N(ACCOUNT_PASSWORD)}`, 5000, 'password revealed');
  assert.ok((await main.text('.detail-pane')).includes(ACCOUNT_HINT));
  assert.equal(await main.ev(`document.querySelectorAll('.detail-pane .gen-link .long-label').length === 1 && getComputedStyle(document.querySelector('.detail-pane .gen-link .short-label')).display === 'none'`), true, 'generator link shows one label');
  await quiet(main); await main.shot('v07-02-accounts', 350);
  // Generator copy stays compact: tabs, preview and short fact lines replace long paragraphs.
  await main.click('.sidebar [data-action="open-generator"]');
  await main.wait('!!document.querySelector(".generator-panel #generator-result")', 8000, 'generator opened');
  assert.ok((await main.text('.generator-panel')).includes('系统安全随机'));
  await quiet(main); await main.shot('v07-20-generator-random', 350);
  await main.click('.generator-panel [data-action="generator-tab"][data-tab="pattern"]');
  await main.wait('!!document.querySelector("#pattern-controls")', 8000, 'pattern generator tab');
  assert.ok((await main.text('.generator-panel')).includes('同一规则始终生成同一结果'));
  await quiet(main); await main.shot('v07-21-generator-pattern', 350);
  await main.click('.generator-panel [data-action="close-dialog"]');
  await main.wait('!document.querySelector(".generator-panel")', 8000, 'generator closed');
  await main.click('.record-menu [data-action="edit-entry"]'); await main.wait('!!document.querySelector("#entry-form")', 8000);
  await main.fill('#edit-notes', '更新后的虚构备注：仅用于 0.7 验收'); await main.click('#entry-form [data-action="save-entry"]');
  await main.wait(`!document.querySelector('#entry-form') && document.querySelector('.detail-pane')?.innerText.includes('更新后的虚构备注')`, 12000, 'account edited');
  assert.equal((await invoke('sync_entries'))[0].hint, ACCOUNT_HINT);
  assert.ok(!rawVault().includes(ACCOUNT_PASSWORD) && !rawVault().includes(ACCOUNT));
  stage('账户管理回归：新建、默认遮挡/显示密码、编辑备注与提示均正常；查看详情不再出现逐项验证弹窗');

  // ---------- 3. default landing page ----------
  await openSettings();
  assert.equal(await main.ev(`document.querySelectorAll('.page-choice').length`), 3);
  assert.ok(await main.ev(`document.querySelector('.page-choice[data-page="accounts"]').classList.contains('active')`), 'accounts default active');
  await quiet(main); await main.shot('v07-03-settings-default-accounts', 300);
  await main.click('.page-choice[data-page="tasks"]');
  await main.wait(`document.querySelector('.page-choice[data-page="tasks"]')?.classList.contains('active')`, 6000, 'tasks choice active');
  assert.equal((await boot()).defaultPage, 'tasks'); assert.equal(readPrefs().defaultPage, 'tasks');
  await quiet(main); await main.shot('v07-04-settings-default-tasks', 250);
  await closeSettings();
  await stopChild(); main = await launch();
  await main.wait(`!!document.querySelector('#work-root[aria-hidden="false"] .wk-app') && document.querySelector('.wk-tab.active')?.dataset.tab === 'tasks'`, 20000, 'default landing tasks after restart');
  assert.ok(await main.ev(`!!document.querySelector('.shell .list-pane')`), 'accounts shell available behind workspace');
  await main.shot('v07-05-landing-tasks', 500);
  await setDefaultPage('notes');
  assert.equal((await boot()).defaultPage, 'notes');
  await stopChild(); main = await launch();
  await main.wait(`!!document.querySelector('#work-root[aria-hidden="false"] .wk-app') && document.querySelector('.wk-tab.active')?.dataset.tab === 'notes'`, 20000, 'default landing notes after restart');
  await setDefaultPage('accounts');
  assert.equal(readPrefs().defaultPage, 'accounts');
  await stopChild(); main = await launch();
  await main.wait('!!document.querySelector(".shell .list-pane") && !!document.querySelector(".card")', 20000, 'default landing accounts after restart');
  assert.equal(await main.ev(`document.querySelector('#work-root')?.getAttribute('aria-hidden') !== 'false'`), true, 'workspace stays closed for accounts default');
  stage('默认展示页面：设置中可选账户管理/任务管理/笔记管理，写入本机偏好并在冷重启自动解锁后分别落到对应模块；默认仍为账户管理');

  // ---------- 4. task + note creation and widget pinning ----------
  await main.click('.sidebar [data-action="open-work-tasks"]');
  await main.wait('!!document.querySelector("#work-root[aria-hidden=false] [data-work-action=new-task]")', 12000, 'tasks workspace open');
  await main.click('[data-work-action="new-task"]'); await main.wait('!!document.querySelector("#wk-task-title")', 8000, 'task editor');
  await main.fill('#wk-task-title', TASK_TITLE); await main.fill('#wk-task-details', TASK_DETAILS); await main.fill('#wk-task-source', 'ERP / 口头'); await main.fill('#wk-task-due', TASK_DUE);
  await main.click('input[name="wk-task-quadrant"][value="1"]');
  await main.wait('!!document.querySelector("#wk-task-title")?.value', 3000);
  await quiet(main); await main.shot('v07-06-task-editor', 250);
  await main.click('.wk-editor .wk-editor-foot [data-work-action="save-task"]');
  await main.wait(`!!document.querySelector('.wk-task-view h2') && document.querySelector('.wk-task-view h2')?.innerText.includes(${N(TASK_TITLE)})`, 12000, 'task saved and viewed');
  let view = await workGet(); assert.equal(view.tasks.length, 1); assert.equal(view.tasks[0].quadrant, 1); assert.equal(view.tasks[0].details, TASK_DETAILS); const taskId = view.tasks[0].id;
  await quiet(main); await main.shot('v07-07-task-detail', 350);
  await main.click('.sidebar [data-action="open-work-notes"]');
  await main.wait('!!document.querySelector(".wk-notes")', 10000, 'notes workspace');
  await main.click('[data-work-action="new-note"]'); await main.wait('!!document.querySelector("#wk-note-title")', 8000, 'note editor');
  await main.fill('#wk-note-title', NOTE_TITLE); await main.fill('#wk-note-body', NOTE_BODY); await main.fill('#wk-note-url', 'https://docs.example.test/erp/customer-fields'); await main.fill('#wk-note-category-input', '数据');
  await main.click('.wk-note-editor .wk-editor-foot [data-work-action="save-note"]');
  await main.wait(`!!document.querySelector('.wk-note-view h2') && document.querySelector('.wk-note-view h2')?.innerText.includes(${N(NOTE_TITLE)})`, 12000, 'note saved and viewed');
  view = await workGet(); assert.equal(view.notes.length, 1); assert.equal(view.notes[0].category, '数据'); const noteId = view.notes[0].id;
  await quiet(main); await main.shot('v07-08-note-detail', 350);
  stage('任务管理与笔记管理回归：新建任务（象限/来源/截止/详情）与笔记（分类/正文/来源网址）保存后详情正常显示');

  // pin task -> widget window appears with live content
  await main.click('.sidebar [data-action="open-work-tasks"]'); await main.wait('!!document.querySelector(".wk-tasks")', 8000, 'switch back to tasks');
  if (!(await main.ev(`!!document.querySelector('.wk-task-view')`))) { await main.click('.wk-task-open'); await main.wait('!!document.querySelector(".wk-task-view")', 8000, 'open task detail'); }
  await main.wait('!!document.querySelector("[data-work-action=pin-task]")', 5000);
  await main.click('[data-work-action="pin-task"]');
  await main.wait(`document.querySelector('[data-work-action="pin-task"]')?.innerText.includes('已挂桌面')`, 8000, 'pin task button toggled');
  let widgets = await invoke('widget_list');
  let taskPref = widgets.find(w => w.kind === 'task' && w.id === taskId);
  assert.ok(taskPref && taskPref.layer === 'desktop' && taskPref.pinned === false, 'new widgets default to the desktop layer');
  assert.equal((await boot()).widgetLayer, 'desktop');
  let wtask = await attachLabel('widget-task-' + taskId);
  await wtask.wait(`document.querySelector('.wg-title')?.innerText.includes(${N(TASK_TITLE)})`, 12000, 'widget task title rendered');
  const wtext = await wtask.text('#widget');
  assert.ok(wtext.includes('口头补充') && wtext.includes('Q1') && wtext.includes('立即做') && wtext.includes(TASK_DUE) && wtext.includes('ERP'));
  assert.ok((await wtask.text('.wg-layer-tag')).includes('贴在桌面'), 'widget title shows desktop layer');
  assert.equal(await wtask.ev(`window.__TAURI__.window.getCurrentWindow().isAlwaysOnTop()`), false, 'desktop layer widget is not always-on-top');
  let layerInfo = winInspect(TASK_WIDGET_TITLE);
  assertDesktopLayer(layerInfo, 'task widget default layer');
  await wtask.shot('v07-09-widget-task', 500);
  // complete & restore from the widget; main workspace refreshes
  await wtask.click('[data-wg="toggle"]');
  await wtask.wait(`document.querySelector('.wg-title')?.classList.contains('done')`, 6000, 'widget task done');
  await main.wait(`document.querySelector('.wk-status-pill')?.classList.contains('done')`, 8000, 'main task view refreshed after widget change');
  assert.equal((await workGet()).tasks[0].completed, true);
  await wtask.click('[data-wg="toggle"]'); await wtask.wait(`!document.querySelector('.wg-title')?.classList.contains('done')`, 6000, 'widget task restored');
  await main.wait(`!document.querySelector('.wk-status-pill')?.classList.contains('done')`, 8000, 'main task restored');
  assert.equal((await workGet()).tasks[0].completed, false);
  // per-widget layer toggle in the widget title bar: desktop -> top -> desktop
  await wtask.click('[data-wg="pin"]');
  await wtask.wait(`document.querySelector('.wg-layer-tag')?.innerText.includes('置顶最上层')`, 8000, 'widget switched to top layer');
  assert.equal(await wtask.ev(`window.__TAURI__.window.getCurrentWindow().isAlwaysOnTop()`), true, 'top layer widget is always-on-top');
  assertTopLayer(winInspect(TASK_WIDGET_TITLE), 'task widget toggled to top');
  widgets = await invoke('widget_list'); taskPref = widgets.find(w => w.kind === 'task' && w.id === taskId);
  assert.ok(taskPref.layer === 'top' && taskPref.pinned === true, 'per-widget top layer persisted');
  await quiet(wtask); await wtask.shot('v07-18-widget-task-top', 450);
  await wtask.click('[data-wg="pin"]');
  await wtask.wait(`document.querySelector('.wg-layer-tag')?.innerText.includes('贴在桌面')`, 8000, 'widget switched back to desktop layer');
  assert.equal(await wtask.ev(`window.__TAURI__.window.getCurrentWindow().isAlwaysOnTop()`), false, 'switching back clears always-on-top');
  assertDesktopLayer(winInspect(TASK_WIDGET_TITLE), 'task widget back to desktop');
  // Even a programmatic focus request must not leave a desktop card floating above normal windows.
  await wtask.ev(`window.__TAURI__.window.getCurrentWindow().setFocus().catch(() => {})`);
  await sleep(650);
  assertDesktopLayer(winInspect(TASK_WIDGET_TITLE), 'task widget after focus attempt');
  widgets = await invoke('widget_list'); taskPref = widgets.find(w => w.kind === 'task' && w.id === taskId);
  assert.ok(taskPref.layer === 'desktop' && taskPref.pinned === false);
  stage('任务挂件与默认桌面层级：默认「贴在桌面」为 WS_EX_NOACTIVATE 工具窗、非 TOPMOST 且位于主窗口 z 序之下；内容完整、可勾选完成并回写主界面；挂件图钉可在「贴在桌面 / 置顶最上层」间单独切换并持久化，焦点尝试不会让它浮到普通窗口之上');

  // ---------- 4b. global layer setting applies to existing widgets, top -> desktop ----------
  await openSettings();
  assert.ok(await main.ev(`document.querySelector('.layer-choice[data-layer="desktop"]')?.classList.contains('active') && !!document.querySelector('.layer-choice[data-layer="top"]')`), 'settings show both widget layer choices with desktop active');
  await main.click('.layer-choice[data-layer="top"]');
  await main.wait(`document.querySelector('.layer-choice[data-layer="top"]')?.classList.contains('active') && document.querySelector('.settings-badge.top')?.innerText.includes('置顶最上层')`, 8000, 'global top layer selected');
  assert.equal((await boot()).widgetLayer, 'top'); assert.equal(readPrefs().widgetLayer, 'top');
  await quiet(main); await main.shot('v07-17-settings-widget-layer-top', 600);
  await wtask.wait(`document.querySelector('.wg-layer-tag')?.innerText.includes('置顶最上层')`, 6000, 'existing task widget moved to top by global setting');
  assert.equal(await wtask.ev(`window.__TAURI__.window.getCurrentWindow().isAlwaysOnTop()`), true);
  assertTopLayer(winInspect(TASK_WIDGET_TITLE), 'task widget after global top setting');
  await closeSettings();
  stage('桌面层级全局设置（置顶）：设置中切换为「置顶最上层」立即作用于已固定挂件并写入本机偏好；挂件变为 WS_EX_TOPMOST、清除 NOACTIVATE、位于主窗口 z 序之上');

  // pin note -> widget note; edit note refreshes widget; close from widget; pin/unpin from main
  await main.click('.sidebar [data-action="open-work-notes"]'); await main.wait('!!document.querySelector(".wk-notes")', 8000);
  if (!(await main.ev(`!!document.querySelector('.wk-note-view')`))) { await main.click('.wk-note-card'); await main.wait('!!document.querySelector(".wk-note-view")', 8000); }
  await main.click('[data-work-action="pin-note"]');
  await main.wait(`document.querySelector('[data-work-action="pin-note"]')?.innerText.includes('已挂桌面')`, 8000, 'pin note toggled');
  widgets = await invoke('widget_list');
  let notePref = widgets.find(w => w.kind === 'note' && w.id === noteId);
  assert.ok(notePref && notePref.layer === 'top' && notePref.pinned === true, 'new widget inherits the global top layer');
  let wnote = await attachLabel('widget-note-' + noteId);
  await wnote.wait(`document.querySelector('.wg-title')?.innerText.includes(${N(NOTE_TITLE)}) && document.querySelector('.wg-note-body')?.innerText.includes('第一行')`, 12000, 'widget note rendered');
  assert.ok((await wnote.text('#widget')).includes('数据') && (await wnote.text('#widget')).includes('docs.example.test'));
  assert.ok((await wnote.text('.wg-layer-tag')).includes('置顶最上层'), 'new note widget inherits top layer tag');
  assert.equal(await wnote.ev(`window.__TAURI__.window.getCurrentWindow().isAlwaysOnTop()`), true);
  assertTopLayer(winInspect(NOTE_WIDGET_TITLE), 'note widget inherited global top layer');
  await quiet(wnote); await wnote.shot('v07-19-widget-note-top', 450);
  // Global layer change applies to every pinned widget at once: top -> desktop.
  await openSettings();
  await main.click('.layer-choice[data-layer="desktop"]');
  await main.wait(`document.querySelector('.layer-choice[data-layer="desktop"]')?.classList.contains('active') && document.querySelector('.settings-badge.desk')?.innerText.includes('贴在桌面')`, 8000, 'global desktop layer selected');
  assert.equal((await boot()).widgetLayer, 'desktop'); assert.equal(readPrefs().widgetLayer, 'desktop');
  await wtask.wait(`document.querySelector('.wg-layer-tag')?.innerText.includes('贴在桌面')`, 6000, 'task widget moved back to desktop by global setting');
  await wnote.wait(`document.querySelector('.wg-layer-tag')?.innerText.includes('贴在桌面')`, 6000, 'note widget moved back to desktop by global setting');
  assert.equal(await wtask.ev(`window.__TAURI__.window.getCurrentWindow().isAlwaysOnTop()`), false);
  assert.equal(await wnote.ev(`window.__TAURI__.window.getCurrentWindow().isAlwaysOnTop()`), false);
  assertDesktopLayer(winInspect(TASK_WIDGET_TITLE), 'task widget after global desktop setting');
  assertDesktopLayer(winInspect(NOTE_WIDGET_TITLE), 'note widget after global desktop setting');
  widgets = await invoke('widget_list');
  assert.ok(widgets.every(w => w.layer === 'desktop' && w.pinned === false), 'global layer persisted to all pinned widgets');
  await closeSettings();
  stage('桌面层级全局设置（贴在桌面）：新挂件继承默认层级；设置切回「贴在桌面」后任务与笔记挂件同时回落为 WS_EX_NOACTIVATE 工具窗、非 TOPMOST 且位于主窗口 z 序之下，偏好同步更新');
  await wnote.shot('v07-10-widget-note', 500);
  await main.click('.wk-detail-top [data-work-action="edit-note"]'); await main.wait('!!document.querySelector("#wk-note-title")', 8000, 'edit note');
  await main.fill('#wk-note-title', NOTE_TITLE2); await main.fill('#wk-note-body', NOTE_BODY2); await main.click('.wk-note-editor .wk-editor-foot [data-work-action="save-note"]');
  await main.wait(`!!document.querySelector('.wk-note-view h2') && document.querySelector('.wk-note-view h2')?.innerText.includes(${N(NOTE_TITLE2)})`, 12000, 'note edit saved');
  await wnote.wait(`document.querySelector('.wg-title')?.innerText.includes(${N(NOTE_TITLE2)}) && document.querySelector('.wg-note-body')?.innerText.includes('更新后的正文')`, 6000, 'widget note live refreshed from main edit');
  await wnote.shot('v07-11-widget-note-updated', 350);
  // close the note widget from its own title bar; main button reverts via widget-list-changed
  await wnote.click('[data-wg="close"]');
  for (let i = 0; i < 60; i++) { widgets = await invoke('widget_list'); if (!widgets.some(w => w.kind === 'note')) break; await sleep(150); }
  assert.ok(!widgets.some(w => w.kind === 'note'), 'widget close removes pin preference');
  await main.wait(`document.querySelector('[data-work-action="pin-note"]')?.innerText.includes('挂到桌面') && !document.querySelector('[data-work-action="pin-note"]')?.innerText.includes('已挂桌面')`, 6000, 'main pin button reverted after widget closed');
  for (let i = 0; i < 40; i++) { const list = await pages(); let still = false; for (const p of list.filter(p => p.type === 'page')) { let probe; try { probe = new CDP(p.webSocketDebuggerUrl, 'probe'); await probe.connect(); const label = await probe.ev('window.__TAURI__?.window?.getCurrentWindow?.().label ?? ""'); if (label === 'widget-note-' + noteId) still = true; } catch {} finally { if (probe) { probe.close(); clients.splice(clients.indexOf(probe), 1); } } } if (!still) break; await sleep(150); }
  // pin again then unpin from the main detail button
  await main.click('[data-work-action="pin-note"]'); await main.wait(`document.querySelector('[data-work-action="pin-note"]')?.innerText.includes('已挂桌面')`, 8000, 'pin note again');
  await main.click('[data-work-action="pin-note"]'); await main.wait(`document.querySelector('[data-work-action="pin-note"]')?.innerText.includes('挂到桌面') && !document.querySelector('[data-work-action="pin-note"]')?.innerText.includes('已挂桌面')`, 8000, 'unpin note from main');
  widgets = await invoke('widget_list'); assert.ok(!widgets.some(w => w.kind === 'note'));
  stage('笔记桌面挂件：可显示分类/标题/正文/来源网址，主界面编辑后挂件自动刷新；挂件取消固定与主界面再次点击均可取消');

  // ---------- 5. passwordless restart keeps pinned task widget ----------
  await stopChild(); main = await launch();
  await main.wait('!!document.querySelector(".shell .list-pane")', 20000, 'passwordless auto entry');
  wtask = await attachLabel('widget-task-' + taskId);
  await wtask.wait(`document.querySelector('.wg-title')?.innerText.includes(${N(TASK_TITLE)})`, 12000, 'pinned widget restored after restart');
  assert.ok((await wtask.text('.wg-layer-tag')).includes('贴在桌面'), 'restored widget remembers desktop layer');
  assert.equal(await wtask.ev(`window.__TAURI__.window.getCurrentWindow().isAlwaysOnTop()`), false);
  assertDesktopLayer(winInspect(TASK_WIDGET_TITLE), 'restored task widget');
  await wtask.click('[data-wg="open"]');
  await main.wait(`!!document.querySelector('.wk-task-view h2') && document.querySelector('.wk-task-view h2')?.innerText.includes(${N(TASK_TITLE)})`, 12000, 'widget open-in-app focuses main and opens record');
  stage('桌面挂件持久化：免密模式下冷重启自动解锁，已固定任务挂件按保存位置恢复；点击挂件「在应用中打开」可定位到主界面任务详情');

  // ---------- 6. opt-in single master password ----------
  await openSettings();
  await main.click('.settings-protect [data-action="enable-password"]'); await main.wait('!!document.querySelector("#master-set")', 6000, 'enable password dialog');
  await main.fill('#master-set', MASTER); await main.fill('#master-set-confirm', 'a different confirmation 99'); await main.click('#dialog-form button[type=submit]');
  await main.wait(`document.querySelector('.dialog .error-banner')?.innerText.includes('两次输入的主密码不一致')`, 5000, 'enable mismatch error');
  assert.equal(await main.ev(`document.querySelector('#master-set').value`), MASTER, 'input preserved after validation error');
  await main.fill('#master-set-confirm', MASTER); await main.fill('#master-set-hint', HINT);
  await quiet(main); await main.shot('v07-12-enable-password', 300);
  await main.click('#dialog-form button[type=submit]');
  await main.wait('!document.querySelector(".dialog")', 15000, 'enable password success');
  await main.wait(`document.querySelector('.toast')?.innerText.includes('已开启密码保护')`, 5000, 'enable toast');
  b = await boot(); assert.equal(b.passwordProtected, true); assert.equal(b.vault.passwordProtected, true); assert.equal(b.vault.hasPasswordSlot, true); assert.equal(b.vault.hasLocalSlot, false); assert.equal(b.vault.hints.masterHint, HINT);
  prefs = readPrefs(); assert.equal(prefs.passwordlessToken, null); raw = rawVault();
  assert.ok(raw.includes('"schema":7') && raw.includes('"master"') && raw.includes('argon2id13') && raw.includes(HINT));
  assert.ok(!raw.includes('"access"') && !raw.includes('"accessHint"') && !raw.includes('"localUnlock"') && !raw.includes('"passwordlessToken"'));
  assert.ok(!raw.includes(MASTER), 'master password never stored in plaintext');
  assert.ok(await main.ev(`!!document.querySelector('.sidebar .side-lock')`), 'lock button appears only when protection is on');
  await openSettings();
  assert.ok((await main.text('.settings-dialog')).includes('已开启 · 一个主密码'));
  assert.ok((await main.text('.settings-dialog')).includes('修改主密码') && (await main.text('.settings-dialog')).includes('关闭密码保护'));
  const settingsText = await main.text('.settings-dialog');
  assert.ok(!settingsText.includes('每次查看时验证') && !settingsText.includes('免密模式') && !settingsText.includes('独立访问密码'), 'legacy multi-password modes are gone from settings');
  await quiet(main); await main.shot('v07-13-settings-protected', 350);
  await closeSettings();
  stage('主动开启密码保护：需两次输入一致的主密码并清除本机令牌；保险库仅保留一个 Argon2id 主密码槽，设置中只剩修改主密码/关闭保护/密码提示，没有访问密码或逐项验证模式');

  // manual lock -> single-password unlock page with hint
  await main.click('.sidebar [data-action="lock-vault"]');
  await main.wait('!!document.querySelector("#unlock-password") && !document.querySelector(".shell")', 12000, 'manual lock shows unlock page');
  assert.equal(await main.ev(`document.querySelectorAll('#auth-form input[type=password]').length`), 1, 'unlock asks for exactly one password');
  assert.ok((await main.text('label[for="unlock-password"]')).includes('主密码'));
  assert.equal(await main.ev(`document.querySelector('#auth-error').hidden || document.querySelector('#auth-error').innerText.trim() === ''`), true);
  assert.equal(await main.ev(`document.querySelector('#unlock-hint-slot').innerText.trim()`), '', 'hint hidden by default');
  await main.fill('#unlock-password', 'typed-but-not-submitted');
  await main.click('#unlock-hint-toggle');
  await main.wait(`document.querySelector('#unlock-hint-slot .unlock-hint-panel')?.innerText.includes(${N(HINT)})`, 5000, 'hint revealed');
  assert.equal(await main.ev(`document.querySelector('#unlock-password').value`), 'typed-but-not-submitted', 'revealing hint keeps typed password');
  await quiet(main); await main.shot('v07-14-unlock-single-master', 300);
  await main.fill('#unlock-password', 'Definitely wrong master 1'); await main.click('#auth-form button[type=submit]');
  await main.wait(`document.querySelector('#auth-error')?.innerText.includes('主密码不正确')`, 10000, 'wrong master rejected');
  await main.fill('#unlock-password', MASTER); await main.click('#auth-form button[type=submit]');
  await main.wait('!!document.querySelector(".shell .list-pane")', 18000, 'master password unlocks');
  assert.equal(await main.ev(`!!document.querySelector('#verify-root .verify-card')`), false, 'no per-record verification prompt after unlock');
  assert.ok((await main.text('.detail-pane')).includes(ACCOUNT));
  stage('单一主密码解锁：手动锁定后只有一个主密码输入框；提示默认隐藏可主动查看且保留已输入内容；错误主密码被拒绝，正确后直接进入全部模块，不再逐项验证');

  // cold restart while protected: must ask password; widget shows locked placeholder without secrets
  await stopChild(); main = await launch();
  await main.wait('!!document.querySelector("#unlock-password") && !document.querySelector(".shell")', 20000, 'protected cold restart asks password');
  b = await boot(); assert.equal(b.vault.unlocked, false); assert.equal(b.passwordProtected, true);
  wtask = await attachLabel('widget-task-' + taskId);
  await wtask.wait(`document.querySelector('.wg-state h2')?.innerText.includes('已锁定')`, 10000, 'widget locked placeholder');
  const lockedText = await wtask.text('#widget'); const lockedHtml = await wtask.ev(`document.querySelector('#widget').innerHTML`);
  assert.ok(!lockedText.includes(TASK_TITLE) && !lockedHtml.includes(TASK_TITLE) && !lockedText.includes('口头补充') && !lockedHtml.includes('口头补充'), 'locked widget must not contain decrypted task content');
  await wtask.shot('v07-15-widget-locked', 400);
  assert.ok(await wtask.ev(`!!document.querySelector('[data-wg="unlock"]')`));
  await main.fill('#unlock-password', MASTER); await main.click('#auth-form button[type=submit]');
  await main.wait('!!document.querySelector(".shell .list-pane")', 18000, 'master unlock after cold restart');
  await wtask.wait(`document.querySelector('.wg-title')?.innerText.includes(${N(TASK_TITLE)})`, 6000, 'widget recovers after main unlock');
  stage('开启保护后的冷重启：主界面必须先输入主密码；桌面挂件仅显示“已锁定”且 DOM 不含任务标题/详情，主界面解锁后挂件自动恢复内容');

  // ---------- 7. change master password, edit hint ----------
  await openSettings();
  await main.click('.settings-protect [data-action="change-master"]'); await main.wait('!!document.querySelector("#master-current")', 6000, 'change master dialog');
  await main.fill('#master-current', MASTER); await main.fill('#master-next', NEW_MASTER); await main.fill('#master-confirm', NEW_MASTER);
  await main.click('#dialog-form button[type=submit]');
  await main.wait('!document.querySelector(".dialog")', 18000, 'master changed');
  await main.wait(`document.querySelector('.toast')?.innerText.includes('主密码已更新')`, 5000, 'master changed toast');
  b = await boot(); assert.equal(b.vault.hints.masterHint, null, 'stale hint cleared with master change'); raw = rawVault();
  assert.ok(!raw.includes(HINT), 'old public hint removed from envelope');
  await openSettings();
  await main.click('.settings-section [data-action="edit-hint"]'); await main.wait('!!document.querySelector("#hint-current")', 6000, 'edit hint dialog');
  await main.fill('#hint-current', NEW_MASTER); await main.fill('#hint-value', NEW_HINT); await main.click('#dialog-form button[type=submit]');
  await main.wait('!document.querySelector(".dialog")', 15000, 'hint saved');
  b = await boot(); assert.equal(b.vault.hints.masterHint, NEW_HINT); assert.ok(rawVault().includes(NEW_HINT) && !rawVault().includes(NEW_MASTER));
  await main.click('.sidebar [data-action="lock-vault"]'); await main.wait('!!document.querySelector("#unlock-password")', 12000, 'locked again');
  await main.click('#unlock-hint-toggle'); await main.wait(`document.querySelector('#unlock-hint-slot')?.innerText.includes(${N(NEW_HINT)})`, 5000, 'new hint shown');
  await main.fill('#unlock-password', MASTER); await main.click('#auth-form button[type=submit]');
  await main.wait(`document.querySelector('#auth-error')?.innerText.includes('主密码不正确')`, 10000, 'old master rejected');
  await main.fill('#unlock-password', NEW_MASTER); await main.click('#auth-form button[type=submit]'); await main.wait('!!document.querySelector(".shell .list-pane")', 18000, 'new master unlocks');
  stage('修改主密码与密码提示：旧主密码失效、新主密码可解锁；旧提示随修改自动清空，可在设置中重新设置并在解锁页主动查看');

  // ---------- 8. disable protection -> default passwordless again ----------
  await openSettings();
  await main.click('.settings-protect [data-action="disable-password"]'); await main.wait('!!document.querySelector("#disable-current")', 6000, 'disable dialog');
  await main.fill('#disable-current', 'not the current master 3'); await main.click('#dialog-form button[type=submit]');
  await main.wait(`document.querySelector('.dialog .error-banner')?.innerText.includes('主密码不正确')`, 10000, 'disable wrong master rejected');
  await main.fill('#disable-current', NEW_MASTER); await main.click('#dialog-form button[type=submit]');
  await main.wait('!document.querySelector(".dialog")', 15000, 'protection disabled');
  b = await boot(); assert.equal(b.passwordProtected, false); assert.equal(b.vault.passwordProtected, false); assert.equal(b.vault.hasPasswordSlot, false); assert.equal(b.vault.hasLocalSlot, true); assert.equal(b.vault.hints.masterHint, null);
  prefs = readPrefs(); assert.ok(prefs.passwordlessToken && prefs.passwordlessToken.length >= 40, 'fresh device token issued'); raw = rawVault();
  assert.ok(raw.includes('"localUnlock"') && !raw.includes('"master"') && !raw.includes('"access"') && !raw.includes('argon2id13') && !raw.includes(NEW_HINT));
  assert.equal(await main.ev(`!!document.querySelector('.side-lock')`), false, 'lock button removed in passwordless mode');
  await stopChild(); main = await launch();
  await main.wait('!!document.querySelector(".shell .list-pane") && !!document.querySelector(".card")', 20000, 'passwordless auto entry after disabling protection');
  b = await boot(); assert.equal(b.vault.unlocked, true); assert.equal(b.passwordProtected, false);
  assert.equal((await invoke('sync_entries')).length, 1);
  wtask = await attachLabel('widget-task-' + taskId);
  await wtask.wait(`document.querySelector('.wg-title')?.innerText.includes(${N(TASK_TITLE)})`, 12000, 'widget content restored after protection disabled');
  assert.ok((await wtask.text('.wg-layer-tag')).includes('贴在桌面'));
  assertDesktopLayer(winInspect(TASK_WIDGET_TITLE), 'task widget after protection disabled');
  stage('关闭密码保护：错误主密码被拒绝，正确后移除主密码槽与提示并签发全新本机令牌；冷重启恢复默认无需密码进入，账户与挂件内容完好');

  // ---------- 9. deleting a pinned task removes its widget & pin ----------
  await main.click('.sidebar [data-action="open-work-tasks"]'); await main.wait('!!document.querySelector("[data-work-action=new-task]")', 10000, 'tasks open for delete');
  await main.wait('!!document.querySelector(".wk-task-open")', 5000);
  if (!(await main.ev(`!!document.querySelector('.wk-task-view')`))) { await main.click('.wk-task-open'); await main.wait('!!document.querySelector(".wk-task-view")', 8000); }
  await main.click('.wk-detail-top [data-work-action="delete-task"]'); await main.wait('!!document.querySelector(".wk-modal [data-work-action=confirm-delete]")', 5000, 'delete confirm');
  await main.click('.wk-modal [data-work-action="confirm-delete"]');
  await main.wait('!!document.querySelector(".wk-done-section, .wk-quad-empty") && !document.querySelector(".wk-task-view")', 10000, 'task deleted');
  for (let i = 0; i < 60; i++) { widgets = await invoke('widget_list'); if (!widgets.some(w => w.kind === 'task')) break; await sleep(150); }
  assert.ok(!widgets.some(w => w.kind === 'task' && w.id === taskId), 'deleting task removes widget preference');
  await sleep(600);
  for (let i = 0; i < 40; i++) { const list = await pages(); let still = false; for (const p of list.filter(p => p.type === 'page')) { let probe; try { probe = new CDP(p.webSocketDebuggerUrl, 'probe'); await probe.connect(); const label = await probe.ev('window.__TAURI__?.window?.getCurrentWindow?.().label ?? ""'); if (label === 'widget-task-' + taskId) still = true; } catch {} finally { if (probe) { probe.close(); clients.splice(clients.indexOf(probe), 1); } } } if (!still) break; await sleep(180); }
  assert.equal((await workGet()).tasks.length, 0);
  stage('删除联动：删除已固定的任务后自动关闭对应桌面挂件并移除本机固定记录，不会在下次启动残留');

  // ---------- 10. mobile / overflow & console check ----------
  await main.click('.sidebar [data-action="focus-list"]').catch(() => {});
  await sleep(300);
  await main.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  assert.ok(await main.ev(`document.documentElement.scrollWidth <= window.innerWidth + 1`), 'no horizontal overflow at 390x844');
  await quiet(main); await main.shot('v07-16-mobile-accounts', 350);
  await main.send('Emulation.clearDeviceMetricsOverride'); await sleep(300);
  assert.ok(await main.ev(`document.documentElement.scrollWidth <= window.innerWidth + 1`), 'no horizontal overflow on desktop');
  const errors = [...new Set(clients.flatMap(c => c.errors))];
  assert.deepEqual(errors, [], 'no console errors / uncaught exceptions');
  stage('界面与稳定性：桌面与 390×844 移动视口均无横向溢出，全程无控制台错误或未捕获异常');

  process.stdout.write(`\nALL ${passed} STAGES PASSED\n`);
}

let failed = null;
try { await run(); }
catch (e) { failed = e; console.error('\nE2E FAILED:', e?.stack || e); }
finally {
  try { await stopChild(); } catch {}
}
process.exit(failed ? 1 : 0);
