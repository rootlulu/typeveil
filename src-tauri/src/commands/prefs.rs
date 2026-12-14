use crate::commands::fs_atomic::{
    load_document_internal, path_eq_or_strip_prefix, validate_single_normal_filename,
    write_private_bytes_atomic, DocumentPayload, SingleWindowSaveLock,
};
use crate::license::LicenseManager;
use crate::protocol::mdasset::MdAssetRegistry;
use crate::window_setup::WindowLifecycleRegistry;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State, Window};

const MAX_RECENT_FILES: usize = 10;

#[derive(Default)]
pub struct PreRenameRecentMatches {
    recent_rels: std::collections::HashMap<String, PathBuf>,
    workspace_rel: Option<(String, PathBuf)>,
}

#[derive(Default)]
pub struct PrefsManager {
    lock: Mutex<()>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UserPreferences {
    #[serde(default)]
    pub recent_files: Vec<String>,
    #[serde(default)]
    pub last_workspace_dir: Option<String>,
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default = "default_sidebar_open")]
    pub sidebar_open: bool,
    #[serde(default = "default_sidebar_width")]
    pub sidebar_width: u32,
    #[serde(default)]
    pub folder_panel_open: bool,
    #[serde(default = "default_folder_panel_width")]
    pub folder_panel_width: u32,
    #[serde(default)]
    pub auto_save: bool,
    #[serde(default = "default_zoom_percent")]
    pub zoom_percent: u32,
}

fn default_theme() -> String {
    "github".to_string()
}

fn default_sidebar_open() -> bool {
    true
}

fn default_sidebar_width() -> u32 {
    256
}

fn default_folder_panel_width() -> u32 {
    248
}

fn default_zoom_percent() -> u32 {
    100
}

impl Default for UserPreferences {
    fn default() -> Self {
        Self {
            recent_files: Vec::new(),
            last_workspace_dir: None,
            theme: default_theme(),
            sidebar_open: default_sidebar_open(),
            sidebar_width: default_sidebar_width(),
            folder_panel_open: false,
            folder_panel_width: default_folder_panel_width(),
            auto_save: false,
            zoom_percent: default_zoom_percent(),
        }
    }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CustomThemeItem {
    pub id: String,
    pub label: String,
    pub file_name: String,
}

pub(crate) fn resolve_canonical_config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("无法解析配置目录: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("创建配置目录失败: {e}"))?;
    fs::canonicalize(&dir).map_err(|e| format!("规范化配置目录失败: {e}"))
}

fn resolve_prefs_file(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(resolve_canonical_config_dir(app)?.join("preferences.json"))
}

fn resolve_themes_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let canonical_config = resolve_canonical_config_dir(app)?;
    let candidate = canonical_config.join("themes");
    if let Ok(sym_meta) = fs::symlink_metadata(&candidate) {
        if sym_meta.file_type().is_symlink() {
            return Err("拒绝使用符号链接作为自定义主题根目录".to_string());
        }
    }
    fs::create_dir_all(&candidate).map_err(|e| format!("创建主题目录失败: {e}"))?;
    let canonical_themes =
        fs::canonicalize(&candidate).map_err(|e| format!("规范化主题目录失败: {e}"))?;
    if !canonical_themes.starts_with(&canonical_config) {
        return Err("主题目录越出应用配置根目录".to_string());
    }
    Ok(canonical_themes)
}

impl PrefsManager {
    fn read_unlocked(prefs_path: &Path) -> UserPreferences {
        fs::read_to_string(prefs_path)
            .ok()
            .and_then(|s| serde_json::from_str::<UserPreferences>(&s).ok())
            .unwrap_or_default()
    }

    fn read_strict_or_default_if_missing(prefs_path: &Path) -> Result<UserPreferences, String> {
        for attempt in 0..3 {
            match fs::read_to_string(prefs_path) {
                Ok(s) => {
                    return serde_json::from_str::<UserPreferences>(&s)
                        .map_err(|e| format!("解析偏好文件失败: {e}"));
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(UserPreferences::default());
                }
                Err(e) => {
                    let retryable = cfg!(windows) && matches!(e.raw_os_error(), Some(5 | 32 | 33));
                    if retryable && attempt < 2 {
                        std::thread::sleep(std::time::Duration::from_millis(
                            25 * (attempt + 1) as u64,
                        ));
                        continue;
                    }
                    return Err(format!("读取偏好文件失败: {e}"));
                }
            }
        }
        Err("读取偏好文件失败".to_string())
    }

    fn write_unlocked(prefs_path: &Path, prefs: &UserPreferences) -> Result<(), String> {
        let json = serde_json::to_vec_pretty(prefs).map_err(|e| e.to_string())?;
        write_private_bytes_atomic(prefs_path, &json)
    }

    fn mutate_strict<T, F>(&self, app: &AppHandle, mutator: F) -> Result<T, String>
    where
        F: FnOnce(&mut UserPreferences) -> (bool, T),
    {
        let _g = self
            .lock
            .lock()
            .map_err(|_| "偏好存储锁异常".to_string())?;
        let prefs_path = resolve_prefs_file(app)?;
        let mut prefs = Self::read_strict_or_default_if_missing(&prefs_path)?;
        let (dirty, out) = mutator(&mut prefs);
        if dirty {
            Self::write_unlocked(&prefs_path, &prefs)?;
        }
        Ok(out)
    }

    pub fn load(&self, app: &AppHandle) -> UserPreferences {
        let Ok(_g) = self.lock.lock() else {
            return UserPreferences::default();
        };
        let Ok(path) = resolve_prefs_file(app) else {
            return UserPreferences::default();
        };
        Self::read_unlocked(&path)
    }

    pub fn record_recent_best_effort(&self, app: &AppHandle, file_path: &Path) {
        // Only record verified canonical paths so allowlist entries never rely on mutable symlinks.
        let Ok(canonical) = fs::canonicalize(file_path) else {
            return;
        };
        if !canonical.is_file() {
            return;
        }
        let entry = canonical.to_string_lossy().to_string();
        if let Ok(updated) = self.mutate_strict(app, |prefs| {
            prefs.recent_files.retain(|p| {
                path_eq_or_strip_prefix(Path::new(p), &canonical)
                    .map(|rel| !rel.as_os_str().is_empty())
                    .unwrap_or(true)
            });
            prefs.recent_files.insert(0, entry);
            prefs.recent_files.truncate(MAX_RECENT_FILES);
            (true, prefs.recent_files.clone())
        }) {
            crate::menu::sync_macos_recent_menu(app, &updated);
        }
    }

    pub fn remove_recent(&self, app: &AppHandle, target_path: &str) {
        let target_pb = Path::new(target_path);
        if let Ok(Some(updated)) = self.mutate_strict(app, |prefs| {
            let before = prefs.recent_files.len();
            prefs.recent_files.retain(|p| {
                if p == target_path {
                    return false;
                }
                path_eq_or_strip_prefix(Path::new(p), target_pb)
                    .map(|rel| !rel.as_os_str().is_empty())
                    .unwrap_or(true)
            });
            let changed = prefs.recent_files.len() != before;
            (changed, changed.then(|| prefs.recent_files.clone()))
        }) {
            crate::menu::sync_macos_recent_menu(app, &updated);
        }
    }

    pub fn collect_recent_matches_for_rename(
        &self,
        app: &AppHandle,
        old_base: &Path,
    ) -> PreRenameRecentMatches {
        let prefs = self.load(app);
        let mut recent_rels = std::collections::HashMap::new();
        for raw in prefs.recent_files {
            if let Some(rel) = path_eq_or_strip_prefix(Path::new(&raw), old_base) {
                recent_rels.insert(raw, rel);
            }
        }
        let workspace_rel = prefs.last_workspace_dir.and_then(|ws| {
            path_eq_or_strip_prefix(Path::new(&ws), old_base).map(|rel| (ws, rel))
        });
        PreRenameRecentMatches {
            recent_rels,
            workspace_rel,
        }
    }

    pub fn rewrite_recent_prefix_with_matches(
        &self,
        app: &AppHandle,
        old_base: &Path,
        new_base: &Path,
        promote_active: Option<&Path>,
        pre_matches: Option<&PreRenameRecentMatches>,
    ) -> Result<Vec<String>, String> {
        self.mutate_strict(app, |prefs| {
            let mut updated = Vec::with_capacity(prefs.recent_files.len() + 1);
            if let Some(active) = promote_active {
                let entry = fs::canonicalize(active)
                    .unwrap_or_else(|_| active.to_path_buf())
                    .to_string_lossy()
                    .to_string();
                updated.push(entry);
            }
            for raw in prefs.recent_files.drain(..) {
                let matched_rel = pre_matches
                    .and_then(|m| m.recent_rels.get(&raw).cloned())
                    .or_else(|| path_eq_or_strip_prefix(Path::new(&raw), old_base));
                let mapped = if let Some(rel) = matched_rel {
                    if rel.as_os_str().is_empty() {
                        new_base.to_string_lossy().to_string()
                    } else {
                        new_base.join(rel).to_string_lossy().to_string()
                    }
                } else {
                    raw
                };
                if !updated.contains(&mapped) {
                    updated.push(mapped);
                }
            }
            updated.truncate(MAX_RECENT_FILES);
            prefs.recent_files = updated.clone();
            if let Some(ref ws) = prefs.last_workspace_dir {
                let matched_ws_rel = pre_matches
                    .and_then(|m| {
                        m.workspace_rel
                            .as_ref()
                            .and_then(|(s, rel)| (s == ws).then(|| rel.clone()))
                    })
                    .or_else(|| path_eq_or_strip_prefix(Path::new(ws), old_base));
                if let Some(rel) = matched_ws_rel {
                    prefs.last_workspace_dir = Some(if rel.as_os_str().is_empty() {
                        new_base.to_string_lossy().to_string()
                    } else {
                        new_base.join(rel).to_string_lossy().to_string()
                    });
                }
            }
            (true, updated)
        })
        .map(|list| {
            crate::menu::sync_macos_recent_menu(app, &list);
            list
        })
    }

    pub fn remove_recent_under_with_matches(
        &self,
        app: &AppHandle,
        target_base: &Path,
        only_if_missing: bool,
        pre_matches: Option<&PreRenameRecentMatches>,
    ) -> Result<Vec<String>, String> {
        self.mutate_strict(app, |prefs| {
            prefs.recent_files.retain(|raw| {
                let pb = Path::new(raw);
                let matched = pre_matches
                    .map(|m| m.recent_rels.contains_key(raw))
                    .unwrap_or(false)
                    || path_eq_or_strip_prefix(pb, target_base).is_some();
                if !matched {
                    true
                } else if only_if_missing {
                    !matches!(
                        fs::symlink_metadata(pb),
                        Err(ref e) if e.kind() == std::io::ErrorKind::NotFound
                    )
                } else {
                    false
                }
            });
            let out = prefs.recent_files.clone();
            if let Some(ref ws) = prefs.last_workspace_dir {
                let pb = Path::new(ws);
                let matched = pre_matches
                    .and_then(|m| m.workspace_rel.as_ref())
                    .map(|(s, _)| s == ws)
                    .unwrap_or(false)
                    || path_eq_or_strip_prefix(pb, target_base).is_some();
                if matched {
                    let should_clear = if only_if_missing {
                        matches!(
                            fs::symlink_metadata(pb),
                            Err(ref e) if e.kind() == std::io::ErrorKind::NotFound
                        )
                    } else {
                        true
                    };
                    if should_clear {
                        prefs.last_workspace_dir = None;
                    }
                }
            }
            (true, out)
        })
        .map(|list| {
            crate::menu::sync_macos_recent_menu(app, &list);
            list
        })
    }

    pub fn clear_recent(&self, app: &AppHandle) -> Result<Vec<String>, String> {
        self.mutate_strict(app, |prefs| {
            let had_any = !prefs.recent_files.is_empty();
            prefs.recent_files.clear();
            (had_any, Vec::new())
        })
        .map(|list| {
            crate::menu::sync_macos_recent_menu(app, &list);
            list
        })
    }

    pub fn save_theme(&self, app: &AppHandle, theme: &str) {
        let next = theme.to_string();
        let _ = self.mutate_strict(app, |prefs| {
            if prefs.theme == next {
                return (false, ());
            }
            prefs.theme = next;
            (true, ())
        });
    }

    pub fn save_ui_state(
        &self,
        app: &AppHandle,
        sidebar_open: bool,
        sidebar_width: u32,
        folder_panel_open: bool,
        folder_panel_width: u32,
        auto_save: bool,
        zoom_percent: u32,
    ) {
        let sw = sidebar_width.clamp(150, 460);
        let fw = folder_panel_width.clamp(150, 440);
        let zp = zoom_percent.clamp(80, 160);
        let _ = self.mutate_strict(app, |prefs| {
            let changed = prefs.sidebar_open != sidebar_open
                || prefs.sidebar_width != sw
                || prefs.folder_panel_open != folder_panel_open
                || prefs.folder_panel_width != fw
                || prefs.auto_save != auto_save
                || prefs.zoom_percent != zp;
            if !changed {
                return (false, ());
            }
            prefs.sidebar_open = sidebar_open;
            prefs.sidebar_width = sw;
            prefs.folder_panel_open = folder_panel_open;
            prefs.folder_panel_width = fw;
            prefs.auto_save = auto_save;
            prefs.zoom_percent = zp;
            (true, ())
        });
    }

    pub fn get_last_workspace_dir(&self, app: &AppHandle) -> Option<String> {
        let Ok(_g) = self.lock.lock() else {
            return None;
        };
        let Ok(prefs_path) = resolve_prefs_file(app) else {
            return None;
        };
        Self::read_unlocked(&prefs_path).last_workspace_dir
    }

    pub fn save_last_workspace_dir(&self, app: &AppHandle, dir_path: &Path) -> Result<(), String> {
        let canonical = fs::canonicalize(dir_path)
            .map_err(|e| format!("规范化工作区路径失败: {e}"))?;
        if !canonical.is_dir() {
            return Err("目标路径不是有效目录".to_string());
        }
        let next = Some(canonical.to_string_lossy().to_string());
        self.mutate_strict(app, |prefs| {
            if prefs.last_workspace_dir == next {
                return (false, ());
            }
            prefs.last_workspace_dir = next;
            (true, ())
        })
    }

    pub fn clear_last_workspace_dir(&self, app: &AppHandle) {
        let _ = self.mutate_strict(app, |prefs| {
            if prefs.last_workspace_dir.is_some() {
                prefs.last_workspace_dir = None;
                (true, ())
            } else {
                (false, ())
            }
        });
    }

    pub fn is_exact_authorized_recent(&self, app: &AppHandle, canonical_str: &str) -> bool {
        let Ok(_g) = self.lock.lock() else {
            return false;
        };
        let Ok(prefs_path) = resolve_prefs_file(app) else {
            return false;
        };
        let prefs = Self::read_unlocked(&prefs_path);
        // Compare directly against the persisted canonical string (never re-canonicalize stored entries).
        prefs.recent_files.iter().any(|stored| {
            stored == canonical_str
                || path_eq_or_strip_prefix(Path::new(stored), Path::new(canonical_str))
                    .map(|rel| rel.as_os_str().is_empty())
                    .unwrap_or(false)
        })
    }
}

/// Token-aware CSS sanitizer shared across custom theme loading and standalone HTML export:
/// - Strips `/* ... */` comments across lines;
/// - Rejects unquoted CSS identifier backslash escapes (`@\69 mport`, `u\72 l`) that obfuscate rules;
/// - Strips multiline/inline `@import` rules without dropping neighboring rules on the same line;
/// - Rewrites every `url(...)` token across lines, allowing ONLY offline `data:font/`, `data:image/`, or `#` fragment URLs;
/// - Neutralizes any case-insensitive `</style` tag breakout.
const MAX_CUSTOM_THEME_CSS_BYTES: u64 = 512 * 1024;

pub fn sanitize_custom_theme_css(raw: &str) -> Result<String, String> {
    let without_comments = strip_css_comments(raw);
    if has_unquoted_backslash(&without_comments) {
        return Err("拒绝包含非引号转义序列的自定义 CSS 主题".to_string());
    }
    let filtered = filter_css_imports_and_urls(&without_comments);
    Ok(neutralize_style_close(&filtered))
}

pub fn sanitize_export_stylesheet(raw: &str) -> String {
    let without_comments = strip_css_comments(raw);
    if has_unquoted_backslash(&without_comments) {
        return "/* css-escape-blocked */".to_string();
    }
    let filtered = filter_css_imports_and_urls(&without_comments);
    neutralize_style_close(&filtered)
}

fn strip_css_comments(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let mut quote: u8 = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == b'\\' && i + 1 < bytes.len() {
                out.push('\\');
                i += 1;
                if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
                    out.push('\r');
                    out.push('\n');
                    i += 2;
                } else {
                    let next_ch = input[i..].chars().next().unwrap();
                    out.push(next_ch);
                    i += next_ch.len_utf8();
                }
                continue;
            }
            if b == quote || b == b'\n' || b == b'\r' || b == b'\x0c' {
                quote = 0;
            }
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        if b == b'\'' || b == b'"' {
            quote = b;
            out.push(b as char);
            i += 1;
            continue;
        }
        if b == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            out.push(' ');
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn has_unquoted_backslash(input: &str) -> bool {
    let bytes = input.as_bytes();
    let mut i = 0;
    let mut quote: u8 = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == b'\\' {
                if bytes.get(i + 1) == Some(&b'\r') && bytes.get(i + 2) == Some(&b'\n') {
                    i += 3;
                } else {
                    i = (i + 2).min(bytes.len());
                }
                continue;
            }
            if b == quote || b == b'\n' || b == b'\r' || b == b'\x0c' {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if b == b'\'' || b == b'"' {
            quote = b;
            i += 1;
            continue;
        }
        if b == b'\\' {
            return true;
        }
        i += 1;
    }
    false
}

fn is_safe_inline_css_url(raw_inner: &str) -> bool {
    let trimmed = raw_inner.trim();
    let unquoted = if (trimmed.starts_with('"') && trimmed.ends_with('"') && trimmed.len() >= 2)
        || (trimmed.starts_with('\'') && trimmed.ends_with('\'') && trimmed.len() >= 2)
    {
        trimmed[1..trimmed.len() - 1].trim()
    } else {
        trimmed
    };
    if unquoted.is_empty()
        || unquoted.contains('\\')
        || unquoted.contains('"')
        || unquoted.contains('\'')
        || unquoted.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return false;
    }
    if unquoted.starts_with('#') {
        return true;
    }
    let lower = unquoted.to_ascii_lowercase();
    if lower.starts_with("data:font/")
        || lower.starts_with("data:application/font")
        || lower.starts_with("data:application/x-font")
    {
        return true;
    }
    for prefix in [
        "data:image/png",
        "data:image/jpeg",
        "data:image/jpg",
        "data:image/gif",
        "data:image/webp",
        "data:image/avif",
    ] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            if rest.starts_with(';') || rest.starts_with(',') {
                return true;
            }
        }
    }
    false
}

fn filter_css_imports_and_urls(input: &str) -> String {
    let mut cur = filter_css_imports_and_urls_once(input);
    for _ in 0..3 {
        let next = filter_css_imports_and_urls_once(&cur);
        if next == cur {
            break;
        }
        cur = next;
    }
    cur
}

fn filter_css_imports_and_urls_once(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;
    let mut quote: u8 = 0;

    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == b'\\' && i + 1 < bytes.len() {
                out.push('\\');
                i += 1;
                if bytes[i] == b'\r' && bytes.get(i + 1) == Some(&b'\n') {
                    out.push('\r');
                    out.push('\n');
                    i += 2;
                } else {
                    let next_ch = input[i..].chars().next().unwrap();
                    out.push(next_ch);
                    i += next_ch.len_utf8();
                }
                continue;
            }
            if b == quote || b == b'\n' || b == b'\r' || b == b'\x0c' {
                quote = 0;
            }
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }

        if b == b'\'' || b == b'"' {
            quote = b;
            out.push(b as char);
            i += 1;
            continue;
        }

        // Strip @import ... ; (or @import ... { ... }) using pure &[u8] ASCII checks (never slices mid-UTF8 char!)
        if b == b'@' && bytes.len() - i >= 7 && bytes[i..i + 7].eq_ignore_ascii_case(b"@import") {
            let after = bytes.get(i + 7).copied().unwrap_or(b' ');
            if !after.is_ascii_alphanumeric() && after != b'-' && after != b'_' {
                i += 7;
                let mut inner_q: u8 = 0;
                let mut brace_depth = 0usize;
                while i < bytes.len() {
                    let c = bytes[i];
                    if inner_q != 0 {
                        if c == b'\\' {
                            if bytes.get(i + 1) == Some(&b'\r') && bytes.get(i + 2) == Some(&b'\n')
                            {
                                i += 3;
                            } else {
                                i = (i + 2).min(bytes.len());
                            }
                            continue;
                        }
                        if c == inner_q || c == b'\n' || c == b'\r' || c == b'\x0c' {
                            inner_q = 0;
                        }
                        i += 1;
                        continue;
                    }
                    if c == b'\'' || c == b'"' {
                        inner_q = c;
                        i += 1;
                        continue;
                    }
                    if c == b'{' {
                        brace_depth += 1;
                    } else if c == b'}' {
                        if brace_depth <= 1 {
                            i += 1;
                            break;
                        }
                        brace_depth -= 1;
                    } else if c == b';' && brace_depth == 0 {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                out.push(' ');
                continue;
            }
        }

        // Neutralize image-set(...) and -webkit-image-set(...) which can carry bare external string URLs without url()
        let image_set_len = if bytes.len() - i >= 10
            && bytes[i..i + 9].eq_ignore_ascii_case(b"image-set")
            && (i == 0 || {
                let p = bytes[i - 1];
                !p.is_ascii_alphanumeric() && p != b'-' && p != b'_'
            })
        {
            Some(9usize)
        } else if bytes.len() - i >= 18
            && bytes[i..i + 17].eq_ignore_ascii_case(b"-webkit-image-set")
            && (i == 0 || {
                let p = bytes[i - 1];
                !p.is_ascii_alphanumeric() && p != b'-' && p != b'_'
            })
        {
            Some(17usize)
        } else {
            None
        };

        if let Some(kw_len) = image_set_len {
            let mut j = i + kw_len;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'(' {
                let mut k = j + 1;
                let mut depth = 1usize;
                let mut uq: u8 = 0;
                while k < bytes.len() && depth > 0 {
                    let c = bytes[k];
                    if uq != 0 {
                        if c == b'\\' {
                            if bytes.get(k + 1) == Some(&b'\r') && bytes.get(k + 2) == Some(&b'\n')
                            {
                                k += 3;
                            } else {
                                k = (k + 2).min(bytes.len());
                            }
                            continue;
                        }
                        if c == uq || c == b'\n' || c == b'\r' || c == b'\x0c' {
                            uq = 0;
                        }
                        k += 1;
                        continue;
                    }
                    if c == b'\'' || c == b'"' {
                        uq = c;
                    } else if c == b'(' {
                        depth += 1;
                    } else if c == b')' {
                        depth -= 1;
                    }
                    k += 1;
                }
                out.push_str("none");
                i = k.min(bytes.len());
                continue;
            }
        }

        // Inspect url(...) tokens across lines using pure &[u8] ASCII checks
        if (b == b'u' || b == b'U') && bytes.len() - i >= 4 {
            let prev_ok = i == 0 || {
                let p = bytes[i - 1];
                !p.is_ascii_alphanumeric() && p != b'-' && p != b'_'
            };
            if prev_ok && bytes[i..i + 3].eq_ignore_ascii_case(b"url") {
                let mut j = i + 3;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b'(' {
                    let arg_start = j + 1;
                    let mut k = arg_start;
                    let mut uq: u8 = 0;
                    while k < bytes.len() {
                        let c = bytes[k];
                        if uq != 0 {
                            if c == b'\\' {
                                if bytes.get(k + 1) == Some(&b'\r')
                                    && bytes.get(k + 2) == Some(&b'\n')
                                {
                                    k += 3;
                                } else {
                                    k = (k + 2).min(bytes.len());
                                }
                                continue;
                            }
                            if c == uq || c == b'\n' || c == b'\r' || c == b'\x0c' {
                                uq = 0;
                            }
                            k += 1;
                            continue;
                        }
                        if c == b'\'' || c == b'"' {
                            uq = c;
                            k += 1;
                            continue;
                        }
                        if c == b')' {
                            break;
                        }
                        k += 1;
                    }
                    let raw_inner = &input[arg_start..k.min(bytes.len())];
                    if k < bytes.len() && is_safe_inline_css_url(raw_inner) {
                        out.push_str(&input[i..=k]);
                    } else {
                        out.push_str("url(\"about:blank\")");
                    }
                    i = (k + 1).min(bytes.len());
                    continue;
                }
            }
        }

        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }

    out
}

fn neutralize_style_close(raw: &str) -> String {
    let mut safe = String::with_capacity(raw.len());
    let lower = raw.to_ascii_lowercase();
    let mut cursor = 0;
    while let Some(rel_idx) = lower[cursor..].find("</style") {
        let abs_idx = cursor + rel_idx;
        safe.push_str(&raw[cursor..abs_idx]);
        safe.push_str("/* style-close-blocked */");
        cursor = abs_idx + "</style".len();
    }
    safe.push_str(&raw[cursor..]);
    safe
}

pub fn validate_plain_css_filename(file_name: &str) -> bool {
    !file_name.is_empty()
        && file_name.len() <= 128
        && file_name.to_ascii_lowercase().ends_with(".css")
        && validate_single_normal_filename(file_name).is_ok()
}

#[tauri::command]
pub fn load_user_preferences(
    app: AppHandle,
    prefs_mgr: State<'_, PrefsManager>,
) -> UserPreferences {
    prefs_mgr.load(&app)
}

#[tauri::command]
pub fn persist_theme_preference(
    app: AppHandle,
    theme: String,
    prefs_mgr: State<'_, PrefsManager>,
) {
    prefs_mgr.save_theme(&app, &theme);
}

#[tauri::command]
pub fn persist_ui_preferences(
    app: AppHandle,
    sidebar_open: bool,
    sidebar_width: u32,
    folder_panel_open: bool,
    folder_panel_width: u32,
    auto_save: bool,
    zoom_percent: u32,
    prefs_mgr: State<'_, PrefsManager>,
) {
    prefs_mgr.save_ui_state(
        &app,
        sidebar_open,
        sidebar_width,
        folder_panel_open,
        folder_panel_width,
        auto_save,
        zoom_percent,
    );
}

#[tauri::command]
pub fn clear_recent_files(
    app: AppHandle,
    prefs_mgr: State<'_, PrefsManager>,
) -> Result<Vec<String>, String> {
    prefs_mgr.clear_recent(&app)
}

#[tauri::command]
pub async fn open_recent_document(
    app: AppHandle,
    window: Window,
    path: String,
    next_session_id: u64,
) -> Result<DocumentPayload, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let lifecycle = app.state::<WindowLifecycleRegistry>();
        let prefs_mgr = app.state::<PrefsManager>();
        let license_mgr = app.state::<LicenseManager>();

        license_mgr.ensure_allowed(&app)?;
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        if !lifecycle.is_newer_session(&window_label, next_session_id) {
            return Err("过期的文档打开请求已忽略".to_string());
        }

        if !prefs_mgr.is_exact_authorized_recent(&app, &path) {
            return Err("路径不在最近文件白名单中，请通过打开对话框重新授权".to_string());
        }

        match fs::symlink_metadata(&path) {
            Ok(sym_meta) => {
                if sym_meta.file_type().is_symlink() {
                    prefs_mgr.remove_recent(&app, &path);
                    return Err("原文档位置已变为符号链接，请通过打开对话框重新授权".to_string());
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                prefs_mgr.remove_recent(&app, &path);
                return Err("该文件已被移动或删除，已从最近打开列表中移除".to_string());
            }
            Err(e) => {
                return Err(format!("暂时无法访问该文件: {e}"));
            }
        }

        let canonical_target = match fs::canonicalize(&path) {
            Ok(p) => p,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                prefs_mgr.remove_recent(&app, &path);
                return Err("该文件已被移动或删除，已从最近打开列表中移除".to_string());
            }
            Err(e) => return Err(format!("暂时无法解析该文件路径: {e}")),
        };
        if !canonical_target.is_file() {
            prefs_mgr.remove_recent(&app, &path);
            return Err("目标不是有效文件，已从最近打开列表中移除".to_string());
        }
        let canonical_str = canonical_target.to_string_lossy().to_string();
        if !prefs_mgr.is_exact_authorized_recent(&app, &canonical_str) {
            return Err("路径目标已变更或不在最近文件白名单中，请通过打开对话框重新授权".to_string());
        }

        let doc = load_document_internal(&window_label, &canonical_target, &asset_registry, false)?;
        lifecycle.reset_for_new_session(&window_label, next_session_id);
        prefs_mgr.record_recent_best_effort(&app, &canonical_target);
        Ok(doc)
    })
    .await
    .map_err(|e| format!("打开最近文档后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn list_custom_themes(app: AppHandle) -> Result<Vec<CustomThemeItem>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let themes_dir = resolve_themes_dir(&app)?;
        let mut out = Vec::new();
        let entries = fs::read_dir(&themes_dir).map_err(|e| format!("读取主题目录失败: {e}"))?;
        for entry in entries.flatten() {
            let file_name = entry.file_name().to_string_lossy().to_string();
            if !validate_plain_css_filename(&file_name) {
                continue;
            }
            let Ok(canonical_item) = fs::canonicalize(entry.path()) else {
                continue;
            };
            if !canonical_item.starts_with(&themes_dir) || !canonical_item.is_file() {
                continue;
            }
            let stem = file_name[..file_name.len() - 4].to_string();
            out.push(CustomThemeItem {
                id: format!("custom:{file_name}"),
                label: stem,
                file_name,
            });
        }
        out.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()));
        Ok(out)
    })
    .await
    .map_err(|e| format!("读取自定义主题列表后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn read_custom_theme_css(app: AppHandle, file_name: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !validate_plain_css_filename(&file_name) {
            return Err("非法的自定义主题文件名".to_string());
        }
        let themes_dir = resolve_themes_dir(&app)?;
        let canonical_target = fs::canonicalize(themes_dir.join(&file_name))
            .map_err(|_| "自定义主题文件不存在".to_string())?;
        if !canonical_target.starts_with(&themes_dir) || !canonical_target.is_file() {
            return Err("拒绝读取主题目录之外的文件".to_string());
        }
        let (raw_bytes, _) = crate::commands::fs_atomic::read_file_nofollow_bounded(
            &canonical_target,
            MAX_CUSTOM_THEME_CSS_BYTES,
            "自定义主题 CSS",
        )?;
        let raw = String::from_utf8(raw_bytes)
            .map_err(|_| "自定义主题 CSS 必须为有效的 UTF-8 编码".to_string())?;
        sanitize_custom_theme_css(&raw)
    })
    .await
    .map_err(|e| format!("读取自定义主题 CSS 后台任务异常: {e}"))?
}

#[tauri::command]
pub fn get_themes_folder_path(app: AppHandle) -> Result<String, String> {
    let dir = resolve_themes_dir(&app)?;
    #[cfg(target_os = "windows")]
    return Ok(crate::commands::fs_atomic::strip_windows_verbatim_prefix(&dir));
    #[cfg(not(target_os = "windows"))]
    Ok(dir.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_multiline_minified_css_cjk_selectors_and_image_set() {
        let css = "@import\n  url('https://evil.example/a.css');.u标题,.@中{color:#111;background:url(\n https://evil.example/p.png\n);background-image:image-set(\"https://evil.example/2x.png\" 2x);font-src:url(\"data:font/woff2;base64,AAAA//8=\")}</STYLE><script>";
        let cleaned = sanitize_custom_theme_css(css).unwrap();
        assert!(cleaned.contains(".u标题"));
        assert!(cleaned.contains("data:font/woff2;base64,AAAA//8="));
        assert!(!cleaned.contains("https://evil.example"));
        assert!(!cleaned.to_ascii_lowercase().contains("@import"));
        assert!(!cleaned.to_ascii_lowercase().contains("image-set"));
        assert!(!cleaned.to_ascii_lowercase().contains("</style"));

        // Rejects CSS backslash identifier escape obfuscation
        assert!(sanitize_custom_theme_css("@\\69 mport 'https://evil.example/x.css';").is_err());

        // Blocks bad-string-token newline desync, single-pass @import reconstruction, SVG data URI, and export escapes
        let bad_str = ".a{content:\"\n}\nbody{background:url(https://evil.example/exfil.png);}";
        let clean_bad_str = sanitize_custom_theme_css(bad_str).unwrap();
        assert!(!clean_bad_str.contains("https://evil.example"));

        let recon = "u@import \"\";rl(https://evil.example/p.png);@im@import \"\";port \"https://evil.example/c.css\";";
        let clean_recon = sanitize_custom_theme_css(recon).unwrap();
        assert!(!clean_recon.contains("url("));
        assert!(!clean_recon.to_ascii_lowercase().contains("@import"));

        let svg_url = "body{background:url(\"data:image/svg+xml,<svg/>\");color:red;}";
        let clean_svg = sanitize_custom_theme_css(svg_url).unwrap();
        assert!(!clean_svg.contains("svg+xml"));

        let export_esc = sanitize_export_stylesheet("body{background:u\\72 l(https://evil.example/a.png);}");
        assert!(!export_esc.contains("https://evil.example"));
    }

    #[test]
    fn deserializes_preferences_with_safe_folder_panel_defaults() {
        let prefs: UserPreferences = serde_json::from_str("{}").unwrap();
        assert_eq!(prefs.last_workspace_dir, None);
        assert!(!prefs.folder_panel_open);
        assert_eq!(prefs.folder_panel_width, 248);
        assert_eq!(prefs.sidebar_width, 256);
    }
}
