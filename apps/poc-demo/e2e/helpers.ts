import fs from "node:fs";
import type { Page } from "@playwright/test";

/**
 * Waits for two consecutive animation frames — the app's dispatch/render
 * path (main.ts) is entirely synchronous (no debounce/setTimeout anywhere
 * in the editing pipeline), so by the time an input/click action's own
 * promise resolves, the resulting doc state, canvas paint, and caret/
 * selection overlay are already up to date. The only genuinely async
 * follow-on work is browser-scheduled: IntersectionObserver callbacks
 * (pageScheduler.ts's promote-on-scroll) run as a microtask queued before
 * the next paint, so two rAF ticks reliably lets that drain too, without
 * hardcoding an arbitrary millisecond guess.
 */
export async function waitForIdle(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

/** Navigates to the editor and waits for the initial font/layout pass to settle. */
export async function gotoEditor(page: Page): Promise<void> {
  await page.goto("/", { waitUntil: "networkidle" });
  await page.waitForFunction(() => /^\d+ page\(s\)/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 15_000,
  });
}

/** Swaps in the ~200-page stress-test fixture, used by suites that need a long document (multi-page navigation, large selections). */
export async function loadStressTest(page: Page): Promise<void> {
  await page.locator("#stressTestBtn").click();
  await page.waitForFunction(() => /^\d+ page\(s\)/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
}

export interface ClipboardResult {
  "text/plain": string;
  "text/html": string;
  [key: string]: string;
}

/** Dispatches a synthetic ClipboardEvent at the hidden textarea, bypassing the OS clipboard entirely for deterministic copy/cut/paste testing. */
export async function dispatchClipboard(page: Page, type: string, dataMap: Record<string, string> = {}): Promise<ClipboardResult> {
  return page.evaluate(
    ({ type, dataMap }) => {
      const el = document.querySelector("textarea")!;
      const dt = new DataTransfer();
      for (const [k, v] of Object.entries(dataMap)) dt.setData(k, v);
      const ev = new ClipboardEvent(type, { clipboardData: dt, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return { "text/plain": dt.getData("text/plain"), "text/html": dt.getData("text/html") };
    },
    { type, dataMap },
  );
}

export async function textareaHasSelection(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const el = document.querySelector("textarea") as HTMLTextAreaElement;
    return el.selectionStart !== el.selectionEnd;
  });
}

/** Page margins are 72pt = 96 CSS px; body text starts around y=96-110 within a page wrapper. */
export async function clickAt(
  page: Page,
  pageIndex: number,
  xOffset: number,
  yOffset: number,
  opts?: Parameters<Page["mouse"]["click"]>[2],
): Promise<void> {
  const wrapper = page.locator(".page-wrapper").nth(pageIndex);
  // A prior action (e.g. Ctrl+A or Ctrl+End on a long doc) may have
  // scrolled this page out of the viewport — a real mouse click can't
  // land on something you can't see, so scroll it back into view first,
  // same as a real user would, before computing coordinates from its
  // bounding box. `block: "start"` (not scrollIntoViewIfNeeded's default
  // "nearest" semantics) matters here: a page-wrapper is far taller than
  // the viewport, so "nearest" is satisfied by showing just its bottom
  // edge, which can leave a small (xOffset, yOffset) still scrolled off
  // above the top of the screen — forcing its own top edge to the
  // viewport's top guarantees any reasonable offset within it is visible.
  await wrapper.evaluate((el) => el.scrollIntoView({ block: "start" }));
  const box = await wrapper.boundingBox();
  if (!box) throw new Error(`page-wrapper[${pageIndex}] has no bounding box`);
  await page.mouse.click(box.x + xOffset, box.y + yOffset, opts);
  await waitForIdle(page);
}

/** Splits right at the very start of the doc, then steps back into the resulting genuinely-empty first paragraph. */
export async function goToEmptyParagraph(page: Page): Promise<void> {
  await clickAtText(page, "This");
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowLeft");
  await waitForIdle(page);
}

/**
 * Exports to PDF and extracts its text via pdf.js, run inside the page so it
 * can reuse the app's own already-bundled pdfjs-dist Vite dep chunk. `sep`
 * joins each page's extracted text items — pass "|" to distinguish adjacent
 * items (e.g. list marker vs. body text reading order), "" for plain
 * substring checks where adjacency doesn't matter.
 */
export async function getPdfText(page: Page, sep = ""): Promise<string> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 60_000 }), page.locator("#exportBtn").click()]);
  const pdfPath = await download.path();
  if (!pdfPath) throw new Error("PDF download produced no path");
  const base64 = fs.readFileSync(pdfPath).toString("base64");
  const text = await page.evaluate(
    async ({ b64, sep }) => {
      // Path only resolves inside the browser page (Vite's dev dep chunk),
      // not statically by our own tsconfig.
      // @ts-expect-error -- runtime-only browser-side import path
      const lib = await import("/node_modules/.vite/deps/pdfjs-dist.js");
      lib.GlobalWorkerOptions.workerSrc = "/node_modules/pdfjs-dist/build/pdf.worker.mjs";
      const binary = atob(b64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      const pdf = await lib.getDocument({ data: bytes }).promise;
      let fullText = "";
      for (let i = 1; i <= pdf.numPages; i++) {
        const p = await pdf.getPage(i);
        const content = await p.getTextContent();
        fullText += content.items.map((it: { str: string }) => it.str).join(sep) + "\n";
      }
      return fullText;
    },
    { b64: base64, sep },
  );
  // Exporting steals focus (clicking #exportBtn) — refocus the hidden
  // textarea so a subsequent keydown (e.g. Tab to indent a list item)
  // reaches the app's handler instead of just tabbing native DOM focus.
  await page.evaluate(() => document.querySelector("textarea")?.focus());
  return text;
}

export async function caretX(page: Page): Promise<number | null> {
  return page.evaluate(() => {
    const el = document.querySelector(".editor-caret") as HTMLElement | null;
    if (!el || el.style.display === "none") return null;
    return parseFloat(el.style.left);
  });
}

export async function caretHeight(page: Page): Promise<number | null> {
  return page.evaluate(() => {
    const el = document.querySelector(".editor-caret") as HTMLElement | null;
    if (!el || el.style.display === "none") return null;
    return parseFloat(el.style.height);
  });
}

/** Builds a Playwright `page.keyboard.press` combo string (e.g. "Control+Shift+ArrowLeft") from a recorder "keydown" entry's flags. */
export function keyEntryToPlaywrightCombo(entry: { key: string; ctrlKey: boolean; shiftKey: boolean; metaKey: boolean; altKey: boolean }): string {
  const parts: string[] = [];
  if (entry.ctrlKey) parts.push("Control");
  if (entry.metaKey) parts.push("Meta");
  if (entry.altKey) parts.push("Alt");
  if (entry.shiftKey) parts.push("Shift");
  parts.push(entry.key);
  return parts.join("+");
}

/**
 * Converts a recorder "pointerdown"/"pointermove" entry's (pageIndex, xPt,
 * yPt) — page-relative points, the same coordinate space `handlePointer`
 * (main.ts) computes internally — back to absolute viewport pixels, the
 * inverse of that same conversion. Reuses `clickAt`'s `scrollIntoView`
 * approach so the target page is actually on screen before computing its
 * bounding box.
 */
export async function pointEntryToViewport(page: Page, pageIndex: number, xPt: number, yPt: number): Promise<{ x: number; y: number }> {
  const CSS_PX_PER_PT = 96 / 72;
  const wrapper = page.locator(".page-wrapper").nth(pageIndex);
  await wrapper.evaluate((el) => el.scrollIntoView({ block: "start" }));
  const box = await wrapper.boundingBox();
  if (!box) throw new Error(`page-wrapper[${pageIndex}] has no bounding box`);
  return { x: box.x + xPt * CSS_PX_PER_PT, y: box.y + yPt * CSS_PX_PER_PT };
}

/**
 * Page-local point (in points) for the START of the `occurrence`-th (0-based)
 * match of `query` in the document's text, read straight off the app's own
 * live layout via `window.__blankSheetPointForText`. Content-addressed, so
 * it stays correct across margin/font-size/page-size changes — unlike a
 * hand-picked (x, y) pixel offset, which silently assumes today's geometry.
 */
export async function pointForText(page: Page, query: string, occurrence = 0): Promise<{ pageIndex: number; xPt: number; yPt: number }> {
  const point = await page.evaluate(
    ({ query, occurrence }) => window.__blankSheetPointForText(query, occurrence),
    { query, occurrence },
  );
  if (!point) throw new Error(`pointForText: no match for ${JSON.stringify(query)} (occurrence ${occurrence})`);
  return point;
}

/**
 * Clicks at the START of the `occurrence`-th match of `query` in the
 * document's text — the content-addressed counterpart of `clickAt`'s raw
 * pixel offsets, for the common case of "land the caret in/near this text"
 * rather than exercising exact click geometry (word/line hit-testing,
 * ligature sub-glyph width, etc. — those still want real coordinates).
 */
export async function clickAtText(
  page: Page,
  query: string,
  occurrence = 0,
  opts?: Parameters<Page["mouse"]["click"]>[2],
): Promise<void> {
  const { pageIndex, xPt, yPt } = await pointForText(page, query, occurrence);
  const { x, y } = await pointEntryToViewport(page, pageIndex, xPt, yPt);
  await page.mouse.click(x, y, opts);
  await waitForIdle(page);
}

/**
 * Page-local point at the center of table grid cell (row, col), via
 * `window.__blankSheetPointForCell` — reads the cell's real, current
 * `cellBounds` off the live layout instead of recomputing column widths by
 * hand, so it stays correct across page-size/margin changes and after
 * Add/Delete Column or column-boundary resizing (which a hardcoded
 * equal-width assumption would not survive).
 */
export async function pointForCell(page: Page, row: number, col: number, tableOccurrence = 0): Promise<{ pageIndex: number; xPt: number; yPt: number }> {
  const point = await page.evaluate(
    ({ row, col, tableOccurrence }) => window.__blankSheetPointForCell(row, col, tableOccurrence),
    { row, col, tableOccurrence },
  );
  if (!point) throw new Error(`pointForCell: no cell at (${row}, ${col}), table occurrence ${tableOccurrence}`);
  return point;
}

/** Page-local point at the BOTTOM edge of the `occurrence`-th image, via `window.__blankSheetPointForImage` — see gap-cursor.spec.ts's G15 for why: measuring real blank-space geometry around an image needs its actual on-screen bottom edge, not a value re-derived from its `heightPt` attr and an assumed margin. */
export async function pointForImage(page: Page, occurrence = 0): Promise<{ pageIndex: number; xPt: number; yPt: number }> {
  const point = await page.evaluate((occurrence) => window.__blankSheetPointForImage(occurrence), occurrence);
  if (!point) throw new Error(`pointForImage: no image at occurrence ${occurrence}`);
  return point;
}

/** Clicks the center of table grid cell (row, col) — see `pointForCell`. */
export async function clickCell(
  page: Page,
  row: number,
  col: number,
  opts?: Parameters<Page["mouse"]["click"]>[2],
): Promise<void> {
  const { pageIndex, xPt, yPt } = await pointForCell(page, row, col);
  const { x, y } = await pointEntryToViewport(page, pageIndex, xPt, yPt);
  await page.mouse.click(x, y, opts);
  await waitForIdle(page);
}
