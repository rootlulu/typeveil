import { defaultKeymap, history, historyKeymap, indentWithTab, redo, undo } from '@codemirror/commands';
import { markdown } from '@codemirror/lang-markdown';
import { languages } from '@codemirror/language-data';
import { EditorState, StateField } from '@codemirror/state';
import { Decoration, type DecorationSet, drawSelection, EditorView, keymap, lineNumbers } from '@codemirror/view';
import { COMMON_EDITOR_CONTENT_ATTRS, minimalCmBaseTheme, typeveilSyntaxHighlight } from './cm6-theme';
import type { ImeAndInputGuard } from './ime-guard';
import type { RichOrSourceCommand } from './milkdown-headless';
import {
  clearCmJumpHighlight,
  cmJumpHighlightField,
  cmSearchField,
  jumpToCmSearchMatch,
  replaceInCm,
  type SearchJumpTarget,
  type SearchQuerySpec,
  updateCmSearch,
} from './search-highlight';

const BLOCKED_CM_KEYS = new Set(['Mod-/', 'Mod-i', 'Shift-Mod-k', 'Mod-Shift-k']);
const sourceKeymap = defaultKeymap.filter(
  (b) =>
    (!b.key || !BLOCKED_CM_KEYS.has(b.key)) &&
    (!b.mac || !BLOCKED_CM_KEYS.has(b.mac)),
);
const BLOCK_PREFIX_RE =
  /^\s*(?:#{1,6}(?:\s+|$)|(?:>\s*)+|[-*+]\s+\[[ xX]\](?:\s+|$)|[-*+](?:\s+|$)|\d+[.)](?:\s+|$))/;

const cmFocusActiveLineField = StateField.define<DecorationSet>({
  create(state) {
    const line = state.doc.lineAt(state.selection.main.head);
    return Decoration.set([Decoration.line({ class: 'cm-focus-active-line' }).range(line.from)]);
  },
  update(prev, tr) {
    if (!tr.docChanged && !tr.selection) return prev;
    const line = tr.state.doc.lineAt(tr.state.selection.main.head);
    return Decoration.set([Decoration.line({ class: 'cm-focus-active-line' }).range(line.from)]);
  },
  provide: (f) => EditorView.decorations.from(f),
});

export interface SourceCm6Callbacks {
  initialMarkdown: string;
  anchorLine: number;
  initialCursorCol?: number;
  initialScrollTop?: number;
  initialScrollRatio?: number;
  imeGuard: ImeAndInputGuard;
  isTypewriterEnabled: () => boolean;
  onUserMarkdownChange: (markdown: string) => void;
  onActiveLineChange: (line: number) => void;
  onViewActivity?: () => void;
  onPasteImageFile?: (file: File) => void;
  onSearchStatsChange?: (stats: { total: number; activeIndex: number }) => void;
  onJumpHighlightChange?: (active: boolean) => void;
}

export class SourceCm6Controller {
  private view: EditorView;
  private wrapper: HTMLDivElement;
  private mountEl: HTMLElement;
  private callbacks: SourceCm6Callbacks;
  private typewriterRaf: number | null = null;
  private scrollAlignRaf: number | null = null;
  private suppressScrollSyncUntil = 0;
  private detachKeyListener: (() => void) | null = null;
  private detachMarginDrag: (() => void) | null = null;
  private pendingDocSync = false;
  private destroyed = false;

  constructor(mountEl: HTMLElement, callbacks: SourceCm6Callbacks) {
    this.mountEl = mountEl;
    this.callbacks = callbacks;
    const wrapper = document.createElement('div');
    wrapper.className = 'typeveil-source-host';
    this.wrapper = wrapper;
    mountEl.appendChild(wrapper);

    const state = EditorState.create({
      doc: callbacks.initialMarkdown,
      extensions: [
        lineNumbers(),
        drawSelection(),
        history(),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of(COMMON_EDITOR_CONTENT_ATTRS),
        markdown({ codeLanguages: languages }),
        minimalCmBaseTheme,
        typeveilSyntaxHighlight,
        cmFocusActiveLineField,
        cmSearchField,
        cmJumpHighlightField,
        keymap.of([
          indentWithTab,
          { key: 'Mod-Shift-z', run: redo, preventDefault: true },
          { key: 'Mod-y', run: redo, preventDefault: true },
          ...historyKeymap,
          ...sourceKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (this.destroyed) return;
          if (callbacks.onJumpHighlightChange) {
            const prevJump = Boolean(update.startState.field(cmJumpHighlightField, false)?.span);
            const curJump = Boolean(update.state.field(cmJumpHighlightField, false)?.span);
            if (prevJump !== curJump) {
              callbacks.onJumpHighlightChange(curJump);
            }
          }
          if (update.docChanged) {
            const searchField = update.state.field(cmSearchField, false);
            if (searchField?.spec.query && callbacks.onSearchStatsChange) {
              const prevSearch = update.startState.field(cmSearchField, false);
              if (
                searchField.matches.length !== prevSearch?.matches.length ||
                searchField.spec.activeIndex !== prevSearch?.spec.activeIndex
              ) {
                callbacks.onSearchStatsChange({
                  total: searchField.matches.length,
                  activeIndex: searchField.spec.activeIndex,
                });
              }
            }
            if (!this.pendingDocSync) {
              this.pendingDocSync = true;
              callbacks.imeGuard.runWhenSettled(() => {
                this.pendingDocSync = false;
                if (!this.destroyed) {
                  callbacks.onUserMarkdownChange(this.view.state.doc.toString());
                  callbacks.onActiveLineChange(this.getCurrentLine());
                }
              });
            }
          } else if (update.selectionSet) {
            const line = update.state.doc.lineAt(update.state.selection.main.head).number;
            callbacks.onActiveLineChange(line);
            callbacks.onViewActivity?.();
          }
        }),
      ],
    });

    this.view = new EditorView({
      state,
      parent: wrapper,
    });

    const onKeyActivity = (ev: KeyboardEvent) => {
      if (!this.callbacks.isTypewriterEnabled() || this.callbacks.imeGuard.isComposing) return;
      if (['Shift', 'Control', 'Alt', 'Meta'].includes(ev.key)) return;
      this.scheduleTypewriterScroll();
    };
    const viewport = mountEl.parentElement;
    const clearProgrammaticLock = () => {
      this.suppressScrollSyncUntil = 0;
    };
    const onViewportScroll = () => {
      if (this.destroyed) return;
      if (Date.now() < this.suppressScrollSyncUntil) return;
      const vp = this.mountEl.parentElement;
      if (!vp) return;
      try {
        const docOffset = vp.getBoundingClientRect().top + 36 - this.view.documentTop;
        const block = this.view.lineBlockAtHeight(Math.max(0, docOffset));
        const topLine = this.view.state.doc.lineAt(block.from).number;
        this.callbacks.onActiveLineChange(topLine);
        this.callbacks.onViewActivity?.();
      } catch {
        // Ignore measurement errors during unmount.
      }
    };
    // Allow clicking or Shift-clicking inside the line-number gutter to place/extend cursor on that exact line
    // without native WebKit selection snapping unpredictably across lines.
    const onGutterMouseDown = (ev: MouseEvent) => {
      if (ev.button !== 0) return;
      const target = ev.target instanceof HTMLElement ? ev.target : null;
      if (!target?.closest('.cm-gutters')) return;
      ev.preventDefault();
      this.placeCursorFromMarginClick(ev.clientX, ev.clientY, ev.shiftKey, true);
    };
    const onPaste = (ev: ClipboardEvent) => {
      if (!this.callbacks.onPasteImageFile) return;
      const files = ev.clipboardData?.files;
      if (!files || files.length === 0) return;
      for (let i = 0; i < files.length; i++) {
        if (files[i].type.startsWith('image/')) {
          ev.preventDefault();
          this.callbacks.onPasteImageFile(files[i]);
          return;
        }
      }
    };
    wrapper.addEventListener('keyup', onKeyActivity);
    wrapper.addEventListener('mousedown', onGutterMouseDown, true);
    wrapper.addEventListener('paste', onPaste, true);
    viewport?.addEventListener('scroll', onViewportScroll, { passive: true });
    viewport?.addEventListener('wheel', clearProgrammaticLock, { passive: true });
    viewport?.addEventListener('pointerdown', clearProgrammaticLock, { passive: true });
    viewport?.addEventListener('touchstart', clearProgrammaticLock, { passive: true });
    this.detachKeyListener = () => {
      wrapper.removeEventListener('keyup', onKeyActivity);
      wrapper.removeEventListener('mousedown', onGutterMouseDown, true);
      wrapper.removeEventListener('paste', onPaste, true);
      viewport?.removeEventListener('scroll', onViewportScroll);
      viewport?.removeEventListener('wheel', clearProgrammaticLock);
      viewport?.removeEventListener('pointerdown', clearProgrammaticLock);
      viewport?.removeEventListener('touchstart', clearProgrammaticLock);
    };

    if (
      typeof callbacks.initialScrollTop === 'number' &&
      Number.isFinite(callbacks.initialScrollTop) &&
      callbacks.initialScrollTop >= 0
    ) {
      this.placeInitialCursor(callbacks.anchorLine, callbacks.initialCursorCol ?? 0);
      this.restoreViewportScroll(callbacks.initialScrollTop, callbacks.initialScrollRatio ?? 0);
    } else {
      this.scrollToLine(callbacks.anchorLine);
    }
    this.focusWithoutScroll();
  }

  private placeInitialCursor(lineNumber: number, col: number): void {
    const clampedLine = Math.max(1, Math.min(lineNumber, this.view.state.doc.lines));
    const line = this.view.state.doc.line(clampedLine);
    const clampedCol = Math.max(0, Math.min(col, line.length));
    this.suppressScrollSyncUntil = Date.now() + 350;
    this.view.dispatch({
      selection: { anchor: line.from + clampedCol },
    });
  }

  private restoreViewportScroll(scrollTop: number, scrollRatio: number): void {
    const vp = this.mountEl.parentElement;
    if (!vp) return;
    this.suppressScrollSyncUntil = Date.now() + 350;
    const apply = () => {
      if (this.destroyed) return;
      const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
      if (scrollTop > 0 && (scrollTop <= maxScroll || maxScroll === 0)) {
        vp.scrollTop = scrollTop;
      } else if (scrollRatio > 0 && maxScroll > 0) {
        vp.scrollTop = Math.round(maxScroll * Math.min(1, Math.max(0, scrollRatio)));
      } else {
        vp.scrollTop = Math.max(0, Math.min(scrollTop, maxScroll));
      }
    };
    apply();
    if (this.scrollAlignRaf !== null) {
      cancelAnimationFrame(this.scrollAlignRaf);
    }
    this.scrollAlignRaf = requestAnimationFrame(() => {
      this.scrollAlignRaf = null;
      apply();
    });
  }

  getViewSnapshot(): {
    cursorLine: number;
    cursorCol: number;
    scrollTop: number;
    scrollRatio: number;
  } {
    const head = this.view.state.selection.main.head;
    const line = this.view.state.doc.lineAt(head);
    const vp = this.mountEl.parentElement;
    const scrollTop = vp ? Math.max(0, vp.scrollTop) : 0;
    const maxScroll = vp ? Math.max(0, vp.scrollHeight - vp.clientHeight) : 0;
    const scrollRatio = maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;
    return {
      cursorLine: line.number,
      cursorCol: Math.max(0, head - line.from),
      scrollTop,
      scrollRatio,
    };
  }

  private scheduleTypewriterScroll(): void {
    if (this.typewriterRaf !== null) return;
    this.typewriterRaf = requestAnimationFrame(() => {
      this.typewriterRaf = null;
      if (this.destroyed || !this.callbacks.isTypewriterEnabled()) return;
      const viewport = this.mountEl.parentElement;
      if (!viewport) return;
      const coords = this.view.coordsAtPos(this.view.state.selection.main.head);
      if (!coords) return;
      const vpRect = viewport.getBoundingClientRect();
      const targetY = vpRect.top + vpRect.height * 0.45;
      const delta = coords.top - targetY;
      if (Math.abs(delta) > 6) {
        viewport.scrollTop += delta;
      }
    });
  }

  getValue(): string {
    return this.view.state.doc.toString();
  }

  getSelectedText(): string {
    if (this.destroyed) return '';
    const sel = this.view.state.selection.main;
    if (sel.empty) return '';
    return this.view.state.sliceDoc(sel.from, sel.to);
  }

  getSelectedSingleLineText(): string {
    const sel = this.view.state.selection.main;
    if (sel.empty) return '';
    const txt = this.view.state.sliceDoc(sel.from, sel.to);
    return txt.includes('\n') || txt.length > 120 ? '' : txt;
  }

  applySearch(spec: SearchQuerySpec, scrollToActive: boolean): { total: number; activeIndex: number } {
    if (this.destroyed) return { total: 0, activeIndex: 0 };
    return updateCmSearch(this.view, spec, scrollToActive);
  }

  jumpToSearchMatch(target: SearchJumpTarget): { found: boolean; total: number; activeIndex: number } {
    if (this.destroyed) return { found: false, total: 0, activeIndex: 0 };
    this.suppressScrollSyncUntil = Date.now() + 350;
    const res = jumpToCmSearchMatch(this.view, target);
    this.focusWithoutScroll();
    return res;
  }

  clearJumpHighlight(): void {
    if (this.destroyed) return;
    clearCmJumpHighlight(this.view);
  }

  replaceSearchMatch(
    spec: SearchQuerySpec,
    replacement: string,
    replaceAll: boolean,
  ): { total: number; activeIndex: number } {
    if (this.destroyed) return { total: 0, activeIndex: 0 };
    return replaceInCm(this.view, spec, replacement, replaceAll);
  }

  getCurrentLine(): number {
    if (this.destroyed) return 1;
    const head = this.view.state.selection.main.head;
    return this.view.state.doc.lineAt(head).number;
  }

  getTotalLines(): number {
    if (this.destroyed) return 1;
    return Math.max(1, this.view.state.doc.lines);
  }

  private focusWithoutScroll(): void {
    if (this.destroyed) return;
    const vp = this.mountEl.parentElement;
    const prevTop = vp ? vp.scrollTop : 0;
    const prevLeft = vp ? vp.scrollLeft : 0;
    // Use CodeMirror's `view.focus()` so DOM selection & Safari/WKWebView workarounds run cleanly,
    // then restore outer viewport scroll in case WebKit scrolled on focus.
    this.view.focus();
    if (vp) {
      if (vp.scrollTop !== prevTop) vp.scrollTop = prevTop;
      if (vp.scrollLeft !== prevLeft) vp.scrollLeft = prevLeft;
    }
  }

  private resolvePosFromClientPoint(clientX: number, clientY: number): number | null {
    const contentRect = this.view.contentDOM.getBoundingClientRect();
    if (contentRect.width <= 0 || contentRect.height <= 0) return null;
    if (clientY < contentRect.top) return 0;
    if (clientY > contentRect.bottom) return this.view.state.doc.length;
    const clampedX =
      clientX <= contentRect.left
        ? contentRect.left
        : clientX >= contentRect.right
          ? contentRect.right
          : clientX;
    // `precise = false` resolves directly to the exact wrapped visual line start/end without jumping to logical line boundaries.
    const pos = this.view.posAtCoords({ x: clampedX, y: clientY }, false);
    if (pos !== null) {
      return pos;
    }
    const docOffset = Math.max(0, clientY - this.view.documentTop);
    const block = this.view.lineBlockAtHeight(docOffset);
    const line = this.view.state.doc.lineAt(block.from);
    return clientX <= contentRect.left ? line.from : line.to;
  }

  /**
   * Maps a click or drag starting in the outer left/right margin, `.paper-column` padding,
   * or line-number gutter to exact CodeMirror positions without yanking scroll back to the old cursor.
   */
  placeCursorFromMarginClick(
    clientX: number,
    clientY: number,
    extendSelection = false,
    allowDrag = true,
  ): void {
    if (this.destroyed) return;
    this.detachMarginDrag?.();
    this.detachMarginDrag = null;

    const targetPos = this.resolvePosFromClientPoint(clientX, clientY);
    if (targetPos !== null) {
      const anchor = extendSelection ? this.view.state.selection.main.anchor : targetPos;
      this.suppressScrollSyncUntil = Date.now() + 200;
      this.view.dispatch({
        selection: anchor === targetPos ? { anchor } : { anchor, head: targetPos },
      });

      if (allowDrag) {
        const onMove = (mv: MouseEvent) => {
          if (this.destroyed) return;
          if ((mv.buttons & 1) === 0) {
            cleanup();
            return;
          }
          const head = this.resolvePosFromClientPoint(mv.clientX, mv.clientY);
          if (head === null) return;
          const clampedAnchor = Math.min(anchor, this.view.state.doc.length);
          this.view.dispatch({
            selection:
              clampedAnchor === head
                ? { anchor: clampedAnchor }
                : { anchor: clampedAnchor, head },
          });
        };
        const cleanup = () => {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', cleanup);
          window.removeEventListener('blur', cleanup);
          if (this.detachMarginDrag === cleanup) {
            this.detachMarginDrag = null;
          }
        };
        window.addEventListener('mousemove', onMove);
        window.addEventListener('mouseup', cleanup);
        window.addEventListener('blur', cleanup);
        this.detachMarginDrag = cleanup;
      }
    }
    this.focusWithoutScroll();
  }

  scrollToLine(lineNumber: number): void {
    if (this.destroyed) return;
    const clamped = Math.max(1, Math.min(lineNumber, this.view.state.doc.lines));
    const line = this.view.state.doc.line(clamped);
    this.suppressScrollSyncUntil = Date.now() + 350;

    const alignViewportToLine = () => {
      if (this.destroyed) return;
      const vp = this.mountEl.parentElement;
      if (!vp) return;
      try {
        const block = this.view.lineBlockAt(line.from);
        const vpRect = vp.getBoundingClientRect();
        const targetScreenY = this.view.documentTop + block.top;
        const delta = targetScreenY - (vpRect.top + 24);
        if (Math.abs(delta) > 2) {
          vp.scrollTop = Math.max(0, vp.scrollTop + delta);
        }
      } catch {
        // Ignore measurement errors during unmount.
      }
    };

    this.view.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: 'start', yMargin: 24 }),
    });
    alignViewportToLine();

    // Second pass after CodeMirror measures newly rendered wrapped lines in the target viewport.
    if (this.scrollAlignRaf !== null) {
      cancelAnimationFrame(this.scrollAlignRaf);
    }
    this.scrollAlignRaf = requestAnimationFrame(() => {
      this.scrollAlignRaf = null;
      alignViewportToLine();
    });
  }

  execCommand(action: RichOrSourceCommand): void {
    if (this.destroyed) return;
    if (action === 'undo') {
      undo(this.view);
      this.view.focus();
      return;
    }
    if (action === 'redo') {
      redo(this.view);
      this.view.focus();
      return;
    }
    const sel = this.view.state.selection.main;
    const selected = this.view.state.sliceDoc(sel.from, sel.to);
    const wrapSelection = (prefix: string, suffix: string, placeholder = '文本') => {
      const inner = selected || placeholder;
      const inserted = `${prefix}${inner}${suffix}`;
      this.view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: inserted },
        selection: { anchor: sel.from + prefix.length, head: sel.from + prefix.length + inner.length },
      });
      this.view.focus();
    };

    switch (action) {
      case 'bold':
        wrapSelection('**', '**');
        return;
      case 'italic':
        wrapSelection('*', '*');
        return;
      case 'strike':
        wrapSelection('~~', '~~');
        return;
      case 'inline_code':
        wrapSelection('`', '`', 'code');
        return;
      case 'link':
        wrapSelection('[', '](https://)', '链接文字');
        return;
      case 'clear_format':
        if (selected) {
          const stripped = selected
            .replace(/\*\*([^*]+)\*\*/g, '$1')
            .replace(/\*([^*]+)\*/g, '$1')
            .replace(/~~([^~]+)~~/g, '$1')
            .replace(/`([^`]+)`/g, '$1')
            .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
          this.insertAtCursor(stripped);
        }
        return;
      case 'codeblock':
        wrapSelection('\n```\n', '\n```\n', '');
        return;
      case 'mathblock':
        wrapSelection('\n$$\n', '\n$$\n', '');
        return;
      case 'table':
      case 'hr': {
        const doc = this.view.state.doc;
        const lineEnd = doc.lineAt(sel.to).to;
        const snippet =
          action === 'hr'
            ? '\n\n---\n'
            : '\n\n| 列 1 | 列 2 | 列 3 |\n| :--- | :--- | :--- |\n| 内容 | 内容 | 内容 |\n|  |  |  |\n';
        this.view.dispatch({
          changes: { from: lineEnd, to: lineEnd, insert: snippet },
          selection: { anchor: lineEnd + snippet.length },
        });
        this.view.focus();
        return;
      }
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
      case 'paragraph':
      case 'quote':
      case 'ul':
      case 'ol':
      case 'task': {
        const doc = this.view.state.doc;
        const startLine = doc.lineAt(sel.from).number;
        const endPos =
          sel.to > sel.from && doc.lineAt(sel.to).from === sel.to ? sel.to - 1 : sel.to;
        const endLine = doc.lineAt(endPos).number;
        const changes: Array<{ from: number; to: number; insert: string }> = [];
        let lastLineEnd = sel.to;
        for (let ln = startLine; ln <= endLine; ln++) {
          const lineObj = doc.line(ln);
          const body = lineObj.text.replace(BLOCK_PREFIX_RE, '');
          let prefix = '';
          if (action.startsWith('h')) {
            prefix = `${'#'.repeat(Number(action.slice(1)))} `;
          } else if (action === 'quote') {
            prefix = '> ';
          } else if (action === 'ul') {
            prefix = '- ';
          } else if (action === 'ol') {
            prefix = `${ln - startLine + 1}. `;
          } else if (action === 'task') {
            prefix = '- [ ] ';
          }
          const replaced = `${prefix}${body}`;
          changes.push({ from: lineObj.from, to: lineObj.to, insert: replaced });
          lastLineEnd = lineObj.from + replaced.length;
        }
        this.view.dispatch({
          changes,
          selection: changes.length === 1 ? { anchor: lastLineEnd } : undefined,
        });
        this.view.focus();
        return;
      }
    }
  }

  insertAtCursor(text: string): void {
    if (this.destroyed) return;
    const { from, to } = this.view.state.selection.main;
    this.view.dispatch({
      changes: { from, to, insert: text },
      selection: { anchor: from + text.length },
    });
    this.view.focus();
  }

  focus(): void {
    if (!this.destroyed) {
      this.view.focus();
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.typewriterRaf !== null) {
      cancelAnimationFrame(this.typewriterRaf);
      this.typewriterRaf = null;
    }
    if (this.scrollAlignRaf !== null) {
      cancelAnimationFrame(this.scrollAlignRaf);
      this.scrollAlignRaf = null;
    }
    this.detachKeyListener?.();
    this.detachKeyListener = null;
    this.detachMarginDrag?.();
    this.detachMarginDrag = null;
    this.view.destroy();
    this.wrapper.remove();
  }
}
