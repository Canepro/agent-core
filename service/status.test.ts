import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { statusFacts, versions } from "./status.ts";

// The facts behind `/<command> status` (ADR 0044): the versions the image
// carries, and the shape check every field passes before the app sees it.
// All values are synthetic.

const scratch = mkdtempSync(join(tmpdir(), "agent-core-status-"));
afterAll(() => { rmSync(scratch, { recursive: true, force: true }); });

describe("the versions beside the service", () => {
  it("reads the release from version.txt and the app version from tools/token-app/app.json", () => {
    const root = join(scratch, "image");
    mkdirSync(join(root, "tools", "token-app"), { recursive: true });
    writeFileSync(join(root, "version.txt"), "0.4.1\n");
    writeFileSync(join(root, "tools", "token-app", "app.json"), JSON.stringify({ version: "1.8.0", classFile: "TokenRelayApp.ts" }));
    expect(versions(root)).toEqual({ version: "0.4.1", appVersion: "1.8.0" });
  });

  it("leaves out a version whose file is missing or holds anything but a version", () => {
    const root = join(scratch, "odd");
    mkdirSync(join(root, "tools", "token-app"), { recursive: true });
    writeFileSync(join(root, "version.txt"), "0.4.1 https://example.invalid\n");
    writeFileSync(join(root, "tools", "token-app", "app.json"), "not json");
    expect(versions(root)).toEqual({});
    expect(versions(join(scratch, "nowhere"))).toEqual({});
  });

  it("finds this checkout's own files by default", () => {
    expect(versions()).toEqual({ version: expect.stringMatching(/^\d+\.\d+\.\d+$/) as unknown, appVersion: expect.stringMatching(/^\d+\.\d+\.\d+$/) as unknown });
  });
});

describe("the status facts", () => {
  it("keeps a model id's provider and drops the rest when it holds an AWS ARN with its account id", () => {
    const facts = statusFacts({ model: "amazon-bedrock/arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.anthropic.claude", modelDataPolicy: "provider-attested" }, undefined);
    expect(facts.model).toBe("amazon-bedrock");
    expect(facts.dataPolicy).toBeNull();
  });

  it("drops a connection detail that holds a URL, a host, an address or a token, and keeps the state", () => {
    const facts = statusFacts({}, { connections: {
      model: { status: "degraded", detail: "OpenRouter refused the credential (HTTP 401)" },
      github: { status: "degraded", detail: "fetch failed for https://api.example.invalid/x" },
      jira: { status: "degraded", detail: "could not reach synthetic-site.atlassian.net" },
      zohoDesk: { status: "degraded", detail: "refused for ops.person@customer.invalid" },
      zohoCrm: { status: "degraded", detail: "token 1000abcdef0123456789abcdef0123 refused" },
      database: { status: "degraded", detail: "account 123456789012 refused" },
      rocketchat: { status: "ok" },
      "zoho-desk": { status: "ok" },
      odd: { status: "broken" as never },
    } });
    expect(facts.connections).toEqual({
      model: { status: "degraded", detail: "OpenRouter refused the credential (HTTP 401)" },
      github: { status: "degraded" },
      jira: { status: "degraded" },
      zohoDesk: { status: "degraded" },
      zohoCrm: { status: "degraded" },
      database: { status: "degraded" },
      rocketchat: { status: "ok" },
    });
    expect(facts.status).toBe("degraded");
  });

  it("answers null for every fact the health check lacks, and lists the public docs only when the team reads them", () => {
    expect(statusFacts({}, undefined)).toEqual({ team: null, version: null, appVersion: null, model: null, dataPolicy: null, skillsCommit: null, memoryRetentionDays: null, questionLimits: null, status: "ok", connections: {}, warnings: [] });
    expect(statusFacts({ publicDocs: true }, { connections: {} }).connections).toEqual({ docs: { status: "unchecked" } });
  });

  it("passes on a connection no tool of the team uses as off, and stays ok", () => {
    const facts = statusFacts({}, { connections: { model: { status: "ok" }, jira: { status: "off", detail: "no tool of this team uses it" } } });
    expect(facts.connections).toEqual({ model: { status: "ok" }, jira: { status: "off", detail: "no tool of this team uses it" } });
    expect(facts.status).toBe("ok");
  });
});
