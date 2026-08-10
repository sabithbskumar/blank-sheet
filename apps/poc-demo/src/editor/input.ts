import { Selection, TextSelection, type EditorState, type Transaction } from "prosemirror-state";
import { undo, redo } from "prosemirror-history";
import { ReplaceError } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapRangeInList } from "prosemirror-schema-list";
import type { DisplayList } from "@blank-sheet/doc-core";
import { schema } from "./schema.js";
import { CellSelection } from "./cellSelection.js";
import { posInCell } from "./tableUtil.js";
import {
  deleteBackward,
  deleteForward,
  insertPageBreak,
  insertText,
  mergeNextListItemForward,
  moveHorizontal,
  moveToNextCell,
  moveWordHorizontal,
  selectAll,
  setSelectionAt,
  splitHeadingToParagraph,
  splitParagraph,
  toggleMark,
} from "./state.js";
import { moveVertical } from "./hitTest.js";
import { lineBoundsFor } from "./caretGeometry.js";
import { parseHtmlToSlice, parsePlainTextToSlice, writeClipboard } from "./clipboard.js";
import { recorder } from "./recorder.js";

export interface EditorController {
  textarea: HTMLTextAreaElement;
  focus(): void;
  /**
   * Re-mirrors the current selection into the hidden textarea. Callers that
   * dispatch transactions outside this module's own `dispatch` wrapper
   * (e.g. main.ts's mouse-driven selection) need to call this themselves
   * after each dispatch, or native copy/cut may not reliably fire — some
   * browsers won't fire `copy` on a focused-but-unselected control.
   */
  syncSelection(): void;
}

/**
 * Hidden off-screen <textarea>, used purely as a flow-through buffer for
 * native keyboard/IME input — never a real editing surface. There is no
 * contenteditable and no prosemirror-view anywhere in this pipeline;
 * navigation and text mutation are dispatched as ProseMirror transactions
 * built by hand against our own layout output.
 *
 * Known limitation (stated, not hidden): IME composition is accepted only
 * on `compositionend` — there is no live composition-candidate preview
 * positioned over the canvas caret.
 */
export function setupInput(
  getState: () => EditorState,
  getDisplayList: () => DisplayList,
  rawDispatch: (tr: Transaction, opts?: { scrollCaret?: boolean }) => void,
): EditorController {
  const textarea = document.createElement("textarea");
  textarea.setAttribute("aria-hidden", "true");
  Object.assign(textarea.style, {
    position: "fixed",
    top: "0",
    left: "0",
    width: "1px",
    height: "1px",
    opacity: "0",
    padding: "0",
    border: "none",
    resize: "none",
    overflow: "hidden",
  });
  document.body.appendChild(textarea);

  let composing = false;
  const clearBuffer = (): void => {
    textarea.value = "";
  };

  // Mirrors the current ProseMirror selection into the textarea as selected
  // plain text after every transaction. Without this, the textarea's value
  // is cleared and unselected after every keystroke, and some browsers
  // won't reliably fire native copy/cut on a focused-but-empty-and-
  // unselected text control — this guarantees there's always "something"
  // selected for the native clipboard command to act on. Also gives a free
  // plain-text fallback if clipboardData is ever unavailable.
  function syncTextareaSelection(): void {
    const state = getState();
    const { from, to } = state.selection;
    textarea.value = state.doc.textBetween(from, to, "\n");
    textarea.setSelectionRange(0, textarea.value.length);
  }

  function dispatch(tr: Transaction): void {
    // Every dispatch through this module is keyboard/IME/paste-driven —
    // unlike main.ts's own mouse-selection dispatches, always safe (in fact
    // desirable) to keep the caret on screen for.
    rawDispatch(tr, { scrollCaret: true });
    syncTextareaSelection();
  }

  function moveCaretTo(pos: number, extend: boolean): void {
    const state = getState();
    const anchor = extend ? state.selection.anchor : pos;
    dispatch(setSelectionAt(state, anchor, pos));
  }

  textarea.addEventListener("keydown", (e) => {
    const state = getState();
    const mod = e.ctrlKey || e.metaKey;

    // A block of selected cells has no single meaningful "extend by one
    // character" direction (no Shift+Arrow grid-extension in this pass —
    // see the table-selection plan's stated limitations), so any of these
    // keys just collapses it to a caret in the anchor cell first, same as
    // most editors' "first arrow press exits a block selection" convention.
    if (state.selection instanceof CellSelection && ["Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) {
      e.preventDefault();
      const { tablePos, anchorRow, anchorCol } = state.selection;
      const table = state.doc.nodeAt(tablePos);
      if (table) dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(posInCell(tablePos, table, anchorRow, anchorCol)))));
      return;
    }

    if (mod && e.key.toLowerCase() === "z") {
      e.preventDefault();
      (e.shiftKey ? redo : undo)(state, dispatch);
      return;
    }
    if (mod && e.key.toLowerCase() === "b") {
      e.preventDefault();
      dispatch(toggleMark(state, schema.marks.strong));
      return;
    }
    if (mod && e.key.toLowerCase() === "i") {
      e.preventDefault();
      dispatch(toggleMark(state, schema.marks.em));
      return;
    }
    if (mod && e.key.toLowerCase() === "u") {
      e.preventDefault();
      dispatch(toggleMark(state, schema.marks.underline));
      return;
    }
    // Ctrl+./Ctrl+, mirrors Google Docs' superscript/subscript shortcuts.
    // toggleMark's own addMark/addStoredMark call automatically drops the
    // other mark when applying one (schema.ts's mutual `excludes`), so no
    // extra "turn the other one off" step is needed here.
    if (mod && e.key === ".") {
      e.preventDefault();
      dispatch(toggleMark(state, schema.marks.superscript));
      return;
    }
    if (mod && e.key === ",") {
      e.preventDefault();
      dispatch(toggleMark(state, schema.marks.subscript));
      return;
    }
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      dispatch(selectAll(state));
      return;
    }
    // Ctrl/Cmd+Enter mirrors Word/Google Docs' manual-page-break shortcut.
    if (mod && e.key === "Enter") {
      e.preventDefault();
      insertPageBreak(state, dispatch);
      return;
    }

    switch (e.key) {
      case "ArrowLeft":
        e.preventDefault();
        dispatch(mod ? moveWordHorizontal(state, -1, e.shiftKey) : moveHorizontal(state, -1, e.shiftKey));
        return;
      case "ArrowRight":
        e.preventDefault();
        dispatch(mod ? moveWordHorizontal(state, 1, e.shiftKey) : moveHorizontal(state, 1, e.shiftKey));
        return;
      case "ArrowUp": {
        e.preventDefault();
        const pos = moveVertical(getDisplayList(), state.doc, state.selection.head, -1);
        moveCaretTo(pos, e.shiftKey);
        return;
      }
      case "ArrowDown": {
        e.preventDefault();
        const pos = moveVertical(getDisplayList(), state.doc, state.selection.head, 1);
        moveCaretTo(pos, e.shiftKey);
        return;
      }
      case "Backspace": {
        e.preventDefault();
        // At the very start of a list item's own text, Backspace lifts the
        // item out one level (standard list-editing convention) instead of
        // merging with whatever precedes the list — only when the dry-run
        // (no dispatch) confirms it's actually applicable there.
        const { $from, empty } = state.selection;
        // At the very start of a table cell's FIRST paragraph, do nothing —
        // there's nothing valid to merge into (the cell's own content model
        // requires "paragraph+", never zero), unlike a plain paragraph join.
        // Backspace at the start of a later paragraph within the same cell
        // falls through normally below (an ordinary paragraph-join within
        // the cell, always valid).
        const atTableCellFirstParaStart =
          empty && $from.parentOffset === 0 && $from.index($from.depth - 1) === 0 && $from.node(-1)?.type === schema.nodes["table_cell"];
        if (atTableCellFirstParaStart) return;
        const atListItemStart = empty && $from.parentOffset === 0 && $from.node(-1)?.type === schema.nodes["list_item"];
        if (atListItemStart && liftListItem(schema.nodes["list_item"]!)(state, dispatch)) return;
        // At the very start of a heading's own text, Backspace demotes it
        // to a plain paragraph (mirrors the list-lift convention above).
        // Mutually exclusive with atListItemStart — a heading is never
        // inside a list_item — so branch order between the two never
        // matters. Unlike the list case, setBlockType is unconditionally
        // applicable here, no dry-run needed.
        const atHeadingStart = empty && $from.parentOffset === 0 && $from.parent.type === schema.nodes["heading"];
        if (atHeadingStart) {
          dispatch(state.tr.setBlockType($from.pos, $from.pos, schema.nodes["paragraph"]!));
          return;
        }
        const tr = deleteBackward(state);
        if (tr) dispatch(tr);
        return;
      }
      case "Delete": {
        e.preventDefault();
        // At the very end of a list item's own last child, merge the next
        // item into it — see mergeNextListItemForward's own comment for why
        // deleteForward's generic single-position delete can't bridge the
        // extra list_item wrapping layer between two sibling items.
        if (mergeNextListItemForward(state, dispatch)) return;
        const tr = deleteForward(state);
        if (tr) dispatch(tr);
        return;
      }
      case "Enter":
        e.preventDefault();
        if (splitListItem(schema.nodes["list_item"]!)(state, dispatch)) return;
        // splitListItem deliberately returns false (without dispatching)
        // when the cursor is in an empty, last-in-its-list item — its own
        // source comment says so: "bail out and let next command handle
        // lifting." liftListItem is that next command: it outdents the
        // empty item (out of the list entirely if top-level, one level up
        // if nested), the standard "Enter twice exits the list" editing
        // convention. Without this, falling straight through to
        // splitParagraph below instead produces a list_item with two
        // sibling paragraphs — schema-valid ("paragraph block*") but a
        // structure the rest of the app was never built to expect.
        if (liftListItem(schema.nodes["list_item"]!)(state, dispatch)) return;
        if (state.selection.$from.parent.type === schema.nodes["heading"]) {
          dispatch(splitHeadingToParagraph(state));
          return;
        }
        dispatch(splitParagraph(state));
        return;
      case "Tab": {
        // Inside a table, Tab moves between cells — tried before the list
        // sink/lift handling below, dry-run first for the same reason.
        const dir = e.shiftKey ? -1 : 1;
        if (moveToNextCell(state, undefined, dir)) {
          e.preventDefault();
          moveToNextCell(state, dispatch, dir);
          return;
        }
        // Dry-run first (dispatch omitted) so Tab's native behavior (move
        // focus, e.g. to a toolbar button) stays intact outside of any
        // list — only hijack the key when sinking/lifting would actually
        // do something.
        const itemType = schema.nodes["list_item"]!;
        const cmd = e.shiftKey ? liftListItem(itemType) : sinkListItem(itemType);
        if (cmd(state)) {
          e.preventDefault();
          cmd(state, dispatch);
          return;
        }
        // Plain paragraph/heading context (not a table, not a list item):
        // Tab inserts a literal tab character, which the layout engine
        // advances to the paragraph's own ruler-placed tab stops (or the
        // 36pt default). Shift+Tab has nothing to "un-indent" via keyboard
        // here, so it stays a no-op, matching Word.
        if (!e.shiftKey) {
          e.preventDefault();
          dispatch(state.tr.insertText("\t"));
        }
        return;
      }
      case "Home": {
        e.preventDefault();
        const target = mod ? Selection.atStart(state.doc).from : lineBoundsFor(getDisplayList(), state.selection.head)?.start;
        if (target !== undefined) moveCaretTo(target, e.shiftKey);
        return;
      }
      case "End": {
        e.preventDefault();
        const target = mod ? state.doc.content.size - 1 : lineBoundsFor(getDisplayList(), state.selection.head)?.end;
        if (target !== undefined) moveCaretTo(target, e.shiftKey);
        return;
      }
      default:
        return;
    }
  });

  textarea.addEventListener("compositionstart", () => {
    composing = true;
  });
  textarea.addEventListener("compositionend", (e: CompositionEvent) => {
    composing = false;
    if (e.data) {
      recorder.recordText(e.data, true);
      dispatch(insertText(getState(), e.data));
    }
    clearBuffer();
  });

  /**
   * Markdown-style list autoformat: typing "- "/"* " or "1. " at the start
   * of an otherwise-empty paragraph converts it into a list item. Only
   * checked right after a single typed space (the trigger character), and
   * only matches when the paragraph's FULL text is exactly the trigger —
   * i.e. genuinely the start of an empty block, not text typed mid-
   * paragraph. Deletes the trigger text and wraps in one transaction (via
   * wrapRangeInList on the same tr, not a second dispatch) so a single
   * Ctrl+Z fully undoes the autoformat, matching how real editors treat it
   * as one atomic action rather than two.
   */
  function maybeAutoformatList(): void {
    const state = getState();
    const { $from, empty } = state.selection;
    if (!empty || $from.parent.type !== schema.nodes["paragraph"] || $from.parentOffset !== $from.parent.content.size) {
      return;
    }
    const text = $from.parent.textContent;
    const bulletMatch = /^[-*]\s$/.test(text);
    const orderedMatch = /^(\d+)\.\s$/.exec(text);
    if (!bulletMatch && !orderedMatch) return;

    const paraStart = $from.start();
    const tr = state.tr.delete(paraStart, paraStart + text.length);
    const $mapped = tr.doc.resolve(tr.mapping.map(paraStart));
    const range = $mapped.blockRange($mapped);
    const listType = bulletMatch ? schema.nodes["bullet_list"]! : schema.nodes["ordered_list"]!;
    // Starts the list's own numbering at whatever number was typed (e.g.
    // "3. " -> order:3) rather than always defaulting to 1 — layout.ts's
    // own list-numbering counter already reads `order` as its starting
    // value, so this was purely a gap in the trigger, not the renderer.
    const attrs = orderedMatch ? { order: Number(orderedMatch[1]) } : null;
    if (range && wrapRangeInList(tr, range, listType, attrs)) dispatch(tr.scrollIntoView());
  }

  /**
   * Markdown-style heading autoformat: typing "# " through "###### " at the
   * start of an otherwise-empty paragraph converts it into a heading at the
   * matching level. Same guard shape and same delete+convert-in-one-
   * transaction atomicity as `maybeAutoformatList`. Both autoformat checks
   * run unconditionally after every typed space (see the `input` listener
   * below) — their trigger regexes never overlap on the same text, so at
   * most one ever actually converts, and each re-reads state independently
   * so a conversion by one correctly makes the other's guard no-op.
   */
  function maybeAutoformatHeading(): void {
    const state = getState();
    const { $from, empty } = state.selection;
    if (!empty || $from.parent.type !== schema.nodes["paragraph"] || $from.parentOffset !== $from.parent.content.size) {
      return;
    }
    const text = $from.parent.textContent;
    const match = /^(#{1,6})\s$/.exec(text);
    if (!match) return;
    const level = match[1]!.length;

    const paraStart = $from.start();
    const tr = state.tr.delete(paraStart, paraStart + text.length);
    const mappedStart = tr.mapping.map(paraStart);
    dispatch(tr.setBlockType(mappedStart, mappedStart, schema.nodes["heading"]!, { level }).scrollIntoView());
  }

  textarea.addEventListener("input", () => {
    if (composing) return; // compositionend handles IME-committed text
    const text = textarea.value;
    if (text) {
      recorder.recordText(text, false);
      dispatch(insertText(getState(), text));
      if (text === " ") {
        maybeAutoformatList();
        maybeAutoformatHeading();
      }
    }
    clearBuffer();
  });

  textarea.addEventListener("copy", (e: ClipboardEvent) => {
    const state = getState();
    if (state.selection.empty || !e.clipboardData) return;
    e.preventDefault();
    writeClipboard(e.clipboardData, state);
  });

  textarea.addEventListener("cut", (e: ClipboardEvent) => {
    const state = getState();
    if (state.selection.empty || !e.clipboardData) return;
    e.preventDefault();
    writeClipboard(e.clipboardData, state);
    dispatch(state.tr.deleteSelection());
  });

  textarea.addEventListener("paste", (e: ClipboardEvent) => {
    if (!e.clipboardData) return; // let native paste fall through into the textarea, handled by the input listener
    e.preventDefault();
    const html = e.clipboardData.getData("text/html");
    const state = getState();
    const slice = html
      ? parseHtmlToSlice(html)
      : parsePlainTextToSlice(e.clipboardData.getData("text/plain"), state.storedMarks || state.selection.$from.marks());
    if (!slice) return;
    try {
      // `replaceSelection` (Transaction-level), not the raw Transform-level
      // `replace(from, to, slice)` — the latter only does generic position
      // mapping for the old selection, which for a same-position replace
      // leaves the NEWLY PASTED content selected instead of collapsing the
      // caret after it (confirmed against prosemirror-state's own source:
      // Selection.prototype.replace's whole job, which replaceSelection
      // calls internally, is "put the new selection at the position after
      // the inserted content" — raw Transform.replace knows nothing about
      // that). Without this, pasting repeatedly just re-replaced the same
      // freshly-pasted selection with itself, appearing to do nothing.
      dispatch(state.tr.replaceSelection(slice));
    } catch (err) {
      if (!(err instanceof ReplaceError)) throw err;
      // malformed/unsupported clipboard payload — drop silently rather than crash
    }
    clearBuffer();
  });

  return {
    textarea,
    focus: () => textarea.focus(),
    syncSelection: syncTextareaSelection,
  };
}
