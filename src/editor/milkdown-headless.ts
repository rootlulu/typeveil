import {
  Editor,
  defaultValueCtx,
  editorViewCtx,
  editorViewOptionsCtx,
  remarkStringifyOptionsCtx,
  rootCtx,
} from '@milkdown/kit/core';
import { clipboard } from '@milkdown/kit/plugin/clipboard';
import { history, redoCommand, undoCommand } from '@milkdown/kit/plugin/history';
import { indent } from '@milkdown/kit/plugin/indent';
import { trailing } from '@milkdown/kit/plugin/trailing';
import {
  codeBlockSchema,
  commonmark,
  createCodeBlockCommand,
  htmlSchema,
  imageSchema,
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
  wrapInHeadingCommand,
  wrapInOrderedListCommand,
} from '@milkdown/kit/preset/commonmark';
import { gfm, insertTableCommand, toggleStrikethroughCommand } from '@milkdown/kit/preset/gfm';
import { lift } from '@milkdown/kit/prose/commands';
import { keymap as proseKeymap } from '@milkdown/kit/prose/keymap';
import { NodeSelection, Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state';
import { addRowAfter, goToNextCell, isInTable } from '@milkdown/kit/prose/tables';
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view';
import { $prose, $view, callCommand, getMarkdown } from '@milkdown/kit/utils';
import { desktopApi, resolveMdAssetUrl } from '../bridge/tauri-api';
import { COMMON_EDITOR_CONTENT_ATTRS } from './cm6-theme';
import { CodeBlockCm6NodeView } from './codeblock-cm6-nodeview';
import { HeadingLevelPicker } from './heading-picker';
import { SafeHtmlNodeView } from './html-nodeview';
import { sanitizeHtmlHref, sanitizeHtmlImageSrc, unwrapHtmlNodesForExport } from './html-sanitizer';
import type { ImeAndInputGuard } from './ime-guard';
import { SafeImageNodeView } from './image-nodeview';
import { InlineLinkPopover } from './link-popover';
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

const focusBlockKey = new PluginKey<DecorationSet>('typeveilFocusActiveBlock');
const calloutBlockKey = new PluginKey<DecorationSet>('typeveilCalloutBlocks');
const liveSyntaxKey = new PluginKey<DecorationSet>('typeveilLiveSyntaxReveal');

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

export class MilkdownHeadlessController {
  private editor: Editor | null = null;
  private popover: InlineLinkPopover | null = null;
  private tableToolbar: TableFloatingToolbar | null = null;
  private headingPicker: HeadingLevelPicker | null = null;
  private mathDrafts = new MathDraftRegistry();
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

    const popover = new InlineLinkPopover(this.mountEl, this.callbacks.onDraftDirtyChange);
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
        ),
    );

    const [mathInlineView, mathBlockView] = createMathViewPlugins(
      this.callbacks.imeGuard,
      this.mathDrafts,
      this.callbacks.onDraftDirtyChange,
    );

    let lastHeadingHashBumpAt = 0;

    const addTableRowShortcut: Parameters<typeof proseKeymap>[0][string] = (
      state,
      dispatch,
      view,
    ) => {
      if (!isInTable(state)) return false;
      // Typeveil table shortcut: Ctrl/Cmd+Enter inserts a new row below and focuses its first cell.
      if (addRowAfter(state, dispatch)) {
        if (view) {
          goToNextCell(1)(view.state, view.dispatch);
        }
        return true;
      }
      return false;
    };

    const blockquoteExitKeymap = $prose(() =>
      proseKeymap({
        Tab: (state, dispatch, view) => {
          if (!isInTable(state)) return false;
          // Move to next table cell; if already at the last cell, auto-append a new row like Typeveil!
          if (goToNextCell(1)(state, dispatch)) {
            return true;
          }
          if (addRowAfter(state, dispatch)) {
            if (view) {
              goToNextCell(1)(view.state, view.dispatch);
            }
            return true;
          }
          return true;
        },
        'Mod-Enter': addTableRowShortcut,
        'Ctrl-Enter': addTableRowShortcut,
        'Shift-Enter': (state, dispatch) => {
          if (!isInTable(state)) return false;
          const brType = state.schema.nodes.hardbreak;
          if (!brType) return false;
          if (dispatch) {
            dispatch(state.tr.replaceSelectionWith(brType.create()).scrollIntoView());
          }
          return true;
        },
        ArrowRight: (state, dispatch) => {
          const { $from, empty } = state.selection;
          if (!empty || !$from.parent.isTextblock) return false;
          // Typeveil inline-mark escape: at the trailing end of a block with active inline code/bold/italic/strike,
          // pressing ArrowRight clears storedMarks so the user can immediately type plain text.
          if ($from.parentOffset !== $from.parent.content.size) return false;
          const activeMarks = state.storedMarks ?? $from.marks();
          const escapable = ['inlineCode', 'strong', 'emphasis', 'strike_through'];
          if (activeMarks.some((m) => escapable.includes(m.type.name))) {
            if (dispatch) {
              dispatch(state.tr.setStoredMarks([]));
            }
            return true;
          }
          return false;
        },
        Enter: (state, dispatch) => {
          const { $from, empty } = state.selection;
          if (!empty) return false;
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

          // Typeveil Enter-triggered block shorthands on top-level paragraphs:
          // ```lang + Enter, $$ + Enter, ---/*** /___ + Enter, | col1 | col2 | + Enter
          if ($from.parent.type.name === 'paragraph' && $from.depth === 1) {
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
        Backspace: (state, dispatch) => {
          const { $from, empty } = state.selection;
          if (!empty || $from.parentOffset !== 0) return false;
          // Typeveil behavior: Backspace at start of heading steps level down (### -> ## -> # -> paragraph)
          // instead of awkwardly merging the heading into the previous block.
          if ($from.parent.type.name === 'heading') {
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
          // Backspace at start of first paragraph inside blockquote lifts cleanly out of blockquote
          if (
            $from.parent.type.name === 'paragraph' &&
            $from.depth >= 2 &&
            $from.node($from.depth - 1).type.name === 'blockquote' &&
            $from.index($from.depth - 1) === 0
          ) {
            return lift(state, dispatch);
          }
          return false;
        },
      }),
    );

    // Live Markdown syntax reveal (Seamless):
    // - Active heading reveals inline `# `..`###### ` via CSS ::before (zero DOM textContent pollution)
    // - Active bold/italic/code/strikethrough reveals muted `**`/`*`/`~`/`` ` `` boundaries around the mark span
    const liveSyntaxRevealPlugin = $prose(() => {
      const INLINE_MARKS = ['inlineCode', 'strong', 'emphasis', 'strike_through'] as const;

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
            const markNames = new Set<string>();
            if (child.isText) {
              for (const m of child.marks) {
                if ((INLINE_MARKS as readonly string[]).includes(m.type.name)) {
                  markNames.add(m.type.name);
                }
              }
            }
            segs.push({ from: cursor, to: cursor + len, marks: markNames });
            cursor += len;
          });

          // Find segment containing caret (prefer segment right before caret if at boundary, or after)
          let activeIdx = segs.findIndex(
            (s) => parentOffset > s.from && parentOffset < s.to && s.marks.size > 0,
          );
          if (activeIdx < 0) {
            activeIdx = segs.findIndex(
              (s) => parentOffset === s.to && s.marks.size > 0,
            );
          }
          if (activeIdx < 0) {
            activeIdx = segs.findIndex(
              (s) => parentOffset === s.from && s.marks.size > 0,
            );
          }

          if (activeIdx >= 0) {
            const activeMarks = segs[activeIdx].marks;
            const primaryKind = activeMarks.has('inlineCode')
              ? 'code'
              : activeMarks.has('strong') && activeMarks.has('emphasis')
                ? 'strong-em'
                : activeMarks.has('strong')
                  ? 'strong'
                  : activeMarks.has('emphasis')
                    ? 'em'
                    : activeMarks.has('strike_through')
                      ? 'strike'
                      : null;

            if (primaryKind) {
              const matchesPrimary = (m: Set<string>) => {
                if (primaryKind === 'code') return m.has('inlineCode');
                if (primaryKind === 'strong-em') return m.has('strong') && m.has('emphasis');
                if (primaryKind === 'strong') return m.has('strong');
                if (primaryKind === 'em') return m.has('emphasis');
                return m.has('strike_through');
              };
              let startIdx = activeIdx;
              while (startIdx > 0 && matchesPrimary(segs[startIdx - 1].marks)) {
                startIdx--;
              }
              let endIdx = activeIdx;
              while (endIdx + 1 < segs.length && matchesPrimary(segs[endIdx + 1].marks)) {
                endIdx++;
              }
              const spanFrom = parentStart + segs[startIdx].from;
              const spanTo = parentStart + segs[endIdx].to;
              if (spanTo > spanFrom) {
                decos.push(
                  Decoration.inline(spanFrom, spanTo, {
                    class: `typeveil-active-mark typeveil-active-mark-${primaryKind}`,
                  }),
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
            tr.selectionSet || tr.docChanged ? buildLiveSyntaxDecos(newState) : prev,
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
      return new Plugin({
        appendTransaction: (transactions, oldState, newState) => {
          // Typeveil task list ergonomics: pressing Enter on a checked task `- [x] done|` creates
          // a NEW unchecked task `- [ ] |` instead of inheriting `checked: true`.
          if (!transactions.some((tr) => tr.docChanged)) return null;
          if (transactions.some((tr) => Boolean(tr.getMeta('history$')))) return null;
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
          handleTextInput: (view, from, to, text) => {
            if (from !== to) return false;
            const $from = view.state.doc.resolve(from);
            if ($from.parent.type.name === 'heading' && $from.parentOffset === 0) {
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
            return false;
          },
          handleDOMEvents: {
            click: (_view, event) => {
              const target = event.target instanceof HTMLElement ? event.target : null;
              const anchor = target?.closest('a[href]');
              if (anchor instanceof HTMLAnchorElement) {
                event.preventDefault();
                if (event.ctrlKey || event.metaKey) {
                  const href = anchor.getAttribute('href') || '';
                  if (/^https?:\/\//i.test(href)) {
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
        ctx.update(remarkStringifyOptionsCtx, (prev) => ({
          ...prev,
          bullet: '-' as const,
          fence: '`' as const,
          fences: true,
          rule: '-' as const,
          listItemIndent: 'one' as const,
        }));
        ctx.update(editorViewOptionsCtx, (prev) => ({
          ...prev,
          attributes: {
            ...(typeof prev.attributes === 'object' ? prev.attributes : {}),
            ...COMMON_EDITOR_CONTENT_ATTRS,
            class: 'typeveil-prosemirror',
          },
        }));
      })
      .use(blockquoteExitKeymap)
      .use(commonmark)
      .use(gfm)
      .use(remarkMathPlugin)
      .use(mathInlineSchema)
      .use(mathBlockSchema)
      .use(insertMathBlockCommand)
      .use(mathInlineInputRule)
      .use(mathBlockInputRule)
      .use(history)
      .use(typeveilInteractionPlugin)
      .use(clipboard)
      .use(indent)
      .use(trailing)
      .use(codeBlockViewPlugin)
      .use(safeImageViewPlugin)
      .use(safeHtmlViewPlugin)
      .use(mathInlineView)
      .use(mathBlockView)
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
          '.typeveil-codeblock, .typeveil-math-block, .typeveil-math-inline, .typeveil-link-popover, .typeveil-html-node',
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

  private getMarkdownHeadingElements(): HTMLElement[] {
    if (!this.proseHost) return [];
    return Array.from(this.proseHost.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')).filter(
      (el) =>
        !el.closest('[data-typeveil-html-node], blockquote, li') &&
        (el.textContent?.trim().length ?? 0) > 0,
    );
  }

  scrollToHeadingIndex(headingIdx: number): void {
    const headings = this.getMarkdownHeadingElements();
    const target = headings[headingIdx];
    if (target instanceof HTMLElement) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  private reportActiveHeadingFromSelection(view: { state: { doc: Parameters<typeof DecorationSet.create>[0]; selection: { head: number } } }): void {
    let headingIdx = -1;
    let current = 0;
    const cursorPos = view.state.selection.head;
    view.state.doc.forEach((node, pos) => {
      if (node.type.name === 'heading' && node.textContent.trim().length > 0) {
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
    const headings = this.getMarkdownHeadingElements();
    if (headings.length === 0) return;
    const vpTop = viewport.getBoundingClientRect().top + 96;
    let activeIdx = 0;
    for (let i = 0; i < headings.length; i++) {
      if (headings[i].getBoundingClientRect().top <= vpTop) {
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
      case 'h6':
        this.editor.action(callCommand(wrapInHeadingCommand.key, Number(action.slice(1))));
        break;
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
      case 'ul':
        this.editor.action(callCommand(wrapInBulletListCommand.key));
        break;
      case 'ol':
        this.editor.action(callCommand(wrapInOrderedListCommand.key));
        break;
      case 'task':
        this.toggleTaskList();
        break;
      case 'hr':
        this.editor.action(callCommand(insertHrCommand.key));
        break;
      case 'bold':
        this.editor.action(callCommand(toggleStrongCommand.key));
        break;
      case 'italic':
        this.editor.action(callCommand(toggleEmphasisCommand.key));
        break;
      case 'strike':
        this.editor.action(callCommand(toggleStrikethroughCommand.key));
        break;
      case 'inline_code':
        this.editor.action(callCommand(toggleInlineCodeCommand.key));
        break;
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
        if ($from.marks().some((m) => m.type === linkType)) {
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
      const { from, to, empty } = view.state.selection;
      if (empty) return;
      view.dispatch(view.state.tr.removeMark(from, to, null));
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

  async buildSemanticExportHtml(
    resolveImages: (relPaths: string[]) => Promise<Record<string, string>>,
  ): Promise<string> {
    this.flushMarkdownSync();
    const pmRoot = this.proseHost?.querySelector('.typeveil-prosemirror');
    if (!pmRoot) return '';
    const clone = pmRoot.cloneNode(true) as HTMLElement;

    // Strip ephemeral search/focus/live-syntax decorations from exported HTML.
    clone.querySelectorAll('.typeveil-find-match').forEach((span) => {
      span.replaceWith(...Array.from(span.childNodes));
    });
    clone.querySelectorAll('.typeveil-focus-active-block').forEach((el) => {
      el.classList.remove('typeveil-focus-active-block');
    });
    clone.querySelectorAll('.typeveil-active-heading').forEach((el) => {
      el.classList.remove('typeveil-active-heading');
      el.removeAttribute('data-heading-level');
    });
    clone.querySelectorAll('.typeveil-active-mark').forEach((span) => {
      span.replaceWith(...Array.from(span.childNodes));
    });
    clone.querySelectorAll('.typeveil-image-editor-bar, .typeveil-image-broken').forEach((el) => {
      el.remove();
    });

    unwrapHtmlNodesForExport(clone);

    // Render Mermaid blocks in deterministic light ('neutral') SVG, and normal code blocks as static <pre><code>.
    const codeBlocks = Array.from(clone.querySelectorAll<HTMLElement>('.typeveil-codeblock'));
    for (const block of codeBlocks) {
      const printPre = block.querySelector('.typeveil-codeblock-print-only');
      const langInput = block.querySelector<HTMLInputElement>('.typeveil-codeblock-lang');
      const lang = (langInput?.value || block.getAttribute('data-code-lang') || '').trim();
      const rawCode = printPre?.textContent ?? '';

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
    const inlineMaths = Array.from(clone.querySelectorAll<HTMLElement>('[data-math-inline]'));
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

    const blockMaths = Array.from(clone.querySelectorAll<HTMLElement>('[data-math-block]'));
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

    const anchors = Array.from(clone.querySelectorAll<HTMLAnchorElement>('a[href]'));
    for (const anchor of anchors) {
      const rawHref = anchor.getAttribute('href') || '';
      const safeHref = sanitizeHtmlHref(rawHref);
      if (safeHref) {
        anchor.setAttribute('href', safeHref);
        anchor.setAttribute('rel', 'noopener noreferrer');
      } else {
        anchor.removeAttribute('href');
      }
    }

    const imgNodes = Array.from(clone.querySelectorAll<HTMLImageElement>('img[data-raw-src]'));
    const relPaths = imgNodes
      .map((img) => img.getAttribute('data-raw-src') || '')
      .filter((raw) => raw && !/^(https?:|data:|blob:)/i.test(raw));
    const inlinedMap = await resolveImages(Array.from(new Set(relPaths)));
    for (const img of imgNodes) {
      const raw = img.getAttribute('data-raw-src') || '';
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
    return clone.innerHTML;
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
