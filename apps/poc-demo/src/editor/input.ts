import type { EditorState, Transaction } from "prosemirror-state";
import { undo, redo } from "prosemirror-history";
import type { DisplayList } from "@blank-sheet/doc-core";
import { schema } from "./schema.js";
import {
  deleteBackward,
  deleteForward,
  insertText,
  moveHorizontal,
  setSelectionAt,
  splitParagraph,
  toggleMark,
} from "./state.js";
import { moveVertical } from "./hitTest.js";

export interface EditorController {
  textarea: HTMLTextAreaElement;
  focus(): void;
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
  dispatch: (tr: Transaction) => void,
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

  return {
    textarea,
    focus: () => textarea.focus(),
  };
}
