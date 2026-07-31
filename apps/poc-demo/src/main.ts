import {
  createLayoutCache,
  layoutDocument,
  loadFont,
  MIN_TABLE_COLUMN_WIDTH_PT,
  type DisplayList,
  type FontSet,
  type LoadedFont,
} from "@blank-sheet/doc-core";
import type { EditorState, Transaction } from "prosemirror-state";
import { renderToPdf } from "./pdfRenderer.js";
import { diffAgainstPdf } from "./diff.js";
import { buildStressTestParagraphs, FONT_OPTIONS, PAGE_STYLE, PARAGRAPHS, type FontOption } from "./fixture.js";
import { schema } from "./editor/schema.js";
import {
  addColumnAfter,
  addRowAfter,
  createInitialState,
  createStateFromJSON,
  deleteColumn,
  deleteRow,
  deleteTable,
  headingLevelAt,
  insertTable,
  isInTable,
  isListActive,
  isMarkActive,
  lineHeightAt,
  paragraphRangeAt,
  setColumnWidths,
  setLineHeight,
  setSelectionAt,
  toggleHeading,
  toggleList,
  toggleMark,
  wordRangeAt,
} from "./editor/state.js";
import { setupInput, type EditorController } from "./editor/input.js";
import { EditorOverlay } from "./editor/overlay.js";
import { caretRectFor, selectionRectsFor } from "./editor/caretGeometry.js";
import { findColumnResizeTarget, hitTestPoint } from "./editor/hitTest.js";
import { recorder } from "./editor/recorder.js";
import { CancelledError } from "./async.js";
import { PageScheduler } from "./pageScheduler.js";

const pagesEl = document.getElementById("pages") as HTMLDivElement;
const resultEl = document.getElementById("result") as HTMLSpanElement;
const diffOutputEl = document.getElementById("diffOutput") as HTMLDivElement;
const diffSummaryEl = document.getElementById("diffSummary") as HTMLDivElement;
const exportBtn = document.getElementById("exportBtn") as HTMLButtonElement;
const diffBtn = document.getElementById("diffBtn") as HTMLButtonElement;
const cancelBtn = document.getElementById("cancelBtn") as HTMLButtonElement;
const stressTestBtn = document.getElementById("stressTestBtn") as HTMLButtonElement;
const dumpActionsBtn = document.getElementById("dumpActionsBtn") as HTMLButtonElement;
const fontSelectEl = document.getElementById("fontSelect") as HTMLSelectElement;
const lineHeightSelectEl = document.getElementById("lineHeightSelect") as HTMLSelectElement;
const boldBtn = document.getElementById("boldBtn") as HTMLButtonElement;
const italicBtn = document.getElementById("italicBtn") as HTMLButtonElement;
const bulletListBtn = document.getElementById("bulletListBtn") as HTMLButtonElement;
const orderedListBtn = document.getElementById("orderedListBtn") as HTMLButtonElement;
const headingBtns: [number, HTMLButtonElement][] = [1, 2, 3, 4, 5, 6].map((level) => [
  level,
  document.getElementById(`h${level}Btn`) as HTMLButtonElement,
]);
const insertTableBtn = document.getElementById("insertTableBtn") as HTMLButtonElement;
const addRowBtn = document.getElementById("addRowBtn") as HTMLButtonElement;
const addColumnBtn = document.getElementById("addColumnBtn") as HTMLButtonElement;
const deleteRowBtn = document.getElementById("deleteRowBtn") as HTMLButtonElement;
const deleteColumnBtn = document.getElementById("deleteColumnBtn") as HTMLButtonElement;
const deleteTableBtn = document.getElementById("deleteTableBtn") as HTMLButtonElement;

const ON_SCREEN_PX_PER_PT = (window.devicePixelRatio || 1) * (96 / 72);
const CSS_PX_PER_PT = 96 / 72;

function fontsRecord(fontSet: FontSet): Record<string, LoadedFont> {
  return {
    [fontSet.regular.id]: fontSet.regular,
    [fontSet.bold.id]: fontSet.bold,
    [fontSet.italic.id]: fontSet.italic,
    [fontSet.boldItalic.id]: fontSet.boldItalic,
  };
}

const fontSetCache = new Map<string, Promise<FontSet>>();
function getFontSet(option: FontOption): Promise<FontSet> {
  let pending = fontSetCache.get(option.id);
  if (!pending) {
    pending = (async () => {
      const [regular, bold, italic, boldItalic] = await Promise.all([
        loadFont(`${option.id}-regular`, option.family, option.urls.regular),
        loadFont(`${option.id}-bold`, option.family, option.urls.bold),
        loadFont(`${option.id}-italic`, option.family, option.urls.italic),
        loadFont(`${option.id}-bold-italic`, option.family, option.urls.boldItalic),
      ]);
      return { regular, bold, italic, boldItalic };
    })();
    fontSetCache.set(option.id, pending);
  }
  return pending;
}

const firstFontOption = FONT_OPTIONS[0];
if (!firstFontOption) throw new Error("No font options configured");

let currentFontOption: FontOption = firstFontOption;
let currentFontSet: FontSet | null = null;
let editorState: EditorState = createInitialState(PARAGRAPHS);
let currentDisplayList: DisplayList | null = null;
const layoutCache = createLayoutCache();
const overlay = new EditorOverlay();
const pageScheduler = new PageScheduler(pagesEl, CSS_PX_PER_PT, ON_SCREEN_PX_PER_PT);
recorder.init(() => editorState);

let activeAbortController: AbortController | null = null;
function setBusy(busy: boolean): void {
  exportBtn.disabled = busy;
  diffBtn.disabled = busy;
  stressTestBtn.disabled = busy;
  fontSelectEl.disabled = busy;
  cancelBtn.hidden = !busy;
}

// Assigned once setupInput() runs, in main(). Mouse-driven selection
// (dragAnchor click/drag, and the double/triple-click word/paragraph
// selection below) dispatches through this module's own dispatch(), which
// is distinct from the dispatch wrapper closed over inside setupInput() —
// only that inner wrapper mirrors the selection into the hidden textarea's
// DOM selection, which is what makes native copy/cut reliably fire. So
// this dispatch() needs to do the same sync itself for mouse-driven
// selection changes to be copy-reliable.
let editorController: EditorController | null = null;

// `scrollCaret` defaults to false: this function backs both mouse-driven
// selection/toolbar dispatches (called directly, below) and every
// keyboard-driven dispatch (via the `rawDispatch` passed into setupInput,
// which opts in explicitly) — see EditorOverlay.scrollCaretIntoView's own
// comment for why mouse-driven dispatches must never opt in.
function dispatch(tr: Transaction, opts?: { scrollCaret?: boolean }): void {
  const selectionBefore = editorState.selection.toJSON();
  editorState = editorState.apply(tr);
  recorder.recordTransaction(tr, selectionBefore, editorState);
  render();
  if (opts?.scrollCaret) overlay.scrollCaretIntoView();
  editorController?.syncSelection();
}

/** Whole-document swap chokepoint — shared by stressTestBtn and the debug replay hook below, so both correctly notify the recorder (a direct `editorState = ...` assignment would silently invalidate every checkpoint before it). */
function loadDocument(state: EditorState): void {
  editorState = state;
  recorder.recordDocReset(editorState);
  render();
  editorController?.syncSelection();
}

declare global {
  interface Window {
    /** Loads an arbitrary document/selection, bypassing the transaction pipeline. Used by e2e/replay-recording.spec.ts to seed a fresh instance from a recorder dump's checkpoint. */
    __blankSheetLoadDebugState: (doc: unknown, selection?: unknown) => void;
  }
}
window.__blankSheetLoadDebugState = (doc, selection) => loadDocument(createStateFromJSON(doc, selection));

function render(): void {
  const fontSet = currentFontSet;
  if (!fontSet) return;
  const fonts = fontsRecord(fontSet);
  const displayList = layoutDocument(editorState.doc, fontSet, PAGE_STYLE, layoutCache);
  currentDisplayList = displayList;

  // Repaints only the page(s) actually on screen synchronously; pages
  // off-screen keep showing their last-known (still correct) content and
  // catch up progressively in the background — see pageScheduler.ts for
  // why this is necessary even with cheap per-page repaints (Enter/line-
  // wrap genuinely changes every downstream page's content, and repainting
  // all of them synchronously doesn't scale with document length).
  const wrappers = pageScheduler.render(displayList, fonts);
  overlay.setPageWrappers(wrappers);

  const { from, to, head } = editorState.selection;
  const caret = caretRectFor(displayList, head);
  const selections = selectionRectsFor(displayList, from, to);
  overlay.render(caret, selections);

  boldBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.strong));
  italicBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.em));
  bulletListBtn.classList.toggle("active", isListActive(editorState, schema.nodes.bullet_list));
  orderedListBtn.classList.toggle("active", isListActive(editorState, schema.nodes.ordered_list));
  const activeHeadingLevel = headingLevelAt(editorState);
  for (const [level, btn] of headingBtns) btn.classList.toggle("active", activeHeadingLevel === level);
  lineHeightSelectEl.value = String(lineHeightAt(editorState));
  const inTable = isInTable(editorState);
  addRowBtn.disabled = !inTable;
  addColumnBtn.disabled = !inTable;
  deleteRowBtn.disabled = !inTable;
  deleteColumnBtn.disabled = !inTable;
  deleteTableBtn.disabled = !inTable;

  resultEl.textContent = `${displayList.pages.length} page(s) — "${fontSet.regular.family}" (${currentFontOption.flavor}).`;
}

interface PageRelativePoint {
  pageIndex: number;
  xPt: number;
  yPt: number;
}

/** Page-relative point (in points) for a mouse event over any `.page-wrapper` — the shared geometry step behind both text hit-testing (`handlePointer`) and column-resize hit-testing (`findColumnResizeTarget`), which need the same point but not the same downstream lookup. */
function pageRelativePoint(e: MouseEvent): PageRelativePoint | null {
  const el = (e.target as HTMLElement).closest(".page-wrapper") as HTMLDivElement | null;
  if (!el || !currentDisplayList) return null;
  const pageIndex = Number(el.dataset.pageIndex);
  const rect = el.getBoundingClientRect();
  return { pageIndex, xPt: (e.clientX - rect.left) / CSS_PX_PER_PT, yPt: (e.clientY - rect.top) / CSS_PX_PER_PT };
}

interface PointerHit extends PageRelativePoint {
  pos: number;
}

/** Returns the page-relative point alongside the resolved doc position — one hit-test now serves both the caller's own selection logic and the recorder's `pointerdown`/`pointermove` entries, instead of computing the point twice. */
function handlePointer(e: MouseEvent): PointerHit | null {
  const p = pageRelativePoint(e);
  if (!p || !currentDisplayList) return null;
  const pos = hitTestPoint(currentDisplayList, p.pageIndex, p.xPt, p.yPt);
  return { ...p, pos };
}

/**
 * Adjusts `startColWidths[colIndex]`/`[colIndex + 1]` by `deltaXPt` (growing
 * one, shrinking the other by the same amount — the table's total width
 * never changes), clamped so neither side goes below
 * `MIN_TABLE_COLUMN_WIDTH_PT`.
 */
function clampColumnResize(startColWidths: number[], colIndex: number, deltaXPt: number): number[] {
  const left = startColWidths[colIndex]!;
  const right = startColWidths[colIndex + 1]!;
  const clampedDelta = Math.max(MIN_TABLE_COLUMN_WIDTH_PT - left, Math.min(right - MIN_TABLE_COLUMN_WIDTH_PT, deltaXPt));
  const result = [...startColWidths];
  result[colIndex] = left + clampedDelta;
  result[colIndex + 1] = right - clampedDelta;
  return result;
}

async function main(): Promise<void> {
  for (const option of FONT_OPTIONS) {
    const el = document.createElement("option");
    el.value = option.id;
    el.textContent = `${option.family} — ${option.flavor}`;
    fontSelectEl.appendChild(el);
  }
  fontSelectEl.value = currentFontOption.id;

  fontSelectEl.onchange = async () => {
    const option = FONT_OPTIONS.find((o) => o.id === fontSelectEl.value);
    if (!option) return;
    currentFontOption = option;
    resultEl.textContent = `Loading "${option.family}"…`;
    currentFontSet = await getFontSet(option);
    render();
  };

  currentFontSet = await getFontSet(currentFontOption);

  const controller = setupInput(
    () => editorState,
    () => {
      if (!currentDisplayList) throw new Error("Display list not ready");
      return currentDisplayList;
    },
    dispatch,
  );
  editorController = controller;

  // The caret should only blink while the hidden textarea genuinely has
  // DOM focus, not just whenever there's a caret position to render —
  // otherwise it blinks on page load before the user has ever clicked in.
  controller.textarea.addEventListener("focus", () => overlay.setFocused(true));
  controller.textarea.addEventListener("blur", () => overlay.setFocused(false));

  render();

  // One delegated, capture-phase listener for every editing-relevant
  // toolbar button, rather than a recorder.recordClick(...) call added to
  // each button's own handler below. Capture phase matters: a bubble-phase
  // listener fires after the button's own onclick (target-phase fires
  // before ancestor bubble-phase), which would record the click AFTER the
  // transaction it caused, inverting the causal order the dump is meant to
  // show. data-recorder-skip is a blocklist, not an allowlist — a missed
  // exclusion just adds one harmless extra entry; a missed inclusion would
  // silently create a replay gap, a worse failure mode.
  document.getElementById("toolbar")!.addEventListener(
    "click",
    (e) => {
      const target = e.target as HTMLElement;
      if (target.closest("[data-recorder-skip]")) return;
      if (target.id) recorder.recordClick(target.id);
    },
    { capture: true },
  );
  // Companion to the click listener above, for <select> controls that are
  // real document state (lineHeight) rather than app-only UI state (font).
  // A <select> can't be replayed by clicking it in a browser-driven test
  // (that just opens/closes the native dropdown) — it needs its chosen
  // value, hence a distinct "select" entry/method rather than reusing
  // recordClick. Same capture-phase-on-the-ancestor reasoning as the click
  // listener: fires before the select's own onchange, so the recorded
  // entry precedes the transaction it caused.
  document.getElementById("toolbar")!.addEventListener(
    "change",
    (e) => {
      const target = e.target as HTMLElement;
      if (target.closest("[data-recorder-skip]")) return;
      if (target instanceof HTMLSelectElement && target.id) recorder.recordSelect(target.id, target.value);
    },
    { capture: true },
  );

  boldBtn.onclick = () => {
    controller.focus();
    dispatch(toggleMark(editorState, schema.marks.strong));
  };
  italicBtn.onclick = () => {
    controller.focus();
    dispatch(toggleMark(editorState, schema.marks.em));
  };
  bulletListBtn.onclick = () => {
    controller.focus();
    toggleList(editorState, dispatch, schema.nodes.bullet_list, schema.nodes.list_item);
  };
  orderedListBtn.onclick = () => {
    controller.focus();
    toggleList(editorState, dispatch, schema.nodes.ordered_list, schema.nodes.list_item);
  };
  for (const [level, btn] of headingBtns) {
    btn.onclick = () => {
      controller.focus();
      toggleHeading(editorState, dispatch, level);
    };
  }
  lineHeightSelectEl.onchange = () => {
    controller.focus();
    setLineHeight(editorState, dispatch, Number(lineHeightSelectEl.value));
  };
  insertTableBtn.onclick = () => {
    controller.focus();
    insertTable(editorState, dispatch);
  };
  addRowBtn.onclick = () => {
    controller.focus();
    addRowAfter(editorState, dispatch);
  };
  addColumnBtn.onclick = () => {
    controller.focus();
    addColumnAfter(editorState, dispatch);
  };
  deleteRowBtn.onclick = () => {
    controller.focus();
    deleteRow(editorState, dispatch);
  };
  deleteColumnBtn.onclick = () => {
    controller.focus();
    deleteColumn(editorState, dispatch);
  };
  deleteTableBtn.onclick = () => {
    controller.focus();
    deleteTable(editorState, dispatch);
  };

  let dragAnchor: number | null = null;
  // Shared with the hover-cursor listener below, so it doesn't fight an
  // in-progress drag's own cursor/listener state.
  let isDragging = false;

  pagesEl.addEventListener("mousedown", (e) => {
    const point = pageRelativePoint(e);
    const resizeTarget = point && currentDisplayList ? findColumnResizeTarget(currentDisplayList, editorState.doc, point.pageIndex, point.xPt, point.yPt) : null;
    if (point && resizeTarget) {
      e.preventDefault();
      controller.focus();
      recorder.recordPointerDown(point.pageIndex, point.xPt, point.yPt, e.detail);
      isDragging = true;
      const { tablePos, colIndex, startColWidths } = resizeTarget;
      const startXPt = point.xPt;

      const onMove = (ev: MouseEvent): void => {
        const p = pageRelativePoint(ev);
        if (p === null) return;
        recorder.recordPointerMove(p.pageIndex, p.xPt, p.yPt);
        const newColWidths = clampColumnResize(startColWidths, colIndex, p.xPt - startXPt);
        setColumnWidths(editorState, dispatch, tablePos, newColWidths);
      };
      const onUp = (): void => {
        isDragging = false;
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
      return;
    }

    const hit = handlePointer(e);
    if (hit === null) return;
    e.preventDefault();
    controller.focus();
    recorder.recordPointerDown(hit.pageIndex, hit.xPt, hit.yPt, e.detail);
    const pos = hit.pos;

    // MouseEvent.detail is the browser's native multi-click counter
    // (time/distance-threshold based) — 2 for double-click, 3+ for a real
    // triple-or-more click within that threshold. >= 3 (not === 3) so a
    // rapid 4th/5th+ click stays on paragraph-select instead of falling
    // through to start a fresh drag-selection mid-sequence.
    if (e.detail >= 3) {
      const { from, to } = paragraphRangeAt(editorState, pos);
      dispatch(setSelectionAt(editorState, from, to));
      return;
    }
    if (e.detail === 2) {
      const { from, to } = wordRangeAt(editorState, pos);
      dispatch(setSelectionAt(editorState, from, to));
      return;
    }

    dragAnchor = pos;
    isDragging = true;
    dispatch(setSelectionAt(editorState, pos, pos));

    const onMove = (ev: MouseEvent): void => {
      if (dragAnchor === null) return;
      const p = handlePointer(ev);
      if (p !== null) {
        recorder.recordPointerMove(p.pageIndex, p.xPt, p.yPt);
        dispatch(setSelectionAt(editorState, dragAnchor, p.pos));
      }
    };
    const onUp = (): void => {
      dragAnchor = null;
      isDragging = false;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  // Sets the cursor directly on the hovered canvas (an inline style, so it
  // overrides that canvas's own CSS `cursor: text` rule) rather than on
  // `pagesEl` — a cursor set on an ancestor has no visible effect once a
  // descendant declares its own `cursor`, which `canvas.page` does.
  pagesEl.addEventListener("mousemove", (e) => {
    if (isDragging) return;
    const canvasEl = e.target instanceof HTMLCanvasElement ? e.target : null;
    if (!canvasEl) return;
    const point = pageRelativePoint(e);
    const target = point && currentDisplayList ? findColumnResizeTarget(currentDisplayList, editorState.doc, point.pageIndex, point.xPt, point.yPt) : null;
    canvasEl.style.cursor = target ? "col-resize" : "";
  });

  cancelBtn.onclick = () => {
    activeAbortController?.abort();
  };

  stressTestBtn.onclick = () => {
    loadDocument(createInitialState(buildStressTestParagraphs()));
  };

  dumpActionsBtn.onclick = () => {
    const dump = recorder.dump(() => editorState);
    const blob = new Blob([JSON.stringify(dump)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `recording-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    a.click();
    URL.revokeObjectURL(url);
    resultEl.textContent = `Dumped ${dump.entries.length} recorded action(s)${dump.warning ? ` — WARNING: ${dump.warning}` : ""}.`;
  };

  exportBtn.onclick = async () => {
    if (!currentDisplayList || !currentFontSet) return;
    const controller = new AbortController();
    activeAbortController = controller;
    setBusy(true);
    try {
      const fonts = fontsRecord(currentFontSet);
      const pdfBytes = await renderToPdf(currentDisplayList, fonts, {
        signal: controller.signal,
        onProgress: ({ done, total }) => {
          resultEl.textContent = `Exporting PDF… page ${done} / ${total}`;
        },
      });
      const blob = new Blob([pdfBytes as BlobPart], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "poc-export.pdf";
      a.click();
      URL.revokeObjectURL(url);
      resultEl.textContent = `Exported PDF (${currentDisplayList.pages.length} pages, ${pdfBytes.byteLength} bytes).`;
    } catch (err) {
      if (err instanceof CancelledError) {
        resultEl.textContent = "Export cancelled.";
      } else {
        throw err;
      }
    } finally {
      activeAbortController = null;
      setBusy(false);
    }
  };

  diffBtn.onclick = async () => {
    if (!currentDisplayList || !currentFontSet) return;
    const displayList = currentDisplayList;
    const controller = new AbortController();
    activeAbortController = controller;
    setBusy(true);
    diffOutputEl.innerHTML = "";
    diffSummaryEl.textContent = "";
    try {
      const fonts = fontsRecord(currentFontSet);
      const pdfBytes = await renderToPdf(displayList, fonts, {
        signal: controller.signal,
        onProgress: ({ done, total }) => {
          resultEl.textContent = `Exporting PDF for diff check… page ${done} / ${total}`;
        },
      });
      const report = await diffAgainstPdf(displayList, fonts, pdfBytes, {
        signal: controller.signal,
        onProgress: ({ done, total }) => {
          resultEl.textContent = `Running diff check… page ${done} / ${total}`;
        },
      });

      let worst = 0;
      for (const s of report.summaries) worst = Math.max(worst, s.mismatchRatio);

      for (const r of report.details) {
        const wrap = document.createElement("div");
        const label = document.createElement("div");
        label.className = "diffLabel";
        label.textContent = `page ${r.pageIndex + 1}: ${(r.mismatchRatio * 100).toFixed(3)}% mismatched pixels`;
        r.diffCanvas.style.width = `${r.width / 2}px`;
        r.diffCanvas.style.height = `${r.height / 2}px`;
        wrap.appendChild(r.diffCanvas);
        wrap.appendChild(label);
        diffOutputEl.appendChild(wrap);
      }

      diffSummaryEl.textContent =
        `${report.summaries.length} page(s) summarized; showing bitmap detail for the worst ${report.details.length}.\n` +
        [...report.summaries]
          .sort((a, b) => b.mismatchRatio - a.mismatchRatio)
          .slice(0, 5)
          .map((s) => `  page ${s.pageIndex + 1}: ${(s.mismatchRatio * 100).toFixed(3)}%`)
          .join("\n");

      resultEl.textContent =
        `Diff complete across ${report.summaries.length} page(s). Worst-page mismatch: ${(worst * 100).toFixed(3)}% ` +
        `(expect a small nonzero value from antialiasing fuzz, not exactly 0%).`;
    } catch (err) {
      if (err instanceof CancelledError) {
        resultEl.textContent = "Diff check cancelled.";
      } else {
        throw err;
      }
    } finally {
      activeAbortController = null;
      setBusy(false);
    }
  };
}

main().catch((err) => {
  console.error(err);
  resultEl.textContent = `Error: ${err instanceof Error ? err.message : String(err)}`;
});
