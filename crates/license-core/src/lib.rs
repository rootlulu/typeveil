use base64::Engine;
use ed25519_dalek::{Signature, Signer, SigningKey, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Ed25519 verifying (PUBLIC) key embedded in the client binary.
/// The matching private key stays ONLY on the seller's machine (.secrets/seller-private.key).
pub const LICENSE_PUBLIC_KEY: [u8; 32] = [
    0x49, 0x71, 0xD4, 0xCE, 0x00, 0x30, 0x3B, 0x9E,
    0x8E, 0x72, 0x5E, 0xD2, 0x64, 0xAB, 0xE5, 0xD3,
    0xF7, 0xA6, 0x65, 0x9E, 0xC6, 0x88, 0x51, 0x61,
    0xF5, 0xC3, 0x8A, 0x44, 0x03, 0x3E, 0xF1, 0x42,
];

pub const LICENSE_PREFIX: &str = "TV1-";
const LICENSE_DOMAIN: &[u8] = b"TVEIL-LIC-V1\0";
const LICENSE_VERSION: u8 = 1;
const PAYLOAD_LEN: usize = 8;
const SIGNATURE_LEN: usize = 64;
const RAW_TOKEN_LEN: usize = PAYLOAD_LEN + SIGNATURE_LEN;

/// 2025-01-01 00:00:00 UTC in Unix seconds.
pub const LICENSE_EPOCH_UNIX: u64 = 1_735_689_600;
pub const SECONDS_PER_DAY: u64 = 86_400;
pub const TRIAL_DURATION_DAYS: u64 = 7;
const TRIAL_DURATION_SECS: u64 = TRIAL_DURATION_DAYS * SECONDS_PER_DAY;
/// Allow minor NTP/DST drift up to 1 hour before flagging clock rollback.
const CLOCK_ROLLBACK_TOLERANCE_SECS: u64 = 3_600;

static ATOMIC_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LicenseStatusPayload {
    /// "activated" | "trial" | "expired"
    pub status: String,
    pub allowed: bool,
    pub machine_code: String,
    pub trial_days_left: u32,
    pub license_id: Option<String>,
    pub expire_date: Option<String>,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedLicense {
    pub license_id: String,
    pub expire_day: u16,
    pub expire_date: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct TrialRecord {
    first_run_unix: u64,
    last_seen_unix: u64,
    mac: String,
}

fn truncate_utf8_prefix(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

pub fn write_atomic_local(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {e}"))?;
    let seq = ATOMIC_SEQ.fetch_add(1, Ordering::Relaxed);
    let raw_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("state");
    let safe_prefix = truncate_utf8_prefix(raw_name, 140);
    let tmp_name = format!(
        ".{safe_prefix}.tmp.{}.{}",
        std::process::id(),
        seq
    );
    let tmp_path: PathBuf = parent.join(tmp_name);
    let mut open_opts = OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.mode(0o600);
    }
    let mut f = open_opts
        .open(&tmp_path)
        .map_err(|e| format!("创建临时文件失败: {e}"))?;
    if let Err(e) = f.write_all(bytes).and_then(|_| f.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("写入临时文件失败: {e}"));
    }
    drop(f);
    for attempt in 0..4 {
        match fs::rename(&tmp_path, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let retryable = cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32 | 33));
                if !retryable || attempt == 3 {
                    let _ = fs::remove_file(&tmp_path);
                    return Err(format!("替换目标文件失败: {e}"));
                }
                std::thread::sleep(std::time::Duration::from_millis(30 * (attempt + 1) as u64));
            }
        }
    }
    Ok(())
}

pub fn fill_random_bytes(buf: &mut [u8]) -> Result<(), String> {
    getrandom::fill(buf).map_err(|e| format!("生成安全随机字节失败: {e}"))
}

pub fn current_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Convert Unix seconds to days since 2025-01-01 UTC (0 if before 2025-01-01).
pub fn unix_to_epoch_day(unix_secs: u64) -> u16 {
    if unix_secs <= LICENSE_EPOCH_UNIX {
        return 0;
    }
    let days = (unix_secs - LICENSE_EPOCH_UNIX) / SECONDS_PER_DAY;
    u16::try_from(days).unwrap_or(u16::MAX)
}

/// Format an epoch day (days since 2025-01-01 UTC) as "YYYY-MM-DD" (Howard Hinnant algorithm).
pub fn format_epoch_day(epoch_day: u16) -> String {
    if epoch_day == 0 {
        return "永久授权".to_string();
    }
    // Unix day 0 = 1970-01-01; 2025-01-01 is Unix day 20089.
    let z = 20_089i64 + i64::from(epoch_day) + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if m <= 2 { y + 1 } else { y };
    format!("{year:04}-{m:02}-{d:02}")
}

/// Normalize user/buyer-supplied machine code to canonical "XXXX-XXXX-XXXX-XXXX" uppercase hex.
pub fn normalize_machine_code(input: &str) -> Result<String, String> {
    let hex_only: String = input
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '_')
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if hex_only.len() != 16 || !hex_only.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("机器码格式无效，应为 16 位十六进制（例如 A7F2-9C1B-4D0E-83B1）".to_string());
    }
    Ok(format!(
        "{}-{}-{}-{}",
        &hex_only[0..4],
        &hex_only[4..8],
        &hex_only[8..12],
        &hex_only[12..16]
    ))
}

/// Derive canonical grouped machine code from raw OS hardware/machine identifier.
pub fn derive_machine_code(raw_os_id: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"typeveil:mid:v1:");
    hasher.update(raw_os_id.as_bytes());
    let digest = hasher.finalize();
    format!(
        "{:02X}{:02X}-{:02X}{:02X}-{:02X}{:02X}-{:02X}{:02X}",
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5], digest[6], digest[7]
    )
}

fn build_signed_message(machine_code: &str, payload: &[u8; PAYLOAD_LEN]) -> Vec<u8> {
    let mut msg = Vec::with_capacity(LICENSE_DOMAIN.len() + machine_code.len() + PAYLOAD_LEN);
    msg.extend_from_slice(LICENSE_DOMAIN);
    msg.extend_from_slice(machine_code.as_bytes());
    msg.extend_from_slice(payload);
    msg
}

/// Sign a unique machine-bound activation code (used exclusively by seller keygen & unit tests).
pub fn sign_activation_code(
    signing_key: &SigningKey,
    machine_code_raw: &str,
    expire_day: u16,
    nonce: u32,
) -> Result<(String, String), String> {
    let machine_code = normalize_machine_code(machine_code_raw)?;
    let mut payload = [0u8; PAYLOAD_LEN];
    payload[0] = LICENSE_VERSION;
    payload[1] = 0; // flags: machine-bound
    payload[2..6].copy_from_slice(&nonce.to_le_bytes());
    payload[6..8].copy_from_slice(&expire_day.to_le_bytes());

    let msg = build_signed_message(&machine_code, &payload);
    let sig: Signature = signing_key.sign(&msg);

    let mut raw = [0u8; RAW_TOKEN_LEN];
    raw[..PAYLOAD_LEN].copy_from_slice(&payload);
    raw[PAYLOAD_LEN..].copy_from_slice(&sig.to_bytes());

    let encoded = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(raw);
    let code = format!("{LICENSE_PREFIX}{encoded}");
    let license_id = format!("{nonce:08X}");
    Ok((code, license_id))
}

/// Strip copy-paste whitespace/zero-width noise without touching Base64URL '-' or '_'.
pub fn clean_code_input(raw_code: &str) -> String {
    raw_code
        .chars()
        .filter(|c| {
            !c.is_whitespace() && !matches!(c, '\u{200B}' | '\u{200C}' | '\u{200D}' | '\u{FEFF}')
        })
        .collect()
}

pub fn verify_activation_code_with_key(
    public_key_bytes: &[u8; 32],
    raw_code: &str,
    machine_code_raw: &str,
    now_unix: u64,
) -> Result<VerifiedLicense, String> {
    if public_key_bytes.iter().all(|&b| b == 0) {
        return Err("客户端尚未配置有效授权公钥".to_string());
    }
    let machine_code = normalize_machine_code(machine_code_raw)?;
    let cleaned = clean_code_input(raw_code);
    let body = cleaned
        .strip_prefix("TV1-")
        .or_else(|| cleaned.strip_prefix("tv1-"))
        .ok_or_else(|| "激活码格式无效，应以 TV1- 开头".to_string())?;

    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(body)
        .map_err(|_| "激活码内容损坏或包含非法字符".to_string())?;
    if decoded.len() != RAW_TOKEN_LEN {
        return Err("激活码长度不正确，请确认是否完整复制".to_string());
    }

    let mut payload = [0u8; PAYLOAD_LEN];
    payload.copy_from_slice(&decoded[..PAYLOAD_LEN]);
    if payload[0] != LICENSE_VERSION || payload[1] != 0 {
        return Err("不支持的激活码版本".to_string());
    }

    let mut sig_bytes = [0u8; SIGNATURE_LEN];
    sig_bytes.copy_from_slice(&decoded[PAYLOAD_LEN..]);
    let signature = Signature::from_bytes(&sig_bytes);

    let verifying_key =
        VerifyingKey::from_bytes(public_key_bytes).map_err(|_| "内置授权公钥无效".to_string())?;
    let msg = build_signed_message(&machine_code, &payload);
    verifying_key
        .verify_strict(&msg, &signature)
        .map_err(|_| "激活码无效，或与当前电脑的机器码不匹配".to_string())?;

    let nonce = u32::from_le_bytes([payload[2], payload[3], payload[4], payload[5]]);
    let expire_day = u16::from_le_bytes([payload[6], payload[7]]);
    if expire_day != 0 {
        let today = unix_to_epoch_day(now_unix);
        if today > expire_day {
            return Err(format!(
                "该激活码已于 {} 过期，请联系获取续期码",
                format_epoch_day(expire_day)
            ));
        }
    }

    Ok(VerifiedLicense {
        license_id: format!("{nonce:08X}"),
        expire_day,
        expire_date: format_epoch_day(expire_day),
    })
}

fn compute_trial_mac(raw_device_secret: &str, first_run_unix: u64, last_seen_unix: u64) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"typeveil:trial-mac:v1:");
    hasher.update(raw_device_secret.as_bytes());
    hasher.update(b":");
    hasher.update(first_run_unix.to_le_bytes());
    hasher.update(last_seen_unix.to_le_bytes());
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

enum TrialReadResult {
    Missing,
    Valid(TrialRecord),
    Tampered,
    TransientIo,
}

fn read_trial_file(path: &Path, raw_device_secret: &str) -> TrialReadResult {
    for attempt in 0..3 {
        match fs::read_to_string(path) {
            Ok(text) => {
                let Ok(rec) = serde_json::from_str::<TrialRecord>(&text) else {
                    return TrialReadResult::Tampered;
                };
                let expected =
                    compute_trial_mac(raw_device_secret, rec.first_run_unix, rec.last_seen_unix);
                if rec.mac != expected
                    || rec.first_run_unix == 0
                    || rec.last_seen_unix < rec.first_run_unix
                {
                    return TrialReadResult::Tampered;
                }
                return TrialReadResult::Valid(rec);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return TrialReadResult::Missing,
            Err(e) => {
                let retryable = e.kind() == std::io::ErrorKind::PermissionDenied
                    || matches!(e.raw_os_error(), Some(5 | 32 | 33));
                if retryable && attempt < 2 {
                    std::thread::sleep(std::time::Duration::from_millis(30 * (attempt + 1) as u64));
                    continue;
                }
                return TrialReadResult::TransientIo;
            }
        }
    }
    TrialReadResult::TransientIo
}

fn write_trial_file(
    path: &Path,
    raw_device_secret: &str,
    first_run_unix: u64,
    last_seen_unix: u64,
) -> Result<(), String> {
    let rec = TrialRecord {
        first_run_unix,
        last_seen_unix,
        mac: compute_trial_mac(raw_device_secret, first_run_unix, last_seen_unix),
    };
    let json = serde_json::to_vec(&rec).map_err(|e| format!("序列化试用状态失败: {e}"))?;
    write_atomic_local(path, &json)
}

#[cfg(windows)]
pub fn read_os_machine_id() -> Option<String> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;

    type HKEY = isize;
    const HKEY_LOCAL_MACHINE: HKEY = 0x8000_0002u32 as i32 as isize;
    const KEY_READ: u32 = 0x20019;
    const KEY_WOW64_64KEY: u32 = 0x0100;
    const REG_SZ: u32 = 1;
    const ERROR_SUCCESS: i32 = 0;

    #[link(name = "advapi32")]
    extern "system" {
        fn RegOpenKeyExW(
            hkey: HKEY,
            lp_sub_key: *const u16,
            ul_options: u32,
            sam_desired: u32,
            phk_result: *mut HKEY,
        ) -> i32;
        fn RegQueryValueExW(
            hkey: HKEY,
            lp_value_name: *const u16,
            lp_reserved: *mut u32,
            lp_type: *mut u32,
            lp_data: *mut u8,
            lpcb_data: *mut u32,
        ) -> i32;
        fn RegCloseKey(hkey: HKEY) -> i32;
    }

    let subkey: Vec<u16> = "SOFTWARE\\Microsoft\\Cryptography\0"
        .encode_utf16()
        .collect();
    let val_name: Vec<u16> = "MachineGuid\0".encode_utf16().collect();

    let mut hkey: HKEY = 0;
    let status = unsafe {
        RegOpenKeyExW(
            HKEY_LOCAL_MACHINE,
            subkey.as_ptr(),
            0,
            KEY_READ | KEY_WOW64_64KEY,
            &mut hkey,
        )
    };
    if status != ERROR_SUCCESS || hkey == 0 {
        return None;
    }

    let mut reg_type: u32 = 0;
    let mut byte_len: u32 = 0;
    let len_status = unsafe {
        RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            std::ptr::null_mut(),
            &mut reg_type,
            std::ptr::null_mut(),
            &mut byte_len,
        )
    };
    if len_status != ERROR_SUCCESS || reg_type != REG_SZ || byte_len == 0 || byte_len > 1024 {
        unsafe {
            RegCloseKey(hkey);
        }
        return None;
    }

    let mut buf = vec![0u8; byte_len as usize];
    let val_status = unsafe {
        RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            std::ptr::null_mut(),
            &mut reg_type,
            buf.as_mut_ptr(),
            &mut byte_len,
        )
    };
    unsafe {
        RegCloseKey(hkey);
    }
    if val_status != ERROR_SUCCESS || reg_type != REG_SZ {
        return None;
    }

    let words: Vec<u16> = buf[..(byte_len as usize)]
        .chunks_exact(2)
        .map(|c| u16::from_le_bytes([c[0], c[1]]))
        .collect();
    let end = words.iter().position(|&w| w == 0).unwrap_or(words.len());
    let guid = OsString::from_wide(&words[..end])
        .to_string_lossy()
        .trim()
        .to_string();
    if guid.is_empty() {
        None
    } else {
        Some(format!("win-guid:{guid}"))
    }
}

#[cfg(target_os = "linux")]
pub fn read_os_machine_id() -> Option<String> {
    for candidate in ["/etc/machine-id", "/var/lib/dbus/machine-id"] {
        if let Ok(text) = fs::read_to_string(candidate) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                return Some(format!("linux-mid:{trimmed}"));
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
pub fn read_os_machine_id() -> Option<String> {
    let out = std::process::Command::new("/usr/sbin/ioreg")
        .args(["-rd1", "-c", "IOPlatformExpertDevice"])
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        if line.contains("IOPlatformUUID") {
            let uuid = line.split('"').nth(3)?.trim();
            if !uuid.is_empty() {
                return Some(format!("mac-uuid:{uuid}"));
            }
        }
    }
    None
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
pub fn read_os_machine_id() -> Option<String> {
    None
}

pub fn resolve_device_identity(config_dir: &Path) -> (String, String) {
    let raw_id = read_os_machine_id().unwrap_or_else(|| {
        let fallback_path = config_dir.join(".device_id");
        if let Ok(existing) = fs::read_to_string(&fallback_path) {
            let trimmed = existing.trim();
            if !trimmed.is_empty() {
                return format!("fallback:{trimmed}");
            }
        }
        let mut bytes = [0u8; 16];
        let _ = getrandom::fill(&mut bytes);
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let _ = write_atomic_local(&fallback_path, hex.as_bytes());
        format!("fallback:{hex}")
    });
    let code = derive_machine_code(&raw_id);
    (raw_id, code)
}

pub fn evaluate_license_in_dirs(
    public_key_bytes: &[u8; 32],
    config_dir: &Path,
    local_data_dir: &Path,
    raw_device_secret: &str,
    machine_code: &str,
    now_unix: u64,
) -> LicenseStatusPayload {
    let primary_path = config_dir.join("trial.dat");
    let mirror_path = local_data_dir.join(".tv_trial_state");

    // 1. Check persisted activated license first — valid permanent license always unlocks cleanly;
    //    timed paid license additionally checks dual-mirror monotonic clock rollback.
    let license_path = config_dir.join("license.lic");
    if let Ok(saved_code) = fs::read_to_string(&license_path) {
        if !saved_code.trim().is_empty() {
            match verify_activation_code_with_key(
                public_key_bytes,
                &saved_code,
                machine_code,
                now_unix,
            ) {
                Ok(verified) => {
                    if verified.expire_day != 0 {
                        let primary_res = read_trial_file(&primary_path, raw_device_secret);
                        let mirror_res = read_trial_file(&mirror_path, raw_device_secret);
                        if matches!(primary_res, TrialReadResult::Tampered)
                            || matches!(mirror_res, TrialReadResult::Tampered)
                        {
                            return LicenseStatusPayload {
                                status: "expired".to_string(),
                                allowed: false,
                                machine_code: machine_code.to_string(),
                                trial_days_left: 0,
                                license_id: None,
                                expire_date: None,
                                reason: Some("授权时间状态校验失败，请重新校准时间或联系获取续期码".to_string()),
                            };
                        }
                        let primary = match primary_res {
                            TrialReadResult::Valid(rec) => Some(rec),
                            _ => None,
                        };
                        let mirror = match mirror_res {
                            TrialReadResult::Valid(rec) => Some(rec),
                            _ => None,
                        };
                        let (first_run, last_seen, need_sync) = match (primary, mirror) {
                            (None, None) => (now_unix, now_unix, true),
                            (Some(p), None) => (p.first_run_unix, p.last_seen_unix, true),
                            (None, Some(m)) => (m.first_run_unix, m.last_seen_unix, true),
                            (Some(p), Some(m)) => {
                                let first = p.first_run_unix.min(m.first_run_unix);
                                let last = p.last_seen_unix.max(m.last_seen_unix);
                                let drifted = p.first_run_unix != m.first_run_unix
                                    || p.last_seen_unix != m.last_seen_unix;
                                (first, last, drifted)
                            }
                        };
                        if now_unix.saturating_add(CLOCK_ROLLBACK_TOLERANCE_SECS) < last_seen {
                            return LicenseStatusPayload {
                                status: "expired".to_string(),
                                allowed: false,
                                machine_code: machine_code.to_string(),
                                trial_days_left: 0,
                                license_id: None,
                                expire_date: None,
                                reason: Some("检测到系统时间异常回拨，请校准时间后继续使用限时授权".to_string()),
                            };
                        }
                        let new_last_seen = last_seen.max(now_unix);
                        if unix_to_epoch_day(new_last_seen) > verified.expire_day {
                            return LicenseStatusPayload {
                                status: "expired".to_string(),
                                allowed: false,
                                machine_code: machine_code.to_string(),
                                trial_days_left: 0,
                                license_id: None,
                                expire_date: None,
                                reason: Some(format!(
                                    "该激活码已于 {} 过期，请联系获取续期码",
                                    verified.expire_date
                                )),
                            };
                        }
                        if need_sync || new_last_seen >= last_seen.saturating_add(300) {
                            let _ = write_trial_file(
                                &primary_path,
                                raw_device_secret,
                                first_run,
                                new_last_seen,
                            );
                            let _ = write_trial_file(
                                &mirror_path,
                                raw_device_secret,
                                first_run,
                                new_last_seen,
                            );
                        }
                    }
                    return LicenseStatusPayload {
                        status: "activated".to_string(),
                        allowed: true,
                        machine_code: machine_code.to_string(),
                        trial_days_left: 0,
                        license_id: Some(verified.license_id),
                        expire_date: Some(verified.expire_date),
                        reason: None,
                    };
                }
                Err(reason) => {
                    return LicenseStatusPayload {
                        status: "expired".to_string(),
                        allowed: false,
                        machine_code: machine_code.to_string(),
                        trial_days_left: 0,
                        license_id: None,
                        expire_date: None,
                        reason: Some(reason),
                    };
                }
            }
        }
    }

    // 2. Evaluate dual-mirror 7-day offline trial.

    let primary_res = read_trial_file(&primary_path, raw_device_secret);
    let mirror_res = read_trial_file(&mirror_path, raw_device_secret);

    if matches!(primary_res, TrialReadResult::Tampered)
        || matches!(mirror_res, TrialReadResult::Tampered)
    {
        return LicenseStatusPayload {
            status: "expired".to_string(),
            allowed: false,
            machine_code: machine_code.to_string(),
            trial_days_left: 0,
            license_id: None,
            expire_date: None,
            reason: Some("试用状态校验失败，请输入激活码解锁".to_string()),
        };
    }

    let primary = match primary_res {
        TrialReadResult::Valid(rec) => Some(rec),
        _ => None,
    };
    let mirror = match mirror_res {
        TrialReadResult::Valid(rec) => Some(rec),
        _ => None,
    };

    let (first_run, last_seen, need_sync) = match (primary, mirror) {
        (None, None) => (now_unix, now_unix, true),
        (Some(p), None) => (p.first_run_unix, p.last_seen_unix, true),
        (None, Some(m)) => (m.first_run_unix, m.last_seen_unix, true),
        (Some(p), Some(m)) => {
            let first = p.first_run_unix.min(m.first_run_unix);
            let last = p.last_seen_unix.max(m.last_seen_unix);
            let drifted =
                p.first_run_unix != m.first_run_unix || p.last_seen_unix != m.last_seen_unix;
            (first, last, drifted)
        }
    };

    if now_unix.saturating_add(CLOCK_ROLLBACK_TOLERANCE_SECS) < last_seen {
        return LicenseStatusPayload {
            status: "expired".to_string(),
            allowed: false,
            machine_code: machine_code.to_string(),
            trial_days_left: 0,
            license_id: None,
            expire_date: None,
            reason: Some("检测到系统时间异常回拨，请校准时间或输入激活码解锁".to_string()),
        };
    }

    let new_last_seen = last_seen.max(now_unix);
    if need_sync || new_last_seen >= last_seen.saturating_add(300) {
        let _ = write_trial_file(&primary_path, raw_device_secret, first_run, new_last_seen);
        let _ = write_trial_file(&mirror_path, raw_device_secret, first_run, new_last_seen);
    }

    let trial_end = first_run.saturating_add(TRIAL_DURATION_SECS);
    if now_unix >= trial_end {
        return LicenseStatusPayload {
            status: "expired".to_string(),
            allowed: false,
            machine_code: machine_code.to_string(),
            trial_days_left: 0,
            license_id: None,
            expire_date: None,
            reason: Some("7 天免费试用已结束，请输入激活码继续使用".to_string()),
        };
    }

    let remaining_secs = trial_end - now_unix;
    let days_left = ((remaining_secs + SECONDS_PER_DAY - 1) / SECONDS_PER_DAY) as u32;
    LicenseStatusPayload {
        status: "trial".to_string(),
        allowed: true,
        machine_code: machine_code.to_string(),
        trial_days_left: days_left.clamp(1, TRIAL_DURATION_DAYS as u32),
        license_id: None,
        expire_date: None,
        reason: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_signing_key() -> SigningKey {
        SigningKey::from_bytes(&[7u8; 32])
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        let mut r = [0u8; 6];
        let _ = getrandom::fill(&mut r);
        let hex: String = r.iter().map(|b| format!("{b:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("typeveil-lic-{label}-{hex}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn unique_machine_bound_activation_codes_verify_and_reject_other_machines() {
        let sk = test_signing_key();
        let pk = sk.verifying_key().to_bytes();
        let mid_a = derive_machine_code("win-guid:buyer-A-machine");
        let mid_b = derive_machine_code("win-guid:buyer-B-machine");
        let now = LICENSE_EPOCH_UNIX + 400 * SECONDS_PER_DAY;

        let (code_a1, id_a1) = sign_activation_code(&sk, &mid_a, 0, 0x1122_3344).unwrap();
        let (code_a2, id_a2) = sign_activation_code(&sk, &mid_a, 0, 0x5566_7788).unwrap();
        assert_ne!(code_a1, code_a2, "each issued code must be unique");
        assert_ne!(id_a1, id_a2);

        let pasted = format!("  {}\n  ", code_a1);
        let ok = verify_activation_code_with_key(&pk, &pasted, &mid_a, now).unwrap();
        assert_eq!(ok.license_id, "11223344");
        assert_eq!(ok.expire_date, "永久授权");

        let cross_machine = verify_activation_code_with_key(&pk, &code_a1, &mid_b, now);
        assert!(cross_machine.is_err());

        let mut tampered = code_a1.clone();
        let last = tampered.pop().unwrap();
        tampered.push(if last == 'A' { 'B' } else { 'A' });
        assert!(verify_activation_code_with_key(&pk, &tampered, &mid_a, now).is_err());
    }

    #[test]
    fn timed_license_enforces_expiry_date() {
        let sk = test_signing_key();
        let pk = sk.verifying_key().to_bytes();
        let mid = derive_machine_code("win-guid:timed-user");

        let (code, _) = sign_activation_code(&sk, &mid, 100, 0xABCD_0001).unwrap();
        let day_100 = LICENSE_EPOCH_UNIX + 100 * SECONDS_PER_DAY + 3600;
        let day_101 = LICENSE_EPOCH_UNIX + 101 * SECONDS_PER_DAY + 10;

        let valid = verify_activation_code_with_key(&pk, &code, &mid, day_100).unwrap();
        assert_eq!(valid.expire_date, "2025-04-11");
        assert!(verify_activation_code_with_key(&pk, &code, &mid, day_101).is_err());
    }

    #[test]
    fn seven_day_trial_expires_detects_tamper_rollback_and_unlocks_with_license() {
        let sk = test_signing_key();
        let pk = sk.verifying_key().to_bytes();
        let cfg = unique_temp_dir("cfg");
        let loc = unique_temp_dir("loc");
        let secret = "win-guid:trial-machine";
        let mid = derive_machine_code(secret);
        let t0 = LICENSE_EPOCH_UNIX + 500 * SECONDS_PER_DAY;

        let s0 = evaluate_license_in_dirs(&pk, &cfg, &loc, secret, &mid, t0);
        assert_eq!(s0.status, "trial");
        assert!(s0.allowed);
        assert_eq!(s0.trial_days_left, 7);

        let _ = fs::remove_file(cfg.join("trial.dat"));
        let s3 = evaluate_license_in_dirs(&pk, &cfg, &loc, secret, &mid, t0 + 3 * SECONDS_PER_DAY);
        assert_eq!(s3.status, "trial");
        assert!(s3.allowed);
        assert_eq!(s3.trial_days_left, 4);

        let s_back = evaluate_license_in_dirs(&pk, &cfg, &loc, secret, &mid, t0 + SECONDS_PER_DAY);
        assert_eq!(s_back.status, "expired");
        assert!(!s_back.allowed);

        let s7 =
            evaluate_license_in_dirs(&pk, &cfg, &loc, secret, &mid, t0 + 7 * SECONDS_PER_DAY + 1);
        assert_eq!(s7.status, "expired");
        assert!(!s7.allowed);

        fs::write(
            cfg.join("trial.dat"),
            r#"{"firstRunUnix":9999999999,"lastSeenUnix":9999999999,"mac":"fake"}"#,
        )
        .unwrap();
        let s_tamper =
            evaluate_license_in_dirs(&pk, &cfg, &loc, secret, &mid, t0 + SECONDS_PER_DAY);
        assert_eq!(s_tamper.status, "expired");
        assert!(!s_tamper.allowed);

        let (code, _) = sign_activation_code(&sk, &mid, 0, 0xCAFE_BABE).unwrap();
        fs::write(cfg.join("license.lic"), &code).unwrap();
        let s_ok =
            evaluate_license_in_dirs(&pk, &cfg, &loc, secret, &mid, t0 + 30 * SECONDS_PER_DAY);
        assert_eq!(s_ok.status, "activated");
        assert!(s_ok.allowed);
        assert_eq!(s_ok.license_id.as_deref(), Some("CAFEBABE"));

        let _ = fs::remove_dir_all(&cfg);
        let _ = fs::remove_dir_all(&loc);
    }

    #[test]
    fn date_formatter_handles_leap_year_and_epoch() {
        assert_eq!(format_epoch_day(0), "永久授权");
        assert_eq!(format_epoch_day(365), "2026-01-01");
        assert_eq!(format_epoch_day(1154), "2028-02-29");
    }

    #[test]
    fn timed_paid_license_blocks_clock_rollback() {
        let sk = test_signing_key();
        let pk = sk.verifying_key().to_bytes();
        let cfg = unique_temp_dir("timed-cfg");
        let loc = unique_temp_dir("timed-loc");
        let secret = "win-guid:timed-rollback-machine";
        let mid = derive_machine_code(secret);
        let (code, _) = sign_activation_code(&sk, &mid, 600, 0x1234_5678).unwrap();
        fs::write(cfg.join("license.lic"), &code).unwrap();

        let t_valid = LICENSE_EPOCH_UNIX + 550 * SECONDS_PER_DAY;
        let s1 = evaluate_license_in_dirs(&pk, &cfg, &loc, secret, &mid, t_valid);
        assert_eq!(s1.status, "activated");
        assert!(s1.allowed);

        // Rolling clock back beyond 1 hour tolerance blocks timed license
        let t_back = t_valid - 2 * 3600;
        let s_back = evaluate_license_in_dirs(&pk, &cfg, &loc, secret, &mid, t_back);
        assert_eq!(s_back.status, "expired");
        assert!(!s_back.allowed);

        let _ = fs::remove_dir_all(&cfg);
        let _ = fs::remove_dir_all(&loc);
    }
}
