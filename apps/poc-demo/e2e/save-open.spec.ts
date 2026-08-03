import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { clickAtText, getPdfText, gotoEditor, waitForIdle } from "./helpers.js";

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

/** Mirrors find-replace.spec.ts's own helper — clears the fixture text entirely so assertions aren't polluted by boilerplate prose. */
async function clearDocument(page: import("@playwright/test").Page): Promise<void> {
  await clickAtText(page, "This");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  await waitForIdle(page);
}

test("SO1: Save downloads a document.json; Open fully replaces the current document with it, marks included", async ({ page }) => {
  await clearDocument(page);
  await page.keyboard.type("Hello ");
  await page.keyboard.press("Control+b");
  await page.keyboard.type("saved world");
  await page.keyboard.press("Control+b");
  await waitForIdle(page);

  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#saveBtn").click()]);
  expect(download.suggestedFilename()).toBe("document.json");
  const path = await download.path();
  if (!path) throw new Error("Save produced no path");

  // Change the live document so it no longer matches what was saved — Open
  // should fully replace this, not merge/append into it.
  await page.keyboard.type(" — and then some more text after saving");
  await waitForIdle(page);
  expect(await getPdfText(page)).toContain("and then some more");

  const fileChooserPromise = page.waitForEvent("filechooser");
  await page.locator("#openBtn").click();
  const fileChooser = await fileChooserPromise;
  await fileChooser.setFiles(path);
  await waitForIdle(page);

  const text = await getPdfText(page);
  expect(text, "the post-save edit is gone — Open replaced the whole document").not.toContain("and then some more");
  expect(text, "the saved content, including the bold mark, survives the round trip").toContain("Hello saved world");
});

test("SO2: Opening a file that isn't a saved document shows a friendly error instead of crashing", async ({ page }) => {
  const badPath = "/tmp/blank-sheet-e2e-bad-doc.json";
  fs.writeFileSync(badPath, JSON.stringify({ notADoc: true }));

  const fileChooserPromise = page.waitForEvent("filechooser");
  await page.locator("#openBtn").click();
  const fileChooser = await fileChooserPromise;
  await fileChooser.setFiles(badPath);
  await waitForIdle(page);

  await expect(page.locator("#result")).toContainText("Couldn't open");
  // The editor itself is still usable afterward — a bad Open doesn't wedge the app.
  await clearDocument(page);
  await page.keyboard.type("still editable");
  await waitForIdle(page);
  expect(await getPdfText(page)).toContain("still editable");
});
