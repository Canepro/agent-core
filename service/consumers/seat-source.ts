// Guarded seat-source consumer for Rocket.Chat engine record & report calls (Step 3 §3 & §6).
// Keeps the sealed workspace engine bearer credential strictly inside service/consumers/.

import { reveal } from "../secrets/reveal.ts";
import type { Secret } from "../secrets/types.ts";
import { type Fetch } from "../tools/http.ts";
import {
  createSeatRecordClient,
  parseRetryAfter,
  SeatTransportError,
  type SeatRecordClientOptions,
  type SeatTransportExecutor,
  type SeatTransportRequest,
  type SeatTransportResponse,
} from "../seats/transport.ts";
import { SeatRecordError } from "../seats/record.ts";

export interface SeatSourceConsumerOptions {
  readonly workspaceUrl: string;
  readonly boundWorkspaceOrigin: string;
  readonly engineId: string;
  /** Sealed workspace bearer token for `/api/experimental/ai-agents.engine.*`. */
  readonly token: Secret;
  readonly transport?: Fetch;
  readonly timeoutMs?: number;
  /** Background report and connector definition writes (seats/transport.ts `reportTimeoutMs`). */
  readonly reportTimeoutMs?: number;
  /** The most bytes one report may post (seats/transport.ts). The legacy cap when unset. */
  readonly maxReportBytes?: number | (() => number);
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  if (response.body === null) {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SeatRecordError("envelope-too-large");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * The guarded executor alone: the sealed bearer attached here and nowhere else, only to the bound origin, with the
 * request's timeout, `redirect: "error"` and the response read to its byte cap before anything parses it. The record
 * client below and the token-claim client (token-agent/token-claim.ts) each build their exact paths on top.
 */
export function seatSourceExecutor(options: Omit<SeatSourceConsumerOptions, "workspaceUrl" | "engineId">): SeatTransportExecutor {
  const bound = new URL(options.boundWorkspaceOrigin).origin;
  const execute = async (req: SeatTransportRequest): Promise<SeatTransportResponse> => {
    if (new URL(req.url).origin !== bound) throw new SeatTransportError("destination-mismatch");
    const headers = new Headers(req.headers);
    headers.set("authorization", "Bearer " + reveal(options.token));

    let response: Response;
    try {
      const init: RequestInit = {
        method: req.method,
        headers,
        redirect: req.redirect,
        signal: AbortSignal.timeout(req.timeoutMs),
        ...(req.body !== undefined ? { body: new Uint8Array(req.body) } : {}),
      };
      const transport: Fetch = options.transport ?? fetch;
      response = await transport(req.url, init);
    } catch (error) {
      if (error instanceof SeatTransportError || error instanceof SeatRecordError) throw error;
      const name = error instanceof Error ? error.name : "";
      if (name === "TimeoutError" || name === "AbortError") {
        throw new SeatTransportError("source-timeout");
      }
      throw new SeatTransportError("source-transport-error");
    }

    const location = response.headers.get("location") ?? undefined;
    if (response.redirected || (response.status >= 300 && response.status < 400) || location !== undefined) {
      throw new SeatTransportError("redirect-refused");
    }
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null) {
      const parsedLength = Number(contentLength);
      if (Number.isFinite(parsedLength) && parsedLength > req.maxResponseBytes) {
        throw new SeatRecordError("envelope-too-large");
      }
    }
    const retryAfterSeconds = parseRetryAfter(response.headers.get("retry-after"), Date.now());
    const body = await readBoundedBody(response, req.maxResponseBytes);
    return {
      status: response.status,
      redirected: response.redirected,
      ...(retryAfterSeconds !== undefined && { retryAfterSeconds }),
      body,
    };
  };
  return execute;
}

/**
 * Builds a Step 3 seat record/report client whose outbound bearer credential is revealed
 * and attached strictly inside `service/consumers/seat-source.ts`, enforcing bound origin,
 * 2 s read timeout (longer for background writes), `redirect: "error"`, and pre-parse byte limits on the response stream.
 */
export function createSeatSourceConsumer(options: SeatSourceConsumerOptions) {
  const execute = seatSourceExecutor(options);
  const clientOptions: SeatRecordClientOptions = {
    workspaceUrl: options.workspaceUrl,
    boundWorkspaceOrigin: options.boundWorkspaceOrigin,
    engineId: options.engineId,
    execute,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.reportTimeoutMs !== undefined ? { reportTimeoutMs: options.reportTimeoutMs } : {}),
    ...(options.maxReportBytes !== undefined ? { maxReportBytes: options.maxReportBytes } : {}),
  };
  return createSeatRecordClient(clientOptions);
}
