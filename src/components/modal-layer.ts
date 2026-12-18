import { useEffect, useRef, type MouseEvent, type RefObject } from 'react';

export const ESCAPE_PRIORITY = {
  GLOBAL_JUMP_HIGHLIGHT: 5,
  FIND_BAR: 10,
  POPOVER: 20,
  MODAL: 30,
  DIALOG_TOPMOST: 40,
} as const;

interface EscapeEntry {
  id: number;
  priority: number;
  onEscape: () => void;
}

let nextEscapeId = 1;
const escapeStack: EscapeEntry[] = [];
let escapeListenerAttached = false;

interface ModalStackEntry {
  id: number;
  priority: number;
  el: HTMLElement;
}

const modalStack: ModalStackEntry[] = [];

function getTopModalEntry(): ModalStackEntry | null {
  if (modalStack.length === 0) return null;
  let winner = modalStack[0];
  for (let i = 1; i < modalStack.length; i++) {
    if (modalStack[i].priority >= winner.priority) {
      winner = modalStack[i];
    }
  }
  return winner;
}

function handleGlobalEscape(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || escapeStack.length === 0) return;
  let winner = escapeStack[0];
  for (let i = 1; i < escapeStack.length; i++) {
    const cand = escapeStack[i];
    if (cand.priority >= winner.priority) {
      winner = cand;
    }
  }
  if (winner.priority <= ESCAPE_PRIORITY.FIND_BAR) {
    const target = e.target instanceof HTMLElement ? e.target : null;
    if (
      target &&
      !target.closest('.find-replace-bar') &&
      target.closest(
        '.file-inline-input, .typeveil-frontmatter-textarea, .typeveil-html-editor, .typeveil-math-inline-input, .typeveil-math-block-editor, .typeveil-image-editor-bar, .typeveil-link-popover, .typeveil-codeblock-footer, .typeveil-heading-picker, .typeveil-codeblock-mermaid.mermaid-editing',
      )
    ) {
      return;
    }
  }
  e.preventDefault();
  e.stopPropagation();
  winner.onEscape();
}

function ensureEscapeListener(): void {
  if (escapeListenerAttached || typeof window === 'undefined') return;
  window.addEventListener('keydown', handleGlobalEscape, true);
  escapeListenerAttached = true;
}

function maybeDetachEscapeListener(): void {
  if (!escapeListenerAttached || escapeStack.length > 0 || typeof window === 'undefined') return;
  window.removeEventListener('keydown', handleGlobalEscape, true);
  escapeListenerAttached = false;
}

export function useEscapeLayer(active: boolean, priority: number, onEscape: () => void): void {
  const cbRef = useRef(onEscape);
  cbRef.current = onEscape;

  useEffect(() => {
    if (!active) return;
    const entry: EscapeEntry = {
      id: nextEscapeId++,
      priority,
      onEscape: () => cbRef.current(),
    };
    escapeStack.push(entry);
    ensureEscapeListener();
    return () => {
      const idx = escapeStack.findIndex((item) => item.id === entry.id);
      if (idx >= 0) escapeStack.splice(idx, 1);
      maybeDetachEscapeListener();
    };
  }, [active, priority]);
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function useModalBehavior(
  open: boolean,
  dialogRef: RefObject<HTMLElement | null>,
  opts: {
    priority?: number;
    canClose: boolean;
    onClose: () => void;
    initialFocusRef?: RefObject<HTMLElement | null>;
  },
): {
  onBackdropMouseDown: (e: MouseEvent<HTMLElement>) => void;
  onBackdropClick: (e: MouseEvent<HTMLElement>) => void;
} {
  const backdropDownRef = useRef(false);
  const prevFocusRef = useRef<HTMLElement | null>(null);

  const modalPriority = opts.priority ?? ESCAPE_PRIORITY.MODAL;
  const canCloseRef = useRef(opts.canClose);
  canCloseRef.current = opts.canClose;
  const onCloseRef = useRef(opts.onClose);
  onCloseRef.current = opts.onClose;
  // Top modal ALWAYS registers an Escape layer so Esc never leaks through a non-closable modal
  // (e.g. saving CloseConfirmModal, installing UpdateModal, or locked LicenseModal) to popovers behind it.
  useEscapeLayer(open, modalPriority, () => {
    if (canCloseRef.current) {
      onCloseRef.current();
    }
  });

  useEffect(() => {
    if (!open) return;
    prevFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const dialogEl = dialogRef.current;
    if (dialogEl && !dialogEl.hasAttribute('tabindex')) {
      dialogEl.tabIndex = -1;
    }
    const modalEntry = dialogEl
      ? { id: nextEscapeId++, priority: modalPriority, el: dialogEl }
      : null;
    if (modalEntry) {
      modalStack.push(modalEntry);
    }

    const targetFocus =
      opts.initialFocusRef?.current ??
      dialogEl?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR) ??
      dialogEl;
    targetFocus?.focus?.();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Tab' || !dialogEl) return;
      if (modalEntry && getTopModalEntry()?.id !== modalEntry.id) return;
      const focusables = Array.from(
        dialogEl.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusables.length === 0) {
        e.preventDefault();
        dialogEl.focus();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey) {
        if (document.activeElement === first || !dialogEl.contains(document.activeElement)) {
          e.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !dialogEl.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (modalEntry) {
        const idx = modalStack.findIndex((item) => item.id === modalEntry.id);
        if (idx >= 0) modalStack.splice(idx, 1);
      }
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected) {
        prev.focus();
      }
    };
  }, [dialogRef, modalPriority, open, opts.initialFocusRef]);

  return {
    onBackdropMouseDown: (e: MouseEvent<HTMLElement>) => {
      backdropDownRef.current = e.target === e.currentTarget;
    },
    onBackdropClick: (e: MouseEvent<HTMLElement>) => {
      const shouldClose = backdropDownRef.current && e.target === e.currentTarget && opts.canClose;
      backdropDownRef.current = false;
      if (shouldClose) {
        opts.onClose();
      }
    },
  };
}
