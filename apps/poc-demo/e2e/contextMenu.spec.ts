import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { clickAt, getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

test.beforeEach(async ({ page, context }) => {
  // Cut/Copy/Paste all round-trip through the real system clipboard here
  // (execCommand for Cut/Copy, navigator.clipboard.readText for Paste) —
  // Playwright's Chromium needs explicit permission grants for both, or
  // the Paste path's clipboard-read call rejects/hangs waiting on a
  // permission prompt that never resolves headlessly.
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await gotoEditor(page);
});

async function dumpDoc(page: import("@playwright/test").Page): Promise<{ finalDoc: { content: unknown[] } }> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#dumpActionsBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("dump download produced no path");
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

test("right-click outside a table shows Cut/Copy/Paste/Bold/Italic but hides table-only items, matching selection state", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("hello");
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await waitForIdle(page);

  await clickAt(page, 0, 96, 110, { button: "right" });
  await expect(page.locator("#contextMenu")).toBeVisible();
  await expect(page.locator("#ctxCutBtn"), "a non-empty selection enables Cut").toBeEnabled();
  await expect(page.locator("#ctxCopyBtn"), "a non-empty selection enables Copy").toBeEnabled();
  await expect(page.locator("#ctxAddRowBtn"), "not inside a table — table items are hidden").toBeHidden();

  // Clicking outside the menu closes it without acting.
  await page.mouse.click(10, 10);
  await expect(page.locator("#contextMenu")).toBeHidden();
});

test("clicking Bold in the context menu applies the mark, same as the toolbar button", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("hello");
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await waitForIdle(page);

  await clickAt(page, 0, 96, 110, { button: "right" });
  await page.locator("#ctxBoldBtn").click();
  await expect(page.locator("#contextMenu"), "the menu closes after acting").toBeHidden();
  await waitForIdle(page);

  await expect(page.locator("#boldBtn"), "the toolbar button reflects the same state change the menu action made").toHaveClass(/active/);
});

test("right-clicking inside a table shows the table actions, and Add Row from the menu changes the table shape", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.locator("#insertTableBtn").click();
  await waitForIdle(page);

  // Page margins are 72pt = 96 CSS px; a fresh table starts right at the top margin.
  await clickAt(page, 0, 130, 110, { button: "right" });
  await expect(page.locator("#contextMenu")).toBeVisible();
  await expect(page.locator("#ctxAddRowBtn"), "right-clicking inside a table shows table actions").toBeVisible();

  await page.locator("#ctxAddRowBtn").click();
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const table = dump.finalDoc.content[0] as { content: unknown[] };
  expect(table.content, "Add Row from the context menu behaves like the toolbar button").toHaveLength(4);
});

test("Cut via the context menu removes the selected text, same as Ctrl+X", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("CUTME");
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await waitForIdle(page);

  await clickAt(page, 0, 96, 110, { button: "right" });
  await page.locator("#ctxCutBtn").click();
  await waitForIdle(page);

  const text = await getPdfText(page);
  expect(text, "the cut text is gone from the document").not.toContain("CUTME");
});

test("Copy then Paste via the context menu round-trips plain text through the system clipboard", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("COPYME");
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await waitForIdle(page);

  // Right-clicking inside the still-selected "COPYME" preserves the
  // selection (the click point is within [from, to], so the contextmenu
  // handler's "reposition if outside the selection" branch is a no-op).
  await clickAt(page, 0, 96, 110, { button: "right" });
  await page.locator("#ctxCopyBtn").click();
  await waitForIdle(page);

  // A distinct, known paragraph (the fixture's second paragraph, same
  // offset clipboard.spec.ts uses for this) — right-clicking there both
  // moves the caret (it's outside the old selection) and opens the menu at
  // the same spot, so Paste lands exactly there, not wherever an unrelated
  // keyboard-driven caret move happened to leave off.
  await clickAt(page, 0, 96, 150, { button: "right" });
  await page.locator("#ctxPasteBtn").click();
  await waitForIdle(page);

  const text = await getPdfText(page);
  const occurrences = (text.match(/COPYME/g) || []).length;
  expect(occurrences, "the copied text now exists both at its original spot and pasted into the second paragraph").toBe(2);
});

test("Copy then Paste via the context menu round-trips a list, not flattened paragraphs (regression)", async ({ page }) => {
  // Regression test for a real bug: ctxPasteBtn used to read ONLY
  // navigator.clipboard.readText(), a deliberate plain-text-only design
  // choice made before list copy/paste existed at all. Once lists could be
  // copied, that meant right-click Paste (unlike Ctrl+V) silently dropped
  // all list structure — a 2-item list round-tripped as 3 paragraphs
  // ("ITEMONE", "", "ITEMTWO") because the plain-text payload joins list
  // items with a blank line. Now it reads the OS clipboard's real
  // text/html entry via navigator.clipboard.read(), same fidelity as Ctrl+V.
  await goToEmptyParagraph(page);
  await page.keyboard.type("- ITEMONE");
  await page.keyboard.press("Enter");
  await page.keyboard.type("ITEMTWO");
  await waitForIdle(page);

  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Shift+Control+End");
  await waitForIdle(page);
  await clickAt(page, 0, 96, 110, { button: "right" });
  await page.locator("#ctxCopyBtn").click();
  await waitForIdle(page);

  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");
  await waitForIdle(page);
  // Right-click exactly on the caret itself (rather than a hardcoded page
  // offset) — the contextmenu handler moves the caret to wherever the
  // click lands whenever that's outside the current [from, to], so
  // clicking anywhere else would silently retarget the paste destination
  // away from the empty paragraph Control+End/Enter just created.
  const caretBox = await page.locator(".editor-caret").boundingBox();
  if (!caretBox) throw new Error("no caret box");
  await page.mouse.click(caretBox.x + caretBox.width / 2, caretBox.y + caretBox.height / 2, { button: "right" });
  await page.locator("#ctxPasteBtn").click();
  await waitForIdle(page);

  const text = await getPdfText(page);
  const bulletCount = (text.match(/•/g) || []).length;
  expect(bulletCount, "both the original and pasted items rendered as real bullet list items, not plain paragraphs").toBe(4);
});
