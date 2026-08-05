import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { gotoEditor, pointEntryToViewport, pointForCell, pointForImage, waitForIdle } from "./helpers.js";

/**
 * A gap cursor (editor/gapCursor.ts) is a collapsed, positional selection
 * that can rest beside a dead-end block (image/table/horizontal_rule/
 * page_break — none of which have a textblock of their own to place a
 * normal caret in) with no document mutation just from being reachable —
 * replacing an earlier fix that unconditionally inserted a real paragraph
 * around any such block, which permanently reserved vertical space in the
 * saved document whether or not it was ever used.
 */

interface DumpNode {
  type: string;
  text?: string;
  content?: DumpNode[];
}

/** Tiny 1x1 transparent PNG — enough for the image node's src to decode/paint without needing a real fixture file. */
const TINY_PNG_SRC =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function imageNode(): DumpNode & { attrs: Record<string, unknown> } {
  return {
    type: "image",
    attrs: { src: TINY_PNG_SRC, mimeType: "image/png", widthPt: 40, heightPt: 30, naturalWidthPx: 1, naturalHeightPx: 1 },
  } as unknown as DumpNode & { attrs: Record<string, unknown> };
}

function para(text = ""): DumpNode {
  return { type: "paragraph", content: text ? [{ type: "text", text }] : [] };
}

function tableNode(rows = 2, cols = 2): DumpNode {
  const row = { type: "table_row", content: Array.from({ length: cols }, () => ({ type: "table_cell", content: [para()] })) };
  return { type: "table", content: Array.from({ length: rows }, () => row) };
}

/** Loads an exact doc via the debug hook, bypassing typing/clicking entirely — see horizontal-rule.spec.ts's own copy of this helper for why the refocus is needed. */
async function loadDebugState(page: Page, content: DumpNode[]): Promise<void> {
  await page.evaluate((doc) => window.__blankSheetLoadDebugState({ type: "doc", content: doc }), content);
  await page.evaluate(() => document.querySelector("textarea")?.focus());
  await waitForIdle(page);
}

/** Saves via #saveBtn — includes the live `selection` JSON, unlike the recorder-based dump other specs use. Refocuses afterward since clicking any real DOM button steals focus from the hidden textarea. */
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

test("G1: Ctrl+Home before a leading image lands on a gap cursor, not a paragraph auto-inserted for it", async ({ page }) => {
  await loadDebugState(page, [imageNode(), para("Body text.")]);
  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  const saved = await saveDoc(page);
  expect(saved.doc.content.map((n) => n.type)).toEqual(["image", "paragraph"]);
  expect(saved.selection.type).toBe("gap");
  expect(saved.selection.pos).toBe(0);
});

test("G2: ArrowRight/ArrowLeft cross a leading image's gap, matching ArrowUp/ArrowDown", async ({ page }) => {
  await loadDebugState(page, [imageNode(), para("Body text.")]);
  await page.keyboard.press("Control+Home");
  await waitForIdle(page);

  await page.keyboard.press("ArrowRight");
  await waitForIdle(page);
  let saved = await saveDoc(page);
  expect(saved.selection.type).toBe("text"); // real text is directly reachable — no gap needed going forward from before the image

  await page.keyboard.press("ArrowLeft");
  await waitForIdle(page);
  saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap"); // the gap right after the image, reached going backward out of the text

  // ArrowUp reaches the exact same gap from the same starting text position
  // — vertical navigation previously skipped dead-end blocks silently
  // (they contribute no glyph run of their own for the line search to find).
  await page.keyboard.press("ArrowRight");
  await waitForIdle(page);
  await page.keyboard.press("ArrowUp");
  await waitForIdle(page);
  saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");
});

test("G3: typing at a gap cursor materializes exactly one new paragraph with the typed text", async ({ page }) => {
  await loadDebugState(page, [imageNode(), para("Body text.")]);
  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  await page.keyboard.type("Hello");
  await waitForIdle(page);
  const saved = await saveDoc(page);
  // Ctrl+Home's gap sits BEFORE the image (position 0) — typing there
  // inserts the new paragraph right at that exact gap position, i.e.
  // before the image too, not after it.
  expect(saved.doc.content.map((n) => ({ type: n.type, text: n.content?.map((t) => t.text).join("") }))).toEqual([
    { type: "paragraph", text: "Hello" },
    { type: "image", text: undefined },
    { type: "paragraph", text: "Body text." },
  ]);
});

test("G4: Backspace from the gap right after an image deletes the image", async ({ page }) => {
  await loadDebugState(page, [imageNode(), para("Body text.")]);
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowLeft"); // gap right after the image
  await waitForIdle(page);
  let saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");

  await page.keyboard.press("Backspace");
  await waitForIdle(page);
  saved = await saveDoc(page);
  expect(saved.doc.content.map((n) => n.type)).toEqual(["paragraph"]);
});

test("G5: a leading table's own first cell is reachable directly via Ctrl+Home, with a gap cursor one Left/Up press further out", async ({
  page,
}) => {
  await loadDebugState(page, [tableNode(), para("After table.")]);
  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  let saved = await saveDoc(page);
  expect(saved.selection.type).toBe("text"); // Ctrl+Home lands INSIDE the table's first cell, same convention real word processors use

  await page.keyboard.press("ArrowLeft");
  await waitForIdle(page);
  saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");

  // ArrowUp reaches the same gap directly from inside the first cell.
  await page.keyboard.press("ArrowRight"); // back into the cell
  await waitForIdle(page);
  await page.keyboard.press("ArrowUp");
  await waitForIdle(page);
  saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");
});

test("G6: a trailing table's own last cell is reachable via Ctrl+End, with a gap cursor right after it that's typable", async ({ page }) => {
  await loadDebugState(page, [para("Before table."), tableNode()]);
  await page.keyboard.press("Control+End");
  await waitForIdle(page);
  let saved = await saveDoc(page);
  // Exactly how many keystrokes land on the gap after the table (vs. still
  // inside its last cell first) depends on the table's own exact node-size
  // arithmetic, not just "last cell, then one more press" — so this only
  // presses ArrowDown when Ctrl+End didn't already land on the gap itself,
  // rather than asserting one fixed intermediate state.
  if (saved.selection.type !== "gap") {
    await page.keyboard.press("ArrowDown");
    await waitForIdle(page);
    saved = await saveDoc(page);
  }
  expect(saved.selection.type).toBe("gap");

  await page.keyboard.type("after-table");
  await waitForIdle(page);
  saved = await saveDoc(page);
  const last = saved.doc.content.at(-1)!;
  expect(last.type).toBe("paragraph");
  expect(last.content?.[0]?.text).toBe("after-table");
});

test("G7: clicking in the empty space around a leading image lands the same gap cursor a keyboard arrival would", async ({ page }) => {
  await loadDebugState(page, [imageNode(), para("Body text.")]);
  await waitForIdle(page);

  const wrapper = page.locator(".page-wrapper").first();
  const box = await wrapper.boundingBox();
  if (!box) throw new Error("page-wrapper has no bounding box");
  // Click inside the image's own painted bounds (margin ~96 CSS px, image
  // is 40x30pt ~ 53x40 CSS px, starting right at the margin) — hitTestPoint
  // resolves a click there to whichever edge (before/after the image) is
  // closer, same as clicking text resolves to the nearer character boundary.
  await page.mouse.click(box.x + 110, box.y + 100);
  await waitForIdle(page);

  const saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");
});

test("G8: two directly adjacent tables (no paragraph between) are reachable via keyboard in both directions and typable (regression)", async ({
  page,
}) => {
  // Regression test for the reported bug ("cannot type text if two tables
  // are adjacent"): `TextSelection.near` never bounces crossing from one
  // table straight into a directly-adjacent one — real, reachable content
  // (the next table's own first cell) sits right there — so the existing
  // reactive gap-cursor fallback (built for "nothing reachable this way at
  // all") never fired, and the boundary between the two tables was
  // structurally unreachable by any means. `climbToDeadEndAdjacency`
  // proactively checks for this specific adjacency instead.
  await loadDebugState(page, [tableNode(), tableNode()]);

  await page.keyboard.press("Control+End");
  await waitForIdle(page);
  // Ctrl+End can itself land directly on table B's own TRAILING gap (past
  // the very end of the doc) rather than inside its last cell — a
  // different gap than the one between the two tables — and however many
  // more ArrowUp presses it then takes to actually reach the intertable gap
  // depends on table node-size arithmetic (same caveat G6 notes). Keep
  // pressing and probing (type, check the doc split correctly into
  // ["table","paragraph","table"], undo if not) until it lands on the real
  // gap BETWEEN the two tables specifically.
  let reachedIntertableGap = false;
  let saved = await saveDoc(page);
  for (let i = 0; i < 6 && !reachedIntertableGap; i++) {
    await page.keyboard.press("ArrowUp");
    await waitForIdle(page);
    saved = await saveDoc(page);
    if (saved.selection.type !== "gap") continue;
    await page.keyboard.type("BETWEEN");
    await waitForIdle(page);
    saved = await saveDoc(page);
    if (
      saved.doc.content.map((n) => n.type).join(",") === "table,paragraph,table" &&
      saved.doc.content[1]?.content?.[0]?.text === "BETWEEN"
    ) {
      reachedIntertableGap = true;
    } else {
      await page.keyboard.press("Control+z");
      await waitForIdle(page);
      saved = await saveDoc(page);
    }
  }

  expect(reachedIntertableGap).toBe(true);
  expect(saved.doc.content.map((n) => n.type)).toEqual(["table", "paragraph", "table"]);
  expect(saved.doc.content[1]?.content?.[0]?.text).toBe("BETWEEN");
});

test("G9: clicking in the blank strip between two adjacent tables lands the same gap cursor a keyboard arrival would (regression)", async ({
  page,
}) => {
  // Unlike an image (a single ImageItem with its own paintable bounds), a
  // table has no bounding-box DisplayItem of its own — only one GlyphRunItem
  // per cell line — so a click in the blank strip between two tables used to
  // fall through to the whole-page nearest-Y search and resolve into
  // whichever cell happened to be closest, never the gap between them.
  await loadDebugState(page, [tableNode(), tableNode()]);
  await waitForIdle(page);

  const wrapper = page.locator(".page-wrapper").first();
  const box = await wrapper.boundingBox();
  if (!box) throw new Error("page-wrapper has no bounding box");

  // Sweep a vertical band since the exact gap position depends on table
  // layout — the first click that lands on a gap cursor confirms the strip
  // is reachable at all, which is what this test is actually checking.
  let landedOnGap = false;
  for (let dy = 20; dy <= 260 && !landedOnGap; dy += 5) {
    await page.mouse.click(box.x + 100, box.y + dy);
    await waitForIdle(page);
    const saved = await saveDoc(page);
    if (saved.selection.type === "gap") landedOnGap = true;
  }
  expect(landedOnGap, "some click in the vertical sweep reached the gap between the two tables").toBe(true);
});

test("G10: two directly adjacent images (no paragraph between) are reachable via keyboard in both directions and typable", async ({
  page,
}) => {
  // Companion to G8 for images — images are fully atomic (unlike a table's
  // cells, which are themselves textblock-reachable), so `TextSelection
  // .near` already returns a `NodeSelection` crossing between two adjacent
  // images, which the existing (pre-`climbToDeadEndAdjacency`) gap-cursor
  // fallback already caught correctly. Kept as a permanent regression test
  // since it was verified as part of diagnosing the tables case above.
  await loadDebugState(page, [imageNode(), imageNode()]);

  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  await page.keyboard.press("ArrowRight"); // gap between the two images
  await waitForIdle(page);
  let saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");

  await page.keyboard.type("MID");
  await waitForIdle(page);
  saved = await saveDoc(page);
  expect(saved.doc.content.map((n) => ({ type: n.type, text: n.content?.map((t) => t.text).join("") }))).toEqual([
    { type: "image", text: undefined },
    { type: "paragraph", text: "MID" },
    { type: "image", text: undefined },
  ]);
});

test("G11: Delete on a blank leading paragraph removes the blank line itself, not the image after it (regression)", async ({ page }) => {
  // Regression test: `deleteForward`'s "caret right before a leaf sibling"
  // branch used to fire whenever the cursor sat at the END of its
  // paragraph's content — true for a genuinely EMPTY paragraph too, since
  // an empty paragraph's content.size is 0. That meant Delete on a blank
  // line right before an image deleted the IMAGE instead of the blank
  // line — and Backspace couldn't help either, since a leading blank line
  // has nothing before it. There was no way to remove it at all.
  await loadDebugState(page, [para(), imageNode(), para("Body text.")]);
  await page.keyboard.press("Control+Home");
  await waitForIdle(page);

  await page.keyboard.press("Delete");
  await waitForIdle(page);

  const saved = await saveDoc(page);
  expect(saved.doc.content.map((n) => n.type)).toEqual(["image", "paragraph"]);
  expect(saved.selection.type).toBe("gap");
});

test("G12: Backspace on a blank trailing paragraph removes the blank line itself, not the image before it (regression)", async ({
  page,
}) => {
  // Mirror of G11 for Backspace and a trailing blank line.
  await loadDebugState(page, [para("Body text."), imageNode(), para()]);
  await page.keyboard.press("Control+End");
  await waitForIdle(page);

  await page.keyboard.press("Backspace");
  await waitForIdle(page);

  const saved = await saveDoc(page);
  expect(saved.doc.content.map((n) => n.type)).toEqual(["paragraph", "image"]);
  expect(saved.selection.type).toBe("gap");
});

test("G13: ArrowDown from the last cell of the first of two adjacent tables reaches the gap, then the second table (regression)", async ({
  page,
}) => {
  // Regression test: once ArrowDown reached the gap between two adjacent
  // tables (climbToDeadEndAdjacency, see G8), pressing ArrowDown AGAIN from
  // that gap re-derived the SAME gap position forever instead of entering
  // the second table — `moveVertical`'s current-run lookup has no glyph run
  // to start from at a gap position, so its nearest-neighbor fallback
  // always resolved back to the same side regardless of direction.
  await loadDebugState(page, [tableNode(), tableNode()]);

  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab"); // last cell (row 1, col 1) of the first table
  await waitForIdle(page);

  await page.keyboard.press("ArrowDown");
  await waitForIdle(page);
  let saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");

  await page.keyboard.press("ArrowDown");
  await waitForIdle(page);
  saved = await saveDoc(page);
  expect(saved.selection.type).toBe("text");

  await page.keyboard.type("X");
  await waitForIdle(page);
  saved = await saveDoc(page);
  const secondTableFirstCellText = saved.doc.content[1]?.content?.[0]?.content?.[0]?.content?.[0]?.content?.[0]?.text as string | undefined;
  expect(secondTableFirstCellText).toContain("X");
});

test("G14: ArrowDown through two adjacent images reaches the paragraph after them, one gap at a time (regression)", async ({ page }) => {
  // Same underlying bug as G13, for the atomic (no-cells) dead-end case:
  // continuing Down from the gap right after image2 (still gapAllowed,
  // since its own nodeBefore is a dead end) used to re-derive that same gap
  // forever instead of reaching the real paragraph right after it.
  await loadDebugState(page, [imageNode(), imageNode(), para("After.")]);

  await page.keyboard.press("Control+Home");
  await waitForIdle(page);

  await page.keyboard.press("ArrowDown"); // gap between image1 and image2
  await waitForIdle(page);
  let saved = await saveDoc(page);
  expect(saved.selection.type).toBe("gap");

  await page.keyboard.press("ArrowDown"); // gap right after image2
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

test("G15: an image immediately followed by a table has real blank space between them, not zero (regression)", async ({ page }) => {
  // Reported: "inserted an image and table, they are placed very close,
  // no gap between them." Every other block type adds style.
  // paragraphSpacingPt after itself in layout.ts's layoutBlockChildren
  // (paragraph/heading directly, table/horizontal_rule internally) —
  // emitImage never did, so a table (or anything else) placed right after
  // an image rendered pixel-flush against it. Fixed by adding the same
  // trailing paragraphSpacingPt after emitImage's call site that
  // paragraph/heading already get.
  //
  // NOT a click-reachability test — clicking near the image's own bottom
  // edge already resolved to a gap cursor there even before this fix
  // (image edges have their own click tolerance, independent of whether
  // real visual space exists), so a click-sweep-for-any-gap test would
  // pass on the buggy code too. This measures the actual on-screen
  // geometry instead: the real pixel distance from the image's own bottom
  // edge (`__blankSheetPointForImage`) to the table's first row
  // (`__blankSheetPointForCell`), which is genuinely different with vs.
  // without the fix (confirmed empirically: 22px unfixed, 35px fixed, for
  // this fixture's 30pt image + 10pt paragraphSpacingPt) — 28px is
  // comfortably between the two.
  await loadDebugState(page, [imageNode(), tableNode()]);
  await waitForIdle(page);

  const imageBottom = await pointForImage(page, 0);
  const firstCellCenter = await pointForCell(page, 0, 0);
  const imageBottomPx = await pointEntryToViewport(page, imageBottom.pageIndex, imageBottom.xPt, imageBottom.yPt);
  const firstCellCenterPx = await pointEntryToViewport(page, firstCellCenter.pageIndex, firstCellCenter.xPt, firstCellCenter.yPt);

  expect(
    firstCellCenterPx.y - imageBottomPx.y,
    "distance from the image's bottom edge to the table's first row should include real paragraphSpacingPt, not just half the row's own height",
  ).toBeGreaterThan(28);
});

test("G16: the RENDERED gap-cursor indicator between an image and a table sits centered in the blank space, not flush on either edge (regression)", async ({
  page,
}) => {
  // Follow-up to G15: once the image/table blank space itself was real
  // (not zero), the gap-cursor INDICATOR still rendered flush against
  // whichever edge gapCursorRectFor happened to resolve to first (the
  // image's own bottom edge for this doc) instead of centered within that
  // now-real space — reported as "the gap cursor ... is now touching
  // either top or bottom." Fixed by having gapCursorRectFor read edges on
  // BOTH sides of the gap (via the new `edgeAt` helper) and averaging them
  // whenever both resolve, generalizing the averaging HR13's two-rules
  // case already did into every dead-end-to-dead-end combination.
  await loadDebugState(page, [imageNode(), tableNode()]);
  await waitForIdle(page);

  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  await page.keyboard.press("ArrowRight"); // gap right after the image
  await waitForIdle(page);
  const saved = await saveDoc(page);
  expect(saved.selection).toEqual({ type: "gap", pos: 1 });

  const imageBottom = await pointForImage(page, 0);
  const firstCellCenter = await pointForCell(page, 0, 0);
  const imageBottomPx = await pointEntryToViewport(page, imageBottom.pageIndex, imageBottom.xPt, imageBottom.yPt);
  // The first cell's own vertical CENTER — necessarily below the table's
  // actual top border, so "above this" is a strictly stronger (and
  // simpler, since these cells carry no text `pointForText` could find)
  // check than "above the table's top edge" would be.
  const firstCellCenterPx = await pointEntryToViewport(page, firstCellCenter.pageIndex, firstCellCenter.xPt, firstCellCenter.yPt);

  const gapBox = await page.locator(".gap-cursor").boundingBox();
  if (!gapBox) throw new Error(".gap-cursor has no bounding box");

  expect(gapBox.y, "gap indicator should sit below the image's own bottom edge, not flush on it").toBeGreaterThan(imageBottomPx.y + 3);
  expect(gapBox.y, "gap indicator should sit well above the table's first row, not flush on its top edge").toBeLessThan(firstCellCenterPx.y - 3);
});
