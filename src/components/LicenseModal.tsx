import { memo, useEffect, useRef, useState } from 'react';
import { desktopApi, type LicenseStatusPayload } from '../bridge/tauri-api';
import { IconClose } from './Icons';
import { ESCAPE_PRIORITY, useModalBehavior } from './modal-layer';

interface LicenseModalProps {
  open: boolean;
  locked: boolean;
  status: LicenseStatusPayload | null;
  onActivated: (nextStatus: LicenseStatusPayload) => void;
  onClose: () => void;
}

export const LicenseModal = memo(function LicenseModal({
  open,
  locked,
  status,
  onActivated,
  onClose,
}: LicenseModalProps) {
  const [codeInput, setCodeInput] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const canClose = !locked && !submitting;
  const isVisible = Boolean(open && status);
  const { onBackdropMouseDown, onBackdropClick } = useModalBehavior(
    isVisible && !locked,
    dialogRef,
    {
      priority: ESCAPE_PRIORITY.MODAL,
      canClose,
      onClose,
    },
  );

  useEffect(() => {
    if (!open) {
      setCodeInput('');
      setErrorMsg(null);
      setCopied(false);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    }
  }, [open]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  if (!open || !status) return null;

  const isActivated = status.status === 'activated';

  const handleCopyMachineCode = async () => {
    try {
      await navigator.clipboard.writeText(status.machineCode);
      setCopied(true);
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      // Fallback if clipboard API unavailable
      setCopied(false);
    }
  };

  const handleActivate = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = codeInput.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const next = await desktopApi.activateLicense(trimmed);
      setCodeInput('');
      onActivated(next);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const card = (
    <div
      ref={dialogRef}
      className="license-dialog"
      role="dialog"
      aria-modal="true"
      aria-label="软件激活与授权"
      data-testid="license-dialog"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="license-header">
        <div className="license-title-row">
          <strong>Typeveil 授权激活</strong>
          {isActivated ? (
            <span className="license-pill activated" data-testid="license-state-pill">
              已激活
            </span>
          ) : status.status === 'trial' ? (
            <span className="license-pill trial" data-testid="license-state-pill">
              试用剩余 {status.trialDaysLeft} 天
            </span>
          ) : (
            <span className="license-pill expired" data-testid="license-state-pill">
              试用已到期
            </span>
          )}
        </div>
        {!locked && (
          <button
            type="button"
            className="pane-icon-btn"
            aria-label="关闭激活窗口"
            disabled={submitting}
            onClick={() => {
              if (canClose) onClose();
            }}
          >
            <IconClose size={12} />
          </button>
        )}
      </div>

      {status.reason && (
        <p className="license-notice-banner" data-testid="license-lock-reason">
          {status.reason}
        </p>
      )}

      {isActivated ? (
        <div className="license-activated-box" data-testid="license-activated-info">
          <div className="license-kv-row">
            <span>授权状态</span>
            <strong>正版已激活</strong>
          </div>
          {status.licenseId && (
            <div className="license-kv-row">
              <span>授权编号</span>
              <code className="license-mono-inline">{status.licenseId}</code>
            </div>
          )}
          {status.expireDate && (
            <div className="license-kv-row">
              <span>有效期</span>
              <strong>{status.expireDate}</strong>
            </div>
          )}
          <div className="license-kv-row">
            <span>绑定机器码</span>
            <code className="license-mono-inline">{status.machineCode}</code>
          </div>
        </div>
      ) : (
        <>
          <div className="license-machine-box">
            <div className="license-field-label">
              1. 将下方本机机器码发给卖家，获取专属激活码（一机一码）
            </div>
            <div className="license-machine-row">
              <code className="license-machine-code" data-testid="license-machine-code">
                {status.machineCode}
              </code>
              <button
                type="button"
                className="license-secondary-btn"
                data-testid="copy-machine-code-btn"
                onClick={() => void handleCopyMachineCode()}
              >
                {copied ? '已复制' : '复制机器码'}
              </button>
            </div>
          </div>

          <form className="license-form" onSubmit={(e) => void handleActivate(e)}>
            <label className="license-field-label" htmlFor="license-code-input">
              2. 粘贴收到的激活码
            </label>
            <textarea
              id="license-code-input"
              className="license-code-textarea"
              data-testid="license-code-input"
              rows={3}
              spellCheck={false}
              placeholder="粘贴以 TV1- 开头的激活码…"
              value={codeInput}
              onChange={(e) => {
                setCodeInput(e.target.value);
                if (errorMsg) setErrorMsg(null);
              }}
            />
            {errorMsg && (
              <div className="license-error" role="alert" data-testid="license-error">
                {errorMsg}
              </div>
            )}
            <div className="license-actions">
              {!locked && (
                <button
                  type="button"
                  className="license-secondary-btn"
                  disabled={submitting}
                  onClick={() => {
                    if (canClose) onClose();
                  }}
                >
                  继续试用
                </button>
              )}
              <button
                type="submit"
                className="license-primary-btn"
                data-testid="license-submit-btn"
                disabled={!codeInput.trim() || submitting}
              >
                {submitting ? '正在验证…' : '立即激活'}
              </button>
            </div>
          </form>
        </>
      )}
    </div>
  );

  if (locked) {
    return (
      <div className="license-locked-stage" data-testid="license-locked-stage">
        {card}
      </div>
    );
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={onBackdropMouseDown}
      onClick={onBackdropClick}
    >
      {card}
    </div>
  );
});
