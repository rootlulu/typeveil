import type { CustomThemeItem, RenamedTabPayload, RestoredTabPayload } from '../bridge/tauri-api';
import { extractLeadingFrontMatter } from '../editor/markdown-utils';

export type EditorMode = 'rich' | 'source';
export type BuiltinThemeName = 'github' | 'newsprint' | 'vue' | 'lapis' | 'night' | 'nord';
export type ThemeId = BuiltinThemeName | `custom:${string}`;

export const BUILTIN_THEMES: ReadonlyArray<{
  id: BuiltinThemeName;
  label: string;
  shortLabel: string;
}> = [
  { id: 'github', label: 'GitHub', shortLabel: 'GitHub' },
  { id: 'newsprint', label: 'Newsprint 报纸', shortLabel: 'Newsprint' },
  { id: 'vue', label: 'Vue 清新绿', shortLabel: 'Vue' },
  { id: 'lapis', label: 'Lapis 靛蓝', shortLabel: 'Lapis' },
  { id: 'night', label: 'Night 暗夜', shortLabel: 'Night' },
  { id: 'nord', label: 'Nord 极光', shortLabel: 'Nord' },
];

export interface TocHeading {
  id: string;
  text: string;
  level: number;
  line: number;
}

export interface WordStats {
  words: number;
  chars: number;
  lines: number;
  readingMinutes: number;
}

export interface TabViewState {
  mode: EditorMode;
  cursorLine: number;
  cursorCol: number;
  pmPos: number | null;
  scrollTop: number;
  scrollRatio: number;
  anchorRatio?: number;
}

export function createDefaultTabViewState(
  mode: EditorMode = 'rich',
  cursorLine = 1,
  scrollTop = 0,
  scrollRatio = 0,
  anchorRatio?: number,
): TabViewState {
  return {
    mode,
    cursorLine: Math.max(1, cursorLine),
    cursorCol: 0,
    pmPos: null,
    scrollTop,
    scrollRatio,
    anchorRatio,
  };
}

export interface OpenDocTab {
  tabId: string;
  entryId: string;
  untitledIndex: number;
  orphanFileName: string | null;
  path: string | null;
  dirPath: string | null;
  docToken: string | null;
  rawBaseline: string;
  currentMarkdown: string;
  eol: 'LF' | 'CRLF';
  hasBom: boolean;
  mtimeMs: number | null;
  diskMtimeMs: number | null;
  revision: number;
  savedRevision: number;
  isDirty: boolean;
  hasUncommittedDraft: boolean;
  richMutatedSinceSync: boolean;
  mode: EditorMode;
  anchorLine: number;
  viewState: TabViewState;
  activeHeadingIndex: number;
  toc: TocHeading[];
  stats: WordStats;
}

export interface DocSessionState {
  sessionId: number;
  tabs: OpenDocTab[];
  activeTabId: string;
  anyDirty: boolean;
  path: string | null;
  dirPath: string | null;
  workspaceDir: string | null;
  docToken: string | null;
  rawBaseline: string;
  currentMarkdown: string;
  eol: 'LF' | 'CRLF';
  hasBom: boolean;
  mtimeMs: number | null;
  revision: number;
  savedRevision: number;
  isDirty: boolean;
  hasUncommittedDraft: boolean;
  richMutatedSinceSync: boolean;
  mode: EditorMode;
  anchorLine: number;
  theme: ThemeId;
  focusMode: boolean;
  typewriterMode: boolean;
  autoSave: boolean;
  zoomPercent: number;
  recentFiles: string[];
  customThemes: CustomThemeItem[];
  sidebarOpen: boolean;
  sidebarWidth: number;
  folderPanelOpen: boolean;
  folderPanelWidth: number;
  activeHeadingIndex: number;
  toc: TocHeading[];
  stats: WordStats;
  statusNotice: string | null;
}

export const LARGE_DOC_LINE_LIMIT = 8000;
export const LARGE_DOC_BYTE_LIMIT = 1_500_000;

const DERIVED_METRICS_THROTTLE_BYTES = 32_768;
const DERIVED_METRICS_THROTTLE_MS = 180;

function isCjkCode(code: number): boolean {
  return (
    (code >= 0x4e00 && code <= 0x9fff) ||
    (code >= 0x3400 && code <= 0x4dbf) ||
    (code >= 0xf900 && code <= 0xfaff)
  );
}

function isLatinWordChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

export function computeWordStats(markdown: string): WordStats {
  const len = markdown.length;
  let cjkCount = 0;
  let latinWords = 0;
  let chars = 0;
  let newlineCount = 0;
  let inLatinWord = false;

  for (let i = 0; i < len; i++) {
    const code = markdown.charCodeAt(i);
    if (code === 10) {
      newlineCount++;
      inLatinWord = false;
      continue;
    }
    if (code === 13) {
      if (i + 1 < len && markdown.charCodeAt(i + 1) === 10) {
        inLatinWord = false;
        continue;
      }
      chars++;
      inLatinWord = false;
      continue;
    }
    chars++;
    if (isCjkCode(code)) {
      cjkCount++;
      inLatinWord = false;
    } else if (isLatinWordChar(code)) {
      if (!inLatinWord) {
        latinWords++;
        inLatinWord = true;
      }
    } else if (
      inLatinWord &&
      (code === 39 || code === 0x2019 || code === 45) &&
      i + 1 < len &&
      isLatinWordChar(markdown.charCodeAt(i + 1))
    ) {
      // Interior apostrophe or hyphen inside a Latin word (e.g. `don't`, `auto-save`).
    } else {
      inLatinWord = false;
    }
  }

  const words = cjkCount + latinWords;
  const lines = len === 0 ? 1 : newlineCount + 1;
  const readingMinutes = words === 0 ? 0 : Math.max(1, Math.ceil(words / 300));
  return { words, chars, lines, readingMinutes };
}

function sameWordStats(a: WordStats, b: WordStats): boolean {
  return (
    a.words === b.words &&
    a.chars === b.chars &&
    a.lines === b.lines &&
    a.readingMinutes === b.readingMinutes
  );
}

function sameToc(a: TocHeading[], b: TocHeading[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (
      a[i].id !== b[i].id ||
      a[i].text !== b[i].text ||
      a[i].level !== b[i].level ||
      a[i].line !== b[i].line
    ) {
      return false;
    }
  }
  return true;
}

function cleanHeadingInlineText(raw: string): string {
  // Protect inline code spans so literal HTML/math/markdown tokens inside backticks stay intact.
  const codePlaceholders: string[] = [];
  const withCodeProtected = raw.replace(/(`+)([\s\S]*?)\1/g, (_m, _ticks, inner: string) => {
    const idx = codePlaceholders.length;
    codePlaceholders.push(inner);
    return `\u0000CODE${idx}\u0000`;
  });

  const cleaned = withCodeProtected
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<img\b[^>]*\balt=(?:"([^"]*)"|'([^']*)')[^>]*>/gi, (_m, d1?: string, d2?: string) => d1 ?? d2 ?? '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*)?>/g, '')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(?<!\$|\\)\$([^\s$](?:[^$\n]*[^\s$])?)\$(?!\$)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1');

  return cleaned
    .replace(/\u0000CODE(\d+)\u0000/g, (_m, idxStr: string) => codePlaceholders[Number(idxStr)] ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractMarkdownToc(markdown: string): TocHeading[] {
  const lines = markdown.split(/\r?\n/);
  const toc: TocHeading[] = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let inHtmlComment = false;

  // Skip leading YAML Front Matter so metadata lines & closing `---` never produce bogus headings.
  const fm = extractLeadingFrontMatter(markdown);
  const startLine = fm ? fm.lineCount : 0;

  for (let i = startLine; i < lines.length; i++) {
    const rawLine = lines[i];
    const fenceMatch = rawLine.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (fenceMatch && !inHtmlComment) {
      const markerSeq = fenceMatch[1];
      const rest = fenceMatch[2].trim();
      if (!inFence) {
        if (markerSeq[0] !== '`' || !rest.includes('`')) {
          inFence = true;
          fenceChar = markerSeq[0];
          fenceLen = markerSeq.length;
          continue;
        }
      } else if (markerSeq[0] === fenceChar && markerSeq.length >= fenceLen && rest === '') {
        inFence = false;
        continue;
      }
    }
    if (inFence) continue;

    if (inHtmlComment) {
      const closePos = rawLine.indexOf('-->');
      if (closePos >= 0) {
        inHtmlComment = false;
      }
      continue;
    }
    const trimmedLine = rawLine.trim();
    if (trimmedLine.startsWith('<!--')) {
      if (!trimmedLine.includes('-->')) {
        inHtmlComment = true;
      }
      continue;
    }

    const headingMatch = rawLine.match(/^\s{0,3}(#{1,6})(?:\s+(.*))?$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawTitle = (headingMatch[2] ?? '')
        .replace(/\s+#+\s*$/, '')
        .replace(/^#+\s*$/, '');
      const text = cleanHeadingInlineText(rawTitle);
      if (text) {
        toc.push({
          id: `heading-line-${i + 1}`,
          text,
          level,
          line: i + 1,
        });
      }
      continue;
    }

    // CommonMark Setext headings (`Heading\n===` or `Subtitle\n---`)
    if (i + 1 < lines.length) {
      const candidateTitle = rawLine.trim();
      if (
        candidateTitle &&
        !/^(?:[-*+]\s|\d+[.)]\s|>|`{3,}|~{3,}|\|)/.test(candidateTitle)
      ) {
        const nextLine = lines[i + 1];
        const setextMatch = nextLine.match(/^\s{0,3}(=+|-+)\s*$/);
        if (setextMatch) {
          const text = cleanHeadingInlineText(candidateTitle);
          if (text) {
            toc.push({
              id: `heading-line-${i + 1}`,
              text,
              level: setextMatch[1][0] === '=' ? 1 : 2,
              line: i + 1,
            });
            i++;
          }
        }
      }
    }
  }
  return toc;
}

function isWindowsStylePath(path: string): boolean {
  return path.startsWith('\\\\') || path.startsWith('//') || /^[a-zA-Z]:[\\/]/.test(path);
}

export function normalizeFsPath(path: string): string {
  if (!isWindowsStylePath(path)) {
    return path === '/' ? '/' : path.replace(/\/+$/, '');
  }
  let clean = path;
  if (clean.startsWith('\\\\?\\UNC\\')) {
    clean = `//${clean.slice(8)}`;
  } else if (clean.startsWith('\\\\?\\')) {
    clean = clean.slice(4);
  }
  clean = clean.replace(/\\/g, '/');
  if (/^[a-z]:\//.test(clean)) {
    clean = `${clean[0].toUpperCase()}${clean.slice(1)}`;
  }
  if (clean === '/' || /^[A-Z]:\/$/.test(clean)) return clean;
  return clean.replace(/\/+$/, '');
}

export function normalizeFsPathForMatch(path: string): string {
  const norm = normalizeFsPath(path);
  const isWinLike = /^[A-Z]:\//.test(norm) || norm.startsWith('//');
  return isWinLike ? norm.toLowerCase() : norm;
}

export function isSessionDiskStateSynced(
  tabs: ReadonlyArray<Pick<OpenDocTab, 'entryId' | 'isDirty' | 'hasUncommittedDraft' | 'revision'>>,
  persistedDrafts: ReadonlyMap<string, { revision: number }>,
): boolean {
  const dirtyEntryIds = new Set<string>();
  for (const tab of tabs) {
    if (!tab.isDirty) continue;
    if (tab.hasUncommittedDraft) return false;
    const ack = persistedDrafts.get(tab.entryId);
    if (!ack || ack.revision !== tab.revision) return false;
    dirtyEntryIds.add(tab.entryId);
  }
  for (const persistedEntryId of persistedDrafts.keys()) {
    if (!dirtyEntryIds.has(persistedEntryId)) return false;
  }
  return true;
}

export function getDisplayFileName(
  path: string | null,
  untitledIndex = 1,
  orphanFileName: string | null = null,
): string {
  if (!path) {
    if (orphanFileName) return orphanFileName;
    return untitledIndex <= 1 ? 'Untitled.md' : `Untitled-${untitledIndex}.md`;
  }
  const normalized = normalizeFsPath(path);
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function getTabDisplayLabel(tab: OpenDocTab, allTabs: OpenDocTab[]): string {
  if (!tab.path) {
    if (tab.orphanFileName) {
      return `${tab.orphanFileName} (原文件缺失)`;
    }
    const base = getDisplayFileName(null, tab.untitledIndex);
    const diskCollision = allTabs.some(
      (other) =>
        other.tabId !== tab.tabId &&
        Boolean(other.path) &&
        getDisplayFileName(other.path).toLowerCase() === base.toLowerCase(),
    );
    return diskCollision ? `${base} (未保存)` : base;
  }
  const normSelf = normalizeFsPath(tab.path);
  const selfParts = normSelf.split('/').filter(Boolean);
  if (selfParts.length === 0) return getDisplayFileName(tab.path);

  const otherPartsList = allTabs
    .filter(
      (other) =>
        other.tabId !== tab.tabId &&
        other.path &&
        normalizeFsPath(other.path) !== normSelf,
    )
    .map((other) => normalizeFsPath(other.path!).split('/').filter(Boolean));

  for (let depth = 1; depth <= selfParts.length; depth++) {
    const candidate = selfParts.slice(-depth).join('/');
    const collides = otherPartsList.some(
      (op) => op.length >= depth && op.slice(-depth).join('/') === candidate,
    );
    if (!collides) return candidate;
  }
  return normSelf;
}

export class DocSessionStore {
  private state: DocSessionState;
  private listeners = new Set<() => void>();
  private uncommittedDraftsByTab = new Map<string, Set<symbol>>();
  private tabSeq = 1;
  private entrySeq = 1;
  private untitledSeq = 1;

  constructor(initialMarkdown = '', initialTheme: ThemeId = 'github') {
    const firstTab = this.buildEmptyTab(initialMarkdown, 1);
    this.state = this.composeStateWithTabs(
      {
        sessionId: 1,
        tabs: [firstTab],
        activeTabId: firstTab.tabId,
        anyDirty: false,
        path: null,
        dirPath: null,
        workspaceDir: null,
        docToken: null,
        rawBaseline: initialMarkdown,
        currentMarkdown: initialMarkdown,
        eol: 'LF',
        hasBom: false,
        mtimeMs: null,
        revision: 0,
        savedRevision: 0,
        isDirty: false,
        hasUncommittedDraft: false,
        richMutatedSinceSync: false,
        mode: 'rich',
        anchorLine: 1,
        theme: initialTheme,
        focusMode: false,
        typewriterMode: false,
        autoSave: false,
        zoomPercent: 100,
        recentFiles: [],
        customThemes: [],
        sidebarOpen: true,
        sidebarWidth: 256,
        folderPanelOpen: false,
        folderPanelWidth: 248,
        activeHeadingIndex: 0,
        toc: firstTab.toc,
        stats: firstTab.stats,
        statusNotice: null,
      },
      [firstTab],
      firstTab.tabId,
    );
  }

  private allocEntryId(): string {
    return `e-${Date.now().toString(36)}-${this.entrySeq++}`;
  }

  private buildEmptyTab(markdown = '', explicitUntitledIdx?: number): OpenDocTab {
    const tabId = `tab-${this.tabSeq++}`;
    const entryId = this.allocEntryId();
    const untitledIndex = explicitUntitledIdx ?? this.untitledSeq++;
    if (explicitUntitledIdx && explicitUntitledIdx >= this.untitledSeq) {
      this.untitledSeq = explicitUntitledIdx + 1;
    }
    return {
      tabId,
      entryId,
      untitledIndex,
      orphanFileName: null,
      path: null,
      dirPath: null,
      docToken: null,
      rawBaseline: markdown,
      currentMarkdown: markdown,
      eol: 'LF',
      hasBom: false,
      mtimeMs: null,
      diskMtimeMs: null,
      revision: 0,
      savedRevision: 0,
      isDirty: false,
      hasUncommittedDraft: false,
      richMutatedSinceSync: false,
      mode: 'rich',
      anchorLine: 1,
      viewState: createDefaultTabViewState('rich', 1, 0),
      activeHeadingIndex: 0,
      toc: extractMarkdownToc(markdown),
      stats: computeWordStats(markdown),
    };
  }

  private nextAvailableUntitledIndex(tabs: OpenDocTab[]): number {
    const used = new Set<number>();
    for (const t of tabs) {
      if (!t.path) {
        used.add(t.untitledIndex);
      } else {
        const base = getDisplayFileName(t.path);
        if (/^untitled\.md$/i.test(base)) {
          used.add(1);
        } else {
          const m = base.match(/^untitled-(\d+)\.md$/i);
          if (m) used.add(Number(m[1]));
        }
      }
    }
    let n = 1;
    while (used.has(n)) n++;
    return n;
  }

  private composeStateWithTabs(
    base: DocSessionState,
    tabs: OpenDocTab[],
    activeTabId: string,
  ): DocSessionState {
    const active = tabs.find((t) => t.tabId === activeTabId) ?? tabs[0];
    return {
      ...base,
      tabs,
      activeTabId: active.tabId,
      anyDirty: tabs.some((t) => t.isDirty),
      path: active.path,
      dirPath: active.dirPath,
      docToken: active.docToken,
      rawBaseline: active.rawBaseline,
      currentMarkdown: active.currentMarkdown,
      eol: active.eol,
      hasBom: active.hasBom,
      mtimeMs: active.mtimeMs,
      revision: active.revision,
      savedRevision: active.savedRevision,
      isDirty: active.isDirty,
      hasUncommittedDraft: active.hasUncommittedDraft,
      richMutatedSinceSync: active.richMutatedSinceSync,
      mode: active.mode,
      anchorLine: active.anchorLine,
      activeHeadingIndex: active.activeHeadingIndex,
      toc: active.toc,
      stats: active.stats,
    };
  }

  private updateActiveTab(updater: (tab: OpenDocTab) => OpenDocTab, extra?: Partial<DocSessionState>): void {
    const nextTabs = this.state.tabs.map((t) =>
      t.tabId === this.state.activeTabId ? updater(t) : t,
    );
    this.emit(this.composeStateWithTabs({ ...this.state, ...extra }, nextTabs, this.state.activeTabId));
  }

  getState = (): DocSessionState => this.state;

  getTabById = (tabId: string): OpenDocTab | undefined =>
    this.state.tabs.find((t) => t.tabId === tabId);

  findTabByPath = (path: string): OpenDocTab | undefined => {
    const target = normalizeFsPathForMatch(path);
    return this.state.tabs.find((t) => t.path && normalizeFsPathForMatch(t.path) === target);
  };

  findDirtyTabsUnderPath = (targetPath: string): OpenDocTab[] => {
    const normTarget = normalizeFsPathForMatch(targetPath);
    const prefix = normTarget.endsWith('/') ? normTarget : `${normTarget}/`;
    return this.state.tabs.filter((t) => {
      if (!t.isDirty || !t.path) return false;
      const normDoc = normalizeFsPathForMatch(t.path);
      return normDoc === normTarget || normDoc.startsWith(prefix);
    });
  };

  hasOtherTabWithToken = (docToken: string, excludeTabId?: string): boolean =>
    this.state.tabs.some((t) => t.tabId !== excludeTabId && t.docToken === docToken);

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(next: DocSessionState): void {
    this.state = next;
    for (const fn of this.listeners) fn();
  }

  createNewTab(explicitSessionId?: number, outgoingAnchorLine?: number): OpenDocTab {
    const nextSessionId = explicitSessionId ?? this.state.sessionId + 1;
    const idx = this.nextAvailableUntitledIndex(this.state.tabs);
    const created = this.buildEmptyTab('', idx);
    const prevTabs = this.state.tabs.map((t) =>
      t.tabId === this.state.activeTabId && typeof outgoingAnchorLine === 'number'
        ? { ...t, anchorLine: Math.max(1, outgoingAnchorLine) }
        : t,
    );
    const nextTabs = [...prevTabs, created];
    this.emit(
      this.composeStateWithTabs(
        { ...this.state, sessionId: nextSessionId, statusNotice: null },
        nextTabs,
        created.tabId,
      ),
    );
    return created;
  }

  activateTab(
    tabId: string,
    outgoingAnchorLine?: number,
    explicitSessionId?: number,
  ): OpenDocTab | null {
    const target = this.state.tabs.find((t) => t.tabId === tabId);
    if (!target) return null;
    if (tabId === this.state.activeTabId) {
      if (typeof explicitSessionId === 'number' && explicitSessionId !== this.state.sessionId) {
        this.emit({ ...this.state, sessionId: explicitSessionId });
      }
      return target;
    }
    const nextSessionId = explicitSessionId ?? this.state.sessionId + 1;
    const nextTabs = this.state.tabs.map((t) =>
      t.tabId === this.state.activeTabId && typeof outgoingAnchorLine === 'number'
        ? { ...t, anchorLine: Math.max(1, outgoingAnchorLine) }
        : t,
    );
    this.emit(
      this.composeStateWithTabs(
        { ...this.state, sessionId: nextSessionId, statusNotice: null },
        nextTabs,
        tabId,
      ),
    );
    return this.getTabById(tabId) ?? null;
  }

  closeTab(
    tabId: string,
    explicitSessionIdIfSwitched?: number,
  ): {
    closedTab: OpenDocTab | null;
    switchedActive: boolean;
    nextSessionId: number;
    nextActiveDocToken: string | null;
  } {
    const idx = this.state.tabs.findIndex((t) => t.tabId === tabId);
    if (idx < 0) {
      return {
        closedTab: null,
        switchedActive: false,
        nextSessionId: this.state.sessionId,
        nextActiveDocToken: this.state.docToken,
      };
    }
    const closedTab = this.state.tabs[idx];
    this.uncommittedDraftsByTab.delete(tabId);
    this.cancelPendingDerivedMetrics(tabId);
    if (this.state.tabs.length === 1) {
      const nextSessionId = explicitSessionIdIfSwitched ?? this.state.sessionId + 1;
      const fresh = this.buildEmptyTab('', 1);
      this.emit(
        this.composeStateWithTabs(
          { ...this.state, sessionId: nextSessionId, statusNotice: null },
          [fresh],
          fresh.tabId,
        ),
      );
      return {
        closedTab,
        switchedActive: true,
        nextSessionId,
        nextActiveDocToken: null,
      };
    }

    const remaining = this.state.tabs.filter((t) => t.tabId !== tabId);
    if (tabId !== this.state.activeTabId) {
      this.emit(this.composeStateWithTabs(this.state, remaining, this.state.activeTabId));
      return {
        closedTab,
        switchedActive: false,
        nextSessionId: this.state.sessionId,
        nextActiveDocToken: this.state.docToken,
      };
    }

    const nextActive = remaining[Math.min(idx, remaining.length - 1)];
    const nextSessionId = explicitSessionIdIfSwitched ?? this.state.sessionId + 1;
    this.emit(
      this.composeStateWithTabs(
        { ...this.state, sessionId: nextSessionId, statusNotice: null },
        remaining,
        nextActive.tabId,
      ),
    );
    return {
      closedTab,
      switchedActive: true,
      nextSessionId,
      nextActiveDocToken: nextActive.docToken,
    };
  }

  loadOpenedDocument(
    doc: {
      path: string;
      dirPath: string;
      workspaceRoot?: string;
      docToken: string;
      content: string;
      eol: 'LF' | 'CRLF';
      hasBom: boolean;
      mtimeMs: number;
      byteLen: number;
      lineCount: number;
    },
    options?: {
      explicitSessionId?: number;
      preserveRecentOrder?: boolean;
      outgoingAnchorLine?: number;
    },
  ): { supersededToken: string | null; remountRequired: boolean } {
    const forceSource =
      doc.lineCount > LARGE_DOC_LINE_LIMIT || doc.byteLen > LARGE_DOC_BYTE_LIMIT;
    const updatedRecent = options?.preserveRecentOrder
      ? this.state.recentFiles
      : [doc.path, ...this.state.recentFiles.filter((p) => p !== doc.path)].slice(0, 10);
    const nextSessionId = options?.explicitSessionId ?? this.state.sessionId + 1;

    const existing = this.findTabByPath(doc.path);
    if (existing) {
      const supersededToken =
        existing.docToken && existing.docToken !== doc.docToken ? existing.docToken : null;
      const diskChangedForClean =
        !existing.isDirty &&
        (doc.content !== existing.rawBaseline ||
          doc.eol !== existing.eol ||
          doc.hasBom !== existing.hasBom ||
          doc.mtimeMs !== existing.mtimeMs);
      const shouldRemount = diskChangedForClean || existing.hasUncommittedDraft;
      const nextTabId = shouldRemount ? `tab-${this.tabSeq++}` : existing.tabId;
      if (shouldRemount) {
        this.uncommittedDraftsByTab.delete(existing.tabId);
        this.cancelPendingDerivedMetrics(existing.tabId);
      }
      const nextTabs = this.state.tabs.map((t) => {
        if (t.tabId === existing.tabId) {
          if (diskChangedForClean) {
            return {
              ...t,
              tabId: nextTabId,
              path: doc.path,
              dirPath: doc.dirPath,
              docToken: doc.docToken,
              rawBaseline: doc.content,
              currentMarkdown: doc.content,
              eol: doc.eol,
              hasBom: doc.hasBom,
              mtimeMs: doc.mtimeMs,
              diskMtimeMs: doc.mtimeMs,
              hasUncommittedDraft: false,
              isDirty: false,
              richMutatedSinceSync: false,
              mode: forceSource ? 'source' : t.mode,
              toc: extractMarkdownToc(doc.content),
              stats: computeWordStats(doc.content),
            };
          }
          return {
            ...t,
            tabId: nextTabId,
            path: doc.path,
            dirPath: doc.dirPath,
            docToken: doc.docToken,
            hasUncommittedDraft: shouldRemount ? false : t.hasUncommittedDraft,
            isDirty: shouldRemount
              ? t.currentMarkdown !== t.rawBaseline || Boolean(t.orphanFileName)
              : t.isDirty,
          };
        }
        if (t.tabId === this.state.activeTabId && typeof options?.outgoingAnchorLine === 'number') {
          return { ...t, anchorLine: Math.max(1, options.outgoingAnchorLine) };
        }
        return t;
      });
      this.emit(
        this.composeStateWithTabs(
          {
            ...this.state,
            sessionId: nextSessionId,
            workspaceDir: doc.workspaceRoot || this.state.workspaceDir || doc.dirPath,
            recentFiles: updatedRecent,
            statusNotice: null,
          },
          nextTabs,
          nextTabId,
        ),
      );
      return { supersededToken, remountRequired: shouldRemount };
    }

    const active = this.getTabById(this.state.activeTabId);
    const replaceUntouchedInitial =
      Boolean(active) &&
      !active!.path &&
      !active!.isDirty &&
      active!.revision === 0 &&
      this.state.tabs.length === 1;

    // Always allocate a fresh tabId even when replacing the initial untouched Untitled tab!
    const initMode: EditorMode = forceSource ? 'source' : 'rich';
    const newTab: OpenDocTab = {
      tabId: `tab-${this.tabSeq++}`,
      entryId: this.allocEntryId(),
      untitledIndex: 1,
      orphanFileName: null,
      path: doc.path,
      dirPath: doc.dirPath,
      docToken: doc.docToken,
      rawBaseline: doc.content,
      currentMarkdown: doc.content,
      eol: doc.eol,
      hasBom: doc.hasBom,
      mtimeMs: doc.mtimeMs,
      diskMtimeMs: doc.mtimeMs,
      revision: 0,
      savedRevision: 0,
      isDirty: false,
      hasUncommittedDraft: false,
      richMutatedSinceSync: false,
      mode: initMode,
      anchorLine: 1,
      viewState: createDefaultTabViewState(initMode, 1, 0),
      activeHeadingIndex: 0,
      toc: extractMarkdownToc(doc.content),
      stats: computeWordStats(doc.content),
    };

    const nextTabs = replaceUntouchedInitial
      ? [newTab]
      : [
          ...this.state.tabs.map((t) =>
            t.tabId === this.state.activeTabId && typeof options?.outgoingAnchorLine === 'number'
              ? { ...t, anchorLine: Math.max(1, options.outgoingAnchorLine) }
              : t,
          ),
          newTab,
        ];

    this.emit(
      this.composeStateWithTabs(
        {
          ...this.state,
          sessionId: nextSessionId,
          workspaceDir: doc.workspaceRoot || this.state.workspaceDir || doc.dirPath,
          recentFiles: updatedRecent,
          statusNotice: forceSource ? '大文档已自动启用低内存源码模式' : null,
        },
        nextTabs,
        newTab.tabId,
      ),
    );
    return { supersededToken: null, remountRequired: true };
  }

  applyExternalReload(doc: {
    content: string;
    eol: 'LF' | 'CRLF';
    hasBom: boolean;
    mtimeMs: number;
    byteLen: number;
    lineCount: number;
  }): void {
    const forceSource =
      doc.lineCount > LARGE_DOC_LINE_LIMIT || doc.byteLen > LARGE_DOC_BYTE_LIMIT;
    this.uncommittedDraftsByTab.delete(this.state.activeTabId);
    this.cancelPendingDerivedMetrics(this.state.activeTabId);
    this.updateActiveTab((tab) => {
      const nextRev = tab.revision + 1;
      return {
        ...tab,
        orphanFileName: null,
        rawBaseline: doc.content,
        currentMarkdown: doc.content,
        eol: doc.eol,
        hasBom: doc.hasBom,
        mtimeMs: doc.mtimeMs,
        diskMtimeMs: doc.mtimeMs,
        revision: nextRev,
        savedRevision: nextRev,
        isDirty: false,
        hasUncommittedDraft: false,
        richMutatedSinceSync: false,
        mode: forceSource ? 'source' : tab.mode,
        toc: extractMarkdownToc(doc.content),
        stats: computeWordStats(doc.content),
      };
    });
  }

  setTabUncommittedDraft(tabId: string, token: symbol, dirty: boolean): void {
    const target = this.getTabById(tabId);
    if (!target) return;
    let set = this.uncommittedDraftsByTab.get(tabId);
    if (dirty) {
      if (!set) {
        set = new Set<symbol>();
        this.uncommittedDraftsByTab.set(tabId, set);
      }
      set.add(token);
    } else if (set) {
      set.delete(token);
      if (set.size === 0) {
        this.uncommittedDraftsByTab.delete(tabId);
      }
    }
    const nextHasDraft = (this.uncommittedDraftsByTab.get(tabId)?.size ?? 0) > 0;
    const nextDirty =
      target.currentMarkdown !== target.rawBaseline ||
      Boolean(target.orphanFileName) ||
      nextHasDraft;
    if (nextHasDraft === target.hasUncommittedDraft && nextDirty === target.isDirty) {
      return;
    }
    const nextTabs = this.state.tabs.map((tab) =>
      tab.tabId === tabId
        ? { ...tab, hasUncommittedDraft: nextHasDraft, isDirty: nextDirty }
        : tab,
    );
    this.emit(this.composeStateWithTabs(this.state, nextTabs, this.state.activeTabId));
  }

  private derivedTimersByTab = new Map<string, ReturnType<typeof setTimeout>>();

  private cancelPendingDerivedMetrics(tabId: string): void {
    const timer = this.derivedTimersByTab.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.derivedTimersByTab.delete(tabId);
    }
  }

  private scheduleDerivedMetricsRecompute(tabId: string): void {
    this.cancelPendingDerivedMetrics(tabId);
    const timer = setTimeout(() => {
      this.derivedTimersByTab.delete(tabId);
      const cur = this.getTabById(tabId);
      if (!cur) return;
      const nextToc = extractMarkdownToc(cur.currentMarkdown);
      const nextStats = computeWordStats(cur.currentMarkdown);
      const tocUnchanged = sameToc(cur.toc, nextToc);
      const statsUnchanged = sameWordStats(cur.stats, nextStats);
      if (tocUnchanged && statsUnchanged) return;
      const nextTabs = this.state.tabs.map((tab) =>
        tab.tabId === tabId
          ? {
              ...tab,
              toc: tocUnchanged ? tab.toc : nextToc,
              stats: statsUnchanged ? tab.stats : nextStats,
            }
          : tab,
      );
      this.emit(this.composeStateWithTabs(this.state, nextTabs, this.state.activeTabId));
    }, DERIVED_METRICS_THROTTLE_MS);
    this.derivedTimersByTab.set(tabId, timer);
  }

  applyUserEdit(nextMarkdown: string, fromMode: EditorMode, targetTabId?: string): void {
    const tid = targetTabId ?? this.state.activeTabId;
    const target = this.getTabById(tid);
    if (!target || nextMarkdown === target.currentMarkdown) return;
    const deferDerived = nextMarkdown.length > DERIVED_METRICS_THROTTLE_BYTES;
    const nextTabs = this.state.tabs.map((tab) => {
      if (tab.tabId !== tid) return tab;
      const nextRevision = tab.revision + 1;
      const matchesBaseline = nextMarkdown === tab.rawBaseline && !tab.orphanFileName;
      const savedRevision = matchesBaseline ? nextRevision : tab.savedRevision;
      const hasDraft = (this.uncommittedDraftsByTab.get(tid)?.size ?? 0) > 0;
      const nextMtimeMs =
        matchesBaseline && tab.path && tab.diskMtimeMs !== null ? tab.diskMtimeMs : tab.mtimeMs;
      let toc = tab.toc;
      let stats = tab.stats;
      if (!deferDerived) {
        const computedToc = extractMarkdownToc(nextMarkdown);
        const computedStats = computeWordStats(nextMarkdown);
        toc = sameToc(tab.toc, computedToc) ? tab.toc : computedToc;
        stats = sameWordStats(tab.stats, computedStats) ? tab.stats : computedStats;
      }
      return {
        ...tab,
        currentMarkdown: nextMarkdown,
        mtimeMs: nextMtimeMs,
        revision: nextRevision,
        savedRevision,
        isDirty: !matchesBaseline || hasDraft,
        hasUncommittedDraft: hasDraft,
        richMutatedSinceSync: fromMode === 'rich' ? !matchesBaseline : tab.richMutatedSinceSync,
        toc,
        stats,
      };
    });
    this.emit(this.composeStateWithTabs(this.state, nextTabs, this.state.activeTabId));
    if (deferDerived) {
      this.scheduleDerivedMetricsRecompute(tid);
    } else {
      this.cancelPendingDerivedMetrics(tid);
    }
  }

  discardAllDirtyChanges(): { droppedTokens: string[]; nextActiveDocToken: string | null } {
    const droppedTokens: string[] = [];
    const keptTabs: OpenDocTab[] = [];
    for (const tab of this.state.tabs) {
      this.cancelPendingDerivedMetrics(tab.tabId);
      if (!tab.isDirty) {
        keptTabs.push(tab);
        continue;
      }
      this.uncommittedDraftsByTab.delete(tab.tabId);
      if (!tab.path || !tab.docToken) {
        if (tab.docToken) droppedTokens.push(tab.docToken);
        continue;
      }
      const nextRev = tab.revision + 1;
      keptTabs.push({
        ...tab,
        orphanFileName: null,
        currentMarkdown: tab.rawBaseline,
        mtimeMs: tab.diskMtimeMs ?? tab.mtimeMs,
        revision: nextRev,
        savedRevision: nextRev,
        isDirty: false,
        hasUncommittedDraft: false,
        richMutatedSinceSync: false,
        toc: extractMarkdownToc(tab.rawBaseline),
        stats: computeWordStats(tab.rawBaseline),
      });
    }
    const nextSessionId = this.state.sessionId + 1;
    if (keptTabs.length === 0) {
      const fresh = this.buildEmptyTab('', 1);
      this.emit(
        this.composeStateWithTabs(
          { ...this.state, sessionId: nextSessionId, statusNotice: null },
          [fresh],
          fresh.tabId,
        ),
      );
      return { droppedTokens, nextActiveDocToken: null };
    }
    const nextActive =
      keptTabs.find((t) => t.tabId === this.state.activeTabId) ?? keptTabs[keptTabs.length - 1];
    this.emit(
      this.composeStateWithTabs(
        { ...this.state, sessionId: nextSessionId, statusNotice: null },
        keptTabs,
        nextActive.tabId,
      ),
    );
    return { droppedTokens, nextActiveDocToken: nextActive.docToken };
  }

  switchMode(
    targetMode: EditorMode,
    serializedFromRich?: string,
    anchorLine = 1,
    options?: {
      targetTabId?: string;
      statusNotice?: string | null;
      scrollRatio?: number;
      anchorRatio?: number;
    },
  ): void {
    const targetTabId = options?.targetTabId ?? this.state.activeTabId;
    const targetTab = this.getTabById(targetTabId);
    if (!targetTab || targetMode === targetTab.mode) return;
    this.cancelPendingDerivedMetrics(targetTabId);
    const nextTabs = this.state.tabs.map((tab) => {
      if (tab.tabId !== targetTabId) return tab;
      let nextMarkdown = tab.currentMarkdown;
      if (
        tab.mode === 'rich' &&
        targetMode === 'source' &&
        tab.richMutatedSinceSync &&
        typeof serializedFromRich === 'string'
      ) {
        nextMarkdown = serializedFromRich;
      }
      const matchesBaseline = nextMarkdown === tab.rawBaseline && !tab.orphanFileName;
      const savedRevision = matchesBaseline ? tab.revision : tab.savedRevision;
      const hasDraft = (this.uncommittedDraftsByTab.get(targetTabId)?.size ?? 0) > 0;
      const safeLine = Math.max(1, anchorLine);
      const safeScrollRatio =
        typeof options?.scrollRatio === 'number' && Number.isFinite(options.scrollRatio)
          ? Math.min(1, Math.max(0, options.scrollRatio))
          : 0;
      const safeAnchorRatio =
        typeof options?.anchorRatio === 'number' && Number.isFinite(options.anchorRatio)
          ? Math.min(1, Math.max(0, options.anchorRatio))
          : undefined;
      return {
        ...tab,
        currentMarkdown: nextMarkdown,
        savedRevision,
        isDirty: !matchesBaseline || hasDraft,
        hasUncommittedDraft: hasDraft,
        richMutatedSinceSync: false,
        mode: targetMode,
        anchorLine: safeLine,
        viewState: createDefaultTabViewState(
          targetMode,
          safeLine,
          -1,
          safeScrollRatio,
          safeAnchorRatio,
        ),
        toc: extractMarkdownToc(nextMarkdown),
        stats: computeWordStats(nextMarkdown),
      };
    });
    const extra: Partial<DocSessionState> = {};
    if (options && 'statusNotice' in options && targetTabId === this.state.activeTabId) {
      extra.statusNotice = options.statusNotice ?? null;
    }
    this.emit(this.composeStateWithTabs({ ...this.state, ...extra }, nextTabs, this.state.activeTabId));
  }

  recordSaveSuccess(params: {
    tabId?: string;
    sessionId?: number;
    path: string;
    dirPath: string | null;
    workspaceRoot?: string | null;
    mtimeMs: number;
    docToken: string;
    savedSnapshot: string;
    savedRevision: number;
  }): void {
    let targetTabId = params.tabId;
    if (!targetTabId) {
      if (typeof params.sessionId === 'number' && params.sessionId !== this.state.sessionId) {
        return;
      }
      targetTabId = this.state.activeTabId;
    }
    const target = this.getTabById(targetTabId);
    if (!target) return;

    const updatedRecent = [
      params.path,
      ...this.state.recentFiles.filter((p) => p !== params.path),
    ].slice(0, 10);

    const nextTabs = this.state.tabs.map((tab) => {
      if (tab.tabId !== targetTabId) return tab;
      const matchesSavedContent = tab.currentMarkdown === params.savedSnapshot;
      const effectiveSavedRevision = matchesSavedContent ? tab.revision : params.savedRevision;
      const hasDraft = (this.uncommittedDraftsByTab.get(targetTabId)?.size ?? 0) > 0;
      return {
        ...tab,
        orphanFileName: null,
        path: params.path,
        dirPath: params.dirPath ?? tab.dirPath,
        docToken: params.docToken,
        mtimeMs: params.mtimeMs,
        diskMtimeMs: params.mtimeMs,
        rawBaseline: params.savedSnapshot,
        savedRevision: effectiveSavedRevision,
        isDirty: !matchesSavedContent || hasDraft,
        hasUncommittedDraft: hasDraft,
      };
    });

    this.emit(
      this.composeStateWithTabs(
        {
          ...this.state,
          workspaceDir: this.state.workspaceDir ?? params.workspaceRoot ?? params.dirPath,
          recentFiles: updatedRecent,
          statusNotice: null,
        },
        nextTabs,
        this.state.activeTabId,
      ),
    );
  }

  openWorkspaceFolder(folderPath: string): void {
    this.emit({
      ...this.state,
      workspaceDir: folderPath,
      folderPanelOpen: true,
    });
  }

  restoreWorkspaceFolder(folderPath: string, openPanel: boolean): void {
    if (this.state.workspaceDir) return;
    this.emit({
      ...this.state,
      workspaceDir: folderPath,
      folderPanelOpen: openPanel,
    });
  }

  updateTabViewState(tabId: string, viewState: TabViewState, emitChange = false): void {
    const idx = this.state.tabs.findIndex((t) => t.tabId === tabId);
    if (idx < 0) return;
    const cur = this.state.tabs[idx];
    const nextLine = Math.max(1, viewState.cursorLine);
    const updatedTab: OpenDocTab = {
      ...cur,
      anchorLine: nextLine,
      viewState: {
        ...viewState,
        cursorLine: nextLine,
      },
    };
    const nextTabs = this.state.tabs.slice();
    nextTabs[idx] = updatedTab;
    const nextState =
      tabId === this.state.activeTabId
        ? { ...this.state, tabs: nextTabs, anchorLine: nextLine }
        : { ...this.state, tabs: nextTabs };
    if (emitChange) {
      this.emit(nextState);
    } else {
      this.state = nextState;
    }
  }

  restoreSessionTabs(
    restoredTabs: RestoredTabPayload[],
    activeEntryId: string | null,
    explicitSessionId?: number,
  ): boolean {
    if (restoredTabs.length === 0) return false;
    const seenEntries = new Set<string>(this.state.tabs.map((t) => t.entryId));
    const seenPaths = new Set<string>(
      this.state.tabs
        .filter((t): t is OpenDocTab & { path: string } => Boolean(t.path))
        .map((t) => normalizeFsPathForMatch(t.path)),
    );
    const newTabs: OpenDocTab[] = [];
    for (const item of restoredTabs) {
      if (!item.entryId || seenEntries.has(item.entryId)) continue;
      if (item.path) {
        const norm = normalizeFsPathForMatch(item.path);
        if (seenPaths.has(norm)) continue;
        seenPaths.add(norm);
      }
      seenEntries.add(item.entryId);
      const forceLargeSource =
        item.lineCount > LARGE_DOC_LINE_LIMIT || item.byteLen > LARGE_DOC_BYTE_LIMIT;
      const mode: EditorMode =
        forceLargeSource || item.view?.mode === 'source' ? 'source' : 'rich';
      const cursorLine = Math.max(1, item.view?.cursorLine ?? 1);
      const cursorCol = Math.max(0, item.view?.cursorCol ?? 0);
      const pmPos = typeof item.view?.pmPos === 'number' ? item.view.pmPos : null;
      const scrollTop =
        typeof item.view?.scrollTop === 'number' && Number.isFinite(item.view.scrollTop)
          ? Math.max(0, item.view.scrollTop)
          : 0;
      const scrollRatio =
        typeof item.view?.scrollRatio === 'number' && Number.isFinite(item.view.scrollRatio)
          ? Math.min(1, Math.max(0, item.view.scrollRatio))
          : 0;
      const untitledIdx = Math.max(1, item.untitledIndex || 1);
      if (!item.path && untitledIdx >= this.untitledSeq) {
        this.untitledSeq = untitledIdx + 1;
      }
      const isDirty = Boolean(item.isDirty);
      const revision = isDirty ? Math.max(1, item.draftRevision || 1) : 0;

      newTabs.push({
        tabId: `tab-${this.tabSeq++}`,
        entryId: item.entryId,
        untitledIndex: untitledIdx,
        orphanFileName: item.path ? null : (item.orphanFileName ?? null),
        path: item.path,
        dirPath: item.dirPath,
        docToken: item.docToken,
        rawBaseline: item.rawBaseline,
        currentMarkdown: item.currentMarkdown,
        eol: item.eol === 'CRLF' ? 'CRLF' : 'LF',
        hasBom: Boolean(item.hasBom),
        mtimeMs: item.mtimeMs,
        diskMtimeMs: item.diskMtimeMs ?? item.mtimeMs,
        revision,
        savedRevision: 0,
        isDirty,
        hasUncommittedDraft: false,
        richMutatedSinceSync: false,
        mode,
        anchorLine: cursorLine,
        viewState: {
          mode,
          cursorLine,
          cursorCol,
          pmPos,
          scrollTop,
          scrollRatio,
        },
        activeHeadingIndex: 0,
        toc: extractMarkdownToc(item.currentMarkdown),
        stats: computeWordStats(item.currentMarkdown),
      });
    }
    if (newTabs.length === 0) return false;

    const active = this.getTabById(this.state.activeTabId);
    const replaceUntouchedInitial =
      Boolean(active) &&
      !active!.path &&
      !active!.isDirty &&
      active!.revision === 0 &&
      this.state.tabs.length === 1;

    const nextTabs = replaceUntouchedInitial ? newTabs : [...this.state.tabs, ...newTabs];
    const targetActive =
      (activeEntryId ? newTabs.find((t) => t.entryId === activeEntryId) : undefined) ??
      newTabs[newTabs.length - 1];
    const nextSessionId = explicitSessionId ?? this.state.sessionId + 1;
    const fallbackWs =
      this.state.workspaceDir ||
      restoredTabs.find((d) => d.workspaceRoot)?.workspaceRoot ||
      restoredTabs.find((d) => d.dirPath)?.dirPath ||
      null;
    const activeLargeForced =
      targetActive.mode === 'source' &&
      (targetActive.stats.lines > LARGE_DOC_LINE_LIMIT ||
        targetActive.currentMarkdown.length > LARGE_DOC_BYTE_LIMIT);

    this.emit(
      this.composeStateWithTabs(
        {
          ...this.state,
          sessionId: nextSessionId,
          workspaceDir: fallbackWs,
          statusNotice: activeLargeForced ? '大文档已自动启用低内存源码模式' : null,
        },
        nextTabs,
        targetActive.tabId,
      ),
    );
    return true;
  }

  toggleFolderPanel(): void {
    this.emit({
      ...this.state,
      folderPanelOpen: !this.state.folderPanelOpen,
    });
  }

  setFolderPanelOpen(open: boolean): void {
    if (open === this.state.folderPanelOpen) return;
    this.emit({
      ...this.state,
      folderPanelOpen: open,
    });
  }

  setFolderPanelWidth(width: number): void {
    const clamped = Math.max(150, Math.min(440, Math.round(width)));
    if (clamped === this.state.folderPanelWidth) return;
    this.emit({ ...this.state, folderPanelWidth: clamped });
  }

  applyRenamedTabs(renamedTabs: RenamedTabPayload[]): boolean {
    if (renamedTabs.length === 0) return false;
    const byOldTok = new Map(renamedTabs.map((r) => [r.oldDocToken, r]));
    let activeUpdated = false;
    const nextTabs = this.state.tabs.map((tab) => {
      if (!tab.docToken) return tab;
      const hit = byOldTok.get(tab.docToken);
      if (!hit) return tab;
      if (tab.tabId === this.state.activeTabId) activeUpdated = true;
      return {
        ...tab,
        path: hit.newPath,
        dirPath: hit.newDirPath,
        docToken: hit.newDocToken,
      };
    });
    this.emit(this.composeStateWithTabs(this.state, nextTabs, this.state.activeTabId));
    return activeUpdated;
  }

  purgeDeletedTabTokens(
    deletedDocTokens: string[],
    nextSessionIdIfActiveDeleted: number,
  ): { activeReplaced: boolean; nextActiveDocToken: string | null } {
    if (deletedDocTokens.length === 0) {
      return { activeReplaced: false, nextActiveDocToken: this.state.docToken };
    }
    const delSet = new Set(deletedDocTokens);
    const activeWasDeleted = Boolean(this.state.docToken && delSet.has(this.state.docToken));
    for (const tab of this.state.tabs) {
      if (tab.docToken && delSet.has(tab.docToken)) {
        this.uncommittedDraftsByTab.delete(tab.tabId);
        this.cancelPendingDerivedMetrics(tab.tabId);
      }
    }
    const remaining = this.state.tabs.filter((t) => !(t.docToken && delSet.has(t.docToken)));

    if (remaining.length === 0) {
      const fresh = this.buildEmptyTab('', 1);
      const nextSession = activeWasDeleted ? nextSessionIdIfActiveDeleted : this.state.sessionId + 1;
      this.emit(
        this.composeStateWithTabs(
          { ...this.state, sessionId: nextSession, statusNotice: null },
          [fresh],
          fresh.tabId,
        ),
      );
      return { activeReplaced: true, nextActiveDocToken: null };
    }

    if (!activeWasDeleted) {
      this.emit(this.composeStateWithTabs(this.state, remaining, this.state.activeTabId));
      return { activeReplaced: false, nextActiveDocToken: this.state.docToken };
    }

    const nextActive = remaining[remaining.length - 1];
    this.emit(
      this.composeStateWithTabs(
        { ...this.state, sessionId: nextSessionIdIfActiveDeleted, statusNotice: null },
        remaining,
        nextActive.tabId,
      ),
    );
    return { activeReplaced: true, nextActiveDocToken: nextActive.docToken };
  }

  hydrateUiPreferences(prefs: {
    sidebarOpen?: boolean;
    sidebarWidth?: number;
    folderPanelOpen?: boolean;
    folderPanelWidth?: number;
    autoSave?: boolean;
    zoomPercent?: number;
  }): void {
    this.emit({
      ...this.state,
      sidebarOpen:
        typeof prefs.sidebarOpen === 'boolean' ? prefs.sidebarOpen : this.state.sidebarOpen,
      sidebarWidth:
        typeof prefs.sidebarWidth === 'number'
          ? Math.max(150, Math.min(460, prefs.sidebarWidth))
          : this.state.sidebarWidth,
      folderPanelOpen:
        typeof prefs.folderPanelOpen === 'boolean'
          ? prefs.folderPanelOpen
          : this.state.folderPanelOpen,
      folderPanelWidth:
        typeof prefs.folderPanelWidth === 'number'
          ? Math.max(150, Math.min(440, prefs.folderPanelWidth))
          : this.state.folderPanelWidth,
      autoSave: typeof prefs.autoSave === 'boolean' ? prefs.autoSave : this.state.autoSave,
      zoomPercent:
        typeof prefs.zoomPercent === 'number'
          ? Math.max(80, Math.min(160, prefs.zoomPercent))
          : this.state.zoomPercent,
    });
  }

  setSidebarWidth(width: number): void {
    const clamped = Math.max(150, Math.min(460, Math.round(width)));
    if (clamped === this.state.sidebarWidth) return;
    this.emit({ ...this.state, sidebarWidth: clamped });
  }

  setActiveHeadingIndex(idx: number, targetTabId?: string): void {
    const tid = targetTabId ?? this.state.activeTabId;
    if (tid !== this.state.activeTabId || idx === this.state.activeHeadingIndex) return;
    this.updateActiveTab((tab) => ({ ...tab, activeHeadingIndex: Math.max(0, idx) }));
  }

  toggleAutoSave(): void {
    this.emit({ ...this.state, autoSave: !this.state.autoSave });
  }

  adjustZoom(delta: number | 'reset'): void {
    const next =
      delta === 'reset'
        ? 100
        : Math.max(80, Math.min(160, this.state.zoomPercent + delta));
    if (next === this.state.zoomPercent) return;
    this.emit({ ...this.state, zoomPercent: next });
  }

  setTheme(theme: ThemeId): void {
    this.emit({ ...this.state, theme });
  }

  toggleFocusMode(): void {
    this.emit({ ...this.state, focusMode: !this.state.focusMode });
  }

  toggleTypewriterMode(): void {
    this.emit({ ...this.state, typewriterMode: !this.state.typewriterMode });
  }

  setRecentFiles(recentFiles: string[]): void {
    this.emit({ ...this.state, recentFiles });
  }

  setCustomThemes(customThemes: CustomThemeItem[]): void {
    this.emit({ ...this.state, customThemes });
  }

  toggleSidebar(): void {
    this.emit({ ...this.state, sidebarOpen: !this.state.sidebarOpen });
  }

  ensureOutlineVisible(): void {
    this.emit({ ...this.state, sidebarOpen: true });
  }

  setStatusNotice(notice: string | null): void {
    this.emit({ ...this.state, statusNotice: notice });
  }
}
