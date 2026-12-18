import { describe, expect, it, vi } from 'vitest';
import {
  desktopApi,
  MAX_SESSION_TABS,
  MAX_SINGLE_DRAFT_BYTES,
  resolveMdAssetUrl,
} from '../../src/bridge/tauri-api';
import { ImeAndInputGuard } from '../../src/editor/ime-guard';
import {
  computeWordStats,
  DocSessionStore,
  extractMarkdownToc,
  getDisplayFileName,
  getTabDisplayLabel,
  isSessionDiskStateSynced,
  LARGE_DOC_LINE_LIMIT,
  normalizeFsPath,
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

  it('restores session tabs (clean, dirty with external diskMtime alignment, orphan, untitled, and viewState)', () => {
    const store = new DocSessionStore('');
    store.setRecentFiles(['/projects/docs/recent.md']);
    store.restoreWorkspaceFolder('/projects/docs', true);

    const applied = store.restoreSessionTabs(
      [
        {
          entryId: 'e-clean',
          path: '/projects/docs/a.md',
          dirPath: '/projects/docs',
          workspaceRoot: '/projects/docs',
          docToken: 'tok-a',
          untitledIndex: 1,
          orphanFileName: null,
          draftId: null,
          draftRevision: 0,
          rawBaseline: '# Doc A\n',
          currentMarkdown: '# Doc A\n',
          eol: 'LF',
          hasBom: false,
          mtimeMs: 100,
          diskMtimeMs: 100,
          isDirty: false,
          byteLen: 8,
          lineCount: 2,
          view: {
            mode: 'rich',
            cursorLine: 4,
            cursorCol: 0,
            pmPos: 18,
            scrollTop: 240,
            scrollRatio: 0.4,
          },
        },
        {
          entryId: 'e-dirty',
          path: '/outside/b.md',
          dirPath: '/outside',
          workspaceRoot: '/projects/docs',
          docToken: 'tok-b',
          untitledIndex: 1,
          orphanFileName: null,
          draftId: 'e-dirty-r3',
          draftRevision: 3,
          rawBaseline: '# New Disk Content\n',
          currentMarkdown: '# My Unsaved Draft\n',
          eol: 'CRLF',
          hasBom: true,
          mtimeMs: 200,
          diskMtimeMs: 550,
          isDirty: true,
          byteLen: 19,
          lineCount: 2,
          view: {
            mode: 'source',
            cursorLine: 12,
            cursorCol: 5,
            pmPos: null,
            scrollTop: 360,
            scrollRatio: 0.75,
          },
        },
        {
          entryId: 'e-orphan',
          path: null,
          dirPath: null,
          workspaceRoot: null,
          docToken: null,
          untitledIndex: 3,
          orphanFileName: 'deleted-note.md',
          draftId: 'e-orphan-r1',
          draftRevision: 1,
          rawBaseline: '',
          currentMarkdown: 'precious text',
          eol: 'LF',
          hasBom: false,
          mtimeMs: null,
          diskMtimeMs: null,
          isDirty: true,
          byteLen: 13,
          lineCount: 1,
          view: {
            mode: 'rich',
            cursorLine: 1,
            cursorCol: 0,
            pmPos: 5,
            scrollTop: 0,
            scrollRatio: 0,
          },
        },
      ],
      'e-dirty',
      2,
    );

    expect(applied).toBe(true);
    expect(store.getState().sessionId).toBe(2);
    expect(store.getState().tabs.map((t) => t.entryId)).toEqual(['e-clean', 'e-dirty', 'e-orphan']);
    expect(store.getState().path).toBe('/outside/b.md');
    expect(store.getState().docToken).toBe('tok-b');
    expect(store.getState().mode).toBe('source');
    expect(store.getState().anchorLine).toBe(12);
    expect(store.getState().isDirty).toBe(true);
    expect(store.getState().revision).toBe(3);
    expect(store.getState().mtimeMs).toBe(200);
    expect(store.getState().workspaceDir).toBe('/projects/docs');
    expect(store.getState().recentFiles).toEqual(['/projects/docs/recent.md']);

    // Editing dirty tab back to match current disk rawBaseline advances mtimeMs to diskMtimeMs (550) cleanly.
    store.applyUserEdit('# New Disk Content\n', 'source');
    expect(store.getState().isDirty).toBe(false);
    expect(store.getState().mtimeMs).toBe(550);

    // Orphaned missing-file tab preserves suggested filename for Cmd+S and distinct display label.
    const orphanTab = store.getState().tabs[2];
    expect(getDisplayFileName(orphanTab.path, orphanTab.untitledIndex, orphanTab.orphanFileName)).toBe(
      'deleted-note.md',
    );
    expect(getTabDisplayLabel(orphanTab, store.getState().tabs)).toBe('deleted-note.md (原文件缺失)');

    // Restoring untitledIndex=3 bumps untitledSeq so new tabs allocate non-colliding indices.
    const created = store.createNewTab();
    expect(created.untitledIndex).toBe(1);
    const created2 = store.createNewTab();
    expect(created2.untitledIndex).toBe(2);
    const created4 = store.createNewTab();
    expect(created4.untitledIndex).toBe(4);

    // Quiet viewState updates do not emit superfluous store notifications.
    let notifyCount = 0;
    const unsub = store.subscribe(() => {
      notifyCount += 1;
    });
    store.updateTabViewState(
      created4.tabId,
      { mode: 'source', cursorLine: 22, cursorCol: 4, pmPos: null, scrollTop: 512, scrollRatio: 0.5 },
      false,
    );
    expect(notifyCount).toBe(0);
    expect(store.getTabById(created4.tabId)?.viewState.scrollTop).toBe(512);
    expect(store.getTabById(created4.tabId)?.anchorLine).toBe(22);
    unsub();

    // If user already edited the initial Untitled tab, restore keeps it and appends restored tabs.
    const dirtyStore = new DocSessionStore('');
    dirtyStore.applyUserEdit('draft text', 'source');
    dirtyStore.restoreSessionTabs(
      [
        {
          entryId: 'e-c',
          path: '/projects/docs/c.md',
          dirPath: '/projects/docs',
          workspaceRoot: '/projects/docs',
          docToken: 'tok-c',
          untitledIndex: 1,
          orphanFileName: null,
          draftId: null,
          draftRevision: 0,
          rawBaseline: '# Doc C\n',
          currentMarkdown: '# Doc C\n',
          eol: 'LF',
          hasBom: false,
          mtimeMs: 300,
          diskMtimeMs: 300,
          isDirty: false,
          byteLen: 8,
          lineCount: 2,
          view: {
            mode: 'rich',
            cursorLine: 1,
            cursorCol: 0,
            pmPos: null,
            scrollTop: 0,
            scrollRatio: 0,
          },
        },
      ],
      'e-c',
      2,
    );
    expect(dirtyStore.getState().tabs).toHaveLength(2);
    expect(dirtyStore.getState().tabs[0].path).toBeNull();
    expect(dirtyStore.getState().tabs[0].currentMarkdown).toBe('draft text');
    expect(dirtyStore.getState().tabs[1].path).toBe('/projects/docs/c.md');
    expect(dirtyStore.getState().path).toBe('/projects/docs/c.md');
  });

  it('persists CoW drafts, downgrades deleted dirty files, and rejects oversized drafts without stale resurrection', async () => {
    const mem = new Map<string, string>();
    const storageStub = {
      getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
      setItem: (k: string, v: string) => {
        mem.set(k, String(v));
      },
      removeItem: (k: string) => {
        mem.delete(k);
      },
      clear: () => {
        mem.clear();
      },
    };
    vi.stubGlobal('localStorage', storageStub);
    try {
    const hooks = window.__TYPEVEIL_TEST_HOOKS__;
    hooks?.putMockFile('/workspace/keep.md', '# Keep Clean\n');
    hooks?.putMockFile('/workspace/edit.md', '# Original\n');

    const docKeep = await desktopApi.readDocumentByPath('/workspace/keep.md', 10);
    const docEdit = await desktopApi.readDocumentByPath('/workspace/edit.md', 11);

    // 1. Persist clean file + dirty file (rev 1) + dirty Untitled
    const res1 = await desktopApi.persistSession(
      [
        {
          entryId: 'e-keep',
          docToken: docKeep.docToken,
          untitledIndex: 1,
          orphanFileName: null,
          isDirty: false,
          baseMtimeMs: docKeep.mtimeMs,
          eol: 'LF',
          hasBom: false,
          view: { mode: 'rich', cursorLine: 2, cursorCol: 0, pmPos: 4, scrollTop: 50, scrollRatio: 0.1 },
          draftAction: { op: 'clean' },
        },
        {
          entryId: 'e-edit',
          docToken: docEdit.docToken,
          untitledIndex: 1,
          orphanFileName: null,
          isDirty: true,
          baseMtimeMs: docEdit.mtimeMs,
          eol: 'LF',
          hasBom: false,
          view: { mode: 'source', cursorLine: 8, cursorCol: 3, pmPos: null, scrollTop: 180, scrollRatio: 0.5 },
          draftAction: { op: 'upsert', revision: 1, content: '# Draft V1\n' },
        },
        {
          entryId: 'e-untitled',
          docToken: null,
          untitledIndex: 2,
          orphanFileName: null,
          isDirty: true,
          baseMtimeMs: null,
          eol: 'LF',
          hasBom: false,
          view: { mode: 'rich', cursorLine: 1, cursorCol: 0, pmPos: 2, scrollTop: 0, scrollRatio: 0 },
          draftAction: { op: 'upsert', revision: 1, content: 'scratch v1' },
        },
      ],
      'e-edit',
    );
    expect(res1.allDirtyPersisted).toBe(true);
    expect(res1.persistedDrafts).toEqual([
      { entryId: 'e-edit', draftId: 'e-edit-r1', revision: 1 },
      { entryId: 'e-untitled', draftId: 'e-untitled-r1', revision: 1 },
    ]);

    // 2. Copy-on-Write update e-edit to rev 2 while keeping e-untitled-r1 via Keep watermark -> e-edit-r1 is GC'd!
    const res2 = await desktopApi.persistSession(
      [
        {
          entryId: 'e-keep',
          docToken: docKeep.docToken,
          untitledIndex: 1,
          orphanFileName: null,
          isDirty: false,
          baseMtimeMs: docKeep.mtimeMs,
          eol: 'LF',
          hasBom: false,
          view: { mode: 'rich', cursorLine: 2, cursorCol: 0, pmPos: 4, scrollTop: 50, scrollRatio: 0.1 },
          draftAction: { op: 'clean' },
        },
        {
          entryId: 'e-edit',
          docToken: docEdit.docToken,
          untitledIndex: 1,
          orphanFileName: null,
          isDirty: true,
          baseMtimeMs: docEdit.mtimeMs,
          eol: 'LF',
          hasBom: false,
          view: { mode: 'source', cursorLine: 9, cursorCol: 1, pmPos: null, scrollTop: 200, scrollRatio: 0.6 },
          draftAction: { op: 'upsert', revision: 2, content: '# Draft V2\n' },
        },
        {
          entryId: 'e-untitled',
          docToken: null,
          untitledIndex: 2,
          orphanFileName: null,
          isDirty: true,
          baseMtimeMs: null,
          eol: 'LF',
          hasBom: false,
          view: { mode: 'rich', cursorLine: 1, cursorCol: 0, pmPos: 2, scrollTop: 0, scrollRatio: 0 },
          draftAction: { op: 'keep', expectedDraftId: 'e-untitled-r1', revision: 1 },
        },
      ],
      'e-edit',
    );
    expect(res2.allDirtyPersisted).toBe(true);
    const storedDrafts = JSON.parse(localStorage.getItem('typeveil:sessionDraftsV1') || '{}') as Record<
      string,
      string
    >;
    expect(storedDrafts['e-edit-r1']).toBeUndefined();
    expect(storedDrafts['e-edit-r2']).toBe('# Draft V2\n');
    expect(storedDrafts['e-untitled-r1']).toBe('scratch v1');

    // 3. Oversized (> 8 MiB) draft on e-edit must report allDirtyPersisted = false AND preserve prior backup e-edit-r2!
    const huge = 'a'.repeat(MAX_SINGLE_DRAFT_BYTES + 32);
    const overRes = await desktopApi.persistSession(
      [
        {
          entryId: 'e-edit',
          docToken: docEdit.docToken,
          untitledIndex: 1,
          orphanFileName: null,
          isDirty: true,
          baseMtimeMs: docEdit.mtimeMs,
          eol: 'LF',
          hasBom: false,
          view: { mode: 'source', cursorLine: 1, cursorCol: 0, pmPos: null, scrollTop: 0, scrollRatio: 0 },
          draftAction: { op: 'upsert', revision: 3, content: huge },
        },
      ],
      'e-edit',
    );
    expect(overRes.allDirtyPersisted).toBe(false);
    expect(overRes.overQuotaEntryIds).toEqual(['e-edit']);
    expect(overRes.persistedDrafts).toEqual([]);
    const afterOverDrafts = JSON.parse(
      localStorage.getItem('typeveil:sessionDraftsV1') || '{}',
    ) as Record<string, string>;
    expect(afterOverDrafts['e-edit-r2']).toBe('# Draft V2\n');

    // 4. Write valid draft again, delete underlying mock file externally, release open tokens, and restore -> downgrades cleanly!
    await desktopApi.persistSession(
      [
        {
          entryId: 'e-edit',
          docToken: docEdit.docToken,
          untitledIndex: 1,
          orphanFileName: null,
          isDirty: true,
          baseMtimeMs: docEdit.mtimeMs,
          eol: 'LF',
          hasBom: false,
          view: { mode: 'source', cursorLine: 4, cursorCol: 2, pmPos: null, scrollTop: 88, scrollRatio: 0.3 },
          draftAction: { op: 'upsert', revision: 4, content: 'survives external delete' },
        },
      ],
      'e-edit',
    );
    hooks?.deleteMockFile('/workspace/edit.md');
    await desktopApi.releaseClosedTab(docKeep.docToken);
    await desktopApi.releaseClosedTab(docEdit.docToken);

    const restored = await desktopApi.restoreSession(20);
    expect(restored.tabs).toHaveLength(1);
    expect(restored.tabs[0].path).toBeNull();
    expect(restored.tabs[0].orphanFileName).toBe('edit.md');
    expect(restored.tabs[0].isDirty).toBe(true);
    expect(restored.tabs[0].currentMarkdown).toBe('survives external delete');
    expect(restored.tabs[0].view.scrollTop).toBe(88);
    expect(restored.downgradedMissingFiles).toEqual(['edit.md']);

    // 5. Overflow > MAX_SESSION_TABS (33 dirty tabs) preserves the 33rd tab's pre-committed draft from GC.
    await desktopApi.persistSession(
      [
        {
          entryId: 'e-tab33',
          docToken: null,
          untitledIndex: 33,
          orphanFileName: null,
          isDirty: true,
          baseMtimeMs: null,
          eol: 'LF',
          hasBom: false,
          view: { mode: 'source', cursorLine: 1, cursorCol: 0, pmPos: null, scrollTop: 0, scrollRatio: 0 },
          draftAction: { op: 'upsert', revision: 1, content: 'tab33 committed backup' },
        },
      ],
      'e-tab33',
    );
    const overCapEntries = Array.from({ length: MAX_SESSION_TABS }, (_, i) => ({
      entryId: `e-cap-${i}`,
      docToken: null,
      untitledIndex: i + 1,
      orphanFileName: null,
      isDirty: true,
      baseMtimeMs: null,
      eol: 'LF' as const,
      hasBom: false,
      view: { mode: 'source' as const, cursorLine: 1, cursorCol: 0, pmPos: null, scrollTop: 0, scrollRatio: 0 },
      draftAction: { op: 'upsert' as const, revision: 1, content: `cap ${i}` },
    }));
    overCapEntries.push({
      entryId: 'e-tab33',
      docToken: null,
      untitledIndex: 33,
      orphanFileName: null,
      isDirty: true,
      baseMtimeMs: null,
      eol: 'LF',
      hasBom: false,
      view: { mode: 'source', cursorLine: 1, cursorCol: 0, pmPos: null, scrollTop: 0, scrollRatio: 0 },
      draftAction: { op: 'upsert', revision: 2, content: 'tab33 newer over-cap edit' },
    });
    const overCapRes = await desktopApi.persistSession(overCapEntries, 'e-cap-0');
    expect(overCapRes.allDirtyPersisted).toBe(false);
    expect(overCapRes.overQuotaEntryIds).toEqual(['e-tab33']);
    const overCapDrafts = JSON.parse(
      localStorage.getItem('typeveil:sessionDraftsV1') || '{}',
    ) as Record<string, string>;
    expect(overCapDrafts['e-tab33-r1']).toBe('tab33 committed backup');
    } finally {
      vi.unstubAllGlobals();
    }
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
    store.createNewTab();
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

    const win = window as unknown as { __TAURI_INTERNALS__?: Record<string, unknown> };
    const hadInternals = '__TAURI_INTERNALS__' in win;
    const prevInternals = win.__TAURI_INTERNALS__;
    win.__TAURI_INTERNALS__ = {};
    try {
      expect(resolveMdAssetUrl('../secret.png', 'tok')).toBe('');
      expect(resolveMdAssetUrl('assets/../../secret.png', 'tok')).toBe('');
      expect(resolveMdAssetUrl('%2e%2e/secret.png', 'tok')).toBe('');
      expect(resolveMdAssetUrl('assets/%2f/secret.png', 'tok')).toBe('');
      expect(resolveMdAssetUrl('/etc/passwd', 'tok')).toBe('');
      expect(resolveMdAssetUrl('file:///etc/passwd', 'tok')).toBe('');
      expect(resolveMdAssetUrl('assets/pic.png', null)).toBe('');

      const resolved = resolveMdAssetUrl('./assets/demo 1.png', 'tok-123');
      expect(resolved).toMatch(
        /^(?:mdasset:\/\/localhost|http:\/\/mdasset\.localhost)\/tok-123\/assets\/demo%201\.png$/,
      );
    } finally {
      if (hadInternals) {
        win.__TAURI_INTERNALS__ = prevInternals;
      } else {
        delete win.__TAURI_INTERNALS__;
      }
    }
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

  it('computes single-pass word stats accurately for CJK, Latin contractions/hyphens, and CRLF', () => {
    expect(computeWordStats('')).toEqual({ words: 0, chars: 0, lines: 1, readingMinutes: 0 });
    expect(computeWordStats("你好, don't stop-now!\r\nSecond line\r\n")).toEqual({
      words: 6, // 你, 好, don't, stop-now, Second, line
      chars: 30, // 19 + 11 (excluding \r and \n)
      lines: 3,
      readingMinutes: 1,
    });
  });

  it('handles discardAllDirtyChanges, orphan draft dirty persistence, clean reload sync, and mode switch ratios', () => {
    const store = new DocSessionStore('');
    store.loadOpenedDocument({
      path: '/ws/clean.md',
      dirPath: '/ws',
      docToken: 'tok-c1',
      content: '# V1\n',
      eol: 'LF',
      hasBom: false,
      mtimeMs: 100,
      byteLen: 5,
      lineCount: 2,
    });
    const cleanTabId = store.getState().activeTabId;

    // Reopening unchanged clean tab preserves tabId and skips remount
    const unchanged = store.loadOpenedDocument({
      path: '/ws/clean.md',
      dirPath: '/ws',
      docToken: 'tok-c2',
      content: '# V1\n',
      eol: 'LF',
      hasBom: false,
      mtimeMs: 100,
      byteLen: 5,
      lineCount: 2,
    });
    expect(unchanged.remountRequired).toBe(false);
    expect(store.getState().activeTabId).toBe(cleanTabId);

    // Reopening clean tab with updated disk content syncs fresh content and requires remount
    const changed = store.loadOpenedDocument({
      path: '/ws/clean.md',
      dirPath: '/ws',
      docToken: 'tok-c3',
      content: '# V2 from disk\n',
      eol: 'LF',
      hasBom: false,
      mtimeMs: 200,
      byteLen: 15,
      lineCount: 2,
    });
    expect(changed.remountRequired).toBe(true);
    expect(store.getState().currentMarkdown).toBe('# V2 from disk\n');
    expect(store.getState().isDirty).toBe(false);

    // switchMode carries scrollRatio & anchorRatio
    store.switchMode('source', undefined, 2, { scrollRatio: 0.42, anchorRatio: 0.35 });
    expect(store.getState().mode).toBe('source');
    expect(store.getTabById(store.getState().activeTabId)?.viewState.scrollRatio).toBe(0.42);
    expect(store.getTabById(store.getState().activeTabId)?.viewState.anchorRatio).toBe(0.35);

    // Orphan tab stays dirty even after clearing uncommitted draft token on empty content
    const orphanTabId = store.createNewTab().tabId;
    store.applyUserEdit('temp', 'rich', orphanTabId);
    const orphanTab = store.getTabById(orphanTabId)!;
    orphanTab.orphanFileName = 'deleted.md';
    store.applyUserEdit('', 'rich', orphanTabId);
    const tok = Symbol('math');
    store.setTabUncommittedDraft(orphanTabId, tok, true);
    store.setTabUncommittedDraft(orphanTabId, tok, false);
    expect(store.getTabById(orphanTabId)?.isDirty).toBe(true);

    // Dirty the saved tab, then discardAllDirtyChanges() reverts saved tab & drops dirty untitled/orphan tab
    store.activateTab(store.getState().tabs[0].tabId);
    store.applyUserEdit('# Local unsaved edit\n', 'source');
    expect(store.getState().anyDirty).toBe(true);
    const discarded = store.discardAllDirtyChanges();
    expect(store.getState().anyDirty).toBe(false);
    expect(store.getState().tabs).toHaveLength(1);
    expect(store.getState().currentMarkdown).toBe('# V2 from disk\n');
    expect(discarded.nextActiveDocToken).toBe('tok-c3');
  });

  it('preserves literal backslashes in Unix filenames while normalizing Windows paths cleanly', () => {
    expect(normalizeFsPath('/notes/a\\b.md')).toBe('/notes/a\\b.md');
    expect(normalizeFsPath('/notes/a/b.md')).toBe('/notes/a/b.md');
    expect(getDisplayFileName('/notes/a\\b.md')).toBe('a\\b.md');
    expect(normalizeFsPath('\\\\?\\c:\\ws\\sub\\')).toBe('C:/ws/sub');
    expect(normalizeFsPath('\\\\server\\share\\doc.md')).toBe('//server/share/doc.md');

    const store = new DocSessionStore('');
    store.loadOpenedDocument({
      path: '/notes/a\\b.md',
      dirPath: '/notes',
      docToken: 'tok-backslash',
      content: '# First\n',
      eol: 'LF',
      hasBom: false,
      mtimeMs: 100,
      byteLen: 8,
      lineCount: 2,
    });
    store.applyUserEdit('# First Edited\n', 'source');

    store.loadOpenedDocument({
      path: '/notes/a/b.md',
      dirPath: '/notes/a',
      docToken: 'tok-slash',
      content: '# Second\n',
      eol: 'LF',
      hasBom: false,
      mtimeMs: 200,
      byteLen: 9,
      lineCount: 2,
    });

    expect(store.getState().tabs).toHaveLength(2);
    expect(store.findTabByPath('/notes/a\\b.md')?.docToken).toBe('tok-backslash');
    expect(store.findTabByPath('/notes/a\\b.md')?.currentMarkdown).toBe('# First Edited\n');
    expect(store.findTabByPath('/notes/a/b.md')?.docToken).toBe('tok-slash');
    expect(store.findTabByPath('/notes/a/b.md')?.currentMarkdown).toBe('# Second\n');
  });

  it('requires every dirty tab revision to match persisted draft watermarks before approving Hot Exit', () => {
    const store = new DocSessionStore('');
    store.applyUserEdit('# Rev 1\n', 'source');
    const tab = store.getState().tabs[0];

    const acked = new Map<string, { revision: number }>([[tab.entryId, { revision: tab.revision }]]);
    expect(isSessionDiskStateSynced(store.getState().tabs, acked)).toBe(true);

    // Typing another edit while persistSession is in flight advances revision past the old ack.
    store.applyUserEdit('# Rev 2\n', 'source');
    expect(isSessionDiskStateSynced(store.getState().tabs, acked)).toBe(false);

    // Updating ack to the new revision satisfies Hot Exit again unless an uncommitted draft is open.
    acked.set(tab.entryId, { revision: store.getState().tabs[0].revision });
    expect(isSessionDiskStateSynced(store.getState().tabs, acked)).toBe(true);

    const draftTok = Symbol('html');
    store.setTabUncommittedDraft(tab.tabId, draftTok, true);
    expect(isSessionDiskStateSynced(store.getState().tabs, acked)).toBe(false);
    store.setTabUncommittedDraft(tab.tabId, draftTok, false);
    expect(isSessionDiskStateSynced(store.getState().tabs, acked)).toBe(true);

    // Undoing back to clean while a stale disk draft ack still exists must force one more clean flush.
    store.applyUserEdit('', 'source');
    expect(store.getState().anyDirty).toBe(false);
    expect(isSessionDiskStateSynced(store.getState().tabs, acked)).toBe(false);
    acked.clear();
    expect(isSessionDiskStateSynced(store.getState().tabs, acked)).toBe(true);
  });

  it('rejects in-place save on mtime mismatch until forceOverwrite is confirmed', async () => {
    const doc = await desktopApi.readDocumentByPath('/workspace/Notes.md', 90);
    await expect(
      desktopApi.saveDocumentAtomic({
        sessionId: 90,
        expectedDocToken: doc.docToken,
        saveAs: false,
        fallbackPath: doc.path,
        suggestedName: 'Notes.md',
        content: '# Modified\n',
        eol: 'LF',
        hasBom: false,
        revision: 1,
        expectedMtimeMs: doc.mtimeMs - 1,
      }),
    ).rejects.toThrow(/^CONFLICT_MODIFIED:/);

    const forced = await desktopApi.saveDocumentAtomic({
      sessionId: 90,
      expectedDocToken: doc.docToken,
      saveAs: false,
      fallbackPath: doc.path,
      suggestedName: 'Notes.md',
      content: '# Modified\n',
      eol: 'LF',
      hasBom: false,
      revision: 1,
      expectedMtimeMs: doc.mtimeMs - 1,
      forceOverwrite: true,
    });
    expect(forced.saved).toBe(true);
    await desktopApi.releaseClosedTab(doc.docToken);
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

  it('returns false from waitForSettled when composition is still active after timeout', async () => {
    vi.useFakeTimers();
    const div = document.createElement('div');
    const guard = new ImeAndInputGuard();
    const detach = guard.attach(div);

    expect(await guard.waitForSettled(100)).toBe(true);

    div.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    const timedOutPromise = guard.waitForSettled(100);
    vi.advanceTimersByTime(100);
    expect(await timedOutPromise).toBe(false);

    const settledPromise = guard.waitForSettled(100);
    div.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    vi.runAllTimers();
    expect(await settledPromise).toBe(true);

    detach();
    vi.useRealTimers();
  });

  it('preserves trailing # in ATX headings like # C# while stripping whitespace-separated closing hashes', () => {
    const toc = extractMarkdownToc('# C#\n\n## F# ##\n\n### ###\n\n#### Normal Title ####  \n');
    expect(toc.map((h) => [h.level, h.text])).toEqual([
      [1, 'C#'],
      [2, 'F#'],
      [4, 'Normal Title'],
    ]);
  });

  it('P2-5: webMockBridge persists 1 clean + 32 dirty (active last) without false over-quota and restores legacy 33-entry manifest', async () => {
    const mem = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
      setItem: (k: string, v: string) => {
        mem.set(k, String(v));
      },
      removeItem: (k: string) => {
        mem.delete(k);
      },
      clear: () => {
        mem.clear();
      },
    });
    try {
      const cleanDoc = await desktopApi.readDocumentByPath('/workspace/Notes.md', 1);
      const tabs = [
        {
          entryId: 'clean0',
          docToken: cleanDoc.docToken,
          untitledIndex: 1,
          orphanFileName: null,
          isDirty: false,
          baseMtimeMs: cleanDoc.mtimeMs,
          eol: 'LF' as const,
          hasBom: false,
          view: { mode: 'source' as const, cursorLine: 1, cursorCol: 0, pmPos: null, scrollTop: 0, scrollRatio: 0 },
          draftAction: { op: 'clean' as const },
        },
        ...Array.from({ length: 32 }, (_, i) => ({
          entryId: `d${i}`,
          docToken: null,
          untitledIndex: i + 2,
          orphanFileName: null,
          isDirty: true,
          baseMtimeMs: null,
          eol: 'LF' as const,
          hasBom: false,
          view: { mode: 'source' as const, cursorLine: 1, cursorCol: 0, pmPos: null, scrollTop: 0, scrollRatio: 0 },
          draftAction: { op: 'upsert' as const, revision: 1, content: `dirty ${i}` },
        })),
      ];

      const persistRes = await desktopApi.persistSession(tabs, 'd31');
      expect(persistRes.allDirtyPersisted).toBe(true);
      expect(persistRes.overQuotaEntryIds).toEqual([]);
      await desktopApi.releaseClosedTab(cleanDoc.docToken);

      // Legacy 33-entry manifest in `entries` restores all 33 tabs cleanly
      const draftsMap: Record<string, string> = {};
      const legacyEntries = Array.from({ length: 33 }, (_, i) => {
        draftsMap[`leg${i}-r1`] = `legacy content ${i}`;
        return {
          entryId: `leg${i}`,
          path: null,
          untitledIndex: i + 1,
          orphanFileName: null,
          draftId: `leg${i}-r1`,
          draftRevision: 1,
          baseMtimeMs: null,
          eol: 'LF',
          hasBom: false,
          view: { mode: 'source', cursorLine: 1, cursorCol: 0, pmPos: null, scrollTop: 0, scrollRatio: 0 },
        };
      });
      localStorage.setItem(
        'typeveil:sessionV1',
        JSON.stringify({
          version: 1,
          uncleanRun: false,
          activeEntryId: 'leg32',
          entries: legacyEntries,
          preservedEntries: [],
        }),
      );
      localStorage.setItem('typeveil:sessionDraftsV1', JSON.stringify(draftsMap));

      const restored = await desktopApi.restoreSession(999);
      expect(restored.tabs.length).toBe(33);
      expect(
        restored.tabs.some(
          (t) => t.entryId === 'leg32' && t.currentMarkdown === 'legacy content 32',
        ),
      ).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
