import type { CaretRect, GapCursorRect, SelectionRect, SpellcheckRect } from "./caretGeometry.js";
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
  private readonly gapCursorEl: HTMLDivElement;
  private selectionEls: HTMLDivElement[] = [];
  private searchHighlightEls: HTMLDivElement[] = [];
  private spellcheckEls: HTMLDivElement[] = [];
  private lastCaret: CaretRect | null = null;
  private lastGapCursor: GapCursorRect | null = null;
  // Starts false: the hidden textarea isn't focused until the user clicks
  // in (or Playwright explicitly focuses it), so the caret shouldn't
  // appear — let alone blink — before that first focus.
  private focused = false;

  constructor() {
    this.caretEl = document.createElement("div");
    this.caretEl.className = "editor-caret";
    this.caretEl.style.display = "none";
    this.gapCursorEl = document.createElement("div");
    this.gapCursorEl.className = "gap-cursor";
    this.gapCursorEl.style.display = "none";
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

  render(caret: CaretRect | null, selections: SelectionRect[], gapCursor: GapCursorRect | null = null): void {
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
    this.lastGapCursor = gapCursor;
    this.applyCaret();
  }

  /**
   * The find bar's "all matches" highlight layer — same rect-to-div
   * mechanics as `render()`'s own selection highlighting (reuses the exact
   * same `SelectionRect`s `selectionRectsFor` already produces), kept in a
   * separate tracked element array so redrawing matches never touches the
   * real text-selection elements. The current match gets no distinct
   * styling here: the caller already moves the real ProseMirror selection
   * onto it, so the ordinary blue `.editor-selection` rect (painted after
   * these, later in DOM order) already reads as "this one" without a third
   * highlight color.
   */
  renderSearchHighlights(rects: SelectionRect[]): void {
    for (const el of this.searchHighlightEls) el.remove();
    this.searchHighlightEls = [];
    const ptToCssPx = getCssPxPerPt();
    for (const rect of rects) {
      const wrapper = this.pageWrappers[rect.pageIndex];
      if (!wrapper) continue;
      const el = document.createElement("div");
      el.className = "search-highlight";
      el.style.left = `${rect.x * ptToCssPx}px`;
      el.style.top = `${rect.top * ptToCssPx}px`;
      el.style.width = `${rect.width * ptToCssPx}px`;
      el.style.height = `${rect.height * ptToCssPx}px`;
      wrapper.appendChild(el);
      this.searchHighlightEls.push(el);
    }
  }

  /**
   * A wavy red underline per misspelled word, using `spellcheckRectsFor`'s
   * rects the same way `renderSearchHighlights` uses `selectionRectsFor`'s —
   * transient, derived, DOM-only editor chrome, never part of the
   * DisplayList/PDF (see this class's own doc comment). Unlike every other
   * overlay element, these need `pointer-events: auto` (see the CSS) to be
   * clickable at all — `onWordClick` is called with the misspelling and the
   * raw mouse coordinates so the caller can position a suggestions popup
   * there; `stopPropagation`/`preventDefault` on `mousedown` keep the click
   * from ALSO landing on the canvas underneath and moving the text caret.
   */
  renderSpellcheck(rects: SpellcheckRect[], onWordClick: (from: number, to: number, word: string, clientX: number, clientY: number) => void): void {
    for (const el of this.spellcheckEls) el.remove();
    this.spellcheckEls = [];
    const ptToCssPx = getCssPxPerPt();
    for (const rect of rects) {
      const wrapper = this.pageWrappers[rect.pageIndex];
      if (!wrapper) continue;
      const el = document.createElement("div");
      el.className = "spellcheck-squiggle";
      el.style.left = `${rect.x * ptToCssPx}px`;
      el.style.top = `${rect.top * ptToCssPx}px`;
      el.style.width = `${rect.width * ptToCssPx}px`;
      el.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        onWordClick(rect.from, rect.to, rect.word, e.clientX, e.clientY);
      });
      wrapper.appendChild(el);
      this.spellcheckEls.push(el);
    }
  }

  private applyCaret(): void {
    this.caretEl.remove();
    this.gapCursorEl.remove();

    // Mutually exclusive with the normal caret, same as CellSelection
    // already suppresses it (main.ts's own `caret` computation) — a
    // GapCursor has no textblock/line to show a vertical text caret in,
    // so it gets the thin horizontal indicator instead.
    const gapCursor = this.lastGapCursor;
    if (gapCursor && this.focused) {
      const wrapper = this.pageWrappers[gapCursor.pageIndex];
      if (wrapper) {
        const ptToCssPx = getCssPxPerPt();
        this.gapCursorEl.style.display = "block";
        this.gapCursorEl.style.left = `${gapCursor.x * ptToCssPx}px`;
        this.gapCursorEl.style.top = `${gapCursor.top * ptToCssPx}px`;
        this.gapCursorEl.style.width = `${gapCursor.width * ptToCssPx}px`;
        this.gapCursorEl.style.animation = "none";
        wrapper.appendChild(this.gapCursorEl);
        void this.gapCursorEl.offsetHeight; // force reflow before re-enabling the animation
        this.gapCursorEl.style.animation = "";
      }
      this.caretEl.style.display = "none";
      return;
    }
    this.gapCursorEl.style.display = "none";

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
    else if (this.gapCursorEl.isConnected) this.gapCursorEl.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}
