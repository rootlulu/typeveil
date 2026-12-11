import { useEffect, useRef } from 'react';

interface ContextMenuProps {
  open: boolean;
  x: number;
  y: number;
  inTable: boolean;
  onAction: (actionId: string) => void;
  onClose: () => void;
}

export function ContextMenu({ open, x, y, inTable, onAction, onClose }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onBlur = () => onClose();
    window.addEventListener('mousedown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('mousedown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [open, onClose]);

  if (!open) return null;

  const estHeight = inTable ? 470 : 350;
  const safeLeft = typeof window !== 'undefined' ? Math.min(x, window.innerWidth - 245) : x;
  const safeTop = typeof window !== 'undefined' ? Math.min(y, window.innerHeight - estHeight) : y;

  const trigger = (id: string) => {
    onClose();
    onAction(id);
  };

  return (
    <div
      ref={menuRef}
      className="typeveil-context-menu"
      data-testid="editor-context-menu"
      style={{ left: `${Math.max(8, safeLeft)}px`, top: `${Math.max(8, safeTop)}px` }}
      role="menu"
      onMouseDown={(e) => e.preventDefault()}
    >
      <button type="button" onClick={() => trigger('ctx.copy')}>
        <span>复制</span>
        <kbd>Ctrl+C</kbd>
      </button>
      <button type="button" onClick={() => trigger('edit.copy_html')}>
        <span>复制为富文本 HTML</span>
        <kbd>Ctrl+Shift+C</kbd>
      </button>
      <hr />
      <button type="button" onClick={() => trigger('fmt.bold')}>
        <span>加粗</span>
        <kbd>Ctrl+B</kbd>
      </button>
      <button type="button" onClick={() => trigger('fmt.italic')}>
        <span>斜体</span>
        <kbd>Ctrl+I</kbd>
      </button>
      <button type="button" onClick={() => trigger('fmt.code')}>
        <span>行内代码</span>
        <kbd>Ctrl+`</kbd>
      </button>
      <button type="button" onClick={() => trigger('fmt.link')}>
        <span>超链接…</span>
        <kbd>Ctrl+K</kbd>
      </button>
      <button type="button" onClick={() => trigger('fmt.clear')}>
        <span>清除样式</span>
        <kbd>Ctrl+\</kbd>
      </button>
      <hr />
      <button type="button" onClick={() => trigger('para.table')}>
        <span>插入表格</span>
        <kbd>Ctrl+T</kbd>
      </button>
      <button type="button" onClick={() => trigger('para.codeblock')}>
        <span>围栏代码块</span>
        <kbd>Ctrl+Shift+K</kbd>
      </button>
      <button type="button" onClick={() => trigger('para.mathblock')}>
        <span>公式块</span>
        <kbd>Ctrl+Shift+M</kbd>
      </button>
      <button type="button" onClick={() => trigger('fmt.image')}>
        <span>插入本地图片…</span>
        <kbd>Ctrl+Shift+I</kbd>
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
}
