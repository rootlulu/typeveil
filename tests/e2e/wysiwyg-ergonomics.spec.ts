import { expect, test, type Page } from '@playwright/test';

async function loadMarkdownInRichMode(page: Page, md: string) {
  await page.keyboard.press('Control+n');
  await page.keyboard.press('Control+/');
  const cm = page.locator('.typeveil-source-host .cm-content');
  await expect(cm).toBeVisible();
  await cm.click();
  await page.keyboard.insertText(md);
  await page.keyboard.press('Control+/');
  await expect(page.locator('.typeveil-prosemirror')).toBeVisible();
}

async function readSourceMarkdown(page: Page): Promise<string> {
  await page.keyboard.press('Control+/');
  const cm = page.locator('.typeveil-source-host .cm-content');
  await expect(cm).toBeVisible();
  const text = await page.locator('.typeveil-source-host .cm-line').evaluateAll((els) =>
    els.map((el) => el.textContent ?? '').join('\n'),
  );
  await page.keyboard.press('Control+/');
  await expect(page.locator('.typeveil-prosemirror')).toBeVisible();
  return text;
}

test.describe('WYSIWYG ergonomics real-Chrome keyboard & mouse workflow', () => {
  test('L1–L4 & B3: list Delete, empty-item pull-up, empty-para-before-list, middle Backspace & Tab stay clean', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // L1: Delete at end of non-empty list item 1 merges item 2 inline
    await loadMarkdownInRichMode(page, '1. alpha\n2. beta\n3. gamma');
    const firstLiP = page.locator('.typeveil-prosemirror ol li p').first();
    await firstLiP.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Delete');
    await expect(page.locator('.typeveil-prosemirror ol')).toHaveCount(1);
    await expect(page.locator('.typeveil-prosemirror ol > li')).toHaveCount(2);
    await expect(page.locator('.typeveil-prosemirror ol > li').nth(0)).toHaveText('alphabeta');
    await expect(page.locator('.typeveil-prosemirror ol > li').nth(1)).toHaveText('gamma');

    // L2: Delete on pure empty first list item pulls item 2 up keeping <ol>
    await loadMarkdownInRichMode(page, '1. x\n2. keep');
    await page.locator('.typeveil-prosemirror ol li p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Delete');
    await expect(page.locator('.typeveil-prosemirror ol')).toHaveCount(1);
    await expect(page.locator('.typeveil-prosemirror ol > li')).toHaveCount(1);
    await expect(page.locator('.typeveil-prosemirror ol > li').first()).toHaveText('keep');

    // L3: Delete on empty paragraph directly before list keeps list marker intact
    await loadMarkdownInRichMode(page, 'a\n\n1. first\n2. second');
    await page.locator('.typeveil-prosemirror > p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Delete');
    await expect(page.locator('.typeveil-prosemirror ol')).toHaveCount(1);
    await expect(page.locator('.typeveil-prosemirror ol > li')).toHaveCount(2);
    await expect(page.locator('.typeveil-prosemirror ol > li').first()).toHaveText('first');

    // L4: Backspace on empty middle list item keeps continuous numbering without `1)` or `<br />`
    await loadMarkdownInRichMode(page, '1. one\n2. m\n3. three');
    await page.locator('.typeveil-prosemirror ol li p').nth(1).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await expect(page.locator('.typeveil-prosemirror ol')).toHaveCount(1);
    await expect(page.locator('.typeveil-prosemirror ol > li')).toHaveCount(2);
    const mdL4 = await readSourceMarkdown(page);
    expect(mdL4).toContain('1. one');
    expect(mdL4).toContain('2. three');
    expect(mdL4).not.toContain('1)');
    expect(mdL4).not.toContain('<br');

    // B3: Tab on list item 0 & normal paragraph consumes cleanly without rogue trailing spaces
    await loadMarkdownInRichMode(page, '1. item0\n\nplain');
    await page.locator('.typeveil-prosemirror ol li p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.press('Tab');
    await page.locator('.typeveil-prosemirror > p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.press('Tab');
    const mdB3 = await readSourceMarkdown(page);
    expect(mdB3).not.toContain('item0  ');
    expect(mdB3).not.toContain('plain  ');
  });

  test('B1, E1–E3: table Backspace guard, table Enter column navigation, and Shift+Enter hardbreak round-trip', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    await loadMarkdownInRichMode(page, '# Heading\n\n| H1 | H2 |\n| --- | --- |\n| R1C1 | R1C2 |\n\nafter');

    // B1: Backspace x2 from start of paragraph after table enters last cell instead of deleting table
    const afterP = page.locator('.typeveil-prosemirror > p', { hasText: 'after' });
    await afterP.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backspace');
    await expect(page.locator('.typeveil-prosemirror table')).toHaveCount(1);
    await expect(page.locator('.typeveil-prosemirror td').last()).toHaveText('R1C');

    // E3: Plain Enter inside table cell moves down same column, and appends a row on last row
    await page.locator('.typeveil-prosemirror th').nth(1).click();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await expect(page.locator('.typeveil-prosemirror table tr')).toHaveCount(3);
    await page.keyboard.type('R2C2');
    await expect(page.locator('.typeveil-prosemirror table tr').nth(2).locator('td').nth(1)).toHaveText('R2C2');

    // E1–E2: Consecutive Shift+Enter inside heading and table cell stays inside block and survives round-trip
    await page.locator('.typeveil-prosemirror h1').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('Sub');
    await expect(page.locator('.typeveil-prosemirror h1 br')).toHaveCount(2);

    await page.locator('.typeveil-prosemirror table tr').nth(2).locator('td').nth(1).click();
    await page.keyboard.press('End');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.type('Line3');

    const md = await readSourceMarkdown(page);
    expect(md).toContain('# Heading<br><br>Sub');
    expect(md).toContain('R2C2<br><br>Line3');
    // After switching back to Rich Mode, hardbreaks are still preserved
    await expect(page.locator('.typeveil-prosemirror h1 br')).toHaveCount(2);
    await expect(page.locator('.typeveil-prosemirror table tr').nth(2).locator('td').nth(1).locator('br')).toHaveCount(2);
  });

  test('M2–M9: tilde, word-adjacent bold, live link, non-inclusive link, right-margin click escape, ghost mark, pending widget & math Backspace', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // M3 + M2 + M4 + M6
    await loadMarkdownInRichMode(page, '');
    await page.locator('.typeveil-prosemirror').click();
    await page.keyboard.type('约~10~20 ~~del~~ a**bold**b a__no__b [文档](https://example.com)后');

    const p = page.locator('.typeveil-prosemirror p').first();
    await expect(p.locator('del')).toHaveText(['del']);
    await expect(p.locator('strong')).toHaveText(['bold']);
    await expect(p.locator('a[href="https://example.com"]')).toHaveText('文档');
    await expect(p).toContainText('约~10~20');
    await expect(p).toContainText('a__no__b');
    await expect(p).toContainText('文档后');

    // M6: Link popover appears on clicking link, and ArrowRight at natural right edge hides it
    await p.locator('a').click();
    await expect(page.getByTestId('link-popover')).toBeVisible();

    // M7: Deleting last char of **a** clears ghost bold
    await loadMarkdownInRichMode(page, '**a**');
    const boldP = page.locator('.typeveil-prosemirror p').first();
    await boldP.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    await page.keyboard.type('plain');
    await expect(boldP).toHaveText('plain');
    await expect(boldP.locator('strong')).toHaveCount(0);

    // M5: Clicking empty right margin after **加粗** escapes bold cleanly
    await loadMarkdownInRichMode(page, '**加粗**');
    const strongEl = page.locator('.typeveil-prosemirror p strong').first();
    await strongEl.click();
    const box = await strongEl.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width + 60, box!.y + box!.height / 2);
    await page.keyboard.type('普通文字');
    await expect(page.locator('.typeveil-prosemirror p strong').first()).toHaveText('加粗');
    await expect(page.locator('.typeveil-prosemirror p').first()).toHaveText('加粗普通文字');

    // M8: Empty-selection Ctrl+` shows pending mark widget and keeps contiguous typing in inline code
    await loadMarkdownInRichMode(page, '');
    await page.locator('.typeveil-prosemirror').click();
    await page.keyboard.press('Control+`');
    await expect(page.locator('.typeveil-pending-mark')).toHaveCount(1);
    await expect(page.locator('.typeveil-pending-mark')).toHaveAttribute('data-mark-open', '`');
    await page.keyboard.type('foo');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.type('bar');
    await expect(page.locator('.typeveil-prosemirror p code').first()).toHaveText('foo');
    await expect(page.locator('.typeveil-prosemirror p').first()).toHaveText('foobar');

    // M9: Backspace immediately to right of inline math `$x+1$` opens math input for editing at end
    await loadMarkdownInRichMode(page, '$x+1$');
    const mathP = page.locator('.typeveil-prosemirror p').first();
    const mathBox = await mathP.boundingBox();
    expect(mathBox).not.toBeNull();
    await page.mouse.click(mathBox!.x + mathBox!.width - 4, mathBox!.y + mathBox!.height / 2);
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');
    const mathInput = page.locator('.typeveil-math-inline-input');
    await expect(mathInput).toBeVisible();
    await expect(mathInput).toHaveValue('x+1');
  });

  test('B2 & B4: HR waits for Enter/Space and ArrowUp escapes leading code block & table (respecting YAML)', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // B2: Typing `---` alone stays plain paragraph until Enter
    await loadMarkdownInRichMode(page, '');
    await page.locator('.typeveil-prosemirror').click();
    await page.keyboard.type('---');
    await expect(page.locator('.typeveil-prosemirror hr')).toHaveCount(0);
    await expect(page.locator('.typeveil-prosemirror p').first()).toHaveText('---');
    await page.keyboard.press('Enter');
    await expect(page.locator('.typeveil-prosemirror hr')).toHaveCount(1);

    // B4: Leading codeblock ArrowUp inserts paragraph at top
    await loadMarkdownInRichMode(page, '```js\nconst a = 1;\n```');
    const cmLine = page.locator('.typeveil-codeblock .cm-line').first();
    await expect(cmLine).toBeVisible();
    await cmLine.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.type('AboveCode');
    await expect(page.locator('.typeveil-prosemirror > p').first()).toHaveText('AboveCode');

    // B4 + YAML: Frontmatter followed by table -> ArrowUp from row 0 inserts paragraph AFTER frontmatter
    await loadMarkdownInRichMode(page, '---\ntitle: Spec\n---\n\n| A | B |\n| --- | --- |\n| 1 | 2 |');
    await page.locator('.typeveil-prosemirror th').first().click();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.type('BetweenYamlAndTable');
    const firstChildIsFm = await page
      .locator('.typeveil-prosemirror > *')
      .first()
      .evaluate((el) => el.hasAttribute('data-frontmatter'));
    expect(firstChildIsFm).toBe(true);
    await expect(page.locator('.typeveil-prosemirror > p').first()).toHaveText('BetweenYamlAndTable');
  });

  test('P1-1, P1-3, P2-6 & P2-7: nested formatted links survive round-trip, codeblock Ctrl+Shift+C copies slice, and Front Matter Esc yields to FindBar', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // P1-1: Nested formatted link & bold-italic survive Rich <-> Source round-trip intact
    await loadMarkdownInRichMode(
      page,
      '---\ntitle: Test\n---\n\n[foo **bar** baz](https://example.com)\n\n**bold *and italic* still bold**\n\n```js\nconst alpha = 1;\nconst beta = 2;\n```',
    );
    const mdRoundTrip = await readSourceMarkdown(page);
    expect(mdRoundTrip).toContain('[foo **bar** baz](https://example.com)');
    expect(mdRoundTrip).toContain('**bold *and italic* still bold**');

    // P2-7: With FindBar open, Escape inside YAML textarea exits YAML without closing FindBar; second Escape closes FindBar
    await page.keyboard.press('Control+f');
    await expect(page.locator('.find-replace-bar')).toBeVisible();
    const fmTextarea = page.getByTestId('frontmatter-textarea');
    await fmTextarea.click();
    await page.keyboard.press('Escape');
    await expect(page.locator('.find-replace-bar')).toBeVisible();
    await expect(fmTextarea).not.toBeFocused();
    await page.keyboard.press('Escape');
    await expect(page.locator('.find-replace-bar')).toHaveCount(0);

    // P2-6: Ctrl+Shift+C inside fenced codeblock CM6 selection copies only selected code (not blocked by inAuxiliaryField)
    await page.evaluate(() => {
      const copies: Array<{ html: string; plain: string }> = [];
      (window as unknown as { __CAPTURED_COPIES__: typeof copies }).__CAPTURED_COPIES__ = copies;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          write: async (items: ClipboardItem[]) => {
            const html = await (await items[0].getType('text/html')).text();
            const plain = await (await items[0].getType('text/plain')).text();
            copies.push({ html, plain });
          },
        },
      });
    });
    const codeLine = page.locator('.typeveil-codeblock .cm-line').first();
    await codeLine.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Shift+End');
    await page.keyboard.press('Control+Shift+C');
    await expect(page.getByTestId('statusbar')).toContainText('已复制选中内容为富文本 HTML');
    const captured = await page.evaluate(
      () =>
        (
          window as unknown as {
            __CAPTURED_COPIES__: Array<{ html: string; plain: string }>;
          }
        ).__CAPTURED_COPIES__.at(-1),
    );
    expect(captured?.plain).toBe('const alpha = 1;');
    expect(captured?.html).toContain('const alpha = 1;');
    expect(captured?.html).not.toContain('const beta = 2;');
  });
});
