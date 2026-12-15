// A strict JSON reader that keeps every number as its raw text (step 2c,
// section 4.4). The meter reads token counts and the charged amount from the
// provider's bytes, never through a JavaScript float. A duplicate key refuses:
// JSON.parse would keep the last one, so two fields of one name could hide a value.

export interface RawNumber { readonly raw: string }
export type RawValue = null | boolean | string | RawNumber | readonly RawValue[] | RawObject;
export interface RawObject { readonly [key: string]: RawValue }

const numberMarker = new WeakSet<RawNumber>();
export function isRawNumber(value: RawValue | undefined): value is RawNumber {
  return typeof value === "object" && value !== null && !Array.isArray(value) && numberMarker.has(value as RawNumber);
}
export function isRawObject(value: RawValue | undefined): value is RawObject {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !numberMarker.has(value as RawNumber);
}

const maxDepth = 64;

/** Parses one JSON text; throws `raw-json-refused` on anything not strictly JSON, a duplicate key included. */
export function parseRawJson(text: string): RawValue {
  let at = 0;
  const fail = (): never => { throw new Error("raw-json-refused"); };
  const space = () => { while (at < text.length && " \t\r\n".includes(text.charAt(at))) at += 1; };
  const string = (): string => {
    const start = at;
    at += 1;
    for (;;) {
      if (at >= text.length) fail();
      const c = text.charCodeAt(at);
      if (c === 0x22) break;
      if (c < 0x20) fail();
      at += c === 0x5c ? 2 : 1;
    }
    at += 1;
    try { return JSON.parse(text.slice(start, at)) as string; } catch { return fail(); }
  };
  const number = (): RawNumber => {
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(at, at + 400));
    if (match === null) return fail();
    const raw = match[0];
    at += raw.length;
    const value = Object.freeze({ raw });
    numberMarker.add(value);
    return value;
  };
  const value = (depth: number): RawValue => {
    if (depth > maxDepth) fail();
    space();
    const c = text.charAt(at);
    if (c === "{") {
      at += 1;
      const out: Record<string, RawValue> = Object.create(null) as Record<string, RawValue>;
      space();
      if (text.charAt(at) === "}") { at += 1; return out; }
      for (;;) {
        space();
        if (text.charAt(at) !== "\"") fail();
        const key = string();
        if (Object.prototype.hasOwnProperty.call(out, key)) fail();
        space();
        if (text.charAt(at) !== ":") fail();
        at += 1;
        out[key] = value(depth + 1);
        space();
        const next = text.charAt(at);
        at += 1;
        if (next === "}") return out;
        if (next !== ",") fail();
      }
    }
    if (c === "[") {
      at += 1;
      const out: RawValue[] = [];
      space();
      if (text.charAt(at) === "]") { at += 1; return out; }
      for (;;) {
        out.push(value(depth + 1));
        space();
        const next = text.charAt(at);
        at += 1;
        if (next === "]") return out;
        if (next !== ",") fail();
      }
    }
    if (c === "\"") return string();
    if (text.startsWith("true", at)) { at += 4; return true; }
    if (text.startsWith("false", at)) { at += 5; return false; }
    if (text.startsWith("null", at)) { at += 4; return null; }
    return number();
  };
  const result = value(0);
  space();
  if (at !== text.length) fail();
  return result;
}
