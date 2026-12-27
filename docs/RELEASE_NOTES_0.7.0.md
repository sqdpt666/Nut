# 牢坚果 0.7.0 发布说明

发布日期：2026-12-27（Asia/Shanghai）
版本：`0.7.0` · 保险库 schema **7** · 同步协议 `keynest-sync/6` · 桌面版 Windows x64

0.7.0 围绕四条需求交付：**各模块 UI/UX 优化**、**可设置默认展示页面（默认账户管理）**、**默认访问不需要密码且只需主动开启一个主密码**、**任务/笔记可作为桌面挂件**。

**桌面层级补充**：挂件不再一律置顶。默认「**贴在桌面**」（桌面层，会被普通窗口覆盖，点击不抬起）；可在设置中全局或点挂件标题栏按钮切换为「**置顶最上层**」（始终悬浮在其他窗口之上）。详见第四节；本交付物与哈希已包含该最终实现。

**文案精简补充（最终 UI 迭代）**：按“用 UI/UX 说明功能，而不是让用户读长说明”的方向，压缩创建/解锁/设置/侧栏/账户详情/任务与笔记工作区/生成器/挂件中的长段文字；层级取舍改用窗口叠加示意图 + 短标签，安全状态改用事实徽标，资料同步/副本语义改用短徽标，反馈改为单条短 Toast 与自动收起的成功提示。功能、接口、加密与权限模型未变。详见第五节。

![0.7 默认无需密码的一键创建页](screenshots/v07-01-create-passwordless.png)

## 一、交付物（dist）

| 文件 | 大小 | SHA-256 | 说明 |
| --- | --- | --- | --- |
| [keynest.exe](../dist/keynest.exe) | 9,692,672 字节 | `2b75da11eabaa01c26941f7c1045ca2574035a3b080b078a2592a1e64e3b312d` | Windows x64 免安装程序，需 WebView2 Runtime；内部文件名保持兼容；含桌面挂件层级与文案/UX 精简的最终构建 |
| [牢坚果_0.7.0_x64-setup.exe](../dist/牢坚果_0.7.0_x64-setup.exe) | 4,240,059 字节 | `2b3035cd883a1898e2150b98b28478868e7b79683c285b8a12fe52ecc72ee432` | Windows x64 当前用户 NSIS 安装包；未做 Authenticode 签名，SmartScreen 可能提示未知发布者 |
| [SHA256SUMS.txt](../dist/SHA256SUMS.txt) | 174 字节 | — | 以上两个实际文件的 SHA-256 |

> **Android**：0.7.0 未重新构建/签名 APK，也未在真机或模拟器验证；0.6.0 APK 不具备新界面、默认无密码/单主密码模型、schema 7 读取能力与桌面挂件。原 0.6 桌面安装包与 APK 已归档到 `target/release/archive-0.6/`，不随 0.7 `dist` 分发。桌面挂件本身为 Windows 专属功能。

## 二、默认无需密码；需要时一个主密码就够

### 新默认：无密码进入

- 打开应用不再要求密码：全新安装展示一页无任何密码输入的创建向导，点击「创建并进入保险库」直接进入账户管理。
- 新保险库 schema 7 只含一个 `localUnlock` 槽：32 字节系统随机设备凭证保存在本机 `preferences.json` 的 `passwordlessToken`，经 SHA-256 域分离派生 KEK，用 AES-256-GCM 包装随机 256 位 Vault Key；保险库载荷仍由 Vault Key 派生的密钥以 AES-256-GCM 加密。磁盘上没有密码槽、没有明文凭证。
- 启动、重启、自动锁定恢复、查看账户/任务/笔记均不需要密码，**没有独立访问密码，也没有每次查看时验证**。账户密码仍默认遮挡，需主动点击显示。

### 主动开启：一个主密码

- 入口：「侧栏保护状态卡 → 开启密码保护」或「设置 → 访问保护 → 开启密码保护」。弹窗只需填两次一致的主密码（8–128 字符），可同时填写一条选填的公开密码提示。
- 开启后信封只保留一个 Argon2id（64 MiB、3 次迭代）主密码槽；`localUnlock` 槽被移除，`preferences.json` 中 `passwordlessToken` 被清空。此后启动、重启、手动锁定或失焦自动锁定后只验证这一个主密码；解锁后所有模块直接可用，不再逐条询问密码。
- 修改主密码需验证当前主密码；保持同一 Vault Key，不重加密载荷；旧主密码提示清空。下次解锁使用新主密码。
- 关闭密码保护需验证当前主密码；移除主密钥槽与公开提示，签发全新随机本机凭证写入新的本机槽；立即恢复默认无需密码进入。可再次开启并设置新主密码。
- 旧的「每次查看时验证」「免密模式」「独立访问密码」「访问密码提示」「逐项查看令牌」界面、命令与数据结构已移除。错误主密码仍受限流：连续 3 次后等待 15 秒。
- 主密码提示为**明文信封元数据**，仅用于解锁前主动查看的回忆线索，不能解锁；后端拒绝包含完整主密码或与主密码雷同的提示；修改/关闭保护自动清空。

### 安全边界（必须知悉）

- 默认无密码的随机 bearer 凭证明文存于本机设置；能操作当前已登录系统账户或读取该设置的人可以直接打开全部内容。它适合个人可信设备，不防御本地文件窃取、共享系统账户或恶意软件。
- 无密码保险库没有主密码，**没有密码找回路径**；若 `preferences.json` 中凭证丢失且未开启保护，保险库文件无法解密。搬迁/备份请连同本机设置一起，或先开启主密码保护（开启后仅需保险库文件与主密码）。
- `.materials` 副本、系统剪贴板、解锁后的内存与界面仍不在强保护边界内，与历史版本一致。

## 三、默认展示页面

- 本机偏好新增 `defaultPage`：`accounts`（默认）/ `tasks` / `notes`。
- 「设置 → 默认展示页面」三张可选卡片，点击即原子写入本机偏好并提示“下次打开应用时生效”；仅本机，不同步。
- 冷重启后：无密码模式自动解锁并按偏好进入；密码保护模式输入主密码解锁后按偏好进入。选任务/笔记会直接打开对应工作区，选账户管理进入账户列表且工作区保持关闭。

## 四、任务 / 笔记桌面挂件

- 入口：任务详情或笔记详情顶部「挂到桌面」。再次点击「已挂桌面」取消固定并关闭；挂件自身也可取消固定。
- **桌面层级（两次补充交付）**：默认 **「贴在桌面」**，可选 **「置顶最上层」**；支持单个挂件标题栏切换与设置中全局默认/批量应用。
  - `desktop`（默认）：`always_on_top=false`；Win32 扩展样式设置 `WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE`；`SetWindowPos(HWND_BOTTOM, SWP_NOMOVE|SWP_NOSIZE|SWP_NOACTIVATE|SWP_NOOWNERZORDER|SWP_FRAMECHANGED)` 沉到普通窗口栈底部。效果：停留在桌面层，任何普通应用窗口覆盖到即遮住它，最小化/回到桌面后可见；点击不会激活或浮到普通窗口之上，不占任务栏/Alt+Tab。即使被程序化聚焦（`Focused(true)`），后端立即重新沉降。创建时先 `visible(false)` → 应用层级 → 再显示，避免闪现到最前。
  - `top`：`always_on_top=true`（`WS_EX_TOPMOST`），清除 `WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW` 的否激活位并 `SetWindowPos(HWND_TOPMOST)`，始终悬浮于其他普通窗口之上，可正常激活。
  - 本机偏好：`LocalPreferences.widgetLayer`（`desktop` 默认 / `top`）为新挂件默认与全局设置值；`WidgetPref.layer` 记录每个挂件实际层级，`pinned` 继续同步写入以兼容。旧 0.7.0 偏好只有 `pinned` 时：`true → top`、`false → desktop`；缺失 `widgetLayer` 时取默认 `desktop`。新增 Rust 单测验证默认、取值校验、迁移与序列化往返。
  - 挂件标题栏左侧显示当前层级标签（「贴在桌面」配显示器图标 / 「置顶最上层」配琥珀色图钉），右侧层级按钮一键互换并持久化。命令：`widget_set_layer(kind,id,layer)`、`set_default_widget_layer(layer)`（更新默认并把全部已固定窗口立即切换到目标层，返回应用数量）；`widget_get` 在每种状态返回中附带当前 `layer`。
  - 设置 → 「桌面挂件层级」两张卡片（贴在桌面 / 置顶最上层），说明“被普通窗口覆盖”与“可能遮挡内容”的取舍；切换后 Toast 显示已立即应用的挂件数量。
- 实现：每个挂件是独立标签 `widget-<kind>-<id>` 的 Tauri `WebviewWindow`，加载 `ui/widget.html`，无边框、`skip_taskbar`、可调整大小、初始不抢焦点。窗口标签解析出记录类型与 ID，不通过 URL 传递内容。
- 内容：任务挂件显示象限 Q1–Q4/短名、完成状态、标题、详情、截止日期（今天/逾期强调）、来源、关联笔记/资料数量；笔记挂件显示分类、标题、来源网址（可在系统浏览器打开）、正文、挂载资料数量。
- 交互：拖动标题栏移动（原生 `startDragging`）；层级按钮在贴在桌面与置顶最上层之间切换；打开图标把主窗口置前并通过 `widget-open-record` 事件直接定位该记录详情（锁定时待解锁后打开）；× 取消固定并关闭；任务挂件圆形复选框可切换完成/未完成并实时回写主界面。
- 实时性：挂件每 900ms 调用 `widget_get` 获取当前记录；主界面编辑、删除或同步后自动刷新；主界面通过 `vault-record-changed`、`widget-list-changed` 同步状态。无内容变化时保持 DOM，不打断阅读滚动。
- 持久化：`preferences.json` 的 `widgets` 数组保存 `kind/id/x/y/width/height/layer/pinned`（逻辑坐标）。默认从主屏工作区右下角层叠；启动按保存位置与保存层级恢复，显示器变化导致完全越界时回到主屏可见区域；窗口移动/缩放即时写回本机偏好；正常退出时保留固定，Alt+F4/× 视为取消固定。
- 安全：开启密码保护且保险库锁定时，`widget_get` 只返回 `{state:"locked"}`，挂件 DOM 不保留任何标题/正文/详情；验证脚本断言锁定挂件 innerText 与 innerHTML 均不含任务标题与详情。主窗口输入主密码解锁后挂件自动恢复。无密码模式挂件可用本机凭证静默唤醒。
- 删除联动：主界面删除已固定记录时后端关闭对应窗口并移除偏好；同步删除后挂件刷新为 `missing` 并自动移除偏好，不残留到下次启动。
- 焦点安全：主窗口与挂件之间切换焦点属于本进程内切换，不会误触自动锁定；切到其他应用时由当前聚焦窗口触发自动锁定并通知主窗口与全部挂件。创建/恢复挂件时设置短暂防误锁宽限。
- 仅 Windows 桌面版；非 Windows 后端返回“桌面挂件目前仅支持 Windows 桌面版”。

| 任务挂件·贴在桌面（默认） | 笔记挂件·贴在桌面（默认） | 任务挂件·置顶最上层 |
| --- | --- | --- |
| ![任务挂件贴在桌面](screenshots/v07-09-widget-task.png) | ![笔记挂件贴在桌面](screenshots/v07-10-widget-note.png) | ![任务挂件置顶](screenshots/v07-18-widget-task-top.png) |

| 设置：桌面挂件层级 | 保护锁定时的挂件 |
| --- | --- |
| ![设置挂件层级](screenshots/v07-17-settings-widget-layer-top.png) | ![锁定挂件](screenshots/v07-15-widget-locked.png) |

## 五、UI / UX 优化清单

1. **创建页**：移除双密码/确认密码/提示折叠；最终版用三个图标标签「无需密码 / 本机加密 / 可加主密码」代替三张长说明卡，标题下仅一行「无需设密，点一下就开始。」，按钮改为「创建并开始使用」；下方只留「本机凭证自动解锁 · 共用电脑可在设置加主密码」与一行加密算法短注，完整安全边界保留在设置页与文档。
2. **解锁页**：单主密码输入框；最终版移除重复的欢迎导语与长段安全说明，提示面板只显示提示值与「明文提示 · 仅作回忆线索，不能解锁」，底部仅留「一个主密码解锁全部 · 忘记无法找回」及「明文仅在解锁期间驻留内存」。提示默认隐藏、可主动查看并保留已输入内容；令牌失效页保留明确原因、重试/切换文件入口与一句主密码建议。
3. **设置面板**：分区卡片（默认展示页面 / 桌面挂件层级 / 访问保护 / 密码提示），状态徽标、当前提示摘要、保险库位置与版本脚注；所有密码操作改为一句操作目的 + 必要警示的模态框，校验失败保留输入。桌面挂件层级用**窗口叠加示意图**表达前后关系（桌面层：浅色窗口压住琥珀色挂件；置顶层：琥珀挂件浮在窗口上方），卡片仅保留「桌面层 · 会被窗口覆盖 / 悬浮层 · 始终在最前」，下方一行「立即应用到全部挂件 · 设为新挂件默认 · 仅本机」。访问保护改为三枚视觉事实徽标 + 操作按钮，默认态另有「共用电脑建议开启」短提示，已保护态提供徽标「启动需主密码 / 解锁一次看全部 / 锁定 / 失焦自动保护」。
4. **侧栏**：统一「账户管理 / 任务管理 / 笔记管理」；保护状态卡片精简为图标 + 状态标题 + 一行短说明 + 操作按钮（「打开无需密码 / 数据仍加密保存在本机 / 开启主密码保护」或「主密码保护中 / 一个密码，解锁全部 / 管理访问保护」）；未开启保护时不显示无意义的「立即锁定」。
5. **账户管理**：更柔和的卡片/面板圆角与选中态阴影；修正重设密码链接同时显示长/短标签；最终版密码徽标只留「已显示 / 默认遮挡」，操作提示改为「已显示 · 用完请隐藏 / 默认遮挡 · 按需查看」，保护状态只留「已加密保存」+「主密码保护中 / 默认免密」，提示与备注的空状态、编辑辅助文字压缩为短标签。
6. **任务/笔记工作区**：详情头部在窄栏自动换行，状态/时间标签不竖排；卡片悬停、聚焦层次；工作区顶栏渐变与按钮反馈；笔记模块更名「笔记管理」；挂起入口融入详情操作区；最终版移除两页的长导语与象限示例小字，空看板只显示三步提示「记下来 → 选象限 → 保存」，详情空态/关联空态/编辑器占位与底部状态改为短句；资料区底部以三枚短徽标「仅名称同步 / 解除引用不删文件 / 副本不额外加密」替代整段同步、映射、复制、移动与解除说明。
7. **层级与反馈修复**：设置/生成器弹窗提升到任务工作区之上；修复 `#toast-root` 此前未命中 `.toasts` 样式导致提示不可见的问题，并置于所有模态层之上。
8. **挂件视觉**：独立暖纸色卡片风格、任务/笔记色调差异、状态/截止标签、标题栏层级标签与图标（贴在桌面=青绿显示器图标 / 置顶最上层=琥珀图钉激活态）、加载/锁定/不存在/错误占位；锁定与缺失副文案压缩为一句（「在主窗口输入主密码后自动恢复」/「对应的任务或笔记已被删除」），挂件 Toast 一次只显示一条短句。
9. **响应式**：桌面与 390×844 视口均真实截图并断言无横向溢出；尊重 `prefers-reduced-motion`。
10. **密码生成器**：随机页底部长段算法解释改为「系统安全随机 · 每种已选字符至少出现一次」，强化预设短标签「全部字符 / 字母数字 · 无符号 / 仅字母」；规律页字段说明、策略说明与记忆提示均缩短，底部改为「同一规则始终生成同一结果 · 仅读取域名或路径 · 需要随机请选「随机强密码」」。
11. **反馈克制**：全局 Toast 从最多堆叠 3 条改为**只保留最新 1 条**、普通反馈 3 秒自动消失；任务/笔记工作区成功通知 2.6 秒后自动收起；打开设置或刷新模态框时清理过期 Toast；登录/锁定/新建账户/保存/复制/置顶等反馈统一改成短句（关键前缀保持可断言，如「已开启密码保护」「主密码已更新」）。

重点截图（全部为虚构验收数据）：[默认无需密码创建](screenshots/v07-01-create-passwordless.png)、[默认任务管理落地](screenshots/v07-05-landing-tasks.png)、[账户详情](screenshots/v07-02-accounts.png)、[任务详情与挂件入口](screenshots/v07-07-task-detail.png)、[笔记详情与挂件入口](screenshots/v07-08-note-detail.png)、[设置默认页](screenshots/v07-03-settings-default-accounts.png)、[已开启保护设置](screenshots/v07-13-settings-protected.png)、[开启保护弹窗](screenshots/v07-12-enable-password.png)、[单主密码解锁](screenshots/v07-14-unlock-single-master.png)、[移动端账户管理](screenshots/v07-16-mobile-accounts.png)。

## 六、兼容与迁移（v1–v6 → schema 7）

| 旧文件 | 行 为 |
| --- | --- |
| schema 1（v1） | 原访问密码解密旧文件后原子重写为 schema 7：用该密码创建真实主密码槽；旧 v1 主密码校验器退役；账户保留。 |
| schema 2–6（正常密码保护） | 先用旧 access 槽验证，失败再尝试旧 master 槽；实际验证通过的密码成为唯一主密码（复用该密码槽），旧空槽/访问槽移除；保留对应提示为 `masterHint`；v1→v6 遗留的 legacy marker 清除并换成真实单槽。 |
| schema 5/6 的旧「免密模式」（偏好 `verificationMode: "none"` + 有效令牌 + `localUnlock` 槽） | `unlock_passwordless` 解包后原子重写为纯 schema 7 无密码信封：仅保留 `localUnlock`，移除 master/access 槽及公开提示；旧密码不再可用，账户提示按密文保留。 |
| 0.6 偏好中的 `verificationMode: "view"` | 升级后视为密码保护；首次由旧密码解锁迁移为单主密码，不再提供逐项验证模式。 |
| 新 `preferences.json` | 保留 `vaultPath/verificationMode/passwordlessToken`，新增 `defaultPage`、`widgetLayer`（`desktop` 默认/`top`）与 `widgets`（含每窗 `layer` 与兼容字段 `pinned`）；`verificationMode` 新语义为 `none`=无密码、`entry`=已开启保护；旧 `view` 仅用于识别旧库。0.7.0 早期挂件偏好没有 `layer` 时按 `pinned` 迁移（true→top，false→desktop）。 |

- 所有迁移仅在成功认证后执行，走 `.new`→`.bak`→正式文件的恢复式原子写入；`cargo test` 覆盖 v1/v2/v3/v4/v5(免密) 迁移与恢复场景。
- schema 7 文件 0.6 及更早无法打开；同步线协议仍 `keynest-sync/6`、快照结构未变，但建议全部同步设备升级到 0.7。
- 旧 0.6 `dist` 文件已归档至 `target/release/archive-0.6/`；Git 风格回滚请以该归档与旧发布说明为准。

## 七、实测证据

### 1. Rust 单元与集成测试（release opt-level=1 测试配置）

命令：`cargo test --lib -- --test-threads=1` → **37 passed; 0 failed**（生成器 9 + 同步 9 + 保险库 17 + 本机偏好/挂件层级 2，约 22–29 秒）。

保险库 17 项中与本次直接相关：`passwordless_default_is_encrypted_and_bad_inputs_are_rejected`、`single_master_password_protects_changes_and_can_be_switched_off`、`passwordless_token_is_encrypted_random_device_only_revocable_and_survives_protection_changes`、`master_password_hint_is_public_guarded_editable_and_account_hints_stay_encrypted`、`v1_unlock_migrates_atomically_to_single_master_password`、`v2_envelope_migrates_atomically_to_current_and_retains_entries`、`real_v3_payload_without_patterns_migrates_to_current_and_keeps_workspace`、`actual_v4_envelope_without_local_slot_migrates_to_current`、`actual_v5_envelope_with_local_slot_migrates_passwordless_to_schema7` 等；以及并发冲突、恢复、损坏、密文留存、资料挂载、规律记忆等原有回归。新增 `preference_tests::widget_layer_defaults_to_desktop_and_validates_values` 与 `preference_tests::legacy_070_preferences_without_layer_migrate_from_pinned` 覆盖挂件层级默认、取值规范化、旧 0.7.0 `pinned` 迁移及序列化往返。`cargo fmt --check` 通过；构建仅有历史遗留未使用代码警告。

### 2. 真实 WebView2 验收：`node tools/v07-e2e.mjs`

debug 可执行文件 `target/debug/keynest.exe`，隔离临时保险库/偏好/WebView2 数据目录，CDP 驱动真实窗口与真实桌面挂件 WebviewWindow，并通过 `powershell.exe` + Win32 `FindWindowW / GetWindowLongPtrW / GetTopWindow / GetWindow(GW_HWNDNEXT)` 检查真实窗口扩展样式与 z 序（脚本在测试输出目录生成，仅检查本测试启动的窗口）。**ALL 16 STAGES PASSED**（最终 UI 文案迭代后重跑），完整日志保存于 `.test-results/v07-copy-run3.txt`。

| # | 阶段 | 关键断言 |
| --- | --- | --- |
| 1 | 默认无密码创建 | 创建页 0 个密码输入框；一键创建后进入账户管理；`version=0.7.0`、`schema=7`、`passwordProtected=false`、`hasLocalSlot=true`、`hasPasswordSlot=false`；磁盘含 `localUnlock/wrappedKey`、无 `master/access/argon2id13`、无明文令牌；偏好含 `passwordlessToken`；无锁定按钮、无逐项验证弹窗。 |
| 2 | 账户 CRUD 回归 + 生成器界面 | 新建账户、默认遮挡→显示、提示加密保存、编辑备注成功；生成器链接仅显示一个标签；密文不含账户名/密码。打开密码生成器：随机页显示预览/强度/字符预设与短说明「系统安全随机」，规律页可切换并显示「同一规则始终生成同一结果」，可正常关闭；产出 `v07-20-generator-random.png`、`v07-21-generator-pattern.png`。 |
| 3 | 默认展示页面 | 设置三项可选；依次设任务/笔记/账户并每次冷重启：自动进入对应模块；账户默认时工作区保持关闭；偏好与 `bootstrap.defaultPage` 一致。 |
| 4 | 任务/笔记回归 | 新建 Q1 任务（来源/截止/详情）与数据类笔记（正文/来源网址），详情正确显示。 |
| 5 | 任务挂件与默认桌面层级 + 单窗切换 | 点击「挂到桌面」→ 偏好 `layer=desktop, pinned=false`、`bootstrap.widgetLayer=desktop`；`widget-task-<id>` 显示标题、详情、Q1/立即做、截止、来源与「贴在桌面」标签；`isAlwaysOnTop()===false`；Win32 检查：可见、非 `WS_EX_TOPMOST`、含 `WS_EX_NOACTIVATE|WS_EX_TOOLWINDOW`、在主窗口 z 序之下。挂件复选框完成/恢复并回写主界面。点挂件图钉切到「置顶最上层」：`isAlwaysOnTop()===true`、Win32 `WS_EX_TOPMOST`、无 `NOACTIVATE`、在主窗口 z 序之上、偏好 `layer=top,pinned=true`；再点切回 desktop 且样式/层序回落。随后程序化 `setFocus()`，650ms 后仍为 desktop 样式且在主线之下，未浮到普通窗口之上。 |
| 6 | 桌面层级全局设置：置顶 | 设置显示两张层级卡片且初始 desktop 选中；点击「置顶最上层」→ `bootstrap.widgetLayer=top`、偏好 `widgetLayer=top`；已固定的任务挂件标题自动变「置顶最上层」，`isAlwaysOnTop()===true`，Win32 `WS_EX_TOPMOST`、主窗口之上。截图 `v07-17-settings-widget-layer-top.png`。 |
| 7 | 桌面层级全局设置：贴桌面 + 新挂件继承 | 全局为 top 时固定笔记：新挂件偏好继承 `layer=top,pinned=true`、标签「置顶最上层」、Win32 TOPMOST 且位于主窗口之上。随后设置切回「贴在桌面」：任务与笔记两个挂件标题自动变「贴在桌面」，两者 `isAlwaysOnTop()===false`，Win32 均为 NOACTIVATE 工具窗、非 TOPMOST、位于主窗口之下，偏好全部 `layer=desktop,pinned=false`。 |
| 8 | 笔记挂件与刷新 | 贴在桌面模式下笔记挂件显示分类/标题/正文/来源网址；主界面编辑标题与正文后挂件自动刷新；挂件标题栏 × 关闭后偏好移除且主界面按钮回落为「挂到桌面」；再次从主界面固定/取消固定均生效。 |
| 9 | 挂件持久化与定位 | 冷重启无密码自动进入；任务挂件自动恢复标题/内容与「贴在桌面」层级（`isAlwaysOnTop()===false`、Win32 检查仍非 TOPMOST 且在主线之下）；点击挂件「在应用中打开」→ 主界面打开任务详情。 |
| 10 | 主动开启密码保护 | 不一致确认被拒且保留输入；成功后 `hasPasswordSlot=true/hasLocalSlot=false`、偏好令牌清空、信封含 `master/argon2id13` 与提示明文、无 `access/localUnlock/accessHint`、无主密码明文；锁定按钮出现；设置只含一个主密码模型（无每次查看/免密模式/独立访问密码字样）。 |
| 11 | 单主密码解锁 | 手动锁定后解锁页仅 1 个密码框且标签「主密码」；提示默认隐藏，点击查看显示并保留已输入内容；错误主密码被拒，正确后直接进入全部模块且无逐项验证弹窗。 |
| 12 | 保护态冷重启与挂件安全 | 冷重启先显示解锁页且 `vault.unlocked=false`；挂件只显示「已锁定」，其 innerText/innerHTML 均不含任务标题与详情；主界面解锁后挂件自动恢复标题/内容。 |
| 13 | 修改主密码与提示 | 修改后旧提示从信封清除、状态为 null；重新设置新提示后写入信封（不含主密码明文）；锁定后旧主密码被拒、新主密码可解锁；解锁页显示新提示。 |
| 14 | 关闭密码保护 | 错误主密码被拒绝；正确后 `passwordProtected=false`、无主密码槽、提示清除、恢复 `localUnlock`、签发新令牌、信封无 argon2id13、锁定按钮消失；冷重启自动进入；账户仍为 1 条且挂件内容/桌面层级完好（Win32 断言）。 |
| 15 | 删除联动 | 删除已固定的任务后偏好中固定项自动移除、`widget-task-<id>` 窗口关闭、任务列表为空且不残留挂件。 |
| 16 | 界面与稳定性 | 桌面与 390×844 均 `scrollWidth <= innerWidth+1`；全程收集的主窗口与挂件 `Runtime.exceptionThrown`/控制台 error 列表为空。 |

截图位于 `docs/screenshots/v07-*.png`（共 21 张，由真实运行产生；`v07-17-settings-widget-layer-top`、`v07-18-widget-task-top`、`v07-19-widget-note-top` 展示桌面层级，`v07-20-generator-random`、`v07-21-generator-pattern` 展示精简后的生成器；其余截图均为本轮文案精简后的最终界面，挂件显示默认「贴在桌面」标题栏）。

### 3. 构建

```powershell
npx tauri build --bundles nsis
# Finished `release` profile [optimized] target(s)
# Built application at: target/release/keynest.exe (9,692,672 字节)
# Finished 1 bundle at: target/release/bundle/nsis/牢坚果_0.7.0_x64-setup.exe (4,240,059 字节 / 4.04 MiB)
```

日志：`target/v07-desktop-release.log`。交付哈希见上表并以 `dist/SHA256SUMS.txt` 为准。release 可执行文件未直接运行验收（偏好覆盖挂具为 debug-only，以免触碰真实用户配置）；真实界面验收在 debug 构建完成。

## 八、未验证 / 限制

- 0.7.0 Android APK 未重新构建/签名/真机验证；非 Windows 桌面挂件返回明确不支持提示。`widget.rs` 已为非 Windows 提供编译桩，但未做 Android 交叉编译验证。
- 局域网同步：Rust 9 项单元测试通过（含真实 TLS→Noise 套接字、配对确认、离线编辑合并、任务/笔记/资料仅名称等）；0.6 的 `sync-e2e.mjs` 双窗口 GUI 流程针对旧双密码界面，未在 0.7 重写重跑；跨设备 0.7 实机同步未验收。
- 桌面挂件层级已通过真实 Win32 扩展样式与 z 序断言：默认 desktop 为 WS_EX_NOACTIVATE|WS_EX_TOOLWINDOW、非 WS_EX_TOPMOST、位于主窗口之下；top 为 WS_EX_TOPMOST 且位于主窗口之上；程序化聚焦后 desktop 仍被重新沉底。真实鼠标拖动/点击轨迹与 Win+D「显示桌面」组合未做系统级自动化；桌面层是独立顶层工具窗口 + `HWND_BOTTOM`，未使用 `SetParent(Progman/WorkerW)` 嵌入。位置/尺寸/层级持久化、窗口创建/切换/关闭/恢复由真实 WebView2 与后端断言覆盖；多显示器 DPI 热插拔未覆盖。
- Windows 原生 rfd 文件选择框、Android 相机扫码与真机未自动化；跨卷移动故障注入未做。
- 主密码提示明文公开元数据与无密码随机 bearer 凭证的安全边界见上；无第三方安全审计。
- 旧 `tools/e2e.mjs`、`work-e2e.mjs`、`sync-e2e.mjs`、`v04/v05/v06-e2e.mjs` 保留为 0.2–0.6 历史脚本，其中依赖已移除双密码/验证模式的断言不再适用；0.7 以 `tools/v07-e2e.mjs` 与 Rust 测试为当前验收。
