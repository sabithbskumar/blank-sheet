import type { DisplayList, GlyphRunItem, PageStyle } from "@blank-sheet/doc-core";

export type LineHeightStyle = Pick<PageStyle, "fontSizePt" | "lineHeightPt">;

/** Exact for a run at the body font size; ratio-derived (same formula layout.ts uses per heading level) only when the run's own size actually differs. */
function effectiveLineHeightPt(runFontSizePt: number, style: LineHeightStyle): number {
  return runFontSizePt === style.fontSizePt ? style.lineHeightPt : runFontSizePt * (style.lineHeightPt / style.fontSizePt);
}

export interface RunLocation {
  pageIndex: number;
  run: GlyphRunItem;
}

export interface CaretRect {
  pageIndex: number;
  x: number;
  top: number;
  height: number;
}

export interface SelectionRect {
  pageIndex: number;
  x: number;
  top: number;
  width: number;
  height: number;
}

/** All glyph runs across the whole document, in reading order. */
export function allRunsInOrder(displayList: DisplayList): RunLocation[] {
  const out: RunLocation[] = [];
  for (const page of displayList.pages) {
    for (const item of page.items) {
      if (item.type === "glyphs") out.push({ pageIndex: page.pageIndex, run: item });
    }
  }
  return out;
}

/**
 * Finds the line whose range contains `pos`. Two passes, deliberately not
 * one inclusive-both-ends range check:
 *
 * 1. `[docPosStart, docPosEnd)` — half-open. At a soft line-wrap boundary
 *    (docPosEnd of one line == docPosStart of the next, no gap — the common
 *    case), this resolves `pos` to the *start of the next line*, which is
 *    what makes "hit-test the first character of the line below" (how
 *    Down-arrow lands on the next line) actually land on that line instead
 *    of tying back to the end of the line above.
 * 2. Fallback — exact `docPosEnd` match. Catches positions no run's start
 *    claims: end of a paragraph (a real, clickable position, but the next
 *    paragraph's first run starts 2 positions later — the node's open/close
 *    tokens — so nothing else covers it), an empty paragraph's single
 *    zero-glyph line (docPosStart === docPosEnd), or the very end of the
 *    document.
 */
export function findRunContaining(displayList: DisplayList, pos: number): RunLocation | null {
  const runs = allRunsInOrder(displayList);
  for (const loc of runs) {
    if (pos >= loc.run.docPosStart && pos < loc.run.docPosEnd) return loc;
  }
  for (const loc of runs) {
    if (pos === loc.run.docPosEnd) return loc;
  }
  return runs[runs.length - 1] ?? null;
}

function xForPosInRun(run: GlyphRunItem, pos: number): number {
  for (const glyph of run.glyphs) {
    if (run.docPosStart + glyph.clusterOffset === pos) return run.originX + glyph.x;
  }
  const last = run.glyphs[run.glyphs.length - 1];
  if (last && pos >= run.docPosEnd) return run.originX + last.x + last.advance;
  return run.originX;
}

/**
 * Approximate caret box height/top from the resolved run's own effective
 * line height rather than exact font ascent metrics — caret geometry is
 * editor UI chrome, not part of the document's rendering contract, so an
 * approximation here is acceptable.
 */
export function caretRectFor(displayList: DisplayList, pos: number, style: LineHeightStyle): CaretRect | null {
  const loc = findRunContaining(displayList, pos);
  if (!loc) return null;
  const x = xForPosInRun(loc.run, pos);
  const lineHeightPt = effectiveLineHeightPt(loc.run.fontSizePt, style);
  return {
    pageIndex: loc.pageIndex,
    x,
    top: loc.run.originY - lineHeightPt * 0.82,
    height: lineHeightPt,
  };
}

/**
 * The [start, end] doc-position range of the visual line containing `pos` —
 * spans every run sharing that line's (pageIndex, originY), the same
 * "same visual line" grouping moveVertical (hitTest.ts) already uses for
 * lines split into multiple sub-runs by a style boundary.
 *
 * Deliberately does NOT reuse `findRunContaining` directly: at a soft-wrap
 * boundary (one line's docPosEnd == the next line's docPosStart), that
 * function is biased toward the *next* line (needed for Down-arrow to land
 * on the line below rather than tying back to the line above). Home/End
 * want the opposite bias — resolving to the line a boundary position
 * *terminates*, not the one it starts — otherwise pressing End again right
 * after a Shift+End selection (whose head sits exactly on that boundary)
 * would jump forward into the next line instead of staying put.
 */
export function lineBoundsFor(displayList: DisplayList, pos: number): { start: number; end: number } | null {
  const runs = allRunsInOrder(displayList);
  const current = runs.find((r) => r.run.docPosEnd === pos) ?? findRunContaining(displayList, pos);
  if (!current) return null;
  let start = current.run.docPosStart;
  let end = current.run.docPosEnd;
  for (const { pageIndex, run } of runs) {
    if (pageIndex !== current.pageIndex || run.originY !== current.run.originY) continue;
    start = Math.min(start, run.docPosStart);
    end = Math.max(end, run.docPosEnd);
  }
  return { start, end };
}

export function selectionRectsFor(displayList: DisplayList, from: number, to: number, style: LineHeightStyle): SelectionRect[] {
  if (from === to) return [];
  const lo = Math.min(from, to);
  const hi = Math.max(from, to);
  const rects: SelectionRect[] = [];

  for (const { pageIndex, run } of allRunsInOrder(displayList)) {
    if (run.docPosEnd <= lo || run.docPosStart > hi) continue;
    const startPos = Math.max(lo, run.docPosStart);
    const endPos = Math.min(hi, run.docPosEnd);
    const x1 = xForPosInRun(run, startPos);
    const x2 = xForPosInRun(run, endPos);
    if (x2 <= x1) continue;
    // Computed per-run, not once up front — a single selection can span a
    // heading and body text (or two different heading levels).
    const lineHeightPt = effectiveLineHeightPt(run.fontSizePt, style);
    rects.push({
      pageIndex,
      x: x1,
      top: run.originY - lineHeightPt * 0.82,
      width: x2 - x1,
      height: lineHeightPt,
    });
  }
  return rects;
}
