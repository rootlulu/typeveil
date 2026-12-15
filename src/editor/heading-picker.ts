import { TextSelection } from '@milkdown/kit/prose/state';
import type { EditorView } from '@milkdown/kit/prose/view';
import { isMacPlatform } from '../bridge/tauri-api';

const LEVEL_ITEMS: ReadonlyArray<{ level: number; label: string; syntax: string }> = [
  { level: 1, label: 'H1', syntax: '#' },
  { level: 2, label: 'H2', syntax: '##' },
  { level: 3, label: 'H3', syntax: '###' },
  { level: 4, label: 'H4', syntax: '####' },
  { level: 5, label: 'H5', syntax: '#####' },
  { level: 6, label: 'H6', syntax: '######' },
  { level: 0, label: '正文', syntax: '¶' },
];

/**
 * Lightweight left-gutter H1..H6 badge & 1-click level switcher mounted inside .paper-column.
 * Never injects DOM text inside <h1>..<h6> so copy/paste and textContent remain 100% pure.
 */
export class HeadingLevelPicker {
  private host: HTMLElement;
  private wrap: HTMLDivElement;
  private triggerBtn: HTMLButtonElement;
  private menuEl: HTMLDivElement;
  private currentView: EditorView | null = null;
  private currentHeadingPos: number | null = null;
  private currentLevel = 0;
  private menuOpen = false;
  private onOutsidePointerDown: (e: MouseEvent) => void;
  private onWindowKeyDown: (e: KeyboardEvent) => void;

  constructor(host: HTMLElement) {
    this.host = host;

    this.wrap = document.createElement('div');
    this.wrap.className = 'typeveil-heading-picker';
    this.wrap.setAttribute('data-testid', 'heading-level-picker');
    this.wrap.hidden = true;

    this.triggerBtn = document.createElement('button');
    this.triggerBtn.type = 'button';
    this.triggerBtn.className = 'typeveil-heading-badge-btn';
    this.triggerBtn.setAttribute('data-testid', 'heading-level-badge');
    this.triggerBtn.title = '点击切换标题级别（或行首按 # / Backspace 修改）';
    this.triggerBtn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    this.triggerBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.menuOpen = !this.menuOpen;
      this.menuEl.hidden = !this.menuOpen;
      this.syncMenuActiveState();
    });

    this.menuEl = document.createElement('div');
    this.menuEl.className = 'typeveil-heading-level-menu';
    this.menuEl.setAttribute('role', 'menu');
    this.menuEl.setAttribute('data-testid', 'heading-level-menu');
    this.menuEl.hidden = true;

    const mod = isMacPlatform() ? '⌘' : 'Ctrl';
    for (const item of LEVEL_ITEMS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'menuitem';
      btn.className = 'typeveil-heading-level-opt';
      btn.dataset.level = String(item.level);
      btn.title = item.level === 0 ? `转为普通段落 (${mod}+0)` : `${item.syntax} ${item.label} (${mod}+${item.level})`;
      btn.textContent = item.label;
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
      });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.applyLevel(item.level);
      });
      this.menuEl.appendChild(btn);
    }

    this.wrap.append(this.triggerBtn, this.menuEl);
    this.host.appendChild(this.wrap);

    this.onOutsidePointerDown = (e: MouseEvent) => {
      if (!this.menuOpen) return;
      if (!this.wrap.contains(e.target as Node)) {
        this.closeMenu();
      }
    };
    this.onWindowKeyDown = (e: KeyboardEvent) => {
      if (this.menuOpen && e.key === 'Escape') {
        e.preventDefault();
        this.closeMenu();
        this.currentView?.focus();
      }
    };
    window.addEventListener('mousedown', this.onOutsidePointerDown, true);
    window.addEventListener('keydown', this.onWindowKeyDown, true);
  }

  private closeMenu(): void {
    this.menuOpen = false;
    this.menuEl.hidden = true;
  }

  private syncMenuActiveState(): void {
    const buttons = this.menuEl.querySelectorAll<HTMLButtonElement>('.typeveil-heading-level-opt');
    buttons.forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.level) === this.currentLevel);
    });
  }

  private applyLevel(targetLevel: number): void {
    const view = this.currentView;
    const pos = this.currentHeadingPos;
    this.closeMenu();
    if (!view || pos === null) return;
    const node = view.state.doc.nodeAt(pos);
    if (!node || node.type.name !== 'heading') return;

    const { from, to } = view.state.selection;
    let tr = view.state.tr;
    if (targetLevel === 0) {
      const pType = view.state.schema.nodes.paragraph;
      if (!pType) return;
      tr = tr.setNodeMarkup(pos, pType, {});
    } else {
      const clamped = Math.max(1, Math.min(6, targetLevel));
      tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, level: clamped });
    }
    const safeFrom = Math.min(from, tr.doc.content.size);
    const safeTo = Math.min(to, tr.doc.content.size);
    tr = tr.setSelection(TextSelection.create(tr.doc, safeFrom, safeTo));
    view.dispatch(tr);
    view.focus();
  }

  syncPosition(view: EditorView): void {
    this.currentView = view;
    const { $from } = view.state.selection;
    if ($from.parent.type.name !== 'heading' || $from.depth !== 1) {
      this.currentHeadingPos = null;
      this.currentLevel = 0;
      this.closeMenu();
      this.wrap.hidden = true;
      return;
    }

    const headingPos = $from.before($from.depth);
    const level = Math.max(1, Math.min(6, Number($from.parent.attrs.level) || 1));
    this.currentHeadingPos = headingPos;
    this.currentLevel = level;
    this.triggerBtn.textContent = `H${level}`;
    this.syncMenuActiveState();

    const domNode = view.nodeDOM(headingPos);
    if (!(domNode instanceof HTMLElement)) {
      this.wrap.hidden = true;
      return;
    }

    const hostRect = this.host.getBoundingClientRect();
    const headRect = domNode.getBoundingClientRect();
    const computedLineHeight = parseFloat(getComputedStyle(domNode).lineHeight);
    const firstLineHeight =
      Number.isFinite(computedLineHeight) && computedLineHeight > 0
        ? Math.min(computedLineHeight, headRect.height)
        : headRect.height;
    const top = Math.max(4, headRect.top - hostRect.top + Math.max(0, (firstLineHeight - 21) / 2));
    this.wrap.style.top = `${Math.round(top)}px`;
    this.wrap.hidden = false;
  }

  hide(): void {
    this.closeMenu();
    this.wrap.hidden = true;
  }

  destroy(): void {
    window.removeEventListener('mousedown', this.onOutsidePointerDown, true);
    window.removeEventListener('keydown', this.onWindowKeyDown, true);
    this.wrap.remove();
  }
}
