import { editorStateOptionsCtx, inputRulesCtx, remarkStringifyOptionsCtx } from '@milkdown/kit/core';
import {
  codeBlockSchema,
  commonmark,
  createCodeBlockInputRule,
  emphasisSchema,
  emphasisStarInputRule,
  emphasisUnderscoreInputRule,
  headingKeymap,
  headingSchema,
  hrSchema,
  insertHrInputRule,
  linkSchema,
  listItemKeymap,
  paragraphSchema,
  remarkPreserveEmptyLinePlugin,
  strongInputRule,
  strongSchema,
  wrapInBlockquoteInputRule,
  wrapInBulletListInputRule,
  wrapInHeadingInputRule,
  wrapInOrderedListInputRule,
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
import { customInputRulesKey } from '@milkdown/kit/prose';
import { joinTextblockForward, setBlockType } from '@milkdown/kit/prose/commands';
import { closeHistory, isHistoryTransaction } from '@milkdown/kit/prose/history';
import { InputRule } from '@milkdown/kit/prose/inputrules';
import {
  Fragment,
  type Mark,
  type MarkType,
  type Node as ProseNode,
  type ResolvedPos,
} from '@milkdown/kit/prose/model';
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

const EOL_ESCAPE_MARKS = new Set(['strong', 'emphasis', 'strike_through', 'inlineCode']);
const INLINE_TOGGLE_MARK_ORDER: Record<string, number> = {
  strong: 0,
  emphasis: 1,
  strike_through: 2,
  inlineCode: 3,
};
const NON_CJK_WORD_CHAR_RE = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}0-9_]/u;
const LIST_NODE_NAMES = new Set(['bullet_list', 'ordered_list']);

function hasMarkType(marks: readonly Mark[], markType: MarkType): boolean {
  return marks.some((m) => m.type === markType);
}

function endsWithOddBackslashes(text: string): boolean {
  let count = 0;
  for (let i = text.length - 1; i >= 0 && text[i] === '\\'; i--) {
    count++;
  }
  return count % 2 === 1;
}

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

export interface MarkSpanRange {
  from: number;
  to: number;
}

/**
 * Finds the maximal contiguous range within `$pos.parent` (a textblock) carrying `markType`
 * (and matching `href` when `markType.name === 'link'` and `href !== undefined`), spanning across
 * nested formatting splits such as `**bold *italic* bold**`.
 */
export function findContiguousMarkSpan(
  $pos: ResolvedPos,
  markType: MarkType,
  preferredSide: 'after' | 'before' | 'either' = 'either',
  linkHref?: string,
): MarkSpanRange | null {
  if (!$pos.parent.isTextblock) return null;
  const parent = $pos.parent;
  const parentStart = $pos.start($pos.depth);
  const offset = $pos.parentOffset;

  const segs: Array<{ from: number; to: number; matches: boolean }> = [];
  let cursor = 0;
  parent.forEach((child) => {
    const len = child.nodeSize;
    const matches =
      child.isText &&
      child.marks.some(
        (m) =>
          m.type === markType &&
          (linkHref === undefined || String(m.attrs.href ?? '') === linkHref),
      );
    segs.push({ from: cursor, to: cursor + len, matches });
    cursor += len;
  });

  let activeIdx = segs.findIndex((s) => s.matches && offset > s.from && offset < s.to);
  if (activeIdx < 0) {
    const afterIdx = segs.findIndex((s) => s.matches && offset === s.from);
    const beforeIdx = segs.findIndex((s) => s.matches && offset === s.to);
    if (preferredSide === 'after') {
      activeIdx = afterIdx;
    } else if (preferredSide === 'before') {
      activeIdx = beforeIdx;
    } else {
      activeIdx = afterIdx >= 0 ? afterIdx : beforeIdx;
    }
  }
  if (activeIdx < 0) return null;

  let startIdx = activeIdx;
  while (startIdx > 0 && segs[startIdx - 1].matches) startIdx--;
  let endIdx = activeIdx;
  while (endIdx + 1 < segs.length && segs[endIdx + 1].matches) endIdx++;

  return {
    from: parentStart + segs[startIdx].from,
    to: parentStart + segs[endIdx].to,
  };
}

/**
 * Typora-aligned empty-selection inline format toggle (`strong`, `emphasis`, `strike_through`, `inlineCode`):
 * - Non-empty selections return `false` so callers delegate to Milkdown's native commands (preserving
 *   `toggleInlineCodeCommand` conflicting-mark stripping and `toggleMark` whitespace trimming).
 * - Inside or at the visible opening delimiter (`**hel|lo**`, `**|hello**`): unwraps the full contiguous span.
 * - At the right edge (`**hello|**`) or empty pending mark (`3. **|**`): exits/cancels `storedMarks`.
 * - Strictly inside an unformatted non-CJK word (`he|llo`, excluding URLs/domains): wraps the whole word.
 * - Otherwise (empty line, list head, CJK, word boundary): arms pending `storedMarks`.
 */
export function handleSmartInlineMarkToggle(
  markName: 'strong' | 'emphasis' | 'strike_through' | 'inlineCode',
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { selection } = state;
  if (!selection.empty) return false;
  const markType = state.schema.marks[markName];
  if (!markType) return false;

  const { $from } = selection;
  if (
    !$from.parent.isTextblock ||
    $from.parent.type.spec.code ||
    !$from.parent.type.allowsMarkType(markType)
  ) {
    return false;
  }

  const effectiveMarks = state.storedMarks ?? $from.marks();
  const isActive = hasMarkType(effectiveMarks, markType);
  const afterMarks = $from.nodeAfter?.isText ? $from.nodeAfter.marks : [];
  const afterHas = hasMarkType(afterMarks, markType);

  if (isActive) {
    if (afterHas) {
      const span = findContiguousMarkSpan($from, markType, 'after');
      if (span) {
        if (dispatch) {
          const nextMarks = effectiveMarks.filter((m) => m.type !== markType);
          dispatch(
            state.tr
              .removeMark(span.from, span.to, markType)
              .setStoredMarks(nextMarks)
              .scrollIntoView(),
          );
        }
        return true;
      }
    }
    if (dispatch) {
      const nextMarks = effectiveMarks.filter((m) => m.type !== markType);
      dispatch(state.tr.setStoredMarks(nextMarks).setMeta('addToHistory', false));
    }
    return true;
  }

  // Keep inlineCode exclusive: ignore bold/italic/strikethrough shortcuts while inside inlineCode.
  if (markName !== 'inlineCode' && effectiveMarks.some((m) => Boolean(m.type.spec.code))) {
    return true;
  }

  // Auto-wrap unformatted non-CJK word when caret sits strictly inside it (e.g. `he|llo` -> `**he|llo**`).
  if (
    $from.textOffset > 0 &&
    $from.nodeAfter?.isText &&
    (!state.storedMarks || state.storedMarks.length === 0)
  ) {
    const curIdx = $from.index();
    const curNode = $from.parent.maybeChild(curIdx);
    if (curNode?.isText && curNode.text && curNode.marks.length === 0) {
      const text = curNode.text;
      const off = $from.textOffset;
      const leftCh = text[off - 1] ?? '';
      const rightCh = text[off] ?? '';
      if (NON_CJK_WORD_CHAR_RE.test(leftCh) && NON_CJK_WORD_CHAR_RE.test(rightCh)) {
        let wStart = off;
        while (wStart > 0 && NON_CJK_WORD_CHAR_RE.test(text[wStart - 1])) wStart--;
        let wEnd = off;
        while (wEnd < text.length && NON_CJK_WORD_CHAR_RE.test(text[wEnd])) wEnd++;

        const prevSib = curIdx > 0 ? $from.parent.maybeChild(curIdx - 1) : null;
        const nextSib =
          curIdx + 1 < $from.parent.childCount ? $from.parent.maybeChild(curIdx + 1) : null;
        const touchesPrevWord =
          wStart === 0 &&
          Boolean(
            prevSib?.isText &&
              prevSib.text &&
              NON_CJK_WORD_CHAR_RE.test(prevSib.text[prevSib.text.length - 1]),
          );
        const touchesNextWord =
          wEnd === text.length &&
          Boolean(nextSib?.isText && nextSib.text && NON_CJK_WORD_CHAR_RE.test(nextSib.text[0]));

        const nodeStartPos = $from.pos - off;
        const wordFrom = nodeStartPos + wStart;
        const wordTo = nodeStartPos + wEnd;
        const charBeforeWord = wStart > 0 ? text[wStart - 1] : '';
        const charAfterWord = wEnd < text.length ? text[wEnd] : '';
        const charAfterDot = charAfterWord === '.' && wEnd + 1 < text.length ? text[wEnd + 1] : '';
        const isPathOrDomain =
          /[:/@.]/.test(charBeforeWord) ||
          /[:/@]/.test(charAfterWord) ||
          (charAfterWord === '.' && NON_CJK_WORD_CHAR_RE.test(charAfterDot));

        if (
          !touchesPrevWord &&
          !touchesNextWord &&
          !isPathOrDomain &&
          !isInsideUrlContext(state, wordFrom)
        ) {
          if (dispatch) {
            const mark =
              markName === 'strong' || markName === 'emphasis'
                ? markType.create({ marker: '*' })
                : markType.create();
            dispatch(state.tr.addMark(wordFrom, wordTo, mark).scrollIntoView());
          }
          return true;
        }
      }
    }
  }

  // Arm pending inline mark at caret.
  if (dispatch) {
    const mark =
      markName === 'strong' || markName === 'emphasis'
        ? markType.create({ marker: '*' })
        : markType.create();
    const nextMarks =
      markName === 'inlineCode' ? [mark] : mark.addToSet(effectiveMarks);
    dispatch(state.tr.setStoredMarks(nextMarks).setMeta('addToHistory', false));
  }
  return true;
}

/**
 * Typora-aligned `Cmd/Ctrl+\` clear formatting supporting both ranged selections and collapsed carets:
 * - Non-empty selection: removes all inline marks across `[from, to]` and clears `storedMarks`.
 * - Collapsed caret: clears contiguous spans of active inline marks (preserving links on natural
 *   non-inclusive right edge `[link](url)|`, while unlinking strictly inside `[li|nk](url)`) and pending marks.
 */
export function handleSmartClearFormatting(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { selection } = state;
  const { $from, from, to, empty } = selection;
  if ($from.parent.type.spec.code) return false;

  if (!empty) {
    if (dispatch) {
      dispatch(state.tr.removeMark(from, to, null).setStoredMarks([]).scrollIntoView());
    }
    return true;
  }

  if (!$from.parent.isTextblock) return false;
  const effective = state.storedMarks ?? $from.marks();
  const hasPending = Boolean(state.storedMarks && state.storedMarks.length > 0);
  const tr = state.tr;
  let removedAnySpan = false;
  const seenTypes = new Set<MarkType>();

  for (const m of effective) {
    if (!ESCAPABLE_INLINE_MARKS.has(m.type.name) || seenTypes.has(m.type)) continue;
    seenTypes.add(m.type);
    if (m.type.name === 'link') {
      const href = String(m.attrs.href ?? '');
      const span = findContiguousMarkSpan($from, m.type, 'either', href);
      if (span) {
        tr.removeMark(span.from, span.to, m.type);
        removedAnySpan = true;
      }
      continue;
    }
    const span = findContiguousMarkSpan($from, m.type, 'either');
    if (span) {
      tr.removeMark(span.from, span.to, m.type);
      removedAnySpan = true;
    }
  }

  if (!removedAnySpan && !hasPending) return false;
  if (dispatch) {
    tr.setStoredMarks([]);
    if (!removedAnySpan) {
      tr.setMeta('addToHistory', false);
    }
    dispatch(tr.scrollIntoView());
  }
  return true;
}

/**
 * Typora-aligned Backspace for empty pending inline marks (`3. **|**`, `foo **|**`) and `Delete` on `3. **|**`:
 * when explicit `storedMarks` holds an escapable inline mark that is NOT continued from either
 * adjacent text side, cancels the pending mark first instead of lifting/deleting the enclosing
 * list item, heading, blockquote, or preceding character.
 */
export function handlePendingInlineMarkBackspace(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { selection, storedMarks } = state;
  if (!selection.empty || !storedMarks || storedMarks.length === 0) return false;
  const { $from } = selection;
  if (!$from.parent.isTextblock) return false;

  const beforeMarks = $from.nodeBefore?.isText ? $from.nodeBefore.marks : [];
  const afterMarks = $from.nodeAfter?.isText ? $from.nodeAfter.marks : [];
  const nextMarks = storedMarks.filter((m) => {
    if (!ESCAPABLE_INLINE_MARKS.has(m.type.name)) return true;
    return hasMarkType(beforeMarks, m.type) || hasMarkType(afterMarks, m.type);
  });
  if (nextMarks.length === storedMarks.length) return false;

  if (dispatch) {
    dispatch(state.tr.setStoredMarks(nextMarks).setMeta('addToHistory', false));
  }
  return true;
}

/**
 * Typora-aligned Backspace right inside a visible opening inline delimiter (`3. **|bold**`, `foo **|bold**`):
 * unwraps the innermost opening inline format span instead of lifting the list item or deleting
 * the preceding space/character across the visible delimiter.
 */
export function handleOpeningMarkBackspace(
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { selection } = state;
  if (!selection.empty) return false;
  const { $from } = selection;
  if (!$from.parent.isTextblock || $from.textOffset !== 0) return false;

  const activeMarks = state.storedMarks ?? $from.marks();
  if (activeMarks.length === 0) return false;
  const beforeMarks = $from.nodeBefore?.isText ? $from.nodeBefore.marks : [];
  const afterMarks = $from.nodeAfter?.isText ? $from.nodeAfter.marks : [];

  const candidates: Array<{ mark: Mark; span: MarkSpanRange; order: number }> = [];
  for (const m of activeMarks) {
    const order = INLINE_TOGGLE_MARK_ORDER[m.type.name];
    if (order === undefined) continue;
    if (hasMarkType(beforeMarks, m.type) || !hasMarkType(afterMarks, m.type)) continue;
    const span = findContiguousMarkSpan($from, m.type, 'after');
    if (span) {
      candidates.push({ mark: m, span, order });
    }
  }
  if (candidates.length === 0) return false;

  // Innermost opening delimiter first: shorter span wins, ties broken by higher nesting order.
  candidates.sort(
    (a, b) => (a.span.to - a.span.from) - (b.span.to - b.span.from) || b.order - a.order,
  );
  const target = candidates[0];
  if (dispatch) {
    const nextMarks = activeMarks.filter((m) => m.type !== target.mark.type);
    dispatch(
      state.tr
        .removeMark(target.span.from, target.span.to, target.mark.type)
        .setStoredMarks(nextMarks)
        .scrollIntoView(),
    );
  }
  return true;
}

/**
 * Typora-aligned heading shortcut toggle (`Cmd/Ctrl+1..6`):
 * pressing the active heading's own level toggles it back to a normal paragraph.
 */
export function handleSmartHeadingToggle(
  level: number,
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { selection, schema } = state;
  const headingType = schema.nodes.heading;
  const paragraphType = schema.nodes.paragraph;
  if (!headingType || !paragraphType) return false;
  if (selection.$from.parent.type.spec.code || selection.$to.parent.type.spec.code) return true;

  let textblockCount = 0;
  let allSameHeadingLevel = true;
  let touchesCodeBlock = false;
  state.doc.nodesBetween(selection.from, selection.to, (node) => {
    if (node.type.spec.code) {
      touchesCodeBlock = true;
      return false;
    }
    if (node.isTextblock) {
      textblockCount++;
      if (node.type !== headingType || Number(node.attrs.level) !== level) {
        allSameHeadingLevel = false;
      }
      return false;
    }
    return true;
  });

  if (touchesCodeBlock) return true;
  if (textblockCount > 0 && allSameHeadingLevel) {
    return setBlockType(paragraphType)(state, dispatch);
  }
  return setBlockType(headingType, { level })(state, dispatch);
}

/**
 * Typora-aligned list shortcut toggle & in-place conversion (`ul` / `ol`):
 * - Outside a list: returns `false` so caller wraps via Milkdown's `wrapInBulletListCommand` / `wrapInOrderedListCommand`.
 * - Task item on `ul`: clears `checked: null` first (`- [ ] a` -> `- a`); second press lifts out.
 * - Same plain list type: lifts current item out one level via `liftListItem`.
 * - Opposite list type (`bullet_list <-> ordered_list`): converts the nearest enclosing list container
 *   and updates direct child `list_item` `listType`/`label`/`checked: null` atomically (compatible with
 *   Milkdown's `syncListOrderPlugin` and `document-typography.css` task styling).
 */
export function handleSmartListToggle(
  targetKind: 'bullet' | 'ordered',
  state: EditorState,
  dispatch?: (tr: Transaction) => void,
): boolean {
  const { $from } = state.selection;
  const { bullet_list: bulletListType, ordered_list: orderedListType, list_item: listItemType } =
    state.schema.nodes;
  if (!bulletListType || !orderedListType || !listItemType) return false;

  let liDepth = -1;
  for (let d = $from.depth; d >= 2; d--) {
    if ($from.node(d).type === listItemType) {
      liDepth = d;
      break;
    }
  }
  if (liDepth < 2) return false;

  const listDepth = liDepth - 1;
  const listNode = $from.node(listDepth);
  if (!LIST_NODE_NAMES.has(listNode.type.name)) return false;

  const targetListType = targetKind === 'ordered' ? orderedListType : bulletListType;
  const currentLi = $from.node(liDepth);

  if (listNode.type === targetListType) {
    if (targetKind === 'bullet' && typeof currentLi.attrs.checked === 'boolean') {
      if (dispatch) {
        const listPos = $from.before(listDepth);
        const tr = state.tr;
        let childPos = listPos + 1;
        for (let i = 0; i < listNode.childCount; i++) {
          const child = listNode.child(i);
          const childEnd = childPos + child.nodeSize;
          if (
            child.type === listItemType &&
            typeof child.attrs.checked === 'boolean' &&
            childEnd > state.selection.from &&
            childPos <= state.selection.to
          ) {
            tr.setNodeMarkup(childPos, undefined, { ...child.attrs, checked: null });
          }
          childPos = childEnd;
        }
        dispatch(tr.scrollIntoView());
      }
      return true;
    }
    return liftListItem(listItemType)(state, dispatch);
  }

  // Opposite list type -> in-place atomic conversion of the nearest enclosing list.
  if (dispatch) {
    const listPos = $from.before(listDepth);
    const spread = Boolean(listNode.attrs.spread);
    const listAttrs = targetKind === 'ordered' ? { order: 1, spread } : { spread };
    const tr = state.tr.setNodeMarkup(listPos, targetListType, listAttrs);
    let childPos = listPos + 1;
    for (let i = 0; i < listNode.childCount; i++) {
      const child = listNode.child(i);
      if (child.type === listItemType) {
        tr.setNodeMarkup(childPos, undefined, {
          ...child.attrs,
          listType: targetKind,
          label: targetKind === 'ordered' ? `${i + 1}.` : '•',
          checked: null,
        });
      }
      childPos += child.nodeSize;
    }
    dispatch(tr.scrollIntoView());
  }
  return true;
}

export interface PairedDelimiterAnchor {
  blockStart: number;
  openFrom: number;
  innerFrom: number;
  delim: '**' | '~~' | '`' | '*';
}

interface PairedDelimiterSpec {
  delim: '**' | '~~' | '`' | '*';
  markName: 'strong' | 'strike_through' | 'inlineCode' | 'emphasis';
  marker?: string;
}

const PAIRED_DELIMITER_SPECS: readonly PairedDelimiterSpec[] = [
  { delim: '**', markName: 'strong', marker: '*' },
  { delim: '~~', markName: 'strike_through' },
  { delim: '`', markName: 'inlineCode' },
  { delim: '*', markName: 'emphasis', marker: '*' },
];

function buildPairedDelimiterConvertTr(
  state: EditorState,
  spec: PairedDelimiterSpec,
  openFrom: number,
  closeTo: number,
  inner: string,
  opts?: { closeHistoryGroup?: boolean; compositionId?: number | null },
): Transaction | null {
  const markType = state.schema.marks[spec.markName];
  if (!markType) return null;
  if (!inner || inner.includes('\n') || inner.includes('\ufffc') || inner.includes(spec.delim[0])) {
    return null;
  }
  if (spec.markName !== 'inlineCode') {
    if (/^\s|\s$/.test(inner) || endsWithOddBackslashes(inner)) return null;
    if (isInsideUrlContext(state, openFrom)) return null;
  }

  const $open = state.doc.resolve(openFrom);
  const $close = state.doc.resolve(closeTo);
  if (!$open.sameParent($close) || !$open.parent.isTextblock) return null;
  if (!$open.parent.type.allowsMarkType(markType)) return null;
  if (
    hasCodeOrLinkMark(state, $open) ||
    hasCodeOrLinkMark(state, $close) ||
    rangeHasForbiddenMark(state, openFrom, closeTo)
  ) {
    return null;
  }

  const blockStart = $open.start();
  const blockEnd = $open.end();
  const prefixBeforeOpen = state.doc.textBetween(blockStart, openFrom, '\ufffc', '\ufffc');
  if (prefixBeforeOpen.endsWith(spec.delim[0]) || endsWithOddBackslashes(prefixBeforeOpen)) {
    return null;
  }
  if (closeTo < blockEnd) {
    const charAfterClose = state.doc.textBetween(closeTo, closeTo + 1, '\ufffc', '\ufffc');
    if (charAfterClose === spec.delim[0]) return null;
  }

  const mark = spec.marker ? markType.create({ marker: spec.marker }) : markType.create();
  const baseMarks = ($open.nodeAfter?.isText ? $open.nodeAfter.marks : $open.marks()).filter(
    (m) => m.type !== markType && !Boolean(m.type.spec.code),
  );
  const targetMarks = spec.markName === 'inlineCode' ? [mark] : mark.addToSet(baseMarks);

  const tr = state.tr.replaceWith(openFrom, closeTo, state.schema.text(inner, targetMarks));
  const caretPos = openFrom + inner.length;
  tr.setSelection(TextSelection.create(tr.doc, caretPos));
  tr.setStoredMarks(targetMarks);
  if (opts?.closeHistoryGroup) {
    closeHistory(tr);
  } else if (opts?.compositionId) {
    tr.setMeta('composition', opts.compositionId);
  }
  return tr.scrollIntoView();
}

/**
 * Detects whether a collapsed caret sits strictly between an empty literal symmetric delimiter pair
 * (`**|**`, `~~|~~`, `` `|` ``, `*|*`) so IME `compositionstart` can anchor it safely.
 */
export function detectPairedInlineDelimiterAnchor(state: EditorState): PairedDelimiterAnchor | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if (!$from.parent.isTextblock || $from.parent.type.spec.code) return null;
  if (hasCodeOrLinkMark(state, $from)) return null;

  const blockStart = $from.start();
  const blockEnd = $from.end();
  const pos = $from.pos;

  for (const spec of PAIRED_DELIMITER_SPECS) {
    const dLen = spec.delim.length;
    const openFrom = pos - dLen;
    const closeTo = pos + dLen;
    if (openFrom < blockStart || closeTo > blockEnd) continue;
    if (state.doc.textBetween(openFrom, pos, '\ufffc', '\ufffc') !== spec.delim) continue;
    if (state.doc.textBetween(pos, closeTo, '\ufffc', '\ufffc') !== spec.delim) continue;

    const prefixBeforeOpen = state.doc.textBetween(blockStart, openFrom, '\ufffc', '\ufffc');
    if (prefixBeforeOpen.endsWith(spec.delim[0]) || endsWithOddBackslashes(prefixBeforeOpen)) {
      continue;
    }
    if (closeTo < blockEnd) {
      const charAfterClose = state.doc.textBetween(closeTo, closeTo + 1, '\ufffc', '\ufffc');
      if (charAfterClose === spec.delim[0]) continue;
    }
    if (rangeHasForbiddenMark(state, openFrom, closeTo)) continue;
    if (spec.markName !== 'inlineCode' && isInsideUrlContext(state, openFrom)) continue;

    return { blockStart, openFrom, innerFrom: pos, delim: spec.delim };
  }
  return null;
}

/**
 * P0-2 (direct typing): converts typing inside manually entered symmetric delimiters
 * (`****` -> `**|**` -> type `a` -> `**a|**`) into the real inline mark in one history-isolated step.
 */
export function tryConvertPairedInlineDelimiterInput(
  state: EditorState,
  from: number,
  to: number,
  text: string,
): Transaction | null {
  if (from !== to || !text) return null;
  const $pos = state.doc.resolve(from);
  if (!$pos.parent.isTextblock || $pos.parent.type.spec.code) return null;

  const blockStart = $pos.start();
  const blockEnd = $pos.end();
  for (const spec of PAIRED_DELIMITER_SPECS) {
    const dLen = spec.delim.length;
    const openFrom = from - dLen;
    const closeTo = from + dLen;
    if (openFrom < blockStart || closeTo > blockEnd) continue;
    if (state.doc.textBetween(openFrom, from, '\ufffc', '\ufffc') !== spec.delim) continue;
    if (state.doc.textBetween(from, closeTo, '\ufffc', '\ufffc') !== spec.delim) continue;

    const tr = buildPairedDelimiterConvertTr(state, spec, openFrom, closeTo, text, {
      closeHistoryGroup: true,
    });
    if (tr) return tr;
  }
  return null;
}

/**
 * P0-2 (IME commit): re-validates a `compositionstart` paired-delimiter anchor after `compositionend`
 * settles and converts the committed text atomically within the same composition undo group.
 */
export function tryConvertPairedInlineDelimiterAtAnchor(
  state: EditorState,
  anchor: PairedDelimiterAnchor,
  compositionId?: number | null,
): Transaction | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if (!$from.parent.isTextblock || $from.start() !== anchor.blockStart) return null;
  if ($from.pos <= anchor.innerFrom) return null;

  const spec = PAIRED_DELIMITER_SPECS.find((s) => s.delim === anchor.delim);
  if (!spec) return null;
  const dLen = spec.delim.length;
  const closeTo = $from.pos + dLen;
  if (anchor.openFrom < anchor.blockStart || closeTo > $from.end()) return null;
  if (state.doc.textBetween(anchor.openFrom, anchor.innerFrom, '\ufffc', '\ufffc') !== spec.delim) {
    return null;
  }
  if (state.doc.textBetween($from.pos, closeTo, '\ufffc', '\ufffc') !== spec.delim) {
    return null;
  }

  const inner = state.doc.textBetween(anchor.innerFrom, $from.pos, '\ufffc', '\ufffc');
  return buildPairedDelimiterConvertTr(state, spec, anchor.openFrom, closeTo, inner, {
    compositionId,
  });
}

const ghostMarkCleanupKey = new PluginKey('typeveilGhostMarkCleanup');

/**
 * M7: When a real text deletion empties the last character of an inline mark run (leaving neither
 * adjacent side carrying that mark), clears the orphaned mark from `storedMarks` so invisible bold/italic
 * never lingers after the user deletes the formatted text.
 * Skips IME composition transactions (e.g. WebKit `deleteCompositionText` before `insertFromComposition`)
 * so active bold/italic/strikethrough/code marks survive IME commit and pinyin editing.
 */
export function createGhostStoredMarksCleanupPlugin(isComposing?: () => boolean): Plugin {
  return new Plugin({
    key: ghostMarkCleanupKey,
    appendTransaction(transactions, oldState, newState) {
      if (transactions.some((tr) => tr.getMeta(ghostMarkCleanupKey))) return null;
      if (transactions.some((tr) => Boolean(tr.getMeta('history$')))) return null;
      if (
        isComposing?.() ||
        transactions.some((tr) => Boolean(tr.getMeta('composition')))
      ) {
        return null;
      }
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
const pendingPointerPreserveMeta = 'typeveilPendingPointerPreserve';

function clearTrailingEolMarksIfAtEnd(view: ProseEditorView): boolean {
  const { state } = view;
  const { selection } = state;
  if (!selection.empty) return false;
  const { $from } = selection;
  if (
    !$from.parent.isTextblock ||
    $from.parent.content.size === 0 ||
    $from.parentOffset !== $from.parent.content.size
  ) {
    return false;
  }
  const beforeMarks = $from.nodeBefore?.isText ? $from.nodeBefore.marks : [];
  if (beforeMarks.length === 0) return false;
  const activeMarks = state.storedMarks ?? $from.marks();
  const nextMarks = activeMarks.filter(
    (m) => !(EOL_ESCAPE_MARKS.has(m.type.name) && hasMarkType(beforeMarks, m.type)),
  );
  if (nextMarks.length === activeMarks.length) return false;
  view.dispatch(state.tr.setStoredMarks(nextMarks).setMeta('addToHistory', false));
  return true;
}

/**
 * M5 + P1-1: Conservative end-of-line format escape while preserving `inclusive: true` for normal `Cmd+B` typing
 * and protecting armed pending inline marks (`3. **|**`, `foo **|**`) against same-position pointer clicks:
 * - Plain click strictly in the empty right margin past the last character of a formatted line end -> plain typing.
 * - `End` or macOS `Cmd+ArrowRight` landing at the logical end of a formatted line -> plain typing (never clears pending marks).
 * - Same-position `pointer` `setSelection` (ProseMirror `MouseDown.select(pos, first=true)`) restores pending marks.
 */
export function createEndOfLineMarkEscapePlugin(isComposing?: () => boolean): Plugin {
  return new Plugin({
    key: eolMarkEscapeKey,
    appendTransaction(transactions, oldState, newState) {
      if (isComposing?.()) return null;
      if (transactions.some((tr) => Boolean(tr.getMeta(pendingPointerPreserveMeta)))) return null;
      if (transactions.some((tr) => isHistoryTransaction(tr) || Boolean(tr.getMeta('history$')))) {
        return null;
      }
      if (!transactions.some((tr) => Boolean(tr.getMeta('pointer')))) return null;
      if (transactions.some((tr) => tr.docChanged || tr.storedMarksSet)) return null;
      if (
        !oldState.selection.empty ||
        !newState.selection.empty ||
        oldState.selection.from !== newState.selection.from ||
        newState.storedMarks !== null ||
        !oldState.storedMarks ||
        oldState.storedMarks.length === 0
      ) {
        return null;
      }
      const { $from } = newState.selection;
      if (!$from.parent.isTextblock) return null;
      const beforeMarks = $from.nodeBefore?.isText ? $from.nodeBefore.marks : [];
      const afterMarks = $from.nodeAfter?.isText ? $from.nodeAfter.marks : [];
      const pendingMarks = oldState.storedMarks.filter(
        (m) =>
          ESCAPABLE_INLINE_MARKS.has(m.type.name) &&
          !hasMarkType(beforeMarks, m.type) &&
          !hasMarkType(afterMarks, m.type),
      );
      if (pendingMarks.length === 0) return null;
      const naturalMarks = $from.marks();
      const restoredMarks = oldState.storedMarks.filter(
        (m) => m.isInSet(pendingMarks) || m.isInSet(naturalMarks),
      );
      return newState.tr
        .setStoredMarks(restoredMarks)
        .setMeta('addToHistory', false)
        .setMeta(pendingPointerPreserveMeta, true);
    },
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
        if (
          !$from.parent.isTextblock ||
          $from.parent.content.size === 0 ||
          $from.parentOffset !== $from.parent.content.size
        ) {
          return false;
        }
        const beforeMarks = $from.nodeBefore?.isText ? $from.nodeBefore.marks : [];
        if (beforeMarks.length === 0) return false;
        const activeMarks = view.state.storedMarks ?? $from.marks();
        if (!activeMarks.some((m) => EOL_ESCAPE_MARKS.has(m.type.name) && hasMarkType(beforeMarks, m.type))) {
          return false;
        }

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

let activeTextInput: { state: EditorState; from: number } | null = null;
const wrappedCustomInputRulesPlugins = new WeakSet<Plugin>();

function resolveInputRuleFrom(state: EditorState, end: number): number {
  if (activeTextInput?.state === state) {
    return activeTextInput.from;
  }
  return state.selection.to === end ? state.selection.from : end;
}

function hasCodeOrLinkMark(state: EditorState, $pos: ResolvedPos): boolean {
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

export function canApplyInlineInputRule(state: EditorState, start: number, end: number): boolean {
  const from = resolveInputRuleFrom(state, end);
  if (start < 0 || start > from || from > end || end > state.doc.content.size) {
    return false;
  }
  const $start = state.doc.resolve(start);
  const $end = state.doc.resolve(end);
  return (
    $start.sameParent($end) &&
    !hasCodeOrLinkMark(state, $start) &&
    !(start < end && (hasCodeOrLinkMark(state, $end) || rangeHasForbiddenMark(state, start, end)))
  );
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
  const $start = state.doc.resolve(start);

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
    if (!inner || inner.includes('\ufffc') || endsWithOddBackslashes(inner)) return null;
    if (!canApplyInlineInputRule(state, start, end)) return null;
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
    if (!inner || inner.includes('\ufffc') || endsWithOddBackslashes(inner)) return null;
    if (!canApplyInlineInputRule(state, start, end)) return null;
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
    if (!inner || inner.includes('\ufffc') || endsWithOddBackslashes(inner)) return null;
    if (!canApplyInlineInputRule(state, start, end)) return null;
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
 * P0-4: Strict `*italic*` & word-bounded `_italic_` InputRules replacing Milkdown's permissive defaults
 * (prevents `2 * 3 * 4`, `\*foo*`, `*foo\*`, `\_foo_`, and URL `_foo_` misfires; mounted AFTER strong rules).
 */
export const flexibleEmphasisStarInputRule = $inputRule((ctx) => {
  const emphasisType = emphasisSchema.type(ctx);
  return new InputRule(/(?<!\*|\\)\*([^*\s](?:[^*\n]*[^*\s])?)\*$/, (state, match, start, end) => {
    const inner = match[1];
    if (!inner || inner.includes('\ufffc') || endsWithOddBackslashes(inner)) return null;
    if (!canApplyInlineInputRule(state, start, end)) return null;
    if (isInsideUrlContext(state, start)) return null;
    const $end = state.doc.resolve(end);
    if ($end.parentOffset < $end.parent.content.size) {
      const charAfter = state.doc.textBetween(end, end + 1, '\ufffc', '\ufffc');
      if (charAfter === '*') return null;
    }
    return applyInlineDelimiterMarkRule(
      state,
      match,
      start,
      end,
      1,
      inner,
      emphasisType.create({ marker: '*' }),
    );
  });
});

export const wordBoundedEmphasisUnderscoreInputRule = $inputRule((ctx) => {
  const emphasisType = emphasisSchema.type(ctx);
  return new InputRule(/(?<![\w:/\\])_([^_\s](?:[^_\n]*[^_\s])?)_$/, (state, match, start, end) => {
    const inner = match[1];
    if (!inner || inner.includes('\ufffc') || endsWithOddBackslashes(inner)) return null;
    if (!canApplyInlineInputRule(state, start, end)) return null;
    if (isInsideUrlContext(state, start)) return null;
    const $end = state.doc.resolve(end);
    if ($end.parentOffset < $end.parent.content.size) {
      const charAfter = state.doc.textBetween(end, end + 1, '\ufffc', '\ufffc');
      if (/^[\w/_]/.test(charAfter)) return null;
    }
    return applyInlineDelimiterMarkRule(
      state,
      match,
      start,
      end,
      1,
      inner,
      emphasisType.create({ marker: '_' }),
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
      if (!canApplyInlineInputRule(state, start, end)) return null;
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
const COMMONMARK_BLOCK_INPUT_RULES = new Set<MilkdownPlugin>([
  wrapInHeadingInputRule,
  wrapInBlockquoteInputRule,
  wrapInBulletListInputRule,
  wrapInOrderedListInputRule,
]);

type RawInputRuleHandler = (
  state: EditorState,
  match: RegExpMatchArray,
  start: number,
  end: number,
  text?: string,
) => Transaction | null;

function isCodeMarkedBlockTrigger(state: EditorState, start: number, end: number): boolean {
  const from = resolveInputRuleFrom(state, end);
  if (start < 0 || start > from || from > end || end > state.doc.content.size) {
    return true;
  }
  const $start = state.doc.resolve(start);
  const $from = state.doc.resolve(from);
  if (!$start.sameParent($from) || $start.parentOffset !== 0) {
    return true;
  }
  if ($start.parent.type.spec.code) return true;
  const $end = from === end ? $from : state.doc.resolve(end);
  const activeMarks =
    state.storedMarks ?? (from === end ? $from.marks() : ($from.marksAcross($end) ?? []));
  if (activeMarks.some((m) => Boolean(m.type.spec.code))) {
    return true;
  }
  if (start < from) {
    let hasCodeInPrefix = false;
    state.doc.nodesBetween(start, from, (node) => {
      if (node.isInline && node.marks.some((m) => Boolean(m.type.spec.code))) {
        hasCodeInPrefix = true;
        return false;
      }
      return true;
    });
    if (hasCodeInPrefix) return true;
  }
  return false;
}

function guardCommonmarkBlockInputRule(basePlugin: MilkdownPlugin): MilkdownPlugin {
  const wrapped: MilkdownPlugin = (ctx) => {
    const proxyCtx = new Proxy(ctx, {
      get(target, prop) {
        if (prop === 'update') {
          const update: Ctx['update'] = (sliceType, updater) => {
            if (Object.is(sliceType, inputRulesCtx)) {
              target.update(inputRulesCtx, (prev) => {
                const next = (updater as unknown as (irs: InputRule[]) => InputRule[])(prev);
                for (const ir of next) {
                  if (!prev.includes(ir)) {
                    const raw = ir as unknown as { handler: RawInputRuleHandler };
                    const origHandler = raw.handler;
                    raw.handler = (state, match, start, end, text) =>
                      isCodeMarkedBlockTrigger(state, start, end)
                        ? null
                        : origHandler(state, match, start, end, text);
                  }
                }
                return next;
              });
              return;
            }
            target.update(sliceType, updater);
          };
          return update;
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });
    return basePlugin(proxyCtx);
  };
  if (basePlugin.meta) {
    wrapped.meta = basePlugin.meta;
  }
  return wrapped;
}

export function buildErgonomicCommonmark(): MilkdownPlugin[] {
  const out: MilkdownPlugin[] = [];
  for (const plugin of commonmark) {
    if (
      plugin === strongInputRule ||
      plugin === emphasisStarInputRule ||
      plugin === emphasisUnderscoreInputRule ||
      plugin === insertHrInputRule ||
      plugin === createCodeBlockInputRule
    ) {
      continue;
    }
    if (COMMONMARK_BLOCK_INPUT_RULES.has(plugin)) {
      out.push(guardCommonmarkBlockInputRule(plugin));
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

  // P1-3: Remove `Delete` from Milkdown's `DowngradeHeading` so forward Delete at `# |Title` deletes text instead of downgrading.
  ctx.update(headingKeymap.key, (prev) => ({
    ...prev,
    DowngradeHeading: {
      ...prev.DowngradeHeading,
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

  // Track exact `from` passed into Milkdown's customInputRules `handleTextInput` so prefixed
  // multi-char inputs (including `readDOMChange` diffs where `chFrom !== selection.from`) are
  // accurately detected by `canApplyInlineInputRule` and `isCodeMarkedBlockTrigger`.
  ctx.update(editorStateOptionsCtx, (prev) => (options) => {
    const next = prev(options);
    for (const plugin of next.plugins ?? []) {
      if (plugin.spec.key === customInputRulesKey && !wrappedCustomInputRulesPlugins.has(plugin)) {
        wrappedCustomInputRulesPlugins.add(plugin);
        const origHandleTextInput = plugin.props.handleTextInput;
        if (origHandleTextInput) {
          plugin.props.handleTextInput = (view, from, to, text, deflt) => {
            const prevInput = activeTextInput;
            activeTextInput = { state: view.state, from };
            try {
              return origHandleTextInput.call(plugin, view, from, to, text, deflt);
            } finally {
              activeTextInput = prevInput;
            }
          };
        }
      }
    }
    return next;
  });
}
