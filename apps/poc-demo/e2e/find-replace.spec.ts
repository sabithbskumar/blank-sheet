import { expect, test } from "@playwright/test";
import { clickAtText, getPdfText, gotoEditor, waitForIdle } from "./helpers.js";

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

/**
 * Clears the fixture document entirely (rather than goToEmptyParagraph,
 * which only inserts a fresh empty paragraph BEFORE the existing fixture
 * text) — this suite asserts exact whole-document match counts, which the
 * boilerplate fixture prose would otherwise silently pollute (e.g. "red" is
 * also a substring of "compared"/"shared" in it).
 */
async function clearDocument(page: import("@playwright/test").Page): Promise<void> {
  await clickAtText(page, "This");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  await waitForIdle(page);
}

test("FR1: Ctrl+F opens the find bar, highlights matches, and Next/Prev navigate with wraparound", async ({ page }) => {
  await clearDocument(page);
  await page.keyboard.type("cat bat cat mat cat");
  await waitForIdle(page);

  await page.keyboard.press("Control+f");
  await expect(page.locator("#findBar")).toBeVisible();
  await expect(page.locator("#findInput")).toBeFocused();

  await page.locator("#findInput").fill("cat");
  await waitForIdle(page);
  await expect(page.locator("#findCount")).toHaveText("1/3");

  await page.locator("#findNextBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#findCount")).toHaveText("2/3");
  await page.locator("#findNextBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#findCount")).toHaveText("3/3");
  await page.locator("#findNextBtn").click(); // past the last match wraps to the first
  await waitForIdle(page);
  await expect(page.locator("#findCount")).toHaveText("1/3");

  await page.locator("#findPrevBtn").click(); // before the first wraps to the last
  await waitForIdle(page);
  await expect(page.locator("#findCount")).toHaveText("3/3");
});

test("FR2: Escape closes the find bar, clears highlights, and returns focus to the editor", async ({ page }) => {
  await clearDocument(page);
  await page.keyboard.type("hello world");
  await waitForIdle(page);
  await page.keyboard.press("Control+f");
  await page.locator("#findInput").fill("world");
  await waitForIdle(page);
  await expect(page.locator("#findBar")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.locator("#findBar")).toBeHidden();
  // Typing now reaches the document again — focus genuinely returned to the editor, not left stranded on a hidden find input.
  await page.keyboard.type("!");
  await waitForIdle(page);
  const text = await getPdfText(page);
  expect(text).toContain("hello world!");
});

test("FR3: Replace substitutes only the current match and advances to the next occurrence", async ({ page }) => {
  await clearDocument(page);
  await page.keyboard.type("red apple, red bike, red hat");
  await waitForIdle(page);
  await page.keyboard.press("Control+f");
  await page.locator("#findInput").fill("red");
  await page.locator("#replaceInput").fill("blue");
  await waitForIdle(page);
  await expect(page.locator("#findCount")).toHaveText("1/3");

  await page.locator("#replaceBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#findCount"), "one fewer match after replacing one occurrence").toHaveText("1/2");

  const text = await getPdfText(page);
  expect(text).toContain("blue apple, red bike, red hat");
});

test("FR4: Replace All substitutes every occurrence in one action", async ({ page }) => {
  await clearDocument(page);
  await page.keyboard.type("red apple, red bike, red hat");
  await waitForIdle(page);
  await page.keyboard.press("Control+f");
  await page.locator("#findInput").fill("red");
  await page.locator("#replaceInput").fill("blue");
  await waitForIdle(page);

  await page.locator("#replaceAllBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#findCount")).toHaveText("0/0");

  const text = await getPdfText(page);
  expect(text).toContain("blue apple, blue bike, blue hat");
  expect(text).not.toContain("red");
});

test("FR5: matches inside a list item (schema-shared textblock, no list-specific code)", async ({ page }) => {
  await clearDocument(page);
  await page.keyboard.type("- shopping list item");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "sanity check: really a bullet item").toHaveClass(/active/);

  await page.keyboard.press("Control+f");
  await page.locator("#findInput").fill("shopping");
  await waitForIdle(page);
  await expect(page.locator("#findCount"), "search reaches text inside a list item").toHaveText("1/1");
});
