import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { sanitizeCustomCssStrict, sanitizeExportStylesheetText } from './css-sanitizer';
import {
  installWebMockHooks,
  resolveMockMdAssetUrl,
  webMockDesktopApi,
} from './web-mock-bridge';

export { sanitizeCustomCssStrict, sanitizeExportStylesheetText };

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
  restoreStatus?: 'restored' | 'empty' | 'skipped' | 'corrupt' | 'unowned';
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
  checkFailed?: boolean;
}

export interface DirEntryItem {
  name: string;
  path: string;
  isDir: boolean;
}

export interface GlobalSearchArgs {
  searchId: number;
  targetDir: string;
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  includeGlob?: string;
  excludeGlob?: string;
  excludePaths?: string[];
}

export interface GlobalSearchLineMatch {
  line: number;
  col: number;
  matchLen: number;
  preview: string;
  previewMatchStart: number;
  previewMatchLen: number;
  lineText: string;
  occurrenceInFile: number;
}

export interface GlobalSearchFileGroup {
  path: string;
  relativePath: string;
  fileName: string;
  matches: GlobalSearchLineMatch[];
  truncatedInFile: boolean;
}

export interface GlobalSearchResponse {
  searchId: number;
  cancelled: boolean;
  targetDir: string;
  groups: GlobalSearchFileGroup[];
  totalMatches: number;
  scannedFiles: number;
  truncated: boolean;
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
  expectedMtimeMs?: number | null;
  forceOverwrite?: boolean;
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

export interface CloseCheckEventPayload {
  handshakeId: number;
  quitWholeApp: boolean;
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
      ) => Promise<{ isDirty: boolean; needsConfirm?: boolean; revision: number } | null>;
      simulateNativeFileDrop: (payload: Omit<NativeFileDropPayload, 'batchId'>) => void;
      setMockUpdateState: (
        next: Partial<UpdateCheckResult> & {
          checkError?: string | null;
          installError?: string | null;
        },
      ) => void;
      getMockUpdateInstallCount: () => number;
      setMockPickedSearchFolder?: (dir: string | null) => void;
    };
  }
}

const IS_TAURI_BUILD = typeof __TYPEVEIL_TAURI_BUILD__ !== 'undefined' && __TYPEVEIL_TAURI_BUILD__;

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
  if (!IS_TAURI_BUILD && !isTauriRuntime()) {
    return resolveMockMdAssetUrl(rawSrc);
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

if (!IS_TAURI_BUILD && typeof window !== 'undefined' && !isTauriRuntime()) {
  installWebMockHooks();
}

export const desktopApi = {
  async activateOpenTab(nextSessionId: number, docToken: string | null): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('activate_open_tab', { nextSessionId, docToken });
      return;
    }
    return webMockDesktopApi.activateOpenTab(nextSessionId, docToken);
  },

  async releaseClosedTab(docToken: string): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('release_closed_tab', { docToken });
      return;
    }
    return webMockDesktopApi.releaseClosedTab(docToken);
  },

  async takePendingOpenedDocument(nextSessionId: number): Promise<PendingOpenedDocStep> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<PendingOpenedDocStep>('take_pending_opened_document', { nextSessionId });
    }
    return webMockDesktopApi.takePendingOpenedDocument(nextSessionId);
  },

  async createDocumentInWorkspace(
    parentDir: string,
    fileName: string,
    nextSessionId: number,
  ): Promise<DocumentPayload> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<DocumentPayload>('create_document_in_workspace', {
        parentDir,
        fileName,
        nextSessionId,
      });
    }
    return webMockDesktopApi.createDocumentInWorkspace(parentDir, fileName, nextSessionId);
  },

  async createFolderInWorkspace(parentDir: string, folderName: string): Promise<string> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<string>('create_folder_in_workspace', { parentDir, folderName });
    }
    return webMockDesktopApi.createFolderInWorkspace(parentDir, folderName);
  },

  async renameWorkspaceEntry(
    targetPath: string,
    newName: string,
    expectedSessionId: number,
  ): Promise<RenameEntryResult> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<RenameEntryResult>('rename_workspace_entry', {
        targetPath,
        newName,
        expectedSessionId,
      });
    }
    return webMockDesktopApi.renameWorkspaceEntry(targetPath, newName, expectedSessionId);
  },

  async deleteWorkspaceEntry(
    targetPath: string,
    expectedSessionId: number,
    nextSessionIdIfActive: number,
  ): Promise<DeleteEntryResult> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<DeleteEntryResult>('delete_workspace_entry', {
        targetPath,
        expectedSessionId,
        nextSessionIdIfActive,
      });
    }
    return webMockDesktopApi.deleteWorkspaceEntry(
      targetPath,
      expectedSessionId,
      nextSessionIdIfActive,
    );
  },

  async pickAndCopyLocalImage(expectedDocToken: string): Promise<string | null> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<string | null>('pick_and_copy_local_image', { expectedDocToken });
    }
    return webMockDesktopApi.pickAndCopyLocalImage(expectedDocToken);
  },

  async pickAndOpenFolder(expectedSessionId: number): Promise<string | null> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<string | null>('pick_and_open_folder', { expectedSessionId });
    }
    return webMockDesktopApi.pickAndOpenFolder(expectedSessionId);
  },

  async restoreLastWorkspaceFolder(): Promise<string | null> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<string | null>('restore_last_workspace_folder');
    }
    return webMockDesktopApi.restoreLastWorkspaceFolder();
  },

  async persistSession(
    entries: PersistSessionTabInput[],
    activeEntryId: string | null,
  ): Promise<PersistSessionResult> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<PersistSessionResult>('persist_session', { entries, activeEntryId });
    }
    return webMockDesktopApi.persistSession(entries, activeEntryId);
  },

  async restoreSession(nextSessionId: number): Promise<RestoreSessionPayload> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<RestoreSessionPayload>('restore_session', { nextSessionId });
    }
    return webMockDesktopApi.restoreSession(nextSessionId);
  },

  async markSessionCleanBoot(): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('mark_session_clean_boot');
      return;
    }
    return webMockDesktopApi.markSessionCleanBoot();
  },

  async pickAndReadDocument(nextSessionId: number): Promise<DocumentPayload | null> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<DocumentPayload | null>('pick_and_read_document', { nextSessionId });
    }
    return webMockDesktopApi.pickAndReadDocument(nextSessionId);
  },

  async readDocumentByPath(path: string, nextSessionId: number): Promise<DocumentPayload> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<DocumentPayload>('read_document_by_path', { path, nextSessionId });
    }
    return webMockDesktopApi.readDocumentByPath(path, nextSessionId);
  },

  async openRecentDocument(path: string, nextSessionId: number): Promise<DocumentPayload> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<DocumentPayload>('open_recent_document', { path, nextSessionId });
    }
    return webMockDesktopApi.openRecentDocument(path, nextSessionId);
  },

  async peekCurrentDocument(
    expectedDocToken: string,
    fallbackPath: string,
  ): Promise<DocumentPayload> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<DocumentPayload>('peek_current_document', { expectedDocToken });
    }
    return webMockDesktopApi.peekCurrentDocument(expectedDocToken, fallbackPath);
  },

  async checkExternalChange(
    expectedDocToken: string,
    expectedMtimeMs: number,
    fallbackPath: string | null,
  ): Promise<ExternalCheckResult> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<ExternalCheckResult>('check_external_change', {
        expectedDocToken,
        expectedMtimeMs,
      });
    }
    return webMockDesktopApi.checkExternalChange(expectedDocToken, expectedMtimeMs, fallbackPath);
  },

  async saveDocumentAtomic(args: SaveDocumentArgs): Promise<SaveResultPayload> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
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
          expectedMtimeMs: args.expectedMtimeMs ?? null,
          forceOverwrite: Boolean(args.forceOverwrite),
        },
      });
    }
    return webMockDesktopApi.saveDocumentAtomic(args);
  },

  async savePastedImage(
    expectedDocToken: string,
    fileExt: string,
    bytesBase64: string,
  ): Promise<string> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<string>('save_pasted_image', { expectedDocToken, fileExt, bytesBase64 });
    }
    return webMockDesktopApi.savePastedImage(expectedDocToken, fileExt, bytesBase64);
  },

  async listWorkspaceDir(dirPath: string): Promise<DirEntryItem[]> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<DirEntryItem[]>('list_workspace_dir', { dirPath });
    }
    return webMockDesktopApi.listWorkspaceDir(dirPath);
  },

  async pickSearchFolder(initialDir?: string | null): Promise<string | null> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<string | null>('pick_search_folder', { initialDir: initialDir ?? null });
    }
    return webMockDesktopApi.pickSearchFolder(initialDir ?? null);
  },

  async clearSearchFolder(): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('clear_search_folder');
      return;
    }
    return webMockDesktopApi.clearSearchFolder();
  },

  async searchInFolder(args: GlobalSearchArgs): Promise<GlobalSearchResponse> {
    const includeGlob = args.includeGlob?.trim() || undefined;
    const excludeGlob = args.excludeGlob?.trim() || undefined;
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<GlobalSearchResponse>('search_in_folder', {
        args: {
          searchId: args.searchId,
          targetDir: args.targetDir,
          query: args.query,
          caseSensitive: args.caseSensitive,
          wholeWord: args.wholeWord,
          includeGlob: includeGlob ?? null,
          excludeGlob: excludeGlob ?? null,
          excludePaths: args.excludePaths ?? [],
        },
      });
    }
    return webMockDesktopApi.searchInFolder({
      ...args,
      includeGlob,
      excludeGlob,
    });
  },

  async cancelGlobalSearch(searchId: number): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('cancel_global_search', { searchId });
      return;
    }
    return webMockDesktopApi.cancelGlobalSearch(searchId);
  },

  async resolveExportImagesBase64(
    relPaths: string[],
    expectedDocToken: string | null = null,
  ): Promise<Record<string, string>> {
    if (relPaths.length === 0) return {};
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<Record<string, string>>('resolve_export_images_base64', {
        expectedDocToken,
        relPaths,
      });
    }
    return webMockDesktopApi.resolveExportImagesBase64(relPaths);
  },

  async exportStandaloneHtml(params: {
    suggestedName: string;
    htmlBody: string;
    themeCss: string;
    builtinTheme: string;
    title: string;
  }): Promise<string | null> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<string | null>('export_standalone_html', params);
    }
    return webMockDesktopApi.exportStandaloneHtml(params);
  },

  async loadUserPreferences(): Promise<UserPreferences> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<UserPreferences>('load_user_preferences');
    }
    return webMockDesktopApi.loadUserPreferences();
  },

  async persistUiPreferences(params: {
    sidebarOpen: boolean;
    sidebarWidth: number;
    folderPanelOpen: boolean;
    folderPanelWidth: number;
    autoSave: boolean;
    zoomPercent: number;
  }): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('persist_ui_preferences', params);
      return;
    }
    return webMockDesktopApi.persistUiPreferences(params);
  },

  async persistThemePreference(theme: string): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('persist_theme_preference', { theme });
      return;
    }
    return webMockDesktopApi.persistThemePreference(theme);
  },

  async clearRecentFiles(): Promise<string[]> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<string[]>('clear_recent_files');
    }
    return webMockDesktopApi.clearRecentFiles();
  },

  async listCustomThemes(): Promise<CustomThemeItem[]> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<CustomThemeItem[]>('list_custom_themes');
    }
    return webMockDesktopApi.listCustomThemes();
  },

  async readCustomThemeCss(fileName: string): Promise<string> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      const raw = await invoke<string>('read_custom_theme_css', { fileName });
      return sanitizeCustomCssStrict(raw);
    }
    return webMockDesktopApi.readCustomThemeCss(fileName);
  },

  async getThemesFolderPath(): Promise<string> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<string>('get_themes_folder_path');
    }
    return webMockDesktopApi.getThemesFolderPath();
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
    if (IS_TAURI_BUILD || isTauriRuntime()) {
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
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('finish_close_precheck', params);
      return;
    }
    return webMockDesktopApi.finishClosePrecheck(params);
  },

  async cancelClosePrompt(): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('cancel_close_prompt');
      return;
    }
    return webMockDesktopApi.cancelClosePrompt();
  },

  async confirmForceClose(quitWholeApp: boolean): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('confirm_force_close', { quitWholeApp });
      return;
    }
    return webMockDesktopApi.confirmForceClose(quitWholeApp);
  },

  async onMenuAction(handler: (actionId: string) => void): Promise<UnlistenFn> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return listen<string>('app://menu-action', (ev) => handler(ev.payload));
    }
    return webMockDesktopApi.onMenuAction(handler);
  },

  async onCloseCheckRequest(
    handler: (payload: CloseCheckEventPayload) => void,
  ): Promise<UnlistenFn> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return listen<CloseCheckEventPayload>('app://request-close-check', (ev) =>
        handler(ev.payload),
      );
    }
    return webMockDesktopApi.onCloseCheckRequest(handler);
  },

  async onShowCloseConfirm(handler: (quitWholeApp: boolean) => void): Promise<UnlistenFn> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return listen<boolean>('app://show-close-confirm', (ev) => handler(ev.payload));
    }
    return webMockDesktopApi.onShowCloseConfirm(handler);
  },

  async onOpenRecentPath(handler: (path: string) => void): Promise<UnlistenFn> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return listen<string>('app://open-recent-path', (ev) => handler(ev.payload));
    }
    return () => {};
  },

  async onNativeFileDrop(handler: (payload: NativeFileDropPayload) => void): Promise<UnlistenFn> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return listen<NativeFileDropPayload>('app://native-file-drop', (ev) => handler(ev.payload));
    }
    return webMockDesktopApi.onNativeFileDrop(handler);
  },

  async onDragHover(handler: (hovering: boolean) => void): Promise<UnlistenFn> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return listen<boolean>('app://drag-hover', (ev) => handler(ev.payload));
    }
    return () => {};
  },

  async onExternalFilesOpened(handler: () => void): Promise<UnlistenFn> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return listen<boolean>('app://open-external-files', () => handler());
    }
    return () => {};
  },

  async openDroppedDocument(
    batchId: number,
    path: string,
    nextSessionId: number,
  ): Promise<DocumentPayload> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<DocumentPayload>('open_dropped_document', { batchId, path, nextSessionId });
    }
    return webMockDesktopApi.openDroppedDocument(batchId, path, nextSessionId);
  },

  async openDroppedFolder(
    batchId: number,
    path: string,
    expectedSessionId: number,
  ): Promise<string | null> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<string | null>('open_dropped_folder', { batchId, path, expectedSessionId });
    }
    return webMockDesktopApi.openDroppedFolder(batchId, path, expectedSessionId);
  },

  async copyDroppedImage(
    batchId: number,
    expectedDocToken: string,
    imagePath: string,
  ): Promise<string> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<string>('copy_dropped_image', { batchId, expectedDocToken, imagePath });
    }
    return webMockDesktopApi.copyDroppedImage(batchId, expectedDocToken, imagePath);
  },

  async releaseDroppedBatch(batchId: number): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('release_dropped_batch', { batchId });
      return;
    }
    return webMockDesktopApi.releaseDroppedBatch(batchId);
  },

  async revealInFileManager(targetPath: string): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('reveal_in_file_manager', { targetPath });
    }
  },

  async openExternalUrl(url: string): Promise<void> {
    const trimmed = url.trim();
    if (!/^https?:\/\/[^\s<>]+$/i.test(trimmed)) return;
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke('open_external_url', { url: trimmed });
      return;
    }
    window.open(trimmed, '_blank', 'noopener,noreferrer');
  },

  async getLicenseStatus(): Promise<LicenseStatusPayload> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<LicenseStatusPayload>('get_license_status');
    }
    return webMockDesktopApi.getLicenseStatus();
  },

  async activateLicense(code: string): Promise<LicenseStatusPayload> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<LicenseStatusPayload>('activate_license', { code });
    }
    return webMockDesktopApi.activateLicense(code);
  },

  async checkAppUpdate(): Promise<UpdateCheckResult> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return invoke<UpdateCheckResult>('check_app_update');
    }
    return webMockDesktopApi.checkAppUpdate();
  },

  async installAppUpdate(expectedVersion: string): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await invoke<void>('install_app_update', { expectedVersion });
      return;
    }
    return webMockDesktopApi.installAppUpdate(expectedVersion);
  },

  async onUpdateProgress(handler: (payload: UpdateProgressPayload) => void): Promise<UnlistenFn> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      return listen<UpdateProgressPayload>('app://update-progress', (ev) => handler(ev.payload));
    }
    return webMockDesktopApi.onUpdateProgress(handler);
  },

  async windowMinimize(): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) await getCurrentWindow().minimize();
  },

  async windowToggleMaximize(): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) await getCurrentWindow().toggleMaximize();
  },

  async windowClose(): Promise<void> {
    if (IS_TAURI_BUILD || isTauriRuntime()) {
      await getCurrentWindow().close();
      return;
    }
    return webMockDesktopApi.windowClose();
  },
};
