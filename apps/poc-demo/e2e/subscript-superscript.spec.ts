import { expect, test } from "@playwright/test";
import { dispatchClipboard, getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

/** Each scenario gets its own fresh page, matching underline-strike.spec.ts's pattern. */
test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("SS1: superscript/subscript are mutually exclusive, toggle off on a second click, and combine with bold/italic", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Styled");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "Styled".length; i++) await page.keyboard.press("Shift+ArrowRight");

  await expect(page.locator("#superscriptBtn"), "superscript off by default").not.toHaveClass(/active/);
  await expect(page.locator("#subscriptBtn"), "subscript off by default").not.toHaveClass(/active/);

  await page.locator("#superscriptBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#superscriptBtn"), "superscript turns on").toHaveClass(/active/);
  await expect(page.locator("#subscriptBtn")).not.toHaveClass(/active/);

  // Unlike underline/strike (US1), these exclude each other: turning
  // subscript on turns superscript back off, no manual toggle-off needed.
  await page.locator("#subscriptBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#subscriptBtn"), "subscript turns on").toHaveClass(/active/);
  await expect(page.locator("#superscriptBtn"), "superscript was excluded by subscript").not.toHaveClass(/active/);

  await page.locator("#boldBtn").click();
  await page.locator("#italicBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#boldBtn"), "bold combines with subscript").toHaveClass(/active/);
  await expect(page.locator("#italicBtn"), "italic combines with subscript").toHaveClass(/active/);
  await expect(page.locator("#subscriptBtn")).toHaveClass(/active/);

  await page.locator("#subscriptBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#subscriptBtn"), "clicking the active one again turns it back off").not.toHaveClass(/active/);
  await expect(page.locator("#superscriptBtn")).not.toHaveClass(/active/);
});

test("SS2: Ctrl+./Ctrl+, toggle superscript/subscript the same as the toolbar buttons, and still exclude each other", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Word");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "Word".length; i++) await page.keyboard.press("Shift+ArrowRight");

  await page.keyboard.press("Control+.");
  await waitForIdle(page);
  await expect(page.locator("#superscriptBtn")).toHaveClass(/active/);

  await page.keyboard.press("Control+,");
  await waitForIdle(page);
  await expect(page.locator("#subscriptBtn")).toHaveClass(/active/);
  await expect(page.locator("#superscriptBtn"), "Ctrl+, excludes superscript same as the toolbar button").not.toHaveClass(/active/);

  await page.keyboard.press("Control+,");
  await waitForIdle(page);
  await expect(page.locator("#subscriptBtn")).not.toHaveClass(/active/);
});

test("SS3: content is preserved and canvas/PDF still agree pixel-for-pixel with superscript/subscript text", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.keyboard.type("Formula x2 and H2O wrap across more than a single line of body copy here for good measure");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "Formula x".length; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowRight"); // "2" in x2
  await page.locator("#superscriptBtn").click();
  await waitForIdle(page);
  for (let i = 0; i < " and H".length; i++) await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowRight"); // "2" in H2O
  await page.locator("#subscriptBtn").click();
  await waitForIdle(page);

  const text = await getPdfText(page);
  expect(text).toContain("Formula x2 and H2O");
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match, "diff summary reports a worst-page mismatch percentage").not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on the shrunk, baseline-shifted glyphs, not just neither crashing").toBeLessThan(3);
});

test("SS4: applies to a list item's leading paragraph (schema mark shared with paragraph, no list-specific code)", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("- Item2");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "sanity check: really a bullet item").toHaveClass(/active/);

  await page.keyboard.press("End");
  await page.keyboard.press("Shift+ArrowLeft"); // "2"
  await page.locator("#superscriptBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#superscriptBtn"), "superscript applies inside a list item's own text").toHaveClass(/active/);

  const text = await getPdfText(page);
  expect(text).toContain("Item2");
});

test("SS5: copied HTML carries <sup>/<sub>, and pasting our own or an external span reapplies the matching mark", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("x2");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("Shift+ArrowRight"); // "2"
  await page.locator("#superscriptBtn").click();
  await waitForIdle(page);

  const copy = await dispatchClipboard(page, "copy");
  expect(copy["text/html"], "clipboard HTML wraps the superscripted text in <sup>").toContain("<sup>2</sup>");

  // Paste an EXTERNAL-style <sub> span (the shape a plain webpage's "Copy"
  // would produce) into a fresh spot — it should resolve to OUR subscript
  // mark, not superscript, and the two should still exclude each other.
  await page.keyboard.press("Control+Home");
  await dispatchClipboard(page, "paste", { "text/html": "<sub>H2O</sub>" });
  await waitForIdle(page);

  await page.keyboard.press("Control+Home");
  for (let i = 0; i < "H2O".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await waitForIdle(page);
  await expect(page.locator("#subscriptBtn"), "an external <sub> resolves back to our subscript mark").toHaveClass(/active/);
  await expect(page.locator("#superscriptBtn")).not.toHaveClass(/active/);

  const text = await getPdfText(page);
  expect(text).toContain("H2O");
});
