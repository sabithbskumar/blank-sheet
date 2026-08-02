import { expect, test } from "@playwright/test";
import { caretX, clickAt, dispatchClipboard, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

/**
 * Regression test for a real bug: HarfBuzz shapes a ligature (e.g. "ff",
 * "fi") into a single glyph whose `clusterOffset` is only its FIRST source
 * character's offset. Arrow-key navigation is per-character, so the caret
 * can land on a doc position strictly between the two characters a ligature
 * absorbed, where no glyph's clusterOffset matches exactly. `xForPosInRun`
 * used to fall back to the line's own originX in that case, snapping the
 * caret all the way to the start of the line instead of anywhere near the
 * ligature. Reported via a two-list-item Delete-merge (joining "...f" with
 * "f..." creates a fresh "ff" pair right at the merge point), but the root
 * cause reproduces with plain typing and arrow keys, no lists involved.
 */
test("CL1: caret navigating into a ligature doesn't snap back to the start of the line", async ({ page }) => {
  await gotoEditor(page);
  await goToEmptyParagraph(page);
  await page.keyboard.type("off");
  await waitForIdle(page);
  const xEnd = await caretX(page);

  await page.keyboard.press("ArrowLeft"); // lands between the two f's, inside the "ff" ligature glyph
  await waitForIdle(page);
  const xMidLigature = await caretX(page);
  expect(xMidLigature, "caret stays near the ligature, not reset to the line start").toBeGreaterThan(xEnd! - 20);

  await page.keyboard.press("ArrowLeft"); // between "o" and the ligature
  await waitForIdle(page);
  const xBeforeLigature = await caretX(page);
  expect(xBeforeLigature, "still strictly left of the mid-ligature position").toBeLessThan(xMidLigature!);
  expect(xBeforeLigature, "still right of the line start").toBeGreaterThan(96); // 96 = left margin at 100% zoom
});

/**
 * Regression test for the click-side counterpart of CL1: `hitTestPoint`
 * treated each glyph as one atomic click target, so a click anywhere on a
 * ligature could only resolve to the position right before or right after
 * the WHOLE fused glyph — there was no way to click your way into the
 * position strictly between the characters it absorbed, even though arrow
 * keys can already reach it (CL1). Fixed by subdividing a multi-character
 * glyph's own advance width evenly across the characters its cluster spans.
 */
test("CL2: clicking on a ligature can resolve to a position strictly between its characters", async ({ page }) => {
  await gotoEditor(page);
  await goToEmptyParagraph(page);
  await page.keyboard.type("coffee"); // c-o-f-f-e-e — "ff" ligature at index 2-3
  await waitForIdle(page);

  await page.keyboard.press("Home");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowRight"); // "cof" -> between the two f's
  await waitForIdle(page);
  const xMidLigature = await caretX(page);

  await page.keyboard.press("Home");
  await clickAt(page, 0, xMidLigature!, 95);
  await page.keyboard.press("Shift+Home");
  const selected = (await dispatchClipboard(page, "copy"))["text/plain"];
  expect(selected, "click at the mid-ligature x lands exactly between the two f's").toBe("cof");
});
