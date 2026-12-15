import { currentMatcher, fence, fenceHoldsRescanning } from "./registered.ts";

/**
 * release checks the epoch and scans the exact serialized content in one synchronous step.
 * current is only for writeRead, whose destination, tool name and actor ids are fixed before the stamp.
 * Any content added to that row must go through release too.
 * After the check, the approved credential consumer (`prepareAttachment`, plus `endpoint` for a whole-address
 * connector) writes only the pinned registered credential, unscanned by design, and never carries content.
 */
export function contentFence(scope: string) {
  const stamped = fence(scope);
  const current = () => {
    if (!fenceHoldsRescanning(stamped, scope)) throw new Error("content-withheld");
  };
  return {
    current,
    release(text: string) {
      current();
      checkJson(text);
    },
  };
}

export function checkBytes(bytes: string | Uint8Array) {
  if (currentMatcher().has(typeof bytes === "string" ? Buffer.from(bytes) : bytes)) throw new Error("content-withheld");
}

/** Inspect the exact serialized bytes and the keys and values the receiver decodes from them. */
export function checkJson(text: string) {
  const matcher = currentMatcher();
  const check = (value: string) => { if (matcher.has(Buffer.from(value))) throw new Error("content-withheld"); };
  check(text);
  const pending: unknown[] = [JSON.parse(text) as unknown];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") check(value);
    else if (value && typeof value === "object") {
      for (const [key, child] of Object.entries(value)) {
        check(key);
        pending.push(child);
      }
    }
  }
}
