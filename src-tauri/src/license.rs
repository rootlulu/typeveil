use crate::commands::fs_atomic::write_bytes_atomic;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};
use typeveil_license_core::{
    clean_code_input, current_unix_secs, evaluate_license_in_dirs, resolve_device_identity,
    verify_activation_code_with_key, LicenseStatusPayload, LICENSE_PUBLIC_KEY,
};

#[derive(Default)]
pub struct LicenseManager {
    state: Mutex<Option<(String, String)>>,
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
    pub fn evaluate(&self, app: &AppHandle) -> Result<LicenseStatusPayload, String> {
        let mut cached = self
            .state
            .lock()
            .map_err(|_| "授权状态锁异常".to_string())?;
        let (config_dir, local_dir) = resolve_license_dirs(app)?;
        let (raw_secret, machine_code) = cached
            .get_or_insert_with(|| resolve_device_identity(&config_dir))
            .clone();
        let now = current_unix_secs();
        Ok(evaluate_license_in_dirs(
            &LICENSE_PUBLIC_KEY,
            &config_dir,
            &local_dir,
            &raw_secret,
            &machine_code,
            now,
        ))
    }

    pub fn ensure_allowed(&self, app: &AppHandle) -> Result<(), String> {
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
        let mut cached = self
            .state
            .lock()
            .map_err(|_| "授权状态锁异常".to_string())?;
        let (config_dir, _local_dir) = resolve_license_dirs(app)?;
        let (_raw_secret, machine_code) = cached
            .get_or_insert_with(|| resolve_device_identity(&config_dir))
            .clone();
        let now = current_unix_secs();
        let cleaned = clean_code_input(code);
        let verified =
            verify_activation_code_with_key(&LICENSE_PUBLIC_KEY, &cleaned, &machine_code, now)?;

        let license_path = config_dir.join("license.lic");
        write_bytes_atomic(&license_path, cleaned.as_bytes())?;

        Ok(LicenseStatusPayload {
            status: "activated".to_string(),
            allowed: true,
            machine_code,
            trial_days_left: 0,
            license_id: Some(verified.license_id),
            expire_date: Some(verified.expire_date),
            reason: None,
        })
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
