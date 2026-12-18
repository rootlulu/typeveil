import { remarkStringifyOptionsCtx } from '@milkdown/kit/core';
import {
  codeBlockSchema,
  commonmark,
  createCodeBlockInputRule,
  headingSchema,
  hrSchema,
  insertHrInputRule,
  linkSchema,
  listItemKeymap,
  paragraphSchema,
  remarkPreserveEmptyLinePlugin,
  strongInputRule,
  strongSchema,
} from '@milkdown/kit/preset/commonmark';
import {
  extendListItemSchemaForTask,
  gfm,
  remarkGFMPlugin,
  strikethroughInputRule,
  strikethroughSchema,
  tableCellSchema,
  tableHeaderSchema,
  tableKeymap,
} from '@milkdown/kit/preset/gfm';
import { joinTextblockForward } from '@milkdown/kit/prose/commands';
import { InputRule } from '@milkdown/kit/prose/inputrules';
import { Fragment, type Mark, type MarkType, type Node as ProseNode } from '@milkdown/kit/prose/model';
import { liftListItem, sinkListItem } from '@milkdown/kit/prose/schema-list';
import {
  type EditorState,
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type Transaction,
} from '@milkdown/kit/prose/state';
import { addRowAfter, CellSelection, isInTable, selectedRect, TableMap } from '@milkdown/kit/prose/tables';
import { canJoin, ReplaceStep } from '@milkdown/kit/prose/transform';
import type { EditorView as ProseEditorView } from '@milkdown/kit/prose/view';
import { $inputRule, $remark } from '@milkdown/kit/utils';
import type { Ctx, MilkdownPlugin } from '@milkdown/kit/ctx';
import { sanitizeEditableLinkHref } from './link-popover';

export const ESCAPABLE_INLINE_MARKS = new Set([
  'inlineCode',
  'strong',
  'emphasis',
  'strike_through',
  'link',
]);

const EOL_ESCAPE_MARKS = new Set(['strong', 'emphasis', 'strike_through']);
const LIST_NODE_NAMES = new Set(['bullet_list', 'ordered_list']);

// ============================================================================
// Section A: Pure ProseMirror Editing Commands & Ergonomic Plugins
// ============================================================================

export function isPureTextParagraphAtEnd(state: EditorState): boolean {
  const { $from, empty } = state.selection;
  if (!empty || $from.depth !== 1 || $from.parent.type.name !== 'paragraph') {
    return false;
  }
  const parent = $from.parent;
  if ($from.parentOffset !== parent.content.size) return false;
  if (parent.childCount !== 1) return false;
  const onlyChild = parent.firstChild;
  return Boolean(onlyChild && onlyChild.isText && onlyChild.marks.length === 0);
}

function isPureEmptyListItem(li: ProseNode): boolean {
  return (
    li.type.name === 'list_item' &&
    li.childCount === 1 &&
    li.firstChild?.type.name === 'paragraph' &&
    li.firstChild.content.size === 0
  );
}

/**
 * Locally joins two adjacent same-type lists (`bullet_list + bullet_list` or `ordered_list + ordered_list`)
 * at an exact boundary produced by a deletion, keeping left list attrs (`order`).
 */
export function joinAdjacentListsAt(tr: Transaction, boundaryPos: number): boolean {
  if (boundaryPos <= 0 || boundaryPos >= tr.doc.content.size) return false;
  const $pos = tr.doc.resolve(boundaryPos);
  const before = $pos.nodeBefore;
  const after = $pos.nodeAfter;
  if (!before || !after) return false;
  if (before.type !== after.type || !LIST_NODE_NAMES.has(before.type.name)) {
    return false;
  }
  if (!canJoin(tr.doc, boundaryPos)) return false;
  tr.join(boundaryPos);
  return true;
}

/**
 * Typora-aligned list item Backspace at start of first paragraph:
 * 1. Preceding sibling is empty -> delete empty preceding sibling so current item moves onto its slot.
 * 2. First nested item under an empty parent paragraph -> promote into parent item.
 * 3. Pure empty MIDDLE list item (`1. a / 2. | / 3. c`) -> delete empty item cleanly (no list split!).
 * 4. Otherwise (first item, last item, non-empty item) -> lift one level via `liftListItem`.
 */
export function handleListItemBackspace(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { $from, empty } = state.selection;
  if (!empty || $from.parentOffset !== 0) return false;
  if ($from.parent.type.name !== 'paragraph' || $from.depth < 3) return false;

  const liDepth = $from.depth - 1;
  const li = $from.node(liDepth);
  if (li.type.name !== 'list_item' || $from.index(liDepth) !== 0) return false;

  const listDepth = liDepth - 1;
  const list = $from.node(listDepth);
  const indexInList = $from.index(listDepth);

  // 1. Preceding sibling item is empty (`5.\n6. |text`): remove empty `5.` so `|text` moves onto `5.`.
  if (indexInList > 0) {
    const prevLi = list.child(indexInList - 1);
    if (prevLi.type === li.type && isPureEmptyListItem(prevLi)) {
      if (dispatch) {
        const prevEnd = $from.before(liDepth);
        const prevStart = prevEnd - prevLi.nodeSize;
        dispatch(state.tr.delete(prevStart, prevEnd).scrollIntoView());
      }
      return true;
    }
  }

  // 2. First item of a nested list under a parent item with an empty first paragraph (`5.\n  ○ |text`):
  // promote `|text` directly into `5. |text`, keeping extra child blocks and remaining nested siblings.
  if (indexInList === 0 && listDepth >= 2) {
    const parentLiDepth = listDepth - 1;
    const parentLi = $from.node(parentLiDepth);
    if (
      parentLi.type === li.type &&
      $from.index(parentLiDepth) === 1 &&
      parentLi.firstChild?.type.name === 'paragraph' &&
      parentLi.firstChild.content.size === 0
    ) {
      if (dispatch) {
        const replacement: ProseNode[] = [li.firstChild!];
        for (let i = 1; i < li.childCount; i++) {
          replacement.push(li.child(i));
        }
        if (list.childCount > 1) {
          replacement.push(list.copy(list.content.cut(li.nodeSize)));
        }
        const replaceFrom = $from.start(parentLiDepth);
        const replaceTo = $from.after(listDepth);
        const tr = state.tr.replaceWith(replaceFrom, replaceTo, replacement);
        tr.setSelection(TextSelection.create(tr.doc, replaceFrom + 1));
        dispatch(tr.scrollIntoView());
      }
      return true;
    }
  }

  // 3. Pure empty MIDDLE list item (`1. a / 2. | / 3. c`): delete empty item without splitting the list!
  if (
    indexInList > 0 &&
    indexInList < list.childCount - 1 &&
    isPureEmptyListItem(li)
  ) {
    if (dispatch) {
      const liStart = $from.before(liDepth);
      const liEnd = $from.after(liDepth);
      const tr = state.tr.delete(liStart, liEnd);
      const targetPos = Math.max(1, liStart - 1);
      tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(targetPos, tr.doc.content.size)), -1));
      dispatch(tr.scrollIntoView());
    }
    return true;
  }

  // 4. Typora behavior: Backspace at start of a list item lifts one level (nested -> outer list;
  // top-level -> normal paragraph) instead of swallowing into the previous list item as a 2nd paragraph.
  return liftListItem(li.type)(state, dispatch);
}

/**
 * Deletes an empty paragraph sandwiched between two same-type lists and joins them atomically
 * so Markdown never splits into `1. ...` + `1) ...`.
 */
export function handleListGapBackspaceAutoJoin(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.name !== 'paragraph' || $from.parent.content.size !== 0) {
    return false;
  }
  const parentDepth = $from.depth - 1;
  const parent = $from.node(parentDepth);
  const idx = $from.index(parentDepth);
  if (idx <= 0 || idx >= parent.childCount - 1) return false;

  const prevSibling = parent.child(idx - 1);
  const nextSibling = parent.child(idx + 1);
  if (prevSibling.type !== nextSibling.type || !LIST_NODE_NAMES.has(prevSibling.type.name)) {
    return false;
  }

  if (dispatch) {
    const pStart = $from.before($from.depth);
    const pEnd = $from.after($from.depth);
    const tr = state.tr.delete(pStart, pEnd);
    const boundary = tr.mapping.map(pStart);
    joinAdjacentListsAt(tr, boundary);
    const caretTarget = Math.max(1, Math.min(boundary - 1, tr.doc.content.size));
    tr.setSelection(TextSelection.near(tr.doc.resolve(caretTarget), -1));
    dispatch(tr.scrollIntoView());
  }
  return true;
}

/**
 * Typora-aligned forward `Delete` for lists & empty paragraphs before lists (L1–L3):
 * - L2: Pure empty list item -> delete current empty item and pull next sibling up cleanly.
 * - L1: End of non-empty list item's first paragraph with next sibling item -> join inline via `joinTextblockForward`.
 * - L3: Empty paragraph directly above a list -> delete empty paragraph & enter list item 1 (preserving marker)
 *       and auto-join if another same-type list sits directly above.
 */
export function handleSmartListDelete(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
  view?: ProseEditorView,
): boolean {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.name !== 'paragraph') return false;
  if ($from.parentOffset !== $from.parent.content.size) return false;

  // Inside a list_item's first paragraph
  if (
    $from.depth >= 3 &&
    $from.node($from.depth - 1).type.name === 'list_item' &&
    $from.index($from.depth - 1) === 0
  ) {
    const liDepth = $from.depth - 1;
    const li = $from.node(liDepth);
    const listDepth = liDepth - 1;
    const list = $from.node(listDepth);
    const indexInList = $from.index(listDepth);

    // L2: Pure empty list item -> delete current item, let next item pull up keeping its list identity
    if (isPureEmptyListItem(li)) {
      if (dispatch) {
        const liStart = $from.before(liDepth);
        const liEnd = $from.after(liDepth);
        if (list.childCount > 1) {
          const tr = state.tr.delete(liStart, liEnd);
          const hasNext = indexInList < list.childCount - 1;
          const anchorPos = hasNext
            ? Math.min(liStart + 2, tr.doc.content.size)
            : Math.max(1, liStart - 1);
          tr.setSelection(
            TextSelection.near(tr.doc.resolve(anchorPos), hasNext ? 1 : -1),
          );
          dispatch(tr.scrollIntoView());
        } else {
          // Sole empty item in list
          const listStart = $from.before(listDepth);
          const listEnd = $from.after(listDepth);
          const pType = state.schema.nodes.paragraph;
          const containerDepth = listDepth - 1;
          const container = $from.node(containerDepth);
          const hasNextInContainer = $from.index(containerDepth) < container.childCount - 1;
          if (hasNextInContainer && container.canReplace(
            $from.index(containerDepth),
            $from.index(containerDepth) + 1,
            Fragment.empty,
          )) {
            const tr = state.tr.delete(listStart, listEnd);
            const target = Math.min(listStart, tr.doc.content.size);
            tr.setSelection(TextSelection.near(tr.doc.resolve(target), 1));
            dispatch(tr.scrollIntoView());
          } else if (pType) {
            const tr = state.tr.replaceWith(listStart, listEnd, pType.create());
            tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(listStart + 1, tr.doc.content.size)), 1));
            dispatch(tr.scrollIntoView());
          }
        }
      }
      return true;
    }

    // L1: Non-empty first paragraph of a list item at end, with a following sibling list_item
    if (
      li.childCount === 1 &&
      indexInList < list.childCount - 1
    ) {
      return joinTextblockForward(state, dispatch, view);
    }
    return false;
  }

  // L3: Empty ordinary paragraph directly followed by a list -> delete empty paragraph & keep list marker!
  if ($from.parent.content.size === 0) {
    const parentDepth = $from.depth - 1;
    const parent = $from.node(parentDepth);
    const idx = $from.index(parentDepth);
    if (idx < parent.childCount - 1) {
      const nextSibling = parent.child(idx + 1);
      if (LIST_NODE_NAMES.has(nextSibling.type.name)) {
        if (dispatch) {
          const pStart = $from.before($from.depth);
          const pEnd = $from.after($from.depth);
          const tr = state.tr.delete(pStart, pEnd);
          const boundary = tr.mapping.map(pStart);
          const preJoinTarget = Math.min(boundary + 2, tr.doc.content.size);
          const stepBeforeJoin = tr.steps.length;
          joinAdjacentListsAt(tr, boundary);
          const mappedTarget = tr.mapping.slice(stepBeforeJoin).map(preJoinTarget, 1);
          tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(mappedTarget, tr.doc.content.size)), 1));
          dispatch(tr.scrollIntoView());
        }
        return true;
      }
    }
  }

  return false;
}

/**
 * E4: Empty list item + Enter -> lift one level (nested -> parent list, top-level -> normal paragraph)
 * whether the empty item is at the end or in the middle of a list.
 */
export function handleEmptyListItemEnter(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { $from, empty } = state.selection;
  if (!empty || $from.depth < 3 || $from.parent.type.name !== 'paragraph') return false;
  if ($from.parent.content.size !== 0) return false;
  const liDepth = $from.depth - 1;
  const li = $from.node(liDepth);
  if (!isPureEmptyListItem(li)) return false;
  return liftListItem(li.type)(state, dispatch);
}

/**
 * B1: Protects GFM tables against accidental whole-table deletion via Backspace / Delete:
 * - On `NodeSelection(table)`: moves caret into last cell (Backspace) or first cell (Delete) instead of deleting the table.
 * - On `TextSelection` at start of a paragraph directly after a table: moves caret into the end of the table's last cell.
 */
export function handleTableBoundaryDeleteGuard(
  dir: 'backward' | 'forward',
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { selection, doc } = state;

  // 1. NodeSelection on a table -> never delete whole table on Backspace/Delete; enter cell instead.
  if (selection instanceof NodeSelection && selection.node.type.name === 'table') {
    if (dispatch) {
      const tableNode = selection.node;
      const tableStart = selection.from + 1;
      const map = TableMap.get(tableNode);
      if (map.width > 0 && map.height > 0) {
        const cellRel =
          dir === 'backward'
            ? map.map[map.height * map.width - 1]
            : map.map[0];
        const cellAbs = tableStart + cellRel;
        const cellNode = doc.nodeAt(cellAbs);
        const targetPos =
          dir === 'backward' && cellNode
            ? Math.max(cellAbs + 1, cellAbs + cellNode.nodeSize - 2)
            : cellAbs + 1;
        const clamped = Math.max(0, Math.min(targetPos, doc.content.size));
        dispatch(
          state.tr
            .setSelection(TextSelection.near(doc.resolve(clamped), dir === 'backward' ? -1 : 1))
            .scrollIntoView(),
        );
      }
    }
    return true;
  }

  // 2. Collapsed caret at start of a block immediately following a table (Backspace)
  if (dir === 'backward' && selection.empty && !isInTable(state)) {
    const { $from } = selection;
    if ($from.parent.isTextblock && $from.parentOffset === 0) {
      const parentDepth = $from.depth - 1;
      const idx = $from.index(parentDepth);
      if (idx > 0) {
        const prevBlock = $from.node(parentDepth).child(idx - 1);
        if (prevBlock.type.name === 'table') {
          if (dispatch) {
            const tablePos = $from.before($from.depth) - prevBlock.nodeSize;
            const tableStart = tablePos + 1;
            const map = TableMap.get(prevBlock);
            if (map.width > 0 && map.height > 0) {
              const lastCellRel = map.map[map.height * map.width - 1];
              const lastCellAbs = tableStart + lastCellRel;
              const lastCellNode = doc.nodeAt(lastCellAbs);
              const targetPos = lastCellNode
                ? Math.max(lastCellAbs + 1, lastCellAbs + lastCellNode.nodeSize - 2)
                : lastCellAbs + 1;
              dispatch(
                state.tr
                  .setSelection(TextSelection.near(doc.resolve(Math.min(targetPos, doc.content.size)), -1))
                  .scrollIntoView(),
              );
            }
          }
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Shared single-transaction table row insertion targeting a specific column (col=0 for Mod+Enter/Tab, col=rect.left for Enter).
 */
export function insertTableRowAfterAndFocusColumn(
  state: EditorState,
  dispatch: ((tr: Transaction) => void) | undefined,
  preferredCol: number | 'first',
): boolean {
  if (!isInTable(state)) return false;
  let rect: ReturnType<typeof selectedRect>;
  try {
    rect = selectedRect(state);
  } catch {
    return false;
  }
  let capturedTr: Transaction | null = null;
  const ok = addRowAfter(state, (tr) => {
    capturedTr = tr;
  });
  if (!ok || !capturedTr) return false;
  if (!dispatch) return true;

  const tr: Transaction = capturedTr;
  const tablePos = rect.tableStart - 1;
  const tableNode = tr.doc.nodeAt(tablePos);
  if (tableNode) {
    const map = TableMap.get(tableNode);
    const newRow = rect.bottom;
    if (newRow < map.height && map.width > 0) {
      let targetCol = preferredCol === 'first' ? 0 : Math.max(0, Math.min(preferredCol, map.width - 1));
      if (preferredCol === 'first' && newRow > 0) {
        for (let c = 0; c < map.width; c++) {
          if (map.map[newRow * map.width + c] !== map.map[(newRow - 1) * map.width + c]) {
            targetCol = c;
            break;
          }
        }
      }
      const cellRelPos = map.map[newRow * map.width + targetCol];
      const cellContentPos = Math.min(rect.tableStart + cellRelPos + 1, tr.doc.content.size);
      tr.setSelection(TextSelection.near(tr.doc.resolve(cellContentPos), 1));
    }
  }
  dispatch(tr.scrollIntoView());
  return true;
}

/**
 * E3: Plain Enter inside a GFM table cell moves to the same column in the next row
 * (or appends a new row and focuses the same column when on the last row), never kicking out of the table.
 */
export function handleTableCellEnter(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  if (!isInTable(state)) return false;
  if (state.selection instanceof CellSelection) {
    // Consume plain Enter on multi-cell selections instead of exiting table.
    return true;
  }
  let rect: ReturnType<typeof selectedRect>;
  try {
    rect = selectedRect(state);
  } catch {
    return false;
  }
  const { map, tableStart, left, bottom } = rect;
  const currentCellRel = map.map[rect.top * map.width + left];

  // Find next row in same column that belongs to a distinct cell (handles rowspan gracefully).
  let nextRow = bottom;
  while (nextRow < map.height && map.map[nextRow * map.width + left] === currentCellRel) {
    nextRow++;
  }

  if (nextRow < map.height) {
    if (dispatch) {
      const targetCellRel = map.map[nextRow * map.width + left];
      const targetPos = Math.min(tableStart + targetCellRel + 1, state.doc.content.size);
      dispatch(
        state.tr
          .setSelection(TextSelection.near(state.doc.resolve(targetPos), 1))
          .scrollIntoView(),
      );
    }
    return true;
  }

  return insertTableRowAfterAndFocusColumn(state, dispatch, left);
}

/**
 * E1–E2: Stable Shift+Enter inserting `<br>` (hardbreak) in any inline-capable textblock
 * (paragraph, heading, blockquote, list item, table cell) without Milkdown's 2nd-press split-to-paragraph quirk
 * and strictly guarded against NodeSelection(table) / CellSelection / cross-block selections.
 */
export function handleStableShiftEnter(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { selection } = state;
  if (!(selection instanceof TextSelection)) {
    // Consume Shift+Enter on table NodeSelection / CellSelection so it never wipes the table.
    return selection instanceof NodeSelection && selection.node.type.name === 'table'
      ? true
      : selection instanceof CellSelection;
  }
  if (!selection.$from.sameParent(selection.$to)) {
    return isInTable(state);
  }
  const parent = selection.$from.parent;
  if (!parent.isTextblock || parent.type.spec.code) return false;
  const brType = state.schema.nodes.hardbreak;
  if (!brType || !parent.type.validContent(Fragment.from(brType.create()))) return false;

  if (dispatch) {
    dispatch(state.tr.replaceSelectionWith(brType.create(), false).scrollIntoView());
  }
  return true;
}

/**
 * B3: Clean Tab / Shift+Tab outside tables:
 * - Inside lists: `sinkListItem` / `liftListItem`, returning `true` even on item 0 so focus stays in editor and no spaces are inserted.
 * - Outside lists/tables (ordinary paragraphs): consume Tab cleanly without injecting rogue trailing spaces.
 */
export function handleSmartListOrParagraphTab(
  dir: 'indent' | 'outdent',
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { $from } = state.selection;
  const listItemType = state.schema.nodes.list_item;
  if (listItemType) {
    for (let d = $from.depth; d >= 1; d--) {
      if ($from.node(d).type === listItemType) {
        if (dir === 'indent') {
          sinkListItem(listItemType)(state, dispatch);
        } else {
          liftListItem(listItemType)(state, dispatch);
        }
        // Always consume Tab/Shift+Tab inside lists so item 0 never leaks trailing spaces or steals focus.
        return true;
      }
    }
  }
  if (dir === 'indent') {
    // Consume Tab in normal textblocks to avoid jumping focus out of the editor or polluting Markdown.
    return true;
  }
  return false;
}

/**
 * M9: Backspace immediately to the right of an inline math atom (`$x+y$|`) opens it at the end for editing
 * (reusing `mathPrevHeadKey` + `MathInlineNodeView.selectNode()`). Empty inline math deletes immediately.
 */
export function handleInlineMathBackspace(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock) return false;
  const before = $from.nodeBefore;
  if (!before || before.type.name !== 'math_inline') return false;
  const val = String(before.attrs.value ?? '');
  if (!val.trim()) return false; // Let default Backspace delete empty math_inline cleanly.
  if (dispatch) {
    const mathPos = $from.pos - before.nodeSize;
    dispatch(state.tr.setSelection(NodeSelection.create(state.doc, mathPos)).scrollIntoView());
  }
  return true;
}

export interface CaretLinkEdgeInfo {
  mark: Mark;
  /** True when caret sits at the natural right edge (`storedMarks === null`) of a non-inclusive link. */
  atNaturalRightEdge: boolean;
}

/**
 * M6: Unified link boundary resolver shared across `InlineLinkPopover`, `ArrowLeft`/`ArrowRight`,
 * and `insertOrEditLink` (`Cmd/Ctrl+K`) when `linkSchema` is `inclusive: false`.
 */
export function resolveCaretLinkEdge(
  state: EditorState,
  linkType: MarkType,
): CaretLinkEdgeInfo | null {
  const { selection, storedMarks } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if (!$from.parent.isTextblock) return null;

  const beforeLink = $from.nodeBefore?.isText
    ? $from.nodeBefore.marks.find((m) => m.type === linkType) ?? null
    : null;
  const afterLink = $from.nodeAfter?.isText
    ? $from.nodeAfter.marks.find((m) => m.type === linkType) ?? null
    : null;

  // 1. Explicit storedMarks always wins (`storedMarks = []` means explicitly escaped!).
  if (storedMarks !== null) {
    const storedLink = storedMarks.find((m) => m.type === linkType) ?? null;
    if (!storedLink) return null;
    return { mark: storedLink, atNaturalRightEdge: false };
  }

  // 2. Strictly inside a link (both sides share same link, or inside a text node with link).
  const posLink = $from.marks().find((m) => m.type === linkType) ?? null;
  if (posLink) {
    return { mark: posLink, atNaturalRightEdge: false };
  }

  // 3. Natural right boundary of a non-inclusive link: `nodeBefore` has link, `nodeAfter` does not carry same link.
  if (beforeLink && (!afterLink || !afterLink.eq(beforeLink))) {
    return { mark: beforeLink, atNaturalRightEdge: true };
  }

  return null;
}

const ghostMarkCleanupKey = new PluginKey('typeveilGhostMarkCleanup');

/**
 * M7: When a real text deletion empties the last character of an inline mark run (leaving neither
 * adjacent side carrying that mark), clears the orphaned mark from `storedMarks` so invisible bold/italic
 * never lingers after the user deletes the formatted text.
 */
export function createGhostStoredMarksCleanupPlugin(): Plugin {
  return new Plugin({
    key: ghostMarkCleanupKey,
    appendTransaction(transactions, oldState, newState) {
      if (transactions.some((tr) => tr.getMeta(ghostMarkCleanupKey))) return null;
      if (transactions.some((tr) => Boolean(tr.getMeta('history$')))) return null;
      if (!newState.selection.empty || !newState.selection.$from.parent.isTextblock) return null;

      // Only inspect pure intra-block deletion transactions that shrank the document.
      if (newState.doc.content.size >= oldState.doc.content.size) return null;
      let hadPureDeleteStep = false;
      const deletedMarks = new Set<MarkType>();
      for (const tr of transactions) {
        if (!tr.docChanged) continue;
        for (const step of tr.steps) {
          if (step instanceof ReplaceStep && step.slice.size === 0 && step.to > step.from) {
            hadPureDeleteStep = true;
            oldState.doc.nodesBetween(
              Math.max(0, Math.min(step.from, oldState.doc.content.size)),
              Math.max(0, Math.min(step.to, oldState.doc.content.size)),
              (node) => {
                if (node.isText) {
                  for (const m of node.marks) {
                    if (ESCAPABLE_INLINE_MARKS.has(m.type.name)) {
                      deletedMarks.add(m.type);
                    }
                  }
                }
              },
            );
          }
        }
      }
      if (!hadPureDeleteStep || deletedMarks.size === 0) return null;

      const currentMarks = newState.storedMarks ?? newState.selection.$from.marks();
      if (currentMarks.length === 0) return null;

      const { $from } = newState.selection;
      const beforeMarks = $from.nodeBefore?.isText ? $from.nodeBefore.marks : [];
      const afterMarks = $from.nodeAfter?.isText ? $from.nodeAfter.marks : [];

      const nextMarks = currentMarks.filter((m) => {
        if (!deletedMarks.has(m.type)) return true;
        // Keep if either adjacent side still carries this mark (user only deleted part of the run).
        if (m.isInSet(beforeMarks) || m.isInSet(afterMarks)) return true;
        return false;
      });

      if (nextMarks.length === currentMarks.length) return null;
      return newState.tr
        .setStoredMarks(nextMarks)
        .setMeta('addToHistory', false)
        .setMeta(ghostMarkCleanupKey, true);
    },
  });
}

const eolMarkEscapeKey = new PluginKey('typeveilEolMarkEscape');

function clearTrailingEolMarksIfAtEnd(view: ProseEditorView): boolean {
  const { state } = view;
  const { selection } = state;
  if (!selection.empty) return false;
  const { $from } = selection;
  if (!$from.parent.isTextblock || $from.parentOffset !== $from.parent.content.size) {
    return false;
  }
  const activeMarks = state.storedMarks ?? $from.marks();
  const hasEolMark = activeMarks.some((m) => EOL_ESCAPE_MARKS.has(m.type.name));
  if (!hasEolMark) return false;
  const nextMarks = activeMarks.filter((m) => !EOL_ESCAPE_MARKS.has(m.type.name));
  view.dispatch(state.tr.setStoredMarks(nextMarks).setMeta('addToHistory', false));
  return true;
}

/**
 * M5: Conservative end-of-line format escape while preserving `inclusive: true` for normal `Cmd+B` typing:
 * - Plain click strictly in the empty right margin past the last character of a formatted line end -> plain typing.
 * - `End` or macOS `Cmd+ArrowRight` landing at the logical end of a formatted line -> plain typing.
 */
export function createEndOfLineMarkEscapePlugin(): Plugin {
  return new Plugin({
    key: eolMarkEscapeKey,
    props: {
      handleClick(view, _pos, event) {
        if (event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) {
          return false;
        }
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (target?.closest('a[href], .typeveil-codeblock, .typeveil-math-inline, .typeveil-math-block, .typeveil-html-node')) {
          return false;
        }
        const { selection } = view.state;
        if (!selection.empty) return false;
        const { $from } = selection;
        if (!$from.parent.isTextblock || $from.parentOffset !== $from.parent.content.size) {
          return false;
        }
        const activeMarks = view.state.storedMarks ?? $from.marks();
        if (!activeMarks.some((m) => EOL_ESCAPE_MARKS.has(m.type.name))) return false;

        try {
          const endCoords = view.coordsAtPos($from.pos);
          const sameVisualLine =
            event.clientY >= endCoords.top - 4 && event.clientY <= endCoords.bottom + 4;
          // Require click strictly beyond the trailing syntax/text right edge (+6px buffer).
          if (sameVisualLine && event.clientX > endCoords.right + 6) {
            clearTrailingEolMarksIfAtEnd(view);
          }
        } catch {
          // Ignore transient layout lookup issues.
        }
        return false;
      },
      handleDOMEvents: {
        keyup(view, event) {
          if (event.isComposing || event.shiftKey) return false;
          const isEndKey = event.key === 'End' && !event.metaKey && !event.ctrlKey && !event.altKey;
          const isMacLineEnd =
            event.key === 'ArrowRight' && event.metaKey && !event.ctrlKey && !event.altKey;
          if (isEndKey || isMacLineEnd) {
            clearTrailingEolMarksIfAtEnd(view);
          }
          return false;
        },
      },
    },
  });
}

// ============================================================================
// Section B: Milkdown Preset Overrides, InputRules & Lossless Round-Trip
// ============================================================================

function hasCodeOrLinkMark(state: EditorState, pos: number): boolean {
  const $pos = state.doc.resolve(pos);
  if ($pos.parent.type.spec.code) return true;
  const marks = state.storedMarks ?? $pos.marks();
  return marks.some((m) => Boolean(m.type.spec.code) || m.type.name === 'link');
}

function rangeHasForbiddenMark(state: EditorState, from: number, to: number): boolean {
  let forbidden = false;
  state.doc.nodesBetween(from, to, (node) => {
    if (node.isInline && !node.isText) {
      forbidden = true;
      return false;
    }
    if (node.isText && node.marks.some((m) => Boolean(m.type.spec.code) || m.type.name === 'link')) {
      forbidden = true;
      return false;
    }
    return true;
  });
  return forbidden;
}

function isInsideUrlContext(state: EditorState, matchStart: number): boolean {
  const $start = state.doc.resolve(matchStart);
  const blockStart = $start.start();
  const textBefore = state.doc.textBetween(blockStart, matchStart, '\ufffc');
  return /(?:https?|mailto|ftp):\/\/\S*$/i.test(textBefore);
}

function applyInlineDelimiterMarkRule(
  state: EditorState,
  match: RegExpMatchArray,
  start: number,
  end: number,
  openLen: number,
  inner: string,
  mark: Mark,
): Transaction | null {
  const fullMatch = match[0];
  if (start < 0 || start > end || end > state.doc.content.size) {
    return null;
  }
  const $start = state.doc.resolve(start);
  const $end = state.doc.resolve(end);
  if (!$start.sameParent($end)) {
    return null;
  }
  if (
    hasCodeOrLinkMark(state, start) ||
    hasCodeOrLinkMark(state, end) ||
    (start < end && rangeHasForbiddenMark(state, start, end))
  ) {
    return null;
  }

  const filterBase = (marks: readonly Mark[]) => marks.filter((m) => m.type !== mark.type);
  const docBaseMarks = filterBase(
    $start.nodeAfter?.isText ? $start.nodeAfter.marks : (state.storedMarks ?? $start.marks()),
  );
  const innerStart = start + openLen;
  const innerEnd = innerStart + inner.length;
  const expectedPrefixWithInner = fullMatch.slice(0, openLen + inner.length);

  // Case 1: Entire `open + inner` is already in `state.doc` (single-char typing, compositionend, or tail replace).
  if (
    innerEnd <= end &&
    state.doc.textBetween(start, innerEnd, '\ufffc', '\ufffc') === expectedPrefixWithInner
  ) {
    const tr = state.tr
      .delete(innerEnd, end)
      .delete(start, innerStart)
      .addMark(start, start + inner.length, mark)
      .setStoredMarks(docBaseMarks);
    return tr;
  }

  // Case 2a: Partial `inner` already in `state.doc` (e.g. `**bo` + `ld**` or `[**bold** l` + `abel](url)`).
  if (
    innerStart <= end &&
    end < innerEnd &&
    state.doc.textBetween(start, end, '\ufffc', '\ufffc') === fullMatch.slice(0, end - start)
  ) {
    const missingSuffix = inner.slice(end - innerStart);
    const tr = state.tr
      .insertText(missingSuffix, end, end)
      .delete(start, innerStart)
      .addMark(start, start + inner.length, mark)
      .setStoredMarks(docBaseMarks);
    return tr;
  }

  // Case 2b: Multi-character insert delivering the whole construct (or replacing a selection across delimiters).
  const insertBaseMarks = filterBase(state.storedMarks ?? $start.marks());
  const tr = state.tr
    .replaceWith(start, end, state.schema.text(inner, mark.addToSet(insertBaseMarks)))
    .setStoredMarks(insertBaseMarks);
  return tr;
}

/**
 * M3: Strict double-tilde strikethrough input rule (`~~text~~`), preventing single-tilde `约~10~20` misfires.
 */
export const strictStrikethroughInputRule = $inputRule((ctx) => {
  const strikeType = strikethroughSchema.type(ctx);
  return new InputRule(/(?<!~|\\)~~([^~\s](?:[^~\n]*[^~\s])?)~~$/, (state, match, start, end) => {
    const inner = match[1];
    if (!inner || inner.includes('\ufffc')) return null;
    return applyInlineDelimiterMarkRule(state, match, start, end, 2, inner, strikeType.create());
  });
});

/**
 * M2: Word-adjacent `**bold**` (allows `a**bold**b` & CJK/digit adjacency, excludes URLs & escapes)
 * + word-bounded `__bold__` (protects snake_case `a__b__c`).
 */
export const flexibleStrongStarInputRule = $inputRule((ctx) => {
  const strongType = strongSchema.type(ctx);
  return new InputRule(/(?<!\*|\\)\*\*([^*\s](?:[^*\n]*[^*\s])?)\*\*$/, (state, match, start, end) => {
    const inner = match[1];
    if (!inner || inner.includes('\ufffc')) return null;
    if (isInsideUrlContext(state, start)) return null;
    return applyInlineDelimiterMarkRule(
      state,
      match,
      start,
      end,
      2,
      inner,
      strongType.create({ marker: '*' }),
    );
  });
});

export const wordBoundedStrongUnderscoreInputRule = $inputRule((ctx) => {
  const strongType = strongSchema.type(ctx);
  return new InputRule(/(?<![\w:/\\])__([^_\s](?:[^_\n]*[^_\s])?)__$/, (state, match, start, end) => {
    const inner = match[1];
    if (!inner || inner.includes('\ufffc')) return null;
    if (isInsideUrlContext(state, start)) return null;
    const $end = state.doc.resolve(end);
    if ($end.parentOffset < $end.parent.content.size) {
      const charAfter = state.doc.textBetween(end, end + 1, '\ufffc', '\ufffc');
      if (/^[\w/]/.test(charAfter)) return null;
    }
    return applyInlineDelimiterMarkRule(
      state,
      match,
      start,
      end,
      2,
      inner,
      strongType.create({ marker: '_' }),
    );
  });
});

/**
 * M4: Live `[label](url)` Markdown link InputRule in Rich Mode:
 * - Excludes `![alt](src)` images, inlineCode, existing links, atom nodes (`\ufffc`), and unsafe schemes.
 * - Preserves inner marks on `[**bold** label](url)` and clears link mark after closing `)`.
 */
const COMMONMARK_ESCAPABLE_RE = /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/;

function parseBalancedLinkDestination(rawDest: string): string | null {
  let depth = 0;
  let out = '';
  for (let i = 0; i < rawDest.length; i++) {
    const ch = rawDest[i];
    if (ch === '\\') {
      if (i + 1 >= rawDest.length) {
        return null;
      }
      const next = rawDest[i + 1];
      if (COMMONMARK_ESCAPABLE_RE.test(next)) {
        out += next;
        i += 1;
      } else {
        out += ch;
      }
      continue;
    }
    if (ch === '(') {
      depth += 1;
      out += ch;
    } else if (ch === ')') {
      if (depth === 0) return null;
      depth -= 1;
      out += ch;
    } else {
      out += ch;
    }
  }
  return depth === 0 ? out : null;
}

export const liveLinkInputRule = $inputRule((ctx) => {
  const linkType = linkSchema.type(ctx);
  return new InputRule(
    /(?<!!|\\)\[([^\[\]\n]+)\]\(((?:(?!\]\()\S)+)\)$/,
    (state, match, start, end) => {
      const label = match[1];
      const rawHref = match[2];
      if (!label || !rawHref || label.includes('\ufffc') || rawHref.includes('\ufffc')) return null;
      const parsedHref = parseBalancedLinkDestination(rawHref);
      if (!parsedHref) return null;
      const safeHref = sanitizeEditableLinkHref(parsedHref);
      if (!safeHref) return null;
      return applyInlineDelimiterMarkRule(
        state,
        match,
        start,
        end,
        1,
        label,
        linkType.create({ href: safeHref }),
      );
    },
  );
});

/**
 * P1-3: Pure-text fenced code block input rule (```lang + Space/Enter), replacing Milkdown's
 * `createCodeBlockInputRule` which ignores inline marks and destroys inline-code ```` ```js ````.
 */
export const pureTextCodeBlockInputRule = $inputRule((ctx) => {
  const codeType = codeBlockSchema.type(ctx);
  return new InputRule(/^```([a-zA-Z0-9_+#.-]*)\s$/, (state, match, start, end) => {
    const $from = state.doc.resolve(start);
    if (
      $from.depth !== 1 ||
      $from.parentOffset !== 0 ||
      $from.parent.type.name !== 'paragraph' ||
      end !== $from.end() ||
      $from.parent.childCount !== 1
    ) {
      return null;
    }
    const onlyChild = $from.parent.firstChild;
    if (!onlyChild || !onlyChild.isText || onlyChild.marks.length > 0) return null;
    const blockStart = $from.before(1);
    const blockEnd = $from.after(1);
    const node = codeType.create({ language: match[1] || '' });
    const tr = state.tr.replaceWith(blockStart, blockEnd, node);
    tr.setSelection(NodeSelection.create(tr.doc, blockStart));
    return tr;
  });
});

/**
 * B2: Space-triggered HR (`--- `, `*** `, `___ `) strictly on pure unformatted top-level paragraphs,
 * replacing Milkdown's premature 3-hyphen `insertHrInputRule`.
 */
export const spaceHrInputRule = $inputRule((ctx) => {
  const hrType = hrSchema.type(ctx);
  const pType = paragraphSchema.type(ctx);
  return new InputRule(/^(?:-{3,}|\*{3,}|_{3,})\s$/, (state, _match, start, end) => {
    const $from = state.doc.resolve(start);
    if ($from.depth !== 1 || $from.parentOffset !== 0 || $from.parent.type.name !== 'paragraph') {
      return null;
    }
    if (end !== $from.end()) return null;
    if ($from.parent.childCount !== 1) return null;
    const onlyChild = $from.parent.firstChild;
    if (!onlyChild || !onlyChild.isText || onlyChild.marks.length > 0) return null;

    const blockStart = $from.before(1);
    const blockEnd = $from.after(1);
    const hrNode = hrType.create();
    const pNode = pType.create();
    const tr = state.tr.replaceWith(blockStart, blockEnd, [hrNode, pNode]);
    tr.setSelection(TextSelection.create(tr.doc, blockStart + hrNode.nodeSize + 1));
    return tr;
  });
});

interface MdastNodeLike {
  type: string;
  value?: string;
  children?: MdastNodeLike[];
}

const STANDALONE_REAL_BR_RE = /^<br>$/i;
const INLINE_BR_PARENTS = new Set([
  'paragraph',
  'heading',
  'tableCell',
  'strong',
  'emphasis',
  'delete',
  'link',
]);
const BLOCK_BR_PARENTS = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition']);

/**
 * E1–E2: Parses exact `<br>` (distinct from Milkdown's `<br />` empty-paragraph placeholder)
 * back into real mdast `{ type: 'break' }` nodes. Must run AFTER `remarkHtmlTransformer` and
 * BEFORE `remarkPreserveEmptyLinePlugin`.
 */
function remarkBrHardbreak() {
  return (tree: unknown) => {
    const walk = (parent: MdastNodeLike) => {
      if (!Array.isArray(parent.children)) return;
      for (let i = 0; i < parent.children.length; i++) {
        const child = parent.children[i];
        if (
          child.type === 'html' &&
          typeof child.value === 'string' &&
          STANDALONE_REAL_BR_RE.test(child.value.trim())
        ) {
          if (INLINE_BR_PARENTS.has(parent.type)) {
            parent.children[i] = { type: 'break' };
            continue;
          }
          if (BLOCK_BR_PARENTS.has(parent.type)) {
            parent.children[i] = { type: 'paragraph', children: [{ type: 'break' }] };
            continue;
          }
        }
        walk(child);
      }
    };
    const root = tree as MdastNodeLike | null | undefined;
    if (root) walk(root);
  };
}

export const remarkBrHardbreakPlugin = $remark('remarkBrHardbreak', () => remarkBrHardbreak);

/**
 * Filtered CommonMark & GFM presets:
 * - Removes premature `insertHrInputRule`, restrictive `strongInputRule`, single-tilde `strikethroughInputRule`.
 * - Inserts `remarkBrHardbreakPlugin` strictly before `remarkPreserveEmptyLinePlugin`.
 */
export function buildErgonomicCommonmark(): MilkdownPlugin[] {
  const out: MilkdownPlugin[] = [];
  for (const plugin of commonmark) {
    if (
      plugin === strongInputRule ||
      plugin === insertHrInputRule ||
      plugin === createCodeBlockInputRule
    ) {
      continue;
    }
    if (plugin === remarkPreserveEmptyLinePlugin.plugin) {
      out.push(...remarkBrHardbreakPlugin);
    }
    out.push(plugin);
  }
  return out;
}

export function buildErgonomicGfm(): MilkdownPlugin[] {
  return gfm.filter((plugin) => plugin !== strikethroughInputRule);
}

/**
 * Serializes inline content of a paragraph/heading/table cell while preserving real `hardbreak` nodes:
 * - When `forceHtmlBr` is true (headings & GFM table cells): every non-inline `hardbreak` emits `<br>`.
 * - When `forceHtmlBr` is false (paragraphs): trailing `hardbreak` nodes at the end of the block emit `<br>`
 *   (so Shift+Enter at block end round-trips cleanly without being stripped), while mid-paragraph breaks use
 *   standard Markdown `break`.
 */
function serializeInlinePreservingHardbreaks(
  state: {
    next: (nodes: ProseNode | Fragment) => void;
  },
  node: ProseNode,
  forceHtmlBr: boolean,
): void {
  const count = node.childCount;
  if (count === 0) return;

  let trailingBrStart = count;
  if (!forceHtmlBr) {
    while (trailingBrStart > 0) {
      const ch = node.child(trailingBrStart - 1);
      if (ch.type.name === 'hardbreak' && !ch.attrs.isInline) {
        trailingBrStart--;
      } else {
        break;
      }
    }
  }

  const htmlType = node.type.schema.nodes.html;
  let changed = false;
  const children: ProseNode[] = [];
  node.forEach((child, _offset, i) => {
    const isRealBr = child.type.name === 'hardbreak' && !child.attrs.isInline;
    if (isRealBr && (forceHtmlBr || i >= trailingBrStart) && htmlType) {
      changed = true;
      children.push(htmlType.create({ value: '<br>' }, null, child.marks));
    } else {
      children.push(child);
    }
  });

  state.next(changed ? Fragment.fromArray(children) : node.content);
}

/**
 * Applies all schema, keymap, remark option, and serialization overrides in `.config(ctx)`
 * using Milkdown 7.23.1's native slice update keys (never deleting keymap entries).
 */
export function configureWysiwygErgonomics(ctx: Ctx): void {
  // M3: Disable single-tilde strikethrough in remark-gfm so `约~10~20` stays plain text on reload.
  ctx.update(remarkGFMPlugin.options.key, (prev) => ({
    ...prev,
    singleTilde: false,
  }));

  // M6: Make links non-inclusive so typing at the end of a link writes plain text.
  ctx.update(linkSchema.key, (prev) => (c) => ({
    ...prev(c),
    inclusive: false,
  }));

  // L2: Remove `Delete` from Milkdown's `LiftFirstListItem` (keep Backspace only; keep command entry intact!).
  ctx.update(listItemKeymap.key, (prev) => ({
    ...prev,
    LiftFirstListItem: {
      ...prev.LiftFirstListItem,
      shortcuts: ['Backspace'],
    },
  }));

  // E3: Remove plain `Enter` from GFM's `ExitTable` (keep Mod-Enter; keep command entry intact!).
  ctx.update(tableKeymap.key, (prev) => ({
    ...prev,
    ExitTable: {
      ...prev.ExitTable,
      shortcuts: ['Mod-Enter'],
    },
  }));

  // E1–E2: Preserve trailing real hardbreaks in paragraphs (without breaking empty-line `<br />` placeholder).
  ctx.update(paragraphSchema.key, (prev) => (c) => {
    const base = prev(c);
    return {
      ...base,
      toMarkdown: {
        ...base.toMarkdown,
        runner: (state, node) => {
          if (node.content.size === 0) {
            base.toMarkdown.runner(state, node);
            return;
          }
          state.openNode('paragraph');
          serializeInlinePreservingHardbreaks(state, node, false);
          state.closeNode();
        },
      },
    };
  });

  // E2: Preserve hardbreaks inside ATX headings as `<br>`.
  ctx.update(headingSchema.key, (prev) => (c) => {
    const base = prev(c);
    return {
      ...base,
      toMarkdown: {
        ...base.toMarkdown,
        runner: (state, node) => {
          state.openNode('heading', undefined, { depth: node.attrs.level });
          serializeInlinePreservingHardbreaks(state, node, true);
          state.closeNode();
        },
      },
    };
  });

  // E1: Preserve hardbreaks inside GFM table headers & cells as `<br>`.
  for (const cellSchema of [tableHeaderSchema, tableCellSchema]) {
    ctx.update(cellSchema.key, (prev) => (c) => {
      const base = prev(c);
      return {
        ...base,
        toMarkdown: {
          ...base.toMarkdown,
          runner: (state, node) => {
            const firstPara = node.content.firstChild;
            if (node.childCount === 1 && firstPara?.type.name === 'paragraph') {
              state.openNode('tableCell');
              serializeInlinePreservingHardbreaks(state, firstPara, true);
              state.closeNode();
              return;
            }
            base.toMarkdown.runner(state, node);
          },
        },
      };
    });
  }

  // B2: Clean list item serialization:
  // - Ordinary pure-empty list item -> explicit empty children `listItem` (no `<br />`, no join.js crash!).
  // - Ordinary empty first paragraph followed directly by a nested list -> skip empty first paragraph so
  //   compact nested lists (`5.\n   - child`) round-trip without turning into HTML!
  // - Multi-paragraph list items (`5. <br />\n\n   text`) & task items (`- [x] <br />`) keep existing behavior.
  ctx.update(extendListItemSchemaForTask.key, (prev) => (c) => {
    const base = prev(c);
    return {
      ...base,
      toMarkdown: {
        ...base.toMarkdown,
        runner: (state, node) => {
          const isTask = typeof node.attrs.checked === 'boolean';
          if (!isTask) {
            if (isPureEmptyListItem(node)) {
              state.addNode('listItem', [], undefined, { spread: Boolean(node.attrs.spread) });
              return;
            }
            if (
              node.childCount >= 2 &&
              node.firstChild?.type.name === 'paragraph' &&
              node.firstChild.content.size === 0 &&
              LIST_NODE_NAMES.has(node.child(1).type.name)
            ) {
              state.openNode('listItem', undefined, { spread: Boolean(node.attrs.spread) });
              state.next(node.content.cut(node.firstChild.nodeSize));
              state.closeNode();
              return;
            }
          }
          base.toMarkdown.runner(state, node);
        },
      },
    };
  });

  // B2: Disambiguate two consecutive leading `<hr>` blocks at top of document so `---\n\n---`
  // is never re-parsed as an empty YAML Front Matter block on reload!
  ctx.update(remarkStringifyOptionsCtx, (prev) => {
    const prevHandlers = (prev.handlers ?? {}) as Record<string, (...args: unknown[]) => string>;
    return {
      ...prev,
      handlers: {
        ...prevHandlers,
        thematicBreak(node: unknown, parent: unknown, state: unknown, info: unknown) {
          const p = parent as { type?: string; children?: Array<{ type?: string }> } | null | undefined;
          if (
            p?.type === 'root' &&
            Array.isArray(p.children) &&
            p.children[0] === node &&
            p.children[1]?.type === 'thematicBreak'
          ) {
            return '***';
          }
          if (typeof prevHandlers.thematicBreak === 'function') {
            return prevHandlers.thematicBreak(node, parent, state, info);
          }
          return '---';
        },
      },
    };
  });
}
