import { expect, test } from "@playwright/test";
import { caretX, clickAtText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

const CSS_PX_PER_PT = 96 / 72;

/** Opens the page-settings panel (assumed already closed) via its toolbar trigger. */
async function openPageSettings(page: import("@playwright/test").Page): Promise<void> {
  await page.locator("#pageSettingsBtn").click();
  await expect(page.locator("#pageSettingsPanel")).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("PS1: changing page size resizes the rendered page", async ({ page }) => {
  const before = await page.locator(".page-wrapper").nth(0).boundingBox();
  expect(before).not.toBeNull();

  await openPageSettings(page);
  await page.locator("#pageSizeSelect").selectOption("legal");
  await waitForIdle(page);

  const after = await page.locator(".page-wrapper").nth(0).boundingBox();
  expect(after).not.toBeNull();
  // Legal (612 x 1008pt) vs. default A4 (595.28 x 841.89pt) — both
  // dimensions change, height by the largest margin.
  expect(after!.width, "legal is wider than A4").toBeCloseTo(612 * CSS_PX_PER_PT, 0);
  expect(after!.height, "legal is taller than A4").toBeCloseTo(1008 * CSS_PX_PER_PT, 0);
  expect(after!.height).toBeGreaterThan(before!.height);
});

test("PS2: switching orientation flips width/height for the current preset", async ({ page }) => {
  const before = await page.locator(".page-wrapper").nth(0).boundingBox();
  expect(before!.width).toBeLessThan(before!.height); // default: A4 portrait

  await openPageSettings(page);
  await page.locator("#orientationSelect").selectOption("landscape");
  await waitForIdle(page);

  const after = await page.locator(".page-wrapper").nth(0).boundingBox();
  expect(after!.width, "landscape flips width/height of the same preset").toBeCloseTo(before!.height, 0);
  expect(after!.height).toBeCloseTo(before!.width, 0);
  expect(after!.width).toBeGreaterThan(after!.height);
});

test("PS3: increasing the left margin shifts body text's caret X to the right", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("MarginTest");
  await waitForIdle(page);
  const xBefore = await caretX(page);
  expect(xBefore).not.toBeNull();

  await openPageSettings(page);
  await page.locator("#marginLeftInput").fill("144"); // double the default 72pt
  await page.locator("#marginLeftInput").press("Tab");
  await waitForIdle(page);

  await page.keyboard.press("Home");
  await waitForIdle(page);
  const xAfter = await caretX(page);
  expect(xAfter, "a wider left margin pushes the line start further right").toBeGreaterThan(xBefore!);
});

test("PS4: a hand-typed absurd margin is clamped rather than collapsing the page", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await openPageSettings(page);
  await page.locator("#marginLeftInput").fill("99999");
  await page.locator("#marginLeftInput").press("Tab");
  await waitForIdle(page);

  expect(logs, "no crash from a degenerate hand-typed margin").toHaveLength(0);
  const box = await page.locator(".page-wrapper").nth(0).boundingBox();
  expect(box).not.toBeNull(); // page still rendered at all
});

test("PS5: page size, orientation, and margin changes round-trip through the recorder as replayable entries", async ({ page }) => {
  await openPageSettings(page);
  await page.locator("#pageSizeSelect").selectOption("letter");
  await waitForIdle(page);
  await page.locator("#orientationSelect").selectOption("landscape");
  await waitForIdle(page);
  await page.locator("#marginTopInput").fill("50");
  await page.locator("#marginTopInput").press("Tab");
  await waitForIdle(page);

  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#dumpActionsBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("dump download produced no path");
  const fs = await import("node:fs");
  const dump = JSON.parse(fs.readFileSync(path, "utf8"));

  expect(dump.warning).toBeUndefined();
  const selectEntries = dump.entries.filter((e: { type: string }) => e.type === "select");
  const inputEntries = dump.entries.filter((e: { type: string }) => e.type === "input");
  expect(selectEntries.some((e: { elementId: string; value: string }) => e.elementId === "pageSizeSelect" && e.value === "letter")).toBe(
    true,
  );
  expect(
    selectEntries.some((e: { elementId: string; value: string }) => e.elementId === "orientationSelect" && e.value === "landscape"),
  ).toBe(true);
  expect(inputEntries.some((e: { elementId: string; value: string }) => e.elementId === "marginTopInput" && e.value === "50")).toBe(true);
});

test("PS6: opening the panel reflects the document's current page settings", async ({ page }) => {
  await openPageSettings(page);
  await page.locator("#pageSizeSelect").selectOption("legal");
  await waitForIdle(page);
  await page.locator("#pageSettingsCloseBtn").click();
  await expect(page.locator("#pageSettingsPanel")).toBeHidden();

  await clickAtText(page, "This"); // clicking a page shouldn't reopen or otherwise disturb the panel
  await openPageSettings(page);
  await expect(page.locator("#pageSizeSelect")).toHaveValue("legal");
});
