import { createLayoutCache, layoutDocument, loadFont, type DisplayList, type FontSet, type LoadedFont } from "@blank-sheet/doc-core";
import type { EditorState, Transaction } from "prosemirror-state";
import { renderToPdf } from "./pdfRenderer.js";
import { diffAgainstPdf } from "./diff.js";
import { buildStressTestParagraphs, FONT_OPTIONS, PAGE_STYLE, PARAGRAPHS, type FontOption } from "./fixture.js";
import { schema } from "./editor/schema.js";
import {
  createInitialState,
  headingLevelAt,
  isListActive,
  isMarkActive,
  paragraphRangeAt,
  setSelectionAt,
  toggleHeading,
  toggleList,
  toggleMark,
  wordRangeAt,
} from "./editor/state.js";
import { setupInput, type EditorController } from "./editor/input.js";
import { EditorOverlay } from "./editor/overlay.js";
import { caretRectFor, selectionRectsFor } from "./editor/caretGeometry.js";
import { hitTestPoint } from "./editor/hitTest.js";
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
const fontSelectEl = document.getElementById("fontSelect") as HTMLSelectElement;
const boldBtn = document.getElementById("boldBtn") as HTMLButtonElement;
const italicBtn = document.getElementById("italicBtn") as HTMLButtonElement;
const bulletListBtn = document.getElementById("bulletListBtn") as HTMLButtonElement;
const orderedListBtn = document.getElementById("orderedListBtn") as HTMLButtonElement;
const headingBtns: [number, HTMLButtonElement][] = [1, 2, 3, 4, 5, 6].map((level) => [
  level,
  document.getElementById(`h${level}Btn`) as HTMLButtonElement,
]);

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
  editorState = editorState.apply(tr);
  render();
  if (opts?.scrollCaret) overlay.scrollCaretIntoView();
  editorController?.syncSelection();
}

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
  const caret = caretRectFor(displayList, head, PAGE_STYLE);
  const selections = selectionRectsFor(displayList, from, to, PAGE_STYLE);
  overlay.render(caret, selections);

  boldBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.strong));
  italicBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.em));
  bulletListBtn.classList.toggle("active", isListActive(editorState, schema.nodes.bullet_list));
  orderedListBtn.classList.toggle("active", isListActive(editorState, schema.nodes.ordered_list));
  const activeHeadingLevel = headingLevelAt(editorState);
  for (const [level, btn] of headingBtns) btn.classList.toggle("active", activeHeadingLevel === level);

  resultEl.textContent = `${displayList.pages.length} page(s) — "${fontSet.regular.family}" (${currentFontOption.flavor}).`;
}

function handlePointer(e: MouseEvent): number | null {
  const el = (e.target as HTMLElement).closest(".page-wrapper") as HTMLDivElement | null;
  if (!el || !currentDisplayList) return null;
  const pageIndex = Number(el.dataset.pageIndex);
  const rect = el.getBoundingClientRect();
  const xPt = (e.clientX - rect.left) / CSS_PX_PER_PT;
  const yPt = (e.clientY - rect.top) / CSS_PX_PER_PT;
  return hitTestPoint(currentDisplayList, pageIndex, xPt, yPt);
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
    () => PAGE_STYLE,
    dispatch,
  );
  editorController = controller;

  render();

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

  let dragAnchor: number | null = null;
  pagesEl.addEventListener("mousedown", (e) => {
    const pos = handlePointer(e);
    if (pos === null) return;
    e.preventDefault();
    controller.focus();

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
    dispatch(setSelectionAt(editorState, pos, pos));

    const onMove = (ev: MouseEvent): void => {
      if (dragAnchor === null) return;
      const p = handlePointer(ev);
      if (p !== null) dispatch(setSelectionAt(editorState, dragAnchor, p));
    };
    const onUp = (): void => {
      dragAnchor = null;
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  cancelBtn.onclick = () => {
    activeAbortController?.abort();
  };

  stressTestBtn.onclick = () => {
    editorState = createInitialState(buildStressTestParagraphs());
    render();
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
