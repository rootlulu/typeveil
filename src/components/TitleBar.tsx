import { memo, useEffect, useRef, useState } from 'react';
import { type CustomThemeItem, desktopApi, isMacPlatform } from '../bridge/tauri-api';
import { BUILTIN_THEMES, getDisplayFileName, type EditorMode, type ThemeId } from '../store/doc-session';
import { ESCAPE_PRIORITY, useEscapeLayer } from './modal-layer';

type TopMenuKey = 'file' | 'edit' | 'para' | 'fmt' | 'view' | 'theme' | 'help';

interface MenuEntry {
  kind: 'item' | 'sep' | 'heading';
  id?: string;
  label?: string;
  shortcut?: string;
  checked?: boolean;
  onClick?: () => void;
}

interface TitleBarProps {
  activeFileName: string;
  locked?: boolean;
  sidebarOpen: boolean;
  folderPanelOpen: boolean;
  mode: EditorMode;
  focusMode: boolean;
  typewriterMode: boolean;
  autoSave: boolean;
  theme: ThemeId;
  customThemes: CustomThemeItem[];
  recentFiles: string[];
  onOpenRecentPath: (path: string) => void;
  onClearRecentFiles: () => void;
  onSelectTheme: (theme: ThemeId) => void;
  onMenuAction: (actionId: string) => void;
}

export const TitleBar = memo(function TitleBar({
  activeFileName,
  locked = false,
  sidebarOpen,
  folderPanelOpen,
  mode,
  focusMode,
  typewriterMode,
  autoSave,
  theme,
  customThemes,
  recentFiles,
  onOpenRecentPath,
  onClearRecentFiles,
  onSelectTheme,
  onMenuAction,
}: TitleBarProps) {
  const isMac = isMacPlatform();
  const [openMenu, setOpenMenu] = useState<TopMenuKey | null>(null);
  const menuBarRef = useRef<HTMLDivElement | null>(null);

  useEscapeLayer(Boolean(openMenu), ESCAPE_PRIORITY.POPOVER, () => setOpenMenu(null));

  useEffect(() => {
    if (!openMenu) return;
    const onDocDown = (e: MouseEvent) => {
      if (menuBarRef.current && !menuBarRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onBlur = () => setOpenMenu(null);
    window.addEventListener('mousedown', onDocDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('mousedown', onDocDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [openMenu]);

  const runAction = (actionId: string) => {
    setOpenMenu(null);
    onMenuAction(actionId);
  };

  // Flat menubar is rendered only on non-macOS (macOS uses native system menu bar).
  const getMenuEntries = (key: TopMenuKey): MenuEntry[] => {
    switch (key) {
      case 'file': {
        const list: MenuEntry[] = [
          { kind: 'item', id: 'file.new', label: '新建标签页', shortcut: 'Ctrl+N' },
          { kind: 'item', id: 'file.open', label: '打开文件…', shortcut: 'Ctrl+O' },
          { kind: 'item', id: 'file.open_folder', label: '打开文件夹…', shortcut: 'Ctrl+Shift+O' },
          { kind: 'sep' },
          { kind: 'item', id: 'file.save', label: '保存', shortcut: 'Ctrl+S' },
          { kind: 'item', id: 'file.save_as', label: '另存为…', shortcut: 'Ctrl+Shift+S' },
          { kind: 'item', id: 'file.toggle_autosave', label: '自动保存', checked: autoSave },
          { kind: 'sep' },
          { kind: 'item', id: 'file.export_pdf', label: '导出 / 打印 PDF…', shortcut: 'Ctrl+P' },
          { kind: 'item', id: 'file.export_html', label: '导出单文件 HTML…' },
        ];
        if (recentFiles.length > 0) {
          list.push({ kind: 'sep' }, { kind: 'heading', label: '最近打开' });
          for (const rp of recentFiles.slice(0, 6)) {
            list.push({
              kind: 'item',
              label: getDisplayFileName(rp),
              onClick: () => {
                setOpenMenu(null);
                onOpenRecentPath(rp);
              },
            });
          }
          list.push({
            kind: 'item',
            label: '清空最近打开',
            onClick: () => {
              setOpenMenu(null);
              onClearRecentFiles();
            },
          });
        }
        list.push(
          { kind: 'sep' },
          { kind: 'item', id: 'file.close_tab', label: '关闭当前标签页', shortcut: 'Ctrl+W' },
          {
            kind: 'item',
            label: '退出',
            shortcut: 'Ctrl+Q',
            onClick: () => {
              setOpenMenu(null);
              void desktopApi.windowClose();
            },
          },
        );
        return list;
      }
      case 'edit':
        return [
          { kind: 'item', id: 'edit.undo', label: '撤销', shortcut: 'Ctrl+Z' },
          { kind: 'item', id: 'edit.redo', label: '重做', shortcut: 'Ctrl+Shift+Z' },
          { kind: 'sep' },
          { kind: 'item', id: 'edit.copy_html', label: '复制为富文本 HTML', shortcut: 'Ctrl+Shift+C' },
          { kind: 'sep' },
          { kind: 'item', id: 'edit.find', label: '查找…', shortcut: 'Ctrl+F' },
          { kind: 'item', id: 'edit.replace', label: '替换…', shortcut: 'Ctrl+H' },
          { kind: 'item', id: 'edit.global_search', label: '在文件夹中查找…', shortcut: 'Ctrl+Shift+F' },
        ];
      case 'para':
        return [
          { kind: 'item', id: 'para.h1', label: '一级标题', shortcut: 'Ctrl+1' },
          { kind: 'item', id: 'para.h2', label: '二级标题', shortcut: 'Ctrl+2' },
          { kind: 'item', id: 'para.h3', label: '三级标题', shortcut: 'Ctrl+3' },
          { kind: 'item', id: 'para.h4', label: '四级标题', shortcut: 'Ctrl+4' },
          { kind: 'item', id: 'para.h5', label: '五级标题', shortcut: 'Ctrl+5' },
          { kind: 'item', id: 'para.h6', label: '六级标题', shortcut: 'Ctrl+6' },
          { kind: 'item', id: 'para.paragraph', label: '普通段落', shortcut: 'Ctrl+0' },
          { kind: 'sep' },
          { kind: 'item', id: 'para.table', label: '插入表格', shortcut: 'Ctrl+T' },
          { kind: 'item', id: 'para.codeblock', label: '围栏代码块', shortcut: 'Ctrl+Shift+K' },
          { kind: 'item', id: 'para.mathblock', label: '数学公式块', shortcut: 'Ctrl+Shift+M' },
          { kind: 'item', id: 'para.quote', label: '引用块', shortcut: 'Ctrl+Shift+Q' },
          { kind: 'sep' },
          { kind: 'item', id: 'para.ul', label: '无序列表', shortcut: 'Ctrl+Shift+]' },
          { kind: 'item', id: 'para.ol', label: '有序列表', shortcut: 'Ctrl+Shift+[' },
          { kind: 'item', id: 'para.task', label: '任务列表', shortcut: 'Ctrl+Shift+X' },
          { kind: 'sep' },
          { kind: 'item', id: 'para.hr', label: '水平分割线' },
        ];
      case 'fmt':
        return [
          { kind: 'item', id: 'fmt.bold', label: '加粗', shortcut: 'Ctrl+B' },
          { kind: 'item', id: 'fmt.italic', label: '斜体', shortcut: 'Ctrl+I' },
          { kind: 'item', id: 'fmt.strike', label: '删除线', shortcut: 'Alt+Shift+5' },
          { kind: 'item', id: 'fmt.code', label: '行内代码', shortcut: 'Ctrl+`' },
          { kind: 'sep' },
          { kind: 'item', id: 'fmt.link', label: '超链接…', shortcut: 'Ctrl+K' },
          { kind: 'item', id: 'fmt.image', label: '插入本地图片…', shortcut: 'Ctrl+Shift+I' },
          { kind: 'sep' },
          { kind: 'item', id: 'fmt.clear', label: '清除样式', shortcut: 'Ctrl+\\' },
        ];
      case 'view':
        return [
          {
            kind: 'item',
            id: 'view.toggle_sidebar',
            label: '左侧大纲栏',
            shortcut: 'Ctrl+Shift+L',
            checked: sidebarOpen,
          },
          {
            kind: 'item',
            id: 'view.toggle_folder_panel',
            label: '右侧文件夹面板',
            shortcut: 'Ctrl+Shift+2',
            checked: folderPanelOpen,
          },
          { kind: 'sep' },
          {
            kind: 'item',
            id: 'view.toggle_source',
            label: '源代码模式',
            shortcut: 'Ctrl+/',
            checked: mode === 'source',
          },
          {
            kind: 'item',
            id: 'view.toggle_focus',
            label: '专注模式',
            shortcut: 'F8',
            checked: focusMode,
          },
          {
            kind: 'item',
            id: 'view.toggle_typewriter',
            label: '打字机模式',
            shortcut: 'F9',
            checked: typewriterMode,
          },
          { kind: 'sep' },
          { kind: 'item', id: 'view.zoom_in', label: '放大字号', shortcut: 'Ctrl+=' },
          { kind: 'item', id: 'view.zoom_out', label: '缩小字号', shortcut: 'Ctrl+-' },
          { kind: 'item', id: 'view.zoom_reset', label: '重置字号 (100%)' },
        ];
      case 'theme': {
        const list: MenuEntry[] = BUILTIN_THEMES.map((t) => ({
          kind: 'item',
          label: t.label,
          checked: theme === t.id,
          onClick: () => {
            setOpenMenu(null);
            onSelectTheme(t.id);
          },
        }));
        if (customThemes.length > 0) {
          list.push({ kind: 'sep' }, { kind: 'heading', label: '自定义主题' });
          for (const ct of customThemes) {
            list.push({
              kind: 'item',
              label: ct.label,
              checked: theme === ct.id,
              onClick: () => {
                setOpenMenu(null);
                onSelectTheme(ct.id as ThemeId);
              },
            });
          }
        }
        list.push(
          { kind: 'sep' },
          { kind: 'item', id: 'theme.open_folder', label: '自定义主题目录路径…' },
        );
        return list;
      }
      case 'help':
        return [
          { kind: 'item', id: 'help.check_update', label: '检查更新…' },
          { kind: 'sep' },
          { kind: 'item', id: 'help.license', label: '输入激活码 / 授权信息…' },
          { kind: 'sep' },
          { kind: 'item', id: 'help.shortcuts', label: '快捷键一览…', shortcut: 'F1' },
        ];
    }
  };

  const TOP_MENUS: Array<{ key: TopMenuKey; label: string }> = [
    { key: 'file', label: '文件' },
    { key: 'edit', label: '编辑' },
    { key: 'para', label: '段落' },
    { key: 'fmt', label: '格式' },
    { key: 'view', label: '视图' },
    { key: 'theme', label: '主题' },
    { key: 'help', label: '帮助' },
  ];

  return (
    <header
      className={`titlebar ${isMac ? 'titlebar-mac' : 'titlebar-win'}`}
      data-testid="titlebar"
    >
      {!isMac && !locked && (
        <div
          ref={menuBarRef}
          className="flat-menubar"
          role="menubar"
          aria-label="主菜单栏"
          data-testid="flat-menubar"
        >
          {TOP_MENUS.map((m) => {
            const isOpen = openMenu === m.key;
            return (
              <div key={m.key} className="flat-menu-item-wrap">
                <button
                  type="button"
                  role="menuitem"
                  aria-haspopup="menu"
                  aria-expanded={isOpen}
                  className={`flat-menu-trigger ${isOpen ? 'open' : ''}`}
                  data-testid={`menubar-${m.key}`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setOpenMenu((cur) => (cur === m.key ? null : m.key))}
                  onMouseEnter={() => {
                    if (openMenu && openMenu !== m.key) setOpenMenu(m.key);
                  }}
                >
                  {m.label}
                </button>
                {isOpen && (
                  <div className="flat-menu-dropdown" role="menu" data-testid={`dropdown-${m.key}`}>
                    {getMenuEntries(m.key).map((entry, idx) => {
                      if (entry.kind === 'sep') return <hr key={`sep-${idx}`} />;
                      if (entry.kind === 'heading') {
                        return (
                          <div key={`head-${idx}`} className="flat-menu-heading">
                            {entry.label}
                          </div>
                        );
                      }
                      return (
                        <button
                          key={`${entry.id ?? entry.label}-${idx}`}
                          type="button"
                          role="menuitem"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            if (entry.onClick) entry.onClick();
                            else if (entry.id) runAction(entry.id);
                          }}
                        >
                          <span className="flat-menu-check">{entry.checked ? '✓' : ''}</span>
                          <span className="flat-menu-label">{entry.label}</span>
                          {entry.shortcut && <kbd>{entry.shortcut}</kbd>}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <div className="titlebar-drag-center" data-tauri-drag-region="">
        <span className="titlebar-app-caption" data-tauri-drag-region="">
          {activeFileName} — Typeveil
        </span>
      </div>

      <div className="titlebar-right">
        {!isMac && (
          <div className="win-controls">
            <button
              type="button"
              className="win-ctrl-btn"
              aria-label="最小化"
              onClick={() => void desktopApi.windowMinimize()}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" shapeRendering="crispEdges" aria-hidden="true">
                <rect x="1" y="5" width="8" height="1" fill="currentColor" />
              </svg>
            </button>
            <button
              type="button"
              className="win-ctrl-btn"
              aria-label="最大化"
              onClick={() => void desktopApi.windowToggleMaximize()}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" shapeRendering="crispEdges" aria-hidden="true">
                <rect x="1.5" y="1.5" width="7" height="7" stroke="currentColor" strokeWidth="1" />
              </svg>
            </button>
            <button
              type="button"
              className="win-ctrl-btn win-ctrl-close"
              aria-label="关闭窗口"
              onClick={() => void desktopApi.windowClose()}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.1" />
              </svg>
            </button>
          </div>
        )}
      </div>
    </header>
  );
});
