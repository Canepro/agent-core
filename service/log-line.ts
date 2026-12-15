import { types } from "node:util";
import { currentMatcher } from "./secrets/registered.ts";

/**
 * The process's one output sink (decision 110, rule c). Every JSON line either entry point prints goes through
 * `writeLog`: the line, with its time, is copied once into plain JSON data, bounded in depth, width and string
 * length, and the exact final text is scanned once. Standard output and every observer (`observeLog`: the run
 * metrics) receive that same scanned line, or nothing.
 *
 * The copy reads only own data properties through their descriptors and builds fresh arrays and objects; it calls
 * no method of the input, so no getter, serializer or array method runs. Each string and key is scanned with the
 * matcher current now, before any cut; a match becomes the fixed word "withheld" (a key's field is left out).
 * Anything that is not plain data (an accessor, a cycle, a BigInt, a function, a class instance, a non-finite
 * number) becomes "unloggable". If the final text still holds a registered value, only the time and a fixed
 * event are written; if even that would, nothing is written.
 */
/** The last text check for structured logs and both Prometheus responders. */
export function outputSafe(text: string): boolean {
  return !currentMatcher().has(Buffer.from(text));
}

const maxDepth = 6;
const maxWidth = 64;
const maxString = 4096;

function copy(value: unknown, holds: (text: string) => boolean, depth: number, seen: Set<object>): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return holds(value) ? "withheld" : value.slice(0, maxString);
  if (typeof value === "number") return Number.isFinite(value) ? value : "unloggable";
  if (typeof value !== "object" || depth >= maxDepth || types.isProxy(value) || seen.has(value)) return "unloggable";
  seen.add(value);
  try {
    const field = (key: string) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor === undefined || "get" in descriptor || "set" in descriptor) return "unloggable";
      const item = descriptor.value as unknown;
      return copy(item, holds, depth + 1, seen);
    };
    if (Array.isArray(value)) {
      const length = Object.getOwnPropertyDescriptor(value, "length")?.value as unknown;
      const out: unknown[] = [];
      for (let index = 0; typeof length === "number" && index < Math.min(length, maxWidth); index++) out.push(field(String(index)));
      return out;
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return "unloggable";
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value).slice(0, maxWidth)) if (!holds(key)) out[key] = field(key);
    return out;
  } catch {
    return "unloggable";
  } finally {
    seen.delete(value);
  }
}

/**
 * The fields and the exact text of one log line, both safe to write, or undefined when not even the fallback
 * line is. Add the default timestamp to the plain copy before serialization.
 */
function logLine(line: Record<string, unknown>, timestamp: string): { fields: Record<string, unknown>; text: string } | undefined {
  const matcher = currentMatcher();
  const holds = (text: string) => matcher.has(Buffer.from(text));
  const copied = copy(line, holds, 0, new Set());
  const normalized = typeof copied === "object" && copied !== null && !Array.isArray(copied) ? copied as Record<string, unknown> : { line: "unloggable" };
  const fields: Record<string, unknown> = { at: copy(timestamp, holds, 1, new Set()), ...normalized };
  const text = JSON.stringify(fields);
  if (outputSafe(text)) return { fields, text };
  const at = typeof fields["at"] === "string" ? { at: fields["at"] } : {};
  const fallback = { ...at, event: "log-withheld" };
  const fallbackText = JSON.stringify(fallback);
  return outputSafe(fallbackText) ? { fields: fallback, text: fallbackText } : undefined;
}

const observers = new Set<(fields: Record<string, unknown>) => void>();
/** Lets `observer` (the run metrics) see every line exactly as it is written; the returned function stops it. */
export function observeLog(observer: (fields: Record<string, unknown>) => void) {
  observers.add(observer);
  return () => { observers.delete(observer); };
}

/** Writes one line: the time first, one normalization and one final scan, then the same line to observers and stdout. */
export function writeLog(line: Record<string, unknown>) {
  const written = logLine(line, new Date().toISOString());
  if (!written) return;
  for (const observer of observers) observer(written.fields);
  console.log(written.text);
}
