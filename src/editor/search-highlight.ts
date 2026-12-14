import { isolateHistory } from '@codemirror/commands';
import { StateEffect, StateField } from '@codemirror/state';
import { Decoration as CmDecoration, type DecorationSet as CmDecorationSet, EditorView as CmEditorView } from '@codemirror/view';
import { closeHistory } from '@milkdown/kit/prose/history';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state';
import { Decoration as PmDecoration, DecorationSet as PmDecorationSet, type EditorView as ProseEditorView } from '@milkdown/kit/prose/view';

export interface SearchQuerySpec {
  query: string;
  caseSensitive: boolean;
  wholeWord?: boolean;
  activeIndex: number;
}

export interface SearchJumpTarget {
  query: string;
  caseSensitive: boolean;
  wholeWord?: boolean;
  line: number;
  col: number;
  matchLen: number;
  lineText?: string;
  occurrenceInFile?: number;
  totalLines?: number;
}

export interface DocMatchSpan {
  from: number;
  to: number;
}

function escapeLiteralRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const MAX_SEARCH_DECORATIONS = 2000;
const MAX_SEARCH_MATCHES = 20_000;

const UNICODE_WORD_RE = /[\p{L}\p{M}\p{N}_]/u;
const CJK_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function isWordChar(cp: string): boolean {
  return Boolean(cp) && UNICODE_WORD_RE.test(cp) && !CJK_SCRIPT_RE.test(cp);
}

function firstCodePointStr(str: string, idx = 0): string {
  if (idx < 0 || idx >= str.length) return '';
  const cp = str.codePointAt(idx);
  if (cp === undefined) return '';
  return cp > 0xffff ? str.slice(idx, idx + 2) : str[idx];
}

function prevCodePointStr(str: string, idx: number): string {
  if (idx <= 0) return '';
  const low = str.charCodeAt(idx - 1);
  if (low >= 0xdc00 && low <= 0xdfff && idx >= 2) {
    const high = str.charCodeAt(idx - 2);
    if (high >= 0xd800 && high <= 0xdbff) {
      return str.slice(idx - 2, idx);
    }
  }
  return str[idx - 1];
}

export function findLiteralSpans(
  text: string,
  query: string,
  caseSensitive: boolean,
  maxMatches = MAX_SEARCH_MATCHES,
  wholeWord = false,
): Array<{ start: number; end: number }> {
  if (!query || maxMatches <= 0) return [];
  // Match directly on `text` with Unicode-aware RegExp (1:1 Simple Case Folding)
  // so UTF-16 code-unit offsets remain exact without lowercasing offset drift.
  const re = new RegExp(escapeLiteralRegex(query), caseSensitive ? 'gu' : 'giu');
  const out: Array<{ start: number; end: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    const start = match.index;
    const end = match.index + match[0].length;
    if (wholeWord) {
      const first = firstCodePointStr(match[0], 0);
      const last = prevCodePointStr(match[0], match[0].length);
      const badLeft = isWordChar(first) && isWordChar(prevCodePointStr(text, start));
      const badRight = isWordChar(last) && isWordChar(firstCodePointStr(text, end));
      if (badLeft || badRight) {
        // Step forward by 1 code point so overlapping candidates (e.g. `a-a` in `ba-a-a`) are not skipped.
        re.lastIndex = start + Math.max(1, firstCodePointStr(text, start).length);
        continue;
      }
    }
    out.push({ start, end });
    if (out.length >= maxMatches) break;
  }
  return out;
}

function computeDecorationWindow(total: number, activeIndex: number): [number, number] {
  if (total <= MAX_SEARCH_DECORATIONS) return [0, total];
  const half = Math.floor(MAX_SEARCH_DECORATIONS / 2);
  let start = Math.max(0, activeIndex - half);
  let end = start + MAX_SEARCH_DECORATIONS;
  if (end > total) {
    end = total;
    start = Math.max(0, end - MAX_SEARCH_DECORATIONS);
  }
  return [start, end];
}

/**
 * Scans ProseMirror textblocks, concatenating contiguous text runs across inline marks
 * while breaking cleanly at atomic inline nodes (`image`, `hardbreak`, `math_inline`) and block boundaries.
 */
export function collectProseMirrorMatches(
  doc: ProseNode,
  query: string,
  caseSensitive: boolean,
  wholeWord = false,
): DocMatchSpan[] {
  if (!query) return [];
  const matches: DocMatchSpan[] = [];

  doc.descendants((node, pos) => {
    if (matches.length >= MAX_SEARCH_MATCHES) return false;
    if (!node.isTextblock) return true;

    const chunks: string[] = [];
    const spans: Array<{ textStart: number; docStart: number; len: number }> = [];
    let runLen = 0;

    const mapOffsetToDoc = (targetOffset: number): number => {
      let lo = 0;
      let hi = spans.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const s = spans[mid];
        if (targetOffset < s.textStart) {
          hi = mid - 1;
        } else if (targetOffset >= s.textStart + s.len) {
          lo = mid + 1;
        } else {
          return s.docStart + (targetOffset - s.textStart);
        }
      }
      const last = spans[spans.length - 1];
      return last.docStart + last.len;
    };

    const flushSegment = () => {
      if (chunks.length === 0) return;
      const remaining = MAX_SEARCH_MATCHES - matches.length;
      if (remaining > 0) {
        const runText = chunks.length === 1 ? chunks[0] : chunks.join('');
        const localHits = findLiteralSpans(runText, query, caseSensitive, remaining, wholeWord);
        for (const hit of localHits) {
          matches.push({
            from: mapOffsetToDoc(hit.start),
            to: mapOffsetToDoc(hit.end - 1) + 1,
          });
        }
      }
      chunks.length = 0;
      spans.length = 0;
      runLen = 0;
    };

    node.forEach((child, offset) => {
      if (child.isText && child.text) {
        const childStart = pos + 1 + offset;
        chunks.push(child.text);
        spans.push({ textStart: runLen, docStart: childStart, len: child.text.length });
        runLen += child.text.length;
      } else {
        flushSegment();
      }
    });
    flushSegment();
    return false;
  });

  return matches;
}

export const pmSearchPluginKey = new PluginKey<{
  spec: SearchQuerySpec;
  matches: DocMatchSpan[];
  deco: PmDecorationSet;
}>('typeveilSearch');

function buildPmSearchState(
  doc: ProseNode,
  spec: SearchQuerySpec,
  cachedMatches?: DocMatchSpan[],
) {
  const matches =
    cachedMatches ??
    collectProseMirrorMatches(doc, spec.query, spec.caseSensitive, Boolean(spec.wholeWord));
  if (matches.length === 0) {
    return { spec: { ...spec, activeIndex: 0 }, matches, deco: PmDecorationSet.empty };
  }
  const clampedIdx = ((spec.activeIndex % matches.length) + matches.length) % matches.length;
  const normalizedSpec = { ...spec, activeIndex: clampedIdx };
  const [winStart, winEnd] = computeDecorationWindow(matches.length, clampedIdx);
  const decos: PmDecoration[] = [];
  for (let idx = winStart; idx < winEnd; idx++) {
    const m = matches[idx];
    const active = idx === clampedIdx;
    decos.push(
      PmDecoration.inline(
        m.from,
        m.to,
        {
          class: active ? 'typeveil-find-match typeveil-find-match-active' : 'typeveil-find-match',
        },
        { searchMatch: true, active },
      ),
    );
  }
  return {
    spec: normalizedSpec,
    matches,
    deco: PmDecorationSet.create(doc, decos),
  };
}

export function createProseMirrorSearchPlugin(
  onMatchesChange?: (stats: { total: number; activeIndex: number }) => void,
): Plugin {
  return new Plugin({
    key: pmSearchPluginKey,
    state: {
      init: (_, state) =>
        buildPmSearchState(state.doc, { query: '', caseSensitive: false, activeIndex: 0 }),
      apply: (tr, prev, _oldState, newState) => {
        const meta = tr.getMeta(pmSearchPluginKey) as Partial<SearchQuerySpec> | undefined;
        if (meta) {
          const nextSpec = { ...prev.spec, ...meta };
          const canReuseMatches =
            !tr.docChanged &&
            nextSpec.query === prev.spec.query &&
            nextSpec.caseSensitive === prev.spec.caseSensitive &&
            Boolean(nextSpec.wholeWord) === Boolean(prev.spec.wholeWord);
          return buildPmSearchState(newState.doc, nextSpec, canReuseMatches ? prev.matches : undefined);
        }
        if (tr.docChanged && prev.spec.query) {
          return buildPmSearchState(newState.doc, prev.spec);
        }
        return prev;
      },
    },
    view: () => ({
      update: (view, prevState) => {
        if (!onMatchesChange || view.state.doc.eq(prevState.doc)) return;
        const cur = pmSearchPluginKey.getState(view.state);
        const prev = pmSearchPluginKey.getState(prevState);
        if (!cur?.spec.query) return;
        if (
          cur.matches.length !== prev?.matches.length ||
          cur.spec.activeIndex !== prev?.spec.activeIndex
        ) {
          onMatchesChange({ total: cur.matches.length, activeIndex: cur.spec.activeIndex });
        }
      },
    }),
    props: {
      decorations(state) {
        return pmSearchPluginKey.getState(state)?.deco ?? PmDecorationSet.empty;
      },
    },
  });
}

export function updateProseMirrorSearch(
  view: ProseEditorView,
  spec: SearchQuerySpec,
  scrollToActive: boolean,
  closeUndoBoundary = false,
): { total: number; activeIndex: number } {
  let tr = view.state.tr
    .setMeta(pmSearchPluginKey, spec)
    .setMeta('addToHistory', false);
  if (closeUndoBoundary) {
    tr = closeHistory(tr);
  }
  view.dispatch(tr);
  const next = pmSearchPluginKey.getState(view.state);
  if (!next || next.matches.length === 0) {
    return { total: 0, activeIndex: 0 };
  }
  if (scrollToActive) {
    const active = next.matches[next.spec.activeIndex];
    if (active) {
      try {
        const domPos = view.domAtPos(active.from);
        const el = domPos.node instanceof HTMLElement ? domPos.node : domPos.node.parentElement;
        el?.scrollIntoView({ block: 'center' });
      } catch {
        // Ignore transient DOM lookup errors inside custom NodeViews.
      }
    }
  }
  return { total: next.matches.length, activeIndex: next.spec.activeIndex };
}

export function replaceInProseMirror(
  view: ProseEditorView,
  spec: SearchQuerySpec,
  replacement: string,
  replaceAll: boolean,
): { total: number; activeIndex: number } {
  const matches = collectProseMirrorMatches(
    view.state.doc,
    spec.query,
    spec.caseSensitive,
    Boolean(spec.wholeWord),
  );
  if (matches.length === 0) {
    return { total: 0, activeIndex: 0 };
  }

  const clampedIdx = ((spec.activeIndex % matches.length) + matches.length) % matches.length;
  const targets = replaceAll ? matches : [matches[clampedIdx]];

  // Isolate Undo history before & after, and apply replacements in strictly reverse order.
  let tr = closeHistory(view.state.tr);
  for (let i = targets.length - 1; i >= 0; i--) {
    const { from, to } = targets[i];
    const $from = tr.doc.resolve(from);
    const inheritedMarks = $from.nodeAfter?.marks ?? $from.marks();
    if (replacement.length > 0) {
      tr = tr.replaceWith(from, to, view.state.schema.text(replacement, inheritedMarks));
    } else {
      tr = tr.delete(from, to);
    }
  }
  let nextActiveIndex = spec.activeIndex;
  if (!replaceAll && targets.length === 1) {
    const replacedEnd = targets[0].from + replacement.length;
    const newCursor = Math.min(replacedEnd, tr.doc.content.size);
    tr = tr.setSelection(TextSelection.near(tr.doc.resolve(newCursor)));
    view.dispatch(tr);
    const remaining = collectProseMirrorMatches(
      view.state.doc,
      spec.query,
      spec.caseSensitive,
      Boolean(spec.wholeWord),
    );
    if (remaining.length > 0) {
      const afterIdx = remaining.findIndex((m) => m.from >= replacedEnd);
      nextActiveIndex = afterIdx >= 0 ? afterIdx : 0;
    } else {
      nextActiveIndex = 0;
    }
    return updateProseMirrorSearch(view, { ...spec, activeIndex: nextActiveIndex }, true, true);
  }
  view.dispatch(tr);

  // Close the post-replacement Undo boundary on the subsequent metadata transaction
  // so typing immediately at the end of a replaced match starts an independent Undo group.
  return updateProseMirrorSearch(view, { ...spec, activeIndex: 0 }, true, true);
}

export const pmJumpHighlightPluginKey = new PluginKey<{
  span: DocMatchSpan | null;
  deco: PmDecorationSet;
}>('typeveilGlobalJumpHighlight');

export function createProseMirrorJumpHighlightPlugin(
  onHighlightChange?: (active: boolean) => void,
): Plugin {
  return new Plugin({
    key: pmJumpHighlightPluginKey,
    state: {
      init: () => ({ span: null as DocMatchSpan | null, deco: PmDecorationSet.empty }),
      apply: (tr, prev, _oldState, newState) => {
        const meta = tr.getMeta(pmJumpHighlightPluginKey) as DocMatchSpan | null | undefined;
        if (meta !== undefined) {
          if (!meta || meta.from >= meta.to || meta.to > newState.doc.content.size) {
            return { span: null, deco: PmDecorationSet.empty };
          }
          return {
            span: meta,
            deco: PmDecorationSet.create(newState.doc, [
              PmDecoration.inline(
                meta.from,
                meta.to,
                { class: 'typeveil-find-match typeveil-find-match-active typeveil-global-jump-match' },
                { globalJumpMatch: true },
              ),
            ]),
          };
        }
        if (tr.docChanged && prev.span !== null) {
          return { span: null, deco: PmDecorationSet.empty };
        }
        return prev;
      },
    },
    view: () => ({
      update: (view, prevState) => {
        if (!onHighlightChange) return;
        const prevActive = Boolean(pmJumpHighlightPluginKey.getState(prevState)?.span);
        const curActive = Boolean(pmJumpHighlightPluginKey.getState(view.state)?.span);
        if (prevActive !== curActive) {
          onHighlightChange(curActive);
        }
      },
    }),
    props: {
      decorations(state) {
        return pmJumpHighlightPluginKey.getState(state)?.deco ?? PmDecorationSet.empty;
      },
    },
  });
}

export function clearProseMirrorJumpHighlight(view: ProseEditorView): void {
  if (!pmJumpHighlightPluginKey.getState(view.state)?.span) return;
  view.dispatch(
    view.state.tr.setMeta(pmJumpHighlightPluginKey, null).setMeta('addToHistory', false),
  );
}

export function jumpToProseMirrorSearchMatch(
  view: ProseEditorView,
  target: SearchJumpTarget,
  cleanedLineText = '',
): { found: boolean; total: number; activeIndex: number } {
  const matches = collectProseMirrorMatches(
    view.state.doc,
    target.query,
    target.caseSensitive,
    Boolean(target.wholeWord),
  );
  if (matches.length === 0) {
    clearProseMirrorJumpHighlight(view);
    return { found: false, total: 0, activeIndex: 0 };
  }

  let bestIdx = Math.min(matches.length - 1, Math.max(0, target.occurrenceInFile ?? 0));
  const rawLineTrimmed = (target.lineText ?? '').trim();
  const hasContext = Boolean(cleanedLineText || rawLineTrimmed);

  if (hasContext) {
    const cleanNeedle = target.caseSensitive ? cleanedLineText : cleanedLineText.toLowerCase();
    const rawNeedle = target.caseSensitive ? rawLineTrimmed : rawLineTrimmed.toLowerCase();
    const docSize = Math.max(1, view.state.doc.content.size);
    const approxRatio =
      target.totalLines && target.totalLines > 1
        ? (target.line - 1) / (target.totalLines - 1)
        : 0;
    let bestScore = 0;
    let bestDist = Infinity;

    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const $pos = view.state.doc.resolve(m.from);
      const isCodeBlock = $pos.parent.type.name === 'code_block';
      const needle = isCodeBlock ? rawNeedle : cleanNeedle || rawNeedle;
      const blockText = $pos.parent.textContent.trim();
      const hay = target.caseSensitive ? blockText : blockText.toLowerCase();
      let score = 0;
      if (needle) {
        if (hay === needle) score = 3;
        else if (hay.includes(needle)) score = 2;
        else if (needle.includes(hay) && hay.length >= target.query.length) score = 1;
      }

      const dist =
        typeof target.occurrenceInFile === 'number'
          ? Math.abs(i - target.occurrenceInFile)
          : Math.abs(m.from / docSize - approxRatio) * 100;

      if (score > bestScore || (score === bestScore && score > 0 && dist < bestDist)) {
        bestScore = score;
        bestDist = dist;
        bestIdx = i;
      }
    }

    // Do not mis-jump to an unrelated occurrence if the target line context matched nothing
    // (e.g., match lives inside a hidden Markdown link URL or HTML comment).
    if (bestScore === 0) {
      clearProseMirrorJumpHighlight(view);
      return { found: false, total: matches.length, activeIndex: 0 };
    }
  }

  const chosen = matches[bestIdx];
  if (!chosen) {
    clearProseMirrorJumpHighlight(view);
    return { found: false, total: matches.length, activeIndex: 0 };
  }

  let tr = view.state.tr
    .setMeta(pmJumpHighlightPluginKey, chosen)
    .setMeta('addToHistory', false);
  try {
    tr = tr.setSelection(TextSelection.create(view.state.doc, chosen.from, chosen.to)).scrollIntoView();
  } catch {
    // Fallback to highlight + DOM scroll if selection crosses an atomic boundary.
  }
  view.dispatch(tr);

  try {
    const domPos = view.domAtPos(chosen.from);
    const el = domPos.node instanceof HTMLElement ? domPos.node : domPos.node.parentElement;
    el?.scrollIntoView({ block: 'center' });
  } catch {
    // Ignore transient DOM lookup errors inside custom NodeViews.
  }

  return { found: true, total: matches.length, activeIndex: bestIdx };
}

// === CodeMirror 6 Source Mode Search & Replace ===

export const setCmSearchSpecEffect = StateEffect.define<SearchQuerySpec>();

export const cmSearchField = StateField.define<{
  spec: SearchQuerySpec;
  matches: DocMatchSpan[];
  deco: CmDecorationSet;
}>({
  create() {
    return {
      spec: { query: '', caseSensitive: false, activeIndex: 0 },
      matches: [],
      deco: CmDecoration.none,
    };
  },
  update(prev, tr) {
    let spec = prev.spec;
    let changed = tr.docChanged;
    for (const eff of tr.effects) {
      if (eff.is(setCmSearchSpecEffect)) {
        spec = eff.value;
        changed = true;
      }
    }
    if (!changed) return prev;
    if (!spec.query) {
      return {
        spec: { ...spec, activeIndex: 0 },
        matches: [],
        deco: CmDecoration.none,
      };
    }
    const canReuseMatches =
      !tr.docChanged &&
      spec.query === prev.spec.query &&
      spec.caseSensitive === prev.spec.caseSensitive &&
      Boolean(spec.wholeWord) === Boolean(prev.spec.wholeWord);
    const matches = canReuseMatches
      ? prev.matches
      : findLiteralSpans(
          tr.state.doc.toString(),
          spec.query,
          spec.caseSensitive,
          MAX_SEARCH_MATCHES,
          Boolean(spec.wholeWord),
        ).map((h) => ({
          from: h.start,
          to: h.end,
        }));
    if (matches.length === 0) {
      return { spec: { ...spec, activeIndex: 0 }, matches, deco: CmDecoration.none };
    }
    const clampedIdx = ((spec.activeIndex % matches.length) + matches.length) % matches.length;
    const [winStart, winEnd] = computeDecorationWindow(matches.length, clampedIdx);
    const decos = [];
    for (let idx = winStart; idx < winEnd; idx++) {
      const m = matches[idx];
      decos.push(
        CmDecoration.mark({
          class:
            idx === clampedIdx ? 'typeveil-find-match typeveil-find-match-active' : 'typeveil-find-match',
        }).range(m.from, m.to),
      );
    }
    return {
      spec: { ...spec, activeIndex: clampedIdx },
      matches,
      deco: CmDecoration.set(decos, true),
    };
  },
  provide: (f) => CmEditorView.decorations.from(f, (val) => val.deco),
});

export function updateCmSearch(
  view: CmEditorView,
  spec: SearchQuerySpec,
  scrollToActive: boolean,
): { total: number; activeIndex: number } {
  view.dispatch({ effects: setCmSearchSpecEffect.of(spec) });
  const field = view.state.field(cmSearchField);
  if (field.matches.length === 0) {
    return { total: 0, activeIndex: 0 };
  }
  if (scrollToActive) {
    const active = field.matches[field.spec.activeIndex];
    if (active) {
      view.dispatch({ effects: CmEditorView.scrollIntoView(active.from, { y: 'center' }) });
    }
  }
  return { total: field.matches.length, activeIndex: field.spec.activeIndex };
}

export const setCmJumpHighlightEffect = StateEffect.define<DocMatchSpan | null>();

export const cmJumpHighlightField = StateField.define<{
  span: DocMatchSpan | null;
  deco: CmDecorationSet;
}>({
  create() {
    return { span: null, deco: CmDecoration.none };
  },
  update(prev, tr) {
    for (const eff of tr.effects) {
      if (eff.is(setCmJumpHighlightEffect)) {
        const span = eff.value;
        if (!span || span.from >= span.to || span.to > tr.state.doc.length) {
          return { span: null, deco: CmDecoration.none };
        }
        return {
          span,
          deco: CmDecoration.set([
            CmDecoration.mark({
              class: 'typeveil-find-match typeveil-find-match-active typeveil-global-jump-match',
            }).range(span.from, span.to),
          ]),
        };
      }
    }
    if (tr.docChanged && prev.span !== null) {
      return { span: null, deco: CmDecoration.none };
    }
    return prev;
  },
  provide: (f) => CmEditorView.decorations.from(f, (val) => val.deco),
});

export function clearCmJumpHighlight(view: CmEditorView): void {
  if (!view.state.field(cmJumpHighlightField, false)?.span) return;
  view.dispatch({ effects: setCmJumpHighlightEffect.of(null) });
}

export function jumpToCmSearchMatch(
  view: CmEditorView,
  target: SearchJumpTarget,
): { found: boolean; total: number; activeIndex: number } {
  const clampedLine = Math.max(1, Math.min(target.line, view.state.doc.lines));
  const lineInfo = view.state.doc.line(clampedLine);
  const lineSpans = findLiteralSpans(
    lineInfo.text,
    target.query,
    target.caseSensitive,
    256,
    Boolean(target.wholeWord),
  );

  let from = Math.min(lineInfo.to, lineInfo.from + Math.max(0, target.col));
  let to = Math.min(lineInfo.to, from + Math.max(0, target.matchLen));
  let found = from < to;

  if (lineSpans.length > 0) {
    let best = lineSpans[0];
    let bestDist = Math.abs(best.start - target.col);
    for (let i = 1; i < lineSpans.length; i++) {
      const dist = Math.abs(lineSpans[i].start - target.col);
      if (dist < bestDist) {
        bestDist = dist;
        best = lineSpans[i];
      }
    }
    from = lineInfo.from + best.start;
    to = lineInfo.from + best.end;
    found = from < to;
  }

  view.dispatch({
    selection: { anchor: from, head: to },
    effects: [
      setCmJumpHighlightEffect.of(found ? { from, to } : null),
      CmEditorView.scrollIntoView(from, { y: 'center' }),
    ],
  });
  return { found, total: found ? lineSpans.length || 1 : 0, activeIndex: 0 };
}

export function replaceInCm(
  view: CmEditorView,
  spec: SearchQuerySpec,
  replacement: string,
  replaceAll: boolean,
): { total: number; activeIndex: number } {
  const hits = findLiteralSpans(
    view.state.doc.toString(),
    spec.query,
    spec.caseSensitive,
    MAX_SEARCH_MATCHES,
    Boolean(spec.wholeWord),
  );
  if (hits.length === 0) {
    return { total: 0, activeIndex: 0 };
  }
  const clampedIdx = ((spec.activeIndex % hits.length) + hits.length) % hits.length;
  const targets = replaceAll ? hits : [hits[clampedIdx]];
  const replacedEnd = !replaceAll && targets.length === 1 ? targets[0].start + replacement.length : 0;
  view.dispatch({
    changes: targets.map((t) => ({ from: t.start, to: t.end, insert: replacement })),
    annotations: isolateHistory.of('full'),
  });
  let nextActiveIndex = 0;
  if (!replaceAll && targets.length === 1) {
    const remaining = findLiteralSpans(
      view.state.doc.toString(),
      spec.query,
      spec.caseSensitive,
      MAX_SEARCH_MATCHES,
      Boolean(spec.wholeWord),
    );
    if (remaining.length > 0) {
      const afterIdx = remaining.findIndex((h) => h.start >= replacedEnd);
      nextActiveIndex = afterIdx >= 0 ? afterIdx : 0;
    }
  }
  return updateCmSearch(view, { ...spec, activeIndex: nextActiveIndex }, true);
}
