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

test("HR10: ArrowRight/Left reach every INTERNAL gap in a chain of THREE adjacent horizontal_rules, not just the first (regression)", async ({
  page,
}) => {
  // Regression test: the proactive dead-end-adjacency check in
  // moveHorizontal only fired from real text (`!(selection instanceof
  // GapCursor)`), so it caught the FIRST gap in a chain but nothing
  // further — continuing Right from an ALREADY-reached gap fell through to
  // plain `selectionNear`, whose underlying `TextSelection.near` walks
  // straight through any further same-type dead-end blocks to whatever
  // real text eventually follows, silently skipping every gap after the
  // first.
  //
  // Three rules have FOUR possible boundary positions (before rule 1,
  // between each pair, after rule 3), but only THREE are reachable in any
  // one straight run of same-direction presses: this codebase's own
  // established, pre-existing convention (see G2's own comment) is that
  // crossing OUT of a dead-end chain into real text on the far side is a
  // direct one-step move with no separate "exit" gap — only entering the
  // chain, and stepping between two dead-end blocks WITHIN it, stops.
  // Going forward that skips the LAST boundary (12, right before "After.");
  // going backward (a fresh run from real text on the other side) skips
  // the FIRST one (9, right after "Before.") instead — so between the two
  // directions, all four positions are individually reachable (also
  // confirmed by HR6/HR9/HR12's click coverage), just never all four in a
  // single same-direction run.
  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Before." }] },
      { type: "horizontal_rule" },
      { type: "horizontal_rule" },
      { type: "horizontal_rule" },
      { type: "paragraph", content: [{ type: "text", text: "After." }] },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });

  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  await page.keyboard.press("End"); // end of "Before."
  await waitForIdle(page);

  const forwardGaps: number[] = [];
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("ArrowRight");
    await waitForIdle(page);
    const saved = await saveDoc(page);
    expect(saved.selection.type, `Right press #${i + 1} should land on a gap`).toBe("gap");
    forwardGaps.push(saved.selection.pos!);
  }
  expect(new Set(forwardGaps).size, "all three forward gaps are distinct positions").toBe(3);

  // A 4th Right now reaches real text in the trailing paragraph directly.
  await page.keyboard.press("ArrowRight");
  await waitForIdle(page);
  let saved = await saveDoc(page);
  expect(saved.selection.type).toBe("text");

  // Mirror check going the other way with ArrowLeft, starting fresh from
  // real text on the far side (Control+End, then Home to reach the START
  // of "After." — otherwise the first Left presses just move within that
  // word's own text) — reaches the OTHER three gaps, including the one the
  // forward run above skipped.
  await page.keyboard.press("Control+End");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  await waitForIdle(page);
  const backwardGaps: number[] = [];
  for (let i = 0; i < 3; i++) {
    await page.keyboard.press("ArrowLeft");
    await waitForIdle(page);
    saved = await saveDoc(page);
    expect(saved.selection.type, `Left press #${i + 1} should land on a gap`).toBe("gap");
    backwardGaps.push(saved.selection.pos!);
  }
  expect(new Set(backwardGaps).size, "all three backward gaps are distinct positions").toBe(3);

  await page.keyboard.press("ArrowLeft");
  await waitForIdle(page);
  saved = await saveDoc(page);
  expect(saved.selection.type).toBe("text");

  expect(new Set([...forwardGaps, ...backwardGaps]).size, "combined, all four boundary positions were reached").toBe(4);
});

test("HR11: ArrowDown/Up reach every gap in a chain of THREE adjacent horizontal_rules, not just the first (regression)", async ({
  page,
}) => {
  // Vertical companion to HR10: `moveVertical`'s line-search skips any
  // dead-end block with no glyph run of its own (image/hr/page_break)
  // entirely when exiting a plain textblock, since the "next distinct Y"
  // search just finds whatever real content comes next — a single rule
  // between two paragraphs was ALREADY silently skippable via Up/Down
  // before this fix, let alone a chain of three.
  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Before." }] },
      { type: "horizontal_rule" },
      { type: "horizontal_rule" },
      { type: "horizontal_rule" },
      { type: "paragraph", content: [{ type: "text", text: "After." }] },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });

  await page.keyboard.press("Control+Home");
  await waitForIdle(page);

  const gapPositions: number[] = [];
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("ArrowDown");
    await waitForIdle(page);
    const saved = await saveDoc(page);
    expect(saved.selection.type, `press #${i + 1} should land on a gap`).toBe("gap");
    gapPositions.push(saved.selection.pos!);
  }
  expect(new Set(gapPositions).size, "all four gaps are distinct positions").toBe(4);

  await page.keyboard.press("ArrowDown");
  await waitForIdle(page);
  let saved = await saveDoc(page);
  expect(saved.selection.type).toBe("text");

  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("ArrowUp");
    await waitForIdle(page);
    saved = await saveDoc(page);
    expect(saved.selection.type, `Up press #${i + 1} should land on a gap`).toBe("gap");
  }
});

test("HR12: clicking between the SECOND and THIRD of three adjacent horizontal_rules lands a gap cursor there specifically (regression)", async ({
  page,
}) => {
  // Companion to HR9, but for the INTERNAL gap of a three-rule chain
  // (between rule 2 and rule 3) rather than the only gap two rules have —
  // confirms the click fix isn't limited to a chain of exactly two.
  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Before." }] },
      { type: "horizontal_rule" },
      { type: "horizontal_rule" },
      { type: "horizontal_rule" },
      { type: "paragraph", content: [{ type: "text", text: "After." }] },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });

  const wrapper = page.locator(".page-wrapper").first();
  const box = await wrapper.boundingBox();
  if (!box) throw new Error("page-wrapper has no bounding box");

  // rule1=[9,10), rule2=[10,11), rule3=[11,12) — the gap between rule 2 and
  // rule 3 specifically is at position 11.
  let landedOnTargetGap = false;
  for (let dy = 20; dy <= 260 && !landedOnTargetGap; dy += 4) {
    await page.mouse.click(box.x + 100, box.y + dy);
    await waitForIdle(page);
    const saved = await saveDoc(page);
    if (saved.selection.type === "gap" && saved.selection.pos === 11) landedOnTargetGap = true;
  }
  expect(landedOnTargetGap, "some click in the vertical sweep reached the gap between rule 2 and rule 3 specifically").toBe(true);
});

test("HR13: the RENDERED gap-cursor indicator between two adjacent rules sits visually between them, not snapped to the paragraph after (regression)", async ({
  page,
}) => {
  // Regression test for a visual-only bug: selectionNear/GapCursor's own
  // logical position was already correct (HR7/HR9 confirm this — typing at
  // the gap materializes a paragraph in the right place), but
  // caretGeometry.ts's gapCursorRectFor had no doc-position-aware handling
  // for horizontal_rule (only ImageItem carried docPosStart/docPosEnd at
  // the time), so it fell back to caretRectFor's "nearest glyph run"
  // approximation — with no glyph run anywhere between two adjacent rules,
  // that snapped to the paragraph AFTER both rules instead. The reported
  // symptom was "internally correct (typing after ArrowUp twice works) but
  // visually below the bottom rule instead of between the two rules."
  const doc = {
    type: "doc",
    content: [{ type: "horizontal_rule" }, { type: "horizontal_rule" }, { type: "paragraph", content: [{ type: "text", text: "After." }] }],
  };
  const wrapper = page.locator(".page-wrapper").first();

  // First, find the real on-screen y a CLICK lands the gap BETWEEN the two
  // rules at (pos 1) — independent ground truth for where that gap
  // actually renders, not derived from gapCursorRectFor itself.
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const box = await wrapper.boundingBox();
  if (!box) throw new Error("page-wrapper has no bounding box");
  let clickDy = -1;
  for (let dy = 20; dy <= 220; dy += 4) {
    await page.mouse.click(box.x + 100, box.y + dy);
    await waitForIdle(page);
    const saved = await saveDoc(page);
    if (saved.selection.type === "gap" && saved.selection.pos === 1) {
      clickDy = dy;
      break;
    }
  }
  expect(clickDy, "a click reached the gap between the two rules").toBeGreaterThan(-1);

  // Now reach that SAME gap via keyboard instead, and read where the
  // rendered indicator actually is.
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  await page.keyboard.press("ArrowRight");
  await waitForIdle(page);
  const saved = await saveDoc(page);
  expect(saved.selection).toEqual({ type: "gap", pos: 1 });

  const gapBox = await page.locator(".gap-cursor").boundingBox();
  if (!gapBox) throw new Error(".gap-cursor has no bounding box");
  const gapDy = gapBox.y - box.y;

  // Both should describe the same on-screen location. Old (buggy) code put
  // the indicator down near "After." — tens of pixels further down than
  // where a click actually reaches pos 1 — so a generous but still
  // discriminating tolerance is enough to catch the regression.
  expect(Math.abs(gapDy - clickDy), `rendered gap indicator (dy=${gapDy}) should be near the click-reachable dy=${clickDy}`).toBeLessThan(20);
});
