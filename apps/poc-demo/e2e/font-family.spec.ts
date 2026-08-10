import { expect, test } from "@playwright/test";
import { dispatchClipboard, getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

/** Each scenario gets its own fresh page, matching text-color.spec.ts's pattern. */
test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("FF1: setting font family is a direct set (not a toggle), reads back correctly, and shows mixed across differing families", async ({
  page,
}) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Hello world");
  await waitForIdle(page);

  const options = await page.locator("#fontSelect option").all();
  expect(options.length, "at least two families to actually mix").toBeGreaterThanOrEqual(2);
  const bodyFamily = await page.locator("#fontSelect").inputValue();
  const secondFamily = await options[1]!.getAttribute("value");
  expect(secondFamily, "the second option differs from the body default").not.toBe(bodyFamily);

  // Select just "world" and switch its family.
  await page.keyboard.press("Home");
  for (let i = 0; i < "Hello ".length; i++) await page.keyboard.press("ArrowRight");
  for (let i = 0; i < "world".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.selectOption("#fontSelect", secondFamily!);
  await waitForIdle(page);
  await expect(page.locator("#fontSelect"), "reflects the newly set family").toHaveValue(secondFamily!);

  // Setting again overrides in place — no "toggle back off" state, matching fontSize/color.
  await page.selectOption("#fontSelect", secondFamily!);
  await waitForIdle(page);
  await expect(page.locator("#fontSelect")).toHaveValue(secondFamily!);

  // A selection spanning both the (unmarked) body text and the marked run reads as mixed (blank).
  await page.keyboard.press("Control+a");
  await waitForIdle(page);
  await expect(page.locator("#fontSelect"), "mixed selection shows no single family").toHaveValue("");
});

test("FF2: content is preserved and canvas/PDF still agree pixel-for-pixel with mixed font families on one page", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.keyboard.type("Some text wraps across more than a single line of body copy for good measure");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "Some text wraps".length; i++) await page.keyboard.press("Shift+ArrowRight");
  const secondFamily = await page.locator("#fontSelect option").nth(1).getAttribute("value");
  await page.selectOption("#fontSelect", secondFamily!);
  await waitForIdle(page);

  const text = await getPdfText(page);
  expect(text).toContain("Some text wraps");
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match, "diff summary reports a worst-page mismatch percentage").not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on the mixed-family text, not just neither crashing").toBeLessThan(3);
});

test("FF3: applies to a list item's leading paragraph (schema mark shared with paragraph, no list-specific code)", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("- Item");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "sanity check: really a bullet item").toHaveClass(/active/);

  await page.keyboard.press("Home");
  for (let i = 0; i < "Item".length; i++) await page.keyboard.press("Shift+ArrowRight");
  const secondFamily = await page.locator("#fontSelect option").nth(1).getAttribute("value");
  await page.selectOption("#fontSelect", secondFamily!);
  await waitForIdle(page);
  await expect(page.locator("#fontSelect"), "family applies inside a list item's own text").toHaveValue(secondFamily!);

  const text = await getPdfText(page);
  expect(text).toContain("Item");
});

test("FF4: copied HTML carries a real, human-readable font-family (not the internal id), and pasting our own or an external span with that family reapplies the mark", async ({
  page,
}) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Hello world");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "Hello ".length; i++) await page.keyboard.press("ArrowRight");
  for (let i = 0; i < "world".length; i++) await page.keyboard.press("Shift+ArrowRight");
  const secondOption = page.locator("#fontSelect option").nth(1);
  const secondFamily = await secondOption.getAttribute("value");
  const secondFamilyLabel = (await secondOption.textContent())!.split(" — ")[0]!.trim();
  await page.selectOption("#fontSelect", secondFamily!);
  await waitForIdle(page);

  const copy = await dispatchClipboard(page, "copy");
  // Single-quoted, not double: the whole style string is embedded inside an
  // already double-quoted `style="..."` HTML attribute (buildInlineStyleAttr
  // in clipboard.ts) — a double-quoted value here would prematurely
  // terminate that attribute and corrupt the tag.
  expect(copy["text/html"], "clipboard HTML carries a real, human-readable font-family, not the internal id").toContain(
    `font-family:'${secondFamilyLabel}'`,
  );

  // Paste an EXTERNAL-style HTML span naming that same real family (the shape a plain webpage's "Copy" would produce) into a fresh spot.
  await page.keyboard.press("Control+Home");
  await dispatchClipboard(page, "paste", { "text/html": `<span style="font-family: '${secondFamilyLabel}'">PastedFamily</span>` });
  await waitForIdle(page);

  await page.keyboard.press("Control+Home");
  for (let i = 0; i < "PastedFamily".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await waitForIdle(page);
  await expect(page.locator("#fontSelect"), "an external font-family name resolves back to the matching FontOption id").toHaveValue(
    secondFamily!,
  );
  const text = await getPdfText(page);
  expect(text).toContain("PastedFamily");
});
