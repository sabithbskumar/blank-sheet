import { Buffer as HBBuffer, shape as hbShape } from "harfbuzzjs";
import type { LoadedFont } from "./fonts.js";

export interface ShapedGlyph {
  glyphId: number;
  /** Index into the source text this glyph originated from. */
  cluster: number;
  xAdvance: number;
  yAdvance: number;
  xOffset: number;
  yOffset: number;
}

/** Shapes one run of text with a single font. Positions are in font design units. */
export function shapeText(loaded: LoadedFont, text: string): ShapedGlyph[] {
  const buffer = new HBBuffer();
  buffer.addText(text);
  buffer.guessSegmentProperties();
  hbShape(loaded.font, buffer);

  return buffer.getGlyphInfosAndPositions().map((g) => ({
    glyphId: g.codepoint,
    cluster: g.cluster,
    xAdvance: g.xAdvance ?? 0,
    yAdvance: g.yAdvance ?? 0,
    xOffset: g.xOffset ?? 0,
    yOffset: g.yOffset ?? 0,
  }));
}
