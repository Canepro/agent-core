import { createHash, randomUUID } from "node:crypto";
import type { ToolsInput } from "@mastra/core/agent";
import type { RequestContext } from "@mastra/core/request-context";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { classifyError } from "../failures.ts";
import { identities, type Actor, type Entry, type Ledger } from "../ledger.ts";
import { checkJson, contentFence } from "../secrets/handoff.ts";
import { zodOf } from "./schema.ts";
import { actorOf, type Access } from "../tools/index.ts";
import type { Secret } from "../secrets/types.ts";
import type { AttemptAuthority, ConnectionChecks, ConnectionRequest } from "./authority.ts";
import type { ConnectionCapacity } from "./capacity.ts";
import { ConnectionClient } from "./client.ts";
import { FrameTooLargeError, RateLimitedError } from "./fetch.ts";
import { vettedDestination, type Connection, type ConnectionFence, type SlotGeneration } from "./profile.ts";
import type { Definition } from "./listing.ts";
import type { OutboundDataGuard } from "../token-agent/data-guard.ts";
import { connectorToolId } from "../connectors/tool-id.ts";
import { storedConnectionTool, type connectionToolMetadata, type Presentation, type ReadReceipt, type ReleaseChecks } from "./tool.ts";

export interface ConnectionRuntimePolicy {
  readonly fence: () => ConnectionFence;
  readonly ca?: string;
  readonly capacity?: ConnectionCapacity;
  readonly timeoutMs?: number;
  readonly maxFrameBytes?: number;
}

/** Deterministic Mastra tool id for an approved connection tool; a connector tool's record id is the same. */
function connectionToolId(connection: Pick<Connection, "id">, approval: Pick<Connection["tools"][number], "name">): string {
  return connectorToolId(connection.id, approval.name);
}

/**
 * What a connector run adds to the anonymous path (decisions 446, 455): the checks that let the connector's own slot
 * attach its credential to the one checked call, its slot generation, and at each call the seat rule, the audit line
 * and the drop of a tool whose definition changed. Absent, the path is the anonymous record path as before.
 */
export interface ConnectorAuditDetails {
  readonly reference?: string;
  readonly attestedBy?: string;
  readonly capBytes?: number;
  readonly receivedBytes?: number;
  /** After a 429 (`connection-rate-limited`, or `connection-outcome-unknown` on the call itself): whole seconds until
   * the server said it may be tried again. */
  readonly retryAfterSeconds?: number;
  /** How a call the approval gate let through was allowed, and its workspace_actions row (ADR 0072 P3). */
  readonly decision?: "free-read" | "approved" | "standing";
  readonly actionId?: string;
}

/** One connector call the approval gate let through (ADR 0072 P3): its row, how it was allowed, and how it ended. */
export interface GateAttempt {
  readonly personal?: Secret;
  readonly reconnect?: () => Promise<{ error: string }>;
  readonly unavailable?: () => void;
  readonly actionId: string;
  readonly decision: "free-read" | "approved" | "standing";
  /** What the model is told of how the call was allowed, outside the untrusted envelope; none for a free read. */
  readonly fact?: "approved-by-click" | "standing-approval";
  finish(outcome: "ok" | "error" | "unknown"): Promise<void>;
}

/**
 * The token host's approval gate for connector tools (ADR 0072 P3), required for personal reads and whenever connector actions are on. Mastra calls `require` (its requireApproval) for every call before anything else:
 * it runs the whole preflight and captures the attempt before it returns false (a free read, or a call a standing rule
 * covers), and returns true for a card or for any refusal. Mastra then calls `before` (its beforeApproval), which
 * returns a refusal as the tool's result instead of pausing on a card; it never throws, since Mastra logs a throw there
 * and pauses anyway. `attempt` runs first in execute, on every class: a carded call consumes its approved card once, an
 * uncarded one takes the attempt its preflight captured, and either fails closed as a replay without it.
 */
export interface ConnectorCallGate {
  /** `preflight` runs the seat, zone and credential checks (the connector's `refusal` and the strict authority) as a fixed code. */
  require(toolId: string, digest: string, input: unknown, requestContext: unknown, preflight: () => string | undefined): Promise<boolean>;
  before(toolId: string, digest: string, input: unknown, requestContext: unknown): Promise<{ proceed: false; output: unknown; code: string } | undefined>;
  attempt(toolId: string, digest: string, input: unknown, context: unknown): Promise<GateAttempt | { refused: unknown; code: string }>;
}

export interface ConnectorRunPolicy {
  checks(connection: Connection, personal?: Secret): ConnectionChecks;
  readonly currentSlot: SlotGeneration;
  /** Why this call may not go now (the seat rule, or the credential reference unreadable); undefined when it may. */
  refusal(toolId: string, connection: Connection): { code: string; reference?: string } | undefined;
  /** One audit line per call with a fixed outcome code; never arguments or results. */
  audit(toolId: string, connection: Connection, outcome: string, details?: ConnectorAuditDetails): void;
  /** The tool's listed definition no longer has the approved digest: it drops back to unapproved. */
  drifted(toolId: string): void;
  /** The operator's stored approved definition of this tool; a personal run also verifies its digest against a fresh listing. */
  definition(connection: Connection, approval: Connection["tools"][number]): Definition | undefined;
  /**
   * Who wrote the tool's model description and whether its schema string literals are withheld (ADR 0072 P3), from the
   * same stored approval; absent, every literal is withheld.
   */
  presentation?(connection: Connection, approval: Connection["tools"][number]): Presentation | undefined;
  /** The approval gate (ADR 0072 P3), set only with connector actions on: every call of every class passes it. */
  readonly gate?: ConnectorCallGate | undefined;
  /** Personal free reads need the same preflight and binding checks even with actions off. */
  readonly personalGate?: ConnectorCallGate | undefined;
  /** Per-answer data guard (ADR 0083) for cross-connector calls when `gate` is off and for recording connector taint. */
  readonly dataGuard?: OutboundDataGuard | undefined;
  /** Called after a connector tool succeeds and before its result is released to the model; throws fail closed. */
  onResult?(connector: string, toolId: string): Promise<void>;
  /**
   * The authority every compile check, wire crossing and result release asks; absent, the run's own `authority`.
   * A token answer's run authority is only the answer's liveness, so a tool this answer may no longer call can still
   * get its fixed line; this one also holds the tools to the exact approvals the answer compiled.
   */
  readonly callAuthority?: AttemptAuthority;
}

/** What the model reads instead of a connector call that was refused before it left: the tool is not on this agent
 * (yet, or any more) while the page has not republished it; its definition changed and the operator must approve it
 * again; or it is not available right now (decision 471). */
const connectorToolNotOnAgent = { error: "This tool is not on this agent yet, so it was not called. Answer without it." };
const connectorToolNeedsReapproval = { error: "This tool needs the operator's approval again, so it was not called. Answer without it." };
const connectorToolRefused = { error: "This tool is not available right now, so it was not called. Answer without it." };
const notOnAgent = new Set(["seat-tool-not-published", "seat-tool-connector-unapproved"]);
/** What the model reads for a rate-limited call: before the call left it did not run; on the call itself it may have. */
function rateLimitedLine(error: RateLimitedError) {
  const wait = error.retryAfterSeconds === undefined ? "a minute" : `${String(error.retryAfterSeconds)} seconds`;
  return { error: error.afterCall
    ? `This tool's server rate-limited the call, so it may or may not have run. Wait ${wait}, then check whether it took effect before trying it again; otherwise answer without it.`
    : `This tool's server is limiting requests, so it was not run. It may be tried again in ${wait}; otherwise answer without it.` };
}
const refusedLine = (code: string) => notOnAgent.has(code) ? connectorToolNotOnAgent : code === "tool-needs-reapproval" ? connectorToolNeedsReapproval : connectorToolRefused;

/** The fixed codes a refused or failed connector call is audited with; anything else is `error`. */
const auditedCodes = new Set(["personal-tool-changed", "personal-list-unavailable", "tool-changed", "tool-unavailable", "connection-refused", "connection-outcome-unknown",
  "connection-result-withheld", "connection-reply-too-large", "auth-required-before-call", "grant-revoked", "operation-refused", "content-withheld",
  "connection-not-in-fence", "credential-changed", "credential-key-unreadable", "connector-drops-unwritable", "connection-rate-limited"]);
function auditCode(error: unknown): string {
  return error instanceof Error && auditedCodes.has(error.message) ? error.message : "error";
}

/** Anonymous runtime checks bound to step 2a's attempt authority and live secret scanner.
 * Slot attachments and non-anonymous identities remain closed here. */
function anonymousConnectionChecks(agentId: string, authority: AttemptAuthority): ConnectionChecks {
  const fence = contentFence(agentId);
  return {
    current(request: ConnectionRequest) {
      if (request.identity.kind !== "anonymous") throw new Error("slot-unavailable");
      authority.check();
    },
    scanDecoded(value, boundary) {
      fence.release(boundary === "request" && typeof value === "string" ? value : JSON.stringify(value));
    },
    prepareAttachment() {
      throw new Error("slot-unavailable");
    },
  };
}

/** Release checks bound to the real access ledger (`access.ledger.write`) and live scanner. */
function anonymousReleaseChecks(input: {
  agentId: string;
  runId: string;
  toolId: string;
  actor: Actor;
  authority: AttemptAuthority;
  ledger: Pick<Ledger, "write">;
  log: (line: Record<string, unknown>) => void;
  /** The identity the access ledger names: a connector's id; anonymous for a record connection. */
  identity?: string;
  /** The call's workspace_actions row, when the approval gate wrote one before the call went out (ADR 0072 P3). */
  actionId?: string;
}): ReleaseChecks {
  const fence = contentFence(input.agentId);
  return {
    current() { input.authority.check(); },
    scanDecoded(value: unknown) {
      fence.release(JSON.stringify(value));
    },
    async writeRead(row: ReadReceipt) {
      input.authority.check();
      fence.current();
      const entry: Entry = {
        at: new Date(),
        callId: randomUUID(),
        tool: input.toolId,
        system: identities.connectionAnonymous.system,
        identity: input.identity ?? identities.connectionAnonymous.label,
        recordType: row.recordType,
        recordId: row.recordId,
        outcome: row.outcome,
        status: row.status,
        excluded: 0,
        userId: input.actor.userId,
        username: input.actor.username,
        via: input.actor.via,
        roomId: input.actor.roomId ?? null,
        threadId: input.actor.threadId ?? null,
        runId: input.actor.runId ?? input.runId,
        ...(input.actionId !== undefined && { actionId: input.actionId }),
      };
      try {
        await input.ledger.write([entry]);
      } catch (error) {
        input.log({ event: "ledger-write-failed", tool: input.toolId, rows: 1, ...classifyError(error).log });
        throw error;
      }
    },
  };
}

function inputSchemaFromMetadata(schema: ReturnType<typeof connectionToolMetadata>["inputSchema"]) {
  const required = new Set(schema.required);
  const shape: Record<string, z.ZodType> = {};
  for (const [name, field] of Object.entries(schema.properties)) {
    let fieldSchema: z.ZodType;
    if (field.type === "json") fieldSchema = zodOf(field.schema);
    else if (field.type === "string") fieldSchema = field.enum !== undefined && field.enum.length > 0 ? z.enum(field.enum as [string, ...string[]]) : z.string().max(field.maxLength);
    else if (field.type === "integer") fieldSchema = z.int();
    else if (field.type === "number") fieldSchema = z.number();
    else fieldSchema = z.boolean();
    shape[name] = required.has(name) ? fieldSchema : fieldSchema.optional();
  }
  return z.strictObject(shape);
}

/** Compile vetted anonymous connection tools for one admitted run. Every exposure
 * and execution records the access ledger and scans with the current matcher. */
export async function compileConnectionTools(input: {
  installationId: string;
  agentId: string;
  runId: string;
  connections: readonly Connection[];
  policy: ConnectionRuntimePolicy;
  authority: AttemptAuthority;
  access: Pick<Access, "ledger" | "log">;
  requestContext: RequestContext;
  signal: AbortSignal;
  connector?: ConnectorRunPolicy;
}): Promise<ToolsInput> {
  // `authority` is the run's own (its grant and serving state, or a token answer's liveness): asked first at every
  // call, before any connector policy, audit or fixed line. `strict` is what compiling, the wire and release ask.
  const strict = input.connector?.callAuthority ?? input.authority;
  strict.check();
  const actor = actorOf({ requestContext: input.requestContext });
  if (!actor) throw new Error("operation-refused");
  const personKey = createHash("sha256").update(actor.userId).digest("hex");
  const compiled: Record<string, ToolsInput[string]> = {};
  for (const connection of input.connections) {
    const gate = connection.signIn === "person" ? input.connector?.personalGate : input.connector?.gate;
    if (connection.signIn === "person" && !gate) throw new Error("personal-tools-closed");
    if (!connection.enabled) throw new Error("connections-off");
    const scope = { installationId: input.installationId, agentId: input.agentId, connection };
    for (const approval of connection.tools) {
      strict.check();
      const toolId = connectionToolId(connection, approval);
      if (Object.hasOwn(compiled, toolId)) throw new Error("tool-unavailable");
      const connector = input.connector;
      const identity = connection.signIn === "person" ? connection.destination + ":personal" : connection.destination;
      const checks = (personal?: Secret) => connector?.checks(connection, personal) ?? anonymousConnectionChecks(input.agentId, strict);
      const clientOptions = {
        authority: strict,
        personKey,
        // Only a pinned personal attempt lists between signed setup and the call.
        ...(connector && { currentSlot: connector.currentSlot, slotSetup: true as const }),
        ...(input.policy.capacity && { capacity: input.policy.capacity }),
        ...(input.policy.timeoutMs !== undefined && { timeoutMs: input.policy.timeoutMs }),
        ...(input.policy.maxFrameBytes !== undefined && { maxFrameBytes: input.policy.maxFrameBytes }),
        ...(input.policy.ca !== undefined && { ca: input.policy.ca }),
      };
      const releaseChecks = anonymousReleaseChecks({
        agentId: input.agentId,
        runId: input.runId,
        toolId,
        actor,
        authority: strict,
        ledger: input.access.ledger,
        log: input.access.log,
        ...(connector && { identity }),
      });
      // A connector tool is offered from the operator's stored approved definition; a record connection lists.
      const stored = connector?.definition(connection, approval);
      // How the run presents a connector tool, and checks it again at release: literals stay withheld unless the
      // runtime says this digest was reviewed, and its description's kind is the runtime's (ADR 0072 P3).
      const presentation: Presentation | undefined = connector === undefined ? undefined : connector.presentation?.(connection, approval) ?? { hideLiterals: true };
      let metadata: Awaited<ReturnType<ConnectionClient["expose"]>>;
      if (connector === undefined) {
        metadata = await new ConnectionClient(scope, input.policy.fence, "run", input.signal, checks(), clientOptions).expose(approval, releaseChecks);
      } else {
        try {
          if (stored === undefined) throw new Error("tool-changed");
          metadata = storedConnectionTool(approval, vettedDestination(input.policy.fence(), scope, connector.currentSlot).incarnation, stored, releaseChecks, presentation);
        } catch (error) {
          // A connector tool whose definition changed drops out of this run and back to unapproved; the rest stay.
          if (auditCode(error) !== "tool-changed") throw error;
          connector.drifted(toolId);
          continue;
        }
      }
      // A tool that may act runs only through the approval gate: without one it is never offered (ADR 0072 P3).
      if (presentation?.mayAct === true && gate === undefined) throw new Error("approval-gate-missing");
      const guard = gate === undefined ? connector?.dataGuard : undefined;
      compiled[toolId] = createTool({
        id: toolId,
        description: metadata.description,
        inputSchema: inputSchemaFromMetadata(metadata.inputSchema),
        ...(gate !== undefined ? {
          requireApproval: (callInput: unknown, ctx?: { requestContext?: Record<string, unknown> }) => gate.require(toolId, approval.digest, callInput, ctx?.requestContext, () => {
            // The same checks execute makes first, as a fixed code: the strict authority (zone, binding, answer) and the
            // connector's own refusal (the seat rule, and the credential read once and its keyed fingerprint checked).
            // Only a code from the closed audit list passes through; anything else is `grant-revoked`.
            try { strict.check(); } catch (error) { return error instanceof Error && auditedCodes.has(error.message) ? error.message : "grant-revoked"; }
            return connector?.refusal(toolId, connection)?.code;
          }),
          beforeApproval: async (callInput: unknown, ctx: { requestContext?: Record<string, unknown> }) => {
            const refused = await gate.before(toolId, approval.digest, callInput, ctx.requestContext);
            if (refused === undefined) return undefined;
            connector?.audit(toolId, connection, refused.code);
            return { proceed: false as const, output: refused.output };
          },
        } : guard !== undefined ? {
          requireApproval: (callInput: unknown, ctx?: { requestContext?: Record<string, unknown> }) =>
            guard.require(toolId, callInput, ctx?.requestContext, connection.destination),
          beforeApproval: async (callInput: unknown, ctx: { requestContext?: Record<string, unknown> }) => {
            const refused = await guard.before(toolId, callInput, ctx.requestContext, connection.destination);
            if (refused === undefined) return undefined;
            connector?.audit(toolId, connection, refused.code);
            return { proceed: false as const, output: refused.output };
          },
        } : {}),
        execute: async (rawInput, context) => {
          // The run's authority and the caller come first, always: a closed run or another caller throws before any
          // connector policy is read, audited or answered. With the approval gate, the call's attempt comes next: an
          // approved card is consumed once, an uncarded call takes what its preflight captured, and a replay ends the
          // turn. Then a connector's own refusal is a fixed line, before the strict authority (which refuses the same
          // change for a token agent) could hide which line to give.
          input.authority.check();
          const liveActor = actorOf(context);
          if (liveActor?.userId !== actor.userId) throw new Error("operation-refused");
          const attempt = gate === undefined ? undefined : await gate.attempt(toolId, approval.digest, rawInput, context);
          if (attempt !== undefined && "refused" in attempt) {
            connector?.audit(toolId, connection, attempt.code, approval.attestedBy !== undefined ? { attestedBy: approval.attestedBy } : undefined);
            return attempt.refused;
          }
          const guardAttempt = guard === undefined ? undefined : await guard.attempt(toolId, rawInput, context, connection.destination);
          if (guardAttempt !== undefined && "refused" in guardAttempt) {
            connector?.audit(toolId, connection, guardAttempt.code, approval.attestedBy !== undefined ? { attestedBy: approval.attestedBy } : undefined);
            return guardAttempt.refused;
          }
          const allowed = attempt !== undefined
            ? { decision: attempt.decision, actionId: attempt.actionId }
            : guardAttempt?.actionId !== undefined
              ? { decision: "approved" as const, actionId: guardAttempt.actionId }
              : {};
          const finishGuard = (outcome: "ok" | "error") => guardAttempt?.finish(outcome) ?? Promise.resolve();
          const refused = connector?.refusal(toolId, connection);
          if (connector !== undefined && refused !== undefined) {
            connector.audit(toolId, connection, refused.code, {
              ...(refused.reference !== undefined && { reference: refused.reference }),
              ...(approval.attestedBy !== undefined && { attestedBy: approval.attestedBy }),
              ...allowed,
            });
            await attempt?.finish("error");
            await finishGuard("error");
            return refusedLine(refused.code);
          }
          // Checked as before any connector call; a gated call's row says it ended there.
          try {
            strict.check();
            checkJson(JSON.stringify([rawInput]));
          } catch (error) {
            await attempt?.finish("error").catch(() => undefined);
            await finishGuard("error").catch(() => undefined);
            throw error;
          }
          let executed: Awaited<ReturnType<ConnectionClient["execute"]>>;
          try {
            const callChecks = anonymousReleaseChecks({
              agentId: input.agentId,
              runId: input.runId,
              toolId,
              actor: liveActor,
              authority: strict,
              ledger: input.access.ledger,
              log: input.access.log,
              ...(connector && { identity }),
              ...(attempt !== undefined ? { actionId: attempt.actionId } : guardAttempt?.actionId !== undefined ? { actionId: guardAttempt.actionId } : {}),
            });
            // The client is built inside the audited step: a whole-address connector resolves its credential there.
            executed = await new ConnectionClient(scope, input.policy.fence, "run", input.signal, checks(attempt?.personal), clientOptions).execute(approval, rawInput, callChecks, stored, presentation);
          } catch (error) {
            const code = auditCode(error);
            if (code === "tool-changed") connector?.drifted(toolId);
            connector?.audit(toolId, connection, code, {
              ...(approval.attestedBy !== undefined && { attestedBy: approval.attestedBy }),
              ...(error instanceof FrameTooLargeError && { capBytes: error.capBytes, receivedBytes: error.receivedBytes }),
              ...(error instanceof RateLimitedError && error.retryAfterSeconds !== undefined && { retryAfterSeconds: error.retryAfterSeconds }),
              ...allowed,
            });
            await attempt?.finish(code === "connection-outcome-unknown" ? "unknown" : "error").catch(() => undefined);
            await finishGuard("error").catch(() => undefined);
            // The server limited requests and said when to try again; on the call itself the outcome stays unknown.
            if (code === "personal-tool-changed") return connectorToolNeedsReapproval;
            if (code === "auth-required-before-call" && attempt?.reconnect) return attempt.reconnect();
            if (attempt?.unavailable && (code === "personal-list-unavailable" || (error instanceof RateLimitedError && !error.afterCall))) {
              attempt.unavailable();
              return connectorToolRefused;
            }
            if (error instanceof RateLimitedError) return rateLimitedLine(error);
            throw error;
          }
          const auditOutcome = executed.isError ? "tool-error" : "ok";
          connector?.audit(toolId, connection, auditOutcome, { ...(approval.attestedBy !== undefined && { attestedBy: approval.attestedBy }), ...allowed });
          await attempt?.finish(executed.isError ? "error" : "ok");
          await finishGuard(executed.isError ? "error" : "ok");
          strict.check();
          // Record durable connector taint before releasing the result to the model (ADR 0083).
          await connector?.onResult?.(connection.destination, toolId);
          // How a gated call was allowed sits beside the untrusted envelope, never inside its content (ADR 0072 P3).
          const fact = attempt?.fact ?? guardAttempt?.fact;
          return fact === undefined ? executed.visible : { ...executed.visible, approval: fact };
        },
      });
    }
  }
  return compiled;
}
