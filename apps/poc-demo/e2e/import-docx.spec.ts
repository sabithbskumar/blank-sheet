import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { clickAtText, getPdfText, gotoEditor, waitForIdle } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/**
 * A real .docx produced by `soffice --headless --convert-to "docx:MS Word
 * 2007 XML"` from a small HTML fixture (h1 + bold/italic run + a bullet
 * list + a 2x2 table) — not hand-crafted XML, so this exercises mammoth
 * against Word's own OOXML shape rather than a shape we guessed at.
 */
const SAMPLE_DOCX = path.join(__dirname, "fixtures", "sample.docx");

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("ID1: Import DOCX replaces the whole document, preserving heading/bold/list/table structure", async ({ page }) => {
  // Prove replacement, not merge: the fixture's own boilerplate text must be
  // gone afterward.
  const before = await getPdfText(page);
  expect(before).toContain("This is a proof of concept");

  const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#importDocxBtn").click()]);
  await fileChooser.setFiles(SAMPLE_DOCX);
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

  // Content landed as real structure, not just visible text — the imported
  // heading activates H1, and clicking into the bold run activates Bold,
  // same assertions headings.spec.ts/text-color.spec.ts use for their own
  // mark-application checks.
  await clickAtText(page, "Imported Heading");
  await expect(page.locator("#h1Btn"), "docx Heading 1 became a real heading node, not styled text").toHaveClass(/active/);

  // isMarkActive on a bare caret reads the mark of whatever precedes it, so
  // a caret placed exactly at the run's own start boundary would still read
  // the plain text before it — select the whole word instead, which checks
  // the mark across a real range (state.ts's `rangeHasMark`).
  await clickAtText(page, "bold");
  for (let i = 0; i < "bold".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(page.locator("#boldBtn"), "docx bold run became a real strong mark").toHaveClass(/active/);
});

test("ID2: canvas and PDF rendering agree on the imported content", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#importDocxBtn").click()]);
  await fileChooser.setFiles(SAMPLE_DOCX);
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
