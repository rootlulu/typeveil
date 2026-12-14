import { memo, useMemo, useRef } from 'react';
import { isMacPlatform } from '../bridge/tauri-api';
import { ESCAPE_PRIORITY, useModalBehavior } from './modal-layer';

interface ShortcutsModalProps {
  open: boolean;
  onClose: () => void;
}

function buildShortcutGroups(isMac: boolean): Array<{ title: string; items: Array<[string, string]> }> {
  const mod = isMac ? '⌘' : 'Ctrl';
  const shift = isMac ? '⇧' : 'Shift';
  const alt = isMac ? '⌥' : 'Alt';
  const sep = isMac ? '' : '+';
  const m = (k: string) => `${mod}${sep}${k}`;
  const ms = (k: string) => `${mod}${sep}${shift}${sep}${k}`;
  return [
    {
      title: '标签页、文件与大纲',
      items: [
        ['新建标签页 / 打开 / 保存', `${m('N')} / ${m('O')} / ${m('S')}`],
        ['关闭当前标签页 / 切换标签页', `${m('W')} / Ctrl+Tab`],
        ['打开文件夹', ms('O')],
        ['聚焦大纲 / 切换文件夹面板', `${ms('1')} / ${ms('2')}`],
        ['显示 / 隐藏左侧大纲栏', ms('L')],
        ['导出 / 打印 PDF', m('P')],
      ],
    },
    {
      title: '视图与查找',
      items: [
        ['切换源代码模式', m('/')],
        ['查找 / 替换', isMac ? '⌘F / ⌘⌥F' : 'Ctrl+F / Ctrl+H'],
        ['在文件夹中全局搜索', ms('F')],
        ['撤销 / 重做', isMac ? '⌘Z / ⌘⇧Z' : 'Ctrl+Z / Ctrl+Shift+Z 或 Ctrl+Y'],
        ['专注模式 / 打字机模式', 'F8 / F9'],
        ['放大 / 缩小字号', `${m('=')} / ${m('-')}`],
      ],
    },
    {
      title: '段落与块元素',
      items: [
        ['1–6 级标题 / 普通段落', `${m('1..6')} / ${m('0')}`],
        ['插入表格 / 代码块 / 公式块', `${m('T')} / ${ms('K')} / ${ms('M')}`],
        ['无序 / 有序 / 任务列表', `${ms(']')} / ${ms('[')} / ${ms('X')}`],
        ['引用块', isMac ? '⌘⌥Q' : 'Ctrl+Shift+Q'],
      ],
    },
    {
      title: '行内格式',
      items: [
        ['加粗 / 斜体 / 删除线', `${m('B')} / ${m('I')} / ${alt}${sep}${shift}${sep}5`],
        ['行内代码 / 超链接', `Ctrl+\` / ${m('K')}`],
        ['插入本地图片 / 清除格式', `${ms('I')} / ${m('\\')}`],
        ['复制为富文本 HTML', ms('C')],
      ],
    },
  ];
}

export const ShortcutsModal = memo(function ShortcutsModal({
  open,
  onClose,
}: ShortcutsModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const groups = useMemo(() => buildShortcutGroups(isMacPlatform()), []);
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
          <strong>快捷键一览</strong>
          <button type="button" className="find-icon-btn" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </div>
        <div className="shortcuts-grid">
          {groups.map((g) => (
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
