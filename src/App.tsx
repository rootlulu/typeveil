import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  type CustomThemeItem,
  desktopApi,
  isMacPlatform,
  isTauriRuntime,
  type LicenseStatusPayload,
  MAX_SINGLE_DRAFT_BYTES,
  MAX_TOTAL_DRAFT_BYTES,
  type NativeFileDropPayload,
  type PersistSessionTabInput,
  type UserPreferences,
} from './bridge/tauri-api';
import { AppDialogModal, type AppDialogRequest } from './components/AppDialogModal';
import { CloseConfirmModal } from './components/CloseConfirmModal';
import { ContextMenu } from './components/ContextMenu';
import { FindReplaceBar } from './components/FindReplaceBar';
import { FolderDrawer } from './components/FolderDrawer';
import type { GlobalSearchMatchSelection } from './components/GlobalSearchPane';
import { LicenseModal } from './components/LicenseModal';
import { ESCAPE_PRIORITY, useEscapeLayer } from './components/modal-layer';
import { OpenTabsBar } from './components/OpenTabsBar';
import { ShortcutsModal } from './components/ShortcutsModal';
import { Sidebar } from './components/Sidebar';
import { StatusBar } from './components/StatusBar';
import { TitleBar } from './components/TitleBar';
import { UpdateModal } from './components/UpdateModal';
import { EditorWorkspace, type EditorWorkspaceHandle } from './editor/EditorWorkspace';
import { getRelativePathUnderDir } from './editor/global-search-utils';
import type { SearchQuerySpec } from './editor/search-highlight';
import { useAppUpdater } from './hooks/useAppUpdater';
import {
  BUILTIN_THEMES,
  type BuiltinThemeName,
  DocSessionStore,
  getDisplayFileName,
  getTabDisplayLabel,
  isSessionDiskStateSynced,
  normalizeFsPathForMatch,
  type OpenDocTab,
  type ThemeId,
} from './store/doc-session';
import { buildExportStylesheetText } from './styles/export-styles';

const INITIAL_WELCOME_MD = `# Typeveil

安静、纯粹、低内存的跨平台 Markdown 写作空间。

## 快速上手

- **顶部标签栏**实时展示所有已打开文档（支持 \`Ctrl+W\` 关闭、\`Ctrl+Tab\` 秒切），**左侧边栏**常驻展示文档大纲，**右侧文件夹面板**管理本地目录树。
- 按 \`Ctrl + /\`（macOS 为 \`Cmd + /\`）在**所见即所得**与**源代码**间无缝切换。
- 支持标准 GFM 语法、点击切换任务复选框、代码块一键复制、KaTeX 公式 $E = mc^2$ 与可视化表格。

> [!TIP]
> 按 \`F1\` 或点击右下角 \`?\` 可随时查看完整快捷键速查表。

- [x] 顶部多文件标签栏与左侧常驻大纲
- [ ] 点击此复选框体验直接勾选

| 平台 | 原生渲染内核 | 目标常驻内存 |
| :--- | :--- | :--- |
| macOS | WKWebView | 35–70 MB |
| Windows | WebView2 | 40–75 MB |

\`\`\`typescript
export function createNote(title: string): string {
  return \`# \${title}\\n\`;
}
\`\`\`
`;

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = String(reader.result || '');
      const commaIdx = res.indexOf(',');
      resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
    };
    reader.onerror = () => reject(new Error('读取剪贴板图片失败'));
    reader.readAsDataURL(file);
  });
}

const utf8Encoder = new TextEncoder();

function computeSessionStructureSig(
  tabs: ReadonlyArray<{
    tabId: string;
    entryId: string;
    docToken: string | null;
    mode: 'rich' | 'source';
  }>,
  activeTabId: string,
): string {
  const activeEntryId = tabs.find((t) => t.tabId === activeTabId)?.entryId ?? '';
  return `${tabs.map((t) => `${t.entryId}:${t.docToken ?? ''}:${t.mode}`).join('\0')}\n${activeEntryId}`;
}

export function App() {
  const store = useMemo(
    () => new DocSessionStore(isTauriRuntime() ? '' : INITIAL_WELCOME_MD, 'github'),
    [],
  );

  const state = useSyncExternalStore(store.subscribe, store.getState);
  const editorRef = useRef<EditorWorkspaceHandle | null>(null);
  const editorInputSeqRef = useRef(0);
  const saveChainRef = useRef<Promise<boolean>>(Promise.resolve(false));
  const tabOpChainRef = useRef<Promise<void>>(Promise.resolve());
  const prefsHydratedRef = useRef(false);

  const enqueueTabOp = useCallback(<T,>(task: () => Promise<T>): Promise<T> => {
    const run = tabOpChainRef.current.then(task, task);
    tabOpChainRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }, []);
  const startupInitRef = useRef<
    Promise<[PromiseSettledResult<UserPreferences>, PromiseSettledResult<CustomThemeItem[]>]> | null
  >(null);
  const docSessionKeyRef = useRef(1);
  const [docSessionKey, setDocSessionKeyState] = useState(1);
  const setDocSessionKey = useCallback((updater: number | ((prev: number) => number)) => {
    const next = typeof updater === 'function' ? updater(docSessionKeyRef.current) : updater;
    docSessionKeyRef.current = next;
    setDocSessionKeyState(next);
  }, []);

  const [findOpen, setFindOpen] = useState(false);
  const [showReplace, setShowReplace] = useState(false);
  const [findFocusSeq, setFindFocusSeq] = useState(0);
  const [findQuery, setFindQuery] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [activeMatchIndex, setActiveMatchIndex] = useState(0);
  const [totalMatches, setTotalMatches] = useState(0);
  const [drawerTab, setDrawerTab] = useState<'files' | 'search'>('files');
  const [customSearchDir, setCustomSearchDir] = useState<string | null>(null);
  const customSearchDirRef = useRef<string | null>(null);
  customSearchDirRef.current = customSearchDir;
  const [globalSearchQuery, setGlobalSearchQuery] = useState('');
  const [globalSearchFocusSeq, setGlobalSearchFocusSeq] = useState(0);
  const [hasGlobalJumpHighlight, setHasGlobalJumpHighlight] = useState(false);
  const globalJumpSeqRef = useRef(0);
  const pickingSearchFolderRef = useRef(false);

  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const shortcutsOpenRef = useRef(false);
  shortcutsOpenRef.current = shortcutsOpen;
  const [licenseStatus, setLicenseStatus] = useState<LicenseStatusPayload | null>(null);
  const [licenseModalOpen, setLicenseModalOpen] = useState(false);
  const licenseModalOpenRef = useRef(false);
  licenseModalOpenRef.current = licenseModalOpen;
  const [prefsLoaded, setPrefsLoaded] = useState(false);
  const [externalListenerReady, setExternalListenerReady] = useState(false);
  const startupRestoredRef = useRef(false);
  const [sessionRestored, setSessionRestored] = useState(false);
  const sessionPersistChainRef = useRef<
    Promise<{ ok: boolean; allDirtyPersisted: boolean }>
  >(Promise.resolve({ ok: true, allDirtyPersisted: true }));
  const lastPersistedSessionSigRef = useRef<string | null>(null);
  const persistedDraftsRef = useRef<
    Map<string, { draftId: string; revision: number; byteLen: number }>
  >(new Map());
  const notifiedOverQuotaRevRef = useRef<Map<string, number>>(new Map());
  const sessionOwnedRef = useRef(true);
  const draftDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const draftMaxWaitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const persistedFolderOpenRef = useRef(false);
  const [folderRefreshSeq, setFolderRefreshSeq] = useState(0);
  const [closeConfirm, setCloseConfirm] = useState<{
    open: boolean;
    quitWholeApp: boolean;
    saving: boolean;
  }>({ open: false, quitWholeApp: false, saving: false });
  const closeConfirmOpenRef = useRef(false);
  closeConfirmOpenRef.current = closeConfirm.open;
  const closeSavingRef = useRef(false);
  const wheelZoomSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const syncDirtyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSyncedDirtyKeyRef = useRef<string>('');
  const printSeqRef = useRef(0);
  const printCleanupRef = useRef<(() => void) | null>(null);
  const [activeDialog, setActiveDialog] = useState<AppDialogRequest | null>(null);
  const activeDialogRef = useRef<{
    request: AppDialogRequest;
    resolve: (confirmed: boolean) => void;
  } | null>(null);
  const dialogQueueRef = useRef<
    Array<{ request: AppDialogRequest; resolve: (confirmed: boolean) => void }>
  >([]);

  const openDialog = useCallback((request: AppDialogRequest): Promise<boolean> => {
    return new Promise<boolean>((resolve) => {
      const entry = { request, resolve };
      if (activeDialogRef.current === null) {
        activeDialogRef.current = entry;
        setActiveDialog(request);
      } else {
        dialogQueueRef.current.push(entry);
      }
    });
  }, []);

  const resolveActiveDialog = useCallback((confirmed: boolean) => {
    const cur = activeDialogRef.current;
    if (!cur) return;
    const next = dialogQueueRef.current.shift() ?? null;
    activeDialogRef.current = next;
    setActiveDialog(next ? next.request : null);
    cur.resolve(confirmed);
  }, []);

  const showConfirm = useCallback(
    (
      message: string,
      opts?: { title?: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean },
    ): Promise<boolean> =>
      openDialog({
        kind: 'confirm',
        title: opts?.title ?? '请确认',
        message,
        confirmLabel: opts?.confirmLabel,
        cancelLabel: opts?.cancelLabel,
        danger: opts?.danger,
      }),
    [openDialog],
  );

  const showAlert = useCallback(
    (message: string, title = '提示'): Promise<void> =>
      openDialog({ kind: 'alert', title, message }).then(() => undefined),
    [openDialog],
  );
  const [dragHovering, setDragHovering] = useState(false);
  const closingTabIdsRef = useRef<Set<string>>(new Set());
  const closeHandshakeActiveRef = useRef(false);
  const pendingExternalOpenRef = useRef(false);
  const externalCheckInFlightRef = useRef(false);
  const dismissedExternalMtimeRef = useRef<Map<string, number>>(new Map());
  const licenseLocked = Boolean(licenseStatus && !licenseStatus.allowed);
  const licenseLockedRef = useRef(licenseLocked);
  licenseLockedRef.current = licenseLocked;
  const licenseAllowedRef = useRef(Boolean(licenseStatus?.allowed));
  licenseAllowedRef.current = Boolean(licenseStatus?.allowed);
  const [ctxMenu, setCtxMenu] = useState<{ open: boolean; x: number; y: number; inTable: boolean }>({
    open: false,
    x: 0,
    y: 0,
    inTable: false,
  });

  const [printStagingHtml, setPrintStagingHtml] = useState<string | null>(null);

  const activeTabObj = store.getTabById(state.activeTabId) ?? state.tabs[0];
  const fileName = getTabDisplayLabel(activeTabObj, state.tabs);

  const activeSearchSpec: SearchQuerySpec | null = useMemo(
    () => (findOpen ? { query: findQuery, caseSensitive, activeIndex: activeMatchIndex } : null),
    [findOpen, findQuery, caseSensitive, activeMatchIndex],
  );

  const persistUiPrefsNow = useCallback(() => {
    if (!prefsHydratedRef.current) return;
    const snap = store.getState();
    void desktopApi.persistUiPreferences({
      sidebarOpen: snap.sidebarOpen,
      sidebarWidth: snap.sidebarWidth,
      folderPanelOpen: snap.folderPanelOpen,
      folderPanelWidth: snap.folderPanelWidth,
      autoSave: snap.autoSave,
      zoomPercent: snap.zoomPercent,
    });
  }, [store]);

  const sessionStructureSig = useMemo(
    () => computeSessionStructureSig(state.tabs, state.activeTabId),
    [state.activeTabId, state.tabs],
  );

  const clearScheduledSessionTimers = useCallback(() => {
    if (draftDebounceTimerRef.current !== null) {
      clearTimeout(draftDebounceTimerRef.current);
      draftDebounceTimerRef.current = null;
    }
    if (draftMaxWaitTimerRef.current !== null) {
      clearTimeout(draftMaxWaitTimerRef.current);
      draftMaxWaitTimerRef.current = null;
    }
    if (viewDebounceTimerRef.current !== null) {
      clearTimeout(viewDebounceTimerRef.current);
      viewDebounceTimerRef.current = null;
    }
  }, []);

  const notifyOverQuotaOnce = useCallback(
    (entryId: string, revision: number) => {
      if (notifiedOverQuotaRevRef.current.get(entryId) === revision) return;
      notifiedOverQuotaRevRef.current.set(entryId, revision);
      store.setStatusNotice('当前未保存修改超出草稿缓存上限（8MB/32MB），退出前请手动保存');
    },
    [store],
  );

  const flushSessionNow = useCallback(
    (opts?: {
      forClose?: boolean;
      discardAllDirty?: boolean;
      strict?: boolean;
      allowDuringLock?: boolean;
    }): Promise<{ ok: boolean; allDirtyPersisted: boolean }> => {
      if (opts?.forClose || opts?.discardAllDirty) {
        clearScheduledSessionTimers();
      }

      const executeAttempt = async (
        forceUpsertEntries?: Set<string>,
      ): Promise<{
        ok: boolean;
        allDirtyPersisted: boolean;
        missingEntryIds: string[];
      }> => {
        const preSnap = store.getState();
        if (!licenseAllowedRef.current && !opts?.allowDuringLock) {
          return { ok: false, allDirtyPersisted: !preSnap.anyDirty, missingEntryIds: [] };
        }
        // Protect persisted disk session until startup restore completes cleanly.
        if (!startupRestoredRef.current) {
          return {
            ok: !preSnap.anyDirty,
            allDirtyPersisted: !preSnap.anyDirty,
            missingEntryIds: [],
          };
        }
        if (!sessionOwnedRef.current) {
          return {
            ok: false,
            allDirtyPersisted: !preSnap.anyDirty,
            missingEntryIds: [],
          };
        }

        editorRef.current?.captureViewState();
        const snap = store.getState();
        const activeTab = store.getTabById(snap.activeTabId) ?? snap.tabs[0];
        const activeEntryId = activeTab?.entryId ?? null;

        // Allocate 32 MiB total draft quota with Active tab prioritized first, then tab order.
        const order = snap.tabs
          .map((_, idx) => idx)
          .sort((a, b) => {
            const aAct = snap.tabs[a].entryId === activeEntryId ? 0 : 1;
            const bAct = snap.tabs[b].entryId === activeEntryId ? 0 : 1;
            return aAct - bAct || a - b;
          });

        let usedTotalBytes = 0;
        const plannedByteLengths = new Map<string, number>();
        const actionsByIndex = new Map<
          number,
          { isDirty: boolean; action: PersistSessionTabInput['draftAction']; omitTab?: boolean }
        >();

        for (const idx of order) {
          const tab = snap.tabs[idx];
          if (opts?.discardAllDirty && tab.isDirty) {
            if (!tab.path || !tab.docToken) {
              actionsByIndex.set(idx, {
                isDirty: false,
                action: { op: 'clean' },
                omitTab: true,
              });
            } else {
              actionsByIndex.set(idx, {
                isDirty: false,
                action: { op: 'clean' },
              });
            }
            continue;
          }

          const hasCommittedDirty =
            tab.currentMarkdown !== tab.rawBaseline || Boolean(tab.orphanFileName);
          if (!opts?.forClose ? !hasCommittedDirty : !tab.isDirty) {
            actionsByIndex.set(idx, {
              isDirty: false,
              action: { op: 'clean' },
              omitTab: !tab.path && !tab.docToken,
            });
            continue;
          }

          const persisted = persistedDraftsRef.current.get(tab.entryId);
          const canKeep =
            Boolean(persisted) &&
            persisted!.revision === tab.revision &&
            !forceUpsertEntries?.has(tab.entryId);

          if (canKeep && persisted) {
            if (
              persisted.byteLen <= MAX_SINGLE_DRAFT_BYTES &&
              usedTotalBytes + persisted.byteLen <= MAX_TOTAL_DRAFT_BYTES
            ) {
              usedTotalBytes += persisted.byteLen;
              plannedByteLengths.set(tab.entryId, persisted.byteLen);
              actionsByIndex.set(idx, {
                isDirty: true,
                action: {
                  op: 'keep',
                  expectedDraftId: persisted.draftId,
                  revision: persisted.revision,
                },
              });
            } else {
              if (!opts?.forClose) notifyOverQuotaOnce(tab.entryId, tab.revision);
              actionsByIndex.set(idx, {
                isDirty: true,
                action: { op: 'dropOverQuotaOrDiscarded' },
              });
            }
            continue;
          }

          // Fast O(1) UTF-16 code unit lower-bound check before allocating UTF-8 buffer.
          if (tab.currentMarkdown.length > MAX_SINGLE_DRAFT_BYTES) {
            if (!opts?.forClose) notifyOverQuotaOnce(tab.entryId, tab.revision);
            actionsByIndex.set(idx, {
              isDirty: true,
              action: { op: 'dropOverQuotaOrDiscarded' },
            });
            continue;
          }

          const byteLen = utf8Encoder.encode(tab.currentMarkdown).length;
          if (
            byteLen > MAX_SINGLE_DRAFT_BYTES ||
            usedTotalBytes + byteLen > MAX_TOTAL_DRAFT_BYTES
          ) {
            if (!opts?.forClose) notifyOverQuotaOnce(tab.entryId, tab.revision);
            actionsByIndex.set(idx, {
              isDirty: true,
              action: { op: 'dropOverQuotaOrDiscarded' },
            });
            continue;
          }

          usedTotalBytes += byteLen;
          plannedByteLengths.set(tab.entryId, byteLen);
          actionsByIndex.set(idx, {
            isDirty: true,
            action: {
              op: 'upsert',
              revision: tab.revision,
              content: tab.currentMarkdown,
            },
          });
        }

        const entries: PersistSessionTabInput[] = [];
        for (let idx = 0; idx < snap.tabs.length; idx++) {
          const tab = snap.tabs[idx];
          const plan = actionsByIndex.get(idx);
          if (!plan || plan.omitTab) continue;
          const view = tab.viewState;
          entries.push({
            entryId: tab.entryId,
            docToken: tab.docToken,
            untitledIndex: tab.untitledIndex,
            orphanFileName: tab.orphanFileName,
            isDirty: plan.isDirty,
            baseMtimeMs: tab.mtimeMs,
            eol: tab.eol,
            hasBom: tab.hasBom,
            view: {
              mode: tab.mode,
              cursorLine: Math.max(1, view.cursorLine || tab.anchorLine || 1),
              cursorCol: Math.max(0, view.cursorCol || 0),
              pmPos: view.pmPos,
              scrollTop: Math.max(0, view.scrollTop >= 0 ? view.scrollTop : 0),
              scrollRatio: Math.min(1, Math.max(0, view.scrollRatio || 0)),
            },
            draftAction: plan.action,
          });
        }

        const persistedActiveId =
          activeEntryId && entries.some((e) => e.entryId === activeEntryId)
            ? activeEntryId
            : entries.length > 0
              ? entries[entries.length - 1].entryId
              : null;

        const res = await desktopApi.persistSession(entries, persistedActiveId);
        sessionOwnedRef.current = res.sessionOwned;
        if (res.sessionOwned) {
          const nextWatermarks = new Map<
            string,
            { draftId: string; revision: number; byteLen: number }
          >();
          for (const ack of res.persistedDrafts) {
            const prevLen = persistedDraftsRef.current.get(ack.entryId)?.byteLen ?? 0;
            nextWatermarks.set(ack.entryId, {
              draftId: ack.draftId,
              revision: ack.revision,
              byteLen: plannedByteLengths.get(ack.entryId) ?? prevLen,
            });
          }
          persistedDraftsRef.current = nextWatermarks;
          lastPersistedSessionSigRef.current = computeSessionStructureSig(
            snap.tabs,
            snap.activeTabId,
          );
          if (!opts?.forClose && res.overQuotaEntryIds.length > 0) {
            for (const eid of res.overQuotaEntryIds) {
              const t = snap.tabs.find((x) => x.entryId === eid);
              if (t) notifyOverQuotaOnce(eid, t.revision);
            }
          }
        }

        return {
          ok: res.sessionOwned,
          allDirtyPersisted: res.sessionOwned && res.allDirtyPersisted,
          missingEntryIds: res.missingEntryIds,
        };
      };

      const run = async (): Promise<{ ok: boolean; allDirtyPersisted: boolean }> => {
        try {
          let attempt = await executeAttempt();
          if (attempt.ok && attempt.missingEntryIds.length > 0 && !opts?.discardAllDirty) {
            attempt = await executeAttempt(new Set(attempt.missingEntryIds));
          }
          return { ok: attempt.ok, allDirtyPersisted: attempt.allDirtyPersisted };
        } catch (err) {
          lastPersistedSessionSigRef.current = null;
          console.error('[App] persist session failed:', err);
          if (opts?.strict) {
            throw err;
          }
          return { ok: false, allDirtyPersisted: !store.getState().anyDirty };
        }
      };

      const next = sessionPersistChainRef.current.then(run, run);
      sessionPersistChainRef.current = next.catch(() => ({
        ok: false,
        allDirtyPersisted: false,
      }));
      return next;
    },
    [clearScheduledSessionTimers, notifyOverQuotaOnce, store],
  );

  const scheduleDraftBackup = useCallback(() => {
    if (!startupRestoredRef.current || !licenseAllowedRef.current) return;
    if (draftDebounceTimerRef.current !== null) {
      clearTimeout(draftDebounceTimerRef.current);
    }
    draftDebounceTimerRef.current = setTimeout(() => {
      draftDebounceTimerRef.current = null;
      if (draftMaxWaitTimerRef.current !== null) {
        clearTimeout(draftMaxWaitTimerRef.current);
        draftMaxWaitTimerRef.current = null;
      }
      void flushSessionNow();
    }, 1500);

    if (draftMaxWaitTimerRef.current === null) {
      draftMaxWaitTimerRef.current = setTimeout(() => {
        draftMaxWaitTimerRef.current = null;
        if (draftDebounceTimerRef.current !== null) {
          clearTimeout(draftDebounceTimerRef.current);
          draftDebounceTimerRef.current = null;
        }
        void flushSessionNow();
      }, 5000);
    }
  }, [flushSessionNow]);

  const scheduleViewStateSync = useCallback(() => {
    if (!startupRestoredRef.current || !licenseAllowedRef.current) return;
    if (viewDebounceTimerRef.current !== null) {
      clearTimeout(viewDebounceTimerRef.current);
    }
    viewDebounceTimerRef.current = setTimeout(() => {
      viewDebounceTimerRef.current = null;
      void flushSessionNow();
    }, 2000);
  }, [flushSessionNow]);

  useEffect(() => {
    return () => {
      clearScheduledSessionTimers();
    };
  }, [clearScheduledSessionTimers]);

  useEffect(() => {
    let cancelled = false;
    void desktopApi
      .getLicenseStatus()
      .then((status) => {
        if (!cancelled) setLicenseStatus(status);
      })
      .catch((err) => {
        if (!cancelled) {
          setLicenseStatus({
            status: 'expired',
            allowed: false,
            machineCode: 'UNKNOWN',
            trialDaysLeft: 0,
            licenseId: null,
            expireDate: null,
            reason: err instanceof Error ? err.message : '授权校验异常，请联系卖家',
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (!startupInitRef.current) {
      startupInitRef.current = Promise.allSettled([
        desktopApi.loadUserPreferences(),
        desktopApi.listCustomThemes(),
      ]);
    }
    void startupInitRef.current.then(([prefsRes, themesRes]) => {
      if (cancelled) return;
      const customList = themesRes.status === 'fulfilled' ? themesRes.value : [];
      store.setCustomThemes(customList);
      if (prefsRes.status === 'fulfilled') {
        const prefs = prefsRes.value;
        store.setRecentFiles(prefs.recentFiles || []);
        persistedFolderOpenRef.current = Boolean(prefs.folderPanelOpen);
        store.hydrateUiPreferences({
          sidebarOpen: prefs.sidebarOpen,
          sidebarWidth: prefs.sidebarWidth,
          // Keep drawer closed until workspace restore succeeds; preserve user width immediately.
          folderPanelOpen: false,
          folderPanelWidth: prefs.folderPanelWidth,
          autoSave: prefs.autoSave,
          zoomPercent: prefs.zoomPercent,
        });
        if (prefs.theme) {
          const isBuiltin = BUILTIN_THEMES.some((t) => t.id === prefs.theme);
          const isValidCustom = customList.some((c) => c.id === prefs.theme);
          if (isBuiltin || isValidCustom) {
            store.setTheme(prefs.theme as ThemeId);
          }
        }
      }
      prefsHydratedRef.current = true;
      setPrefsLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [store]);

  useEffect(() => {
    const px = ((16 * state.zoomPercent) / 100).toFixed(2);
    document.documentElement.style.setProperty('--editor-font-size', `${px}px`);
  }, [state.zoomPercent]);

  useEffect(() => {
    let cancelled = false;
    const customStyleId = 'typeveil-custom-theme-style';
    let styleEl = document.getElementById(customStyleId) as HTMLStyleElement | null;

    if (state.theme.startsWith('custom:')) {
      document.documentElement.setAttribute('data-theme', 'github');
      const cssFileName = state.theme.slice('custom:'.length);
      void desktopApi
        .readCustomThemeCss(cssFileName)
        .then((safeCss) => {
          if (cancelled) return;
          if (!styleEl) {
            styleEl = document.createElement('style');
            styleEl.id = customStyleId;
            styleEl.media = 'screen';
            document.head.appendChild(styleEl);
          }
          styleEl.textContent = safeCss;
        })
        .catch(() => {
          if (!cancelled) {
            store.setTheme('github');
          }
        });
    } else {
      document.documentElement.setAttribute('data-theme', state.theme);
      styleEl?.remove();
    }

    return () => {
      cancelled = true;
    };
  }, [state.theme, store]);

  const applyAndPersistUserTheme = useCallback(
    (nextTheme: ThemeId) => {
      store.setTheme(nextTheme);
      void desktopApi.persistThemePreference(nextTheme);
    },
    [store],
  );

  // Sync window title & ANY open tab's dirty status with native close guard!
  // Immediate on session/dirty/title change; throttled on pure revision bumps while typing.
  useEffect(() => {
    const prefix = state.isDirty ? '● ' : '';
    const title = `${prefix}${fileName} — Typeveil`;
    const immediateKey = `${state.sessionId}:${state.anyDirty ? 1 : 0}:${state.isDirty ? 1 : 0}:${title}`;
    const send = () => {
      const snap = store.getState();
      const curPrefix = snap.isDirty ? '● ' : '';
      const curTab = snap.tabs.find((t) => t.tabId === snap.activeTabId) ?? snap.tabs[0];
      const curFileName = curTab ? getTabDisplayLabel(curTab, snap.tabs) : 'Untitled.md';
      void desktopApi.syncDirtyState({
        sessionId: snap.sessionId,
        revision: snap.revision,
        savedRevision: snap.savedRevision,
        isDirty: snap.anyDirty,
        title: `${curPrefix}${curFileName} — Typeveil`,
      });
    };
    if (immediateKey !== lastSyncedDirtyKeyRef.current) {
      lastSyncedDirtyKeyRef.current = immediateKey;
      if (syncDirtyTimerRef.current !== null) {
        clearTimeout(syncDirtyTimerRef.current);
        syncDirtyTimerRef.current = null;
      }
      void desktopApi.syncDirtyState({
        sessionId: state.sessionId,
        revision: state.revision,
        savedRevision: state.savedRevision,
        isDirty: state.anyDirty,
        title,
      });
      return;
    }
    if (syncDirtyTimerRef.current === null) {
      syncDirtyTimerRef.current = setTimeout(() => {
        syncDirtyTimerRef.current = null;
        send();
      }, 400);
    }
  }, [fileName, state.anyDirty, state.isDirty, state.revision, state.savedRevision, state.sessionId, store]);

  useEffect(() => {
    return () => {
      if (syncDirtyTimerRef.current !== null) {
        clearTimeout(syncDirtyTimerRef.current);
        syncDirtyTimerRef.current = null;
      }
      if (wheelZoomSaveTimerRef.current !== null) {
        clearTimeout(wheelZoomSaveTimerRef.current);
        wheelZoomSaveTimerRef.current = null;
      }
      printCleanupRef.current?.();
      printCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!findOpen || !editorRef.current) return;
    const res = editorRef.current.applySearch(
      { query: findQuery, caseSensitive, activeIndex: activeMatchIndex },
      false,
    );
    setTotalMatches(res.total);
    if (res.activeIndex !== activeMatchIndex) {
      setActiveMatchIndex(res.activeIndex);
    }
  }, [findOpen, findQuery, caseSensitive, activeMatchIndex]);

  const closeFindBar = useCallback(() => {
    setFindOpen(false);
    editorRef.current?.applySearch({ query: '', caseSensitive: false, activeIndex: 0 }, false);
    editorRef.current?.focusActiveEditor();
  }, []);

  const openFindBar = useCallback((withReplace: boolean) => {
    const selected = editorRef.current?.getSelectedSingleLineText() || '';
    if (selected) {
      setFindQuery(selected);
      setActiveMatchIndex(0);
    }
    setShowReplace(withReplace);
    setFindOpen(true);
    setFindFocusSeq((n) => n + 1);
  }, []);

  const handleClearGlobalJumpHighlight = useCallback(() => {
    editorRef.current?.clearJumpHighlight();
    setHasGlobalJumpHighlight(false);
  }, []);

  useEscapeLayer(
    hasGlobalJumpHighlight,
    ESCAPE_PRIORITY.GLOBAL_JUMP_HIGHLIGHT,
    handleClearGlobalJumpHighlight,
  );

  const openGlobalSearch = useCallback(
    (targetDir?: string | null) => {
      const wsDir = store.getState().workspaceDir;
      if (targetDir === null) {
        setCustomSearchDir(null);
        void desktopApi.clearSearchFolder().catch(() => {});
      } else if (typeof targetDir === 'string') {
        const isWorkspaceRoot =
          Boolean(wsDir) &&
          normalizeFsPathForMatch(targetDir) === normalizeFsPathForMatch(wsDir!);
        if (isWorkspaceRoot) {
          setCustomSearchDir(null);
          void desktopApi.clearSearchFolder().catch(() => {});
        } else {
          setCustomSearchDir(targetDir);
          if (wsDir && getRelativePathUnderDir(wsDir, targetDir) !== null) {
            void desktopApi.clearSearchFolder().catch(() => {});
          }
        }
      }
      const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const inEditorViewport = Boolean(activeEl?.closest('.editor-scroll-viewport'));
      if (inEditorViewport) {
        const selected = editorRef.current?.getSelectedSingleLineText() || '';
        if (selected) {
          setGlobalSearchQuery(selected);
        }
      }
      setDrawerTab('search');
      if (!store.getState().folderPanelOpen) {
        store.setFolderPanelOpen(true);
        persistUiPrefsNow();
      }
      setGlobalSearchFocusSeq((n) => n + 1);
    },
    [persistUiPrefsNow, store],
  );

  const stepSearchMatch = useCallback(
    (delta: 1 | -1) => {
      if (!editorRef.current || !findQuery) return;
      const nextIdx = totalMatches > 0 ? (activeMatchIndex + delta + totalMatches) % totalMatches : 0;
      setActiveMatchIndex(nextIdx);
      const res = editorRef.current.applySearch(
        { query: findQuery, caseSensitive, activeIndex: nextIdx },
        true,
      );
      setTotalMatches(res.total);
    },
    [activeMatchIndex, caseSensitive, findQuery, totalMatches],
  );

  const executeReplace = useCallback(
    (all: boolean) => {
      if (!editorRef.current || !findQuery) return;
      const res = editorRef.current.replaceSearch(
        { query: findQuery, caseSensitive, activeIndex: activeMatchIndex },
        replaceText,
        all,
      );
      setTotalMatches(res.total);
      setActiveMatchIndex(res.activeIndex);
    },
    [activeMatchIndex, caseSensitive, findQuery, replaceText],
  );

  const showTransientNotice = useCallback(
    (msg: string) => {
      store.setStatusNotice(msg);
      setTimeout(() => {
        if (store.getState().statusNotice === msg) {
          store.setStatusNotice(null);
        }
      }, 2600);
    },
    [store],
  );

  const restoreBackendActiveSession = useCallback(
    async (
      targetTabId: string,
      minSessionId: number,
      unusedDocToken?: string | null,
    ): Promise<void> => {
      if (unusedDocToken && !store.hasOtherTabWithToken(unusedDocToken)) {
        await desktopApi.releaseClosedTab(unusedDocToken).catch(() => {});
      }
      const targetTab = store.getTabById(targetTabId);
      if (!targetTab) return;
      const restoreSid = Math.max(store.getState().sessionId, minSessionId) + 1;
      try {
        await desktopApi.activateOpenTab(restoreSid, targetTab.docToken);
        store.activateTab(targetTabId, undefined, restoreSid);
      } catch {
        // Keep current frontend state intact; next tab action will resync session counter.
      }
    },
    [store],
  );

  const finalizeOutgoingBeforeSwitch = useCallback(
    async (
      outgoingTabId: string,
      fallbackLine: number,
      expectedSessionId: number,
    ): Promise<{ outgoingLine: number } | null> => {
      if (editorRef.current?.isComposing()) {
        const settled = await editorRef.current.waitForImeSettled();
        if (!settled || editorRef.current?.isComposing()) {
          showTransientNotice('正在输入法组合输入，已取消切换标签以保护内容');
          return null;
        }
      }
      const snap = store.getState();
      if (snap.sessionId !== expectedSessionId || snap.activeTabId !== outgoingTabId) {
        return null;
      }
      editorRef.current?.syncNow(outgoingTabId);
      editorRef.current?.captureViewState();
      if (store.getTabById(outgoingTabId)?.hasUncommittedDraft) {
        showTransientNotice('当前内嵌编辑区含未完成或非法内容，请修正后再切换');
        return null;
      }
      return { outgoingLine: editorRef.current?.getCurrentAnchorLine() ?? fallbackLine };
    },
    [showTransientNotice, store],
  );

  const triggerOutgoingAutoSaveIfLeft = useCallback(
    (outgoingTabId: string): void => {
      const snap = store.getState();
      if (!snap.autoSave || snap.activeTabId === outgoingTabId) return;
      const outgoingTab = store.getTabById(outgoingTabId);
      if (
        !outgoingTab ||
        !outgoingTab.path ||
        !outgoingTab.docToken ||
        !outgoingTab.isDirty ||
        outgoingTab.hasUncommittedDraft ||
        closingTabIdsRef.current.has(outgoingTabId)
      ) {
        return;
      }
      void performSaveRef.current(false, true, outgoingTabId).then((saved) => {
        if (!saved && store.getTabById(outgoingTabId)?.isDirty) {
          scheduleDraftBackup();
        }
      });
    },
    [scheduleDraftBackup, store],
  );

  const activateExistingTabInQueue = useCallback(
    async (tabId: string): Promise<void> => {
      if (tabId === store.getState().activeTabId) {
        editorRef.current?.focusActiveEditor();
        return;
      }
      const { activeTabId: outgoingTabId, sessionId: sessionBefore } = store.getState();
      const prepared = await finalizeOutgoingBeforeSwitch(outgoingTabId, 1, sessionBefore);
      if (!prepared) return;
      if (tabId === store.getState().activeTabId) return;
      const target = store.getTabById(tabId);
      if (!target) return;
      const outgoingLine = prepared.outgoingLine;
      const nextSessionId = sessionBefore + 1;
      try {
        await desktopApi.activateOpenTab(nextSessionId, target.docToken);
        const finalized = await finalizeOutgoingBeforeSwitch(
          outgoingTabId,
          outgoingLine,
          sessionBefore,
        );
        if (!finalized) {
          await restoreBackendActiveSession(outgoingTabId, nextSessionId);
          return;
        }
        const activated = store.activateTab(tabId, finalized.outgoingLine, nextSessionId);
        if (activated) {
          setDocSessionKey((k) => k + 1);
          triggerOutgoingAutoSaveIfLeft(outgoingTabId);
        }
      } catch (err) {
        await showAlert(err instanceof Error ? err.message : String(err));
      }
    },
    [
      finalizeOutgoingBeforeSwitch,
      restoreBackendActiveSession,
      setDocSessionKey,
      showAlert,
      store,
      triggerOutgoingAutoSaveIfLeft,
    ],
  );

  const handleSelectTab = useCallback(
    (tabId: string): Promise<void> => enqueueTabOp(() => activateExistingTabInQueue(tabId)),
    [activateExistingTabInQueue, enqueueTabOp],
  );

  const handleCloseTab = useCallback(
    (tabId: string): Promise<void> =>
      enqueueTabOp(async () => {
        if (activeDialogRef.current !== null) return;
        const currentTabs = store.getState().tabs;
        if (tabId === store.getState().activeTabId) {
          await editorRef.current?.waitUntilSettledAndSync(tabId);
        }
        const tab = store.getTabById(tabId);
        if (!tab) return;
        // On macOS (Typora behavior), closing the sole remaining tab closes the window (keeping app alive in Dock);
        // on Windows/Linux (Option A), reset to a fresh clean Untitled-1 without closing the app.
        if (
          currentTabs.length <= 1 &&
          !tab.path &&
          !tab.isDirty &&
          tab.currentMarkdown === '' &&
          !tab.orphanFileName
        ) {
          if (isMacPlatform()) {
            void desktopApi.windowClose();
          } else {
            editorRef.current?.focusActiveEditor();
          }
          return;
        }
        const label = getTabDisplayLabel(tab, store.getState().tabs);
        let confirmedDiscard = false;
        let confirmedRev = tab.revision;
        let confirmedDraftSeq: number | null = null;
        if (tab.isDirty || tab.hasUncommittedDraft) {
          const draftSeqBeforeConfirm = tab.hasUncommittedDraft ? editorInputSeqRef.current : null;
          const ok = await showConfirm(`文档 “${label}” 有未保存修改，确定放弃更改并关闭标签页吗？`, {
            title: '关闭标签页',
            confirmLabel: '放弃并关闭',
            danger: true,
          });
          if (!ok) return;
          confirmedDiscard = true;
          confirmedDraftSeq = draftSeqBeforeConfirm;
        }
        const needsDiscardConfirm = (t: OpenDocTab): boolean =>
          !confirmedDiscard
            ? t.isDirty || t.hasUncommittedDraft
            : t.revision > confirmedRev ||
              (t.hasUncommittedDraft && confirmedDraftSeq !== editorInputSeqRef.current);
        if (tabId === store.getState().activeTabId) {
          await editorRef.current?.waitUntilSettledAndSync(tabId);
        }
        const latestTab = store.getTabById(tabId);
        if (!latestTab) return;
        if (needsDiscardConfirm(latestTab)) {
          const latestDraftSeq = latestTab.hasUncommittedDraft ? editorInputSeqRef.current : null;
          const ok = await showConfirm(`文档 “${label}” 有新的未保存修改，确定放弃更改并关闭标签页吗？`, {
            title: '关闭标签页',
            confirmLabel: '放弃并关闭',
            danger: true,
          });
          if (!ok) return;
          confirmedDiscard = true;
          confirmedRev = latestTab.revision;
          confirmedDraftSeq = latestDraftSeq;
        }

        const snapBeforeClose = store.getState();
        const closingSoleTabOnMac = isMacPlatform() && snapBeforeClose.tabs.length <= 1;
        const closingActive = snapBeforeClose.activeTabId === tabId;
        const nextSessionIfSwitched = snapBeforeClose.sessionId + 1;
        const closedTok = latestTab.docToken;
        closingTabIdsRef.current.add(tabId);

        try {
          if (closingActive) {
            const snapTabs = store.getState().tabs;
            const idx = snapTabs.findIndex((t) => t.tabId === tabId);
            const remaining = snapTabs.filter((t) => t.tabId !== tabId);
            const nextTok =
              remaining.length > 0
                ? remaining[Math.min(idx, remaining.length - 1)].docToken
                : null;
            await desktopApi.activateOpenTab(nextSessionIfSwitched, nextTok);
            if (editorRef.current?.isComposing()) {
              const settled = await editorRef.current.waitForImeSettled();
              if (!settled || editorRef.current?.isComposing()) {
                await restoreBackendActiveSession(tabId, nextSessionIfSwitched);
                return;
              }
            }
            editorRef.current?.syncNow(tabId);
            const postAwaitTab = store.getTabById(tabId);
            if (!postAwaitTab) return;
            if (needsDiscardConfirm(postAwaitTab)) {
              const ok = await showConfirm(
                `文档 “${label}” 有新的未保存修改，确定放弃更改并关闭标签页吗？`,
                {
                  title: '关闭标签页',
                  confirmLabel: '放弃并关闭',
                  danger: true,
                },
              );
              if (!ok) {
                await restoreBackendActiveSession(tabId, nextSessionIfSwitched);
                return;
              }
            }
          }
          const res = store.closeTab(tabId, nextSessionIfSwitched);
          if (res.switchedActive) {
            setDocSessionKey((k) => k + 1);
          }
          if (closedTok && !store.hasOtherTabWithToken(closedTok)) {
            await desktopApi.releaseClosedTab(closedTok).catch(() => {});
          }
          if (closingSoleTabOnMac) {
            void desktopApi.windowClose();
          }
        } catch (err) {
          await showAlert(err instanceof Error ? err.message : String(err));
        } finally {
          closingTabIdsRef.current.delete(tabId);
        }
      }),
    [enqueueTabOp, restoreBackendActiveSession, showAlert, showConfirm, store],
  );

  const performSave = useCallback(
    (forceSaveAs = false, silent = false, explicitTabId?: string): Promise<boolean> => {
      const targetTabId = explicitTabId ?? store.getState().activeTabId;
      const enqueuedTabSnap = store.getTabById(targetTabId);
      const wasUntitledAtEnqueue = !enqueuedTabSnap?.docToken;
      const sessionAtEnqueue =
        store.getState().activeTabId === targetTabId ? store.getState().sessionId : null;
      const nextOp = saveChainRef.current.then(async () => {
        try {
          let contentSnapshot: string | undefined;
          if (editorRef.current) {
            if (silent) {
              if (store.getTabById(targetTabId)?.hasUncommittedDraft) {
                return false;
              }
              if (store.getState().activeTabId === targetTabId) {
                await editorRef.current.waitForImeSettled();
                if (store.getTabById(targetTabId)?.hasUncommittedDraft) {
                  return false;
                }
                contentSnapshot = editorRef.current.syncNow(targetTabId);
              } else {
                contentSnapshot = store.getTabById(targetTabId)?.currentMarkdown;
              }
            } else {
              contentSnapshot = await editorRef.current.waitUntilSettledAndSync(targetTabId);
              if (store.getTabById(targetTabId)?.hasUncommittedDraft) {
                showTransientNotice('请先修正内嵌编辑区的非法内容后再保存');
                return false;
              }
            }
          } else {
            contentSnapshot = store.getTabById(targetTabId)?.currentMarkdown;
          }
          const tabSnap = store.getTabById(targetTabId);
          if (!tabSnap || typeof contentSnapshot !== 'string') {
            return false;
          }

          const revisionAtSave = tabSnap.revision;
          const eolAtSave = tabSnap.eol;
          const bomAtSave = tabSnap.hasBom;
          const displayLabelAtSave = getTabDisplayLabel(tabSnap, store.getState().tabs);
          const suggestedNameAtSave = getDisplayFileName(
            tabSnap.path,
            tabSnap.untitledIndex,
            tabSnap.orphanFileName,
          );
          const existingPath = forceSaveAs ? null : tabSnap.path;
          const currentDocToken = tabSnap.docToken;
          const currentMtime = tabSnap.mtimeMs;

          // First-time save of an Untitled tab requires that exact tab & session to remain active!
          if (wasUntitledAtEnqueue || !currentDocToken) {
            if (
              sessionAtEnqueue === null ||
              Boolean(currentDocToken) ||
              store.getState().activeTabId !== targetTabId ||
              store.getState().sessionId !== sessionAtEnqueue
            ) {
              return false;
            }
          }
          const sessionIdAtSave = sessionAtEnqueue ?? 0;

          if (existingPath && !tabSnap.isDirty && contentSnapshot === tabSnap.rawBaseline) {
            if (!silent) showTransientNotice('已保存');
            return true;
          }

          let forceOverwrite = false;
          if (!forceSaveAs && existingPath && currentDocToken && currentMtime !== null) {
            const ext = await desktopApi.checkExternalChange(
              currentDocToken,
              currentMtime,
              existingPath,
            );
            if (!store.getTabById(targetTabId)) {
              return false;
            }
            if (ext.checkFailed) {
              if (silent) {
                showTransientNotice('自动保存暂停：无法读取磁盘文件状态，请手动保存');
                return false;
              }
              if (
                !(await showConfirm(
                  `无法读取磁盘文件 “${displayLabelAtSave}” 的最新修改状态（权限受限或存储暂不可达），是否仍强制覆盖保存？`,
                  {
                    title: '保存确认',
                    confirmLabel: '强制保存',
                    danger: true,
                  },
                ))
              ) {
                return false;
              }
              forceOverwrite = true;
            } else if (ext.changed) {
              if (silent) {
                showTransientNotice(
                  ext.exists
                    ? '自动保存暂停：文件存在外部修改，请按 Ctrl+S 确认'
                    : '自动保存暂停：原文件已移动或删除，请按 Ctrl+S 保存',
                );
                return false;
              }
              const msg = ext.exists
                ? `文件 “${displayLabelAtSave}” 已被外部程序修改，是否仍用当前编辑内容覆盖保存？`
                : `磁盘上的原文件 “${displayLabelAtSave}” 已被删除，是否重新创建并保存？`;
              if (
                !(await showConfirm(msg, {
                  title: '保存确认',
                  confirmLabel: ext.exists ? '覆盖保存' : '重新保存',
                  danger: ext.exists,
                }))
              ) {
                return false;
              }
              forceOverwrite = true;
            }
          }

          let res;
          try {
            res = await desktopApi.saveDocumentAtomic({
              sessionId: sessionIdAtSave,
              expectedDocToken: currentDocToken,
              saveAs: forceSaveAs,
              fallbackPath: existingPath,
              suggestedName: suggestedNameAtSave,
              content: contentSnapshot,
              eol: eolAtSave,
              hasBom: bomAtSave,
              revision: revisionAtSave,
              expectedMtimeMs: forceSaveAs ? null : currentMtime,
              forceOverwrite,
            });
          } catch (saveErr) {
            const rawMsg = saveErr instanceof Error ? saveErr.message : String(saveErr);
            const isModifiedConflict = rawMsg.startsWith('CONFLICT_MODIFIED:');
            const isDeletedConflict = rawMsg.startsWith('CONFLICT_DELETED:');
            if ((isModifiedConflict || isDeletedConflict) && !forceOverwrite) {
              if (silent) {
                showTransientNotice(
                  isDeletedConflict
                    ? '自动保存暂停：原文件已移动或删除，请按 Ctrl+S 保存'
                    : '自动保存暂停：文件存在外部修改，请按 Ctrl+S 确认',
                );
                return false;
              }
              const conflictMsg = isDeletedConflict
                ? `磁盘上的原文件 “${displayLabelAtSave}” 已被删除，是否重新创建并保存？`
                : `文件 “${displayLabelAtSave}” 在保存前被外部程序修改，是否仍用当前编辑内容覆盖保存？`;
              if (
                !(await showConfirm(conflictMsg, {
                  title: '保存确认',
                  confirmLabel: isDeletedConflict ? '重新保存' : '覆盖保存',
                  danger: isModifiedConflict,
                }))
              ) {
                return false;
              }
              if (!store.getTabById(targetTabId)) {
                return false;
              }
              res = await desktopApi.saveDocumentAtomic({
                sessionId: sessionIdAtSave,
                expectedDocToken: currentDocToken,
                saveAs: forceSaveAs,
                fallbackPath: existingPath,
                suggestedName: suggestedNameAtSave,
                content: contentSnapshot,
                eol: eolAtSave,
                hasBom: bomAtSave,
                revision: revisionAtSave,
                expectedMtimeMs: null,
                forceOverwrite: true,
              });
            } else {
              throw saveErr;
            }
          }
          if (!store.getTabById(targetTabId)) {
            if (res.docToken && res.docToken !== currentDocToken) {
              await desktopApi.releaseClosedTab(res.docToken).catch(() => {});
            }
            return false;
          }
          if (!res.saved || !res.path || res.mtimeMs === null || !res.docToken) {
            return false;
          }
          store.recordSaveSuccess({
            tabId: targetTabId,
            path: res.path,
            dirPath: res.dirPath,
            workspaceRoot: res.workspaceRoot,
            mtimeMs: res.mtimeMs,
            docToken: res.docToken,
            savedSnapshot: contentSnapshot,
            savedRevision: res.savedRevision ?? revisionAtSave,
          });
          if (store.getState().activeTabId === targetTabId) {
            editorRef.current?.refreshAssetUrls();
          }
          if (wasUntitledAtEnqueue || forceSaveAs) {
            setFolderRefreshSeq((n) => n + 1);
          }
          void flushSessionNow();
          if (!silent) showTransientNotice('已保存');
          return true;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (silent) {
            showTransientNotice(`自动保存失败：${message}`);
          } else {
            await showAlert(message);
          }
          return false;
        }
      });
      saveChainRef.current = nextOp;
      return nextOp;
    },
    [flushSessionNow, showAlert, showConfirm, store, showTransientNotice],
  );

  const saveAllDirtyTabs = useCallback(async (): Promise<boolean> => {
    await editorRef.current?.waitUntilSettledAndSync();
    const originalActiveTabId = store.getState().activeTabId;
    const dirtyTabIds = store
      .getState()
      .tabs.filter((t) => t.isDirty)
      .map((t) => t.tabId);
    for (const tid of dirtyTabIds) {
      const tab = store.getTabById(tid);
      if (!tab || !tab.isDirty) continue;
      if (!tab.path || !tab.docToken) {
        await handleSelectTab(tid);
      }
      const ok = await performSave(false, false, tid);
      if (!ok) {
        return false;
      }
    }
    if (
      store.getState().activeTabId !== originalActiveTabId &&
      store.getTabById(originalActiveTabId)
    ) {
      await handleSelectTab(originalActiveTabId);
    }
    await editorRef.current?.waitUntilSettledAndSync();
    return !store.getState().anyDirty;
  }, [handleSelectTab, performSave, store]);

  const {
    updateInfo,
    updateModalOpen,
    setUpdateModalOpen,
    updateModalOpenRef,
    updateInstalling,
    updateInstallingRef,
    updateProgress,
    updateError,
    runUpdateCheck,
    handleInstallUpdate,
    openUpdateModal,
    closeUpdateModal,
  } = useAppUpdater({
    store,
    editorRef,
    licenseLocked,
    licenseLockedRef,
    sessionRestored,
    saveAllDirtyTabs,
    flushSessionNow,
    showAlert,
    showTransientNotice,
  });

  // Auto-Save: when enabled and editing an already-saved active tab, save quietly after 2s idle.
  // Wait while an inline/HTML source draft is actively uncommitted so AutoSave never cancels Esc rollback.
  useEffect(() => {
    if (!state.autoSave || !state.isDirty || !state.path || state.hasUncommittedDraft) return;
    const activeId = state.activeTabId;
    const timer = setTimeout(() => {
      if (closingTabIdsRef.current.has(activeId)) return;
      if (store.getTabById(activeId)?.hasUncommittedDraft) return;
      void performSave(false, true, activeId).then((saved) => {
        if (!saved && store.getTabById(activeId)?.isDirty) {
          scheduleDraftBackup();
        }
      });
    }, 2000);
    return () => clearTimeout(timer);
  }, [
    state.activeTabId,
    state.autoSave,
    state.hasUncommittedDraft,
    state.isDirty,
    state.path,
    state.revision,
    performSave,
    scheduleDraftBackup,
    store,
  ]);

  // Background incremental Hot Exit draft backup: 1.5s debounce (max 5s continuous wait).
  // Runs even when AutoSave is enabled so continuous typing without 2s pauses still has <=5s crash durability.
  useEffect(() => {
    if (!sessionRestored) return;
    if (!state.anyDirty) {
      if (persistedDraftsRef.current.size > 0) {
        void flushSessionNow();
      }
      return;
    }
    const needsSync = state.tabs.some((t) => {
      const hasCommittedDirty =
        t.currentMarkdown !== t.rawBaseline || Boolean(t.orphanFileName);
      if (hasCommittedDirty) {
        return persistedDraftsRef.current.get(t.entryId)?.revision !== t.revision;
      }
      return persistedDraftsRef.current.has(t.entryId);
    });
    if (!needsSync) {
      return;
    }
    scheduleDraftBackup();
  }, [
    flushSessionNow,
    scheduleDraftBackup,
    sessionRestored,
    state.anyDirty,
    state.hasUncommittedDraft,
    state.revision,
    state.tabs,
  ]);

  const handleOpenByPath = useCallback(
    (path: string): Promise<void> => {
      const existing = store.findTabByPath(path);
      if (existing) {
        return handleSelectTab(existing.tabId);
      }
      return enqueueTabOp(async () => {
        const recheck = store.findTabByPath(path);
        if (recheck) {
          await activateExistingTabInQueue(recheck.tabId);
          return;
        }
        const { activeTabId: outgoingTabId, sessionId: sessionBeforeRead } = store.getState();
        const prepared = await finalizeOutgoingBeforeSwitch(outgoingTabId, 1, sessionBeforeRead);
        if (!prepared) return;
        const outgoingLine = prepared.outgoingLine;
        try {
          const nextSessionId = sessionBeforeRead + 1;
          const doc = await desktopApi.readDocumentByPath(path, nextSessionId);
          const finalized = await finalizeOutgoingBeforeSwitch(
            outgoingTabId,
            outgoingLine,
            sessionBeforeRead,
          );
          if (!finalized) {
            await restoreBackendActiveSession(outgoingTabId, nextSessionId, doc.docToken);
            return;
          }
          const { supersededToken, remountRequired } = store.loadOpenedDocument(doc, {
            explicitSessionId: nextSessionId,
            outgoingAnchorLine: finalized.outgoingLine,
          });
          if (supersededToken && !store.hasOtherTabWithToken(supersededToken)) {
            await desktopApi.releaseClosedTab(supersededToken).catch(() => {});
          }
          if (remountRequired) {
            setDocSessionKey((k) => k + 1);
          }
          triggerOutgoingAutoSaveIfLeft(outgoingTabId);
        } catch (err) {
          await showAlert(err instanceof Error ? err.message : String(err));
        }
      });
    },
    [
      activateExistingTabInQueue,
      enqueueTabOp,
      finalizeOutgoingBeforeSwitch,
      handleSelectTab,
      restoreBackendActiveSession,
      setDocSessionKey,
      showAlert,
      store,
      triggerOutgoingAutoSaveIfLeft,
    ],
  );

  const handleOpenRecentPath = useCallback(
    (path: string): Promise<void> => {
      const existing = store.findTabByPath(path);
      if (existing) {
        return handleSelectTab(existing.tabId);
      }
      return enqueueTabOp(async () => {
        const recheck = store.findTabByPath(path);
        if (recheck) {
          await activateExistingTabInQueue(recheck.tabId);
          return;
        }
        const { activeTabId: outgoingTabId, sessionId: sessionBeforeRead } = store.getState();
        const prepared = await finalizeOutgoingBeforeSwitch(outgoingTabId, 1, sessionBeforeRead);
        if (!prepared) return;
        const outgoingLine = prepared.outgoingLine;
        try {
          const nextSessionId = sessionBeforeRead + 1;
          const doc = await desktopApi.openRecentDocument(path, nextSessionId);
          const finalized = await finalizeOutgoingBeforeSwitch(
            outgoingTabId,
            outgoingLine,
            sessionBeforeRead,
          );
          if (!finalized) {
            await restoreBackendActiveSession(outgoingTabId, nextSessionId, doc.docToken);
            return;
          }
          const { supersededToken, remountRequired } = store.loadOpenedDocument(doc, {
            explicitSessionId: nextSessionId,
            outgoingAnchorLine: finalized.outgoingLine,
          });
          if (supersededToken && !store.hasOtherTabWithToken(supersededToken)) {
            await desktopApi.releaseClosedTab(supersededToken).catch(() => {});
          }
          if (remountRequired) {
            setDocSessionKey((k) => k + 1);
          }
          triggerOutgoingAutoSaveIfLeft(outgoingTabId);
        } catch (err) {
          const prefs = await desktopApi.loadUserPreferences();
          store.setRecentFiles(prefs.recentFiles);
          await showAlert(err instanceof Error ? err.message : String(err));
        }
      });
    },
    [
      activateExistingTabInQueue,
      enqueueTabOp,
      finalizeOutgoingBeforeSwitch,
      handleSelectTab,
      restoreBackendActiveSession,
      setDocSessionKey,
      showAlert,
      store,
      triggerOutgoingAutoSaveIfLeft,
    ],
  );

  const handleCreateNoteInDir = useCallback(
    (parentDir: string, rawName: string): Promise<boolean> =>
      enqueueTabOp(async () => {
        const { activeTabId: outgoingTabId, sessionId: sessionBefore } = store.getState();
        const prepared = await finalizeOutgoingBeforeSwitch(outgoingTabId, 1, sessionBefore);
        if (!prepared) return false;
        const outgoingLine = prepared.outgoingLine;
        try {
          const nextSessionId = sessionBefore + 1;
          const doc = await desktopApi.createDocumentInWorkspace(parentDir, rawName, nextSessionId);
          const finalized = await finalizeOutgoingBeforeSwitch(
            outgoingTabId,
            outgoingLine,
            sessionBefore,
          );
          if (!finalized) {
            await restoreBackendActiveSession(outgoingTabId, nextSessionId, doc.docToken);
            return false;
          }
          const { supersededToken, remountRequired } = store.loadOpenedDocument(doc, {
            explicitSessionId: nextSessionId,
            outgoingAnchorLine: finalized.outgoingLine,
          });
          if (supersededToken && !store.hasOtherTabWithToken(supersededToken)) {
            await desktopApi.releaseClosedTab(supersededToken).catch(() => {});
          }
          if (remountRequired) {
            setDocSessionKey((k) => k + 1);
          }
          triggerOutgoingAutoSaveIfLeft(outgoingTabId);
          showTransientNotice(`已创建 ${getDisplayFileName(doc.path)}`);
          return true;
        } catch (err) {
          await showAlert(err instanceof Error ? err.message : String(err));
          return false;
        }
      }),
    [
      enqueueTabOp,
      finalizeOutgoingBeforeSwitch,
      restoreBackendActiveSession,
      showAlert,
      showTransientNotice,
      store,
      triggerOutgoingAutoSaveIfLeft,
    ],
  );

  const handleCreateFolderInDir = useCallback(
    async (parentDir: string, folderName: string): Promise<boolean> => {
      try {
        await desktopApi.createFolderInWorkspace(parentDir, folderName);
        showTransientNotice(`已创建文件夹 ${folderName.trim()}`);
        return true;
      } catch (err) {
        await showAlert(err instanceof Error ? err.message : String(err));
        return false;
      }
    },
    [showAlert, showTransientNotice],
  );

  const handleRenameEntry = useCallback(
    (targetPath: string, newName: string): Promise<boolean> =>
      enqueueTabOp(async () => {
        const sessionBefore = store.getState().sessionId;
        try {
          const res = await desktopApi.renameWorkspaceEntry(targetPath, newName, sessionBefore);
          if (res.renamedTabs.length > 0) {
            const activeUpdated = store.applyRenamedTabs(res.renamedTabs);
            if (activeUpdated) {
              editorRef.current?.refreshAssetUrls();
            }
          }
          if (res.recentFiles !== null) {
            store.setRecentFiles(res.recentFiles);
          }
          const curSearch = customSearchDirRef.current;
          if (curSearch) {
            const normTarget = normalizeFsPathForMatch(targetPath);
            const normSearch = normalizeFsPathForMatch(curSearch);
            if (normSearch === normTarget) {
              setCustomSearchDir(res.newPath);
            } else {
              const rel = getRelativePathUnderDir(targetPath, curSearch);
              if (rel) {
                setCustomSearchDir(`${res.newPath.replace(/[\\/]+$/, '')}/${rel}`);
              }
            }
          }
          showTransientNotice(res.warning ?? '已重命名');
          return true;
        } catch (err) {
          await showAlert(err instanceof Error ? err.message : String(err));
          return false;
        }
      }),
    [enqueueTabOp, showAlert, showTransientNotice, store],
  );

  const handleDeleteEntry = useCallback(
    (targetPath: string, isDir: boolean): Promise<boolean> =>
      enqueueTabOp(async () => {
        await editorRef.current?.waitUntilSettledAndSync();
        const display = getDisplayFileName(targetPath);
        const dirtyAffected = store.findDirtyTabsUnderPath(targetPath);
        const dirtyWarning =
          dirtyAffected.length > 0
            ? `\n\n注意：以下已打开文档包含未保存修改，删除后更改也将一并丢失：\n${dirtyAffected
                .map((t) => `• ${getTabDisplayLabel(t, store.getState().tabs)}`)
                .join('\n')}`
            : '';
        if (
          !(await showConfirm(
            `确定要永久删除${isDir ? '文件夹' : '文档'} “${display}” 吗？${dirtyWarning}`,
            {
              title: `删除${isDir ? '文件夹' : '文档'}`,
              confirmLabel: '永久删除',
              danger: true,
            },
          ))
        ) {
          return false;
        }
        await editorRef.current?.waitUntilSettledAndSync();
        const sessionBefore = store.getState().sessionId;
        const nextSessionIfActive = sessionBefore + 1;
        try {
          const res = await desktopApi.deleteWorkspaceEntry(
            targetPath,
            sessionBefore,
            nextSessionIfActive,
          );
          if (res.recentFiles !== null) {
            store.setRecentFiles(res.recentFiles);
          }
          if (res.deletedDocTokens.length > 0) {
            const purgeRes = store.purgeDeletedTabTokens(
              res.deletedDocTokens,
              nextSessionIfActive,
            );
            if (purgeRes.activeReplaced) {
              if (purgeRes.nextActiveDocToken !== null) {
                const syncSession = store.getState().sessionId + 1;
                await desktopApi.activateOpenTab(syncSession, purgeRes.nextActiveDocToken);
                store.activateTab(store.getState().activeTabId, undefined, syncSession);
              }
              setDocSessionKey((k) => k + 1);
            }
          }
          if (res.error) {
            await showAlert(res.error);
            return false;
          }
          const curSearch = customSearchDirRef.current;
          if (
            curSearch &&
            (normalizeFsPathForMatch(curSearch) === normalizeFsPathForMatch(targetPath) ||
              getRelativePathUnderDir(targetPath, curSearch) !== null)
          ) {
            setCustomSearchDir(null);
            void desktopApi.clearSearchFolder().catch(() => {});
          }
          showTransientNotice('已删除');
          return true;
        } catch (err) {
          await showAlert(err instanceof Error ? err.message : String(err));
          return false;
        }
      }),
    [enqueueTabOp, showAlert, showConfirm, showTransientNotice, store],
  );

  const handlePasteImageFile = useCallback(
    async (file: File, sourceTabId: string) => {
      let currentSnap = store.getState();
      if (currentSnap.activeTabId !== sourceTabId) return;
      const targetTabId = sourceTabId;
      if (!currentSnap.path || !currentSnap.docToken) {
        const anchored = await performSave(false, false, targetTabId);
        if (!anchored) return;
        currentSnap = store.getState();
      }
      if (
        currentSnap.activeTabId !== targetTabId ||
        !currentSnap.path ||
        !currentSnap.docToken
      ) {
        return;
      }
      const targetDocToken = currentSnap.docToken;

      try {
        if (file.size > 32 * 1024 * 1024) {
          await showAlert('粘贴图片体积超过上限（最大 32 MiB）');
          return;
        }
        const rawExt = file.name.includes('.')
          ? file.name.slice(file.name.lastIndexOf('.') + 1)
          : file.type.split('/')[1] || 'png';
        const ext = rawExt.toLowerCase() === 'svg+xml' ? 'svg' : rawExt;
        const b64 = await readFileAsBase64(file);
        const midSnap = store.getState();
        if (midSnap.activeTabId !== targetTabId || midSnap.docToken !== targetDocToken) return;
        const relPath = await desktopApi.savePastedImage(targetDocToken, ext, b64);
        await editorRef.current?.waitUntilEditorReady();
        const afterSnap = store.getState();
        if (afterSnap.activeTabId !== targetTabId || afterSnap.docToken !== targetDocToken) {
          return;
        }
        const inserted =
          editorRef.current?.insertPastedImage(
            relPath,
            file.name.replace(/\.[^.]+$/, ''),
            targetTabId,
          ) ?? false;
        showTransientNotice(
          inserted ? `图片已存入 ${relPath}` : `图片已存入 ${relPath}（请手动插入引用）`,
        );
      } catch (err) {
        await showAlert(err instanceof Error ? err.message : String(err));
      }
    },
    [performSave, showAlert, showTransientNotice, store],
  );

  const handlePickAndInsertImage = useCallback(async () => {
    let currentSnap = store.getState();
    const targetTabId = currentSnap.activeTabId;
    if (!currentSnap.path || !currentSnap.docToken) {
      const anchored = await performSave(false, false, targetTabId);
      if (!anchored) return;
      currentSnap = store.getState();
    }
    if (
      currentSnap.activeTabId !== targetTabId ||
      !currentSnap.path ||
      !currentSnap.docToken
    ) {
      return;
    }
    const targetDocToken = currentSnap.docToken;
    try {
      const relPath = await desktopApi.pickAndCopyLocalImage(targetDocToken);
      await editorRef.current?.waitUntilEditorReady();
      const afterSnap = store.getState();
      if (
        !relPath ||
        afterSnap.activeTabId !== targetTabId ||
        afterSnap.docToken !== targetDocToken
      ) {
        return;
      }
      const inserted = editorRef.current?.insertPastedImage(relPath, '', targetTabId) ?? false;
      showTransientNotice(
        inserted ? `图片已插入 (${relPath})` : `图片已存入 ${relPath}（请手动插入引用）`,
      );
    } catch (err) {
      await showAlert(err instanceof Error ? err.message : String(err));
    }
  }, [performSave, showAlert, showTransientNotice, store]);

  const handleCopyAsRichHtml = useCallback(async () => {
    if (!editorRef.current) return;
    await editorRef.current.waitForImeSettled();
    const exportTabId = store.getState().activeTabId;
    const exportDocToken = store.getState().docToken;
    try {
      const {
        html: htmlBody,
        plainText,
        isSelection,
        abortedNotice,
      } = await editorRef.current.getRichCopyPayload((relPaths) => {
        if (store.getState().activeTabId !== exportTabId) return Promise.resolve({});
        return desktopApi.resolveExportImagesBase64(relPaths, exportDocToken);
      });
      if (abortedNotice) {
        showTransientNotice(abortedNotice);
        return;
      }
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        const item = new ClipboardItem({
          'text/html': new Blob([htmlBody], { type: 'text/html' }),
          'text/plain': new Blob([plainText], { type: 'text/plain' }),
        });
        await navigator.clipboard.write([item]);
        showTransientNotice(
          isSelection
            ? '已复制选中内容为富文本 HTML（可直接粘贴至飞书/Word/邮件）'
            : '未选中内容，已复制整篇文档为富文本 HTML',
        );
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(htmlBody);
        showTransientNotice(
          isSelection
            ? '当前环境不支持富文本剪贴板，已复制选中内容的 HTML 源码'
            : '当前环境不支持富文本剪贴板，已复制整篇文档的 HTML 源码',
        );
      } else {
        showTransientNotice('复制失败：剪贴板不可用');
      }
    } catch {
      showTransientNotice('复制富文本失败');
    }
  }, [showTransientNotice, store]);

  const handlePrintPdf = useCallback(async () => {
    if (!editorRef.current) return;
    const seq = ++printSeqRef.current;
    printCleanupRef.current?.();
    printCleanupRef.current = null;
    try {
      await editorRef.current.waitUntilSettledAndSync();
      const exportTabId = store.getState().activeTabId;
      const exportDocToken = store.getState().docToken;
      const html = await editorRef.current.getExportHtml((relPaths) => {
        if (store.getState().activeTabId !== exportTabId) return Promise.resolve({});
        return desktopApi.resolveExportImagesBase64(relPaths, exportDocToken);
      });
      if (seq !== printSeqRef.current || store.getState().activeTabId !== exportTabId) {
        return;
      }
      setPrintStagingHtml(html);

      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      });
      if (seq !== printSeqRef.current) return;

      let focusTimer: ReturnType<typeof setTimeout> | null = null;
      const cleanupStaging = () => {
        if (focusTimer !== null) {
          clearTimeout(focusTimer);
          focusTimer = null;
        }
        window.removeEventListener('afterprint', cleanupStaging);
        window.removeEventListener('focus', cleanupOnFocus);
        if (printCleanupRef.current === cleanupStaging) {
          printCleanupRef.current = null;
        }
        if (seq === printSeqRef.current) {
          setPrintStagingHtml(null);
        }
      };
      const cleanupOnFocus = () => {
        if (focusTimer !== null) clearTimeout(focusTimer);
        focusTimer = setTimeout(cleanupStaging, 300);
      };
      printCleanupRef.current = cleanupStaging;
      window.addEventListener('afterprint', cleanupStaging, { once: true });
      window.addEventListener('focus', cleanupOnFocus, { once: true });
      window.print();
    } catch (err) {
      await showAlert(err instanceof Error ? err.message : String(err), '打印 / 导出 PDF 失败');
    }
  }, [showAlert, store]);

  const handleMenuAction = useCallback(
    async (actionId: string) => {
      const inHtmlPreview = Boolean(
        document.activeElement instanceof HTMLElement &&
          document.activeElement.closest('[data-typeveil-html-preview]'),
      );
      if (
        inHtmlPreview &&
        (actionId === 'edit.undo' ||
          actionId === 'edit.redo' ||
          actionId.startsWith('para.') ||
          actionId.startsWith('fmt.') ||
          actionId.startsWith('table.'))
      ) {
        return;
      }
      switch (actionId) {
        case 'file.new_from_reopen':
        case 'file.new': {
          await enqueueTabOp(async () => {
            if (actionId === 'file.new_from_reopen') {
              const snap = store.getState();
              const onlyTab = snap.tabs.length === 1 ? snap.tabs[0] : null;
              if (
                onlyTab &&
                !onlyTab.path &&
                !onlyTab.isDirty &&
                onlyTab.currentMarkdown === '' &&
                !onlyTab.orphanFileName
              ) {
                editorRef.current?.focusActiveEditor();
                return;
              }
            }
            const { activeTabId: outgoingTabId, sessionId: sessionBefore } = store.getState();
            const prepared = await finalizeOutgoingBeforeSwitch(outgoingTabId, 1, sessionBefore);
            if (!prepared) return;
            const outgoingLine = prepared.outgoingLine;
            const nextSessionId = sessionBefore + 1;
            await desktopApi.activateOpenTab(nextSessionId, null);
            const finalized = await finalizeOutgoingBeforeSwitch(
              outgoingTabId,
              outgoingLine,
              sessionBefore,
            );
            if (!finalized) {
              await restoreBackendActiveSession(outgoingTabId, nextSessionId);
              return;
            }
            store.createNewTab(nextSessionId, finalized.outgoingLine);
            setDocSessionKey((k) => k + 1);
            triggerOutgoingAutoSaveIfLeft(outgoingTabId);
          });
          break;
        }
        case 'file.close_tab': {
          await handleCloseTab(store.getState().activeTabId);
          break;
        }
        case 'file.open': {
          await enqueueTabOp(async () => {
            const { activeTabId: outgoingTabId, sessionId: sessionBefore } = store.getState();
            const prepared = await finalizeOutgoingBeforeSwitch(outgoingTabId, 1, sessionBefore);
            if (!prepared) return;
            const outgoingLine = prepared.outgoingLine;
            try {
              const nextSessionId = sessionBefore + 1;
              const doc = await desktopApi.pickAndReadDocument(nextSessionId);
              if (doc) {
                const finalized = await finalizeOutgoingBeforeSwitch(
                  outgoingTabId,
                  outgoingLine,
                  sessionBefore,
                );
                if (!finalized) {
                  await restoreBackendActiveSession(outgoingTabId, nextSessionId, doc.docToken);
                  return;
                }
                const { supersededToken, remountRequired } = store.loadOpenedDocument(doc, {
                  explicitSessionId: nextSessionId,
                  outgoingAnchorLine: finalized.outgoingLine,
                });
                if (supersededToken && !store.hasOtherTabWithToken(supersededToken)) {
                  await desktopApi.releaseClosedTab(supersededToken).catch(() => {});
                }
                if (remountRequired) {
                  setDocSessionKey((k) => k + 1);
                }
                triggerOutgoingAutoSaveIfLeft(outgoingTabId);
              }
            } catch (err) {
              await showAlert(err instanceof Error ? err.message : String(err));
            }
          });
          break;
        }
        case 'file.open_folder': {
          await enqueueTabOp(async () => {
            try {
              const expectedSessionId = store.getState().sessionId;
              const folder = await desktopApi.pickAndOpenFolder(expectedSessionId);
              if (folder && store.getState().sessionId === expectedSessionId) {
                store.openWorkspaceFolder(folder);
                setCustomSearchDir(null);
                setDrawerTab('files');
                persistUiPrefsNow();
              }
            } catch (err) {
              await showAlert(err instanceof Error ? err.message : String(err));
            }
          });
          break;
        }
        case 'file.save':
          await performSave(false);
          break;
        case 'file.save_as':
          await performSave(true);
          break;
        case 'file.toggle_autosave':
          store.toggleAutoSave();
          persistUiPrefsNow();
          showTransientNotice(store.getState().autoSave ? '已开启自动保存' : '已关闭自动保存');
          break;
        case 'file.export_pdf':
          await handlePrintPdf();
          break;
        case 'file.clear_recent': {
          try {
            const empty = await desktopApi.clearRecentFiles();
            store.setRecentFiles(empty);
          } catch (err) {
            await showAlert(err instanceof Error ? err.message : String(err));
          }
          break;
        }
        case 'file.export_html': {
          try {
            await editorRef.current?.waitUntilSettledAndSync();
            const curSnap = store.getState();
            const exportTabId = curSnap.activeTabId;
            const exportDocToken = curSnap.docToken;
            const exportTab = store.getTabById(exportTabId);
            const cleanBaseName = getDisplayFileName(
              curSnap.path,
              exportTab?.untitledIndex ?? 1,
              exportTab?.orphanFileName ?? null,
            );
            const missingImages: string[] = [];
            const htmlBody =
              (await editorRef.current?.getExportHtml(async (relPaths) => {
                if (store.getState().activeTabId !== exportTabId) return {};
                const resolved = await desktopApi.resolveExportImagesBase64(relPaths, exportDocToken);
                for (const rel of relPaths) {
                  if (!Object.prototype.hasOwnProperty.call(resolved, rel)) {
                    missingImages.push(rel);
                  }
                }
                return resolved;
              })) ?? '';
            if (missingImages.length > 0) {
              const previewList = missingImages.slice(0, 5).join('\n• ');
              const suffix =
                missingImages.length > 5 ? `\n…等共 ${missingImages.length} 张图片` : '';
              const proceed = await showConfirm(
                `以下本地图片未能内联到导出的 HTML（可能文档尚未保存、文件缺失或超过体积上限）：\n• ${previewList}${suffix}\n\n是否仍继续导出？`,
                {
                  title: '导出 HTML 提示',
                  confirmLabel: '继续导出',
                },
              );
              if (!proceed) break;
            }
            const builtinTheme: BuiltinThemeName = curSnap.theme.startsWith('custom:')
              ? 'github'
              : (curSnap.theme as BuiltinThemeName);
            const themeCss = buildExportStylesheetText(builtinTheme);
            const out = await desktopApi.exportStandaloneHtml({
              suggestedName: cleanBaseName,
              htmlBody,
              themeCss,
              builtinTheme,
              title: cleanBaseName.replace(/\.md$/i, ''),
            });
            if (out) {
              showTransientNotice('已导出 HTML');
            }
          } catch (err) {
            await showAlert(err instanceof Error ? err.message : String(err));
          }
          break;
        }
        case 'ctx.copy': {
          const sel = window.getSelection()?.toString() || '';
          if (sel) void navigator.clipboard?.writeText(sel);
          break;
        }
        case 'edit.copy_html':
          await handleCopyAsRichHtml();
          break;
        case 'edit.undo':
        case 'edit.redo': {
          const active = document.activeElement;
          if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
            document.execCommand(actionId === 'edit.undo' ? 'undo' : 'redo');
            break;
          }
          editorRef.current?.execEditorCommand(actionId === 'edit.undo' ? 'undo' : 'redo');
          break;
        }
        case 'edit.find':
          openFindBar(false);
          break;
        case 'edit.replace':
          openFindBar(true);
          break;
        case 'edit.global_search': {
          const activeEl =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
          const focusedFolderPath =
            activeEl?.closest<HTMLElement>('[data-folder-path]')?.dataset.folderPath;
          openGlobalSearch(focusedFolderPath !== undefined ? focusedFolderPath : undefined);
          break;
        }
        case 'para.h1':
        case 'para.h2':
        case 'para.h3':
        case 'para.h4':
        case 'para.h5':
        case 'para.h6':
          editorRef.current?.execEditorCommand(
            actionId.slice('para.'.length) as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6',
          );
          break;
        case 'para.paragraph':
          editorRef.current?.execEditorCommand('paragraph');
          break;
        case 'para.table':
          editorRef.current?.execEditorCommand('table');
          break;
        case 'para.codeblock':
          editorRef.current?.execEditorCommand('codeblock');
          break;
        case 'para.mathblock':
          editorRef.current?.execEditorCommand('mathblock');
          break;
        case 'para.quote':
          editorRef.current?.execEditorCommand('quote');
          break;
        case 'para.ul':
          editorRef.current?.execEditorCommand('ul');
          break;
        case 'para.ol':
          editorRef.current?.execEditorCommand('ol');
          break;
        case 'para.task':
          editorRef.current?.execEditorCommand('task');
          break;
        case 'para.hr':
          editorRef.current?.execEditorCommand('hr');
          break;
        case 'fmt.bold':
          editorRef.current?.execEditorCommand('bold');
          break;
        case 'fmt.italic':
          editorRef.current?.execEditorCommand('italic');
          break;
        case 'fmt.strike':
          editorRef.current?.execEditorCommand('strike');
          break;
        case 'fmt.code':
          editorRef.current?.execEditorCommand('inline_code');
          break;
        case 'fmt.link':
          editorRef.current?.execEditorCommand('link');
          break;
        case 'fmt.image':
          await handlePickAndInsertImage();
          break;
        case 'fmt.clear':
          editorRef.current?.execEditorCommand('clear_format');
          break;
        case 'table.add_row':
          editorRef.current?.execEditorCommand('table_add_row');
          break;
        case 'table.del_row':
          editorRef.current?.execEditorCommand('table_del_row');
          break;
        case 'table.add_col':
          editorRef.current?.execEditorCommand('table_add_col');
          break;
        case 'table.del_col':
          editorRef.current?.execEditorCommand('table_del_col');
          break;
        case 'view.show_outline':
          store.ensureOutlineVisible();
          persistUiPrefsNow();
          break;
        case 'view.toggle_folder_panel':
          if (!store.getState().folderPanelOpen) {
            setDrawerTab('files');
          }
          store.toggleFolderPanel();
          persistUiPrefsNow();
          break;
        case 'view.toggle_sidebar':
          store.toggleSidebar();
          persistUiPrefsNow();
          break;
        case 'view.toggle_source':
          await editorRef.current?.toggleSourceMode();
          break;
        case 'view.toggle_focus':
          store.toggleFocusMode();
          break;
        case 'view.toggle_typewriter':
          store.toggleTypewriterMode();
          break;
        case 'view.zoom_in':
          store.adjustZoom(10);
          persistUiPrefsNow();
          break;
        case 'view.zoom_out':
          store.adjustZoom(-10);
          persistUiPrefsNow();
          break;
        case 'view.zoom_reset':
          store.adjustZoom('reset');
          persistUiPrefsNow();
          break;
        case 'theme.github':
          applyAndPersistUserTheme('github');
          break;
        case 'theme.newsprint':
          applyAndPersistUserTheme('newsprint');
          break;
        case 'theme.vue':
          applyAndPersistUserTheme('vue');
          break;
        case 'theme.lapis':
          applyAndPersistUserTheme('lapis');
          break;
        case 'theme.night':
          applyAndPersistUserTheme('night');
          break;
        case 'theme.nord':
          applyAndPersistUserTheme('nord');
          break;
        case 'theme.open_folder': {
          const folder = await desktopApi.getThemesFolderPath();
          const list = await desktopApi.listCustomThemes();
          store.setCustomThemes(list);
          showTransientNotice(`主题目录：${folder}`);
          break;
        }
        case 'help.check_update':
          await runUpdateCheck(true);
          break;
        case 'help.license':
          setLicenseModalOpen(true);
          break;
        case 'help.shortcuts':
          setShortcutsOpen((v) => !v);
          break;
      }
    },
    [
      applyAndPersistUserTheme,
      enqueueTabOp,
      finalizeOutgoingBeforeSwitch,
      handleCloseTab,
      handleCopyAsRichHtml,
      handlePickAndInsertImage,
      handlePrintPdf,
      openFindBar,
      openGlobalSearch,
      performSave,
      persistUiPrefsNow,
      restoreBackendActiveSession,
      showAlert,
      showConfirm,
      showTransientNotice,
      store,
      triggerOutgoingAutoSaveIfLeft,
      runUpdateCheck,
    ],
   );

  const handleRevealInFileManager = useCallback(
    (targetPath: string) => {
      void desktopApi.revealInFileManager(targetPath).catch((err) => {
        void showAlert(err instanceof Error ? err.message : String(err));
      });
    },
    [showAlert],
  );

  const handleNativeFileDrop = useCallback(
    (payload: NativeFileDropPayload) => {
      // Capture drop-time target tab & session BEFORE queueing so queued switches cannot redirect images!
      const dropTimeTabId = store.getState().activeTabId;
      const dropTimeSessionId = store.getState().sessionId;
      void enqueueTabOp(async () => {
        try {
          if (payload.folders.length > 0) {
            try {
              const folder = await desktopApi.openDroppedFolder(
                payload.batchId,
                payload.folders[0],
                store.getState().sessionId,
              );
              if (folder) {
                store.openWorkspaceFolder(folder);
                setCustomSearchDir(null);
                setDrawerTab('files');
                persistUiPrefsNow();
                showTransientNotice(`已打开文件夹 ${getDisplayFileName(folder)}`);
              }
            } catch (err) {
              await showAlert(err instanceof Error ? err.message : String(err));
            }
          }

          let lastOpenedDocTabId: string | null = null;
          for (const docPath of payload.documents) {
            const existing = store.findTabByPath(docPath);
            if (existing) {
              await activateExistingTabInQueue(existing.tabId);
              if (store.getState().activeTabId !== existing.tabId) {
                return;
              }
              lastOpenedDocTabId = existing.tabId;
              continue;
            }
            try {
              const { activeTabId: outgoingTabId, sessionId: sessionBefore } = store.getState();
              const prepared = await finalizeOutgoingBeforeSwitch(outgoingTabId, 1, sessionBefore);
              if (!prepared) {
                return;
              }
              const outLine = prepared.outgoingLine;
              const nextSid = sessionBefore + 1;
              const doc = await desktopApi.openDroppedDocument(payload.batchId, docPath, nextSid);
              const finalized = await finalizeOutgoingBeforeSwitch(
                outgoingTabId,
                outLine,
                sessionBefore,
              );
              if (!finalized) {
                await restoreBackendActiveSession(outgoingTabId, nextSid, doc.docToken);
                return;
              }
              const { supersededToken, remountRequired } = store.loadOpenedDocument(doc, {
                explicitSessionId: nextSid,
                outgoingAnchorLine: finalized.outgoingLine,
              });
              if (supersededToken && !store.hasOtherTabWithToken(supersededToken)) {
                await desktopApi.releaseClosedTab(supersededToken).catch(() => {});
              }
              lastOpenedDocTabId = store.getState().activeTabId;
              if (remountRequired) {
                setDocSessionKey((k) => k + 1);
              }
              triggerOutgoingAutoSaveIfLeft(outgoingTabId);
            } catch (err) {
              await showAlert(err instanceof Error ? err.message : String(err));
            }
          }

          if (payload.images.length > 0) {
            // If this mixed drop also included documents but none opened successfully, abort inserting images into an unrelated tab!
            if (payload.documents.length > 0 && !lastOpenedDocTabId) {
              return;
            }
            const currentBeforeImages = store.getState();
            const imageTargetTabId = lastOpenedDocTabId ?? dropTimeTabId;
            if (
              currentBeforeImages.activeTabId !== imageTargetTabId ||
              (payload.documents.length === 0 &&
                currentBeforeImages.sessionId !== dropTimeSessionId)
            ) {
              return;
            }

            const mountedInitially = await editorRef.current?.waitUntilMounted(
              imageTargetTabId,
              docSessionKeyRef.current,
            );
            if (!mountedInitially) return;
            for (const imgPath of payload.images) {
              let snap = store.getState();
              if (snap.activeTabId !== imageTargetTabId) break;
              if (!snap.path || !snap.docToken) {
                const anchored = await performSaveRef.current(false, false, imageTargetTabId);
                if (!anchored) break;
                snap = store.getState();
              }
              if (snap.activeTabId !== imageTargetTabId || !snap.docToken) break;
              const targetTok = snap.docToken;
              try {
                const relPath = await desktopApi.copyDroppedImage(
                  payload.batchId,
                  targetTok,
                  imgPath,
                );
                const preMount = store.getState();
                if (preMount.activeTabId !== imageTargetTabId || preMount.docToken !== targetTok) {
                  break;
                }
                const mountedAfterCopy = await editorRef.current?.waitUntilMounted(
                  imageTargetTabId,
                  docSessionKeyRef.current,
                );
                const after = store.getState();
                if (after.activeTabId === imageTargetTabId && after.docToken === targetTok) {
                  const alt = getDisplayFileName(imgPath).replace(/\.[^.]+$/, '');
                  const inserted = mountedAfterCopy
                    ? (editorRef.current?.insertPastedImage(relPath, alt, imageTargetTabId) ?? false)
                    : false;
                  showTransientNotice(
                    inserted
                      ? `图片已插入 (${relPath})`
                      : `图片已存入 ${relPath}（编辑器未就绪，请手动插入）`,
                  );
                }
                if (!mountedAfterCopy) break;
              } catch (err) {
                await showAlert(err instanceof Error ? err.message : String(err));
              }
            }
          }
        } finally {
          void desktopApi.releaseDroppedBatch(payload.batchId).catch(() => {});
        }
      });
    },
    [
      enqueueTabOp,
      finalizeOutgoingBeforeSwitch,
      persistUiPrefsNow,
      restoreBackendActiveSession,
      showAlert,
      showTransientNotice,
      store,
      triggerOutgoingAutoSaveIfLeft,
    ],
  );

  const drainExternalOpenedFilesBody = useCallback(async (): Promise<void> => {
    for (let i = 0; i < 64; i++) {
      if (!licenseAllowedRef.current) break;
      const { activeTabId: outgoingTabId, sessionId: sessionBefore } = store.getState();
      const prepared = await finalizeOutgoingBeforeSwitch(outgoingTabId, 1, sessionBefore);
      if (!prepared) {
        pendingExternalOpenRef.current = true;
        break;
      }
      const outgoingLine = prepared.outgoingLine;
      const nextSid = sessionBefore + 1;
      let step;
      try {
        step = await desktopApi.takePendingOpenedDocument(nextSid);
      } catch (err) {
        await showAlert(err instanceof Error ? err.message : String(err));
        break;
      }
      if (step.status === 'empty' || step.status === 'deferred') {
        break;
      }
      if (step.status === 'failed') {
        if (step.error) {
          await showAlert(step.error);
        }
        if (!step.hasMore) break;
        continue;
      }
      if (step.document) {
        const finalized = await finalizeOutgoingBeforeSwitch(
          outgoingTabId,
          outgoingLine,
          sessionBefore,
        );
        if (!finalized) {
          if (step.hasMore) {
            pendingExternalOpenRef.current = true;
          }
          await restoreBackendActiveSession(outgoingTabId, nextSid, step.document.docToken);
          break;
        }
        const { supersededToken, remountRequired } = store.loadOpenedDocument(step.document, {
          explicitSessionId: nextSid,
          outgoingAnchorLine: finalized.outgoingLine,
        });
        if (supersededToken && !store.hasOtherTabWithToken(supersededToken)) {
          await desktopApi.releaseClosedTab(supersededToken).catch(() => {});
        }
        if (remountRequired) {
          setDocSessionKey((k) => k + 1);
        }
        triggerOutgoingAutoSaveIfLeft(outgoingTabId);
      }
      if (!step.hasMore) break;
    }
  }, [
    finalizeOutgoingBeforeSwitch,
    restoreBackendActiveSession,
    showAlert,
    store,
    triggerOutgoingAutoSaveIfLeft,
  ]);

  const drainExternalOpenedFiles = useCallback((): Promise<void> => {
    return enqueueTabOp(() => drainExternalOpenedFilesBody());
  }, [drainExternalOpenedFilesBody, enqueueTabOp]);

  // Deterministic startup sequence: prefs loaded + license explicitly allowed + external listener attached
  // -> restore last workspace folder & open tabs once -> drain queued CLI / macOS RunEvent::Opened files.
  useEffect(() => {
    if (!prefsLoaded || !externalListenerReady || !licenseStatus?.allowed) return;
    void enqueueTabOp(async () => {
      if (!startupRestoredRef.current) {
        let restoredApplied = false;
        try {
          try {
            const restoredDir = await desktopApi.restoreLastWorkspaceFolder();
            if (restoredDir) {
              store.restoreWorkspaceFolder(restoredDir, persistedFolderOpenRef.current);
            }
          } catch (err) {
            console.error('[App] restore last workspace folder failed:', err);
          }
          try {
            const sessionBefore = store.getState().sessionId;
            const nextSessionId = sessionBefore + 1;
            const restoredSession = await desktopApi.restoreSession(nextSessionId);
            const restoreStatus =
              restoredSession.restoreStatus ??
              (restoredSession.sessionOwned
                ? restoredSession.tabs.length > 0
                  ? 'restored'
                  : 'empty'
                : 'unowned');
            const restoreOwnedClean =
              restoredSession.sessionOwned &&
              (restoreStatus === 'restored' || restoreStatus === 'empty');
            sessionOwnedRef.current = restoreOwnedClean;
            if (restoreStatus === 'corrupt') {
              store.setStatusNotice('上次会话文件已损坏，已只读保留磁盘现场；请手动保存当前文档');
            }
            if (restoreOwnedClean && restoredSession.tabs.length > 0) {
              if (store.getState().sessionId === sessionBefore) {
                const applied = store.restoreSessionTabs(
                  restoredSession.tabs,
                  restoredSession.activeEntryId,
                  nextSessionId,
                );
                if (applied) {
                  restoredApplied = true;
                  const seeded = new Map<
                    string,
                    { draftId: string; revision: number; byteLen: number }
                  >();
                  for (const t of restoredSession.tabs) {
                    if (t.isDirty && t.draftId) {
                      seeded.set(t.entryId, {
                        draftId: t.draftId,
                        revision: Math.max(1, t.draftRevision || 1),
                        byteLen: t.byteLen,
                      });
                    }
                  }
                  persistedDraftsRef.current = seeded;
                  if (restoredSession.forcedSafeSourceMode) {
                    store.setStatusNotice('上次异常退出，已以安全源码模式恢复会话');
                  } else if (restoredSession.downgradedMissingFiles.length > 0) {
                    store.setStatusNotice(
                      `原文件 ${restoredSession.downgradedMissingFiles.join('、')} 已移动或删除，未保存草稿已恢复为未命名文档`,
                    );
                  }
                  setDocSessionKey((k) => k + 1);
                }
              } else {
                for (const doc of restoredSession.tabs) {
                  if (doc.docToken) {
                    await desktopApi.releaseClosedTab(doc.docToken).catch(() => {});
                  }
                }
              }
            }
          } catch (err) {
            sessionOwnedRef.current = false;
            console.error('[App] restore last session failed:', err);
          }
        } finally {
          const snap = store.getState();
          const curSig = computeSessionStructureSig(snap.tabs, snap.activeTabId);
          const hasOnlyUntouchedEmpty =
            !snap.anyDirty && snap.tabs.every((t) => !t.path && !t.docToken);
          lastPersistedSessionSigRef.current =
            restoredApplied || hasOnlyUntouchedEmpty ? curSig : null;
          startupRestoredRef.current = true;
          setSessionRestored(true);
        }
      }
      await drainExternalOpenedFilesBody();
      if (sessionOwnedRef.current) {
        const mounted = await editorRef.current?.waitUntilMounted(
          store.getState().activeTabId,
          docSessionKeyRef.current,
        );
        if (mounted) {
          void desktopApi.markSessionCleanBoot().catch(() => {});
        }
      }
    });
  }, [
    drainExternalOpenedFilesBody,
    enqueueTabOp,
    externalListenerReady,
    licenseStatus?.allowed,
    prefsLoaded,
    setDocSessionKey,
    store,
  ]);

  useEffect(() => {
    if (!sessionRestored) return;
    if (sessionStructureSig === lastPersistedSessionSigRef.current) return;
    void flushSessionNow();
  }, [flushSessionNow, sessionRestored, sessionStructureSig]);

  const handleMenuActionRef = useRef(handleMenuAction);
  handleMenuActionRef.current = handleMenuAction;
  const performSaveRef = useRef(performSave);
  performSaveRef.current = performSave;
  const handleOpenRecentPathRef = useRef(handleOpenRecentPath);
  handleOpenRecentPathRef.current = handleOpenRecentPath;
  const handleSelectTabRef = useRef(handleSelectTab);
  handleSelectTabRef.current = handleSelectTab;
  const handleNativeFileDropRef = useRef(handleNativeFileDrop);
  handleNativeFileDropRef.current = handleNativeFileDrop;
  const drainExternalOpenedFilesRef = useRef(drainExternalOpenedFiles);
  drainExternalOpenedFilesRef.current = drainExternalOpenedFiles;
  const flushSessionNowRef = useRef(flushSessionNow);
  flushSessionNowRef.current = flushSessionNow;

  useEffect(() => {
    let disposed = false;
    let unlistenMenu: (() => void) | undefined;
    let unlistenCloseCheck: (() => void) | undefined;
    let unlistenShowCloseConfirm: (() => void) | undefined;
    let unlistenOpenRecent: (() => void) | undefined;
    let unlistenDrop: (() => void) | undefined;
    let unlistenDragHover: (() => void) | undefined;
    let unlistenExternalOpen: (() => void) | undefined;

    void desktopApi
      .onMenuAction((id) => {
        if (id === 'edit.undo' || id === 'edit.redo') {
          const active = document.activeElement;
          if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
            document.execCommand(id === 'edit.undo' ? 'undo' : 'redo');
            return;
          }
        }
        if (id === 'file.close_tab') {
          if (activeDialogRef.current !== null || updateInstallingRef.current) return;
          if (updateModalOpenRef.current) {
            setUpdateModalOpen(false);
            return;
          }
          if (shortcutsOpenRef.current) {
            setShortcutsOpen(false);
            return;
          }
          if (licenseModalOpenRef.current && !licenseLockedRef.current) {
            setLicenseModalOpen(false);
            return;
          }
          if (licenseLockedRef.current || closeConfirmOpenRef.current) {
            void desktopApi.windowClose();
            return;
          }
        }
        if (licenseLockedRef.current && id !== 'help.license' && id !== 'help.check_update') {
          return;
        }
        if (
          closeHandshakeActiveRef.current ||
          activeDialogRef.current !== null ||
          closeConfirmOpenRef.current ||
          shortcutsOpenRef.current ||
          licenseModalOpenRef.current ||
          updateModalOpenRef.current ||
          updateInstallingRef.current
        ) {
          return;
        }
        void handleMenuActionRef.current(id);
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenMenu = fn;
      });

    void desktopApi
      .onCloseCheckRequest(async ({ handshakeId, quitWholeApp }) => {
        closeHandshakeActiveRef.current = true;
        try {
          if (licenseLockedRef.current) {
            const snap = store.getState();
            await desktopApi.finishClosePrecheck({
              handshakeId,
              sessionId: snap.sessionId,
              revision: snap.revision,
              savedRevision: snap.savedRevision,
              isDirty: snap.anyDirty,
              needsConfirm: snap.anyDirty,
              quitWholeApp,
            });
            return;
          }
          let flushRes = { ok: false, allDirtyPersisted: false };
          let snap = store.getState();
          for (let attempt = 0; attempt < 2; attempt++) {
            await editorRef.current?.waitUntilSettledAndSync();
            editorRef.current?.captureViewState();
            flushRes = await flushSessionNowRef.current({ forClose: true });
            snap = store.getState();
            if (
              !flushRes.ok ||
              licenseLockedRef.current ||
              (flushRes.allDirtyPersisted &&
                isSessionDiskStateSynced(snap.tabs, persistedDraftsRef.current))
            ) {
              break;
            }
          }
          const diskSynced = isSessionDiskStateSynced(snap.tabs, persistedDraftsRef.current);
          const needsConfirm =
            snap.anyDirty &&
            (!flushRes.ok ||
              !flushRes.allDirtyPersisted ||
              !diskSynced ||
              licenseLockedRef.current);
          await desktopApi.finishClosePrecheck({
            handshakeId,
            sessionId: snap.sessionId,
            revision: snap.revision,
            savedRevision: snap.savedRevision,
            isDirty: snap.anyDirty,
            needsConfirm,
            quitWholeApp,
          });
        } catch {
          await desktopApi.cancelClosePrompt();
        } finally {
          closeHandshakeActiveRef.current = false;
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenCloseCheck = fn;
      });

    void desktopApi
      .onShowCloseConfirm((quitWholeApp) => {
        if (!disposed) {
          setCloseConfirm((prev) =>
            prev.open ? prev : { open: true, quitWholeApp, saving: false },
          );
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenShowCloseConfirm = fn;
      });

    void desktopApi
      .onOpenRecentPath((recentPath) => {
        if (
          disposed ||
          closeHandshakeActiveRef.current ||
          licenseLockedRef.current ||
          activeDialogRef.current !== null ||
          closeConfirmOpenRef.current ||
          shortcutsOpenRef.current ||
          licenseModalOpenRef.current ||
          updateModalOpenRef.current ||
          updateInstallingRef.current
        ) {
          return;
        }
        void handleOpenRecentPathRef.current(recentPath);
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenOpenRecent = fn;
      });

    void desktopApi
      .onNativeFileDrop((payload) => {
        if (
          licenseLockedRef.current ||
          activeDialogRef.current !== null ||
          closeConfirmOpenRef.current ||
          updateInstallingRef.current
        ) {
          void desktopApi.releaseDroppedBatch(payload.batchId).catch(() => {});
          return;
        }
        handleNativeFileDropRef.current(payload);
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenDrop = fn;
      });

    void desktopApi
      .onDragHover((hovering) => {
        if (!disposed) setDragHovering(licenseLockedRef.current ? false : hovering);
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenDragHover = fn;
      });

    void desktopApi
      .onExternalFilesOpened(() => {
        if (disposed) return;
        if (
          licenseAllowedRef.current &&
          startupRestoredRef.current &&
          activeDialogRef.current === null &&
          !closeConfirmOpenRef.current &&
          !updateInstallingRef.current
        ) {
          pendingExternalOpenRef.current = false;
          void drainExternalOpenedFilesRef.current();
        } else {
          pendingExternalOpenRef.current = true;
        }
      })
      .then((fn) => {
        if (disposed) {
          fn();
          return;
        }
        unlistenExternalOpen = fn;
        setExternalListenerReady(true);
      });

    return () => {
      disposed = true;
      unlistenMenu?.();
      unlistenCloseCheck?.();
      unlistenShowCloseConfirm?.();
      unlistenOpenRecent?.();
      unlistenDrop?.();
      unlistenDragHover?.();
      unlistenExternalOpen?.();
    };
  }, [setUpdateModalOpen, store, updateInstallingRef, updateModalOpenRef]);

  const maybeResumePendingExternalOpen = useCallback(() => {
    if (
      pendingExternalOpenRef.current &&
      startupRestoredRef.current &&
      licenseAllowedRef.current &&
      activeDialogRef.current === null &&
      !closeConfirmOpenRef.current &&
      !updateInstallingRef.current &&
      !store.getState().hasUncommittedDraft &&
      !editorRef.current?.isComposing()
    ) {
      pendingExternalOpenRef.current = false;
      void drainExternalOpenedFiles();
    }
  }, [drainExternalOpenedFiles, store, updateInstallingRef]);

  // Auto-drain deferred OS external-open requests as soon as blocking modals / startup / draft gates clear.
  useEffect(() => {
    maybeResumePendingExternalOpen();
  }, [
    activeDialog,
    closeConfirm.open,
    licenseStatus?.allowed,
    maybeResumePendingExternalOpen,
    sessionRestored,
    state.activeTabId,
    state.hasUncommittedDraft,
    updateInstalling,
  ]);

  const clampPanelWidth = useCallback(
    (requested: number, which: 'left' | 'right') => {
      const snap = store.getState();
      const MIN_CENTER_PX = 260;
      const otherWidth =
        which === 'left'
          ? snap.folderPanelOpen
            ? snap.folderPanelWidth
            : 0
          : snap.sidebarOpen
            ? snap.sidebarWidth
            : 0;
      const maxBudget = Math.max(150, window.innerWidth - MIN_CENTER_PX - otherWidth);
      return Math.max(150, Math.min(requested, maxBudget));
    },
    [store],
  );

  useEffect(() => {
    const enforceCenterBudget = () => {
      const snap = store.getState();
      const MIN_PANEL = 150;
      const MIN_CENTER = 260;
      const maxTotal = Math.max(0, window.innerWidth - MIN_CENTER);
      let nextLeft = snap.sidebarOpen ? snap.sidebarWidth : 0;
      let nextRight = snap.folderPanelOpen ? snap.folderPanelWidth : 0;
      let excess = nextLeft + nextRight - maxTotal;
      if (excess <= 0) return;

      if (snap.sidebarOpen && snap.folderPanelOpen) {
        const leftSlack = Math.max(0, nextLeft - MIN_PANEL);
        const rightSlack = Math.max(0, nextRight - MIN_PANEL);
        const shrinkLeft = Math.min(leftSlack, Math.floor(excess / 2));
        nextLeft -= shrinkLeft;
        excess -= shrinkLeft;
        const shrinkRight = Math.min(rightSlack, excess);
        nextRight -= shrinkRight;
        excess -= shrinkRight;
        if (excess > 0) {
          const extraLeft = Math.min(Math.max(0, nextLeft - MIN_PANEL), excess);
          nextLeft -= extraLeft;
        }
        store.setSidebarWidth(nextLeft);
        store.setFolderPanelWidth(nextRight);
      } else if (snap.folderPanelOpen) {
        store.setFolderPanelWidth(Math.max(MIN_PANEL, nextRight - excess));
      } else if (snap.sidebarOpen) {
        store.setSidebarWidth(Math.max(MIN_PANEL, nextLeft - excess));
      }
    };
    window.addEventListener('resize', enforceCenterBudget);
    enforceCenterBudget();
    return () => window.removeEventListener('resize', enforceCenterBudget);
  }, [state.folderPanelOpen, state.sidebarOpen, store]);

  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        if (
          licenseLockedRef.current ||
          activeDialogRef.current !== null ||
          closeConfirmOpenRef.current ||
          shortcutsOpenRef.current ||
          licenseModalOpenRef.current ||
          updateModalOpenRef.current ||
          updateInstallingRef.current
        ) {
          return;
        }
        e.preventDefault();
        if (e.deltaY === 0) return;
        const prevZoom = store.getState().zoomPercent;
        store.adjustZoom(e.deltaY < 0 ? 10 : -10);
        if (store.getState().zoomPercent === prevZoom) return;
        if (wheelZoomSaveTimerRef.current !== null) {
          clearTimeout(wheelZoomSaveTimerRef.current);
        }
        wheelZoomSaveTimerRef.current = setTimeout(() => {
          wheelZoomSaveTimerRef.current = null;
          persistUiPrefsNow();
        }, 300);
      }
    };
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => window.removeEventListener('wheel', onWheel);
  }, [persistUiPrefsNow, store]);

  useEffect(() => {
    const freezeDuringCloseHandshake = (e: Event) => {
      if (!closeHandshakeActiveRef.current) return;
      e.preventDefault();
      e.stopPropagation();
    };
    const frozenEvents = ['keydown', 'beforeinput', 'paste', 'drop', 'mousedown', 'click'] as const;
    for (const ev of frozenEvents) {
      window.addEventListener(ev, freezeDuringCloseHandshake, true);
    }
    return () => {
      for (const ev of frozenEvents) {
        window.removeEventListener(ev, freezeDuringCloseHandshake, true);
      }
    };
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        activeDialog !== null ||
        licenseModalOpen ||
        updateModalOpen ||
        updateInstalling
      ) {
        return;
      }
      if (closeConfirm.open) {
        if ((e.metaKey || e.ctrlKey) && (e.key === 'w' || e.key === 'W') && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          void desktopApi.windowClose();
        }
        return;
      }
      if (licenseLocked) {
        if ((e.metaKey || e.ctrlKey) && (e.key === 'w' || e.key === 'W') && !e.shiftKey && !e.altKey) {
          e.preventDefault();
          void desktopApi.windowClose();
        }
        return;
      }
      if (e.key === 'F1') {
        if (isTauriRuntime() && isMacPlatform()) {
          return;
        }
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (shortcutsOpen) {
        return;
      }
      if (e.defaultPrevented) return;

      const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const inAuxiliaryField = Boolean(
        activeEl &&
          (activeEl.tagName === 'INPUT' ||
            activeEl.tagName === 'TEXTAREA' ||
            activeEl.closest(
              '.typeveil-codeblock, .typeveil-math-block, .typeveil-math-inline, .typeveil-html-node, .typeveil-link-popover, .find-replace-bar, .folder-drawer',
            )),
      );

      // Ctrl+Tab / Ctrl+Shift+Tab -> switch open tabs on all platforms!
      if (e.ctrlKey && e.key === 'Tab' && !e.altKey) {
        e.preventDefault();
        const snap = store.getState();
        if (snap.tabs.length > 1) {
          const curIdx = snap.tabs.findIndex((t) => t.tabId === snap.activeTabId);
          const step = e.shiftKey ? -1 : 1;
          const nextIdx = (curIdx + step + snap.tabs.length) % snap.tabs.length;
          void handleSelectTab(snap.tabs[nextIdx].tabId);
        }
        return;
      }

      if (isTauriRuntime() && isMacPlatform()) {
        return;
      }

      if (e.key === 'F8' && !inAuxiliaryField) {
        e.preventDefault();
        void handleMenuAction('view.toggle_focus');
        return;
      }
      if (e.key === 'F9' && !inAuxiliaryField) {
        e.preventDefault();
        void handleMenuAction('view.toggle_typewriter');
        return;
      }

      if (
        !inAuxiliaryField &&
        e.altKey &&
        e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        (e.key === '5' || e.code === 'Digit5')
      ) {
        e.preventDefault();
        void handleMenuAction('fmt.strike');
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;

      if (e.shiftKey && !e.altKey && (e.code === 'Digit1' || e.key === '!')) {
        e.preventDefault();
        void handleMenuAction('view.show_outline');
        return;
      }
      if (e.shiftKey && !e.altKey && (e.code === 'Digit2' || e.key === '@')) {
        e.preventDefault();
        void handleMenuAction('view.toggle_folder_panel');
        return;
      }

      if ((e.key === 'w' || e.key === 'W') && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('file.close_tab');
      } else if ((e.key === 'q' || e.key === 'Q') && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void desktopApi.windowClose();
      } else if (e.key === '/' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('view.toggle_source');
      } else if ((e.key === 'f' || e.key === 'F') && e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('edit.global_search');
      } else if ((e.key === 'f' || e.key === 'F') && !e.shiftKey) {
        e.preventDefault();
        void handleMenuAction(e.altKey ? 'edit.replace' : 'edit.find');
      } else if ((e.key === 'h' || e.key === 'H') && !e.shiftKey && !e.altKey && !isMacPlatform()) {
        e.preventDefault();
        void handleMenuAction('edit.replace');
      } else if ((e.key === 's' || e.key === 'S') && !e.altKey) {
        e.preventDefault();
        void handleMenuAction(e.shiftKey ? 'file.save_as' : 'file.save');
      } else if ((e.key === 'o' || e.key === 'O') && !e.altKey) {
        e.preventDefault();
        void handleMenuAction(e.shiftKey ? 'file.open_folder' : 'file.open');
      } else if ((e.key === 'n' || e.key === 'N') && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('file.new');
      } else if ((e.key === 'L' || e.key === 'l') && e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('view.toggle_sidebar');
      } else if ((e.key === 'p' || e.key === 'P') && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('file.export_pdf');
      } else if ((e.key === '=' || e.key === '+') && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('view.zoom_in');
      } else if (e.key === '-' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('view.zoom_out');
      } else if (
        (e.key === 'c' || e.key === 'C') &&
        e.shiftKey &&
        !e.altKey &&
        (!inAuxiliaryField ||
          Boolean(
            activeEl?.closest(
              '.typeveil-codeblock-cm .cm-content, [data-typeveil-html-node][data-html-kind="render"] [data-typeveil-html-preview]',
            ),
          ))
      ) {
        e.preventDefault();
        void handleMenuAction('edit.copy_html');
      } else if (inAuxiliaryField) {
        return;
      } else if ((e.key === 'y' || e.key === 'Y') && !e.shiftKey && !e.altKey && !isMacPlatform()) {
        e.preventDefault();
        void handleMenuAction('edit.redo');
      } else if (['1', '2', '3', '4', '5', '6'].includes(e.key) && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction(`para.h${e.key}`);
      } else if (e.key === '0' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('para.paragraph');
      } else if ((e.key === 'b' || e.key === 'B') && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('fmt.bold');
      } else if ((e.key === 'i' || e.key === 'I') && !e.altKey) {
        e.preventDefault();
        void handleMenuAction(e.shiftKey ? 'fmt.image' : 'fmt.italic');
      } else if (
        (e.key === '`' || e.code === 'Backquote') &&
        e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        e.preventDefault();
        void handleMenuAction('fmt.code');
      } else if ((e.key === 'k' || e.key === 'K') && !e.altKey) {
        e.preventDefault();
        void handleMenuAction(e.shiftKey ? 'para.codeblock' : 'fmt.link');
      } else if (e.key === '\\' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('fmt.clear');
      } else if ((e.key === 'm' || e.key === 'M') && e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('para.mathblock');
      } else if (
        isMacPlatform()
          ? (e.code === 'KeyQ' || e.key === 'q' || e.key === 'Q') &&
            e.metaKey &&
            e.altKey &&
            !e.shiftKey &&
            !e.ctrlKey
          : (e.key === 'q' || e.key === 'Q') && e.shiftKey && !e.altKey
      ) {
        e.preventDefault();
        void handleMenuAction('para.quote');
      } else if ((e.key === ']' || e.code === 'BracketRight') && e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('para.ul');
      } else if ((e.key === '[' || e.code === 'BracketLeft') && e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('para.ol');
      } else if ((e.key === 'x' || e.key === 'X') && e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('para.task');
      } else if ((e.key === 't' || e.key === 'T') && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        void handleMenuAction('para.table');
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeDialog,
    closeConfirm.open,
    handleMenuAction,
    handleSelectTab,
    licenseLocked,
    licenseModalOpen,
    shortcutsOpen,
    store,
    updateInstalling,
    updateModalOpen,
  ]);

  useEffect(() => {
    const onFocus = async () => {
      if (externalCheckInFlightRef.current) return;
      externalCheckInFlightRef.current = true;
      try {
        void desktopApi
          .getLicenseStatus()
          .then(async (status) => {
            let nextStatus = status;
            if (!status.allowed && !licenseLockedRef.current) {
              let backupFailed = false;
              try {
                await editorRef.current?.waitUntilSettledAndSync();
                editorRef.current?.captureViewState();
                const backupRes = await flushSessionNowRef.current({
                  forClose: true,
                  allowDuringLock: true,
                });
                if (store.getState().anyDirty && (!backupRes.ok || !backupRes.allDirtyPersisted)) {
                  backupFailed = true;
                }
              } catch {
                if (store.getState().anyDirty) {
                  backupFailed = true;
                }
              }
              if (backupFailed) {
                const warn =
                  '警告：部分未保存修改未能写入本地草稿备份，激活恢复前请勿强制退出。';
                nextStatus = {
                  ...status,
                  reason: status.reason ? `${status.reason}\n${warn}` : warn,
                };
              }
            }
            setLicenseStatus(nextStatus);
          })
          .catch(() => {});

        if (licenseLockedRef.current) return;

        void desktopApi
          .listCustomThemes()
          .then((list) => store.setCustomThemes(list))
          .catch(() => {});

        await saveChainRef.current.catch(() => {});
        const startSnap = store.getState();
        if (!startSnap.path || !startSnap.docToken || startSnap.mtimeMs === null) return;
        const targetTabId = startSnap.activeTabId;
        const targetPath = startSnap.path;
        const tokenAtStart = startSnap.docToken;
        const startMtimeMs = startSnap.mtimeMs;

        const check = await desktopApi.checkExternalChange(
          tokenAtStart,
          startMtimeMs,
          targetPath,
        );
        if (check.checkFailed || !check.changed || !check.exists) return;

        const diskMtime = check.currentMtimeMs ?? -1;
        if (
          diskMtime >= 0 &&
          dismissedExternalMtimeRef.current.get(tokenAtStart) === diskMtime
        ) {
          return;
        }

        await saveChainRef.current.catch(() => {});
        const afterCheck = store.getState();
        if (
          afterCheck.activeTabId !== targetTabId ||
          afterCheck.path !== targetPath ||
          afterCheck.docToken !== tokenAtStart ||
          afterCheck.mtimeMs !== startMtimeMs
        ) {
          return;
        }

        const hasLiveAuxiliaryInput = () =>
          Boolean(
            editorRef.current?.isComposing() ||
              document.activeElement?.closest('.typeveil-codeblock-lang'),
          );

        if (!afterCheck.isDirty && !afterCheck.hasUncommittedDraft) {
          if (hasLiveAuxiliaryInput()) {
            return;
          }
          const revBeforeRead = afterCheck.revision;
          const doc = await desktopApi.peekCurrentDocument(tokenAtStart, targetPath);
          const postRead = store.getState();
          if (
            !hasLiveAuxiliaryInput() &&
            doc.docToken === tokenAtStart &&
            postRead.activeTabId === targetTabId &&
            postRead.docToken === tokenAtStart &&
            postRead.mtimeMs === startMtimeMs &&
            !postRead.isDirty &&
            !postRead.hasUncommittedDraft &&
            postRead.revision === revBeforeRead
          ) {
            store.applyExternalReload(doc);
            setDocSessionKey((k) => k + 1);
            void flushSessionNowRef.current();
            showTransientNotice('已同步外部文件更新');
          }
        } else if (
          await showConfirm('文件在外部已被修改，是否丢弃当前未保存内容并重新加载磁盘版本？', {
            title: '外部修改冲突',
            confirmLabel: '丢弃并重新加载',
            danger: true,
          })
        ) {
          await editorRef.current?.waitUntilSettledAndSync(targetTabId);
          const confirmedSnap = store.getState();
          if (
            confirmedSnap.activeTabId !== targetTabId ||
            confirmedSnap.path !== targetPath ||
            confirmedSnap.docToken !== tokenAtStart ||
            confirmedSnap.mtimeMs !== startMtimeMs
          ) {
            return;
          }
          const revAtConfirm = confirmedSnap.revision;
          const hadDraftAtConfirm = confirmedSnap.hasUncommittedDraft;
          const inputSeqAtConfirm = editorInputSeqRef.current;
          const doc = await desktopApi.peekCurrentDocument(tokenAtStart, targetPath);
          const preFlushSnap = store.getState();
          if (
            hasLiveAuxiliaryInput() ||
            preFlushSnap.activeTabId !== targetTabId ||
            preFlushSnap.path !== targetPath ||
            preFlushSnap.docToken !== tokenAtStart ||
            preFlushSnap.mtimeMs !== startMtimeMs ||
            preFlushSnap.hasUncommittedDraft !== hadDraftAtConfirm ||
            editorInputSeqRef.current !== inputSeqAtConfirm ||
            preFlushSnap.revision !== revAtConfirm
          ) {
            return;
          }
          await editorRef.current?.waitUntilSettledAndSync(targetTabId);
          const postRead = store.getState();
          if (
            !hasLiveAuxiliaryInput() &&
            doc.docToken === tokenAtStart &&
            postRead.activeTabId === targetTabId &&
            postRead.path === targetPath &&
            postRead.docToken === tokenAtStart &&
            postRead.mtimeMs === startMtimeMs &&
            postRead.hasUncommittedDraft === hadDraftAtConfirm &&
            editorInputSeqRef.current === inputSeqAtConfirm &&
            postRead.revision === revAtConfirm
          ) {
            dismissedExternalMtimeRef.current.delete(tokenAtStart);
            store.applyExternalReload(doc);
            setDocSessionKey((k) => k + 1);
            void flushSessionNowRef.current();
            showTransientNotice('已重新加载磁盘版本');
          }
        } else if (diskMtime >= 0) {
          // User declined reload for this exact disk mtime — do not re-prompt until disk changes again.
          dismissedExternalMtimeRef.current.set(tokenAtStart, diskMtime);
        }
      } catch {
        // Non-blocking focus check; do not interrupt active editing.
      } finally {
        externalCheckInFlightRef.current = false;
      }
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [showConfirm, showTransientNotice, store]);

  const dirtyTabCount = useMemo(
    () => state.tabs.reduce((acc, t) => (t.isDirty ? acc + 1 : acc), 0),
    [state.tabs],
  );
  const handleTitleOpenRecent = useCallback(
    (p: string) => {
      void handleOpenRecentPath(p);
    },
    [handleOpenRecentPath],
  );
  const handleClearRecentFilesClick = useCallback(() => {
    void handleMenuAction('file.clear_recent');
  }, [handleMenuAction]);
  const handleMenuActionSync = useCallback(
    (id: string) => {
      void handleMenuAction(id);
    },
    [handleMenuAction],
  );
  const handleFindQueryChange = useCallback((q: string) => {
    setFindQuery(q);
    setActiveMatchIndex(0);
  }, []);
  const handleToggleCaseSensitive = useCallback(() => {
    setCaseSensitive((v) => !v);
    setActiveMatchIndex(0);
  }, []);
  const handleToggleShowReplace = useCallback(() => setShowReplace((v) => !v), []);
  const handleReplaceCurrent = useCallback(() => executeReplace(false), [executeReplace]);
  const handleReplaceAll = useCallback(() => executeReplace(true), [executeReplace]);
  const handleCloseCtxMenu = useCallback(
    () => setCtxMenu((prev) => ({ ...prev, open: false })),
    [],
  );
  const handleCloseShortcuts = useCallback(() => setShortcutsOpen(false), []);
  const handleOpenShortcuts = useCallback(() => setShortcutsOpen(true), []);
  const handleOpenLicenseModal = useCallback(() => setLicenseModalOpen(true), []);
  const handleCloseLicenseModal = useCallback(() => setLicenseModalOpen(false), []);
  const handleLicenseActivated = useCallback(
    (next: LicenseStatusPayload) => {
      licenseLockedRef.current = !next.allowed;
      licenseAllowedRef.current = Boolean(next.allowed);
      setLicenseStatus(next);
      setLicenseModalOpen(false);
      showTransientNotice(`激活成功（编号 ${next.licenseId ?? ''}，${next.expireDate ?? '永久授权'}）`);
    },
    [showTransientNotice],
  );
  const handleOpenReleasePage = useCallback((url: string) => {
    void desktopApi.openExternalUrl(url);
  }, []);
  const handleResizeSidebar = useCallback(
    (w: number) => store.setSidebarWidth(clampPanelWidth(w, 'left')),
    [clampPanelWidth, store],
  );
  const handleJumpHeading = useCallback(
    (idx: number, line: number) => {
      store.setActiveHeadingIndex(idx);
      editorRef.current?.jumpToTocItem(idx, line);
    },
    [store],
  );
  const handleSelectTabSync = useCallback(
    (tid: string) => {
      void handleSelectTab(tid);
    },
    [handleSelectTab],
  );
  const handleCloseTabSync = useCallback(
    (tid: string) => {
      void handleCloseTab(tid);
    },
    [handleCloseTab],
  );
  const handleNewTabClick = useCallback(() => {
    void handleMenuAction('file.new');
  }, [handleMenuAction]);
  const handleSearchStatsUpdate = useCallback((s: { total: number; activeIndex: number }) => {
    setTotalMatches(s.total);
    setActiveMatchIndex(s.activeIndex);
  }, []);
  const handlePasteImageSync = useCallback(
    (file: File, ownerTabId: string) => {
      void handlePasteImageFile(file, ownerTabId);
    },
    [handlePasteImageFile],
  );
  const handleCloseFolderDrawer = useCallback(() => {
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusInDrawer = Boolean(activeEl?.closest('.folder-drawer'));
    store.setFolderPanelOpen(false);
    persistUiPrefsNow();
    if (focusInDrawer) {
      editorRef.current?.focusActiveEditor();
    }
  }, [persistUiPrefsNow, store]);
  const handleResizeFolderDrawer = useCallback(
    (w: number) => store.setFolderPanelWidth(clampPanelWidth(w, 'right')),
    [clampPanelWidth, store],
  );
  const handleOpenFilePathSync = useCallback(
    (p: string) => {
      void handleOpenByPath(p);
    },
    [handleOpenByPath],
  );
  const handleRequestOpenFolderDialog = useCallback(() => {
    void handleMenuAction('file.open_folder');
  }, [handleMenuAction]);
  const handleToggleSidebarBtn = useCallback(() => {
    void handleMenuAction('view.toggle_sidebar');
  }, [handleMenuAction]);
  const effectiveSearchDir = customSearchDir ?? state.workspaceDir;

  const handleChangeDrawerTab = useCallback((tab: 'files' | 'search') => {
    setDrawerTab(tab);
    if (tab === 'search') {
      setGlobalSearchFocusSeq((n) => n + 1);
    }
  }, []);

  const handleSearchInDir = useCallback(
    (dirPath: string | null) => {
      openGlobalSearch(dirPath);
    },
    [openGlobalSearch],
  );

  const handlePickSearchFolder = useCallback(() => {
    if (pickingSearchFolderRef.current) return;
    pickingSearchFolderRef.current = true;
    void (async () => {
      try {
        const picked = await desktopApi.pickSearchFolder(
          customSearchDirRef.current ?? store.getState().workspaceDir,
        );
        if (picked) {
          const wsDir = store.getState().workspaceDir;
          if (wsDir && normalizeFsPathForMatch(picked) === normalizeFsPathForMatch(wsDir)) {
            setCustomSearchDir(null);
            void desktopApi.clearSearchFolder().catch(() => {});
          } else {
            setCustomSearchDir(picked);
          }
          setDrawerTab('search');
          if (!store.getState().folderPanelOpen) {
            store.setFolderPanelOpen(true);
            persistUiPrefsNow();
          }
          setGlobalSearchFocusSeq((n) => n + 1);
        }
      } catch (err) {
        await showAlert(err instanceof Error ? err.message : String(err));
      } finally {
        pickingSearchFolderRef.current = false;
      }
    })();
  }, [persistUiPrefsNow, showAlert, store]);

  const handleResetSearchToWorkspace = useCallback(() => {
    setCustomSearchDir(null);
    void desktopApi.clearSearchFolder().catch(() => {});
    setGlobalSearchFocusSeq((n) => n + 1);
  }, []);

  const handleSyncBeforeSearch = useCallback(() => {
    editorRef.current?.syncNow();
    return store.getState().tabs;
  }, [store]);

  const handleSelectGlobalSearchMatch = useCallback(
    (selection: GlobalSearchMatchSelection) => {
      const seq = ++globalJumpSeqRef.current;
      void (async () => {
        await handleOpenByPath(selection.path);
        if (seq !== globalJumpSeqRef.current) return;
        const snap = store.getState();
        const activeTab = store.getTabById(snap.activeTabId);
        if (
          !activeTab ||
          !activeTab.path ||
          normalizeFsPathForMatch(activeTab.path) !== normalizeFsPathForMatch(selection.path)
        ) {
          return;
        }
        await editorRef.current?.waitUntilMounted(snap.activeTabId, docSessionKeyRef.current);
        if (seq !== globalJumpSeqRef.current) return;
        const afterSnap = store.getState();
        if (afterSnap.activeTabId !== snap.activeTabId) return;
        const res = editorRef.current?.jumpToSearchMatch({
          query: selection.query,
          caseSensitive: selection.caseSensitive,
          wholeWord: selection.wholeWord,
          line: selection.line,
          col: selection.col,
          matchLen: selection.matchLen,
          lineText: selection.lineText,
          occurrenceInFile: selection.occurrenceInFile,
          totalLines: afterSnap.stats.lines,
        });
        setHasGlobalJumpHighlight(Boolean(res?.found));
        if (res && !res.found && afterSnap.mode === 'rich') {
          showTransientNotice(
            `匹配位于 Markdown 源码语法中，按 ${isMacPlatform() ? '⌘/' : 'Ctrl+/'} 切换源码模式查看`,
          );
        }
      })();
    },
    [handleOpenByPath, showTransientNotice, store],
  );

  const handleToggleFolderPanelBtn = useCallback(() => {
    if (store.getState().folderPanelOpen && drawerTab === 'search') {
      setDrawerTab('files');
      return;
    }
    void handleMenuAction('view.toggle_folder_panel');
  }, [drawerTab, handleMenuAction, store]);

  const handleToggleGlobalSearchBtn = useCallback(() => {
    if (store.getState().folderPanelOpen && drawerTab === 'search') {
      handleCloseFolderDrawer();
      return;
    }
    openGlobalSearch(undefined);
  }, [drawerTab, handleCloseFolderDrawer, openGlobalSearch, store]);
  const handleToggleSourceBtn = useCallback(() => {
    void handleMenuAction('view.toggle_source');
  }, [handleMenuAction]);
  const handleToggleFocusBtn = useCallback(() => store.toggleFocusMode(), [store]);
  const handleToggleTypewriterBtn = useCallback(() => store.toggleTypewriterMode(), [store]);
  const handleToggleAutoSaveBtn = useCallback(() => {
    void handleMenuAction('file.toggle_autosave');
  }, [handleMenuAction]);
  const handleResetZoomBtn = useCallback(() => {
    void handleMenuAction('view.zoom_reset');
  }, [handleMenuAction]);
  const handleOpenThemePopover = useCallback(() => {
    void desktopApi
      .listCustomThemes()
      .then((list) => store.setCustomThemes(list))
      .catch(() => {});
  }, [store]);

  return (
    <div
      className={`app-shell ${printStagingHtml ? 'has-print-staging' : ''} ${dragHovering ? 'drag-hover-active' : ''}`}
      onDragOver={(e) => {
        if (!isTauriRuntime() && e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
        }
      }}
      onDrop={(e) => {
        if (isTauriRuntime()) return;
        const files = e.dataTransfer?.files;
        if (!files || files.length === 0) return;
        const mdFiles = Array.from(files).filter((f) => /\.(md|markdown|mdown|txt)$/i.test(f.name));
        if (mdFiles.length === 0) return;
        e.preventDefault();
        void enqueueTabOp(async () => {
          for (const f of mdFiles) {
            const { activeTabId: outgoingTabId, sessionId: sessionBefore } = store.getState();
            const prepared = await finalizeOutgoingBeforeSwitch(outgoingTabId, 1, sessionBefore);
            if (!prepared) {
              break;
            }
            const outgoingLine = prepared.outgoingLine;
            const text = await f.text();
            const nextSid = sessionBefore + 1;
            await desktopApi.activateOpenTab(nextSid, null);
            const finalized = await finalizeOutgoingBeforeSwitch(
              outgoingTabId,
              outgoingLine,
              sessionBefore,
            );
            if (!finalized) {
              await restoreBackendActiveSession(outgoingTabId, nextSid);
              break;
            }
            store.createNewTab(nextSid, finalized.outgoingLine);
            store.applyUserEdit(text, 'source');
            setDocSessionKey((k) => k + 1);
            triggerOutgoingAutoSaveIfLeft(outgoingTabId);
          }
        });
      }}
    >
      <TitleBar
        activeFileName={licenseLocked ? '需要激活' : fileName}
        locked={licenseLocked}
        sidebarOpen={state.sidebarOpen}
        folderPanelOpen={state.folderPanelOpen}
        mode={state.mode}
        focusMode={state.focusMode}
        typewriterMode={state.typewriterMode}
        autoSave={state.autoSave}
        theme={state.theme}
        customThemes={state.customThemes}
        recentFiles={state.recentFiles}
        onOpenRecentPath={handleTitleOpenRecent}
        onClearRecentFiles={handleClearRecentFilesClick}
        onSelectTheme={applyAndPersistUserTheme}
        onMenuAction={handleMenuActionSync}
      />

      <FindReplaceBar
        open={!licenseLocked && findOpen}
        showReplace={showReplace}
        query={findQuery}
        replacement={replaceText}
        caseSensitive={caseSensitive}
        activeIndex={activeMatchIndex}
        totalMatches={totalMatches}
        focusTrigger={findFocusSeq}
        onChangeQuery={handleFindQueryChange}
        onChangeReplacement={setReplaceText}
        onToggleCaseSensitive={handleToggleCaseSensitive}
        onToggleShowReplace={handleToggleShowReplace}
        onStepMatch={stepSearchMatch}
        onReplaceCurrent={handleReplaceCurrent}
        onReplaceAll={handleReplaceAll}
        onClose={closeFindBar}
      />

      <ContextMenu
        open={ctxMenu.open}
        x={ctxMenu.x}
        y={ctxMenu.y}
        inTable={ctxMenu.inTable}
        onAction={handleMenuActionSync}
        onClose={handleCloseCtxMenu}
      />

      <ShortcutsModal open={!licenseLocked && shortcutsOpen} onClose={handleCloseShortcuts} />

      <CloseConfirmModal
        open={closeConfirm.open}
        dirtyCount={dirtyTabCount}
        saving={closeConfirm.saving}
        onCancel={() => {
          setCloseConfirm({ open: false, quitWholeApp: false, saving: false });
          void desktopApi.cancelClosePrompt();
        }}
        onDiscardAndClose={() => {
          if (closeSavingRef.current || closeConfirm.saving) return;
          closeSavingRef.current = true;
          const quitApp = closeConfirm.quitWholeApp;
          setCloseConfirm((prev) => ({ ...prev, saving: true }));
          void (async () => {
            try {
              await flushSessionNow({ forClose: true, discardAllDirty: true });
              if (isMacPlatform() && !quitApp) {
                const { droppedTokens, nextActiveDocToken } = store.discardAllDirtyChanges();
                const nextSid = store.getState().sessionId;
                await desktopApi.activateOpenTab(nextSid, nextActiveDocToken).catch(() => {});
                for (const tok of droppedTokens) {
                  if (!store.hasOtherTabWithToken(tok)) {
                    await desktopApi.releaseClosedTab(tok).catch(() => {});
                  }
                }
                setDocSessionKey((k) => k + 1);
              }
            } finally {
              closeSavingRef.current = false;
              setCloseConfirm({ open: false, quitWholeApp: false, saving: false });
            }
            await desktopApi.confirmForceClose(quitApp);
          })();
        }}
        onSaveAndClose={() => {
          if (closeSavingRef.current || closeConfirm.saving) return;
          closeSavingRef.current = true;
          const quitApp = closeConfirm.quitWholeApp;
          setCloseConfirm((prev) => ({ ...prev, saving: true }));
          void (async () => {
            try {
              const allSaved = await saveAllDirtyTabs();
              if (allSaved && !store.getState().anyDirty) {
                await flushSessionNow({ forClose: true });
                setCloseConfirm({ open: false, quitWholeApp: false, saving: false });
                await desktopApi.confirmForceClose(quitApp);
              } else {
                setCloseConfirm({ open: false, quitWholeApp: false, saving: false });
                await desktopApi.cancelClosePrompt();
              }
            } catch {
              setCloseConfirm({ open: false, quitWholeApp: false, saving: false });
              await desktopApi.cancelClosePrompt();
            } finally {
              closeSavingRef.current = false;
            }
          })();
        }}
      />

      <UpdateModal
        open={updateModalOpen}
        result={updateInfo}
        dirtyCount={dirtyTabCount}
        updating={updateInstalling}
        progress={updateProgress}
        errorMsg={updateError}
        onInstall={handleInstallUpdate}
        onOpenReleasePage={handleOpenReleasePage}
        onClose={closeUpdateModal}
      />

      <LicenseModal
        open={licenseLocked || licenseModalOpen}
        locked={licenseLocked}
        status={licenseStatus}
        onActivated={handleLicenseActivated}
        onClose={handleCloseLicenseModal}
      />

      <AppDialogModal request={activeDialog} onResolve={resolveActiveDialog} />

      {!licenseLocked && (
      <>
      <div
        className="workspace-body"
        onContextMenu={(e) => {
          const target = e.target as HTMLElement | null;
          if (target?.closest('input, textarea')) return;
          if (target?.closest('.editor-scroll-viewport')) {
            e.preventDefault();
            setCtxMenu({
              open: true,
              x: e.clientX,
              y: e.clientY,
              inTable: editorRef.current?.isCursorInTable() ?? false,
            });
          }
        }}
      >
        <Sidebar
          open={state.sidebarOpen}
          width={state.sidebarWidth}
          activeTabId={state.activeTabId}
          toc={state.toc}
          activeHeadingIndex={state.activeHeadingIndex}
          onResizeWidth={handleResizeSidebar}
          onResizeCommit={persistUiPrefsNow}
          onJumpHeading={handleJumpHeading}
        />

        <div
          className="center-editor-pane"
          onInputCapture={(e) => {
            if (
              (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) &&
              Boolean(e.target.closest('.paper-column'))
            ) {
              editorInputSeqRef.current += 1;
            }
          }}
          onCompositionEndCapture={() => {
            if (editorRef.current?.isComposing() || pendingExternalOpenRef.current) {
              void editorRef.current?.waitForImeSettled().then(() => {
                maybeResumePendingExternalOpen();
              });
            }
          }}
          onBlurCapture={() => {
            if (editorRef.current?.isComposing()) {
              void editorRef.current.waitForImeSettled().then(() => {
                maybeResumePendingExternalOpen();
              });
            }
          }}
        >
          <OpenTabsBar
            tabs={state.tabs}
            activeTabId={state.activeTabId}
            onSelectTab={handleSelectTabSync}
            onCloseTab={handleCloseTabSync}
            onNewTab={handleNewTabClick}
          />

          <EditorWorkspace
            ref={editorRef}
            store={store}
            activeTabId={state.activeTabId}
            docSessionKey={docSessionKey}
            mode={state.mode}
            focusMode={state.focusMode}
            typewriterMode={state.typewriterMode}
            activeSearchSpec={activeSearchSpec}
            onSearchStatsUpdate={handleSearchStatsUpdate}
            onJumpHighlightChange={setHasGlobalJumpHighlight}
            onPasteImageFile={handlePasteImageSync}
            onViewActivity={scheduleViewStateSync}
          />
        </div>

        <FolderDrawer
          open={state.folderPanelOpen}
          drawerTab={drawerTab}
          width={state.folderPanelWidth}
          workspaceDir={state.workspaceDir}
          searchDir={effectiveSearchDir}
          globalSearchQuery={globalSearchQuery}
          globalSearchFocusSeq={globalSearchFocusSeq}
          activePath={state.path}
          openTabs={state.tabs}
          refreshSeq={folderRefreshSeq}
          onClose={handleCloseFolderDrawer}
          onChangeDrawerTab={handleChangeDrawerTab}
          onResizeWidth={handleResizeFolderDrawer}
          onResizeCommit={persistUiPrefsNow}
          onOpenFilePath={handleOpenFilePathSync}
          onCreateNoteInDir={handleCreateNoteInDir}
          onCreateFolderInDir={handleCreateFolderInDir}
          onRenameEntry={handleRenameEntry}
          onDeleteEntry={handleDeleteEntry}
          onRevealInFileManager={handleRevealInFileManager}
          onRequestOpenFolderDialog={handleRequestOpenFolderDialog}
          onSearchInDir={handleSearchInDir}
          onChangeGlobalSearchQuery={setGlobalSearchQuery}
          onPickSearchFolder={handlePickSearchFolder}
          onResetSearchToWorkspace={handleResetSearchToWorkspace}
          onSyncBeforeSearch={handleSyncBeforeSearch}
          onSelectGlobalSearchMatch={handleSelectGlobalSearchMatch}
        />
      </div>

      {printStagingHtml && (
        <div className="print-staging paper-column">
          <div
            className="typeveil-prosemirror"
            dangerouslySetInnerHTML={{ __html: printStagingHtml }}
          />
        </div>
      )}

      <StatusBar
        sidebarOpen={state.sidebarOpen}
        folderPanelOpen={state.folderPanelOpen}
        globalSearchOpen={state.folderPanelOpen && drawerTab === 'search'}
        mode={state.mode}
        theme={state.theme}
        customThemes={state.customThemes}
        focusMode={state.focusMode}
        typewriterMode={state.typewriterMode}
        autoSave={state.autoSave}
        zoomPercent={state.zoomPercent}
        stats={state.stats}
        notice={state.statusNotice}
        availableUpdateVersion={updateInfo?.available ? updateInfo.version : null}
        onOpenUpdate={openUpdateModal}
        licenseStatus={licenseStatus}
        onOpenLicense={handleOpenLicenseModal}
        onToggleSidebar={handleToggleSidebarBtn}
        onToggleFolderPanel={handleToggleFolderPanelBtn}
        onToggleGlobalSearch={handleToggleGlobalSearchBtn}
        onToggleSourceMode={handleToggleSourceBtn}
        onToggleFocusMode={handleToggleFocusBtn}
        onToggleTypewriterMode={handleToggleTypewriterBtn}
        onToggleAutoSave={handleToggleAutoSaveBtn}
        onResetZoom={handleResetZoomBtn}
        onOpenShortcuts={handleOpenShortcuts}
        onSelectTheme={applyAndPersistUserTheme}
        onOpenThemePopover={handleOpenThemePopover}
      />
      </>
      )}
    </div>
  );
}
