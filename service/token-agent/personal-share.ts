import { randomUUID } from "node:crypto";
import { ownDirect } from "../connectors/personal-signin.ts";
import { classifyError } from "../failures.ts";
import { sha256 } from "../workspace/call.ts";
import { inert } from "./approval-blocks.ts";
import { postgresTaintStore, type TaintStore } from "./data-guard.ts";
import type { TokenAgent } from "./model.ts";
import { agentRefusal, askerRefusal, roomRefusal } from "./policy.ts";
import type { AskerRoles } from "./relay-roles.ts";
import type { RelayUpdate } from "./relay-update.ts";
import { identifier, type AskedRoom, type Queryable } from "./state.ts";
import { type RocketChatTransport, TokenRefused } from "./transport.ts";
import { personalShareActionId } from "./wire.ts";

export interface ShareClick { agentId: string; shareId: string; roomId: string; replyId: string; userId: string }

const outcomes = {
  shared: "Shared in the room.",
  expired: "This Share button has expired.",
  used: "This Share button has already been used.",
  changed: "The answer has changed. It was not shared.",
  left: "You are no longer in the room.",
  unavailable: "Sharing is unavailable.",
};

export function personalShares(db: Queryable, schema: string, taint: Pick<TaintStore, "getAny" | "record"> = postgresTaintStore(db, schema)) {
  const s = identifier(schema);
  const table = `${s}.personal_answer_shares`;

  async function init() {
    await db.query(`create table if not exists ${table} (
      share_id uuid primary key, agent_id text not null, user_id text not null, room_id text not null, thread_id text,
      dm_room_id text not null, answer_message_id text not null, share_message_id text not null, answer_sha256 text not null,
      created_at timestamptz not null default now(), expires_at timestamptz not null, used_at timestamptz)`);
    await db.query(`create index if not exists personal_answer_shares_expires_idx on ${table} (expires_at)`);
  }

  function dailyCleanup(log: (line: Record<string, unknown>) => void) {
    let pending: Promise<void> | undefined;
    const sweep = () => {
      pending ??= db.query(`delete from ${table} where expires_at <= now()`)
        .then(() => undefined, (error: unknown) => { log({ event: "personal-share-sweep-failed", ...classifyError(error).log }); })
        .finally(() => { pending = undefined; });
    };
    const timer = setInterval(sweep, 86_400_000);
    timer.unref();
    sweep();
    return { async stop() { clearInterval(timer); await pending; } };
  }

  /** A single indexed read, even for several tools of several connectors. No token is opened. */
  async function connected(agentId: string, userId: string, registrations: string[]) {
    if (!registrations.length) return false;
    const { rows } = await db.query(`select 1 from ${s}.connector_personal_tokens
      where registration_id=any($1::uuid[]) and user_id=$2 and revoked_at is null and $3=any(allowed_agent_ids) limit 1`,
    [registrations, userId, agentId]);
    return rows.length !== 0;
  }

  async function offer(transport: RocketChatTransport, agent: TokenAgent, appId: string, minutes: number, userId: string,
    origin: AskedRoom, dm: string, delivered: { id: string; msg: string }) {
    if (!await ownDirect(transport, agent.userId, userId, dm)) return "not-own-dm";
    const answer = await transport.getMessage(delivered.id);
    if (answer?._id !== delivered.id || answer.rid !== dm || answer.u._id !== agent.userId || answer.msg !== delivered.msg) return "answer-mismatch";
    // Bind the id before the button is visible. A failed send leaves an unusable row for the daily cleanup.
    const shareId = randomUUID(), id = randomUUID().replaceAll("-", "").slice(0, 17);
    await db.query(`insert into ${table}
      (share_id, agent_id, user_id, room_id, thread_id, dm_room_id, answer_message_id, share_message_id, answer_sha256, expires_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,now()+make_interval(mins => $10))`,
    [shareId, agent.agentId, userId, origin.roomId, origin.threadId ?? null, dm, answer._id, id, sha256(answer.msg), minutes]);
    const button = { appId, blockId: personalShareActionId };
    await transport.send({ id, rid: dm, msg: "Share in this room", blocks: [
      { type: "actions", ...button, elements: [{ type: "button", ...button, actionId: personalShareActionId,
        text: { type: "plain_text", text: "Share in this room" }, value: `${agent.agentId}:${shareId}` }] },
    ] });
  }

  /** Claim only the matching card. Return the work the presence tracks separately from the relay response. */
  async function claim(event: ShareClick, current: () => TokenAgent, transport: RocketChatTransport, roles: AskerRoles,
    relay: RelayUpdate, signal: AbortSignal, onTokenRefused: () => void, log: (line: Record<string, unknown>) => void,
    roomCeiling?: () => readonly string[] | undefined) {
    const { shareId, agentId, userId, roomId: dm, replyId } = event;
    const key = "share_id=$1 and agent_id=$2 and user_id=$3 and dm_room_id=$4 and share_message_id=$5";
    const values = [shareId, agentId, userId, dm, replyId];
    if (signal.aborted) return undefined;
    const { rows: [row] } = await db.query(`update ${table} set used_at=now() where ${key} and used_at is null and expires_at>now()
      returning room_id,thread_id,answer_message_id,answer_sha256`, values);
    // Only a matching owner and card may ever update the message, including on expiry or replay.
    const finish = async (result: keyof typeof outcomes) => {
      // A replay can arrive while the winning click is still checking membership. Its notice must
      // never seal the card before the actual outcome, or overwrite that outcome afterwards.
      const replay = result === "used";
      // A stop cancels the post, but an accepted click still needs its outcome during the drain.
      const updated = await relay({ messageId: replyId, roomId: dm, msg: outcomes[result], blocks: [], final: !replay, seq: replay ? 1 : 2 }, AbortSignal.timeout(5_000))
        .then(() => true, () => false);
      log({ event: "personal-share", agentId, outcome: result, ...(!updated && { reason: "card-update-failed" }) });
    };
    if (!row) {
      const previous = await db.query(`select used_at is not null as used from ${table} where ${key}`, values);
      const match = previous.rows[0];
      return match && (() => finish(match["used"] ? "used" : "expired"));
    }

    const thread = row["thread_id"], roomId = String(row["room_id"]), answerId = String(row["answer_message_id"]);
    const digest = row["answer_sha256"];
    async function post(): Promise<keyof typeof outcomes> {
      const agent = current();
      const answer = await transport.getMessage(answerId);
      if (!answer) return "unavailable";
      if (answer._id !== answerId || answer.rid !== dm || answer.u._id !== agent.userId || sha256(answer.msg) !== digest) return "changed";
      const info = await transport.userInfo(userId);
      if (info?.id !== userId || !info.username) return "unavailable";
      const asker = await roles.complete(info, { self: false, signal });
      if (!asker || asker === "asker-roles-unavailable" || askerRefusal(agent, asker)) return "unavailable";
      const room = await transport.room({ roomId });
      const type = room?.["t"], muted = room?.["muted"];
      if (room?.["_id"] !== roomId || (type !== "c" && type !== "p") || room["ro"] === true ||
        (muted !== undefined && (!Array.isArray(muted) || muted.includes(asker.username)))) return "unavailable";
      if (!await transport.isMember(roomId, type, asker)) return "left";
      const joined = await transport.isMember(roomId, type, { id: agent.userId, username: agent.username });
      const unavailable = () => signal.aborted || current() !== agent || agent.status !== "active" || agentRefusal(agent) !== undefined ||
        roomRefusal(agent, { id: roomId, type, joined }, roomCeiling?.()) !== undefined;
      if (unavailable()) return "unavailable";
      // ADR 0083: copy DM chat-message taint to the pre-assigned shared message id BEFORE sending; fail closed on write error.
      const newId = randomUUID().replaceAll("-", "").slice(0, 17);
      const sourceTaint = await taint.getAny("chat-message", [`${dm}:${answerId}`]);
      if (sourceTaint.length > 0) {
        const sources = [...new Set(sourceTaint.flatMap((t) => t.sources))];
        const personal = sourceTaint.some((t) => t.personal);
        if (sources.length > 0) await taint.record("chat-message", agentId, `${roomId}:${newId}`, sources, personal);
      }
      // The original text already passed answer checks. Preserve links and punctuation, disarming only mentions.
      const msg = `Shared by ${inert("@" + asker.username)} from a private answer.\n${answer.msg.replaceAll("@", inert("@"))}`;
      if (unavailable()) return "unavailable"; // The limit may have changed while recording taint.
      await transport.send({ id: newId, rid: roomId, tmid: typeof thread === "string" ? thread : undefined, msg });
      return "shared";
    }
    return async () => {
      const result = await post().catch((error: unknown) => {
        if (error instanceof TokenRefused) onTokenRefused();
        return "unavailable" as const;
      });
      await finish(result);
    };
  }
  return { init, dailyCleanup, connected, offer, claim };
}

export type PersonalShares = ReturnType<typeof personalShares>;
