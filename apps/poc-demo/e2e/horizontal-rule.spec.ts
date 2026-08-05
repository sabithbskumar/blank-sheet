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

/** Saves via #saveBtn — includes the live `selection` JSON (dumpDoc's recorder-based format doesn't expose it), see gap-cursor.spec.ts's own copy of this helper. Refocuses afterward since clicking any real DOM button steals focus from the hidden textarea. */
async function saveDoc(page: Page): Promise<{ doc: { content: DumpNode[] }; selection: { type?: string; pos?: number } }> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#saveBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("save download produced no path");
  const result = JSON.parse(fs.readFileSync(path, "utf8"));
  await page.evaluate(() => (document.querySelector("textarea") as HTMLTextAreaElement).focus());
  return result;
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

test("HR6: clicking on/near a horizontal_rule's own line lands on a gap cursor (regression)", async ({ page }) => {
  // Regression test: emitHorizontalRule's "rect" DisplayItem used to carry
  // no doc position at all — clicking on or near the rule fell through to
  // whichever surrounding paragraph line was nearest in Y, never a gap
  // cursor, unlike a click on/near an image (which already worked via
  // ImageItem's own docPosStart/docPosEnd).
  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Hello" }] },
      { type: "horizontal_rule" },
      { type: "paragraph", content: [{ type: "text", text: "World" }] },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 1, head: 1 });

  const wrapper = page.locator(".page-wrapper").first();
  const box = await wrapper.boundingBox();
  if (!box) throw new Error("page-wrapper has no bounding box");

  // Sweep a vertical band since the rule's exact on-screen y depends on
  // margin/line-height layout — the first click that lands on a gap cursor
  // confirms it's reachable at all, which is what this test checks (same
  // technique G9 uses for the analogous table case).
  let landedOnGap = false;
  for (let dy = 20; dy <= 220 && !landedOnGap; dy += 4) {
    await page.mouse.click(box.x + 100, box.y + dy);
    await waitForIdle(page);
    const saved = await saveDoc(page);
    if (saved.selection.type === "gap") landedOnGap = true;
  }
  expect(landedOnGap, "some click in the vertical sweep reached the rule's gap cursor").toBe(true);
});

test("HR7: two directly adjacent horizontal_rules are reachable via keyboard and typable (regression)", async ({ page }) => {
  // Companion to gap-cursor.spec.ts's G8 (tables)/G10 (images) — two
  // dead-end blocks with nothing between them are only reachable via the
  // proactive climbToDeadEndAdjacency check, not a reactive TextSelection
  // .near bounce.
  const doc = { type: "doc", content: [{ type: "horizontal_rule" }, { type: "horizontal_rule" }] };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });

  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  await page.keyboard.press("ArrowRight"); // gap between the two rules
  await waitForIdle(page);
  let saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");

  await page.keyboard.type("MID");
  await waitForIdle(page);
  saved = await saveDoc(page);
  expect(saved.doc.content.map((n) => n.type)).toEqual(["horizontal_rule", "paragraph", "horizontal_rule"]);
  expect(saved.doc.content[1]?.content?.[0]?.text).toBe("MID");
});

test("HR9: clicking directly between two adjacent horizontal_rules lands the same gap cursor a keyboard arrival would (regression)", async ({
  page,
}) => {
  // The reported symptom ("can't place cursor between the rules if they're
  // adjacent") is specifically about a mouse click, not just keyboard
  // (HR7 already covers that) — the two rules' own reserved bands
  // (HR_TOP_GAP_PT + HR_THICKNESS_PT + HR_BOTTOM_GAP_PT each) sit right
  // next to each other with no text line's glyph run anywhere nearby to
  // fall back to.
  const doc = { type: "doc", content: [{ type: "horizontal_rule" }, { type: "horizontal_rule" }, { type: "paragraph", content: [{ type: "text", text: "After." }] }] };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });

  const wrapper = page.locator(".page-wrapper").first();
  const box = await wrapper.boundingBox();
  if (!box) throw new Error("page-wrapper has no bounding box");

  let landedOnGap = false;
  for (let dy = 20; dy <= 220 && !landedOnGap; dy += 4) {
    await page.mouse.click(box.x + 100, box.y + dy);
    await waitForIdle(page);
    const saved = await saveDoc(page);
    if (saved.selection.type === "gap" && saved.selection.pos === 1) landedOnGap = true;
  }
  expect(landedOnGap, "some click in the vertical sweep reached the gap BETWEEN the two rules specifically").toBe(true);
});

test("HR8: ArrowDown through two adjacent horizontal_rules reaches the paragraph after them, one gap at a time (regression)", async ({
  page,
}) => {
  // Regression test for the vertical-navigation companion bug to HR7:
  // `moveVertical`'s current-run lookup has no glyph run to start from at a
  // gap position, so continuing Down from the gap between the two rules
  // used to re-derive the SAME gap forever instead of reaching the next
  // rule, then the paragraph after it.
  const doc = {
    type: "doc",
    content: [{ type: "horizontal_rule" }, { type: "horizontal_rule" }, { type: "paragraph", content: [{ type: "text", text: "After." }] }],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });

  await page.keyboard.press("Control+Home");
  await waitForIdle(page);

  await page.keyboard.press("ArrowDown"); // gap between rule 1 and rule 2
  await waitForIdle(page);
  let saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");

  await page.keyboard.press("ArrowDown"); // gap right after rule 2
  await waitForIdle(page);
  saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");

  await page.keyboard.press("ArrowDown"); // into the paragraph
  await waitForIdle(page);
  saved = await saveDoc(page);
  expect(saved.selection.type).toBe("text");

  await page.keyboard.type("X");
  await waitForIdle(page);
  saved = await saveDoc(page);
  expect(saved.doc.content.at(-1)?.content?.[0]?.text).toContain("X");
});
