import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { clickAt, dispatchClipboard, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

/**
 * Same geometry as tables.spec.ts's own copy (see its doc comment for the
 * derivation) — duplicated here rather than shared, matching this suite's
 * established "each spec file owns its own helpers" convention.
 */
function cellCenterPx(row: number, col: number): { x: number; y: number } {
  const PT_TO_PX = 96 / 72;
  const contentWidthPt = 595.28 - 72 * 2;
  const colWidthPt = contentWidthPt / 3;
  const rowHeightPt = 33;
  const xPt = 72 + (col + 0.5) * colWidthPt;
  const yPt = 72 + (row + 0.5) * rowHeightPt;
  return { x: xPt * PT_TO_PX, y: yPt * PT_TO_PX };
}

async function clickCell(page: Page, row: number, col: number): Promise<void> {
  const { x, y } = cellCenterPx(row, col);
  await clickAt(page, 0, x, y);
}

async function rightClickCell(page: Page, row: number, col: number): Promise<void> {
  const { x, y } = cellCenterPx(row, col);
  await clickAt(page, 0, x, y, { button: "right" });
}

async function dragCells(page: Page, from: { row: number; col: number }, to: { row: number; col: number }): Promise<void> {
  const wrapper = page.locator(".page-wrapper").nth(0);
  await wrapper.evaluate((el) => el.scrollIntoView({ block: "start" }));
  const box = await wrapper.boundingBox();
  if (!box) throw new Error("page-wrapper[0] has no bounding box");
  const start = cellCenterPx(from.row, from.col);
  const end = cellCenterPx(to.row, to.col);
  await page.mouse.move(box.x + start.x, box.y + start.y);
  await page.mouse.down();
  await page.mouse.move(box.x + end.x, box.y + end.y, { steps: 5 });
  await page.mouse.up();
  await waitForIdle(page);
}

async function fillTable3x3(page: Page): Promise<void> {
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
  attrs?: { colspan?: number; rowspan?: number };
}
interface DumpRowNode {
  content: DumpCellNode[];
}
interface DumpTableNode {
  content: DumpRowNode[];
}

async function dumpDoc(page: Page): Promise<{ finalDoc: { content: unknown[] } }> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#dumpActionsBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("dump download produced no path");
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

/** A table_cell node's own text, paragraphs joined with "\n" — mirrors tables.spec.ts's cellText, just taking the node directly instead of indexing through a (row, col) pair, since a post-merge table's cell array no longer lines up 1:1 with grid columns. */
function cellNodeText(cell: DumpCellNode): string {
  return cell.content.map((para) => para.content?.map((t) => t.text ?? "").join("") ?? "").join("\n");
}

async function insertAndFillTable(page: Page): Promise<void> {
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);
  await fillTable3x3(page);
}

test("TM1: Merge Cells combines a dragged 2x2 rectangle into one cell spanning it, concatenating each cell's own text", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await insertAndFillTable(page);
  await dragCells(page, { row: 0, col: 0 }, { row: 1, col: 1 });
  await rightClickCell(page, 0, 0); // right-click the anchor cell — inside the active selection, so it isn't collapsed first
  await expect(page.locator("#ctxMergeCellsBtn")).toBeEnabled();
  await page.locator("#ctxMergeCellsBtn").click();
  await waitForIdle(page);
  expect(logs).toHaveLength(0);

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as DumpTableNode;
  expect(table.content, "3 rows still — merging never removes a row/column, just claims more grid slots").toHaveLength(3);

  const row0 = table.content[0]!;
  const row1 = table.content[1]!;
  expect(row0.content, "row 0: merged cell + R0C2").toHaveLength(2);
  expect(row1.content, "row 1: only R1C2 — its other two cells were absorbed into the merge").toHaveLength(1);

  const merged = row0.content[0]!;
  expect(merged.attrs).toMatchObject({ colspan: 2, rowspan: 2 });
  expect(cellNodeText(merged), "content from all 4 merged cells, in reading order").toBe("R0C0\nR0C1\nR1C0\nR1C1");
  expect(cellNodeText(row0.content[1]!)).toBe("R0C2");
  expect(cellNodeText(row1.content[0]!)).toBe("R1C2");

  // The table's own row/col count (via the third, untouched row) is unaffected.
  expect(table.content[2]!.content).toHaveLength(3);
});

test("TM2: Split Cell restores a merged cell to individual 1x1 cells, keeping all its content in the top-left one", async ({ page }) => {
  await insertAndFillTable(page);
  await dragCells(page, { row: 0, col: 0 }, { row: 1, col: 1 });
  await rightClickCell(page, 0, 0);
  await page.locator("#ctxMergeCellsBtn").click();
  await waitForIdle(page);

  await clickCell(page, 0, 0); // caret inside the now-merged cell
  await rightClickCell(page, 0, 0);
  await expect(page.locator("#ctxSplitCellBtn")).toBeEnabled();
  await page.locator("#ctxSplitCellBtn").click();
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as DumpTableNode;
  expect(table.content[0]!.content, "row 0 back to 3 cells").toHaveLength(3);
  expect(table.content[1]!.content, "row 1 back to 3 cells").toHaveLength(3);

  const topLeft = table.content[0]!.content[0]!;
  expect(topLeft.attrs).toMatchObject({ colspan: 1, rowspan: 1 });
  expect(cellNodeText(topLeft), "all the merged content stayed in the top-left cell").toBe("R0C0\nR0C1\nR1C0\nR1C1");
  expect(cellNodeText(table.content[0]!.content[1]!), "the other 3 freed slots are empty").toBe("");
  expect(cellNodeText(table.content[1]!.content[0]!)).toBe("");
  expect(cellNodeText(table.content[1]!.content[1]!)).toBe("");
});

test("TM3: Merge Cells and Split Cell are only enabled when applicable", async ({ page }) => {
  await insertAndFillTable(page);

  // A plain caret in one cell (no CellSelection) — nothing to merge, and this cell isn't split-able.
  await clickCell(page, 0, 0);
  await rightClickCell(page, 0, 0);
  await expect(page.locator("#ctxMergeCellsBtn"), "no rectangle selected").toBeDisabled();
  await expect(page.locator("#ctxSplitCellBtn"), "not a merged cell").toBeDisabled();
  await page.mouse.click(10, 10); // close the menu

  // A dragged 2-cell rectangle enables Merge.
  await dragCells(page, { row: 0, col: 0 }, { row: 0, col: 1 });
  await rightClickCell(page, 0, 0);
  await expect(page.locator("#ctxMergeCellsBtn")).toBeEnabled();
  await page.locator("#ctxMergeCellsBtn").click();
  await waitForIdle(page);

  // Caret back inside the now-merged cell enables Split, not Merge (no active rectangle).
  await clickCell(page, 0, 0);
  await rightClickCell(page, 0, 0);
  await expect(page.locator("#ctxMergeCellsBtn"), "a plain caret, not a rectangle").toBeDisabled();
  await expect(page.locator("#ctxSplitCellBtn")).toBeEnabled();
});

test("TM4: Tab skips the grid slots a merged cell covers, landing on the next distinct real cell", async ({ page }) => {
  await insertAndFillTable(page);
  await dragCells(page, { row: 0, col: 0 }, { row: 1, col: 1 });
  await rightClickCell(page, 0, 0);
  await page.locator("#ctxMergeCellsBtn").click();
  await waitForIdle(page);

  await clickCell(page, 0, 0); // caret in the merged cell
  await page.keyboard.press("Tab"); // should land on R0C2 (the merge's covered slots are skipped)
  await page.keyboard.press("End");
  await page.keyboard.type("|TABBED");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as DumpTableNode;
  expect(cellNodeText(table.content[0]!.content[1]!), "Tab from the merged cell landed directly on R0C2").toBe("R0C2|TABBED");
});

test("TM5: Merge Cells refuses a rectangle that overlaps an already-merged cell", async ({ page }) => {
  await insertAndFillTable(page);
  await dragCells(page, { row: 0, col: 0 }, { row: 1, col: 1 });
  await rightClickCell(page, 0, 0);
  await page.locator("#ctxMergeCellsBtn").click();
  await waitForIdle(page);

  // A rectangle that fully contains the existing merge plus more cells.
  await dragCells(page, { row: 0, col: 0 }, { row: 2, col: 2 });
  await rightClickCell(page, 0, 0);
  await expect(page.locator("#ctxMergeCellsBtn"), "the selection touches an already-merged cell").toBeDisabled();
});

test("TM6: a merged cell's colspan/rowspan round-trip through copy/paste as HTML colspan/rowspan attributes", async ({ page }) => {
  await insertAndFillTable(page);
  await dragCells(page, { row: 0, col: 0 }, { row: 1, col: 1 });
  await rightClickCell(page, 0, 0);
  await page.locator("#ctxMergeCellsBtn").click();
  await waitForIdle(page);

  await page.keyboard.press("Control+a");
  const copyResult = await dispatchClipboard(page, "copy");
  expect(copyResult["text/html"]).toMatch(/colspan="2"/);
  expect(copyResult["text/html"]).toMatch(/rowspan="2"/);

  await goToEmptyParagraph(page);
  await dispatchClipboard(page, "paste", copyResult);
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const pastedTable = dump.finalDoc.content.find((n): n is DumpTableNode => (n as { type?: string }).type === "table") as unknown as
    | DumpTableNode
    | undefined;
  expect(pastedTable, "the pasted HTML re-created a table").toBeDefined();
  const mergedAgain = pastedTable!.content[0]!.content[0]!;
  expect(mergedAgain.attrs).toMatchObject({ colspan: 2, rowspan: 2 });
});

test("TM7: a table with a merged cell renders identically on canvas and in the exported PDF (no line through the merge)", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await insertAndFillTable(page);
  await dragCells(page, { row: 0, col: 0 }, { row: 1, col: 1 });
  await rightClickCell(page, 0, 0);
  await page.locator("#ctxMergeCellsBtn").click();
  await waitForIdle(page);
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match, "diff summary reports a worst-page mismatch percentage").not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on the merged cell's own borders").toBeLessThan(3);
});
