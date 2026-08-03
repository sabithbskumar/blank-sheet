import { expect, test } from "@playwright/test";
import { clickAt, clickAtText, dispatchClipboard, getPdfText, goToEmptyParagraph, gotoEditor, waitForIdle } from "./helpers.js";

/**
 * All scenarios run as steps of ONE test, against one page, in order,
 * deliberately — later scenarios rely on text/paragraphs earlier scenarios
 * inserted (e.g. scenario G reuses scenario A's click spot specifically
 * because the doc has grown/reflowed by then). Splitting these into
 * independent `test()`s with isolated pages would silently invalidate that
 * coordinate reasoning.
 */
test("clipboard: copy/cut/paste round-trips bold/italic rich text", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") logs.push("[console.error] " + msg.text());
  });
  await gotoEditor(page);

  await test.step("A: bold/italic round-trip through copy -> paste", async () => {
    await clickAtText(page, "This");
    await dispatchClipboard(page, "paste", { "text/plain": "BOLDITAL" }); // cursor now right after "BOLDITAL"
    for (let i = 0; i < 8; i++) await page.keyboard.press("ArrowLeft"); // back to just before "BOLDITAL"
    for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight"); // select "BOLD"
    await page.keyboard.press("Control+b");
    await page.keyboard.press("ArrowRight"); // collapse to end of "BOLD"
    for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight"); // select "ITAL"
    await page.keyboard.press("Control+i");
    await page.keyboard.press("ArrowLeft"); // collapse to left edge of "ITAL" selection (P0+4)
    for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowLeft"); // move back 4 more to start of "BOLDITAL" (P0)
    for (let i = 0; i < 8; i++) await page.keyboard.press("Shift+ArrowRight"); // select all of "BOLDITAL"

    const copyResult = await dispatchClipboard(page, "copy");
    expect(copyResult["text/html"], "html output includes <strong> and <em>").toMatch(/<strong>/);
    expect(copyResult["text/html"]).toMatch(/<em>/);
    expect(copyResult["text/plain"]).toBe("BOLDITAL");

    // Content-addressed, not a hand-picked (x, y) — click into real,
    // not-yet-edited fixture text further into the paragraph, so it stays
    // valid regardless of how far scenario A's own edits above reflowed
    // the first few lines.
    await clickAtText(page, "Instead of relying");
    await dispatchClipboard(page, "paste", copyResult);
    await waitForIdle(page);

    const textAfterA = await getPdfText(page);
    expect(textAfterA, "pasted text appears in exported PDF").toContain(copyResult["text/plain"]);
  });

  await test.step("B: cut removes content and can be pasted back", async () => {
    await clickAtText(page, "every paragraph in this fixture");
    await page.keyboard.press("Home");
    for (let i = 0; i < 8; i++) await page.keyboard.press("Shift+ArrowRight");
    const beforeCutText = await getPdfText(page);
    const cutResult = await dispatchClipboard(page, "cut");
    const afterCutText = await getPdfText(page);
    expect(beforeCutText, "cut text was actually present before cutting").toContain(cutResult["text/plain"]);
    expect(afterCutText.length, "doc shrank after cut").toBeLessThan(beforeCutText.length);

    await dispatchClipboard(page, "paste", cutResult);
    const afterPasteBackText = await getPdfText(page);
    expect(afterPasteBackText, "cut content pastes back").toContain(cutResult["text/plain"]);
  });

  await test.step("C: multi-line plain text paste creates multiple paragraphs", async () => {
    await clickAtText(page, "shaped once with HarfBuzz");
    await page.keyboard.press("Home");
    const beforeC = await getPdfText(page);
    await dispatchClipboard(page, "paste", { "text/plain": "AlphaLineOne\nAlphaLineTwo\nAlphaLineThree" });
    const afterC = await getPdfText(page);
    expect(afterC).toContain("AlphaLineOne");
    expect(afterC).toContain("AlphaLineTwo");
    expect(afterC).toContain("AlphaLineThree");
    expect(afterC.length, "doc actually grew").toBeGreaterThan(beforeC.length);
  });

  await test.step("D: paste with active (non-collapsed) selection replaces it", async () => {
    await clickAtText(page, "broken into lines using the Unicode");
    await page.keyboard.press("Home");
    for (let i = 0; i < 6; i++) await page.keyboard.press("Shift+ArrowRight");
    const selectedBeforeD = await page.evaluate(() => (document.querySelector("textarea") as HTMLTextAreaElement).value);
    await dispatchClipboard(page, "paste", { "text/plain": "ZZREPLACEDZZ" });
    const afterD = await getPdfText(page);
    expect(afterD).toContain("ZZREPLACEDZZ");
    expect(selectedBeforeD.length, "had a real selection to replace").toBeGreaterThan(0);
    expect(afterD, "original selected text gone, not just appended").not.toContain(selectedBeforeD + "ZZREPLACEDZZ");
  });

  await test.step("E: multi-paragraph HTML paste into the middle of a paragraph", async () => {
    // Deliberately coordinate-based, not content-addressed: this wants
    // "whatever real fixture text now starts page 2" (content pushed there
    // by scenarios A-D's own edits growing page 1), not any particular
    // string — there's no single phrase to search for since which
    // paragraph lands here depends on how much A-D grew page 1.
    await clickAt(page, 1, 96, 110);
    await page.keyboard.press("Home");
    for (let i = 0; i < 4; i++) await page.keyboard.press("ArrowRight");
    const beforeE = await getPdfText(page);
    await dispatchClipboard(page, "paste", { "text/html": "<p>MIDPARAONE</p><p>MIDPARATWO</p>" });
    const afterE = await getPdfText(page);
    expect(afterE).toContain("MIDPARAONE");
    expect(afterE).toContain("MIDPARATWO");
    expect(afterE.length, "new paragraph break inserted").toBeGreaterThan(beforeE.length);
  });

  await test.step("F: messy external HTML degrades gracefully", async () => {
    await clickAt(page, 1, 96, 150);
    await page.keyboard.press("Home");
    const messyHtml = `<div>
      <script>window.__xss_triggered = true;</script>
      <style>.evil { color: red; }</style>
      <table><tr><td>TableCellText</td></tr></table>
      <a href="https://example.com">LinkText</a>
      <img src="https://example.com/x.png" alt="alt text ignored">
      <ul><li>ListItemText</li></ul>
    </div>`;
    await dispatchClipboard(page, "paste", { "text/html": messyHtml });
    await waitForIdle(page);
    const xssTriggered = await page.evaluate(() => (window as unknown as { __xss_triggered?: boolean }).__xss_triggered === true);
    const afterF = await getPdfText(page);
    expect(xssTriggered, "script never executed").toBe(false);
    expect(afterF).toContain("TableCellText");
    expect(afterF).toContain("LinkText");
    expect(afterF).toContain("ListItemText");
    expect(afterF, "script/style source not leaked as text").not.toContain("__xss_triggered");
    expect(afterF).not.toContain("color: red");
    expect(logs.filter((l) => l.includes("pageerror")), "no page errors from messy paste").toHaveLength(0);
  });

  await test.step("G: literal <, >, & round-trip via copy/paste", async () => {
    // Reuse the click spot already proven reliable in scenario A — the
    // "BOLDITAL" it typed at the very start of the doc — by content instead
    // of a coordinate, so it stays correct regardless of how far the doc
    // has grown/reflowed from prior scenarios.
    await clickAtText(page, "BOLDITAL");
    const literalText = "XY a < b && c > d YX";
    await dispatchClipboard(page, "paste", { "text/plain": literalText }); // cursor now right after literalText
    for (let i = 0; i < literalText.length; i++) await page.keyboard.press("ArrowLeft");
    for (let i = 0; i < literalText.length; i++) await page.keyboard.press("Shift+ArrowRight");
    const gCopy = await dispatchClipboard(page, "copy");
    expect(gCopy["text/html"]).toContain("&lt;");
    expect(gCopy["text/html"]).toContain("&amp;&amp;");
    expect(gCopy["text/html"]).toContain("&gt;");

    await page.keyboard.press("ArrowRight"); // collapse selection to its end (no shift) before pasting
    await dispatchClipboard(page, "paste", gCopy);
    const afterG = await getPdfText(page);
    const occurrences = (afterG.match(/XY a < b && c > d YX/g) || []).length;
    expect(occurrences, "round-tripped text present at least twice, uncorrupted").toBeGreaterThanOrEqual(2);
  });

  await test.step("H: pasting twice in a row inserts sequentially, not on top of the same spot (regression)", async () => {
    // Regression test for a real bug: the paste handler used the raw
    // Transform-level `tr.replace(from, to, slice)`, which only does
    // generic position-mapping for the old selection — for a replace, that
    // leaves the NEWLY PASTED content selected instead of collapsing the
    // caret after it (confirmed against prosemirror-state's own source:
    // Selection.prototype.replace, which the correct `replaceSelection`
    // API calls internally, exists specifically to "put the new selection
    // at the position after the inserted content"; raw Transform.replace
    // doesn't know about that). Symptom: every subsequent paste just
    // re-replaced the freshly-pasted selection with itself, appearing to
    // do nothing.
    await clickAtText(page, "XY a < b");
    for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowRight"); // any real selection to paste over
    await dispatchClipboard(page, "paste", { "text/plain": "AAA" });
    await dispatchClipboard(page, "paste", { "text/plain": "BBB" });
    const afterH = await getPdfText(page);
    expect(afterH, "second paste inserted after the first, not replacing it again").toContain("AAABBB");
  });
});

test("clipboard: pasting an external <h2> keeps its heading level (regression)", async ({ page }) => {
  // walkHtml had no heading handling at all — an external <h1>-<h6> (e.g.
  // copied from a web page) was silently flattened into a plain paragraph,
  // losing the heading entirely.
  await gotoEditor(page);
  await clickAtText(page, "This");
  await page.keyboard.press("Home");
  await dispatchClipboard(page, "paste", { "text/html": "<h2>PastedHeading</h2><p>PastedBody</p>" });
  await waitForIdle(page);

  await page.keyboard.press("Control+Home");
  await waitForIdle(page);
  await expect(page.locator("#h2Btn"), "pasted <h2> is a real heading, not a flattened paragraph").toHaveClass(/active/);
  const text = await getPdfText(page);
  expect(text).toContain("PastedHeading");
  expect(text).toContain("PastedBody");
});

test("clipboard: pasting external HTML with a px font-size keeps its size, converted to pt (regression)", async ({ page }) => {
  // parseFontSizePt only recognized "font-size:Npt" — the shape our own
  // serializer emits — but an ordinary web page's "Copy" almost always
  // carries computed styles in px instead, which silently lost size
  // entirely on paste.
  await gotoEditor(page);
  await clickAtText(page, "This");
  await page.keyboard.press("Home");
  await dispatchClipboard(page, "paste", { "text/html": '<span style="font-size:24px">PxSizedText</span>' });
  await waitForIdle(page);

  await page.keyboard.press("Control+Home");
  // Select only the pasted run, not the whole (now-merged) line — it sits
  // inline at the very start of the target paragraph, ahead of that
  // paragraph's own differently-sized text.
  for (let i = 0; i < "PxSizedText".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await waitForIdle(page);
  // 24px / (4/3 px-per-pt) = 18pt.
  await expect(page.locator("#fontSizeSelect")).toHaveValue("18");
  const text = await getPdfText(page);
  expect(text).toContain("PxSizedText");
});

test("clipboard: underline/strike round-trip through copy -> paste, and external <u>/<s> parse to the same marks (regression)", async ({ page }) => {
  await gotoEditor(page);
  await goToEmptyParagraph(page);
  await page.keyboard.type("UnderStrike");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "Under".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Control+u");
  await page.keyboard.press("ArrowRight");
  for (let i = 0; i < "Strike".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#strikeBtn").click();
  await waitForIdle(page);

  await page.keyboard.press("Home");
  for (let i = 0; i < "UnderStrike".length; i++) await page.keyboard.press("Shift+ArrowRight");
  const copyResult = await dispatchClipboard(page, "copy");
  expect(copyResult["text/html"], "html output includes <u> and <s>").toMatch(/<u>/);
  expect(copyResult["text/html"]).toMatch(/<s>/);
  expect(copyResult["text/plain"]).toBe("UnderStrike");

  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await dispatchClipboard(page, "paste", copyResult);
  await waitForIdle(page);
  const text = await getPdfText(page);
  expect(text.match(/UnderStrike/g)?.length, "both the original and the pasted copy appear").toBe(2);

  // External HTML with <u>/<s> tags (e.g. copied from a web page, which
  // never emits our own <span style="font-size:...pt"> shape) should parse
  // to the same marks our own serializer round-trips.
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await dispatchClipboard(page, "paste", { "text/html": "<u>PastedUnderline</u>" });
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "PastedUnderline".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(page.locator("#underlineBtn"), "external <u> parses to the underline mark").toHaveClass(/active/);
});

test("clipboard: text color round-trips through copy -> paste, and external rgb()/hex styles parse to the same mark (regression)", async ({ page }) => {
  await gotoEditor(page);
  await goToEmptyParagraph(page);
  await page.keyboard.type("RedText");
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "RedText".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await page.locator("#colorInput").fill("#ff0000");
  await page.locator("#colorInput").dispatchEvent("change");
  await waitForIdle(page);

  await page.keyboard.press("Home");
  for (let i = 0; i < "RedText".length; i++) await page.keyboard.press("Shift+ArrowRight");
  const copyResult = await dispatchClipboard(page, "copy");
  expect(copyResult["text/html"], "html output includes the color style").toMatch(/color:#ff0000/);
  expect(copyResult["text/plain"]).toBe("RedText");

  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await dispatchClipboard(page, "paste", copyResult);
  await waitForIdle(page);
  const text = await getPdfText(page);
  expect(text.match(/RedText/g)?.length, "both the original and the pasted copy appear").toBe(2);

  // External HTML using rgb() (what a plain webpage's computed-style "Copy"
  // actually produces, never our own hex shape) should parse to the same
  // color mark our own serializer round-trips.
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await dispatchClipboard(page, "paste", { "text/html": '<span style="color: rgb(0, 128, 0)">PastedGreen</span>' });
  await waitForIdle(page);
  await page.keyboard.press("Home");
  for (let i = 0; i < "PastedGreen".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(page.locator("#colorInput"), "external rgb() style parses to the color mark").toHaveValue("#008000");
});
