import type {
  GlobalSearchFileGroup,
  GlobalSearchLineMatch,
  GlobalSearchResponse,
} from '../bridge/tauri-api';
import { normalizeFsPath, normalizeFsPathForMatch, type OpenDocTab } from '../store/doc-session';
import { findLiteralSpans } from './search-highlight';

const PREVIEW_MAX_CHARS = 160;
const PREVIEW_LEAD_CHARS = 44;
const LINE_TEXT_MAX_CHARS = 240;
const MAX_MATCHES_PER_FILE = 100;
const MAX_TOTAL_MATCHES = 2_000;
const ALLOWED_DOC_EXT_RE = /\.(?:md|markdown|mdown|txt)$/i;

type GlobToken =
  | { kind: 'doubleStarSlash' }
  | { kind: 'doubleStar' }
  | { kind: 'star' }
  | { kind: 'question' }
  | { kind: 'literal'; ch: string };

interface ParsedGlob {
  pattern: string;
  anchored: boolean;
  dirOnly: boolean;
  hasWildcard: boolean;
}

function tokenizeGlob(lowerPattern: string): GlobToken[] {
  const chars = Array.from(lowerPattern);
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < chars.length) {
    if (chars[i] === '*') {
      let stars = 1;
      while (i + stars < chars.length && chars[i + stars] === '*') stars++;
      i += stars;
      if (stars >= 2) {
        if (i < chars.length && chars[i] === '/') {
          i++;
          tokens.push({ kind: 'doubleStarSlash' });
        } else {
          tokens.push({ kind: 'doubleStar' });
        }
      } else {
        tokens.push({ kind: 'star' });
      }
    } else if (chars[i] === '?') {
      i++;
      tokens.push({ kind: 'question' });
    } else {
      tokens.push({ kind: 'literal', ch: chars[i] });
      i++;
    }
  }
  return tokens;
}

export function globMatchPath(pattern: string, text: string): boolean {
  const tokens = tokenizeGlob(pattern.toLowerCase());
  const textChars = Array.from(text.toLowerCase());
  const n = textChars.length;
  let dp = new Array<boolean>(n + 1).fill(false);
  dp[0] = true;

  for (const token of tokens) {
    const next = new Array<boolean>(n + 1).fill(false);
    if (token.kind === 'doubleStar') {
      let seen = false;
      for (let j = 0; j <= n; j++) {
        if (dp[j]) seen = true;
        if (seen) next[j] = true;
      }
    } else if (token.kind === 'doubleStarSlash') {
      for (let j = 0; j <= n; j++) {
        if (!dp[j]) continue;
        next[j] = true;
        for (let k = j; k < n; k++) {
          if (textChars[k] === '/') next[k + 1] = true;
        }
      }
    } else if (token.kind === 'star') {
      let active = false;
      for (let j = 0; j <= n; j++) {
        if (dp[j]) active = true;
        if (active) next[j] = true;
        if (j < n && textChars[j] === '/') active = false;
      }
    } else if (token.kind === 'question') {
      for (let j = 0; j < n; j++) {
        if (dp[j] && textChars[j] !== '/') next[j + 1] = true;
      }
    } else {
      for (let j = 0; j < n; j++) {
        if (dp[j] && textChars[j] === token.ch) next[j + 1] = true;
      }
    }
    dp = next;
  }

  return dp[n];
}

function splitGlobTopLevel(raw: string): string[] {
  const parts: string[] = [];
  let cur = '';
  let depth = 0;
  for (const ch of raw) {
    if (ch === '{') {
      depth++;
      cur += ch;
    } else if (ch === '}') {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) parts.push(cur);
  return parts;
}

function expandSingleBraces(pattern: string): string[] {
  const openIdx = pattern.indexOf('{');
  if (openIdx === -1) return [pattern];
  const closeIdx = pattern.indexOf('}', openIdx + 1);
  if (closeIdx === -1) return [pattern];
  const inner = pattern.slice(openIdx + 1, closeIdx);
  if (inner.includes('{') || !inner.includes(',')) return [pattern];
  const prefix = pattern.slice(0, openIdx);
  const suffix = pattern.slice(closeIdx + 1);
  return inner
    .split(',')
    .slice(0, 32)
    .map((alt) => `${prefix}${alt.trim()}${suffix}`);
}

function parseGlobPatterns(raw?: string | null): ParsedGlob[] {
  if (!raw) return [];
  const out: ParsedGlob[] = [];
  for (const part of splitGlobTopLevel(raw)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    for (const expanded of expandSingleBraces(trimmed)) {
      let norm = expanded.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
      while (norm.startsWith('./')) norm = norm.slice(2);
      const anchored = norm.startsWith('/');
      while (norm.startsWith('/')) norm = norm.slice(1);
      const dirOnly = norm.endsWith('/');
      while (norm.endsWith('/')) norm = norm.slice(0, -1);
      if (!norm) continue;
      out.push({
        pattern: norm,
        anchored,
        dirOnly,
        hasWildcard: norm.includes('*') || norm.includes('?'),
      });
    }
  }
  return out;
}

function matchesSingleGlob(glob: ParsedGlob, relativePosix: string, fileName: string): boolean {
  if (glob.dirOnly) {
    if (globMatchPath(`${glob.pattern}/**`, relativePosix)) return true;
    if (!glob.anchored && !glob.pattern.includes('/')) {
      return globMatchPath(`**/${glob.pattern}/**`, relativePosix);
    }
    return false;
  }

  if (glob.hasWildcard) {
    if (globMatchPath(glob.pattern, relativePosix)) return true;
    if (!glob.anchored && !glob.pattern.includes('/')) {
      return globMatchPath(glob.pattern, fileName);
    }
    return false;
  }

  if (globMatchPath(glob.pattern, relativePosix)) return true;
  if (globMatchPath(`${glob.pattern}/**`, relativePosix)) return true;
  if (!glob.anchored && !glob.pattern.includes('/')) {
    if (globMatchPath(glob.pattern, fileName)) return true;
    const slashIdx = relativePosix.lastIndexOf('/');
    if (slashIdx > 0) {
      const patLower = glob.pattern.toLowerCase();
      if (
        relativePosix
          .slice(0, slashIdx)
          .split('/')
          .some((seg) => seg.toLowerCase() === patLower)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function matchesGlobFilters(
  relativePosix: string,
  fileName: string,
  includeGlob?: string | null,
  excludeGlob?: string | null,
): boolean {
  const includes = parseGlobPatterns(includeGlob);
  const excludes = parseGlobPatterns(excludeGlob);
  if (includes.length > 0 && !includes.some((p) => matchesSingleGlob(p, relativePosix, fileName))) {
    return false;
  }
  if (excludes.some((p) => matchesSingleGlob(p, relativePosix, fileName))) {
    return false;
  }
  return true;
}

function sliceUtf16Safe(str: string, maxUnits: number): string {
  if (str.length <= maxUnits) return str;
  let end = maxUnits;
  if (end > 0) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }
  return str.slice(0, end);
}

function buildLinePreview(
  line: string,
  start: number,
  end: number,
): { preview: string; previewMatchStart: number; previewMatchLen: number } {
  const leading = line.length - line.trimStart().length;
  const visibleStart = Math.min(leading, start);
  const raw = line.slice(visibleStart);
  const trimmed = raw.slice(0, Math.max(raw.trimEnd().length, end - visibleStart));
  const relStart = start - visibleStart;
  const relEnd = Math.min(trimmed.length, end - visibleStart);

  if (trimmed.length <= PREVIEW_MAX_CHARS) {
    return {
      preview: trimmed,
      previewMatchStart: relStart,
      previewMatchLen: Math.max(0, relEnd - relStart),
    };
  }

  let winStart = Math.max(0, relStart - PREVIEW_LEAD_CHARS);
  let winEnd = Math.min(
    trimmed.length,
    Math.max(winStart + PREVIEW_MAX_CHARS, Math.min(relEnd, winStart + PREVIEW_MAX_CHARS + 32)),
  );
  if (winStart > 0) {
    const lo = trimmed.charCodeAt(winStart);
    if (lo >= 0xdc00 && lo <= 0xdfff) winStart--;
  }
  if (winEnd < trimmed.length && winEnd > winStart) {
    const hi = trimmed.charCodeAt(winEnd - 1);
    if (hi >= 0xd800 && hi <= 0xdbff) winEnd--;
  }

  const slice = trimmed.slice(winStart, winEnd);
  const prefix = winStart > 0 ? '…' : '';
  const suffix = winEnd < trimmed.length ? '…' : '';
  const adjStart = Math.max(0, relStart - winStart);
  const adjEnd = Math.min(slice.length, relEnd - winStart);
  return {
    preview: `${prefix}${slice}${suffix}`,
    previewMatchStart: prefix.length + adjStart,
    previewMatchLen: Math.max(0, adjEnd - adjStart),
  };
}

export function searchTextLines(
  content: string,
  query: string,
  caseSensitive: boolean,
  wholeWord: boolean,
  maxMatches = MAX_MATCHES_PER_FILE,
): { matches: GlobalSearchLineMatch[]; truncatedInFile: boolean } {
  if (!query) return { matches: [], truncatedInFile: false };
  const lines = content.split(/\r\n|\r|\n/);
  const matches: GlobalSearchLineMatch[] = [];
  let truncatedInFile = false;
  let occurrenceInFile = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const spans = findLiteralSpans(
      line,
      query,
      caseSensitive,
      maxMatches - matches.length + 1,
      wholeWord,
    );
    if (spans.length === 0) continue;
    const lineText = sliceUtf16Safe(line.trim(), LINE_TEXT_MAX_CHARS);
    for (const span of spans) {
      if (matches.length >= maxMatches) {
        truncatedInFile = true;
        return { matches, truncatedInFile };
      }
      const { preview, previewMatchStart, previewMatchLen } = buildLinePreview(
        line,
        span.start,
        span.end,
      );
      matches.push({
        line: i + 1,
        col: span.start,
        matchLen: span.end - span.start,
        preview,
        previewMatchStart,
        previewMatchLen,
        lineText,
        occurrenceInFile,
      });
      occurrenceInFile++;
    }
  }

  return { matches, truncatedInFile };
}

function isRootPosixPath(p: string): boolean {
  return p === '/' || /^[a-zA-Z]:\/$/.test(p);
}

export function getRelativePathUnderDir(targetDir: string, filePath: string): string | null {
  const rawNormDir = normalizeFsPathForMatch(targetDir);
  if (!rawNormDir) return null;
  const normDir = isRootPosixPath(rawNormDir) ? rawNormDir : rawNormDir.replace(/\/+$/, '');
  const normFile = normalizeFsPathForMatch(filePath);
  const prefix = isRootPosixPath(normDir) ? normDir : `${normDir}/`;
  if (!normFile.startsWith(prefix) || normFile.length <= prefix.length) return null;

  const origFile = normalizeFsPath(filePath).replace(/\\/g, '/');
  const rawOrigDir = normalizeFsPath(targetDir).replace(/\\/g, '/');
  const origDir = isRootPosixPath(rawOrigDir) ? rawOrigDir : rawOrigDir.replace(/\/+$/, '');
  const origPrefixLen = isRootPosixPath(origDir) ? origDir.length : origDir.length + 1;
  if (origPrefixLen === prefix.length && origFile.length > origPrefixLen) {
    return origFile.slice(origPrefixLen);
  }
  return normFile.slice(prefix.length);
}

export function isAllowedSearchDocumentPath(filePath: string): boolean {
  return ALLOWED_DOC_EXT_RE.test(filePath);
}

export function mergeDirtyTabsIntoSearchResults(
  targetDir: string,
  diskResponse: GlobalSearchResponse,
  dirtyTabs: OpenDocTab[],
  options: {
    query: string;
    caseSensitive: boolean;
    wholeWord: boolean;
    includeGlob?: string;
    excludeGlob?: string;
  },
): GlobalSearchResponse {
  if (!options.query || dirtyTabs.length === 0) return diskResponse;

  const dirtyGroupsByKey = new Map<string, GlobalSearchFileGroup | null>();
  let scannedDirtyCount = 0;

  for (const tab of dirtyTabs) {
    if (!tab.path || !tab.isDirty) continue;
    if (!isAllowedSearchDocumentPath(tab.path)) continue;
    const rel = getRelativePathUnderDir(targetDir, tab.path);
    if (!rel) continue;
    const key = normalizeFsPathForMatch(tab.path);
    const fileName = rel.split('/').pop() ?? rel;
    if (!matchesGlobFilters(rel, fileName, options.includeGlob, options.excludeGlob)) {
      dirtyGroupsByKey.set(key, null);
      continue;
    }
    scannedDirtyCount++;
    const { matches, truncatedInFile } = searchTextLines(
      tab.currentMarkdown,
      options.query,
      options.caseSensitive,
      options.wholeWord,
    );
    dirtyGroupsByKey.set(
      key,
      matches.length > 0
        ? {
            path: tab.path,
            relativePath: rel,
            fileName,
            matches,
            truncatedInFile,
          }
        : null,
    );
  }

  if (dirtyGroupsByKey.size === 0) return diskResponse;

  const merged: GlobalSearchFileGroup[] = diskResponse.groups.filter(
    (g) => !dirtyGroupsByKey.has(normalizeFsPathForMatch(g.path)),
  );
  for (const group of dirtyGroupsByKey.values()) {
    if (group) merged.push(group);
  }
  merged.sort((a, b) => a.relativePath.toLowerCase().localeCompare(b.relativePath.toLowerCase()));

  let totalMatches = 0;
  let truncated = diskResponse.truncated;
  const bounded: GlobalSearchFileGroup[] = [];
  for (const group of merged) {
    const remaining = MAX_TOTAL_MATCHES - totalMatches;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    if (group.matches.length > remaining) {
      bounded.push({
        ...group,
        matches: group.matches.slice(0, remaining),
        truncatedInFile: true,
      });
      totalMatches += remaining;
      truncated = true;
      break;
    }
    if (group.truncatedInFile) {
      truncated = true;
    }
    bounded.push(group);
    totalMatches += group.matches.length;
  }

  return {
    ...diskResponse,
    groups: bounded,
    totalMatches,
    scannedFiles: diskResponse.scannedFiles + scannedDirtyCount,
    truncated,
  };
}

export function stripMarkdownSyntaxForSearchMatch(rawLine: string): string {
  let out = rawLine;
  let prev = '';
  while (out !== prev) {
    prev = out;
    out = out.replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, '');
  }
  return out
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(^|[^\p{L}\p{N}_])__([^_]+)__(?=[^\p{L}\p{N}_]|$)/gu, '$1$2')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/(^|[^\p{L}\p{N}_])_([^_]+)_(?=[^\p{L}\p{N}_]|$)/gu, '$1$2')
    .replace(/~~([^~]+)~~/g, '$1')
    .trim();
}
