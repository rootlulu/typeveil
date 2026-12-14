import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { languages } from '@codemirror/language-data';
import { Compartment, EditorState, StateEffect, StateField } from '@codemirror/state';
import {
  Decoration as CmDecoration,
  type DecorationSet as CmDecorationSet,
  EditorView,
  keymap,
} from '@codemirror/view';
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { Selection, TextSelection } from '@milkdown/kit/prose/state';
import type {
  Decoration as PmDecoration,
  DecorationSource,
  EditorView as ProseEditorView,
  NodeView,
} from '@milkdown/kit/prose/view';
import { desktopApi } from '../bridge/tauri-api';
import { COMMON_EDITOR_CONTENT_ATTRS, minimalCmBaseTheme, typeveilSyntaxHighlight } from './cm6-theme';
import { renderMermaidDiagram } from './mermaid-renderer';

const setBlockSearchDecoEffect = StateEffect.define<CmDecorationSet>();
const blockSearchDecoField = StateField.define<CmDecorationSet>({
  create: () => CmDecoration.none,
  update(prev, tr) {
    let next = tr.docChanged ? prev.map(tr.changes) : prev;
    for (const eff of tr.effects) {
      if (eff.is(setBlockSearchDecoEffect)) {
        next = eff.value;
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// Exclude Mod-/ from CodeMirror's defaultKeymap so Cmd/Ctrl+/ exclusively triggers Mode Toggle.
const filteredCmKeymap = defaultKeymap.filter((b) => b.key !== 'Mod-/' && b.mac !== 'Mod-/');

const COMMON_CODE_LANGS = [
  'bash',
  'sql',
  'typescript',
  'javascript',
  'python',
  'go',
  'rust',
  'java',
  'json',
  'yaml',
  'xml',
  'html',
  'css',
  'c',
  'cpp',
  'mermaid',
];

export class CodeBlockCm6NodeView implements NodeView {
  dom: HTMLElement;
  private editorMount: HTMLDivElement;
  private footer: HTMLDivElement;
  private cm: EditorView;
  private node: ProseNode;
  private view: ProseEditorView;
  private getPos: () => number | undefined;
  private updating = false;
  private langCompartment = new Compartment();
  private langInput: HTMLInputElement;
  private langClearBtn: HTMLButtonElement;
  private langMenu: HTMLDivElement;
  private langMenuOpen = false;
  private langFilterDirty = false;
  private langHighlightIdx = -1;
  private printPre: HTMLPreElement;
  private mermaidPreview: HTMLDivElement;
  private currentLang: string;
  private loadSeq = 0;
  private mermaidSeq = 0;
  private mermaidDebounce: ReturnType<typeof setTimeout> | null = null;
  private themeObserver: MutationObserver | null = null;
  private lastInnerDecorations: DecorationSource | null = null;
  private destroyed = false;

  constructor(
    node: ProseNode,
    view: ProseEditorView,
    getPos: () => number | undefined,
    _decorations?: readonly PmDecoration[],
    innerDecorations?: DecorationSource,
  ) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.currentLang = String(node.attrs.language || '');

    this.dom = document.createElement('div');
    this.dom.className = 'typeveil-codeblock';
    this.dom.setAttribute('data-code-block', 'true');
    this.dom.setAttribute('data-code-lang', this.currentLang.toLowerCase());

    this.editorMount = document.createElement('div');
    this.editorMount.className = 'typeveil-codeblock-cm';

    this.printPre = document.createElement('pre');
    this.printPre.className = 'typeveil-codeblock-print-only';
    this.printPre.textContent = node.textContent;

    this.mermaidPreview = document.createElement('div');
    this.mermaidPreview.className = 'typeveil-mermaid-preview';
    this.mermaidPreview.hidden = true;
    const findMermaidAnchor = (target: EventTarget | null): Element | null =>
      target instanceof Element ? target.closest('a[href], a[xlink\\:href]') : null;
    this.mermaidPreview.addEventListener('mousedown', (e) => {
      if (!this.isMermaid()) return;
      if (findMermaidAnchor(e.target) && (e.ctrlKey || e.metaKey || e.button === 1)) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      this.dom.classList.add('mermaid-editing');
      this.cm.focus();
    });
    this.mermaidPreview.addEventListener('click', (e) => {
      const anchor = findMermaidAnchor(e.target);
      if (!anchor) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.ctrlKey || e.metaKey) {
        const href = (
          anchor.getAttribute('href') ||
          anchor.getAttribute('xlink:href') ||
          ''
        ).trim();
        if (/^https?:\/\//i.test(href)) {
          void desktopApi.openExternalUrl(href);
        }
      }
    });
    this.mermaidPreview.addEventListener('auxclick', (e) => {
      const anchor = findMermaidAnchor(e.target);
      if (!anchor) return;
      e.preventDefault();
      e.stopPropagation();
    });

    const topToolbar = document.createElement('div');
    topToolbar.className = 'typeveil-codeblock-toptools';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'typeveil-codeblock-copy-btn';
    copyBtn.textContent = '复制';
    copyBtn.title = '复制代码';
    copyBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
    });
    copyBtn.addEventListener('click', () => {
      const raw = this.cm.state.doc.toString();
      if (!navigator.clipboard?.writeText) return;
      void navigator.clipboard
        .writeText(raw)
        .then(() => {
          if (this.destroyed) return;
          copyBtn.textContent = '已复制';
          setTimeout(() => {
            if (!this.destroyed) copyBtn.textContent = '复制';
          }, 1400);
        })
        .catch(() => {});
    });
    topToolbar.appendChild(copyBtn);

    const footer = document.createElement('div');
    footer.className = 'typeveil-codeblock-footer';
    this.footer = footer;

    const langWrap = document.createElement('div');
    langWrap.className = 'typeveil-codeblock-lang-wrap';

    this.langInput = document.createElement('input');
    this.langInput.type = 'text';
    this.langInput.className = 'typeveil-codeblock-lang';
    this.langInput.placeholder = '选择语言…';
    this.langInput.value = this.currentLang;
    this.langInput.setAttribute('aria-label', '代码块语言');
    this.langInput.setAttribute('autocomplete', 'off');
    this.langInput.spellcheck = false;

    this.langClearBtn = document.createElement('button');
    this.langClearBtn.type = 'button';
    this.langClearBtn.className = 'typeveil-codeblock-lang-clear';
    this.langClearBtn.title = '清除语言';
    this.langClearBtn.setAttribute('aria-label', '清除语言');
    this.langClearBtn.textContent = '×';
    this.langClearBtn.hidden = !this.currentLang;

    this.langMenu = document.createElement('div');
    this.langMenu.className = 'typeveil-codeblock-lang-menu';
    this.langMenu.setAttribute('role', 'listbox');
    this.langMenu.hidden = true;

    const updateClearVisibility = () => {
      this.langClearBtn.hidden = this.langInput.value.trim().length === 0;
    };

    const closeLangMenu = () => {
      this.langMenuOpen = false;
      this.langFilterDirty = false;
      this.langHighlightIdx = -1;
      this.langMenu.hidden = true;
      this.footer.classList.remove('menu-open');
    };

    const getMenuItems = (): Array<{ value: string; label: string }> => {
      const q = this.langFilterDirty ? this.langInput.value.trim().toLowerCase() : '';
      const filtered = COMMON_CODE_LANGS.filter((lang) => !q || lang.includes(q)).map((lang) => ({
        value: lang,
        label: lang,
      }));
      if (!q || '纯文本'.includes(q) || 'plain'.includes(q) || 'text'.includes(q)) {
        filtered.push({ value: '', label: '纯文本（无语言）' });
      }
      return filtered;
    };

    const renderLangMenu = () => {
      const items = getMenuItems();
      this.langMenu.innerHTML = '';
      if (items.length === 0) {
        this.langMenu.hidden = true;
        return;
      }
      this.langMenu.hidden = false;
      if (this.langHighlightIdx >= items.length) {
        this.langHighlightIdx = items.length - 1;
      }
      items.forEach((item, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.role = 'option';
        btn.className = 'typeveil-codeblock-lang-option';
        if (item.value === this.currentLang.toLowerCase()) {
          btn.classList.add('selected');
        }
        if (idx === this.langHighlightIdx) {
          btn.classList.add('highlighted');
        }
        btn.textContent = item.label;
        btn.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          this.langInput.value = item.value;
          updateClearVisibility();
          this.commitLanguage(item.value);
          closeLangMenu();
          this.cm.focus();
        });
        this.langMenu.appendChild(btn);
      });
    };

    const openLangMenu = (filtered: boolean) => {
      this.langMenuOpen = true;
      this.langFilterDirty = filtered;
      this.langHighlightIdx = -1;
      this.footer.classList.add('menu-open');
      const rect = this.footer.getBoundingClientRect();
      this.langMenu.classList.toggle('open-up', rect.bottom + 225 > window.innerHeight);
      renderLangMenu();
    };

    // Insulate language combobox from ProseMirror & CM6 while letting global app shortcuts (Ctrl+S, Ctrl+/, etc.) reach window.
    for (const evName of ['mousedown', 'click', 'keyup', 'input', 'beforeinput', 'paste', 'cut', 'copy'] as const) {
      footer.addEventListener(evName, (ev) => {
        ev.stopPropagation();
      });
    }
    footer.addEventListener('keydown', (ev) => {
      const mod = ev.ctrlKey || ev.metaKey;
      const isGlobalShortcut =
        ev.key === 'F1' ||
        (mod &&
          ['/', 's', 'S', 'o', 'O', 'n', 'N', 'w', 'W', 'q', 'Q', 'p', 'P', 'f', 'F', 'h', 'H'].includes(
            ev.key,
          ));
      if (!isGlobalShortcut) {
        ev.stopPropagation();
      }
    });

    this.langInput.addEventListener('focus', () => {
      openLangMenu(false);
    });
    this.langInput.addEventListener('click', () => {
      if (!this.langMenuOpen) {
        openLangMenu(false);
      }
    });
    this.langInput.addEventListener('input', () => {
      updateClearVisibility();
      openLangMenu(true);
    });
    this.langInput.addEventListener('blur', () => {
      if (this.destroyed) return;
      const trimmed = this.langInput.value.trim();
      this.langInput.value = trimmed;
      updateClearVisibility();
      this.commitLanguage(trimmed);
      closeLangMenu();
    });
    this.langInput.addEventListener('typeveil-flush-lang', () => {
      if (this.destroyed) return;
      const trimmed = this.langInput.value.trim();
      this.commitLanguage(trimmed);
    });
    this.langInput.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      const items = this.langMenuOpen ? getMenuItems() : [];
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!this.langMenuOpen) {
          openLangMenu(false);
          return;
        }
        if (items.length > 0) {
          this.langHighlightIdx = (this.langHighlightIdx + 1) % items.length;
          renderLangMenu();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (this.langMenuOpen && items.length > 0) {
          this.langHighlightIdx = (this.langHighlightIdx - 1 + items.length) % items.length;
          renderLangMenu();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const picked =
          this.langMenuOpen && this.langHighlightIdx >= 0 && items[this.langHighlightIdx]
            ? items[this.langHighlightIdx].value
            : this.langInput.value.trim();
        this.langInput.value = picked;
        updateClearVisibility();
        this.commitLanguage(picked);
        closeLangMenu();
        this.cm.focus();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.langInput.value = this.currentLang;
        updateClearVisibility();
        closeLangMenu();
        this.cm.focus();
      }
    });

    this.langClearBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.langInput.value = '';
      updateClearVisibility();
      this.commitLanguage('');
      this.langInput.focus();
      openLangMenu(false);
    });

    langWrap.append(this.langInput, this.langClearBtn);
    footer.append(langWrap, this.langMenu);
    this.dom.append(topToolbar, this.editorMount, this.printPre, this.mermaidPreview, footer);

    this.cm = new EditorView({
      parent: this.editorMount,
      state: EditorState.create({
        doc: node.textContent,
        extensions: [
          EditorView.lineWrapping,
          EditorView.contentAttributes.of(COMMON_EDITOR_CONTENT_ATTRS),
          minimalCmBaseTheme,
          typeveilSyntaxHighlight,
          blockSearchDecoField,
          this.langCompartment.of([]),
          EditorView.domEventHandlers({
            focus: () => {
              this.dom.classList.add('cm-block-focused');
              if (this.isMermaid()) {
                this.dom.classList.add('mermaid-editing');
              }
            },
            blur: () => {
              this.dom.classList.remove('cm-block-focused');
              queueMicrotask(() => {
                if (this.destroyed) return;
                if (!this.dom.contains(document.activeElement)) {
                  this.dom.classList.remove('mermaid-editing');
                }
              });
            },
          }),
          keymap.of([
            {
              key: 'ArrowUp',
              run: () => this.maybeEscape('up'),
            },
            {
              key: 'ArrowLeft',
              run: () => this.maybeEscape('left'),
            },
            {
              key: 'ArrowDown',
              run: () => this.maybeEscape('down'),
            },
            {
              key: 'ArrowRight',
              run: () => this.maybeEscape('right'),
            },
            {
              key: 'Escape',
              run: () => {
                if (this.isMermaid()) {
                  this.dom.classList.remove('mermaid-editing');
                  this.exitCodeBlockBelow(false);
                  return true;
                }
                return false;
              },
            },
            {
              key: 'Backspace',
              run: () => {
                if (this.cm.state.doc.length === 0) {
                  const pos = this.getPos();
                  if (typeof pos === 'number') {
                    const tr = this.view.state.tr.setBlockType(
                      pos,
                      pos + this.node.nodeSize,
                      this.view.state.schema.nodes.paragraph,
                    );
                    const safePos = Math.min(pos + 1, tr.doc.content.size);
                    tr.setSelection(TextSelection.near(tr.doc.resolve(safePos)));
                    this.view.dispatch(tr);
                    this.view.focus();
                    return true;
                  }
                }
                return false;
              },
            },
            {
              key: 'Mod-Enter',
              run: () => this.exitCodeBlockBelow(true),
            },
            indentWithTab,
            ...filteredCmKeymap,
          ]),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !this.updating) {
              this.forwardDocChangeToProseMirror();
              const txt = this.cm.state.doc.toString();
              this.printPre.textContent = txt;
              if (this.isMermaid()) {
                this.scheduleMermaidRender(txt, 220);
              }
            }
          }),
        ],
      }),
    });

    this.syncMermaidState(true);
    this.syncSearchDecorations(innerDecorations);
    void this.loadLanguageExtension(this.currentLang);
  }

  private ensureThemeObserver(active: boolean): void {
    if (!active) {
      this.themeObserver?.disconnect();
      this.themeObserver = null;
      return;
    }
    if (this.themeObserver || typeof MutationObserver === 'undefined') return;
    this.themeObserver = new MutationObserver(() => {
      if (this.isMermaid() && !this.destroyed) {
        this.scheduleMermaidRender(this.cm.state.doc.toString(), 0);
      }
    });
    this.themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
  }

  private isMermaid(): boolean {
    return this.currentLang.trim().toLowerCase() === 'mermaid';
  }

  private currentColorScheme(): 'light' | 'dark' {
    const theme = document.documentElement.getAttribute('data-theme');
    if (theme === 'night' || theme === 'nord') return 'dark';
    if (theme && ['github', 'newsprint', 'vue', 'lapis'].includes(theme)) return 'light';
    if (typeof window !== 'undefined' && typeof getComputedStyle === 'function') {
      const bg = getComputedStyle(document.body).backgroundColor;
      const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
      if (m) {
        const lum = Number(m[1]) * 0.299 + Number(m[2]) * 0.587 + Number(m[3]) * 0.114;
        if (lum < 128) return 'dark';
      }
    }
    return 'light';
  }

  private syncMermaidState(immediate: boolean): void {
    const mmd = this.isMermaid();
    this.ensureThemeObserver(mmd);
    this.dom.setAttribute('data-code-lang', this.currentLang.trim().toLowerCase());
    this.dom.classList.toggle('typeveil-codeblock-mermaid', mmd);
    if (!mmd) {
      this.mermaidSeq++;
      if (this.mermaidDebounce) {
        clearTimeout(this.mermaidDebounce);
        this.mermaidDebounce = null;
      }
      this.mermaidPreview.hidden = true;
      this.mermaidPreview.innerHTML = '';
      this.dom.classList.remove('mermaid-editing', 'mermaid-has-svg');
      return;
    }
    this.mermaidPreview.hidden = false;
    const code = this.cm.state.doc.toString();
    if (!code.trim()) {
      this.dom.classList.add('mermaid-editing');
    }
    this.scheduleMermaidRender(code, immediate ? 0 : 220);
  }

  private scheduleMermaidRender(code: string, delayMs: number): void {
    if (this.mermaidDebounce) {
      clearTimeout(this.mermaidDebounce);
      this.mermaidDebounce = null;
    }
    if (delayMs <= 0) {
      void this.renderMermaidNow(code, this.currentColorScheme());
      return;
    }
    this.mermaidDebounce = setTimeout(() => {
      this.mermaidDebounce = null;
      if (!this.destroyed && this.isMermaid()) {
        void this.renderMermaidNow(code, this.currentColorScheme());
      }
    }, delayMs);
  }

  private async renderMermaidNow(code: string, scheme: 'light' | 'dark'): Promise<void> {
    const seq = ++this.mermaidSeq;
    if (!code.trim()) {
      this.mermaidPreview.innerHTML = '';
      this.dom.classList.remove('mermaid-has-svg');
      const hint = document.createElement('div');
      hint.className = 'typeveil-mermaid-empty';
      hint.textContent = '输入 Mermaid 图表源码（如 flowchart LR）';
      this.mermaidPreview.appendChild(hint);
      return;
    }
    const res = await renderMermaidDiagram(code, scheme);
    if (this.destroyed || seq !== this.mermaidSeq || !this.isMermaid()) return;
    this.mermaidPreview.innerHTML = '';
    if (res.ok && res.svg) {
      this.mermaidPreview.innerHTML = res.svg;
      this.dom.classList.add('mermaid-has-svg');
    } else {
      // Never display an outdated diagram when current syntax is invalid.
      this.dom.classList.remove('mermaid-has-svg');
      this.dom.classList.add('mermaid-editing');
      const errBox = document.createElement('div');
      errBox.className = 'typeveil-mermaid-error';
      errBox.textContent = `Mermaid 语法待修正：${res.error || '解析失败'}`;
      this.mermaidPreview.appendChild(errBox);
    }
  }

  private syncSearchDecorations(innerDecorations?: DecorationSource): void {
    if (this.destroyed || !innerDecorations) return;
    if (this.lastInnerDecorations === innerDecorations) return;
    this.lastInnerDecorations = innerDecorations;
    const docLen = this.cm.state.doc.length;
    const ranges: Array<ReturnType<ReturnType<typeof CmDecoration.mark>['range']>> = [];
    innerDecorations.forEachSet((set) => {
      for (const d of set.find()) {
        const spec = d.spec as { searchMatch?: boolean; active?: boolean } | undefined;
        if (!spec?.searchMatch) continue;
        const from = Math.max(0, Math.min(d.from, docLen));
        const to = Math.max(0, Math.min(d.to, docLen));
        if (from < to) {
          ranges.push(
            CmDecoration.mark({
              class: spec.active
                ? 'typeveil-find-match typeveil-find-match-active'
                : 'typeveil-find-match',
            }).range(from, to),
          );
        }
      }
    });
    const nextDeco = ranges.length > 0 ? CmDecoration.set(ranges, true) : CmDecoration.none;
    this.cm.dispatch({ effects: setBlockSearchDecoEffect.of(nextDeco) });
  }

  private commitLanguage(nextLang: string): void {
    if (this.destroyed || nextLang === this.currentLang) return;
    const pos = this.getPos();
    if (typeof pos !== 'number') return;
    this.currentLang = nextLang;
    const tr = this.view.state.tr.setNodeMarkup(pos, undefined, {
      ...this.node.attrs,
      language: nextLang,
    });
    this.updating = true;
    try {
      this.view.dispatch(tr);
      this.node = this.view.state.doc.nodeAt(pos) ?? this.node;
    } finally {
      this.updating = false;
    }
    this.syncMermaidState(true);
    void this.loadLanguageExtension(nextLang);
  }

  private async loadLanguageExtension(langName: string): Promise<void> {
    if (this.destroyed) return;
    const seq = ++this.loadSeq;
    if (!langName) {
      if (!this.destroyed && this.cm.dom.isConnected) {
        this.cm.dispatch({ effects: this.langCompartment.reconfigure([]) });
      }
      return;
    }
    const desc = languages.find(
      (l) =>
        l.name.toLowerCase() === langName.toLowerCase() ||
        l.alias.some((a) => a.toLowerCase() === langName.toLowerCase()),
    );
    if (!desc) {
      if (!this.destroyed && this.cm.dom.isConnected) {
        this.cm.dispatch({ effects: this.langCompartment.reconfigure([]) });
      }
      return;
    }
    try {
      const support = await desc.load();
      if (!this.destroyed && seq === this.loadSeq && this.cm.dom.isConnected) {
        this.cm.dispatch({ effects: this.langCompartment.reconfigure(support) });
      }
    } catch {
      // Ignore lazy language load failure; keep plain monospace code block operable.
    }
  }

  private forwardDocChangeToProseMirror(): void {
    if (this.destroyed) return;
    const pos = this.getPos();
    if (typeof pos !== 'number') return;
    const newText = this.cm.state.doc.toString();
    const curText = this.node.textContent;
    if (newText === curText) return;

    let start = 0;
    let curEnd = curText.length;
    let newEnd = newText.length;
    while (start < curEnd && start < newEnd && curText.charCodeAt(start) === newText.charCodeAt(start)) {
      start++;
    }
    while (
      curEnd > start &&
      newEnd > start &&
      curText.charCodeAt(curEnd - 1) === newText.charCodeAt(newEnd - 1)
    ) {
      curEnd--;
      newEnd--;
    }

    const offset = pos + 1;
    const tr = this.view.state.tr.replaceWith(
      offset + start,
      offset + curEnd,
      newText.slice(start, newEnd)
        ? this.view.state.schema.text(newText.slice(start, newEnd))
        : [],
    );
    this.updating = true;
    try {
      this.view.dispatch(tr);
    } finally {
      this.updating = false;
    }
  }

  private maybeEscape(dir: 'up' | 'down' | 'left' | 'right'): boolean {
    const sel = this.cm.state.selection.main;
    if (!sel.empty) return false;
    const line = this.cm.state.doc.lineAt(sel.head);
    const atStart =
      (dir === 'left' && sel.head === 0) || (dir === 'up' && line.number === 1);
    const atEnd =
      (dir === 'right' && sel.head === this.cm.state.doc.length) ||
      (dir === 'down' && line.number === this.cm.state.doc.lines);
    if (!atStart && !atEnd) return false;

    const pos = this.getPos();
    if (typeof pos !== 'number') return false;
    const targetPos = atStart ? pos : pos + this.node.nodeSize;
    const nearSel = Selection.near(this.view.state.doc.resolve(targetPos), atStart ? -1 : 1);
    this.view.dispatch(this.view.state.tr.setSelection(nearSel).scrollIntoView());
    this.view.focus();
    return true;
  }

  private exitCodeBlockBelow(insertParagraph: boolean): boolean {
    const pos = this.getPos();
    if (typeof pos !== 'number') return false;
    const after = pos + this.node.nodeSize;
    if (insertParagraph) {
      const pNode = this.view.state.schema.nodes.paragraph.create();
      const tr = this.view.state.tr.insert(after, pNode);
      tr.setSelection(TextSelection.create(tr.doc, after + 1));
      this.view.dispatch(tr.scrollIntoView());
    } else {
      const nearSel = Selection.near(
        this.view.state.doc.resolve(Math.min(after, this.view.state.doc.content.size)),
        1,
      );
      this.view.dispatch(this.view.state.tr.setSelection(nearSel).scrollIntoView());
    }
    this.view.focus();
    return true;
  }

  update(
    node: ProseNode,
    _decorations?: readonly PmDecoration[],
    innerDecorations?: DecorationSource,
  ): boolean {
    if (node.type !== this.node.type) return false;
    this.node = node;
    const nextLang = String(node.attrs.language || '');
    const langChanged = nextLang !== this.currentLang;
    if (langChanged) {
      this.currentLang = nextLang;
      if (document.activeElement !== this.langInput) {
        this.langInput.value = nextLang;
        this.langClearBtn.hidden = nextLang.trim().length === 0;
      }
      this.syncMermaidState(true);
      void this.loadLanguageExtension(nextLang);
    }
    const newText = node.textContent;
    const curText = this.cm.state.doc.toString();
    if (newText !== curText) {
      let start = 0;
      let curEnd = curText.length;
      let newEnd = newText.length;
      while (
        start < curEnd &&
        start < newEnd &&
        curText.charCodeAt(start) === newText.charCodeAt(start)
      ) {
        start++;
      }
      while (
        curEnd > start &&
        newEnd > start &&
        curText.charCodeAt(curEnd - 1) === newText.charCodeAt(newEnd - 1)
      ) {
        curEnd--;
        newEnd--;
      }
      this.updating = true;
      try {
        this.cm.dispatch({
          changes: { from: start, to: curEnd, insert: newText.slice(start, newEnd) },
        });
        this.printPre.textContent = newText;
      } finally {
        this.updating = false;
      }
      if (this.isMermaid()) {
        this.scheduleMermaidRender(newText, 120);
      }
    }
    this.syncSearchDecorations(innerDecorations);
    return true;
  }

  selectNode(): void {
    if (this.isMermaid()) {
      this.dom.classList.add('mermaid-editing');
    }
    this.cm.focus();
  }

  stopEvent(e: Event): boolean {
    if (e.target instanceof Node && this.footer.contains(e.target)) {
      if (e instanceof KeyboardEvent && (e.metaKey || e.ctrlKey) && (e.key === 's' || e.key === 'S')) {
        return false;
      }
      return true;
    }
    if (e instanceof KeyboardEvent) {
      if (
        (e.metaKey || e.ctrlKey) &&
        [
          '/',
          's',
          'S',
          'o',
          'O',
          'n',
          'N',
          'w',
          'W',
          'p',
          'P',
          'f',
          'F',
          'h',
          'H',
          'z',
          'Z',
          'y',
          'Y',
          'Tab',
        ].includes(e.key)
      ) {
        return false;
      }
      if (e.key === 'F1' || e.key === 'F8' || e.key === 'F9') {
        return false;
      }
    }
    return true;
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.loadSeq++;
    this.mermaidSeq++;
    if (this.mermaidDebounce) {
      clearTimeout(this.mermaidDebounce);
      this.mermaidDebounce = null;
    }
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.cm.destroy();
  }
}
