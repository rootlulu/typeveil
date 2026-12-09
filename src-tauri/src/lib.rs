pub mod commands {
    pub mod fs_atomic;
    pub mod prefs;
}
pub mod license;
pub mod menu;
pub mod protocol {
    pub mod mdasset;
}
pub mod window_setup;

use commands::fs_atomic::{
    activate_open_tab, check_external_change, copy_dropped_image, create_document_in_workspace,
    create_folder_in_workspace, delete_workspace_entry, export_standalone_html, list_workspace_dir,
    open_dropped_document, open_dropped_folder, open_launch_arg_document, peek_current_document,
    pick_and_copy_local_image, pick_and_open_folder, pick_and_read_document, read_document_by_path,
    release_closed_tab, release_dropped_batch, rename_workspace_entry, reset_document_scope,
    resolve_export_images_base64, reveal_in_file_manager, open_external_url, save_document_atomic,
    save_pasted_image, DroppedPathAllowlist, SingleWindowSaveLock,
};
use commands::prefs::{
    clear_recent_files, get_themes_folder_path, list_custom_themes, load_user_preferences,
    open_recent_document, persist_theme_preference, persist_ui_preferences, read_custom_theme_css,
    PrefsManager,
};
use license::{activate_license, get_license_status, LicenseManager};
use menu::{bind_menu_events, build_unified_menu, popup_app_menu, AppMenuState};
use protocol::mdasset::{handle_mdasset_request, MdAssetRegistry};
use tauri::{Emitter, Manager, RunEvent};
use window_setup::{
    cancel_close_prompt, confirm_force_close, create_main_window, finish_close_precheck,
    sync_dirty_state, CloseCheckEventPayload, CloseHandshakeStep, WindowLifecycleRegistry,
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let asset_registry = MdAssetRegistry::default();
    let asset_for_scheme = asset_registry.clone();
    let lifecycle = WindowLifecycleRegistry::default();
    let lifecycle_for_setup = lifecycle.clone();
    let dropped_allowlist = DroppedPathAllowlist::default();
    let dropped_for_setup = dropped_allowlist.clone();

    let app = tauri::Builder::default()
        .manage(asset_registry)
        .manage(SingleWindowSaveLock::default())
        .manage(PrefsManager::default())
        .manage(LicenseManager::default())
        .manage(lifecycle)
        .manage(dropped_allowlist)
        .register_uri_scheme_protocol("mdasset", move |ctx, request| {
            handle_mdasset_request(&asset_for_scheme, ctx.webview_label(), request)
        })
        .setup(move |app| {
            let menu = build_unified_menu(app.handle())?;
            #[cfg(target_os = "macos")]
            {
                app.set_menu(menu.clone())?;
            }
            app.manage(AppMenuState(menu));
            bind_menu_events(app.handle());
            create_main_window(app.handle(), lifecycle_for_setup, dropped_for_setup)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            reset_document_scope,
            activate_open_tab,
            release_closed_tab,
            open_launch_arg_document,
            open_dropped_document,
            open_dropped_folder,
            copy_dropped_image,
            release_dropped_batch,
            reveal_in_file_manager,
            open_external_url,
            create_document_in_workspace,
            create_folder_in_workspace,
            rename_workspace_entry,
            delete_workspace_entry,
            pick_and_copy_local_image,
            pick_and_open_folder,
            pick_and_read_document,
            read_document_by_path,
            open_recent_document,
            peek_current_document,
            check_external_change,
            save_document_atomic,
            save_pasted_image,
            list_workspace_dir,
            resolve_export_images_base64,
            export_standalone_html,
            load_user_preferences,
            persist_theme_preference,
            persist_ui_preferences,
            clear_recent_files,
            list_custom_themes,
            read_custom_theme_css,
            get_themes_folder_path,
            popup_app_menu,
            sync_dirty_state,
            finish_close_precheck,
            cancel_close_prompt,
            confirm_force_close,
            get_license_status,
            activate_license,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Typora Lite");

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { api, code, .. } = event {
            if code.is_none() {
                if let (Some(lc), Some(win)) = (
                    app_handle.try_state::<WindowLifecycleRegistry>(),
                    app_handle.get_webview_window("main"),
                ) {
                    match lc.begin_close_handshake(win.label()) {
                        CloseHandshakeStep::AllowImmediate => {}
                        CloseHandshakeStep::RefocusConfirmDialog => {
                            api.prevent_exit();
                            let _ = win.unminimize();
                            let _ = win.set_focus();
                            let _ = win.emit("app://show-close-confirm", true);
                        }
                        CloseHandshakeStep::AlreadyInProgress => {
                            api.prevent_exit();
                        }
                        CloseHandshakeStep::AskFrontendFlush(handshake_id) => {
                            api.prevent_exit();
                            let payload = CloseCheckEventPayload {
                                handshake_id,
                                quit_whole_app: true,
                            };
                            if win.emit("app://request-close-check", payload).is_err() {
                                lc.approve_force_close(win.label());
                                app_handle.exit(0);
                            }
                        }
                    }
                }
            }
        }
    });
}
