import * as pdfjsLib from "pdfjs-dist";
// eslint-disable-next-line import/no-unresolved
import pdfjsWorkerUrl from "pdfjs-dist/build/pdf.worker.mjs?url";
import pixelmatch from "pixelmatch";
import type { DisplayList } from "@blank-sheet/doc-core";
import type { LoadedFont } from "@blank-sheet/doc-core";
import { createPageCanvas } from "./canvasRenderer.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorkerUrl;

// 144dpi (2x) for the diff — independent of on-screen DPR, so the
// comparison is reproducible regardless of what device this runs on.
const DIFF_PX_PER_PT = 2;

export interface PageDiffResult {
  pageIndex: number;
  width: number;
  height: number;
  mismatchedPixels: number;
  totalPixels: number;
  mismatchRatio: number;
  expectedCanvas: HTMLCanvasElement;
  actualCanvas: HTMLCanvasElement;
  diffCanvas: HTMLCanvasElement;
}

function get2dContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D context unavailable");
  return ctx;
}

/**
 * Rasterizes the exported PDF (via pdf.js) and pixel-compares each page
 * against a fresh, independently-rendered canvas of the same page from the
 * same DisplayList. Expect near-zero mismatch limited to antialiasing fuzz
 * at glyph edges — that is success, not a bug to chase to zero, since two
 * independent rasterizers never produce byte-identical pixels for the same
 * vector fill. This check is only meaningful as a *structural* agreement
 * check on geometry, which is what the shared layout engine promises.
 */
export async function diffAgainstPdf(
  displayList: DisplayList,
  fonts: Record<string, LoadedFont>,
  pdfBytes: Uint8Array,
): Promise<PageDiffResult[]> {
  const pdf = await pdfjsLib.getDocument({ data: pdfBytes }).promise;
  const results: PageDiffResult[] = [];

  for (let i = 0; i < displayList.pages.length; i++) {
    const page = displayList.pages[i];
    if (!page) continue;
    const expectedCanvas = createPageCanvas(page, fonts, DIFF_PX_PER_PT);

    const pdfPage = await pdf.getPage(i + 1);
    const viewport = pdfPage.getViewport({ scale: DIFF_PX_PER_PT });
    const actualCanvas = document.createElement("canvas");
    actualCanvas.width = Math.round(viewport.width);
    actualCanvas.height = Math.round(viewport.height);
    await pdfPage.render({ canvas: actualCanvas, viewport }).promise;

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

    results.push({
      pageIndex: i,
      width,
      height,
      mismatchedPixels,
      totalPixels: width * height,
      mismatchRatio: mismatchedPixels / (width * height),
      expectedCanvas,
      actualCanvas,
      diffCanvas,
    });
  }

  return results;
}
