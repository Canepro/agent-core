import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bearerDigest } from "../../service/consumers/admin-token.ts";
import { createAdminApp, listenAdmin } from "../../service/admin/http.ts";
import type { AdminStore } from "../../service/admin/store.ts";
import type { TokenCache } from "../../service/admin/tokens.ts";
import type { Queryable } from "../../service/token-agent/state.ts";
import { driver } from "./drivers/remote.ts";
import { payload, render, unexpected } from "./output.ts";
import { problems } from "./targets.ts";

// The remote driver against the engine's real admin listener (service/admin/http.ts) over a socket: what a refused
// write prints, where the bearer may come from, and that the driver's modules load no builtin but node:fs. The routes
// used refuse before they touch the database, so no Postgres is needed. Synthetic tokens only.

const repo = resolve(import.meta.dirname, "..", "..");
const root = randomBytes(32).toString("base64url");
const stranger = randomBytes(32).toString("base64url");
let dir = "", origin = "", close: () => Promise<void> = () => Promise.resolve();

const tokenFile = (name: string, token: string, mode = 0o600): string => {
  const path = join(dir, name);
  writeFileSync(path, `${token}\n`, { mode });
  chmodSync(path, mode);
  return path;
};
const target = (source: string, admin = origin) => ({ name: "staging", team: "default-seat", driver: "remote", settings: { admin, "token-file": source } });
/** What the CLI prints for an error, both ways, as main.ts prints it. */
const printed = async (attempt: Promise<unknown>): Promise<string> => {
  const error = await attempt.then(() => undefined, (thrown: unknown) => thrown);
  const answer = unexpected(error);
  return `${render(answer, false)}\n${payload(answer)}`;
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "agent-core-remote-"));
  const tokens = { lookup: () => undefined, noteUse: () => undefined } as unknown as TokenCache;
  const app = createAdminApp({ mode: "hybrid", rootDigest: bearerDigest(root), tokens, store: {} as AdminStore, db: {} as Queryable, log: () => undefined });
  const listener = await listenAdmin(app, { host: "127.0.0.1", port: 0 }, () => undefined);
  origin = `http://127.0.0.1:${String(listener.port)}`;
  close = () => listener.close();
});
afterAll(async () => {
  await close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the remote driver", () => {
  it("prints the engine's fixed code for a refused write, with its fields, and never the bearer", async () => {
    const admin = await driver(target(tokenFile("root", root))).admin?.();
    if (admin === undefined) throw new Error("no admin client");
    const put = (options: Parameters<typeof admin.write>[2]) => printed(admin.write("PUT", ["quality", "retention"], options));
    const outputs = [
      await put({ body: { days: "thirty" }, ifMatch: 4 }),
      await put({ body: { days: 30 } }),
      await put({ body: { days: 30 }, ifMatch: 4, dryRun: true }),
      // A well-formed If-Match gets past the route's own check to the coordinator, which this listener has not started.
      await put({ body: { days: 30 }, ifMatch: 4 }),
      await printed(driver(target(tokenFile("stranger", stranger))).admin?.().then((other) => other.write("DELETE", ["tokens", "00000000-0000-4000-8000-000000000000"])) ?? Promise.resolve()),
    ];
    expect(outputs.map((output) => output.split("\n")[0])).toEqual([
      "BLOCKED   The engine answered 400: invalid-body",
      "BLOCKED   The engine answered 428: if-match-required",
      "BLOCKED   The engine answered 400: invalid-query",
      "ERROR     The engine answered 503: coordinator-unavailable",
      "BLOCKED   The engine answered 401: unauthorized",
    ]);
    expect(outputs[0]).toContain("Evidence  fields: days");
    for (const output of outputs) {
      expect(output).not.toContain(root);
      expect(output).not.toContain(stranger);
    }
    await expect(admin.get(["overview"])).resolves.toEqual({ status: 200, body: { mode: "hybrid" } });
  });

  it("takes the bearer only from an owner-only file or piped stdin, and the origin only as HTTPS or loopback with a real port", async () => {
    const codeOf = (source: string, stdin?: NodeJS.ReadableStream & { isTTY?: boolean }, admin = origin) =>
      (driver(target(source, admin), stdin).admin?.() ?? Promise.resolve()).then(() => "signed in", (error: unknown) => (error as { code?: string }).code);
    const shared = tokenFile("shared", root, 0o640);
    symlinkSync(tokenFile("private", root), join(dir, "link"));
    expect(await codeOf(shared)).toBe("token-file-not-private");
    expect(await codeOf(join(dir, "link"))).toBe("token-file-unreadable");
    // A FIFO with no writer is refused at once: the open does not block waiting for one.
    execFileSync("mkfifo", ["-m", "600", join(dir, "fifo")]);
    expect(await codeOf(join(dir, "fifo"))).toBe("token-file-unreadable");
    expect(await codeOf("-", Object.assign(Readable.from([Buffer.from(`${root}\n`)]), { isTTY: false }))).toBe("signed in");
    expect(await codeOf("-", Object.assign(Readable.from([]), { isTTY: true }))).toBe("token-stdin-terminal");
    // A token pasted where its file's path goes is not a valid target, so it is never stored in the target list.
    expect(problems(target(root), repo)).toContain("token-file");
    expect(problems(target(tokenFile("ok", root)), repo)).toEqual([]);
    // A port past 65535 is refused by the client and by the target list alike.
    expect(await codeOf(tokenFile("ok", root), undefined, "https://admin.invalid:65536")).toBe("admin-url-invalid");
    expect(problems(target(tokenFile("ok", root), "https://admin.invalid:99999"), repo)).toEqual(["admin"]);
    expect(problems(target(tokenFile("ok", root), "https://admin.invalid:65535"), repo)).toEqual([]);
  });

  it("loads only node:fs beyond its own modules, and no way to reach another builtin", () => {
    // Every module the driver can load at run time, read as TypeScript: static imports and re-exports that are not
    // type-only, side-effect imports, import() and require(). A specifier that is not a literal string cannot be
    // followed, so it fails the walk, as does any name that loads code without an import edge.
    const loaders = new Set(["getBuiltinModule", "execve", "binding", "dlopen", "createRequire"]);
    const seen = new Set<string>(), builtins = new Set<string>(), unfollowed: string[] = [];
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      const edge = (specifier: ts.Node | undefined): void => {
        if (specifier === undefined || !ts.isStringLiteralLike(specifier)) { unfollowed.push(`${file}: ${specifier?.getText(source) ?? "no specifier"}`); return; }
        if (specifier.text.startsWith(".")) visit(resolve(dirname(file), specifier.text));
        else builtins.add(specifier.text);
      };
      const walk = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword) edge(node.moduleSpecifier);
        else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && !node.isTypeOnly) edge(node.moduleSpecifier);
        else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === "require"))) edge(node.arguments[0]);
        else if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && loaders.has(node.text)) unfollowed.push(`${file}: ${node.text}`);
        ts.forEachChild(node, walk);
      };
      walk(source);
    };
    visit(join(import.meta.dirname, "drivers", "remote.ts"));
    expect(unfollowed).toEqual([]);
    expect([...builtins].sort()).toEqual(["node:fs"]);
  });
});
