# Keynest 0.2.0 发布说明

> 历史版本说明（保留原文）：当前版本为 [牢坚果 0.6.0](RELEASE_NOTES_0.6.0.md)（其间经历临时名「知巢」0.3、牢坚果 0.4/0.5）；请勿再使用本页的 0.2.0 产物链接或旧 schema 作为当前交付。

发布日期：2026-12-24。版本号：Windows / Android / npm 包装均为 `0.2.0`，Android `versionCode 2000`。

## 本次交付

- 保险库格式升级到 **v2**：每个保险库有独立随机 256 位 Vault Key；主密码、独立访问密码各自用 Argon2id 密钥槽封装它；账户载荷用单独派生的密钥与 AES-256-GCM 认证加密。加密写入继续使用临时文件、备份和原子替换。
- 保持 0.1.0 保险库兼容：首次用旧有效凭据解锁时迁移，重写为 v2。迁移后的保险库在首次用主密码授权修改安全设置时，会把主密码槽重建为真正由主密码封装，再轮换或移除访问密码槽。
- Windows 桌面端新增「设备同步」：设备名、一次性邀请串与 SVG 二维码、相机/粘贴入口、待确认请求、已配对设备、同步地址、移除配对。关闭对话框时若邀请仍有效会取消邀请，但不会丢弃已到达的待确认请求；待确认必须由用户明确接受或拒绝，且有未处理请求时不能覆盖生成新邀请。锁定或失焦时停止监听并清空会话与待确认列表。
- 同步内核：版本向量、持久删除标记（墓碑）、离线修改合并、并发修改的确定性冲突副本、删除对编辑的冲突保留、重复同步幂等、每个配对设备的长期随机密钥、认证监听器与重连。
- Android：Tauri 2 移动入口，`MainActivity` 原生 `onPause` 通过 WebView 调用暂停锁定，另有 `visibilitychange` / `pagehide` 兜底；窄屏底部六项导航、单栏列表/详情与返回按钮、适配刘海安全区的界面；条码扫描插件与最小权限 ACL。
- 文档与验收脚本：更新 README、方案状态、本发布说明；新增真实两窗口 WebView2 同步验收脚本 `tools/sync-e2e.mjs`。

## 交付文件

| 文件 | 说明 |
| --- | --- |
| `dist/Keynest_0.2.0_x64-setup.exe` | Windows x64 当前用户安装程序，NSIS；未做 Authenticode 签名 |
| `dist/keynest.exe` | Windows x64 免安装程序，需要 WebView2 Runtime |
| `dist/Keynest_0.2.0_android-arm64.apk` | Android 7.0+（minSdk 24 / targetSdk 37），仅 `arm64-v8a`，含 `libkeynest.so` |
| `dist/SHA256SUMS.txt` | 上述三个文件的 SHA-256 |

APK 使用本地生成的 RSA-3072 发布密钥签名，已通过 `apksigner verify` 的 APK Signature Scheme v2、v3 校验，`zipalign -c` 通过；证书主体为 `CN=Keynest Local Release, O=Keynest, C=CN`，证书 SHA-256 指纹为 `ee09a7941e04329d3b848bdd7f7988be80456c53b2b6d0012da87488af29ca85`。这是可侧载的本机签名，不是 Google Play 上架签名。密钥库与密码保存在工作区 `.android-signing/`（已加入 `.gitignore`），**后续升级 APK 必须继续使用同一密钥库**；备份该目录，不要把它放进安装包或公开发布。

## 配对与同步行为

1. 两台设备都打开已解锁的 Keynest，连接同一个可互访的局域网/Wi‑Fi/热点，并在各自「设备同步」中确认设备名。
2. 主机点「生成配对二维码」。一次性邀请默认 120 秒失效；邀请只含随机邀请密钥、主机设备标识/名称、局域网数字地址与端口。
3. 另一端扫码，或复制邀请串粘贴到「加入另一台设备的邀请」，点「发送配对请求」。
4. 主机看到新设备请求，点「确认配对」。**确认之前，双方不传输任何账户记录**；只拿到二维码的人也不能拉取保险库。
5. 主机确认后，在任一端已配对设备行点「同步」。同一轮认证连接中双方交换快照并收敛；主机已解锁且监听正常时，接收到的变更会自动回读并刷新界面，无需刷新页面。
6. 若自动记录的地址不可达，可在「同步地址」填入对方界面列出的 `局域网IP:端口` 再连接。手动输入与邀请仅接受回环、RFC1918 私网、链路本地、IPv6 ULA/link-local 与 CGNAT 100.64/10 数字地址；拒绝域名和公网地址，不提供公网中继。

同步是显式发起的，不是常驻后台自动服务：客户端需点击同步；应用锁定、失焦（桌面）或暂停（Android）后停止监听和丢弃会话密钥。两端都需运行 0.2.0；未做跨版本混合同步兼容承诺。

## 加密与安全要点

- `Noise_XXpsk3_25519_ChaChaPoly_BLAKE2s`。每次握手生成新的临时静态密钥对，PSK 通过 `psk(3)` 混合，prologue 绑定保险库标识。
- 邀请密钥是一次性、高熵、短时效的 Noise PSK。首轮隧道完成后，新生成的 32 字节长期设备配对密钥经**该加密 TransportState** 交付；第二轮握手使用长期密钥。不得把长期密钥、邀请密钥或账户载荷以明文 JSON 写到连接上。
- 长期配对密钥只保存在加密保险库载荷的 peer 元数据中。锁定即清除同步管理器状态并关闭监听；邀请与待确认列表不跨锁定持久化。
- 数据帧在 Noise 传输模式下加解密；错误 PSK、篡改密文、无 Noise 的伪造 JSON 首包均被拒绝。长度受限、单连接有时限与取消检查。
- 远端记录校验 ID/规范化内容/长度/版本时钟上限；拒绝重复记录 ID、未知格式、非有限 bounds。并发冲突副本 ID 与保存内容由双方版本和内容哈希确定，避免依赖本机角色。
- **信任边界**：用户确认后的配对设备被视为同一保险库的可信副本，拥有增删改记录的能力。移除配对只删除本机保存的密钥/记录，不会擦除对方已获得的数据，也不会远程撤销对方副本；应在共享设备遗失时尽快更换相关账户密码。没有云端密钥托管、密码恢复、第三方安全审计或防已控桌面恶意软件的能力。

## 验证记录

以下是本次实际执行的验证；测试只用虚构账户与测试密码。

| 验证 | 结果 |
| --- | --- |
| `cargo test --release --lib -- --test-threads=1` | **23 passed, 0 failed**：生成器 7、同步 8、保险库 8 |
| 同步专项 | 真实本地回环 Noise 套接字、错误 PSK、篡改密文拒绝、原始 JSON 伪造包拒绝、邀请仅私网/回环、配对扩展密钥不以明文 JSON 发送、主机确认前不迁移数据、取消邀请/关闭面板不丢待确认请求、确认后两端收敛与幂等重试、离线修改 |
| 保险库专项 | v2 加密落盘/重开、每写新 nonce、损坏与恢复、错误密钥/模式、并发冲突与墓碑、v1 迁移、双密码职责与修改主密码后旧凭据失效 |
| `tools/e2e.mjs`（既有桌面验收） | 17 个阶段通过（debug 与最终 release 构建）；覆盖创建、账户 CRUD、生成器、锁定、重启解锁、主/访问密码轮换、失焦锁定、浏览器异常检查 |
| `tools/sync-e2e.mjs`（新增真实两窗口 WebView2） | 7 个阶段通过：两端建库/各存一条 → 生成邀请/二维码 → 待确认时无数据迁移 → 关闭并重新打开面板仍保留待确认且已消费的邀请不重现 → 主机确认后同步且主机界面自动更新 → 第二轮主机编辑同步到客户端详情 → 390×844 窄屏布局 → 暂停锁定钩子清除界面并拒绝后端读取 |
| Android 构建 | `tauri android build --apk --target aarch64 --ci` 成功；`aapt2 dump badging` 确认 `0.2.0`/`versionCode 2000`/`minSdk 24`/`targetSdk 37`/`arm64-v8a`；`apksigner verify` v2/v3、`zipalign -c` 通过 |
| Windows 发布构建 | `tauri build --bundles nsis` 成功；产物与校验值见 `dist/` |

说明：旧的 17 阶段脚本在最终 `target/debug/keynest.exe` 与 `target/release/keynest.exe` 上均跑通；新的 7 阶段脚本在最终 debug 可执行文件上跑通。`sync-e2e.mjs` 为在同一桌面同时保持两个窗口解锁，使用了仅在 debug 构建存在、需环境变量 `KEYNEST_E2E_KEEP_UNLOCKED` 才生效的失焦锁定测试豁免；release 构建不读取该变量，始终自动锁定。因此两窗口 UI 验收不在 release 下重复（第二窗口会使第一窗口按设计自动锁定），但同步内核的相同测试代码在 release 单元/集成测试里运行。该豁免只禁用桌面失焦自动锁定，不影响显式锁定、Android 暂停钩子或同步逻辑。

## 尚未验证 / 已知限制

- **没有在真实 Android 设备、模拟器或 Google Play 环境中安装运行本 APK。** 已做的是 arm64 编译、签名/对齐/包元数据检查与桌面 WebView2 的 390×844 窄屏布局/JS 暂停锁定调用验证。相机权限请求与扫码返回、Android WebView 实际安全区/软键盘表现、真实 `MainActivity.onPause` 触发、Wi‑Fi 切换及后台限制仍需真机走查；不同厂商 WebView/ROM 可能差异很大。
- **没有在两台物理设备的真实路由器 Wi‑Fi 上验证连通性。** 自动地址通过 UDP 路由探测枚举本机网卡，测试在同机回环完成；多网卡、访客 Wi‑Fi AP 隔离、公司 VLAN、VPN、Windows 防火墙/专用网络授权、Android 本地网络权限或睡眠省电策略都可能阻断连接。界面提供多地址与手动地址作为降级路径。
- **未在真实 Windows NSIS 安装流程上签名或人工点击安装器确认**；发布程序由 Tauri CLI 正常构建，安装器未做 Authenticode 签名，SmartScreen 可能提示未知发布者。
- Android 仅提供 `arm64-v8a`，不支持 armeabi-v7a、x86_64 模拟器或 x86。若需要模拟器测试，须另装对应 Rust target 并重新构建。
- 同步为需解锁、显式点击的局域网会话；不提供互联网穿透、云中转、多人共享、选择性同步、逐字段合并、后台常驻或定时同步。每次同步交换完整加密记录快照，单次上限与批大小已在协议层限制。
- 没有独立第三方安全审计或形式化验证；`cargo check` 仍余一些早期抽取遗留的未使用代码/字段警告，不影响本次功能与打包。Android 原生暂停钩子依赖 WebView 在暂停时执行 `evaluateJavascript`；另有页面可见性兜底，但该机制的真机可靠性仍需实测。
- 同一桌面同时开两个窗口不被当作多设备使用场景：正常 release 构建失焦会锁定另一个窗口（这是预期安全行为）；真实双设备分别解锁才符合产品路径。

## 复现构建

Windows 桌面（PowerShell，Node.js 用于 Tauri CLI 与验收）：

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
cargo fmt --check
cargo test --lib -- --test-threads=1
npx @tauri-apps/cli@2.13.1 build --bundles nsis
```

Android（本机实际使用工具版本；Gradle 9.9.2、AGP/Kotlin 由 `gen/android` 模板解析）：

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
$env:JAVA_HOME = 'D:\Java\jdk-25.0.4.1+1'
$env:Path = "$env:JAVA_HOME\bin;D:\Android\Sdk\platform-tools;$env:Path"
$env:ANDROID_HOME = 'D:\Android\Sdk'
$env:ANDROID_NDK_HOME = 'D:\Android\Sdk\ndk\27.2.12479018'
$env:NDK_HOME = $env:ANDROID_NDK_HOME
npx @tauri-apps/cli@2.13.1 android build --apk --target aarch64 --ci
# 产物：gen/android/app/build/outputs/apk/universal/release/app-universal-release-unsigned.apk
# 再以 apksigner 使用 .android-signing/keynest-release.p12 签名并输出到 dist/。
```

本机 Gradle wrapper 在 `gen/android/gradle/wrapper/gradle-wrapper.properties` 中指向可访问的镜像；`gen/` 被忽略，重新 `android init` 会覆盖生成目录（包括已定制的 `MainActivity.kt`），因此重新初始化后需要重新应用原生 `onPause` 钩子。`.android-signing/` 是本地私钥材料，不随 `dist/` 分发。
