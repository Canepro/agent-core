import { clipRedacted, type RedactedText } from "./source-text.ts";

// Small HTTP helpers shared by the read-only tools. Provider error bodies are
// never passed on: they can echo request data, and the model only needs the
// status to explain what failed.

export type Fetch = typeof fetch;

export class HttpError extends Error {
  readonly status: number;
  /** The provider's own error code, such as Zoho's FORBIDDEN, when it gave one that passes safeCode. */
  readonly code: string | undefined;
  constructor(service: string, status: number, code?: string) {
    super(`${service} answered HTTP ${String(status)}${code === undefined ? "" : ` (${code})`}`);
    this.status = status;
    this.code = code;
  }
}

/** An upper-case error code (FORBIDDEN, INVALID_DATA); anything else is dropped, so no free text reaches a log. */
export const safeCode = (value: unknown): string | undefined => typeof value === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(value) ? value : undefined;

const maxBodyBytes = 4 * 1024 * 1024;

/**
 * The response's text; a body over `maxBytes` bytes, 4 MiB unless a file read
 * asks for more, is refused whole. The body is read as a stream and the read
 * stops at the ceiling, so a body with no content-length is never held past it.
 */
export async function readText(response: Response, service: string, maxBytes = maxBodyBytes): Promise<string> {
  const length = Number(response.headers.get("content-length") ?? "0");
  if (length > maxBytes) {
    await response.body?.cancel();
    throw new Error(`${service} response is too large`);
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        // Not awaited: cancelling one branch of a cloned body settles only once every branch is cancelled.
        reader.cancel().catch(() => undefined);
        throw new Error(`${service} response is too large`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}

export async function getJson(fetchImpl: Fetch, service: string, url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const response = await fetchImpl(url, { headers: { accept: "application/json", ...headers }, redirect: "error", signal: AbortSignal.timeout(20_000) });
  if (response.status === 204) return undefined;
  if (!response.ok) {
    await response.body?.cancel();
    throw new HttpError(service, response.status);
  }
  const text = await readText(response, service);
  return parseJson(text, service);
}

/**
 * JSON.parse with an error that holds no part of the body. Node's own
 * SyntaxError quotes the text around the fault, which can be a customer's
 * record, and failure() would pass that message to the model.
 */
export function parseJson(text: string, service: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`${service} answered with a body that is not JSON`);
  }
}

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function asArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

export function str(value: unknown): string | undefined {
  if (typeof value === "string") return value === "" ? undefined : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
}

/**
 * Cuts long free text so one tool result cannot crowd out the rest of the
 * context. It takes only text that passed redactSource (source-text.ts), so
 * a secret the cut goes through was already replaced whole; the cut keeps
 * clear of a marker, and an address it goes through is redacted, since the
 * rest of it no longer looks like one (ADR 0035).
 */
export function clip(value: RedactedText | undefined, maximum: number): string | undefined {
  return clipRedacted(value, maximum);
}

/**
 * Turns a thrown error into a result the model can read and explain. An
 * HTTP failure also carries its status and the provider's error code, which
 * the run logs as a tool failure (run.ts).
 */
export function failure(error: unknown): { error: string; status?: number; errorCode?: string } {
  if (error instanceof HttpError) return { error: error.message, status: error.status, ...(error.code === undefined ? {} : { errorCode: error.code }) };
  return { error: error instanceof Error ? error.message : String(error) };
}
