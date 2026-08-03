import { expect, test } from "@playwright/test";
import { caretHeight, clickAtText, getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

/**
 * Each scenario gets its own fresh page (the default per-`test()`
 * isolation), matching headings.spec.ts's pattern.
 */
test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("LH1: toolbar sets line spacing on the current paragraph, caret height increases", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("SpacingTest");
  await waitForIdle(page);
  const heightBefore = await caretHeight(page);
  expect(heightBefore).not.toBeNull();

  await page.locator("#lineHeightSelect").selectOption("2");
  await waitForIdle(page);
  const heightAfter = await caretHeight(page);
  expect(heightAfter, "Double spacing visibly increases the caret height").toBeGreaterThan(heightBefore!);
});

test("LH2: two paragraphs at the identical font size can have independently different line heights", async ({ page }) => {
  // The actual point of this feature: line height had to move onto
  // GlyphRunItem instead of staying derived from fontSizePt, because two
  // plain-paragraph runs at the SAME font size can now legitimately need
  // different heights — unlike headings-vs-body, which also differ in
  // font size, so never actually exercised this case.
  await goToEmptyParagraph(page);
  await page.keyboard.type("ParaOne");
  await page.keyboard.press("Enter");
  await page.keyboard.type("ParaTwo");
  await waitForIdle(page);

  await page.locator("#lineHeightSelect").selectOption("2"); // applies to ParaTwo, where the cursor is
  await waitForIdle(page);
  const heightParaTwo = await caretHeight(page);

  await clickAtText(page, "ParaOne"); // back into ParaOne, left at Single
  await waitForIdle(page);
  const heightParaOne = await caretHeight(page);

  expect(heightParaTwo).not.toBeNull();
  expect(heightParaOne).not.toBeNull();
  expect(heightParaTwo, "Double-spaced paragraph's caret is taller than the Single-spaced one beside it").toBeGreaterThan(
    heightParaOne!,
  );
});

test("LH3: applies to a list item's leading paragraph (schema attr shared with paragraph, no list-specific code)", async ({
  page,
}) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("- ListItemText");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "sanity check: really a bullet item").toHaveClass(/active/);
  const heightBefore = await caretHeight(page);

  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await page.locator("#lineHeightSelect").selectOption("1.5");
  await waitForIdle(page);
  const heightAfter = await caretHeight(page);

  expect(heightAfter, "line height applies inside a list item's own text").toBeGreaterThan(heightBefore!);
});

test("LH4: changing line spacing reflows but never loses or alters text content", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("SpacingPreservesText");
  await waitForIdle(page);
  await page.locator("#lineHeightSelect").selectOption("1.5");
  await waitForIdle(page);
  const text = await getPdfText(page);
  expect(text).toContain("SpacingPreservesText");
});

test("LH5: setting line spacing via the toolbar is recorded as a replayable 'select' entry", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("RecorderTest");
  await waitForIdle(page);
  await page.locator("#lineHeightSelect").selectOption("1.5");
  await waitForIdle(page);

  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#dumpActionsBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("dump download produced no path");
  const fs = await import("node:fs");
  const dump = JSON.parse(fs.readFileSync(path, "utf8"));

  expect(dump.warning).toBeUndefined();
  const selectEntries = dump.entries.filter((e: { type: string }) => e.type === "select");
  expect(selectEntries.length, "the line-height change was captured").toBeGreaterThan(0);
  expect(selectEntries.some((e: { elementId: string; value: string }) => e.elementId === "lineHeightSelect" && e.value === "1.5")).toBe(
    true,
  );
});
