import { expect, it } from "vitest";
import { encodingNames, encodings, holdBack, maxSecretBytes, Matcher, overlap } from "./matcher.ts";

// Independent oracle: the real encoders, written here without the registry, so a row whose encoder or bound
// drifts from the actual representation fails.
const oracle: Record<string, (s: string) => Buffer> = {
  utf8: s => Buffer.from(s),
  base64: s => Buffer.from(Buffer.from(s).toString("base64")),
  base64url: s => Buffer.from(Buffer.from(s).toString("base64url")),
  percent: s => Buffer.from(encodeURIComponent(s)),
  form: s => Buffer.from(new URLSearchParams({ v: s }).toString().slice(2)),
  hex: s => Buffer.from(Buffer.from(s).toString("hex")),
  hexUpper: s => Buffer.from(Buffer.from(s).toString("hex").toUpperCase()),
  json: s => Buffer.from(JSON.stringify(s).slice(1, -1)),
};
const encode = (name: string, s: string) => {
  const real = oracle[name];
  if (!real) throw new Error("no oracle for " + name);
  return real(s);
};
// Row lists below come from the oracle, so deleting a registry row fails every per-row test as well.
const rows = Object.keys(oracle);
const worst = (name: string) => encodings[name as keyof typeof encodings].worst(maxSecretBytes);
// Every UTF-8 width, controls, quoting and escaping characters, both base64 alphabets and line separators.
const probes = ["\0", "\x1f", " ", "!", '"', "\\", "+", "/", "=", "%", "&", "~", "a", "\x7f", "\u0080", "߿", "ࠀ", " ", "￿", "😀"];

it("derives the bounds and the stream hold-back from rows that match the real encoders in both directions", () => {
  expect([...encodingNames].sort()).toEqual(Object.keys(oracle).sort());
  for (const name of encodingNames) {
    const row = encodings[name];
    // n mod 3 = 0, 1 and 2 at the small and large limits exercises base64 padding.
    for (const n of [12, 13, 14, maxSecretBytes - 2, maxSecretBytes - 1, maxSecretBytes]) {
      const vector = row.worst(n);
      expect(Buffer.byteLength(vector), name).toBe(n);
      expect(encode(name, vector).length, name + " at " + String(n)).toBe(row.bound(n));
      expect(row.encode(vector, Buffer.from(vector)).equals(encode(name, vector)), name).toBe(true);
    }
    for (const probe of probes) {
      const input = probe.repeat(Math.floor(maxSecretBytes / Buffer.byteLength(probe)));
      expect(encode(name, input).length, name + " " + JSON.stringify(probe)).toBeLessThanOrEqual(row.bound(Buffer.byteLength(input)));
    }
    expect(overlap(name, maxSecretBytes)).toBe(encode(name, row.worst(maxSecretBytes)).length - 1);
  }
  const longest = Math.max(...encodingNames.map(name => encode(name, worst(name)).length));
  expect(longest).toBe(24_576);
  expect(holdBack).toBe(longest - 1);
});

it.each(rows)("holds a maximum-length %s form fed one byte at a time while output is being released", name => {
  const value = worst(name);
  const bytes = encode(name, value);
  const stream = new Matcher([value]).stream();
  const pieces = [stream.push(Buffer.alloc(holdBack, 46))];
  for (let i = 0; i < bytes.length; i++) pieces.push(stream.push(bytes.subarray(i, i + 1)));
  pieces.push(stream.push(Buffer.alloc(holdBack, 33)), stream.finish());
  expect(Buffer.concat(pieces).equals(Buffer.from(".".repeat(holdBack) + "[redacted]" + "!".repeat(holdBack)))).toBe(true);
});

it.each(rows)("agrees with whole-value replacement at boundary splits of a maximum-length %s form", name => {
  const value = worst(name);
  const bytes = encode(name, value);
  const matcher = new Matcher([value]);
  // Multibyte text and a near-match on both sides. "|" is outside every form, so no match can start in the
  // prefix or end in the suffix.
  const prefix = Buffer.concat([Buffer.from("é😀"), bytes.subarray(0, 15), Buffer.from("|")]);
  const suffix = Buffer.concat([Buffer.from("|"), bytes.subarray(1, 16), Buffer.from("⛄")]);
  const whole = Buffer.concat([prefix, bytes, suffix]);
  const expected = Buffer.concat([prefix, Buffer.from("[redacted]"), suffix]);
  expect(matcher.bytes(whole).equals(expected)).toBe(true);
  const mid = Math.floor(bytes.length / 2);
  const offsets = new Set([0, 1, 2, 15, 16, 17, mid - 1, mid, mid + 1, bytes.length - 16, bytes.length - 2, bytes.length - 1, bytes.length]
    .filter(i => i >= 0 && i <= bytes.length));
  for (const i of offsets) {
    const at = prefix.length + i;
    const s = matcher.stream();
    const received = Buffer.concat([s.push(whole.subarray(0, at)), s.push(whole.subarray(at)), s.finish()]);
    if (!received.equals(expected)) throw new Error(name + " split " + String(i));
  }
});

it("keeps near matches and multibyte surrounding text intact", () => {
  const m = new Matcher(["fixture-with-extra"]);
  expect(m.text("😀fixture-with-extrz/fixture-with-extra⛄")).toBe("😀fixture-with-extrz/[redacted]⛄");
});
it("covers overlapping forms and binary matches without corrupting adjacent bytes", () => {
  const value = "abcdefghijklmnop";
  const matcher = new Matcher([value, value.slice(4) + "qrst"]);
  expect(matcher.text(value + "qrst")).toBe("[redacted]");
  const bytes = Buffer.concat([Buffer.from([255]), Buffer.from(value), Buffer.from([0])]);
  expect(matcher.bytes(bytes)).toEqual(Buffer.concat([bytes.subarray(0, 1), Buffer.from("[redacted]"), bytes.subarray(-1)]));
  expect(() => new Matcher(["x".repeat(11)])).toThrow("token-unsupported");
  expect(() => new Matcher(["x".repeat(maxSecretBytes + 1)])).toThrow("token-unsupported");
  expect(() => new Matcher(["x".repeat(12) + "\ud800"])).toThrow("token-unsupported");
  expect(new Matcher([], ["eight888"]).text("eight888")).toBe("[redacted]");
});
