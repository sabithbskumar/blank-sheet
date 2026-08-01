import type { CaretRect, SelectionRect } from "./caretGeometry.js";
import { getCssPxPerPt } from "./zoom.js";

/**
 * Caret and selection are plain DOM elements layered on top of each page's
 * canvas — not drawn into the canvas or the exported PDF. They're editor
 * chrome, not part of the document's rendering contract that PDF export
 * also consumes, so keeping them out of the DisplayList/canvas entirely is
 * a deliberate boundary, not an oversight.
 */
export class EditorOverlay {
  private pageWrappers: HTMLDivElement[] = [];
  private readonly caretEl: HTMLDivElement;
  private selectionEls: HTMLDivElement[] = [];
  private lastCaret: CaretRect | null = null;
  // Starts false: the hidden textarea isn't focused until the user clicks
  // in (or Playwright explicitly focuses it), so the caret shouldn't
  // appear — let alone blink — before that first focus.
  private focused = false;

  constructor() {
    this.caretEl = document.createElement("div");
    this.caretEl.className = "editor-caret";
    this.caretEl.style.display = "none";
  }

  setPageWrappers(wrappers: HTMLDivElement[]): void {
    this.pageWrappers = wrappers;
  }

  /** Toggles caret visibility to match the hidden textarea's real DOM focus state. */
  setFocused(focused: boolean): void {
    if (this.focused === focused) return;
    this.focused = focused;
    this.applyCaret();
  }

  render(caret: CaretRect | null, selections: SelectionRect[]): void {
    for (const el of this.selectionEls) el.remove();
    this.selectionEls = [];

    const ptToCssPx = getCssPxPerPt();
    for (const sel of selections) {
      const wrapper = this.pageWrappers[sel.pageIndex];
      if (!wrapper) continue;
      const el = document.createElement("div");
      el.className = "editor-selection";
      el.style.left = `${sel.x * ptToCssPx}px`;
      el.style.top = `${sel.top * ptToCssPx}px`;
      el.style.width = `${sel.width * ptToCssPx}px`;
      el.style.height = `${sel.height * ptToCssPx}px`;
      wrapper.appendChild(el);
      this.selectionEls.push(el);
    }

    this.lastCaret = caret;
    this.applyCaret();
  }

  private applyCaret(): void {
    this.caretEl.remove();
    const caret = this.lastCaret;
    if (caret && this.focused) {
      const wrapper = this.pageWrappers[caret.pageIndex];
      if (wrapper) {
        const ptToCssPx = getCssPxPerPt();
        this.caretEl.style.display = "block";
        this.caretEl.style.left = `${caret.x * ptToCssPx}px`;
        this.caretEl.style.top = `${caret.top * ptToCssPx}px`;
        this.caretEl.style.height = `${caret.height * ptToCssPx}px`;
        // Restart the CSS blink animation so the caret is always solid
        // immediately after a move, instead of possibly mid-blink.
        this.caretEl.style.animation = "none";
        wrapper.appendChild(this.caretEl);
        void this.caretEl.offsetHeight; // force reflow before re-enabling the animation
        this.caretEl.style.animation = "";
      }
    } else {
      this.caretEl.style.display = "none";
    }
  }

  /**
   * Keeps the caret on screen through an edit that moves it off the
   * current viewport — arrow-key navigation past the fold, Enter/typing
   * that wraps onto a new page, paste, undo/redo. "nearest" (not "center")
   * only scrolls the minimum needed, matching how real editors behave, and
   * is a no-op when the caret is already visible.
   *
   * Deliberately NOT called unconditionally from `render()`: a mouse click
   * already tells you exactly where the user is looking, so it never needs
   * to scroll — and calling this synchronously inside a mousedown handler
   * is actively harmful, not just unnecessary. `pagesEl`'s mousedown
   * handler (main.ts) dispatches a selection change and thus re-renders
   * *before* the browser's mouseup/click has finished; if that render
   * scrolls the page, the fixed on-screen coordinates the OS/browser still
   * has queued for mouseup now land over different content, which can
   * blur focus off the hidden textarea entirely (confirmed via a real
   * repro: a click right after a document-spanning Ctrl+A selection
   * scrolled the caret's target page into view mid-mousedown, and the
   * subsequent mouseup landed on `<body>` instead, silently dropping all
   * keyboard input until the next click). Callers opt in per dispatch
   * instead — see input.ts's `dispatch`, used for every keyboard-driven
   * action, versus main.ts's own `dispatch`, used for mouse selection and
   * toolbar clicks, which never opts in.
   */
  scrollCaretIntoView(): void {
    if (this.caretEl.isConnected) this.caretEl.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}
