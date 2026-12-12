import { memo, useRef } from 'react';
import { ESCAPE_PRIORITY, useModalBehavior } from './modal-layer';

interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

const SHORTCUT_GROUPS: Array<{ title: string; items: Array<[string, string]> }> = [
  {
    title: '标签页、文件与大纲',
    items: [
      ['新建标签页 / 打开 / 保存', 'Ctrl+N / Ctrl+O / Ctrl+S'],
      ['关闭当前标签页 / 切换标签页', 'Ctrl+W / Ctrl+Tab'],
      ['打开文件夹', 'Ctrl+Shift+O'],
      ['聚焦大纲 / 切换文件夹面板', 'Ctrl+Shift+1 / Ctrl+Shift+2'],
      ['显示 / 隐藏左侧栏', 'Ctrl+Shift+L'],
      ['导出 / 打印 PDF', 'Ctrl+P'],
    ],
  },
  {
    title: '视图与查找',
    items: [
      ['切换源代码模式', 'Ctrl+/'],
      ['查找 / 替换', 'Ctrl+F / Ctrl+H (Mac: Cmd+Alt+F)'],
      ['撤销 / 重做', 'Ctrl+Z / Ctrl+Shift+Z 或 Ctrl+Y'],
      ['专注模式 / 打字机模式', 'F8 / F9'],
      ['放大 / 缩小字号', 'Ctrl+= / Ctrl+-'],
    ],
  },
  {
    title: '段落与块元素',
    items: [
      ['1–6 级标题 / 普通段落', 'Ctrl+1..6 / Ctrl+0'],
      ['插入表格 / 代码块 / 公式块', 'Ctrl+T / Ctrl+Shift+K / Ctrl+Shift+M'],
      ['无序 / 有序 / 任务列表', 'Ctrl+Shift+] / [ / X'],
      ['引用块', 'Ctrl+Shift+Q (Mac: Cmd+Alt+Q)'],
    ],
  },
  {
    title: '行内格式',
    items: [
      ['加粗 / 斜体 / 删除线', 'Ctrl+B / Ctrl+I / Alt+Shift+5'],
      ['行内代码 / 超链接', 'Ctrl+` (Mac 同) / Ctrl+K'],
      ['插入本地图片 / 清除格式', 'Ctrl+Shift+I / Ctrl+\\'],
      ['复制为富文本 HTML', 'Ctrl+Shift+C'],
    ],
  },
];

export const ShortcutsModal = memo(function ShortcutsModal({
  open,
  onClose,
}: ShortcutsModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const { onBackdropMouseDown, onBackdropClick } = useModalBehavior(open, dialogRef, {
    priority: ESCAPE_PRIORITY.MODAL,
    canClose: true,
    onClose,
  });

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      data-testid="shortcuts-modal"
      onMouseDown={onBackdropMouseDown}
      onClick={onBackdropClick}
    >
      <div
        ref={dialogRef}
        className="shortcuts-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="快捷键一览"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="shortcuts-header">
          <strong>快捷键一览 (macOS 将 Ctrl 换为 Cmd)</strong>
          <button type="button" className="find-icon-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="shortcuts-grid">
          {SHORTCUT_GROUPS.map((g) => (
            <div key={g.title} className="shortcuts-group">
              <h4>{g.title}</h4>
              {g.items.map(([label, keys]) => (
                <div key={label} className="shortcut-item-row">
                  <span>{label}</span>
                  <kbd>{keys}</kbd>
                </div>
              ))}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
});
