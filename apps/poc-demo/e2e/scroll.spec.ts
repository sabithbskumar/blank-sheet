import { expect, test } from "@playwright/test";
import { clickAt, getPdfText, gotoEditor, loadStressTest } from "./helpers.js";

test("keyboard navigation scrolls the caret into view on a long document", async ({ page }) => {
  await gotoEditor(page);
  await loadStressTest(page);
  await clickAt(page, 0, 96, 110);
  const scrollYAtStart = await page.evaluate(() => window.scrollY);

  // Jumping to the very end of a ~200-page doc must bring the caret's page
  // on screen — nothing else moves the viewport in this app.
  await page.keyboard.press("Control+End");
  await page.waitForTimeout(200);
  const scrollYAfterEnd = await page.evaluate(() => window.scrollY);
  expect(scrollYAfterEnd, "scrolled far down to reach the doc end").toBeGreaterThan(scrollYAtStart + 10_000);
  const caretRect = await page.evaluate(() => document.querySelector(".editor-caret")?.getBoundingClientRect());
  expect(caretRect).toBeTruthy();
  expect(caretRect!.top, "caret top is within the viewport").toBeGreaterThanOrEqual(0);
  expect(caretRect!.bottom, "caret bottom is within the viewport").toBeLessThanOrEqual(await page.evaluate(() => window.innerHeight));

  // Scroll away manually (as if the user were just reading, not editing),
  // then a small keyboard nudge should still bring the caret back.
  await page.evaluate(() => window.scrollTo(0, 5000));
  await page.waitForTimeout(100);
  expect(await page.evaluate(() => window.scrollY)).toBe(5000);
  await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(200);
  const scrollYAfterNudge = await page.evaluate(() => window.scrollY);
  expect(scrollYAfterNudge, "small keyboard move still restores caret visibility").not.toBe(5000);
  const caretVisibleAfterNudge = await page.evaluate(() => {
    const el = document.querySelector(".editor-caret");
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight;
  });
  expect(caretVisibleAfterNudge).toBe(true);
});

test("a mouse click after a large keyboard-driven scroll still focuses the editor correctly", async ({ page }) => {
  // Regression test for a real bug: the caret's auto-scroll used to run
  // unconditionally on every dispatch, including mouse-driven ones. Since
  // a mousedown handler dispatches a selection change synchronously before
  // the browser's own mouseup completes, that render-triggered scroll
  // shifted page content out from under the in-flight click — the
  // subsequent mouseup landed on whatever was now under those fixed
  // screen coordinates (often nothing), which silently blurred the hidden
  // textarea and dropped all further keyboard input. Fixed by making
  // auto-scroll opt-in per dispatch (keyboard-driven only, see
  // overlay.ts's scrollCaretIntoView comment) — mouse clicks never scroll,
  // since the user's pointer already shows where they're looking.
  await gotoEditor(page);
  await loadStressTest(page);
  await clickAt(page, 0, 96, 110);
  await page.keyboard.press("Control+End"); // scroll far away from page 0
  await page.waitForTimeout(200);
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(10_000);

  await clickAt(page, 0, 96, 110); // click back on page 0
  const active = await page.evaluate(() => document.activeElement?.tagName);
  expect(active, "clicking after a large scroll still focuses the hidden textarea").toBe("TEXTAREA");

  // Confirm keyboard input actually reaches the editor after this click —
  // the real symptom of the bug was silently-dropped input, not a crash.
  await page.keyboard.type("PostClickTypingWorks");
  await page.waitForTimeout(150);
  const text = await getPdfText(page);
  expect(text, "typed text actually reached the document, not silently dropped").toContain("PostClickTypingWorks");
});
