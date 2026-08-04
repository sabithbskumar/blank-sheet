import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { clickAtText, getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("C1: allCaps/smallCaps toggle independently, are mutually exclusive with each other, and combine with bold/italic", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Styled");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "Styled".length; i++) await page.keyboard.press("Shift+ArrowRight");

  await expect(page.locator("#allCapsBtn"), "off by default").not.toHaveClass(/active/);
  await expect(page.locator("#smallCapsBtn"), "off by default").not.toHaveClass(/active/);

  await page.locator("#allCapsBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#allCapsBtn")).toHaveClass(/active/);

  // Unlike underline/strike (which combine freely), allCaps/smallCaps are
  // mutually exclusive — same convention as align, enforced by schema
  // `excludes` via ProseMirror's own addMark.
  await page.locator("#smallCapsBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#smallCapsBtn")).toHaveClass(/active/);
  await expect(page.locator("#allCapsBtn"), "allCaps cleared once smallCaps is applied").not.toHaveClass(/active/);

  await page.locator("#boldBtn").click();
  await page.locator("#italicBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#boldBtn"), "bold combines with smallCaps").toHaveClass(/active/);
  await expect(page.locator("#italicBtn"), "italic combines with smallCaps").toHaveClass(/active/);
  await expect(page.locator("#smallCapsBtn")).toHaveClass(/active/);

  await page.locator("#smallCapsBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#smallCapsBtn"), "clicking again turns it back off").not.toHaveClass(/active/);
  await expect(page.locator("#boldBtn"), "bold stays on, unaffected").toHaveClass(/active/);
});

test("C2: the underlying document text stays unchanged — only rendering (and PDF text extraction) shows the transform", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("hello world");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "hello world".length; i++) await page.keyboard.press("Shift+ArrowRight");

  await page.locator("#allCapsBtn").click();
  await waitForIdle(page);
  expect(await getPdfText(page)).toContain("HELLO WORLD");

  // Turning it back off restores the original-case rendering — proves the
  // stored text was "hello world" all along, never actually replaced.
  await page.locator("#allCapsBtn").click();
  await waitForIdle(page);
  expect(await getPdfText(page)).toContain("hello world");
});

test("C3: smallCaps renders uppercase forms with the originally-lowercase letters shrunk, not the same width as allCaps", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("MixedCase");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "MixedCase".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#smallCapsBtn").click();
  await waitForIdle(page);

  const smallCapsEnd = await page.evaluate(() => window.__blankSheetPointForPos(1 + 9));
  await page.locator("#smallCapsBtn").click(); // back to plain, for a same-position baseline
  await waitForIdle(page);
  const plainEnd = await page.evaluate(() => window.__blankSheetPointForPos(1 + 9));

  expect(smallCapsEnd?.xPt, "small caps must actually shape narrower/wider than plain, not render as a no-op").not.toBeCloseTo(plainEnd?.xPt ?? 0, 0);
});

test("C4: content is preserved and canvas/PDF still agree pixel-for-pixel with allCaps/smallCaps applied", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  // Two separate paragraphs (one allCaps, one smallCaps), each selected as a
  // whole line via Home/Shift+End — avoids counting exact character offsets
  // for a partial-range selection, which is fragile: an ArrowRight press
  // right after a Shift-extended selection only COLLAPSES it to the right
  // edge (no separate character move on that same press), so a loop meant
  // to "collapse then walk forward" needs one fewer iteration than the
  // collapsed text's own length, or it overshoots into whatever follows.
  await goToEmptyParagraph(page);
  await page.keyboard.type("AllCapsText wraps across more than a single line of body copy here for good measure");
  await page.keyboard.press("Enter");
  await page.keyboard.type("SmallCapsText wraps across more than a single line of body copy here for good measure");
  await waitForIdle(page);

  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await page.locator("#allCapsBtn").click();
  await waitForIdle(page);

  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+End");
  await page.locator("#smallCapsBtn").click();
  await waitForIdle(page);

  const text = await getPdfText(page);
  expect(text).toContain("ALLCAPSTEXT WRAPS ACROSS");
  expect(text).toContain("SMALLCAPSTEXT WRAPS ACROSS"); // smallCaps still uppercases in PDF text extraction, just at a smaller size
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, { timeout: 30_000 });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match).not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on the case-transformed and resized glyphs, not just neither crashing").toBeLessThan(3);
});

test("C5: applies to a list item's leading paragraph (schema mark shared with paragraph, no list-specific code)", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("- item");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "sanity check: really a bullet item").toHaveClass(/active/);

  await page.keyboard.press("Home");
  for (let i = 0; i < "item".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#allCapsBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#allCapsBtn"), "allCaps applies inside a list item's own text").toHaveClass(/active/);

  expect(await getPdfText(page)).toContain("ITEM");
});

test("C6: importing a .docx with smallCaps/allCaps runs preserves both as real marks", async ({ page }) => {
  const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#importDocxBtn").click()]);
  await fileChooser.setFiles(path.join(__dirname, "fixtures", "sample-caps.docx"));
  await waitForIdle(page);
  await page.waitForFunction(() => /^Imported/.test(document.getElementById("result")?.textContent ?? ""), undefined, { timeout: 15_000 });

  const text = await getPdfText(page, "|");
  expect(text).toContain("SMALL");
  expect(text).toContain("CAPS");
  expect(text).toContain("ALL CAPS TEXT");

  // Confirms these landed as real marks (toolbar reflects them), not just
  // visually-uppercased plain text.
  await clickAtText(page, "small caps text");
  for (let i = 0; i < "small caps text".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(page.locator("#smallCapsBtn"), "docx w:smallCaps run became a real smallCaps mark").toHaveClass(/active/);

  // occurrence 1, not 0: "small caps text" itself contains "all caps text"
  // as a literal substring ("sm" + "all caps text") — occurrence 0 would
  // match inside THAT run instead of the real standalone "all caps text"
  // run in the second paragraph.
  await clickAtText(page, "all caps text", 1);
  for (let i = 0; i < "all caps text".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(page.locator("#allCapsBtn"), "docx w:caps run became a real allCaps mark").toHaveClass(/active/);
});

test("C7: importing an .odt with smallCaps/allCaps runs preserves both as real marks", async ({ page }) => {
  const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#importOdtBtn").click()]);
  await fileChooser.setFiles(path.join(__dirname, "fixtures", "sample-caps.odt"));
  await waitForIdle(page);
  await page.waitForFunction(() => /^Imported/.test(document.getElementById("result")?.textContent ?? ""), undefined, { timeout: 15_000 });

  const text = await getPdfText(page, "|");
  expect(text).toContain("SMALL");
  expect(text).toContain("CAPS");
  expect(text).toContain("ALL CAPS TEXT");

  await clickAtText(page, "small caps text");
  for (let i = 0; i < "small caps text".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(page.locator("#smallCapsBtn"), "odt fo:font-variant=small-caps run became a real smallCaps mark").toHaveClass(/active/);

  // occurrence 1, not 0: "small caps text" itself contains "all caps text"
  // as a literal substring ("sm" + "all caps text") — occurrence 0 would
  // match inside THAT run instead of the real standalone "all caps text"
  // run in the second paragraph.
  await clickAtText(page, "all caps text", 1);
  for (let i = 0; i < "all caps text".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(page.locator("#allCapsBtn"), "odt fo:text-transform=uppercase run became a real allCaps mark").toHaveClass(/active/);
});
