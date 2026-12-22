import { editorViewCtx, type Editor } from '@milkdown/kit/core';
import { linkSchema } from '@milkdown/kit/preset/commonmark';
import { undoDepth } from '@milkdown/kit/prose/history';
import { NodeSelection, TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { desktopApi } from '../../src/bridge/tauri-api';
import { ImeAndInputGuard } from '../../src/editor/ime-guard';
import { InlineLinkPopover } from '../../src/editor/link-popover';
import { MilkdownHeadlessController } from '../../src/editor/milkdown-headless';
import {
  detectPairedInlineDelimiterAnchor,
  handleEmptyListItemEnter,
  handleInlineMathBackspace,
  handleListGapBackspaceAutoJoin,
  handleListItemBackspace,
  handleSmartListDelete,
  handleSmartListOrParagraphTab,
  handleStableShiftEnter,
  handleTableBoundaryDeleteGuard,
  handleTableCellEnter,
  isPureTextParagraphAtEnd,
  resolveCaretLinkEdge,
  tryConvertPairedInlineDelimiterAtAnchor,
} from '../../src/editor/wysiwyg-ergonomics';

describe('WYSIWYG ergonomics (P0 + P1)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    document.body.innerHTML = '';
  });

  async function mountEditor(md: string) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const imeGuard = new ImeAndInputGuard();
    const detachIme = imeGuard.attach(host);
    const controller = new MilkdownHeadlessController(host, {
      initialMarkdown: md,
      imeGuard,
      getDocToken: () => null,
      isTypewriterEnabled: () => false,
      onUserMarkdownChange: () => {},
      onActiveHeadingChange: () => {},
      onPasteImageFile: () => {},
    });
    await controller.init();
    cleanups.push(async () => {
      detachIme();
      await controller.destroy();
      host.remove();
    });

    const getView = (): EditorView => {
      const editor = (controller as unknown as { editor: Editor }).editor;
      let view!: EditorView;
      editor.action((ctx) => {
        view = ctx.get(editorViewCtx);
      });
      return view;
    };

    const getMarkdownRaw = (): string =>
      (controller as unknown as { rawSerialize: () => string }).rawSerialize();

    return { controller, host, imeGuard, getView, getMarkdownRaw };
  }

  function findTextPos(view: EditorView, needle: string, offset = 0): number {
    let found = -1;
    view.state.doc.descendants((node, pos) => {
      if (found < 0 && node.isText && node.text?.includes(needle)) {
        found = pos + node.text.indexOf(needle) + offset;
      }
    });
    if (found < 0) throw new Error(`text not found: ${needle}`);
    return found;
  }

  function setCaret(view: EditorView, pos: number) {
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
  }

  function dispatchKey(view: EditorView, key: string, opts: KeyboardEventInit = {}): boolean {
    const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...opts });
    let handled = false;
    view.someProp('handleKeyDown', (fn) => {
      if (fn(view, ev)) {
        handled = true;
        return true;
      }
      return false;
    });
    return handled;
  }

  function fireMulti(view: EditorView, text: string, range?: { from: number; to: number }) {
    const from = range?.from ?? view.state.selection.from;
    const to = range?.to ?? view.state.selection.to;
    let handled = false;
    view.someProp('handleTextInput', (fn) => {
      if (fn(view, from, to, text, () => view.state.tr.insertText(text, from, to))) {
        handled = true;
        return true;
      }
      return false;
    });
    if (!handled) {
      view.dispatch(view.state.tr.insertText(text, from, to));
    }
  }

  function typeText(view: EditorView, text: string) {
    for (const ch of text) {
      const { from, to } = view.state.selection;
      let intercepted = false;
      view.someProp('handleTextInput', (fn) => {
        if (fn(view, from, to, ch, () => view.state.tr.insertText(ch, from, to))) {
          intercepted = true;
          return true;
        }
        return false;
      });
      if (!intercepted) {
        view.dispatch(view.state.tr.insertText(ch, from, to));
      }
    }
  }

  describe('List Delete / Backspace / Enter / Tab & Round-Trip (L1–L4, E4, B3, B2)', () => {
    it('L1: Delete at end of non-empty list item merges next sibling inline without destroying list', async () => {
      const { getView, getMarkdownRaw } = await mountEditor('1. alpha\n2. beta\n3. gamma');
      const view = getView();
      setCaret(view, findTextPos(view, 'alpha', 'alpha'.length));

      expect(handleSmartListDelete(view.state, view.dispatch, view)).toBe(true);
      const list = view.state.doc.firstChild!;
      expect(list.type.name).toBe('ordered_list');
      expect(list.childCount).toBe(2);
      expect(list.child(0).textContent).toBe('alphabeta');
      expect(list.child(1).textContent).toBe('gamma');
      expect(getMarkdownRaw()).toContain('1. alphabeta');
      expect(getMarkdownRaw()).toContain('2. gamma');
    });

    it('L2: Delete on pure empty first list item pulls item 2 up keeping ordered_list identity', async () => {
      const { getView, getMarkdownRaw } = await mountEditor('1. alpha\n2. beta');
      const view = getView();
      // Clear "alpha" to make item 1 a pure empty list item
      const from = findTextPos(view, 'alpha', 0);
      view.dispatch(view.state.tr.delete(from, from + 'alpha'.length));
      setCaret(view, from);

      expect(dispatchKey(view, 'Delete')).toBe(true);
      const list = view.state.doc.firstChild!;
      expect(list.type.name).toBe('ordered_list');
      expect(list.childCount).toBe(1);
      expect(list.child(0).textContent).toBe('beta');
      expect(getMarkdownRaw().trim()).toBe('1. beta');
    });

    it('L3: Delete on empty paragraph before a list preserves the list marker and enters item 1', async () => {
      const { getView } = await mountEditor('intro\n\n1. alpha\n2. beta');
      const view = getView();
      const introFrom = findTextPos(view, 'intro', 0);
      view.dispatch(view.state.tr.delete(introFrom, introFrom + 'intro'.length));
      setCaret(view, introFrom);

      expect(handleSmartListDelete(view.state, view.dispatch, view)).toBe(true);
      expect(view.state.doc.firstChild!.type.name).toBe('ordered_list');
      expect(view.state.doc.firstChild!.childCount).toBe(2);
      expect(view.state.selection.$from.parent.textContent).toBe('alpha');
      expect(view.state.selection.$from.parentOffset).toBe(0);
    });

    it('L4: Backspace on empty middle list item removes it without splitting list into `1)`', async () => {
      const { getView, getMarkdownRaw } = await mountEditor('1. alpha\n2. middle\n3. gamma');
      const view = getView();
      const midFrom = findTextPos(view, 'middle', 0);
      view.dispatch(view.state.tr.delete(midFrom, midFrom + 'middle'.length));
      setCaret(view, midFrom);

      expect(handleListItemBackspace(view.state, view.dispatch)).toBe(true);
      let olCount = 0;
      view.state.doc.forEach((n) => {
        if (n.type.name === 'ordered_list') olCount++;
      });
      expect(olCount).toBe(1);
      expect(view.state.doc.firstChild!.type.name).toBe('ordered_list');
      expect(view.state.doc.firstChild!.childCount).toBe(2);
      expect(getMarkdownRaw()).not.toContain('1)');
      expect(getMarkdownRaw()).toContain('1. alpha');
      expect(getMarkdownRaw()).toContain('2. gamma');
    });

    it('L3+L4: deleting empty gap paragraph auto-joins same-type lists but never joins bullet + ordered', async () => {
      // Case 1: two ordered lists separated by empty paragraph -> auto-joins into one ordered_list
      const { getView, getMarkdownRaw } = await mountEditor('1. one\n\ngap\n\n1) two');
      const view = getView();
      const gapFrom = findTextPos(view, 'gap', 0);
      view.dispatch(view.state.tr.delete(gapFrom, gapFrom + 'gap'.length));
      setCaret(view, gapFrom);

      expect(handleListGapBackspaceAutoJoin(view.state, view.dispatch)).toBe(true);
      let olCount = 0;
      view.state.doc.forEach((n) => {
        if (n.type.name === 'ordered_list') olCount++;
      });
      expect(olCount).toBe(1);
      expect(view.state.doc.firstChild!.type.name).toBe('ordered_list');
      expect(view.state.doc.firstChild!.childCount).toBe(2);
      expect(getMarkdownRaw()).not.toContain('1)');

      // Case 2: bullet list + empty gap + ordered list -> NOT auto-joined
      const { getView: getView2 } = await mountEditor('- bullet\n\ngap\n\n1. ordered');
      const view2 = getView2();
      const gap2From = findTextPos(view2, 'gap', 0);
      view2.dispatch(view2.state.tr.delete(gap2From, gap2From + 'gap'.length));
      setCaret(view2, gap2From);
      expect(handleListGapBackspaceAutoJoin(view2.state, view2.dispatch)).toBe(false);
      // Forward Delete removes empty gap but keeps both distinct list types separate
      expect(handleSmartListDelete(view2.state, view2.dispatch, view2)).toBe(true);
      expect(view2.state.doc.child(0).type.name).toBe('bullet_list');
      expect(view2.state.doc.child(1).type.name).toBe('ordered_list');
      expect(view2.state.selection.$from.parent.textContent).toBe('ordered');
      expect(view2.state.selection.$from.parentOffset).toBe(0);
    });

    it('E4: Enter on empty middle nested list item lifts one level', async () => {
      const { getView } = await mountEditor('1. parent\n   - a\n   - mid\n   - b');
      const view = getView();
      const midFrom = findTextPos(view, 'mid', 0);
      view.dispatch(view.state.tr.delete(midFrom, midFrom + 'mid'.length));
      setCaret(view, midFrom);

      expect(handleEmptyListItemEnter(view.state, view.dispatch)).toBe(true);
      // After lifting from nested bullet_list into parent ordered_list, caret should be in ordered_list item
      const $from = view.state.selection.$from;
      expect($from.node($from.depth - 2).type.name).toBe('ordered_list');
    });

    it('B3: Tab on item 0 or normal paragraph consumes cleanly without injecting spaces', async () => {
      const { getView, getMarkdownRaw } = await mountEditor('1. first\n2. second\n\nplain');
      const view = getView();

      setCaret(view, findTextPos(view, 'first', 'first'.length));
      expect(handleSmartListOrParagraphTab('indent', view.state, view.dispatch)).toBe(true);
      expect(view.state.doc.firstChild!.child(0).textContent).toBe('first');

      setCaret(view, findTextPos(view, 'plain', 'plain'.length));
      expect(handleSmartListOrParagraphTab('indent', view.state, view.dispatch)).toBe(true);
      expect(getMarkdownRaw()).not.toContain('plain  ');
      expect(getMarkdownRaw()).not.toContain('first  ');

      // Item 1 sinks cleanly into nested list
      setCaret(view, findTextPos(view, 'second', 0));
      expect(handleSmartListOrParagraphTab('indent', view.state, view.dispatch)).toBe(true);
      expect(view.state.doc.firstChild!.childCount).toBe(1);
    });

    it('B2 list serialization: pure empty item & compact nested list omit <br /> while multi-para and task keep contract', async () => {
      // 1. Pure empty ordinary item -> no `<br />` and no mdast join crash
      const { getView, getMarkdownRaw } = await mountEditor('1. alpha\n2. temp\n3. gamma');
      const view = getView();
      const tempFrom = findTextPos(view, 'temp', 0);
      view.dispatch(view.state.tr.delete(tempFrom, tempFrom + 'temp'.length));
      const md = getMarkdownRaw();
      expect(md).not.toContain('<br');
      expect(md).toContain('1. alpha');
      expect(md).toContain('3. gamma');

      // 2. Compact nested list under empty parent item (`5.\n   - child`) -> no `<br />`
      const { getMarkdownRaw: getNestedMd } = await mountEditor('5.\n   - child');
      expect(getNestedMd()).not.toContain('<br');
      expect(getNestedMd()).toContain('child');

      // 3. Preserved multi-paragraph contract (`5. <br />\n\n   是的方式飞`) & empty task (`- [x] <br />`)
      const { getMarkdownRaw: getMultiParaMd } = await mountEditor('5. <br />\n\n   是的方式飞');
      expect(getMultiParaMd()).toContain('是的方式飞');
      expect(getMultiParaMd()).toContain('<br />');

      const { getMarkdownRaw: getTaskMd } = await mountEditor('- [x] <br />');
      expect(getTaskMd()).toContain('- [x]');
    });
  });

  describe('Table Protection & Enter + Stable Shift+Enter Hardbreaks (B1, E1–E3)', () => {
    it('B1: Backspace after table enters last cell, and NodeSelection(table) Backspace/Delete/Shift+Enter never delete table', async () => {
      const { getView } = await mountEditor('| A | B |\n| --- | --- |\n| 1 | 2 |\n\nafter');
      const view = getView();

      setCaret(view, findTextPos(view, 'after', 0));
      expect(handleTableBoundaryDeleteGuard('backward', view.state, view.dispatch)).toBe(true);
      expect(view.state.doc.firstChild!.type.name).toBe('table');
      expect(view.state.selection.$from.parent.textContent).toBe('2');

      // NodeSelection on table
      view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 0)));
      expect(handleStableShiftEnter(view.state, view.dispatch)).toBe(true);
      expect(view.state.doc.firstChild!.type.name).toBe('table');

      expect(handleTableBoundaryDeleteGuard('backward', view.state, view.dispatch)).toBe(true);
      expect(view.state.doc.firstChild!.type.name).toBe('table');
      expect(view.state.selection.$from.parent.textContent).toBe('2');

      view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 0)));
      expect(handleTableBoundaryDeleteGuard('forward', view.state, view.dispatch)).toBe(true);
      expect(view.state.doc.firstChild!.type.name).toBe('table');
      expect(view.state.selection.$from.parent.textContent).toBe('A');
    });

    it('E3: Plain Enter in table moves to same column in next row, and appends a row on last row', async () => {
      const { getView } = await mountEditor('| H1 | H2 |\n| --- | --- |\n| R1C1 | R1C2 |');
      const view = getView();

      // From header col 1 -> body row 1 col 1
      setCaret(view, findTextPos(view, 'H2', 2));
      expect(handleTableCellEnter(view.state, view.dispatch)).toBe(true);
      expect(view.state.selection.$from.parent.textContent).toBe('R1C2');

      // From last row col 1 -> appends row 2 and focuses col 1
      expect(handleTableCellEnter(view.state, view.dispatch)).toBe(true);
      const table = view.state.doc.firstChild!;
      expect(table.childCount).toBe(3);
      expect(view.state.selection.$from.parent.textContent).toBe('');
      typeText(view, 'R2C2');
      expect(table.childCount).toBe(3);
      expect(view.state.doc.firstChild!.child(2).child(1).textContent).toBe('R2C2');
    });

    it('E1–E2: Consecutive Shift+Enter stays inside paragraph, heading, and table cell and round-trips losslessly', async () => {
      const { getView, getMarkdownRaw } = await mountEditor(
        '# Title\n\nPara\n\n| Col |\n| --- |\n| Cell |',
      );
      const view = getView();

      // 2x Shift+Enter in heading
      setCaret(view, findTextPos(view, 'Title', 5));
      expect(handleStableShiftEnter(view.state, view.dispatch)).toBe(true);
      expect(handleStableShiftEnter(view.state, view.dispatch)).toBe(true);
      typeText(view, 'Sub');

      // 2x Shift+Enter at end of paragraph (trailing breaks!)
      setCaret(view, findTextPos(view, 'Para', 4));
      expect(handleStableShiftEnter(view.state, view.dispatch)).toBe(true);
      expect(handleStableShiftEnter(view.state, view.dispatch)).toBe(true);

      // 2x Shift+Enter inside table cell
      setCaret(view, findTextPos(view, 'Cell', 4));
      expect(handleStableShiftEnter(view.state, view.dispatch)).toBe(true);
      expect(handleStableShiftEnter(view.state, view.dispatch)).toBe(true);
      typeText(view, 'Line3');

      const serialized = getMarkdownRaw();
      expect(serialized).toContain('# Title<br><br>Sub');
      expect(serialized).toContain('Para<br><br>');
      expect(serialized).toContain('Cell<br><br>Line3');

      // Reload serialized Markdown and verify exact hardbreak node counts survive round-trip
      const { getView: getReloadedView } = await mountEditor(serialized);
      const reloaded = getReloadedView().state.doc;
      const countBreaks = (node: typeof reloaded.firstChild): number => {
        let count = 0;
        node?.descendants((n) => {
          if (n.type.name === 'hardbreak') count++;
        });
        return count;
      };
      expect(reloaded.child(0).type.name).toBe('heading');
      expect(countBreaks(reloaded.child(0))).toBe(2);
      expect(reloaded.child(1).type.name).toBe('paragraph');
      expect(countBreaks(reloaded.child(1))).toBe(2);
      expect(reloaded.child(2).type.name).toBe('table');
      expect(countBreaks(reloaded.child(2))).toBe(2);
    });
  });

  describe('Inline Marks, Links, Ghost Marks, Empty Inline Code & Inline Math (M2–M4, M6–M9)', () => {
    it('M3: single-tilde `约~10~20` stays plain on load & input; double-tilde `~~del~~` converts', async () => {
      const { getView } = await mountEditor('约~10~20');
      const view = getView();
      let hasStrike = false;
      view.state.doc.descendants((n) => {
        if (n.isText && n.marks.some((m) => m.type.name === 'strike_through')) hasStrike = true;
      });
      expect(hasStrike).toBe(false);

      // Typing single-tilde does not trigger strikethrough
      setCaret(view, findTextPos(view, '约~10~20', '约~10~20'.length));
      typeText(view, ' ~5~6 ~~gone~~');
      const para = view.state.doc.firstChild!;
      const struck: string[] = [];
      para.forEach((child) => {
        if (child.isText && child.marks.some((m) => m.type.name === 'strike_through')) {
          struck.push(child.text ?? '');
        }
      });
      expect(struck).toEqual(['gone']);
      expect(para.textContent).toContain('~5~6');
    });

    it('M2: word-adjacent `a**bold**b` triggers while `a__bold__b` and URLs stay plain', async () => {
      const { getView } = await mountEditor('');
      const view = getView();
      typeText(view, 'a**bold**b a__no__b __yes__ https://x.com/**nope**');
      const para = view.state.doc.firstChild!;
      const strongTexts: string[] = [];
      para.forEach((child) => {
        if (child.isText && child.marks.some((m) => m.type.name === 'strong')) {
          strongTexts.push(child.text ?? '');
        }
      });
      expect(strongTexts).toEqual(['bold', 'yes']);
      expect(para.textContent).toContain('a__no__b');
      expect(para.textContent).toContain('https://x.com/**nope**');
    });

    it('M4: live `[label](url)` & `[#anchor]` convert while `![img](a.png)`, inlineCode, and unsafe schemes do not', async () => {
      const { getView } = await mountEditor('');
      const view = getView();
      typeText(view, '[文档](https://example.com) tail [小节](#sec) ![图](a.png) [bad](javascript:alert(1))');
      const para = view.state.doc.firstChild!;
      const links: Array<{ text: string; href: string }> = [];
      para.forEach((child) => {
        if (child.isText) {
          const lm = child.marks.find((m) => m.type.name === 'link');
          if (lm) links.push({ text: child.text ?? '', href: String(lm.attrs.href) });
        }
      });
      expect(links).toEqual([
        { text: '文档', href: 'https://example.com' },
        { text: '小节', href: '#sec' },
      ]);
      expect(para.textContent).toContain(' tail ');
      expect(para.textContent).toContain('![图](a.png)');
      expect(para.textContent).toContain('[bad](javascript:alert(1))');
    });

    it('M6: non-inclusive link boundary writes plain text, hides on ArrowRight, and steps left cleanly on ArrowLeft', async () => {
      const { controller, getView } = await mountEditor('[link](https://example.com)');
      const view = getView();
      // Stub layout lookup in jsdom so InlineLinkPopover can position when activated at link boundary
      view.coordsAtPos = () => ({ left: 10, right: 20, top: 10, bottom: 26 });
      const editor = (controller as unknown as { editor: Editor }).editor;
      let linkType!: ReturnType<typeof linkSchema.type>;
      editor.action((ctx) => {
        linkType = linkSchema.type(ctx);
      });
      expect(linkType.spec.inclusive).toBe(false);

      // Caret at end of link (`storedMarks === null`)
      const endPos = findTextPos(view, 'link', 4);
      setCaret(view, endPos);
      const edge = resolveCaretLinkEdge(view.state, linkType);
      expect(edge?.atNaturalRightEdge).toBe(true);

      // Typing at end writes plain text
      typeText(view, 'x');
      const plainNode = view.state.doc.firstChild!.lastChild!;
      expect(plainNode.text).toBe('x');
      expect(plainNode.marks.some((m) => m.type === linkType)).toBe(false);

      // Move back to natural right edge, press ArrowRight -> storedMarks materialized without link
      setCaret(view, endPos);
      expect(dispatchKey(view, 'ArrowRight')).toBe(true);
      expect(view.state.storedMarks).not.toBeNull();
      expect(resolveCaretLinkEdge(view.state, linkType)).toBeNull();

      // From natural right edge, ArrowLeft does NOT burn a keystroke activating link in place
      setCaret(view, endPos);
      expect(dispatchKey(view, 'ArrowLeft')).toBe(false);
    });

    it('M7: deleting the last char of a marked run clears ghost storedMarks, while partial delete preserves mark', async () => {
      const { getView } = await mountEditor('**ab**');
      const view = getView();
      const strongMark = view.state.doc.firstChild!.firstChild!.marks.find(
        (m) => m.type.name === 'strong',
      )!;
      expect(strongMark).toBeTruthy();

      // Partial delete ('b' from '**ab**') -> strong stays active because 'a' on the left still has strong
      const posB = findTextPos(view, 'ab', 1);
      view.dispatch(view.state.tr.delete(posB, posB + 1).setStoredMarks([strongMark]));
      expect(view.state.storedMarks?.some((m) => m.type.name === 'strong')).toBe(true);

      // Final delete ('a' from '**a**') -> ProseMirror carries [strong], cleanup strips it to []
      const posA = findTextPos(view, 'a', 0);
      view.dispatch(view.state.tr.delete(posA, posA + 1).setStoredMarks([strongMark]));
      expect(view.state.storedMarks).toEqual([]);
      typeText(view, 'plain');
      const node = view.state.doc.firstChild!.firstChild!;
      expect(node.text).toBe('plain');
      expect(node.marks.length).toBe(0);
    });

    it('M7/IME: composition deletion at empty list item preserves strong & inlineCode across IME commit', async () => {
      const { controller, getView } = await mountEditor('1. first\n2. second\n3.\n   - sub1');
      const view = getView();

      // Locate empty 3rd ordered list item paragraph
      const ol = view.state.doc.firstChild!;
      expect(ol.type.name).toBe('ordered_list');
      expect(ol.childCount).toBe(3);
      let thirdParaPos = -1;
      ol.forEach((_li, offset, idx) => {
        if (idx === 2) thirdParaPos = 1 + offset + 2; // doc(0) -> ol(+1) -> li(+offset) -> p(+2)
      });
      expect(thirdParaPos).toBeGreaterThan(0);
      setCaret(view, thirdParaPos);

      // Arm bold via command, insert pre-edit IME text "con", then simulate WebKit deleteCompositionText
      // followed by insertFromComposition("content")
      controller.execCommand('bold');
      expect(view.state.storedMarks?.some((m) => m.type.name === 'strong')).toBe(true);
      const strongMark = view.state.schema.marks.strong.create();

      view.dispatch(
        view.state.tr
          .insertText('con', thirdParaPos, thirdParaPos)
          .setMeta('composition', 1),
      );
      // WebKit deleteCompositionText removes "con" with ensureMarks([strong]) & meta('composition')
      view.dispatch(
        view.state.tr
          .delete(thirdParaPos, thirdParaPos + 3)
          .ensureMarks([strongMark])
          .setMeta('composition', 1),
      );
      expect(view.state.storedMarks?.some((m) => m.type.name === 'strong')).toBe(true);

      // WebKit insertFromComposition("content") uses surviving storedMarks -> bold!
      view.dispatch(
        view.state.tr
          .insertText('content', thirdParaPos, thirdParaPos)
          .setMeta('composition', 1),
      );
      const li3Para = view.state.doc.firstChild!.child(2).firstChild!;
      expect(li3Para.textContent).toBe('content');
      expect(li3Para.firstChild?.marks.some((m) => m.type.name === 'strong')).toBe(true);

      // Inline code (inclusive: false) also survives intermediate IME deleteCompositionText
      // without setting storedMarks mid-composition (avoiding ProseMirror clearComposition).
      const {
        controller: codeCtrl,
        imeGuard: codeImeGuard,
        getView: getCodeView,
      } = await mountEditor('1. a\n2. b\n3.');
      const codeView = getCodeView();
      let codeThirdPos = -1;
      codeView.state.doc.firstChild!.forEach((_li, offset, idx) => {
        if (idx === 2) codeThirdPos = 1 + offset + 2;
      });
      setCaret(codeView, codeThirdPos);
      codeCtrl.execCommand('inline_code');
      // Simulate compositionstart -> insertText('dm') -> WebKit selection advance -> deleteCompositionText -> insertFromComposition('代码')
      codeView.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      codeView.dispatch(
        codeView.state.tr
          .insertText('dm', codeThirdPos, codeThirdPos)
          .setMeta('composition', 2),
      );
      codeView.dispatch(
        codeView.state.tr
          .setSelection(TextSelection.create(codeView.state.doc, codeThirdPos + 2))
          .setMeta('composition', 2),
      );
      // W3 contract: mid-composition selection advance must NOT call setStoredMarks(inlineCode)
      expect(codeView.state.storedMarks).toBeNull();
      codeView.dispatch(
        codeView.state.tr
          .delete(codeThirdPos, codeThirdPos + 2)
          .ensureMarks([])
          .setMeta('composition', 2),
      );
      expect(codeView.state.storedMarks?.some((m) => m.type.name === 'inlineCode')).toBeFalsy();
      codeView.dispatch(
        codeView.state.tr
          .insertText('代码', codeThirdPos, codeThirdPos)
          .setMeta('composition', 2),
      );
      codeView.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      const codePara = codeView.state.doc.firstChild!.child(2).firstChild!;
      expect(codePara.textContent).toBe('代码');
      expect(codePara.firstChild?.marks.some((m) => m.type.name === 'inlineCode')).toBe(true);
      await codeImeGuard.waitForSettled();
      expect(codeView.state.storedMarks?.some((m) => m.type.name === 'inlineCode')).toBe(true);
      typeText(codeView, 'x');
      expect(codeView.state.doc.firstChild!.child(2).firstChild!.textContent).toBe('代码x');
      expect(
        codeView.state.doc.firstChild!.child(2).firstChild!.firstChild?.marks.some(
          (m) => m.type.name === 'inlineCode',
        ),
      ).toBe(true);
    });

    it('List head pending bold: Backspace cancels pending mark without deleting item 3, second Backspace lifts item 3', async () => {
      const { controller, host, getView } = await mountEditor('1. first\n2. second\n3.\n   - sub1');
      const view = getView();
      let thirdParaPos = -1;
      view.state.doc.firstChild!.forEach((_li, offset, idx) => {
        if (idx === 2) thirdParaPos = 1 + offset + 2;
      });
      setCaret(view, thirdParaPos);

      controller.execCommand('bold');
      expect(view.state.storedMarks?.some((m) => m.type.name === 'strong')).toBe(true);
      expect(host.querySelectorAll('.typeveil-pending-mark')).toHaveLength(2);

      // First Backspace cancels pending bold, preserving list item 3 and its nested bullet list
      expect(dispatchKey(view, 'Backspace')).toBe(true);
      expect(view.state.doc.firstChild!.childCount).toBe(3);
      expect(view.state.doc.firstChild!.child(2).childCount).toBe(2);
      expect(view.state.storedMarks).toEqual([]);
      expect(host.querySelectorAll('.typeveil-pending-mark')).toHaveLength(0);

      // Second Backspace on plain empty item 3 lifts item 3 cleanly
      expect(dispatchKey(view, 'Backspace')).toBe(true);
      expect(view.state.doc.firstChild!.childCount).toBe(2);

      // Non-empty list head `3. **|**existing`: Backspace cancels pending bold without lifting item 3
      const { controller: headCtrl, getView: getHeadView } = await mountEditor('1. a\n2. b\n3. existing');
      const headView = getHeadView();
      setCaret(headView, findTextPos(headView, 'existing', 0));
      headCtrl.execCommand('bold');
      expect(dispatchKey(headView, 'Backspace')).toBe(true);
      expect(headView.state.doc.firstChild!.childCount).toBe(3);
      expect(headView.state.doc.firstChild!.child(2).textContent).toBe('existing');
      expect(headView.state.storedMarks).toEqual([]);
    });

    it('M8: empty-selection inline_code toggles pending widget, continues contiguous typing, and strips from export', async () => {
      const { controller, host, getView } = await mountEditor('');
      const view = getView();
      controller.execCommand('inline_code');

      expect(view.state.storedMarks?.some((m) => m.type.name === 'inlineCode')).toBe(true);
      const pendingOpen = host.querySelector('.typeveil-pending-mark[data-mark-open]');
      const pendingClose = host.querySelector('.typeveil-pending-mark[data-mark-close]');
      expect(pendingOpen?.getAttribute('data-mark-open')).toBe('`');
      expect(pendingClose?.getAttribute('data-mark-close')).toBe('`');

      // Export strips pending mark widgets and caret anchor
      const exportedHtml = await controller.buildSemanticExportHtml(async () => ({}));
      expect(exportedHtml).not.toContain('typeveil-pending-mark');

      // Contiguous typing stays in inlineCode, then ArrowRight exits to plain text
      typeText(view, 'abc');
      expect(dispatchKey(view, 'ArrowRight')).toBe(true);
      typeText(view, 'd');

      const para = view.state.doc.firstChild!;
      expect(para.child(0).text).toBe('abc');
      expect(para.child(0).marks.some((m) => m.type.name === 'inlineCode')).toBe(true);
      expect(para.child(1).text).toBe('d');
      expect(para.child(1).marks.length).toBe(0);
    });

    it('M9: Backspace right of non-empty `$x+1$` selects math_inline; empty math_inline falls through to delete', async () => {
      const { getView } = await mountEditor('$x+1$');
      const view = getView();
      const para = view.state.doc.firstChild!;
      const afterMathPos = 1 + para.firstChild!.nodeSize;
      setCaret(view, afterMathPos);

      expect(handleInlineMathBackspace(view.state, view.dispatch)).toBe(true);
      expect(view.state.selection instanceof NodeSelection).toBe(true);
      expect((view.state.selection as NodeSelection).node.type.name).toBe('math_inline');
    });
  });

  describe('HR Guard, Leading Double HR, YAML remarkMarker & Block Escape (B2, B4)', () => {
    it('B2: `---` does not auto-convert before Enter/Space; formatted or mixed-content `---` stays untouched', async () => {
      const { getView } = await mountEditor('');
      const view = getView();
      typeText(view, '---');
      expect(view.state.doc.firstChild!.type.name).toBe('paragraph');
      expect(view.state.doc.firstChild!.textContent).toBe('---');
      expect(isPureTextParagraphAtEnd(view.state)).toBe(true);

      // Space after `---` converts to <hr> + fresh paragraph
      typeText(view, ' ');
      expect(view.state.doc.child(0).type.name).toBe('hr');
      expect(view.state.doc.child(1).type.name).toBe('paragraph');

      // Formatted `**---**` fails isPureTextParagraphAtEnd and stays paragraph on Enter
      const { getView: getView2 } = await mountEditor('**---**');
      const view2 = getView2();
      setCaret(view2, findTextPos(view2, '---', 3));
      expect(isPureTextParagraphAtEnd(view2.state)).toBe(false);
    });

    it('B2: two consecutive leading `<hr>` blocks round-trip as two `<hr>` nodes (never empty YAML)', async () => {
      const { getView, getMarkdownRaw } = await mountEditor('***\n\n---\n\nbody');
      expect(getView().state.doc.child(0).type.name).toBe('hr');
      expect(getView().state.doc.child(1).type.name).toBe('hr');

      const serialized = getMarkdownRaw();
      expect(serialized.startsWith('***')).toBe(true);

      const { getView: getReloaded } = await mountEditor(serialized);
      expect(getReloaded().state.doc.child(0).type.name).toBe('hr');
      expect(getReloaded().state.doc.child(1).type.name).toBe('hr');
    });

    it('P1-1: preserves nested inline marks and formatted links cleanly across hardbreaks and round-trip', async () => {
      const cases = [
        {
          input: '[foo **bar** baz](https://example.com)',
          mustContain: '[foo **bar** baz](https://example.com)',
          mustNotContain: '[foo](https://example.com)',
        },
        {
          input: '**bold *and italic* still bold**',
          mustContain: '**bold *and italic* still bold**',
          mustNotContain: '**bold** ***and italic***',
        },
        {
          input: '~~strike **bold** strike~~',
          mustContain: '~~strike **bold** strike~~',
          mustNotContain: '~~strike~~ **~~bold~~**',
        },
        {
          input: '**foo*bar*baz**',
          mustContain: '**foo*bar*baz**',
          mustNotContain: '*****',
        },
        {
          input: '# [foo<br>bar](https://example.com)',
          mustContain: '# [foo<br>bar](https://example.com)',
          mustNotContain: '[foo](https://example.com)',
        },
      ];

      for (const tc of cases) {
        const { getMarkdownRaw } = await mountEditor(tc.input);
        const serialized = getMarkdownRaw().trim();
        expect(serialized).toContain(tc.mustContain);
        expect(serialized).not.toContain(tc.mustNotContain);

        const { getView: getReloaded } = await mountEditor(serialized);
        const firstBlock = getReloaded().state.doc.firstChild!;
        expect(firstBlock.textContent.replace(/\s+/g, '')).toBeTruthy();
      }
    });

    it('P1-2: 4 inline InputRules handle multi-char handleTextInput safely and guard underscore right boundary', async () => {
      // 1. Empty paragraph multi-char insert for **bold**, ~~del~~, __yes__, [docs](https://example.com)
      for (const sample of ['**bold**', '~~del~~', '__yes__', '[docs](https://example.com)']) {
        const { getView } = await mountEditor('');
        const view = getView();
        expect(() => fireMulti(view, sample)).not.toThrow();
        const firstChild = view.state.doc.firstChild!.firstChild!;
        expect(firstChild.marks.length).toBeGreaterThan(0);
      }

      // 2. Partial multi-char insert `**f` + `oo**` next to `RIGHT` keeps `RIGHT` untouched
      const { getView: vPartial, getMarkdownRaw: mdPartial } = await mountEditor('**fRIGHT');
      const vp = vPartial();
      setCaret(vp, findTextPos(vp, 'RIGHT', 0));
      fireMulti(vp, 'oo**');
      expect(mdPartial().trim()).toBe('**foo**RIGHT');

      // 3. Underscore rule rejects typing `_` immediately before word char (`__foo_|bar`)
      const { getView: vUnder } = await mountEditor('__foo_bar');
      const vu = vUnder();
      setCaret(vu, findTextPos(vu, 'bar', 0));
      typeText(vu, '_');
      const strongRuns: string[] = [];
      vu.state.doc.firstChild!.forEach((ch) => {
        if (ch.isText && ch.marks.some((m) => m.type.name === 'strong')) strongRuns.push(ch.text ?? '');
      });
      expect(strongRuns).toEqual([]);
    });

    it('P1-3: Enter block shorthands (```lang, $$, [TOC], | a | b |) ignore inline code, links, and mid-line caret', async () => {
      for (const md of ['`[TOC]`', '`$$`', '`| a | b |`', '```` ```js ````', '[TOC](https://example.com)']) {
        const { getView } = await mountEditor(md);
        const view = getView();
        const para = view.state.doc.firstChild!;
        expect(para.type.name, `before Enter (${md})`).toBe('paragraph');
        expect(para.firstChild?.marks.length ?? 0, `marks before Enter (${md}): ${para.toString()}`).toBeGreaterThan(0);
        setCaret(view, 1 + para.content.size);
        dispatchKey(view, 'Enter');
        expect(view.state.doc.firstChild!.type.name, `after Enter (${md})`).toBe('paragraph');
        expect(view.state.doc.firstChild!.firstChild!.marks.length).toBeGreaterThan(0);
      }

      // Mid-line caret in plain `[TO|C]` typed live must NOT trigger toc_block
      const { getView: vMid } = await mountEditor('');
      const vm = vMid();
      typeText(vm, '[TOC]');
      setCaret(vm, findTextPos(vm, 'C', 0));
      dispatchKey(vm, 'Enter');
      expect(vm.state.doc.firstChild!.type.name).toBe('paragraph');
      expect(vm.state.doc.firstChild!.textContent).toBe('[TO');
    });

    it('Phase 2 fix: YAML Front Matter followed by nested `**bold *italic***` preserves exact marks & markers without offset corruption', async () => {
      const md = '---\ntitle: Demo\ntags:\n  - a\n---\n\n**bold *italic***\n';
      const { getView, getMarkdownRaw } = await mountEditor(md);
      const view = getView();
      expect(view.state.doc.child(0).type.name).toBe('frontmatter');
      const para = view.state.doc.child(1);
      expect(para.textContent).toBe('bold italic');
      // Every strong / emphasis mark must retain exact '*' marker (not garbage offset from YAML lines)
      para.forEach((child) => {
        for (const m of child.marks) {
          if (m.type.name === 'strong' || m.type.name === 'emphasis') {
            expect(m.attrs.marker).toBe('*');
          }
        }
      });
      expect(getMarkdownRaw()).toContain('**bold *italic***');
    });

    it('B4: ArrowUp on leading special block inserts paragraph at body start (never above frontmatter)', async () => {
      // 1. Leading HR at pos 0 -> ArrowUp inserts paragraph at pos 0
      const { getView } = await mountEditor('---\n\nbody');
      const view = getView();
      view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, 0)));
      expect(dispatchKey(view, 'ArrowUp')).toBe(true);
      expect(view.state.doc.child(0).type.name).toBe('paragraph');
      expect(view.state.doc.child(1).type.name).toBe('hr');

      // 2. Frontmatter + leading HR -> ArrowUp on HR inserts paragraph AFTER frontmatter (index 1), never index 0
      const { getView: getViewFm } = await mountEditor('---\ntitle: Hi\n---\n\n---\n\nbody');
      const viewFm = getViewFm();
      const fmSize = viewFm.state.doc.child(0).nodeSize;
      viewFm.dispatch(viewFm.state.tr.setSelection(NodeSelection.create(viewFm.state.doc, fmSize)));
      expect(dispatchKey(viewFm, 'ArrowUp')).toBe(true);
      expect(viewFm.state.doc.child(0).type.name).toBe('frontmatter');
      expect(viewFm.state.doc.child(1).type.name).toBe('paragraph');
      expect(viewFm.state.doc.child(2).type.name).toBe('hr');

      // 3. NodeSelection on frontmatter + ArrowUp/Enter never inserts above frontmatter
      viewFm.dispatch(viewFm.state.tr.setSelection(NodeSelection.create(viewFm.state.doc, 0)));
      dispatchKey(viewFm, 'ArrowUp');
      expect(viewFm.state.doc.child(0).type.name).toBe('frontmatter');
      dispatchKey(viewFm, 'Enter');
      expect(viewFm.state.doc.child(0).type.name).toBe('frontmatter');
    });

    it('P2-3: adjacent inline format after escaping italic does not bleed italic into trailing plain text', async () => {
      const { getView } = await mountEditor('*斜体*');
      const view = getView();
      setCaret(view, findTextPos(view, '斜体', 2));
      expect(dispatchKey(view, 'ArrowRight')).toBe(true);
      typeText(view, '**粗体**普通');

      const para = view.state.doc.firstChild!;
      const runs: Array<{ text: string; marks: string[] }> = [];
      para.forEach((ch) => {
        if (ch.isText) runs.push({ text: ch.text ?? '', marks: ch.marks.map((m) => m.type.name) });
      });
      expect(runs).toEqual([
        { text: '斜体', marks: ['emphasis'] },
        { text: '粗体', marks: ['strong'] },
        { text: '普通', marks: [] },
      ]);

      // Link & strikethrough immediately after escaped italic also stay clean
      const { getView: getView2 } = await mountEditor('*em*');
      const v2 = getView2();
      setCaret(v2, findTextPos(v2, 'em', 2));
      dispatchKey(v2, 'ArrowRight');
      typeText(v2, '[link](https://example.com)tail');
      const last2 = v2.state.doc.firstChild!.lastChild!;
      expect(last2.text).toBe('tail');
      expect(last2.marks.length).toBe(0);
    });

    it('P2-4: Backspace at start of heading right below a table steps heading level down before entering table', async () => {
      const { getView } = await mountEditor('| A | B |\n| --- | --- |\n| 1 | 2 |\n\n### 标题');
      const view = getView();
      setCaret(view, findTextPos(view, '标题', 0));

      // ### -> ## -> # -> paragraph -> enters last table cell '2'
      expect(dispatchKey(view, 'Backspace')).toBe(true);
      expect(view.state.doc.child(1).type.name).toBe('heading');
      expect(view.state.doc.child(1).attrs.level).toBe(2);

      expect(dispatchKey(view, 'Backspace')).toBe(true);
      expect(view.state.doc.child(1).type.name).toBe('heading');
      expect(view.state.doc.child(1).attrs.level).toBe(1);

      expect(dispatchKey(view, 'Backspace')).toBe(true);
      expect(view.state.doc.child(1).type.name).toBe('paragraph');
      expect(view.state.doc.child(1).textContent).toBe('标题');

      expect(dispatchKey(view, 'Backspace')).toBe(true);
      expect(view.state.doc.child(0).type.name).toBe('table');
      expect(view.state.selection.$from.parent.textContent).toBe('2');
    });
  });

  describe('Final 4 frontend fixes regression', () => {
    it('Fix 1 (P1): 500+ char long paragraph does not trigger HR/code/math block InputRules mid-paragraph while line-start still works', async () => {
      // 1. Long paragraph ending with 500 hyphens + Space must NOT wipe prefix into <hr>
      const hrPrefix = 'keep ';
      const { getView: getHrView } = await mountEditor(`${hrPrefix}${'-'.repeat(500)}`);
      const hrView = getHrView();
      setCaret(hrView, 1 + hrView.state.doc.firstChild!.content.size);
      typeText(hrView, ' ');
      expect(hrView.state.doc.firstChild!.type.name).toBe('paragraph');
      expect(hrView.state.doc.firstChild!.textContent.startsWith(hrPrefix)).toBe(true);

      // 2. Long paragraph ending with ``` + 497 lang chars + Space must NOT wipe prefix into code_block
      const codePrefix = 'keep ';
      const { getView: getCodeView } = await mountEditor(`${codePrefix}\`\`\`${'a'.repeat(497)}`);
      const codeView = getCodeView();
      setCaret(codeView, 1 + codeView.state.doc.firstChild!.content.size);
      typeText(codeView, ' ');
      expect(codeView.state.doc.firstChild!.type.name).toBe('paragraph');
      expect(codeView.state.doc.firstChild!.textContent.startsWith(codePrefix)).toBe(true);

      // 3. Mid-paragraph `$$ ` stays paragraph
      const { getView: getMathMidView } = await mountEditor('keep $$');
      const mathMidView = getMathMidView();
      setCaret(mathMidView, 1 + mathMidView.state.doc.firstChild!.content.size);
      typeText(mathMidView, ' ');
      expect(mathMidView.state.doc.firstChild!.type.name).toBe('paragraph');
      expect(mathMidView.state.doc.firstChild!.textContent).toBe('keep $$ ');

      // 4. Legitimate line-start triggers still convert cleanly
      const { getView: getStartCode } = await mountEditor('');
      const vCode = getStartCode();
      typeText(vCode, '```ts ');
      expect(vCode.state.doc.firstChild!.type.name).toBe('code_block');
      expect(vCode.state.doc.firstChild!.attrs.language).toBe('ts');

      const { getView: getStartMath } = await mountEditor('');
      const vMath = getStartMath();
      typeText(vMath, '$$ ');
      expect(vMath.state.doc.firstChild!.type.name).toBe('math_block');
    });

    it('Fix 2 (P2): InlineLinkPopover commits #old -> #new before anchor jump while preserving external link click behavior', async () => {
      const { controller, getView } = await mountEditor('[跳转](#old "Keep Title")');
      const view = getView();
      view.coordsAtPos = () => ({ left: 10, right: 20, top: 10, bottom: 26 });
      const editor = (controller as unknown as { editor: Editor }).editor;
      let linkType!: ReturnType<typeof linkSchema.type>;
      editor.action((ctx) => {
        linkType = linkSchema.type(ctx);
      });

      const popoverHost = document.createElement('div');
      document.body.appendChild(popoverHost);
      let dirty = false;
      const navigated: string[] = [];
      const popover = new InlineLinkPopover(
        popoverHost,
        (_token, isDirty) => {
          dirty = isDirty;
        },
        (hash) => {
          navigated.push(hash);
        },
      );
      cleanups.push(async () => {
        popover.destroy();
        popoverHost.remove();
      });

      const getLinkMark = () =>
        view.state.doc.firstChild!.firstChild!.marks.find((m) => m.type === linkType);

      // 1. Edit `#old` -> `#new` and click jump button -> commits href + title, clears dirty, hides popover, navigates
      setCaret(view, findTextPos(view, '跳转', 1));
      popover.inspectSelection(view, linkType, true);
      const popoverEl = popoverHost.querySelector('[data-testid="link-popover"]') as HTMLDivElement;
      const input = popoverHost.querySelector('[data-testid="link-popover-input"]') as HTMLInputElement;
      const openBtn = popoverHost.querySelector('[data-testid="link-popover-open"]') as HTMLButtonElement;
      expect(popoverEl.hidden).toBe(false);

      input.value = '#new';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(dirty).toBe(true);
      expect(openBtn.disabled).toBe(false);

      openBtn.click();
      expect(getLinkMark()?.attrs.href).toBe('#new');
      expect(getLinkMark()?.attrs.title).toBe('Keep Title');
      expect(navigated).toEqual(['#new']);
      expect(popoverEl.hidden).toBe(true);
      expect(dirty).toBe(false);

      // 2. Empty or unsafe input disables openBtn and never unlinks or navigates even if clicked programmatically
      popover.inspectSelection(view, linkType, true);
      for (const bad of ['', 'javascript:alert(1)', '#bad\u0000id']) {
        input.value = bad;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        expect(openBtn.disabled).toBe(true);
        openBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      }
      expect(getLinkMark()?.attrs.href).toBe('#new');
      expect(navigated).toEqual(['#new']);

      // 3. External `https://` click keeps original behavior (opens URL, does not hide popover or auto-commit)
      const openExternalSpy = vi
        .spyOn(desktopApi, 'openExternalUrl')
        .mockResolvedValue(undefined);
      try {
        const { controller: extCtrl, getView: getExtView } = await mountEditor(
          '[ext](https://old.example.com)',
        );
        const extView = getExtView();
        extView.coordsAtPos = () => ({ left: 10, right: 20, top: 10, bottom: 26 });
        let extLinkType!: ReturnType<typeof linkSchema.type>;
        (extCtrl as unknown as { editor: Editor }).editor.action((ctx) => {
          extLinkType = linkSchema.type(ctx);
        });
        const extPopoverHost = document.createElement('div');
        document.body.appendChild(extPopoverHost);
        const extPopover = new InlineLinkPopover(extPopoverHost);
        cleanups.push(async () => {
          extPopover.destroy();
          extPopoverHost.remove();
        });

        setCaret(extView, findTextPos(extView, 'ext', 1));
        extPopover.inspectSelection(extView, extLinkType, true);
        const extEl = extPopoverHost.querySelector('[data-testid="link-popover"]') as HTMLDivElement;
        const extInput = extPopoverHost.querySelector('[data-testid="link-popover-input"]') as HTMLInputElement;
        const extOpen = extPopoverHost.querySelector('[data-testid="link-popover-open"]') as HTMLButtonElement;
        extInput.value = 'https://new.example.com';
        extInput.dispatchEvent(new Event('input', { bubbles: true }));
        extOpen.click();

        expect(openExternalSpy).toHaveBeenCalledWith('https://new.example.com');
        expect(extEl.hidden).toBe(false);
        const extMark = extView.state.doc.firstChild!.firstChild!.marks.find(
          (m) => m.type === extLinkType,
        );
        expect(extMark?.attrs.href).toBe('https://old.example.com');
      } finally {
        openExternalSpy.mockRestore();
      }
    });

    it('Fix 3 (P2): liveLinkInputRule handles balanced/nested parens, escapes, IPv6/query brackets, and exclusions', async () => {
      const collectLinks = (view: EditorView) => {
        const links: Array<{ text: string; href: string }> = [];
        view.state.doc.firstChild!.forEach((child) => {
          if (child.isText) {
            const lm = child.marks.find((m) => m.type.name === 'link');
            if (lm) links.push({ text: child.text ?? '', href: String(lm.attrs.href) });
          }
        });
        return links;
      };

      // 1. Wikipedia balanced parens + nested parens + unclosed wait
      const { getView: v1 } = await mountEditor('');
      const view1 = v1();
      typeText(view1, '[Foo](https://en.wikipedia.org/wiki/Foo_(bar)');
      // Only 1st `)` typed -> still unclosed, must NOT truncate early
      expect(collectLinks(view1)).toEqual([]);
      typeText(view1, ') [Deep](https://example.com/a_(b_(c)))');
      expect(collectLinks(view1)).toEqual([
        { text: 'Foo', href: 'https://en.wikipedia.org/wiki/Foo_(bar)' },
        { text: 'Deep', href: 'https://example.com/a_(b_(c))' },
      ]);
      expect(view1.state.doc.firstChild!.textContent).toBe('Foo Deep');

      // 2. Escaped `\)`, escaped `\\`, and Windows relative path
      const { getView: v2 } = await mountEditor('');
      const view2 = v2();
      typeText(view2, '[Esc](https://example.com/a\\)b) [Slash](https://example.com/a\\\\) [Win](.\\docs\\a.md)');
      expect(collectLinks(view2)).toEqual([
        { text: 'Esc', href: 'https://example.com/a)b' },
        { text: 'Slash', href: 'https://example.com/a\\' },
        { text: 'Win', href: '.\\docs\\a.md' },
      ]);

      // 3. IPv6 `[::1]`, query `tag[]=a`, adjacent `[bad](...)[good](...)`, protocol escape & image exclusion
      const { getView: v3 } = await mountEditor('');
      const view3 = v3();
      typeText(
        view3,
        '[v6](http://[::1]:8080/a) [q](https://ex.test/?tag[]=a&k=v_(1)) [bad](javascript:alert(1))[good](https://ok.example.com/a_(b)) [x](javascript\\:alert(1)) ![img](https://en.wikipedia.org/wiki/Foo_(bar))',
      );
      expect(collectLinks(view3)).toEqual([
        { text: 'v6', href: 'http://[::1]:8080/a' },
        { text: 'q', href: 'https://ex.test/?tag[]=a&k=v_(1)' },
        { text: 'good', href: 'https://ok.example.com/a_(b)' },
      ]);
      expect(view3.state.doc.firstChild!.textContent).toContain('[x](javascript\\:alert(1))');
      expect(view3.state.doc.firstChild!.textContent).toContain(
        '![img](https://en.wikipedia.org/wiki/Foo_(bar))',
      );
    });

    it('Fix 4 (P2): empty-selection inline_code inside bold/italic stays unstacked for lossless round-trip and double-toggle after exit does not re-bold', async () => {
      // 1. Inside bold: `**AB**` + Ctrl+` + `xy` + ArrowRight + `z` -> round-trips without losing bold
      const { controller, getView, getMarkdownRaw } = await mountEditor('**AB**');
      const view = getView();
      setCaret(view, findTextPos(view, 'AB', 2));
      controller.execCommand('inline_code');
      typeText(view, 'xy');
      expect(dispatchKey(view, 'ArrowRight')).toBe(true);
      typeText(view, 'z');

      const runs = (v: EditorView) => {
        const res: Array<{ text: string; marks: string[] }> = [];
        v.state.doc.firstChild!.forEach((ch) => {
          if (ch.isText) res.push({ text: ch.text ?? '', marks: ch.marks.map((m) => m.type.name) });
        });
        return res;
      };
      expect(runs(view)).toEqual([
        { text: 'AB', marks: ['strong'] },
        { text: 'xy', marks: ['inlineCode'] },
        { text: 'z', marks: [] },
      ]);
      const serialized = getMarkdownRaw().trim();
      const { getView: getReloaded } = await mountEditor(serialized);
      expect(runs(getReloaded())).toEqual([
        { text: 'AB', marks: ['strong'] },
        { text: 'xy', marks: ['inlineCode'] },
        { text: 'z', marks: [] },
      ]);

      // 2. Inside italic: `*em*` caret between `e` and `m` -> round-trips preserving italic + inlineCode
      const { controller: emCtrl, getView: getEmView, getMarkdownRaw: getEmMd } = await mountEditor('*em*');
      const emView = getEmView();
      setCaret(emView, findTextPos(emView, 'em', 1));
      emCtrl.execCommand('inline_code');
      typeText(emView, 'code');
      emCtrl.execCommand('inline_code');
      const { getView: getEmReloaded } = await mountEditor(getEmMd().trim());
      expect(runs(getEmReloaded())).toEqual([
        { text: 'e', marks: ['emphasis'] },
        { text: 'code', marks: ['inlineCode'] },
        { text: 'm', marks: ['emphasis'] },
      ]);

      // 3. Explicitly exiting bold via ArrowRight, then toggling inline_code on & off twice must NOT re-bold typed text
      const { controller: exitCtrl, getView: getExitView } = await mountEditor('**AB**');
      const exitView = getExitView();
      setCaret(exitView, findTextPos(exitView, 'AB', 2));
      expect(dispatchKey(exitView, 'ArrowRight')).toBe(true);
      exitCtrl.execCommand('inline_code');
      exitCtrl.execCommand('inline_code');
      typeText(exitView, 'X');
      expect(runs(exitView)).toEqual([
        { text: 'AB', marks: ['strong'] },
        { text: 'X', marks: [] },
      ]);
    });
  });

  describe('InputRule safety & M8 block guard fixes (3 items)', () => {
    it('IR-1 (P1): prefixed multi-char handleTextInput never throws or corrupts selections across all 5 custom inline rules', async () => {
      const prefixedSamples = [
        'pre **abc**',
        'pre __abc__',
        'pre ~~abc~~',
        'pre [abc](https://ex.test)',
        'pre $abc$',
      ];

      for (const sample of prefixedSamples) {
        // 1. Collapsed caret in empty paragraph
        const { getView: getEmpty } = await mountEditor('');
        const vEmpty = getEmpty();
        expect(() => fireMulti(vEmpty, sample)).not.toThrow();
        const emptyPara = vEmpty.state.doc.firstChild!;
        expect(emptyPara.textContent).toBe(sample);
        expect(emptyPara.childCount).toBe(1);
        expect(emptyPara.firstChild!.isText).toBe(true);
        expect(emptyPara.firstChild!.marks.length).toBe(0);

        // 2. Collapsed caret mid-paragraph
        const { getView: getMid } = await mountEditor('left right');
        const vMid = getMid();
        setCaret(vMid, findTextPos(vMid, ' right', 0));
        expect(() => fireMulti(vMid, sample)).not.toThrow();
        expect(vMid.state.doc.firstChild!.textContent).toBe(`left${sample} right`);

        // 3. Non-empty selection replacement (`L[oldvalue] R`)
        const { getView: getSel } = await mountEditor('Loldvalue R');
        const vSel = getSel();
        const selFrom = findTextPos(vSel, 'oldvalue', 0);
        const selTo = selFrom + 'oldvalue'.length;
        vSel.dispatch(vSel.state.tr.setSelection(TextSelection.create(vSel.state.doc, selFrom, selTo)));
        expect(() => fireMulti(vSel, sample)).not.toThrow();
        expect(vSel.state.doc.firstChild!.textContent).toBe(`L${sample} R`);
        let hasInlineAtomOrMark = false;
        vSel.state.doc.firstChild!.forEach((ch) => {
          if (!ch.isText || ch.marks.length > 0) hasInlineAtomOrMark = true;
        });
        expect(hasInlineAtomOrMark).toBe(false);
      }

      // 4. readDOMChange diff where chFrom !== selection.from (e.g. macOS text replacement `brb` -> `a **b**`)
      const { getView: getDomDiff } = await mountEditor('brb');
      const vDom = getDomDiff();
      setCaret(vDom, findTextPos(vDom, 'brb', 3));
      expect(() => fireMulti(vDom, 'a **b**', { from: 1, to: 4 })).not.toThrow();
      expect(vDom.state.doc.firstChild!.textContent).toBe('a **b**');
      expect(vDom.state.doc.firstChild!.firstChild!.marks.length).toBe(0);

      // 5. Positive controls: prefixless multi-char & partial `$x` + `+y$` still convert
      const { getView: getMathMulti } = await mountEditor('');
      const vMathMulti = getMathMulti();
      fireMulti(vMathMulti, '$x+1$');
      expect(vMathMulti.state.doc.firstChild!.firstChild!.type.name).toBe('math_inline');
      expect(vMathMulti.state.doc.firstChild!.firstChild!.attrs.value).toBe('x+1');

      const { getView: getMathPartial } = await mountEditor('$x');
      const vMathPartial = getMathPartial();
      setCaret(vMathPartial, findTextPos(vMathPartial, '$x', 2));
      fireMulti(vMathPartial, '+y$');
      expect(vMathPartial.state.doc.firstChild!.firstChild!.type.name).toBe('math_inline');
      expect(vMathPartial.state.doc.firstChild!.firstChild!.attrs.value).toBe('x+y');
    });

    it('IR-2 (P1/P2): mathInlineInputRule respects storedMarks (M8), inlineCode, link, and inline atoms while allowing outside/bold math', async () => {
      const hasMathNode = (view: EditorView) => {
        let found = false;
        view.state.doc.descendants((n) => {
          if (n.type.name === 'math_inline') found = true;
        });
        return found;
      };

      // 1. M8 Ctrl+` active: typing `$x+1$` stays inlineCode; ArrowRight then ` $y$` converts
      const { controller: m8Ctrl, getView: getM8 } = await mountEditor('');
      const vM8 = getM8();
      m8Ctrl.execCommand('inline_code');
      typeText(vM8, '$x+1$');
      expect(hasMathNode(vM8)).toBe(false);
      expect(vM8.state.doc.firstChild!.firstChild!.marks.some((m) => m.type.name === 'inlineCode')).toBe(
        true,
      );
      expect(dispatchKey(vM8, 'ArrowRight')).toBe(true);
      typeText(vM8, ' $y$');
      const m8Children: string[] = [];
      vM8.state.doc.firstChild!.forEach((ch) => m8Children.push(ch.type.name));
      expect(m8Children).toEqual(['text', 'text', 'math_inline']);

      // Direct `$y$` immediately outside `code` (no trailing `$`) converts cleanly too
      const { controller: m8AdjCtrl, getView: getM8Adj } = await mountEditor('');
      const vM8Adj = getM8Adj();
      m8AdjCtrl.execCommand('inline_code');
      typeText(vM8Adj, 'code');
      expect(dispatchKey(vM8Adj, 'ArrowRight')).toBe(true);
      typeText(vM8Adj, '$y$');
      const adjChildren: string[] = [];
      vM8Adj.state.doc.firstChild!.forEach((ch) => adjChildren.push(ch.type.name));
      expect(adjChildren).toEqual(['text', 'math_inline']);

      // 2. M8 Ctrl+` multi-char `$x+1$` stays inlineCode
      const { controller: m8MultiCtrl, getView: getM8Multi } = await mountEditor('');
      const vM8Multi = getM8Multi();
      m8MultiCtrl.execCommand('inline_code');
      fireMulti(vM8Multi, '$x+1$');
      expect(hasMathNode(vM8Multi)).toBe(false);

      // 3. Existing inlineCode (`echo $xy`) & link (`[price $10 tail](...)`) ignore `$` inside
      const { getView: getCode } = await mountEditor('`echo $xy`');
      const vCode = getCode();
      setCaret(vCode, findTextPos(vCode, '$xy', 2));
      typeText(vCode, '$');
      expect(hasMathNode(vCode)).toBe(false);

      const { getView: getLink } = await mountEditor('[price $10 tail](https://ex.com)');
      const vLink = getLink();
      vLink.coordsAtPos = () => ({ left: 10, right: 20, top: 10, bottom: 26 });
      setCaret(vLink, findTextPos(vLink, '$10', 3));
      typeText(vLink, '$');
      expect(hasMathNode(vLink)).toBe(false);
      expect(vLink.state.doc.firstChild!.childCount).toBe(1);

      // 4. Spanning inline image atom `$<img>$` & `\ufffc` multi-char never swallow image
      const { getView: getImg } = await mountEditor('![图](a.png)');
      const vImg = getImg();
      setCaret(vImg, 1);
      typeText(vImg, '$');
      setCaret(vImg, 1 + vImg.state.doc.firstChild!.content.size);
      typeText(vImg, '$');
      expect(hasMathNode(vImg)).toBe(false);
      let imgCount = 0;
      vImg.state.doc.descendants((n) => {
        if (n.type.name === 'image') imgCount++;
      });
      expect(imgCount).toBe(1);

      const { getView: getUfffc } = await mountEditor('');
      const vUfffc = getUfffc();
      fireMulti(vUfffc, '$\ufffc$');
      expect(hasMathNode(vUfffc)).toBe(false);

      // 5. Positive controls: right outside link natural edge & inside bold still convert `$z$`
      const { getView: getAfterLink } = await mountEditor('[link](https://ex.com)');
      const vAfterLink = getAfterLink();
      vAfterLink.coordsAtPos = () => ({ left: 10, right: 20, top: 10, bottom: 26 });
      setCaret(vAfterLink, findTextPos(vAfterLink, 'link', 4));
      typeText(vAfterLink, '$z$');
      expect(hasMathNode(vAfterLink)).toBe(true);

      const { getView: getInBold } = await mountEditor('**bold **');
      const vInBold = getInBold();
      setCaret(vInBold, findTextPos(vInBold, 'bold ', 5));
      typeText(vInBold, '$z$');
      expect(hasMathNode(vInBold)).toBe(true);
    });

    it('IR-3 (P2): 4 built-in CommonMark block rules respect inlineCode while keeping nested, heading-bump, and cross-para triggers intact', async () => {
      // 1. M8 Ctrl+` at top-level empty paragraph protects `# `, `> `, `- `, `1. ` (typing & multi-char)
      for (const trigger of ['# ', '> ', '- ', '1. ']) {
        const { controller, getView, getMarkdownRaw } = await mountEditor('');
        const view = getView();
        controller.execCommand('inline_code');
        typeText(view, `${trigger}code`);
        expect(view.state.doc.firstChild!.type.name, `typeText(${trigger})`).toBe('paragraph');
        expect(
          view.state.doc.firstChild!.firstChild!.marks.some((m) => m.type.name === 'inlineCode'),
        ).toBe(true);
        expect(getMarkdownRaw()).toContain('`');

        const { controller: cMulti, getView: getMulti } = await mountEditor('');
        const vMulti = getMulti();
        cMulti.execCommand('inline_code');
        fireMulti(vMulti, trigger);
        expect(vMulti.state.doc.firstChild!.type.name, `fireMulti(${trigger})`).toBe('paragraph');
      }

      // 2. Existing `` `#` `` at line start -> ArrowRight -> Space stays paragraph
      const { getView: getExitCode } = await mountEditor('`#`');
      const vExit = getExitCode();
      setCaret(vExit, findTextPos(vExit, '#', 1));
      dispatchKey(vExit, 'ArrowRight');
      typeText(vExit, ' ');
      expect(vExit.state.doc.firstChild!.type.name).toBe('paragraph');

      // 3. Partial prefix selection inside inlineCode (`[old]code`) + `# ` stays code; full `[old]` converts to heading
      const { getView: getPartialCode } = await mountEditor('`oldcode`');
      const vPart = getPartialCode();
      vPart.dispatch(vPart.state.tr.setSelection(TextSelection.create(vPart.state.doc, 1, 4)));
      fireMulti(vPart, '# ');
      expect(vPart.state.doc.firstChild!.type.name).toBe('paragraph');
      expect(
        vPart.state.doc.firstChild!.firstChild!.marks.some((m) => m.type.name === 'inlineCode'),
      ).toBe(true);

      const { getView: getFullCode } = await mountEditor('`old`');
      const vFull = getFullCode();
      vFull.dispatch(vFull.state.tr.setSelection(TextSelection.create(vFull.state.doc, 1, 4)));
      fireMulti(vFull, '# ');
      expect(vFull.state.doc.firstChild!.type.name).toBe('heading');

      // 4. Cross-paragraph selection `#[a\n\nb]` + Space still converts to heading
      const { getView: getCross } = await mountEditor('#a\n\nb');
      const vCross = getCross();
      const crossFrom = findTextPos(vCross, 'a', 0);
      const crossTo = findTextPos(vCross, 'b', 0);
      vCross.dispatch(
        vCross.state.tr.setSelection(TextSelection.create(vCross.state.doc, crossFrom, crossTo)),
      );
      typeText(vCross, ' ');
      expect(vCross.state.doc.firstChild!.type.name).toBe('heading');
      expect(vCross.state.doc.firstChild!.textContent).toBe('b');

      // 5. Positive controls: inside blockquote, non-empty paragraph start, heading level bump, and concurrent editors
      const { getView: getBq } = await mountEditor('> ');
      const vBq = getBq();
      setCaret(vBq, 2);
      typeText(vBq, '- item');
      expect(vBq.state.doc.firstChild!.type.name).toBe('blockquote');
      expect(vBq.state.doc.firstChild!.firstChild!.type.name).toBe('bullet_list');

      const { getView: getNonEmpty } = await mountEditor('foo');
      const vNonEmpty = getNonEmpty();
      setCaret(vNonEmpty, 1);
      typeText(vNonEmpty, '- ');
      expect(vNonEmpty.state.doc.firstChild!.type.name).toBe('bullet_list');
      expect(vNonEmpty.state.doc.firstChild!.textContent).toBe('foo');

      const { getView: getBump } = await mountEditor('## Title');
      const vBump = getBump();
      setCaret(vBump, 1);
      typeText(vBump, '# ');
      expect(vBump.state.doc.firstChild!.type.name).toBe('heading');
      expect(vBump.state.doc.firstChild!.attrs.level).toBe(3);

      // Concurrent editors both get independent guarded rules
      const [edA, edB] = await Promise.all([mountEditor(''), mountEditor('')]);
      edA.controller.execCommand('inline_code');
      edB.controller.execCommand('inline_code');
      typeText(edA.getView(), '# a');
      typeText(edB.getView(), '> b');
      expect(edA.getView().state.doc.firstChild!.type.name).toBe('paragraph');
      expect(edB.getView().state.doc.firstChild!.type.name).toBe('paragraph');
    });
  });

  describe('Typora Interaction Alignment (P0-1..P0-4, P1-1..P1-9)', () => {
    const origGetClientRects = Range.prototype.getClientRects;
    const origGetBoundingClientRect = Range.prototype.getBoundingClientRect;

    beforeAll(() => {
      Range.prototype.getClientRects = (() =>
        ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} }) as unknown as DOMRectList);
      Range.prototype.getBoundingClientRect = () =>
        ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) }) as DOMRect;
    });

    afterAll(() => {
      Range.prototype.getClientRects = origGetClientRects;
      Range.prototype.getBoundingClientRect = origGetBoundingClientRect;
    });

    it('P0-1 & P1-6: smart inline mark toggle unwraps inside/opening spans, exits at end, wraps ASCII words safely, and keeps non-empty inlineCode exclusive', async () => {
      // 1. Inside `**hel|lo**` & opening `**|hello**` & underscore `__hel|lo__` -> unwrap full span
      const { controller, getView } = await mountEditor('**hello** __world__');
      const view = getView();
      setCaret(view, findTextPos(view, 'hello', 3));
      controller.execCommand('bold');
      expect(view.state.doc.firstChild!.textContent).toBe('hello world');
      expect(view.state.doc.firstChild!.child(0).marks.length).toBe(0);

      setCaret(view, findTextPos(view, 'world', 0));
      controller.execCommand('bold');
      expect(view.state.doc.firstChild!.child(0).marks.length).toBe(0);
      expect(view.state.doc.firstChild!.textContent).toBe('hello world');

      // 2. Nested `**bold *ita|lic* bold**` + bold -> removes only outer strong, preserving italic
      const { controller: nestCtrl, getView: getNestView } = await mountEditor(
        '**bold *italic* bold**',
      );
      const nestView = getNestView();
      setCaret(nestView, findTextPos(nestView, 'italic', 2));
      nestCtrl.execCommand('bold');
      const nestP = nestView.state.doc.firstChild!;
      expect(nestP.child(0).marks.length).toBe(0);
      expect(nestP.child(1).text).toBe('italic');
      expect(nestP.child(1).marks.map((m) => m.type.name)).toEqual(['emphasis']);
      expect(nestP.child(2).marks.length).toBe(0);

      // 3. Right edge `**hello|**` + bold -> exits bold cleanly so subsequent text is plain
      const { controller: endCtrl, getView: getEndView } = await mountEditor('**hello**');
      const endView = getEndView();
      setCaret(endView, findTextPos(endView, 'hello', 5));
      endCtrl.execCommand('bold');
      typeText(endView, 'plain');
      expect(endView.state.doc.firstChild!.child(0).marks.map((m) => m.type.name)).toEqual(['strong']);
      expect(endView.state.doc.firstChild!.child(1).text).toBe('plain');
      expect(endView.state.doc.firstChild!.child(1).marks.length).toBe(0);

      // 4. P1-6: ASCII word `he|llo` & sentence-ending `te|st.` auto-wrap idempotently;
      //    domains (`exa|mple.com`), CJK (`你好|世界`), and word edges (`3. |existing`) do NOT auto-wrap.
      const { controller: wordCtrl, getView: getWordView } = await mountEditor(
        'This is a test. example.com 你好世界',
      );
      const wordView = getWordView();
      setCaret(wordView, findTextPos(wordView, 'test', 2));
      wordCtrl.execCommand('bold');
      expect(
        wordView.state.doc.textBetween(
          findTextPos(wordView, 'test', 0),
          findTextPos(wordView, 'test', 4),
        ),
      ).toBe('test');
      let testBold = false;
      wordView.state.doc.nodesBetween(
        findTextPos(wordView, 'test', 0),
        findTextPos(wordView, 'test', 4),
        (n) => {
          if (n.isText && n.marks.some((m) => m.type.name === 'strong')) testBold = true;
        },
      );
      expect(testBold).toBe(true);
      // Pressing bold again at same pos unwraps idempotently
      wordCtrl.execCommand('bold');
      let stillBold = false;
      wordView.state.doc.nodesBetween(
        findTextPos(wordView, 'test', 0),
        findTextPos(wordView, 'test', 4),
        (n) => {
          if (n.isText && n.marks.some((m) => m.type.name === 'strong')) stillBold = true;
        },
      );
      expect(stillBold).toBe(false);

      // Domain & CJK arm pending storedMarks without wrapping whole token
      setCaret(wordView, findTextPos(wordView, 'example.com', 3));
      wordCtrl.execCommand('bold');
      expect(wordView.state.storedMarks?.some((m) => m.type.name === 'strong')).toBe(true);
      setCaret(wordView, findTextPos(wordView, '你好世界', 2));
      wordCtrl.execCommand('bold');
      expect(wordView.state.storedMarks?.some((m) => m.type.name === 'strong')).toBe(true);

      // 5. Non-empty selection `inline_code` over `**bold**` keeps Milkdown's conflicting-mark strip
      const { controller: codeCtrl, getView: getCodeView } = await mountEditor('**bold**');
      const codeView = getCodeView();
      codeView.dispatch(
        codeView.state.tr.setSelection(
          TextSelection.create(
            codeView.state.doc,
            findTextPos(codeView, 'bold', 0),
            findTextPos(codeView, 'bold', 4),
          ),
        ),
      );
      codeCtrl.execCommand('inline_code');
      expect(codeView.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual([
        'inlineCode',
      ]);
    });

    it('P0-2: typing or IME commit inside manually entered symmetric delimiters converts atomically with clean Undo', async () => {
      const { controller, getView, getMarkdownRaw } = await mountEditor('');
      const view = getView();
      typeText(view, '****');
      setCaret(view, 3); // between ** and **
      typeText(view, 'abc');
      expect(view.state.doc.firstChild!.firstChild!.text).toBe('abc');
      expect(view.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['strong']);
      expect(getMarkdownRaw().trim()).toBe('**abc**');

      // Single Undo restores raw `****` (history isolated via closeHistory)
      controller.execCommand('undo');
      expect(view.state.doc.firstChild!.textContent).toBe('****');
      expect(view.state.doc.firstChild!.firstChild!.marks.length).toBe(0);

      // IME commit inside `**|**` merges into the same composition undo group
      setCaret(view, 3);
      const anchor = detectPairedInlineDelimiterAnchor(view.state);
      expect(anchor).not.toBeNull();
      view.dispatch(view.state.tr.insertText('中文', 3, 3).setMeta('composition', 77));
      const imeTr = tryConvertPairedInlineDelimiterAtAnchor(view.state, anchor!, 77);
      expect(imeTr).not.toBeNull();
      view.dispatch(imeTr!);
      expect(view.state.doc.firstChild!.firstChild!.text).toBe('中文');
      expect(view.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['strong']);
      controller.execCommand('undo');
      expect(view.state.doc.firstChild!.textContent).toBe('****');

      // Rejects `____` (`__init__` safety) and `***|*` mismatched lengths
      const { getView: getSafeView } = await mountEditor('');
      const safeView = getSafeView();
      typeText(safeView, '____');
      setCaret(safeView, 3);
      typeText(safeView, 'init');
      expect(safeView.state.doc.firstChild!.textContent).toBe('__init__');
      expect(safeView.state.doc.firstChild!.firstChild!.marks.length).toBe(0);
    });

    it('P0-3 & P1-5: stateless inlineCode continuation works after ArrowLeft, partial Backspace, and heading ID sync, and block-start ArrowLeft stops inside backtick', async () => {
      // 1. `foo `code`|` -> ArrowLeft -> type `xy` -> Backspace -> type `z` -> ``foo `codexz` ``
      const { getView, getMarkdownRaw } = await mountEditor('foo `code`');
      const view = getView();
      setCaret(view, findTextPos(view, 'code', 4));
      expect(dispatchKey(view, 'ArrowLeft')).toBe(true);
      typeText(view, 'xy');
      const endPos = view.state.selection.from;
      view.dispatch(view.state.tr.delete(endPos - 1, endPos));
      typeText(view, 'z');
      expect(getMarkdownRaw().trim()).toBe('foo `codexz`');

      // 2. Inside heading `## `code`` -> ArrowLeft -> type `xy` survives syncHeadingIdPlugin setNodeMarkup
      const { getView: getHView } = await mountEditor('## `code`');
      const hView = getHView();
      setCaret(hView, findTextPos(hView, 'code', 4));
      expect(dispatchKey(hView, 'ArrowLeft')).toBe(true);
      typeText(hView, 'xy');
      expect(hView.state.doc.firstChild!.firstChild!.text).toBe('codexy');
      expect(hView.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual([
        'inlineCode',
      ]);

      // 3. P1-5: Block-start `` `a|bc` `` & single-char `` `x|` `` ArrowLeft stops inside opening backtick
      const { getView: getStartView } = await mountEditor('`abc`');
      const sView = getStartView();
      setCaret(sView, findTextPos(sView, 'abc', 1));
      expect(dispatchKey(sView, 'ArrowLeft')).toBe(true);
      expect(sView.state.selection.from).toBe(findTextPos(sView, 'abc', 0));
      expect(sView.state.storedMarks?.some((m) => m.type.name === 'inlineCode')).toBe(true);
      typeText(sView, 'Z');
      expect(sView.state.doc.firstChild!.firstChild!.text).toBe('Zabc');
      expect(sView.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual([
        'inlineCode',
      ]);

      const { getView: getSingleView } = await mountEditor('`x`');
      const singleView = getSingleView();
      setCaret(singleView, findTextPos(singleView, 'x', 1));
      expect(dispatchKey(singleView, 'ArrowLeft')).toBe(true); // re-enter `x|`
      expect(dispatchKey(singleView, 'ArrowLeft')).toBe(true); // stop inside `|x`
      expect(singleView.state.selection.from).toBe(findTextPos(singleView, 'x', 0));
      expect(singleView.state.storedMarks?.some((m) => m.type.name === 'inlineCode')).toBe(true);
    });

    it('P0-4: strict emphasis InputRules ignore `2 * 3 * 4`, escapes, and URLs while allowing valid *em* and _em_', async () => {
      const { getView } = await mountEditor('');
      const view = getView();
      typeText(view, '2 * 3 * 4 \\*no* https://ex.com/*a*/*b* https://ex.com/_c_ a*em*b _ok_ **bold**');
      const p = view.state.doc.firstChild!;
      const emTexts: string[] = [];
      const strongTexts: string[] = [];
      p.forEach((child) => {
        if (child.isText) {
          if (child.marks.some((m) => m.type.name === 'emphasis')) emTexts.push(child.text ?? '');
          if (child.marks.some((m) => m.type.name === 'strong')) strongTexts.push(child.text ?? '');
        }
      });
      expect(emTexts).toEqual(['em', 'ok']);
      expect(strongTexts).toEqual(['bold']);
      expect(p.textContent).toContain('2 * 3 * 4');
    });

    it('P1-1..P1-4: pointer click preserves pending bold, Delete cancels pending mark keeping item 3, Backspace inside opening ** unwraps keeping item 3/space, and Delete on heading does not downgrade', async () => {
      // P1-1: same-position pointer setSelection restores pending bold on empty 3. and non-empty `foo **|**`
      const { controller, getView } = await mountEditor('1. a\n2. b\n3.');
      const view = getView();
      let thirdPos = -1;
      view.state.doc.firstChild!.forEach((_li, off, idx) => {
        if (idx === 2) thirdPos = 1 + off + 2;
      });
      setCaret(view, thirdPos);
      controller.execCommand('bold');
      expect(view.state.storedMarks?.some((m) => m.type.name === 'strong')).toBe(true);
      view.dispatch(
        view.state.tr
          .setSelection(TextSelection.create(view.state.doc, thirdPos))
          .setMeta('pointer', true),
      );
      expect(view.state.storedMarks?.some((m) => m.type.name === 'strong')).toBe(true);

      // P1-3: Delete on `3. **|**` cancels pending bold keeping item 3 intact
      expect(dispatchKey(view, 'Delete')).toBe(true);
      expect(view.state.doc.firstChild!.childCount).toBe(3);
      expect(view.state.storedMarks).toEqual([]);

      // P1-2: `3. **|bold**` (with storedMarks === null) Backspace unwraps bold, preserving item 3
      const { getView: getHeadView } = await mountEditor('1. a\n2. b\n3. **bold**');
      const hView = getHeadView();
      setCaret(hView, findTextPos(hView, 'bold', 0));
      expect(dispatchKey(hView, 'Backspace')).toBe(true);
      expect(hView.state.doc.firstChild!.childCount).toBe(3);
      expect(hView.state.doc.firstChild!.child(2).textContent).toBe('bold');
      expect(hView.state.doc.firstChild!.child(2).firstChild!.firstChild!.marks.length).toBe(0);

      // P1-4: `foo **|bold**` Backspace unwraps bold, preserving space after `foo`
      const { getView: getMidView } = await mountEditor('foo **bold**');
      const mView = getMidView();
      setCaret(mView, findTextPos(mView, 'bold', 0));
      mView.dispatch(
        mView.state.tr.setStoredMarks([mView.state.schema.marks.strong.create({ marker: '*' })]),
      );
      expect(dispatchKey(mView, 'Backspace')).toBe(true);
      expect(mView.state.doc.firstChild!.textContent).toBe('foo bold');
      expect(mView.state.doc.firstChild!.firstChild!.marks.length).toBe(0);

      // P1-3 heading: forward Delete at `# |Title` does not downgrade heading
      const { getView: getHeadingView } = await mountEditor('## Title');
      const hdView = getHeadingView();
      setCaret(hdView, findTextPos(hdView, 'Title', 0));
      expect(dispatchKey(hdView, 'Delete')).toBe(false);
      expect(hdView.state.doc.firstChild!.type.name).toBe('heading');
      expect(hdView.state.doc.firstChild!.attrs.level).toBe(2);
    });

    it('P1-7..P1-9: list toggle/in-place conversion, heading same-level toggle, and empty-caret clear_format', async () => {
      // P1-7: ul -> ol -> ul (syncListOrderPlugin does not revert!) -> ul again lifts out
      const { controller, getView, getMarkdownRaw } = await mountEditor('- item1\n- item2');
      const view = getView();
      setCaret(view, findTextPos(view, 'item1', 0));
      controller.execCommand('ol');
      expect(view.state.doc.firstChild!.type.name).toBe('ordered_list');
      expect(view.state.doc.firstChild!.child(0).attrs.listType).toBe('ordered');
      expect(getMarkdownRaw()).toContain('1. item1');

      controller.execCommand('ul');
      expect(view.state.doc.firstChild!.type.name).toBe('bullet_list');
      expect(view.state.doc.firstChild!.child(0).attrs.listType).toBe('bullet');
      expect(getMarkdownRaw()).toContain('- item1');

      controller.execCommand('ul');
      expect(view.state.doc.firstChild!.type.name).toBe('paragraph');
      expect(view.state.doc.firstChild!.textContent).toBe('item1');

      // Task list `- [ ] todo` -> ul clears checkbox first, 2nd ul lifts out
      const { controller: taskCtrl, getView: getTaskView } = await mountEditor('- [ ] todo');
      const tView = getTaskView();
      setCaret(tView, findTextPos(tView, 'todo', 0));
      taskCtrl.execCommand('ul');
      expect(tView.state.doc.firstChild!.type.name).toBe('bullet_list');
      expect(tView.state.doc.firstChild!.firstChild!.attrs.checked).toBeNull();
      taskCtrl.execCommand('ul');
      expect(tView.state.doc.firstChild!.type.name).toBe('paragraph');

      // P1-8: `## Title` + h2 toggles back to paragraph; + h3 switches to h3
      const { controller: hdCtrl, getView: getHdView } = await mountEditor('## Title');
      const hdView = getHdView();
      setCaret(hdView, findTextPos(hdView, 'Title', 1));
      hdCtrl.execCommand('h2');
      expect(hdView.state.doc.firstChild!.type.name).toBe('paragraph');
      hdCtrl.execCommand('h3');
      expect(hdView.state.doc.firstChild!.type.name).toBe('heading');
      expect(hdView.state.doc.firstChild!.attrs.level).toBe(3);

      // P1-9: empty-caret clear_format clears bold, link strictly inside, and pending bold,
      // while natural right edge `[link](url)|` does not unlink
      const { controller: clrCtrl, getView: getClrView } = await mountEditor(
        '**bold** [docs](https://example.com)',
      );
      const clrView = getClrView();
      setCaret(clrView, findTextPos(clrView, 'bold', 2));
      clrCtrl.execCommand('clear_format');
      expect(clrView.state.doc.firstChild!.firstChild!.marks.length).toBe(0);

      // Natural right edge of link -> preserves link
      setCaret(clrView, findTextPos(clrView, 'docs', 4));
      clrCtrl.execCommand('clear_format');
      let hasLinkAfterEdge = false;
      clrView.state.doc.descendants((n) => {
        if (n.isText && n.marks.some((m) => m.type.name === 'link')) hasLinkAfterEdge = true;
      });
      expect(hasLinkAfterEdge).toBe(true);

      // Strictly inside link -> clears link
      setCaret(clrView, findTextPos(clrView, 'docs', 2));
      clrCtrl.execCommand('clear_format');
      let hasLinkAfterInside = false;
      clrView.state.doc.descendants((n) => {
        if (n.isText && n.marks.some((m) => m.type.name === 'link')) hasLinkAfterInside = true;
      });
      expect(hasLinkAfterInside).toBe(false);
    });

    it('W1: same-position pointer click restores only pending & natural marks, never stale step-in/link marks', async () => {
      // 1. `foo **|bold**` (stepped in via ArrowRight so storedMarks=[strong]) + Cmd+I + pointer click -> ONLY emphasis
      const { controller: c1, getView: g1 } = await mountEditor('foo **bold**');
      const v1 = g1();
      const boldStart = findTextPos(v1, 'bold', 0);
      setCaret(v1, boldStart);
      expect(dispatchKey(v1, 'ArrowRight')).toBe(true); // step inside **|bold**
      expect(v1.state.storedMarks?.map((m) => m.type.name)).toEqual(['strong']);
      c1.execCommand('italic');
      expect(v1.state.storedMarks?.map((m) => m.type.name).sort()).toEqual(['emphasis', 'strong']);
      v1.dispatch(
        v1.state.tr.setSelection(TextSelection.create(v1.state.doc, boldStart)).setMeta('pointer', true),
      );
      expect(v1.state.storedMarks?.map((m) => m.type.name)).toEqual(['emphasis']);

      // 2. `[docs|](https://example.com)` (exited then stepped back in via ArrowLeft so storedMarks=[link]) + Cmd+B + pointer -> ONLY strong
      const { controller: c2, getView: g2 } = await mountEditor('[docs](https://example.com)');
      const v2 = g2();
      v2.coordsAtPos = () => ({ left: 10, right: 20, top: 10, bottom: 26 });
      const docsEnd = findTextPos(v2, 'docs', 4);
      setCaret(v2, docsEnd);
      expect(dispatchKey(v2, 'ArrowRight')).toBe(true);
      expect(dispatchKey(v2, 'ArrowLeft')).toBe(true);
      expect(v2.state.storedMarks?.map((m) => m.type.name)).toEqual(['link']);
      c2.execCommand('bold');
      v2.dispatch(
        v2.state.tr.setSelection(TextSelection.create(v2.state.doc, docsEnd)).setMeta('pointer', true),
      );
      expect(v2.state.storedMarks?.map((m) => m.type.name)).toEqual(['strong']);

      // 3. `**bold**|` (natural inclusive strong) + Cmd+I + pointer -> keeps [strong, emphasis]
      const { controller: c3, getView: g3 } = await mountEditor('**bold**');
      const v3 = g3();
      const endBold = findTextPos(v3, 'bold', 4);
      setCaret(v3, endBold);
      c3.execCommand('italic');
      v3.dispatch(
        v3.state.tr.setSelection(TextSelection.create(v3.state.doc, endBold)).setMeta('pointer', true),
      );
      expect(v3.state.storedMarks?.map((m) => m.type.name).sort()).toEqual(['emphasis', 'strong']);
    });

    it('W2: heading toggle (execCommand and Mod-Alt-2) never converts code_block on cursor, NodeSelection, or cross-block selection', async () => {
      const { controller, getView } = await mountEditor('intro\n\n```ts\nconst a = 1;\nconst b = 2;\n```');
      const view = getView();
      const getCodeBlockPos = () => {
        let pos = -1;
        view.state.doc.descendants((node, p) => {
          if (pos < 0 && node.type.name === 'code_block') pos = p;
        });
        return pos;
      };
      const origCodeText = 'const a = 1;\nconst b = 2;';

      // 1. Caret inside code_block
      const insideCodePos = findTextPos(view, 'const a', 2);
      setCaret(view, insideCodePos);
      controller.execCommand('h2');
      expect(dispatchKey(view, '2', { ctrlKey: true, altKey: true })).toBe(true);
      expect(view.state.doc.child(1).type.name).toBe('code_block');
      expect(view.state.doc.child(1).textContent).toBe(origCodeText);

      // 2. NodeSelection on code_block
      view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, getCodeBlockPos())));
      controller.execCommand('h2');
      expect(dispatchKey(view, '2', { ctrlKey: true, altKey: true })).toBe(true);
      expect(view.state.doc.child(1).type.name).toBe('code_block');
      expect(view.state.doc.child(1).textContent).toBe(origCodeText);

      // 3. Cross-block selection spanning paragraph + code_block
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.create(view.state.doc, findTextPos(view, 'intro', 1), insideCodePos),
        ),
      );
      controller.execCommand('h2');
      expect(dispatchKey(view, '2', { ctrlKey: true, altKey: true })).toBe(true);
      expect(view.state.doc.child(0).type.name).toBe('paragraph');
      expect(view.state.doc.child(1).type.name).toBe('code_block');
      expect(view.state.doc.child(1).textContent).toBe(origCodeText);
    });

    it('W3: inlineCode IME preserves Undo isolation across paragraphs, 0ms consecutive words, and empty-cancel pending mark', async () => {
      // 1. Cross-paragraph Undo isolation (never calling setStoredMarks mid-composition)
      const { controller, imeGuard, getView } = await mountEditor('`abc`\n\nsecond');
      const view = getView();
      setCaret(view, findTextPos(view, 'abc', 3));
      expect(dispatchKey(view, 'ArrowLeft')).toBe(true);
      const insertPos = view.state.selection.from;
      view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      view.dispatch(view.state.tr.insertText('中', insertPos, insertPos).setMeta('composition', 1));
      expect(view.state.storedMarks).toBeNull();
      view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imeGuard.waitForSettled();
      expect(view.state.doc.child(0).firstChild!.text).toBe('abc中');
      expect(view.state.doc.child(0).firstChild!.marks.map((m) => m.type.name)).toEqual(['inlineCode']);
      expect(view.state.storedMarks?.map((m) => m.type.name)).toEqual(['inlineCode']);

      // Simulate >600ms later IME in second paragraph with a distinct composition ID
      const p2End = findTextPos(view, 'second', 6);
      setCaret(view, p2End);
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
      try {
        view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        view.dispatch(view.state.tr.insertText('国', p2End, p2End).setMeta('composition', 2));
        view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        await imeGuard.waitForSettled();
      } finally {
        nowSpy.mockRestore();
      }
      expect(view.state.doc.child(1).textContent).toBe('second国');

      // 1st Undo removes ONLY '国'; 2nd Undo removes '中'
      controller.execCommand('undo');
      expect(view.state.doc.child(1).textContent).toBe('second');
      expect(view.state.doc.child(0).textContent).toBe('abc中');
      controller.execCommand('undo');
      expect(view.state.doc.child(0).textContent).toBe('abc');

      // 2. 0ms 2nd IME word before waitForSettled (with pre-edit shrink `zh` -> `中` + 2nd word `国`)
      const { imeGuard: ime2, getView: g2 } = await mountEditor('`abc`');
      const v2 = g2();
      setCaret(v2, findTextPos(v2, 'abc', 3));
      expect(dispatchKey(v2, 'ArrowLeft')).toBe(true);
      const pStart = v2.state.selection.from;
      v2.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      v2.dispatch(v2.state.tr.insertText('zh', pStart, pStart).setMeta('composition', 3));
      v2.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      // Immediately start 2nd word BEFORE settle timer runs, while delayed 1st word replacement lands
      v2.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      v2.dispatch(v2.state.tr.insertText('中', pStart, pStart + 2).setMeta('composition', 4));
      v2.dispatch(v2.state.tr.insertText('国', pStart + 1, pStart + 1).setMeta('composition', 4));
      v2.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await ime2.waitForSettled();
      expect(v2.state.doc.firstChild!.firstChild!.text).toBe('abc中国');
      expect(v2.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['inlineCode']);
      expect(v2.state.storedMarks?.map((m) => m.type.name)).toEqual(['inlineCode']);

      // 3. Empty `3. ` + inline_code + IME cancel restores pending inlineCode storedMarks
      const { controller: c3, imeGuard: ime3, getView: g3 } = await mountEditor('1. a\n2. b\n3.');
      const v3 = g3();
      let li3Pos = -1;
      v3.state.doc.firstChild!.forEach((_li, off, idx) => {
        if (idx === 2) li3Pos = 1 + off + 2;
      });
      setCaret(v3, li3Pos);
      c3.execCommand('inline_code');
      v3.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      v3.dispatch(v3.state.tr.insertText('dm', li3Pos, li3Pos).setMeta('composition', 5));
      v3.dispatch(v3.state.tr.delete(li3Pos, li3Pos + 2).ensureMarks([]).setMeta('composition', 5));
      v3.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await ime3.waitForSettled();
      expect(v3.state.storedMarks?.map((m) => m.type.name)).toEqual(['inlineCode']);
    });

    it('W4: <500ms paired-delimiter IME isolates Undo from raw delimiters, ignores non-history trs, and handles 0ms 2nd word', async () => {
      // 1. Fast `<500ms` manual `**` -> `*|*` -> non-history tr -> real composition tr -> Undo restores `**`
      const { controller, imeGuard, getView } = await mountEditor('');
      const view = getView();
      typeText(view, '**');
      setCaret(view, 2); // *|*
      view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      // Non-history composition transaction with a real ReplaceAroundStep (`docChanged: true`)
      // must NOT consume pendingPairedHistorySplit.
      const nonHistoryTr = view.state.tr
        .setNodeMarkup(0, undefined, view.state.doc.firstChild!.attrs)
        .setMeta('addToHistory', false)
        .setMeta('composition', 10);
      expect(nonHistoryTr.docChanged).toBe(true);
      view.dispatch(nonHistoryTr);
      view.dispatch(view.state.tr.insertText('中', 2, 2).setMeta('composition', 10));
      view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imeGuard.waitForSettled();
      expect(view.state.doc.firstChild!.firstChild!.text).toBe('中');
      expect(view.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['emphasis']);

      controller.execCommand('undo');
      expect(view.state.doc.firstChild!.textContent).toBe('**');
      expect(view.state.doc.firstChild!.firstChild!.marks.length).toBe(0);

      // 2. 0ms 2nd IME word inside `*|*` (`中` then `国` before settle) converts to `<em>中国</em>` and single Undo restores `**`
      setCaret(view, 2);
      view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      view.dispatch(view.state.tr.insertText('中', 2, 2).setMeta('composition', 11));
      view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      view.dispatch(view.state.tr.insertText('国', 3, 3).setMeta('composition', 12));
      view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imeGuard.waitForSettled();
      expect(view.state.doc.firstChild!.firstChild!.text).toBe('中国');
      expect(view.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['emphasis']);
      controller.execCommand('undo');
      expect(view.state.doc.firstChild!.textContent).toBe('**');
    });

    it('W5: typing `#` inside block-start inlineCode of a heading inserts literal `#` instead of bumping heading level', async () => {
      const { getView } = await mountEditor('## `abc`');
      const view = getView();
      setCaret(view, findTextPos(view, 'abc', 1)); // ## `a|bc`
      expect(dispatchKey(view, 'ArrowLeft')).toBe(true); // stops inside ## `|abc`
      expect(view.state.storedMarks?.some((m) => m.type.name === 'inlineCode')).toBe(true);

      // Typing `#` inside inlineCode inserts literal `#` into code, keeping level 2
      typeText(view, '#');
      expect(view.state.doc.firstChild!.type.name).toBe('heading');
      expect(view.state.doc.firstChild!.attrs.level).toBe(2);
      expect(view.state.doc.firstChild!.firstChild!.text).toBe('#abc');
      expect(view.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual([
        'inlineCode',
      ]);

      // Stepping out left (`## |`#abc``) and typing `#` bumps heading level to 3
      setCaret(view, findTextPos(view, '#abc', 0));
      expect(view.state.storedMarks).toBeNull();
      typeText(view, '#');
      expect(view.state.doc.firstChild!.type.name).toBe('heading');
      expect(view.state.doc.firstChild!.attrs.level).toBe(3);
    });

    it('R1: execCommand(h1..h6) skips mutation and focus steal when CM6 codeblock or language input is focused', async () => {
      const { controller, host, getView } = await mountEditor('## intro\n\n```ts\nconst a = 1;\n```');
      const view = getView();
      setCaret(view, findTextPos(view, 'intro', 2));

      const cmContent = host.querySelector('.typeveil-codeblock .cm-content') as HTMLElement;
      const langInput = host.querySelector('.typeveil-codeblock-lang') as HTMLInputElement;
      expect(cmContent).toBeTruthy();
      expect(langInput).toBeTruthy();

      // 1. Focus inside CM6 content -> h1..h6 must not touch stale outer heading or steal focus
      cmContent.focus();
      expect(document.activeElement).toBe(cmContent);
      for (const cmd of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const) {
        controller.execCommand(cmd);
      }
      expect(view.state.doc.child(0).type.name).toBe('heading');
      expect(view.state.doc.child(0).attrs.level).toBe(2);
      expect(view.state.doc.child(1).type.name).toBe('code_block');
      expect(document.activeElement).toBe(cmContent);

      // 2. Focus inside codeblock language input -> same protection
      langInput.focus();
      expect(document.activeElement).toBe(langInput);
      controller.execCommand('h2');
      expect(view.state.doc.child(0).type.name).toBe('heading');
      expect(view.state.doc.child(0).attrs.level).toBe(2);
      expect(document.activeElement).toBe(langInput);

      // 3. Focus back on PM -> h2 toggles heading to paragraph normally
      view.dom.focus();
      controller.execCommand('h2');
      expect(view.state.doc.child(0).type.name).toBe('paragraph');
    });

    it('R2: abandoned composition cleans up across focusout/CM6/contextmenu/keydown while preserving 5ms blur tail commit and modifier keys', async () => {
      // 1a. focusout without compositionend -> immediate 0ms plain edit stays unmarked
      const { getView: getBlurPlainView } = await mountEditor('`abc`');
      const vBlurPlain = getBlurPlainView();
      setCaret(vBlurPlain, findTextPos(vBlurPlain, 'abc', 3));
      expect(dispatchKey(vBlurPlain, 'ArrowLeft')).toBe(true);
      const blurStartPos = vBlurPlain.state.selection.from;
      vBlurPlain.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vBlurPlain.dispatch(
        vBlurPlain.state.tr.insertText('dm', blurStartPos, blurStartPos).setMeta('composition', 19),
      );
      expect(vBlurPlain.state.storedMarks).toBeNull();
      vBlurPlain.dom.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      const p0End = 1 + vBlurPlain.state.doc.child(0).content.size;
      vBlurPlain.dispatch(vBlurPlain.state.tr.insertText(' plain', p0End, p0End));
      expect(vBlurPlain.state.doc.child(0).lastChild!.text).toBe(' plain');
      expect(vBlurPlain.state.doc.child(0).lastChild!.marks.length).toBe(0);

      // 1b. Active composition (NOT pre-cleared) -> direct CM6 focus + CM6 IME clears PM activeComp
      const { host, getView } = await mountEditor('`abc`\n\n```ts\nconst x = 1;\n```');
      const view = getView();
      setCaret(view, findTextPos(view, 'abc', 3));
      expect(dispatchKey(view, 'ArrowLeft')).toBe(true);
      const startPos = view.state.selection.from;
      view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      view.dispatch(view.state.tr.insertText('dm', startPos, startPos).setMeta('composition', 19));
      expect(view.state.storedMarks).toBeNull();

      const cmContent = host.querySelector('.typeveil-codeblock .cm-content') as HTMLElement;
      cmContent.focus();
      cmContent.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      let codeStart = -1;
      view.state.doc.descendants((node, pos) => {
        if (codeStart < 0 && node.type.name === 'code_block') codeStart = pos + 1;
      });
      view.dispatch(view.state.tr.insertText('//中', codeStart, codeStart));
      cmContent.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));

      // Return to PM and probe with a positive-ID unmarked tr: activeComp must already be cleared!
      view.dom.focus();
      const probePos = 1 + view.state.doc.child(0).content.size;
      view.dispatch(view.state.tr.insertText('P', probePos, probePos).setMeta('composition', 19));
      expect(view.state.doc.child(0).lastChild!.text).toBe('P');
      expect(view.state.doc.child(0).lastChild!.marks.length).toBe(0);

      // 2. focusout + real 8ms delayed native commit carrying raw composition meta still gets inlineCode
      const { controller: cBlur, imeGuard: imeBlur, getView: gBlur } = await mountEditor('1. a\n2. b\n3.');
      const vBlur = gBlur();
      let li3Pos = -1;
      vBlur.state.doc.firstChild!.forEach((_li, off, idx) => {
        if (idx === 2) li3Pos = 1 + off + 2;
      });
      setCaret(vBlur, li3Pos);
      cBlur.execCommand('inline_code');
      vBlur.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vBlur.dispatch(vBlur.state.tr.insertText('dm', li3Pos, li3Pos).setMeta('composition', 20));
      vBlur.dom.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 8));
      vBlur.dispatch(
        vBlur.state.tr
          .delete(li3Pos, li3Pos + 2)
          .ensureMarks([])
          .setMeta('composition', 20),
      );
      vBlur.dispatch(vBlur.state.tr.insertText('代码', li3Pos, li3Pos).setMeta('composition', 20));
      vBlur.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imeBlur.waitForSettled();
      const blurLi3 = vBlur.state.doc.firstChild!.child(2).firstChild!;
      expect(blurLi3.textContent).toBe('代码');
      expect(blurLi3.firstChild!.marks.map((m) => m.type.name)).toEqual(['inlineCode']);

      // 3a. Pure modifier key (Shift) after storedMarks === null keeps activeComp alive
      const { imeGuard: imeMod, getView: gMod } = await mountEditor('`abc`');
      const vMod = gMod();
      setCaret(vMod, findTextPos(vMod, 'abc', 3));
      expect(dispatchKey(vMod, 'ArrowLeft')).toBe(true);
      const posMod = vMod.state.selection.from;
      vMod.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vMod.dispatch(vMod.state.tr.insertText('m', posMod, posMod).setMeta('composition', 21));
      expect(vMod.state.storedMarks).toBeNull();
      vMod.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
      vMod.dispatch(
        vMod.state.tr
          .replaceWith(posMod, posMod + 1, vMod.state.schema.text('码'))
          .setMeta('composition', 21),
      );
      vMod.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imeMod.waitForSettled();
      expect(vMod.state.doc.firstChild!.firstChild!.text).toBe('abc码');
      expect(vMod.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['inlineCode']);
      expect(vMod.state.storedMarks?.map((m) => m.type.name)).toEqual(['inlineCode']);

      // 3b. contextmenu truly clears activeComp (verified via positive-ID unmarked probe)
      const { getView: gCtx } = await mountEditor('`abc`');
      const vCtx = gCtx();
      setCaret(vCtx, findTextPos(vCtx, 'abc', 3));
      expect(dispatchKey(vCtx, 'ArrowLeft')).toBe(true);
      const posCtx = vCtx.state.selection.from;
      vCtx.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vCtx.dispatch(vCtx.state.tr.insertText('m', posCtx, posCtx).setMeta('composition', 22));
      expect(vCtx.state.storedMarks).toBeNull();
      vCtx.dom.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      vCtx.dispatch(
        vCtx.state.tr.insertText('X', posCtx + 1, posCtx + 1).setMeta('composition', 22),
      );
      expect(vCtx.state.doc.firstChild!.lastChild!.text).toBe('X');
      expect(vCtx.state.doc.firstChild!.lastChild!.marks.length).toBe(0);

      // 3c. Non-composing keydown (`key: 'a'`) truly clears activeComp (verified via positive-ID probe)
      const { getView: gKey } = await mountEditor('`abc`');
      const vKey = gKey();
      setCaret(vKey, findTextPos(vKey, 'abc', 3));
      expect(dispatchKey(vKey, 'ArrowLeft')).toBe(true);
      const posKey = vKey.state.selection.from;
      vKey.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vKey.dispatch(vKey.state.tr.insertText('m', posKey, posKey).setMeta('composition', 23));
      expect(vKey.state.storedMarks).toBeNull();
      vKey.dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
      vKey.dispatch(
        vKey.state.tr.insertText('Y', posKey + 1, posKey + 1).setMeta('composition', 23),
      );
      expect(vKey.state.doc.firstChild!.lastChild!.text).toBe('Y');
      expect(vKey.state.doc.firstChild!.lastChild!.marks.length).toBe(0);

      // 4 (G2). focusout without compositionend expires after 50ms fallback via compositionstart's single settlement callback
      const { getView: gExp } = await mountEditor('`abc`');
      const vExp = gExp();
      setCaret(vExp, findTextPos(vExp, 'abc', 3));
      expect(dispatchKey(vExp, 'ArrowLeft')).toBe(true);
      const posExp = vExp.state.selection.from;
      vExp.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vExp.dispatch(vExp.state.tr.insertText('m', posExp, posExp).setMeta('composition', 24));
      vExp.dom.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 75));
      vExp.dispatch(
        vExp.state.tr.insertText('Z', posExp + 1, posExp + 1).setMeta('composition', 24),
      );
      expect(vExp.state.doc.firstChild!.lastChild!.text).toBe('Z');
      expect(vExp.state.doc.firstChild!.lastChild!.marks.length).toBe(0);
    });

    it('R3: PM early clearComposition (ensureMarks) isolates cross-paragraph stale compositionID Undo and keeps >500ms lost-ID tail commit in same group', async () => {
      // 1. Left edge of `abc`: delete + ensureMarks([inlineCode]) clears view.composing early,
      //    705ms later commit WITHOUT composition meta stays in group 1 (undoDepth = base + 1),
      //    then >600ms paragraph 2 IME reusing stale PM composition ID `1` gets group 2 (undoDepth = base + 2).
      const { controller, imeGuard, getView } = await mountEditor('`abc`\n\nsecond');
      const view = getView();
      setCaret(view, findTextPos(view, 'abc', 1));
      expect(dispatchKey(view, 'ArrowLeft')).toBe(true); // `|abc`
      const baseDepth = undoDepth(view.state);
      const inlineCodeMark = view.state.schema.marks.inlineCode.create();
      let mockNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => mockNow);
      try {
        view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        expect(view.composing).toBe(true);
        view.dispatch(view.state.tr.insertText('dm', 1, 1).setMeta('composition', 1));
        view.dispatch(
          view.state.tr.delete(1, 3).ensureMarks([inlineCodeMark]).setMeta('composition', 1),
        );
        // PM updateStateInner cleared view.composing early!
        expect(view.composing).toBe(false);
        expect(undoDepth(view.state)).toBe(baseDepth + 1);

        // 705ms later, final commit lands WITHOUT composition meta -> backfilled into Word 1 group
        mockNow += 705;
        view.dispatch(view.state.tr.insertText('代码', 1, 1));
        view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        await imeGuard.waitForSettled();
        expect(view.state.doc.child(0).firstChild!.text).toBe('代码abc');
        expect(view.state.doc.child(0).firstChild!.marks.map((m) => m.type.name)).toEqual(['inlineCode']);
        expect(undoDepth(view.state)).toBe(baseDepth + 1);

        // 705ms later in paragraph 2, PM reuses stale composition ID `1`!
        mockNow += 705;
        const p2End = findTextPos(view, 'second', 6);
        setCaret(view, p2End);
        view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        view.dispatch(view.state.tr.insertText('国', p2End, p2End).setMeta('composition', 1));
        view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        await imeGuard.waitForSettled();
      } finally {
        nowSpy.mockRestore();
      }
      expect(view.state.doc.child(1).textContent).toBe('second国');
      expect(undoDepth(view.state)).toBe(baseDepth + 2);

      // 1st Undo removes ONLY '国'; 2nd Undo removes '代码' in one step with ZERO leftover empty Undo
      controller.execCommand('undo');
      expect(view.state.doc.child(1).textContent).toBe('second');
      expect(view.state.doc.child(0).textContent).toBe('代码abc');
      expect(undoDepth(view.state)).toBe(baseDepth + 1);
      controller.execCommand('undo');
      expect(view.state.doc.child(0).textContent).toBe('abc');
      expect(undoDepth(view.state)).toBe(baseDepth);

      // 2. M7 pending strong + ensureMarks([strong]) -> bold preserved & cross-paragraph stale ID isolated
      const { controller: cBold, imeGuard: imeBold, getView: gBold } = await mountEditor(
        '1. a\n2. b\n3.\n\nsecond',
      );
      const vBold = gBold();
      let li3Pos = -1;
      vBold.state.doc.firstChild!.forEach((_li, off, idx) => {
        if (idx === 2) li3Pos = 1 + off + 2;
      });
      setCaret(vBold, li3Pos);
      cBold.execCommand('bold');
      const boldBaseDepth = undoDepth(vBold.state);
      const strongMark = vBold.state.schema.marks.strong.create();
      let boldNow = Date.now();
      const boldSpy = vi.spyOn(Date, 'now').mockImplementation(() => boldNow);
      try {
        vBold.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        vBold.dispatch(vBold.state.tr.insertText('con', li3Pos, li3Pos).setMeta('composition', 1));
        vBold.dispatch(
          vBold.state.tr
            .delete(li3Pos, li3Pos + 3)
            .ensureMarks([strongMark])
            .setMeta('composition', 1),
        );
        expect(vBold.composing).toBe(false);
        boldNow += 705;
        vBold.dispatch(vBold.state.tr.insertText('内容', li3Pos, li3Pos));
        vBold.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        await imeBold.waitForSettled();
        expect(undoDepth(vBold.state)).toBe(boldBaseDepth + 1);

        boldNow += 705;
        const p2BoldEnd = findTextPos(vBold, 'second', 6);
        setCaret(vBold, p2BoldEnd);
        vBold.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        vBold.dispatch(vBold.state.tr.insertText('国', p2BoldEnd, p2BoldEnd).setMeta('composition', 1));
        vBold.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        await imeBold.waitForSettled();
      } finally {
        boldSpy.mockRestore();
      }
      expect(undoDepth(vBold.state)).toBe(boldBaseDepth + 2);
      cBold.execCommand('undo');
      expect(vBold.state.doc.child(1).textContent).toBe('second');
      const li3Para = vBold.state.doc.child(0).child(2).firstChild!;
      expect(li3Para.textContent).toBe('内容');
      expect(li3Para.firstChild!.marks.map((m) => m.type.name)).toEqual(['strong']);
      expect(undoDepth(vBold.state)).toBe(boldBaseDepth + 1);
      cBold.execCommand('undo');
      expect(vBold.state.doc.child(0).child(2).firstChild!.textContent).toBe('');
      expect(undoDepth(vBold.state)).toBe(boldBaseDepth);
    });

    it('R4: heading line-start pending inlineCode after IME delete keeps `#` and 1200ms space literal, while ArrowRight exit stays plain', async () => {
      // Mirrors prosemirror-view readDOMChange: handleTextInput -> deflt() carrying composition meta
      const runImeTextInput = (v: EditorView, pos: number, ch: string, compId: number) => {
        const deflt = () => v.state.tr.insertText(ch, pos, pos).setMeta('composition', compId);
        let handled = false;
        v.someProp('handleTextInput', (fn) => {
          if (fn(v, pos, pos, ch, deflt)) {
            handled = true;
            return true;
          }
          return false;
        });
        if (!handled) {
          v.dispatch(deflt());
        }
      };

      // 1. Heading line-start pending inlineCode -> IME delete (`storedMarks === null`) -> commit `#`
      const { controller, imeGuard, getView } = await mountEditor('## Title');
      const view = getView();
      setCaret(view, 1);
      controller.execCommand('inline_code');
      view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      view.dispatch(view.state.tr.insertText('jh', 1, 1).setMeta('composition', 30));
      view.dispatch(view.state.tr.delete(1, 3).ensureMarks([]).setMeta('composition', 30));
      expect(view.state.storedMarks).toBeNull();
      runImeTextInput(view, 1, '#', 30);
      view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imeGuard.waitForSettled();
      expect(view.state.doc.firstChild!.type.name).toBe('heading');
      expect(view.state.doc.firstChild!.attrs.level).toBe(2);
      expect(view.state.doc.firstChild!.firstChild!.text).toBe('#');
      expect(view.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['inlineCode']);

      // 2. Within 1200ms after a plain heading `#` bump, IME delete inside pending inlineCode committing `' '` is not swallowed
      const { controller: cSp, imeGuard: imeSp, getView: gSp } = await mountEditor('## Title');
      const vSp = gSp();
      setCaret(vSp, 1);
      typeText(vSp, '#'); // bumps to level 3 and sets lastHeadingHashBumpAt
      expect(vSp.state.doc.firstChild!.attrs.level).toBe(3);
      cSp.execCommand('inline_code');
      vSp.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vSp.dispatch(vSp.state.tr.insertText('kg', 1, 1).setMeta('composition', 31));
      vSp.dispatch(vSp.state.tr.delete(1, 3).ensureMarks([]).setMeta('composition', 31));
      runImeTextInput(vSp, 1, ' ', 31);
      vSp.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imeSp.waitForSettled();
      expect(vSp.state.doc.firstChild!.firstChild!.text).toBe(' ');
      expect(vSp.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['inlineCode']);

      // 3 (F3). Real ArrowRight exit during unsettled 0ms window (both non-empty & empty-cancel inlineCode)
      const { imeGuard: imeExit, getView: gExit } = await mountEditor('`abc`');
      const vExit = gExit();
      setCaret(vExit, findTextPos(vExit, 'abc', 3));
      expect(dispatchKey(vExit, 'ArrowLeft')).toBe(true);
      const pEnd = vExit.state.selection.from;
      vExit.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vExit.dispatch(vExit.state.tr.insertText('中', pEnd, pEnd).setMeta('composition', 32));
      vExit.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      expect(vExit.state.storedMarks).toBeNull();
      // Real ArrowRight BEFORE waitForSettled exits unsettled inlineCode right edge
      expect(dispatchKey(vExit, 'ArrowRight')).toBe(true);
      expect(vExit.state.selection.from).toBe(pEnd + 1);
      expect(vExit.state.storedMarks).toEqual([]);
      vExit.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vExit.dispatch(vExit.state.tr.insertText('文', pEnd + 1, pEnd + 1).setMeta('composition', 33));
      vExit.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imeExit.waitForSettled();
      expect(vExit.state.doc.firstChild!.child(0).text).toBe('abc中');
      expect(vExit.state.doc.firstChild!.child(0).marks.map((m) => m.type.name)).toEqual(['inlineCode']);
      expect(vExit.state.doc.firstChild!.child(1).text).toBe('文');
      expect(vExit.state.doc.firstChild!.child(1).marks.length).toBe(0);

      // 3b (F3 empty-cancel with storedMarks still [inlineCode]): ArrowRight exits and onSettled does NOT re-arm
      const { controller: cEmpty1, imeGuard: imeEmpty1, getView: gEmpty1 } = await mountEditor(
        '1. a\n2. b\n3.',
      );
      const vEmpty1 = gEmpty1();
      let e1Pos = -1;
      vEmpty1.state.doc.firstChild!.forEach((_li, off, idx) => {
        if (idx === 2) e1Pos = 1 + off + 2;
      });
      setCaret(vEmpty1, e1Pos);
      cEmpty1.execCommand('inline_code');
      vEmpty1.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vEmpty1.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      expect(dispatchKey(vEmpty1, 'ArrowRight')).toBe(true);
      expect(vEmpty1.state.storedMarks).toEqual([]);
      await imeEmpty1.waitForSettled();
      expect(vEmpty1.state.storedMarks).toEqual([]);

      // 3c (F3 empty-cancel with storedMarks === null): ArrowRight exits and onSettled does NOT re-arm
      const { controller: cEmpty2, imeGuard: imeEmpty2, getView: gEmpty2 } = await mountEditor(
        '1. a\n2. b\n3.',
      );
      const vEmpty2 = gEmpty2();
      let e2Pos = -1;
      vEmpty2.state.doc.firstChild!.forEach((_li, off, idx) => {
        if (idx === 2) e2Pos = 1 + off + 2;
      });
      setCaret(vEmpty2, e2Pos);
      cEmpty2.execCommand('inline_code');
      vEmpty2.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vEmpty2.dispatch(vEmpty2.state.tr.insertText('dm', e2Pos, e2Pos).setMeta('composition', 34));
      vEmpty2.dispatch(vEmpty2.state.tr.delete(e2Pos, e2Pos + 2).setMeta('composition', 34));
      expect(vEmpty2.state.storedMarks).toBeNull();
      vEmpty2.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      expect(dispatchKey(vEmpty2, 'ArrowRight')).toBe(true);
      expect(vEmpty2.state.storedMarks).toEqual([]);
      await imeEmpty2.waitForSettled();
      expect(vEmpty2.state.storedMarks).toEqual([]);
    });

    it('R5: paired-delimiter >500ms pause before 0ms 2nd word and early-cleared handoff stay in one Undo group', async () => {
      // 1. `*|*` -> '中' -> 705ms pause -> 0ms compositionend + compositionstart -> '国' -> single Undo restores `**`
      const { controller, imeGuard, getView } = await mountEditor('');
      const view = getView();
      let mockNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => mockNow);
      try {
        typeText(view, '**');
        setCaret(view, 2);
        view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        view.dispatch(view.state.tr.insertText('中', 2, 2).setMeta('composition', 40));
        mockNow += 705;
        view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        view.dispatch(view.state.tr.insertText('国', 3, 3).setMeta('composition', 41));
        view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        await imeGuard.waitForSettled();
      } finally {
        nowSpy.mockRestore();
      }
      expect(view.state.doc.firstChild!.firstChild!.text).toBe('中国');
      expect(view.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['emphasis']);

      controller.execCommand('undo');
      expect(view.state.doc.firstChild!.textContent).toBe('**');
      expect(view.state.doc.firstChild!.firstChild!.marks.length).toBe(0);
      controller.execCommand('undo');
      expect(view.state.doc.firstChild!.textContent).toBe('');
      controller.execCommand('redo');
      controller.execCommand('redo');
      expect(view.state.doc.firstChild!.firstChild!.text).toBe('中国');
      expect(view.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['emphasis']);

      // 2. Delete back to `*|*` triggering pmClearedEarly, then 0ms 2nd compositionstart BEFORE Word 1 flush:
      //    inheritedAnchor takes precedence over freshAnchor (no extra closeHistory) and hands off pmClearedEarly.
      const { controller: c2, imeGuard: ime2, getView: g2 } = await mountEditor('');
      const v2 = g2();
      typeText(v2, '**');
      setCaret(v2, 2);
      const strongMark = v2.state.schema.marks.strong.create();
      v2.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      v2.dispatch(v2.state.tr.insertText('zh', 2, 2).setMeta('composition', 42));
      v2.dispatch(v2.state.tr.delete(2, 4).ensureMarks([strongMark]).setMeta('composition', 42));
      expect(v2.composing).toBe(false);
      v2.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      // 0ms 2nd compositionstart arrives while doc is still `*|*` and Word 1's lost-ID commit hasn't flushed yet
      v2.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      v2.dispatch(v2.state.tr.setStoredMarks(null).insertText('中', 2, 2)); // lost-ID Word 1 flush!
      v2.dispatch(v2.state.tr.insertText('国', 3, 3).setMeta('composition', 43));
      v2.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await ime2.waitForSettled();

      expect(v2.state.doc.firstChild!.firstChild!.text).toBe('中国');
      expect(v2.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['emphasis']);
      c2.execCommand('undo');
      expect(v2.state.doc.firstChild!.textContent).toBe('**');
      c2.execCommand('undo');
      expect(v2.state.doc.firstChild!.textContent).toBe('');
    });

    it('F1: 0ms contiguous handoff decouples earlyTailHistoryId & compFrom from !directlyInCode without leaking across exits or paragraphs', async () => {
      // F1-A: `|abc` -> dm -> delete+ensureMarks([inlineCode]) (storedMarks non-null, directlyInCode=true)
      //       -> +705ms -> 0ms end->start -> late lost-ID Word 1 flush '中' -> Word 2 '国' -> zero empty Undo!
      const { controller, imeGuard, getView } = await mountEditor('`abc`');
      const view = getView();
      setCaret(view, findTextPos(view, 'abc', 1));
      expect(dispatchKey(view, 'ArrowLeft')).toBe(true); // `|abc`
      const baseDepth = undoDepth(view.state);
      const inlineCodeMark = view.state.schema.marks.inlineCode.create();
      let mockNow = Date.now();
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => mockNow);
      try {
        view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        view.dispatch(view.state.tr.insertText('dm', 1, 1).setMeta('composition', 50));
        view.dispatch(
          view.state.tr.delete(1, 3).ensureMarks([inlineCodeMark]).setMeta('composition', 50),
        );
        expect(view.composing).toBe(false);
        expect(view.state.storedMarks?.map((m) => m.type.name)).toEqual(['inlineCode']);

        mockNow += 705;
        view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        // Late lost-ID unmarked Word 1 flush arrives right after Word 2 started
        view.dispatch(view.state.tr.setStoredMarks(null).insertText('中', 1, 1));
        expect(undoDepth(view.state)).toBe(baseDepth + 1);
        // Word 2 arrives immediately adjacent (<500ms) -> stays in 1 group; single Undo restores 'abc' & depth = base
        view.dispatch(view.state.tr.insertText('国', 2, 2).setMeta('composition', 51));
        view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        await imeGuard.waitForSettled();
      } finally {
        nowSpy.mockRestore();
      }
      expect(view.state.doc.firstChild!.firstChild!.text).toBe('中国abc');
      expect(view.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['inlineCode']);
      expect(undoDepth(view.state)).toBe(baseDepth + 1);
      controller.execCommand('undo');
      expect(view.state.doc.firstChild!.textContent).toBe('abc');
      expect(undoDepth(view.state)).toBe(baseDepth);

      // F1-A2: +705ms AGAIN between late Word 1 flush and Word 2 -> 2 clean independent Undo steps, depth -> base
      const { controller: cSplit, imeGuard: imeSplit, getView: gSplit } = await mountEditor('`abc`');
      const vSplit = gSplit();
      setCaret(vSplit, findTextPos(vSplit, 'abc', 1));
      expect(dispatchKey(vSplit, 'ArrowLeft')).toBe(true);
      const splitBase = undoDepth(vSplit.state);
      const codeMark2 = vSplit.state.schema.marks.inlineCode.create();
      let splitNow = Date.now();
      const splitSpy = vi.spyOn(Date, 'now').mockImplementation(() => splitNow);
      try {
        vSplit.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        vSplit.dispatch(vSplit.state.tr.insertText('dm', 1, 1).setMeta('composition', 52));
        vSplit.dispatch(
          vSplit.state.tr.delete(1, 3).ensureMarks([codeMark2]).setMeta('composition', 52),
        );
        splitNow += 705;
        vSplit.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        vSplit.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        vSplit.dispatch(vSplit.state.tr.setStoredMarks(null).insertText('中', 1, 1));
        expect(undoDepth(vSplit.state)).toBe(splitBase + 1);
        splitNow += 705;
        vSplit.dispatch(vSplit.state.tr.insertText('国', 2, 2).setMeta('composition', 53));
        vSplit.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
        await imeSplit.waitForSettled();
      } finally {
        splitSpy.mockRestore();
      }
      expect(undoDepth(vSplit.state)).toBe(splitBase + 2);
      cSplit.execCommand('undo');
      expect(vSplit.state.doc.firstChild!.textContent).toBe('中abc');
      expect(undoDepth(vSplit.state)).toBe(splitBase + 1);
      cSplit.execCommand('undo');
      expect(vSplit.state.doc.firstChild!.textContent).toBe('abc');
      expect(undoDepth(vSplit.state)).toBe(splitBase);

      // F1-B: Inside `a|bc` (`directlyInCode === true`), 0ms handoff preserves compFrom across delayed unmarked replacement
      const { imeGuard: imeMid, getView: gMid } = await mountEditor('`abc`');
      const vMid = gMid();
      setCaret(vMid, findTextPos(vMid, 'abc', 1)); // a|bc
      vMid.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vMid.dispatch(vMid.state.tr.insertText('zh', 2, 2).setMeta('composition', 54));
      vMid.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      vMid.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vMid.dispatch(
        vMid.state.tr
          .replaceWith(2, 4, vMid.state.schema.text('中'))
          .setMeta('composition', 55),
      );
      vMid.dispatch(
        vMid.state.tr
          .replaceWith(3, 3, vMid.state.schema.text('国'))
          .setMeta('composition', 55),
      );
      vMid.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imeMid.waitForSettled();
      expect(vMid.state.doc.firstChild!.firstChild!.text).toBe('a中国bc');
      expect(vMid.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['inlineCode']);

      // F1-C: Negative control — moving caret to another paragraph before 0ms start never inherits earlyTailHistoryId
      const { imeGuard: imeNeg, getView: gNeg } = await mountEditor('`abc`\n\nsecond');
      const vNeg = gNeg();
      setCaret(vNeg, findTextPos(vNeg, 'abc', 1));
      expect(dispatchKey(vNeg, 'ArrowLeft')).toBe(true);
      const negCodeMark = vNeg.state.schema.marks.inlineCode.create();
      vNeg.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vNeg.dispatch(vNeg.state.tr.insertText('dm', 1, 1).setMeta('composition', 56));
      vNeg.dispatch(
        vNeg.state.tr.delete(1, 3).ensureMarks([negCodeMark]).setMeta('composition', 56),
      );
      vNeg.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      const p2NegEnd = findTextPos(vNeg, 'second', 6);
      setCaret(vNeg, p2NegEnd);
      vNeg.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      // Unmarked plain insert in paragraph 2 without composition meta must NOT inherit Word 1's inlineCode
      vNeg.dispatch(vNeg.state.tr.insertText('X', p2NegEnd, p2NegEnd));
      vNeg.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imeNeg.waitForSettled();
      expect(vNeg.state.doc.child(1).textContent).toBe('secondX');
      expect(vNeg.state.doc.child(1).firstChild!.marks.length).toBe(0);
    });

    it('F2: M7 ghost-mark cleanup and EOL pointer restore use isOuterImeComposing after contextmenu/keydown abort', async () => {
      // 1. M7: After contextmenu or non-composing keydown clears activeComp (while global imeGuard stays true),
      //    deleting last char of `**a**` cleans up ghost [strong] so subsequent typing is plain.
      for (const abortEvt of [
        () => new MouseEvent('contextmenu', { bubbles: true }),
        () => new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
      ]) {
        const { imeGuard, getView } = await mountEditor('**a**');
        const view = getView();
        setCaret(view, findTextPos(view, 'a', 1));
        view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        view.dom.dispatchEvent(abortEvt());
        expect(imeGuard.isComposing).toBe(true);

        const strongMark = view.state.schema.marks.strong.create();
        view.dispatch(view.state.tr.delete(1, 2).ensureMarks([strongMark]));
        expect(view.state.storedMarks).toEqual([]);
        typeText(view, 'x');
        expect(view.state.doc.firstChild!.firstChild!.text).toBe('x');
        expect(view.state.doc.firstChild!.firstChild!.marks.length).toBe(0);
      }

      // 2. EOL pointer preserve: after contextmenu aborts composition, same-pos pointer click still restores pending bold
      const { controller, imeGuard, getView } = await mountEditor('1. a\n2. b\n3.');
      const view = getView();
      let li3Pos = -1;
      view.state.doc.firstChild!.forEach((_li, off, idx) => {
        if (idx === 2) li3Pos = 1 + off + 2;
      });
      setCaret(view, li3Pos);
      controller.execCommand('bold');
      view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      view.dom.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      expect(imeGuard.isComposing).toBe(true);
      view.dispatch(
        view.state.tr
          .setSelection(TextSelection.create(view.state.doc, li3Pos))
          .setMeta('pointer', true),
      );
      expect(view.state.storedMarks?.map((m) => m.type.name)).toEqual(['strong']);
    });

    it('G1: blurred 5ms native composition commit protects heading `#`/space and `**|**` P0-2 while plain blurred input keeps default rules', async () => {
      const runImeTextInput = (v: EditorView, pos: number, ch: string, compId: number) => {
        const deflt = () => v.state.tr.insertText(ch, pos, pos).setMeta('composition', compId);
        let handled = false;
        v.someProp('handleTextInput', (fn) => {
          if (fn(v, pos, pos, ch, deflt)) {
            handled = true;
            return true;
          }
          return false;
        });
        if (!handled) {
          v.dispatch(deflt());
        }
      };

      // 1. Heading line-start pending inlineCode -> delete -> focusout -> 8ms later commit `#` with positive meta
      const { controller: cH, imeGuard: imeH, getView: gH } = await mountEditor('## Title');
      const vH = gH();
      setCaret(vH, 1);
      cH.execCommand('inline_code');
      vH.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vH.dispatch(vH.state.tr.insertText('jh', 1, 1).setMeta('composition', 60));
      vH.dispatch(vH.state.tr.delete(1, 3).ensureMarks([]).setMeta('composition', 60));
      vH.dom.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 8));
      runImeTextInput(vH, 1, '#', 60);
      vH.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imeH.waitForSettled();
      expect(vH.state.doc.firstChild!.attrs.level).toBe(2);
      expect(vH.state.doc.firstChild!.firstChild!.text).toBe('#');
      expect(vH.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['inlineCode']);

      // 2. Pre-bumped heading (level 3, 1200ms space window active) -> pending inlineCode -> delete -> focusout -> 8ms space commit
      const { controller: cSp, imeGuard: imeSp, getView: gSp } = await mountEditor('## Title');
      const vSp = gSp();
      setCaret(vSp, 1);
      typeText(vSp, '#'); // bumps to level 3, activates 1200ms space swallow window
      expect(vSp.state.doc.firstChild!.attrs.level).toBe(3);
      cSp.execCommand('inline_code');
      vSp.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vSp.dispatch(vSp.state.tr.insertText('kg', 1, 1).setMeta('composition', 61));
      vSp.dispatch(vSp.state.tr.delete(1, 3).ensureMarks([]).setMeta('composition', 61));
      vSp.dom.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 8));
      runImeTextInput(vSp, 1, ' ', 61);
      vSp.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imeSp.waitForSettled();
      expect(vSp.state.doc.firstChild!.attrs.level).toBe(3);
      expect(vSp.state.doc.firstChild!.firstChild!.text).toBe(' ');
      expect(vSp.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['inlineCode']);

      // 3. Plain blurred `#` (NO composition meta) still bumps heading level normally
      const { controller: cPlain, getView: gPlain } = await mountEditor('## Title');
      const vPlain = gPlain();
      setCaret(vPlain, 1);
      cPlain.execCommand('inline_code');
      vPlain.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vPlain.dispatch(vPlain.state.tr.insertText('jh', 1, 1).setMeta('composition', 62));
      vPlain.dispatch(vPlain.state.tr.delete(1, 3).ensureMarks([]).setMeta('composition', 62));
      vPlain.dom.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      typeText(vPlain, '#');
      expect(vPlain.state.doc.firstChild!.attrs.level).toBe(3);

      // 4. `**|**` P0-2 guard: blurred 8ms delayed commit with view.composing === false & positive deflt() meta
      //    does NOT prematurely run non-IME P0-2 rewrite; settles cleanly to `<strong>中</strong>` with single Undo to `****`.
      const { controller: cPair, imeGuard: imePair, getView: gPair } = await mountEditor('');
      const vPair = gPair();
      typeText(vPair, '****');
      setCaret(vPair, 3); // **|**
      const strongMark = vPair.state.schema.marks.strong.create();
      vPair.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      vPair.dispatch(vPair.state.tr.insertText('zh', 3, 3).setMeta('composition', 63));
      vPair.dispatch(vPair.state.tr.delete(3, 5).ensureMarks([strongMark]).setMeta('composition', 63));
      expect(vPair.composing).toBe(false);
      vPair.dom.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 8));
      runImeTextInput(vPair, 3, '中', 63);
      // Before compositionend settle, delimiters must still be literal `**中**` (not rewritten by non-IME P0-2!)
      expect(vPair.state.doc.firstChild!.textContent).toBe('**中**');
      vPair.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      await imePair.waitForSettled();
      expect(vPair.state.doc.firstChild!.firstChild!.text).toBe('中');
      expect(vPair.state.doc.firstChild!.firstChild!.marks.map((m) => m.type.name)).toEqual(['strong']);
      cPair.execCommand('undo');
      expect(vPair.state.doc.firstChild!.textContent).toBe('****');
    });
  });
});
