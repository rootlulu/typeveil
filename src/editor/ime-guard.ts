/**
 * Protects CJK IME composition (macOS Pinyin / Windows Microsoft Pinyin)
 * and blocks macOS WKWebView smart-dash / smart-quote substitutions from breaking Markdown syntax.
 */
export class ImeAndInputGuard {
  private composing = false;
  private settleTimer: ReturnType<typeof setTimeout> | null = null;
  private focusOutTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingAfterComposition: Array<() => void> = [];

  get isComposing(): boolean {
    return this.composing;
  }

  private clearTimers(): void {
    if (this.settleTimer) {
      clearTimeout(this.settleTimer);
      this.settleTimer = null;
    }
    if (this.focusOutTimer) {
      clearTimeout(this.focusOutTimer);
      this.focusOutTimer = null;
    }
  }

  private flushPending(): void {
    this.composing = false;
    const queued = this.pendingAfterComposition.splice(0);
    for (const fn of queued) {
      try {
        fn();
      } catch (err) {
        console.error('[ImeAndInputGuard] settled callback failed:', err);
      }
    }
  }

  attach(container: HTMLElement): () => void {
    const onCompositionStart = () => {
      this.clearTimers();
      this.composing = true;
    };

    const onCompositionEnd = () => {
      this.clearTimers();
      // Defer releasing composition lock by one macrotask so the final committed text
      // lands cleanly in ProseMirror / CodeMirror state before any mode switch or sync runs.
      this.settleTimer = setTimeout(() => {
        this.settleTimer = null;
        this.flushPending();
      }, 0);
    };

    const onFocusOut = () => {
      if (!this.composing) return;
      // Delay fallback release slightly so WebKit/Blink can deliver native compositionend/input first.
      if (this.focusOutTimer) {
        clearTimeout(this.focusOutTimer);
      }
      this.focusOutTimer = setTimeout(() => {
        this.focusOutTimer = null;
        if (this.composing && !this.settleTimer) {
          this.flushPending();
        }
      }, 50);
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
      this.clearTimers();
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

  waitForSettled(timeoutMs = 250): Promise<boolean> {
    if (!this.composing) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (settled: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(settled);
      };
      const timer = setTimeout(() => {
        finish(!this.composing);
      }, timeoutMs);
      this.pendingAfterComposition.push(() => finish(true));
    });
  }
}
