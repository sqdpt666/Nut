// 退出确认弹窗、系统托盘与退出设置的真实 WebView2 验收。
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const exe = process.env.KEYNEST_E2E_EXE || resolve(root, 'target/debug/keynest.exe');
const out = resolve(root, '.test-results', 'exit');
const shots = resolve(root, '.screenshots');
mkdirSync(out, { recursive: true });
mkdirSync(shots, { recursive: true });
const vault = resolve(out, 'exit-e2e.kv');
const prefsPath = resolve(out, 'preferences.json');
const port = 9381;
const N = JSON.stringify;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let child = null;
let main = null;
const clients = [];
let passed = 0;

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
  async text(sel) { return await this.ev(`document.querySelector(${N(sel)})?.innerText?.trim() ?? null`); }
  async shot(name, pause = 250) { await sleep(pause); const r = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true }); writeFileSync(resolve(shots, name + '.png'), Buffer.from(r.data, 'base64')); }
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
        if (actual === label) { clients.splice(clients.indexOf(probe), 1); clients.push(probe); probe.label = label; return probe; }
      } catch {}
      if (probe) { probe.close(); clients.splice(clients.indexOf(probe), 1); }
    }
    await sleep(200);
  }
  throw new Error('找不到窗口：' + label);
}
async function launch() {
  child = spawn(exe, ['--vault', vault], {
    cwd: root, stdio: 'ignore',
    env: { ...process.env, KEYNEST_E2E_PREFERENCES_PATH: prefsPath, WEBVIEW2_USER_DATA_FOLDER: resolve(out, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` },
  });
  main = await attachLabel('main');
  await main.wait('document.readyState === "complete" && !!document.querySelector("#app")');
  return main;
}
async function closeClients() { for (const c of clients.splice(0)) c.close(); }
async function stopChild() {
  await closeClients();
  if (child && child.exitCode === null) {
    child.kill();
    await new Promise(r => { const t = setTimeout(r, 3500); child.once('exit', () => { clearTimeout(t); r(); }); });
  }
  child = null; main = null;
  for (let i = 0; i < 40; i++) { const list = await pages(); if (!list.some(p => p.type === 'page')) break; await sleep(100); }
  await sleep(250);
}
async function waitForExit(timeout = 10000) {
  const until = Date.now() + timeout;
  while (child && child.exitCode === null && Date.now() < until) await sleep(100);
  if (!child || child.exitCode === null) throw new Error('应用未在预期时间内退出');
  const code = child.exitCode;
  await closeClients(); child = null; main = null;
  for (let i = 0; i < 40; i++) { const list = await pages(); if (!list.some(p => p.type === 'page')) break; await sleep(100); }
  return code;
}
const readPrefs = () => JSON.parse(readFileSync(prefsPath, 'utf8'));
async function waitPrefs(predicate, label, timeout = 7000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { try { const p = readPrefs(); if (predicate(p)) return p; } catch {} await sleep(70); }
  throw new Error(`等待设置持久化超时：${label}`);
}
const invoke = async (name, args = {}) => await main.ev(`window.__TAURI__.core.invoke(${N(name)}, ${N(args)})`);
const isVisible = async () => await main.ev(`window.__TAURI__.window.getCurrentWindow().isVisible()`);
async function waitVisible(wanted, timeout = 6000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { try { if (await isVisible() === wanted) return; } catch {} await sleep(100); }
  throw new Error(`等待窗口可见性为 ${wanted} 超时`);
}
async function requestClose() {
  // 不等待 close() 的 Promise：直接退出时进程可能先结束。
  await main.ev(`(()=>{ window.__TAURI__.window.getCurrentWindow().close().catch(()=>{}); return true; })()`);
}
async function waitPrompt(timeout = 6000) {
  await main.wait('!!document.querySelector("#exit-root .exit-dialog") && document.querySelector("#exit-dialog-title")?.textContent.trim() === "确认退出嘛？"', timeout, '退出确认弹窗');
}
async function clickExit(action) {
  try { await main.ev(`(()=>{ const b=document.querySelector('#exit-root [data-exit-action="${action}"]'); if(!b) throw new Error('missing exit action'); b.click(); return true; })()`); } catch {}
}
async function restoreMain() {
  await main.ev(`(async()=>{const w=window.__TAURI__.window.getCurrentWindow(); await w.show(); await w.unminimize(); await w.setFocus(); return true;})()`);
  await waitVisible(true);
  await main.wait('!!document.querySelector(".shell .list-pane")', 6000, 'restored main UI');
}
async function openSettings() {
  await main.click('.sidebar [data-action="open-access"]');
  await main.wait('!!document.querySelector(".settings-dialog .exit-section")', 8000, 'settings exit section');
}
async function closeSettings() {
  await main.click('.settings-dialog .dialog-foot [data-action="close-dialog"]');
  await main.wait('!document.querySelector(".settings-dialog")');
}
async function setExitMode(mode) {
  if (await main.ev(`document.querySelector('.exit-section [data-action="set-exit-mode"][data-mode="${mode}"]')?.classList.contains('active')`)) return;
  await main.click(`.exit-section [data-action="set-exit-mode"][data-mode="${mode}"]`);
  await waitPrefs(p => p.exitMode === mode, 'exitMode=' + mode);
  await main.wait(`!!document.querySelector('.exit-section [data-mode="${mode}"].active') && !document.querySelector('.exit-section [data-action="set-exit-mode"][data-mode="${mode}"]')?.disabled`, 6000, 'exit mode active ' + mode);
}
async function setAsk(wanted) {
  if (await main.ev(`document.querySelector("#setting-ask-on-exit")?.checked`) === wanted) return;
  await main.click('#setting-ask-on-exit');
  await waitPrefs(p => p.askOnExit === wanted, 'askOnExit=' + wanted);
  await main.wait(`document.querySelector("#setting-ask-on-exit")?.checked === ${wanted} && !document.querySelector("#setting-ask-on-exit")?.disabled`, 6000, 'ask toggle ' + wanted);
}
async function trayLeftClick() {
  const ps = [
    'Add-Type -TypeDefinition @"',
    'using System; using System.Text; using System.Runtime.InteropServices;',
    'public static class TrayProbe {',
    '  public delegate bool EnumProc(IntPtr h, IntPtr l);',
    '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);',
    '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
    '  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);',
    '  public static int Click(uint targetPid) { int n=0; EnumWindows((h,l)=>{ uint pid; GetWindowThreadProcessId(h, out pid); if(pid!=targetPid) return true; var sb=new StringBuilder(128); GetClassName(h,sb,128); if(sb.ToString()=="tray_icon_app"){ PostMessageW(h, 6002, IntPtr.Zero, new IntPtr(0x0202)); n++; } return true; }, IntPtr.Zero); return n; }',
    '}',
    '"@',
    `[TrayProbe]::Click(${child.pid})`,
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' });
  assert.equal(r.status, 0, 'tray probe failed: ' + (r.stderr || ''));
  const count = Number(String(r.stdout).trim().split(/\s+/).filter(Boolean).pop());
  assert.ok(count > 0, '应能按进程找到托盘图标隐藏窗口：' + r.stdout);
  return count;
}
function checkPrefs(exitMode, askOnExit, label) {
  const p = readPrefs();
  assert.equal(p.exitMode, exitMode, label + ' exitMode');
  assert.equal(p.askOnExit, askOnExit, label + ' askOnExit');
}

async function run() {
  if (!existsSync(exe)) throw new Error('missing executable ' + exe);
  for (const p of [vault, vault + '.bak', vault + '.new', prefsPath]) rmSync(p, { force: true });
  rmSync(resolve(out, 'webview'), { recursive: true, force: true });

  // ---------- 1. 默认设置 + 设置项修改 ----------
  await launch();
  await main.wait('!!document.querySelector("#auth-form")', 12000, 'create form');
  await main.click('#auth-form button[type=submit]');
  await main.wait('!!document.querySelector(".shell .list-pane") && !document.querySelector("#auth-form")', 18000, 'vault created');
  let boot = await invoke('bootstrap');
  assert.equal(boot.exitMode, 'direct');
  assert.equal(boot.askOnExit, true);
  checkPrefs('direct', true, '默认');
  stage('默认配置：退出模式为直接退出，退出时每次询问');

  await openSettings();
  assert.equal(await main.ev(`document.querySelector('#setting-ask-on-exit')?.checked`), true, '默认勾选退出时询问');
  const exitSectionText = await main.text('.settings-dialog .exit-section');
  for (const word of ['退出设置', '退出模式', '直接退出', '最小化托盘', '退出时询问', '默认每次询问']) assert.ok(exitSectionText.includes(word), '退出设置包含：' + word);
  assert.equal(await main.text('.settings-dialog .exit-section .settings-badge'), '每次询问');
  await main.shot('exit-01-settings-default', 800);

  await setExitMode('tray');
  checkPrefs('tray', true, '设置退出模式为托盘');
  assert.equal(await main.text('.settings-dialog .exit-section .settings-badge'), '每次询问');
  await setAsk(false);
  checkPrefs('tray', false, '关闭退出时询问');
  assert.equal(await main.text('.settings-dialog .exit-section .settings-badge'), '最小化托盘');
  await setAsk(true);
  checkPrefs('tray', true, '重新开启退出时询问');
  await setExitMode('direct');
  checkPrefs('direct', true, '设置退出模式为直接退出');
  await setExitMode('tray');
  checkPrefs('tray', true, '再次设置退出模式为托盘');
  await main.shot('exit-02-settings-tray-ask', 700);
  await closeSettings();
  stage('设置页可修改退出模式（直接退出/最小化托盘）与退出时询问，并立即持久化');

  // ---------- 2. 默认每次询问：取消 / 直接退出以外的托盘选择 / Esc ----------
  await requestClose();
  await waitPrompt();
  const buttons = await main.ev(`Array.from(document.querySelectorAll('#exit-root [data-exit-action]')).map(b => b.innerText.trim())`);
  assert.deepEqual(buttons, ['取消', '直接退出', '最小化托盘']);
  assert.ok((await main.text('#exit-root .exit-remember')).includes('不再询问'));
  assert.equal(await main.ev(`document.querySelector('#exit-remember')?.checked`), false);
  assert.equal(await isVisible(), true);
  assert.equal(child.exitCode, null);
  await main.shot('exit-03-confirm-dialog', 500);
  await clickExit('cancel');
  await main.wait('!document.querySelector("#exit-root .exit-dialog")', 5000, '取消后弹窗关闭');
  assert.equal(await isVisible(), true);
  assert.equal(child.exitCode, null);
  checkPrefs('tray', true, '取消不修改设置');
  await requestClose();
  await waitPrompt();
  await main.ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true})); true`);
  await main.wait('!document.querySelector("#exit-root .exit-dialog")', 5000, 'Esc 关闭弹窗');
  assert.equal(child.exitCode, null);
  stage('关闭窗口弹出“确认退出嘛？”：包含取消、直接退出、最小化托盘与“不再询问”；取消/Esc 留在应用且不改设置');

  // ---------- 3. 弹窗选择最小化托盘（不记忆） ----------
  await requestClose();
  await waitPrompt();
  await clickExit('tray');
  await waitVisible(false);
  assert.equal(child.exitCode, null, '最小化托盘后进程继续运行');
  await main.wait('!document.querySelector("#exit-root .exit-dialog")', 4000, '托盘选择后弹窗消失');
  checkPrefs('tray', true, '未勾选不再询问不应改设置');
  // 左键点击系统托盘图标应恢复主窗口（向托盘隐藏窗口投递 WM_LBUTTONUP）
  const trayWindows = await trayLeftClick();
  await waitVisible(true);
  await main.wait('!!document.querySelector(".shell .list-pane")', 6000, '托盘点击恢复主窗口');
  assert.ok(trayWindows > 0);
  stage('弹窗选择最小化托盘：主窗口隐藏、进程继续运行，点击系统托盘图标可恢复主窗口');

  // ---------- 4. 关闭询问 + 退出模式=托盘：不再弹窗，直接隐藏 ----------
  await openSettings();
  await setAsk(false);
  checkPrefs('tray', false, '关闭询问');
  await closeSettings();
  await requestClose();
  await waitVisible(false);
  await sleep(350);
  assert.equal(await main.ev('document.querySelectorAll("#exit-root .exit-dialog").length'), 0, '关闭询问后不应弹窗');
  assert.equal(child.exitCode, null);
  checkPrefs('tray', false, '隐藏到托盘不改设置');
  await restoreMain();
  stage('关闭询问且退出模式为最小化托盘：关闭窗口不弹窗，直接隐藏到托盘');

  // ---------- 5. 设置改为直接退出（不询问）：关闭窗口直接退出 ----------
  await openSettings();
  await setExitMode('direct');
  checkPrefs('direct', false, '设置为直接退出');
  assert.equal(await main.text('.settings-dialog .exit-section .settings-badge'), '直接退出');
  await closeSettings();
  await requestClose();
  let code = await waitForExit();
  assert.equal(code, 0, '直接退出进程退出码为 0');
  checkPrefs('direct', false, '直接退出后设置保持');
  stage('关闭询问且退出模式为直接退出：关闭窗口不弹窗，应用直接退出');

  // ---------- 6. 冷启动持久化：直接退出 + 不询问 ----------
  await launch();
  boot = await invoke('bootstrap');
  assert.equal(boot.exitMode, 'direct');
  assert.equal(boot.askOnExit, false);
  await requestClose();
  code = await waitForExit();
  assert.equal(code, 0);
  stage('冷启动后仍保持“直接退出 + 不询问”，关闭窗口直接退出');

  // ---------- 7. 弹窗勾选“不再询问”后直接退出，设置被记住 ----------
  await launch();
  await openSettings();
  await setAsk(true);
  await setExitMode('tray');
  checkPrefs('tray', true, '为直接退出记忆场景准备');
  await closeSettings();
  await requestClose();
  await waitPrompt();
  await main.click('#exit-remember');
  assert.equal(await main.ev(`document.querySelector('#exit-remember')?.checked`), true);
  await clickExit('exit');
  code = await waitForExit();
  assert.equal(code, 0);
  checkPrefs('direct', false, '勾选不再询问后直接退出');
  stage('弹窗勾选“不再询问”并选择直接退出：应用退出，退出模式保存为直接退出且不再询问');

  // ---------- 8. 弹窗勾选“不再询问”后最小化托盘，之后关闭直接隐藏 ----------
  await launch();
  await openSettings();
  await setAsk(true);
  await setExitMode('tray');
  checkPrefs('tray', true, '为托盘记忆场景准备');
  await closeSettings();
  await requestClose();
  await waitPrompt();
  await main.click('#exit-remember');
  await clickExit('tray');
  await waitVisible(false);
  assert.equal(child.exitCode, null);
  await main.wait('!document.querySelector("#exit-root .exit-dialog")', 4000, '弹窗记忆托盘后关闭');
  checkPrefs('tray', false, '勾选不再询问后最小化托盘');
  await restoreMain();
  boot = await invoke('bootstrap');
  assert.equal(boot.exitMode, 'tray');
  assert.equal(boot.askOnExit, false);
  await requestClose();
  await waitVisible(false);
  await sleep(350);
  assert.equal(await main.ev('document.querySelectorAll("#exit-root .exit-dialog").length'), 0);
  assert.equal(child.exitCode, null);
  checkPrefs('tray', false, '已记忆托盘后再次隐藏');
  await restoreMain();
  assert.equal(await main.ev('document.querySelectorAll("#exit-root .exit-dialog").length'), 0);
  stage('弹窗勾选“不再询问”并选择最小化托盘：设置保存为最小化托盘且不再询问，之后关闭窗口直接隐藏到托盘');

  // 清理当前仍在运行的托盘进程
  assert.deepEqual(main.errors, [], '页面不应出现控制台错误或未捕获异常');
  await stopChild();
  process.stdout.write(`\nALL ${passed} STAGES PASSED\n`);
}

try {
  await run();
} catch (e) {
  process.stderr.write('FAILED: ' + (e?.stack || e) + '\n');
  if (main) { try { const errs = await main.ev('document.body?.innerText?.slice(0,1500) || ""'); process.stderr.write('PAGE: ' + String(errs).replace(/\s+/g, ' ') + '\n'); } catch {} }
  process.exitCode = 1;
} finally {
  try { await stopChild(); } catch {}
  const leftover = clients.splice(0); for (const c of leftover) c.close();
}
