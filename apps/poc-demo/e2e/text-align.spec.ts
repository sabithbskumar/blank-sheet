import { expect, test } from "@playwright/test";
import { caretX, clickAtText, getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

/**
 * Each scenario gets its own fresh page, matching headings.spec.ts's/
 * line-height.spec.ts's pattern — alignment reflows the doc the same way.
 */
test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("TA1: toolbar buttons are mutually exclusive, left is the default", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("AlignMe");
  await waitForIdle(page);
  await expect(page.locator("#alignLeftBtn"), "left is active by default").toHaveClass(/active/);
  for (const id of ["alignCenterBtn", "alignRightBtn", "alignJustifyBtn"]) {
    await expect(page.locator(`#${id}`)).not.toHaveClass(/active/);
  }

  await page.locator("#alignCenterBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#alignCenterBtn"), "switched directly to center").toHaveClass(/active/);
  await expect(page.locator("#alignLeftBtn"), "left no longer active").not.toHaveClass(/active/);

  await page.locator("#alignRightBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#alignRightBtn"), "switched directly to right, no toggle-off first").toHaveClass(/active/);
  await expect(page.locator("#alignCenterBtn")).not.toHaveClass(/active/);
});

test("TA2: center and right visibly shift a short line's end-of-line caret rightward", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Short");
  await waitForIdle(page);
  await page.keyboard.press("End");
  const leftX = await caretX(page);
  expect(leftX).not.toBeNull();

  await page.locator("#alignCenterBtn").click();
  await waitForIdle(page);
  await page.keyboard.press("End");
  const centerX = await caretX(page);
  expect(centerX, "centered short line ends further right than flush-left").toBeGreaterThan(leftX!);

  await page.locator("#alignRightBtn").click();
  await waitForIdle(page);
  await page.keyboard.press("End");
  const rightX = await caretX(page);
  expect(rightX, "right-aligned short line ends further right than centered").toBeGreaterThan(centerX!);
});

test("TA3: justify stretches every line except the paragraph's last one, but leaves the last line alone", async ({ page }) => {
  await goToEmptyParagraph(page);
  // Long enough to wrap across several lines at the default page width/font.
  const longText =
    "Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho Sigma Tau Upsilon Phi Chi Psi Omega";
  await page.keyboard.type(longText);
  await waitForIdle(page);

  // The cursor is still right where typing left it: the END of our OWN
  // paragraph's own last line. Deliberately not using Control+End here —
  // this paragraph isn't the doc's only content (goToEmptyParagraph only
  // prepends an empty paragraph ahead of the existing fixture text), so
  // Control+End would jump past our paragraph into whatever follows it.
  const lastLineLeftX = await caretX(page);
  expect(lastLineLeftX).not.toBeNull();

  await page.keyboard.press("Control+Home"); // safe: our paragraph is the doc's first block
  await page.keyboard.press("End"); // end of the first wrapped visual line
  // Step off the line-wrap boundary: caretRectFor is deliberately biased
  // toward the START of the next line for a position exactly AT a
  // soft-wrap boundary (see caretGeometry.ts's findRunContaining comment),
  // so reading caretX right after End would misreport line 2's x, not
  // line 1's.
  await page.keyboard.press("ArrowLeft");
  const firstLineLeftX = await caretX(page);
  expect(firstLineLeftX).not.toBeNull();

  await page.locator("#alignJustifyBtn").click();
  await waitForIdle(page);

  await page.keyboard.press("Control+Home");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  const firstLineJustifiedX = await caretX(page);

  await page.keyboard.press("Control+Home");
  for (let i = 0; i < longText.length; i++) await page.keyboard.press("ArrowRight");
  const lastLineJustifiedX = await caretX(page);

  expect(firstLineJustifiedX, "justify visibly stretches the first line further right").toBeGreaterThan(firstLineLeftX!);
  expect(lastLineJustifiedX, "the paragraph's last line is left alone, not stretched").toBeCloseTo(lastLineLeftX!, 0);
});

test("TA7: justify flushes the LAST VISIBLE character of a wrapped line to the exact right margin, not one space-width short (regression)", async ({
  page,
}) => {
  // Regression test for a real bug: a finished (non-last) wrapped line's own
  // last glyph is often a trailing SPACE, not the last visible character —
  // UAX #14 break positions mark the START of the next word, so the space
  // ahead of it stays part of THIS line (layout.ts's layoutParagraphLines).
  // applyJustify used to stretch each line out to THAT glyph's own right
  // edge, flushing the invisible trailing space to the margin while the
  // actual last visible word landed one space-width short of it — visually,
  // justified text just looked left of the true margin.
  await goToEmptyParagraph(page);
  const longText =
    "Alpha Beta Gamma Delta Epsilon Zeta Eta Theta Iota Kappa Lambda Mu Nu Xi Omicron Pi Rho Sigma Tau Upsilon Phi Chi Psi Omega";
  await page.keyboard.type(longText);
  await waitForIdle(page);
  await page.locator("#alignJustifyBtn").click();
  await waitForIdle(page);

  // End lands AFTER the line's own trailing space (see layout.ts's
  // layoutParagraphLines comment — a finished line keeps the space ahead of
  // the word that wrapped to the next line); ArrowLeft steps back one
  // position, landing between the last VISIBLE character and that trailing
  // space — i.e. exactly at the last visible character's own right edge,
  // same technique/position TA3 already uses for its own looser check.
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("End");
  await page.keyboard.press("ArrowLeft");
  const lastVisibleCharRightX = await caretX(page);
  expect(lastVisibleCharRightX).not.toBeNull();

  // Content right edge for the default A4 page (595.28pt wide, 72pt margins
  // every side), in CSS px — same 96/72 pt->px ratio used throughout this
  // suite (see clickAt's own doc comment in helpers.ts).
  const contentRightEdgePx = (595.28 - 72) * (96 / 72);
  expect(lastVisibleCharRightX!, "the last visible character's own right edge reaches the content's right margin").toBeCloseTo(
    contentRightEdgePx,
    0,
  );
});

test("TA4: two paragraphs can have independently different alignments", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("ParaOne");
  await page.keyboard.press("Enter");
  await page.keyboard.type("ParaTwo");
  await waitForIdle(page);

  await page.locator("#alignRightBtn").click(); // applies to ParaTwo, where the cursor is
  await waitForIdle(page);
  await expect(page.locator("#alignRightBtn")).toHaveClass(/active/);

  await clickAtText(page, "ParaOne"); // back into ParaOne, left at default
  await waitForIdle(page);
  await expect(page.locator("#alignLeftBtn"), "ParaOne kept its own alignment, unaffected by ParaTwo's change").toHaveClass(/active/);
});

test("TA5: applies to a list item's leading paragraph (schema attr shared with paragraph, no list-specific code)", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("- Short");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "sanity check: really a bullet item").toHaveClass(/active/);

  await page.keyboard.press("End");
  const leftX = await caretX(page);
  await page.locator("#alignRightBtn").click();
  await waitForIdle(page);
  await page.keyboard.press("End");
  const rightX = await caretX(page);

  expect(rightX, "alignment applies inside a list item's own text").toBeGreaterThan(leftX!);
});

test("TA6: changing alignment reflows but never loses text, and canvas/PDF still agree", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.keyboard.type("AlignmentPreservesText and wraps across more than a single line of body copy here");
  await waitForIdle(page);
  await page.locator("#alignJustifyBtn").click();
  await waitForIdle(page);
  const text = await getPdfText(page);
  expect(text).toContain("AlignmentPreservesText");
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match, "diff summary reports a worst-page mismatch percentage").not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on justified glyph positions, not just neither crashing").toBeLessThan(3);
});
