import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { clickAtText, getPdfText, gotoEditor, waitForIdle } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/**
 * A real .odt produced by `soffice --headless --convert-to "odt:writer8"`
 * from the same small HTML fixture import-docx.spec.ts uses (h1 +
 * bold/italic run + a bullet list + a numbered list + a 2x2 table) — not
 * hand-crafted XML. Notably, this real file's headings come through as a
 * plain `text:p` whose paragraph style chain terminates at "Heading_20_1"
 * (no `text:h` element at all), which is exactly the case odtImport.ts's
 * `resolveHeadingLevel` style-chain walk exists to handle.
 */
const SAMPLE_ODT = path.join(__dirname, "fixtures", "sample.odt");
/**
 * A second real .odt (same `soffice --headless --convert-to "odt:writer8"`
 * generation, from an HTML fixture of a centered/right/justified paragraph
 * plus a centered heading) exercising odtImport.ts's `resolveAlign` — ODF
 * stores this as `fo:text-align` on `style:paragraph-properties` using the
 * writing-mode-relative "start"/"end"/"center"/"justify" vocabulary, a
 * different XML sub-element (and value set) from the run-formatting
 * `resolveStylePartial` covers in IO1.
 */
const SAMPLE_ALIGN_ODT = path.join(__dirname, "fixtures", "sample-align.odt");

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("IO1: Import ODT replaces the whole document, preserving heading/bold/list/table structure", async ({ page }) => {
  const before = await getPdfText(page);
  expect(before).toContain("This is a proof of concept");

  const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#importOdtBtn").click()]);
  await fileChooser.setFiles(SAMPLE_ODT);
  await waitForIdle(page);
  await page.waitForFunction(() => /^Imported/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 15_000,
  });

  const text = await getPdfText(page, "|");
  expect(text).not.toContain("This is a proof of concept");
  expect(text).toContain("Imported Heading");
  expect(text).toContain("bold");
  expect(text).toContain("First item");
  expect(text).toContain("Second item");
  expect(text).toContain("A1");
  expect(text).toContain("B2");
  // The bullet list renders a "•" marker and the numbered list renders "1."/"2." —
  // proof odtImport.ts's list-style ordered-vs-bullet detection (reading
  // text:list-level-style-number vs -bullet) actually distinguished the two,
  // not just that both lists' text landed.
  expect(text).toContain("•");
  expect(text).toContain("1.");
  expect(text).toContain("2.");

  await clickAtText(page, "Imported Heading");
  await expect(page.locator("#h1Btn"), "odt Heading 1 became a real heading node, not styled text").toHaveClass(/active/);

  // Same caret-vs-range gotcha as import-docx.spec.ts: isMarkActive on a bare
  // caret reads the mark of the character BEFORE it, so a caret placed at
  // the run's own start boundary would read the plain text preceding it.
  await clickAtText(page, "bold");
  for (let i = 0; i < "bold".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(page.locator("#boldBtn"), "odt bold run became a real strong mark").toHaveClass(/active/);
});

test("IO3: paragraph and heading alignment survive import", async ({ page }) => {
  const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#importOdtBtn").click()]);
  await fileChooser.setFiles(SAMPLE_ALIGN_ODT);
  await waitForIdle(page);
  await page.waitForFunction(() => /^Imported/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 15_000,
  });

  const cases: [string, string][] = [
    ["Centered text", "alignCenterBtn"],
    ["Right text", "alignRightBtn"],
    ["Justified text", "alignJustifyBtn"],
    ["Centered Heading", "alignCenterBtn"],
  ];
  for (const [text, btnId] of cases) {
    await clickAtText(page, text);
    await expect(page.locator(`#${btnId}`), `"${text}" resolved to #${btnId}`).toHaveClass(/active/);
  }
});

test("IO2: canvas and PDF rendering agree on the imported content", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#importOdtBtn").click()]);
  await fileChooser.setFiles(SAMPLE_ODT);
  await waitForIdle(page);
  await page.waitForFunction(() => /^Imported/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 15_000,
  });
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match).not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on the imported doc's glyph positions, not just neither crashing").toBeLessThan(3);
});
