import { useEffect } from 'react';

interface CloseConfirmModalProps {
  open: boolean;
  dirtyCount: number;
  saving: boolean;
  onSaveAndClose: () => void;
  onDiscardAndClose: () => void;
  onCancel: () => void;
}

export function CloseConfirmModal({
  open,
  dirtyCount,
  saving,
  onSaveAndClose,
  onDiscardAndClose,
  onCancel,
}: CloseConfirmModalProps) {
  useEffect(() => {
    if (!open || saving) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel, open, saving]);

  if (!open) return null;

  return (
    <div
      className="modal-backdrop"
      data-testid="close-confirm-modal"
      onClick={() => {
        if (!saving) onCancel();
      }}
    >
      <div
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
}
