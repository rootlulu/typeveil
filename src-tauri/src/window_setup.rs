use crate::commands::fs_atomic::DroppedPathAllowlist;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{
    AppHandle, DragDropEvent, Emitter, Manager, Runtime, State, WebviewUrl, WebviewWindowBuilder,
    Window, WindowEvent,
};

static HANDSHAKE_SEQ: AtomicU64 = AtomicU64::new(1);
const CLOSE_PRECHECK_TIMEOUT_MS: u64 = 4000;

#[derive(Serialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct CloseCheckEventPayload {
    pub handshake_id: u64,
    pub quit_whole_app: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
enum CloseStage {
    #[default]
    Idle,
    Precheck,
    WebConfirm,
    NativeConfirm,
    Approved,
}

#[derive(Clone)]
struct WindowDirtyRecord {
    session_id: u64,
    current_revision: u64,
    is_dirty: bool,
    stage: CloseStage,
    active_handshake_id: u64,
    quit_whole_app: bool,
    last_title: String,
}

impl Default for WindowDirtyRecord {
    fn default() -> Self {
        Self {
            session_id: 1,
            current_revision: 0,
            is_dirty: false,
            stage: CloseStage::Idle,
            active_handshake_id: 0,
            quit_whole_app: false,
            last_title: String::new(),
        }
    }
}

#[derive(Default, Clone)]
pub struct WindowLifecycleRegistry {
    records: Arc<Mutex<HashMap<String, WindowDirtyRecord>>>,
}

pub enum CloseHandshakeStep {
    AllowImmediate,
    RefocusConfirmDialog(bool),
    AlreadyInProgress,
    AskFrontendFlush(u64),
}

impl WindowLifecycleRegistry {
    pub fn sync_revision(
        &self,
        label: &str,
        session_id: u64,
        revision: u64,
        _saved_revision: u64,
        is_dirty: bool,
        title: &str,
    ) -> Option<bool> {
        if let Ok(mut guard) = self.records.lock() {
            let rec = guard.entry(label.to_string()).or_default();
            if rec.session_id != session_id {
                return None;
            }
            rec.current_revision = revision;
            rec.is_dirty = is_dirty;
            let title_changed = rec.last_title != title;
            if title_changed {
                rec.last_title = title.to_string();
            }
            return Some(title_changed);
        }
        None
    }

    pub fn current_session_id(&self, label: &str) -> u64 {
        if let Ok(mut guard) = self.records.lock() {
            return guard.entry(label.to_string()).or_default().session_id;
        }
        1
    }

    pub fn is_newer_session(&self, label: &str, next_session_id: u64) -> bool {
        if let Ok(mut guard) = self.records.lock() {
            return next_session_id > guard.entry(label.to_string()).or_default().session_id;
        }
        false
    }

    pub fn reset_for_new_session(&self, label: &str, next_session_id: u64) {
        if let Ok(mut guard) = self.records.lock() {
            let rec = guard.entry(label.to_string()).or_default();
            rec.session_id = next_session_id;
            rec.current_revision = 0;
            rec.is_dirty = false;
        }
    }

    pub fn begin_close_handshake(&self, label: &str, quit_whole_app: bool) -> CloseHandshakeStep {
        let mut guard = match self.records.lock() {
            Ok(g) => g,
            Err(_) => return CloseHandshakeStep::AlreadyInProgress,
        };
        let rec = guard.entry(label.to_string()).or_default();
        match rec.stage {
            CloseStage::Approved => CloseHandshakeStep::AllowImmediate,
            CloseStage::WebConfirm => {
                rec.quit_whole_app = rec.quit_whole_app || quit_whole_app;
                CloseHandshakeStep::RefocusConfirmDialog(rec.quit_whole_app)
            }
            CloseStage::Precheck | CloseStage::NativeConfirm => {
                rec.quit_whole_app = rec.quit_whole_app || quit_whole_app;
                CloseHandshakeStep::AlreadyInProgress
            }
            CloseStage::Idle => {
                let handshake_id = HANDSHAKE_SEQ.fetch_add(1, Ordering::Relaxed);
                rec.stage = CloseStage::Precheck;
                rec.active_handshake_id = handshake_id;
                rec.quit_whole_app = quit_whole_app;
                CloseHandshakeStep::AskFrontendFlush(handshake_id)
            }
        }
    }

    /// Atomically transitions a timed-out or emit-failed `Precheck` into `NativeConfirm`.
    pub fn try_claim_native_confirm(&self, label: &str, handshake_id: u64) -> bool {
        let Ok(mut guard) = self.records.lock() else {
            return false;
        };
        let Some(rec) = guard.get_mut(label) else {
            return false;
        };
        if rec.stage == CloseStage::Precheck && rec.active_handshake_id == handshake_id {
            rec.stage = CloseStage::NativeConfirm;
            return true;
        }
        false
    }

    pub fn finish_native_cancel(&self, label: &str, handshake_id: u64) {
        if let Ok(mut guard) = self.records.lock() {
            if let Some(rec) = guard.get_mut(label) {
                if rec.stage == CloseStage::NativeConfirm && rec.active_handshake_id == handshake_id
                {
                    rec.stage = CloseStage::Idle;
                    rec.active_handshake_id = 0;
                    rec.quit_whole_app = false;
                }
            }
        }
    }

    /// Atomically consumes a pending close handshake receipt so late/duplicate receipts never spawn two dialogs.
    pub fn consume_close_precheck(
        &self,
        label: &str,
        handshake_id: u64,
        session_id: u64,
        revision: u64,
        _saved_revision: u64,
        is_dirty: bool,
        needs_confirm: bool,
    ) -> PrecheckOutcome {
        let Ok(mut guard) = self.records.lock() else {
            return PrecheckOutcome::Ignore;
        };
        let rec = guard.entry(label.to_string()).or_default();
        if rec.active_handshake_id != handshake_id {
            return PrecheckOutcome::Ignore;
        }
        let stale_vs_known = rec.session_id != session_id || revision < rec.current_revision;
        if !stale_vs_known {
            rec.session_id = session_id;
            rec.current_revision = revision;
            rec.is_dirty = is_dirty;
        }
        if rec.stage != CloseStage::Precheck {
            return PrecheckOutcome::Ignore;
        }
        let effective_needs_confirm = needs_confirm || (stale_vs_known && (is_dirty || rec.is_dirty));
        if !effective_needs_confirm {
            rec.stage = CloseStage::Approved;
            rec.active_handshake_id = 0;
            PrecheckOutcome::CloseClean
        } else {
            rec.stage = CloseStage::WebConfirm;
            PrecheckOutcome::ShowDirtyDialog
        }
    }

    pub fn clear_prompt(&self, label: &str) {
        if let Ok(mut guard) = self.records.lock() {
            if let Some(rec) = guard.get_mut(label) {
                if matches!(rec.stage, CloseStage::Precheck | CloseStage::WebConfirm) {
                    rec.stage = CloseStage::Idle;
                    rec.active_handshake_id = 0;
                    rec.quit_whole_app = false;
                }
            }
        }
    }

    pub fn approve_force_close(&self, label: &str, allow_from_native: bool) -> bool {
        if let Ok(mut guard) = self.records.lock() {
            let rec = guard.entry(label.to_string()).or_default();
            if rec.stage == CloseStage::NativeConfirm && !allow_from_native {
                return false;
            }
            rec.stage = CloseStage::Approved;
            rec.active_handshake_id = 0;
            return true;
        }
        false
    }

    pub fn is_quit_whole_app(&self, label: &str) -> bool {
        if let Ok(guard) = self.records.lock() {
            if let Some(rec) = guard.get(label) {
                return rec.quit_whole_app;
            }
        }
        false
    }

    pub fn revoke_force_close(&self, label: &str) {
        if let Ok(mut guard) = self.records.lock() {
            if let Some(rec) = guard.get_mut(label) {
                if rec.stage == CloseStage::Approved {
                    rec.stage = CloseStage::Idle;
                    rec.active_handshake_id = 0;
                    rec.quit_whole_app = false;
                }
            }
        }
    }
}

pub enum PrecheckOutcome {
    Ignore,
    CloseClean,
    ShowDirtyDialog,
}

fn trigger_native_timeout_confirm<R: Runtime>(
    app: AppHandle<R>,
    label: String,
    handshake_id: u64,
    lifecycle: WindowLifecycleRegistry,
) {
    if !lifecycle.try_claim_native_confirm(&label, handshake_id) {
        return;
    }
    let app_for_main = app.clone();
    let label_for_main = label.clone();
    let lifecycle_for_main = lifecycle.clone();
    let dispatch_res = app.run_on_main_thread(move || {
        let mut dialog = rfd::AsyncMessageDialog::new()
            .set_title("关闭 Typeveil")
            .set_description("编辑器响应超时，可能存在未保存的修改。是否放弃未保存更改并强制关闭？")
            .set_level(rfd::MessageLevel::Warning)
            .set_buttons(rfd::MessageButtons::OkCancelCustom(
                "强制关闭".to_string(),
                "取消".to_string(),
            ));
        if let Some(win) = app_for_main.get_webview_window(&label_for_main) {
            let _ = win.show();
            let _ = win.unminimize();
            let _ = win.set_focus();
            dialog = dialog.set_parent(&win);
        }
        let fut = dialog.show();
        tauri::async_runtime::spawn(async move {
            let result = fut.await;
            let force_confirmed = matches!(
                result,
                rfd::MessageDialogResult::Ok | rfd::MessageDialogResult::Yes
            ) || matches!(
                result,
                rfd::MessageDialogResult::Custom(ref text) if text == "强制关闭"
            );
            if force_confirmed {
                lifecycle_for_main.approve_force_close(&label_for_main, true);
                app_for_main.exit(0);
            } else {
                lifecycle_for_main.finish_native_cancel(&label_for_main, handshake_id);
            }
        });
    });
    if dispatch_res.is_err() {
        lifecycle.finish_native_cancel(&label, handshake_id);
    }
}

fn spawn_close_precheck_watchdog<R: Runtime>(
    app: AppHandle<R>,
    label: String,
    handshake_id: u64,
    lifecycle: WindowLifecycleRegistry,
) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(CLOSE_PRECHECK_TIMEOUT_MS));
        trigger_native_timeout_confirm(app, label, handshake_id, lifecycle);
    });
}

pub fn handle_close_request_step<R: Runtime>(
    app: &AppHandle<R>,
    win: &tauri::WebviewWindow<R>,
    lifecycle: &WindowLifecycleRegistry,
    quit_whole_app: bool,
) -> bool {
    let label = win.label().to_string();
    match lifecycle.begin_close_handshake(&label, quit_whole_app) {
        CloseHandshakeStep::AllowImmediate => true,
        CloseHandshakeStep::RefocusConfirmDialog(quit_flag) => {
            let _ = win.show();
            let _ = win.unminimize();
            let _ = win.set_focus();
            let _ = win.emit("app://show-close-confirm", quit_flag);
            false
        }
        CloseHandshakeStep::AlreadyInProgress => false,
        CloseHandshakeStep::AskFrontendFlush(handshake_id) => {
            let payload = CloseCheckEventPayload {
                handshake_id,
                quit_whole_app,
            };
            if win.emit("app://request-close-check", payload).is_err() {
                trigger_native_timeout_confirm(
                    app.clone(),
                    label,
                    handshake_id,
                    lifecycle.clone(),
                );
            } else {
                spawn_close_precheck_watchdog(
                    app.clone(),
                    label,
                    handshake_id,
                    lifecycle.clone(),
                );
            }
            false
        }
    }
}

pub fn is_allowed_main_navigation(url: &tauri::Url) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => {
            if url.host_str() == Some("tauri.localhost") {
                return true;
            }
            #[cfg(debug_assertions)]
            if matches!(url.host_str(), Some("127.0.0.1" | "localhost")) && url.port() == Some(5173)
            {
                return true;
            }
            false
        }
        _ => false,
    }
}

pub fn create_main_window<R: Runtime>(
    app: &AppHandle<R>,
    lifecycle: WindowLifecycleRegistry,
    dropped_allowlist: DroppedPathAllowlist,
) -> tauri::Result<()> {
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("Untitled — Typeveil")
        .inner_size(1240.0, 820.0)
        .min_inner_size(640.0, 440.0)
        .on_navigation(|url| is_allowed_main_navigation(url));

    #[cfg(target_os = "macos")]
    let builder = builder
        .decorations(true)
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true);

    #[cfg(not(target_os = "macos"))]
    let builder = builder.decorations(false).shadow(true);

    let window = builder.build()?;
    let win_clone = window.clone();
    let app_handle = app.clone();

    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            if !handle_close_request_step(&app_handle, &win_clone, &lifecycle, false) {
                api.prevent_close();
            }
        }
        WindowEvent::DragDrop(drop_ev) => match drop_ev {
            DragDropEvent::Enter { .. } => {
                let _ = win_clone.emit("app://drag-hover", true);
            }
            DragDropEvent::Leave => {
                let _ = win_clone.emit("app://drag-hover", false);
            }
            DragDropEvent::Drop { paths, .. } => {
                let _ = win_clone.emit("app://drag-hover", false);
                let payload =
                    dropped_allowlist.register_dropped_paths(win_clone.label(), paths);
                if !payload.folders.is_empty()
                    || !payload.documents.is_empty()
                    || !payload.images.is_empty()
                {
                    let _ = win_clone.emit("app://native-file-drop", payload);
                }
            }
            _ => {}
        },
        _ => {}
    });

    Ok(())
}

pub fn request_graceful_app_quit<R: Runtime>(app: &AppHandle<R>) {
    let Some(lifecycle) = app.try_state::<WindowLifecycleRegistry>() else {
        app.exit(0);
        return;
    };
    let Some(win) = app.get_webview_window("main") else {
        app.exit(0);
        return;
    };
    if handle_close_request_step(app, &win, &lifecycle, true) {
        app.exit(0);
    }
}

#[tauri::command]
pub fn sync_dirty_state(
    window: Window,
    session_id: u64,
    revision: u64,
    saved_revision: u64,
    is_dirty: bool,
    title: String,
    lifecycle: State<'_, WindowLifecycleRegistry>,
) {
    if let Some(true) =
        lifecycle.sync_revision(window.label(), session_id, revision, saved_revision, is_dirty, &title)
    {
        let _ = window.set_title(&title);
    }
}

pub fn reveal_main_window<R: Runtime>(win: &tauri::WebviewWindow<R>) {
    let _ = win.show();
    let _ = win.unminimize();
    let _ = win.set_focus();
}

fn complete_approved_close(
    app: &AppHandle,
    window: &Window,
    quit_whole_app: bool,
    lifecycle: &WindowLifecycleRegistry,
) {
    let should_quit = quit_whole_app || lifecycle.is_quit_whole_app(window.label());
    #[cfg(target_os = "macos")]
    if !should_quit {
        let _ = window.hide();
        lifecycle.revoke_force_close(window.label());
        return;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (window, lifecycle, should_quit);
    app.exit(0);
}

#[tauri::command]
pub fn finish_close_precheck(
    app: AppHandle,
    window: Window,
    handshake_id: u64,
    session_id: u64,
    revision: u64,
    saved_revision: u64,
    is_dirty: bool,
    needs_confirm: bool,
    quit_whole_app: bool,
    lifecycle: State<'_, WindowLifecycleRegistry>,
) {
    let label = window.label();
    match lifecycle.consume_close_precheck(
        label,
        handshake_id,
        session_id,
        revision,
        saved_revision,
        is_dirty,
        needs_confirm,
    ) {
        PrecheckOutcome::Ignore => {}
        PrecheckOutcome::CloseClean => {
            complete_approved_close(&app, &window, quit_whole_app, &lifecycle);
        }
        PrecheckOutcome::ShowDirtyDialog => {
            let eff_quit = quit_whole_app || lifecycle.is_quit_whole_app(label);
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
            if window.emit("app://show-close-confirm", eff_quit).is_err() {
                lifecycle.clear_prompt(label);
            }
        }
    }
}

#[tauri::command]
pub fn cancel_close_prompt(window: Window, lifecycle: State<'_, WindowLifecycleRegistry>) {
    lifecycle.clear_prompt(window.label());
}

#[tauri::command]
pub fn confirm_force_close(
    app: AppHandle,
    window: Window,
    quit_whole_app: bool,
    lifecycle: State<'_, WindowLifecycleRegistry>,
) {
    if lifecycle.approve_force_close(window.label(), false) {
        complete_approved_close(&app, &window, quit_whole_app, &lifecycle);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_handshake_claims_native_confirm_ignores_late_precheck_and_resets_on_cancel() {
        let lc = WindowLifecycleRegistry::default();
        let hid = match lc.begin_close_handshake("main", false) {
            CloseHandshakeStep::AskFrontendFlush(id) => id,
            _ => panic!("expected AskFrontendFlush"),
        };

        // Re-entrant close while Precheck is in flight does not start a second handshake.
        assert!(matches!(
            lc.begin_close_handshake("main", false),
            CloseHandshakeStep::AlreadyInProgress
        ));

        // Watchdog claims NativeConfirm exclusively once.
        assert!(lc.try_claim_native_confirm("main", hid));
        assert!(!lc.try_claim_native_confirm("main", hid));

        // Late frontend precheck and frontend cancel cannot override active NativeConfirm.
        assert!(matches!(
            lc.consume_close_precheck("main", hid, 1, 2, 0, true, true),
            PrecheckOutcome::Ignore
        ));
        lc.clear_prompt("main");
        assert!(!lc.approve_force_close("main", false));

        // User clicking Cancel in native dialog resets to Idle so subsequent closes run fresh precheck.
        lc.finish_native_cancel("main", hid);

        // Fallback confirm dialog when dirty draft exceeded quota (`needs_confirm = true`).
        let hid_fallback = match lc.begin_close_handshake("main", true) {
            CloseHandshakeStep::AskFrontendFlush(id) => id,
            _ => panic!("expected AskFrontendFlush"),
        };
        assert!(matches!(
            lc.consume_close_precheck("main", hid_fallback, 1, 3, 0, true, true),
            PrecheckOutcome::ShowDirtyDialog
        ));
        lc.clear_prompt("main");

        // Hot Exit: dirty buffer whose draft persisted cleanly (`is_dirty = true, needs_confirm = false`) closes cleanly.
        let hid2 = match lc.begin_close_handshake("main", true) {
            CloseHandshakeStep::AskFrontendFlush(id) => id,
            _ => panic!("expected fresh AskFrontendFlush after cancel"),
        };
        assert_ne!(hid, hid2);
        assert!(matches!(
            lc.consume_close_precheck("main", hid2, 1, 3, 0, true, false),
            PrecheckOutcome::CloseClean
        ));
        // Stale precheck lagging behind a newer known dirty revision must never approve clean close.
        lc.revoke_force_close("main");
        lc.sync_revision("main", 1, 5, 0, true, "● Doc — Typeveil");
        let hid_stale = match lc.begin_close_handshake("main", true) {
            CloseHandshakeStep::AskFrontendFlush(id) => id,
            _ => panic!("expected AskFrontendFlush"),
        };
        assert!(matches!(
            lc.consume_close_precheck("main", hid_stale, 1, 4, 0, true, false),
            PrecheckOutcome::ShowDirtyDialog
        ));
    }

    #[test]
    fn approve_and_revoke_force_close_restores_idle_guard() {
        let lc = WindowLifecycleRegistry::default();
        assert!(lc.approve_force_close("main", false));
        assert!(matches!(
            lc.begin_close_handshake("main", true),
            CloseHandshakeStep::AllowImmediate
        ));

        lc.revoke_force_close("main");
        assert!(!lc.is_quit_whole_app("main"));
        assert!(matches!(
            lc.begin_close_handshake("main", false),
            CloseHandshakeStep::AskFrontendFlush(_)
        ));
    }

    #[test]
    fn window_close_upgrades_to_quit_whole_app_and_resets_after_macos_hide() {
        let lc = WindowLifecycleRegistry::default();
        let hid = match lc.begin_close_handshake("main", false) {
            CloseHandshakeStep::AskFrontendFlush(id) => id,
            _ => panic!("expected AskFrontendFlush"),
        };
        assert!(!lc.is_quit_whole_app("main"));
        assert!(matches!(
            lc.consume_close_precheck("main", hid, 1, 0, 0, false, false),
            PrecheckOutcome::CloseClean
        ));
        assert!(!lc.is_quit_whole_app("main"));
        // After macOS hides the window without exiting, revoking restores Idle for subsequent Cmd+Q.
        lc.revoke_force_close("main");

        let hid_close = match lc.begin_close_handshake("main", false) {
            CloseHandshakeStep::AskFrontendFlush(id) => id,
            _ => panic!("expected AskFrontendFlush"),
        };
        // Re-entrant Cmd+Q while window-close precheck is in flight upgrades quit_whole_app to true.
        assert!(matches!(
            lc.begin_close_handshake("main", true),
            CloseHandshakeStep::AlreadyInProgress
        ));
        assert!(lc.is_quit_whole_app("main"));
        assert!(matches!(
            lc.consume_close_precheck("main", hid_close, 1, 0, 0, false, false),
            PrecheckOutcome::CloseClean
        ));
        assert!(lc.is_quit_whole_app("main"));
    }

    #[test]
    fn main_navigation_policy_allows_app_origins_and_blocks_external_urls() {
        assert!(is_allowed_main_navigation(
            &tauri::Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(is_allowed_main_navigation(
            &tauri::Url::parse("http://tauri.localhost/").unwrap()
        ));
        assert!(is_allowed_main_navigation(
            &tauri::Url::parse("https://tauri.localhost/").unwrap()
        ));
        assert!(is_allowed_main_navigation(
            &tauri::Url::parse("about:blank").unwrap()
        ));
        assert!(!is_allowed_main_navigation(
            &tauri::Url::parse("https://evil.example/phish").unwrap()
        ));
        assert!(!is_allowed_main_navigation(
            &tauri::Url::parse("file:///etc/passwd").unwrap()
        ));
    }
}
