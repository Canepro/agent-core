export const maxSecretBytes = 4096;
/**
 * The one registry of representations the scanner matches. Each row is the real encoder, its integer length
 * bound at n input bytes and a worst-case input that attains that bound. Overlap and the stream hold-back are
 * derived from these rows only, so a new representation cannot inherit another row's length.
 */
interface Encoding { encode(text: string, bytes: Buffer): Buffer; bound(bytes: number): number; worst(bytes: number): string }
// NUL attains the escape bounds (JSON \u0000, %00). U+07FF is two UTF-8 bytes, so it exercises multibyte input
// and both base64 alphabets; every byte-wise encoder has a fixed rate.
const nul = (n: number) => "\0".repeat(n);
const twoByte = (n: number) => "\u07ff".repeat(Math.floor(n / 2)) + "\0".repeat(n % 2);
export const encodings = {
  utf8: { encode: (_text, bytes) => bytes, bound: n => n, worst: twoByte },
  base64: { encode: (_text, bytes) => Buffer.from(bytes.toString("base64")), bound: n => 4 * Math.ceil(n / 3), worst: twoByte },
  base64url: { encode: (_text, bytes) => Buffer.from(bytes.toString("base64url")), bound: n => Math.ceil(4 * n / 3), worst: twoByte },
  percent: { encode: text => Buffer.from(encodeURIComponent(text)), bound: n => 3 * n, worst: nul },
  form: { encode: text => Buffer.from(new URLSearchParams([["v", text]]).toString().slice(2)), bound: n => 3 * n, worst: nul },
  hex: { encode: (_text, bytes) => Buffer.from(bytes.toString("hex")), bound: n => 2 * n, worst: twoByte },
  hexUpper: { encode: (_text, bytes) => Buffer.from(bytes.toString("hex").toUpperCase()), bound: n => 2 * n, worst: twoByte },
  json: { encode: text => Buffer.from(JSON.stringify(text).slice(1, -1)), bound: n => 6 * n, worst: nul },
} satisfies Record<string, Encoding>;
export type EncodingName = keyof typeof encodings;
export const encodingNames = Object.keys(encodings) as EncodingName[];
export function overlap(name: EncodingName, bytes: number) { return Math.max(0, encodings[name].bound(bytes) - 1); }
/** Unreleased bytes per independent output stream: the largest overlap of any row at the maximum input size. */
export const holdBack = Math.max(...encodingNames.map(name => overlap(name, maxSecretBytes)));

interface Node { edges: Map<number, Node>; fallback?: Node; length: number }
const node = (): Node => ({ edges: new Map(), length: 0 });
const replacement = Buffer.from("[redacted]");

// Aho-Corasick: one cursor per stream. Of the patterns ending at a byte,
// the longest covers all shorter suffixes. Merge their intervals before release.
export class Matcher {
  readonly #root = node();
  constructor(values: readonly string[], bindingCodes: readonly string[] = []) {
    const add = (value: string, short: boolean) => {
      const bytes = Buffer.from(value);
      if (bytes.toString() !== value || (short ? !/^[A-Za-z0-9]{8}$/.test(value) : bytes.length < 12 || bytes.length > maxSecretBytes))
        throw new Error("token-unsupported");
      for (const name of encodingNames) {
        const row = encodings[name];
        const form = row.encode(value, bytes);
        if (form.length > row.bound(bytes.length)) throw new Error("token-unsupported");
        let cursor = this.#root;
        for (const byte of form) {
          let next = cursor.edges.get(byte);
          if (!next) { next = node(); cursor.edges.set(byte, next); }
          cursor = next;
        }
        cursor.length = form.length;
      }
    };
    for (const value of values) add(value, false);
    for (const code of bindingCodes) add(code, true);
    const queue = [...this.#root.edges.values()];
    for (const child of queue) child.fallback = this.#root;
    for (const parent of queue) {
      for (const [byte, child] of parent.edges) {
        child.fallback = this.#next(parent.fallback ?? this.#root, byte);
        child.length = Math.max(child.length, child.fallback.length);
        queue.push(child);
      }
    }
  }
  #next(cursor: Node, byte: number): Node {
    while (cursor.fallback && !cursor.edges.has(byte)) cursor = cursor.fallback;
    return cursor.edges.get(byte) ?? this.#root;
  }
  has(bytes: Uint8Array): boolean {
    let state = this.#root;
    for (const byte of bytes) {
      state = this.#next(state, byte);
      if (state.length) return true;
    }
    return false;
  }
  stream(refuseMatches = false) {
    let state = this.#root;
    let end = 0;
    let released = 0;
    let masked = false;
    let closed = false;
    const ring = Buffer.alloc(holdBack + 1);
    const ranges: { start: number; end: number }[] = [];
    const release = (until: number, output: number[]) => {
      while (released < until) {
        const range = ranges[0];
        if (range && released >= range.start) {
          if (!masked) output.push(...replacement);
          masked = true;
          released = Math.min(until, range.end);
          if (released === range.end) ranges.shift();
        } else {
          masked = false;
          output.push(ring[released % ring.length] ?? 0);
          released++;
        }
      }
    };
    function close() {
      ring.fill(0);
      ranges.length = 0;
      closed = true;
    }
    return {
      push: (chunk: Uint8Array) => {
        if (closed) throw new Error("stream-closed");
        const output: number[] = [];
        for (const byte of chunk) {
          ring[end % ring.length] = byte;
          end++;
          state = this.#next(state, byte);
          if (state.length && refuseMatches) { close(); throw new Error("model-reply-refused"); }
          if (state.length) {
            let start = end - state.length;
            while (ranges.length && (ranges.at(-1)?.end ?? -1) >= start)
              start = Math.min(start, ranges.pop()?.start ?? start);
            ranges.push({ start, end });
          }
          release(end - holdBack, output);
        }
        return Buffer.from(output);
      },
      finish() {
        if (closed) throw new Error("stream-closed");
        const output: number[] = [];
        release(end, output);
        close();
        return Buffer.from(output);
      },
      cancel: close,
    };
  }
  bytes(bytes: Uint8Array) {
    const stream = this.stream();
    return Buffer.concat([stream.push(bytes), stream.finish()]);
  }
  text(text: string) {
    const bytes = Buffer.from(text);
    if (bytes.toString() !== text) throw new Error("invalid-utf8");
    return this.bytes(bytes).toString();
  }
}
