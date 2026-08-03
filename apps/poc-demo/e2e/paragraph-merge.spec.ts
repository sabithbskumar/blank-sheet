import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { dispatchClipboard, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

interface DumpNode {
  type: string;
  text?: string;
  content?: DumpNode[];
}

async function dumpDoc(page: import("@playwright/test").Page): Promise<{ finalDoc: DumpNode }> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#dumpActionsBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("dump download produced no path");
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

/** Each scenario gets its own fresh page, matching lists.spec.ts's pattern. */
test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("PM1: Backspace at the start of a second plain paragraph merges it into the first (regression)", async ({ page }) => {
  // Regression test for a real bug: `tr.delete(from - 1, to)` at the start
  // of a textblock only removes ONE of the two boundary tokens between it
  // and its previous sibling, which ProseMirror's replace step silently
  // rejects as an unbalanced range — no step is added, so the paragraphs
  // never actually merged even though the caret still moved as if they had.
  await goToEmptyParagraph(page);
  await page.keyboard.type("Hello");
  await page.keyboard.press("Enter");
  await page.keyboard.type("World");
  await waitForIdle(page);

  await page.keyboard.press("Home"); // start of "World"
  await page.keyboard.press("Backspace");
  await waitForIdle(page);

  // The caret lands exactly at the join point, not scrambled elsewhere.
  await page.keyboard.type("|");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const firstPara = dump.finalDoc.content![0]!;
  expect(firstPara.type).toBe("paragraph");
  expect(firstPara.content!.map((n) => n.text).join(""), "merged into a single paragraph, caret at the join point").toBe("Hello|World");
});

test("PM2: Delete at the end of a plain paragraph merges the next one into it (regression, mirrors PM1)", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Hello");
  await page.keyboard.press("Enter");
  await page.keyboard.type("World");
  await waitForIdle(page);

  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("End"); // end of "Hello"
  await page.keyboard.press("Delete");
  await waitForIdle(page);
  await page.keyboard.type("|");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const firstPara = dump.finalDoc.content![0]!;
  expect(firstPara.type).toBe("paragraph");
  expect(firstPara.content!.map((n) => n.text).join(""), "merged into a single paragraph, caret at the join point").toBe("Hello|World");
});

test("PM3: Backspace merging an empty second (top-level) paragraph keeps the cursor in place, not teleported (regression)", async ({
  page,
}) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Hello");
  await page.keyboard.press("Enter");
  await waitForIdle(page);
  await page.keyboard.press("Backspace"); // merge the empty 2nd paragraph back into "Hello"
  await waitForIdle(page);
  await page.keyboard.type("X");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const firstPara = dump.finalDoc.content![0]!;
  expect(firstPara.type).toBe("paragraph");
  expect(firstPara.content!.map((n) => n.text).join(""), "cursor stayed at the join point, X appended to HelloX").toBe("HelloX");
});
