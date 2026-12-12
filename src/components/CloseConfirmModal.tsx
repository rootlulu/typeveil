import { memo, useRef } from 'react';
import { ESCAPE_PRIORITY, useModalBehavior } from './modal-layer';

interface CloseConfirmModalProps {
  open: boolean;
  dirtyCount: number;
  saving: boolean;
  onSaveAndClose: () => void;
  onDiscardAndClose: () => void;
  onCancel: () => void;
}

export const CloseConfirmModal = memo(function CloseConfirmModal({
  open,
  dirtyCount,
  saving,
  onSaveAndClose,
  onDiscardAndClose,
  onCancel,
}: CloseConfirmModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const saveBtnRef = useRef<HTMLButtonElement | null>(null);
  const { onBackdropMouseDown, onBackdropClick } = useModalBehavior(open, dialogRef, {
    priority: ESCAPE_PRIORITY.MODAL,
    canClose: !saving,
    onClose: onCancel,
    initialFocusRef: saveBtnRef,
  });

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      data-testid="close-confirm-modal"
      onMouseDown={onBackdropMouseDown}
      onClick={onBackdropClick}
    >
      <div
        ref={dialogRef}
        className="close-confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="文档尚未保存"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="close-confirm-title">文档尚未保存</div>
        <p className="close-confirm-desc">
          {dirtyCount > 1
            ? `当前有 ${dirtyCount} 个打开的文档包含未保存的更改，是否在关闭前保存？`
            : '当前文档包含未保存的更改，是否在关闭前保存？'}
        </p>
        <div className="close-confirm-actions">
          <button
            type="button"
            className="license-secondary-btn"
            data-testid="close-confirm-cancel"
            disabled={saving}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="close-confirm-danger-btn"
            data-testid="close-confirm-discard"
            disabled={saving}
            onClick={onDiscardAndClose}
          >
            不保存并关闭
          </button>
          <button
            ref={saveBtnRef}
            type="button"
            className="license-primary-btn"
            data-testid="close-confirm-save"
            disabled={saving}
            onClick={onSaveAndClose}
          >
            {saving ? '正在保存…' : '保存并关闭'}
          </button>
        </div>
      </div>
    </div>
  );
});
