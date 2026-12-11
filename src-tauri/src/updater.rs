use crate::window_setup::WindowLifecycleRegistry;
use serde::Serialize;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::utils::config::BundleType;
use tauri::utils::platform::{bundle_type, current_exe};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_updater::{Update, UpdaterExt};

const GITHUB_RELEASES_BASE: &str = "https://github.com/rootlulu/typeveil/releases";
const CHECK_TIMEOUT: Duration = Duration::from_secs(15);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(80);

#[derive(Default)]
pub struct AppUpdaterState {
    cached_update: Mutex<Option<Update>>,
    installing: AtomicBool,
}

struct InstallGuard<'a>(&'a AtomicBool);

impl Drop for InstallGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub available: bool,
    pub current_version: String,
    pub version: Option<String>,
    pub pub_date: Option<String>,
    pub notes: Option<String>,
    pub release_url: String,
    pub can_in_place_update: bool,
    pub unsupported_reason: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressPayload {
    pub phase: &'static str,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlatformOs {
    MacOs,
    Windows,
    Linux,
    Other,
}

impl PlatformOs {
    fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::MacOs
        } else if cfg!(target_os = "windows") {
            Self::Windows
        } else if cfg!(target_os = "linux") {
            Self::Linux
        } else {
            Self::Other
        }
    }
}

pub fn is_safe_semver_tag(version: &str) -> bool {
    let bytes = version.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 64
        && bytes[0].is_ascii_digit()
        && bytes
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'+'))
}

pub fn build_release_url(version: &str) -> String {
    let clean = version.trim().trim_start_matches('v');
    if is_safe_semver_tag(clean) {
        format!("{GITHUB_RELEASES_BASE}/tag/v{clean}")
    } else {
        format!("{GITHUB_RELEASES_BASE}/latest")
    }
}

fn has_macos_app_ancestor(exe_path: &Path) -> bool {
    exe_path.ancestors().any(|ancestor| {
        ancestor
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
    })
}

pub fn evaluate_in_place_support(
    os: PlatformOs,
    bundle: Option<BundleType>,
    exe_path: Option<&Path>,
    has_nsis_uninstaller: bool,
    has_appimage_env: bool,
) -> (bool, Option<String>) {
    match os {
        PlatformOs::MacOs => {
            let Some(path) = exe_path else {
                return (
                    false,
                    Some("未能定位当前应用路径，请前往发布页手动下载新版".to_string()),
                );
            };
            let path_str = path.to_string_lossy();
            if path_str.starts_with("/Volumes/") {
                return (
                    false,
                    Some("当前直接从挂载镜像运行，请先将 Typeveil 拖入“应用程序”目录后再更新".to_string()),
                );
            }
            if path_str.contains("/AppTranslocation/") {
                return (
                    false,
                    Some("当前处于系统只读隔离区，请将 Typeveil 移至“应用程序”目录重启后再更新".to_string()),
                );
            }
            if bundle != Some(BundleType::App) || !has_macos_app_ancestor(path) {
                return (
                    false,
                    Some("当前非标准 .app 应用包运行态，请前往发布页下载新版安装包".to_string()),
                );
            }
            (true, None)
        }
        PlatformOs::Windows => {
            if has_nsis_uninstaller || bundle == Some(BundleType::Msi) {
                (true, None)
            } else {
                (
                    false,
                    Some("当前为便携单文件版运行态，请前往发布页下载新版安装包覆盖升级".to_string()),
                )
            }
        }
        PlatformOs::Linux => {
            if bundle == Some(BundleType::AppImage) && has_appimage_env {
                (true, None)
            } else if bundle == Some(BundleType::Deb) {
                (
                    false,
                    Some("当前通过系统包（.deb）安装，请前往发布页下载新版 .deb 安装包升级".to_string()),
                )
            } else {
                (
                    false,
                    Some("当前 Linux 安装形态不支持原地替换，请前往发布页手动下载新版".to_string()),
                )
            }
        }
        PlatformOs::Other => (
            false,
            Some("当前系统平台暂不支持自动原地更新，请前往发布页手动下载".to_string()),
        ),
    }
}

fn detect_current_in_place_support(app: &AppHandle) -> (bool, Option<String>) {
    let exe = current_exe().ok();
    let has_nsis_uninstaller = exe
        .as_deref()
        .and_then(|p| p.parent())
        .is_some_and(|dir| dir.join("uninstall.exe").is_file());

    #[cfg(target_os = "linux")]
    let has_appimage_env = app.env().appimage.is_some();
    #[cfg(not(target_os = "linux"))]
    let has_appimage_env = {
        let _ = app;
        false
    };

    evaluate_in_place_support(
        PlatformOs::current(),
        bundle_type(),
        exe.as_deref(),
        has_nsis_uninstaller,
        has_appimage_env,
    )
}

fn emit_progress(app: &AppHandle, payload: UpdateProgressPayload) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.emit("app://update-progress", payload);
    }
}

#[tauri::command]
pub async fn check_app_update(
    app: AppHandle,
    state: State<'_, AppUpdaterState>,
) -> Result<UpdateCheckResult, String> {
    let current_version = app.package_info().version.to_string();
    let (can_in_place_update, unsupported_reason) = detect_current_in_place_support(&app);

    let updater = app
        .updater_builder()
        .timeout(CHECK_TIMEOUT)
        .build()
        .map_err(|e| format!("初始化更新检查器失败：{e}"))?;

    let found = updater
        .check()
        .await
        .map_err(|e| format!("检查更新失败：{e}"))?;

    let Some(update) = found else {
        if let Ok(mut guard) = state.cached_update.lock() {
            *guard = None;
        }
        return Ok(UpdateCheckResult {
            available: false,
            current_version,
            version: None,
            pub_date: None,
            notes: None,
            release_url: format!("{GITHUB_RELEASES_BASE}/latest"),
            can_in_place_update,
            unsupported_reason,
        });
    };

    let version = update.version.clone();
    let pub_date = update.date.map(|d| {
        let month: u8 = d.month().into();
        format!("{:04}-{:02}-{:02}", d.year(), month, d.day())
    });
    let notes = update.body.clone();
    let release_url = build_release_url(&version);

    if let Ok(mut guard) = state.cached_update.lock() {
        *guard = Some(update);
    }

    Ok(UpdateCheckResult {
        available: true,
        current_version,
        version: Some(version),
        pub_date,
        notes,
        release_url,
        can_in_place_update,
        unsupported_reason,
    })
}

#[tauri::command]
pub async fn install_app_update(
    app: AppHandle,
    expected_version: String,
    state: State<'_, AppUpdaterState>,
    lifecycle: State<'_, WindowLifecycleRegistry>,
) -> Result<(), String> {
    let (can_in_place, unsupported_reason) = detect_current_in_place_support(&app);
    if !can_in_place {
        return Err(unsupported_reason
            .unwrap_or_else(|| "当前安装形态不支持原地自动更新，请前往发布页下载".to_string()));
    }

    if state
        .installing
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("正在执行更新下载或安装，请勿重复操作".to_string());
    }
    let _install_guard = InstallGuard(&state.installing);

    let cached = state
        .cached_update
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .filter(|u| u.version == expected_version);

    let update = match cached {
        Some(u) => u,
        None => {
            let updater = app
                .updater_builder()
                .timeout(CHECK_TIMEOUT)
                .build()
                .map_err(|e| format!("初始化更新器失败：{e}"))?;
            let fresh = updater
                .check()
                .await
                .map_err(|e| format!("重新核对更新信息失败：{e}"))?
                .ok_or_else(|| "当前未检测到可用更新".to_string())?;
            if fresh.version != expected_version {
                return Err(format!(
                    "远端最新版本已变更为 v{}，请重新查看更新日志后再确认升级",
                    fresh.version
                ));
            }
            fresh
        }
    };

    emit_progress(
        &app,
        UpdateProgressPayload {
            phase: "downloading",
            downloaded_bytes: 0,
            total_bytes: None,
        },
    );

    let mut downloaded_bytes: u64 = 0;
    let mut last_emit = Instant::now();
    let app_for_chunk = app.clone();
    let app_for_finish = app.clone();

    let bytes = update
        .download(
            move |chunk_len, content_len| {
                downloaded_bytes = downloaded_bytes.saturating_add(chunk_len as u64);
                let finished_total = content_len.is_some_and(|total| downloaded_bytes >= total);
                if finished_total || last_emit.elapsed() >= PROGRESS_EMIT_INTERVAL {
                    last_emit = Instant::now();
                    emit_progress(
                        &app_for_chunk,
                        UpdateProgressPayload {
                            phase: "downloading",
                            downloaded_bytes,
                            total_bytes: content_len,
                        },
                    );
                }
            },
            move || {
                emit_progress(
                    &app_for_finish,
                    UpdateProgressPayload {
                        phase: "verifying",
                        downloaded_bytes: 0,
                        total_bytes: None,
                    },
                );
            },
        )
        .await
        .map_err(|e| {
            if let Ok(mut guard) = state.cached_update.lock() {
                *guard = None;
            }
            format!("下载或签名校验失败：{e}")
        })?;

    emit_progress(
        &app,
        UpdateProgressPayload {
            phase: "installing",
            downloaded_bytes: bytes.len() as u64,
            total_bytes: Some(bytes.len() as u64),
        },
    );

    if !lifecycle.approve_force_close("main", false) {
        return Err("当前有未完成的关闭确认弹窗，请先处理后再安装更新".to_string());
    }

    if let Err(err) = update.install(bytes) {
        lifecycle.revoke_force_close("main");
        return Err(format!("安装更新包失败：{err}"));
    }

    #[cfg(not(windows))]
    app.restart();

    #[cfg(windows)]
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn build_release_url_accepts_valid_semver_and_rejects_unsafe_input() {
        assert_eq!(
            build_release_url("0.3.0"),
            "https://github.com/rootlulu/typeveil/releases/tag/v0.3.0"
        );
        assert_eq!(
            build_release_url("v1.2.0-rc.1+build.4"),
            "https://github.com/rootlulu/typeveil/releases/tag/v1.2.0-rc.1+build.4"
        );
        assert_eq!(
            build_release_url("../../evil"),
            "https://github.com/rootlulu/typeveil/releases/latest"
        );
        assert_eq!(
            build_release_url("0.3.0?foo=1"),
            "https://github.com/rootlulu/typeveil/releases/latest"
        );
        assert_eq!(
            build_release_url(""),
            "https://github.com/rootlulu/typeveil/releases/latest"
        );
    }

    #[test]
    fn evaluate_in_place_support_covers_macos_windows_and_linux_variants() {
        // macOS normal /Applications bundle -> allowed
        let mac_app = PathBuf::from("/Applications/Typeveil.app/Contents/MacOS/typeveil");
        let (ok, reason) =
            evaluate_in_place_support(PlatformOs::MacOs, Some(BundleType::App), Some(&mac_app), false, false);
        assert!(ok);
        assert!(reason.is_none());

        // macOS mounted DMG /Volumes -> degraded
        let mac_dmg = PathBuf::from("/Volumes/Typeveil/Typeveil.app/Contents/MacOS/typeveil");
        let (ok, reason) =
            evaluate_in_place_support(PlatformOs::MacOs, Some(BundleType::App), Some(&mac_dmg), false, false);
        assert!(!ok);
        assert!(reason.is_some());

        // macOS Gatekeeper AppTranslocation -> degraded
        let mac_trans = PathBuf::from(
            "/private/var/folders/xx/yy/T/AppTranslocation/1234/d/Typeveil.app/Contents/MacOS/typeveil",
        );
        let (ok, _) =
            evaluate_in_place_support(PlatformOs::MacOs, Some(BundleType::App), Some(&mac_trans), false, false);
        assert!(!ok);

        // Windows NSIS (with uninstall.exe) vs standalone portable exe
        let win_exe = PathBuf::from(r"C:\Program Files\Typeveil\typeveil.exe");
        let (ok, _) =
            evaluate_in_place_support(PlatformOs::Windows, Some(BundleType::Nsis), Some(&win_exe), true, false);
        assert!(ok);

        let (ok, reason) =
            evaluate_in_place_support(PlatformOs::Windows, None, Some(&win_exe), false, false);
        assert!(!ok);
        assert!(reason.is_some());

        // Linux AppImage vs .deb
        let linux_bin = PathBuf::from("/tmp/.mount_Typeveil/usr/bin/typeveil");
        let (ok, _) =
            evaluate_in_place_support(PlatformOs::Linux, Some(BundleType::AppImage), Some(&linux_bin), false, true);
        assert!(ok);

        let deb_bin = PathBuf::from("/usr/bin/typeveil");
        let (ok, reason) =
            evaluate_in_place_support(PlatformOs::Linux, Some(BundleType::Deb), Some(&deb_bin), false, false);
        assert!(!ok);
        assert!(reason.unwrap().contains(".deb"));
    }
}
