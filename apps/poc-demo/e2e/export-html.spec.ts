import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { clickAtText, gotoEditor, waitForIdle } from "./helpers.js";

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

async function downloadHtml(page: import("@playwright/test").Page): Promise<string> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#exportHtmlBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("Export HTML produced no path");
  return fs.readFileSync(path, "utf8");
}

test("EH1: Export HTML downloads a standalone document with marks preserved", async ({ page }) => {
  await clearDocument(page);
  await page.keyboard.type("Hello ");
  await page.keyboard.press("Control+b");
  await page.keyboard.type("bold");
  await page.keyboard.press("Control+b");
  await waitForIdle(page);

  const html = await downloadHtml(page);
  expect(html).toContain("<!DOCTYPE html>");
  expect(html).toContain("<p>Hello <strong>bold</strong></p>");
});

test("EH2: Export HTML on a document that's nothing but a list still emits the list (regression, mirrors L13's copy/paste case)", async ({
  page,
}) => {
  await clearDocument(page);
  await page.keyboard.type("- Item1");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Item2");
  await waitForIdle(page);

  const html = await downloadHtml(page);
  expect(html).toContain("<ul>");
  expect(html).toContain("<li>Item1</li>");
  expect(html).toContain("<li>Item2</li>");
});
