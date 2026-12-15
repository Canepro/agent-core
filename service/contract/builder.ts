import { z } from "zod";
import { recordConnections } from "./connections.ts";
import { agentIdPattern } from "../agent-id.ts";
import { noAddressCredential } from "../model-address.ts";

import { contractVersion } from "./version.ts";
export { contractVersion };
const versionField = z.literal(contractVersion);
const agentId = z.string().regex(agentIdPattern);
const revision = z.int().positive();
const toolId = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const skillId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const commit = z.string().regex(/^[0-9a-f]{40}$/);
const label = z.string().min(1);
const model = z.strictObject({
  provider: label, id: label,
  // Deployment policy must allow the address before use. Never put keys in it: model-address.ts refuses user info, a
  // query or a fragment with its fixed code before the shape check runs.
  address: z.url({ protocol: /^https?$/ }).refine(...noAddressCredential).regex(/^https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/).optional(),
});

export const agentRecord = z.strictObject({
  contractVersion: versionField, id: agentId, version: revision, updatedAt: z.iso.datetime(),
  name: label, instructions: label, model,
  tools: z.array(toolId),
  skills: z.strictObject({ commit, ids: z.array(skillId) }),
  memory: z.strictObject({ retentionDays: z.int().nonnegative().describe("Zero disables conversation memory.") }),
  limits: z.strictObject({
    perPersonHour: z.int().nonnegative().describe("Questions per person in a rolling hour. Zero allows no questions."),
    perPersonDay: z.int().nonnegative().describe("Questions per person in a rolling 24 hours. Zero allows no questions."),
    dailySpendUsd: z.number().nonnegative().describe("Agent spending ceiling in USD per UTC day. Zero allows no spending."),
    fallbackModel: model.optional(),
  }),
  status: z.enum(["draft", "published", "disabled"]),
});
export type AgentRecord = z.infer<typeof agentRecord>;

/** Record 1.3.0 with optional connection declarations on the 1.0 base.
 * Existing 1.0 wire schemas (`agentRecord`, `currentAgentRead`) stay unchanged. */
export const connectionAgentRecord = agentRecord.extend({
  contractVersion: z.literal("1.3.0"), connections: recordConnections.optional(),
});

/** Runtime record reader accepting 1.0.0 records and 1.3.0 connection records. */
export const runtimeAgentRecord = z.discriminatedUnion("contractVersion", [agentRecord, connectionAgentRecord]);
export type RuntimeAgentRecord = z.infer<typeof runtimeAgentRecord>;

/** The source confirms the public head for this read independently of the versioned record body. */
export const currentAgentRead = z.strictObject({
  contractVersion: versionField, requestId: z.uuid(), agentId,
  currentVersion: revision, checkedAt: z.iso.datetime(), record: agentRecord.optional(),
});
export type CurrentAgentRead = z.infer<typeof currentAgentRead>;

/** Runtime read response accepting either a 1.0.0 or 1.3.0 record body. */
export const runtimeCurrentAgentRead = currentAgentRead.extend({
  record: runtimeAgentRecord.optional(),
});
export type RuntimeCurrentAgentRead = z.infer<typeof runtimeCurrentAgentRead>;

/** Optional notification from the authoritative source. It can revoke a cached permission but cannot grant one. */
export const agentChanged = z.strictObject({ contractVersion: versionField, agentId, currentVersion: revision });

export const defaultCacheAgeSeconds = 30;
/** One tool as the catalogue answer and the seat report name it. */
/** A connector tool also carries the operator's one-sentence scope note, which the page shows next to it (decision 446). */
export const catalogueToolEntry = z.strictObject({ id: toolId, name: label, effect: z.enum(["read", "change"]), note: z.string().min(1).max(500).optional() });
export type CatalogueToolEntry = z.infer<typeof catalogueToolEntry>;
export const catalogueAnswer = z.strictObject({
  contractVersion: versionField,
  maxCacheAgeSeconds: z.int().nonnegative().meta({ default: defaultCacheAgeSeconds, description: "Operator setting in seconds. Zero requires a current read for each question." }),
  tools: z.array(catalogueToolEntry),
  skills: z.strictObject({ commit, entries: z.array(z.strictObject({ id: skillId, name: label })) }),
});

export const auditEvent = z.strictObject({
  contractVersion: versionField, actorId: label, agentId, version: revision,
  action: z.enum(["create", "edit", "try", "publish", "rollback", "disable", "delete"]),
  at: z.iso.datetime(), outcome: z.enum(["succeeded", "refused", "failed"]),
});
