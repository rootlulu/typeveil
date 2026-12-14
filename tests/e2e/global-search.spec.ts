import { expect, test } from '@playwright/test';

test.describe('VS Code-style global folder search', () => {
  test('supports subfolder scoping, persistent tab state, FindReplaceBar coexistence, Esc clear, external picker, dirty fusion, and hidden-URL guard', async ({
    page,
  }) => {
    await page.goto('/');

    await page.evaluate(() => {
      const hooks = window.__TYPEVEIL_TEST_HOOKS__;
      hooks?.putMockFile(
        '/workspace/docs/sub/Guide.md',
        '# 子目录指南\n\n这里有 uniqueTarget 关键字。\n\n详见 [说明链接](https://hiddenUrlTarget.example.com) 和普通段落。\n',
      );
      hooks?.putMockFile(
        '/workspace/RootDoc.md',
        '# 根目录文档\n\n根目录也有 uniqueTarget 和 uniqueTarget_extra。\n',
      );
      hooks?.putMockFile(
        '/external-vault/VaultNote.md',
        '# 外部知识库\n\n跨文件夹命中 vaultNeedle 正文，也有另一处 findBarWord 词。\n',
      );
      hooks?.setMockPickedSearchFolder?.('/external-vault');
    });

    // Open workspace folder
    await page.keyboard.press('Control+Shift+O');
    await expect(page.getByTestId('file-tree')).toBeVisible();

    // 1. Right-click `docs` subfolder -> "在此文件夹中搜索"
    await page.getByTestId('file-tree').getByRole('button', { name: 'docs' }).click({ button: 'right' });
    await expect(page.getByTestId('folder-ctx-search-here')).toBeVisible();
    await page.getByTestId('folder-ctx-search-here').click();

    await expect(page.getByTestId('global-search-pane')).toBeVisible();
    await expect(page.getByTestId('global-search-scope')).toContainText('workspace/docs');

    await page.getByTestId('global-search-input').fill('uniqueTarget');
    await expect(page.getByTestId('global-search-file-group')).toHaveCount(1);
    await expect(page.getByTestId('global-search-file-group')).toContainText('Guide.md');

    // Reset scope to full workspace -> both Guide.md and RootDoc.md match (3 hits)
    await page.getByTestId('global-search-reset-scope').click();
    await expect(page.getByTestId('global-search-scope')).toContainText('workspace');
    await expect(page.getByTestId('global-search-file-group')).toHaveCount(2);
    await expect(page.getByTestId('global-search-match-item')).toHaveCount(3);

    // Toggle wholeWord -> 2 matches; switch to Files tab and back -> wholeWord state MUST persist!
    await page.getByTestId('global-search-whole-word-btn').click();
    await expect(page.getByTestId('global-search-match-item')).toHaveCount(2);
    await page.getByTestId('drawer-tab-files').click();
    await page.getByTestId('drawer-tab-search').click();
    await expect(page.getByTestId('global-search-whole-word-btn')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByTestId('global-search-match-item')).toHaveCount(2);
    await page.getByTestId('global-search-whole-word-btn').click();

    // 2. Focus `docs` folder button and press Ctrl+Shift+F -> locks scope to docs without clobbering query
    await page.getByTestId('drawer-tab-files').click();
    const docsBtn = page.getByTestId('file-tree').getByRole('button', { name: 'docs' });
    await docsBtn.click();
    await page.keyboard.press('Control+Shift+F');
    await expect(page.getByTestId('global-search-pane')).toBeVisible();
    await expect(page.getByTestId('global-search-scope')).toContainText('workspace/docs');
    await expect(page.getByTestId('global-search-input')).toHaveValue('uniqueTarget');
    await expect(page.getByTestId('global-search-file-group')).toHaveCount(1);

    // 3. Pick external folder -> search & click -> highlights with independent jump deco, Esc clears it
    await page.getByTestId('global-search-pick-folder').click();
    await expect(page.getByTestId('global-search-scope')).toContainText('external-vault');
    await page.getByTestId('global-search-input').fill('vaultNeedle');
    await expect(page.getByTestId('global-search-file-group')).toHaveCount(1);
    await expect(page.getByTestId('global-search-file-group')).toContainText('VaultNote.md');

    await page.getByTestId('global-search-match-item').first().click();
    await expect(page.getByTestId('titlebar-filename')).toHaveText('VaultNote.md');
    await expect(page.locator('.typeveil-prosemirror .typeveil-global-jump-match')).toHaveText(
      'vaultNeedle',
    );
    // Esc clears transient jump highlight when FindReplaceBar is closed
    await page.keyboard.press('Escape');
    await expect(page.locator('.typeveil-prosemirror .typeveil-global-jump-match')).toHaveCount(0);

    // 4. Coexistence with FindReplaceBar: open Ctrl+F for findBarWord, click global match vaultNeedle ->
    // FindReplaceBar keeps findBarWord, 1st Esc closes FindReplaceBar, 2nd Esc clears global jump highlight!
    await page.keyboard.press('Control+f');
    await expect(page.getByTestId('find-replace-bar')).toBeVisible();
    await page.getByTestId('find-input').fill('findBarWord');
    await expect(page.getByTestId('find-count')).toHaveText('1 / 1');

    await page.getByTestId('global-search-match-item').first().click();
    await expect(page.getByTestId('find-input')).toHaveValue('findBarWord');
    await expect(page.locator('.typeveil-prosemirror .typeveil-global-jump-match')).toHaveText(
      'vaultNeedle',
    );
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('find-replace-bar')).toHaveCount(0);
    await expect(page.locator('.typeveil-prosemirror .typeveil-global-jump-match')).toHaveText(
      'vaultNeedle',
    );
    await page.keyboard.press('Escape');
    await expect(page.locator('.typeveil-prosemirror .typeveil-global-jump-match')).toHaveCount(0);

    // 5. Immediate dirty-tab sync on Enter without prior blur/save -> finds fresh in-memory edit
    const para = page.locator('.typeveil-prosemirror p').first();
    await para.click();
    await page.keyboard.type(' unsavedInstantToken');
    await expect(page.getByTestId('dirty-indicator')).toBeVisible();

    await page.getByTestId('global-search-input').fill('unsavedInstantToken');
    await page.getByTestId('global-search-input').press('Enter');
    await expect(page.getByTestId('global-search-file-group')).toHaveCount(1);
    await expect(page.getByTestId('global-search-match-item')).toContainText('unsavedInstantToken');

    // 6. Hidden Markdown URL match in Rich mode shows notice and does NOT create bogus jump highlight
    await page.getByTestId('global-search-reset-scope').click();
    await page.getByTestId('global-search-input').fill('hiddenUrlTarget');
    await expect(page.getByTestId('global-search-file-group')).toContainText('Guide.md');
    await page.getByTestId('global-search-match-item').first().click();
    await expect(page.getByTestId('titlebar-filename')).toHaveText('Guide.md');
    await expect(page.locator('.typeveil-prosemirror .typeveil-global-jump-match')).toHaveCount(0);
    await expect(page.locator('.status-notice')).toContainText('Markdown 源码语法');
  });
});
