import type { TypographyStyle } from "./pageSettings.js";

// Page geometry (size/orientation/margin/footer) is now per-document, read
// from the doc node's own attrs via pageSettings.ts's buildPageStyle() —
// only the typography fields, which stay app-fixed, live here.
export const TYPOGRAPHY_STYLE: TypographyStyle = {
  fontSizePt: 11,
  lineHeightPt: 15,
  paragraphSpacingPt: 10,
  color: { r: 0.1, g: 0.1, b: 0.1, a: 1 },
};

export interface FontOption {
  id: string;
  family: string;
  /** Outline flavor — informs the reader which curve type is being exercised. */
  flavor: "CFF (cubic)" | "TrueType (quadratic)";
  urls: { regular: string; bold: string; italic: string; boldItalic: string };
}

export const FONT_OPTIONS: FontOption[] = [
  {
    id: "source-serif-4",
    family: "Source Serif 4",
    flavor: "CFF (cubic)",
    urls: {
      regular: "/fonts/SourceSerif4-Regular.otf",
      bold: "/fonts/SourceSerif4-Bold.otf",
      italic: "/fonts/SourceSerif4-Italic.otf",
      boldItalic: "/fonts/SourceSerif4-BoldItalic.otf",
    },
  },
  {
    id: "pt-serif",
    family: "PT Serif",
    flavor: "TrueType (quadratic)",
    urls: {
      regular: "/fonts/PTSerif-Regular.ttf",
      bold: "/fonts/PTSerif-Bold.ttf",
      italic: "/fonts/PTSerif-Italic.ttf",
      boldItalic: "/fonts/PTSerif-BoldItalic.ttf",
    },
  },
  {
    id: "noto-sans-malayalam",
    family: "Noto Sans Malayalam",
    flavor: "TrueType (quadratic)",
    urls: {
      regular: "/fonts/NotoSansMalayalam-Regular.ttf",
      bold: "/fonts/NotoSansMalayalam-Bold.ttf",
      // Noto Sans Malayalam ships no italic face (Malayalam has no
      // conventional italic form) — reusing regular/bold here means an
      // italic-marked run in this font renders upright rather than
      // crashing or silently falling back to a different family.
      italic: "/fonts/NotoSansMalayalam-Regular.ttf",
      boldItalic: "/fonts/NotoSansMalayalam-Bold.ttf",
    },
  },
];

export const PARAGRAPHS: string[] = [
  "This is a proof of concept for a canvas based document layout engine. Instead of relying on the browser DOM to lay out text, every paragraph in this fixture is shaped once with HarfBuzz, broken into lines using the Unicode line breaking algorithm, and then stacked into fixed size pages, exactly the way a page layout engine for a word processor would work.",
  "The central bet behind this whole approach is that the browser canvas and the exported PDF should never disagree about where a single glyph sits on the page. To make that guarantee structural rather than something we have to test for after the fact, both the canvas renderer and the PDF renderer read from one shared display list that the layout engine produces exactly once, and neither renderer is allowed to make an independent decision about position.",
  "Text shaping is handled by HarfBuzz compiled to WebAssembly, which turns each run of Unicode text into a sequence of positioned glyph identifiers using the font's own kerning and substitution tables. Those glyph identifiers are then used a second time, purely to fetch outline data from the very same font, so the shaping pass and the outline pass can never disagree about what a glyph index actually refers to.",
  "Line breaking follows the Unicode Line Breaking Algorithm described in Annex 14 of the Unicode standard, which produces a set of legal break opportunities in a paragraph of text without knowing anything about the available width. A simple greedy fill then walks the shaped glyphs, accumulating advance widths until the next glyph would overflow the content width, backs up to the last legal break, and starts a new line there.",
  "Pagination works the same way one level up: lines are stacked vertically inside the page margins, and whenever the next line would not fit inside the remaining content height, the current page is closed off and a new one is started. Because this all happens before any pixels are drawn, the page count and the position of every page break are already fully determined by the time either renderer runs.",
  "Both renderers consume the exact same glyph outlines, expressed as absolute path commands in points, computed by one shared helper function rather than being recomputed independently inside each renderer. The canvas renderer turns those path commands into a Path2D object and fills it. The PDF renderer turns the same path commands into raw PDF content stream operators and fills them the same way, without ever going through a PDF library's own internal text layout.",
  "That last point matters more than it might first appear. Most PDF libraries expose a convenient drawText function that accepts a plain string and quietly performs its own font shaping internally, using its own kerning tables, in order to turn that string into glyphs and positions. If this proof of concept used that convenience function, it would reintroduce exactly the problem it exists to eliminate, namely two independent and potentially divergent shaping passes feeding the same visual document.",
  "The font used for this fixture is a CFF flavored OpenType font, meaning its glyph outlines are already built from cubic Bezier curves. That matters because the PDF content stream path operators only support cubic curves natively, so a CFF font lets the very first version of this pipeline skip the quadratic to cubic curve elevation that a TrueType flavored font would otherwise require, isolating that conversion as a separate, easily testable step for later.",
  "None of this proves the architecture is finished. Editing, a blinking caret, text selection, bold and italic runs, multiple fonts, right to left text, and font fallback for scripts this font does not cover are all deliberately out of scope here. What this proof of concept is meant to establish is much narrower and much more foundational: that a single shared layout computation can drive two structurally different output targets and have them agree on geometry, which is the one assumption the rest of the project depends on.",
  "If the exported PDF page, rasterized back into an image and compared pixel by pixel against the canvas rendering of the same page, shows differences limited to ordinary antialiasing at the edges of glyphs, that is success. Two independent rasterizers will never produce byte identical pixels for the same filled curve, and chasing that would be chasing the wrong target. What the diff check below is actually looking for is the absence of any structural disagreement about where the shapes themselves are.",
];

// The base fixture lays out to ~2 pages; repeating it ~150x lands around
// 300 pages. Doesn't need to be exact — this exists purely to exercise
// export/diff responsiveness on a large document, not as a realistic
// document. A durable dev tool, not a one-off test script.
export function buildStressTestParagraphs(targetPages = 300, pagesPerBaseSet = 2): string[] {
  const repeatCount = Math.ceil(targetPages / pagesPerBaseSet);
  const out: string[] = [];
  for (let i = 0; i < repeatCount; i++) out.push(...PARAGRAPHS);
  return out;
}
