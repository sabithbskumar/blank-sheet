import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { dispatchClipboard, getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

interface DumpNode {
  type: string;
  text?: string;
  content?: DumpNode[];
}

async function dumpDoc(page: Page): Promise<{ finalDoc: DumpNode }> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#dumpActionsBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("dump download produced no path");
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

/** See horizontal-rule.spec.ts's own copy of this helper for why the explicit refocus is needed. */
async function loadDebugState(page: Page, doc: unknown, selection: unknown): Promise<void> {
  await page.evaluate(({ doc, selection }) => window.__blankSheetLoadDebugState(doc, selection), { doc, selection });
  await page.evaluate(() => document.querySelector("textarea")?.focus());
  await waitForIdle(page);
}

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("PB1: Page Break toolbar button inserts a page_break and pushes the following text onto a new page", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.keyboard.type("PAGE_ONE_TEXT");
  await page.locator("#insertPageBreakBtn").click();
  await waitForIdle(page);
  await page.keyboard.type("PAGE_TWO_TEXT");
  await waitForIdle(page);
  expect(logs).toHaveLength(0);

  const dump = await dumpDoc(page);
  const top = dump.finalDoc.content!;
  const pbIndex = top.findIndex((n) => n.type === "page_break");
  expect(pbIndex, "a page_break node was inserted").toBeGreaterThanOrEqual(0);

  // Default separator ("") joins items WITHIN a page with nothing, and
  // getPdfText itself appends exactly one "\n" after each page's own text —
  // so splitting on "\n" yields one array entry per page.
  const text = await getPdfText(page);
  const pages = text.split("\n");
  const pageOneIdx = pages.findIndex((p) => p.includes("PAGE_ONE_TEXT"));
  const pageTwoIdx = pages.findIndex((p) => p.includes("PAGE_TWO_TEXT"));
  expect(pageOneIdx, "PAGE_ONE_TEXT landed on some page").toBeGreaterThanOrEqual(0);
  expect(pageTwoIdx, "PAGE_TWO_TEXT landed on some page").toBeGreaterThanOrEqual(0);
  expect(pageTwoIdx, "the break actually pushed the second half onto a LATER page").toBeGreaterThan(pageOneIdx);
});

test("PB2: Ctrl+Enter inserts a page break (keyboard shortcut, mirrors PB1's toolbar button)", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("ONE");
  await page.keyboard.press("Control+Enter");
  await waitForIdle(page);
  await page.keyboard.type("TWO");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const pbIndex = dump.finalDoc.content!.findIndex((n) => n.type === "page_break");
  expect(pbIndex, "Ctrl+Enter inserted a page_break node").toBeGreaterThanOrEqual(0);
});

test("PB3: Backspace right after a page_break removes just the break, not the surrounding paragraphs", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Hello" }] },
      { type: "page_break" },
      { type: "paragraph", content: [{ type: "text", text: "World" }] },
    ],
  };
  // Same position walkthrough as horizontal-rule.spec.ts's HR2 (a leaf node
  // occupies exactly one position) — 9 is the start of "World"'s own text.
  await loadDebugState(page, doc, { type: "text", anchor: 9, head: 9 });
  await page.keyboard.press("Backspace");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const top = dump.finalDoc.content!;
  expect(top.some((n) => n.type === "page_break"), "the break is gone").toBe(false);
  expect(top.map((n) => n.content?.map((c) => c.text).join("") ?? "")).toEqual(["Hello", "World"]);
});

test("PB4: Delete right before a page_break removes just the break (mirrors PB3)", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Hello" }] },
      { type: "page_break" },
      { type: "paragraph", content: [{ type: "text", text: "World" }] },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 6, head: 6 });
  await page.keyboard.press("Delete");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const top = dump.finalDoc.content!;
  expect(top.some((n) => n.type === "page_break"), "the break is gone").toBe(false);
  expect(top.map((n) => n.content?.map((c) => c.text).join("") ?? "")).toEqual(["Hello", "World"]);
});

test("PB5: a page_break round-trips through copy/paste", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Hello" }] },
      { type: "page_break" },
      { type: "paragraph", content: [{ type: "text", text: "World" }] },
    ],
  };
  await loadDebugState(page, doc, { type: "all" });

  const copyResult = await dispatchClipboard(page, "copy");
  expect(copyResult["text/html"]).toContain("page-break-before");

  await page.keyboard.press("Control+End");
  await dispatchClipboard(page, "paste", copyResult);
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const pbCount = dump.finalDoc.content!.filter((n) => n.type === "page_break").length;
  expect(pbCount, "pasting the copied HTML re-inserted a second break").toBe(2);
});
