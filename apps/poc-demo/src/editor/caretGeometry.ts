import type { DisplayList, GlyphRunItem } from "@blank-sheet/doc-core";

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
 * Approximate caret box height/top from `lineHeightPt` rather than exact
 * font ascent metrics — caret geometry is editor UI chrome, not part of the
 * document's rendering contract, so an approximation here is acceptable.
 */
export function caretRectFor(displayList: DisplayList, pos: number, lineHeightPt: number): CaretRect | null {
  const loc = findRunContaining(displayList, pos);
  if (!loc) return null;
  const x = xForPosInRun(loc.run, pos);
  return {
    pageIndex: loc.pageIndex,
    x,
    top: loc.run.originY - lineHeightPt * 0.82,
    height: lineHeightPt,
  };
}

export function selectionRectsFor(
  displayList: DisplayList,
  from: number,
  to: number,
  lineHeightPt: number,
): SelectionRect[] {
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
