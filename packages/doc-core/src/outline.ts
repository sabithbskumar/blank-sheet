import { glyphPath, type LoadedFont } from "./fonts.js";
import type { GlyphRunItem, PositionedGlyph } from "./displaylist.js";

// Shared by both the canvas and PDF renderers so neither one makes an
// independent decision about where a glyph outline's points land. Font
// outlines are y-up, baseline-relative, in font design units; the display
// list is y-down, page-local, in points. This is the one place that
// conversion happens.

export type AbsPathCommand =
  | { type: "M"; x: number; y: number }
  | { type: "L"; x: number; y: number }
  | { type: "Q"; x1: number; y1: number; x: number; y: number }
  | { type: "C"; x1: number; y1: number; x2: number; y2: number; x: number; y: number }
  | { type: "Z" };

export function resolveGlyphOutline(
  loaded: LoadedFont,
  run: GlyphRunItem,
  glyph: PositionedGlyph,
): AbsPathCommand[] {
  const scale = run.fontSizePt / loaded.unitsPerEm;
  const baseX = run.originX + glyph.x;
  const baseY = run.originY + glyph.y;
  const toAbs = (x: number, y: number): { x: number; y: number } => ({
    x: baseX + x * scale,
    y: baseY - y * scale, // font space is y-up; display list is y-down
  });

  const raw = glyphPath(loaded, glyph.glyphId);
  const out: AbsPathCommand[] = [];
  for (const cmd of raw) {
    switch (cmd.type) {
      case "M": {
        const p = toAbs(cmd.values[0], cmd.values[1]);
        out.push({ type: "M", x: p.x, y: p.y });
        break;
      }
      case "L": {
        const p = toAbs(cmd.values[0], cmd.values[1]);
        out.push({ type: "L", x: p.x, y: p.y });
        break;
      }
      case "Q": {
        const c = toAbs(cmd.values[0], cmd.values[1]);
        const p = toAbs(cmd.values[2], cmd.values[3]);
        out.push({ type: "Q", x1: c.x, y1: c.y, x: p.x, y: p.y });
        break;
      }
      case "C": {
        const c1 = toAbs(cmd.values[0], cmd.values[1]);
        const c2 = toAbs(cmd.values[2], cmd.values[3]);
        const p = toAbs(cmd.values[4], cmd.values[5]);
        out.push({ type: "C", x1: c1.x, y1: c1.y, x2: c2.x, y2: c2.y, x: p.x, y: p.y });
        break;
      }
      case "Z":
        out.push({ type: "Z" });
        break;
    }
  }
  return out;
}
