// Real two-window Keynest LAN-sync acceptance test through WebView2 CDP.
// Fictional data only. Two debug instances are isolated by vault path and
// WebView2 data folder. KEYNEST_E2E_KEEP_UNLOCKED only exists in debug builds.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const exe = process.env.KEYNEST_E2E_EXE || resolve(root, 'target/debug/keynest.exe');
const out = resolve(root, '.test-results', 'sync');
const shots = resolve(root, '.screenshots');
mkdirSync(out, { recursive: true }); mkdirSync(shots, { recursive: true });
const MASTER = 'Synthetic sync master 4 * quiet';
const ACCESS = 'Synthetic sync access 8!';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const N = JSON.stringify;
const apps = [];
let passedStages = 0;

class CDP {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); this.errors = []; }
  async connect() {
    this.ws = new WebSocket(this.url);
    await new Promise((ok, bad) => { this.ws.addEventListener('open', ok, { once: true }); this.ws.addEventListener('error', () => bad(new Error('CDP socket failed')), { once: true }); });
    this.ws.addEventListener('message', ev => {
      const m = JSON.parse(String(ev.data));
      if (m.id) { const p = this.pending.get(m.id); this.pending.delete(m.id); if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result); }
      else if (m.method === 'Runtime.exceptionThrown') this.errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') this.errors.push(m.params.entry.text);
    });
    for (const method of ['Runtime.enable', 'Log.enable', 'Page.enable']) await this.send(method);
  }
  send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++this.id; this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async ev(expression) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(`Browser expression failed: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`);
    return r.result.value;
  }
  async wait(expr, timeout = 12000, label = expr) {
    const until = Date.now() + timeout;
    while (Date.now() < until) {
      try { if (await this.ev(`Boolean(${expr})`)) return; } catch {}
      await sleep(100);
    }
    let detail = ''; try { detail = (await this.ev('document.body?.innerText?.slice(0, 650) || ""')).replace(/\s+/g, ' '); } catch {}
    throw new Error(`等待超时：${label}；页面：${detail}`);
  }
  async click(sel) { return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing ${sel}');if(e.disabled)throw new Error('disabled ${sel}');e.click();return true;})()`); }
  async text(sel) { return await this.ev(`document.querySelector(${N(sel)})?.innerText?.trim() ?? null`); }
  async fill(sel, val) {
    return await this.ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing field ${sel}');const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;if(set)set.call(e,${N(val)});else e.value=${N(val)};e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true;})()`);
  }
  async screenshot(name) { const r = await this.send('Page.captureScreenshot', { format: 'png', fromSurface: true }); writeFileSync(resolve(shots, name + '.png'), Buffer.from(r.data, 'base64')); }
}

async function attach(port) {
  for (let i = 0; i < 200; i++) {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = pages.find(p => p.type === 'page' && p.webSocketDebuggerUrl);
      if (page) { const c = new CDP(page.webSocketDebuggerUrl); await c.connect(); return c; }
    } catch {}
    await sleep(150);
  }
  throw new Error(`WebView2 CDP ${port} did not appear`);
}

async function launch(name, port) {
  if (!existsSync(exe)) throw new Error(`missing executable ${exe}`);
  const attachDir = resolve(out, 'attach-' + name);
  mkdirSync(attachDir, { recursive: true });
  writeFileSync(resolve(attachDir, 'link-source.txt'), 'SHARED-LINKED-FIXTURE-ONLY-ON-' + name.toUpperCase());
  writeFileSync(resolve(attachDir, 'bind-source.txt'), 'PHONE-LOCAL-BIND-FIXTURE-BYTES');
  for (const suffix of ['', '.bak', '.new']) rmSync(resolve(out, name + '.kv' + suffix), { force: true });
  rmSync(resolve(out, 'webview-' + name), { recursive: true, force: true });
  const child = spawn(exe, ['--vault', resolve(out, name + '.kv')], {
    cwd: root, stdio: 'ignore', env: { ...process.env,
      KEYNEST_E2E_KEEP_UNLOCKED: '1',
      KEYNEST_E2E_ATTACH_DIR: attachDir,
      WEBVIEW2_USER_DATA_FOLDER: resolve(out, 'webview-' + name),
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${port}`,
    },
  });
  const app = { name, child, cdp: null }; apps.push(app);
  app.cdp = await attach(port);
  await app.cdp.wait('document.readyState === "complete"');
  return app;
}

async function setupVault(app) {
  const { cdp } = app;
  await cdp.wait('!!document.querySelector("#app")');
  await cdp.ev(`window.__TAURI__.core.invoke('initialize_vault',{master:${N(MASTER)},access:${N(ACCESS)}})`);
  await cdp.send('Page.reload', { ignoreCache: true });
  await cdp.wait('!!document.querySelector("#unlock-password")', 10000, '解锁表单');
  await cdp.fill('#unlock-password', ACCESS);
  await cdp.click('#auth-form button[type=submit]');
  await cdp.wait('!!document.querySelector(".shell")', 18000, '进入保险库');
}

async function addAccount(cdp, account, password) {
  await cdp.click('.list-top [data-action="new-entry"]');
  await cdp.wait('!!document.querySelector("#entry-form")');
  await cdp.fill('#edit-account', account);
  await cdp.fill('#edit-password', password);
  await cdp.fill('#edit-url', 'https://example.test/' + account.split('@')[0]);
  await cdp.fill('#edit-notes', '仅用于虚构局域网同步验收');
  await cdp.click('#entry-form [data-action="save-entry"]');
  await cdp.wait(`!!document.querySelector('#saved-password')`, 10000, '保存账户并显示详情');
}

function stage(title) { passedStages++; process.stdout.write('PASS ' + title + '\n'); }
async function main() {
  try {
    const A = await launch('pc', 9342);
    const B = await launch('phone', 9343);
    await Promise.all([setupVault(A), setupVault(B)]);
    await addAccount(A.cdp, 'pc@example.test', 'Synthetic-PC-A1!');
    await addAccount(B.cdp, 'phone@example.test', 'Synthetic-PHONE-B2!');
    assert.equal((await A.cdp.text('.record-title')), 'pc@example.test');
    assert.equal((await B.cdp.text('.record-title')), 'phone@example.test');
    stage('两端创建独立保险库并各保存一条不同记录');

    await A.cdp.click('.sidebar [data-action="open-sync"]');
    await A.cdp.wait('document.querySelector("#sync-panel")?.getAttribute("aria-hidden") === "false" && !!document.querySelector("#sync-device-name")', 12000, '电脑打开设备同步');
    await A.cdp.fill('#sync-device-name', '客厅电脑');
    await A.cdp.wait('document.querySelector(".sync-message")?.innerText.includes("设备名称已保存")', 8000, '电脑改名');
    await A.cdp.click('[data-sync-action="start-invite"]');
    await A.cdp.wait('!!document.querySelector(".sync-qr svg") && !!document.querySelector("[data-sync-action=copy-invite]")', 12000, '生成二维码邀请');
    const inv = await A.cdp.ev(`window.__TAURI__.core.invoke('sync_invite')`);
    assert.match(inv.code, /^keynest:\/\/pair\/2\//);
    assert.ok(inv.addresses.length >= 1);
    await sleep(350);
    await A.cdp.screenshot('sync-desktop-invite');
    stage('电脑端设置设备名并生成含二维码的一次性邀请');

    await B.cdp.click('.sidebar [data-action="open-sync"]');
    await B.cdp.wait('document.querySelector("#sync-panel")?.getAttribute("aria-hidden") === "false" && !!document.querySelector("#sync-device-name")', 12000, '手机窗口打开设备同步');
    await B.cdp.fill('#sync-device-name', '随身设备');
    await B.cdp.wait('document.querySelector(".sync-message")?.innerText.includes("设备名称已保存")', 8000, '客户端改名');
    await B.cdp.fill('#sync-invite-code', inv.code);
    await B.cdp.click('[data-sync-action="pair-code"]');
    await B.cdp.wait('document.querySelector(".sync-message")?.innerText.includes("配对请求已发送")', 12000, '发送配对请求');
    await A.cdp.wait('!!document.querySelector(".sync-pending [data-sync-action=accept]")', 12000, '电脑看见待确认请求');
    assert.ok((await A.cdp.text('.sync-pending strong')).includes('随身设备'));
    // Closing the dialog must not lose a pending authenticated request. The
    // consumed one-time invite must not reappear after reopening either.
    await A.cdp.click('[data-sync-action="close"]');
    await A.cdp.wait('document.querySelector("#sync-panel")?.getAttribute("aria-hidden") === "true"', 5000);
    await A.cdp.click('.sidebar [data-action="open-sync"]');
    await A.cdp.wait('document.querySelector("#sync-panel")?.getAttribute("aria-hidden") === "false" && !!document.querySelector(".sync-pending [data-sync-action=accept]") && !document.querySelector(".sync-qr")', 12000, '重开同步面板仍保留待确认请求且邀请已消费');
    assert.ok((await A.cdp.text('.sync-pending strong')).includes('随身设备'));
    // Critical security gate: before host approval the client has no data.
    assert.equal(await B.cdp.ev('document.body.innerText.includes("Synthetic-PC-A1!")'), false);
    const bCardsBefore = await B.cdp.ev(`document.querySelectorAll('.card').length`);
    assert.equal(bCardsBefore, 1);
    stage('客户端发送请求后，主机显示待确认，确认前没有传输任何账户');

    await A.cdp.click('.sync-pending [data-sync-action="accept"]');
    await A.cdp.wait('!document.querySelector(".sync-pending") && !!document.querySelector(".sync-peer")', 12000, '主机确认配对');
    const bPeer = await B.cdp.ev(`document.querySelectorAll('.sync-peer').length`);
    assert.equal(bPeer, 1);
    await B.cdp.click('.sync-peer [data-sync-action="sync-peer"]');
    await B.cdp.wait('document.querySelector(".sync-message")?.innerText.includes("已与 客厅电脑 同步")', 18000, '客户端同步成功');
    await B.cdp.wait(`document.querySelectorAll('.card').length === 2`, 10000, '客户端界面收到主机账户');
    // The host receives the client's snapshot over its listener, without a
    // page reload. Its UI gets the sync event and rereads the encrypted vault.
    await A.cdp.wait(`document.querySelectorAll('.card').length === 2`, 12000, '主机界面自动收到客户端账户');
    const aBody = await A.cdp.ev('document.body.innerText');
    assert.ok(aBody.includes('phone@example.test'), 'host should show phone account');
    const bBody = await B.cdp.ev('document.body.innerText');
    assert.ok(bBody.includes('pc@example.test'), 'client should show pc account');
    await sleep(350);
    await A.cdp.screenshot('sync-desktop-host-paired');
    stage('主机确认后显式同步，两端界面各显示两条账户且主机自动刷新');

    // Edit on the host, then sync from client again. The host should see the
    // client's edit and the client should receive the host's edit.
    await A.cdp.click('[data-sync-action="close"]');
    await A.cdp.ev(`(()=>{const c=Array.from(document.querySelectorAll('.card')).find(x=>x.innerText.includes('pc@example.test'));if(!c)throw new Error('missing pc card');c.click();return true;})()`);
    await A.cdp.wait('!!document.querySelector("#saved-password") && document.querySelector(".record-title")?.innerText.includes("pc@example.test")', 8000);
    if (!(await A.cdp.ev('!!document.querySelector("[data-action=edit-entry]")'))) throw new Error('未找到编辑按钮');
    await A.cdp.click('[data-action="edit-entry"]');
    await A.cdp.wait('!!document.querySelector("#entry-form")', 8000);
    await A.cdp.fill('#edit-notes', '电脑离线编辑：同步验收第二轮');
    await A.cdp.click('#entry-form [data-action="save-entry"]');
    await A.cdp.wait('!!document.querySelector("#saved-password")', 8000);
    await A.cdp.click('.sidebar [data-action="open-sync"]');
    await A.cdp.wait('!!document.querySelector(".sync-peer [data-sync-action=sync-peer]")', 12000);
    await B.cdp.click('.sync-peer [data-sync-action="sync-peer"]');
    await B.cdp.wait(`Array.from(document.querySelectorAll('.card')).some(c=>c.innerText.includes('pc@example.test'))`, 10000);
    // Open the received PC record on B and verify the updated note survived.
    await B.cdp.click('[data-sync-action="close"]');
    await B.cdp.ev(`(()=>{const c=Array.from(document.querySelectorAll('.card')).find(x=>x.innerText.includes('pc@example.test'));if(!c)throw new Error('missing pc card');c.click();return true;})()`);
    await B.cdp.wait('!!document.querySelector("#saved-password") && document.body.innerText.includes("电脑离线编辑：同步验收第二轮")', 12000, '客户端查看主机更新后的备注');
    stage('第二轮同步把主机编辑后的备注传到客户端并可在详情中查看');

    // Workspace UI sync between the two real WebViews: host creates a note,
    // a task and maps a local file; client receives the structured content
    // and only the material name, then binds its own local file.
    await A.cdp.click('[data-sync-action="close"]');
    await A.cdp.click('.sidebar [data-action="open-work-tasks"]');
    await A.cdp.wait('!!document.querySelector(".wk-tasks") && document.querySelector("#work-root")?.getAttribute("aria-hidden") === "false"', 12000, '主机打开任务工作区');
    await A.cdp.click('[data-work-action="switch-tab"][data-tab="notes"]');
    await A.cdp.wait('!!document.querySelector(".wk-notes")', 8000);
    await A.cdp.click('[data-work-action="new-note"]');
    await A.cdp.wait('!!document.querySelector("#wk-note-form")', 8000);
    await A.cdp.fill('#wk-note-title', '共享报价口径');
    await A.cdp.fill('#wk-note-category-input', '素材');
    await A.cdp.fill('#wk-note-body', '电脑端保存的原始资料，经过加密同步到客户端。');
    await A.cdp.click('[data-work-action="save-note"]');
    await A.cdp.wait('document.querySelector(".wk-note-title")?.innerText.includes("共享报价口径")', 12000, '主机保存笔记');
    await A.cdp.click('[data-work-action="switch-tab"][data-tab="tasks"]');
    await A.cdp.wait('!!document.querySelector(".wk-tasks")', 8000);
    await A.cdp.click('[data-work-action="new-task"]');
    await A.cdp.wait('!!document.querySelector("#wk-task-form")', 8000);
    await A.cdp.fill('#wk-task-title', '共享任务：准备走访资料');
    await A.cdp.fill('#wk-task-source', '微信');
    await A.cdp.ev(`document.querySelector('input[name="wk-task-quadrant"][value="3"]').click()`);
    await A.cdp.click('[data-work-action="save-task"]');
    await A.cdp.wait('document.querySelector(".wk-detail-title-row h2")?.innerText.includes("共享任务：准备走访资料")', 12000, '主机保存任务');
    await A.cdp.click('[data-work-action="attach-material"][data-mode="link"]');
    await A.cdp.wait(`Array.from(document.querySelectorAll('.wk-material')).some(m=>m.innerText.includes('link-source.txt') && m.innerText.includes('本机原文件'))`, 15000, '主机在工作区挂载资料');
    await A.cdp.click('[data-work-action="open-sync"]');
    await A.cdp.wait('document.querySelector("#sync-panel")?.getAttribute("aria-hidden") === "false"', 8000, '主机打开同步面板等待');
    await B.cdp.click('.sidebar [data-action="open-sync"]');
    await B.cdp.wait('document.querySelector("#sync-panel")?.getAttribute("aria-hidden") === "false" && !!document.querySelector(".sync-peer [data-sync-action=sync-peer]")', 12000, '客户端打开同步面板');
    await B.cdp.click('.sync-peer [data-sync-action="sync-peer"]');
    await B.cdp.wait('document.querySelector(".sync-message")?.innerText.includes("已与 客厅电脑 同步")', 18000, '客户端同步任务与笔记');
    await B.cdp.click('[data-sync-action="close"]');
    await B.cdp.click('.sidebar [data-action="open-work-tasks"]');
    await B.cdp.wait('!!document.querySelector(".wk-tasks") && !!document.querySelector(".wk-quad .wk-task-card")', 12000, '客户端打开工作区看见同步任务');
    assert.ok((await B.cdp.text('.wk-quad .wk-task-card')).includes('共享任务：准备走访资料'));
    assert.equal((await B.cdp.text('.wk-tab[data-tab="notes"] em')), '1', 'synced note count shown in workspace tab');
    await B.cdp.click('.wk-quad .wk-task-card [data-work-action="open-task"]');
    await B.cdp.wait(`!!document.querySelector('.wk-task-view') && Array.from(document.querySelectorAll('.wk-material')).some(m=>m.innerText.includes('link-source.txt'))`, 10000, '客户端查看同步任务资料');
    const remoteMaterial = await B.cdp.ev(`(()=>{const m=Array.from(document.querySelectorAll('.wk-material')).find(x=>x.innerText.includes('link-source.txt'));return {text:m.innerText,remote:m.classList.contains('remote')};})()`);
    assert.ok(remoteMaterial.remote && remoteMaterial.text.includes('仅同步了名称') && remoteMaterial.text.includes('本机未挂载'), 'peer material only has a name: ' + N(remoteMaterial));
    assert.ok(remoteMaterial.text.includes('映射到本机') && remoteMaterial.text.includes('复制到本机') && remoteMaterial.text.includes('移动到本机'));
    await sleep(650);
    await B.cdp.screenshot('work-sync-remote-name-only');
    await B.cdp.click('[data-work-action="bind-material"][data-mode="link"]');
    await B.cdp.wait(`Array.from(document.querySelectorAll('.wk-material')).some(m=>m.innerText.includes('link-source.txt') && m.innerText.includes('映射原文件') && m.innerText.includes('本机原文件') && !m.classList.contains('remote'))`, 15000, '客户端把名称关联到本机文件');
    assert.ok((await B.cdp.ev('document.body.innerText')).includes('不会把路径同步出去'));
    stage('工作区跨设备同步：任务/笔记内容到达客户端，资料只显示名称并可选择本机文件关联');

    await B.cdp.click('[data-work-action="edit-task"]');
    await B.cdp.wait('!!document.querySelector("#wk-task-form")', 8000, '客户端编辑同步任务');
    await B.cdp.fill('#wk-task-title', '共享任务：准备走访资料（手机确认）');
    await B.cdp.click('.wk-editor [data-work-action="save-task"]');
    await B.cdp.wait('document.querySelector(".wk-detail-title-row h2")?.innerText.includes("手机确认")', 12000, '客户端保存修改');
    await B.cdp.click('[data-work-action="open-sync"]');
    await B.cdp.wait('document.querySelector("#sync-panel")?.getAttribute("aria-hidden") === "false" && !!document.querySelector(".sync-peer [data-sync-action=sync-peer]")', 12000, '客户端再次同步');
    await B.cdp.click('.sync-peer [data-sync-action="sync-peer"]');
    await B.cdp.wait('document.querySelector(".sync-message")?.innerText.includes("已与 客厅电脑 同步")', 18000, '客户端推送任务修改');
    await A.cdp.wait('document.querySelector(".wk-task-view .wk-detail-title-row h2")?.innerText.includes("手机确认")', 15000, '主机工作区自动刷新远端任务修改');
    assert.ok((await A.cdp.text('.wk-task-view')).includes('link-source.txt') && (await A.cdp.text('.wk-task-view')).includes('本机原文件'), 'host local material mapping survives remote update');
    await A.cdp.click('[data-sync-action="close"]');
    await B.cdp.click('[data-sync-action="close"]');
    await B.cdp.click('[data-work-action="close-work"]');
    await B.cdp.wait('document.querySelector("#work-root")?.getAttribute("aria-hidden") === "true" && document.querySelector("#work-root").innerHTML === ""', 8000, '关闭客户端工作区并清除任务笔记 DOM');
    await A.cdp.click('[data-work-action="close-work"]');
    await A.cdp.wait('document.querySelector("#work-root")?.getAttribute("aria-hidden") === "true"', 8000, '关闭主机工作区');
    stage('客户端修改任务并回传，主机工作区无需刷新即显示更新且保留自己的资料挂载');

    // Responsive phone layout in a 390x844 emulated viewport (same HTML/CSS
    // as the Android webview; not a substitute for hardware testing).
    await B.cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(400);
    if (await B.cdp.ev(`document.body.classList.contains('mobile-detail')`)) {
      await B.cdp.click('.mobile-back');
      await B.cdp.wait(`!document.body.classList.contains('mobile-detail')`, 8000, '窄屏返回列表');
    }
    const layout = await B.cdp.ev(`(()=>{const side=document.querySelector('.sidebar').getBoundingClientRect();const list=document.querySelector('.list-pane').getBoundingClientRect();const labels=Array.from(document.querySelectorAll('.sidebar .nav-item')).map(n=>({text:n.innerText.trim(),w:Math.round(n.getBoundingClientRect().width),h:Math.round(n.getBoundingClientRect().height)}));return {inner:[innerWidth,innerHeight],scroll:document.documentElement.scrollWidth,side:{top:Math.round(side.top),bottom:Math.round(side.bottom),w:Math.round(side.width)},list:{top:Math.round(list.top),w:Math.round(list.width)},detail:getComputedStyle(document.querySelector('.detail-pane')).display,labels};})()`);
    assert.ok(layout.scroll <= 390, 'mobile page must not scroll horizontally: ' + N(layout));
    assert.ok(layout.side.top > 740 && layout.side.bottom >= 843 && layout.side.bottom <= 845, 'bottom navigation anchored at bottom: ' + N(layout));
    assert.equal(layout.detail, 'none', 'list is the initial mobile pane');
    assert.equal(layout.labels.length, 7);
    for (const l of layout.labels) assert.ok(l.w >= 44 && l.h >= 46 && l.text.length > 0, 'visible bottom-nav item: ' + N(l));
    await sleep(350);
    await B.cdp.screenshot('sync-mobile-list');
    await B.cdp.ev(`(()=>{const c=Array.from(document.querySelectorAll('.card')).find(x=>x.innerText.includes('phone@example.test'));c.click();return true;})()`);
    await B.cdp.wait(`document.body.classList.contains('mobile-detail') && getComputedStyle(document.querySelector('.detail-pane')).display === 'flex' && getComputedStyle(document.querySelector('.list-pane')).display === 'none' && !!document.querySelector('#saved-password')`, 10000, '手机单栏详情');
    assert.equal(await B.cdp.ev(`getComputedStyle(document.querySelector('.mobile-back')).display`), 'grid');
    const detailRect = await B.cdp.ev(`(()=>{const r=document.querySelector('.detail-pane').getBoundingClientRect();const t=document.querySelector('.detail-top').getBoundingClientRect();return {w:Math.round(r.width),top:Math.round(t.top),bottom:Math.round(r.bottom),scroll:document.querySelector('.detail-pane').scrollWidth,client:document.querySelector('.detail-pane').clientWidth};})()`);
    assert.ok(detailRect.w === 390 && detailRect.top >= 0 && detailRect.bottom <= 790 && detailRect.scroll <= detailRect.client + 1, 'detail fits above bottom nav: ' + N(detailRect));
    await sleep(350);
    await B.cdp.screenshot('sync-mobile-detail');
    await B.cdp.click('.mobile-back');
    await B.cdp.wait(`!document.body.classList.contains('mobile-detail') && getComputedStyle(document.querySelector('.list-pane')).display === 'flex' && getComputedStyle(document.querySelector('.detail-pane')).display === 'none'`, 8000, '手机返回列表');
    await B.cdp.click('.sidebar [data-action="open-sync"]');
    await B.cdp.wait('document.querySelector("#sync-panel")?.getAttribute("aria-hidden") === "false" && !!document.querySelector(".sync-panel .sync-card")', 10000, '手机窗口打开同步面板');
    const panelRect = await B.cdp.ev(`(()=>{const r=document.querySelector('#sync-panel').getBoundingClientRect();return {left:Math.round(r.left),right:Math.round(r.right),top:Math.round(r.top),bottom:Math.round(r.bottom),inner:[innerWidth,innerHeight],sw:document.querySelector('#sync-panel').scrollWidth,cw:document.querySelector('#sync-panel').clientWidth};})()`);
    assert.ok(panelRect.left >= 0 && panelRect.right <= 390 && panelRect.top >= 0 && panelRect.bottom <= 844 && panelRect.sw <= panelRect.cw + 1, 'sync panel fits mobile viewport: ' + N(panelRect));
    await sleep(350);
    await B.cdp.screenshot('sync-mobile-panel');
    stage('390×844 窄屏：底部七项导航、单栏列表/详情、返回与同步面板均无横向溢出');
    // Close modal, then test native pause handler erases UI and locks backend.
    await B.cdp.click('[data-sync-action="close"]');
    await B.cdp.wait('document.querySelector("#sync-panel")?.getAttribute("aria-hidden") === "true"', 5000);
    const lockResult = await B.cdp.ev(`window.__keynestAndroidLock()`);
    await sleep(250);
    assert.equal(await B.cdp.ev('document.body.innerText.includes("phone@example.test")'), false);
    assert.equal(await B.cdp.ev('!!document.querySelector("#unlock-password")'), true);
    assert.equal(await B.cdp.ev(`window.__TAURI__.core.invoke('sync_entries').then(()=>false).catch(()=>true)`), true, 'locked vault rejects entry read');
    stage('暂停锁定钩子清除界面中的账户并使后端拒绝后续读取');

    for (const app of apps) assert.deepEqual(app.cdp.errors, [], `${app.name} browser errors: ${app.cdp.errors.join(' | ')}`);
    process.stdout.write(`RESULT ${passedStages} sync-ui acceptance phases passed against ${exe}\n`);
  } finally {
    for (const app of apps) { try { if (app.child.exitCode === null) app.child.kill(); } catch {} }
    await sleep(350);
  }
}
main().catch(e => { process.stderr.write('FAIL ' + e.stack + '\n'); process.exitCode = 1; });
