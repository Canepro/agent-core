import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { afterEach, expect, it, vi } from "vitest";
import { observeLog, writeLog } from "./log-line.ts";
import { createPageReadBudget } from "./seats/read-budget.ts";
import { publishInstallation } from "./secrets/registered.ts";
import { fakeTokenPage } from "./test/token-agent.ts";
import { parseRegistry } from "./token-agent/model.ts";
import { tokenClaims } from "./token-agent/token-claim.ts";

const value = "synthetic-logged-value-1";
afterEach(() => { vi.restoreAllMocks(); });

/** What writeLog prints and what its observer sees, for one call. */
function written(line: Record<string, unknown>) {
  const printed: string[] = [];
  vi.spyOn(console, "log").mockImplementation((text: unknown) => { printed.push(String(text)); });
  const observed: Record<string, unknown>[] = [];
  const stop = observeLog((fields) => { observed.push(fields); });
  writeLog(line);
  stop();
  vi.restoreAllMocks();
  return { printed, observed };
}

it("prints and lets metrics observe a registered value nowhere, whatever shape carries it, and an ordinary line as it came", () => {
  publishInstallation([{ source: "agent:fixture", values: [value] }], true);
  const cyclic: Record<string, unknown> = { event: "x" };
  cyclic["self"] = cyclic;
  const throwing = Object.defineProperty({}, "field", { enumerable: true, get() { throw new Error(value); } });
  const serializer = { toJSON() { throw new Error(value); } };
  // An array whose own methods would throw: the copy reads its elements by descriptor and calls none of them.
  const methods = Object.assign(["kept"], { map() { throw new Error(value); }, slice() { throw new Error(value); } });
  // A key holding a registered value: the key scan drops that field and keeps the line.
  expect(written({ event: "keyed", nested: { [value]: 1, kept: 2 } }).observed[0]?.["nested"], "key scan").toEqual({ kept: 2 });
  const shapes = written({
    event: "tool-failed", errorCode: value, tools: ["lookup", value], nested: { [value]: 1, deep: { code: value } },
    cyclic, big: 10n, thrown: throwing, serializer, methods, error: new Error(value), long: "x".repeat(5000) + value,
  });
  expect(shapes.printed).toHaveLength(1);
  expect(shapes.printed[0]).not.toContain(value);
  expect(shapes.observed).toEqual([JSON.parse(shapes.printed[0] ?? "{}")]);
  const fields = shapes.observed[0] ?? {};
  expect(fields["errorCode"], "string scan").toBe("withheld");
  expect(fields["tools"], "string scan in an array").toEqual(["lookup", "withheld"]);
  expect(fields["nested"], "key scan").toEqual({ deep: { code: "withheld" } });
  expect(fields["cyclic"], "cycle").toEqual({ event: "x", self: "unloggable" });
  expect(fields["big"], "BigInt").toBe("unloggable");
  expect(fields["thrown"], "accessor read by descriptor").toEqual({ field: "unloggable" });
  expect(fields["serializer"], "serializer not called").toEqual({ toJSON: "unloggable" });
  expect(fields["methods"], "fresh array, no array method called").toEqual(["kept"]);
  expect(fields["error"], "class instance").toBe("unloggable");
  expect(fields["long"], "scan before the cut").toBe("withheld");
  // A number is not a string, so only the final text check sees a numeric value: the time and a fixed event remain.
  publishInstallation([{ source: "agent:fixture", values: [value, "800000000000001"] }], true);
  const numeric = written({ event: "usage", count: 800000000000001 });
  expect(numeric.observed).toEqual([{ at: expect.any(String) as unknown, event: "log-withheld" }]);
  expect(numeric.printed).toEqual([JSON.stringify(numeric.observed[0])]);
  // When even the fallback would hold a registered value, nothing is printed or observed.
  publishInstallation([{ source: "agent:fixture", values: [value, "800000000000001", "event\":\"log-withheld"] }], true);
  expect(written({ event: "usage", count: 800000000000001 })).toEqual({ printed: [], observed: [] });
  // The neighbour: an ordinary line is printed exactly as JSON.stringify writes it.
  const ordinary = { at: "2026-11-20T00:00:00.000Z", event: "answered", replyId: "reply1", steps: 2, tools: ["lookup"], durationMs: 15 };
  expect(written(ordinary).printed).toEqual([JSON.stringify(ordinary)]);
});

it("normalizes the default timestamp with the other fields", () => {
  const stamp = "2026-01-10T12:34:56.000Z";
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(stamp) });
  try {
    expect(written({ event: "ordinary" }).observed).toEqual([{ at: stamp, event: "ordinary" }]);
    publishInstallation([{ source: "agent:clock", values: [stamp] }], true);
    expect(written({ event: "ordinary" }).observed).toEqual([{ at: "withheld", event: "ordinary" }]);
  } finally { vi.useRealTimers(); }
});

it("serializes the timestamped line once at the writer", () => {
  const stringify = vi.spyOn(JSON, "stringify");
  const print = vi.spyOn(console, "log").mockImplementation(() => undefined);
  writeLog({ event: "synthetic-output-count" });
  const copies = stringify.mock.calls.filter(([line]) => (line as Record<string, unknown>)["event"] === "synthetic-output-count");
  expect(copies).toHaveLength(1);
  expect(copies[0]?.[0]).toMatchObject({ at: expect.any(String) as unknown });
  expect(print).toHaveBeenCalledTimes(1);
});

it("withholds a token the page hands over (token-claim.ts) from every line from the moment it is opened, and logs only the codes docs/log-fields.md lists", async () => {
  const handed = "synthetic-handed-over-token-0123456789";
  const keys = generateKeyPairSync("rsa", { modulusLength: 3072 });
  const page = fakeTokenPage("engine-synthetic-1", keys.publicKey);
  page.mint("delta", { id: "bot-delta-1", username: "delta-bot", token: handed });
  const dir = mkdtempSync(join(tmpdir(), "token-claims-"));
  try {
    // The payload names another bot, so the claim is refused at once: the token inside was still registered first.
    page.hooks.seal = (inner) => ({ ...inner, botUsername: "other-bot" });
    const lines: Record<string, unknown>[] = [];
    const claims = tokenClaims({
      workspaceUrl: "https://page.invalid", engineId: "engine-synthetic-1", execute: (req) => Promise.resolve(page.execute(req) ?? { status: 404, body: Buffer.alloc(0) }),
      key: keys.privateKey, rcUrl: "https://rc.invalid", fetch: () => Promise.reject(new Error("unreached")), dir, team: "token-test", rooms: ["chan-listed"], host: parseRegistry({ agents: [] }).host, reads: createPageReadBudget({ readsPerMinute: 180, log: () => undefined }), log: (line) => { lines.push(line); },
    });
    // A kept token file that is a link fails its no-follow read: the read step and the file system's code, never its message.
    page.seats.set("epsilon", { botUserId: "bot-epsilon-1", botUsername: "epsilon-bot", claimId: null, mintState: "minted" });
    symlinkSync(join(dir, "elsewhere"), join(dir, "epsilon.token"));
    await claims.bindings(new Set());
    expect(lines).toEqual([{ event: "token-claim-refused", seatId: "delta", reason: "identity-mismatch" }, { event: "token-claim-failed", seatId: "epsilon", step: "read", reason: "ELOOP" }]);
    const documented = /`token-claim-refused`[\s\S]*?`token-claim-removed`/.exec(readFileSync(join(import.meta.dirname, "..", "docs", "log-fields.md"), "utf8"))?.[0] ?? "";
    for (const line of lines) expect(documented).toContain(`\`${String(line["event"] === "token-claim-failed" ? line["step"] : line["reason"])}\``);
    expect(written({ event: "token-claim-failed", reason: handed }).observed[0]?.["reason"]).toBe("withheld");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Inventory the library method where code obtains it, before a callback or wrapper can erase its type.
function outputWriters(root: string, plant: string) {
  const path = join(root, "service/planted-output.mts");
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? (entry.name === "test" ? [] : files(join(dir, entry.name))) :
      /\.[cm]?[jt]s$/.test(entry.name) && !/\.test\.[cm]?[jt]s$/.test(entry.name) ? [join(dir, entry.name)] : []);
  const config = ts.readConfigFile(join(root, "tsconfig.json"), name => ts.sys.readFile(name)) as { config: object };
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  options.allowJs = true;
  const host = ts.createCompilerHost(options);
  const source = host.getSourceFile.bind(host);
  host.getSourceFile = (name, language, ...rest) => name === path ? ts.createSourceFile(name, plant, language, true) : source(name, language, ...rest);
  const program = ts.createProgram([...files(join(root, "service")), path], options, host);
  const checker = program.getTypeChecker();
  const found: string[] = [];
  const method = (node: ts.Node) => {
    let symbol: ts.Symbol | undefined;
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const parent = node.parent;
      // Installing the console router does not obtain the method it replaces.
      if (ts.isBinaryExpression(parent) && parent.left === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return;
      symbol = checker.getTypeAtLocation(node).getNonNullableType().getSymbol();
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if (ts.isIdentifier(key) || ts.isStringLiteral(key))
        symbol = checker.getTypeAtLocation(node.parent).getProperty(key.text);
    }
    const declared = symbol?.declarations?.find(item => ts.isMethodSignature(item) || ts.isMethodDeclaration(item));
    if (!declared) return;
    const library = declared.getSourceFile().fileName;
    const name = declared.name.getText();
    if (ts.isInterfaceDeclaration(declared.parent) && declared.parent.name.text === "Console" && /(?:console|lib.dom)\.d\.ts$/.test(library) && /^(?:log|info|debug|warn|error|trace|dir|table|assert)$/.test(name)) return "console." + name;
    if (name === "write" && /(?:stream|tty|globals|net)\.d\.ts$/.test(library)) {
      const call = node.parent;
      const first = ts.isCallExpression(call) && call.expression === node ? call.arguments[0] : undefined;
      if (!first || !ts.isStringLiteral(first) || first.text !== "") return "stream.write";
    }
    if (name === "observe" && library === join(root, "service/metrics.ts")) return "observe";
  };
  for (const file of program.getRootFileNames()) {
    const ast = program.getSourceFile(file);
    if (!ast) continue;
    const where = relative(root, file);
    const visit = (node: ts.Node) => {
      const writer = method(node);
      if (writer === "observe") {
        let inside = false;
        for (let scope = node.parent; !ts.isSourceFile(scope); scope = scope.parent) {
          if (ts.isCallExpression(scope) && scope.expression.getText() === "observeLog") inside = true;
        }
        if (!inside) found.push(where + " direct observer");
      } else if (writer) found.push(where + " " + writer);
      if (ts.isCallExpression(node)) {
        const [route, callback] = node.arguments;
        const routeType = route && checker.getTypeAtLocation(route);
        if (routeType?.isStringLiteral() && routeType.value === "/metrics" && callback) {
          const handler = checker.getTypeAtLocation(callback).getCallSignatures()[0]?.declaration;
          if (!handler || !(ts.isArrowFunction(handler) || ts.isFunctionExpression(handler) || ts.isFunctionDeclaration(handler)) || !handler.body) found.push(where + " unknown metrics handler");
          else {
            const release = (expression?: ts.Expression) => {
              const declaration = expression && ts.isCallExpression(expression) && checker.getResolvedSignature(expression)?.declaration;
              const safe = declaration && ts.isFunctionDeclaration(declaration) && declaration.name?.text === "metricsResponse" &&
                declaration.getSourceFile().fileName === join(root, "service/metrics.ts");
              found.push(where + (safe ? " metricsResponse" : " unchecked metrics response"));
            };
            const returns = (body: ts.Node) => {
              if (ts.isReturnStatement(body)) release(body.expression);
              else if (!ts.isFunctionLike(body)) ts.forEachChild(body, returns);
            };
            if (ts.isBlock(handler.body)) returns(handler.body);
            else release(handler.body);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  return found.sort();
}

it("enumerates process output and both metrics responders, including indirect writers", () => {
  const root = resolve(import.meta.dirname, "..");
  const plant = [
    'import { stdout } from "node:process";',
    'import { Hono } from "hono";',
    'console.log("fixture");',
    'const indirect = console["info"]; indirect("fixture");',
    'const { write } = stdout; write("fixture");',
    'function accept(fn: (text: string) => void) { fn("fixture"); } accept(console.debug);',
    'function identity<T>(value: T) { return value; } identity(console.warn)("fixture");',
    'new Hono().get("/metrics", c => { const send = c.text; return send("fixture"); });',
    'const route = "/metrics"; const named = () => new Response("fixture"); new Hono().get(route, named);',
  ].join("\n");
  expect(outputWriters(root, plant)).toEqual([
    "service/capabilities.ts console.error", "service/log-line.ts console.log",
    "service/planted-output.mts console.info",
    // The operator's connector command, run by hand in the engine container, prints its one JSON answer (fixed codes,
    // names and listed definitions, never a secret's value) and exits. It is not the engine's log. Its audit lines for a
    // revoked or erased personal token (fixed codes, connector name, whether one person, counts) go to stderr the same way.
    "service/connectors/command.ts stream.write", "service/connectors/command.ts stream.write",
    // The egress gate's two socket writes go to the box (the CONNECT answer) and Smokescreen (the CONNECT), never to a log.
    "service/sandbox-egress/gate.ts stream.write", "service/sandbox-egress/gate.ts stream.write",
    // A Kubernetes browser session's four socket writes go to the session Pod's relay (the runner's nonce, its answer
    // to the relay's nonce, the staged files and the browser input), never to a log; the secret itself is never sent.
    "service/sandbox-runner/k8s-session.ts stream.write", "service/sandbox-runner/k8s-session.ts stream.write",
    "service/sandbox-runner/k8s-session.ts stream.write", "service/sandbox-runner/k8s-session.ts stream.write",
    "service/planted-output.mts console.log", "service/planted-output.mts stream.write",
    "service/planted-output.mts console.debug", "service/planted-output.mts console.warn",
    "service/planted-output.mts unchecked metrics response",
    "service/planted-output.mts unchecked metrics response",
  ].sort());
}, 120_000);

it("installs console routing before imports that can print", () => {
  const root = resolve(import.meta.dirname, "..");
  for (const [entry, sink, before] of [["service/main.ts", "./console-sink.ts", ["./telemetry.ts"]], ["service/token-agent/main.ts", "../console-sink.ts", ["../telemetry.ts"]], ["service/sandbox-runner/main.ts", "../console-sink.ts", []], ["service/workspace/run-fence.ts", "../console-sink.ts", []]] as const) {
    const file = ts.createSourceFile(entry, readFileSync(join(root, entry), "utf8"), ts.ScriptTarget.Latest, true);
    const imports = file.statements.filter(ts.isImportDeclaration).map(node => (node.moduleSpecifier as ts.StringLiteral).text);
    expect(imports.slice(0, imports.indexOf(sink) + 1)).toEqual([...before, sink]);
  }
});
