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
  activeIndex: number;
}

export interface DocMatchSpan {
  from: number;
  to: number;
}

function escapeLiteralRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function findLiteralSpans(
  text: string,
  query: string,
  caseSensitive: boolean,
): Array<{ start: number; end: number }> {
  if (!query) return [];
  // Match directly on `text` with Unicode-aware RegExp so characters like `İ` or `ß`
  // never shift UTF-16 code-unit offsets under case-insensitive matching.
  const re = new RegExp(escapeLiteralRegex(query), caseSensitive ? 'gu' : 'giu');
  const out: Array<{ start: number; end: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[0].length === 0) {
      re.lastIndex++;
      continue;
    }
    out.push({ start: match.index, end: match.index + match[0].length });
  }
  return out;
}

const MAX_SEARCH_DECORATIONS = 2000;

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
): DocMatchSpan[] {
  if (!query) return [];
  const matches: DocMatchSpan[] = [];

  doc.descendants((node, pos) => {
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
      const runText = chunks.length === 1 ? chunks[0] : chunks.join('');
      const localHits = findLiteralSpans(runText, query, caseSensitive);
      for (const hit of localHits) {
        matches.push({
          from: mapOffsetToDoc(hit.start),
          to: mapOffsetToDoc(hit.end - 1) + 1,
        });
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

function buildPmSearchState(doc: ProseNode, spec: SearchQuerySpec) {
  const matches = collectProseMirrorMatches(doc, spec.query, spec.caseSensitive);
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
          return buildPmSearchState(newState.doc, { ...prev.spec, ...meta });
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
  const matches = collectProseMirrorMatches(view.state.doc, spec.query, spec.caseSensitive);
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
    const remaining = collectProseMirrorMatches(view.state.doc, spec.query, spec.caseSensitive);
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
    const rawHits = findLiteralSpans(tr.state.doc.toString(), spec.query, spec.caseSensitive);
    const matches = rawHits.map((h) => ({ from: h.start, to: h.end }));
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

export function replaceInCm(
  view: CmEditorView,
  spec: SearchQuerySpec,
  replacement: string,
  replaceAll: boolean,
): { total: number; activeIndex: number } {
  const hits = findLiteralSpans(view.state.doc.toString(), spec.query, spec.caseSensitive);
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
    const remaining = findLiteralSpans(view.state.doc.toString(), spec.query, spec.caseSensitive);
    if (remaining.length > 0) {
      const afterIdx = remaining.findIndex((h) => h.start >= replacedEnd);
      nextActiveIndex = afterIdx >= 0 ? afterIdx : 0;
    }
  }
  return updateCmSearch(view, { ...spec, activeIndex: nextActiveIndex }, true);
}
