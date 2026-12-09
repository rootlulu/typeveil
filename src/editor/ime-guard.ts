/**
 * Protects CJK IME composition (macOS Pinyin / Windows Microsoft Pinyin)
 * and blocks macOS WKWebView smart-dash / smart-quote substitutions from breaking Markdown syntax.
 */
export class ImeAndInputGuard {
  private composing = false;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingAfterComposition: Array<() => void> = [];

  get isComposing(): boolean {
    return this.composing;
  }

  private flushPending(): void {
    this.composing = false;
    const queued = this.pendingAfterComposition.splice(0);
    for (const fn of queued) fn();
  }

  attach(container: HTMLElement): () => void {
    const onCompositionStart = () => {
      if (this.settleTimer) {
        clearTimeout(this.settleTimer);
        this.settleTimer = null;
      }
      this.composing = true;
    };

    const onCompositionEnd = () => {
      // Defer releasing composition lock by one macrotask so the final committed text
      // lands cleanly in ProseMirror / CodeMirror state before any mode switch or sync runs.
      this.settleTimer = setTimeout(() => {
        this.settleTimer = null;
        this.flushPending();
      }, 0);
    };

    const onFocusOut = () => {
      if (!this.composing) return;
      if (this.settleTimer) {
        clearTimeout(this.settleTimer);
        this.settleTimer = null;
      }
      this.flushPending();
    };

    const SMART_GLYPHS = new Set(['—', '–', '“', '”', '‘', '’', '…']);
    const onBeforeInput = (e: InputEvent) => {
      if (e.inputType === 'insertReplacementText' && e.data && SMART_GLYPHS.has(e.data)) {
        e.preventDefault();
      }
    };

    container.addEventListener('compositionstart', onCompositionStart, true);
    container.addEventListener('compositionend', onCompositionEnd, true);
    container.addEventListener('focusout', onFocusOut, true);
    container.addEventListener('beforeinput', onBeforeInput, true);

    return () => {
      if (this.settleTimer) {
        clearTimeout(this.settleTimer);
        this.settleTimer = null;
      }
      this.flushPending();
      container.removeEventListener('compositionstart', onCompositionStart, true);
      container.removeEventListener('compositionend', onCompositionEnd, true);
      container.removeEventListener('focusout', onFocusOut, true);
      container.removeEventListener('beforeinput', onBeforeInput, true);
    };
  }

  runWhenSettled(task: () => void): void {
    if (!this.composing) {
      task();
      return;
    }
    this.pendingAfterComposition.push(task);
  }

  waitForSettled(timeoutMs = 250): Promise<void> {
    if (!this.composing) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        finish();
      }, timeoutMs);
      this.pendingAfterComposition.push(finish);
    });
  }
}
