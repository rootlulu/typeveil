import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { NodeSelection, Selection, TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView as ProseEditorView } from '@milkdown/kit/prose/view';

const NON_TEXT_EXIT_BLOCKS = new Set([
  'code_block',
  'math_block',
  'table',
  'hr',
  'frontmatter',
  'toc_block',
]);

/**
 * Returns the first valid body position in `doc`: strictly after a leading `frontmatter` block
 * (YAML Front Matter must always remain child 0), or `0` otherwise.
 */
export function getBodyStartPos(doc: ProseNode): number {
  return doc.firstChild?.type.name === 'frontmatter' ? doc.firstChild.nodeSize : 0;
}

function isSingleHtmlBlockParagraph(
  node: { type: { name: string }; childCount: number; firstChild: { type: { name: string } } | null } | null,
): boolean {
  return Boolean(
    node &&
      node.type.name === 'paragraph' &&
      node.childCount === 1 &&
      node.firstChild?.type.name === 'html',
  );
}

/**
 * Walks outward from `blockStart` while at index 0 of each enclosing container (e.g. blockquote/list_item).
 */
export function resolveOuterBeforePos(doc: ProseNode, blockStart: number): number {
  const $start = doc.resolve(blockStart);
  let outer = blockStart;
  for (let d = $start.depth; d >= 1; d--) {
    if ($start.index(d) === 0) {
      outer = $start.before(d);
    } else {
      break;
    }
  }
  return outer;
}

/**
 * Walks outward from `blockEnd` while at the trailing end of each enclosing container (e.g. blockquote/list_item).
 */
export function resolveOuterAfterPos(doc: ProseNode, blockEnd: number): number {
  const $end = doc.resolve(blockEnd);
  let outer = blockEnd;
  for (let d = $end.depth; d >= 1; d--) {
    if ($end.indexAfter(d) === $end.node(d).childCount) {
      outer = $end.after(d);
    } else {
      break;
    }
  }
  return outer;
}

function resolveArrowBlockNodeSelection(doc: ProseNode, sel: Selection): NodeSelection | null {
  if (sel instanceof NodeSelection) {
    if (
      sel.node.type.name === 'code_block' ||
      sel.node.type.name === 'math_block' ||
      sel.node.type.name === 'frontmatter'
    ) {
      return sel;
    }
    return null;
  }
  if (sel.$from.parent.type.name === 'code_block' && sel.$from.depth >= 1) {
    const cbPos = sel.$from.before(sel.$from.depth);
    return NodeSelection.create(doc, cbPos);
  }
  return null;
}

/**
 * Unified block boundary escape for code blocks, Mermaid diagrams, math blocks, HTML blocks, and tables:
 * - Handles nested containers (blockquote / list_item) via doc-level outward resolution and schema-safe insertion.
 * - Prevents cursor loss at doc start/end, reverse Selection.near bounce, and infinite NodeSelection re-entry loops.
 * - Dispatches NodeSelection into adjacent/cross-container code_block/math_block without stealing focus from their NodeView.
 */
export function escapeBlockBoundary(
  view: ProseEditorView,
  pos: number,
  dir: 'before' | 'after',
  mode: 'arrow' | 'exit',
  insertIfMissing = true,
): boolean {
  const { state } = view;
  const { doc } = state;
  if (pos < 0 || pos > doc.content.size) return false;

  const targetNode = doc.nodeAt(pos);
  if (!targetNode) return false;

  let blockStart = pos;
  let blockEnd = pos + targetNode.nodeSize;

  // Inline atom inside a paragraph: single-child `<p>[html]</p>` acts as a block; multi-child stays inline.
  if (targetNode.isInline) {
    const $inlinePos = doc.resolve(pos);
    if (
      $inlinePos.depth >= 1 &&
      $inlinePos.parent.type.name === 'paragraph' &&
      $inlinePos.parent.childCount === 1
    ) {
      blockStart = $inlinePos.before($inlinePos.depth);
      blockEnd = $inlinePos.after($inlinePos.depth);
    } else {
      const target = dir === 'before' ? pos : Math.min(pos + targetNode.nodeSize, doc.content.size);
      view.dispatch(state.tr.setSelection(TextSelection.create(doc, target)).scrollIntoView());
      view.focus();
      return true;
    }
  }

  const outerBeforePos = resolveOuterBeforePos(doc, blockStart);
  const outerAfterPos = resolveOuterAfterPos(doc, blockEnd);
  const bodyStartPos = getBodyStartPos(doc);

  const findInsertablePos = (preferred: number, fallback: number): number | null => {
    const pType = state.schema.nodes.paragraph;
    if (!pType) return null;
    const candidates: number[] = [preferred];
    if (fallback !== preferred) candidates.push(fallback);
    const $fb = doc.resolve(fallback);
    for (let d = $fb.depth; d >= 1; d--) {
      const ancPos = dir === 'before' ? $fb.before(d) : $fb.after(d);
      if (!candidates.includes(ancPos)) candidates.push(ancPos);
    }
    for (const cand of candidates) {
      // Never insert any block before a leading YAML Front Matter node.
      if (cand < bodyStartPos || cand > doc.content.size) continue;
      const $cand = doc.resolve(cand);
      if ($cand.parent.canReplaceWith($cand.index(), $cand.index(), pType)) {
        return cand;
      }
    }
    return null;
  };

  const insertParagraphAt = (preferred: number, fallback: number): boolean => {
    const pType = state.schema.nodes.paragraph;
    if (!pType) return false;
    const validPos = findInsertablePos(preferred, fallback);
    if (validPos === null) return false;
    const tr = state.tr.insert(validPos, pType.create());
    const caretPos = Math.min(validPos + 1, tr.doc.content.size);
    tr.setSelection(TextSelection.near(tr.doc.resolve(caretPos), 1));
    view.dispatch(tr.scrollIntoView());
    view.focus();
    return true;
  };

  const applyResolvedSelection = (nearSel: Selection): boolean => {
    if (mode === 'arrow') {
      const blockSel = resolveArrowBlockNodeSelection(doc, nearSel);
      if (blockSel) {
        view.dispatch(state.tr.setSelection(blockSel).scrollIntoView());
        // Preserve focus set by target NodeView.selectNode() (e.g. CM6 .cm-content or math <textarea>).
        if (!view.dom.contains(document.activeElement)) {
          view.focus();
        }
        return true;
      }
    }
    view.dispatch(state.tr.setSelection(nearSel).scrollIntoView());
    view.focus();
    return true;
  };

  if (dir === 'before') {
    // YAML Front Matter must stay child 0: never insert a paragraph above it.
    if (targetNode.type.name === 'frontmatter') {
      return false;
    }

    if (outerBeforePos <= bodyStartPos) {
      return insertIfMissing ? insertParagraphAt(bodyStartPos, Math.max(bodyStartPos, blockStart)) : false;
    }

    const nearSel = Selection.near(doc.resolve(outerBeforePos), -1);
    // One-sided guard: reject self-stay or forward bounce past blockStart.
    if (nearSel.from >= blockStart) {
      return mode === 'exit' && insertIfMissing
        ? insertParagraphAt(outerBeforePos, blockStart)
        : false;
    }
    return applyResolvedSelection(nearSel);
  }

  // dir === 'after'
  if (outerAfterPos >= doc.content.size) {
    return insertIfMissing ? insertParagraphAt(outerAfterPos, blockEnd) : false;
  }

  if (mode === 'exit' && insertIfMissing) {
    const nextNode = doc.resolve(outerAfterPos).nodeAfter;
    if (nextNode && (NON_TEXT_EXIT_BLOCKS.has(nextNode.type.name) || isSingleHtmlBlockParagraph(nextNode))) {
      return insertParagraphAt(outerAfterPos, blockEnd);
    }
  }

  const nearSel = Selection.near(doc.resolve(outerAfterPos), 1);
  // One-sided guard: reject self-stay or backward bounce into/before blockEnd.
  if (nearSel.to <= blockEnd) {
    return insertIfMissing ? insertParagraphAt(outerAfterPos, blockEnd) : false;
  }
  return applyResolvedSelection(nearSel);
}
