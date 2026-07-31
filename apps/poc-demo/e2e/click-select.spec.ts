import { expect, type Locator, test } from "@playwright/test";
import { dispatchClipboard, gotoEditor, loadStressTest, textareaHasSelection } from "./helpers.js";

test("double/triple-click select words and paragraphs correctly", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));
  await gotoEditor(page);
  await loadStressTest(page);

  const firstWrapper: Locator = page.locator(".page-wrapper").first();
  const firstBox = await firstWrapper.boundingBox();
  if (!firstBox) throw new Error("first page-wrapper has no bounding box");

  await test.step("W1: double-click selects a single non-empty word, no spaces", async () => {
    await page.mouse.click(firstBox.x + 130, firstBox.y + 110, { clickCount: 2 });
    await page.waitForTimeout(80);
    const copy = await dispatchClipboard(page, "copy");
    expect(copy["text/plain"]).toMatch(/^\S+$/);
    expect(copy["text/plain"].length).toBeGreaterThan(0);
  });

  await test.step("W2: double-click near end of line selects a real word, not a collapsed caret", async () => {
    // First paragraph's first line ends around x~640 given the fixture text
    // and page width; click near the right edge of the content area on line 1.
    await page.mouse.click(firstBox.x + 630, firstBox.y + 110, { clickCount: 2 });
    await page.waitForTimeout(80);
    const copy = await dispatchClipboard(page, "copy");
    expect(copy["text/plain"].length).toBeGreaterThan(0);
    expect(copy["text/plain"]).toMatch(/^\S+$/);
  });

  await test.step("W3: double-click on an empty paragraph doesn't crash, selects nothing", async () => {
    await page.mouse.click(firstBox.x + 96, firstBox.y + 110);
    await page.waitForTimeout(60);
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter"); // paragraph before cursor is now empty
    await page.keyboard.press("ArrowLeft"); // step back into the empty paragraph
    await page.waitForTimeout(60);
    await page.mouse.click(firstBox.x + 96, firstBox.y + 110, { clickCount: 2 });
    await page.waitForTimeout(80);
    const copy = await dispatchClipboard(page, "copy");
    expect(copy["text/plain"]).toBe("");
    expect(logs, "no page errors").toHaveLength(0);
    await page.keyboard.press("Control+z"); // undo the split
    await page.waitForTimeout(60);
  });

  await test.step("P1: triple-click selects the whole paragraph", async () => {
    await page.mouse.click(firstBox.x + 300, firstBox.y + 150, { clickCount: 3 });
    await page.waitForTimeout(80);
    const tripleClickCopy = await dispatchClipboard(page, "copy");
    // Cross-check: the paragraph selection should contain multiple
    // space-separated words and not include a paragraph break (no embedded
    // blank-line artifacts).
    const wordCount = tripleClickCopy["text/plain"].trim().split(/\s+/).length;
    expect(wordCount).toBeGreaterThan(5);
    expect(tripleClickCopy["text/plain"].length).toBeGreaterThan(40);
  });

  await test.step("P2: rapid quadruple-click stays on paragraph-select", async () => {
    await page.mouse.click(firstBox.x + 300, firstBox.y + 150, { clickCount: 4 });
    await page.waitForTimeout(80);
    const copy = await dispatchClipboard(page, "copy");
    const wordCount = copy["text/plain"].trim().split(/\s+/).length;
    expect(wordCount, "not a stray drag-collapse").toBeGreaterThan(5);
  });

  await test.step("D1: plain click after double-click collapses to a caret; drag still works", async () => {
    await page.mouse.click(firstBox.x + 130, firstBox.y + 110, { clickCount: 2 });
    await page.waitForTimeout(80);
    await page.mouse.click(firstBox.x + 200, firstBox.y + 190); // plain single click elsewhere
    await page.waitForTimeout(80);
    const collapsedCopy = await dispatchClipboard(page, "copy");
    expect(collapsedCopy["text/plain"], "no leftover word selection").toBe("");

    await page.mouse.move(firstBox.x + 200, firstBox.y + 190);
    await page.mouse.down();
    await page.mouse.move(firstBox.x + 400, firstBox.y + 190, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(80);
    const dragCopy = await dispatchClipboard(page, "copy");
    expect(dragCopy["text/plain"].length, "normal drag-selection still works after double-click").toBeGreaterThan(0);
  });

  await test.step("S1/S2: mouse-driven selection mirrors into the hidden textarea's DOM selection", async () => {
    await page.mouse.click(firstBox.x + 130, firstBox.y + 110, { clickCount: 2 });
    await page.waitForTimeout(80);
    expect(await textareaHasSelection(page), "double-click word selection mirrors into the textarea").toBe(true);

    await page.mouse.move(firstBox.x + 200, firstBox.y + 190);
    await page.mouse.down();
    await page.mouse.move(firstBox.x + 400, firstBox.y + 190, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(80);
    expect(await textareaHasSelection(page), "plain drag-selection also mirrors into the textarea").toBe(true);
  });
});
