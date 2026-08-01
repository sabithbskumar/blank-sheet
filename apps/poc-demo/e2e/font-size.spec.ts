import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { caretHeight, dispatchClipboard, getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

interface DumpMark {
  type: string;
  attrs?: Record<string, unknown>;
}
interface DumpNode {
  text?: string;
  marks?: DumpMark[];
  content?: DumpNode[];
}

async function dumpDoc(page: import("@playwright/test").Page): Promise<{ finalDoc: DumpNode }> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#dumpActionsBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("dump download produced no path");
  return JSON.parse(fs.readFileSync(path, "utf8"));
}

/** Every text node in the doc whose text exactly matches, wherever it is — robust to exactly which paragraph ends up holding it. */
function findTextNodes(doc: DumpNode, text: string): DumpNode[] {
  const out: DumpNode[] = [];
  const walk = (n: DumpNode): void => {
    if (n.text === text) out.push(n);
    n.content?.forEach(walk);
  };
  walk(doc);
  return out;
}

test("FS1: toolbar sets font size on a selection, reflected in the doc as a fontSize mark", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("BIGWORD");
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await waitForIdle(page);

  await page.locator("#fontSizeSelect").selectOption("24");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const [node] = findTextNodes(dump.finalDoc, "BIGWORD");
  const mark = node?.marks?.find((m) => m.type === "fontSize");
  expect(mark?.attrs?.["size"], "the selected text carries an explicit 24pt fontSize mark").toBe(24);
});

test("FS2: the font-size box reflects the block's natural size when no explicit mark is set, including inside a heading", async ({
  page,
}) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("plain");
  await waitForIdle(page);
  await expect(page.locator("#fontSizeSelect"), "plain body text shows the body default (11pt), not blank").toHaveValue("11");

  await page.locator("#h1Btn").click();
  await waitForIdle(page);
  await expect(page.locator("#fontSizeSelect"), "an H1 with no explicit mark shows ITS natural size (24pt)").toHaveValue("24");
});

test("FS3: a selection spanning two different sizes shows blank (mixed) in the dropdown", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("SMALLBIG");
  await page.keyboard.press("Home");
  for (let i = 0; i < 5; i++) await page.keyboard.press("Shift+ArrowRight"); // select "SMALL"
  await page.locator("#fontSizeSelect").selectOption("18");
  await waitForIdle(page);

  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End"); // select the whole word: 18pt "SMALL" + natural 11pt "BIG"
  await waitForIdle(page);
  await expect(page.locator("#fontSizeSelect"), "a selection spanning genuinely different rendered sizes shows blank").toHaveValue("");
});

test("FS4: copying a sized run round-trips font-size through HTML and back into a real mark on paste", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("SIZEDRUN");
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await page.locator("#fontSizeSelect").selectOption("28");
  await waitForIdle(page);

  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  const copy = await dispatchClipboard(page, "copy");
  expect(copy["text/html"], "serialized HTML carries an inline font-size style").toContain("font-size:28pt");

  // Keyboard nav, not a pixel click: the 28pt paragraph is now much taller
  // than the fixed y-offsets other specs use for "paragraph 2" assume, so a
  // coordinate click risks landing back inside the grown first paragraph.
  await page.keyboard.press("Control+End");
  await waitForIdle(page);
  await dispatchClipboard(page, "paste", copy);
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  const matches = findTextNodes(dump.finalDoc, "SIZEDRUN");
  expect(matches, "the text exists both at its original spot and pasted into the second paragraph").toHaveLength(2);
  for (const node of matches) {
    const mark = node.marks?.find((m) => m.type === "fontSize");
    expect(mark?.attrs?.["size"], "both the original and the pasted copy carry the 28pt mark").toBe(28);
  }
});

test("FS5: one word set to a much larger size widens its whole line (shared baseline) without crashing", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.keyboard.type("small BIG small");
  await waitForIdle(page);

  await page.keyboard.press("Home");
  const heightBefore = await caretHeight(page);
  expect(heightBefore).not.toBeNull();

  // Select "BIG" (chars 6-9) and bump its size way up.
  await page.keyboard.press("Home");
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#fontSizeSelect").selectOption("48");
  await waitForIdle(page);

  expect(logs, "no crash while laying out a line with mixed font sizes").toHaveLength(0);

  // Measured at the line's START (still-11pt "small"), which only has a
  // taller line box because of the 48pt run later on the SAME line — this
  // is the actual point of the feature: a shared, widened line height.
  await page.keyboard.press("Home");
  await waitForIdle(page);
  const heightAfter = await caretHeight(page);
  expect(heightAfter, "the whole line grew to fit the 48pt run, even measured at its 11pt start").toBeGreaterThan(heightBefore!);

  const text = await getPdfText(page);
  expect(text).toContain("small");
  expect(text).toContain("BIG");
});

test("FS6: canvas and exported PDF agree on a document with mixed font sizes", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.keyboard.type("small BIG small");
  await page.keyboard.press("Home");
  for (let i = 0; i < 6; i++) await page.keyboard.press("ArrowRight");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#fontSizeSelect").selectOption("36");
  await waitForIdle(page);
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match, "diff summary reports a worst-page mismatch percentage").not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on a mixed-font-size line, not just neither crashing").toBeLessThan(3);
});
