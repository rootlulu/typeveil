import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';

export interface DocumentPayload {
  path: string;
  dirPath: string;
  workspaceRoot: string;
  content: string;
  eol: 'LF' | 'CRLF';
  hasBom: boolean;
  mtimeMs: number;
  docToken: string;
  byteLen: number;
  lineCount: number;
}

export const MAX_SESSION_TABS = 32;
export const MAX_SINGLE_DRAFT_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_DRAFT_BYTES = 32 * 1024 * 1024;

export interface PersistedViewState {
  mode: 'rich' | 'source';
  cursorLine: number;
  cursorCol: number;
  pmPos: number | null;
  scrollTop: number;
  scrollRatio: number;
}

export type DraftSyncAction =
  | { op: 'clean' }
  | { op: 'keep'; expectedDraftId: string; revision: number }
  | { op: 'upsert'; revision: number; content: string }
  | { op: 'dropOverQuotaOrDiscarded' };

export interface PersistSessionTabInput {
  entryId: string;
  docToken: string | null;
  untitledIndex: number;
  orphanFileName: string | null;
  isDirty: boolean;
  baseMtimeMs: number | null;
  eol: 'LF' | 'CRLF';
  hasBom: boolean;
  view: PersistedViewState;
  draftAction: DraftSyncAction;
}

export interface PersistedDraftAck {
  entryId: string;
  draftId: string;
  revision: number;
}

export interface PersistSessionResult {
  sessionOwned: boolean;
  allDirtyPersisted: boolean;
  persistedDrafts: PersistedDraftAck[];
  missingEntryIds: string[];
  overQuotaEntryIds: string[];
}

export interface RestoredTabPayload {
  entryId: string;
  path: string | null;
  dirPath: string | null;
  workspaceRoot: string | null;
  docToken: string | null;
  untitledIndex: number;
  orphanFileName: string | null;
  draftId: string | null;
  draftRevision: number;
  rawBaseline: string;
  currentMarkdown: string;
  eol: 'LF' | 'CRLF';
  hasBom: boolean;
  mtimeMs: number | null;
  diskMtimeMs: number | null;
  isDirty: boolean;
  byteLen: number;
  lineCount: number;
  view: PersistedViewState;
}

export interface RestoreSessionPayload {
  sessionOwned: boolean;
  forcedSafeSourceMode: boolean;
  tabs: RestoredTabPayload[];
  activeEntryId: string | null;
  downgradedMissingFiles: string[];
}

export interface SaveResultPayload {
  saved: boolean;
  path: string | null;
  dirPath: string | null;
  workspaceRoot: string | null;
  mtimeMs: number | null;
  docToken: string | null;
  savedRevision: number | null;
}

export interface ExternalCheckResult {
  exists: boolean;
  changed: boolean;
  currentMtimeMs: number | null;
}

export interface DirEntryItem {
  name: string;
  path: string;
  isDir: boolean;
}

export interface SaveDocumentArgs {
  sessionId: number;
  expectedDocToken: string | null;
  saveAs: boolean;
  fallbackPath: string | null;
  suggestedName: string;
  content: string;
  eol: 'LF' | 'CRLF';
  hasBom: boolean;
  revision: number;
}

export interface UserPreferences {
  recentFiles: string[];
  lastWorkspaceDir?: string | null;
  theme: string;
  sidebarOpen?: boolean;
  sidebarWidth?: number;
  folderPanelOpen?: boolean;
  folderPanelWidth?: number;
  autoSave?: boolean;
  zoomPercent?: number;
}

export interface RenamedTabPayload {
  oldDocToken: string;
  newPath: string;
  newDirPath: string;
  newDocToken: string;
}

export interface RenameEntryResult {
  newPath: string;
  renamedTabs: RenamedTabPayload[];
  recentFiles: string[] | null;
  warning: string | null;
}

export interface DeleteEntryResult {
  deletedActive: boolean;
  deletedDocTokens: string[];
  recentFiles: string[] | null;
  error: string | null;
}

export interface CustomThemeItem {
  id: string;
  label: string;
  fileName: string;
}

export interface NativeFileDropPayload {
  batchId: number;
  folders: string[];
  documents: string[];
  images: string[];
}

export interface PendingOpenedDocStep {
  status: 'empty' | 'deferred' | 'opened' | 'failed';
  document: DocumentPayload | null;
  error: string | null;
  hasMore: boolean;
}

export interface LicenseStatusPayload {
  status: 'activated' | 'trial' | 'expired';
  allowed: boolean;
  machineCode: string;
  trialDaysLeft: number;
  licenseId: string | null;
  expireDate: string | null;
  reason: string | null;
}

export interface UpdateCheckResult {
  available: boolean;
  currentVersion: string;
  version: string | null;
  pubDate: string | null;
  notes: string | null;
  releaseUrl: string;
  canInPlaceUpdate: boolean;
  unsupportedReason: string | null;
}

export interface UpdateProgressPayload {
  phase: 'downloading' | 'verifying' | 'installing';
  downloadedBytes: number;
  totalBytes: number | null;
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

export function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPod|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
}

export function isWindowsPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Win/i.test(navigator.platform || navigator.userAgent);
}

function stripCssComments(input: string): string {
  let out = '';
  let i = 0;
  let quote = '';
  while (i < input.length) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && i + 1 < input.length) {
        if (input[i + 1] === '\r' && input[i + 2] === '\n') {
          out += '\\\r\n';
          i += 3;
        } else {
          out += ch + input[i + 1];
          i += 2;
        }
        continue;
      }
      if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = '';
      out += ch;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      i += 2;
      while (i + 1 < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        i++;
      }
      i = Math.min(input.length, i + 2);
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function hasUnquotedBackslash(input: string): boolean {
  let quote = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') {
        if (input[i + 1] === '\r' && input[i + 2] === '\n') {
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\') return true;
  }
  return false;
}

function isSafeInlineCssUrl(rawInner: string): boolean {
  const trimmed = rawInner.trim();
  const unquoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  if (
    !unquoted ||
    unquoted.includes('\\') ||
    unquoted.includes('"') ||
    unquoted.includes("'") ||
    /[\u0000-\u001f\u007f]/.test(unquoted)
  ) {
    return false;
  }
  if (unquoted.startsWith('#')) return true;
  const lower = unquoted.toLowerCase();
  if (
    lower.startsWith('data:font/') ||
    lower.startsWith('data:application/font') ||
    lower.startsWith('data:application/x-font')
  ) {
    return true;
  }
  return /^data:image\/(?:png|jpe?g|gif|webp|avif)[;,]/.test(lower);
}

function filterCssImportsAndUrls(input: string): string {
  let cur = filterCssImportsAndUrlsOnce(input);
  for (let pass = 0; pass < 3; pass++) {
    const next = filterCssImportsAndUrlsOnce(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function filterCssImportsAndUrlsOnce(input: string): string {
  let out = '';
  let i = 0;
  let quote = '';
  const isIdentChar = (c: string | undefined) => Boolean(c && /[A-Za-z0-9_-]/.test(c));

  while (i < input.length) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && i + 1 < input.length) {
        if (input[i + 1] === '\r' && input[i + 2] === '\n') {
          out += '\\\r\n';
          i += 3;
        } else {
          out += ch + input[i + 1];
          i += 2;
        }
        continue;
      }
      if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = '';
      out += ch;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }

    if (
      ch === '@' &&
      input.slice(i, i + 7).toLowerCase() === '@import' &&
      !isIdentChar(input[i + 7])
    ) {
      i += 7;
      let innerQ = '';
      let braceDepth = 0;
      while (i < input.length) {
        const c = input[i];
        if (innerQ) {
          if (c === '\\') {
            i += input[i + 1] === '\r' && input[i + 2] === '\n' ? 3 : 2;
            continue;
          }
          if (c === innerQ || c === '\n' || c === '\r' || c === '\f') innerQ = '';
          i++;
          continue;
        }
        if (c === "'" || c === '"') {
          innerQ = c;
          i++;
          continue;
        }
        if (c === '{') {
          braceDepth++;
        } else if (c === '}') {
          if (braceDepth <= 1) {
            i++;
            break;
          }
          braceDepth--;
        } else if (c === ';' && braceDepth === 0) {
          i++;
          break;
        }
        i++;
      }
      out += ' ';
      continue;
    }

    const lowerRest = input.slice(i, i + 18).toLowerCase();
    const imgSetLen =
      !isIdentChar(input[i - 1]) && lowerRest.startsWith('image-set') && !isIdentChar(input[i + 9])
        ? 9
        : !isIdentChar(input[i - 1]) &&
            lowerRest.startsWith('-webkit-image-set') &&
            !isIdentChar(input[i + 17])
          ? 17
          : 0;
    if (imgSetLen > 0) {
      let j = i + imgSetLen;
      while (j < input.length && /\s/.test(input[j])) j++;
      if (input[j] === '(') {
        let k = j + 1;
        let depth = 1;
        let uq = '';
        while (k < input.length && depth > 0) {
          const c = input[k];
          if (uq) {
            if (c === '\\') {
              k += input[k + 1] === '\r' && input[k + 2] === '\n' ? 3 : 2;
              continue;
            }
            if (c === uq || c === '\n' || c === '\r' || c === '\f') uq = '';
            k++;
            continue;
          }
          if (c === "'" || c === '"') uq = c;
          else if (c === '(') depth++;
          else if (c === ')') depth--;
          k++;
        }
        out += 'none';
        i = Math.min(input.length, k);
        continue;
      }
    }

    if (
      (ch === 'u' || ch === 'U') &&
      !isIdentChar(input[i - 1]) &&
      input.slice(i, i + 3).toLowerCase() === 'url'
    ) {
      let j = i + 3;
      while (j < input.length && /\s/.test(input[j])) j++;
      if (input[j] === '(') {
        const argStart = j + 1;
        let k = argStart;
        let uq = '';
        while (k < input.length) {
          const c = input[k];
          if (uq) {
            if (c === '\\') {
              k += input[k + 1] === '\r' && input[k + 2] === '\n' ? 3 : 2;
              continue;
            }
            if (c === uq || c === '\n' || c === '\r' || c === '\f') uq = '';
            k++;
            continue;
          }
          if (c === "'" || c === '"') {
            uq = c;
            k++;
            continue;
          }
          if (c === ')') break;
          k++;
        }
        const rawInner = input.slice(argStart, k);
        if (k < input.length && isSafeInlineCssUrl(rawInner)) {
          out += input.slice(i, k + 1);
        } else {
          out += 'url("about:blank")';
        }
        i = Math.min(input.length, k + 1);
        continue;
      }
    }

    out += ch;
    i++;
  }
  return out;
}

/**
 * Token-aware CSS validator & sanitizer enforced identically on custom themes and exports.
 * Throws if unquoted CSS backslash escapes attempt to obfuscate `@import` / `url()`.
 */
export function sanitizeCustomCssStrict(raw: string): string {
  const withoutComments = stripCssComments(raw);
  if (hasUnquotedBackslash(withoutComments)) {
    throw new Error('拒绝包含非引号转义序列的自定义 CSS 主题');
  }
  const filtered = filterCssImportsAndUrls(withoutComments);
  return filtered.replace(/<\/style/gi, '/* style-close-blocked */');
}

export function sanitizeExportStylesheetText(raw: string): string {
  const withoutComments = stripCssComments(raw);
  if (hasUnquotedBackslash(withoutComments)) {
    return '/* css-escape-blocked */';
  }
  const filtered = filterCssImportsAndUrls(withoutComments);
  return filtered.replace(/<\/style/gi, '/* style-close-blocked */');
}

export function normalizeSafeRelativeAssetSegments(rawSrc: string): string[] | null {
  if (!rawSrc) return null;
  const noQuery = rawSrc.split(/[?#]/, 1)[0];
  const cleaned = noQuery.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cleaned)) {
    return null;
  }
  const encodedSegments: string[] = [];
  for (const seg of cleaned.split('/')) {
    if (!seg || seg === '.') continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      decoded.includes('\0')
    ) {
      return null;
    }
    encodedSegments.push(encodeURIComponent(decoded));
  }
  return encodedSegments.length > 0 ? encodedSegments : null;
}

export function resolveMdAssetUrl(rawSrc: string, docToken: string | null): string {
  if (!rawSrc) return '';
  if (/^(?:https?:|data:|blob:)/i.test(rawSrc)) {
    return rawSrc;
  }
  if (!isTauriRuntime()) {
    return mockAssetMap.get(rawSrc) ?? rawSrc;
  }
  if (!docToken) return '';
  const encodedSegments = normalizeSafeRelativeAssetSegments(rawSrc);
  if (!encodedSegments) return '';
  const encodedPath = encodedSegments.join('/');
  if (isWindowsPlatform()) {
    return `http://mdasset.localhost/${docToken}/${encodedPath}`;
  }
  return `mdasset://localhost/${docToken}/${encodedPath}`;
}

const mockFiles = new Map<
  string,
  { content: string; eol: 'LF' | 'CRLF'; hasBom: boolean; mtimeMs: number }
>([
  [
    '/workspace/Welcome.md',
    {
      content: `# Typeveil\n\n安静、纯粹、低内存的跨平台 Markdown 写作空间。\n`,
      eol: 'LF',
      hasBom: false,
      mtimeMs: 1700000000000,
    },
  ],
  [
    '/workspace/Notes.md',
    {
      content: `# 读书笔记\n\n> 少即是多，克制方能长久。\n\n- [x] 完成三方会审收敛\n- [ ] 开始沉浸式写作\n`,
      eol: 'LF',
      hasBom: false,
      mtimeMs: 1700000005000,
    },
  ],
]);
const mockCustomThemes = new Map<string, string>();
const mockAssetMap = new Map<string, string>();
const mockExtraDirs = new Set<string>();
export interface CloseCheckEventPayload {
  handshakeId: number;
  quitWholeApp: boolean;
}

let mockRecentFiles: string[] = ['/workspace/Notes.md'];
let mockPersistedTheme = 'github';
let mockLastWorkspaceDir: string | null = null;
let mockUiPrefs = {
  sidebarOpen: true,
  sidebarWidth: 256,
  folderPanelOpen: false,
  folderPanelWidth: 248,
  autoSave: false,
  zoomPercent: 100,
};
let mockBackendSessionId = 1;
let mockActiveDocToken: string | null = null;
const mockOpenDocs = new Map<string, string>();
let mockAssetCounter = 1;
let mockHandshakeCounter = 1;
let lastMockClosePrecheck: {
  handshakeId: number;
  sessionId: number;
  revision: number;
  savedRevision: number;
  isDirty: boolean;
  quitWholeApp: boolean;
} | null = null;

function recordMockRecent(path: string): void {
  mockRecentFiles = [path, ...mockRecentFiles.filter((p) => p !== path)].slice(0, 10);
}

declare global {
  interface Window {
    __TYPEVEIL_TEST_HOOKS__?: {
      putMockFile: (path: string, content: string, eol?: 'LF' | 'CRLF', hasBom?: boolean) => void;
      deleteMockFile: (path: string) => void;
      getMockFile: (
        path: string,
      ) => { content: string; eol: 'LF' | 'CRLF'; hasBom: boolean; mtimeMs: number } | undefined;
      putMockCustomTheme: (fileName: string, cssContent: string) => void;
      emitMenuAction: (actionId: string) => void;
      simulateNativeCloseRequest: (
        quitWholeApp?: boolean,
      ) => Promise<{ isDirty: boolean; revision: number } | null>;
      simulateNativeFileDrop: (payload: Omit<NativeFileDropPayload, 'batchId'>) => void;
      setMockUpdateState: (
        next: Partial<UpdateCheckResult> & {
          checkError?: string | null;
          installError?: string | null;
        },
      ) => void;
      getMockUpdateInstallCount: () => number;
    };
  }
}

const mockMenuListeners = new Set<(actionId: string) => void>();
const mockCloseCheckListeners = new Set<(payload: CloseCheckEventPayload) => void>();
const mockShowCloseConfirmListeners = new Set<(quitWholeApp: boolean) => void>();
const mockNativeDropListeners = new Set<(payload: NativeFileDropPayload) => void>();
const mockUpdateProgressListeners = new Set<(payload: UpdateProgressPayload) => void>();
let mockUpdateState: UpdateCheckResult = {
  available: false,
  currentVersion: '0.3.3',
  version: null,
  pubDate: null,
  notes: null,
  releaseUrl: 'https://github.com/rootlulu/typeveil/releases/latest',
  canInPlaceUpdate: true,
  unsupportedReason: null,
};
let mockUpdateCheckError: string | null = null;
let mockUpdateInstallError: string | null = null;
let mockUpdateInstallCount = 0;
let mockWindowClosePending = false;
let mockForceClosedCount = 0;
const mockDroppedBatches = new Map<
  number,
  { folders: Set<string>; documents: Set<string>; images: Set<string> }
>();
let mockDropBatchSeq = 1;

if (typeof window !== 'undefined' && !isTauriRuntime()) {
  window.__TYPEVEIL_TEST_HOOKS__ = {
    putMockFile(path, content, eol = 'LF', hasBom = false) {
      mockFiles.set(path, { content, eol, hasBom, mtimeMs: Date.now() });
    },
    deleteMockFile(path) {
      mockFiles.delete(path);
    },
    getMockFile(path) {
      return mockFiles.get(path);
    },
    putMockCustomTheme(fileName, cssContent) {
      mockCustomThemes.set(fileName, cssContent);
    },
    emitMenuAction(actionId) {
      for (const fn of mockMenuListeners) fn(actionId);
    },
    async simulateNativeCloseRequest(quitWholeApp = false) {
      lastMockClosePrecheck = null;
      const handshakeId = mockHandshakeCounter++;
      for (const fn of mockCloseCheckListeners) fn({ handshakeId, quitWholeApp });
      for (let i = 0; i < 25 && !lastMockClosePrecheck; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const captured = lastMockClosePrecheck as {
        handshakeId: number;
        isDirty: boolean;
        needsConfirm?: boolean;
        revision: number;
      } | null;
      return captured && captured.handshakeId === handshakeId
        ? {
            isDirty: captured.isDirty,
            needsConfirm: Boolean(captured.needsConfirm),
            revision: captured.revision,
          }
        : null;
    },
    simulateNativeFileDrop(payload) {
      const batchId = mockDropBatchSeq++;
      mockDroppedBatches.set(batchId, {
        folders: new Set(payload.folders),
        documents: new Set(payload.documents),
        images: new Set(payload.images),
      });
      const fullPayload: NativeFileDropPayload = { batchId, ...payload };
      for (const fn of mockNativeDropListeners) fn(fullPayload);
    },
    setMockUpdateState(next) {
      const { checkError, installError, ...rest } = next;
      mockUpdateState = { ...mockUpdateState, ...rest };
      if (checkError !== undefined) mockUpdateCheckError = checkError;
      if (installError !== undefined) mockUpdateInstallError = installError;
    },
    getMockUpdateInstallCount() {
      return mockUpdateInstallCount;
    },
  };
}

export const desktopApi = {
  async resetDocumentScope(nextSessionId: number): Promise<void> {
    if (isTauriRuntime()) {
      await invoke('reset_document_scope', { nextSessionId });
      return;
    }
    mockBackendSessionId = nextSessionId;
    mockActiveDocToken = null;
  },

  async activateOpenTab(nextSessionId: number, docToken: string | null): Promise<void> {
    if (isTauriRuntime()) {
      await invoke('activate_open_tab', { nextSessionId, docToken });
      return;
    }
    if (nextSessionId <= mockBackendSessionId) {
      throw new Error('过期的标签页切换请求已忽略');
    }
    if (docToken !== null && !mockOpenDocs.has(docToken)) {
      throw new Error('目标标签页文档授权不存在或已失效');
    }
    mockActiveDocToken = docToken;
    mockBackendSessionId = nextSessionId;
  },

  async releaseClosedTab(docToken: string): Promise<void> {
    if (isTauriRuntime()) {
      await invoke('release_closed_tab', { docToken });
      return;
    }
    mockOpenDocs.delete(docToken);
    if (mockActiveDocToken === docToken) {
      mockActiveDocToken = null;
    }
  },

  async takePendingOpenedDocument(nextSessionId: number): Promise<PendingOpenedDocStep> {
    if (isTauriRuntime()) {
      return invoke<PendingOpenedDocStep>('take_pending_opened_document', { nextSessionId });
    }
    return { status: 'empty', document: null, error: null, hasMore: false };
  },

  async createDocumentInWorkspace(
    parentDir: string,
    fileName: string,
    nextSessionId: number,
  ): Promise<DocumentPayload> {
    if (isTauriRuntime()) {
      return invoke<DocumentPayload>('create_document_in_workspace', {
        parentDir,
        fileName,
        nextSessionId,
      });
    }
    const clean = fileName.trim();
    const finalName = clean.toLowerCase().endsWith('.md') ? clean : `${clean}.md`;
    const fullPath = `${parentDir.replace(/\/+$/, '')}/${finalName}`;
    if (mockFiles.has(fullPath)) throw new Error('同名文件已存在');
    const stem = finalName.replace(/\.md$/i, '');
    const content = `# ${stem}\n\n`;
    const mtimeMs = Date.now();
    const docToken = `mock-token-${mockAssetCounter++}-${encodeURIComponent(fullPath)}`;
    mockFiles.set(fullPath, { content, eol: 'LF', hasBom: false, mtimeMs });
    mockBackendSessionId = nextSessionId;
    mockOpenDocs.set(docToken, fullPath);
    mockActiveDocToken = docToken;
    recordMockRecent(fullPath);
    return {
      path: fullPath,
      dirPath: parentDir,
      workspaceRoot: '/workspace',
      content,
      eol: 'LF',
      hasBom: false,
      mtimeMs,
      docToken,
      byteLen: new TextEncoder().encode(content).length,
      lineCount: 3,
    };
  },

  async createFolderInWorkspace(parentDir: string, folderName: string): Promise<string> {
    if (isTauriRuntime()) {
      return invoke<string>('create_folder_in_workspace', { parentDir, folderName });
    }
    const target = `${parentDir.replace(/\/+$/, '')}/${folderName.trim()}`;
    mockExtraDirs.add(target);
    return target;
  },

  async renameWorkspaceEntry(
    targetPath: string,
    newName: string,
    expectedSessionId: number,
  ): Promise<RenameEntryResult> {
    if (isTauriRuntime()) {
      return invoke<RenameEntryResult>('rename_workspace_entry', {
        targetPath,
        newName,
        expectedSessionId,
      });
    }
    if (expectedSessionId !== mockBackendSessionId) {
      throw new Error('当前文档会话已变更，请重试重命名');
    }
    const clean = newName.trim();
    const lastSlash = targetPath.lastIndexOf('/');
    const parent = lastSlash > 0 ? targetPath.slice(0, lastSlash) : '/workspace';
    const isFile = mockFiles.has(targetPath);
    const finalName = !clean.includes('.') && isFile && targetPath.endsWith('.md') ? `${clean}.md` : clean;
    const dest = `${parent}/${finalName}`;
    if (dest !== targetPath && (mockFiles.has(dest) || mockExtraDirs.has(dest))) {
      throw new Error('目标名称已存在');
    }
    if (isFile) {
      const existing = mockFiles.get(targetPath)!;
      mockFiles.delete(targetPath);
      mockFiles.set(dest, { ...existing, mtimeMs: Date.now() });
    } else {
      for (const [k, v] of Array.from(mockFiles.entries())) {
        if (k.startsWith(`${targetPath}/`)) {
          mockFiles.delete(k);
          mockFiles.set(`${dest}${k.slice(targetPath.length)}`, v);
        }
      }
      for (const d of Array.from(mockExtraDirs)) {
        if (d === targetPath || d.startsWith(`${targetPath}/`)) {
          mockExtraDirs.delete(d);
          mockExtraDirs.add(`${dest}${d.slice(targetPath.length)}`);
        }
      }
    }
    mockRecentFiles = mockRecentFiles.map((p) => {
      if (p === targetPath) return dest;
      if (p.startsWith(`${targetPath}/`)) return `${dest}${p.slice(targetPath.length)}`;
      return p;
    });
    const renamedTabs: RenamedTabPayload[] = [];
    for (const [oldTok, openPath] of Array.from(mockOpenDocs.entries())) {
      let nextPath: string | null = null;
      if (openPath === targetPath) {
        nextPath = dest;
      } else if (openPath.startsWith(`${targetPath}/`)) {
        nextPath = `${dest}${openPath.slice(targetPath.length)}`;
      }
      if (nextPath) {
        const nextSlash = nextPath.lastIndexOf('/');
        const nextDir = nextSlash > 0 ? nextPath.slice(0, nextSlash) : '/workspace';
        const newTok = `mock-token-${mockAssetCounter++}-${encodeURIComponent(nextPath)}`;
        mockOpenDocs.delete(oldTok);
        mockOpenDocs.set(newTok, nextPath);
        if (mockActiveDocToken === oldTok) {
          mockActiveDocToken = newTok;
          recordMockRecent(nextPath);
        }
        renamedTabs.push({
          oldDocToken: oldTok,
          newPath: nextPath,
          newDirPath: nextDir,
          newDocToken: newTok,
        });
      }
    }
    return {
      newPath: dest,
      renamedTabs,
      recentFiles: [...mockRecentFiles],
      warning: null,
    };
  },

  async deleteWorkspaceEntry(
    targetPath: string,
    expectedSessionId: number,
    nextSessionIdIfActive: number,
  ): Promise<DeleteEntryResult> {
    if (isTauriRuntime()) {
      return invoke<DeleteEntryResult>('delete_workspace_entry', {
        targetPath,
        expectedSessionId,
        nextSessionIdIfActive,
      });
    }
    if (expectedSessionId !== mockBackendSessionId || nextSessionIdIfActive <= mockBackendSessionId) {
      throw new Error('当前文档会话已变更，请重试删除');
    }
    const deletedDocTokens: string[] = [];
    let deletedActive = false;
    for (const [tok, openPath] of Array.from(mockOpenDocs.entries())) {
      if (openPath === targetPath || openPath.startsWith(`${targetPath}/`)) {
        deletedDocTokens.push(tok);
        mockOpenDocs.delete(tok);
        if (mockActiveDocToken === tok) {
          mockActiveDocToken = null;
          deletedActive = true;
        }
      }
    }
    for (const k of Array.from(mockFiles.keys())) {
      if (k === targetPath || k.startsWith(`${targetPath}/`)) {
        mockFiles.delete(k);
        mockRecentFiles = mockRecentFiles.filter((p) => p !== k);
      }
    }
    for (const d of Array.from(mockExtraDirs)) {
      if (d === targetPath || d.startsWith(`${targetPath}/`)) {
        mockExtraDirs.delete(d);
      }
    }
    if (deletedActive) {
      mockBackendSessionId = nextSessionIdIfActive;
    }
    return {
      deletedActive,
      deletedDocTokens,
      recentFiles: [...mockRecentFiles],
      error: null,
    };
  },

  async pickAndCopyLocalImage(expectedDocToken: string): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>('pick_and_copy_local_image', { expectedDocToken });
    }
    if (!expectedDocToken) return null;
    const relPath = `./assets/img-mock-${mockAssetCounter++}.png`;
    mockAssetMap.set(
      relPath,
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    );
    return relPath;
  },

  async pickAndOpenFolder(expectedSessionId: number): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>('pick_and_open_folder', { expectedSessionId });
    }
    if (expectedSessionId !== mockBackendSessionId) return null;
    mockLastWorkspaceDir = '/workspace';
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem('typeveil:lastWorkspaceDir', '/workspace');
      } catch {
        // Ignore storage errors in restricted browser contexts.
      }
    }
    return '/workspace';
  },

  async restoreLastWorkspaceFolder(): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>('restore_last_workspace_folder');
    }
    const stored =
      mockLastWorkspaceDir ??
      (typeof localStorage !== 'undefined'
        ? localStorage.getItem('typeveil:lastWorkspaceDir')
        : null);
    return stored || null;
  },

  async persistSession(
    entries: PersistSessionTabInput[],
    activeEntryId: string | null,
  ): Promise<PersistSessionResult> {
    if (isTauriRuntime()) {
      return invoke<PersistSessionResult>('persist_session', { entries, activeEntryId });
    }
    if (typeof localStorage === 'undefined') {
      return {
        sessionOwned: true,
        allDirtyPersisted: !entries.some((e) => e.isDirty),
        persistedDrafts: [],
        missingEntryIds: [],
        overQuotaEntryIds: [],
      };
    }
    const encoder = new TextEncoder();
    let existingDrafts: Record<string, string> = {};
    try {
      const rawDrafts = localStorage.getItem('typeveil:sessionDraftsV1');
      if (rawDrafts) existingDrafts = JSON.parse(rawDrafts) as Record<string, string>;
    } catch {
      existingDrafts = {};
    }

    let allDirtyPersisted = true;
    const persistedDrafts: PersistedDraftAck[] = [];
    const missingEntryIds: string[] = [];
    const overQuotaEntryIds: string[] = [];
    const seenIds = new Set<string>();
    const seenCleanPaths = new Set<string>();

    const candidates: Array<{
      item: PersistSessionTabInput;
      resolvedPath: string | null;
      orphanName: string | null;
    }> = [];

    for (const item of entries) {
      if (!item.entryId || seenIds.has(item.entryId)) continue;
      seenIds.add(item.entryId);
      let resolvedPath: string | null = null;
      if (item.docToken) {
        const mapped = mockOpenDocs.get(item.docToken) ?? null;
        if (!mapped && !item.isDirty) continue;
        resolvedPath = mapped;
      }
      if (!resolvedPath && !item.isDirty) continue;
      if (resolvedPath && !item.isDirty) {
        if (seenCleanPaths.has(resolvedPath)) continue;
        seenCleanPaths.add(resolvedPath);
      }
      candidates.push({
        item,
        resolvedPath,
        orphanName: resolvedPath ? null : item.orphanFileName,
      });
    }

    const validActive =
      activeEntryId && candidates.some((c) => c.item.entryId === activeEntryId)
        ? activeEntryId
        : null;

    let selected = candidates;
    if (candidates.length > MAX_SESSION_TABS) {
      const chosen = new Set<number>();
      if (validActive) {
        const idx = candidates.findIndex((c) => c.item.entryId === validActive);
        if (idx >= 0) chosen.add(idx);
      }
      candidates.forEach((c, idx) => {
        if (c.item.isDirty) {
          if (chosen.size < MAX_SESSION_TABS) chosen.add(idx);
          else {
            allDirtyPersisted = false;
            overQuotaEntryIds.push(c.item.entryId);
          }
        }
      });
      for (let idx = candidates.length - 1; idx >= 0 && chosen.size < MAX_SESSION_TABS; idx--) {
        if (!candidates[idx].item.isDirty) chosen.add(idx);
      }
      selected = candidates.filter((_, idx) => chosen.has(idx));
    }

    const quotaOrder = selected
      .map((_, i) => i)
      .sort((a, b) => {
        const aAct = selected[a].item.entryId === validActive ? 0 : 1;
        const bAct = selected[b].item.entryId === validActive ? 0 : 1;
        return aAct - bAct || a - b;
      });

    let totalBytes = 0;
    const nextDrafts: Record<string, string> = {};
    const assigned = new Map<number, { draftId: string; revision: number } | null>();

    for (const idx of quotaOrder) {
      const { item } = selected[idx];
      if (!item.isDirty || item.draftAction.op === 'clean') {
        assigned.set(idx, null);
        continue;
      }
      if (item.draftAction.op === 'dropOverQuotaOrDiscarded') {
        allDirtyPersisted = false;
        if (!overQuotaEntryIds.includes(item.entryId)) overQuotaEntryIds.push(item.entryId);
        assigned.set(idx, null);
        continue;
      }
      if (item.draftAction.op === 'keep') {
        const { expectedDraftId, revision } = item.draftAction;
        if (
          !expectedDraftId.startsWith(`${item.entryId}-r`) ||
          !(expectedDraftId in existingDrafts)
        ) {
          allDirtyPersisted = false;
          missingEntryIds.push(item.entryId);
          assigned.set(idx, null);
          continue;
        }
        const body = existingDrafts[expectedDraftId];
        const len = encoder.encode(body).length;
        if (len > MAX_SINGLE_DRAFT_BYTES || totalBytes + len > MAX_TOTAL_DRAFT_BYTES) {
          allDirtyPersisted = false;
          if (!overQuotaEntryIds.includes(item.entryId)) overQuotaEntryIds.push(item.entryId);
          assigned.set(idx, null);
          continue;
        }
        totalBytes += len;
        nextDrafts[expectedDraftId] = body;
        persistedDrafts.push({ entryId: item.entryId, draftId: expectedDraftId, revision });
        assigned.set(idx, { draftId: expectedDraftId, revision });
        continue;
      }
      const { revision, content } = item.draftAction;
      const len = content.length > MAX_SINGLE_DRAFT_BYTES ? content.length : encoder.encode(content).length;
      if (len > MAX_SINGLE_DRAFT_BYTES || totalBytes + len > MAX_TOTAL_DRAFT_BYTES) {
        allDirtyPersisted = false;
        if (!overQuotaEntryIds.includes(item.entryId)) overQuotaEntryIds.push(item.entryId);
        assigned.set(idx, null);
        continue;
      }
      const nextDraftId = `${item.entryId}-r${revision}`;
      totalBytes += len;
      nextDrafts[nextDraftId] = content;
      persistedDrafts.push({ entryId: item.entryId, draftId: nextDraftId, revision });
      assigned.set(idx, { draftId: nextDraftId, revision });
    }

    const storedEntries = selected
      .map((cand, idx) => {
        const draftInfo = assigned.get(idx) ?? null;
        if (!cand.resolvedPath && !draftInfo) return null;
        return {
          entryId: cand.item.entryId,
          path: cand.resolvedPath,
          untitledIndex: cand.item.untitledIndex,
          orphanFileName: cand.orphanName,
          draftId: draftInfo?.draftId ?? null,
          draftRevision: draftInfo?.revision ?? null,
          baseMtimeMs: draftInfo ? cand.item.baseMtimeMs : null,
          eol: cand.item.eol,
          hasBom: cand.item.hasBom,
          view: cand.item.view,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    const finalActive =
      (validActive && storedEntries.some((e) => e.entryId === validActive) ? validActive : null) ??
      (storedEntries.length > 0 ? storedEntries[storedEntries.length - 1].entryId : null);

    try {
      localStorage.setItem('typeveil:sessionDraftsV1', JSON.stringify(nextDrafts));
      localStorage.setItem(
        'typeveil:sessionV1',
        JSON.stringify({ version: 1, uncleanRun: false, activeEntryId: finalActive, entries: storedEntries }),
      );
    } catch {
      return {
        sessionOwned: true,
        allDirtyPersisted: !entries.some((e) => e.isDirty),
        persistedDrafts: [],
        missingEntryIds: [],
        overQuotaEntryIds,
      };
    }

    return {
      sessionOwned: true,
      allDirtyPersisted,
      persistedDrafts,
      missingEntryIds,
      overQuotaEntryIds,
    };
  },

  async restoreSession(nextSessionId: number): Promise<RestoreSessionPayload> {
    if (isTauriRuntime()) {
      return invoke<RestoreSessionPayload>('restore_session', { nextSessionId });
    }
    const empty: RestoreSessionPayload = {
      sessionOwned: true,
      forcedSafeSourceMode: false,
      tabs: [],
      activeEntryId: null,
      downgradedMissingFiles: [],
    };
    if (
      typeof localStorage === 'undefined' ||
      mockOpenDocs.size > 0 ||
      nextSessionId <= mockBackendSessionId
    ) {
      return empty;
    }
    try {
      const raw = localStorage.getItem('typeveil:sessionV1');
      if (!raw) return empty;
      const manifest = JSON.parse(raw) as {
        version?: number;
        uncleanRun?: boolean;
        activeEntryId?: string | null;
        entries?: Array<{
          entryId: string;
          path: string | null;
          untitledIndex: number;
          orphanFileName: string | null;
          draftId: string | null;
          draftRevision: number | null;
          baseMtimeMs: number | null;
          eol: 'LF' | 'CRLF';
          hasBom: boolean;
          view: PersistedViewState;
        }>;
      };
      if (manifest.version !== 1 || !Array.isArray(manifest.entries) || manifest.entries.length === 0) {
        return empty;
      }
      let drafts: Record<string, string> = {};
      try {
        const rawDrafts = localStorage.getItem('typeveil:sessionDraftsV1');
        if (rawDrafts) drafts = JSON.parse(rawDrafts) as Record<string, string>;
      } catch {
        drafts = {};
      }
      const forcedSafeSourceMode = Boolean(manifest.uncleanRun);
      const encoder = new TextEncoder();
      const tabs: RestoredTabPayload[] = [];
      const downgradedMissingFiles: string[] = [];

      for (const entry of manifest.entries.slice(0, MAX_SESSION_TABS)) {
        const hasDraft = Boolean(entry.draftId && entry.draftId in drafts);
        const draftContent = hasDraft && entry.draftId ? drafts[entry.draftId] : null;
        const view: PersistedViewState = {
          ...entry.view,
          mode: forcedSafeSourceMode || entry.view?.mode === 'source' ? 'source' : 'rich',
        };

        if (draftContent !== null) {
          if (entry.path) {
            const rec = mockFiles.get(entry.path);
            if (rec) {
              const docToken = `mock-token-${mockAssetCounter++}-${encodeURIComponent(entry.path)}`;
              mockOpenDocs.set(docToken, entry.path);
              const lastSlash = entry.path.lastIndexOf('/');
              const dir = lastSlash > 0 ? entry.path.slice(0, lastSlash) : '/';
              const isSame = draftContent === rec.content;
              const body = isSame ? rec.content : draftContent;
              tabs.push({
                entryId: entry.entryId,
                path: entry.path,
                dirPath: dir,
                workspaceRoot: mockLastWorkspaceDir || '/workspace',
                docToken,
                untitledIndex: entry.untitledIndex || 1,
                orphanFileName: null,
                draftId: isSame ? null : entry.draftId,
                draftRevision: isSame ? 0 : Math.max(1, entry.draftRevision || 1),
                rawBaseline: rec.content,
                currentMarkdown: body,
                eol: isSame ? rec.eol : entry.eol,
                hasBom: isSame ? rec.hasBom : entry.hasBom,
                mtimeMs: isSame ? rec.mtimeMs : (entry.baseMtimeMs ?? rec.mtimeMs),
                diskMtimeMs: rec.mtimeMs,
                isDirty: !isSame,
                byteLen: encoder.encode(body).length,
                lineCount: body.split('\n').length,
                view,
              });
            } else {
              const baseName =
                entry.orphanFileName || entry.path.split('/').pop() || 'Untitled.md';
              downgradedMissingFiles.push(baseName);
              tabs.push({
                entryId: entry.entryId,
                path: null,
                dirPath: null,
                workspaceRoot: null,
                docToken: null,
                untitledIndex: entry.untitledIndex || 1,
                orphanFileName: baseName,
                draftId: entry.draftId,
                draftRevision: Math.max(1, entry.draftRevision || 1),
                rawBaseline: '',
                currentMarkdown: draftContent,
                eol: entry.eol,
                hasBom: entry.hasBom,
                mtimeMs: null,
                diskMtimeMs: null,
                isDirty: true,
                byteLen: encoder.encode(draftContent).length,
                lineCount: draftContent.split('\n').length,
                view,
              });
            }
          } else {
            tabs.push({
              entryId: entry.entryId,
              path: null,
              dirPath: null,
              workspaceRoot: null,
              docToken: null,
              untitledIndex: entry.untitledIndex || 1,
              orphanFileName: entry.orphanFileName,
              draftId: entry.draftId,
              draftRevision: Math.max(1, entry.draftRevision || 1),
              rawBaseline: '',
              currentMarkdown: draftContent,
              eol: entry.eol,
              hasBom: entry.hasBom,
              mtimeMs: null,
              diskMtimeMs: null,
              isDirty: true,
              byteLen: encoder.encode(draftContent).length,
              lineCount: draftContent.split('\n').length,
              view,
            });
          }
        } else if (entry.path) {
          const rec = mockFiles.get(entry.path);
          if (!rec) continue;
          const docToken = `mock-token-${mockAssetCounter++}-${encodeURIComponent(entry.path)}`;
          mockOpenDocs.set(docToken, entry.path);
          const lastSlash = entry.path.lastIndexOf('/');
          const dir = lastSlash > 0 ? entry.path.slice(0, lastSlash) : '/';
          tabs.push({
            entryId: entry.entryId,
            path: entry.path,
            dirPath: dir,
            workspaceRoot: mockLastWorkspaceDir || '/workspace',
            docToken,
            untitledIndex: entry.untitledIndex || 1,
            orphanFileName: null,
            draftId: null,
            draftRevision: 0,
            rawBaseline: rec.content,
            currentMarkdown: rec.content,
            eol: rec.eol,
            hasBom: rec.hasBom,
            mtimeMs: rec.mtimeMs,
            diskMtimeMs: rec.mtimeMs,
            isDirty: false,
            byteLen: encoder.encode(rec.content).length,
            lineCount: rec.content.split('\n').length,
            view,
          });
        }
      }

      if (tabs.length === 0) return empty;
      const activeTab =
        (manifest.activeEntryId ? tabs.find((t) => t.entryId === manifest.activeEntryId) : null) ??
        tabs[tabs.length - 1];
      mockActiveDocToken = activeTab.docToken;
      mockBackendSessionId = nextSessionId;
      return {
        sessionOwned: true,
        forcedSafeSourceMode,
        tabs,
        activeEntryId: activeTab.entryId,
        downgradedMissingFiles,
      };
    } catch {
      return empty;
    }
  },

  async markSessionCleanBoot(): Promise<void> {
    if (isTauriRuntime()) {
      await invoke('mark_session_clean_boot');
      return;
    }
    if (typeof localStorage === 'undefined') return;
    try {
      const raw = localStorage.getItem('typeveil:sessionV1');
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.uncleanRun) {
        parsed.uncleanRun = false;
        localStorage.setItem('typeveil:sessionV1', JSON.stringify(parsed));
      }
    } catch {
      // Ignore storage errors.
    }
  },

  async pickAndReadDocument(nextSessionId: number): Promise<DocumentPayload | null> {
    if (isTauriRuntime()) {
      return invoke<DocumentPayload | null>('pick_and_read_document', { nextSessionId });
    }
    const first = mockFiles.get('/workspace/Notes.md');
    if (!first) return null;
    const docToken = `mock-token-notes-${mockAssetCounter++}`;
    mockBackendSessionId = nextSessionId;
    mockOpenDocs.set(docToken, '/workspace/Notes.md');
    mockActiveDocToken = docToken;
    recordMockRecent('/workspace/Notes.md');
    return {
      path: '/workspace/Notes.md',
      dirPath: '/workspace',
      workspaceRoot: '/workspace',
      content: first.content,
      eol: first.eol,
      hasBom: first.hasBom,
      mtimeMs: first.mtimeMs,
      docToken,
      byteLen: new TextEncoder().encode(first.content).length,
      lineCount: first.content.split('\n').length,
    };
  },

  async readDocumentByPath(path: string, nextSessionId: number): Promise<DocumentPayload> {
    if (isTauriRuntime()) {
      return invoke<DocumentPayload>('read_document_by_path', { path, nextSessionId });
    }
    const rec = mockFiles.get(path);
    if (!rec) throw new Error('文件不存在');
    const docToken = `mock-token-${mockAssetCounter++}-${encodeURIComponent(path)}`;
    mockBackendSessionId = nextSessionId;
    mockOpenDocs.set(docToken, path);
    mockActiveDocToken = docToken;
    recordMockRecent(path);
    const lastSlash = path.lastIndexOf('/');
    const dir = lastSlash > 0 ? path.slice(0, lastSlash) : '/';
    return {
      path,
      dirPath: dir,
      workspaceRoot: '/workspace',
      content: rec.content,
      eol: rec.eol,
      hasBom: rec.hasBom,
      mtimeMs: rec.mtimeMs,
      docToken,
      byteLen: new TextEncoder().encode(rec.content).length,
      lineCount: rec.content.split('\n').length,
    };
  },

  async openRecentDocument(path: string, nextSessionId: number): Promise<DocumentPayload> {
    if (isTauriRuntime()) {
      return invoke<DocumentPayload>('open_recent_document', { path, nextSessionId });
    }
    if (!mockRecentFiles.includes(path)) {
      throw new Error('路径目标已变更或不在最近文件白名单中，请通过打开对话框重新授权');
    }
    const rec = mockFiles.get(path);
    if (!rec) {
      mockRecentFiles = mockRecentFiles.filter((p) => p !== path);
      throw new Error('该文件已被移动或删除，已从最近打开列表中移除');
    }
    const docToken = `mock-token-${mockAssetCounter++}-${encodeURIComponent(path)}`;
    mockBackendSessionId = nextSessionId;
    mockOpenDocs.set(docToken, path);
    mockActiveDocToken = docToken;
    recordMockRecent(path);
    const lastSlash = path.lastIndexOf('/');
    const dir = lastSlash > 0 ? path.slice(0, lastSlash) : '/';
    return {
      path,
      dirPath: dir,
      workspaceRoot: dir,
      content: rec.content,
      eol: rec.eol,
      hasBom: rec.hasBom,
      mtimeMs: rec.mtimeMs,
      docToken,
      byteLen: new TextEncoder().encode(rec.content).length,
      lineCount: rec.content.split('\n').length,
    };
  },

  async peekCurrentDocument(
    expectedDocToken: string,
    fallbackPath: string,
  ): Promise<DocumentPayload> {
    if (isTauriRuntime()) {
      return invoke<DocumentPayload>('peek_current_document', { expectedDocToken });
    }
    const rec = mockFiles.get(fallbackPath);
    if (!rec) throw new Error('文件不存在');
    const lastSlash = fallbackPath.lastIndexOf('/');
    const dir = lastSlash > 0 ? fallbackPath.slice(0, lastSlash) : '/';
    return {
      path: fallbackPath,
      dirPath: dir,
      workspaceRoot: dir,
      content: rec.content,
      eol: rec.eol,
      hasBom: rec.hasBom,
      mtimeMs: rec.mtimeMs,
      docToken: expectedDocToken,
      byteLen: new TextEncoder().encode(rec.content).length,
      lineCount: rec.content.split('\n').length,
    };
  },

  async checkExternalChange(
    expectedDocToken: string,
    expectedMtimeMs: number,
    fallbackPath: string | null,
  ): Promise<ExternalCheckResult> {
    if (isTauriRuntime()) {
      return invoke<ExternalCheckResult>('check_external_change', {
        expectedDocToken,
        expectedMtimeMs,
      });
    }
    if (!fallbackPath) return { exists: false, changed: false, currentMtimeMs: null };
    const rec = mockFiles.get(fallbackPath);
    if (!rec) return { exists: false, changed: true, currentMtimeMs: null };
    return { exists: true, changed: rec.mtimeMs !== expectedMtimeMs, currentMtimeMs: rec.mtimeMs };
  },

  async saveDocumentAtomic(args: SaveDocumentArgs): Promise<SaveResultPayload> {
    if (isTauriRuntime()) {
      return invoke<SaveResultPayload>('save_document_atomic', {
        args: {
          sessionId: args.sessionId,
          expectedDocToken: args.expectedDocToken,
          saveAs: args.saveAs,
          suggestedName: args.suggestedName,
          content: args.content,
          eol: args.eol,
          hasBom: args.hasBom,
          revision: args.revision,
        },
      });
    }
    // Mirror Rust multi-tab save verification: existing token must exist in mockOpenDocs; new Untitled save checks sessionId.
    if (args.expectedDocToken) {
      if (!mockOpenDocs.has(args.expectedDocToken)) {
        return {
          saved: false,
          path: null,
          dirPath: null,
          workspaceRoot: null,
          mtimeMs: null,
          docToken: null,
          savedRevision: null,
        };
      }
    } else if (args.sessionId !== mockBackendSessionId) {
      return {
        saved: false,
        path: null,
        dirPath: null,
        workspaceRoot: null,
        mtimeMs: null,
        docToken: null,
        savedRevision: null,
      };
    }
    const isInPlace = Boolean(!args.saveAs && args.fallbackPath && args.expectedDocToken);
    const targetPath =
      (!args.saveAs && args.fallbackPath) || `/workspace/${args.suggestedName || 'Untitled.md'}`;
    if (!isInPlace) {
      for (const [tok, openPath] of mockOpenDocs.entries()) {
        if (tok !== args.expectedDocToken && openPath === targetPath) {
          throw new Error('目标文件已在另一标签页中打开，请先关闭或切换到该标签页再保存');
        }
      }
    }
    const mtimeMs = Date.now();
    mockFiles.set(targetPath, {
      content: args.content,
      eol: args.eol,
      hasBom: args.hasBom,
      mtimeMs,
    });
    const wasActive = args.expectedDocToken
      ? mockActiveDocToken === args.expectedDocToken
      : args.sessionId === mockBackendSessionId;
    const finalTok =
      !args.saveAs && args.expectedDocToken
        ? args.expectedDocToken
        : `mock-token-${mockAssetCounter++}-${encodeURIComponent(targetPath)}`;
    if (args.saveAs && args.expectedDocToken && args.expectedDocToken !== finalTok) {
      mockOpenDocs.delete(args.expectedDocToken);
    }
    mockOpenDocs.set(finalTok, targetPath);
    if (wasActive) {
      mockActiveDocToken = finalTok;
    }
    recordMockRecent(targetPath);
    const lastSlash = targetPath.lastIndexOf('/');
    const dir = lastSlash > 0 ? targetPath.slice(0, lastSlash) : '/workspace';
    return {
      saved: true,
      path: targetPath,
      dirPath: dir,
      workspaceRoot: dir,
      mtimeMs,
      docToken: finalTok,
      savedRevision: args.revision,
    };
  },

  async savePastedImage(
    expectedDocToken: string,
    fileExt: string,
    bytesBase64: string,
  ): Promise<string> {
    if (isTauriRuntime()) {
      return invoke<string>('save_pasted_image', { expectedDocToken, fileExt, bytesBase64 });
    }
    const cleanExt = fileExt.replace(/^\./, '') || 'png';
    const relPath = `./assets/img-mock-${mockAssetCounter++}.${cleanExt}`;
    mockAssetMap.set(relPath, `data:image/${cleanExt};base64,${bytesBase64}`);
    return relPath;
  },

  async listWorkspaceDir(dirPath: string): Promise<DirEntryItem[]> {
    if (isTauriRuntime()) {
      return invoke<DirEntryItem[]>('list_workspace_dir', { dirPath });
    }
    const seenDirs = new Set<string>();
    const entries: DirEntryItem[] = [];
    for (const d of mockExtraDirs) {
      if (d.startsWith(`${dirPath}/`)) {
        const rest = d.slice(dirPath.length + 1);
        if (!rest.includes('/') && !seenDirs.has(d)) {
          seenDirs.add(d);
          entries.push({ name: rest, path: d, isDir: true });
        }
      }
    }
    for (const p of mockFiles.keys()) {
      if (p.startsWith(`${dirPath}/`)) {
        const rest = p.slice(dirPath.length + 1);
        const slashIdx = rest.indexOf('/');
        if (slashIdx === -1) {
          entries.push({ name: rest, path: p, isDir: false });
        } else {
          const subName = rest.slice(0, slashIdx);
          const subPath = `${dirPath}/${subName}`;
          if (!seenDirs.has(subPath)) {
            seenDirs.add(subPath);
            entries.push({ name: subName, path: subPath, isDir: true });
          }
        }
      }
    }
    return entries.sort((a, b) =>
      a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1,
    );
  },

  async resolveExportImagesBase64(
    relPaths: string[],
    expectedDocToken: string | null = null,
  ): Promise<Record<string, string>> {
    if (relPaths.length === 0) return {};
    if (isTauriRuntime()) {
      return invoke<Record<string, string>>('resolve_export_images_base64', {
        expectedDocToken,
        relPaths,
      });
    }
    const out: Record<string, string> = {};
    for (const rel of relPaths) {
      const uri = mockAssetMap.get(rel);
      if (uri) out[rel] = uri;
    }
    return out;
  },

  async exportStandaloneHtml(params: {
    suggestedName: string;
    htmlBody: string;
    themeCss: string;
    builtinTheme: string;
    title: string;
  }): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>('export_standalone_html', params);
    }
    const safeTheme = ['newsprint', 'vue', 'lapis', 'night', 'nord'].includes(params.builtinTheme)
      ? params.builtinTheme
      : 'github';
    const safeCss = sanitizeExportStylesheetText(params.themeCss);
    const outPath = `/workspace/${params.suggestedName.replace(/\.md$/i, '') || 'Document'}.html`;
    mockFiles.set(outPath, {
      content: `<!doctype html><html lang="zh-CN" class="exported-doc" data-theme="${safeTheme}"><head><style>${safeCss}</style></head><body class="exported-paper"><main class="paper-column"><div class="typeveil-prosemirror">${params.htmlBody}</div></main></body></html>`,
      eol: 'LF',
      hasBom: false,
      mtimeMs: Date.now(),
    });
    return outPath;
  },

  async loadUserPreferences(): Promise<UserPreferences> {
    if (isTauriRuntime()) {
      return invoke<UserPreferences>('load_user_preferences');
    }
    const savedTheme =
      (typeof localStorage !== 'undefined' && localStorage.getItem('typeveil:theme')) ||
      mockPersistedTheme;
    let persistedUi = mockUiPrefs;
    if (typeof localStorage !== 'undefined') {
      try {
        const rawUi = localStorage.getItem('typeveil:uiPrefs');
        if (rawUi) persistedUi = { ...mockUiPrefs, ...JSON.parse(rawUi) };
      } catch {
        // Ignore corrupt mock localStorage.
      }
    }
    const savedWs =
      mockLastWorkspaceDir ??
      (typeof localStorage !== 'undefined'
        ? localStorage.getItem('typeveil:lastWorkspaceDir')
        : null);
    return {
      recentFiles: [...mockRecentFiles],
      lastWorkspaceDir: savedWs,
      theme: savedTheme,
      ...persistedUi,
    };
  },

  async persistUiPreferences(params: {
    sidebarOpen: boolean;
    sidebarWidth: number;
    folderPanelOpen: boolean;
    folderPanelWidth: number;
    autoSave: boolean;
    zoomPercent: number;
  }): Promise<void> {
    mockUiPrefs = { ...params };
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem('typeveil:uiPrefs', JSON.stringify(params));
      } catch {
        // Ignore storage errors.
      }
    }
    if (isTauriRuntime()) {
      await invoke('persist_ui_preferences', params);
    }
  },

  async persistThemePreference(theme: string): Promise<void> {
    mockPersistedTheme = theme;
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem('typeveil:theme', theme);
      } catch {
        // Ignore storage write errors.
      }
    }
    if (isTauriRuntime()) {
      await invoke('persist_theme_preference', { theme });
    }
  },

  async clearRecentFiles(): Promise<string[]> {
    if (isTauriRuntime()) {
      return invoke<string[]>('clear_recent_files');
    }
    mockRecentFiles = [];
    return [];
  },

  async listCustomThemes(): Promise<CustomThemeItem[]> {
    if (isTauriRuntime()) {
      return invoke<CustomThemeItem[]>('list_custom_themes');
    }
    return Array.from(mockCustomThemes.keys()).map((fileName) => ({
      id: `custom:${fileName}`,
      label: fileName.replace(/\.css$/i, ''),
      fileName,
    }));
  },

  async readCustomThemeCss(fileName: string): Promise<string> {
    const raw = isTauriRuntime()
      ? await invoke<string>('read_custom_theme_css', { fileName })
      : mockCustomThemes.get(fileName);
    if (raw === undefined) throw new Error('自定义主题文件不存在');
    // Enforce token-level CSS validation on client as well before installing into DOM.
    return sanitizeCustomCssStrict(raw);
  },

  async getThemesFolderPath(): Promise<string> {
    if (isTauriRuntime()) {
      return invoke<string>('get_themes_folder_path');
    }
    return '~/.config/app.typeveil.desktop/themes';
  },

  async popupAppMenu(): Promise<void> {
    if (isTauriRuntime()) {
      await invoke('popup_app_menu');
    }
  },

  async syncDirtyState(params: {
    sessionId: number;
    revision: number;
    savedRevision: number;
    isDirty: boolean;
    title: string;
  }): Promise<void> {
    if (typeof document !== 'undefined') {
      document.title = params.title;
    }
    if (isTauriRuntime()) {
      await invoke('sync_dirty_state', params);
    }
  },

  async finishClosePrecheck(params: {
    handshakeId: number;
    sessionId: number;
    revision: number;
    savedRevision: number;
    isDirty: boolean;
    needsConfirm: boolean;
    quitWholeApp: boolean;
  }): Promise<void> {
    if (isTauriRuntime()) {
      await invoke('finish_close_precheck', params);
    } else {
      lastMockClosePrecheck = params;
      if (mockWindowClosePending) {
        mockWindowClosePending = false;
        if (params.needsConfirm) {
          for (const fn of mockShowCloseConfirmListeners) fn(params.quitWholeApp);
        } else {
          mockForceClosedCount += 1;
          (window as unknown as { __TYPEVEIL_MOCK_FORCE_CLOSED__?: number }).__TYPEVEIL_MOCK_FORCE_CLOSED__ =
            mockForceClosedCount;
        }
      }
    }
  },

  async cancelClosePrompt(): Promise<void> {
    if (isTauriRuntime()) {
      await invoke('cancel_close_prompt');
    } else {
      mockWindowClosePending = false;
    }
  },

  async confirmForceClose(quitWholeApp: boolean): Promise<void> {
    if (isTauriRuntime()) {
      await invoke('confirm_force_close', { quitWholeApp });
    } else {
      mockWindowClosePending = false;
      mockForceClosedCount += 1;
      (window as unknown as { __TYPEVEIL_MOCK_FORCE_CLOSED__?: number }).__TYPEVEIL_MOCK_FORCE_CLOSED__ =
        mockForceClosedCount;
    }
  },

  async onMenuAction(handler: (actionId: string) => void): Promise<UnlistenFn> {
    if (isTauriRuntime()) {
      return listen<string>('app://menu-action', (ev) => handler(ev.payload));
    }
    mockMenuListeners.add(handler);
    return () => {
      mockMenuListeners.delete(handler);
    };
  },

  async onCloseCheckRequest(
    handler: (payload: CloseCheckEventPayload) => void,
  ): Promise<UnlistenFn> {
    if (isTauriRuntime()) {
      return listen<CloseCheckEventPayload>('app://request-close-check', (ev) =>
        handler(ev.payload),
      );
    }
    mockCloseCheckListeners.add(handler);
    return () => {
      mockCloseCheckListeners.delete(handler);
    };
  },

  async onShowCloseConfirm(handler: (quitWholeApp: boolean) => void): Promise<UnlistenFn> {
    if (isTauriRuntime()) {
      return listen<boolean>('app://show-close-confirm', (ev) => handler(ev.payload));
    }
    mockShowCloseConfirmListeners.add(handler);
    return () => {
      mockShowCloseConfirmListeners.delete(handler);
    };
  },

  async onSaveAndCloseRequest(handler: (quitWholeApp: boolean) => void): Promise<UnlistenFn> {
    if (isTauriRuntime()) {
      return listen<boolean>('app://save-and-close', (ev) => handler(ev.payload));
    }
    return () => {};
  },

  async onNativeFileDrop(handler: (payload: NativeFileDropPayload) => void): Promise<UnlistenFn> {
    if (isTauriRuntime()) {
      return listen<NativeFileDropPayload>('app://native-file-drop', (ev) => handler(ev.payload));
    }
    mockNativeDropListeners.add(handler);
    return () => {
      mockNativeDropListeners.delete(handler);
    };
  },

  async onDragHover(handler: (hovering: boolean) => void): Promise<UnlistenFn> {
    if (isTauriRuntime()) {
      return listen<boolean>('app://drag-hover', (ev) => handler(ev.payload));
    }
    return () => {};
  },

  async onExternalFilesOpened(handler: () => void): Promise<UnlistenFn> {
    if (isTauriRuntime()) {
      return listen<boolean>('app://open-external-files', () => handler());
    }
    return () => {};
  },

  async openDroppedDocument(
    batchId: number,
    path: string,
    nextSessionId: number,
  ): Promise<DocumentPayload> {
    if (isTauriRuntime()) {
      return invoke<DocumentPayload>('open_dropped_document', { batchId, path, nextSessionId });
    }
    const batch = mockDroppedBatches.get(batchId);
    if (!batch || !batch.documents.delete(path)) {
      throw new Error('拒绝读取未经系统拖放授权的文件路径');
    }
    return this.readDocumentByPath(path, nextSessionId);
  },

  async openDroppedFolder(
    batchId: number,
    path: string,
    expectedSessionId: number,
  ): Promise<string | null> {
    if (isTauriRuntime()) {
      return invoke<string | null>('open_dropped_folder', { batchId, path, expectedSessionId });
    }
    if (expectedSessionId !== mockBackendSessionId) return null;
    const batch = mockDroppedBatches.get(batchId);
    if (!batch || !batch.folders.delete(path)) {
      throw new Error('拒绝打开未经系统拖放授权的文件夹');
    }
    mockLastWorkspaceDir = path;
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem('typeveil:lastWorkspaceDir', path);
      } catch {
        // Ignore storage errors.
      }
    }
    return path;
  },

  async copyDroppedImage(
    batchId: number,
    expectedDocToken: string,
    imagePath: string,
  ): Promise<string> {
    if (isTauriRuntime()) {
      return invoke<string>('copy_dropped_image', { batchId, expectedDocToken, imagePath });
    }
    const batch = mockDroppedBatches.get(batchId);
    if (!batch || !batch.images.delete(imagePath)) {
      throw new Error('拒绝读取未经系统拖放授权的图片路径');
    }
    const relPath = `./assets/img-drop-${mockAssetCounter++}.png`;
    mockAssetMap.set(
      relPath,
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    );
    return relPath;
  },

  async releaseDroppedBatch(batchId: number): Promise<void> {
    if (isTauriRuntime()) {
      await invoke('release_dropped_batch', { batchId });
      return;
    }
    mockDroppedBatches.delete(batchId);
  },

  async revealInFileManager(targetPath: string): Promise<void> {
    if (isTauriRuntime()) {
      await invoke('reveal_in_file_manager', { targetPath });
    }
  },

  async openExternalUrl(url: string): Promise<void> {
    const trimmed = url.trim();
    if (!/^https?:\/\/[^\s<>]+$/i.test(trimmed)) return;
    if (isTauriRuntime()) {
      await invoke('open_external_url', { url: trimmed });
      return;
    }
    window.open(trimmed, '_blank', 'noopener,noreferrer');
  },

  async getLicenseStatus(): Promise<LicenseStatusPayload> {
    if (isTauriRuntime()) {
      return invoke<LicenseStatusPayload>('get_license_status');
    }
    const w = window as unknown as { __TYPEVEIL_MOCK_LICENSE__?: LicenseStatusPayload };
    if (w.__TYPEVEIL_MOCK_LICENSE__) {
      return { ...w.__TYPEVEIL_MOCK_LICENSE__ };
    }
    return {
      status: 'trial',
      allowed: true,
      machineCode: 'DEMO-8A4F-2C1E-9B07',
      trialDaysLeft: 7,
      licenseId: null,
      expireDate: null,
      reason: null,
    };
  },

  async activateLicense(code: string): Promise<LicenseStatusPayload> {
    if (isTauriRuntime()) {
      return invoke<LicenseStatusPayload>('activate_license', { code });
    }
    const cleaned = code.replace(/\s+/g, '');
    if (cleaned === 'TV1-MOCK-VALID-ACTIVATE') {
      const activated: LicenseStatusPayload = {
        status: 'activated',
        allowed: true,
        machineCode: 'DEMO-8A4F-2C1E-9B07',
        trialDaysLeft: 0,
        licenseId: 'DEMO0001',
        expireDate: '永久授权',
        reason: null,
      };
      (window as unknown as { __TYPEVEIL_MOCK_LICENSE__?: LicenseStatusPayload }).__TYPEVEIL_MOCK_LICENSE__ =
        activated;
      return activated;
    }
    throw new Error('激活码无效，或与当前电脑的机器码不匹配');
  },

  async checkAppUpdate(): Promise<UpdateCheckResult> {
    if (isTauriRuntime()) {
      return invoke<UpdateCheckResult>('check_app_update');
    }
    if (mockUpdateCheckError) {
      throw new Error(mockUpdateCheckError);
    }
    return { ...mockUpdateState };
  },

  async installAppUpdate(expectedVersion: string): Promise<void> {
    if (isTauriRuntime()) {
      await invoke<void>('install_app_update', { expectedVersion });
      return;
    }
    if (!mockUpdateState.canInPlaceUpdate) {
      throw new Error(
        mockUpdateState.unsupportedReason ?? '当前安装形态不支持原地自动更新，请前往发布页下载',
      );
    }
    if (!mockUpdateState.available || mockUpdateState.version !== expectedVersion) {
      throw new Error('当前未检测到匹配的待更新版本');
    }
    for (const fn of mockUpdateProgressListeners) {
      fn({ phase: 'downloading', downloadedBytes: 512 * 1024, totalBytes: 1024 * 1024 });
    }
    if (mockUpdateInstallError) {
      throw new Error(mockUpdateInstallError);
    }
    for (const fn of mockUpdateProgressListeners) {
      fn({ phase: 'installing', downloadedBytes: 1024 * 1024, totalBytes: 1024 * 1024 });
    }
    mockUpdateInstallCount += 1;
  },

  async onUpdateProgress(handler: (payload: UpdateProgressPayload) => void): Promise<UnlistenFn> {
    if (isTauriRuntime()) {
      return listen<UpdateProgressPayload>('app://update-progress', (ev) => handler(ev.payload));
    }
    mockUpdateProgressListeners.add(handler);
    return () => {
      mockUpdateProgressListeners.delete(handler);
    };
  },

  async windowMinimize(): Promise<void> {
    if (isTauriRuntime()) await getCurrentWindow().minimize();
  },

  async windowToggleMaximize(): Promise<void> {
    if (isTauriRuntime()) await getCurrentWindow().toggleMaximize();
  },

  async windowClose(): Promise<void> {
    if (isTauriRuntime()) {
      await getCurrentWindow().close();
      return;
    }
    mockWindowClosePending = true;
    const handshakeId = mockHandshakeCounter++;
    for (const fn of mockCloseCheckListeners) fn({ handshakeId, quitWholeApp: false });
  },
};
