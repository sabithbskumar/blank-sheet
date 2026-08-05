import type { DisplayList, GlyphRunItem, ImageItem } from "@blank-sheet/doc-core";
import type { Node as PMNode } from "prosemirror-model";
import type { CellSelection } from "./cellSelection.js";
import { schema } from "./schema.js";
import { computeTableGrid, findTableLocationAt } from "./tableUtil.js";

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

/** A thin HORIZONTAL indicator (unlike CaretRect's vertical bar) — `top`/`x` position its left end, `width` how far right it extends. */
export interface GapCursorRect {
  pageIndex: number;
  x: number;
  top: number;
  width: number;
}

/** A modest, fixed visual width for the gap-cursor indicator — not derived from the adjacent block's own width, which for a full-page-width image/table would make the line visually indistinguishable from a border. */
const GAP_CURSOR_WIDTH_PT = 36;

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
  // Neither pass matched — pos falls in a gap no "glyphs" run covers at
  // all: the token(s) immediately around a leaf block (image/
  // horizontal_rule/page_break/table) produce no glyph run of their own
  // (allRunsInOrder only collects type === "glyphs" items). Falling back
  // to "the last run in the whole document" unconditionally is only
  // correct when pos is genuinely PAST everything (true end-of-
  // document) — for a gap in the MIDDLE of the document (e.g. the
  // position bridging a leading image and the paragraph right after it)
  // it silently teleported the caret to the very bottom of a long
  // document, a real reported bug (ArrowLeft off the start of the text
  // right after a leading image). Pick whichever run's own range is
  // nearest to pos instead — for true end-of-document that's still the
  // last run (nothing is closer), and for a leaf-block gap it's
  // whichever adjacent paragraph is actually nearby.
  if (runs.length === 0) return null;
  let best = runs[0]!;
  let bestDistance = Math.min(Math.abs(pos - best.run.docPosStart), Math.abs(pos - best.run.docPosEnd));
  for (const loc of runs) {
    const distance = Math.min(Math.abs(pos - loc.run.docPosStart), Math.abs(pos - loc.run.docPosEnd));
    if (distance < bestDistance) {
      best = loc;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * A ligature (e.g. "ff", "fi") shapes to a single glyph whose `clusterOffset`
 * is its FIRST source character's offset — the glyph itself doesn't carry a
 * separate entry for the character(s) it absorbed. A doc position can still
 * land strictly between those absorbed characters (arrow-key navigation, and
 * `hitTestPoint`'s own per-character click subdivision below, are both
 * per-character; shaping is per-glyph), so no glyph's clusterOffset ever
 * equals `pos` exactly in that case. HarfBuzz gives no sub-glyph metrics for
 * how the absorbed characters would have individually measured, so each is
 * approximated as an equal fraction of the whole glyph's advance width —
 * the same even split `hitTestPoint` assumes, so a click there and the
 * caret it places land at the same pixel.
 */
function xForPosInRun(run: GlyphRunItem, pos: number): number {
  for (let i = 0; i < run.glyphs.length; i++) {
    const glyph = run.glyphs[i]!;
    const start = run.docPosStart + glyph.clusterOffset;
    if (start === pos) return run.originX + glyph.x;
    const nextClusterOffset = run.glyphs[i + 1]?.clusterOffset ?? run.docPosEnd - run.docPosStart;
    const span = nextClusterOffset - glyph.clusterOffset;
    if (span > 1 && pos > start && pos < run.docPosStart + nextClusterOffset) {
      return run.originX + glyph.x + glyph.advance * ((pos - start) / span);
    }
  }
  const last = run.glyphs[run.glyphs.length - 1];
  if (last && pos >= run.docPosEnd) return run.originX + last.x + last.advance;
  return run.originX;
}

/**
 * Approximate caret box height/top from the resolved run's own line height
 * (already the final, multiplier-applied value — see GlyphRunItem.
 * lineHeightPt) rather than exact font ascent metrics — caret geometry is
 * editor UI chrome, not part of the document's rendering contract, so an
 * approximation here is acceptable.
 */
export function caretRectFor(displayList: DisplayList, pos: number): CaretRect | null {
  const loc = findRunContaining(displayList, pos);
  if (!loc) return null;
  const x = xForPosInRun(loc.run, pos);
  return {
    pageIndex: loc.pageIndex,
    x,
    top: loc.run.originY - loc.run.lineHeightPt * 0.82,
    height: loc.run.lineHeightPt,
  };
}

/**
 * Union bounding box, on whichever page it renders, of every cell in
 * `table`'s grid `targetRow` — used to find the table's own top or bottom
 * edge for `gapCursorRectFor` below. Reads cell geometry off the already-
 * computed glyph runs' own `cellBounds` (each cell's paragraph(s) carry it)
 * rather than any table-level `DisplayItem`, since none exists. Runs are
 * matched to THIS table (not some other one, whose cells may share the same
 * row/col numbering) via `findTableLocationAt` on each run's own doc
 * position. Returns `null` if `targetRow` has no cell of its own — possible
 * only when every column in that row is covered by a rowspan cell whose OWN
 * top row is earlier (rare; falls back to `caretRectFor`'s approximation).
 */
function tableRowBounds(
  displayList: DisplayList,
  doc: PMNode,
  tablePos: number,
  targetRow: number,
): { pageIndex: number; minX: number; maxX: number; minY: number; maxY: number } | null {
  let result: { pageIndex: number; minX: number; maxX: number; minY: number; maxY: number } | null = null;
  for (const { pageIndex, run } of allRunsInOrder(displayList)) {
    const cb = run.cellBounds;
    if (!cb || cb.row !== targetRow) continue;
    const loc = findTableLocationAt(doc.resolve(run.docPosStart));
    if (!loc || loc.tablePos !== tablePos) continue;
    if (!result) result = { pageIndex, minX: cb.x, maxX: cb.x + cb.w, minY: cb.y, maxY: cb.y + cb.h };
    else {
      result.minX = Math.min(result.minX, cb.x);
      result.maxX = Math.max(result.maxX, cb.x + cb.w);
      result.minY = Math.min(result.minY, cb.y);
      result.maxY = Math.max(result.maxY, cb.y + cb.h);
    }
  }
  return result;
}

interface BlockEdge {
  pageIndex: number;
  x: number;
  y: number;
  w: number;
}

/**
 * The edge of whatever dead-end block sits at `pos` in `bias`'s direction,
 * facing back toward `pos` — e.g. `bias: 1` with an image right after
 * `pos` returns that image's own TOP edge (`pos` is its `docPosStart`);
 * `bias: -1` with a rule right before `pos` returns that rule's BOTTOM
 * edge (`pos` is its `docPosEnd`). Returns `null` when there's no
 * neighbor at all (a true document edge) or the neighbor is a type this
 * function doesn't resolve directly (`page_break`, which paints no
 * `DisplayItem` of its own) — both cases `gapCursorRectFor` handles by
 * falling back to `caretRectFor`'s nearest-run approximation instead.
 *
 * A `GapCursor` is only ever actually produced with a non-dead-end
 * neighbor on ONE side at most (see gapCursor.ts's `selectionNear`: real
 * reachable content on a side resolves there directly, no gap shown) — so
 * in practice this never needs to handle "the neighbor is an ordinary
 * paragraph."
 */
function edgeAt(displayList: DisplayList, doc: PMNode, pos: number, bias: 1 | -1): BlockEdge | null {
  const $pos = doc.resolve(pos);
  const neighbor = bias > 0 ? $pos.nodeAfter : $pos.nodeBefore;
  if (!neighbor) return null;

  if (neighbor.type === schema.nodes["image"]) {
    for (const page of displayList.pages) {
      for (const item of page.items) {
        if (item.type !== "image") continue;
        const img = item as ImageItem;
        if (bias > 0 && img.docPosStart === pos) return { pageIndex: page.pageIndex, x: img.x, y: img.y, w: img.w };
        if (bias < 0 && img.docPosEnd === pos) return { pageIndex: page.pageIndex, x: img.x, y: img.y + img.h, w: img.w };
      }
    }
    return null;
  }

  if (neighbor.type === schema.nodes["horizontal_rule"]) {
    for (const page of displayList.pages) {
      for (const item of page.items) {
        if (item.type !== "rect" || item.docPosStart === undefined || item.docPosEnd === undefined) continue;
        if (bias > 0 && item.docPosStart === pos) return { pageIndex: page.pageIndex, x: item.x, y: item.y, w: item.w };
        if (bias < 0 && item.docPosEnd === pos) return { pageIndex: page.pageIndex, x: item.x, y: item.y + item.h, w: item.w };
      }
    }
    return null;
  }

  if (neighbor.type === schema.nodes["table"]) {
    const tablePos = bias > 0 ? pos : pos - neighbor.nodeSize;
    const grid = computeTableGrid(neighbor);
    const targetRow = bias > 0 ? 0 : grid.rowCount - 1;
    const bounds = tableRowBounds(displayList, doc, tablePos, targetRow);
    if (!bounds) return null;
    return { pageIndex: bounds.pageIndex, x: bounds.minX, y: bias > 0 ? bounds.minY : bounds.maxY, w: bounds.maxX - bounds.minX };
  }

  return null;
}

/**
 * Geometry for a `GapCursor` (editor/gapCursor.ts) at `pos` — a thin
 * horizontal indicator centered in the real blank space between whatever
 * bounds it on each side, not the normal vertical caret bar
 * `caretRectFor` produces. Reads both sides via `edgeAt` and averages
 * them when both resolve (a gap flanked by two dead-end blocks, e.g.
 * between two adjacent rules or an image directly before a table); when
 * only one side resolves (a leading/trailing gap at the document's own
 * edge, with nothing bounding the other side to center against) it sits
 * flush against that one edge instead — there's no bounded gap there to
 * center within. Falls back to `caretRectFor`'s nearest-run
 * approximation when neither side resolves (a page_break neighbor, whose
 * own `DisplayItem` carries no doc-position info to match against `pos`).
 */
export function gapCursorRectFor(displayList: DisplayList, doc: PMNode, pos: number): GapCursorRect | null {
  const before = edgeAt(displayList, doc, pos, -1);
  const after = edgeAt(displayList, doc, pos, 1);
  if (before || after) {
    const edge = before ?? after!;
    const top = before && after ? (before.y + after.y) / 2 : edge.y;
    return { pageIndex: edge.pageIndex, x: edge.x, top, width: Math.min(edge.w, GAP_CURSOR_WIDTH_PT) };
  }
  const caret = caretRectFor(displayList, pos);
  if (!caret) return null;
  return { pageIndex: caret.pageIndex, x: caret.x, top: caret.top, width: GAP_CURSOR_WIDTH_PT };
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
    // Inside a table, cells in the same row can share an originY for their
    // first line — without this, Home/End would walk across a cell
    // boundary into a neighboring cell's text. No-op outside tables, where
    // cellBounds is undefined on every run (undefined === undefined).
    if (run.cellBounds !== current.run.cellBounds) continue;
    start = Math.min(start, run.docPosStart);
    end = Math.max(end, run.docPosEnd);
  }
  return { start, end };
}

export function selectionRectsFor(displayList: DisplayList, from: number, to: number): SelectionRect[] {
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
    // Read per-run, not once up front — a single selection can span a
    // heading and body text (or blocks with different line-height
    // multipliers), each with its own already-final lineHeightPt.
    rects.push({
      pageIndex,
      x: x1,
      top: run.originY - run.lineHeightPt * 0.82,
      width: x2 - x1,
      height: run.lineHeightPt,
    });
  }
  return rects;
}

/** One rect per glyph run a misspelled word's `[from, to)` span overlaps (almost always exactly one — a mark boundary splitting a single word mid-spelling is rare, but not impossible), each carrying the SAME `from`/`to`/`word` back so a click on any of them resolves to the same misspelling. */
export interface SpellcheckRect {
  pageIndex: number;
  x: number;
  top: number;
  width: number;
  from: number;
  to: number;
  word: string;
}

// Below where a real underline mark would draw (canvasRenderer.ts's own
// UNDERLINE_OFFSET_RATIO, 0.12) so a squiggle under underlined-and-
// misspelled text doesn't visually merge with the underline itself.
const SPELLCHECK_OFFSET_RATIO = 0.22;

export function spellcheckRectsFor(displayList: DisplayList, misspellings: { from: number; to: number; word: string }[]): SpellcheckRect[] {
  const rects: SpellcheckRect[] = [];
  for (const { from, to, word } of misspellings) {
    for (const { pageIndex, run } of allRunsInOrder(displayList)) {
      if (run.docPosEnd <= from || run.docPosStart >= to) continue;
      const startPos = Math.max(from, run.docPosStart);
      const endPos = Math.min(to, run.docPosEnd);
      const x1 = xForPosInRun(run, startPos);
      const x2 = xForPosInRun(run, endPos);
      if (x2 <= x1) continue;
      rects.push({ pageIndex, x: x1, top: run.originY + run.fontSizePt * SPELLCHECK_OFFSET_RATIO, width: x2 - x1, from, to, word });
    }
  }
  return rects;
}

/**
 * One rect per selected cell, using each cell's full outer `cellBounds`
 * (not clipped to a text run's x-extent, unlike `selectionRectsFor`) — this
 * is what makes a cell selection read as solid rectangular cell fills
 * rather than per-line text highlights.
 *
 * Multiple glyph runs legitimately share one `cellBounds` object by
 * reference (one per column per row-segment — see layout.ts), so this
 * dedupes by object identity before emitting a rect. `cellBounds.row`/`.col`
 * are relative to whichever table that run's cell belongs to, not globally
 * unique, so a raw row/col match alone could hit the wrong table if the doc
 * has more than one — each candidate's table is confirmed via
 * `findTableLocationAt` on one representative run's own doc position before
 * accepting it. A selection touching an oversized row that spans pages
 * naturally gets one rect per page, since each page-segment has its own
 * distinct `cellBounds` object.
 */
export function cellSelectionRectsFor(displayList: DisplayList, selection: CellSelection): SelectionRect[] {
  const doc = selection.$anchor.doc;
  const rects: SelectionRect[] = [];
  const seen = new Set<NonNullable<GlyphRunItem["cellBounds"]>>();
  for (const { pageIndex, run } of allRunsInOrder(displayList)) {
    const cellBounds = run.cellBounds;
    if (!cellBounds || seen.has(cellBounds)) continue;
    seen.add(cellBounds);
    if (cellBounds.row < selection.minRow || cellBounds.row > selection.maxRow) continue;
    if (cellBounds.col < selection.minCol || cellBounds.col > selection.maxCol) continue;
    const loc = findTableLocationAt(doc.resolve(run.docPosStart));
    if (!loc || loc.tablePos !== selection.tablePos) continue;
    rects.push({ pageIndex, x: cellBounds.x, top: cellBounds.y, width: cellBounds.w, height: cellBounds.h });
  }
  return rects;
}
