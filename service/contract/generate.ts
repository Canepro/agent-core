import { mkdirSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { reservedRequestFields, senderClaims } from "./sender.ts";
import { agentChanged, agentRecord, auditEvent, catalogueAnswer, currentAgentRead, contractVersion } from "./builder.ts";
import { fileCallback, replyCallback, threadCallback, threadProbe } from "./callbacks.ts";
import { legacyStatusSchema, questionSchema, selectedQuestionSchema, selectedStatusSchema, namedVoteSchema, voteRefusal, voteSchema } from "./chat.ts";

export const schemas = {
  askV1: questionSchema, askV2: selectedQuestionSchema, statusV1: legacyStatusSchema,
  statusV2: selectedStatusSchema, voteV1: voteSchema, voteV2: namedVoteSchema,
  replyCallback, threadCallback, fileCallback, threadProbe,
  agentRecord, currentAgentRead, agentChanged, catalogueAnswer, auditEvent, reservedRequestFields, senderClaims,
  voteRefusal,
};
export const schemaDirectory = new URL("./json/", import.meta.url);

export function jsonSchema(name: string, schema: z.ZodType): string {
  const id = `urn:rocketchat:agent-core:contract:${contractVersion}:${name}`;
  return JSON.stringify({ $id: id, ...z.toJSONSchema(schema, { io: "input" }) }, null, 2) + "\n";
}

if (import.meta.main) {
  mkdirSync(schemaDirectory, { recursive: true });
  for (const [name, schema] of Object.entries(schemas)) {
    writeFileSync(new URL(name + ".json", schemaDirectory), jsonSchema(name, schema));
  }
}
