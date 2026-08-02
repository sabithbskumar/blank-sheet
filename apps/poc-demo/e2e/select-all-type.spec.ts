import { expect, test } from "@playwright/test";
import { getPdfText, gotoEditor, waitForIdle } from "./helpers.js";

/**
 * Regression test for a real bug: `Transaction.insertText(text, from, to)`
 * only re-collapses its own resulting selection when that selection still
 * looks like a plain caret/range at exactly `from + text.length` — true for
 * an ordinary TextSelection, but `AllSelection.map()` unconditionally
 * re-wraps to "select the entire new (now much smaller) document" no matter
 * what the step did, so that check never matched. Every keystroke after
 * Ctrl+A kept re-selecting (and overwriting) the whole doc instead of
 * appending, so typing "hello" produced just the last character typed,
 * repeatedly replaced.
 */
test("SA1: Ctrl+A then typing replaces the document once and appends normally after", async ({ page }) => {
  await gotoEditor(page);
  await page.evaluate(() => document.querySelector("textarea")?.focus());
  await page.keyboard.press("Control+a");
  await page.keyboard.type("hello");
  await waitForIdle(page);
  const text = await getPdfText(page);
  expect(text, "the whole typed string survives, not just its last character").toContain("hello");
});
