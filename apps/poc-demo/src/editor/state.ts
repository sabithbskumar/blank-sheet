import { EditorState, Plugin, Selection, TextSelection, type Transaction } from "prosemirror-state";
import { history } from "prosemirror-history";
import { Node as PMNode, type MarkType, type NodeType, type ResolvedPos } from "prosemirror-model";
import { liftListItem, wrapInList } from "prosemirror-schema-list";
import { schema } from "./schema.js";

/**
 * Enforces that a table is never the doc's very last block. `table` is a
 * `block`-group node like any other, and `doc`'s content is `block+` — so a
 * trailing table is a dead end: there's no textblock after it to click
 * into, Down-arrow onto, or place a cursor in at all, leaving no way to add
 * a paragraph below it. Implemented as an appendTransaction hook (rather
 * than special-cased in insertTable alone) so the invariant holds no matter
 * how the table ends up last — inserting one at the end of the doc, pasting
 * one in, or deleting whatever used to follow it.
 */
const ensureTrailingParagraphAfterTable = new Plugin({
  appendTransaction(transactions, _oldState, newState) {
    if (!transactions.some((tr) => tr.docChanged)) return null;
    if (newState.doc.lastChild?.type !== schema.nodes["table"]) return null;
    return newState.tr.insert(newState.doc.content.size, schema.nodes["paragraph"]!.create());
  },
});

export function createInitialState(paragraphs: string[]): EditorState {
  const doc = schema.node(
    "doc",
    null,
    paragraphs.map((text) => schema.node("paragraph", null, text.length ? [schema.text(text)] : [])),
  );
  return EditorState.create({
    doc,
    selection: TextSelection.create(doc, 1),
    plugins: [history(), ensureTrailingParagraphAfterTable],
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
  return EditorState.create({ doc, selection, plugins: [history(), ensureTrailingParagraphAfterTable] });
}

// Editing operations are hand-written directly against `state.tr` rather than
// pulled from prosemirror-commands: with a schema this small (doc/paragraph/
// text only), the generic node-type-aware logic there buys nothing over a
// few direct Transform calls, and it keeps the dependency list minimal.

export function insertText(state: EditorState, text: string): Transaction {
  return state.tr.insertText(text, state.selection.from, state.selection.to);
}

export function deleteBackward(state: EditorState): Transaction | null {
  const { from, to, empty } = state.selection;
  if (!empty) return state.tr.deleteSelection();
  if (from <= 1) return null; // nothing before the start of the document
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
  const { from, to, empty } = state.selection;
  if (!empty) return state.tr.deleteSelection();
  if (to >= state.doc.content.size - 1) return null; // nothing after the end of the document
  return state.tr.delete(from, to + 1);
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
  return state.tr.setSelection(TextSelection.create(state.doc, anchor, head));
}

export function selectAll(state: EditorState): Transaction {
  return state.tr.setSelection(TextSelection.create(state.doc, 1, state.doc.content.size - 1));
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

/**
 * Character-wise Left/Right movement. A naive `pos ± 1` can land inside the
 * gap between paragraphs (the node's open/close tokens aren't valid inline
 * positions), so this resolves the raw target and snaps it to the nearest
 * valid text position in the direction of travel via `TextSelection.near` —
 * the standard ProseMirror idiom for this, and what prosemirror-view's own
 * cursor motion relies on internally.
 */
// --- Tables ---------------------------------------------------------------
// Minimal MVP: fixed equal-width columns (no width stored/persisted), no
// rectangular multi-cell selection. Row/column add/delete rebuild the whole
// table node and replace it in one transaction, rather than incremental
// step-based cell surgery — consistent with this file's preference for
// simple, direct Transform calls over generic/incremental machinery.

function buildEmptyCell(): PMNode {
  return schema.nodes["table_cell"]!.create(null, schema.nodes["paragraph"]!.create());
}

/** Whether the selection is inside a table_cell at any ancestor depth — for toolbar button enabled state, mirrors `isListActive`. */
export function isInTable(state: EditorState): boolean {
  const { $from } = state.selection;
  for (let d = $from.depth; d > 0; d--) {
    if ($from.node(d).type === schema.nodes["table_cell"]) return true;
  }
  return false;
}

export interface TableLocation {
  /** Absolute position immediately before the table node (doc.nodeAt(tablePos) === table). */
  tablePos: number;
  table: PMNode;
  rowIndex: number;
  colIndex: number;
}

/**
 * Locates the table/row/cell containing an arbitrary resolved position, via
 * its ancestor depths — `$pos.index(depth)` gives the index of the child
 * (at depth+1) containing this position within the node at `depth`, so
 * `index(tableDepth)` is the row index and `index(rowDepth)` is the column
 * index. Exported as a standalone, `$pos`-based function (rather than only
 * a `state`-based one) so callers that don't have a current selection to
 * work from — e.g. a column-resize drag, which starts from a raw mouse
 * coordinate, not the cursor — can still resolve "which table/cell is
 * this" the same way.
 */
export function findTableLocationAt($pos: ResolvedPos): TableLocation | null {
  let cellDepth = -1;
  let rowDepth = -1;
  let tableDepth = -1;
  for (let d = $pos.depth; d > 0; d--) {
    const node = $pos.node(d);
    if (node.type === schema.nodes["table_cell"] && cellDepth === -1) cellDepth = d;
    else if (node.type === schema.nodes["table_row"] && rowDepth === -1) rowDepth = d;
    else if (node.type === schema.nodes["table"] && tableDepth === -1) {
      tableDepth = d;
      break;
    }
  }
  if (tableDepth === -1 || rowDepth === -1 || cellDepth === -1) return null;

  return {
    tablePos: $pos.before(tableDepth),
    table: $pos.node(tableDepth),
    rowIndex: $pos.index(tableDepth),
    colIndex: $pos.index(rowDepth),
  };
}

/** Locates the table/row/cell containing the current selection's anchor — see `findTableLocationAt`. */
function findTableLocation(state: EditorState): TableLocation | null {
  return findTableLocationAt(state.selection.$from);
}

/**
 * Absolute position right after the (rowIndex, colIndex) cell's own opening
 * token in `table` (a node known to sit at `tablePos`) — i.e. right before
 * its first paragraph's opening token. `TextSelection.near` on this snaps
 * into the paragraph's actual text, the same idiom `moveHorizontal` uses
 * below. Shared by every command that needs to land the selection inside a
 * specific cell, including after a structural rebuild (add/delete row or
 * column): `tr.replaceWith` doesn't preserve where inside the OLD table the
 * selection was, since ProseMirror's default position-mapping for a whole-
 * node replace just resolves the old selection to the nearest position
 * outside the replaced range — silently kicking the cursor out of the table
 * (and disabling the row/col toolbar buttons right after using them) unless
 * every mutating command explicitly re-anchors the selection like this.
 */
function posInCell(tablePos: number, table: PMNode, rowIndex: number, colIndex: number): number {
  const tableContentStart = tablePos + 1;
  let rowStart = tableContentStart;
  table.forEach((row, offset, i) => {
    if (i === rowIndex) rowStart = tableContentStart + offset;
  });
  const row = table.child(rowIndex);
  const rowContentStart = rowStart + 1;
  let cellStart = rowContentStart;
  row.forEach((cell, offset, i) => {
    if (i === colIndex) cellStart = rowContentStart + offset;
  });
  return cellStart + 1;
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

export function addRowAfter(state: EditorState, dispatch: (tr: Transaction) => void): boolean {
  const loc = findTableLocation(state);
  if (!loc) return false;
  const colCount = loc.table.firstChild?.childCount ?? 0;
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

export function addColumnAfter(state: EditorState, dispatch: (tr: Transaction) => void): boolean {
  const loc = findTableLocation(state);
  if (!loc) return false;
  const rows: PMNode[] = [];
  loc.table.forEach((row) => {
    const cells: PMNode[] = [];
    row.forEach((cell, _offset, i) => {
      cells.push(cell);
      if (i === loc.colIndex) cells.push(buildEmptyCell());
    });
    rows.push(schema.nodes["table_row"]!.create(null, cells));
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

/** Deletes the table entirely if it's down to its last row. */
export function deleteRow(state: EditorState, dispatch: (tr: Transaction) => void): boolean {
  const loc = findTableLocation(state);
  if (!loc) return false;
  if (loc.table.childCount <= 1) return deleteTable(state, dispatch);
  const rows: PMNode[] = [];
  loc.table.forEach((row, _offset, i) => {
    if (i !== loc.rowIndex) rows.push(row);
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

/** Deletes the table entirely if it's down to its last column. */
export function deleteColumn(state: EditorState, dispatch: (tr: Transaction) => void): boolean {
  const loc = findTableLocation(state);
  if (!loc) return false;
  const colCount = loc.table.firstChild?.childCount ?? 0;
  if (colCount <= 1) return deleteTable(state, dispatch);
  const rows: PMNode[] = [];
  loc.table.forEach((row) => {
    const cells: PMNode[] = [];
    row.forEach((cell, _offset, i) => {
      if (i !== loc.colIndex) cells.push(cell);
    });
    rows.push(schema.nodes["table_row"]!.create(null, cells));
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

/** { rows, cols } of the table at the selection, or null outside a table — toolbar-state reader, mirrors `headingLevelAt`. */
export function tableSizeAt(state: EditorState): { rows: number; cols: number } | null {
  const loc = findTableLocation(state);
  if (!loc) return null;
  return { rows: loc.table.childCount, cols: loc.table.firstChild?.childCount ?? 0 };
}

/**
 * Moves the selection to the next/previous cell in row-major order — Tab
 * inside a table. Returns false at the very first/last cell for the given
 * direction (no wraparound). `dispatch` is optional, matching
 * prosemirror-commands' own `Command` convention (as used by
 * sinkListItem/liftListItem) — omitting it makes this a pure dry-run query,
 * which is what lets input.ts's Tab handling check "is this applicable
 * here" before deciding to preventDefault, without a real dispatch as a
 * side effect of just checking.
 */
export function moveToNextCell(state: EditorState, dispatch: ((tr: Transaction) => void) | undefined, dir: 1 | -1): boolean {
  const loc = findTableLocation(state);
  if (!loc) return false;
  const colCount = loc.table.firstChild?.childCount ?? 0;
  const flatIndex = loc.rowIndex * colCount + loc.colIndex + dir;
  if (flatIndex < 0 || flatIndex >= loc.table.childCount * colCount) return false;
  if (!dispatch) return true;
  const targetRow = Math.floor(flatIndex / colCount);
  const targetCol = flatIndex % colCount;
  dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(posInCell(loc.tablePos, loc.table, targetRow, targetCol)))));
  return true;
}

export function moveHorizontal(state: EditorState, dir: 1 | -1, extend: boolean): Transaction {
  const { selection } = state;
  let raw: number;
  if (!extend && !selection.empty) {
    // Arrow key with an active selection and no shift: collapse to that edge.
    raw = dir > 0 ? Math.max(selection.from, selection.to) : Math.min(selection.from, selection.to);
  } else {
    raw = selection.head + dir;
  }
  raw = Math.max(0, Math.min(state.doc.content.size, raw));
  const near = TextSelection.near(state.doc.resolve(raw), dir);
  const newSelection = extend ? TextSelection.create(state.doc, selection.anchor, near.head) : near;
  return state.tr.setSelection(newSelection);
}
