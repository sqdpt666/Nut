// Real WebView2 acceptance for explicit device-local 免密模式 (introduced in 0.5, retained in 0.6+).
// Fictional accounts, tasks and notes only. The vault key remains encrypted in
// its own local-unlock slot; the random local bearer token lives in prefs.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const exe = process.env.KEYNEST_E2E_EXE || resolve(root, 'target/debug/keynest.exe');
const out = resolve(root, '.test-results', 'v05');
const shots = resolve(root, '.screenshots');
mkdirSync(out, { recursive: true }); mkdirSync(shots, { recursive: true });
const vault = resolve(out, 'v05-e2e.kv');
const prefs = resolve(out, 'preferences.json');
const port = 9346;
const MASTER = 'Synthetic v05 master 8 * calm';
const ACCESS = 'Synthetic v05 access 9!';
const NEW_ACCESS = 'Synthetic v05 access NEW 17#';
const SECRET_A = 'V05-Account-Secret!42';
const SECRET_B = 'V05-Second-Secret#73';
const TASK_SECRET = '免密模式直接可见的任务详情 TASK-V05-927';
const NOTE_SECRET = '免密模式直接可见的笔记正文 NOTE-V05-481';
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
  async wait(expr, timeout = 15000, label = expr) { const until = Date.now() + timeout; while (Date.now() < until) { try { if (await this.ev(`Boolean(${expr})`)) return; } catch {} await sleep(100); } let detail = ''; try { detail = (await this.ev('document.body?.innerText?.slice(0,1000) || ""')).replace(/\s+/g, ' '); } catch {} throw new Error(`等待超时：${label}；页面：${detail}`); }
  async click(sel) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing ${sel}');if(e.disabled)throw new Error('disabled ${sel}');e.click();return true;})()`); }
  async clickWork(action, extra = '') { return await this.ev(`(()=>{const e=document.querySelector('[data-work-action=${N(action)}]${extra}');if(!e)throw new Error('missing work action ${action}');if(e.disabled)throw new Error('disabled ${action}');e.click();return true;})()`); }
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
async function reloadApp() { await cdp.send('Page.reload', { ignoreCache: true }); await cdp.wait('document.readyState === "complete" && !!document.querySelector("#app")', 12000, 'reload app'); }
async function unlockByPassword(password) { await cdp.fill('#unlock-password', password); await cdp.click('#auth-form button[type=submit]'); await cdp.wait('!!document.querySelector(".shell .list-pane")', 18000, 'password unlock'); }
async function invoke(name, args = {}) { return await cdp.ev(`window.__TAURI__.core.invoke(${N(name)}, ${N(args)})`); }
function prefInfo() { const j = JSON.parse(readFileSync(prefs, 'utf8')); return { ...j, tokenBytes: j.passwordlessToken ? Buffer.from(j.passwordlessToken, 'base64').length : 0 }; }
function vaultEnvelope() { return JSON.parse(readFileSync(vault, 'utf8')); }
async function openAccess() { await cdp.click('.sidebar [data-action="open-access"]'); await cdp.wait('!!document.querySelector(".verify-mode-setting") && !!document.querySelector("#access-master")', 8000, 'open access settings'); }

async function main() {
  try {
    if (!existsSync(exe)) throw new Error('missing executable ' + exe);
    for (const p of [vault, vault + '.bak', vault + '.new', prefs]) rmSync(p, { force: true });
    rmSync(resolve(out, 'webview'), { recursive: true, force: true });
    rmSync(vault + '.materials', { recursive: true, force: true });
    await launch();
    await invoke('initialize_vault', { master: MASTER, access: ACCESS });
    await reloadApp(); await cdp.wait('!!document.querySelector("#unlock-password")', 10000, 'initial unlock form');
    await unlockByPassword(ACCESS);
    const createdA = await invoke('create_entry', { entry: { account: 'alpha-v05@example.test', password: SECRET_A, url: 'https://alpha.example.test/login', notes: 'Alpha 私密备注 ALPHA-V05-NOTE' } });
    const createdB = await invoke('create_entry', { entry: { account: 'beta-v05@example.test', password: SECRET_B, url: 'https://beta.example.test/app', notes: 'Beta 私密备注 BETA-V05-NOTE' } });
    const taskRes = await invoke('work_task_create', { input: { title: '免密可见任务', details: TASK_SECRET, quadrant: 1, source: '安全环境', dueDate: '2026-12-31', completed: false, noteIds: [] } });
    const noteRes = await invoke('work_note_create', { input: { title: '免密可见笔记', body: NOTE_SECRET + '\n第二行正文', sourceUrl: 'https://notes.example.test/v05-private', category: '数据' } });
    assert.ok(createdA.id && createdB.id && taskRes.tasks.some(t => t.details === TASK_SECRET) && noteRes.notes.some(n => n.body.startsWith(NOTE_SECRET)));
    assert.equal(existsSync(prefs), false, 'fresh isolated preferences start without a mode override (default entry)');
    await reloadApp(); await cdp.wait('!!document.querySelector("#unlock-password")', 10000, 'default entry shows unlock after restart'); await unlockByPassword(ACCESS);
    assert.ok(await cdp.ev('document.querySelectorAll(".card").length === 2 && !!document.querySelector("#saved-password")'));
    stage('默认进入应用时验证保持原行为；准备两个账户、含正文任务与含网址笔记的虚构数据');

    await openAccess();
    const options = await cdp.ev(`Array.from(document.querySelectorAll('input[name="verify-mode"]')).map(x=>({value:x.value,checked:x.checked,label:x.closest('label').innerText.replace(/\\s+/g,' ').trim()}))`);
    assert.deepEqual(options.map(x => x.value), ['entry', 'view', 'none']); assert.equal(options[0].checked, true);
    assert.ok(options[2].label.includes('免密模式') && options[2].label.includes('可信、安全环境') && options[2].label.includes('明文保存') && options[2].label.includes('关闭免密模式'));
    assert.equal(await cdp.ev('document.querySelector(".verify-mode-current").innerText'), '进入应用时验证');
    await cdp.ev(`(()=>{const s=document.querySelector('.dialog-scroll'); s.scrollTop=135; return true})()`); await cdp.shot('v05-access-passwordless-option', 250);
    await cdp.fill('#access-master', 'wrong-master-v05'); await cdp.click('input[name="verify-mode"][value="none"]'); await cdp.click('[data-action="save-verification-mode"]');
    await cdp.wait(`document.querySelector('.dialog .error-banner')?.innerText.includes('主密码')`, 10000, 'wrong master rejected when enabling免密');
    assert.equal((await invoke('bootstrap')).verificationMode, 'entry');
    await cdp.fill('#access-master', MASTER); await cdp.click('input[name="verify-mode"][value="none"]');
    await cdp.shot('v05-access-passwordless-selected', 200);
    await cdp.click('[data-action="save-verification-mode"]');
    await cdp.wait('!document.querySelector(".modal-backdrop") && !!document.querySelector(".shell .list-pane") && document.querySelectorAll(".card").length === 2 && !document.querySelector("#unlock-password") && !document.querySelector("#verify-form")', 18000, 'enable免密 auto-opens vault');
    let boot = await invoke('bootstrap'); assert.equal(boot.verificationMode, 'none'); assert.equal(boot.vault.unlocked, true);
    let info = prefInfo(); assert.equal(info.verificationMode, 'none'); assert.equal(info.tokenBytes, 32); assert.ok(info.passwordlessToken.length >= 43);
    let env = vaultEnvelope(); assert.equal(env.schema, 6); assert.ok(env.localUnlock && env.localUnlock.nonce && env.localUnlock.wrappedKey);
    assert.equal(Buffer.from(env.localUnlock.wrappedKey, 'base64').length, 48); assert.equal(Buffer.from(env.localUnlock.nonce, 'base64').length, 12);
    const rawVault = readFileSync(vault, 'utf8'); assert.equal(rawVault.includes(info.passwordlessToken), false, 'random bearer token is not stored in vault'); assert.equal(rawVault.includes(SECRET_A), false);
    assert.ok(await cdp.ev('true && window.__keynestIsPasswordless() === true'));
    await stage('访问设置展示第三种“免密模式”及明文凭证警告；错误主密码被拒绝，正确授权后自动解锁进入且无密码表单；本机令牌随机32字节并封装在保险库独立加密槽');

    assert.ok((await cdp.text('.detail-pane')).includes('ALPHA-V05-NOTE')); assert.equal((await cdp.text('#saved-password')).includes('•'), true); assert.equal((await cdp.ev('document.body.innerText')).includes(SECRET_A), false);
    await cdp.click('[data-action="reveal-password"]'); await cdp.wait(`document.querySelector('#saved-password')?.textContent === ${N(SECRET_A)}`, 6000, 'reveal without verification'); assert.equal(await cdp.ev('!!document.querySelector("#verify-form")'), false);
    await cdp.ev(`(()=>{Array.from(document.querySelectorAll('.card')).find(x=>x.innerText.includes('beta-v05@example.test')).click();return true})()`);
    await cdp.wait('document.querySelector(".detail-pane")?.innerText.includes("BETA-V05-NOTE")', 6000, 'second account visible without verification'); assert.equal(await cdp.ev('!!document.querySelector("#verify-form") || !!document.querySelector("#unlock-password")'), false);
    await cdp.shot('v05-passwordless-unlocked', 250);
    await cdp.click('.sidebar [data-action="open-work-tasks"]'); await cdp.wait('!!document.querySelector(".wk-tasks") && !!document.querySelector(".wk-task-card")', 10000, 'work opens without verification');
    await cdp.click('.wk-quad .wk-task-card [data-work-action="open-task"]');
    await cdp.wait('!!document.querySelector(".wk-task-view") && document.querySelector(".wk-detail-pane")?.innerText.includes("TASK-V05-927")', 10000, 'task details directly visible'); assert.equal(await cdp.ev('!!document.querySelector("#verify-form") || !!document.querySelector("#unlock-password")'), false);
    await cdp.shot('v05-passwordless-task-detail', 250);
    await cdp.click('.sidebar [data-action="open-work-notes"]'); await cdp.wait('!!document.querySelector(".wk-notes")', 8000);
    let noteText = await cdp.text('.wk-notes'); assert.ok(noteText.includes('免密可见笔记') && noteText.includes('NOTE-V05-481'), 'notes list preview shows body without per-view redaction');
    await cdp.click('.wk-note-card'); await cdp.wait('!!document.querySelector(".wk-note-view") && document.querySelector(".wk-note-body")?.innerText.includes("NOTE-V05-481")', 8000, 'note detail directly visible'); assert.equal(await cdp.ev('!!document.querySelector("#verify-form")'), false);
    const summary = await invoke('work_get'); assert.equal(summary.tasks[0].details, TASK_SECRET); assert.ok(summary.notes[0].body.includes(NOTE_SECRET)); assert.equal(summary.notes[0].sourceUrl, 'https://notes.example.test/v05-private');
    const entries = await invoke('sync_entries'); assert.equal(entries.length, 2); assert.ok(entries.some(e => e.password === SECRET_A && e.notes.includes('ALPHA-V05-NOTE')));
    await cdp.click('.sidebar [data-action="focus-list"]'); await cdp.wait('!!document.querySelector(".list-pane") && document.querySelector("#work-root")?.getAttribute("aria-hidden") === "true"', 8000, 'return to accounts without verification');
    stage('免密模式下查看账户、主动显示密码、切换第二个账户、打开任务详情与笔记正文/网址均无需验证；后端读取返回完整数据');

    await cdp.ev('window.__keynestAndroidLock()');
    await cdp.wait('!!document.querySelector(".loading") && !document.querySelector(".list-pane") && !document.querySelector(".shell")', 5000, 'automatic pause lock clears DOM immediately');
    let pageText = await cdp.ev('document.body.innerText'); assert.ok(!pageText.includes(SECRET_A) && !pageText.includes('ALPHA-V05-NOTE') && !pageText.includes(TASK_SECRET));
    await cdp.wait('!document.querySelector(".shell")', 5000); await sleep(450); assert.equal((await invoke('bootstrap')).vault.unlocked, false);
    await cdp.ev(`document.dispatchEvent(new Event('visibilitychange'))`);
    await cdp.wait('!!document.querySelector(".shell .list-pane") && document.querySelectorAll(".card").length === 2 && !document.querySelector("#unlock-password") && !document.querySelector("#verify-form")', 15000, 'foreground resumes automatically without password');
    boot = await invoke('bootstrap'); assert.equal(boot.verificationMode, 'none'); assert.equal(boot.vault.unlocked, true);
    stage('免密模式仍自动清除后台明文；回到前台后凭本机凭证静默恢复，不显示解锁或逐项验证提示');

    await stopChild(); await launch();
    await cdp.wait('!!document.querySelector(".shell .list-pane") && document.querySelectorAll(".card").length === 2 && !document.querySelector("#unlock-password")', 18000, 'cold start enters vault automatically');
    boot = await invoke('bootstrap'); assert.equal(boot.verificationMode, 'none'); assert.equal(boot.vault.unlocked, true);
    const afterRestart = await invoke('work_get'); assert.equal(afterRestart.tasks[0].details, TASK_SECRET); assert.equal(await cdp.ev('!!document.querySelector("#verify-form")'), false);
    stage('真实结束进程并重启后直接进入账户管理：不出现解锁表单、不要求查看验证，任务详情后端仍返回完整数据');

    await cdp.ev('window.__TAURI__.window.getCurrentWindow().minimize()');
    await cdp.wait('!!document.querySelector(".loading") && !document.querySelector(".shell") && !document.querySelector("#unlock-password")', 8000, 'real desktop minimize auto-locks and clears DOM');
    pageText = await cdp.ev('document.body.innerText'); assert.ok(!pageText.includes(SECRET_A) && !pageText.includes('ALPHA-V05-NOTE') && !pageText.includes(TASK_SECRET));
    await sleep(400); assert.equal((await invoke('bootstrap')).vault.unlocked, false);
    await cdp.ev('window.__TAURI__.window.getCurrentWindow().unminimize()');
    await cdp.wait('!!document.querySelector(".shell .list-pane") && document.querySelectorAll(".card").length === 2 && !document.querySelector("#unlock-password") && !document.querySelector("#verify-form")', 16000, 'real desktop focus regain auto-resumes');
    await sleep(600);
    boot = await invoke('bootstrap'); assert.equal(boot.verificationMode, 'none'); assert.equal(boot.vault.unlocked, true);
    stage('真实桌面最小化失焦自动锁定并清除明文；恢复窗口重新获得前台焦点后自动静默恢复账户页，全程无需密码');

    await openAccess(); assert.equal(await cdp.ev('document.querySelector(".verify-mode-current").innerText'), '免密模式'); assert.equal(await cdp.ev('document.querySelector(\'input[name="verify-mode"]:checked\').value'), 'none');
    await cdp.fill('#access-master', MASTER); await cdp.fill('#access-next', NEW_ACCESS); await cdp.click('#dialog-form button[type=submit]');
    await cdp.wait('!document.querySelector(".modal-backdrop") && !!document.querySelector(".shell .list-pane") && document.querySelectorAll(".card").length === 2 && !document.querySelector("#unlock-password")', 18000, 'password change auto-recovers in免密 mode');
    boot = await invoke('bootstrap'); assert.equal(boot.vault.unlocked, true); assert.equal(boot.verificationMode, 'none'); assert.equal(prefInfo().tokenBytes, 32);
    await cdp.click('.sidebar [data-action="lock-vault"]'); await cdp.wait('!!document.querySelector("#unlock-password") && !document.querySelector(".shell")', 12000, 'manual lock intentionally asks password');
    await cdp.fill('#unlock-password', ACCESS); await cdp.click('#auth-form button[type=submit]'); await cdp.wait(`document.querySelector('#auth-error')?.innerText.includes('访问密码不正确')`, 9000, 'old access password rejected');
    await cdp.fill('#unlock-password', NEW_ACCESS); await cdp.click('#auth-form button[type=submit]'); await cdp.wait('!!document.querySelector(".shell .list-pane") && document.querySelectorAll(".card").length === 2', 18000, 'new access password unlocks'); assert.equal((await invoke('bootstrap')).vault.unlocked, true);
    stage('免密模式中轮换访问密码后自动静默恢复；主动点击“立即锁定”则临时要求密码，旧访问密码失效、新访问密码可正常解锁');

    await openAccess(); await cdp.fill('#access-master', MASTER); await cdp.click('input[name="verify-mode"][value="entry"]'); await cdp.click('[data-action="save-verification-mode"]');
    await cdp.wait('!!document.querySelector("#unlock-password") && !document.querySelector(".pv-home") && !document.querySelector(".shell")', 18000, 'switch none back to entry');
    boot = await invoke('bootstrap'); assert.equal(boot.verificationMode, 'entry'); assert.equal(boot.vault.unlocked, false);
    info = prefInfo(); assert.equal(info.verificationMode, 'entry'); assert.equal(info.passwordlessToken, null);
    env = vaultEnvelope(); assert.equal(env.schema, 6); assert.equal(env.localUnlock, undefined, 'removing免密 also removes wrapped local slot');
    const denied = await cdp.ev(`(async()=>{try{await window.__TAURI__.core.invoke('unlock_passwordless');return 'allowed'}catch(e){return String(e)}})()`); assert.ok(denied !== 'allowed' && denied.includes('未启用免密模式'));
    await unlockByPassword(NEW_ACCESS); assert.ok(await cdp.ev('document.querySelectorAll(".card").length === 2'));
    stage('输入主密码可关闭免密模式并切回默认进入验证：本机令牌清空、保险库独立槽移除、自动解锁命令被拒绝，原访问密码仍可解锁数据');

    await openAccess(); await cdp.fill('#access-master', MASTER); await cdp.click('input[name="verify-mode"][value="none"]'); await cdp.click('[data-action="save-verification-mode"]');
    await cdp.wait('!document.querySelector(".modal-backdrop") && !!document.querySelector(".shell .list-pane") && document.querySelectorAll(".card").length === 2 && !document.querySelector("#unlock-password")', 18000, 're-enable免密 before fallback test');
    const goodToken = prefInfo().passwordlessToken; assert.equal(Buffer.from(goodToken, 'base64').length, 32);
    await stopChild();
    const wrongPrefs = prefInfo(); wrongPrefs.passwordlessToken = Buffer.alloc(32, 0x41).toString('base64'); delete wrongPrefs.tokenBytes; writeFileSync(prefs, JSON.stringify(wrongPrefs, null, 2));
    await launch();
    await cdp.wait('!!document.querySelector("#unlock-password") && !!document.querySelector("#auth-error") && document.querySelector("#auth-error")?.innerText.includes("免密自动解锁失败")', 18000, 'invalid local token falls back to password');
    const err = await cdp.text('#auth-error'); assert.ok(err.includes('失效') && err.includes('访问密码')); assert.equal((await cdp.ev('document.body.innerText')).includes(SECRET_A), false);
    boot = await invoke('bootstrap'); assert.equal(boot.vault.unlocked, false); assert.equal(boot.verificationMode, 'none'); assert.equal(prefInfo().passwordlessToken, Buffer.alloc(32, 0x41).toString('base64'));
    await cdp.shot('v05-passwordless-fallback', 250);
    await unlockByPassword(NEW_ACCESS); const fallbackData = await invoke('work_get'); assert.equal(fallbackData.tasks[0].details, TASK_SECRET); assert.equal(await cdp.ev('!!document.querySelector("#verify-form")'), false);
    await openAccess(); assert.equal(await cdp.ev('document.querySelector(".verify-mode-current").innerText'), '免密模式'); assert.equal(await cdp.ev('document.querySelector(\'input[name="verify-mode"]:checked\').value'), 'none');
    await cdp.fill('#access-master', MASTER); await cdp.click('[data-action="save-verification-mode"]');
    await cdp.wait('!document.querySelector(".modal-backdrop") && !!document.querySelector(".shell .list-pane") && document.querySelectorAll(".card").length === 2 && !document.querySelector("#unlock-password")', 18000, 'reapply none repairs token and auto unlocks');
    const repaired = prefInfo(); assert.equal(repaired.verificationMode, 'none'); assert.equal(repaired.tokenBytes, 32); assert.notEqual(repaired.passwordlessToken, Buffer.alloc(32, 0x41).toString('base64')); assert.notEqual(repaired.passwordlessToken, goodToken, 'repair generates a fresh random token');
    env = vaultEnvelope(); assert.ok(env.localUnlock && env.localUnlock.wrappedKey); assert.equal(readFileSync(vault, 'utf8').includes(repaired.passwordlessToken), false);
    stage('本机令牌损坏/丢失时不会误开放数据：自动解锁安全失败并显示访问密码回退；密码进入后可在访问设置对当前“免密模式”重新应用，生成全新随机令牌并恢复自动解锁');

    await cdp.shot('v05-passwordless-repaired', 250);
    await stopChild(); await launch();
    await cdp.wait('!!document.querySelector(".shell .list-pane") && document.querySelectorAll(".card").length === 2 && !document.querySelector("#unlock-password")', 18000, 'cold start after token repair auto enters');
    boot = await invoke('bootstrap'); assert.equal(boot.verificationMode, 'none'); assert.equal(boot.vault.unlocked, true);
    assert.equal((await invoke('work_get')).tasks[0].details, TASK_SECRET);
    stage('重新签发后再次真实重启仍可全程免密进入并直接查看数据');
    assert.deepEqual(cdp.errors, [], 'browser errors: ' + cdp.errors.join(' | '));
    process.stdout.write(`RESULT ${passed} v0.5 passwordless acceptance phases passed against ${exe}\n`);
  } finally {
    try { cdp?.ws?.close(); } catch {}
    if (child && child.exitCode === null) { try { child.kill(); } catch {} }
    await sleep(350);
  }
}
main().catch(e => { process.stderr.write('FAIL ' + e.stack + '\n'); process.exitCode = 1; });
