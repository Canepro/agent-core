import { unpackCaps } from "./files.ts";

// The service's one slot for heavy file work: unpacking a document in its child
// process (unpack.ts) and redacting a source text larger than 1 MiB whole
// (source-text.ts). One holder at a time in the whole service, so the service
// and one child or one large redaction fit the API container's memory; a read
// waits up to unpackCaps.waitMs for its turn, and at most unpackCaps.queued
// reads wait.

/** Whether the slot is held now, and the reads waiting for it, in order. */
let running = false;
const waiting: (() => void)[] = [];

/** Takes the slot, waiting up to unpackCaps.waitMs; false when the wait ran out or the queue is full. */
export async function takeSlot(): Promise<boolean> {
  if (!running) { running = true; return true; }
  if (waiting.length >= unpackCaps.queued) return false;
  return new Promise((resolve) => {
    const turn = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => {
      const at = waiting.indexOf(turn);
      if (at >= 0) waiting.splice(at, 1);
      resolve(false);
    }, unpackCaps.waitMs);
    waiting.push(turn);
  });
}

/** Gives the slot to the next read waiting, or frees it. */
export function giveSlot(): void {
  const next = waiting.shift();
  if (next === undefined) running = false;
  else next();
}
