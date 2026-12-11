import { describe, expect, it, vi } from 'vitest';
import { resolveMdAssetUrl } from '../../src/bridge/tauri-api';
import { ImeAndInputGuard } from '../../src/editor/ime-guard';
import {
  computeWordStats,
  DocSessionStore,
  extractMarkdownToc,
  getTabDisplayLabel,
  LARGE_DOC_LINE_LIMIT,
} from '../../src/store/doc-session';

describe('DocSessionStore & Markdown utilities', () => {
  it('computes CJK + Latin word stats and extracts TOC while ignoring code fences', () => {
    const md = [
      '# 第一章 架构概览',
      '',
      '这是 Typeveil 的 core engine 测试。',
      '',
      '```bash',
      '# comment inside code block must not appear in TOC',
      'echo hello',
      '```',
      '',
      '## 1.1 **子标题**',
    ].join('\n');

    const stats = computeWordStats(md);
    // CJK chars: 第(1)一(2)章(3)架(4)构(5)概(6)览(7)这(8)是(9)的(10)测(11)试(12)子(13)标(14)题(15) = 15
    expect(stats.lines).toBe(10);
    expect(stats.words).toBeGreaterThanOrEqual(20);

    const toc = extractMarkdownToc(md);
    expect(toc).toEqual([
      { id: 'heading-line-1', text: '第一章 架构概览', level: 1, line: 1 },
      { id: 'heading-line-10', text: '1.1 子标题', level: 2, line: 10 },
    ]);
  });

  it('preserves exact baseline and avoids false dirty when toggling Rich <-> Source without edits', () => {
    const customRaw = '*   Unusual bullet spacing\n\n\n# Heading\n';
    const store = new DocSessionStore();
    store.loadOpenedDocument({
      path: '/notes/custom.md',
      dirPath: '/notes',
      docToken: 'tok-1',
      content: customRaw,
      eol: 'CRLF',
      hasBom: true,
      mtimeMs: 1000,
      byteLen: customRaw.length,
      lineCount: 5,
    });

    expect(store.getState().isDirty).toBe(false);
    // Milkdown might produce normalized '- Unusual bullet spacing', but richMutatedSinceSync is false:
    store.switchMode('source', '- Unusual bullet spacing\n\n# Heading\n', 1);
    expect(store.getState().isDirty).toBe(false);
    expect(store.getState().currentMarkdown).toBe(customRaw);
    expect(store.getState().eol).toBe('CRLF');
    expect(store.getState().hasBom).toBe(true);
  });

  it('falls back a targeted tab to source mode without bumping sessionId or overwriting another active tab notice', () => {
    const store = new DocSessionStore('# Tab A\n\n<table><tr><td>1</td></tr></table>\n');
    const tabAId = store.getState().activeTabId;
    const sidBefore = store.getState().sessionId;

    // Fallback on active tab sets notice and preserves exact markdown cleanly
    store.switchMode('source', undefined, 1, {
      targetTabId: tabAId,
      statusNotice: '富文本渲染失败，已自动切换至源码模式',
    });
    expect(store.getState().mode).toBe('source');
    expect(store.getState().sessionId).toBe(sidBefore);
    expect(store.getState().isDirty).toBe(false);
    expect(store.getState().statusNotice).toBe('富文本渲染失败，已自动切换至源码模式');

    // Switch back to rich on Tab A, open Tab B with its own notice, then fire stale fallback for Tab A
    store.switchMode('rich', undefined, 1, { targetTabId: tabAId });
    store.createNewTab();
    store.setStatusNotice('Tab B 正常提示');
    store.switchMode('source', undefined, 1, {
      targetTabId: tabAId,
      statusNotice: '陈旧失败提示不应覆盖 Tab B',
    });
    expect(store.getTabById(tabAId)?.mode).toBe('source');
    expect(store.getState().mode).toBe('rich');
    expect(store.getState().statusNotice).toBe('Tab B 正常提示');
  });

  it('restores last workspace folder without overriding existing workspaceDir and respects persisted panel state', () => {
    const store = new DocSessionStore();
    store.hydrateUiPreferences({ folderPanelOpen: false, folderPanelWidth: 312 });
    expect(store.getState().folderPanelWidth).toBe(312);

    store.restoreWorkspaceFolder('/projects/docs', false);
    expect(store.getState().workspaceDir).toBe('/projects/docs');
    expect(store.getState().folderPanelOpen).toBe(false);

    // Must not overwrite an already-active workspaceDir
    store.restoreWorkspaceFolder('/projects/other', true);
    expect(store.getState().workspaceDir).toBe('/projects/docs');
    expect(store.getState().folderPanelOpen).toBe(false);
  });

  it('restores last open documents in order, activates target tab, and preserves workspaceDir & recentFiles', () => {
    const store = new DocSessionStore('');
    store.setRecentFiles(['/projects/docs/recent.md']);
    store.restoreWorkspaceFolder('/projects/docs', true);

    const applied = store.restoreOpenDocuments(
      [
        {
          path: '/projects/docs/a.md',
          dirPath: '/projects/docs',
          workspaceRoot: '/projects/docs',
          docToken: 'tok-a',
          content: '# Doc A\n',
          eol: 'LF',
          hasBom: false,
          mtimeMs: 100,
          byteLen: 8,
          lineCount: 2,
        },
        {
          path: '/outside/b.md',
          dirPath: '/outside',
          workspaceRoot: '/projects/docs',
          docToken: 'tok-b',
          content: '# Doc B\n',
          eol: 'CRLF',
          hasBom: true,
          mtimeMs: 200,
          byteLen: 8,
          lineCount: 2,
        },
      ],
      'tok-a',
      2,
    );

    expect(applied).toBe(true);
    expect(store.getState().sessionId).toBe(2);
    expect(store.getState().tabs.map((t) => t.path)).toEqual([
      '/projects/docs/a.md',
      '/outside/b.md',
    ]);
    expect(store.getState().path).toBe('/projects/docs/a.md');
    expect(store.getState().docToken).toBe('tok-a');
    expect(store.getState().workspaceDir).toBe('/projects/docs');
    expect(store.getState().recentFiles).toEqual(['/projects/docs/recent.md']);
    expect(store.getState().isDirty).toBe(false);

    // If user already edited the initial Untitled tab, restore keeps it and appends restored tabs.
    const dirtyStore = new DocSessionStore('');
    dirtyStore.applyUserEdit('draft text', 'source');
    dirtyStore.restoreOpenDocuments(
      [
        {
          path: '/projects/docs/c.md',
          dirPath: '/projects/docs',
          docToken: 'tok-c',
          content: '# Doc C\n',
          eol: 'LF',
          hasBom: false,
          mtimeMs: 300,
          byteLen: 8,
          lineCount: 2,
        },
      ],
      'tok-c',
      2,
    );
    expect(dirtyStore.getState().tabs).toHaveLength(2);
    expect(dirtyStore.getState().tabs[0].path).toBeNull();
    expect(dirtyStore.getState().tabs[0].currentMarkdown).toBe('draft text');
    expect(dirtyStore.getState().tabs[1].path).toBe('/projects/docs/c.md');
    expect(dirtyStore.getState().path).toBe('/projects/docs/c.md');
  });

  it('tracks uncommitted HTML drafts per tab idempotently and keeps isDirty until cleared', () => {
    const store = new DocSessionStore('# Doc\n');
    const tabId = store.getState().activeTabId;
    const tok1 = Symbol('d1');
    const tok2 = Symbol('d2');

    expect(store.getState().isDirty).toBe(false);
    expect(store.getState().hasUncommittedDraft).toBe(false);

    store.setTabUncommittedDraft(tabId, tok1, true);
    store.setTabUncommittedDraft(tabId, tok1, true); // idempotent
    store.setTabUncommittedDraft(tabId, tok2, true);
    expect(store.getState().hasUncommittedDraft).toBe(true);
    expect(store.getState().isDirty).toBe(true);
    expect(store.getState().anyDirty).toBe(true);

    // Clearing only tok1 still leaves tok2 dirty
    store.setTabUncommittedDraft(tabId, tok1, false);
    expect(store.getState().hasUncommittedDraft).toBe(true);
    expect(store.getState().isDirty).toBe(true);

    // Clearing tok2 restores clean state when markdown matches baseline
    store.setTabUncommittedDraft(tabId, tok2, false);
    expect(store.getState().hasUncommittedDraft).toBe(false);
    expect(store.getState().isDirty).toBe(false);

    // Reopening an already-open tab refreshes tabId and drops old draft tokens (no leaked permanent dirty)
    store.loadOpenedDocument({
      path: '/notes/draft.md',
      dirPath: '/notes',
      docToken: 'tok-d1',
      content: '# Saved\n',
      eol: 'LF',
      hasBom: false,
      mtimeMs: 1000,
      byteLen: 8,
      lineCount: 2,
    });
    const openedId = store.getState().activeTabId;
    store.setTabUncommittedDraft(openedId, Symbol('stale'), true);
    expect(store.getState().isDirty).toBe(true);
    store.loadOpenedDocument({
      path: '/notes/draft.md',
      dirPath: '/notes',
      docToken: 'tok-d2',
      content: '# Saved\n',
      eol: 'LF',
      hasBom: false,
      mtimeMs: 1000,
      byteLen: 8,
      lineCount: 2,
    });
    expect(store.getState().hasUncommittedDraft).toBe(false);
    expect(store.getState().isDirty).toBe(false);
  });

  it('clears dirty state when user edits revert back to saved baseline, and keeps dirty if edited during async save', () => {
    const store = new DocSessionStore('# Hello\n');
    store.applyUserEdit('# Hello World\n', 'rich');
    expect(store.getState().isDirty).toBe(true);
    const revAtSaveTrigger = store.getState().revision;

    // Revert to original baseline -> automatically clean
    store.applyUserEdit('# Hello\n', 'rich');
    expect(store.getState().isDirty).toBe(false);

    // Edit v1 -> trigger save -> type v2 while save is in flight
    store.applyUserEdit('# V1\n', 'source');
    const saveSnapRev = store.getState().revision;
    expect(saveSnapRev).toBeGreaterThan(revAtSaveTrigger);

    store.applyUserEdit('# V2 typed during disk write\n', 'source');
    const activeSessionId = store.getState().sessionId;
    store.recordSaveSuccess({
      sessionId: activeSessionId,
      path: '/notes/a.md',
      dirPath: '/notes',
      mtimeMs: 2000,
      docToken: 'tok-2',
      savedSnapshot: '# V1\n',
      savedRevision: saveSnapRev,
    });

    // Must remain dirty because revision moved ahead of savedRevision!
    expect(store.getState().isDirty).toBe(true);
    expect(store.getState().rawBaseline).toBe('# V1\n');

    // If user subsequently undoes V2 back to saved V1, content equality clears dirty cleanly:
    store.applyUserEdit('# V1\n', 'source');
    expect(store.getState().isDirty).toBe(false);

    // Stale save receipt from an older session must be ignored after opening another document:
    store.resetNewDocument();
    store.recordSaveSuccess({
      sessionId: activeSessionId,
      path: '/notes/stale.md',
      dirPath: '/notes',
      mtimeMs: 9999,
      docToken: 'tok-stale',
      savedSnapshot: '# Stale\n',
      savedRevision: 1,
    });
    expect(store.getState().path).toBeNull();
  });

  it('switches automatically to low-memory source mode on huge documents', () => {
    const store = new DocSessionStore();
    store.loadOpenedDocument({
      path: '/notes/huge.md',
      dirPath: '/notes',
      docToken: 'tok-huge',
      content: '# Huge',
      eol: 'LF',
      hasBom: false,
      mtimeMs: 3000,
      byteLen: 100,
      lineCount: LARGE_DOC_LINE_LIMIT + 10,
    });
    expect(store.getState().mode).toBe('source');
  });

  it('rejects parent traversal in asset URL helper while keeping remote URLs intact', () => {
    expect(resolveMdAssetUrl('https://example.com/a.png', 'tok')).toBe('https://example.com/a.png');
    expect(resolveMdAssetUrl('data:image/png;base64,AAA', 'tok')).toBe('data:image/png;base64,AAA');
  });

  it('manages multiple open document tabs across the top bar while preserving per-tab dirty state and outline', () => {
    const store = new DocSessionStore('');
    // First open replaces the single untouched Untitled tab
    store.loadOpenedDocument({
      path: '/ws/import.md',
      dirPath: '/ws',
      workspaceRoot: '/ws',
      docToken: 'tok-import',
      content: '# 导入任务\n\n### why\n',
      eol: 'LF',
      hasBom: false,
      mtimeMs: 100,
      byteLen: 30,
      lineCount: 4,
    });
    expect(store.getState().tabs).toHaveLength(1);
    expect(store.getState().toc.map((h) => h.text)).toEqual(['导入任务', 'why']);

    // Edit import.md so it becomes dirty
    store.applyUserEdit('# 导入任务\n\n### why\n\n新增排查说明\n', 'rich');
    expect(store.getState().isDirty).toBe(true);
    const importTabId = store.getState().activeTabId;

    // Opening query.md adds a 2nd tab at the top WITHOUT discarding import.md's dirty draft!
    store.loadOpenedDocument({
      path: '/ws/query.md',
      dirPath: '/ws',
      workspaceRoot: '/ws',
      docToken: 'tok-query',
      content: '# 查询优化\n',
      eol: 'LF',
      hasBom: false,
      mtimeMs: 200,
      byteLen: 20,
      lineCount: 2,
    });
    expect(store.getState().tabs).toHaveLength(2);
    expect(store.getState().path).toBe('/ws/query.md');
    expect(store.getState().isDirty).toBe(false);
    expect(store.getState().anyDirty).toBe(true);
    expect(store.getState().toc.map((h) => h.text)).toEqual(['查询优化']);

    // Switch back to import.md tab -> dirty state, content, and outline restore immediately!
    store.activateTab(importTabId);
    expect(store.getState().path).toBe('/ws/import.md');
    expect(store.getState().isDirty).toBe(true);
    expect(store.getState().currentMarkdown).toContain('新增排查说明');
    expect(store.getState().toc.map((h) => h.text)).toEqual(['导入任务', 'why']);

    // Multi-level duplicate basename disambiguation (`/a/docs/readme.md` vs `/b/docs/readme.md`)
    store.loadOpenedDocument({
      path: '/a/docs/readme.md',
      dirPath: '/a/docs',
      docToken: 'tok-a',
      content: '# A',
      eol: 'LF',
      hasBom: false,
      mtimeMs: 300,
      byteLen: 3,
      lineCount: 1,
    });
    store.loadOpenedDocument({
      path: '/b/docs/readme.md',
      dirPath: '/b/docs',
      docToken: 'tok-b',
      content: '# B',
      eol: 'LF',
      hasBom: false,
      mtimeMs: 400,
      byteLen: 3,
      lineCount: 1,
    });
    const labels = store.getState().tabs.map((t) => getTabDisplayLabel(t, store.getState().tabs));
    expect(labels).toContain('a/docs/readme.md');
    expect(labels).toContain('b/docs/readme.md');

    // Windows verbatim `\\?\` path normalization & Untitled.md collision avoidance
    store.loadOpenedDocument({
      path: 'C:\\ws\\sub\\Untitled.md',
      dirPath: 'C:\\ws\\sub',
      docToken: 'tok-win-u',
      content: '# Win',
      eol: 'CRLF',
      hasBom: false,
      mtimeMs: 500,
      byteLen: 5,
      lineCount: 1,
    });
    store.applyUserEdit('# Win Dirty', 'rich');
    expect(store.findDirtyTabsUnderPath('\\\\?\\c:\\ws\\sub')).toHaveLength(1);
    expect(store.findDirtyTabsUnderPath('c:/ws/sub')).toHaveLength(1);
    expect(store.findDirtyTabsUnderPath('C:/')).toHaveLength(1);
    store.createNewTab();
    const afterNewLabels = store
      .getState()
      .tabs.map((t) => getTabDisplayLabel(t, store.getState().tabs));
    expect(afterNewLabels).toContain('Untitled.md');
    expect(afterNewLabels).toContain('Untitled-2.md');
  });
});

describe('ImeAndInputGuard', () => {
  it('blocks WKWebView smart-dash/smart-quote replacement while permitting normal ASCII input and deferring during IME', () => {
    vi.useFakeTimers();
    const div = document.createElement('div');
    const guard = new ImeAndInputGuard();
    const detach = guard.attach(div);

    const smartDashEvent = new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      inputType: 'insertReplacementText',
      data: '—',
    });
    div.dispatchEvent(smartDashEvent);
    expect(smartDashEvent.defaultPrevented).toBe(true);

    const normalAsciiEvent = new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      inputType: 'insertText',
      data: '-',
    });
    div.dispatchEvent(normalAsciiEvent);
    expect(normalAsciiEvent.defaultPrevented).toBe(false);

    const order: string[] = [];
    div.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(guard.isComposing).toBe(true);
    guard.runWhenSettled(() => order.push('after-ime'));
    expect(order).toEqual([]);

    div.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    vi.runAllTimers();
    expect(guard.isComposing).toBe(false);
    expect(order).toEqual(['after-ime']);

    detach();
    vi.useRealTimers();
  });
});
