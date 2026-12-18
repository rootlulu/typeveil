export interface LeadingFrontMatter {
  /** Raw YAML text inside the fences (excluding opening/closing delimiter lines). */
  value: string;
  /** Remaining Markdown text strictly after the closing fence line. */
  body: string;
  /** 0-based index of the closing fence line (total consumed lines = closeLineIndex + 1). */
  closeLineIndex: number;
  /** Number of lines consumed by the front matter block (including opening/closing fences). */
  lineCount: number;
}

const YAML_OPEN_RE = /^---[ \t]*$/;
const YAML_CLOSE_RE = /^(?:---|\.\.\.)[ \t]*$/;
const YAML_DOT_CLOSE_RE = /^\.\.\.[ \t]*$/;
const YAML_BARE_FENCE_LINE_RE = /^(?:---|\.\.\.)[ \t]*$/m;
const YAML_MAPPING_KEY_RE = /^\s*(?:[^:\s#][^:\n]*|"[^"\n]+"|'[^'\n]+')\s*:(?=[ \t]|$)/;

export function hasBareYamlFenceLine(raw: string): boolean {
  return YAML_BARE_FENCE_LINE_RE.test(raw.replace(/\r\n?/g, '\n'));
}

/**
 * Losslessly formats a YAML Front Matter payload without mutating user text semantics:
 * - Empty -> `---\n---`
 * - Non-empty starting on line 1 with a mapping key -> `---\n...\n---`
 * - Non-empty with leading blank lines or keyless comments/lists -> `---\n...\n...`
 */
export function formatLeadingFrontMatter(raw: string): string {
  const norm = raw.replace(/\r\n?/g, '\n');
  if (norm.length === 0) return '---\n---';
  const lines = norm.split('\n');
  const hasMappingKey = lines.some((line) => YAML_MAPPING_KEY_RE.test(line));
  if (lines[0].trim() !== '' && hasMappingKey) {
    return `---\n${norm}\n---`;
  }
  return `---\n${norm}\n...`;
}

/**
 * Extracts a leading YAML Front Matter block starting on line 1 (`---` ... `---` / `...`).
 * Guards against misclassifying two horizontal rules wrapping ordinary Markdown prose as YAML:
 * - Empty `---\n---` is valid; `---\n\n---` is ordinary Markdown.
 * - Non-empty blocks closed by `---` must start immediately on line 2 and contain at least one `key:` mapping line.
 * - Non-empty blocks closed by YAML's dedicated `...` marker are accepted losslessly (never a Markdown `<hr>`).
 */
export function extractLeadingFrontMatter(markdown: string): LeadingFrontMatter | null {
  if (!markdown.startsWith('---')) return null;

  const lines = markdown.split(/\r?\n/);
  if (lines.length < 2 || !YAML_OPEN_RE.test(lines[0])) return null;

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (YAML_CLOSE_RE.test(lines[i])) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx < 1) return null;

  const innerLines = lines.slice(1, closeIdx);
  if (innerLines.length > 0) {
    const closedByDots = YAML_DOT_CLOSE_RE.test(lines[closeIdx]);
    if (!closedByDots) {
      if (lines[1].trim() === '') return null;
      if (!innerLines.some((line) => YAML_MAPPING_KEY_RE.test(line))) return null;
    }
  }

  return {
    value: innerLines.join('\n'),
    body: lines.slice(closeIdx + 1).join('\n'),
    closeLineIndex: closeIdx,
    lineCount: closeIdx + 1,
  };
}

/**
 * Deterministic GitHub/Typora-style heading slug supporting Unicode/CJK and ASCII text.
 */
export function slugifyHeadingText(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned || 'section';
}

/**
 * Assigns unique document-ordered heading IDs (`slug`, `slug-1`, `slug-2`, ...).
 */
export function buildUniqueHeadingIds(texts: ReadonlyArray<string>): string[] {
  const used = new Set<string>();
  const nextIndex = new Map<string, number>();
  return texts.map((text) => {
    const base = slugifyHeadingText(text);
    if (!used.has(base)) {
      used.add(base);
      nextIndex.set(base, 1);
      return base;
    }
    let n = nextIndex.get(base) ?? 1;
    while (used.has(`${base}-${n}`)) {
      n++;
    }
    const candidate = `${base}-${n}`;
    used.add(candidate);
    nextIndex.set(base, n + 1);
    return candidate;
  });
}

export function safeDecodeHashFragment(rawHash: string): string {
  const stripped = rawHash.trim().replace(/^#/, '');
  if (!stripped) return '';
  try {
    return decodeURIComponent(stripped);
  } catch {
    return stripped;
  }
}

/**
 * Resolves a `#anchor` target against an ordered list of headings (`texts` + optional live DOM `ids`).
 * Returns the matched heading index or `-1` when no heading matches.
 */
export function findHeadingIndexForAnchor(
  rawHash: string,
  headings: ReadonlyArray<{ text: string; id?: string }>,
): number {
  const decoded = safeDecodeHashFragment(rawHash).trim();
  if (!decoded || headings.length === 0) return -1;

  const decodedLower = decoded.toLowerCase();
  const uniqueIds = buildUniqueHeadingIds(headings.map((h) => h.text));

  for (let i = 0; i < headings.length; i++) {
    if (uniqueIds[i] === decodedLower) {
      return i;
    }
  }
  for (let i = 0; i < headings.length; i++) {
    const domId = (headings[i].id || '').trim().toLowerCase();
    if (domId && domId === decodedLower) {
      return i;
    }
  }

  const normalizedSlug = slugifyHeadingText(decoded);
  for (let i = 0; i < headings.length; i++) {
    if (uniqueIds[i] === normalizedSlug) {
      return i;
    }
  }

  for (let i = 0; i < headings.length; i++) {
    if (headings[i].text.trim().toLowerCase() === decodedLower) {
      return i;
    }
  }

  return -1;
}
