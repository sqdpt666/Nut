# 应用内在线升级（Windows 桌面版）

牢坚果 桌面端使用官方 [`tauri-plugin-updater`](https://v2.tauri.app/plugin/updater/) 完成应用内升级：

> 设置 → 关于与更新 → 检查更新 → 下载并安装更新（下载 → minisign 验签 → 安装）→ 自动重启

- 更新源（当前只有 GitHub）：`https://github.com/sqdpt666/Nut/releases/latest/download/latest.json`
- 桌面端启用（当前只发布 Windows x64 NSIS 安装包）；Android 等移动端不支持应用内更新（`supported: false`，设置页不显示该分区）。
- 只做**用户手动检查**：应用启动与日常使用不会访问 GitHub；只有点击「检查更新」才会发起网络请求。
- 不做「热更新」：每次更新都是完整安装包替换 + 重启一次，Rust 后端与界面资源一起更新。

## 安全机制

| 机制 | 实现位置 | 说明 |
| --- | --- | --- |
| 更新包签名校验 | `tauri.conf.json` → `plugins.updater.pubkey` | 公钥编译进应用；安装包必须由对应 minisign 私钥签名，验签失败不会安装 |
| 签名版本绑定 | `plugins.updater.requireSignedVersion: true` | 签名 trusted comment 里的 `version:` 必须与清单 `version` 一致，防止把旧安装包配上伪造的新版本号 |
| 禁止降级 | `allowDowngrades: false`（默认） | 清单版本必须严格大于当前运行版本 |
| HTTPS | 插件强制 | 更新清单与下载地址都必须是 HTTPS |
| 更新源固定 | `plugins.updater.endpoints` | 编译期写死，运行期界面/用户无法替换地址 |
| 安装前再次确认 | `src/update.rs` | 用户点击安装后重新拉取清单，版本与用户确认的不一致就中止 |
| 不向 WebView 暴露插件命令 | `capabilities/default.json` 未加入任何 `updater:*` 权限 | 前端只能调用本应用自己的 `update_status` / `update_check` / `update_install` 三个命令，无法自行指定 URL |

> minisign 签名与 Windows Authenticode 是两回事：前者保证「这是牢坚果官方发布的更新包、且没有被篡改」；安装包目前仍未做 Authenticode 签名，首次手动安装时 SmartScreen 仍可能提示未知发布者。

## 签名密钥

更新签名使用一对独立的 minisign 密钥，**不是**代码签名证书，也不要与任何账号密码复用。

- 公钥：已写入 [tauri.conf.json](../tauri.conf.json) 的 `plugins.updater.pubkey`。
- 私钥：`%USERPROFILE%\.tauri\keynest-updater.key`（本机生成，位于仓库之外，**绝对不要提交、粘贴到聊天或写入任何仓库文件**）。
- 同目录的 `keynest-updater.key.pub` 是公钥，可以公开。
- 生成的私钥没有设置口令；请把它保存为 GitHub 仓库的 Actions Secret。

### 需要在 GitHub 仓库配置的 Secrets

进入 `https://github.com/sqdpt666/Nut/settings/secrets/actions`，新建仓库 Secret：

| Secret | 值 | 说明 |
| --- | --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | `%USERPROFILE%\.tauri\keynest-updater.key` 文件的完整内容（单行 base64，348 个字符） | 必填，缺失时发布工作流会直接报错退出 |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | 留空 / 不创建 | 本密钥没有口令；若以后给密钥设置了口令，再创建该 Secret |

`GITHUB_TOKEN` 由 GitHub Actions 自动提供，无需手动配置；工作流已声明 `permissions: contents: write` 用于创建 Release。

可用下面的命令只看长度确认私钥文件是单行内容、不打印内容本身：

```powershell
(Get-Content "$env:USERPROFILE\.tauri\keynest-updater.key" -Raw).Trim().Length   # 348
```

> 私钥一旦泄露，应立即作废旧密钥并换新密钥；换公钥后旧版本客户端仍内置旧公钥，无法验证新签名，需要用户手动安装一次新版本。

## 发布一个新版本

1. **同步升级版本号**（以下必须一致，清单脚本会在发布前校验）：
   - `tauri.conf.json` → `version`
   - `Cargo.toml` → `[package] version`
   - `package.json` → `version`（以及 `package-lock.json` 根版本，推荐用 `npm version <x.y.z> --no-git-tag-version` 同步）
2. **（可选）写更新说明**：
   - 应用内「关于与更新」展示的纯文本：`docs/updater/notes-<version>.md`（最多写入 4000 字符；不存在时显示「牢坚果 <version> 更新。」）
   - GitHub Release 正文：`docs/updater/notes-<version>.md` 存在则用它，否则由 GitHub 自动生成。
3. **提交前先做隐私/密钥扫描**（必须，见下方「提交前检查」）。
4. 提交并推送标签：

   ```powershell
   git tag v1.0.1
   git push origin v1.0.1
   ```

   标签必须形如 `v<version>`，且与 `tauri.conf.json` 的 `version` 完全一致，否则 `.github/workflows/release.yml` 第一步校验就会失败。
5. 打开 GitHub 仓库的 **Actions → Release Windows** 查看运行结果。工作流会：
   - `npx tauri build --bundles nsis` 构建并签名；
   - 运行 `tools/make-updater-manifest.mjs` 生成 `latest.json`，并自检：
     - 标签版本 = `tauri.conf.json` = `package.json` = `Cargo.toml [package]` 版本 = 签名里的 `version:` 可信注释；
     - `.sig` 的密钥 ID 与 `tauri.conf.json` 内置公钥一致；
     - 清单下载地址与 `plugins.updater.endpoints` 指向同一仓库；
   - 创建 GitHub Release 并上传三个附件：安装包 `.exe`、签名 `.exe.sig`、清单 `latest.json`。
6. 首个带应用内更新功能的版本需要用户手动安装一次（更早的版本没有更新模块）。从下一个版本开始：打开已安装的旧版应用 → 设置 → 关于与更新 → 检查更新，即可看到新版本并完成「下载 → 校验 → 安装 → 重启」。

> `latest.json` 必须随 Release 一起公开；GitHub 的 `releases/latest` 只指向**已发布**的最新正式版（草稿/预发布不会命中）。若发布后应用仍提示「未获取到更新清单」，请确认该 Release 已发布、不是 Draft/Pre-release，且附件里有名为 `latest.json` 的文件。

## 本地验证构建

```powershell
$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"
$env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content "$env:USERPROFILE\.tauri\keynest-updater.key" -Raw).Trim()
npx tauri build --bundles nsis

# 上传与清单统一使用 ASCII 文件名副本：GitHub Release 会剥离附件名中的非 ASCII 字符
$bundle = "target/release/bundle/nsis"
Copy-Item "$bundle\牢坚果_1.0.0_x64-setup.exe" "$bundle\keynest_1.0.0_x64-setup.exe"
Copy-Item "$bundle\牢坚果_1.0.0_x64-setup.exe.sig" "$bundle\keynest_1.0.0_x64-setup.exe.sig"

# 仅生成并自检清单（不联网）；--tag 必须等于 v + 当前 tauri.conf.json 版本
node tools/make-updater-manifest.mjs --repo sqdpt666/Nut --tag v1.0.0 --installer "$bundle\keynest_1.0.0_x64-setup.exe" --out .test-results/updater/latest.json
```

产物位于 `target/release/bundle/nsis/`：

- `牢坚果_<version>_x64-setup.exe`
- `牢坚果_<version>_x64-setup.exe.sig`
- `keynest_<version>_x64-setup.exe`、`.sig`：发布工作流复制出的 ASCII 文件名的同一安装包，用于 GitHub Release 附件与 `latest.json` 下载地址
- `latest.json`（由上面的脚本生成）

> 版本号不变时，`releases/latest` 指向的清单与当前版本相同，应用只会显示「当前已是最新版本」，不会触发安装。要实测升级链路，需要一个比当前安装版本更高的已发布版本，或使用临时测试仓库/测试密钥构建两个版本。

### 本地 WebView2 自动验收（不触碰已安装应用）

`node tools/updater-e2e.mjs` 用真实 WebView2 驱动 debug 构建，并用 `npx tauri signer sign` 在 `.test-results/updater-e2e/` 里生成一个**假的**新版本安装包，通过本地 HTTP fixture 提供清单与文件，覆盖：设置页「关于与更新」、已是最新、清单 404、签名版本不一致、安装包被篡改、下载进度、验签通过（7 个阶段，全程无 WebView 控制台错误）。

该脚本通过两个 **仅 debug 构建读取** 的环境变量工作（release 构建完全不读取）：

- `KEYNEST_E2E_UPDATER_ENDPOINT`：把检查/下载指向本地 fixture 清单；
- `KEYNEST_E2E_UPDATER_SKIP_INSTALL`：下载与验签通过后停在「安装完成，正在重启应用…」，**不真正启动 NSIS 安装器**，避免改写本机上已安装的牢坚果；因此「NSIS 真正覆盖安装并重新拉起应用」这一步需要在一个可丢弃的环境里用已发布版本验证。

## 提交前检查（gitleaks）

仓库即将公开，任何提交前都必须先扫描密钥与隐私信息：

```powershell
git add -A
# 扫描即将提交的暂存内容（gitleaks 8.30.1 实测）：零发现才允许提交
gitleaks git --staged --redact -v .
# 扫描全部提交历史
gitleaks git --redact -v .
# 或扫描指定目录（如 tools/ui/docs）
gitleaks dir tools --redact -v
```

- 确保 `target/`、`.test-results/`、`.screenshots/`、`.android-signing/`、`gen/`、`node_modules/` 均未进入提交（已在 `.gitignore`）。
- 确保私钥文件从未出现在仓库或任何提交历史里；如误提交，立即轮换密钥。
- 更新签名私钥只应出现在 GitHub Actions Secrets 和你的本机密码管理器里。

## 代码结构

| 位置 | 职责 |
| --- | --- |
| `src/update.rs` | Rust 侧更新状态机：`update_status` / `update_check` / `update_install` 命令、进度事件 `update-status`、错误中文化、并发与阶段守卫 |
| `ui/update.js` | 设置页「关于与更新」分区渲染、按钮事件、监听 `update-status` |
| `ui/update.css` | 该分区的样式 |
| `ui/app.js`、`ui/index.html` | 在设置对话框中挂载 `#update-section`，加载新脚本与样式 |
| `tauri.conf.json` | 公钥、更新源、`createUpdaterArtifacts`、`requireSignedVersion` 等 |
| `tools/make-updater-manifest.mjs` | 生成 `latest.json` 并在上传前自检版本注释与密钥 ID |
| `.github/workflows/release.yml` | 标签触发的 Windows 签名构建与 Release 发布 |

### 状态与事件

`update-status` 事件的载荷（camelCase）：

```json
{
  "supported": true,
  "phase": "downloading",
  "currentVersion": "1.0.0",
  "version": "1.0.1",
  "notes": "本次更新说明…",
  "publishedAt": 1798343549,
  "downloaded": 1048576,
  "total": 5180000,
  "error": null,
  "failedStage": null
}
```

`phase` 取值：`idle` / `checking` / `available` / `preparing` / `downloading` / `verifying` / `installing` / `restarting` / `upToDate` / `error`。

`failedStage` 取值：`check` / `prepare` / `download` / `verify` / `install`。`check` 失败只需重新检查；其余阶段失败会保留已发现的新版本号，可直接重试下载安装（`prepare` 会重新读取并核对清单）。

- 下载进度事件最多约每 120ms 广播一次，界面只替换 `#update-section` 内部，不重建整个设置对话框，因此不会打断滚动位置。
- 更新进行中（`checking` / `preparing` / `downloading` / `verifying` / `installing` / `restarting`）时，重复的检查或安装请求会被拒绝。
- 准备（重新核对清单）、下载、验签或安装失败后可以用同一版本重试；检查失败则只能重新检查。
- 若下载过程中开启了主密码保护且窗口失焦自动锁定，设置面板会关闭，但 Rust 侧下载继续；解锁后重新打开设置即可看到进度或结果。Windows 上安装成功后由 NSIS 安装器重新拉起应用；重启后若开启主密码保护需要重新解锁。

## 以后接入 Gitee？

当前只接 GitHub（`plugins.updater.endpoints` 只有一个地址）。以后要加 Gitee 镜像时：

1. 在 Gitee 建同名公开仓库并发布 Release，附件使用与 GitHub 相同的安装包（**同一个** minisign 签名）；
2. 为 Gitee 生成它自己的 `latest.json` —— 清单里的 `url` 必须指向 Gitee 的 Release 附件地址（两个平台的下载直链不同，签名可以逐字相同）；
3. 把 Gitee 清单地址加入 `plugins.updater.endpoints`（数组顺序为检查顺序），并同步 `tools/make-updater-manifest.mjs` 与发布工作流上传 Gitee 附件；
4. 注意 `tauri-plugin-updater` 的多 endpoint 只覆盖「检查」：它按顺序请求，第一个返回可用清单的地址胜出，下载沿用该清单里的 `url`。如果希望「GitHub 能检查但下载失败时自动切到 Gitee」，需要在 `src/update.rs` 里做下载失败后换源重新检查的编排；验签始终只认内置公钥，与来源无关。

在真正接入前，不需要预置任何 Gitee 占位配置。
