import { memo, useEffect, useRef, useState } from 'react';
import { isMacPlatform, type CustomThemeItem, type LicenseStatusPayload } from '../bridge/tauri-api';
import { BUILTIN_THEMES, type EditorMode, type ThemeId, type WordStats } from '../store/doc-session';
import { IconCode, IconHelpCircle, IconSearch, IconSidebarLeft, IconSidebarRight } from './Icons';
import { ESCAPE_PRIORITY, useEscapeLayer } from './modal-layer';

interface StatusBarProps {
  sidebarOpen: boolean;
  folderPanelOpen: boolean;
  globalSearchOpen: boolean;
  mode: EditorMode;
  theme: ThemeId;
  customThemes: CustomThemeItem[];
  focusMode: boolean;
  typewriterMode: boolean;
  autoSave: boolean;
  zoomPercent: number;
  stats: WordStats;
  notice: string | null;
  availableUpdateVersion?: string | null;
  onOpenUpdate?: () => void;
  licenseStatus?: LicenseStatusPayload | null;
  onOpenLicense?: () => void;
  onToggleSidebar: () => void;
  onToggleFolderPanel: () => void;
  onToggleGlobalSearch: () => void;
  onToggleSourceMode: () => void;
  onToggleFocusMode: () => void;
  onToggleTypewriterMode: () => void;
  onToggleAutoSave: () => void;
  onResetZoom: () => void;
  onOpenShortcuts: () => void;
  onSelectTheme: (theme: ThemeId) => void;
  onOpenThemePopover: () => void;
}

export const StatusBar = memo(function StatusBar({
  sidebarOpen,
  folderPanelOpen,
  globalSearchOpen,
  mode,
  theme,
  customThemes,
  focusMode,
  typewriterMode,
  autoSave,
  zoomPercent,
  stats,
  notice,
  availableUpdateVersion,
  onOpenUpdate,
  licenseStatus,
  onOpenLicense,
  onToggleSidebar,
  onToggleFolderPanel,
  onToggleGlobalSearch,
  onToggleSourceMode,
  onToggleFocusMode,
  onToggleTypewriterMode,
  onToggleAutoSave,
  onResetZoom,
  onOpenShortcuts,
  onSelectTheme,
  onOpenThemePopover,
}: StatusBarProps) {
  const [statsOpen, setStatsOpen] = useState(false);
  const statsPopoverRef = useRef<HTMLDivElement | null>(null);
  const wordcountBtnRef = useRef<HTMLButtonElement | null>(null);

  useEscapeLayer(statsOpen, ESCAPE_PRIORITY.POPOVER, () => setStatsOpen(false));

  useEffect(() => {
    if (!statsOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        statsPopoverRef.current &&
        !statsPopoverRef.current.contains(target) &&
        !wordcountBtnRef.current?.contains(target)
      ) {
        setStatsOpen(false);
      }
    };
    window.addEventListener('mousedown', onDown, true);
    return () => {
      window.removeEventListener('mousedown', onDown, true);
    };
  }, [statsOpen]);

  const isMac = isMacPlatform();

  return (
    <footer className="statusbar" data-testid="statusbar">
      <div className="statusbar-left">
        <button
          type="button"
          className={`status-ghost-btn ${sidebarOpen ? 'active' : ''}`}
          title={`显示 / 隐藏左侧大纲栏 (${isMac ? '⌘⇧L' : 'Ctrl+Shift+L'})`}
          aria-label="切换左侧大纲栏"
          data-testid="toggle-sidebar-btn"
          onClick={onToggleSidebar}
        >
          <IconSidebarLeft size={13} />
          <span>大纲</span>
        </button>
        <button
          type="button"
          className={`status-ghost-btn ${mode === 'source' ? 'active' : ''}`}
          title={`切换源代码模式 (${isMac ? '⌘/' : 'Ctrl+/'})`}
          aria-label="切换源代码模式"
          data-testid="toggle-source-btn"
          onClick={onToggleSourceMode}
        >
          <IconCode size={13} />
          <span>源码</span>
        </button>
      </div>

      <div className="statusbar-center" aria-live="polite">
        {notice && <span className="status-notice">{notice}</span>}
      </div>

      <div className="statusbar-right">
        {availableUpdateVersion && onOpenUpdate && (
          <button
            type="button"
            className="status-ghost-btn update-status-btn"
            title={`发现新版本 v${availableUpdateVersion}，点击查看更新日志`}
            data-testid="update-status-btn"
            onClick={onOpenUpdate}
          >
            <span className="update-status-dot" />
            <span>发现新版本 v{availableUpdateVersion}</span>
          </button>
        )}
        {licenseStatus?.status === 'trial' && onOpenLicense && (
          <button
            type="button"
            className={`status-ghost-btn trial-status-btn ${licenseStatus.trialDaysLeft <= 2 ? 'urgent' : ''}`}
            title="点击输入激活码升级正版授权"
            data-testid="trial-status-btn"
            onClick={onOpenLicense}
          >
            试用剩余 {licenseStatus.trialDaysLeft} 天 · 激活
          </button>
        )}
        <button
          type="button"
          className={`status-ghost-btn ${autoSave ? 'active' : ''}`}
          title="开启后已落盘文档停笔 2 秒自动保存"
          data-testid="autosave-badge"
          onClick={onToggleAutoSave}
        >
          <span className={`autosave-dot ${autoSave ? 'on' : ''}`} />
          <span>{autoSave ? '自动保存' : '手动保存'}</span>
        </button>
        {zoomPercent !== 100 && (
          <button
            type="button"
            className="status-ghost-btn active"
            title="点击重置为 100% 字号"
            data-testid="zoom-badge"
            onClick={onResetZoom}
          >
            {zoomPercent}%
          </button>
        )}
        {focusMode && (
          <button
            type="button"
            className="status-ghost-btn active"
            title="点击关闭专注模式 (F8)"
            data-testid="focus-mode-badge"
            onClick={onToggleFocusMode}
          >
            专注
          </button>
        )}
        {typewriterMode && (
          <button
            type="button"
            className="status-ghost-btn active"
            title="点击关闭打字机模式 (F9)"
            data-testid="typewriter-mode-badge"
            onClick={onToggleTypewriterMode}
          >
            打字机
          </button>
        )}
        <button
          ref={wordcountBtnRef}
          type="button"
          className="status-ghost-btn"
          aria-expanded={statsOpen}
          aria-haspopup="dialog"
          data-testid="wordcount-btn"
          onClick={() => {
            const next = !statsOpen;
            setStatsOpen(next);
            if (next) onOpenThemePopover();
          }}
        >
          {stats.words} 词
        </button>
        <button
          type="button"
          className="status-ghost-btn icon-only"
          title="快捷键一览 (F1)"
          aria-label="快捷键一览"
          data-testid="shortcuts-btn"
          onClick={onOpenShortcuts}
        >
          <IconHelpCircle size={13} />
        </button>
        <button
          type="button"
          className={`status-ghost-btn ${globalSearchOpen ? 'active' : ''}`}
          title={`在文件夹中全局搜索 (${isMac ? '⌘⇧F' : 'Ctrl+Shift+F'})`}
          aria-label="全局搜索"
          data-testid="toggle-global-search-btn"
          onClick={onToggleGlobalSearch}
        >
          <IconSearch size={13} />
          <span>搜索</span>
        </button>
        <button
          type="button"
          className={`status-ghost-btn ${folderPanelOpen && !globalSearchOpen ? 'active' : ''}`}
          title={`显示 / 隐藏右侧文件夹面板 (${isMac ? '⌘⇧2' : 'Ctrl+Shift+2'})`}
          aria-label="切换文件夹面板"
          data-testid="toggle-folder-panel-btn"
          onClick={onToggleFolderPanel}
        >
          <IconSidebarRight size={13} />
          <span>文件夹</span>
        </button>
      </div>

      {statsOpen && (
        <div
          ref={statsPopoverRef}
          className="stats-popover"
          data-testid="stats-popover"
        >
          <div className="stats-row">
            <span>词数</span>
            <strong>{stats.words}</strong>
          </div>
          <div className="stats-row">
            <span>字符（不含换行）</span>
            <strong>{stats.chars}</strong>
          </div>
          <div className="stats-row">
            <span>行数</span>
            <strong>{stats.lines}</strong>
          </div>
          <div className="stats-row">
            <span>预计阅读</span>
            <strong>{stats.readingMinutes === 0 ? '0 分钟' : `约 ${stats.readingMinutes} 分钟`}</strong>
          </div>
          <div className="stats-divider" />
          <div className="theme-pills" role="group" aria-label="内置主题切换">
            {BUILTIN_THEMES.map((t) => (
              <button
                key={t.id}
                type="button"
                data-testid={`theme-pill-${t.id}`}
                className={`theme-pill ${theme === t.id ? 'active' : ''}`}
                title={t.label}
                onClick={() => onSelectTheme(t.id)}
              >
                {t.shortLabel}
              </button>
            ))}
          </div>
          {customThemes.length > 0 && (
            <div className="custom-themes-list" data-testid="custom-themes-list">
              {customThemes.map((ct) => (
                <button
                  key={ct.id}
                  type="button"
                  data-testid={`theme-pill-${ct.id}`}
                  className={`theme-pill custom-theme-pill ${theme === ct.id ? 'active' : ''}`}
                  onClick={() => onSelectTheme(ct.id as ThemeId)}
                >
                  {ct.label}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </footer>
  );
});
