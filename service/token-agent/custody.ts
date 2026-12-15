import type { Config } from "../config.ts";
import { sealedFile } from "../consumers/rocketchat-token.ts";
import { agentRegistration, publishInstallation } from "../secrets/registered.ts";
import type { Secret } from "../secrets/types.ts";

// What the token host (main.ts) does at start to keep its secrets where they belong. Every bot token goes to
// Rocket.Chat in a header and in the live login, so TOKEN_AGENT_RC_URL must be https unless
// TOKEN_AGENT_RC_PLAIN_HTTP names its exact origin, as AGENT_CORE_MODEL_PLAIN_HTTP does for a model address; the
// live connection's scheme follows it (ddp.ts: https to wss, http to ws). The host's model, GitHub, Jira and web
// search keys are registered with the secret scanner before any answer, as the bot tokens, page bearer and relay
// secret are, so a pasted key is refused and never logged. A person's key in the question log and votes comes from
// TOKEN_AGENT_PERSON_KEY_FILE when it is set, a 0600 file that stays on the engine host, or else from the relay
// secret, whose copy in Rocket.Chat's app settings could then match those keys to people.

type Env = Readonly<Record<string, string | undefined>>;

/** TOKEN_AGENT_RC_URL, checked: https, or plain http to the one origin TOKEN_AGENT_RC_PLAIN_HTTP names exactly. */
export function rocketChatUrl(env: Env): string {
  const text = env["TOKEN_AGENT_RC_URL"];
  if (text === undefined || text === "") throw new Error("setting-missing: TOKEN_AGENT_RC_URL");
  const plain = env["TOKEN_AGENT_RC_PLAIN_HTTP"] ?? "";
  let url: URL;
  try { url = new URL(text); } catch { throw new Error("setting-invalid: TOKEN_AGENT_RC_URL"); }
  if (url.username !== "" || url.password !== "") throw new Error("setting-invalid: TOKEN_AGENT_RC_URL");
  if (url.protocol === "https:") {
    if (plain !== "") throw new Error("setting-invalid: TOKEN_AGENT_RC_PLAIN_HTTP");
    return text;
  }
  if (url.protocol === "http:" && plain === url.origin) return text;
  throw new Error(plain === "" ? "setting-invalid: TOKEN_AGENT_RC_URL" : "setting-invalid: TOKEN_AGENT_RC_PLAIN_HTTP");
}

/** The host's own provider keys, registered with the secret scanner; a key it cannot hold stops the start. */
export function registerHostCredentials(config: Config): void {
  publishInstallation([agentRegistration("token-host", config)], true);
}

/** The secret a person's key derives from: TOKEN_AGENT_PERSON_KEY_FILE's 0600 file when set, else the relay secret. */
export function personKeySecret(env: Env, relaySecret: Secret): Secret {
  const file = env["TOKEN_AGENT_PERSON_KEY_FILE"];
  return file === undefined || file === "" ? relaySecret : sealedFile(file, "token-person-key");
}
