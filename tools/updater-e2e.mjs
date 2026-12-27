// 应用内在线升级验收（真实 WebView2，debug 构建）。使用虚构数据与本地 fixture 更新源：
//   - KEYNEST_E2E_UPDATER_ENDPOINT 把检查/下载指向本地 HTTP fixture（仅 debug 构建读取）；
//   - KEYNEST_E2E_UPDATER_SKIP_INSTALL 在下载与验签成功后停止，不真正启动 NSIS 安装器，
//     避免改写本机已安装的应用；release 构建不读取这两个变量。
// 覆盖：设置页「关于与更新」、已是最新、清单 404、签名版本不一致、安装包被篡改、下载进度、验签通过。
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const exe = process.env.KEYNEST_E2E_EXE || resolve(root, 'target/debug/keynest.exe');
const out = resolve(root, '.test-results', 'updater-e2e');
const shots = resolve(out, 'shots');
const fixtureDir = resolve(out, 'fixture');
for (const dir of [out, shots, fixtureDir]) mkdirSync(dir, { recursive: true });
const vault = resolve(out, 'updater-e2e.kv');
const prefsPath = resolve(out, 'preferences.json');
const cdpPort = process.env.KEYNEST_E2E_CDP_PORT || '9363';
const keyPath = process.env.KEYNEST_E2E_UPDATER_KEY_PATH || join(homedir(), '.tauri', 'keynest-updater.key');
const CURRENT_VERSION = JSON.parse(readFileSync(join(root, 'tauri.conf.json'), 'utf8')).version;
const NEXT_VERSION = '1.0.1';
const MISMATCH_VERSION = '1.0.2';
const N = JSON.stringify;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let child = null;
let main = null;
const clients = [];
let passed = 0;
function stage(title) { passed++; process.stdout.write('PASS ' + title + '\n'); }

if (!existsSync(exe)) throw new Error('缺少 debug 可执行文件：' + exe + '（先运行 cargo build）');
if (!existsSync(keyPath)) throw new Error('缺少更新签名私钥：' + keyPath + '（可用 KEYNEST_E2E_UPDATER_KEY_PATH 指定）');

// ---------- 准备签名 fixture（用真实私钥签名的假安装包；不启动安装器） ----------
const goodPath = resolve(fixtureDir, 'fixture-setup.exe');
const goodBytes = randomBytes(1200 * 1024 + 137);
writeFileSync(goodPath, goodBytes);
rmSync(goodPath + '.sig', { force: true });
// 直接调用 npm 自带的 npx-cli.js，避免 Windows 下 cmd 嵌套引号问题。
const npxCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
execFileSync(process.execPath, [npxCli, '--no-install', 'tauri', 'signer', 'sign', '-f', keyPath, '--app-version', NEXT_VERSION, goodPath], { cwd: root, stdio: 'pipe' });
const goodSig = readFileSync(goodPath + '.sig', 'utf8').trim();
const tamperedBytes = Buffer.from(goodBytes);
tamperedBytes[Math.floor(tamperedBytes.length / 2)] ^= 0x5a;

// ---------- 本地 fixture 更新源 ----------
let manifest = null;
let manifestStatus = 200;
let manifestDelayMs = 0;
function buildManifest(version, urlPath, signature, notes = '测试更新说明：仅用于验收\n第二行说明') {
  return { version, notes, pub_date: new Date().toISOString(), platforms: { 'windows-x86_64': { signature, url: base + urlPath } } };
}
const server = createServer((req, res) => {
  const path = (req.url || '').split('?')[0];
  if (path === '/latest.json') {
    const reply = () => {
      if (manifestStatus !== 200 || !manifest) { res.writeHead(manifestStatus, { 'content-type': 'application/json' }); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(manifest));
    };
    if (manifestDelayMs > 0) setTimeout(reply, manifestDelayMs); else reply();
    return;
  }
  if (path === '/slow-setup.exe' || path === '/tampered-setup.exe') {
    const body = path === '/slow-setup.exe' ? goodBytes : tamperedBytes;
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(body.length) });
    if (path === '/tampered-setup.exe') { res.end(body); return; }
    // 分块慢速发送，给界面留出可观察的下载中状态。
    const chunk = 48 * 1024;
    let offset = 0;
    const pump = () => {
      if (offset >= body.length) { res.end(); return; }
      res.write(body.subarray(offset, Math.min(body.length, offset + chunk)));
      offset += chunk;
      setTimeout(pump, 45);
    };
    pump();
    return;
  }
  res.writeHead(404); res.end('not found');
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${server.address().port}`;

// ---------- CDP ----------
class CDP {
  constructor(url, label = '') { this.url = url; this.label = label; this.id = 0; this.pending = new Map(); this.errors = []; }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((ok, bad) => { this.ws.addEventListener('open', ok, { once: true }); this.ws.addEventListener('error', () => bad(new Error('CDP socket failed')), { once: true }); });
    this.ws.addEventListener('message', (ev) => {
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
  async wait(expr, timeout = 15000, label = expr) { const until = Date.now() + timeout; while (Date.now() < until) { try { if (await this.ev(`Boolean(${expr})`)) return; } catch {} await sleep(100); } let detail = ''; try { detail = (await this.ev('document.body?.innerText?.slice(0,1400) || ""')).replace(/\s+/g, ' '); } catch {} throw new Error(`等待超时[${this.label}]：${label}；页面：${detail}`); }
  async click(sel) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing ${sel}');if(e.disabled)throw new Error('disabled ${sel}');e.click();return true;})()`); }
  async text(sel) { return await this.ev(`document.querySelector(${N(sel)})?.innerText?.trim() ?? null`); }
  async shot(name, pause = 250) { await sleep(pause); const r = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true }); writeFileSync(resolve(shots, name + '.png'), Buffer.from(r.data, 'base64')); }
  close() { try { this.ws?.close(); } catch {} }
}
async function pages() { try { return await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json(); } catch { return []; } }
async function attachLabel(label, timeout = 25000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    for (const page of (await pages()).filter((p) => p.type === 'page' && p.webSocketDebuggerUrl)) {
      let probe = null;
      try {
        probe = new CDP(page.webSocketDebuggerUrl, 'probe');
        await probe.connect();
        const actual = await probe.ev('window.__TAURI__?.window?.getCurrentWindow?.().label ?? ""');
        if (actual === label) { clients.splice(clients.indexOf(probe), 1); clients.push(probe); probe.label = label; return probe; }
      } catch {}
      if (probe) { probe.close(); clients.splice(clients.indexOf(probe), 1); }
    }
    await sleep(220);
  }
  throw new Error('找不到窗口：' + label);
}
async function launch() {
  child = spawn(exe, ['--vault', vault], { cwd: root, stdio: 'ignore', env: { ...process.env, KEYNEST_E2E_PREFERENCES_PATH: prefsPath, WEBVIEW2_USER_DATA_FOLDER: resolve(out, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${cdpPort}`, KEYNEST_E2E_UPDATER_ENDPOINT: base + '/latest.json', KEYNEST_E2E_UPDATER_SKIP_INSTALL: '1' } });
  const page = await attachLabel('main');
  await page.wait('document.readyState === "complete" && !!document.querySelector("#app")');
  return page;
}
async function stopChild() {
  for (const c of clients.splice(0)) c.close();
  if (child && child.exitCode === null) { child.kill(); await new Promise((r) => { const t = setTimeout(r, 3500); child.once('exit', () => { clearTimeout(t); r(); }); }); }
  child = null;
  for (let i = 0; i < 40; i++) { const list = await pages(); if (!list.some((p) => p.type === 'page')) break; await sleep(150); }
  await sleep(300);
}
const statusNow = () => main.ev(`(()=>{const s=window.__keynestUpdate?.status;return s?{phase:s.phase,version:s.version,error:s.error,failedStage:s.failedStage,downloaded:s.downloaded,total:s.total,dom:(document.querySelector('#update-section')?.innerText||'').replace(/\\s+/g,' ')}:null;})()`);
async function scrollToUpdate() {
  await main.ev(`(()=>{const sc=document.querySelector('.settings-scroll');if(sc)sc.scrollTop=sc.scrollHeight;return sc?sc.scrollTop:0;})()`);
  await sleep(140);
  return await main.ev(`document.querySelector('.settings-scroll')?.scrollTop ?? 0`);
}
async function waitStatus(predicate, timeout = 20000, label = '') {
  const until = Date.now() + timeout;
  let last = null;
  while (Date.now() < until) {
    last = await statusNow();
    if (last && predicate(last)) return last;
    await sleep(60);
  }
  throw new Error('等待更新状态超时：' + label + '；最后状态=' + N(last));
}

async function run() {
  for (const p of [vault, vault + '.bak', vault + '.new', prefsPath]) rmSync(p, { force: true });
  rmSync(resolve(out, 'webview'), { recursive: true, force: true });

  main = await launch();
  await main.wait('!!document.querySelector("#auth-form")', 15000, 'create form');
  await main.click('#auth-form button[type=submit]');
  await main.wait('!!document.querySelector(".shell .list-pane") && !document.querySelector("#auth-form")', 20000, 'vault created');

  // ---------- 1. settings entry ----------
  await main.click('.sidebar [data-action="open-access"]');
  await main.wait('!!document.querySelector(".settings-dialog")', 10000, 'settings dialog');
  await main.wait('!!document.querySelector("#update-section .update-card") && window.__keynestUpdate?.status?.currentVersion', 10000, 'update section ready');
  const idle = await statusNow();
  assert.equal(idle.phase, 'idle');
  const idleText = await main.text('#update-section');
  assert.ok(idleText.includes('关于与更新'), 'section heading');
  assert.ok(idleText.includes('当前版本 v' + CURRENT_VERSION), 'current version shown: ' + idleText);
  assert.ok(idleText.includes('未检查'), 'idle badge');
  assert.equal(await main.ev(`!!document.querySelector('#update-section [data-update-action="check"]')`), true, 'check button present');
  assert.ok(idleText.includes('minisign'), 'signature note shown');
  assert.ok((await scrollToUpdate()) > 0, 'settings scrolled to the update section');
  await main.shot('updater-01-settings-idle', 350);
  stage('设置页显示「关于与更新」：当前版本、未检查状态、检查按钮与签名说明');

  // ---------- 2. up to date ----------
  manifestStatus = 200;
  manifest = buildManifest(CURRENT_VERSION, '/slow-setup.exe', goodSig);
  await main.click('#update-section [data-update-action="check"]');
  let st = await waitStatus((s) => s.phase === 'upToDate', 20000, 'upToDate');
  assert.ok(st.dom.includes('当前已是最新版本 v' + CURRENT_VERSION), st.dom);
  assert.ok(st.dom.includes('已是最新'), 'badge');
  await scrollToUpdate();
  await main.shot('updater-02-up-to-date', 250);
  stage('清单版本等于当前版本：显示「当前已是最新版本」，不出现安装按钮');

  // ---------- 3. manifest 404 ----------
  manifest = null; manifestStatus = 404;
  await main.click('#update-section [data-update-action="check"]');
  st = await waitStatus((s) => s.phase === 'error', 20000, 'manifest 404');
  assert.equal(st.failedStage, 'check');
  assert.ok(st.dom.includes('检查失败'), 'error badge reflects check failure: ' + st.dom);
  assert.ok(st.dom.includes('检查更新失败'), st.dom);
  assert.ok(st.dom.includes('未获取到更新清单'), st.dom);
  assert.equal(await main.ev(`!!document.querySelector('#update-section [data-update-action="check"]')`), true, 're-check button after failure');
  await scrollToUpdate();
  await main.shot('updater-03-manifest-missing', 250);
  stage('清单不存在（404）：展示中文错误提示与「重新检查」，不崩溃');

  // ---------- 4. signed version mismatch (anti-downgrade binding) ----------
  manifestStatus = 200;
  manifest = buildManifest(MISMATCH_VERSION, '/slow-setup.exe', goodSig); // .sig is signed for NEXT_VERSION only
  await main.click('#update-section [data-update-action="check"]');
  st = await waitStatus((s) => s.phase === 'available', 20000, 'available mismatch version');
  assert.ok(st.dom.includes('发现新版本 v' + MISMATCH_VERSION), st.dom);
  assert.ok(st.dom.includes('测试更新说明'), 'release notes rendered');
  await scrollToUpdate();
  await main.shot('updater-04-available', 250);
  await main.click('#update-section [data-update-action="install"]');
  st = await waitStatus((s) => s.phase === 'error', 20000, 'signed version mismatch');
  assert.equal(st.failedStage, 'verify');
  assert.ok(st.dom.includes('更新包校验失败'), st.dom);
  assert.ok(st.dom.includes('不一致') && st.dom.includes('已中止安装'), st.dom);
  assert.equal(await main.ev(`!!document.querySelector('#update-section [data-update-action="install"]')`), true, 'retry install button offered');
  await scrollToUpdate();
  await main.shot('updater-05-signed-version-mismatch', 250);
  stage(`签名版本 ${NEXT_VERSION} 与清单 ${MISMATCH_VERSION} 不一致：验签拒绝安装并提示「签名版本不一致」`);

  // ---------- 5. tampered installer ----------
  manifest = buildManifest(NEXT_VERSION, '/tampered-setup.exe', goodSig);
  await main.click('#update-section [data-update-action="check"]');
  st = await waitStatus((s) => s.phase === 'available' && s.version === NEXT_VERSION, 20000, 'available next version');
  await main.click('#update-section [data-update-action="install"]');
  st = await waitStatus((s) => s.phase === 'error', 20000, 'tampered installer rejected');
  assert.equal(st.failedStage, 'verify');
  assert.ok(st.dom.includes('更新包签名校验失败，已中止安装'), st.dom);
  assert.ok(st.dom.includes('重试下载并安装'), st.dom);
  await scrollToUpdate();
  await main.shot('updater-05b-tampered-installer', 250);
  stage('安装包被篡改：minisign 验签失败，中止安装并允许重试');

  // ---------- 6. successful download + verification (install launch skipped in debug) ----------
  manifest = buildManifest(NEXT_VERSION, '/slow-setup.exe', goodSig);
  await main.click('#update-section [data-update-action="check"]');
  st = await waitStatus((s) => s.phase === 'available' && s.version === NEXT_VERSION, 20000, 'available next version again');
  await scrollToUpdate();
  manifestDelayMs = 500; // 让“正在核对清单”的准备阶段可被观察到
  await main.click('#update-section [data-update-action="install"]');
  const preparing = await waitStatus((s) => s.phase === 'preparing', 5000, 'preparing');
  assert.ok(preparing.dom.includes('正在确认更新版本'), preparing.dom);
  manifestDelayMs = 0;
  const mid = await waitStatus((s) => s.phase === 'downloading' && s.downloaded > 0, 15000, 'downloading progress');
  assert.ok(mid.dom.includes('正在下载 v' + NEXT_VERSION), mid.dom);
  assert.equal(await main.ev(`!!document.querySelector('#update-section .update-progress')`), true, 'progress bar visible');
  assert.ok(mid.total === goodBytes.length, 'content length received: ' + mid.total);
  assert.ok((await main.ev(`document.querySelector('.settings-scroll')?.scrollTop ?? 0`)) > 0, 'progress repaint keeps settings scroll position');
  await main.shot('updater-06-downloading', 0);
  st = await waitStatus((s) => s.phase === 'restarting' && s.dom.includes('安装完成，正在重启应用'), 30000, 'verified and ready to restart');
  assert.equal(st.error, null);
  assert.equal(st.version, NEXT_VERSION);
  assert.equal(st.downloaded, goodBytes.length, 'all bytes downloaded');
  assert.ok(st.dom.includes('安装完成，正在重启应用'), st.dom);
  await scrollToUpdate();
  await main.shot('updater-07-restarting', 250);
  stage('下载进度 → 验签通过 → 进入安装/重启阶段（debug 验收钩子未真正启动安装器）');

  assert.deepEqual(main.errors, [], 'no WebView console errors');
  await stopChild();
  stage('全程无 WebView 控制台错误');
}

try {
  await run();
  console.log(`\n在线升级验收通过：${passed} 个阶段`);
} catch (error) {
  console.error('在线升级验收失败：', error?.stack || error);
  process.exitCode = 1;
} finally {
  await stopChild().catch(() => {});
  server.close();
}
