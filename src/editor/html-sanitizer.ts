import { normalizeSafeRelativeAssetSegments, resolveMdAssetUrl } from '../bridge/tauri-api';

const HTML_NS = 'http://www.w3.org/1999/xhtml';

export const HTML_SANITIZER_MAX_DEPTH = 32;
export const HTML_SANITIZER_MAX_NODES = 25_000;

const DROP_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'base',
  'link',
  'meta',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'svg',
  'math',
  'template',
  'noscript',
  'audio',
  'video',
  'source',
  'track',
  'canvas',
  'dialog',
  'portal',
  'slot',
]);

const ALLOWED_TAGS = new Set([
  // Table structure
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'colgroup',
  'col',
  // Block & structure
  'div',
  'p',
  'section',
  'article',
  'blockquote',
  'pre',
  'hr',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'details',
  'summary',
  'figure',
  'figcaption',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'center',
  // Inline & void
  'span',
  'a',
  'code',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'small',
  'sub',
  'sup',
  'kbd',
  'abbr',
  'q',
  'time',
  'wbr',
  'br',
  'img',
]);

const BLOCK_LEVEL_TAGS = new Set([
  'table',
  'div',
  'p',
  'section',
  'article',
  'blockquote',
  'pre',
  'hr',
  'ul',
  'ol',
  'dl',
  'details',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'center',
]);

const VOID_RENDER_TAGS = new Set(['br', 'hr', 'img', 'wbr']);

const TABLE_INTERNAL_TAGS = new Set([
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'colgroup',
  'col',
]);

const SINGLE_TAG_RE = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)(?:\s[^<>]*)?(\/?)>$/;
const ASCII_CTRL_RE = /[\u0000-\u001f\u007f]/;
const SAFE_DATA_IMAGE_RE =
  /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_DIM_RE = /^\d+(?:\.\d+)?%?$/;
const HTML_SANITIZER_MAX_RAW_LENGTH = 256 * 1024;
const HTML_SANITIZER_MAX_PX_DIM = 10_000;

function isSafeHtmlDim(raw: string): boolean {
  if (!SAFE_DIM_RE.test(raw)) return false;
  const isPercent = raw.endsWith('%');
  const num = Number.parseFloat(isPercent ? raw.slice(0, -1) : raw);
  if (!Number.isFinite(num) || num < 0) return false;
  return isPercent ? num <= 100 : num <= HTML_SANITIZER_MAX_PX_DIM;
}
const SAFE_ALIGN_VALUES = new Set(['left', 'center', 'right', 'justify']);
const SAFE_VALIGN_VALUES = new Set(['top', 'middle', 'bottom', 'baseline']);
const SAFE_SCOPE_VALUES = new Set(['row', 'col', 'rowgroup', 'colgroup']);
const SAFE_DIR_VALUES = new Set(['ltr', 'rtl', 'auto']);

export type SanitizedHtmlKind = 'render' | 'fragment' | 'truncated';
export type HtmlTruncationReason = 'size' | 'depth' | 'nodes';

export interface SanitizedHtmlResult {
  kind: SanitizedHtmlKind;
  isBlock: boolean;
  fragment: DocumentFragment;
  nodeCount: number;
  badgeLabel: string;
  truncationReason?: HtmlTruncationReason;
}

/**
 * Positive allowlist check for anchor `href`.
 * Rejects control characters, protocol-relative URLs (`//`), and any non-allowlisted scheme.
 */
export function sanitizeHtmlHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || ASCII_CTRL_RE.test(trimmed)) return null;
  if (trimmed.startsWith('//')) return null;
  if (trimmed.startsWith('#')) return trimmed;
  const schemeMatch = trimmed.match(/^(https?:\/\/|mailto:)/i);
  if (schemeMatch) {
    // Normalize only the scheme prefix to lowercase while preserving path/query casing.
    return `${schemeMatch[1].toLowerCase()}${trimmed.slice(schemeMatch[1].length)}`;
  }
  return null;
}

/**
 * Positive allowlist check for image `src`.
 * Must run BEFORE `resolveMdAssetUrl` because `resolveMdAssetUrl` passes through `data:` / `blob:` verbatim.
 */
export function sanitizeHtmlImageSrc(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || ASCII_CTRL_RE.test(trimmed)) return null;
  if (trimmed.startsWith('//')) return null;
  const httpMatch = trimmed.match(/^(https?:\/\/)/i);
  if (httpMatch) {
    return `${httpMatch[1].toLowerCase()}${trimmed.slice(httpMatch[1].length)}`;
  }
  if (SAFE_DATA_IMAGE_RE.test(trimmed)) {
    const commaIdx = trimmed.indexOf(',');
    // Lowercase only the `data:image/...;base64` header; never alter Base64 payload casing.
    return `${trimmed.slice(0, commaIdx).toLowerCase()}${trimmed.slice(commaIdx)}`;
  }
  // Reject any other explicit scheme (`javascript:`, `blob:`, `file:`, `data:image/svg+xml`, etc.).
  if (trimmed.includes(':')) return null;
  // Safe document-relative asset path (decoded per-segment; blocks `..`, `%2e%2e`, `%2f`, `\`, `\0`).
  if (!normalizeSafeRelativeAssetSegments(trimmed)) {
    return null;
  }
  return trimmed;
}

function makeBadgeLabel(rawHtml: string): string {
  const compact = rawHtml.trim().replace(/\s+/g, ' ');
  if (!compact) return '<html />';
  if (compact.startsWith('<!--')) {
    return compact.length > 36 ? `${compact.slice(0, 33)}… -->` : compact;
  }
  return compact.length > 44 ? `${compact.slice(0, 41)}…` : compact;
}

function copySafeAttributes(
  srcEl: Element,
  dstEl: HTMLElement,
  tag: string,
  docToken: string | null,
): void {
  const title = srcEl.getAttribute('title');
  if (title !== null) dstEl.setAttribute('title', title);

  const dir = srcEl.getAttribute('dir')?.trim().toLowerCase();
  if (dir && SAFE_DIR_VALUES.has(dir)) dstEl.setAttribute('dir', dir);

  const lang = srcEl.getAttribute('lang')?.trim();
  if (lang && /^[a-zA-Z0-9-]{1,32}$/.test(lang)) dstEl.setAttribute('lang', lang);

  if (tag === 'td' || tag === 'th') {
    // Preserve `rowspan="0"` (valid HTML5: span remaining rows in section).
    const rowspan = srcEl.getAttribute('rowspan')?.trim();
    if (rowspan && /^\d+$/.test(rowspan)) dstEl.setAttribute('rowspan', rowspan);

    const colspan = srcEl.getAttribute('colspan')?.trim();
    if (colspan && /^[1-9]\d*$/.test(colspan)) dstEl.setAttribute('colspan', colspan);

    const align = srcEl.getAttribute('align')?.trim().toLowerCase();
    if (align && SAFE_ALIGN_VALUES.has(align)) dstEl.setAttribute('align', align);

    const valign = srcEl.getAttribute('valign')?.trim().toLowerCase();
    if (valign && SAFE_VALIGN_VALUES.has(valign)) dstEl.setAttribute('valign', valign);

    const scope = srcEl.getAttribute('scope')?.trim().toLowerCase();
    if (scope && SAFE_SCOPE_VALUES.has(scope)) dstEl.setAttribute('scope', scope);

    const width = srcEl.getAttribute('width')?.trim();
    if (width && isSafeHtmlDim(width)) dstEl.setAttribute('width', width);

    const height = srcEl.getAttribute('height')?.trim();
    if (height && isSafeHtmlDim(height)) dstEl.setAttribute('height', height);
    return;
  }

  if (tag === 'table') {
    const width = srcEl.getAttribute('width')?.trim();
    if (width && isSafeHtmlDim(width)) dstEl.setAttribute('width', width);

    const height = srcEl.getAttribute('height')?.trim();
    if (height && isSafeHtmlDim(height)) dstEl.setAttribute('height', height);

    const align = srcEl.getAttribute('align')?.trim().toLowerCase();
    if (align && (align === 'left' || align === 'center' || align === 'right')) {
      dstEl.setAttribute('align', align);
    }
    return;
  }

  if (tag === 'col' || tag === 'colgroup') {
    const span = srcEl.getAttribute('span')?.trim();
    if (span && /^[1-9]\d*$/.test(span)) dstEl.setAttribute('span', span);

    const width = srcEl.getAttribute('width')?.trim();
    if (width && isSafeHtmlDim(width)) dstEl.setAttribute('width', width);
    return;
  }

  if (tag === 'ol') {
    const start = srcEl.getAttribute('start')?.trim();
    if (start && /^-?\d+$/.test(start)) dstEl.setAttribute('start', start);
    if (srcEl.hasAttribute('reversed')) dstEl.setAttribute('reversed', '');
    return;
  }

  if (tag === 'details') {
    if (srcEl.hasAttribute('open')) dstEl.setAttribute('open', '');
    return;
  }

  if (tag === 'a') {
    const rawHref = srcEl.getAttribute('href');
    if (rawHref !== null) {
      const safeHref = sanitizeHtmlHref(rawHref);
      if (safeHref) {
        dstEl.setAttribute('href', safeHref);
        dstEl.setAttribute('rel', 'noopener noreferrer');
      }
    }
    return;
  }

  if (tag === 'img') {
    const alt = srcEl.getAttribute('alt');
    if (alt !== null) dstEl.setAttribute('alt', alt);

    const width = srcEl.getAttribute('width')?.trim();
    if (width && isSafeHtmlDim(width)) dstEl.setAttribute('width', width);

    const height = srcEl.getAttribute('height')?.trim();
    if (height && isSafeHtmlDim(height)) dstEl.setAttribute('height', height);

    const rawSrc = srcEl.getAttribute('src');
    if (rawSrc !== null) {
      const approved = sanitizeHtmlImageSrc(rawSrc);
      if (approved) {
        dstEl.setAttribute('data-raw-src', approved);
        dstEl.setAttribute('src', resolveMdAssetUrl(approved, docToken));
      }
    }
  }
}

/**
 * Parses and rebuilds raw Markdown HTML into a clean allowlisted DocumentFragment.
 * Uses an inert `<template>` element so scripts never execute and nodes are recreated from scratch
 * in the HTML namespace (never moving raw parsed nodes directly into the live document).
 */
export function sanitizeRawHtml(
  rawHtml: string,
  doc: Document,
  docToken: string | null,
  limits?: { maxDepth?: number; maxNodes?: number },
): SanitizedHtmlResult {
  const maxDepth = limits?.maxDepth ?? HTML_SANITIZER_MAX_DEPTH;
  const maxNodes = limits?.maxNodes ?? HTML_SANITIZER_MAX_NODES;
  const emptyFragment = doc.createDocumentFragment();
  if (rawHtml.length > HTML_SANITIZER_MAX_RAW_LENGTH) {
    return {
      kind: 'truncated',
      isBlock: true,
      fragment: emptyFragment,
      nodeCount: 0,
      badgeLabel: makeBadgeLabel(rawHtml.slice(0, 128)),
      truncationReason: 'size',
    };
  }
  const trimmed = rawHtml.trim();
  const badgeLabel = makeBadgeLabel(rawHtml);

  if (!trimmed) {
    return { kind: 'fragment', isBlock: false, fragment: emptyFragment, nodeCount: 0, badgeLabel };
  }

  // Standalone non-void opening/closing tag (e.g. remark splits `<kbd>Ctrl</kbd>` into `<kbd>`, `Ctrl`, `</kbd>`).
  const singleMatch = trimmed.match(SINGLE_TAG_RE);
  if (singleMatch) {
    const isClosing = singleMatch[1] === '/';
    const tagLower = singleMatch[2].toLowerCase();
    if (isClosing || !VOID_RENDER_TAGS.has(tagLower)) {
      return { kind: 'fragment', isBlock: false, fragment: emptyFragment, nodeCount: 0, badgeLabel };
    }
  }

  // Parse inside an inert `<template>` document fragment.
  const tpl = doc.createElement('template');
  tpl.innerHTML = rawHtml;

  // Reject orphaned table-internal fragments (`<tr>...</tr>`, `<td>...</td>`, etc.) at top level;
  // do not silently synthesize an enclosing `<table>`.
  for (const child of Array.from(tpl.content.childNodes)) {
    if (child.nodeType === 1) {
      const tag = (child as Element).localName.toLowerCase();
      if (TABLE_INTERNAL_TAGS.has(tag)) {
        return { kind: 'fragment', isBlock: false, fragment: emptyFragment, nodeCount: 0, badgeLabel };
      }
    }
  }

  const out = doc.createDocumentFragment();
  let nodeCount = 0;
  let truncationReason: HtmlTruncationReason | undefined;
  let hasBlock = false;
  let hasRenderableContent = false;

  const visitChildren = (sourceParent: Node, targetParent: Node, depth: number): void => {
    if (truncationReason) return;
    if (depth > maxDepth) {
      truncationReason = 'depth';
      return;
    }

    for (const child of Array.from(sourceParent.childNodes)) {
      if (truncationReason) return;

      if (child.nodeType === 3) {
        const text = child.nodeValue ?? '';
        if (!text) continue;
        nodeCount++;
        if (nodeCount > maxNodes) {
          truncationReason = 'nodes';
          return;
        }
        if (text.trim().length > 0) {
          hasRenderableContent = true;
        }
        targetParent.appendChild(doc.createTextNode(text));
        continue;
      }

      if (child.nodeType !== 1) {
        // Ignore comments, processing instructions, etc.
        continue;
      }

      const el = child as Element;
      if (el.namespaceURI && el.namespaceURI !== HTML_NS) {
        continue;
      }

      const tag = el.localName.toLowerCase();
      if (DROP_SUBTREE_TAGS.has(tag)) {
        continue;
      }

      if (!ALLOWED_TAGS.has(tag)) {
        // Unknown benign wrapper: unwrap safe children without retaining the tag itself.
        visitChildren(el, targetParent, depth + 1);
        continue;
      }

      nodeCount++;
      if (nodeCount > maxNodes) {
        truncationReason = 'nodes';
        return;
      }

      const cleanEl = doc.createElement(tag);
      copySafeAttributes(el, cleanEl, tag, docToken);

      if (BLOCK_LEVEL_TAGS.has(tag)) {
        hasBlock = true;
      }
      if (VOID_RENDER_TAGS.has(tag)) {
        // `<img src="javascript:...">` without an approved `src` or `alt` is not meaningfully renderable.
        if (tag !== 'img' || cleanEl.hasAttribute('src') || cleanEl.hasAttribute('alt')) {
          hasRenderableContent = true;
        }
      }

      visitChildren(el, cleanEl, depth + 1);
      if (truncationReason) return;

      // Skip empty `<img>` whose `src` was rejected and has no `alt`.
      if (tag === 'img' && !cleanEl.hasAttribute('src') && !cleanEl.hasAttribute('alt')) {
        continue;
      }

      targetParent.appendChild(cleanEl);
    }
  };

  visitChildren(tpl.content, out, 0);

  if (truncationReason) {
    return {
      kind: 'truncated',
      isBlock: true,
      fragment: doc.createDocumentFragment(),
      nodeCount,
      badgeLabel,
      truncationReason,
    };
  }

  if (!hasRenderableContent) {
    return {
      kind: 'fragment',
      isBlock: false,
      fragment: doc.createDocumentFragment(),
      nodeCount: 0,
      badgeLabel,
    };
  }

  return {
    kind: 'render',
    isBlock: hasBlock,
    fragment: out,
    nodeCount,
    badgeLabel,
  };
}

const EXPORT_SPLITTABLE_ANCESTORS = new Set([
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'strong',
  'em',
  'b',
  'i',
  'u',
  's',
  'del',
  'ins',
  'mark',
  'a',
  'span',
  'small',
  'sub',
  'sup',
  'kbd',
  'abbr',
  'q',
  'time',
  'code',
]);

function hasVisibleExportContent(container: Element, ignoreNode?: Node): boolean {
  for (const child of Array.from(container.childNodes)) {
    if (child === ignoreNode) continue;
    if (child.nodeType === 1) return true;
    if (child.nodeType === 3 && (child.nodeValue ?? '').trim().length > 0) return true;
  }
  return false;
}

function pruneEmptySplittableAncestors(startParent: Element | null, root: HTMLElement): void {
  let cur = startParent;
  while (cur && cur !== root) {
    const tag = cur.tagName.toLowerCase();
    if (!EXPORT_SPLITTABLE_ANCESTORS.has(tag)) break;
    if (hasVisibleExportContent(cur)) break;
    const nextParent = cur.parentElement;
    cur.remove();
    cur = nextParent;
  }
}

/**
 * Unwraps `[data-typeveil-html-node]` wrappers inside a detached export DOM clone into valid HTML5:
 * - Strips toolbars, lazy source editors, ProseMirror sentinel nodes, and fragment/truncated badges.
 * - Splits phrasing/textblock ancestors (`p`, `h1`–`h6`, `strong`, `em`, `a`, ...) around block HTML
 *   stopping cleanly at the nearest flow container (`root`, `li`, `blockquote`, `td`, `th`, ...).
 * - Deduplicates cloned `id` attributes and moves live sibling nodes so multi-block paragraphs stay intact.
 */
export function unwrapHtmlNodesForExport(root: HTMLElement): void {
  root
    .querySelectorAll(
      '.typeveil-html-toolbar, .typeveil-html-editor, img.ProseMirror-separator, br.ProseMirror-trailingBreak',
    )
    .forEach((el) => el.remove());

  const htmlNodes = Array.from(root.querySelectorAll<HTMLElement>('[data-typeveil-html-node]'));
  for (const htmlNode of htmlNodes) {
    if (!root.contains(htmlNode)) continue;

    const kind = htmlNode.getAttribute('data-html-kind');
    if (kind !== 'render') {
      const parent = htmlNode.parentElement;
      htmlNode.remove();
      pruneEmptySplittableAncestors(parent, root);
      continue;
    }

    const preview = htmlNode.querySelector<HTMLElement>('[data-typeveil-html-preview]');
    if (!preview) {
      const parent = htmlNode.parentElement;
      htmlNode.remove();
      pruneEmptySplittableAncestors(parent, root);
      continue;
    }

    const display = htmlNode.getAttribute('data-html-display');
    if (display === 'block') {
      // Split BEFORE unwrapping `htmlNode` so block boundaries stay exact across nested phrasing/headings.
      while (
        htmlNode.parentElement &&
        htmlNode.parentElement !== root &&
        EXPORT_SPLITTABLE_ANCESTORS.has(htmlNode.parentElement.tagName.toLowerCase())
      ) {
        const parent = htmlNode.parentElement;
        const grandparent = parent.parentNode;
        if (!grandparent) break;

        const rightClone = parent.cloneNode(false) as HTMLElement;
        while (htmlNode.nextSibling) {
          rightClone.appendChild(htmlNode.nextSibling);
        }

        const keepLeft = hasVisibleExportContent(parent, htmlNode);
        const keepRight = hasVisibleExportContent(rightClone);

        if (keepLeft && rightClone.hasAttribute('id')) {
          rightClone.removeAttribute('id');
        }

        const insertAfterParent = parent.nextSibling;
        grandparent.insertBefore(htmlNode, insertAfterParent);
        if (keepRight) {
          grandparent.insertBefore(rightClone, htmlNode.nextSibling);
        }
        if (!keepLeft) {
          parent.remove();
        }
      }
    }

    htmlNode.replaceWith(...Array.from(preview.childNodes));
  }
}
