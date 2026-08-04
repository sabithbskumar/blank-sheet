import { INDENT_PT, type PageStyle } from "@blank-sheet/doc-core";
import { getCssPxPerPt } from "./zoom.js";
import type { IndentValue } from "./state.js";

/** CSS px, fixed regardless of page geometry — #pages reserves this much margin-top so the fixed ruler bar never overlaps the first page. */
export const RULER_HEIGHT_PX = 28;

const TICK_AREA_PX = 16;
const MAJOR_TICK_PT = 72; // 1 inch
const MINOR_TICK_PT = 18; // 1/4 inch
const MARGIN_SHADE = "rgba(0, 0, 0, 0.08)";
const TICK_COLOR = "#888";
const MAJOR_TICK_COLOR = "#555";

export interface RulerCallbacks {
  /** Fired once per drag/click gesture, before the first onIndentDrag/onAddTabStop/onRemoveTabStop — lets main.ts focus the editor first, same as every other drag/click handler there. */
  onInteractionStart: () => void;
  /** Fired continuously during an indent-marker drag (not just on mouseup) — same continuous-commit idiom the table-column-resize drag uses. */
  onIndentDrag: (indent: IndentValue) => void;
  onAddTabStop: (pt: number) => void;
  onRemoveTabStop: (pt: number) => void;
}

/**
 * Word-style horizontal ruler: a canvas for the static tick marks/margin
 * shading, plus a DOM overlay layer for the draggable indent markers and
 * tab-stop flags — the same canvas-for-static/DOM-for-interactive split the
 * page itself uses (canvas + overlay.ts's caret/selection divs). Owns all
 * of its own geometry/drag math (using its own last-`render()`-given
 * pageStyle/listDepth/indent/tabStops as the drag's starting point) —
 * main.ts only supplies "how to apply a change to the document" via
 * `RulerCallbacks`, mirroring how overlay.ts owns positioning while main.ts
 * owns policy.
 */
export class Ruler {
  readonly el: HTMLDivElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly markersEl: HTMLDivElement;
  private readonly firstLineMarkerEl: HTMLDivElement;
  private readonly hangingMarkerEl: HTMLDivElement;
  private readonly leftMarkerEl: HTMLDivElement;
  private readonly rightMarkerEl: HTMLDivElement;
  private tabStopEls: HTMLDivElement[] = [];

  private readonly callbacks: RulerCallbacks;
  private pageStyle: PageStyle | null = null;
  private listDepth = 0;
  private indent: IndentValue = { left: 0, firstLine: 0, right: 0 };
  private tabStops: number[] = [];

  constructor(callbacks: RulerCallbacks) {
    this.callbacks = callbacks;

    this.el = document.createElement("div");
    this.el.id = "rulerBar";
    this.el.classList.add("ruler-inactive");

    this.canvas = document.createElement("canvas");
    this.canvas.className = "ruler-canvas";
    this.el.appendChild(this.canvas);

    this.markersEl = document.createElement("div");
    this.markersEl.className = "ruler-markers";
    this.el.appendChild(this.markersEl);

    this.firstLineMarkerEl = this.createMarker("ruler-marker-firstline", "First line indent — drag to indent only the paragraph's first line");
    this.hangingMarkerEl = this.createMarker("ruler-marker-hanging", "Hanging indent — drag to indent every line except the first");
    this.leftMarkerEl = this.createMarker("ruler-marker-left", "Left indent — drag to move the whole paragraph");
    this.rightMarkerEl = this.createMarker("ruler-marker-right", "Right indent");

    this.wireIndentDrag(this.firstLineMarkerEl, "firstline");
    this.wireIndentDrag(this.hangingMarkerEl, "hanging");
    this.wireIndentDrag(this.leftMarkerEl, "left");
    this.wireIndentDrag(this.rightMarkerEl, "right");

    // Event delegation on the shared overlay layer, not per-tab-stop-flag
    // listeners — tabStopEls are torn down and rebuilt on every render(),
    // so per-element listeners would need constant rewiring.
    this.markersEl.addEventListener("mousedown", (e) => this.onMarkersMouseDown(e));
  }

  private createMarker(className: string, title: string): HTMLDivElement {
    const el = document.createElement("div");
    el.className = `ruler-marker ${className}`;
    el.title = title;
    this.markersEl.appendChild(el);
    return el;
  }

  private ptForClientX(clientX: number): number {
    const rect = this.el.getBoundingClientRect();
    return (clientX - rect.left) / getCssPxPerPt();
  }

  /** The zero-point every indent value is measured from — matches doc-core's own emitParagraph exactly (margin.left + INDENT_PT * listDepth), so a dragged marker lines up with the text it indents. */
  private baseXPt(): number {
    return (this.pageStyle?.margin.left ?? 0) + INDENT_PT * this.listDepth;
  }

  private wireIndentDrag(el: HTMLDivElement, kind: "firstline" | "hanging" | "left" | "right"): void {
    el.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || !this.pageStyle) return;
      e.preventDefault();
      e.stopPropagation();
      this.callbacks.onInteractionStart();
      const startIndent = this.indent;
      const startPtX = this.ptForClientX(e.clientX);

      const onMove = (ev: MouseEvent): void => {
        const deltaPt = this.ptForClientX(ev.clientX) - startPtX;
        const next: IndentValue = { ...startIndent };
        if (kind === "firstline") {
          next.firstLine = startIndent.firstLine + deltaPt;
        } else if (kind === "hanging") {
          // Body (2nd+ line) indent alone — indentFirstLine is recomputed
          // so the first-line marker's ABSOLUTE screen position stays put;
          // only the body moves, which is what actually produces/adjusts a
          // hanging indent's visible "hang".
          next.left = startIndent.left + deltaPt;
          next.firstLine = startIndent.firstLine - deltaPt;
        } else if (kind === "left") {
          // Moves both together: indentLeft shifts, indentFirstLine (the
          // delta between first-line and body) stays CONSTANT, so the
          // first-line marker moves along with the body by the same
          // amount — the "whole paragraph" square, as opposed to
          // "hanging"'s body-alone drag above.
          next.left = startIndent.left + deltaPt;
        } else if (kind === "right") {
          // Dragging the right marker LEFTWARD narrows the paragraph, i.e.
          // increases the right indent — inverse sign from the others.
          next.right = startIndent.right - deltaPt;
        }
        this.callbacks.onIndentDrag(next);
      };
      const onUp = (): void => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    });
  }

  /**
   * Handles both "click empty track: add a tab stop" and "click an
   * existing flag: remove it" — the flag elements themselves carry no
   * listener of their own (see the constructor's delegation comment), so
   * this checks `e.target` to tell the two cases apart. Simpler than
   * Word's own "drag down and away to delete" gesture — a deliberate v1
   * trade: equally discoverable, and doesn't need its own drag-tracking
   * machinery on top of the four indent-marker drags already here.
   */
  private onMarkersMouseDown(e: MouseEvent): void {
    if (e.button !== 0 || !this.pageStyle) return;
    const target = e.target as HTMLElement;
    if (target === this.markersEl) {
      // Clicked the layer itself (not a marker/flag child) — add a stop.
      e.preventDefault();
      this.callbacks.onInteractionStart();
      this.callbacks.onAddTabStop(this.ptForClientX(e.clientX));
      return;
    }
    if (target.classList.contains("ruler-tabstop")) {
      e.preventDefault();
      e.stopPropagation();
      this.callbacks.onInteractionStart();
      const pt = Number(target.dataset["pt"]);
      if (Number.isFinite(pt)) this.callbacks.onRemoveTabStop(pt);
    }
  }

  /**
   * Full redraw. `active === false` means "no paragraph to show a ruler
   * for" (caret in a table cell, or no document yet) — hides the whole
   * marker layer and shades the canvas as inactive, the v1 table-cell
   * scope cut.
   *
   * `#rulerBar` itself lives in NORMAL document flow, right before
   * `#pages`, horizontally centered via plain `margin: 0 auto` against its
   * own explicit width — not `position: fixed` tracking the current page's
   * `getBoundingClientRect()`. That was the original design (see the ruler
   * plan), but nothing else in this app's toolbar/page area is actually
   * pinned during scroll (confirmed while testing: `#toolbar` itself has no
   * `position: fixed`/`sticky`, so it scrolls away like everything else),
   * and `#pages` already centers its own children the exact same way
   * (`display: flex; align-items: center` over the same full-width
   * containing block `#rulerBar` sits in) — so a same-width sibling with
   * `margin: 0 auto` lines up with the current page for free, on every
   * resize, with no scroll listener or rect-tracking needed at all.
   */
  render(pageStyle: PageStyle | null, listDepth: number, indent: IndentValue, tabStops: number[], active: boolean): void {
    this.pageStyle = pageStyle;
    this.listDepth = listDepth;
    this.indent = indent;
    this.tabStops = tabStops;

    if (!pageStyle || !active) {
      this.el.classList.add("ruler-inactive");
      return;
    }
    this.el.classList.remove("ruler-inactive");

    const cssPxPerPt = getCssPxPerPt();
    const cssWidth = pageStyle.pageWidthPt * cssPxPerPt;
    const dpr = window.devicePixelRatio || 1;
    this.canvas.style.width = `${cssWidth}px`;
    this.canvas.style.height = `${TICK_AREA_PX}px`;
    this.canvas.width = Math.round(cssWidth * dpr);
    this.canvas.height = Math.round(TICK_AREA_PX * dpr);
    this.el.style.width = `${cssWidth}px`;
    this.markersEl.style.width = `${cssWidth}px`;

    this.drawTicks(pageStyle, cssPxPerPt, dpr);
    this.positionMarkers(cssPxPerPt);
    this.rebuildTabStops(cssPxPerPt);
  }

  private drawTicks(pageStyle: PageStyle, cssPxPerPt: number, dpr: number): void {
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const cssWidth = pageStyle.pageWidthPt * cssPxPerPt;
    ctx.clearRect(0, 0, cssWidth, TICK_AREA_PX);

    // Margin regions shaded — non-interactive in v1 (no margin-dragging via
    // the ruler; the existing Page Setup panel owns that).
    ctx.fillStyle = MARGIN_SHADE;
    ctx.fillRect(0, 0, pageStyle.margin.left * cssPxPerPt, TICK_AREA_PX);
    const rightMarginXPt = pageStyle.pageWidthPt - pageStyle.margin.right;
    ctx.fillRect(rightMarginXPt * cssPxPerPt, 0, (pageStyle.pageWidthPt - rightMarginXPt) * cssPxPerPt, TICK_AREA_PX);

    ctx.font = "9px sans-serif";
    ctx.textBaseline = "top";
    for (let pt = 0; pt <= pageStyle.pageWidthPt; pt += MINOR_TICK_PT) {
      const x = pt * cssPxPerPt;
      const isMajor = pt % MAJOR_TICK_PT === 0;
      ctx.strokeStyle = isMajor ? MAJOR_TICK_COLOR : TICK_COLOR;
      ctx.lineWidth = 1;
      const tickTop = isMajor ? 4 : 9;
      ctx.beginPath();
      ctx.moveTo(x, tickTop);
      ctx.lineTo(x, TICK_AREA_PX);
      ctx.stroke();
      if (isMajor && pt > 0) {
        ctx.fillStyle = MAJOR_TICK_COLOR;
        ctx.fillText(String(Math.round(pt / MAJOR_TICK_PT)), x + 2, 3);
      }
    }
  }

  private positionMarkers(cssPxPerPt: number): void {
    const baseX = this.baseXPt();
    const firstLineX = baseX + this.indent.left + this.indent.firstLine;
    const hangingX = baseX + this.indent.left;
    const rightX = (this.pageStyle?.pageWidthPt ?? 0) - (this.pageStyle?.margin.right ?? 0) - this.indent.right;
    this.firstLineMarkerEl.style.left = `${firstLineX * cssPxPerPt}px`;
    this.hangingMarkerEl.style.left = `${hangingX * cssPxPerPt}px`;
    this.leftMarkerEl.style.left = `${hangingX * cssPxPerPt}px`;
    this.rightMarkerEl.style.left = `${rightX * cssPxPerPt}px`;
  }

  private rebuildTabStops(cssPxPerPt: number): void {
    for (const el of this.tabStopEls) el.remove();
    this.tabStopEls = this.tabStops.map((pt) => {
      const el = document.createElement("div");
      el.className = "ruler-marker ruler-tabstop";
      el.title = "Tab stop — click to remove";
      el.dataset["pt"] = String(pt);
      el.style.left = `${pt * cssPxPerPt}px`;
      this.markersEl.appendChild(el);
      return el;
    });
  }
}
