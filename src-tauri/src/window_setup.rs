use crate::commands::fs_atomic::DroppedPathAllowlist;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, DragDropEvent, Emitter, Manager, Runtime, State, WebviewUrl, WebviewWindowBuilder,
    Window, WindowEvent,
};

static HANDSHAKE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Serialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct CloseCheckEventPayload {
    pub handshake_id: u64,
    pub quit_whole_app: bool,
}

#[derive(Clone)]
struct WindowDirtyRecord {
    session_id: u64,
    current_revision: u64,
    saved_revision: u64,
    is_dirty: bool,
    prompt_open: bool,
    dialog_open: bool,
    active_handshake_id: u64,
    handshake_started_at: Option<Instant>,
    force_close_approved: bool,
}

impl Default for WindowDirtyRecord {
    fn default() -> Self {
        Self {
            session_id: 1,
            current_revision: 0,
            saved_revision: 0,
            is_dirty: false,
            prompt_open: false,
            dialog_open: false,
            active_handshake_id: 0,
            handshake_started_at: None,
            force_close_approved: false,
        }
    }
}

#[derive(Default, Clone)]
pub struct WindowLifecycleRegistry {
    records: Arc<Mutex<HashMap<String, WindowDirtyRecord>>>,
}

pub enum CloseHandshakeStep {
    AllowImmediate,
    RefocusConfirmDialog,
    AlreadyInProgress,
    AskFrontendFlush(u64),
}

impl WindowLifecycleRegistry {
    pub fn sync_revision(
        &self,
        label: &str,
        session_id: u64,
        revision: u64,
        saved_revision: u64,
        is_dirty: bool,
    ) -> bool {
        if let Ok(mut guard) = self.records.lock() {
            let rec = guard.entry(label.to_string()).or_default();
            if rec.session_id != session_id {
                return false;
            }
            rec.current_revision = revision;
            rec.saved_revision = saved_revision;
            rec.is_dirty = is_dirty;
            return true;
        }
        false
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
            rec.saved_revision = 0;
            rec.is_dirty = false;
        }
    }

    pub fn record_saved_revision(&self, label: &str, session_id: u64, saved_rev: u64) -> bool {
        if let Ok(mut guard) = self.records.lock() {
            let rec = guard.entry(label.to_string()).or_default();
            if rec.session_id != session_id {
                return false;
            }
            rec.saved_revision = saved_rev;
            rec.is_dirty = rec.current_revision != saved_rev;
            return true;
        }
        false
    }

    pub fn begin_close_handshake(&self, label: &str) -> CloseHandshakeStep {
        let mut guard = match self.records.lock() {
            Ok(g) => g,
            Err(_) => return CloseHandshakeStep::AlreadyInProgress,
        };
        let rec = guard.entry(label.to_string()).or_default();
        if rec.force_close_approved {
            return CloseHandshakeStep::AllowImmediate;
        }
        if rec.dialog_open {
            // In-app confirm modal is already visible; refocus the window and re-emit instead of deadlocking silently.
            return CloseHandshakeStep::RefocusConfirmDialog;
        }
        if rec.prompt_open {
            // If frontend never answered the close precheck within 1.5s (e.g. crashed/frozen WebView), allow closing instead of trapping the user!
            let timed_out = rec
                .handshake_started_at
                .map(|t| t.elapsed() > Duration::from_millis(1500))
                .unwrap_or(true);
            if timed_out {
                rec.prompt_open = false;
                rec.dialog_open = false;
                rec.force_close_approved = true;
                return CloseHandshakeStep::AllowImmediate;
            }
            return CloseHandshakeStep::AlreadyInProgress;
        }
        let handshake_id = HANDSHAKE_SEQ.fetch_add(1, Ordering::Relaxed);
        rec.prompt_open = true;
        rec.dialog_open = false;
        rec.active_handshake_id = handshake_id;
        rec.handshake_started_at = Some(Instant::now());
        CloseHandshakeStep::AskFrontendFlush(handshake_id)
    }

    /// Atomically consumes a pending close handshake receipt so late/duplicate receipts never spawn two dialogs.
    pub fn consume_close_precheck(
        &self,
        label: &str,
        handshake_id: u64,
        session_id: u64,
        revision: u64,
        saved_revision: u64,
        is_dirty: bool,
    ) -> PrecheckOutcome {
        let Ok(mut guard) = self.records.lock() else {
            return PrecheckOutcome::Ignore;
        };
        let rec = guard.entry(label.to_string()).or_default();
        if !rec.prompt_open || rec.dialog_open || rec.active_handshake_id != handshake_id {
            return PrecheckOutcome::Ignore;
        }
        rec.session_id = session_id;
        rec.current_revision = revision;
        rec.saved_revision = saved_revision;
        rec.is_dirty = is_dirty;
        if !is_dirty {
            rec.prompt_open = false;
            rec.dialog_open = false;
            rec.active_handshake_id = 0;
            rec.handshake_started_at = None;
            rec.force_close_approved = true;
            PrecheckOutcome::CloseClean
        } else {
            rec.dialog_open = true;
            PrecheckOutcome::ShowDirtyDialog
        }
    }

    pub fn clear_prompt(&self, label: &str) {
        if let Ok(mut guard) = self.records.lock() {
            if let Some(rec) = guard.get_mut(label) {
                rec.prompt_open = false;
                rec.dialog_open = false;
                rec.active_handshake_id = 0;
                rec.handshake_started_at = None;
            }
        }
    }

    pub fn approve_force_close(&self, label: &str) {
        if let Ok(mut guard) = self.records.lock() {
            let rec = guard.entry(label.to_string()).or_default();
            rec.prompt_open = false;
            rec.dialog_open = false;
            rec.active_handshake_id = 0;
            rec.handshake_started_at = None;
            rec.force_close_approved = true;
        }
    }
}

pub enum PrecheckOutcome {
    Ignore,
    CloseClean,
    ShowDirtyDialog,
}

pub fn create_main_window<R: Runtime>(
    app: &AppHandle<R>,
    lifecycle: WindowLifecycleRegistry,
    dropped_allowlist: DroppedPathAllowlist,
) -> tauri::Result<()> {
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title("Untitled — Typora Lite")
        .inner_size(1240.0, 820.0)
        .min_inner_size(640.0, 440.0);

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
            match lifecycle.begin_close_handshake(win_clone.label()) {
                CloseHandshakeStep::AllowImmediate => {}
                CloseHandshakeStep::RefocusConfirmDialog => {
                    api.prevent_close();
                    let _ = win_clone.unminimize();
                    let _ = win_clone.set_focus();
                    let _ = win_clone.emit("app://show-close-confirm", false);
                }
                CloseHandshakeStep::AlreadyInProgress => {
                    api.prevent_close();
                }
                CloseHandshakeStep::AskFrontendFlush(handshake_id) => {
                    api.prevent_close();
                    let payload = CloseCheckEventPayload {
                        handshake_id,
                        quit_whole_app: false,
                    };
                    if win_clone.emit("app://request-close-check", payload).is_err() {
                        lifecycle.approve_force_close(win_clone.label());
                        app_handle.exit(0);
                    }
                }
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
    match lifecycle.begin_close_handshake(win.label()) {
        CloseHandshakeStep::AllowImmediate => {
            app.exit(0);
        }
        CloseHandshakeStep::RefocusConfirmDialog => {
            let _ = win.unminimize();
            let _ = win.set_focus();
            let _ = win.emit("app://show-close-confirm", true);
        }
        CloseHandshakeStep::AlreadyInProgress => {}
        CloseHandshakeStep::AskFrontendFlush(handshake_id) => {
            let payload = CloseCheckEventPayload {
                handshake_id,
                quit_whole_app: true,
            };
            if win.emit("app://request-close-check", payload).is_err() {
                lifecycle.approve_force_close(win.label());
                app.exit(0);
            }
        }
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
    if lifecycle.sync_revision(window.label(), session_id, revision, saved_revision, is_dirty) {
        let _ = window.set_title(&title);
    }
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
    ) {
        PrecheckOutcome::Ignore => {}
        PrecheckOutcome::CloseClean => {
            app.exit(0);
        }
        PrecheckOutcome::ShowDirtyDialog => {
            let _ = window.unminimize();
            let _ = window.set_focus();
            if window.emit("app://show-close-confirm", quit_whole_app).is_err() {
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
    _quit_whole_app: bool,
    lifecycle: State<'_, WindowLifecycleRegistry>,
) {
    lifecycle.approve_force_close(window.label());
    app.exit(0);
}
