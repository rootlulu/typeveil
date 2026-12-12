import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { UpdateCheckResult, UpdateProgressPayload } from '../bridge/tauri-api';
import { IconClose } from './Icons';
import { ESCAPE_PRIORITY, useModalBehavior } from './modal-layer';

export const MAX_RELEASE_NOTES_CHARS = 16_384;

export interface SafeInlineToken {
  kind: 'text' | 'bold' | 'code';
  value: string;
}

export type SafeReleaseNoteBlock =
  | { kind: 'heading'; level: 1 | 2 | 3 | 4; inlines: SafeInlineToken[] }
  | { kind: 'ul'; items: SafeInlineToken[][] }
  | { kind: 'ol'; items: SafeInlineToken[][] }
  | { kind: 'paragraph'; inlines: SafeInlineToken[] };

export function parseSafeInlines(text: string): SafeInlineToken[] {
  const tokens: SafeInlineToken[] = [];
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'text', value: text.slice(lastIndex, match.index) });
    }
    if (match[1] !== undefined) {
      tokens.push({ kind: 'code', value: match[1] });
    } else if (match[2] !== undefined) {
      tokens.push({ kind: 'bold', value: match[2] });
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    tokens.push({ kind: 'text', value: text.slice(lastIndex) });
  }

  return tokens.length > 0 ? tokens : [{ kind: 'text', value: text }];
}

export function parseSafeReleaseNotes(raw: string | null | undefined): SafeReleaseNoteBlock[] {
  const normalized = (raw ?? '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    return [
      {
        kind: 'paragraph',
        inlines: [{ kind: 'text', value: '暂无详细更新说明，可前往发布页查看完整变更。' }],
      },
    ];
  }

  const capped =
    normalized.length > MAX_RELEASE_NOTES_CHARS
      ? `${normalized.slice(0, MAX_RELEASE_NOTES_CHARS).trimEnd()}\n…`
      : normalized;

  const blocks: SafeReleaseNoteBlock[] = [];
  const lines = capped.split('\n');

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const headingMatch = /^(#{1,6})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length) as 1 | 2 | 3 | 4;
      blocks.push({
        kind: 'heading',
        level,
        inlines: parseSafeInlines(headingMatch[2].trim()),
      });
      continue;
    }

    const ulMatch = /^[-*+]\s+(.+)$/.exec(line);
    if (ulMatch) {
      const itemInlines = parseSafeInlines(ulMatch[1].trim());
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'ul') {
        prev.items.push(itemInlines);
      } else {
        blocks.push({ kind: 'ul', items: [itemInlines] });
      }
      continue;
    }

    const olMatch = /^\d+\.\s+(.+)$/.exec(line);
    if (olMatch) {
      const itemInlines = parseSafeInlines(olMatch[1].trim());
      const prev = blocks[blocks.length - 1];
      if (prev && prev.kind === 'ol') {
        prev.items.push(itemInlines);
      } else {
        blocks.push({ kind: 'ol', items: [itemInlines] });
      }
      continue;
    }

    blocks.push({
      kind: 'paragraph',
      inlines: parseSafeInlines(line),
    });
  }

  return blocks;
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderInlines(inlines: SafeInlineToken[]) {
  return inlines.map((tok, idx) => {
    if (tok.kind === 'code') {
      return (
        <code key={idx} className="update-notes-code">
          {tok.value}
        </code>
      );
    }
    if (tok.kind === 'bold') {
      return <strong key={idx}>{tok.value}</strong>;
    }
    return <span key={idx}>{tok.value}</span>;
  });
}

export type DirtyUpdateChoice = 'clean' | 'save' | 'discard';

interface UpdateModalProps {
  open: boolean;
  result: UpdateCheckResult | null;
  dirtyCount: number;
  updating: boolean;
  progress: UpdateProgressPayload | null;
  errorMsg: string | null;
  onInstall: (choice: DirtyUpdateChoice) => void;
  onOpenReleasePage: (url: string) => void;
  onClose: () => void;
}

export const UpdateModal = memo(function UpdateModal({
  open,
  result,
  dirtyCount,
  updating,
  progress,
  errorMsg,
  onInstall,
  onOpenReleasePage,
  onClose,
}: UpdateModalProps) {
  const [confirmingDirty, setConfirmingDirty] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setConfirmingDirty(false);
  }, [open, result?.version]);

  const isVisible = Boolean(open && result && result.available && result.version);
  const { onBackdropMouseDown, onBackdropClick } = useModalBehavior(isVisible, dialogRef, {
    priority: ESCAPE_PRIORITY.MODAL,
    canClose: !updating,
    onClose: () => {
      if (confirmingDirty) {
        setConfirmingDirty(false);
      } else {
        onClose();
      }
    },
  });

  const noteBlocks = useMemo(() => parseSafeReleaseNotes(result?.notes), [result?.notes]);

  if (!isVisible || !result || !result.version) return null;

  const percent =
    progress?.phase === 'downloading' && progress.totalBytes && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.downloadedBytes / progress.totalBytes) * 100))
      : progress?.phase === 'verifying' || progress?.phase === 'installing'
        ? 100
        : null;

  const progressLabel =
    progress?.phase === 'verifying'
      ? '正在校验更新包数字签名…'
      : progress?.phase === 'installing'
        ? '正在安装更新并准备重启…'
        : progress?.phase === 'downloading'
          ? progress.totalBytes && progress.totalBytes > 0
            ? `正在下载更新包… ${formatByteSize(progress.downloadedBytes)} / ${formatByteSize(progress.totalBytes)} (${percent}%)`
            : `正在下载更新包… 已下载 ${formatByteSize(progress.downloadedBytes)}`
          : '正在准备更新…';

  return (
    <div
      className="modal-backdrop"
      data-testid="update-modal"
      onMouseDown={onBackdropMouseDown}
      onClick={onBackdropClick}
    >
      <div
        ref={dialogRef}
        className="license-dialog update-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="发现新版本"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="license-header">
          <div className="license-title-row">
            <strong>发现新版本 v{result.version}</strong>
            <span className="license-pill trial">当前 v{result.currentVersion}</span>
          </div>
          {!updating && (
            <button
              type="button"
              className="pane-icon-btn"
              aria-label="关闭更新窗口"
              onClick={onClose}
            >
              <IconClose size={12} />
            </button>
          )}
        </div>

        {result.pubDate && (
          <div className="update-meta-row">发布日期：{result.pubDate}</div>
        )}

        <div className="update-notes-box" data-testid="update-notes-box">
          {noteBlocks.map((block, idx) => {
            if (block.kind === 'heading') {
              return (
                <div
                  key={idx}
                  className={`update-notes-heading level-${block.level}`}
                >
                  {renderInlines(block.inlines)}
                </div>
              );
            }
            if (block.kind === 'ul') {
              return (
                <ul key={idx} className="update-notes-list">
                  {block.items.map((item, i) => (
                    <li key={i}>{renderInlines(item)}</li>
                  ))}
                </ul>
              );
            }
            if (block.kind === 'ol') {
              return (
                <ol key={idx} className="update-notes-list">
                  {block.items.map((item, i) => (
                    <li key={i}>{renderInlines(item)}</li>
                  ))}
                </ol>
              );
            }
            return (
              <p key={idx} className="update-notes-para">
                {renderInlines(block.inlines)}
              </p>
            );
          })}
        </div>

        {!result.canInPlaceUpdate && result.unsupportedReason && (
          <p className="update-unsupported-banner" data-testid="update-unsupported-banner">
            {result.unsupportedReason}
          </p>
        )}

        {updating && (
          <div className="update-progress-box" data-testid="update-progress-box">
            <div className="update-progress-label">{progressLabel}</div>
            <div className="update-progress-track">
              <div
                className={`update-progress-fill ${percent === null ? 'indeterminate' : ''}`}
                style={percent !== null ? { width: `${percent}%` } : undefined}
              />
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="license-error" role="alert" data-testid="update-error">
            {errorMsg}
          </div>
        )}

        {confirmingDirty && !updating ? (
          <div className="update-dirty-confirm" data-testid="update-dirty-confirm">
            <p className="close-confirm-desc">
              {dirtyCount > 1
                ? `当前有 ${dirtyCount} 个打开的文档包含未保存修改，更新重启前是否先保存？`
                : '当前文档包含未保存修改，更新重启前是否先保存？'}
            </p>
            <div className="close-confirm-actions">
              <button
                type="button"
                className="license-secondary-btn"
                data-testid="update-dirty-cancel"
                onClick={() => setConfirmingDirty(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="close-confirm-danger-btn"
                data-testid="update-dirty-discard"
                onClick={() => {
                  setConfirmingDirty(false);
                  onInstall('discard');
                }}
              >
                不保存直接更新
              </button>
              <button
                type="button"
                className="license-primary-btn"
                data-testid="update-dirty-save"
                onClick={() => {
                  setConfirmingDirty(false);
                  onInstall('save');
                }}
              >
                保存并更新
              </button>
            </div>
          </div>
        ) : (
          <div className="update-footer-row">
            <button
              type="button"
              className="update-link-btn"
              data-testid="update-open-release-btn"
              onClick={() => onOpenReleasePage(result.releaseUrl)}
            >
              查看完整发布页
            </button>
            <div className="update-actions-right">
              <button
                type="button"
                className="license-secondary-btn"
                data-testid="update-later-btn"
                disabled={updating}
                onClick={onClose}
              >
                稍后
              </button>
              {result.canInPlaceUpdate ? (
                <button
                  type="button"
                  className="license-primary-btn"
                  data-testid="update-install-btn"
                  disabled={updating}
                  onClick={() => {
                    if (dirtyCount > 0) {
                      setConfirmingDirty(true);
                    } else {
                      onInstall('clean');
                    }
                  }}
                >
                  {updating ? '正在更新…' : errorMsg ? '重试更新' : '立即更新'}
                </button>
              ) : (
                <button
                  type="button"
                  className="license-primary-btn"
                  data-testid="update-manual-download-btn"
                  onClick={() => onOpenReleasePage(result.releaseUrl)}
                >
                  前往下载新版
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
});
