import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { desktopApi, type DirEntryItem } from '../bridge/tauri-api';
import { normalizeFsPath, normalizeFsPathForMatch, type OpenDocTab } from '../store/doc-session';
import {
  IconChevronRight,
  IconClose,
  IconFilePlus,
  IconFileText,
  IconFolder,
  IconFolderOpen,
  IconFolderPlus,
  IconPencil,
  IconRefresh,
  IconSearch,
  IconTrash,
} from './Icons';
import { ESCAPE_PRIORITY, useEscapeLayer } from './modal-layer';

interface FolderDrawerProps {
  open: boolean;
  width: number;
  workspaceDir: string | null;
  activePath: string | null;
  openTabs: OpenDocTab[];
  refreshSeq?: number;
  onClose: () => void;
  onResizeWidth: (width: number) => void;
  onResizeCommit?: () => void;
  onOpenFilePath: (path: string) => void;
  onCreateNoteInDir: (parentDir: string, fileName: string) => Promise<boolean>;
  onCreateFolderInDir: (parentDir: string, folderName: string) => Promise<boolean>;
  onRenameEntry: (targetPath: string, newName: string) => Promise<boolean>;
  onDeleteEntry: (targetPath: string, isDir: boolean) => Promise<boolean>;
  onRevealInFileManager: (targetPath: string) => void;
  onRequestOpenFolderDialog: () => void;
}

interface TreeContextMenuState {
  open: boolean;
  x: number;
  y: number;
  targetPath: string;
  isDir: boolean;
  isRoot: boolean;
}

export const FolderDrawer = memo(function FolderDrawer({
  open,
  width,
  workspaceDir,
  activePath,
  openTabs,
  refreshSeq = 0,
  onClose,
  onResizeWidth,
  onResizeCommit,
  onOpenFilePath,
  onCreateNoteInDir,
  onCreateFolderInDir,
  onRenameEntry,
  onDeleteEntry,
  onRevealInFileManager,
  onRequestOpenFolderDialog,
}: FolderDrawerProps) {
  const [expandedDirs, setExpandedDirs] = useState<Set<string>>(() => new Set());
  const [childrenByDir, setChildrenByDir] = useState<Record<string, DirEntryItem[]>>({});
  const [fileFilter, setFileFilter] = useState('');
  const [creatingTarget, setCreatingTarget] = useState<{
    parentDir: string;
    kind: 'note' | 'folder';
  } | null>(null);
  const [createDraft, setCreateDraft] = useState('');
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [treeMenu, setTreeMenu] = useState<TreeContextMenuState | null>(null);

  const createInputRef = useRef<HTMLInputElement | null>(null);
  const createSubmittingRef = useRef(false);
  const renameSubmittingRef = useRef(false);
  const treeMenuRef = useRef<HTMLDivElement | null>(null);
  const workspaceGenRef = useRef(0);
  const refreshInFlightGenRef = useRef<number | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const expandedDirsRef = useRef(expandedDirs);
  expandedDirsRef.current = expandedDirs;
  const creatingTargetRef = useRef(creatingTarget);
  creatingTargetRef.current = creatingTarget;
  const renamingPathRef = useRef(renamingPath);
  renamingPathRef.current = renamingPath;
  const workspaceDirRef = useRef(workspaceDir);
  workspaceDirRef.current = workspaceDir;

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  const loadDirEntries = useCallback(async (dirPath: string) => {
    const gen = workspaceGenRef.current;
    try {
      const list = await desktopApi.listWorkspaceDir(dirPath);
      if (gen !== workspaceGenRef.current) return;
      setChildrenByDir((prev) => {
        const existing = prev[dirPath];
        if (
          existing &&
          existing.length === list.length &&
          existing.every(
            (item, idx) =>
              item.path === list[idx].path &&
              item.name === list[idx].name &&
              item.isDir === list[idx].isDir,
          )
        ) {
          return prev;
        }
        return { ...prev, [dirPath]: list };
      });
    } catch {
      if (gen !== workspaceGenRef.current) return;
      setChildrenByDir((prev) => {
        if (!(dirPath in prev)) return prev;
        const next = { ...prev };
        delete next[dirPath];
        return next;
      });
      if (dirPath !== workspaceDirRef.current) {
        setExpandedDirs((prev) => {
          if (!prev.has(dirPath)) return prev;
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
      }
    }
  }, []);

  const refreshExpandedTree = useCallback(async (force = false) => {
    if (!workspaceDir) return;
    const gen = workspaceGenRef.current;
    if (!force && refreshInFlightGenRef.current === gen) return;
    refreshInFlightGenRef.current = gen;
    try {
      const dirsToLoad = [workspaceDir, ...Array.from(expandedDirsRef.current)];
      await Promise.all(dirsToLoad.map((d) => loadDirEntries(d)));
    } finally {
      if (refreshInFlightGenRef.current === gen) {
        refreshInFlightGenRef.current = null;
      }
    }
  }, [loadDirEntries, workspaceDir]);

  useEffect(() => {
    workspaceGenRef.current += 1;
    expandedDirsRef.current = new Set();
    setExpandedDirs(new Set());
    setChildrenByDir({});
    setFileFilter('');
    setCreatingTarget(null);
    setRenamingPath(null);
    setTreeMenu(null);
  }, [workspaceDir]);

  useEffect(() => {
    if (open && workspaceDir) {
      void refreshExpandedTree(true);
    }
  }, [open, workspaceDir, refreshExpandedTree]);

  useEffect(() => {
    if (open && workspaceDir && refreshSeq > 0) {
      void refreshExpandedTree(true);
    }
  }, [open, refreshExpandedTree, refreshSeq, workspaceDir]);

  // Auto-sync external folder/file creations, renames, and deletions on focus, visibility change, and quiet 2.5s poll.
  useEffect(() => {
    if (!open || !workspaceDir) return;
    const syncIfIdle = () => {
      if (document.hidden || creatingTargetRef.current || renamingPathRef.current) return;
      void refreshExpandedTree();
    };
    window.addEventListener('focus', syncIfIdle);
    document.addEventListener('visibilitychange', syncIfIdle);
    const interval = window.setInterval(syncIfIdle, 2500);
    return () => {
      window.removeEventListener('focus', syncIfIdle);
      document.removeEventListener('visibilitychange', syncIfIdle);
      window.clearInterval(interval);
    };
  }, [open, refreshExpandedTree, workspaceDir]);

  useEffect(() => {
    if (creatingTarget) {
      createInputRef.current?.focus();
    }
  }, [creatingTarget]);

  useEscapeLayer(Boolean(treeMenu?.open), ESCAPE_PRIORITY.POPOVER, () => setTreeMenu(null));

  useEffect(() => {
    if (!treeMenu?.open) return;
    const onDown = (e: MouseEvent) => {
      if (treeMenuRef.current && !treeMenuRef.current.contains(e.target as Node)) {
        setTreeMenu(null);
      }
    };
    const onBlur = () => setTreeMenu(null);
    window.addEventListener('mousedown', onDown);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('blur', onBlur);
    };
  }, [treeMenu]);

  const openPathSet = useMemo(() => {
    const s = new Set<string>();
    for (const t of openTabs) {
      if (t.path) s.add(normalizeFsPathForMatch(t.path));
    }
    return s;
  }, [openTabs]);

  const pruneSubtreeState = useCallback((targetPath: string) => {
    const normT = normalizeFsPathForMatch(targetPath);
    const isUnderTarget = (candidate: string) => {
      const nc = normalizeFsPathForMatch(candidate);
      return nc === normT || nc.startsWith(`${normT}/`);
    };
    setExpandedDirs((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const d of prev) {
        if (isUnderTarget(d)) changed = true;
        else next.add(d);
      }
      return changed ? next : prev;
    });
    setChildrenByDir((prev) => {
      let changed = false;
      const next: Record<string, DirEntryItem[]> = {};
      for (const [dirKey, list] of Object.entries(prev)) {
        if (isUnderTarget(dirKey)) changed = true;
        else next[dirKey] = list;
      }
      return changed ? next : prev;
    });
  }, []);

  if (!open) return null;

  const normActivePath = activePath ? normalizeFsPathForMatch(activePath) : '';
  const filterQuery = fileFilter.trim().toLowerCase();

  const toggleDirExpand = (dirPath: string) => {
    setExpandedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) {
        next.delete(dirPath);
      } else {
        next.add(dirPath);
        void loadDirEntries(dirPath);
      }
      return next;
    });
  };

  const beginCreateInDir = (parentDir: string, kind: 'note' | 'folder') => {
    if (workspaceDir && parentDir !== workspaceDir) {
      setExpandedDirs((prev) => {
        const next = new Set(prev);
        next.add(parentDir);
        return next;
      });
      if (!childrenByDir[parentDir]) {
        void loadDirEntries(parentDir);
      }
    }
    setCreatingTarget({ parentDir, kind });
    setCreateDraft('');
  };

  const rejectControlPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData?.getData('text/plain') ?? '';
    for (let i = 0; i < pasted.length; i++) {
      const code = pasted.charCodeAt(i);
      if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
        e.preventDefault();
        return;
      }
    }
  };

  const submitCreateEntry = async () => {
    if (!creatingTarget || createSubmittingRef.current) return;
    const { parentDir, kind } = creatingTarget;
    const draftSnapshot = createDraft;
    if (draftSnapshot.trim().length === 0) {
      setCreatingTarget(null);
      setCreateDraft('');
      return;
    }
    createSubmittingRef.current = true;
    try {
      const ok =
        kind === 'note'
          ? await onCreateNoteInDir(parentDir, draftSnapshot)
          : await onCreateFolderInDir(parentDir, draftSnapshot);
      if (ok) {
        setCreatingTarget(null);
        setCreateDraft('');
        await refreshExpandedTree(true);
      }
    } finally {
      createSubmittingRef.current = false;
    }
  };

  const submitRenameEntry = async (targetPath: string) => {
    if (renameSubmittingRef.current) return;
    const rawDraft = renameDraft;
    const oldName = normalizeFsPath(targetPath).split('/').pop() ?? '';
    if (rawDraft.trim().length === 0 || rawDraft.trim() === oldName) {
      setRenamingPath(null);
      return;
    }
    renameSubmittingRef.current = true;
    try {
      const ok = await onRenameEntry(targetPath, rawDraft);
      if (ok) {
        setRenamingPath(null);
        pruneSubtreeState(targetPath);
        await refreshExpandedTree(true);
      }
    } finally {
      renameSubmittingRef.current = false;
    }
  };

  const openEntryContextMenu = (
    e: React.MouseEvent,
    targetPath: string,
    isDir: boolean,
    isRoot: boolean,
  ) => {
    e.preventDefault();
    e.stopPropagation();
    const clampedX = Math.max(8, Math.min(e.clientX, window.innerWidth - 220));
    const clampedY = Math.max(8, Math.min(e.clientY, window.innerHeight - 260));
    setTreeMenu({
      open: true,
      x: clampedX,
      y: clampedY,
      targetPath,
      isDir,
      isRoot,
    });
  };

  const startResizeDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startX = e.clientX;
    const startW = width;
    const onMove = (mv: MouseEvent) => {
      onResizeWidth(startW - (mv.clientX - startX));
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onEnd);
      window.removeEventListener('blur', onEnd);
      if (resizeCleanupRef.current === cleanup) {
        resizeCleanupRef.current = null;
      }
    };
    const onEnd = () => {
      cleanup();
      onResizeCommit?.();
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd);
    window.addEventListener('blur', onEnd);
  };

  const entryMatchesFilter = (entry: DirEntryItem): boolean => {
    if (!filterQuery) return true;
    if (entry.name.toLowerCase().includes(filterQuery)) return true;
    if (entry.isDir) {
      const kids = childrenByDir[entry.path];
      if (kids && kids.some((k) => entryMatchesFilter(k))) return true;
    }
    return false;
  };

  const renderDirNodes = (dirPath: string, depth: number) => {
    const rawList = childrenByDir[dirPath] ?? [];
    const list = filterQuery ? rawList.filter(entryMatchesFilter) : rawList;
    const showInlineCreateHere = creatingTarget?.parentDir === dirPath;
    const hasDirSibling = list.some((e) => e.isDir);
    const showFileSpacer = depth > 0 || hasDirSibling;

    return (
      <ul
        className={depth === 0 ? 'file-list' : 'file-list file-list-nested'}
        role={depth === 0 ? 'tree' : 'group'}
      >
        {showInlineCreateHere && (
          <li className="file-inline-editor">
            <input
              ref={createInputRef}
              type="text"
              className="file-inline-input"
              data-testid="sidebar-create-input"
              placeholder={creatingTarget.kind === 'note' ? '新笔记名称.md' : '新文件夹名称'}
              value={createDraft}
              spellCheck={false}
              onPaste={rejectControlPaste}
              onChange={(e) => setCreateDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void submitCreateEntry();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  setCreatingTarget(null);
                }
              }}
              onBlur={() => void submitCreateEntry()}
            />
          </li>
        )}

        {list.map((entry) => {
          const isExpanded = entry.isDir && expandedDirs.has(entry.path);
          const normEntry = normalizeFsPathForMatch(entry.path);
          const isEntryActive = !entry.isDir && normEntry === normActivePath;
          const isEntryOpen = !entry.isDir && openPathSet.has(normEntry);

          return (
            <li key={entry.path} className="file-entry-li" role="treeitem" aria-expanded={entry.isDir ? isExpanded : undefined}>
              {renamingPath === entry.path ? (
                <div className="file-inline-editor">
                  <input
                    type="text"
                    className="file-inline-input"
                    value={renameDraft}
                    autoFocus
                    spellCheck={false}
                    onPaste={rejectControlPaste}
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                        e.preventDefault();
                        void submitRenameEntry(entry.path);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setRenamingPath(null);
                      }
                    }}
                    onBlur={() => void submitRenameEntry(entry.path)}
                  />
                </div>
              ) : (
                <div
                  className="file-entry-row"
                  onContextMenu={(e) => openEntryContextMenu(e, entry.path, entry.isDir, false)}
                >
                  <button
                    type="button"
                    className={`file-item-btn ${entry.isDir ? 'is-dir' : ''} ${isEntryActive ? 'active' : ''}`}
                    title={normalizeFsPath(entry.path)}
                    onClick={() => {
                      if (entry.isDir) {
                        toggleDirExpand(entry.path);
                      } else {
                        onOpenFilePath(entry.path);
                      }
                    }}
                  >
                    {entry.isDir ? (
                      <>
                        <span className={`tree-chevron ${isExpanded ? 'expanded' : ''}`}>
                          <IconChevronRight size={11} />
                        </span>
                        {isExpanded ? (
                          <IconFolderOpen size={14} className="tree-node-icon folder" />
                        ) : (
                          <IconFolder size={14} className="tree-node-icon folder" />
                        )}
                      </>
                    ) : (
                      <>
                        {showFileSpacer && <span className="tree-chevron-spacer" />}
                        <IconFileText size={14} className="tree-node-icon file" />
                      </>
                    )}
                    <span className="file-item-name">{entry.name}</span>
                    {isEntryOpen && !isEntryActive && (
                      <span className="file-open-dot" title="已在顶部标签栏打开" />
                    )}
                  </button>
                  <div className="file-entry-hover-ops">
                    <button
                      type="button"
                      className="file-mini-op"
                      title="重命名"
                      aria-label={`重命名 ${entry.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setRenamingPath(entry.path);
                        setRenameDraft(entry.name);
                      }}
                    >
                      <IconPencil size={12} />
                    </button>
                    <button
                      type="button"
                      className="file-mini-op"
                      title="删除"
                      aria-label={`删除 ${entry.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        const target = entry.path;
                        void onDeleteEntry(target, entry.isDir).then((ok) => {
                          if (ok) {
                            pruneSubtreeState(target);
                          }
                          void refreshExpandedTree(true);
                        });
                      }}
                    >
                      <IconTrash size={12} />
                    </button>
                  </div>
                </div>
              )}

              {entry.isDir && isExpanded && renderDirNodes(entry.path, depth + 1)}
            </li>
          );
        })}
      </ul>
    );
  };

  const rootFolderName = workspaceDir
    ? workspaceDir.replace(/\\/g, '/').split('/').filter(Boolean).pop() || workspaceDir
    : '';

  return (
    <aside
      className="folder-drawer"
      style={{ width: `${width}px` }}
      data-testid="file-tree"
    >
      <div
        className="folder-drawer-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整文件夹面板宽度"
        onMouseDown={startResizeDrag}
      />

      <div className="sidebar-section-header">
        <span
          className="sidebar-section-title folder-root-title"
          title={workspaceDir ? normalizeFsPath(workspaceDir) : '文件夹'}
        >
          <IconFolderOpen size={13} className="folder-root-icon" />
          <span className="folder-root-name">{workspaceDir ? rootFolderName : '文件夹'}</span>
        </span>
        <div className="sidebar-section-actions">
          {workspaceDir && (
            <>
              <button
                type="button"
                className="pane-icon-btn"
                title="新建笔记 (.md)"
                aria-label="新建笔记"
                data-testid="sidebar-new-note-btn"
                onClick={() => beginCreateInDir(workspaceDir, 'note')}
              >
                <IconFilePlus size={14} />
              </button>
              <button
                type="button"
                className="pane-icon-btn"
                title="新建子文件夹"
                aria-label="新建子文件夹"
                data-testid="sidebar-new-folder-btn"
                onClick={() => beginCreateInDir(workspaceDir, 'folder')}
              >
                <IconFolderPlus size={14} />
              </button>
              <button
                type="button"
                className="pane-icon-btn"
                title="刷新目录"
                aria-label="刷新目录"
                data-testid="sidebar-refresh-btn"
                onClick={() => void refreshExpandedTree(true)}
              >
                <IconRefresh size={13} />
              </button>
              <button
                type="button"
                className="pane-icon-btn"
                title="切换文件夹… (Ctrl+Shift+O)"
                aria-label="切换文件夹"
                onClick={onRequestOpenFolderDialog}
              >
                <IconFolderOpen size={14} />
              </button>
            </>
          )}
          <button
            type="button"
            className="pane-icon-btn"
            title="收起文件夹面板 (Ctrl+Shift+2)"
            aria-label="收起文件夹面板"
            onClick={onClose}
          >
            <IconClose size={12} />
          </button>
        </div>
      </div>

      {!workspaceDir ? (
        <div className="sidebar-empty">
          <p>未打开本地文件夹</p>
          <button
            type="button"
            className="sidebar-open-btn"
            data-testid="drawer-open-folder-btn"
            onClick={onRequestOpenFolderDialog}
          >
            打开文件夹…
          </button>
          <span className="sidebar-hint-sub">或直接将文件夹 / .md 文件拖入窗口</span>
        </div>
      ) : (
        <div
          className="folder-drawer-body"
          onContextMenu={(e) => openEntryContextMenu(e, workspaceDir, true, true)}
        >
          <div className="file-filter-box">
            <IconSearch size={13} className="file-filter-icon" />
            <input
              type="text"
              className="file-filter-input"
              placeholder="过滤文件名…"
              value={fileFilter}
              data-testid="sidebar-file-filter"
              spellCheck={false}
              onChange={(e) => setFileFilter(e.target.value)}
            />
            {fileFilter && (
              <button
                type="button"
                className="file-filter-clear"
                aria-label="清空过滤"
                onClick={() => setFileFilter('')}
              >
                <IconClose size={10} />
              </button>
            )}
          </div>
          {renderDirNodes(workspaceDir, 0)}
        </div>
      )}

      {treeMenu?.open && (
        <div
          ref={treeMenuRef}
          className="typeveil-context-menu"
          style={{ left: `${treeMenu.x}px`, top: `${treeMenu.y}px` }}
          role="menu"
          data-testid="folder-context-menu"
        >
          {!treeMenu.isDir && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                const p = treeMenu.targetPath;
                setTreeMenu(null);
                onOpenFilePath(p);
              }}
            >
              <span>打开</span>
            </button>
          )}
          {treeMenu.isDir && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const dir = treeMenu.targetPath;
                  setTreeMenu(null);
                  beginCreateInDir(dir, 'note');
                }}
              >
                <span>新建笔记 (.md)</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const dir = treeMenu.targetPath;
                  setTreeMenu(null);
                  beginCreateInDir(dir, 'folder');
                }}
              >
                <span>新建子文件夹</span>
              </button>
              <hr />
            </>
          )}
          {!treeMenu.isRoot && (
            <>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const p = treeMenu.targetPath;
                  const name = p.replace(/\\/g, '/').split('/').pop() || p;
                  setTreeMenu(null);
                  setRenamingPath(p);
                  setRenameDraft(name);
                }}
              >
                <span>重命名</span>
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const p = treeMenu.targetPath;
                  const isD = treeMenu.isDir;
                  setTreeMenu(null);
                  void onDeleteEntry(p, isD).then((ok) => {
                    if (ok) {
                      pruneSubtreeState(p);
                    }
                    void refreshExpandedTree(true);
                  });
                }}
              >
                <span>删除</span>
              </button>
              <hr />
            </>
          )}
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setTreeMenu(null);
              void refreshExpandedTree(true);
            }}
          >
            <span>刷新目录</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const p = treeMenu.targetPath;
              setTreeMenu(null);
              onRevealInFileManager(p);
            }}
          >
            <span>在文件管理器中显示</span>
          </button>
          {treeMenu.isRoot && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setTreeMenu(null);
                onRequestOpenFolderDialog();
              }}
            >
              <span>切换文件夹…</span>
            </button>
          )}
        </div>
      )}
    </aside>
  );
});
