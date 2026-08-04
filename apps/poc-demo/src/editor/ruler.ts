import { INDENT_PT, type PageStyle } from "@blank-sheet/doc-core";
import { getCssPxPerPt } from "./zoom.js";
import type { IndentValue } from "./state.js";

const TICK_AREA_PX = 16;
const MAJOR_TICK_PT = 72; // 1 inch
const MINOR_TICK_PT = 18; // 1/4 inch — also the drag-snap grid for every indent marker.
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

  /** Snaps an ABSOLUTE (page-relative) x to the nearest ruler tick — every marker lands exactly on a drawn tick, never between them. */
  private snapAbsX(pt: number): number {
    return Math.round(pt / MINOR_TICK_PT) * MINOR_TICK_PT;
  }

  private wireIndentDrag(el: HTMLDivElement, kind: "firstline" | "hanging" | "left" | "right"): void {
    el.addEventListener("mousedown", (e) => {
      if (e.button !== 0 || !this.pageStyle) return;
      e.preventDefault();
      e.stopPropagation();
      this.callbacks.onInteractionStart();
      // Forced on `<body>` for the drag's whole duration, not just relied
      // on via the marker element's own CSS `cursor` — once the mouse is
      // captured (mousemove tracked on `window`), the pointer moves off
      // the marker's own tiny (a few px) hit area almost immediately, and
      // the cursor shown mid-drag is whatever's under the pointer at that
      // moment (the canvas below, an ordinary text cursor), not the
      // marker's. Confirmed as a real bug via manual testing.
      const previousCursor = document.body.style.cursor;
      document.body.style.cursor = kind === "left" ? "move" : "ew-resize";
      const startIndent = this.indent;
      const startPtX = this.ptForClientX(e.clientX);
      const baseX = this.baseXPt();
      const marginLeftX = this.pageStyle.margin.left;
      const rightMarginX = this.pageStyle.pageWidthPt - this.pageStyle.margin.right;
      // Every marker's own drag is bounded both by the ruler's visible
      // white (content) region — [margin.left, pageWidth - margin.right]
      // — AND by the OTHER side's CURRENT (undragged) position: the
      // hanging/left/first-line markers can't be dragged past wherever the
      // right marker currently sits, and the right marker can't be dragged
      // past whichever of hanging/first-line is currently further along —
      // matching real Word (indent markers can't cross the opposite side),
      // confirmed via direct user testing after an earlier version allowed
      // exactly this crossing.
      const hangingBoundX = baseX + startIndent.left; // "b" — the hanging/left marker's current position
      const firstLineBoundX = hangingBoundX + startIndent.firstLine; // "a"
      const rightBoundX = rightMarginX - startIndent.right; // "c"

      const onMove = (ev: MouseEvent): void => {
        const deltaPt = this.ptForClientX(ev.clientX) - startPtX;
        const next: IndentValue = { ...startIndent };
        if (kind === "firstline") {
          // Only "a" moves; "b" stays put and can't itself be crossed by
          // this drag pushing "a" past it in the other direction — real
          // Word allows a itself to freely cross b either way (that's a
          // hanging vs. first-line indent), only the OUTER bounds (margin,
          // and not past "c") apply here.
          const rawAbs = firstLineBoundX + deltaPt;
          const snappedAbs = this.snapAbsX(Math.max(marginLeftX, Math.min(rightBoundX, rawAbs)));
          next.firstLine = snappedAbs - baseX - startIndent.left;
        } else if (kind === "hanging") {
          // Body (2nd+ line) indent alone — indentFirstLine is recomputed
          // so the first-line marker's ABSOLUTE screen position stays put
          // (so it can't be pushed past "c" by this drag either); only the
          // body ("b") moves, bounded by the margin and by "c".
          const rawAbs = hangingBoundX + deltaPt;
          const snappedAbs = this.snapAbsX(Math.max(marginLeftX, Math.min(rightBoundX, rawAbs)));
          next.left = snappedAbs - baseX;
          next.firstLine = startIndent.firstLine - (next.left - startIndent.left);
        } else if (kind === "left") {
          // Moves both "a" and "b" together, indentFirstLine held CONSTANT
          // — whichever of the two sits further right determines the
          // binding upper bound (so NEITHER crosses "c"), and whichever
          // sits further left determines the binding lower bound (so
          // NEITHER crosses the left margin).
          const offset = startIndent.firstLine;
          const upper = rightBoundX - Math.max(0, offset);
          const lower = marginLeftX - Math.min(0, offset);
          const rawAbs = hangingBoundX + deltaPt;
          const snappedAbs = this.snapAbsX(Math.max(lower, Math.min(upper, rawAbs)));
          next.left = snappedAbs - baseX;
        } else if (kind === "right") {
          // The marker's own ABSOLUTE position always follows the mouse
          // directly (+deltaPt), same as every other marker — the sign
          // inversion belongs only in converting that position back to
          // indentRight (rightMarginX - absX), not in the drag itself.
          // Bounded below by whichever of "a"/"b" currently sits further
          // right, so "c" can't cross either of them.
          const lower = Math.max(hangingBoundX, firstLineBoundX);
          const rawAbs = rightBoundX + deltaPt;
          const snappedAbs = this.snapAbsX(Math.max(lower, Math.min(rightMarginX, rawAbs)));
          next.right = rightMarginX - snappedAbs;
        }
        this.callbacks.onIndentDrag(next);
      };
      const onUp = (): void => {
        document.body.style.cursor = previousCursor;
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
      // Clicked the layer itself (not a marker/flag child) — add a stop,
      // snapped to the same tick grid the indent markers snap to.
      e.preventDefault();
      this.callbacks.onInteractionStart();
      this.callbacks.onAddTabStop(this.snapAbsX(this.ptForClientX(e.clientX)));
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
