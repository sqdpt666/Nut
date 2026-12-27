//! 应用内在线升级（桌面端）。
//!
//! 流程：检查 GitHub Releases 上的 `latest.json` → 用户确认 → 下载安装包 →
//! 用编译进应用的 minisign 公钥验签 → 安装 → 重启。
//!
//! 安全边界：
//! - 更新源与公钥都来自编译期配置（`tauri.conf.json` 的 `plugins.updater`），
//!   运行期用户不能替换。
//! - `requireSignedVersion` 打开后，安装包的签名必须带有与清单一致的版本号，
//!   防止中间人把旧版本安装包配上伪造的新版本号。
//! - 版本号必须严格大于当前版本；不允许降级。
//! - 下载与验签全部交给 `tauri-plugin-updater`，本模块只做状态编排与友好提示。
//!
//! 仅桌面平台启用；Android 等移动端由应用商店/手动安装升级，`supported` 为 false。

use serde::Serialize;
use std::{
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Error as UpdaterError, UpdaterExt};

/// 前端通过该事件接收每次状态变化（检查、下载进度、验签、安装、失败）。
pub const UPDATE_EVENT: &str = "update-status";

/// 检查更新清单的请求超时。下载不设总超时，避免慢网络下大文件被中途掐断。
const CHECK_TIMEOUT: Duration = Duration::from_secs(20);
/// 下载进度事件的最小间隔，避免每个网络分片都触发一次 IPC。
const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);
/// 发布说明在界面上最多展示的字符数（超出部分截断）。
const MAX_NOTES_CHARS: usize = 4000;

const UNSUPPORTED: &str = "仅 Windows 桌面版支持应用内更新";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UpdatePhase {
    Idle,
    Checking,
    Available,
    Preparing,
    Downloading,
    Verifying,
    Installing,
    Restarting,
    UpToDate,
    Error,
}

/// 前端可见的完整状态快照。每次变化都会通过 [`UPDATE_EVENT`] 广播。
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSnapshot {
    /// 当前平台是否支持应用内更新（桌面端为 true）。
    pub supported: bool,
    pub phase: UpdatePhase,
    pub current_version: String,
    /// 新版本号；检查失败或尚无更新时为 None。
    pub version: Option<String>,
    /// 发布说明（已截断）。
    pub notes: Option<String>,
    /// 发布时间（Unix 秒）。
    pub published_at: Option<i64>,
    /// 已下载字节数。
    pub downloaded: u64,
    /// 安装包总字节数；服务器未返回 Content-Length 时为 None。
    pub total: Option<u64>,
    /// 面向用户的中文错误信息。
    pub error: Option<String>,
    /// 失败发生的阶段：`check` / `prepare` / `download` / `verify` / `install`。
    /// 非 `check` 阶段失败时可以用同一版本重试下载安装。
    pub failed_stage: Option<String>,
}

#[derive(Debug)]
struct Inner {
    phase: UpdatePhase,
    version: Option<String>,
    notes: Option<String>,
    published_at: Option<i64>,
    downloaded: u64,
    total: Option<u64>,
    error: Option<String>,
    failed_stage: Option<String>,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            phase: UpdatePhase::Idle,
            version: None,
            notes: None,
            published_at: None,
            downloaded: 0,
            total: None,
            error: None,
            failed_stage: None,
        }
    }
}

/// 由 Tauri 管理的更新状态。只保存公开的版本元数据，不保存任何保险库内容。
#[derive(Default)]
pub struct UpdateManager {
    inner: Mutex<Inner>,
}

impl UpdateManager {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn supported() -> bool {
    !cfg!(mobile)
}

fn is_busy(phase: UpdatePhase) -> bool {
    matches!(
        phase,
        UpdatePhase::Checking
            | UpdatePhase::Preparing
            | UpdatePhase::Downloading
            | UpdatePhase::Verifying
            | UpdatePhase::Installing
            | UpdatePhase::Restarting
    )
}

fn truncate_notes(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let mut out: String = trimmed.chars().take(MAX_NOTES_CHARS).collect();
    if trimmed.chars().count() > MAX_NOTES_CHARS {
        out.push_str("\n…");
    }
    Some(out)
}

/// 读取当前状态快照（同时带上运行中的版本号）。调用方不得已持有状态锁。
pub fn snapshot(app: &AppHandle) -> UpdateSnapshot {
    let mgr = app.state::<UpdateManager>();
    let inner = mgr.lock();
    UpdateSnapshot {
        supported: supported(),
        phase: inner.phase,
        current_version: app.package_info().version.to_string(),
        version: inner.version.clone(),
        notes: inner.notes.clone(),
        published_at: inner.published_at,
        downloaded: inner.downloaded,
        total: inner.total,
        error: inner.error.clone(),
        failed_stage: inner.failed_stage.clone(),
    }
}

fn emit_snapshot(app: &AppHandle) {
    let _ = app.emit(UPDATE_EVENT, snapshot(app));
}

fn reset_for_check(inner: &mut Inner) {
    inner.phase = UpdatePhase::Checking;
    inner.version = None;
    inner.notes = None;
    inner.published_at = None;
    inner.downloaded = 0;
    inner.total = None;
    inner.error = None;
    inner.failed_stage = None;
}

fn mark_error(app: &AppHandle, stage: &str, message: String) {
    {
        let mgr = app.state::<UpdateManager>();
        let mut inner = mgr.lock();
        inner.phase = UpdatePhase::Error;
        inner.error = Some(message);
        inner.failed_stage = Some(stage.to_string());
        inner.downloaded = 0;
        inner.total = None;
    }
    emit_snapshot(app);
}

/// 只有「已发现的新版本」或「准备/下载/验签/安装失败后的重试」才允许进入更新流程，
/// 且前端传来的版本号必须与状态里记录的一致。此函数只负责状态检查与标记 preparing，
/// 清单重新核对通过后才由 `update_install` 切到 downloading。
fn prepare_install(inner: &mut Inner, expected_version: &str) -> Result<(), String> {
    if is_busy(inner.phase) {
        return Err("更新正在下载或安装，请稍候".into());
    }
    let retryable = inner.phase == UpdatePhase::Error
        && inner.failed_stage.as_deref().is_some_and(|s| s != "check");
    if inner.phase != UpdatePhase::Available && !retryable {
        return Err("当前没有可安装的更新，请先检查更新".into());
    }
    match inner.version.as_deref() {
        Some(version) if version == expected_version => {}
        _ => return Err("更新版本已变化，请重新检查更新".into()),
    }
    inner.phase = UpdatePhase::Preparing;
    inner.downloaded = 0;
    inner.total = None;
    inner.error = None;
    inner.failed_stage = None;
    Ok(())
}

async fn fetch_update(
    app: &AppHandle,
) -> Result<Option<tauri_plugin_updater::Update>, UpdaterError> {
    let builder = app.updater_builder().timeout(CHECK_TIMEOUT);
    // Debug-only acceptance hook: point the updater at a local fixture server.
    // Release builds always use the endpoints compiled into tauri.conf.json.
    #[cfg(debug_assertions)]
    let builder = {
        let mut builder = builder;
        if let Some(endpoint) = std::env::var("KEYNEST_E2E_UPDATER_ENDPOINT")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
        {
            builder = builder.endpoints(vec![url::Url::parse(&endpoint)?])?;
        }
        builder
    };
    let updater = builder.build()?;
    updater.check().await
}

/// 把插件错误翻译成用户能照着处理的中文提示；原始英文细节不直接暴露给界面。
pub fn friendly(error: &UpdaterError) -> String {
    match error {
        UpdaterError::EmptyEndpoints => "尚未配置更新源，无法检查更新".into(),
        UpdaterError::ReleaseNotFound => "未获取到更新清单，更新源可能还没有正式发布的版本".into(),
        UpdaterError::Serialization(_) | UpdaterError::Semver(_) | UpdaterError::UrlParse(_) => {
            "更新清单格式不正确，无法读取版本信息".into()
        }
        UpdaterError::TargetNotFound(_) | UpdaterError::TargetsNotFound(_) => {
            "更新清单里没有适用于当前系统的安装包".into()
        }
        UpdaterError::Minisign(_) | UpdaterError::Base64(_) | UpdaterError::SignatureUtf8(_) => {
            "更新包签名校验失败，已中止安装".into()
        }
        UpdaterError::SignedVersionMismatch { signed, announced } => {
            format!("更新包签名版本（{signed}）与清单版本（{announced}）不一致，已中止安装")
        }
        UpdaterError::MissingSignedVersion => "更新包缺少版本签名信息，已中止安装".into(),
        UpdaterError::Network(_) => "下载更新包失败，请检查网络后重试".into(),
        UpdaterError::InsecureTransportProtocol => "更新源地址必须使用 HTTPS".into(),
        UpdaterError::UnsupportedOs | UpdaterError::UnsupportedArch => {
            "当前系统不支持应用内更新".into()
        }
        UpdaterError::InvalidUpdaterFormat => "更新包格式不受支持，已中止安装".into(),
        UpdaterError::Io(_) => "读写更新文件失败，请检查磁盘空间与权限后重试".into(),
        UpdaterError::Reqwest(e) if e.is_timeout() => "连接更新服务器超时，请检查网络后重试".into(),
        UpdaterError::Reqwest(e) if e.is_connect() => "无法连接更新服务器，请检查网络后重试".into(),
        UpdaterError::Reqwest(_) => "请求更新服务器失败，请稍后重试".into(),
        other => format!("更新失败：{other}"),
    }
}

/// 返回当前更新状态（设置页打开时调用，用于恢复进行中的下载进度）。
#[tauri::command]
pub fn update_status(app: AppHandle) -> UpdateSnapshot {
    snapshot(&app)
}

/// 检查更新。发现新版本时返回 `phase = available`，不会自动下载或安装。
#[tauri::command]
pub async fn update_check(app: AppHandle) -> Result<UpdateSnapshot, String> {
    if !supported() {
        return Err(UNSUPPORTED.into());
    }
    {
        let mgr = app.state::<UpdateManager>();
        let mut inner = mgr.lock();
        if is_busy(inner.phase) {
            return Err("更新正在进行中，请稍候".into());
        }
        reset_for_check(&mut inner);
    }
    emit_snapshot(&app);

    match fetch_update(&app).await {
        Ok(Some(update)) => {
            {
                let mgr = app.state::<UpdateManager>();
                let mut inner = mgr.lock();
                inner.phase = UpdatePhase::Available;
                inner.version = Some(update.version.clone());
                inner.notes = update.body.as_deref().and_then(truncate_notes);
                inner.published_at = update.date.map(|d| d.unix_timestamp());
            }
            emit_snapshot(&app);
            Ok(snapshot(&app))
        }
        Ok(None) => {
            {
                let mgr = app.state::<UpdateManager>();
                let mut inner = mgr.lock();
                inner.phase = UpdatePhase::UpToDate;
            }
            emit_snapshot(&app);
            Ok(snapshot(&app))
        }
        Err(error) => {
            let message = friendly(&error);
            mark_error(&app, "check", message.clone());
            Err(message)
        }
    }
}

/// 确认版本、下载、验签并安装指定版本。成功后：Windows 上插件会静默启动 NSIS 安装器并退出当前进程，
/// 由安装器以 `/R` 重新拉起应用；其他桌面平台在这里调用 `restart()`。
#[tauri::command]
pub async fn update_install(app: AppHandle, version: String) -> Result<(), String> {
    if !supported() {
        return Err(UNSUPPORTED.into());
    }
    let expected = version.trim().to_string();
    {
        let mgr = app.state::<UpdateManager>();
        let mut inner = mgr.lock();
        prepare_install(&mut inner, &expected)?;
    }
    emit_snapshot(&app);

    // 重新读取清单而不是信任前端缓存的下载地址；清单必须仍然指向用户确认过的版本。
    let update = match fetch_update(&app).await {
        Ok(Some(update)) => update,
        Ok(None) => {
            let message = "更新源已没有可用的新版本，请重新检查更新".to_string();
            mark_error(&app, "prepare", message.clone());
            return Err(message);
        }
        Err(error) => {
            let message = friendly(&error);
            mark_error(&app, "prepare", message.clone());
            return Err(message);
        }
    };
    if update.version != expected {
        let message = "更新清单已发生变化，请重新检查更新".to_string();
        mark_error(&app, "prepare", message.clone());
        return Err(message);
    }

    // 清单已核对：从这里开始才真正进入下载阶段。
    {
        let mgr = app.state::<UpdateManager>();
        let mut inner = mgr.lock();
        inner.phase = UpdatePhase::Downloading;
        inner.downloaded = 0;
        inner.total = None;
    }
    emit_snapshot(&app);

    // 下载阶段：插件在 download() 返回前完成 minisign 验签与版本号绑定校验。
    let app_chunks = app.clone();
    let mut downloaded: u64 = 0;
    let mut last_emit: Option<Instant> = None;
    let app_finish = app.clone();
    let bytes = update
        .download(
            move |chunk_len, content_length| {
                downloaded = downloaded.saturating_add(chunk_len as u64);
                let due = last_emit.map_or(true, |last| last.elapsed() >= PROGRESS_INTERVAL);
                if due {
                    last_emit = Some(Instant::now());
                    {
                        let mgr = app_chunks.state::<UpdateManager>();
                        let mut inner = mgr.lock();
                        inner.downloaded = downloaded;
                        inner.total = content_length;
                    }
                    emit_snapshot(&app_chunks);
                }
            },
            move || {
                {
                    let mgr = app_finish.state::<UpdateManager>();
                    let mut inner = mgr.lock();
                    inner.phase = UpdatePhase::Verifying;
                }
                emit_snapshot(&app_finish);
            },
        )
        .await;
    let bytes = match bytes {
        Ok(bytes) => bytes,
        Err(error) => {
            let mgr = app.state::<UpdateManager>();
            let verifying = mgr.lock().phase == UpdatePhase::Verifying;
            let message = friendly(&error);
            mark_error(
                &app,
                if verifying { "verify" } else { "download" },
                message.clone(),
            );
            return Err(message);
        }
    };

    // 到这里字节已通过验签；install() 内部会再次校验后才交给安装器。
    {
        let mgr = app.state::<UpdateManager>();
        let mut inner = mgr.lock();
        inner.phase = UpdatePhase::Installing;
        if let Some(total) = inner.total {
            inner.downloaded = total;
        }
    }
    emit_snapshot(&app);

    // Debug-only acceptance hook: download + signature verification have already
    // succeeded, but stop before launching the NSIS installer so automated tests
    // never overwrite an installed copy of the app on the developer machine.
    #[cfg(debug_assertions)]
    if std::env::var_os("KEYNEST_E2E_UPDATER_SKIP_INSTALL").is_some() {
        {
            let mgr = app.state::<UpdateManager>();
            let mut inner = mgr.lock();
            inner.phase = UpdatePhase::Restarting;
        }
        emit_snapshot(&app);
        return Ok(());
    }

    if let Err(error) = update.install(&bytes) {
        let message = friendly(&error);
        mark_error(&app, "install", message.clone());
        return Err(message);
    }

    // 仅非 Windows 桌面平台会执行到这里（Windows 的 install 成功时已退出进程）。
    {
        let mgr = app.state::<UpdateManager>();
        let mut inner = mgr.lock();
        inner.phase = UpdatePhase::Restarting;
    }
    emit_snapshot(&app);
    app.restart();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn notes_are_trimmed_and_capped() {
        assert_eq!(truncate_notes("  \n "), None);
        assert_eq!(
            truncate_notes("  修复问题\n新增功能  "),
            Some("修复问题\n新增功能".into())
        );
        let long = "更".repeat(MAX_NOTES_CHARS + 5);
        let capped = truncate_notes(&long).unwrap();
        assert!(capped.ends_with("\n…"));
        assert_eq!(capped.chars().count(), MAX_NOTES_CHARS + 2);
    }

    #[test]
    fn idle_snapshot_serializes_with_camel_case_fields() {
        let snapshot = UpdateSnapshot {
            supported: true,
            phase: UpdatePhase::Idle,
            current_version: "0.7.0".into(),
            version: None,
            notes: None,
            published_at: None,
            downloaded: 0,
            total: None,
            error: None,
            failed_stage: None,
        };
        let json = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(json["phase"], "idle");
        assert_eq!(json["currentVersion"], "0.7.0");
        assert_eq!(json["failedStage"], serde_json::Value::Null);
        assert_eq!(json["publishedAt"], serde_json::Value::Null);
    }

    #[test]
    fn busy_phases_are_guarded() {
        for phase in [
            UpdatePhase::Checking,
            UpdatePhase::Preparing,
            UpdatePhase::Downloading,
            UpdatePhase::Verifying,
            UpdatePhase::Installing,
            UpdatePhase::Restarting,
        ] {
            assert!(is_busy(phase), "{phase:?} should be busy");
        }
        for phase in [
            UpdatePhase::Idle,
            UpdatePhase::Available,
            UpdatePhase::UpToDate,
            UpdatePhase::Error,
        ] {
            assert!(!is_busy(phase), "{phase:?} should be idle-ish");
        }
    }

    #[test]
    fn install_requires_matching_available_version() {
        let mut inner = Inner::default();
        assert!(prepare_install(&mut inner, "0.8.0").is_err());

        inner.phase = UpdatePhase::Available;
        inner.version = Some("0.8.0".into());
        assert!(prepare_install(&mut inner, "0.9.0").is_err());
        assert_eq!(inner.phase, UpdatePhase::Available);

        assert!(prepare_install(&mut inner, "0.8.0").is_ok());
        assert_eq!(inner.phase, UpdatePhase::Preparing);
        assert_eq!(inner.version.as_deref(), Some("0.8.0"));
        assert!(prepare_install(&mut inner, "0.8.0").is_err());
    }

    #[test]
    fn retry_after_download_failure_is_allowed_but_not_after_check_failure() {
        let mut inner = Inner {
            phase: UpdatePhase::Error,
            version: Some("0.8.0".into()),
            failed_stage: Some("verify".into()),
            ..Inner::default()
        };
        assert!(prepare_install(&mut inner, "0.8.0").is_ok());
        assert_eq!(inner.phase, UpdatePhase::Preparing);
        assert_eq!(inner.failed_stage, None);
        assert_eq!(inner.error, None);

        let mut check_failed = Inner {
            phase: UpdatePhase::Error,
            failed_stage: Some("check".into()),
            ..Inner::default()
        };
        assert!(prepare_install(&mut check_failed, "0.8.0").is_err());
        assert_eq!(check_failed.phase, UpdatePhase::Error);

        // 清单刷新（prepare）失败后保留版本号，允许直接重试。
        let mut prepare_failed = Inner {
            phase: UpdatePhase::Error,
            version: Some("0.8.0".into()),
            failed_stage: Some("prepare".into()),
            ..Inner::default()
        };
        assert!(prepare_install(&mut prepare_failed, "0.8.0").is_ok());
        assert_eq!(prepare_failed.phase, UpdatePhase::Preparing);
    }

    #[test]
    fn updater_errors_map_to_actionable_messages() {
        assert!(friendly(&UpdaterError::EmptyEndpoints).contains("更新源"));
        assert!(friendly(&UpdaterError::ReleaseNotFound).contains("更新清单"));
        assert!(friendly(&UpdaterError::TargetsNotFound(
            vec!["windows-x86_64".into()]
        ))
        .contains("当前系统"));
        assert!(friendly(&UpdaterError::SignedVersionMismatch {
            signed: "0.8.0".into(),
            announced: "0.9.0".into(),
        })
        .contains("不一致"));
        assert!(friendly(&UpdaterError::MissingSignedVersion).contains("版本签名"));
        assert!(friendly(&UpdaterError::Network("HTTP 500".into())).contains("下载更新包失败"));
        assert!(friendly(&UpdaterError::InsecureTransportProtocol).contains("HTTPS"));
        assert!(friendly(&UpdaterError::UnsupportedOs).contains("不支持"));
        assert!(friendly(&UpdaterError::InvalidUpdaterFormat).contains("格式"));
    }
}
