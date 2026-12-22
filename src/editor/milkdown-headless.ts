import {
  Editor,
  defaultValueCtx,
  editorViewCtx,
  editorViewOptionsCtx,
  remarkStringifyOptionsCtx,
  rootCtx,
  serializerCtx,
} from '@milkdown/kit/core';
import { clipboard } from '@milkdown/kit/plugin/clipboard';
import { history, redoCommand, undoCommand } from '@milkdown/kit/plugin/history';
import { trailing } from '@milkdown/kit/plugin/trailing';
import {
  codeBlockSchema,
  createCodeBlockCommand,
  headingIdGenerator,
  htmlSchema,
  imageSchema,
  inlineCodeSchema,
  insertHrCommand,
  insertImageCommand,
  linkSchema,
  listItemSchema,
  toggleEmphasisCommand,
  toggleInlineCodeCommand,
  toggleStrongCommand,
  turnIntoTextCommand,
  wrapInBlockquoteCommand,
  wrapInBulletListCommand,
  wrapInOrderedListCommand,
} from '@milkdown/kit/preset/commonmark';
import { insertTableCommand, toggleStrikethroughCommand } from '@milkdown/kit/preset/gfm';
import { lift } from '@milkdown/kit/prose/commands';
import { closeHistory, isHistoryTransaction } from '@milkdown/kit/prose/history';
import { keymap as proseKeymap } from '@milkdown/kit/prose/keymap';
import { DOMSerializer, type Mark } from '@milkdown/kit/prose/model';
import {
  NodeSelection,
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
  type Transaction,
} from '@milkdown/kit/prose/state';
import {
  CellSelection,
  goToNextCell,
  isInTable,
  selectedRect,
} from '@milkdown/kit/prose/tables';
import { ReplaceStep } from '@milkdown/kit/prose/transform';
import { Decoration, DecorationSet, type EditorView as ProseEditorView } from '@milkdown/kit/prose/view';
import { $prose, $view, callCommand, getMarkdown } from '@milkdown/kit/utils';
import { desktopApi, resolveMdAssetUrl } from '../bridge/tauri-api';
import { escapeBlockBoundary, resolveOuterAfterPos } from './block-escape';
import { COMMON_EDITOR_CONTENT_ATTRS } from './cm6-theme';
import { CodeBlockCm6NodeView } from './codeblock-cm6-nodeview';
import {
  createFrontmatterViewPlugin,
  frontmatterSchema,
  remarkFrontmatterPlugin,
} from './frontmatter-plugin';
import { HeadingLevelPicker } from './heading-picker';
import { SafeHtmlNodeView } from './html-nodeview';
import {
  sanitizeHtmlHref,
  sanitizeHtmlImageSrc,
  sanitizeRawHtml,
  unwrapHtmlNodesForExport,
} from './html-sanitizer';
import type { ImeAndInputGuard } from './ime-guard';
import { SafeImageNodeView } from './image-nodeview';
import { InlineLinkPopover } from './link-popover';
import {
  buildUniqueHeadingIds,
  findHeadingIndexForAnchor,
  slugifyHeadingText,
} from './markdown-utils';
import {
  createMathViewPlugins,
  insertMathBlockCommand,
  mathBlockInputRule,
  mathBlockSchema,
  MathDraftRegistry,
  mathInlineInputRule,
  mathInlineSchema,
  remarkMathPlugin,
  renderLatexSafe,
} from './math-plugin';
import { renderMermaidDiagram } from './mermaid-renderer';
import {
  buildStaticTocNavElement,
  createTocViewPlugins,
  extractProseHeadingText,
  type InlineTocHeading,
  InlineTocRegistry,
  remarkTocBlockPlugin,
  tocBlockSchema,
} from './toc-plugin';
import { stripMarkdownSyntaxForSearchMatch } from './global-search-utils';
import {
  clearProseMirrorJumpHighlight,
  createProseMirrorJumpHighlightPlugin,
  createProseMirrorSearchPlugin,
  jumpToProseMirrorSearchMatch,
  replaceInProseMirror,
  type SearchJumpTarget,
  type SearchQuerySpec,
  updateProseMirrorSearch,
} from './search-highlight';
import { TableFloatingToolbar } from './table-toolbar';
import {
  ESCAPABLE_INLINE_MARKS,
  type PairedDelimiterAnchor,
  buildErgonomicCommonmark,
  buildErgonomicGfm,
  configureWysiwygErgonomics,
  createEndOfLineMarkEscapePlugin,
  createGhostStoredMarksCleanupPlugin,
  detectPairedInlineDelimiterAnchor,
  flexibleEmphasisStarInputRule,
  flexibleStrongStarInputRule,
  handleEmptyListItemEnter,
  handleInlineMathBackspace,
  handleListGapBackspaceAutoJoin,
  handleListItemBackspace,
  handleOpeningMarkBackspace,
  handlePendingInlineMarkBackspace,
  handleSmartClearFormatting,
  handleSmartHeadingToggle,
  handleSmartInlineMarkToggle,
  handleSmartListDelete,
  handleSmartListOrParagraphTab,
  handleSmartListToggle,
  handleStableShiftEnter,
  handleTableBoundaryDeleteGuard,
  handleTableCellEnter,
  insertTableRowAfterAndFocusColumn,
  isPureTextParagraphAtEnd,
  liveLinkInputRule,
  pureTextCodeBlockInputRule,
  resolveCaretLinkEdge,
  spaceHrInputRule,
  strictStrikethroughInputRule,
  tryConvertPairedInlineDelimiterAtAnchor,
  tryConvertPairedInlineDelimiterInput,
  wordBoundedEmphasisUnderscoreInputRule,
  wordBoundedStrongUnderscoreInputRule,
} from './wysiwyg-ergonomics';

export { handleListItemBackspace };

const focusBlockKey = new PluginKey<DecorationSet>('typeveilFocusActiveBlock');
const calloutBlockKey = new PluginKey<DecorationSet>('typeveilCalloutBlocks');
const liveSyntaxKey = new PluginKey<DecorationSet>('typeveilLiveSyntaxReveal');
const INLINE_SYNTAX_MARKS = new Set(['inlineCode', 'strong', 'emphasis', 'strike_through']);

const INLINE_SYNTAX_META: Record<string, { token: string; cls: string; order: number }> = {
  strong: { token: '**', cls: 'typeveil-active-mark-strong', order: 0 },
  emphasis: { token: '*', cls: 'typeveil-active-mark-em', order: 1 },
  strike_through: { token: '~~', cls: 'typeveil-active-mark-strike', order: 2 },
  inlineCode: { token: '`', cls: 'typeveil-active-mark-code', order: 3 },
};

const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

function firstGraphemeLength(text: string): number {
  if (!text) return 0;
  if (graphemeSegmenter) {
    for (const seg of graphemeSegmenter.segment(text)) {
      return seg.segment.length;
    }
  }
  const cp = text.codePointAt(0);
  return cp !== undefined && cp > 0xffff ? 2 : 1;
}

function collectInlineMarkNames(marks: readonly { type: { name: string } }[]): Set<string> {
  const names = new Set<string>();
  for (const m of marks) {
    if (INLINE_SYNTAX_MARKS.has(m.type.name)) {
      names.add(m.type.name);
    }
  }
  return names;
}

function collectEscapableMarks(marks: readonly Mark[]): Mark[] {
  return marks.filter((m) => ESCAPABLE_INLINE_MARKS.has(m.type.name));
}

export type RichOrSourceCommand =
  | 'undo'
  | 'redo'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'h4'
  | 'h5'
  | 'h6'
  | 'paragraph'
  | 'table'
  | 'codeblock'
  | 'mathblock'
  | 'quote'
  | 'ul'
  | 'ol'
  | 'task'
  | 'hr'
  | 'bold'
  | 'italic'
  | 'strike'
  | 'inline_code'
  | 'link'
  | 'clear_format'
  | 'table_add_row'
  | 'table_del_row'
  | 'table_add_col'
  | 'table_del_col';

export interface MilkdownHeadlessCallbacks {
  initialMarkdown: string;
  initialAnchorBlock?: number;
  initialAnchorRatio?: number;
  initialPmPos?: number | null;
  initialScrollTop?: number;
  initialScrollRatio?: number;
  imeGuard: ImeAndInputGuard;
  getDocToken: () => string | null;
  isTypewriterEnabled: () => boolean;
  onUserMarkdownChange: (markdown: string) => void;
  onActiveHeadingChange: (headingIdx: number) => void;
  onPasteImageFile: (file: File) => void;
  onDraftDirtyChange?: (token: symbol, dirty: boolean) => void;
  onViewActivity?: () => void;
  onSearchStatsChange?: (stats: { total: number; activeIndex: number }) => void;
  onJumpHighlightChange?: (active: boolean) => void;
}

function isCodeBlockFocused(view: ProseEditorView): boolean {
  const activeEl = view.root.activeElement;
  const block = activeEl instanceof Element ? activeEl.closest('.typeveil-codeblock') : null;
  return Boolean(block && view.dom.contains(block));
}

export class MilkdownHeadlessController {
  private editor: Editor | null = null;
  private popover: InlineLinkPopover | null = null;
  private tableToolbar: TableFloatingToolbar | null = null;
  private headingPicker: HeadingLevelPicker | null = null;
  private mathDrafts = new MathDraftRegistry();
  private inlineToc = new InlineTocRegistry();
  private proseHost: HTMLDivElement | null = null;
  private mountEl: HTMLElement;
  private callbacks: MilkdownHeadlessCallbacks;
  private destroyed = false;
  private created = false;
  private readyForMutations = false;
  private pendingDocSync = false;
  private initialCanonicalMd = '';
  private lastCanonicalMd = '';
  private lastEffectiveMd = '';
  private typewriterRaf: number | null = null;
  private detachDomListeners: (() => void) | null = null;
  private detachScrollRestore: (() => void) | null = null;
  private restoringScroll = false;

  constructor(mountEl: HTMLElement, callbacks: MilkdownHeadlessCallbacks) {
    this.mountEl = mountEl;
    this.callbacks = callbacks;
    this.lastEffectiveMd = callbacks.initialMarkdown;
  }

  async init(): Promise<void> {
    const proseHost = document.createElement('div');
    proseHost.className = 'typeveil-rich-host';
    this.proseHost = proseHost;
    this.mountEl.appendChild(proseHost);

    const popover = new InlineLinkPopover(
      this.mountEl,
      this.callbacks.onDraftDirtyChange,
      (hash) => {
        this.scrollToHeadingAnchor(hash);
      },
    );
    this.popover = popover;

    const tableToolbar = new TableFloatingToolbar(this.mountEl);
    this.tableToolbar = tableToolbar;

    const headingPicker = new HeadingLevelPicker(this.mountEl);
    this.headingPicker = headingPicker;

    const codeBlockViewPlugin = $view(
      codeBlockSchema.node,
      () => (node, view, getPos, decorations, innerDecorations) =>
        new CodeBlockCm6NodeView(node, view, getPos, decorations, innerDecorations),
    );

    const safeImageViewPlugin = $view(
      imageSchema.node,
      () => (node, view, getPos) =>
        new SafeImageNodeView(
          node,
          view,
          getPos,
          this.callbacks.getDocToken,
          this.mathDrafts,
          this.callbacks.onDraftDirtyChange,
        ),
    );

    const safeHtmlViewPlugin = $view(
      htmlSchema.node,
      () => (node, view, getPos) =>
        new SafeHtmlNodeView(
          node,
          view,
          getPos,
          this.callbacks.getDocToken,
          this.callbacks.imeGuard,
          this.mathDrafts,
          this.callbacks.onDraftDirtyChange,
          (hash) => {
            this.scrollToHeadingAnchor(hash);
          },
        ),
    );

    const frontmatterViewPlugin = createFrontmatterViewPlugin(
      this.callbacks.imeGuard,
      this.mathDrafts,
      this.callbacks.onDraftDirtyChange,
    );

    const [tocViewPlugin, tocSyncPlugin] = createTocViewPlugins(this.inlineToc, (headingIdx) => {
      this.scrollToHeadingIndex(headingIdx);
    });

    const [mathInlineView, mathBlockView, mathPrevHeadPlugin] = createMathViewPlugins(
      this.callbacks.imeGuard,
      this.mathDrafts,
      this.callbacks.onDraftDirtyChange,
    );

    interface ActiveCompositionSession {
      id: number;
      phase: 'composing' | 'blurred' | 'ended';
      earlyTailHistoryId: number | null;
      inInlineCode: boolean;
      initialInlineCodeMarks: readonly Mark[];
      compFrom: number;
      compTo: number;
      pairedAnchor: PairedDelimiterAnchor | null;
      pendingPairedHistorySplit: boolean;
      pairedCompositionId: number | null;
    }

    const PURE_MODIFIER_KEYS = new Set([
      'Shift',
      'Control',
      'Alt',
      'Meta',
      'CapsLock',
      'Dead',
    ]);

    let lastHeadingHashBumpAt = 0;
    let suppressInlineCodeCont = false;
    let nextCompSessionId = 0;
    let activeComp: ActiveCompositionSession | null = null;
    const inlineCodeContMeta = 'typeveilInlineCodeCont';

    const isPasteDropPointerTr = (tr: Transaction): boolean => {
      const ui = tr.getMeta('uiEvent');
      return Boolean(tr.getMeta('pointer') || tr.getMeta('paste') || ui === 'paste' || ui === 'drop');
    };

    const isHistoryPlaybackTr = (tr: Transaction): boolean =>
      isHistoryTransaction(tr) || Boolean(tr.getMeta('history$'));

    const getPositiveCompMeta = (tr: Transaction): number | null => {
      const meta = tr.getMeta('composition');
      return typeof meta === 'number' && meta > 0 ? meta : null;
    };

    const isCompositionHistoryRootTr = (tr: Transaction): boolean =>
      tr.docChanged &&
      tr.getMeta('addToHistory') !== false &&
      !tr.getMeta('appendedTransaction') &&
      !isHistoryPlaybackTr(tr) &&
      !isPasteDropPointerTr(tr) &&
      getPositiveCompMeta(tr) !== null;

    const isEarlyClearedTailCommit = (
      tr: Transaction,
      prevState: EditorState,
      comp: ActiveCompositionSession,
    ): boolean => {
      if (
        comp.earlyTailHistoryId === null ||
        comp.phase === 'blurred' ||
        getPositiveCompMeta(tr) !== null ||
        !tr.docChanged ||
        tr.getMeta('addToHistory') === false ||
        Boolean(tr.getMeta('appendedTransaction')) ||
        isHistoryPlaybackTr(tr) ||
        isPasteDropPointerTr(tr) ||
        Boolean(tr.getMeta(inlineCodeContMeta)) ||
        Boolean(tr.getMeta(liveSyntaxKey))
      ) {
        return false;
      }
      if (comp.compFrom < 0 || comp.compTo > prevState.doc.content.size || comp.compFrom > comp.compTo) {
        return false;
      }
      const $initFrom = prevState.doc.resolve(comp.compFrom);
      const $initTo = prevState.doc.resolve(comp.compTo);
      if (!$initFrom.sameParent($initTo) || !$initFrom.parent.isTextblock) {
        return false;
      }
      let curFrom = comp.compFrom;
      let curTo = comp.compTo;
      for (let i = 0; i < tr.steps.length; i++) {
        const step = tr.steps[i];
        if (!(step instanceof ReplaceStep)) return false;
        if (step.slice.openStart !== 0 || step.slice.openEnd !== 0) return false;
        let allText = true;
        step.slice.content.forEach((child) => {
          if (!child.isText) allText = false;
        });
        if (!allText) return false;
        if (step.from < curFrom || step.to > curTo) return false;
        const map = tr.mapping.maps[i];
        const nextDoc = tr.docs[i + 1] ?? tr.doc;
        curFrom = Math.max(0, Math.min(map.map(curFrom, -1), nextDoc.content.size));
        curTo = Math.max(curFrom, Math.min(map.map(curTo, 1), nextDoc.content.size));
        const $nextFrom = nextDoc.resolve(curFrom);
        const $nextTo = nextDoc.resolve(curTo);
        if (!$nextFrom.sameParent($nextTo) || !$nextFrom.parent.isTextblock) {
          return false;
        }
      }
      return true;
    };

    const isOuterImeComposing = (view?: ProseEditorView): boolean =>
      Boolean(
        activeComp &&
          activeComp.phase !== 'blurred' &&
          this.callbacks.imeGuard.isComposing &&
          (!view || !isCodeBlockFocused(view)),
      );

    const markSuppressInlineCodeContForTick = () => {
      suppressInlineCodeCont = true;
      queueMicrotask(() => {
        suppressInlineCodeCont = false;
      });
    };

    const addTableRowOrExitBlockShortcut: Parameters<typeof proseKeymap>[0][string] = (
      state,
      dispatch,
      view,
    ) => {
      if (isInTable(state)) {
        // Typeveil table shortcut: Ctrl/Cmd+Enter inserts a new row below and focuses its first cell in one transaction.
        return insertTableRowAfterAndFocusColumn(state, dispatch, 'first');
      }
      if (state.selection instanceof NodeSelection && state.selection.node.isBlock && view) {
        if (!dispatch) return true;
        return escapeBlockBoundary(view, state.selection.from, 'after', 'exit', true);
      }
      return false;
    };

    const handleBackspaceKey: Parameters<typeof proseKeymap>[0][string] = (state, dispatch) => {
      if (handlePendingInlineMarkBackspace(state, dispatch)) {
        return true;
      }
      if (handleOpeningMarkBackspace(state, dispatch)) {
        return true;
      }
      const { $from, empty } = state.selection;
      // Typeveil behavior: Backspace at start of heading steps level down (### -> ## -> # -> paragraph)
      // even when the heading sits immediately below a table (after stepping down to paragraph, Backspace enters table).
      if (empty && $from.parentOffset === 0 && $from.parent.type.name === 'heading') {
        const curLevel = Number($from.parent.attrs.level) || 1;
        const pos = $from.before($from.depth);
        if (dispatch) {
          if (curLevel > 1) {
            const tr = state.tr.setNodeMarkup(pos, undefined, {
              ...$from.parent.attrs,
              level: curLevel - 1,
            });
            dispatch(tr);
          } else {
            const pType = state.schema.nodes.paragraph;
            if (!pType) return false;
            const tr = state.tr.setNodeMarkup(pos, pType, {});
            dispatch(tr);
          }
        }
        return true;
      }
      if (handleTableBoundaryDeleteGuard('backward', state, dispatch)) {
        return true;
      }
      if (handleInlineMathBackspace(state, dispatch)) {
        return true;
      }
      if (!empty || $from.parentOffset !== 0) return false;
      // Backspace at start of first paragraph inside blockquote lifts cleanly out of blockquote
      if (
        $from.parent.type.name === 'paragraph' &&
        $from.depth >= 2 &&
        $from.node($from.depth - 1).type.name === 'blockquote' &&
        $from.index($from.depth - 1) === 0
      ) {
        return lift(state, dispatch);
      }
      if (handleListItemBackspace(state, dispatch)) {
        return true;
      }
      if (handleListGapBackspaceAutoJoin(state, dispatch)) {
        return true;
      }
      return false;
    };

    const blockquoteExitKeymap = $prose(() =>
      proseKeymap({
        Tab: (state, dispatch) => {
          if (isInTable(state)) {
            // Move to next table cell; if already at the last cell, auto-append a new row in one transaction.
            if (goToNextCell(1)(state, dispatch)) {
              return true;
            }
            return insertTableRowAfterAndFocusColumn(state, dispatch, 'first');
          }
          return handleSmartListOrParagraphTab('indent', state, dispatch);
        },
        'Shift-Tab': (state, dispatch) => {
          if (isInTable(state)) {
            return goToNextCell(-1)(state, dispatch);
          }
          return handleSmartListOrParagraphTab('outdent', state, dispatch);
        },
        'Mod-b': (state, dispatch) => handleSmartInlineMarkToggle('strong', state, dispatch),
        'Mod-i': (state, dispatch) => handleSmartInlineMarkToggle('emphasis', state, dispatch),
        'Mod-Alt-x': (state, dispatch) => handleSmartInlineMarkToggle('strike_through', state, dispatch),
        'Mod-e': (state, dispatch) => handleSmartInlineMarkToggle('inlineCode', state, dispatch),
        'Mod-Alt-1': (state, dispatch) => handleSmartHeadingToggle(1, state, dispatch),
        'Mod-Alt-2': (state, dispatch) => handleSmartHeadingToggle(2, state, dispatch),
        'Mod-Alt-3': (state, dispatch) => handleSmartHeadingToggle(3, state, dispatch),
        'Mod-Alt-4': (state, dispatch) => handleSmartHeadingToggle(4, state, dispatch),
        'Mod-Alt-5': (state, dispatch) => handleSmartHeadingToggle(5, state, dispatch),
        'Mod-Alt-6': (state, dispatch) => handleSmartHeadingToggle(6, state, dispatch),
        'Mod-Alt-7': (state, dispatch) => handleSmartListToggle('ordered', state, dispatch),
        'Mod-Alt-8': (state, dispatch) => handleSmartListToggle('bullet', state, dispatch),
        'Mod-Enter': addTableRowOrExitBlockShortcut,
        'Ctrl-Enter': addTableRowOrExitBlockShortcut,
        'Shift-Enter': (state, dispatch) => handleStableShiftEnter(state, dispatch),
        ArrowUp: (state, dispatch, view) => {
          if (!view) return false;
          if (state.selection instanceof NodeSelection && state.selection.node.isBlock) {
            if (!dispatch) return true;
            return escapeBlockBoundary(
              view,
              state.selection.from,
              'before',
              'arrow',
              state.selection.node.type.name !== 'frontmatter',
            );
          }
          if (!state.selection.empty || !isInTable(state)) return false;
          let rect: ReturnType<typeof selectedRect>;
          try {
            rect = selectedRect(state);
          } catch {
            return false;
          }
          if (rect.top !== 0 || !view.endOfTextblock('up')) return false;
          const { $from } = state.selection;
          for (let d = $from.depth - 1; d >= 1; d--) {
            const anc = $from.node(d);
            if ($from.index(d) !== 0) {
              return false;
            }
            const role = anc.type.spec.tableRole;
            if (role === 'cell' || role === 'header_cell') break;
          }
          const tablePos = rect.tableStart - 1;
          const prevBlock = state.doc.resolve(tablePos).nodeBefore;
          const shouldEscape =
            !prevBlock ||
            prevBlock.type.name === 'frontmatter' ||
            prevBlock.type.name === 'code_block' ||
            prevBlock.type.name === 'math_block' ||
            prevBlock.type.name === 'hr' ||
            prevBlock.type.name === 'toc_block';
          if (!shouldEscape) return false;
          if (!dispatch) return true;
          return escapeBlockBoundary(view, tablePos, 'before', 'arrow', true);
        },
        ArrowDown: (state, dispatch, view) => {
          if (!view) return false;
          if (state.selection instanceof NodeSelection && state.selection.node.isBlock) {
            if (!dispatch) return true;
            return escapeBlockBoundary(view, state.selection.from, 'after', 'arrow', true);
          }
          if (!state.selection.empty || !isInTable(state)) return false;
          let rect: ReturnType<typeof selectedRect>;
          try {
            rect = selectedRect(state);
          } catch {
            return false;
          }
          if (rect.bottom < rect.map.height || !view.endOfTextblock('down')) return false;
          // In multi-block cells (e.g. cell containing multiple paragraphs/lists), only escape on the last block.
          const { $from } = state.selection;
          for (let d = $from.depth - 1; d >= 1; d--) {
            const anc = $from.node(d);
            if ($from.indexAfter(d) !== anc.childCount) {
              return false;
            }
            const role = anc.type.spec.tableRole;
            if (role === 'cell' || role === 'header_cell') break;
          }
          const tablePos = rect.tableStart - 1;
          const outerAfterPos = resolveOuterAfterPos(state.doc, tablePos + rect.table.nodeSize);
          const nextNode =
            outerAfterPos < state.doc.content.size
              ? state.doc.resolve(outerAfterPos).nodeAfter
              : null;
          const shouldEscape =
            outerAfterPos >= state.doc.content.size ||
            nextNode?.type.name === 'code_block' ||
            nextNode?.type.name === 'math_block';
          if (!shouldEscape) return false;
          if (!dispatch) return true;
          return escapeBlockBoundary(view, tablePos, 'after', 'arrow', true);
        },
        ArrowRight: (state, dispatch) => {
          const { $from, empty } = state.selection;
          if (!empty || !$from.parent.isTextblock || $from.textOffset !== 0) return false;
          const inlineCodeType = state.schema.marks.inlineCode;
          const isEndedCodeCompAtCaret = Boolean(
            inlineCodeType &&
              activeComp?.phase === 'ended' &&
              activeComp.inInlineCode &&
              $from.pos === activeComp.compTo,
          );
          const pendingCodeMarks =
            isEndedCodeCompAtCaret && state.storedMarks === null
              ? $from.nodeBefore?.isText && inlineCodeType!.isInSet($from.nodeBefore.marks)
                ? $from.nodeBefore.marks
                : activeComp!.compFrom === activeComp!.compTo &&
                    activeComp!.initialInlineCodeMarks.length > 0
                  ? activeComp!.initialInlineCodeMarks
                  : null
              : null;
          const activeMarks = pendingCodeMarks
            ? [...pendingCodeMarks, ...$from.marks().filter((m) => !m.isInSet(pendingCodeMarks))]
            : (state.storedMarks ?? $from.marks());
          const activeEscapable = collectEscapableMarks(activeMarks);
          const afterMarks = $from.nodeAfter?.isText ? $from.nodeAfter.marks : [];
          const afterEscapable = collectEscapableMarks(afterMarks);
          const linkType = state.schema.marks.link;
          const linkEdge = linkType ? resolveCaretLinkEdge(state, linkType) : null;

          // 0. Non-inclusive link natural right edge (`storedMarks === null`, popover visible):
          // explicitly materialize `storedMarks` excluding `link` so popover hides in place.
          if (linkEdge?.atNaturalRightEdge) {
            if (dispatch) {
              const nextMarks = activeMarks.filter(
                (m) =>
                  m.type !== linkType &&
                  (!ESCAPABLE_INLINE_MARKS.has(m.type.name) || Boolean(m.isInSet(afterMarks))),
              );
              if (isEndedCodeCompAtCaret && activeComp && !inlineCodeType?.isInSet(nextMarks)) {
                activeComp.inInlineCode = false;
              }
              dispatch(state.tr.setStoredMarks(nextMarks));
            }
            return true;
          }

          // 1. Typora-style right-edge escape: exit active inline/link mark(s) not continued on the right.
          if (activeEscapable.some((m) => !m.isInSet(afterMarks))) {
            if (dispatch) {
              const nextMarks = activeMarks.filter(
                (m) => !ESCAPABLE_INLINE_MARKS.has(m.type.name) || Boolean(m.isInSet(afterMarks)),
              );
              if (isEndedCodeCompAtCaret && activeComp && !inlineCodeType?.isInSet(nextMarks)) {
                activeComp.inInlineCode = false;
              }
              dispatch(state.tr.setStoredMarks(nextMarks));
            }
            return true;
          }

          // 2. Step into an adjacent inline/link mark on the right from outside its opening delimiter.
          if (afterEscapable.some((m) => !m.isInSet(activeMarks))) {
            if (dispatch) {
              dispatch(state.tr.setStoredMarks(afterMarks));
            }
            return true;
          }

          return false;
        },
        ArrowLeft: (state, dispatch) => {
          const { $from, empty } = state.selection;
          if (!empty || !$from.parent.isTextblock) return false;

          // 0. Left-edge symmetry: stepping left across the first grapheme of a marked text segment
          // lands INSIDE its opening delimiter first instead of jumping outside (including block-start inlineCode).
          if ($from.textOffset > 0) {
            const curIdx = $from.index();
            const curNode = $from.parent.maybeChild(curIdx);
            const prevNode = curIdx > 0 ? $from.parent.maybeChild(curIdx - 1) : null;
            if (curNode?.isText && curNode.text && $from.textOffset === firstGraphemeLength(curNode.text)) {
              const prevMarks = prevNode?.isText ? prevNode.marks : [];
              const curEscapable =
                curIdx > 0
                  ? collectEscapableMarks(curNode.marks)
                  : curNode.marks.filter((m) => m.type.name === 'inlineCode');
              if (curEscapable.some((m) => !m.isInSet(prevMarks))) {
                if (dispatch) {
                  const boundaryPos = $from.pos - $from.textOffset;
                  const tr = state.tr
                    .setSelection(TextSelection.create(state.doc, boundaryPos))
                    .setStoredMarks(curNode.marks);
                  dispatch(tr);
                }
                return true;
              }
            }
            return false;
          }

          if ($from.textOffset !== 0) return false;
          const activeMarks = state.storedMarks ?? $from.marks();
          const activeEscapable = collectEscapableMarks(activeMarks);
          const beforeMarks = $from.nodeBefore?.isText ? $from.nodeBefore.marks : [];
          const beforeEscapable = collectEscapableMarks(beforeMarks);
          const linkType = state.schema.marks.link;
          const linkEdge = linkType ? resolveCaretLinkEdge(state, linkType) : null;

          // 1. Typora-style left-edge escape: exit active inline/link mark(s) not present on the left.
          if (activeEscapable.some((m) => !m.isInSet(beforeMarks))) {
            if (dispatch) {
              const nextMarks = activeMarks.filter(
                (m) => !ESCAPABLE_INLINE_MARKS.has(m.type.name) || Boolean(m.isInSet(beforeMarks)),
              );
              dispatch(state.tr.setStoredMarks(nextMarks));
            }
            return true;
          }

          // 2. Re-enter an adjacent inline/link mark on the left from outside its closing delimiter.
          // Skip burning a keystroke on a non-inclusive link's natural right edge (popover already open).
          const effectiveActiveForLeftReentry = linkEdge?.atNaturalRightEdge
            ? [...activeMarks, linkEdge.mark]
            : activeMarks;
          if (beforeEscapable.some((m) => !m.isInSet(effectiveActiveForLeftReentry))) {
            if (dispatch) {
              dispatch(state.tr.setStoredMarks(beforeMarks));
            }
            return true;
          }

          // 3. Single-grapheme marked segment on the left (e.g. `foo **x|**`, `foo `x|``, or block-start `` `x|` ``):
          // stop inside its opening delimiter first instead of jumping directly outside.
          const beforeNode = $from.nodeBefore;
          if (
            beforeNode?.isText &&
            beforeNode.text &&
            beforeNode.text.length === firstGraphemeLength(beforeNode.text) &&
            $from.index() >= 1
          ) {
            const beforeIdx = $from.index() - 1;
            const prevBeforeNode = beforeIdx > 0 ? $from.parent.maybeChild(beforeIdx - 1) : null;
            const prevBeforeMarks = prevBeforeNode?.isText ? prevBeforeNode.marks : [];
            const candidateMarks =
              beforeIdx > 0
                ? beforeEscapable
                : beforeEscapable.filter((m) => m.type.name === 'inlineCode');
            if (candidateMarks.some((m) => !m.isInSet(prevBeforeMarks))) {
              if (dispatch) {
                const targetPos = $from.pos - beforeNode.nodeSize;
                const tr = state.tr
                  .setSelection(TextSelection.create(state.doc, targetPos))
                  .setStoredMarks(beforeNode.marks);
                dispatch(tr);
              }
              return true;
            }
          }

          return false;
        },
        Enter: (state, dispatch, view) => {
          const { selection } = state;
          // Never allow Enter on a selected frontmatter node to insert a paragraph above pos 0.
          if (selection instanceof NodeSelection && selection.node.type.name === 'frontmatter') {
            if (!dispatch) return true;
            return view ? escapeBlockBoundary(view, selection.from, 'after', 'exit', true) : true;
          }
          if (handleTableCellEnter(state, dispatch)) {
            return true;
          }
          const { $from, empty } = selection;
          if (!empty) return false;
          if (handleEmptyListItemEnter(state, dispatch)) {
            return true;
          }
          // Empty heading + Enter -> convert cleanly to normal paragraph (Typeveil behavior)
          if ($from.parent.type.name === 'heading' && $from.parent.content.size === 0) {
            const pType = state.schema.nodes.paragraph;
            if (pType && dispatch) {
              const pos = $from.before($from.depth);
              const tr = state.tr.setNodeMarkup(pos, pType, {});
              dispatch(tr.scrollIntoView());
              return true;
            }
          }

          // Typeveil Enter-triggered block shorthands on pure unformatted top-level paragraphs at line end:
          // ```lang + Enter, $$ + Enter, ---/*** /___ + Enter, [TOC] + Enter, | col1 | col2 | + Enter
          if (isPureTextParagraphAtEnd(state)) {
            const lineText = $from.parent.textContent;
            const pos = $from.before(1);
            const endPos = pos + $from.parent.nodeSize;

            // 1. ```lang + Enter -> Fenced Code Block
            const fenceMatch = lineText.match(/^```([a-zA-Z0-9_+#.-]*)\s*$/);
            if (fenceMatch) {
              const codeType = state.schema.nodes.code_block;
              if (codeType) {
                if (dispatch) {
                  const node = codeType.create({ language: fenceMatch[1] || '' });
                  const tr = state.tr.replaceWith(pos, endPos, node);
                  tr.setSelection(NodeSelection.create(tr.doc, pos));
                  dispatch(tr.scrollIntoView());
                }
                return true;
              }
            }

            // 2. $$ + Enter -> Math Block
            if (/^\$\$\s*$/.test(lineText)) {
              const mathType = state.schema.nodes.math_block;
              if (mathType) {
                if (dispatch) {
                  const node = mathType.create({ value: '' });
                  const tr = state.tr.replaceWith(pos, endPos, node);
                  tr.setSelection(NodeSelection.create(tr.doc, pos));
                  dispatch(tr.scrollIntoView());
                }
                return true;
              }
            }

            // 3. --- / *** / ___ + Enter -> Horizontal Rule + fresh paragraph below
            if (/^(?:-{3,}|\*{3,}|_{3,})\s*$/.test(lineText)) {
              const hrType = state.schema.nodes.hr;
              const pType = state.schema.nodes.paragraph;
              if (hrType && pType) {
                if (dispatch) {
                  const hrNode = hrType.create();
                  const pNode = pType.create();
                  const tr = state.tr.replaceWith(pos, endPos, [hrNode, pNode]);
                  tr.setSelection(TextSelection.create(tr.doc, pos + hrNode.nodeSize + 1));
                  dispatch(tr.scrollIntoView());
                }
                return true;
              }
            }

            // 3b. [TOC] / [toc] + Enter -> Inline Table of Contents + fresh paragraph below
            if (/^\s*\[toc\]\s*$/i.test(lineText)) {
              const tocType = state.schema.nodes.toc_block;
              const pType = state.schema.nodes.paragraph;
              if (tocType && pType) {
                if (dispatch) {
                  const tocNode = tocType.create();
                  const pNode = pType.create();
                  const tr = state.tr.replaceWith(pos, endPos, [tocNode, pNode]);
                  tr.setSelection(TextSelection.create(tr.doc, pos + tocNode.nodeSize + 1));
                  dispatch(tr.scrollIntoView());
                }
                return true;
              }
            }

            // 4. | col1 | col2 | + Enter -> GFM Table with headers + empty body row
            const trimmedPipe = lineText.trim();
            if (/^\|.+\|$/.test(trimmedPipe)) {
              const rawCells = trimmedPipe
                .slice(1, -1)
                .split('|')
                .map((s) => s.trim());
              const isAllDashes = rawCells.every((c) => /^:?-{2,}:?$/.test(c));
              if (rawCells.length >= 2 && rawCells.length <= 12 && !isAllDashes) {
                const { table, table_header_row, table_header, table_row, table_cell, paragraph } =
                  state.schema.nodes;
                if (table && table_header_row && table_header && table_row && table_cell && paragraph) {
                  if (dispatch) {
                    const headerCells = rawCells.map((txt) =>
                      table_header.create(
                        { alignment: 'left' },
                        paragraph.create(null, txt ? state.schema.text(txt) : undefined),
                      ),
                    );
                    const bodyCells = rawCells.map(() =>
                      table_cell.create({ alignment: 'left' }, paragraph.create()),
                    );
                    const headerRowNode = table_header_row.create(null, headerCells);
                    const bodyRowNode = table_row.create(null, bodyCells);
                    const tableNode = table.create(null, [headerRowNode, bodyRowNode]);
                    const tr = state.tr.replaceWith(pos, endPos, tableNode);
                    // Focus first empty body cell ready for immediate typing.
                    const firstBodyCellPos = pos + 1 + headerRowNode.nodeSize + 2;
                    tr.setSelection(
                      TextSelection.near(
                        tr.doc.resolve(Math.min(firstBodyCellPos, tr.doc.content.size)),
                        1,
                      ),
                    );
                    dispatch(tr.scrollIntoView());
                  }
                  return true;
                }
              }
            }
          }

          if ($from.parent.type.name !== 'paragraph' || $from.parent.content.size > 0) {
            return false;
          }
          if ($from.depth >= 2 && $from.node($from.depth - 1).type.name === 'blockquote') {
            const indexInQuote = $from.index($from.depth - 1);
            const quoteChildCount = $from.node($from.depth - 1).childCount;
            if (indexInQuote === quoteChildCount - 1) {
              return lift(state, dispatch);
            }
          }
          return false;
        },
        Backspace: handleBackspaceKey,
        'Mod-Backspace': (state, dispatch) => handleTableBoundaryDeleteGuard('backward', state, dispatch),
        'Shift-Backspace': (state, dispatch) => handleTableBoundaryDeleteGuard('backward', state, dispatch),
        Delete: (state, dispatch, view) =>
          handlePendingInlineMarkBackspace(state, dispatch) ||
          handleTableBoundaryDeleteGuard('forward', state, dispatch) ||
          handleSmartListDelete(state, dispatch, view),
        'Mod-Delete': (state, dispatch) => handleTableBoundaryDeleteGuard('forward', state, dispatch),
      }),
    );

    // Live Markdown syntax reveal (Seamless):
    // - Active heading reveals inline `# `..`###### ` via CSS ::before (zero DOM textContent pollution)
    // - Active bold/italic/code/strikethrough reveals muted `**`/`*`/`~`/`` ` `` boundaries around the mark span
    const liveSyntaxRevealPlugin = $prose(() => {
      const buildLiveSyntaxDecos = (state: Parameters<typeof DecorationSet.create>[0] extends never ? never : import('@milkdown/kit/prose/state').EditorState) => {
        const { selection, doc } = state;
        const { $from } = selection;
        const decos: Decoration[] = [];

        if ($from.parent.type.name === 'heading') {
          const hPos = $from.before($from.depth);
          const level = Math.max(1, Math.min(6, Number($from.parent.attrs.level) || 1));
          decos.push(
            Decoration.node(hPos, hPos + $from.parent.nodeSize, {
              class: 'typeveil-active-heading',
              'data-heading-level': String(level),
            }),
          );
        }

        // Inline mark boundary reveal when caret is inside a textblock with active formatting marks
        if ($from.parent.isTextblock && selection.empty) {
          const parentStart = $from.start($from.depth);
          const parentOffset = $from.parentOffset;
          const parent = $from.parent;

          // Collect child text segments with offsets
          const segs: Array<{ from: number; to: number; marks: Set<string> }> = [];
          let cursor = 0;
          parent.forEach((child) => {
            const len = child.nodeSize;
            const markNames = child.isText ? collectInlineMarkNames(child.marks) : new Set<string>();
            segs.push({ from: cursor, to: cursor + len, marks: markNames });
            cursor += len;
          });

          const effectiveInline = collectInlineMarkNames(state.storedMarks ?? $from.marks());
          const intersectInline = (segMarks: Set<string>): Set<string> => {
            const out = new Set<string>();
            for (const name of segMarks) {
              if (effectiveInline.has(name)) out.add(name);
            }
            return out;
          };

          // Strictly inside a marked segment -> always reveal it.
          // At a segment boundary -> reveal only if the mark is actually active at the caret
          // (respecting storedMarks so escaping with ArrowRight/ArrowLeft collapses ** / * immediately).
          let activeIdx = segs.findIndex(
            (s) => parentOffset > s.from && parentOffset < s.to && s.marks.size > 0,
          );
          let activeMarks: Set<string> | null = activeIdx >= 0 ? segs[activeIdx].marks : null;
          if (activeIdx < 0 && effectiveInline.size > 0) {
            const beforeIdx = segs.findIndex((s) => parentOffset === s.to && s.marks.size > 0);
            const afterIdx = segs.findIndex((s) => parentOffset === s.from && s.marks.size > 0);
            const beforeInter = beforeIdx >= 0 ? intersectInline(segs[beforeIdx].marks) : null;
            const afterInter = afterIdx >= 0 ? intersectInline(segs[afterIdx].marks) : null;
            const beforeSize = beforeInter?.size ?? 0;
            const afterSize = afterInter?.size ?? 0;
            if (afterSize > beforeSize && afterInter) {
              activeIdx = afterIdx;
              activeMarks = afterInter;
            } else if (beforeSize > 0 && beforeInter) {
              activeIdx = beforeIdx;
              activeMarks = beforeInter;
            } else if (afterSize > 0 && afterInter) {
              activeIdx = afterIdx;
              activeMarks = afterInter;
            }
          }

          if (activeIdx >= 0 && activeMarks && activeMarks.size > 0) {
            // Expand each active inline mark independently across contiguous segments, then aggregate
            // open/close tokens onto single homogeneous segments so ProseMirror never splits a
            // cross-mark inline decoration into duplicate ::before / ::after pseudo-elements.
            const spans: Array<{
              markName: string;
              startIdx: number;
              endIdx: number;
              span: number;
              order: number;
            }> = [];
            for (const markName of activeMarks) {
              const meta = INLINE_SYNTAX_META[markName];
              if (!meta) continue;
              let startIdx = activeIdx;
              while (startIdx > 0 && segs[startIdx - 1].marks.has(markName)) {
                startIdx--;
              }
              let endIdx = activeIdx;
              while (endIdx + 1 < segs.length && segs[endIdx + 1].marks.has(markName)) {
                endIdx++;
              }
              spans.push({
                markName,
                startIdx,
                endIdx,
                span: endIdx - startIdx,
                order: meta.order,
              });
            }

            // Wider span wraps outside narrower span; equal span uses strong > emphasis > strike > code.
            spans.sort((a, b) => b.span - a.span || a.order - b.order);

            const segOpen = new Map<number, string>();
            const segClose = new Map<number, string>();
            const segClasses = new Map<number, Set<string>>();
            for (const s of spans) {
              const meta = INLINE_SYNTAX_META[s.markName];
              segOpen.set(s.startIdx, `${segOpen.get(s.startIdx) ?? ''}${meta.token}`);
              segClose.set(s.endIdx, `${meta.token}${segClose.get(s.endIdx) ?? ''}`);
              for (let i = s.startIdx; i <= s.endIdx; i++) {
                let clsSet = segClasses.get(i);
                if (!clsSet) {
                  clsSet = new Set<string>();
                  segClasses.set(i, clsSet);
                }
                clsSet.add(meta.cls);
              }
            }

            for (const [segIdx, clsSet] of segClasses) {
              const seg = segs[segIdx];
              const segFrom = parentStart + seg.from;
              const segTo = parentStart + seg.to;
              if (segTo <= segFrom) continue;
              const attrs: Record<string, string> = {
                class: ['typeveil-active-mark', ...Array.from(clsSet)].join(' '),
              };
              const openTok = segOpen.get(segIdx);
              const closeTok = segClose.get(segIdx);
              if (openTok) attrs['data-mark-open'] = openTok;
              if (closeTok) attrs['data-mark-close'] = closeTok;
              decos.push(Decoration.inline(segFrom, segTo, attrs));
            }
          }

          // M8: Show pending inline mark delimiters flanking empty caret (`**|**`) when storedMarks
          // are explicitly armed (e.g. Cmd/Ctrl+B / I / ` before typing). Suppressed while IME is
          // actively composing so WebKit's `deleteCompositionText -> insertFromComposition` never
          // gets interrupted by a `contenteditable="false"` widget injection.
          if (
            !this.callbacks.imeGuard.isComposing &&
            state.storedMarks &&
            state.storedMarks.length > 0
          ) {
            const pendingNames = Array.from(collectInlineMarkNames(state.storedMarks)).filter(
              (name) => !activeMarks || !activeMarks.has(name),
            );
            if (pendingNames.length > 0) {
              pendingNames.sort(
                (a, b) => (INLINE_SYNTAX_META[a]?.order ?? 99) - (INLINE_SYNTAX_META[b]?.order ?? 99),
              );
              const openTok = pendingNames.map((n) => INLINE_SYNTAX_META[n]?.token ?? '').join('');
              const closeTok = [...pendingNames]
                .reverse()
                .map((n) => INLINE_SYNTAX_META[n]?.token ?? '')
                .join('');
              if (openTok) {
                decos.push(
                  Decoration.widget(
                    selection.from,
                    () => {
                      const el = document.createElement('span');
                      el.className = 'typeveil-pending-mark typeveil-pending-mark-open';
                      el.setAttribute('data-mark-open', openTok);
                      el.contentEditable = 'false';
                      el.setAttribute('aria-hidden', 'true');
                      return el;
                    },
                    { side: -1, key: `pending-open-${openTok}` },
                  ),
                  Decoration.widget(
                    selection.from,
                    () => {
                      const img = document.createElement('img');
                      img.className = 'ProseMirror-separator typeveil-pending-mark-caret';
                      img.alt = '';
                      img.setAttribute('contenteditable', 'inherit');
                      img.setAttribute('aria-hidden', 'true');
                      return img;
                    },
                    { side: 0, key: `pending-caret-${openTok}` },
                  ),
                  Decoration.widget(
                    selection.from,
                    () => {
                      const el = document.createElement('span');
                      el.className = 'typeveil-pending-mark typeveil-pending-mark-close';
                      el.setAttribute('data-mark-close', closeTok);
                      el.contentEditable = 'false';
                      el.setAttribute('aria-hidden', 'true');
                      return el;
                    },
                    { side: 1, key: `pending-close-${closeTok}` },
                  ),
                );
              }
            }
          }
        }

        return decos.length > 0 ? DecorationSet.create(doc, decos) : DecorationSet.empty;
      };

      return new Plugin({
        key: liveSyntaxKey,
        state: {
          init: (_, state) => buildLiveSyntaxDecos(state),
          apply: (tr, prev, _oldState, newState) =>
            tr.selectionSet || tr.docChanged || tr.storedMarksSet || tr.getMeta(liveSyntaxKey)
              ? buildLiveSyntaxDecos(newState)
              : prev,
        },
        props: {
          decorations: (state) => liveSyntaxKey.getState(state) ?? DecorationSet.empty,
        },
      });
    });

    // Focus Mode active top-level block decoration (retains last active block when FindBar/Sidebar takes focus).
    const focusModePlugin = $prose(() => {
      let lastTopIndex = 0;
      const computeTopDeco = (doc: Parameters<typeof DecorationSet.create>[0], topIdx: number) => {
        if (doc.childCount === 0) return DecorationSet.empty;
        const idx = Math.max(0, Math.min(topIdx, doc.childCount - 1));
        let offset = 0;
        for (let i = 0; i < idx; i++) {
          offset += doc.child(i).nodeSize;
        }
        const child = doc.child(idx);
        return DecorationSet.create(doc, [
          Decoration.node(offset, offset + child.nodeSize, {
            class: 'typeveil-focus-active-block',
          }),
        ]);
      };
      return new Plugin({
        key: focusBlockKey,
        state: {
          init: (_, state) => {
            lastTopIndex = state.selection.$head.index(0);
            return computeTopDeco(state.doc, lastTopIndex);
          },
          apply: (tr, prev, _oldState, newState) => {
            if (!tr.selectionSet && !tr.docChanged) {
              return prev;
            }
            lastTopIndex = newState.selection.$head.index(0);
            return computeTopDeco(newState.doc, lastTopIndex);
          },
        },
        props: {
          decorations(state) {
            return focusBlockKey.getState(state) ?? DecorationSet.empty;
          },
        },
      });
    });

    const searchPlugin = $prose(() =>
      createProseMirrorSearchPlugin(this.callbacks.onSearchStatsChange),
    );
    const jumpHighlightPlugin = $prose(() =>
      createProseMirrorJumpHighlightPlugin(this.callbacks.onJumpHighlightChange),
    );

    // GitHub-style Callout / Alert decorations (`> [!NOTE]`, `> [!TIP]`, `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`)
    const calloutPlugin = $prose(() => {
      const buildCallouts = (doc: Parameters<typeof DecorationSet.create>[0]) => {
        const decos: Decoration[] = [];
        doc.forEach((node, offset) => {
          if (node.type.name !== 'blockquote') return;
          const firstText = node.firstChild?.textContent?.trimStart() || '';
          const match = firstText.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i);
          if (match) {
            const kind = match[1].toLowerCase();
            decos.push(
              Decoration.node(offset, offset + node.nodeSize, {
                class: `typeveil-callout typeveil-callout-${kind}`,
              }),
            );
          }
        });
        return decos.length > 0 ? DecorationSet.create(doc, decos) : DecorationSet.empty;
      };
      return new Plugin({
        key: calloutBlockKey,
        state: {
          init: (_, s) => buildCallouts(s.doc),
          apply: (tr, prev, _o, n) => (tr.docChanged ? buildCallouts(n.doc) : prev),
        },
        props: {
          decorations: (s) => calloutBlockKey.getState(s) ?? DecorationSet.empty,
        },
      });
    });

    const typeveilInteractionPlugin = $prose((ctx) => {
      const linkType = linkSchema.type(ctx);
      const listItemType = listItemSchema.type(ctx);
      const inlineCodeType = inlineCodeSchema.type(ctx);
      return new Plugin({
        appendTransaction: (transactions, oldState, newState) => {
          const hasDocChanged = transactions.some((tr) => tr.docChanged);
          const hasHistory = transactions.some((tr) => isHistoryPlaybackTr(tr));
          const hasCompMeta = transactions.some((tr) => getPositiveCompMeta(tr) !== null);
          const isCompositionTr =
            hasCompMeta ||
            (Boolean(activeComp && activeComp.phase === 'composing') &&
              this.callbacks.imeGuard.isComposing);
          const hasPasteDropPointer = transactions.some((tr) => isPasteDropPointerTr(tr));
          const hasInlineCodeContMeta = transactions.some((tr) => Boolean(tr.getMeta(inlineCodeContMeta)));

          // Keep active IME composition range & paired-delimiter history state synced across composition doc changes.
          if (activeComp && hasDocChanged && isCompositionTr) {
            for (const tr of transactions) {
              if (!tr.docChanged) continue;
              const maxPos = tr.doc.content.size;
              activeComp.compFrom = Math.max(0, Math.min(tr.mapping.map(activeComp.compFrom, -1), maxPos));
              activeComp.compTo = Math.max(
                activeComp.compFrom,
                Math.min(tr.mapping.map(activeComp.compTo, 1), maxPos),
              );
              if (
                activeComp.pairedAnchor &&
                activeComp.pendingPairedHistorySplit &&
                isCompositionHistoryRootTr(tr)
              ) {
                activeComp.pairedCompositionId = getPositiveCompMeta(tr);
                activeComp.pendingPairedHistorySplit = false;
              }
            }
          }

          // W3: During IME composition inside inlineCode, NEVER call `setStoredMarks` (which triggers
          // ProseMirror's `clearComposition`, breaking `compositionID++` and causing cross-paragraph Undo).
          // Instead, apply `addMark(inlineCode)` to any unmarked text inside the mapped composition range.
          if (
            isCompositionTr &&
            activeComp?.inInlineCode &&
            hasDocChanged &&
            !hasHistory &&
            !suppressInlineCodeCont &&
            !hasInlineCodeContMeta &&
            !hasPasteDropPointer &&
            activeComp.compTo > activeComp.compFrom
          ) {
            const $cFrom = newState.doc.resolve(activeComp.compFrom);
            const $cTo = newState.doc.resolve(activeComp.compTo);
            if (
              $cFrom.sameParent($cTo) &&
              $cFrom.parent.isTextblock &&
              !$cFrom.parent.type.spec.code &&
              $cFrom.parent.type.allowsMarkType(inlineCodeType)
            ) {
              let needsCodeMark = false;
              newState.doc.nodesBetween(activeComp.compFrom, activeComp.compTo, (node) => {
                if (node.isText && !inlineCodeType.isInSet(node.marks)) {
                  needsCodeMark = true;
                  return false;
                }
                return true;
              });
              if (needsCodeMark) {
                const tr = newState.tr
                  .addMark(activeComp.compFrom, activeComp.compTo, inlineCodeType.create())
                  .setMeta(inlineCodeContMeta, true);
                for (let i = transactions.length - 1; i >= 0; i--) {
                  const compMeta = getPositiveCompMeta(transactions[i]);
                  if (compMeta !== null) {
                    tr.setMeta('composition', compMeta);
                    break;
                  }
                }
                return tr;
              }
            }
          }

          // P0-3 + M8: Non-IME stateless inlineCode continuation derived from `oldState` (since inlineCode is
          // `inclusive: false`). Preserves typing after Ctrl+`, ArrowLeft/ArrowRight step-in, paired `` `|` ``,
          // partial Backspace inside inlineCode, and heading ID sync (`setNodeMarkup`); never steals
          // paste/drop/undo/pointer/natural right-edge typing or final-char M7 cleanup.
          if (
            !isCompositionTr &&
            hasDocChanged &&
            !hasHistory &&
            !suppressInlineCodeCont &&
            !hasInlineCodeContMeta &&
            !hasPasteDropPointer
          ) {
            const wasInlineCodeActive =
              oldState.selection.empty &&
              (oldState.storedMarks ?? oldState.selection.$from.marks()).some(
                (m) => m.type === inlineCodeType,
              );
            const explicitlyClearedCode = transactions.some(
              (tr) =>
                tr.storedMarksSet &&
                !(tr.storedMarks ?? []).some((m) => m.type === inlineCodeType),
            );
            const alreadyActive =
              newState.selection.empty &&
              (newState.storedMarks ?? newState.selection.$from.marks()).some(
                (m) => m.type === inlineCodeType,
              );
            if (wasInlineCodeActive && !explicitlyClearedCode && !alreadyActive && newState.selection.empty) {
              const { $from } = newState.selection;
              if (
                $from.parent.isTextblock &&
                $from.nodeBefore?.isText &&
                $from.nodeBefore.marks.some((m) => m.type === inlineCodeType)
              ) {
                return newState.tr
                  .setStoredMarks($from.nodeBefore.marks)
                  .setMeta('addToHistory', false)
                  .setMeta(inlineCodeContMeta, true);
              }
            }
          }

          // Typeveil task list ergonomics: pressing Enter on a checked task `- [x] done|` creates
          // a NEW unchecked task `- [ ] |` instead of inheriting `checked: true`.
          if (!hasDocChanged) return null;
          if (hasHistory) return null;
          if (newState.doc.content.size <= oldState.doc.content.size) return null;
          const { $from, empty } = newState.selection;
          if (!empty || $from.parent.content.size !== 0) return null;
          for (let d = $from.depth; d >= 2; d--) {
            const node = $from.node(d);
            if (node.type === listItemType && node.attrs.checked === true) {
              const idxInList = $from.index(d - 1);
              const listNode = $from.node(d - 1);
              const prevItem = idxInList > 0 ? listNode.child(idxInList - 1) : null;
              if (prevItem && prevItem.type === listItemType && prevItem.attrs.checked === true) {
                const liPos = $from.before(d);
                return newState.tr.setNodeMarkup(liPos, undefined, {
                  ...node.attrs,
                  checked: false,
                });
              }
              break;
            }
          }
          return null;
        },
        view: () => ({
          update: (view, prevState) => {
            if (!this.callbacks.imeGuard.isComposing) {
              popover.inspectSelection(view, linkType);
              tableToolbar.syncPosition(view);
              headingPicker.syncPosition(view);
              if (!view.state.selection.eq(prevState.selection)) {
                this.reportActiveHeadingFromSelection(view);
                if (this.readyForMutations) {
                  this.callbacks.onViewActivity?.();
                }
              }
            }
            if (this.readyForMutations && !this.destroyed && !view.state.doc.eq(prevState.doc)) {
              this.pendingDocSync = true;
              this.callbacks.imeGuard.runWhenSettled(() => {
                this.flushMarkdownSync();
              });
            }
          },
        }),
        props: {
          handleTextInput: (view, from, to, text, deflt) => {
            if (from !== to) return false;
            const $from = view.state.doc.resolve(from);
            const hasCompDeflt =
              activeComp?.phase === 'blurred' &&
              typeof deflt === 'function' &&
              getPositiveCompMeta(deflt()) !== null;
            const inInlineCode = Boolean(
              inlineCodeType.isInSet(view.state.storedMarks ?? $from.marks()) ||
                (activeComp?.inInlineCode &&
                  (activeComp.phase !== 'blurred' || hasCompDeflt) &&
                  activeComp.compFrom <= from &&
                  from <= activeComp.compTo),
            );
            if ($from.parent.type.name === 'heading' && $from.parentOffset === 0 && !inInlineCode) {
              // Typeveil behavior: typing `#` at start of heading deepens level (# -> ## -> ... -> ######)
              if (text === '#') {
                const curLevel = Number($from.parent.attrs.level) || 1;
                const pos = $from.before($from.depth);
                lastHeadingHashBumpAt = Date.now();
                if (curLevel < 6) {
                  const tr = view.state.tr.setNodeMarkup(pos, undefined, {
                    ...$from.parent.attrs,
                    level: curLevel + 1,
                  });
                  view.dispatch(tr);
                }
                return true;
              }
              // Swallow single space immediately after typing `#` at start of heading so no leading space is inserted
              if (text === ' ' && Date.now() - lastHeadingHashBumpAt < 1200) {
                lastHeadingHashBumpAt = 0;
                return true;
              }
            }
            // P0-2: Typing inside manually entered symmetric delimiters (`****` -> `**|**` -> `a` -> `**a|**`).
            // Never rewrite surrounding delimiters during active IME composition (`readDOMChange` calls handleTextInput).
            if (!view.composing && !isOuterImeComposing(view) && !hasCompDeflt) {
              const pairedTr = tryConvertPairedInlineDelimiterInput(view.state, from, to, text);
              if (pairedTr) {
                view.dispatch(pairedTr);
                return true;
              }
            }
            return false;
          },
          handleDOMEvents: {
            focusout: (view, event) => {
              if (activeComp?.phase === 'composing' && event.target === view.dom) {
                activeComp.phase = 'blurred';
              }
              return false;
            },
            focusin: (_view, event) => {
              if (
                activeComp &&
                event.target instanceof Element &&
                event.target.closest('.typeveil-codeblock')
              ) {
                activeComp = null;
              }
              return false;
            },
            contextmenu: () => {
              if (activeComp && activeComp.phase !== 'ended') {
                activeComp = null;
              }
              return false;
            },
            keydown: (_view, event) => {
              if (
                activeComp &&
                activeComp.phase !== 'ended' &&
                !event.isComposing &&
                event.keyCode !== 229 &&
                event.key !== 'Process' &&
                !PURE_MODIFIER_KEYS.has(event.key)
              ) {
                activeComp = null;
              }
              return false;
            },
            compositionstart: (view) => {
              const { state } = view;
              const prevComp = activeComp;
              const { $from } = state.selection;
              const activeMarks = state.storedMarks ?? $from.marks();
              const directlyInCode =
                state.selection.empty && Boolean(inlineCodeType.isInSet(activeMarks));
              const sameEnd = Boolean(
                prevComp?.phase === 'ended' &&
                  state.selection.empty &&
                  state.selection.from === prevComp.compTo &&
                  prevComp.compFrom >= $from.start() &&
                  prevComp.compFrom <= $from.pos,
              );
              const inheritedInCode =
                !directlyInCode &&
                sameEnd &&
                prevComp!.inInlineCode &&
                state.storedMarks === null;
              const inInlineCode = directlyInCode || inheritedInCode;
              const initialInlineCodeMarks: readonly Mark[] = directlyInCode
                ? activeMarks.filter((m) => m.type === inlineCodeType)
                : inheritedInCode
                  ? $from.nodeBefore?.isText && inlineCodeType.isInSet($from.nodeBefore.marks)
                    ? $from.nodeBefore.marks
                    : prevComp!.initialInlineCodeMarks
                  : [];

              let inheritedAnchor: PairedDelimiterAnchor | null = null;
              if (
                prevComp?.phase === 'ended' &&
                prevComp.pairedAnchor &&
                state.selection.empty &&
                $from.start() === prevComp.pairedAnchor.blockStart &&
                state.selection.from === prevComp.compTo &&
                prevComp.pairedAnchor.innerFrom <= prevComp.compTo
              ) {
                const { openFrom, innerFrom, delim } = prevComp.pairedAnchor;
                const closeTo = prevComp.compTo + delim.length;
                if (
                  openFrom >= $from.start() &&
                  closeTo <= $from.end() &&
                  state.doc.textBetween(openFrom, innerFrom, '\ufffc', '\ufffc') === delim &&
                  state.doc.textBetween(prevComp.compTo, closeTo, '\ufffc', '\ufffc') === delim
                ) {
                  inheritedAnchor = prevComp.pairedAnchor;
                }
              }
              const freshAnchor = inheritedAnchor ? null : detectPairedInlineDelimiterAnchor(state);
              const pairedAnchor = inheritedAnchor ?? freshAnchor;
              const inheritCodeRange = sameEnd && inInlineCode && prevComp!.inInlineCode;
              const inheritEarlyTail = Boolean(
                prevComp &&
                  prevComp.earlyTailHistoryId !== null &&
                  (Boolean(inheritedAnchor) ||
                    (sameEnd &&
                      (inheritCodeRange ||
                        (!prevComp.inInlineCode &&
                          !inInlineCode &&
                          state.storedMarks?.length !== 0)))),
              );
              const compFrom =
                inheritCodeRange || Boolean(inheritedAnchor) || inheritEarlyTail
                  ? Math.min(prevComp!.compFrom, state.selection.from)
                  : state.selection.from;
              const compTo = state.selection.to;

              const startedComp: ActiveCompositionSession = {
                id: ++nextCompSessionId,
                phase: 'composing',
                earlyTailHistoryId: inheritEarlyTail ? prevComp!.earlyTailHistoryId : null,
                inInlineCode,
                initialInlineCodeMarks,
                compFrom,
                compTo,
                pairedAnchor,
                pendingPairedHistorySplit: inheritedAnchor
                  ? prevComp!.pendingPairedHistorySplit
                  : Boolean(freshAnchor),
                pairedCompositionId: inheritedAnchor ? prevComp!.pairedCompositionId : null,
              };
              activeComp = startedComp;
              if (this.callbacks.imeGuard.isComposing) {
                this.callbacks.imeGuard.runWhenSettled(() => {
                  if (activeComp?.id === startedComp.id && activeComp.phase !== 'ended') {
                    activeComp = null;
                  }
                });
              }
              return false;
            },
            compositionend: (view) => {
              if (activeComp) {
                activeComp.phase = 'ended';
              }
              const comp = activeComp;
              const onSettled = () => {
                if (this.destroyed || view.isDestroyed || view.composing) return;
                if (comp && activeComp?.id !== comp.id) return;
                if (comp && activeComp?.id === comp.id) {
                  activeComp = null;
                }
                if (comp?.pairedAnchor) {
                  const pairedTr = tryConvertPairedInlineDelimiterAtAnchor(
                    view.state,
                    comp.pairedAnchor,
                    comp.pairedCompositionId,
                  );
                  if (pairedTr) {
                    view.dispatch(pairedTr);
                    return;
                  }
                }
                const tr = view.state.tr
                  .setMeta('addToHistory', false)
                  .setMeta(liveSyntaxKey, true);
                if (comp?.inInlineCode && view.state.selection.empty) {
                  const { $from } = view.state.selection;
                  if (
                    view.state.storedMarks === null &&
                    $from.pos === comp.compTo &&
                    $from.nodeBefore?.isText &&
                    inlineCodeType.isInSet($from.nodeBefore.marks)
                  ) {
                    tr.setStoredMarks($from.nodeBefore.marks).setMeta(inlineCodeContMeta, true);
                  } else if (
                    (view.state.storedMarks === null || view.state.storedMarks.length === 0) &&
                    comp.compFrom === comp.compTo &&
                    $from.pos === comp.compFrom &&
                    $from.parent.isTextblock &&
                    $from.parent.type.allowsMarkType(inlineCodeType) &&
                    comp.initialInlineCodeMarks.length > 0
                  ) {
                    tr.setStoredMarks(comp.initialInlineCodeMarks).setMeta(inlineCodeContMeta, true);
                  }
                }
                view.dispatch(tr);
              };
              if (this.callbacks.imeGuard.isComposing) {
                this.callbacks.imeGuard.runWhenSettled(onSettled);
              } else {
                setTimeout(onSettled, 0);
              }
              return false;
            },
            click: (_view, event) => {
              const target = event.target instanceof HTMLElement ? event.target : null;
              const anchor = target?.closest('a[href]');
              if (anchor instanceof HTMLAnchorElement) {
                event.preventDefault();
                if (event.ctrlKey || event.metaKey) {
                  const href = (anchor.getAttribute('href') || '').trim();
                  if (href.startsWith('#') && href.length > 1) {
                    this.scrollToHeadingAnchor(href);
                  } else if (/^https?:\/\//i.test(href)) {
                    void desktopApi.openExternalUrl(href);
                  }
                }
                return true;
              }
              return false;
            },
            auxclick: (_view, event) => {
              const target = event.target instanceof HTMLElement ? event.target : null;
              const anchor = target?.closest('a[href]');
              if (anchor instanceof HTMLAnchorElement) {
                event.preventDefault();
                return true;
              }
              return false;
            },
            mousedown: (view, event) => {
              if (event.button !== 0) return false;
              // Interactive Task List Checkbox Toggle: left-click on the checkbox gutter toggles [ ] <-> [x]!
              const target = event.target instanceof HTMLElement ? event.target : null;
              const taskLi = target?.closest('li[data-item-type="task"]');
              if (taskLi instanceof HTMLElement) {
                const liRect = taskLi.getBoundingClientRect();
                if (event.clientX <= liRect.left + 6) {
                  const insidePos = view.posAtDOM(taskLi, 0);
                  const $pos = view.state.doc.resolve(insidePos);
                  for (let d = $pos.depth; d >= 1; d--) {
                    const anc = $pos.node(d);
                    if (anc.type === listItemType && typeof anc.attrs.checked === 'boolean') {
                      event.preventDefault();
                      const liNodePos = $pos.before(d);
                      const tr = view.state.tr.setNodeMarkup(liNodePos, undefined, {
                        ...anc.attrs,
                        checked: !anc.attrs.checked,
                      });
                      view.dispatch(tr);
                      return true;
                    }
                  }
                }
              }
              return false;
            },
          },
          handlePaste: (view, event) => {
            markSuppressInlineCodeContForTick();
            const files = event.clipboardData?.files;
            if (files && files.length > 0) {
              for (let i = 0; i < files.length; i++) {
                if (files[i].type.startsWith('image/')) {
                  event.preventDefault();
                  this.callbacks.onPasteImageFile(files[i]);
                  return true;
                }
              }
            }
            if (!view.state.selection.empty) {
              const pastedText = event.clipboardData?.getData('text/plain')?.trim() ?? '';
              if (/^https?:\/\/[^\s<>]+$/i.test(pastedText)) {
                const { from, to } = view.state.selection;
                const tr = view.state.tr
                  .removeMark(from, to, linkType)
                  .addMark(from, to, linkType.create({ href: pastedText }));
                view.dispatch(tr);
                return true;
              }
            }
            return false;
          },
          handleDrop: (_view, event) => {
            markSuppressInlineCodeContForTick();
            // In Tauri desktop runtime, WindowEvent::DragDrop already owns dropped OS files;
            // skip HTML5 drop here to prevent saving & inserting the same image twice.
            if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
              return false;
            }
            const files = event.dataTransfer?.files;
            if (files && files.length > 0) {
              let handled = false;
              for (let i = 0; i < files.length; i++) {
                if (files[i].type.startsWith('image/')) {
                  if (!handled) {
                    event.preventDefault();
                    handled = true;
                  }
                  this.callbacks.onPasteImageFile(files[i]);
                }
              }
              return handled;
            }
            return false;
          },
        },
      });
    });

    const editor = Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, proseHost);
        ctx.set(defaultValueCtx, this.callbacks.initialMarkdown);
        ctx.set(headingIdGenerator.key, (node) => slugifyHeadingText(extractProseHeadingText(node)));
        ctx.update(remarkStringifyOptionsCtx, (prev) => ({
          ...prev,
          bullet: '-' as const,
          fence: '`' as const,
          fences: true,
          rule: '-' as const,
          listItemIndent: 'one' as const,
        }));
        configureWysiwygErgonomics(ctx);
        ctx.update(editorViewOptionsCtx, (prev) => {
          const prevDispatchTransaction = prev.dispatchTransaction;
          return {
            ...prev,
            dispatchTransaction(this: ProseEditorView, tr: Transaction) {
              if (isCodeBlockFocused(this)) {
                activeComp = null;
              }
              const rawCompMeta = getPositiveCompMeta(tr);
              if (rawCompMeta !== null && rawCompMeta > nextCompSessionId) {
                nextCompSessionId = rawCompMeta;
              }
              const isInternalMeta = Boolean(
                tr.getMeta(inlineCodeContMeta) || tr.getMeta(liveSyntaxKey),
              );
              let earlyClearedTail = false;
              if (activeComp && !isInternalMeta) {
                if (activeComp.phase === 'blurred') {
                  if (rawCompMeta === null && (tr.docChanged || tr.selectionSet || tr.storedMarksSet)) {
                    activeComp = null;
                  }
                } else if (activeComp.phase === 'composing') {
                  if (isHistoryPlaybackTr(tr) || isPasteDropPointerTr(tr)) {
                    activeComp = null;
                  } else if (tr.docChanged && rawCompMeta === null) {
                    earlyClearedTail = isEarlyClearedTailCommit(tr, this.state, activeComp);
                    if (!earlyClearedTail) {
                      activeComp = null;
                    }
                  }
                } else if (activeComp.phase === 'ended' && tr.docChanged && rawCompMeta === null) {
                  earlyClearedTail = isEarlyClearedTailCommit(tr, this.state, activeComp);
                }
              }

              if (activeComp) {
                if (rawCompMeta !== null && this.composing && activeComp.phase === 'composing') {
                  activeComp.earlyTailHistoryId = null;
                }
                if (isCompositionHistoryRootTr(tr) || earlyClearedTail) {
                  const historyId =
                    activeComp.pairedCompositionId ??
                    (earlyClearedTail ? activeComp.earlyTailHistoryId : null) ??
                    activeComp.id;
                  tr.setMeta('composition', historyId);
                  if (activeComp.pairedAnchor && activeComp.pendingPairedHistorySplit) {
                    closeHistory(tr);
                  }
                }
              }

              const wasPmComposing = this.composing;
              if (prevDispatchTransaction) {
                prevDispatchTransaction.call(this, tr);
              } else {
                this.updateState(this.state.apply(tr));
              }
              if (wasPmComposing && !this.composing && activeComp && activeComp.phase !== 'ended') {
                activeComp.earlyTailHistoryId ??= activeComp.pairedCompositionId ?? activeComp.id;
              }
            },
            attributes: {
              ...(typeof prev.attributes === 'object' ? prev.attributes : {}),
              ...COMMON_EDITOR_CONTENT_ATTRS,
              class: 'typeveil-prosemirror',
            },
          };
        });
      })
      .use(blockquoteExitKeymap)
      .use(buildErgonomicCommonmark())
      .use(buildErgonomicGfm())
      .use(strictStrikethroughInputRule)
      .use(flexibleStrongStarInputRule)
      .use(wordBoundedStrongUnderscoreInputRule)
      .use(flexibleEmphasisStarInputRule)
      .use(wordBoundedEmphasisUnderscoreInputRule)
      .use(liveLinkInputRule)
      .use(pureTextCodeBlockInputRule)
      .use(spaceHrInputRule)
      .use(remarkFrontmatterPlugin)
      .use(frontmatterSchema)
      .use(remarkTocBlockPlugin)
      .use(tocBlockSchema)
      .use(remarkMathPlugin)
      .use(mathInlineSchema)
      .use(mathBlockSchema)
      .use(insertMathBlockCommand)
      .use(mathInlineInputRule)
      .use(mathBlockInputRule)
      .use(history)
      .use(typeveilInteractionPlugin)
      .use($prose(() => createGhostStoredMarksCleanupPlugin(isOuterImeComposing)))
      .use($prose(() => createEndOfLineMarkEscapePlugin(isOuterImeComposing)))
      .use(clipboard)
      .use(trailing)
      .use(codeBlockViewPlugin)
      .use(safeImageViewPlugin)
      .use(safeHtmlViewPlugin)
      .use(frontmatterViewPlugin)
      .use(tocViewPlugin)
      .use(tocSyncPlugin)
      .use(mathInlineView)
      .use(mathBlockView)
      .use(mathPrevHeadPlugin)
      .use(liveSyntaxRevealPlugin)
      .use(focusModePlugin)
      .use(calloutPlugin)
      .use(searchPlugin)
      .use(jumpHighlightPlugin);

    this.editor = editor;
    await editor.create();
    this.created = true;
    if (this.destroyed) {
      this.editor = null;
      await this.destroyMilkdownEditor(editor, true);
      this.proseHost?.remove();
      this.proseHost = null;
      return;
    }

    // Attach keyboard-only Typewriter Mode centering (never hijacks mouse wheel or drag selection).
    const onKeyUpOrInput = (ev: Event) => {
      if (!this.callbacks.isTypewriterEnabled() || this.callbacks.imeGuard.isComposing) return;
      if (ev instanceof KeyboardEvent) {
        if (['Shift', 'Control', 'Alt', 'Meta'].includes(ev.key)) return;
      }
      const target = ev.target instanceof HTMLElement ? ev.target : null;
      if (
        target?.closest(
          '.typeveil-codeblock, .typeveil-math-block, .typeveil-math-inline, .typeveil-link-popover, .typeveil-html-node, .typeveil-frontmatter',
        )
      ) {
        return;
      }
      this.scheduleTypewriterScroll();
    };
    proseHost.addEventListener('keyup', onKeyUpOrInput);
    proseHost.addEventListener('input', onKeyUpOrInput);

    // Sync active TOC heading while user scrolls the viewport
    const viewport = this.mountEl.parentElement;
    const onViewportScroll = () => {
      this.reportActiveHeadingFromScroll();
      if (this.readyForMutations && !this.restoringScroll) {
        this.callbacks.onViewActivity?.();
      }
    };
    viewport?.addEventListener('scroll', onViewportScroll, { passive: true });

    this.detachDomListeners = () => {
      proseHost.removeEventListener('keyup', onKeyUpOrInput);
      proseHost.removeEventListener('input', onKeyUpOrInput);
      viewport?.removeEventListener('scroll', onViewportScroll);
    };

    this.restoreInitialSelection();
    this.initialCanonicalMd = this.rawSerialize();
    this.lastCanonicalMd = this.initialCanonicalMd;
    this.lastEffectiveMd = this.callbacks.initialMarkdown;
    this.readyForMutations = true;
  }

  private restoreInitialSelection(): void {
    if (!this.editor || this.destroyed) return;
    const { initialPmPos, initialAnchorBlock, initialAnchorRatio } = this.callbacks;
    const hasRatio =
      typeof initialAnchorRatio === 'number' &&
      Number.isFinite(initialAnchorRatio) &&
      initialAnchorRatio > 0;
    if (
      (typeof initialPmPos !== 'number' || !Number.isFinite(initialPmPos) || initialPmPos <= 0) &&
      (typeof initialAnchorBlock !== 'number' || initialAnchorBlock <= 1) &&
      !hasRatio
    ) {
      return;
    }
    try {
      this.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const { doc } = view.state;
        let targetPos: number | null = null;
        if (typeof initialPmPos === 'number' && Number.isFinite(initialPmPos) && initialPmPos >= 0) {
          targetPos = Math.max(0, Math.min(Math.floor(initialPmPos), doc.content.size));
        } else if (hasRatio && doc.childCount > 0) {
          const targetIdx = Math.max(
            0,
            Math.min(
              Math.round(Math.min(1, Math.max(0, initialAnchorRatio!)) * (doc.childCount - 1)),
              doc.childCount - 1,
            ),
          );
          let found = 0;
          doc.forEach((_child, offset, index) => {
            if (index === targetIdx) {
              found = offset;
            }
          });
          targetPos = Math.min(found + 1, doc.content.size);
        } else if (typeof initialAnchorBlock === 'number' && initialAnchorBlock > 1) {
          const targetIdx = Math.max(0, Math.min(Math.floor(initialAnchorBlock) - 1, doc.childCount - 1));
          let found = 0;
          doc.forEach((_child, offset, index) => {
            if (index === targetIdx) {
              found = offset;
            }
          });
          targetPos = Math.min(found + 1, doc.content.size);
        }
        if (targetPos !== null) {
          const tr = view.state.tr.setSelection(TextSelection.near(doc.resolve(targetPos)));
          view.dispatch(tr);
        }
      });
    } catch {
      // Ignore transient selection restoration failures on altered documents.
    }
  }

  restoreInitialViewportScroll(): void {
    if (this.destroyed) return;
    const viewport = this.mountEl.parentElement;
    if (!viewport) return;
    const scrollTop = this.callbacks.initialScrollTop;
    const scrollRatio = this.callbacks.initialScrollRatio ?? 0;

    if (typeof scrollTop !== 'number' || !Number.isFinite(scrollTop) || scrollTop < 0) {
      if (scrollRatio > 0) {
        const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
        if (maxScroll > 0) {
          this.restoringScroll = true;
          viewport.scrollTop = Math.round(maxScroll * Math.min(1, Math.max(0, scrollRatio)));
          requestAnimationFrame(() => {
            this.restoringScroll = false;
          });
          return;
        }
      }
      // Mode-switch approximation without saved pixel scrollTop: align target block via ratio or block index.
      const prosemirrorRoot = this.proseHost?.querySelector('.typeveil-prosemirror');
      const children = prosemirrorRoot ? Array.from(prosemirrorRoot.children) : [];
      if (children.length > 0) {
        const ratio = this.callbacks.initialAnchorRatio;
        const targetIdx =
          typeof ratio === 'number' && Number.isFinite(ratio) && ratio > 0
            ? Math.min(Math.round(Math.min(1, ratio) * (children.length - 1)), children.length - 1)
            : Math.min(Math.max(0, (this.callbacks.initialAnchorBlock ?? 1) - 1), children.length - 1);
        if (targetIdx > 0) {
          const el = children[targetIdx];
          if (el instanceof HTMLElement) {
            el.scrollIntoView({ block: 'start' });
          }
        }
      }
      return;
    }

    this.detachScrollRestore?.();
    this.detachScrollRestore = null;

    const apply = () => {
      if (this.destroyed) return;
      this.restoringScroll = true;
      try {
        const maxScroll = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
        if (scrollTop > 0 && (scrollTop <= maxScroll || maxScroll === 0)) {
          viewport.scrollTop = scrollTop;
        } else if (scrollRatio > 0 && maxScroll > 0) {
          viewport.scrollTop = Math.round(maxScroll * Math.min(1, Math.max(0, scrollRatio)));
        } else {
          viewport.scrollTop = Math.max(0, Math.min(scrollTop, maxScroll));
        }
      } finally {
        this.restoringScroll = false;
      }
    };

    apply();
    if (scrollTop <= 0 && scrollRatio <= 0) {
      return;
    }

    let rafId: number | null = requestAnimationFrame(() => {
      rafId = null;
      apply();
    });
    let observer: ResizeObserver | null = null;
    const stop = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      observer?.disconnect();
      observer = null;
      clearTimeout(timer);
      viewport.removeEventListener('wheel', stop);
      viewport.removeEventListener('pointerdown', stop);
      viewport.removeEventListener('touchstart', stop);
      window.removeEventListener('keydown', stop, true);
      if (this.detachScrollRestore === stop) {
        this.detachScrollRestore = null;
      }
    };
    const timer = setTimeout(stop, 600);
    if (typeof ResizeObserver !== 'undefined' && this.proseHost) {
      observer = new ResizeObserver(() => {
        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null;
            apply();
          });
        }
      });
      observer.observe(this.proseHost);
    }
    viewport.addEventListener('wheel', stop, { passive: true });
    viewport.addEventListener('pointerdown', stop, { passive: true });
    viewport.addEventListener('touchstart', stop, { passive: true });
    window.addEventListener('keydown', stop, true);
    this.detachScrollRestore = stop;
  }

  getViewSnapshot(): {
    cursorLine: number;
    pmPos: number | null;
    scrollTop: number;
    scrollRatio: number;
  } {
    const vp = this.mountEl.parentElement;
    const scrollTop = vp ? Math.max(0, vp.scrollTop) : 0;
    const maxScroll = vp ? Math.max(0, vp.scrollHeight - vp.clientHeight) : 0;
    const scrollRatio = maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;
    let pmPos: number | null = null;
    if (this.editor && !this.destroyed) {
      try {
        pmPos = this.editor.action((ctx) => ctx.get(editorViewCtx).state.selection.head);
      } catch {
        pmPos = null;
      }
    }
    return {
      cursorLine: this.getApproxBlockIndex(),
      pmPos,
      scrollTop,
      scrollRatio,
    };
  }

  private scheduleTypewriterScroll(): void {
    if (this.typewriterRaf !== null) return;
    this.typewriterRaf = requestAnimationFrame(() => {
      this.typewriterRaf = null;
      if (this.destroyed || !this.editor || !this.callbacks.isTypewriterEnabled()) return;
      const viewport = this.mountEl.parentElement;
      if (!viewport) return;
      try {
        const caretTop = this.editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          return view.coordsAtPos(view.state.selection.head).top;
        });
        const vpRect = viewport.getBoundingClientRect();
        const targetClientY = vpRect.top + vpRect.height * 0.45;
        const delta = caretTop - targetClientY;
        if (Math.abs(delta) > 6) {
          viewport.scrollTop += delta;
        }
      } catch {
        // Ignore transient coordinate lookup errors during DOM updates.
      }
    });
  }

  private rawSerialize(): string {
    if (!this.editor || this.destroyed) return this.lastCanonicalMd;
    return this.editor.action(getMarkdown());
  }

  flushMarkdownSync(): string {
    if (!this.editor || this.destroyed || !this.readyForMutations) {
      return this.lastEffectiveMd;
    }
    // Synchronously commit any active math, HTML, image, link, or codeblock-language draft into ProseMirror first!
    this.mathDrafts.flushAll();
    this.popover?.flushDraft();
    const langInputs = this.proseHost?.querySelectorAll<HTMLInputElement>('input.typeveil-codeblock-lang');
    if (langInputs) {
      for (const inp of Array.from(langInputs)) {
        inp.dispatchEvent(new Event('typeveil-flush-lang'));
      }
    }
    if (!this.pendingDocSync) {
      return this.lastEffectiveMd;
    }
    this.pendingDocSync = false;
    const canonical = this.rawSerialize();
    if (canonical === this.lastCanonicalMd) {
      return this.lastEffectiveMd;
    }
    this.lastCanonicalMd = canonical;
    const effective =
      canonical === this.initialCanonicalMd ? this.callbacks.initialMarkdown : canonical;
    this.lastEffectiveMd = effective;
    this.callbacks.onUserMarkdownChange(effective);
    return effective;
  }

  getSelectedSingleLineText(): string {
    if (!this.editor || this.destroyed) return '';
    return this.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const { from, to, empty } = view.state.selection;
      if (empty) return '';
      const txt = view.state.doc.textBetween(from, to, ' ');
      return txt.includes('\n') || txt.length > 120 ? '' : txt;
    });
  }

  applySearch(spec: SearchQuerySpec, scrollToActive: boolean): { total: number; activeIndex: number } {
    if (!this.editor || this.destroyed) return { total: 0, activeIndex: 0 };
    return this.editor.action((ctx) =>
      updateProseMirrorSearch(ctx.get(editorViewCtx), spec, scrollToActive),
    );
  }

  jumpToSearchMatch(target: SearchJumpTarget): { found: boolean; total: number; activeIndex: number } {
    if (!this.editor || this.destroyed) return { found: false, total: 0, activeIndex: 0 };
    this.detachScrollRestore?.();
    this.detachScrollRestore = null;
    const cleaned = target.lineText ? stripMarkdownSyntaxForSearchMatch(target.lineText) : '';
    const res = this.editor.action((ctx) =>
      jumpToProseMirrorSearchMatch(ctx.get(editorViewCtx), target, cleaned),
    );
    if (!res.found && target.totalLines && target.totalLines > 1) {
      const scrollApprox = () => {
        if (this.destroyed) return;
        const vp = this.mountEl.parentElement;
        if (!vp) return;
        const ratio = Math.min(1, Math.max(0, (target.line - 1) / (target.totalLines! - 1)));
        const maxScroll = Math.max(0, vp.scrollHeight - vp.clientHeight);
        vp.scrollTop = Math.round(maxScroll * ratio);
      };
      scrollApprox();
      requestAnimationFrame(scrollApprox);
    }
    return res;
  }

  clearJumpHighlight(): void {
    if (!this.editor || this.destroyed) return;
    this.editor.action((ctx) => clearProseMirrorJumpHighlight(ctx.get(editorViewCtx)));
  }

  replaceSearchMatch(
    spec: SearchQuerySpec,
    replacement: string,
    replaceAll: boolean,
  ): { total: number; activeIndex: number } {
    if (!this.editor || this.destroyed) return { total: 0, activeIndex: 0 };
    return this.editor.action((ctx) =>
      replaceInProseMirror(ctx.get(editorViewCtx), spec, replacement, replaceAll),
    );
  }

  getModeSwitchAnchor(): {
    blockRatio: number;
    blockFirstLineText: string;
    lineOffsetInBlock: number;
    scrollRatio: number;
  } {
    const vp = this.mountEl.parentElement;
    const scrollTop = vp ? Math.max(0, vp.scrollTop) : 0;
    const maxScroll = vp ? Math.max(0, vp.scrollHeight - vp.clientHeight) : 0;
    const scrollRatio = maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;
    if (!this.editor || this.destroyed) {
      return { blockRatio: 0, blockFirstLineText: '', lineOffsetInBlock: 0, scrollRatio };
    }
    return this.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const { doc, selection } = view.state;
      const { $from } = selection;
      const topIndex = $from.index(0);
      const blockRatio =
        doc.childCount > 1 ? Math.min(1, Math.max(0, topIndex / (doc.childCount - 1))) : 0;
      const topNode = doc.childCount > 0 ? doc.child(Math.min(topIndex, doc.childCount - 1)) : null;
      const rawText = topNode ? topNode.textContent : '';
      const firstLine =
        rawText
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l.length > 0) ?? '';
      let lineOffsetInBlock = 0;
      if (topNode && $from.depth >= 1) {
        const blockStart = $from.start(1);
        if (selection.from > blockStart) {
          const beforeText = doc.textBetween(blockStart, selection.from, '\n');
          lineOffsetInBlock = beforeText.split('\n').length - 1;
        }
      }
      return {
        blockRatio,
        blockFirstLineText: firstLine.slice(0, 80),
        lineOffsetInBlock,
        scrollRatio,
      };
    });
  }

  getApproxBlockIndex(): number {
    if (!this.editor || this.destroyed) return 1;
    return this.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const { $from } = view.state.selection;
      const topIndex = $from.index(0);
      return Math.max(1, topIndex + 1);
    });
  }

  private getLiveMarkdownHeadings(): Array<{ el: HTMLElement; text: string }> {
    if (!this.editor || this.destroyed) return [];
    return this.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const out: Array<{ el: HTMLElement; text: string }> = [];
      view.state.doc.forEach((node, pos) => {
        if (node.type.name !== 'heading') return;
        const text = extractProseHeadingText(node);
        if (!text) return;
        const dom = view.nodeDOM(pos);
        if (dom instanceof HTMLElement) {
          out.push({ el: dom, text });
        }
      });
      return out;
    });
  }

  scrollToHeadingIndex(headingIdx: number): void {
    const headings = this.getLiveMarkdownHeadings();
    const target = headings[headingIdx]?.el;
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      this.callbacks.onActiveHeadingChange(headingIdx);
    }
  }

  scrollToHeadingAnchor(rawHash: string): boolean {
    const headings = this.getLiveMarkdownHeadings();
    const idx = findHeadingIndexForAnchor(
      rawHash,
      headings.map((h) => ({ text: h.text, id: h.el.id })),
    );
    if (idx < 0) return false;
    this.scrollToHeadingIndex(idx);
    return true;
  }

  private reportActiveHeadingFromSelection(view: { state: { doc: Parameters<typeof DecorationSet.create>[0]; selection: { head: number } } }): void {
    let headingIdx = -1;
    let current = 0;
    const cursorPos = view.state.selection.head;
    view.state.doc.forEach((node, pos) => {
      if (node.type.name === 'heading' && extractProseHeadingText(node).length > 0) {
        if (pos <= cursorPos) {
          headingIdx = current;
        }
        current++;
      }
    });
    if (headingIdx >= 0) {
      this.callbacks.onActiveHeadingChange(headingIdx);
    }
  }

  private reportActiveHeadingFromScroll(): void {
    if (this.destroyed || !this.proseHost) return;
    const viewport = this.mountEl.parentElement;
    if (!viewport) return;
    const headings = this.getLiveMarkdownHeadings();
    if (headings.length === 0) return;
    const vpTop = viewport.getBoundingClientRect().top + 96;
    let activeIdx = 0;
    for (let i = 0; i < headings.length; i++) {
      if (headings[i].el.getBoundingClientRect().top <= vpTop) {
        activeIdx = i;
      } else {
        break;
      }
    }
    this.callbacks.onActiveHeadingChange(activeIdx);
  }

  isCursorInTable(): boolean {
    if (!this.editor || this.destroyed) return false;
    return this.editor.action((ctx) => isInTable(ctx.get(editorViewCtx).state));
  }

  execCommand(action: RichOrSourceCommand): void {
    if (!this.editor || this.destroyed) return;
    switch (action) {
      case 'undo':
        this.editor.action(callCommand(undoCommand.key));
        break;
      case 'redo':
        this.editor.action(callCommand(redoCommand.key));
        break;
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6': {
        const level = Number(action.slice(1));
        const skipped = this.editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          if (isCodeBlockFocused(view)) {
            return true;
          }
          handleSmartHeadingToggle(level, view.state, view.dispatch);
          return false;
        });
        if (skipped) return;
        break;
      }
      case 'paragraph':
        this.editor.action(callCommand(turnIntoTextCommand.key));
        break;
      case 'table':
        this.editor.action(callCommand(insertTableCommand.key, { row: 3, col: 3 }));
        break;
      case 'codeblock':
        this.editor.action(callCommand(createCodeBlockCommand.key));
        break;
      case 'mathblock':
        this.editor.action(callCommand(insertMathBlockCommand.key));
        break;
      case 'quote': {
        const lifted = this.editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          const { $from } = view.state.selection;
          for (let d = $from.depth; d >= 1; d--) {
            if ($from.node(d).type.name === 'blockquote') {
              return lift(view.state, view.dispatch);
            }
          }
          return false;
        });
        if (!lifted) {
          this.editor.action(callCommand(wrapInBlockquoteCommand.key));
        }
        break;
      }
      case 'ul': {
        const handled = this.editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          return handleSmartListToggle('bullet', view.state, view.dispatch);
        });
        if (!handled) {
          this.editor.action(callCommand(wrapInBulletListCommand.key));
        }
        break;
      }
      case 'ol': {
        const handled = this.editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          return handleSmartListToggle('ordered', view.state, view.dispatch);
        });
        if (!handled) {
          this.editor.action(callCommand(wrapInOrderedListCommand.key));
        }
        break;
      }
      case 'task':
        this.toggleTaskList();
        break;
      case 'hr':
        this.editor.action(callCommand(insertHrCommand.key));
        break;
      case 'bold': {
        const handled = this.editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          return handleSmartInlineMarkToggle('strong', view.state, view.dispatch);
        });
        if (!handled) {
          this.editor.action(callCommand(toggleStrongCommand.key));
        }
        break;
      }
      case 'italic': {
        const handled = this.editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          return handleSmartInlineMarkToggle('emphasis', view.state, view.dispatch);
        });
        if (!handled) {
          this.editor.action(callCommand(toggleEmphasisCommand.key));
        }
        break;
      }
      case 'strike': {
        const handled = this.editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          return handleSmartInlineMarkToggle('strike_through', view.state, view.dispatch);
        });
        if (!handled) {
          this.editor.action(callCommand(toggleStrikethroughCommand.key));
        }
        break;
      }
      case 'inline_code': {
        const handled = this.editor.action((ctx) => {
          const view = ctx.get(editorViewCtx);
          return handleSmartInlineMarkToggle('inlineCode', view.state, view.dispatch);
        });
        if (!handled) {
          this.editor.action(callCommand(toggleInlineCodeCommand.key));
        }
        break;
      }
      case 'link':
        this.insertOrEditLink();
        break;
      case 'clear_format':
        this.clearInlineFormatting();
        break;
      case 'table_add_row':
      case 'table_del_row':
      case 'table_add_col':
      case 'table_del_col':
        this.editor.action((ctx) => {
          this.tableToolbar?.runQuickAction(ctx.get(editorViewCtx), action);
        });
        break;
    }
    if (action !== 'link') {
      this.focus();
    }
  }

  private toggleTaskList(): void {
    if (!this.editor || this.destroyed) return;
    const toggledExisting = this.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const listItemType = listItemSchema.type(ctx);
      const { $from } = view.state.selection;
      for (let d = $from.depth; d >= 1; d--) {
        const node = $from.node(d);
        if (node.type === listItemType) {
          const pos = $from.before(d);
          const nextChecked = typeof node.attrs.checked === 'boolean' ? null : false;
          view.dispatch(
            view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: nextChecked }),
          );
          return true;
        }
      }
      return false;
    });
    if (!toggledExisting) {
      this.editor.action(callCommand(wrapInBulletListCommand.key));
      this.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const listItemType = listItemSchema.type(ctx);
        const { $from } = view.state.selection;
        for (let d = $from.depth; d >= 1; d--) {
          const node = $from.node(d);
          if (node.type === listItemType) {
            const pos = $from.before(d);
            view.dispatch(
              view.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, checked: false }),
            );
            break;
          }
        }
      });
    }
  }

  private insertOrEditLink(): void {
    if (!this.editor || this.destroyed) return;
    this.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const linkType = linkSchema.type(ctx);
      const { from, to, empty, $from } = view.state.selection;
      if ($from.parent.type.spec.code || !$from.parent.type.allowsMarkType(linkType)) {
        return;
      }
      if (empty) {
        if (resolveCaretLinkEdge(view.state, linkType)) {
          this.popover?.inspectSelection(view, linkType, true);
          return;
        }
        const label = '链接文字';
        const textNode = view.state.schema.text(label, [linkType.create({ href: 'https://' })]);
        let tr = view.state.tr.replaceSelectionWith(textNode, false);
        const targetPos = Math.min(from + 1, tr.doc.content.size);
        tr = tr.setSelection(TextSelection.near(tr.doc.resolve(targetPos)));
        view.dispatch(tr);
      } else {
        let existingHref = 'https://';
        let existingTitle: string | null = null;
        const textblockRanges: Array<{ from: number; to: number }> = [];
        view.state.doc.nodesBetween(from, to, (node, pos) => {
          if (node.isTextblock) {
            if (!node.type.spec.code && node.type.allowsMarkType(linkType)) {
              const rFrom = Math.max(from, pos + 1);
              const rTo = Math.min(to, pos + node.nodeSize - 1);
              if (rFrom < rTo) {
                textblockRanges.push({ from: rFrom, to: rTo });
              }
            }
            return true;
          }
          if (existingHref === 'https://' && node.isText) {
            const m = node.marks.find((mk) => mk.type === linkType);
            if (m && typeof m.attrs.href === 'string' && m.attrs.href.trim()) {
              existingHref = m.attrs.href;
              if (typeof m.attrs.title === 'string') existingTitle = m.attrs.title;
            }
          }
          return true;
        });
        if (textblockRanges.length === 0) return;
        const attrs =
          existingTitle !== null
            ? { href: existingHref, title: existingTitle }
            : { href: existingHref };
        const linkMark = linkType.create(attrs);
        let tr = view.state.tr;
        for (const r of textblockRanges) {
          tr = tr.removeMark(r.from, r.to, linkType).addMark(r.from, r.to, linkMark);
        }
        const caretTarget = Math.min(textblockRanges[0].from + 1, tr.doc.content.size);
        tr = tr.setSelection(TextSelection.near(tr.doc.resolve(caretTarget)));
        view.dispatch(tr);
      }
      if (this.popover) {
        this.popover.inspectSelection(view, linkType, true);
      }
    });
  }

  private clearInlineFormatting(): void {
    if (!this.editor || this.destroyed) return;
    this.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      handleSmartClearFormatting(view.state, view.dispatch);
    });
  }

  insertSavedImage(relPath: string, alt = ''): boolean {
    if (!this.editor || this.destroyed) return false;
    return Boolean(
      this.editor.action(
        callCommand(insertImageCommand.key, {
          src: relPath,
          alt,
          title: '',
        }),
      ),
    );
  }

  refreshImages(): void {
    if (!this.editor || this.destroyed || !this.proseHost) return;
    const imgs = this.proseHost.querySelectorAll<HTMLImageElement>(
      'img.typeveil-image[data-raw-src], [data-typeveil-html-preview] img[data-raw-src]',
    );
    imgs.forEach((img) => {
      const raw = img.getAttribute('data-raw-src') || '';
      if (!raw) return;
      const approved = sanitizeHtmlImageSrc(raw);
      if (approved) {
        img.src = resolveMdAssetUrl(approved, this.callbacks.getDocToken());
      } else {
        img.removeAttribute('src');
      }
    });
  }

  private extractExportHeadingText(root: HTMLElement): string {
    const parts: string[] = [];
    const walk = (node: Node) => {
      if (node.nodeType === 3) {
        parts.push(node.nodeValue ?? '');
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as HTMLElement;
      if (el.hasAttribute('data-math-inline')) {
        parts.push(el.getAttribute('data-latex') ?? '');
        return;
      }
      if (el.tagName === 'IMG') {
        const alt = el.getAttribute('alt') ?? '';
        if (alt) parts.push(alt);
        return;
      }
      if (el.tagName === 'BR') {
        parts.push(' ');
        return;
      }
      for (let ch = el.firstChild; ch; ch = ch.nextSibling) {
        walk(ch);
      }
    };
    walk(root);
    return parts.join('').replace(/\s+/g, ' ').trim();
  }

  private async finalizeExportHtmlContainer(
    container: HTMLElement,
    resolveImages: (relPaths: string[]) => Promise<Record<string, string>>,
    allowLiveTocFallback = true,
  ): Promise<string> {
    // Strip ephemeral search/focus/live-syntax decorations from exported HTML.
    container.querySelectorAll('.typeveil-find-match').forEach((span) => {
      span.replaceWith(...Array.from(span.childNodes));
    });
    container.querySelectorAll('.typeveil-focus-active-block').forEach((el) => {
      el.classList.remove('typeveil-focus-active-block');
    });
    container.querySelectorAll('.typeveil-active-heading').forEach((el) => {
      el.classList.remove('typeveil-active-heading');
      el.removeAttribute('data-heading-level');
    });
    container.querySelectorAll('.typeveil-active-mark').forEach((span) => {
      span.replaceWith(...Array.from(span.childNodes));
    });
    container
      .querySelectorAll(
        '.typeveil-image-editor-bar, .typeveil-image-broken, .typeveil-pending-mark, .typeveil-pending-mark-caret, [data-frontmatter]',
      )
      .forEach((el) => {
        el.remove();
      });

    // Tag true Markdown headings BEFORE unwrapping raw HTML nodes so headings inside raw HTML blocks
    // never get mixed into exported TOC or heading ID allocation.
    Array.from(container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'))
      .filter((el) => !el.closest('[data-typeveil-html-node], blockquote, li, td, th'))
      .forEach((el) => {
        el.setAttribute('data-typeveil-md-heading', 'true');
      });

    // Convert raw schema-serialized `html` atom nodes (`span[data-type="html"][data-value]`) into
    // sanitized preview wrappers so selection slices follow the exact same HTML5 unwrap path as live DOM.
    const docToken = this.callbacks.getDocToken();
    const rawHtmlSpans = Array.from(
      container.querySelectorAll<HTMLElement>('span[data-type="html"][data-value]'),
    );
    for (const rawSpan of rawHtmlSpans) {
      const rawHtml = rawSpan.getAttribute('data-value') ?? '';
      const sanitized = sanitizeRawHtml(rawHtml, document, docToken);
      const wrapper = document.createElement('span');
      wrapper.setAttribute('data-typeveil-html-node', 'true');
      wrapper.setAttribute('data-html-kind', sanitized.kind);
      wrapper.setAttribute('data-html-display', sanitized.isBlock ? 'block' : 'inline');
      if (sanitized.kind === 'render') {
        const preview = document.createElement('span');
        preview.setAttribute('data-typeveil-html-preview', 'true');
        preview.appendChild(sanitized.fragment);
        wrapper.appendChild(preview);
      }
      rawSpan.replaceWith(wrapper);
    }

    unwrapHtmlNodesForExport(container);

    // Collect Markdown heading text & stamp unique IDs AFTER unwrapping HTML (removing "HTML" badges)
    // and BEFORE replacing `[data-math-inline]` with KaTeX MathML (avoiding double/triple text concatenation).
    const taggedHeadings = Array.from(
      container.querySelectorAll<HTMLElement>('[data-typeveil-md-heading]'),
    );
    const exportHeadingEntries: Array<{ el: HTMLElement; text: string }> = [];
    for (const el of taggedHeadings) {
      el.removeAttribute('data-typeveil-md-heading');
      const text = this.extractExportHeadingText(el);
      if (text) {
        exportHeadingEntries.push({ el, text });
      }
    }
    const exportHeadingIds = buildUniqueHeadingIds(exportHeadingEntries.map((entry) => entry.text));
    const exportHeadingElSet = new Set<HTMLElement>();
    const usedExportIdSet = new Set<string>();
    const exportedTocHeadings: InlineTocHeading[] = exportHeadingEntries.map((entry, idx) => {
      const id = exportHeadingIds[idx];
      entry.el.id = id;
      exportHeadingElSet.add(entry.el);
      usedExportIdSet.add(id);
      const level = Math.max(1, Math.min(6, Number(entry.el.tagName.slice(1)) || 1));
      return { index: idx, level, text: entry.text, id };
    });
    // Remove colliding IDs on non-TOC headings (e.g. inside blockquotes or raw HTML) so anchor targets stay unique.
    container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6').forEach((el) => {
      if (!exportHeadingElSet.has(el) && el.id && usedExportIdSet.has(el.id)) {
        el.removeAttribute('id');
      }
    });

    // Render Mermaid blocks in deterministic light ('neutral') SVG, and normal code blocks as static <pre><code>.
    const codeBlocks = Array.from(
      container.querySelectorAll<HTMLElement>('.typeveil-codeblock, pre[data-language]'),
    );
    for (const block of codeBlocks) {
      const isLiveNodeView = block.classList.contains('typeveil-codeblock');
      let lang = '';
      let rawCode = '';
      if (isLiveNodeView) {
        const printPre = block.querySelector('.typeveil-codeblock-print-only');
        const langInput = block.querySelector<HTMLInputElement>('.typeveil-codeblock-lang');
        lang = (langInput?.value || block.getAttribute('data-code-lang') || '').trim();
        rawCode = printPre?.textContent ?? '';
      } else {
        lang = (block.getAttribute('data-language') || '').trim();
        rawCode = block.querySelector('code')?.textContent ?? block.textContent ?? '';
      }

      if (lang.toLowerCase() === 'mermaid' && rawCode.trim()) {
        const mmdRes = await renderMermaidDiagram(rawCode, 'light', true);
        if (mmdRes.ok && mmdRes.svg) {
          const fig = document.createElement('div');
          fig.className = 'typeveil-mermaid-export';
          fig.innerHTML = mmdRes.svg;
          block.replaceWith(fig);
          continue;
        }
      }

      const pre = document.createElement('pre');
      const code = document.createElement('code');
      if (lang) code.className = `language-${lang}`;
      code.textContent = rawCode;
      pre.appendChild(code);
      block.replaceWith(pre);
    }

    // Export math formulas as standard self-contained MathML (zero external woff2 font dependency).
    const inlineMaths = Array.from(container.querySelectorAll<HTMLElement>('[data-math-inline]'));
    for (const node of inlineMaths) {
      const tex = node.getAttribute('data-latex') || '';
      const res = await renderLatexSafe(tex, false, 'mathml');
      const span = document.createElement('span');
      span.className = 'typeveil-math-inline';
      if (res.ok && res.html) {
        span.innerHTML = res.html;
      } else {
        span.textContent = `$${tex}$`;
      }
      node.replaceWith(span);
    }

    const blockMaths = Array.from(container.querySelectorAll<HTMLElement>('[data-math-block]'));
    for (const node of blockMaths) {
      const tex = node.getAttribute('data-latex') || '';
      const res = await renderLatexSafe(tex, true, 'mathml');
      const div = document.createElement('div');
      div.className = 'typeveil-math-block';
      if (res.ok && res.html) {
        div.innerHTML = res.html;
      } else {
        div.textContent = tex;
      }
      node.replaceWith(div);
    }

    const anchors = Array.from(container.querySelectorAll<HTMLAnchorElement>('a[href]'));
    for (const anchor of anchors) {
      const rawHref = anchor.getAttribute('href') || '';
      const safeHref = sanitizeHtmlHref(rawHref);
      if (safeHref) {
        if (safeHref.startsWith('#') && safeHref.length > 1) {
          const matchedIdx = findHeadingIndexForAnchor(safeHref, exportedTocHeadings);
          anchor.setAttribute(
            'href',
            matchedIdx >= 0 ? `#${encodeURIComponent(exportedTocHeadings[matchedIdx].id)}` : safeHref,
          );
        } else {
          anchor.setAttribute('href', safeHref);
          anchor.setAttribute('rel', 'noopener noreferrer');
        }
      } else {
        anchor.removeAttribute('href');
      }
    }

    const tocBlocks = Array.from(container.querySelectorAll<HTMLElement>('[data-toc-block]'));
    if (tocBlocks.length > 0) {
      const tocHeadings =
        exportedTocHeadings.length > 0
          ? exportedTocHeadings
          : allowLiveTocFallback
            ? this.inlineToc.getHeadings()
            : [];
      for (const tocEl of tocBlocks) {
        tocEl.replaceWith(buildStaticTocNavElement(document, tocHeadings));
      }
    }

    const imgNodes = Array.from(container.querySelectorAll<HTMLImageElement>('img'));
    const relPaths = imgNodes
      .map((img) => img.getAttribute('data-raw-src') ?? img.getAttribute('src') ?? '')
      .filter((raw) => raw && !/^(https?:|data:|blob:)/i.test(raw));
    const inlinedMap = await resolveImages(Array.from(new Set(relPaths)));
    for (const img of imgNodes) {
      const raw = img.getAttribute('data-raw-src') ?? img.getAttribute('src') ?? '';
      img.removeAttribute('data-raw-src');
      if (raw) {
        if (Object.prototype.hasOwnProperty.call(inlinedMap, raw)) {
          img.setAttribute('src', inlinedMap[raw]);
        } else if (sanitizeHtmlImageSrc(raw)) {
          img.setAttribute('src', raw);
        } else {
          img.removeAttribute('src');
        }
      }
    }
    return container.innerHTML;
  }

  async buildSemanticExportHtml(
    resolveImages: (relPaths: string[]) => Promise<Record<string, string>>,
  ): Promise<string> {
    this.flushMarkdownSync();
    const pmRoot = this.proseHost?.querySelector('.typeveil-prosemirror');
    if (!pmRoot) return '';
    const clone = pmRoot.cloneNode(true) as HTMLElement;
    return this.finalizeExportHtmlContainer(clone, resolveImages);
  }

  async buildRichCopyPayload(
    resolveImages: (relPaths: string[]) => Promise<Record<string, string>>,
  ): Promise<{ html: string; plainText: string; isSelection: boolean; abortedNotice?: string }> {
    if (!this.editor || this.destroyed) {
      return { html: '', plainText: '', isSelection: false };
    }

    const closestEl = (node: Node | null, selector: string): HTMLElement | null => {
      const el = node instanceof HTMLElement ? node : node?.parentElement ?? null;
      return el?.closest<HTMLElement>(selector) ?? null;
    };

    // 1. Capture native DOM selection snapshots BEFORE any flushMarkdownSync (which could reset focus/selection).
    const domSel = window.getSelection();
    if (domSel && !domSel.isCollapsed && domSel.rangeCount > 0 && this.proseHost) {
      const anchorInHost = Boolean(domSel.anchorNode && this.proseHost.contains(domSel.anchorNode));
      const focusInHost = Boolean(domSel.focusNode && this.proseHost.contains(domSel.focusNode));
      if (anchorInHost || focusInHost) {
        // 1a. Embedded CM6 fenced code block selection
        const anchorCodeCm = closestEl(domSel.anchorNode, '.typeveil-codeblock-cm');
        const focusCodeCm = closestEl(domSel.focusNode, '.typeveil-codeblock-cm');
        if (anchorCodeCm || focusCodeCm) {
          if (anchorCodeCm && anchorCodeCm === focusCodeCm && this.proseHost.contains(anchorCodeCm)) {
            const selectedCode = domSel.toString();
            if (selectedCode.length > 0) {
              const codeBlockEl = anchorCodeCm.closest<HTMLElement>('.typeveil-codeblock');
              const lang = (
                codeBlockEl?.querySelector<HTMLInputElement>('.typeveil-codeblock-lang')?.value ||
                codeBlockEl?.getAttribute('data-code-lang') ||
                ''
              ).trim();
              const container = document.createElement('div');
              const pre = document.createElement('pre');
              const code = document.createElement('code');
              if (lang) code.className = `language-${lang}`;
              code.textContent = selectedCode;
              pre.appendChild(code);
              container.appendChild(pre);
              return { html: container.innerHTML, plainText: selectedCode, isSelection: true };
            }
          }
          return {
            html: '',
            plainText: '',
            isSelection: true,
            abortedNotice: '当前跨区域选区不支持局部富文本复制，请缩小选区范围',
          };
        }

        // 1b. Rendered HTML NodeView preview native DOM selection
        const anchorPreview = closestEl(domSel.anchorNode, '[data-typeveil-html-preview]');
        const focusPreview = closestEl(domSel.focusNode, '[data-typeveil-html-preview]');
        if (anchorPreview || focusPreview) {
          const previewOwner = anchorPreview?.closest<HTMLElement>('[data-typeveil-html-node]');
          const isSingleRenderPreview =
            Boolean(anchorPreview) &&
            anchorPreview === focusPreview &&
            this.proseHost.contains(anchorPreview!) &&
            previewOwner?.getAttribute('data-html-kind') === 'render';
          if (isSingleRenderPreview) {
            const range = domSel.getRangeAt(0);
            const frag = range.cloneContents();
            const plainText = domSel.toString();
            const container = document.createElement('div');
            const firstEl = frag.firstElementChild;
            if (firstEl && (firstEl.tagName === 'TD' || firstEl.tagName === 'TH')) {
              const table = document.createElement('table');
              const tbody = document.createElement('tbody');
              const tr = document.createElement('tr');
              tr.appendChild(frag);
              tbody.appendChild(tr);
              table.appendChild(tbody);
              container.appendChild(table);
            } else if (firstEl && firstEl.tagName === 'TR') {
              const table = document.createElement('table');
              const tbody = document.createElement('tbody');
              tbody.appendChild(frag);
              table.appendChild(tbody);
              container.appendChild(table);
            } else if (
              firstEl &&
              (firstEl.tagName === 'THEAD' ||
                firstEl.tagName === 'TBODY' ||
                firstEl.tagName === 'TFOOT')
            ) {
              const table = document.createElement('table');
              table.appendChild(frag);
              container.appendChild(table);
            } else {
              container.appendChild(frag);
            }
            const html = await this.finalizeExportHtmlContainer(container, resolveImages, false);
            return { html, plainText, isSelection: true };
          }
          // Disjoint/cross-preview selection -> abort even if a stale ProseMirror selection exists.
          return {
            html: '',
            plainText: '',
            isSelection: true,
            abortedNotice: '当前跨区域选区不支持局部富文本复制，请缩小选区范围',
          };
        }
      }
    }

    // 2. Check ProseMirror selection: serialize ONLY the selected slice when non-empty.
    const selectionExtract = this.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const { selection, schema } = view.state;
      if (selection.empty) return null;

      const slice = selection.content();
      if (slice.content.size === 0) return null;

      const container = document.createElement('div');
      const isPartialTableCellSelection =
        selection instanceof CellSelection && slice.content.firstChild?.type.name !== 'table';

      if (isPartialTableCellSelection) {
        const tableEl = document.createElement('table');
        const tbodyEl = document.createElement('tbody');
        tbodyEl.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(slice.content));
        tableEl.appendChild(tbodyEl);
        container.appendChild(tableEl);

        let plainText = '';
        if (
          slice.content.firstChild?.type.name === 'table_header_row' &&
          slice.content.childCount >= 2 &&
          schema.nodes.table
        ) {
          try {
            const tableNode = schema.nodes.table.create(null, slice.content);
            const tableDoc = schema.topNodeType.createAndFill(null, tableNode);
            if (tableDoc) {
              plainText = ctx.get(serializerCtx)(tableDoc).trimEnd();
            }
          } catch {
            plainText = '';
          }
        }
        if (!plainText) {
          const rows: string[] = [];
          slice.content.forEach((row) => {
            const cells: string[] = [];
            row.forEach((cell) => {
              if (
                cell.content.size === 0 ||
                (cell.childCount === 1 &&
                  cell.firstChild?.type.name === 'paragraph' &&
                  cell.firstChild.content.size === 0)
              ) {
                cells.push('');
                return;
              }
              let cellText = '';
              const cellDoc = schema.topNodeType.createAndFill(null, cell.content);
              if (cellDoc) {
                try {
                  cellText = ctx.get(serializerCtx)(cellDoc).trim().replace(/\r?\n+/g, '<br>');
                } catch {
                  cellText = '';
                }
              }
              if (!cellText) {
                cellText = cell.textContent.replace(/\r?\n+/g, ' ').trim();
              }
              cells.push(cellText);
            });
            rows.push(cells.join('\t'));
          });
          plainText = rows.join('\n');
        }
        return { container, plainText, allowLiveTocFallback: false };
      }

      const domFragment = DOMSerializer.fromSchema(schema).serializeFragment(slice.content);
      container.appendChild(domFragment);

      let tempDoc = schema.topNodeType.createAndFill(null, slice.content);
      if (!tempDoc && schema.nodes.paragraph) {
        const wrappedPara = schema.nodes.paragraph.createAndFill(null, slice.content);
        if (wrappedPara) {
          tempDoc = schema.topNodeType.createAndFill(null, wrappedPara);
        }
      }
      let plainText = '';
      if (tempDoc) {
        try {
          plainText = ctx.get(serializerCtx)(tempDoc).trimEnd();
        } catch {
          plainText = '';
        }
      }
      if (!plainText) {
        plainText = view.state.doc.textBetween(selection.from, selection.to, '\n\n');
      }

      const allowLiveTocFallback =
        selection instanceof NodeSelection && selection.node.type.name === 'toc_block';
      return { container, plainText, allowLiveTocFallback };
    });

    if (selectionExtract) {
      const html = await this.finalizeExportHtmlContainer(
        selectionExtract.container,
        resolveImages,
        selectionExtract.allowLiveTocFallback,
      );
      return { html, plainText: selectionExtract.plainText, isSelection: true };
    }

    // 3. Empty selection -> flush pending sub-drafts and copy full document explicitly.
    const fullMarkdown = this.flushMarkdownSync();
    const html = await this.buildSemanticExportHtml(resolveImages);
    return { html, plainText: fullMarkdown, isSelection: false };
  }

  focus(preventScroll = false): void {
    if (!this.editor || this.destroyed) return;
    const vp = this.mountEl.parentElement;
    const savedTop = vp ? vp.scrollTop : 0;
    const savedLeft = vp ? vp.scrollLeft : 0;
    this.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      if (preventScroll && view.dom instanceof HTMLElement) {
        view.dom.focus({ preventScroll: true });
      } else {
        view.focus();
      }
    });
    if (preventScroll && vp) {
      if (vp.scrollTop !== savedTop) vp.scrollTop = savedTop;
      if (vp.scrollLeft !== savedLeft) vp.scrollLeft = savedLeft;
    }
  }

  private async destroyMilkdownEditor(ed: Editor, created: boolean): Promise<void> {
    const destroyProseViewFallback = () => {
      try {
        ed.action((ctx) => {
          ctx.get(editorViewCtx)?.destroy();
        });
      } catch {
        // `editorViewCtx` may not be injected yet or may already be destroyed.
      }
    };

    if (!created) {
      // Milkdown 7.23.1 remains in `OnCreate` after a failed `create()` and `ed.destroy()` loops forever;
      // destroy any partially mounted ProseMirror view synchronously instead.
      destroyProseViewFallback();
      return;
    }

    let timer: ReturnType<typeof setTimeout> | null = null;
    let timedOut = false;
    try {
      const destroyPromise = ed.destroy().catch(() => {});
      const timeoutPromise = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, 500);
      });
      await Promise.race([destroyPromise, timeoutPromise]);
      if (timedOut) {
        destroyProseViewFallback();
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async destroy(): Promise<void> {
    if (this.destroyed && !this.editor && !this.proseHost) return;
    this.destroyed = true;
    this.readyForMutations = false;
    this.pendingDocSync = false;
    this.detachScrollRestore?.();
    this.detachScrollRestore = null;
    if (this.typewriterRaf !== null) {
      cancelAnimationFrame(this.typewriterRaf);
      this.typewriterRaf = null;
    }
    this.detachDomListeners?.();
    this.detachDomListeners = null;
    this.mathDrafts.clear();
    this.inlineToc.clear();
    this.popover?.destroy();
    this.popover = null;
    this.tableToolbar?.destroy();
    this.tableToolbar = null;
    this.headingPicker?.destroy();
    this.headingPicker = null;
    try {
      if (this.editor) {
        const ed = this.editor;
        this.editor = null;
        await this.destroyMilkdownEditor(ed, this.created);
      }
    } finally {
      this.proseHost?.remove();
      this.proseHost = null;
    }
  }
}
