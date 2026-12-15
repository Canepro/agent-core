import { randomUUID } from "node:crypto";
import { addressPolicy, destinationDispatcher } from "./address.ts";
import { refreshServiceAddresses } from "../service-addresses.ts";
import { parseRecord } from "../contract/json-object.ts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { canonical, checkArguments, completeListing, definitionDigest, isEffectiveReadOnly, stripNullishOptionalArguments, type Definition } from "./listing.ts";
import { eventMessages } from "./events.ts";
import { FrameTooLargeError, post, RateLimitedError, requestFrameBytes, resolveMaxFrameBytes, WireAuthRefusal, type AttemptWire } from "./fetch.ts";
import { vettedDestination, type ConnectionFence, type Scope, type Connection, type SlotGeneration } from "./profile.ts";
import { hasPersonalToken } from "../connectors/secret.ts";
import { bodyDigest, closedConnectionChecks, slotCall, slotSetup, type CallPermit, type ConnectionChecks, type ConnectionOperation, type ConnectionRequest, type SlotCall } from "./authority.ts";
import { ConnectionCapacity } from "./capacity.ts";
import { closedAuthority, connectionGate, type AttemptAuthority } from "./gate.ts";
import { type Presentation, projectConnectionTool, releaseConnectionResult, type ReleaseChecks } from "./tool.ts";

/** JSON-RPC codes older SDKs used for a lost connection and a timeout: neither says whether the receiver acted. */
const lostCodes = new Set([-32000, -32001]);
/**
 * Whether an error from a sent call is a JSON-RPC error response from the server (@modelcontextprotocol/client's
 * ProtocolError, which carries the response's negative integer code), rather than the transport ending, a timeout or an
 * abort (its SdkError, whose codes are strings). HTTP errors carry positive status codes and stay ambiguous.
 */
export function serverError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name === "AbortError" || error.name === "TimeoutError") return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "number" && Number.isInteger(code) && code < 0 && !lostCodes.has(code);
}

function frameObject(text: string) {
  try { return parseRecord(text); }
  catch { throw new Error("connection-wire-refused"); }
}

const engineCapacity = new ConnectionCapacity();
/** The SDK's own tool type wants JSON values where our checked schema type says `unknown`: the value is the same. */
type SdkTool = NonNullable<NonNullable<Parameters<Client["callTool"]>[1]>["toolDefinition"]>;
const sdkTool = (tool: Definition) => tool as unknown as SdkTool;
/** The definition the approval pinned is gone or has a new digest: the one refusal that names its cause. */
const changed = (error: unknown) => error instanceof Error && error.message === "tool-changed";
const sender = Symbol("connection-client");
export function isConnectionSender(token: unknown) { return token === sender; }
interface AttemptOptions {
  /** A key from admission. Missing keys share the same conservative limit. */
  personKey?: string;
  capacity?: ConnectionCapacity;
  currentSlot?: SlotGeneration;
  timeoutMs?: number;
  maxFrameBytes?: number;
  ca?: string;
  /** Step 2a's run check, or the discovery owner's. Absent refuses. */
  authority?: AttemptAuthority;
  /**
   * A connector's slot also signs session setup, and in discovery the listing (decision 461): the same exact-endpoint,
   * one-connector binding as the call. A run attempt with it never lists; it calls with the stored approved definition.
   */
  slotSetup?: true;
}
/** One isolated SDK session. The gate owns the dispatcher, current grant
 * and matcher. No model tool, credential or shared engine route calls this. */
export class ConnectionClient {
  readonly endpoint: string;
  readonly #attemptId = randomUUID();
  readonly #incarnation: string;
  readonly #scope: Scope;
  readonly #fence: () => ConnectionFence;
  #wire?: AttemptWire;
  #inFlight?: () => void;
  readonly #checks: ConnectionChecks;
  readonly #signal: AbortSignal;
  readonly #mode: "discovery" | "run";
  readonly #options: AttemptOptions;
  readonly #maxFrameBytes: number;
  #permit?: Readonly<CallPermit>;
  #authBeforeCall = false;
  #frameTooLarge?: FrameTooLargeError;
  /** A 429 on any frame of this attempt, with the wait the server stated. */
  #rateLimited?: RateLimitedError;
  /** The 429 to report: before the tool call left nothing ran; on the call itself the outcome is unknown (ADR 0072). */
  #limited(sending: boolean): RateLimitedError | undefined {
    const limited = this.#rateLimited;
    return limited !== undefined && sending ? new RateLimitedError(limited.retryAfterSeconds, true) : limited;
  }
  /** The session the server issued at this attempt's initialise: kept for this attempt only, never shared, dropped
   * when the attempt closes (decision 462). */
  #session?: string;
  #started = false;
  #closed = false;

  constructor(scope: Scope, fence: () => ConnectionFence, mode: "discovery" | "run",
    signal: AbortSignal, checks: ConnectionChecks = closedConnectionChecks, options: AttemptOptions = {}) {
    this.#options = { ...options };
    this.#maxFrameBytes = resolveMaxFrameBytes(options.maxFrameBytes);
    this.#scope = structuredClone(scope);
    this.#fence = fence;
    const { entry, incarnation } = vettedDestination(fence(), this.#scope, this.#options.currentSlot);
    // A whole-address connector dials its secret URL only while its origin and display path are the fence's (ADR 0072
    // P2, checked in the hook); any other dials the fence's endpoint. The origin is checked here again either way.
    this.endpoint = checks.endpoint?.(entry.mcp.origin + entry.mcp.path) ?? entry.mcp.origin + entry.mcp.path;
    if (URL.parse(this.endpoint)?.origin !== entry.mcp.origin) throw new Error("connection-not-in-fence");
    this.#incarnation = incarnation;
    this.#mode = mode;
    this.#checks = checks;
    const timeout = options.timeoutMs ?? 30000;
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 120000) throw new Error("invalid-connection-timeout");
    this.#signal = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  }

  /** No remote result leaves a run attempt. Only the fresh, complete listing can
   * issue a permit, once, on the same client that spends it. A discovery attempt
   * returns its complete listing, every frame of it already scanned, and calls nothing. */
  async attempt(request?: { name: string; digest: string; incarnation: string; fields: Connection["tools"][number]["arguments"]; arguments: Record<string, unknown>; attestedBy?: string }) {
    if (this.#started || (request && this.#mode !== "run")) throw new Error("operation-refused");
    this.#started = true;
    const signal = this.#signal;
    const approved = structuredClone(request);
    if (approved && approved.incarnation !== this.#incarnation) throw new Error("approval-stale");
    const client = new Client({ name: "agent-core", version: "1" }, {
      capabilities: {}, versionNegotiation: { mode: "legacy" }, supportedProtocolVersions: ["2025-11-25"],
      inputRequired: { autoFulfill: false },
    });
    const transport = new StreamableHTTPClientTransport(new URL(this.endpoint), {
      fetch: this.fetch, requestInit: { redirect: "error" }, onInsufficientScope: "throw",
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    });
    const release = (this.#options.capacity ?? engineCapacity).acquire(this.#options.personKey ?? "");
    let sending = false;
    try {
      // The engine's service names resolved again first, so the fence read below and the dial stay one synchronous step.
      await refreshServiceAddresses();
      const fence = this.#fence();
      const { entry, incarnation } = vettedDestination(fence, this.#scope, this.#options.currentSlot);
      if (incarnation !== this.#incarnation) throw new Error("grant-revoked");
      const allowed = addressPolicy(entry.privateRanges, fence.denyRanges, entry.mcp.origin.startsWith("http:"));
      this.#wire = destinationDispatcher(sender, this.#attemptId, this.endpoint, allowed, signal, () => {
        const request = this.#inFlight;
        if (!request) throw new Error("grant-revoked");
        return () => {
          if (this.#inFlight !== request) throw new Error("grant-revoked");
          request();
        };
      }, this.#options.ca);
      await client.connect(transport, { signal });
      // Discovery names each tool it cannot use and why, instead of refusing the whole listing (decision 471).
      const refused = this.#mode === "discovery" ? new Map<string, string>() : undefined;
      const listing = await completeListing(client, signal, refused);
      if (!approved) return refused ? { definitions: [...listing.values()], refused: [...refused] } : undefined;
      const tool = listing.get(approved.name);
      if (!tool || definitionDigest(tool) !== approved.digest) throw new Error("tool-changed");
      if (!isEffectiveReadOnly(tool, approved.attestedBy))
        throw new Error("tool-not-read-only");
      const args = stripNullishOptionalArguments(tool, approved.fields, approved.arguments);
      checkArguments(tool, approved.fields, args);
      this.#permit = Object.freeze({ name: tool.name, digest: approved.digest, args: canonical(args) });
      sending = true;
      const result = await client.callTool({ name: tool.name, arguments: args }, { toolDefinition: sdkTool(tool), signal });
      if (result.isError) throw new Error("connection-refused");
    } catch {
      if (this.#frameTooLarge) throw this.#frameTooLarge;
      const limited = this.#limited(sending);
      if (limited) throw limited;
      if (!sending && this.#authBeforeCall) throw new Error("auth-required-before-call");
      throw new Error(sending ? "connection-outcome-unknown" : "connection-refused");
    } finally {
      this.#closed = true;
      this.#permit = undefined;
      try { await client.close(); }
      finally {
        try { await this.#wire?.close(); }
        finally { this.#wire = undefined; release(); }
      }
    }
  }

  /** Expose one approved tool's vetted metadata for an admitted run. Records the
   * complete listing in the access ledger before returning narrowed metadata only. */
  async expose(approval: Connection["tools"][number], releaseChecks: ReleaseChecks) {
    if (this.#started || this.#mode !== "run") throw new Error("operation-refused");
    this.#started = true;
    const signal = this.#signal;
    const approved = structuredClone(approval);
    if (approved.incarnation !== this.#incarnation) throw new Error("approval-stale");
    const client = new Client({ name: "agent-core", version: "1" }, {
      capabilities: {}, versionNegotiation: { mode: "legacy" }, supportedProtocolVersions: ["2025-11-25"],
      inputRequired: { autoFulfill: false },
    });
    const transport = new StreamableHTTPClientTransport(new URL(this.endpoint), {
      fetch: this.fetch, requestInit: { redirect: "error" }, onInsufficientScope: "throw",
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    });
    const release = (this.#options.capacity ?? engineCapacity).acquire(this.#options.personKey ?? "");
    const seen = { drift: false };
    try {
      // The engine's service names resolved again first, so the fence read below and the dial stay one synchronous step.
      await refreshServiceAddresses();
      const fence = this.#fence();
      const { entry, incarnation } = vettedDestination(fence, this.#scope, this.#options.currentSlot);
      if (incarnation !== this.#incarnation) throw new Error("grant-revoked");
      const allowed = addressPolicy(entry.privateRanges, fence.denyRanges, entry.mcp.origin.startsWith("http:"));
      this.#wire = destinationDispatcher(sender, this.#attemptId, this.endpoint, allowed, signal, () => {
        const request = this.#inFlight;
        if (!request) throw new Error("grant-revoked");
        return () => {
          if (this.#inFlight !== request) throw new Error("grant-revoked");
          request();
        };
      }, this.#options.ca);
      await client.connect(transport, { signal });
      return await projectConnectionTool(client, signal, this.#scope.connection, approved, this.#incarnation, releaseChecks)
        .catch((error: unknown) => { seen.drift = changed(error); throw error; });
    } catch {
      if (this.#frameTooLarge) throw this.#frameTooLarge;
      if (this.#rateLimited) throw this.#rateLimited;
      if (this.#authBeforeCall) throw new Error("auth-required-before-call");
      throw new Error(seen.drift ? "tool-changed" : "tool-unavailable");
    } finally {
      this.#closed = true;
      this.#permit = undefined;
      try { await client.close(); }
      finally {
        try { await this.#wire?.close(); }
        finally { this.#wire = undefined; release(); }
      }
    }
  }

  /** Execute one approved tool call (read-only unless the connector gate let it act) in an isolated session. Records the
   * listing and the call (including ambiguous/lost outcomes) in the access ledger,
   * and returns only the projected, scanned, model-visible result. */
  async execute(approval: Connection["tools"][number], rawArgs: Record<string, unknown>, releaseChecks: ReleaseChecks, stored?: Definition, presentation: Presentation = {}) {
    // Only checks that pinned the asker's token authorize listing during a signed run.
    const personal = hasPersonalToken(this.#checks);
    if (personal !== (this.#scope.connection.signIn === "person") || (personal && stored === undefined)) throw new Error("operation-refused");
    if ((this.#options.slotSetup === true) !== (stored !== undefined)) throw new Error("operation-refused");
    if (this.#started || this.#mode !== "run") throw new Error("operation-refused");
    this.#started = true;
    const signal = this.#signal;
    const approved = structuredClone(approval);
    if (approved.incarnation !== this.#incarnation) throw new Error("approval-stale");
    const client = new Client({ name: "agent-core", version: "1" }, {
      capabilities: {}, versionNegotiation: { mode: "legacy" }, supportedProtocolVersions: ["2025-11-25"],
      inputRequired: { autoFulfill: false },
    });
    const transport = new StreamableHTTPClientTransport(new URL(this.endpoint), {
      fetch: this.fetch, requestInit: { redirect: "error" }, onInsufficientScope: "throw",
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 0, maxReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
    });
    const release = (this.#options.capacity ?? engineCapacity).acquire(this.#options.personKey ?? "");
    let drift = false, listingPersonal = false;
    let sending = false;
    let outcome: "unknown" | "withheld" | undefined;
    try {
      // The engine's service names resolved again first, so the fence read below and the dial stay one synchronous step.
      await refreshServiceAddresses();
      const fence = this.#fence();
      const { entry, incarnation } = vettedDestination(fence, this.#scope, this.#options.currentSlot);
      if (incarnation !== this.#incarnation) throw new Error("grant-revoked");
      const allowed = addressPolicy(entry.privateRanges, fence.denyRanges, entry.mcp.origin.startsWith("http:"));
      this.#wire = destinationDispatcher(sender, this.#attemptId, this.endpoint, allowed, signal, () => {
        const request = this.#inFlight;
        if (!request) throw new Error("grant-revoked");
        return () => {
          if (this.#inFlight !== request) throw new Error("grant-revoked");
          request();
        };
      }, this.#options.ca);
      listingPersonal = personal;
      await client.connect(transport, { signal });
      let tool: Definition | undefined = stored && structuredClone(stored);
      if (tool === undefined || personal) {
        let listing: Awaited<ReturnType<typeof completeListing>> | undefined;
        try { listing = await completeListing(client, signal); }
        finally {
          await releaseChecks.writeRead({
            system: "connection", identity: "anonymous", recordType: "connection-listing",
            recordId: this.#scope.connection.destination, outcome: listing ? "ok" : "error", status: null,
          });
        }
        listingPersonal = false;
        const listed = listing.get(approved.name);
        if (personal) {
          if (!listed || definitionDigest(listed) !== approved.digest) {
            drift = true;
            throw new Error("personal-tool-changed");
          }
        } else tool = listed;
      }
      signal.throwIfAborted();
      releaseChecks.current();
      if (!tool || definitionDigest(tool) !== approved.digest) {
        drift = true;
        throw new Error("tool-changed");
      }
      if (presentation.mayAct !== true && !isEffectiveReadOnly(tool, approved.attestedBy))
        throw new Error("tool-not-read-only");
      releaseChecks.scanDecoded(tool);
      const args = stripNullishOptionalArguments(tool, approved.arguments, rawArgs);
      checkArguments(tool, approved.arguments, args);
      this.#permit = Object.freeze({ name: tool.name, digest: approved.digest, args: canonical(args) });
      sending = true;
      const sent = await client.callTool({ name: tool.name, arguments: args }, { toolDefinition: sdkTool(tool), signal })
        .then((value: unknown) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
      if (!sent.ok) {
        // A JSON-RPC error the server sent back is a definite answer: it did not act, so the call is an `error`. Anything
        // else after the frame left (the transport ended, a deadline, an abort, or a 429, which limits requests without
        // saying whether this one ran) never says whether the receiver acted, so it is `unknown` and never retried
        // (ADR 0072).
        const definite = !this.#frameTooLarge && !this.#rateLimited && !signal.aborted && serverError(sent.error);
        await releaseChecks.writeRead({
          system: "connection", identity: "anonymous", recordType: "connection-tool",
          recordId: this.#scope.connection.destination + "/" + approved.name, outcome: this.#frameTooLarge || definite ? "error" : "unknown",
          status: this.#rateLimited ? 429 : null,
        }).catch(() => undefined);
        if (this.#frameTooLarge) throw this.#frameTooLarge;
        if (definite) throw new Error("connection-result-withheld");
        outcome = "unknown";
        throw new Error("connection-outcome-unknown");
      }
      outcome = "withheld";
      return await releaseConnectionResult(this.#scope.connection, approved, this.#incarnation, tool, sent.value, releaseChecks, presentation);
    } catch {
      if (personal && drift) throw new Error("personal-tool-changed");
      if (this.#frameTooLarge) throw this.#frameTooLarge;
      const limited = this.#limited(sending);
      if (limited) throw limited;
      if (!sending && this.#authBeforeCall) throw new Error("auth-required-before-call");
      if (listingPersonal) throw new Error("personal-list-unavailable");
      if (!sending && drift) throw new Error("tool-changed");
      if (outcome === "unknown") throw new Error("connection-outcome-unknown");
      throw new Error(sending ? "connection-result-withheld" : "connection-refused");
    } finally {
      this.#closed = true;
      this.#permit = undefined;
      try { await client.close(); }
      finally {
        try { await this.#wire?.close(); }
        finally { this.#wire = undefined; release(); }
      }
    }
  }

  readonly fetch = async (url: string | URL, init?: RequestInit) => {
    if (this.#closed || this.#authBeforeCall || String(url) !== this.endpoint) throw new Error("operation-refused");
    if (init?.method === "GET") return new Response(null, { status: 405 });
    if (!this.#started || init?.method !== "POST" || typeof init.body !== "string" || Buffer.byteLength(init.body) > requestFrameBytes)
      throw new Error("operation-refused");
    const body = init.body;
    const rpc = frameObject(body);
    const method = rpc["method"];
    if (rpc["jsonrpc"] !== "2.0" || Object.keys(rpc).some(k => !["jsonrpc", "method", "params", "id"].includes(k)) ||
        (method === "notifications/initialized" ? Object.hasOwn(rpc, "id") : !Number.isSafeInteger(rpc["id"])))
      throw new Error("operation-refused");
    let operation: ConnectionOperation;
    let call: Readonly<CallPermit> | undefined;
    if (method === "initialize" || method === "notifications/initialized") operation = "mcp-session";
    else if (method === "tools/list") operation = "mcp-list";
    else if (method === "tools/call") {
      operation = "mcp-call";
      call = this.#permit;
      this.#permit = undefined;
      if (!call || canonical(rpc["params"]) !== canonical({ name: call.name, arguments: JSON.parse(call.args) as unknown }))
        throw new Error("operation-refused");
    } else throw new Error("operation-refused");
    if (method === "initialize" && canonical(rpc["params"]) !== canonical({
      capabilities: {}, clientInfo: { name: "agent-core", version: "1" }, protocolVersion: "2025-11-25",
    })) throw new Error("operation-refused");
    if (method === "notifications/initialized" && rpc["params"] !== undefined) throw new Error("operation-refused");
    if (method === "tools/list") {
      const params = rpc["params"] as { cursor?: unknown } | null | undefined;
      if (!params || typeof params !== "object" || Array.isArray(params) || Object.keys(params).some(k => k !== "cursor") ||
          (params.cursor !== undefined && (typeof params.cursor !== "string" || !params.cursor.length || params.cursor.length > 512)))
        throw new Error("operation-refused");
    }
    const signal = init.signal ? AbortSignal.any([this.#signal, init.signal]) : this.#signal;
    const live = () => {
      signal.throwIfAborted();
      const { entry, incarnation } = vettedDestination(this.#fence(), this.#scope, this.#options.currentSlot);
      if (!this.#scope.connection.enabled || incarnation !== this.#incarnation) throw new Error("grant-revoked");
      return entry;
    };
    const gate = connectionGate(this.#options.authority ?? closedAuthority, () => { live(); }, this.#checks);
    let slot: (SlotCall & { generation: number }) | undefined;
    const entry = live();
    if (entry.identity !== "anonymous") {
      // A run attempt sets up and lists a protected destination without a
      // credential. Only its one checked call may ask for the slot's
      // attachment. Protected discovery needs its own joined authority,
      // unless the connector's consumer opts in to signed setup (`slotSetup`).
      const currentSlot = this.#options.currentSlot;
      const setup = this.#options.slotSetup === true;
      if ((this.#mode !== "run" && !setup) || !currentSlot) throw new Error("slot-unavailable");
      if (setup && this.#mode === "run" && operation === "mcp-list" && !hasPersonalToken(this.#checks)) throw new Error("operation-refused");
      const generation = currentSlot(this.#scope, entry.identity);
      const check = (request: ConnectionRequest) => { gate.check(request); };
      if (operation === "mcp-call" && call && generation !== undefined) slot = { ...slotCall(this.#attemptId, body, call,
        this.#incarnation, this.#scope, this.#fence, currentSlot, check, signal, this.endpoint), generation };
      else if (setup && operation !== "mcp-call" && generation !== undefined) slot = { ...slotSetup(this.#attemptId, body, operation,
        this.#incarnation, this.#scope, this.#fence, currentSlot, check, signal, this.endpoint), generation };
    }
    const request: ConnectionRequest = slot?.request ?? Object.freeze({ attemptId: this.#attemptId, operation,
      incarnation: this.#incarnation, receiver: this.endpoint, bodyDigest: bodyDigest(body),
      identity: Object.freeze({ kind: "anonymous" as const }), ...(call ? { permit: call } : {}) });
    const current = () => { gate.check(request); };
    current();
    const sent = new Headers(init.headers);
    const protocol = sent.get("mcp-protocol-version");
    if (protocol && protocol !== "2025-11-25") throw new Error("operation-refused");
    // The SDK's transport resends the session the server issued; only this attempt's own, and none on initialise.
    const session = sent.get("mcp-session-id") ?? undefined;
    if (method === "initialize" ? session !== undefined : session !== this.#session) throw new Error("operation-refused");
    if (this.#inFlight || !this.#wire) throw new Error("operation-refused");
    // Bind the dispatcher and onRequestStart to the same bytes, including the original JSON encoding.
    const release = () => {
      current();
      this.#checks.scanDecoded(body, "request");
    };
    this.#inFlight = release;
    let response;
    try {
      response = await post(sender, this.#wire, { attemptId: this.#attemptId, endpoint: this.endpoint, operation, body, protocol, signal, session, maxFrameBytes: this.#maxFrameBytes, current: release, slot: slot && { request: slot.request, recheck: slot.recheck, generation: slot.generation, checks: this.#checks } });
    } catch (error) {
      if (error instanceof WireAuthRefusal && operation !== "mcp-call") this.#authBeforeCall = true;
      if (error instanceof FrameTooLargeError) this.#frameTooLarge = error;
      if (error instanceof RateLimitedError) this.#rateLimited = error;
    } finally { this.#inFlight = undefined; }
    if (!response) throw this.#frameTooLarge ?? this.#rateLimited ?? new Error("connection-wire-refused");
    current();
    if (method === "initialize") this.#session = response.session;
    else if (response.session !== undefined && response.session !== this.#session) throw new Error("connection-wire-refused");
    if (method === "notifications/initialized" && response.status === 202 && !response.text) return new Response(null, { status: 202 });
    if (response.status !== 200 || method === "notifications/initialized") throw new Error("connection-wire-refused");
    this.#checks.scanDecoded(response.text, "frame");
    // Every event is decoded and scanned before anything is released. An event stream may carry notifications before
    // the reply; only the one reply to this request leaves, as JSON, with the session id the SDK keeps for this attempt.
    const messages = response.kind === "events" ? eventMessages(response.text) : [frameObject(response.text)];
    let decoded: Record<string, unknown> | undefined;
    for (const message of messages) {
      this.#checks.scanDecoded(message, "decoded");
      const keys = Object.keys(message);
      if (message["jsonrpc"] !== "2.0") throw new Error("connection-wire-refused");
      if (Object.hasOwn(message, "id")) {
        if (decoded !== undefined || message["id"] !== rpc["id"] || !Object.hasOwn(message, "result") ||
            keys.some(k => !["jsonrpc", "id", "result"].includes(k))) throw new Error("connection-wire-refused");
        decoded = message;
      } else if (typeof message["method"] !== "string" || !message["method"].startsWith("notifications/") ||
          keys.some(k => !["jsonrpc", "method", "params"].includes(k))) throw new Error("connection-wire-refused");
    }
    if (decoded === undefined) throw new Error("connection-wire-refused");
    const headers = new Headers({ "content-type": "application/json" });
    if (method === "initialize" && this.#session !== undefined) headers.set("mcp-session-id", this.#session);
    return new Response(response.kind === "events" ? JSON.stringify(decoded) : response.text, { headers });
  };
}
