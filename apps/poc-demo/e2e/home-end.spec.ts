import { expect, test } from "@playwright/test";
import { clickAt, clickAtText, dispatchClipboard, gotoEditor, loadStressTest } from "./helpers.js";

test("Home/End/Select-All navigate lines and the whole document correctly", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));
  await gotoEditor(page);
  await loadStressTest(page);

  await test.step("H1: Home/End from two different x positions select the identical line", async () => {
    await clickAt(page, 0, 250, 110); // mid-line x on the first visual line
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    const copyA = await dispatchClipboard(page, "copy");

    await clickAt(page, 0, 350, 110); // different x, presumably same line
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    const copyB = await dispatchClipboard(page, "copy");

    expect(copyA["text/plain"].length).toBeGreaterThan(0);
    expect(copyB["text/plain"]).toBe(copyA["text/plain"]);

    // From the End position, Shift+Home should select back to the exact same line start.
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+Home");
    const copyC = await dispatchClipboard(page, "copy");
    expect(copyC["text/plain"], "End then Shift+Home selects the same line text").toBe(copyA["text/plain"]);
  });

  await test.step("H2: soft-wrapped line — line-level Home differs from Ctrl+Home", async () => {
    // y offset one line below the first line (lineHeightPt=15pt * 96/72 CSS px/pt ~= 20px)
    await clickAt(page, 0, 250, 130);
    await page.keyboard.press("Shift+Home");
    const lineSelection = await dispatchClipboard(page, "copy");

    await clickAt(page, 0, 250, 130);
    await page.keyboard.press("Shift+Control+Home");
    const docSelection = await dispatchClipboard(page, "copy");

    expect(lineSelection["text/plain"].length).toBeGreaterThan(0);
    expect(docSelection["text/plain"].length, "Ctrl+Home selects strictly more than line-level Home").toBeGreaterThan(
      lineSelection["text/plain"].length,
    );
    expect(docSelection["text/plain"].endsWith(lineSelection["text/plain"])).toBe(true);
  });

  await test.step("H3: Ctrl+Home + Shift+Ctrl+End selects a large amount of text", async () => {
    await clickAtText(page, "This");
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Shift+Control+End");
    const wholeDoc = await dispatchClipboard(page, "copy");
    expect(wholeDoc["text/plain"].length).toBeGreaterThan(5000);
  });

  await test.step("H4: Ctrl+A selects the entire document", async () => {
    await page.keyboard.press("Control+a");
    const all = await dispatchClipboard(page, "copy");
    expect(all["text/plain"]).toContain("proof of concept");
    expect(all["text/plain"].length, "spans the whole stress-test doc").toBeGreaterThan(50_000);
  });

  await test.step("H5: Home/End on an empty paragraph is a harmless no-op", async () => {
    // Click at the very start of a paragraph and split there, so the FIRST
    // resulting paragraph is empty; then step back into it.
    await clickAtText(page, "This");
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter"); // paragraph before cursor is now empty
    await page.keyboard.press("ArrowLeft"); // step back into the empty paragraph
    await page.keyboard.press("Home");
    await page.keyboard.press("End");
    const noop = await dispatchClipboard(page, "copy"); // should be empty selection -> no copy
    expect(noop["text/plain"]).toBe("");
    expect(logs, "no page errors from empty-paragraph navigation").toHaveLength(0);
  });
});
