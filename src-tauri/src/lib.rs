pub mod commands {
    pub mod fs_atomic;
    pub mod prefs;
    pub mod search;
    pub mod session;
}
pub mod license;
pub mod menu;
pub mod protocol {
    pub mod mdasset;
}
pub mod updater;
pub mod window_setup;

use commands::fs_atomic::{
    activate_open_tab, check_external_change, copy_dropped_image, create_document_in_workspace,
    create_folder_in_workspace, delete_workspace_entry, export_standalone_html, list_workspace_dir,
    open_dropped_document, open_dropped_folder, open_external_url, peek_current_document,
    pick_and_copy_local_image, pick_and_open_folder, pick_and_read_document, read_document_by_path,
    release_closed_tab, release_dropped_batch, rename_workspace_entry,
    resolve_export_images_base64, restore_last_workspace_folder, reveal_in_file_manager,
    save_document_atomic, save_pasted_image, take_pending_opened_document, DroppedPathAllowlist,
    PendingOpenedFiles, SingleWindowSaveLock,
};
use commands::prefs::{
    clear_recent_files, get_themes_folder_path, list_custom_themes, load_user_preferences,
    open_recent_document, persist_theme_preference, persist_ui_preferences, read_custom_theme_css,
    PrefsManager,
};
use commands::search::{
    cancel_global_search, clear_search_folder, pick_search_folder, search_in_folder,
    GlobalSearchState,
};
use commands::session::{mark_session_clean_boot, persist_session, restore_session, SessionManager};
use license::{activate_license, get_license_status, LicenseManager};
#[cfg(target_os = "macos")]
use menu::{bind_menu_events, build_macos_menu, MacRecentMenuState};
use protocol::mdasset::{handle_mdasset_request, MdAssetRegistry};
#[cfg(any(target_os = "macos", target_os = "ios"))]
use tauri::Emitter;
use tauri::{Manager, RunEvent};
use updater::{check_app_update, install_app_update, AppUpdaterState};
#[cfg(any(target_os = "macos", target_os = "ios"))]
use window_setup::reveal_main_window;
use window_setup::{
    cancel_close_prompt, confirm_force_close, create_main_window, finish_close_precheck,
    handle_close_request_step, sync_dirty_state, WindowLifecycleRegistry,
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
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(asset_registry)
        .manage(SingleWindowSaveLock::default())
        .manage(PrefsManager::default())
        .manage(SessionManager::default())
        .manage(LicenseManager::default())
        .manage(AppUpdaterState::default())
        .manage(lifecycle)
        .manage(dropped_allowlist)
        .manage(PendingOpenedFiles::default())
        .manage(GlobalSearchState::default())
        .register_asynchronous_uri_scheme_protocol("mdasset", move |ctx, request, responder| {
            let registry = asset_for_scheme.clone();
            let label = ctx.webview_label().to_string();
            tauri::async_runtime::spawn_blocking(move || {
                let response = handle_mdasset_request(&registry, &label, request);
                responder.respond(response);
            });
        })
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            {
                let initial_recent = app.state::<PrefsManager>().load(app.handle()).recent_files;
                let menu = build_macos_menu(app.handle(), &initial_recent)?;
                app.manage(MacRecentMenuState::new(initial_recent));
                app.set_menu(menu)?;
                bind_menu_events(app.handle());
            }
            let app_for_prewarm = app.handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                app_for_prewarm
                    .state::<LicenseManager>()
                    .prewarm(&app_for_prewarm);
            });
            create_main_window(app.handle(), lifecycle_for_setup, dropped_for_setup)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            activate_open_tab,
            release_closed_tab,
            take_pending_opened_document,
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
            restore_last_workspace_folder,
            persist_session,
            restore_session,
            mark_session_clean_boot,
            pick_and_read_document,
            read_document_by_path,
            open_recent_document,
            peek_current_document,
            check_external_change,
            save_document_atomic,
            save_pasted_image,
            list_workspace_dir,
            pick_search_folder,
            clear_search_folder,
            search_in_folder,
            cancel_global_search,
            resolve_export_images_base64,
            export_standalone_html,
            load_user_preferences,
            persist_theme_preference,
            persist_ui_preferences,
            clear_recent_files,
            list_custom_themes,
            read_custom_theme_css,
            get_themes_folder_path,
            sync_dirty_state,
            finish_close_precheck,
            cancel_close_prompt,
            confirm_force_close,
            get_license_status,
            activate_license,
            check_app_update,
            install_app_update,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Typeveil");

    app.run(|app_handle, event| {
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = event {
            if let Some(win) = app_handle.get_webview_window("main") {
                reveal_main_window(&win);
            }
            return;
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        if let RunEvent::Opened { urls } = event {
            let file_paths: Vec<std::path::PathBuf> = urls
                .into_iter()
                .filter_map(|url| url.to_file_path().ok())
                .collect();
            if !file_paths.is_empty() {
                if let Some(pending) = app_handle.try_state::<PendingOpenedFiles>() {
                    if pending.enqueue_external_paths(&file_paths) > 0 {
                        if let Some(win) = app_handle.get_webview_window("main") {
                            reveal_main_window(&win);
                            let _ = win.emit("app://open-external-files", true);
                        }
                    }
                }
            }
            return;
        }
        if let RunEvent::ExitRequested { api, code, .. } = event {
            if code.is_none() {
                if let (Some(lc), Some(win)) = (
                    app_handle.try_state::<WindowLifecycleRegistry>(),
                    app_handle.get_webview_window("main"),
                ) {
                    if !handle_close_request_step(app_handle, &win, &lc, true) {
                        api.prevent_exit();
                    }
                }
            }
        }
    });
}
