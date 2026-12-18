import { afterEach, describe, expect, it } from 'vitest';
import { ImeAndInputGuard } from '../../src/editor/ime-guard';
import {
  buildUniqueHeadingIds,
  extractLeadingFrontMatter,
  findHeadingIndexForAnchor,
  slugifyHeadingText,
} from '../../src/editor/markdown-utils';
import { MilkdownHeadlessController } from '../../src/editor/milkdown-headless';
import { extractMarkdownToc } from '../../src/store/doc-session';

describe('markdown-utils: YAML front matter & heading anchor slugs', () => {
  it('extracts valid YAML front matter (including CJK keys, lists, comments, empty blocks, and `...` terminator)', () => {
    const basic = '---\ntitle: Typeveil 指南\n# 注释\ntags:\n  - markdown\n  - desktop\n---\n\n# 正文标题';
    const res = extractLeadingFrontMatter(basic);
    expect(res).not.toBeNull();
    expect(res!.value).toBe('title: Typeveil 指南\n# 注释\ntags:\n  - markdown\n  - desktop');
    expect(res!.body).toBe('\n# 正文标题');
    expect(res!.lineCount).toBe(7);

    const dotEnd = '---\n标题: 中文键\n...\n# 标题一';
    expect(extractLeadingFrontMatter(dotEnd)?.value).toBe('标题: 中文键');

    const empty = '---\n---\n\n正文';
    expect(extractLeadingFrontMatter(empty)?.value).toBe('');
  });

  it('does NOT misclassify leading horizontal rules or two horizontal rules wrapping Markdown prose as YAML', () => {
    expect(extractLeadingFrontMatter('---\n\n# 标题\n\n正文')).toBeNull();
    expect(extractLeadingFrontMatter('---\n\n# 标题\n\n正文段落\n\n---')).toBeNull();
    expect(extractLeadingFrontMatter('---\n# 仅标题无键值\n---')).toBeNull();
    expect(extractLeadingFrontMatter('\n---\ntitle: not-line-1\n---')).toBeNull();
    // P1-6: double HRs with blank line & URL colons must NOT be misclassified as YAML
    expect(extractLeadingFrontMatter('---\n\n---\n\n正文')).toBeNull();
    expect(extractLeadingFrontMatter('---\n\nNote: hello\n\n---')).toBeNull();
    expect(extractLeadingFrontMatter('---\nhttps://example.org\n\n# Heading\n\n---')).toBeNull();
    // P1-6: YAML closed with explicit `...` supports leading blank line & comment-only losslessly
    expect(extractLeadingFrontMatter('---\n\ntitle: A\n...\n\n正文')?.value).toBe('\ntitle: A');
    expect(extractLeadingFrontMatter('---\n# TODO\n...\n\n正文')?.value).toBe('# TODO');
  });

  it('skips YAML front matter in extractMarkdownToc without false Setext H2 or comment headings and preserves line numbers', () => {
    const md = [
      '---',
      'title: Hello World',
      '# not-a-heading',
      'author: alice',
      '---',
      '',
      '# 第一章',
      '',
      '## 第二节',
    ].join('\n');

    const toc = extractMarkdownToc(md);
    expect(toc).toEqual([
      { id: 'heading-line-7', text: '第一章', level: 1, line: 7 },
      { id: 'heading-line-9', text: '第二节', level: 2, line: 9 },
    ]);
  });

  it('generates Unicode/CJK slugs, deduplicates duplicate headings, and resolves #anchors accurately', () => {
    expect(slugifyHeadingText('1.2 API 设计 (v2)!')).toBe('12-api-设计-v2');
    expect(buildUniqueHeadingIds(['快速上手', 'API 设计', 'API 设计', 'API 设计'])).toEqual([
      '快速上手',
      'api-设计',
      'api-设计-1',
      'api-设计-2',
    ]);
    // P1-5: Global deduplication avoids collisions when a heading already ends in `-1`
    expect(buildUniqueHeadingIds(['A', 'A', 'A-1'])).toEqual(['a', 'a-1', 'a-1-1']);
    expect(buildUniqueHeadingIds(['A', 'A-1', 'A'])).toEqual(['a', 'a-1', 'a-2']);

    const headings = [
      { text: '快速上手' },
      { text: 'API 设计' },
      { text: 'API 设计' },
    ];
    expect(findHeadingIndexForAnchor('#快速上手', headings)).toBe(0);
    expect(findHeadingIndexForAnchor(`#${encodeURIComponent('快速上手')}`, headings)).toBe(0);
    expect(findHeadingIndexForAnchor('#API 设计', headings)).toBe(1);
    expect(findHeadingIndexForAnchor('#api-设计-1', headings)).toBe(2);
    expect(findHeadingIndexForAnchor('#nonexistent', headings)).toBe(-1);
  });
});

describe('MilkdownHeadlessController: YAML Front Matter, inline [TOC], and #anchor export', () => {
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
    return { controller, host };
  }

  it('renders editable YAML front matter, preserves verbatim round-trip, and omits it from exported HTML', async () => {
    const md = [
      '---',
      'title: Typeveil',
      'tags:',
      '  - alpha',
      '  - beta',
      '---',
      '',
      '# 文档正文',
      '',
      '正常段落。',
    ].join('\n');

    const { controller, host } = await mountEditor(md);

    const textarea = host.querySelector<HTMLTextAreaElement>('[data-testid="frontmatter-textarea"]');
    expect(textarea).not.toBeNull();
    expect(textarea!.value).toBe('title: Typeveil\ntags:\n  - alpha\n  - beta');

    // Edit YAML inside the NodeView and verify flush round-trips cleanly to Markdown
    textarea!.value = 'title: Typeveil Updated\nauthor: dev';
    textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    const serialized = controller.flushMarkdownSync();
    expect(serialized).toContain('---\ntitle: Typeveil Updated\nauthor: dev\n---');
    expect(serialized).toContain('# 文档正文');

    // Exported HTML omits YAML Front Matter
    const exported = await controller.buildSemanticExportHtml(async () => ({}));
    expect(exported).not.toContain('Typeveil Updated');
    expect(exported).not.toContain('data-frontmatter');
    expect(exported).toContain('id="文档正文"');
    expect(exported).toContain('>文档正文</h1>');
  });

  it('renders inline [TOC], keeps literal [TOC] on round-trip, and exports linked TOC + unique heading IDs', async () => {
    const md = [
      '[TOC]',
      '',
      '# 第一章',
      '',
      '## 重复小节',
      '',
      '## 重复小节',
      '',
      '查看 [重复小节](#重复小节-1) 或 [外链](https://example.com)',
    ].join('\n');

    const { controller, host } = await mountEditor(md);

    const tocEl = host.querySelector('[data-testid="inline-toc-block"]');
    expect(tocEl).not.toBeNull();
    const links = Array.from(tocEl!.querySelectorAll<HTMLAnchorElement>('a.typeveil-toc-link'));
    expect(links.map((a) => a.textContent)).toEqual(['第一章', '重复小节', '重复小节']);
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      `#${encodeURIComponent('第一章')}`,
      `#${encodeURIComponent('重复小节')}`,
      `#${encodeURIComponent('重复小节-1')}`,
    ]);

    // Round-trip serialization preserves literal `[TOC]` without backslash escaping
    const exported = await controller.buildSemanticExportHtml(async () => ({}));
    expect(exported).toContain('class="typeveil-toc-block"');
    expect(exported).toContain('id="重复小节"');
    expect(exported).toContain('id="重复小节-1"');
    expect(exported).toContain(`href="#${encodeURIComponent('重复小节-1')}"`);
    expect(exported).toContain('href="https://example.com" rel="noopener noreferrer"');

    // Force serialization check via ProseMirror touch
    const rawMd = (controller as unknown as { rawSerialize: () => string }).rawSerialize();
    expect(rawMd.split('\n')[0]).toBe('[TOC]');
  });

  it('navigates to target heading on scrollToHeadingAnchor (including duplicate & encoded anchors)', async () => {
    const md = '# 概览\n\n## 安装\n\n## 安装\n';
    const { controller, host } = await mountEditor(md);

    const scrolledTargets: string[] = [];
    host.querySelectorAll('h1, h2').forEach((el) => {
      (el as HTMLElement).scrollIntoView = () => {
        scrolledTargets.push(`${el.tagName}:${el.textContent}:${Array.from(host.querySelectorAll('h1, h2')).indexOf(el)}`);
      };
    });

    expect(controller.scrollToHeadingAnchor('#安装-1')).toBe(true);
    expect(scrolledTargets.at(-1)).toBe('H2:安装:2');

    expect(controller.scrollToHeadingAnchor('#概览')).toBe(true);
    expect(scrolledTargets.at(-1)).toBe('H1:概览:0');

    expect(controller.scrollToHeadingAnchor('#不存在')).toBe(false);
  });

  it('P1-5: unifies headings with inline math, inline HTML, comments, and excludes raw HTML block headings on export', async () => {
    const md = [
      '[TOC]',
      '',
      '<!--',
      '# 注释里不是标题',
      '-->',
      '',
      '<div><h2>原生HTML标题</h2></div>',
      '',
      '# $a+b$',
      '',
      '## 第二节',
      '',
      '# 结论 $E=mc^2$',
      '',
      '## 快捷键 <kbd>Ctrl</kbd>',
      '',
      '## <img alt="示例图" src="./a.png">',
    ].join('\n');

    // Sidebar TOC aligns 1:1 with Rich Mode headings
    const sidebarToc = extractMarkdownToc(md);
    expect(sidebarToc.map((h) => h.text)).toEqual([
      'a+b',
      '第二节',
      '结论 E=mc^2',
      '快捷键 Ctrl',
      '示例图',
    ]);

    const { controller, host } = await mountEditor(md);
    const tocLinks = Array.from(
      host.querySelectorAll<HTMLAnchorElement>('[data-testid="inline-toc-block"] a.typeveil-toc-link'),
    );
    expect(tocLinks.map((a) => a.textContent)).toEqual([
      'a+b',
      '第二节',
      '结论 E=mc^2',
      '快捷键 Ctrl',
      '示例图',
    ]);

    // Anchor jumps work accurately for math & inline HTML headings
    const scrolled: string[] = [];
    host.querySelectorAll<HTMLElement>('.typeveil-prosemirror > h1, .typeveil-prosemirror > h2').forEach((el) => {
      el.scrollIntoView = () => {
        scrolled.push(el.tagName + ':' + (el.getAttribute('data-latex') || el.textContent));
      };
    });
    expect(controller.scrollToHeadingAnchor('#ab')).toBe(true);
    expect(controller.scrollToHeadingAnchor('#结论-emc2')).toBe(true);
    expect(controller.scrollToHeadingAnchor('#快捷键-ctrl')).toBe(true);
    expect(scrolled.length).toBe(3);

    // Exported HTML has clean single math text (no triple concatenation) and omits raw HTML block heading from TOC
    const exported = await controller.buildSemanticExportHtml(async () => ({}));
    expect(exported).toContain('>a+b</a>');
    expect(exported).not.toContain('a+ba+b');
    expect(exported).not.toContain('HTMLCtrl');
    expect(exported).toContain('>快捷键 Ctrl</a>');
    expect(exported).toContain('id="结论-emc2"');
    expect(exported).not.toContain('>原生HTML标题</a>');
  });

  it('P1-6: preserves leading blank lines & comment-only YAML via `...` and blocks bare `---` fence lines on commit', async () => {
    const { controller, host } = await mountEditor('---\ntitle: Demo\n---\n\n# 正文');
    const textarea = host.querySelector<HTMLTextAreaElement>('[data-testid="frontmatter-textarea"]')!;

    // 1. Leading blank line round-trips losslessly via `...`
    textarea.value = '\ntitle: Demo';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    const serialized1 = controller.flushMarkdownSync();
    expect(serialized1).toContain('---\n\ntitle: Demo\n...');
    expect(extractLeadingFrontMatter(serialized1)?.value).toBe('\ntitle: Demo');

    // 2. Comment-only YAML round-trips losslessly via `...`
    textarea.value = '# draft only';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    const serialized2 = controller.flushMarkdownSync();
    expect(serialized2).toContain('---\n# draft only\n...');
    expect(extractLeadingFrontMatter(serialized2)?.value).toBe('# draft only');

    // 3. Bare `---` line inside YAML sets aria-invalid and refuses commit without mutating textarea
    textarea.value = 'title: Demo\n---\nextra: 1';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(textarea.getAttribute('aria-invalid')).toBe('true');
    const serialized3 = controller.flushMarkdownSync();
    expect(serialized3).toContain('# draft only'); // previous committed value untouched
    expect(textarea.value).toBe('title: Demo\n---\nextra: 1'); // user draft preserved

    // 4. P2-6: External undo restores previous valid YAML AND clears aria-invalid + error hint immediately
    textarea.dispatchEvent(new Event('blur', { bubbles: true }));
    controller.execCommand('undo');
    expect(textarea.getAttribute('aria-invalid')).toBeNull();
    expect(textarea.value).toBe('title: Demo');
    const hint = host.querySelector('.typeveil-frontmatter-hint');
    expect(hint?.textContent).not.toContain('含顶格');
  });
});
