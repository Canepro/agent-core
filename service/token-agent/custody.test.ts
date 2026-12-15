import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config.ts";
import { relayPersonKey } from "../consumers/rocketchat-token.ts";
import { currentMatcher } from "../secrets/registered.ts";
import { seal } from "../secrets/types.ts";
import { personKeySecret, registerHostCredentials, rocketChatUrl } from "./custody.ts";

// The token host's start-up custody (custody.ts): the bot tokens' wire to Rocket.Chat, the host's provider keys in
// the secret scanner, and the person key's own file. All values and addresses are synthetic.

describe("the token host's secret custody at start", () => {
  it("sends bot tokens to Rocket.Chat over https, or plain http only to the one origin the operator names", () => {
    expect(rocketChatUrl({ TOKEN_AGENT_RC_URL: "https://chat.example.invalid" })).toBe("https://chat.example.invalid");
    expect(rocketChatUrl({ TOKEN_AGENT_RC_URL: "http://chat-local:3000", TOKEN_AGENT_RC_PLAIN_HTTP: "http://chat-local:3000" })).toBe("http://chat-local:3000");
    expect(() => rocketChatUrl({})).toThrow("setting-missing: TOKEN_AGENT_RC_URL");
    expect(() => rocketChatUrl({ TOKEN_AGENT_RC_URL: "http://chat-local:3000" })).toThrow("setting-invalid: TOKEN_AGENT_RC_URL");
    for (const [url, plain] of [["http://chat-local:3000", "http://chat-local:3001"], ["http://chat-local:3000", "http://other.invalid:3000"], ["https://chat.example.invalid", "https://chat.example.invalid"]] as const) {
      expect(() => rocketChatUrl({ TOKEN_AGENT_RC_URL: url, TOKEN_AGENT_RC_PLAIN_HTTP: plain })).toThrow("setting-invalid: TOKEN_AGENT_RC_PLAIN_HTTP");
    }
    for (const url of ["ws://chat.example.invalid", "https://user:pass@chat.example.invalid", "not a url"]) expect(() => rocketChatUrl({ TOKEN_AGENT_RC_URL: url })).toThrow("setting-invalid: TOKEN_AGENT_RC_URL");
  });

  it("registers the host's model and GitHub keys with the scanner, so a pasted key is withheld", () => {
    const keys = { model: "synthetic-host-router-key-0001", github: "synthetic-host-github-key-0002" };
    const config = loadConfig({
      AGENT_CORE_DATABASE_URL: "postgres://db.invalid/agent", AGENT_CORE_ROCKETCHAT_APP_SECRET: "synthetic-shared-value", AGENT_CORE_ROCKETCHAT_APP_URL: "http://app.invalid",
      AGENT_CORE_OPENROUTER_API_KEY: keys.model, AGENT_CORE_GITHUB_TOKEN: keys.github,
    });
    const withheld = () => Object.values(keys).map((key) => currentMatcher().has(Buffer.from(`pasted ${key} here`)));
    expect(withheld()).toEqual([false, false]);
    registerHostCredentials(config);
    expect(withheld()).toEqual([true, true]);
  });

  it("derives a person's key from TOKEN_AGENT_PERSON_KEY_FILE when set, a 0600 file, and from the relay secret when not", () => {
    const relay = seal("synthetic-relay-secret-value-0123456789");
    const dir = mkdtempSync(join(tmpdir(), "token-custody-"));
    try {
      const file = join(dir, "person-key");
      writeFileSync(file, "synthetic-person-key-value-0123456789\n", { mode: 0o644 });
      expect(() => personKeySecret({ TOKEN_AGENT_PERSON_KEY_FILE: file }, relay)).toThrow("token-agent-secret-file-open");
      chmodSync(file, 0o600);
      const own = relayPersonKey(personKeySecret({ TOKEN_AGENT_PERSON_KEY_FILE: file }, relay))("user-asker-1");
      const fromRelay = relayPersonKey(personKeySecret({}, relay))("user-asker-1");
      expect(fromRelay).toBe(relayPersonKey(relay)("user-asker-1"));
      expect(own).not.toBe(fromRelay);
      expect(currentMatcher().has(Buffer.from("log synthetic-person-key-value-0123456789"))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
