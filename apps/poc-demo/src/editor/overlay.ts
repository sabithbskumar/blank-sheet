import type { CaretRect, SelectionRect } from "./caretGeometry.js";

const PT_TO_CSS_PX = 96 / 72;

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

  constructor() {
    this.caretEl = document.createElement("div");
    this.caretEl.className = "editor-caret";
    this.caretEl.style.display = "none";
  }

  setPageWrappers(wrappers: HTMLDivElement[]): void {
    this.pageWrappers = wrappers;
  }

  render(caret: CaretRect | null, selections: SelectionRect[]): void {
    for (const el of this.selectionEls) el.remove();
    this.selectionEls = [];

    for (const sel of selections) {
      const wrapper = this.pageWrappers[sel.pageIndex];
      if (!wrapper) continue;
      const el = document.createElement("div");
      el.className = "editor-selection";
      el.style.left = `${sel.x * PT_TO_CSS_PX}px`;
      el.style.top = `${sel.top * PT_TO_CSS_PX}px`;
      el.style.width = `${sel.width * PT_TO_CSS_PX}px`;
      el.style.height = `${sel.height * PT_TO_CSS_PX}px`;
      wrapper.appendChild(el);
      this.selectionEls.push(el);
    }

    this.caretEl.remove();
    if (caret) {
      const wrapper = this.pageWrappers[caret.pageIndex];
      if (wrapper) {
        this.caretEl.style.display = "block";
        this.caretEl.style.left = `${caret.x * PT_TO_CSS_PX}px`;
        this.caretEl.style.top = `${caret.top * PT_TO_CSS_PX}px`;
        this.caretEl.style.height = `${caret.height * PT_TO_CSS_PX}px`;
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
}
