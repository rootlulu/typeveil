import { editorViewCtx, type Editor } from '@milkdown/kit/core';
import { linkSchema } from '@milkdown/kit/preset/commonmark';
import { NodeSelection, TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopApi } from '../../src/bridge/tauri-api';
import { ImeAndInputGuard } from '../../src/editor/ime-guard';
import { InlineLinkPopover } from '../../src/editor/link-popover';
import { MilkdownHeadlessController } from '../../src/editor/milkdown-headless';
import {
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
    const controller = new MilkdownHeadlessController(host, {
      initialMarkdown: md,
      imeGuard: new ImeAndInputGuard(),
      getDocToken: () => null,
      isTypewriterEnabled: () => false,
      onUserMarkdownChange: () => {},
      onActiveHeadingChange: () => {},
      onPasteImageFile: () => {},
    });
    await controller.init();
    cleanups.push(async () => {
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

    return { controller, host, getView, getMarkdownRaw };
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

    it('M8: empty-selection inline_code toggles pending widget, continues contiguous typing, and strips from export', async () => {
      const { controller, host, getView } = await mountEditor('');
      const view = getView();
      controller.execCommand('inline_code');

      expect(view.state.storedMarks?.some((m) => m.type.name === 'inlineCode')).toBe(true);
      const pendingEl = host.querySelector('.typeveil-pending-mark');
      expect(pendingEl).not.toBeNull();
      expect(pendingEl?.getAttribute('data-mark-open')).toBe('`');
      expect(pendingEl?.getAttribute('data-mark-close')).toBe('`');

      // Export strips pending mark widgets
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
      const fireMulti = (view: EditorView, text: string) => {
        const { from, to } = view.state.selection;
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
      };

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
});
