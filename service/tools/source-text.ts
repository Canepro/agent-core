import { checkBytes } from "../secrets/handoff.ts";
import { giveSlot, takeSlot } from "./heavy-slot.ts";
import { outsideMarker, redactSecretShapes, shapeNormal } from "./secret-shapes.ts";
import { cutText } from "./visible.ts";

// The one way text from an outside source becomes cuttable (ADR 0035,
// amendment for the pre-cut boundary). A tool decodes the whole source up to
// the ceiling it already has, passes all of it through redactSource, and only
// then cuts, windows, pages, clips, excerpts or searches it, over the redacted
// text. A cut through a secret leaves pieces that no rule recognises, and a cut
// through a registered value leaves a fragment no whole-value matcher finds, so
// both checks run before the first cut. RedactedText is the proof: every shared
// cutter takes only RedactedText, so the typecheck refuses a tool that cuts
// unredacted source text through one of them.

declare const redacted: unique symbol;
/** Text that passed redactSource: registered values checked, secret shapes replaced. */
export type RedactedText = string & { readonly [redacted]: true };

/** Above this many UTF-8 bytes, a source's whole-text redaction takes the service's heavy slot (heavy-slot.ts). */
export const largeSourceBytes = 1024 * 1024;
/** What a read is told when the heavy slot's queue is full or its wait ran out. */
export const sourceBusy = "Other large files are being read; ask again in a minute.";

/**
 * The complete decoded source with its registered values checked and its
 * secret shapes redacted. A registered value anywhere in it throws
 * Error("content-withheld"): the whole result is withheld, never a redacted or
 * partial one. `secrets` is how many secret shapes were replaced.
 */
export function redactSource(text: string): { text: RedactedText; secrets: number } {
  const { text: out, count } = redactSecretShapes(checkSource(text));
  return { text: out as RedactedText, secrets: count };
}

/**
 * The registered-value half of redactSource: the source as received, and the
 * source as the shape rules read it (shapeNormal), since that normal form can
 * make a registered value whole again (an invisible character inside it
 * removed, another Unicode form composed). Throws Error("content-withheld");
 * returns that normal form, which redactSecretShapes reads unchanged.
 */
function checkSource(text: string): string {
  checkBytes(text);
  const normal = shapeNormal(text);
  if (normal !== text) checkBytes(normal);
  return normal;
}

/** Whether a source is large enough that its whole-text work takes the heavy slot: over largeSourceBytes of UTF-8. */
const isLarge = (text: string): boolean => text.length > largeSourceBytes / 3 && Buffer.byteLength(text) > largeSourceBytes;

/**
 * `work` on a source that may be large. Over largeSourceBytes it holds the
 * service's one heavy slot, shared with unpacking, so at most one large
 * whole-text pass or unpacking child runs at a time; a read that cannot get
 * the slot throws Error(sourceBusy). The work is synchronous and never takes
 * the slot itself, so the slot is never taken twice by one read.
 */
export async function inHeavySlot<T>(text: string, work: () => T): Promise<T> {
  if (!isLarge(text)) return work();
  if (!await takeSlot()) throw new Error(sourceBusy);
  try {
    return work();
  } finally {
    giveSlot();
  }
}

/**
 * redactSource for a source that may be large, in the heavy slot when it is.
 * With `before`, the source as received is first checked for registered
 * values, then `before` rewrites it (as docs_read drops images), and the
 * rewritten text is redacted: a rewrite that removes or joins text never runs
 * on a source that held a registered value.
 */
export async function redactLargeSource(text: string, before?: (source: string) => string): Promise<{ text: RedactedText; secrets: number }> {
  return inHeavySlot(text, () => {
    if (before === undefined) return redactSource(text);
    checkSource(text);
    return redactSource(before(text));
  });
}

/**
 * A source a tool parses before it redacts the parts (docs_search's index):
 * its registered-value check, then `parse`, which redacts each part with
 * redactSource, all in one hold of the heavy slot when the source is large. No
 * part is longer than its source, so a part over largeSourceBytes is only ever
 * redacted inside the slot. `parse` is synchronous and never takes the slot
 * itself. Throws Error("content-withheld") or Error(sourceBusy).
 */
export async function parseLargeSource<T>(text: string, parse: (source: string) => T): Promise<T> {
  return inHeavySlot(text, () => {
    checkSource(text);
    return parse(text);
  });
}

/**
 * The secret shapes of a source replaced, without its registered-value check,
 * for a match that only selects (room search, whose returned messages are then
 * redactSource'd whole); in the heavy slot when the source is large. Throws
 * Error(sourceBusy).
 */
export async function shapesForMatch(text: string): Promise<string> {
  return inHeavySlot(text, () => redactSecretShapes(text).text);
}

/**
 * A tool's redaction of its sources' fields, with the count of secrets
 * replaced for its result's `secretsRedacted`. `text` and `field` take the
 * heavy slot for a large field (a GitHub body, a Jira description), so call
 * them one at a time; `name` is for short text such as a file name, which is
 * refused when it is large rather than redacted outside the slot.
 */
export function sourceRedaction() {
  let secrets = 0;
  const counted = (done: { text: RedactedText; secrets: number }): RedactedText => {
    secrets += done.secrets;
    return done.text;
  };
  const text = async (value: string): Promise<RedactedText> => counted(await redactLargeSource(value));
  return {
    text,
    field: async (value: string | undefined): Promise<RedactedText | undefined> => value === undefined ? undefined : text(value),
    name: (value: string): RedactedText => {
      if (isLarge(value)) throw new Error(sourceBusy);
      return counted(redactSource(value));
    },
    add: (count: number) => { secrets += count; },
    /** `{ secretsRedacted }` when any secret was replaced, to spread into the result. */
    counted: (): { secretsRedacted?: number } => secrets > 0 ? { secretsRedacted: secrets } : {},
  };
}

/** The result with `count` more secrets in its secretsRedacted, as a name or another field of its source adds them. */
export function addSecrets(result: Record<string, unknown>, count: number): Record<string, unknown> {
  if (count === 0) return result;
  const prior = typeof result["secretsRedacted"] === "number" ? result["secretsRedacted"] : 0;
  return { ...result, secretsRedacted: prior + count };
}

/**
 * The edges of text.slice(start, end) moved so neither falls inside a
 * `[redacted_secret]` or `[redacted_email]` marker: a start inside one moves
 * back to its start, an end inside one moves forward to its end. A window grows
 * by at most a marker's length. A literal marker the source already held is
 * treated alike.
 */
export function markerSafe(text: RedactedText, start: number, end: number): { start: number; end: number } {
  const from = outsideMarker(text, Math.max(0, Math.min(start, text.length)), false);
  const to = outsideMarker(text, Math.max(0, Math.min(end, text.length)), true);
  return { start: from, end: Math.max(from, to) };
}

/** text.slice(start, end) with neither edge inside a marker (markerSafe), and cutText's email edge rule. */
export function cutRedacted(text: RedactedText, start: number, end: number): string {
  const edges = markerSafe(text, start, end);
  return cutText(text, edges.start, edges.end);
}

/** The redacted text cut to `maximum` characters on a marker-safe edge, with a note saying where it was cut. */
export function clipRedacted(value: RedactedText | undefined, maximum: number): string | undefined {
  if (value === undefined) return undefined;
  if (value.length <= maximum) return value;
  return `${cutRedacted(value, 0, maximum)} [cut at ${String(maximum)} characters]`;
}

/** The characters a token, key, JWT or base64 run is made of. */
const runCharacter = /[A-Za-z0-9._~+/=-]/;

/**
 * Text another system already cut, at a known edge, without the partial token
 * run at that edge: the rest of a token there no longer matches any rule, so it
 * is dropped. An ordinary word the cut went through goes too. Use it beside
 * withoutCutAddress, after redactSource.
 */
export function withoutCutRun(text: string, edges: "start" | "end" | "both"): string {
  let from = 0;
  let to = text.length;
  if (edges !== "start") while (to > 0 && runCharacter.test(text.charAt(to - 1))) to -= 1;
  if (edges !== "end") while (from < to && runCharacter.test(text.charAt(from))) from += 1;
  return text.slice(from, to);
}
