import { expect, test, type Page } from "@playwright/test";
import { clickAt, getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

/**
 * Builds a doc starting with an H1 "Intro" directly followed by an H2
 * "Details", ahead of whatever the fixture's own body paragraphs already
 * are. Mirrors headings.spec.ts's own H1 test technique (type into an
 * empty paragraph, then convert it via the toolbar button) — Enter inside
 * a heading always produces a plain paragraph next (see
 * splitHeadingToParagraph's own doc comment in state.ts), which is what
 * lets "Details" start out as an ordinary paragraph ready for its own H2
 * conversion.
 */
async function setupTwoHeadings(page: Page): Promise<void> {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Intro");
  await page.locator("#h1Btn").click();
  await waitForIdle(page);
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Details");
  await page.locator("#h2Btn").click();
  await waitForIdle(page);
}

test("TOC1: the outline sidebar toggles open/closed and shows an empty state with no headings", async ({ page }) => {
  await expect(page.locator("#tocSidebar")).toBeHidden();
  await page.locator("#tocBtn").click();
  await expect(page.locator("#tocSidebar")).toBeVisible();
  await expect(page.locator("#tocEmpty"), "the fixture doc has no headings yet").toBeVisible();
  await expect(page.locator(".toc-entry")).toHaveCount(0);

  await page.locator("#tocCloseBtn").click();
  await expect(page.locator("#tocSidebar")).toBeHidden();
});

test("TOC2: the sidebar lists headings in document order, indented by level, and drops the empty state", async ({ page }) => {
  await setupTwoHeadings(page);
  await page.locator("#tocBtn").click();
  await expect(page.locator("#tocEmpty")).toHaveCount(0);

  const entries = page.locator(".toc-entry");
  await expect(entries).toHaveCount(2);
  await expect(entries.nth(0)).toHaveText("Intro");
  await expect(entries.nth(1)).toHaveText("Details");

  const indent0 = await entries.nth(0).evaluate((el) => (el as HTMLElement).style.paddingLeft);
  const indent1 = await entries.nth(1).evaluate((el) => (el as HTMLElement).style.paddingLeft);
  expect(parseFloat(indent1), "H2 is indented further than H1").toBeGreaterThan(parseFloat(indent0));
});

test("TOC3: clicking an entry moves the caret there and focuses the document for immediate typing", async ({ page }) => {
  await setupTwoHeadings(page);
  await page.locator("#tocBtn").click();

  await page.locator(".toc-entry").nth(1).click(); // "Details"
  await page.keyboard.press("End");
  await page.keyboard.type("!!!");
  await waitForIdle(page);

  const text = await getPdfText(page, "|");
  expect(text).toContain("Details!!!");
  expect(text, "the other heading's text is untouched").toContain("Intro");
});

test("TOC4: the sidebar stays live while open — heading edits update its text, and the nearest-preceding heading is highlighted", async ({
  page,
}) => {
  await setupTwoHeadings(page);
  await page.locator("#tocBtn").click();

  // Navigate into "Intro" via the sidebar itself (TOC3 already covers that
  // this lands the caret correctly) and extend it — the entry's own label
  // should update without reopening the sidebar.
  await page.locator(".toc-entry").nth(0).click();
  await page.keyboard.press("End");
  await page.keyboard.type(" Chapter");
  await waitForIdle(page);
  await expect(page.locator(".toc-entry").nth(0)).toHaveText("Intro Chapter");
  await expect(page.locator(".toc-entry").nth(0), "caret is still inside this heading").toHaveClass(/active/);
  await expect(page.locator(".toc-entry").nth(1)).not.toHaveClass(/active/);

  await page.locator(".toc-entry").nth(1).click(); // "Details"
  await expect(page.locator(".toc-entry").nth(1), "caret moved into the second heading").toHaveClass(/active/);
  await expect(page.locator(".toc-entry").nth(0)).not.toHaveClass(/active/);
});
