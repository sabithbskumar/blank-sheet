import { expect, test } from "@playwright/test";
import { dispatchClipboard, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

test("WN1: Ctrl+Right moves forward one word/punctuation group at a time, continuing into the next paragraph", async ({ page }) => {
  await gotoEditor(page);
  await goToEmptyParagraph(page);
  await page.keyboard.type("hello   world, foo");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  await waitForIdle(page);

  const stops: string[] = [];
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Control+ArrowRight");
    await waitForIdle(page);
    await page.keyboard.down("Shift");
    await page.keyboard.press("Home");
    await page.keyboard.up("Shift");
    stops.push((await dispatchClipboard(page, "copy"))["text/plain"]);
    await page.keyboard.press("ArrowRight"); // collapse back to the Ctrl+Right position
  }
  expect(stops).toEqual(["hello", "hello   world", "hello   world,", "hello   world, foo"]);

  // One more Ctrl+Right crosses the paragraph boundary into the fixture text that follows.
  await page.keyboard.press("Control+ArrowRight");
  await waitForIdle(page);
  await page.keyboard.down("Shift");
  await page.keyboard.press("End");
  await page.keyboard.up("Shift");
  const acrossBoundary = (await dispatchClipboard(page, "copy"))["text/plain"];
  expect(acrossBoundary.length, "landed somewhere inside the next paragraph, not stuck at the old boundary").toBeGreaterThan(0);
});

test("WN2: Ctrl+Left moves backward one word/punctuation group at a time", async ({ page }) => {
  await gotoEditor(page);
  await goToEmptyParagraph(page);
  await page.keyboard.type("hello   world, foo");
  await waitForIdle(page);

  const stops: string[] = [];
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Control+ArrowLeft");
    await waitForIdle(page);
    await page.keyboard.down("Shift");
    await page.keyboard.press("End");
    await page.keyboard.up("Shift");
    stops.push((await dispatchClipboard(page, "copy"))["text/plain"]);
    await page.keyboard.press("ArrowLeft"); // collapse back to the Ctrl+Left position
  }
  expect(stops).toEqual(["foo", ", foo", "world, foo", "hello   world, foo"]);
});

test("WN3: Shift+Ctrl+Right extends the selection by word instead of jumping the caret", async ({ page }) => {
  await gotoEditor(page);
  await goToEmptyParagraph(page);
  await page.keyboard.type("hello world foo");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  await waitForIdle(page);

  await page.keyboard.press("Control+Shift+ArrowRight");
  await waitForIdle(page);
  expect((await dispatchClipboard(page, "copy"))["text/plain"]).toBe("hello");

  await page.keyboard.press("Control+Shift+ArrowRight");
  await waitForIdle(page);
  expect((await dispatchClipboard(page, "copy"))["text/plain"], "the anchor stays put, only the head moves").toBe("hello world");
});
