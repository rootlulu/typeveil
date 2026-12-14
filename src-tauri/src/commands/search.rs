use crate::commands::fs_atomic::{
    is_allowed_document_path, read_file_nofollow_bounded, verify_workspace_dir_strict,
};
use crate::license::LicenseManager;
use crate::protocol::mdasset::{MdAssetRegistry, VerifiedNodeId};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State, Window};

const MAX_SEARCH_DEPTH: usize = 64;
const MAX_SEARCH_FILES: usize = 10_000;
const MAX_SEARCH_FILE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_TOTAL_MATCHES: usize = 2_000;
const MAX_MATCHES_PER_FILE: usize = 100;
const PREVIEW_MAX_CHARS: usize = 160;
const PREVIEW_LEAD_CHARS: usize = 44;
const LINE_TEXT_MAX_CHARS: usize = 240;

struct WindowSearchSlot {
    active_id: u64,
    cancel: Arc<AtomicBool>,
    last_cancelled_id: u64,
}

impl Default for WindowSearchSlot {
    fn default() -> Self {
        Self {
            active_id: 0,
            cancel: Arc::new(AtomicBool::new(false)),
            last_cancelled_id: 0,
        }
    }
}

#[derive(Default)]
pub struct GlobalSearchState {
    slots: Mutex<HashMap<String, WindowSearchSlot>>,
}

impl GlobalSearchState {
    pub fn begin(&self, window_label: &str, search_id: u64) -> Option<Arc<AtomicBool>> {
        let mut guard = self.slots.lock().ok()?;
        let slot = guard.entry(window_label.to_string()).or_default();
        if search_id != 0 && slot.last_cancelled_id == search_id {
            return None;
        }
        slot.cancel.store(true, Ordering::Release);
        let cancel = Arc::new(AtomicBool::new(false));
        slot.active_id = search_id;
        slot.cancel = cancel.clone();
        Some(cancel)
    }

    pub fn cancel(&self, window_label: &str, search_id: u64) {
        if let Ok(mut guard) = self.slots.lock() {
            let slot = guard.entry(window_label.to_string()).or_default();
            if search_id != 0 {
                slot.last_cancelled_id = search_id;
            }
            if search_id == 0 || slot.active_id == search_id {
                slot.cancel.store(true, Ordering::Release);
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlobalSearchArgs {
    pub search_id: u64,
    pub target_dir: String,
    pub query: String,
    #[serde(default)]
    pub case_sensitive: bool,
    #[serde(default)]
    pub whole_word: bool,
    #[serde(default)]
    pub include_glob: Option<String>,
    #[serde(default)]
    pub exclude_glob: Option<String>,
    #[serde(default)]
    pub exclude_paths: Vec<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GlobalSearchLineMatch {
    pub line: usize,
    pub col: usize,
    pub match_len: usize,
    pub preview: String,
    pub preview_match_start: usize,
    pub preview_match_len: usize,
    pub line_text: String,
    pub occurrence_in_file: usize,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GlobalSearchFileGroup {
    pub path: String,
    pub relative_path: String,
    pub file_name: String,
    pub matches: Vec<GlobalSearchLineMatch>,
    pub truncated_in_file: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct GlobalSearchResponse {
    pub search_id: u64,
    pub cancelled: bool,
    pub target_dir: String,
    pub groups: Vec<GlobalSearchFileGroup>,
    pub total_matches: usize,
    pub scanned_files: usize,
    pub truncated: bool,
}

fn verify_target_search_dir(
    authorized_roots: &[(PathBuf, Option<VerifiedNodeId>)],
    raw_target: &str,
) -> Result<PathBuf, String> {
    if authorized_roots.is_empty() {
        return Err("请先选择或打开要搜索的文件夹".to_string());
    }
    let trimmed = raw_target.trim();
    if trimmed.is_empty() {
        return Err("搜索文件夹路径不能为空".to_string());
    }
    let candidate = PathBuf::from(trimmed);
    let canonical = fs::canonicalize(&candidate).map_err(|_| "所选搜索文件夹不存在".to_string())?;

    for (root, root_id) in authorized_roots {
        if let Ok(verified) = verify_workspace_dir_strict(root, &canonical, root_id.as_ref()) {
            return Ok(verified.path);
        }
    }
    Err("拒绝搜索未授权目录，请通过“选择文件夹”授权目标目录".to_string())
}

#[derive(Clone, Debug)]
struct ParsedGlob {
    pattern: String,
    anchored: bool,
    dir_only: bool,
    has_wildcard: bool,
}

fn split_glob_top_level(raw: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut brace_depth = 0usize;
    for ch in raw.chars() {
        match ch {
            '{' => {
                brace_depth += 1;
                cur.push(ch);
            }
            '}' => {
                brace_depth = brace_depth.saturating_sub(1);
                cur.push(ch);
            }
            ',' if brace_depth == 0 => {
                parts.push(std::mem::take(&mut cur));
            }
            _ => cur.push(ch),
        }
    }
    if !cur.is_empty() {
        parts.push(cur);
    }
    parts
}

fn expand_single_braces(pattern: &str) -> Vec<String> {
    let Some(open_idx) = pattern.find('{') else {
        return vec![pattern.to_string()];
    };
    let rest = &pattern[open_idx + 1..];
    let Some(close_rel) = rest.find('}') else {
        return vec![pattern.to_string()];
    };
    let inner = &rest[..close_rel];
    if inner.contains('{') || !inner.contains(',') {
        return vec![pattern.to_string()];
    }
    let prefix = &pattern[..open_idx];
    let suffix = &rest[close_rel + 1..];
    let mut out = Vec::new();
    for alt in inner.split(',').take(32) {
        out.push(format!("{prefix}{}{suffix}", alt.trim()));
    }
    out
}

fn collapse_slashes(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_slash = false;
    for ch in s.chars() {
        let norm = if ch == '\\' { '/' } else { ch };
        if norm == '/' {
            if !prev_slash {
                out.push('/');
                prev_slash = true;
            }
        } else {
            out.push(norm);
            prev_slash = false;
        }
    }
    out
}

fn parse_glob_patterns(raw: Option<&str>) -> Vec<ParsedGlob> {
    let Some(s) = raw else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for raw_part in split_glob_top_level(s) {
        let trimmed = raw_part.trim();
        if trimmed.is_empty() {
            continue;
        }
        for expanded in expand_single_braces(trimmed) {
            let mut norm = collapse_slashes(expanded.trim());
            while let Some(stripped) = norm.strip_prefix("./") {
                norm = stripped.to_string();
            }
            let anchored = norm.starts_with('/');
            while let Some(stripped) = norm.strip_prefix('/') {
                norm = stripped.to_string();
            }
            let dir_only = norm.ends_with('/');
            while let Some(stripped) = norm.strip_suffix('/') {
                norm = stripped.to_string();
            }
            if norm.is_empty() {
                continue;
            }
            let has_wildcard = norm.contains('*') || norm.contains('?');
            out.push(ParsedGlob {
                pattern: norm,
                anchored,
                dir_only,
                has_wildcard,
            });
        }
    }
    out
}

#[derive(Clone, Copy)]
enum GlobToken {
    DoubleStarSlash,
    DoubleStar,
    Star,
    Question,
    Literal(char),
}

fn tokenize_glob(pat: &[char]) -> Vec<GlobToken> {
    let mut tokens = Vec::with_capacity(pat.len());
    let mut i = 0usize;
    while i < pat.len() {
        if pat[i] == '*' {
            let mut stars = 1usize;
            while i + stars < pat.len() && pat[i + stars] == '*' {
                stars += 1;
            }
            i += stars;
            if stars >= 2 {
                if i < pat.len() && pat[i] == '/' {
                    i += 1;
                    tokens.push(GlobToken::DoubleStarSlash);
                } else {
                    tokens.push(GlobToken::DoubleStar);
                }
            } else {
                tokens.push(GlobToken::Star);
            }
        } else if pat[i] == '?' {
            i += 1;
            tokens.push(GlobToken::Question);
        } else {
            tokens.push(GlobToken::Literal(pat[i]));
            i += 1;
        }
    }
    tokens
}

fn glob_match_segments(pat: &[char], text: &[char]) -> bool {
    let tokens = tokenize_glob(pat);
    let n = text.len();
    let mut dp = vec![false; n + 1];
    dp[0] = true;

    for token in tokens {
        let mut next = vec![false; n + 1];
        match token {
            GlobToken::DoubleStar => {
                let mut seen = false;
                for j in 0..=n {
                    if dp[j] {
                        seen = true;
                    }
                    if seen {
                        next[j] = true;
                    }
                }
            }
            GlobToken::DoubleStarSlash => {
                for j in 0..=n {
                    if !dp[j] {
                        continue;
                    }
                    next[j] = true;
                    for (k, &ch) in text.iter().enumerate().skip(j) {
                        if ch == '/' {
                            next[k + 1] = true;
                        }
                    }
                }
            }
            GlobToken::Star => {
                let mut active = false;
                for j in 0..=n {
                    if dp[j] {
                        active = true;
                    }
                    if active {
                        next[j] = true;
                    }
                    if j < n && text[j] == '/' {
                        active = false;
                    }
                }
            }
            GlobToken::Question => {
                for j in 0..n {
                    if dp[j] && text[j] != '/' {
                        next[j + 1] = true;
                    }
                }
            }
            GlobToken::Literal(expected) => {
                for j in 0..n {
                    if dp[j] && expected == text[j] {
                        next[j + 1] = true;
                    }
                }
            }
        }
        dp = next;
    }

    dp[n]
}

fn matches_single_glob(glob: &ParsedGlob, relative_posix: &str, file_name: &str) -> bool {
    let rel_lower: Vec<char> = relative_posix.to_lowercase().chars().collect();
    let pat_lower: Vec<char> = glob.pattern.to_lowercase().chars().collect();

    if glob.dir_only {
        let mut dir_pat = pat_lower.clone();
        dir_pat.extend(['/', '*', '*']);
        if glob_match_segments(&dir_pat, &rel_lower) {
            return true;
        }
        if !glob.anchored && !glob.pattern.contains('/') {
            let mut anywhere = vec!['*', '*', '/'];
            anywhere.extend(dir_pat);
            return glob_match_segments(&anywhere, &rel_lower);
        }
        return false;
    }

    if glob.has_wildcard {
        if glob_match_segments(&pat_lower, &rel_lower) {
            return true;
        }
        if !glob.anchored && !glob.pattern.contains('/') {
            let name_lower: Vec<char> = file_name.to_lowercase().chars().collect();
            return glob_match_segments(&pat_lower, &name_lower);
        }
        return false;
    }

    // Pure literal path or directory name (no `*` or `?`): match exact path or subtree under that directory.
    if glob_match_segments(&pat_lower, &rel_lower) {
        return true;
    }
    let mut dir_pat = pat_lower.clone();
    dir_pat.extend(['/', '*', '*']);
    if glob_match_segments(&dir_pat, &rel_lower) {
        return true;
    }
    if !glob.anchored && !glob.pattern.contains('/') {
        let name_lower: Vec<char> = file_name.to_lowercase().chars().collect();
        if glob_match_segments(&pat_lower, &name_lower) {
            return true;
        }
        if let Some((parent_part, _)) = relative_posix.rsplit_once('/') {
            let pat_str = glob.pattern.to_lowercase();
            if parent_part
                .split('/')
                .any(|seg| seg.to_lowercase() == pat_str)
            {
                return true;
            }
        }
    }
    false
}

fn matches_glob_filters(
    relative_posix: &str,
    file_name: &str,
    include_patterns: &[ParsedGlob],
    exclude_patterns: &[ParsedGlob],
) -> bool {
    if !include_patterns.is_empty()
        && !include_patterns
            .iter()
            .any(|p| matches_single_glob(p, relative_posix, file_name))
    {
        return false;
    }
    if exclude_patterns
        .iter()
        .any(|p| matches_single_glob(p, relative_posix, file_name))
    {
        return false;
    }
    true
}

fn is_cjk_char(ch: char) -> bool {
    let c = ch as u32;
    matches!(
        c,
        0x3040..=0x30FF
            | 0x3100..=0x312F
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xAC00..=0xD7AF
            | 0xF900..=0xFAFF
            | 0x20000..=0x2FA1F
    )
}

fn is_word_char(ch: char) -> bool {
    ch == '_' || (ch.is_alphanumeric() && !is_cjk_char(ch))
}

fn check_whole_word_boundary(line: &str, start_byte: usize, end_byte: usize) -> bool {
    let matched = &line[start_byte..end_byte];
    if let Some(first) = matched.chars().next() {
        if is_word_char(first) {
            if let Some(prev) = line[..start_byte].chars().next_back() {
                if is_word_char(prev) {
                    return false;
                }
            }
        }
    }
    if let Some(last) = matched.chars().next_back() {
        if is_word_char(last) {
            if let Some(next) = line[end_byte..].chars().next() {
                if is_word_char(next) {
                    return false;
                }
            }
        }
    }
    true
}

fn find_line_match_byte_ranges(
    line: &str,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    query_lower_chars: &[char],
) -> Vec<(usize, usize)> {
    if query.is_empty() || line.is_empty() {
        return Vec::new();
    }
    let mut hits = Vec::new();

    if case_sensitive {
        let mut pos = 0usize;
        while let Some(rel) = line[pos..].find(query) {
            let start = pos + rel;
            let end = start + query.len();
            if !whole_word || check_whole_word_boundary(line, start, end) {
                hits.push((start, end));
                pos = end;
            } else {
                pos = start + line[start..].chars().next().map_or(1, char::len_utf8);
            }
        }
        return hits;
    }

    if query.is_ascii() && line.is_ascii() {
        let hay = line.as_bytes();
        let needle = query.as_bytes();
        if needle.len() > hay.len() {
            return hits;
        }
        let mut i = 0usize;
        while i + needle.len() <= hay.len() {
            if hay[i..i + needle.len()].eq_ignore_ascii_case(needle) {
                let end = i + needle.len();
                if !whole_word || check_whole_word_boundary(line, i, end) {
                    hits.push((i, end));
                    i = end;
                    continue;
                }
            }
            i += 1;
        }
        return hits;
    }

    // Unicode-safe case-insensitive match preserving exact original codepoint boundaries.
    if query_lower_chars.is_empty() {
        return hits;
    }
    let mut folded: Vec<(char, usize, usize)> = Vec::with_capacity(line.len());
    for (byte_idx, ch) in line.char_indices() {
        let ch_end = byte_idx + ch.len_utf8();
        for lower_ch in ch.to_lowercase() {
            folded.push((lower_ch, byte_idx, ch_end));
        }
    }
    let qlen = query_lower_chars.len();
    if folded.len() < qlen {
        return hits;
    }
    let mut idx = 0usize;
    while idx + qlen <= folded.len() {
        let start_aligned = idx == 0 || folded[idx - 1].1 != folded[idx].1;
        if start_aligned {
            let mut ok = true;
            for j in 0..qlen {
                if folded[idx + j].0 != query_lower_chars[j] {
                    ok = false;
                    break;
                }
            }
            if ok {
                let end_aligned = idx + qlen == folded.len()
                    || folded[idx + qlen].1 != folded[idx + qlen - 1].1;
                if end_aligned {
                    let start = folded[idx].1;
                    let end = folded[idx + qlen - 1].2;
                    if !whole_word || check_whole_word_boundary(line, start, end) {
                        hits.push((start, end));
                        idx += qlen;
                        continue;
                    }
                }
            }
        }
        idx += 1;
    }
    hits
}

fn split_lines_universal(content: &str) -> Vec<&str> {
    let bytes = content.as_bytes();
    let mut lines = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            lines.push(&content[start..i]);
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 2;
            } else {
                i += 1;
            }
            start = i;
        } else if bytes[i] == b'\n' {
            lines.push(&content[start..i]);
            i += 1;
            start = i;
        } else {
            i += 1;
        }
    }
    lines.push(&content[start..]);
    lines
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (count, ch) in s.chars().enumerate() {
        if count >= max_chars {
            break;
        }
        out.push(ch);
    }
    out
}

fn build_line_preview(line: &str, start_byte: usize, end_byte: usize) -> (String, usize, usize) {
    let leading = line.len() - line.trim_start().len();
    let trailing = line.trim_end().len();
    let visible_start_byte = leading.min(start_byte);
    let visible_end_byte = trailing
        .max(end_byte)
        .max(visible_start_byte)
        .min(line.len());
    let trimmed = &line[visible_start_byte..visible_end_byte];
    let rel_start = start_byte - visible_start_byte;
    let rel_end = end_byte - visible_start_byte;

    let char_offsets: Vec<(usize, char)> = trimmed.char_indices().collect();
    let total_chars = char_offsets.len();

    let match_start_char = char_offsets
        .binary_search_by_key(&rel_start, |(b, _)| *b)
        .unwrap_or_else(|i| i);
    let match_end_char = if rel_end >= trimmed.len() {
        total_chars
    } else {
        char_offsets
            .binary_search_by_key(&rel_end, |(b, _)| *b)
            .unwrap_or_else(|i| i)
    };

    if total_chars <= PREVIEW_MAX_CHARS {
        let preview_match_start = trimmed[..rel_start].encode_utf16().count();
        let preview_match_len = trimmed[rel_start..rel_end].encode_utf16().count();
        return (trimmed.to_string(), preview_match_start, preview_match_len);
    }

    let win_start_char = match_start_char.saturating_sub(PREVIEW_LEAD_CHARS);
    let win_end_char = (win_start_char + PREVIEW_MAX_CHARS)
        .max(match_end_char.min(win_start_char + PREVIEW_MAX_CHARS + 32))
        .min(total_chars);

    let slice_start_byte = char_offsets[win_start_char].0;
    let slice_end_byte = if win_end_char >= total_chars {
        trimmed.len()
    } else {
        char_offsets[win_end_char].0
    };
    let slice = &trimmed[slice_start_byte..slice_end_byte];

    let mut preview = String::with_capacity(slice.len() + 6);
    let mut prefix_utf16 = 0usize;
    if win_start_char > 0 {
        preview.push('…');
        prefix_utf16 = '…'.len_utf16();
    }
    preview.push_str(slice);
    if win_end_char < total_chars {
        preview.push('…');
    }

    let adj_start = rel_start.saturating_sub(slice_start_byte).min(slice.len());
    let adj_end = rel_end.saturating_sub(slice_start_byte).min(slice.len());
    let preview_match_start = prefix_utf16 + slice[..adj_start].encode_utf16().count();
    let preview_match_len = slice[adj_start..adj_end].encode_utf16().count();

    (preview, preview_match_start, preview_match_len)
}

fn search_text_content(
    content: &str,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    query_lower_chars: &[char],
    max_matches: usize,
) -> (Vec<GlobalSearchLineMatch>, bool) {
    let mut matches = Vec::new();
    let mut truncated_in_file = false;
    let mut occurrence_in_file = 0usize;

    for (line_idx, line) in split_lines_universal(content).into_iter().enumerate() {
        let ranges = find_line_match_byte_ranges(
            line,
            query,
            case_sensitive,
            whole_word,
            query_lower_chars,
        );
        if ranges.is_empty() {
            continue;
        }
        let line_text = truncate_chars(line.trim(), LINE_TEXT_MAX_CHARS);
        for (start_byte, end_byte) in ranges {
            if matches.len() >= max_matches {
                truncated_in_file = true;
                return (matches, truncated_in_file);
            }
            let col = line[..start_byte].encode_utf16().count();
            let match_len = line[start_byte..end_byte].encode_utf16().count();
            let (preview, preview_match_start, preview_match_len) =
                build_line_preview(line, start_byte, end_byte);
            matches.push(GlobalSearchLineMatch {
                line: line_idx + 1,
                col,
                match_len,
                preview,
                preview_match_start,
                preview_match_len,
                line_text: line_text.clone(),
                occurrence_in_file,
            });
            occurrence_in_file += 1;
        }
    }

    (matches, truncated_in_file)
}

fn normalize_lexical_posix(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    // Reject Windows UNC / network paths (`\\server\share` or `//server/share` or `\\?\UNC\...`)
    // without touching the filesystem.
    if trimmed.starts_with(r"\\?\UNC\")
        || trimmed.starts_with(r"\\?\unc\")
        || (trimmed.starts_with(r"\\") && !trimmed.starts_with(r"\\?\"))
        || trimmed.starts_with("//")
    {
        return None;
    }
    let without_verbatim = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);
    let posix = collapse_slashes(without_verbatim);
    if posix.split('/').any(|seg| seg == "..") {
        return None;
    }
    if posix == "/" {
        Some("/".to_string())
    } else {
        Some(posix.trim_end_matches('/').to_string())
    }
}

fn collect_excluded_relative_paths(verified_dir: &Path, raw_paths: &[String]) -> Vec<String> {
    let dir_raw = verified_dir.to_string_lossy();
    let Some(dir_norm) = normalize_lexical_posix(&dir_raw) else {
        return Vec::new();
    };
    let case_insensitive = cfg!(any(target_os = "windows", target_os = "macos"));
    let dir_cmp = if case_insensitive {
        dir_norm.to_lowercase()
    } else {
        dir_norm.clone()
    };
    let prefix = if dir_cmp == "/" {
        "/".to_string()
    } else {
        format!("{dir_cmp}/")
    };

    let mut out = Vec::new();
    for raw in raw_paths {
        let Some(cand_norm) = normalize_lexical_posix(raw) else {
            continue;
        };
        let cand_cmp = if case_insensitive {
            cand_norm.to_lowercase()
        } else {
            cand_norm
        };
        if let Some(rel) = cand_cmp.strip_prefix(&prefix) {
            if !rel.is_empty() {
                out.push(rel.to_string());
            }
        }
    }
    out
}

fn is_excluded_relative(rel_posix: &str, excluded_rels: &[String]) -> bool {
    if excluded_rels.is_empty() {
        return false;
    }
    let case_insensitive = cfg!(any(target_os = "windows", target_os = "macos"));
    let cand = if case_insensitive {
        rel_posix.to_lowercase()
    } else {
        rel_posix.to_string()
    };
    excluded_rels.iter().any(|ex| {
        cand == *ex
            || (cand.len() > ex.len()
                && cand.starts_with(ex.as_str())
                && cand.as_bytes()[ex.len()] == b'/')
    })
}

fn collect_candidate_files(
    root: &Path,
    include_patterns: &[ParsedGlob],
    exclude_patterns: &[ParsedGlob],
    excluded_rels: &[String],
    cancel: &AtomicBool,
) -> (Vec<(PathBuf, String, String)>, bool, bool) {
    let mut stack: Vec<(PathBuf, String, usize)> = vec![(root.to_path_buf(), String::new(), 0)];
    let mut files = Vec::new();
    let mut truncated_scan = false;

    while let Some((dir, rel_prefix, depth)) = stack.pop() {
        if cancel.load(Ordering::Acquire) {
            return (Vec::new(), true, false);
        }
        if depth > MAX_SEARCH_DEPTH {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        let mut subdirs = Vec::new();
        for entry in entries.flatten() {
            if cancel.load(Ordering::Acquire) {
                return (Vec::new(), true, false);
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') || name == "node_modules" || name == "target" {
                continue;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            let rel = if rel_prefix.is_empty() {
                name.clone()
            } else {
                format!("{rel_prefix}/{name}")
            };
            if is_excluded_relative(&rel, excluded_rels) {
                continue;
            }
            if ft.is_dir() {
                subdirs.push((path, rel));
            } else if ft.is_file() {
                if !is_allowed_document_path(&path) {
                    continue;
                }
                if !matches_glob_filters(&rel, &name, include_patterns, exclude_patterns) {
                    continue;
                }
                if files.len() >= MAX_SEARCH_FILES {
                    truncated_scan = true;
                    break;
                }
                files.push((path, rel, name));
            }
        }
        if truncated_scan {
            break;
        }
        subdirs.sort_by(|a, b| b.1.to_lowercase().cmp(&a.1.to_lowercase()));
        for (sub_path, sub_rel) in subdirs {
            stack.push((sub_path, sub_rel, depth + 1));
        }
    }

    files.sort_by(|a, b| a.1.to_lowercase().cmp(&b.1.to_lowercase()));
    (files, false, truncated_scan)
}

fn execute_folder_search(
    verified_dir: &Path,
    args: &GlobalSearchArgs,
    cancel: &AtomicBool,
) -> Result<GlobalSearchResponse, String> {
    let empty = |cancelled: bool| GlobalSearchResponse {
        search_id: args.search_id,
        cancelled,
        target_dir: verified_dir.to_string_lossy().to_string(),
        groups: Vec::new(),
        total_matches: 0,
        scanned_files: 0,
        truncated: false,
    };

    if args.query.is_empty() {
        return Ok(empty(false));
    }

    let include_patterns = parse_glob_patterns(args.include_glob.as_deref());
    let exclude_patterns = parse_glob_patterns(args.exclude_glob.as_deref());
    let excluded_rels = collect_excluded_relative_paths(verified_dir, &args.exclude_paths);

    let (candidates, cancelled, truncated_scan) = collect_candidate_files(
        verified_dir,
        &include_patterns,
        &exclude_patterns,
        &excluded_rels,
        cancel,
    );
    if cancelled {
        return Ok(empty(true));
    }

    let query_lower_chars: Vec<char> = if !args.case_sensitive {
        args.query.to_lowercase().chars().collect()
    } else {
        Vec::new()
    };

    let worker_count = if candidates.len() < 16 {
        1
    } else {
        std::thread::available_parallelism()
            .map(|n| n.get().min(4))
            .unwrap_or(2)
    };

    let next_idx = AtomicUsize::new(0);
    let scanned_count = AtomicUsize::new(0);
    let approx_hits = AtomicUsize::new(0);
    let hit_cap = AtomicBool::new(false);

    let worker_res: Result<Vec<Vec<(usize, GlobalSearchFileGroup)>>, String> =
        std::thread::scope(|scope| {
            let mut handles = Vec::with_capacity(worker_count);
            for _ in 0..worker_count {
                let candidates_ref = &candidates;
                let query_ref = args.query.as_str();
                let query_lower_ref = &query_lower_chars;
                let case_sensitive = args.case_sensitive;
                let whole_word = args.whole_word;
                let next_idx_ref = &next_idx;
                let scanned_count_ref = &scanned_count;
                let approx_hits_ref = &approx_hits;
                let hit_cap_ref = &hit_cap;

                handles.push(scope.spawn(move || {
                    let mut local = Vec::new();
                    loop {
                        if cancel.load(Ordering::Acquire) || hit_cap_ref.load(Ordering::Acquire) {
                            break;
                        }
                        let idx = next_idx_ref.fetch_add(1, Ordering::Relaxed);
                        if idx >= candidates_ref.len() {
                            break;
                        }
                        let (ref path, ref rel, ref file_name) = candidates_ref[idx];
                        let Ok((bytes, _meta)) =
                            read_file_nofollow_bounded(path, MAX_SEARCH_FILE_BYTES, "搜索文档")
                        else {
                            continue;
                        };
                        let Ok(raw_text) = std::str::from_utf8(&bytes) else {
                            continue;
                        };
                        scanned_count_ref.fetch_add(1, Ordering::Relaxed);
                        let text = raw_text.strip_prefix('\u{feff}').unwrap_or(raw_text);
                        let (matches, truncated_in_file) = search_text_content(
                            text,
                            query_ref,
                            case_sensitive,
                            whole_word,
                            query_lower_ref,
                            MAX_MATCHES_PER_FILE,
                        );
                        if matches.is_empty() {
                            continue;
                        }
                        let prev = approx_hits_ref.fetch_add(matches.len(), Ordering::Relaxed);
                        if prev + matches.len() > MAX_TOTAL_MATCHES {
                            hit_cap_ref.store(true, Ordering::Release);
                        }
                        local.push((
                            idx,
                            GlobalSearchFileGroup {
                                path: path.to_string_lossy().to_string(),
                                relative_path: rel.clone(),
                                file_name: file_name.clone(),
                                matches,
                                truncated_in_file,
                            },
                        ));
                    }
                    local
                }));
            }

            let mut collected = Vec::with_capacity(handles.len());
            let mut panicked = false;
            for h in handles {
                match h.join() {
                    Ok(v) => collected.push(v),
                    Err(_) => {
                        cancel.store(true, Ordering::Release);
                        panicked = true;
                    }
                }
            }
            if panicked {
                Err("搜索工作线程异常，请重试".to_string())
            } else {
                Ok(collected)
            }
        });

    let per_worker = worker_res?;
    if cancel.load(Ordering::Acquire) {
        return Ok(empty(true));
    }

    let mut indexed: Vec<(usize, GlobalSearchFileGroup)> =
        per_worker.into_iter().flatten().collect();
    indexed.sort_by_key(|(idx, _)| *idx);

    let mut groups = Vec::with_capacity(indexed.len());
    let mut total_matches = 0usize;
    let mut truncated = truncated_scan || hit_cap.load(Ordering::Acquire);

    for (_, mut group) in indexed {
        let remaining = MAX_TOTAL_MATCHES.saturating_sub(total_matches);
        if remaining == 0 {
            truncated = true;
            break;
        }
        if group.matches.len() > remaining {
            group.matches.truncate(remaining);
            group.truncated_in_file = true;
            truncated = true;
        }
        if group.truncated_in_file {
            truncated = true;
        }
        total_matches += group.matches.len();
        groups.push(group);
    }

    Ok(GlobalSearchResponse {
        search_id: args.search_id,
        cancelled: false,
        target_dir: verified_dir.to_string_lossy().to_string(),
        groups,
        total_matches,
        scanned_files: scanned_count.load(Ordering::Relaxed),
        truncated,
    })
}

#[tauri::command]
pub async fn pick_search_folder(
    app: AppHandle,
    window: Window,
    initial_dir: Option<String>,
    license_mgr: State<'_, LicenseManager>,
) -> Result<Option<String>, String> {
    license_mgr.ensure_allowed(&app)?;
    let window_label = window.label().to_string();

    let app_for_init = app.clone();
    let label_for_init = window_label.clone();
    let start_dir = tauri::async_runtime::spawn_blocking(move || {
        let asset_registry = app_for_init.state::<MdAssetRegistry>();
        let roots = asset_registry.get_authorized_read_roots(&label_for_init);
        initial_dir
            .and_then(|raw| verify_target_search_dir(&roots, &raw).ok())
            .or_else(|| roots.into_iter().next().map(|(p, _)| p))
    })
    .await
    .map_err(|e| format!("解析搜索初始目录异常: {e}"))?;

    let mut dialog = rfd::AsyncFileDialog::new().set_parent(&window);
    if let Some(dir) = start_dir {
        #[cfg(target_os = "windows")]
        let clean = PathBuf::from(crate::commands::fs_atomic::strip_windows_verbatim_prefix(&dir));
        #[cfg(not(target_os = "windows"))]
        let clean = dir;
        dialog = dialog.set_directory(&clean);
    }

    let Some(picked) = dialog.pick_folder().await else {
        return Ok(None);
    };
    let picked_path = picked.path().to_path_buf();
    tauri::async_runtime::spawn_blocking(move || {
        let asset_registry = app.state::<MdAssetRegistry>();
        let folder = asset_registry.authorize_search_folder(&window_label, &picked_path)?;
        Ok(Some(folder))
    })
    .await
    .map_err(|e| format!("授权搜索文件夹后台任务异常: {e}"))?
}

#[tauri::command]
pub fn clear_search_folder(window: Window, asset_registry: State<'_, MdAssetRegistry>) {
    asset_registry.clear_search_folder(window.label());
}

#[tauri::command]
pub async fn search_in_folder(
    app: AppHandle,
    window: Window,
    args: GlobalSearchArgs,
) -> Result<GlobalSearchResponse, String> {
    let window_label = window.label().to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let license_mgr = app.state::<LicenseManager>();
        license_mgr.ensure_allowed(&app)?;

        // Verify authorization BEFORE advancing window search state so unauthorized calls
        // can never interrupt a legitimate in-flight search.
        let asset_registry = app.state::<MdAssetRegistry>();
        let authorized_roots = asset_registry.get_authorized_read_roots(&window_label);
        let verified_dir = verify_target_search_dir(&authorized_roots, &args.target_dir)?;

        let search_state = app.state::<GlobalSearchState>();
        let Some(cancel) = search_state.begin(&window_label, args.search_id) else {
            return Ok(GlobalSearchResponse {
                search_id: args.search_id,
                cancelled: true,
                target_dir: verified_dir.to_string_lossy().to_string(),
                groups: Vec::new(),
                total_matches: 0,
                scanned_files: 0,
                truncated: false,
            });
        };

        execute_folder_search(&verified_dir, &args, &cancel)
    })
    .await
    .map_err(|e| format!("全局搜索后台任务异常: {e}"))?
}

#[tauri::command]
pub fn cancel_global_search(
    window: Window,
    search_id: u64,
    search_state: State<'_, GlobalSearchState>,
) {
    search_state.cancel(window.label(), search_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_temp_tree(tag: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!(
            "typeveil_search_{}_{}",
            tag,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&base);
        fs::create_dir_all(base.join("docs/sub")).unwrap();
        fs::create_dir_all(base.join("notes.md")).unwrap();
        fs::create_dir_all(base.join("archive")).unwrap();
        fs::create_dir_all(base.join(".hidden")).unwrap();
        fs::create_dir_all(base.join("node_modules")).unwrap();

        fs::write(
            base.join("README.md"),
            "# Typeveil Guide\nHello world and hello_world   \n中文测试：全局搜索很顺滑\n",
        )
        .unwrap();
        fs::write(
            base.join("docs/sub/guide.md"),
            "Second Hello in subfolder\rAnother HELLO line\r\nba-a-a café 中文Rust测试\n",
        )
        .unwrap();
        fs::write(base.join("notes.md/trap.txt"), "Hello trap\n").unwrap();
        fs::write(base.join("archive/old.md"), "Old hello archived\n").unwrap();
        fs::write(base.join(".hidden/secret.md"), "hello hidden\n").unwrap();
        fs::write(base.join("node_modules/pkg.md"), "hello pkg\n").unwrap();
        fs::write(base.join("ignored.bin"), b"\x00\x01hello\xff").unwrap();
        fs::canonicalize(&base).unwrap()
    }

    #[test]
    fn searches_recursively_with_case_whole_word_and_glob_filters() {
        let base = make_temp_tree("basic");
        let cancel = AtomicBool::new(false);

        let res = execute_folder_search(
            &base,
            &GlobalSearchArgs {
                search_id: 1,
                target_dir: base.to_string_lossy().to_string(),
                query: "hello".to_string(),
                case_sensitive: false,
                whole_word: true,
                include_glob: Some("*.md".to_string()),
                exclude_glob: Some("archive/**".to_string()),
                exclude_paths: vec![],
            },
            &cancel,
        )
        .unwrap();
        assert!(!res.cancelled);
        // Must NOT include notes.md/trap.txt when include_glob is *.md!
        assert_eq!(res.groups.len(), 2);
        assert_eq!(res.groups[0].relative_path, "docs/sub/guide.md");
        assert_eq!(res.groups[0].matches.len(), 2);
        assert_eq!(res.groups[1].relative_path, "README.md");
        assert_eq!(res.groups[1].matches.len(), 1);

        // Trailing whitespace match must never panic!
        let ws_res = execute_folder_search(
            &base,
            &GlobalSearchArgs {
                search_id: 2,
                target_dir: base.to_string_lossy().to_string(),
                query: "  ".to_string(),
                case_sensitive: true,
                whole_word: false,
                include_glob: Some("README.md".to_string()),
                exclude_glob: None,
                exclude_paths: vec![],
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(ws_res.groups.len(), 1);
        assert_eq!(ws_res.groups[0].matches[0].line, 2);

        // Overlapping whole-word match in case-sensitive mode ("ba-a-a", query "a-a") + standalone \r line numbering
        let overlap = execute_folder_search(
            &base,
            &GlobalSearchArgs {
                search_id: 3,
                target_dir: base.to_string_lossy().to_string(),
                query: "a-a".to_string(),
                case_sensitive: true,
                whole_word: true,
                include_glob: Some("*.{md,markdown}".to_string()),
                exclude_glob: None,
                exclude_paths: vec![],
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(overlap.groups.len(), 1);
        assert_eq!(overlap.groups[0].matches[0].line, 3);
        assert_eq!(overlap.groups[0].matches[0].col, 3);

        // Non-ASCII whole-word: "caf" must NOT match "café"; "Rust" MUST match "中文Rust测试"
        let cafe = execute_folder_search(
            &base,
            &GlobalSearchArgs {
                search_id: 4,
                target_dir: base.to_string_lossy().to_string(),
                query: "caf".to_string(),
                case_sensitive: false,
                whole_word: true,
                include_glob: None,
                exclude_glob: None,
                exclude_paths: vec![],
            },
            &cancel,
        )
        .unwrap();
        assert!(cafe.groups.is_empty());

        let rust_cjk = execute_folder_search(
            &base,
            &GlobalSearchArgs {
                search_id: 5,
                target_dir: base.to_string_lossy().to_string(),
                query: "Rust".to_string(),
                case_sensitive: true,
                whole_word: true,
                include_glob: None,
                exclude_glob: None,
                exclude_paths: vec![],
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(rust_cjk.groups.len(), 1);

        // Excluded path (and UNC safety)
        let excluded_res = execute_folder_search(
            &base,
            &GlobalSearchArgs {
                search_id: 6,
                target_dir: base.to_string_lossy().to_string(),
                query: "全局搜索".to_string(),
                case_sensitive: false,
                whole_word: false,
                include_glob: None,
                exclude_glob: None,
                exclude_paths: vec![
                    r"\\127.0.0.1\share\evil.md".to_string(),
                    base.join("README.md").to_string_lossy().to_string(),
                ],
            },
            &cancel,
        )
        .unwrap();
        assert!(excluded_res.groups.is_empty());

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn enforces_authorized_roots_and_clears_search_root_on_reset() {
        let ws = make_temp_tree("auth_ws");
        let extra = make_temp_tree("auth_extra");
        let outside = make_temp_tree("auth_outside");

        let reg = MdAssetRegistry::default();
        reg.authorize_workspace_folder("main", &ws).unwrap();
        reg.authorize_search_folder("main", &extra).unwrap();

        let roots = reg.get_authorized_read_roots("main");
        assert!(verify_target_search_dir(&roots, &ws.join("docs/sub").to_string_lossy()).is_ok());
        assert!(verify_target_search_dir(&roots, &extra.to_string_lossy()).is_ok());
        assert!(verify_target_search_dir(&roots, &outside.to_string_lossy()).is_err());

        reg.clear_search_folder("main");
        let after_clear = reg.get_authorized_read_roots("main");
        assert!(verify_target_search_dir(&after_clear, &extra.to_string_lossy()).is_err());

        let _ = fs::remove_dir_all(&ws);
        let _ = fs::remove_dir_all(&extra);
        let _ = fs::remove_dir_all(&outside);
    }
}
