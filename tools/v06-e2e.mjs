// 牢坚果 0.6.0 real WebView2 acceptance for unlock and per-account password hints.
// Fictional data only. Unlock hints are intentional public vault metadata; account
// hints must stay encrypted and be redacted from every per-view summary.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const exe = process.env.KEYNEST_E2E_EXE || resolve(root, 'target/debug/keynest.exe');
const out = resolve(root, '.test-results', 'v06');
const shots = resolve(root, '.screenshots');
mkdirSync(out, { recursive: true }); mkdirSync(shots, { recursive: true });
const vault = resolve(out, 'v06-e2e.kv'); const prefs = resolve(out, 'preferences.json'); const port = 9347;
const MASTER = 'Synthetic v06 master 8 * calm';
const ACCESS = 'Synthetic v06 access 9!';
const NEW_ACCESS = 'Synthetic v06 access NEW 17#';
const MASTER_HINT = '第一只宠物的名字 + 常用年份';
const ACCESS_HINT = '杯子图案 + 两位数字';
const NEW_MASTER_HINT = '三段回忆：第一只宠物 + 常用年份';
const NEW_ACCESS_HINT = '访问回忆：杯子 + 两位数字';
const ROTATED_ACCESS_HINT = '轮换后新的访问提示：海风与数字';
const ACCOUNT = 'hint-account@example.test';
const ACCOUNT_PASSWORD = 'HintAccount-Secret!86';
const ACCOUNT_HINT = '网站首字母 + 纪念日年份';
const UPDATED_HINT = '更新后的账户回忆线索';
const FINAL_HINT = '最终账户提示：站点首字母加纪念日';
const N = JSON.stringify; const sleep = ms => new Promise(r => setTimeout(r, ms));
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
  async wait(expr, timeout = 15000, label = expr) { const until = Date.now() + timeout; while (Date.now() < until) { try { if (await this.ev(`Boolean(${expr})`)) return; } catch {} await sleep(100); } let detail = ''; try { detail = (await this.ev('document.body?.innerText?.slice(0,1100) || ""')).replace(/\s+/g, ' '); } catch {} throw new Error(`等待超时：${label}；页面：${detail}`); }
  async click(sel) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing ${sel}');if(e.disabled)throw new Error('disabled ${sel}');e.click();return true;})()`); }
  async fill(sel, val) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing field ${sel}');const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;if(set)set.call(e,${N(val)});else e.value=${N(val)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`); }
  async text(sel) { return await this.ev(`document.querySelector(${N(sel)})?.innerText?.trim() ?? null`); }
  async shot(name, pause = 300) { await sleep(pause); const r = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true }); writeFileSync(resolve(shots, name + '.png'), Buffer.from(r.data, 'base64')); }
}
function stage(title) { passed++; process.stdout.write('PASS ' + title + '\n'); }
async function attach() { for (let i = 0; i < 240; i++) { try { const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); const page = pages.find(p => p.type === 'page' && p.webSocketDebuggerUrl); if (page) { const c = new CDP(page.webSocketDebuggerUrl); await c.connect(); return c; } } catch {} await sleep(150); } throw new Error('WebView2 debugging endpoint did not appear'); }
async function launch() {
  child = spawn(exe, ['--vault', vault], { cwd: root, stdio: 'ignore', env: { ...process.env, KEYNEST_E2E_PREFERENCES_PATH: prefs, WEBVIEW2_USER_DATA_FOLDER: resolve(out, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
  cdp = await attach(); await cdp.wait('document.readyState === "complete" && !!document.querySelector("#app")');
}
async function stopChild() { try { cdp?.ws?.close(); } catch {} cdp = null; if (child && child.exitCode === null) { child.kill(); await new Promise(r => { const t = setTimeout(r, 2500); child.once('exit', () => { clearTimeout(t); r(); }); }); } child = null; await sleep(250); }
async function invoke(name, args = {}) { return await cdp.ev(`window.__TAURI__.core.invoke(${N(name)}, ${N(args)})`); }
async function unlockByPassword(password) { await cdp.fill('#unlock-password', password); await cdp.click('#auth-form button[type=submit]'); await cdp.wait('!!document.querySelector(".shell .list-pane")', 18000, 'password unlock'); }
async function openAccess() { await cdp.click('.sidebar [data-action="open-access"]'); await cdp.wait('!!document.querySelector(".password-hint-setting") && !!document.querySelector("#access-master")', 8000, 'open access settings'); }
async function lock() { await cdp.click('.sidebar [data-action="lock-vault"]'); await cdp.wait('!!document.querySelector("#unlock-password") && !document.querySelector(".shell")', 12000, 'manual lock to unlock form'); }
const rawVault = () => readFileSync(vault, 'utf8');

async function main() {
  try {
    if (!existsSync(exe)) throw new Error('missing executable ' + exe);
    for (const p of [vault, vault + '.bak', vault + '.new', prefs]) rmSync(p, { force: true });
    rmSync(resolve(out, 'webview'), { recursive: true, force: true });
    await launch();
    await cdp.wait('!!document.querySelector("#setup-password")', 12000, 'initial create form');
    assert.ok(await cdp.ev(`!!document.querySelector('#setup-hints-toggle') && !document.querySelector('#setup-master-hint')`), 'creation exposes optional collapsible hint panel without enlarging default form');
    await cdp.click('#setup-hints-toggle'); await cdp.wait('!!document.querySelector("#setup-master-hint") && !!document.querySelector("#setup-access-hint")', 5000, 'expand optional setup hint fields');
    for (const [id, value] of [['#setup-password', MASTER], ['#setup-master-confirm', MASTER], ['#setup-access', ACCESS], ['#setup-access-confirm', ACCESS], ['#setup-master-hint', `  ${MASTER_HINT}  `], ['#setup-access-hint', `  ${ACCESS_HINT}  `]]) await cdp.fill(id, value);
    await cdp.shot('v06-create-unlock-hints', 200);
    await cdp.click('#auth-form button[type=submit]');
    await cdp.wait('!!document.querySelector(".shell .list-pane") && !document.querySelector("#auth-form")', 18000, 'create vault with hints');
    let boot = await invoke('bootstrap');
    assert.equal(boot.version, '0.6.0'); assert.equal(boot.vault.hints.masterHint, MASTER_HINT); assert.equal(boot.vault.hints.accessHint, ACCESS_HINT); assert.equal(boot.vault.hints.hasAccess, true);
    const raw0 = rawVault(); assert.ok(raw0.includes(MASTER_HINT) && raw0.includes(ACCESS_HINT)); assert.ok(!raw0.includes(MASTER) && !raw0.includes(ACCESS)); assert.ok(raw0.includes('"schema":6'));
    stage('创建保险库可选填写主密码提示与访问密码提示；提示去除首尾空白后保存为解锁前可读的公开元数据，密文/文件中不含实际密码；版本0.6.0、schema6');

    await cdp.click('.list-top [data-action="new-entry"]'); await cdp.wait('!!document.querySelector("#entry-form #edit-hint")', 8000, 'new account form with hint');
    await cdp.fill('#edit-account', ACCOUNT); await cdp.fill('#edit-password', ACCOUNT_PASSWORD); await cdp.fill('#edit-url', 'https://hint.example.test/login'); await cdp.fill('#edit-hint', `  ${ACCOUNT_HINT}  `); await cdp.fill('#edit-notes', '虚构账户备注');
    await cdp.shot('v06-account-edit-hint', 200);
    await cdp.click('#entry-form [data-action="save-entry"]');
    await cdp.wait(`!!document.querySelector('.detail-pane .account-hint-panel') && document.querySelector('.detail-pane')?.innerText.includes(${N(ACCOUNT_HINT)}) && !document.querySelector('#entry-form')`, 15000, 'account hint displayed in verified detail');
    assert.equal((await cdp.text('.card')).includes(ACCOUNT_HINT), false, 'account list card must not expose hint');
    let entries = await invoke('sync_entries'); assert.equal(entries.length, 1); assert.equal(entries[0].hint, ACCOUNT_HINT);
    let raw = rawVault(); assert.ok(!raw.includes(ACCOUNT_HINT) && !raw.includes(ACCOUNT_PASSWORD) && !raw.includes('虚构账户备注'), 'account hint is encrypted at rest');
    await cdp.shot('v06-account-hint', 250);
    stage('新建账户可填写独立密码提示并去除首尾空白；提示仅在加密详情显示，不在列表摘要，保险库文件不含提示或密码明文');

    await cdp.click('.record-menu [data-action="edit-entry"]'); await cdp.wait('!!document.querySelector("#entry-form #edit-hint")', 8000, 'edit account with hint');
    assert.equal(await cdp.ev(`document.querySelector('#edit-hint').value`), ACCOUNT_HINT);
    await cdp.fill('#edit-hint', UPDATED_HINT); await cdp.click('#entry-form [data-action="save-entry"]');
    await cdp.wait(`document.querySelector('.detail-pane')?.innerText.includes(${N(UPDATED_HINT)}) && !document.querySelector('#entry-form')`, 12000, 'update account hint');
    entries = await invoke('sync_entries'); assert.equal(entries[0].hint, UPDATED_HINT); assert.ok(!rawVault().includes(UPDATED_HINT));
    await cdp.click('.record-menu [data-action="edit-entry"]'); await cdp.wait('!!document.querySelector("#entry-form #edit-hint")', 8000);
    await cdp.fill('#edit-hint', `密码就是 ${ACCOUNT_PASSWORD}`); await cdp.click('#entry-form [data-action="save-entry"]');
    await cdp.wait(`document.querySelector('.detail-pane .error-banner')?.innerText.includes('密码提示不能包含密码')`, 10000, 'account hint containing password rejected');
    assert.ok(await cdp.ev(`!!document.querySelector('#entry-form') && document.querySelector('#edit-hint').value.includes(${N(ACCOUNT_PASSWORD)})`), 'invalid hint stays in editor for correction');
    assert.equal((await invoke('sync_entries'))[0].hint, UPDATED_HINT, 'rejected edit does not alter stored hint');
    await cdp.fill('#edit-hint', FINAL_HINT); await cdp.click('#entry-form [data-action="save-entry"]');
    await cdp.wait(`document.querySelector('.detail-pane')?.innerText.includes(${N(FINAL_HINT)}) && !document.querySelector('#entry-form')`, 12000, 'corrected account hint saved');
    assert.equal((await invoke('sync_entries'))[0].hint, FINAL_HINT);
    stage('账户密码提示可编辑并加密保存；包含完整账户密码的提示被后端拒绝且不改变旧数据，修正后可正常保存');

    await lock();
    assert.equal(await cdp.ev(`document.querySelector('label[for="unlock-password"]')?.innerText.trim()`), '访问密码');
    assert.equal(await cdp.ev(`!!document.querySelector('#unlock-hint-toggle') && document.querySelector('#unlock-hint-toggle').innerText.includes('查看访问密码提示')`), true);
    assert.equal(await cdp.ev(`document.querySelector('#unlock-hint-slot').innerText.trim()`), '', 'hint hidden by default');
    await cdp.fill('#unlock-password', 'typed-but-not-submitted'); await cdp.click('#unlock-hint-toggle');
    await cdp.wait(`document.querySelector('#unlock-hint-slot .unlock-hint-panel')?.innerText.includes(${N(ACCESS_HINT)})`, 5000, 'reveal access hint on unlock');
    assert.equal(await cdp.ev(`document.querySelector('#unlock-password').value`), 'typed-but-not-submitted', 'revealing hint preserves typed password input');
    assert.ok((await cdp.text('#unlock-hint-slot')).includes('明文元数据') && (await cdp.text('#unlock-hint-slot')).includes('不能用于解锁'));
    await cdp.shot('v06-unlock-access-hint', 250);
    await unlockByPassword(ACCESS);
    stage('解锁页默认不暴露提示；点“查看访问密码提示”可主动查看当前访问密码提醒并保留已输入内容，提示明确标注为明文元数据且不能用于解锁');

    await openAccess();
    assert.equal(await cdp.ev(`document.querySelector('#hint-master').value`), MASTER_HINT); assert.equal(await cdp.ev(`document.querySelector('#hint-access').value`), ACCESS_HINT);
    await cdp.fill('#access-master', MASTER); await cdp.fill('#hint-master', NEW_MASTER_HINT); await cdp.fill('#hint-access', ACCESS); await cdp.click('[data-action="save-password-hints"]');
    await cdp.wait(`document.querySelector('.dialog .error-banner')?.innerText.includes('不能等于访问密码')`, 12000, 'hint equal to access password rejected');
    assert.equal(await cdp.ev(`document.querySelector('#hint-master').value`), NEW_MASTER_HINT); assert.equal(await cdp.ev(`document.querySelector('#hint-access').value`), ACCESS, 'dialog preserves hint edits after validation error');
    await cdp.fill('#hint-access', NEW_ACCESS_HINT); await cdp.click('[data-action="save-password-hints"]');
    await cdp.wait(`!document.querySelector('.dialog .error-banner') && document.querySelector('#hint-master')?.value === ${N(NEW_MASTER_HINT)} && document.querySelector('#hint-access')?.value === ${N(NEW_ACCESS_HINT)}`, 18000, 'save new public hints');
    boot = await invoke('bootstrap'); assert.equal(boot.vault.hints.masterHint, NEW_MASTER_HINT); assert.equal(boot.vault.hints.accessHint, NEW_ACCESS_HINT);
    raw = rawVault(); assert.ok(raw.includes(NEW_MASTER_HINT) && raw.includes(NEW_ACCESS_HINT)); assert.ok(!raw.includes(MASTER) && !raw.includes(ACCESS));
    await cdp.ev(`(()=>{const s=document.querySelector('.dialog-scroll'); s.scrollTop=s.scrollHeight; return true})()`); await cdp.shot('v06-access-hints', 300);
    await cdp.click('.dialog [data-action="close-dialog"]'); await cdp.wait('!document.querySelector(".dialog")', 5000);
    await lock();
    await cdp.click('#unlock-hint-toggle'); await cdp.wait(`document.querySelector('#unlock-hint-slot')?.innerText.includes(${N(NEW_ACCESS_HINT)})`, 5000, 'unlock shows updated access hint');
    await unlockByPassword(ACCESS);
    stage('访问设置可编辑两条密码提示并用主密码授权保存；等于访问密码的提示被拒绝并保留输入，更新后解锁页显示新访问提示，两条提示为预期明文公开元数据');

    await openAccess(); await cdp.fill('#access-master', MASTER); await cdp.fill('#access-next', NEW_ACCESS); await cdp.click('#dialog-form button[type=submit]');
    await cdp.wait('!!document.querySelector("#unlock-password") && !document.querySelector(".dialog") && !document.querySelector(".shell")', 18000, 'rotate access password and lock');
    boot = await invoke('bootstrap'); assert.equal(boot.vault.hints.masterHint, NEW_MASTER_HINT); assert.equal(boot.vault.hints.accessHint, null); assert.equal(boot.vault.separateAccess, true);
    assert.equal(await cdp.ev(`!!document.querySelector('#unlock-hint-toggle')`), false, 'old access hint cleared with rotated password');
    await cdp.fill('#unlock-password', NEW_ACCESS); await cdp.click('#auth-form button[type=submit]'); await cdp.wait('!!document.querySelector(".shell .list-pane")', 18000, 'new access unlocks');
    await openAccess(); assert.equal(await cdp.ev(`document.querySelector('#hint-master').value`), NEW_MASTER_HINT); assert.equal(await cdp.ev(`document.querySelector('#hint-access').value`), '');
    await cdp.fill('#access-master', MASTER); await cdp.fill('#hint-access', ROTATED_ACCESS_HINT); await cdp.click('[data-action="save-password-hints"]');
    await cdp.wait(`!document.querySelector('.dialog .error-banner') && document.querySelector('#hint-access')?.value === ${N(ROTATED_ACCESS_HINT)}`, 18000, 'set new access hint');
    stage('轮换访问密码会自动清空过期的访问密码提示但保留主密码提示；新访问密码可解锁，旧访问提示不再展示，可在设置中重新设置新提示')

    await cdp.fill('#access-master', MASTER); await cdp.click('input[name="verify-mode"][value="view"]'); await cdp.click('[data-action="save-verification-mode"]');
    await cdp.wait('!document.querySelector(".dialog") && !!document.querySelector(".pv-home") && !document.querySelector("#unlock-password")', 18000, 'switch to per-view mode');
    boot = await invoke('bootstrap'); assert.equal(boot.verificationMode, 'view'); assert.equal(boot.vault.unlocked, false); assert.equal(boot.vault.hints.accessHint, ROTATED_ACCESS_HINT); assert.equal(boot.vault.hints.masterHint, NEW_MASTER_HINT);
    await cdp.click('.pv-card[data-section="accounts"]'); await cdp.wait('!!document.querySelector("#verify-form")', 8000, 'per-view first verify');
    assert.equal(await cdp.ev(`document.querySelector('#verify-hint-toggle')?.innerText.includes('查看访问密码提示')`), true);
    await cdp.fill('#verify-password', 'typed-view-password'); await cdp.click('#verify-hint-toggle');
    await cdp.wait(`document.querySelector('#verify-hint-slot .unlock-hint-panel')?.innerText.includes(${N(ROTATED_ACCESS_HINT)})`, 5000, 'verify prompt reveals access hint');
    assert.equal(await cdp.ev(`document.querySelector('#verify-password').value`), 'typed-view-password');
    await cdp.shot('v06-per-view-hint-prompt', 250);
    await cdp.fill('#verify-password', ACCESS); await cdp.click('#verify-form button[type=submit]');
    await cdp.wait('document.querySelector("#verify-error")?.innerText.includes("访问密码不正确")', 10000, 'old access password fails');
    await cdp.fill('#verify-password', NEW_ACCESS); await cdp.click('#verify-form button[type=submit]');
    await cdp.wait('!!document.querySelector(".shell .list-pane") && !!document.querySelector(".card") && !document.querySelector("#verify-form")', 18000, 'new access verifies module');
    entries = await invoke('sync_entries'); assert.equal(entries[0].hint, ''); assert.equal(entries[0].password, ''); assert.equal(entries[0].notes, '');
    assert.equal((await cdp.text('.card')).includes(FINAL_HINT), false, 'per-view redacted summary hides account hint');
    await cdp.click('.card'); await cdp.wait('!!document.querySelector("#verify-form") && !!document.querySelector("#verify-hint-toggle")', 8000, 'per-view detail verify prompt');
    await cdp.fill('#verify-password', NEW_ACCESS); await cdp.click('#verify-form button[type=submit]');
    await cdp.wait(`!!document.querySelector('.detail-pane .account-hint-panel') && document.querySelector('.detail-pane')?.innerText.includes(${N(FINAL_HINT)})`, 18000, 'verified account shows encrypted hint');
    assert.equal((await cdp.text('.account-hint-panel')).includes(FINAL_HINT), true);
    await cdp.shot('v06-per-view-account-hint', 300);
    stage('每次查看模式下验证弹窗也可主动查看访问密码提示；模块解锁仍只返回脱敏摘要（账户 hint/password/notes均为空），只有逐项验证详情后才显示账户密码提示')

    await cdp.click('.sidebar [data-action="open-access"]'); await cdp.wait('!!document.querySelector(".password-hint-setting")', 8000, 'access settings from verified view');
    await cdp.fill('#access-master', MASTER); await cdp.click('input[name="verify-mode"][value="entry"]'); await cdp.click('[data-action="save-verification-mode"]');
    await cdp.wait('!!document.querySelector("#unlock-password") && !document.querySelector(".dialog") && !document.querySelector(".pv-home")', 18000, 'back to entry unlock');
    await unlockByPassword(NEW_ACCESS);
    await openAccess(); assert.equal(await cdp.ev(`document.querySelector('#access-remove').disabled`), false);
    await cdp.click('#access-remove'); assert.equal(await cdp.ev(`document.querySelector('#hint-access').disabled && document.querySelector('[data-action="save-password-hints"]').disabled`), true);
    await cdp.fill('#access-master', MASTER); await cdp.click('#dialog-form button[type=submit]');
    await cdp.wait('!!document.querySelector("#unlock-password") && !document.querySelector(".dialog") && !document.querySelector(".shell")', 18000, 'remove separate access');
    boot = await invoke('bootstrap'); assert.equal(boot.vault.separateAccess, false); assert.equal(boot.vault.hints.hasAccess, false); assert.equal(boot.vault.hints.accessHint, null); assert.equal(boot.vault.hints.masterHint, NEW_MASTER_HINT);
    assert.equal(await cdp.ev(`document.querySelector('label[for="unlock-password"]')?.innerText.trim()`), '主密码');
    assert.equal(await cdp.ev(`document.querySelector('#unlock-hint-toggle')?.innerText.includes('查看主密码提示')`), true);
    await cdp.click('#unlock-hint-toggle'); await cdp.wait(`document.querySelector('#unlock-hint-slot')?.innerText.includes(${N(NEW_MASTER_HINT)})`, 5000, 'master hint shown when single password uses master');
    assert.equal((await cdp.text('#unlock-hint-slot')).includes(ROTATED_ACCESS_HINT), false, 'removed access hint never shown');
    await cdp.shot('v06-unlock-master-hint', 250);
    await unlockByPassword(MASTER);
    entries = await invoke('sync_entries'); assert.equal(entries[0].hint, FINAL_HINT); assert.equal(entries[0].password, ACCOUNT_PASSWORD);
    assert.ok(!rawVault().includes(FINAL_HINT)); const finalPrefs = JSON.parse(readFileSync(prefs, 'utf8')); assert.equal(finalPrefs.verificationMode, 'entry'); assert.equal(finalPrefs.passwordlessToken ?? null, null);
    stage('切回进入时验证并移除独立访问密码：访问提示被清除，解锁页自动改为主密码并主动显示主密码提示；使用主密码解锁后加密的账户提示仍保留且可读');
    assert.deepEqual(cdp.errors, [], 'browser errors: ' + cdp.errors.join(' | '));
    process.stdout.write(`RESULT ${passed} v0.6 password hint acceptance phases passed against ${exe}\n`);
  } finally {
    try { cdp?.ws?.close(); } catch {}
    if (child && child.exitCode === null) { try { child.kill(); } catch {} }
    await sleep(350);
  }
}
main().catch(e => { process.stderr.write('FAIL ' + e.stack + '\n'); process.exitCode = 1; });
