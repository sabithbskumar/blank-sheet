import { expect, test } from "@playwright/test";
import { caretX, getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

/**
 * Each scenario gets its own fresh page, matching text-align.spec.ts's/
 * line-height.spec.ts's pattern.
 */
test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("US1: underline/strike toggle independently and combine with each other and with bold/italic", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Styled");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "Styled".length; i++) await page.keyboard.press("Shift+ArrowRight");

  await expect(page.locator("#underlineBtn"), "underline off by default").not.toHaveClass(/active/);
  await expect(page.locator("#strikeBtn"), "strike off by default").not.toHaveClass(/active/);

  await page.locator("#underlineBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#underlineBtn"), "underline turns on").toHaveClass(/active/);
  await expect(page.locator("#strikeBtn"), "strike unaffected by underline").not.toHaveClass(/active/);

  await page.locator("#strikeBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#underlineBtn"), "underline stays on — these aren't mutually exclusive like align").toHaveClass(/active/);
  await expect(page.locator("#strikeBtn"), "strike also on now").toHaveClass(/active/);

  await page.locator("#boldBtn").click();
  await page.locator("#italicBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#boldBtn"), "bold combines with underline/strike").toHaveClass(/active/);
  await expect(page.locator("#italicBtn"), "italic combines with underline/strike").toHaveClass(/active/);
  await expect(page.locator("#underlineBtn")).toHaveClass(/active/);
  await expect(page.locator("#strikeBtn")).toHaveClass(/active/);

  await page.locator("#underlineBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#underlineBtn"), "clicking again turns underline back off").not.toHaveClass(/active/);
  await expect(page.locator("#strikeBtn"), "strike stays on, unaffected by turning underline off").toHaveClass(/active/);
});

test("US2: Ctrl+U toggles underline the same as the toolbar button", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Word");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "Word".length; i++) await page.keyboard.press("Shift+ArrowRight");

  await page.keyboard.press("Control+u");
  await waitForIdle(page);
  await expect(page.locator("#underlineBtn")).toHaveClass(/active/);

  await page.keyboard.press("Control+u");
  await waitForIdle(page);
  await expect(page.locator("#underlineBtn")).not.toHaveClass(/active/);
});

test("US3: underline/strike don't shift glyph positions (a decoration, not a layout change)", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Plain");
  await waitForIdle(page);
  await page.keyboard.press("End");
  const xBefore = await caretX(page);

  await page.keyboard.press("Home");
  for (let i = 0; i < "Plain".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#underlineBtn").click();
  await page.locator("#strikeBtn").click();
  await waitForIdle(page);
  await page.keyboard.press("End");
  const xAfter = await caretX(page);

  expect(xAfter, "underline/strike are pure decorations — they never move where the caret (or any glyph) sits").toBeCloseTo(xBefore!, 0);
});

test("US4: content is preserved and canvas/PDF still agree pixel-for-pixel on the decoration lines", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.keyboard.type("UnderlinedAndStruckThroughText wraps across more than a single line of body copy here for good measure");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "UnderlinedAndStruckThroughText".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#underlineBtn").click();
  await waitForIdle(page);
  for (let i = 0; i < "UnderlinedAndStruckThroughText".length; i++) await page.keyboard.press("ArrowRight");
  for (let i = 0; i < 10; i++) await page.keyboard.press("Shift+ArrowRight"); // " wraps"
  await page.locator("#strikeBtn").click();
  await waitForIdle(page);

  const text = await getPdfText(page);
  expect(text).toContain("UnderlinedAndStruckThroughText");
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match, "diff summary reports a worst-page mismatch percentage").not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on the underline/strike decoration lines, not just neither crashing").toBeLessThan(3);
});

test("US5: applies to a list item's leading paragraph (schema mark shared with paragraph, no list-specific code)", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("- Item");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "sanity check: really a bullet item").toHaveClass(/active/);

  await page.keyboard.press("Home");
  for (let i = 0; i < "Item".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#underlineBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#underlineBtn"), "underline applies inside a list item's own text").toHaveClass(/active/);

  const text = await getPdfText(page);
  expect(text).toContain("Item");
});
