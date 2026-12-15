import { expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { Matcher, encodingNames, encodings } from "./matcher.ts";

const repo = resolve(import.meta.dirname, "../..");
// Discover new producer modules as well as changes to the signed wire and SDK adapters.
function sources(dir: string): string[] {
  return readdirSync(resolve(repo, dir), { withFileTypes: true }).flatMap(entry => {
    const path = dir + "/" + entry.name;
    if (entry.isDirectory()) return entry.name === "test" ? [] : sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}
// The registry is not a producer: counting its own encoder calls would let a deleted row vanish from both sides.
const registry = "service/secrets/matcher.ts";
const owners = [...sources("service"), ...sources("tools/token-app/src")].filter(path => path !== registry);
// Rows the design requires although no producer calls their encoder today. Written here, not read from the
// registry, so deleting one of these rows fails the inventory below and its direct hold.
const required = {
  hexUpper: (value: string) => Buffer.from(value).toString("hex").toUpperCase(),
  base64url: (value: string) => Buffer.from(value).toString("base64url"),
};
function codecs(path: string, source: string) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const found = new Set<string>();
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const method = node.expression.getText(file);
      const arg = node.arguments[0];
      if (method === "encodeURIComponent") found.add("percent");
      if (method === "decodeURIComponent") found.add("read:percent");
      if (method === "JSON.parse") found.add("read:json");
      if (method === "Buffer.from" && node.arguments.length === 2) {
        const enc = node.arguments[1];
        const name = enc && ts.isStringLiteral(enc) ? enc.text : "unregistered-dynamic-encoding";
        if (["hex", "base64", "base64url"].includes(name)) found.add("read:" + name);
        else if (name === "utf8" || name === "utf-8") found.add("utf8");
        else found.add("text:" + name + "@" + path);
      }
      if (method === "JSON.stringify") found.add("json");
      if (method === "Buffer.from" && node.arguments.length === 1) found.add("utf8");
      if (method.endsWith(".toString") && arg && !ts.isNumericLiteral(arg)) {
        found.add(ts.isStringLiteral(arg) ? (arg.text === "utf-8" ? "utf8" : arg.text) : "unregistered-dynamic-encoding");
        if (ts.isPropertyAccessExpression(node.parent) && node.parent.name.text === "toUpperCase") found.add("hexUpper");
      }
      if (method.endsWith(".digest") && arg && ts.isStringLiteral(arg)) found.add(arg.text);
      if (/^(?:btoa|atob|encodeURI|escape)$/.test(method)) found.add(method);
    }
    if (ts.isNewExpression(node)) {
      const ctor = node.expression.getText(file);
      if (ctor === "URLSearchParams") found.add("form");
      if (ctor === "TextEncoder") found.add("utf8");
      if (ctor === "TextDecoder") {
        const arg = node.arguments?.[0];
        const encoding = !arg ? "utf-8" : ts.isStringLiteral(arg) ? arg.text : "dynamic";
        if (encoding === "utf-8") found.add("read:utf8");
        else found.add("read:" + encoding + "@" + path);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return found;
}
it("covers the encoder calls at the actual boundaries and fails closed on an unknown or dynamic encoding", () => {
  const actual = new Set(owners.flatMap(path => [...codecs(path, readFileSync(resolve(repo, path), "utf8"))]));
  // read:hex is the admin envelope's nonce and tag (secrets/envelope.ts), never a credential's own bytes. read:base64url
  // is a sign-in provider's ID token payload (consumers/personal-token.ts), read for its account claims and never kept.
  const decodedLayers = ["read:json", "read:utf8", "read:base64", "read:base64url", "read:hex",
    "read:latin1@service/tools/archive.ts", "read:latin1@service/tools/mail.ts"];
  expect([...new Set([...actual, ...Object.keys(required)])].sort()).toEqual([...encodingNames, ...decodedLayers].sort());
  for (const extra of ['bytes.toString("base32")', 'bytes.toString(chosen)', 'btoa(value)', 'Buffer.from(text, "ucs2")', 'Buffer.from(text, chosen)']) {
    expect([...codecs("addition.ts", extra)].every(codec => Object.hasOwn(encodings, codec))).toBe(false);
  }
});
it.each(Object.entries(required))("holds a registered value in the required %s form", (name, form) => {
  const value = "required-form-fixture-ü!";
  const rendered = form(value);
  for (const other of encodingNames.filter(row => row !== name))
    expect(encodings[other].encode(value, Buffer.from(value)).toString(), other).not.toBe(rendered);
  expect(new Matcher([value]).text("<" + rendered + ">")).toBe("<[redacted]>");
});
