import type { DisplayList, FooterGlyphRunItem, GlyphRunItem, LoadedFont, PageDisplayList } from "@blank-sheet/doc-core";
import { createPageCanvas } from "./canvasRenderer.js";
import { yieldToBrowser } from "./async.js";

// Stop a background paint batch after this long and yield before
// continuing — same "don't block the main thread" principle as the PDF
// export chunking (async.ts), applied to paint work instead of PDF
// serialization, and deliberately using the same setTimeout-based
// yieldToBrowser() rather than requestAnimationFrame: rAF callbacks don't
// reliably create their own task boundary (a burst of same-frame rAF
// callbacks can be measured by the browser as one long task even when each
// individual chunk stays under budget), which is exactly the mistake that
// made this fix look like it wasn't working during verification.
const CHUNK_BUDGET_MS = 8;

// Deliberately does NOT compare docPos/docPosStart/docPosEnd: those are
// absolute document positions, and inserting or deleting a single character
// anywhere shifts every trailing position by a constant amount, even when
// the actually-painted pixels (glyph ids, their x/y within the run, font,
// color) are pixel-for-pixel identical. canvasRenderer.ts's paint path
// never reads those position fields at all — they only matter to
// hit-testing/caret placement, which read straight from the fresh
// DisplayList regardless of whether a page's canvas gets repainted.
// Comparing them here would make almost every edit anywhere in the
// document mark almost every later page dirty, defeating the point.
function glyphFieldsEqual(a: GlyphRunItem | FooterGlyphRunItem, b: GlyphRunItem | FooterGlyphRunItem): boolean {
  if (
    a.fontId !== b.fontId ||
    a.fontSizePt !== b.fontSizePt ||
    a.originX !== b.originX ||
    a.originY !== b.originY ||
    a.color.r !== b.color.r ||
    a.color.g !== b.color.g ||
    a.color.b !== b.color.b ||
    a.color.a !== b.color.a ||
    a.underline !== b.underline ||
    a.strike !== b.strike ||
    a.glyphs.length !== b.glyphs.length
  ) {
    return false;
  }
  for (let i = 0; i < a.glyphs.length; i++) {
    const ga = a.glyphs[i]!;
    const gb = b.glyphs[i]!;
    if (ga.glyphId !== gb.glyphId || ga.x !== gb.x || ga.y !== gb.y || ga.advance !== gb.advance) {
      return false;
    }
  }
  return true;
}

/**
 * Full structural comparison, not a cheap-but-lossy fingerprint — deep
 * comparing a page's worth of glyph numbers costs on the order of a
 * millisecond, negligible next to the many-hundred-millisecond canvas
 * repaint it lets us skip, so there's no reason to accept any correctness
 * risk to save time here.
 */
function pagesEqual(a: PageDisplayList, b: PageDisplayList): boolean {
  if (a.items.length !== b.items.length) return false;
  for (let i = 0; i < a.items.length; i++) {
    const x = a.items[i]!;
    const y = b.items[i]!;
    if (x.type !== y.type) return false;
    if (x.type === "glyphs" && y.type === "glyphs" && !glyphFieldsEqual(x, y)) return false;
    if (x.type === "footer-glyphs" && y.type === "footer-glyphs" && !glyphFieldsEqual(x, y)) return false;
  }
  return true;
}

/**
 * Owns page-wrapper DOM lifecycle and progressive repainting.
 *
 * Repainting a page is cheap now (paragraph shape/line-break caching +
 * per-glyph Path2D caching), but "cheap per page" times "every page after
 * an Enter/line-wrap near the start of a long document" still adds up to a
 * real synchronous stall — Enter/wrap genuinely changes every downstream
 * page's content (pagination is a rigid top-to-bottom stack), so they're
 * correctly marked dirty; the fix is not doing all of that work
 * synchronously when the user can only ever be looking at 1-2 pages at a
 * time. Pages actually on screen (tracked via IntersectionObserver, not
 * manual scroll math) get repainted immediately; everything else keeps
 * showing its last-known content (still correct until the user scrolls
 * there) and drains in the background in small chunks, yielding to the
 * browser between them so it never blocks the main thread for more than
 * ~8ms at a stretch. A page
 * scrolling into view while still stale is promoted to an immediate paint
 * by the same observer callback, so scrolling ahead of the background
 * queue never shows stale content.
 */
export class PageScheduler {
  private readonly container: HTMLDivElement;
  private cssPxPerPt: number;
  private onScreenPxPerPt: number;
  private readonly observer: IntersectionObserver;

  private wrappers: HTMLDivElement[] = [];
  private previousDisplayList: DisplayList | null = null;
  private latestDisplayList: DisplayList | null = null;
  private latestFonts: Record<string, LoadedFont> | null = null;

  /** Page indices whose on-screen canvas doesn't yet reflect latestDisplayList. */
  private readonly stalePages = new Set<number>();
  private readonly intersecting = new Set<number>();

  private readonly deferredQueue: number[] = [];
  private draining = false;

  constructor(container: HTMLDivElement, cssPxPerPt: number, onScreenPxPerPt: number) {
    this.container = container;
    this.cssPxPerPt = cssPxPerPt;
    this.onScreenPxPerPt = onScreenPxPerPt;
    // A full viewport-height buffer above/below, so pages just outside view
    // are already painted by the time a normal scroll reaches them.
    this.observer = new IntersectionObserver((entries) => this.handleIntersections(entries), {
      rootMargin: "100% 0px",
    });
  }

  getWrappers(): HTMLDivElement[] {
    return this.wrappers;
  }

  /**
   * Zoom changed — re-sizes and repaints every already-existing page at the
   * new ratios (not just pages created from here on, which `render()`'s
   * constructor-argument-driven ratios would otherwise only affect for
   * brand-new wrappers). `pagesEqual` in `render()` only compares glyph
   * content, not pixel ratios, so without this a page whose content hasn't
   * changed would never get repainted at the new zoom level on the next
   * `render()` call — same on-screen/deferred-queue split as `render()`
   * itself, just triggered directly instead of by a content diff.
   */
  setPixelRatios(cssPxPerPt: number, onScreenPxPerPt: number): void {
    this.cssPxPerPt = cssPxPerPt;
    this.onScreenPxPerPt = onScreenPxPerPt;
    const displayList = this.latestDisplayList;
    const fonts = this.latestFonts;
    if (!displayList || !fonts) return;

    const toRepaintNow: PageDisplayList[] = [];
    const toRepaintLater: number[] = [];
    for (const page of displayList.pages) {
      if (!this.wrappers[page.pageIndex]) continue;
      if (this.intersecting.has(page.pageIndex)) {
        toRepaintNow.push(page);
      } else {
        this.stalePages.add(page.pageIndex);
        toRepaintLater.push(page.pageIndex);
      }
    }
    for (const page of toRepaintNow) void this.paintPage(page, fonts);
    this.scheduleDeferred(toRepaintLater);
  }

  private handleIntersections(entries: IntersectionObserverEntry[]): void {
    let promoted = false;
    for (const entry of entries) {
      const idx = Number((entry.target as HTMLElement).dataset["pageIndex"]);
      if (entry.isIntersecting) {
        this.intersecting.add(idx);
        if (this.stalePages.has(idx)) promoted = true;
      } else {
        this.intersecting.delete(idx);
      }
    }
    if (!promoted) return;
    const displayList = this.latestDisplayList;
    const fonts = this.latestFonts;
    if (!displayList || !fonts) return;
    for (const idx of this.intersecting) {
      if (!this.stalePages.has(idx)) continue;
      const page = displayList.pages[idx];
      if (page) void this.paintPage(page, fonts);
    }
  }

  private sizeCanvas(canvas: HTMLCanvasElement, page: PageDisplayList): void {
    canvas.classList.add("page");
    const cssWidth = page.size.width * this.cssPxPerPt;
    const cssHeight = page.size.height * this.cssPxPerPt;
    canvas.style.width = `${cssWidth}px`;
    canvas.style.height = `${cssHeight}px`;
  }

  /** A correctly-sized but unpainted placeholder for a page that didn't exist before (shows as blank/white via CSS until painted). */
  private createEmptyWrapper(page: PageDisplayList): HTMLDivElement {
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(page.size.width * this.onScreenPxPerPt);
    canvas.height = Math.round(page.size.height * this.onScreenPxPerPt);
    this.sizeCanvas(canvas, page);

    const wrapper = document.createElement("div");
    wrapper.className = "page-wrapper";
    wrapper.dataset["pageIndex"] = String(page.pageIndex);
    wrapper.style.width = canvas.style.width;
    wrapper.style.height = canvas.style.height;
    wrapper.appendChild(canvas);
    return wrapper;
  }

  // async only because createPageCanvas is: painting a page containing an
  // image needs createImageBitmap, the one inherently-async step in an
  // otherwise fully synchronous paint (see canvasRenderer.ts). Callers
  // deliberately don't await this (matching drainDeferred's own
  // `void this.drainDeferred()` fire-and-forget convention below) — the
  // scheduler's whole design already tolerates "briefly stale, then
  // correct," and a page with no image resolves synchronously-fast
  // regardless (the awaited microtask still yields, but there's no real
  // decode work behind it).
  private async paintPage(page: PageDisplayList, fonts: Record<string, LoadedFont>): Promise<void> {
    const wrapper = this.wrappers[page.pageIndex];
    if (!wrapper) return;
    const canvas = await createPageCanvas(page, fonts, this.onScreenPxPerPt);
    this.sizeCanvas(canvas, page);
    // The wrapper's own explicit size (set once at creation in
    // createEmptyWrapper) doesn't otherwise track a later ratio change —
    // without this, a zoom change would resize the canvas correctly but
    // leave the enclosing .page-wrapper (what hit-testing measures via
    // getBoundingClientRect) at its old size.
    wrapper.style.width = canvas.style.width;
    wrapper.style.height = canvas.style.height;
    // Swap only the canvas, not every child — a wrapper can also hold the
    // caret/selection overlay divs (editor/overlay.ts), which get appended
    // there whenever the editing surface currently sits on this page.
    // replaceChildren(canvas) would silently delete them if a repaint lands
    // here while they're present (e.g. scrollIntoView bringing an
    // off-screen, still-stale page into view mid-render triggers exactly
    // this via the IntersectionObserver below).
    const oldCanvas = wrapper.querySelector("canvas");
    if (oldCanvas) oldCanvas.replaceWith(canvas);
    else wrapper.appendChild(canvas);
    this.stalePages.delete(page.pageIndex);
  }

  private scheduleDeferred(pageIndices: number[]): void {
    if (pageIndices.length === 0) return;
    this.deferredQueue.push(...pageIndices);
    if (!this.draining) {
      this.draining = true;
      void this.drainDeferred();
    }
  }

  private async drainDeferred(): Promise<void> {
    while (this.deferredQueue.length > 0) {
      const displayList = this.latestDisplayList;
      const fonts = this.latestFonts;
      if (displayList && fonts) {
        const chunkStart = performance.now();
        while (this.deferredQueue.length > 0 && performance.now() - chunkStart < CHUNK_BUDGET_MS) {
          const idx = this.deferredQueue.shift()!;
          if (!this.stalePages.has(idx)) continue; // already painted (e.g. promoted via scroll)
          const page = displayList.pages[idx];
          if (page) void this.paintPage(page, fonts);
        }
      }
      if (this.deferredQueue.length > 0) await yieldToBrowser();
    }
    this.draining = false;
  }

  render(displayList: DisplayList, fonts: Record<string, LoadedFont>): HTMLDivElement[] {
    this.latestDisplayList = displayList;
    this.latestFonts = fonts;

    const prev = this.previousDisplayList;
    const newLen = displayList.pages.length;

    // Document shrank — drop trailing wrappers.
    for (let i = newLen; i < this.wrappers.length; i++) {
      const w = this.wrappers[i];
      if (w) {
        this.observer.unobserve(w);
        w.remove();
      }
      this.stalePages.delete(i);
      this.intersecting.delete(i);
    }
    this.wrappers.length = newLen;

    const toRepaintNow: PageDisplayList[] = [];
    const toRepaintLater: number[] = [];

    for (const page of displayList.pages) {
      const i = page.pageIndex;
      const prevPage = prev?.pages[i];
      let wrapper = this.wrappers[i];

      if (wrapper && prevPage && pagesEqual(prevPage, page) && !this.stalePages.has(i)) {
        continue; // fully up to date, nothing to do
      }

      if (!wrapper) {
        // Brand new page (document grew) — no prior content to show as a
        // placeholder, so it starts blank until its turn to paint.
        wrapper = this.createEmptyWrapper(page);
        this.container.appendChild(wrapper);
        this.wrappers[i] = wrapper;
        this.observer.observe(wrapper);
      }
      // Existing, changed pages keep their current (soon-to-be-stale)
      // canvas visible as a placeholder — still correct content until the
      // user scrolls there, just not yet repainted.

      if (this.intersecting.has(i)) {
        toRepaintNow.push(page);
      } else {
        this.stalePages.add(i);
        toRepaintLater.push(i);
      }
    }

    this.previousDisplayList = displayList;

    for (const page of toRepaintNow) void this.paintPage(page, fonts);
    this.scheduleDeferred(toRepaintLater);

    return this.wrappers;
  }
}
