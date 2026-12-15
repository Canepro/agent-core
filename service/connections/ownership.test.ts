import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { addressPolicy, destinationDispatcher } from "./address.ts";
import { closedConnectionChecks, mintDiscoveryAuthority, mintRunAttemptAuthority, type ConnectionRequest } from "./authority.ts";
import { post, type WireFrame } from "./fetch.ts";
import { closedAuthority, connectionGate, isAttemptAuthority, type AttemptAuthority } from "./gate.ts";

it("confines the HTTP library, socket builtins, dispatch, authority minter and production post caller to their owners", () => {
  const undiciImports = new Set<string>(), socketImports = new Set<string>();
  const dispatches: string[] = [], posts: string[] = [], minters: string[] = [];
  const socketBuiltins = /^(?:node:)?(?:https?|http2|net|tls|dns|dgram|os|child_process|ws)(?:\/|$)/;
  for (const root of ["service", "tools"]) {
    for (const relative of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!/\.[cm]?[jt]s$/.test(relative) || relative.includes("node_modules/")) continue;
      const file = root + "/" + relative;
      const source = ts.createSourceFile(file, readFileSync(resolve(file), "utf8"), ts.ScriptTarget.Latest, false);
      const connector = file.startsWith("service/connections/") && !file.endsWith(".test.ts");
      const production = !file.endsWith(".test.ts");
      function visit(node: ts.Node) {
        const module = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier :
          ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(node.expression) && node.expression.text === "require")) ? node.arguments[0] : undefined;
        if (module && ts.isStringLiteralLike(module)) {
          if (/^(?:node:)?undici(?:\/|$)/.test(module.text)) undiciImports.add(file);
          if (connector && socketBuiltins.test(module.text)) socketImports.add(file + ":" + module.text);
        }
        if (connector && ts.isCallExpression(node)) {
          if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "dispatch") dispatches.push(file);
          if (ts.isIdentifier(node.expression) && node.expression.text === "post") posts.push(file);
        }
        if (production && ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
            (node.expression.text === "mintRunAttemptAuthority" || node.expression.text === "mintDiscoveryAuthority")) {
          minters.push(file + ":" + node.expression.text);
        }
        ts.forEachChild(node, visit);
      }
      visit(source);
    }
  }
  expect([...undiciImports].sort()).toEqual(["service/connections/address.ts", "service/connections/fetch.ts"]);
  expect([...socketImports].sort()).toEqual([
    "service/connections/address.ts:node:dns",
    "service/connections/address.ts:node:net",
    "service/connections/address.ts:node:os",
  ]);
  expect(dispatches).toEqual(["service/connections/fetch.ts"]);
  expect(posts).toEqual(["service/connections/client.ts"]);
  expect(minters.sort()).toEqual(["service/connectors/discovery.ts:mintDiscoveryAuthority", "service/token-agent/connectors.ts:mintRunAttemptAuthority"]);
});

it("rejects an unrelated sender and a forged handle before address lookup or wire handoff", () => {
  const signal = AbortSignal.timeout(1000), endpoint = "https://records.invalid/mcp";
  const unused = (): never => { throw new Error("unexpected socket work"); };
  expect(() => destinationDispatcher(Symbol(), "other", endpoint, unused, signal, unused)).toThrow("operation-refused");
  const frame: WireFrame = { attemptId: "other", endpoint, operation: "mcp-list", protocol: null, body: "{}", current: unused, signal };
  expect(() => post(Symbol(), { close: unused }, frame)).toThrow("operation-refused");
});

it("refuses unminted or forged attempt authorities and opted-in loopback in unspied production code", () => {
  let localCalls = 0, capabilityCalls = 0;
  const req = {
    attemptId: "a1", operation: "mcp-list", incarnation: "i1", receiver: "https://records.invalid/mcp",
    bodyDigest: "0".repeat(64), identity: { kind: "anonymous" },
  } as ConnectionRequest;
  const capability = { ...closedConnectionChecks, current() { capabilityCalls++; } };
  const forged: unknown[] = [
    closedAuthority,
    () => undefined,
    { check() { /* Unminted witness object. */ } },
    null,
    undefined,
  ];
  for (const candidate of forged) {
    expect(isAttemptAuthority(candidate)).toBe(false);
    const gate = connectionGate(candidate as AttemptAuthority, () => { localCalls++; }, capability);
    expect(() => { gate.check(req); }).toThrow("grant-revoked");
  }
  expect([localCalls, capabilityCalls]).toEqual([0, 0]);
  expect(() => mintRunAttemptAuthority(Symbol("forged"), () => undefined)).toThrow("grant-revoked");
  expect(() => mintRunAttemptAuthority(undefined, () => undefined)).toThrow("grant-revoked");
  expect(() => mintDiscoveryAuthority(Symbol("forged"), () => undefined)).toThrow("grant-revoked");
  const allowed = addressPolicy(["127.0.0.1/32", "::1/128", "2001:20::/28"], []);
  expect(allowed("127.0.0.1")).toBe(false);
  expect(allowed("::1")).toBe(false);
  expect(allowed("2001:20::1")).toBe(false);
});
