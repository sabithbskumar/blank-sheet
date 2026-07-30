import type { PageDisplayList, RGBA } from "@blank-sheet/doc-core";
import { resolveGlyphOutline, type LoadedFont } from "@blank-sheet/doc-core";

function rgbaToCss(c: RGBA): string {
  return `rgba(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)}, ${c.a})`;
}

/** Paints one page's display list into a 2D context already scaled so 1 unit = 1pt. */
export function paintPageToContext(
  ctx: CanvasRenderingContext2D,
  page: PageDisplayList,
  fonts: Record<string, LoadedFont>,
): void {
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, page.size.width, page.size.height);

  for (const item of page.items) {
    if (item.type !== "glyphs") continue;
    const font = fonts[item.fontId];
    if (!font) continue;

    ctx.fillStyle = rgbaToCss(item.color);
    // One Path2D + one fill for the whole run, mirroring how the PDF
    // renderer batches subpaths into a single path-painting operator —
    // safe because separate glyph outlines never overlap under nonzero
    // winding, and it keeps both renderers' painting structure identical.
    const path = new Path2D();
    for (const glyph of item.glyphs) {
      for (const cmd of resolveGlyphOutline(font, item, glyph)) {
        switch (cmd.type) {
          case "M":
            path.moveTo(cmd.x, cmd.y);
            break;
          case "L":
            path.lineTo(cmd.x, cmd.y);
            break;
          case "Q":
            path.quadraticCurveTo(cmd.x1, cmd.y1, cmd.x, cmd.y);
            break;
          case "C":
            path.bezierCurveTo(cmd.x1, cmd.y1, cmd.x2, cmd.y2, cmd.x, cmd.y);
            break;
          case "Z":
            path.closePath();
            break;
        }
      }
    }
    ctx.fill(path);
  }
}

/** Creates a canvas sized for `page` at `pxPerPt` device pixels per point, and paints it. */
export function createPageCanvas(
  page: PageDisplayList,
  fonts: Record<string, LoadedFont>,
  pxPerPt: number,
): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(page.size.width * pxPerPt);
  canvas.height = Math.round(page.size.height * pxPerPt);

  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D context unavailable");
  ctx.scale(pxPerPt, pxPerPt);
  paintPageToContext(ctx, page, fonts);

  return canvas;
}
