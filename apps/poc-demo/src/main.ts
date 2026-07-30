import {
  createLayoutCache,
  layoutDocument,
  loadFont,
  type DisplayList,
  type FontSet,
  type GlyphRunItem,
  type LoadedFont,
  type PageDisplayList,
} from "@blank-sheet/doc-core";
import type { EditorState, Transaction } from "prosemirror-state";
import { createPageCanvas } from "./canvasRenderer.js";
import { renderToPdf } from "./pdfRenderer.js";
import { diffAgainstPdf } from "./diff.js";
import { buildStressTestParagraphs, FONT_OPTIONS, PAGE_STYLE, PARAGRAPHS, type FontOption } from "./fixture.js";
import { schema } from "./editor/schema.js";
import { createInitialState, isMarkActive, setSelectionAt, toggleMark } from "./editor/state.js";
import { setupInput } from "./editor/input.js";
import { EditorOverlay } from "./editor/overlay.js";
import { caretRectFor, selectionRectsFor } from "./editor/caretGeometry.js";
import { hitTestPoint } from "./editor/hitTest.js";
import { CancelledError } from "./async.js";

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

const ON_SCREEN_PX_PER_PT = (window.devicePixelRatio || 1) * (96 / 72);
const CSS_PX_PER_PT = 96 / 72;

// Deliberately does NOT compare docPos/docPosStart/docPosEnd: those are
// absolute document positions, and inserting or deleting a single character
// anywhere shifts every trailing position by a constant amount, even when
// the actually-painted pixels (glyph ids, their x/y within the run, font,
// color) are pixel-for-pixel identical. canvasRenderer.ts's paint path
// never reads those position fields at all — they only matter to
// hit-testing/caret placement, which read straight from the fresh
// DisplayList regardless of whether a page's canvas gets repainted.
// Comparing them here would make almost every edit anywhere in the
// document mark almost every later page dirty, defeating the point.
function glyphRunsEqual(a: GlyphRunItem, b: GlyphRunItem): boolean {
  if (
    a.fontId !== b.fontId ||
    a.fontSizePt !== b.fontSizePt ||
    a.originX !== b.originX ||
    a.originY !== b.originY ||
    a.color.r !== b.color.r ||
    a.color.g !== b.color.g ||
    a.color.b !== b.color.b ||
    a.color.a !== b.color.a ||
    a.glyphs.length !== b.glyphs.length
  ) {
    return false;
  }
  for (let i = 0; i < a.glyphs.length; i++) {
    const ga = a.glyphs[i]!;
    const gb = b.glyphs[i]!;
    if (ga.glyphId !== gb.glyphId || ga.x !== gb.x || ga.y !== gb.y || ga.advance !== gb.advance) {
      return false;
    }
  }
  return true;
}

/**
 * Full structural comparison, not a cheap-but-lossy fingerprint — deep
 * comparing a page's worth of glyph numbers costs on the order of a
 * millisecond, negligible next to the many-hundred-millisecond canvas
 * repaint it lets us skip, so there's no reason to accept any correctness
 * risk to save time here.
 */
function pagesEqual(a: PageDisplayList, b: PageDisplayList): boolean {
  if (a.items.length !== b.items.length) return false;
  for (let i = 0; i < a.items.length; i++) {
    const x = a.items[i]!;
    const y = b.items[i]!;
    if (x.type !== y.type) return false;
    if (x.type === "glyphs" && y.type === "glyphs" && !glyphRunsEqual(x, y)) return false;
  }
  return true;
}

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
let previousDisplayList: DisplayList | null = null;
let previousWrappers: HTMLDivElement[] = [];
const layoutCache = createLayoutCache();
const overlay = new EditorOverlay();

let activeAbortController: AbortController | null = null;
function setBusy(busy: boolean): void {
  exportBtn.disabled = busy;
  diffBtn.disabled = busy;
  stressTestBtn.disabled = busy;
  fontSelectEl.disabled = busy;
  cancelBtn.hidden = !busy;
}

function dispatch(tr: Transaction): void {
  editorState = editorState.apply(tr);
  render();
}

function render(): void {
  const fontSet = currentFontSet;
  if (!fontSet) return;
  const fonts = fontsRecord(fontSet);
  const displayList = layoutDocument(editorState.doc, fontSet, PAGE_STYLE, layoutCache);
  currentDisplayList = displayList;

  // Reuse each page's existing canvas/wrapper untouched when its content is
  // byte-for-byte identical to last render — on a large document, a single
  // keystroke only ever changes the glyphs on the page(s) actually edited,
  // so repainting every page from scratch on every keystroke was the
  // dominant cost of the typing freeze (confirmed via CPU profiling).
  const wrappers: HTMLDivElement[] = [];
  for (const page of displayList.pages) {
    const prevPage = previousDisplayList?.pages[page.pageIndex];
    const prevWrapper = previousWrappers[page.pageIndex];
    if (prevPage && prevWrapper && pagesEqual(prevPage, page)) {
      wrappers.push(prevWrapper);
      continue;
    }

    const canvas = createPageCanvas(page, fonts, ON_SCREEN_PX_PER_PT);
    canvas.classList.add("page");
    const cssWidth = page.size.width * CSS_PX_PER_PT;
    const cssHeight = page.size.height * CSS_PX_PER_PT;
    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;

    const wrapper = document.createElement("div");
    wrapper.className = "page-wrapper";
    wrapper.dataset.pageIndex = String(page.pageIndex);
    wrapper.style.width = `${cssWidth}px`;
    wrapper.style.height = `${cssHeight}px`;
    wrapper.appendChild(canvas);
    wrappers.push(wrapper);
  }
  pagesEl.replaceChildren(...wrappers);
  previousDisplayList = displayList;
  previousWrappers = wrappers;
  overlay.setPageWrappers(wrappers);

  const { from, to, head } = editorState.selection;
  const caret = caretRectFor(displayList, head, PAGE_STYLE.lineHeightPt);
  const selections = selectionRectsFor(displayList, from, to, PAGE_STYLE.lineHeightPt);
  overlay.render(caret, selections);

  boldBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.strong));
  italicBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.em));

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
    () => PAGE_STYLE.lineHeightPt,
    dispatch,
  );

  render();

  boldBtn.onclick = () => {
    controller.focus();
    dispatch(toggleMark(editorState, schema.marks.strong));
  };
  italicBtn.onclick = () => {
    controller.focus();
    dispatch(toggleMark(editorState, schema.marks.em));
  };

  let dragAnchor: number | null = null;
  pagesEl.addEventListener("mousedown", (e) => {
    const pos = handlePointer(e);
    if (pos === null) return;
    e.preventDefault();
    controller.focus();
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
