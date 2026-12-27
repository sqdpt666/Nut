# 牢坚果 0.5.0 发布说明：访问设置新增「免密模式」

> 历史版本说明（保留原文）：当前交付为 [牢坚果 0.6.0](RELEASE_NOTES_0.6.0.md)，在免密模式基础上新增解锁与账户密码提示，schema 6 / keynest-sync/6。本页 0.5.0 产物链接、schema 5 / keynest-sync/5 与测试数字仅作历史记录；当前 dist 只保留 0.6.0。

发布日期：2026-12-25。适用对象：**完全可信、安全、由本人独占的设备**。这是用户手动启用的第三种、非默认验证模式；0.4.0 的默认「进入应用时验证」和可选的「每次查看时验证」保持原语义。

## 功能与使用

位置：「访问设置」→「验证模式」→「免密模式」。需填写当前主密码并点击「应用验证模式」。该选项以橙色警示标记“仅适合可信、安全环境”，并明确告知本机会明文保存随机免密凭证。

启用后：

- 保存设置成功后，无需再次输入密码或逐项验证，立即自动进入完整的账户管理。
- 冷启动、退出进程后重启：直接进入账户管理；不出现 `#unlock-password` 解锁表单，不出现逐项验证弹窗。
- 查看两个账户、主动显示密码、切换账户、打开任务详情、查看笔记正文/参考网址全部直接可用；后端读取返回完整数据，无每记录查看令牌/15分钟限制。默认密码仍遮挡，点「查看密码」立即显示。
- 自动失焦锁定或 Android `onPause` 仍立即清空界面、工作区 DOM、草稿、内存会话和监听；回到前台/可见时由本机凭证静默恢复并重新启动同步监听，不显示密码或逐项验证界面。
- 主动点击侧栏「立即锁定」是明确的临时锁定：显示访问密码表单，本次要输入密码解锁，旧访问密码按轮换结果失效；重启应用后仍按已保存的免密模式自动进入。
- 在免密模式内修改主密码或轮换/移除访问密码：独立密码槽正常更新，`localUnlock` 槽保持封装同一随机 Vault Key；访问密码变更导致的后端锁定由前端自动静默恢复。
- 输入主密码后可随时切换回「进入应用时验证」或「每次查看时验证」。退出免密模式会原子重写并移除 `localUnlock` 槽，同时清除设备偏好中的 `passwordlessToken`、锁定与清授权；后端 `unlock_passwordless` 在非 `none` 模式直接拒绝。

## 加密设计与安全边界

### 做了什么

1. 启用时用系统安全随机源生成独立 **32 字节本机 token**，Base64 后只保存在本机应用配置 `preferences.json` 的 `passwordlessToken`；同时 `verificationMode="none"`，均为设备本机、从不进入同步快照。
2. 随机 token 经域分离 `SHA-256("keynest-local-unlock-v1\0" || token)` 派生 KEK；用新随机 96 位 nonce 和 AES-256-GCM（附加认证数据绑定域与 nonce）封装现有随机 Vault Key，得到独立 `localUnlock { nonce, wrappedKey }` 槽，写回保险库信封。每次重新签发都生成新 token、新 nonce 重封同一 Vault Key，不重新加密账户/任务/笔记数据。
3. 启动/恢复时后端 `unlock_passwordless` 读取本机 token，解开该槽得到 Vault Key，再走与密码解锁相同的保险库 payload AES-256-GCM 解密、结构和数据校验。错误 token、损坏槽、缺失 token 或旧 schema 均安全失败，不返回账户数据；回退到访问密码表单，已进入后可在访问设置对当前选中的「免密模式」再次点击应用以重新签发本机 token/槽。
4. Vault Key、token 槽包装不进入前端；渲染进程只拿正常解锁后的数据。停用清除槽使用正常 `.new`→`.bak`→正式文件的原子回滚更新；保存偏好失败时后端尝试恢复原槽，避免两处状态不一致。
5. 免密模式不会把 vault payload 改成明文，也不自动删除或加密 `.materials` 中普通副本。 `.bak` 是上一次正常重写时的加密信封，不包含明文 token。

### 用户必须知道的风险

- **本机 token 是 bearer credential，明文存于当前系统账户的应用配置目录。** 能读取该目录、以你的 Windows/Android 用户身份运行程序、使用已解锁系统会话或取得设备文件的人，可以解开保险库。保险库密文仍在，但自动解锁钥匙也在这台设备上，因此它对本地窃取/恶意软件不提供比“进入应用时验证”更强的保护，反而显式降低门禁。
- 这是用户主动选择、用于可信安全环境的便利功能；**不要在共用电脑、共用系统账户、可能被他人翻看或设备易丢失的环境启用**。运行期间账户密码仍默认遮挡，但任何操作界面的人都能点显示。应用锁屏/暂停清除只能减少后台残留明文，不能防已控制 OS 的攻击者。
- 本机 token 不参与设备同步，也不会通过配对请求/同步快照传输；其他设备仍按各自模式要求密码。若把保险库复制去另一台没有该本机 token 的设备，自动解锁失败并回退密码。
- 忘记密码但仍在免密模式可进入数据、导出或重置？本版本没有密码找回/重设后门；关闭免密或修改安全设置仍需当前主密码。可备份数据后重新建库，或保留本机凭证在可信设备继续使用。Token 丢失/损坏时只能用既有密码进入，然后用主密码重新应用模式签发新凭证。

![免密模式选项与警告](screenshots/v05-access-passwordless-option.png)

## 数据与版本兼容

- 应用版本 `0.5.0`；Windows/Android 包装版本同步；Android `versionName 0.5.0`、`versionCode 5000`。
- 保险库 **schema 5**：在 0.4 的 schema 4 信封上添加可选 `localUnlock` 字段。普通 entry/view 模式默认不创建该槽。真实 schema 4 信封（无 `localUnlock`）用有效密码验证后原子迁移到 schema 5，保留账户、任务、笔记、规律、同步元数据；v1/v2/v3 继续可迁移。
- 同步协议 **`keynest-sync/5`**，与 0.4 的 `keynest-sync/4` 不兼容；所有同步设备请一起升级。免密 token 和槽纯本机，不参与同步。
- 旧客户端拒绝 schema 5，升级前备份保险库和旧安装包；应用标识/可执行文件名/签名密钥保持，Android 可用同签覆盖升级。
- 若应用从无保险库状态创建全新保险库，会清除遗留的 `none` 偏好并回到默认 entry，不会把旧 vault 的本机 token 错配给新库。

## 验证与证据

自动化只用虚构数据。以下为最终0.5.0构建与本轮验证结果，dist哈希已逐项复算。

| 验证 | 结果 |
| --- | --- |
| `cargo fmt --all -- --check` | 通过 |
| `cargo test --release --lib -- --test-threads=1` | **33 passed, 0 failed**：生成器9 + 同步9 + 保险库15 |
| 保险库新增单测 `local_unlock_slot_is_encrypted_random_device_only_revocable_and_survives_password_changes` | 32字节token随机启用/再次启用新nonce重封；密文无明文token；错误token拒绝；正常写入新账户、改主密码后仍自动解锁；移除槽后token失效但访问密码仍能解锁账户 |
| 保险库新增单测 `actual_v4_envelope_without_local_slot_migrates_to_v5` | 真实 schema4信封无localUnlock，经访问密码解锁后升级schema5，localUnlock保持无，账户与记住规律保留 |
| 原迁移/并发/恢复/资料/同步/生成器测试 | 全部保留并通过（v1/v2/v3→当前，错密码/损坏，冲突副本，仅名称同步等） |
| `node tools/v05-e2e.mjs`（最终 debug，真实 WebView2） | **10 阶段通过**，见下 |
| `node tools/v04-e2e.mjs`（最终 debug） | **17 阶段通过**；两种原验证模式、侧栏、生成器无回归 |
| `node tools/e2e.mjs`（最终 debug/release） | **17 阶段通过**；默认密码库/双密码/失焦锁定回归，最终 release 实测通过 |
| `node tools/work-e2e.mjs`（最终 debug） | **13 阶段通过** |
| `node tools/sync-e2e.mjs`（最终 debug） | **9 阶段通过**；协议5两窗口同步正常 |
| Windows release + NSIS | 最终构建成功：`牢坚果_0.5.0_x64-setup.exe`（约4.00 MiB）；PE版本资源实测 ProductName/FileDescription `牢坚果`、ProductVersion/FileVersion `0.5.0`；原17阶段E2E对最终release可执行文件通过 |
| Android arm64 release | `tauri android build` 成功；aapt2实测 package `com.keynest.passwordvault`、versionCode `5000`、versionName `0.5.0`、minSdk24、targetSdk37、native-code `arm64-v8a`、application-label `牢坚果`；apksigner v2=true/v3=true、同签原证书SHA-256 `ee09…ca85`；zipalign `-P16` Verification successful；classes.dex含`__keynestAndroidLock`与`onWebViewCreate`，libkeynest.so未压缩存储；.idsig与旧版dist不保留 |

### v05 真实 WebView2 十阶段

1. 默认新建后仍为 entry 行为、重启出现解锁表单；准备两个账户、含秘密详情任务、含私密正文/参考网址笔记。
2. 访问设置实际渲染三种单选项 entry/view/none，默认entry选中；免密标签包含“可信、安全环境”“明文保存”“仍可关闭”警告。错误主密码被拒绝且模式仍entry；正确主密码选none保存后无密码表单自动进入账户页。`bootstrap` mode none/unlocked=true；隔离prefs的`verificationMode=none`、`passwordlessToken`解码32字节；保险库信封schema5、localUnlock nonce12字节/wrappedKey48字节，密文不含明文token/账户密码。
3. 账户页直接显示私密备注、密码默认遮挡，点查看直接显明文无验证弹窗；切第二账户直接显示。任务看板打开任务详情直接含TASK-V05秘密；笔记列表预览直接含正文、打开详情正文/网址可见；`work_get`/`sync_entries`返回完整详情与密码。
4. 调用真实Android暂停钩子触发自动锁定：立即清空DOM为loading且页面无秘密字符串；后端bootstrap locked；派发visibilitychange模拟回到前台，实际`unlock_passwordless`经pending lock后静默恢复账户页，无解锁/逐项验证，后端unlocked=true。
5. 真正kill进程，以同vault/隔离prefs新进程启动：直接到账户页2条、无`#unlock-password`，后端mode none/unlocked=true，work_get仍完整含任务秘密。
6. 真正调用桌面窗口 `minimize()`：失焦自动锁定并清除明文DOM，后端unlocked=false且页面无秘密；等约半秒仍保持锁定（不会在后台偷偷自动解锁）。实际调用 `unminimize()` 恢复窗口焦点后，后端自动静默恢复且DOM显示2账户无密码表单。此阶段实际发现并修复了“恢复焦点瞬间迟到的锁定事件与自动解锁回应竞争”的前端竞态（epoch失效旧回应、仅在前台且取得焦点时重试），最终通过。
7. 免密下打开访问设置，输入主密码与新的访问密码保存；后端set_access锁定，前端通过本机token自动恢复账户页无密码。主动点立即锁定则出现`#unlock-password`，旧ACCESS报访问密码不正确，NEW_ACCESS登录成功；证明凭证轮换保留槽并正常可用。
8. 自动解锁状态进访问设置填主密码选entry保存：回解锁表单且无vault页，bootstrap entry/unlocked=false，prefs mode entry且token=null，信封schema5无localUnlock；直接invoke unlock_passwordless被拒“当前未启用免密模式”，NEW_ACCESS解锁得到2账户。
9. 重新授权none并自动进入；kill进程后把prefs本机token替换成另一个合法Base64的32字节错误值；新进程启动自动解锁安全失败，界面`#auth-error`包含免密自动解锁失败/失效/请使用访问密码，无秘密数据，bootstrap locked、prefs仍none；NEW_ACCESS密码回退成功，后端返回完整任务秘密且无逐项弹窗。打开访问设置确认badge/单选none，再填主密码点击应用（同none允许重签）；新token不同于错误值与先前好值，保险库localUnlock存在且不含新token明文，自动静默恢复。
10. 再次真正kill并以同vault/prefs启动新进程：直接账户页2条无密码表单，后端none/unlocked=true，work_get完整含任务秘密；浏览器异常列表为空。

**自动化边界**：v05用debug-only的`KEYNEST_E2E_PREFERENCES_PATH`隔离测试偏好/本机token，release始终使用真实应用配置目录。后台恢复用桌面WebView2中调用真实Android暂停钩子/派发visibilitychange验证；未在Android真机验证原生onPause、真实触控/厂商后台限制。原生rfd文件选择器仍未人工自动化。

## 交付与校验值

| 文件 | 字节数 | SHA-256 |
| --- | ---: | --- |
| `dist/keynest.exe` | 9,447,424 | `19a7faa1b7331e3665e48ad6759c7595b8e472880e8d079240533f72648d6358` |
| `dist/牢坚果_0.5.0_x64-setup.exe` | 4,190,179 | `e0607c3c93ce9f69ad3124fe5bb6661d2ba8694c20169831ad266360a99701c6` |
| `dist/牢坚果_0.5.0_android-arm64.apk` | 10,388,010 | `f0c177014b234c6d2750c43d9dd3c6e0b01266b19bb097fea26fc117c8cf9635` |

`dist/SHA256SUMS.txt`由三个最终文件真实计算并逐项复算。旧0.4产物不保留在dist。APK使用原`.android-signing/keynest-release.p12`（alias `keynest`）签名，v2/v3校验与证书SHA-256 `ee09a7941e04329d3b848bdd7f7988be80456c53b2b6d0012da87488af29ca85`保持；aapt2核对label牢坚果、versionName0.5.0/versionCode5000/arm64。

## 限制

- **Android真机/模拟器未运行**；触控、扫描、原生暂停实际回调、系统安全区、厂商后台策略仍待硬件走查。没有硬件级安全存储/生物识别；本机token为明文bearer，不是Keystore/DPAPI硬件封装（若需更强本地保护请使用entry/view并保留密码）。
- 无独立第三方审计；`.materials`文件和映射原件不额外加密；后台自动恢复只在回到前台触发，若系统杀进程则下次冷启动重新用本机token解锁，仍无需密码但同样依赖本机明文token。
- Windows安装器未Authenticode签名，APK本地自签仅arm64；同步两端需0.5.0；不提供后台常驻/公网穿透/共享。
- `cargo check`存在历史遗留未使用代码警告，不影响最终构建和测试。

## 复现

Windows：`npx @tauri-apps/cli@2.13.1 build --bundles nsis`；Android：按README设置JDK25/Android SDK/NDK27.2.12479018/aarch64 Rust后`npx @tauri-apps/cli@2.13.1 android build --apk --target aarch64 --ci`，用build-tools37 zipalign与apksigner及本地原密钥签名。验收：`node tools/v05-e2e.mjs`及原`e2e.mjs`/`work-e2e.mjs`/`sync-e2e.mjs`/`v04-e2e.mjs`。详细算法与操作说明见[README](../README.md)。
