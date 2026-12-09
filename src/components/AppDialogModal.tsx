import { useEffect, useRef } from 'react';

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

export function AppDialogModal({ request, onResolve }: AppDialogModalProps) {
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!request) return;
    if (request.kind === 'confirm' && request.danger) {
      cancelBtnRef.current?.focus();
    } else {
      confirmBtnRef.current?.focus();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onResolve(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onResolve, request]);

  if (!request) return null;

  const isConfirm = request.kind === 'confirm';
  const confirmText = request.confirmLabel ?? '确定';
  const cancelText = request.cancelLabel ?? '取消';

  return (
    <div
      className="modal-backdrop"
      data-testid="app-dialog-modal"
      onClick={() => onResolve(false)}
    >
      <div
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
}
