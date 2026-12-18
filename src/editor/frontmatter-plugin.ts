import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView as ProseEditorView, NodeView } from '@milkdown/kit/prose/view';
import { $nodeSchema, $remark, $view } from '@milkdown/kit/utils';
import { isMacPlatform } from '../bridge/tauri-api';
import { escapeBlockBoundary } from './block-escape';
import type { ImeAndInputGuard } from './ime-guard';
import {
  extractLeadingFrontMatter,
  formatLeadingFrontMatter,
  hasBareYamlFenceLine,
} from './markdown-utils';
import type { MathDraftRegistry } from './math-plugin';

interface RemarkProcessorRuntime {
  parser?: (doc: string, file?: unknown) => { type: string; children?: unknown[] };
  data: () => Record<string, unknown>;
}

/**
 * Masks the leading YAML lines in `doc` with equal-length ASCII spaces while preserving every `\r` and `\n`,
 * so `remarkParse` ignores the leading blank lines AND all body AST UTF-16 offsets stay 1:1 aligned with
 * the original `file.value` (preventing `remarkMarker` from reading shifted characters).
 */
function maskLeadingFrontMatterLines(doc: string, lineCount: number): string {
  let seenLines = 0;
  let cutIdx = 0;
  while (cutIdx < doc.length && seenLines < lineCount) {
    const ch = doc.charCodeAt(cutIdx);
    cutIdx++;
    if (ch === 10) {
      seenLines++;
    } else if (ch === 13) {
      if (cutIdx < doc.length && doc.charCodeAt(cutIdx) === 10) {
        cutIdx++;
      }
      seenLines++;
    }
  }
  let masked = '';
  for (let i = 0; i < cutIdx; i++) {
    const ch = doc.charCodeAt(i);
    masked += ch === 10 || ch === 13 ? doc[i] : ' ';
  }
  return masked + doc.slice(cutIdx);
}

/**
 * Zero-dependency remark plugin for YAML Front Matter:
 * - Masks leading `---\n...\n---` with equal-length whitespace before micromark parses the body,
 *   preserving exact raw YAML text and 1:1 UTF-16 offsets for `remarkMarker`.
 * - Registers a `toMarkdownExtensions` handler for `{ type: 'yaml', value }` so round-trip serialization
 *   emits clean verbatim `---\n...\n---` without escaping.
 */
function remarkFrontmatter(this: unknown) {
  const self = this as RemarkProcessorRuntime;
  const prevParser = self.parser;
  if (typeof prevParser === 'function') {
    self.parser = function (doc: string, file?: unknown) {
      const fm = extractLeadingFrontMatter(doc);
      if (!fm) {
        return prevParser.call(this, doc, file);
      }
      const maskedDoc = maskLeadingFrontMatterLines(doc, fm.lineCount);
      const tree = prevParser.call(this, maskedDoc, file);
      const children = Array.isArray(tree.children) ? tree.children : [];
      tree.children = [{ type: 'yaml', value: fm.value }, ...children];
      return tree;
    };
  }

  const data = self.data();
  const toMd =
    (data.toMarkdownExtensions as Array<Record<string, unknown>> | undefined) ??
    ((data.toMarkdownExtensions = []) as Array<Record<string, unknown>>);
  toMd.push({
    handlers: {
      yaml(node: { value?: string }) {
        return formatLeadingFrontMatter(String(node.value ?? ''));
      },
    },
  });
}

export const remarkFrontmatterPlugin = $remark('remarkFrontmatter', () => remarkFrontmatter);

export const frontmatterSchema = $nodeSchema('frontmatter', () => ({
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
      tag: 'pre[data-frontmatter]',
      getAttrs: (dom) => ({
        value: dom instanceof HTMLElement ? dom.getAttribute('data-yaml') || '' : '',
      }),
    },
  ],
  toDOM: (node) => [
    'pre',
    {
      'data-frontmatter': 'true',
      'data-yaml': String(node.attrs.value || ''),
      class: 'typeveil-frontmatter',
    },
    String(node.attrs.value || ''),
  ],
  parseMarkdown: {
    match: (node) => node.type === 'yaml',
    runner: (state, node, type) => {
      state.addNode(type, { value: String((node as { value?: string }).value ?? '') });
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'frontmatter',
    runner: (state, node) => {
      state.addNode('yaml', undefined, String(node.attrs.value ?? ''));
    },
  },
}));

class FrontmatterNodeView implements NodeView {
  dom: HTMLDivElement;
  private textarea: HTMLTextAreaElement;
  private hintEl: HTMLSpanElement;
  private readonly defaultHintText: string;
  private node: ProseNode;
  private view: ProseEditorView;
  private getPos: () => number | undefined;
  private imeGuard: ImeAndInputGuard;
  private unregisterDraft: (() => void) | null = null;
  private onDraftDirtyChange?: (token: symbol, dirty: boolean) => void;
  private readonly draftToken = Symbol('frontmatterDraft');
  private reportedDraftDirty = false;
  private draftDirty = false;
  private draftOwnerNode: ProseNode | null = null;
  private updating = false;
  private destroyed = false;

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

    const initialVal = String(node.attrs.value ?? '');

    this.dom = document.createElement('div');
    this.dom.className = 'typeveil-frontmatter';
    this.dom.setAttribute('data-frontmatter', 'true');
    this.dom.setAttribute('data-testid', 'frontmatter-block');

    const header = document.createElement('div');
    header.className = 'typeveil-frontmatter-header';

    const label = document.createElement('span');
    label.className = 'typeveil-frontmatter-label';
    label.textContent = 'YAML Front Matter';

    const hint = document.createElement('span');
    hint.className = 'typeveil-frontmatter-hint';
    this.defaultHintText = `${isMacPlatform() ? '⌘' : 'Ctrl'}+Enter 跳至正文`;
    hint.textContent = this.defaultHintText;
    this.hintEl = hint;

    header.append(label, hint);

    this.textarea = document.createElement('textarea');
    this.textarea.className = 'typeveil-frontmatter-textarea';
    this.textarea.setAttribute('data-testid', 'frontmatter-textarea');
    this.textarea.setAttribute('aria-label', 'YAML Front Matter');
    this.textarea.placeholder = 'title: 文档标题\ntags: [Markdown]';
    this.textarea.spellcheck = false;
    this.textarea.value = initialVal;
    this.syncTextareaRows();

    this.textarea.addEventListener('input', () => {
      const invalidFence = hasBareYamlFenceLine(this.textarea.value);
      this.syncValidationHint(invalidFence);
      const modified = invalidFence || this.textarea.value !== String(this.node.attrs.value ?? '');
      if (modified && !this.draftDirty) {
        this.draftDirty = true;
        this.draftOwnerNode = this.node;
      } else if (!modified && this.draftDirty) {
        this.draftDirty = false;
        this.draftOwnerNode = null;
      }
      this.setReportedDraftDirty(modified);
      this.syncTextareaRows();
    });

    this.textarea.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229 || this.imeGuard.isComposing) return;
      if (e.key === 'Backspace' && this.textarea.value === '') {
        e.preventDefault();
        e.stopPropagation();
        const pos = this.getPos();
        this.draftDirty = false;
        this.draftOwnerNode = null;
        this.setReportedDraftDirty(false);
        if (typeof pos === 'number') {
          const pType = this.view.state.schema.nodes.paragraph;
          const isSole = this.view.state.doc.childCount === 1;
          const tr =
            isSole && pType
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
        e.key === 'ArrowDown' &&
        selStart === selEnd &&
        !this.textarea.value.slice(selEnd).includes('\n')
      ) {
        const pos = this.getPos();
        if (typeof pos === 'number') {
          e.preventDefault();
          e.stopPropagation();
          if (!this.commitDraft()) return;
          escapeBlockBoundary(this.view, pos, 'after', 'arrow', true);
        }
        return;
      }

      if ((e.key === 'Enter' && (e.metaKey || e.ctrlKey)) || e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!this.commitDraft()) return;
        const pos = this.getPos();
        if (typeof pos === 'number') {
          escapeBlockBoundary(this.view, pos, 'after', 'exit', true);
        } else {
          this.view.focus();
        }
      }
    });

    this.textarea.addEventListener('focus', () => {
      this.dom.classList.add('editing');
    });

    this.textarea.addEventListener('blur', () => {
      this.dom.classList.remove('editing');
      if (this.destroyed) return;
      this.imeGuard.runWhenSettled(() => {
        this.commitDraft();
      });
    });

    this.dom.append(header, this.textarea);

    this.unregisterDraft = draftRegistry.register(() => {
      this.commitDraft();
    });
  }

  private syncTextareaRows(): void {
    const lineCount = this.textarea.value ? this.textarea.value.split('\n').length : 1;
    this.textarea.rows = Math.max(2, Math.min(24, lineCount));
  }

  private syncValidationHint(invalid: boolean): void {
    if (invalid) {
      this.textarea.setAttribute('aria-invalid', 'true');
      this.hintEl.textContent = '含顶格 --- 或 ... 会截断 YAML，请缩进后保存';
    } else {
      this.textarea.removeAttribute('aria-invalid');
      this.hintEl.textContent = this.defaultHintText;
    }
  }

  private setReportedDraftDirty(dirty: boolean): void {
    if (this.reportedDraftDirty === dirty) return;
    this.reportedDraftDirty = dirty;
    this.onDraftDirtyChange?.(this.draftToken, dirty);
  }

  private commitDraft(): boolean {
    if (this.destroyed) {
      this.setReportedDraftDirty(false);
      return true;
    }
    const nextVal = this.textarea.value;
    if (hasBareYamlFenceLine(nextVal)) {
      this.syncValidationHint(true);
      this.draftDirty = true;
      if (!this.draftOwnerNode) {
        this.draftOwnerNode = this.node;
      }
      this.setReportedDraftDirty(true);
      return false;
    }
    this.syncValidationHint(false);
    if (!this.draftDirty) {
      this.setReportedDraftDirty(false);
      return true;
    }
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
        try {
          this.view.dispatch(tr);
          this.node = this.view.state.doc.nodeAt(pos) ?? this.node;
        } finally {
          this.updating = false;
        }
      }
    }
    this.setReportedDraftDirty(false);
    return true;
  }

  selectNode(): void {
    if (!this.destroyed) {
      this.dom.classList.add('editing');
      this.textarea.focus();
    }
  }

  deselectNode(): void {
    this.dom.classList.remove('editing');
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type) return false;
    const isExternalChange = !this.updating && node !== this.node;
    this.node = node;
    const val = String(node.attrs.value ?? '');
    if (isExternalChange) {
      this.draftDirty = false;
      this.draftOwnerNode = null;
      this.setReportedDraftDirty(false);
      if (this.textarea.value !== val) {
        this.textarea.value = val;
        this.syncTextareaRows();
      }
      this.syncValidationHint(hasBareYamlFenceLine(val));
    }
    return true;
  }

  stopEvent(e: Event): boolean {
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
    this.setReportedDraftDirty(false);
    this.unregisterDraft?.();
    this.unregisterDraft = null;
  }
}

export function createFrontmatterViewPlugin(
  imeGuard: ImeAndInputGuard,
  draftRegistry: MathDraftRegistry,
  onDraftDirtyChange?: (token: symbol, dirty: boolean) => void,
) {
  return $view(
    frontmatterSchema.node,
    () => (node, view, getPos) =>
      new FrontmatterNodeView(node, view, getPos, imeGuard, draftRegistry, onDraftDirtyChange),
  );
}
