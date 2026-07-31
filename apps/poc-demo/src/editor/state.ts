import { EditorState, Selection, TextSelection, type Transaction } from "prosemirror-state";
import { history } from "prosemirror-history";
import { Node as PMNode, type MarkType, type NodeType } from "prosemirror-model";
import { liftListItem, wrapInList } from "prosemirror-schema-list";
import { schema } from "./schema.js";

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
  return state.tr.delete(from - 1, to);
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
