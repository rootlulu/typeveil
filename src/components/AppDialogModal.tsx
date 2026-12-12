import { memo, useRef } from 'react';
import { ESCAPE_PRIORITY, useModalBehavior } from './modal-layer';

export interface AppDialogRequest {
  kind: 'confirm' | 'alert';
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

interface AppDialogModalProps {
  request: AppDialogRequest | null;
  onResolve: (confirmed: boolean) => void;
}

export const AppDialogModal = memo(function AppDialogModal({
  request,
  onResolve,
}: AppDialogModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);

  const isDangerConfirm = Boolean(request && request.kind === 'confirm' && request.danger);
  const { onBackdropMouseDown, onBackdropClick } = useModalBehavior(Boolean(request), dialogRef, {
    priority: ESCAPE_PRIORITY.DIALOG_TOPMOST,
    canClose: true,
    onClose: () => onResolve(false),
    initialFocusRef: isDangerConfirm ? cancelBtnRef : confirmBtnRef,
  });

  if (!request) return null;

  const isConfirm = request.kind === 'confirm';
  const confirmText = request.confirmLabel ?? '确定';
  const cancelText = request.cancelLabel ?? '取消';

  return (
    <div
      className="modal-backdrop modal-backdrop-topmost"
      data-testid="app-dialog-modal"
      onMouseDown={onBackdropMouseDown}
      onClick={onBackdropClick}
    >
      <div
        ref={dialogRef}
        className="close-confirm-dialog"
        role={isConfirm ? 'alertdialog' : 'dialog'}
        aria-modal="true"
        aria-label={request.title}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="close-confirm-title">{request.title}</div>
        <p className="close-confirm-desc">{request.message}</p>
        <div className="close-confirm-actions">
          {isConfirm && (
            <button
              ref={cancelBtnRef}
              type="button"
              className="license-secondary-btn"
              data-testid="app-dialog-cancel"
              onClick={() => onResolve(false)}
            >
              {cancelText}
            </button>
          )}
          <button
            ref={confirmBtnRef}
            type="button"
            className={request.danger ? 'close-confirm-danger-btn' : 'license-primary-btn'}
            data-testid="app-dialog-confirm"
            onClick={() => onResolve(true)}
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
});
