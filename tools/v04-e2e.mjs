// 牢坚果 0.4.0 real WebView2 acceptance. Fictional data only.
// Covers persistent/collapsible sidebar, Account Management entry placement,
// remembered pattern rules and character policies, and backend-gated per-view verification.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const exe = process.env.KEYNEST_E2E_EXE || resolve(root, 'target/debug/keynest.exe');
const out = resolve(root, '.test-results', 'v04');
const fixtures = resolve(out, 'fixtures');
const shots = resolve(root, '.screenshots');
for (const d of [out, fixtures, shots]) mkdirSync(d, { recursive: true });
const vault = resolve(out, 'v04-e2e.kv');
const prefs = resolve(out, 'preferences.json');
const port = 9345;
const MASTER = 'Synthetic v04 master 8 * calm';
const ACCESS = 'Synthetic v04 access 9!';
const SECRET_A = 'First-Account-Secret!42';
const SECRET_B = 'Second-Account-Secret#73';
const TASK_SECRET = '只有验证后可见的任务细节 TASK-SECRET-927';
const NOTE_SECRET = '机密正文 NOTE-SECRET-481';
const N = JSON.stringify;
const sleep = ms => new Promise(r => setTimeout(r, ms));
let child = null; let cdp = null; let passed = 0;

class CDP {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); this.errors = []; }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((ok, bad) => { this.ws.addEventListener('open', ok, { once: true }); this.ws.addEventListener('error', () => bad(new Error('CDP socket failed')), { once: true }); });
    this.ws.addEventListener('message', ev => { const m = JSON.parse(String(ev.data)); if (m.id) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result); } else if (m.method === 'Runtime.exceptionThrown') this.errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') this.errors.push(m.params.entry.text); });
    for (const method of ['Runtime.enable', 'Log.enable', 'Page.enable']) await this.send(method);
  }
  send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++this.id; this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async ev(expression) { const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.exceptionDetails) throw new Error(`Browser expression failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`); return r.result.value; }
  async wait(expr, timeout = 15000, label = expr) { const until = Date.now() + timeout; while (Date.now() < until) { try { if (await this.ev(`Boolean(${expr})`)) return; } catch {} await sleep(100); } let detail = ''; try { detail = (await this.ev('document.body?.innerText?.slice(0,1200) || ""')).replace(/\s+/g, ' '); } catch {} throw new Error(`等待超时：${label}；页面：${detail}`); }
  async click(sel) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing ${sel}');if(e.disabled)throw new Error('disabled ${sel}');e.click();return true;})()`); }
  async clickAttr(sel, attr, value) { return await this.ev(`(()=>{const e=[...document.querySelectorAll(${N(sel)})].find(x=>x.getAttribute(${N(attr)})===${N(value)});if(!e)throw new Error('missing ${sel} ${attr}=${value}');if(e.disabled)throw new Error('disabled');e.click();return true;})()`); }
  async clickWork(action, extra = '') { return await this.ev(`(()=>{const e=document.querySelector('[data-work-action=${N(action)}]${extra}');if(!e)throw new Error('missing work action ${action}');if(e.disabled)throw new Error('disabled ${action}');e.click();return true;})()`); }
  async fill(sel, val) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing field ${sel}');const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;if(set)set.call(e,${N(val)});else e.value=${N(val)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`); }
  async text(sel) { return await this.ev(`document.querySelector(${N(sel)})?.innerText?.trim() ?? null`); }
  async shot(name, pause = 350) { await sleep(pause); const r = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true }); writeFileSync(resolve(shots, name + '.png'), Buffer.from(r.data, 'base64')); }
}
function stage(title) { passed++; process.stdout.write('PASS ' + title + '\n'); }
async function attach() { for (let i = 0; i < 240; i++) { try { const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); const page = pages.find(p => p.type === 'page' && p.webSocketDebuggerUrl); if (page) { const c = new CDP(page.webSocketDebuggerUrl); await c.connect(); return c; } } catch {} await sleep(150); } throw new Error('WebView2 debugging endpoint did not appear'); }
async function launch(reload = false) {
  child = spawn(exe, ['--vault', vault], { cwd: root, stdio: 'ignore', env: { ...process.env, KEYNEST_E2E_PREFERENCES_PATH: prefs, KEYNEST_E2E_ATTACH_DIR: fixtures, WEBVIEW2_USER_DATA_FOLDER: resolve(out, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
  cdp = await attach(); await cdp.wait('document.readyState === "complete" && !!document.querySelector("#app")');
  if (reload) { await cdp.send('Page.reload', { ignoreCache: true }); await cdp.wait('document.readyState === "complete" && !!document.querySelector("#app")', 12000, 'reload app'); }
}
async function stopChild() { try { cdp?.ws?.close(); } catch {} cdp = null; if (child && child.exitCode === null) { child.kill(); await new Promise(r => { const t = setTimeout(r, 2500); child.once('exit', () => { clearTimeout(t); r(); }); }); } child = null; }
async function unlockByAccess() { await cdp.fill('#unlock-password', ACCESS); await cdp.click('#auth-form button[type=submit]'); await cdp.wait('!!document.querySelector(".shell .list-pane")', 18000, '解锁保险库'); }
async function createAccountUI(account, password, url, notes) {
  await cdp.click('.list-top [data-action="new-entry"]'); await cdp.wait('!!document.querySelector("#entry-form")', 8000);
  await cdp.fill('#edit-account', account); await cdp.fill('#edit-password', password); await cdp.fill('#edit-url', url); await cdp.fill('#edit-notes', notes);
  await cdp.click('#entry-form [data-action="save-entry"]'); await cdp.wait(`Array.from(document.querySelectorAll('.card')).some(c=>c.innerText.includes(${N(account)})) && !document.querySelector('#entry-form')`, 15000, '保存账户 ' + account);
}
async function invoke(name, args = {}) { return await cdp.ev(`window.__TAURI__.core.invoke(${N(name)}, ${args ? N(args) : '{}'})`); }

async function main() {
  try {
    if (!existsSync(exe)) throw new Error('missing executable ' + exe);
    for (const p of [vault, vault + '.bak', vault + '.new', prefs]) rmSync(p, { force: true });
    rmSync(resolve(out, 'webview'), { recursive: true, force: true });
    rmSync(resolve(out, 'v04-e2e.kv.materials'), { recursive: true, force: true });
    writeFileSync(join(fixtures, 'link-source.txt'), 'V04-LINKED-FIXTURE-BYTES');
    writeFileSync(join(fixtures, 'copy-source.txt'), 'V04-COPIED-FIXTURE-BYTES');
    writeFileSync(join(fixtures, 'move-source.txt'), 'V04-MOVED-FIXTURE-BYTES');
    writeFileSync(join(fixtures, 'bind-source.txt'), 'V04-BIND-FIXTURE-BYTES');
    await launch(false);
    await invoke('initialize_vault', { master: MASTER, access: ACCESS });
    await cdp.send('Page.reload', { ignoreCache: true }); await cdp.wait('!!document.querySelector("#unlock-password")', 10000, '初始解锁表单');
    await unlockByAccess();
    assert.match(await cdp.ev('document.title'), /牢坚果/);
    const nav = await cdp.ev(`Array.from(document.querySelectorAll('.sidebar .nav-item')).map(n=>({text:n.querySelector('.nav-label')?.innerText.trim() || '',action:n.dataset.action,visible:n.getBoundingClientRect().width>0}))`);
    assert.deepEqual(nav.map(n => n.text), ['账户管理', '任务管理', '笔记资料', '生成密码', '设备同步', '访问设置', '立即锁定']);
    assert.equal(nav.length, 7); assert.equal(nav[0].text, '账户管理');
    assert.equal(await cdp.ev(`!!document.querySelector('.sidebar [data-action="new-entry"]')`), false, 'sidebar must not own New Account');
    assert.equal(await cdp.text('.list-top h1'), '账户管理');
    assert.ok(await cdp.ev(`!!document.querySelector('.list-top [data-action="new-entry"]')`));
    assert.ok((await cdp.ev(`document.querySelector('.side-top .brand').innerText`)).includes('牢坚果'));
    await cdp.shot('v04-accounts-sidebar');
    stage('牢坚果品牌、账户管理命名；新建账户只位于账户管理页面，侧栏不再有新建入口');

    await createAccountUI('alpha@example.test', SECRET_A, 'https://alpha.example.test/login', 'Alpha 的私密备注：仅验证后可见 ALPHA-NOTE-55');
    await createAccountUI('beta@example.test', SECRET_B, 'https://beta.example.test/app', 'Beta 私密备注 BETA-NOTE-66');
    assert.equal(await cdp.ev(`document.querySelectorAll('.card').length`), 2);
    stage('账户管理页内新建两个虚构账户并保存');

    await cdp.click('.sidebar [data-action="open-generator"]');
    await cdp.wait('!!document.querySelector(".generator-panel #random-controls")', 8000, '打开密码生成器');
    await cdp.clickAttr('.gen-preset', 'data-preset', 'alnum');
    await cdp.wait(`document.querySelector('.gen-preset.active')?.dataset.preset === 'alnum' && document.querySelector('#generator-result')?.textContent.length === 20 && !/[^A-Za-z0-9]/.test(document.querySelector('#generator-result').textContent)`, 9000, '无符号随机密码');
    let generated = await cdp.text('#generator-result');
    assert.match(generated, /^[A-Za-z0-9]{20}$/); assert.match(generated, /[A-Z]/); assert.match(generated, /[a-z]/); assert.match(generated, /[0-9]/);
    assert.equal(await cdp.ev(`document.querySelector('[data-random="symbols"]').checked`), false);
    await cdp.shot('v04-random-no-symbols', 150);
    await cdp.clickAttr('.gen-preset', 'data-preset', 'letters');
    await cdp.wait(`document.querySelector('.gen-preset.active')?.dataset.preset === 'letters' && document.querySelector('#generator-result')?.textContent.length === 20 && /^[A-Za-z]+$/.test(document.querySelector('#generator-result').textContent)`, 9000, '仅大小写随机密码');
    generated = await cdp.text('#generator-result'); assert.match(generated, /^[A-Za-z]{20}$/); assert.match(generated, /[A-Z]/); assert.match(generated, /[a-z]/);
    stage('随机生成预设：必须包含大小写且不含特殊符号的规则可以一键选择并真实满足');

    await cdp.clickAttr('.gen-tab', 'data-tab', 'pattern');
    await cdp.wait('!!document.querySelector("#pattern-controls #new-pattern-prefix")', 8000, '切换规律生成');
    await cdp.fill('#new-pattern-prefix', 'abc-'); await cdp.fill('#new-pattern-url', 'https://github.com/login'); await cdp.fill('#new-pattern-extra', '!'); await cdp.fill('#pattern-length', '6');
    for (const id of ['pattern-require-upper', 'pattern-require-lower', 'pattern-forbid-symbols']) await cdp.click('#' + id);
    await cdp.wait(`document.querySelector('#generator-result')?.textContent === 'abcgithuB'`, 10000, '规律密码同时满足大小写与无特殊符号');
    let result = await cdp.text('#generator-result');
    assert.match(result, /^[A-Za-z0-9]+$/); assert.match(result, /[A-Z]/); assert.match(result, /[a-z]/); assert.equal(result.includes('-'), false); assert.equal(result.includes('!'), false);
    assert.ok((await cdp.text('#pattern-explain')).includes('abcgithuB'), 'local explain mirrors backend policy');
    assert.equal(await cdp.ev(`document.querySelector('#pattern-require-upper').checked && document.querySelector('#pattern-require-lower').checked && document.querySelector('#pattern-forbid-symbols').checked`), true);
    await cdp.fill('#pattern-rule-name', '公司邮箱规则');
    await cdp.clickAttr('[data-action="remember-pattern"]', 'data-action', 'remember-pattern');
    await cdp.wait(`document.querySelector('.saved-rule-main strong')?.innerText === '公司邮箱规则'`, 10000, '记住公司邮箱规律');
    let rules = await invoke('patterns_list');
    assert.equal(rules.length, 1); assert.equal(rules[0].name, '公司邮箱规则'); assert.deepEqual(rules[0].options.policy, { requireUpper: true, requireLower: true, forbidSymbols: true });
    assert.equal(rules[0].options.prefix, 'abc-');
    assert.equal(readFileSync(vault, 'utf8').includes('公司邮箱规则'), false, 'rule name must not be plaintext on disk');
    await cdp.fill('#new-pattern-prefix', 'Firm-'); await cdp.fill('#pattern-rule-name', '公司邮箱新版');
    await cdp.wait(`document.querySelector('#generator-result')?.textContent === 'Firmgithub'`, 10000, '更新规律预览');
    assert.ok((await cdp.text('[data-action="remember-pattern"]')).includes('更新规律'));
    await cdp.clickAttr('[data-action="remember-pattern"]', 'data-action', 'remember-pattern');
    await cdp.wait(`document.querySelector('.saved-rule-main strong')?.innerText === '公司邮箱新版'`, 10000, '更新已记住规律');
    rules = await invoke('patterns_list'); assert.equal(rules.length, 1); assert.equal(rules[0].options.prefix, 'Firm-'); assert.equal(rules[0].name, '公司邮箱新版');
    await cdp.ev(`(()=>{const b=document.querySelector('.gen-body'); b.scrollTop=b.scrollHeight; return true;})()`);
    await cdp.shot('v04-generator-remembered', 200);
    await stage('规律生成可记住、改名并更新，规则加密保存在本机；预览与后端在强制大小写/无符号时一致');

    await cdp.click('.generator-panel [data-action="close-dialog"]'); await cdp.wait('!document.querySelector(".generator-panel")', 8000);
    await cdp.click('.sidebar [data-action="open-generator"]'); await cdp.wait('!!document.querySelector(".generator-panel")', 8000);
    await cdp.clickAttr('.gen-tab', 'data-tab', 'pattern'); await cdp.wait('!!document.querySelector(".saved-rule-main")', 8000, '已记住规律列表');
    await cdp.click('.saved-rule-main');
    await cdp.wait(`document.querySelector('#new-pattern-prefix')?.value === 'Firm-' && document.querySelector('#generator-result')?.textContent === 'Firmgithub' && document.querySelector('#pattern-forbid-symbols')?.checked`, 10000, '复用已记住规律');
    await cdp.click('.generator-panel [data-action="close-dialog"]'); await cdp.wait('!document.querySelector(".generator-panel")', 8000);
    stage('重新打开生成器可直接点选已记住规律并恢复前缀、网址、字符要求');

    await cdp.click('.sidebar [data-action="open-work-tasks"]'); await cdp.wait('!!document.querySelector(".wk-tasks") && document.querySelector("#work-root")?.getAttribute("aria-hidden") === "false"', 12000, '打开任务工作区');
    let geometry = await cdp.ev(`(()=>{const s=document.querySelector('.sidebar').getBoundingClientRect(),w=document.querySelector('#work-root').getBoundingClientRect();return {sw:s.width,sr:s.right,sl:s.left,wl:w.left,ww:w.width,workBrand:getComputedStyle(document.querySelector('.wk-top .wk-brand')).display,current:document.querySelector('.sidebar .nav-item.current')?.dataset.action};})()`);
    assert.ok(geometry.sw >= 200 && geometry.wl >= geometry.sr - 1 && geometry.ww > 500, 'sidebar stays visible beside work: ' + N(geometry));
    assert.equal(geometry.workBrand, 'none'); assert.equal(geometry.current, 'open-work-tasks');
    assert.equal(await cdp.ev(`document.elementFromPoint(document.querySelector('.sidebar').getBoundingClientRect().left + 40, 300)?.closest('.sidebar') !== null`), true, 'sidebar topmost at its coordinates');
    await cdp.shot('v04-sidebar-tasks', 250);
    await cdp.click('.side-toggle'); await cdp.wait(`document.body.classList.contains('sidebar-collapsed')`, 5000, '侧栏收起');
    await sleep(400);
    geometry = await cdp.ev(`(()=>{const s=document.querySelector('.sidebar').getBoundingClientRect(),w=document.querySelector('#work-root').getBoundingClientRect();const labels=Array.from(document.querySelectorAll('.sidebar .nav-label')).map(x=>getComputedStyle(x).display);const icons=Array.from(document.querySelectorAll('.sidebar .nav-item .icon')).map(x=>{const r=x.getBoundingClientRect();return {w:r.width,h:r.height,inside:r.left>=s.left-1&&r.right<=s.right+1};});return {sw:s.width,sr:s.right,wl:w.left,labels,icons,current:document.querySelector('.sidebar .nav-item.current')?.dataset.action,pref:localStorage.getItem('keynest.sidebarCollapsed')};})()`);
    assert.ok(geometry.sw >= 55 && geometry.sw <= 70 && geometry.wl >= geometry.sr - 1, 'collapsed rail still offsets work: ' + N(geometry)); assert.equal(geometry.labels.every(x => x === 'none'), true); assert.equal(geometry.icons.length, 7); assert.ok(geometry.icons.every(i => i.w >= 14 && i.h >= 14 && i.inside), 'icons remain visible: ' + N(geometry.icons)); assert.equal(geometry.current, 'open-work-tasks'); assert.equal(geometry.pref, '1');
    await cdp.shot('v04-sidebar-collapsed', 300);
    await cdp.click('.side-toggle'); await cdp.wait(`!document.body.classList.contains('sidebar-collapsed')`, 5000, '侧栏展开');
    await sleep(400);
    geometry = await cdp.ev(`(()=>{const s=document.querySelector('.sidebar').getBoundingClientRect(),w=document.querySelector('#work-root').getBoundingClientRect();return {sw:s.width,wl:w.left,label:getComputedStyle(document.querySelector('.sidebar .nav-label')).display,pref:localStorage.getItem('keynest.sidebarCollapsed')};})()`);
    assert.ok(geometry.sw >= 200 && geometry.wl >= geometry.sw - 1 && geometry.label !== 'none' && geometry.pref === '0', 'expanded again: ' + N(geometry));
    await cdp.click('.sidebar [data-action="open-work-notes"]'); await cdp.wait('!!document.querySelector(".wk-notes") && document.querySelector(".sidebar [data-action=open-work-notes]")?.classList.contains("current")', 8000, '侧栏切换到笔记');
    assert.ok(await cdp.ev(`document.querySelector('.sidebar').getBoundingClientRect().width > 200`));
    await cdp.click('.sidebar [data-action="open-work-tasks"]'); await cdp.wait('!!document.querySelector(".wk-tasks") && document.querySelector(".sidebar [data-action=open-work-tasks]")?.classList.contains("current")', 8000, '侧栏切回任务');
    stage('侧边栏固定在任务/笔记旁不再消失；收起为 62px 图标栏并记住折叠偏好，展开/切换导航正常');

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }); await sleep(450);
    const mobileNav = await cdp.ev(`(()=>{const s=document.querySelector('.sidebar').getBoundingClientRect(),w=document.querySelector('#work-root').getBoundingClientRect();return {top:s.top,bottom:s.bottom,left:s.left,w:w.width,bottomGap:s.top-w.bottom,display:getComputedStyle(document.querySelector('.sidebar')).display,items:document.querySelectorAll('.sidebar .nav-item').length,scroll:document.documentElement.scrollWidth};})()`);
    assert.ok(mobileNav.top >= 780 && mobileNav.bottom >= 843 && mobileNav.bottomGap >= -0.5 && mobileNav.bottomGap <= 4 && Math.abs(mobileNav.w - 390) <= 1 && mobileNav.items === 7 && mobileNav.scroll <= 390, 'mobile bottom nav stays visible under work: ' + N(mobileNav));
    await cdp.shot('v04-mobile-persistent-nav', 250);
    await cdp.send('Emulation.clearDeviceMetricsOverride'); await sleep(400);
    await cdp.click('.sidebar [data-action="focus-list"]'); await cdp.wait('!document.querySelector(".wk-tasks") && document.querySelector("#work-root")?.getAttribute("aria-hidden") === "true" && !!document.querySelector(".list-pane") && document.querySelector(".sidebar [data-action=focus-list]")?.classList.contains("current")', 8000, '侧栏返回账户管理');
    stage('390×844 移动底栏在任务区保持可见；点击侧栏账户管理关闭工作区并恢复账户页');

    const taskRes = await invoke('work_task_create', { input: { title: '秘密任务', details: TASK_SECRET, quadrant: 1, source: '微信', dueDate: '2026-12-31', completed: false, noteIds: [] } });
    const noteRes = await invoke('work_note_create', { input: { title: '秘密笔记', body: NOTE_SECRET + '\n第二行私密素材', sourceUrl: 'https://notes.example.test/private', category: '数据', } });
    assert.ok(taskRes.tasks?.some(t => t.title === '秘密任务')); assert.ok(noteRes.notes?.some(n => n.body === NOTE_SECRET + '\n第二行私密素材'));

    await cdp.click('.sidebar [data-action="open-access"]'); await cdp.wait('!!document.querySelector(".verify-mode-setting") && !!document.querySelector("#access-master")', 8000, '访问设置含验证模式');
    assert.equal(await cdp.ev(`document.querySelector('input[name="verify-mode"]:checked')?.value`), 'entry');
    assert.ok((await cdp.text('.verify-mode-setting')).includes('进入应用时验证') && (await cdp.text('.verify-mode-setting')).includes('每次查看时验证'));
    await cdp.shot('v04-verification-settings', 200);
    await cdp.fill('#access-master', MASTER);
    await cdp.click('input[name="verify-mode"][value="view"]');
    await cdp.clickAttr('[data-action="save-verification-mode"]', 'data-action', 'save-verification-mode');
    await cdp.wait('!!document.querySelector(".pv-home") && !document.querySelector("#unlock-password") && !document.querySelector(".list-pane")', 15000, '切换为每次查看时验证并免解锁进入');
    let boot = await invoke('bootstrap'); assert.equal(boot.verificationMode, 'view'); assert.equal(boot.vault.unlocked, false);
    assert.ok(JSON.parse(readFileSync(prefs, 'utf8')).verificationMode === 'view');
    assert.ok((await cdp.ev('document.body.innerText')).includes('免解锁进入'));
    await cdp.shot('v04-per-view-home', 300);
    stage('访问设置新增验证模式；保存为“每次查看时验证”后立即回到免解锁首页，设备本机偏好持久化');

    let locked = await cdp.ev(`(async()=>{let work,sync;try{await window.__TAURI__.core.invoke('work_get');work='allowed'}catch(e){work=String(e)};try{await window.__TAURI__.core.invoke('sync_entries');sync='allowed'}catch(e){sync=String(e)};return {work,sync}})()`);
    assert.ok(locked.work !== 'allowed' && locked.work.includes('已锁定') && locked.sync !== 'allowed', 'backend must not return data before first verification: ' + N(locked));
    assert.equal((await cdp.ev('document.body.innerText')).includes(TASK_SECRET), false);
    await cdp.clickAttr('.pv-card', 'data-section', 'tasks');
    await cdp.wait('!!document.querySelector("#verify-form #verify-password")', 8000, '进入任务模块前验证');
    assert.ok((await cdp.text('.verify-card')).includes('进入任务管理'));
    await cdp.shot('v04-verify-prompt', 180);
    await cdp.fill('#verify-password', 'wrong-session-pass-0'); await cdp.click('#verify-form button[type=submit]');
    await cdp.wait('document.querySelector("#verify-error")?.innerText.includes("访问密码不正确")', 8000, '错误访问密码被拒绝');
    assert.ok(await cdp.ev(`!!document.querySelector('#verify-form') && document.querySelector('#work-root').getAttribute('aria-hidden') === 'true'`));
    await cdp.fill('#verify-password', ACCESS); await cdp.click('#verify-form button[type=submit]');
    await cdp.wait('!document.querySelector("#verify-form") && !!document.querySelector(".wk-tasks")', 15000, '首次验证进入任务工作区');
    boot = await invoke('bootstrap'); assert.equal(boot.vault.unlocked, true);
    assert.ok((await cdp.text('.wk-board-pane')).includes('秘密任务'));
    assert.equal((await cdp.ev('document.body.innerText')).includes(TASK_SECRET), false, 'board must not show redacted task details');
    const summary = await invoke('work_get'); const taskSummary = summary.tasks.find(t => t.title === '秘密任务'); const noteSummary = summary.notes.find(n => n.title === '秘密笔记');
    assert.equal(taskSummary.details, ''); assert.equal(noteSummary.body, ''); assert.equal(noteSummary.sourceUrl, '');
    const redactedEntries = await invoke('sync_entries'); assert.equal(redactedEntries.length, 2); assert.ok(redactedEntries.every(e => e.password === '' && e.notes === ''));
    assert.equal(await cdp.text('.wk-tab[data-tab="notes"] em'), '1', 'notes summary count is available for navigation');
    assert.equal(noteSummary.title, '秘密笔记');
    assert.equal((await cdp.ev('document.body.innerText')).includes(NOTE_SECRET), false);
    stage('免解锁进入后首次验证才开放列表；后端对任务详情、笔记正文/网址及账户密码全部脱敏，界面无明文');

    const taskId = taskSummary.id, noteId = noteSummary.id;
    const denyUpdate = await cdp.ev(`(async()=>{try{await window.__TAURI__.core.invoke('work_task_update',{id:${N(taskId)},input:{title:'被拦截的改写',details:'',quadrant:1,source:'微信',dueDate:'',completed:false,noteIds:[]},viewToken:null});return 'allowed'}catch(e){return String(e)}})()`);
    assert.ok(denyUpdate !== 'allowed' && denyUpdate.includes('请先验证'), 'backend rejects workspace write without per-view grant: ' + denyUpdate);
    const denyEntry = await cdp.ev(`(async()=>{try{await window.__TAURI__.core.invoke('update_entry',{id:${N(redactedEntries[0].id)},entry:{account:'x',password:'x',url:'',notes:''},viewToken:null});return 'allowed'}catch(e){return String(e)}})()`);
    assert.ok(denyEntry !== 'allowed' && denyEntry.includes('请先验证'), 'backend rejects entry write without per-view grant: ' + denyEntry);
    await cdp.click('.wk-quad .wk-task-card [data-work-action="open-task"]');
    await cdp.wait('!!document.querySelector("#verify-form") && document.querySelector(".verify-for")?.innerText.includes("秘密任务")', 8000, '打开任务前逐项验证');
    await cdp.fill('#verify-password', 'wrong-item-pass-1'); await cdp.click('#verify-form button[type=submit]'); // gitleaks:allow 虚构测试输入，非真实口令
    await cdp.wait('document.querySelector("#verify-error")?.innerText.includes("访问密码不正确")', 9000, '逐项验证拒绝错误密码');
    await cdp.click('.verify-card [data-action="verify-cancel"]'); await cdp.wait('!document.querySelector("#verify-form")', 5000, '取消逐项验证');
    assert.equal(await cdp.ev(`!!document.querySelector('.wk-task-view')`), false); assert.equal((await cdp.ev('document.body.innerText')).includes('TASK-SECRET-927'), false);
    await cdp.click('.wk-quad .wk-task-card [data-work-action="open-task"]'); await cdp.wait('!!document.querySelector("#verify-form #verify-password")', 8000, '再次打开重新要求验证');
    await cdp.fill('#verify-password', ACCESS); await cdp.click('#verify-form button[type=submit]');
    await cdp.wait('!!document.querySelector(".wk-task-view") && document.querySelector(".wk-detail-pane")?.innerText.includes("TASK-SECRET-927")', 15000, '验证后显示任务详情');
    assert.equal((await invoke('work_get')).tasks.find(t => t.id === taskId).details, '', 'list API stays redacted while verified detail is shown');
    stage('每次打开任务都要求逐项验证；取消/错误不显示内容，正确后仅该条详情可见且列表接口仍脱敏，无授权令牌的改写被后端拒绝');

    await cdp.clickWork('edit-task'); await cdp.wait('!!document.querySelector("#wk-task-form")', 8000, '已授权后编辑任务');
    assert.ok((await cdp.ev(`document.querySelector('#wk-task-details').value`)).includes('TASK-SECRET-927'));
    await cdp.fill('#wk-task-details', TASK_SECRET + ' 已授权补充'); await cdp.click('.wk-editor [data-work-action="save-task"]');
    await cdp.wait('!!document.querySelector(".wk-task-view") && document.querySelector(".wk-detail-pane")?.innerText.includes("已授权补充")', 12000, '保存授权任务编辑');
    assert.equal((await invoke('work_get')).tasks.find(t => t.id === taskId).details, '', 'mutation response/list remains redacted');
    await cdp.clickWork('attach-material', '[data-mode="link"]');
    await cdp.wait(`Array.from(document.querySelectorAll('.wk-material')).some(m=>m.innerText.includes('link-source.txt') && m.innerText.includes('本机原文件') && m.innerText.includes('映射原文件'))`, 15000, '逐项授权后挂载资料');
    assert.ok(existsSync(join(fixtures, 'link-source.txt')) && readFileSync(join(fixtures, 'link-source.txt'), 'utf8') === 'V04-LINKED-FIXTURE-BYTES');
    const postAttach = await invoke('work_get'); const attached = postAttach.tasks.find(t => t.id === taskId).materials.find(m => m.name === 'link-source.txt'); assert.ok(attached && attached.local === null, 'summary does not expose local material path');
    await cdp.shot('v04-per-view-task-detail', 300);
    stage('已验证视图内编辑与映射资料成功，返回的仅是该任务的完整详情，摘要及列表不泄露正文或本机路径');

    await cdp.clickWork('task-back'); await cdp.wait('!document.querySelector(".wk-task-view") && !document.querySelector(".wk-detail-open")', 8000, '返回看板清除任务详情'); await sleep(350);
    const grantLifecycle = await invoke('verify_task', { id: taskId, password: ACCESS });
    assert.ok(grantLifecycle.token && grantLifecycle.task.details.includes('已授权补充'));
    const t = grantLifecycle.task;
    const firstUse = await invoke('work_task_update', { id: taskId, viewToken: grantLifecycle.token, input: { title: t.title, details: t.details, quadrant: t.quadrant, source: t.source, dueDate: t.dueDate || '', completed: t.completed, noteIds: t.noteIds || [] } });
    assert.equal(firstUse.task.details, t.details, 'fresh grant permits authorized update of its own target');
    assert.equal(await invoke('end_view', { token: grantLifecycle.token }), true);
    const revokedArgs = JSON.stringify({ id: taskId, input: { title: '旧令牌不应生效', details: '', quadrant: 1, source: '微信', dueDate: '', completed: false, noteIds: [] }, viewToken: grantLifecycle.token });
    const afterEnd = await cdp.ev(`(async()=>{try{await window.__TAURI__.core.invoke('work_task_update',${revokedArgs});return 'allowed'}catch(e){return String(e)}})()`);
    assert.ok(afterEnd !== 'allowed' && afterEnd.includes('失效'), 'ended grant is revoked by backend: ' + afterEnd);
    await cdp.click('.wk-quad .wk-task-card [data-work-action="open-task"]'); await cdp.wait('!!document.querySelector("#verify-form")', 8000, '离开后重新打开需再次验证');
    await cdp.click('.verify-card [data-action="verify-cancel"]'); await cdp.wait('!document.querySelector("#verify-form")', 5000);
    stage('离开详情清除已验证状态，同一任务再次打开仍重新询问；后端授权令牌仅对目标生效，end_view 后旧令牌无法再改写');

    await cdp.click('.sidebar [data-action="open-work-notes"]'); await cdp.wait('!!document.querySelector(".wk-notes") && !document.querySelector(".wk-task-view")', 8000, '切到笔记后任务验证清除');
    let notesText = await cdp.text('.wk-notes'); assert.ok(notesText.includes('秘密笔记') && notesText.includes('验证后查看正文') && !notesText.includes('NOTE-SECRET'));
    assert.ok((await cdp.ev(`document.querySelector('#wk-note-search').placeholder`)).includes('搜索标题、分类或资料名'));
    await cdp.click('.wk-note-card'); await cdp.wait('!!document.querySelector("#verify-form") && document.querySelector(".verify-for")?.innerText.includes("秘密笔记")', 8000, '打开笔记前验证');
    await cdp.fill('#verify-password', ACCESS); await cdp.click('#verify-form button[type=submit]');
    await cdp.wait('!!document.querySelector(".wk-note-view") && document.querySelector(".wk-note-body")?.innerText.includes("NOTE-SECRET-481")', 15000, '验证后显示笔记正文');
    assert.ok((await cdp.text('.wk-note-view')).includes('https://notes.example.test/private'));
    await cdp.clickWork('edit-note'); await cdp.wait('!!document.querySelector("#wk-note-form")', 8000, '已授权后编辑笔记');
    await cdp.fill('#wk-note-body', NOTE_SECRET + ' 已验证更新'); await cdp.click('.wk-editor [data-work-action="save-note"]');
    await cdp.wait('!!document.querySelector(".wk-note-view") && document.querySelector(".wk-note-body")?.innerText.includes("已验证更新")', 12000, '保存授权笔记编辑');
    assert.equal((await invoke('work_get')).notes.find(n => n.id === noteId).body, '', 'note list remains redacted');
    await cdp.shot('v04-per-view-note', 300);
    stage('笔记列表与搜索不泄露正文；进入笔记逐项验证后可查看并编辑正文/网址，摘要接口仍保持脱敏');

    await cdp.click('.sidebar [data-action="focus-list"]'); await cdp.wait('!document.querySelector(".wk-note-view") && document.querySelector("#work-root").getAttribute("aria-hidden") === "true" && !!document.querySelector(".list-pane")', 8000, '从固定侧栏回账户管理');
    assert.equal((await cdp.text('.detail-pane')).includes('ALPHA-NOTE-55'), false);
    await cdp.ev(`(()=>{const c=Array.from(document.querySelectorAll('.card')).find(x=>x.innerText.includes('alpha@example.test'));c.click();return true})()`);
    await cdp.wait('!!document.querySelector("#verify-form") && document.querySelector(".verify-for")?.innerText.includes("alpha@example.test")', 8000, '打开账户前验证');
    await cdp.fill('#verify-password', ACCESS); await cdp.click('#verify-form button[type=submit]');
    await cdp.wait('!!document.querySelector("#saved-password") && document.querySelector(".detail-pane")?.innerText.includes("ALPHA-NOTE-55")', 15000, '验证后显示账户详情');
    assert.equal((await cdp.text('#saved-password')).includes('•'), true); assert.equal((await cdp.ev('document.body.innerText')).includes(SECRET_A), false, 'password stays masked after opening');
    await cdp.click('[data-action="reveal-password"]'); await cdp.wait(`document.querySelector('#saved-password')?.textContent === ${N(SECRET_A)}`, 6000, '验证后主动查看密码');
    await cdp.click('[data-action="reveal-password"]');
    await cdp.ev(`(()=>{const c=Array.from(document.querySelectorAll('.card')).find(x=>x.innerText.includes('beta@example.test'));c.click();return true})()`);
    await cdp.wait('!!document.querySelector("#verify-form") && document.querySelector(".verify-for")?.innerText.includes("beta@example.test")', 8000, '切换另一账户重新验证');
    await cdp.fill('#verify-password', ACCESS); await cdp.click('#verify-form button[type=submit]');
    await cdp.wait('!!document.querySelector("#saved-password") && document.querySelector(".detail-pane")?.innerText.includes("BETA-NOTE-66")', 15000, '第二个账户验证');
    await cdp.click('[data-action="reveal-password"]'); await cdp.wait(`document.querySelector('#saved-password')?.textContent === ${N(SECRET_B)}`, 6000);
    await cdp.click('[data-action="reveal-password"]');
    await cdp.shot('v04-per-view-account', 300);
    stage('账户仍在首次验证后的列表中；每个账户打开都重新验证，验证前不显示密码/备注，验证后默认遮挡并可主动查看');

    await cdp.ev('window.__keynestAndroidLock()');
    await cdp.wait('!!document.querySelector(".pv-home") && !document.querySelector("#unlock-password") && !document.querySelector(".list-pane") && document.querySelector("#work-root").innerHTML === ""', 12000, '暂停后回到免解锁验证首页并清空明文');
    assert.equal((await cdp.ev('document.body.innerText')).includes(SECRET_B) || (await cdp.ev('document.body.innerText')).includes('BETA-NOTE'), false);
    await sleep(350);
    assert.equal((await invoke('bootstrap')).vault.unlocked, false);
    stage('暂停锁定清除账户界面明文与工作区 DOM，回到验证首页而不是强制解锁页；后端重新拒绝读取');

    await stopChild();
    await launch(false);
    await cdp.wait('!!document.querySelector(".pv-home") && !document.querySelector("#unlock-password")', 15000, '重启后按设备偏好免解锁进入');
    boot = await invoke('bootstrap'); assert.equal(boot.verificationMode, 'view'); assert.equal(boot.vault.unlocked, false);
    assert.ok((await cdp.ev('document.body.innerText')).includes('牢坚果'));
    await cdp.clickAttr('.pv-card', 'data-section', 'accounts');
    await cdp.wait('!!document.querySelector("#verify-form #verify-password")', 8000, '重启后首次进入模块验证'); await cdp.fill('#verify-password', ACCESS); await cdp.click('#verify-form button[type=submit]');
    await cdp.wait('!!document.querySelector(".list-pane") && document.querySelectorAll(".card").length === 2', 15000, '重启后解锁摘要');
    await cdp.click('.sidebar [data-action="open-generator"]'); await cdp.wait('!!document.querySelector(".generator-panel")', 8000);
    await cdp.clickAttr('.gen-tab', 'data-tab', 'pattern'); await cdp.wait('!!document.querySelector(".saved-rule-main")', 8000, '重启后已记住规律恢复');
    assert.equal(await cdp.text('.saved-rule-main strong'), '公司邮箱新版');
    await cdp.click('.saved-rule-main'); await cdp.wait(`document.querySelector('#new-pattern-prefix')?.value === 'Firm-' && document.querySelector('#generator-result')?.textContent === 'Firmgithub'`, 10000, '重启后复用规律');
    await cdp.click('.generator-panel [data-action="close-dialog"]'); await cdp.wait('!document.querySelector(".generator-panel")', 8000);
    stage('重启应用后验证模式仍为每次查看时验证且免解锁进入；已验证的规律从加密保险库恢复并可复用');

    await cdp.click('.sidebar [data-action="open-access"]'); await cdp.wait('!!document.querySelector(".verify-mode-setting")', 8000, '逐项会话进入访问设置');
    assert.equal(await cdp.ev(`document.querySelector('input[name="verify-mode"]:checked')?.value`), 'view');
    await cdp.fill('#access-master', MASTER); await cdp.click('input[name="verify-mode"][value="entry"]'); await cdp.clickAttr('[data-action="save-verification-mode"]', 'data-action', 'save-verification-mode');
    await cdp.wait('!!document.querySelector("#unlock-password") && !document.querySelector(".pv-home") && !document.querySelector(".shell")', 15000, '切回默认进入应用时验证');
    boot = await invoke('bootstrap'); assert.equal(boot.verificationMode, 'entry'); assert.equal(boot.vault.unlocked, false);
    assert.equal(JSON.parse(readFileSync(prefs, 'utf8')).verificationMode, 'entry');
    await unlockByAccess(); assert.ok(await cdp.ev('document.querySelector(".sidebar .nav-item.current")?.dataset.action === "focus-list"'));
    await cdp.wait('!!document.querySelector("#saved-password")', 8000, '进入时验证模式解锁即可看到账户详情'); assert.equal(await cdp.ev('!!document.querySelector("#verify-form")'), false);
    assert.equal(await cdp.ev('window.__TAURI__ && !document.querySelector(".pv-home")'), true);
    stage('可在设置中切回默认“进入应用时验证”；修改后显示解锁页，一次解锁即可正常使用且不再逐项询问');

    assert.deepEqual(cdp.errors, [], 'browser errors: ' + cdp.errors.join(' | '));
    process.stdout.write(`RESULT ${passed} v0.4 acceptance phases passed against ${exe}\n`);
  } finally {
    try { cdp?.ws?.close(); } catch {}
    if (child && child.exitCode === null) { try { child.kill(); } catch {} }
    await sleep(400);
  }
}
main().catch(e => { process.stderr.write('FAIL ' + e.stack + '\n'); process.exitCode = 1; });
