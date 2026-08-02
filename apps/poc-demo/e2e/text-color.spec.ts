import { expect, test } from "@playwright/test";
import { getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

/** Each scenario gets its own fresh page, matching underline-strike.spec.ts's pattern. */
test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("TC1: setting color is a direct set (not a toggle), and combines with bold/underline", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("Colored");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "Colored".length; i++) await page.keyboard.press("Shift+ArrowRight");

  await expect(page.locator("#colorInput"), "default swatch is the body text color").toHaveValue("#1a1a1a");

  await page.locator("#colorInput").fill("#ff0000");
  await page.locator("#colorInput").dispatchEvent("change");
  await waitForIdle(page);
  await expect(page.locator("#colorInput"), "swatch reflects the newly set color").toHaveValue("#ff0000");

  await page.locator("#boldBtn").click();
  await page.locator("#underlineBtn").click();
  await waitForIdle(page);
  await expect(page.locator("#colorInput"), "color survives combining with bold/underline").toHaveValue("#ff0000");
  await expect(page.locator("#boldBtn")).toHaveClass(/active/);
  await expect(page.locator("#underlineBtn")).toHaveClass(/active/);

  // Setting again overrides in place — no "toggle back off" state, matching fontSize.
  await page.locator("#colorInput").fill("#0000ff");
  await page.locator("#colorInput").dispatchEvent("change");
  await waitForIdle(page);
  await expect(page.locator("#colorInput")).toHaveValue("#0000ff");
});

test("TC2: content is preserved and canvas/PDF still agree pixel-for-pixel with colored text", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await goToEmptyParagraph(page);
  await page.keyboard.type("Some colored text wraps across more than a single line of body copy for good measure");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "Some colored".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#colorInput").fill("#008000");
  await page.locator("#colorInput").dispatchEvent("change");
  await waitForIdle(page);

  const text = await getPdfText(page);
  expect(text).toContain("Some colored text");
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match, "diff summary reports a worst-page mismatch percentage").not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on the colored text, not just neither crashing").toBeLessThan(3);
});

test("TC3: applies to a list item's leading paragraph (schema mark shared with paragraph, no list-specific code)", async ({ page }) => {
  await goToEmptyParagraph(page);
  await page.keyboard.type("- Item");
  await waitForIdle(page);
  await expect(page.locator("#bulletListBtn"), "sanity check: really a bullet item").toHaveClass(/active/);

  await page.keyboard.press("Home");
  for (let i = 0; i < "Item".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#colorInput").fill("#ff00ff");
  await page.locator("#colorInput").dispatchEvent("change");
  await waitForIdle(page);
  await expect(page.locator("#colorInput"), "color applies inside a list item's own text").toHaveValue("#ff00ff");

  const text = await getPdfText(page);
  expect(text).toContain("Item");
});
