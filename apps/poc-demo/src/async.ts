export interface Progress {
  done: number;
  total: number;
}

/**
 * Yields to the browser's event loop. Deliberately a macrotask boundary
 * (`setTimeout`), not just any `await` — awaiting a promise that resolves
 * via microtasks does not hand control back to the paint/input event loop,
 * since the microtask queue fully drains first. Used to break up long,
 * page-by-page loops (PDF export, diff checking) so the tab stays
 * responsive on large documents instead of blocking for the whole run.
 */
export function yieldToBrowser(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export class CancelledError extends Error {
  constructor(message = "Cancelled") {
    super(message);
    this.name = "CancelledError";
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError();
}
