import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import type { DocSessionStore, EditorMode } from '../store/doc-session';
import { ImeAndInputGuard } from './ime-guard';
import { MilkdownHeadlessController, type RichOrSourceCommand } from './milkdown-headless';
import type { SearchQuerySpec } from './search-highlight';
import { SourceCm6Controller } from './source-cm6';

export interface EditorWorkspaceHandle {
  syncNow: (expectedTabId?: string) => string;
  getCurrentAnchorLine: () => number;
  waitUntilEditorReady: () => Promise<void>;
  waitUntilSettledAndSync: (expectedTabId?: string) => Promise<string>;
  toggleSourceMode: () => Promise<void>;
  getExportHtml: (
    resolveImages: (relPaths: string[]) => Promise<Record<string, string>>,
  ) => Promise<string>;
  jumpToTocItem: (headingIndex: number, line: number) => void;
  execEditorCommand: (cmd: RichOrSourceCommand) => void;
  isCursorInTable: () => boolean;
  insertPastedImage: (relPath: string, alt?: string, expectedTabId?: string) => boolean;
  refreshAssetUrls: () => void;
  getSelectedSingleLineText: () => string;
  applySearch: (spec: SearchQuerySpec, scrollToActive: boolean) => { total: number; activeIndex: number };
  replaceSearch: (
    spec: SearchQuerySpec,
    replacement: string,
    replaceAll: boolean,
  ) => { total: number; activeIndex: number };
  focusActiveEditor: () => void;
}

interface EditorWorkspaceProps {
  store: DocSessionStore;
  activeTabId: string;
  docSessionKey: number;
  mode: EditorMode;
  focusMode: boolean;
  typewriterMode: boolean;
  activeSearchSpec: SearchQuerySpec | null;
  onSearchStatsUpdate: (stats: { total: number; activeIndex: number }) => void;
  onPasteImageFile: (file: File, ownerTabId: string) => void;
}

export const EditorWorkspace = forwardRef<EditorWorkspaceHandle, EditorWorkspaceProps>(
  function EditorWorkspace(
    {
      store,
      activeTabId,
      docSessionKey,
      mode,
      focusMode,
      typewriterMode,
      activeSearchSpec,
      onSearchStatsUpdate,
      onPasteImageFile,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const imeGuardRef = useRef<ImeAndInputGuard | null>(null);
    const richRef = useRef<MilkdownHeadlessController | null>(null);
    const sourceRef = useRef<SourceCm6Controller | null>(null);
    const mountedTabIdRef = useRef<string | null>(null);
    const lifecycleQueueRef = useRef<Promise<void>>(Promise.resolve());
    const pasteHandlerRef = useRef(onPasteImageFile);
    pasteHandlerRef.current = onPasteImageFile;
    const searchSpecRef = useRef(activeSearchSpec);
    searchSpecRef.current = activeSearchSpec;
    const onSearchStatsRef = useRef(onSearchStatsUpdate);
    onSearchStatsRef.current = onSearchStatsUpdate;

    if (!imeGuardRef.current) {
      imeGuardRef.current = new ImeAndInputGuard();
    }

    useEffect(() => {
      const el = containerRef.current;
      if (!el || !imeGuardRef.current) return;
      return imeGuardRef.current.attach(el);
    }, []);

    useEffect(() => {
      const mountEl = containerRef.current;
      const imeGuard = imeGuardRef.current;
      if (!mountEl || !imeGuard) return;

      let cancelled = false;
      let localRich: MilkdownHeadlessController | null = null;
      let localSource: SourceCm6Controller | null = null;

      const ownerTabId = activeTabId;

      lifecycleQueueRef.current = lifecycleQueueRef.current
        .then(async () => {
          if (cancelled) return;
          const tabSnap = store.getTabById(ownerTabId);
          if (!tabSnap) return;

          if (mode === 'rich') {
            const controller = new MilkdownHeadlessController(mountEl, {
              initialMarkdown: tabSnap.currentMarkdown,
              imeGuard,
              getDocToken: () => store.getTabById(ownerTabId)?.docToken ?? null,
              isTypewriterEnabled: () => store.getState().typewriterMode,
              onUserMarkdownChange: (md) => {
                if (cancelled) return;
                store.applyUserEdit(md, 'rich', ownerTabId);
              },
              onActiveHeadingChange: (idx) => {
                if (cancelled) return;
                store.setActiveHeadingIndex(idx, ownerTabId);
              },
              onPasteImageFile: (file) => {
                if (cancelled) return;
                pasteHandlerRef.current(file, ownerTabId);
              },
            });
            localRich = controller;
            try {
              await controller.init();
              if (cancelled) {
                localRich = null;
                await controller.destroy();
                return;
              }
              richRef.current = controller;
              mountedTabIdRef.current = ownerTabId;
              if (searchSpecRef.current?.query) {
                onSearchStatsRef.current(controller.applySearch(searchSpecRef.current, false));
              } else {
                controller.focus();
              }
            } catch {
              localRich = null;
              await controller.destroy();
            }
          } else {
            const controller = new SourceCm6Controller(mountEl, {
              initialMarkdown: tabSnap.currentMarkdown,
              anchorLine: tabSnap.anchorLine,
              imeGuard,
              isTypewriterEnabled: () => store.getState().typewriterMode,
              onUserMarkdownChange: (md) => {
                if (cancelled) return;
                store.applyUserEdit(md, 'source', ownerTabId);
              },
              onActiveLineChange: (line) => {
                if (cancelled) return;
                const toc = store.getTabById(ownerTabId)?.toc ?? [];
                if (toc.length === 0) return;
                let activeIdx = 0;
                for (let i = 0; i < toc.length; i++) {
                  if (toc[i].line <= line) activeIdx = i;
                  else break;
                }
                store.setActiveHeadingIndex(activeIdx, ownerTabId);
              },
              onPasteImageFile: (file) => {
                if (cancelled) return;
                pasteHandlerRef.current(file, ownerTabId);
              },
            });
            localSource = controller;
            sourceRef.current = controller;
            mountedTabIdRef.current = ownerTabId;
            if (searchSpecRef.current?.query) {
              onSearchStatsRef.current(controller.applySearch(searchSpecRef.current, false));
            }
          }
        })
        .catch(() => {});

      return () => {
        cancelled = true;
        if (mountedTabIdRef.current === ownerTabId) {
          mountedTabIdRef.current = null;
        }
        lifecycleQueueRef.current = lifecycleQueueRef.current
          .then(async () => {
            if (localSource) {
              if (sourceRef.current === localSource) sourceRef.current = null;
              localSource.destroy();
              localSource = null;
            }
            if (localRich) {
              if (richRef.current === localRich) richRef.current = null;
              await localRich.destroy();
              localRich = null;
            }
          })
          .catch(() => {});
      };
    }, [store, activeTabId, docSessionKey, mode]);

    const syncNowInternal = (expectedTabId?: string): string => {
      const targetTabId = expectedTabId ?? store.getState().activeTabId;
      if (mountedTabIdRef.current === targetTabId) {
        if (richRef.current) {
          return richRef.current.flushMarkdownSync();
        }
        if (sourceRef.current) {
          const val = sourceRef.current.getValue();
          store.applyUserEdit(val, 'source', targetTabId);
          return val;
        }
      }
      return store.getTabById(targetTabId)?.currentMarkdown ?? store.getState().currentMarkdown;
    };

    useImperativeHandle(
      ref,
      () => ({
        syncNow: syncNowInternal,

        getCurrentAnchorLine() {
          if (mountedTabIdRef.current === store.getState().activeTabId) {
            if (sourceRef.current) return sourceRef.current.getCurrentLine();
            if (richRef.current) return richRef.current.getApproxBlockIndex();
          }
          return store.getState().anchorLine;
        },

        async waitUntilEditorReady() {
          await lifecycleQueueRef.current;
        },

        async waitUntilSettledAndSync(expectedTabId?: string) {
          await imeGuardRef.current?.waitForSettled();
          return syncNowInternal(expectedTabId);
        },

        async toggleSourceMode() {
          const imeGuard = imeGuardRef.current;
          await new Promise<void>((resolve) => {
            const runSwitch = () => {
              const effectiveMd = syncNowInternal();
              const snap = store.getState();
              if (snap.mode === 'rich') {
                const serialized = snap.richMutatedSinceSync ? effectiveMd : undefined;
                const approxLine = richRef.current ? richRef.current.getApproxBlockIndex() : 1;
                store.switchMode('source', serialized, approxLine);
              } else {
                const curLine = sourceRef.current ? sourceRef.current.getCurrentLine() : 1;
                store.switchMode('rich', undefined, curLine);
              }
              resolve();
            };
            if (imeGuard) {
              imeGuard.runWhenSettled(runSwitch);
            } else {
              runSwitch();
            }
          });
        },

        async getExportHtml(resolveImages) {
          const curMarkdown = syncNowInternal();
          if (richRef.current) {
            return richRef.current.buildSemanticExportHtml(resolveImages);
          }
          // When exporting standalone HTML from Source Mode, mount an offscreen headless Milkdown
          // snapshot renderer so exported HTML is ALWAYS rich semantic HTML (incl. MathML & light Mermaid)!
          const offscreen = document.createElement('div');
          offscreen.style.position = 'fixed';
          offscreen.style.left = '-99999px';
          offscreen.style.top = '0';
          document.body.appendChild(offscreen);
          const tempGuard = new ImeAndInputGuard();
          const tempRich = new MilkdownHeadlessController(offscreen, {
            initialMarkdown: curMarkdown,
            imeGuard: tempGuard,
            getDocToken: () => store.getState().docToken,
            isTypewriterEnabled: () => false,
            onUserMarkdownChange: () => {},
            onActiveHeadingChange: () => {},
            onPasteImageFile: () => {},
          });
          try {
            await tempRich.init();
            return await tempRich.buildSemanticExportHtml(resolveImages);
          } finally {
            await tempRich.destroy();
            offscreen.remove();
          }
        },

        jumpToTocItem(headingIndex: number, line: number) {
          if (richRef.current) {
            richRef.current.scrollToHeadingIndex(headingIndex);
          } else if (sourceRef.current) {
            sourceRef.current.scrollToLine(line);
          }
        },

        execEditorCommand(cmd) {
          if (richRef.current) {
            richRef.current.execCommand(cmd);
          } else if (sourceRef.current) {
            sourceRef.current.execCommand(cmd);
          }
        },

        isCursorInTable() {
          return richRef.current ? richRef.current.isCursorInTable() : false;
        },

        insertPastedImage(relPath: string, alt = '', expectedTabId?: string): boolean {
          if (expectedTabId && mountedTabIdRef.current !== expectedTabId) return false;
          if (richRef.current) {
            return richRef.current.insertSavedImage(relPath, alt);
          }
          if (sourceRef.current) {
            const safeAlt = alt.replace(/[\\[\]]/g, '\\$&');
            sourceRef.current.insertAtCursor(`![${safeAlt}](${relPath})`);
            return true;
          }
          return false;
        },

        refreshAssetUrls() {
          richRef.current?.refreshImages();
        },

        getSelectedSingleLineText() {
          if (richRef.current) return richRef.current.getSelectedSingleLineText();
          if (sourceRef.current) return sourceRef.current.getSelectedSingleLineText();
          return '';
        },

        applySearch(spec, scrollToActive) {
          if (richRef.current) return richRef.current.applySearch(spec, scrollToActive);
          if (sourceRef.current) return sourceRef.current.applySearch(spec, scrollToActive);
          return { total: 0, activeIndex: 0 };
        },

        replaceSearch(spec, replacement, replaceAll) {
          if (richRef.current) {
            return richRef.current.replaceSearchMatch(spec, replacement, replaceAll);
          }
          if (sourceRef.current) {
            return sourceRef.current.replaceSearchMatch(spec, replacement, replaceAll);
          }
          return { total: 0, activeIndex: 0 };
        },

        focusActiveEditor() {
          if (richRef.current) richRef.current.focus();
          else if (sourceRef.current) sourceRef.current.focus();
        },
      }),
      [store],
    );

    const modeClasses = [
      `paper-column`,
      `mode-${mode}`,
      focusMode ? 'focus-mode-enabled' : '',
      typewriterMode ? 'typewriter-mode-enabled' : '',
    ]
      .filter(Boolean)
      .join(' ');

    return (
      <main
        className="editor-scroll-viewport"
        data-testid="editor-viewport"
        onMouseDown={(e) => {
          const target = e.target as HTMLElement | null;
          if (!target) return;
          if (
            target === e.currentTarget ||
            target === containerRef.current ||
            target.classList.contains('typora-source-host')
          ) {
            e.preventDefault();
            if (richRef.current) richRef.current.focus();
            else if (sourceRef.current) sourceRef.current.focus();
          }
        }}
      >
        <div ref={containerRef} className={modeClasses} data-testid="paper-column" />
      </main>
    );
  },
);
