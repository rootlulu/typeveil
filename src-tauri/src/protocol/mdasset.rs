use crate::commands::fs_atomic::path_eq_or_strip_prefix;
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use tauri::http::{header, Method, Request, Response, StatusCode};

fn generate_doc_token() -> Result<String, String> {
    let mut rnd = [0u8; 16];
    typeveil_license_core::fill_random_bytes(&mut rnd)?;
    let mut out = String::with_capacity(4 + 32);
    out.push_str("doc-");
    for b in rnd {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    Ok(out)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedNodeId {
    pub is_dir: bool,
    #[cfg(unix)]
    pub dev: u64,
    #[cfg(unix)]
    pub ino: u64,
    #[cfg(windows)]
    pub volume_serial: u32,
    #[cfg(windows)]
    pub file_index_high: u32,
    #[cfg(windows)]
    pub file_index_low: u32,
}

#[cfg(windows)]
pub fn windows_file_handle_id(file: &fs::File) -> Result<(u32, u32, u32), String> {
    use std::os::windows::io::AsRawHandle;
    #[repr(C)]
    struct FileTime {
        low: u32,
        high: u32,
    }
    #[repr(C)]
    struct ByHandleFileInformation {
        file_attributes: u32,
        creation_time: FileTime,
        last_access_time: FileTime,
        last_write_time: FileTime,
        volume_serial_number: u32,
        file_size_high: u32,
        file_size_low: u32,
        number_of_links: u32,
        file_index_high: u32,
        file_index_low: u32,
    }
    extern "system" {
        fn GetFileInformationByHandle(
            handle: *mut std::ffi::c_void,
            info: *mut ByHandleFileInformation,
        ) -> i32;
    }
    let mut info = std::mem::MaybeUninit::<ByHandleFileInformation>::zeroed();
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) };
    if ok == 0 {
        return Err("读取 Windows 文件唯一句柄标识失败".to_string());
    }
    let info = unsafe { info.assume_init() };
    Ok((
        info.volume_serial_number,
        info.file_index_high,
        info.file_index_low,
    ))
}

impl VerifiedNodeId {
    #[cfg(unix)]
    pub fn from_unix_metadata(meta: &fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        Self {
            is_dir: meta.is_dir(),
            dev: meta.dev(),
            ino: meta.ino(),
        }
    }

    pub fn from_open_file(file: &fs::File, meta: &fs::Metadata) -> Result<Self, String> {
        #[cfg(unix)]
        {
            let _ = file;
            Ok(Self::from_unix_metadata(meta))
        }
        #[cfg(windows)]
        {
            let (volume_serial, file_index_high, file_index_low) = windows_file_handle_id(file)?;
            Ok(Self {
                is_dir: meta.is_dir(),
                volume_serial,
                file_index_high,
                file_index_low,
            })
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = file;
            Ok(Self {
                is_dir: meta.is_dir(),
            })
        }
    }

    pub fn from_dir_path_nofollow(dir: &Path) -> Result<Self, String> {
        #[cfg(unix)]
        {
            let meta = fs::symlink_metadata(dir)
                .map_err(|e| format!("读取目录元数据失败: {e}"))?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("目标目录不是有效实体目录".to_string());
            }
            Ok(Self::from_unix_metadata(&meta))
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
            // Use std's is_symlink() which specifically detects IO_REPARSE_TAG_SYMLINK & IO_REPARSE_TAG_MOUNT_POINT
            // while allowing Windows 11 OneDrive / Cloud Files reparse tags (IO_REPARSE_TAG_CLOUD*).
            let sym_meta = fs::symlink_metadata(dir)
                .map_err(|e| format!("读取目录元数据失败: {e}"))?;
            if sym_meta.file_type().is_symlink() || !sym_meta.is_dir() {
                return Err("拒绝使用符号链接或目录联接作为工作区目录".to_string());
            }
            let f = fs::OpenOptions::new()
                .read(true)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(dir)
                .map_err(|e| format!("打开目录句柄失败: {e}"))?;
            crate::commands::fs_atomic::verify_windows_handle_matches_path(&f, dir)?;
            let meta = f
                .metadata()
                .map_err(|e| format!("读取目录句柄元数据失败: {e}"))?;
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("拒绝使用符号链接或目录联接作为工作区目录".to_string());
            }
            Self::from_open_file(&f, &meta)
        }
        #[cfg(not(any(unix, windows)))]
        {
            let meta = fs::symlink_metadata(dir)
                .map_err(|e| format!("读取目录元数据失败: {e}"))?;
            Ok(Self {
                is_dir: meta.is_dir(),
            })
        }
    }
}

#[derive(Clone, Debug)]
pub struct AuthorizedDocEntry {
    pub doc_token: String,
    pub canonical_doc_path: PathBuf,
    pub canonical_dir: PathBuf,
    pub parent_dir_id: Option<VerifiedNodeId>,
}

#[derive(Clone, Debug)]
pub struct ActiveDocScope {
    pub doc_token: Option<String>,
    pub canonical_doc_path: Option<PathBuf>,
    pub canonical_dir: PathBuf,
    pub parent_dir_id: Option<VerifiedNodeId>,
    pub workspace_root: PathBuf,
    pub workspace_root_id: Option<VerifiedNodeId>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RenamedTabPayload {
    pub old_doc_token: String,
    pub new_path: String,
    pub new_dir_path: String,
    pub new_doc_token: String,
}

#[derive(Clone, Debug, Default)]
struct WindowScopeState {
    active_doc_token: Option<String>,
    workspace_root: Option<PathBuf>,
    workspace_root_id: Option<VerifiedNodeId>,
    search_root: Option<PathBuf>,
    search_root_id: Option<VerifiedNodeId>,
    open_docs: HashMap<String, AuthorizedDocEntry>,
}

#[derive(Clone, Default)]
pub struct MdAssetRegistry {
    scopes: Arc<RwLock<HashMap<String, WindowScopeState>>>,
}

impl MdAssetRegistry {
    pub fn authorize_document(
        &self,
        window_label: &str,
        doc_path: &Path,
        inherit_workspace_root: bool,
        promote_active: bool,
    ) -> Result<String, String> {
        let parent = doc_path
            .parent()
            .ok_or_else(|| "Document path has no parent directory".to_string())?;
        let canonical_dir = fs::canonicalize(parent)
            .map_err(|e| format!("Failed to canonicalize document directory: {e}"))?;
        let canonical_doc_path = fs::canonicalize(doc_path)
            .map_err(|e| format!("Failed to canonicalize document path: {e}"))?;
        self.authorize_verified_document(
            window_label,
            canonical_doc_path,
            canonical_dir,
            inherit_workspace_root,
            promote_active,
        )
    }

    pub fn authorize_verified_document(
        &self,
        window_label: &str,
        canonical_doc_path: PathBuf,
        canonical_dir: PathBuf,
        inherit_workspace_root: bool,
        promote_active: bool,
    ) -> Result<String, String> {
        self.authorize_verified_document_with_dir_id(
            window_label,
            canonical_doc_path,
            canonical_dir,
            None,
            inherit_workspace_root,
            promote_active,
        )
    }

    pub fn authorize_verified_document_with_dir_id(
        &self,
        window_label: &str,
        canonical_doc_path: PathBuf,
        canonical_dir: PathBuf,
        verified_dir_id: Option<VerifiedNodeId>,
        inherit_workspace_root: bool,
        promote_active: bool,
    ) -> Result<String, String> {
        let doc_token = generate_doc_token()?;
        // Pre-compute target workspace root & its node identity outside the write lock to avoid blocking mdasset:// readers.
        let (planned_ws, planned_root_id) = {
            let guard = self
                .scopes
                .read()
                .map_err(|_| "Asset scope lock poisoned".to_string())?;
            let existing_ws = guard
                .get(window_label)
                .and_then(|entry| entry.workspace_root.clone());
            let has_root_id = guard
                .get(window_label)
                .and_then(|entry| entry.workspace_root_id.as_ref())
                .is_some();
            let next_ws = if inherit_workspace_root {
                existing_ws.clone().unwrap_or_else(|| canonical_dir.clone())
            } else {
                existing_ws
                    .clone()
                    .filter(|root| canonical_dir.starts_with(root))
                    .unwrap_or_else(|| canonical_dir.clone())
            };
            let need_id = existing_ws.as_ref() != Some(&next_ws) || !has_root_id;
            (next_ws, need_id)
        };
        let doc_parent_dir_id = match verified_dir_id {
            Some(id) if id.is_dir => id,
            _ => VerifiedNodeId::from_dir_path_nofollow(&canonical_dir)?,
        };
        let precomputed_root_id = if planned_root_id {
            if planned_ws == canonical_dir {
                Some(doc_parent_dir_id.clone())
            } else {
                Some(VerifiedNodeId::from_dir_path_nofollow(&planned_ws)?)
            }
        } else {
            None
        };

        let mut guard = self
            .scopes
            .write()
            .map_err(|_| "Asset scope lock poisoned".to_string())?;
        let entry = guard.entry(window_label.to_string()).or_default();
        let next_ws = if inherit_workspace_root {
            entry
                .workspace_root
                .clone()
                .unwrap_or_else(|| canonical_dir.clone())
        } else {
            entry
                .workspace_root
                .clone()
                .filter(|root| canonical_dir.starts_with(root))
                .unwrap_or_else(|| canonical_dir.clone())
        };
        let root_changed = entry.workspace_root.as_ref() != Some(&next_ws);
        if root_changed || entry.workspace_root_id.is_none() {
            let root_id = if next_ws == planned_ws {
                if let Some(id) = precomputed_root_id {
                    id
                } else {
                    VerifiedNodeId::from_dir_path_nofollow(&next_ws)?
                }
            } else {
                VerifiedNodeId::from_dir_path_nofollow(&next_ws)?
            };
            entry.workspace_root = Some(next_ws);
            entry.workspace_root_id = Some(root_id);
        }
        if promote_active {
            entry.active_doc_token = Some(doc_token.clone());
        }
        entry.open_docs.insert(
            doc_token.clone(),
            AuthorizedDocEntry {
                doc_token: doc_token.clone(),
                canonical_doc_path,
                canonical_dir,
                parent_dir_id: Some(doc_parent_dir_id),
            },
        );
        Ok(doc_token)
    }

    pub fn is_active_token(&self, window_label: &str, doc_token: &str) -> bool {
        self.scopes
            .read()
            .ok()
            .and_then(|g| g.get(window_label)?.active_doc_token.clone())
            .as_deref()
            == Some(doc_token)
    }

    /// Checks whether any other open tab resolves (via exact canonical path or live OS kernel path resolution)
    /// to `candidate_canonical` (which must currently exist on disk when called).
    pub fn has_other_open_doc_at_path(
        &self,
        window_label: &str,
        candidate_canonical: &Path,
        exclude_token: Option<&str>,
    ) -> bool {
        let other_paths: Vec<PathBuf> = {
            let Ok(guard) = self.scopes.read() else {
                return false;
            };
            let Some(entry) = guard.get(window_label) else {
                return false;
            };
            let mut paths = Vec::new();
            for d in entry.open_docs.values() {
                if Some(d.doc_token.as_str()) == exclude_token {
                    continue;
                }
                if d.canonical_doc_path == candidate_canonical {
                    return true;
                }
                paths.push(d.canonical_doc_path.clone());
            }
            paths
        };
        // Perform live OS path canonicalization outside `scopes` read lock.
        other_paths.into_iter().any(|p| {
            fs::canonicalize(&p)
                .map(|live_p| live_p == candidate_canonical)
                .unwrap_or(false)
        })
    }

    pub fn has_exact_open_doc_at_path(&self, window_label: &str, candidate: &Path) -> bool {
        let Ok(guard) = self.scopes.read() else {
            return false;
        };
        let Some(entry) = guard.get(window_label) else {
            return false;
        };
        entry.open_docs.values().any(|d| {
            path_eq_or_strip_prefix(&d.canonical_doc_path, candidate)
                .map(|rel| rel.as_os_str().is_empty())
                .unwrap_or(false)
        })
    }

    pub fn has_any_open_docs(&self, window_label: &str) -> bool {
        let Ok(guard) = self.scopes.read() else {
            return false;
        };
        guard
            .get(window_label)
            .map(|entry| !entry.open_docs.is_empty())
            .unwrap_or(false)
    }

    /// Authorizes a user-picked folder for the sidebar file tree without discarding any open tabs.
    pub fn authorize_workspace_folder(
        &self,
        window_label: &str,
        folder_path: &Path,
    ) -> Result<String, String> {
        let canonical_folder = fs::canonicalize(folder_path)
            .map_err(|e| format!("无法解析所选文件夹路径: {e}"))?;
        let root_id = VerifiedNodeId::from_dir_path_nofollow(&canonical_folder)?;
        self.authorize_verified_workspace_folder(window_label, canonical_folder, root_id)
    }

    pub fn authorize_verified_workspace_folder(
        &self,
        window_label: &str,
        canonical_folder: PathBuf,
        root_id: VerifiedNodeId,
    ) -> Result<String, String> {
        if !root_id.is_dir {
            return Err("所选路径不是有效文件夹".to_string());
        }
        let mut guard = self
            .scopes
            .write()
            .map_err(|_| "Asset scope lock poisoned".to_string())?;
        let entry = guard.entry(window_label.to_string()).or_default();
        entry.workspace_root = Some(canonical_folder.clone());
        entry.workspace_root_id = Some(root_id);
        entry.search_root = None;
        entry.search_root_id = None;
        Ok(canonical_folder.to_string_lossy().to_string())
    }

    /// Authorizes a user-picked folder specifically for global search & opening matched documents,
    /// without replacing the active workspace folder tree or discarding open tabs.
    pub fn authorize_search_folder(
        &self,
        window_label: &str,
        folder_path: &Path,
    ) -> Result<String, String> {
        let canonical_folder = fs::canonicalize(folder_path)
            .map_err(|e| format!("无法解析所选搜索文件夹路径: {e}"))?;
        let root_id = VerifiedNodeId::from_dir_path_nofollow(&canonical_folder)?;
        if !root_id.is_dir {
            return Err("所选搜索路径不是有效文件夹".to_string());
        }
        let mut guard = self
            .scopes
            .write()
            .map_err(|_| "Asset scope lock poisoned".to_string())?;
        let entry = guard.entry(window_label.to_string()).or_default();
        entry.search_root = Some(canonical_folder.clone());
        entry.search_root_id = Some(root_id);
        Ok(canonical_folder.to_string_lossy().to_string())
    }

    /// Revokes any previously picked external search folder for this window.
    pub fn clear_search_folder(&self, window_label: &str) {
        if let Ok(mut guard) = self.scopes.write() {
            if let Some(entry) = guard.get_mut(window_label) {
                entry.search_root = None;
                entry.search_root_id = None;
            }
        }
    }

    /// Returns all explicitly authorized directory read roots (`workspace_root` and optional `search_root`)
    /// along with their pinned `VerifiedNodeId`s.
    pub fn get_authorized_read_roots(
        &self,
        window_label: &str,
    ) -> Vec<(PathBuf, Option<VerifiedNodeId>)> {
        let Ok(guard) = self.scopes.read() else {
            return Vec::new();
        };
        let Some(entry) = guard.get(window_label) else {
            return Vec::new();
        };
        let mut roots = Vec::with_capacity(2);
        if let Some(ws) = entry.workspace_root.clone() {
            roots.push((ws, entry.workspace_root_id.clone()));
        }
        if let Some(sr) = entry.search_root.clone() {
            if !roots.iter().any(|(existing, _)| existing == &sr) {
                roots.push((sr, entry.search_root_id.clone()));
            }
        }
        roots
    }

    /// Activates an existing open tab's token (or `None` when switching to an unsaved Untitled tab).
    pub fn activate_tab_token(
        &self,
        window_label: &str,
        doc_token: Option<&str>,
    ) -> Result<(), String> {
        let mut guard = self
            .scopes
            .write()
            .map_err(|_| "Asset scope lock poisoned".to_string())?;
        let entry = guard.entry(window_label.to_string()).or_default();
        if let Some(tok) = doc_token {
            if !entry.open_docs.contains_key(tok) {
                return Err("目标标签页文档授权不存在或已失效".to_string());
            }
            entry.active_doc_token = Some(tok.to_string());
        } else {
            entry.active_doc_token = None;
        }
        Ok(())
    }

    pub fn release_tab_token(&self, window_label: &str, doc_token: &str) {
        if let Ok(mut guard) = self.scopes.write() {
            if let Some(entry) = guard.get_mut(window_label) {
                entry.open_docs.remove(doc_token);
                if entry.active_doc_token.as_deref() == Some(doc_token) {
                    entry.active_doc_token = None;
                }
            }
        }
    }

    pub fn get_scope(&self, window_label: &str) -> Option<ActiveDocScope> {
        let guard = self.scopes.read().ok()?;
        let entry = guard.get(window_label)?;
        let active_doc = entry
            .active_doc_token
            .as_deref()
            .and_then(|t| entry.open_docs.get(t));
        let workspace_root = entry
            .workspace_root
            .clone()
            .or_else(|| active_doc.map(|d| d.canonical_dir.clone()))?;
        let canonical_dir = active_doc
            .map(|d| d.canonical_dir.clone())
            .unwrap_or_else(|| workspace_root.clone());
        Some(ActiveDocScope {
            doc_token: active_doc.map(|d| d.doc_token.clone()),
            canonical_doc_path: active_doc.map(|d| d.canonical_doc_path.clone()),
            canonical_dir,
            parent_dir_id: active_doc.and_then(|d| d.parent_dir_id.clone()),
            workspace_root,
            workspace_root_id: entry.workspace_root_id.clone(),
        })
    }

    pub fn get_doc_scope_by_token(
        &self,
        window_label: &str,
        doc_token: &str,
    ) -> Option<ActiveDocScope> {
        let guard = self.scopes.read().ok()?;
        let entry = guard.get(window_label)?;
        let doc = entry.open_docs.get(doc_token)?;
        let workspace_root = entry
            .workspace_root
            .clone()
            .unwrap_or_else(|| doc.canonical_dir.clone());
        Some(ActiveDocScope {
            doc_token: Some(doc.doc_token.clone()),
            canonical_doc_path: Some(doc.canonical_doc_path.clone()),
            canonical_dir: doc.canonical_dir.clone(),
            parent_dir_id: doc.parent_dir_id.clone(),
            workspace_root,
            workspace_root_id: entry.workspace_root_id.clone(),
        })
    }

    pub fn collect_matching_rename_tokens(
        &self,
        window_label: &str,
        old_base: &Path,
    ) -> Result<Vec<(String, PathBuf)>, String> {
        let guard = self
            .scopes
            .read()
            .map_err(|_| "Asset scope lock poisoned".to_string())?;
        let Some(entry) = guard.get(window_label) else {
            return Ok(Vec::new());
        };
        let mut out = Vec::new();
        for (tok, doc) in &entry.open_docs {
            if let Some(rel) = path_eq_or_strip_prefix(&doc.canonical_doc_path, old_base) {
                out.push((tok.clone(), rel));
            }
        }
        Ok(out)
    }

    pub fn apply_renamed_docs(
        &self,
        window_label: &str,
        matched_rels: Vec<(String, PathBuf)>,
        new_base: &Path,
    ) -> Result<(Vec<RenamedTabPayload>, Option<PathBuf>), String> {
        // Canonicalize renamed paths & generate replacement tokens outside the write lock.
        let mut prepared = Vec::with_capacity(matched_rels.len());
        for (old_tok, rel) in matched_rels {
            let next_doc_path = if rel.as_os_str().is_empty() {
                new_base.to_path_buf()
            } else {
                new_base.join(rel)
            };
            let parent = next_doc_path
                .parent()
                .ok_or_else(|| "重命名后缺少父目录".to_string())?;
            let canonical_dir =
                fs::canonicalize(parent).map_err(|e| format!("重命名后规范化父目录失败: {e}"))?;
            let canonical_doc_path =
                fs::canonicalize(&next_doc_path).unwrap_or_else(|_| next_doc_path.clone());
            let parent_dir_id = Some(VerifiedNodeId::from_dir_path_nofollow(&canonical_dir)?);
            let new_tok = generate_doc_token()?;
            prepared.push((
                old_tok,
                new_tok,
                canonical_doc_path,
                canonical_dir,
                parent_dir_id,
            ));
        }

        let mut guard = self
            .scopes
            .write()
            .map_err(|_| "Asset scope lock poisoned".to_string())?;
        let Some(entry) = guard.get_mut(window_label) else {
            return Ok((Vec::new(), None));
        };
        let mut payloads = Vec::with_capacity(prepared.len());
        let mut promoted_active_path = None;
        for (old_tok, new_tok, canonical_doc_path, canonical_dir, parent_dir_id) in prepared {
            if entry.open_docs.remove(&old_tok).is_none() {
                continue;
            }
            entry.open_docs.insert(
                new_tok.clone(),
                AuthorizedDocEntry {
                    doc_token: new_tok.clone(),
                    canonical_doc_path: canonical_doc_path.clone(),
                    canonical_dir: canonical_dir.clone(),
                    parent_dir_id,
                },
            );
            if entry.active_doc_token.as_deref() == Some(old_tok.as_str()) {
                entry.active_doc_token = Some(new_tok.clone());
                promoted_active_path = Some(canonical_doc_path.clone());
            }
            payloads.push(RenamedTabPayload {
                old_doc_token: old_tok,
                new_path: canonical_doc_path.to_string_lossy().to_string(),
                new_dir_path: canonical_dir.to_string_lossy().to_string(),
                new_doc_token: new_tok,
            });
        }
        Ok((payloads, promoted_active_path))
    }

    pub fn collect_open_docs_under(
        &self,
        window_label: &str,
        target_base: &Path,
    ) -> Vec<(String, PathBuf)> {
        let Ok(guard) = self.scopes.read() else {
            return Vec::new();
        };
        let Some(entry) = guard.get(window_label) else {
            return Vec::new();
        };
        entry
            .open_docs
            .values()
            .filter(|d| path_eq_or_strip_prefix(&d.canonical_doc_path, target_base).is_some())
            .map(|d| (d.doc_token.clone(), d.canonical_doc_path.clone()))
            .collect()
    }

    pub fn purge_deleted_tokens(&self, window_label: &str, deleted_tokens: &[String]) -> bool {
        if deleted_tokens.is_empty() {
            return false;
        }
        let Ok(mut guard) = self.scopes.write() else {
            return false;
        };
        let Some(entry) = guard.get_mut(window_label) else {
            return false;
        };
        let mut active_removed = false;
        for tok in deleted_tokens {
            entry.open_docs.remove(tok);
            if entry.active_doc_token.as_deref() == Some(tok.as_str()) {
                entry.active_doc_token = None;
                active_removed = true;
            }
        }
        active_removed
    }
}

pub fn infer_safe_image_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "svg" => Some("image/svg+xml"),
        "bmp" => Some("image/bmp"),
        "avif" => Some("image/avif"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

pub fn handle_mdasset_request(
    registry: &MdAssetRegistry,
    window_label: &str,
    req: Request<Vec<u8>>,
) -> Response<Vec<u8>> {
    if req.method() != Method::GET && req.method() != Method::HEAD {
        return empty_response(StatusCode::METHOD_NOT_ALLOWED);
    }
    let req_path = req.uri().path();
    let Some((token_part, encoded_rel)) = req_path.trim_start_matches('/').split_once('/') else {
        return empty_response(StatusCode::FORBIDDEN);
    };
    if encoded_rel.is_empty() {
        return empty_response(StatusCode::FORBIDDEN);
    }
    let Some(scope) = registry.get_doc_scope_by_token(window_label, token_part) else {
        return empty_response(StatusCode::FORBIDDEN);
    };
    if scope.doc_token.as_deref() != Some(token_part) {
        return empty_response(StatusCode::FORBIDDEN);
    }
    let (rel_path, file, meta) = match crate::commands::fs_atomic::open_authorized_relative_file(
        &scope.canonical_dir,
        scope.parent_dir_id.as_ref(),
        encoded_rel,
    ) {
        Ok(v) => v,
        Err(crate::commands::fs_atomic::RelativeAssetOpenError::BadRequest) => {
            return empty_response(StatusCode::BAD_REQUEST);
        }
        Err(crate::commands::fs_atomic::RelativeAssetOpenError::Forbidden) => {
            return empty_response(StatusCode::FORBIDDEN);
        }
        Err(crate::commands::fs_atomic::RelativeAssetOpenError::NotFound) => {
            return empty_response(StatusCode::NOT_FOUND);
        }
    };
    let Some(mime) = infer_safe_image_mime(&rel_path) else {
        return empty_response(StatusCode::UNSUPPORTED_MEDIA_TYPE);
    };
    if meta.len() > crate::commands::fs_atomic::MAX_MDASSET_BYTES {
        return empty_response(StatusCode::PAYLOAD_TOO_LARGE);
    }

    if req.method() == Method::HEAD {
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime)
            .header(header::CONTENT_LENGTH, meta.len().to_string())
            .header(header::CACHE_CONTROL, "no-store")
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
            .header(
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; style-src 'unsafe-inline'",
            )
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()));
    }

    let bytes = match crate::commands::fs_atomic::read_file_handle_bounded(
        file,
        &meta,
        crate::commands::fs_atomic::MAX_MDASSET_BYTES,
        "本地资源",
    ) {
        Ok(b) => b,
        Err(_) => return empty_response(StatusCode::PAYLOAD_TOO_LARGE),
    };

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff")
        .header(
            header::CONTENT_SECURITY_POLICY,
            "default-src 'none'; style-src 'unsafe-inline'",
        )
        .body(bytes)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn empty_response(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .body(Vec::new())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_req(method: Method, path: &str) -> Request<Vec<u8>> {
        Request::builder()
            .method(method)
            .uri(format!("mdasset://localhost{path}"))
            .body(Vec::new())
            .unwrap()
    }

    #[test]
    fn serves_valid_relative_image_and_blocks_traversal_and_symlinks() {
        let base = std::env::temp_dir().join(format!("typeveil_asset_{}", std::process::id()));
        let assets = base.join("assets");
        let outside =
            std::env::temp_dir().join(format!("typeveil_outside_{}.png", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(&assets).unwrap();
        fs::write(base.join("note.md"), "# hi").unwrap();
        fs::write(assets.join("demo.png"), b"pngdata").unwrap();
        fs::write(&outside, b"secret").unwrap();

        let reg = MdAssetRegistry::default();
        let token = reg
            .authorize_document("main", &base.join("note.md"), false, true)
            .unwrap();
        assert!(token.starts_with("doc-") && token.len() == 36);
        let scope = reg.get_scope("main").unwrap();
        assert!(scope.parent_dir_id.is_some());

        let ok = handle_mdasset_request(
            &reg,
            "main",
            make_req(Method::GET, &format!("/{token}/assets/demo.png")),
        );
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(ok.body().as_slice(), b"pngdata");

        let head = handle_mdasset_request(
            &reg,
            "main",
            make_req(Method::HEAD, &format!("/{token}/assets/demo.png")),
        );
        assert_eq!(head.status(), StatusCode::OK);
        assert!(head.body().is_empty());

        let post = handle_mdasset_request(
            &reg,
            "main",
            make_req(Method::POST, &format!("/{token}/assets/demo.png")),
        );
        assert_eq!(post.status(), StatusCode::METHOD_NOT_ALLOWED);

        let wrong_tok = handle_mdasset_request(
            &reg,
            "main",
            make_req(Method::GET, "/wrong-token/assets/demo.png"),
        );
        assert_eq!(wrong_tok.status(), StatusCode::FORBIDDEN);

        let traversal = handle_mdasset_request(
            &reg,
            "main",
            make_req(
                Method::GET,
                &format!(
                    "/{token}/../{}",
                    outside.file_name().unwrap().to_string_lossy()
                ),
            ),
        );
        assert_eq!(traversal.status(), StatusCode::FORBIDDEN);

        let non_image = handle_mdasset_request(
            &reg,
            "main",
            make_req(Method::GET, &format!("/{token}/note.md")),
        );
        assert_eq!(non_image.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

        let missing = handle_mdasset_request(
            &reg,
            "main",
            make_req(Method::GET, &format!("/{token}/assets/missing.png")),
        );
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);

        #[cfg(unix)]
        {
            let link_path = assets.join("escape.png");
            std::os::unix::fs::symlink(&outside, &link_path).unwrap();
            let symlink_resp = handle_mdasset_request(
                &reg,
                "main",
                make_req(Method::GET, &format!("/{token}/assets/escape.png")),
            );
            assert_eq!(symlink_resp.status(), StatusCode::FORBIDDEN);
        }

        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_file(&outside);
    }
}
