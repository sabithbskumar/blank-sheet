import type { DisplayList, GlyphRunItem, ImageItem } from "@blank-sheet/doc-core";
import type { Node as PMNode } from "prosemirror-model";
import { allRunsInOrder, caretRectFor, findRunContaining, type RunLocation } from "./caretGeometry.js";
import { climbToGap } from "./gapCursor.js";
import { findTableLocationAt } from "./state.js";
import { computeTableGrid } from "./tableUtil.js";

export interface ColumnResizeTarget {
  tablePos: number;
  table: PMNode;
  /** The LEFT-hand grid column of the dragged boundary — for a merged cell this is its own END column (start + colspan - 1), not its top-left, since that's the column actually adjacent to the boundary being dragged. */
  colIndex: number;
  /**
   * Every column's current OUTER width (points), for seeding a resize drag
   * — read straight off the table's stored `colWidths` attr if it has one,
   * otherwise inferred from the matched cell's own rendered width (exactly
   * right when every column is still auto-equal-split, since they're all
   * the same width by construction in that case).
   */
  startColWidths: number[];
}

/**
 * Finds the table-column boundary (if any) near a page-local point, for the
 * column-resize drag in main.ts. A boundary is "near" when the point falls
 * vertically within some cell's row span and horizontally within
 * `toleranceP` of that cell's own RIGHT edge — every cell always has at
 * least one glyph run (the empty-line anchor, even when the cell has no
 * text), so this works for empty cells too. The table's own outer-right
 * edge is deliberately excluded (skipped when `cellBounds.col` is the last
 * column): there's no neighboring column to trade width with there, so
 * dragging it wouldn't do anything a resize should.
 */
export function findColumnResizeTarget(
  displayList: DisplayList,
  doc: PMNode,
  pageIndex: number,
  xPt: number,
  yPt: number,
  toleranceP = 4,
): ColumnResizeTarget | null {
  const page = displayList.pages[pageIndex];
  if (!page) return null;
  for (const item of page.items) {
    if (item.type !== "glyphs" || !item.cellBounds) continue;
    const cb = item.cellBounds;
    if (yPt < cb.y || yPt > cb.y + cb.h) continue;
    if (Math.abs(xPt - (cb.x + cb.w)) > toleranceP) continue;
    const loc = findTableLocationAt(doc.resolve(item.docPosStart));
    if (!loc) continue;
    const colCount = computeTableGrid(loc.table).colCount;
    // The boundary being dragged is between this cell's own END column —
    // its start col + colspan - 1, not just cb.col/loc.colIndex, its
    // START — and whatever comes right after it; a cell spanning INTO the
    // last column still has no neighbor on its right to trade width with,
    // even though its own start column isn't the last one.
    const colspan = loc.cell.attrs["colspan"] as number;
    const endColIndex = loc.colIndex + colspan - 1;
    if (endColIndex >= colCount - 1) continue;
    const stored = loc.table.attrs["colWidths"] as number[] | null;
    // cb.w is this cell's own SUMMED width across its span, not one
    // column's width — divide back out by colspan for the equal-split
    // fallback (colWidths still null, i.e. never resized), where every
    // column really is uniform width regardless of any merge.
    const startColWidths = stored && stored.length === colCount ? stored : (new Array(colCount).fill(cb.w / colspan) as number[]);
    return { tablePos: loc.tablePos, table: loc.table, colIndex: endColIndex, startColWidths };
  }
  return null;
}

/**
 * Maps a point on one page (in points, page-local) to the nearest doc
 * position. A visual line can be made of multiple GlyphRunItems sharing one
 * originY (a style boundary — e.g. regular text followed by bold), so this
 * first finds the closest line's Y, then collects *every* run at that Y and
 * scans across all of them by x in emission order — scanning only the
 * single nearest-by-Y run would miss glyphs on any other sub-run of the
 * same line.
 */
export function hitTestPoint(displayList: DisplayList, pageIndex: number, xPt: number, yPt: number): number {
  const page = displayList.pages[pageIndex];
  if (!page) return 0;

  // A click landing inside an image's own painted bounds has no glyph run
  // to hit-test against at all (an ImageItem isn't type "glyphs") — without
  // this, it would fall through to the glyph-only logic below and resolve
  // to whatever text happens to be nearest in Y, which for a
  // leading/trailing image can be a whole page away. Resolves to whichever
  // edge (before/after the image) the click is closer to, so main.ts's
  // setSelectionAt (routed through selectionNear) lands a real GapCursor
  // there.
  const hitImage = page.items.find(
    (it): it is ImageItem => it.type === "image" && xPt >= it.x && xPt <= it.x + it.w && yPt >= it.y && yPt <= it.y + it.h,
  );
  if (hitImage) return yPt < hitImage.y + hitImage.h / 2 ? hitImage.docPosStart : hitImage.docPosEnd;

  let runs = page.items.filter((it): it is GlyphRunItem => it.type === "glyphs");
  if (runs.length === 0) return 0;

  // Inside a table, cells in the same row can wrap to different numbers of
  // lines, so the whole-page nearest-Y search below can spuriously match a
  // different cell's line at a similar Y. If the click point falls inside
  // some run's cell, scope the search to just that cell first.
  const hitCell = runs.find(
    (r) =>
      r.cellBounds &&
      xPt >= r.cellBounds.x &&
      xPt <= r.cellBounds.x + r.cellBounds.w &&
      yPt >= r.cellBounds.y &&
      yPt <= r.cellBounds.y + r.cellBounds.h,
  )?.cellBounds;
  if (hitCell) runs = runs.filter((r) => r.cellBounds === hitCell);

  let bestY = runs[0]!.originY;
  let bestDist = Math.abs(bestY - yPt);
  for (const run of runs) {
    const dist = Math.abs(run.originY - yPt);
    if (dist < bestDist) {
      bestDist = dist;
      bestY = run.originY;
    }
  }
  const lineRuns = runs.filter((r) => r.originY === bestY);

  for (const run of lineRuns) {
    for (let i = 0; i < run.glyphs.length; i++) {
      const glyph = run.glyphs[i]!;
      // A ligature (e.g. "ff", "fi") shapes to a single glyph whose
      // clusterOffset is only its first source character's offset — it
      // absorbed more than one character into one advance width. Without
      // this, a click anywhere on that glyph could only resolve to the
      // position right before or right after the WHOLE ligature, even
      // though arrow-key navigation can already land strictly between the
      // characters it absorbed. Subdividing the glyph's advance evenly
      // across the characters its cluster spans (unknown individual widths,
      // but an even split reproduces the plain non-ligature case exactly
      // when span is 1) makes a click resolve to the nearest of those
      // in-between positions too, same granularity as the keyboard.
      const nextClusterOffset = run.glyphs[i + 1]?.clusterOffset ?? run.docPosEnd - run.docPosStart;
      const span = Math.max(1, nextClusterOffset - glyph.clusterOffset);
      const subWidth = glyph.advance / span;
      for (let s = 0; s < span; s++) {
        const center = run.originX + glyph.x + subWidth * (s + 0.5);
        if (xPt < center) return run.docPosStart + glyph.clusterOffset + s;
      }
    }
  }

  // A click past every glyph on the line falls through to here — pick the
  // run with the LARGEST docPosEnd, not the last one in emission order.
  // Those are usually the same run, but not for a list item: its marker is
  // deliberately emitted AFTER the item's own text (see layout.ts's
  // emitParagraph comment — needed so an EMPTY item's caret lands on the
  // real anchor, not the marker), and the marker's docPosEnd is always
  // contentStart, i.e. the START of the item's text. Picking "last
  // emitted" there would resolve a click anywhere past a list item's
  // visible text to the START of that item instead of its end. Max-
  // docPosEnd is correct for both cases: on an empty item the anchor and
  // marker tie (contentStart === contentStart) and the anchor — first in
  // emission order — wins the tie by staying the reduce accumulator: a
  // strict `>` never lets the marker overtake it.
  return lineRuns.reduce((best, r) => (r.docPosEnd > best.docPosEnd ? r : best), lineRuns[0]!).docPosEnd;
}

/**
 * Up/Down arrow navigation: preserves the caret's current x by hit-testing
 * the adjacent line at that x — the same technique word processors use for
 * "sticky" horizontal position across vertical moves. Steps through
 * `allRunsInOrder` until the (pageIndex, originY) pair actually changes,
 * not just by array index — a line split into multiple sub-runs (a style
 * boundary) would otherwise land on the next sub-run of the *same* line
 * instead of the next visual line.
 */
/** Steps through `runs` from `fromIndex` in `direction`, returning the first candidate satisfying `predicate` whose (pageIndex, originY) differs from `currentKey`. */
function findNextLine(
  runs: RunLocation[],
  fromIndex: number,
  direction: 1 | -1,
  currentKey: string,
  predicate: (candidate: RunLocation) => boolean,
): RunLocation | undefined {
  for (let i = fromIndex + direction; i >= 0 && i < runs.length; i += direction) {
    const candidate = runs[i]!;
    if (!predicate(candidate)) continue;
    const key = `${candidate.pageIndex}:${candidate.run.originY}`;
    if (key !== currentKey) return candidate;
  }
  return undefined;
}

export function moveVertical(displayList: DisplayList, doc: PMNode, pos: number, direction: 1 | -1): number {
  const runs = allRunsInOrder(displayList);
  const current = findRunContaining(displayList, pos);
  if (!current) return pos;

  const currentIndex = runs.findIndex((r) => r.run === current.run);
  const currentKey = `${current.pageIndex}:${current.run.originY}`;
  const currentCell = current.run.cellBounds;

  let target: RunLocation | undefined;
  if (currentCell) {
    // Prefer another wrapped line within the same cell (same column, same
    // row) first — otherwise "next distinct Y in emission order" would walk
    // through a neighboring, taller cell's extra wrapped lines before ever
    // reaching the next row.
    target = findNextLine(runs, currentIndex, direction, currentKey, (c) => c.run.cellBounds === currentCell);
    if (!target) {
      // Ran out of lines within this cell (at its first/last line) — jump
      // to the same column's cell in the adjacent row.
      target = findNextLine(
        runs,
        currentIndex,
        direction,
        currentKey,
        (c) => c.run.cellBounds !== undefined && c.run.cellBounds.col === currentCell.col,
      );
    }
  }
  if (!target) {
    // Unrestricted search — today's original behavior for non-table
    // content, and also how a vertical move exits a table into whatever
    // content follows/precedes it (top/bottom row, no adjacent cell).
    target = findNextLine(runs, currentIndex, direction, currentKey, () => true);
  }
  // No further line in this direction anywhere in the document — before
  // giving up, check whether a dead-end block (image/table/hr/page_break)
  // sits beside `pos` at some enclosing depth (climbToGap, shared with
  // moveHorizontal/selectionNear): a dead-end block contributes no glyph
  // run of its own, so it's otherwise silently skipped by the line search
  // above, leaving the caret motionless instead of landing on the same
  // gap cursor a Left/Right press would already reach there.
  if (!target) return climbToGap(doc, pos, direction) ?? pos;

  const caret = caretRectFor(displayList, pos);
  const x = caret ? caret.x : target.run.originX;
  return hitTestPoint(displayList, target.pageIndex, x, target.run.originY);
}
