use crate::commands::fs_atomic::{
    is_permanently_invalid_restorable_file, load_verified_handle_document_bounded,
    open_file_nofollow, write_private_bytes_atomic, SingleWindowSaveLock, MAX_EXTERNAL_DOC_BYTES,
};
use crate::commands::prefs::resolve_canonical_config_dir;
use crate::license::LicenseManager;
use crate::protocol::mdasset::{MdAssetRegistry, VerifiedNodeId};
use crate::window_setup::WindowLifecycleRegistry;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, Window};

pub const SESSION_SCHEMA_VERSION: u32 = 1;
pub const MAX_SESSION_TABS: usize = 32;
pub const MAX_SESSION_JSON_BYTES: u64 = 256 * 1024;
pub const MAX_SINGLE_DRAFT_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_TOTAL_DRAFT_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_RESTORE_BASELINE_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_RESTORE_TOTAL_PAYLOAD_BYTES: usize = 48 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PreserveReason {
    CorruptManifest,
    RestoreSkipped,
}

#[derive(Default)]
enum LockOwnership {
    #[default]
    Uninitialized,
    Owned(fs::File),
    /// Holds the exclusive OS lock while refusing overwrites/GC to protect unread or corrupt disk state.
    ReadOnlyPreserved {
        _file: fs::File,
        reason: PreserveReason,
    },
    Unowned,
}

pub struct SessionManager {
    lock: Mutex<LockOwnership>,
    clean_boot_marked: AtomicBool,
    preserved_entries: Mutex<Vec<StoredSessionEntry>>,
    committed_drafts: Mutex<HashMap<String, (String, u64)>>,
}

impl Default for SessionManager {
    fn default() -> Self {
        Self {
            lock: Mutex::new(LockOwnership::default()),
            clean_boot_marked: AtomicBool::new(true),
            preserved_entries: Mutex::new(Vec::new()),
            committed_drafts: Mutex::new(HashMap::new()),
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedViewState {
    pub mode: String,
    pub cursor_line: u32,
    pub cursor_col: u32,
    pub pm_pos: Option<u32>,
    pub scroll_top: f64,
    pub scroll_ratio: f64,
}

impl PersistedViewState {
    fn sanitized(&self, force_source: bool) -> Self {
        let mode = if force_source || self.mode == "source" {
            "source".to_string()
        } else {
            "rich".to_string()
        };
        let scroll_top = if self.scroll_top.is_finite() && self.scroll_top >= 0.0 {
            self.scroll_top
        } else {
            0.0
        };
        let scroll_ratio = if self.scroll_ratio.is_finite() {
            self.scroll_ratio.clamp(0.0, 1.0)
        } else {
            0.0
        };
        Self {
            mode,
            cursor_line: self.cursor_line.max(1),
            cursor_col: self.cursor_col,
            pm_pos: self.pm_pos,
            scroll_top,
            scroll_ratio,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StoredSessionEntry {
    pub entry_id: String,
    pub path: Option<String>,
    pub untitled_index: u32,
    #[serde(default)]
    pub orphan_file_name: Option<String>,
    pub draft_id: Option<String>,
    #[serde(default)]
    pub draft_revision: Option<u64>,
    pub base_mtime_ms: Option<u64>,
    pub eol: String,
    pub has_bom: bool,
    pub view: PersistedViewState,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StoredSessionManifest {
    pub version: u32,
    #[serde(default)]
    pub unclean_run: bool,
    pub active_entry_id: Option<String>,
    pub entries: Vec<StoredSessionEntry>,
    #[serde(default)]
    pub preserved_entries: Vec<StoredSessionEntry>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum DraftSyncAction {
    Clean,
    #[serde(rename_all = "camelCase")]
    Keep {
        expected_draft_id: String,
        revision: u64,
    },
    #[serde(rename_all = "camelCase")]
    Upsert {
        revision: u64,
        content: String,
    },
    DropOverQuotaOrDiscarded,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistSessionTabInput {
    pub entry_id: String,
    pub doc_token: Option<String>,
    pub untitled_index: u32,
    pub orphan_file_name: Option<String>,
    pub is_dirty: bool,
    pub base_mtime_ms: Option<u64>,
    pub eol: String,
    pub has_bom: bool,
    pub view: PersistedViewState,
    pub draft_action: DraftSyncAction,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistedDraftAck {
    pub entry_id: String,
    pub draft_id: String,
    pub revision: u64,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PersistSessionResult {
    pub session_owned: bool,
    pub all_dirty_persisted: bool,
    pub persisted_drafts: Vec<PersistedDraftAck>,
    pub missing_entry_ids: Vec<String>,
    pub over_quota_entry_ids: Vec<String>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RestoredTabPayload {
    pub entry_id: String,
    pub path: Option<String>,
    pub dir_path: Option<String>,
    pub workspace_root: Option<String>,
    pub doc_token: Option<String>,
    pub untitled_index: u32,
    pub orphan_file_name: Option<String>,
    pub draft_id: Option<String>,
    pub draft_revision: u64,
    pub raw_baseline: String,
    pub current_markdown: String,
    pub eol: String,
    pub has_bom: bool,
    pub mtime_ms: Option<u64>,
    pub disk_mtime_ms: Option<u64>,
    pub is_dirty: bool,
    pub byte_len: usize,
    pub line_count: usize,
    pub view: PersistedViewState,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RestoreSessionPayload {
    pub session_owned: bool,
    pub restore_status: &'static str,
    pub forced_safe_source_mode: bool,
    pub tabs: Vec<RestoredTabPayload>,
    pub active_entry_id: Option<String>,
    pub downgraded_missing_files: Vec<String>,
}

impl RestoreSessionPayload {
    fn empty(session_owned: bool, restore_status: &'static str) -> Self {
        Self {
            session_owned,
            restore_status,
            forced_safe_source_mode: false,
            tabs: Vec::new(),
            active_entry_id: None,
            downgraded_missing_files: Vec::new(),
        }
    }
}

fn is_valid_session_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= 64
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn normalize_eol(raw: &str) -> String {
    if raw.eq_ignore_ascii_case("CRLF") {
        "CRLF".to_string()
    } else {
        "LF".to_string()
    }
}

fn sanitize_orphan_file_name(raw: Option<&str>) -> Option<String> {
    let candidate = raw?.trim();
    if candidate.is_empty()
        || candidate.len() > 128
        || candidate == "."
        || candidate == ".."
        || candidate.contains('/')
        || candidate.contains('\\')
        || candidate.chars().any(|c| c.is_control())
    {
        return None;
    }
    Some(candidate.to_string())
}

fn extract_safe_basename(raw_path: &str) -> Option<String> {
    let file_name = Path::new(raw_path).file_name()?.to_str()?;
    sanitize_orphan_file_name(Some(file_name))
}

fn ensure_verified_subdir(canonical_parent: &Path, child_name: &str) -> Result<PathBuf, String> {
    let candidate = canonical_parent.join(child_name);
    if let Ok(sym_meta) = fs::symlink_metadata(&candidate) {
        if sym_meta.file_type().is_symlink() {
            return Err(format!("拒绝使用符号链接作为会话目录: {child_name}"));
        }
    }
    fs::create_dir_all(&candidate).map_err(|e| format!("创建会话目录失败 ({child_name}): {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&candidate, fs::Permissions::from_mode(0o700));
    }
    let canonical = fs::canonicalize(&candidate)
        .map_err(|e| format!("规范化会话目录失败 ({child_name}): {e}"))?;
    if !canonical.starts_with(canonical_parent) {
        return Err(format!("会话目录越出配置根目录: {child_name}"));
    }
    Ok(canonical)
}

fn resolve_session_dirs(canonical_config: &Path) -> Result<(PathBuf, PathBuf), String> {
    let session_dir = ensure_verified_subdir(canonical_config, "session")?;
    let drafts_dir = ensure_verified_subdir(&session_dir, "drafts")?;
    Ok((session_dir, drafts_dir))
}

fn try_open_exclusive_lock_file(lock_path: &Path) -> Result<Option<fs::File>, String> {
    if let Ok(sym_meta) = fs::symlink_metadata(lock_path) {
        if sym_meta.file_type().is_symlink() {
            return Err("拒绝使用符号链接作为会话锁文件".to_string());
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;

        extern "C" {
            fn flock(fd: std::ffi::c_int, operation: std::ffi::c_int) -> std::ffi::c_int;
        }
        const LOCK_EX: std::ffi::c_int = 2;
        const LOCK_NB: std::ffi::c_int = 4;

        let mut opts = OpenOptions::new();
        opts.create(true).read(true).write(true).mode(0o600);
        let file = opts
            .open(lock_path)
            .map_err(|e| format!("打开会话锁文件失败: {e}"))?;
        let rc = unsafe { flock(file.as_raw_fd(), LOCK_EX | LOCK_NB) };
        if rc == 0 {
            return Ok(Some(file));
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::WouldBlock
            || matches!(err.raw_os_error(), Some(11 | 35))
        {
            return Ok(None);
        }
        Err(format!("获取会话排他锁失败: {err}"))
    }

    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;

        let mut opts = OpenOptions::new();
        opts.create(true).read(true).write(true).share_mode(0);
        match opts.open(lock_path) {
            Ok(file) => Ok(Some(file)),
            Err(err) if matches!(err.raw_os_error(), Some(32 | 33)) => Ok(None),
            Err(err) => Err(format!("获取会话排他锁失败: {err}")),
        }
    }
}

fn ensure_lock_ownership(
    ownership: &mut LockOwnership,
    session_dir: &Path,
) -> Result<bool, String> {
    match ownership {
        LockOwnership::Owned(_) => Ok(true),
        LockOwnership::ReadOnlyPreserved { .. } | LockOwnership::Unowned => Ok(false),
        LockOwnership::Uninitialized => {
            let lock_path = session_dir.join("session.lock");
            match try_open_exclusive_lock_file(&lock_path)? {
                Some(file) => {
                    *ownership = LockOwnership::Owned(file);
                    Ok(true)
                }
                None => {
                    *ownership = LockOwnership::Unowned;
                    Ok(false)
                }
            }
        }
    }
}

fn mark_read_only_preserved(ownership: &mut LockOwnership, next_reason: PreserveReason) {
    let prev = std::mem::replace(ownership, LockOwnership::Unowned);
    *ownership = match prev {
        LockOwnership::Owned(file) | LockOwnership::ReadOnlyPreserved { _file: file, .. } => {
            LockOwnership::ReadOnlyPreserved {
                _file: file,
                reason: next_reason,
            }
        }
        other => other,
    };
}

fn non_owned_restore_status(ownership: &LockOwnership) -> &'static str {
    match ownership {
        LockOwnership::ReadOnlyPreserved {
            reason: PreserveReason::CorruptManifest,
            ..
        } => "corrupt",
        LockOwnership::ReadOnlyPreserved {
            reason: PreserveReason::RestoreSkipped,
            ..
        } => "skipped",
        _ => "unowned",
    }
}

fn is_atomic_tmp_file_name(name: &str) -> bool {
    name.starts_with('.') && name.contains(".typeveil-") && name.ends_with(".tmp")
}

fn gc_session_files(
    session_dir: &Path,
    drafts_dir: &Path,
    referenced_draft_ids: &HashSet<String>,
) {
    if let Ok(entries) = fs::read_dir(session_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if is_atomic_tmp_file_name(&name) {
                let _ = fs::remove_file(&path);
            }
        }
    }

    if let Ok(entries) = fs::read_dir(drafts_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if is_atomic_tmp_file_name(&name) {
                let _ = fs::remove_file(&path);
                continue;
            }
            let keep = name
                .strip_suffix(".md")
                .map(|stem| referenced_draft_ids.contains(stem))
                .unwrap_or(false);
            if !keep {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

fn cleanup_tmp_files_only(session_dir: &Path, drafts_dir: &Path) {
    for dir in [session_dir, drafts_dir] {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                let Ok(meta) = fs::symlink_metadata(&path) else {
                    continue;
                };
                if meta.file_type().is_symlink() || !meta.is_file() {
                    continue;
                }
                let name = entry.file_name().to_string_lossy().to_string();
                if is_atomic_tmp_file_name(&name) {
                    let _ = fs::remove_file(&path);
                }
            }
        }
    }
}

fn read_manifest_strict(manifest_path: &Path) -> Result<Option<StoredSessionManifest>, String> {
    match fs::symlink_metadata(manifest_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err("session.json 不是普通文件".to_string());
            }
            if meta.len() > MAX_SESSION_JSON_BYTES {
                return Err("session.json 超过大小上限".to_string());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("读取 session.json 元数据失败: {e}")),
    }

    let (mut file, _) = open_file_nofollow(manifest_path)?;
    let mut raw = Vec::new();
    (&mut file)
        .take(MAX_SESSION_JSON_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取 session.json 失败: {e}"))?;
    if raw.len() as u64 > MAX_SESSION_JSON_BYTES {
        return Err("session.json 超过大小上限".to_string());
    }
    let parsed: StoredSessionManifest =
        serde_json::from_slice(&raw).map_err(|e| format!("解析 session.json 失败: {e}"))?;
    if parsed.version != SESSION_SCHEMA_VERSION {
        return Err(format!("不支持的 session.json 版本: {}", parsed.version));
    }
    Ok(Some(parsed))
}

fn write_manifest_atomic(manifest_path: &Path, manifest: &StoredSessionManifest) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(manifest).map_err(|e| format!("序列化会话清单失败: {e}"))?;
    if bytes.len() as u64 > MAX_SESSION_JSON_BYTES {
        return Err("会话清单超出 256 KiB 体积上限".to_string());
    }
    write_private_bytes_atomic(manifest_path, &bytes)
}

fn read_verified_draft_file(drafts_dir: &Path, draft_id: &str) -> Result<String, String> {
    if !is_valid_session_id(draft_id) {
        return Err("非法的草稿 ID".to_string());
    }
    let draft_path = drafts_dir.join(format!("{draft_id}.md"));
    let (mut file, meta) = open_file_nofollow(&draft_path)?;
    if meta.len() > MAX_SINGLE_DRAFT_BYTES as u64 {
        return Err("草稿文件超出单文件大小上限".to_string());
    }
    let mut raw = Vec::with_capacity(meta.len() as usize);
    (&mut file)
        .take(MAX_SINGLE_DRAFT_BYTES as u64 + 1)
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取草稿文件失败: {e}"))?;
    if raw.len() > MAX_SINGLE_DRAFT_BYTES {
        return Err("草稿文件超出单文件大小上限".to_string());
    }
    String::from_utf8(raw).map_err(|_| "草稿文件不是有效的 UTF-8 文本".to_string())
}

struct ResolvedPersistCandidate {
    original_index: usize,
    entry_id: String,
    resolved_path: Option<String>,
    untitled_index: u32,
    orphan_file_name: Option<String>,
    is_dirty: bool,
    base_mtime_ms: Option<u64>,
    eol: String,
    has_bom: bool,
    view: PersistedViewState,
    draft_action: DraftSyncAction,
}

impl SessionManager {
    pub(crate) fn persist_session_in_dir(
        &self,
        canonical_config: &Path,
        window_label: &str,
        entries: Vec<PersistSessionTabInput>,
        active_entry_id: Option<String>,
        asset_registry: &MdAssetRegistry,
    ) -> Result<PersistSessionResult, String> {
        let any_input_dirty = entries.iter().any(|e| e.is_dirty);
        let mut guard = self
            .lock
            .lock()
            .map_err(|_| "会话存储互斥锁异常".to_string())?;
        let (session_dir, drafts_dir) = resolve_session_dirs(canonical_config)?;
        if !ensure_lock_ownership(&mut guard, &session_dir)? {
            return Ok(PersistSessionResult {
                session_owned: false,
                all_dirty_persisted: !any_input_dirty,
                persisted_drafts: Vec::new(),
                missing_entry_ids: Vec::new(),
                over_quota_entry_ids: Vec::new(),
            });
        }

        let mut all_dirty_persisted = true;
        let mut missing_entry_ids = Vec::new();
        let mut over_quota_entry_ids = Vec::new();
        let mut seen_entry_ids = HashSet::new();
        let mut seen_clean_paths = HashSet::new();
        let mut candidates: Vec<ResolvedPersistCandidate> = Vec::with_capacity(entries.len());

        for (idx, item) in entries.into_iter().enumerate() {
            if !is_valid_session_id(&item.entry_id) {
                if item.is_dirty {
                    all_dirty_persisted = false;
                }
                continue;
            }
            if !seen_entry_ids.insert(item.entry_id.clone()) {
                continue;
            }

            let mut orphan_file_name = sanitize_orphan_file_name(item.orphan_file_name.as_deref());
            let resolved_path = if let Some(ref tok) = item.doc_token {
                let authorized = asset_registry
                    .get_doc_scope_by_token(window_label, tok)
                    .and_then(|s| s.canonical_doc_path)
                    .map(|p| p.to_string_lossy().to_string());
                match authorized {
                    Some(p) => Some(p),
                    None => {
                        if !item.is_dirty {
                            continue;
                        }
                        None
                    }
                }
            } else {
                None
            };

            // Untouched clean Untitled tabs do not occupy session storage.
            if resolved_path.is_none() && !item.is_dirty {
                continue;
            }

            if let Some(ref p) = resolved_path {
                if !item.is_dirty && !seen_clean_paths.insert(p.clone()) {
                    continue;
                }
                orphan_file_name = None;
            }

            candidates.push(ResolvedPersistCandidate {
                original_index: idx,
                entry_id: item.entry_id,
                resolved_path,
                untitled_index: item.untitled_index.clamp(1, 9999),
                orphan_file_name,
                is_dirty: item.is_dirty,
                base_mtime_ms: item.base_mtime_ms,
                eol: normalize_eol(&item.eol),
                has_bom: item.has_bom,
                view: item.view.sanitized(false),
                draft_action: item.draft_action,
            });
        }

        let valid_active_id = active_entry_id.filter(|aid| {
            is_valid_session_id(aid) && candidates.iter().any(|c| &c.entry_id == aid)
        });

        let prev_committed: HashMap<String, (String, u64)> = self
            .committed_drafts
            .lock()
            .map(|m| m.clone())
            .unwrap_or_default();
        let fallback_prev_draft = |entry_id: &str| -> Option<(String, u64)> {
            let (prev_did, prev_rev) = prev_committed.get(entry_id)?;
            if !is_valid_session_id(prev_did) {
                return None;
            }
            let prev_path = drafts_dir.join(format!("{prev_did}.md"));
            open_file_nofollow(&prev_path)
                .ok()
                .map(|_| (prev_did.clone(), *prev_rev))
        };

        // Apply 32-tab ceiling with priority: Active > All Dirty (in order) > Most Recent Clean.
        // Any overflow dirty tab beyond 32 that already has a committed draft on disk preserves that backup.
        let mut overflow_preserved: Vec<StoredSessionEntry> = Vec::new();
        let selected: Vec<ResolvedPersistCandidate> = if candidates.len() <= MAX_SESSION_TABS {
            candidates
        } else {
            let mut chosen_indices = HashSet::with_capacity(MAX_SESSION_TABS);
            if let Some(ref aid) = valid_active_id {
                if let Some(pos) = candidates.iter().position(|c| &c.entry_id == aid) {
                    chosen_indices.insert(pos);
                }
            }
            for (pos, cand) in candidates.iter().enumerate() {
                if cand.is_dirty && !chosen_indices.contains(&pos) {
                    if chosen_indices.len() < MAX_SESSION_TABS {
                        chosen_indices.insert(pos);
                    } else {
                        all_dirty_persisted = false;
                        over_quota_entry_ids.push(cand.entry_id.clone());
                    }
                }
            }
            if chosen_indices.len() < MAX_SESSION_TABS {
                for (pos, cand) in candidates.iter().enumerate().rev() {
                    if !cand.is_dirty && !chosen_indices.contains(&pos) {
                        chosen_indices.insert(pos);
                        if chosen_indices.len() >= MAX_SESSION_TABS {
                            break;
                        }
                    }
                }
            }
            let mut kept = Vec::with_capacity(MAX_SESSION_TABS);
            for (pos, cand) in candidates.into_iter().enumerate() {
                if chosen_indices.contains(&pos) {
                    kept.push(cand);
                } else if cand.is_dirty {
                    if let Some((prev_did, prev_rev)) = fallback_prev_draft(&cand.entry_id) {
                        overflow_preserved.push(StoredSessionEntry {
                            entry_id: cand.entry_id,
                            path: cand.resolved_path,
                            untitled_index: cand.untitled_index,
                            orphan_file_name: cand.orphan_file_name,
                            draft_id: Some(prev_did),
                            draft_revision: Some(prev_rev),
                            base_mtime_ms: cand.base_mtime_ms,
                            eol: cand.eol,
                            has_bom: cand.has_bom,
                            view: cand.view,
                        });
                    }
                }
            }
            kept
        };

        // Allocate 32 MiB total draft budget with Active tab prioritized first, then tab order.
        let mut quota_order: Vec<usize> = (0..selected.len()).collect();
        quota_order.sort_by_key(|&i| {
            let is_act = valid_active_id.as_deref() == Some(selected[i].entry_id.as_str());
            (!is_act, selected[i].original_index)
        });

        let mut total_draft_bytes: usize = 0;
        let mut draft_assignments: HashMap<usize, Option<(String, u64)>> =
            HashMap::with_capacity(selected.len());
        let mut persisted_drafts = Vec::new();
        let mut newly_written_paths: Vec<PathBuf> = Vec::new();

        for idx in quota_order {
            let cand = &selected[idx];
            if !cand.is_dirty {
                draft_assignments.insert(idx, None);
                continue;
            }

            match &cand.draft_action {
                DraftSyncAction::Clean => {
                    draft_assignments.insert(idx, None);
                }
                DraftSyncAction::DropOverQuotaOrDiscarded => {
                    all_dirty_persisted = false;
                    if !over_quota_entry_ids.contains(&cand.entry_id) {
                        over_quota_entry_ids.push(cand.entry_id.clone());
                    }
                    // Preserve the last successfully committed draft on disk so a later crash
                    // does not wipe pre-over-quota edits; do NOT emit an ack for the new revision.
                    draft_assignments.insert(idx, fallback_prev_draft(&cand.entry_id));
                }
                DraftSyncAction::Keep {
                    expected_draft_id,
                    revision,
                } => {
                    let expected_prefix = format!("{}-r", cand.entry_id);
                    let valid_owner = is_valid_session_id(expected_draft_id)
                        && expected_draft_id.starts_with(&expected_prefix);
                    if !valid_owner {
                        all_dirty_persisted = false;
                        missing_entry_ids.push(cand.entry_id.clone());
                        draft_assignments.insert(idx, fallback_prev_draft(&cand.entry_id));
                        continue;
                    }
                    let draft_path = drafts_dir.join(format!("{expected_draft_id}.md"));
                    match open_file_nofollow(&draft_path) {
                        Ok((_f, meta)) => {
                            let len = meta.len();
                            if len > MAX_SINGLE_DRAFT_BYTES as u64
                                || total_draft_bytes.saturating_add(len as usize)
                                    > MAX_TOTAL_DRAFT_BYTES
                            {
                                all_dirty_persisted = false;
                                if !over_quota_entry_ids.contains(&cand.entry_id) {
                                    over_quota_entry_ids.push(cand.entry_id.clone());
                                }
                                draft_assignments.insert(idx, fallback_prev_draft(&cand.entry_id));
                            } else {
                                total_draft_bytes += len as usize;
                                persisted_drafts.push(PersistedDraftAck {
                                    entry_id: cand.entry_id.clone(),
                                    draft_id: expected_draft_id.clone(),
                                    revision: *revision,
                                });
                                draft_assignments
                                    .insert(idx, Some((expected_draft_id.clone(), *revision)));
                            }
                        }
                        Err(_) => {
                            all_dirty_persisted = false;
                            missing_entry_ids.push(cand.entry_id.clone());
                            draft_assignments.insert(idx, fallback_prev_draft(&cand.entry_id));
                        }
                    }
                }
                DraftSyncAction::Upsert { revision, content } => {
                    let len = content.len();
                    if len > MAX_SINGLE_DRAFT_BYTES
                        || total_draft_bytes.saturating_add(len) > MAX_TOTAL_DRAFT_BYTES
                    {
                        all_dirty_persisted = false;
                        if !over_quota_entry_ids.contains(&cand.entry_id) {
                            over_quota_entry_ids.push(cand.entry_id.clone());
                        }
                        draft_assignments.insert(idx, fallback_prev_draft(&cand.entry_id));
                        continue;
                    }
                    let next_draft_id = format!("{}-r{}", cand.entry_id, revision);
                    if !is_valid_session_id(&next_draft_id) {
                        all_dirty_persisted = false;
                        draft_assignments.insert(idx, fallback_prev_draft(&cand.entry_id));
                        continue;
                    }
                    let target_path = drafts_dir.join(format!("{next_draft_id}.md"));
                    let existed_before = fs::symlink_metadata(&target_path).is_ok();
                    if let Err(err) = write_private_bytes_atomic(&target_path, content.as_bytes()) {
                        eprintln!("[typeveil] write session draft failed ({next_draft_id}): {err}");
                        all_dirty_persisted = false;
                        draft_assignments.insert(idx, fallback_prev_draft(&cand.entry_id));
                        continue;
                    }
                    if !existed_before {
                        newly_written_paths.push(target_path);
                    }
                    total_draft_bytes += len;
                    persisted_drafts.push(PersistedDraftAck {
                        entry_id: cand.entry_id.clone(),
                        draft_id: next_draft_id.clone(),
                        revision: *revision,
                    });
                    draft_assignments.insert(idx, Some((next_draft_id, *revision)));
                }
            }
        }

        let mut stored_entries = Vec::with_capacity(selected.len());
        let mut referenced_draft_ids = HashSet::with_capacity(selected.len());
        for (idx, cand) in selected.into_iter().enumerate() {
            let assigned = draft_assignments.remove(&idx).flatten();
            // Do not store an unbacked Untitled entry if its draft failed/exceeded quota.
            if cand.resolved_path.is_none() && assigned.is_none() {
                continue;
            }
            let (draft_id, draft_revision) = match assigned {
                Some((did, rev)) => {
                    referenced_draft_ids.insert(did.clone());
                    (Some(did), Some(rev))
                }
                None => (None, None),
            };
            stored_entries.push(StoredSessionEntry {
                entry_id: cand.entry_id,
                path: cand.resolved_path,
                untitled_index: cand.untitled_index,
                orphan_file_name: cand.orphan_file_name,
                draft_id,
                draft_revision,
                base_mtime_ms: if draft_revision.is_some() {
                    cand.base_mtime_ms
                } else {
                    None
                },
                eol: cand.eol,
                has_bom: cand.has_bom,
                view: cand.view,
            });
        }

        let mut manifest_preserved = Vec::new();
        if let Ok(preserved) = self.preserved_entries.lock() {
            for extra in preserved.iter() {
                if stored_entries.iter().any(|e| e.entry_id == extra.entry_id) {
                    continue;
                }
                if let Some(ref did) = extra.draft_id {
                    referenced_draft_ids.insert(did.clone());
                }
                manifest_preserved.push(extra.clone());
            }
        }
        for extra in overflow_preserved {
            if stored_entries.iter().any(|e| e.entry_id == extra.entry_id)
                || manifest_preserved.iter().any(|e| e.entry_id == extra.entry_id)
            {
                continue;
            }
            if let Some(ref did) = extra.draft_id {
                referenced_draft_ids.insert(did.clone());
            }
            manifest_preserved.push(extra);
        }

        let final_active = valid_active_id
            .filter(|aid| stored_entries.iter().any(|e| &e.entry_id == aid))
            .or_else(|| stored_entries.last().map(|e| e.entry_id.clone()));

        let mut next_committed =
            HashMap::with_capacity(stored_entries.len() + manifest_preserved.len());
        for entry in stored_entries.iter().chain(manifest_preserved.iter()) {
            if let (Some(ref did), Some(rev)) = (&entry.draft_id, entry.draft_revision) {
                next_committed.insert(entry.entry_id.clone(), (did.clone(), rev));
            }
        }

        let manifest = StoredSessionManifest {
            version: SESSION_SCHEMA_VERSION,
            unclean_run: !self.clean_boot_marked.load(Ordering::SeqCst),
            active_entry_id: final_active,
            entries: stored_entries,
            preserved_entries: manifest_preserved,
        };

        let manifest_path = session_dir.join("session.json");
        if let Err(err) = write_manifest_atomic(&manifest_path, &manifest) {
            for p in newly_written_paths {
                let _ = fs::remove_file(p);
            }
            return Err(err);
        }

        if let Ok(mut committed) = self.committed_drafts.lock() {
            *committed = next_committed;
        }
        gc_session_files(&session_dir, &drafts_dir, &referenced_draft_ids);

        Ok(PersistSessionResult {
            session_owned: true,
            all_dirty_persisted,
            persisted_drafts,
            missing_entry_ids,
            over_quota_entry_ids,
        })
    }

    pub(crate) fn restore_session_in_dir(
        &self,
        canonical_config: &Path,
        window_label: &str,
        asset_registry: &MdAssetRegistry,
    ) -> Result<RestoreSessionPayload, String> {
        let mut guard = self
            .lock
            .lock()
            .map_err(|_| "会话存储互斥锁异常".to_string())?;
        let (session_dir, drafts_dir) = resolve_session_dirs(canonical_config)?;
        if !ensure_lock_ownership(&mut guard, &session_dir)? {
            return Ok(RestoreSessionPayload::empty(
                false,
                non_owned_restore_status(&guard),
            ));
        }

        let manifest_path = session_dir.join("session.json");
        let manifest = match read_manifest_strict(&manifest_path) {
            Ok(Some(m)) => m,
            Ok(None) => {
                cleanup_tmp_files_only(&session_dir, &drafts_dir);
                return Ok(RestoreSessionPayload::empty(true, "empty"));
            }
            Err(err) => {
                // Never run empty-set draft GC or allow later overwrites when session.json is corrupt or oversized.
                eprintln!("[typeveil] skip corrupt session.json without draft GC: {err}");
                mark_read_only_preserved(&mut guard, PreserveReason::CorruptManifest);
                cleanup_tmp_files_only(&session_dir, &drafts_dir);
                return Ok(RestoreSessionPayload::empty(false, "corrupt"));
            }
        };

        if manifest.entries.is_empty() && manifest.preserved_entries.is_empty() {
            gc_session_files(&session_dir, &drafts_dir, &HashSet::new());
            return Ok(RestoreSessionPayload::empty(true, "empty"));
        }

        let forced_safe_source_mode = manifest.unclean_run;

        struct PreparedEntry {
            order_idx: usize,
            entry: StoredSessionEntry,
            loaded_draft: Option<(String, u64, String)>,
            preserved_unloaded_draft: bool,
            is_stored_active: bool,
        }

        let mut seen_ids = HashSet::new();
        let mut prepared = Vec::new();
        let mut preloaded_draft_bytes: usize = 0;
        let mut kept_draft_ids: HashSet<String> = HashSet::new();

        let mut all_unique_entries: Vec<(usize, StoredSessionEntry)> = manifest
            .entries
            .into_iter()
            .chain(manifest.preserved_entries.into_iter())
            .filter(|entry| {
                is_valid_session_id(&entry.entry_id) && seen_ids.insert(entry.entry_id.clone())
            })
            .enumerate()
            .collect();
        let restore_limit = MAX_SESSION_TABS * 2;
        let raw_overflow_entries: Vec<(usize, StoredSessionEntry)> =
            if all_unique_entries.len() > restore_limit {
                all_unique_entries.split_off(restore_limit)
            } else {
                Vec::new()
            };
        let raw_entries = all_unique_entries;

        // Preload drafts with active tab prioritized first, capping total in-memory drafts at 32 MiB
        // while preserving any over-budget draft IDs in `kept_draft_ids` so disk drafts are never GC'd.
        let mut draft_preload_order: Vec<usize> = (0..raw_entries.len()).collect();
        draft_preload_order.sort_by_key(|&i| {
            let is_act =
                manifest.active_entry_id.as_deref() == Some(raw_entries[i].1.entry_id.as_str());
            (if is_act { 0usize } else { 1usize }, raw_entries[i].0)
        });
        let mut loaded_drafts_by_idx: HashMap<usize, (String, u64, String)> = HashMap::new();
        let mut preserved_unloaded_indices: HashSet<usize> = HashSet::new();
        for idx in draft_preload_order {
            let (_, ref entry) = raw_entries[idx];
            if let Some(ref did) = entry.draft_id {
                let expected_prefix = format!("{}-r", entry.entry_id);
                if did.starts_with(&expected_prefix) {
                    match read_verified_draft_file(&drafts_dir, did) {
                        Ok(txt) => {
                            if preloaded_draft_bytes.saturating_add(txt.len())
                                <= MAX_TOTAL_DRAFT_BYTES
                            {
                                preloaded_draft_bytes =
                                    preloaded_draft_bytes.saturating_add(txt.len());
                                loaded_drafts_by_idx.insert(
                                    idx,
                                    (did.clone(), entry.draft_revision.unwrap_or(1).max(1), txt),
                                );
                            } else {
                                kept_draft_ids.insert(did.clone());
                                preserved_unloaded_indices.insert(idx);
                            }
                        }
                        Err(_) => {
                            if is_valid_session_id(did)
                                && fs::symlink_metadata(drafts_dir.join(format!("{did}.md")))
                                    .is_ok()
                            {
                                kept_draft_ids.insert(did.clone());
                                preserved_unloaded_indices.insert(idx);
                            }
                        }
                    }
                }
            }
        }

        for (idx, (order_idx, entry)) in raw_entries.into_iter().enumerate() {
            let is_stored_active =
                manifest.active_entry_id.as_deref() == Some(entry.entry_id.as_str());
            prepared.push(PreparedEntry {
                order_idx,
                entry,
                loaded_draft: loaded_drafts_by_idx.remove(&idx),
                preserved_unloaded_draft: preserved_unloaded_indices.contains(&idx),
                is_stored_active,
            });
        }

        // Pass 1: Active tab & all dirty draft tabs first; Pass 2: remaining clean file tabs within 48 MiB budget.
        let mut load_order: Vec<usize> = (0..prepared.len()).collect();
        load_order.sort_by_key(|&i| {
            let p = &prepared[i];
            let priority = if p.is_stored_active || p.loaded_draft.is_some() {
                0usize
            } else {
                1usize
            };
            (priority, p.order_idx)
        });

        let mut used_payload_bytes: usize = 0;
        let mut seen_nodes: Vec<(VerifiedNodeId, String)> = Vec::new();
        let mut active_alias_target: Option<String> = None;
        let mut downgraded_missing_files: Vec<String> = Vec::new();
        let mut deferred_clean: Vec<StoredSessionEntry> = Vec::new();
        let mut restored_by_order: Vec<(usize, RestoredTabPayload, StoredSessionEntry)> =
            Vec::with_capacity(prepared.len());

        let push_orphan_dirty = |order_idx: usize,
                                 entry: &StoredSessionEntry,
                                 did: &str,
                                 draft_rev: u64,
                                 draft_text: &str,
                                 raw_path: Option<&str>,
                                 eol: String,
                                 view: PersistedViewState,
                                 used_payload_bytes: &mut usize,
                                 kept_draft_ids: &mut HashSet<String>,
                                 downgraded_missing_files: &mut Vec<String>,
                                 restored_by_order: &mut Vec<(
                                     usize,
                                     RestoredTabPayload,
                                     StoredSessionEntry,
                                 )>| {
            let orphan_name = sanitize_orphan_file_name(entry.orphan_file_name.as_deref())
                .or_else(|| raw_path.and_then(extract_safe_basename));
            if raw_path.is_some() {
                if let Some(ref name) = orphan_name {
                    downgraded_missing_files.push(name.clone());
                }
            }
            let byte_len = draft_text.len();
            let line_count = draft_text.bytes().filter(|&b| b == b'\n').count() + 1;
            *used_payload_bytes = used_payload_bytes.saturating_add(byte_len);
            kept_draft_ids.insert(did.to_string());
            let synced_entry = StoredSessionEntry {
                entry_id: entry.entry_id.clone(),
                path: None,
                untitled_index: entry.untitled_index.max(1),
                orphan_file_name: orphan_name.clone(),
                draft_id: Some(did.to_string()),
                draft_revision: Some(draft_rev),
                base_mtime_ms: None,
                eol: eol.clone(),
                has_bom: entry.has_bom,
                view: view.clone(),
            };
            restored_by_order.push((
                order_idx,
                RestoredTabPayload {
                    entry_id: entry.entry_id.clone(),
                    path: None,
                    dir_path: None,
                    workspace_root: None,
                    doc_token: None,
                    untitled_index: entry.untitled_index.max(1),
                    orphan_file_name: orphan_name,
                    draft_id: Some(did.to_string()),
                    draft_revision: draft_rev,
                    raw_baseline: String::new(),
                    current_markdown: draft_text.to_string(),
                    eol,
                    has_bom: entry.has_bom,
                    mtime_ms: None,
                    disk_mtime_ms: None,
                    is_dirty: true,
                    byte_len,
                    line_count,
                    view,
                },
                synced_entry,
            ));
        };

        for idx in load_order {
            let item = &prepared[idx];
            let entry = &item.entry;
            let view = entry.view.sanitized(forced_safe_source_mode);
            let eol = normalize_eol(&entry.eol);

            if item.preserved_unloaded_draft {
                // Keep unreadable or over-budget draft entry untouched in manifest & GC set.
                deferred_clean.push(entry.clone());
                continue;
            }

            if let Some((ref did, draft_rev, ref draft_text)) = item.loaded_draft {
                if let Some(ref raw_path) = entry.path {
                    match load_verified_handle_document_bounded(
                        window_label,
                        Path::new(raw_path),
                        asset_registry,
                        true,
                        false,
                        MAX_RESTORE_BASELINE_BYTES,
                    ) {
                        Ok((doc, _canon, node_id)) => {
                            if seen_nodes.iter().any(|(id, _)| id == &node_id) {
                                // Duplicate hard-link/alias for a dirty draft: downgrade to orphan dirty tab
                                // so user edits are never dropped or deleted by GC.
                                asset_registry.release_tab_token(window_label, &doc.doc_token);
                                push_orphan_dirty(
                                    item.order_idx,
                                    entry,
                                    did,
                                    draft_rev,
                                    draft_text,
                                    Some(raw_path.as_str()),
                                    eol,
                                    view,
                                    &mut used_payload_bytes,
                                    &mut kept_draft_ids,
                                    &mut downgraded_missing_files,
                                    &mut restored_by_order,
                                );
                                continue;
                            }

                            if *draft_text == doc.content
                                && eol == doc.eol
                                && entry.has_bom == doc.has_bom
                            {
                                seen_nodes.push((node_id, entry.entry_id.clone()));
                                // Draft already matches disk (including EOL & BOM): restore clean and allow redundant draft to be GC'd.
                                used_payload_bytes =
                                    used_payload_bytes.saturating_add(doc.byte_len);
                                let synced_entry = StoredSessionEntry {
                                    entry_id: entry.entry_id.clone(),
                                    path: Some(doc.path.clone()),
                                    untitled_index: entry.untitled_index.max(1),
                                    orphan_file_name: None,
                                    draft_id: None,
                                    draft_revision: None,
                                    base_mtime_ms: None,
                                    eol: doc.eol.clone(),
                                    has_bom: doc.has_bom,
                                    view: view.clone(),
                                };
                                restored_by_order.push((
                                    item.order_idx,
                                    RestoredTabPayload {
                                        entry_id: entry.entry_id.clone(),
                                        path: Some(doc.path),
                                        dir_path: Some(doc.dir_path),
                                        workspace_root: Some(doc.workspace_root),
                                        doc_token: Some(doc.doc_token),
                                        untitled_index: entry.untitled_index.max(1),
                                        orphan_file_name: None,
                                        draft_id: None,
                                        draft_revision: 0,
                                        raw_baseline: doc.content.clone(),
                                        current_markdown: doc.content,
                                        eol: doc.eol,
                                        has_bom: doc.has_bom,
                                        mtime_ms: Some(doc.mtime_ms),
                                        disk_mtime_ms: Some(doc.mtime_ms),
                                        is_dirty: false,
                                        byte_len: doc.byte_len,
                                        line_count: doc.line_count,
                                        view,
                                    },
                                    synced_entry,
                                ));
                            } else {
                                let byte_len = draft_text.len();
                                if !item.is_stored_active
                                    && used_payload_bytes
                                        .saturating_add(doc.byte_len)
                                        .saturating_add(byte_len)
                                        > MAX_RESTORE_TOTAL_PAYLOAD_BYTES
                                {
                                    // Preserve 100% of dirty draft text as an orphan tab without fabricating an empty baseline.
                                    asset_registry.release_tab_token(window_label, &doc.doc_token);
                                    push_orphan_dirty(
                                        item.order_idx,
                                        entry,
                                        did,
                                        draft_rev,
                                        draft_text,
                                        Some(raw_path.as_str()),
                                        eol,
                                        view,
                                        &mut used_payload_bytes,
                                        &mut kept_draft_ids,
                                        &mut downgraded_missing_files,
                                        &mut restored_by_order,
                                    );
                                    continue;
                                }
                                seen_nodes.push((node_id, entry.entry_id.clone()));
                                let line_count =
                                    draft_text.bytes().filter(|&b| b == b'\n').count() + 1;
                                used_payload_bytes = used_payload_bytes
                                    .saturating_add(doc.byte_len.saturating_add(byte_len));
                                kept_draft_ids.insert(did.clone());
                                let base_mtime = entry.base_mtime_ms.unwrap_or(doc.mtime_ms);
                                let synced_entry = StoredSessionEntry {
                                    entry_id: entry.entry_id.clone(),
                                    path: Some(doc.path.clone()),
                                    untitled_index: entry.untitled_index.max(1),
                                    orphan_file_name: None,
                                    draft_id: Some(did.clone()),
                                    draft_revision: Some(draft_rev),
                                    base_mtime_ms: Some(base_mtime),
                                    eol: eol.clone(),
                                    has_bom: entry.has_bom,
                                    view: view.clone(),
                                };
                                restored_by_order.push((
                                    item.order_idx,
                                    RestoredTabPayload {
                                        entry_id: entry.entry_id.clone(),
                                        path: Some(doc.path),
                                        dir_path: Some(doc.dir_path),
                                        workspace_root: Some(doc.workspace_root),
                                        doc_token: Some(doc.doc_token),
                                        untitled_index: entry.untitled_index.max(1),
                                        orphan_file_name: None,
                                        draft_id: Some(did.clone()),
                                        draft_revision: draft_rev,
                                        raw_baseline: doc.content,
                                        current_markdown: draft_text.clone(),
                                        eol,
                                        has_bom: entry.has_bom,
                                        mtime_ms: Some(base_mtime),
                                        disk_mtime_ms: Some(doc.mtime_ms),
                                        is_dirty: true,
                                        byte_len,
                                        line_count,
                                        view,
                                    },
                                    synced_entry,
                                ));
                            }
                        }
                        Err(_) => {
                            // Underlying file was deleted, moved, turned into symlink, or exceeded 16 MiB:
                            // downgrade to a dirty Untitled tab so zero user draft text is ever lost.
                            push_orphan_dirty(
                                item.order_idx,
                                entry,
                                did,
                                draft_rev,
                                draft_text,
                                Some(raw_path.as_str()),
                                eol,
                                view,
                                &mut used_payload_bytes,
                                &mut kept_draft_ids,
                                &mut downgraded_missing_files,
                                &mut restored_by_order,
                            );
                        }
                    }
                } else {
                    // Dirty Untitled draft
                    push_orphan_dirty(
                        item.order_idx,
                        entry,
                        did,
                        draft_rev,
                        draft_text,
                        None,
                        eol,
                        view,
                        &mut used_payload_bytes,
                        &mut kept_draft_ids,
                        &mut downgraded_missing_files,
                        &mut restored_by_order,
                    );
                }
            } else if let Some(ref raw_path) = entry.path {
                // Clean named file entry (or entry whose draft file was missing)
                match load_verified_handle_document_bounded(
                    window_label,
                    Path::new(raw_path),
                    asset_registry,
                    true,
                    false,
                    MAX_EXTERNAL_DOC_BYTES,
                ) {
                    Ok((doc, _canon, node_id)) => {
                        if let Some((_, first_entry_id)) =
                            seen_nodes.iter().find(|(id, _)| id == &node_id)
                        {
                            if item.is_stored_active && active_alias_target.is_none() {
                                active_alias_target = Some(first_entry_id.clone());
                            }
                            asset_registry.release_tab_token(window_label, &doc.doc_token);
                            continue;
                        }
                        if !item.is_stored_active
                            && used_payload_bytes.saturating_add(doc.byte_len)
                                > MAX_RESTORE_TOTAL_PAYLOAD_BYTES
                        {
                            asset_registry.release_tab_token(window_label, &doc.doc_token);
                            continue;
                        }
                        seen_nodes.push((node_id, entry.entry_id.clone()));
                        used_payload_bytes = used_payload_bytes.saturating_add(doc.byte_len);
                        let synced_entry = StoredSessionEntry {
                            entry_id: entry.entry_id.clone(),
                            path: Some(doc.path.clone()),
                            untitled_index: entry.untitled_index.max(1),
                            orphan_file_name: None,
                            draft_id: None,
                            draft_revision: None,
                            base_mtime_ms: None,
                            eol: doc.eol.clone(),
                            has_bom: doc.has_bom,
                            view: view.clone(),
                        };
                        restored_by_order.push((
                            item.order_idx,
                            RestoredTabPayload {
                                entry_id: entry.entry_id.clone(),
                                path: Some(doc.path),
                                dir_path: Some(doc.dir_path),
                                workspace_root: Some(doc.workspace_root),
                                doc_token: Some(doc.doc_token),
                                untitled_index: entry.untitled_index.max(1),
                                orphan_file_name: None,
                                draft_id: None,
                                draft_revision: 0,
                                raw_baseline: doc.content.clone(),
                                current_markdown: doc.content,
                                eol: doc.eol,
                                has_bom: doc.has_bom,
                                mtime_ms: Some(doc.mtime_ms),
                                disk_mtime_ms: Some(doc.mtime_ms),
                                is_dirty: false,
                                byte_len: doc.byte_len,
                                line_count: doc.line_count,
                                view,
                            },
                            synced_entry,
                        ));
                    }
                    Err(_) => {
                        if !is_permanently_invalid_restorable_file(raw_path) {
                            // Preserve transiently unreadable clean entries (e.g. unmounted volume) in session.json.
                            deferred_clean.push(StoredSessionEntry {
                                draft_id: None,
                                draft_revision: None,
                                base_mtime_ms: None,
                                ..entry.clone()
                            });
                        }
                    }
                }
            }
        }

        restored_by_order.sort_by_key(|(ord, _, _)| *ord);

        let mut tabs = Vec::with_capacity(restored_by_order.len());
        let mut next_stored_entries = Vec::with_capacity(restored_by_order.len());
        let mut next_committed = HashMap::with_capacity(restored_by_order.len());
        for (_, tab, stored) in restored_by_order {
            if let (Some(ref did), Some(rev)) = (&stored.draft_id, stored.draft_revision) {
                next_committed.insert(stored.entry_id.clone(), (did.clone(), rev));
            }
            tabs.push(tab);
            next_stored_entries.push(stored);
        }
        let overflow_stored_entries: Vec<StoredSessionEntry> =
            if next_stored_entries.len() > MAX_SESSION_TABS {
                next_stored_entries.split_off(MAX_SESSION_TABS)
            } else {
                Vec::new()
            };
        for (_, mut entry) in raw_overflow_entries {
            let mut keep_draft = false;
            if let Some(ref did) = entry.draft_id {
                let expected_prefix = format!("{}-r", entry.entry_id);
                if is_valid_session_id(did) && did.starts_with(&expected_prefix) {
                    kept_draft_ids.insert(did.clone());
                    keep_draft = true;
                }
            }
            if !keep_draft {
                entry.draft_id = None;
                entry.draft_revision = None;
                entry.base_mtime_ms = None;
            }
            deferred_clean.push(entry);
        }
        let unloaded_preserved_entries: Vec<StoredSessionEntry> = deferred_clean;
        if let Ok(mut slot) = self.preserved_entries.lock() {
            *slot = unloaded_preserved_entries.clone();
        }
        if let Ok(mut committed) = self.committed_drafts.lock() {
            *committed = next_committed;
        }
        let next_preserved_entries: Vec<StoredSessionEntry> = overflow_stored_entries
            .into_iter()
            .chain(unloaded_preserved_entries)
            .collect();

        let desired_active = manifest.active_entry_id.as_deref();
        let resolved_active_entry_id = desired_active
            .and_then(|aid| tabs.iter().find(|t| t.entry_id == aid).map(|t| t.entry_id.clone()))
            .or_else(|| {
                active_alias_target.and_then(|alias| {
                    tabs.iter()
                        .find(|t| t.entry_id == alias)
                        .map(|t| t.entry_id.clone())
                })
            })
            .or_else(|| tabs.last().map(|t| t.entry_id.clone()));

        let active_doc_token = resolved_active_entry_id
            .as_deref()
            .and_then(|aid| tabs.iter().find(|t| t.entry_id == aid))
            .and_then(|t| t.doc_token.as_deref());
        asset_registry.activate_tab_token(window_label, active_doc_token)?;

        // Arm crash-loop breaker (`unclean_run = true`) until frontend editor confirms clean boot,
        // and immediately prune unreferenced draft files & stale temp files.
        let armed_unclean = !tabs.is_empty();
        self.clean_boot_marked.store(!armed_unclean, Ordering::SeqCst);
        let updated_manifest = StoredSessionManifest {
            version: SESSION_SCHEMA_VERSION,
            unclean_run: armed_unclean,
            active_entry_id: resolved_active_entry_id.clone(),
            entries: next_stored_entries,
            preserved_entries: next_preserved_entries,
        };
        if let Err(err) = write_manifest_atomic(&manifest_path, &updated_manifest) {
            eprintln!("[typeveil] write restored session.json failed, skipping draft GC: {err}");
        } else {
            gc_session_files(&session_dir, &drafts_dir, &kept_draft_ids);
        }

        let restore_status = if tabs.is_empty() { "empty" } else { "restored" };
        Ok(RestoreSessionPayload {
            session_owned: true,
            restore_status,
            forced_safe_source_mode,
            tabs,
            active_entry_id: resolved_active_entry_id,
            downgraded_missing_files,
        })
    }

    pub(crate) fn mark_restore_skipped_in_dir(&self, canonical_config: &Path) -> Result<(), String> {
        let mut guard = self
            .lock
            .lock()
            .map_err(|_| "会话存储互斥锁异常".to_string())?;
        let (session_dir, _) = resolve_session_dirs(canonical_config)?;
        if ensure_lock_ownership(&mut guard, &session_dir)? {
            mark_read_only_preserved(&mut guard, PreserveReason::RestoreSkipped);
        }
        Ok(())
    }

    pub(crate) fn mark_clean_boot_in_dir(&self, canonical_config: &Path) -> Result<(), String> {
        let mut guard = self
            .lock
            .lock()
            .map_err(|_| "会话存储互斥锁异常".to_string())?;
        let (session_dir, _) = resolve_session_dirs(canonical_config)?;
        if !ensure_lock_ownership(&mut guard, &session_dir)? {
            return Ok(());
        }
        self.clean_boot_marked.store(true, Ordering::SeqCst);
        let manifest_path = session_dir.join("session.json");
        if let Ok(Some(mut manifest)) = read_manifest_strict(&manifest_path) {
            if manifest.unclean_run {
                manifest.unclean_run = false;
                let _ = write_manifest_atomic(&manifest_path, &manifest);
            }
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn persist_session(
    app: AppHandle,
    window: Window,
    entries: Vec<PersistSessionTabInput>,
    active_entry_id: Option<String>,
) -> Result<PersistSessionResult, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        // Allow persisting private recovery drafts even right as a license expires so in-flight
        // user edits are never dropped before the lock screen unmounts the editor.
        let config_dir = resolve_canonical_config_dir(&app)?;
        let asset_registry = app.state::<MdAssetRegistry>();
        app.state::<SessionManager>().persist_session_in_dir(
            &config_dir,
            &window_label,
            entries,
            active_entry_id,
            &asset_registry,
        )
    })
    .await
    .map_err(|e| format!("会话持久化后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn restore_session(
    app: AppHandle,
    window: Window,
    next_session_id: u64,
) -> Result<RestoreSessionPayload, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<LicenseManager>().ensure_allowed(&app)?;
        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let lifecycle = app.state::<WindowLifecycleRegistry>();
        let session_mgr = app.state::<SessionManager>();
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        let config_dir = resolve_canonical_config_dir(&app)?;
        if !lifecycle.is_newer_session(&window_label, next_session_id)
            || asset_registry.has_any_open_docs(&window_label)
        {
            session_mgr.mark_restore_skipped_in_dir(&config_dir)?;
            return Ok(RestoreSessionPayload::empty(false, "skipped"));
        }
        let outcome =
            session_mgr.restore_session_in_dir(&config_dir, &window_label, &asset_registry)?;
        if !outcome.tabs.is_empty() {
            lifecycle.reset_for_new_session(&window_label, next_session_id);
        }
        Ok(outcome)
    })
    .await
    .map_err(|e| format!("会话恢复后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn mark_session_clean_boot(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<LicenseManager>().ensure_allowed(&app)?;
        let config_dir = resolve_canonical_config_dir(&app)?;
        app.state::<SessionManager>().mark_clean_boot_in_dir(&config_dir)
    })
    .await
    .map_err(|e| format!("会话启动标记后台任务异常: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_view(mode: &str, line: u32, scroll_top: f64, ratio: f64) -> PersistedViewState {
        PersistedViewState {
            mode: mode.to_string(),
            cursor_line: line,
            cursor_col: 2,
            pm_pos: Some(12),
            scroll_top,
            scroll_ratio: ratio,
        }
    }

    #[test]
    fn persists_cow_drafts_gc_old_versions_and_restores_dirty_clean_and_untitled() {
        let base = std::env::temp_dir().join(format!("typeveil_hot_exit_{}", std::process::id()));
        let cfg = base.join("config");
        let ws = base.join("ws");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&cfg).unwrap();
        fs::create_dir_all(&ws).unwrap();
        let canonical_cfg = fs::canonicalize(&cfg).unwrap();

        let file_clean = ws.join("clean.md");
        let file_dirty = ws.join("dirty.md");
        let file_cleared = ws.join("cleared.md");
        fs::write(&file_clean, "# Clean\n").unwrap();
        fs::write(&file_dirty, "# Baseline\n").unwrap();
        fs::write(&file_cleared, "# ToBeCleared\n").unwrap();

        let reg1 = MdAssetRegistry::default();
        let tok_clean = reg1.authorize_document("main", &file_clean, true, false).unwrap();
        let tok_dirty = reg1.authorize_document("main", &file_dirty, true, true).unwrap();
        let tok_cleared = reg1.authorize_document("main", &file_cleared, true, false).unwrap();

        let mgr = SessionManager::default();
        // Revision 1 write + leave a fake orphan & stale tmp file to verify GC.
        let (session_dir, drafts_dir) = resolve_session_dirs(&canonical_cfg).unwrap();
        fs::write(drafts_dir.join("orphan-r1.md"), "stale").unwrap();
        fs::write(drafts_dir.join(".e2-r0.md.typeveil-99-1.tmp"), "partial").unwrap();
        fs::write(session_dir.join(".session.json.typeveil-99-2.tmp"), "partial").unwrap();

        let res1 = mgr
            .persist_session_in_dir(
                &canonical_cfg,
                "main",
                vec![
                    PersistSessionTabInput {
                        entry_id: "e1".to_string(),
                        doc_token: Some(tok_clean.clone()),
                        untitled_index: 1,
                        orphan_file_name: None,
                        is_dirty: false,
                        base_mtime_ms: None,
                        eol: "LF".to_string(),
                        has_bom: false,
                        view: sample_view("rich", 5, 120.0, 0.25),
                        draft_action: DraftSyncAction::Clean,
                    },
                    PersistSessionTabInput {
                        entry_id: "e2".to_string(),
                        doc_token: Some(tok_dirty.clone()),
                        untitled_index: 1,
                        orphan_file_name: None,
                        is_dirty: true,
                        base_mtime_ms: Some(1700000000000),
                        eol: "CRLF".to_string(),
                        has_bom: true,
                        view: sample_view("source", 18, 420.0, 0.6),
                        draft_action: DraftSyncAction::Upsert {
                            revision: 1,
                            content: "# Edited v1\n".to_string(),
                        },
                    },
                    PersistSessionTabInput {
                        entry_id: "e3".to_string(),
                        doc_token: None,
                        untitled_index: 2,
                        orphan_file_name: None,
                        is_dirty: true,
                        base_mtime_ms: None,
                        eol: "LF".to_string(),
                        has_bom: false,
                        view: sample_view("rich", 3, 40.0, 0.1),
                        draft_action: DraftSyncAction::Upsert {
                            revision: 2,
                            content: "Untitled scratchpad".to_string(),
                        },
                    },
                    // Zero-byte dirty draft on a named file MUST be preserved!
                    PersistSessionTabInput {
                        entry_id: "e4".to_string(),
                        doc_token: Some(tok_cleared.clone()),
                        untitled_index: 1,
                        orphan_file_name: None,
                        is_dirty: true,
                        base_mtime_ms: Some(1700000000001),
                        eol: "LF".to_string(),
                        has_bom: false,
                        view: sample_view("source", 1, 0.0, 0.0),
                        draft_action: DraftSyncAction::Upsert {
                            revision: 1,
                            content: String::new(),
                        },
                    },
                ],
                Some("e3".to_string()),
                &reg1,
            )
            .unwrap();

        assert!(res1.session_owned);
        assert!(res1.all_dirty_persisted);
        assert!(!drafts_dir.join("orphan-r1.md").exists());
        assert!(!drafts_dir.join(".e2-r0.md.typeveil-99-1.tmp").exists());
        assert!(!session_dir.join(".session.json.typeveil-99-2.tmp").exists());
        assert!(drafts_dir.join("e2-r1.md").exists());
        assert!(drafts_dir.join("e4-r1.md").exists());

        // Copy-on-Write update of e2 to revision 2 + Keep on e3 & e4 must atomically GC e2-r1.md.
        let res2 = mgr
            .persist_session_in_dir(
                &canonical_cfg,
                "main",
                vec![
                    PersistSessionTabInput {
                        entry_id: "e1".to_string(),
                        doc_token: Some(tok_clean),
                        untitled_index: 1,
                        orphan_file_name: None,
                        is_dirty: false,
                        base_mtime_ms: None,
                        eol: "LF".to_string(),
                        has_bom: false,
                        view: sample_view("rich", 5, 120.0, 0.25),
                        draft_action: DraftSyncAction::Clean,
                    },
                    PersistSessionTabInput {
                        entry_id: "e2".to_string(),
                        doc_token: Some(tok_dirty),
                        untitled_index: 1,
                        orphan_file_name: None,
                        is_dirty: true,
                        base_mtime_ms: Some(1700000000000),
                        eol: "CRLF".to_string(),
                        has_bom: true,
                        view: sample_view("source", 20, 480.0, 0.7),
                        draft_action: DraftSyncAction::Upsert {
                            revision: 2,
                            content: "# Edited v2\n".to_string(),
                        },
                    },
                    PersistSessionTabInput {
                        entry_id: "e3".to_string(),
                        doc_token: None,
                        untitled_index: 2,
                        orphan_file_name: None,
                        is_dirty: true,
                        base_mtime_ms: None,
                        eol: "LF".to_string(),
                        has_bom: false,
                        view: sample_view("rich", 3, 40.0, 0.1),
                        draft_action: DraftSyncAction::Keep {
                            expected_draft_id: "e3-r2".to_string(),
                            revision: 2,
                        },
                    },
                    PersistSessionTabInput {
                        entry_id: "e4".to_string(),
                        doc_token: Some(tok_cleared),
                        untitled_index: 1,
                        orphan_file_name: None,
                        is_dirty: true,
                        base_mtime_ms: Some(1700000000001),
                        eol: "LF".to_string(),
                        has_bom: false,
                        view: sample_view("source", 1, 0.0, 0.0),
                        draft_action: DraftSyncAction::Keep {
                            expected_draft_id: "e4-r1".to_string(),
                            revision: 1,
                        },
                    },
                ],
                Some("e3".to_string()),
                &reg1,
            )
            .unwrap();
        assert!(res2.all_dirty_persisted);
        assert!(!drafts_dir.join("e2-r1.md").exists());
        assert!(drafts_dir.join("e2-r2.md").exists());

        // Restore into a fresh registry; simulate crash if mark_clean_boot is NOT called before 2nd restore!
        let reg2 = MdAssetRegistry::default();
        let restored = mgr.restore_session_in_dir(&canonical_cfg, "main", &reg2).unwrap();
        assert!(!restored.forced_safe_source_mode);
        assert_eq!(restored.active_entry_id.as_deref(), Some("e3"));
        assert_eq!(restored.tabs.len(), 4);
        assert!(!restored.tabs[0].is_dirty);
        assert_eq!(restored.tabs[0].current_markdown, "# Clean\n");
        assert!(restored.tabs[1].is_dirty);
        assert_eq!(restored.tabs[1].raw_baseline, "# Baseline\n");
        assert_eq!(restored.tabs[1].current_markdown, "# Edited v2\n");
        assert_eq!(restored.tabs[1].mtime_ms, Some(1700000000000));
        assert!(restored.tabs[1].has_bom);
        assert_eq!(restored.tabs[1].eol, "CRLF");
        assert!(restored.tabs[2].is_dirty);
        assert_eq!(restored.tabs[2].path, None);
        assert_eq!(restored.tabs[2].untitled_index, 2);
        assert_eq!(restored.tabs[2].current_markdown, "Untitled scratchpad");
        // Zero-byte cleared named file restored dirty with empty content
        assert!(restored.tabs[3].is_dirty);
        assert_eq!(restored.tabs[3].current_markdown, "");
        assert_eq!(restored.tabs[3].raw_baseline, "# ToBeCleared\n");

        // Second restore WITHOUT calling mark_clean_boot triggers forced_safe_source_mode!
        let reg3 = MdAssetRegistry::default();
        let crash_restored = mgr.restore_session_in_dir(&canonical_cfg, "main", &reg3).unwrap();
        assert!(crash_restored.forced_safe_source_mode);
        assert!(crash_restored.tabs.iter().all(|t| t.view.mode == "source"));

        mgr.mark_clean_boot_in_dir(&canonical_cfg).unwrap();
        let reg4 = MdAssetRegistry::default();
        let normal_again = mgr.restore_session_in_dir(&canonical_cfg, "main", &reg4).unwrap();
        assert!(!normal_again.forced_safe_source_mode);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn downgrades_deleted_dirty_file_enforces_quota_and_blocks_corrupt_manifest_gc() {
        let base = std::env::temp_dir().join(format!("typeveil_quota_gc_{}", std::process::id()));
        let cfg = base.join("config");
        let ws = base.join("ws");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&cfg).unwrap();
        fs::create_dir_all(&ws).unwrap();
        let canonical_cfg = fs::canonicalize(&cfg).unwrap();

        let doomed = ws.join("doomed.md");
        fs::write(&doomed, "old disk").unwrap();

        let reg = MdAssetRegistry::default();
        let tok = reg.authorize_document("main", &doomed, true, true).unwrap();
        let mgr = SessionManager::default();

        // Write valid v1 draft first
        let ok_res = mgr
            .persist_session_in_dir(
                &canonical_cfg,
                "main",
                vec![PersistSessionTabInput {
                    entry_id: "d1".to_string(),
                    doc_token: Some(tok.clone()),
                    untitled_index: 1,
                    orphan_file_name: None,
                    is_dirty: true,
                    base_mtime_ms: Some(100),
                    eol: "LF".to_string(),
                    has_bom: false,
                    view: sample_view("rich", 1, 0.0, 0.0),
                    draft_action: DraftSyncAction::Upsert {
                        revision: 1,
                        content: "unsaved precious work".to_string(),
                    },
                }],
                Some("d1".to_string()),
                &reg,
            )
            .unwrap();
        assert!(ok_res.all_dirty_persisted);

        // Delete underlying file externally -> restore must downgrade to dirty Untitled without losing text!
        fs::remove_file(&doomed).unwrap();
        let reg_after_del = MdAssetRegistry::default();
        let restored = mgr
            .restore_session_in_dir(&canonical_cfg, "main", &reg_after_del)
            .unwrap();
        assert_eq!(restored.tabs.len(), 1);
        assert_eq!(restored.tabs[0].path, None);
        assert_eq!(
            restored.tabs[0].orphan_file_name.as_deref(),
            Some("doomed.md")
        );
        assert!(restored.tabs[0].is_dirty);
        assert_eq!(restored.tabs[0].current_markdown, "unsaved precious work");
        assert_eq!(restored.downgraded_missing_files, vec!["doomed.md"]);

        // Oversized (> 8 MiB) upsert must report all_dirty_persisted = false while PRESERVING the last valid backup d1-r1!
        let oversized = "x".repeat(MAX_SINGLE_DRAFT_BYTES + 16);
        let over_res = mgr
            .persist_session_in_dir(
                &canonical_cfg,
                "main",
                vec![PersistSessionTabInput {
                    entry_id: "d1".to_string(),
                    doc_token: None,
                    untitled_index: 1,
                    orphan_file_name: Some("doomed.md".to_string()),
                    is_dirty: true,
                    base_mtime_ms: None,
                    eol: "LF".to_string(),
                    has_bom: false,
                    view: sample_view("source", 1, 0.0, 0.0),
                    draft_action: DraftSyncAction::Upsert {
                        revision: 2,
                        content: oversized,
                    },
                }],
                Some("d1".to_string()),
                &reg_after_del,
            )
            .unwrap();
        assert!(!over_res.all_dirty_persisted);
        assert_eq!(over_res.over_quota_entry_ids, vec!["d1"]);
        assert!(over_res.persisted_drafts.is_empty());
        let (session_dir, drafts_dir) = resolve_session_dirs(&canonical_cfg).unwrap();
        assert!(drafts_dir.join("d1-r1.md").exists());

        // Re-restoring in a fresh session still recovers the last good backup d1-r1!
        let recovered_prev = mgr
            .restore_session_in_dir(&canonical_cfg, "main", &MdAssetRegistry::default())
            .unwrap();
        assert_eq!(recovered_prev.tabs.len(), 1);
        assert_eq!(recovered_prev.tabs[0].current_markdown, "unsaved precious work");

        // Corrupt session.json must NEVER delete existing draft files in drafts/, even after subsequent persists!
        let rescue_draft = drafts_dir.join("rescue-r1.md");
        fs::write(&rescue_draft, "keep me").unwrap();
        fs::write(session_dir.join("session.json"), "{corrupt json").unwrap();
        let corrupt_restore = mgr
            .restore_session_in_dir(&canonical_cfg, "main", &MdAssetRegistry::default())
            .unwrap();
        assert!(!corrupt_restore.session_owned);
        assert_eq!(corrupt_restore.restore_status, "corrupt");
        assert!(corrupt_restore.tabs.is_empty());
        assert!(rescue_draft.exists());

        let post_corrupt_persist = mgr
            .persist_session_in_dir(&canonical_cfg, "main", vec![], None, &MdAssetRegistry::default())
            .unwrap();
        assert!(!post_corrupt_persist.session_owned);
        assert!(rescue_draft.exists());
        assert_eq!(
            fs::read_to_string(session_dir.join("session.json")).unwrap(),
            "{corrupt json"
        );

        // Second SessionManager instance fails exclusive lock and refuses to overwrite or GC!
        let second_mgr = SessionManager::default();
        let second_restore = second_mgr
            .restore_session_in_dir(&canonical_cfg, "main", &MdAssetRegistry::default())
            .unwrap();
        assert!(!second_restore.session_owned);
        assert_eq!(second_restore.restore_status, "unowned");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn preserves_unreadable_draft_file_across_full_quota_persist_and_process_restart() {
        let base = std::env::temp_dir().join(format!("typeveil_unread_draft_{}", std::process::id()));
        let cfg = base.join("config");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&cfg).unwrap();
        let canonical_cfg = fs::canonicalize(&cfg).unwrap();

        let (session_dir, drafts_dir) = resolve_session_dirs(&canonical_cfg).unwrap();
        // Invalid UTF-8 triggers read_verified_draft_file Err while file still exists on disk.
        let bad_utf8_draft = drafts_dir.join("u1-r1.md");
        fs::write(&bad_utf8_draft, [0xFF, 0xFE, 0xFD]).unwrap();
        let manifest = StoredSessionManifest {
            version: SESSION_SCHEMA_VERSION,
            unclean_run: false,
            active_entry_id: Some("u1".to_string()),
            entries: vec![StoredSessionEntry {
                entry_id: "u1".to_string(),
                path: None,
                untitled_index: 1,
                orphan_file_name: None,
                draft_id: Some("u1-r1".to_string()),
                draft_revision: Some(1),
                base_mtime_ms: None,
                eol: "LF".to_string(),
                has_bom: false,
                view: sample_view("source", 1, 0.0, 0.0),
            }],
            preserved_entries: Vec::new(),
        };
        write_manifest_atomic(&session_dir.join("session.json"), &manifest).unwrap();

        {
            let mgr = SessionManager::default();
            let restored = mgr
                .restore_session_in_dir(&canonical_cfg, "main", &MdAssetRegistry::default())
                .unwrap();
            assert!(restored.session_owned);
            assert!(bad_utf8_draft.exists());

            // Fill all 32 active slots so preserved_entries must survive independently of MAX_SESSION_TABS.
            let full_tabs: Vec<PersistSessionTabInput> = (0..MAX_SESSION_TABS)
                .map(|i| PersistSessionTabInput {
                    entry_id: format!("t{i}"),
                    doc_token: None,
                    untitled_index: (i + 1) as u32,
                    orphan_file_name: None,
                    is_dirty: true,
                    base_mtime_ms: None,
                    eol: "LF".to_string(),
                    has_bom: false,
                    view: sample_view("source", 1, 0.0, 0.0),
                    draft_action: DraftSyncAction::Upsert {
                        revision: 1,
                        content: format!("tab {i}"),
                    },
                })
                .collect();
            let persist_res = mgr
                .persist_session_in_dir(
                    &canonical_cfg,
                    "main",
                    full_tabs,
                    Some("t0".to_string()),
                    &MdAssetRegistry::default(),
                )
                .unwrap();
            assert!(persist_res.session_owned);
            assert!(bad_utf8_draft.exists());
        }

        // Simulate full process restart with a brand-new SessionManager: preserved_entries still protects u1-r1.md!
        let fresh_mgr = SessionManager::default();
        let restarted = fresh_mgr
            .restore_session_in_dir(&canonical_cfg, "main", &MdAssetRegistry::default())
            .unwrap();
        assert!(restarted.session_owned);
        assert!(bad_utf8_draft.exists());
        drop(fresh_mgr);

        // Verify > MAX_SESSION_TABS (33 dirty tabs) preserves the 33rd tab's pre-existing committed draft from GC!
        let overflow_mgr = SessionManager::default();
        let seed_33 = overflow_mgr
            .persist_session_in_dir(
                &canonical_cfg,
                "main",
                vec![PersistSessionTabInput {
                    entry_id: "tab33".to_string(),
                    doc_token: None,
                    untitled_index: 33,
                    orphan_file_name: None,
                    is_dirty: true,
                    base_mtime_ms: None,
                    eol: "LF".to_string(),
                    has_bom: false,
                    view: sample_view("source", 1, 0.0, 0.0),
                    draft_action: DraftSyncAction::Upsert {
                        revision: 1,
                        content: "tab33 committed backup".to_string(),
                    },
                }],
                Some("tab33".to_string()),
                &MdAssetRegistry::default(),
            )
            .unwrap();
        assert!(seed_33.session_owned);
        assert!(seed_33.all_dirty_persisted);
        assert!(drafts_dir.join("tab33-r1.md").exists());

        let mut thirty_three: Vec<PersistSessionTabInput> = (0..MAX_SESSION_TABS)
            .map(|i| PersistSessionTabInput {
                entry_id: format!("cap{i}"),
                doc_token: None,
                untitled_index: (i + 1) as u32,
                orphan_file_name: None,
                is_dirty: true,
                base_mtime_ms: None,
                eol: "LF".to_string(),
                has_bom: false,
                view: sample_view("source", 1, 0.0, 0.0),
                draft_action: DraftSyncAction::Upsert {
                    revision: 1,
                    content: format!("cap {i}"),
                },
            })
            .collect();
        thirty_three.push(PersistSessionTabInput {
            entry_id: "tab33".to_string(),
            doc_token: None,
            untitled_index: 33,
            orphan_file_name: None,
            is_dirty: true,
            base_mtime_ms: None,
            eol: "LF".to_string(),
            has_bom: false,
            view: sample_view("source", 1, 0.0, 0.0),
            draft_action: DraftSyncAction::Upsert {
                revision: 2,
                content: "tab33 newer over-cap edit".to_string(),
            },
        });
        let over_cap_res = overflow_mgr
            .persist_session_in_dir(
                &canonical_cfg,
                "main",
                thirty_three,
                Some("cap0".to_string()),
                &MdAssetRegistry::default(),
            )
            .unwrap();
        assert!(!over_cap_res.all_dirty_persisted);
        assert_eq!(over_cap_res.over_quota_entry_ids, vec!["tab33"]);
        assert!(drafts_dir.join("tab33-r1.md").exists());

        // Consecutive crash-restarts without an intervening persist_session must preserve tab33-r1.md.
        drop(overflow_mgr);
        let restore_mgr_1 = SessionManager::default();
        let restored_1 = restore_mgr_1
            .restore_session_in_dir(&canonical_cfg, "main", &MdAssetRegistry::default())
            .unwrap();
        assert_eq!(restored_1.tabs.len(), MAX_SESSION_TABS + 1);
        assert!(restored_1.tabs.iter().any(|t| t.entry_id == "tab33" && t.current_markdown == "tab33 committed backup"));
        assert!(drafts_dir.join("tab33-r1.md").exists());
        let saved_manifest: StoredSessionManifest =
            serde_json::from_str(&fs::read_to_string(session_dir.join("session.json")).unwrap())
                .unwrap();
        assert_eq!(saved_manifest.entries.len(), MAX_SESSION_TABS);
        assert!(saved_manifest
            .preserved_entries
            .iter()
            .any(|e| e.entry_id == "tab33" && e.draft_revision == Some(1)));

        drop(restore_mgr_1);
        let restore_mgr_2 = SessionManager::default();
        let restored_2 = restore_mgr_2
            .restore_session_in_dir(&canonical_cfg, "main", &MdAssetRegistry::default())
            .unwrap();
        assert_eq!(restored_2.tabs.len(), MAX_SESSION_TABS + 1);
        assert!(restored_2.tabs.iter().any(|t| t.entry_id == "tab33"));
        assert!(drafts_dir.join("tab33-r1.md").exists());

        // Explicitly closing tab33 and persisting must NOT resurrect tab33 from memory preserved_entries.
        let without_tab33: Vec<PersistSessionTabInput> = (0..MAX_SESSION_TABS)
            .map(|i| PersistSessionTabInput {
                entry_id: format!("cap{i}"),
                doc_token: None,
                untitled_index: (i + 1) as u32,
                orphan_file_name: None,
                is_dirty: true,
                base_mtime_ms: None,
                eol: "LF".to_string(),
                has_bom: false,
                view: sample_view("source", 1, 0.0, 0.0),
                draft_action: DraftSyncAction::Keep {
                    expected_draft_id: format!("cap{i}-r1"),
                    revision: 1,
                },
            })
            .collect();
        let close_33_res = restore_mgr_2
            .persist_session_in_dir(
                &canonical_cfg,
                "main",
                without_tab33,
                Some("cap0".to_string()),
                &MdAssetRegistry::default(),
            )
            .unwrap();
        assert!(close_33_res.all_dirty_persisted);
        assert!(!drafts_dir.join("tab33-r1.md").exists());
        drop(restore_mgr_2);

        // Exactly 32 dirty tabs + 1 authorized clean tab with active dirty tab last must NOT report over-quota.
        let canonical_base = fs::canonicalize(&base).unwrap();
        let clean_file = canonical_base.join("clean_extra.md");
        fs::write(&clean_file, "# clean\n").unwrap();
        let reg_quota = MdAssetRegistry::default();
        let tok_clean = reg_quota
            .authorize_document("main", &clean_file, true, false)
            .unwrap();
        let quota_mgr = SessionManager::default();
        let mut thirty_two_dirty_plus_clean: Vec<PersistSessionTabInput> = Vec::new();
        thirty_two_dirty_plus_clean.push(PersistSessionTabInput {
            entry_id: "clean0".to_string(),
            doc_token: Some(tok_clean),
            untitled_index: 1,
            orphan_file_name: None,
            is_dirty: false,
            base_mtime_ms: None,
            eol: "LF".to_string(),
            has_bom: false,
            view: sample_view("source", 1, 0.0, 0.0),
            draft_action: DraftSyncAction::Clean,
        });
        for i in 0..MAX_SESSION_TABS {
            thirty_two_dirty_plus_clean.push(PersistSessionTabInput {
                entry_id: format!("d{i}"),
                doc_token: None,
                untitled_index: (i + 2) as u32,
                orphan_file_name: None,
                is_dirty: true,
                base_mtime_ms: None,
                eol: "LF".to_string(),
                has_bom: false,
                view: sample_view("source", 1, 0.0, 0.0),
                draft_action: DraftSyncAction::Upsert {
                    revision: 1,
                    content: format!("dirty {i}"),
                },
            });
        }
        let exact_32_res = quota_mgr
            .persist_session_in_dir(
                &canonical_cfg,
                "main",
                thirty_two_dirty_plus_clean,
                Some(format!("d{}", MAX_SESSION_TABS - 1)),
                &reg_quota,
            )
            .unwrap();
        assert!(exact_32_res.all_dirty_persisted);
        assert!(exact_32_res.over_quota_entry_ids.is_empty());
        drop(quota_mgr);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn preserves_unloaded_restore_overflow_across_persist_and_restart() {
        let base = std::env::temp_dir().join(format!(
            "typeveil_overflow_66_{}",
            std::process::id()
        ));
        let cfg = base.join("config");
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&cfg).unwrap();
        let canonical_cfg = fs::canonicalize(&cfg).unwrap();
        let (session_dir, drafts_dir) = resolve_session_dirs(&canonical_cfg).unwrap();

        let total = MAX_SESSION_TABS * 2 + 2; // 66 dirty untitled entries
        let mut entries = Vec::with_capacity(total);
        for i in 0..total {
            let entry_id = format!("ov{i}");
            let draft_id = format!("{entry_id}-r1");
            fs::write(drafts_dir.join(format!("{draft_id}.md")), format!("body {i}")).unwrap();
            entries.push(StoredSessionEntry {
                entry_id,
                path: None,
                untitled_index: (i + 1) as u32,
                orphan_file_name: None,
                draft_id: Some(draft_id),
                draft_revision: Some(1),
                base_mtime_ms: None,
                eol: "LF".to_string(),
                has_bom: false,
                view: sample_view("source", 1, 0.0, 0.0),
            });
        }
        // Leave an unrelated orphan file to verify GC still cleans true orphans while keeping ov64/ov65.
        fs::write(drafts_dir.join("orphan-r1.md"), "junk").unwrap();

        let seed_manifest = StoredSessionManifest {
            version: SESSION_SCHEMA_VERSION,
            unclean_run: false,
            active_entry_id: Some("ov0".to_string()),
            entries,
            preserved_entries: Vec::new(),
        };
        write_manifest_atomic(&session_dir.join("session.json"), &seed_manifest).unwrap();

        let mgr1 = SessionManager::default();
        let restored1 = mgr1
            .restore_session_in_dir(&canonical_cfg, "main", &MdAssetRegistry::default())
            .unwrap();
        assert_eq!(restored1.tabs.len(), MAX_SESSION_TABS * 2);
        assert!(drafts_dir.join("ov64-r1.md").exists());
        assert!(drafts_dir.join("ov65-r1.md").exists());
        assert!(!drafts_dir.join("orphan-r1.md").exists());

        // Subsequent persist_session of only the first 32 tabs (closing ov32..ov63) must keep ov64/ov65
        // while allowing explicitly closed ov32..ov63 to be GC'd.
        let keep_first_32: Vec<PersistSessionTabInput> = (0..MAX_SESSION_TABS)
            .map(|i| PersistSessionTabInput {
                entry_id: format!("ov{i}"),
                doc_token: None,
                untitled_index: (i + 1) as u32,
                orphan_file_name: None,
                is_dirty: true,
                base_mtime_ms: None,
                eol: "LF".to_string(),
                has_bom: false,
                view: sample_view("source", 1, 0.0, 0.0),
                draft_action: DraftSyncAction::Keep {
                    expected_draft_id: format!("ov{i}-r1"),
                    revision: 1,
                },
            })
            .collect();
        let p_res = mgr1
            .persist_session_in_dir(
                &canonical_cfg,
                "main",
                keep_first_32,
                Some("ov0".to_string()),
                &MdAssetRegistry::default(),
            )
            .unwrap();
        assert!(p_res.all_dirty_persisted);
        assert!(drafts_dir.join("ov64-r1.md").exists());
        assert!(drafts_dir.join("ov65-r1.md").exists());
        assert!(!drafts_dir.join("ov32-r1.md").exists());

        // After process restart, ov64 & ov65 restore intact alongside ov0..ov31.
        drop(mgr1);
        let mgr2 = SessionManager::default();
        let restored2 = mgr2
            .restore_session_in_dir(&canonical_cfg, "main", &MdAssetRegistry::default())
            .unwrap();
        assert_eq!(restored2.tabs.len(), MAX_SESSION_TABS + 2);
        assert!(restored2
            .tabs
            .iter()
            .any(|t| t.entry_id == "ov64" && t.current_markdown == "body 64"));
        assert!(restored2
            .tabs
            .iter()
            .any(|t| t.entry_id == "ov65" && t.current_markdown == "body 65"));
        drop(mgr2);

        let _ = fs::remove_dir_all(&base);
    }
}
