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

/** Loads a specific doc/selection via the debug hook, bypassing typing/clicking entirely — used to set up exact adjacency to a horizontal_rule for the Backspace/Delete regression tests below. Explicitly refocuses the hidden textarea afterward — loading state this way never clicks anywhere, so without this a subsequent `page.keyboard.press` has nothing focused to land on. */
async function loadDebugState(page: Page, doc: unknown, selection: unknown): Promise<void> {
  await page.evaluate(({ doc, selection }) => window.__blankSheetLoadDebugState(doc, selection), { doc, selection });
  await page.evaluate(() => document.querySelector("textarea")?.focus());
  await waitForIdle(page);
}

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("HR1: Insert Rule toolbar button inserts a horizontal_rule, and the cursor lands in the paragraph right after it", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.locator("#insertHrBtn").click();
  await waitForIdle(page);
  await page.keyboard.type("AFTER");
  await waitForIdle(page);
  expect(logs).toHaveLength(0);

  const dump = await dumpDoc(page);
  const top = dump.finalDoc.content!;
  const hrIndex = top.findIndex((n) => n.type === "horizontal_rule");
  expect(hrIndex, "a horizontal_rule node was inserted").toBeGreaterThanOrEqual(0);
  const following = top[hrIndex + 1];
  expect(following?.type).toBe("paragraph");
  expect(following?.content?.map((n) => n.text).join(""), "typed text landed in the paragraph right after the rule").toBe("AFTER");
});

test("HR2: Backspace right after a horizontal_rule removes just the rule, not the surrounding paragraphs", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Hello" }] },
      { type: "horizontal_rule" },
      { type: "paragraph", content: [{ type: "text", text: "World" }] },
    ],
  };
  // Position 9 = right at the start of "World"'s own text (see the node
  // position walkthrough in this test file's PR — p1 spans [0,7), hr spans
  // [7,8), p2's content starts at 9).
  await loadDebugState(page, doc, { type: "text", anchor: 9, head: 9 });
  await page.keyboard.press("Backspace");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const top = dump.finalDoc.content!;
  expect(top.some((n) => n.type === "horizontal_rule"), "the rule is gone").toBe(false);
  expect(top.map((n) => n.content?.map((c) => c.text).join("") ?? "")).toEqual(["Hello", "World"]);
});

test("HR3: Delete right before a horizontal_rule removes just the rule (mirrors HR2)", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Hello" }] },
      { type: "horizontal_rule" },
      { type: "paragraph", content: [{ type: "text", text: "World" }] },
    ],
  };
  // Position 6 = right at the end of "Hello"'s own text.
  await loadDebugState(page, doc, { type: "text", anchor: 6, head: 6 });
  await page.keyboard.press("Delete");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const top = dump.finalDoc.content!;
  expect(top.some((n) => n.type === "horizontal_rule"), "the rule is gone").toBe(false);
  expect(top.map((n) => n.content?.map((c) => c.text).join("") ?? "")).toEqual(["Hello", "World"]);
});

test("HR4: a horizontal_rule round-trips through copy/paste as <hr>", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Hello" }] },
      { type: "horizontal_rule" },
      { type: "paragraph", content: [{ type: "text", text: "World" }] },
    ],
  };
  await loadDebugState(page, doc, { type: "all" });

  const copyResult = await dispatchClipboard(page, "copy");
  expect(copyResult["text/html"]).toContain("<hr>");

  // Paste it back in at the end of the document and confirm a second rule appears.
  await page.keyboard.press("Control+End");
  await dispatchClipboard(page, "paste", copyResult);
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const hrCount = dump.finalDoc.content!.filter((n) => n.type === "horizontal_rule").length;
  expect(hrCount, "pasting the copied HTML re-inserted a second rule").toBe(2);
});

test("HR5: a horizontal_rule renders identically on canvas and in the exported PDF", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Hello" }] },
      { type: "horizontal_rule" },
      { type: "paragraph", content: [{ type: "text", text: "World" }] },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 1, head: 1 });
  expect(logs).toHaveLength(0);

  const text = await getPdfText(page);
  expect(text).toContain("Hello");
  expect(text).toContain("World");

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match, "diff summary reports a worst-page mismatch percentage").not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on the rule's own rect").toBeLessThan(3);
});
