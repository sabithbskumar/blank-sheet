import type { DisplayList, GlyphRunItem, ImageItem, RectItem } from "@blank-sheet/doc-core";
import type { Node as PMNode } from "prosemirror-model";
import { allRunsInOrder, caretRectFor, findRunContaining, type RunLocation } from "./caretGeometry.js";
import { climbToDeadEndAdjacency, climbToGap, gapAllowed } from "./gapCursor.js";
import { schema } from "./schema.js";
import { findTableLocationAt } from "./state.js";
import { computeTableGrid, posInCell } from "./tableUtil.js";

type CellBounds = NonNullable<GlyphRunItem["cellBounds"]>;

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
 * A click landing in the blank strip directly above/below a table — unlike
 * an image (a single `ImageItem` with its own paintable bounds to hit-test
 * against), a table has no single bounding-box `DisplayItem`: it's only
 * ever represented as one `GlyphRunItem` per cell line. Reconstructs each
 * table's own bounding rect by grouping this page's cell runs by their
 * enclosing table (`findTableLocationAt`, the same disambiguation
 * `moveVertical`'s own table-scoped search uses), then — for the table
 * whose horizontal extent contains `xPt` and whose top/bottom edge is
 * within `TOLERANCE_PT` of `yPt` — resolves to the gap cursor at that
 * edge, exactly like arrow-key navigation now does at the same boundary
 * (`climbToDeadEndAdjacency`). Returns `null` for an ordinary click that
 * isn't near any table edge at all, so the caller's own whole-page
 * nearest-Y fallback still handles everything else unchanged.
 */
const TABLE_GAP_TOLERANCE_PT = 30;

function findTableGapAt(displayList: DisplayList, doc: PMNode, pageIndex: number, xPt: number, yPt: number): number | null {
  const page = displayList.pages[pageIndex];
  if (!page) return null;

  const byTable = new Map<number, { table: PMNode; left: number; right: number; top: number; bottom: number }>();
  for (const item of page.items) {
    if (item.type !== "glyphs" || !item.cellBounds) continue;
    const loc = findTableLocationAt(doc.resolve(item.docPosStart));
    if (!loc) continue;
    const cb = item.cellBounds;
    const existing = byTable.get(loc.tablePos);
    if (existing) {
      existing.left = Math.min(existing.left, cb.x);
      existing.right = Math.max(existing.right, cb.x + cb.w);
      existing.top = Math.min(existing.top, cb.y);
      existing.bottom = Math.max(existing.bottom, cb.y + cb.h);
    } else {
      byTable.set(loc.tablePos, { table: loc.table, left: cb.x, right: cb.x + cb.w, top: cb.y, bottom: cb.y + cb.h });
    }
  }

  let best: { pos: number; dist: number } | null = null;
  for (const [tablePos, bbox] of byTable) {
    if (xPt < bbox.left || xPt > bbox.right) continue;
    const distBelow = yPt - bbox.bottom;
    const distAbove = bbox.top - yPt;
    if (distBelow >= 0 && distBelow <= TABLE_GAP_TOLERANCE_PT) {
      const climbed = climbToDeadEndAdjacency(doc, tablePos + bbox.table.nodeSize, 1);
      if (climbed !== null && (!best || distBelow < best.dist)) best = { pos: climbed, dist: distBelow };
    }
    if (distAbove >= 0 && distAbove <= TABLE_GAP_TOLERANCE_PT) {
      const climbed = climbToDeadEndAdjacency(doc, tablePos, -1);
      if (climbed !== null && (!best || distAbove < best.dist)) best = { pos: climbed, dist: distAbove };
    }
  }
  return best?.pos ?? null;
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
export function hitTestPoint(displayList: DisplayList, doc: PMNode, pageIndex: number, xPt: number, yPt: number, preferredCellBounds?: CellBounds): number {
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

  // A click on/near a horizontal_rule's own thin line — same idea as
  // hitImage above, just with a generous vertical tolerance since the
  // line's own painted height (HR_THICKNESS_PT, 1pt) is far smaller than
  // the actual gap reserved around it (layout.ts's HR_TOP_GAP_PT/
  // HR_BOTTOM_GAP_PT, 8pt each) that a real click naturally lands in.
  // `docPosStart`/`docPosEnd` are only ever set on a "rect" item for a rule
  // (table-border rects never carry them), so this can't misfire there.
  const RULE_CLICK_TOLERANCE_PT = 10;
  const hitRule = page.items.find(
    (it): it is RectItem & { docPosStart: number; docPosEnd: number } =>
      it.type === "rect" &&
      it.docPosStart !== undefined &&
      xPt >= it.x &&
      xPt <= it.x + it.w &&
      yPt >= it.y - RULE_CLICK_TOLERANCE_PT &&
      yPt <= it.y + it.h + RULE_CLICK_TOLERANCE_PT,
  );
  if (hitRule) return yPt < hitRule.y + hitRule.h / 2 ? hitRule.docPosStart : hitRule.docPosEnd;

  let runs = page.items.filter((it): it is GlyphRunItem => it.type === "glyphs");
  if (runs.length === 0) return 0;

  // Inside a table, cells in the same row can wrap to different numbers of
  // lines, so the whole-page nearest-Y search below can spuriously match a
  // different cell's line at a similar Y. If the click point falls inside
  // some run's cell, scope the search to just that cell first.
  //
  // `preferredCellBounds` (set only by `moveVertical`'s own sticky-x re-hit)
  // takes priority over the geometric check: it's the exact cell the
  // caller's own row/column search already resolved, so trust it directly
  // rather than re-deriving from x/y — a sticky x carried over from a wider
  // cell above/below (e.g. a colspan header) can fall outside the narrower
  // target cell's own bounds, which would otherwise make the geometric
  // check miss and fall through to the unscoped whole-page search below,
  // landing in the wrong column.
  const hitCell = preferredCellBounds ?? runs.find(
    (r) =>
      r.cellBounds &&
      xPt >= r.cellBounds.x &&
      xPt <= r.cellBounds.x + r.cellBounds.w &&
      yPt >= r.cellBounds.y &&
      yPt <= r.cellBounds.y + r.cellBounds.h,
  )?.cellBounds;
  if (hitCell) {
    runs = runs.filter((r) => r.cellBounds === hitCell);
  } else if (!preferredCellBounds) {
    // Not inside any cell (and not an already-resolved sticky-x re-hit) —
    // check whether the click landed in the blank strip right above/below
    // a table before falling through to the unscoped nearest-Y search
    // below, which would otherwise resolve it into whatever cell happens
    // to be nearest in Y regardless of the table boundary in between.
    const tableGap = findTableGapAt(displayList, doc, pageIndex, xPt, yPt);
    if (tableGap !== null) return tableGap;
  }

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

  // Continuing a vertical move FROM a gap cursor (beside, or between, a
  // dead-end block — image/table/hr/page_break): the gap position has no
  // glyph run of its own, so the ordinary current-run lookup below can't
  // tell which side to search from — `findRunContaining`'s own nearest-
  // neighbor fallback always resolves to the SAME side regardless of
  // `direction` (whichever run is closest/first in document order, which
  // for a position exactly AT a boundary is deterministic either way), so
  // continuing past the gap in `direction` would just re-derive the
  // identical gap position forever. Two real reported bugs: pressing Down
  // from the gap between two adjacent tables never actually entered the
  // second table, and pressing Down again from the gap after a leading
  // image (with real text right after it) never actually reached that
  // text. Handled explicitly here instead of falling through to that
  // generic lookup.
  const $gapPos = doc.resolve(pos);
  if (gapAllowed($gapPos)) {
    const neighbor = direction > 0 ? $gapPos.nodeAfter : $gapPos.nodeBefore;
    if (!neighbor) return pos; // doc edge in this direction — nothing further to reach
    if (neighbor.type === schema.nodes["table"]) {
      // Land inside the table's first (Down) or last (Up) row — the same
      // "enter a table at its nearest edge" convention real word
      // processors use. No real "sticky x" survives a gap (the gap
      // position itself carries no horizontal caret info), so this lands
      // at the first/last column rather than trying to match whatever x
      // the caret had before it entered the gap.
      const tableStart = direction > 0 ? pos : pos - neighbor.nodeSize;
      const grid = computeTableGrid(neighbor);
      const rowIndex = direction > 0 ? 0 : grid.rowCount - 1;
      const colIndex = direction > 0 ? 0 : grid.colCount - 1;
      return posInCell(tableStart, neighbor, rowIndex, colIndex);
    }
    // Anything else adjacent to a gap — an atomic leaf (image/hr/
    // page_break, always nodeSize 1, so `pos ± 1` lands exactly on its far
    // boundary) or an ordinary block (paragraph/heading/list, landing just
    // inside its first/last content) — the caller's own gapAllowed/
    // selectionNear resolution downstream then decides whether that
    // position is itself another gap (a further dead-end block right
    // after) or ordinary reachable text.
    return direction > 0 ? pos + 1 : pos - 1;
  }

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
    // `cellBounds` itself carries no table identity (just
    // `{x,y,w,h,row,col}`) — resolving the enclosing table via
    // `findTableLocationAt` (same disambiguation `caretGeometry.ts`'s
    // `cellSelectionRectsFor` already uses) lets both remaining checks
    // below stay scoped to THIS table specifically.
    const currentLoc = findTableLocationAt(doc.resolve(current.run.docPosStart));
    if (!target) {
      // Ran out of lines within this cell (at its first/last line) — jump
      // to the same column's cell in the adjacent row. Matching on `col`
      // alone (without the table check) can walk straight into an
      // unrelated table sharing the same grid column further down the
      // document (very common — most tables start at col 0), skipping
      // right over any content between them.
      target = findNextLine(
        runs,
        currentIndex,
        direction,
        currentKey,
        (c) =>
          c.run.cellBounds !== undefined &&
          c.run.cellBounds.col === currentCell.col &&
          findTableLocationAt(doc.resolve(c.run.docPosStart))?.tablePos === currentLoc?.tablePos,
      );
    }
    if (!target && currentLoc) {
      // Exiting this table entirely in `direction` (no more lines within
      // it) — before falling through to the fully unrestricted search
      // below, which would walk straight into whatever real content comes
      // next including another table's own first row, check whether this
      // table is directly adjacent to ANOTHER dead-end block with nothing
      // in between. If so, stop at the gap first, mirroring
      // `moveHorizontal`'s own proactive check in state.ts and for the
      // same reason: the next table's cells are genuinely reachable
      // content, so nothing here would otherwise ever pause at the
      // boundary between the two tables.
      //
      // Seeded from the table's own already-known structural boundary
      // (not the raw sticky-x caret `pos`, which usually sits mid-line,
      // not at the cell's exact tail character) — `climbToGap`'s "is there
      // more content this way" check only makes sense character-by-
      // character, the way horizontal movement reaches it; a vertical
      // move already knows it's exhausted every line in this table the
      // moment both searches above fail, regardless of where in the last
      // line's text the caret happens to sit.
      const tableBoundary = direction > 0 ? currentLoc.tablePos + currentLoc.table.nodeSize : currentLoc.tablePos;
      const climbed = climbToDeadEndAdjacency(doc, tableBoundary, direction);
      if (climbed !== null) return climbed;
    }
  } else {
    // Not in a table: first exhaust any other wrapped line within THIS
    // SAME textblock (mirrors the table-cell case above) — a multi-line
    // paragraph must finish its own lines before considering what comes
    // after it.
    const $pos = doc.resolve(pos);
    if ($pos.parent.isTextblock) {
      const blockStart = $pos.start($pos.depth);
      const blockEnd = $pos.end($pos.depth);
      target = findNextLine(runs, currentIndex, direction, currentKey, (c) => c.run.docPosStart >= blockStart && c.run.docPosStart < blockEnd);
      if (!target) {
        // Ran out of lines within this textblock — before the fully
        // unrestricted search below, check whether a dead-end block
        // (image/hr/page_break — NOT table, see below) sits immediately
        // next in `direction`. Unlike the table-exit case above, this uses
        // plain `climbToGap` (fires for a SINGLE adjacent dead-end, not
        // just a double one): a dead-end block other than a table
        // contributes NO glyph run of its own, so the unrestricted search
        // below can't "just find it normally" the way it finds a table's
        // own cells — without this, Up/Down would silently skip over any
        // run of image/hr/page_break blocks (however many in a row)
        // straight to whatever real text comes next, never stopping at a
        // gap beside any of them. Seeded from the textblock's own known
        // boundary, not the raw sticky-x `pos` — same reasoning as the
        // table case.
        const blockBoundary = direction > 0 ? $pos.after($pos.depth) : $pos.before($pos.depth);
        const climbed = climbToGap(doc, blockBoundary, direction);
        if (climbed !== null) {
          // A table DOES have its own glyph runs (cells), so the
          // unrestricted search below already lands directly inside its
          // first/last row without needing a gap-stop first (existing,
          // already-tested convention — Ctrl+Home lands INSIDE a leading
          // table's first cell). Only take this gap when what's actually
          // onward is NOT a table (or nothing's onward at all — doc edge).
          const $c = doc.resolve(climbed);
          const onward = direction > 0 ? $c.nodeAfter : $c.nodeBefore;
          if (!onward || onward.type !== schema.nodes["table"]) return climbed;
        }
      }
    }
  }
  if (!target) {
    // Unrestricted search — today's original behavior for non-table
    // content, and also how a vertical move exits a table into whatever
    // content follows/precedes it (top/bottom row, no adjacent cell).
    // Still direction-checked though: `layoutTable` emits row-major, and
    // within one row each cell's own wrapped lines are pushed contiguously
    // before the next cell's — so at a table's first/last row, an earlier
    // column with more wrapped lines than the current (later) column can
    // sit right before it in array order despite its last line's Y being
    // visually BELOW the current line. Without this check, Up could move
    // the caret down (or Down move it up) right at that boundary. A
    // candidate on a different page is accepted purely by page order (its
    // own Y is reset per page, not comparable to the current page's Y);
    // same-page candidates must actually lie in the requested direction.
    target = findNextLine(
      runs,
      currentIndex,
      direction,
      currentKey,
      (c) =>
        c.pageIndex !== current.pageIndex
          ? direction > 0
            ? c.pageIndex > current.pageIndex
            : c.pageIndex < current.pageIndex
          : direction > 0
            ? c.run.originY >= current.run.originY
            : c.run.originY <= current.run.originY,
    );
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
  return hitTestPoint(displayList, doc, target.pageIndex, x, target.run.originY, target.run.cellBounds);
}
