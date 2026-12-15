import type { UnlistenFn } from '@tauri-apps/api/event';
import {
  getRelativePathUnderDir,
  matchesGlobFilters,
  searchTextLines,
} from '../editor/global-search-utils';
import { sanitizeCustomCssStrict, sanitizeExportStylesheetText } from './css-sanitizer';
import type {
  CloseCheckEventPayload,
  CustomThemeItem,
  DeleteEntryResult,
  DirEntryItem,
  DocumentPayload,
  ExternalCheckResult,
  GlobalSearchArgs,
  GlobalSearchFileGroup,
  GlobalSearchResponse,
  LicenseStatusPayload,
  NativeFileDropPayload,
  PendingOpenedDocStep,
  PersistedDraftAck,
  PersistedViewState,
  PersistSessionResult,
  PersistSessionTabInput,
  RenamedTabPayload,
  RenameEntryResult,
  RestoredTabPayload,
  RestoreSessionPayload,
  SaveDocumentArgs,
  SaveResultPayload,
  UpdateCheckResult,
  UpdateProgressPayload,
  UserPreferences,
} from './tauri-api';

const MAX_SESSION_TABS = 32;
const MAX_SINGLE_DRAFT_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_DRAFT_BYTES = 32 * 1024 * 1024;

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

let mockRecentFiles: string[] = ['/workspace/Notes.md'];
let mockPersistedTheme = 'github';
let mockLastWorkspaceDir: string | null = null;
let mockPickedSearchFolder: string | null = null;
let mockActiveSearchId = 0;
let mockLastCancelledSearchId = 0;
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
  needsConfirm?: boolean;
  quitWholeApp: boolean;
} | null = null;

function recordMockRecent(path: string): void {
  mockRecentFiles = [path, ...mockRecentFiles.filter((p) => p !== path)].slice(0, 10);
}

const mockMenuListeners = new Set<(actionId: string) => void>();
const mockCloseCheckListeners = new Set<(payload: CloseCheckEventPayload) => void>();
const mockShowCloseConfirmListeners = new Set<(quitWholeApp: boolean) => void>();
const mockNativeDropListeners = new Set<(payload: NativeFileDropPayload) => void>();
const mockUpdateProgressListeners = new Set<(payload: UpdateProgressPayload) => void>();

let mockUpdateState: UpdateCheckResult = {
  available: false,
  currentVersion: '0.3.5',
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

export function installWebMockHooks(): void {
  if (typeof window === 'undefined') return;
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
    setMockPickedSearchFolder(dir: string | null) {
      mockPickedSearchFolder = dir;
    },
  };
}

export function resolveMockMdAssetUrl(rawSrc: string): string {
  return mockAssetMap.get(rawSrc) ?? rawSrc;
}

export const webMockDesktopApi = {
  async activateOpenTab(nextSessionId: number, docToken: string | null): Promise<void> {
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
    mockOpenDocs.delete(docToken);
    if (mockActiveDocToken === docToken) {
      mockActiveDocToken = null;
    }
  },

  async takePendingOpenedDocument(_nextSessionId: number): Promise<PendingOpenedDocStep> {
    return { status: 'empty', document: null, error: null, hasMore: false };
  },

  async createDocumentInWorkspace(
    parentDir: string,
    fileName: string,
    nextSessionId: number,
  ): Promise<DocumentPayload> {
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
    const target = `${parentDir.replace(/\/+$/, '')}/${folderName.trim()}`;
    mockExtraDirs.add(target);
    return target;
  },

  async renameWorkspaceEntry(
    targetPath: string,
    newName: string,
    expectedSessionId: number,
  ): Promise<RenameEntryResult> {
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
    if (!expectedDocToken) return null;
    const relPath = `./assets/img-mock-${mockAssetCounter++}.png`;
    mockAssetMap.set(
      relPath,
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    );
    return relPath;
  },

  async pickAndOpenFolder(expectedSessionId: number): Promise<string | null> {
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
    const prevDraftByEntry = new Map<string, { draftId: string; revision: number }>();
    try {
      const rawManifest = localStorage.getItem('typeveil:sessionV1');
      if (rawManifest) {
        const parsed = JSON.parse(rawManifest) as {
          entries?: Array<{ entryId?: string; draftId?: string | null; draftRevision?: number | null }>;
          preservedEntries?: Array<{
            entryId?: string;
            draftId?: string | null;
            draftRevision?: number | null;
          }>;
        };
        for (const entry of [...(parsed.entries ?? []), ...(parsed.preservedEntries ?? [])]) {
          if (entry.entryId && entry.draftId && entry.draftId in existingDrafts) {
            prevDraftByEntry.set(entry.entryId, {
              draftId: entry.draftId,
              revision: Math.max(1, entry.draftRevision ?? 1),
            });
          }
        }
      }
    } catch {
      // Ignore corrupt previous manifest when collecting fallback backups.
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

    const nextDrafts: Record<string, string> = {};
    const fallbackPrevDraft = (entryId: string): { draftId: string; revision: number } | null => {
      const prev = prevDraftByEntry.get(entryId);
      if (prev && prev.draftId in existingDrafts) {
        nextDrafts[prev.draftId] = existingDrafts[prev.draftId];
        return prev;
      }
      return null;
    };

    const preservedEntries: Array<{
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
    }> = [];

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
      selected = [];
      candidates.forEach((cand, idx) => {
        if (chosen.has(idx)) {
          selected.push(cand);
        } else if (cand.item.isDirty) {
          const prev = fallbackPrevDraft(cand.item.entryId);
          if (prev) {
            preservedEntries.push({
              entryId: cand.item.entryId,
              path: cand.resolvedPath,
              untitledIndex: cand.item.untitledIndex,
              orphanFileName: cand.orphanName,
              draftId: prev.draftId,
              draftRevision: prev.revision,
              baseMtimeMs: cand.item.baseMtimeMs,
              eol: cand.item.eol,
              hasBom: cand.item.hasBom,
              view: cand.item.view,
            });
          }
        }
      });
    }

    const quotaOrder = selected
      .map((_, i) => i)
      .sort((a, b) => {
        const aAct = selected[a].item.entryId === validActive ? 0 : 1;
        const bAct = selected[b].item.entryId === validActive ? 0 : 1;
        return aAct - bAct || a - b;
      });

    let totalBytes = 0;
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
        assigned.set(idx, fallbackPrevDraft(item.entryId));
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
          assigned.set(idx, fallbackPrevDraft(item.entryId));
          continue;
        }
        const body = existingDrafts[expectedDraftId];
        const len = encoder.encode(body).length;
        if (len > MAX_SINGLE_DRAFT_BYTES || totalBytes + len > MAX_TOTAL_DRAFT_BYTES) {
          allDirtyPersisted = false;
          if (!overQuotaEntryIds.includes(item.entryId)) overQuotaEntryIds.push(item.entryId);
          assigned.set(idx, fallbackPrevDraft(item.entryId));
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
        assigned.set(idx, fallbackPrevDraft(item.entryId));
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
        JSON.stringify({
          version: 1,
          uncleanRun: false,
          activeEntryId: finalActive,
          entries: storedEntries,
          preservedEntries,
        }),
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
    const makeEmpty = (
      sessionOwned: boolean,
      restoreStatus: NonNullable<RestoreSessionPayload['restoreStatus']>,
    ): RestoreSessionPayload => ({
      sessionOwned,
      restoreStatus,
      forcedSafeSourceMode: false,
      tabs: [],
      activeEntryId: null,
      downgradedMissingFiles: [],
    });
    if (typeof localStorage === 'undefined') {
      return makeEmpty(true, 'empty');
    }
    if (mockOpenDocs.size > 0 || nextSessionId <= mockBackendSessionId) {
      return makeEmpty(false, 'skipped');
    }
    try {
      const raw = localStorage.getItem('typeveil:sessionV1');
      if (!raw) return makeEmpty(true, 'empty');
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
        preservedEntries?: Array<{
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
      if (manifest.version !== 1 || !Array.isArray(manifest.entries)) {
        return makeEmpty(false, 'corrupt');
      }
      const combinedEntries = [
        ...manifest.entries.slice(0, MAX_SESSION_TABS),
        ...(Array.isArray(manifest.preservedEntries)
          ? manifest.preservedEntries.slice(0, MAX_SESSION_TABS)
          : []),
      ];
      if (combinedEntries.length === 0) {
        return makeEmpty(true, 'empty');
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
      const seenRestoreIds = new Set<string>();

      for (const entry of combinedEntries) {
        if (!entry.entryId || seenRestoreIds.has(entry.entryId)) continue;
        seenRestoreIds.add(entry.entryId);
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

      if (tabs.length === 0) return makeEmpty(true, 'empty');
      const activeTab =
        (manifest.activeEntryId ? tabs.find((t) => t.entryId === manifest.activeEntryId) : null) ??
        tabs[tabs.length - 1];
      mockActiveDocToken = activeTab.docToken;
      mockBackendSessionId = nextSessionId;
      return {
        sessionOwned: true,
        restoreStatus: 'restored',
        forcedSafeSourceMode,
        tabs,
        activeEntryId: activeTab.entryId,
        downgradedMissingFiles,
      };
    } catch {
      return makeEmpty(false, 'corrupt');
    }
  },

  async markSessionCleanBoot(): Promise<void> {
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
    _expectedDocToken: string,
    expectedMtimeMs: number,
    fallbackPath: string | null,
  ): Promise<ExternalCheckResult> {
    if (!fallbackPath) {
      return { exists: false, changed: false, currentMtimeMs: null, checkFailed: false };
    }
    const rec = mockFiles.get(fallbackPath);
    if (!rec) return { exists: false, changed: true, currentMtimeMs: null, checkFailed: false };
    return {
      exists: true,
      changed: rec.mtimeMs !== expectedMtimeMs,
      currentMtimeMs: rec.mtimeMs,
      checkFailed: false,
    };
  },

  async saveDocumentAtomic(args: SaveDocumentArgs): Promise<SaveResultPayload> {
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
    if (isInPlace) {
      if (!args.forceOverwrite && args.expectedMtimeMs !== undefined && args.expectedMtimeMs !== null) {
        const existing = mockFiles.get(targetPath);
        if (!existing) {
          throw new Error('CONFLICT_DELETED:目标文件已被外部删除或移动');
        }
        if (existing.mtimeMs !== args.expectedMtimeMs) {
          throw new Error('CONFLICT_MODIFIED:文件已被外部程序修改');
        }
      }
    } else {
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
    _expectedDocToken: string,
    fileExt: string,
    bytesBase64: string,
  ): Promise<string> {
    const cleanExt = fileExt.replace(/^\./, '') || 'png';
    const relPath = `./assets/img-mock-${mockAssetCounter++}.${cleanExt}`;
    mockAssetMap.set(relPath, `data:image/${cleanExt};base64,${bytesBase64}`);
    return relPath;
  },

  async listWorkspaceDir(dirPath: string): Promise<DirEntryItem[]> {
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

  async pickSearchFolder(initialDir: string | null): Promise<string | null> {
    if (mockPickedSearchFolder !== null) {
      return mockPickedSearchFolder;
    }
    return initialDir || mockLastWorkspaceDir || '/workspace';
  },

  async clearSearchFolder(): Promise<void> {},

  async searchInFolder(args: GlobalSearchArgs): Promise<GlobalSearchResponse> {
    if (args.searchId !== 0 && mockLastCancelledSearchId === args.searchId) {
      return {
        searchId: args.searchId,
        cancelled: true,
        targetDir: args.targetDir,
        groups: [],
        totalMatches: 0,
        scannedFiles: 0,
        truncated: false,
      };
    }
    mockActiveSearchId = args.searchId;
    if (!args.query) {
      return {
        searchId: args.searchId,
        cancelled: false,
        targetDir: args.targetDir,
        groups: [],
        totalMatches: 0,
        scannedFiles: 0,
        truncated: false,
      };
    }
    const excluded = new Set((args.excludePaths ?? []).map((p) => p.replace(/\\/g, '/')));
    const targetNorm = args.targetDir.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
    const candidates: Array<{ path: string; relativePath: string; fileName: string; content: string }> = [];
    for (const [p, rec] of mockFiles.entries()) {
      const rel = getRelativePathUnderDir(targetNorm, p);
      if (!rel) continue;
      if (!/\.(md|markdown|mdown|txt)$/i.test(p)) continue;
      if (rel.split('/').some((seg) => seg.startsWith('.') || seg === 'node_modules' || seg === 'target')) {
        continue;
      }
      const fileName = rel.split('/').pop() ?? rel;
      if (!matchesGlobFilters(rel, fileName, args.includeGlob, args.excludeGlob)) continue;
      if (excluded.has(p.replace(/\\/g, '/'))) continue;
      candidates.push({ path: p, relativePath: rel, fileName, content: rec.content });
    }
    candidates.sort((a, b) => a.relativePath.toLowerCase().localeCompare(b.relativePath.toLowerCase()));

    const groups: GlobalSearchFileGroup[] = [];
    let totalMatches = 0;
    let scannedFiles = 0;
    let truncated = false;
    for (const item of candidates) {
      if (mockActiveSearchId !== args.searchId || mockLastCancelledSearchId === args.searchId) {
        return {
          searchId: args.searchId,
          cancelled: true,
          targetDir: args.targetDir,
          groups: [],
          totalMatches: 0,
          scannedFiles: 0,
          truncated: false,
        };
      }
      scannedFiles++;
      const { matches, truncatedInFile } = searchTextLines(
        item.content,
        args.query,
        args.caseSensitive,
        args.wholeWord,
      );
      if (matches.length === 0) continue;
      if (truncatedInFile) truncated = true;
      const remaining = 2_000 - totalMatches;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      if (matches.length > remaining) {
        groups.push({
          path: item.path,
          relativePath: item.relativePath,
          fileName: item.fileName,
          matches: matches.slice(0, remaining),
          truncatedInFile: true,
        });
        totalMatches += remaining;
        truncated = true;
        break;
      }
      groups.push({
        path: item.path,
        relativePath: item.relativePath,
        fileName: item.fileName,
        matches,
        truncatedInFile,
      });
      totalMatches += matches.length;
    }
    return {
      searchId: args.searchId,
      cancelled: false,
      targetDir: args.targetDir,
      groups,
      totalMatches,
      scannedFiles,
      truncated,
    };
  },

  async cancelGlobalSearch(searchId: number): Promise<void> {
    if (searchId !== 0) {
      mockLastCancelledSearchId = searchId;
    }
    if (searchId === 0 || mockActiveSearchId === searchId) {
      mockActiveSearchId = 0;
    }
  },

  async resolveExportImagesBase64(relPaths: string[]): Promise<Record<string, string>> {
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
  },

  async clearRecentFiles(): Promise<string[]> {
    mockRecentFiles = [];
    return [];
  },

  async listCustomThemes(): Promise<CustomThemeItem[]> {
    return Array.from(mockCustomThemes.keys()).map((fileName) => ({
      id: `custom:${fileName}`,
      label: fileName.replace(/\.css$/i, ''),
      fileName,
    }));
  },

  async readCustomThemeCss(fileName: string): Promise<string> {
    const raw = mockCustomThemes.get(fileName);
    if (raw === undefined) throw new Error('自定义主题文件不存在');
    return sanitizeCustomCssStrict(raw);
  },

  async getThemesFolderPath(): Promise<string> {
    return '~/.config/app.typeveil.desktop/themes';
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
  },

  async cancelClosePrompt(): Promise<void> {
    mockWindowClosePending = false;
  },

  async confirmForceClose(_quitWholeApp: boolean): Promise<void> {
    mockWindowClosePending = false;
    mockForceClosedCount += 1;
    (window as unknown as { __TYPEVEIL_MOCK_FORCE_CLOSED__?: number }).__TYPEVEIL_MOCK_FORCE_CLOSED__ =
      mockForceClosedCount;
  },

  async onMenuAction(handler: (actionId: string) => void): Promise<UnlistenFn> {
    mockMenuListeners.add(handler);
    return () => {
      mockMenuListeners.delete(handler);
    };
  },

  async onCloseCheckRequest(
    handler: (payload: CloseCheckEventPayload) => void,
  ): Promise<UnlistenFn> {
    mockCloseCheckListeners.add(handler);
    return () => {
      mockCloseCheckListeners.delete(handler);
    };
  },

  async onShowCloseConfirm(handler: (quitWholeApp: boolean) => void): Promise<UnlistenFn> {
    mockShowCloseConfirmListeners.add(handler);
    return () => {
      mockShowCloseConfirmListeners.delete(handler);
    };
  },

  async onNativeFileDrop(handler: (payload: NativeFileDropPayload) => void): Promise<UnlistenFn> {
    mockNativeDropListeners.add(handler);
    return () => {
      mockNativeDropListeners.delete(handler);
    };
  },

  async openDroppedDocument(
    batchId: number,
    path: string,
    nextSessionId: number,
  ): Promise<DocumentPayload> {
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
    _expectedDocToken: string,
    imagePath: string,
  ): Promise<string> {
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
    mockDroppedBatches.delete(batchId);
  },

  async getLicenseStatus(): Promise<LicenseStatusPayload> {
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
    if (mockUpdateCheckError) {
      throw new Error(mockUpdateCheckError);
    }
    return { ...mockUpdateState };
  },

  async installAppUpdate(expectedVersion: string): Promise<void> {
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
    mockUpdateProgressListeners.add(handler);
    return () => {
      mockUpdateProgressListeners.delete(handler);
    };
  },

  async windowClose(): Promise<void> {
    mockWindowClosePending = true;
    const handshakeId = mockHandshakeCounter++;
    for (const fn of mockCloseCheckListeners) fn({ handshakeId, quitWholeApp: false });
  },
};
