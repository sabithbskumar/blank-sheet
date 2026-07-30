import { Blob, Face, Font } from "harfbuzzjs";

export type PathCommand =
  | { type: "M"; values: [number, number] }
  | { type: "L"; values: [number, number] }
  | { type: "Q"; values: [number, number, number, number] }
  | { type: "C"; values: [number, number, number, number, number, number] }
  | { type: "Z"; values: [] };

export interface LoadedFont {
  id: string;
  family: string;
  bytes: ArrayBuffer;
  face: Face;
  font: Font;
  unitsPerEm: number;
  ascender: number;
  descender: number;
  glyphPathCache: Map<number, PathCommand[]>;
}

export async function loadFont(id: string, family: string, url: string): Promise<LoadedFont> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch font ${url}: ${res.status}`);
  const bytes = await res.arrayBuffer();
  const blob = new Blob(bytes);
  const face = new Face(blob);
  const font = new Font(face);
  // Explicit scale = upem so all positions/extents come back in font design
  // units; we convert to points ourselves (fontSizePt / unitsPerEm) in one
  // place, rather than letting HarfBuzz pre-scale to a particular font size.
  font.setScale(face.upem, face.upem);
  const extents = font.hExtents();

  return {
    id,
    family,
    bytes,
    face,
    font,
    unitsPerEm: face.upem,
    ascender: extents.ascender,
    descender: extents.descender,
    glyphPathCache: new Map(),
  };
}

/** The four font files needed to render bold/italic marks for one font family. */
export interface FontSet {
  regular: LoadedFont;
  bold: LoadedFont;
  italic: LoadedFont;
  boldItalic: LoadedFont;
}

export function pickFont(fontSet: FontSet, bold: boolean, italic: boolean): LoadedFont {
  if (bold && italic) return fontSet.boldItalic;
  if (bold) return fontSet.bold;
  if (italic) return fontSet.italic;
  return fontSet.regular;
}

/** Glyph outline in font design units (y-up, baseline at 0), cached per glyph id. */
export function glyphPath(loaded: LoadedFont, glyphId: number): PathCommand[] {
  const cached = loaded.glyphPathCache.get(glyphId);
  if (cached) return cached;
  const commands = loaded.font.glyphToJson(glyphId) as PathCommand[];
  loaded.glyphPathCache.set(glyphId, commands);
  return commands;
}
