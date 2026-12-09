import { useEffect, useRef } from 'react';
import { getTabDisplayLabel, type OpenDocTab } from '../store/doc-session';
import { IconClose, IconFileText, IconPlus } from './Icons';

interface OpenTabsBarProps {
  tabs: OpenDocTab[];
  activeTabId: string;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onNewTab: () => void;
}

export function OpenTabsBar({
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onNewTab,
}: OpenTabsBarProps) {
  const activeTabRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    activeTabRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [activeTabId]);

  return (
    <div
      className="open-tabs-bar"
      role="tablist"
      aria-label="已打开文档标签栏"
      data-testid="open-tabs-bar"
      onWheel={(e) => {
        if (e.deltaY !== 0) {
          e.currentTarget.scrollLeft += e.deltaY;
        }
      }}
    >
      {tabs.map((tab) => {
        const isActive = tab.tabId === activeTabId;
        const label = getTabDisplayLabel(tab, tabs);
        return (
          <div
            key={tab.tabId}
            ref={isActive ? activeTabRef : undefined}
            role="tab"
            tabIndex={isActive ? 0 : -1}
            aria-selected={isActive}
            className={`doc-tab ${isActive ? 'active' : ''}`}
            data-testid="doc-tab"
            title={tab.path ?? label}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                onCloseTab(tab.tabId);
              }
            }}
            onClick={() => onSelectTab(tab.tabId)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelectTab(tab.tabId);
              }
            }}
          >
            <IconFileText size={13} className="doc-tab-icon" />
            <span
              className="doc-tab-label"
              data-testid={isActive ? 'titlebar-filename' : undefined}
            >
              {label}
            </span>
            {tab.isDirty && (
              <span
                className="titlebar-dirty-dot"
                title="未保存更改"
                aria-label="未保存更改"
                data-testid={isActive ? 'dirty-indicator' : undefined}
              />
            )}
            <button
              type="button"
              className="doc-tab-close"
              title="关闭标签页 (Ctrl+W)"
              aria-label={`关闭 ${label}`}
              data-testid={isActive ? 'active-tab-close' : undefined}
              onClick={(e) => {
                e.stopPropagation();
                onCloseTab(tab.tabId);
              }}
            >
              <IconClose size={11} />
            </button>
          </div>
        );
      })}
      <button
        type="button"
        className="doc-tab-add-btn"
        title="新建标签页 (Ctrl+N)"
        aria-label="新建标签页"
        data-testid="new-tab-btn"
        onClick={onNewTab}
      >
        <IconPlus size={13} />
      </button>
    </div>
  );
}
