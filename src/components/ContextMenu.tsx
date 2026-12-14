import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isMacPlatform } from '../bridge/tauri-api';
import { ESCAPE_PRIORITY, useEscapeLayer } from './modal-layer';

interface ContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  inTable: boolean;
  onAction: (actionId: string) => void;
  onClose: () => void;
}

export const ContextMenu = memo(function ContextMenu({
  open,
  x,
  y,
  inTable,
  onAction,
  onClose,
}: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: x, top: y });

  useEscapeLayer(open, ESCAPE_PRIORITY.POPOVER, onClose);

  useLayoutEffect(() => {
    if (!open) return;
    const el = menuRef.current;
    if (!el || typeof window === 'undefined') {
      setPos({ left: Math.max(8, x), top: Math.max(8, y) });
      return;
    }
    const rect = el.getBoundingClientRect();
    const maxLeft = Math.max(8, window.innerWidth - rect.width - 8);
    const maxTop = Math.max(8, window.innerHeight - rect.height - 8);
    setPos({
      left: Math.max(8, Math.min(x, maxLeft)),
      top: Math.max(8, Math.min(y, maxTop)),
    });
  }, [open, x, y, inTable]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onBlur = () => onClose();
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [open, onClose]);

  if (!open) return null;

  const isMac = isMacPlatform();
  const m = (k: string) => (isMac ? `⌘${k}` : `Ctrl+${k}`);
  const ms = (k: string) => (isMac ? `⌘⇧${k}` : `Ctrl+Shift+${k}`);

  const trigger = (id: string) => {
    onClose();
    onAction(id);
  };

  return (
    <div
      ref={menuRef}
      className="typeveil-context-menu"
      data-testid="editor-context-menu"
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      role="menu"
      onMouseDown={(e) => e.preventDefault()}
    >
      <button type="button" onClick={() => trigger('ctx.copy')}>
        <span>复制</span>
        <kbd>{m('C')}</kbd>
      </button>
      <button type="button" onClick={() => trigger('edit.copy_html')}>
        <span>复制为富文本 HTML</span>
        <kbd>{ms('C')}</kbd>
      </button>
      <hr />
      <button type="button" onClick={() => trigger('fmt.bold')}>
        <span>加粗</span>
        <kbd>{m('B')}</kbd>
      </button>
      <button type="button" onClick={() => trigger('fmt.italic')}>
        <span>斜体</span>
        <kbd>{m('I')}</kbd>
      </button>
      <button type="button" onClick={() => trigger('fmt.code')}>
        <span>行内代码</span>
        <kbd>Ctrl+`</kbd>
      </button>
      <button type="button" onClick={() => trigger('fmt.link')}>
        <span>超链接…</span>
        <kbd>{m('K')}</kbd>
      </button>
      <button type="button" onClick={() => trigger('fmt.clear')}>
        <span>清除样式</span>
        <kbd>{m('\\')}</kbd>
      </button>
      <hr />
      <button type="button" onClick={() => trigger('para.table')}>
        <span>插入表格</span>
        <kbd>{m('T')}</kbd>
      </button>
      <button type="button" onClick={() => trigger('para.codeblock')}>
        <span>围栏代码块</span>
        <kbd>{ms('K')}</kbd>
      </button>
      <button type="button" onClick={() => trigger('para.mathblock')}>
        <span>公式块</span>
        <kbd>{ms('M')}</kbd>
      </button>
      <button type="button" onClick={() => trigger('fmt.image')}>
        <span>插入本地图片…</span>
        <kbd>{ms('I')}</kbd>
      </button>
      {inTable && (
        <>
          <hr />
          <button type="button" onClick={() => trigger('table.add_row')}>
            <span>表格：下方插入行</span>
          </button>
          <button type="button" onClick={() => trigger('table.del_row')}>
            <span>表格：删除当前行</span>
          </button>
          <button type="button" onClick={() => trigger('table.add_col')}>
            <span>表格：右侧插入列</span>
          </button>
          <button type="button" onClick={() => trigger('table.del_col')}>
            <span>表格：删除当前列</span>
          </button>
        </>
      )}
    </div>
  );
});
