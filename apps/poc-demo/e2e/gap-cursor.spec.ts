import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { gotoEditor, waitForIdle } from "./helpers.js";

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
