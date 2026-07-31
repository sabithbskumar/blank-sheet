import type { DisplayList, GlyphRunItem } from "@blank-sheet/doc-core";
import { allRunsInOrder, caretRectFor, findRunContaining, type LineHeightStyle } from "./caretGeometry.js";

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
  const runs = page.items.filter((it): it is GlyphRunItem => it.type === "glyphs");
  if (runs.length === 0) return 0;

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
    for (const glyph of run.glyphs) {
      const center = run.originX + glyph.x + glyph.advance / 2;
      if (xPt < center) return run.docPosStart + glyph.clusterOffset;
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
export function moveVertical(displayList: DisplayList, pos: number, direction: 1 | -1, style: LineHeightStyle): number {
  const runs = allRunsInOrder(displayList);
  const current = findRunContaining(displayList, pos);
  if (!current) return pos;

  const currentIndex = runs.findIndex((r) => r.run === current.run);
  const currentKey = `${current.pageIndex}:${current.run.originY}`;

  let target: (typeof runs)[number] | undefined;
  for (let i = currentIndex + direction; i >= 0 && i < runs.length; i += direction) {
    const candidate = runs[i]!;
    const key = `${candidate.pageIndex}:${candidate.run.originY}`;
    if (key !== currentKey) {
      target = candidate;
      break;
    }
  }
  if (!target) return pos; // already at the first/last line

  const caret = caretRectFor(displayList, pos, style);
  const x = caret ? caret.x : target.run.originX;
  return hitTestPoint(displayList, target.pageIndex, x, target.run.originY);
}
