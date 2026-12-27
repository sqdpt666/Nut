//! Desktop widgets: a task or note pinned as a small card that lives on its own
//! webview window. Widgets default to the desktop layer (`desktop`: a
//! non-activating tool window sunk to the bottom of the normal window stack so
//! ordinary apps cover it) and can individually or globally be switched to
//! `top` (always-on-top above every window). Placement, layer and geometry are
//! device-local preferences and never contain decrypted content; the widget
//! page asks the backend for the current record on every refresh, so locking
//! the vault or deleting the record is reflected immediately.

#[cfg(windows)]
pub(crate) mod platform {
    use crate::work::TaskInput;
    use crate::{
        auto_lock_if_unlocked, foreground_is_self, keynest_alt_down, normalize_widget_layer,
        AppState, WidgetPref, WIDGET_LAYER_DESKTOP, WIDGET_LAYER_TOP,
    };
    use serde_json::{json, Value};
    use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

    const MIN_WIDTH: f64 = 272.0;
    const MIN_HEIGHT: f64 = 168.0;
    const TASK_DEFAULT: (f64, f64) = (352.0, 316.0);
    const NOTE_DEFAULT: (f64, f64) = (372.0, 340.0);

    pub fn valid_kind(kind: &str) -> Result<(), String> {
        match kind {
            "task" | "note" => Ok(()),
            _ => Err("挂件类型无效，只支持任务或笔记".into()),
        }
    }

    pub fn valid_id(id: &str) -> bool {
        !id.is_empty()
            && id.len() <= 100
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    }

    fn label_for(kind: &str, id: &str) -> String {
        format!("widget-{kind}-{id}")
    }

    /// Layer currently stored for a widget. Falls back to the global default
    /// while a window is being created or restored before its pref exists.
    fn current_widget_layer(app: &AppHandle, kind: &str, id: &str) -> &'static str {
        let state = app.state::<AppState>();
        let prefs = state.preferences.lock().unwrap_or_else(|e| e.into_inner());
        prefs
            .widgets
            .iter()
            .find(|widget| widget.kind == kind && widget.id == id)
            .map(WidgetPref::effective_layer)
            .unwrap_or_else(|| normalize_widget_layer(&prefs.widget_layer))
    }

    /// Apply the real Win32 z-order for a widget window.
    ///
    /// * `top`: ordinary always-on-top window (WS_EX_TOPMOST band), allowed to
    ///   activate and float above every normal application window.
    /// * `desktop`: non-activating tool window (WS_EX_NOACTIVATE |
    ///   WS_EX_TOOLWINDOW) moved to `HWND_BOTTOM`. It stays above the desktop
    ///   wallpaper but below every ordinary window, is covered whenever an app
    ///   window overlaps it, and clicking it does not raise or focus it.
    fn apply_widget_layer(window: &tauri::WebviewWindow, layer: &str) -> Result<(), String> {
        let top = normalize_widget_layer(layer) == WIDGET_LAYER_TOP;
        window
            .set_always_on_top(top)
            .map_err(|error| format!("无法切换挂件层级：{error}"))?;
        set_widget_z_order(window, top)
    }

    /// Apply only the Win32 z-order and extended styles. Tauri's own
    /// `set_always_on_top` is asynchronous on Windows and uses
    /// `SWP_ASYNCWINDOWPOS`, so re-asserting the desktop layer after focus must
    /// not queue another `HWND_NOTOPMOST` call that would undo the sinking.
    fn set_widget_z_order(window: &tauri::WebviewWindow, top: bool) -> Result<(), String> {
        use windows_sys::Win32::Foundation::HWND;
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, HWND_BOTTOM,
            HWND_TOPMOST, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER,
            SWP_NOSIZE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        };
        let raw = window
            .hwnd()
            .map_err(|error| format!("无法读取挂件窗口句柄：{error}"))?;
        let hwnd = raw.0 as HWND;
        if hwnd.is_null() {
            return Err("挂件窗口句柄无效".into());
        }
        unsafe {
            let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
            let desktop_bits = (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW) as isize;
            let desired = if top {
                style & !desktop_bits
            } else {
                style | desktop_bits
            };
            if desired != style {
                SetWindowLongPtrW(hwnd, GWL_EXSTYLE, desired);
            }
            let insert_after = if top { HWND_TOPMOST } else { HWND_BOTTOM };
            let ok = SetWindowPos(
                hwnd,
                insert_after,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_FRAMECHANGED,
            );
            if ok == 0 {
                return Err(if top {
                    "无法将挂件置顶到最上层".into()
                } else {
                    "无法将挂件放回桌面层".into()
                });
            }
        }
        Ok(())
    }

    fn save_locked(app: &AppHandle, prefs: &crate::LocalPreferences) {
        let state = app.state::<AppState>();
        let _ = crate::save_preferences(&state.preferences_path, prefs);
    }

    fn remove_widget_pref(app: &AppHandle, kind: &str, id: &str) {
        let state = app.state::<AppState>();
        let mut prefs = state.preferences.lock().unwrap_or_else(|e| e.into_inner());
        let before = prefs.widgets.len();
        prefs
            .widgets
            .retain(|widget| !(widget.kind == kind && widget.id == id));
        if prefs.widgets.len() != before {
            let snapshot = prefs.clone();
            drop(prefs);
            save_locked(app, &snapshot);
        }
    }

    fn persist_geometry(app: &AppHandle, kind: &str, id: &str) {
        let label = label_for(kind, id);
        let Some(window) = app.get_webview_window(&label) else {
            return;
        };
        let (Ok(position), Ok(scale), Ok(size)) = (
            window.outer_position(),
            window.scale_factor(),
            window.inner_size(),
        ) else {
            return;
        };
        if scale <= 0.0 {
            return;
        }
        let x = position.x as f64 / scale;
        let y = position.y as f64 / scale;
        let width = (size.width as f64 / scale).max(MIN_WIDTH);
        let height = (size.height as f64 / scale).max(MIN_HEIGHT);
        let state = app.state::<AppState>();
        let mut prefs = state.preferences.lock().unwrap_or_else(|e| e.into_inner());
        let mut changed = false;
        if let Some(widget) = prefs
            .widgets
            .iter_mut()
            .find(|widget| widget.kind == kind && widget.id == id)
        {
            changed = widget.x != Some(x)
                || widget.y != Some(y)
                || widget.width != Some(width)
                || widget.height != Some(height);
            widget.x = Some(x);
            widget.y = Some(y);
            widget.width = Some(width);
            widget.height = Some(height);
        }
        if changed {
            let snapshot = prefs.clone();
            drop(prefs);
            save_locked(app, &snapshot);
        }
    }

    /// Default position cascades from the bottom-right corner of the primary
    /// monitor's work area. Saved logical coordinates are reused on restart.
    fn resolve_geometry(
        app: &AppHandle,
        kind: &str,
        pref: Option<&WidgetPref>,
        index: usize,
    ) -> (f64, f64, f64, f64) {
        let monitor = app.primary_monitor().ok().flatten();
        let (wx, wy, ww, wh) = monitor
            .as_ref()
            .map(|monitor| {
                let area = monitor.work_area();
                let scale = monitor.scale_factor();
                (
                    area.position.x as f64 / scale,
                    area.position.y as f64 / scale,
                    area.size.width as f64 / scale,
                    area.size.height as f64 / scale,
                )
            })
            .unwrap_or((0.0, 0.0, 1440.0, 900.0));
        let defaults = if kind == "task" {
            TASK_DEFAULT
        } else {
            NOTE_DEFAULT
        };
        let width = pref
            .and_then(|widget| widget.width)
            .filter(|value| *value >= MIN_WIDTH)
            .unwrap_or(defaults.0)
            .min((ww - 16.0).max(MIN_WIDTH));
        let height = pref
            .and_then(|widget| widget.height)
            .filter(|value| *value >= MIN_HEIGHT)
            .unwrap_or(defaults.1)
            .min((wh - 16.0).max(MIN_HEIGHT));
        let cascade = (index % 6) as f64 * 28.0;
        let saved_x = pref.and_then(|widget| widget.x);
        let saved_y = pref.and_then(|widget| widget.y);
        // Reject saved positions that would land completely off the work area
        // (for example after unplugging an external monitor).
        let saved_visible = saved_x.is_some_and(|x| x + width > wx + 60.0 && x < wx + ww - 40.0)
            && saved_y.is_some_and(|y| y + 40.0 > wy && y < wy + wh - 40.0);
        let (mut x, mut y) = if saved_visible {
            (saved_x.unwrap_or(0.0), saved_y.unwrap_or(0.0))
        } else {
            (
                wx + ww - width - 26.0 - cascade,
                wy + wh - height - 30.0 - cascade,
            )
        };
        x = x.clamp(wx - width + 90.0, (wx + ww - 70.0).max(wx));
        y = y.clamp(wy, (wy + wh - 48.0).max(wy));
        (x, y, width, height)
    }

    fn spawn_widget(app: &AppHandle, pref: WidgetPref) -> Result<(), String> {
        let label = label_for(&pref.kind, &pref.id);
        let layer = pref.effective_layer();
        let top = layer == WIDGET_LAYER_TOP;
        let title = if pref.kind == "task" {
            "牢坚果 · 任务挂件"
        } else {
            "牢坚果 · 笔记挂件"
        };
        let window = tauri::WebviewWindowBuilder::new(
            app,
            &label,
            tauri::WebviewUrl::App("widget.html".into()),
        )
        .title(title)
        .inner_size(
            pref.width.unwrap_or(TASK_DEFAULT.0),
            pref.height.unwrap_or(TASK_DEFAULT.1),
        )
        .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
        .position(pref.x.unwrap_or(80.0), pref.y.unwrap_or(80.0))
        .resizable(true)
        .decorations(false)
        .always_on_top(top)
        .skip_taskbar(true)
        .shadow(true)
        .focused(false)
        .visible(false)
        .build()
        .map_err(|error| format!("无法创建桌面挂件：{error}"))?;
        // Apply the Win32 layer before the window is ever shown so a desktop
        // card never flashes in front of other windows during creation.
        apply_widget_layer(&window, layer)?;
        let event_app = app.clone();
        let event_kind = pref.kind.clone();
        let event_id = pref.id.clone();
        window.on_window_event(move |event| match event {
            WindowEvent::Moved(_) | WindowEvent::Resized(_) => {
                persist_geometry(&event_app, &event_kind, &event_id);
            }
            WindowEvent::CloseRequested { .. } => {
                // Alt+F4 / system close on a widget unpins it, except during
                // application shutdown where the pin must survive for restore.
                if !crate::is_shutting_down() {
                    persist_geometry(&event_app, &event_kind, &event_id);
                    remove_widget_pref(&event_app, &event_kind, &event_id);
                    let _ = event_app.emit("widget-list-changed", ());
                }
            }
            WindowEvent::Destroyed => {
                if crate::is_shutting_down() {
                    persist_geometry(&event_app, &event_kind, &event_id);
                } else {
                    remove_widget_pref(&event_app, &event_kind, &event_id);
                    let _ = event_app.emit("widget-list-changed", ());
                }
            }
            WindowEvent::Focused(false) => {
                if !crate::is_shutting_down()
                    && !foreground_is_self()
                    && !keynest_alt_down()
                    && !event_app.state::<AppState>().autolock_suppressed()
                {
                    auto_lock_if_unlocked(&event_app);
                }
            }
            WindowEvent::Focused(true) => {
                // Desktop-layer widgets are not activatable, but if something
                // focuses one programmatically, put it straight back beneath
                // normal windows instead of letting it float to the top.
                if !crate::is_shutting_down()
                    && current_widget_layer(&event_app, &event_kind, &event_id)
                        == WIDGET_LAYER_DESKTOP
                {
                    let label = label_for(&event_kind, &event_id);
                    if let Some(window) = event_app.get_webview_window(&label) {
                        let _ = set_widget_z_order(&window, false);
                    }
                    // A desktop-layer card must never hold keyboard focus; hand
                    // it back to the main window if something focused it.
                    if let Some(main) = event_app.get_webview_window("main") {
                        // Moving focus between our own windows must not count
                        // as leaving the app and auto-lock the vault.
                        event_app.state::<AppState>().suppress_autolock_for(1500);
                        let _ = main.set_focus();
                    }
                    // Windows raises the window as part of the activation that
                    // follows the focus notification, which can undo the
                    // immediate HWND_BOTTOM above. Re-assert the desktop layer
                    // after activation has settled, but only while the widget
                    // is still meant to live in the desktop layer.
                    let sink_app = event_app.clone();
                    let sink_kind = event_kind.clone();
                    let sink_id = event_id.clone();
                    std::thread::spawn(move || {
                        for delay_ms in [80u64, 140] {
                            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                            let sink_app = sink_app.clone();
                            let sink_kind = sink_kind.clone();
                            let sink_id = sink_id.clone();
                            // Window ordering must be applied on the main
                            // thread; doing it here directly could race with
                            // the main thread's own activation handling.
                            let scheduled = sink_app.clone().run_on_main_thread(move || {
                                if crate::is_shutting_down()
                                    || current_widget_layer(&sink_app, &sink_kind, &sink_id)
                                        != WIDGET_LAYER_DESKTOP
                                {
                                    return;
                                }
                                if let Some(window) =
                                    sink_app.get_webview_window(&label_for(&sink_kind, &sink_id))
                                {
                                    let _ = set_widget_z_order(&window, false);
                                }
                            });
                            if scheduled.is_err() {
                                return;
                            }
                        }
                    });
                }
            }
            _ => {}
        });
        window
            .show()
            .map_err(|error| format!("无法显示桌面挂件：{error}"))?;
        Ok(())
    }

    /// Called once at startup: recreate every widget pinned in the previous
    /// run at its saved position. Content stays hidden until the vault opens.
    pub(crate) fn restore_all(app: AppHandle) {
        let widgets = {
            let state = app.state::<AppState>();
            let initialized = state
                .vault
                .status()
                .ok()
                .is_some_and(|status| status["initialized"] == json!(true));
            if !initialized {
                return;
            }
            state.prefs_snapshot().widgets
        };
        if widgets.is_empty() {
            return;
        }
        app.state::<AppState>().suppress_autolock_for(2500);
        for widget in widgets {
            if valid_kind(&widget.kind).is_err() || !valid_id(&widget.id) {
                continue;
            }
            if app
                .get_webview_window(&label_for(&widget.kind, &widget.id))
                .is_some()
            {
                continue;
            }
            let _ = spawn_widget(&app, widget);
        }
    }

    /// Remove a widget whose task/note was deleted (from this UI or by sync).
    pub(crate) fn cleanup_for_deleted(app: &AppHandle, kind: &str, id: &str) {
        remove_widget_pref(app, kind, id);
        if let Some(window) = app.get_webview_window(&label_for(kind, id)) {
            let _ = window.close();
        }
        let _ = app.emit("widget-list-changed", ());
    }

    #[tauri::command]
    pub async fn widget_list(state: State<'_, AppState>) -> Result<Vec<WidgetPref>, String> {
        Ok(state.prefs_snapshot().widgets)
    }

    #[tauri::command]
    pub async fn widget_open(
        app: AppHandle,
        state: State<'_, AppState>,
        kind: String,
        id: String,
    ) -> Result<Value, String> {
        valid_kind(&kind)?;
        if !valid_id(&id) {
            return Err("记录编号无效".into());
        }
        let workspace = state
            .vault
            .workspace()
            .map_err(|_| "请先解锁保险库，再挂到桌面".to_string())?;
        let exists = if kind == "task" {
            workspace.tasks.iter().any(|task| task.id == id)
        } else {
            workspace.notes.iter().any(|note| note.id == id)
        };
        if !exists {
            return Err("这条记录不存在或已被删除".into());
        }
        let label = label_for(&kind, &id);
        if let Some(existing) = app.get_webview_window(&label) {
            let _ = existing.show();
            let _ = existing.unminimize();
            let layer = current_widget_layer(&app, &kind, &id);
            if layer == WIDGET_LAYER_TOP {
                let _ = existing.set_focus();
            } else {
                let _ = apply_widget_layer(&existing, WIDGET_LAYER_DESKTOP);
            }
            return Ok(json!({ "opened": true, "existing": true, "label": label, "layer": layer }));
        }
        let (prefs, index) = {
            let guard = state.preferences.lock().unwrap_or_else(|e| e.into_inner());
            let index = guard.widgets.len();
            (guard.clone(), index)
        };
        let previous = prefs
            .widgets
            .iter()
            .find(|widget| widget.kind == kind && widget.id == id);
        let (x, y, width, height) = resolve_geometry(&app, &kind, previous, index);
        let layer = normalize_widget_layer(&prefs.widget_layer);
        let mut next = prefs.clone();
        next.widgets
            .retain(|widget| !(widget.kind == kind && widget.id == id));
        let record = WidgetPref {
            kind: kind.clone(),
            id: id.clone(),
            x: Some(x),
            y: Some(y),
            width: Some(width),
            height: Some(height),
            pinned: layer == WIDGET_LAYER_TOP,
            layer: layer.to_owned(),
        };
        next.widgets.push(record.clone());
        state.suppress_autolock_for(1500);
        spawn_widget(&app, record)?;
        if let Err(error) = crate::save_preferences(&state.preferences_path, &next) {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.close();
            }
            return Err(error);
        }
        *state.preferences.lock().unwrap_or_else(|e| e.into_inner()) = next;
        let _ = app.emit("widget-list-changed", ());
        Ok(json!({ "opened": true, "existing": false, "label": label, "layer": layer }))
    }

    /// Current widget content. Passwordless vaults wake themselves with the
    /// device token; password-protected vaults return `locked` without any
    /// decrypted data until the main window unlocks them.
    #[tauri::command]
    pub async fn widget_get(
        app: AppHandle,
        state: State<'_, AppState>,
        kind: String,
        id: String,
    ) -> Result<Value, String> {
        if valid_kind(&kind).is_err() || !valid_id(&id) {
            return Ok(json!({ "state": "missing" }));
        }
        let layer = current_widget_layer(&app, &kind, &id);
        let unlocked = state
            .vault
            .status()
            .ok()
            .is_some_and(|status| status["unlocked"] == json!(true));
        if !unlocked && !state.password_protected() {
            let _ = state.try_silent_unlock();
        }
        let Ok(workspace) = state.vault.workspace() else {
            return Ok(json!({ "state": "locked", "layer": layer }));
        };
        if kind == "task" {
            if let Some(task) = workspace.tasks.into_iter().find(|task| task.id == id) {
                return Ok(json!({ "state": "ok", "kind": "task", "task": task, "layer": layer }));
            }
        } else if let Some(note) = workspace.notes.into_iter().find(|note| note.id == id) {
            return Ok(json!({ "state": "ok", "kind": "note", "note": note, "layer": layer }));
        }
        // The record is gone; forget the pin so it is not restored next time.
        remove_widget_pref(&app, &kind, &id);
        let _ = app.emit("widget-list-changed", ());
        Ok(json!({ "state": "missing", "layer": layer }))
    }

    #[tauri::command]
    pub async fn widget_toggle_task(
        app: AppHandle,
        state: State<'_, AppState>,
        id: String,
    ) -> Result<Value, String> {
        if !valid_id(&id) {
            return Err("记录编号无效".into());
        }
        let workspace = state.vault.workspace()?;
        let task = workspace
            .tasks
            .iter()
            .find(|task| task.id == id)
            .ok_or("任务不存在或已被删除")?;
        let completed = !task.completed;
        let input = TaskInput {
            title: task.title.clone(),
            details: task.details.clone(),
            quadrant: task.quadrant,
            source: task.source.clone(),
            due_date: task.due_date.clone(),
            completed,
            note_ids: task.note_ids.clone(),
        };
        state.vault.update_task(&id, input)?;
        let _ = app.emit("vault-record-changed", json!({ "kind": "task", "id": id }));
        Ok(json!({ "ok": true, "completed": completed }))
    }

    /// Switch one widget between `desktop` (贴在桌面) and `top` (置顶最上层).
    /// The window z-order is applied immediately and persisted for restart.
    #[tauri::command]
    pub async fn widget_set_layer(
        app: AppHandle,
        state: State<'_, AppState>,
        kind: String,
        id: String,
        layer: String,
    ) -> Result<Value, String> {
        valid_kind(&kind)?;
        if !valid_id(&id) {
            return Err("记录编号无效".into());
        }
        let layer = match layer.trim() {
            WIDGET_LAYER_DESKTOP => WIDGET_LAYER_DESKTOP,
            WIDGET_LAYER_TOP => WIDGET_LAYER_TOP,
            _ => return Err("挂件层级无效，只支持 desktop（贴在桌面）或 top（置顶最上层）".into()),
        };
        let mut next = state.prefs_snapshot();
        let Some(widget) = next
            .widgets
            .iter_mut()
            .find(|widget| widget.kind == kind && widget.id == id)
        else {
            return Err("这个挂件当前没有固定在桌面".into());
        };
        widget.layer = layer.to_owned();
        widget.pinned = layer == WIDGET_LAYER_TOP;
        crate::save_preferences(&state.preferences_path, &next)?;
        *state.preferences.lock().unwrap_or_else(|e| e.into_inner()) = next;
        if let Some(window) = app.get_webview_window(&label_for(&kind, &id)) {
            apply_widget_layer(&window, layer)?;
        }
        let _ = app.emit("widget-list-changed", ());
        Ok(json!({ "layer": layer }))
    }

    /// Change the default layer and immediately apply it to every pinned
    /// widget. Future widgets inherit the saved default.
    #[tauri::command]
    pub async fn set_default_widget_layer(
        app: AppHandle,
        state: State<'_, AppState>,
        layer: String,
    ) -> Result<Value, String> {
        let layer = match layer.trim() {
            WIDGET_LAYER_DESKTOP => WIDGET_LAYER_DESKTOP,
            WIDGET_LAYER_TOP => WIDGET_LAYER_TOP,
            _ => return Err("挂件层级无效，只支持 desktop（贴在桌面）或 top（置顶最上层）".into()),
        };
        let mut next = state.prefs_snapshot();
        next.widget_layer = layer.to_owned();
        for widget in &mut next.widgets {
            widget.layer = layer.to_owned();
            widget.pinned = layer == WIDGET_LAYER_TOP;
        }
        crate::save_preferences(&state.preferences_path, &next)?;
        *state.preferences.lock().unwrap_or_else(|e| e.into_inner()) = next.clone();
        let mut applied = 0usize;
        let mut failed = false;
        for widget in &next.widgets {
            if let Some(window) = app.get_webview_window(&label_for(&widget.kind, &widget.id)) {
                if apply_widget_layer(&window, layer).is_ok() {
                    applied += 1;
                } else {
                    failed = true;
                }
            }
        }
        let _ = app.emit("widget-list-changed", ());
        if failed {
            return Err("默认层级已保存，但有个别已打开挂件未能切换层级，请重试".into());
        }
        Ok(json!({ "widgetLayer": layer, "widgets": next.widgets, "applied": applied }))
    }

    #[tauri::command]
    pub async fn widget_close(
        app: AppHandle,
        state: State<'_, AppState>,
        kind: String,
        id: String,
    ) -> Result<Value, String> {
        valid_kind(&kind)?;
        if !valid_id(&id) {
            return Err("记录编号无效".into());
        }
        let mut next = state.prefs_snapshot();
        next.widgets
            .retain(|widget| !(widget.kind == kind && widget.id == id));
        crate::save_preferences(&state.preferences_path, &next)?;
        *app.state::<AppState>()
            .preferences
            .lock()
            .unwrap_or_else(|e| e.into_inner()) = next;
        if let Some(window) = app.get_webview_window(&label_for(&kind, &id)) {
            let _ = window.close();
        }
        let _ = app.emit("widget-list-changed", ());
        Ok(json!({ "closed": true }))
    }

    /// Bring the main window forward and ask it to open the pinned record.
    #[tauri::command]
    pub async fn widget_focus_main(
        app: AppHandle,
        kind: String,
        id: String,
    ) -> Result<Value, String> {
        valid_kind(&kind)?;
        if !valid_id(&id) {
            return Err("记录编号无效".into());
        }
        app.state::<AppState>().suppress_autolock_for(1500);
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.show();
            let _ = main.unminimize();
            let _ = main.set_focus();
        }
        let _ = app.emit("widget-open-record", json!({ "kind": kind, "id": id }));
        Ok(json!({ "ok": true }))
    }
}

#[cfg(not(windows))]
pub(crate) mod platform {
    use crate::{AppState, WidgetPref};
    use serde_json::{json, Value};
    use tauri::{AppHandle, State};

    pub(crate) fn restore_all(_app: AppHandle) {}
    pub(crate) fn cleanup_for_deleted(_app: &AppHandle, _kind: &str, _id: &str) {}

    #[tauri::command]
    pub async fn widget_list(state: State<'_, AppState>) -> Result<Vec<WidgetPref>, String> {
        Ok(state.prefs_snapshot().widgets)
    }
    #[tauri::command]
    pub async fn widget_open(
        _app: AppHandle,
        _state: State<'_, AppState>,
        _kind: String,
        _id: String,
    ) -> Result<Value, String> {
        Err("桌面挂件目前仅支持 Windows 桌面版".into())
    }
    #[tauri::command]
    pub async fn widget_get(
        _app: AppHandle,
        _state: State<'_, AppState>,
        _kind: String,
        _id: String,
    ) -> Result<Value, String> {
        Ok(json!({ "state": "missing" }))
    }
    #[tauri::command]
    pub async fn widget_toggle_task(
        _app: AppHandle,
        _state: State<'_, AppState>,
        _id: String,
    ) -> Result<Value, String> {
        Err("桌面挂件目前仅支持 Windows 桌面版".into())
    }
    #[tauri::command]
    pub async fn widget_set_layer(
        _app: AppHandle,
        _state: State<'_, AppState>,
        _kind: String,
        _id: String,
        _layer: String,
    ) -> Result<Value, String> {
        Err("桌面挂件目前仅支持 Windows 桌面版".into())
    }
    #[tauri::command]
    pub async fn set_default_widget_layer(
        _app: AppHandle,
        _state: State<'_, AppState>,
        _layer: String,
    ) -> Result<Value, String> {
        Err("桌面挂件目前仅支持 Windows 桌面版".into())
    }
    #[tauri::command]
    pub async fn widget_close(
        _app: AppHandle,
        _state: State<'_, AppState>,
        _kind: String,
        _id: String,
    ) -> Result<Value, String> {
        Ok(json!({ "closed": true }))
    }
    #[tauri::command]
    pub async fn widget_focus_main(
        _app: AppHandle,
        _kind: String,
        _id: String,
    ) -> Result<Value, String> {
        Ok(json!({ "ok": true }))
    }
}

pub(crate) use platform::{cleanup_for_deleted, restore_all};
