// These are signed request bodies. Each example has its expected HTTP status.
const question = {
  roomId: "room-1", threadId: "thread-1", replyId: "reply-1",
  question: "Where is the guide?", user: { id: "user-1", username: "reader" },
};
const choice = {
  toolsOff: [], skillsOff: [], extraSkills: [],
  fingerprint: "5ae1625b488b3935122d8dd627fe575b388a5aa360378fa4407aad08baaed1e2", observedAt: "2026-11-18T00:00:00.000Z",
};
const vote = {
  roomId: "room-1", threadId: "thread-1", replyId: "reply-1",
  requestId: "click-1", user: { id: "user-1" }, vote: "up",
};
const ask = { ...question, choice, agentId: "support", replyId: "reply-2" };
const status = { status: true, choice, agentId: "support" };

export const requestExamples = [
  { path: "/v1/rocketchat/ask", body: { ...question, extra: true }, status: 202 },
  { path: "/v1/rocketchat/ask", body: { ...question, question: " " }, status: 400 },
  { path: "/v2/rocketchat/ask", body: ask, status: 202 },
  { path: "/v2/rocketchat/ask", body: { ...ask, senderAttestation: {} }, status: 400 },
  { path: "/v2/rocketchat/ask", body: { ...ask, contractVersion: "1.0.0" }, status: 400 },
  { path: "/v2/rocketchat/ask", body: { ...ask, user: { ...ask.user, extra: true } }, status: 400 },
  { path: "/v1/rocketchat/status", body: {}, status: 200 },
  { path: "/v1/rocketchat/status", body: { agentId: 2 }, status: 400 },
  { path: "/v2/rocketchat/status", body: status, status: 200 },
  { path: "/v2/rocketchat/status", body: { ...status, choice: { ...choice, toolsOff: ["docs_read"] } }, status: 400 },
  { path: "/v2/rocketchat/status", body: { ...status, agentId: "other" }, status: 403 },
  { path: "/v1/rocketchat/vote", body: vote, status: 200 },
  { path: "/v1/rocketchat/vote", body: { ...vote, vote: "skip" }, status: 400 },
  { path: "/v2/rocketchat/vote", body: vote, status: 400 },
  { path: "/v2/rocketchat/vote", body: { ...vote, recover: true }, status: 400 },
  { path: "/v2/rocketchat/vote", body: { ...vote, agentId: "support", requestId: "click-2" }, status: 200 },
  { path: "/v2/rocketchat/vote", body: { ...vote, agentId: "support", requestId: "read-1", recover: true }, status: 200 },
];
