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
  concatTransformationMatrix,
  drawObject,
  type PDFOperator,
  type PDFName,
  type PDFRef,
} from "@cantoo/pdf-lib";
import type { DisplayList } from "@blank-sheet/doc-core";
import { glyphPath, type LoadedFont } from "@blank-sheet/doc-core";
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

interface GlyphFormContent {
  bytes: Uint8Array;
  /** [minX, minY, maxX, maxY] over every point the outline touches, including
   * Bezier control points — always a safe superset of the curve itself,
   * since a Bezier curve is contained in its control points' convex hull. */
  bbox: [number, number, number, number];
}

/**
 * Builds one glyph's outline as standalone Form XObject content: raw,
 * untransformed font-design-unit coordinates (font space is already y-up,
 * same as PDF page space, so no flip is needed here — the flip only ever
 * applied to the *origin* of an instance, not the shape itself) plus a
 * trailing fill. Position/scale for a specific occurrence is applied
 * entirely via the `cm` matrix at the call site, not baked in here — that's
 * what lets one XObject be shared across every occurrence of this glyph.
 * Returns null for glyphs with no path commands (e.g. space), so callers
 * can skip drawing them entirely instead of creating an empty XObject.
 */
function buildGlyphFormContent(font: LoadedFont, glyphId: number): GlyphFormContent | null {
  const commands = glyphPath(font, glyphId);
  if (commands.length === 0) return null;

  const ops: PDFOperator[] = [];
  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const track = (x: number, y: number): void => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  for (const cmd of commands) {
    switch (cmd.type) {
      case "M": {
        const [x, y] = cmd.values;
        ops.push(moveTo(x, y));
        curX = x;
        curY = y;
        startX = x;
        startY = y;
        track(x, y);
        break;
      }
      case "L": {
        const [x, y] = cmd.values;
        ops.push(lineTo(x, y));
        curX = x;
        curY = y;
        track(x, y);
        break;
      }
      case "Q": {
        const [cx, cy, x, y] = cmd.values;
        const c = quadraticToCubic(curX, curY, cx, cy, x, y);
        ops.push(appendBezierCurve(c.c1x, c.c1y, c.c2x, c.c2y, x, y));
        track(cx, cy);
        track(x, y);
        curX = x;
        curY = y;
        break;
      }
      case "C": {
        const [c1x, c1y, c2x, c2y, x, y] = cmd.values;
        ops.push(appendBezierCurve(c1x, c1y, c2x, c2y, x, y));
        track(c1x, c1y);
        track(c2x, c2y);
        track(x, y);
        curX = x;
        curY = y;
        break;
      }
      case "Z":
        ops.push(closePath());
        curX = startX;
        curY = startY;
        break;
    }
  }
  ops.push(fill());

  const text = ops.map((op) => op.toString()).join("\n");
  return { bytes: new TextEncoder().encode(text), bbox: [minX, minY, maxX, maxY] };
}

export interface RenderToPdfOptions {
  onProgress?: (progress: Progress) => void;
  signal?: AbortSignal;
}

/**
 * Renders a DisplayList to PDF bytes by emitting the exact same glyph
 * outlines used for canvas — deliberately bypassing pdf-lib's
 * drawText()/embedded-font text API, which performs its own internal
 * shaping and would reintroduce a second, independently computed layout.
 * The tradeoff: this PDF's text is not selectable or searchable, which is
 * fine for a POC whose only job is to prove the shared layout engine
 * produces matching geometry.
 *
 * Each distinct glyph (keyed by fontId+glyphId) is emitted once as a
 * shared PDF Form XObject; every occurrence just invokes it via `Do` with
 * a small per-instance `cm` transform, rather than repeating its full
 * outline path every time it appears. Without this, a page of ordinary
 * body text — which reuses the same few hundred glyphs constantly — turns
 * into one enormous content-stream object, and pdf-lib's save() step,
 * which only yields *between* objects, ends up blocking the tab for many
 * seconds serializing a single such object. This also shrinks output size
 * dramatically for anything beyond a trivial document.
 *
 * Yields to the browser once per page (see async.ts) while building pages
 * — building a page's worth of PDF operators is synchronous CPU work, and
 * a large document (hundreds of pages) run as one uninterrupted loop is
 * exactly what makes a tab look frozen, independent of total run time.
 */
export async function renderToPdf(
  displayList: DisplayList,
  fonts: Record<string, LoadedFont>,
  options?: RenderToPdfOptions,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const total = displayList.pages.length;

  // Document-wide: the shared underlying Form XObject stream for each
  // distinct glyph, built once no matter how many times it's used.
  const glyphXObjects = new Map<string, { ref: PDFRef; bbox: GlyphFormContent["bbox"] } | null>();

  for (const page of displayList.pages) {
    const pdfPage = pdfDoc.addPage([page.size.width, page.size.height]);
    const pageHeight = page.size.height;

    // Per page: the resource name a glyph's shared XObject was registered
    // under in *this* page's Resources dict (resource dicts are per-page,
    // so this can't be shared across pages the way the ref itself is).
    const pageXObjectNames = new Map<string, PDFName>();

    for (const item of page.items) {
      if (item.type !== "glyphs") continue;
      const font = fonts[item.fontId];
      if (!font) continue;

      const scale = item.fontSizePt / font.unitsPerEm;
      const ops: PDFOperator[] = [
        pushGraphicsState(),
        setFillingColor(rgb(item.color.r, item.color.g, item.color.b)),
      ];

      for (const glyph of item.glyphs) {
        const cacheKey = `${item.fontId}:${glyph.glyphId}`;

        let xObject = glyphXObjects.get(cacheKey);
        if (xObject === undefined) {
          const content = buildGlyphFormContent(font, glyph.glyphId);
          if (content) {
            const stream = pdfDoc.context.flateStream(content.bytes, {
              Type: "XObject",
              Subtype: "Form",
              FormType: 1,
              BBox: content.bbox,
            });
            xObject = { ref: pdfDoc.context.register(stream), bbox: content.bbox };
          } else {
            xObject = null; // no outline (e.g. space) — nothing to draw
          }
          glyphXObjects.set(cacheKey, xObject);
        }
        if (!xObject) continue;

        let name = pageXObjectNames.get(cacheKey);
        if (!name) {
          name = pdfPage.node.newXObject("Glyph", xObject.ref);
          pageXObjectNames.set(cacheKey, name);
        }

        // Each instance gets its own q/Q: `cm` concatenates with the
        // current matrix rather than replacing it, so without isolating
        // this per glyph, positions would compound across siblings.
        const e = item.originX + glyph.x;
        const f = pageHeight - (item.originY + glyph.y);
        ops.push(pushGraphicsState(), concatTransformationMatrix(scale, 0, 0, scale, e, f), drawObject(name), popGraphicsState());
      }

      ops.push(popGraphicsState());
      pdfPage.pushOperators(...ops);
    }

    options?.onProgress?.({ done: page.pageIndex + 1, total });
    throwIfAborted(options?.signal);
    await yieldToBrowser();
  }

  return pdfDoc.save();
}
