import * as pdfjsLib from "pdfjs-dist";
// eslint-disable-next-line import/no-unresolved
import pdfjsWorkerUrl from "pdfjs-dist/build/pdf.worker.mjs?url";
import pixelmatch from "pixelmatch";
import type { DisplayList, PageDisplayList } from "@blank-sheet/doc-core";
import type { LoadedFont } from "@blank-sheet/doc-core";
import { createPageCanvas } from "./canvasRenderer.js";
import { throwIfAborted, yieldToBrowser, type Progress } from "./async.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;

// 144dpi (2x) for the diff — independent of on-screen DPR, so the
// comparison is reproducible regardless of what device this runs on.
const DIFF_PX_PER_PT = 2;
const DEFAULT_MAX_DETAIL_PAGES = 12;

export interface PageDiffSummary {
  pageIndex: number;
  width: number;
  height: number;
  mismatchedPixels: number;
  totalPixels: number;
  mismatchRatio: number;
}

export interface PageDiffDetail extends PageDiffSummary {
  expectedCanvas: HTMLCanvasElement;
  actualCanvas: HTMLCanvasElement;
  diffCanvas: HTMLCanvasElement;
}

export interface DiffReport {
  summaries: PageDiffSummary[];
  /** Bitmap detail for only the worst `maxDetailPages` pages — see diffAgainstPdf's doc comment. */
  details: PageDiffDetail[];
}

export interface DiffOptions {
  onProgress?: (progress: Progress) => void;
  signal?: AbortSignal;
  maxDetailPages?: number;
}

function get2dContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D context unavailable");
  return ctx;
}

async function renderPdfPageToCanvas(
  pdf: pdfjsLib.PDFDocumentProxy,
  pageNumber: number,
): Promise<HTMLCanvasElement> {
  const pdfPage = await pdf.getPage(pageNumber);
  const viewport = pdfPage.getViewport({ scale: DIFF_PX_PER_PT });
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  await pdfPage.render({ canvas, viewport }).promise;
  return canvas;
}

async function comparePage(
  page: PageDisplayList,
  fonts: Record<string, LoadedFont>,
  actualCanvas: HTMLCanvasElement,
  keepCanvases: boolean,
): Promise<PageDiffDetail> {
  const expectedCanvas = await createPageCanvas(page, fonts, DIFF_PX_PER_PT);
  const width = Math.min(expectedCanvas.width, actualCanvas.width);
  const height = Math.min(expectedCanvas.height, actualCanvas.height);

  const expectedData = get2dContext(expectedCanvas).getImageData(0, 0, width, height);
  const actualData = get2dContext(actualCanvas).getImageData(0, 0, width, height);

  const diffCanvas = document.createElement("canvas");
  diffCanvas.width = width;
  diffCanvas.height = height;
  const diffCtx = get2dContext(diffCanvas);
  const diffImageData = diffCtx.createImageData(width, height);

  const mismatchedPixels = pixelmatch(
    expectedData.data,
    actualData.data,
    diffImageData.data,
    width,
    height,
    { threshold: 0.1 },
  );
  diffCtx.putImageData(diffImageData, 0, 0);

  return {
    pageIndex: page.pageIndex,
    width,
    height,
    mismatchedPixels,
    totalPixels: width * height,
    mismatchRatio: mismatchedPixels / (width * height),
    // Detail canvases are only meant to be retained by the caller when
    // `keepCanvases` — for the bulk pass we let them get garbage collected
    // immediately rather than holding hundreds of full-resolution bitmaps
    // in memory at once.
    expectedCanvas: keepCanvases ? expectedCanvas : document.createElement("canvas"),
    actualCanvas: keepCanvases ? actualCanvas : document.createElement("canvas"),
    diffCanvas: keepCanvases ? diffCanvas : document.createElement("canvas"),
  };
}

/**
 * Rasterizes the exported PDF (via pdf.js) and pixel-compares each page
 * against a fresh, independently-rendered canvas of the same page from the
 * same DisplayList. Expect near-zero mismatch limited to antialiasing fuzz
 * at glyph edges — that is success, not a bug to chase to zero, since two
 * independent rasterizers never produce byte-identical pixels for the same
 * vector fill. This check is only meaningful as a *structural* agreement
 * check on geometry, which is what the shared layout engine promises.
 *
 * Two passes to stay bounded on large documents: pass 1 computes a
 * lightweight numeric summary for every page without retaining any
 * canvases; pass 2 re-renders only the worst `maxDetailPages` pages (by
 * mismatch ratio) to produce inspectable bitmaps. Those worst pages get
 * rendered twice — an accepted tradeoff for a two-pass implementation
 * that's obviously bounded and correct, over a single-pass rolling-top-N
 * structure. Yields to the browser once per page in both passes (see
 * async.ts) so a large document doesn't block the tab.
 */
export async function diffAgainstPdf(
  displayList: DisplayList,
  fonts: Record<string, LoadedFont>,
  pdfBytes: Uint8Array,
  options?: DiffOptions,
): Promise<DiffReport> {
  const pdf = await pdfjsLib.getDocument({ data: pdfBytes }).promise;
  const total = displayList.pages.length;
  const maxDetailPages = options?.maxDetailPages ?? DEFAULT_MAX_DETAIL_PAGES;

  const summaries: PageDiffSummary[] = [];
  for (const page of displayList.pages) {
    const actualCanvas = await renderPdfPageToCanvas(pdf, page.pageIndex + 1);
    const detail = await comparePage(page, fonts, actualCanvas, false);
    summaries.push({
      pageIndex: detail.pageIndex,
      width: detail.width,
      height: detail.height,
      mismatchedPixels: detail.mismatchedPixels,
      totalPixels: detail.totalPixels,
      mismatchRatio: detail.mismatchRatio,
    });

    options?.onProgress?.({ done: page.pageIndex + 1, total });
    throwIfAborted(options?.signal);
    await yieldToBrowser();
  }

  const worstPageIndexes = [...summaries]
    .sort((a, b) => b.mismatchRatio - a.mismatchRatio)
    .slice(0, maxDetailPages)
    .map((s) => s.pageIndex)
    .sort((a, b) => a - b);

  const details: PageDiffDetail[] = [];
  for (const pageIndex of worstPageIndexes) {
    const page = displayList.pages[pageIndex];
    if (!page) continue;
    const actualCanvas = await renderPdfPageToCanvas(pdf, pageIndex + 1);
    details.push(await comparePage(page, fonts, actualCanvas, true));
    throwIfAborted(options?.signal);
    await yieldToBrowser();
  }

  return { summaries, details };
}
