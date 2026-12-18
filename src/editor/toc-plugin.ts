import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import type { EditorView as ProseEditorView, NodeView } from '@milkdown/kit/prose/view';
import { $nodeSchema, $prose, $remark, $view } from '@milkdown/kit/utils';
import { sanitizeRawHtml } from './html-sanitizer';
import { buildUniqueHeadingIds } from './markdown-utils';

export interface InlineTocHeading {
  index: number;
  level: number;
  text: string;
  id: string;
}

interface RemarkProcessorRuntime {
  data: () => Record<string, unknown>;
}

interface MdastNodeLike {
  type: string;
  value?: string;
  children?: MdastNodeLike[];
}

const STANDALONE_TOC_RE = /^\s*\[toc\]\s*$/i;

/**
 * Zero-dependency remark plugin for Typora-style `[TOC]` inline Table of Contents blocks:
 * - Transforms any standalone top-level paragraph whose sole text is `[TOC]` (case-insensitive)
 *   into `{ type: 'toc_block' }`, leaving links like `[TOC](https://...)` untouched.
 * - Serializes `{ type: 'toc_block' }` back to literal `[TOC]` without backslash escaping.
 */
function remarkTocBlock(this: unknown) {
  const self = this as RemarkProcessorRuntime;
  const data = self.data();
  const toMd =
    (data.toMarkdownExtensions as Array<Record<string, unknown>> | undefined) ??
    ((data.toMarkdownExtensions = []) as Array<Record<string, unknown>>);
  toMd.push({
    handlers: {
      toc_block() {
        return '[TOC]';
      },
    },
  });

  return (tree: unknown) => {
    const root = tree as MdastNodeLike | null | undefined;
    if (!root || !Array.isArray(root.children)) return;
    for (let i = 0; i < root.children.length; i++) {
      const child = root.children[i];
      if (
        child.type === 'paragraph' &&
        Array.isArray(child.children) &&
        child.children.length === 1 &&
        child.children[0].type === 'text' &&
        typeof child.children[0].value === 'string' &&
        STANDALONE_TOC_RE.test(child.children[0].value)
      ) {
        root.children[i] = { type: 'toc_block' };
      }
    }
  };
}

export const remarkTocBlockPlugin = $remark('remarkTocBlock', () => remarkTocBlock);

export const tocBlockSchema = $nodeSchema('toc_block', () => ({
  group: 'block',
  atom: true,
  selectable: true,
  defining: true,
  isolating: true,
  marks: '',
  parseDOM: [
    {
      tag: 'nav[data-toc-block]',
    },
  ],
  toDOM: () => [
    'nav',
    {
      'data-toc-block': 'true',
      class: 'typeveil-toc-block',
      'aria-label': '目录',
    },
    '[TOC]',
  ],
  parseMarkdown: {
    match: (node) => node.type === 'toc_block',
    runner: (state, _node, type) => {
      state.addNode(type);
    },
  },
  toMarkdown: {
    match: (node) => node.type.name === 'toc_block',
    runner: (state) => {
      state.addNode('toc_block');
    },
  },
}));

function extractVisibleTextFromDomNode(domNode: Node, parts: string[]): void {
  if (domNode.nodeType === 3) {
    parts.push(domNode.nodeValue ?? '');
    return;
  }
  if (domNode.nodeType !== 1) return;
  const el = domNode as Element;
  if (el.tagName === 'IMG') {
    const alt = el.getAttribute('alt') ?? '';
    if (alt) parts.push(alt);
    return;
  }
  if (el.tagName === 'BR') {
    parts.push(' ');
    return;
  }
  for (let child = el.firstChild; child; child = child.nextSibling) {
    extractVisibleTextFromDomNode(child, parts);
  }
}

/**
 * Extracts normalized plain text for a ProseMirror heading node, including inline atoms
 * (`math_inline` -> TeX value, `image` -> alt, `hardbreak` -> space, rendered `html` -> sanitized visible text).
 */
export function extractProseHeadingText(node: ProseNode): string {
  const parts: string[] = [];
  node.forEach((child) => {
    if (child.isText) {
      parts.push(child.text ?? '');
    } else if (child.type.name === 'math_inline') {
      parts.push(String(child.attrs.value ?? ''));
    } else if (child.type.name === 'image') {
      parts.push(String(child.attrs.alt ?? ''));
    } else if (child.type.name === 'hardbreak') {
      parts.push(' ');
    } else if (child.type.name === 'html' && typeof document !== 'undefined') {
      const sanitized = sanitizeRawHtml(String(child.attrs.value ?? ''), document, null);
      if (sanitized.kind === 'render') {
        for (let ch = sanitized.fragment.firstChild; ch; ch = ch.nextSibling) {
          extractVisibleTextFromDomNode(ch, parts);
        }
      }
    }
  });
  return parts.join('').replace(/\s+/g, ' ').trim();
}

export function collectHeadingsFromProseDoc(doc: ProseNode): InlineTocHeading[] {
  const raw: Array<{ level: number; text: string }> = [];
  doc.forEach((node) => {
    if (node.type.name === 'heading') {
      const text = extractProseHeadingText(node);
      if (text) {
        raw.push({
          level: Math.max(1, Math.min(6, Number(node.attrs.level) || 1)),
          text,
        });
      }
    }
  });
  const ids = buildUniqueHeadingIds(raw.map((h) => h.text));
  return raw.map((h, idx) => ({
    index: idx,
    level: h.level,
    text: h.text,
    id: ids[idx],
  }));
}

function headingSignature(headings: ReadonlyArray<InlineTocHeading>): string {
  return headings.map((h) => `${h.level}:${h.id}:${h.text}`).join('\n');
}

export class InlineTocRegistry {
  private headings: InlineTocHeading[] = [];
  private lastSig = '';
  private listeners = new Set<(headings: InlineTocHeading[]) => void>();

  getHeadings(): InlineTocHeading[] {
    return this.headings;
  }

  updateFromDoc(doc: ProseNode): void {
    const next = collectHeadingsFromProseDoc(doc);
    const sig = headingSignature(next);
    if (sig === this.lastSig) return;
    this.lastSig = sig;
    this.headings = next;
    for (const listener of Array.from(this.listeners)) {
      listener(next);
    }
  }

  subscribe(listener: (headings: InlineTocHeading[]) => void): () => void {
    this.listeners.add(listener);
    listener(this.headings);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clear(): void {
    this.listeners.clear();
    this.headings = [];
    this.lastSig = '';
  }
}

export function buildStaticTocNavElement(
  doc: Document,
  headings: ReadonlyArray<InlineTocHeading>,
  onClickHeading?: (heading: InlineTocHeading) => void,
): HTMLElement {
  const nav = doc.createElement('nav');
  nav.className = 'typeveil-toc-block';
  nav.setAttribute('data-toc-block', 'true');
  nav.setAttribute('aria-label', '目录');

  const title = doc.createElement('div');
  title.className = 'typeveil-toc-title';
  title.textContent = '目录';
  nav.appendChild(title);

  if (headings.length === 0) {
    const empty = doc.createElement('div');
    empty.className = 'typeveil-toc-empty';
    empty.textContent = '暂无标题目录';
    nav.appendChild(empty);
    return nav;
  }

  const minLevel = Math.min(...headings.map((h) => h.level));
  const ul = doc.createElement('ul');
  ul.className = 'typeveil-toc-list';

  for (const h of headings) {
    const li = doc.createElement('li');
    li.className = 'typeveil-toc-item';
    li.setAttribute('data-toc-depth', String(Math.max(0, h.level - minLevel)));

    const a = doc.createElement('a');
    a.className = 'typeveil-toc-link';
    a.href = `#${encodeURIComponent(h.id)}`;
    a.textContent = h.text;
    if (onClickHeading) {
      a.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      a.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        onClickHeading(h);
      });
    }
    li.appendChild(a);
    ul.appendChild(li);
  }

  nav.appendChild(ul);
  return nav;
}

class TocBlockNodeView implements NodeView {
  dom: HTMLElement;
  private bodyEl: HTMLDivElement;
  private unsubscribe: (() => void) | null = null;
  private onJumpHeading: (headingIndex: number) => void;

  constructor(registry: InlineTocRegistry, onJumpHeading: (headingIndex: number) => void) {
    this.onJumpHeading = onJumpHeading;
    this.dom = document.createElement('nav');
    this.dom.className = 'typeveil-toc-block';
    this.dom.contentEditable = 'false';
    this.dom.setAttribute('data-toc-block', 'true');
    this.dom.setAttribute('data-testid', 'inline-toc-block');
    this.dom.setAttribute('aria-label', '目录');

    this.bodyEl = document.createElement('div');
    this.dom.appendChild(this.bodyEl);

    this.unsubscribe = registry.subscribe((headings) => {
      this.renderHeadings(headings);
    });
  }

  private renderHeadings(headings: InlineTocHeading[]): void {
    const rendered = buildStaticTocNavElement(document, headings, (h) => {
      this.onJumpHeading(h.index);
    });
    this.bodyEl.replaceChildren(...Array.from(rendered.childNodes));
  }

  selectNode(): void {
    this.dom.classList.add('ProseMirror-selectednode');
  }

  deselectNode(): void {
    this.dom.classList.remove('ProseMirror-selectednode');
  }

  stopEvent(e: Event): boolean {
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest('a.typeveil-toc-link')) {
      return e.type === 'mousedown' || e.type === 'click';
    }
    return false;
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }
}

const tocSyncPluginKey = new PluginKey('typeveilInlineTocSync');

export function createTocViewPlugins(
  registry: InlineTocRegistry,
  onJumpHeading: (headingIndex: number) => void,
) {
  const tocViewPlugin = $view(
    tocBlockSchema.node,
    () => () => new TocBlockNodeView(registry, onJumpHeading),
  );

  const tocSyncPlugin = $prose(
    () =>
      new Plugin({
        key: tocSyncPluginKey,
        view: (initialView: ProseEditorView) => {
          registry.updateFromDoc(initialView.state.doc);
          return {
            update: (view, prevState) => {
              if (!view.state.doc.eq(prevState.doc)) {
                registry.updateFromDoc(view.state.doc);
              }
            },
          };
        },
      }),
  );

  return [tocViewPlugin, tocSyncPlugin] as const;
}
