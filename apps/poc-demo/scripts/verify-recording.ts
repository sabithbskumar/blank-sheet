/**
 * No-browser companion to the "Dump Last Actions" recorder (editor/
 * recorder.ts): re-applies a dump's recorded transaction steps directly
 * against prosemirror-model/prosemirror-transform and checks the result
 * matches what was actually captured live (`finalDoc`). Catches "this
 * transaction produced something different than what really happened"
 * bugs — non-determinism, not visual/rendering bugs (see
 * e2e/replay-recording.spec.ts for a faithful visual repro instead).
 *
 * Usage: node scripts/verify-recording.ts <path-to-dump.json>
 *
 * Deliberately imports ONLY schema.ts from src/ — this repo's other src/
 * files use `.js`-suffixed relative imports (the project's convention for
 * .ts files), which Node's native TypeScript support strips types from but
 * does not rewrite, so they don't resolve without a build step. schema.ts
 * has no relative imports at all, so it's the one file this can safely
 * import directly. This also means the script needs Node >= 23.6 (zero-
 * flag native .ts execution) even though the repo's declared engines.node
 * is ">=20" — a real discrepancy specific to this one debugging script,
 * not a claim that the rest of the project needs a newer Node.
 */
import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { Node as PMNode } from "prosemirror-model";
import { Step } from "prosemirror-transform";
import { schema } from "../src/editor/schema.ts";
// Type-only — erased entirely by TypeScript, so this never actually needs
// to resolve at runtime under Node (unlike a value import, which would hit
// the same .js-extension resolution problem schema.ts avoids by having no
// relative imports at all; recorder.ts's only import is itself type-only).
import type { RecorderEntry, RecordingDump } from "../src/editor/recorder.ts";

function isTransactionEntry(entry: RecorderEntry): entry is Extract<RecorderEntry, { type: "transaction" }> {
  return entry.type === "transaction";
}

async function main(): Promise<void> {
  const path = process.argv[2];
  if (!path) {
    console.error("Usage: node scripts/verify-recording.ts <path-to-dump.json>");
    process.exit(2);
  }

  let dump: RecordingDump;
  try {
    dump = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    console.error(`Failed to read/parse ${path}:`, err instanceof Error ? err.message : err);
    process.exit(2);
    return;
  }

  if (dump.warning) {
    console.warn(`Dump self-reported a warning: ${dump.warning}`);
  }

  let doc = PMNode.fromJSON(schema, dump.checkpointDoc);
  let lastGoodSeq = -1;
  const transactionEntries = dump.entries.filter(isTransactionEntry);
  console.log(`Replaying ${transactionEntries.length} transaction(s) from checkpoint...`);

  for (const entry of transactionEntries) {
    for (let i = 0; i < entry.steps.length; i++) {
      const step = Step.fromJSON(schema, entry.steps[i]);
      const result = step.apply(doc);
      if (result.failed || !result.doc) {
        console.error(`FAILED at transaction seq ${entry.seq}, step ${i}: ${result.failed}`);
        console.error(`Last successfully-applied transaction seq: ${lastGoodSeq}`);
        process.exit(1);
        return;
      }
      doc = result.doc;
    }
    lastGoodSeq = entry.seq;
  }

  try {
    assert.deepStrictEqual(doc.toJSON(), dump.finalDoc);
  } catch (err) {
    console.error("MISMATCH: replayed document does not match the recorded finalDoc.");
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
    return;
  }

  console.log(`OK — replayed doc matches finalDoc exactly (${transactionEntries.length} transactions verified).`);
  process.exit(0);
}

main();
