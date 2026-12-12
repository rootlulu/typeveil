use crate::commands::fs_atomic::write_private_bytes_atomic;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use typeveil_license_core::{
    clean_code_input, current_unix_secs, evaluate_license_in_dirs, resolve_device_identity,
    verify_activation_code_with_key, LicenseStatusPayload, LICENSE_PUBLIC_KEY,
};

const LICENSE_ALLOW_CACHE_TTL: Duration = Duration::from_secs(15);

#[derive(Clone)]
struct CachedAllowedStatus {
    payload: LicenseStatusPayload,
    checked_at: Instant,
    checked_unix: u64,
}

#[derive(Default)]
struct LicenseInnerState {
    identity: Option<(PathBuf, PathBuf, String, String)>,
    allowed_cache: Option<CachedAllowedStatus>,
}

#[derive(Default)]
pub struct LicenseManager {
    state: Mutex<LicenseInnerState>,
}

fn resolve_license_dirs(app: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("无法解析配置目录: {e}"))?;
    fs::create_dir_all(&config_dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    let local_dir = app
        .path()
        .app_local_data_dir()
        .unwrap_or_else(|_| config_dir.clone());
    let _ = fs::create_dir_all(&local_dir);
    Ok((config_dir, local_dir))
}

impl LicenseManager {
    fn resolve_identity(&self, app: &AppHandle) -> Result<(PathBuf, PathBuf, String, String), String> {
        {
            let guard = self
                .state
                .lock()
                .map_err(|_| "授权状态锁异常".to_string())?;
            if let Some(ref cached) = guard.identity {
                return Ok(cached.clone());
            }
        }
        let (config_dir, local_dir) = resolve_license_dirs(app)?;
        let (raw_secret, machine_code) = resolve_device_identity(&config_dir);
        let computed = (config_dir, local_dir, raw_secret, machine_code);
        let mut guard = self
            .state
            .lock()
            .map_err(|_| "授权状态锁异常".to_string())?;
        Ok(guard.identity.get_or_insert(computed).clone())
    }

    pub fn prewarm(&self, app: &AppHandle) {
        let _ = self.resolve_identity(app);
    }

    pub fn evaluate(&self, app: &AppHandle) -> Result<LicenseStatusPayload, String> {
        let (config_dir, local_dir, raw_secret, machine_code) = self.resolve_identity(app)?;
        let now = current_unix_secs();
        let payload = evaluate_license_in_dirs(
            &LICENSE_PUBLIC_KEY,
            &config_dir,
            &local_dir,
            &raw_secret,
            &machine_code,
            now,
        );
        if let Ok(mut guard) = self.state.lock() {
            if payload.allowed {
                guard.allowed_cache = Some(CachedAllowedStatus {
                    payload: payload.clone(),
                    checked_at: Instant::now(),
                    checked_unix: now,
                });
            } else {
                guard.allowed_cache = None;
            }
        }
        Ok(payload)
    }

    pub fn ensure_allowed(&self, app: &AppHandle) -> Result<(), String> {
        let now = current_unix_secs();
        if let Ok(guard) = self.state.lock() {
            if let Some(ref cached) = guard.allowed_cache {
                if cached.payload.allowed
                    && cached.checked_at.elapsed() < LICENSE_ALLOW_CACHE_TTL
                    && now >= cached.checked_unix
                    && now.saturating_sub(cached.checked_unix) <= 60
                {
                    return Ok(());
                }
            }
        }
        let status = self.evaluate(app)?;
        if status.allowed {
            Ok(())
        } else {
            Err(status
                .reason
                .unwrap_or_else(|| "软件未激活或试用已到期，请先输入激活码".to_string()))
        }
    }

    pub fn activate(&self, app: &AppHandle, code: &str) -> Result<LicenseStatusPayload, String> {
        let (config_dir, _local_dir, _raw_secret, machine_code) = self.resolve_identity(app)?;
        let now = current_unix_secs();
        let cleaned = clean_code_input(code);
        let verified =
            verify_activation_code_with_key(&LICENSE_PUBLIC_KEY, &cleaned, &machine_code, now)?;

        let license_path = config_dir.join("license.lic");
        write_private_bytes_atomic(&license_path, cleaned.as_bytes())?;

        let payload = LicenseStatusPayload {
            status: "activated".to_string(),
            allowed: true,
            machine_code,
            trial_days_left: 0,
            license_id: Some(verified.license_id),
            expire_date: Some(verified.expire_date),
            reason: None,
        };
        if let Ok(mut guard) = self.state.lock() {
            guard.allowed_cache = Some(CachedAllowedStatus {
                payload: payload.clone(),
                checked_at: Instant::now(),
                checked_unix: now,
            });
        }
        Ok(payload)
    }
}

#[tauri::command]
pub fn get_license_status(
    app: AppHandle,
    license_mgr: State<'_, LicenseManager>,
) -> Result<LicenseStatusPayload, String> {
    license_mgr.evaluate(&app)
}

#[tauri::command]
pub fn activate_license(
    app: AppHandle,
    code: String,
    license_mgr: State<'_, LicenseManager>,
) -> Result<LicenseStatusPayload, String> {
    license_mgr.activate(&app, &code)
}
