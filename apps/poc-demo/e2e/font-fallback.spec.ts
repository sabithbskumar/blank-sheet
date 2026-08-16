import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Ĳ/ĳ (the Latin capital/small ligature) — empirically confirmed (via
 * @pdf-lib/fontkit, see the plan) absent from every weight of both bundled
 * body fonts (Source Serif 4, PT Serif) and present in all 4 bundled Noto
 * Sans fallback weights. A real character a real document could contain
 * (Dutch orthography), not a synthetic probe.
 */
const FALLBACK_CHAR = "Ĳ";

/**
 * A Private Use Area codepoint PT Serif happens to define a glyph for
 * (icon-font-style usage, common in real PUA fonts) that's absent from
 * BOTH the default body font (Source Serif 4) AND the bundled Noto Sans
 * fallback — confirmed by scanning both cmaps with @pdf-lib/fontkit.
 * Exercises the SECOND fallback tier (a user-uploaded font), which only
 * ever gets tried once the first tier (Noto Sans) also fails, since Noto
 * Sans's own broad Latin/Cyrillic/Greek coverage makes it hard to find any
 * ordinary *letter* PT Serif has that Noto Sans doesn't.
 */
const CUSTOM_TIER_CHAR = "\uF401";
/** The already-bundled PT Serif file, reused as the "user's own font" upload fixture — no need to duplicate it under e2e/fixtures. */
const CUSTOM_UPLOAD_FONT = path.join(__dirname, "..", "public", "fonts", "PTSerif-Regular.ttf");

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("FF1: a character missing from the body font is rendered by the bundled Noto Sans fallback, not dropped as tofu", async ({ page }) => {
  await goToEmptyParagraph(page);
  // "Start"/"Word" deliberately avoid any "ft" letter pair — Source Serif 4
  // forms an "ft" ligature glyph, which used to have no usable PDF
  // ToUnicode entry (pdf-lib's default per-codepoint CMap only reaches
  // glyphs via an isolated codepoint lookup, never a contextual ligature).
  // That gap is now fixed (see PositionedGlyph.text/CLUSTER_CONTINUATION_TEXT
  // in doc-core and FF5 below) — kept avoiding it here anyway since this
  // test is specifically about fallback-font behavior, not ligatures.
  await page.keyboard.type(`Start${FALLBACK_CHAR}Word`);
  await waitForIdle(page);

  const fontId = await page.evaluate((q) => window.__blankSheetFontIdForText(q), FALLBACK_CHAR);
  expect(fontId, "the fallback character resolved to one of the bundled Noto Sans faces").toMatch(/^noto-sans-fallback-/);

  const bodyFontId = await page.evaluate(() => window.__blankSheetFontIdForText("Start"));
  expect(bodyFontId, "ordinary surrounding text is untouched, still the body font").not.toMatch(/^noto-sans-fallback-/);

  const text = await getPdfText(page);
  expect(text, "the fallback substitution doesn't corrupt document text, only glyph sourcing").toContain(`Start${FALLBACK_CHAR}Word`);
});

test("FF2: a bold run through the fallback font resolves to the fallback's own bold face, not regular", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type(FALLBACK_CHAR);
  await waitForIdle(page);
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#boldBtn").click();
  await waitForIdle(page);

  const fontId = await page.evaluate((q) => window.__blankSheetFontIdForText(q), FALLBACK_CHAR);
  expect(fontId).toBe("noto-sans-fallback-bold");
});

test("FF3: canvas and PDF still agree on a paragraph mixing ordinary and fallback-font glyphs", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.keyboard.type(`Mixed content with a fallback glyph right here: ${FALLBACK_CHAR}, then more ordinary text after it.`);
  await waitForIdle(page);
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match, "diff summary reports a worst-page mismatch percentage").not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on the fallback glyph's position too, not just neither crashing").toBeLessThan(3);
});

test("FF4: uploading a custom font adds a second fallback tier for glyphs even Noto Sans doesn't cover", async ({ page }) => {
  // Before upload: neither the body font nor the bundled Noto Sans tier
  // covers this PUA glyph, so it should still come through as SOME font's
  // own .notdef box rather than crashing — but definitely not yet the
  // custom tier, since nothing's been uploaded.
  await goToEmptyParagraph(page);
  await page.keyboard.type(CUSTOM_TIER_CHAR);
  await waitForIdle(page);
  const beforeFontId = await page.evaluate((q) => window.__blankSheetFontIdForText(q), CUSTOM_TIER_CHAR);
  expect(beforeFontId, "before upload, no font resolves this PUA glyph as a custom-tier font").not.toMatch(/^custom-fallback-/);

  const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#uploadFontBtn").click()]);
  await fileChooser.setFiles(CUSTOM_UPLOAD_FONT);
  await page.waitForFunction(() => /Loaded .* as a fallback font/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 15_000,
  });
  await waitForIdle(page);

  const afterFontId = await page.evaluate((q) => window.__blankSheetFontIdForText(q), CUSTOM_TIER_CHAR);
  expect(afterFontId, "after upload, the same character now resolves through the newly-loaded custom fallback tier").toMatch(
    /^custom-fallback-/,
  );
});

/**
 * Regression for a real user report: copying Malayalam text out of an
 * exported PDF produced wrong letters. Root cause traced to pdf-lib's
 * default PDF ToUnicode CMap (the reverse glyph-id -> text mapping a PDF
 * reader uses on copy) being built from an isolated, single-codepoint
 * `glyphForCodePoint` lookup per character — never reachable for a glyph
 * HarfBuzz's real shaping pass only produces contextually (a ligature, or
 * an Indic conjunct/reordered cluster). This app now builds its own
 * ToUnicode CMap from the exact glyph ids it painted (see
 * PositionedGlyph.text in doc-core's displaylist.ts and
 * installToUnicodeOverride in pdfRenderer.ts).
 *
 * A real Malayalam font isn't bundled in this repo, so this exercises the
 * identical code path (shapeParagraph's fallback-font tier, a multi-glyph
 * single-character-cluster ligature) with an already-bundled font instead:
 * Source Serif 4 shapes "ft" as one ligature glyph. Before the fix, that
 * glyph id had either no ToUnicode entry (pdf.js's own fallback then
 * treats the raw glyph id as if it were a Unicode code point, producing
 * garbage ASCII — confirmed directly: glyph ids 65/64 came back as literal
 * "A"/"@") or, if mapped to `""` for a cluster's continuation glyph, hit
 * the exact same bug (pdf.js's `toUnicode.get(charcode) || charcode`
 * treats `""` as falsy). No spaces are adjacent to the ligature word here
 * deliberately — a separate, real pdf.js text-extraction heuristic quirk
 * can still drop/insert whitespace next to a multi-character glyph
 * mapping; that's a distinct, unresolved limitation this test isn't
 * about.
 */
test("FF5: a font's own ligature glyph (one glyph, multiple source characters) round-trips exactly through PDF copy", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Startcraftword");
  await waitForIdle(page);
  const text = await getPdfText(page);
  expect(text).toContain("Startcraftword");
});
