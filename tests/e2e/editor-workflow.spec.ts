import { expect, test } from '@playwright/test';

test.describe('Typeveil core desktop workflow', () => {
  test('renders clean paper typography, enforces single editor instance, and toggles Ctrl+/ with zero false-dirty', async ({
    page,
  }) => {
    await page.goto('/');

    await expect(page.locator('.typeveil-prosemirror h1')).toHaveText('Typeveil');
    await expect(page.locator('.typeveil-prosemirror table')).toBeVisible();
    await expect(page.locator('.typeveil-codeblock')).toBeVisible();
    // Must start completely clean (no dirty dot)
    await expect(page.getByTestId('dirty-indicator')).toHaveCount(0);

    // Press Ctrl+/ to switch to CodeMirror 6 Source Mode
    await page.keyboard.press('Control+/');
    await expect(page.locator('.typeveil-prosemirror')).toHaveCount(0);
    await expect(page.locator('.typeveil-source-host .cm-editor')).toHaveCount(1);
    // Zero false-dirty check: merely toggling source mode must NOT mark document dirty
    await expect(page.getByTestId('dirty-indicator')).toHaveCount(0);

    // Toggle back to Rich Mode -> Source CM6 destroyed, Milkdown restored
    await page.keyboard.press('Control+/');
    await expect(page.locator('.typeveil-source-host')).toHaveCount(0);
    await expect(page.locator('.typeveil-prosemirror h1')).toHaveText('Typeveil');
    await expect(page.getByTestId('dirty-indicator')).toHaveCount(0);
  });

  test('opens file from sidebar, edits rich text & table, saves atomically, and pastes image as clean ./assets/ path', async ({
    page,
  }) => {
    await page.goto('/');

    // Open Folder via Ctrl+Shift+O -> Right FolderDrawer opens with multi-level expandable tree while Left Outline stays intact!
    await page.evaluate(() => {
      window.__TYPEVEIL_TEST_HOOKS__?.putMockFile('/workspace/sub/SubNote.md', '# 子目录笔记\n');
    });
    await page.keyboard.press('Control+Shift+O');
    await expect(page.getByTestId('file-tree')).toBeVisible();
    await expect(page.getByTestId('sidebar-outline-pane')).toBeVisible();
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Untitled.md');
    // Multi-level tree: clicking `sub` expands it inline WITHOUT leaving root or needing an Up button!
    await page.getByTestId('file-tree').getByRole('button', { name: /sub/ }).click();
    await page.getByTestId('file-tree').getByRole('button', { name: /SubNote\.md/ }).click();
    await expect(page.getByTestId('titlebar-filename')).toHaveText('SubNote.md');
    // Root sibling `Notes.md` is STILL directly visible in the multi-level tree -> click directly!
    await page.getByTestId('file-tree').getByRole('button', { name: /Notes\.md/ }).click();

    await expect(page.getByTestId('titlebar-filename')).toHaveText('Notes.md');
    await expect(page.locator('.typeveil-prosemirror h1')).toHaveText('读书笔记');

    // Type inside Rich Mode and IMMEDIATELY hit Ctrl+S with zero wait (verifies 0ms synchronous flush without debounce loss)
    const paragraph = page.locator('.typeveil-prosemirror blockquote p');
    await paragraph.click();
    await page.keyboard.type(' 极速保存');
    await page.keyboard.press('Control+s');
    await expect(page.getByTestId('dirty-indicator')).toHaveCount(0);

    const immediateSaved = await page.evaluate(() => {
      return window.__TYPEVEIL_TEST_HOOKS__?.getMockFile('/workspace/Notes.md')?.content ?? '';
    });
    expect(immediateSaved).toContain('极速保存');

    // Insert a 3x3 GFM table via Ctrl+T and save again
    await page.keyboard.press('Control+t');
    await expect(page.locator('.typeveil-prosemirror table')).toBeVisible();
    await page.keyboard.press('Control+s');
    await expect(page.getByTestId('dirty-indicator')).toHaveCount(0);

    const savedContent = await page.evaluate(() => {
      return window.__TYPEVEIL_TEST_HOOKS__?.getMockFile('/workspace/Notes.md')?.content ?? '';
    });
    expect(savedContent).toContain('|');

    // Paste a synthetic PNG image into the editor and verify AST stores clean ./assets/... relative path
    await page.evaluate(() => {
      const pm = document.querySelector('.typeveil-prosemirror');
      if (!pm) throw new Error('missing prosemirror');
      const pngBytes = Uint8Array.from(
        atob(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        ),
        (c) => c.charCodeAt(0),
      );
      const file = new File([pngBytes], 'diagram.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      pm.dispatchEvent(pasteEvent);
    });

    const pastedImg = page.locator('img.typeveil-image');
    await expect(pastedImg).toBeVisible();
    const rawSrc = await pastedImg.getAttribute('data-raw-src');
    expect(rawSrc).toMatch(/^\.\/assets\/img-mock-\d+\.png$/);

    // Switch to Source Mode and verify raw Markdown is never polluted with data: or mdasset://
    await page.keyboard.press('Control+/');
    const sourceText = await page.locator('.typeveil-source-host .cm-content').innerText();
    expect(sourceText).toContain('./assets/img-mock-');
    expect(sourceText).not.toContain('data:image/');
  });

  test('switches GitHub / Newsprint / Night themes and enforces multi-page light paper under @media print', async ({
    page,
  }) => {
    await page.goto('/');

    await page.getByTestId('wordcount-btn').click();
    await page.getByTestId('theme-pill-newsprint').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'newsprint');
    const newsprintBg = await page
      .locator('.editor-scroll-viewport')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(newsprintBg).toBe('rgb(243, 242, 238)');

    await page.getByTestId('theme-pill-vue').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'vue');
    const vueAccent = await page
      .locator('html')
      .evaluate((el) => getComputedStyle(el).getPropertyValue('--accent-color').trim());
    expect(vueAccent).toBe('#1c784f');

    await page.getByTestId('theme-pill-lapis').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'lapis');
    const lapisAccent = await page
      .locator('html')
      .evaluate((el) => getComputedStyle(el).getPropertyValue('--accent-color').trim());
    expect(lapisAccent).toBe('#4870ac');

    await page.getByTestId('theme-pill-night').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'night');
    const nightBg = await page
      .locator('.editor-scroll-viewport')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(nightBg).toBe('rgb(30, 32, 34)');

    await page.getByTestId('theme-pill-nord').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'nord');
    const nordBg = await page
      .locator('.editor-scroll-viewport')
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(nordBg).toBe('rgb(46, 52, 64)');

    // Emulate print while in Nord dark theme: must reset to white paper, dark heading ink, unlock overflow, and swap static code block
    await page.emulateMedia({ media: 'print' });
    const printStyles = await page.evaluate(() => {
      const viewport = document.querySelector('.editor-scroll-viewport')!;
      const titlebar = document.querySelector('.titlebar')!;
      const staticCode = document.querySelector('.typeveil-codeblock-print-only')!;
      const h1 = document.querySelector('.typeveil-prosemirror h1')!;
      return {
        bg: getComputedStyle(viewport).backgroundColor,
        h1Color: getComputedStyle(h1).color,
        overflow: getComputedStyle(viewport).overflow,
        titlebarDisplay: getComputedStyle(titlebar).display,
        staticCodeDisplay: getComputedStyle(staticCode).display,
      };
    });
    expect(printStyles.bg).toBe('rgb(255, 255, 255)');
    expect(printStyles.h1Color).toBe('rgb(31, 35, 40)');
    expect(printStyles.overflow).toBe('visible');
    expect(printStyles.titlebarDisplay).toBe('none');
    expect(printStyles.staticCodeDisplay).toBe('block');
  });

  test('supports table floating micro-toolbar, header delete guard, and body-cell column alignment persistence', async ({
    page,
  }) => {
    await page.goto('/');

    // Click header cell (row 0): toolbar appears, delete-row button must be disabled
    await page.locator('.typeveil-prosemirror table th').first().click();
    const toolbar = page.getByTestId('table-toolbar');
    await expect(toolbar).toBeVisible();
    await expect(page.getByTestId('table-del-row')).toBeDisabled();

    // Click body cell (first row containing <td>, col 1): delete-row enabled; apply center alignment & add row
    const bodyCell = page.locator('.typeveil-prosemirror table td').nth(1);
    await bodyCell.click();
    await expect(page.getByTestId('table-del-row')).toBeEnabled();
    await page.getByTestId('table-align-center').click();
    await page.getByTestId('table-add-row').click();

    // Original 2 body rows + 1 inserted row = 3 body rows × 3 columns = 9 <td> cells
    await expect(page.locator('.typeveil-prosemirror table td')).toHaveCount(9);

    // Switch to Source Mode and verify `:---:` persisted onto the GFM separator row!
    await page.keyboard.press('Control+/');
    const srcText = await page.locator('.typeveil-source-host .cm-content').innerText();
    expect(srcText).toMatch(/:\s*-+\s*:/);
  });

  test('renders KaTeX inline & block formulas and flushes unblurred math draft on immediate Ctrl+S', async ({
    page,
  }) => {
    await page.goto('/');

    // Initial welcome note contains inline $E = mc^2$
    await expect(page.locator('.typeveil-math-inline .katex')).toBeVisible();

    // Seed Notes.md with an existing clean math block so editing ONLY inside the formula proves dirty handshake!
    await page.evaluate(() => {
      window.__TYPEVEIL_TEST_HOOKS__?.putMockFile(
        '/workspace/Notes.md',
        '# 读书笔记\n\n$$\nx^2\n$$\n',
      );
    });
    await page.keyboard.press('Control+o');
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Notes.md');
    await expect(page.getByTestId('dirty-indicator')).toHaveCount(0);

    // Click existing math block preview to enter edit mode, modify formula WITHOUT blurring
    await page.locator('.typeveil-math-block-preview').click();
    const mathTextarea = page.locator('.typeveil-math-block-textarea');
    await expect(mathTextarea).toBeVisible();
    await mathTextarea.fill('\\sum_{i=1}^{n} i^2');

    // Verify native close handshake detects formula-only edit as dirty = true while textarea still has focus!
    const closePrecheck = await page.evaluate(() => {
      return window.__TYPEVEIL_TEST_HOOKS__?.simulateNativeCloseRequest(false) ?? null;
    });
    expect(closePrecheck?.isDirty).toBe(true);

    await page.keyboard.press('Control+s');
    await expect(page.getByTestId('dirty-indicator')).toHaveCount(0);

    const savedMd = await page.evaluate(() => {
      return window.__TYPEVEIL_TEST_HOOKS__?.getMockFile('/workspace/Notes.md')?.content ?? '';
    });
    expect(savedMd).toContain('\\sum_{i=1}^{n} i^2');

    // Simulate external disk update -> focus auto-reload -> edit & save again (verifies reload session alignment!)
    await page.evaluate(() => {
      window.__TYPEVEIL_TEST_HOOKS__?.putMockFile(
        '/workspace/Notes.md',
        '# 外部更新后的笔记\n\n外部段落。\n',
      );
      window.dispatchEvent(new Event('focus'));
    });
    await expect(page.locator('.typeveil-prosemirror h1')).toHaveText('外部更新后的笔记');
    await page.locator('.typeveil-prosemirror p').first().click();
    await page.keyboard.press('End');
    await page.keyboard.type('继续编辑可正常保存');
    await page.keyboard.press('Control+s');
    await expect(page.getByTestId('dirty-indicator')).toHaveCount(0);
    const savedAfterReload = await page.evaluate(() => {
      return window.__TYPEVEIL_TEST_HOOKS__?.getMockFile('/workspace/Notes.md')?.content ?? '';
    });
    expect(savedAfterReload).toContain('继续编辑可正常保存');
  });

  test('lazy-loads Mermaid diagrams and exports safe standalone HTML with MathML, locked light SVG, and CSS breakout protection', async ({
    page,
  }) => {
    await page.goto('/');

    await page.evaluate(() => {
      window.__TYPEVEIL_TEST_HOOKS__?.putMockFile(
        '/workspace/Diagram.md',
        '# 图表与公式\n\n行内公式 $a^2 + b^2 = c^2$。\n\n```mermaid\n%%{init: {"theme": "dark"}}%%\nflowchart LR\n  A["Start"] --> B["Finish"]\n```\n',
      );
      window.__TYPEVEIL_TEST_HOOKS__?.putMockCustomTheme(
        'paper-sepia.css',
        ':root { --paper-bg: #fbf9f4; }\n</style><script>window.__XSS = true;</script>',
      );
    });

    // Open Notes.md -> open Right FolderDrawer via StatusBar toggle -> click Diagram.md while Left Outline stays visible!
    await page.keyboard.press('Control+o');
    await expect(page.getByTestId('sidebar-outline-pane')).toBeVisible();
    await page.getByTestId('toggle-folder-panel-btn').click();
    await page.getByTestId('file-tree').getByRole('button', { name: /Diagram\.md/ }).click();

    await expect(page.getByTestId('titlebar-filename')).toHaveText('Diagram.md');
    await expect(page.locator('.typeveil-mermaid-preview svg')).toBeVisible({ timeout: 10000 });

    // 1. Activate Night dark mode and export WHILE Night is still the active theme!
    await page.getByTestId('wordcount-btn').click();
    await page.getByTestId('theme-pill-night').click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'night');

    await page.evaluate(() => {
      window.__TYPEVEIL_TEST_HOOKS__?.emitMenuAction('file.export_html');
    });

    await expect
      .poll(
        async () =>
          page.evaluate(
            () => window.__TYPEVEIL_TEST_HOOKS__?.getMockFile('/workspace/Diagram.html')?.content ?? '',
          ),
        { timeout: 8000 },
      )
      .toContain('<svg');

    // Parse exported HTML and inspect ONLY `.typeveil-mermaid-export svg` (not outer page CSS!)
    const nightExportInfo = await page.evaluate(() => {
      const raw =
        window.__TYPEVEIL_TEST_HOOKS__?.getMockFile('/workspace/Diagram.html')?.content ?? '';
      const doc = new DOMParser().parseFromString(raw, 'text/html');
      const svg = doc.querySelector('.typeveil-mermaid-export svg');
      return {
        rootHasExportedDoc: doc.documentElement.classList.contains('exported-doc'),
        dataTheme: doc.documentElement.getAttribute('data-theme'),
        hasProseRoot: Boolean(doc.querySelector('.typeveil-prosemirror')),
        hasMathMl: Boolean(doc.querySelector('math')),
        svgHtml: svg ? svg.outerHTML.toLowerCase() : '',
      };
    });
    expect(nightExportInfo.rootHasExportedDoc).toBe(true);
    expect(nightExportInfo.dataTheme).toBe('night');
    expect(nightExportInfo.hasProseRoot).toBe(true);
    expect(nightExportInfo.hasMathMl).toBe(true);
    expect(nightExportInfo.svgHtml).toContain('<svg');
    // Inside the Mermaid SVG itself, dark theme node fill `#1f2020` must NOT appear, while neutral light fill `#eee`/`#f4f4f4` MUST appear!
    expect(nightExportInfo.svgHtml).not.toContain('#1f2020');
    expect(nightExportInfo.svgHtml).toMatch(/#eee|#f4f4f4/);

    // 2. Also verify custom theme with malicious `</style><script>` is screen-isolated and sanitized on export
    await page.getByTestId('theme-pill-custom:paper-sepia.css').click();
    await page.evaluate(() => {
      window.__TYPEVEIL_TEST_HOOKS__?.putMockFile('/workspace/Diagram.html', '');
      window.__TYPEVEIL_TEST_HOOKS__?.emitMenuAction('file.export_html');
    });
    await expect
      .poll(
        async () =>
          page.evaluate(
            () => window.__TYPEVEIL_TEST_HOOKS__?.getMockFile('/workspace/Diagram.html')?.content ?? '',
          ),
        { timeout: 8000 },
      )
      .toContain('@media screen');
    const customExportHtml = await page.evaluate(
      () => window.__TYPEVEIL_TEST_HOOKS__?.getMockFile('/workspace/Diagram.html')?.content ?? '',
    );
    expect(customExportHtml.toLowerCase()).not.toContain('</style><script>');
  });

  test('supports Find & Replace with isolated Undo history, Focus Mode (F8), Typewriter Mode (F9), and Recent Files', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', {
        value: 'Win32',
        configurable: true,
      });
    });
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // Open Notes.md first, then create a New Tab (Ctrl+N) -> both Notes.md and Untitled.md appear in the Top Tab Bar!
    await page.keyboard.press('Control+o');
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Notes.md');
    await page.keyboard.press('Control+n');
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Untitled.md');
    await expect(page.getByTestId('doc-tab')).toHaveCount(2);

    // Click the Notes.md tab right in the Top Tab Bar to switch back in 0ms!
    await page.getByTestId('open-tabs-bar').getByRole('tab', { name: /Notes\.md/ }).click();
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Notes.md');

    // Type before Replace All -> Replace All -> Type after Replace All -> verify 3 isolated Undo steps!
    const quoteP = page.locator('.typeveil-prosemirror blockquote p');
    await quoteP.click();
    await page.keyboard.press('End');
    await page.keyboard.type('前缀');

    await page.keyboard.press('Control+h');
    await expect(page.getByTestId('find-replace-bar')).toBeVisible();
    await page.getByTestId('find-input').fill('会审');
    await expect(page.getByTestId('find-count')).toHaveText('1 / 1');
    await page.getByTestId('replace-input').fill('终审');
    // Single replace places cursor immediately at the end of replaced match; typing right there must be an isolated Undo step!
    await page.getByTestId('replace-one-btn').click();
    await page.getByTestId('find-close-btn').click();

    await expect(page.locator('.typeveil-prosemirror')).toContainText('终审');
    // Type directly at the post-replacement cursor position (adjacent to replaced word!)
    await page.keyboard.type('紧邻输入');
    await expect(page.locator('.typeveil-prosemirror')).toContainText('终审紧邻输入');

    // Step 1 Undo: removes ONLY '紧邻输入', keeping '终审' intact!
    await page.keyboard.press('Control+z');
    await expect(page.locator('.typeveil-prosemirror')).not.toContainText('紧邻输入');
    await expect(page.locator('.typeveil-prosemirror')).toContainText('终审');

    // Step 2 Undo: restores '会审', keeping '前缀' intact!
    await page.keyboard.press('Control+z');
    await expect(page.locator('.typeveil-prosemirror')).toContainText('会审');
    await expect(quoteP).toContainText('前缀');

    // Toggle Focus Mode (F8) & Typewriter Mode (F9)
    await page.keyboard.press('F8');
    await expect(page.getByTestId('focus-mode-badge')).toBeVisible();
    await expect(page.getByTestId('paper-column')).toHaveClass(/focus-mode-enabled/);

    await page.keyboard.press('F9');
    await expect(page.getByTestId('typewriter-mode-badge')).toBeVisible();
    await expect(page.getByTestId('paper-column')).toHaveClass(/typewriter-mode-enabled/);

    // Print media must never leave inactive paragraphs dimmed at 0.28 opacity
    await page.emulateMedia({ media: 'print' });
    const h1Opacity = await page
      .locator('.typeveil-prosemirror h1')
      .evaluate((el) => getComputedStyle(el).opacity);
    expect(h1Opacity).toBe('1');
  });

  test('displays Outline by default with folding, toggles task checkboxes on click, creates note in folder, opens context menu, zooms, and opens shortcuts modal', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', {
        value: 'Win32',
        configurable: true,
      });
    });
    await page.goto('/');

    // 1. Outline sidebar MUST be visible immediately on startup without clicking any toggle!
    await expect(page.getByTestId('sidebar')).toBeVisible();
    await expect(page.getByTestId('toc-list')).toBeVisible();
    await expect(page.getByTestId('toc-list').locator('li')).toHaveCount(2);

    // Fold H1 children -> only H1 remains visible in TOC; unfold -> both visible again
    await page.getByTestId('toc-list').getByRole('button', { name: '折叠章节' }).click();
    await expect(page.getByTestId('toc-list').locator('li')).toHaveCount(1);
    await page.getByTestId('toc-list').getByRole('button', { name: '展开章节' }).click();
    await expect(page.getByTestId('toc-list').locator('li')).toHaveCount(2);

    // 2. GitHub Callout `[!TIP]` decoration is rendered on blockquote
    await expect(page.locator('blockquote.typeveil-callout-tip')).toBeVisible();

    // 3. Right-click on task checkbox gutter must NOT toggle checked state, while left-click DOES toggle it!
    const secondTask = page.locator('li[data-item-type="task"]').nth(1);
    await expect(secondTask).toHaveAttribute('data-checked', 'false');
    const box = await secondTask.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x - 10, box!.y + 10, { button: 'right' });
    await expect(secondTask).toHaveAttribute('data-checked', 'false');
    await expect(page.getByTestId('editor-context-menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.mouse.click(box!.x - 10, box!.y + 10);
    await expect(secondTask).toHaveAttribute('data-checked', 'true');

    // 4. Right-click inside editor opens custom paper ContextMenu
    await page.locator('.typeveil-prosemirror p').first().click({ button: 'right' });
    await expect(page.getByTestId('editor-context-menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('editor-context-menu')).toHaveCount(0);

    // 5. Zoom In (Ctrl+=) scales BOTH Rich Mode and Source Mode font sizes, and Source Mode Ctrl+4 keeps line text!
    await page.keyboard.press('Control+=');
    await expect(page.getByTestId('zoom-badge')).toHaveText('110%');
    await page.keyboard.press('Control+/');
    const zoomedSourceFontPx = await page
      .locator('.typeveil-source-host .cm-editor')
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    await page.getByTestId('zoom-badge').click();
    await expect(page.getByTestId('zoom-badge')).toHaveCount(0);
    const baseSourceFontPx = await page
      .locator('.typeveil-source-host .cm-editor')
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(zoomedSourceFontPx).toBeGreaterThan(baseSourceFontPx);
    // Place cursor on line 1 (`# Typeveil`) in Source Mode and press Ctrl+4 -> transforms prefix to `#### Typeveil` without deleting text!
    await page.locator('.typeveil-source-host .cm-line').first().click();
    await page.keyboard.press('Control+4');
    const updatedSrc = await page.locator('.typeveil-source-host .cm-content').innerText();
    expect(updatedSrc).toContain('#### Typeveil');
    await page.keyboard.press('Control+/');

    await page.keyboard.press('F1');
    await expect(page.getByTestId('shortcuts-modal')).toBeVisible();
    await page.getByTestId('shortcuts-modal').getByRole('button', { name: '关闭' }).click();

    // 6. Verify flat top menu bar (`文件`, `视图`, `主题`), right-side FolderDrawer context menu, and native file drag-drop!
    await page.getByTestId('menubar-file').click();
    await expect(page.getByTestId('dropdown-file')).toBeVisible();
    await page.keyboard.press('Escape');

    // Open folder (Ctrl+Shift+O): Left pure Outline stays intact, Right FolderDrawer opens!
    await page.keyboard.press('Control+Shift+O');
    await expect(page.getByTestId('sidebar-outline-pane')).toBeVisible();
    await expect(page.getByTestId('toc-list')).toBeVisible();
    await expect(page.getByTestId('file-tree')).toBeVisible();

    // Right-click Notes.md in FolderDrawer -> shows context menu with `在文件管理器中显示`!
    await page.getByTestId('file-tree').getByRole('button', { name: /Notes\.md/ }).click({ button: 'right' });
    await expect(page.getByTestId('folder-context-menu')).toBeVisible();
    await expect(page.getByTestId('folder-context-menu')).toContainText('在文件管理器中显示');
    await page.keyboard.press('Escape');

    // Create DailyLog.md -> opens as a new tab in the Editor-Aligned Top Tabs Bar while keeping Untitled.md intact!
    await page.getByTestId('sidebar-new-note-btn').click();
    await page.getByTestId('sidebar-create-input').fill('DailyLog');
    await page.getByTestId('sidebar-create-input').press('Enter');
    await expect(page.getByTestId('titlebar-filename')).toHaveText('DailyLog.md');
    await expect(page.locator('.typeveil-prosemirror h1')).toHaveText('DailyLog');
    await expect(page.getByTestId('toc-list')).toContainText('DailyLog');
    await expect(page.getByTestId('doc-tab')).toHaveCount(2);

    // Drag-and-drop a local file into the window -> opens as a 3rd tab at the top and updates Left Outline!
    await page.evaluate(() => {
      window.__TYPEVEIL_TEST_HOOKS__?.putMockFile('/workspace/Dropped.md', '# 拖入文档\n\n## 第二节\n');
      window.__TYPEVEIL_TEST_HOOKS__?.simulateNativeFileDrop({
        folders: [],
        documents: ['/workspace/Dropped.md'],
        images: [],
      });
    });
    await expect(page.getByTestId('doc-tab')).toHaveCount(3);
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Dropped.md');
    await expect(page.getByTestId('toc-list')).toContainText('拖入文档');

    // Close Dropped.md tab with Ctrl+W -> drops back to 2 tabs!
    await page.keyboard.press('Control+w');
    await expect(page.getByTestId('doc-tab')).toHaveCount(2);
  });

  test('shows 7-day trial indicator, locks editor when expired, rejects invalid keys, and unlocks on valid activation', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', {
        value: 'Win32',
        configurable: true,
      });
    });
    // 1. Default 7-day trial mode: editor usable + trial button visible in StatusBar
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();
    await expect(page.getByTestId('trial-status-btn')).toContainText('试用剩余 7 天');
    await page.getByTestId('trial-status-btn').click();
    await expect(page.getByTestId('license-dialog')).toBeVisible();
    await expect(page.getByTestId('license-machine-code')).toHaveText('DEMO-8A4F-2C1E-9B07');
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('license-dialog')).toHaveCount(0);

    // 2. Expired trial mode: locks workspace behind LicenseModal gate
    await page.addInitScript(() => {
      (window as unknown as { __TYPEVEIL_MOCK_LICENSE__?: unknown }).__TYPEVEIL_MOCK_LICENSE__ = {
        status: 'expired',
        allowed: false,
        machineCode: 'DEMO-8A4F-2C1E-9B07',
        trialDaysLeft: 0,
        licenseId: null,
        expireDate: null,
        reason: '7 天免费试用已结束，请输入激活码继续使用',
      };
    });
    await page.goto('/');
    await expect(page.getByTestId('license-locked-stage')).toBeVisible();
    await expect(page.getByTestId('license-lock-reason')).toContainText('7 天免费试用已结束');
    await expect(page.locator('.typeveil-prosemirror')).toHaveCount(0);
    await expect(page.getByTestId('flat-menubar')).toHaveCount(0);

    // Invalid activation code rejected with inline error
    await page.getByTestId('license-code-input').fill('TV1-INVALID-FAKE-CODE');
    await page.getByTestId('license-submit-btn').click();
    await expect(page.getByTestId('license-error')).toContainText('激活码无效');
    await expect(page.getByTestId('license-locked-stage')).toBeVisible();

    // Valid activation code unlocks workspace immediately and clears trial badge
    await page.getByTestId('license-code-input').fill('  TV1-MOCK-VALID-ACTIVATE \n');
    await page.getByTestId('license-submit-btn').click();
    await expect(page.getByTestId('license-locked-stage')).toHaveCount(0);
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();
    await expect(page.getByTestId('trial-status-btn')).toHaveCount(0);

    // Help -> License shows activated details
    await page.getByTestId('menubar-help').click();
    await page.getByTestId('dropdown-help').getByRole('menuitem', { name: /授权信息/ }).click();
    await expect(page.getByTestId('license-activated-info')).toContainText('永久授权');
    await expect(page.getByTestId('license-activated-info')).toContainText('DEMO0001');
  });

  test('hot-exits dirty untitled doc without prompt, restores on reload, and prompts on Option A single-tab Ctrl+W', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', {
        value: 'Win32',
        configurable: true,
      });
    });
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // Dirty the untitled document in Source Mode
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.type('sdfg');
    await expect(page.getByTestId('dirty-indicator')).toBeVisible();

    // Option A: Ctrl+W on the sole dirty tab prompts to discard & resets to clean Untitled without closing window
    await page.keyboard.press('Control+w');
    await expect(page.getByTestId('app-dialog-modal')).toBeVisible();
    await page.getByTestId('app-dialog-cancel').click();
    await expect(page.getByTestId('app-dialog-modal')).toHaveCount(0);

    // Clicking window close × (Windows/Linux) or Ctrl+Q (all platforms) Hot Exits cleanly WITHOUT showing CloseConfirmModal!
    const winCloseBtn = page.getByLabel('关闭窗口');
    if ((await winCloseBtn.count()) > 0) {
      await winCloseBtn.click();
    } else {
      await page.keyboard.press('Control+q');
    }
    await expect(page.getByTestId('close-confirm-modal')).toHaveCount(0);
    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            (window as unknown as { __TYPEVEIL_MOCK_FORCE_CLOSED__?: number })
              .__TYPEVEIL_MOCK_FORCE_CLOSED__ ?? 0,
        ),
      )
      .toBe(1);

    // Reload -> automatically restores dirty untitled draft in Source Mode!
    await page.reload();
    await expect(page.getByTestId('dirty-indicator')).toBeVisible();
    await expect(page.locator('.typeveil-source-host .cm-content')).toContainText('sdfg');

    // Confirming Option A Ctrl+W on sole dirty tab discards draft and resets to clean Untitled.md
    await page.keyboard.press('Control+w');
    await expect(page.getByTestId('app-dialog-modal')).toBeVisible();
    await page.getByTestId('app-dialog-confirm').click();
    await expect(page.getByTestId('dirty-indicator')).toHaveCount(0);
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Untitled.md');
  });

  test('fixes Ctrl+B/I double-toggle, Source Mode Ctrl+I/Ctrl+Shift+Z/Ctrl+Y & blank-click focus, self-containing replace, and Shortcuts Esc', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', {
        value: 'Win32',
        configurable: true,
      });
    });
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // 1. ShortcutsModal closes cleanly with Escape
    await page.keyboard.press('F1');
    await expect(page.getByTestId('shortcuts-modal')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('shortcuts-modal')).toHaveCount(0);

    // 2. Rich Mode Ctrl+B actually toggles bold once (not double-toggled off!)
    await page.keyboard.press('Control+n');
    await page.locator('.typeveil-prosemirror').click();
    await page.keyboard.type('hello');
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Control+b');
    await expect(page.locator('.typeveil-prosemirror strong')).toHaveText('hello');

    // 3. Source Mode: Ctrl+I wraps selection cleanly, Undo + Ctrl+Shift+Z Redo works on Windows, blank-click focuses editor
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.press('Control+a');
    await page.keyboard.insertText('foo foo');
    await page.keyboard.press('Control+z');
    await page.keyboard.press('Control+Shift+z');
    await expect(page.locator('.typeveil-source-host .cm-content')).toContainText('foo foo');

    // 4. Replace "foo" -> "foobar" twice replaces both occurrences instead of looping on index 0!
    await page.keyboard.press('Control+h');
    await page.getByTestId('find-input').fill('foo');
    await expect(page.getByTestId('find-count')).toHaveText('1 / 2');
    await page.getByTestId('replace-input').fill('foobar');
    await page.getByTestId('replace-one-btn').click();
    await page.getByTestId('replace-one-btn').click();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('find-replace-bar')).toHaveCount(0);
    await expect(page.locator('.typeveil-source-host .cm-content')).toContainText('foobar foobar');

    // 5. Clicking blank area far below line 1 in Source Mode focuses CM6 cleanly
    await page.getByTestId('sidebar').click();
    const vpBox = await page.getByTestId('editor-viewport').boundingBox();
    expect(vpBox).not.toBeNull();
    await page.mouse.click(vpBox!.x + vpBox!.width / 2, vpBox!.y + vpBox!.height - 60);
    const hasCmFocus = await page.evaluate(() =>
      Boolean(document.activeElement?.closest('.typeveil-source-host')),
    );
    expect(hasCmFocus).toBe(true);
  });

  test('syncs external folder deletions/additions, renders clear nested folder indentation, and allows editing/deleting codeblock language', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', {
        value: 'Win32',
        configurable: true,
      });
    });
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // 1. Open folder drawer and create nested folder + child note
    await page.keyboard.press('Control+Shift+O');
    await expect(page.getByTestId('file-tree')).toBeVisible();
    await expect(page.getByTestId('file-tree')).toContainText('Notes.md');

    await page.getByTestId('sidebar-new-folder-btn').click();
    await page.getByTestId('sidebar-create-input').fill('env');
    await page.getByTestId('sidebar-create-input').press('Enter');
    await expect(page.getByTestId('file-tree').getByRole('button', { name: 'env' })).toBeVisible();

    // Externally add a file inside env/ and delete Notes.md -> focus event auto-syncs folder tree!
    await page.evaluate(() => {
      window.__TYPEVEIL_TEST_HOOKS__?.putMockFile('/workspace/env/prod.md', '# Prod\n');
      window.__TYPEVEIL_TEST_HOOKS__?.deleteMockFile('/workspace/Notes.md');
      window.dispatchEvent(new Event('focus'));
    });
    await expect(page.getByTestId('file-tree').getByRole('button', { name: /Notes\.md/ })).toHaveCount(0);

    // Expand env/ -> verify nested file prod.md is clearly indented (>= 20px) right of root Welcome.md!
    await page.getByTestId('file-tree').getByRole('button', { name: 'env' }).click();
    const prodBtn = page.getByTestId('file-tree').getByRole('button', { name: /prod\.md/ });
    const welcomeBtn = page.getByTestId('file-tree').getByRole('button', { name: /Welcome\.md/ });
    await expect(prodBtn).toBeVisible();
    const prodNameBox = await prodBtn.locator('.file-item-name').boundingBox();
    const welcomeNameBox = await welcomeBtn.locator('.file-item-name').boundingBox();
    expect(prodNameBox).not.toBeNull();
    expect(welcomeNameBox).not.toBeNull();
    expect(prodNameBox!.x - welcomeNameBox!.x).toBeGreaterThanOrEqual(20);

    // 2. Codeblock language combobox: shows full language list on focus, supports Backspace/delete/edit and × clear!
    const langInput = page.locator('.typeveil-codeblock-lang').first();
    await langInput.click();
    await expect(langInput).toHaveValue('typescript');
    // Must show full language menu (many options, not filtered down to just 'typescript')
    const optionCount = await page.locator('.typeveil-codeblock-lang-menu .typeveil-codeblock-lang-option').count();
    expect(optionCount).toBeGreaterThan(10);

    // Select all + Backspace deletes cleanly without losing focus, then type 'sql' + Enter!
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.press('Backspace');
    await expect(langInput).toHaveValue('');
    await page.keyboard.type('sql');
    await page.keyboard.press('Enter');
    await expect(langInput).toHaveValue('sql');

    // Verify markdown updated to ```sql
    await page.keyboard.press('Control+/');
    await expect(page.locator('.typeveil-source-host .cm-content')).toContainText('```sql');
    await page.keyboard.press('Control+/');

    // Click × clear button -> clears language back to empty plain codeblock!
    const langInputAfter = page.locator('.typeveil-codeblock-lang').first();
    await langInputAfter.hover();
    await page.locator('.typeveil-codeblock-lang-clear').first().click();
    await expect(langInputAfter).toHaveValue('');
    await page.keyboard.press('Control+/');
    await expect(page.locator('.typeveil-source-host .cm-content')).not.toContainText('```sql');
  });

  test('reveals live heading ## and inline ** syntax, edits heading level via #/Backspace at line start, and switches level via H1-H6 badge', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h2')).toHaveText('快速上手');

    // 1. Click inside H2 -> active heading gets live ## reveal class + left-gutter H2 badge
    await page.locator('.typeveil-prosemirror h2').click();
    await expect(page.locator('.typeveil-prosemirror h2.typeveil-active-heading')).toHaveAttribute(
      'data-heading-level',
      '2',
    );
    await expect(page.getByTestId('heading-level-badge')).toHaveText('H2');

    // 2. Put caret at start of H2: typing '#' + ' ' bumps H2 -> H3 without leading whitespace!
    await page.keyboard.press('Home');
    await page.keyboard.type('# ');
    await expect(page.locator('.typeveil-prosemirror h3.typeveil-active-heading')).toHaveText('快速上手');
    await expect(page.getByTestId('heading-level-badge')).toHaveText('H3');

    // 3. Backspace at start steps H3 -> H2 -> H1 -> normal paragraph (never merges into previous block!)
    await page.keyboard.press('Backspace');
    await expect(page.locator('.typeveil-prosemirror h2.typeveil-active-heading')).toHaveText('快速上手');
    await page.keyboard.press('Backspace');
    await expect(page.locator('.typeveil-prosemirror h1.typeveil-active-heading')).toHaveText('快速上手');
    await page.keyboard.press('Backspace');
    await expect(page.getByTestId('heading-level-picker')).toBeHidden();
    await expect(page.locator('.typeveil-prosemirror p', { hasText: '快速上手' })).toBeVisible();

    // 4. Typing '#### ' at start of existing paragraph converts cleanly back to H4!
    await page.keyboard.type('#### ');
    await expect(page.locator('.typeveil-prosemirror h4.typeveil-active-heading')).toHaveText('快速上手');
    await expect(page.getByTestId('heading-level-badge')).toHaveText('H4');

    // 5. Clicking left-gutter H4 badge opens 1-click switcher -> click H2 switches back to H2
    await page.getByTestId('heading-level-badge').click();
    await expect(page.getByTestId('heading-level-menu')).toBeVisible();
    await page.getByTestId('heading-level-menu').getByRole('menuitem', { name: 'H2' }).click();
    await expect(page.locator('.typeveil-prosemirror h2.typeveil-active-heading')).toHaveText('快速上手');
    await expect(page.getByTestId('heading-level-badge')).toHaveText('H2');

    // 6. Clicking inside bold text reveals live inline ** syntax decoration without altering text
    const boldEl = page.locator('.typeveil-prosemirror strong', { hasText: '顶部标签栏' }).first();
    await boldEl.click();
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-strong')).toContainText('顶部标签栏');
  });

  test('aligns table shortcuts/toolbar, Enter block shorthands (code/math/hr/pipe-table), task Enter reset, image inline edit, link unlink, and mark escape', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // 1. Checked task item + Enter -> creates UNCHECKED next task item!
    const checkedTask = page.locator('li[data-item-type="task"][data-checked="true"]').first();
    await checkedTask.locator('p').click();
    await page.keyboard.press('End');
    await page.keyboard.press('Enter');
    await page.keyboard.type('新未勾选任务');
    const newTask = page.locator('li[data-item-type="task"]', { hasText: '新未勾选任务' });
    await expect(newTask).toHaveAttribute('data-checked', 'false');

    // 2. Start fresh tab for clean Enter block shorthands & table workflow
    await page.keyboard.press('Control+n');
    await page.locator('.typeveil-prosemirror').click();

    // Pipe table shorthand: `| 名称 | 状态 |` + Enter -> 2x2 GFM table with dim badge `2 × 2`!
    await page.keyboard.type('| 名称 | 状态 |');
    await page.keyboard.press('Enter');
    await expect(page.locator('.typeveil-prosemirror table')).toBeVisible();
    await expect(page.locator('.typeveil-prosemirror th').nth(0)).toHaveText('名称');
    await expect(page.locator('.typeveil-prosemirror th').nth(1)).toHaveText('状态');
    await expect(page.getByTestId('table-dim-badge')).toHaveText('2 × 2');

    // Type in body row cell 1 -> Tab to cell 2 -> Tab at last cell AUTO-APPENDS a new row (`2 × 3`)!
    await page.keyboard.type('节点A');
    await page.keyboard.press('Tab');
    await page.keyboard.type('正常');
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('table-dim-badge')).toHaveText('2 × 3');

    // Ctrl+Enter inside table adds another row below (`2 × 4`) and add-row-before works on body row (`2 × 5`)!
    await page.keyboard.press('Control+Enter');
    await expect(page.getByTestId('table-dim-badge')).toHaveText('2 × 4');
    await page.getByTestId('table-add-row-before').click();
    await expect(page.getByTestId('table-dim-badge')).toHaveText('2 × 5');
    await page.getByTestId('table-add-col-before').click();
    await expect(page.getByTestId('table-dim-badge')).toHaveText('3 × 5');
    await page.getByTestId('table-align-center').click();
    await expect(page.getByTestId('table-align-center')).toHaveClass(/active/);

    // 3. ```python + Enter -> creates python codeblock!
    await page.keyboard.press('Control+n');
    await page.locator('.typeveil-prosemirror').click();
    await page.keyboard.type('```python');
    await page.keyboard.press('Enter');
    await expect(page.locator('.typeveil-codeblock[data-code-lang="python"]')).toBeVisible();

    // 4. --- + Enter -> creates <hr> + paragraph below; $$ + Enter -> creates math block, Backspace on empty deletes it!
    await page.keyboard.press('Control+n');
    await page.locator('.typeveil-prosemirror').click();
    await page.keyboard.type('---');
    await page.keyboard.press('Enter');
    await expect(page.locator('.typeveil-prosemirror hr')).toHaveCount(1);
    await page.keyboard.type('$$');
    await page.keyboard.press('Enter');
    await expect(page.locator('.typeveil-math-block-textarea')).toBeVisible();
    await page.keyboard.press('Backspace');
    await expect(page.locator('.typeveil-math-block')).toHaveCount(0);

    // 5. Inline mark ArrowRight escape + Link popover unlink + Image inline editor bar!
    await page.keyboard.press('Control+n');
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.insertText(
      '点击 [**文档** 链接](https://example.com) 查看\n\n![旧描述](data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=)\n\n`code`',
    );
    await page.keyboard.press('Control+/');

    // Click multi-format link -> popover shows URL & Unlink removes entire link across both bold & plain parts!
    await page.locator('.typeveil-prosemirror a').first().click();
    await expect(page.getByTestId('link-popover')).toBeVisible();
    await expect(page.getByTestId('link-popover-input')).toHaveValue('https://example.com');
    await page.getByTestId('link-popover-unlink').click();
    await expect(page.locator('.typeveil-prosemirror a')).toHaveCount(0);

    // Click image -> inline editor bar opens, allows editing alt text & applying!
    await page.locator('.typeveil-image').first().click();
    await expect(page.getByTestId('image-editor-bar')).toBeVisible();
    await page.getByTestId('image-alt-input').fill('架构图');
    await page.getByTestId('image-apply-btn').click();
    await expect(page.locator('.typeveil-image').first()).toHaveAttribute('alt', '架构图');

    // Trailing inline code ArrowRight escapes mark so typed text is NOT inside <code>!
    const codeEl = page.locator('.typeveil-prosemirror code', { hasText: 'code' }).first();
    await codeEl.click();
    await page.keyboard.press('End');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.type('普通字');
    await expect(page.locator('.typeveil-prosemirror code', { hasText: 'code' }).first()).toHaveText('code');
    await expect(page.locator('.typeveil-prosemirror')).toContainText('普通字');
  });

  test('hides in-window top menubar on macOS in favor of system menu bar while keeping centered title and menu actions', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', {
        value: 'MacIntel',
        configurable: true,
      });
    });
    await page.goto('/');

    await expect(page.getByTestId('titlebar')).toHaveClass(/titlebar-mac/);
    await expect(page.getByTestId('flat-menubar')).toHaveCount(0);
    await expect(page.locator('.win-controls')).toHaveCount(0);
    await expect(page.locator('.titlebar-app-caption')).toHaveText('Untitled.md — Typeveil');

    await page.evaluate(() => {
      window.__TYPEVEIL_TEST_HOOKS__?.emitMenuAction('help.license');
    });
    await expect(page.getByTestId('license-dialog')).toBeVisible();
  });

  test('deletes folder via right-side trash button using in-app confirm modal', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    await page.keyboard.press('Control+Shift+O');
    await expect(page.getByTestId('file-tree')).toBeVisible();

    await page.getByTestId('sidebar-new-folder-btn').click();
    await page.getByTestId('sidebar-create-input').fill('draft');
    await page.getByTestId('sidebar-create-input').press('Enter');

    const draftRow = page.getByTestId('file-tree').locator('.file-entry-row', { hasText: 'draft' });
    await expect(draftRow).toBeVisible();

    // Hover & click trash icon -> opens in-app confirm modal (does NOT rely on window.confirm)
    await draftRow.hover();
    await page.getByRole('button', { name: '删除 draft' }).click();
    await expect(page.getByTestId('app-dialog-modal')).toBeVisible();
    await expect(page.getByTestId('app-dialog-modal')).toContainText('draft');

    // Cancel keeps the folder intact
    await page.getByTestId('app-dialog-cancel').click();
    await expect(page.getByTestId('app-dialog-modal')).toHaveCount(0);
    await expect(draftRow).toBeVisible();

    // Confirm permanently deletes the folder and refreshes tree
    await draftRow.hover();
    await page.getByRole('button', { name: '删除 draft' }).click();
    await expect(page.getByTestId('app-dialog-modal')).toBeVisible();
    await page.getByTestId('app-dialog-confirm').click();
    await expect(page.getByTestId('app-dialog-modal')).toHaveCount(0);
    await expect(draftRow).toHaveCount(0);
  });

  test('renders sanitized raw HTML tables with rowspan, allows source editing, and exports valid HTML5', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    const htmlTableDoc = [
      '# URL Hunt 对照表',
      '',
      '<table>',
      '  <thead>',
      '    <tr><th>责任人</th><th>规则</th></tr>',
      '  </thead>',
      '  <tbody>',
      '    <tr>',
      '      <td rowspan="2">alice</td>',
      '      <td><code>path="/a" &amp;&amp; positives&gt;=1</code><script>window.__xss=1</script></td>',
      '    </tr>',
      '    <tr>',
      '      <td><a href="javascript:alert(1)" class="typeveil-codeblock">blocked</a></td>',
      '    </tr>',
      '  </tbody>',
      '</table>',
    ].join('\n');

    await page.evaluate((content) => {
      window.__TYPEVEIL_TEST_HOOKS__?.putMockFile('/workspace/HtmlTable.md', content);
    }, htmlTableDoc);
    await page.keyboard.press('Control+o');
    await page.getByTestId('toggle-folder-panel-btn').click();
    await page.getByTestId('file-tree').getByRole('button', { name: /HtmlTable\.md/ }).click();

    // Raw HTML table renders as a real sanitized <table> with rowspan intact and XSS stripped
    const previewTable = page.locator('.typeveil-prosemirror .typeveil-html-preview table');
    await expect(previewTable).toBeVisible();
    await expect(previewTable.locator('td[rowspan="2"]')).toHaveText('alice');
    await expect(previewTable.locator('code')).toHaveText('path="/a" && positives>=1');
    await expect(page.locator('.typeveil-prosemirror script')).toHaveCount(0);
    await expect(previewTable.locator('.typeveil-codeblock')).toHaveCount(0);
    await expect(previewTable.locator('a[href]')).toHaveCount(0);

    // Edit HTML source lazily via edit button and commit with Ctrl+Enter
    await page.locator('.typeveil-prosemirror .typeveil-html-node').first().hover();
    await page.getByTestId('html-edit-btn').first().click();
    const textarea = page.getByTestId('html-source-textarea');
    await expect(textarea).toBeVisible();
    await textarea.fill('<table><tr><td rowspan="2">bob</td><td><code>ok</code></td></tr><tr><td>2</td></tr></table>');
    await textarea.press('Control+Enter');
    await expect(previewTable.locator('td[rowspan="2"]')).toHaveText('bob');

    // Export standalone HTML produces valid HTML5 <table> without toolbar/button text or <p><span><table>
    await page.evaluate(() => {
      window.__TYPEVEIL_TEST_HOOKS__?.emitMenuAction('file.export_html');
    });
    await expect
      .poll(() =>
        page.evaluate(
          () => window.__TYPEVEIL_TEST_HOOKS__?.getMockFile('/workspace/HtmlTable.html')?.content ?? '',
        ),
      )
      .toContain('<table');

    const exportedCheck = await page.evaluate(() => {
      const raw =
        window.__TYPEVEIL_TEST_HOOKS__?.getMockFile('/workspace/HtmlTable.html')?.content ?? '';
      const bodyIdx = raw.indexOf('<body');
      const bodyRaw = bodyIdx >= 0 ? raw.slice(bodyIdx) : raw;
      const doc = new DOMParser().parseFromString(raw, 'text/html');
      return {
        rawHasWrapper:
          bodyRaw.includes('data-typeveil-html-node') || bodyRaw.includes('typeveil-html-toolbar'),
        rawHasInvalidBlockNesting: /<(?:p|h[1-6]|strong|em)\b[^>]*>\s*<table\b/i.test(bodyRaw),
        tableCount: doc.querySelectorAll('.typeveil-prosemirror > table').length,
        strayEmptyPCount: doc.querySelectorAll('.typeveil-prosemirror > p').length,
        hasToolbar: doc.querySelectorAll('.typeveil-html-toolbar, .typeveil-html-editor').length,
        rowspanText: doc.querySelector('.typeveil-prosemirror > table td[rowspan="2"]')?.textContent ?? '',
      };
    });
    expect(exportedCheck.rawHasWrapper).toBe(false);
    expect(exportedCheck.rawHasInvalidBlockNesting).toBe(false);
    expect(exportedCheck.tableCount).toBe(1);
    expect(exportedCheck.strayEmptyPCount).toBe(0);
    expect(exportedCheck.hasToolbar).toBe(0);
    expect(exportedCheck.rowspanText).toBe('bob');
  });

  test('macOS Cmd/Ctrl+W closes tabs one by one and closes window on last tab, and reload restores last workspace folder', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', {
        value: 'MacIntel',
        configurable: true,
      });
    });
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // Open folder -> persists lastWorkspaceDir + folderPanelOpen -> reload restores folder drawer automatically
    await page.keyboard.press('Control+Shift+O');
    await expect(page.getByTestId('file-tree')).toBeVisible();

    await page.reload();
    await expect(page.getByTestId('file-tree')).toBeVisible();

    // Open Welcome.md (replaces initial tab) + Notes.md (2nd tab) -> 1st Cmd/Ctrl+W closes only Notes.md without closing window
    await page.getByTestId('file-tree').getByRole('button', { name: /Welcome\.md/ }).click();
    await page.getByTestId('file-tree').getByRole('button', { name: /Notes\.md/ }).click();
    await expect(page.getByTestId('doc-tab')).toHaveCount(2);

    await page.keyboard.press('Control+w');
    await expect(page.getByTestId('doc-tab')).toHaveCount(1);
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Welcome.md');
    const closedAfterFirst = await page.evaluate(
      () =>
        (window as unknown as { __TYPEVEIL_MOCK_FORCE_CLOSED__?: number })
          .__TYPEVEIL_MOCK_FORCE_CLOSED__ ?? 0,
    );
    expect(closedAfterFirst).toBe(0);

    // 2nd Cmd/Ctrl+W on sole clean tab (Welcome.md) closes the tab AND triggers window close (macOS background window hide)
    await page.keyboard.press('Control+w');
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Untitled.md');
    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            (window as unknown as { __TYPEVEIL_MOCK_FORCE_CLOSED__?: number })
              .__TYPEVEIL_MOCK_FORCE_CLOSED__ ?? 0,
        ),
      )
      .toBe(1);

    // Reopening via Cmd+N (`file.new_from_reopen`) when hidden tab is already blank Untitled does NOT spawn a 2nd tab,
    // and pressing Cmd/Ctrl+W on untouched blank Untitled also closes the window
    await page.evaluate(() => {
      window.__TYPEVEIL_TEST_HOOKS__?.emitMenuAction('file.new_from_reopen');
    });
    await expect(page.getByTestId('doc-tab')).toHaveCount(1);
    await page.keyboard.press('Control+w');
    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            (window as unknown as { __TYPEVEIL_MOCK_FORCE_CLOSED__?: number })
              .__TYPEVEIL_MOCK_FORCE_CLOSED__ ?? 0,
        ),
      )
      .toBe(2);

    // Dirty sole tab + Cmd/Ctrl+W prompts discard confirm; confirming discards and closes window without double prompt
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.type('unsaved mac draft');
    await expect(page.getByTestId('dirty-indicator')).toBeVisible();

    await page.keyboard.press('Control+w');
    await expect(page.getByTestId('app-dialog-modal')).toBeVisible();
    await page.getByTestId('app-dialog-cancel').click();
    await expect(page.getByTestId('app-dialog-modal')).toHaveCount(0);

    await page.keyboard.press('Control+w');
    await expect(page.getByTestId('app-dialog-modal')).toBeVisible();
    await page.getByTestId('app-dialog-confirm').click();
    await expect(page.getByTestId('close-confirm-modal')).toHaveCount(0);
    await expect(page.getByTestId('dirty-indicator')).toHaveCount(0);
    await expect
      .poll(async () =>
        page.evaluate(
          () =>
            (window as unknown as { __TYPEVEIL_MOCK_FORCE_CLOSED__?: number })
              .__TYPEVEIL_MOCK_FORCE_CLOSED__ ?? 0,
        ),
      )
      .toBe(3);
  });

  test('Source Mode outline jump keeps active heading accurate and gutter click places cursor on clicked line without jumping', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    const longMd = [
      '# 顶部标题',
      '',
      ...Array.from({ length: 35 }, (_, i) => `- 列表项 ${i + 1}：正文内容`),
      '',
      '## 中间章节',
      '',
      ...Array.from({ length: 35 }, (_, i) => `- 详情项 ${i + 1}：更多说明`),
      '',
      '## 底部章节',
      '',
      '最后一段文字',
    ].join('\n');

    await page.evaluate((content) => {
      window.__TYPEVEIL_TEST_HOOKS__?.putMockFile('/workspace/LongSource.md', content);
    }, longMd);
    await page.keyboard.press('Control+o');
    await page.getByTestId('toggle-folder-panel-btn').click();
    await page.getByTestId('file-tree').getByRole('button', { name: /LongSource\.md/ }).click();
    await page.keyboard.press('Control+/');
    await expect(page.locator('.typeveil-source-host .cm-content')).toBeVisible();

    // Keep cursor on line 1, scroll viewport manually to bottom, then click bottom gutter line number:
    // scroll must NOT snap back to line 1 AND active line must move to the last line!
    const lastLineNumber = String(longMd.split('\n').length);
    const gutterItem = page
      .locator('.typeveil-source-host .cm-lineNumbers .cm-gutterElement')
      .filter({ hasText: new RegExp(`^${lastLineNumber}$`) });
    await expect
      .poll(async () => {
        await page.getByTestId('editor-viewport').evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        return gutterItem.isVisible();
      })
      .toBe(true);
    const scrollBefore = await page
      .getByTestId('editor-viewport')
      .evaluate((el) => el.scrollTop);
    expect(scrollBefore).toBeGreaterThan(100);
    await gutterItem.click();
    const scrollAfter = await page
      .getByTestId('editor-viewport')
      .evaluate((el) => el.scrollTop);
    expect(Math.abs(scrollAfter - scrollBefore)).toBeLessThan(80);
    await expect(page.locator('.typeveil-source-host .cm-line.cm-focus-active-line')).toContainText(
      '最后一段文字',
    );

    // Click bottom heading in left outline -> highlight must stay on "底部章节" after scroll alignment settles
    const bottomTocBtn = page.getByTestId('toc-list').getByRole('button', { name: '底部章节' });
    await bottomTocBtn.click();
    await expect(bottomTocBtn).toHaveClass(/active/);
    await expect(page.locator('.typeveil-source-host .cm-line.cm-focus-active-line')).toContainText(
      '底部章节',
    );
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
    await expect(bottomTocBtn).toHaveClass(/active/);
  });

  test('restores open saved tabs and hot-exited dirty untitled draft in order on reload', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // 1. Open workspace folder and two pre-seeded files, then activate the first tab
    await page.keyboard.press('Control+Shift+O');
    await expect(page.getByTestId('file-tree')).toBeVisible();
    await page.getByTestId('file-tree').getByRole('button', { name: /Welcome\.md/ }).click();
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Welcome.md');
    await page.getByTestId('file-tree').getByRole('button', { name: /Notes\.md/ }).click();
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Notes.md');

    await page.getByTestId('open-tabs-bar').getByRole('tab', { name: /Welcome\.md/ }).click();
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Welcome.md');

    await expect
      .poll(async () =>
        page.evaluate(() => {
          const raw = localStorage.getItem('typeveil:sessionV1');
          if (!raw) return null;
          const parsed = JSON.parse(raw) as {
            activeEntryId: string | null;
            entries: Array<{ entryId: string; path: string | null }>;
          };
          return {
            paths: parsed.entries.map((e) => e.path),
            activePath:
              parsed.entries.find((e) => e.entryId === parsed.activeEntryId)?.path ?? null,
          };
        }),
      )
      .toEqual({
        paths: ['/workspace/Welcome.md', '/workspace/Notes.md'],
        activePath: '/workspace/Welcome.md',
      });

    // Reload -> restores both saved tabs in exact order with Welcome.md active
    await page.reload();
    await expect(page.getByTestId('open-tabs-bar').getByTestId('doc-tab')).toHaveCount(2);
    await expect(page.getByTestId('open-tabs-bar').getByTestId('doc-tab').nth(0)).toContainText(
      'Welcome.md',
    );
    await expect(page.getByTestId('open-tabs-bar').getByTestId('doc-tab').nth(1)).toContainText(
      'Notes.md',
    );
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Welcome.md');
    await expect(page.locator('.typeveil-prosemirror h1')).toHaveText('Typeveil');

    // 2. Create a dirty Untitled tab and trigger Ctrl+Q -> Hot Exit persists session + draft BEFORE confirmForceClose
    await page.keyboard.press('Control+n');
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Untitled.md');
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.type('# Hot Exited Draft');
    await expect(page.getByTestId('dirty-indicator')).toBeVisible();

    await page.evaluate(() => {
      const w = window as unknown as {
        __TYPEVEIL_MOCK_FORCE_CLOSED__?: number;
        __TYPEVEIL_SESSION_AT_FORCE_CLOSE__?: string | null;
      };
      let current = w.__TYPEVEIL_MOCK_FORCE_CLOSED__ ?? 0;
      w.__TYPEVEIL_SESSION_AT_FORCE_CLOSE__ = null;
      Object.defineProperty(w, '__TYPEVEIL_MOCK_FORCE_CLOSED__', {
        configurable: true,
        get() {
          return current;
        },
        set(next: number) {
          current = next;
          w.__TYPEVEIL_SESSION_AT_FORCE_CLOSE__ = localStorage.getItem('typeveil:sessionV1');
        },
      });
    });

    await page.keyboard.press('Control+q');
    await expect.poll(async () =>
      page.evaluate(
        () =>
          (window as unknown as { __TYPEVEIL_MOCK_FORCE_CLOSED__?: number })
            .__TYPEVEIL_MOCK_FORCE_CLOSED__ ?? 0,
      ),
    ).toBe(1);

    const closeSnapshot = await page.evaluate(() => {
      const w = window as unknown as {
        __TYPEVEIL_SESSION_AT_FORCE_CLOSE__?: string | null;
      };
      const parsed = w.__TYPEVEIL_SESSION_AT_FORCE_CLOSE__
        ? (JSON.parse(w.__TYPEVEIL_SESSION_AT_FORCE_CLOSE__) as {
            activeEntryId: string | null;
            entries: Array<{ entryId: string; path: string | null; draftId: string | null }>;
          })
        : null;
      return parsed
        ? {
            paths: parsed.entries.map((e) => e.path),
            lastHasDraft: Boolean(parsed.entries[2]?.draftId),
            activeIsUntitled:
              parsed.entries.find((e) => e.entryId === parsed.activeEntryId)?.path === null,
          }
        : null;
    });

    expect(closeSnapshot).toEqual({
      paths: ['/workspace/Welcome.md', '/workspace/Notes.md', null],
      lastHasDraft: true,
      activeIsUntitled: true,
    });
  });

  test('codeblock footer language badge stays below last code line without overlapping text', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', {
        value: 'Win32',
        configurable: true,
      });
    });
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    await page.keyboard.press('Control+n');
    await page.locator('.typeveil-prosemirror').click();
    await page.keyboard.type('```json');
    await page.keyboard.press('Enter');

    const block = page.locator('.typeveil-codeblock[data-code-lang="json"]');
    await expect(block).toBeVisible();
    await page.keyboard.type(
      '  "url": "https://example.com/platform/very-long-endpoint-url-path",',
    );
    await page.keyboard.press('Enter');
    await page.keyboard.type(
      '  "git": "https://git.example.com/analyst/matrix-testcase-long-repo.git"',
    );

    await block.hover();
    const footer = block.locator('.typeveil-codeblock-footer');
    await expect(footer).toHaveCSS('opacity', '1');

    const [blockBox, lastLineBox, footerBox] = await Promise.all([
      block.boundingBox(),
      block.locator('.cm-line').last().boundingBox(),
      footer.boundingBox(),
    ]);
    expect(blockBox).not.toBeNull();
    expect(lastLineBox).not.toBeNull();
    expect(footerBox).not.toBeNull();
    expect(lastLineBox!.y + lastLineBox!.height).toBeLessThanOrEqual(footerBox!.y);
    expect(footerBox!.y + footerBox!.height).toBeLessThanOrEqual(blockBox!.y + blockBox!.height);
    expect(footerBox!.x + footerBox!.width).toBeLessThanOrEqual(blockBox!.x + blockBox!.width);

    await block.locator('.typeveil-codeblock-lang').click();
    await expect(block.locator('.typeveil-codeblock-lang-menu')).toBeVisible();
    const [focusedLastLineBox, focusedFooterBox] = await Promise.all([
      block.locator('.cm-line').last().boundingBox(),
      footer.boundingBox(),
    ]);
    expect(focusedLastLineBox!.y + focusedLastLineBox!.height).toBeLessThanOrEqual(
      focusedFooterBox!.y,
    );
  });

  test('inline mark ArrowRight/ArrowLeft escapes and re-enters bold/italic like Typora and collapses live syntax markers', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', {
        value: 'Win32',
        configurable: true,
      });
    });
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    await page.keyboard.press('Control+n');
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.insertText('**豆腐干**\n\n*斜体*\n\n前面**居中**后面\n\n**开头**');
    await page.keyboard.press('Control+/');
    await expect(page.locator('.typeveil-prosemirror strong', { hasText: '豆腐干' })).toBeVisible();

    const setCaretAtText = async (selector: string, text: string, offset: number) => {
      await page.locator(selector, { hasText: text }).first().click();
      await page.evaluate(
        ({ sel, txt, off }) => {
          const el = Array.from(document.querySelectorAll(sel)).find((n) => n.textContent === txt);
          if (!el) throw new Error(`Element not found: ${sel} (${txt})`);
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const textNode = walker.nextNode();
          if (!textNode) throw new Error(`Text node not found in ${sel}`);
          const range = document.createRange();
          range.setStart(textNode, off);
          range.collapse(true);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        },
        { sel: selector, txt: text, off: offset },
      );
    };

    // 1. Trailing bold: **豆腐干|** -> ArrowRight collapses ** & escapes; ArrowLeft re-enters; typing after escape stays plain
    await setCaretAtText('.typeveil-prosemirror strong', '豆腐干', 3);
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-strong')).toHaveCount(1);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-strong')).toHaveCount(0);
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-strong')).toHaveCount(1);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-strong')).toHaveCount(0);
    await page.keyboard.type('尾字');
    await expect(page.locator('.typeveil-prosemirror strong', { hasText: '豆腐干' })).toHaveText('豆腐干');
    await expect(page.locator('.typeveil-prosemirror p').nth(0)).toHaveText('豆腐干尾字');

    // 2. Trailing italic: *斜体|* -> ArrowRight collapses * & escapes to plain text
    await setCaretAtText('.typeveil-prosemirror em', '斜体', 2);
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-em')).toHaveCount(1);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-em')).toHaveCount(0);
    await page.keyboard.type('后');
    await expect(page.locator('.typeveil-prosemirror em', { hasText: '斜体' })).toHaveText('斜体');
    await expect(page.locator('.typeveil-prosemirror p').nth(1)).toHaveText('斜体后');

    // 3. Mid-paragraph bold: 前面**居中|**后面 -> ArrowRight stops outside ** before 后面 (does not skip 后)
    await setCaretAtText('.typeveil-prosemirror strong', '居中', 2);
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-strong')).toHaveCount(1);
    await page.keyboard.press('ArrowRight');
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-strong')).toHaveCount(0);
    await page.keyboard.type('中');
    await expect(page.locator('.typeveil-prosemirror strong', { hasText: '居中' })).toHaveText('居中');
    await expect(page.locator('.typeveil-prosemirror p').nth(2)).toHaveText('前面居中中后面');

    // 4. Start-of-paragraph bold: **|开头** -> ArrowLeft collapses ** & escapes before bold
    await setCaretAtText('.typeveil-prosemirror strong', '开头', 0);
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-strong')).toHaveCount(1);
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-strong')).toHaveCount(0);
    await page.keyboard.type('前');
    await expect(page.locator('.typeveil-prosemirror strong', { hasText: '开头' })).toHaveText('开头');
    await expect(page.locator('.typeveil-prosemirror p').nth(3)).toHaveText('前开头');
  });

  test('covers link escape/popover dismiss, nested inline markers, table Mod+Enter col0 focus, block escape, inline math arrows/undo, and non-overlapping copy/html/table overlays', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', {
        value: 'Win32',
        configurable: true,
      });
    });
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    const setCaretAtText = async (selector: string, text: string, offset: number) => {
      await page.locator(selector, { hasText: text }).first().click();
      await page.evaluate(
        ({ sel, txt, off }) => {
          const el = Array.from(document.querySelectorAll(sel)).find((n) => n.textContent === txt);
          if (!el) throw new Error(`Element not found: ${sel} (${txt})`);
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const textNode = walker.nextNode();
          if (!textNode) throw new Error(`Text node not found in ${sel}`);
          const range = document.createRange();
          range.setStart(textNode, off);
          range.collapse(true);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        },
        { sel: selector, txt: text, off: offset },
      );
    };

    // 1. Link trailing ArrowRight escape + popover hides + Escape dismiss memory + nested bold/italic tokens + left-edge symmetry + inline HTML toolbar above text
    await page.keyboard.press('Control+n');
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.insertText(
      '[文档](https://example.com)\n\n**bold *italic***\n\nfoo **bold**\n\n<details><summary>展开标题</summary>内容</details>\n\n前 $x^2$ 后',
    );
    await page.keyboard.press('Control+/');

    // Link escape
    await setCaretAtText('.typeveil-prosemirror a', '文档', 2);
    await expect(page.getByTestId('link-popover')).toBeVisible();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByTestId('link-popover')).toBeHidden();
    await page.keyboard.type('纯文本');
    await expect(page.locator('.typeveil-prosemirror a', { hasText: '文档' })).toHaveText('文档');
    await expect(page.locator('.typeveil-prosemirror p').nth(0)).toHaveText('文档纯文本');

    // Link Escape dismiss memory inside same link
    await setCaretAtText('.typeveil-prosemirror a', '文档', 1);
    await expect(page.getByTestId('link-popover')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('link-popover')).toBeHidden();
    await page.keyboard.press('ArrowLeft');
    await expect(page.getByTestId('link-popover')).toBeHidden();

    // Nested **bold *italic*** emits non-duplicated open/close delimiter attributes
    await setCaretAtText('.typeveil-prosemirror em', 'italic', 3);
    const nestedAttrs = await page.evaluate(() => {
      const spans = Array.from(document.querySelectorAll('.typeveil-prosemirror .typeveil-active-mark'));
      return spans.map((el) => ({
        text: el.textContent,
        open: el.getAttribute('data-mark-open'),
        close: el.getAttribute('data-mark-close'),
      }));
    });
    expect(nestedAttrs).toEqual([
      { text: 'bold ', open: '**', close: null },
      { text: 'italic', open: '*', close: '***' },
    ]);

    // Non-start foo **b|old** -> 1st ArrowLeft stays inside **|bold**; 2nd ArrowLeft escapes outside
    await setCaretAtText('.typeveil-prosemirror strong', 'bold', 1);
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-strong')).toHaveCount(1);
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-strong')).toHaveCount(0);
    await page.keyboard.type('Y');
    await expect(page.locator('.typeveil-prosemirror p').nth(2).locator('strong')).toHaveText('bold');
    await expect(page.locator('.typeveil-prosemirror p').nth(2)).toHaveText('foo Ybold');

    // Block HTML <details> toolbar floats above the block without covering its <summary> header
    const blockHtml = page.locator('.typeveil-html-node.typeveil-html-block').first();
    await blockHtml.hover();
    const [summaryBox, htmlBtnBox] = await Promise.all([
      blockHtml.locator('summary').boundingBox(),
      blockHtml.locator('.typeveil-html-edit-btn').boundingBox(),
    ]);
    expect(summaryBox).not.toBeNull();
    expect(htmlBtnBox).not.toBeNull();
    expect(htmlBtnBox!.y + htmlBtnBox!.height).toBeLessThanOrEqual(summaryBox!.y + 1);

    // Inline math ArrowRight exit + single-step Undo
    await page.locator('.typeveil-math-inline').first().click();
    const inlineMathInput = page.locator('.typeveil-math-inline-input');
    await expect(inlineMathInput).toBeVisible();
    await inlineMathInput.fill('y^3');
    await page.keyboard.press('ArrowRight');
    await expect(inlineMathInput).toHaveCount(0);
    await expect(page.locator('.typeveil-math-inline').first()).toHaveAttribute('data-latex', 'y^3');
    await page.keyboard.press('Control+z');
    await expect(page.locator('.typeveil-math-inline').first()).toHaveAttribute('data-latex', 'x^2');

    // 2. Trailing math block Escape & ArrowDown exit without infinite re-entry loop
    await page.keyboard.press('Control+n');
    await page.locator('.typeveil-prosemirror').click();
    await page.keyboard.type('$$');
    await page.keyboard.press('Enter');
    const mathBlockTextarea = page.locator('.typeveil-math-block-textarea');
    await expect(mathBlockTextarea).toBeVisible();
    await mathBlockTextarea.fill('a^2 + b^2');
    await page.keyboard.press('Escape');
    await expect(mathBlockTextarea).toBeHidden();
    await page.keyboard.type('公式后正文');
    await expect(page.locator('.typeveil-prosemirror')).toContainText('公式后正文');

    // 3. Trailing codeblock copy button sits in footer (below line 1) & ArrowDown exits cleanly
    await page.keyboard.press('Control+n');
    await page.locator('.typeveil-prosemirror').click();
    await page.keyboard.type('```json');
    await page.keyboard.press('Enter');
    const codeBlock = page.locator('.typeveil-codeblock[data-code-lang="json"]');
    await expect(codeBlock).toBeVisible();
    await page.keyboard.type('"url": "https://example.com/very-long-first-line-should-not-be-covered"');
    await codeBlock.hover();
    const [firstLineBox, copyBtnBox] = await Promise.all([
      codeBlock.locator('.cm-line').first().boundingBox(),
      codeBlock.locator('.typeveil-codeblock-copy-btn').boundingBox(),
    ]);
    expect(firstLineBox).not.toBeNull();
    expect(copyBtnBox).not.toBeNull();
    expect(firstLineBox!.y + firstLineBox!.height).toBeLessThanOrEqual(copyBtnBox!.y);

    await codeBlock.locator('.cm-content').click();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.type('代码后正文');
    await expect(page.locator('.typeveil-prosemirror')).toContainText('代码后正文');

    // 4. First-block table toolbar never covers header & Control+Enter from col 0 focuses new row col 0
    await page.keyboard.press('Control+n');
    await page.locator('.typeveil-prosemirror').click();
    await page.keyboard.type('| A | B |');
    await page.keyboard.press('Enter');
    const table = page.locator('.typeveil-prosemirror table');
    await expect(table).toBeVisible();
    const toolbar = page.getByTestId('table-toolbar');
    await expect(toolbar).toBeVisible();
    const [thBox, toolbarBox] = await Promise.all([
      table.locator('th').first().boundingBox(),
      toolbar.boundingBox(),
    ]);
    expect(thBox).not.toBeNull();
    expect(toolbarBox).not.toBeNull();
    const noOverlap =
      toolbarBox!.y + toolbarBox!.height <= thBox!.y + 1 ||
      toolbarBox!.y >= thBox!.y + thBox!.height - 1;
    expect(noOverlap).toBe(true);

    // Body cell (row 1, col 0): Control+Enter inserts row 2 and focuses (row 2, col 0) in one transaction
    await table.locator('td').first().click();
    await page.keyboard.press('Control+Enter');
    await page.keyboard.type('R2C0');
    await expect(table.locator('td').nth(2)).toHaveText('R2C0');
    await expect(table.locator('td').nth(1)).toHaveText('');
    // Narrow viewport (<=720px): toolbar stays within left edge and never overlaps header
    await page.setViewportSize({ width: 640, height: 800 });
    await table.locator('th').first().click();
    const [narrowThBox, narrowTableBox, narrowToolbarBox] = await Promise.all([
      table.locator('th').first().boundingBox(),
      table.boundingBox(),
      toolbar.boundingBox(),
    ]);
    expect(narrowThBox).not.toBeNull();
    expect(narrowTableBox).not.toBeNull();
    expect(narrowToolbarBox).not.toBeNull();
    expect(narrowToolbarBox!.x).toBeGreaterThanOrEqual(0);
    const narrowNoOverlap =
      narrowToolbarBox!.y + narrowToolbarBox!.height <= narrowThBox!.y + 1 ||
      narrowToolbarBox!.y >= narrowTableBox!.y + narrowTableBox!.height - 1;
    expect(narrowNoOverlap).toBe(true);
  });

  test('handles Typora-style list Backspace without leaving empty list items or swallowing into previous item', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // 1. Empty preceding item (5. empty + 6. |text): Backspace moves text straight onto 5.
    //    Next Backspace at 5. |text lifts cleanly to top-level paragraph (never 2nd <p> inside 4.).
    await page.keyboard.press('Control+n');
    await page.locator('.typeveil-prosemirror').click();
    await page.keyboard.type('4. 测试');
    await page.keyboard.press('Enter');
    await page.keyboard.type('x');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('是的方式飞');

    // Clear "x" in item 5 so item 5 is empty
    const li5P = page.locator('.typeveil-prosemirror ol > li').nth(1).locator('p');
    await li5P.click();
    await page.keyboard.press('End');
    await page.keyboard.press('Backspace');

    // Caret at start of item 6 ("是的方式飞") -> Backspace #1 moves directly onto 5.
    const li6P = page.locator('.typeveil-prosemirror ol > li').nth(2).locator('p');
    await li6P.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Backspace');

    const olItems = page.locator('.typeveil-prosemirror ol > li');
    await expect(olItems).toHaveCount(2);
    await expect(olItems.nth(1)).toHaveAttribute('data-label', '5.');
    await expect(olItems.nth(1).locator('p')).toHaveCount(1);
    await expect(olItems.nth(1).locator('p')).toHaveText('是的方式飞');

    // Backspace #2 at start of 5. |是的方式飞 lifts out of <ol> into normal paragraph
    await page.keyboard.press('Backspace');
    await expect(olItems).toHaveCount(1);
    await expect(olItems.nth(0).locator('p')).toHaveCount(1);
    await expect(olItems.nth(0).locator('p')).toHaveText('测试');
    await expect(page.locator('.typeveil-prosemirror > p', { hasText: '是的方式飞' })).toHaveCount(1);

    // 2. Empty parent item + nested bullet (`5.\n   - |是的方式飞`): Backspace promotes directly to 5. |是的方式飞
    await page.keyboard.press('Control+n');
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.insertText('4. 测试\n5.\n   - 是的方式飞\n   - 保留子项');
    await page.keyboard.press('Control+/');

    const nestedFirstP = page.locator('.typeveil-prosemirror ol > li').nth(1).locator('ul > li').first().locator('p');
    await nestedFirstP.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Backspace');

    const ol2Items = page.locator('.typeveil-prosemirror ol > li');
    await expect(ol2Items).toHaveCount(2);
    await expect(ol2Items.nth(1).locator('> p')).toHaveCount(1);
    await expect(ol2Items.nth(1).locator('> p')).toHaveText('是的方式飞');
    await expect(ol2Items.nth(1).locator('ul > li')).toHaveCount(1);
    await expect(ol2Items.nth(1).locator('ul > li p')).toHaveText('保留子项');

    // 3. Multi-paragraph item with empty first <p> (`5. <br />\n\n   是的方式飞`):
    //    Backspace #1 collapses to 5. |是的方式飞, Backspace #2 exits list cleanly to top-level <p>
    await page.keyboard.press('Control+n');
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.insertText('4. 测试\n5. <br />\n\n   是的方式飞');
    await page.keyboard.press('Control+/');

    const secondParaInLi5 = page.locator('.typeveil-prosemirror ol > li').nth(1).locator('p').nth(1);
    await secondParaInLi5.click();
    await page.keyboard.press('Home');
    await page.keyboard.press('Backspace');
    await expect(page.locator('.typeveil-prosemirror ol > li')).toHaveCount(2);
    await expect(page.locator('.typeveil-prosemirror ol > li').nth(1).locator('p')).toHaveCount(1);
    await expect(page.locator('.typeveil-prosemirror ol > li').nth(1).locator('p')).toHaveText('是的方式飞');

    await page.keyboard.press('Backspace');
    await expect(page.locator('.typeveil-prosemirror ol > li')).toHaveCount(1);
    await expect(page.locator('.typeveil-prosemirror > p', { hasText: '是的方式飞' })).toHaveCount(1);
  });

  test('covers review fixes: adjacent block focus, nested blockquote escape, nested mark step-in, 1-char ArrowLeft, directional inline math, and link Esc with FindBar', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'platform', {
        value: 'Win32',
        configurable: true,
      });
    });
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    const setCaretAtText = async (selector: string, text: string, offset: number) => {
      await page.locator(selector, { hasText: text }).first().click();
      await page.evaluate(
        ({ sel, txt, off }) => {
          const el = Array.from(document.querySelectorAll(sel)).find((n) => n.textContent === txt);
          if (!el) throw new Error(`Element not found: ${sel} (${txt})`);
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          const textNode = walker.nextNode();
          if (!textNode) throw new Error(`Text node not found in ${sel}`);
          const range = document.createRange();
          range.setStart(textNode, off);
          range.collapse(true);
          const selection = window.getSelection();
          selection?.removeAllRanges();
          selection?.addRange(range);
        },
        { sel: selector, txt: text, off: offset },
      );
    };

    // 1. Adjacent code_block -> math_block ArrowDown keeps math textarea focused & editable
    await page.keyboard.press('Control+n');
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.insertText(
      '```js\nconst a = 1;\n```\n\n$$\nx^2\n$$\n\n上一段\n\n> ```js\n> const q = 2;\n> ```\n\n下一段',
    );
    await page.keyboard.press('Control+/');

    const firstCm = page.locator('.typeveil-codeblock .cm-content').first();
    await firstCm.click();
    await page.keyboard.press('ArrowDown');
    const mathTextarea = page.locator('.typeveil-math-block-textarea').first();
    await expect(mathTextarea).toBeVisible();
    await expect(mathTextarea).toBeFocused();
    await page.keyboard.type('+1');
    await expect(mathTextarea).toHaveValue('x^2+1');

    // 2. Nested blockquote > code_block: ArrowUp escapes above blockquote, ArrowDown escapes below blockquote
    const quotedCm = page.locator('.typeveil-prosemirror blockquote .typeveil-codeblock .cm-content').first();
    await quotedCm.click();
    await page.keyboard.press('ArrowUp');
    await page.keyboard.type('顶');
    await expect(page.locator('.typeveil-prosemirror > p', { hasText: '上一段' })).toContainText('顶');

    await quotedCm.click();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.type('底');
    await expect(page.locator('.typeveil-prosemirror > p', { hasText: '下一段' })).toContainText('底');

    // 3. Nested **hello *world*** step-in + 1-char foo **x** ArrowLeft + directional inline math + FindBar Esc
    await page.keyboard.press('Control+n');
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.insertText(
      '**hello *world***\n\nfoo **x**\n\n左 $x+y$ 中 $a+b$ 右\n\n[链接](https://example.com)',
    );
    await page.keyboard.press('Control+/');

    // Step right from end of "hello " into "*world*" -> both ** and * reveal immediately
    await setCaretAtText('.typeveil-prosemirror strong', 'hello ', 6);
    await page.keyboard.press('ArrowRight');
    const emOpen = await page
      .locator('.typeveil-prosemirror em .typeveil-active-mark, .typeveil-prosemirror .typeveil-active-mark-em')
      .first()
      .getAttribute('data-mark-open');
    expect(emOpen).toBe('*');

    // Single-grapheme foo **x** -> ArrowLeft from right edge stops INSIDE **|x** first
    await setCaretAtText('.typeveil-prosemirror strong', 'x', 1);
    await page.keyboard.press('ArrowLeft');
    await expect(page.locator('.typeveil-prosemirror .typeveil-active-mark-strong')).toHaveCount(1);
    await page.keyboard.type('A');
    await expect(page.locator('.typeveil-prosemirror p').nth(1).locator('strong')).toHaveText('Ax');

    // Directional inline math entry from left -> caret lands at start (0), not end
    await page.locator('.typeveil-prosemirror p').nth(2).click();
    await page.evaluate(() => {
      const p = document.querySelectorAll('.typeveil-prosemirror p')[2];
      const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
      const firstText = walker.nextNode();
      if (!firstText) throw new Error('Missing leading text node before inline math');
      const range = document.createRange();
      range.setStart(firstText, firstText.textContent?.length ?? 0);
      range.collapse(true);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    });
    await page.keyboard.press('ArrowRight');
    const mathInput = page.locator('.typeveil-math-inline-input');
    await expect(mathInput).toBeVisible();
    const selStart = await mathInput.evaluate((el) => (el as HTMLInputElement).selectionStart);
    expect(selStart).toBe(0);
    await mathInput.fill('z+1');
    // Directly clicking second inline math commits first cleanly without re-entrant dispatch error
    await page.locator('.typeveil-math-inline').nth(1).click();
    await expect(page.locator('.typeveil-math-inline').first()).toHaveAttribute('data-latex', 'z+1');

    // Link popover + FindBar: Escape closes FindBar first without stealing focus or hiding link popover prematurely
    await setCaretAtText('.typeveil-prosemirror a', '链接', 1);
    await expect(page.getByTestId('link-popover')).toBeVisible();
    await page.keyboard.press('Control+f');
    await expect(page.getByTestId('find-replace-bar')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('find-replace-bar')).toHaveCount(0);
    await expect(page.getByTestId('link-popover')).toBeVisible();
  });

  test('copies only selected slice as rich HTML in rich and source modes and falls back explicitly when collapsed', async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const captured: Array<{ html: string; plain: string }> = [];
      (window as unknown as { __CAPTURED_COPIES__?: typeof captured }).__CAPTURED_COPIES__ = captured;
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          async write(items: ClipboardItem[]) {
            const first = items[0];
            const htmlBlob = first?.types.includes('text/html') ? await first.getType('text/html') : null;
            const plainBlob = first?.types.includes('text/plain') ? await first.getType('text/plain') : null;
            captured.push({
              html: htmlBlob ? await htmlBlob.text() : '',
              plain: plainBlob ? await plainBlob.text() : '',
            });
          },
          async writeText(text: string) {
            captured.push({ html: text, plain: text });
          },
        },
      });
    });

    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    // Create a fresh doc with secret top/bottom paragraphs and formatted middle paragraph
    await page.keyboard.press('Control+n');
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.insertText(
      'TOP_PRIVATE_SECRET\n\n公开 **加粗重点** 段落\n\nBOTTOM_PRIVATE_SECRET',
    );

    // 1. Source mode selection copy: select only the middle line
    await page.evaluate(() => {
      const lines = document.querySelectorAll('.typeveil-source-host .cm-line');
      const midLine = lines[2];
      if (!midLine) throw new Error('Missing middle source line');
      const range = document.createRange();
      range.selectNodeContents(midLine);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    await page.keyboard.press('Control+Shift+C');
    await expect(page.getByTestId('statusbar')).toContainText('已复制选中内容为富文本 HTML');
    const sourceCopy = await page.evaluate(
      () => (window as unknown as { __CAPTURED_COPIES__: Array<{ html: string; plain: string }> }).__CAPTURED_COPIES__.at(-1),
    );
    expect(sourceCopy?.html).toContain('<strong>加粗重点</strong>');
    expect(sourceCopy?.html).not.toContain('TOP_PRIVATE_SECRET');
    expect(sourceCopy?.html).not.toContain('BOTTOM_PRIVATE_SECRET');
    expect(sourceCopy?.plain).toBe('公开 **加粗重点** 段落');

    // 2. Switch to Rich mode and select only the middle paragraph
    await page.keyboard.press('Control+/');
    await expect(page.locator('.typeveil-prosemirror p')).toHaveCount(3);
    await page.evaluate(() => {
      const midP = document.querySelectorAll('.typeveil-prosemirror p')[1];
      if (!midP) throw new Error('Missing middle rich paragraph');
      const range = document.createRange();
      range.selectNodeContents(midP);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
    });
    await page.keyboard.press('Control+Shift+C');
    await expect(page.getByTestId('statusbar')).toContainText('已复制选中内容为富文本 HTML');
    const richSelectionCopy = await page.evaluate(
      () => (window as unknown as { __CAPTURED_COPIES__: Array<{ html: string; plain: string }> }).__CAPTURED_COPIES__.at(-1),
    );
    expect(richSelectionCopy?.html).toContain('<strong>加粗重点</strong>');
    expect(richSelectionCopy?.html).not.toContain('TOP_PRIVATE_SECRET');
    expect(richSelectionCopy?.html).not.toContain('BOTTOM_PRIVATE_SECRET');
    expect(richSelectionCopy?.plain).toContain('**加粗重点**');
    expect(richSelectionCopy?.plain).not.toContain('TOP_PRIVATE_SECRET');

    // 3. Collapsed selection falls back explicitly to full document
    await page.locator('.typeveil-prosemirror p').first().click();
    await page.keyboard.press('Control+Shift+C');
    await expect(page.getByTestId('statusbar')).toContainText('未选中内容，已复制整篇文档为富文本 HTML');
    const fullDocCopy = await page.evaluate(
      () => (window as unknown as { __CAPTURED_COPIES__: Array<{ html: string; plain: string }> }).__CAPTURED_COPIES__.at(-1),
    );
    expect(fullDocCopy?.html).toContain('TOP_PRIVATE_SECRET');
    expect(fullDocCopy?.html).toContain('BOTTOM_PRIVATE_SECRET');
  });

  test('supports YAML Front Matter editing without outline pollution, live [TOC] block, and #anchor navigation', async ({
    page,
  }) => {
    await page.goto('/');
    await expect(page.locator('.typeveil-prosemirror h1')).toBeVisible();

    await page.keyboard.press('Control+n');
    await page.keyboard.press('Control+/');
    await page.locator('.typeveil-source-host .cm-content').click();
    await page.keyboard.insertText(
      [
        '---',
        'title: 架构文档',
        '# yaml-comment',
        'author: typeveil',
        '---',
        '',
        '[TOC]',
        '',
        '# 总览',
        '',
        '跳转至 [目标章节](#目标章节)',
        '',
        '## 目标章节',
        '',
        '正文内容。',
      ].join('\n'),
    );
    await page.keyboard.press('Control+/');

    // 1. YAML renders in dedicated card, and Outline sidebar skips YAML keys/comments cleanly
    const fmTextarea = page.getByTestId('frontmatter-textarea');
    await expect(fmTextarea).toBeVisible();
    await expect(fmTextarea).toHaveValue('title: 架构文档\n# yaml-comment\nauthor: typeveil');

    const sidebarTocTexts = await page.getByTestId('toc-list').locator('.toc-btn').allTextContents();
    expect(sidebarTocTexts).toEqual(['总览', '目标章节']);

    // Edit YAML in rich mode -> round-trips back to source mode intact
    await fmTextarea.fill('title: 架构文档 v2\nauthor: typeveil');
    await page.keyboard.press('Control+/');
    await expect(page.locator('.typeveil-source-host .cm-content')).toContainText('title: 架构文档 v2');
    await expect(page.locator('.typeveil-source-host .cm-content')).toContainText('[TOC]');
    await page.keyboard.press('Control+/');

    // 2. Inline [TOC] block renders live headings & updates when a new heading is added
    const inlineToc = page.getByTestId('inline-toc-block');
    await expect(inlineToc).toBeVisible();
    await expect(inlineToc.locator('a.typeveil-toc-link')).toHaveText(['总览', '目标章节']);

    // 3. Clicking internal #anchor link opens popover with enabled jump button (↗) & navigates to target heading
    await page.locator('.typeveil-prosemirror a[href="#目标章节"]').click();
    await expect(page.getByTestId('link-popover')).toBeVisible();
    await expect(page.getByTestId('link-popover-open')).toBeEnabled();
    await page.getByTestId('link-popover-open').click();
    await expect(page.getByTestId('toc-list').locator('.toc-btn.active')).toHaveText('目标章节');

    // 4. Typing `[toc]` + Enter in a fresh doc creates live inline [TOC] block
    await page.keyboard.press('Control+n');
    await page.locator('.typeveil-prosemirror').click();
    await page.keyboard.type('[toc]');
    await page.keyboard.press('Enter');
    await expect(page.getByTestId('inline-toc-block')).toBeVisible();
    await page.keyboard.type('# 动态新增标题');
    await expect(page.getByTestId('inline-toc-block').locator('a.typeveil-toc-link')).toHaveText([
      '动态新增标题',
    ]);
  });
});
