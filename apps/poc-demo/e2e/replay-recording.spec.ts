import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { gotoEditor, keyEntryToPlaywrightCombo, pointEntryToViewport, waitForIdle } from "./helpers.js";

/**
 * Faithful visual replay of a recorder dump (index.html's "Dump Last
 * Actions" button / editor/recorder.ts) against a live browser — the
 * companion to scripts/verify-recording.ts, which checks the same dump's
 * transaction steps are deterministic without a browser at all. This one
 * is for actually SEEING the bug happen again.
 *
 * Usage: RECORDING_FILE=/path/to/dump.json pnpm exec playwright test e2e/replay-recording.spec.ts
 *
 * Skipped (not failed) when RECORDING_FILE isn't set, so it's a harmless
 * no-op inside a normal full `pnpm test` run.
 */
const recordingFile = process.env["RECORDING_FILE"];
test.skip(!recordingFile, "set RECORDING_FILE=/path/to/dump.json to replay a recording");

test("replays a recorded session against a live browser", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  const dump = JSON.parse(fs.readFileSync(recordingFile!, "utf8"));
  if (dump.warning) console.warn(`Dump self-reported a warning: ${dump.warning}`);

  await gotoEditor(page);
  await page.evaluate(
    ({ doc, selection }) => window.__blankSheetLoadDebugState(doc, selection),
    { doc: dump.checkpointDoc, selection: dump.checkpointSelection },
  );
  await waitForIdle(page);

  let mouseDown = false;
  const releaseIfDown = async (): Promise<void> => {
    if (mouseDown) {
      await page.mouse.up();
      mouseDown = false;
    }
  };

  for (const entry of dump.entries as Array<Record<string, unknown> & { type: string }>) {
    switch (entry.type) {
      case "keydown": {
        await releaseIfDown();
        await page.keyboard.press(
          keyEntryToPlaywrightCombo({
            key: entry["key"] as string,
            ctrlKey: entry["ctrlKey"] as boolean,
            shiftKey: entry["shiftKey"] as boolean,
            metaKey: entry["metaKey"] as boolean,
            altKey: entry["altKey"] as boolean,
          }),
        );
        break;
      }
      case "text": {
        await releaseIfDown();
        const text = entry["text"] as string;
        if (entry["viaComposition"]) {
          await page.evaluate((t) => {
            const el = document.querySelector("textarea")!;
            el.dispatchEvent(new CompositionEvent("compositionend", { data: t }));
          }, text);
        } else {
          await page.keyboard.type(text);
        }
        break;
      }
      case "pointerdown": {
        await releaseIfDown();
        const { x, y } = await pointEntryToViewport(page, entry["pageIndex"] as number, entry["xPt"] as number, entry["yPt"] as number);
        const detail = entry["detail"] as number;
        if (detail >= 2) {
          await page.mouse.click(x, y, { clickCount: detail });
        } else {
          await page.mouse.move(x, y);
          await page.mouse.down();
          mouseDown = true;
        }
        break;
      }
      case "pointermove": {
        if (!mouseDown) break; // only recorded while a drag is active, but guard anyway
        const { x, y } = await pointEntryToViewport(page, entry["pageIndex"] as number, entry["xPt"] as number, entry["yPt"] as number);
        await page.mouse.move(x, y);
        break;
      }
      case "click": {
        await releaseIfDown();
        await page.locator(`#${entry["elementId"] as string}`).click();
        break;
      }
      case "select": {
        await releaseIfDown();
        await page.locator(`#${entry["elementId"] as string}`).selectOption(entry["value"] as string);
        break;
      }
      case "input": {
        await releaseIfDown();
        await page.locator(`#${entry["elementId"] as string}`).fill(entry["value"] as string);
        break;
      }
      // "transaction"/"docReset"/"focus" entries are context only — the
      // input entries above are what actually drive the replay.
      default:
        break;
    }
  }
  await releaseIfDown();
  await waitForIdle(page);

  expect(logs, "no page errors during replay").toHaveLength(0);

  // The actual point of this script: pause here for interactive local
  // inspection. Never hangs a CI run.
  if (!process.env["CI"]) await page.pause();
});
