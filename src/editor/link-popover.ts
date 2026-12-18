import type { MarkType } from '@milkdown/kit/prose/model';
import type { EditorView as ProseEditorView } from '@milkdown/kit/prose/view';
import { desktopApi, isMacPlatform } from '../bridge/tauri-api';
import { sanitizeHtmlHref } from './html-sanitizer';
import { resolveCaretLinkEdge } from './wysiwyg-ergonomics';

export function sanitizeEditableLinkHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const safeAbs = sanitizeHtmlHref(trimmed);
  if (safeAbs !== null) return safeAbs;
  if (
    trimmed.startsWith('//') ||
    /[\u0000-\u001f\u007f]/.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Typeveil-grade inline link popover:
 * - Expands across ALL contiguous formatted children sharing the same link mark (e.g. `[**bold** link](url)`).
 * - Supports Apply, Open in external browser (`↗`), Unlink, right-edge viewport clamping, outside-click close,
 *   IME-safe Enter, and synchronous draft flush on Ctrl+S.
 */
function isInternalAnchorHref(href: string): boolean {
  return href.startsWith('#') && href.length > 1;
}

export class InlineLinkPopover {
  private el: HTMLDivElement;
  private input: HTMLInputElement;
  private openBtn: HTMLButtonElement;
  private hostContainer: HTMLElement;
  private activeRange: { from: number; to: number } | null = null;
  private activeLinkKey: string | null = null;
  private dismissedLinkKey: string | null = null;
  private initialHref = '';
  private initialTitle: string | null = null;
  private view: ProseEditorView | null = null;
  private linkType: MarkType | null = null;
  private onOutsideDown: (e: MouseEvent) => void;
  private onWindowKeyDown: (e: KeyboardEvent) => void;
  private onDraftDirtyChange?: (token: symbol, dirty: boolean) => void;
  private onNavigateAnchor?: (hash: string) => void;
  private draftToken = Symbol('link-popover-draft');
  private reportedDraftDirty = false;

  constructor(
    hostContainer: HTMLElement,
    onDraftDirtyChange?: (token: symbol, dirty: boolean) => void,
    onNavigateAnchor?: (hash: string) => void,
  ) {
    this.hostContainer = hostContainer;
    this.onDraftDirtyChange = onDraftDirtyChange;
    this.onNavigateAnchor = onNavigateAnchor;
    this.el = document.createElement('div');
    this.el.className = 'typeveil-link-popover';
    this.el.setAttribute('data-testid', 'link-popover');
    this.el.hidden = true;

    this.input = document.createElement('input');
    this.input.type = 'url';
    this.input.className = 'typeveil-link-popover-input';
    this.input.setAttribute('data-testid', 'link-popover-input');
    this.input.placeholder = '输入链接地址 (Enter 确认)…';
    this.input.spellcheck = false;

    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'typeveil-link-popover-btn';
    applyBtn.setAttribute('data-testid', 'link-popover-apply');
    applyBtn.textContent = '确定';
    applyBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    applyBtn.addEventListener('click', (e) => {
      e.preventDefault();
      this.commitHref(true);
    });

    this.openBtn = document.createElement('button');
    this.openBtn.type = 'button';
    this.openBtn.className = 'typeveil-link-popover-icon-btn';
    this.openBtn.setAttribute('data-testid', 'link-popover-open');
    this.openBtn.title = `在默认浏览器中打开链接 (${isMacPlatform() ? '⌘' : 'Ctrl'}+点击)`;
    this.openBtn.textContent = '↗';
    this.openBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    this.openBtn.addEventListener('click', (e) => {
      e.preventDefault();
      if (this.el.hidden || !this.activeRange) return;
      const safeHref = sanitizeEditableLinkHref(this.input.value);
      if (!safeHref) return;
      if (isInternalAnchorHref(safeHref)) {
        if (!this.commitHref(false)) return;
        this.onNavigateAnchor?.(safeHref);
      } else if (/^https?:\/\//i.test(safeHref)) {
        void desktopApi.openExternalUrl(safeHref);
      }
    });

    const unlinkBtn = document.createElement('button');
    unlinkBtn.type = 'button';
    unlinkBtn.className = 'typeveil-link-popover-icon-btn danger';
    unlinkBtn.setAttribute('data-testid', 'link-popover-unlink');
    unlinkBtn.title = '取消超链接';
    unlinkBtn.textContent = '✕';
    unlinkBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    unlinkBtn.addEventListener('click', (e) => {
      e.preventDefault();
      this.removeLink();
    });

    this.input.addEventListener('input', () => {
      const trimmed = this.input.value.trim();
      this.syncOpenButtonState(trimmed);
      this.setDraftDirty(!this.el.hidden && trimmed !== this.initialHref);
    });

    this.input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        this.commitHref(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.dismissedLinkKey = this.activeLinkKey;
        this.hide();
        this.view?.focus();
      }
    });

    this.el.append(this.input, applyBtn, this.openBtn, unlinkBtn);
    hostContainer.appendChild(this.el);

    this.onOutsideDown = (e: MouseEvent) => {
      if (this.el.hidden) return;
      if (!this.el.contains(e.target as Node)) {
        if (document.activeElement === this.input) {
          this.commitHref(false);
        } else {
          this.hide();
        }
      }
    };
    this.onWindowKeyDown = (e: KeyboardEvent) => {
      if (this.el.hidden || e.defaultPrevented || e.key !== 'Escape' || e.isComposing || e.keyCode === 229) {
        return;
      }
      if (document.activeElement === this.input) return;
      if (document.querySelector('.modal-backdrop')) return;
      if (!this.view?.hasFocus() && !this.el.contains(document.activeElement)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      this.dismissedLinkKey = this.activeLinkKey;
      this.hide();
      this.view?.focus();
    };
    window.addEventListener('mousedown', this.onOutsideDown, true);
    window.addEventListener('keydown', this.onWindowKeyDown, true);
  }

  inspectSelection(view: ProseEditorView, linkType: MarkType, focusInput = false): void {
    this.view = view;
    this.linkType = linkType;
    const { state } = view;
    const { from, empty } = state.selection;
    if (!empty) {
      this.hide();
      return;
    }

    const edge = resolveCaretLinkEdge(state, linkType);
    if (!edge) {
      this.dismissedLinkKey = null;
      this.hide();
      return;
    }
    const mark = edge.mark;
    const $pos = state.doc.resolve(from);

    const targetHref = String(mark.attrs.href || '');
    const parent = $pos.parent;
    const parentStart = $pos.start();

    // Collect contiguous text children carrying the same link href across nested bold/italic marks.
    const segs: Array<{ from: number; to: number; sameLink: boolean }> = [];
    let offset = 0;
    parent.forEach((child) => {
      const nodeStart = parentStart + offset;
      const nodeEnd = nodeStart + child.nodeSize;
      const childLink = child.marks.find((m) => m.type === linkType);
      const sameLink = Boolean(childLink && String(childLink.attrs.href || '') === targetHref);
      segs.push({ from: nodeStart, to: nodeEnd, sameLink });
      offset += child.nodeSize;
    });

    const activeIdx = segs.findIndex((s) => s.sameLink && s.from <= from && from <= s.to);
    if (activeIdx < 0) {
      this.dismissedLinkKey = null;
      this.hide();
      return;
    }
    let startIdx = activeIdx;
    while (startIdx > 0 && segs[startIdx - 1].sameLink) startIdx--;
    let endIdx = activeIdx;
    while (endIdx + 1 < segs.length && segs[endIdx + 1].sameLink) endIdx++;

    const rangeFrom = segs[startIdx].from;
    const rangeTo = segs[endIdx].to;
    const linkKey = `${rangeFrom}:${rangeTo}:${targetHref}`;

    if (focusInput) {
      this.dismissedLinkKey = null;
    } else if (this.dismissedLinkKey === linkKey) {
      this.hide();
      return;
    } else if (this.dismissedLinkKey && this.dismissedLinkKey !== linkKey) {
      this.dismissedLinkKey = null;
    }

    const preserveDraft =
      !this.el.hidden &&
      !focusInput &&
      this.activeLinkKey === linkKey &&
      (document.activeElement === this.input || this.reportedDraftDirty);

    this.activeRange = { from: rangeFrom, to: rangeTo };
    this.activeLinkKey = linkKey;
    if (!preserveDraft) {
      this.initialHref = targetHref;
      this.initialTitle = typeof mark.attrs.title === 'string' ? mark.attrs.title : null;
      this.input.value = targetHref;
      this.syncOpenButtonState(targetHref);
      this.setDraftDirty(false);
    }

    const coords = view.coordsAtPos(from);
    const hostRect = this.hostContainer.getBoundingClientRect();
    this.el.hidden = false;
    const popoverWidth = this.el.offsetWidth || 340;
    const popoverHeight = this.el.offsetHeight || 36;
    const rawLeft = coords.left - hostRect.left;
    const maxLeft = Math.max(8, hostRect.width - popoverWidth - 8);
    const openUp =
      coords.bottom + popoverHeight + 12 > window.innerHeight &&
      coords.top - popoverHeight - 12 > 0;
    const topPx = openUp
      ? Math.max(4, coords.top - hostRect.top - popoverHeight - 6)
      : coords.bottom - hostRect.top + 6;
    this.el.style.top = `${topPx}px`;
    this.el.style.left = `${Math.max(8, Math.min(rawLeft, maxLeft))}px`;
    if (focusInput) {
      this.input.focus();
      this.input.select();
    }
  }

  private syncOpenButtonState(href: string): void {
    const safe = sanitizeEditableLinkHref(href);
    const isAnchor = Boolean(safe && isInternalAnchorHref(safe));
    const isHttp = Boolean(safe && /^https?:\/\//i.test(safe));
    this.openBtn.disabled = !(isAnchor || isHttp);
    const mod = isMacPlatform() ? '⌘' : 'Ctrl';
    this.openBtn.title = isAnchor
      ? `跳转至文内标题 (${mod}+点击)`
      : `在默认浏览器中打开链接 (${mod}+点击)`;
  }

  flushDraft(): void {
    if (!this.el.hidden && this.activeRange && this.input.value.trim() !== this.initialHref) {
      this.commitHref(false);
    }
  }

  private setDraftDirty(dirty: boolean): void {
    if (this.reportedDraftDirty === dirty) return;
    this.reportedDraftDirty = dirty;
    this.onDraftDirtyChange?.(this.draftToken, dirty);
  }

  private resolveValidRange(): { from: number; to: number; title: string | null } | null {
    if (!this.view || !this.linkType || !this.activeRange) return null;
    const { doc } = this.view.state;
    const { from, to } = this.activeRange;
    if (from < 0 || to > doc.content.size || from >= to) return null;
    if (!doc.rangeHasMark(from, to, this.linkType)) return null;
    let preservedTitle = this.initialTitle;
    let hasMatchingMark = false;
    doc.nodesBetween(from, to, (node) => {
      if (!node.isText) return;
      const m = node.marks.find((mk) => mk.type === this.linkType);
      if (m && String(m.attrs.href || '') === this.initialHref) {
        hasMatchingMark = true;
        if (preservedTitle === null && typeof m.attrs.title === 'string') {
          preservedTitle = m.attrs.title;
        }
      }
    });
    if (!hasMatchingMark) return null;
    return { from, to, title: preservedTitle };
  }

  private removeLink(): void {
    const valid = this.resolveValidRange();
    if (!valid || !this.view || !this.linkType) {
      this.hide();
      return;
    }
    const tr = this.view.state.tr.removeMark(valid.from, valid.to, this.linkType);
    this.view.dispatch(tr);
    this.hide();
    this.view.focus();
  }

  private commitHref(refocusEditor: boolean): boolean {
    if (!this.view || !this.linkType || !this.activeRange) return false;
    const rawNext = this.input.value.trim();
    if (rawNext === this.initialHref) {
      this.hide();
      if (refocusEditor) this.view.focus();
      return true;
    }
    const safeHref = sanitizeEditableLinkHref(rawNext);
    if (safeHref === null) {
      this.input.value = this.initialHref;
      this.hide();
      if (refocusEditor) this.view.focus();
      return false;
    }
    const valid = this.resolveValidRange();
    if (!valid) {
      this.hide();
      if (refocusEditor) this.view.focus();
      return false;
    }
    let tr = this.view.state.tr.removeMark(valid.from, valid.to, this.linkType);
    if (safeHref) {
      const attrs =
        valid.title !== null ? { href: safeHref, title: valid.title } : { href: safeHref };
      tr = tr.addMark(valid.from, valid.to, this.linkType.create(attrs));
    }
    this.view.dispatch(tr);
    this.hide();
    if (refocusEditor) {
      this.view.focus();
    }
    return true;
  }

  hide(): void {
    this.el.hidden = true;
    this.activeRange = null;
    this.activeLinkKey = null;
    this.initialTitle = null;
    this.setDraftDirty(false);
  }

  destroy(): void {
    this.setDraftDirty(false);
    window.removeEventListener('mousedown', this.onOutsideDown, true);
    window.removeEventListener('keydown', this.onWindowKeyDown, true);
    this.el.remove();
    this.view = null;
    this.linkType = null;
    this.activeRange = null;
    this.activeLinkKey = null;
    this.dismissedLinkKey = null;
    this.initialTitle = null;
  }
}
