import { z } from "zod";
import { agentIdPattern } from "../agent-id.ts";
import { chatId } from "./chat.ts";

// Reserved for a future request version. No live route imports these schemas.
export const senderClaims = z.strictObject({
  senderId: chatId, workspaceId: z.string().min(1), engineId: z.string().min(1),
  agentId: z.string().regex(agentIdPattern), action: z.string().min(1),
  roomId: chatId, threadId: chatId, requestId: chatId, eventId: z.uuid(),
  actionSha256: z.string().regex(/^[a-f0-9]{64}$/).describe("Digest of the exact action bytes, including the question for an ask."),
  issuedAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
});

export const reservedRequestFields = z.strictObject({
  senderAttestation: z.strictObject({
    keyId: z.string().min(1),
    payload: z.base64url().min(1).describe("Base64url of the UTF-8 JSON senderClaims signed by Rocket.Chat."),
    signature: z.base64url().length(86).describe("Unpadded base64url Ed25519 signature over the ASCII payload."),
  }).optional(),
});
