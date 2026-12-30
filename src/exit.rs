//! 退出行为与系统托盘：关闭主窗口时的确认弹窗、直接退出或隐藏到托盘。

use crate::{save_preferences, AppState, EXIT_MODE_DIRECT, EXIT_MODE_TRAY};
use serde_json::{json, Value};
use tauri::{AppHandle, Manager, State};

fn parse_exit_mode(value: &str) -> Result<&'static str, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        EXIT_MODE_DIRECT => Ok(EXIT_MODE_DIRECT),
        EXIT_MODE_TRAY => Ok(EXIT_MODE_TRAY),
        _ => Err("退出模式无效，只支持直接退出或最小化托盘".into()),
    }
}

fn persist_exit_preferences(
    state: &AppState,
    exit_mode: &str,
    ask_on_exit: bool,
) -> Result<(), String> {
    let mut next = state.prefs_snapshot();
    next.exit_mode = exit_mode.to_owned();
    next.ask_on_exit = ask_on_exit;
    save_preferences(&state.preferences_path, &next)?;
    *state.preferences.lock().unwrap_or_else(|e| e.into_inner()) = next;
    Ok(())
}

/// 保存设置中的退出模式与是否询问。
#[tauri::command]
pub async fn set_exit_preferences(
    state: State<'_, AppState>,
    exit_mode: String,
    ask_on_exit: bool,
) -> Result<Value, String> {
    let mode = parse_exit_mode(&exit_mode)?;
    persist_exit_preferences(&state, mode, ask_on_exit)?;
    Ok(json!({ "exitMode": mode, "askOnExit": ask_on_exit }))
}

/// 执行退出确认弹窗中的选择。`remember` 为真时把本次选择写回设置并关闭询问。
#[tauri::command]
pub async fn resolve_exit(
    app: AppHandle,
    state: State<'_, AppState>,
    action: String,
    remember: bool,
) -> Result<Value, String> {
    match action.trim() {
        "cancel" => Ok(json!({ "action": "cancel" })),
        "exit" | "tray" => {
            let mode = if action.trim() == "tray" {
                EXIT_MODE_TRAY
            } else {
                EXIT_MODE_DIRECT
            };
            if remember {
                persist_exit_preferences(&state, mode, false)?;
            }
            if mode == EXIT_MODE_TRAY {
                hide_main_to_tray(&app);
            } else {
                quit_app(&app);
            }
            Ok(json!({ "action": mode, "remembered": remember }))
        }
        _ => Err("无效的退出操作".into()),
    }
}

pub(crate) fn show_main_window(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        state.suppress_autolock_for(1500);
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

pub(crate) fn hide_main_to_tray(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.hide();
    }
}

pub(crate) fn quit_app(app: &AppHandle) {
    crate::SHUTTING_DOWN.store(true, std::sync::atomic::Ordering::SeqCst);
    app.exit(0);
}

#[cfg(desktop)]
pub(crate) fn setup_tray(app: &AppHandle) -> Result<(), String> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    let show = MenuItem::with_id(app, "tray-show", "显示主窗口", true, None::<&str>)
        .map_err(|e| format!("无法创建托盘菜单：{e}"))?;
    let separator = PredefinedMenuItem::separator(app)
        .map_err(|e| format!("无法创建托盘菜单：{e}"))?;
    let quit = MenuItem::with_id(app, "tray-quit", "退出", true, None::<&str>)
        .map_err(|e| format!("无法创建托盘菜单：{e}"))?;
    let menu = Menu::with_items(app, &[&show, &separator, &quit])
        .map_err(|e| format!("无法创建托盘菜单：{e}"))?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        .tooltip(crate::PRODUCT)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().0.as_str() {
            "tray-show" => show_main_window(app),
            "tray-quit" => quit_app(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder
        .build(app)
        .map_err(|e| format!("无法创建系统托盘图标：{e}"))?;
    Ok(())
}

#[cfg(not(desktop))]
pub(crate) fn setup_tray(_app: &AppHandle) -> Result<(), String> {
    Ok(())
}
