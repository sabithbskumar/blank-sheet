import {
  PDFDocument,
  rgb,
  pushGraphicsState,
  popGraphicsState,
  moveTo,
  lineTo,
  appendBezierCurve,
  closePath,
  fill,
  setFillingColor,
  type PDFOperator,
} from "@cantoo/pdf-lib";
import type { DisplayList } from "@blank-sheet/doc-core";
import { resolveGlyphOutline, type LoadedFont } from "@blank-sheet/doc-core";
import { throwIfAborted, yieldToBrowser, type Progress } from "./async.js";

/**
 * Degree-elevates a quadratic Bezier to the cubic form PDF path operators
 * require (there is no native quadratic operator in a PDF content stream).
 * Not exercised by the POC fixture (a CFF/cubic-outline font), but kept
 * correct and isolated so a TrueType font can be swapped in without
 * silently producing wrong geometry.
 */
function quadraticToCubic(
  x0: number,
  y0: number,
  cx: number,
  cy: number,
  x1: number,
  y1: number,
): { c1x: number; c1y: number; c2x: number; c2y: number } {
  return {
    c1x: x0 + (2 / 3) * (cx - x0),
    c1y: y0 + (2 / 3) * (cy - y0),
    c2x: x1 + (2 / 3) * (cx - x1),
    c2y: y1 + (2 / 3) * (cy - y1),
  };
}

export interface RenderToPdfOptions {
  onProgress?: (progress: Progress) => void;
  signal?: AbortSignal;
}

/**
 * Renders a DisplayList to PDF bytes by emitting the exact same glyph
 * outlines used for canvas as raw filled vector paths — deliberately
 * bypassing pdf-lib's drawText()/embedded-font text API, which performs
 * its own internal shaping and would reintroduce a second, independently
 * computed layout. The tradeoff: this PDF's text is not selectable or
 * searchable, which is fine for a POC whose only job is to prove the
 * shared layout engine produces matching geometry.
 *
 * Yields to the browser once per page (see async.ts) — building a page's
 * worth of PDF path operators is synchronous CPU work, and a large
 * document (hundreds of pages) run as one uninterrupted loop is exactly
 * what makes a tab look frozen, independent of total run time.
 */
export async function renderToPdf(
  displayList: DisplayList,
  fonts: Record<string, LoadedFont>,
  options?: RenderToPdfOptions,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const total = displayList.pages.length;

  for (const page of displayList.pages) {
    const pdfPage = pdfDoc.addPage([page.size.width, page.size.height]);
    const pageHeight = page.size.height;
    const flipY = (y: number): number => pageHeight - y;

    for (const item of page.items) {
      if (item.type !== "glyphs") continue;
      const font = fonts[item.fontId];
      if (!font) continue;

      const ops: PDFOperator[] = [
        pushGraphicsState(),
        setFillingColor(rgb(item.color.r, item.color.g, item.color.b)),
      ];

      for (const glyph of item.glyphs) {
        let curX = 0;
        let curY = 0;
        let startX = 0;
        let startY = 0;

        for (const cmd of resolveGlyphOutline(font, item, glyph)) {
          switch (cmd.type) {
            case "M": {
              const y = flipY(cmd.y);
              ops.push(moveTo(cmd.x, y));
              curX = cmd.x;
              curY = y;
              startX = curX;
              startY = curY;
              break;
            }
            case "L": {
              const y = flipY(cmd.y);
              ops.push(lineTo(cmd.x, y));
              curX = cmd.x;
              curY = y;
              break;
            }
            case "Q": {
              const cx = cmd.x1;
              const cy = flipY(cmd.y1);
              const ex = cmd.x;
              const ey = flipY(cmd.y);
              const c = quadraticToCubic(curX, curY, cx, cy, ex, ey);
              ops.push(appendBezierCurve(c.c1x, c.c1y, c.c2x, c.c2y, ex, ey));
              curX = ex;
              curY = ey;
              break;
            }
            case "C": {
              const c1x = cmd.x1;
              const c1y = flipY(cmd.y1);
              const c2x = cmd.x2;
              const c2y = flipY(cmd.y2);
              const ex = cmd.x;
              const ey = flipY(cmd.y);
              ops.push(appendBezierCurve(c1x, c1y, c2x, c2y, ex, ey));
              curX = ex;
              curY = ey;
              break;
            }
            case "Z":
              ops.push(closePath());
              curX = startX;
              curY = startY;
              break;
          }
        }
      }

      ops.push(fill(), popGraphicsState());
      pdfPage.pushOperators(...ops);
    }

    options?.onProgress?.({ done: page.pageIndex + 1, total });
    throwIfAborted(options?.signal);
    await yieldToBrowser();
  }

  return pdfDoc.save();
}
