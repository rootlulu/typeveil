import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  deleteColumn,
  deleteRow,
  deleteTable,
  isInTable,
  selectedRect,
} from '@milkdown/kit/prose/tables';
import type { EditorView as ProseEditorView } from '@milkdown/kit/prose/view';
import { isMacPlatform } from '../bridge/tauri-api';

/**
 * Typeveil-grade monochrome floating table toolbar positioned strictly with `position: absolute`
 * above the active `<table>` (zero layout shift): shows live `columns × rows` dimensions, active alignment,
 * insert row above/below, insert column left/right, delete row/col, and delete table.
 */
export class TableFloatingToolbar {
  private el: HTMLDivElement;
  private dimBadge: HTMLSpanElement;
  private alignLeftBtn: HTMLButtonElement;
  private alignCenterBtn: HTMLButtonElement;
  private alignRightBtn: HTMLButtonElement;
  private addRowBeforeBtn: HTMLButtonElement;
  private deleteRowBtn: HTMLButtonElement;
  private view: ProseEditorView | null = null;
  private hostContainer: HTMLElement;

  constructor(hostContainer: HTMLElement) {
    this.hostContainer = hostContainer;
    this.el = document.createElement('div');
    this.el.className = 'typeveil-table-toolbar';
    this.el.setAttribute('data-testid', 'table-toolbar');
    this.el.hidden = true;

    const mkBtn = (
      title: string,
      testId: string,
      svgInner: string,
      onClick: () => void,
    ): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'typeveil-table-tool-btn';
      btn.title = title;
      btn.setAttribute('aria-label', title);
      btn.setAttribute('data-testid', testId);
      btn.innerHTML = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">${svgInner}</svg>`;
      // Preserve ProseMirror table cell selection & focus on pointer down; trigger on click for keyboard/a11y parity.
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
      });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        if (!btn.disabled) {
          onClick();
        }
      });
      return btn;
    };

    const mkSep = (): HTMLSpanElement => {
      const s = document.createElement('span');
      s.className = 'typeveil-table-tool-sep';
      return s;
    };

    this.dimBadge = document.createElement('span');
    this.dimBadge.className = 'typeveil-table-dim-badge';
    this.dimBadge.setAttribute('data-testid', 'table-dim-badge');
    this.dimBadge.title = '当前表格尺寸（列 × 行）';
    this.dimBadge.textContent = '3 × 3';

    this.alignLeftBtn = mkBtn(
      '列左对齐',
      'table-align-left',
      '<path d="M2.5 4h11M2.5 8h7M2.5 12h9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
      () => this.applyColumnAlignment('left'),
    );
    this.alignCenterBtn = mkBtn(
      '列居中对齐',
      'table-align-center',
      '<path d="M2.5 4h11M4.5 8h7M3.5 12h9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
      () => this.applyColumnAlignment('center'),
    );
    this.alignRightBtn = mkBtn(
      '列右对齐',
      'table-align-right',
      '<path d="M2.5 4h11M6.5 8h7M4.5 12h9" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>',
      () => this.applyColumnAlignment('right'),
    );

    this.addRowBeforeBtn = mkBtn(
      '在上方插入行（表头上方不可插）',
      'table-add-row-before',
      '<rect x="2" y="5.5" width="9" height="8" rx="1" stroke="currentColor" stroke-width="1.2"/><path d="M2 9.5h9M13.5 2.5v4M11.5 4.5h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
      () => {
        if (!this.view || !isInTable(this.view.state)) return;
        const rect = this.safeSelectedRect(this.view.state);
        if (!rect || rect.top === 0) return;
        addRowBefore(this.view.state, this.view.dispatch);
        this.syncPosition(this.view);
      },
    );

    const modLabel = isMacPlatform() ? '⌘' : 'Ctrl';
    const addRowBtn = mkBtn(
      `在下方插入行 (${modLabel}+Enter)`,
      'table-add-row',
      '<rect x="2" y="2.5" width="9" height="8.5" rx="1" stroke="currentColor" stroke-width="1.2"/><path d="M2 6.8h9M13.5 9.5v4M11.5 11.5h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
      () => {
        if (!this.view || !isInTable(this.view.state)) return;
        addRowAfter(this.view.state, this.view.dispatch);
        this.syncPosition(this.view);
      },
    );

    this.deleteRowBtn = mkBtn(
      '删除当前行（表头不可删）',
      'table-del-row',
      '<rect x="2" y="2.5" width="9" height="11" rx="1" stroke="currentColor" stroke-width="1.2"/><path d="M2 8h9M11.5 9h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
      () => {
        if (!this.view || !isInTable(this.view.state)) return;
        const rect = this.safeSelectedRect(this.view.state);
        if (!rect || rect.top === 0) return;
        deleteRow(this.view.state, this.view.dispatch);
        this.syncPosition(this.view);
      },
    );

    const addColBeforeBtn = mkBtn(
      '在左侧插入列',
      'table-add-col-before',
      '<rect x="5.5" y="2.5" width="8.5" height="11" rx="1" stroke="currentColor" stroke-width="1.2"/><path d="M9.8 2.5v11M3 6v4M1 8h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
      () => {
        if (!this.view || !isInTable(this.view.state)) return;
        addColumnBefore(this.view.state, this.view.dispatch);
        this.syncPosition(this.view);
      },
    );

    const addColBtn = mkBtn(
      '在右侧插入列',
      'table-add-col',
      '<rect x="2" y="2.5" width="8.5" height="11" rx="1" stroke="currentColor" stroke-width="1.2"/><path d="M6.2 2.5v11M13 6v4M11 8h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
      () => {
        if (!this.view || !isInTable(this.view.state)) return;
        addColumnAfter(this.view.state, this.view.dispatch);
        this.syncPosition(this.view);
      },
    );

    const delColBtn = mkBtn(
      '删除当前列',
      'table-del-col',
      '<rect x="2" y="2.5" width="9" height="11" rx="1" stroke="currentColor" stroke-width="1.2"/><path d="M6.5 2.5v11M11.5 9h4" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/>',
      () => {
        if (!this.view || !isInTable(this.view.state)) return;
        const rect = this.safeSelectedRect(this.view.state);
        if (!rect) return;
        if (rect.map.width <= 1) {
          deleteTable(this.view.state, this.view.dispatch);
          this.hide();
          return;
        }
        deleteColumn(this.view.state, this.view.dispatch);
        this.syncPosition(this.view);
      },
    );

    const delTableBtn = mkBtn(
      '删除整张表格',
      'table-delete',
      '<path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"/>',
      () => {
        if (!this.view || !isInTable(this.view.state)) return;
        deleteTable(this.view.state, this.view.dispatch);
        this.hide();
      },
    );

    this.el.append(
      this.dimBadge,
      mkSep(),
      this.alignLeftBtn,
      this.alignCenterBtn,
      this.alignRightBtn,
      mkSep(),
      this.addRowBeforeBtn,
      addRowBtn,
      this.deleteRowBtn,
      mkSep(),
      addColBeforeBtn,
      addColBtn,
      delColBtn,
      mkSep(),
      delTableBtn,
    );
    hostContainer.appendChild(this.el);
  }

  private safeSelectedRect(state: ProseEditorView['state']) {
    try {
      return selectedRect(state);
    } catch {
      return null;
    }
  }

  /**
   * Milkdown GFM serializes column alignment from row 0 (`table_header`).
   * Updating row 0 + all body cells in the selected column range in a single transaction
   * guarantees visual alignment AND Markdown round-trip persistence even when invoked from a body cell.
   */
  private applyColumnAlignment(alignment: 'left' | 'center' | 'right'): void {
    if (!this.view || !isInTable(this.view.state)) return;
    const { state } = this.view;
    const rect = this.safeSelectedRect(state);
    if (!rect) return;
    const seenCellRelPos = new Set<number>();
    let tr = state.tr;

    for (let row = 0; row < rect.map.height; row++) {
      for (let col = rect.left; col < rect.right; col++) {
        const relPos = rect.map.map[row * rect.map.width + col];
        if (seenCellRelPos.has(relPos)) continue;
        seenCellRelPos.add(relPos);
        const absPos = rect.tableStart + relPos;
        const cellNode = state.doc.nodeAt(absPos);
        if (cellNode) {
          tr = tr.setNodeMarkup(absPos, undefined, {
            ...cellNode.attrs,
            alignment,
          });
        }
      }
    }

    if (tr.docChanged) {
      this.view.dispatch(tr);
      this.syncPosition(this.view);
    }
  }

  syncPosition(view: ProseEditorView): void {
    this.view = view;
    if (!isInTable(view.state)) {
      this.hide();
      return;
    }

    const rect = this.safeSelectedRect(view.state);
    if (!rect) {
      this.hide();
      return;
    }

    // Protect GFM header row (row 0) from accidental row deletion or inserting above header.
    this.deleteRowBtn.disabled = rect.top === 0;
    this.addRowBeforeBtn.disabled = rect.top === 0;
    this.dimBadge.textContent = `${rect.map.width} × ${rect.map.height}`;

    // Highlight active column alignment from header cell (row 0).
    const headerRel = rect.map.map[rect.left];
    const headerCell = view.state.doc.nodeAt(rect.tableStart + headerRel);
    const curAlign = String(headerCell?.attrs?.alignment || 'left');
    this.alignLeftBtn.classList.toggle('active', curAlign === 'left' || curAlign === 'null' || !curAlign);
    this.alignCenterBtn.classList.toggle('active', curAlign === 'center');
    this.alignRightBtn.classList.toggle('active', curAlign === 'right');

    const domAtCell = view.domAtPos(rect.tableStart);
    const baseNode =
      domAtCell.node instanceof HTMLElement ? domAtCell.node : domAtCell.node.parentElement;
    const tableEl = baseNode?.closest('table');
    if (!(tableEl instanceof HTMLElement)) {
      this.hide();
      return;
    }

    const hostRect = this.hostContainer.getBoundingClientRect();
    const tableRect = tableEl.getBoundingClientRect();
    this.el.hidden = false;

    const toolbarWidth = this.el.offsetWidth || 300;
    const toolbarHeight = this.el.offsetHeight || 28;
    const maxRight = Math.max(8, hostRect.width - toolbarWidth - 8);
    const rawRight = Math.max(8, hostRect.right - tableRect.right);
    const rightPx = Math.min(rawRight, maxRight);

    const rawTop = tableRect.top - hostRect.top - toolbarHeight - 4;
    const belowFits = tableRect.bottom + toolbarHeight + 8 <= window.innerHeight;
    const topPx = rawTop < 4 && belowFits ? tableRect.bottom - hostRect.top + 4 : Math.max(4, rawTop);

    this.el.style.top = `${topPx}px`;
    this.el.style.right = `${rightPx}px`;
  }

  runQuickAction(
    view: ProseEditorView,
    action: 'table_add_row' | 'table_del_row' | 'table_add_col' | 'table_del_col',
  ): void {
    this.view = view;
    if (!isInTable(view.state)) return;
    const rect = this.safeSelectedRect(view.state);
    if (!rect) return;
    switch (action) {
      case 'table_add_row':
        addRowAfter(view.state, view.dispatch);
        break;
      case 'table_del_row':
        if (rect.top > 0) deleteRow(view.state, view.dispatch);
        break;
      case 'table_add_col':
        addColumnAfter(view.state, view.dispatch);
        break;
      case 'table_del_col':
        if (rect.map.width <= 1) {
          deleteTable(view.state, view.dispatch);
          this.hide();
          return;
        }
        deleteColumn(view.state, view.dispatch);
        break;
    }
    this.syncPosition(view);
  }

  hide(): void {
    this.el.hidden = true;
  }

  destroy(): void {
    this.el.remove();
    this.view = null;
  }
}
