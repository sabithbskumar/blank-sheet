import { EditorState, TextSelection, type Transaction } from "prosemirror-state";
import { history } from "prosemirror-history";
import type { MarkType } from "prosemirror-model";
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

export function setSelectionAt(state: EditorState, anchor: number, head: number = anchor): Transaction {
  return state.tr.setSelection(TextSelection.create(state.doc, anchor, head));
}

export function selectAll(state: EditorState): Transaction {
  return state.tr.setSelection(TextSelection.create(state.doc, 1, state.doc.content.size - 1));
}

/**
 * The [from, to] range of the paragraph containing `pos`. Paragraph is
 * always exactly depth 1 in this schema (doc: paragraph+), so `$pos.
 * start(1)/end(1)` give its inline-content bounds directly. The depth === 0
 * guard matters: `hitTestPoint` (editor/hitTest.ts) has pre-existing
 * `return 0` fallbacks for cases that are unreachable in normal operation
 * but real, and position 0 resolves to depth 0 — `$pos.end(1)` throws
 * there, so without this guard a stray triple-click could crash instead of
 * degrading to a harmless collapsed selection (matching how the existing
 * single-click path already always resolves safely).
 */
export function paragraphRangeAt(state: EditorState, pos: number): { from: number; to: number } {
  const $pos = state.doc.resolve(pos);
  if ($pos.depth === 0) return { from: pos, to: pos };
  return { from: $pos.start(1), to: $pos.end(1) };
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
  if ($pos.depth === 0) return { from: pos, to: pos };
  const paraStart = $pos.start(1);
  const paraEnd = $pos.end(1);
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
