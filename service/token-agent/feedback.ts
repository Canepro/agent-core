import type { VoteLog, VoteResult } from "../votes.ts";
import { noteVote } from "./metrics.ts";
import type { Refusal } from "./policy.ts";
import type { PresenceStore } from "./state.ts";

// The thumbs under a token agent's answer (blocks.ts): the relay app forwards
// a click, signed, and it is recorded here in the engine's vote table, as the
// Agents app's votes are (service/votes.ts, ADR 0043, rows naming the agent
// as ADR 0060 says). The answer must be one this agent posted in that room,
// and the person must pass the same room and asker checks as a question
// (authority.ts): whoever may not ask the agent there may not rate it either.
// The person is stored only by their key (ADR 0039). The log line holds the
// ids and the vote, never who voted.

export interface VoteEvent { agentId: string; roomId: string; replyId: string; vote: "up" | "down"; userId: string }
export type VoteOutcome = { outcome: "accepted"; recorded: VoteResult["outcome"] } | { outcome: "refused"; reason: "unknown-answer" | "vote_limit" | Refusal };

export function voteRecorder(deps: { store: PresenceStore; votes: VoteLog; personKey(userId: string): string; log(line: Record<string, unknown>): void; check(roomId: string, userId: string): Promise<Refusal | undefined> }) {
  return async (event: VoteEvent): Promise<VoteOutcome> => {
    const record = await deps.store.replyOf(event.agentId, event.replyId);
    if (record?.roomId !== event.roomId) { noteVote(event.vote, "refused"); return { outcome: "refused", reason: "unknown-answer" }; }
    const refused = await deps.check(event.roomId, event.userId);
    if (refused !== undefined) { noteVote(event.vote, "refused"); return { outcome: "refused", reason: refused }; }
    const ids = { agentId: event.agentId, replyId: event.replyId, roomId: event.roomId, threadId: record.threadId };
    const recorded = await deps.votes.record({ replyId: event.replyId, roomId: event.roomId, threadId: record.threadId, vote: event.vote, userKey: deps.personKey(event.userId) });
    if ("reason" in recorded) { noteVote(event.vote, "refused"); return { outcome: "refused", reason: "vote_limit" }; }
    noteVote(event.vote, recorded.outcome);
    deps.log({ event: "voted", ...ids, vote: event.vote });
    return { outcome: "accepted", recorded: recorded.outcome };
  };
}
