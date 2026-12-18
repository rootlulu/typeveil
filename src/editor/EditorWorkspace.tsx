import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import type { DocSessionStore, EditorMode, TabViewState } from '../store/doc-session';
import { ImeAndInputGuard } from './ime-guard';
import { MilkdownHeadlessController, type RichOrSourceCommand } from './milkdown-headless';
import type { SearchJumpTarget, SearchQuerySpec } from './search-highlight';
import { SourceCm6Controller } from './source-cm6';

export interface EditorWorkspaceHandle {
  syncNow: (expectedTabId?: string) => string;
  getCurrentAnchorLine: () => number;
  captureViewState: () => TabViewState | null;
  waitUntilEditorReady: () => Promise<void>;
  waitUntilMounted: (tabId: string, docSessionKey: number) => Promise<boolean>;
  waitForImeSettled: () => Promise<boolean>;
  isComposing: () => boolean;
  waitUntilSettledAndSync: (expectedTabId?: string) => Promise<string>;
  toggleSourceMode: () => Promise<void>;
  getExportHtml: (
    resolveImages: (relPaths: string[]) => Promise<Record<string, string>>,
  ) => Promise<string>;
  getRichCopyPayload: (
    resolveImages: (relPaths: string[]) => Promise<Record<string, string>>,
  ) => Promise<{ html: string; plainText: string; isSelection: boolean; abortedNotice?: string }>;
  jumpToTocItem: (headingIndex: number, line: number) => void;
  execEditorCommand: (cmd: RichOrSourceCommand) => void;
  isCursorInTable: () => boolean;
  insertPastedImage: (relPath: string, alt?: string, expectedTabId?: string) => boolean;
  refreshAssetUrls: () => void;
  getSelectedSingleLineText: () => string;
  applySearch: (spec: SearchQuerySpec, scrollToActive: boolean) => { total: number; activeIndex: number };
  jumpToSearchMatch: (
    target: SearchJumpTarget,
  ) => { found: boolean; total: number; activeIndex: number };
  clearJumpHighlight: () => void;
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
  onJumpHighlightChange?: (active: boolean) => void;
  onPasteImageFile: (file: File, ownerTabId: string) => void;
  onViewActivity?: () => void;
}

async function renderOffscreenExportHtml(
  markdown: string,
  docToken: string | null,
  resolveImages: (relPaths: string[]) => Promise<Record<string, string>>,
): Promise<string> {
  // Mount an offscreen headless Milkdown snapshot renderer so exported/copied HTML from
  // Source Mode is ALWAYS rich semantic HTML (incl. MathML & light Mermaid).
  const offscreen = document.createElement('div');
  offscreen.style.position = 'fixed';
  offscreen.style.left = '-99999px';
  offscreen.style.top = '0';
  document.body.appendChild(offscreen);
  const tempGuard = new ImeAndInputGuard();
  const tempRich = new MilkdownHeadlessController(offscreen, {
    initialMarkdown: markdown,
    imeGuard: tempGuard,
    getDocToken: () => docToken,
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
      onJumpHighlightChange,
      onPasteImageFile,
      onViewActivity,
    },
    ref,
  ) {
    const containerRef = useRef<HTMLDivElement | null>(null);
    const imeGuardRef = useRef<ImeAndInputGuard | null>(null);
    const richRef = useRef<MilkdownHeadlessController | null>(null);
    const sourceRef = useRef<SourceCm6Controller | null>(null);
    const mountedTabIdRef = useRef<string | null>(null);
    const mountedStateRef = useRef<{ tabId: string; docSessionKey: number } | null>(null);
    const mountWaitersRef = useRef<
      Array<{ tabId: string; docSessionKey: number; resolve: (mounted: boolean) => void }>
    >([]);
    const lifecycleQueueRef = useRef<Promise<void>>(Promise.resolve());
    const pasteHandlerRef = useRef(onPasteImageFile);
    pasteHandlerRef.current = onPasteImageFile;
    const searchSpecRef = useRef(activeSearchSpec);
    searchSpecRef.current = activeSearchSpec;
    const onSearchStatsRef = useRef(onSearchStatsUpdate);
    onSearchStatsRef.current = onSearchStatsUpdate;
    const onJumpHighlightRef = useRef(onJumpHighlightChange);
    onJumpHighlightRef.current = onJumpHighlightChange;
    const onViewActivityRef = useRef(onViewActivity);
    onViewActivityRef.current = onViewActivity;

    if (!imeGuardRef.current) {
      imeGuardRef.current = new ImeAndInputGuard();
    }

    useEffect(() => {
      const el = containerRef.current;
      if (!el || !imeGuardRef.current) return;
      return imeGuardRef.current.attach(el);
    }, []);

    useEffect(() => {
      return () => {
        const remaining = mountWaitersRef.current.splice(0);
        for (const w of remaining) {
          w.resolve(false);
        }
      };
    }, []);

    const resolveMountWaiters = (tabId: string, sessionKey: number, mounted: boolean) => {
      if (mountWaitersRef.current.length === 0) return;
      const keep: typeof mountWaitersRef.current = [];
      for (const waiter of mountWaitersRef.current) {
        if (waiter.tabId === tabId && waiter.docSessionKey === sessionKey) {
          waiter.resolve(mounted);
        } else {
          keep.push(waiter);
        }
      }
      mountWaitersRef.current = keep;
    };

    useEffect(() => {
      const mountEl = containerRef.current;
      const imeGuard = imeGuardRef.current;
      if (!mountEl || !imeGuard) return;

      let cancelled = false;
      let localRich: MilkdownHeadlessController | null = null;
      let localSource: SourceCm6Controller | null = null;
      const mountDraftTokens = new Set<symbol>();
      const clearMountDraftTokens = () => {
        if (mountDraftTokens.size === 0) return;
        for (const tok of Array.from(mountDraftTokens)) {
          store.setTabUncommittedDraft(ownerTabId, tok, false);
        }
        mountDraftTokens.clear();
      };

      const ownerTabId = activeTabId;

      lifecycleQueueRef.current = lifecycleQueueRef.current
        .then(async () => {
          if (cancelled) {
            resolveMountWaiters(ownerTabId, docSessionKey, false);
            return;
          }
          const tabSnap = store.getTabById(ownerTabId);
          if (!tabSnap) {
            resolveMountWaiters(ownerTabId, docSessionKey, false);
            return;
          }

          const matchingView =
            tabSnap.viewState && tabSnap.viewState.mode === mode ? tabSnap.viewState : null;

          if (mode === 'rich') {
            const controller = new MilkdownHeadlessController(mountEl, {
              initialMarkdown: tabSnap.currentMarkdown,
              initialAnchorBlock: matchingView ? matchingView.cursorLine : tabSnap.anchorLine,
              initialAnchorRatio: matchingView?.anchorRatio,
              initialPmPos: matchingView ? matchingView.pmPos : null,
              initialScrollTop: matchingView ? matchingView.scrollTop : -1,
              initialScrollRatio: matchingView ? matchingView.scrollRatio : 0,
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
              onDraftDirtyChange: (token, dirty) => {
                if (cancelled) return;
                if (dirty) mountDraftTokens.add(token);
                else mountDraftTokens.delete(token);
                store.setTabUncommittedDraft(ownerTabId, token, dirty);
              },
              onViewActivity: () => {
                if (!cancelled) onViewActivityRef.current?.();
              },
              onSearchStatsChange: (stats) => {
                if (!cancelled) onSearchStatsRef.current(stats);
              },
              onJumpHighlightChange: (active) => {
                if (!cancelled) onJumpHighlightRef.current?.(active);
              },
            });
            localRich = controller;
            try {
              await controller.init();
            } catch (initErr) {
              console.error('[EditorWorkspace] rich editor create failed:', initErr);
              localRich = null;
              if (richRef.current === controller) richRef.current = null;
              if (mountedTabIdRef.current === ownerTabId) mountedTabIdRef.current = null;
              try {
                await controller.destroy();
              } catch (destroyErr) {
                console.error('[EditorWorkspace] rich editor destroy failed:', destroyErr);
              }
              clearMountDraftTokens();
              resolveMountWaiters(ownerTabId, docSessionKey, false);
              if (!cancelled) {
                const latestTab = store.getTabById(ownerTabId);
                if (latestTab && latestTab.mode === 'rich') {
                  store.switchMode('source', undefined, latestTab.anchorLine, {
                    targetTabId: ownerTabId,
                    statusNotice: '富文本渲染失败，已自动切换至源码模式',
                  });
                }
              }
              return;
            }
            if (cancelled) {
              localRich = null;
              resolveMountWaiters(ownerTabId, docSessionKey, false);
              try {
                await controller.destroy();
              } catch (destroyErr) {
                console.error('[EditorWorkspace] rich editor cancel destroy failed:', destroyErr);
              }
              return;
            }
            richRef.current = controller;
            mountedTabIdRef.current = ownerTabId;
            mountedStateRef.current = { tabId: ownerTabId, docSessionKey };
            resolveMountWaiters(ownerTabId, docSessionKey, true);
            if (searchSpecRef.current?.query) {
              try {
                onSearchStatsRef.current(controller.applySearch(searchSpecRef.current, false));
              } catch (searchErr) {
                console.error('[EditorWorkspace] rich editor initial search failed:', searchErr);
              }
            } else {
              try {
                controller.focus(true);
              } catch (focusErr) {
                console.error('[EditorWorkspace] rich editor focus failed:', focusErr);
              }
            }
            controller.restoreInitialViewportScroll();
          } else {
            try {
              const controller = new SourceCm6Controller(mountEl, {
                initialMarkdown: tabSnap.currentMarkdown,
                anchorLine: matchingView ? matchingView.cursorLine : tabSnap.anchorLine,
                initialCursorCol: matchingView ? matchingView.cursorCol : 0,
                initialScrollTop: matchingView ? matchingView.scrollTop : -1,
                initialScrollRatio: matchingView ? matchingView.scrollRatio : 0,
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
                onViewActivity: () => {
                  if (!cancelled) onViewActivityRef.current?.();
                },
                onPasteImageFile: (file) => {
                  if (cancelled) return;
                  pasteHandlerRef.current(file, ownerTabId);
                },
                onSearchStatsChange: (stats) => {
                  if (!cancelled) onSearchStatsRef.current(stats);
                },
                onJumpHighlightChange: (active) => {
                  if (!cancelled) onJumpHighlightRef.current?.(active);
                },
              });
              localSource = controller;
              sourceRef.current = controller;
              mountedTabIdRef.current = ownerTabId;
              mountedStateRef.current = { tabId: ownerTabId, docSessionKey };
              resolveMountWaiters(ownerTabId, docSessionKey, true);
              if (searchSpecRef.current?.query) {
                try {
                  onSearchStatsRef.current(controller.applySearch(searchSpecRef.current, false));
                } catch (searchErr) {
                  console.error('[EditorWorkspace] source editor initial search failed:', searchErr);
                }
              }
            } catch (sourceErr) {
              console.error('[EditorWorkspace] source editor create failed:', sourceErr);
              localSource = null;
              if (mountedTabIdRef.current === ownerTabId) mountedTabIdRef.current = null;
              if (
                mountedStateRef.current?.tabId === ownerTabId &&
                mountedStateRef.current?.docSessionKey === docSessionKey
              ) {
                mountedStateRef.current = null;
              }
              resolveMountWaiters(ownerTabId, docSessionKey, false);
              if (!cancelled && store.getState().activeTabId === ownerTabId) {
                store.setStatusNotice('源码编辑器初始化失败');
              }
            }
          }
        })
        .catch((lifecycleErr) => {
          console.error('[EditorWorkspace] lifecycle queue error:', lifecycleErr);
        });

      return () => {
        cancelled = true;
        onJumpHighlightRef.current?.(false);
        clearMountDraftTokens();
        if (mountedTabIdRef.current === ownerTabId) {
          mountedTabIdRef.current = null;
        }
        if (
          mountedStateRef.current?.tabId === ownerTabId &&
          mountedStateRef.current?.docSessionKey === docSessionKey
        ) {
          mountedStateRef.current = null;
        }
        if (localSource && sourceRef.current === localSource) {
          sourceRef.current = null;
        }
        if (localRich && richRef.current === localRich) {
          richRef.current = null;
        }
        resolveMountWaiters(ownerTabId, docSessionKey, false);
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
          .catch((teardownErr) => {
            console.error('[EditorWorkspace] lifecycle teardown error:', teardownErr);
          });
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

        captureViewState(): TabViewState | null {
          const curTabId = store.getState().activeTabId;
          if (mountedTabIdRef.current === curTabId) {
            if (richRef.current) {
              const snap = richRef.current.getViewSnapshot();
              const viewState: TabViewState = {
                mode: 'rich',
                cursorLine: snap.cursorLine,
                cursorCol: 0,
                pmPos: snap.pmPos,
                scrollTop: snap.scrollTop,
                scrollRatio: snap.scrollRatio,
              };
              store.updateTabViewState(curTabId, viewState, false);
              return viewState;
            }
            if (sourceRef.current) {
              const snap = sourceRef.current.getViewSnapshot();
              const viewState: TabViewState = {
                mode: 'source',
                cursorLine: snap.cursorLine,
                cursorCol: snap.cursorCol,
                pmPos: null,
                scrollTop: snap.scrollTop,
                scrollRatio: snap.scrollRatio,
              };
              store.updateTabViewState(curTabId, viewState, false);
              return viewState;
            }
          }
          return store.getTabById(curTabId)?.viewState ?? null;
        },

        async waitUntilEditorReady() {
          await lifecycleQueueRef.current;
        },

        waitUntilMounted(tabId: string, targetSessionKey: number): Promise<boolean> {
          if (
            mountedStateRef.current?.tabId === tabId &&
            mountedStateRef.current?.docSessionKey === targetSessionKey
          ) {
            return Promise.resolve(true);
          }
          return new Promise<boolean>((resolve) => {
            mountWaitersRef.current.push({
              tabId,
              docSessionKey: targetSessionKey,
              resolve,
            });
          });
        },

        async waitForImeSettled() {
          return (await imeGuardRef.current?.waitForSettled()) ?? true;
        },

        isComposing() {
          return Boolean(imeGuardRef.current?.isComposing);
        },

        async waitUntilSettledAndSync(expectedTabId?: string) {
          await imeGuardRef.current?.waitForSettled();
          return syncNowInternal(expectedTabId);
        },

        async toggleSourceMode() {
          const settled = (await imeGuardRef.current?.waitForSettled(250)) ?? true;
          if (!settled) return;
          const effectiveMd = syncNowInternal();
          const snap = store.getState();
          if (snap.hasUncommittedDraft) {
            store.setStatusNotice('当前内嵌编辑区含未完成或非法内容，请修正后再切换模式');
            return;
          }
          if (snap.mode === 'rich') {
            const serialized = snap.richMutatedSinceSync ? effectiveMd : undefined;
            const targetMd = serialized ?? snap.currentMarkdown;
            const lines = targetMd.split('\n');
            const totalLines = Math.max(1, lines.length);
            const anchor = richRef.current?.getModeSwitchAnchor();
            const approxLine = anchor
              ? Math.max(1, Math.min(totalLines, 1 + Math.round(anchor.blockRatio * (totalLines - 1))))
              : 1;
            let resolvedLine = approxLine;
            if (anchor?.blockFirstLineText) {
              const needle = anchor.blockFirstLineText;
              const startIdx = Math.max(0, approxLine - 1 - 40);
              const endIdx = Math.min(lines.length - 1, approxLine - 1 + 40);
              let bestDist = Infinity;
              for (let i = startIdx; i <= endIdx; i++) {
                const stripped = lines[i]
                  .replace(/^\s*(?:#{1,6}\s+|(?:>\s*)+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, '')
                  .trim();
                if (stripped && (stripped.includes(needle) || needle.includes(stripped))) {
                  const dist = Math.abs(i - (approxLine - 1));
                  if (dist < bestDist) {
                    bestDist = dist;
                    resolvedLine = Math.min(totalLines, i + 1 + anchor.lineOffsetInBlock);
                  }
                }
              }
            }
            store.switchMode('source', serialized, resolvedLine, {
              scrollRatio: anchor?.scrollRatio ?? 0,
            });
          } else {
            const curLine = sourceRef.current ? sourceRef.current.getCurrentLine() : 1;
            const totalLines = sourceRef.current ? sourceRef.current.getTotalLines() : 1;
            const scrollRatio = sourceRef.current?.getViewSnapshot().scrollRatio ?? 0;
            const anchorRatio =
              totalLines > 1 ? Math.min(1, Math.max(0, (curLine - 1) / (totalLines - 1))) : 0;
            store.switchMode('rich', undefined, curLine, { scrollRatio, anchorRatio });
          }
        },

        async getExportHtml(resolveImages) {
          const curMarkdown = syncNowInternal();
          const exportDocToken = store.getState().docToken;
          if (mountedTabIdRef.current === store.getState().activeTabId && richRef.current) {
            return richRef.current.buildSemanticExportHtml(resolveImages);
          }
          return renderOffscreenExportHtml(curMarkdown, exportDocToken, resolveImages);
        },

        async getRichCopyPayload(resolveImages) {
          const exportDocToken = store.getState().docToken;
          if (mountedTabIdRef.current === store.getState().activeTabId) {
            if (richRef.current) {
              // Capture native code/HTML preview selections before any flushMarkdownSync can disturb DOM focus.
              return richRef.current.buildRichCopyPayload(resolveImages);
            }
            if (sourceRef.current) {
              const curMarkdown = syncNowInternal();
              const selectedMd = sourceRef.current.getSelectedText();
              if (selectedMd.length > 0) {
                const html = await renderOffscreenExportHtml(selectedMd, exportDocToken, resolveImages);
                return { html, plainText: selectedMd, isSelection: true };
              }
              const html = await renderOffscreenExportHtml(curMarkdown, exportDocToken, resolveImages);
              return { html, plainText: curMarkdown, isSelection: false };
            }
          }
          const curMarkdown = syncNowInternal();
          const html = await renderOffscreenExportHtml(curMarkdown, exportDocToken, resolveImages);
          return { html, plainText: curMarkdown, isSelection: false };
        },

        jumpToTocItem(headingIndex: number, line: number) {
          if (mountedTabIdRef.current !== store.getState().activeTabId) return;
          if (richRef.current) {
            richRef.current.scrollToHeadingIndex(headingIndex);
          } else if (sourceRef.current) {
            sourceRef.current.scrollToLine(line);
          }
        },

        execEditorCommand(cmd) {
          if (mountedTabIdRef.current !== store.getState().activeTabId) return;
          if (richRef.current) {
            richRef.current.execCommand(cmd);
          } else if (sourceRef.current) {
            sourceRef.current.execCommand(cmd);
          }
        },

        isCursorInTable() {
          if (mountedTabIdRef.current !== store.getState().activeTabId) return false;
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
          if (mountedTabIdRef.current !== store.getState().activeTabId) return;
          richRef.current?.refreshImages();
        },

        getSelectedSingleLineText() {
          if (mountedTabIdRef.current !== store.getState().activeTabId) return '';
          if (richRef.current) return richRef.current.getSelectedSingleLineText();
          if (sourceRef.current) return sourceRef.current.getSelectedSingleLineText();
          return '';
        },

        applySearch(spec, scrollToActive) {
          if (mountedTabIdRef.current !== store.getState().activeTabId) {
            return { total: 0, activeIndex: 0 };
          }
          if (richRef.current) return richRef.current.applySearch(spec, scrollToActive);
          if (sourceRef.current) return sourceRef.current.applySearch(spec, scrollToActive);
          return { total: 0, activeIndex: 0 };
        },

        jumpToSearchMatch(target) {
          if (mountedTabIdRef.current !== store.getState().activeTabId) {
            return { found: false, total: 0, activeIndex: 0 };
          }
          if (richRef.current) return richRef.current.jumpToSearchMatch(target);
          if (sourceRef.current) return sourceRef.current.jumpToSearchMatch(target);
          return { found: false, total: 0, activeIndex: 0 };
        },

        clearJumpHighlight() {
          if (mountedTabIdRef.current !== store.getState().activeTabId) return;
          if (richRef.current) richRef.current.clearJumpHighlight();
          else if (sourceRef.current) sourceRef.current.clearJumpHighlight();
        },

        replaceSearch(spec, replacement, replaceAll) {
          if (mountedTabIdRef.current !== store.getState().activeTabId) {
            return { total: 0, activeIndex: 0 };
          }
          if (richRef.current) {
            return richRef.current.replaceSearchMatch(spec, replacement, replaceAll);
          }
          if (sourceRef.current) {
            return sourceRef.current.replaceSearchMatch(spec, replacement, replaceAll);
          }
          return { total: 0, activeIndex: 0 };
        },

        focusActiveEditor() {
          if (mountedTabIdRef.current !== store.getState().activeTabId) return;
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
          if (e.button !== 0) return;
          const el = e.currentTarget;
          const rect = el.getBoundingClientRect();
          // Never intercept clicks/drags on native vertical or horizontal scrollbar tracks.
          if (
            e.clientX >= rect.left + el.clientLeft + el.clientWidth ||
            e.clientY >= rect.top + el.clientTop + el.clientHeight
          ) {
            return;
          }
          const target = e.target as HTMLElement | null;
          if (!target) return;
          if (
            target === el ||
            target === containerRef.current ||
            target.classList.contains('typeveil-source-host')
          ) {
            e.preventDefault();
            if (richRef.current) {
              richRef.current.focus();
            } else if (sourceRef.current) {
              sourceRef.current.placeCursorFromMarginClick(
                e.clientX,
                e.clientY,
                e.shiftKey,
                true,
              );
            }
          }
        }}
      >
        <div ref={containerRef} className={modeClasses} data-testid="paper-column" />
      </main>
    );
  },
);
