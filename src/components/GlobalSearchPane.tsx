import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  desktopApi,
  isMacPlatform,
  type GlobalSearchFileGroup,
  type GlobalSearchLineMatch,
  type GlobalSearchResponse,
} from '../bridge/tauri-api';
import {
  getRelativePathUnderDir,
  isAllowedSearchDocumentPath,
  mergeDirtyTabsIntoSearchResults,
} from '../editor/global-search-utils';
import {
  getDisplayFileName,
  normalizeFsPath,
  normalizeFsPathForMatch,
  type OpenDocTab,
} from '../store/doc-session';
import {
  IconChevronRight,
  IconClose,
  IconFileText,
  IconFoldVertical,
  IconFolderOpen,
  IconRefresh,
  IconSearch,
} from './Icons';

export interface GlobalSearchMatchSelection {
  path: string;
  line: number;
  col: number;
  matchLen: number;
  lineText: string;
  occurrenceInFile: number;
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
}

interface GlobalSearchPaneProps {
  active: boolean;
  workspaceDir: string | null;
  searchDir: string | null;
  query: string;
  focusTrigger: number;
  onChangeQuery: (q: string) => void;
  onPickSearchFolder: () => void;
  onResetSearchToWorkspace: () => void;
  onSyncBeforeSearch: () => OpenDocTab[];
  onSelectMatch: (selection: GlobalSearchMatchSelection) => void;
}

function renderHighlightedPreview(match: GlobalSearchLineMatch) {
  const { preview, previewMatchStart, previewMatchLen } = match;
  if (
    previewMatchLen <= 0 ||
    previewMatchStart < 0 ||
    previewMatchStart >= preview.length
  ) {
    return preview;
  }
  const end = Math.min(preview.length, previewMatchStart + previewMatchLen);
  const before = preview.slice(0, previewMatchStart);
  const hit = preview.slice(previewMatchStart, end);
  const after = preview.slice(end);
  return (
    <>
      {before}
      <mark className="global-search-hit">{hit}</mark>
      {after}
    </>
  );
}

let nextGlobalSearchSeq = Date.now() * 1000;

export const GlobalSearchPane = memo(function GlobalSearchPane({
  active,
  workspaceDir,
  searchDir,
  query,
  focusTrigger,
  onChangeQuery,
  onPickSearchFolder,
  onResetSearchToWorkspace,
  onSyncBeforeSearch,
  onSelectMatch,
}: GlobalSearchPaneProps) {
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [showFilters, setShowFilters] = useState(false);
  const [includeGlob, setIncludeGlob] = useState('');
  const [excludeGlob, setExcludeGlob] = useState('');
  const [searching, setSearching] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [result, setResult] = useState<GlobalSearchResponse | null>(null);
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(() => new Set());
  const [activeMatchKey, setActiveMatchKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeSearchIdRef = useRef(0);
  const debounceTimerRef = useRef<number | null>(null);
  const searchingRef = useRef(false);
  searchingRef.current = searching;
  const lastCompletedSigRef = useRef<string | null>(null);
  const onSyncRef = useRef(onSyncBeforeSearch);
  onSyncRef.current = onSyncBeforeSearch;

  useEffect(() => {
    if (active) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [active, focusTrigger]);

  const cancelInFlight = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    const prevId = activeSearchIdRef.current;
    activeSearchIdRef.current = ++nextGlobalSearchSeq;
    if (prevId > 0) {
      void desktopApi.cancelGlobalSearch(prevId).catch(() => {});
    }
  }, []);

  const runSearchNow = useCallback(
    async (
      targetDir: string,
      q: string,
      cs: boolean,
      ww: boolean,
      inc: string,
      exc: string,
      sig: string,
    ) => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      const prevId = activeSearchIdRef.current;
      const nextId = ++nextGlobalSearchSeq;
      activeSearchIdRef.current = nextId;
      if (prevId > 0) {
        void desktopApi.cancelGlobalSearch(prevId).catch(() => {});
      }

      if (!q) {
        lastCompletedSigRef.current = null;
        setSearching(false);
        setErrorMsg(null);
        setResult(null);
        setActiveMatchKey(null);
        return;
      }

      const latestTabs = onSyncRef.current();
      const dirtyTabs = latestTabs.filter(
        (t) => t.isDirty && Boolean(t.path) && isAllowedSearchDocumentPath(t.path!),
      );
      const excludePaths: string[] = [];
      for (const tab of dirtyTabs) {
        if (tab.path && getRelativePathUnderDir(targetDir, tab.path) !== null) {
          excludePaths.push(tab.path);
        }
      }

      setSearching(true);
      setErrorMsg(null);
      try {
        const incTrimmed = inc.trim() || undefined;
        const excTrimmed = exc.trim() || undefined;
        const diskRes = await desktopApi.searchInFolder({
          searchId: nextId,
          targetDir,
          query: q,
          caseSensitive: cs,
          wholeWord: ww,
          includeGlob: incTrimmed,
          excludeGlob: excTrimmed,
          excludePaths,
        });
        if (activeSearchIdRef.current !== nextId || diskRes.cancelled) {
          return;
        }
        const merged = mergeDirtyTabsIntoSearchResults(targetDir, diskRes, dirtyTabs, {
          query: q,
          caseSensitive: cs,
          wholeWord: ww,
          includeGlob: incTrimmed,
          excludeGlob: excTrimmed,
        });
        lastCompletedSigRef.current = sig;
        setResult(merged);
        setCollapsedFiles(new Set());
        setActiveMatchKey(null);
      } catch (err) {
        if (activeSearchIdRef.current !== nextId) return;
        lastCompletedSigRef.current = null;
        setResult(null);
        setActiveMatchKey(null);
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        if (activeSearchIdRef.current === nextId) {
          setSearching(false);
        }
      }
    },
    [],
  );

  const currentSearchSig = `${searchDir ?? ''}\0${query}\0${caseSensitive ? 1 : 0}\0${wholeWord ? 1 : 0}\0${includeGlob.trim()}\0${excludeGlob.trim()}\0${refreshTick}`;

  useEffect(() => {
    if (!active) {
      if (debounceTimerRef.current !== null || searchingRef.current) {
        cancelInFlight();
        setSearching(false);
      }
      return;
    }
    if (!searchDir || !query) {
      cancelInFlight();
      lastCompletedSigRef.current = null;
      setSearching(false);
      setErrorMsg(null);
      setResult(null);
      setActiveMatchKey(null);
      return;
    }
    if (lastCompletedSigRef.current === currentSearchSig) {
      return;
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      void runSearchNow(
        searchDir,
        query,
        caseSensitive,
        wholeWord,
        includeGlob,
        excludeGlob,
        currentSearchSig,
      );
    }, 150);
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, [
    active,
    cancelInFlight,
    caseSensitive,
    currentSearchSig,
    excludeGlob,
    includeGlob,
    query,
    refreshTick,
    runSearchNow,
    searchDir,
    wholeWord,
  ]);

  useEffect(() => {
    return () => {
      cancelInFlight();
    };
  }, [cancelInFlight]);

  const scopeInfo = useMemo(() => {
    if (!searchDir) {
      return { label: '未选择搜索文件夹', fullPath: '', isWorkspaceRoot: false };
    }
    const normSearch = normalizeFsPath(searchDir);
    if (workspaceDir) {
      if (normalizeFsPathForMatch(searchDir) === normalizeFsPathForMatch(workspaceDir)) {
        return {
          label: getDisplayFileName(searchDir),
          fullPath: normSearch,
          isWorkspaceRoot: true,
        };
      }
      const rel = getRelativePathUnderDir(workspaceDir, searchDir);
      if (rel) {
        return {
          label: `${getDisplayFileName(workspaceDir)}/${rel}`,
          fullPath: normSearch,
          isWorkspaceRoot: false,
        };
      }
    }
    return {
      label: getDisplayFileName(searchDir),
      fullPath: normSearch,
      isWorkspaceRoot: false,
    };
  }, [searchDir, workspaceDir]);

  const groups: GlobalSearchFileGroup[] = result?.groups ?? [];
  const anyTruncated = Boolean(result?.truncated || groups.some((g) => g.truncatedInFile));
  const allCollapsed = groups.length > 0 && collapsedFiles.size >= groups.length;

  const toggleFileGroup = (path: string) => {
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const toggleCollapseAll = () => {
    if (allCollapsed) {
      setCollapsedFiles(new Set());
    } else {
      setCollapsedFiles(new Set(groups.map((g) => g.path)));
    }
  };

  const triggerImmediateSearch = () => {
    if (!searchDir || !query) return;
    lastCompletedSigRef.current = null;
    void runSearchNow(
      searchDir,
      query,
      caseSensitive,
      wholeWord,
      includeGlob,
      excludeGlob,
      currentSearchSig,
    );
  };

  const isMac = isMacPlatform();

  return (
    <div
      className="global-search-pane"
      data-testid="global-search-pane"
      hidden={!active}
      style={active ? undefined : { display: 'none' }}
    >
      <div className="global-search-scope-bar">
        <div
          className="global-search-scope-label"
          title={scopeInfo.fullPath || '点击右侧按钮选择要搜索的文件夹'}
          data-testid="global-search-scope"
        >
          <IconFolderOpen size={13} className="folder-root-icon" />
          <span className="global-search-scope-text">{scopeInfo.label}</span>
        </div>
        <div className="global-search-scope-actions">
          {workspaceDir && !scopeInfo.isWorkspaceRoot && (
            <button
              type="button"
              className="global-search-scope-btn"
              title="切回当前工作区根目录"
              data-testid="global-search-reset-scope"
              onClick={onResetSearchToWorkspace}
            >
              工作区
            </button>
          )}
          <button
            type="button"
            className="global-search-scope-btn"
            title="选择其他文件夹作为搜索范围…"
            data-testid="global-search-pick-folder"
            onClick={onPickSearchFolder}
          >
            选择目录
          </button>
        </div>
      </div>

      <div className="global-search-controls">
        <div className="global-search-input-wrap">
          <IconSearch size={13} className="file-filter-icon" />
          <input
            ref={inputRef}
            type="text"
            className="global-search-input"
            placeholder={searchDir ? '在文件夹中搜索…' : '请先选择要搜索的文件夹'}
            value={query}
            data-testid="global-search-input"
            spellCheck={false}
            onChange={(e) => onChangeQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                triggerImmediateSearch();
              }
            }}
          />
          {query && (
            <button
              type="button"
              className="global-search-clear-btn"
              aria-label="清空搜索"
              onClick={() => onChangeQuery('')}
            >
              <IconClose size={10} />
            </button>
          )}
        </div>

        <div className="global-search-toggles">
          <button
            type="button"
            className={`global-search-opt-btn ${caseSensitive ? 'active' : ''}`}
            title="区分大小写"
            aria-label="区分大小写"
            aria-pressed={caseSensitive}
            data-testid="global-search-case-btn"
            onClick={() => setCaseSensitive((v) => !v)}
          >
            Aa
          </button>
          <button
            type="button"
            className={`global-search-opt-btn ${wholeWord ? 'active' : ''}`}
            title="全词匹配"
            aria-label="全词匹配"
            aria-pressed={wholeWord}
            data-testid="global-search-whole-word-btn"
            onClick={() => setWholeWord((v) => !v)}
          >
            ab
          </button>
          <button
            type="button"
            className={`global-search-opt-btn ${showFilters || includeGlob || excludeGlob ? 'active' : ''}`}
            title="包含 / 排除文件过滤"
            aria-label="切换文件过滤"
            aria-expanded={showFilters}
            data-testid="global-search-filters-toggle"
            onClick={() => setShowFilters((v) => !v)}
          >
            ⋯
          </button>
          {searchDir && query && (
            <button
              type="button"
              className="global-search-opt-btn"
              title="重新搜索"
              aria-label="重新搜索"
              data-testid="global-search-refresh-btn"
              onClick={() => {
                lastCompletedSigRef.current = null;
                setRefreshTick((n) => n + 1);
              }}
            >
              <IconRefresh size={12} />
            </button>
          )}
          {groups.length > 0 && (
            <button
              type="button"
              className="global-search-opt-btn"
              title={allCollapsed ? '展开全部结果' : '折叠全部结果'}
              aria-label={allCollapsed ? '展开全部结果' : '折叠全部结果'}
              onClick={toggleCollapseAll}
            >
              <IconFoldVertical size={12} />
            </button>
          )}
        </div>

        {showFilters && (
          <div className="global-search-filters">
            <label className="global-search-filter-field">
              <span>包含文件</span>
              <input
                type="text"
                className="global-search-filter-input"
                placeholder="例如：docs/**, *.md"
                value={includeGlob}
                data-testid="global-search-include-input"
                spellCheck={false}
                onChange={(e) => setIncludeGlob(e.target.value)}
              />
            </label>
            <label className="global-search-filter-field">
              <span>排除文件</span>
              <input
                type="text"
                className="global-search-filter-input"
                placeholder="例如：archive/**, draft*"
                value={excludeGlob}
                data-testid="global-search-exclude-input"
                spellCheck={false}
                onChange={(e) => setExcludeGlob(e.target.value)}
              />
            </label>
          </div>
        )}
      </div>

      {!searchDir ? (
        <div className="sidebar-empty">
          <p>未选择搜索文件夹</p>
          <button
            type="button"
            className="sidebar-open-btn"
            data-testid="global-search-empty-pick-btn"
            onClick={onPickSearchFolder}
          >
            选择文件夹…
          </button>
          <span className="sidebar-hint-sub">
            也可在“文件”页右键任意文件夹并选择「在此文件夹中搜索」({isMac ? '⌘⇧F' : 'Ctrl+Shift+F'})
          </span>
        </div>
      ) : (
        <>
          <div className="global-search-summary" data-testid="global-search-summary">
            {errorMsg ? (
              <span className="global-search-error">{errorMsg}</span>
            ) : searching ? (
              <span>正在搜索…</span>
            ) : !query ? (
              <span>输入关键词在当前范围内全文检索</span>
            ) : groups.length === 0 ? (
              <span>未找到匹配项（已扫描 {result?.scannedFiles ?? 0} 个文档）</span>
            ) : (
              <span>
                在 {groups.length} 个文件中找到 {result?.totalMatches ?? 0} 个结果
                {anyTruncated ? '（已达上限）' : ''}
              </span>
            )}
          </div>

          <div className="global-search-results" data-testid="global-search-results">
            {groups.map((group) => {
              const isCollapsed = collapsedFiles.has(group.path);
              const slashIdx = group.relativePath.lastIndexOf('/');
              const parentRel = slashIdx > 0 ? group.relativePath.slice(0, slashIdx) : '';

              return (
                <div
                  key={group.path}
                  className="global-search-file-group"
                  data-testid="global-search-file-group"
                >
                  <button
                    type="button"
                    className="global-search-file-header"
                    title={normalizeFsPath(group.path)}
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleFileGroup(group.path)}
                  >
                    <span className={`tree-chevron ${!isCollapsed ? 'expanded' : ''}`}>
                      <IconChevronRight size={11} />
                    </span>
                    <IconFileText size={13} className="tree-node-icon file" />
                    <span className="global-search-file-name">{group.fileName}</span>
                    {parentRel && (
                      <span className="global-search-file-dir">{parentRel}</span>
                    )}
                    <span className="global-search-badge">
                      {group.matches.length}
                      {group.truncatedInFile ? '+' : ''}
                    </span>
                  </button>

                  {!isCollapsed && (
                    <ul className="global-search-match-list">
                      {group.matches.map((m) => {
                        const matchKey = `${group.path}:${m.line}:${m.col}`;
                        return (
                          <li key={matchKey}>
                            <button
                              type="button"
                              className={`global-search-match-btn ${activeMatchKey === matchKey ? 'active' : ''}`}
                              data-testid="global-search-match-item"
                              title={`第 ${m.line} 行：${m.lineText}`}
                              onClick={() => {
                                setActiveMatchKey(matchKey);
                                onSelectMatch({
                                  path: group.path,
                                  line: m.line,
                                  col: m.col,
                                  matchLen: m.matchLen,
                                  lineText: m.lineText,
                                  occurrenceInFile: m.occurrenceInFile,
                                  query,
                                  caseSensitive,
                                  wholeWord,
                                });
                              }}
                            >
                              <span className="global-search-line-no">{m.line}</span>
                              <span className="global-search-snippet">
                                {renderHighlightedPreview(m)}
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
});
