import fs from 'node:fs';
import path from 'node:path';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assembleLatestManifest,
  compareSemver,
  extractChangelogSection,
  isPrereleaseVersion,
  normalizeReleaseAssetUrl,
  normalizeVersion,
  verifyVersionConsistency,
} from '../../.github/scripts/build-update-manifest.mjs';
import { desktopApi, type UpdateCheckResult, type UpdateProgressPayload } from '../../src/bridge/tauri-api';
import {
  MAX_RELEASE_NOTES_CHARS,
  parseSafeReleaseNotes,
  UpdateModal,
} from '../../src/components/UpdateModal';
import { useAppUpdater } from '../../src/hooks/useAppUpdater';
import { DocSessionStore } from '../../src/store/doc-session';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('parseSafeReleaseNotes & XSS protection', () => {
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    if (host) {
      host.remove();
      host = null;
    }
  });

  it('parses headings, bullet/numbered lists, bold, and inline code cleanly', () => {
    const raw = [
      '## 新特性',
      '- 支持 **GitHub Releases** 在线自动更新与 `latest.json` 验签',
      '- 新增底部状态栏更新胶囊',
      '1. 第一步保存脏文档',
      '2. 第二步下载并重启',
      '普通说明段落',
    ].join('\n');

    const blocks = parseSafeReleaseNotes(raw);
    expect(blocks).toHaveLength(4);
    expect(blocks[0]).toEqual({
      kind: 'heading',
      level: 2,
      inlines: [{ kind: 'text', value: '新特性' }],
    });
    expect(blocks[1].kind).toBe('ul');
    if (blocks[1].kind === 'ul') {
      expect(blocks[1].items).toHaveLength(2);
      expect(blocks[1].items[0]).toEqual([
        { kind: 'text', value: '支持 ' },
        { kind: 'bold', value: 'GitHub Releases' },
        { kind: 'text', value: ' 在线自动更新与 ' },
        { kind: 'code', value: 'latest.json' },
        { kind: 'text', value: ' 验签' },
      ]);
    }
    expect(blocks[2].kind).toBe('ol');
    expect(blocks[3]).toEqual({
      kind: 'paragraph',
      inlines: [{ kind: 'text', value: '普通说明段落' }],
    });
  });

  it('falls back gracefully on empty notes and caps oversized payloads at 16KB', () => {
    const emptyBlocks = parseSafeReleaseNotes('   \r\n  ');
    expect(emptyBlocks).toHaveLength(1);
    expect(emptyBlocks[0].kind).toBe('paragraph');

    const huge = 'A'.repeat(MAX_RELEASE_NOTES_CHARS + 500);
    const cappedBlocks = parseSafeReleaseNotes(huge);
    expect(cappedBlocks).toHaveLength(2);
    if (cappedBlocks[0].kind === 'paragraph') {
      expect(cappedBlocks[0].inlines[0].value.length).toBe(MAX_RELEASE_NOTES_CHARS);
    }
    if (cappedBlocks[1].kind === 'paragraph') {
      expect(cappedBlocks[1].inlines[0].value).toBe('…');
    }
  });

  it('renders untrusted HTML, scripts, images, and javascript: links strictly as inert text in DOM', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const maliciousNotes = [
      '## 安全更新',
      '- <script>window.__XSS_EXECUTED__ = true;</script>',
      '- <img src="https://evil.example/track.png" onerror="alert(1)" />',
      '- [点击领奖](javascript:alert(document.cookie))',
    ].join('\n');

    const sampleResult: UpdateCheckResult = {
      available: true,
      currentVersion: '0.2.0',
      version: '0.3.0',
      pubDate: '2026-12-11',
      notes: maliciousNotes,
      releaseUrl: 'https://github.com/rootlulu/typeveil/releases/tag/v0.3.0',
      canInPlaceUpdate: true,
      unsupportedReason: null,
    };

    act(() => {
      root?.render(
        React.createElement(UpdateModal, {
          open: true,
          result: sampleResult,
          dirtyCount: 0,
          updating: false,
          progress: null,
          errorMsg: null,
          onInstall: () => {},
          onOpenReleasePage: () => {},
          onClose: () => {},
        }),
      );
    });

    const notesBox = host.querySelector('[data-testid="update-notes-box"]');
    expect(notesBox).not.toBeNull();
    expect(notesBox?.querySelectorAll('script').length).toBe(0);
    expect(notesBox?.querySelectorAll('img').length).toBe(0);
    expect(notesBox?.querySelectorAll('a').length).toBe(0);
    expect((window as { __XSS_EXECUTED__?: boolean }).__XSS_EXECUTED__).toBeUndefined();
    expect(notesBox?.textContent).toContain('<script>window.__XSS_EXECUTED__ = true;</script>');
    expect(notesBox?.textContent).toContain('javascript:alert(document.cookie)');
  });

  it('gates dirty documents before installing and degrades cleanly when in-place update is unsupported', () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    const onInstall = vi.fn();
    const onOpenReleasePage = vi.fn();

    const inPlaceResult: UpdateCheckResult = {
      available: true,
      currentVersion: '0.2.0',
      version: '0.3.0',
      pubDate: '2026-12-11',
      notes: '- 修复若干问题',
      releaseUrl: 'https://github.com/rootlulu/typeveil/releases/tag/v0.3.0',
      canInPlaceUpdate: true,
      unsupportedReason: null,
    };

    act(() => {
      root?.render(
        React.createElement(UpdateModal, {
          open: true,
          result: inPlaceResult,
          dirtyCount: 2,
          updating: false,
          progress: null,
          errorMsg: null,
          onInstall,
          onOpenReleasePage,
          onClose: () => {},
        }),
      );
    });

    const installBtn = host.querySelector('[data-testid="update-install-btn"]') as HTMLButtonElement;
    expect(installBtn).not.toBeNull();

    // Clicking install while dirty opens inline dirty confirmation without firing onInstall yet.
    act(() => {
      installBtn.click();
    });
    expect(onInstall).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="update-dirty-confirm"]')).not.toBeNull();

    // Cancel returns to notes view with zero install calls.
    act(() => {
      (host?.querySelector('[data-testid="update-dirty-cancel"]') as HTMLButtonElement).click();
    });
    expect(onInstall).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="update-dirty-confirm"]')).toBeNull();

    // Confirming "保存并更新" dispatches 'save'.
    act(() => {
      (host?.querySelector('[data-testid="update-install-btn"]') as HTMLButtonElement).click();
    });
    act(() => {
      (host?.querySelector('[data-testid="update-dirty-save"]') as HTMLButtonElement).click();
    });
    expect(onInstall).toHaveBeenCalledTimes(1);
    expect(onInstall).toHaveBeenCalledWith('save');

    // Non-in-place install (.deb / portable exe) hides install button and opens release URL.
    const debResult: UpdateCheckResult = {
      ...inPlaceResult,
      canInPlaceUpdate: false,
      unsupportedReason: '当前通过系统包（.deb）安装，请前往发布页下载新版 .deb 安装包升级',
    };
    act(() => {
      root?.render(
        React.createElement(UpdateModal, {
          open: true,
          result: debResult,
          dirtyCount: 0,
          updating: false,
          progress: null,
          errorMsg: null,
          onInstall,
          onOpenReleasePage,
          onClose: () => {},
        }),
      );
    });

    expect(host.querySelector('[data-testid="update-install-btn"]')).toBeNull();
    expect(host.querySelector('[data-testid="update-unsupported-banner"]')?.textContent).toContain(
      '.deb',
    );
    act(() => {
      (host?.querySelector('[data-testid="update-manual-download-btn"]') as HTMLButtonElement).click();
    });
    expect(onOpenReleasePage).toHaveBeenCalledWith(
      'https://github.com/rootlulu/typeveil/releases/tag/v0.3.0',
    );
  });
});

describe('desktopApi updater mock bridge', () => {
  it('streams progress events and tracks install count or rejects unsupported installs', async () => {
    const hooks = window.__TYPEVEIL_TEST_HOOKS__!;
    const beforeCount = hooks.getMockUpdateInstallCount();
    hooks.setMockUpdateState({
      available: true,
      currentVersion: '0.2.0',
      version: '0.3.0',
      notes: 'Release v0.3.0',
      canInPlaceUpdate: true,
      unsupportedReason: null,
      checkError: null,
      installError: null,
    });

    const checked = await desktopApi.checkAppUpdate();
    expect(checked.available).toBe(true);
    expect(checked.version).toBe('0.3.0');

    const events: UpdateProgressPayload[] = [];
    const unlisten = await desktopApi.onUpdateProgress((p) => events.push(p));
    await desktopApi.installAppUpdate('0.3.0');
    unlisten();

    expect(events.map((e) => e.phase)).toEqual(['downloading', 'installing']);
    expect(hooks.getMockUpdateInstallCount()).toBe(beforeCount + 1);

    hooks.setMockUpdateState({
      canInPlaceUpdate: false,
      unsupportedReason: '便携版请手动下载',
    });
    await expect(desktopApi.installAppUpdate('0.3.0')).rejects.toThrow('便携版请手动下载');

    // Reset mock update state to clean default.
    hooks.setMockUpdateState({
      available: false,
      version: null,
      notes: null,
      canInPlaceUpdate: true,
      unsupportedReason: null,
      checkError: null,
      installError: null,
    });
  });

  it('aborts installAppUpdate when flushSessionNow reports unowned or unpersisted session and succeeds when synced', async () => {
    const hooks = window.__TYPEVEIL_TEST_HOOKS__!;
    hooks.setMockUpdateState({
      available: true,
      currentVersion: '0.2.0',
      version: '0.3.0',
      notes: 'Release v0.3.0',
      canInPlaceUpdate: true,
      unsupportedReason: null,
      checkError: null,
      installError: null,
    });

    const store = new DocSessionStore('# Doc\n');
    let flushResult = { ok: false, allDirtyPersisted: false };
    const flushSessionNow = vi.fn(async () => flushResult);
    let latestUpdater: ReturnType<typeof useAppUpdater> | null = null;

    function Harness() {
      const editorRef = React.useRef(null);
      const licenseLockedRef = React.useRef(false);
      latestUpdater = useAppUpdater({
        store,
        editorRef,
        licenseLocked: false,
        licenseLockedRef,
        sessionRestored: true,
        saveAllDirtyTabs: async () => true,
        flushSessionNow,
        showAlert: async () => {},
        showTransientNotice: () => {},
      });
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(React.createElement(Harness));
      });
      await act(async () => {
        await latestUpdater!.runUpdateCheck(false);
      });

      const beforeInstallCount = hooks.getMockUpdateInstallCount();

      // 1. Non-throwing unowned/read-only session (`ok: false`) on discard blocks restart and reports error.
      await act(async () => {
        await latestUpdater!.handleInstallUpdate('discard');
      });
      expect(hooks.getMockUpdateInstallCount()).toBe(beforeInstallCount);
      expect(latestUpdater!.updateError).toContain('未能清理本地会话草稿');

      // 2. Legitimate synced session (`ok: true, allDirtyPersisted: true`) proceeds to installAppUpdate cleanly.
      flushResult = { ok: true, allDirtyPersisted: true };
      await act(async () => {
        await latestUpdater!.handleInstallUpdate('clean');
      });
      expect(latestUpdater!.updateError).toBeNull();
      expect(hooks.getMockUpdateInstallCount()).toBe(beforeInstallCount + 1);
    } finally {
      act(() => {
        root.unmount();
      });
      host.remove();
      hooks.setMockUpdateState({
        available: false,
        version: null,
        notes: null,
        canInPlaceUpdate: true,
        unsupportedReason: null,
        checkError: null,
        installError: null,
      });
    }
  });
});

describe('build-update-manifest CI script', () => {
  it('verifies actual repository version consistency and extracts current CHANGELOG section', () => {
    const rootDir = path.resolve(__dirname, '../..');
    const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    const tauriConf = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'src-tauri/tauri.conf.json'), 'utf8'),
    );
    const cargoToml = fs.readFileSync(path.join(rootDir, 'src-tauri/Cargo.toml'), 'utf8');
    const licenseCoreCargoToml = fs.readFileSync(
      path.join(rootDir, 'crates/license-core/Cargo.toml'),
      'utf8',
    );
    const changelog = fs.readFileSync(path.join(rootDir, 'CHANGELOG.md'), 'utf8');

    expect(
      verifyVersionConsistency({
        packageVersion: pkg.version,
        cargoTomlText: cargoToml,
        licenseCoreCargoTomlText: licenseCoreCargoToml,
        tauriConfVersion: tauriConf.version,
        expectedTag: `v${pkg.version}`,
      }),
    ).toBe(pkg.version);

    expect(() =>
      verifyVersionConsistency({
        packageVersion: pkg.version,
        cargoTomlText: cargoToml,
        licenseCoreCargoTomlText: '[package]\nname = "typeveil-license-core"\nversion = "0.0.1"\n',
        tauriConfVersion: pkg.version,
      }),
    ).toThrow(/license-core/);

    expect(() =>
      verifyVersionConsistency({
        packageVersion: pkg.version,
        cargoTomlText: cargoToml,
        tauriConfVersion: pkg.version,
        expectedTag: 'v9.9.9',
      }),
    ).toThrow(/does not match/);

    const currentNotes = extractChangelogSection(changelog, `v${pkg.version}`);
    expect(currentNotes).toBeTruthy();
    expect(extractChangelogSection(changelog, 'v0.2.0')).toContain('Typeveil');
    expect(extractChangelogSection(changelog, '9.9.9')).toBeNull();
  });

  it('assembles a complete 4-platform latest.json with notes and rejects missing signatures or platforms', () => {
    const manifest = assembleLatestManifest({
      version: 'v0.3.0',
      notes: '## v0.3.0\n\n- 新增“在线自动更新”与中文日志展示\n',
      pubDate: '2026-12-11T08:00:00Z',
      assets: [
        {
          name: 'Typeveil_0.3.0_universal.dmg',
          url: 'https://github.com/rootlulu/typeveil/releases/download/v0.3.0/Typeveil_0.3.0_universal.dmg',
        },
        {
          name: 'Typeveil.app.tar.gz',
          url: 'https://github.com/rootlulu/typeveil/releases/download/v0.3.0/Typeveil.app.tar.gz',
        },
        {
          name: 'Typeveil.app.tar.gz.sig',
          url: 'https://github.com/rootlulu/typeveil/releases/download/v0.3.0/Typeveil.app.tar.gz.sig',
          sigContent: 'SIG_MAC_UNIVERSAL\n',
        },
        {
          name: 'Typeveil_0.3.0_x64-setup.exe',
          url: 'https://github.com/rootlulu/typeveil/releases/download/v0.3.0/Typeveil_0.3.0_x64-setup.exe',
        },
        {
          name: 'Typeveil_0.3.0_x64-setup.exe.sig',
          url: 'https://github.com/rootlulu/typeveil/releases/download/v0.3.0/Typeveil_0.3.0_x64-setup.exe.sig',
          sigContent: 'SIG_WIN_NSIS',
        },
        {
          name: 'Typeveil_0.3.0_amd64.deb',
          url: 'https://github.com/rootlulu/typeveil/releases/download/v0.3.0/Typeveil_0.3.0_amd64.deb',
        },
        {
          name: 'Typeveil_0.3.0_amd64.AppImage',
          url: 'https://github.com/rootlulu/typeveil/releases/download/v0.3.0/Typeveil_0.3.0_amd64.AppImage',
        },
        {
          name: 'Typeveil_0.3.0_amd64.AppImage.sig',
          url: 'https://github.com/rootlulu/typeveil/releases/download/v0.3.0/Typeveil_0.3.0_amd64.AppImage.sig',
          sigContent: 'SIG_LINUX_APPIMAGE',
        },
      ],
    });

    expect(manifest.version).toBe('0.3.0');
    expect(manifest.notes).toBe('## v0.3.0\n\n- 新增“在线自动更新”与中文日志展示');
    expect(manifest.pub_date).toBe('2026-12-11T08:00:00.000Z');
    expect(Object.keys(manifest.platforms).sort()).toEqual([
      'darwin-aarch64',
      'darwin-x86_64',
      'linux-x86_64',
      'windows-x86_64',
    ]);
    expect(manifest.platforms['darwin-aarch64']).toEqual(manifest.platforms['darwin-x86_64']);
    expect(manifest.platforms['darwin-aarch64'].signature).toBe('SIG_MAC_UNIVERSAL');
    expect(manifest.platforms['windows-x86_64'].signature).toBe('SIG_WIN_NSIS');
    expect(manifest.platforms['linux-x86_64'].signature).toBe('SIG_LINUX_APPIMAGE');

    // Missing Linux .sig -> must reject incomplete manifest
    expect(() =>
      assembleLatestManifest({
        version: '0.3.0',
        notes: 'ok',
        assets: [
          {
            name: 'Typeveil.app.tar.gz',
            url: 'https://github.com/rootlulu/typeveil/releases/download/v0.3.0/Typeveil.app.tar.gz',
          },
          {
            name: 'Typeveil.app.tar.gz.sig',
            url: 'https://github.com/rootlulu/typeveil/releases/download/v0.3.0/Typeveil.app.tar.gz.sig',
            sigContent: 'SIG_MAC',
          },
        ],
      }),
    ).toThrow(/Incomplete updater platforms/);

    expect(compareSemver('0.2.0', '0.3.0')).toBe(-1);
    expect(compareSemver('0.3.0', '0.3.0-rc.1')).toBe(1);
    expect(compareSemver('v0.3.0', '0.3.0')).toBe(0);
    // SemVer 2.0 numeric & identifier pre-release comparison
    expect(compareSemver('1.0.0-rc.10', '1.0.0-rc.2')).toBe(1);
    expect(compareSemver('1.0.0-rc.2', '1.0.0-rc.10')).toBe(-1);
    expect(compareSemver('1.0.0-1', '1.0.0-alpha')).toBe(-1);
    expect(compareSemver('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1);
    expect(compareSemver('1.0.0-beta.2', '1.0.0-beta.2')).toBe(0);
    expect(compareSemver('9007199254740992.0.0', '9007199254740993.0.0')).toBe(-1);
    expect(normalizeVersion('1.0.0-01a+build.7')).toBe('1.0.0-01a+build.7');
    expect(isPrereleaseVersion('0.4.0-rc.1')).toBe(true);
    expect(isPrereleaseVersion('0.4.0+build.1')).toBe(false);
    expect(() => normalizeVersion('1.02.0')).toThrow(/Invalid semantic version/);
    expect(() => normalizeVersion('1.0.0-01')).toThrow(/Invalid semantic version/);
    expect(() => normalizeVersion('1.0.0-rc..1')).toThrow(/Invalid semantic version/);
  });

  it('rewrites GitHub draft untagged-* download URLs to the published release tag URL', () => {
    expect(
      normalizeReleaseAssetUrl(
        'https://github.com/rootlulu/typeveil/releases/download/untagged-f040b1af575c3ab0beb1/Typeveil_universal.app.tar.gz',
        'v0.3.2',
      ),
    ).toBe(
      'https://github.com/rootlulu/typeveil/releases/download/v0.3.2/Typeveil_universal.app.tar.gz',
    );

    const manifest = assembleLatestManifest({
      version: '0.3.2',
      tagName: 'v0.3.2',
      notes: '- 修复自动更新 404',
      pubDate: '2026-12-11T13:20:00Z',
      assets: [
        {
          name: 'Typeveil_universal.app.tar.gz',
          url: 'https://github.com/rootlulu/typeveil/releases/download/untagged-f040b1af575c3ab0beb1/Typeveil_universal.app.tar.gz',
        },
        {
          name: 'Typeveil_universal.app.tar.gz.sig',
          url: 'https://github.com/rootlulu/typeveil/releases/download/untagged-f040b1af575c3ab0beb1/Typeveil_universal.app.tar.gz.sig',
          sigContent: 'SIG_MAC',
        },
        {
          name: 'Typeveil_0.3.2_x64-setup.exe',
          url: 'https://github.com/rootlulu/typeveil/releases/download/untagged-f040b1af575c3ab0beb1/Typeveil_0.3.2_x64-setup.exe',
        },
        {
          name: 'Typeveil_0.3.2_x64-setup.exe.sig',
          url: 'https://github.com/rootlulu/typeveil/releases/download/untagged-f040b1af575c3ab0beb1/Typeveil_0.3.2_x64-setup.exe.sig',
          sigContent: 'SIG_WIN',
        },
        {
          name: 'Typeveil_0.3.2_amd64.AppImage',
          url: 'https://github.com/rootlulu/typeveil/releases/download/untagged-f040b1af575c3ab0beb1/Typeveil_0.3.2_amd64.AppImage',
        },
        {
          name: 'Typeveil_0.3.2_amd64.AppImage.sig',
          url: 'https://github.com/rootlulu/typeveil/releases/download/untagged-f040b1af575c3ab0beb1/Typeveil_0.3.2_amd64.AppImage.sig',
          sigContent: 'SIG_LINUX',
        },
      ],
    });

    expect(manifest.platforms['darwin-aarch64'].url).toBe(
      'https://github.com/rootlulu/typeveil/releases/download/v0.3.2/Typeveil_universal.app.tar.gz',
    );
    expect(manifest.platforms['darwin-x86_64'].url).toBe(
      'https://github.com/rootlulu/typeveil/releases/download/v0.3.2/Typeveil_universal.app.tar.gz',
    );
    expect(manifest.platforms['windows-x86_64'].url).toBe(
      'https://github.com/rootlulu/typeveil/releases/download/v0.3.2/Typeveil_0.3.2_x64-setup.exe',
    );
    expect(manifest.platforms['linux-x86_64'].url).toBe(
      'https://github.com/rootlulu/typeveil/releases/download/v0.3.2/Typeveil_0.3.2_amd64.AppImage',
    );
  });
});
