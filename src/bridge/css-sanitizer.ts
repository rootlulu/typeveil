function stripCssComments(input: string): string {
  let out = '';
  let i = 0;
  let quote = '';
  while (i < input.length) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && i + 1 < input.length) {
        if (input[i + 1] === '\r' && input[i + 2] === '\n') {
          out += '\\\r\n';
          i += 3;
        } else {
          out += ch + input[i + 1];
          i += 2;
        }
        continue;
      }
      if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = '';
      out += ch;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      i += 2;
      while (i + 1 < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        i++;
      }
      i = Math.min(input.length, i + 2);
      out += ' ';
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function hasUnquotedBackslash(input: string): boolean {
  let quote = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\') {
        if (input[i + 1] === '\r' && input[i + 2] === '\n') {
          i += 2;
        } else {
          i++;
        }
        continue;
      }
      if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = '';
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\') return true;
  }
  return false;
}

function isSafeInlineCssUrl(rawInner: string): boolean {
  const trimmed = rawInner.trim();
  const unquoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  if (
    !unquoted ||
    unquoted.includes('\\') ||
    unquoted.includes('"') ||
    unquoted.includes("'") ||
    /[\u0000-\u001f\u007f]/.test(unquoted)
  ) {
    return false;
  }
  if (unquoted.startsWith('#')) return true;
  const lower = unquoted.toLowerCase();
  if (
    lower.startsWith('data:font/') ||
    lower.startsWith('data:application/font') ||
    lower.startsWith('data:application/x-font')
  ) {
    return true;
  }
  return /^data:image\/(?:png|jpe?g|gif|webp|avif)[;,]/.test(lower);
}

function filterCssImportsAndUrlsOnce(input: string): string {
  let out = '';
  let i = 0;
  let quote = '';
  const isIdentChar = (c: string | undefined) => Boolean(c && /[A-Za-z0-9_-]/.test(c));

  while (i < input.length) {
    const ch = input[i];
    if (quote) {
      if (ch === '\\' && i + 1 < input.length) {
        if (input[i + 1] === '\r' && input[i + 2] === '\n') {
          out += '\\\r\n';
          i += 3;
        } else {
          out += ch + input[i + 1];
          i += 2;
        }
        continue;
      }
      if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = '';
      out += ch;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }

    if (
      ch === '@' &&
      input.slice(i, i + 7).toLowerCase() === '@import' &&
      !isIdentChar(input[i + 7])
    ) {
      i += 7;
      let innerQ = '';
      let braceDepth = 0;
      while (i < input.length) {
        const c = input[i];
        if (innerQ) {
          if (c === '\\') {
            i += input[i + 1] === '\r' && input[i + 2] === '\n' ? 3 : 2;
            continue;
          }
          if (c === innerQ || c === '\n' || c === '\r' || c === '\f') innerQ = '';
          i++;
          continue;
        }
        if (c === "'" || c === '"') {
          innerQ = c;
          i++;
          continue;
        }
        if (c === '{') {
          braceDepth++;
        } else if (c === '}') {
          if (braceDepth <= 1) {
            i++;
            break;
          }
          braceDepth--;
        } else if (c === ';' && braceDepth === 0) {
          i++;
          break;
        }
        i++;
      }
      out += ' ';
      continue;
    }

    const lowerRest = input.slice(i, i + 18).toLowerCase();
    const imgSetLen =
      !isIdentChar(input[i - 1]) && lowerRest.startsWith('image-set') && !isIdentChar(input[i + 9])
        ? 9
        : !isIdentChar(input[i - 1]) &&
            lowerRest.startsWith('-webkit-image-set') &&
            !isIdentChar(input[i + 17])
          ? 17
          : 0;
    if (imgSetLen > 0) {
      let j = i + imgSetLen;
      while (j < input.length && /\s/.test(input[j])) j++;
      if (input[j] === '(') {
        let k = j + 1;
        let depth = 1;
        let uq = '';
        while (k < input.length && depth > 0) {
          const c = input[k];
          if (uq) {
            if (c === '\\') {
              k += input[k + 1] === '\r' && input[k + 2] === '\n' ? 3 : 2;
              continue;
            }
            if (c === uq || c === '\n' || c === '\r' || c === '\f') uq = '';
            k++;
            continue;
          }
          if (c === "'" || c === '"') uq = c;
          else if (c === '(') depth++;
          else if (c === ')') depth--;
          k++;
        }
        out += 'none';
        i = Math.min(input.length, k);
        continue;
      }
    }

    if (
      (ch === 'u' || ch === 'U') &&
      !isIdentChar(input[i - 1]) &&
      input.slice(i, i + 3).toLowerCase() === 'url'
    ) {
      let j = i + 3;
      while (j < input.length && /\s/.test(input[j])) j++;
      if (input[j] === '(') {
        const argStart = j + 1;
        let k = argStart;
        let uq = '';
        while (k < input.length) {
          const c = input[k];
          if (uq) {
            if (c === '\\') {
              k += input[k + 1] === '\r' && input[k + 2] === '\n' ? 3 : 2;
              continue;
            }
            if (c === uq || c === '\n' || c === '\r' || c === '\f') uq = '';
            k++;
            continue;
          }
          if (c === "'" || c === '"') {
            uq = c;
            k++;
            continue;
          }
          if (c === ')') break;
          k++;
        }
        const rawInner = input.slice(argStart, k);
        if (k < input.length && isSafeInlineCssUrl(rawInner)) {
          out += input.slice(i, k + 1);
        } else {
          out += 'url("about:blank")';
        }
        i = Math.min(input.length, k + 1);
        continue;
      }
    }

    out += ch;
    i++;
  }
  return out;
}

function filterCssImportsAndUrls(input: string): string {
  let cur = filterCssImportsAndUrlsOnce(input);
  for (let pass = 0; pass < 3; pass++) {
    const next = filterCssImportsAndUrlsOnce(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

/**
 * Token-aware CSS validator & sanitizer enforced identically on custom themes and exports.
 * Throws if unquoted CSS backslash escapes attempt to obfuscate `@import` / `url()`.
 */
export function sanitizeCustomCssStrict(raw: string): string {
  const withoutComments = stripCssComments(raw);
  if (hasUnquotedBackslash(withoutComments)) {
    throw new Error('拒绝包含非引号转义序列的自定义 CSS 主题');
  }
  const filtered = filterCssImportsAndUrls(withoutComments);
  return filtered.replace(/<\/style/gi, '/* style-close-blocked */');
}

export function sanitizeExportStylesheetText(raw: string): string {
  const withoutComments = stripCssComments(raw);
  if (hasUnquotedBackslash(withoutComments)) {
    return '/* css-escape-blocked */';
  }
  const filtered = filterCssImportsAndUrls(withoutComments);
  return filtered.replace(/<\/style/gi, '/* style-close-blocked */');
}
