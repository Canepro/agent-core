import type { QuestionLog } from "../limits.ts";

/** A question log that admits every question and keeps what it was given. Postgres counts the hour and the day (limits.ts, limits.test.ts). */
export function openQuestionLog(): QuestionLog & { recorded: { userKey: string; replyId: string }[] } {
  const recorded: { userKey: string; replyId: string }[] = [];
  return { recorded, record: (userKey, replyId) => { recorded.push({ userKey, replyId }); return Promise.resolve(undefined); } };
}
