import { useEffect, useRef } from 'react';

interface FindReplaceBarProps {
  open: boolean;
  showReplace: boolean;
  query: string;
  replacement: string;
  caseSensitive: boolean;
  activeIndex: number;
  totalMatches: number;
  focusTrigger: number;
  onChangeQuery: (q: string) => void;
  onChangeReplacement: (r: string) => void;
  onToggleCaseSensitive: () => void;
  onToggleShowReplace: () => void;
  onStepMatch: (delta: 1 | -1) => void;
  onReplaceCurrent: () => void;
  onReplaceAll: () => void;
  onClose: () => void;
}

export function FindReplaceBar({
  open,
  showReplace,
  query,
  replacement,
  caseSensitive,
  activeIndex,
  totalMatches,
  focusTrigger,
  onChangeQuery,
  onChangeReplacement,
  onToggleCaseSensitive,
  onToggleShowReplace,
  onStepMatch,
  onReplaceCurrent,
  onReplaceAll,
  onClose,
}: FindReplaceBarProps) {
  const findInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    }
  }, [open, focusTrigger]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, open]);

  if (!open) return null;

  const countLabel = !query
    ? ''
    : totalMatches === 0
      ? '0 / 0'
      : `${activeIndex + 1} / ${totalMatches}`;

  return (
    <div
      className="find-replace-bar"
      data-testid="find-replace-bar"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="find-row">
        <button
          type="button"
          className="find-icon-btn"
          title={showReplace ? '收起替换' : '展开替换'}
          aria-label="切换替换栏"
          data-testid="find-toggle-replace"
          onClick={onToggleShowReplace}
        >
          {showReplace ? '▾' : '▸'}
        </button>

        <input
          ref={findInputRef}
          type="text"
          className="find-input"
          placeholder="查找…"
          value={query}
          data-testid="find-input"
          spellCheck={false}
          onChange={(e) => onChangeQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              onStepMatch(e.shiftKey ? -1 : 1);
            }
          }}
        />

        <span className="find-count" data-testid="find-count">
          {countLabel}
        </span>

        <button
          type="button"
          className={`find-icon-btn ${caseSensitive ? 'active' : ''}`}
          title="区分大小写"
          aria-label="区分大小写"
          data-testid="find-case-btn"
          onClick={onToggleCaseSensitive}
        >
          Aa
        </button>
        <button
          type="button"
          className="find-icon-btn"
          title="上一个 (Shift+Enter)"
          aria-label="上一个匹配"
          onClick={() => onStepMatch(-1)}
        >
          ↑
        </button>
        <button
          type="button"
          className="find-icon-btn"
          title="下一个 (Enter)"
          aria-label="下一个匹配"
          onClick={() => onStepMatch(1)}
        >
          ↓
        </button>
        <button
          type="button"
          className="find-icon-btn"
          title="关闭 (Esc)"
          aria-label="关闭查找"
          data-testid="find-close-btn"
          onClick={onClose}
        >
          ×
        </button>
      </div>

      {showReplace && (
        <div className="replace-row">
          <span className="replace-spacer" />
          <input
            type="text"
            className="find-input"
            placeholder="替换为…"
            value={replacement}
            data-testid="replace-input"
            spellCheck={false}
            onChange={(e) => onChangeReplacement(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                onReplaceCurrent();
              }
            }}
          />
          <button
            type="button"
            className="replace-action-btn"
            data-testid="replace-one-btn"
            onClick={onReplaceCurrent}
          >
            替换
          </button>
          <button
            type="button"
            className="replace-action-btn"
            data-testid="replace-all-btn"
            onClick={onReplaceAll}
          >
            全部
          </button>
        </div>
      )}
    </div>
  );
}
