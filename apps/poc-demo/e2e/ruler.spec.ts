import { expect, test, type Page } from "@playwright/test";
import { clickAtText, getPdfText, gotoEditor, waitForIdle } from "./helpers.js";

async function loadDoc(page: Page, content: unknown[]): Promise<void> {
  await page.evaluate((c) => window.__blankSheetLoadDebugState({ type: "doc", content: c }), content);
  await waitForIdle(page);
}

async function readFirstParaAttrs(page: Page): Promise<Record<string, unknown>> {
  const [download] = await Promise.all([page.waitForEvent("download"), page.locator("#saveBtn").click()]);
  const streamPath = await download.path();
  const fs = await import("node:fs");
  const doc = JSON.parse(fs.readFileSync(streamPath!, "utf8")).doc as { content: { attrs?: Record<string, unknown> }[] };
  return doc.content[0]?.attrs ?? {};
}

/** Drags a ruler marker horizontally by `deltaPtX` points, at default zoom (96/72 CSS px per pt). */
async function dragMarker(page: Page, selector: string, deltaPtX: number): Promise<void> {
  const marker = page.locator(selector);
  const box = await marker.boundingBox();
  if (!box) throw new Error(`no box for ${selector}`);
  const cssPxPerPt = 96 / 72;
  await page.mouse.move(box.x + 4, box.y + 3);
  await page.mouse.down();
  await page.mouse.move(box.x + 4 + deltaPtX * cssPxPerPt, box.y + 3, { steps: 5 });
  await page.mouse.up();
  await waitForIdle(page);
}

/**
 * For every character offset [0, textLength], reads the rendered page-local
 * point (via __blankSheetPointForPos) and returns the x of the FIRST
 * position seen at each distinct visual line (detected by a change in y) —
 * i.e. each line's own start-of-line x, without needing to know the exact
 * character offset a word-wrap landed on ahead of time.
 */
async function lineStartXs(page: Page, paraStartPos: number, textLength: number): Promise<number[]> {
  return page.evaluate(
    ({ paraStartPos, textLength }) => {
      const xs: number[] = [];
      let lastY: number | null = null;
      for (let i = 0; i <= textLength; i++) {
        const p = window.__blankSheetPointForPos(paraStartPos + i);
        if (!p) continue;
        if (lastY === null || Math.abs(p.yPt - lastY) > 0.5) {
          xs.push(p.xPt);
          lastY = p.yPt;
        }
      }
      return xs;
    },
    { paraStartPos, textLength },
  );
}

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("R1: dragging the left-indent marker shifts the paragraph's text by the expected pt amount", async ({ page }) => {
  await loadDoc(page, [{ type: "paragraph", content: [{ type: "text", text: "Indent me" }] }]);
  const before = await page.evaluate(() => window.__blankSheetPointForText("Indent me"));
  expect(before?.xPt).toBe(72); // default margin.left, no indent yet

  await clickAtText(page, "Indent me");
  await page.evaluate(() => window.scrollTo(0, 0));
  await dragMarker(page, ".ruler-marker-left", 72);

  const after = await page.evaluate(() => window.__blankSheetPointForText("Indent me"));
  expect(after?.xPt).toBeGreaterThan(140);
  expect(after?.xPt).toBeLessThan(148); // ~144 (72 + 72), small pixel-rounding slack
  const attrs = await readFirstParaAttrs(page);
  expect(attrs["indentLeft"]).toBeGreaterThan(68);
});

test("R2: first-line indent applies only to line 1; hanging indent pulls line 1 left of the wrapped lines", async ({ page }) => {
  const longText = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
  // indentLeft=40 (body/2nd-line position), indentFirstLine=+20 (first line pushed
  // further right than the body) — a real first-line indent, not hanging.
  await loadDoc(page, [{ type: "paragraph", attrs: { indentLeft: 40, indentFirstLine: 20 }, content: [{ type: "text", text: longText }] }]);
  const xs = await lineStartXs(page, 1, longText.length);
  expect(xs.length, "the long text must actually wrap to more than one line for this test to mean anything").toBeGreaterThan(1);
  // Line 1 starts further right (72 + 40 + 20 = 132) than every wrapped line
  // (72 + 40 = 112, no first-line delta).
  expect(xs[0]).toBeCloseTo(132, 0);
  for (const x of xs.slice(1)) expect(x).toBeCloseTo(112, 0);

  // Now the inverse: a real hanging indent (first line pulled LEFT of the body).
  await loadDoc(page, [{ type: "paragraph", attrs: { indentLeft: 60, indentFirstLine: -60 }, content: [{ type: "text", text: longText }] }]);
  const xs2 = await lineStartXs(page, 1, longText.length);
  expect(xs2.length).toBeGreaterThan(1);
  expect(xs2[0]).toBeCloseTo(72, 0); // 72 + 60 - 60
  for (const x of xs2.slice(1)) expect(x).toBeCloseTo(132, 0); // 72 + 60
});

test("R3: clicking the ruler adds a tab stop, and typing Tab jumps text there", async ({ page }) => {
  await loadDoc(page, [{ type: "paragraph", content: [{ type: "text", text: "A" }] }]);
  await clickAtText(page, "A");
  await page.evaluate(() => window.scrollTo(0, 0));

  const rulerBar = page.locator("#rulerBar");
  await expect(rulerBar).not.toHaveClass(/ruler-inactive/);
  const rulerBox = await rulerBar.boundingBox();
  if (!rulerBox) throw new Error("no ruler box");
  // The ruler's own coordinate space is page-relative (x=0 at the page's
  // physical left edge, same as tabStops itself and every originX in
  // doc-core) — NOT offset by margin.left. A click snaps to the nearest
  // 18pt tick; clicking at 108 (an exact multiple) keeps the math simple.
  await page.mouse.click(rulerBox.x + 108 * (96 / 72), rulerBox.y + 20);
  await waitForIdle(page);
  const attrsAfterAdd = await readFirstParaAttrs(page);
  expect((attrsAfterAdd["tabStops"] as number[]).length).toBe(1);

  await clickAtText(page, "A");
  await page.keyboard.press("End");
  await page.keyboard.press("Tab");
  await page.keyboard.type("B");
  await waitForIdle(page);
  const afterTab = await page.evaluate(() => window.__blankSheetPointForText("B"));
  expect(afterTab?.xPt).toBeCloseTo(108, 0);
  // pdf.js's own text-extraction renders a wide horizontal gap (the tab's
  // jump) as a space even though the underlying content is a literal tab
  // character, not a real space — content ordering is what matters here.
  expect(await getPdfText(page)).toMatch(/A\s*B/);

  // Clicking the flag again removes it — Tab reverts to the 36pt default.
  await page.locator(".ruler-tabstop").click();
  await waitForIdle(page);
  const attrsAfterRemove = await readFirstParaAttrs(page);
  expect((attrsAfterRemove["tabStops"] as number[]).length).toBe(0);
});

test("R4: with no custom tab stop, Tab jumps to the 36pt default interval", async ({ page }) => {
  await loadDoc(page, [{ type: "paragraph", content: [{ type: "text", text: "A" }] }]);
  await clickAtText(page, "A");
  await page.keyboard.press("End");
  await page.keyboard.press("Tab");
  await page.keyboard.type("B");
  await waitForIdle(page);
  const point = await page.evaluate(() => window.__blankSheetPointForText("B"));
  expect(point?.xPt).toBe(108); // margin.left 72 + default 36pt interval
});

test("R5: the ruler hides when the caret is in a table cell", async ({ page }) => {
  await loadDoc(page, [
    {
      type: "table",
      content: [{ type: "table_row", content: [{ type: "table_cell", content: [{ type: "paragraph", content: [{ type: "text", text: "cell" }] }] }] }],
    },
  ]);
  await clickAtText(page, "cell");
  await waitForIdle(page);
  await expect(page.locator("#rulerBar")).toHaveClass(/ruler-inactive/);
});

test("R6: undo/redo round-trips an indent change made via the ruler", async ({ page }) => {
  await loadDoc(page, [{ type: "paragraph", content: [{ type: "text", text: "Indent me" }] }]);
  await clickAtText(page, "Indent me");
  await page.evaluate(() => window.scrollTo(0, 0));
  await dragMarker(page, ".ruler-marker-left", 72);
  const dragged = await readFirstParaAttrs(page);
  expect(dragged["indentLeft"]).toBeGreaterThan(0);

  // Continuous-commit-during-drag (one setIndent dispatch per mousemove,
  // same idiom setColumnWidths' own table-column-resize drag uses) doesn't
  // promise the whole gesture collapses into a single undo step — only
  // that undo/redo work at all over plain node-attr transactions through
  // the normal history plugin, same as any other command. Bounded loops
  // rather than asserting single-keypress atomicity the design never
  // claimed.
  //
  // readFirstParaAttrs clicks #saveBtn, which steals DOM focus off the
  // editor's hidden textarea — click back into the text before each
  // undo/redo, or input.ts's Control+Z handler (on the textarea's own
  // keydown) never fires at all.
  for (let i = 0; i < 20; i++) {
    await clickAtText(page, "Indent me");
    await page.keyboard.press("Control+z");
    await waitForIdle(page);
    if (((await readFirstParaAttrs(page))["indentLeft"] as number) === 0) break;
  }
  const undone = await readFirstParaAttrs(page);
  expect(undone["indentLeft"]).toBe(0);

  for (let i = 0; i < 20; i++) {
    await clickAtText(page, "Indent me");
    await page.keyboard.press("Control+Shift+z"); // this app's redo binding, not the more common Control+Y
    await waitForIdle(page);
    const current = (await readFirstParaAttrs(page))["indentLeft"] as number;
    if (Math.abs(current - (dragged["indentLeft"] as number)) < 0.5) break;
  }
  const redone = await readFirstParaAttrs(page);
  expect(redone["indentLeft"]).toBeCloseTo(dragged["indentLeft"] as number, 0);
});

test("R7: canvas and PDF agree pixel-for-pixel on a paragraph using indent and tab stops together", async ({ page }) => {
  await loadDoc(page, [
    { type: "paragraph", attrs: { indentLeft: 40, indentFirstLine: -20, tabStops: [200] }, content: [{ type: "text", text: "Col1\tCol2" }] },
  ]);
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, { timeout: 30_000 });
  expect(logs).toHaveLength(0);
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match).not.toBeNull();
  expect(Number(match![1])).toBeLessThan(3);
});

test("R8: a large first-line indent never renders a glyph past the page edge (regression)", async ({ page }) => {
  const longText = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
  // indentFirstLine near the full content width — before the fix, line 1
  // wrapped as if the full body width were available, then got shifted
  // right at paint time, pushing an already-maximum-width line past the
  // page edge entirely.
  await loadDoc(page, [{ type: "paragraph", attrs: { indentFirstLine: 450 }, content: [{ type: "text", text: longText }] }]);
  const pageWidthPt = 595.28; // A4 portrait, this doc's default page size
  const points = await page.evaluate((n) => {
    const out = [];
    for (let i = 0; i <= n; i++) {
      const p = window.__blankSheetPointForPos(1 + i);
      if (p) out.push(p.xPt);
    }
    return out;
  }, longText.length);
  for (const x of points) expect(x).toBeLessThanOrEqual(pageWidthPt + 0.5);
});

test("R9: every marker is clamped to the ruler's visible white (content) region, never past the shaded margins on either side (regression)", async ({ page }) => {
  await loadDoc(page, [{ type: "paragraph", content: [{ type: "text", text: "Indent me" }] }]);
  await clickAtText(page, "Indent me");
  await page.evaluate(() => window.scrollTo(0, 0));
  const marginLeftX = 72;
  const rightMarginX = 595.28 - 72; // A4 width - default right margin

  // Right edge: dragging the first-line marker far right must stop within
  // one tick (18pt) of the right margin (reachable, not short of it — the
  // exact stop snaps to the nearest tick, and 523.28 isn't itself a
  // multiple of 18) — never into the shaded region.
  await dragMarker(page, ".ruler-marker-firstline", 5000);
  let attrs = await readFirstParaAttrs(page);
  let firstLineAbsX = marginLeftX + (attrs["indentLeft"] as number) + (attrs["indentFirstLine"] as number);
  expect(firstLineAbsX).toBeLessThanOrEqual(rightMarginX + 0.5);
  expect(firstLineAbsX).toBeGreaterThan(rightMarginX - 18);

  // Left edge: dragging it back far left must stop at the left margin
  // (an exact multiple of 18 by construction, so this lands exactly),
  // never past it into the shaded region.
  await dragMarker(page, ".ruler-marker-firstline", -5000);
  attrs = await readFirstParaAttrs(page);
  firstLineAbsX = marginLeftX + (attrs["indentLeft"] as number) + (attrs["indentFirstLine"] as number);
  expect(firstLineAbsX).toBeCloseTo(marginLeftX, 0);

  // The right marker itself: dragging it far right must stop within one
  // tick of the right margin (indentRight -> ~0), not extend into the
  // shaded region.
  await dragMarker(page, ".ruler-marker-right", 5000);
  attrs = await readFirstParaAttrs(page);
  expect(attrs["indentRight"] as number).toBeGreaterThanOrEqual(-0.5);
  expect(attrs["indentRight"] as number).toBeLessThan(18);
});

test("R10: the first-line/hanging markers and the right marker can't be dragged past each other's current position (regression)", async ({ page }) => {
  const marginLeftX = 72;
  const rightMarginX = 595.28 - 72;

  // Bring red in by 100pt, then try to drag first-line way past it —
  // first-line must stop exactly where red currently sits, not cross it.
  await loadDoc(page, [{ type: "paragraph", content: [{ type: "text", text: "Indent me" }] }]);
  await clickAtText(page, "Indent me");
  await page.evaluate(() => window.scrollTo(0, 0));
  await dragMarker(page, ".ruler-marker-right", -100);
  await dragMarker(page, ".ruler-marker-firstline", 5000);
  let attrs = await readFirstParaAttrs(page);
  const firstLineAbsX = marginLeftX + (attrs["indentLeft"] as number) + (attrs["indentFirstLine"] as number);
  const redAbsX = rightMarginX - (attrs["indentRight"] as number);
  expect(firstLineAbsX).toBeLessThanOrEqual(redAbsX + 0.5);

  // The reverse: push hanging out to the right, then try to drag red past
  // it leftward — red must stop exactly where hanging currently sits.
  await loadDoc(page, [{ type: "paragraph", content: [{ type: "text", text: "Indent me" }] }]);
  await clickAtText(page, "Indent me");
  await page.evaluate(() => window.scrollTo(0, 0));
  await dragMarker(page, ".ruler-marker-hanging", 300);
  await dragMarker(page, ".ruler-marker-right", -5000);
  attrs = await readFirstParaAttrs(page);
  const hangingAbsX = marginLeftX + (attrs["indentLeft"] as number);
  const redAbsX2 = rightMarginX - (attrs["indentRight"] as number);
  expect(redAbsX2).toBeGreaterThanOrEqual(hangingAbsX - 0.5);
});
