//! Desktop widgets: pinned tasks share one board window, while notes remain
//! individual cards. Widgets default to the desktop layer (`desktop`: a
//! non-activating tool window sunk to the bottom of the normal window stack so
//! ordinary apps cover it) and can individually or globally be switched to
//! `top` (always-on-top above every window). Placement, snapping, collapse and
//! layer are device-local preferences and never contain decrypted content; the
//! widget page asks the backend for current records on every refresh, so
//! locking the vault or deleting a record is reflected immediately.

#[cfg(windows)]
pub(crate) mod platform {
    use crate::work::TaskInput;
    use crate::{
        auto_lock_if_unlocked, foreground_is_self, keynest_alt_down, normalize_widget_dock,
        normalize_widget_layer, AppState, LocalPreferences, WidgetPref, WIDGET_LAYER_DESKTOP,
        WIDGET_LAYER_TOP,
    };
    use serde_json::{json, Value};
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};
    use std::time::Duration;
    use tauri::{
        AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewWindow,
        WindowEvent,
    };

    const MIN_WIDTH: f64 = 272.0;
    const MIN_HEIGHT: f64 = 168.0;
    const MIN_COLLAPSED_WINDOW: (f64, f64) = (48.0, 42.0);
    const COLLAPSED_HORIZONTAL: (f64, f64) = (236.0, 48.0);
    const COLLAPSED_VERTICAL: (f64, f64) = (56.0, 176.0);
    const SNAP_DISTANCE: f64 = 32.0;
    const TASK_DEFAULT: (f64, f64) = (360.0, 348.0);
    const NOTE_DEFAULT: (f64, f64) = (380.0, 380.0);

    static MOVE_SEQUENCE: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();

    fn move_sequence() -> &'static Mutex<HashMap<String, u64>> {
        MOVE_SEQUENCE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn next_move_sequence(label: &str) -> u64 {
        let mut map = move_sequence()
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        let sequence = map.entry(label.to_owned()).or_insert(0);
        *sequence = sequence.wrapping_add(1);
        *sequence
    }

    fn current_move_sequence(label: &str) -> u64 {
        move_sequence()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .get(label)
            .copied()
            .unwrap_or(0)
    }

    fn drag_button_down() -> bool {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
        unsafe { (GetAsyncKeyState(VK_LBUTTON as i32) as u16 & 0x8000) != 0 }
    }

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

    fn existing_task_window(app: &AppHandle) -> Option<WebviewWindow> {
        app.webview_windows()
            .into_iter()
            .find_map(|(label, window)| label.starts_with("widget-task-").then_some(window))
    }

    fn target_pref<'a>(
        prefs: &'a LocalPreferences,
        kind: &str,
        id: &str,
    ) -> Option<&'a WidgetPref> {
        if kind == "task" {
            prefs
                .widgets
                .iter()
                .find(|widget| widget.kind == "task" && widget.id == id)
                .or_else(|| prefs.widgets.iter().find(|widget| widget.kind == "task"))
        } else {
            prefs
                .widgets
                .iter()
                .find(|widget| widget.kind == kind && widget.id == id)
        }
    }

    fn same_target(widget: &WidgetPref, kind: &str, id: &str) -> bool {
        if kind == "task" {
            widget.kind == "task"
        } else {
            widget.kind == kind && widget.id == id
        }
    }

    /// Layer currently stored for a widget. Falls back to the global default
    /// while a window is being created or restored before its pref exists.
    fn current_widget_layer(app: &AppHandle, kind: &str, id: &str) -> &'static str {
        let state = app.state::<AppState>();
        let prefs = state.preferences.lock().unwrap_or_else(|e| e.into_inner());
        target_pref(&prefs, kind, id)
            .map(WidgetPref::effective_layer)
            .unwrap_or_else(|| normalize_widget_layer(&prefs.widget_layer))
    }

    fn clamp_f(value: f64, low: f64, high: f64) -> f64 {
        if high <= low {
            low
        } else {
            value.clamp(low, high)
        }
    }

    fn monitor_work_area(app: &AppHandle, window: Option<&WebviewWindow>) -> (f64, f64, f64, f64) {
        let monitor = window
            .and_then(|window| window.current_monitor().ok().flatten())
            .or_else(|| app.primary_monitor().ok().flatten());
        monitor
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
            .unwrap_or((0.0, 0.0, 1440.0, 900.0))
    }

    fn collapsed_size(kind: &str, dock: &str) -> (f64, f64) {
        let _ = kind;
        if matches!(dock, "left" | "right") {
            COLLAPSED_VERTICAL
        } else {
            COLLAPSED_HORIZONTAL
        }
    }

    /// Position of the compact strip relative to an expanded card, keeping the
    /// card anchored to its docked edge when there is one.
    fn collapsed_position(
        expanded: (f64, f64, f64, f64),
        size: (f64, f64),
        dock: &str,
        work: (f64, f64, f64, f64),
    ) -> (f64, f64) {
        let (ex, ey, _, _) = expanded;
        let (wx, wy, ww, wh) = work;
        let (cw, ch) = size;
        let max_x = (wx + ww - cw).max(wx);
        let max_y = (wy + wh - ch).max(wy);
        match dock {
            "left" => (wx, clamp_f(ey, wy, max_y)),
            "right" => ((wx + ww - cw).max(wx), clamp_f(ey, wy, max_y)),
            "top" => (clamp_f(ex, wx, max_x), wy),
            "bottom" => (clamp_f(ex, wx, max_x), (wy + wh - ch).max(wy)),
            _ => (clamp_f(ex, wx, max_x), clamp_f(ey, wy, max_y)),
        }
    }

    fn expanded_position(
        expanded: (f64, f64, f64, f64),
        dock: &str,
        work: (f64, f64, f64, f64),
    ) -> (f64, f64) {
        let (ex, ey, ew, eh) = expanded;
        let (wx, wy, ww, wh) = work;
        let (mut x, mut y) = (ex, ey);
        match dock {
            "left" => x = wx,
            "right" => x = (wx + ww - ew).max(wx),
            "top" => y = wy,
            "bottom" => y = (wy + wh - eh).max(wy),
            _ => {}
        }
        (
            clamp_f(x, wx, (wx + ww - ew).max(wx)),
            clamp_f(y, wy, (wy + wh - eh).max(wy)),
        )
    }

    fn logical_window_rect(window: &WebviewWindow) -> Result<(f64, f64, f64, f64), String> {
        let (Ok(position), Ok(scale), Ok(size)) = (
            window.outer_position(),
            window.scale_factor(),
            window.inner_size(),
        ) else {
            return Err("无法读取挂件窗口位置".into());
        };
        if scale <= 0.0 {
            return Err("挂件窗口缩放比例无效".into());
        }
        Ok((
            position.x as f64 / scale,
            position.y as f64 / scale,
            size.width as f64 / scale,
            size.height as f64 / scale,
        ))
    }

    /// Apply the real Win32 z-order for a widget window.
    ///
    /// * `top`: ordinary always-on-top window (WS_EX_TOPMOST band), allowed to
    ///   activate and float above every normal application window.
    /// * `desktop`: non-activating tool window (WS_EX_NOACTIVATE |
    ///   WS_EX_TOOLWINDOW) moved to `HWND_BOTTOM`. It stays above the desktop
    ///   wallpaper but below every ordinary window, is covered whenever an app
    ///   window overlaps it, and clicking it does not raise or focus it.
    fn apply_widget_layer(window: &WebviewWindow, layer: &str) -> Result<(), String> {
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
    fn set_widget_z_order(window: &WebviewWindow, top: bool) -> Result<(), String> {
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

    fn save_locked(app: &AppHandle, prefs: &LocalPreferences) {
        let state = app.state::<AppState>();
        let _ = crate::save_preferences(&state.preferences_path, prefs);
    }

    fn commit_prefs(app: &AppHandle, next: &LocalPreferences) -> Result<(), String> {
        let state = app.state::<AppState>();
        crate::save_preferences(&state.preferences_path, next)?;
        *state.preferences.lock().unwrap_or_else(|e| e.into_inner()) = next.clone();
        Ok(())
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

    /// A native close on the shared task board unpins every task in it; a note
    /// window only removes its own preference.
    fn clear_for_window_close(app: &AppHandle, kind: &str, id: &str) {
        let state = app.state::<AppState>();
        let mut prefs = state.preferences.lock().unwrap_or_else(|e| e.into_inner());
        let before = prefs.widgets.len();
        if kind == "task" {
            prefs.widgets.retain(|widget| widget.kind != "task");
        } else {
            prefs
                .widgets
                .retain(|widget| !(widget.kind == kind && widget.id == id));
        }
        if prefs.widgets.len() != before {
            let snapshot = prefs.clone();
            drop(prefs);
            save_locked(app, &snapshot);
        }
    }

    fn persist_geometry(app: &AppHandle, kind: &str, id: &str) {
        let label = if kind == "task" {
            match existing_task_window(app) {
                Some(window) => window.label().to_owned(),
                None => label_for(kind, id),
            }
        } else {
            label_for(kind, id)
        };
        let Some(window) = app.get_webview_window(&label) else {
            return;
        };
        let Ok((x, y, width, height)) = logical_window_rect(&window) else {
            return;
        };
        let state = app.state::<AppState>();
        let mut prefs = state.preferences.lock().unwrap_or_else(|e| e.into_inner());
        let Some(first) = prefs
            .widgets
            .iter()
            .find(|widget| same_target(widget, kind, id))
        else {
            return;
        };
        let collapsed = first.collapsed;
        let mut changed = false;
        for widget in prefs
            .widgets
            .iter_mut()
            .filter(|widget| same_target(widget, kind, id))
        {
            if collapsed {
                changed |= widget.collapsed_x != Some(x) || widget.collapsed_y != Some(y);
                widget.collapsed_x = Some(x);
                widget.collapsed_y = Some(y);
            } else {
                let width = width.max(MIN_WIDTH);
                let height = height.max(MIN_HEIGHT);
                changed |= widget.x != Some(x)
                    || widget.y != Some(y)
                    || widget.width != Some(width)
                    || widget.height != Some(height);
                widget.x = Some(x);
                widget.y = Some(y);
                widget.width = Some(width);
                widget.height = Some(height);
            }
        }
        if changed {
            let snapshot = prefs.clone();
            drop(prefs);
            save_locked(app, &snapshot);
        }
    }

    /// Snap the given widget window to the closest work-area edge when it is
    /// within the threshold. Shared by the explicit command and the automatic
    /// native drag-release detector.
    fn snap_widget_now(
        app: &AppHandle,
        window: &WebviewWindow,
        kind: &str,
        id: &str,
    ) -> Result<Value, String> {
        let old_prefs = app.state::<AppState>().prefs_snapshot();
        let Some(template) = target_pref(&old_prefs, kind, id).cloned() else {
            return Err("这个挂件当前没有固定在桌面".into());
        };
        let (cur_x, cur_y, cur_w, cur_h) = logical_window_rect(window)?;
        let (wx, wy, ww, wh) = monitor_work_area(app, Some(window));
        let candidates = [
            ("left", (cur_x - wx).abs(), wx, cur_y),
            (
                "right",
                (wx + ww - cur_w - cur_x).abs(),
                (wx + ww - cur_w).max(wx),
                cur_y,
            ),
            ("top", (cur_y - wy).abs(), cur_x, wy),
            (
                "bottom",
                (wy + wh - cur_h - cur_y).abs(),
                cur_x,
                (wy + wh - cur_h).max(wy),
            ),
        ];
        let best = candidates
            .into_iter()
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .unwrap_or(("", f64::INFINITY, cur_x, cur_y));
        let (dock, mut x, mut y) = if best.1 <= SNAP_DISTANCE {
            (
                best.0,
                clamp_f(best.2, wx, (wx + ww - cur_w).max(wx)),
                clamp_f(best.3, wy, (wy + wh - cur_h).max(wy)),
            )
        } else {
            (
                "",
                clamp_f(cur_x, wx, (wx + ww - cur_w).max(wx)),
                clamp_f(cur_y, wy, (wy + wh - cur_h).max(wy)),
            )
        };
        // A compact strip changes orientation between side edges (vertical)
        // and top/bottom edges (horizontal). Resize and re-anchor it after the
        // snap so the docked edge always has the matching compact shape.
        let (mut target_w, mut target_h) = (cur_w, cur_h);
        if template.collapsed && !dock.is_empty() {
            let size = collapsed_size(kind, dock);
            if (size.0 - cur_w).abs() > 0.1 || (size.1 - cur_h).abs() > 0.1 {
                target_w = size.0;
                target_h = size.1;
                let max_x = (wx + ww - target_w).max(wx);
                let max_y = (wy + wh - size.1).max(wy);
                let pos = match dock {
                    "left" => (wx, clamp_f(y, wy, max_y)),
                    "right" => ((wx + ww - target_w).max(wx), clamp_f(y, wy, max_y)),
                    "top" => (clamp_f(x, wx, max_x), wy),
                    "bottom" => (clamp_f(x, wx, max_x), (wy + wh - size.1).max(wy)),
                    _ => (clamp_f(x, wx, max_x), clamp_f(y, wy, max_y)),
                };
                x = pos.0;
                y = pos.1;
            }
        }
        let mut next = old_prefs.clone();
        for widget in next
            .widgets
            .iter_mut()
            .filter(|widget| same_target(widget, kind, id))
        {
            widget.dock = dock.to_owned();
            if widget.collapsed {
                widget.collapsed_x = Some(x);
                widget.collapsed_y = Some(y);
            } else {
                widget.x = Some(x);
                widget.y = Some(y);
            }
        }
        commit_prefs(app, &next)?;
        let resized = (target_w - cur_w).abs() > 0.1 || (target_h - cur_h).abs() > 0.1;
        let moved = (x - cur_x).abs() > 0.1 || (y - cur_y).abs() > 0.1;
        if resized || moved {
            let applied = (|| -> Result<(), String> {
                if resized {
                    window
                        .set_size(LogicalSize::new(target_w, target_h))
                        .map_err(|error| format!("无法调整挂件尺寸：{error}"))?;
                }
                if moved {
                    window
                        .set_position(LogicalPosition::new(x, y))
                        .map_err(|error| format!("无法吸附到屏幕边缘：{error}"))?;
                }
                Ok(())
            })();
            if let Err(error) = applied {
                let _ = commit_prefs(app, &old_prefs);
                let _ = window.set_size(LogicalSize::new(cur_w, cur_h));
                let _ = window.set_position(LogicalPosition::new(cur_x, cur_y));
                return Err(error);
            }
        }
        Ok(json!({
            "dock": dock, "x": x, "y": y, "width": target_w, "height": target_h,
            "collapsed": template.collapsed, "layer": template.effective_layer()
        }))
    }

    /// Wait for the left mouse button to be released after native dragging,
    /// then snap the latest move on the main thread. A newer move sequence
    /// cancels any older waiter so only the final stop position is snapped.
    fn schedule_auto_snap(app: &AppHandle, label: &str, kind: &str, id: &str) {
        let sequence = next_move_sequence(label);
        let waiter_app = app.clone();
        let waiter_label = label.to_owned();
        let waiter_kind = kind.to_owned();
        let waiter_id = id.to_owned();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(70));
            if current_move_sequence(&waiter_label) != sequence {
                return;
            }
            if drag_button_down() {
                continue;
            }
            let snap_app = waiter_app.clone();
            let snap_label = waiter_label.clone();
            let snap_kind = waiter_kind.clone();
            let snap_id = waiter_id.clone();
            let scheduled = waiter_app.run_on_main_thread(move || {
                if current_move_sequence(&snap_label) != sequence {
                    return;
                }
                if let Some(window) = snap_app.get_webview_window(&snap_label) {
                    if snap_widget_now(&snap_app, &window, &snap_kind, &snap_id).is_ok() {
                        let _ = snap_app.emit("widget-refresh", ());
                    }
                }
            });
            if scheduled.is_err() {
                return;
            }
            return;
        });
    }

    /// Resolve the expanded geometry against the primary work area. Saved
    /// positions that would land completely off-screen are rejected.
    fn resolve_geometry(
        app: &AppHandle,
        kind: &str,
        pref: Option<&WidgetPref>,
        index: usize,
    ) -> (f64, f64, f64, f64) {
        let (wx, wy, ww, wh) = monitor_work_area(app, None);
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
        if let Some(pref) = pref {
            match normalize_widget_dock(&pref.dock) {
                "left" => x = wx,
                "right" => x = (wx + ww - width).max(wx),
                "top" => y = wy,
                "bottom" => y = (wy + wh - height).max(wy),
                _ => {}
            }
        }
        x = clamp_f(x, wx, (wx + ww - 70.0).max(wx));
        y = clamp_f(y, wy, (wy + wh - 48.0).max(wy));
        (x, y, width, height)
    }

    /// Normalize a saved preference before spawning its window, including the
    /// compact position when the card was left collapsed.
    fn prepare_pref_for_spawn(app: &AppHandle, pref: &WidgetPref, index: usize) -> WidgetPref {
        let mut next = pref.clone();
        next.dock = normalize_widget_dock(&next.dock).to_owned();
        let (x, y, width, height) = resolve_geometry(app, &next.kind, Some(&next), index);
        next.x = Some(x);
        next.y = Some(y);
        next.width = Some(width);
        next.height = Some(height);
        if next.collapsed {
            let work = monitor_work_area(app, None);
            let size = collapsed_size(&next.kind, &next.dock);
            let pos = if next.dock.is_empty() {
                match (next.collapsed_x, next.collapsed_y) {
                    (Some(cx), Some(cy)) => (
                        clamp_f(cx, work.0, (work.0 + work.2 - size.0).max(work.0)),
                        clamp_f(cy, work.1, (work.1 + work.3 - size.1).max(work.1)),
                    ),
                    _ => collapsed_position((x, y, width, height), size, "", work),
                }
            } else {
                collapsed_position((x, y, width, height), size, &next.dock, work)
            };
            next.collapsed_x = Some(pos.0);
            next.collapsed_y = Some(pos.1);
        }
        next
    }

    fn spawn_widget(app: &AppHandle, pref: WidgetPref, label: String) -> Result<(), String> {
        let layer = pref.effective_layer();
        let top = layer == WIDGET_LAYER_TOP;
        let title = if pref.kind == "task" {
            "牢坚果 · 任务挂件"
        } else {
            "牢坚果 · 笔记挂件"
        };
        let default_size = if pref.kind == "task" {
            TASK_DEFAULT
        } else {
            NOTE_DEFAULT
        };
        let dock = normalize_widget_dock(&pref.dock);
        let (width, height) = if pref.collapsed {
            collapsed_size(&pref.kind, dock)
        } else {
            (
                pref.width.unwrap_or(default_size.0),
                pref.height.unwrap_or(default_size.1),
            )
        };
        let x = if pref.collapsed {
            pref.collapsed_x.unwrap_or(pref.x.unwrap_or(80.0))
        } else {
            pref.x.unwrap_or(80.0)
        };
        let y = if pref.collapsed {
            pref.collapsed_y.unwrap_or(pref.y.unwrap_or(80.0))
        } else {
            pref.y.unwrap_or(80.0)
        };
        let window = tauri::WebviewWindowBuilder::new(
            app,
            &label,
            tauri::WebviewUrl::App("widget.html".into()),
        )
        .title(title)
        .inner_size(width, height)
        .min_inner_size(MIN_COLLAPSED_WINDOW.0, MIN_COLLAPSED_WINDOW.1)
        .position(x, y)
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
        let event_label = label.clone();
        window.on_window_event(move |event| match event {
            WindowEvent::Moved(_) => {
                persist_geometry(&event_app, &event_kind, &event_id);
                // Native window dragging posts WM_NCLBUTTONDOWN and returns
                // immediately, so the renderer cannot reliably detect the end
                // of a drag. Remember moves that happened while the left
                // mouse button was held; once the button is released, snap the
                // latest position to a nearby work-area edge.
                if drag_button_down() {
                    schedule_auto_snap(&event_app, &event_label, &event_kind, &event_id);
                }
            }
            WindowEvent::Resized(_) => {
                persist_geometry(&event_app, &event_kind, &event_id);
            }
            WindowEvent::CloseRequested { .. } => {
                // Alt+F4 / system close unpins the board's tasks or this note,
                // except during application shutdown where the pin survives.
                if !crate::is_shutting_down() {
                    persist_geometry(&event_app, &event_kind, &event_id);
                    clear_for_window_close(&event_app, &event_kind, &event_id);
                    let _ = event_app.emit("widget-list-changed", ());
                    let _ = event_app.emit("widget-refresh", ());
                }
            }
            WindowEvent::Destroyed => {
                if crate::is_shutting_down() {
                    persist_geometry(&event_app, &event_kind, &event_id);
                } else {
                    clear_for_window_close(&event_app, &event_kind, &event_id);
                    let _ = event_app.emit("widget-list-changed", ());
                    let _ = event_app.emit("widget-refresh", ());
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
                    let sink_window = event_app.get_webview_window(&event_label);
                    if let Some(window) = sink_window {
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
                    let sink_label = event_label.clone();
                    std::thread::spawn(move || {
                        for delay_ms in [80u64, 140] {
                            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                            let sink_app = sink_app.clone();
                            let sink_kind = sink_kind.clone();
                            let sink_id = sink_id.clone();
                            let sink_label = sink_label.clone();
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
                                if let Some(window) = sink_app.get_webview_window(&sink_label) {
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

    fn reveal_widget_window(app: &AppHandle, window: &WebviewWindow, kind: &str, id: &str) {
        let _ = window.show();
        let _ = window.unminimize();
        let layer = current_widget_layer(app, kind, id);
        if layer == WIDGET_LAYER_TOP {
            let _ = window.set_focus();
        } else {
            let _ = apply_widget_layer(window, WIDGET_LAYER_DESKTOP);
        }
    }

    /// Called once at startup: recreate every widget pinned in the previous
    /// run at its saved position. All pinned tasks are restored into one board
    /// window; notes keep one window each. Content stays hidden until unlock.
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
        if let Some(first_task) = widgets
            .iter()
            .find(|widget| widget.kind == "task" && valid_id(&widget.id))
            .cloned()
        {
            if existing_task_window(&app).is_none() {
                let prepared = prepare_pref_for_spawn(&app, &first_task, 0);
                let label = label_for("task", &first_task.id);
                let _ = spawn_widget(&app, prepared, label);
            }
        }
        for (index, widget) in widgets.into_iter().enumerate() {
            if widget.kind == "task" {
                continue;
            }
            if valid_kind(&widget.kind).is_err() || !valid_id(&widget.id) {
                continue;
            }
            let label = label_for(&widget.kind, &widget.id);
            if app.get_webview_window(&label).is_some() {
                continue;
            }
            let prepared = prepare_pref_for_spawn(&app, &widget, index);
            let _ = spawn_widget(&app, prepared, label);
        }
    }

    /// Remove a widget whose task/note was deleted (from this UI or by sync).
    /// Other tasks in the shared board keep the board window open.
    pub(crate) fn cleanup_for_deleted(app: &AppHandle, kind: &str, id: &str) {
        let remaining_tasks = {
            let state = app.state::<AppState>();
            let mut prefs = state.preferences.lock().unwrap_or_else(|e| e.into_inner());
            let before = prefs.widgets.len();
            prefs
                .widgets
                .retain(|widget| !(widget.kind == kind && widget.id == id));
            let remaining = prefs
                .widgets
                .iter()
                .filter(|widget| widget.kind == "task")
                .count();
            if prefs.widgets.len() != before {
                let snapshot = prefs.clone();
                drop(prefs);
                save_locked(app, &snapshot);
            }
            remaining
        };
        if kind == "task" {
            if remaining_tasks == 0 {
                if let Some(window) = existing_task_window(app) {
                    let _ = window.close();
                }
            }
        } else if let Some(window) = app.get_webview_window(&label_for(kind, id)) {
            let _ = window.close();
        }
        let _ = app.emit("widget-list-changed", ());
        let _ = app.emit("widget-refresh", ());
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

        if kind == "task" {
            let existing_window = existing_task_window(&app);
            let prefs = state.prefs_snapshot();
            let existing_pref = prefs
                .widgets
                .iter()
                .find(|widget| widget.kind == "task" && widget.id == id)
                .cloned();
            if let Some(window) = existing_window {
                if existing_pref.is_some() {
                    reveal_widget_window(&app, &window, "task", &id);
                    let layer = current_widget_layer(&app, "task", &id);
                    return Ok(json!({
                        "opened": true, "existing": true, "label": window.label(), "layer": layer
                    }));
                }
                let Some(template) = target_pref(&prefs, "task", &id).cloned() else {
                    return Err("任务挂件状态无效，请重试".into());
                };
                let record = WidgetPref {
                    kind: "task".into(),
                    id: id.clone(),
                    ..template
                };
                let mut next = prefs.clone();
                next.widgets
                    .retain(|widget| !(widget.kind == "task" && widget.id == id));
                next.widgets.push(record);
                commit_prefs(&app, &next)?;
                reveal_widget_window(&app, &window, "task", &id);
                let _ = app.emit("widget-list-changed", ());
                let _ = app.emit("widget-refresh", ());
                let layer = current_widget_layer(&app, "task", &id);
                return Ok(json!({
                    "opened": true, "existing": false, "label": window.label(), "layer": layer
                }));
            }
            let index = prefs.widgets.len();
            let record = if let Some(template) = prefs
                .widgets
                .iter()
                .find(|widget| widget.kind == "task")
                .cloned()
            {
                WidgetPref {
                    kind: "task".into(),
                    id: id.clone(),
                    ..template
                }
            } else {
                let (x, y, width, height) =
                    resolve_geometry(&app, "task", existing_pref.as_ref(), index);
                let layer = normalize_widget_layer(&prefs.widget_layer);
                WidgetPref {
                    kind: "task".into(),
                    id: id.clone(),
                    x: Some(x),
                    y: Some(y),
                    width: Some(width),
                    height: Some(height),
                    pinned: layer == WIDGET_LAYER_TOP,
                    layer: layer.to_owned(),
                    collapsed: false,
                    dock: String::new(),
                    collapsed_x: None,
                    collapsed_y: None,
                }
            };
            let prepared = prepare_pref_for_spawn(&app, &record, index);
            let mut next = prefs.clone();
            next.widgets
                .retain(|widget| !(widget.kind == "task" && widget.id == id));
            next.widgets.push(prepared.clone());
            let first_id = next
                .widgets
                .iter()
                .find(|widget| widget.kind == "task")
                .map(|widget| widget.id.clone())
                .unwrap_or_else(|| id.clone());
            let label = label_for("task", &first_id);
            state.suppress_autolock_for(1500);
            spawn_widget(&app, prepared.clone(), label.clone())?;
            if let Err(error) = commit_prefs(&app, &next) {
                if let Some(window) = app.get_webview_window(&label) {
                    let _ = window.close();
                }
                return Err(error);
            }
            let _ = app.emit("widget-list-changed", ());
            let _ = app.emit("widget-refresh", ());
            let layer = prepared.effective_layer();
            return Ok(json!({
                "opened": true, "existing": false, "label": label, "layer": layer
            }));
        }

        // Note widgets remain individual cards.
        let label = label_for(&kind, &id);
        if let Some(existing) = app.get_webview_window(&label) {
            reveal_widget_window(&app, &existing, &kind, &id);
            let layer = current_widget_layer(&app, &kind, &id);
            return Ok(json!({
                "opened": true, "existing": true, "label": label, "layer": layer
            }));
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
            collapsed: previous.is_some_and(|widget| widget.collapsed),
            dock: previous
                .map(|widget| widget.dock.clone())
                .unwrap_or_default(),
            collapsed_x: previous.and_then(|widget| widget.collapsed_x),
            collapsed_y: previous.and_then(|widget| widget.collapsed_y),
        };
        let prepared = prepare_pref_for_spawn(&app, &record, index);
        next.widgets.push(prepared.clone());
        state.suppress_autolock_for(1500);
        spawn_widget(&app, prepared.clone(), label.clone())?;
        if let Err(error) = commit_prefs(&app, &next) {
            if let Some(window) = app.get_webview_window(&label) {
                let _ = window.close();
            }
            return Err(error);
        }
        let _ = app.emit("widget-list-changed", ());
        let _ = app.emit("widget-refresh", ());
        let layer = prepared.effective_layer();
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
        if valid_kind(&kind).is_err() {
            return Ok(json!({ "state": "missing" }));
        }
        let prefs = state.prefs_snapshot();
        let visual = target_pref(&prefs, &kind, &id).cloned();
        let layer = visual
            .as_ref()
            .map(WidgetPref::effective_layer)
            .unwrap_or_else(|| normalize_widget_layer(&prefs.widget_layer));
        let collapsed = visual.as_ref().is_some_and(|widget| widget.collapsed);
        let dock = visual
            .as_ref()
            .map(|widget| normalize_widget_dock(&widget.dock))
            .unwrap_or("");
        let unlocked = state
            .vault
            .status()
            .ok()
            .is_some_and(|status| status["unlocked"] == json!(true));
        if !unlocked && !state.password_protected() {
            let _ = state.try_silent_unlock();
        }
        let Ok(workspace) = state.vault.workspace() else {
            return Ok(json!({
                "state": "locked", "kind": kind, "layer": layer,
                "collapsed": collapsed, "dock": dock
            }));
        };

        if kind == "task" {
            if visual.is_none() {
                return Ok(json!({
                    "state": "missing", "kind": "task", "layer": layer,
                    "collapsed": collapsed, "dock": dock
                }));
            }
            let mut tasks = Vec::new();
            let mut kept_ids = Vec::new();
            let mut missing = false;
            for pref in prefs.widgets.iter().filter(|widget| widget.kind == "task") {
                if let Some(task) = workspace.tasks.iter().find(|task| task.id == pref.id) {
                    tasks.push(task.clone());
                    kept_ids.push(pref.id.clone());
                } else {
                    missing = true;
                }
            }
            if missing {
                let mut next = prefs.clone();
                next.widgets
                    .retain(|widget| widget.kind != "task" || kept_ids.contains(&widget.id));
                let _ = commit_prefs(&app, &next);
                let _ = app.emit("widget-list-changed", ());
                let _ = app.emit("widget-refresh", ());
            }
            if tasks.is_empty() {
                return Ok(json!({
                    "state": "missing", "kind": "task", "layer": layer,
                    "collapsed": collapsed, "dock": dock
                }));
            }
            let first = tasks[0].clone();
            return Ok(json!({
                "state": "ok", "kind": "task", "task": first,
                "tasks": tasks, "count": tasks.len(),
                "layer": layer, "collapsed": collapsed, "dock": dock
            }));
        }

        let Some(pref) = prefs
            .widgets
            .iter()
            .find(|widget| widget.kind == kind && widget.id == id)
            .cloned()
        else {
            return Ok(json!({
                "state": "missing", "kind": kind, "layer": layer,
                "collapsed": collapsed, "dock": dock
            }));
        };
        if let Some(note) = workspace.notes.iter().find(|note| note.id == id) {
            let layer = pref.effective_layer();
            let dock = normalize_widget_dock(&pref.dock);
            return Ok(json!({
                "state": "ok", "kind": "note", "note": note,
                "layer": layer, "collapsed": pref.collapsed, "dock": dock
            }));
        }
        // The record is gone; forget the pin so it is not restored next time.
        remove_widget_pref(&app, &kind, &id);
        let _ = app.emit("widget-list-changed", ());
        let _ = app.emit("widget-refresh", ());
        Ok(json!({
            "state": "missing", "kind": kind, "layer": pref.effective_layer(),
            "collapsed": pref.collapsed, "dock": normalize_widget_dock(&pref.dock)
        }))
    }

    /// Quick-add a task straight from the desktop task card. The task is saved
    /// to the vault and pinned to the shared task board in one step, so it
    /// appears in the widget immediately and in the main workspace on refresh.
    #[tauri::command]
    pub async fn widget_add_task(
        app: AppHandle,
        state: State<'_, AppState>,
        title: String,
        quadrant: Option<u8>,
    ) -> Result<Value, String> {
        let title = title.trim().to_owned();
        if title.is_empty() {
            return Err("先写下要添加的任务".into());
        }
        if title.chars().count() > crate::work::TASK_TITLE_MAX {
            return Err(format!(
                "任务标题不能超过 {} 个字符",
                crate::work::TASK_TITLE_MAX
            ));
        }
        let quadrant = quadrant.unwrap_or(2).clamp(1, 4);
        let before: std::collections::HashSet<String> = state
            .vault
            .workspace()
            .map(|workspace| workspace.tasks.into_iter().map(|task| task.id).collect())
            .unwrap_or_default();
        let input = TaskInput {
            title,
            details: String::new(),
            quadrant,
            source: String::new(),
            due_date: String::new(),
            completed: false,
            note_ids: Vec::new(),
        };
        state.vault.create_task(input)?;
        let workspace = state.vault.workspace()?;
        let Some(new_task) = workspace
            .tasks
            .iter()
            .find(|task| !before.contains(&task.id))
            .cloned()
        else {
            return Err("任务已保存，但未能定位新任务，请打开主界面查看".into());
        };
        let prefs = state.prefs_snapshot();
        let template = prefs
            .widgets
            .iter()
            .find(|widget| widget.kind == "task")
            .cloned();
        let (x, y, width, height) = match &template {
            Some(existing) => (
                existing.x.unwrap_or(80.0),
                existing.y.unwrap_or(80.0),
                existing.width.unwrap_or(TASK_DEFAULT.0),
                existing.height.unwrap_or(TASK_DEFAULT.1),
            ),
            None => resolve_geometry(&app, "task", None, prefs.widgets.len()),
        };
        let layer = template
            .as_ref()
            .map(WidgetPref::effective_layer)
            .unwrap_or_else(|| normalize_widget_layer(&prefs.widget_layer));
        let mut next = prefs.clone();
        let board_anchor = next
            .widgets
            .iter()
            .find(|widget| widget.kind == "task")
            .map(|widget| widget.id.clone())
            .unwrap_or_else(|| new_task.id.clone());
        let record = WidgetPref {
            kind: "task".into(),
            id: new_task.id.clone(),
            x: Some(x),
            y: Some(y),
            width: Some(width),
            height: Some(height),
            pinned: layer == WIDGET_LAYER_TOP,
            layer: layer.to_owned(),
            collapsed: false,
            dock: String::new(),
            collapsed_x: None,
            collapsed_y: None,
        };
        let insert_at = next
            .widgets
            .iter()
            .position(|widget| widget.kind == "task")
            .unwrap_or(next.widgets.len());
        next.widgets.insert(insert_at, record.clone());
        commit_prefs(&app, &next)?;
        if existing_task_window(&app).is_none() {
            let label = label_for("task", &board_anchor);
            let prepared = prepare_pref_for_spawn(&app, &record, next.widgets.len() - 1);
            state.suppress_autolock_for(1500);
            if let Err(error) = spawn_widget(&app, prepared, label) {
                // The task itself is already saved; only undo the pin if its
                // window could not be created.
                let mut rollback = state.prefs_snapshot();
                rollback
                    .widgets
                    .retain(|widget| !(widget.kind == "task" && widget.id == new_task.id));
                let _ = commit_prefs(&app, &rollback);
                return Err(error);
            }
        }
        let _ = app.emit(
            "vault-record-changed",
            json!({ "kind": "task", "id": new_task.id }),
        );
        let _ = app.emit("widget-list-changed", ());
        let _ = app.emit("widget-refresh", ());
        Ok(json!({ "ok": true, "id": new_task.id }))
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
        let _ = app.emit("widget-refresh", ());
        Ok(json!({ "ok": true, "completed": completed }))
    }

    /// Switch one widget between `desktop` (贴在桌面) and `top` (置顶最上层).
    /// All task preferences share the task board window, so changing its layer
    /// updates every task entry together.
    #[tauri::command]
    pub async fn widget_set_layer(
        app: AppHandle,
        state: State<'_, AppState>,
        kind: String,
        id: String,
        layer: String,
    ) -> Result<Value, String> {
        valid_kind(&kind)?;
        let layer = match layer.trim() {
            WIDGET_LAYER_DESKTOP => WIDGET_LAYER_DESKTOP,
            WIDGET_LAYER_TOP => WIDGET_LAYER_TOP,
            _ => return Err("挂件层级无效，只支持 desktop（贴在桌面）或 top（置顶最上层）".into()),
        };
        let mut next = state.prefs_snapshot();
        let mut found = false;
        for widget in next
            .widgets
            .iter_mut()
            .filter(|widget| same_target(widget, &kind, &id))
        {
            found = true;
            widget.layer = layer.to_owned();
            widget.pinned = layer == WIDGET_LAYER_TOP;
        }
        if !found {
            return Err("这个挂件当前没有固定在桌面".into());
        }
        commit_prefs(&app, &next)?;
        let window = if kind == "task" {
            existing_task_window(&app)
        } else {
            app.get_webview_window(&label_for(&kind, &id))
        };
        if let Some(window) = window {
            apply_widget_layer(&window, layer)?;
        }
        let _ = app.emit("widget-list-changed", ());
        let _ = app.emit("widget-refresh", ());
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
        commit_prefs(&app, &next)?;
        let mut windows = Vec::new();
        if next.widgets.iter().any(|widget| widget.kind == "task") {
            if let Some(window) = existing_task_window(&app) {
                windows.push(window);
            }
        }
        for widget in next.widgets.iter().filter(|widget| widget.kind == "note") {
            if let Some(window) = app.get_webview_window(&label_for("note", &widget.id)) {
                windows.push(window);
            }
        }
        let mut applied = 0usize;
        let mut failed = false;
        for window in windows {
            if apply_widget_layer(&window, layer).is_ok() {
                applied += 1;
            } else {
                failed = true;
            }
        }
        let _ = app.emit("widget-list-changed", ());
        let _ = app.emit("widget-refresh", ());
        if failed {
            return Err("默认层级已保存，但有个别已打开挂件未能切换层级，请重试".into());
        }
        Ok(json!({ "widgetLayer": layer, "widgets": next.widgets, "applied": applied }))
    }

    /// Snap a widget to the nearest work-area edge when released close to it.
    /// The docked edge and snapped position are persisted for restart.
    #[tauri::command]
    pub async fn widget_snap(
        app: AppHandle,
        _state: State<'_, AppState>,
        kind: String,
        id: String,
    ) -> Result<Value, String> {
        valid_kind(&kind)?;
        let window = if kind == "task" {
            existing_task_window(&app)
        } else {
            app.get_webview_window(&label_for(&kind, &id))
        }
        .ok_or("挂件窗口还没有打开")?;
        snap_widget_now(&app, &window, &kind, &id)
    }

    /// Collapse a widget into a compact edge strip or expand it back to its
    /// saved card geometry. The expanded geometry is never overwritten by the
    /// compact window size.
    #[tauri::command]
    pub async fn widget_set_collapsed(
        app: AppHandle,
        state: State<'_, AppState>,
        kind: String,
        id: String,
        collapsed: bool,
    ) -> Result<Value, String> {
        valid_kind(&kind)?;
        let window = if kind == "task" {
            existing_task_window(&app)
        } else {
            app.get_webview_window(&label_for(&kind, &id))
        }
        .ok_or("挂件窗口还没有打开")?;
        let old_prefs = state.prefs_snapshot();
        let Some(template) = target_pref(&old_prefs, &kind, &id).cloned() else {
            return Err("这个挂件当前没有固定在桌面".into());
        };
        let dock = normalize_widget_dock(&template.dock).to_owned();
        if template.collapsed == collapsed {
            return Ok(json!({
                "collapsed": collapsed, "dock": dock,
                "layer": template.effective_layer()
            }));
        }
        let current = logical_window_rect(&window)?;
        let work = monitor_work_area(&app, Some(&window));
        let default_expanded = if kind == "task" {
            TASK_DEFAULT
        } else {
            NOTE_DEFAULT
        };
        let (expanded_x, expanded_y, expanded_w, expanded_h) = if template.collapsed {
            (
                template.x.unwrap_or(current.0),
                template.y.unwrap_or(current.1),
                template.width.unwrap_or(default_expanded.0).max(MIN_WIDTH),
                template
                    .height
                    .unwrap_or(default_expanded.1)
                    .max(MIN_HEIGHT),
            )
        } else {
            (
                current.0,
                current.1,
                current.2.max(MIN_WIDTH),
                current.3.max(MIN_HEIGHT),
            )
        };
        let (target_w, target_h, target_x, target_y) = if collapsed {
            let size = collapsed_size(&kind, &dock);
            let pos = collapsed_position(
                (expanded_x, expanded_y, expanded_w, expanded_h),
                size,
                &dock,
                work,
            );
            (size.0, size.1, pos.0, pos.1)
        } else {
            let pos = expanded_position(
                (expanded_x, expanded_y, expanded_w, expanded_h),
                &dock,
                work,
            );
            (expanded_w, expanded_h, pos.0, pos.1)
        };
        let mut next = old_prefs.clone();
        for widget in next
            .widgets
            .iter_mut()
            .filter(|widget| same_target(widget, &kind, &id))
        {
            widget.collapsed = collapsed;
            widget.dock = dock.clone();
            if collapsed {
                widget.x = Some(expanded_x);
                widget.y = Some(expanded_y);
                widget.width = Some(expanded_w);
                widget.height = Some(expanded_h);
                widget.collapsed_x = Some(target_x);
                widget.collapsed_y = Some(target_y);
            } else {
                widget.x = Some(target_x);
                widget.y = Some(target_y);
                widget.width = Some(target_w);
                widget.height = Some(target_h);
            }
        }
        commit_prefs(&app, &next)?;
        let applied = (|| -> Result<(), String> {
            window
                .set_size(LogicalSize::new(target_w, target_h))
                .map_err(|error| format!("无法调整挂件尺寸：{error}"))?;
            window
                .set_position(LogicalPosition::new(target_x, target_y))
                .map_err(|error| format!("无法移动挂件：{error}"))?;
            Ok(())
        })();
        if let Err(error) = applied {
            let _ = commit_prefs(&app, &old_prefs);
            let _ = window.set_size(LogicalSize::new(current.2, current.3));
            let _ = window.set_position(LogicalPosition::new(current.0, current.1));
            return Err(error);
        }
        let _ = app.emit("widget-list-changed", ());
        let _ = app.emit("widget-refresh", ());
        Ok(json!({
            "collapsed": collapsed, "dock": dock, "x": target_x, "y": target_y,
            "width": target_w, "height": target_h, "layer": template.effective_layer()
        }))
    }

    #[tauri::command]
    pub async fn widget_close(
        app: AppHandle,
        state: State<'_, AppState>,
        kind: String,
        id: String,
    ) -> Result<Value, String> {
        valid_kind(&kind)?;
        let close_all_tasks = kind == "task" && id.is_empty();
        if !close_all_tasks && !valid_id(&id) {
            return Err("记录编号无效".into());
        }
        let mut next = state.prefs_snapshot();
        if close_all_tasks {
            next.widgets.retain(|widget| widget.kind != "task");
        } else {
            next.widgets
                .retain(|widget| !(widget.kind == kind && widget.id == id));
        }
        commit_prefs(&app, &next)?;
        if kind == "task" {
            let close_board =
                close_all_tasks || !next.widgets.iter().any(|widget| widget.kind == "task");
            if close_board {
                if let Some(window) = existing_task_window(&app) {
                    let _ = window.close();
                }
            }
        } else if let Some(window) = app.get_webview_window(&label_for(&kind, &id)) {
            let _ = window.close();
        }
        let _ = app.emit("widget-list-changed", ());
        let _ = app.emit("widget-refresh", ());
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
        let target_id = if kind == "task" {
            let prefs = app.state::<AppState>().prefs_snapshot();
            if prefs
                .widgets
                .iter()
                .any(|widget| widget.kind == "task" && widget.id == id)
            {
                id
            } else {
                prefs
                    .widgets
                    .iter()
                    .find(|widget| widget.kind == "task")
                    .map(|widget| widget.id.clone())
                    .unwrap_or(id)
            }
        } else {
            id
        };
        if !valid_id(&target_id) {
            return Err("记录编号无效".into());
        }
        app.state::<AppState>().suppress_autolock_for(1500);
        if let Some(main) = app.get_webview_window("main") {
            let _ = main.show();
            let _ = main.unminimize();
            let _ = main.set_focus();
        }
        let _ = app.emit(
            "widget-open-record",
            json!({ "kind": kind, "id": target_id }),
        );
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
    pub async fn widget_add_task(
        _app: AppHandle,
        _state: State<'_, AppState>,
        _title: String,
        _quadrant: Option<u8>,
    ) -> Result<Value, String> {
        Err("桌面挂件目前仅支持 Windows 桌面版".into())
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
    pub async fn widget_snap(
        _app: AppHandle,
        _state: State<'_, AppState>,
        _kind: String,
        _id: String,
    ) -> Result<Value, String> {
        Err("桌面挂件目前仅支持 Windows 桌面版".into())
    }
    #[tauri::command]
    pub async fn widget_set_collapsed(
        _app: AppHandle,
        _state: State<'_, AppState>,
        _kind: String,
        _id: String,
        _collapsed: bool,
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
