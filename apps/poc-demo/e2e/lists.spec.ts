import fs from "node:fs";
import { expect, test } from "@playwright/test";
import {
  caretX,
  clickAt,
  clickAtText,
  dispatchClipboard,
  getPdfText,
  goToEmptyParagraph,
  gotoEditor,
  pointEntryToViewport,
  pointForText,
  waitForIdle,
} from "./helpers.js";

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

/** Counts every list_item node anywhere in the doc, regardless of nesting. */
function countListItems(doc: DumpNode): number {
  let count = 0;
  const walk = (n: DumpNode): void => {
    if (n.type === "list_item") count++;
    n.content?.forEach(walk);
  };
  walk(doc);
  return count;
}

/**
 * Unlike the other suites, each scenario here gets its own fresh page (the
 * default per-`test()` isolation Playwright Test already provides) — list
 * scenarios mutate the document shape enough (new block types, nesting)
 * that hardcoded pixel offsets from an earlier scenario aren't reliable
 * once later content has reflowed around them.
 */
test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("L1: toolbar creates and toggles a bullet list", async ({ page }) => {
  await clickAtText(page, "This");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#bulletListBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "active after wrapping selection").toHaveClass(/active/);
  const text1 = await getPdfText(page);
  expect(text1, "a bullet marker appears in the exported PDF").toContain("•");

  await page.locator("#bulletListBtn").click(); // toggle back off
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "inactive after toggling off").not.toHaveClass(/active/);
});

test("L2: Enter inside a list creates a new sibling item", async ({ page }) => {
  await clickAtText(page, "This");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#bulletListBtn").click();
  await waitForIdle(page);
  await page.keyboard.press("End");
  await page.keyboard.type("ITEMONE");
  await page.keyboard.press("Enter");
  await page.keyboard.type("ITEMTWO");
  await waitForIdle(page);
  const text = await getPdfText(page);
  const bulletCount = (text.match(/•/g) || []).length;
  expect(text).toContain("ITEMONE");
  expect(text).toContain("ITEMTWO");
  expect(bulletCount, "Enter created a real second item").toBeGreaterThanOrEqual(2);
});

test("L2b: Enter on an empty last list item exits the list instead of leaving a dead, invisible paragraph (regression)", async ({ page }) => {
  // Regression test for a real bug: splitListItem (prosemirror-schema-list)
  // deliberately returns false without dispatching when the cursor is in
  // an empty, last-in-its-list item — its own source comment says "bail
  // out and let next command handle lifting." The Enter handler didn't try
  // liftListItem next, so it fell through to splitParagraph, which created
  // a list_item with two sibling paragraphs — schema-valid but a shape
  // layoutList (packages/doc-core/src/layout.ts) silently dropped, so
  // every further keystroke kept editing the document correctly while the
  // canvas/PDF showed nothing — exactly "cursor stuck, no input works."
  await clickAtText(page, "This");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#orderedListBtn").click();
  await waitForIdle(page);
  await page.keyboard.press("End");
  await page.keyboard.press("Enter"); // new, empty second item
  await page.keyboard.press("Enter"); // pressed again on the now-empty item: should exit the list
  await page.keyboard.type("AFTERLIST");
  await waitForIdle(page);

  const text = await getPdfText(page);
  expect(text, "typed text after the double-Enter is actually visible, not silently dropped").toContain("AFTERLIST");
  const numberedItemCount = (text.match(/\b\d+\./g) || []).length;
  expect(numberedItemCount, "the empty second item was lifted out, not left as a numbered item").toBe(1);
});

test("L3: markdown autoformat '- ' creates a bullet item", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("- AUTOBULLET");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn")).toHaveClass(/active/);
  const text = await getPdfText(page);
  expect(text).toContain("•");
  expect(text).toContain("AUTOBULLET");
  expect(text, "trigger text consumed").not.toContain("- AUTOBULLET");
});

test("L4: markdown autoformat '1. ' creates a numbered item", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("1. AUTONUMBER");
  await waitForIdle(page);
  await expect(page.locator("#orderedListBtn")).toHaveClass(/active/);
  const text = await getPdfText(page);
  // Marker is deliberately emitted AFTER its item's body text in PDF stream
  // order (see layout.ts's emitParagraph comment: required so an EMPTY list
  // item's caret resolves to the correct position, not on top of the
  // marker) — so extracted text reads "AUTONUMBER1." not "1.AUTONUMBER".
  expect(text).toContain("1.");
  expect(text).toContain("AUTONUMBER");
  expect(text, "trigger text consumed, no literal '1. AUTONUMBER' leftover").not.toContain("1. AUTONUMBER");
});

test("L4b: markdown autoformat '3. ' starts the list's numbering at 3, not 1 (regression)", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("3. AUTONUMBER");
  await waitForIdle(page);
  await expect(page.locator("#orderedListBtn")).toHaveClass(/active/);
  const text = await getPdfText(page);
  expect(text).toContain("3.");
  expect(text).not.toContain("1.");
  expect(text).toContain("AUTONUMBER");
});

test("L5: single Ctrl+Z fully undoes the autoformat itself (one atomic action)", async ({ page }) => {
  // Typing "- " alone (the trigger only, nothing after) isolates the
  // autoformat's own delete+wrap transaction so a single Ctrl+Z tests its
  // atomicity directly, without conflating it with prosemirror-history's
  // separate (and expected) grouping of any further typing that follows.
  await goToEmptyParagraph(page);
  await page.keyboard.type("- ");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "'- ' alone triggers the bullet-list autoformat").toHaveClass(/active/);

  await page.keyboard.press("Control+z");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "one Ctrl+Z reverts the autoformat atomically").not.toHaveClass(/active/);
});

test("L6: Tab indents into a nested list with an independent restarting counter; Shift+Tab outdents", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("1. NUMONE");
  await page.keyboard.press("Enter");
  await page.keyboard.type("NUMTWO");
  await page.keyboard.press("Enter");
  await page.keyboard.type("NUMTHREE");
  await waitForIdle(page);

  // Markers are emitted AFTER their item's body text in PDF stream order (a
  // deliberate design — see layout.ts's emitParagraph comment), so reading
  // order is "NUMONE1." not "1.NUMONE".
  const before = await getPdfText(page, "|");
  expect(before).toMatch(/NUMONE\|?1\./);
  expect(before).toMatch(/NUMTWO\|?2\./);
  expect(before).toMatch(/NUMTHREE\|?3\./);

  // getPdfText() clicks the export button, stealing focus from the hidden
  // textarea — it refocuses it before returning, but do it again
  // defensively since this Tab is the assertion this test cares about.
  await page.evaluate(() => document.querySelector("textarea")?.focus());
  await page.keyboard.press("Tab"); // indent item 3 (cursor is there) under item 2
  await waitForIdle(page);
  const afterIndent = await getPdfText(page, "|");
  expect(afterIndent, "indented item's nested counter restarts at 1 independently").toMatch(/NUMTHREE\|?1\./);

  await page.evaluate(() => document.querySelector("textarea")?.focus());
  await page.keyboard.press("Shift+Tab"); // outdent back
  await waitForIdle(page);
  const afterOutdent = await getPdfText(page, "|");
  expect(afterOutdent, "outdented item renumbers back to '3.' in the parent list").toMatch(/NUMTHREE\|?3\./);
});

test("L7: Backspace at the very start of a list item's text lifts it out", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("- LIFTME");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "item is a real bullet item before backspace").toHaveClass(/active/);

  await page.keyboard.press("Home"); // start of the item's own text
  await page.keyboard.press("Backspace");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "no longer inside a bullet list").not.toHaveClass(/active/);
  const text = await getPdfText(page);
  expect(text, "text survives the lift").toContain("LIFTME");
});

test("L8: Ctrl+Home doesn't throw when the document's first block is a list", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));
  await clickAtText(page, "This");
  for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#bulletListBtn").click();
  await waitForIdle(page);
  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  expect(logs).toHaveLength(0);
});

test("L9: double-click / triple-click work correctly on text inside a NESTED (depth>1) list item", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("- OUTERITEM");
  await page.keyboard.press("Enter");
  await page.keyboard.type("NestedWordHere plus more text");
  await page.keyboard.press("Tab"); // indent into a nested sub-list
  await waitForIdle(page);

  const text = await getPdfText(page);
  expect(text).toContain("NestedWordHere");
  expect((text.match(/•/g) || []).length, "two bullet levels present").toBeGreaterThanOrEqual(2);

  // Re-locate the nested line by content instead of a guessed pixel offset.
  const { pageIndex, xPt, yPt } = await pointForText(page, "NestedWordHere");
  const { x, y } = await pointEntryToViewport(page, pageIndex, xPt, yPt);
  await page.mouse.click(x, y, { clickCount: 3 });
  await waitForIdle(page);
  const tripleCopy = await dispatchClipboard(page, "copy");
  expect(tripleCopy["text/plain"], "triple-click selects the nested item's full paragraph text").toContain("NestedWordHere");

  await page.mouse.click(x, y, { clickCount: 2 });
  await waitForIdle(page);
  const dblCopy = await dispatchClipboard(page, "copy");
  expect(dblCopy["text/plain"], "double-click selects a single word (no crash, no depth-1 bug)").toMatch(/^\S+$/);
});

test("L10: caret x-position advances correctly while typing, including right after autoformat and when nested", async ({ page }) => {
  // Regression test for a real bug: layoutList() fed emitParagraph() the
  // list_item's own content start (the paragraph's opening boundary)
  // instead of the paragraph's own content start, one position too early —
  // invisible to every content-only check above (PDF text, selected-text
  // copy), only observable via the caret's actual on-screen pixel position.
  await goToEmptyParagraph(page);
  const xEmpty = await caretX(page);
  await page.keyboard.type("1. ");
  await waitForIdle(page);
  const xAfterFormat = await caretX(page);
  expect(xAfterFormat, "caret indents past the unwrapped-paragraph start the instant autoformat fires").not.toBeNull();
  expect(xAfterFormat!).toBeGreaterThan(xEmpty!);

  await page.keyboard.type("hi");
  await waitForIdle(page);
  const xAfterType = await caretX(page);
  expect(xAfterType, "caret keeps advancing as more text is typed").toBeGreaterThan(xAfterFormat!);

  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab"); // indent into a nested sub-list, empty item
  await waitForIdle(page);
  const xNestedEmpty = await caretX(page);
  await page.keyboard.type("abc");
  await waitForIdle(page);
  const xNestedTyped = await caretX(page);
  expect(xNestedTyped, "caret advances correctly while typing inside a nested (depth>1) empty list item").toBeGreaterThan(
    xNestedEmpty!,
  );
});

test("L11: clicking past the end of a list item's text places the cursor at the end, not the start", async ({ page }) => {
  // Regression test for a real bug: hitTestPoint's past-every-glyph
  // fallback picked the LAST run in emission order — correct for plain
  // text, but a list item's marker is deliberately emitted AFTER the
  // item's own text (see layout.ts's emitParagraph comment), so any click
  // past the visible text resolved to the marker's docPosEnd, which is
  // always the item's contentStart (its START), not its end. Typing after
  // such a click silently prepended instead of appended, Backspace lifted
  // the item out instead of deleting a character, and arrow keys looked
  // "jumpy" — all downstream symptoms of the same wrong position.
  await goToEmptyParagraph(page);
  await page.keyboard.type("- ShortItem");
  await waitForIdle(page);

  await clickAt(page, 0, 300, 110); // well past "ShortItem"'s last glyph, same line
  await page.keyboard.type("XYZ");
  await waitForIdle(page);
  const text = await getPdfText(page);
  expect(text, "typed text appended at the end, not prepended at the start").toContain("ShortItemXYZ");

  await page.keyboard.press("Backspace");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "Backspace deleted a character, did not lift the item out").toHaveClass(/active/);
  const textAfterBackspace = await getPdfText(page);
  expect(textAfterBackspace).toContain("ShortItemXY");
});

test("L12: copying a bullet list and pasting it elsewhere round-trips via clipboard HTML (regression)", async ({ page }) => {
  // Regression test for a real bug: serializeSliceToHtml never handled
  // bullet_list/ordered_list nodes at all, so copying a list produced no
  // HTML for it (silent data loss), and walkHtml had no <ul>/<ol>/<li>
  // parsing, so pasted list markup degraded into flat paragraphs.
  await goToEmptyParagraph(page);
  await page.keyboard.type("- ITEMONE");
  await page.keyboard.press("Enter");
  await page.keyboard.type("ITEMTWO");
  await waitForIdle(page);

  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Shift+Control+End");
  await waitForIdle(page);

  const copy = await dispatchClipboard(page, "copy");
  expect(copy["text/html"], "the list serializes to real <ul><li> markup, not flattened text").toContain("<ul>");
  expect(copy["text/html"]).toContain("<li>ITEMONE</li>");
  expect(copy["text/html"]).toContain("<li>ITEMTWO</li>");

  await page.keyboard.press("Control+End");
  await page.keyboard.press("Enter");
  await waitForIdle(page);
  await dispatchClipboard(page, "paste", { "text/html": copy["text/html"], "text/plain": copy["text/plain"] });
  await waitForIdle(page);

  const text = await getPdfText(page);
  const bulletCount = (text.match(/•/g) || []).length;
  expect(bulletCount, "both original and pasted items rendered as real bullet list items, not plain paragraphs").toBe(4);
  expect((text.match(/ITEMONE/g) || []).length, "ITEMONE exists both in the original list and the pasted copy").toBe(2);
  expect((text.match(/ITEMTWO/g) || []).length, "ITEMTWO exists both in the original list and the pasted copy").toBe(2);
});

test("L13: selecting an entire document that is nothing but a list and copying it preserves the list on paste (regression)", async ({
  page,
  context,
}) => {
  // Regression test for a real bug: doc.slice() strips a node's own
  // wrapper whenever the selection boundary sits exactly at that node's
  // content edge — the same mechanism that already produces bare inline
  // text (no <p> wrapper) for a selection confined to one paragraph, just
  // one level up. Select-all (Ctrl+A) on a document that is ENTIRELY one
  // list hits exactly that: the slice's top level came back as bare
  // list_item nodes with no ordered_list/bullet_list wrapper at all, which
  // serializeSliceToHtml had no case for, so they were silently dropped —
  // the clipboard ended up with text/plain only, no text/html, and a real
  // Ctrl+V paste fell back to the plain-text path, flattening the list
  // into paragraphs with a blank one between each item. Uses the real OS
  // clipboard (Ctrl+C/Ctrl+V), not dispatchClipboard, since that's the
  // only path that exercises writeClipboard's actual native "copy" event.
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await clickAtText(page, "This");
  await page.keyboard.press("Control+a");
  await page.keyboard.press("Backspace");
  await waitForIdle(page);

  await page.keyboard.type("1. ITEMONE");
  await page.keyboard.press("Enter");
  await page.keyboard.type("ITEMTWO");
  await waitForIdle(page);

  await page.keyboard.press("Control+a");
  await waitForIdle(page);
  await page.keyboard.press("Control+c");
  await page.keyboard.press("Control+v");
  await waitForIdle(page);

  // Pasting over the exact same select-all selection replaces the list
  // with a fresh copy of itself in place — still 2 items, not 4 (unlike
  // L12's paste-elsewhere case, which does duplicate).
  const dump = await dumpDoc(page);
  expect(
    countListItems(dump.finalDoc),
    "the pasted-over-itself list round-tripped as real list_item nodes, not flattened into plain paragraphs",
  ).toBe(2);
  // Regression test for a second, separate bug found in the same scenario:
  // walkHtml (clipboard.ts) always pre-seeds its block list with one empty
  // paragraph placeholder so text has somewhere to land before the first
  // real paragraph break is seen — but it unconditionally kept that
  // placeholder (`i === 0`) even when the very first real content turned
  // out to be a <table>/<ul>/<ol>, which never touches the placeholder at
  // all. Pasting HTML that starts with a list therefore came back as
  // [emptyParagraph, list] every time, leaving a stray blank line in front
  // of the pasted list.
  expect(dump.finalDoc.content, "no stray leading empty paragraph in front of the pasted list").toHaveLength(1);
  const text = await getPdfText(page);
  expect(text).toContain("ITEMONE");
  expect(text).toContain("ITEMTWO");
});

test("L14: Delete at the end of a list item merges the next item into it, keeping the caret at the merge point (regression)", async ({ page }) => {
  // Regression test for a real bug: with two sibling list_items, the
  // boundary between them is FOUR tokens (paragraph-close, list_item-close,
  // list_item-open, paragraph-open), not the ONE-token boundary between two
  // plain sibling paragraphs — deleteForward's naive tr.delete(from, from+1)
  // only bridges a one-token boundary, so Delete at the end of the first
  // item silently did nothing at all.
  await goToEmptyParagraph(page);
  await page.keyboard.type("- Item1");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Item2");
  await waitForIdle(page);

  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("End");
  await waitForIdle(page);
  const xBefore = await caretX(page);

  await page.keyboard.press("Delete");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  expect(countListItems(dump.finalDoc), "the two items merged into one").toBe(1);
  const text = await getPdfText(page, "|");
  expect(text, "both items' text survive, concatenated").toMatch(/Item1Item2/);

  const xAfter = await caretX(page);
  expect(xAfter, "caret stays at the merge point instead of jumping").toBeCloseTo(xBefore!, 0);

  // Typing now continues right at the merge point, not somewhere else.
  await page.keyboard.type("X");
  await waitForIdle(page);
  expect(await getPdfText(page)).toContain("Item1XItem2");
});

test("L15: Delete at the end of the last item in a list doesn't touch content outside the list (documents the current scope boundary)", async ({
  page,
}) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("- OnlyItem");
  await waitForIdle(page);
  await page.keyboard.press("End");

  await page.keyboard.press("Delete");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  expect(countListItems(dump.finalDoc), "still exactly one item — nothing merged in from outside the list").toBe(1);
  expect(await getPdfText(page)).toContain("OnlyItem");
});

test("L16: merging keeps the next item's own trailing content (e.g. a nested sublist) as the merged item's own trailing content", async ({
  page,
}) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("- Item1");
  await page.keyboard.press("Enter");
  await page.keyboard.type("Item2");
  await page.keyboard.press("Enter");
  await page.keyboard.type("NestedChild");
  await page.keyboard.press("Tab"); // indent NestedChild under Item2
  await waitForIdle(page);

  await page.evaluate(() => document.querySelector("textarea")?.focus());
  await page.keyboard.press("ArrowUp"); // NestedChild -> Item2
  await page.keyboard.press("ArrowUp"); // Item2 -> Item1
  await page.keyboard.press("End");
  await waitForIdle(page);

  await page.keyboard.press("Delete");
  await waitForIdle(page);

  const dump = await dumpDoc(page);
  expect(
    countListItems(dump.finalDoc),
    "Item1+Item2 merged into one item; NestedChild's own item survives, now nested under the merged item",
  ).toBe(2);
  const text = await getPdfText(page, "|");
  expect(text).toMatch(/Item1Item2/);
  expect(text).toContain("NestedChild");
});
