import type { MarkType } from '@milkdown/kit/prose/model';
import type { EditorView as ProseEditorView } from '@milkdown/kit/prose/view';
import { desktopApi } from '../bridge/tauri-api';

/**
 * Typeveil-grade inline link popover:
 * - Expands across ALL contiguous formatted children sharing the same link mark (e.g. `[**bold** link](url)`).
 * - Supports Apply, Open in external browser (`↗`), Unlink, right-edge viewport clamping, outside-click close,
 *   IME-safe Enter, and synchronous draft flush on Ctrl+S.
 */
export class InlineLinkPopover {
  private el: HTMLDivElement;
  private input: HTMLInputElement;
  private openBtn: HTMLButtonElement;
  private hostContainer: HTMLElement;
  private activeRange: { from: number; to: number } | null = null;
  private initialHref = '';
  private view: ProseEditorView | null = null;
  private linkType: MarkType | null = null;
  private onOutsideDown: (e: MouseEvent) => void;

  constructor(hostContainer: HTMLElement) {
    this.hostContainer = hostContainer;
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
      this.commitHref(true);
    });

    this.openBtn = document.createElement('button');
    this.openBtn.type = 'button';
    this.openBtn.className = 'typeveil-link-popover-icon-btn';
    this.openBtn.setAttribute('data-testid', 'link-popover-open');
    this.openBtn.title = '在默认浏览器中打开链接 (Ctrl/Cmd+点击)';
    this.openBtn.textContent = '↗';
    this.openBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const href = this.input.value.trim();
      if (/^https?:\/\//i.test(href)) {
        void desktopApi.openExternalUrl(href);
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
      this.removeLink();
    });

    this.input.addEventListener('input', () => {
      this.openBtn.disabled = !/^https?:\/\//i.test(this.input.value.trim());
    });

    this.input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        this.commitHref(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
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
    window.addEventListener('mousedown', this.onOutsideDown, true);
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

    const $pos = state.doc.resolve(from);
    const mark = $pos.marks().find((m) => m.type === linkType);
    if (!mark) {
      this.hide();
      return;
    }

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

    let activeIdx = segs.findIndex((s) => s.sameLink && s.from <= from && from <= s.to);
    if (activeIdx < 0) {
      this.hide();
      return;
    }
    let startIdx = activeIdx;
    while (startIdx > 0 && segs[startIdx - 1].sameLink) startIdx--;
    let endIdx = activeIdx;
    while (endIdx + 1 < segs.length && segs[endIdx + 1].sameLink) endIdx++;

    this.activeRange = { from: segs[startIdx].from, to: segs[endIdx].to };
    this.initialHref = targetHref;
    this.input.value = targetHref;
    this.openBtn.disabled = !/^https?:\/\//i.test(targetHref);

    const coords = view.coordsAtPos(from);
    const hostRect = this.hostContainer.getBoundingClientRect();
    const popoverWidth = 340;
    const rawLeft = coords.left - hostRect.left;
    const maxLeft = Math.max(16, hostRect.width - popoverWidth - 16);
    this.el.style.top = `${coords.bottom - hostRect.top + 6}px`;
    this.el.style.left = `${Math.max(16, Math.min(rawLeft, maxLeft))}px`;
    this.el.hidden = false;
    if (focusInput) {
      this.input.focus();
      this.input.select();
    }
  }

  flushDraft(): void {
    if (!this.el.hidden && this.activeRange && this.input.value.trim() !== this.initialHref) {
      this.commitHref(false);
    }
  }

  private removeLink(): void {
    if (!this.view || !this.linkType || !this.activeRange) return;
    const { from, to } = this.activeRange;
    const tr = this.view.state.tr.removeMark(from, to, this.linkType);
    this.view.dispatch(tr);
    this.hide();
    this.view.focus();
  }

  private commitHref(refocusEditor: boolean): void {
    if (!this.view || !this.linkType || !this.activeRange) return;
    const nextHref = this.input.value.trim();
    if (nextHref === this.initialHref) {
      this.hide();
      if (refocusEditor) this.view.focus();
      return;
    }
    const { from, to } = this.activeRange;
    let tr = this.view.state.tr.removeMark(from, to, this.linkType);
    if (nextHref) {
      tr = tr.addMark(from, to, this.linkType.create({ href: nextHref }));
    }
    this.view.dispatch(tr);
    this.hide();
    if (refocusEditor) {
      this.view.focus();
    }
  }

  hide(): void {
    this.el.hidden = true;
    this.activeRange = null;
  }

  destroy(): void {
    window.removeEventListener('mousedown', this.onOutsideDown, true);
    this.el.remove();
    this.view = null;
    this.linkType = null;
    this.activeRange = null;
  }
}
