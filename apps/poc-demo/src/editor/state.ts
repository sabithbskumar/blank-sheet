import { AllSelection, EditorState, Selection, TextSelection, type Transaction } from "prosemirror-state";
import { history } from "prosemirror-history";
import { Node as PMNode, type Mark, type MarkType, type NodeType } from "prosemirror-model";
import { liftListItem, wrapInList } from "prosemirror-schema-list";
import { HEADING_FONT_SIZES } from "@blank-sheet/doc-core";
import { schema } from "./schema.js";
import { CellSelection } from "./cellSelection.js";
import { climbToDeadEndAdjacency, CURSOR_DEAD_END_TYPES, GapCursor, gapAllowed, selectionNear } from "./gapCursor.js";
import {
  buildEmptyCell,
  computeTableGrid,
  findTableLocationAt,
  placementAt,
  posInCell,
  type GridCellPlacement,
  type TableLocation,
} from "./tableUtil.js";
import {
  footerTextAt as pageSettingsFooterTextAt,
  marginAt as pageSettingsMarginAt,
  orientationAt as pageSettingsOrientationAt,
  pageSizeAt as pageSettingsPageSizeAt,
  type Orientation,
  type PageMargin,
  type PageSizeId,
} from "../pageSettings.js";

export type { TableLocation };
export { findTableLocationAt };

export function createInitialState(paragraphs: string[]): EditorState {
  const doc = schema.node(
    "doc",
    null,
    paragraphs.map((text) => schema.node("paragraph", null, text.length ? [schema.text(text)] : [])),
  );
  return EditorState.create({
    doc,
    selection: TextSelection.create(doc, 1),
    plugins: [history()],
  });
}

/**
 * Reconstructs an EditorState from serialized doc/selection JSON (the shape
 * `Node.toJSON()`/`Selection.toJSON()` produce) — used by the debugging
 * recorder's replay hook (main.ts's `window.__blankSheetLoadDebugState`) to
 * seed the app from a recorder dump's checkpoint.
 */
export function createStateFromJSON(docJSON: unknown, selectionJSON?: unknown): EditorState {
  const doc = PMNode.fromJSON(schema, docJSON);
  const selection = selectionJSON ? Selection.fromJSON(doc, selectionJSON) : TextSelection.create(doc, 1);
  return EditorState.create({ doc, selection, plugins: [history()] });
}

/**
 * Builds an EditorState from an already-constructed array of top-level block
 * nodes — the shape a foreign-format import (docx via mammoth, parsed to
 * HTML then to nodes via clipboard.ts's `parseHtmlToNodes`) produces, as
 * opposed to createInitialState's plain paragraph strings or
 * createStateFromJSON's serialized JSON. An empty array (e.g. a docx with no
 * recognizable text) falls back to a single empty paragraph, same as `doc`'s
 * `"block+"` content model requires everywhere else.
 */
export function createStateFromNodes(nodes: PMNode[]): EditorState {
  const doc = schema.node("doc", null, nodes.length ? nodes : [schema.node("paragraph")]);
  return EditorState.create({
    doc,
    selection: TextSelection.create(doc, 1),
    plugins: [history()],
  });
}

// Editing operations are hand-written directly against `state.tr` rather than
// pulled from prosemirror-commands: with a schema this small (doc/paragraph/
// text only), the generic node-type-aware logic there buys nothing over a
// few direct Transform calls, and it keeps the dependency list minimal.

export function insertText(state: EditorState, text: string): Transaction {
  // Typing calls tr.insertText(text, from, to) directly — a raw positional
  // replace, never through Selection.replace() — so a CellSelection's own
  // (correct) clearing behavior would be bypassed entirely if not handled
  // here explicitly: clear the selected cells first, then type into the
  // caret CellSelection.replace() just left in the anchor cell.
  if (state.selection instanceof CellSelection) {
    const tr = state.tr;
    state.selection.replace(tr);
    return tr.insertText(text, tr.selection.from, tr.selection.to);
  }
  // A GapCursor has no textblock to insert into at all — typing there
  // materializes exactly one fresh paragraph AT the gap's own position
  // first, then inserts the typed text into it. This is the one place a
  // real paragraph node gets created for a dead-end gap; it's created on
  // demand, not kept around unconditionally the way the old
  // ensureParagraphAroundDeadEndBlocks invariant did.
  if (state.selection instanceof GapCursor) {
    const pos = state.selection.head;
    const textStart = pos + 1;
    const tr = state.tr.insert(pos, schema.nodes["paragraph"]!.create());
    tr.insertText(text, textStart, textStart);
    tr.setSelection(TextSelection.create(tr.doc, textStart + text.length));
    return tr;
  }
  // The explicit-position overload (`insertText(text, from, to)`) only
  // re-collapses the selection when ITS OWN post-step selection still looks
  // like a plain caret/range at exactly `from + text.length` — true for an
  // ordinary TextSelection, but AllSelection.map() unconditionally re-wraps
  // to "select the entire new document" no matter what the step did, so
  // typing over a Ctrl+A selection left every following keystroke
  // re-selecting (and overwriting) the whole doc again instead of
  // appending. The no-position overload instead routes through
  // `replaceSelectionWith`/`selectionToInsertionEnd`, which positions the
  // resulting caret via the transaction's own step mapping rather than the
  // selection's `.map()` — correct for every selection type, not just the
  // common TextSelection case the explicit-position path assumed.
  return state.tr.insertText(text);
}

export function deleteBackward(state: EditorState): Transaction | null {
  // A GapCursor's own "delete the adjacent atom" case — the same
  // convention a plain caret right after a leaf sibling already has below,
  // just reachable at a dead-end gap (leading/trailing/between two such
  // nodes) that a plain caret never sits at.
  if (state.selection instanceof GapCursor) {
    const pos = state.selection.head;
    const before = state.selection.$from.nodeBefore;
    if (!before || !CURSOR_DEAD_END_TYPES.has(before.type)) return null;
    const tr = state.tr.delete(pos - before.nodeSize, pos);
    tr.setSelection(selectionNear(tr.doc, tr.mapping.map(pos), -1));
    return tr;
  }
  const { $from, from, to, empty } = state.selection;
  if (!empty) return state.tr.deleteSelection();
  if (from <= 1) return null; // nothing before the start of the document

  // At the very start of a textblock, the previous position is a NODE
  // BOUNDARY, not a character: `tr.delete(from - 1, to)` only removes ONE
  // of the two boundary tokens between this block and its previous sibling
  // (e.g. just `<p2>`, leaving `</p1>` behind), which `Transform.replace`
  // silently rejects as an invalid/unbalanced range — no step is added, so
  // the paragraphs never actually merge, even though the selection below
  // still moves as if they had. `Transform.join` deletes the FULL two-token
  // gap (bypassing the normal fit check, as node-joining requires), so it's
  // used here whenever a same-type previous sibling exists to join into.
  const parentDepth = $from.depth - 1;
  const siblingIndex = $from.index(parentDepth);
  const prevSibling = siblingIndex > 0 ? $from.node(parentDepth).child(siblingIndex - 1) : null;
  if ($from.parentOffset === 0 && prevSibling?.type === $from.parent.type) {
    const tr = state.tr.join(from - 1);
    // The join point (right where the two blocks met) is `from - 2` in the
    // OLD doc — the position immediately before the deleted two-token gap,
    // untouched by the deletion, so it maps 1:1 to the same spot in the new
    // doc and can be resolved directly without going through tr.mapping.
    tr.setSelection(TextSelection.near(tr.doc.resolve(from - 2), -1));
    return tr;
  }

  // A genuinely EMPTY textblock sitting right after a dead-end block
  // (image/table/hr/page_break) — Backspace here should discard the empty
  // blank line itself, not the dead-end block before it (that's a
  // separate, deliberate action, already covered by the GapCursor branch
  // above once the blank line is gone). Scoped to top-level blocks
  // (`parentDepth === 0`) since a nested container like a list_item can
  // require a leading paragraph specifically — this doesn't try to
  // second-guess that.
  if ($from.parent.content.size === 0 && parentDepth === 0 && prevSibling && CURSOR_DEAD_END_TYPES.has(prevSibling.type)) {
    const blockStart = $from.before($from.depth);
    const blockEnd = $from.after($from.depth);
    const tr = state.tr.delete(blockStart, blockEnd);
    tr.setSelection(selectionNear(tr.doc, tr.mapping.map(blockStart), -1));
    return tr;
  }

  // Caret right after a leaf block sibling (horizontal_rule/page_break) —
  // Backspace removes just that node, the same "delete the adjacent atom"
  // convention word processors use, rather than falling into the generic
  // delete below (which would try to merge it into the current textblock —
  // meaningless for a node with no text content).
  if ($from.parentOffset === 0 && prevSibling && prevSibling.isLeaf && !prevSibling.isText) {
    const prevEnd = $from.before($from.depth);
    const prevStart = prevEnd - prevSibling.nodeSize;
    const tr = state.tr.delete(prevStart, prevEnd);
    tr.setSelection(TextSelection.near(tr.doc.resolve(tr.mapping.map(from)), -1));
    return tr;
  }

  const tr = state.tr.delete(from - 1, to);
  // When this delete fully removes an (empty) textblock — the case where
  // Backspace joins an empty second paragraph in a table cell (or list
  // item) back into the one before it — the old cursor position was
  // strictly INSIDE the deleted node, so it no longer resolves to a
  // textblock at all after mapping: it lands at the block-level boundary
  // right after the now-merged-into paragraph. `Transaction`'s default
  // selection mapping resolves an invalid position via `Selection.near`
  // with a FORWARD bias, which happily walks past the end of the current
  // cell/list item into whatever textblock comes next — e.g. the next
  // table cell — teleporting the cursor sideways instead of leaving it at
  // the join point. Explicitly resolving with a backward bias fixes it:
  // `from - 1` is untouched by the deletion (everything at/after it in the
  // OLD doc maps 1:1 in the NEW doc up to that point), so it can be
  // resolved directly without going through tr.mapping.
  tr.setSelection(TextSelection.near(tr.doc.resolve(from - 1), -1));
  return tr;
}

export function deleteForward(state: EditorState): Transaction | null {
  // Mirrors deleteBackward's own GapCursor case above.
  if (state.selection instanceof GapCursor) {
    const pos = state.selection.head;
    const after = state.selection.$from.nodeAfter;
    if (!after || !CURSOR_DEAD_END_TYPES.has(after.type)) return null;
    const tr = state.tr.delete(pos, pos + after.nodeSize);
    tr.setSelection(selectionNear(tr.doc, tr.mapping.map(pos), 1));
    return tr;
  }
  const { $from, from, to, empty } = state.selection;
  if (!empty) return state.tr.deleteSelection();
  if (to >= state.doc.content.size - 1) return null; // nothing after the end of the document

  // Mirrors deleteBackward's fix above: at the very end of a textblock,
  // `tr.delete(from, to + 1)` only removes one of the two boundary tokens
  // to the next sibling, which `Transform.replace` silently rejects — so
  // `tr.join` is needed whenever a same-type next sibling exists to merge.
  const parentDepth = $from.depth - 1;
  const siblingIndex = $from.index(parentDepth);
  const parent = $from.node(parentDepth);
  const nextSibling = siblingIndex < parent.childCount - 1 ? parent.child(siblingIndex + 1) : null;
  if ($from.parentOffset === $from.parent.content.size && nextSibling?.type === $from.parent.type) {
    return state.tr.join(from + 1);
  }

  // Mirrors deleteBackward's own new case above: a genuinely EMPTY
  // textblock sitting right before a dead-end block (image/table/hr/
  // page_break) — Delete here should discard the empty blank line itself,
  // not the dead-end block after it. Without this, an empty paragraph
  // placed before an image had no way to be removed at all: Backspace on
  // it does nothing when it's the doc's first block (nothing before the
  // start of the document), and Delete used to fall straight into the
  // leaf-sibling branch below and delete the image instead.
  if ($from.parent.content.size === 0 && parentDepth === 0 && nextSibling && CURSOR_DEAD_END_TYPES.has(nextSibling.type)) {
    const blockStart = $from.before($from.depth);
    const blockEnd = $from.after($from.depth);
    const tr = state.tr.delete(blockStart, blockEnd);
    tr.setSelection(selectionNear(tr.doc, tr.mapping.map(blockStart), 1));
    return tr;
  }

  // Mirrors deleteBackward's leaf-sibling case above — Delete at the end of
  // a textblock right before a horizontal_rule/page_break removes just that
  // node.
  if ($from.parentOffset === $from.parent.content.size && nextSibling && nextSibling.isLeaf && !nextSibling.isText) {
    const nextStart = $from.after($from.depth);
    const nextEnd = nextStart + nextSibling.nodeSize;
    const tr = state.tr.delete(nextStart, nextEnd);
    tr.setSelection(TextSelection.near(tr.doc.resolve(tr.mapping.map(from)), 1));
    return tr;
  }

  return state.tr.delete(from, to + 1);
}

/**
 * Delete at the very end of a list item's own last child (almost always
 * its leading paragraph — see the childCount check below) merges the NEXT
 * list item into it: the next item's leading paragraph's text is appended
 * onto this one, and any further trailing content it had (e.g. a nested
 * sublist) is kept, now as this item's own trailing content, and the next
 * item itself is removed.
 *
 * `deleteForward`'s plain `tr.delete(from, to+1)` — which works for two
 * plain sibling paragraphs, where the only thing between them is a single
 * close/open boundary — isn't enough here: two sibling list_items add an
 * extra wrapping layer (paragraph-close, list_item-close, list_item-open,
 * paragraph-open), so deleting just one position lands inside that
 * boundary instead of spanning it, and produces no visible change at all —
 * exactly the bug this fixes.
 *
 * Rebuilds the whole list node and replaces it in one transaction, same
 * "simple, direct Transform calls over incremental step surgery"
 * convention as the table row/column mutation commands below.
 *
 * Scope limit, stated not hidden: only fires when the cursor sits at the
 * end of the item's own LAST child. If the item already has trailing block
 * content of its own (e.g. cursor at the end of "Text" in a list item
 * shaped like [paragraph "Text", nested bullet_list]), this doesn't try to
 * pull the sibling item's content in past that nested list — falls through
 * to deleteForward's existing (no-op, unchanged) behavior instead of
 * guessing at a more elaborate merge.
 *
 * Dispatch-optional (the moveToNextCell/liftListItem convention): omitting
 * `dispatch` makes this a pure "is this applicable here" dry-run.
 */
export function mergeNextListItemForward(state: EditorState, dispatch: ((tr: Transaction) => void) | undefined): boolean {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type !== schema.nodes["paragraph"] || $from.parentOffset !== $from.parent.content.size) return false;
  const listItem = $from.node(-1);
  if (!listItem || listItem.type !== schema.nodes["list_item"] || $from.index(-1) !== listItem.childCount - 1) return false;
  const list = $from.node(-2);
  if (!list) return false;
  const itemIndex = $from.index(-2);
  if (itemIndex + 1 >= list.childCount) return false; // no next item to merge from
  const nextItem = list.child(itemIndex + 1);
  const nextFirstChild = nextItem.firstChild;
  if (!nextFirstChild || nextFirstChild.type !== schema.nodes["paragraph"]) return false;

  if (!dispatch) return true;

  const para = $from.parent;
  const mergedPara = para.type.create(para.attrs, para.content.append(nextFirstChild.content), para.marks);
  const remainingNextChildren: PMNode[] = [];
  nextItem.forEach((child, _offset, i) => {
    if (i > 0) remainingNextChildren.push(child);
  });
  const mergedItem = listItem.type.create(listItem.attrs, [mergedPara, ...remainingNextChildren]);

  const listPos = $from.before(-2);
  const items: PMNode[] = [];
  list.forEach((item, _offset, i) => {
    if (i === itemIndex) items.push(mergedItem);
    else if (i !== itemIndex + 1) items.push(item); // itemIndex+1 (nextItem) is dropped — merged into itemIndex above
  });
  const newList = list.type.create(list.attrs, items);
  const tr = state.tr.replaceWith(listPos, listPos + list.nodeSize, newList);
  // $from.pos (the ORIGINAL, pre-edit position) is still exactly correct in
  // the new doc: every item before itemIndex is untouched (same absolute
  // positions), and item1's own paragraph content up to $from.pos is
  // unchanged in mergedPara too — nothing before this position ever
  // shifted, so no tr.mapping is needed, same reasoning deleteBackward's
  // own comment already spells out for its own `from - 1`.
  tr.setSelection(TextSelection.near(tr.doc.resolve($from.pos)));
  dispatch(tr);
  return true;
}

export function splitParagraph(state: EditorState): Transaction {
  const tr = state.tr.deleteSelection();
  return tr.split(tr.selection.from);
}

/**
 * Enter inside a heading produces (heading, unchanged, with the text before
 * the cursor) + (a new plain paragraph, with the text after) — headings
 * don't chain via Enter, the standard editor convention. `split`'s
 * `typesAfter` only overrides the type of the "after" half; the "before"
 * half always keeps the original node's type with no extra step needed.
 */
export function splitHeadingToParagraph(state: EditorState): Transaction {
  const tr = state.tr.deleteSelection();
  return tr.split(tr.selection.from, 1, [{ type: schema.nodes["paragraph"]! }]);
}

export function setSelectionAt(state: EditorState, anchor: number, head: number = anchor): Transaction {
  // A collapsed target (the common case: TOC/find-bar click, moveVertical)
  // routes through selectionNear so landing exactly at a dead-end gap
  // (e.g. Up/Down arrowing to the line right above/below a leading/
  // trailing image) resolves to a GapCursor instead of TextSelection
  // .create's own strict resolution, which has no degrade-gracefully
  // behavior for a position with no textblock. A genuine anchor!==head
  // range selection is out of scope for gap-cursor awareness — it stays
  // on the plain, strict path.
  //
  // gapAllowed is checked directly against `head` FIRST, before handing
  // off to selectionNear's own (necessarily direction-guessing) bias:
  // selectionNear is only ever given a fixed bias of 1 here regardless of
  // which direction the caller actually moved in (moveVertical's own
  // gap-climbing, in particular, already resolves the exact target gap
  // position itself) — passing an already-exact gap position through
  // selectionNear's bias-1 guess can walk it back OFF the gap into
  // adjacent real text instead (bias picks a direction that happens to
  // find text right there), silently losing the gap the caller meant to
  // land on.
  const clampedHead = Math.max(0, Math.min(state.doc.content.size, head));
  const selection =
    anchor === head
      ? gapAllowed(state.doc.resolve(clampedHead))
        ? new GapCursor(state.doc.resolve(clampedHead))
        : selectionNear(state.doc, anchor, 1)
      : TextSelection.create(state.doc, anchor, head);
  return state.tr.setSelection(selection);
}

/**
 * `AllSelection`, not a `TextSelection` from 1 to content.size-1: those
 * positions assume the doc's first/last block is a textblock (a paragraph
 * or heading), which resolves cleanly into inline content. When the first
 * or last top-level block is a structural node instead — a list or a
 * table — position 1 (or content.size-1) lands one level too shallow
 * (inside the list/table's own child slot, not inside any actual text),
 * which is exactly what ProseMirror's own `selectAll` command
 * (prosemirror-commands) uses `AllSelection` to sidestep: it spans the
 * doc's true outer bounds (0, content.size) regardless of what's at the
 * edges, so a later copy/paste over the selection doesn't confuse
 * `Transform.replace`'s slice-fitting into leaving stray auto-inserted
 * content behind.
 */
export function selectAll(state: EditorState): Transaction {
  return state.tr.setSelection(new AllSelection(state.doc));
}

/**
 * The [from, to] range of the textblock (paragraph or heading) containing
 * `pos`. Resolves via `$pos.parent`/`$pos.depth` directly (not a hardcoded
 * depth): a paragraph's depth is 1 at the top level but grows with list
 * nesting, so `$pos.start()`/`end()` — which default to `$pos.depth` —
 * give the right bounds at any depth. `isTextblock` (rather than a specific
 * node-type check) is what makes this work inside a heading too, with no
 * further changes needed if another textblock type is ever added. The
 * depth === 0 / non-textblock guard matters: `hitTestPoint` (editor/
 * hitTest.ts) has pre-existing `return 0` fallbacks for cases that are
 * unreachable in normal operation but real, and position 0 resolves to
 * depth 0 with no textblock parent at all — without this guard a stray
 * triple-click could crash instead of degrading to a harmless collapsed
 * selection (matching how the existing single-click path already always
 * resolves safely).
 */
export function paragraphRangeAt(state: EditorState, pos: number): { from: number; to: number } {
  const $pos = state.doc.resolve(pos);
  if ($pos.depth === 0 || !$pos.parent.isTextblock) return { from: pos, to: pos };
  return { from: $pos.start(), to: $pos.end() };
}

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/**
 * The [from, to] range of the word at `pos`, via the browser's built-in
 * Unicode word segmentation (no dependency needed). Clicking exactly on a
 * whitespace/punctuation segment selects that segment literally rather
 * than snapping to the nearest word — a deliberate simplification, not a
 * bug, consistent with this being a single discrete click-to-select rather
 * than full word-aware click-and-drag.
 */
export function wordRangeAt(state: EditorState, pos: number): { from: number; to: number } {
  const $pos = state.doc.resolve(pos);
  if ($pos.depth === 0 || !$pos.parent.isTextblock) return { from: pos, to: pos };
  const paraStart = $pos.start();
  const paraEnd = $pos.end();
  const text = state.doc.textBetween(paraStart, paraEnd, "\n");
  if (text.length === 0) return { from: pos, to: pos };
  // Clamped so clicking on/after the last character (a completely normal
  // spot — it's where hitTestPoint lands for any click past the last
  // glyph) still resolves onto the last word instead of landing one past
  // the final segment's range and silently collapsing to a caret.
  const offset = Math.min(pos - paraStart, text.length - 1);
  for (const seg of wordSegmenter.segment(text)) {
    if (offset >= seg.index && offset < seg.index + seg.segment.length) {
      return { from: paraStart + seg.index, to: paraStart + seg.index + seg.segment.length };
    }
  }
  return { from: pos, to: pos }; // unreachable given the clamp above; keeps the function total
}

/** Whether `mark` is active at the current selection/cursor — for toolbar button state. */
export function isMarkActive(state: EditorState, mark: MarkType): boolean {
  const { from, to, empty } = state.selection;
  if (empty) {
    return !!mark.isInSet(state.storedMarks || state.selection.$from.marks());
  }
  return state.doc.rangeHasMark(from, to, mark);
}

/**
 * Empty selection: toggle stored marks, which affects the next typed
 * character (standard "click Bold, then type" behavior) — `Transaction.
 * insertText` already resolves storedMarks on its own, so no other wiring
 * is needed for that case. Non-empty selection: add/remove the mark across
 * the whole range based on whether it's already active anywhere in it.
 */
export function toggleMark(state: EditorState, mark: MarkType): Transaction {
  // addMark/removeMark(from, to, ...) uses the selection's flat anchor-head
  // span, which for a CellSelection is not the same set of positions as the
  // actual rectangle whenever anchor/head are diagonal corners — applying a
  // mark there would silently touch unselected cells. No-op instead; not
  // extending mark commands to understand a CellSelection is an explicit,
  // stated scope limit (see the table-selection plan).
  if (state.selection instanceof CellSelection) return state.tr;
  const { from, to, empty } = state.selection;
  if (empty) {
    const active = isMarkActive(state, mark);
    return active ? state.tr.removeStoredMark(mark) : state.tr.addStoredMark(mark.create());
  }
  const active = state.doc.rangeHasMark(from, to, mark);
  const tr = state.tr;
  if (active) tr.removeMark(from, to, mark);
  else tr.addMark(from, to, mark.create());
  return tr;
}

/**
 * Sets font size on the selection — always *sets* (never toggles off), same
 * "direct set" semantics as `setLineHeight`, not `toggleMark`'s on/off.
 * Default mark exclusion (a mark type excludes other marks of its own name)
 * makes `addMark`/`addStoredMark` automatically replace an old `fontSize`
 * mark with this new one in range — no manual removal step needed, same as
 * how `link` marks behave in a standard ProseMirror rich-text setup.
 */
export function setFontSize(state: EditorState, dispatch: (tr: Transaction) => void, size: number): void {
  if (state.selection instanceof CellSelection) return; // see toggleMark's own comment on this guard
  const mark = schema.marks["fontSize"]!.create({ size });
  const { from, to, empty } = state.selection;
  dispatch(empty ? state.tr.addStoredMark(mark) : state.tr.addMark(from, to, mark));
}

/**
 * Sets text color on the selection — always *sets* (never toggles off),
 * same "direct set" semantics as `setFontSize`. Default mark exclusion
 * (a mark type excludes other marks of its own name) replaces an old
 * `color` mark with this new one in range automatically, mirroring
 * `setFontSize`.
 */
export function setColor(state: EditorState, dispatch: (tr: Transaction) => void, hex: string): void {
  if (state.selection instanceof CellSelection) return; // see toggleMark's own comment on this guard
  const mark = schema.marks["color"]!.create({ color: hex });
  const { from, to, empty } = state.selection;
  dispatch(empty ? state.tr.addStoredMark(mark) : state.tr.addMark(from, to, mark));
}

/**
 * The effective text color at the selection, as a hex string — for toolbar
 * control state, mirrors `fontSizeAt` exactly (including the `bodyColorHex`
 * parameter for the same reason: the "no explicit mark" default lives in
 * the app's TypographyStyle, not in this schema-only module).
 */
export function colorAt(state: EditorState, bodyColorHex: string): string | "mixed" {
  const effectiveColor = (marks: readonly Mark[]): string => {
    const mark = schema.marks["color"]!.isInSet(marks);
    return mark ? (mark.attrs["color"] as string) : bodyColorHex;
  };
  const { $from, from, to, empty } = state.selection;
  if (empty) return effectiveColor(state.storedMarks || $from.marks());

  let result: string | "mixed" | null = null; // null = nothing seen yet
  state.doc.nodesBetween(from, to, (node) => {
    if (!node.isText) return;
    const color = effectiveColor(node.marks);
    if (result === null) result = color;
    else if (result !== color) result = "mixed";
  });
  return result ?? effectiveColor($from.marks());
}

/**
 * The effective font size at the selection — for toolbar control state,
 * mirrors `lineHeightAt`. Shows the block's NATURAL rendered size (body
 * default, or the heading-level default) when no explicit `fontSize` mark
 * is present, not blank — a real font-size box always reflects the actual
 * current size, and only goes blank ("mixed") when the selection genuinely
 * spans differing rendered sizes, whether from mixed explicit marks or a
 * selection spanning both a heading and body text.
 */
export function fontSizeAt(state: EditorState, bodyFontSizePt: number): number | "mixed" {
  const effectiveSize = (marks: readonly Mark[], parent: PMNode): number => {
    const mark = schema.marks["fontSize"]!.isInSet(marks);
    if (mark) return mark.attrs["size"] as number;
    const level = parent.type === schema.nodes["heading"] ? (parent.attrs["level"] as number) : 0;
    return level > 0 ? (HEADING_FONT_SIZES[level] ?? bodyFontSizePt) : bodyFontSizePt;
  };
  const { $from, from, to, empty } = state.selection;
  if (empty) return effectiveSize(state.storedMarks || $from.marks(), $from.parent);

  let result: number | "mixed" | null = null; // null = nothing seen yet
  state.doc.nodesBetween(from, to, (node, _pos, parent) => {
    if (!node.isText || !parent) return;
    const size = effectiveSize(node.marks, parent);
    if (result === null) result = size;
    else if (result !== size) result = "mixed";
  });
  // An empty-text range (e.g. the whole selection sits inside an empty
  // paragraph) never visits the callback above — falls back to that
  // block's own natural size via the same formula, read off $from.
  return result ?? effectiveSize($from.marks(), $from.parent);
}

/**
 * Sets the font family on the selection — always *sets* (never toggles
 * off), same "direct set" semantics as `setFontSize`/`setColor`. `family`
 * is one of fixture.ts's FontOption ids, not a raw font-family string — see
 * the schema's own `fontFamily` mark comment for why.
 */
export function setFontFamily(state: EditorState, dispatch: (tr: Transaction) => void, family: string): void {
  if (state.selection instanceof CellSelection) return; // see toggleMark's own comment on this guard
  const mark = schema.marks["fontFamily"]!.create({ family });
  const { from, to, empty } = state.selection;
  dispatch(empty ? state.tr.addStoredMark(mark) : state.tr.addMark(from, to, mark));
}

/**
 * The effective font family at the selection, as a FontOption id — for
 * toolbar control state, mirrors `colorAt` exactly (including the
 * `bodyFamilyId` parameter for the same reason: the "no explicit mark"
 * default lives in the app's own font configuration, not in this
 * schema-only module).
 */
export function fontFamilyAt(state: EditorState, bodyFamilyId: string): string | "mixed" {
  const effectiveFamily = (marks: readonly Mark[]): string => {
    const mark = schema.marks["fontFamily"]!.isInSet(marks);
    return mark ? (mark.attrs["family"] as string) : bodyFamilyId;
  };
  const { $from, from, to, empty } = state.selection;
  if (empty) return effectiveFamily(state.storedMarks || $from.marks());

  let result: string | "mixed" | null = null; // null = nothing seen yet
  state.doc.nodesBetween(from, to, (node) => {
    if (!node.isText) return;
    const family = effectiveFamily(node.marks);
    if (result === null) result = family;
    else if (result !== family) result = "mixed";
  });
  return result ?? effectiveFamily($from.marks());
}

/**
 * Whether the selection is currently inside `listType` at any ancestor
 * depth — for toolbar button state, mirroring `isMarkActive`'s pattern.
 */
export function isListActive(state: EditorState, listType: NodeType): boolean {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type === listType) return true;
  }
  return false;
}

/**
 * Toggle behavior for the list toolbar buttons, mirroring `toggleMark`:
 * already inside `listType` → lift back out to plain paragraphs; not
 * inside it → wrap the selection in a new list. Both `wrapInList`/
 * `liftListItem` (prosemirror-schema-list) are dispatch-optional Commands
 * — called here with `dispatch` always provided, so they apply
 * immediately and their boolean return (whether it was applicable) is the
 * only thing not surfaced, matching how undo/redo are already dispatched
 * unconditionally elsewhere in input.ts.
 */
export function toggleList(
  state: EditorState,
  dispatch: (tr: Transaction) => void,
  listType: NodeType,
  itemType: NodeType,
): void {
  if (isListActive(state, listType)) {
    liftListItem(itemType)(state, dispatch);
  } else {
    wrapInList(listType)(state, dispatch);
  }
}

/**
 * The heading level at the selection's anchor (0 = not a heading) — for
 * toolbar button state. A direct-parent check, unlike `isListActive`'s
 * ancestor walk: a heading is always the immediate textblock parent, never
 * nested inside anything but `doc`.
 */
export function headingLevelAt(state: EditorState): number {
  const { $from } = state.selection;
  return $from.parent.type === schema.nodes["heading"] ? ($from.parent.attrs["level"] as number) : 0;
}

/**
 * Toggle behavior for the H1..H6 toolbar buttons, mirroring `toggleList`:
 * already at `level` → convert back to a plain paragraph; anything else
 * (a plain paragraph, or a heading at a DIFFERENT level) → convert directly
 * to `level`. `setBlockType` converts every textblock touching the
 * selection independently based on its own current type/attrs, so
 * switching between levels or converting a multi-block selection falls out
 * for free with no special-casing. If the selection spans into a list, its
 * items' leading paragraphs are visited too but fail list_item's content
 * check for `heading` (which requires the literal `paragraph` type there)
 * and are silently skipped — verified safe, not a crash risk.
 */
export function toggleHeading(state: EditorState, dispatch: (tr: Transaction) => void, level: number): void {
  const { from, to } = state.selection;
  if (headingLevelAt(state) === level) {
    dispatch(state.tr.setBlockType(from, to, schema.nodes["paragraph"]!));
  } else {
    dispatch(state.tr.setBlockType(from, to, schema.nodes["heading"]!, { level }));
  }
}

/** The line-height multiplier at the selection's anchor (1 = default/single) — for toolbar control state, mirrors headingLevelAt. */
export function lineHeightAt(state: EditorState): number {
  const { $from } = state.selection;
  return ($from.parent.attrs["lineHeight"] as number | undefined) ?? 1;
}

/**
 * Sets lineHeight on every textblock touching [from, to] — always sets
 * directly (no toggle-back-to-default), matching a spacing dropdown rather
 * than toggleHeading/toggleMark's toggle semantics. Verified against the
 * real prosemirror-transform source: AttrStep.getMap() returns
 * StepMap.empty and apply() only swaps the node in place — content/marks/
 * size unchanged, so it never shifts any position. Positions collected
 * from the pre-transaction state.doc stay valid across every
 * setNodeAttribute call in the same walk, no remapping needed between them.
 */
export function setLineHeight(state: EditorState, dispatch: (tr: Transaction) => void, multiplier: number): void {
  const { from, to } = state.selection;
  const tr = state.tr;
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.isTextblock) tr.setNodeAttribute(pos, "lineHeight", multiplier);
  });
  dispatch(tr);
}

export type AlignValue = "left" | "center" | "right" | "justify";

/** The text alignment at the selection's anchor — for toolbar button state, mirrors headingLevelAt. */
export function alignAt(state: EditorState): AlignValue {
  const { $from } = state.selection;
  return ($from.parent.attrs["align"] as AlignValue | undefined) ?? "left";
}

/**
 * Sets align on every textblock touching [from, to] — always a direct set,
 * never a toggle: unlike heading (where re-clicking the active level has a
 * meaningful "back to plain paragraph" off-state), every paragraph always
 * has SOME alignment, so there's nothing to toggle off to. Same
 * nodesBetween + setNodeAttribute mechanics as setLineHeight.
 */
export function setAlign(state: EditorState, dispatch: (tr: Transaction) => void, align: AlignValue): void {
  const { from, to } = state.selection;
  const tr = state.tr;
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.isTextblock) tr.setNodeAttribute(pos, "align", align);
  });
  dispatch(tr);
}

// --- Ruler: paragraph indent + tab stops ------------------------------------
// Plain node attrs (like align/lineHeight above), driven by the ruler's
// draggable markers instead of a toolbar click — same nodesBetween +
// setNodeAttribute mechanics, so undo/redo and the debug JSON round-trip
// work for free.

export interface IndentValue {
  left: number;
  firstLine: number;
  right: number;
}

/** The indent at the selection's anchor — for the ruler's marker positions, mirrors alignAt. */
export function indentAt(state: EditorState): IndentValue {
  const { $from } = state.selection;
  return {
    left: ($from.parent.attrs["indentLeft"] as number | undefined) ?? 0,
    firstLine: ($from.parent.attrs["indentFirstLine"] as number | undefined) ?? 0,
    right: ($from.parent.attrs["indentRight"] as number | undefined) ?? 0,
  };
}

/** Sets all three indent values on every textblock touching [from, to] — always a direct set, same rationale as setAlign (every paragraph always has SOME indent, even if 0). */
export function setIndent(state: EditorState, dispatch: (tr: Transaction) => void, indent: IndentValue): void {
  const { from, to } = state.selection;
  const tr = state.tr;
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return;
    tr.setNodeAttribute(pos, "indentLeft", indent.left);
    tr.setNodeAttribute(pos, "indentFirstLine", indent.firstLine);
    tr.setNodeAttribute(pos, "indentRight", indent.right);
  });
  dispatch(tr);
}

/** Tab stops at the selection's anchor, points from the page's own left edge (see schema.ts's tabStops attr comment) — for the ruler's flag markers. */
export function tabStopsAt(state: EditorState): number[] {
  const { $from } = state.selection;
  return ($from.parent.attrs["tabStops"] as number[] | undefined) ?? [];
}

/** Sets tab stops on every textblock touching [from, to] — the ruler passes a full sorted array; add/remove are just array ops on the caller's side before calling this. */
export function setTabStops(state: EditorState, dispatch: (tr: Transaction) => void, tabStops: number[]): void {
  const { from, to } = state.selection;
  const tr = state.tr;
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.isTextblock) tr.setNodeAttribute(pos, "tabStops", tabStops);
  });
  dispatch(tr);
}

/**
 * Counts list_item ancestors of the selection's anchor — the ruler's own
 * zero-point inside a list item is `margin.left + INDENT_PT * listDepthAt`,
 * matching exactly what doc-core's emitParagraph adds for list-nesting
 * depth, so a dragged indent marker lines up with the text it's indenting.
 */
export function listDepthAt(state: EditorState): number {
  const { $from } = state.selection;
  let depth = 0;
  for (let d = $from.depth; d >= 0; d--) {
    if ($from.node(d).type === schema.nodes["list_item"]) depth++;
  }
  return depth;
}

// --- Page settings ----------------------------------------------------------
// Stored on the doc node's own attrs (not app-global state, unlike zoom) so
// they travel with the document through undo/redo and the debug JSON
// round-trip for free. `Transform.setDocAttribute` (not
// `setNodeAttribute(pos, ...)`) is the correct API here since the doc node
// has no addressable content position of its own.

export function pageSizeAt(state: EditorState): PageSizeId {
  return pageSettingsPageSizeAt(state.doc);
}
export function orientationAt(state: EditorState): Orientation {
  return pageSettingsOrientationAt(state.doc);
}
export function marginAt(state: EditorState): PageMargin {
  return pageSettingsMarginAt(state.doc);
}
export function footerTextAt(state: EditorState): string {
  return pageSettingsFooterTextAt(state.doc);
}

export function setPageSize(state: EditorState, dispatch: (tr: Transaction) => void, pageSize: PageSizeId): void {
  dispatch(state.tr.setDocAttribute("pageSize", pageSize));
}
export function setOrientation(state: EditorState, dispatch: (tr: Transaction) => void, orientation: Orientation): void {
  dispatch(state.tr.setDocAttribute("orientation", orientation));
}
export function setMargin(state: EditorState, dispatch: (tr: Transaction) => void, margin: PageMargin): void {
  dispatch(state.tr.setDocAttribute("margin", margin));
}
export function setFooterText(state: EditorState, dispatch: (tr: Transaction) => void, footerText: string): void {
  dispatch(state.tr.setDocAttribute("footerText", footerText));
}

/**
 * Character-wise Left/Right movement. A naive `pos ± 1` can land inside the
 * gap between paragraphs (the node's open/close tokens aren't valid inline
 * positions), so this resolves the raw target and snaps it to the nearest
 * valid text position in the direction of travel via `TextSelection.near` —
 * the standard ProseMirror idiom for this, and what prosemirror-view's own
 * cursor motion relies on internally.
 */
// --- Leaf blocks (horizontal rule / manual page break) ---------------------
// Both are schema-empty (leaf) block nodes with nothing to place a cursor
// inside — inserting one always lands the caret in the textblock right
// after it, splitting the current paragraph there first if the cursor was
// mid-text (the same "insert a block node at a caret" behavior `insertTable`
// already relies on for tables). A fresh empty paragraph is inserted right
// after the new node whenever there isn't already a real textblock there to
// land in — either because it's now the doc's very last child, or because
// the cursor was in an ALREADY-empty paragraph: `replaceSelectionWith`
// doesn't preserve that paragraph as a split-off empty half (there's
// nothing in it to split), it just consumes it outright, so without this
// the caret would otherwise fall through into whatever unrelated content
// used to follow it, silently prepending typed text there instead of
// starting a fresh line.
// Takes a pre-built node (not a NodeType to `.create()` internally) so
// callers that need attrs (image's src/mimeType/widthPt/heightPt) can
// build the node themselves — horizontal_rule/page_break just pass a
// no-attrs `.create()` call at their own call sites instead.
function insertLeafBlock(state: EditorState, dispatch: (tr: Transaction) => void, node: PMNode): void {
  const { $from, empty } = state.selection;
  const wasAtEmptyParagraphCaret = empty && $from.parent.type === schema.nodes["paragraph"] && $from.parent.content.size === 0;
  const tr = state.tr.replaceSelectionWith(node, false);
  let nodePos = -1;
  tr.doc.descendants((n, pos) => {
    if (nodePos !== -1) return false;
    if (n === node) {
      nodePos = pos;
      return false;
    }
    return true;
  });
  if (nodePos !== -1) {
    const afterPos = nodePos + node.nodeSize;
    const nextSibling = tr.doc.nodeAt(afterPos);
    if (wasAtEmptyParagraphCaret && nextSibling?.isTextblock) {
      // Caret was on a deliberately blank line with REAL content already
      // following — without this, the caret would silently fall through
      // into that unrelated existing text instead of staying on its own
      // fresh line (replaceSelectionWith consumed the blank paragraph
      // entirely; it isn't preserved as a split-off empty half). This is
      // orthogonal to the dead-end-gap problem a GapCursor solves below —
      // it's about not merging into unrelated content, not about having
      // nowhere to land at all — so it stays a real inserted paragraph
      // even post-gap-cursor.
      tr.insert(afterPos, schema.nodes["paragraph"]!.create());
      tr.setSelection(TextSelection.near(tr.doc.resolve(afterPos), 1));
    } else {
      // No real textblock follows (including the plain "nothing follows
      // at all" case, e.g. inserting into an empty document) — a GapCursor
      // covers this with no document change, unlike the old unconditional
      // paragraph-insertion this replaces.
      tr.setSelection(selectionNear(tr.doc, afterPos, 1));
    }
  }
  dispatch(tr);
}

export function insertHorizontalRule(state: EditorState, dispatch: (tr: Transaction) => void): void {
  insertLeafBlock(state, dispatch, schema.nodes["horizontal_rule"]!.create());
}

export function insertPageBreak(state: EditorState, dispatch: (tr: Transaction) => void): void {
  insertLeafBlock(state, dispatch, schema.nodes["page_break"]!.create());
}

export interface ImageAttrs {
  src: string;
  mimeType: "image/png" | "image/jpeg";
  widthPt: number;
  heightPt: number;
  naturalWidthPx: number;
  naturalHeightPx: number;
}

export function insertImage(state: EditorState, dispatch: (tr: Transaction) => void, attrs: ImageAttrs): void {
  insertLeafBlock(state, dispatch, schema.nodes["image"]!.create(attrs));
}

// --- Tables ---------------------------------------------------------------
// Row/column add/delete rebuild the whole table node and replace it in one
// transaction, rather than incremental step-based cell surgery — consistent
// with this file's preference for simple, direct Transform calls over
// generic/incremental machinery. Shared table-position helpers live in
// tableUtil.ts (see its own doc comment for why).

/** Whether the selection is inside a table_cell at any ancestor depth — for toolbar button enabled state, mirrors `isListActive`. */
export function isInTable(state: EditorState): boolean {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type === schema.nodes["table_cell"]) return true;
  }
  return false;
}

/** Locates the table/row/cell containing the current selection's anchor — see `findTableLocationAt`. */
function findTableLocation(state: EditorState): TableLocation | null {
  return findTableLocationAt(state.selection.$from);
}

/** Inserts a fresh rows×cols table at the cursor, replacing the current selection. Every cell starts as one empty paragraph. */
export function insertTable(state: EditorState, dispatch: (tr: Transaction) => void, rows = 3, cols = 3): void {
  const rowNodes: PMNode[] = [];
  for (let r = 0; r < rows; r++) {
    const cells: PMNode[] = [];
    for (let c = 0; c < cols; c++) cells.push(buildEmptyCell());
    rowNodes.push(schema.nodes["table_row"]!.create(null, cells));
  }
  const table = schema.nodes["table"]!.create(null, rowNodes);

  // `table_cell`'s content is "paragraph+" and it's `defining: true`, so a
  // table can never nest inside another table's cell — `replaceSelectionWith`
  // below would find no valid slot for it there and silently drop the whole
  // insert (no step added, no error). Detect that case directly and insert
  // the new table as a sibling right after the enclosing one instead, the
  // same place a real editor would put it.
  const enclosing = findTableLocation(state);
  if (enclosing) {
    const insertPos = enclosing.tablePos + enclosing.table.nodeSize;
    const tr = state.tr.insert(insertPos, table);
    tr.setSelection(TextSelection.near(tr.doc.resolve(posInCell(insertPos, table, 0, 0))));
    dispatch(tr);
    return;
  }

  // inheritMarks: false — a table isn't inline content and doesn't allow
  // marks (no `marks` spec given for a non-inline node defaults to none),
  // so there's nothing meaningful to inherit from the cursor's stored marks.
  const tr = state.tr.replaceSelectionWith(table, false);
  // Like the row/column mutation commands below, ProseMirror's default
  // selection mapping doesn't land inside a just-inserted block node — here
  // it leaves the cursor wherever "near" the old (now-replaced) selection
  // resolves, typically right after the table rather than inside its first
  // cell. `replaceSelectionWith` can also expand the replaced range to the
  // nearest valid block boundary (see its own doc comment), so the table's
  // resulting position can't be assumed from the old selection's offset —
  // found instead via reference equality against the exact node we just
  // built and inserted.
  let tablePos = -1;
  tr.doc.descendants((node, pos) => {
    if (tablePos !== -1) return false;
    if (node === table) {
      tablePos = pos;
      return false;
    }
    return true;
  });
  if (tablePos !== -1) tr.setSelection(TextSelection.near(tr.doc.resolve(posInCell(tablePos, table, 0, 0))));
  dispatch(tr);
}

/**
 * Adds a fresh row of empty cells below the current one. Not span-aware: a
 * rowspan cell whose span happens to cross the insertion point keeps its
 * ORIGINAL rowspan number, which now reaches one row further down than it
 * visually did before — a stated scope limit (real word processors instead
 * grow the span to swallow the new row), rare enough in practice (it
 * requires a merge AND then adding a row inside that exact span) not to be
 * worth the extra bookkeeping here.
 */
export function addRowAfter(state: EditorState, dispatch: (tr: Transaction) => void): boolean {
  const loc = findTableLocation(state);
  if (!loc) return false;
  const colCount = computeTableGrid(loc.table).colCount;
  const cells: PMNode[] = [];
  for (let c = 0; c < colCount; c++) cells.push(buildEmptyCell());
  const rows: PMNode[] = [];
  loc.table.forEach((row, _offset, i) => {
    rows.push(row);
    if (i === loc.rowIndex) rows.push(schema.nodes["table_row"]!.create(null, cells));
  });
  const newTable = schema.nodes["table"]!.create(loc.table.attrs, rows);
  const tr = state.tr.replaceWith(loc.tablePos, loc.tablePos + loc.table.nodeSize, newTable);
  // Re-anchor in the SAME cell (its own row/col index is unchanged — the
  // new row was inserted after it).
  tr.setSelection(TextSelection.near(tr.doc.resolve(posInCell(loc.tablePos, newTable, loc.rowIndex, loc.colIndex))));
  dispatch(tr);
  return true;
}

/**
 * Adds a fresh empty cell to every row, right after whichever of that row's
 * own real cells covers the current grid column (its own child-array
 * position may differ from the literal grid column once an earlier cell in
 * the row has colspan > 1 — see `computeTableGrid`). A row with no real
 * cell reaching that column at all (fully covered by a rowspan from
 * above) falls back to appending at its own end — defensive, not expected
 * for a well-formed table.
 */
export function addColumnAfter(state: EditorState, dispatch: (tr: Transaction) => void): boolean {
  const loc = findTableLocation(state);
  if (!loc) return false;
  const grid = computeTableGrid(loc.table);
  const rows: PMNode[] = [];
  loc.table.forEach((row, _offset, rowIndex) => {
    const placements = grid.rows[rowIndex] ?? [];
    const cells: PMNode[] = [];
    let inserted = false;
    row.forEach((cell, _offset2, childIdx) => {
      cells.push(cell);
      const p = placements[childIdx];
      if (p && loc.colIndex >= p.col && loc.colIndex < p.col + p.colspan) {
        cells.push(buildEmptyCell());
        inserted = true;
      }
    });
    if (!inserted) cells.push(buildEmptyCell());
    rows.push(schema.nodes["table_row"]!.create(row.attrs, cells));
  });
  // If the table has never been resized, colWidths stays null — layout.ts's
  // equal-split fallback picks up the new column count for free. If it HAS
  // been resized, keep it in sync: the new column starts out the same
  // width as the one it's inserted after, so it doesn't spawn at some
  // arbitrary/zero width.
  const existingColWidths = loc.table.attrs["colWidths"] as number[] | null;
  const colWidths = existingColWidths
    ? [...existingColWidths.slice(0, loc.colIndex + 1), existingColWidths[loc.colIndex]!, ...existingColWidths.slice(loc.colIndex + 1)]
    : null;
  const newTable = schema.nodes["table"]!.create({ ...loc.table.attrs, colWidths }, rows);
  const tr = state.tr.replaceWith(loc.tablePos, loc.tablePos + loc.table.nodeSize, newTable);
  tr.setSelection(TextSelection.near(tr.doc.resolve(posInCell(loc.tablePos, newTable, loc.rowIndex, loc.colIndex))));
  dispatch(tr);
  return true;
}

export function deleteTable(state: EditorState, dispatch: (tr: Transaction) => void): boolean {
  const loc = findTableLocation(state);
  if (!loc) return false;
  dispatch(state.tr.delete(loc.tablePos, loc.tablePos + loc.table.nodeSize));
  return true;
}

/**
 * Deletes the table entirely if it's down to its last row. Span-aware: a
 * cell whose rowspan merely crosses OVER the deleted row (started earlier,
 * ends later) has its rowspan reduced by 1 in place; a cell whose own node
 * actually LIVES in the deleted row but reaches further down is relocated
 * into the row right after it (also with rowspan - 1), spliced in at its
 * correct grid column, so a merge spanning the deleted row survives it
 * instead of silently losing whichever rows were below the deletion point.
 */
export function deleteRow(state: EditorState, dispatch: (tr: Transaction) => void): boolean {
  const loc = findTableLocation(state);
  if (!loc) return false;
  if (loc.table.childCount <= 1) return deleteTable(state, dispatch);
  const grid = computeTableGrid(loc.table);
  const deletedIndex = loc.rowIndex;

  const relocated: { col: number; cell: PMNode }[] = (grid.rows[deletedIndex] ?? [])
    .filter((p) => p.rowspan > 1)
    .map((p) => ({ col: p.col, cell: p.cell.type.create({ ...p.cell.attrs, rowspan: p.rowspan - 1 }, p.cell.content, p.cell.marks) }))
    .sort((a, b) => a.col - b.col);

  const rows: PMNode[] = [];
  loc.table.forEach((row, _offset, rowIndex) => {
    if (rowIndex === deletedIndex) return;
    const ownedHere = grid.rows[rowIndex] ?? [];
    const cells: PMNode[] = [];
    row.forEach((cell) => {
      const p = ownedHere.find((pp) => pp.cell === cell);
      const crossesDeleted = !!p && p.row < deletedIndex && p.row + p.rowspan - 1 >= deletedIndex;
      cells.push(crossesDeleted ? cell.type.create({ ...cell.attrs, rowspan: p!.rowspan - 1 }, cell.content, cell.marks) : cell);
    });
    if (rowIndex === deletedIndex + 1) {
      let offset = 0;
      for (const { col, cell } of relocated) {
        let insertAt = cells.length;
        for (let i = 0; i < ownedHere.length; i++) {
          if (ownedHere[i]!.col > col) {
            insertAt = i;
            break;
          }
        }
        cells.splice(insertAt + offset, 0, cell);
        offset++;
      }
    }
    rows.push(schema.nodes["table_row"]!.create(row.attrs, cells));
  });
  const newTable = schema.nodes["table"]!.create(loc.table.attrs, rows);
  const tr = state.tr.replaceWith(loc.tablePos, loc.tablePos + loc.table.nodeSize, newTable);
  // The deleted row's own index no longer exists — land in whichever row
  // now occupies that slot, or the new last row if it was the last one.
  const targetRow = Math.min(loc.rowIndex, newTable.childCount - 1);
  tr.setSelection(TextSelection.near(tr.doc.resolve(posInCell(loc.tablePos, newTable, targetRow, loc.colIndex))));
  dispatch(tr);
  return true;
}

/**
 * Deletes the table entirely if it's down to its last column. Span-aware: a
 * cell whose colspan merely crosses over the deleted column has its
 * colspan reduced by 1 in place (matching real word processors — deleting
 * one column of a merged cell shrinks it rather than deleting the whole
 * merge); a cell that IS the deleted column (colspan 1) is dropped, same as
 * the pre-merge behavior.
 */
export function deleteColumn(state: EditorState, dispatch: (tr: Transaction) => void): boolean {
  const loc = findTableLocation(state);
  if (!loc) return false;
  const grid = computeTableGrid(loc.table);
  const colCount = grid.colCount;
  if (colCount <= 1) return deleteTable(state, dispatch);
  const rows: PMNode[] = [];
  loc.table.forEach((row, _offset, rowIndex) => {
    const owning = placementAt(grid, rowIndex, loc.colIndex);
    if (!owning || owning.row !== rowIndex) {
      rows.push(row); // nothing owned by THIS row at that column — leave it untouched
      return;
    }
    const cells: PMNode[] = [];
    row.forEach((cell) => {
      if (cell !== owning.cell) {
        cells.push(cell);
      } else if (owning.colspan > 1) {
        cells.push(cell.type.create({ ...cell.attrs, colspan: owning.colspan - 1 }, cell.content, cell.marks));
      } // colspan === 1: this cell IS the deleted column — omitted entirely
    });
    rows.push(schema.nodes["table_row"]!.create(row.attrs, cells));
  });
  // See addColumnAfter — keep colWidths in sync (or leave it null) the same way.
  const existingColWidths = loc.table.attrs["colWidths"] as number[] | null;
  const colWidths = existingColWidths ? existingColWidths.filter((_, i) => i !== loc.colIndex) : null;
  const newTable = schema.nodes["table"]!.create({ ...loc.table.attrs, colWidths }, rows);
  const tr = state.tr.replaceWith(loc.tablePos, loc.tablePos + loc.table.nodeSize, newTable);
  const targetCol = Math.min(loc.colIndex, colCount - 2);
  tr.setSelection(TextSelection.near(tr.doc.resolve(posInCell(loc.tablePos, newTable, loc.rowIndex, targetCol))));
  dispatch(tr);
  return true;
}

/**
 * Merges every cell inside the current CellSelection's rectangle into one,
 * keeping each cell's own paragraphs (in reading order) as the merged
 * cell's content. Dispatch-optional (the moveToNextCell/liftListItem
 * convention) so the context-menu/toolbar can dry-run "would this do
 * anything" to decide whether to enable its own button. Refuses (returns
 * false without dispatching) when the rectangle is just one cell, or when
 * ANY cell it touches is already merged (colspan/rowspan > 1) — merging
 * across an existing merge is a stated scope limit, since the resulting
 * rectangle would need to grow to stay well-formed (what real word
 * processors do automatically) rather than just union the two.
 */
export function mergeCells(state: EditorState, dispatch: ((tr: Transaction) => void) | undefined): boolean {
  const { selection } = state;
  if (!(selection instanceof CellSelection)) return false;
  const { tablePos, minRow, maxRow, minCol, maxCol } = selection;
  if (minRow === maxRow && minCol === maxCol) return false;
  const table = state.doc.nodeAt(tablePos);
  if (!table || table.type !== schema.nodes["table"]) return false;
  const grid = computeTableGrid(table);

  const cellsToMerge: GridCellPlacement[] = [];
  for (const placements of grid.rows) {
    for (const p of placements) {
      const intersects = p.row <= maxRow && p.row + p.rowspan - 1 >= minRow && p.col <= maxCol && p.col + p.colspan - 1 >= minCol;
      if (!intersects) continue;
      if (p.colspan !== 1 || p.rowspan !== 1) return false;
      cellsToMerge.push(p);
    }
  }
  if (cellsToMerge.length < 2) return false;
  if (!dispatch) return true;

  cellsToMerge.sort((a, b) => a.row - b.row || a.col - b.col);
  const mergedContent: PMNode[] = [];
  for (const p of cellsToMerge) p.cell.forEach((para) => mergedContent.push(para));
  const anchor = cellsToMerge.find((p) => p.row === minRow && p.col === minCol)!;
  const mergedCell = anchor.cell.type.create({ ...anchor.cell.attrs, colspan: maxCol - minCol + 1, rowspan: maxRow - minRow + 1 }, mergedContent);

  const rows: PMNode[] = [];
  grid.rows.forEach((placements, rowIndex) => {
    const cells: PMNode[] = [];
    for (const p of placements) {
      if (p === anchor) cells.push(mergedCell);
      else if (!cellsToMerge.includes(p)) cells.push(p.cell);
      // else: absorbed into the merged cell, dropped.
    }
    rows.push(schema.nodes["table_row"]!.create(table.child(rowIndex).attrs, cells));
  });
  const newTable = schema.nodes["table"]!.create(table.attrs, rows);
  const tr = state.tr.replaceWith(tablePos, tablePos + table.nodeSize, newTable);
  tr.setSelection(TextSelection.near(tr.doc.resolve(posInCell(tablePos, newTable, minRow, minCol))));
  dispatch(tr);
  return true;
}

/**
 * Splits the cell at the current selection back into 1x1 cells covering
 * its original span — all of its content stays in the top-left (original)
 * cell, every other freed grid slot gets a fresh empty cell (the standard
 * "don't try to guess how to redistribute content" convention, matching
 * Word's own default). Dispatch-optional, mirrors `mergeCells`.
 */
export function splitCell(state: EditorState, dispatch: ((tr: Transaction) => void) | undefined): boolean {
  if (state.selection instanceof CellSelection) return false; // targets a single cell, not a rectangle
  const loc = findTableLocation(state);
  if (!loc) return false;
  const colspan = loc.cell.attrs["colspan"] as number;
  const rowspan = loc.cell.attrs["rowspan"] as number;
  if (colspan === 1 && rowspan === 1) return false;
  if (!dispatch) return true;

  const grid = computeTableGrid(loc.table);
  const shrunkCell = loc.cell.type.create({ ...loc.cell.attrs, colspan: 1, rowspan: 1 }, loc.cell.content, loc.cell.marks);

  const rows: PMNode[] = [];
  loc.table.forEach((row, _offset, rowIndex) => {
    const inSpan = rowIndex >= loc.rowIndex && rowIndex < loc.rowIndex + rowspan;
    const isOwnRow = rowIndex === loc.rowIndex;
    const cells: PMNode[] = [];
    row.forEach((cell) => {
      if (cell !== loc.cell) {
        cells.push(cell);
        return;
      }
      cells.push(shrunkCell);
      for (let i = 1; i < colspan; i++) cells.push(buildEmptyCell());
    });
    if (inSpan && !isOwnRow) {
      // A row previously covered by this cell's rowspan, with no node of
      // its own there — splice `colspan` fresh empty cells in at the right
      // grid position (right before whichever real cell in this row starts
      // at a later column, or at the end if none do).
      const placements = grid.rows[rowIndex] ?? [];
      let insertAt = cells.length;
      for (let i = 0; i < placements.length; i++) {
        if (placements[i]!.col > loc.colIndex) {
          insertAt = i;
          break;
        }
      }
      cells.splice(insertAt, 0, ...Array.from({ length: colspan }, () => buildEmptyCell()));
    }
    rows.push(schema.nodes["table_row"]!.create(row.attrs, cells));
  });
  const newTable = schema.nodes["table"]!.create(loc.table.attrs, rows);
  const tr = state.tr.replaceWith(loc.tablePos, loc.tablePos + loc.table.nodeSize, newTable);
  tr.setSelection(TextSelection.near(tr.doc.resolve(posInCell(loc.tablePos, newTable, loc.rowIndex, loc.colIndex))));
  dispatch(tr);
  return true;
}

/**
 * Sets a table's per-column widths (see the `colWidths` schema attr) —
 * used by the column-resize drag in main.ts. Takes an explicit `tablePos`
 * rather than reading it off the current selection, since a resize drag
 * isn't necessarily preceded by clicking into a cell. Only re-anchors the
 * selection (via the same `posInCell` idiom every other table-mutating
 * command uses) when the CURRENT selection was actually inside this table —
 * otherwise leaves it untouched, since an unrelated selection elsewhere in
 * the doc is unaffected by this table's own node being rebuilt.
 */
export function setColumnWidths(state: EditorState, dispatch: (tr: Transaction) => void, tablePos: number, colWidths: number[]): void {
  const table = state.doc.nodeAt(tablePos);
  if (!table || table.type !== schema.nodes["table"]) return;
  const newTable = table.type.create({ ...table.attrs, colWidths }, table.content);
  const tr = state.tr.replaceWith(tablePos, tablePos + table.nodeSize, newTable);
  const loc = findTableLocation(state);
  if (loc && loc.tablePos === tablePos) {
    tr.setSelection(TextSelection.near(tr.doc.resolve(posInCell(tablePos, newTable, loc.rowIndex, loc.colIndex))));
  }
  dispatch(tr);
}

/**
 * Sets the selection to a rectangular block of cells — used by main.ts's
 * mouse drag once the anchor and current point resolve to two different
 * cells of the same table. Takes explicit row/col indices rather than
 * reading off the current selection, mirroring `setColumnWidths`'s shape
 * (a drag isn't necessarily preceded by clicking into a cell).
 */
export function setCellSelection(
  state: EditorState,
  dispatch: (tr: Transaction) => void,
  tablePos: number,
  anchorRow: number,
  anchorCol: number,
  headRow: number,
  headCol: number,
): void {
  dispatch(state.tr.setSelection(CellSelection.create(state.doc, tablePos, anchorRow, anchorCol, headRow, headCol)));
}

/** { rows, cols } of the table at the selection, or null outside a table — toolbar-state reader, mirrors `headingLevelAt`. */
export function tableSizeAt(state: EditorState): { rows: number; cols: number } | null {
  const loc = findTableLocation(state);
  if (!loc) return null;
  return { rows: loc.table.childCount, cols: computeTableGrid(loc.table).colCount };
}

/**
 * Moves the selection to the next/previous cell in row-major order — Tab
 * inside a table. Walks the table's real cells (via `computeTableGrid`,
 * flattened row-major) rather than raw grid slots, so a merged cell's own
 * covered slots are skipped — Tab always lands on a distinct cell, never
 * revisits the same merged cell twice. Returns false at the very first/last
 * cell for the given direction (no wraparound). `dispatch` is optional,
 * matching prosemirror-commands' own `Command` convention (as used by
 * sinkListItem/liftListItem) — omitting it makes this a pure dry-run query,
 * which is what lets input.ts's Tab handling check "is this applicable
 * here" before deciding to preventDefault, without a real dispatch as a
 * side effect of just checking.
 */
export function moveToNextCell(state: EditorState, dispatch: ((tr: Transaction) => void) | undefined, dir: 1 | -1): boolean {
  const loc = findTableLocation(state);
  if (!loc) return false;
  const grid = computeTableGrid(loc.table);
  const flat: GridCellPlacement[] = grid.rows.flat();
  const currentIndex = flat.findIndex((p) => p.row === loc.rowIndex && p.col === loc.colIndex);
  if (currentIndex === -1) return false;
  const targetIndex = currentIndex + dir;
  if (targetIndex < 0 || targetIndex >= flat.length) return false;
  if (!dispatch) return true;
  const target = flat[targetIndex]!;
  dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(posInCell(loc.tablePos, loc.table, target.row, target.col)))));
  return true;
}

export function moveHorizontal(state: EditorState, dir: 1 | -1, extend: boolean): Transaction {
  const { selection } = state;
  // Before doing the ordinary "next reachable position" search below: when
  // the caret is a plain collapsed selection right at the trailing edge of
  // a dead-end block (table/image/hr/page_break) and continuing this
  // direction would cross straight into ANOTHER dead-end block, stop at
  // the gap between them first. `TextSelection.near` (inside `selectionNear`
  // below) never bounces here — real content genuinely exists just past the
  // boundary (e.g. the next table's own first cell) — so its own reactive
  // gap fallback never fires, and without this the caret would walk right
  // through the boundary as if it weren't there, making it impossible to
  // ever place a cursor between two directly-adjacent dead-end blocks.
  // `climbToDeadEndAdjacency` is a no-op (returns null) for every ordinary
  // move, including exiting a dead-end block into a normal, directly-
  // reachable paragraph — it only fires for this specific adjacency.
  if (!extend && selection.empty && !(selection instanceof GapCursor)) {
    const climbed = climbToDeadEndAdjacency(state.doc, selection.head, dir);
    if (climbed !== null) return state.tr.setSelection(new GapCursor(state.doc.resolve(climbed)));
  }
  // Continuing PAST an already-reached gap, for a chain of THREE OR MORE
  // dead-end blocks with nothing between them (e.g. three adjacent
  // horizontal rules) — the check above only fires from real text, so it
  // catches the FIRST gap in a chain but not any further one: seeding
  // `climbToDeadEndAdjacency` with the CURRENT gap position itself would
  // just return that same position unchanged (`climbToGap` returns
  // immediately since a gap position is already `gapAllowed` by
  // definition), so it can never detect a SECOND boundary further along.
  // Instead, look at the immediate neighbor in `dir` and — only if IT is
  // also a dead-end block — seed the climb from that neighbor's own FAR
  // boundary (its own position ± its nodeSize, the same "known structural
  // boundary" seeding `moveVertical`'s exiting-a-table branch already
  // uses, not just `± 1`: a table neighbor's far side is many tokens away,
  // not one). Falls through to the ordinary `selectionNear` path below
  // when the neighbor's far side ISN'T another dead-end (crossing a single
  // rule into real reachable text right after it stays a plain one-step
  // move, unchanged).
  if (!extend && selection.empty && selection instanceof GapCursor) {
    const $gapPos = state.doc.resolve(selection.head);
    const neighbor = dir > 0 ? $gapPos.nodeAfter : $gapPos.nodeBefore;
    if (neighbor && CURSOR_DEAD_END_TYPES.has(neighbor.type)) {
      const farBoundary = dir > 0 ? selection.head + neighbor.nodeSize : selection.head - neighbor.nodeSize;
      const climbed = climbToDeadEndAdjacency(state.doc, farBoundary, dir);
      if (climbed !== null) return state.tr.setSelection(new GapCursor(state.doc.resolve(climbed)));
    }
  }

  let raw: number;
  if (!extend && !selection.empty) {
    // Arrow key with an active selection and no shift: collapse to that edge.
    raw = dir > 0 ? Math.max(selection.from, selection.to) : Math.min(selection.from, selection.to);
  } else {
    raw = selection.head + dir;
  }
  raw = Math.max(0, Math.min(state.doc.content.size, raw));
  const near = selectionNear(state.doc, raw, dir);
  const newSelection = extend ? TextSelection.create(state.doc, selection.anchor, near.head) : near;
  return state.tr.setSelection(newSelection);
}

type CharClass = "word" | "space" | "other";
const WORD_CHAR = /[\p{L}\p{N}_]/u;

function classify(ch: string): CharClass {
  if (/\s/.test(ch)) return "space";
  return WORD_CHAR.test(ch) ? "word" : "other";
}

/** Forward word-end search from `from` within `text`: skip any run of whitespace starting at `from`, then skip the one run of matching-class characters right after it — landing right past the end of the word/punctuation run that's next to the right. Mirrors the standard Ctrl+Right convention (stop at each word's end, absorbing any whitespace it had to cross to get there). */
function wordBoundaryForward(text: string, from: number): number {
  let i = from;
  while (i < text.length && classify(text[i]!) === "space") i++;
  if (i < text.length) {
    const cls = classify(text[i]!);
    while (i < text.length && classify(text[i]!) === cls) i++;
  }
  return i;
}

/** Mirror of `wordBoundaryForward` for Ctrl+Left: skips trailing whitespace immediately before `from`, then the one run of matching-class characters before that — landing at the start of the word/punctuation run that's next to the left. */
function wordBoundaryBackward(text: string, from: number): number {
  let i = from;
  while (i > 0 && classify(text[i - 1]!) === "space") i--;
  if (i > 0) {
    const cls = classify(text[i - 1]!);
    while (i > 0 && classify(text[i - 1]!) === cls) i--;
  }
  return i;
}

/**
 * Ctrl/Cmd+Left/Right: word-at-a-time horizontal movement, same
 * extend/collapse conventions as `moveHorizontal`. Word boundaries are
 * found within the current textblock's own text (`doc.textBetween`, one
 * placeholder char per non-text leaf so offsets still line up 1:1 with doc
 * positions); when the scan is already sitting at that textblock's own
 * edge — nothing left in `text` to classify — steps one raw position across
 * the block boundary and retries there, the same "walk the gap one token at
 * a time" approach `mergeNextListItemForward`'s neighbors rely on, so this
 * naturally continues into an adjacent paragraph/list item/table cell
 * without any schema-specific boundary-width knowledge.
 */
export function moveWordHorizontal(state: EditorState, dir: 1 | -1, extend: boolean): Transaction {
  const { doc, selection } = state;
  let pos = selection.head;
  if (!extend && !selection.empty) {
    pos = dir > 0 ? Math.max(selection.from, selection.to) : Math.min(selection.from, selection.to);
  }

  for (let guard = 0; guard < 1000 && pos > 0 && pos < doc.content.size; guard++) {
    const $pos = doc.resolve(pos);
    if ($pos.parent.isTextblock) {
      const blockStart = $pos.start();
      const blockEnd = $pos.end();
      const offset = pos - blockStart;
      const atEdge = dir > 0 ? offset >= blockEnd - blockStart : offset <= 0;
      if (!atEdge) {
        const text = doc.textBetween(blockStart, blockEnd, "￼", "￼");
        pos = blockStart + (dir > 0 ? wordBoundaryForward(text, offset) : wordBoundaryBackward(text, offset));
        break;
      }
    }
    pos += dir;
  }

  pos = Math.max(0, Math.min(doc.content.size, pos));
  const near = TextSelection.near(doc.resolve(pos), dir);
  const newSelection = extend ? TextSelection.create(doc, selection.anchor, near.head) : near;
  return state.tr.setSelection(newSelection);
}
