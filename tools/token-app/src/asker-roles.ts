import { HttpStatusCode, type ILogger } from "@rocket.chat/apps-engine/definition/accessors";
import type { IApiEndpoint } from "@rocket.chat/apps-engine/definition/api";
import { idPattern } from "./relay.ts";
import { answer, signedEndpoint } from "./signed-endpoint.ts";

// POST /asker-roles: the engine asks for one user's roles, type, whether
// the account is active and whether it is federated, which a bot token's
// users.info leaves out unless the bot holds view-full-other-user-info
// (service/token-agent/relay-roles.ts). The app reads them through its own
// user.read permission, so no bot is ever granted that wider permission. The
// request must carry the relay secret's signature, a fresh timestamp and a
// nonce taken once. The answer is only `{ found, roles, type, active,
// federated }`: never a name, username, email, phone, custom field or token.
// Refusals log fixed words only.

/** The body, exactly `{ nonce, userId }` with valid values, or undefined. */
function shape(body: Record<string, unknown>): { userId: string } | undefined {
  if (Object.keys(body).some((key) => key !== "nonce" && key !== "userId")) return undefined;
  const { userId } = body;
  if (typeof userId !== "string" || !idPattern.test(userId)) return undefined;
  return { userId };
}

/** The POST /asker-roles endpoint, with its replay cache. */
export function askerRolesEndpoint(logger: () => ILogger): IApiEndpoint {
  return signedEndpoint("asker-roles", logger, 16 * 1024, shape, async (asked, read, refused) => {
    // A read that fails is no answer: the engine then refuses the asker as unavailable, never as found.
    const user: unknown = await read.getUserReader().getById(asked.userId);
    if (user === undefined || user === null) return answer(HttpStatusCode.OK, { found: false });
    if ((user as { id?: unknown }).id !== asked.userId) return answer(HttpStatusCode.OK, { found: false });
    const facts = accountFacts(user);
    // Roles or a type that cannot be read are never sent as none: the engine refuses the asker instead.
    if (facts === undefined) return refused(HttpStatusCode.INTERNAL_SERVER_ERROR, "user");
    return answer(HttpStatusCode.OK, { found: true, ...facts });
  });
}

/**
 * A Rocket.Chat user's roles, type, whether it is active and whether it is federated, or undefined when its roles or
 * type cannot be read. Only whether the account is federated, never the username it is read from (a federated one has
 * a colon). The engine's checks and the app's admin command read an account by these four facts alone.
 */
export function accountFacts(user: unknown): { roles: string[]; type: string; active: boolean; federated: boolean } | undefined {
  const { roles, type, isEnabled, federated, isFederated, username } = user as { roles?: unknown; type?: unknown; isEnabled?: unknown; federated?: unknown; isFederated?: unknown; username?: unknown };
  if (!Array.isArray(roles) || typeof type !== "string") return undefined;
  const remote = federated === true || isFederated === true || (typeof username === "string" && username.includes(":"));
  return { roles: roles.filter((role): role is string => typeof role === "string"), type, active: isEnabled === true, federated: remote };
}
