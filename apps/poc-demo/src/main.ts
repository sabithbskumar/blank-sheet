import {
  createLayoutCache,
  layoutDocument,
  loadFont,
  MIN_TABLE_COLUMN_WIDTH_PT,
  type DisplayList,
  type FamilyFontSets,
  type FontSet,
  type LoadedFont,
} from "@blank-sheet/doc-core";
import mammoth from "mammoth";
import { marked } from "marked";
import type { EditorState, Transaction } from "prosemirror-state";
import { renderToPdf } from "./pdfRenderer.js";
import { diffAgainstPdf } from "./diff.js";
import { buildStressTestParagraphs, FONT_OPTIONS, TYPOGRAPHY_STYLE, PARAGRAPHS, type FontOption } from "./fixture.js";
import { buildPageStyle, clampMargin, type Orientation, type PageSizeId } from "./pageSettings.js";
import { schema } from "./editor/schema.js";
import {
  addColumnAfter,
  addRowAfter,
  alignAt,
  colorAt,
  createInitialState,
  createStateFromJSON,
  createStateFromNodes,
  deleteColumn,
  deleteRow,
  deleteTable,
  findTableLocationAt,
  fontFamilyAt,
  fontSizeAt,
  footerTextAt,
  headingLevelAt,
  indentAt,
  insertHorizontalRule,
  insertImage,
  insertPageBreak,
  insertTable,
  isInTable,
  isListActive,
  isMarkActive,
  lineHeightAt,
  listDepthAt,
  marginAt,
  mergeCells,
  orientationAt,
  pageSizeAt,
  paragraphRangeAt,
  setAlign,
  setCellSelection,
  setColor,
  setColumnWidths,
  setFontFamily,
  setFontSize,
  setFooterText,
  setIndent,
  setLineHeight,
  setMargin,
  setOrientation,
  setPageSize,
  setSelectionAt,
  setTabStops,
  splitCell,
  tabStopsAt,
  toggleHeading,
  toggleList,
  toggleMark,
  wordRangeAt,
  type AlignValue,
  type ImageAttrs,
  type IndentValue,
  type TableLocation,
} from "./editor/state.js";
import { setupInput, type EditorController } from "./editor/input.js";
import { findMatches, type TextMatch } from "./editor/find.js";
import { buildToc } from "./editor/toc.js";
import { EditorOverlay } from "./editor/overlay.js";
import { Ruler } from "./editor/ruler.js";
import { allRunsInOrder, caretRectFor, cellSelectionRectsFor, gapCursorRectFor, selectionRectsFor, spellcheckRectsFor } from "./editor/caretGeometry.js";
import { CellSelection } from "./editor/cellSelection.js";
import { GapCursor } from "./editor/gapCursor.js";
import { findMisspellings, loadSpellChecker, resetMisspellingCache } from "./editor/spellcheck.js";
import type NSpell from "nspell";
import { getCssPxPerPt, getOnScreenPxPerPt, setZoom } from "./editor/zoom.js";
import { parseHtmlToNodes, parseHtmlToSlice, parsePlainTextToSlice, serializeDocToHtml } from "./editor/clipboard.js";
import { convertOdtToHtml } from "./editor/odtImport.js";
import { serializeDocToMarkdown } from "./editor/markdown.js";
import { serializeDocToOdt } from "./editor/odtExport.js";
import { serializeDocToDocx } from "./editor/docxExport.js";
import { findColumnResizeTarget, hitTestPoint } from "./editor/hitTest.js";
import { recorder } from "./editor/recorder.js";
import { CancelledError } from "./async.js";
import { PageScheduler } from "./pageScheduler.js";

const pagesEl = document.getElementById("pages") as HTMLDivElement;
const resultEl = document.getElementById("result") as HTMLSpanElement;
const diffOutputEl = document.getElementById("diffOutput") as HTMLDivElement;
const diffSummaryEl = document.getElementById("diffSummary") as HTMLDivElement;
const saveBtn = document.getElementById("saveBtn") as HTMLButtonElement;
const openBtn = document.getElementById("openBtn") as HTMLButtonElement;
const openFileInput = document.getElementById("openFileInput") as HTMLInputElement;
const importDocxBtn = document.getElementById("importDocxBtn") as HTMLButtonElement;
const importDocxFileInput = document.getElementById("importDocxFileInput") as HTMLInputElement;
const importOdtBtn = document.getElementById("importOdtBtn") as HTMLButtonElement;
const importOdtFileInput = document.getElementById("importOdtFileInput") as HTMLInputElement;
const importMdBtn = document.getElementById("importMdBtn") as HTMLButtonElement;
const importMdFileInput = document.getElementById("importMdFileInput") as HTMLInputElement;
const uploadFontBtn = document.getElementById("uploadFontBtn") as HTMLButtonElement;
const uploadFontFileInput = document.getElementById("uploadFontFileInput") as HTMLInputElement;
const exportBtn = document.getElementById("exportBtn") as HTMLButtonElement;
const exportHtmlBtn = document.getElementById("exportHtmlBtn") as HTMLButtonElement;
const exportMdBtn = document.getElementById("exportMdBtn") as HTMLButtonElement;
const exportOdtBtn = document.getElementById("exportOdtBtn") as HTMLButtonElement;
const exportDocxBtn = document.getElementById("exportDocxBtn") as HTMLButtonElement;
const diffBtn = document.getElementById("diffBtn") as HTMLButtonElement;
const cancelBtn = document.getElementById("cancelBtn") as HTMLButtonElement;
const stressTestBtn = document.getElementById("stressTestBtn") as HTMLButtonElement;
const dumpActionsBtn = document.getElementById("dumpActionsBtn") as HTMLButtonElement;
const fontSelectEl = document.getElementById("fontSelect") as HTMLSelectElement;
const fontSizeSelectEl = document.getElementById("fontSizeSelect") as HTMLSelectElement;
const lineHeightSelectEl = document.getElementById("lineHeightSelect") as HTMLSelectElement;
const boldBtn = document.getElementById("boldBtn") as HTMLButtonElement;
const italicBtn = document.getElementById("italicBtn") as HTMLButtonElement;
const underlineBtn = document.getElementById("underlineBtn") as HTMLButtonElement;
const strikeBtn = document.getElementById("strikeBtn") as HTMLButtonElement;
const superscriptBtn = document.getElementById("superscriptBtn") as HTMLButtonElement;
const subscriptBtn = document.getElementById("subscriptBtn") as HTMLButtonElement;
const allCapsBtn = document.getElementById("allCapsBtn") as HTMLButtonElement;
const smallCapsBtn = document.getElementById("smallCapsBtn") as HTMLButtonElement;
const colorInputEl = document.getElementById("colorInput") as HTMLInputElement;
const bulletListBtn = document.getElementById("bulletListBtn") as HTMLButtonElement;
const orderedListBtn = document.getElementById("orderedListBtn") as HTMLButtonElement;
const headingBtns: [number, HTMLButtonElement][] = [1, 2, 3, 4, 5, 6].map((level) => [
  level,
  document.getElementById(`h${level}Btn`) as HTMLButtonElement,
]);
const alignBtns: [AlignValue, HTMLButtonElement][] = [
  ["left", document.getElementById("alignLeftBtn") as HTMLButtonElement],
  ["center", document.getElementById("alignCenterBtn") as HTMLButtonElement],
  ["right", document.getElementById("alignRightBtn") as HTMLButtonElement],
  ["justify", document.getElementById("alignJustifyBtn") as HTMLButtonElement],
];
const insertTableBtn = document.getElementById("insertTableBtn") as HTMLButtonElement;
const insertHrBtn = document.getElementById("insertHrBtn") as HTMLButtonElement;
const insertPageBreakBtn = document.getElementById("insertPageBreakBtn") as HTMLButtonElement;
const insertImageBtn = document.getElementById("insertImageBtn") as HTMLButtonElement;
const insertImageFileInput = document.getElementById("insertImageFileInput") as HTMLInputElement;
const addRowBtn = document.getElementById("addRowBtn") as HTMLButtonElement;
const addColumnBtn = document.getElementById("addColumnBtn") as HTMLButtonElement;
const deleteRowBtn = document.getElementById("deleteRowBtn") as HTMLButtonElement;
const deleteColumnBtn = document.getElementById("deleteColumnBtn") as HTMLButtonElement;
const deleteTableBtn = document.getElementById("deleteTableBtn") as HTMLButtonElement;
const zoomSelectEl = document.getElementById("zoomSelect") as HTMLSelectElement;
const contextMenuEl = document.getElementById("contextMenu") as HTMLDivElement;
const ctxCutBtn = document.getElementById("ctxCutBtn") as HTMLButtonElement;
const ctxCopyBtn = document.getElementById("ctxCopyBtn") as HTMLButtonElement;
const ctxPasteBtn = document.getElementById("ctxPasteBtn") as HTMLButtonElement;
const ctxBoldBtn = document.getElementById("ctxBoldBtn") as HTMLButtonElement;
const ctxItalicBtn = document.getElementById("ctxItalicBtn") as HTMLButtonElement;
const ctxTableSep = document.getElementById("ctxTableSep") as HTMLElement;
const ctxAddRowBtn = document.getElementById("ctxAddRowBtn") as HTMLButtonElement;
const ctxAddColumnBtn = document.getElementById("ctxAddColumnBtn") as HTMLButtonElement;
const ctxDeleteRowBtn = document.getElementById("ctxDeleteRowBtn") as HTMLButtonElement;
const ctxDeleteColumnBtn = document.getElementById("ctxDeleteColumnBtn") as HTMLButtonElement;
const ctxDeleteTableBtn = document.getElementById("ctxDeleteTableBtn") as HTMLButtonElement;
const ctxMergeCellsBtn = document.getElementById("ctxMergeCellsBtn") as HTMLButtonElement;
const ctxSplitCellBtn = document.getElementById("ctxSplitCellBtn") as HTMLButtonElement;
const ctxTableBtns = [ctxAddRowBtn, ctxAddColumnBtn, ctxDeleteRowBtn, ctxDeleteColumnBtn, ctxDeleteTableBtn, ctxMergeCellsBtn, ctxSplitCellBtn];
const spellMenuEl = document.getElementById("spellMenu") as HTMLDivElement;
const pageSettingsBtn = document.getElementById("pageSettingsBtn") as HTMLButtonElement;
const pageSettingsPanelEl = document.getElementById("pageSettingsPanel") as HTMLDivElement;
const pageSettingsCloseBtn = document.getElementById("pageSettingsCloseBtn") as HTMLButtonElement;
const pageSizeSelectEl = document.getElementById("pageSizeSelect") as HTMLSelectElement;
const orientationSelectEl = document.getElementById("orientationSelect") as HTMLSelectElement;
const marginTopInputEl = document.getElementById("marginTopInput") as HTMLInputElement;
const marginRightInputEl = document.getElementById("marginRightInput") as HTMLInputElement;
const marginBottomInputEl = document.getElementById("marginBottomInput") as HTMLInputElement;
const marginLeftInputEl = document.getElementById("marginLeftInput") as HTMLInputElement;
const footerTextInputEl = document.getElementById("footerTextInput") as HTMLInputElement;
const findBtn = document.getElementById("findBtn") as HTMLButtonElement;
const findBarEl = document.getElementById("findBar") as HTMLDivElement;
const tocBtn = document.getElementById("tocBtn") as HTMLButtonElement;
const tocSidebarEl = document.getElementById("tocSidebar") as HTMLDivElement;
const tocCloseBtn = document.getElementById("tocCloseBtn") as HTMLButtonElement;
const tocListEl = document.getElementById("tocList") as HTMLDivElement;
// The CSS stylesheet is what actually hides it initially (`#tocSidebar {
// display: none }` in index.html) — `.style.display` (inline) starts out
// as "" until first set here, not "none", which would otherwise fool both
// render()'s visibility gate and the toggle logic below on their very
// first read.
tocSidebarEl.style.display = "none";
const findInputEl = document.getElementById("findInput") as HTMLInputElement;
const findCountEl = document.getElementById("findCount") as HTMLSpanElement;
const findPrevBtn = document.getElementById("findPrevBtn") as HTMLButtonElement;
const findNextBtn = document.getElementById("findNextBtn") as HTMLButtonElement;
const replaceInputEl = document.getElementById("replaceInput") as HTMLInputElement;
const replaceBtn = document.getElementById("replaceBtn") as HTMLButtonElement;
const replaceAllBtn = document.getElementById("replaceAllBtn") as HTMLButtonElement;
const findCloseBtn = document.getElementById("findCloseBtn") as HTMLButtonElement;

/** TYPOGRAPHY_STYLE.color (0-1 float RGBA) to the 6-digit lowercase hex `<input type="color">` needs — the body default `colorAt`/setColor's mark attr never has to represent, since "no mark" already means this. */
const BODY_COLOR_HEX = `#${[TYPOGRAPHY_STYLE.color.r, TYPOGRAPHY_STYLE.color.g, TYPOGRAPHY_STYLE.color.b]
  .map((c) =>
    Math.round(c * 255)
      .toString(16)
      .padStart(2, "0"),
  )
  .join("")}`;

/** Bumped whenever the shape Save writes (and Open must accept) changes in a non-backwards-compatible way. */
const SAVE_FORMAT_VERSION = 1;

/** Flattens every loaded family's four faces, plus every fallback tier's own four faces, into one lookup keyed by the font id each GlyphRunItem/FooterGlyphRunItem carries — renderers/exporters never need to know which family (or fallback tier) a given fontId belongs to, only that it's in here. Every call site must pass the same fallback tiers used for layout, or fallback glyphs render fine on-screen (a live LoadedFont object) but silently disappear from that call site's PDF (embedFont only embeds what's in this record). */
function fontsRecord(fontSets: FamilyFontSets, fallbacks: FontSet[]): Record<string, LoadedFont> {
  const out: Record<string, LoadedFont> = {};
  for (const fontSet of [...Object.values(fontSets), ...fallbacks]) {
    out[fontSet.regular.id] = fontSet.regular;
    out[fontSet.bold.id] = fontSet.bold;
    out[fontSet.italic.id] = fontSet.italic;
    out[fontSet.boldItalic.id] = fontSet.boldItalic;
  }
  return out;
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

/** Loads Noto Sans directly by file path, deliberately not going through FontOption/getFontSet — those specifically back the user-facing font-family picker, and the fallback font must never appear there (see fixture.ts's FONT_OPTIONS and index.html's font-family <select>, neither of which reference this). */
function loadFallbackFontSet(): Promise<FontSet> {
  return (async () => {
    const [regular, bold, italic, boldItalic] = await Promise.all([
      loadFont("noto-sans-fallback-regular", "Noto Sans", "/fonts/NotoSans-Regular.ttf"),
      loadFont("noto-sans-fallback-bold", "Noto Sans", "/fonts/NotoSans-Bold.ttf"),
      loadFont("noto-sans-fallback-italic", "Noto Sans", "/fonts/NotoSans-Italic.ttf"),
      loadFont("noto-sans-fallback-bold-italic", "Noto Sans", "/fonts/NotoSans-BoldItalic.ttf"),
    ]);
    return { regular, bold, italic, boldItalic };
  })();
}

/**
 * Builds a fallback FontSet from one user-uploaded font file. A single
 * upload rarely comes with matching bold/italic/boldItalic weights, so
 * (same "coverage over visual fidelity" call already made for the bundled
 * Noto Sans tier) the same face is reused for all four slots — a
 * fallback-rendered character in a bold run won't come out visually bold,
 * but it renders instead of a tofu box, which is the actual goal.
 * `URL.createObjectURL`/`loadFont`'s own `fetch()` is how the bytes get in
 * — no new byte-loading path needed, `loadFont` already just fetches a URL.
 */
async function loadCustomFontSet(file: File): Promise<FontSet> {
  const url = URL.createObjectURL(file);
  try {
    const font = await loadFont(`custom-fallback-${Date.now()}`, file.name, url);
    return { regular: font, bold: font, italic: font, boldItalic: font };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** A screen image's own pixels have no inherent physical size — 96dpi is the standard assumption (matching Word/Docs' own import behavior), giving 1px = 72/96 = 0.75pt. */
const PX_TO_PT = 72 / 96;

/**
 * Reads a picked image file into insertImage's attrs: decodes its natural
 * pixel size via createImageBitmap (closed immediately after — only the
 * dimensions are needed here, canvasRenderer.ts's own bitmap cache does
 * the real decode later, keyed off the resulting node's own `src`),
 * computes a displayed size at the 96dpi assumption above, clamped to fit
 * WITHIN A SINGLE PAGE'S content box in both dimensions (preserving
 * aspect ratio) if that would overflow, and base64-encodes the file into
 * `attrs.src` via `readAsDataURL` — the same data: URI shape the `src`
 * attr always holds (see schema.ts), so nothing downstream needs to know
 * this came from a fresh upload versus a save-file round-trip.
 *
 * Both dimensions matter, not just width: a tall/portrait image can be
 * narrow enough to pass a width-only check while still being taller than
 * an entire page's content height — emitImage's own page-break check
 * (layout.ts) would then push it to a fresh page and it would STILL
 * overflow past the bottom margin there too, since a fresh page isn't any
 * taller. Using a single scale factor (the smaller of the two ratios)
 * guarantees it fits both bounds at once.
 */
async function loadImageAttrs(file: File): Promise<ImageAttrs> {
  const mimeType: ImageAttrs["mimeType"] = file.type === "image/jpeg" ? "image/jpeg" : "image/png";
  const bitmap = await createImageBitmap(file);
  const naturalWidthPx = bitmap.width;
  const naturalHeightPx = bitmap.height;
  bitmap.close();

  let widthPt = naturalWidthPx * PX_TO_PT;
  let heightPt = naturalHeightPx * PX_TO_PT;
  const pageStyle = buildPageStyle(editorState.doc, TYPOGRAPHY_STYLE);
  const contentWidthPt = pageStyle.pageWidthPt - pageStyle.margin.left - pageStyle.margin.right;
  const contentHeightPt = pageStyle.pageHeightPt - pageStyle.margin.top - pageStyle.margin.bottom;
  const scale = Math.min(1, contentWidthPt / widthPt, contentHeightPt / heightPt);
  if (scale < 1) {
    widthPt *= scale;
    heightPt *= scale;
  }

  const src = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image file"));
    reader.readAsDataURL(file);
  });

  return { src, mimeType, widthPt, heightPt, naturalWidthPx, naturalHeightPx };
}

const firstFontOption = FONT_OPTIONS[0];
if (!firstFontOption) throw new Error("No font options configured");

/** The document's default font family (unmarked text) — fixed, like TYPOGRAPHY_STYLE.fontSizePt/color, and overridden per-selection only via the `fontFamily` mark (setFontFamily/fontFamilyAt), the same "fixed body default + mark override" shape font size and color already use. */
const BODY_FONT_OPTION: FontOption = firstFontOption;
// All of FONT_OPTIONS, loaded eagerly and kept loaded for the rest of the
// session — there are only a couple of them, so eager beats the added
// complexity of loading a family lazily the first time a mark references
// it (and having nothing to paint with in the meantime).
let familyFontSets: FamilyFontSets = {};
/** A broad-coverage font (Noto Sans) used automatically, per-glyph, whenever a run's own font has no glyph for a character — never user-selectable, so it's loaded separately from FONT_OPTIONS/familyFontSets rather than appearing in the family picker. */
let fallbackFontSet: FontSet | null = null;
/** An optional second fallback tier, loaded in-memory (not persisted — re-upload after a page reload) from a font file the user picked via the "Upload font" input, for glyphs even Noto Sans doesn't cover (e.g. CJK, which isn't bundled by default — see the plan's size rationale). Tried after fallbackFontSet in shapeParagraph's per-glyph fallback chain. */
let customFallbackFontSet: FontSet | null = null;
/** The ordered fallback chain actually passed to layoutDocument/fontsRecord — Noto Sans first, then the user's own upload if one is loaded. */
function fallbackTiers(): FontSet[] {
  return [fallbackFontSet, customFallbackFontSet].filter((fs): fs is FontSet => fs !== null);
}
let editorState: EditorState = createInitialState(PARAGRAPHS);
let currentDisplayList: DisplayList | null = null;
const layoutCache = createLayoutCache();

// --- Find & replace ---------------------------------------------------------
// Kept as plain module state (not doc/selection-derived) since a search
// query isn't document content — mirrors zoom's own app-global-state
// treatment, not the doc-attr treatment page settings use.
let searchMatches: TextMatch[] = [];
let currentMatchIndex = -1;
/** The caret position when the find bar was last opened (or the query last typed from scratch) — lets "jump to nearest match" search forward from where the user actually was, instead of always restarting at the top of the document. */
let searchAnchorPos = 0;

// --- Spellcheck ---------------------------------------------------------
// null until loadSpellChecker() resolves (kicked off in main(), in
// parallel with font loading, never awaited before the first render) —
// render() simply skips drawing squiggles until then, same as any other
// "not ready yet" gate elsewhere in this file.
let spellChecker: NSpell | null = null;
// Lowercased words the user chose "Ignore" for this session — checked
// AFTER spellcheck.ts's own per-paragraph cache lookup, so adding to this
// set never needs to invalidate that cache (see findMisspellings's own
// comment). Session-only, like zoom — this app has no other persisted
// preferences to be inconsistent with.
const ignoredSpellWords = new Set<string>();
// The misspelling #spellMenu's currently-open suggestions refer to — set
// by showSpellMenu, read by its own suggestion buttons' onclick handlers.
let activeSpellRange: { from: number; to: number; word: string } | null = null;
const overlay = new EditorOverlay();
const pageScheduler = new PageScheduler(pagesEl, getCssPxPerPt(), getOnScreenPxPerPt());
// Callbacks close over editorController/dispatch (module-scope bindings
// assigned later, once setupInput() runs in main()) rather than needing
// them passed in now — safe, since no drag can start before the app has
// finished loading.
const ruler = new Ruler({
  onInteractionStart: () => editorController?.focus(),
  onIndentDrag: (indent: IndentValue) => setIndent(editorState, dispatch, indent),
  onAddTabStop: (pt: number) => {
    setTabStops(editorState, dispatch, [...tabStopsAt(editorState), pt].sort((a, b) => a - b));
  },
  onRemoveTabStop: (pt: number) => {
    setTabStops(
      editorState,
      dispatch,
      tabStopsAt(editorState).filter((t) => t !== pt),
    );
  },
});
// Right before #pages, in normal document flow — see ruler.ts's render()
// doc comment for why this (not position:fixed) is the right positioning
// scheme in this app.
pagesEl.before(ruler.el);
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

export interface DebugPoint {
  pageIndex: number;
  xPt: number;
  yPt: number;
}

declare global {
  interface Window {
    /** Loads an arbitrary document/selection, bypassing the transaction pipeline. Used by e2e/replay-recording.spec.ts to seed a fresh instance from a recorder dump's checkpoint. */
    __blankSheetLoadDebugState: (doc: unknown, selection?: unknown) => void;
    /** Page-local point (points, not CSS px) for a doc position, straight off the last-rendered display list — lets e2e specs click "at position N" instead of guessing pixel offsets that assume today's margins/font size. */
    __blankSheetPointForPos: (pos: number) => DebugPoint | null;
    /**
     * Page-local point for the START of the `occurrence`-th (0-based) match
     * of `query` in the document text — the click-target equivalent of
     * `getPdfText(...).toContain(...)` assertions, so e2e specs can target
     * "click into the paragraph containing this text" by content instead of
     * by coordinates that break the moment layout/margins/font size change.
     * Reuses the same case-insensitive substring search the find bar uses.
     */
    __blankSheetPointForText: (query: string, occurrence?: number) => DebugPoint | null;
    /**
     * Page-local point at the CENTER of grid cell (row, col) of the
     * `tableOccurrence`-th (0-based, doc order) table — read off each
     * glyph run's own `cellBounds`, which every cell has at least one of
     * (even empty ones, per hitTest.ts's own comment) — so e2e specs can
     * target "click into this table cell" without duplicating the table's
     * column-width/row-height math (column widths in particular can differ
     * per table once resizing/Add Column are involved).
     */
    __blankSheetPointForCell: (row: number, col: number, tableOccurrence?: number) => DebugPoint | null;
    /**
     * Page-local point at the BOTTOM edge of the `occurrence`-th (0-based,
     * doc order) image — read straight off its own `ImageItem`, so e2e
     * specs can measure real geometry around an image (e.g. confirming a
     * following block actually has blank space below it) without
     * duplicating layout's own y-position math.
     */
    __blankSheetPointForImage: (occurrence?: number) => DebugPoint | null;
    /**
     * The fontId that actually rendered the START of the `occurrence`-th
     * (0-based) match of `query` — lets e2e specs assert a character was
     * shaped by a specific font (e.g. the Noto Sans fallback, not a
     * document's own body font) without any visual pixel inspection. Reads
     * straight off the last-rendered display list's GlyphRunItems, same
     * "read the real render output" approach as __blankSheetPointForText.
     */
    __blankSheetFontIdForText: (query: string, occurrence?: number) => string | null;
  }
}
window.__blankSheetLoadDebugState = (doc, selection) => loadDocument(createStateFromJSON(doc, selection));
window.__blankSheetPointForPos = (pos) => {
  if (!currentDisplayList) return null;
  const rect = caretRectFor(currentDisplayList, pos);
  if (!rect) return null;
  return { pageIndex: rect.pageIndex, xPt: rect.x, yPt: rect.top + rect.height / 2 };
};
window.__blankSheetPointForText = (query, occurrence = 0) => {
  const match = findMatches(editorState.doc, query)[occurrence];
  if (!match) return null;
  return window.__blankSheetPointForPos(match.from);
};
window.__blankSheetPointForCell = (row, col, tableOccurrence = 0) => {
  if (!currentDisplayList) return null;
  const seenTables: number[] = [];
  for (const { pageIndex, run } of allRunsInOrder(currentDisplayList)) {
    const cb = run.cellBounds;
    if (!cb || cb.row !== row || cb.col !== col) continue;
    const loc = findTableLocationAt(editorState.doc.resolve(run.docPosStart));
    if (!loc) continue;
    if (!seenTables.includes(loc.tablePos)) seenTables.push(loc.tablePos);
    if (seenTables.indexOf(loc.tablePos) !== tableOccurrence) continue;
    return { pageIndex, xPt: cb.x + cb.w / 2, yPt: cb.y + cb.h / 2 };
  }
  return null;
};
window.__blankSheetPointForImage = (occurrence = 0) => {
  if (!currentDisplayList) return null;
  let seen = 0;
  for (const page of currentDisplayList.pages) {
    for (const item of page.items) {
      if (item.type !== "image") continue;
      if (seen === occurrence) return { pageIndex: page.pageIndex, xPt: item.x, yPt: item.y + item.h };
      seen++;
    }
  }
  return null;
};
window.__blankSheetFontIdForText = (query, occurrence = 0) => {
  if (!currentDisplayList) return null;
  const match = findMatches(editorState.doc, query)[occurrence];
  if (!match) return null;
  for (const { run } of allRunsInOrder(currentDisplayList)) {
    if (match.from < run.docPosStart || match.from >= run.docPosEnd) continue;
    return run.fontId;
  }
  return null;
};

function render(): void {
  const bodyFontSet = familyFontSets[BODY_FONT_OPTION.id];
  if (!bodyFontSet || !fallbackFontSet) return;
  const fonts = fontsRecord(familyFontSets, fallbackTiers());
  const pageStyle = buildPageStyle(editorState.doc, TYPOGRAPHY_STYLE);
  const displayList = layoutDocument(editorState.doc, bodyFontSet, pageStyle, layoutCache, familyFontSets, fallbackTiers());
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
  // No blinking caret while a block of cells is selected — matches standard
  // editor convention, and there's no single meaningful caret position for
  // a rectangular multi-cell selection anyway. A GapCursor also gets no
  // normal caret — it has no textblock/line to show a vertical text caret
  // in — it gets the thin horizontal gapCursor rect below instead
  // (mutually exclusive with `caret`, same as CellSelection already is).
  const isGapCursor = editorState.selection instanceof GapCursor;
  const caret = editorState.selection instanceof CellSelection || isGapCursor ? null : caretRectFor(displayList, head);
  const gapCursor = isGapCursor ? gapCursorRectFor(displayList, editorState.doc, head) : null;
  const selections =
    editorState.selection instanceof CellSelection ? cellSelectionRectsFor(displayList, editorState.selection) : selectionRectsFor(displayList, from, to);

  // Re-derived on every render (not just when the query changes) so the
  // find bar stays correct if the user clicks back into the document and
  // keeps editing while it's still open — searchMatches is a cache of doc
  // positions, and any edit anywhere can invalidate it. A full linear text
  // scan is negligible next to the shaping/layout work this function
  // already redoes on every keystroke regardless.
  if (findBarEl.style.display !== "none") {
    searchMatches = findMatches(editorState.doc, findInputEl.value);
    if (currentMatchIndex >= searchMatches.length) currentMatchIndex = searchMatches.length - 1;
  }
  // Rendered BEFORE the real selection below, so the current match's own
  // rect — also present in searchMatches — ends up with the ordinary blue
  // selection drawn on top of its yellow search highlight, reading as "this
  // one" without needing a third highlight color.
  overlay.renderSearchHighlights(searchMatches.flatMap((m) => selectionRectsFor(displayList, m.from, m.to)));
  updateFindUI();
  overlay.render(caret, selections, gapCursor);
  if (spellChecker) {
    const misspellings = findMisspellings(editorState.doc, spellChecker, ignoredSpellWords);
    overlay.renderSpellcheck(spellcheckRectsFor(displayList, misspellings), onSpellWordClick);
  }

  // Same "only while visible" gating as the find bar above — the outline
  // must stay in sync with live edits (a heading's text changing, a new
  // heading appearing) whenever the sidebar is open, but there's no reason
  // to rebuild it on every keystroke while it's hidden.
  if (tocSidebarEl.style.display !== "none") renderTocList();

  boldBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.strong));
  italicBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.em));
  underlineBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.underline));
  strikeBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.strike));
  superscriptBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.superscript));
  allCapsBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.allCaps));
  smallCapsBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.smallCaps));
  subscriptBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.subscript));
  const currentColor = colorAt(editorState, BODY_COLOR_HEX);
  // "mixed" has no honest single-swatch representation on a native color
  // input — leave it showing whatever it last displayed, same tradeoff
  // fontSizeSelectEl accepts (it at least has a blank-value affordance;
  // <input type="color"> has none) rather than force it to some arbitrary color.
  if (currentColor !== "mixed") colorInputEl.value = currentColor;
  bulletListBtn.classList.toggle("active", isListActive(editorState, schema.nodes.bullet_list));
  orderedListBtn.classList.toggle("active", isListActive(editorState, schema.nodes.ordered_list));
  const activeHeadingLevel = headingLevelAt(editorState);
  for (const [level, btn] of headingBtns) btn.classList.toggle("active", activeHeadingLevel === level);
  const activeAlign = alignAt(editorState);
  for (const [align, btn] of alignBtns) btn.classList.toggle("active", activeAlign === align);
  const currentFontFamily = fontFamilyAt(editorState, BODY_FONT_OPTION.id);
  fontSelectEl.value = currentFontFamily === "mixed" ? "" : currentFontFamily;
  const currentFontSize = fontSizeAt(editorState, TYPOGRAPHY_STYLE.fontSizePt);
  fontSizeSelectEl.value = currentFontSize === "mixed" ? "" : String(currentFontSize);
  lineHeightSelectEl.value = String(lineHeightAt(editorState));
  const inTable = isInTable(editorState);
  addRowBtn.disabled = !inTable;
  addColumnBtn.disabled = !inTable;
  deleteRowBtn.disabled = !inTable;
  deleteColumnBtn.disabled = !inTable;
  deleteTableBtn.disabled = !inTable;

  // Table cells are out of scope for indent/tab-stops in v1 (see
  // emitParagraph's own comment in doc-core) — no target wrapper there
  // hides the ruler's marker layer entirely.
  ruler.render(pageStyle, listDepthAt(editorState), indentAt(editorState), tabStopsAt(editorState), caret !== null && !inTable);

  resultEl.textContent = `${displayList.pages.length} page(s) — body font "${BODY_FONT_OPTION.family}".`;
}

function updateFindUI(): void {
  const has = searchMatches.length > 0;
  findCountEl.textContent = findInputEl.value ? (has ? `${currentMatchIndex + 1}/${searchMatches.length}` : "0/0") : "";
  findPrevBtn.disabled = !has;
  findNextBtn.disabled = !has;
  replaceBtn.disabled = !has;
  replaceAllBtn.disabled = !has;
}

function hideSpellMenu(): void {
  spellMenuEl.style.display = "none";
  activeSpellRange = null;
}

/**
 * Builds and shows the suggestions popup for a squiggle click — up to 5
 * `spell.suggest(word)` results (a disabled placeholder if there are none,
 * matching `#contextMenu`'s own disabled-button convention rather than
 * hiding the row entirely), then "Ignore" and "Add to Dictionary". Content
 * is rebuilt from scratch every call (unlike `#contextMenu`'s fixed HTML
 * button set) since which word — and thus which suggestions — it's showing
 * changes every time. Position-clamping mirrors `showContextMenu`'s own
 * viewport-clamp exactly.
 */
function showSpellMenu(from: number, to: number, word: string, clientX: number, clientY: number): void {
  if (!spellChecker) return;
  activeSpellRange = { from, to, word };
  spellMenuEl.replaceChildren();

  const suggestions = spellChecker.suggest(word).slice(0, 5);
  if (suggestions.length === 0) {
    const none = document.createElement("button");
    none.textContent = "No suggestions";
    none.disabled = true;
    none.className = "no-suggestions";
    spellMenuEl.appendChild(none);
  } else {
    for (const suggestion of suggestions) {
      const btn = document.createElement("button");
      btn.textContent = suggestion;
      btn.onclick = () => {
        if (!activeSpellRange) return;
        const { from, to } = activeSpellRange;
        hideSpellMenu();
        editorController?.focus();
        dispatch(editorState.tr.insertText(suggestion, from, to));
      };
      spellMenuEl.appendChild(btn);
    }
  }

  spellMenuEl.appendChild(document.createElement("hr"));

  const ignoreBtn = document.createElement("button");
  ignoreBtn.textContent = "Ignore";
  ignoreBtn.onclick = () => {
    ignoredSpellWords.add(word.toLowerCase());
    hideSpellMenu();
    editorController?.focus();
    render();
  };
  spellMenuEl.appendChild(ignoreBtn);

  const addBtn = document.createElement("button");
  addBtn.textContent = "Add to Dictionary";
  addBtn.onclick = () => {
    spellChecker?.add(word);
    // The word's new correctness invalidates whatever paragraph(s) cached
    // it as misspelled — there's no cheap way to know which ones without
    // rescanning anyway, so drop the whole cache (see resetMisspellingCache's
    // own comment).
    resetMisspellingCache();
    hideSpellMenu();
    editorController?.focus();
    render();
  };
  spellMenuEl.appendChild(addBtn);

  spellMenuEl.style.display = "block";
  const rect = spellMenuEl.getBoundingClientRect();
  spellMenuEl.style.left = `${Math.max(0, Math.min(clientX, window.innerWidth - rect.width - 4))}px`;
  spellMenuEl.style.top = `${Math.max(0, Math.min(clientY, window.innerHeight - rect.height - 4))}px`;
}

function onSpellWordClick(from: number, to: number, word: string, clientX: number, clientY: number): void {
  showSpellMenu(from, to, word, clientX, clientY);
}

/**
 * Moves the real ProseMirror selection onto `searchMatches[index]`,
 * wrapping in both directions (`((index % n) + n) % n`, not a plain clamp)
 * so Next past the last match cycles to the first and Prev before the
 * first cycles to the last — standard find-bar behavior. Deliberately
 * doesn't call `controller.focus()` the way toolbar buttons do: focus stays
 * in the find bar's own input so repeated Enter/Next keeps navigating
 * without needing to click back into it, matching a browser's native
 * find-in-page. `dispatch`'s own `render()` re-derives `searchMatches` and
 * redraws highlights, so no separate UI refresh is needed here.
 */
function goToMatch(index: number): void {
  if (searchMatches.length === 0) return;
  currentMatchIndex = ((index % searchMatches.length) + searchMatches.length) % searchMatches.length;
  const m = searchMatches[currentMatchIndex]!;
  dispatch(setSelectionAt(editorState, m.from, m.to), { scrollCaret: true });
}

/** Opens the outline sidebar and immediately builds its content — it was hidden (and thus skipped) by render()'s own gating up to this point, so nothing has populated #tocList yet. */
function openTocSidebar(): void {
  tocSidebarEl.style.display = "block";
  renderTocList();
}
function closeTocSidebar(): void {
  tocSidebarEl.style.display = "none";
}

/**
 * Rebuilds the outline sidebar's heading list from the current document —
 * called by render() whenever the sidebar is visible, so it tracks live
 * edits (a heading's text changing, a new one appearing) the same way the
 * find bar's own match list does. The "active" entry is the closest
 * heading at or before the caret, the same "nearest preceding" convention
 * word processors use for outline highlighting; entries are always in
 * document order (headings are top-level-only by convention, and
 * `buildToc` walks in document order regardless), so a single forward scan
 * suffices.
 */
function renderTocList(): void {
  const entries = buildToc(editorState.doc);
  tocListEl.replaceChildren();
  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.id = "tocEmpty";
    empty.textContent = "No headings yet — use H1–H6 to add some.";
    tocListEl.appendChild(empty);
    return;
  }
  const headPos = editorState.selection.head;
  let activeIndex = -1;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]!.pos <= headPos) activeIndex = i;
    else break;
  }
  entries.forEach((entry, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = i === activeIndex ? "toc-entry active" : "toc-entry";
    btn.style.paddingLeft = `${12 + (entry.level - 1) * 14}px`;
    const label = entry.text.trim() || "(untitled heading)";
    btn.textContent = label;
    btn.title = label;
    // editorController (not a local `controller`) since this runs from a
    // dynamically-built button, not from main()'s own setup scope — see
    // dispatch()'s identical use of the optional-chained module variable.
    btn.onclick = () => {
      const pos = entry.pos + 1; // heading's own position -> its content start, same convention findMatches uses
      // Focus BEFORE dispatch, not after: overlay.applyCaret() only connects
      // the caret element to the DOM while overlay.focused is true (set
      // synchronously by the textarea's "focus" listener), and dispatch()'s
      // scrollCaret option scrolls via that same element — calling focus()
      // afterward leaves scrollCaretIntoView() a no-op on the very click that
      // needed it.
      editorController?.focus();
      dispatch(setSelectionAt(editorState, pos, pos), { scrollCaret: true });
    };
    tocListEl.appendChild(btn);
  });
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
  const cssPxPerPt = getCssPxPerPt();
  return { pageIndex, xPt: (e.clientX - rect.left) / cssPxPerPt, yPt: (e.clientY - rect.top) / cssPxPerPt };
}

interface PointerHit extends PageRelativePoint {
  pos: number;
}

/** Returns the page-relative point alongside the resolved doc position — one hit-test now serves both the caller's own selection logic and the recorder's `pointerdown`/`pointermove` entries, instead of computing the point twice. */
function handlePointer(e: MouseEvent): PointerHit | null {
  const p = pageRelativePoint(e);
  if (!p || !currentDisplayList) return null;
  const pos = hitTestPoint(currentDisplayList, editorState.doc, p.pageIndex, p.xPt, p.yPt);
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
  // Fire-and-forget, not part of the Promise.all below — spellcheck
  // shouldn't delay the first paint/first keystroke the way a missing font
  // would. render() itself gates on spellChecker being non-null, so
  // whichever finishes first (fonts or dictionary) just quietly waits for
  // the other via its own already-scheduled render() call.
  loadSpellChecker()
    .then((checker) => {
      spellChecker = checker;
      render();
    })
    .catch((err: unknown) => console.error("Spellcheck dictionary failed to load:", err));

  for (const option of FONT_OPTIONS) {
    const el = document.createElement("option");
    el.value = option.id;
    el.textContent = `${option.family} — ${option.flavor}`;
    fontSelectEl.appendChild(el);
  }

  const [loadedFamilyFontSets, loadedFallbackFontSet] = await Promise.all([
    Promise.all(FONT_OPTIONS.map(async (option) => [option.id, await getFontSet(option)] as const)).then(Object.fromEntries),
    loadFallbackFontSet(),
  ]);
  familyFontSets = loadedFamilyFontSets;
  fallbackFontSet = loadedFallbackFontSet;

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
  // Companion "change" listener records <select>/<input> controls that are
  // real document state (lineHeight, page settings) rather than app-only UI
  // state (font). A <select> can't be replayed by clicking it in a
  // browser-driven test (that just opens/closes the native dropdown) — it
  // needs its chosen value, hence distinct "select"/"input" entry types
  // rather than reusing recordClick. Same capture-phase-on-the-ancestor
  // reasoning as the click listener: fires before the control's own
  // onchange, so the recorded entry precedes the transaction it caused.
  // Applied to both #toolbar and #pageSettingsPanel — a panel outside the
  // toolbar would otherwise get no recorder coverage at all.
  function attachRecorderListeners(container: HTMLElement): void {
    container.addEventListener(
      "click",
      (e) => {
        const target = e.target as HTMLElement;
        if (target.closest("[data-recorder-skip]")) return;
        if (target.id) recorder.recordClick(target.id);
      },
      { capture: true },
    );
    container.addEventListener(
      "change",
      (e) => {
        const target = e.target as HTMLElement;
        if (target.closest("[data-recorder-skip]")) return;
        if (target instanceof HTMLSelectElement && target.id) recorder.recordSelect(target.id, target.value);
        else if (target instanceof HTMLInputElement && target.id) recorder.recordInput(target.id, target.value);
      },
      { capture: true },
    );
  }
  attachRecorderListeners(document.getElementById("toolbar")!);
  attachRecorderListeners(pageSettingsPanelEl);
  attachRecorderListeners(findBarEl);
  // Only tocCloseBtn actually has an id here (recordClick's own `if
  // (target.id)` guard) — the dynamically-built heading entries in
  // #tocList are id-less on purpose, since their effect (a selection
  // transaction) is already captured by dispatch()'s own recordTransaction
  // regardless of what triggered it, the same reasoning goToMatch relies on.
  attachRecorderListeners(tocSidebarEl);

  boldBtn.onclick = () => {
    controller.focus();
    dispatch(toggleMark(editorState, schema.marks.strong));
  };
  italicBtn.onclick = () => {
    controller.focus();
    dispatch(toggleMark(editorState, schema.marks.em));
  };
  underlineBtn.onclick = () => {
    controller.focus();
    dispatch(toggleMark(editorState, schema.marks.underline));
  };
  strikeBtn.onclick = () => {
    controller.focus();
    dispatch(toggleMark(editorState, schema.marks.strike));
  };
  superscriptBtn.onclick = () => {
    controller.focus();
    dispatch(toggleMark(editorState, schema.marks.superscript));
  };
  subscriptBtn.onclick = () => {
    controller.focus();
    dispatch(toggleMark(editorState, schema.marks.subscript));
  };
  allCapsBtn.onclick = () => {
    controller.focus();
    dispatch(toggleMark(editorState, schema.marks.allCaps));
  };
  smallCapsBtn.onclick = () => {
    controller.focus();
    dispatch(toggleMark(editorState, schema.marks.smallCaps));
  };
  colorInputEl.onchange = () => {
    controller.focus();
    setColor(editorState, dispatch, colorInputEl.value);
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
  for (const [align, btn] of alignBtns) {
    btn.onclick = () => {
      controller.focus();
      setAlign(editorState, dispatch, align);
    };
  }
  fontSelectEl.onchange = () => {
    controller.focus();
    setFontFamily(editorState, dispatch, fontSelectEl.value);
  };
  fontSizeSelectEl.onchange = () => {
    controller.focus();
    setFontSize(editorState, dispatch, Number(fontSizeSelectEl.value));
  };
  lineHeightSelectEl.onchange = () => {
    controller.focus();
    setLineHeight(editorState, dispatch, Number(lineHeightSelectEl.value));
  };
  zoomSelectEl.onchange = () => {
    controller.focus();
    setZoom(Number(zoomSelectEl.value));
    // Layout itself is entirely point-based and doesn't depend on zoom — no
    // re-layout needed, just re-sizing/repainting already-existing pages at
    // the new ratios, plus a render() to reposition the caret/selection
    // overlay divs (also positioned via the same now-changed ratio).
    pageScheduler.setPixelRatios(getCssPxPerPt(), getOnScreenPxPerPt());
    render();
  };
  function openPageSettingsPanel(): void {
    pageSizeSelectEl.value = pageSizeAt(editorState);
    orientationSelectEl.value = orientationAt(editorState);
    const m = marginAt(editorState);
    marginTopInputEl.value = String(m.top);
    marginRightInputEl.value = String(m.right);
    marginBottomInputEl.value = String(m.bottom);
    marginLeftInputEl.value = String(m.left);
    footerTextInputEl.value = footerTextAt(editorState);
    pageSettingsPanelEl.style.display = "block";
    // Measure after making it visible (a hidden element has a zero-size
    // bounding rect) and anchor just below the trigger button, clamped so
    // it never renders partly off-screen — same approach as
    // showContextMenu below, minus the click-position input (this one's
    // anchor is always the same button).
    const btnRect = pageSettingsBtn.getBoundingClientRect();
    const panelRect = pageSettingsPanelEl.getBoundingClientRect();
    pageSettingsPanelEl.style.left = `${Math.max(0, Math.min(btnRect.left, window.innerWidth - panelRect.width - 4))}px`;
    pageSettingsPanelEl.style.top = `${Math.max(0, Math.min(btnRect.bottom + 4, window.innerHeight - panelRect.height - 4))}px`;
  }
  function closePageSettingsPanel(): void {
    pageSettingsPanelEl.style.display = "none";
  }
  pageSettingsBtn.onclick = () => {
    controller.focus();
    openPageSettingsPanel();
  };
  pageSettingsCloseBtn.onclick = () => {
    closePageSettingsPanel();
    controller.focus();
  };
  document.addEventListener("mousedown", (e) => {
    if (
      pageSettingsPanelEl.style.display !== "none" &&
      !pageSettingsPanelEl.contains(e.target as Node) &&
      e.target !== pageSettingsBtn
    ) {
      closePageSettingsPanel();
    }
  });
  pageSizeSelectEl.onchange = () => {
    controller.focus();
    setPageSize(editorState, dispatch, pageSizeSelectEl.value as PageSizeId);
  };
  orientationSelectEl.onchange = () => {
    controller.focus();
    setOrientation(editorState, dispatch, orientationSelectEl.value as Orientation);
  };
  function commitMargin(): void {
    controller.focus();
    const raw = {
      top: Number(marginTopInputEl.value) || 0,
      right: Number(marginRightInputEl.value) || 0,
      bottom: Number(marginBottomInputEl.value) || 0,
      left: Number(marginLeftInputEl.value) || 0,
    };
    const pageStyle = buildPageStyle(editorState.doc, TYPOGRAPHY_STYLE);
    setMargin(editorState, dispatch, clampMargin(pageStyle, raw));
  }
  marginTopInputEl.onchange = commitMargin;
  marginRightInputEl.onchange = commitMargin;
  marginBottomInputEl.onchange = commitMargin;
  marginLeftInputEl.onchange = commitMargin;
  footerTextInputEl.onchange = () => {
    controller.focus();
    setFooterText(editorState, dispatch, footerTextInputEl.value);
  };

  /** Jumps to the first match at/after searchAnchorPos, wrapping to the very first match if none qualifies (e.g. the anchor is past every match). */
  function jumpToNearestMatch(): void {
    if (searchMatches.length === 0) {
      currentMatchIndex = -1;
      updateFindUI();
      return;
    }
    const idx = searchMatches.findIndex((m) => m.from >= searchAnchorPos);
    goToMatch(idx === -1 ? 0 : idx);
  }
  function openFindBar(): void {
    findBarEl.style.display = "flex";
    searchAnchorPos = editorState.selection.from;
    searchMatches = findMatches(editorState.doc, findInputEl.value);
    jumpToNearestMatch();
    findInputEl.focus();
    findInputEl.select();
  }
  function closeFindBar(): void {
    findBarEl.style.display = "none";
    // Collapses to a caret at the current match's end rather than leaving it
    // selected — otherwise the very next keystroke after dismissing the
    // find bar would silently delete whatever was still selected (ordinary
    // "typing over a selection replaces it" behavior, surprising here since
    // the user's last real action was closing a dialog, not selecting text).
    const collapseTo = currentMatchIndex >= 0 ? searchMatches[currentMatchIndex] : null;
    searchMatches = [];
    currentMatchIndex = -1;
    updateFindUI();
    overlay.renderSearchHighlights([]);
    if (collapseTo) dispatch(setSelectionAt(editorState, collapseTo.to, collapseTo.to));
    controller.focus();
  }
  findBtn.onclick = () => openFindBar();
  findCloseBtn.onclick = () => closeFindBar();
  // Toggles, unlike find/page-settings (always-open-to-a-fresh-state) — an
  // outline sidebar is meant to stay open alongside ongoing editing, so
  // there's no outside-click auto-close here either.
  tocBtn.onclick = () => {
    if (tocSidebarEl.style.display === "none") openTocSidebar();
    else closeTocSidebar();
    controller.focus();
  };
  tocCloseBtn.onclick = () => {
    closeTocSidebar();
    controller.focus();
  };
  findPrevBtn.onclick = () => goToMatch(currentMatchIndex - 1);
  findNextBtn.onclick = () => goToMatch(currentMatchIndex + 1);
  findInputEl.addEventListener("input", () => {
    searchMatches = findMatches(editorState.doc, findInputEl.value);
    jumpToNearestMatch();
  });
  findInputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      goToMatch(currentMatchIndex + (e.shiftKey ? -1 : 1));
    }
  });
  replaceBtn.onclick = () => {
    if (searchMatches.length === 0) return;
    const idx = currentMatchIndex;
    const match = searchMatches[idx]!;
    dispatch(editorState.tr.insertText(replaceInputEl.value, match.from, match.to));
    // dispatch's own render() already re-derived searchMatches against the
    // now-edited doc — idx now names whichever occurrence took this one's
    // place (or wraps to the first, if this was the last match).
    if (searchMatches.length > 0) goToMatch(idx);
  };
  replaceAllBtn.onclick = () => {
    if (searchMatches.length === 0) return;
    const tr = editorState.tr;
    // Reverse order: replacing a later match first never shifts the
    // positions of earlier ones still to be processed, so no position
    // remapping is needed between insertText calls on the same transaction.
    for (let i = searchMatches.length - 1; i >= 0; i--) {
      const m = searchMatches[i]!;
      tr.insertText(replaceInputEl.value, m.from, m.to);
    }
    dispatch(tr);
  };
  document.addEventListener("mousedown", (e) => {
    if (findBarEl.style.display !== "none" && !findBarEl.contains(e.target as Node) && e.target !== findBtn) {
      closeFindBar();
    }
  });
  // Global, not scoped to the editor textarea: Ctrl+F should open the find
  // bar regardless of what currently has focus, and preventDefault here is
  // what suppresses the browser's own native find-in-page.
  window.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      openFindBar();
    }
  });

  insertTableBtn.onclick = () => {
    controller.focus();
    insertTable(editorState, dispatch);
  };
  insertHrBtn.onclick = () => {
    controller.focus();
    insertHorizontalRule(editorState, dispatch);
  };
  insertPageBreakBtn.onclick = () => {
    controller.focus();
    insertPageBreak(editorState, dispatch);
  };
  insertImageBtn.onclick = () => {
    insertImageFileInput.click();
  };
  insertImageFileInput.onchange = () => {
    const file = insertImageFileInput.files?.[0];
    insertImageFileInput.value = "";
    if (!file) return;
    loadImageAttrs(file)
      .then((attrs) => {
        controller.focus();
        insertImage(editorState, dispatch, attrs);
      })
      .catch((err: unknown) => {
        resultEl.textContent = `Couldn't insert ${file.name} as an image: ${err instanceof Error ? err.message : String(err)}`;
      });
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
  // Resolved alongside dragAnchor (single-click branch only — double/triple-
  // click keep today's word/paragraph-select behavior, never becoming a
  // cell selection) so mousemove can tell whether the drag has crossed into
  // a different cell of the same table.
  let dragAnchorCell: TableLocation | null = null;
  // Shared with the hover-cursor listener below, so it doesn't fight an
  // in-progress drag's own cursor/listener state.
  let isDragging = false;

  pagesEl.addEventListener("mousedown", (e) => {
    // Right/middle-click mousedown fires before the "contextmenu" event —
    // without this, it would collapse the current selection to a caret at
    // the click point before the contextmenu handler ever runs, which is
    // exactly backwards (right-clicking inside a selection should preserve
    // it; the contextmenu handler already has its own, correct "reposition
    // only if outside the selection" logic).
    if (e.button !== 0) return;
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
    dragAnchorCell = findTableLocationAt(editorState.doc.resolve(pos));
    isDragging = true;
    dispatch(setSelectionAt(editorState, pos, pos));

    const onMove = (ev: MouseEvent): void => {
      if (dragAnchor === null) return;
      const p = handlePointer(ev);
      if (p !== null) {
        recorder.recordPointerMove(p.pageIndex, p.xPt, p.yPt);
        const currentCell = findTableLocationAt(editorState.doc.resolve(p.pos));
        if (
          dragAnchorCell &&
          currentCell &&
          currentCell.tablePos === dragAnchorCell.tablePos &&
          (currentCell.rowIndex !== dragAnchorCell.rowIndex || currentCell.colIndex !== dragAnchorCell.colIndex)
        ) {
          setCellSelection(
            editorState,
            dispatch,
            dragAnchorCell.tablePos,
            dragAnchorCell.rowIndex,
            dragAnchorCell.colIndex,
            currentCell.rowIndex,
            currentCell.colIndex,
          );
        } else {
          dispatch(setSelectionAt(editorState, dragAnchor, p.pos));
        }
      }
    };
    const onUp = (): void => {
      dragAnchor = null;
      dragAnchorCell = null;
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

  function hideContextMenu(): void {
    contextMenuEl.style.display = "none";
  }

  function showContextMenu(clientX: number, clientY: number): void {
    ctxCutBtn.disabled = editorState.selection.empty;
    ctxCopyBtn.disabled = editorState.selection.empty;
    ctxBoldBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.strong));
    ctxItalicBtn.classList.toggle("active", isMarkActive(editorState, schema.marks.em));
    const inTable = isInTable(editorState);
    ctxTableSep.style.display = inTable ? "" : "none";
    for (const btn of ctxTableBtns) btn.style.display = inTable ? "" : "none";
    // Merge/Split additionally gray out (rather than hide) when the current
    // selection doesn't make them applicable — a single cell selected,
    // or a cell that isn't already merged — the same dry-run convention
    // (dispatch omitted) moveToNextCell's own Tab-applicability check uses.
    ctxMergeCellsBtn.disabled = !mergeCells(editorState, undefined);
    ctxSplitCellBtn.disabled = !splitCell(editorState, undefined);

    contextMenuEl.style.display = "block";
    // Measure after making it visible (a hidden element has a zero-size
    // bounding rect), then clamp against the viewport so the menu never
    // renders partly off-screen near an edge/corner.
    const rect = contextMenuEl.getBoundingClientRect();
    contextMenuEl.style.left = `${Math.max(0, Math.min(clientX, window.innerWidth - rect.width - 4))}px`;
    contextMenuEl.style.top = `${Math.max(0, Math.min(clientY, window.innerHeight - rect.height - 4))}px`;
  }

  pagesEl.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    // Standard word-processor convention: right-clicking outside the
    // current selection moves the caret there first; right-clicking inside
    // an existing selection preserves it.
    const point = pageRelativePoint(e);
    if (point && currentDisplayList) {
      const pos = hitTestPoint(currentDisplayList, editorState.doc, point.pageIndex, point.xPt, point.yPt);
      const { from, to } = editorState.selection;
      if (pos < from || pos > to) dispatch(setSelectionAt(editorState, pos, pos));
    }
    showContextMenu(e.clientX, e.clientY);
  });

  document.addEventListener("mousedown", (e) => {
    if (contextMenuEl.style.display !== "none" && !contextMenuEl.contains(e.target as Node)) hideContextMenu();
    if (spellMenuEl.style.display !== "none" && !spellMenuEl.contains(e.target as Node)) hideSpellMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      hideContextMenu();
      hideSpellMenu();
      if (findBarEl.style.display !== "none") closeFindBar();
    }
  });

  /** Closes the menu, restores focus to the hidden textarea (same sequencing every toolbar onclick already uses), then performs the action. */
  function ctxAction(fn: () => void): void {
    hideContextMenu();
    controller.focus();
    fn();
  }

  // Cut/Copy fire a REAL native cut/copy event on the now-focused hidden
  // textarea via execCommand — input.ts's existing copy/cut listeners
  // already handle that correctly, so no new clipboard-serialization code
  // is needed here.
  ctxCutBtn.onclick = () => ctxAction(() => document.execCommand("cut"));
  ctxCopyBtn.onclick = () => ctxAction(() => document.execCommand("copy"));
  // execCommand("paste") is blocked by modern browsers for programmatic
  // (non-native-event) triggers, so this can't just reuse input.ts's real
  // "paste" event listener the way Cut/Copy reuse "cut"/"copy" above —
  // it has to read the OS clipboard directly via the async Clipboard API.
  // navigator.clipboard.read() (not just readText()) exposes every MIME
  // type the source wrote, so this gets the same HTML-fidelity round-trip
  // as Ctrl+V, not a plain-text-only downgrade — falling back to
  // readText() only when no text/html entry is present (or the richer API
  // throws, e.g. an older browser). Fails silently if clipboard-read is
  // unavailable/denied, matching input.ts's own paste handler convention.
  ctxPasteBtn.onclick = () =>
    ctxAction(() => {
      void (async () => {
        try {
          const state = editorState;
          const marks = state.storedMarks || state.selection.$from.marks();
          let slice = null;
          try {
            const items = await navigator.clipboard.read();
            for (const item of items) {
              if (!item.types.includes("text/html")) continue;
              const html = await (await item.getType("text/html")).text();
              slice = parseHtmlToSlice(html);
              break;
            }
          } catch {
            // navigator.clipboard.read() unsupported/denied — fall through to plain text below.
          }
          if (!slice) {
            const text = await navigator.clipboard.readText();
            if (!text) return;
            slice = parsePlainTextToSlice(text, marks);
          }
          dispatch(state.tr.replaceSelection(slice));
        } catch {
          // clipboard-read unavailable or permission denied — drop silently.
        }
      })();
    });
  ctxBoldBtn.onclick = () => ctxAction(() => dispatch(toggleMark(editorState, schema.marks.strong)));
  ctxItalicBtn.onclick = () => ctxAction(() => dispatch(toggleMark(editorState, schema.marks.em)));
  ctxAddRowBtn.onclick = () => ctxAction(() => addRowAfter(editorState, dispatch));
  ctxAddColumnBtn.onclick = () => ctxAction(() => addColumnAfter(editorState, dispatch));
  ctxDeleteRowBtn.onclick = () => ctxAction(() => deleteRow(editorState, dispatch));
  ctxDeleteColumnBtn.onclick = () => ctxAction(() => deleteColumn(editorState, dispatch));
  ctxDeleteTableBtn.onclick = () => ctxAction(() => deleteTable(editorState, dispatch));
  ctxMergeCellsBtn.onclick = () => ctxAction(() => mergeCells(editorState, dispatch));
  ctxSplitCellBtn.onclick = () => ctxAction(() => splitCell(editorState, dispatch));

  cancelBtn.onclick = () => {
    activeAbortController?.abort();
  };

  stressTestBtn.onclick = () => {
    loadDocument(createInitialState(buildStressTestParagraphs()));
  };

  saveBtn.onclick = () => {
    const save = { version: SAVE_FORMAT_VERSION, doc: editorState.doc.toJSON(), selection: editorState.selection.toJSON() };
    const blob = new Blob([JSON.stringify(save)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "document.json";
    a.click();
    URL.revokeObjectURL(url);
    resultEl.textContent = "Saved document.json.";
  };

  openBtn.onclick = () => {
    openFileInput.click();
  };

  openFileInput.onchange = () => {
    const file = openFileInput.files?.[0];
    // Cleared up front, not just on success — lets picking the SAME file
    // again after a failed open still fire this same "change" handler.
    openFileInput.value = "";
    if (!file) return;
    file
      .text()
      .then((text) => {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed !== "object" || parsed === null || !("doc" in parsed)) {
          throw new Error("not a Blank Sheet document (missing a top-level 'doc' field)");
        }
        const save = parsed as { doc: unknown; selection?: unknown };
        loadDocument(createStateFromJSON(save.doc, save.selection));
        resultEl.textContent = `Opened ${file.name}.`;
      })
      .catch((err: unknown) => {
        resultEl.textContent = `Couldn't open ${file.name}: ${err instanceof Error ? err.message : String(err)}`;
      });
  };

  importDocxBtn.onclick = () => {
    importDocxFileInput.click();
  };

  /**
   * mammoth parses docx's `w:smallCaps`/`w:caps` run properties internally
   * but has no DEFAULT HTML mapping for either (confirmed: without this,
   * both vanish from convertToHtml's output entirely, unlike bold/italic/
   * underline/strikethrough/sub/superscript, which all have a built-in
   * fallback tag even with no style map). This opts them into the exact
   * same inline-style vocabulary clipboard.ts's walkHtml already parses —
   * font-variant:small-caps / text-transform:uppercase — matching what
   * odtImport.ts emits for the same ODF properties too.
   */
  const DOCX_STYLE_MAP = [
    "small-caps => span[style='font-variant:small-caps']",
    "all-caps => span[style='text-transform:uppercase']",
    // mammoth drops underline/strike direct formatting by default too (same
    // reason it drops caps) — its own documented "direct formatting"
    // selector syntax covers both, same mechanism as the caps rules above.
    "u => u",
    "strike => s",
  ];

  /**
   * Converts the picked .docx to HTML via mammoth (style/list/table-aware,
   * but one-way and lossy — mammoth targets clean semantic HTML, not exact
   * Word layout, and this app re-paginates everything with its own layout
   * engine regardless), then feeds that HTML through the exact same
   * HTML-to-doc-nodes walk `Ctrl+V` paste already uses (`parseHtmlToNodes`),
   * so headings/bold/italic/lists/tables/colors carry over the same way a
   * paste from Word would. Replaces the whole document, same as Open.
   */
  importDocxFileInput.onchange = () => {
    const file = importDocxFileInput.files?.[0];
    importDocxFileInput.value = "";
    if (!file) return;
    file
      .arrayBuffer()
      .then((arrayBuffer) => mammoth.convertToHtml({ arrayBuffer }, { styleMap: DOCX_STYLE_MAP }))
      .then((result) => {
        const nodes = parseHtmlToNodes(result.value);
        loadDocument(createStateFromNodes(nodes));
        const note = result.messages.length > 0 ? ` (${result.messages.length} formatting note(s) — some styling may not have carried over)` : "";
        resultEl.textContent = `Imported ${file.name}${note}.`;
      })
      .catch((err: unknown) => {
        resultEl.textContent = `Couldn't import ${file.name}: ${err instanceof Error ? err.message : String(err)}`;
      });
  };

  importOdtBtn.onclick = () => {
    importOdtFileInput.click();
  };

  /**
   * Same shape as the docx import above, minus mammoth — there's no
   * mammoth-equivalent for ODF, so `convertOdtToHtml` hand-rolls the
   * content.xml walk (see odtImport.ts), but converges on the exact same
   * HTML vocabulary and the same `parseHtmlToNodes` pipeline from there.
   */
  importOdtFileInput.onchange = () => {
    const file = importOdtFileInput.files?.[0];
    importOdtFileInput.value = "";
    if (!file) return;
    file
      .arrayBuffer()
      .then((arrayBuffer) => convertOdtToHtml(arrayBuffer))
      .then((html) => {
        const nodes = parseHtmlToNodes(html);
        loadDocument(createStateFromNodes(nodes));
        resultEl.textContent = `Imported ${file.name}.`;
      })
      .catch((err: unknown) => {
        resultEl.textContent = `Couldn't import ${file.name}: ${err instanceof Error ? err.message : String(err)}`;
      });
  };

  importMdBtn.onclick = () => {
    importMdFileInput.click();
  };

  /**
   * Same shape as the docx/odt imports above: converts the picked .md to
   * HTML (via `marked`, which passes any raw HTML embedded in the markdown
   * source straight through unchanged — exactly what `serializeDocToMarkdown`
   * relies on for its own rich-fidelity fallback constructs), then feeds
   * that HTML through the same `parseHtmlToNodes` pipeline every other
   * import path already uses.
   */
  importMdFileInput.onchange = () => {
    const file = importMdFileInput.files?.[0];
    importMdFileInput.value = "";
    if (!file) return;
    file
      .text()
      .then((text) => marked.parse(text))
      .then((html) => {
        const nodes = parseHtmlToNodes(html);
        loadDocument(createStateFromNodes(nodes));
        resultEl.textContent = `Imported ${file.name}.`;
      })
      .catch((err: unknown) => {
        resultEl.textContent = `Couldn't import ${file.name}: ${err instanceof Error ? err.message : String(err)}`;
      });
  };

  uploadFontBtn.onclick = () => {
    uploadFontFileInput.click();
  };

  /**
   * Loaded purely into JS memory (a HarfBuzz Face/Font over the file's
   * bytes) as an extra fallback tier — never uploaded anywhere, never
   * written to the save-file format, gone on page reload. Re-rendering
   * afterward is what actually applies it: any character in the current
   * document that was tofu a moment ago gets re-shaped against it the next
   * time shapeParagraph runs.
   */
  uploadFontFileInput.onchange = () => {
    const file = uploadFontFileInput.files?.[0];
    uploadFontFileInput.value = "";
    if (!file) return;
    loadCustomFontSet(file)
      .then((fontSet) => {
        customFallbackFontSet = fontSet;
        // render() unconditionally overwrites resultEl with its own "N
        // page(s)" status, so this message must be set AFTER render() to
        // actually be the one left visible.
        render();
        resultEl.textContent = `Loaded ${file.name} as a fallback font for missing glyphs.`;
      })
      .catch((err: unknown) => {
        resultEl.textContent = `Couldn't load ${file.name} as a font: ${err instanceof Error ? err.message : String(err)}`;
      });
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
    if (!currentDisplayList || Object.keys(familyFontSets).length === 0 || !fallbackFontSet) return;
    const controller = new AbortController();
    activeAbortController = controller;
    setBusy(true);
    try {
      const fonts = fontsRecord(familyFontSets, fallbackTiers());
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

  exportHtmlBtn.onclick = () => {
    const html = serializeDocToHtml(editorState.doc);
    const blob = new Blob([html], { type: "text/html" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "poc-export.html";
    a.click();
    URL.revokeObjectURL(url);
    resultEl.textContent = `Exported HTML (${html.length} bytes).`;
  };

  exportMdBtn.onclick = () => {
    const markdown = serializeDocToMarkdown(editorState.doc);
    const blob = new Blob([markdown], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "poc-export.md";
    a.click();
    URL.revokeObjectURL(url);
    resultEl.textContent = `Exported Markdown (${markdown.length} bytes).`;
  };

  exportOdtBtn.onclick = async () => {
    const bytes = await serializeDocToOdt(editorState.doc);
    const blob = new Blob([bytes], { type: "application/vnd.oasis.opendocument.text" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "poc-export.odt";
    a.click();
    URL.revokeObjectURL(url);
    resultEl.textContent = `Exported ODT (${bytes.byteLength} bytes).`;
  };

  exportDocxBtn.onclick = async () => {
    const bytes = await serializeDocToDocx(editorState.doc);
    const blob = new Blob([bytes], { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "poc-export.docx";
    a.click();
    URL.revokeObjectURL(url);
    resultEl.textContent = `Exported DOCX (${bytes.byteLength} bytes).`;
  };

  diffBtn.onclick = async () => {
    if (!currentDisplayList || Object.keys(familyFontSets).length === 0 || !fallbackFontSet) return;
    const displayList = currentDisplayList;
    const controller = new AbortController();
    activeAbortController = controller;
    setBusy(true);
    diffOutputEl.innerHTML = "";
    diffSummaryEl.textContent = "";
    try {
      const fonts = fontsRecord(familyFontSets, fallbackTiers());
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
