import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

// Every place a model is built and every place a credential is revealed, read from source independently of
// the code under test. A new site anywhere, inside the model consumer or outside it, fails until it is listed
// here.
const repo = resolve(import.meta.dirname, "../..");
function sources(dir: string): string[] {
  return readdirSync(resolve(repo, dir), { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "test" || entry.name === "node_modules" ? [] : sources(path);
    return path.endsWith(".ts") && !path.endsWith(".test.ts") ? [path] : [];
  });
}
function owner(node: ts.Node): string {
  for (let parent = node.parent; !ts.isSourceFile(parent); parent = parent.parent) {
    if ((ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) && parent.name) return parent.name.getText();
    if (ts.isVariableDeclaration(parent) && parent.initializer && (ts.isArrowFunction(parent.initializer) || ts.isFunctionExpression(parent.initializer)))
      return parent.name.getText();
  }
  return "(module)";
}
const providerPackage = /^(?:ai|openai|@ai-sdk\/.*|@openrouter\/.*|@anthropic-ai\/.*)$/;
function census(path: string, source: string) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const site = (kind: string, node: ts.Node, detail = "") => found.push([kind, path, owner(node), detail].filter(Boolean).join(" "));
  function visit(node: ts.Node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const from = node.moduleSpecifier.text;
      const values = node.importClause && node.importClause.phaseModifier !== ts.SyntaxKind.TypeKeyword
        ? [...(node.importClause.name ? [node.importClause.name.text] : []),
          ...(node.importClause.namedBindings && ts.isNamedImports(node.importClause.namedBindings)
            ? node.importClause.namedBindings.elements.filter(e => !e.isTypeOnly).map(e => e.name.text)
            : node.importClause.namedBindings ? ["*"] : [])]
        : [];
      if ((from === "@mastra/core/llm" || providerPackage.test(from)) && values.length > 0) site("provider-import", node, from + ":" + values.sort().join(","));
    }
    if (ts.isNewExpression(node)) {
      const name = node.expression.getText(file);
      if (name.endsWith("LanguageModel")) site("model", node, name);
      if (name === "Agent") site("agent", node);
    }
    if (ts.isCallExpression(node)) {
      const name = node.expression.getText(file);
      if (name === "routerModel") site("router", node, node.arguments.length === 2 ? "with handoff" : "without handoff");
      if (name === "reveal") site("reveal", node, node.arguments.map(a => a.getText(file)).join(","));
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return found;
}

it("lists every model construction and every credential reveal, and fails on a new one", () => {
  const actual = ["service", "tools/token-app/src"].flatMap(sources).flatMap(path => census(path, readFileSync(resolve(repo, path), "utf8")));
  expect(actual.sort()).toEqual([
    "model service/consumers/model.ts routerModel ModelRouterLanguageModel",
    "provider-import service/consumers/model.ts (module) @mastra/core/llm:ModelRouterLanguageModel",
    // Mastra's models.dev capability lookup (whether a model reads images): it builds no model and reads no key.
    "provider-import service/token-agent/spec.ts (module) @mastra/core/llm:modelSupportsAttachments",
    // Mastra's models.dev labels for a provider's model list: it builds no model and reads no key.
    "provider-import service/model-labels.ts (module) @mastra/core/llm:getModelReasoningOptions,getProviderConfig,modelSupportsAttachments,modelSupportsStructuredOutput,modelSupportsTemperature",
    "router service/consumers/model.ts configuredModel without handoff",
    "router service/model-route.ts dispatchModel without handoff",
    "agent service/agent.ts createAgent",
    "reveal service/consumers/model.ts transport currentKey(route.credential)",
    // A route's key on its unpaid check, and an administrator's provider key on its model list read: one header helper.
    "reveal service/consumers/model.ts keyHeaders key",
    // Admin secrets: sealed into Postgres and fingerprinted, revealed only in their approved consumer.
    "reveal service/consumers/admin-secret.ts sealAdminSecret value",
    "reveal service/consumers/admin-secret.ts slotFingerprint value",
    // The admin listener's app secret and a minted token's one delivery (service/admin/http.ts).
    "reveal service/consumers/admin-token.ts adminAppKey secret",
    // The operator's bearer on the CLI admin client's requests (service/admin-client/).
    "reveal service/consumers/admin-api.ts adminFetch token",
    "reveal service/consumers/admin-api.ts bearerFits token",
    "reveal service/consumers/admin-api.ts open value",
    "reveal service/consumers/admin-api.ts sameBearer one",
    "reveal service/consumers/admin-api.ts sameBearer other",
    "reveal service/consumers/admin-token.ts verify secret",
    "reveal service/consumers/admin-token.ts mintedTokenBody token",
    "reveal service/consumers/admin-token.ts sameAs other",
    "reveal service/consumers/admin-token.ts sameAs secret",
    "reveal service/consumers/connector.ts connectorUrl secret",
    "reveal service/consumers/connector.ts credentialFingerprint credential.token",
    "reveal service/consumers/connector.ts credentialFingerprint credential.url",
    "reveal service/consumers/connector.ts protectConnectorUrl value",
    "reveal service/consumers/connector.ts setConnectorCredential secret",
    "reveal service/consumers/connector.ts wholeAddress secret",
    "reveal service/consumers/github.ts githubReader token",
    "reveal service/consumers/github.ts probeGitHubRateLimit token",
    "reveal service/consumers/jira.ts jiraAuthorization settings.apiToken",
    "reveal service/consumers/seat-source.ts execute options.token",
    // Personal sign-in, refresh, revocation and storage. GitHub verifies the account at its fixed email endpoint.
    "reveal service/consumers/personal-token.ts client secret",
    "reveal service/consumers/personal-token.ts exchangeCode input.verifier",
    "reveal service/consumers/personal-token.ts githubAccount access",
    "reveal service/consumers/personal-token.ts refreshGrant refresh",
    "reveal service/consumers/personal-token.ts revokeAtIssuer secret",
    "reveal service/consumers/personal-token.ts revokeAtIssuer secret",
    "reveal service/consumers/personal-token.ts revokeAtIssuer token",
    "reveal service/consumers/personal-token.ts sealPersonalToken value",
    // The token route's bot token and relay secret, revealed only in its approved consumer (service/token-agent/).
    "reveal service/consumers/rocketchat-token.ts credentialed options.token",
    "reveal service/consumers/rocketchat-token.ts relayPersonKey secret",
    "reveal service/consumers/rocketchat-token.ts relaySigner secret",
    "reveal service/consumers/rocketchat-token.ts relayVerifier secret",
    "reveal service/consumers/rocketchat-token.ts rocketChatToken options.token",
    "reveal service/consumers/rocketchat-token.ts tokenEquality token",
    "reveal service/consumers/web-search.ts braveSearchSender credential",
    "reveal service/consumers/web-search.ts tavilySearchSender credential",
    // The matcher's own read of each registered value, at registration; it sends nothing (design 2b section 1).
    "reveal service/secrets/registered.ts plainValues value",
    // Route admission compares the model keys read with each route's provider and model id; it sends nothing.
    "reveal service/secrets/registered.ts holdsCredential credential",
  ].sort());
});
