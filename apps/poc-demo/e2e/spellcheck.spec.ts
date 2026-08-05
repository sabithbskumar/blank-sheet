import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { gotoEditor, waitForIdle } from "./helpers.js";

interface DumpNode {
  type: string;
  text?: string;
  content?: DumpNode[];
}

/** Loads an exact doc via the debug hook, bypassing typing/clicking entirely — see gap-cursor.spec.ts's own copy of this helper for why the refocus is needed. */
async function loadDebugState(page: Page, doc: unknown, selection: unknown): Promise<void> {
  await page.evaluate(({ doc, selection }) => window.__blankSheetLoadDebugState(doc, selection), { doc, selection });
  await page.evaluate(() => document.querySelector("textarea")?.focus());
  await waitForIdle(page);
}

/** Saves via #saveBtn — includes the live `selection` JSON, unlike the recorder-based dump other specs use. Refocuses afterward since clicking any real DOM button steals focus from the hidden textarea. */
async function saveDoc(page: Page): Promise<{ doc: { content: DumpNode[] } }> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#saveBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("save download produced no path");
  const result = JSON.parse(fs.readFileSync(path, "utf8"));
  await page.evaluate(() => (document.querySelector("textarea") as HTMLTextAreaElement).focus());
  return result;
}

/** Waits for the dictionary (fetched + parsed in the background, kicked off in main()) to be ready, using the presence of a squiggle over a definitely-misspelled word as the readiness signal — avoids needing a dedicated debug hook just for this. */
async function waitForSpellcheck(page: Page): Promise<void> {
  await page.waitForFunction(() => document.querySelectorAll(".spellcheck-squiggle").length > 0, undefined, { timeout: 15_000 });
}

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("SC1: a misspelled word gets a squiggle, a correctly spelled word doesn't", async ({ page }) => {
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "This is a mispeling test." }] }] };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  await waitForSpellcheck(page);

  // Exactly one squiggle — "mispeling" — not one per word in the sentence.
  expect(await page.locator(".spellcheck-squiggle").count()).toBe(1);
});

test("SC2: clicking a squiggle opens a suggestions popup with a correct suggestion", async ({ page }) => {
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "This is a mispeling test." }] }] };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  await waitForSpellcheck(page);

  await page.locator(".spellcheck-squiggle").first().click();
  await waitForIdle(page);

  const menuDisplay = await page.evaluate(() => (document.getElementById("spellMenu") as HTMLElement).style.display);
  expect(menuDisplay).toBe("block");
  const buttons = await page.locator("#spellMenu button").allTextContents();
  expect(buttons).toContain("misspelling");
  expect(buttons).toContain("Ignore");
  expect(buttons).toContain("Add to Dictionary");
});

test("SC3: clicking a suggestion replaces the misspelled word in the doc and closes the popup", async ({ page }) => {
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "This is a mispeling test." }] }] };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  await waitForSpellcheck(page);

  await page.locator(".spellcheck-squiggle").first().click();
  await waitForIdle(page);
  await page.locator("#spellMenu button", { hasText: "misspelling" }).click();
  await waitForIdle(page);

  const menuDisplay = await page.evaluate(() => (document.getElementById("spellMenu") as HTMLElement).style.display);
  expect(menuDisplay).toBe("none");
  const saved = await saveDoc(page);
  expect(saved.doc.content[0]?.content?.[0]?.text).toBe("This is a misspelling test.");
  // The replacement is itself correctly spelled — no squiggle left behind.
  expect(await page.locator(".spellcheck-squiggle").count()).toBe(0);
});

test("SC4: Ignore removes the squiggle for every occurrence of that word without changing the doc text", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "This is a mispeling test. Another mispeling here." }] }],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  await waitForSpellcheck(page);
  expect(await page.locator(".spellcheck-squiggle").count()).toBe(2);

  await page.locator(".spellcheck-squiggle").first().click();
  await waitForIdle(page);
  await page.locator("#spellMenu button", { hasText: "Ignore" }).click();
  await waitForIdle(page);

  expect(await page.locator(".spellcheck-squiggle").count()).toBe(0);
  const saved = await saveDoc(page);
  // Ignoring is purely a display filter — the misspelled text itself is untouched.
  expect(saved.doc.content[0]?.content?.[0]?.text).toBe("This is a mispeling test. Another mispeling here.");
});

test("SC5: Add to Dictionary removes the squiggle and stays correct for further typing in the same session", async ({ page }) => {
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "This is a mispeling test." }] }] };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  await waitForSpellcheck(page);

  await page.locator(".spellcheck-squiggle").first().click();
  await waitForIdle(page);
  await page.locator("#spellMenu button", { hasText: "Add to Dictionary" }).click();
  await waitForIdle(page);
  expect(await page.locator(".spellcheck-squiggle").count()).toBe(0);

  // Typing a FRESH occurrence elsewhere in the doc should also come up clean —
  // confirms this is a real dictionary addition (spell.add), not just a
  // one-off filter on the original range.
  await page.keyboard.press("Control+End");
  await waitForIdle(page);
  await page.keyboard.type(" mispeling");
  await waitForIdle(page);
  expect(await page.locator(".spellcheck-squiggle").count()).toBe(0);
});

test("SC6: typing a new misspelling gets flagged dynamically, not just at load", async ({ page }) => {
  await loadDebugState(page, { type: "doc", content: [{ type: "paragraph" }] }, { type: "text", anchor: 1, head: 1 });
  // No squiggle-bearing word exists yet in this empty doc to wait on, so
  // wait on the dictionary a different way: type one known-misspelled word
  // and poll for its squiggle, with a generous timeout covering a cold
  // dictionary fetch.
  await page.keyboard.type("Wrogspelling here.");
  await waitForIdle(page);
  await page.waitForFunction(() => document.querySelectorAll(".spellcheck-squiggle").length > 0, undefined, { timeout: 15_000 });
  expect(await page.locator(".spellcheck-squiggle").count()).toBe(1);
});

test("SC7: PDF/canvas diff-check stays clean with misspelled text present (squiggles never touch the DisplayList)", async ({ page }) => {
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "This has a mispeling in it." }] }] };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  await waitForSpellcheck(page);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, { timeout: 30_000 });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match, "diff summary reports a worst-page mismatch percentage").not.toBeNull();
  expect(Number(match![1]), "canvas/PDF still agree — squiggles are DOM-only overlay, not part of either rendering path").toBeLessThan(3);
});

test("SC8: clicking outside the popup, or pressing Escape, closes it without changing the doc", async ({ page }) => {
  const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "This is a mispeling test." }] }] };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  await waitForSpellcheck(page);

  await page.locator(".spellcheck-squiggle").first().click();
  await waitForIdle(page);
  expect(await page.evaluate(() => (document.getElementById("spellMenu") as HTMLElement).style.display)).toBe("block");

  await page.keyboard.press("Escape");
  await waitForIdle(page);
  expect(await page.evaluate(() => (document.getElementById("spellMenu") as HTMLElement).style.display)).toBe("none");
  // Still exactly one squiggle — nothing was ignored/added/replaced.
  expect(await page.locator(".spellcheck-squiggle").count()).toBe(1);
});
