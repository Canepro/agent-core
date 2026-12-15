import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { inspect } from "node:util";
import { connectionProbes } from "../health.ts";
import { seal } from "./types.ts";

const root = resolve(import.meta.dirname, "..");
// registered.ts reads each configured credential once, to build the matcher the exits scan with; it sends nothing.
// consumers/health.ts and the health.ts probe exception are deleted by the step 2c §4.7 join.
// consumers/rocketchat-token.ts holds the token agent's bot token and relay secret (service/token-agent/).
// consumers/admin-secret.ts seals, opens and fingerprints the admin credential slots (ADR 0079); it sends nothing.
// consumers/personal-token.ts seals and opens personal connector tokens (decision 542); it sends nothing.
// consumers/admin-token.ts hashes the admin root token, checks the relay app's admin signature and delivers a minted token once.
// consumers/admin-api.ts puts the operator's bearer on the CLI admin client's requests (service/admin-client/).
const namedConsumers = new Set(["consumers/model.ts", "consumers/github.ts", "consumers/jira.ts", "consumers/seat-source.ts", "consumers/connector.ts", "consumers/web-search.ts", "consumers/rocketchat-token.ts", "consumers/admin-secret.ts", "consumers/personal-token.ts", "consumers/admin-token.ts", "consumers/admin-api.ts", "secrets/registered.ts"]);
// sandbox-runner/k8s-http.ts sends the runner's own ServiceAccount token to the Kubernetes API in an Authorization
// header; it runs in the runner process and registers the token with the log scanner. It may name that header and
// nothing else: the plaintext import and the engine credential fields stay closed to it.
const headerOnly = new Set(["sandbox-runner/k8s-http.ts"]);
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "test" ? [] : sources(file);
    return file.endsWith(".ts") && !file.endsWith(".test.ts") ? [file] : [];
  });
}
function violations(path: string, source: string) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const failures: string[] = [];
  const auth = /^(?:authorization|proxy-authorization|x-api-key|api-key|x-auth-token|x-goog-api-key|x-subscription-token)$/i;
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) && node.text.startsWith(".")) {
      const target = relative(root, resolve(root, dirname(path), node.text)).replace(/\.(?:js|ts)$/, "");
      if (target === "secrets/reveal" && !namedConsumers.has(path)) {
        const reexport = node.parent;
        const safe = path === "secrets/types.ts" && ts.isExportDeclaration(reexport) && reexport.exportClause
          && ts.isNamedExports(reexport.exportClause) && reexport.exportClause.elements.every(e => ["Secret", "seal"].includes((e.propertyName ?? e.name).text));
        if (!safe) failures.push("plaintext import");
      }
      if (target === "consumers/health") failures.push("probe exception import");
    }
    if (ts.isIdentifier(node) && node.text === "connectionProbes" && !["health.ts"].includes(path)) failures.push("direct probe access");
    if (ts.isIdentifier(node) && node.text === "jiraAuthorization" && !["tools/jira.ts", "consumers/jira.ts"].includes(path)) failures.push("probe header access");
    if (ts.isIdentifier(node) && node.text === "setConnectorCredential" && !["connectors/secret.ts", "consumers/connector.ts"].includes(path)) failures.push("connector header access");
    if (ts.isNewExpression(node) && node.expression.getText(file) === "ModelRouterLanguageModel" && path !== "consumers/model.ts") failures.push("unmediated model");
    if (!namedConsumers.has(path)) {
      if (path !== "config.ts" && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) &&
          /^(?:apiKey|apiToken|clientSecret|refreshToken)$/.test(node.text)) failures.push("credential field access");
      if (ts.isPropertyAccessExpression(node) && node.name.text === "token" && node.expression.getText(file).endsWith(".github")) {
        const permittedPresence = path === "tools/catalogue.ts" && ts.isBinaryExpression(node.parent) && node.parent.right.getText(file) === "undefined";
        const argument = ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ? node.parent.parent : node.parent;
        const permittedReader = path === "tools/index.ts" && ts.isPropertyAssignment(argument) && ts.isObjectLiteralExpression(argument.parent)
          && ts.isCallExpression(argument.parent.parent) && argument.parent.parent.expression.getText(file) === "githubTools";
        if (!permittedPresence && !permittedReader) failures.push("github credential access");
      }
      // Deny the header name itself, including aliases, object keys, Headers setters and tuple initializers.
      // Reading the inbound operator header is a separate credential and never constructs an outbound header.
      const inbound = ts.isStringLiteral(node) && ts.isCallExpression(node.parent) &&
        ts.isPropertyAccessExpression(node.parent.expression) && node.parent.expression.name.text === "get";
      if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && auth.test(node.text) && !inbound && !headerOnly.has(path)) failures.push("credential header");
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return failures;
}

it("keeps plaintext and outbound credential headers strictly inside the named consumers with zero health exception", () => {
  const failures = sources(root).flatMap(file => violations(relative(root, file), readFileSync(file, "utf8")).map(reason => [relative(root, file), reason]));
  expect(failures).toEqual([]);
  for (const example of ['const h = { Authorization: value }', 'headers.set("x-api-key", v)', 'const k = "authorization"; const h = { [k]: v }',
    'import { reveal as open } from "../secrets/reveal.ts"', 'export * from "../secrets/reveal.ts"', 'await import("../consumers/health.ts")', 'const h = { arbitrary: cfg.model.apiKey }', 'const { apiToken: raw } = cfg.jira', 'new ModelRouterLanguageModel(route)', 'setConnectorCredential(h, "bearer", s)']) {
    expect(violations("tools/new.ts", example).length).toBeGreaterThan(0);
  }
  expect(violations("health.ts", 'function connectionProbes() { return { authorization: key } }')).toContain("credential header");
  expect(violations("sandbox-runner/k8s-http.ts", 'const h = { authorization: value }')).toEqual([]);
  expect(violations("sandbox-runner/k8s-http.ts", 'import { reveal } from "../secrets/reveal.ts"')).toContain("plaintext import");
  expect(violations("sandbox-runner/k8s-http.ts", 'const k = cfg.model.apiKey')).toContain("credential field access");
});
it("keeps a sealed credential opaque under logging, serialization, interpolation and object copying", () => {
  const raw = randomUUID();
  const secret = seal(raw);
  for (const view of [String(secret), inspect(secret, { showHidden: true }), JSON.stringify(secret), JSON.stringify(Object.fromEntries(Object.entries(secret)))]) {
    expect(view.includes(raw)).toBe(false);
  }
});

it("sends unpaid connection-probe headers through the named consumers without a paid completion probe", async () => {
  const raw = randomUUID();
  const key = seal(raw);
  const received = new Map<string, string | null>();
  const probes = connectionProbes({
    model: { id: "example", provider: "openrouter", apiKey: "engine-managed", credential: key }, github: { token: "engine-managed", credential: key, repositories: [] },
    jira: { apiUrl: "https://example.invalid", siteUrl: "https://example.invalid", email: "fixture", apiToken: key },
    appUrl: "https://example.invalid", appSecret: "unused",
  }, async (input, init) => {
    received.set(new URL(input instanceof Request ? input.url : input.toString()).pathname, new Headers(init?.headers).get("authorization"));
    return Response.json({ data: { limit_remaining: 2 } });
  }, { oneOrNone: () => Promise.resolve({}) }, { name: "team", tools: ["github_search_code", "jira_search"] });
  for (const name of ["model", "github", "jira"]) await probes[name]?.();
  for (const path of ["/api/v1/key", "/rate_limit"])
    expect(received.get(path) === "Bearer " + raw).toBe(true);
  expect(received.has("/api/v1/chat/completions")).toBe(false);
  expect(received.get("/rest/api/3/myself") === "Basic " + Buffer.from("fixture:" + raw).toString("base64")).toBe(true);
});
