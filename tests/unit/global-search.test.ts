import { describe, expect, it } from 'vitest';
import type { GlobalSearchResponse } from '../../src/bridge/tauri-api';
import {
  getRelativePathUnderDir,
  globMatchPath,
  matchesGlobFilters,
  mergeDirtyTabsIntoSearchResults,
  searchTextLines,
  stripMarkdownSyntaxForSearchMatch,
} from '../../src/editor/global-search-utils';
import { findLiteralSpans } from '../../src/editor/search-highlight';
import { createDefaultTabViewState, type OpenDocTab } from '../../src/store/doc-session';

function makeDirtyTab(path: string, currentMarkdown: string): OpenDocTab {
  return {
    tabId: `tab-${path}`,
    entryId: `entry-${path}`,
    untitledIndex: 1,
    orphanFileName: null,
    path,
    dirPath: path.slice(0, path.lastIndexOf('/')),
    docToken: `tok-${path}`,
    rawBaseline: '# old',
    currentMarkdown,
    eol: 'LF',
    hasBom: false,
    mtimeMs: 1,
    diskMtimeMs: 1,
    revision: 2,
    savedRevision: 1,
    isDirty: true,
    hasUncommittedDraft: false,
    richMutatedSinceSync: false,
    mode: 'rich',
    anchorLine: 1,
    viewState: createDefaultTabViewState('rich'),
    activeHeadingIndex: 0,
    toc: [],
    stats: { words: 1, chars: currentMarkdown.length, lines: 1, readingMinutes: 1 },
  };
}

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe('global-search-utils & wholeWord search', () => {
  it('matches VS Code style include/exclude globs without over-expanding wildcards', () => {
    expect(globMatchPath('docs/**/guide.md', 'docs/guide.md')).toBe(true);
    expect(globMatchPath('docs/**/guide.md', 'docs/a/b/guide.md')).toBe(true);
    expect(globMatchPath('docs/**/guide.md', 'docs/xguide.md')).toBe(false);
    expect(globMatchPath('*.md', 'readme.md')).toBe(true);
    expect(globMatchPath('*.md', 'sub/readme.md')).toBe(false);
    expect(globMatchPath('İ.md', 'İ.md')).toBe(true);

    // Wildcards must NOT match parent folder names or turn single-level globs recursive
    expect(matchesGlobFilters('notes.md/trap.txt', 'trap.txt', '*.md', '')).toBe(false);
    expect(matchesGlobFilters('docs/sub/guide.md', 'guide.md', 'docs/*.md', '')).toBe(false);
    expect(matchesGlobFilters('docs/guide.md', 'guide.md', 'docs/*.md', '')).toBe(true);

    // Brace expansion, leading slash, and literal directory prefix
    expect(matchesGlobFilters('docs/sub/guide.txt', 'guide.txt', '*.{md,txt}', '')).toBe(true);
    expect(matchesGlobFilters('docs/sub/guide.md', 'guide.md', '/docs/**', 'archive/**')).toBe(true);
    expect(matchesGlobFilters('docs/api/ref.md', 'ref.md', 'docs/api', '')).toBe(true);
    expect(matchesGlobFilters('archive/old.md', 'old.md', 'docs/**', 'archive/**')).toBe(false);
    expect(matchesGlobFilters('docs/draft-1.md', 'draft-1.md', '*.md', 'draft*')).toBe(false);
  });

  it('respects non-CJK Unicode wholeWord, overlapping candidates, and case sensitivity', () => {
    const text = 'hello world hello_world HELLO say-hello 中文hello测试';
    expect(findLiteralSpans(text, 'hello', false, 100, false)).toHaveLength(5);

    const whole = findLiteralSpans(text, 'hello', false, 100, true);
    expect(whole.map((s) => text.slice(s.start, s.end))).toEqual([
      'hello',
      'HELLO',
      'hello',
      'hello',
    ]);

    expect(findLiteralSpans(text, 'HELLO', true, 100, true)).toHaveLength(1);

    // Overlapping whole-word candidate ("a-a" in "ba-a-a") must not be skipped
    const overlap = findLiteralSpans('ba-a-a', 'a-a', true, 100, true);
    expect(overlap).toEqual([{ start: 3, end: 6 }]);

    // Non-ASCII Latin accents are word chars ("caf" must NOT match inside "café")
    expect(findLiteralSpans('café darüber', 'caf', false, 100, true)).toEqual([]);
    expect(findLiteralSpans('café darüber', 'über', false, 100, true)).toEqual([]);
    expect(findLiteralSpans('中文Rust测试', 'Rust', true, 100, true)).toEqual([
      { start: 2, end: 6 },
    ]);
  });

  it('handles trailing whitespace, standalone CR newlines, and emoji surrogate pairs safely', () => {
    // Trailing Markdown hard line break double-space match must retain highlight
    const trailing = searchTextLines('line1   \rline2\r\nline3', '  ', true, false);
    expect(trailing.matches).toHaveLength(1);
    expect(trailing.matches[0].line).toBe(1);
    expect(trailing.matches[0].previewMatchLen).toBe(2);
    expect(
      trailing.matches[0].preview.slice(
        trailing.matches[0].previewMatchStart,
        trailing.matches[0].previewMatchStart + trailing.matches[0].previewMatchLen,
      ),
    ).toBe('  ');

    // Standalone CR line numbering
    const cr = searchTextLines('first\rsecond target\r\nthird', 'target', false, false);
    expect(cr.matches[0].line).toBe(2);
    expect(cr.matches[0].col).toBe(7);

    // Long line with Emoji surrogate pairs around window boundary must never emit lone surrogates
    const longEmoji = `${'😀'.repeat(60)} 目标关键词 ${'🚀'.repeat(90)}`;
    const emojiRes = searchTextLines(longEmoji, '目标关键词', false, false);
    expect(emojiRes.matches).toHaveLength(1);
    const hit = emojiRes.matches[0];
    expect(hit.preview.startsWith('…')).toBe(true);
    expect(hit.preview.endsWith('…')).toBe(true);
    expect(hasLoneSurrogate(hit.preview)).toBe(false);
    expect(
      hit.preview.slice(hit.previewMatchStart, hit.previewMatchStart + hit.previewMatchLen),
    ).toBe('目标关键词');
  });

  it('supports root directory paths and merges dirty tabs with scannedFiles & truncated propagation', () => {
    expect(getRelativePathUnderDir('/', '/README.md')).toBe('README.md');
    expect(getRelativePathUnderDir('/', '/docs/a.md')).toBe('docs/a.md');
    expect(getRelativePathUnderDir('C:\\', 'C:\\docs\\a.md')).toBe('docs/a.md');
    expect(getRelativePathUnderDir('/workspace/docs', '/workspace/other/x.md')).toBeNull();

    const disk: GlobalSearchResponse = {
      searchId: 1,
      cancelled: false,
      targetDir: '/workspace/docs',
      groups: [
        {
          path: '/workspace/docs/a.md',
          relativePath: 'a.md',
          fileName: 'a.md',
          matches: [
            {
              line: 1,
              col: 0,
              matchLen: 6,
              preview: 'stale needle',
              previewMatchStart: 6,
              previewMatchLen: 6,
              lineText: 'stale needle',
              occurrenceInFile: 0,
            },
          ],
          truncatedInFile: false,
        },
        {
          path: '/workspace/docs/b.md',
          relativePath: 'b.md',
          fileName: 'b.md',
          matches: [
            {
              line: 2,
              col: 0,
              matchLen: 6,
              preview: 'disk needle',
              previewMatchStart: 5,
              previewMatchLen: 6,
              lineText: 'disk needle',
              occurrenceInFile: 0,
            },
          ],
          truncatedInFile: false,
        },
      ],
      totalMatches: 2,
      scannedFiles: 1,
      truncated: false,
    };

    const dirtyCleared = makeDirtyTab('/workspace/docs/a.md', 'no match anymore');
    const dirtyNew = makeDirtyTab(
      '/workspace/docs/sub/c.md',
      Array.from({ length: 105 }, () => 'fresh needle').join('\n'),
    );
    const dirtyNonDoc = makeDirtyTab('/workspace/docs/ignore.json', 'needle');
    const dirtyOutside = makeDirtyTab('/workspace/other/x.md', 'outside needle');

    const merged = mergeDirtyTabsIntoSearchResults(
      '/workspace/docs',
      disk,
      [dirtyCleared, dirtyNew, dirtyNonDoc, dirtyOutside],
      { query: 'needle', caseSensitive: false, wholeWord: true },
    );

    expect(merged.groups.map((g) => g.relativePath)).toEqual(['b.md', 'sub/c.md']);
    expect(merged.scannedFiles).toBe(3); // 1 disk + 2 dirty allowed docs inside targetDir
    expect(merged.groups[1].truncatedInFile).toBe(true);
    expect(merged.truncated).toBe(true);
  });

  it('strips nested markdown syntax while preserving snake_case identifiers and dropping image alt text', () => {
    expect(
      stripMarkdownSyntaxForSearchMatch(
        '> - **Hello** `snake_case_var` and plain_snake_name ![alt](pic.png) [World](https://example.com)',
      ),
    ).toBe('Hello snake_case_var and plain_snake_name  World');
    expect(stripMarkdownSyntaxForSearchMatch('Use _italic_ and foo_bar_baz')).toBe(
      'Use italic and foo_bar_baz',
    );
  });
});
