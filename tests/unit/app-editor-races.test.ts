import { createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../src/App';
import { desktopApi } from '../../src/bridge/tauri-api';

async function flushUi(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('App & Editor async races (P2-1, P2-2, P2-3, P2-4)', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;
  let memStorage: Map<string, string>;
  const origGetClientRects = Range.prototype.getClientRects;
  const origGetBoundingClientRect = Range.prototype.getBoundingClientRect;

  beforeEach(() => {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () =>
      ({
        x: 0,
        y: 0,
        width: 0,
        height: 0,
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        toJSON: () => ({}),
      }) as DOMRect;
    memStorage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (memStorage.has(k) ? memStorage.get(k)! : null),
      setItem: (k: string, v: string) => {
        memStorage.set(k, String(v));
      },
      removeItem: (k: string) => {
        memStorage.delete(k);
      },
      clear: () => {
        memStorage.clear();
      },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (root) {
      root.unmount();
      root = null;
    }
    if (host) {
      host.remove();
      host = null;
    }
    vi.unstubAllGlobals();
    Range.prototype.getClientRects = origGetClientRects;
    Range.prototype.getBoundingClientRect = origGetBoundingClientRect;
    await flushUi(3);
  });

  async function mountApp() {
    vi.spyOn(desktopApi, 'restoreSession').mockResolvedValue({
      sessionOwned: true,
      restoreStatus: 'empty',
      forcedSafeSourceMode: false,
      tabs: [],
      activeEntryId: null,
      downgradedMissingFiles: [],
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    root.render(createElement(App));
    await flushUi(12);
    return host;
  }

  async function openWorkspaceFile(container: HTMLElement, fileName: string) {
    if (!container.querySelector('[data-testid="file-tree"]')) {
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'O', ctrlKey: true, shiftKey: true, bubbles: true }),
      );
      await flushUi(10);
    }
    const btn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(fileName),
    );
    expect(btn).toBeTruthy();
    btn!.click();
    await flushUi(12);
  }

  it('P2-1: preserves sub-editor YAML edits typed during deferred async tab open IPC', async () => {
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile('/workspace/YamlA.md', '---\ntitle: safe\n---\n\n# A\n');
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile('/workspace/DocB.md', '# B\n');
    const container = await mountApp();

    await openWorkspaceFile(container, 'YamlA.md');

    const fmTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="frontmatter-textarea"]',
    );
    expect(fmTextarea).not.toBeNull();
    expect(fmTextarea!.value).toBe('title: safe');

    // Intercept readDocumentByPath for DocB.md with a deferred promise
    let resolveDocB!: () => void;
    const origRead = desktopApi.readDocumentByPath.bind(desktopApi);
    vi.spyOn(desktopApi, 'readDocumentByPath').mockImplementation(async (path, sid) => {
      if (path.endsWith('DocB.md')) {
        await new Promise<void>((r) => {
          resolveDocB = r;
        });
      }
      return origRead(path, sid);
    });

    const docBBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('DocB.md'),
    );
    expect(docBBtn).toBeTruthy();
    docBBtn!.click();
    await flushUi(4);

    // Edit YAML in YamlA.md while DocB.md read is still in-flight (no blur!)
    fmTextarea!.value = 'title: newest';
    fmTextarea!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi(2);

    resolveDocB();
    await flushUi(12);

    // Switch back to YamlA.md tab and verify `title: newest` survived
    const yamlTabBtn = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find(
      (el) => el.textContent?.includes('YamlA.md'),
    );
    expect(yamlTabBtn).toBeTruthy();
    yamlTabBtn!.click();
    await flushUi(12);

    const fmAfter = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="frontmatter-textarea"]',
    );
    expect(fmAfter?.value).toBe('title: newest');
  });

  it('P2-2: defers silent external reload while focus is inside .typeveil-codeblock-lang without committing half-typed lang', async () => {
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile(
      '/workspace/CodeDoc.md',
      '```js\nconst a = 1;\n```\n',
    );
    const container = await mountApp();
    await openWorkspaceFile(container, 'CodeDoc.md');

    const langInput = container.querySelector<HTMLInputElement>('input.typeveil-codeblock-lang');
    expect(langInput).not.toBeNull();
    langInput!.focus();
    langInput!.value = 'py';
    langInput!.dispatchEvent(new Event('input', { bubbles: true }));

    // Simulate external disk change on CodeDoc.md
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile(
      '/workspace/CodeDoc.md',
      '```js\nconst a = 999;\n```\n',
    );
    const peekSpy = vi.spyOn(desktopApi, 'peekCurrentDocument');

    window.dispatchEvent(new Event('focus'));
    await flushUi(8);

    // Must defer cleanly: no silent reload, no focus-stealing confirm modal, half-typed input preserved
    expect(peekSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(langInput);
    expect(langInput!.value).toBe('py');
  });

  it('P2-3: triggers outgoing auto-save when creating a new tab (Ctrl+N) from a dirty saved tab', async () => {
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile(
      '/workspace/AutoDoc.md',
      '---\ntitle: Original\n---\n\n# Body\n',
    );
    const container = await mountApp();
    await openWorkspaceFile(container, 'AutoDoc.md');

    // Enable Auto-Save via StatusBar toggle button
    const autoSaveBtn = container.querySelector<HTMLButtonElement>('[data-testid="autosave-badge"]');
    expect(autoSaveBtn).toBeTruthy();
    if (!autoSaveBtn!.classList.contains('active')) {
      autoSaveBtn!.click();
      await flushUi(4);
    }

    // Commit a genuine edit via YAML textarea blur so AutoDoc.md is dirty with !hasUncommittedDraft
    const fmTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="frontmatter-textarea"]',
    )!;
    fmTextarea.value = 'title: AutoSavedOnNewTab';
    fmTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    fmTextarea.dispatchEvent(new Event('blur', { bubbles: true }));
    await flushUi(6);

    const saveSpy = vi.spyOn(desktopApi, 'saveDocumentAtomic');

    // Immediately press Ctrl+N before 2s autosave timer expires
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }));
    await flushUi(12);

    expect(saveSpy).toHaveBeenCalledTimes(1);
    const savedOnDisk =
      window.__TYPEVEIL_TEST_HOOKS__?.getMockFile('/workspace/AutoDoc.md')?.content ?? '';
    expect(savedOnDisk).toContain('title: AutoSavedOnNewTab');
  });

  it('P2-4: background Hot Exit persists committed body edits even while focus stays in an uncommitted YAML sub-editor', async () => {
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile(
      '/workspace/HotDoc.md',
      '---\ntitle: v1\n---\n\n# Body\n',
    );
    const container = await mountApp();
    await openWorkspaceFile(container, 'HotDoc.md');

    const persistSpy = vi.spyOn(desktopApi, 'persistSession');

    // 1. Commit v2 edit (body/YAML committed -> revision increments)
    const fmTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="frontmatter-textarea"]',
    )!;
    fmTextarea.value = 'title: committed_v2';
    fmTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    fmTextarea.dispatchEvent(new Event('blur', { bubbles: true }));
    await flushUi(3);

    // 2. Immediately start an uncommitted sub-editor draft (half_typed_v3, no blur) before 1.5s debounce fires
    fmTextarea.value = 'title: half_typed_v3';
    fmTextarea.dispatchEvent(new Event('input', { bubbles: true }));

    // Wait past 1.5s background Hot Exit debounce
    await new Promise((r) => setTimeout(r, 1750));
    await flushUi(4);

    // Background Hot Exit must have persisted `committed_v2` (and NEVER leaked `half_typed_v3`)
    const upsertCalls = persistSpy.mock.calls.flatMap(([tabs]) =>
      tabs.filter((t) => t.draftAction.op === 'upsert'),
    );
    expect(upsertCalls.length).toBeGreaterThanOrEqual(1);
    const lastUpsert = upsertCalls[upsertCalls.length - 1];
    expect(lastUpsert.draftAction.op).toBe('upsert');
    if (lastUpsert.draftAction.op === 'upsert') {
      expect(lastUpsert.draftAction.content).toContain('title: committed_v2');
      expect(lastUpsert.draftAction.content).not.toContain('half_typed_v3');
    }
  });

  it('Polish P1-1: manual external reload "丢弃并重新加载" succeeds even when current tab has invalid bare `---` YAML', async () => {
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile(
      '/workspace/ReloadYaml.md',
      '---\ntitle: v1\n---\n\n# Body v1\n',
    );
    const container = await mountApp();
    await openWorkspaceFile(container, 'ReloadYaml.md');

    const fmTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="frontmatter-textarea"]',
    )!;
    fmTextarea.value = 'title: broken\n---\nextra: 1';
    fmTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi(4);
    expect(fmTextarea.getAttribute('aria-invalid')).toBe('true');

    // External disk update arrives
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile(
      '/workspace/ReloadYaml.md',
      '---\ntitle: disk_v2\n---\n\n# Body v2\n',
    );
    window.dispatchEvent(new Event('focus'));
    await flushUi(8);

    // Click "丢弃并重新加载" on conflict confirm modal
    const confirmBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('丢弃并重新加载'),
    );
    expect(confirmBtn).toBeTruthy();
    confirmBtn!.click();
    await flushUi(12);

    const fmAfter = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="frontmatter-textarea"]',
    );
    expect(fmAfter?.value).toBe('title: disk_v2');
    expect(fmAfter?.getAttribute('aria-invalid')).toBeNull();
  });

  it('Polish P1-2: mixed native drop (already-open doc + image) aborts cleanly without deadlocking enqueueTabOp when blocked by invalid YAML', async () => {
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile(
      '/workspace/DropA.md',
      '---\ntitle: A\n---\n\n# A\n',
    );
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile('/workspace/DropB.md', '# B\n');
    const container = await mountApp();
    await openWorkspaceFile(container, 'DropB.md');
    await openWorkspaceFile(container, 'DropA.md');

    // Put invalid YAML in active DropA.md
    const fmTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="frontmatter-textarea"]',
    )!;
    fmTextarea.value = 'title: bad\n---\nbroken: 1';
    fmTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi(4);

    const copyImgSpy = vi.spyOn(desktopApi, 'copyDroppedImage');
    const releaseBatchSpy = vi.spyOn(desktopApi, 'releaseDroppedBatch');

    window.__TYPEVEIL_TEST_HOOKS__?.simulateNativeFileDrop({
      folders: [],
      documents: ['/workspace/DropB.md'],
      images: ['/tmp/photo.png'],
    });
    await flushUi(10);

    expect(copyImgSpy).not.toHaveBeenCalled();
    expect(releaseBatchSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="titlebar-filename"]')?.textContent).toBe('DropA.md');

    // Fix YAML and verify tab queue is NOT deadlocked: switching to DropB.md succeeds!
    fmTextarea.value = 'title: fixed';
    fmTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    fmTextarea.dispatchEvent(new Event('blur', { bubbles: true }));
    await flushUi(6);

    const tabB = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find((el) =>
      el.textContent?.includes('DropB.md'),
    );
    expect(tabB).toBeTruthy();
    tabB!.click();
    await flushUi(10);
    expect(container.querySelector('[data-testid="titlebar-filename"]')?.textContent).toBe('DropB.md');
  });

  it('Polish P1-3: pre-IPC check prevents file.open & Finder queue consumption when invalid YAML is present, then auto-drains once fixed', async () => {
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile(
      '/workspace/PreA.md',
      '---\ntitle: ok\n---\n\n# A\n',
    );
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile('/workspace/FinderDoc.md', '# From Finder\n');

    let triggerExternalOpen: (() => void) | null = null;
    vi.spyOn(desktopApi, 'onExternalFilesOpened').mockImplementation(async (cb) => {
      triggerExternalOpen = cb;
      return () => {
        triggerExternalOpen = null;
      };
    });

    const container = await mountApp();
    await openWorkspaceFile(container, 'PreA.md');

    const pickSpy = vi.spyOn(desktopApi, 'pickAndReadDocument');
    const origRead = desktopApi.readDocumentByPath.bind(desktopApi);
    let finderServed = false;
    const takeSpy = vi.spyOn(desktopApi, 'takePendingOpenedDocument').mockImplementation(async (sid) => {
      if (finderServed) return { status: 'empty', document: null, error: null, hasMore: false };
      finderServed = true;
      const doc = await origRead('/workspace/FinderDoc.md', sid);
      return { status: 'opened', document: doc, error: null, hasMore: false };
    });

    // Make YAML invalid
    const fmTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="frontmatter-textarea"]',
    )!;
    fmTextarea.value = 'title: bad\n---\ninvalid: 1';
    fmTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi(4);

    // 1. Ctrl+O must abort before invoking pickAndReadDocument
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, bubbles: true }));
    await flushUi(6);
    expect(pickSpy).not.toHaveBeenCalled();

    // 2. Finder external open must NOT pop/consume takePendingOpenedDocument while YAML is invalid
    expect(triggerExternalOpen).not.toBeNull();
    triggerExternalOpen!();
    await flushUi(8);
    expect(takeSpy).not.toHaveBeenCalled();

    // 3. Fix YAML & blur -> deferred Finder file auto-drains and opens FinderDoc.md!
    fmTextarea.value = 'title: fixed';
    fmTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    fmTextarea.dispatchEvent(new Event('blur', { bubbles: true }));
    await flushUi(14);

    expect(takeSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="titlebar-filename"]')?.textContent).toBe(
      'FinderDoc.md',
    );
  });

  it('Polish P2-1: closing active tab with invalid YAML prompts discard confirm only ONCE (not 3 times)', async () => {
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile(
      '/workspace/CloseA.md',
      '---\ntitle: A\n---\n\n# A\n',
    );
    window.__TYPEVEIL_TEST_HOOKS__?.putMockFile('/workspace/CloseB.md', '# B\n');
    const container = await mountApp();
    await openWorkspaceFile(container, 'CloseB.md');
    await openWorkspaceFile(container, 'CloseA.md');

    const fmTextarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="frontmatter-textarea"]',
    )!;
    fmTextarea.value = 'title: bad\n---\nbroken: 1';
    fmTextarea.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi(4);

    // Click active tab close button
    const closeBtn = container.querySelector<HTMLButtonElement>('[data-testid="active-tab-close"]');
    expect(closeBtn).toBeTruthy();
    closeBtn!.click();
    await flushUi(6);

    // Confirm once -> tab must close immediately without popping a 2nd or 3rd modal
    const confirmBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('放弃并关闭'),
    );
    expect(confirmBtn).toBeTruthy();
    confirmBtn!.click();
    await flushUi(12);

    const remainingConfirm = Array.from(
      container.querySelectorAll<HTMLButtonElement>('button'),
    ).find((b) => b.textContent?.includes('放弃并关闭'));
    expect(remainingConfirm).toBeUndefined();
    expect(container.querySelector('[data-testid="titlebar-filename"]')?.textContent).toBe('CloseB.md');
  });
});
