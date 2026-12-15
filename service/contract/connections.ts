import { z } from "zod";

export const connectionId = z.string().regex(/^[a-z][a-z0-9-]{1,30}$/);
export const toolName = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).refine(name => name !== "constructor" && name !== "prototype");
/** Bounded safe operator identifier for per-tool read-only attestation. */
export const operatorId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._@:-]{0,63}$/);
const display = (max: number) => z.string().min(1).max(max).regex(/^[^\p{C}\p{Zl}\p{Zp}]+$/u);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const property = z.union([
  z.strictObject({ type: z.literal("string"), maxLength: z.int().positive().max(2000).default(200), enum: z.array(display(200)).min(1).max(50).optional() }),
  z.strictObject({ type: z.enum(["boolean", "integer", "number"]) }),
  // An object, array or union argument, checked against the tool's listed schema at each call (decision 471).
  z.strictObject({ type: z.literal("json") }),
]);
const approval = z.strictObject({
  name: toolName, incarnation: digest, digest, modelDescription: display(500), arguments: z.record(toolName, property),
  result: z.discriminatedUnion("mode", [
    z.strictObject({ mode: z.literal("text") }),
    z.strictObject({ mode: z.literal("fields"), paths: z.array(z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/).max(200)).min(1).max(50) }),
  ]),
  attestedBy: operatorId.optional(),
});
export const uniqueIds = (values: { id: string }[]) => new Set(values.map(v => v.id)).size === values.length;
const connection = z.strictObject({
  id: connectionId, name: display(60), destination: connectionId, signIn: z.enum(["none", "person"]), enabled: z.boolean(),
  tools: z.array(approval).max(50).refine(v => new Set(v.map(t => t.name)).size === v.length),
});
/** The optional connections field of record 1.3.0. Existing record readers stay strict. */
export const recordConnections = z.array(connection).max(1);
export type Connection = z.infer<typeof connection>;
