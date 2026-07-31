import { expect, test } from "@playwright/test";
import { clickAt, gotoEditor } from "./helpers.js";

/**
 * Covers the recorder mechanism itself (index.html's "Dump Last Actions" —
 * editor/recorder.ts) — the parts only testable via a live browser/DOM.
 * Correctness of what a dump actually replays to is covered separately by
 * scripts/verify-recording.ts (no browser, re-applies the recorded
 * transaction steps) and e2e/replay-recording.spec.ts (faithful visual
 * replay), neither of which run as part of the normal suite.
 */
test("dumping produces a well-formed recording after a mix of actions", async ({ page }) => {
  await gotoEditor(page);
  await clickAt(page, 0, 96, 110);
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("- RecorderTest");
  await page.keyboard.press("Enter");
  await page.keyboard.type("SecondItem");
  await page.keyboard.press("Control+b");
  await page.keyboard.type("Bold");
  await page.waitForTimeout(150);

  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#dumpActionsBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("dump download produced no path");
  const fs = await import("node:fs");
  const dump = JSON.parse(fs.readFileSync(path, "utf8"));

  expect(dump.version).toBe(1);
  expect(dump.warning, "no self-reported gap in a normal short session").toBeUndefined();
  expect(dump.checkpointDoc).toBeTruthy();
  expect(dump.finalDoc).toBeTruthy();
  expect(dump.entries.length, "at least the keydowns/text/transactions from the actions above").toBeGreaterThan(5);

  const types = new Set(dump.entries.map((e: { type: string }) => e.type));
  expect(types.has("transaction"), "every dispatched transaction is recorded").toBe(true);
  expect(types.has("text"), "typed text is recorded").toBe(true);
  expect(types.has("pointerdown"), "the initial click is recorded").toBe(true);

  // Toolbar buttons that don't mutate document state must never appear —
  // the data-recorder-skip blocklist (index.html) is the thing under test.
  const clickElementIds = dump.entries.filter((e: { type: string }) => e.type === "click").map((e: { elementId: string }) => e.elementId);
  expect(clickElementIds).not.toContain("dumpActionsBtn");
  expect(clickElementIds).not.toContain("exportBtn");
});

test("loading the stress-test doc mid-session force-refreshes the checkpoint (docReset)", async ({ page }) => {
  await gotoEditor(page);
  await clickAt(page, 0, 96, 110);
  await page.keyboard.press("Home");
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("BeforeReset");
  await page.waitForTimeout(100);

  await page.locator("#stressTestBtn").click();
  await page.waitForFunction(() => /^\d+ page\(s\)/.test(document.getElementById("result")?.textContent ?? ""), undefined, {
    timeout: 30_000,
  });
  await page.waitForTimeout(200);

  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#dumpActionsBtn").click()]);
  const path = await download.path();
  if (!path) throw new Error("dump download produced no path");
  const fs = await import("node:fs");
  const dump = JSON.parse(fs.readFileSync(path, "utf8"));

  expect(dump.warning, "no gap warning across a doc reset").toBeUndefined();
  // The reset itself is folded into the checkpoint (its seq becomes the
  // new checkpoint boundary), so checkpointDoc must already be the
  // stress-test doc, not the original short fixture — a large paragraph
  // count is a simple, robust way to tell them apart.
  expect((dump.checkpointDoc.content as unknown[]).length, "checkpoint reflects the post-reset document").toBeGreaterThan(50);
});
