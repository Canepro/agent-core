// Step 3 transport shell for Rocket.Chat engine record & report routes (Step 3 §3 & §6).
// Enforces bound workspace origin, exact experimental paths, 2 s read timeout, a longer background write timeout, no redirects,
// body byte caps before parse, and zero requests to any wrong-origin receiver.

import { randomUUID } from "node:crypto";
import { evaluateSeatEnvelope110, MAX_ENVELOPE_BYTES, type EvaluatedSeatEnvelope } from "./envelope.ts";
import {
  boundedRetryAfterSeconds, type HeadState, offeredVersions, parseJsonObject, parseStoredDefinitions, REFUSAL_REASON_PATTERN, reportHeads, REPORT_VERSION_PATTERN,
} from "./answer-parse.ts";
import { SeatRecordError, type DecodeRecord110Options } from "./record.ts";
import {
  MAX_DEFINITION_CHUNK_BYTES,
  type ConnectorDefinitionChunk,
  type StoredDefinitionAck,
} from "./setup.ts";

export const SEAT_SOURCE_TIMEOUT_MS = 2_000;
/** Background writes (the page report and connector definition chunks) wait longer than reads: 10 s unless set. */
export const DEFAULT_SEAT_REPORT_TIMEOUT_MS = 10_000;
export const MIN_SEAT_REPORT_TIMEOUT_MS = 1_000;
export const MAX_SEAT_REPORT_TIMEOUT_MS = 60_000;

/** TOKEN_AGENT_PAGE_REPORT_TIMEOUT_MS: whole milliseconds, 1000 to 60000, 10000 when unset or empty. */
export function pageReportTimeoutMs(raw: string | undefined): number {
  if (raw === undefined || raw === "") return DEFAULT_SEAT_REPORT_TIMEOUT_MS;
  const value = /^[0-9]+$/.test(raw) ? Number.parseInt(raw, 10) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < MIN_SEAT_REPORT_TIMEOUT_MS || value > MAX_SEAT_REPORT_TIMEOUT_MS) {
    throw new Error("setting-invalid: TOKEN_AGENT_PAGE_REPORT_TIMEOUT_MS");
  }
  return value;
}
export const MAX_REPORT_BODY_BYTES = 256 * 1024;
export { ACCEPTED_REPORT_VERSIONS_FIELD, type HeadState, MAX_RETRY_AFTER_SECONDS, parseRetryAfter } from "./answer-parse.ts";

export const SEAT_HEAD_PATH = "/api/experimental/ai-agents.engine.head";
export const SEAT_VERSION_PATH = "/api/experimental/ai-agents.engine.version";
export const SEAT_REPORT_PATH = "/api/experimental/ai-agents.engine.report";
export const SEAT_CONNECTOR_DEFINITIONS_PATH = "/api/experimental/ai-agents.engine.connectorDefinitions";

export interface SeatTransportRequest {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Buffer;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  readonly redirect: "error";
}

export interface SeatTransportResponse {
  readonly status: number;
  readonly redirected?: boolean;
  readonly location?: string;
  /** Bounded server `Retry-After` wait in whole seconds (`0..600`), parsed by the seat-source consumer. */
  readonly retryAfterSeconds?: number;
  readonly body: Buffer;
}

/**
 * The workspace answered a report with a 4xx refusal (`{ success: false, error }`). `reason` is its error code when that
 * is a plain code, else `unlisted`; `offered` is the versions it named, if any; `sent` is the version the engine sent.
 */
export class SeatReportRefusedError extends Error {
  readonly code = "report-refused";
  readonly reason: string;
  readonly sent: string;
  readonly offered: readonly string[] | undefined;
  /** The HTTP status, when the transport has one. A peer-state reset looks at 400 and 413 only. */
  readonly status: number | undefined;
  constructor(reason: string, sent: string, offered: readonly string[] | undefined, status?: number) {
    super(`report-refused: ${reason}`);
    this.name = "SeatReportRefusedError";
    this.reason = reason;
    this.sent = sent;
    this.offered = offered;
    this.status = status;
  }
}

export type SeatTransportExecutor = (req: SeatTransportRequest) => Promise<SeatTransportResponse>;

export class SeatTransportError extends Error {
  readonly code: string;
  readonly retryAfterSeconds?: number;
  readonly retryAfterMs?: number;
  constructor(code: string, retryAfterSeconds?: number) {
    super(code);
    this.name = "SeatTransportError";
    this.code = code;
    const bounded = boundedRetryAfterSeconds(retryAfterSeconds);
    if (bounded !== undefined) {
      this.retryAfterSeconds = bounded;
      this.retryAfterMs = bounded * 1000;
    }
  }
}

export type ConnectorDefinitionChunkReply =
  | { readonly ok: true; readonly status: "staged" | "committed" }
  | { readonly ok: false; readonly status: number; readonly reason: string; readonly retryAfterSeconds?: number };

function normalizeOrigin(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SeatTransportError("invalid-workspace-url");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    throw new SeatTransportError("invalid-workspace-url");
  }
  if (parsed.protocol !== "https:") {
    throw new SeatTransportError("https-required");
  }
  return parsed;
}

export interface SeatRecordClientOptions {
  readonly workspaceUrl: string;
  readonly boundWorkspaceOrigin: string;
  readonly engineId: string;
  /** Guarded transport executor (attaches workspace credentials inside its consumer boundary). */
  readonly execute: SeatTransportExecutor;
  /** Reads (head and version), at most 2 s. */
  readonly timeoutMs?: number;
  /** Background writes (report and connector definition chunks), at most 60 s; 10 s when unset. */
  readonly reportTimeoutMs?: number;
  /**
   * The most bytes one report may post. A number, or a read of the negotiated cap. The legacy 256 KiB cap when unset.
   * The absolute ceiling is 1 MiB; a larger request is still refused locally.
   */
  readonly maxReportBytes?: number | (() => number);
}

export type SeatRecordClient = ReturnType<typeof createSeatRecordClient>;
export function createSeatRecordClient(options: SeatRecordClientOptions) {
  const base = normalizeOrigin(options.workspaceUrl);
  const bound = normalizeOrigin(options.boundWorkspaceOrigin);
  if (base.origin !== bound.origin) {
    throw new SeatTransportError("destination-mismatch");
  }
  const basePath = base.pathname.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? SEAT_SOURCE_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > SEAT_SOURCE_TIMEOUT_MS) {
    throw new SeatTransportError("invalid-timeout");
  }
  const reportTimeoutMs = options.reportTimeoutMs ?? DEFAULT_SEAT_REPORT_TIMEOUT_MS;
  if (!Number.isSafeInteger(reportTimeoutMs) || reportTimeoutMs <= 0 || reportTimeoutMs > MAX_SEAT_REPORT_TIMEOUT_MS) {
    throw new SeatTransportError("invalid-timeout");
  }

  function buildUrl(routePath: string, query?: Record<string, string>): string {
    const suffix = query === undefined ? "" : `?${new URLSearchParams(query).toString()}`;
    const url = new URL(`${basePath}${routePath}${suffix}`, base.origin);
    if (url.origin !== bound.origin) throw new SeatTransportError("destination-mismatch");
    return url.toString();
  }

  async function send(req: SeatTransportRequest): Promise<SeatTransportResponse> {
    const target = new URL(req.url);
    if (target.origin !== bound.origin) throw new SeatTransportError("destination-mismatch");
    const response = await options.execute(req);
    if (response.redirected === true || (response.status >= 300 && response.status < 400) || response.location !== undefined) {
      throw new SeatTransportError("redirect-refused");
    }
    if (response.body.byteLength > req.maxResponseBytes) {
      throw new SeatRecordError("envelope-too-large");
    }
    return response;
  }

  return {
    async fetchHead(seatId: string, recordOptions: DecodeRecord110Options, requestId: string = randomUUID()): Promise<EvaluatedSeatEnvelope> {
      const response = await send({
        method: "GET",
        url: buildUrl(SEAT_HEAD_PATH, { seat: seatId }),
        headers: {
          "x-request-id": requestId,
          accept: "application/json",
        },
        timeoutMs,
        maxResponseBytes: MAX_ENVELOPE_BYTES,
        redirect: "error",
      });
      if (response.status !== 200) throw new SeatTransportError(`source-http-${String(response.status)}`, response.retryAfterSeconds);
      return evaluateSeatEnvelope110(
        response.body,
        { requestId, engineId: options.engineId, seatId, kind: "head" },
        recordOptions,
      );
    },

    async fetchVersion(
      seatId: string,
      version: number,
      recordOptions: DecodeRecord110Options,
      requestId: string = randomUUID(),
    ): Promise<EvaluatedSeatEnvelope | { readonly ok: false; readonly reason: "version-unavailable" }> {
      if (!Number.isSafeInteger(version) || version < 1) throw new SeatRecordError("invalid-version");
      const response = await send({
        method: "GET",
        url: buildUrl(SEAT_VERSION_PATH, { seat: seatId, version: String(version) }),
        headers: {
          "x-request-id": requestId,
          accept: "application/json",
        },
        timeoutMs,
        maxResponseBytes: MAX_ENVELOPE_BYTES,
        redirect: "error",
      });
      if (response.status === 404) return Object.freeze({ ok: false as const, reason: "version-unavailable" as const });
      if (response.status !== 200) throw new SeatTransportError(`source-http-${String(response.status)}`, response.retryAfterSeconds);
      return evaluateSeatEnvelope110(
        response.body,
        { requestId, engineId: options.engineId, seatId, kind: "version", requestedVersion: version },
        recordOptions,
      );
    },

    /**
     * Posts one report. The answer gives the head hints, any committed `storedDefinitions` tuples, and from a
     * workspace that advertises them, the report versions it accepts (`acceptedReportVersions`). HTTP 429 throws
     * `SeatTransportError` carrying bounded `retryAfterSeconds`; other 4xx refusals with a code throw
     * `SeatReportRefusedError`.
     */
    async postReport(report: object, requestId: string = randomUUID()): Promise<{
      readonly headHints: readonly string[];
      readonly headStates?: readonly HeadState[];
      readonly acceptedReportVersions?: readonly string[];
      readonly storedDefinitions?: readonly StoredDefinitionAck[];
      readonly body?: Record<string, unknown>;
    }> {
      const body = Buffer.from(JSON.stringify(report), "utf8");
      const configured = typeof options.maxReportBytes === "function" ? options.maxReportBytes() : options.maxReportBytes ?? MAX_REPORT_BODY_BYTES;
      const cap = Math.min(Math.max(configured, 1), 1024 * 1024);
      if (body.byteLength > cap) {
        throw new SeatTransportError("report-too-large");
      }
      const response = await send({
        method: "POST",
        url: buildUrl(SEAT_REPORT_PATH),
        headers: {
          "x-request-id": requestId,
          "content-type": "application/json",
        },
        body,
        timeoutMs: reportTimeoutMs,
        maxResponseBytes: MAX_ENVELOPE_BYTES,
        redirect: "error",
      });
      if (response.status === 429) {
        throw new SeatTransportError("report-http-429", response.retryAfterSeconds);
      }
      const parsed = parseJsonObject(response.body);
      if (response.status >= 400 && response.status < 500 && parsed?.["success"] === false && typeof parsed["error"] === "string") {
        const sent = (report as { readonly contractVersion?: unknown }).contractVersion;
        throw new SeatReportRefusedError(
          REFUSAL_REASON_PATTERN.test(parsed["error"]) ? parsed["error"] : "unlisted",
          typeof sent === "string" && REPORT_VERSION_PATTERN.test(sent) ? sent : "unknown",
          offeredVersions(parsed),
          response.status,
        );
      }
      if (response.status < 200 || response.status >= 300) {
        throw new SeatTransportError(`report-http-${String(response.status)}`, response.retryAfterSeconds);
      }
      // Optional non-authoritative head hints (answer-parse.ts reportHeads): a reason for a fresh fetchHead, never a floor.
      // A non-JSON or empty 2xx acknowledgement is valid and carries no hints and no offer.
      const { headHints, headStates } = reportHeads(parsed?.["heads"]);
      const offered = parsed === undefined ? undefined : offeredVersions(parsed);
      const storedDefinitions = parsed === undefined ? undefined : parseStoredDefinitions(parsed);
      return Object.freeze({
        headHints,
        ...(headStates !== undefined && { headStates }),
        ...(offered !== undefined && { acceptedReportVersions: offered }),
        ...(storedDefinitions !== undefined && { storedDefinitions }),
        ...(parsed !== undefined && { body: parsed }),
      });
    },

    /**
     * Posts one `<= 96 KiB` connector definition chunk to `/api/experimental/ai-agents.engine.connectorDefinitions`.
     * Returns `{ ok: true, status }` on 2xx, `{ ok: false, status, reason }` on a 4xx refusal (such as 409 obsolete /
     * conflict or 413 quota), and throws `SeatTransportError` (with bounded `retryAfterSeconds`) on 429 or 5xx.
     */
    async postConnectorDefinitionsChunk(
      chunk: ConnectorDefinitionChunk,
      requestId: string = randomUUID(),
    ): Promise<ConnectorDefinitionChunkReply> {
      const body = Buffer.from(JSON.stringify(chunk), "utf8");
      if (body.byteLength > MAX_DEFINITION_CHUNK_BYTES) {
        throw new SeatTransportError("definition-chunk-too-large");
      }
      const response = await send({
        method: "POST",
        url: buildUrl(SEAT_CONNECTOR_DEFINITIONS_PATH),
        headers: {
          "x-request-id": requestId,
          "content-type": "application/json",
        },
        body,
        timeoutMs: reportTimeoutMs,
        maxResponseBytes: MAX_ENVELOPE_BYTES,
        redirect: "error",
      });
      if (response.status === 429) {
        throw new SeatTransportError("definitions-http-429", response.retryAfterSeconds);
      }
      const parsed = parseJsonObject(response.body);
      if (response.status >= 400 && response.status < 500 && parsed?.["success"] === false && typeof parsed["error"] === "string") {
        const retryAfterSeconds = boundedRetryAfterSeconds(response.retryAfterSeconds);
        return Object.freeze({
          ok: false as const,
          status: response.status,
          reason: REFUSAL_REASON_PATTERN.test(parsed["error"]) ? parsed["error"] : "unlisted",
          ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
        });
      }
      if (response.status < 200 || response.status >= 300) {
        throw new SeatTransportError(`definitions-http-${String(response.status)}`, response.retryAfterSeconds);
      }
      const status = parsed?.["status"] === "committed" ? "committed" as const : "staged" as const;
      return Object.freeze({ ok: true as const, status });
    },
  };
}
