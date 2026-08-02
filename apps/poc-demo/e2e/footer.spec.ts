import { expect, test } from "@playwright/test";
import { caretHeight, caretX, getPdfText, gotoEditor, waitForIdle } from "./helpers.js";

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

async function setFooterText(page: import("@playwright/test").Page, text: string): Promise<void> {
  await page.locator("#pageSettingsBtn").click();
  await page.locator("#footerTextInput").fill(text);
  await page.locator("#footerTextInput").press("Tab");
  await waitForIdle(page);
  await page.locator("#pageSettingsCloseBtn").click();
}

test("F1: footer template substitutes {page}/{pages} correctly on every page of a multi-page document", async ({ page }) => {
  // The default fixture doc lays out to a handful of pages on its own — no
  // need for the ~300-page stress-test doc just to exercise multi-page
  // footer text.
  const resultBefore = (await page.locator("#result").textContent()) ?? "";
  const totalPages = Number(/^(\d+) page/.exec(resultBefore)?.[1]);
  expect(totalPages, "sanity: the default fixture doc spans more than one page").toBeGreaterThan(1);

  await setFooterText(page, "Page {page} of {pages}");

  const text = await getPdfText(page);
  expect(text).toContain(`Page 1 of ${totalPages}`);
  expect(text).toContain(`Page ${totalPages} of ${totalPages}`);
});

test("F2: enabling a footer doesn't crash and doesn't reflow body text when the default margin already fits it", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  const before = await getPdfText(page);
  await setFooterText(page, "Confidential");
  const after = await getPdfText(page);

  expect(logs, "no crash from enabling a footer").toHaveLength(0);
  // Body content is unaffected (same default 72pt margin comfortably fits
  // the ~18pt footer reservation) — only the footer's own text is new.
  expect(after).toContain(before.split("\n")[0]);
  expect(after).toContain("Confidential");
});

test("F3: clicking in the footer's visual band still resolves the caret to real body content, not the footer", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await setFooterText(page, "Page {page} of {pages}");

  // A4 page height in CSS px is ~1122, taller than the default viewport, so
  // clickAt's block:"start" scroll can't bring the bottom into view —
  // scroll it to the bottom instead and click relative to that edge. The
  // footer sits in roughly the last 24px above the physical bottom edge;
  // clicking there must not throw or resolve into the synthetic footer
  // glyphs (hitTest.ts/caretGeometry.ts only ever look at type: "glyphs"
  // items, never "footer-glyphs").
  const wrapper = page.locator(".page-wrapper").nth(0);
  await wrapper.evaluate((el) => el.scrollIntoView({ block: "end" }));
  const box = await wrapper.boundingBox();
  if (!box) throw new Error("page-wrapper[0] has no bounding box");
  await page.mouse.click(box.x + 300, box.y + box.height - 12);
  await waitForIdle(page);

  expect(logs, "no crash clicking in the footer's visual band").toHaveLength(0);
  // A caret is shown somewhere sane (not necessarily exactly under the
  // click) rather than the click silently resolving to an invalid position.
  expect(await caretX(page)).not.toBeNull();
  expect(await caretHeight(page)).not.toBeNull();
});

test("F4: canvas and exported PDF agree on a document with a footer enabled", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await setFooterText(page, "Page {page} of {pages}");
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match, "diff summary reports a worst-page mismatch percentage").not.toBeNull();
  expect(Number(match![1]), "canvas/PDF agree on footer position and text, not just neither crashing").toBeLessThan(3);
});

test("F5: clearing the footer text removes the footer on the next render", async ({ page }) => {
  await setFooterText(page, "TemporaryFooter");
  const withFooter = await getPdfText(page);
  expect(withFooter).toContain("TemporaryFooter");

  await setFooterText(page, "");
  const withoutFooter = await getPdfText(page);
  expect(withoutFooter).not.toContain("TemporaryFooter");
});
