import { editorViewCtx } from '@milkdown/kit/core';
import { NodeSelection, TextSelection } from '@milkdown/kit/prose/state';
import { CellSelection } from '@milkdown/kit/prose/tables';
import { afterEach, describe, expect, it } from 'vitest';
import { ImeAndInputGuard } from '../../src/editor/ime-guard';
import { MilkdownHeadlessController } from '../../src/editor/milkdown-headless';
import { SourceCm6Controller } from '../../src/editor/source-cm6';

function mountHost(): HTMLDivElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  return host;
}

describe('selection-scoped rich HTML copy', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
    document.body.innerHTML = '';
  });

  async function createRich(markdown: string) {
    const host = mountHost();
    const controller = new MilkdownHeadlessController(host, {
      initialMarkdown: markdown,
      imeGuard: new ImeAndInputGuard(),
      getDocToken: () => 'tok-test',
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
    const editor = (controller as unknown as { editor: NonNullable<MilkdownHeadlessController['editor']> }).editor;
    return { controller, editor, host };
  }

  it('copies only the selected slice in rich mode (with bold, link, math, and inlined image) without leaking unselected paragraphs', async () => {
    const md = [
      'PRIVATE_HEADER_SECRET',
      '',
      '公开 **加粗** 与 [官网](https://example.com) 及 $E=mc^2$ 和 ![图](./assets/pic.png)',
      '',
      'PRIVATE_FOOTER_SECRET',
    ].join('\n');

    const { controller, editor } = await createRich(md);

    // Select only the middle paragraph
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const secondBlock = view.state.doc.child(1);
      const from = view.state.doc.child(0).nodeSize + 1;
      const to = from + secondBlock.content.size;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
    });

    const resolvedCalls: string[][] = [];
    const payload = await controller.buildRichCopyPayload(async (relPaths) => {
      resolvedCalls.push(relPaths);
      return { './assets/pic.png': 'data:image/png;base64,AAAA' };
    });

    expect(payload.isSelection).toBe(true);
    expect(resolvedCalls).toEqual([['./assets/pic.png']]);
    expect(payload.html).toContain('<strong>加粗</strong>');
    expect(payload.html).toContain('href="https://example.com"');
    expect(payload.html).toContain('<math');
    expect(payload.html).toContain('src="data:image/png;base64,AAAA"');
    expect(payload.html).not.toContain('PRIVATE_HEADER_SECRET');
    expect(payload.html).not.toContain('PRIVATE_FOOTER_SECRET');

    expect(payload.plainText).toContain('**加粗**');
    expect(payload.plainText).toContain('[官网](https://example.com)');
    expect(payload.plainText).not.toContain('PRIVATE_HEADER_SECRET');
    expect(payload.plainText).not.toContain('PRIVATE_FOOTER_SECRET');
  });

  it('handles inline atom NodeSelection (image) and block selections (codeblock + sanitized HTML) cleanly', async () => {
    const md = [
      'UNSELECTED_TOP',
      '',
      '![logo](./assets/logo.png)',
      '',
      '```ts',
      'const answer = 42;',
      '```',
      '',
      '<table><tbody><tr><td>cell-ok</td></tr></tbody></table>',
      '',
      'UNSELECTED_BOTTOM',
    ].join('\n');

    const { controller, editor } = await createRich(md);

    // 1. NodeSelection on the inline image node inside paragraph 2
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      let imagePos = -1;
      view.state.doc.descendants((node, pos) => {
        if (imagePos < 0 && node.type.name === 'image') {
          imagePos = pos;
        }
      });
      expect(imagePos).toBeGreaterThan(0);
      view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, imagePos)));
    });

    const imgPayload = await controller.buildRichCopyPayload(async () => ({
      './assets/logo.png': 'data:image/png;base64,BBBB',
    }));
    expect(imgPayload.isSelection).toBe(true);
    expect(imgPayload.html).toContain('src="data:image/png;base64,BBBB"');
    expect(imgPayload.html).not.toContain('UNSELECTED_TOP');
    expect(imgPayload.plainText).toContain('![logo](./assets/logo.png)');

    // 2. Multi-block selection across fenced code block + raw HTML table
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const p0Size = view.state.doc.child(0).nodeSize;
      const p1Size = view.state.doc.child(1).nodeSize;
      const codeSize = view.state.doc.child(2).nodeSize;
      const htmlSize = view.state.doc.child(3).nodeSize;
      const from = p0Size + p1Size + 1;
      const to = p0Size + p1Size + codeSize + htmlSize - 1;
      view.dispatch(
        view.state.tr.setSelection(
          TextSelection.between(view.state.doc.resolve(from), view.state.doc.resolve(to)),
        ),
      );
    });

    const blockPayload = await controller.buildRichCopyPayload(async () => ({}));
    expect(blockPayload.isSelection).toBe(true);
    expect(blockPayload.html).toContain('<code class="language-ts">const answer = 42;</code>');
    expect(blockPayload.html).toContain('<td>cell-ok</td>');
    expect(blockPayload.html).not.toContain('UNSELECTED_TOP');
    expect(blockPayload.html).not.toContain('UNSELECTED_BOTTOM');
    expect(blockPayload.plainText).toContain('const answer = 42;');
    expect(blockPayload.plainText).not.toContain('UNSELECTED_TOP');
    expect(blockPayload.plainText).not.toContain('UNSELECTED_BOTTOM');
  });

  it('falls back to full document with isSelection=false when caret is collapsed', async () => {
    const md = '第一段\n\n第二段 **重点**';
    const { controller, editor } = await createRich(md);

    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
    });

    const payload = await controller.buildRichCopyPayload(async () => ({}));
    expect(payload.isSelection).toBe(false);
    expect(payload.html).toContain('第一段');
    expect(payload.html).toContain('<strong>重点</strong>');
    expect(payload.plainText).toBe(md);
  });

  it('extracts multi-line selected Markdown accurately in source mode', () => {
    const host = mountHost();
    const md = 'SECRET_LINE_1\n\n## 选中标题\n\n选中 **正文**\n\nSECRET_LINE_2';
    const source = new SourceCm6Controller(host, {
      initialMarkdown: md,
      anchorLine: 1,
      imeGuard: new ImeAndInputGuard(),
      isTypewriterEnabled: () => false,
      onUserMarkdownChange: () => {},
      onActiveLineChange: () => {},
    });
    cleanups.push(() => {
      source.destroy();
      host.remove();
    });

    expect(source.getSelectedText()).toBe('');

    const start = md.indexOf('## 选中标题');
    const end = md.indexOf('\n\nSECRET_LINE_2');
    const view = (source as unknown as { view: { dispatch: (spec: unknown) => void } }).view;
    view.dispatch({ selection: { anchor: start, head: end } });

    expect(source.getSelectedText()).toBe('## 选中标题\n\n选中 **正文**');
  });

  it('P1-4: wraps partial table CellSelection in <table> and never leaks unselected columns into plainText', async () => {
    const md = '| A | SECRET_COL |\n| --- | --- |\n| 1 | SECRET_VAL |';
    const { controller, editor } = await createRich(md);

    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const cellPositions: number[] = [];
      view.state.doc.descendants((node, pos) => {
        if (node.type.name === 'table_header' || node.type.name === 'table_cell') {
          cellPositions.push(pos);
        }
      });
      // Select column 0 only (header cell A at idx 0, body cell 1 at idx 2)
      const cellSel = CellSelection.create(view.state.doc, cellPositions[0], cellPositions[2]);
      view.dispatch(view.state.tr.setSelection(cellSel));
    });

    const payload = await controller.buildRichCopyPayload(async () => ({}));
    expect(payload.isSelection).toBe(true);
    expect(payload.html).toContain('<table>');
    expect(payload.html).toContain('A');
    expect(payload.html).toContain('1');
    expect(payload.html).not.toContain('SECRET_COL');
    expect(payload.html).not.toContain('SECRET_VAL');
    expect(payload.plainText).toContain('A');
    expect(payload.plainText).toContain('1');
    expect(payload.plainText).not.toContain('SECRET_COL');
    expect(payload.plainText).not.toContain('SECRET_VAL');
  });

  it('P1-4: copies single HTML preview native selection and aborts cross-preview selection without leaking full doc', async () => {
    const md = [
      'TOP_SECRET',
      '',
      '<div>PublicOne</div>',
      '',
      '<div>PublicTwo</div>',
      '',
      'BOTTOM_SECRET',
    ].join('\n');
    const { controller, host, editor } = await createRich(md);
    const previews = Array.from(host.querySelectorAll<HTMLElement>('[data-typeveil-html-preview]'));
    expect(previews.length).toBeGreaterThanOrEqual(2);

    // 1. Single HTML preview native selection
    const firstText = previews[0].firstChild!.firstChild!;
    const range1 = document.createRange();
    range1.setStart(firstText, 0);
    range1.setEnd(firstText, 6); // "Public"
    const domSel = window.getSelection()!;
    domSel.removeAllRanges();
    domSel.addRange(range1);

    const singlePayload = await controller.buildRichCopyPayload(async () => ({}));
    expect(singlePayload.isSelection).toBe(true);
    expect(singlePayload.abortedNotice).toBeUndefined();
    expect(singlePayload.plainText).toBe('Public');
    expect(singlePayload.html).not.toContain('TOP_SECRET');
    expect(singlePayload.html).not.toContain('BOTTOM_SECRET');

    // 2. Cross-preview selection even with stale non-empty ProseMirror selection -> must abort cleanly
    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1, 5)));
    });
    const secondText = previews[1].firstChild!.firstChild!;
    const crossRange = document.createRange();
    crossRange.setStart(firstText, 0);
    crossRange.setEnd(secondText, 6);
    domSel.removeAllRanges();
    domSel.addRange(crossRange);

    const crossPayload = await controller.buildRichCopyPayload(async () => ({}));
    expect(crossPayload.abortedNotice).toBeTruthy();
    expect(crossPayload.html).toBe('');
    expect(crossPayload.plainText).toBe('');
    domSel.removeAllRanges();
  });

  it('P2-5: body-only CellSelection TSV fallback emits empty string instead of <br /> for empty cells', async () => {
    const md = [
      '| H1 | H2 | H3 |',
      '| --- | --- | --- |',
      '|  | B |  |',
      '| C |  | D |',
    ].join('\n');
    const { controller, editor } = await createRich(md);

    editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      const bodyCells: number[] = [];
      view.state.doc.descendants((node, pos) => {
        if (node.type.name === 'table_cell') {
          bodyCells.push(pos);
        }
      });
      // Select all 6 body cells (excluding header row -> triggers TSV fallback)
      const sel = CellSelection.create(view.state.doc, bodyCells[0], bodyCells[bodyCells.length - 1]);
      view.dispatch(view.state.tr.setSelection(sel));
    });

    const payload = await controller.buildRichCopyPayload(async () => ({}));
    expect(payload.isSelection).toBe(true);
    expect(payload.plainText).toBe('\tB\t\nC\t\tD');
    expect(payload.plainText).not.toContain('<br');
  });
});
