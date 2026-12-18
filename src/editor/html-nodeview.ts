import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView as ProseEditorView, NodeView } from '@milkdown/kit/prose/view';
import { desktopApi, isMacPlatform } from '../bridge/tauri-api';
import { escapeBlockBoundary } from './block-escape';
import { sanitizeRawHtml, type SanitizedHtmlKind } from './html-sanitizer';
import type { ImeAndInputGuard } from './ime-guard';
import type { MathDraftRegistry } from './math-plugin';

/**
 * Restricted safe HTML Preview + lazy Source Editor NodeView for Milkdown `html` atom nodes.
 * - Renders allowlisted HTML (`<table>`, `rowspan`, `<details>`, `<img>`, `<br>`, etc.) cleanly
 *   without placing large raw HTML strings in live DOM attributes (`data-value`).
 * - Allows native text selection & copy inside rendered previews while isolating cut/paste/drop
 *   from mutating the underlying ProseMirror selection.
 * - Lazily mounts a `<textarea>` only when the user explicitly enters source edit mode,
 *   rebuilding the preview solely when committed content changes.
 */
export class SafeHtmlNodeView implements NodeView {
  dom: HTMLSpanElement;
  private previewEl: HTMLSpanElement;
  private toolbarEl: HTMLSpanElement;
  private editBtn: HTMLButtonElement;
  private editorWrap: HTMLSpanElement | null = null;
  private textarea: HTMLTextAreaElement | null = null;

  private node: ProseNode;
  private view: ProseEditorView;
  private getPos: () => number | undefined;
  private getDocToken: () => string | null;
  private imeGuard: ImeAndInputGuard;
  private onDraftDirtyChange?: (token: symbol, dirty: boolean) => void;
  private onNavigateAnchor?: (hash: string) => void;
  private readonly draftToken = Symbol('htmlDraft');
  private reportedDraftDirty = false;
  private unregisterDraft: (() => void) | null = null;

  private lastRenderedValue: string | null = null;
  private lastKind: SanitizedHtmlKind = 'fragment';
  private editing = false;
  private draftDirty = false;
  private draftOwnerNode: ProseNode | null = null;
  private updating = false;
  private destroyed = false;

  constructor(
    node: ProseNode,
    view: ProseEditorView,
    getPos: () => number | undefined,
    getDocToken: () => string | null,
    imeGuard: ImeAndInputGuard,
    draftRegistry: MathDraftRegistry,
    onDraftDirtyChange?: (token: symbol, dirty: boolean) => void,
    onNavigateAnchor?: (hash: string) => void,
  ) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.getDocToken = getDocToken;
    this.imeGuard = imeGuard;
    this.onDraftDirtyChange = onDraftDirtyChange;
    this.onNavigateAnchor = onNavigateAnchor;

    this.dom = document.createElement('span');
    this.dom.className = 'typeveil-html-node';
    this.dom.contentEditable = 'false';
    this.dom.setAttribute('data-typeveil-html-node', 'true');

    this.toolbarEl = document.createElement('span');
    this.toolbarEl.className = 'typeveil-html-toolbar';

    this.editBtn = document.createElement('button');
    this.editBtn.type = 'button';
    this.editBtn.className = 'typeveil-html-edit-btn';
    this.editBtn.textContent = 'HTML';
    this.editBtn.title = '编辑 HTML 源码';
    this.editBtn.setAttribute('aria-label', '编辑 HTML 源码');
    this.editBtn.setAttribute('data-testid', 'html-edit-btn');
    this.editBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.enterEditMode();
    });
    this.toolbarEl.appendChild(this.editBtn);

    this.previewEl = document.createElement('span');
    this.previewEl.className = 'typeveil-html-preview';
    this.previewEl.setAttribute('data-typeveil-html-preview', 'true');

    this.bindPreviewEvents();
    this.dom.append(this.toolbarEl, this.previewEl);

    // Explicit flush before save / mode-switch / export / close must never skip uncommitted HTML drafts
    // even if IME `waitForSettled(250)` returned while `isComposing` remained true.
    this.unregisterDraft = draftRegistry.register(() => {
      this.commitDraft();
    });

    this.renderFromValue(String(node.attrs.value ?? ''));
  }

  private setReportedDraftDirty(dirty: boolean): void {
    if (this.reportedDraftDirty === dirty) return;
    this.reportedDraftDirty = dirty;
    this.onDraftDirtyChange?.(this.draftToken, dirty);
  }

  private bindPreviewEvents(): void {
    // Isolate clipboard mutation, drop, and editing input on preview from mutating a stale ProseMirror selection.
    for (const evName of ['cut', 'paste', 'drop', 'beforeinput'] as const) {
      this.previewEl.addEventListener(evName, (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      });
    }

    // In macOS WKWebView, dragging a text selection inside a `tabindex="-1"` container may leave
    // `document.activeElement` on `.typeveil-prosemirror`; focus `previewEl` on mouseup while preserving selection.
    this.previewEl.addEventListener('mouseup', () => {
      if (this.destroyed || this.editing || this.lastKind !== 'render') return;
      if (this.previewEl.contains(document.activeElement)) return;
      const sel = window.getSelection();
      const savedRanges: Range[] = [];
      if (sel && sel.rangeCount > 0) {
        for (let i = 0; i < sel.rangeCount; i++) {
          savedRanges.push(sel.getRangeAt(i).cloneRange());
        }
      }
      const hadNonCollapsed = savedRanges.some((r) => !r.collapsed);
      this.previewEl.focus({ preventScroll: true });
      if (sel && savedRanges.length > 0 && (sel.rangeCount === 0 || (hadNonCollapsed && sel.isCollapsed))) {
        sel.removeAllRanges();
        for (const r of savedRanges) sel.addRange(r);
      }
    });

    const handleLinkActivation = (ev: MouseEvent | KeyboardEvent, openExternal: boolean) => {
      const target = ev.target instanceof HTMLElement ? ev.target : null;
      const anchor = target?.closest('a[href]');
      if (!(anchor instanceof HTMLAnchorElement)) return false;
      ev.preventDefault();
      ev.stopPropagation();
      if (openExternal) {
        const href = (anchor.getAttribute('href') || '').trim();
        if (href.startsWith('#') && href.length > 1) {
          this.onNavigateAnchor?.(href);
        } else if (/^https?:\/\//i.test(href)) {
          void desktopApi.openExternalUrl(href);
        }
      }
      return true;
    };

    this.previewEl.addEventListener('click', (ev) => {
      if (handleLinkActivation(ev, ev.ctrlKey || ev.metaKey)) return;
      if (this.lastKind === 'fragment' || this.lastKind === 'truncated') {
        ev.preventDefault();
        ev.stopPropagation();
        this.enterEditMode();
      }
    });

    this.previewEl.addEventListener('auxclick', (ev) => {
      if (ev.button === 1) {
        handleLinkActivation(ev, true);
      }
    });

    this.previewEl.addEventListener('keydown', (ev) => {
      const target = ev.target instanceof HTMLElement ? ev.target : null;
      if (ev.key === 'Enter' || ev.key === ' ') {
        if (handleLinkActivation(ev, ev.ctrlKey || ev.metaKey)) return;
        if (this.lastKind === 'fragment' || this.lastKind === 'truncated') {
          ev.preventDefault();
          ev.stopPropagation();
          this.enterEditMode();
          return;
        }
      }
      if (
        !ev.metaKey &&
        !ev.ctrlKey &&
        !ev.altKey &&
        (ev.key === 'Backspace' || ev.key === 'Delete') &&
        !target?.closest('a[href], summary')
      ) {
        ev.preventDefault();
      }
    });
  }

  private renderFromValue(rawValue: string): void {
    if (this.lastRenderedValue === rawValue) return;
    this.lastRenderedValue = rawValue;

    const result = sanitizeRawHtml(rawValue, document, this.getDocToken());
    this.lastKind = result.kind;

    this.dom.setAttribute('data-html-kind', result.kind);
    this.dom.setAttribute('data-html-display', result.isBlock ? 'block' : 'inline');
    this.dom.classList.toggle('typeveil-html-block', result.isBlock);
    this.dom.classList.toggle('typeveil-html-inline', !result.isBlock);
    this.dom.classList.toggle('typeveil-html-fragment', result.kind !== 'render');

    this.previewEl.replaceChildren();
    this.previewEl.removeAttribute('tabindex');
    this.previewEl.removeAttribute('role');

    if (result.kind === 'render') {
      this.previewEl.className = 'typeveil-html-preview';
      this.previewEl.tabIndex = -1;
      this.previewEl.appendChild(result.fragment);
      this.toolbarEl.hidden = this.editing;
      return;
    }

    // Fragment / comment / truncated fallback badge (keyboard-focusable, click or Enter to edit).
    this.previewEl.className =
      result.kind === 'truncated' ? 'typeveil-html-truncated' : 'typeveil-html-badge';
    this.previewEl.tabIndex = 0;
    this.previewEl.setAttribute('role', 'button');
    this.previewEl.title = '点击编辑 HTML 源码';
    this.previewEl.textContent =
      result.kind === 'truncated'
        ? result.truncationReason === 'size'
          ? 'HTML 内容体积过大（>256KB），点击编辑源码查看'
          : result.truncationReason === 'depth'
            ? 'HTML 嵌套层级过深，点击编辑源码查看'
            : `HTML 内容节点过多（>${result.nodeCount}），点击编辑源码查看`
        : result.badgeLabel;
    this.toolbarEl.hidden = true;
  }

  private ensureEditorDom(): HTMLTextAreaElement {
    if (this.editorWrap && this.textarea) {
      return this.textarea;
    }

    const wrap = document.createElement('span');
    wrap.className = 'typeveil-html-editor';
    wrap.setAttribute('data-typeveil-html-editor', 'true');
    wrap.hidden = true;

    const header = document.createElement('span');
    header.className = 'typeveil-html-editor-header';

    const title = document.createElement('span');
    title.className = 'typeveil-html-editor-title';
    title.textContent = `HTML 源码（${isMacPlatform() ? '⌘' : 'Ctrl'}+Enter 完成，Esc 取消）`;

    const actions = document.createElement('span');
    actions.className = 'typeveil-html-editor-actions';

    const doneBtn = document.createElement('button');
    doneBtn.type = 'button';
    doneBtn.className = 'typeveil-html-action-btn primary';
    doneBtn.textContent = '完成';
    doneBtn.setAttribute('data-testid', 'html-done-btn');
    doneBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    doneBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.commitDraft();
      this.exitEditMode(true);
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'typeveil-html-action-btn';
    cancelBtn.textContent = '取消';
    cancelBtn.setAttribute('data-testid', 'html-cancel-btn');
    cancelBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    cancelBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.discardDraftAndExit(true);
    });

    actions.append(doneBtn, cancelBtn);
    header.append(title, actions);

    const textarea = document.createElement('textarea');
    textarea.className = 'typeveil-html-textarea';
    textarea.setAttribute('data-testid', 'html-source-textarea');
    textarea.spellcheck = false;

    textarea.addEventListener('input', () => {
      const modified = textarea.value !== String(this.node.attrs.value ?? '');
      if (modified && !this.draftDirty) {
        this.draftDirty = true;
        this.draftOwnerNode = this.node;
      } else if (!modified && this.draftDirty) {
        this.draftDirty = false;
        this.draftOwnerNode = null;
      }
      this.setReportedDraftDirty(modified);
    });

    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && textarea.value === '' && !this.imeGuard.isComposing) {
        e.preventDefault();
        const pos = this.getPos();
        this.draftDirty = false;
        this.draftOwnerNode = null;
        this.editing = false;
        if (typeof pos === 'number') {
          const tr = this.view.state.tr.delete(pos, pos + this.node.nodeSize);
          tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(pos, tr.doc.content.size))));
          this.view.dispatch(tr);
          this.view.focus();
        }
        this.setReportedDraftDirty(false);
        return;
      }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !this.imeGuard.isComposing) {
        e.preventDefault();
        this.commitDraft();
        this.exitEditMode(true);
      } else if (e.key === 'Escape' && !e.isComposing && !this.imeGuard.isComposing) {
        e.preventDefault();
        this.discardDraftAndExit(true);
      }
    });

    wrap.addEventListener('focusout', (ev) => {
      if (this.destroyed || !this.editing) return;
      const nextTarget = ev.relatedTarget instanceof Node ? ev.relatedTarget : null;
      if (nextTarget && wrap.contains(nextTarget)) return;
      this.imeGuard.runWhenSettled(() => {
        if (this.destroyed || !this.editing) return;
        if (document.activeElement && wrap.contains(document.activeElement)) return;
        this.commitDraft();
        this.exitEditMode(false);
      });
    });

    wrap.append(header, textarea);
    this.dom.insertBefore(wrap, this.previewEl);
    this.editorWrap = wrap;
    this.textarea = textarea;
    return textarea;
  }

  private enterEditMode(): void {
    if (this.destroyed || this.editing) return;
    const textarea = this.ensureEditorDom();
    const rawVal = String(this.node.attrs.value ?? '');
    this.editing = true;
    this.draftDirty = false;
    this.draftOwnerNode = null;
    textarea.value = rawVal;
    const lineCount = rawVal.split('\n').length;
    textarea.rows = Math.max(3, Math.min(20, lineCount + 1));
    if (this.editorWrap) this.editorWrap.hidden = false;
    this.toolbarEl.hidden = true;
    this.dom.classList.add('editing');
    textarea.focus();
  }

  private commitDraft(): void {
    if (this.destroyed || !this.draftDirty || !this.textarea) {
      this.setReportedDraftDirty(false);
      return;
    }
    const nextVal = this.textarea.value;
    const owner = this.draftOwnerNode;
    this.draftDirty = false;
    this.draftOwnerNode = null;
    const pos = this.getPos();
    if (typeof pos === 'number' && owner) {
      const liveNode = this.view.state.doc.nodeAt(pos);
      if (liveNode === owner && nextVal !== String(owner.attrs.value ?? '')) {
        const tr = this.view.state.tr.setNodeMarkup(pos, undefined, {
          ...owner.attrs,
          value: nextVal,
        });
        this.updating = true;
        // Dispatch first so ProseMirror/Store dirty state updates before clearing draft flag (zero false-clean window).
        this.view.dispatch(tr);
        this.node = this.view.state.doc.nodeAt(pos) ?? this.node;
        this.updating = false;
        this.renderFromValue(nextVal);
      }
    }
    this.setReportedDraftDirty(false);
  }

  private discardDraftAndExit(focusEditor: boolean): void {
    this.draftDirty = false;
    this.draftOwnerNode = null;
    this.setReportedDraftDirty(false);
    if (this.textarea) {
      this.textarea.value = String(this.node.attrs.value ?? '');
    }
    this.exitEditMode(focusEditor);
  }

  private exitEditMode(focusEditor: boolean): void {
    if (!this.editing) return;
    this.editing = false;
    if (this.editorWrap) this.editorWrap.hidden = true;
    this.dom.classList.remove('editing');
    this.toolbarEl.hidden = this.lastKind !== 'render';
    this.renderFromValue(String(this.node.attrs.value ?? ''));

    if (focusEditor && !this.destroyed) {
      const pos = this.getPos();
      if (typeof pos !== 'number' || !escapeBlockBoundary(this.view, pos, 'after', 'exit', false)) {
        this.view.focus();
      }
    }
  }

  selectNode(): void {
    this.dom.classList.add('ProseMirror-selectednode');
  }

  deselectNode(): void {
    this.dom.classList.remove('ProseMirror-selectednode');
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type) return false;
    const isExternalChange = !this.updating && node !== this.node;
    this.node = node;
    const val = String(node.attrs.value ?? '');
    if (isExternalChange) {
      // External Undo/Redo replaced this node: drop stale draft so blur cannot overwrite Undo.
      this.draftDirty = false;
      this.draftOwnerNode = null;
      this.setReportedDraftDirty(false);
      if (this.textarea && this.textarea.value !== val) {
        this.textarea.value = val;
      }
    }
    this.renderFromValue(val);
    return true;
  }

  stopEvent(e: Event): boolean {
    const target = e.target instanceof Node ? e.target : null;
    if (this.editing && target && this.editorWrap?.contains(target)) {
      if (e instanceof KeyboardEvent && (e.metaKey || e.ctrlKey)) {
        if (['s', 'S', '/', 'p', 'P', 'f', 'F', 'w', 'W'].includes(e.key)) return false;
      }
      return true;
    }
    if (target && this.toolbarEl.contains(target)) {
      if (e instanceof KeyboardEvent && (e.metaKey || e.ctrlKey)) {
        if (['s', 'S', '/', 'p', 'P', 'f', 'F', 'w', 'W'].includes(e.key)) return false;
      }
      return true;
    }
    if (target && this.previewEl.contains(target)) {
      // Keep ProseMirror isolated from mouse selection, clipboard, IME, and keyboard events inside preview
      // (returning true prevents ProseMirror from mutating stale selections while still letting DOM events bubble).
      if (
        e.type === 'mousedown' ||
        e.type === 'mousemove' ||
        e.type === 'mouseup' ||
        e.type === 'dblclick' ||
        e.type === 'selectstart' ||
        e.type === 'contextmenu' ||
        e.type === 'copy' ||
        e.type === 'cut' ||
        e.type === 'paste' ||
        e.type === 'drop' ||
        e.type === 'click' ||
        e.type === 'auxclick' ||
        e.type === 'keydown' ||
        e.type === 'keypress' ||
        e.type === 'keyup' ||
        e.type === 'beforeinput' ||
        e.type === 'input' ||
        e.type === 'compositionstart' ||
        e.type === 'compositionupdate' ||
        e.type === 'compositionend'
      ) {
        return true;
      }
    }
    return false;
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.setReportedDraftDirty(false);
    this.unregisterDraft?.();
    this.unregisterDraft = null;
  }
}
