import type { EditorState, Transaction } from "prosemirror-state";

/** Ring buffer capacity — see the checkpoint-refresh comment below for why this bounds memory without needing a real circular-index structure. */
const CAPACITY = 2000;
/** Refresh the checkpoint once the gap since the last one reaches half capacity — see `push` for why this is gap-free regardless of burst size. */
const CHECKPOINT_GAP = CAPACITY / 2;

/**
 * Keys worth recording even without a modifier — the ones `input.ts`'s
 * keydown switch actually branches on. Plain unmodified character keys are
 * deliberately NOT recorded here: they fall through to `default: return` in
 * that switch (never call `preventDefault`), and their effect is fully
 * captured a moment later by the "text" entry the `input` listener
 * produces — recording both would be pure duplication with no replay value.
 */
const SPECIAL_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Backspace", "Delete", "Enter", "Tab", "Home", "End"]);

export type RecorderEntry =
  | { type: "keydown"; seq: number; t: number; key: string; ctrlKey: boolean; shiftKey: boolean; metaKey: boolean; altKey: boolean }
  | { type: "text"; seq: number; t: number; text: string; viaComposition: boolean }
  | { type: "pointerdown"; seq: number; t: number; pageIndex: number; xPt: number; yPt: number; detail: number }
  | { type: "pointermove"; seq: number; t: number; pageIndex: number; xPt: number; yPt: number }
  | { type: "click"; seq: number; t: number; elementId: string }
  | { type: "select"; seq: number; t: number; elementId: string; value: string }
  | { type: "input"; seq: number; t: number; elementId: string; value: string }
  | { type: "focus"; seq: number; t: number; targetDescription: string }
  | { type: "transaction"; seq: number; t: number; steps: unknown[]; selectionBefore: unknown; selectionAfter: unknown }
  | { type: "docReset"; seq: number; t: number; doc: unknown; selection: unknown };

export interface RecordingDump {
  version: 1;
  capturedAt: string;
  checkpointDoc: unknown;
  checkpointSelection: unknown;
  checkpointSeq: number;
  /** Buffered entries with seq > checkpointSeq — everything needed to replay forward from the checkpoint. */
  entries: RecorderEntry[];
  /** editorState.doc.toJSON(), captured fresh at dump time — the no-browser verify script's ground truth. */
  finalDoc: unknown;
  /** Set only if the seq-contiguity sanity check fails, instead of silently exporting a broken dump. */
  warning?: string;
}

interface Checkpoint {
  doc: unknown;
  selection: unknown;
  seq: number;
}

/**
 * Always-on debugging recorder: keeps the last `CAPACITY` user actions (both
 * the raw input that caused them and the resulting ProseMirror transactions)
 * in memory, so an intermittent bug can be captured after the fact via
 * `dump()` instead of requiring the bug to be predicted and manually
 * recorded in advance. See index.html's "Dump Last Actions" button.
 */
export class Recorder {
  private buffer: RecorderEntry[] = [];
  private seqCounter = 0;
  private checkpoint: Checkpoint | null = null;
  private getStateForCheckpoint: (() => EditorState) | null = null;
  private lastFocusDescription: string | null = null;

  /** Seeds the checkpoint from the real starting document and attaches the window-level capture listeners. Call once, at app startup. */
  init(getState: () => EditorState): void {
    this.getStateForCheckpoint = getState;
    const state = getState();
    this.checkpoint = { doc: state.doc.toJSON(), selection: state.selection.toJSON(), seq: 0 };
    this.attachGlobalListeners();
  }

  private nextSeq(): number {
    return ++this.seqCounter;
  }

  private push(entry: RecorderEntry): void {
    this.buffer.push(entry);
    if (this.buffer.length > CAPACITY) this.buffer.shift();
    // Checked on every push (not just transactions) so a burst of any entry
    // type — e.g. a long drag-select, which dispatches a transaction on
    // every mousemove tick — can't outrun the refresh. Firing at exactly
    // CAPACITY/2 leaves a permanent CAPACITY/2-entry margin before eviction
    // could ever reach something the checkpoint doesn't cover yet.
    if (this.checkpoint && entry.seq - this.checkpoint.seq >= CHECKPOINT_GAP) {
      this.refreshCheckpoint(entry.seq);
    }
  }

  private refreshCheckpoint(seq: number): void {
    if (!this.getStateForCheckpoint) return;
    const state = this.getStateForCheckpoint();
    this.checkpoint = { doc: state.doc.toJSON(), selection: state.selection.toJSON(), seq };
  }

  recordKeydown(e: { key: string; ctrlKey: boolean; shiftKey: boolean; metaKey: boolean; altKey: boolean }): void {
    if (!(e.ctrlKey || e.metaKey) && !SPECIAL_KEYS.has(e.key)) return;
    this.push({
      type: "keydown",
      seq: this.nextSeq(),
      t: Date.now(),
      key: e.key,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      metaKey: e.metaKey,
      altKey: e.altKey,
    });
  }

  recordText(text: string, viaComposition: boolean): void {
    this.push({ type: "text", seq: this.nextSeq(), t: Date.now(), text, viaComposition });
  }

  recordPointerDown(pageIndex: number, xPt: number, yPt: number, detail: number): void {
    this.push({ type: "pointerdown", seq: this.nextSeq(), t: Date.now(), pageIndex, xPt, yPt, detail });
  }

  recordPointerMove(pageIndex: number, xPt: number, yPt: number): void {
    this.push({ type: "pointermove", seq: this.nextSeq(), t: Date.now(), pageIndex, xPt, yPt });
  }

  recordClick(elementId: string): void {
    this.push({ type: "click", seq: this.nextSeq(), t: Date.now(), elementId });
  }

  /** Unlike a button click, a <select>'s value can't be replayed by clicking it in a browser-driven test (that just opens/closes the native dropdown) — e2e/replay-recording.spec.ts needs the actual chosen value, hence a distinct entry type from "click". */
  recordSelect(elementId: string, value: string): void {
    this.push({ type: "select", seq: this.nextSeq(), t: Date.now(), elementId, value });
  }

  /** Same reasoning as recordSelect, for <input> controls (e.g. the page-settings margin/footer-text fields) — the recorded value drives a Playwright .fill() on replay, not a click. */
  recordInput(elementId: string, value: string): void {
    this.push({ type: "input", seq: this.nextSeq(), t: Date.now(), elementId, value });
  }

  recordTransaction(tr: Transaction, selectionBefore: unknown, stateAfter: EditorState): void {
    this.push({
      type: "transaction",
      seq: this.nextSeq(),
      t: Date.now(),
      steps: tr.steps.map((s) => s.toJSON()),
      selectionBefore,
      selectionAfter: stateAfter.selection.toJSON(),
    });
  }

  /** Records a whole-document swap (e.g. loading the stress-test doc) and force-refreshes the checkpoint immediately — the prior checkpoint is invalid the instant the doc is replaced, it can't wait for the usual gap-based trigger. */
  recordDocReset(state: EditorState): void {
    const seq = this.nextSeq();
    this.push({ type: "docReset", seq, t: Date.now(), doc: state.doc.toJSON(), selection: state.selection.toJSON() });
    this.refreshCheckpoint(seq);
  }

  private describeFocus(el: Element | null): string {
    if (!el) return "null";
    return el.id ? `${el.tagName}#${el.id}` : el.tagName;
  }

  private recordFocusChange(): void {
    const description = this.describeFocus(document.activeElement);
    if (description === this.lastFocusDescription) return; // focusin+focusout fire as a pair per transition; skip the redundant duplicate
    this.lastFocusDescription = description;
    this.push({ type: "focus", seq: this.nextSeq(), t: Date.now(), targetDescription: description });
  }

  private attachGlobalListeners(): void {
    // window-level + capture phase, deliberately not scoped to the hidden
    // textarea: a bubble-phase or textarea-bound listener would record
    // NOTHING for the exact "keystrokes silently dropped because focus
    // quietly moved off the textarea" bug class already found once this
    // session (the mousedown/scroll-into-view focus race) — capture phase
    // fires before the event reaches any target, so it sees every keypress
    // regardless of what currently has focus.
    window.addEventListener("keydown", (e) => this.recordKeydown(e), { capture: true });
    // Both focusin AND focusout are needed, not just focusin: when an
    // element loses focus with nothing else to take it, activeElement
    // falls back to <body>, but body isn't a normal focus target, so only
    // focusout reliably fires for that transition.
    window.addEventListener("focusin", () => this.recordFocusChange(), { capture: true });
    window.addEventListener("focusout", () => this.recordFocusChange(), { capture: true });
  }

  dump(getState: () => EditorState): RecordingDump {
    const state = getState();
    const checkpoint = this.checkpoint ?? { doc: state.doc.toJSON(), selection: state.selection.toJSON(), seq: 0 };
    const entries = this.buffer.filter((e) => e.seq > checkpoint.seq);
    // Cheap contiguity sanity check — the gap-free refresh condition in
    // `push` should make a gap here unreachable, but surface it rather
    // than silently exporting a broken dump if that invariant ever breaks
    // (e.g. from a future change to the refresh condition).
    let warning: string | undefined;
    if (entries.length > 0 && entries[0]!.seq !== checkpoint.seq + 1) {
      warning = `checkpoint (seq ${checkpoint.seq}) is not immediately followed by its next entry (seq ${entries[0]!.seq}) — recording may have a gap`;
    }
    return {
      version: 1,
      capturedAt: new Date().toISOString(),
      checkpointDoc: checkpoint.doc,
      checkpointSelection: checkpoint.selection,
      checkpointSeq: checkpoint.seq,
      entries,
      finalDoc: state.doc.toJSON(),
      warning,
    };
  }
}

export const recorder = new Recorder();
