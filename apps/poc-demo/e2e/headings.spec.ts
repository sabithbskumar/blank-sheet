import { expect, test } from "@playwright/test";
import { caretHeight, clickAt, dispatchClipboard, getPdfText, goToEmptyParagraph, gotoEditor } from "./helpers.js";

/**
 * Each scenario gets its own fresh page (the default per-`test()`
 * isolation), matching lists.spec.ts's pattern — heading toggling reflows
 * the doc the same way list wrapping does, so hardcoded pixel offsets from
 * an earlier scenario aren't reliable once later content has reflowed.
 */
test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("H1: toolbar creates and toggles a heading", async ({ page }) => {
  await clickAt(page, 0, 96, 110);
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#h1Btn").click();
  await page.waitForTimeout(80);
  await expect(page.locator("#h1Btn"), "active after converting the selection").toHaveClass(/active/);
  const text1 = await getPdfText(page);
  expect(text1, "original text preserved through the conversion").toContain("This");

  await page.locator("#h1Btn").click(); // toggle back off
  await page.waitForTimeout(80);
  await expect(page.locator("#h1Btn"), "inactive after toggling off").not.toHaveClass(/active/);
});

test("H2: clicking a different level's button switches directly, no toggle-off first", async ({ page }) => {
  await clickAt(page, 0, 96, 110);
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#h1Btn").click();
  await page.waitForTimeout(80);
  await expect(page.locator("#h1Btn")).toHaveClass(/active/);

  await page.locator("#h3Btn").click();
  await page.waitForTimeout(80);
  await expect(page.locator("#h3Btn"), "switched directly to H3").toHaveClass(/active/);
  await expect(page.locator("#h1Btn"), "H1 no longer active").not.toHaveClass(/active/);
});

test("H3a: markdown autoformat '# ' creates an H1", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("# AUTOH1");
  await page.waitForTimeout(100);
  await expect(page.locator("#h1Btn")).toHaveClass(/active/);
  const text = await getPdfText(page);
  expect(text).toContain("AUTOH1");
  expect(text, "trigger text consumed").not.toContain("# AUTOH1");
});

test("H3b: markdown autoformat '###### ' creates an H6", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("###### AUTOH6");
  await page.waitForTimeout(100);
  await expect(page.locator("#h6Btn")).toHaveClass(/active/);
});

test("H4: autoformat does not fire mid-paragraph or on a non-empty block", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("x# NotAHeading");
  await page.waitForTimeout(100);
  for (const level of [1, 2, 3, 4, 5, 6]) {
    await expect(page.locator(`#h${level}Btn`), `h${level} stays inactive`).not.toHaveClass(/active/);
  }
  const text = await getPdfText(page);
  expect(text).toContain("x# NotAHeading");
});

test("H5: Enter inside a heading produces a plain paragraph after it, not another heading", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("# HeadingOne");
  await page.waitForTimeout(100);
  await expect(page.locator("#h1Btn")).toHaveClass(/active/);

  await page.keyboard.press("Enter");
  // Avoids "ft" — this fixture's font substitutes it with a single ligature
  // glyph, which would make a literal "toContain" substring check fail.
  await page.keyboard.type("PostHeadingText");
  await page.waitForTimeout(100);
  for (const level of [1, 2, 3, 4, 5, 6]) {
    await expect(page.locator(`#h${level}Btn`), `h${level} inactive in the new block`).not.toHaveClass(/active/);
  }
  const text = await getPdfText(page);
  expect(text).toContain("HeadingOne");
  expect(text).toContain("PostHeadingText");
});

test("H6: Backspace at the start of a heading demotes it to a paragraph", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("# DemoteMe");
  await page.waitForTimeout(100);
  await expect(page.locator("#h1Btn")).toHaveClass(/active/);

  await page.keyboard.press("Home"); // start of the heading's own text
  await page.keyboard.press("Backspace");
  await page.waitForTimeout(100);
  await expect(page.locator("#h1Btn"), "no longer a heading").not.toHaveClass(/active/);
  const text = await getPdfText(page);
  expect(text, "text survives the demotion").toContain("DemoteMe");
});

test("H7: caret height on a heading line genuinely differs from a body line", async ({ page }) => {
  await goToEmptyParagraph(page);
  const bodyHeight = await caretHeight(page);
  expect(bodyHeight).not.toBeNull();

  await page.keyboard.type("# ");
  await page.waitForTimeout(100);
  await expect(page.locator("#h1Btn")).toHaveClass(/active/);
  const headingHeight = await caretHeight(page);
  expect(headingHeight, "H1 caret is visibly taller than a body-text caret").toBeGreaterThan(bodyHeight!);
});

test("H8: copying a heading round-trips <hN> HTML; pasting it back degrades to a plain paragraph", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("# CopyHead");
  await page.keyboard.press("Enter");
  await page.keyboard.type("NextBlock");
  await page.waitForTimeout(100);

  // A selection entirely WITHIN one heading produces bare inline (text)
  // nodes at the slice's top level (same documented shape paragraphs have —
  // see clipboard.ts's serializeSliceToHtml comment), which never reaches
  // the heading branch. Crossing the block boundary is what actually
  // produces a `heading` node at the top level of the slice.
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
  const copy = await dispatchClipboard(page, "copy");
  expect(copy["text/html"], "heading serializes to real <h1> markup").toContain("<h1>");
  expect(copy["text/html"]).toContain("CopyHead");

  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(60);
  await dispatchClipboard(page, "paste", copy);
  await page.waitForTimeout(100);
  for (const level of [1, 2, 3, 4, 5, 6]) {
    await expect(page.locator(`#h${level}Btn`), "pasted heading HTML degrades to a plain paragraph").not.toHaveClass(/active/);
  }
  const text = await getPdfText(page);
  expect(text).toContain("CopyHead");
});

test("H9: toggling a selection spanning a paragraph and a list only converts the paragraph, list stays intact", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("ParaA");
  await page.keyboard.press("Enter");
  await page.keyboard.type("- ListItem");
  await page.waitForTimeout(100);
  await expect(page.locator("#bulletListBtn"), "second block is a real bullet item before toggling").toHaveClass(/active/);

  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
  await page.locator("#h1Btn").click();
  await page.waitForTimeout(100);

  await page.keyboard.press("Control+Home");
  await page.waitForTimeout(60);
  await expect(page.locator("#h1Btn"), "the plain paragraph converted to a heading").toHaveClass(/active/);

  // Navigate down into the list item via keyboard rather than a hardcoded
  // pixel offset — the heading above it is now much taller than a body
  // line, so a fixed y coordinate from other suites doesn't land reliably.
  await page.keyboard.press("ArrowDown");
  await page.waitForTimeout(60);
  await expect(page.locator("#bulletListBtn"), "the list item is untouched, still a bullet item").toHaveClass(/active/);
  for (const level of [1, 2, 3, 4, 5, 6]) {
    await expect(page.locator(`#h${level}Btn`), `list item did not become h${level}`).not.toHaveClass(/active/);
  }
  const text = await getPdfText(page);
  expect(text).toContain("ListItem");
});
