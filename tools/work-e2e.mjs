// Real WebView2 acceptance for 牢坚果's task quadrant, note library and local
// material mounts. Fictional data only. Native rfd dialogs are bypassed only in
// this debug build via KEYNEST_E2E_ATTACH_DIR; backend file operations are real.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const exe = process.env.KEYNEST_E2E_EXE || resolve(root, 'target/debug/keynest.exe');
const out = resolve(root, '.test-results', 'work');
const fixtures = resolve(out, 'fixtures');
const shots = resolve(root, '.screenshots');
for (const d of [out, fixtures, shots]) mkdirSync(d, { recursive: true });
const vault = resolve(out, 'work-e2e.kv');
const port = 9344;
const MASTER = 'Synthetic work master 6 * quiet';
const ACCESS = 'Synthetic work access 7!';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const N = JSON.stringify;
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
  async wait(expr, timeout = 12000, label = expr) { const until = Date.now() + timeout; while (Date.now() < until) { try { if (await this.ev(`Boolean(${expr})`)) return; } catch {} await sleep(100); } let detail = ''; try { detail = (await this.ev('document.body?.innerText?.slice(0,900) || ""')).replace(/\s+/g, ' '); } catch {} throw new Error(`等待超时：${label}；页面：${detail}`); }
  async click(sel) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing ${sel}');if(e.disabled)throw new Error('disabled ${sel}');e.click();return true;})()`); }
  async clickWork(action, extra = '') { return await this.ev(`(()=>{const e=document.querySelector('[data-work-action=${N(action)}]${extra}');if(!e)throw new Error('missing work action ${action}');if(e.disabled)throw new Error('disabled ${action}');e.click();return true;})()`); }
  async fill(sel, val) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing field ${sel}');const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;if(set)set.call(e,${N(val)});else e.value=${N(val)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`); }
  async text(sel) { return await this.ev(`document.querySelector(${N(sel)})?.innerText?.trim() ?? null`); }
  async screenshot(name) { const r = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true }); writeFileSync(resolve(shots, name + '.png'), Buffer.from(r.data, 'base64')); }
}
function stage(title) { passed++; process.stdout.write('PASS ' + title + '\n'); }
async function attach() { for (let i = 0; i < 200; i++) { try { const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); const page = pages.find(p => p.type === 'page' && p.webSocketDebuggerUrl); if (page) { const c = new CDP(page.webSocketDebuggerUrl); await c.connect(); return c; } } catch {} await sleep(150); } throw new Error('WebView2 debugging endpoint did not appear'); }
async function main() {
  try {
    if (!existsSync(exe)) throw new Error('missing exe ' + exe);
    for (const s of ['', '.bak', '.new']) rmSync(vault + s, { force: true });
    rmSync(resolve(out, 'webview'), { recursive: true, force: true });
    rmSync(resolve(out, 'work-e2e.kv.materials'), { recursive: true, force: true });
    writeFileSync(join(fixtures, 'link-source.txt'), 'LINKED-FIXTURE-ORIGINAL-BYTES');
    writeFileSync(join(fixtures, 'copy-source.txt'), 'COPIED-FIXTURE-ORIGINAL-BYTES');
    writeFileSync(join(fixtures, 'move-source.txt'), 'MOVED-FIXTURE-ORIGINAL-BYTES');
    writeFileSync(join(fixtures, 'bind-source.txt'), 'BIND-FIXTURE-LOCAL-BYTES');
    child = spawn(exe, ['--vault', vault], { cwd: root, stdio: 'ignore', env: { ...process.env, KEYNEST_E2E_ATTACH_DIR: fixtures, WEBVIEW2_USER_DATA_FOLDER: resolve(out, 'webview'), WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}` } });
    cdp = await attach(); await cdp.wait('document.readyState === "complete"');
    await cdp.wait('!!document.querySelector("#app")');
    await cdp.ev(`window.__TAURI__.core.invoke('initialize_vault',{master:${N(MASTER)},access:${N(ACCESS)}})`);
    await cdp.send('Page.reload', { ignoreCache: true });
    await cdp.wait('!!document.querySelector("#unlock-password")', 10000, '解锁表单');
    await cdp.fill('#unlock-password', ACCESS); await cdp.click('#auth-form button[type=submit]');
    await cdp.wait('!!document.querySelector(".shell")', 18000, '进入保险库');
    assert.match(await cdp.ev('document.title'), /牢坚果/);
    assert.ok((await cdp.ev('document.body.innerText')).includes('牢坚果'));

    await cdp.click('.sidebar [data-action="open-work-tasks"]');
    await cdp.wait('document.querySelector("#work-root")?.getAttribute("aria-hidden") === "false" && !!document.querySelector(".wk-tasks")', 12000, '打开任务工作区');
    assert.equal(await cdp.text('.wk-brand strong'), '牢坚果');
    assert.ok((await cdp.ev('document.body.innerText')).includes('四象限任务'));
    assert.ok((await cdp.ev('document.body.innerText')).includes('牢坚果'));
    assert.equal(await cdp.ev(`document.querySelectorAll('.wk-task-card').length`), 0);
    await cdp.screenshot('work-tasks-empty');
    stage('牢坚果品牌与任务四象限空状态在真实 WebView 中呈现');

    await cdp.clickWork('new-task');
    await cdp.wait('!!document.querySelector("#wk-task-form")', 8000, '新建任务表单');
    await cdp.fill('#wk-task-title', '整理 ERP 异常客户名单');
    await cdp.fill('#wk-task-details', '口头补充：先核对财务口径，\n再整理成可交付清单。');
    await cdp.fill('#wk-task-source', 'ERP / 口头');
    await cdp.fill('#wk-task-due', '2026-12-31');
    await cdp.ev(`document.querySelector('input[name="wk-task-quadrant"][value="1"]').click()`);
    await cdp.clickWork('save-task');
    await cdp.wait('!!document.querySelector(".wk-task-view") && document.querySelector(".wk-detail-title-row h2")?.innerText.includes("整理 ERP 异常客户名单")', 12000, '保存任务并查看详情');
    let viewText = await cdp.text('.wk-task-view');
    assert.ok(viewText.includes('Q1') && viewText.includes('重要且紧急'), 'quadrant Q1 shown');
    assert.ok(viewText.includes('ERP / 口头') && viewText.includes('2026-12-31'), 'source and due shown');
    assert.ok(viewText.includes('先核对财务口径'), 'multiline details preserved');
    assert.ok(viewText.includes('还没有关联笔记'));
    stage('创建任务、保存详情、来源/截止日期并标记 Q1');

    await cdp.clickWork('switch-tab', '[data-tab="notes"]');
    await cdp.wait('!!document.querySelector(".wk-notes")', 8000, '切换到笔记资料库');
    await cdp.clickWork('new-note');
    await cdp.wait('!!document.querySelector("#wk-note-form")', 8000, '新建笔记表单');
    await cdp.fill('#wk-note-title', 'ERP 客户字段说明');
    await cdp.fill('#wk-note-category-input', '数据');
    await cdp.fill('#wk-note-url', 'https://erp.example.test/report?id=7');
    await cdp.fill('#wk-note-body', '公司给的原始字段：客户编号、回款状态、负责人。\n第一行数据；第二行说明。');
    await cdp.clickWork('save-note');
    await cdp.wait('!!document.querySelector(".wk-note-view") && document.querySelector(".wk-note-title")?.innerText.includes("ERP 客户字段说明")', 12000, '保存笔记并查看详情');
    viewText = await cdp.text('.wk-note-view');
    assert.ok(viewText.includes('数据') && viewText.includes('客户编号、回款状态、负责人'));
    assert.ok(viewText.includes('erp.example.test/report'), 'source URL rendered');
    await cdp.clickWork('attach-material', '[data-mode="copy"]');
    await cdp.wait(`Array.from(document.querySelectorAll('.wk-material')).some(m=>m.innerText.includes('copy-source.txt') && m.innerText.includes('复制到牢坚果资料目录') && m.innerText.includes('牢坚果资料目录中的本机文件'))`, 15000, '笔记复制挂载资料');
    const noteMaterial = await cdp.ev(`(()=>{const m=Array.from(document.querySelectorAll('.wk-material')).find(x=>x.innerText.includes('copy-source.txt'));return {text:m.innerText,path:m.querySelector('code')?.title};})()`);
    assert.ok(existsSync(noteMaterial.path), 'managed note copy exists');
    assert.equal(readFileSync(noteMaterial.path, 'utf8'), 'COPIED-FIXTURE-ORIGINAL-BYTES');
    assert.ok(existsSync(join(fixtures, 'copy-source.txt')), 'copy mode keeps original');
    await sleep(250); await cdp.screenshot('work-note-copy-material');
    stage('创建笔记（数据/正文/网址）并通过界面复制资料到牢坚果目录');

    await cdp.clickWork('switch-tab', '[data-tab="tasks"]');
    await cdp.wait('!!document.querySelector(".wk-task-view")', 8000, '切回任务');
    await cdp.clickWork('edit-task');
    await cdp.wait('!!document.querySelector("#wk-task-form")', 8000, '编辑任务');
    const noteChecks = await cdp.ev(`Array.from(document.querySelectorAll('input[name="wk-task-note"]')).map(x=>({value:x.value,label:x.closest('label').innerText}))`);
    assert.equal(noteChecks.length, 1); assert.ok(noteChecks[0].label.includes('ERP 客户字段说明'));
    await cdp.ev(`document.querySelector('input[name="wk-task-note"]').click()`);
    await cdp.fill('#wk-task-title', '整理 ERP 异常清单（已确认）');
    await cdp.ev(`document.querySelector('input[name="wk-task-quadrant"][value="2"]').click()`);
    await cdp.clickWork('save-task');
    await cdp.wait(`document.querySelector('.wk-task-view .wk-detail-title-row h2')?.innerText.includes('已确认') && document.querySelector('.wk-quad-caption')?.innerText.includes('重要不紧急')`, 12000, '任务修改为 Q2 并保存');
    viewText = await cdp.text('.wk-task-view');
    assert.ok(viewText.includes('ERP 客户字段说明') && viewText.replace(/\s+/g, ' ').includes('关联笔记 1'), 'linked note appears in task: ' + viewText);
    const linkedToTask = await cdp.ev(`document.querySelector('.wk-link-note')?.innerText || ''`);
    assert.ok(linkedToTask.includes('ERP 客户字段说明'));
    stage('编辑任务：切换到 Q2、保存并关联底层笔记，任务详情可打开该笔记');

    await cdp.clickWork('attach-material', '[data-mode="link"]');
    await cdp.wait(`Array.from(document.querySelectorAll('.wk-material')).some(m=>m.innerText.includes('link-source.txt') && m.innerText.includes('映射原文件') && m.innerText.includes('本机原文件'))`, 15000, '任务映射原文件');
    const linkInfo = await cdp.ev(`(()=>{const m=Array.from(document.querySelectorAll('.wk-material')).find(x=>x.innerText.includes('link-source.txt'));return {text:m.innerText,path:m.querySelector('code')?.title};})()`);
    assert.equal(readFileSync(join(fixtures, 'link-source.txt'), 'utf8'), 'LINKED-FIXTURE-ORIGINAL-BYTES');
    assert.equal(linkInfo.path, join(fixtures, 'link-source.txt'));
    await cdp.clickWork('attach-material', '[data-mode="move"]');
    await cdp.wait(`Array.from(document.querySelectorAll('.wk-material')).some(m=>m.innerText.includes('move-source.txt') && m.innerText.includes('移动到牢坚果资料目录') && m.innerText.includes('牢坚果资料目录中的本机文件'))`, 15000, '任务移动资料');
    const moveInfo = await cdp.ev(`(()=>{const m=Array.from(document.querySelectorAll('.wk-material')).find(x=>x.innerText.includes('move-source.txt'));return {text:m.innerText,path:m.querySelector('code')?.title};})()`);
    assert.equal(existsSync(join(fixtures, 'move-source.txt')), false, 'original moved away');
    assert.ok(moveInfo.path.includes('work-e2e.kv.materials'), 'managed path is next to vault: ' + moveInfo.path);
    assert.equal(readFileSync(moveInfo.path, 'utf8'), 'MOVED-FIXTURE-ORIGINAL-BYTES');
    viewText = await cdp.text('.wk-task-view');
    assert.ok(viewText.includes('link-source.txt') && viewText.includes('move-source.txt') && viewText.includes('2 份'));
    await sleep(250); await cdp.screenshot('work-task-materials');
    stage('通过真实界面分别映射原文件、移动到牢坚果目录；原始文件保留/移除行为正确');

    // Detach the moved material via its UI button. Files must survive detach.
    await cdp.ev(`(()=>{const m=Array.from(document.querySelectorAll('.wk-material')).find(x=>x.innerText.includes('move-source.txt'));m.querySelector('[data-work-action="detach-material"]').click();return true;})()`);
    await cdp.wait(`!Array.from(document.querySelectorAll('.wk-material')).some(m=>m.innerText.includes('move-source.txt')) && (document.querySelector('.wk-banner')?.innerText || '').includes('不会被删除')`, 12000, '解除挂载并从界面移除');
    assert.ok(existsSync(moveInfo.path), 'detach keeps managed file on disk');
    assert.equal(readFileSync(moveInfo.path, 'utf8'), 'MOVED-FIXTURE-ORIGINAL-BYTES');
    assert.equal((await cdp.text('.wk-task-view')).includes('1 份'), true);
    stage('界面解除资料引用后，磁盘上的牢坚果副本仍保留且记录版本已更新');

    // Dirty guard: starting a new task then cancelling asks before discarding.
    await cdp.clickWork('new-task');
    await cdp.wait('!!document.querySelector("#wk-task-title")', 8000);
    await cdp.fill('#wk-task-title', '尚未保存的临时任务');
    const dirtyMarker = await cdp.text('.wk-unsaved'); assert.ok(dirtyMarker.includes('有未保存'));
    await cdp.ev(`document.querySelector('.wk-editor [data-work-action="cancel-edit"]').click()`);
    await cdp.wait('!!document.querySelector(".wk-modal") && document.querySelector(".wk-modal").innerText.includes("放弃未保存")', 8000, '未保存确认');
    await cdp.clickWork('cancel-confirm');
    await cdp.wait('!document.querySelector(".wk-modal") && document.querySelector("#wk-task-title")?.value === "尚未保存的临时任务"', 8000, '继续编辑保留草稿');
    await cdp.ev(`document.querySelector('.wk-editor [data-work-action="cancel-edit"]').click()`);
    await cdp.wait('!!document.querySelector(".wk-modal")', 8000);
    await cdp.clickWork('confirm-discard');
    await cdp.wait('!document.querySelector(".wk-modal") && !document.querySelector("#wk-task-form")', 8000, '放弃草稿回到列表/详情');
    stage('未保存修改有提示；取消可保留草稿，确认后放弃并回到任务');

    // Open saved task, mark done, return to board, inspect completed filter.
    await cdp.clickWork('open-task');
    await cdp.wait('!!document.querySelector(".wk-task-view .wk-toggle-done")', 8000);
    await cdp.click('.wk-task-view .wk-toggle-done');
    await cdp.wait('document.querySelector("#wk-task-status-pill")?.innerText.includes("已完成")', 10000, '标记任务完成');
    await cdp.clickWork('task-back');
    await cdp.wait('!document.querySelector(".wk-task-view") && document.querySelector(".wk-board-pane")', 8000, '返回任务看板');
    assert.equal(await cdp.ev(`document.querySelectorAll('.wk-quad .wk-task-card').length`), 0, 'completed task hidden from open quadrants');
    assert.ok((await cdp.text('.wk-filter-toggle')).includes('已完成 1 项'));
    await cdp.clickWork('toggle-done');
    await cdp.wait(`document.querySelectorAll('.wk-done-list .wk-task-card').length === 1`, 8000, '展开已完成列表');
    assert.ok((await cdp.text('.wk-done-list')).includes('整理 ERP 异常清单（已确认）'));
    stage('任务完成后离开未完成四象限；已完成区域可展开并保留记录');

    // Search notes then delete the referenced note through the custom modal.
    await cdp.clickWork('switch-tab', '[data-tab="notes"]');
    await cdp.wait('!!document.querySelector(".wk-notes")', 8000);
    await cdp.click('.wk-note-card');
    await cdp.wait('!!document.querySelector(".wk-note-view") && document.querySelector(".wk-note-view")?.innerText.includes("被这些任务引用") && document.querySelector(".wk-note-view")?.innerText.includes("整理 ERP 异常清单（已确认）")', 10000, '笔记显示被任务引用');
    await cdp.clickWork('delete-note');
    await cdp.wait('!!document.querySelector(".wk-modal") && document.querySelector(".wk-modal").innerText.includes("删除这条笔记")', 8000, '删除笔记确认');
    await cdp.clickWork('cancel-confirm');
    await cdp.wait('!document.querySelector(".wk-modal") && !!document.querySelector(".wk-note-view")', 8000, '取消删除保留笔记');
    await cdp.clickWork('delete-note'); await cdp.wait('!!document.querySelector(".wk-modal")', 8000); await cdp.clickWork('confirm-delete');
    await cdp.wait('!document.querySelector(".wk-modal") && !document.querySelector(".wk-note-view")', 10000, '确认删除笔记');
    assert.ok(existsSync(noteMaterial.path), 'deleting a note never deletes managed material file');
    await cdp.clickWork('switch-tab', '[data-tab="tasks"]');
    await cdp.wait('!!document.querySelector(".wk-tasks")', 8000, '回到任务看板查看已解除链接的任务');
    await cdp.clickWork('open-task');
    await cdp.wait('!!document.querySelector(".wk-task-view")', 8000, '重新打开任务');
    viewText = await cdp.text('.wk-task-view');
    assert.ok(viewText.replace(/\s+/g, ' ').includes('关联笔记 0') && viewText.includes('还没有关联笔记'), 'deleting a note unlinks tasks');
    stage('删除笔记需确认；取消保留，确认后任务自动解除链接且资料文件仍保留');

    // Ciphertext at rest contains no task or note plaintext.
    const raw = readFileSync(vault, 'utf8');
    for (const plain of ['整理 ERP 异常清单', 'ERP 客户字段说明', '先核对财务口径', '客户编号、回款状态']) assert.equal(raw.includes(plain), false, 'plaintext leaked to vault file: ' + plain);
    stage('任务标题/详情、笔记标题/正文没有以明文出现在保险库文件中');

    // Narrow Android-target layout (same WebView HTML/CSS, emulated viewport).
    // Add a second open task so the mobile board has a real card to inspect.
    await cdp.clickWork('task-back');
    await cdp.wait('!document.querySelector(".wk-task-view")', 8000);
    await cdp.clickWork('new-task');
    await cdp.wait('!!document.querySelector("#wk-task-form")', 8000);
    await cdp.fill('#wk-task-title', '预约客户回访');
    await cdp.fill('#wk-task-source', '微信');
    await cdp.ev(`document.querySelector('input[name="wk-task-quadrant"][value="3"]').click()`);
    await cdp.clickWork('save-task');
    await cdp.wait('document.querySelector(".wk-detail-title-row h2")?.innerText.includes("预约客户回访")', 12000, '创建第二个任务');
    await cdp.clickWork('task-back');
    await cdp.wait('!document.querySelector(".wk-task-view")', 8000);
    await cdp.clickWork('toggle-done');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(400);
    const mobile = await cdp.ev(`(()=>{const root=document.querySelector('.wk-app').getBoundingClientRect();const head=document.querySelector('.wk-top').getBoundingClientRect();const matrix=getComputedStyle(document.querySelector('.wk-matrix')).gridTemplateColumns;const cats=Array.from(document.querySelectorAll('.wk-tab')).map(t=>({t:t.innerText.replace(/\\s+/g,' ').trim(),w:Math.round(t.getBoundingClientRect().width)}));return {w:root.width,sw:document.documentElement.scrollWidth,top:head.top,h:head.height,matrix,cats};})()`);
    assert.equal(Math.round(mobile.w), 390); assert.ok(mobile.sw <= 390, 'workspace has no horizontal overflow ' + N(mobile));
    assert.ok(mobile.top >= 0 && mobile.h > 40 && mobile.cats.length === 2 && mobile.cats.every(c => c.w >= 60), 'mobile header fits: ' + N(mobile));
    assert.ok(!mobile.matrix.includes(' '), 'narrow board collapses to one quadrant column: ' + mobile.matrix);
    await sleep(250); await cdp.screenshot('work-mobile-board');
    await cdp.clickWork('open-task');
    await cdp.wait(`document.querySelector('.wk-tasks').classList.contains('wk-detail-open') && getComputedStyle(document.querySelector('.wk-board-pane')).display === 'none' && getComputedStyle(document.querySelector('.wk-detail-pane')).display === 'block' && getComputedStyle(document.querySelector('.wk-mobile-back')).display !== 'none'`, 10000, '手机单栏任务详情');
    const detail = await cdp.ev(`(()=>{const p=document.querySelector('.wk-detail-pane');const r=p.getBoundingClientRect();return {w:Math.round(r.width),sw:p.scrollWidth,cw:p.clientWidth,top:Math.round(r.top)};})()`);
    assert.ok(detail.w === 390 && detail.sw <= detail.cw + 1 && detail.top >= 0, 'mobile task detail fits: ' + N(detail));
    await sleep(250); await cdp.screenshot('work-mobile-task');
    await cdp.clickWork('task-back');
    await cdp.wait(`!document.querySelector('.wk-detail-open')`, 8000, '手机从任务详情返回看板');
    await cdp.clickWork('switch-tab', '[data-tab="notes"]');
    await cdp.wait(`!!document.querySelector('.wk-notes') && !!document.querySelector('.wk-note-list-pane .wk-page-head')`, 8000, '手机笔记列表');
    const noteMobile = await cdp.ev(`(()=>{const list=document.querySelector('.wk-note-list-pane').getBoundingClientRect();return {w:Math.round(list.width),sw:document.querySelector('.wk-note-list-pane').scrollWidth,cw:document.querySelector('.wk-note-list-pane').clientWidth};})()`);
    assert.ok(noteMobile.w === 390 && noteMobile.sw <= noteMobile.cw + 1, 'mobile notes list fits: ' + N(noteMobile));
    await cdp.clickWork('new-note');
    await cdp.wait(`document.querySelector('.wk-notes').classList.contains('wk-detail-open') && !!document.querySelector('#wk-note-form')`, 8000, '手机打开笔记编辑器');
    const form = await cdp.ev(`(()=>{const e=document.querySelector('.wk-note-editor');const r=e.getBoundingClientRect();return {w:Math.round(r.width),sw:e.scrollWidth,cw:e.clientWidth};})()`);
    assert.ok(form.w === 390 && form.sw <= form.cw + 1, 'mobile note editor fits: ' + N(form));
    await sleep(250); await cdp.screenshot('work-mobile-note-editor');
    stage('390×844：任务/笔记工作区无横向溢出，四象限单列，详情与编辑器单栏可返回');

    // Android pause hook must synchronously wipe workspace DOM and lock vault.
    await cdp.ev('window.__keynestAndroidLock()');
    await cdp.wait('document.querySelector("#work-root")?.getAttribute("aria-hidden") === "true" && document.querySelector("#work-root").innerHTML === "" && !!document.querySelector("#unlock-password")', 10000, '暂停锁定清除任务笔记 DOM');
    assert.equal(await cdp.ev('document.body.innerText.includes("整理 ERP 异常清单") || document.body.innerText.includes("ERP 客户字段说明")'), false);
    assert.equal(await cdp.ev(`window.__TAURI__.core.invoke('work_get').then(()=>false).catch(()=>true)`), true, 'locked vault rejects workspace reads');
    stage('暂停锁定钩子清除任务/笔记界面明文，后端拒绝工作区读取');

    // Unlock again and verify persistence + reopen workspace through UI.
    await cdp.fill('#unlock-password', ACCESS); await cdp.click('#auth-form button[type=submit]');
    await cdp.wait('!!document.querySelector(".shell")', 18000, '重新解锁');
    await cdp.click('.sidebar [data-action="open-work-tasks"]');
    await cdp.wait('!!document.querySelector(".wk-tasks") && !!document.querySelector(".wk-filter-toggle")', 12000, '重新打开任务工作区');
    assert.ok((await cdp.text('.wk-filter-toggle')).includes('已完成 1 项'));
    await cdp.clickWork('toggle-done');
    await cdp.wait(`document.querySelector('.wk-done-list')?.innerText.includes('整理 ERP 异常清单（已确认）')`, 8000, '重新解锁后任务仍在');
    stage('重新解锁后任务及完成状态从加密保险库正确恢复');

    assert.deepEqual(cdp.errors, [], 'browser errors: ' + cdp.errors.join(' | '));
    process.stdout.write(`RESULT ${passed} workspace acceptance phases passed against ${exe}\n`);
  } finally {
    try { cdp?.ws?.close(); } catch {}
    try { if (child && child.exitCode === null) child.kill(); } catch {}
    await sleep(300);
  }
}
main().catch(e => { process.stderr.write('FAIL ' + e.stack + '\n'); process.exitCode = 1; });
