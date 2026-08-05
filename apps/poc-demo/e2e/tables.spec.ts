import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { clickCell, dispatchClipboard, getPdfText, goToEmptyParagraph, gotoEditor, pointEntryToViewport, pointForCell, waitForIdle } from "./helpers.js";

/**
 * Like lists.spec.ts, each scenario gets its own fresh page — table
 * mutations (add/delete row/column, page-break splits) reflow content
 * enough that hardcoded pixel offsets from an earlier scenario aren't
 * reliable once later content has reflowed around them.
 */
test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

async function dumpDoc(page: import("@playwright/test").Page): Promise<{ finalDoc: { content: unknown[] }; warning?: string }> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#dumpActionsBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("dump download produced no path");
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

/** Like dumpDoc, but via #saveBtn — includes the live `selection` JSON dumpDoc's recorder-based format doesn't expose directly. Refocuses the textarea afterward since clicking any real DOM button steals focus. */
async function saveDoc(page: import("@playwright/test").Page): Promise<{ doc: { content: unknown[] }; selection: { type?: string; pos?: number } }> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#saveBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("save download produced no path");
  const result = JSON.parse(fs.readFileSync(path, "utf8"));
  await page.evaluate(() => (document.querySelector("textarea") as HTMLTextAreaElement).focus());
  return result;
}

interface DumpNode {
  type: string;
  text?: string;
  content?: DumpNode[];
  attrs?: Record<string, unknown>;
}

/** Loads an exact doc via the debug hook, bypassing typing/clicking entirely — see gap-cursor.spec.ts's own copy of this helper for why the refocus is needed. */
async function loadDebugState(page: import("@playwright/test").Page, content: DumpNode[]): Promise<void> {
  await page.evaluate((doc) => (window as unknown as { __blankSheetLoadDebugState: (d: unknown) => void }).__blankSheetLoadDebugState({ type: "doc", content: doc }), content);
  await page.evaluate(() => document.querySelector("textarea")?.focus());
  await waitForIdle(page);
}

function para(text = ""): DumpNode {
  return { type: "paragraph", content: text ? [{ type: "text", text }] : [] };
}

function cell(text: string, attrs?: Record<string, unknown>): DumpNode {
  return { type: "table_cell", content: [para(text)], ...(attrs ? { attrs } : {}) };
}

function row(cells: DumpNode[]): DumpNode {
  return { type: "table_row", content: cells };
}

function simpleTable(rows: number, cols: number, prefix: string): DumpNode {
  return {
    type: "table",
    content: Array.from({ length: rows }, (_, r) => row(Array.from({ length: cols }, (_, c) => cell(`${prefix}${r}C${c}`)))),
  };
}

test("T1: Insert Table toolbar button creates a 3x3 table that renders identically on canvas and in the exported PDF", async ({
  page,
}) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);
  expect(logs).toHaveLength(0);

  // The table is all-empty cells, so it contributes no extractable PDF
  // text — the diff check (rasterized PDF vs. canvas, pixel-compared) is
  // the meaningful way to confirm the new RectItem grid-line rendering
  // (canvasRenderer.ts/pdfRenderer.ts) actually agrees between the two
  // renderers, not just that neither one crashed.
  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match, "diff summary reports a worst-page mismatch percentage").not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on the table's borders — small antialiasing fuzz only, not a structural miss").toBeLessThan(3);
});

test("T2: clicking a specific cell and typing places the text in that cell, not elsewhere", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);

  await clickCell(page, 0, 0);
  await page.keyboard.type("R0C0");
  await clickCell(page, 1, 1);
  await page.keyboard.type("R1C1");
  await waitForIdle(page);

  const text = await getPdfText(page, "|");
  const firstLine = text.split("\n")[0]!;
  expect(firstLine.indexOf("R0C0"), "row 0's cell text appears").toBeGreaterThanOrEqual(0);
  expect(firstLine.indexOf("R1C1"), "row 1's cell text appears").toBeGreaterThan(firstLine.indexOf("R0C0"));
});

test("T3: Tab/Shift+Tab move through cells in row-major order, wrapping to the next row", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);

  await clickCell(page, 0, 0);
  await page.keyboard.type("A");
  await page.keyboard.press("Tab");
  await page.keyboard.type("B");
  await page.keyboard.press("Tab");
  await page.keyboard.type("C");
  await page.keyboard.press("Tab"); // wraps from (0,2) to (1,0)
  await page.keyboard.type("D");
  await waitForIdle(page);

  const text = await getPdfText(page);
  expect(text.indexOf("A")).toBeGreaterThanOrEqual(0);
  expect(text.indexOf("B")).toBeGreaterThan(text.indexOf("A"));
  expect(text.indexOf("C")).toBeGreaterThan(text.indexOf("B"));
  expect(text.indexOf("D"), "Tab off the last column wraps into the next row").toBeGreaterThan(text.indexOf("C"));

  // Shift+Tab back from (1,0) to (0,2): typing there should land right at
  // the start of "C" (cursor lands at the target cell's text start).
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.type("X");
  await waitForIdle(page);
  const text2 = await getPdfText(page);
  expect(text2, "Shift+Tab moved back into the (0,2) cell").toContain("XC");
});

test("T4: Enter inside a cell adds a paragraph within that cell, not a new table row", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);

  await clickCell(page, 0, 0);
  await page.keyboard.type("LINE1");
  await page.keyboard.press("Enter");
  await page.keyboard.type("LINE2");
  await waitForIdle(page);

  const text = await getPdfText(page, "|");
  expect(text).toContain("LINE1");
  expect(text).toContain("LINE2");

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as { type: string; content: { content: { content: unknown[] }[] }[] };
  expect(table.type, "table is still the first (and only structural) block").toBe("table");
  expect(table.content, "Enter did not add a 4th table row").toHaveLength(3);
  const firstCell = table.content[0]!.content[0]!;
  expect(firstCell.content, "the cell itself now holds two paragraphs (LINE1, LINE2)").toHaveLength(2);
});

test("T5: Add/Delete Row and Column change the table shape, and the selection stays inside the table afterward (regression)", async ({
  page,
}) => {
  // Regression test for a real bug caught during manual verification: the
  // row/column mutation commands (state.ts) rebuild the whole table node
  // and replace it via tr.replaceWith — ProseMirror's default selection
  // mapping for a whole-node replace just resolves the old (now-deleted)
  // selection to the nearest position OUTSIDE the replaced range, silently
  // kicking the cursor out of the table and disabling every other row/
  // column toolbar button immediately after using one of them. Fixed by
  // having each mutating command explicitly re-anchor the selection inside
  // the rebuilt table (state.ts's posInCell helper).
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);
  await clickCell(page, 0, 0);
  await waitForIdle(page);

  await expect(page.locator("#addRowBtn")).toBeEnabled();
  await page.locator("#addRowBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#addRowBtn"), "still enabled after Add Row — selection stayed inside the table").toBeEnabled();
  await expect(page.locator("#addColumnBtn")).toBeEnabled();

  await page.locator("#addColumnBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#deleteColumnBtn"), "still enabled after Add Column").toBeEnabled();

  let dump = await dumpDoc(page);
  let table = dump.finalDoc.content[0] as { content: { content: unknown[] }[] };
  expect(table.content, "4 rows after Add Row").toHaveLength(4);
  expect(table.content[0]!.content, "4 columns after Add Column").toHaveLength(4);

  await page.locator("#deleteColumnBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#deleteRowBtn"), "still enabled after Delete Column").toBeEnabled();
  await page.locator("#deleteRowBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#deleteRowBtn"), "still enabled after Delete Row").toBeEnabled();

  dump = await dumpDoc(page);
  table = dump.finalDoc.content[0] as { content: { content: unknown[] }[] };
  expect(table.content, "back to 3 rows after Delete Row").toHaveLength(3);
  expect(table.content[0]!.content, "back to 3 columns after Delete Column").toHaveLength(3);
});

test("T6: a table taller than one page moves whole rows to the next page, with no row lost or content dropped", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);
  await clickCell(page, 0, 0);
  await page.keyboard.type("SENTINEL");
  await waitForIdle(page);

  // 28 rows * 33pt/row ≈ 924pt, comfortably more than one page's ~698pt
  // content height — the table alone must span at least two pages.
  for (let i = 0; i < 25; i++) await page.locator("#addRowBtn").click();
  await waitForIdle(page);

  expect(logs, "no crash while laying out/pagination-splitting a multi-page table").toHaveLength(0);

  const resultText = (await page.locator("#result").textContent()) ?? "";
  expect(/^(\d+) page\(s\)/.exec(resultText)?.[1], "document now spans more than one page").not.toBe("1");

  const text = await getPdfText(page);
  expect(text, "content typed before growing the table survives the page split").toContain("SENTINEL");

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as { content: unknown[] };
  expect(table.content, "every row survives being split across pages, none silently dropped").toHaveLength(28);
});

test("T7: copying a table and pasting it elsewhere round-trips via clipboard HTML", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);
  await clickCell(page, 0, 0);
  await page.keyboard.type("CELLTEXT");
  await waitForIdle(page);

  await page.keyboard.press("Control+Home");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowDown");
  await waitForIdle(page);

  const copy = await dispatchClipboard(page, "copy");
  expect(copy["text/html"], "the table serializes to real <table> markup, not flattened text").toContain("<table>");
  expect(copy["text/html"]).toContain("CELLTEXT");

  await page.keyboard.press("Control+End");
  await waitForIdle(page);
  await dispatchClipboard(page, "paste", { "text/html": copy["text/html"], "text/plain": copy["text/plain"] });
  await waitForIdle(page);

  const text = await getPdfText(page);
  const occurrences = (text.match(/CELLTEXT/g) || []).length;
  expect(occurrences, "the cell's text exists both in the original table and the pasted copy").toBe(2);
});

test("T8: a single row taller than a full page is split line-by-line across pages, with no blank page and no dropped content (regression)", async ({
  page,
}) => {
  // Regression test for a real bug: a row's own content height can exceed a
  // full page's content height (e.g. one cell holds a lot of pasted text).
  // The MVP's "whole row moves to the next page as a unit" pagination rule
  // has no page such a row could ever fit on — layout.ts used to flush a
  // spurious blank page and then still draw the row past the page's pixel
  // bounds (silently invisible, though intact in the doc). Fixed via
  // layout.ts's emitOversizedRow, which splits just that one row line by
  // line, walking every cell's line-stream in lockstep across as many pages
  // as it needs.
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);
  await clickCell(page, 0, 0);

  const longText = Array.from({ length: 60 }, (_, i) => `line ${i} of some reasonably long filler text to force wrapping`).join(" ");
  await dispatchClipboard(page, "paste", { "text/plain": longText });
  await waitForIdle(page);

  expect(logs, "no crash while laying out an oversized row").toHaveLength(0);

  const resultText = (await page.locator("#result").textContent()) ?? "";
  const pageCount = Number(/^(\d+) page\(s\)/.exec(resultText)?.[1]);
  expect(pageCount, "the oversized row's content forces the document across several pages").toBeGreaterThan(1);

  const text = await getPdfText(page, " ");
  expect(text, "the start of the pasted text survives").toContain("line 0 of some reasonably long filler text");
  expect(text, "the end of the pasted text survives — nothing silently clipped off a page").toContain("line 59 of some reasonably long filler text");

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as { content: { content: { content: unknown[] }[] }[] };
  expect(table.content, "still a 3x3 table structurally — only the first cell's content grew").toHaveLength(3);
  const firstCellParas = table.content[0]!.content[0]!.content;
  expect(firstCellParas, "the long text is still one single paragraph in the document model").toHaveLength(1);
});

test("T9: Backspace merging an empty paragraph in a table cell keeps the cursor in that cell instead of jumping to the next one (regression)", async ({
  page,
}) => {
  // Regression test for a real bug: Backspace at the start of a cell's 2nd
  // (now-empty, after deleting typed text) paragraph merges it back into
  // the 1st paragraph via a raw tr.delete, which removes the empty
  // paragraph node entirely. The old cursor position was strictly INSIDE
  // that now-deleted node, so ProseMirror's default forward-biased
  // Selection.near mapping walked past the end of the cell into the next
  // cell's paragraph — typing after Backspace landed in the wrong cell.
  // Fixed in state.ts's deleteBackward by explicitly re-resolving the
  // selection with a backward bias after the delete.
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);
  await clickCell(page, 0, 0);

  await page.keyboard.type("hello");
  await page.keyboard.press("Enter");
  await page.keyboard.type("world");
  await waitForIdle(page);
  for (let i = 0; i < 5; i++) await page.keyboard.press("Backspace"); // delete "world", back to an empty 2nd paragraph
  await waitForIdle(page);
  await page.keyboard.press("Backspace"); // merge the empty 2nd paragraph back into "hello"
  await waitForIdle(page);
  await page.keyboard.type("X");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as { content: { content: { content: { content?: { text: string }[] }[] }[] }[] };
  const firstCellParas = table.content[0]!.content[0]!.content;
  expect(firstCellParas, "the merge collapsed back to a single paragraph in the cell").toHaveLength(1);
  expect(firstCellParas[0]!.content?.[0]?.text, "the cursor stayed in the same cell — X was appended to helloX").toBe("helloX");
  const secondCellParas = table.content[0]!.content[1]!.content;
  expect(secondCellParas[0]!.content ?? [], "the next cell over stayed untouched").toHaveLength(0);
});

test("T10: Add Column re-wraps existing cell content at the new (narrower) column width instead of serving stale cached lines (regression)", async ({
  page,
}) => {
  // Regression test for a real bug: the shape/line-break cache
  // (getCachedLines) was keyed only by list-nesting depth, not by the
  // actual width a node was wrapped at. Add/Delete Column changes every
  // cell's column width without changing depth, font, or page content
  // width, and an untouched cell keeps its exact paragraph node reference
  // across the table rebuild — so the cache kept serving lines wrapped at
  // the OLD (wider) column width, visually overlapping into the next
  // column, until some unrelated edit happened to replace that paragraph's
  // node reference. Also broke hit-testing: clicking into the visually
  // overlapped area of the next cell resolved to the end of the stale,
  // overflowing line in the FIRST cell instead. Fixed by adding width to
  // the cache key.
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);
  await clickCell(page, 0, 0);

  await page.keyboard.type("supercalifragilisticexpialidocious another reasonably long word here too");
  await waitForIdle(page);

  await page.locator("#addColumnBtn").click();
  await waitForIdle(page);

  // Click the 2nd column (index 1) of the now-4-column table's row 0 — the
  // cell's own live cellBounds already reflects the new column width and
  // the row's now-taller height, so there's no column-width math to
  // re-derive by hand here.
  await clickCell(page, 0, 1);
  await page.keyboard.type("SENTINEL");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as { content: { content: { content: { content?: { text: string }[] }[] }[] }[] };
  const firstCellText = table.content[0]!.content[0]!.content[0]!.content?.[0]?.text;
  expect(firstCellText, "the long word's own cell is untouched by the click+type").toBe(
    "supercalifragilisticexpialidocious another reasonably long word here too",
  );
  const secondCellText = table.content[0]!.content[1]!.content[0]!.content?.[0]?.text;
  expect(secondCellText, "clicking into the 2nd column typed into the 2nd column's cell, not the 1st").toBe("SENTINEL");
  // Content integrity is already verified structurally above (exact string
  // match) — not re-checked via getPdfText here, since the long word is
  // wide enough to force a legal-break-free forced mid-word split at the
  // narrower post-Add-Column width, and PDF text extraction joins across
  // that split with a separator, breaking substring matching for reasons
  // unrelated to this regression.
});

test("T11: right after Insert Table, the cursor is already in the first cell — no click needed before typing (regression)", async ({ page }) => {
  // Regression test for a real bug: insertTable used a plain
  // tr.replaceSelectionWith with no follow-up setSelection, so
  // ProseMirror's default selection mapping left the cursor wherever
  // "near" the old (now-replaced) selection resolved — typically right
  // after the table, not inside its first cell. Fixed by locating the
  // newly-inserted table node (by reference, since replaceSelectionWith
  // can expand the replaced range unpredictably) and explicitly setting
  // the selection into its (0, 0) cell.
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);

  await page.keyboard.type("HELLO"); // no click into any cell first
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as { type: string; content: { content: { content: { content?: { text: string }[] }[] }[] }[] };
  expect(table.type, "typing landed inside the table, not in a paragraph after it").toBe("table");
  const firstCellParas = table.content[0]!.content[0]!.content;
  expect(firstCellParas[0]!.content?.[0]?.text, "typed text landed in the (0, 0) cell").toBe("HELLO");
});

// Must match layout.ts's exported MIN_TABLE_COLUMN_WIDTH_PT — not imported
// directly (this file follows the existing convention elsewhere of
// hardcoding layout constants with a comment, rather than reaching into
// doc-core from an e2e spec).
const MIN_TABLE_COLUMN_WIDTH_PT = 30;

/**
 * Page-relative pixel point for the boundary between col0/col1 of a fresh,
 * un-resized 3x3 table, vertically inside row 0. Deliberately still
 * pixel-derived, unlike clickCell/pointForCell above: T12-T15 test the
 * column-RESIZE drag itself (hover cursor, exact colWidths deltas from a
 * known drag distance), which needs the boundary's own coordinate, not any
 * cell's center — there's no content-addressed or cellBounds-based
 * equivalent for "the line between two cells."
 */
async function boundaryPoint(page: import("@playwright/test").Page): Promise<{ x: number; y: number }> {
  const wrapper = page.locator(".page-wrapper").nth(0);
  await wrapper.evaluate((el) => el.scrollIntoView({ block: "start" }));
  const box = await wrapper.boundingBox();
  if (!box) throw new Error("page-wrapper[0] has no bounding box");
  const PT_TO_PX = 96 / 72;
  const contentWidthPt = 595.28 - 72 * 2;
  const colWidthPt = contentWidthPt / 3;
  const boundaryXPt = 72 + colWidthPt;
  const yPt = 72 + 16;
  return { x: box.x + boundaryXPt * PT_TO_PX, y: box.y + yPt * PT_TO_PX };
}

test("T12: dragging a column boundary resizes the two adjacent columns and keeps the table's total width fixed", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);

  const { x, y } = await boundaryPoint(page);
  const PT_TO_PX = 96 / 72;

  // Hovering near the boundary shows a resize cursor — the only
  // discoverability affordance for this feature (no drag handle is drawn).
  await page.mouse.move(x, y);
  await waitForIdle(page);
  const cursor = await page.evaluate(() => (document.querySelector("canvas.page") as HTMLElement | null)?.style.cursor);
  expect(cursor, "hovering a column boundary shows a col-resize cursor").toBe("col-resize");

  await page.mouse.down();
  await page.mouse.move(x + 40 * PT_TO_PX, y, { steps: 5 });
  await page.mouse.up();
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as { attrs?: { colWidths?: number[] } };
  const colWidths = table.attrs?.colWidths;
  expect(colWidths, "colWidths is now a concrete 3-entry array").toHaveLength(3);
  const [c0, c1, c2] = colWidths!;
  // A fresh, never-resized 3-column table starts every column at an equal
  // split: contentWidthPt (451.28) / 3.
  expect(c0! - 150.42666666666665, "col0 grew by ~40pt").toBeCloseTo(40, -1);
  expect(c1! - 150.42666666666665, "col1 shrank by the same ~40pt").toBeCloseTo(-40, -1);
  expect(c2, "col2 (not adjacent to the dragged boundary) is untouched").toBeCloseTo(150.42666666666665, 5);
});

test("T13: dragging a column boundary far past the limit clamps both sides at MIN_TABLE_COLUMN_WIDTH_PT instead of going negative", async ({
  page,
}) => {
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);

  const { x, y } = await boundaryPoint(page);
  const PT_TO_PX = 96 / 72;

  await page.mouse.move(x, y);
  await page.mouse.down();
  // Drag far past col1's own width (~110pt) — should clamp, not crash or
  // produce a negative/zero column width.
  await page.mouse.move(x + 500 * PT_TO_PX, y, { steps: 8 });
  await page.mouse.up();
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as { attrs?: { colWidths?: number[] } };
  const colWidths = table.attrs?.colWidths!;
  expect(colWidths[1], "col1 clamped at the minimum instead of going negative").toBeCloseTo(MIN_TABLE_COLUMN_WIDTH_PT, 5);
  // A fresh, never-resized 3-column table starts every column at an equal
  // split: contentWidthPt (451.28) / 3.
  expect(colWidths[0]! + colWidths[1]!, "the two adjacent columns still sum to their original combined width").toBeCloseTo(
    150.42666666666665 * 2,
    5,
  );
});

test("T14: Add Column / Delete Column keep colWidths in sync with an already-resized table", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);

  const { x, y } = await boundaryPoint(page);
  const PT_TO_PX = 96 / 72;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 40 * PT_TO_PX, y, { steps: 5 });
  await page.mouse.up();
  await waitForIdle(page);

  let dump = await dumpDoc(page);
  let table = dump.finalDoc.content[0] as { attrs?: { colWidths?: number[] } };
  const resizedWidths = table.attrs!.colWidths!;
  expect(resizedWidths).toHaveLength(3);

  await clickCell(page, 0, 0);
  await page.locator("#addColumnBtn").click();
  await waitForIdle(page);

  dump = await dumpDoc(page);
  table = dump.finalDoc.content[0] as { attrs?: { colWidths?: number[] } };
  const afterAdd = table.attrs!.colWidths!;
  expect(afterAdd, "colWidths grew to 4 entries, staying in sync with the new column").toHaveLength(4);
  expect(afterAdd[0], "the new column (inserted after col0) duplicates col0's width").toBe(afterAdd[1]);
  expect(afterAdd[0], "col0 itself is unchanged by the insert").toBe(resizedWidths[0]);
  expect(afterAdd[2], "the original col1 shifted right but kept its width").toBe(resizedWidths[1]);
  expect(afterAdd[3], "the original col2 shifted right but kept its width").toBe(resizedWidths[2]);

  await page.locator("#deleteColumnBtn").click();
  await waitForIdle(page);

  dump = await dumpDoc(page);
  table = dump.finalDoc.content[0] as { attrs?: { colWidths?: number[] } };
  const afterDelete = table.attrs!.colWidths!;
  expect(afterDelete, "back to 3 entries after Delete Column").toEqual(resizedWidths);
});

test("T15: hovering a column boundary inside an oversized row's overflow page still shows a resize cursor (regression)", async ({ page }) => {
  // Regression test for a real bug: emitOversizedRow (layout.ts) left
  // `cellBounds` undefined on every glyph it emits, so a column boundary
  // that only appears on an oversized row's continuation page (rather than
  // the row's first/normal page) had no geometry for findColumnResizeTarget
  // to hit-test against — hovering it silently did nothing. Fixed by
  // giving each page-segment its own per-column cellBounds objects, with
  // their height patched in once the segment's actual height is known
  // (after it finishes packing lines).
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);
  await clickCell(page, 0, 0);

  const longText = Array.from({ length: 60 }, (_, i) => `line ${i} of some reasonably long filler text to force wrapping`).join(" ");
  await dispatchClipboard(page, "paste", { "text/plain": longText });
  await waitForIdle(page);

  const wrapper2 = page.locator(".page-wrapper").nth(1);
  await wrapper2.evaluate((el) => el.scrollIntoView({ block: "start" }));
  const box2 = await wrapper2.boundingBox();
  if (!box2) throw new Error("page-wrapper[1] has no bounding box");

  const PT_TO_PX = 96 / 72;
  const contentWidthPt = 595.28 - 72 * 2;
  const colWidthPt = contentWidthPt / 3;
  const boundaryXPt = 72 + colWidthPt;
  const yPt = 72 + 16;
  await page.mouse.move(box2.x + boundaryXPt * PT_TO_PX, box2.y + yPt * PT_TO_PX);
  await waitForIdle(page);

  const cursor = await page.evaluate(() => (document.querySelectorAll("canvas.page")[1] as HTMLElement | undefined)?.style.cursor);
  expect(cursor, "a resize cursor shows on page 2, inside the oversized row's own continuation").toBe("col-resize");
});

test("T16: a table left as the doc's last block is exitable via a gap cursor, with no auto-inserted paragraph reserved for it (regression)", async ({
  page,
}) => {
  // Regression test for a real bug: `doc` content is `block+` and `table`
  // is a `block`-group node like any other, so a table left as the very
  // last block was a dead end — no textblock after it to click into or
  // arrow-down onto, so there was no way to add a paragraph below it.
  // Originally fixed via an appendTransaction plugin that unconditionally
  // inserted a trailing paragraph after any such table — functionally
  // correct, but it permanently reserved a full line of vertical space in
  // the saved document whether or not the user ever used it. Superseded by
  // a proper gap cursor (editor/gapCursor.ts): a collapsed, positional
  // selection that can rest right after the table with NO document change,
  // and only materializes a real paragraph once the user actually types
  // there.
  await page.locator("textarea").focus();
  await page.keyboard.press("Control+a");
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);

  let dump = await dumpDoc(page);
  expect(dump.finalDoc.content.map((n) => (n as { type: string }).type), "table is the doc's only block — no auto-inserted paragraph").toEqual([
    "table",
  ]);
  // dumpDoc clicks a real DOM button, stealing focus from the hidden
  // textarea (standard browser behavior) — refocus before the next
  // keyboard-driven step, or it silently reaches nothing.
  await page.evaluate(() => (document.querySelector("textarea") as HTMLTextAreaElement).focus());

  // Ctrl+End first lands inside the table's last cell (the same convention
  // Ctrl+Home already uses to land in a leading table's first cell) — an
  // explicit further ArrowDown from there is what reaches the gap cursor
  // just past the table, mirroring how ArrowLeft/Up already reach a gap
  // cursor beside a leading dead-end block from within adjacent real text.
  await page.keyboard.press("Control+End");
  await waitForIdle(page);
  await page.keyboard.press("ArrowDown");
  await waitForIdle(page);
  const saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");

  await page.keyboard.type("after-table");
  await waitForIdle(page);

  dump = await dumpDoc(page);
  expect(dump.finalDoc.content.map((n) => (n as { type: string }).type)).toEqual(["table", "paragraph"]);
  const last = dump.finalDoc.content.at(-1) as { type: string; content?: [{ text?: string }] };
  expect(last.type).toBe("paragraph");
  expect(last.content?.[0]?.text).toBe("after-table");
});

test("T17: an oversized row that ISN'T the table's first row reuses the remaining room on its current page instead of jumping straight to a fresh one (regression)", async ({
  page,
}) => {
  // Regression test for a real bug: emitOversizedRow (layout.ts)
  // unconditionally flushed to a fresh page before splitting an oversized
  // row line-by-line, discarding whatever room was left on the CURRENT
  // page even when there was plenty (e.g. after a short first row) —
  // visually the whole row appeared to "teleport" to the next page. Fixed
  // by only flushing first when there isn't room for even the row's own
  // first line on the current page; otherwise the split starts wherever
  // the row already is. A second, related bug surfaced while fixing this:
  // the lockstep line-packer's shared step size incorrectly folded in a
  // finished neighboring cell's trailing paragraph-spacing (meant for
  // separating that CELL's own next paragraph, which doesn't exist),
  // inflating the gap after the growing cell's very first line only.
  // Select-all + Insert Table (rather than goToEmptyParagraph) so the
  // table is the doc's ONLY content — otherwise the fixture's own trailing
  // paragraphs (still present after just navigating to an empty leading
  // paragraph) would add pages of their own, unrelated to the row-1
  // overflow this test is actually pinning down.
  await page.locator("textarea").focus();
  await page.keyboard.press("Control+a");
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);

  // Row 0 stays a single short empty row (33pt); grow row 1 (the SECOND
  // row, not the first) past a full page's height by pasting just enough
  // repeated filler that it becomes oversized without needing more total
  // content than a leftover-space reuse can save a whole page on.
  await clickCell(page, 1, 0);
  const filler = "This is a line of filler text to grow the row height gradually. ".repeat(21);
  await dispatchClipboard(page, "paste", { "text/plain": filler });
  await waitForIdle(page);

  // With the bug, the oversized row's split always starts on a fresh page
  // regardless of how much room row 0 left behind, needing 3 pages total
  // for this much content; the fix reuses that leftover room, needing 2.
  const pageCount = await page.locator(".page-wrapper").count();
  expect(pageCount, "row 1's split reuses page 1's leftover room instead of wasting it on a forced fresh page").toBe(2);

  // No content lost or duplicated across the page-break split.
  const text = await getPdfText(page, " ");
  expect(text.match(/gradually/g)?.length).toBe(21);
});

/** Fills every cell of a fresh 3x3 table with a distinct label ("R{row}C{col}") so later assertions can tell exactly which cells were touched. */
async function fillTable3x3(page: import("@playwright/test").Page): Promise<void> {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      await clickCell(page, r, c);
      await page.keyboard.type(`R${r}C${c}`);
    }
  }
  await waitForIdle(page);
}

interface DumpTextNode {
  text?: string;
}
interface DumpParagraphNode {
  content?: DumpTextNode[];
}
interface DumpCellNode {
  content: DumpParagraphNode[];
}
interface DumpRowNode {
  content: DumpCellNode[];
}
interface DumpTableNode {
  content: DumpRowNode[];
}

/** Concatenates a table_cell node's own text across all its paragraphs. */
function cellText(table: DumpTableNode, row: number, col: number): string {
  const cell = table.content[row]!.content[col]!;
  return cell.content.map((para) => para.content?.map((t) => t.text ?? "").join("") ?? "").join("\n");
}

/** Drags from one cell's center to another's — same page.mouse down/move/up shape as T12's column-boundary drag. */
async function dragCells(page: import("@playwright/test").Page, from: { row: number; col: number }, to: { row: number; col: number }): Promise<void> {
  const startPoint = await pointForCell(page, from.row, from.col);
  const endPoint = await pointForCell(page, to.row, to.col);
  const start = await pointEntryToViewport(page, startPoint.pageIndex, startPoint.xPt, startPoint.yPt);
  const end = await pointEntryToViewport(page, endPoint.pageIndex, endPoint.xPt, endPoint.yPt);
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 5 });
  await page.mouse.up();
  await waitForIdle(page);
}

test("T18: dragging from one table cell to another selects the rectangle between them, and Delete clears only those cells", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);
  await fillTable3x3(page);

  await dragCells(page, { row: 0, col: 0 }, { row: 1, col: 1 });
  await page.keyboard.press("Delete");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as DumpTableNode;
  for (const [row, col] of [
    [0, 0],
    [0, 1],
    [1, 0],
    [1, 1],
  ]) {
    expect(cellText(table, row!, col!), `cell (${row},${col}) inside the dragged rectangle was cleared`).toBe("");
  }
  for (const [row, col] of [
    [0, 2],
    [1, 2],
    [2, 0],
    [2, 1],
    [2, 2],
  ]) {
    expect(cellText(table, row!, col!), `cell (${row},${col}) outside the rectangle is untouched`).toBe(`R${row}C${col}`);
  }
});

test("T19: Escape collapses an active cell selection to a caret in the anchor cell instead of leaving the block selected", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);
  await fillTable3x3(page);

  await dragCells(page, { row: 0, col: 0 }, { row: 1, col: 1 });
  await page.keyboard.press("Escape");
  await page.keyboard.type("Z");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as DumpTableNode;
  expect(cellText(table, 0, 0), "typing after Escape lands only in the anchor cell (0,0), at its start").toBe("ZR0C0");
  expect(cellText(table, 0, 1), "the other cells inside the old rectangle were NOT cleared by Escape").toBe("R0C1");
  expect(cellText(table, 1, 0)).toBe("R1C0");
  expect(cellText(table, 1, 1)).toBe("R1C1");
});

test("T20: copying a cell selection produces an HTML table trimmed to exactly the selected rows/columns", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);
  await fillTable3x3(page);

  await dragCells(page, { row: 0, col: 0 }, { row: 1, col: 1 });
  const copy = await dispatchClipboard(page, "copy");

  expect(copy["text/html"], "serializes as real <table> markup").toContain("<table>");
  for (const inside of ["R0C0", "R0C1", "R1C0", "R1C1"]) {
    expect(copy["text/html"], `${inside} is inside the selected 2x2 rectangle`).toContain(inside);
  }
  for (const outside of ["R0C2", "R1C2", "R2C0", "R2C1", "R2C2"]) {
    expect(copy["text/html"], `${outside} is outside the selected rectangle`).not.toContain(outside);
  }
});

test("T21: ArrowDown/Up between two tables with a paragraph between them lands in the paragraph, not the other table (regression)", async ({
  page,
}) => {
  // Regression test: `moveVertical`'s "same column, adjacent row" search
  // used to match on grid column alone, with no table identity — a same-
  // column cell in a completely unrelated later/earlier table matched
  // before the correct, closer paragraph in between ever got a chance,
  // teleporting the caret straight into the far table.
  await loadDebugState(page, [simpleTable(2, 2, "A"), para("middle"), simpleTable(2, 2, "B")]);

  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  await page.keyboard.press("ArrowDown"); // table A: row 0 -> row 1
  await waitForIdle(page);
  await page.keyboard.press("ArrowDown"); // exit table A -> the paragraph between the tables
  await waitForIdle(page);
  await page.keyboard.type("X");
  await waitForIdle(page);

  let saved = await saveDoc(page);
  let docContent = saved.doc.content as unknown as DumpNode[];
  expect(docContent.map((n) => n.type)).toEqual(["table", "paragraph", "table"]);
  expect(docContent[1]?.content?.[0]?.text).toContain("X");

  // Mirror check going the other way: ArrowUp from table B back into the
  // same paragraph, not table A. However many presses it takes depends on
  // whether Ctrl+End landed inside table B's last cell or already on its
  // own trailing gap (table node-size arithmetic, same caveat G6 notes) —
  // loop pressing ArrowUp, retrying the type after each press, until it
  // actually lands in the paragraph (bounded so a real regression still
  // fails instead of hanging).
  await page.keyboard.press("Control+End");
  await waitForIdle(page);
  let landedInParagraph = false;
  for (let i = 0; i < 6 && !landedInParagraph; i++) {
    await page.keyboard.press("ArrowUp");
    await waitForIdle(page);
    await page.keyboard.type("Y");
    await waitForIdle(page);
    saved = await saveDoc(page);
    docContent = saved.doc.content as unknown as DumpNode[];
    if (docContent[1]?.type === "paragraph" && docContent[1]?.content?.[0]?.text?.includes("Y")) {
      landedInParagraph = true;
    } else {
      // Typing "Y" in the wrong place (still inside a table cell) mutates
      // the doc — undo it before trying the next ArrowUp press.
      await page.keyboard.press("Control+z");
      await waitForIdle(page);
    }
  }

  expect(landedInParagraph).toBe(true);
  saved = await saveDoc(page);
  docContent = saved.doc.content as unknown as DumpNode[];
  expect(docContent[1]?.content?.[0]?.text).toContain("Y");
});

test("T22: ArrowDown out of a wide (colspan) cell stays in the column `moveVertical` actually picked, even when sticky-x geometrically overshoots it (regression)", async ({
  page,
}) => {
  // Regression test: `moveVertical`'s sticky-x re-hit-test used to call
  // `hitTestPoint` with only `(pageIndex, x, y)` — independently re-deriving
  // "which cell" purely by geometric x/y containment, discarding the column
  // `moveVertical`'s own grid-column-index search had already committed to.
  // A colspan-2 header's caret sits at column index 0 (its own top-left grid
  // position) regardless of how far right its text visually extends, so
  // ArrowDown always targets row 1's column-0 cell — but the header's wide
  // text can put the sticky x well past that narrow cell's own right edge,
  // which used to make the old geometric re-derivation independently (and
  // wrongly) pick column 1 instead.
  await loadDebugState(page, [
    {
      type: "table",
      attrs: { colWidths: [80, 300] },
      content: [row([cell("MEDIUMLENGTHHEADER", { colspan: 2 })]), row([cell("R1C0"), cell("R1C1")])],
    },
  ]);

  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  await page.keyboard.press("End"); // header's text end — well past column 0's own 80pt width
  await waitForIdle(page);
  await page.keyboard.press("ArrowDown");
  await waitForIdle(page);
  await page.keyboard.type("X");
  await waitForIdle(page);

  const saved = await saveDoc(page);
  const row1 = (saved.doc.content[0] as unknown as DumpNode).content![1]!;
  const cell0Text = row1.content![0]!.content?.[0]?.content?.[0]?.text ?? "";
  const cell1Text = row1.content![1]!.content?.[0]?.content?.[0]?.text ?? "";
  expect(cell0Text, "stays in column 0, matching the header's own grid column").toContain("X");
  expect(cell1Text, "does not spill into column 1 just because sticky-x overshot column 0's width").not.toContain("X");
});

test("T23: ArrowUp from a table's top row never moves the caret visually downward into a neighboring wrapped cell (regression)", async ({
  page,
}) => {
  // Regression test: `layoutTable` emits row-major, but within one row each
  // cell's own wrapped lines are pushed contiguously before the next
  // cell's — so at the table's top row, an earlier (narrower) column
  // wrapping to several lines can sit right before a later column's single
  // line in array order, despite its last line's Y being visually BELOW
  // that line. The old fully-unrestricted step-4 search picked it anyway,
  // so ArrowUp could move the caret down instead of to the real content
  // above the table.
  const wrappingText = "AAAAA BBBBB CCCCC DDDDD EEEEE FFFFF GGGGG HHHHH";
  await loadDebugState(page, [
    para("above"),
    { type: "table", attrs: { colWidths: [50, 400] }, content: [row([cell(wrappingText), cell("short")])] },
  ]);

  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  await page.keyboard.press("Tab"); // into the short, single-line second column
  await waitForIdle(page);
  await page.keyboard.press("ArrowUp"); // nothing above but the paragraph — must not jump sideways instead
  await waitForIdle(page);
  await page.keyboard.type("Y");
  await waitForIdle(page);

  const saved = await saveDoc(page);
  const first = saved.doc.content[0] as unknown as DumpNode;
  expect(first.type, "landed in the real paragraph above the table").toBe("paragraph");
  expect(first.content?.[0]?.text).toContain("Y");
  expect(JSON.stringify(saved.doc.content[1]), "neither table cell was touched").not.toContain("Y");
});

test("T24: inserting a table while the cursor is already inside another table creates two real sibling tables (regression)", async ({
  page,
}) => {
  // Regression test: `insertTable` called `replaceSelectionWith` unconditionally
  // — a `table` can never nest inside a `table_cell` (content is
  // "paragraph+", `defining: true`), so ProseMirror's fitting logic found
  // no valid slot and silently dropped the whole insert: no error, no
  // visual change, the second table simply never appeared.
  await loadDebugState(page, [simpleTable(2, 2, "A")]);
  await page.keyboard.press("Control+Home");
  await waitForIdle(page);

  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);

  const saved = await saveDoc(page);
  expect((saved.doc.content as unknown as DumpNode[]).map((n) => n.type)).toEqual(["table", "table"]);
  expect(saved.selection.type, "cursor lands in the new table's first cell").toBe("text");
});

test("T25: two directly adjacent tables (no paragraph between) are reachable and typable via keyboard and click (regression)", async ({
  page,
}) => {
  // Regression test for the reported bug ("cannot type text if two tables
  // are adjacent"): `TextSelection.near` never bounces crossing straight
  // from one table into a directly-adjacent one — real, reachable content
  // (the next table's own first cell) sits right there — so the existing
  // reactive gap-cursor fallback never fired, and the boundary between the
  // two tables was structurally unreachable by any means.
  await loadDebugState(page, [simpleTable(2, 2, "A"), simpleTable(2, 2, "B")]);

  await page.keyboard.press("Control+End");
  await waitForIdle(page);
  // Ctrl+End can itself land directly on table B's own TRAILING gap (past
  // the very end of the doc) rather than inside its last cell — a
  // different gap than the one between the two tables — and however many
  // more ArrowUp presses it then takes to actually reach the intertable gap
  // depends on table node-size arithmetic (same caveat G6 notes). Keep
  // pressing and probing (type, check the doc split correctly into
  // ["table","paragraph","table"], undo if not) until it lands on the real
  // gap BETWEEN the two tables specifically.
  let reachedIntertableGap = false;
  let saved = await saveDoc(page);
  let docContent = saved.doc.content as unknown as DumpNode[];
  for (let i = 0; i < 6 && !reachedIntertableGap; i++) {
    await page.keyboard.press("ArrowUp");
    await waitForIdle(page);
    saved = await saveDoc(page);
    if (saved.selection.type !== "gap") continue;
    await page.keyboard.type("BETWEEN");
    await waitForIdle(page);
    saved = await saveDoc(page);
    docContent = saved.doc.content as unknown as DumpNode[];
    if (docContent.map((n) => n.type).join(",") === "table,paragraph,table" && docContent[1]?.content?.[0]?.text === "BETWEEN") {
      reachedIntertableGap = true;
    } else {
      await page.keyboard.press("Control+z");
      await waitForIdle(page);
      saved = await saveDoc(page);
      docContent = saved.doc.content as unknown as DumpNode[];
    }
  }

  expect(reachedIntertableGap).toBe(true);
  expect(docContent.map((n) => n.type)).toEqual(["table", "paragraph", "table"]);
  expect(docContent[1]?.content?.[0]?.text).toBe("BETWEEN");
});

test("T26: the RENDERED gap-cursor indicator after a table sits at the table's own bottom edge, not inside a cell (regression)", async ({
  page,
}) => {
  // Regression test for a visual-only bug: the gap cursor AFTER a table
  // (reached via Ctrl+End, or ArrowDown out of the last row) already had
  // the right doc position — reported as "internally correct, but visually
  // it's rendering inside, at the top of the last cell" instead of below
  // the table. caretGeometry.ts's gapCursorRectFor had no table-aware
  // placement (only ImageItem and horizontal_rule's RectItem carried the
  // doc-position info it needs); a table gap fell back to caretRectFor's
  // "nearest glyph run" approximation, which resolved to the last cell's
  // own text line — inside the table, not below it. Fixed via
  // `tableRowBounds`, which unions the bottom row's own cell geometry
  // (already present as `cellBounds` on each cell's glyph runs) to place
  // the indicator at the table's real bottom edge.
  await loadDebugState(page, [simpleTable(3, 2, "A")]);

  await page.keyboard.press("Control+End");
  await waitForIdle(page);
  const saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");

  // Ground truth for the last row's own cell geometry, read independently
  // via the debug hook (not via gapCursorRectFor itself) and converted to
  // real on-screen pixels FIRST — pointEntryToViewport scrolls the page
  // wrapper into view as a side effect, which would shift page-relative
  // pixel coordinates read before vs. after it runs, so `.gap-cursor`'s
  // own bounding box is read only once the scroll position has settled.
  const lastCellCenterPt = await pointForCell(page, 2, 0);
  const lastCellCenterPx = await pointEntryToViewport(page, lastCellCenterPt.pageIndex, lastCellCenterPt.xPt, lastCellCenterPt.yPt);

  const gapBox = await page.locator(".gap-cursor").boundingBox();
  if (!gapBox) throw new Error(".gap-cursor has no bounding box");

  // The indicator must be BELOW the last cell's own vertical center (not
  // near its top, which is what the pre-fix "nearest run" approximation
  // produced) — this is what distinguishes "below the table" from "inside
  // the last cell".
  expect(gapBox.y, "gap indicator should be below the last row's own cell center, not near its top").toBeGreaterThan(lastCellCenterPx.y);
});
