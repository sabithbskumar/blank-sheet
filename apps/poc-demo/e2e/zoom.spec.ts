import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

async function dumpDoc(page: import("@playwright/test").Page): Promise<{ finalDoc: { content: unknown[] } }> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#dumpActionsBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("dump download produced no path");
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

test("zooming to a non-100% preset scales page rendering, and hit-testing (click-to-place-caret) still lands in the right cell", async ({ page }) => {
  await gotoEditor(page);
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);

  const wrapper = page.locator(".page-wrapper").nth(0);
  await wrapper.evaluate((el) => el.scrollIntoView({ block: "start" }));
  const boxBefore = await wrapper.boundingBox();
  if (!boxBefore) throw new Error("no bounding box before zoom");

  await page.locator("#zoomSelect").selectOption("1.5");
  await waitForIdle(page);

  const boxAfter = await wrapper.boundingBox();
  if (!boxAfter) throw new Error("no bounding box after zoom");
  expect(boxAfter.width / boxBefore.width, "the page-wrapper's on-screen CSS size grew by the zoom factor").toBeCloseTo(1.5, 1);

  // Deliberately still hand-derived rather than helpers.ts's pointForCell
  // (which tables.spec.ts/table-merge.spec.ts use): that helper converts
  // page-local points to viewport pixels via pointEntryToViewport's own
  // fixed 96/72 ratio, which doesn't know about zoom — this test needs the
  // 150% factor folded in explicitly, which is also the point: it exercises
  // the live-getter fix in main.ts's pageRelativePoint that makes zoomed
  // hit-testing work at all.
  const ptToPx = (96 / 72) * 1.5;
  const contentWidthPt = 595.28 - 72 * 2;
  const colWidthPt = contentWidthPt / 3;
  const rowHeightPt = 33;
  const row = 1;
  const col = 1;
  const xPt = 72 + (col + 0.5) * colWidthPt;
  const yPt = 72 + (row + 0.5) * rowHeightPt;

  await page.mouse.click(boxAfter.x + xPt * ptToPx, boxAfter.y + yPt * ptToPx);
  await page.keyboard.type("ZOOMED");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as { content: { content: { content: { content?: { text?: string }[] }[] }[] }[] };
  const cellText = (r: number, c: number): string =>
    table.content[r]!.content[c]!.content.map((para) => para.content?.map((t) => t.text ?? "").join("") ?? "").join("\n");

  expect(cellText(1, 1), "the click at 150% zoom landed in cell (1,1), not a neighboring cell").toBe("ZOOMED");
  expect(cellText(0, 0), "other cells are untouched").toBe("");
  expect(cellText(1, 0)).toBe("");
  expect(cellText(1, 2)).toBe("");
});
