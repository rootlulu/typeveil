import { InputRule } from '@milkdown/kit/prose/inputrules';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { NodeSelection, Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state';
import { isInTable, selectedRect } from '@milkdown/kit/prose/tables';
import type { EditorView as ProseEditorView, NodeView } from '@milkdown/kit/prose/view';
import { $command, $inputRule, $nodeSchema, $prose, $remark, $view } from '@milkdown/kit/utils';
import remarkMath from 'remark-math';
import { isMacPlatform } from '../bridge/tauri-api';
import { escapeBlockBoundary } from './block-escape';
import type { ImeAndInputGuard } from './ime-guard';

const mathPrevHeadKey = new PluginKey<number>('typeveilMathPrevHead');

let katexPromise: Promise<typeof import('katex')> | null = null;

function loadKatex(): Promise<typeof import('katex')> {
  if (!katexPromise) {
    katexPromise = import('katex');
  }
  return katexPromise;
}

export async function renderLatexSafe(
  tex: string,
  displayMode: boolean,
  output: 'htmlAndMathml' | 'mathml' = 'htmlAndMathml',
): Promise<{ ok: boolean; html: string; error?: string }> {
  const trimmed = tex.trim();
  if (!trimmed) {
    return { ok: true, html: '' };
  }
  try {
    const katexMod = await loadKatex();
    const katex = katexMod.default ?? katexMod;
    const html = katex.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      trust: false,
      strict: 'ignore',
      maxSize: 20,
      maxExpand: 1000,
      output,
    });
    return { ok: true, html };
  } catch (err) {
    return {
      ok: false,
      html: '',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Tracks active uncommitted math inputs so Save / Mode-Switch / Close / Export / Print
 * synchronously flush drafts into ProseMirror state before serializing Markdown.
 */
export class MathDraftRegistry {
  private flushers = new Set<() => void>();

  register(flusher: () => void): () => void {
    this.flushers.add(flusher);
    return () => {
      this.flushers.delete(flusher);
    };
  }

  flushAll(): void {
    for (const fn of Array.from(this.flushers)) {
      fn();
    }
  }

  clear(): void {
    this.flushers.clear();
  }
}

export const remarkMathPlugin = $remark('remarkMath', () => remarkMath);

export const mathInlineSchema = $nodeSchema('math_inline', () => ({
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  marks: '',
  attrs: {
    value: {
      default: '',
    },
  },
  parseDOM: [
    {
      tag: 'span[data-math-inline]',
      getAttrs: (dom) => ({
        value: dom instanceof HTMLElement ? dom.getAttribute('data-latex') || '' : '',
      }),
    },
  ],
  toDOM: (node) => [
    'span',
    {
      'data-math-inline': 'true',
      'data-latex': String(node.attrs.value || ''),
      class: 'typeveil-math-inline',
    },
    `$${String(node.attrs.value || '')}$`,
  ],
  parseMarkdown: {
    match: (node) => node.type === 'inlineMath',
    runner: (state, node, type) => {
      state.addNode(type, { value: String((node as { value?: string }).value ?? '') });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'math_inline',
    runner: (state, node) => {
      state.addNode('inlineMath', undefined, String(node.attrs.value ?? ''));
    },
  },
}));

export const mathBlockSchema = $nodeSchema('math_block', () => ({
  group: 'block',
  atom: true,
  selectable: true,
  defining: true,
  isolating: true,
  marks: '',
  attrs: {
    value: {
      default: '',
    },
  },
  parseDOM: [
    {
      tag: 'div[data-math-block]',
      getAttrs: (dom) => ({
        value: dom instanceof HTMLElement ? dom.getAttribute('data-latex') || '' : '',
      }),
    },
  ],
  toDOM: (node) => [
    'div',
    {
      'data-math-block': 'true',
      'data-latex': String(node.attrs.value || ''),
      class: 'typeveil-math-block',
    },
    `$$\n${String(node.attrs.value || '')}\n$$`,
  ],
  parseMarkdown: {
    match: (node) => node.type === 'math',
    runner: (state, node, type) => {
      state.addNode(type, { value: String((node as { value?: string }).value ?? '') });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'math_block',
    runner: (state, node) => {
      state.addNode('math', undefined, String(node.attrs.value ?? ''));
    },
  },
}));

export const insertMathBlockCommand = $command('InsertMathBlock', (ctx) => () => {
  return (state, dispatch) => {
    const mathType = mathBlockSchema.type(ctx);
    const node = mathType.create({ value: '' });
    if (dispatch) {
      if (isInTable(state)) {
        // Never split a GFM table cell with a block formula; insert cleanly right after the table.
        const rect = selectedRect(state);
        const afterTable = rect.tableStart - 1 + rect.table.nodeSize;
        const tr = state.tr.insert(afterTable, node);
        if (tr.doc.nodeAt(afterTable)?.type === mathType) {
          tr.setSelection(NodeSelection.create(tr.doc, afterTable));
        }
        dispatch(tr.scrollIntoView());
        return true;
      }
      const tr = state.tr.replaceSelectionWith(node);
      const insertedPos = Math.max(0, tr.selection.from - node.nodeSize);
      const resolved = tr.doc.resolve(insertedPos);
      if (resolved.nodeAfter?.type === mathType) {
        tr.setSelection(NodeSelection.create(tr.doc, insertedPos));
      }
      dispatch(tr.scrollIntoView());
    }
    return true;
  };
});

// Require non-whitespace adjacent to `$` so currency like `$100 and $200` is never misparsed as math.
export const mathInlineInputRule = $inputRule((ctx) => {
  return new InputRule(/(?<!\$|\\)\$([^\s$](?:[^$\n]*[^\s$])?)\$$/, (state, match, start, end) => {
    const $from = state.doc.resolve(start);
    if (
      $from.parent.type.spec.code ||
      $from.marks().some((m) => Boolean(m.type.spec.code))
    ) {
      return null;
    }
    const latex = match[1];
    if (!latex) return null;
    const node = mathInlineSchema.type(ctx).create({ value: latex });
    return state.tr.replaceWith(start, end, node);
  });
});

export const mathBlockInputRule = $inputRule((ctx) => {
  return new InputRule(/^\$\$\s$/, (state, _match, start, end) => {
    const $from = state.doc.resolve(start);
    if (
      $from.parent.type.spec.code ||
      $from.depth !== 1 ||
      $from.parentOffset !== 0 ||
      $from.parent.type.name !== 'paragraph' ||
      end !== $from.end() ||
      $from.parent.childCount !== 1
    ) {
      return null;
    }
    const onlyChild = $from.parent.firstChild;
    if (!onlyChild || !onlyChild.isText || onlyChild.marks.length > 0) {
      return null;
    }
    const mathType = mathBlockSchema.type(ctx);
    if (!$from.node(0).canReplaceWith($from.index(0), $from.indexAfter(0), mathType)) {
      return null;
    }
    const blockStart = $from.before(1);
    const blockEnd = $from.after(1);
    const node = mathType.create({ value: '' });
    const tr = state.tr.replaceWith(blockStart, blockEnd, node);
    if (tr.doc.nodeAt(blockStart)?.type === mathType) {
      tr.setSelection(NodeSelection.create(tr.doc, blockStart));
    }
    return tr;
  });
});

class MathInlineNodeView implements NodeView {
  dom: HTMLSpanElement;
  private previewSpan: HTMLSpanElement;
  private inputEl: HTMLInputElement | null = null;
  private node: ProseNode;
  private view: ProseEditorView;
  private getPos: () => number | undefined;
  private imeGuard: ImeAndInputGuard;
  private unregisterDraft: (() => void) | null = null;
  private onDraftDirtyChange?: (token: symbol, dirty: boolean) => void;
  private readonly draftToken = Symbol('mathInlineDraft');
  private reportedDraftDirty = false;
  private draftDirty = false;
  private draftOwnerNode: ProseNode | null = null;
  private updating = false;
  private destroyed = false;
  private renderSeq = 0;
  private lastRenderedTex: string | null = null;

  constructor(
    node: ProseNode,
    view: ProseEditorView,
    getPos: () => number | undefined,
    imeGuard: ImeAndInputGuard,
    draftRegistry: MathDraftRegistry,
    onDraftDirtyChange?: (token: symbol, dirty: boolean) => void,
  ) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.imeGuard = imeGuard;
    this.onDraftDirtyChange = onDraftDirtyChange;

    this.dom = document.createElement('span');
    this.dom.className = 'typeveil-math-inline';
    this.dom.setAttribute('data-math-inline', 'true');
    this.dom.setAttribute('data-latex', String(node.attrs.value || ''));

    this.previewSpan = document.createElement('span');
    this.previewSpan.className = 'typeveil-math-inline-render';
    this.dom.appendChild(this.previewSpan);

    this.dom.addEventListener('mousedown', (e) => {
      if (this.inputEl) return;
      e.preventDefault();
      // Open first so input.focus() synchronously blurs any previously edited formula at top-level
      // before clearing stale NodeSelection (avoids re-entrant view.dispatch inside updateStateInner).
      this.openInlineEditor('select');
      const pos = this.getPos();
      if (typeof pos === 'number' && this.view.state.selection instanceof NodeSelection) {
        this.view.dispatch(
          this.view.state.tr.setSelection(TextSelection.create(this.view.state.doc, pos)),
        );
      }
    });

    this.unregisterDraft = draftRegistry.register(() => {
      this.commitDraft(false);
    });

    void this.renderFormula(String(node.attrs.value || ''));
  }

  private setReportedDraftDirty(dirty: boolean): void {
    if (this.reportedDraftDirty === dirty) return;
    this.reportedDraftDirty = dirty;
    this.onDraftDirtyChange?.(this.draftToken, dirty);
  }

  private async renderFormula(tex: string): Promise<void> {
    if (this.lastRenderedTex === tex) return;
    this.lastRenderedTex = tex;
    const seq = ++this.renderSeq;
    this.dom.setAttribute('data-latex', tex);
    if (!tex.trim()) {
      this.previewSpan.textContent = '$…$';
      return;
    }
    const res = await renderLatexSafe(tex, false);
    if (this.destroyed || seq !== this.renderSeq) return;
    if (res.ok && res.html) {
      this.previewSpan.innerHTML = res.html;
    } else {
      this.previewSpan.textContent = `$${tex}$`;
    }
  }

  private openInlineEditor(caretMode: 'select' | 'start' | 'end' = 'select'): void {
    if (this.destroyed || this.inputEl) return;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'typeveil-math-inline-input';
    input.value = String(this.node.attrs.value || '');
    input.placeholder = 'LaTeX…';
    input.spellcheck = false;
    this.inputEl = input;
    this.draftDirty = false;
    this.draftOwnerNode = null;
    this.dom.classList.add('editing');
    this.dom.insertBefore(input, this.previewSpan);

    input.addEventListener('input', () => {
      const modified = input.value !== String(this.node.attrs.value || '');
      if (modified && !this.draftDirty) {
        this.draftDirty = true;
        this.draftOwnerNode = this.node;
      } else if (!modified && this.draftDirty) {
        this.draftDirty = false;
        this.draftOwnerNode = null;
      }
      this.setReportedDraftDirty(modified);
      void this.renderFormula(input.value);
    });

    input.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229 || this.imeGuard.isComposing) return;
      if (e.key === 'Backspace' && input.value === '') {
        e.preventDefault();
        e.stopPropagation();
        const pos = this.getPos();
        this.draftDirty = false;
        this.draftOwnerNode = null;
        this.closeInlineEditor(null);
        if (typeof pos === 'number') {
          const tr = this.view.state.tr.delete(pos, pos + this.node.nodeSize);
          tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(pos, tr.doc.content.size))));
          this.view.dispatch(tr);
          this.view.focus();
        }
        return;
      }
      const noMods = !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
      if (
        noMods &&
        e.key === 'ArrowLeft' &&
        input.selectionStart === 0 &&
        input.selectionEnd === 0
      ) {
        e.preventDefault();
        e.stopPropagation();
        this.commitDraft(false);
        this.closeInlineEditor('before');
        return;
      }
      if (
        noMods &&
        e.key === 'ArrowRight' &&
        input.selectionStart === input.value.length &&
        input.selectionEnd === input.value.length
      ) {
        e.preventDefault();
        e.stopPropagation();
        this.commitDraft(false);
        this.closeInlineEditor('after');
        return;
      }
      if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.commitDraft(true);
      }
    });

    input.addEventListener('blur', () => {
      if (this.destroyed) return;
      this.imeGuard.runWhenSettled(() => {
        this.commitDraft(false);
        this.closeInlineEditor(null);
      });
    });

    input.focus();
    if (caretMode === 'select') {
      input.select();
    } else {
      const caretOffset = caretMode === 'start' ? 0 : input.value.length;
      input.setSelectionRange(caretOffset, caretOffset);
    }
  }

  private commitDraft(restoreEditorFocus: boolean): void {
    if (this.destroyed || !this.inputEl || !this.draftDirty) {
      if (restoreEditorFocus) this.closeInlineEditor('after');
      return;
    }
    const nextVal = this.inputEl.value;
    const owner = this.draftOwnerNode;
    this.draftDirty = false;
    this.draftOwnerNode = null;
    const pos = this.getPos();
    if (typeof pos === 'number' && owner) {
      const liveNode = this.view.state.doc.nodeAt(pos);
      if (liveNode === owner && nextVal !== String(owner.attrs.value || '')) {
        const tr = this.view.state.tr.setNodeMarkup(pos, undefined, {
          ...owner.attrs,
          value: nextVal,
        });
        this.updating = true;
        try {
          this.view.dispatch(tr);
          this.node = this.view.state.doc.nodeAt(pos) ?? this.node;
        } finally {
          this.updating = false;
        }
      }
    }
    this.setReportedDraftDirty(false);
    if (restoreEditorFocus) {
      this.closeInlineEditor('after');
    }
  }

  private closeInlineEditor(focusSide: 'before' | 'after' | null): void {
    const input = this.inputEl;
    if (!input) return;
    // Clear inputEl before removing from DOM so synchronous blur triggered by remove() cannot re-enter.
    this.inputEl = null;
    this.setReportedDraftDirty(false);
    input.remove();
    this.dom.classList.remove('editing');
    void this.renderFormula(String(this.node.attrs.value || ''));
    if (focusSide && !this.destroyed) {
      const pos = this.getPos();
      if (typeof pos === 'number') {
        const target =
          focusSide === 'before'
            ? pos
            : Math.min(pos + this.node.nodeSize, this.view.state.doc.content.size);
        this.view.dispatch(
          this.view.state.tr.setSelection(TextSelection.create(this.view.state.doc, target)),
        );
      }
      this.view.focus();
    }
  }

  selectNode(): void {
    if (!this.destroyed && !this.inputEl && this.view.hasFocus()) {
      const pos = this.getPos();
      const prevHead = mathPrevHeadKey.getState(this.view.state);
      const caretMode =
        typeof pos === 'number' && typeof prevHead === 'number' && prevHead <= pos ? 'start' : 'end';
      this.openInlineEditor(caretMode);
    }
  }

  deselectNode(): void {
    if (!this.destroyed && this.inputEl) {
      this.commitDraft(false);
      this.closeInlineEditor(null);
    }
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type) return false;
    const isExternalChange = !this.updating && node !== this.node;
    this.node = node;
    const val = String(node.attrs.value || '');
    if (isExternalChange) {
      // External Undo/Redo replaced this node: discard stale draft so old blur cannot overwrite Undo!
      this.draftDirty = false;
      this.draftOwnerNode = null;
      this.setReportedDraftDirty(false);
      if (this.inputEl && this.inputEl.value !== val) {
        this.inputEl.value = val;
      }
    }
    void this.renderFormula(val);
    return true;
  }

  stopEvent(e: Event): boolean {
    if (!this.inputEl) return false;
    if (e instanceof KeyboardEvent && (e.metaKey || e.ctrlKey)) {
      if (['s', 'S', '/', 'p', 'P', 'f', 'F', 'w', 'W'].includes(e.key)) return false;
    }
    return true;
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.renderSeq++;
    this.setReportedDraftDirty(false);
    this.unregisterDraft?.();
    this.unregisterDraft = null;
  }
}

class MathBlockNodeView implements NodeView {
  dom: HTMLDivElement;
  private editorWrap: HTMLDivElement;
  private textarea: HTMLTextAreaElement;
  private previewDiv: HTMLDivElement;
  private node: ProseNode;
  private view: ProseEditorView;
  private getPos: () => number | undefined;
  private imeGuard: ImeAndInputGuard;
  private unregisterDraft: (() => void) | null = null;
  private onDraftDirtyChange?: (token: symbol, dirty: boolean) => void;
  private readonly draftToken = Symbol('mathBlockDraft');
  private reportedDraftDirty = false;
  private draftDirty = false;
  private draftOwnerNode: ProseNode | null = null;
  private updating = false;
  private editing = false;
  private destroyed = false;
  private renderSeq = 0;
  private lastRenderedTex: string | null = null;

  constructor(
    node: ProseNode,
    view: ProseEditorView,
    getPos: () => number | undefined,
    imeGuard: ImeAndInputGuard,
    draftRegistry: MathDraftRegistry,
    onDraftDirtyChange?: (token: symbol, dirty: boolean) => void,
  ) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.imeGuard = imeGuard;
    this.onDraftDirtyChange = onDraftDirtyChange;

    const initialVal = String(node.attrs.value || '');

    this.dom = document.createElement('div');
    this.dom.className = 'typeveil-math-block';
    this.dom.setAttribute('data-math-block', 'true');
    this.dom.setAttribute('data-latex', initialVal);

    this.editorWrap = document.createElement('div');
    this.editorWrap.className = 'typeveil-math-block-editor';
    this.editorWrap.hidden = true;

    const badge = document.createElement('div');
    badge.className = 'typeveil-math-block-header';
    badge.textContent = `$$ LaTeX 公式块 (${isMacPlatform() ? '⌘' : 'Ctrl'}+Enter 或 Esc 完成)`;

    this.textarea = document.createElement('textarea');
    this.textarea.className = 'typeveil-math-block-textarea';
    this.textarea.rows = Math.max(2, initialVal.split('\n').length);
    this.textarea.placeholder = '输入 LaTeX 数学公式，例如 \\sum_{i=1}^{n} x_i^2';
    this.textarea.value = initialVal;
    this.textarea.spellcheck = false;

    this.editorWrap.append(badge, this.textarea);

    this.previewDiv = document.createElement('div');
    this.previewDiv.className = 'typeveil-math-block-preview';

    this.dom.append(this.editorWrap, this.previewDiv);

    this.previewDiv.addEventListener('mousedown', (e) => {
      if (this.editing) return;
      e.preventDefault();
      this.enterEditMode();
    });

    this.textarea.addEventListener('input', () => {
      const modified = this.textarea.value !== String(this.node.attrs.value || '');
      if (modified && !this.draftDirty) {
        this.draftDirty = true;
        this.draftOwnerNode = this.node;
      } else if (!modified && this.draftDirty) {
        this.draftDirty = false;
        this.draftOwnerNode = null;
      }
      this.setReportedDraftDirty(modified);
      this.textarea.rows = Math.max(2, this.textarea.value.split('\n').length);
      void this.renderPreview(this.textarea.value);
    });

    this.textarea.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229 || this.imeGuard.isComposing) return;
      if (e.key === 'Backspace' && this.textarea.value === '') {
        e.preventDefault();
        e.stopPropagation();
        const pos = this.getPos();
        this.draftDirty = false;
        this.draftOwnerNode = null;
        this.editing = false;
        this.setReportedDraftDirty(false);
        if (typeof pos === 'number') {
          const pType = this.view.state.schema.nodes.paragraph;
          const tr = pType
            ? this.view.state.tr.replaceWith(pos, pos + this.node.nodeSize, pType.create())
            : this.view.state.tr.delete(pos, pos + this.node.nodeSize);
          tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(pos + 1, tr.doc.content.size))));
          this.view.dispatch(tr);
          this.view.focus();
        }
        return;
      }
      const noMods = !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
      const selStart = this.textarea.selectionStart;
      const selEnd = this.textarea.selectionEnd;
      if (
        noMods &&
        e.key === 'ArrowUp' &&
        selStart === selEnd &&
        !this.textarea.value.slice(0, selStart).includes('\n')
      ) {
        const pos = this.getPos();
        if (typeof pos === 'number') {
          e.preventDefault();
          e.stopPropagation();
          this.commitDraft();
          if (escapeBlockBoundary(this.view, pos, 'before', 'arrow', true)) {
            this.exitEditMode(false);
          }
        }
        return;
      }
      if (
        noMods &&
        e.key === 'ArrowDown' &&
        selStart === selEnd &&
        !this.textarea.value.slice(selEnd).includes('\n')
      ) {
        const pos = this.getPos();
        if (typeof pos === 'number') {
          e.preventDefault();
          e.stopPropagation();
          this.commitDraft();
          this.exitEditMode(false);
          escapeBlockBoundary(this.view, pos, 'after', 'arrow', true);
        }
        return;
      }
      if ((e.key === 'Enter' && (e.metaKey || e.ctrlKey)) || e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.commitDraft();
        this.exitEditMode(true);
      }
    });

    this.textarea.addEventListener('blur', () => {
      if (this.destroyed) return;
      this.imeGuard.runWhenSettled(() => {
        this.commitDraft();
        this.exitEditMode(false);
      });
    });

    this.unregisterDraft = draftRegistry.register(() => {
      this.commitDraft();
    });

    void this.renderPreview(initialVal);
    if (!initialVal.trim()) {
      // Newly inserted empty math block opens ready for typing
      queueMicrotask(() => {
        if (!this.destroyed && this.dom.isConnected && !this.node.attrs.value) {
          const sel = this.view.state.selection;
          const pos = this.getPos();
          if (sel instanceof NodeSelection && sel.from === pos) {
            this.enterEditMode();
          }
        }
      });
    }
  }

  private setReportedDraftDirty(dirty: boolean): void {
    if (this.reportedDraftDirty === dirty) return;
    this.reportedDraftDirty = dirty;
    this.onDraftDirtyChange?.(this.draftToken, dirty);
  }

  private async renderPreview(tex: string): Promise<void> {
    if (this.lastRenderedTex === tex) return;
    this.lastRenderedTex = tex;
    const seq = ++this.renderSeq;
    this.dom.setAttribute('data-latex', tex);
    if (!tex.trim()) {
      this.previewDiv.innerHTML = '';
      const empty = document.createElement('span');
      empty.className = 'typeveil-math-empty-hint';
      empty.textContent = '点击输入 LaTeX 公式 ($$)';
      this.previewDiv.appendChild(empty);
      return;
    }
    const res = await renderLatexSafe(tex, true);
    if (this.destroyed || seq !== this.renderSeq) return;
    if (res.ok && res.html) {
      this.previewDiv.innerHTML = res.html;
    } else {
      this.previewDiv.textContent = tex;
    }
  }

  private enterEditMode(): void {
    if (this.destroyed || this.editing) return;
    this.editing = true;
    this.draftDirty = false;
    this.textarea.value = String(this.node.attrs.value || '');
    this.textarea.rows = Math.max(2, this.textarea.value.split('\n').length);
    this.editorWrap.hidden = false;
    this.dom.classList.add('editing');
    this.textarea.focus();
  }

  private commitDraft(): void {
    if (this.destroyed || !this.draftDirty) return;
    const nextVal = this.textarea.value;
    const owner = this.draftOwnerNode;
    this.draftDirty = false;
    this.draftOwnerNode = null;
    const pos = this.getPos();
    if (typeof pos === 'number' && owner) {
      const liveNode = this.view.state.doc.nodeAt(pos);
      if (liveNode === owner && nextVal !== String(owner.attrs.value || '')) {
        const tr = this.view.state.tr.setNodeMarkup(pos, undefined, {
          ...owner.attrs,
          value: nextVal,
        });
        this.updating = true;
        try {
          this.view.dispatch(tr);
          this.node = this.view.state.doc.nodeAt(pos) ?? this.node;
        } finally {
          this.updating = false;
        }
      }
    }
    this.setReportedDraftDirty(false);
  }

  private exitEditMode(moveCursorBelow: boolean): void {
    if (!this.editing) return;
    this.editing = false;
    this.setReportedDraftDirty(false);
    this.editorWrap.hidden = true;
    this.dom.classList.remove('editing');
    void this.renderPreview(String(this.node.attrs.value || ''));

    if (moveCursorBelow && !this.destroyed) {
      const pos = this.getPos();
      if (typeof pos === 'number') {
        escapeBlockBoundary(this.view, pos, 'after', 'exit', true);
      } else {
        this.view.focus();
      }
    }
  }

  selectNode(): void {
    this.enterEditMode();
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type) return false;
    const isExternalChange = !this.updating && node !== this.node;
    this.node = node;
    const val = String(node.attrs.value || '');
    if (isExternalChange) {
      this.draftDirty = false;
      this.draftOwnerNode = null;
      this.setReportedDraftDirty(false);
      if (this.textarea.value !== val) {
        this.textarea.value = val;
      }
    }
    void this.renderPreview(val);
    return true;
  }

  stopEvent(e: Event): boolean {
    if (!this.editing) return false;
    if (e instanceof KeyboardEvent && (e.metaKey || e.ctrlKey)) {
      if (['s', 'S', '/', 'p', 'P', 'f', 'F', 'w', 'W'].includes(e.key)) return false;
    }
    return true;
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.renderSeq++;
    this.setReportedDraftDirty(false);
    this.unregisterDraft?.();
    this.unregisterDraft = null;
  }
}

export function createMathViewPlugins(
  imeGuard: ImeAndInputGuard,
  draftRegistry: MathDraftRegistry,
  onDraftDirtyChange?: (token: symbol, dirty: boolean) => void,
) {
  const inlineView = $view(
    mathInlineSchema.node,
    () => (node, view, getPos) =>
      new MathInlineNodeView(node, view, getPos, imeGuard, draftRegistry, onDraftDirtyChange),
  );
  const blockView = $view(
    mathBlockSchema.node,
    () => (node, view, getPos) =>
      new MathBlockNodeView(node, view, getPos, imeGuard, draftRegistry, onDraftDirtyChange),
  );
  const mathPrevHeadPlugin = $prose(
    () =>
      new Plugin<number>({
        key: mathPrevHeadKey,
        state: {
          init: (_, state) => state.selection.head,
          apply: (tr, prev, oldState) =>
            tr.selectionSet ? tr.mapping.map(oldState.selection.head) : prev,
        },
      }),
  );
  return [inlineView, blockView, mathPrevHeadPlugin] as const;
}
