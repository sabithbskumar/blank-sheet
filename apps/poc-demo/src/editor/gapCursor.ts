import { Node as PMNode, type ResolvedPos } from "prosemirror-model";
import { Selection, TextSelection } from "prosemirror-state";
import type { Mappable } from "prosemirror-transform";
import { schema } from "./schema.js";

/** Block node types with no textblock of their own to click into, arrow onto, or place a cursor in — see `gapAllowed`/`GapCursor`. */
export const CURSOR_DEAD_END_TYPES = new Set([schema.nodes["table"], schema.nodes["horizontal_rule"], schema.nodes["page_break"], schema.nodes["image"]]);

/**
 * True when `$pos` sits directly beside (on at least one side) a
 * `CURSOR_DEAD_END_TYPES` node, with no textblock at this exact position —
 * i.e. `$pos` is a genuine block-boundary gap, not an ordinary spot inside
 * running text. `$pos.parent.isTextblock` is the discriminator: resolving
 * a position strictly *inside* a paragraph/heading always has a textblock
 * parent; resolving a position *between* top-level (or list/cell-tail)
 * block siblings never does, regardless of depth — matching how
 * `TextSelection.near` itself distinguishes "already found real text" from
 * "still searching."
 */
export function gapAllowed($pos: ResolvedPos): boolean {
  if ($pos.parent.isTextblock) return false;
  const before = $pos.nodeBefore;
  const after = $pos.nodeAfter;
  return (!!before && CURSOR_DEAD_END_TYPES.has(before.type)) || (!!after && CURSOR_DEAD_END_TYPES.has(after.type));
}

/**
 * A collapsed, positional selection at a block-boundary gap beside a
 * `CURSOR_DEAD_END_TYPES` node — the view-independent half of what
 * `prosemirror-gapcursor` provides (that package's own `GapCursor` can't
 * be used directly: it's a `prosemirror-view` decoration/keymap plugin,
 * and this app deliberately has no `prosemirror-view`, see DECISIONS.md
 * §1). Lets the caret rest directly beside a leading/trailing/adjacent
 * image, table, horizontal rule, or page break with NO document change —
 * unlike the auto-inserted-paragraph approach this replaces, being able
 * to *reach* this position never touches `doc.content` by itself; only
 * actually typing there (see `insertText`'s own `instanceof GapCursor`
 * branch, state.ts) materializes a real paragraph, and only at that point.
 */
export class GapCursor extends Selection {
  constructor($pos: ResolvedPos) {
    super($pos, $pos);
  }

  map(doc: PMNode, mapping: Mappable): Selection {
    const $pos = doc.resolve(mapping.map(this.head));
    return gapAllowed($pos) ? new GapCursor($pos) : Selection.near($pos);
  }

  eq(other: Selection): boolean {
    return other instanceof GapCursor && other.head === this.head;
  }

  toJSON(): unknown {
    return { type: "gap", pos: this.head };
  }

  static fromJSON(doc: PMNode, json: { pos: number }): GapCursor {
    return new GapCursor(doc.resolve(json.pos));
  }
}

Selection.jsonID("gap", GapCursor);

/**
 * Walks outward from `pos` through each enclosing block boundary in
 * `bias`'s direction, looking for a `CURSOR_DEAD_END_TYPES` neighbor —
 * needed because a dead-end block deep in the ancestor chain (e.g. a
 * table that's the document's very first child, with the cursor at the
 * very start of its first cell's first paragraph) isn't found by testing
 * `pos` itself: `pos` sits several nesting levels *inside* the table, and
 * the gap actually lives at the table's own outer boundary, several
 * levels further out. Stops as soon as a level has ANY real neighbor
 * (dead-end or not) in that direction — a real neighbor there would have
 * its own reachable content, so the search shouldn't skip past it to look
 * even further out.
 */
export function climbToGap(doc: PMNode, pos: number, bias: 1 | -1): number | null {
  let boundary = pos;
  for (;;) {
    const $b = doc.resolve(boundary);
    if (gapAllowed($b)) return boundary;
    const neighbor = bias < 0 ? $b.nodeBefore : $b.nodeAfter;
    if (neighbor) return null;
    if ($b.depth === 0) return null;
    boundary = bias < 0 ? $b.before($b.depth) : $b.after($b.depth);
  }
}

/**
 * Like `climbToGap`, but only returns a boundary when continuing further in
 * `bias`'s direction from it would lead straight into ANOTHER dead-end
 * block (or off the edge of the document entirely) — i.e. a genuine
 * "between two dead ends" gap, not just "beside one dead end with ordinary
 * reachable content right after it."
 *
 * That distinction matters because `gapAllowed` itself is direction-
 * agnostic (true if EITHER side is a dead-end type), so plain `climbToGap`
 * would also fire immediately after any table/image/hr/page_break even when
 * a normal, directly-typable paragraph sits right on the other side — which
 * is exactly the position `TextSelection.near` already resolves into
 * cleanly today (tested, correct, existing behavior). This stricter check
 * is for callers that want to proactively offer a gap stop *before* even
 * asking `TextSelection.near` — needed because when the far side has real
 * reachable content (a cell in another table, in particular), `near` never
 * bounces and so never triggers `selectionNear`'s own reactive gap fallback
 * — it just walks straight through the boundary between two adjacent
 * dead-end blocks as if it weren't there at all.
 */
export function climbToDeadEndAdjacency(doc: PMNode, pos: number, bias: 1 | -1): number | null {
  const climbed = climbToGap(doc, pos, bias);
  if (climbed === null) return null;
  const $c = doc.resolve(climbed);
  const onward = bias < 0 ? $c.nodeBefore : $c.nodeAfter;
  return !onward || CURSOR_DEAD_END_TYPES.has(onward.type) ? climbed : null;
}

/**
 * The general-purpose replacement for a raw `TextSelection.near(...)`
 * call: resolves to a real `TextSelection` wherever one is genuinely
 * reachable (the common case, unchanged from today), but at a dead-end
 * gap — where `TextSelection.near`'s own fallback degrades to a
 * `NodeSelection` on the adjacent atom instead — resolves to a `GapCursor`
 * there instead. A `NodeSelection` on an atom this app has no rendering
 * support for isn't a meaningfully better outcome than the gap cursor a
 * second arrow-key press would produce anyway, and skipping straight to
 * it means every dead-end gap is reachable (and immediately typable) in
 * exactly one keypress, not two.
 */
export function selectionNear(doc: PMNode, pos: number, bias: 1 | -1): Selection {
  const clamped = Math.max(0, Math.min(doc.content.size, pos));
  const $pos = doc.resolve(clamped);
  const near = TextSelection.near($pos, bias);
  if (near instanceof TextSelection) {
    // TextSelection.near can silently give up searching in the requested
    // direction (nothing reachable that way at ANY nesting depth — e.g.
    // arrowing Left out of a table cell that's the very first thing in
    // the document, nothing precedes it at any level) and instead search
    // the OPPOSITE direction, quietly re-landing back where the search
    // started. That shows up as the result moving the "wrong" way
    // relative to bias — a real content position lying in the direction
    // the search actually resolved would never look like this. When it
    // happens, climbToGap finds the dead-end gap the caller actually
    // meant to reach by pressing the key, rather than leaving the caret
    // looking stuck.
    const bounced = bias < 0 ? near.head > clamped : near.head < clamped;
    if (bounced) {
      const climbed = climbToGap(doc, clamped, bias);
      if (climbed !== null) return new GapCursor(doc.resolve(climbed));
    }
    return near;
  }
  return gapAllowed($pos) ? new GapCursor($pos) : near;
}
