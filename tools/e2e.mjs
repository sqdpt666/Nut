// Real Keynest desktop acceptance test, driving the embedded WebView2 through CDP.
// Uses ONLY fictional data. Clipboard/URL calls are instrumented with transport
// stubs so the test does not overwrite the user's clipboard or open a browser.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '..');
const exe = process.env.KEYNEST_E2E_EXE || resolve(root, 'target/debug/keynest.exe');
const port = 9341;
const out = resolve(root, '.test-results');
const shots = resolve(root, '.screenshots');
mkdirSync(out,{recursive:true}); mkdirSync(shots,{recursive:true});
const vault = resolve(out,'e2e-虚构验收.kv');
const MASTER='Synthetic master 7 * quiet', ACCESS='Synthetic access 9!';
const UPDATED_MASTER='Replaced synthetic master 12 *', NEW_ACCESS='Rotated synthetic access 81!';
const FINAL_MASTER='Final synthetic master 13 *';
const ORIGINAL='DemoPass-original-123!';
let active=null, cdp=null, stages=0;
const errors=[];

const sleep=ms=>new Promise(r=>setTimeout(r,ms));
class CDP {
  constructor(url){this.url=url; this.id=0; this.pending=new Map(); this.ws=null;}
  async connect(){
    this.ws=new WebSocket(this.url);
    await new Promise((ok,bad)=>{this.ws.addEventListener('open',ok,{once:true});this.ws.addEventListener('error',()=>bad(new Error('CDP socket failed')),{once:true});});
    this.ws.addEventListener('message',ev=>{
      const m=JSON.parse(String(ev.data));
      if(m.id){const p=this.pending.get(m.id);this.pending.delete(m.id);if(m.error)p.reject(new Error(m.error.message));else p.resolve(m.result);}
      else if(m.method==='Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
      else if(m.method==='Log.entryAdded' && m.params.entry.level==='error') errors.push(`${m.params.entry.text} (${m.params.entry.url||''})`);
    });
    for(const method of ['Runtime.enable','Log.enable','Page.enable']) await this.send(method);
  }
  send(method,params={}){return new Promise((resolve,reject)=>{const id=++this.id;this.pending.set(id,{resolve,reject});this.ws.send(JSON.stringify({id,method,params}));});}
  async evaluate(expression){
    const r=await this.send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true,userGesture:true});
    if(r.exceptionDetails) throw new Error(`Browser expression failed: ${r.exceptionDetails.exception?.description||r.exceptionDetails.text}`);
    return r.result.value;
  }
  async screenshot(name){const r=await this.send('Page.captureScreenshot',{format:'png',fromSurface:true});writeFileSync(resolve(shots,name+'.png'),Buffer.from(r.data,'base64'));}
}

async function attachPage(){
  for(let i=0;i<160;i++){
    try{
      const list=await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page=list.find(p=>p.type==='page' && p.webSocketDebuggerUrl);
      if(page){const client=new CDP(page.webSocketDebuggerUrl);await client.connect();return client;}
    }catch{}
    await sleep(150);
  }
  throw new Error('Desktop WebView2 debugging endpoint did not appear');
}
async function launch(fresh){
  if(fresh){for(const suffix of ['','.bak','.new','.damaged']){try{rmSync(vault+suffix,{force:true});}catch{}}}
  const child=spawn(exe,['--vault',vault],{cwd:root,env:{...process.env,WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:`--remote-debugging-port=${port}`},stdio:'ignore'});
  active={child}; cdp=await attachPage();
  await wait('document.readyState === "complete"');
}
async function stop(){
  if(!active?.child)return;
  const c=active.child;
  if(c.exitCode===null){const ended=new Promise(r=>c.once('exit',r));c.kill();await Promise.race([ended,sleep(3000)]);}
  active=null; cdp=null; await sleep(600);
}
async function phase(title,fn){const before=stages;try{await fn();stages++;process.stdout.write(`PASS ${title}\n`);}catch(e){process.stderr.write(`FAIL ${title}: ${e.message}\n`);throw e;}}
const N=JSON.stringify;
async function ev(expr){return await cdp.evaluate(expr);}
async function wait(expr,timeout=12000,label=expr){
  const until=Date.now()+timeout;
  while(Date.now()<until){try{if(await ev(`Boolean(${expr})`))return;}catch{}await sleep(90);}
  let detail='';try{detail=(await ev('document.body?.innerText?.slice(0,520) || ""')).replace(/\s+/g,' ');}catch{}
  throw new Error(`等待超时：${label}；页面：${detail}`);
}
const exists=sel=>wait(`document.querySelector(${N(sel)})` ,9000,`element ${sel}`);
const absent=sel=>wait(`!document.querySelector(${N(sel)})`,9000,`removed ${sel}`);
async function text(sel){return await ev(`document.querySelector(${N(sel)})?.innerText?.trim() ?? null`);}
async function value(sel){return await ev(`document.querySelector(${N(sel)})?.value ?? null`);}
async function count(sel){return await ev(`document.querySelectorAll(${N(sel)}).length`);}
async function body(){return (await ev('document.body.innerText')).replace(/\s+/g,' ');}
async function hasText(s){return (await body()).includes(s);}
async function click(sel){return await ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing ${sel}');if(e.disabled)throw new Error('disabled ${sel}');e.click();return true;})()`);}
async function fill(sel,val,event='input'){
  await ev(`(()=>{const e=document.querySelector(${N(sel)});if(!e)throw new Error('missing field ${sel}');const set=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),'value')?.set;if(set)set.call(e,${N(val)});else e.value=${N(val)};e.dispatchEvent(new Event(${N(event)},{bubbles:true}));e.focus();return true;})()`);
}
async function clickText(action,content){
  return await ev(`(()=>{const e=[...document.querySelectorAll('[data-action=${action}]')].find(x=>x.innerText.includes(${N(content)}));if(!e)throw new Error('missing action text');e.click();return true;})()`);
}
async function shot(name){await sleep(260);await cdp.screenshot(name);}

async function unlock(password){
  await fill('#unlock-password',password);
  await click('#auth-form button[type=submit]');
}
async function toVaultUnlocked(){await wait(`!!document.querySelector('.shell')`,18000,'进入保险库');}
async function firstAccountToView(){
  await ev(`(()=>{const c=document.querySelector('.card');if(!c)throw new Error('no card');c.click();return true;})()`);
  await wait(`!!document.querySelector('#saved-password')`,9000,'账户详情');
}
function syntheticShape(p){return {len:Array.from(p).length, upper:/[A-Z]/.test(p), lower:/[a-z]/.test(p), digit:/\d/.test(p), symbol:/[!@#$%^&*()\-_=+\[\],.?\/]/.test(p)};}

async function run(){
  if(!existsSync(exe))throw new Error(`executable not found: ${exe}`);
  // A stale app from our previous manual probe uses a different port but the same app id.
  await launch(true);
  let lastRandom;

  await phase('启动界面、空表单校验与创建独立双密码保险库',async()=>{
    await exists('#setup-password');
    assert.match(await ev('document.title'),/牢坚果/);
    assert.equal(await hasText('创建你的保险库'),true);
    await shot('01-create-vault');
    const authLayout=await ev(`(()=>{const f=document.querySelector('.auth-frame');return {scroll:f.scrollHeight,client:f.clientHeight,width:innerWidth,height:innerHeight};})()`);
    assert.ok(authLayout.scroll<=authLayout.client+1,`创建页在默认窗口不应溢出：${N(authLayout)}`);
    await click('#auth-form button[type=submit]');
    await wait(`document.querySelector('#auth-error')?.innerText.includes('请输入密码')`,4000,'空密码校验');
    for(const [id,v] of [['setup-password',MASTER],['setup-master-confirm',MASTER],['setup-access',ACCESS],['setup-access-confirm',ACCESS]])await fill('#'+id,v);
    if(process.env.E2E_DEBUG)process.stdout.write('DEBUG before submit '+JSON.stringify(await ev(`(()=>{const ids=['setup-password','setup-master-confirm','setup-access','setup-access-confirm'];return {values:ids.map(x=>[x,document.getElementById(x)?.value?.length]),disabled:document.querySelector('#auth-form button[type=submit]').disabled,active:document.activeElement?.id,error:document.querySelector('#auth-error')?.innerText,busy:document.querySelector('#app').getAttribute('aria-busy')};})()`))+'\n');
    await click('#auth-form button[type=submit]');
    if(process.env.E2E_DEBUG){await sleep(900);process.stdout.write('DEBUG after submit '+JSON.stringify(await ev(`({text:document.body.innerText.slice(-430),disabled:document.querySelector('#auth-form button[type=submit]')?.disabled,busy:document.querySelector('#app').getAttribute('aria-busy'),overlay:document.querySelector('#overlay-root').innerHTML.length})`))+' errors='+JSON.stringify(errors)+'\n');}
    await toVaultUnlocked();
    assert.equal(await hasText('你的密码，各得其所。'),true);
    assert.equal(await text('.nav-item.current .nav-count'),'0');
    assert.equal(await count('#setup-password'),0);
    await shot('02-vault-empty');
    assert.equal(errors.length,0,`浏览器错误：${errors.join(' | ')}`);
  });

  await phase('新建账户并保存账户、密码、网址、备注四个字段',async()=>{
    await click('.list-top [data-action="new-entry"]');
    await exists('#entry-form');
    await fill('#edit-account','demo@example.test');
    await fill('#edit-password',ORIGINAL);
    await fill('#edit-url','https://github.com/login');
    await fill('#edit-notes','恢复邮箱：demo@example.test\n备注第二行：仅用于虚构验收');
    await click('#entry-form [data-action="save-entry"]');
    await wait(`document.querySelectorAll('.card').length === 1 && !!document.querySelector('#saved-password')`,14000,'保存并打开详情');
    assert.equal(await text('.record-title'),'demo@example.test');
    assert.equal(await value('#saved-password'),null);
    assert.equal(await text('#saved-password'),'•'.repeat(12));
    assert.equal((await body()).includes(ORIGINAL),false,'查看账户时密码应默认遮挡');
    assert.equal(await hasText('恢复邮箱：demo@example.test'),true);
    assert.equal(await hasText('备注第二行：仅用于虚构验收'),true);
    assert.equal(await ev(`document.querySelector('.record-link')?.dataset.href`),'https://github.com/login');
    assert.equal(await count('.secret-card.hide-secret'),1);
    await shot('03-account-masked');
  });

  await phase('查看密码、再次隐藏与复制数值的调用路径',async()=>{
    await click('[data-action="reveal-password"]');
    await wait(`document.querySelector('#saved-password')?.textContent === ${N(ORIGINAL)}`,5000,'明文仅在点击查看后出现');
    assert.equal(await count('.secret-card.hide-secret'),0);
    const bridge=await ev(`(()=>{const c=window.__TAURI__?.clipboardManager;return {kind:typeof c?.writeText,writable:Object.getOwnPropertyDescriptor(c||{},'writeText')?.writable};})()`);
    assert.equal(bridge.kind,'function','clipboardManager.writeText 未暴露');
    // Instrument only the JS transport; never change the user's real clipboard.
    await ev(`(()=>{window.__clipboardSaved=window.__TAURI__.clipboardManager.writeText;window.__clipboardCalls=[];window.__TAURI__.clipboardManager.writeText=async v=>{window.__clipboardCalls.push(v);};return true;})()`);
    await click('[data-action="copy-entry-password"]');
    await wait(`window.__clipboardCalls?.length === 1`,5000,'复制调用');
    assert.equal(await ev('window.__clipboardCalls[0]'),ORIGINAL);
    await ev(`window.__TAURI__.clipboardManager.writeText=window.__clipboardSaved;delete window.__clipboardSaved;true`);
    await click('[data-action="reveal-password"]');
    await wait(`!!document.querySelector('.secret-card.hide-secret')`,4000,'再次隐藏密码');
    assert.equal(await text('#saved-password'),'•'.repeat(12));
  });

  await phase('账户网址使用安全校验后的浏览器打开接口（传输桩）',async()=>{
    const kind=await ev(`typeof window.__TAURI__?.opener?.openUrl`);
    if(kind==='function'){
      await ev(`(()=>{window.__openSaved=window.__TAURI__.opener.openUrl;window.__opened=[];window.__TAURI__.opener.openUrl=async u=>{window.__opened.push(u);};return true;})()`);
      await click('.record-link[data-action="open-site"]');
      await wait(`window.__opened?.length === 1`,5000,'打开网址调用');
      assert.equal(await ev('window.__opened[0]'),'https://github.com/login');
      await ev(`window.__TAURI__.opener.openUrl=window.__openSaved;delete window.__openSaved;true`);
    }else{
      console.log('INFO opener global not exposed, keeping UI fallback path');
    }
  });

  await phase('从账户详情启动规律生成器并预览固定前缀与网址组合',async()=>{
    await click('.secret-below [data-action="generate-for-edit"]');
    await exists('.generator-panel #new-pattern-prefix');
    assert.equal(await ev(`document.querySelector('#edit-password').type`),'password','生成器打开时编辑框中原密码仍应遮挡');
    await wait(`document.querySelector('#generator-result')?.textContent && !document.querySelector('#generator-result').textContent.startsWith('正在生成')`,7000,'规律密码预览');
    assert.equal(await text('.gen-tab.active'),'按规律生成');
    await fill('#new-pattern-prefix','Nest-');
    await wait(`document.querySelector('#generator-result')?.textContent === 'Nest-github!'`,7000,'Nest- + github.com主名 + !');
    assert.equal(await hasText('github'),true);
    assert.match(await text('#pattern-explain'),/Nest-github!/);
    assert.equal(await text('.gen-strength .strength-tag'),'模式密码');
    await shot('04-pattern-generator');
    await click('.generator-panel [data-action="fill-generated"]');
    await wait(`!document.querySelector('.generator-panel') && document.querySelector('#edit-password')?.value === 'Nest-github!'`,9000,'将规律密码填入编辑框');
    assert.equal(await ev(`document.querySelector('#entry-form [data-action="save-entry"]').disabled`),false,'填入新密码后应可保存');
    await click('#entry-form [data-action="save-entry"]');
    await wait(`!document.querySelector('#entry-form') && !!document.querySelector('.secret-card.hide-secret')`,14000,'保存新密码后返回详情');
    assert.equal(await (await body()).includes('Nest-github!'),false,'保存后密码重新遮挡');
    await click('[data-action="reveal-password"]');
    await wait(`document.querySelector('#saved-password')?.textContent === 'Nest-github!'`,5000,'新规律密码生效');
    await click('[data-action="reveal-password"]');
  });

  await phase('从账户详情启动随机强密码生成器、调整长度并重新生成',async()=>{
    await click('.secret-below [data-action="generate-for-edit"]');
    await exists('.generator-panel');
    await click('.gen-tab[data-tab="random"]');
    await wait(`document.querySelector('.gen-tab.active')?.dataset.tab==='random' && document.querySelector('#generator-result')?.textContent.length===20`,7000,'随机密码预览长度');
    const first=await text('#generator-result'); const shape=syntheticShape(first);
    assert.deepEqual(shape,{len:20,upper:true,lower:true,digit:true,symbol:true});
    assert.equal(await text('.gen-strength .strength-tag'),'较强');
    await click('[data-action="regenerate-password"]');
    await wait(`document.querySelector('#generator-result')?.textContent.length===20 && document.querySelector('#generator-result').textContent !== ${N(first)}`,7000,'重新生成不同的随机密码');
    await fill('#random-length','12','change');
    await wait(`document.querySelector('#generator-result')?.textContent.length===12`,7000,'调整密码长度为12');
    const strong=await text('#generator-result'); assert.equal(Array.from(strong).length,12);
    await shot('05-random-generator');
    await click('.generator-panel [data-action="fill-generated"]');
    await wait(`!document.querySelector('.generator-panel') && document.querySelector('#edit-password')?.value === ${N(strong)}`,7000,'随机密码填入编辑框');
    await click('#entry-form [data-action="save-entry"]');
    await wait(`!document.querySelector('#entry-form') && !!document.querySelector('.secret-card.hide-secret')`,14000,'随机密码保存生效');
    await click('[data-action="reveal-password"]');
    await wait(`document.querySelector('#saved-password')?.textContent === ${N(strong)}`,5000,'保存后的随机密码匹配');
    lastRandom=strong;
    await click('[data-action="reveal-password"]');
  });

  await phase('第二个账户、搜索筛选与空结果状态',async()=>{
    await click('.list-top [data-action="new-entry"]');
    await exists('#entry-form');
    await fill('#edit-account','团队 GitLab');
    await fill('#edit-url','https://gitlab.example.com/team');
    await fill('#edit-notes','虚构团队协作账户');
    await click('#entry-form [data-action="quick-random"]');
    await wait(`document.querySelector('#edit-password')?.value.length === 20`,7000,'快捷随机生成');
    assert.equal(syntheticShape(await value('#edit-password')).len,20);
    await click('#entry-form [data-action="save-entry"]');
    await wait(`document.querySelectorAll('.card').length===2 && !!document.querySelector('#saved-password')`,14000,'第二个账户保存');
    assert.equal(await text('.record-title'),'团队 GitLab');
    await fill('#search','gitlab');
    await wait(`document.querySelectorAll('.card').length===1 && document.querySelector('.card').innerText.includes('团队 GitLab')`,5000,'搜索网址');
    await fill('#search','no-such-account-xyz');
    await wait(`!!document.querySelector('.list-empty') && document.querySelector('.list-empty').innerText.includes('没有找到')`,5000,'空搜索结果');
    await click('.list-empty [data-action="clear-search"]');
    await wait(`document.querySelectorAll('.card').length===2`,5000,'清空搜索');
  });

  await phase('编辑账户名、网址与备注并保存',async()=>{
    await firstAccountToView();
    await click('[data-action="edit-entry"]');
    await exists('#edit-account');
    await fill('#edit-account','demo+updated@example.test');
    await fill('#edit-url','https://docs.github.com/en/get-started');
    await fill('#edit-notes','已更新的虚构备注\nhttps://example.test/recovery');
    assert.equal(await ev(`document.querySelector('#entry-form [data-action="save-entry"]').disabled`),false,'修改后保存按钮启用');
    await click('#entry-form [data-action="save-entry"]');
    await wait(`!document.querySelector('#entry-form') && document.querySelector('.record-title')?.textContent === 'demo+updated@example.test'`,14000,'修改保存并回显');
    assert.equal(await ev(`document.querySelector('.record-link')?.dataset.href`),'https://docs.github.com/en/get-started');
    assert.equal(await hasText('已更新的虚构备注'),true);
    assert.equal(await count('.card'),2);
    assert.equal(await (await text('.list-pane')).includes('demo+updated@example.test'),true);
  });

  await phase('删除确认、取消删除与确认删除',async()=>{
    await ev(`(()=>{const c=[...document.querySelectorAll('.card')].find(x=>x.innerText.includes('团队 GitLab'));if(!c)throw new Error('missing second card');c.click();return true;})()`);
    await wait(`document.querySelector('.record-title')?.textContent === '团队 GitLab'`,5000,'选择第二个账户');
    await click('[data-action="delete-entry"]');
    await exists('.dialog.warning');
    await shot('06-delete-confirm');
    assert.equal(await ev(`getComputedStyle(document.querySelector('.dialog.warning [data-action="confirm-delete"]')).backgroundColor`),'rgb(180, 62, 55)','确认删除应是清晰的危险操作按钮');
    await click('.dialog.warning [data-action="close-dialog"]');
    await absent('.dialog.warning');
    assert.equal(await count('.card'),2,'取消删除后仍保留');
    await click('[data-action="delete-entry"]');
    await exists('.dialog.warning');
    await click('.dialog.warning [data-action="confirm-delete"]');
    await wait(`!document.querySelector('.dialog.warning') && document.querySelectorAll('.card').length===1`,10000,'确认删除');
    await wait(`document.querySelector('.record-title')?.textContent === 'demo+updated@example.test'`,6000,'选中剩余账户');
    assert.equal((await text('.list-pane')).includes('团队 GitLab'),false);
  });

  await phase('手动锁定清除界面明文并拒绝后端账户命令',async()=>{
    await click('.sidebar [data-action="lock-vault"]');
    await exists('#unlock-password');
    assert.equal(await count('.shell'),0);
    const visible=await body();
    assert.equal(visible.includes('demo+updated@example.test'),false,'锁定时账户不可见');
    assert.equal(visible.includes(lastRandom),false,'锁定时密码不可见');
    const rejected=await ev(`(async()=>{try{await window.__TAURI__.core.invoke('create_entry',{entry:{account:'ShouldNotSave',password:'ShouldNotSave-123!',url:'',notes:''}});return 'accepted';}catch(e){return String(e);}})()`);
    assert.match(rejected,/已锁定/);
    // A wrong attempt should show feedback and leave the submit control usable.
    await unlock('wrong synthetic access');
    await wait(`document.querySelector('#auth-error')?.innerText.includes('访问密码不正确')`,6000,'错误密码提示');
    assert.equal(await ev(`document.querySelector('#auth-form button[type=submit]').disabled`),false,'错误后按钮可以再次提交');
    assert.equal(await count('.shell'),0);
    await unlock(ACCESS);
    await toVaultUnlocked();
    assert.equal(await count('.card'),1);
    await wait(`!!document.querySelector('#saved-password')`,9000,'重新解锁后选中账户详情');
    await click('[data-action="reveal-password"]');
    await wait(`document.querySelector('#saved-password')?.textContent === ${N(lastRandom)}`,5000,'解锁后已保存的随机密码仍在');
    await click('[data-action="reveal-password"]');
    await shot('07-unlocked-masked');
  });

  await phase('退出并重新启动桌面应用后，从磁盘解锁恢复加密数据',async()=>{
    await stop();
    assert.ok(statSync(vault).size>100,'加密文件应已写入磁盘');
    assert.equal(existsSync(vault+'.bak'),false);
    await launch(false);
    await exists('#unlock-password');
    assert.equal((await body()).includes('demo+updated@example.test'),false,'解锁前磁盘内容不会展示');
    await unlock(ACCESS);
    await toVaultUnlocked();
    assert.equal(await count('.card'),1);
    await firstAccountToView();
    await click('[data-action="reveal-password"]');
    await wait(`document.querySelector('#saved-password')?.textContent === ${N(lastRandom)}`,5000,'重启后解密得到同一密码');
    await click('[data-action="reveal-password"]');
  });

  await phase('验证原主密码并修改主密码，独立访问密码保持不变',async()=>{
    await click('.sidebar [data-action="open-access"]');
    await exists('#access-master');
    assert.match(await text('.dialog'),/当前已启用独立访问密码/);
    await shot('08-access-settings');
    await click('.dialog [data-action="change-master"]');
    await exists('#master-current');
    // Backend accepts only the original master; verify mismatch is caught locally.
    await fill('#master-current',MASTER); await fill('#master-next',UPDATED_MASTER); await fill('#master-confirm','not the same input');
    await click('.dialog button[type=submit]');
    await wait(`document.querySelector('.dialog .error-banner')?.innerText.includes('不一致')`,4000,'两次新主密码不一致提示');
    assert.equal(await count('.dialog'),1);
    await fill('#master-confirm',UPDATED_MASTER);
    await click('.dialog button[type=submit]');
    await wait(`!document.querySelector('.dialog')`,15000,'主密码更新成功并关闭对话框');
    assert.equal(await hasText('主密码已更新'),true);
    assert.equal(await count('.shell'),1,'仅修改主密码不会踢出当前会话');
  });

  await phase('用新主密码设置新的独立访问密码，系统要求重新解锁',async()=>{
    await click('.sidebar [data-action="open-access"]');
    await exists('#access-master');
    await fill('#access-master',UPDATED_MASTER);
    await fill('#access-next',NEW_ACCESS);
    await shot('09-access-rotate');
    await click('.dialog button[type=submit]');
    await wait(`!!document.querySelector('#unlock-password') && !document.querySelector('.shell')`,18000,'轮换访问密码后自动锁定');
    assert.equal((await body()).includes(lastRandom),false);
    await unlock(ACCESS);
    await wait(`document.querySelector('#auth-error')?.innerText.includes('访问密码不正确')`,6000,'旧访问密码失效');
    await unlock(NEW_ACCESS);
    await toVaultUnlocked();
    await wait(`!!document.querySelector('#saved-password')`,7000);
    await click('[data-action="reveal-password"]');
    await wait(`document.querySelector('#saved-password')?.textContent === ${N(lastRandom)}`,5000,'轮换后原数据可解密');
    await click('[data-action="reveal-password"]');
  });

  await phase('用主密码移除独立访问密码，恢复单密码解锁',async()=>{
    await click('.sidebar [data-action="open-access"]');
    await exists('#access-master');
    await fill('#access-master',UPDATED_MASTER);
    await click('#access-remove');
    await wait(`document.querySelector('#access-next').disabled`,3000,'取消独立访问后禁用新密码框');
    await shot('10-access-remove');
    await click('.dialog button[type=submit]');
    await wait(`!!document.querySelector('#unlock-password') && !document.querySelector('.shell')`,18000,'移除独立访问密码后自动锁定');
    assert.match(await body(),/若此前未设置独立的访问密码，请使用主密码/);
    await unlock(NEW_ACCESS);
    await wait(`document.querySelector('#auth-error')?.innerText.includes('访问密码不正确')`,6000,'旧独立访问密码失效');
    await unlock(UPDATED_MASTER);
    await toVaultUnlocked();
    assert.equal(await count('.card'),1);
    await click('.sidebar [data-action="open-access"]');
    await exists('#access-master');
    assert.match(await text('.dialog'),/当前未设置独立访问密码/);
    await shot('11-access-disabled');
    await click('.dialog [data-action="close-dialog"]');
    await absent('.dialog');
  });

  await phase('单密码模式下修改主密码后，旧密码失效、新密码可解锁',async()=>{
    await click('.sidebar [data-action="open-access"]');
    await exists('#access-master');
    await click('.dialog [data-action="change-master"]');
    await exists('#master-current');
    await fill('#master-current',UPDATED_MASTER);await fill('#master-next',FINAL_MASTER);await fill('#master-confirm',FINAL_MASTER);
    await click('.dialog button[type=submit]');
    await wait(`!document.querySelector('.dialog')`,15000,'单密码模式下更新主密码');
    await click('.sidebar [data-action="lock-vault"]');
    await exists('#unlock-password');
    await unlock(UPDATED_MASTER);
    await wait(`document.querySelector('#auth-error')?.innerText.includes('访问密码不正确')`,6000,'旧单密码失效');
    await unlock(FINAL_MASTER);
    await toVaultUnlocked();
    await wait(`!!document.querySelector('#saved-password')`,6000);
    await click('[data-action="reveal-password"]');
    await wait(`document.querySelector('#saved-password')?.textContent === ${N(lastRandom)}`,5000,'单密码轮换后数据仍可解密');
    await click('[data-action="reveal-password"]');
    await shot('12-final-vault');
  });

  await phase('最小化导致失去焦点时自动锁定，并从界面丢弃解密内容',async()=>{
    assert.equal(await ev(`typeof window.__TAURI__?.window?.getCurrentWindow`),'function','窗口 API 应可用于测试最小化');
    await ev(`window.__TAURI__.window.getCurrentWindow().minimize()`);
    await wait(`!!document.querySelector('#unlock-password') && !document.querySelector('.shell')`,7000,'失去焦点后自动锁定');
    const visible=await body();
    assert.equal(visible.includes('demo+updated@example.test'),false,'自动锁定后界面无账户');
    assert.equal(visible.includes(lastRandom),false,'自动锁定后界面无解密密码');
    assert.match(visible,/欢迎回来/);
    await ev(`window.__TAURI__.window.getCurrentWindow().unminimize()`);
  });

  await phase('无未处理的浏览器异常或控制台错误',async()=>{
    const unexpected=errors.filter(e=>!e.includes('favicon'));
    assert.deepEqual(unexpected,[],`浏览器异常：${unexpected.join(' | ')}`);
  });
  process.stdout.write(`RESULT ${stages} acceptance phases passed against ${exe}\n`);
}
run().catch(e=>{process.stderr.write(String(e.stack||e)+'\n');if(errors.length)process.stderr.write('Browser errors: '+errors.join(' | ')+'\n');process.exitCode=1;}).finally(async()=>{try{await stop();}catch{}});
