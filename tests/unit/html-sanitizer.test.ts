import { describe, expect, it } from 'vitest';
import { resolveMdAssetUrl } from '../../src/bridge/tauri-api';
import {
  sanitizeHtmlHref,
  sanitizeHtmlImageSrc,
  sanitizeRawHtml,
  unwrapHtmlNodesForExport,
} from '../../src/editor/html-sanitizer';

describe('sanitizeRawHtml & URL allowlists', () => {
  it('renders HTML tables with rowspan (including rowspan="0"), colspan, code, and entities intact', () => {
    const raw = [
      '<table>',
      '  <thead>',
      '    <tr><th>责任人</th><th>规则</th></tr>',
      '  </thead>',
      '  <tbody>',
      '    <tr>',
      '      <td rowspan="0">alice</td>',
      '      <td colspan="2"><code>path*="/a$" &amp;&amp; positives&gt;=1</code></td>',
      '    </tr>',
      '  </tbody>',
      '</table>',
    ].join('\n');

    const res = sanitizeRawHtml(raw, document, 'tok-1');
    expect(res.kind).toBe('render');
    expect(res.isBlock).toBe(true);

    const host = document.createElement('div');
    host.appendChild(res.fragment);
    const table = host.querySelector('table');
    expect(table).not.toBeNull();
    expect(host.querySelector('td[rowspan="0"]')?.textContent).toBe('alice');
    expect(host.querySelector('td[colspan="2"] code')?.textContent).toBe(
      'path*="/a$" && positives>=1',
    );
  });

  it('preserves void elements (<br>, <hr>, approved <img>) and <details open>', () => {
    const brRes = sanitizeRawHtml('<br />', document, null);
    expect(brRes.kind).toBe('render');
    expect(brRes.isBlock).toBe(false);
    expect(brRes.fragment.querySelector('br')).not.toBeNull();

    const detailsRes = sanitizeRawHtml(
      '<details open><summary>更多</summary><p>内容</p><img src="./assets/pic.png" alt="图" width="120"></details>',
      document,
      'tok-9',
    );
    expect(detailsRes.kind).toBe('render');
    expect(detailsRes.isBlock).toBe(true);
    const host = document.createElement('div');
    host.appendChild(detailsRes.fragment);
    expect(host.querySelector('details')?.hasAttribute('open')).toBe(true);
    const img = host.querySelector('img');
    expect(img?.getAttribute('data-raw-src')).toBe('./assets/pic.png');
    expect(img?.getAttribute('alt')).toBe('图');
    expect(img?.getAttribute('width')).toBe('120');
  });

  it('strips scripts, styles, event handlers, spoofed app classes/data-*, and unsafe URLs', () => {
    const malicious = [
      '<div class="typeveil-codeblock" id="hijack" data-math-inline="true" style="position:fixed;inset:0" onclick="alert(1)">',
      '  <script>window.__xss = true;</script>',
      '  <style>body{display:none}</style>',
      '  <iframe src="https://evil.example"></iframe>',
      '  <svg onload="alert(2)"></svg>',
      '  <a href="javascript:alert(3)">bad-link</a>',
      '  <a href="https://example.com/ok">ok-link</a>',
      '  <img src="data:image/svg+xml;base64,PHN2Zz4=" onerror="alert(4)">',
      '  <img src="blob:https://example.com/123">',
      '</div>',
    ].join('\n');

    const res = sanitizeRawHtml(malicious, document, 'tok-1');
    expect(res.kind).toBe('render');
    const host = document.createElement('div');
    host.appendChild(res.fragment);

    expect(host.querySelector('script, style, iframe, svg')).toBeNull();
    const div = host.querySelector('div');
    expect(div).not.toBeNull();
    expect(div?.hasAttribute('class')).toBe(false);
    expect(div?.hasAttribute('id')).toBe(false);
    expect(div?.hasAttribute('data-math-inline')).toBe(false);
    expect(div?.hasAttribute('style')).toBe(false);
    expect(div?.hasAttribute('onclick')).toBe(false);

    const links = host.querySelectorAll('a');
    expect(links.length).toBe(2);
    expect(links[0].hasAttribute('href')).toBe(false);
    expect(links[1].getAttribute('href')).toBe('https://example.com/ok');
    expect(links[1].getAttribute('rel')).toBe('noopener noreferrer');

    // Unsafe images without alt are dropped completely (no src, no data-raw-src).
    expect(host.querySelectorAll('img').length).toBe(0);
  });

  it('classifies comments, standalone open/close tags, and orphaned table fragments as fragment badges', () => {
    expect(sanitizeRawHtml('<!-- note -->', document, null).kind).toBe('fragment');
    expect(sanitizeRawHtml('<kbd>', document, null).kind).toBe('fragment');
    expect(sanitizeRawHtml('</kbd>', document, null).kind).toBe('fragment');
    expect(sanitizeRawHtml('<tr><td>orphan</td></tr>', document, null).kind).toBe('fragment');
    expect(sanitizeRawHtml('<td>cell</td>', document, null).kind).toBe('fragment');
  });

  it('returns truncated when node count or depth exceeds bounds', () => {
    const res = sanitizeRawHtml(
      '<div><span><b><i>text</i></b></span></div>',
      document,
      null,
      { maxDepth: 2 },
    );
    expect(res.kind).toBe('truncated');
    expect(res.isBlock).toBe(true);

    const countRes = sanitizeRawHtml(
      '<table><tr><td>1</td><td>2</td><td>3</td></tr></table>',
      document,
      null,
      { maxNodes: 4 },
    );
    expect(countRes.kind).toBe('truncated');
  });

  it('validates href and image src allowlists strictly', () => {
    expect(sanitizeHtmlHref('https://example.com')).toBe('https://example.com');
    expect(sanitizeHtmlHref('mailto:test@example.com')).toBe('mailto:test@example.com');
    expect(sanitizeHtmlHref('#section-1')).toBe('#section-1');
    expect(sanitizeHtmlHref('//evil.example/a')).toBeNull();
    expect(sanitizeHtmlHref('javascript:alert(1)')).toBeNull();
    expect(sanitizeHtmlHref('java\tscript:alert(1)')).toBeNull();

    expect(sanitizeHtmlImageSrc('./assets/a.png')).toBe('./assets/a.png');
    expect(sanitizeHtmlImageSrc('https://cdn.example.com/a.webp')).toBe(
      'https://cdn.example.com/a.webp',
    );
    expect(sanitizeHtmlImageSrc('data:image/png;base64,iVBORw0KGgo=')).toBe(
      'data:image/png;base64,iVBORw0KGgo=',
    );
    expect(sanitizeHtmlImageSrc('../secret.png')).toBeNull();
    expect(sanitizeHtmlImageSrc('/etc/passwd')).toBeNull();
    expect(sanitizeHtmlImageSrc('blob:http://localhost/x')).toBeNull();
    expect(sanitizeHtmlImageSrc('data:image/svg+xml;base64,PHN2Zz4=')).toBeNull();

    // Uppercase schemes normalize only the scheme/header while preserving path & Base64 payload casing.
    expect(sanitizeHtmlHref('HTTPS://Example.COM/Path?A=B')).toBe('https://Example.COM/Path?A=B');
    expect(sanitizeHtmlHref('MAILTO:User@Example.COM')).toBe('mailto:User@Example.COM');
    const normImg = sanitizeHtmlImageSrc('HTTPS://CDN.Example.COM/Assets/Logo.PNG');
    expect(normImg).toBe('https://CDN.Example.COM/Assets/Logo.PNG');
    expect(resolveMdAssetUrl(normImg!, 'tok-1')).toBe('https://CDN.Example.COM/Assets/Logo.PNG');
    expect(resolveMdAssetUrl('HTTPS://CDN.Example.COM/Assets/Logo.PNG', 'tok-1')).toBe(
      'HTTPS://CDN.Example.COM/Assets/Logo.PNG',
    );
    expect(sanitizeHtmlImageSrc('DATA:IMAGE/PNG;BASE64,AbCdEf+/=')).toBe(
      'data:image/png;base64,AbCdEf+/=',
    );
    // Percent-encoded traversal & separator bypasses are rejected by shared relative path validator
    expect(sanitizeHtmlImageSrc('%2e%2e/secret.png')).toBeNull();
    expect(sanitizeHtmlImageSrc('assets/%2E%2E/secret.png')).toBeNull();
    expect(sanitizeHtmlImageSrc('assets/%2f/a.png')).toBeNull();
    expect(sanitizeHtmlImageSrc('assets/pic%201.png')).toBe('assets/pic%201.png');
  });

  it('caps image width/height attributes and truncates oversized raw HTML over 256 KiB', () => {
    const dimRes = sanitizeRawHtml(
      '<p><img src="https://example.com/a.png" width="999999" height="150%"><img src="https://example.com/b.png" width="320" height="50%"></p>',
      document,
      null,
    );
    expect(dimRes.kind).toBe('render');
    const host = document.createElement('div');
    host.appendChild(dimRes.fragment);
    const imgs = host.querySelectorAll('img');
    expect(imgs).toHaveLength(2);
    expect(imgs[0].hasAttribute('width')).toBe(false);
    expect(imgs[0].hasAttribute('height')).toBe(false);
    expect(imgs[1].getAttribute('width')).toBe('320');
    expect(imgs[1].getAttribute('height')).toBe('50%');

    const huge = `<p>${'a'.repeat(262_200)}</p>`;
    const trunc = sanitizeRawHtml(huge, document, null);
    expect(trunc.kind).toBe('truncated');
    expect(trunc.isBlock).toBe(true);
  });

  it('unwraps block HTML across headings, inline marks, and multi-block paragraphs without escaping flow containers', () => {
    const mkBlockHtml = (tag: 'table' | 'details', text: string) => {
      const wrap = document.createElement('span');
      wrap.setAttribute('data-typeveil-html-node', 'true');
      wrap.setAttribute('data-html-kind', 'render');
      wrap.setAttribute('data-html-display', 'block');
      const tb = document.createElement('span');
      tb.className = 'typeveil-html-toolbar';
      tb.textContent = 'HTML';
      const preview = document.createElement('span');
      preview.setAttribute('data-typeveil-html-preview', 'true');
      const block = document.createElement(tag);
      block.textContent = text;
      preview.appendChild(block);
      wrap.append(tb, preview);
      return wrap;
    };

    const mkFragment = (label: string) => {
      const wrap = document.createElement('span');
      wrap.setAttribute('data-typeveil-html-node', 'true');
      wrap.setAttribute('data-html-kind', 'fragment');
      wrap.setAttribute('data-html-display', 'inline');
      wrap.textContent = label;
      return wrap;
    };

    // Build malformed live DOM via createElement/appendChild (never pre-fixed by HTML5 parser)
    const root = document.createElement('div');

    // 1. Heading with id + block HTML splits cleanly and deduplicates id
    const h1 = document.createElement('h1');
    h1.id = 'sec';
    h1.append('前 ', mkBlockHtml('table', 'T1'), ' 后');
    root.appendChild(h1);

    // 2. Nested <strong> inside <p> with two block HTML nodes
    const p = document.createElement('p');
    const strong = document.createElement('strong');
    strong.append('A ', mkBlockHtml('details', 'D1'), ' B ', mkBlockHtml('table', 'T2'), ' C');
    const trailingBr = document.createElement('br');
    trailingBr.className = 'ProseMirror-trailingBreak';
    p.append(strong, trailingBr);
    root.appendChild(p);

    // 3. Block HTML inside <ul><li><p> stops at <li> and never leaks into <ul>
    const ul = document.createElement('ul');
    const li = document.createElement('li');
    const liP = document.createElement('p');
    liP.appendChild(mkBlockHtml('table', 'IN_LI'));
    li.appendChild(liP);
    ul.appendChild(li);
    root.appendChild(ul);

    // 4. Standalone fragment badge removes its empty parent <p>
    const fragP = document.createElement('p');
    fragP.append(mkFragment('<!-- c -->'), document.createElement('img'));
    (fragP.lastChild as HTMLImageElement).className = 'ProseMirror-separator';
    root.appendChild(fragP);

    unwrapHtmlNodesForExport(root);

    // Verify live DOM structure BEFORE any HTML5 re-parse
    expect(root.querySelectorAll('[data-typeveil-html-node], .typeveil-html-toolbar').length).toBe(0);
    expect(root.querySelectorAll('p table, p details, h1 table, strong details, strong table').length).toBe(0);

    const h1s = root.querySelectorAll('h1');
    expect(h1s.length).toBe(2);
    expect(h1s[0].id).toBe('sec');
    expect(h1s[1].hasAttribute('id')).toBe(false);

    expect(ul.querySelectorAll(':scope > table').length).toBe(0);
    expect(li.querySelectorAll(':scope > table').length).toBe(1);
    expect(li.querySelectorAll(':scope > p').length).toBe(0);

    const directTags = Array.from(root.children).map((el) => el.tagName.toLowerCase());
    expect(directTags).toEqual(['h1', 'table', 'h1', 'p', 'details', 'p', 'table', 'p', 'ul']);
  });

  it('reports accurate truncationReason for size, depth, and node-count limits', () => {
    const huge = `<div>${'x'.repeat(260 * 1024)}</div>`;
    const sizeRes = sanitizeRawHtml(huge, document, null);
    expect(sizeRes.kind).toBe('truncated');
    expect(sizeRes.truncationReason).toBe('size');

    const deep = '<div>'.repeat(8) + 'ok' + '</div>'.repeat(8);
    const depthRes = sanitizeRawHtml(deep, document, null, { maxDepth: 4 });
    expect(depthRes.kind).toBe('truncated');
    expect(depthRes.truncationReason).toBe('depth');

    const many = '<span>a</span>'.repeat(12);
    const nodesRes = sanitizeRawHtml(many, document, null, { maxNodes: 5 });
    expect(nodesRes.kind).toBe('truncated');
    expect(nodesRes.truncationReason).toBe('nodes');
  });
});
