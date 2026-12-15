import type { PersonalSignInFlow } from "../connectors/personal-signin.ts";
import { connectionId } from "../contract/connections.ts";
import type { Block, RocketChatTransport } from "./transport.ts";
import { personalDisconnectActionId } from "./wire.ts";

interface Owner { userId: string; roomId: string }
export interface DisconnectClick extends Owner { agentId: string; registrationId: string; replyId: string }

function connectionCommand(text: string, username: string, registrations: () => Map<string, string>) {
  const line = text.trim();
  const command = line.startsWith(`@${username} `) ? line.slice(username.length + 2).trimStart() : line;
  if (/^my connections$/i.test(command)) return { kind: "list" } as const;
  const name = connectionId.safeParse(/^disconnect[ \t]+(\S+)$/i.exec(command)?.[1]);
  if (!name.success) return undefined;
  // Only a registered name is an instruction. Keep ordinary support questions in the conversation.
  try {
    if (!Array.from(registrations().values()).includes(name.data)) return undefined;
  } catch {
    // Handle the failure in the guarded account path. Never ask the model to report a sign-out.
    return { kind: "disconnect", name: name.data, unavailable: true } as const;
  }
  return { kind: "disconnect", name: name.data } as const;
}

/** One agent's latest list for each person. Only the engine keeps the binding ids. Like Allow, a restart
 * forgets the cards. A fresh list always works, and no old click can disconnect a replacement sign-in. */
export function personalConnections(agentId: string, appId: string, signIn: PersonalSignInFlow, registrations: () => Map<string, string>) {
  const cards = new Map<string, { roomId: string; replyId: string; bindings: Map<string, string> }>();

  async function disconnect(event: DisconnectClick, current: () => boolean) {
    const card = cards.get(event.userId);
    const tokenId = card?.bindings.get(event.registrationId);
    if (!card || !tokenId || event.agentId !== agentId || card.roomId !== event.roomId || card.replyId !== event.replyId) return false;
    const ended = await signIn.disconnect(event, tokenId, () => current() && cards.get(event.userId) === card && registrations().has(event.registrationId));
    if (ended && cards.get(event.userId) === card) {
      card.bindings.delete(event.registrationId);
      if (!card.bindings.size) cards.delete(event.userId);
    }
    return ended;
  }

  async function answer({ roomId, userId }: Owner, command: NonNullable<ReturnType<typeof connectionCommand>>,
    transport: RocketChatTransport, current: () => boolean) {
    if ("unavailable" in command) throw new Error("connector-registry-unreadable");
    const names = registrations();
    const bindings = await signIn.bindings(agentId, userId, [...names.keys()]);
    if (!current()) return;
    const say = (msg: string) => transport.send({ rid: roomId, msg });
    if (command.kind === "disconnect") {
      const name = command.name;
      const registrationId = [...names].find(([, value]) => value === name)?.[0];
      const tokenId = registrationId && bindings.get(registrationId);
      const ended = registrationId && tokenId && await signIn.disconnect({ agentId, userId, registrationId }, tokenId,
        () => current() && registrations().get(registrationId) === name);
      if (current()) return say(ended ? `Disconnected ${name} for all agents.` : 'No matching connection here. Send "my connections" to check.');
      return;
    }

    const lines: string[] = [], blocks: Block[] = [];
    for (const [registrationId, name] of names) {
      if (!bindings.has(registrationId)) continue;
      const text = `Connected to ${name}. To end this sign-in for all agents, send "disconnect ${name}" or choose Disconnect.`;
      const button = { appId, blockId: `disconnect-${registrationId}` };
      lines.push(text);
      blocks.push({ type: "section", text: { type: "plain_text", text, emoji: false } },
        { type: "actions", ...button, elements: [{ type: "button", ...button, actionId: personalDisconnectActionId,
          text: { type: "plain_text", text: "Disconnect" }, value: `${agentId}:${registrationId}` }] });
    }
    if (!lines.length) {
      cards.delete(userId);
      return say("You have no personal connections with this agent.");
    }
    const posted = await transport.send({ rid: roomId, msg: lines.join("\n"), blocks });
    cards.set(userId, { roomId, replyId: posted.id, bindings });
  }

  return { disconnect, answer, command: (text: string, username: string) => connectionCommand(text, username, registrations) };
}

export type PersonalConnections = ReturnType<typeof personalConnections>;
