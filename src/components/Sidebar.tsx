import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { isMacPlatform } from '../bridge/tauri-api';
import type { TocHeading } from '../store/doc-session';
import { IconChevronRight, IconFoldVertical } from './Icons';

interface SidebarProps {
  open: boolean;
  width: number;
  activeTabId: string;
  toc: TocHeading[];
  activeHeadingIndex: number;
  onResizeWidth: (width: number) => void;
  onResizeCommit: () => void;
  onJumpHeading: (index: number, line: number) => void;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

export const Sidebar = memo(function Sidebar({
  open,
  width,
  activeTabId,
  toc,
  activeHeadingIndex,
  onResizeWidth,
  onResizeCommit,
  onJumpHeading,
}: SidebarProps) {
  const [collapsedByTab, setCollapsedByTab] = useState<Record<string, Set<string>>>({});
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const collapsedHeadingIds = collapsedByTab[activeTabId] ?? EMPTY_SET;

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  const visibleTocRows = useMemo(() => {
    const result: Array<{ item: TocHeading; index: number; hasChildren: boolean; collapsed: boolean }> = [];
    let hiddenAboveLevel: number | null = null;

    for (let i = 0; i < toc.length; i++) {
      const cur = toc[i];
      if (hiddenAboveLevel !== null) {
        if (cur.level > hiddenAboveLevel) {
          continue;
        }
        hiddenAboveLevel = null;
      }
      const next = toc[i + 1];
      const hasChildren = Boolean(next && next.level > cur.level);
      const isCollapsed = hasChildren && collapsedHeadingIds.has(cur.id);
      if (isCollapsed) {
        hiddenAboveLevel = cur.level;
      }
      result.push({ item: cur, index: i, hasChildren, collapsed: isCollapsed });
    }
    return result;
  }, [toc, collapsedHeadingIds]);

  const showFoldGutter = useMemo(() => visibleTocRows.some((r) => r.hasChildren), [visibleTocRows]);
  const hasAnyCollapsed = useMemo(() => visibleTocRows.some((r) => r.collapsed), [visibleTocRows]);

  if (!open) return null;

  const updateCurrentTabCollapsed = (updater: (prev: ReadonlySet<string>) => Set<string>) => {
    setCollapsedByTab((prev) => {
      const nextSet = updater(prev[activeTabId] ?? EMPTY_SET);
      const nextMap: Record<string, Set<string>> = { ...prev, [activeTabId]: nextSet };
      const keys = Object.keys(nextMap);
      if (keys.length > 32) {
        for (const k of keys) {
          if (k !== activeTabId) {
            delete nextMap[k];
            break;
          }
        }
      }
      return nextMap;
    });
  };

  const toggleHeadingFold = (id: string) => {
    updateCurrentTabCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleFoldAll = () => {
    if (hasAnyCollapsed) {
      updateCurrentTabCollapsed(() => new Set());
    } else {
      const parents = new Set<string>();
      for (let i = 0; i < toc.length - 1; i++) {
        if (toc[i + 1].level > toc[i].level) parents.add(toc[i].id);
      }
      updateCurrentTabCollapsed(() => parents);
    }
  };

  const startResizeDrag = (e: React.MouseEvent) => {
    e.preventDefault();
    resizeCleanupRef.current?.();
    const startX = e.clientX;
    const startW = width;
    const onMove = (mv: MouseEvent) => {
      onResizeWidth(startW + (mv.clientX - startX));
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
      onResizeCommit();
    };
    resizeCleanupRef.current = cleanup;
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onEnd);
    window.addEventListener('blur', onEnd);
  };

  return (
    <aside
      className="sidebar"
      style={{ width: `${width}px` }}
      data-testid="sidebar"
    >
      <div className="sidebar-section-header" data-testid="sidebar-outline-pane">
        <span className="sidebar-section-title">大纲</span>
        <div className="sidebar-section-actions">
          {toc.length > 1 && (
            <button
              type="button"
              className="pane-icon-btn"
              title={hasAnyCollapsed ? '全部展开' : '折叠子标题'}
              aria-label={hasAnyCollapsed ? '全部展开' : '折叠子标题'}
              onClick={toggleFoldAll}
            >
              <IconFoldVertical size={13} />
            </button>
          )}
        </div>
      </div>

      <div className="sidebar-outline-body">
        {toc.length === 0 ? (
          <div className="sidebar-empty">
            <p>暂无标题大纲</p>
            <span className="sidebar-hint-sub">
              输入 # 标题 或按 {isMacPlatform() ? '⌘1' : 'Ctrl+1'} 生成目录
            </span>
          </div>
        ) : (
          <ul className={`toc-list ${showFoldGutter ? 'has-fold' : 'flat-toc'}`} data-testid="toc-list">
            {visibleTocRows.map(({ item, index, hasChildren, collapsed }) => {
              return (
                <li key={item.id} className={`toc-item toc-level-${item.level}`}>
                  <div className={`toc-row ${index === activeHeadingIndex ? 'active' : ''}`}>
                    {showFoldGutter &&
                      (hasChildren ? (
                        <button
                          type="button"
                          className={`toc-fold-btn ${collapsed ? '' : 'expanded'}`}
                          aria-label={collapsed ? '展开章节' : '折叠章节'}
                          onClick={() => toggleHeadingFold(item.id)}
                        >
                          <IconChevronRight size={11} />
                        </button>
                      ) : (
                        <span className="toc-fold-spacer" />
                      ))}
                    <button
                      type="button"
                      className={`toc-btn ${index === activeHeadingIndex ? 'active' : ''}`}
                      onClick={() => onJumpHeading(index, item.line)}
                      title={item.text}
                    >
                      {item.text}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div
        className="sidebar-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整大纲栏宽度"
        onMouseDown={startResizeDrag}
      />
    </aside>
  );
});
