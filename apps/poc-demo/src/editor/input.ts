import type { EditorState, Transaction } from "prosemirror-state";
import { undo, redo } from "prosemirror-history";
import { ReplaceError } from "prosemirror-model";
import type { DisplayList } from "@blank-sheet/doc-core";
import { schema } from "./schema.js";
import {
  deleteBackward,
  deleteForward,
  insertText,
  moveHorizontal,
  selectAll,
  setSelectionAt,
  splitParagraph,
  toggleMark,
} from "./state.js";
import { moveVertical } from "./hitTest.js";
import { lineBoundsFor } from "./caretGeometry.js";
import { parseHtmlToSlice, parsePlainTextToSlice, writeClipboard } from "./clipboard.js";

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
  getLineHeightPt: () => number,
  rawDispatch: (tr: Transaction) => void,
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
    rawDispatch(tr);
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
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      dispatch(selectAll(state));
      return;
    }

    switch (e.key) {
      case "ArrowLeft":
        e.preventDefault();
        dispatch(moveHorizontal(state, -1, e.shiftKey));
        return;
      case "ArrowRight":
        e.preventDefault();
        dispatch(moveHorizontal(state, 1, e.shiftKey));
        return;
      case "ArrowUp": {
        e.preventDefault();
        const pos = moveVertical(getDisplayList(), state.selection.head, -1, getLineHeightPt());
        moveCaretTo(pos, e.shiftKey);
        return;
      }
      case "ArrowDown": {
        e.preventDefault();
        const pos = moveVertical(getDisplayList(), state.selection.head, 1, getLineHeightPt());
        moveCaretTo(pos, e.shiftKey);
        return;
      }
      case "Backspace": {
        e.preventDefault();
        const tr = deleteBackward(state);
        if (tr) dispatch(tr);
        return;
      }
      case "Delete": {
        e.preventDefault();
        const tr = deleteForward(state);
        if (tr) dispatch(tr);
        return;
      }
      case "Enter":
        e.preventDefault();
        dispatch(splitParagraph(state));
        return;
      case "Home": {
        e.preventDefault();
        const target = mod ? 1 : lineBoundsFor(getDisplayList(), state.selection.head)?.start;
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
    if (e.data) dispatch(insertText(getState(), e.data));
    clearBuffer();
  });

  textarea.addEventListener("input", () => {
    if (composing) return; // compositionend handles IME-committed text
    const text = textarea.value;
    if (text) dispatch(insertText(getState(), text));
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
    const { from, to } = state.selection;
    try {
      dispatch(state.tr.replace(from, to, slice));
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
