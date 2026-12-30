pub mod generator;
mod exit;
pub mod sync;
mod update;
pub mod vault;
mod widget;
pub mod work;
pub use generator::pattern_entropy_bits;
#[doc(hidden)]
pub use generator::random_entropy_bits;

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use crate::{
    generator::{fill_os_random, GeneratedSecret, PatternOptions, RandomOptions},
    sync::{InviteView, SyncEvent, SyncManager, SyncOutcome, SyncView},
    vault::{
        Entry, EntryInput, PasswordHints, RememberedPattern, RememberedPatternInput,
        RevisionResult, UnlockResult, VaultStore,
    },
    work::{NoteInput, TaskInput, WorkspaceView},
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

pub const PRODUCT: &str = "牢坚果";
/// 旧版本使用的应用标识。改为域名反向标识后，仅用于首次启动时复制旧配置目录。
pub const LEGACY_APP_IDENTIFIER: &str = "com.keynest.passwordvault";
static SHUTTING_DOWN: AtomicBool = AtomicBool::new(false);

type CommandResult<T> = Result<T, String>;

/// Kept only to read 0.5/0.6 preference files: `none` marks a legacy
/// passwordless vault, everything else keeps password protection enabled.
/// New vaults are passwordless by default and store `none` as well.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum VerificationMode {
    #[default]
    #[serde(rename = "entry")]
    Entry,
    #[serde(rename = "view")]
    View,
    #[serde(rename = "none")]
    None,
}

pub const DEFAULT_PAGE_ACCOUNTS: &str = "accounts";
pub const DEFAULT_PAGE_TASKS: &str = "tasks";
pub const DEFAULT_PAGE_NOTES: &str = "notes";
pub const WIDGET_LAYER_DESKTOP: &str = "desktop";
pub const WIDGET_LAYER_TOP: &str = "top";
pub const WIDGET_DOCK_LEFT: &str = "left";
pub const WIDGET_DOCK_RIGHT: &str = "right";
pub const WIDGET_DOCK_TOP: &str = "top";
pub const WIDGET_DOCK_BOTTOM: &str = "bottom";
pub const EXIT_MODE_DIRECT: &str = "direct";
pub const EXIT_MODE_TRAY: &str = "tray";

/// Normalize how closing the main window behaves when no prompt is shown:
/// `direct` quits the app, `tray` hides it into the system tray.
pub fn normalize_exit_mode(value: &str) -> &'static str {
    if value.trim().eq_ignore_ascii_case(EXIT_MODE_TRAY) {
        EXIT_MODE_TRAY
    } else {
        EXIT_MODE_DIRECT
    }
}

/// Widget z-order mode. `desktop` keeps the card in the desktop layer: it is
/// a non-activating tool window sunk to the bottom of the normal window stack,
/// so ordinary app windows cover it and it is visible again whenever the
/// desktop is. `top` is an ordinary always-on-top card above every window.
pub fn normalize_widget_layer(value: &str) -> &'static str {
    if value.trim().eq_ignore_ascii_case(WIDGET_LAYER_TOP) {
        WIDGET_LAYER_TOP
    } else {
        WIDGET_LAYER_DESKTOP
    }
}

/// Normalize the screen edge a widget is docked to. An empty string means the
/// card is floating freely.
pub fn normalize_widget_dock(value: &str) -> &'static str {
    match value.trim().to_ascii_lowercase().as_str() {
        WIDGET_DOCK_LEFT => WIDGET_DOCK_LEFT,
        WIDGET_DOCK_RIGHT => WIDGET_DOCK_RIGHT,
        WIDGET_DOCK_TOP => WIDGET_DOCK_TOP,
        WIDGET_DOCK_BOTTOM => WIDGET_DOCK_BOTTOM,
        _ => "",
    }
}

/// A task or note pinned to the desktop as a small card. Only a local view
/// preference: never synced and never contains decrypted content.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WidgetPref {
    pub kind: String,
    pub id: String,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub width: Option<f64>,
    pub height: Option<f64>,
    /// Legacy 0.7.0 always-on-top flag. New code keeps it in sync with `layer`
    /// (`pinned == true` means `top`) while older preference files without a
    /// `layer` value are migrated from it.
    #[serde(default = "default_true")]
    pub pinned: bool,
    /// `desktop` (default for new widgets) or `top`. Empty in 0.7.0 files.
    #[serde(default)]
    pub layer: String,
    /// Whether the widget is collapsed into a compact edge strip.
    #[serde(default)]
    pub collapsed: bool,
    /// Edge the widget snapped to: `left`, `right`, `top`, `bottom` or empty.
    #[serde(default)]
    pub dock: String,
    /// Logical position of the compact strip while collapsed. The regular
    /// `x`/`y`/`width`/`height` stay reserved for the expanded card.
    #[serde(default)]
    pub collapsed_x: Option<f64>,
    #[serde(default)]
    pub collapsed_y: Option<f64>,
}

impl WidgetPref {
    /// Effective z-order for this widget, including migration of 0.7.0
    /// preferences that only stored the old `pinned` boolean.
    pub fn effective_layer(&self) -> &'static str {
        match self.layer.trim() {
            WIDGET_LAYER_TOP => WIDGET_LAYER_TOP,
            WIDGET_LAYER_DESKTOP => WIDGET_LAYER_DESKTOP,
            _ if self.pinned => WIDGET_LAYER_TOP,
            _ => WIDGET_LAYER_DESKTOP,
        }
    }
}

fn default_true() -> bool {
    true
}

/// Device-local preferences. Only UI/runtime choices live here; vault data
/// (including remembered generator rules) stays encrypted in the vault.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LocalPreferences {
    pub vault_path: Option<String>,
    /// Kept for 0.5/0.6 preference files. `none` marks a legacy passwordless
    /// vault; new vaults are passwordless by default and store `none` as well.
    pub verification_mode: VerificationMode,
    // Device token wrapping the Vault Key while password protection is off.
    // Stored in plaintext in device preferences; never synced.
    pub passwordless_token: Option<String>,
    /// Landing page after unlocking: accounts (default), tasks or notes.
    pub default_page: String,
    /// Default layer for newly pinned widgets and the layer applied to every
    /// existing widget when changed from settings: `desktop` or `top`.
    pub widget_layer: String,
    /// What closing the main window does when the exit prompt is disabled:
    /// `direct` quits the app, `tray` hides it into the system tray.
    pub exit_mode: String,
    /// Whether closing the main window asks first. Defaults to true.
    pub ask_on_exit: bool,
    /// Locally pinned desktop widgets for tasks and notes.
    pub widgets: Vec<WidgetPref>,
}

impl Default for LocalPreferences {
    fn default() -> Self {
        Self {
            vault_path: None,
            verification_mode: VerificationMode::None,
            passwordless_token: None,
            default_page: DEFAULT_PAGE_ACCOUNTS.to_owned(),
            widget_layer: WIDGET_LAYER_DESKTOP.to_owned(),
            exit_mode: EXIT_MODE_DIRECT.to_owned(),
            ask_on_exit: true,
            widgets: Vec::new(),
        }
    }
}

pub fn normalize_page(value: &str) -> String {
    match value.trim() {
        DEFAULT_PAGE_TASKS => DEFAULT_PAGE_TASKS.to_owned(),
        DEFAULT_PAGE_NOTES => DEFAULT_PAGE_NOTES.to_owned(),
        _ => DEFAULT_PAGE_ACCOUNTS.to_owned(),
    }
}

fn load_preferences(path: &PathBuf) -> LocalPreferences {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save_preferences(path: &PathBuf, preferences: &LocalPreferences) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| "无法写入本机设置目录".to_string())?;
    }
    let bytes =
        serde_json::to_vec_pretty(preferences).map_err(|_| "无法保存本机设置".to_string())?;
    fs::write(path, bytes).map_err(|_| "无法保存本机设置，请检查目录权限".to_string())
}

pub struct AppState {
    vault: Arc<VaultStore>,
    sync: Arc<SyncManager>,
    // Short-lived brute-force lockout for the single master password. The
    // master password itself is never retained by the desktop layer.
    access_lockout: std::sync::Mutex<AccessGate>,
    preferences_path: PathBuf,
    preferences: Mutex<LocalPreferences>,
    /// Short grace window while focus deliberately moves between our own
    /// windows (for example when a desktop widget is created or restored).
    pub(crate) focus_grace_until: Mutex<Option<Instant>>,
}
#[derive(Default)]
pub struct AccessGate {
    failures: u8,
    retry_at: Option<std::time::Instant>,
}

impl AppState {
    pub(crate) fn suppress_autolock_for(&self, millis: u64) {
        *self
            .focus_grace_until
            .lock()
            .unwrap_or_else(|e| e.into_inner()) =
            Some(Instant::now() + Duration::from_millis(millis));
    }
    pub(crate) fn autolock_suppressed(&self) -> bool {
        self.focus_grace_until
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_some_and(|until| until > Instant::now())
    }
    fn prefs_snapshot(&self) -> LocalPreferences {
        self.preferences
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
    /// An old 0.5/0.6 vault opened in the removed "免密模式" is recognised by
    /// its local slot plus the explicit `none` preference and device token.
    /// Everything else without a schema 7 passwordless envelope is protected.
    fn legacy_passwordless(raw: &serde_json::Value, prefs: &LocalPreferences) -> bool {
        raw["initialized"] == serde_json::json!(true)
            && raw["schema"].as_u64() != Some(7)
            && raw["hasLocalSlot"] == serde_json::json!(true)
            && prefs.verification_mode == VerificationMode::None
            && prefs
                .passwordless_token
                .as_deref()
                .is_some_and(|token| !token.is_empty())
    }
    fn password_protected_from(&self, raw: &serde_json::Value) -> bool {
        if raw["initialized"] != serde_json::json!(true) {
            return false;
        }
        if raw["schema"].as_u64() == Some(7) {
            return raw["hasPasswordSlot"] == serde_json::json!(true);
        }
        !Self::legacy_passwordless(raw, &self.prefs_snapshot())
    }
    fn password_protected(&self) -> bool {
        self.vault
            .status()
            .map(|raw| self.password_protected_from(&raw))
            .unwrap_or(true)
    }
    /// Device-level silent unlock for passwordless vaults. Requires both the
    /// device token in preferences and the matching local slot in the vault.
    fn try_silent_unlock(&self) -> Result<UnlockResult, String> {
        let token = self
            .prefs_snapshot()
            .passwordless_token
            .filter(|token| !token.is_empty())
            .ok_or("本机免密凭证缺失，请从备份恢复本机设置，或重新创建保险库")?;
        let result = self.vault.unlock_local(&token)?;
        let _ = self.sync.ensure_listener(self.vault.clone());
        Ok(result)
    }
    fn status_payload(&self) -> Result<serde_json::Value, String> {
        let raw = self.vault.status()?;
        let protected = self.password_protected_from(&raw);
        let mut vault_view = raw.clone();
        if let Some(object) = vault_view.as_object_mut() {
            object.insert("passwordProtected".into(), serde_json::json!(protected));
            let hint = if protected {
                raw.pointer("/hints/masterHint")
                    .cloned()
                    .unwrap_or(serde_json::Value::Null)
            } else {
                serde_json::Value::Null
            };
            object.insert("hints".into(), serde_json::json!({ "masterHint": hint }));
        }
        let prefs = self.prefs_snapshot();
        Ok(serde_json::json!({
            "version": env!("CARGO_PKG_VERSION"),
            "product": PRODUCT,
            "passwordProtected": protected,
            "verificationMode": if protected { "entry" } else { "none" },
            "defaultPage": normalize_page(&prefs.default_page),
            "widgetLayer": normalize_widget_layer(&prefs.widget_layer),
            "exitMode": normalize_exit_mode(&prefs.exit_mode),
            "askOnExit": prefs.ask_on_exit,
            "widgets": prefs.widgets,
            "vault": vault_view,
        }))
    }
}

fn with_access_verification<T>(
    state: &AppState,
    attempt: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let mut gate = state
        .access_lockout
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(until) = gate.retry_at {
        let wait = until.saturating_duration_since(Instant::now());
        if !wait.is_zero() {
            return Err(format!(
                "登录保护：请等待 {:.1} 秒后再试",
                wait.as_secs_f64()
            ));
        }
    }
    match attempt() {
        Ok(result) => {
            *gate = AccessGate::default();
            Ok(result)
        }
        Err(error) => {
            if error == "主密码不正确" {
                gate.failures = gate.failures.saturating_add(1);
                if gate.failures >= 3 {
                    gate.retry_at = Some(Instant::now() + Duration::from_secs(15));
                } else {
                    gate.retry_at = None;
                }
                return Err(format!(
                    "主密码不正确（连续验证次数：{}），请核对后重试",
                    gate.failures
                ));
            }
            Err(error)
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PasswordPreview {
    password: GeneratedSecret,
    strength: PasswordMetrics,
}

#[derive(Serialize)]
pub struct PasswordMetrics {
    entropy_bits: Option<f64>,
    label: &'static str,
    detail: &'static str,
}

fn metrics(entropy_bits: f64, is_pattern: bool) -> PasswordMetrics {
    if is_pattern {
        PasswordMetrics {
            entropy_bits: Some(entropy_bits),
            detail: "可复现组合；网站加入校验规则后可能失效",
            label: "模式密码",
        }
    } else {
        let label = if entropy_bits >= 70.0 {
            "较强"
        } else if entropy_bits >= 45.0 {
            "中等"
        } else {
            "较弱"
        };
        PasswordMetrics {
            entropy_bits: Some(entropy_bits),
            detail: "随机生成 · 不经过网络",
            label,
        }
    }
}

pub fn initialize(
    path: PathBuf,
    fixed_path: bool,
    preferences_path: PathBuf,
) -> Result<AppState, String> {
    let preferences = load_preferences(&preferences_path);
    Ok(AppState {
        vault: Arc::new(VaultStore::new(path, fixed_path)),
        sync: Arc::new(SyncManager::new()),
        access_lockout: Default::default(),
        preferences_path,
        preferences: Mutex::new(preferences),
        focus_grace_until: Mutex::new(None),
    })
}

pub fn app_paths(app: &AppHandle) -> (PathBuf, PathBuf) {
    let config = app
        .path()
        .app_config_dir()
        .unwrap_or_else(|_| PathBuf::from("."));
    // Automated acceptance must never change the mode of the user's real
    // installed profile. Release builds ignore this debug-only override.
    #[cfg(debug_assertions)]
    if let Some(path) = std::env::var_os("KEYNEST_E2E_PREFERENCES_PATH") {
        return (config.join("vault.kv"), PathBuf::from(path));
    }
    (config.join("vault.kv"), config.join("preferences.json"))
}

fn copy_profile_dir(src: &Path, dst: &Path) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("创建迁移目录失败：{e}"))?;
    for entry in fs::read_dir(src).map_err(|e| format!("读取旧配置目录失败：{e}"))? {
        let entry = entry.map_err(|e| format!("读取旧配置目录条目失败：{e}"))?;
        let file_type = entry
            .file_type()
            .map_err(|e| format!("读取配置条目类型失败：{e}"))?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_profile_dir(&from, &to)?;
        } else if file_type.is_file() {
            fs::copy(&from, &to).map_err(|e| format!("复制 {} 失败：{e}", from.display()))?;
        }
        // 符号链接等特殊文件不复制，避免把外部路径带入新配置目录。
    }
    Ok(())
}

/// 把旧应用标识目录下的本机资料复制到新标识目录（仅首次迁移）。
///
/// 只有目标目录尚无 `preferences.json` / `vault.kv`，且旧目录至少包含其一时才复制；
/// 复制包含保险库备份文件与 `<保险库>.materials` 资料目录。旧目录保持原样不删除，
/// 目标目录里已有的同名条目不会被覆盖。成功执行复制时返回 `Ok(true)`。
pub fn migrate_legacy_profile(legacy_dir: &Path, target_dir: &Path) -> Result<bool, String> {
    if legacy_dir == target_dir || !legacy_dir.is_dir() {
        return Ok(false);
    }
    if target_dir.join("preferences.json").exists() || target_dir.join("vault.kv").exists() {
        return Ok(false);
    }
    if !legacy_dir.join("preferences.json").exists() && !legacy_dir.join("vault.kv").exists() {
        return Ok(false);
    }
    let target_name = target_dir
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("profile");
    let staging =
        target_dir.with_file_name(format!("{target_name}.migrating-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staging);
    let result = (|| -> Result<(), String> {
        copy_profile_dir(legacy_dir, &staging)?;
        fs::create_dir_all(target_dir).map_err(|e| format!("创建新配置目录失败：{e}"))?;
        for entry in fs::read_dir(&staging).map_err(|e| format!("读取迁移暂存目录失败：{e}"))?
        {
            let entry = entry.map_err(|e| format!("读取迁移暂存条目失败：{e}"))?;
            let to = target_dir.join(entry.file_name());
            if to.exists() {
                continue;
            }
            if fs::rename(entry.path(), &to).is_err() {
                let file_type = entry
                    .file_type()
                    .map_err(|e| format!("读取迁移条目类型失败：{e}"))?;
                if file_type.is_file() {
                    fs::copy(entry.path(), &to)
                        .map_err(|e| format!("写入 {} 失败：{e}", to.display()))?;
                }
            }
        }
        Ok(())
    })();
    let _ = fs::remove_dir_all(&staging);
    result.map(|_| true)
}

/// 由新的应用标识目录启动时，把旧标识目录的本机资料复制过来。
/// Debug 验收使用隔离的 `KEYNEST_E2E_PREFERENCES_PATH`，不得触碰真实用户配置。
fn migrate_legacy_config_dir(app: &AppHandle) {
    #[cfg(debug_assertions)]
    if std::env::var_os("KEYNEST_E2E_PREFERENCES_PATH").is_some() {
        return;
    }
    let (Ok(base), Ok(target)) = (app.path().config_dir(), app.path().app_config_dir()) else {
        return;
    };
    let legacy = base.join(LEGACY_APP_IDENTIFIER);
    let _ = migrate_legacy_profile(&legacy, &target);
}

#[tauri::command]
async fn bootstrap(state: State<'_, AppState>) -> CommandResult<serde_json::Value> {
    state.status_payload()
}

/// Create a brand-new passwordless vault. No password is asked for: a random
/// device token wraps the Vault Key and opening the app needs no input.
#[tauri::command]
async fn initialize_vault(state: State<'_, AppState>) -> CommandResult<UnlockResult> {
    {
        let mut gate = state
            .access_lockout
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *gate = AccessGate::default();
    }
    let mut token = [0u8; 32];
    fill_os_random(&mut token)?;
    let previous = state.prefs_snapshot();
    let mut next = previous.clone();
    next.verification_mode = VerificationMode::None;
    next.passwordless_token = Some(STANDARD.encode(token));
    // Persist the device token first; if the vault file cannot be created the
    // previous preferences are restored so no stale token is left behind.
    save_preferences(&state.preferences_path, &next)?;
    *state.preferences.lock().unwrap_or_else(|e| e.into_inner()) = next;
    let result = match state.vault.create_passwordless(&token) {
        Ok(result) => result,
        Err(error) => {
            let _ = save_preferences(&state.preferences_path, &previous);
            *state.preferences.lock().unwrap_or_else(|e| e.into_inner()) = previous;
            return Err(error);
        }
    };
    let _ = state.sync.ensure_listener(state.vault.clone());
    Ok(result)
}

#[tauri::command]
async fn unlock_vault(state: State<'_, AppState>, password: String) -> CommandResult<UnlockResult> {
    let result = with_access_verification(&state, || state.vault.unlock(&password))?;
    let _ = state.sync.ensure_listener(state.vault.clone());
    // A password unlock always means the vault is now protected by its single
    // master password. Normalise stale preferences left by older versions.
    let previous = state.prefs_snapshot();
    if previous.verification_mode != VerificationMode::Entry
        || previous.passwordless_token.is_some()
    {
        let mut next = previous;
        next.verification_mode = VerificationMode::Entry;
        next.passwordless_token = None;
        if save_preferences(&state.preferences_path, &next).is_ok() {
            *state.preferences.lock().unwrap_or_else(|e| e.into_inner()) = next;
        }
    }
    Ok(result)
}

/// Silent unlock for passwordless vaults (the default). Requires both the
/// stored random device token and the matching AES-GCM wrapped-key slot in the
/// vault. Never opens a vault that has password protection enabled.
#[tauri::command]
async fn unlock_passwordless(state: State<'_, AppState>) -> CommandResult<UnlockResult> {
    let raw = state.vault.status()?;
    if !raw["initialized"].as_bool().unwrap_or(false) {
        return Err("保险库尚未创建".into());
    }
    if state.password_protected_from(&raw) {
        return Err("当前已开启密码保护，请输入主密码解锁".into());
    }
    let result = state.try_silent_unlock()?;
    *state
        .access_lockout
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = AccessGate::default();
    Ok(result)
}

#[tauri::command]
async fn lock_vault(state: State<'_, AppState>) -> CommandResult<serde_json::Value> {
    state.sync.lock_vault();
    state.vault.lock();
    state.vault.status()
}

/// Explicitly switch on password protection. The vault must be unlocked and
/// currently passwordless. Only one master password exists from now on; the
/// device token is cleared from preferences and the local slot from the vault.
#[tauri::command]
async fn enable_password_protection(
    state: State<'_, AppState>,
    master: String,
) -> CommandResult<serde_json::Value> {
    let raw = state.vault.status()?;
    if raw["unlocked"] != serde_json::json!(true) {
        return Err("请先解锁保险库".into());
    }
    if state.password_protected_from(&raw) {
        return Err("密码保护已经开启；如需更改请使用“修改主密码”".into());
    }
    state.vault.enable_password(&master)?;
    let previous = state.prefs_snapshot();
    let mut next = previous;
    next.verification_mode = VerificationMode::Entry;
    next.passwordless_token = None;
    // The vault no longer holds a local slot, so a stale on-disk token could
    // not open it. Still persist the cleared token (best effort) and keep the
    // in-memory preferences authoritative.
    // Best effort: the in-memory preferences are authoritative for this run.
    let _ = save_preferences(&state.preferences_path, &next);
    *state.preferences.lock().unwrap_or_else(|e| e.into_inner()) = next;
    *state
        .access_lockout
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = AccessGate::default();
    state.status_payload()
}

/// Switch password protection off after confirming the current master
/// password. The master slot and its public hint are removed and a fresh
/// device token takes their place, so opening the app needs no password again.
#[tauri::command]
async fn disable_password_protection(
    state: State<'_, AppState>,
    master: String,
) -> CommandResult<serde_json::Value> {
    let raw = state.vault.status()?;
    if raw["unlocked"] != serde_json::json!(true) {
        return Err("请先解锁保险库".into());
    }
    if !state.password_protected_from(&raw) {
        return Err("当前未开启密码保护".into());
    }
    with_access_verification(&state, || state.vault.authorize_master(&master))?;
    let mut token = [0u8; 32];
    fill_os_random(&mut token)?;
    let previous = state.prefs_snapshot();
    let mut next = previous.clone();
    next.verification_mode = VerificationMode::None;
    next.passwordless_token = Some(STANDARD.encode(token));
    // Persist the fresh device token before rewriting the vault, then roll the
    // preferences back if the vault rewrite fails.
    save_preferences(&state.preferences_path, &next)?;
    if let Err(error) = state.vault.disable_password(&master, &token) {
        let _ = save_preferences(&state.preferences_path, &previous);
        return Err(error);
    }
    *state.preferences.lock().unwrap_or_else(|e| e.into_inner()) = next;
    *state
        .access_lockout
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = AccessGate::default();
    let _ = state.sync.ensure_listener(state.vault.clone());
    state.status_payload()
}

#[tauri::command]
async fn change_master(
    state: State<'_, AppState>,
    current: String,
    next: String,
) -> CommandResult<RevisionResult> {
    state.vault.change_master(&current, &next)
}

#[tauri::command]
async fn set_password_hints(
    state: State<'_, AppState>,
    master: String,
    master_hint: Option<String>,
) -> CommandResult<PasswordHints> {
    state
        .vault
        .set_password_hints(&master, master_hint.as_deref())
}

/// Save the device-local landing page. Accepts only the three module keys.
#[tauri::command]
async fn set_default_page(
    state: State<'_, AppState>,
    page: String,
) -> CommandResult<serde_json::Value> {
    let normalized = match page.trim() {
        DEFAULT_PAGE_ACCOUNTS => DEFAULT_PAGE_ACCOUNTS,
        DEFAULT_PAGE_TASKS => DEFAULT_PAGE_TASKS,
        DEFAULT_PAGE_NOTES => DEFAULT_PAGE_NOTES,
        _ => return Err("默认展示页面无效，只支持账户管理、任务管理或笔记管理".into()),
    };
    let mut next = state.prefs_snapshot();
    next.default_page = normalized.to_owned();
    save_preferences(&state.preferences_path, &next)?;
    *state.preferences.lock().unwrap_or_else(|e| e.into_inner()) = next;
    Ok(serde_json::json!({ "defaultPage": normalized }))
}

#[tauri::command]
async fn create_entry(state: State<'_, AppState>, entry: EntryInput) -> CommandResult<Entry> {
    state.vault.create_entry(entry)
}
#[tauri::command]
async fn update_entry(
    state: State<'_, AppState>,
    id: String,
    entry: EntryInput,
) -> CommandResult<Entry> {
    state.vault.update_entry(&id, entry)
}
#[tauri::command]
async fn delete_entry(state: State<'_, AppState>, id: String) -> CommandResult<()> {
    state.vault.delete_entry(&id)?;
    Ok(())
}

#[tauri::command]
async fn patterns_list(state: State<'_, AppState>) -> CommandResult<Vec<RememberedPattern>> {
    state.vault.remembered_patterns()
}

#[derive(Serialize)]
struct PatternRememberResult {
    patterns: Vec<RememberedPattern>,
    saved: RememberedPattern,
}

#[tauri::command]
async fn pattern_remember(
    state: State<'_, AppState>,
    input: RememberedPatternInput,
) -> CommandResult<PatternRememberResult> {
    let (patterns, saved) = state.vault.remember_pattern(input)?;
    Ok(PatternRememberResult { patterns, saved })
}

#[tauri::command]
async fn pattern_forget(
    state: State<'_, AppState>,
    id: String,
) -> CommandResult<Vec<RememberedPattern>> {
    state.vault.forget_pattern(&id)
}

#[tauri::command]
async fn generate_random_password(options: RandomOptions) -> CommandResult<PasswordPreview> {
    options.validate()?;
    let password = generator::generate_random(&options)?;
    let metrics = metrics(generator::random_entropy_bits(&options), false);
    Ok(PasswordPreview {
        password,
        strength: metrics,
    })
}

#[tauri::command]
async fn generate_pattern_password(options: PatternOptions) -> CommandResult<PasswordPreview> {
    let password = generator::generate_pattern(&options)?;
    let metrics = metrics(generator::pattern_entropy_bits(&options)?, true);
    Ok(PasswordPreview {
        password,
        strength: metrics,
    })
}

#[tauri::command]
async fn recover_vault(state: State<'_, AppState>) -> CommandResult<serde_json::Value> {
    state.vault.recover()
}

#[tauri::command]
async fn work_get(state: State<'_, AppState>) -> CommandResult<WorkspaceView> {
    state.vault.workspace()
}

#[tauri::command]
async fn work_task_create(
    state: State<'_, AppState>,
    input: TaskInput,
) -> CommandResult<WorkspaceView> {
    state.vault.create_task(input)
}

#[tauri::command]
async fn work_task_update(
    state: State<'_, AppState>,
    id: String,
    input: TaskInput,
) -> CommandResult<WorkspaceView> {
    state.vault.update_task(&id, input)
}

#[tauri::command]
async fn work_task_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> CommandResult<WorkspaceView> {
    let full = state.vault.delete_task(&id)?;
    widget::cleanup_for_deleted(&app, "task", &id);
    Ok(full)
}

#[tauri::command]
async fn work_note_create(
    state: State<'_, AppState>,
    input: NoteInput,
) -> CommandResult<WorkspaceView> {
    state.vault.create_note(input)
}

#[tauri::command]
async fn work_note_update(
    state: State<'_, AppState>,
    id: String,
    input: NoteInput,
) -> CommandResult<WorkspaceView> {
    state.vault.update_note(&id, input)
}

#[tauri::command]
async fn work_note_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> CommandResult<WorkspaceView> {
    let full = state.vault.delete_note(&id)?;
    widget::cleanup_for_deleted(&app, "note", &id);
    Ok(full)
}

#[tauri::command]
async fn work_material_detach(
    state: State<'_, AppState>,
    owner_kind: String,
    owner_id: String,
    material_id: String,
) -> CommandResult<WorkspaceView> {
    state
        .vault
        .detach_material(&owner_kind, &owner_id, &material_id)
}

#[tauri::command]
async fn work_material_pick(
    app: AppHandle,
    state: State<'_, AppState>,
    owner_kind: String,
    owner_id: String,
    mode: String,
) -> CommandResult<Option<WorkspaceView>> {
    #[cfg(windows)]
    {
        let mode_label = crate::work::MaterialMode::parse(&mode)
            .map(|m| m.label())
            .unwrap_or("挂载资料");
        let owner = app.get_webview_window("main").ok_or("找不到主窗口")?;
        // Debug acceptance hook: when explicitly pointed at a fixture folder,
        // drive the real attach command without an interactive OS dialog.
        // Release builds never read this variable and always show rfd.
        #[cfg(debug_assertions)]
        let fixture = std::env::var_os("KEYNEST_E2E_ATTACH_DIR").map(|dir| {
            let name = match mode.as_str() {
                "link" => "link-source.txt",
                "copy" => "copy-source.txt",
                "move" => "move-source.txt",
                _ => "missing-source.txt",
            };
            PathBuf::from(dir).join(name)
        });
        #[cfg(not(debug_assertions))]
        let fixture: Option<PathBuf> = None;
        let chosen = if let Some(path) = fixture {
            Some(path)
        } else {
            rfd::FileDialog::new()
                .set_parent(&owner)
                .set_title(format!("{mode_label}（每次选择一个普通文件）"))
                .pick_file()
        };
        let Some(path) = chosen else {
            return Ok(None);
        };
        let full = state
            .vault
            .attach_material_path(&owner_kind, &owner_id, &mode, &path)?;
        Ok(Some(full))
    }
    #[cfg(not(windows))]
    {
        let _ = (app, owner_kind, owner_id, mode);
        Err("本机文件挂载仅在桌面版提供；手机端会同步并显示资料名称".into())
    }
}

#[tauri::command]
async fn work_material_bind(
    app: AppHandle,
    state: State<'_, AppState>,
    owner_kind: String,
    owner_id: String,
    material_id: String,
    mode: String,
) -> CommandResult<Option<WorkspaceView>> {
    #[cfg(windows)]
    {
        let mode_label = crate::work::MaterialMode::parse(&mode)
            .map(|m| m.label())
            .unwrap_or("在本机关联资料");
        let owner = app.get_webview_window("main").ok_or("找不到主窗口")?;
        #[cfg(debug_assertions)]
        let fixture = std::env::var_os("KEYNEST_E2E_ATTACH_DIR")
            .map(|dir| PathBuf::from(dir).join("bind-source.txt"));
        #[cfg(not(debug_assertions))]
        let fixture: Option<PathBuf> = None;
        let chosen = if let Some(path) = fixture {
            Some(path)
        } else {
            rfd::FileDialog::new()
                .set_parent(&owner)
                .set_title(format!("{mode_label}"))
                .pick_file()
        };
        let Some(path) = chosen else {
            return Ok(None);
        };
        let full =
            state
                .vault
                .bind_material_path(&owner_kind, &owner_id, &material_id, &mode, &path)?;
        Ok(Some(full))
    }
    #[cfg(not(windows))]
    {
        let _ = (app, owner_kind, owner_id, material_id, mode);
        Err("本机文件挂载仅在桌面版提供；手机端会同步并显示资料名称".into())
    }
}

#[tauri::command]
async fn choose_vault_path(
    app: AppHandle,
    state: State<'_, AppState>,
) -> CommandResult<Option<serde_json::Value>> {
    if state.vault.status().is_ok_and(|v| v["unlocked"] == true) {
        return Err("请先锁定保险库，再切换数据文件".into());
    }
    state.sync.lock_vault();
    #[cfg(windows)]
    {
        let owner = app.get_webview_window("main").ok_or("找不到主窗口")?;
        let Some(path) = rfd::FileDialog::new()
            .set_parent(&owner)
            .set_title("选择保险库（未选择已有文件时可保存为新保险库）")
            .add_filter("牢坚果加密保险库", &["kv"])
            .set_file_name("vault.kv")
            .save_file()
        else {
            return Ok(None);
        };
        let saved_path = path.to_string_lossy().into_owned();
        let prefs_path = state.preferences_path.clone();
        let base_prefs = state
            .preferences
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let switched = state.vault.switch_path(path, |selected| {
            let mut prefs = base_prefs.clone();
            prefs.vault_path = Some(selected.to_string_lossy().into_owned());
            save_preferences(&prefs_path, &prefs).map_err(|_| "无法写入数据位置设置".to_string())
        })?;
        state
            .preferences
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .vault_path = Some(saved_path);
        Ok(Some(switched))
    }
    #[cfg(not(windows))]
    Ok(None)
}

fn sync_view(manager: &SyncManager, vault: &VaultStore) -> Result<SyncView, String> {
    manager.enriched_view(vault)
}

#[tauri::command]
async fn sync_status(state: State<'_, AppState>) -> CommandResult<SyncView> {
    sync_view(&state.sync, &state.vault)
}
#[tauri::command]
async fn sync_device_name(state: State<'_, AppState>, name: String) -> CommandResult<SyncView> {
    state.sync.rename_device(&state.vault, &name)
}
#[tauri::command]
async fn sync_start_invite(state: State<'_, AppState>, name: String) -> CommandResult<InviteView> {
    state.sync.start_host(state.vault.clone(), &name)
}
#[tauri::command]
async fn sync_invite(state: State<'_, AppState>) -> CommandResult<Option<InviteView>> {
    state.sync.invite_view(&state.vault)
}
#[tauri::command]
async fn sync_cancel_invite(state: State<'_, AppState>) -> CommandResult<SyncView> {
    state.sync.cancel_host();
    state.sync.enriched_view(&state.vault)
}
#[tauri::command]
async fn sync_accept_pending(
    state: State<'_, AppState>,
    device_id: String,
) -> CommandResult<SyncView> {
    let _v = state.sync.accept_pending(&state.vault, &device_id)?;
    state.sync.enriched_view(&state.vault)
}
#[tauri::command]
async fn sync_reject_pending(
    state: State<'_, AppState>,
    device_id: String,
) -> CommandResult<SyncView> {
    let _ = state.sync.reject_pending(&state.vault, &device_id)?;
    state.sync.enriched_view(&state.vault)
}
#[tauri::command]
async fn sync_remove_peer(
    state: State<'_, AppState>,
    device_id: String,
) -> CommandResult<SyncView> {
    state.sync.remove_peer(&state.vault, &device_id)
}
#[tauri::command]
async fn sync_now(state: State<'_, AppState>, target: String) -> CommandResult<SyncOutcome> {
    state
        .sync
        .sync_with(state.vault.clone(), target, None)
        .await
}
#[tauri::command]
async fn sync_pair(state: State<'_, AppState>, code: String) -> CommandResult<SyncOutcome> {
    let vault = state.vault.clone();
    let manager = state.sync.clone();
    tauri::async_runtime::spawn_blocking(move || manager.pair_with_invite(&vault, &code))
        .await
        .map_err(|e| format!("配对任务失败：{e}"))?
}
#[tauri::command]
async fn sync_events(state: State<'_, AppState>) -> CommandResult<Vec<SyncEvent>> {
    Ok(state.sync.events())
}
#[tauri::command]
async fn sync_entries(state: State<'_, AppState>) -> CommandResult<Vec<Entry>> {
    state.vault.entries()
}
#[tauri::command]
async fn sync_rescan(state: State<'_, AppState>) -> CommandResult<Vec<Entry>> {
    state.vault.reload_if_changed()
}

#[tauri::command]
fn android_lock_on_pause(state: State<'_, AppState>, app: tauri::AppHandle) -> bool {
    state.sync.lock_vault();
    let locked = state.vault.lock_if_unlocked();
    // The webview may already be hidden. Tell the UI to erase decrypted fields
    // as soon as it is scheduled again instead of waiting for a manual lock.
    if locked {
        let _ = app.emit("vault-locked", ());
    }
    locked
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() -> Result<(), String> {
    #[cfg(not(target_os = "android"))]
    let explicit = {
        let args: Vec<String> = std::env::args().collect();
        args.iter()
            .position(|s| s == "--vault")
            .map(|i| {
                args.get(i + 1)
                    .filter(|p| !p.trim().is_empty())
                    .map(PathBuf::from)
                    .ok_or_else(|| "--vault 后需要填写保险库文件的完整路径".to_string())
            })
            .transpose()?
    };
    #[cfg(target_os = "android")]
    let explicit: Option<PathBuf> = None;
    let fixed_path = explicit.is_some();
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build());
    #[cfg(mobile)]
    let builder = builder.plugin(tauri_plugin_barcode_scanner::init());
    let app = builder
        .on_page_load(|webview, _payload| {
            let handle = webview.app_handle().clone();
            let _ = handle.emit("sync-ready", ());
            #[cfg(target_os = "android")]
            let _ = webview.eval("document.addEventListener(\"visibilitychange\",()=>{if(document.hidden){window.__keynestAndroidLock?.();}});window.addEventListener(\"pagehide\",()=>{window.__keynestAndroidLock?.();});");
        })
        .setup(move |app| {
            let (default_vault, preferences_path) = app_paths(app.handle());
            migrate_legacy_config_dir(app.handle());
            let path = if let Some(path) = explicit.as_ref() {
                path.clone()
            } else {
                load_preferences(&preferences_path)
                    .vault_path
                    .map(PathBuf::from)
                    .unwrap_or(default_vault)
            };
            let state = initialize(path, fixed_path, preferences_path)?;
            app.manage(state);
            app.manage(update::UpdateManager::default());
            exit::setup_tray(app.handle())?;
            // Forward manager events to JS (pending requests can arrive while
            // the sync panel is closed). The manager never emits secrets.
            let sync_app = app.handle().clone();
            std::thread::Builder::new().name("keynest-sync-events".into()).spawn(move || loop {
                let events = sync_app.state::<AppState>().sync.events();
                for event in events { let _ = sync_app.emit("sync-event", event); }
                std::thread::sleep(std::time::Duration::from_millis(300));
            }).map_err(|e| e.to_string())?;
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                let event_app = app.handle().clone();
                let event_window = window.clone();
                // Debug-only hook for the two-instance sync acceptance test:
                // two windows on one desktop would otherwise lock each other.
                // Release builds never read this variable and always auto-lock.
                let e2e_keep_unlocked = cfg!(debug_assertions)
                    && std::env::var_os("KEYNEST_E2E_KEEP_UNLOCKED").is_some();
                window.on_window_event(move |event| match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        if SHUTTING_DOWN.load(Ordering::SeqCst) {
                            return;
                        }
                        let prefs = event_app
                            .try_state::<AppState>()
                            .map(|state| state.prefs_snapshot())
                            .unwrap_or_default();
                        if prefs.ask_on_exit {
                            // Keep the window alive and let the frontend show
                            // the "确认退出嘛？" dialog.
                            api.prevent_close();
                            exit::show_main_window(&event_app);
                            let _ = event_app.emit("exit-requested", ());
                        } else if normalize_exit_mode(&prefs.exit_mode) == EXIT_MODE_TRAY {
                            api.prevent_close();
                            exit::hide_main_to_tray(&event_app);
                        } else {
                            SHUTTING_DOWN.store(true, Ordering::SeqCst);
                        }
                    }
                    WindowEvent::Focused(false) => {
                        if let Ok(hwnd) = event_window.hwnd() {
                            // Do not auto-lock if our own native picker took
                            // focus, an Alt+Tab/任务切换 is actively held, the
                            // foreground window is one of our own windows (a
                            // desktop widget) or a window transfer is in flight.
                            if !e2e_keep_unlocked
                                && !keynest_alt_down()
                                && !rfd_modal_is_open(hwnd.0)
                                && !foreground_is_self()
                                && !event_app.state::<AppState>().autolock_suppressed()
                            {
                                auto_lock_if_unlocked(&event_app);
                            }
                        }
                    }
                    WindowEvent::Destroyed => {
                        if !SHUTTING_DOWN.swap(false, Ordering::SeqCst) {
                            event_app.state::<AppState>().sync.lock_vault();
                            // Also clear RAM if Windows destroys the webview on
                            // suspend, crashes inside WebView2, or shutdowns.
                            if let Some(state) = event_app.try_state::<AppState>() {
                                state.vault.lock();
                            }
                        }
                    }
                    _ => {}
                });
            }
            #[cfg(target_os = "android")]
            {
                // Native-side lifecycle hook: Android pauses the WebView when
                // it is sent to background, so also lock from the Rust run
                // callback through the platform's app pause handler if provided.
                // JS visibilitychange calls android_lock_on_pause as a fallback.
                let _ = app.get_webview_window("main");
                let _ = app.get_webview_window("main").map(|w| w.app_handle().clone());
            }
            // Bring back task/note desktop widgets pinned during the last run.
            // They stay empty/locked placeholders until the vault is unlocked.
            widget::restore_all(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            bootstrap,
            initialize_vault,
            unlock_vault,
            unlock_passwordless,
            lock_vault,
            enable_password_protection,
            disable_password_protection,
            change_master,
            set_password_hints,
            set_default_page,
            exit::set_exit_preferences,
            exit::resolve_exit,
            create_entry,
            update_entry,
            delete_entry,
            patterns_list,
            pattern_remember,
            pattern_forget,
            generate_random_password,
            generate_pattern_password,
            recover_vault,
            choose_vault_path,
            sync_status,
            sync_device_name,
            sync_start_invite,
            sync_invite,
            sync_cancel_invite,
            sync_accept_pending,
            sync_reject_pending,
            sync_remove_peer,
            sync_now,
            sync_pair,
            sync_events,
            sync_entries,
            sync_rescan,
            android_lock_on_pause,
            work_get,
            work_task_create,
            work_task_update,
            work_task_delete,
            work_note_create,
            work_note_update,
            work_note_delete,
            work_material_pick,
            work_material_bind,
            work_material_detach,
            widget::platform::widget_list,
            widget::platform::widget_open,
            widget::platform::widget_get,
            widget::platform::widget_add_task,
            widget::platform::widget_toggle_task,
            widget::platform::widget_set_layer,
            widget::platform::set_default_widget_layer,
            widget::platform::widget_snap,
            widget::platform::widget_set_collapsed,
            widget::platform::widget_close,
            widget::platform::widget_focus_main,
            update::update_status,
            update::update_check,
            update::update_install,
        ])
        .run(tauri::generate_context!());
    app.map_err(|e| e.to_string())
}

#[cfg(target_os = "windows")]
fn rfd_modal_is_open(hwnd: *mut std::ffi::c_void) -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindow;
    unsafe { !GetWindow(hwnd, 4).is_null() }
}

#[cfg(target_os = "windows")]
pub(crate) fn keynest_alt_down() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_MENU};
    unsafe { (GetAsyncKeyState(VK_MENU as i32) as u16 & 0x8000) != 0 }
}

pub(crate) fn is_shutting_down() -> bool {
    SHUTTING_DOWN.load(Ordering::SeqCst)
}

/// True when the current foreground window belongs to this very process (main
/// window, a desktop widget or one of our native dialogs). Moving focus
/// between our own windows must never auto-lock the vault.
pub(crate) fn foreground_is_self() -> bool {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::System::Threading::GetCurrentProcessId;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowThreadProcessId,
        };
        unsafe {
            let foreground = GetForegroundWindow();
            if foreground.is_null() {
                return false;
            }
            let mut pid = 0u32;
            GetWindowThreadProcessId(foreground, &mut pid);
            pid != 0 && pid == GetCurrentProcessId()
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

/// Lock the in-memory session and notify every window (main + widgets) so all
/// decrypted DOM is erased immediately.
pub(crate) fn auto_lock_if_unlocked(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        if state.vault.lock_if_unlocked() {
            state.sync.lock_vault();
            let _ = app.emit("vault-locked", ());
        }
    }
}

#[cfg(test)]
mod preference_tests {
    use super::*;

    #[test]
    fn widget_layer_defaults_to_desktop_and_validates_values() {
        let prefs = LocalPreferences::default();
        assert_eq!(prefs.widget_layer, "desktop");
        assert_eq!(normalize_widget_layer(&prefs.widget_layer), "desktop");
        assert_eq!(normalize_widget_layer("top"), "top");
        assert_eq!(normalize_widget_layer(" TOP "), "top");
        assert_eq!(normalize_widget_layer("bogus"), "desktop");
        assert_eq!(normalize_widget_layer(""), "desktop");
        let widget = WidgetPref::default();
        assert_eq!(widget.effective_layer(), "desktop");
    }

    #[test]
    fn widget_collapse_and_dock_defaults_serialize_round_trip() {
        let widget = WidgetPref::default();
        assert!(!widget.collapsed);
        assert_eq!(widget.dock, "");
        assert_eq!(normalize_widget_dock(" left "), "left");
        assert_eq!(normalize_widget_dock("RIGHT"), "right");
        assert_eq!(normalize_widget_dock("top"), "top");
        assert_eq!(normalize_widget_dock("bottom"), "bottom");
        assert_eq!(normalize_widget_dock("middle"), "");

        let collapsed = WidgetPref {
            kind: "task".into(),
            id: "t1".into(),
            x: Some(100.0),
            y: Some(120.0),
            width: Some(352.0),
            height: Some(316.0),
            collapsed: true,
            dock: "right".into(),
            collapsed_x: Some(1320.0),
            collapsed_y: Some(360.0),
            ..WidgetPref::default()
        };
        let encoded = serde_json::to_string(&collapsed).unwrap();
        assert!(encoded.contains("\"collapsed\":true"));
        assert!(encoded.contains("\"dock\":\"right\""));
        let decoded: WidgetPref = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, collapsed);

        // Older preferences without the new fields still deserialize cleanly.
        let legacy: WidgetPref =
            serde_json::from_str(r#"{"kind":"note","id":"n1","layer":"desktop"}"#).unwrap();
        assert!(!legacy.collapsed);
        assert_eq!(legacy.dock, "");
        assert_eq!(legacy.collapsed_x, None);
    }

    #[test]
    fn legacy_070_preferences_without_layer_migrate_from_pinned() {
        // Preferences written by 0.7.0 before the layer field existed.
        let old: LocalPreferences = serde_json::from_str(
            r#"{
                "verificationMode": "none",
                "defaultPage": "tasks",
                "widgets": [
                    {"kind":"task","id":"t1","pinned":true},
                    {"kind":"note","id":"n1","pinned":false}
                ]
            }"#,
        )
        .unwrap();
        // Missing widgetLayer is filled from LocalPreferences::default, so
        // future widgets pinned by this upgraded profile use the desktop layer.
        assert_eq!(old.widget_layer, "desktop");
        assert_eq!(normalize_widget_layer(&old.widget_layer), "desktop");
        // Existing 0.7.0 widgets keep what the old pin flag meant.
        assert_eq!(old.widgets[0].effective_layer(), "top");
        assert_eq!(old.widgets[1].effective_layer(), "desktop");
        // A stored explicit layer always wins and new files round-trip.
        let migrated = WidgetPref {
            kind: "task".into(),
            id: "t1".into(),
            pinned: true,
            layer: "desktop".into(),
            ..WidgetPref::default()
        };
        assert_eq!(migrated.effective_layer(), "desktop");
        let round: LocalPreferences = serde_json::from_str(
            &serde_json::to_string(&LocalPreferences {
                widget_layer: "top".into(),
                widgets: vec![WidgetPref {
                    layer: "top".into(),
                    pinned: true,
                    ..WidgetPref::default()
                }],
                ..LocalPreferences::default()
            })
            .unwrap(),
        )
        .unwrap();
        assert_eq!(normalize_widget_layer(&round.widget_layer), "top");
        assert_eq!(round.widgets[0].effective_layer(), "top");
        assert!(round.widgets[0].pinned);
    }

    #[test]
    fn legacy_profile_is_copied_once_and_never_overwrites_new_data() {
        let base = std::env::temp_dir().join(format!("keynest-migration-{}", uuid::Uuid::new_v4()));
        let legacy = base.join(LEGACY_APP_IDENTIFIER);
        let target = base.join("nut.pengtao666.top");
        let material = legacy.join("vault.kv.materials").join("m1");
        fs::create_dir_all(&material).unwrap();
        fs::write(legacy.join("vault.kv"), b"ciphertext").unwrap();
        fs::write(legacy.join("preferences.json"), b"{}").unwrap();
        fs::write(material.join("note.txt"), b"material-bytes").unwrap();

        assert!(migrate_legacy_profile(&legacy, &target).unwrap());
        assert_eq!(fs::read(target.join("vault.kv")).unwrap(), b"ciphertext");
        assert_eq!(fs::read(target.join("preferences.json")).unwrap(), b"{}");
        assert_eq!(
            fs::read(
                target
                    .join("vault.kv.materials")
                    .join("m1")
                    .join("note.txt")
            )
            .unwrap(),
            b"material-bytes"
        );
        assert!(legacy.join("vault.kv").exists(), "旧目录必须保留作备份");

        // 目标已有数据后不再迁移，也不会覆盖新版本写入的保险库。
        fs::write(target.join("vault.kv"), b"newer-ciphertext").unwrap();
        assert!(!migrate_legacy_profile(&legacy, &target).unwrap());
        assert_eq!(
            fs::read(target.join("vault.kv")).unwrap(),
            b"newer-ciphertext"
        );

        // 旧目录不存在或没有本机资料时什么也不做。
        let empty_target = base.join("empty-target");
        assert!(!migrate_legacy_profile(&base.join("missing"), &empty_target).unwrap());
        assert!(!empty_target.exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn exit_preferences_default_to_direct_exit_with_prompt() {
        let prefs = LocalPreferences::default();
        assert_eq!(prefs.exit_mode, "direct");
        assert!(prefs.ask_on_exit);
        assert_eq!(normalize_exit_mode("tray"), "tray");
        assert_eq!(normalize_exit_mode(" TRAY "), "tray");
        assert_eq!(normalize_exit_mode("direct"), "direct");
        assert_eq!(normalize_exit_mode("bogus"), "direct");
        assert_eq!(normalize_exit_mode(""), "direct");

        // 旧版本设置文件没有新字段时仍按默认值：直接退出、每次询问。
        let legacy: LocalPreferences =
            serde_json::from_str(r#"{"defaultPage":"tasks"}"#).unwrap();
        assert_eq!(legacy.exit_mode, "direct");
        assert!(legacy.ask_on_exit);

        let saved: LocalPreferences =
            serde_json::from_str(r#"{"exitMode":"tray","askOnExit":false}"#).unwrap();
        assert_eq!(saved.exit_mode, "tray");
        assert!(!saved.ask_on_exit);
        let encoded = serde_json::to_string(&saved).unwrap();
        assert!(encoded.contains("\"exitMode\":\"tray\""));
        assert!(encoded.contains("\"askOnExit\":false"));
    }
}
