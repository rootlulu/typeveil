import { describe, expect, it } from 'vitest';
import { sanitizeCustomCssStrict } from '../../src/bridge/tauri-api';
import { renderLatexSafe } from '../../src/editor/math-plugin';
import { findLiteralSpans } from '../../src/editor/search-highlight';
import { DocSessionStore } from '../../src/store/doc-session';

describe('Phase 2 & 3 core contracts', () => {
  it('matches literal search spans with Unicode-safe case-insensitive offsets', () => {
    expect(findLiteralSpans('Typeveil App typeveil', 'typeveil', false)).toEqual([
      { start: 0, end: 8 },
      { start: 13, end: 21 },
    ]);
    expect(findLiteralSpans('Typeveil App typeveil', 'typeveil', true)).toEqual([
      { start: 13, end: 21 },
    ]);
    // Turkish dotted İ expands under .toLowerCase(); direct RegExp match must keep exact UTF-16 offset 1..2!
    expect(findLiteralSpans('İxZ', 'x', false)).toEqual([{ start: 1, end: 2 }]);
    expect(findLiteralSpans('aaaa', 'aa', false)).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
  });

  it('renders KaTeX safely with trust=false and supports standalone MathML output', async () => {
    const mathml = await renderLatexSafe('E = mc^2', false, 'mathml');
    expect(mathml.ok).toBe(true);
    expect(mathml.html).toContain('<math');

    const untrusted = await renderLatexSafe('\\href{javascript:alert(1)}{click}', false);
    expect(untrusted.html).not.toContain('<a ');
    expect(untrusted.html).not.toContain('href=');
  });

  it('sanitizes multiline/minified CSS while preserving base64 // fonts and rejecting backslash escape obfuscation', () => {
    const minified =
      '@import\n url("https://evil.example/a.css");.u标题{--paper-bg:#faf8f5;background:url(\n https://evil.example/x.png\n);background-image:image-set("https://evil.example/2x.png" 2x);src:url("data:font/woff2;base64,AAAA//8=")}</STYLE><script>window.pwned=1;</script>';
    const clean = sanitizeCustomCssStrict(minified);
    expect(clean).toContain('.u标题{--paper-bg:#faf8f5;');
    expect(clean).toContain('data:font/woff2;base64,AAAA//8=');
    expect(clean.toLowerCase()).not.toContain('</style');
    expect(clean.toLowerCase()).not.toContain('@import');
    expect(clean.toLowerCase()).not.toContain('image-set');
    expect(clean).not.toContain('https://evil.example');

    expect(() => sanitizeCustomCssStrict('@\\69 mport "https://evil.example/x.css";')).toThrow();
  });

  it('tracks focus/typewriter toggles and deduplicates recent files up to 10 items', () => {
    const store = new DocSessionStore('# Test\n');
    expect(store.getState().focusMode).toBe(false);
    store.toggleFocusMode();
    expect(store.getState().focusMode).toBe(true);

    store.toggleTypewriterMode();
    expect(store.getState().typewriterMode).toBe(true);

    for (let i = 1; i <= 12; i++) {
      store.loadOpenedDocument({
        path: `/notes/doc-${i}.md`,
        dirPath: '/notes',
        docToken: `tok-${i}`,
        content: `# Doc ${i}\n`,
        eol: 'LF',
        hasBom: false,
        mtimeMs: 1000 + i,
        byteLen: 10,
        lineCount: 2,
      });
    }
    expect(store.getState().recentFiles).toHaveLength(10);
    expect(store.getState().recentFiles[0]).toBe('/notes/doc-12.md');
  });
});
