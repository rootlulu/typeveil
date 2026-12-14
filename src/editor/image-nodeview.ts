import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import { TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView as ProseEditorView, NodeView } from '@milkdown/kit/prose/view';
import { resolveMdAssetUrl } from '../bridge/tauri-api';
import { sanitizeHtmlImageSrc } from './html-sanitizer';
import type { MathDraftRegistry } from './math-plugin';

/**
 * Seamless Image NodeView:
 * - Keeps ProseMirror AST `node.attrs.src` strictly clean (`./assets/xxx.png`), translating ONLY on DOM `<img>`.
 * - Clicking image reveals inline editable `![描述](路径)` bar + Delete button (zero export/print pollution).
 * - Shows a clear broken-image fallback card when the image path fails to load.
 */
export class SafeImageNodeView implements NodeView {
  dom: HTMLElement;
  private img: HTMLImageElement;
  private errorBox: HTMLDivElement;
  private editorBar: HTMLDivElement;
  private altInput: HTMLInputElement;
  private srcInput: HTMLInputElement;
  private node: ProseNode;
  private view: ProseEditorView;
  private getPos: () => number | undefined;
  private getDocToken: () => string | null;
  private onDraftDirtyChange?: (token: symbol, dirty: boolean) => void;
  private readonly draftToken = Symbol('imageDraft');
  private reportedDraftDirty = false;
  private unregisterDraft: (() => void) | null = null;
  private editing = false;
  private editingOwnerNode: ProseNode | null = null;
  private destroyed = false;
  private onOutsideDown: (e: MouseEvent) => void;

  constructor(
    node: ProseNode,
    view: ProseEditorView,
    getPos: () => number | undefined,
    getDocToken: () => string | null,
    draftRegistry?: MathDraftRegistry,
    onDraftDirtyChange?: (token: symbol, dirty: boolean) => void,
  ) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.getDocToken = getDocToken;
    this.onDraftDirtyChange = onDraftDirtyChange;

    this.dom = document.createElement('span');
    this.dom.className = 'typeveil-image-wrapper';

    this.img = document.createElement('img');
    this.img.className = 'typeveil-image';

    this.errorBox = document.createElement('div');
    this.errorBox.className = 'typeveil-image-broken';
    this.errorBox.hidden = true;

    this.editorBar = document.createElement('div');
    this.editorBar.className = 'typeveil-image-editor-bar';
    this.editorBar.setAttribute('data-testid', 'image-editor-bar');
    this.editorBar.hidden = true;

    const altPrefix = document.createElement('span');
    altPrefix.className = 'typeveil-image-syntax';
    altPrefix.textContent = '![';

    this.altInput = document.createElement('input');
    this.altInput.type = 'text';
    this.altInput.className = 'typeveil-image-input alt';
    this.altInput.placeholder = '图片描述';
    this.altInput.setAttribute('data-testid', 'image-alt-input');
    this.altInput.spellcheck = false;

    const midSyntax = document.createElement('span');
    midSyntax.className = 'typeveil-image-syntax';
    midSyntax.textContent = '](';

    this.srcInput = document.createElement('input');
    this.srcInput.type = 'text';
    this.srcInput.className = 'typeveil-image-input src';
    this.srcInput.placeholder = '图片路径或 URL';
    this.srcInput.setAttribute('data-testid', 'image-src-input');
    this.srcInput.spellcheck = false;

    const endSyntax = document.createElement('span');
    endSyntax.className = 'typeveil-image-syntax';
    endSyntax.textContent = ')';

    const applyBtn = document.createElement('button');
    applyBtn.type = 'button';
    applyBtn.className = 'typeveil-image-bar-btn primary';
    applyBtn.setAttribute('data-testid', 'image-apply-btn');
    applyBtn.textContent = '应用';
    applyBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    applyBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.commitChanges();
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'typeveil-image-bar-btn danger';
    delBtn.setAttribute('data-testid', 'image-delete-btn');
    delBtn.textContent = '删除';
    delBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    delBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.deleteImage();
    });

    for (const inp of [this.altInput, this.srcInput]) {
      inp.addEventListener('input', () => {
        if (!this.editing) return;
        const modified =
          this.altInput.value !== String(this.node.attrs.alt || '') ||
          this.srcInput.value.trim() !== String(this.node.attrs.src || '');
        this.setReportedDraftDirty(modified);
      });
      inp.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          this.commitChanges();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          this.closeEditor(true);
        }
      });
    }

    for (const evName of ['mousedown', 'click', 'keyup', 'input', 'beforeinput', 'paste', 'cut', 'copy'] as const) {
      this.editorBar.addEventListener(evName, (ev) => ev.stopPropagation());
    }
    this.editorBar.addEventListener('keydown', (ev) => {
      const mod = ev.ctrlKey || ev.metaKey;
      const isGlobal = mod && ['/', 's', 'S', 'w', 'W', 'q', 'Q'].includes(ev.key);
      if (!isGlobal) ev.stopPropagation();
    });

    this.editorBar.append(altPrefix, this.altInput, midSyntax, this.srcInput, endSyntax, applyBtn, delBtn);

    const openOnClick = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      this.openEditor();
    };
    this.img.addEventListener('click', openOnClick);
    this.errorBox.addEventListener('click', openOnClick);

    this.img.addEventListener('load', () => {
      this.img.hidden = false;
      this.errorBox.hidden = true;
    });
    this.img.addEventListener('error', () => {
      const rawSrc = String(this.node.attrs.src || '');
      if (!rawSrc) return;
      this.img.hidden = true;
      this.errorBox.textContent = `图片加载失败（点击编辑路径）：${rawSrc}`;
      this.errorBox.hidden = false;
    });

    this.dom.append(this.img, this.errorBox, this.editorBar);
    this.syncDomAttrs(node);

    this.onOutsideDown = (e: MouseEvent) => {
      if (!this.editing) return;
      if (!this.dom.contains(e.target as Node)) {
        this.commitChanges(false);
      }
    };
    window.addEventListener('mousedown', this.onOutsideDown, true);
    this.unregisterDraft =
      draftRegistry?.register(() => {
        if (this.editing) {
          this.commitChanges(false);
        }
      }) ?? null;
  }

  private setReportedDraftDirty(dirty: boolean): void {
    if (this.reportedDraftDirty === dirty) return;
    this.reportedDraftDirty = dirty;
    this.onDraftDirtyChange?.(this.draftToken, dirty);
  }

  private openEditor(): void {
    if (this.destroyed) return;
    this.editing = true;
    this.editingOwnerNode = this.node;
    this.dom.classList.add('selected');
    this.altInput.value = String(this.node.attrs.alt || '');
    this.srcInput.value = String(this.node.attrs.src || '');
    this.editorBar.hidden = false;
    this.altInput.focus();
  }

  private closeEditor(refocusEditor: boolean): void {
    this.editing = false;
    this.editingOwnerNode = null;
    this.setReportedDraftDirty(false);
    this.dom.classList.remove('selected');
    this.editorBar.hidden = true;
    if (refocusEditor && !this.destroyed) {
      this.view.focus();
    }
  }

  private commitChanges(refocusEditor = true): void {
    if (this.destroyed) return;
    const pos = this.getPos();
    const owner = this.editingOwnerNode;
    const nextAlt = this.altInput.value;
    const nextSrc = this.srcInput.value.trim();
    if (typeof pos !== 'number') {
      this.closeEditor(false);
      return;
    }
    const liveNode = this.view.state.doc.nodeAt(pos);
    if (owner && liveNode !== owner) {
      this.closeEditor(refocusEditor);
      return;
    }
    if (!nextSrc) {
      this.deleteImage(refocusEditor);
      return;
    }
    if (nextAlt !== String(this.node.attrs.alt || '') || nextSrc !== String(this.node.attrs.src || '')) {
      const tr = this.view.state.tr.setNodeMarkup(pos, undefined, {
        ...this.node.attrs,
        alt: nextAlt,
        src: nextSrc,
      });
      this.view.dispatch(tr);
    }
    this.closeEditor(refocusEditor);
  }

  private deleteImage(refocusEditor = true): void {
    if (this.destroyed) return;
    const pos = this.getPos();
    if (typeof pos !== 'number') {
      this.closeEditor(false);
      return;
    }
    const tr = this.view.state.tr.delete(pos, pos + this.node.nodeSize);
    const safePos = Math.min(pos, tr.doc.content.size);
    tr.setSelection(TextSelection.near(tr.doc.resolve(safePos)));
    this.view.dispatch(tr);
    this.closeEditor(refocusEditor);
  }

  private syncDomAttrs(node: ProseNode): void {
    const rawSrc = String(node.attrs.src || '');
    const alt = String(node.attrs.alt || '');
    const title = String(node.attrs.title || '');
    this.img.setAttribute('data-raw-src', rawSrc);
    this.img.alt = alt;
    if (title) {
      this.img.title = title;
    } else {
      this.img.removeAttribute('title');
    }
    const approvedSrc = rawSrc ? sanitizeHtmlImageSrc(rawSrc) : null;
    if (approvedSrc) {
      this.img.hidden = false;
      this.errorBox.hidden = true;
      this.img.src = resolveMdAssetUrl(approvedSrc, this.getDocToken());
    } else if (rawSrc) {
      this.img.removeAttribute('src');
      this.img.hidden = true;
      this.errorBox.textContent = `已阻止不安全图片地址（点击编辑路径）：${rawSrc}`;
      this.errorBox.hidden = false;
    } else {
      this.img.removeAttribute('src');
      this.img.hidden = false;
      this.errorBox.hidden = true;
    }
    if (!this.editing) {
      this.altInput.value = alt;
      this.srcInput.value = rawSrc;
    }
  }

  selectNode(): void {
    this.dom.classList.add('selected');
  }

  deselectNode(): void {
    if (!this.editing) {
      this.dom.classList.remove('selected');
    }
  }

  stopEvent(e: Event): boolean {
    if (e.target instanceof Node && this.editorBar.contains(e.target)) {
      if (
        e instanceof KeyboardEvent &&
        (e.metaKey || e.ctrlKey) &&
        ['s', 'S', '/', 'w', 'W', 'q', 'Q'].includes(e.key)
      ) {
        return false;
      }
      return true;
    }
    return false;
  }

  update(node: ProseNode): boolean {
    if (node.type !== this.node.type) return false;
    const externalReplace = this.editing && this.editingOwnerNode !== null && node !== this.editingOwnerNode;
    this.node = node;
    if (externalReplace) {
      // External Undo/Redo replaced this image node: reset stale inputs so outside-click never overwrites Undo.
      this.editingOwnerNode = node;
      this.altInput.value = String(node.attrs.alt || '');
      this.srcInput.value = String(node.attrs.src || '');
      this.setReportedDraftDirty(false);
    }
    this.syncDomAttrs(node);
    return true;
  }

  ignoreMutation(): boolean {
    return true;
  }

  destroy(): void {
    this.destroyed = true;
    this.editing = false;
    this.editingOwnerNode = null;
    this.setReportedDraftDirty(false);
    this.unregisterDraft?.();
    this.unregisterDraft = null;
    window.removeEventListener('mousedown', this.onOutsideDown, true);
  }
}
