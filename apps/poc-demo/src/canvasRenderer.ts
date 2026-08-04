import type { FooterGlyphRunItem, GlyphRunItem, PageDisplayList, RGBA } from "@blank-sheet/doc-core";
import { glyphPath, type LoadedFont } from "@blank-sheet/doc-core";

type PaintableGlyphRun = GlyphRunItem | FooterGlyphRunItem;

function rgbaToCss(c: RGBA): string {
  return `rgba(${Math.round(c.r * 255)}, ${Math.round(c.g * 255)}, ${Math.round(c.b * 255)}, ${c.a})`;
}

// Each distinct glyph's shape, in local (unpositioned, unscaled) font-design
// units, cached once and reused for every occurrence anywhere in the
// document — never invalidated, since a glyph's shape is a pure function of
// (font, glyphId), unlike layout output which depends on style/width. This
// is the same pattern as the PDF renderer's Form XObject cache: without it,
// repainting a page rebuilds every glyph's moveTo/lineTo/bezierCurveTo/
// closePath calls from scratch on every occurrence, which was the dominant
// cost of the typing-freeze bug (closePath alone was 2.5s of a ~6s stall,
// profiled on a 198-page document).
const glyphShapeCache = new Map<string, Path2D>();

function getGlyphShape(font: LoadedFont, glyphId: number): Path2D {
  const key = `${font.id}:${glyphId}`;
  const cached = glyphShapeCache.get(key);
  if (cached) return cached;

  const path = new Path2D();
  for (const cmd of glyphPath(font, glyphId)) {
    switch (cmd.type) {
      case "M":
        path.moveTo(cmd.values[0], cmd.values[1]);
        break;
      case "L":
        path.lineTo(cmd.values[0], cmd.values[1]);
        break;
      case "Q":
        path.quadraticCurveTo(cmd.values[0], cmd.values[1], cmd.values[2], cmd.values[3]);
        break;
      case "C":
        path.bezierCurveTo(cmd.values[0], cmd.values[1], cmd.values[2], cmd.values[3], cmd.values[4], cmd.values[5]);
        break;
      case "Z":
        path.closePath();
        break;
    }
  }
  glyphShapeCache.set(key, path);
  return path;
}

/**
 * Composes one glyph occurrence's cached local shape into `runPath` at its
 * absolute position, via `addPath` + transform rather than replaying path
 * commands. `d` is negative (unlike the PDF renderer's equivalent
 * transform) because canvas/DisplayList space is y-down while font space is
 * y-up — the flip that used to happen per-point inside `resolveGlyphOutline`
 * is folded into this transform instead.
 */
function addGlyphToPath(runPath: Path2D, font: LoadedFont, run: PaintableGlyphRun, glyph: PaintableGlyphRun["glyphs"][number]): void {
  const scale = run.fontSizePt / font.unitsPerEm;
  const shape = getGlyphShape(font, glyph.glyphId);
  runPath.addPath(shape, {
    a: scale,
    b: 0,
    c: 0,
    d: -scale,
    e: run.originX + glyph.x,
    f: run.originY + glyph.y,
  });
}

// Fractions of fontSizePt, the standard-ish offsets word processors use in
// the absence of real font underline/strikethrough metrics (fonts.ts's
// LoadedFont doesn't expose the post table's underlinePosition/Thickness) —
// underlineY sits just below the baseline, strikeY roughly through
// lowercase x-height.
const UNDERLINE_OFFSET_RATIO = 0.12;
const STRIKE_OFFSET_RATIO = -0.3;
const DECORATION_THICKNESS_RATIO = 0.06;

/** Runs the length of one glyph run (first glyph's x to last glyph's x+advance) — 0 for an empty run. */
function runWidth(item: PaintableGlyphRun): number {
  const last = item.glyphs[item.glyphs.length - 1];
  if (!last) return 0;
  const first = item.glyphs[0]!;
  return last.x + last.advance - first.x;
}

/** Draws an underline and/or strikethrough line spanning one glyph run, if it has either. */
function paintDecorations(ctx: CanvasRenderingContext2D, item: PaintableGlyphRun): void {
  if (!item.underline && !item.strike) return;
  const width = runWidth(item);
  if (width <= 0) return;
  const startX = item.originX + item.glyphs[0]!.x;
  const thickness = item.fontSizePt * DECORATION_THICKNESS_RATIO;
  ctx.fillStyle = rgbaToCss(item.color);
  if (item.underline) {
    const y = item.originY + item.fontSizePt * UNDERLINE_OFFSET_RATIO;
    ctx.fillRect(startX, y - thickness / 2, width, thickness);
  }
  if (item.strike) {
    const y = item.originY + item.fontSizePt * STRIKE_OFFSET_RATIO;
    ctx.fillRect(startX, y - thickness / 2, width, thickness);
  }
}

// Decoded once per distinct image (keyed by ImageItem.cacheKey, since
// emitImage re-decodes a fresh Uint8Array on every render — see its own
// comment), reused across every occurrence and every repaint. This is the
// one item type whose paint isn't inherently synchronous (createImageBitmap
// is async), which is why paintPageToContext/createPageCanvas below are
// async too — every other item type still paints purely synchronously
// inside the same call.
const imageBitmapCache = new Map<string, ImageBitmap>();

async function getImageBitmap(item: { cacheKey: string; bytes: Uint8Array; mimeType: string }): Promise<ImageBitmap> {
  const cached = imageBitmapCache.get(item.cacheKey);
  if (cached) return cached;
  const bitmap = await createImageBitmap(new Blob([item.bytes as BlobPart], { type: item.mimeType }));
  imageBitmapCache.set(item.cacheKey, bitmap);
  return bitmap;
}

/** Paints one page's display list into a 2D context already scaled so 1 unit = 1pt. */
export async function paintPageToContext(
  ctx: CanvasRenderingContext2D,
  page: PageDisplayList,
  fonts: Record<string, LoadedFont>,
): Promise<void> {
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, page.size.width, page.size.height);

  for (const item of page.items) {
    if (item.type === "rect") {
      ctx.fillStyle = rgbaToCss(item.fill);
      ctx.fillRect(item.x, item.y, item.w, item.h);
      continue;
    }
    if (item.type === "image") {
      const bitmap = await getImageBitmap(item);
      ctx.drawImage(bitmap, item.x, item.y, item.w, item.h);
      continue;
    }
    const font = fonts[item.fontId];
    if (!font) continue;

    ctx.fillStyle = rgbaToCss(item.color);
    // One Path2D + one fill for the whole run, mirroring how the PDF
    // renderer batches subpaths into a single path-painting operator —
    // safe because separate glyph outlines never overlap under nonzero
    // winding, and it keeps both renderers' painting structure identical.
    const runPath = new Path2D();
    for (const glyph of item.glyphs) {
      // A tab's synthetic glyph carries a real position/advance for hit-testing
      // but paints nothing — its own shaped glyphId is meaningless.
      if (glyph.isTab) continue;
      addGlyphToPath(runPath, font, item, glyph);
    }
    ctx.fill(runPath);
    paintDecorations(ctx, item);
  }
}

/** Creates a canvas sized for `page` at `pxPerPt` device pixels per point, and paints it. */
export async function createPageCanvas(
  page: PageDisplayList,
  fonts: Record<string, LoadedFont>,
  pxPerPt: number,
): Promise<HTMLCanvasElement> {
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(page.size.width * pxPerPt);
  canvas.height = Math.round(page.size.height * pxPerPt);

  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D context unavailable");
  ctx.scale(pxPerPt, pxPerPt);
  await paintPageToContext(ctx, page, fonts);

  return canvas;
}
