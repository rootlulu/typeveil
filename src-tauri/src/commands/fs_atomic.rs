use crate::commands::prefs::PrefsManager;
use crate::license::LicenseManager;
use crate::protocol::mdasset::{
    infer_safe_image_mime, ActiveDocScope, MdAssetRegistry, RenamedTabPayload, VerifiedNodeId,
};
use crate::window_setup::WindowLifecycleRegistry;
use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;
use tauri::{AppHandle, Manager, State, Window};

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);
static DROP_BATCH_SEQ: AtomicU64 = AtomicU64::new(1);
const MAX_PENDING_OPENED_FILES: usize = 64;
const MAX_OPENED_BATCH_SIZE: usize = 32;
pub(crate) const MAX_EXTERNAL_DOC_BYTES: u64 = 64 * 1024 * 1024;
pub(crate) const MAX_IMAGE_BYTES: u64 = 32 * 1024 * 1024;
pub(crate) const MAX_MDASSET_BYTES: u64 = 64 * 1024 * 1024;
const MAX_EXPORT_IMAGES_COUNT: usize = 256;
const MAX_EXPORT_IMAGES_TOTAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_WORKSPACE_DIR_ENTRIES: usize = 5_000;
const MAX_WORKSPACE_DIR_SCANNED: usize = 20_000;
const MAX_SUBTREE_SCAN_DEPTH: usize = 64;
const MAX_SUBTREE_SCAN_NODES: usize = 50_000;

#[derive(Default)]
pub struct SingleWindowSaveLock(pub Mutex<()>);

#[derive(Default)]
struct PendingOpenedState {
    cli_seeded: bool,
    queue: VecDeque<PathBuf>,
}

/// Holds OS-delivered external open requests (macOS `RunEvent::Opened` & one-time CLI args).
/// Never accepts arbitrary frontend paths; entries are bounded and verified by handle on drain.
#[derive(Clone, Default)]
pub struct PendingOpenedFiles {
    inner: Arc<Mutex<PendingOpenedState>>,
}

pub(crate) fn is_allowed_document_path(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|ext| matches!(ext.to_ascii_lowercase().as_str(), "md" | "markdown" | "mdown" | "txt"))
        .unwrap_or(false)
}

impl PendingOpenedFiles {
    pub fn enqueue_external_paths(&self, raw_paths: &[PathBuf]) -> usize {
        let Ok(mut state) = self.inner.lock() else {
            return 0;
        };
        let mut added = 0usize;
        for raw in raw_paths.iter().take(MAX_OPENED_BATCH_SIZE) {
            if state.queue.len() >= MAX_PENDING_OPENED_FILES {
                break;
            }
            if !is_allowed_document_path(raw) {
                continue;
            }
            let normalized = normalize_macos_system_symlink_prefix(raw);
            if state.queue.iter().any(|existing| existing == &normalized) {
                continue;
            }
            state.queue.push_back(normalized);
            added += 1;
        }
        added
    }

    pub fn seed_cli_args_once(&self) {
        let Ok(mut state) = self.inner.lock() else {
            return;
        };
        if state.cli_seeded {
            return;
        }
        state.cli_seeded = true;
        let cwd = std::env::current_dir().ok();
        for arg in std::env::args_os().skip(1).take(MAX_OPENED_BATCH_SIZE) {
            if state.queue.len() >= MAX_PENDING_OPENED_FILES {
                break;
            }
            let raw = PathBuf::from(arg);
            if raw.as_os_str().to_string_lossy().starts_with('-')
                || !is_allowed_document_path(&raw)
            {
                continue;
            }
            // Anchor relative CLI args against process cwd without canonicalizing or lexically collapsing `..`,
            // so every traversed ancestor segment (including before `..`) stays subject to `O_NOFOLLOW` verification.
            let anchored = if raw.is_absolute() {
                raw
            } else {
                let Some(ref base) = cwd else {
                    continue;
                };
                base.join(raw)
            };
            let normalized = normalize_macos_system_symlink_prefix(&anchored);
            if state.queue.iter().any(|existing| existing == &normalized) {
                continue;
            }
            state.queue.push_back(normalized);
        }
    }

    pub fn has_pending(&self) -> bool {
        self.inner
            .lock()
            .map(|state| !state.queue.is_empty())
            .unwrap_or(false)
    }

    pub fn pop_front_with_more(&self) -> Option<(PathBuf, bool)> {
        let mut state = self.inner.lock().ok()?;
        let item = state.queue.pop_front()?;
        let has_more = !state.queue.is_empty();
        Some((item, has_more))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingOpenedDocStep {
    pub status: &'static str,
    pub document: Option<DocumentPayload>,
    pub error: Option<String>,
    pub has_more: bool,
}

#[derive(Default)]
struct DroppedBatch {
    folders: HashMap<PathBuf, VerifiedNodeId>,
    documents: HashMap<PathBuf, VerifiedNodeId>,
    images: HashMap<PathBuf, VerifiedNodeId>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct NativeFileDropPayload {
    pub batch_id: u64,
    pub folders: Vec<String>,
    pub documents: Vec<String>,
    pub images: Vec<String>,
}

/// Strictly confines OS-dropped paths per window and batch ID, recording exact node identity and verifying zero symlinks.
#[derive(Clone, Default)]
pub struct DroppedPathAllowlist {
    inner: Arc<Mutex<HashMap<String, VecDeque<(u64, DroppedBatch)>>>>,
}

impl DroppedPathAllowlist {
    pub fn register_dropped_paths(
        &self,
        window_label: &str,
        raw_paths: &[PathBuf],
    ) -> NativeFileDropPayload {
        let batch_id = DROP_BATCH_SEQ.fetch_add(1, Ordering::Relaxed);
        let mut payload = NativeFileDropPayload {
            batch_id,
            ..Default::default()
        };
        let mut batch = DroppedBatch::default();

        for raw in raw_paths.iter().take(32) {
            let normalized_raw = normalize_macos_system_symlink_prefix(raw);
            let Ok(raw_meta) = verify_full_path_chain_no_symlinks(&normalized_raw) else {
                continue;
            };
            if raw_meta.is_dir() {
                #[cfg(windows)]
                let (_pin_guard, raw_id) = {
                    let Ok((pin_file, pin_meta)) = open_pinned_windows_dir(&normalized_raw) else {
                        continue;
                    };
                    if is_symlink_or_reparse(&pin_meta) || !pin_meta.is_dir() {
                        continue;
                    }
                    let Ok(id) = VerifiedNodeId::from_open_file(&pin_file, &pin_meta) else {
                        continue;
                    };
                    (pin_file, id)
                };
                #[cfg(not(windows))]
                let raw_id = {
                    let Ok(id) = VerifiedNodeId::from_dir_path_nofollow(&normalized_raw) else {
                        continue;
                    };
                    id
                };
                if verify_full_path_chain_no_symlinks(&normalized_raw).is_err() {
                    continue;
                }
                let Ok(canonical) = fs::canonicalize(&normalized_raw) else {
                    continue;
                };
                if verify_full_path_chain_no_symlinks(&canonical).is_err()
                    || verify_full_path_chain_no_symlinks(&normalized_raw).is_err()
                {
                    continue;
                }
                let Ok(canon_id) = VerifiedNodeId::from_dir_path_nofollow(&canonical) else {
                    continue;
                };
                if canon_id != raw_id {
                    continue;
                }
                let s = canonical.to_string_lossy().to_string();
                batch.folders.insert(canonical, canon_id);
                payload.folders.push(s);
            } else if raw_meta.is_file() {
                let Ok((raw_file, raw_fh_meta)) = open_file_nofollow(&normalized_raw) else {
                    continue;
                };
                let Ok(raw_id) = VerifiedNodeId::from_open_file(&raw_file, &raw_fh_meta) else {
                    continue;
                };
                if verify_full_path_chain_no_symlinks(&normalized_raw).is_err() {
                    continue;
                }
                let Ok(canonical) = fs::canonicalize(&normalized_raw) else {
                    continue;
                };
                if verify_full_path_chain_no_symlinks(&canonical).is_err()
                    || verify_full_path_chain_no_symlinks(&normalized_raw).is_err()
                {
                    continue;
                }
                let Ok((canon_file, canon_fh_meta)) = open_file_nofollow(&canonical) else {
                    continue;
                };
                let Ok(canon_id) = VerifiedNodeId::from_open_file(&canon_file, &canon_fh_meta)
                else {
                    continue;
                };
                if canon_id != raw_id {
                    continue;
                }
                let ext = canonical
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if matches!(ext.as_str(), "md" | "markdown" | "mdown" | "txt") {
                    let s = canonical.to_string_lossy().to_string();
                    batch.documents.insert(canonical, canon_id);
                    payload.documents.push(s);
                } else if matches!(
                    ext.as_str(),
                    "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "avif"
                ) {
                    let s = canonical.to_string_lossy().to_string();
                    batch.images.insert(canonical, canon_id);
                    payload.images.push(s);
                }
                drop(canon_file);
                drop(raw_file);
            }
        }

        if !payload.folders.is_empty()
            || !payload.documents.is_empty()
            || !payload.images.is_empty()
        {
            if let Ok(mut guard) = self.inner.lock() {
                let queue = guard.entry(window_label.to_string()).or_default();
                while queue.len() >= 16 {
                    queue.pop_front();
                }
                queue.push_back((batch_id, batch));
            }
        }
        payload
    }

    pub fn take_folder(
        &self,
        window_label: &str,
        batch_id: u64,
        raw_path: &str,
    ) -> Option<(PathBuf, VerifiedNodeId)> {
        let key = PathBuf::from(raw_path);
        let mut guard = self.inner.lock().ok()?;
        let queue = guard.get_mut(window_label)?;
        let (_, batch) = queue.iter_mut().find(|(id, _)| *id == batch_id)?;
        batch.folders.remove_entry(&key)
    }

    pub fn take_document(
        &self,
        window_label: &str,
        batch_id: u64,
        raw_path: &str,
    ) -> Option<(PathBuf, VerifiedNodeId)> {
        let key = PathBuf::from(raw_path);
        let mut guard = self.inner.lock().ok()?;
        let queue = guard.get_mut(window_label)?;
        let (_, batch) = queue.iter_mut().find(|(id, _)| *id == batch_id)?;
        batch.documents.remove_entry(&key)
    }

    pub fn take_image(
        &self,
        window_label: &str,
        batch_id: u64,
        raw_path: &str,
    ) -> Option<(PathBuf, VerifiedNodeId)> {
        let key = PathBuf::from(raw_path);
        let mut guard = self.inner.lock().ok()?;
        let queue = guard.get_mut(window_label)?;
        let (_, batch) = queue.iter_mut().find(|(id, _)| *id == batch_id)?;
        batch.images.remove_entry(&key)
    }

    pub fn release_batch(&self, window_label: &str, batch_id: u64) {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(queue) = guard.get_mut(window_label) {
                queue.retain(|(id, _)| *id != batch_id);
            }
        }
    }
}

fn normalize_macos_system_symlink_prefix(path: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        for (sys_link, real_prefix) in [
            ("/var", "/private/var"),
            ("/tmp", "/private/tmp"),
            ("/etc", "/private/etc"),
        ] {
            if let Ok(rest) = path.strip_prefix(sys_link) {
                return Path::new(real_prefix).join(rest);
            }
        }
    }
    path.to_path_buf()
}

fn verify_full_path_chain_no_symlinks(path: &Path) -> Result<fs::Metadata, String> {
    let mut cur = PathBuf::new();
    let mut last_meta: Option<fs::Metadata> = None;
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => cur.push(p.as_os_str()),
            Component::RootDir => cur.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => return Err("拒绝包含上级目录跳转的路径".to_string()),
            Component::Normal(seg) => {
                cur.push(seg);
                let meta =
                    fs::symlink_metadata(&cur).map_err(|_| "校验路径组件元数据失败".to_string())?;
                if is_symlink_or_reparse(&meta) {
                    return Err("拒绝访问包含符号链接或目录联接的路径".to_string());
                }
                last_meta = Some(meta);
            }
        }
    }
    if let Some(m) = last_meta {
        Ok(m)
    } else {
        let root_meta =
            fs::symlink_metadata(&cur).map_err(|_| "校验目标根目录元数据失败".to_string())?;
        if is_symlink_or_reparse(&root_meta) {
            return Err("拒绝访问符号链接或目录联接路径".to_string());
        }
        Ok(root_meta)
    }
}

#[cfg(windows)]
pub(crate) fn verify_windows_handle_matches_path(
    file: &fs::File,
    expected: &Path,
) -> Result<(), String> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::os::windows::io::AsRawHandle;

    const FILE_NAME_NORMALIZED: u32 = 0x0;
    const VOLUME_NAME_DOS: u32 = 0x0;
    extern "system" {
        fn GetFinalPathNameByHandleW(
            hfile: *mut std::ffi::c_void,
            lpsz_file_path: *mut u16,
            cch_file_path: u32,
            dw_flags: u32,
        ) -> u32;
    }

    let flags = FILE_NAME_NORMALIZED | VOLUME_NAME_DOS;
    let needed = unsafe {
        GetFinalPathNameByHandleW(file.as_raw_handle(), std::ptr::null_mut(), 0, flags)
    };
    if needed == 0 || needed > 32_768 {
        return Err("校验 Windows 文件句柄真实路径失败".to_string());
    }
    let mut buf = vec![0u16; needed as usize];
    let written = unsafe {
        GetFinalPathNameByHandleW(file.as_raw_handle(), buf.as_mut_ptr(), needed, flags)
    };
    if written == 0 || written >= needed {
        return Err("读取 Windows 文件句柄真实路径失败".to_string());
    }
    let actual_os = OsString::from_wide(&buf[..written as usize]);
    let actual_norm = strip_windows_verbatim_prefix(Path::new(&actual_os))
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase();
    let expected_norm = strip_windows_verbatim_prefix(expected)
        .replace('/', "\\")
        .trim_end_matches('\\')
        .to_ascii_lowercase();
    if actual_norm != expected_norm {
        return Err("检测到符号链接、目录联接或目标路径在打开期间被替换".to_string());
    }
    Ok(())
}

pub(crate) fn open_file_nofollow(path: &Path) -> Result<(fs::File, fs::Metadata), String> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(unix_openat::OPEN_NOFOLLOW_NONBLOCK_FLAGS);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // Check symlink_metadata first (std detects symlinks & junctions while allowing OneDrive cloud files).
        let pre_meta =
            fs::symlink_metadata(path).map_err(|e| format!("读取目标文件元数据失败: {e}"))?;
        if is_symlink_or_reparse(&pre_meta) || !pre_meta.is_file() {
            return Err("拒绝读取符号链接、目录联接或非普通文件".to_string());
        }
        const FILE_SHARE_READ_WRITE_NO_DELETE: u32 = 0x0000_0001 | 0x0000_0002;
        opts.share_mode(FILE_SHARE_READ_WRITE_NO_DELETE);
    }
    let file = opts.open(path).map_err(|e| format!("打开目标文件失败: {e}"))?;
    #[cfg(windows)]
    verify_windows_handle_matches_path(&file, path)?;
    let meta = file
        .metadata()
        .map_err(|e| format!("读取已打开文件句柄元数据失败: {e}"))?;
    if is_symlink_or_reparse(&meta) || !meta.is_file() {
        return Err("拒绝读取符号链接、目录联接或非普通文件".to_string());
    }
    Ok((file, meta))
}

fn format_byte_limit(max_bytes: u64) -> String {
    if max_bytes >= 1024 * 1024 {
        format!("{} MiB", max_bytes / (1024 * 1024))
    } else {
        format!("{} KiB", (max_bytes / 1024).max(1))
    }
}

pub(crate) fn read_file_handle_bounded(
    file: fs::File,
    meta: &fs::Metadata,
    max_bytes: u64,
    label: &str,
) -> Result<Vec<u8>, String> {
    if meta.len() > max_bytes {
        return Err(format!(
            "{label}体积超过上限（最大 {}）",
            format_byte_limit(max_bytes)
        ));
    }
    let cap = (meta.len().min(max_bytes) as usize).min(4 * 1024 * 1024);
    let mut buf = Vec::with_capacity(cap);
    let mut limited = file.take(max_bytes.saturating_add(1));
    limited
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取{label}失败: {e}"))?;
    if buf.len() as u64 > max_bytes {
        return Err(format!(
            "{label}体积超过上限（最大 {}）",
            format_byte_limit(max_bytes)
        ));
    }
    Ok(buf)
}

pub(crate) fn read_file_nofollow_bounded(
    path: &Path,
    max_bytes: u64,
    label: &str,
) -> Result<(Vec<u8>, fs::Metadata), String> {
    let (file, meta) = open_file_nofollow(path)?;
    let bytes = read_file_handle_bounded(file, &meta, max_bytes, label)?;
    Ok((bytes, meta))
}

fn metadata_mtime_ms(meta: &fs::Metadata) -> Result<u64, String> {
    let modified = meta
        .modified()
        .map_err(|e| format!("读取文件修改时间失败: {e}"))?;
    let dur = modified
        .duration_since(UNIX_EPOCH)
        .map_err(|_| "文件修改时间早于 Unix 纪元".to_string())?;
    Ok(dur.as_millis() as u64)
}

fn rename_with_windows_retry(src: &Path, dst: &Path) -> std::io::Result<()> {
    let mut last_err = None;
    for attempt in 0..4 {
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(e) => {
                let retryable = cfg!(windows)
                    && matches!(e.raw_os_error(), Some(5 | 32 | 33));
                if !retryable || attempt == 3 {
                    return Err(e);
                }
                last_err = Some(e);
                std::thread::sleep(std::time::Duration::from_millis(30 * (attempt + 1) as u64));
            }
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::new(std::io::ErrorKind::Other, "rename failed")))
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

fn sync_parent_dir_best_effort(parent: &Path) {
    #[cfg(unix)]
    {
        if let Ok(dir) = fs::File::open(parent) {
            let _ = dir.sync_all();
        }
    }
    #[cfg(not(unix))]
    let _ = parent;
}

pub(crate) fn path_eq_or_strip_prefix(candidate: &Path, base: &Path) -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        let cand_owned = PathBuf::from(strip_windows_verbatim_prefix(candidate));
        let base_owned = PathBuf::from(strip_windows_verbatim_prefix(base));
        let cand_comps: Vec<Component<'_>> = cand_owned.components().collect();
        let base_comps: Vec<Component<'_>> = base_owned.components().collect();
        if cand_comps.len() < base_comps.len() {
            return None;
        }
        for (c, b) in cand_comps.iter().zip(base_comps.iter()) {
            let matched = match (c, b) {
                (Component::Normal(cs), Component::Normal(bs)) => cs
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&bs.to_string_lossy()),
                (Component::Prefix(cp), Component::Prefix(bp)) => cp
                    .as_os_str()
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&bp.as_os_str().to_string_lossy()),
                _ => c == b,
            };
            if !matched {
                return None;
            }
        }
        let mut rel = PathBuf::new();
        for comp in &cand_comps[base_comps.len()..] {
            rel.push(comp.as_os_str());
        }
        Some(rel)
    }
    #[cfg(target_os = "macos")]
    {
        if candidate == base {
            return Some(PathBuf::new());
        }
        if let Ok(rel) = candidate.strip_prefix(base) {
            return Some(rel.to_path_buf());
        }
        // On macOS, APFS volumes may be case-sensitive or case-insensitive: only accept
        // an ASCII case-insensitive prefix match when both paths currently resolve to the same inode.
        use std::os::unix::fs::MetadataExt;
        let cand_comps: Vec<Component<'_>> = candidate.components().collect();
        let base_comps: Vec<Component<'_>> = base.components().collect();
        if cand_comps.len() < base_comps.len() {
            return None;
        }
        let mut cand_prefix = PathBuf::new();
        for (c, b) in cand_comps.iter().zip(base_comps.iter()) {
            let matched = match (c, b) {
                (Component::Normal(cs), Component::Normal(bs)) => cs
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&bs.to_string_lossy()),
                _ => c == b,
            };
            if !matched {
                return None;
            }
            cand_prefix.push(c.as_os_str());
        }
        let (Ok(cand_meta), Ok(base_meta)) = (
            fs::symlink_metadata(&cand_prefix),
            fs::symlink_metadata(base),
        ) else {
            return None;
        };
        if cand_meta.dev() != base_meta.dev() || cand_meta.ino() != base_meta.ino() {
            return None;
        }
        if cand_meta.nlink() > 1
            && cand_prefix.parent() == base.parent()
            && !are_same_case_only_entry(&cand_prefix, base)
        {
            return None;
        }
        let mut rel = PathBuf::new();
        for comp in &cand_comps[base_comps.len()..] {
            rel.push(comp.as_os_str());
        }
        Some(rel)
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        if candidate == base {
            Some(PathBuf::new())
        } else {
            candidate.strip_prefix(base).ok().map(Path::to_path_buf)
        }
    }
}

fn spawn_detached_reaped(cmd: &mut std::process::Command, err_label: &str) -> Result<(), String> {
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("{err_label}: {e}"))?;
    #[cfg(unix)]
    {
        let _ = std::thread::Builder::new()
            .name("typeveil-reap".to_string())
            .spawn(move || {
                let _ = child.wait();
            });
    }
    #[cfg(not(unix))]
    let _ = &mut child;
    Ok(())
}

fn write_reader_atomic_bounded<R: Read>(
    target: &Path,
    reader: &mut R,
    max_bytes: u64,
) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "目标路径缺少父目录".to_string())?;
    let existing_perms = fs::metadata(target).ok().map(|m| m.permissions());
    if let Some(ref perms) = existing_perms {
        if perms.readonly() {
            return Err("目标文件为只读，无法覆盖保存".to_string());
        }
    }
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("asset");
    let safe_prefix = truncate_utf8_prefix(file_name, 140);
    let nonce = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let tmp_path = parent.join(format!(".{safe_prefix}.typeveil-{pid}-{nonce}.tmp"));

    let mut open_opts = OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    if existing_perms.is_some() {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.mode(0o600);
    }
    let mut file = open_opts
        .open(&tmp_path)
        .map_err(|e| format!("创建临时文件失败: {e}"))?;

    let write_res = (|| -> Result<(), String> {
        let mut limited = reader.take(max_bytes.saturating_add(1));
        let copied = std::io::copy(&mut limited, &mut file)
            .map_err(|e| format!("流式写入临时文件失败: {e}"))?;
        if copied > max_bytes {
            return Err(format!(
                "文件体积超过上限（最大 {}）",
                format_byte_limit(max_bytes)
            ));
        }
        if let Some(perms) = existing_perms {
            file.set_permissions(perms)
                .map_err(|e| format!("恢复目标文件权限失败: {e}"))?;
        }
        file.sync_all()
            .map_err(|e| format!("同步临时文件落盘失败: {e}"))?;
        drop(file);
        rename_with_windows_retry(&tmp_path, target)
            .map_err(|e| format!("替换目标文件失败: {e}"))?;
        sync_parent_dir_best_effort(parent);
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentPayload {
    pub path: String,
    pub dir_path: String,
    pub workspace_root: String,
    pub content: String,
    pub eol: String,
    pub has_bom: bool,
    pub mtime_ms: u64,
    pub doc_token: String,
    pub byte_len: usize,
    pub line_count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveResultPayload {
    pub saved: bool,
    pub path: Option<String>,
    pub dir_path: Option<String>,
    pub workspace_root: Option<String>,
    pub mtime_ms: Option<u64>,
    pub doc_token: Option<String>,
    pub saved_revision: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalCheckResult {
    pub exists: bool,
    pub changed: bool,
    pub current_mtime_ms: Option<u64>,
    pub check_failed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryItem {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RenameEntryResult {
    pub new_path: String,
    pub renamed_tabs: Vec<RenamedTabPayload>,
    pub recent_files: Option<Vec<String>>,
    pub warning: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteEntryResult {
    pub deleted_active: bool,
    pub deleted_doc_tokens: Vec<String>,
    pub recent_files: Option<Vec<String>>,
    pub error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveDocumentArgs {
    pub session_id: u64,
    pub expected_doc_token: Option<String>,
    pub save_as: bool,
    pub suggested_name: String,
    pub content: String,
    pub eol: String,
    pub has_bom: bool,
    pub revision: u64,
    #[serde(default)]
    pub expected_mtime_ms: Option<u64>,
    #[serde(default)]
    pub force_overwrite: bool,
}

pub fn detect_text_meta(raw: &[u8]) -> Result<(String, &'static str, bool), String> {
    let (has_bom, body) = if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
        (true, &raw[3..])
    } else {
        (false, raw)
    };
    let text = std::str::from_utf8(body).map_err(|_| "文件不是有效的 UTF-8 编码文本".to_string())?;
    let eol = if text.contains("\r\n") { "CRLF" } else { "LF" };
    let normalized = if eol == "CRLF" {
        text.replace("\r\n", "\n")
    } else {
        text.to_string()
    };
    Ok((normalized, eol, has_bom))
}

pub fn encode_text_with_meta(content_lf: &str, eol: &str, has_bom: bool) -> Vec<u8> {
    let normalized = content_lf.replace("\r\n", "\n");
    let body = if eol.eq_ignore_ascii_case("CRLF") {
        normalized.replace('\n', "\r\n")
    } else {
        normalized
    };
    let mut out = Vec::with_capacity(body.len() + if has_bom { 3 } else { 0 });
    if has_bom {
        out.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    out.extend_from_slice(body.as_bytes());
    out
}

pub fn file_mtime_ms(path: &Path) -> Result<u64, String> {
    let meta = fs::metadata(path).map_err(|e| format!("读取文件元数据失败: {e}"))?;
    let modified = meta
        .modified()
        .map_err(|e| format!("读取文件修改时间失败: {e}"))?;
    let dur = modified.duration_since(UNIX_EPOCH).unwrap_or_default();
    Ok(dur.as_millis() as u64)
}

fn write_bytes_atomic_with_mode(
    target: &Path,
    data: &[u8],
    private_0600: bool,
) -> Result<(), String> {
    let parent = target
        .parent()
        .ok_or_else(|| "目标路径缺少父目录".to_string())?;
    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("document.md");
    let safe_prefix = truncate_utf8_prefix(file_name, 140);
    let existing_perms = fs::metadata(target).ok().map(|m| m.permissions());
    if !private_0600 {
        if let Some(ref perms) = existing_perms {
            if perms.readonly() {
                return Err("目标文件为只读，无法覆盖保存".to_string());
            }
        }
    }

    let nonce = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let tmp_path = parent.join(format!(".{safe_prefix}.typeveil-{pid}-{nonce}.tmp"));

    let mut open_opts = OpenOptions::new();
    open_opts.write(true).create_new(true);
    #[cfg(unix)]
    if private_0600 || existing_perms.is_some() {
        use std::os::unix::fs::OpenOptionsExt;
        open_opts.mode(0o600);
    }

    // Create temp file outside cleanup guard so pre-existing collisions are never deleted.
    let mut file = open_opts
        .open(&tmp_path)
        .map_err(|e| format!("创建临时文件失败: {e}"))?;

    let write_res = (|| -> Result<(), String> {
        file.write_all(data)
            .map_err(|e| format!("写入临时文件失败: {e}"))?;
        if !private_0600 {
            if let Some(perms) = existing_perms {
                if !perms.readonly() {
                    file.set_permissions(perms)
                        .map_err(|e| format!("恢复目标文件权限失败: {e}"))?;
                }
            }
        }
        file.sync_all()
            .map_err(|e| format!("同步临时文件落盘失败: {e}"))?;
        drop(file);
        rename_with_windows_retry(&tmp_path, target)
            .map_err(|e| format!("替换目标文件失败（可能被其他程序占用或只读）: {e}"))?;
        sync_parent_dir_best_effort(parent);
        Ok(())
    })();

    if write_res.is_err() {
        #[cfg(windows)]
        if let Ok(mut p) = fs::metadata(&tmp_path).map(|m| m.permissions()) {
            if p.readonly() {
                p.set_readonly(false);
                let _ = fs::set_permissions(&tmp_path, p);
            }
        }
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

pub fn write_bytes_atomic(target: &Path, data: &[u8]) -> Result<(), String> {
    write_bytes_atomic_with_mode(target, data, false)
}

pub(crate) fn write_private_bytes_atomic(target: &Path, data: &[u8]) -> Result<(), String> {
    write_bytes_atomic_with_mode(target, data, true)
}

fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    // Rust std on Windows already filters FILE_ATTRIBUTE_REPARSE_POINT specifically for
    // IO_REPARSE_TAG_SYMLINK & IO_REPARSE_TAG_MOUNT_POINT while allowing OneDrive Cloud Files tags.
    meta.file_type().is_symlink()
}

fn prepare_verified_assets_dir(scope: &ActiveDocScope) -> Result<PathBuf, String> {
    verify_full_path_chain_no_symlinks(&scope.canonical_dir)?;
    let expected_dir_id = scope
        .parent_dir_id
        .as_ref()
        .ok_or_else(|| "文档父目录身份缺失，已取消图片写入".to_string())?;
    let live_dir_id = VerifiedNodeId::from_dir_path_nofollow(&scope.canonical_dir)?;
    if &live_dir_id != expected_dir_id {
        return Err("检测到文档所在目录被外部替换，已中止图片写入".to_string());
    }

    let assets_dir = scope.canonical_dir.join("assets");
    match fs::symlink_metadata(&assets_dir) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err("拒绝向符号链接或非目录 assets 路径写入图片".to_string());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => match fs::create_dir(&assets_dir) {
            Ok(()) => {}
            Err(ce) if ce.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(ce) => return Err(format!("创建 assets 目录失败: {ce}")),
        },
        Err(e) => return Err(format!("校验 assets 目录失败: {e}")),
    }

    let assets_meta =
        fs::symlink_metadata(&assets_dir).map_err(|e| format!("校验 assets 目录失败: {e}"))?;
    if is_symlink_or_reparse(&assets_meta) || !assets_meta.is_dir() {
        return Err("拒绝向符号链接或非目录 assets 路径写入图片".to_string());
    }
    let canonical_assets =
        fs::canonicalize(&assets_dir).map_err(|e| format!("校验 assets 目录失败: {e}"))?;
    if !canonical_assets.starts_with(&scope.canonical_dir) {
        return Err("拒绝向越界符号链接 assets 目录写入图片".to_string());
    }
    Ok(canonical_assets)
}

pub(crate) fn validate_single_normal_filename(raw: &str) -> Result<&str, String> {
    if raw.chars().any(|c| c.is_control()) {
        return Err("名称不能包含控制字符".to_string());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('.') || trimmed.ends_with('.') {
        return Err("请输入合法的名称（不能为空，且不能以点号开头或结尾）".to_string());
    }
    if trimmed
        .chars()
        .any(|c| matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*'))
    {
        return Err("名称包含系统保留或非法路径字符".to_string());
    }
    let stem_upper = trimmed
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_uppercase();
    if matches!(
        stem_upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "CONIN$"
            | "CONOUT$"
            | "CLOCK$"
            | "COM0"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "COM\u{00B9}"
            | "COM\u{00B2}"
            | "COM\u{00B3}"
            | "LPT0"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
            | "LPT\u{00B9}"
            | "LPT\u{00B2}"
            | "LPT\u{00B3}"
    ) {
        return Err("名称不能使用系统保留设备名".to_string());
    }
    let mut comps = Path::new(trimmed).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) => Ok(trimmed),
        _ => Err("请输入单个合法名称（不含路径或盘符前缀）".to_string()),
    }
}

pub(crate) struct VerifiedWorkspaceDir {
    pub(crate) path: std::path::PathBuf,
    #[cfg(windows)]
    _pins: Vec<fs::File>,
    #[cfg(unix)]
    chain_ids: Vec<(u64, u64)>,
}

impl VerifiedWorkspaceDir {
    fn reverify_chain(&self, workspace_root: &Path) -> Result<(), String> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let rel = self
                .path
                .strip_prefix(workspace_root)
                .map_err(|_| "目录链越出工作区".to_string())?;
            let mut cur = workspace_root.to_path_buf();
            let root_meta =
                fs::symlink_metadata(&cur).map_err(|_| "复核工作区根目录失败".to_string())?;
            if is_symlink_or_reparse(&root_meta)
                || !root_meta.is_dir()
                || self.chain_ids.first() != Some(&(root_meta.dev(), root_meta.ino()))
            {
                return Err("检测到工作区根目录状态变更，操作已中止".to_string());
            }
            for (idx, comp) in rel.components().enumerate() {
                let Component::Normal(seg) = comp else {
                    return Err("目录链包含非常规组件".to_string());
                };
                cur.push(seg);
                let meta =
                    fs::symlink_metadata(&cur).map_err(|_| "复核目录链节点失败".to_string())?;
                if is_symlink_or_reparse(&meta)
                    || !meta.is_dir()
                    || self.chain_ids.get(idx + 1) != Some(&(meta.dev(), meta.ino()))
                {
                    return Err("检测到中间目录在操作期间被替换，操作已中止".to_string());
                }
            }
        }
        #[cfg(not(unix))]
        {
            let _ = workspace_root;
        }
        Ok(())
    }
}

fn strip_workspace_prefix_lexical(
    workspace_root: &Path,
    candidate: &Path,
) -> Result<std::path::PathBuf, String> {
    if let Ok(rel) = candidate.strip_prefix(workspace_root) {
        return Ok(rel.to_path_buf());
    }
    #[cfg(windows)]
    {
        let normalize = |p: &Path| -> String {
            strip_windows_verbatim_prefix(p).replace('/', "\\")
        };
        let root_str = normalize(workspace_root);
        let cand_str = normalize(candidate);
        let root_trim = root_str.trim_end_matches('\\');
        let root_low = root_trim.to_ascii_lowercase();
        let cand_low = cand_str.to_ascii_lowercase();
        if cand_low == root_low {
            return Ok(std::path::PathBuf::new());
        }
        if cand_low.starts_with(&root_low)
            && cand_str.as_bytes().get(root_trim.len()) == Some(&b'\\')
        {
            return Ok(std::path::PathBuf::from(&cand_str[root_trim.len() + 1..]));
        }
    }
    Err("拒绝操作当前工作区目录之外的路径".to_string())
}

#[cfg(windows)]
fn open_pinned_windows_dir(dir: &Path) -> Result<(fs::File, fs::Metadata), String> {
    use std::os::windows::fs::OpenOptionsExt;
    let sym_meta = fs::symlink_metadata(dir).map_err(|_| "目标工作区目录不可访问".to_string())?;
    if is_symlink_or_reparse(&sym_meta) || !sym_meta.is_dir() {
        return Err("拒绝通过符号链接或目录联接访问工作区".to_string());
    }
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_SHARE_READ_WRITE_NO_DELETE: u32 = 0x0000_0001 | 0x0000_0002;
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ_WRITE_NO_DELETE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(dir)
        .map_err(|_| "打开并锁定工作区目录失败".to_string())?;
    verify_windows_handle_matches_path(&file, dir)?;
    let meta = file
        .metadata()
        .map_err(|_| "读取工作区目录句柄元数据失败".to_string())?;
    Ok((file, meta))
}

pub(crate) fn verify_workspace_dir_strict(
    workspace_root: &Path,
    candidate_dir: &Path,
    expected_root_id: Option<&VerifiedNodeId>,
) -> Result<VerifiedWorkspaceDir, String> {
    let rel = strip_workspace_prefix_lexical(workspace_root, candidate_dir)?;
    for comp in rel.components() {
        if !matches!(comp, Component::Normal(_)) {
            return Err("拒绝包含非常规路径组件的工作区目录".to_string());
        }
    }

    let expected_id = expected_root_id
        .ok_or_else(|| "工作区根目录身份缺失，拒绝执行写入或定位操作".to_string())?;
    let mut cur = workspace_root.to_path_buf();
    #[cfg(windows)]
    let mut pins = Vec::new();
    #[cfg(unix)]
    let mut chain_ids = Vec::new();

    #[cfg(windows)]
    {
        let (f, root_meta) = open_pinned_windows_dir(&cur)?;
        if is_symlink_or_reparse(&root_meta) || !root_meta.is_dir() {
            return Err("工作区根目录状态异常".to_string());
        }
        let actual_root_id = VerifiedNodeId::from_open_file(&f, &root_meta)?;
        if &actual_root_id != expected_id {
            return Err("检测到工作区根目录身份变更，操作已中止".to_string());
        }
        pins.push(f);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let root_meta =
            fs::symlink_metadata(&cur).map_err(|_| "工作区根目录不可访问".to_string())?;
        if is_symlink_or_reparse(&root_meta) || !root_meta.is_dir() {
            return Err("工作区根目录状态异常".to_string());
        }
        if &VerifiedNodeId::from_unix_metadata(&root_meta) != expected_id {
            return Err("检测到工作区根目录身份变更，操作已中止".to_string());
        }
        chain_ids.push((root_meta.dev(), root_meta.ino()));
    }

    for comp in rel.components() {
        let Component::Normal(seg) = comp else {
            return Err("拒绝包含非常规路径组件的工作区目录".to_string());
        };
        cur.push(seg);
        #[cfg(windows)]
        {
            let (f, meta) = open_pinned_windows_dir(&cur)?;
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err("拒绝通过符号链接或目录联接访问工作区".to_string());
            }
            pins.push(f);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let meta =
                fs::symlink_metadata(&cur).map_err(|_| "目标目录不存在或不可访问".to_string())?;
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return Err("拒绝通过符号链接或目录联接访问工作区".to_string());
            }
            chain_ids.push((meta.dev(), meta.ino()));
        }
    }

    Ok(VerifiedWorkspaceDir {
        path: cur,
        #[cfg(windows)]
        _pins: pins,
        #[cfg(unix)]
        chain_ids,
    })
}

fn verify_workspace_entry_strict(
    workspace_root: &Path,
    raw_target: &Path,
    expected_root_id: Option<&VerifiedNodeId>,
) -> Result<(VerifiedWorkspaceDir, std::path::PathBuf, fs::Metadata), String> {
    let file_name = raw_target
        .file_name()
        .ok_or_else(|| "无效的目标路径".to_string())?;
    let mut leaf_comps = Path::new(file_name).components();
    if !matches!((leaf_comps.next(), leaf_comps.next()), (Some(Component::Normal(_)), None)) {
        return Err("无效的目标文件名组件".to_string());
    }
    let parent_raw = raw_target
        .parent()
        .ok_or_else(|| "无效的目标父目录".to_string())?;
    let verified_parent =
        verify_workspace_dir_strict(workspace_root, parent_raw, expected_root_id)?;
    let verified_target = verified_parent.path.join(file_name);
    if verified_target == workspace_root || !verified_target.starts_with(workspace_root) {
        return Err("拒绝操作工作区根目录或越界路径".to_string());
    }
    let meta =
        fs::symlink_metadata(&verified_target).map_err(|_| "目标文件或目录不存在".to_string())?;
    if is_symlink_or_reparse(&meta) {
        return Err("拒绝重命名或删除符号链接及目录联接".to_string());
    }
    Ok((verified_parent, verified_target, meta))
}

fn create_file_exclusive(target: &Path, data: &[u8]) -> Result<(), String> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    let mut file = opts.open(target).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            "同名文件已存在".to_string()
        } else {
            format!("创建文件失败: {e}")
        }
    })?;
    if let Err(e) = file.write_all(data).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(target);
        return Err(format!("写入新建文件失败: {e}"));
    }
    Ok(())
}

fn are_same_case_only_entry(a: &Path, b: &Path) -> bool {
    let (Some(pa), Some(pb), Some(na), Some(nb)) =
        (a.parent(), b.parent(), a.file_name(), b.file_name())
    else {
        return false;
    };
    if pa != pb
        || !na
            .to_string_lossy()
            .eq_ignore_ascii_case(&nb.to_string_lossy())
    {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(ma), Ok(mb)) = (fs::symlink_metadata(a), fs::symlink_metadata(b)) {
            if ma.dev() != mb.dev() || ma.ino() != mb.ino() {
                return false;
            }
            // Reject case-sensitive filesystems where `Foo.md` and `foo.md` are two distinct hard links.
            if ma.nlink() > 1 {
                if let Ok(rd) = fs::read_dir(pa) {
                    let na_str = na.to_string_lossy();
                    let matches = rd
                        .flatten()
                        .filter(|e| e.file_name().to_string_lossy().eq_ignore_ascii_case(&na_str))
                        .count();
                    if matches > 1 {
                        return false;
                    }
                }
            }
            return true;
        }
        false
    }
    #[cfg(not(unix))]
    {
        match (fs::canonicalize(a), fs::canonicalize(b)) {
            (Ok(ca), Ok(cb)) => ca == cb,
            _ => false,
        }
    }
}

fn is_hardlink_unsupported_os_err(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::Unsupported {
        return true;
    }
    #[cfg(windows)]
    {
        // ERROR_INVALID_FUNCTION (1), ERROR_NOT_SUPPORTED (50)
        matches!(err.raw_os_error(), Some(1 | 50))
    }
    #[cfg(target_os = "macos")]
    {
        // EPERM (1), ENOTSUP (45), EOPNOTSUPP (102)
        matches!(err.raw_os_error(), Some(1 | 45 | 102))
    }
    #[cfg(target_os = "linux")]
    {
        // EPERM (1), EOPNOTSUPP / ENOTSUP (95)
        matches!(err.raw_os_error(), Some(1 | 95))
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let _ = err;
        false
    }
}

fn rename_entry_no_overwrite(
    src: &Path,
    src_meta: &fs::Metadata,
    dest: &Path,
) -> Result<(), String> {
    if src == dest {
        return Ok(());
    }
    let same_underlying = are_same_case_only_entry(src, dest);
    if !same_underlying && fs::symlink_metadata(dest).is_ok() {
        return Err("目标名称已存在".to_string());
    }
    if src_meta.is_file() && !same_underlying {
        match fs::hard_link(src, dest) {
            Ok(()) => {
                if let Err(e) = fs::remove_file(src) {
                    let _ = fs::remove_file(dest);
                    return Err(format!("重命名清理原文件失败: {e}"));
                }
                return Ok(());
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err("目标名称已存在".to_string());
            }
            Err(e) if is_hardlink_unsupported_os_err(&e) => {
                // FAT32/exFAT/SMB/NAS/cloud filesystems do not support hard links; verify dest still absent and fall back to rename.
                if fs::symlink_metadata(dest).is_ok() {
                    return Err("目标名称已存在".to_string());
                }
            }
            Err(e) => {
                return Err(format!("安全重命名失败: {e}"));
            }
        }
    }
    rename_with_windows_retry(src, dest).map_err(|e| {
        if e.kind() == std::io::ErrorKind::AlreadyExists {
            "目标名称已存在".to_string()
        } else {
            format!("重命名失败: {e}")
        }
    })
}

fn assert_same_node_identity(expected: &fs::Metadata, actual: &fs::Metadata) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if expected.dev() != actual.dev() || expected.ino() != actual.ino() {
            return Err("检测到目标路径在操作期间发生外部替换，已中止删除".to_string());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if expected.file_attributes() != actual.file_attributes()
            || expected.creation_time() != actual.creation_time()
            || expected.file_size() != actual.file_size()
        {
            return Err("检测到目标路径在操作期间发生外部替换，已中止删除".to_string());
        }
    }
    Ok(())
}

fn ensure_no_symlinks_in_subtree(dir: &Path) -> Result<(), String> {
    let mut stack: Vec<(PathBuf, usize)> = vec![(dir.to_path_buf(), 0)];
    let mut visited: usize = 0;
    while let Some((cur_dir, depth)) = stack.pop() {
        if depth > MAX_SUBTREE_SCAN_DEPTH {
            return Err("目录层级过深（超过 64 层），已拒绝递归删除".to_string());
        }
        let rd = fs::read_dir(&cur_dir).map_err(|e| format!("扫描待删除目录失败: {e}"))?;
        for item in rd {
            visited = visited.saturating_add(1);
            if visited > MAX_SUBTREE_SCAN_NODES {
                return Err("目录内文件数量超过安全上限（50,000），请使用系统文件管理器删除".to_string());
            }
            let entry = item.map_err(|e| format!("枚举目录项失败: {e}"))?;
            let child_path = cur_dir.join(entry.file_name());
            let child_meta = fs::symlink_metadata(&child_path)
                .map_err(|e| format!("读取子项元数据失败: {e}"))?;
            if is_symlink_or_reparse(&child_meta) {
                return Err("目录中包含符号链接或目录联接，已拒绝递归删除".to_string());
            }
            if child_meta.is_dir() {
                stack.push((child_path, depth + 1));
            }
        }
    }
    Ok(())
}

pub(crate) fn load_document_internal(
    window_label: &str,
    path: &Path,
    asset_registry: &MdAssetRegistry,
    inherit_workspace_root: bool,
) -> Result<DocumentPayload, String> {
    let canonical_path =
        fs::canonicalize(path).map_err(|e| format!("规范化文件路径失败: {e}"))?;
    let (raw, meta) = read_file_nofollow_bounded(&canonical_path, MAX_EXTERNAL_DOC_BYTES, "文档")?;
    let byte_len = raw.len();
    let (content, eol, has_bom) = detect_text_meta(&raw)?;
    let line_count = content.bytes().filter(|&b| b == b'\n').count() + 1;
    let mtime_ms = metadata_mtime_ms(&meta)?;
    let doc_token = asset_registry.authorize_document(
        window_label,
        &canonical_path,
        inherit_workspace_root,
        true,
    )?;
    let scope = asset_registry.get_doc_scope_by_token(window_label, &doc_token);
    let workspace_root = scope
        .as_ref()
        .map(|s| s.workspace_root.to_string_lossy().to_string())
        .unwrap_or_default();
    let dir_path = scope
        .as_ref()
        .map(|s| s.canonical_dir.to_string_lossy().to_string())
        .or_else(|| {
            canonical_path
                .parent()
                .map(|p| p.to_string_lossy().to_string())
        })
        .unwrap_or_default();
    Ok(DocumentPayload {
        path: canonical_path.to_string_lossy().to_string(),
        dir_path,
        workspace_root,
        content,
        eol: eol.to_string(),
        has_bom,
        mtime_ms,
        doc_token,
        byte_len,
        line_count,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RelativeAssetOpenError {
    BadRequest,
    Forbidden,
    NotFound,
}

#[cfg(unix)]
mod unix_openat {
    use super::*;
    use std::ffi::{c_char, c_int, CString, OsString};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::io::{AsRawFd, FromRawFd};

    const O_RDONLY: c_int = 0;

    #[cfg(target_os = "macos")]
    const O_NOFOLLOW: c_int = 0x0100;
    #[cfg(target_os = "macos")]
    const O_DIRECTORY: c_int = 0x0010_0000;
    #[cfg(target_os = "macos")]
    const O_CLOEXEC: c_int = 0x0100_0000;
    #[cfg(target_os = "macos")]
    const O_NONBLOCK: c_int = 0x0004;

    #[cfg(all(
        target_os = "linux",
        any(
            target_arch = "x86_64",
            target_arch = "x86",
            target_arch = "riscv64",
            target_arch = "loongarch64"
        )
    ))]
    const O_DIRECTORY: c_int = 0o0200000;
    #[cfg(all(
        target_os = "linux",
        any(
            target_arch = "x86_64",
            target_arch = "x86",
            target_arch = "riscv64",
            target_arch = "loongarch64"
        )
    ))]
    const O_NOFOLLOW: c_int = 0o0400000;
    #[cfg(all(
        target_os = "linux",
        any(
            target_arch = "x86_64",
            target_arch = "x86",
            target_arch = "riscv64",
            target_arch = "loongarch64"
        )
    ))]
    const O_CLOEXEC: c_int = 0o2000000;
    #[cfg(all(
        target_os = "linux",
        any(
            target_arch = "x86_64",
            target_arch = "x86",
            target_arch = "riscv64",
            target_arch = "loongarch64"
        )
    ))]
    const O_NONBLOCK: c_int = 0o0004000;

    #[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
    const O_DIRECTORY: c_int = 0o0040000;
    #[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
    const O_NOFOLLOW: c_int = 0o0100000;
    #[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
    const O_CLOEXEC: c_int = 0o2000000;
    #[cfg(all(target_os = "linux", any(target_arch = "aarch64", target_arch = "arm")))]
    const O_NONBLOCK: c_int = 0o0004000;

    #[cfg(not(any(
        target_os = "macos",
        all(
            target_os = "linux",
            any(
                target_arch = "x86_64",
                target_arch = "x86",
                target_arch = "riscv64",
                target_arch = "loongarch64",
                target_arch = "aarch64",
                target_arch = "arm"
            )
        )
    )))]
    compile_error!("Unsupported Unix target for O_DIRECTORY/O_NOFOLLOW/O_CLOEXEC flags");

    pub(super) const OPEN_NOFOLLOW_NONBLOCK_FLAGS: i32 = (O_NOFOLLOW | O_NONBLOCK) as i32;

    extern "C" {
        fn openat(dirfd: c_int, path: *const c_char, flags: c_int, ...) -> c_int;
    }

    fn openat_file(dir_fd: c_int, name: &CString, flags: c_int) -> std::io::Result<fs::File> {
        loop {
            // Flags never include O_CREAT / O_TMPFILE, so omitting the optional mode variadic arg
            // follows POSIX and Apple Silicon ARM64 variadic ABI cleanly.
            let fd = unsafe { openat(dir_fd, name.as_ptr(), flags) };
            if fd >= 0 {
                return Ok(unsafe { fs::File::from_raw_fd(fd) });
            }
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err(err);
        }
    }

    /// Walks from `/` using per-component `openat(..., O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)`
    /// without pre-canonicalizing, so every traversed ancestor (including before `..`) is verified
    /// against symlinks and the returned file & parent directory identity come from live handles.
    pub fn open_verified_file_from_root(
        raw_path: &Path,
    ) -> Result<(fs::File, fs::Metadata, PathBuf, PathBuf, VerifiedNodeId), String> {
        if !raw_path.is_absolute() {
            return Err("拒绝非绝对路径的外部打开请求".to_string());
        }
        let normalized = normalize_macos_system_symlink_prefix(raw_path);
        let root_c = CString::new("/").map_err(|_| "无效根目录路径".to_string())?;
        // Open root `/` with O_DIRECTORY | O_CLOEXEC via standard open-through-openat (-1 is ignored for absolute `/`).
        let root_file = openat_file(-1, &root_c, O_RDONLY | O_DIRECTORY | O_CLOEXEC)
            .map_err(|e| format!("打开根目录句柄失败: {e}"))?;

        let components: Vec<Component<'_>> = normalized.components().collect();
        let Some((last_comp, dir_comps)) = components.split_last() else {
            return Err("外部打开路径为空".to_string());
        };
        let file_name_os = match last_comp {
            Component::Normal(name) => *name,
            _ => return Err("外部打开路径未指向具体文件名".to_string()),
        };

        let mut dir_stack: Vec<(Option<OsString>, fs::File)> = vec![(None, root_file)];
        for comp in dir_comps {
            match comp {
                Component::RootDir | Component::CurDir => {}
                Component::Prefix(_) => return Err("不支持的路径前缀".to_string()),
                Component::ParentDir => {
                    if dir_stack.len() > 1 {
                        dir_stack.pop();
                    }
                }
                Component::Normal(seg) => {
                    let c_seg = CString::new(seg.as_bytes())
                        .map_err(|_| "路径组件包含非法 NUL 字节".to_string())?;
                    let parent_fd = dir_stack.last().unwrap().1.as_raw_fd();
                    let next_dir = openat_file(
                        parent_fd,
                        &c_seg,
                        O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
                    )
                    .map_err(|e| {
                        format!(
                            "校验祖先目录失败（可能包含符号链接或无权访问）: {e}"
                        )
                    })?;
                    dir_stack.push((Some(seg.to_os_string()), next_dir));
                }
            }
        }

        let parent_dir_file = &dir_stack.last().unwrap().1;
        let parent_meta = parent_dir_file
            .metadata()
            .map_err(|e| format!("读取父目录句柄元数据失败: {e}"))?;
        if !parent_meta.is_dir() {
            return Err("父目录句柄无效".to_string());
        }
        let parent_dir_id = VerifiedNodeId::from_unix_metadata(&parent_meta);

        let c_file = CString::new(file_name_os.as_bytes())
            .map_err(|_| "文件名包含非法 NUL 字节".to_string())?;
        // O_NONBLOCK prevents blocking on a FIFO before handle metadata verifies `is_file()`.
        let file = openat_file(
            parent_dir_file.as_raw_fd(),
            &c_file,
            O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK,
        )
        .map_err(|e| format!("安全打开外部文件失败（可能为符号链接或不存在）: {e}"))?;
        let fh_meta = file
            .metadata()
            .map_err(|e| format!("读取已打开文件句柄元数据失败: {e}"))?;
        if !fh_meta.is_file() {
            return Err("拒绝读取符号链接或非普通文件".to_string());
        }

        let mut canonical_dir = PathBuf::from("/");
        for (seg_opt, _) in dir_stack.iter().skip(1) {
            if let Some(seg) = seg_opt {
                canonical_dir.push(seg);
            }
        }
        let canonical_target = canonical_dir.join(file_name_os);
        Ok((file, fh_meta, canonical_target, canonical_dir, parent_dir_id))
    }

    pub(super) fn open_relative_file_under_dir(
        canonical_base: &Path,
        expected_base_id: Option<&VerifiedNodeId>,
        segments: &[&std::ffi::OsStr],
    ) -> Result<(fs::File, fs::Metadata), RelativeAssetOpenError> {
        let Some((last_seg, dir_segs)) = segments.split_last() else {
            return Err(RelativeAssetOpenError::Forbidden);
        };
        let c_base = CString::new(canonical_base.as_os_str().as_bytes())
            .map_err(|_| RelativeAssetOpenError::Forbidden)?;
        let mut cur_dir =
            openat_file(-1, &c_base, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC).map_err(
                |e| {
                    if e.kind() == std::io::ErrorKind::NotFound {
                        RelativeAssetOpenError::NotFound
                    } else {
                        RelativeAssetOpenError::Forbidden
                    }
                },
            )?;
        let base_meta = cur_dir
            .metadata()
            .map_err(|_| RelativeAssetOpenError::Forbidden)?;
        if !base_meta.is_dir() {
            return Err(RelativeAssetOpenError::Forbidden);
        }
        if let Some(expected_id) = expected_base_id {
            if &VerifiedNodeId::from_unix_metadata(&base_meta) != expected_id {
                return Err(RelativeAssetOpenError::Forbidden);
            }
        }
        for seg in dir_segs {
            let c_seg =
                CString::new(seg.as_bytes()).map_err(|_| RelativeAssetOpenError::Forbidden)?;
            cur_dir = openat_file(
                cur_dir.as_raw_fd(),
                &c_seg,
                O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC,
            )
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    RelativeAssetOpenError::NotFound
                } else {
                    RelativeAssetOpenError::Forbidden
                }
            })?;
        }
        let c_file =
            CString::new(last_seg.as_bytes()).map_err(|_| RelativeAssetOpenError::Forbidden)?;
        let file = openat_file(
            cur_dir.as_raw_fd(),
            &c_file,
            O_RDONLY | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK,
        )
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                RelativeAssetOpenError::NotFound
            } else {
                RelativeAssetOpenError::Forbidden
            }
        })?;
        let meta = file
            .metadata()
            .map_err(|_| RelativeAssetOpenError::Forbidden)?;
        if !meta.is_file() {
            return Err(RelativeAssetOpenError::Forbidden);
        }
        Ok((file, meta))
    }
}

pub(crate) fn open_authorized_relative_file(
    canonical_base: &Path,
    expected_base_id: Option<&VerifiedNodeId>,
    encoded_rel: &str,
) -> Result<(PathBuf, fs::File, fs::Metadata), RelativeAssetOpenError> {
    let decoded = percent_encoding::percent_decode_str(encoded_rel)
        .decode_utf8()
        .map_err(|_| RelativeAssetOpenError::BadRequest)?;
    if decoded.contains('\0') || decoded.starts_with('/') || decoded.starts_with('\\') {
        return Err(RelativeAssetOpenError::Forbidden);
    }
    let mut segments: Vec<&std::ffi::OsStr> = Vec::new();
    let mut rel_path = PathBuf::new();
    for comp in Path::new(decoded.as_ref()).components() {
        match comp {
            Component::Normal(seg) => {
                segments.push(seg);
                rel_path.push(seg);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(RelativeAssetOpenError::Forbidden);
            }
        }
    }
    if segments.is_empty() {
        return Err(RelativeAssetOpenError::Forbidden);
    }

    #[cfg(unix)]
    {
        let (file, meta) = unix_openat::open_relative_file_under_dir(
            canonical_base,
            expected_base_id,
            &segments,
        )?;
        Ok((rel_path, file, meta))
    }
    #[cfg(not(unix))]
    {
        if verify_full_path_chain_no_symlinks(canonical_base).is_err() {
            return Err(RelativeAssetOpenError::Forbidden);
        }
        if let Some(expected_id) = expected_base_id {
            let actual_id = VerifiedNodeId::from_dir_path_nofollow(canonical_base)
                .map_err(|_| RelativeAssetOpenError::Forbidden)?;
            if &actual_id != expected_id {
                return Err(RelativeAssetOpenError::Forbidden);
            }
        }
        let mut candidate = canonical_base.to_path_buf();
        for (idx, seg) in segments.iter().enumerate() {
            candidate.push(seg);
            let meta = fs::symlink_metadata(&candidate).map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    RelativeAssetOpenError::NotFound
                } else {
                    RelativeAssetOpenError::Forbidden
                }
            })?;
            if is_symlink_or_reparse(&meta) {
                return Err(RelativeAssetOpenError::Forbidden);
            }
            if idx + 1 < segments.len() && !meta.is_dir() {
                return Err(RelativeAssetOpenError::Forbidden);
            }
        }
        let canonical_target = fs::canonicalize(&candidate).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                RelativeAssetOpenError::NotFound
            } else {
                RelativeAssetOpenError::Forbidden
            }
        })?;
        if !canonical_target.starts_with(canonical_base) || !canonical_target.is_file() {
            return Err(RelativeAssetOpenError::Forbidden);
        }
        let (file, meta) =
            open_file_nofollow(&canonical_target).map_err(|_| RelativeAssetOpenError::Forbidden)?;
        Ok((rel_path, file, meta))
    }
}

fn load_verified_external_handle_document(
    window_label: &str,
    raw_path: &Path,
    asset_registry: &MdAssetRegistry,
) -> Result<(DocumentPayload, PathBuf), String> {
    let (doc, canonical, _) = load_verified_handle_document_with_opts(
        window_label,
        raw_path,
        asset_registry,
        false,
        true,
    )?;
    Ok((doc, canonical))
}

fn load_verified_handle_document_with_opts(
    window_label: &str,
    raw_path: &Path,
    asset_registry: &MdAssetRegistry,
    inherit_workspace_root: bool,
    promote_active: bool,
) -> Result<(DocumentPayload, PathBuf, VerifiedNodeId), String> {
    load_verified_handle_document_bounded(
        window_label,
        raw_path,
        asset_registry,
        inherit_workspace_root,
        promote_active,
        MAX_EXTERNAL_DOC_BYTES,
    )
}

pub(crate) fn load_verified_handle_document_bounded(
    window_label: &str,
    raw_path: &Path,
    asset_registry: &MdAssetRegistry,
    inherit_workspace_root: bool,
    promote_active: bool,
    max_bytes: u64,
) -> Result<(DocumentPayload, PathBuf, VerifiedNodeId), String> {
    #[cfg(unix)]
    let (mut file, fh_meta, canonical_target, canonical_dir, verified_dir_id) = {
        let (f, m, target, dir, dir_id) = unix_openat::open_verified_file_from_root(raw_path)?;
        (f, m, target, dir, Some(dir_id))
    };

    #[cfg(not(unix))]
    let (mut file, fh_meta, canonical_target, canonical_dir, verified_dir_id) = {
        let normalized_raw = normalize_macos_system_symlink_prefix(raw_path);
        let _ = verify_full_path_chain_no_symlinks(&normalized_raw)?;
        let canonical_target = fs::canonicalize(&normalized_raw)
            .map_err(|e| format!("规范化文件路径失败: {e}"))?;
        let _ = verify_full_path_chain_no_symlinks(&canonical_target)?;
        let (file, fh_meta) = open_file_nofollow(&canonical_target)?;
        let canonical_dir = canonical_target
            .parent()
            .ok_or_else(|| "外部打开文档缺少父目录".to_string())?
            .to_path_buf();
        (file, fh_meta, canonical_target, canonical_dir, None)
    };

    let file_node_id = VerifiedNodeId::from_open_file(&file, &fh_meta)?;

    #[cfg(target_os = "macos")]
    let (canonical_target, canonical_dir) = {
        let mut resolved = (canonical_target, canonical_dir);
        if let Ok(disk_canon) = fs::canonicalize(&resolved.0) {
            if verify_full_path_chain_no_symlinks(&disk_canon).is_ok() {
                if let Some(disk_dir) = disk_canon.parent() {
                    if let (Ok(file_meta), Ok(dir_meta)) = (
                        fs::symlink_metadata(&disk_canon),
                        fs::symlink_metadata(disk_dir),
                    ) {
                        if !is_symlink_or_reparse(&file_meta)
                            && file_meta.is_file()
                            && VerifiedNodeId::from_unix_metadata(&file_meta) == file_node_id
                            && !is_symlink_or_reparse(&dir_meta)
                            && dir_meta.is_dir()
                            && Some(VerifiedNodeId::from_unix_metadata(&dir_meta))
                                == verified_dir_id
                        {
                            resolved = (disk_canon.clone(), disk_dir.to_path_buf());
                        }
                    }
                }
            }
        }
        resolved
    };

    if fh_meta.len() > max_bytes {
        return Err(format!(
            "文件过大（超过 {} MB 上限），已中止打开",
            max_bytes / (1024 * 1024)
        ));
    }
    let mut raw = Vec::new();
    (&mut file)
        .take(max_bytes + 1)
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取外部打开文件失败: {e}"))?;
    if raw.len() as u64 > max_bytes {
        return Err(format!(
            "文件过大（超过 {} MB 上限），已中止打开",
            max_bytes / (1024 * 1024)
        ));
    }
    let byte_len = raw.len();
    let (content, eol, has_bom) = detect_text_meta(&raw)?;
    let line_count = content.bytes().filter(|&b| b == b'\n').count() + 1;
    let modified = fh_meta
        .modified()
        .map_err(|e| format!("读取文件修改时间失败: {e}"))?;
    let mtime_ms = modified
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;

    let doc_token = asset_registry.authorize_verified_document_with_dir_id(
        window_label,
        canonical_target.clone(),
        canonical_dir.clone(),
        verified_dir_id,
        inherit_workspace_root,
        promote_active,
    )?;
    let scope = asset_registry.get_doc_scope_by_token(window_label, &doc_token);
    let workspace_root = scope
        .as_ref()
        .map(|s| s.workspace_root.to_string_lossy().to_string())
        .unwrap_or_default();
    let dir_path = canonical_dir.to_string_lossy().to_string();

    Ok((
        DocumentPayload {
            path: canonical_target.to_string_lossy().to_string(),
            dir_path,
            workspace_root,
            content,
            eol: eol.to_string(),
            has_bom,
            mtime_ms,
            doc_token,
            byte_len,
            line_count,
        },
        canonical_target,
        file_node_id,
    ))
}

#[tauri::command]
pub async fn take_pending_opened_document(
    app: AppHandle,
    window: Window,
    next_session_id: u64,
) -> Result<PendingOpenedDocStep, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let lifecycle = app.state::<WindowLifecycleRegistry>();
        let prefs_mgr = app.state::<PrefsManager>();
        let pending_opened = app.state::<PendingOpenedFiles>();
        let license_mgr = app.state::<LicenseManager>();

        pending_opened.seed_cli_args_once();
        if !pending_opened.has_pending() {
            return Ok(PendingOpenedDocStep {
                status: "empty",
                document: None,
                error: None,
                has_more: false,
            });
        }
        if license_mgr.ensure_allowed(&app).is_err() {
            return Ok(PendingOpenedDocStep {
                status: "deferred",
                document: None,
                error: None,
                has_more: true,
            });
        }
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        if !lifecycle.is_newer_session(&window_label, next_session_id) {
            return Ok(PendingOpenedDocStep {
                status: "deferred",
                document: None,
                error: None,
                has_more: pending_opened.has_pending(),
            });
        }
        let Some((raw_path, has_more)) = pending_opened.pop_front_with_more() else {
            return Ok(PendingOpenedDocStep {
                status: "empty",
                document: None,
                error: None,
                has_more: false,
            });
        };

        match load_verified_external_handle_document(&window_label, &raw_path, &asset_registry) {
            Ok((doc, canonical_target)) => {
                lifecycle.reset_for_new_session(&window_label, next_session_id);
                prefs_mgr.record_recent_best_effort(&app, &canonical_target);
                Ok(PendingOpenedDocStep {
                    status: "opened",
                    document: Some(doc),
                    error: None,
                    has_more,
                })
            }
            Err(err) => Ok(PendingOpenedDocStep {
                status: "failed",
                document: None,
                error: Some(err),
                has_more,
            }),
        }
    })
    .await
    .map_err(|e| format!("外部文档读取后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn create_document_in_workspace(
    app: AppHandle,
    window: Window,
    parent_dir: String,
    file_name: String,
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
        let clean_input = validate_single_normal_filename(&file_name)?;
        let lower = clean_input.to_ascii_lowercase();
        let final_name = if lower.ends_with(".md") || lower.ends_with(".markdown") {
            clean_input.to_string()
        } else {
            format!("{clean_input}.md")
        };
        validate_single_normal_filename(&final_name)?;

        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        if !lifecycle.is_newer_session(&window_label, next_session_id) {
            return Err("过期的创建请求已忽略".to_string());
        }
        let scope = asset_registry
            .get_scope(&window_label)
            .ok_or_else(|| "请先打开文件夹".to_string())?;
        let verified_parent = verify_workspace_dir_strict(
            &scope.workspace_root,
            Path::new(&parent_dir),
            scope.workspace_root_id.as_ref(),
        )?;
        let target_path = verified_parent.path.join(&final_name);
        let stem = final_name
            .strip_suffix(".markdown")
            .or_else(|| final_name.strip_suffix(".MD"))
            .or_else(|| final_name.strip_suffix(".md"))
            .unwrap_or(&final_name);
        let initial_content = format!("# {stem}\n\n");
        verified_parent.reverify_chain(&scope.workspace_root)?;
        create_file_exclusive(&target_path, initial_content.as_bytes())?;

        let doc = load_document_internal(&window_label, &target_path, &asset_registry, true)?;
        lifecycle.reset_for_new_session(&window_label, next_session_id);
        prefs_mgr.record_recent_best_effort(&app, &target_path);
        Ok(doc)
    })
    .await
    .map_err(|e| format!("创建文档后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn pick_and_copy_local_image(
    app: AppHandle,
    window: Window,
    expected_doc_token: String,
    asset_registry: State<'_, MdAssetRegistry>,
    license_mgr: State<'_, LicenseManager>,
) -> Result<Option<String>, String> {
    license_mgr.ensure_allowed(&app)?;
    let window_label = window.label().to_string();
    if asset_registry
        .get_doc_scope_by_token(&window_label, &expected_doc_token)
        .is_none()
    {
        return Err("请先保存当前文档再插入本地图片".to_string());
    }

    let picked = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .add_filter("Images", &["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif"])
        .pick_file()
        .await;
    let Some(handle) = picked else {
        return Ok(None);
    };
    let picked_path = handle.path().to_path_buf();

    tauri::async_runtime::spawn_blocking(move || {
        let canonical_picked =
            fs::canonicalize(&picked_path).map_err(|e| format!("定位所选图片失败: {e}"))?;
        let (src_bytes, _) =
            read_file_nofollow_bounded(&canonical_picked, MAX_IMAGE_BYTES, "所选图片")?;
        let ext = canonical_picked
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("png")
            .to_ascii_lowercase();
        let clean_ext = match ext.as_str() {
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "avif" => ext.as_str(),
            _ => "png",
        };

        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        let scope = asset_registry
            .get_doc_scope_by_token(&window_label, &expected_doc_token)
            .ok_or_else(|| "目标文档标签页已关闭或已变更，已取消图片写入".to_string())?;
        let canonical_assets = prepare_verified_assets_dir(&scope)?;

        let now_ms = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let filename = format!("img-{now_ms}-{seq}.{clean_ext}");
        write_bytes_atomic(&canonical_assets.join(&filename), &src_bytes)?;
        Ok(Some(format!("./assets/{filename}")))
    })
    .await
    .map_err(|e| format!("图片复制后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn create_folder_in_workspace(
    app: AppHandle,
    window: Window,
    parent_dir: String,
    folder_name: String,
) -> Result<String, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let license_mgr = app.state::<LicenseManager>();

        license_mgr.ensure_allowed(&app)?;
        let clean_folder = validate_single_normal_filename(&folder_name)?;
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        let scope = asset_registry
            .get_scope(&window_label)
            .ok_or_else(|| "请先打开文件夹".to_string())?;
        let verified_parent = verify_workspace_dir_strict(
            &scope.workspace_root,
            Path::new(&parent_dir),
            scope.workspace_root_id.as_ref(),
        )?;
        let target_dir = verified_parent.path.join(clean_folder);
        verified_parent.reverify_chain(&scope.workspace_root)?;
        fs::create_dir(&target_dir).map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                "同名目录或文件已存在".to_string()
            } else {
                format!("创建文件夹失败: {e}")
            }
        })?;
        Ok(target_dir.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("创建文件夹后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn rename_workspace_entry(
    app: AppHandle,
    window: Window,
    target_path: String,
    new_name: String,
    expected_session_id: u64,
) -> Result<RenameEntryResult, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let lifecycle = app.state::<WindowLifecycleRegistry>();
        let prefs_mgr = app.state::<PrefsManager>();
        let license_mgr = app.state::<LicenseManager>();

        license_mgr.ensure_allowed(&app)?;
        let clean_new = validate_single_normal_filename(&new_name)?;
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        if lifecycle.current_session_id(&window_label) != expected_session_id {
            return Err("当前文档会话已变更，请重试重命名".to_string());
        }
        let scope = asset_registry
            .get_scope(&window_label)
            .ok_or_else(|| "请先打开文件夹".to_string())?;
        let (verified_parent, verified_target, target_meta) = verify_workspace_entry_strict(
            &scope.workspace_root,
            Path::new(&target_path),
            scope.workspace_root_id.as_ref(),
        )?;
        let final_name = if target_meta.is_file()
            && !clean_new.contains('.')
            && verified_target
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("md"))
                .unwrap_or(false)
        {
            format!("{clean_new}.md")
        } else {
            clean_new.to_string()
        };
        validate_single_normal_filename(&final_name)?;
        let dest = verified_parent.path.join(&final_name);
        verified_parent.reverify_chain(&scope.workspace_root)?;
        let pre_meta =
            fs::symlink_metadata(&verified_target).map_err(|_| "目标文件或目录不存在".to_string())?;
        assert_same_node_identity(&target_meta, &pre_meta)?;
        let pre_matched_tabs =
            asset_registry.collect_matching_rename_tokens(&window_label, &verified_target)?;
        let pre_matched_recents = prefs_mgr.collect_recent_matches_for_rename(&app, &verified_target);
        rename_entry_no_overwrite(&verified_target, &target_meta, &dest)?;

        let (renamed_tabs, promoted_active_path) =
            asset_registry.apply_renamed_docs(&window_label, pre_matched_tabs, &dest)?;

        let (recent_files, warning) = match prefs_mgr.rewrite_recent_prefix_with_matches(
            &app,
            &verified_target,
            &dest,
            promoted_active_path.as_deref(),
            Some(&pre_matched_recents),
        ) {
            Ok(list) => (Some(list), None),
            Err(e) => (None, Some(format!("已重命名，但同步最近文件记录失败: {e}"))),
        };

        Ok(RenameEntryResult {
            new_path: dest.to_string_lossy().to_string(),
            renamed_tabs,
            recent_files,
            warning,
        })
    })
    .await
    .map_err(|e| format!("重命名后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn delete_workspace_entry(
    app: AppHandle,
    window: Window,
    target_path: String,
    expected_session_id: u64,
    next_session_id_if_active: u64,
) -> Result<DeleteEntryResult, String> {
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
        if lifecycle.current_session_id(&window_label) != expected_session_id
            || !lifecycle.is_newer_session(&window_label, next_session_id_if_active)
        {
            return Err("当前文档会话已变更，请重试删除".to_string());
        }
        let scope = asset_registry
            .get_scope(&window_label)
            .ok_or_else(|| "请先打开文件夹".to_string())?;
        let (verified_parent, verified_target, target_meta) = verify_workspace_entry_strict(
            &scope.workspace_root,
            Path::new(&target_path),
            scope.workspace_root_id.as_ref(),
        )?;

        if target_meta.is_dir() {
            ensure_no_symlinks_in_subtree(&verified_target)?;
        }

        verified_parent.reverify_chain(&scope.workspace_root)?;
        let pre_meta =
            fs::symlink_metadata(&verified_target).map_err(|_| "待删除目标已不存在".to_string())?;
        if is_symlink_or_reparse(&pre_meta) {
            return Err("拒绝删除符号链接或目录联接".to_string());
        }
        assert_same_node_identity(&target_meta, &pre_meta)?;

        let tracked_open_tabs: Vec<(String, std::path::PathBuf, bool)> = asset_registry
            .collect_open_docs_under(&window_label, &verified_target)
            .into_iter()
            .map(|(tok, p)| {
                let existed = fs::symlink_metadata(&p).is_ok();
                (tok, p, existed)
            })
            .collect();

        let pre_matched_recents = prefs_mgr.collect_recent_matches_for_rename(&app, &verified_target);
        let del_res = if pre_meta.is_dir() {
            fs::remove_dir_all(&verified_target).map_err(|e| format!("删除文件夹失败: {e}"))
        } else {
            fs::remove_file(&verified_target).map_err(|e| format!("删除文件失败: {e}"))
        };

        let deleted_doc_tokens: Vec<String> = tracked_open_tabs
            .into_iter()
            .filter_map(|(tok, p, existed_before)| {
                if del_res.is_ok() {
                    Some(tok)
                } else if existed_before
                    && matches!(
                        fs::symlink_metadata(&p),
                        Err(ref e) if e.kind() == std::io::ErrorKind::NotFound
                    )
                {
                    Some(tok)
                } else {
                    None
                }
            })
            .collect();

        let deleted_active = asset_registry.purge_deleted_tokens(&window_label, &deleted_doc_tokens);
        if deleted_active {
            lifecycle.reset_for_new_session(&window_label, next_session_id_if_active);
        }

        let (recent_files, prefs_err) = match prefs_mgr.remove_recent_under_with_matches(
            &app,
            &verified_target,
            del_res.is_err(),
            Some(&pre_matched_recents),
        ) {
            Ok(list) => (Some(list), None),
            Err(pe) => (None, Some(format!("同步最近文件记录失败: {pe}"))),
        };

        let error = match (del_res.err(), prefs_err) {
            (Some(de), Some(pe)) => Some(format!("{de}（{pe}）")),
            (Some(de), None) => Some(de),
            (None, Some(pe)) => Some(pe),
            (None, None) => None,
        };

        Ok(DeleteEntryResult {
            deleted_active,
            deleted_doc_tokens,
            recent_files,
            error,
        })
    })
    .await
    .map_err(|e| format!("删除后台任务异常: {e}"))?
}

#[tauri::command]
pub fn activate_open_tab(
    window: Window,
    next_session_id: u64,
    doc_token: Option<String>,
    save_lock: State<'_, SingleWindowSaveLock>,
    asset_registry: State<'_, MdAssetRegistry>,
    lifecycle: State<'_, WindowLifecycleRegistry>,
) -> Result<(), String> {
    let _guard = save_lock
        .0
        .lock()
        .map_err(|_| "文件保存队列锁异常".to_string())?;
    if !lifecycle.is_newer_session(window.label(), next_session_id) {
        return Err("过期的标签页切换请求已忽略".to_string());
    }
    asset_registry.activate_tab_token(window.label(), doc_token.as_deref())?;
    lifecycle.reset_for_new_session(window.label(), next_session_id);
    Ok(())
}

#[tauri::command]
pub fn release_closed_tab(
    window: Window,
    doc_token: String,
    save_lock: State<'_, SingleWindowSaveLock>,
    asset_registry: State<'_, MdAssetRegistry>,
) -> Result<(), String> {
    let _guard = save_lock
        .0
        .lock()
        .map_err(|_| "文件保存队列锁异常".to_string())?;
    asset_registry.release_tab_token(window.label(), &doc_token);
    Ok(())
}

enum WorkspaceRestoreCheck {
    Valid(PathBuf, VerifiedNodeId),
    PermanentInvalid,
    TransientError,
}

fn verify_restorable_workspace_dir(raw_stored: &str) -> WorkspaceRestoreCheck {
    let raw_path = Path::new(raw_stored);
    if !raw_path.is_absolute() {
        return WorkspaceRestoreCheck::PermanentInvalid;
    }
    let normalized = normalize_macos_system_symlink_prefix(raw_path);
    match fs::symlink_metadata(&normalized) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_dir() {
                return WorkspaceRestoreCheck::PermanentInvalid;
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return WorkspaceRestoreCheck::PermanentInvalid;
        }
        Err(_) => return WorkspaceRestoreCheck::TransientError,
    }
    if verify_full_path_chain_no_symlinks(&normalized).is_err() {
        return WorkspaceRestoreCheck::PermanentInvalid;
    }
    let canonical = match fs::canonicalize(&normalized) {
        Ok(c) => c,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return WorkspaceRestoreCheck::PermanentInvalid;
        }
        Err(_) => return WorkspaceRestoreCheck::TransientError,
    };
    if verify_full_path_chain_no_symlinks(&canonical).is_err() {
        return WorkspaceRestoreCheck::PermanentInvalid;
    }
    match VerifiedNodeId::from_dir_path_nofollow(&canonical) {
        Ok(root_id) if root_id.is_dir => WorkspaceRestoreCheck::Valid(canonical, root_id),
        Ok(_) => WorkspaceRestoreCheck::PermanentInvalid,
        Err(_) => WorkspaceRestoreCheck::TransientError,
    }
}

#[tauri::command]
pub async fn restore_last_workspace_folder(
    app: AppHandle,
    window: Window,
) -> Result<Option<String>, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let prefs_mgr = app.state::<PrefsManager>();
        let license_mgr = app.state::<LicenseManager>();

        license_mgr.ensure_allowed(&app)?;
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        // Never overwrite a workspace already authorized in this window (e.g. from external file open).
        if asset_registry.get_scope(&window_label).is_some() {
            return Ok(None);
        }
        let Some(stored) = prefs_mgr.get_last_workspace_dir(&app) else {
            return Ok(None);
        };
        match verify_restorable_workspace_dir(&stored) {
            WorkspaceRestoreCheck::Valid(canonical, root_id) => {
                let folder = asset_registry.authorize_verified_workspace_folder(
                    &window_label,
                    canonical,
                    root_id,
                )?;
                Ok(Some(folder))
            }
            WorkspaceRestoreCheck::PermanentInvalid => {
                prefs_mgr.clear_last_workspace_dir(&app);
                Ok(None)
            }
            WorkspaceRestoreCheck::TransientError => Ok(None),
        }
    })
    .await
    .map_err(|e| format!("恢复上次工作区后台任务异常: {e}"))?
}

pub(crate) fn is_permanently_invalid_restorable_file(raw_stored: &str) -> bool {
    let raw_path = Path::new(raw_stored);
    if !raw_path.is_absolute() {
        return true;
    }
    let normalized = normalize_macos_system_symlink_prefix(raw_path);
    match fs::symlink_metadata(&normalized) {
        Ok(meta) => {
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                return true;
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return true,
        Err(_) => return false,
    }
    verify_full_path_chain_no_symlinks(&normalized).is_err()
}

#[tauri::command]
pub async fn pick_and_open_folder(
    app: AppHandle,
    window: Window,
    expected_session_id: u64,
    asset_registry: State<'_, MdAssetRegistry>,
    license_mgr: State<'_, LicenseManager>,
) -> Result<Option<String>, String> {
    license_mgr.ensure_allowed(&app)?;
    let window_label = window.label().to_string();
    let mut dialog = rfd::AsyncFileDialog::new().set_parent(&window);
    if let Some(cur_ws) = asset_registry
        .get_scope(&window_label)
        .map(|s| s.workspace_root)
    {
        #[cfg(windows)]
        let clean_dir = PathBuf::from(strip_windows_verbatim_prefix(&cur_ws));
        #[cfg(not(windows))]
        let clean_dir = cur_ws;
        dialog = dialog.set_directory(&clean_dir);
    }
    let Some(picked) = dialog.pick_folder().await else {
        return Ok(None);
    };
    let picked_path = picked.path().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let lifecycle = app.state::<WindowLifecycleRegistry>();
        let prefs_mgr = app.state::<PrefsManager>();
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        if lifecycle.current_session_id(&window_label) != expected_session_id {
            return Ok(None);
        }
        let folder = asset_registry.authorize_workspace_folder(&window_label, &picked_path)?;
        if let Err(err) = prefs_mgr.save_last_workspace_dir(&app, Path::new(&folder)) {
            eprintln!("[typeveil] persist last workspace dir failed: {err}");
        }
        Ok(Some(folder))
    })
    .await
    .map_err(|e| format!("授权工作区后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn pick_and_read_document(
    app: AppHandle,
    window: Window,
    next_session_id: u64,
    license_mgr: State<'_, LicenseManager>,
) -> Result<Option<DocumentPayload>, String> {
    license_mgr.ensure_allowed(&app)?;
    let window_label = window.label().to_string();
    let picked = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .add_filter("Markdown", &["md", "markdown", "mdown", "txt"])
        .pick_file()
        .await;
    let Some(handle) = picked else {
        return Ok(None);
    };
    let picked_path = handle.path().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let lifecycle = app.state::<WindowLifecycleRegistry>();
        let prefs_mgr = app.state::<PrefsManager>();
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        if !lifecycle.is_newer_session(&window_label, next_session_id) {
            return Ok(None);
        }
        let doc = load_document_internal(&window_label, &picked_path, &asset_registry, false)?;
        lifecycle.reset_for_new_session(&window_label, next_session_id);
        prefs_mgr.record_recent_best_effort(&app, &picked_path);
        Ok(Some(doc))
    })
    .await
    .map_err(|e| format!("读取文档后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn read_document_by_path(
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
            return Err("过期的文档切换请求已忽略".to_string());
        }
        let authorized_roots = asset_registry.get_authorized_read_roots(&window_label);
        if authorized_roots.is_empty() {
            return Err("尚未通过打开对话框授权工作区目录".to_string());
        }
        let raw_path = Path::new(&path);
        let pre_meta = fs::symlink_metadata(raw_path).map_err(|_| "文件不存在".to_string())?;
        if is_symlink_or_reparse(&pre_meta) || !pre_meta.is_file() {
            return Err("拒绝读取符号链接、目录联接或非普通文件".to_string());
        }
        let canonical_target = fs::canonicalize(raw_path).map_err(|_| "文件不存在".to_string())?;
        let Some(canonical_parent) = canonical_target.parent() else {
            return Err("拒绝读取当前授权目录之外的文件".to_string());
        };
        let in_authorized_root = authorized_roots.iter().any(|(root, root_id)| {
            verify_workspace_dir_strict(root, canonical_parent, root_id.as_ref()).is_ok()
        });
        if !in_authorized_root {
            return Err("拒绝读取当前授权目录之外的文件".to_string());
        }
        if !is_allowed_document_path(&canonical_target) {
            return Err("仅支持打开 Markdown 或纯文本文档 (.md/.markdown/.mdown/.txt)".to_string());
        }
        let doc = load_document_internal(&window_label, &canonical_target, &asset_registry, true)?;
        lifecycle.reset_for_new_session(&window_label, next_session_id);
        prefs_mgr.record_recent_best_effort(&app, &canonical_target);
        Ok(doc)
    })
    .await
    .map_err(|e| format!("读取文档后台任务异常: {e}"))?
}

fn open_scoped_document_verified(
    scope: &ActiveDocScope,
) -> Result<(PathBuf, fs::File, fs::Metadata), String> {
    let path = scope
        .canonical_doc_path
        .as_deref()
        .ok_or_else(|| "当前文档尚未保存".to_string())?;
    if path.parent() != Some(scope.canonical_dir.as_path()) {
        return Err("文档路径与授权目录不一致，已中止重载".to_string());
    }
    let expected_dir_id = scope
        .parent_dir_id
        .as_ref()
        .ok_or_else(|| "文档父目录身份缺失，已中止重载".to_string())?;
    let _ = verify_full_path_chain_no_symlinks(&scope.canonical_dir)?;

    #[cfg(unix)]
    let (file, meta) = {
        let file_name = path
            .file_name()
            .ok_or_else(|| "文档路径缺少有效文件名".to_string())?;
        let mut name_comps = Path::new(file_name).components();
        if !matches!(
            (name_comps.next(), name_comps.next()),
            (Some(Component::Normal(_)), None)
        ) {
            return Err("文档文件名包含非法路径组件".to_string());
        }
        let pair = unix_openat::open_relative_file_under_dir(
            &scope.canonical_dir,
            Some(expected_dir_id),
            &[file_name],
        )
        .map_err(|err| match err {
            RelativeAssetOpenError::NotFound => "目标文档不存在或已被移动".to_string(),
            RelativeAssetOpenError::BadRequest | RelativeAssetOpenError::Forbidden => {
                "检测到文档所在目录身份变更或存在符号链接，已中止重载".to_string()
            }
        })?;
        let _ = verify_full_path_chain_no_symlinks(&scope.canonical_dir)?;
        pair
    };

    #[cfg(not(unix))]
    let (file, meta) = {
        let live_dir_id = VerifiedNodeId::from_dir_path_nofollow(&scope.canonical_dir)?;
        if &live_dir_id != expected_dir_id {
            return Err("检测到文档所在目录被外部替换，已中止重载".to_string());
        }
        let pair = open_file_nofollow(path)?;
        let post_dir_id = VerifiedNodeId::from_dir_path_nofollow(&scope.canonical_dir)?;
        if &post_dir_id != expected_dir_id {
            return Err("检测到文档所在目录被外部替换，已中止重载".to_string());
        }
        let _ = verify_full_path_chain_no_symlinks(&scope.canonical_dir)?;
        pair
    };

    Ok((path.to_path_buf(), file, meta))
}

#[tauri::command]
pub async fn peek_current_document(
    app: AppHandle,
    window: Window,
    expected_doc_token: String,
) -> Result<DocumentPayload, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let asset_registry = app.state::<MdAssetRegistry>();
        let license_mgr = app.state::<LicenseManager>();

        license_mgr.ensure_allowed(&app)?;
        let scope = asset_registry
            .get_doc_scope_by_token(&window_label, &expected_doc_token)
            .ok_or_else(|| "当前文档尚未关联本地文件或已关闭".to_string())?;
        let (path, file, meta) = open_scoped_document_verified(&scope)?;
        let raw = read_file_handle_bounded(file, &meta, MAX_EXTERNAL_DOC_BYTES, "文档")?;
        let byte_len = raw.len();
        let (content, eol, has_bom) = detect_text_meta(&raw)?;
        let line_count = content.bytes().filter(|&b| b == b'\n').count() + 1;
        let mtime_ms = metadata_mtime_ms(&meta)?;
        Ok(DocumentPayload {
            path: path.to_string_lossy().to_string(),
            dir_path: scope.canonical_dir.to_string_lossy().to_string(),
            workspace_root: scope.workspace_root.to_string_lossy().to_string(),
            content,
            eol: eol.to_string(),
            has_bom,
            mtime_ms,
            doc_token: expected_doc_token,
            byte_len,
            line_count,
        })
    })
    .await
    .map_err(|e| format!("读取当前文档后台任务异常: {e}"))?
}

#[tauri::command]
pub fn check_external_change(
    window: Window,
    expected_doc_token: String,
    expected_mtime_ms: u64,
    asset_registry: State<'_, MdAssetRegistry>,
) -> ExternalCheckResult {
    let Some(scope) = asset_registry.get_doc_scope_by_token(window.label(), &expected_doc_token)
    else {
        return ExternalCheckResult {
            exists: false,
            changed: false,
            current_mtime_ms: None,
            check_failed: false,
        };
    };
    let Some(p) = scope.canonical_doc_path else {
        return ExternalCheckResult {
            exists: false,
            changed: false,
            current_mtime_ms: None,
            check_failed: false,
        };
    };
    match fs::symlink_metadata(&p) {
        Err(ref e) if e.kind() == std::io::ErrorKind::NotFound => {
            return ExternalCheckResult {
                exists: false,
                changed: true,
                current_mtime_ms: None,
                check_failed: false,
            };
        }
        Err(_) => {
            return ExternalCheckResult {
                exists: false,
                changed: false,
                current_mtime_ms: None,
                check_failed: true,
            };
        }
        Ok(_) => {}
    }
    match file_mtime_ms(&p) {
        Ok(cur) => ExternalCheckResult {
            exists: true,
            changed: cur != expected_mtime_ms,
            current_mtime_ms: Some(cur),
            check_failed: false,
        },
        Err(_) => ExternalCheckResult {
            exists: true,
            changed: false,
            current_mtime_ms: None,
            check_failed: true,
        },
    }
}

#[tauri::command]
pub async fn save_document_atomic(
    app: AppHandle,
    window: Window,
    args: SaveDocumentArgs,
    asset_registry: State<'_, MdAssetRegistry>,
    lifecycle: State<'_, WindowLifecycleRegistry>,
    license_mgr: State<'_, LicenseManager>,
) -> Result<SaveResultPayload, String> {
    license_mgr.ensure_allowed(&app)?;
    let window_label = window.label().to_string();
    let empty_save = || SaveResultPayload {
        saved: false,
        path: None,
        dir_path: None,
        workspace_root: None,
        mtime_ms: None,
        doc_token: None,
        saved_revision: None,
    };

    let matched_doc_scope = if let Some(ref tok) = args.expected_doc_token {
        let Some(s) = asset_registry.get_doc_scope_by_token(&window_label, tok) else {
            return Ok(empty_save());
        };
        Some(s)
    } else {
        if lifecycle.current_session_id(&window_label) != args.session_id {
            return Ok(empty_save());
        }
        None
    };

    let default_save_dir = matched_doc_scope
        .as_ref()
        .map(|s| s.workspace_root.clone())
        .or_else(|| asset_registry.get_scope(&window_label).map(|s| s.workspace_root));

    let authorized_existing = if args.save_as {
        None
    } else {
        matched_doc_scope.and_then(|s| s.canonical_doc_path)
    };

    let is_in_place_save = authorized_existing.is_some();
    let target_path = if let Some(existing) = authorized_existing {
        existing
    } else {
        let fallback_name = if args.suggested_name.trim().is_empty() {
            "Untitled.md".to_string()
        } else if args.suggested_name.ends_with(".md") || args.suggested_name.ends_with(".markdown")
        {
            args.suggested_name.clone()
        } else {
            format!("{}.md", args.suggested_name.trim())
        };
        let mut dialog = rfd::AsyncFileDialog::new()
            .set_parent(&window)
            .set_file_name(&fallback_name)
            .add_filter("Markdown", &["md", "markdown"]);
        if let Some(dir) = &default_save_dir {
            #[cfg(windows)]
            let clean_dir = PathBuf::from(strip_windows_verbatim_prefix(dir));
            #[cfg(not(windows))]
            let clean_dir = dir.clone();
            dialog = dialog.set_directory(&clean_dir);
        }
        let picked = dialog.save_file().await;
        match picked {
            Some(h) => h.path().to_path_buf(),
            None => return Ok(empty_save()),
        }
    };

    tauri::async_runtime::spawn_blocking(move || {
        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let lifecycle = app.state::<WindowLifecycleRegistry>();
        let prefs_mgr = app.state::<PrefsManager>();

        let bytes = encode_text_with_meta(&args.content, &args.eol, args.has_bom);
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;

        let live_doc_scope = if let Some(ref tok) = args.expected_doc_token {
            let Some(s) = asset_registry.get_doc_scope_by_token(&window_label, tok) else {
                return Ok(empty_save());
            };
            Some(s)
        } else {
            if lifecycle.current_session_id(&window_label) != args.session_id {
                return Ok(empty_save());
            }
            None
        };

        let mut created_probe = false;
        if is_in_place_save {
            let Some(scope) = live_doc_scope.as_ref() else {
                return Ok(empty_save());
            };
            if scope.canonical_doc_path.as_deref() != Some(target_path.as_path()) {
                return Ok(empty_save());
            }
            verify_full_path_chain_no_symlinks(&scope.canonical_dir)?;
            let expected_dir_id = scope
                .parent_dir_id
                .as_ref()
                .ok_or_else(|| "文档父目录身份缺失，已中止保存".to_string())?;
            let live_dir_id = VerifiedNodeId::from_dir_path_nofollow(&scope.canonical_dir)?;
            if &live_dir_id != expected_dir_id {
                return Err("检测到文档所在目录被外部替换，已中止保存".to_string());
            }
            match fs::symlink_metadata(&target_path) {
                Ok(meta) => {
                    if is_symlink_or_reparse(&meta) {
                        return Err("拒绝向符号链接或目录联接写入文档".to_string());
                    }
                    if !meta.is_file() {
                        return Err("目标路径不是普通文件，已中止保存".to_string());
                    }
                    if !args.force_overwrite {
                        if let Some(expected_mtime) = args.expected_mtime_ms {
                            let actual_mtime = metadata_mtime_ms(&meta)?;
                            if actual_mtime != expected_mtime {
                                return Err(format!(
                                    "CONFLICT_MODIFIED:文件已被外部程序修改（disk={actual_mtime}, expected={expected_mtime}）"
                                ));
                            }
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    if !args.force_overwrite && args.expected_mtime_ms.is_some() {
                        return Err("CONFLICT_DELETED:目标文件已被外部删除或移动".to_string());
                    }
                }
                Err(e) => {
                    return Err(format!("校验保存目标状态失败: {e}"));
                }
            }
        } else {
            if let Ok(existing_canonical) = fs::canonicalize(&target_path) {
                if asset_registry.has_other_open_doc_at_path(
                    &window_label,
                    &existing_canonical,
                    args.expected_doc_token.as_deref(),
                ) {
                    return Err(
                        "目标文件已在另一标签页中打开，请先关闭或切换到该标签页再保存".to_string(),
                    );
                }
            } else {
                let mut probe_opts = OpenOptions::new();
                probe_opts.write(true).create_new(true);
                let probe_file = probe_opts
                    .open(&target_path)
                    .map_err(|e| format!("创建目标文件失败: {e}"))?;
                drop(probe_file);
                created_probe = true;
                let probe_canonical = match fs::canonicalize(&target_path) {
                    Ok(p) => p,
                    Err(e) => {
                        if let Err(rm_err) = fs::remove_file(&target_path) {
                            return Err(format!(
                                "规范化目标路径失败: {e}（且清理占位文件失败: {rm_err}）"
                            ));
                        }
                        return Err(format!("规范化目标路径失败: {e}"));
                    }
                };
                if asset_registry.has_other_open_doc_at_path(
                    &window_label,
                    &probe_canonical,
                    args.expected_doc_token.as_deref(),
                ) {
                    if let Err(rm_err) = fs::remove_file(&probe_canonical) {
                        return Err(format!(
                            "目标文件已在另一标签页中打开，且清理新建占位文件失败: {rm_err}"
                        ));
                    }
                    return Err(
                        "目标文件已在另一标签页中打开，请先关闭或切换到该标签页再保存".to_string(),
                    );
                }
            }
        }

        if let Err(write_err) = write_bytes_atomic(&target_path, &bytes) {
            if created_probe {
                if let Err(rm_err) = fs::remove_file(&target_path) {
                    return Err(format!("{write_err}（且清理新建占位文件失败: {rm_err}）"));
                }
            }
            return Err(write_err);
        }
        let canonical_saved =
            fs::canonicalize(&target_path).map_err(|e| format!("规范化保存路径失败: {e}"))?;
        let mtime_ms = file_mtime_ms(&canonical_saved)?;

        let doc_token = if is_in_place_save {
            args.expected_doc_token.unwrap_or_default()
        } else {
            let promote = match args.expected_doc_token.as_deref() {
                Some(old_tok) => asset_registry.is_active_token(&window_label, old_tok),
                None => lifecycle.current_session_id(&window_label) == args.session_id,
            };
            let new_tok =
                asset_registry.authorize_document(&window_label, &canonical_saved, true, promote)?;
            if let Some(ref old_tok) = args.expected_doc_token {
                if old_tok != &new_tok {
                    asset_registry.release_tab_token(&window_label, old_tok);
                }
            }
            new_tok
        };
        let saved_scope = asset_registry.get_doc_scope_by_token(&window_label, &doc_token);
        let workspace_root = saved_scope
            .as_ref()
            .map(|s| s.workspace_root.to_string_lossy().to_string());
        prefs_mgr.record_recent_best_effort(&app, &canonical_saved);
        let dir_path = saved_scope
            .as_ref()
            .map(|s| s.canonical_dir.to_string_lossy().to_string())
            .or_else(|| {
                canonical_saved
                    .parent()
                    .map(|p| p.to_string_lossy().to_string())
            });

        Ok(SaveResultPayload {
            saved: true,
            path: Some(canonical_saved.to_string_lossy().to_string()),
            dir_path,
            workspace_root,
            mtime_ms: Some(mtime_ms),
            doc_token: Some(doc_token),
            saved_revision: Some(args.revision),
        })
    })
    .await
    .map_err(|e| format!("保存文档后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn save_pasted_image(
    app: AppHandle,
    window: Window,
    expected_doc_token: String,
    file_ext: String,
    bytes_base64: String,
) -> Result<String, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        app.state::<LicenseManager>().ensure_allowed(&app)?;
        let clean_ext = match file_ext.trim().trim_start_matches('.').to_ascii_lowercase().as_str()
        {
            "png" => "png",
            "jpg" | "jpeg" => "jpg",
            "gif" => "gif",
            "webp" => "webp",
            "svg" | "svg+xml" => "svg",
            "bmp" => "bmp",
            "avif" => "avif",
            _ => "png",
        };
        let trimmed_b64 = bytes_base64.trim();
        if trimmed_b64.len() > (MAX_IMAGE_BYTES as usize / 3) * 4 + 8 {
            return Err(format!(
                "剪贴板图片体积超过上限（最大 {}）",
                format_byte_limit(MAX_IMAGE_BYTES)
            ));
        }
        let raw_bytes = base64::engine::general_purpose::STANDARD
            .decode(trimmed_b64)
            .map_err(|e| format!("解码剪贴板图片失败: {e}"))?;
        if raw_bytes.len() as u64 > MAX_IMAGE_BYTES {
            return Err(format!(
                "剪贴板图片体积超过上限（最大 {}）",
                format_byte_limit(MAX_IMAGE_BYTES)
            ));
        }

        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        let scope = asset_registry
            .get_doc_scope_by_token(&window_label, &expected_doc_token)
            .ok_or_else(|| "目标活动文档已关闭或已变更，已取消图片写入".to_string())?;
        let canonical_assets = prepare_verified_assets_dir(&scope)?;

        let now_ms = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let filename = format!("img-{now_ms}-{seq}.{clean_ext}");
        let full_target = canonical_assets.join(&filename);
        write_bytes_atomic(&full_target, &raw_bytes)?;

        Ok(format!("./assets/{filename}"))
    })
    .await
    .map_err(|e| format!("粘贴图片后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn list_workspace_dir(
    app: AppHandle,
    window: Window,
    dir_path: String,
) -> Result<Vec<DirEntryItem>, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let asset_registry = app.state::<MdAssetRegistry>();
        let license_mgr = app.state::<LicenseManager>();

        license_mgr.ensure_allowed(&app)?;
        let scope = asset_registry
            .get_scope(&window_label)
            .ok_or_else(|| "尚未打开本地文档目录".to_string())?;
        let canonical_dir = fs::canonicalize(&dir_path).map_err(|_| "目录不存在".to_string())?;
        if !canonical_dir.starts_with(&scope.workspace_root) || !canonical_dir.is_dir() {
            return Err("拒绝列出授权工作区之外的目录".to_string());
        }

        let mut items = Vec::new();
        let mut scanned = 0usize;
        let entries = fs::read_dir(&canonical_dir).map_err(|e| format!("读取目录失败: {e}"))?;
        for entry in entries.flatten() {
            scanned += 1;
            if items.len() >= MAX_WORKSPACE_DIR_ENTRIES || scanned > MAX_WORKSPACE_DIR_SCANNED {
                break;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || name == "node_modules" || name == "target" {
                continue;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let path = entry.path();
            if ft.is_dir() {
                items.push(DirEntryItem {
                    name,
                    path: path.to_string_lossy().to_string(),
                    is_dir: true,
                });
            } else if ft.is_file() {
                let ext = path
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase();
                if matches!(ext.as_str(), "md" | "markdown" | "mdown" | "txt") {
                    items.push(DirEntryItem {
                        name,
                        path: path.to_string_lossy().to_string(),
                        is_dir: false,
                    });
                }
            }
        }
        items.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(items)
    })
    .await
    .map_err(|e| format!("列出目录后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn resolve_export_images_base64(
    app: AppHandle,
    window: Window,
    expected_doc_token: Option<String>,
    rel_paths: Vec<String>,
) -> std::collections::HashMap<String, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let mut out = std::collections::HashMap::new();
        if app.state::<LicenseManager>().ensure_allowed(&app).is_err() {
            return out;
        }
        let asset_registry = app.state::<MdAssetRegistry>();
        let scope = if let Some(ref tok) = expected_doc_token {
            asset_registry.get_doc_scope_by_token(&window_label, tok)
        } else {
            asset_registry.get_scope(&window_label)
        };
        let Some(scope) = scope else {
            return out;
        };
        if scope.doc_token.is_none() {
            return out;
        }
        let mut total_bytes: usize = 0;
        for raw in rel_paths.into_iter().take(MAX_EXPORT_IMAGES_COUNT) {
            if out.contains_key(&raw) {
                continue;
            }
            let remaining = MAX_EXPORT_IMAGES_TOTAL_BYTES.saturating_sub(total_bytes);
            if remaining == 0 {
                break;
            }
            let cap = (remaining as u64).min(MAX_IMAGE_BYTES);
            if let Some((uri, byte_len)) = try_read_authorized_data_uri(
                &scope.canonical_dir,
                scope.parent_dir_id.as_ref(),
                &raw,
                cap,
            ) {
                total_bytes = total_bytes.saturating_add(byte_len);
                out.insert(raw, uri);
            }
        }
        out
    })
    .await
    .unwrap_or_default()
}

fn try_read_authorized_data_uri(
    canonical_base: &Path,
    expected_base_id: Option<&VerifiedNodeId>,
    raw_src: &str,
    max_bytes: u64,
) -> Option<(String, usize)> {
    if raw_src.starts_with("http://")
        || raw_src.starts_with("https://")
        || raw_src.starts_with("data:")
        || raw_src.starts_with('/')
        || raw_src.starts_with('\\')
    {
        return None;
    }
    let clean_raw = raw_src.split(&['?', '#'][..]).next().unwrap_or(raw_src);
    let (rel_path, file, meta) =
        open_authorized_relative_file(canonical_base, expected_base_id, clean_raw).ok()?;
    let mime = infer_safe_image_mime(&rel_path)?;
    let bytes = read_file_handle_bounded(file, &meta, max_bytes, "导出图片").ok()?;
    let byte_len = bytes.len();
    let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
    Some((format!("data:{mime};base64,{b64}"), byte_len))
}

#[tauri::command]
pub async fn export_standalone_html(
    app: AppHandle,
    window: Window,
    suggested_name: String,
    html_body: String,
    theme_css: String,
    builtin_theme: String,
    title: String,
    license_mgr: State<'_, LicenseManager>,
) -> Result<Option<String>, String> {
    license_mgr.ensure_allowed(&app)?;
    let default_file = if suggested_name.trim().is_empty() {
        "Document.html".to_string()
    } else {
        format!(
            "{}.html",
            suggested_name
                .trim_end_matches(".md")
                .trim_end_matches(".markdown")
        )
    };
    let picked = rfd::AsyncFileDialog::new()
        .set_parent(&window)
        .set_file_name(&default_file)
        .add_filter("HTML", &["html"])
        .save_file()
        .await;
    let Some(target) = picked else {
        return Ok(None);
    };
    let target_path = target.path().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        let safe_theme = match builtin_theme.as_str() {
            "newsprint" => "newsprint",
            "vue" => "vue",
            "lapis" => "lapis",
            "night" => "night",
            "nord" => "nord",
            _ => "github",
        };
        let escaped_title = title
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;");
        let safe_css = crate::commands::prefs::sanitize_export_stylesheet(&theme_css);
        let full_doc = format!(
            "<!doctype html>\n<html lang=\"zh-CN\" class=\"exported-doc\" data-theme=\"{safe_theme}\">\n<head>\n<meta charset=\"UTF-8\" />\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />\n<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data: https:; style-src 'unsafe-inline'; font-src data:;\" />\n<title>{escaped_title}</title>\n<style>\n{safe_css}\n</style>\n</head>\n<body class=\"exported-paper\">\n<main class=\"paper-column\">\n<div class=\"typeveil-prosemirror\">\n{html_body}\n</div>\n</main>\n</body>\n</html>\n"
        );
        write_bytes_atomic(&target_path, full_doc.as_bytes())?;
        Ok(Some(target_path.to_string_lossy().to_string()))
    })
    .await
    .map_err(|e| format!("导出 HTML 后台任务异常: {e}"))?
}

#[tauri::command]
pub fn release_dropped_batch(
    window: Window,
    batch_id: u64,
    dropped_allowlist: State<'_, DroppedPathAllowlist>,
) {
    dropped_allowlist.release_batch(window.label(), batch_id);
}

#[tauri::command]
pub async fn open_dropped_document(
    app: AppHandle,
    window: Window,
    batch_id: u64,
    path: String,
    next_session_id: u64,
) -> Result<DocumentPayload, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let lifecycle = app.state::<WindowLifecycleRegistry>();
        let prefs_mgr = app.state::<PrefsManager>();
        let dropped_allowlist = app.state::<DroppedPathAllowlist>();
        let license_mgr = app.state::<LicenseManager>();

        license_mgr.ensure_allowed(&app)?;
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        if !lifecycle.is_newer_session(&window_label, next_session_id) {
            return Err("过期的拖放打开请求已忽略".to_string());
        }
        let (canonical_target, expected_id) = dropped_allowlist
            .take_document(&window_label, batch_id, &path)
            .ok_or_else(|| "拒绝读取未经系统拖放授权的文件路径".to_string())?;
        let _ = verify_full_path_chain_no_symlinks(&canonical_target)?;
        let (file, fh_meta) = open_file_nofollow(&canonical_target)?;
        let actual_id = VerifiedNodeId::from_open_file(&file, &fh_meta)?;
        if actual_id != expected_id {
            return Err("检测到拖放文件在打开期间发生外部替换，已中止读取".to_string());
        }

        let raw = read_file_handle_bounded(file, &fh_meta, MAX_EXTERNAL_DOC_BYTES, "拖放文档")?;
        let byte_len = raw.len();
        let (content, eol, has_bom) = detect_text_meta(&raw)?;
        let line_count = content.bytes().filter(|&b| b == b'\n').count() + 1;
        let modified = fh_meta
            .modified()
            .map_err(|e| format!("读取文件修改时间失败: {e}"))?;
        let mtime_ms = modified
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;

        let canonical_dir = canonical_target
            .parent()
            .ok_or_else(|| "拖放文档缺少父目录".to_string())?
            .to_path_buf();
        let doc_token = asset_registry.authorize_verified_document(
            &window_label,
            canonical_target.clone(),
            canonical_dir.clone(),
            true,
            true,
        )?;
        let scope = asset_registry.get_doc_scope_by_token(&window_label, &doc_token);
        let workspace_root = scope
            .as_ref()
            .map(|s| s.workspace_root.to_string_lossy().to_string())
            .unwrap_or_default();
        let dir_path = canonical_dir.to_string_lossy().to_string();

        lifecycle.reset_for_new_session(&window_label, next_session_id);
        prefs_mgr.record_recent_best_effort(&app, &canonical_target);
        Ok(DocumentPayload {
            path: canonical_target.to_string_lossy().to_string(),
            dir_path,
            workspace_root,
            content,
            eol: eol.to_string(),
            has_bom,
            mtime_ms,
            doc_token,
            byte_len,
            line_count,
        })
    })
    .await
    .map_err(|e| format!("打开拖放文档后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn open_dropped_folder(
    app: AppHandle,
    window: Window,
    batch_id: u64,
    path: String,
    expected_session_id: u64,
) -> Result<Option<String>, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let lifecycle = app.state::<WindowLifecycleRegistry>();
        let prefs_mgr = app.state::<PrefsManager>();
        let dropped_allowlist = app.state::<DroppedPathAllowlist>();
        let license_mgr = app.state::<LicenseManager>();

        license_mgr.ensure_allowed(&app)?;
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        if lifecycle.current_session_id(&window_label) != expected_session_id {
            return Ok(None);
        }
        let (canonical_folder, expected_id) = dropped_allowlist
            .take_folder(&window_label, batch_id, &path)
            .ok_or_else(|| "拒绝打开未经系统拖放授权的文件夹".to_string())?;
        let _ = verify_full_path_chain_no_symlinks(&canonical_folder)?;
        let actual_dir_id = VerifiedNodeId::from_dir_path_nofollow(&canonical_folder)?;
        if !actual_dir_id.is_dir || actual_dir_id != expected_id {
            return Err("检测到拖放文件夹状态变更或被外部替换，已中止授权".to_string());
        }
        let folder = asset_registry.authorize_verified_workspace_folder(
            &window_label,
            canonical_folder,
            actual_dir_id,
        )?;
        if let Err(err) = prefs_mgr.save_last_workspace_dir(&app, Path::new(&folder)) {
            eprintln!("[typeveil] persist dropped workspace dir failed: {err}");
        }
        Ok(Some(folder))
    })
    .await
    .map_err(|e| format!("打开拖放文件夹后台任务异常: {e}"))?
}

#[tauri::command]
pub async fn copy_dropped_image(
    app: AppHandle,
    window: Window,
    batch_id: u64,
    expected_doc_token: String,
    image_path: String,
) -> Result<String, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let save_lock = app.state::<SingleWindowSaveLock>();
        let asset_registry = app.state::<MdAssetRegistry>();
        let dropped_allowlist = app.state::<DroppedPathAllowlist>();
        let license_mgr = app.state::<LicenseManager>();

        license_mgr.ensure_allowed(&app)?;
        let _guard = save_lock
            .0
            .lock()
            .map_err(|_| "文件保存队列锁异常".to_string())?;
        // Validate target tab token FIRST before opening or reading the dropped source image!
        let scope = asset_registry
            .get_doc_scope_by_token(&window_label, &expected_doc_token)
            .ok_or_else(|| "目标文档标签页已关闭或尚未保存，已取消图片写入".to_string())?;

        let (canonical_img, expected_id) = dropped_allowlist
            .take_image(&window_label, batch_id, &image_path)
            .ok_or_else(|| "拒绝读取未经系统拖放授权的图片路径".to_string())?;
        let _ = verify_full_path_chain_no_symlinks(&canonical_img)?;
        let (mut src_file, fh_meta) = open_file_nofollow(&canonical_img)?;
        let actual_img_id = VerifiedNodeId::from_open_file(&src_file, &fh_meta)?;
        if actual_img_id != expected_id {
            return Err("检测到拖放图片在复制期间发生外部替换，已中止写入".to_string());
        }

        if fh_meta.len() > MAX_IMAGE_BYTES {
            return Err(format!(
                "拖放图片体积超过上限（最大 {}）",
                format_byte_limit(MAX_IMAGE_BYTES)
            ));
        }

        let ext = canonical_img
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("png")
            .to_ascii_lowercase();
        let clean_ext = match ext.as_str() {
            "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg" | "bmp" | "avif" => ext.as_str(),
            _ => "png",
        };

        let canonical_assets = prepare_verified_assets_dir(&scope)?;

        let now_ms = std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let filename = format!("img-{now_ms}-{seq}.{clean_ext}");
        write_reader_atomic_bounded(
            &canonical_assets.join(&filename),
            &mut src_file,
            MAX_IMAGE_BYTES,
        )?;
        Ok(format!("./assets/{filename}"))
    })
    .await
    .map_err(|e| format!("复制拖放图片后台任务异常: {e}"))?
}

#[cfg(target_os = "windows")]
pub(crate) fn strip_windows_verbatim_prefix(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(bare) = raw.strip_prefix(r"\\?\") {
        bare.to_string()
    } else {
        raw.to_string()
    }
}

#[tauri::command]
pub fn reveal_in_file_manager(
    app: AppHandle,
    window: Window,
    target_path: String,
    asset_registry: State<'_, MdAssetRegistry>,
    license_mgr: State<'_, LicenseManager>,
) -> Result<(), String> {
    license_mgr.ensure_allowed(&app)?;
    let scope = asset_registry
        .get_scope(window.label())
        .ok_or_else(|| "尚未打开工作区目录或文档".to_string())?;
    let raw = Path::new(&target_path);

    let (verified_path, is_root_dir, is_dir) = if let Ok(verified_dir) = verify_workspace_dir_strict(
        &scope.workspace_root,
        raw,
        scope.workspace_root_id.as_ref(),
    ) {
        let is_root = verified_dir.path == scope.workspace_root;
        (verified_dir.path, is_root, true)
    } else if let Ok((_parent, verified_entry, meta)) = verify_workspace_entry_strict(
        &scope.workspace_root,
        raw,
        scope.workspace_root_id.as_ref(),
    ) {
        (verified_entry, false, meta.is_dir())
    } else {
            let meta = verify_full_path_chain_no_symlinks(raw)?;
            if raw.is_absolute() && asset_registry.has_exact_open_doc_at_path(window.label(), raw) {
                (raw.to_path_buf(), false, meta.is_dir())
            } else {
                return Err("拒绝在文件管理器中打开工作区之外的未授权路径".to_string());
            }
        };

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let plain = strip_windows_verbatim_prefix(&verified_path);
        if plain.contains('"') || plain.chars().any(|c| c.is_control()) {
            return Err("拒绝包含非法字符的资源管理器路径".to_string());
        }
        let mut cmd = std::process::Command::new("explorer.exe");
        if is_root_dir {
            cmd.arg(&plain);
        } else {
            cmd.raw_arg(format!("/select,\"{plain}\""));
        }
        cmd.spawn()
            .map_err(|e| format!("打开 Windows 资源管理器失败: {e}"))?;
        let _ = is_dir;
    }

    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        if is_root_dir {
            cmd.arg(&verified_path);
        } else {
            cmd.arg("-R").arg(&verified_path);
        }
        spawn_detached_reaped(&mut cmd, "打开 Finder 失败")?;
        let _ = is_dir;
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = is_root_dir;
        let open_dir = if is_dir {
            verified_path.as_path()
        } else {
            verified_path.parent().unwrap_or(verified_path.as_path())
        };
        let mut cmd = std::process::Command::new("xdg-open");
        cmd.arg(open_dir);
        spawn_detached_reaped(&mut cmd, "打开系统文件管理器失败")?;
    }

    Ok(())
}

#[tauri::command]
pub fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.len() > 2048 || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("链接包含非法控制字符或空白字符".to_string());
    }
    let parsed = tauri::Url::parse(trimmed)
        .map_err(|_| "仅允许打开合法的 http:// 或 https:// 外部链接".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().map(|h| h.is_empty()).unwrap_or(true)
    {
        return Err("仅允许打开 http:// 或 https:// 外部链接".to_string());
    }
    let normalized = parsed.as_str();
    #[cfg(target_os = "windows")]
    {
        #[link(name = "shell32")]
        extern "system" {
            fn ShellExecuteW(
                hwnd: *mut std::ffi::c_void,
                lp_operation: *const u16,
                lp_file: *const u16,
                lp_parameters: *const u16,
                lp_directory: *const u16,
                n_show_cmd: i32,
            ) -> isize;
        }
        const SW_SHOWNORMAL: i32 = 1;
        let op: Vec<u16> = "open\0".encode_utf16().collect();
        let file: Vec<u16> = normalized.encode_utf16().chain(std::iter::once(0)).collect();
        let code = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                op.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if code <= 32 {
            return Err(format!("打开外部浏览器失败 (ShellExecuteW code={code})"));
        }
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let mut cmd = std::process::Command::new("open");
        cmd.arg(normalized);
        spawn_detached_reaped(&mut cmd, "打开外部浏览器失败")?;
        return Ok(());
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut cmd = std::process::Command::new("xdg-open");
        cmd.arg(normalized);
        spawn_detached_reaped(&mut cmd, "打开外部浏览器失败")?;
        return Ok(());
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", unix)))]
    Err("当前平台暂不支持打开外部浏览器".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_crlf_and_bom_metadata_roundtrip() {
        let raw = b"\xEF\xBB\xBF# Title\r\n\r\nParagraph\r\n";
        let (norm, eol, bom) = detect_text_meta(raw).unwrap();
        assert_eq!(norm, "# Title\n\nParagraph\n");
        assert_eq!(eol, "CRLF");
        assert!(bom);
        let encoded = encode_text_with_meta(&norm, eol, bom);
        assert_eq!(encoded, raw);
    }

    #[test]
    fn writes_atomically_and_preserves_unix_permissions() {
        let dir = std::env::temp_dir().join(format!("typeveil_atomic_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("test.md");

        write_bytes_atomic(&target, b"v1").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&target, fs::Permissions::from_mode(0o600)).unwrap();
        }
        write_bytes_atomic(&target, b"v2-updated").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"v2-updated");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let count = fs::read_dir(&dir).unwrap().count();
        assert_eq!(count, 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_authorized_data_uri_and_blocks_traversal() {
        let dir = std::env::temp_dir().join(format!("typeveil_html_{}", std::process::id()));
        let assets = dir.join("assets");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&assets).unwrap();
        fs::write(assets.join("a&b.png"), b"PNG").unwrap();
        let canonical = fs::canonicalize(&dir).unwrap();

        let (uri, byte_len) =
            try_read_authorized_data_uri(&canonical, None, "./assets/a&b.png", MAX_IMAGE_BYTES)
                .unwrap();
        assert_eq!(uri, "data:image/png;base64,UE5H");
        assert_eq!(byte_len, 3);
        assert!(
            try_read_authorized_data_uri(&canonical, None, "../outside.png", MAX_IMAGE_BYTES)
                .is_none()
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn path_eq_or_strip_prefix_matches_exact_and_rejects_unverified_case_variants_on_unix() {
        let dir = std::env::temp_dir().join(format!("typeveil_path_match_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("Note.md");
        fs::write(&file, "# Hi").unwrap();
        let canonical_file = fs::canonicalize(&file).unwrap();
        let canonical_dir = fs::canonicalize(&dir).unwrap();

        assert_eq!(
            path_eq_or_strip_prefix(&canonical_file, &canonical_file),
            Some(PathBuf::new())
        );
        assert_eq!(
            path_eq_or_strip_prefix(&canonical_file, &canonical_dir),
            Some(PathBuf::from("Note.md"))
        );

        // Non-existent sibling with different case must never falsely match on Unix/macOS.
        #[cfg(not(target_os = "windows"))]
        {
            let missing_upper = canonical_dir.join("Missing.md");
            let missing_lower = canonical_dir.join("missing.md");
            assert_eq!(path_eq_or_strip_prefix(&missing_lower, &missing_upper), None);
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validates_single_filename_and_blocks_drive_or_reserved_names() {
        assert_eq!(
            validate_single_normal_filename("  DailyLog.md  ").unwrap(),
            "DailyLog.md"
        );
        assert_eq!(
            validate_single_normal_filename("2026-周报 (v2)").unwrap(),
            "2026-周报 (v2)"
        );
        assert!(validate_single_normal_filename("C:escape.md").is_err());
        assert!(validate_single_normal_filename("../escape.md").is_err());
        assert!(validate_single_normal_filename("sub/file.md").is_err());
        assert!(validate_single_normal_filename(".hidden.md").is_err());
        assert!(validate_single_normal_filename("trailing.").is_err());
        assert!(validate_single_normal_filename("CON.md").is_err());
        assert!(validate_single_normal_filename("COM\u{00B9}.md").is_err());
        assert!(validate_single_normal_filename("LPT\u{00B2}").is_err());
        assert!(validate_single_normal_filename("bad\tname.md").is_err());
    }

    #[test]
    fn pending_opened_files_filters_dedupes_and_reads_verified_handle() {
        let dir = std::env::temp_dir().join(format!("typeveil_pending_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let md_a = dir.join("a.md");
        let md_b = dir.join("b.markdown");
        let ignored = dir.join("image.png");
        fs::write(&md_a, "# A\n").unwrap();
        fs::write(&md_b, "# B\n").unwrap();
        fs::write(&ignored, b"PNG").unwrap();

        let pending = PendingOpenedFiles::default();
        let added = pending.enqueue_external_paths(&[
            md_a.clone(),
            ignored.clone(),
            md_a.clone(),
            md_b.clone(),
        ]);
        assert_eq!(added, 2);
        assert!(pending.has_pending());

        let (first, has_more_1) = pending.pop_front_with_more().unwrap();
        assert!(has_more_1);
        let registry = MdAssetRegistry::default();
        let (doc, _) = load_verified_external_handle_document("main", &first, &registry).unwrap();
        assert_eq!(doc.content, "# A\n");

        let (second, has_more_2) = pending.pop_front_with_more().unwrap();
        assert!(!has_more_2);
        let (doc_b, _) = load_verified_external_handle_document("main", &second, &registry).unwrap();
        assert_eq!(doc_b.content, "# B\n");
        assert!(!pending.has_pending());

        #[cfg(unix)]
        {
            let link = dir.join("sym.md");
            std::os::unix::fs::symlink(&md_a, &link).unwrap();
            assert!(load_verified_external_handle_document("main", &link, &registry).is_err());

            // Ancestor directory symlink must be rejected even when followed by `..`
            let sub = dir.join("sub");
            fs::create_dir_all(&sub).unwrap();
            let dir_link = dir.join("dir_sym");
            std::os::unix::fs::symlink(&sub, &dir_link).unwrap();
            assert!(load_verified_external_handle_document(
                "main",
                &dir_link.join("..").join("a.md"),
                &registry
            )
            .is_err());

            // Legitimate real subdirectory + `..` succeeds cleanly
            let (doc_parent, _) = load_verified_external_handle_document(
                "main",
                &sub.join("..").join("a.md"),
                &registry,
            )
            .unwrap();
            assert_eq!(doc_parent.content, "# A\n");
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn verifies_restorable_workspace_dir_and_rejects_invalid_or_symlink() {
        let dir = std::env::temp_dir().join(format!("typeveil_ws_restore_{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("note.md");
        fs::write(&file_path, "# Hi").unwrap();

        assert!(matches!(
            verify_restorable_workspace_dir(&dir.to_string_lossy()),
            WorkspaceRestoreCheck::Valid(_, _)
        ));
        assert!(matches!(
            verify_restorable_workspace_dir("relative/path"),
            WorkspaceRestoreCheck::PermanentInvalid
        ));
        assert!(matches!(
            verify_restorable_workspace_dir(&file_path.to_string_lossy()),
            WorkspaceRestoreCheck::PermanentInvalid
        ));
        assert!(matches!(
            verify_restorable_workspace_dir(&dir.join("missing").to_string_lossy()),
            WorkspaceRestoreCheck::PermanentInvalid
        ));

        #[cfg(unix)]
        {
            let link_dir = dir.join("sym_dir");
            let real_sub = dir.join("real_sub");
            fs::create_dir_all(&real_sub).unwrap();
            std::os::unix::fs::symlink(&real_sub, &link_dir).unwrap();
            assert!(matches!(
                verify_restorable_workspace_dir(&link_dir.to_string_lossy()),
                WorkspaceRestoreCheck::PermanentInvalid
            ));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_scoped_document_verified_allows_same_dir_replace_and_rejects_swapped_parent_dir() {
        let base = std::env::temp_dir().join(format!("typeveil_scoped_peek_{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let doc_dir = base.join("docs");
        fs::create_dir_all(&doc_dir).unwrap();
        let canonical_base = fs::canonicalize(&base).unwrap();
        let canonical_doc_dir = canonical_base.join("docs");
        let doc_path = canonical_doc_dir.join("note.md");
        fs::write(&doc_path, "# v1\n").unwrap();

        let registry = MdAssetRegistry::default();
        let (doc, _) = load_verified_external_handle_document("main", &doc_path, &registry).unwrap();
        let scope = registry
            .get_doc_scope_by_token("main", &doc.doc_token)
            .unwrap();

        // 1. Atomic replacement inside the SAME authorized parent dir succeeds
        let tmp_replace = canonical_doc_dir.join("note.md.tmp");
        fs::write(&tmp_replace, "# v2\n").unwrap();
        fs::rename(&tmp_replace, &doc_path).unwrap();
        let (_, file, meta) = open_scoped_document_verified(&scope).unwrap();
        let bytes = read_file_handle_bounded(file, &meta, MAX_EXTERNAL_DOC_BYTES, "文档").unwrap();
        assert_eq!(bytes, b"# v2\n");

        // 2. Replacing parent directory at the same path changes parent_dir_id and must be rejected
        let moved_dir = canonical_base.join("docs_old");
        fs::rename(&canonical_doc_dir, &moved_dir).unwrap();
        fs::create_dir_all(&canonical_doc_dir).unwrap();
        fs::write(&doc_path, "# spoofed\n").unwrap();
        assert!(open_scoped_document_verified(&scope).is_err());

        // 3. Unix: replacing parent directory with a symlink must also be rejected
        #[cfg(unix)]
        {
            fs::remove_dir_all(&canonical_doc_dir).unwrap();
            std::os::unix::fs::symlink(&moved_dir, &canonical_doc_dir).unwrap();
            assert!(open_scoped_document_verified(&scope).is_err());
        }

        let _ = fs::remove_dir_all(&base);
    }
}
