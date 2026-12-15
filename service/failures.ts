import { coreLines, fill, type Lines } from "./persona.ts";
import { HttpError, safeCode } from "./tools/http.ts";

// Why a run failed, in words safe for the thread and fields safe for the log.
// Provider errors carry request and response bodies that can echo customer
// text, so only class names, codes and HTTP statuses are kept, never messages.
// A request the provider refused (4xx) also keeps its error body's fixed
// tokens, type, code and the field path it names, so the refusal can be
// diagnosed from the log; its message and any other field never are.

export type FailureCategory = "queue timeout" | "model timeout" | "tool timeout" | "step limit" | "spend limit" | "question too long" | "question refused" | "model did not start" | "provider error" | "tool error" | "ownership lost" | "approval refused" | "unexpected error";

export interface Failure {
  category: FailureCategory;
  /** A short, safe qualifier such as "HTTP 429" or "zoho_desk_ticket". */
  detail?: string | undefined;
  /** Class, code and status of the error and its cause, for the log. */
  log: Record<string, string | number>;
}

/** The fence's error code: a statement from an owner that is no longer the current one. */
export const fencedCode = "AC048";

/**
 * Whether Postgres refused this error's statement with the fence, here or in
 * an error it wraps, as Mastra's errors do. It means this process was
 * displaced, never that the work failed: another owner has the schema now.
 */
export function isFenced(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth += 1) {
    if ((current as { code?: unknown }).code === fencedCode) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

const safeName = (value: unknown): string | undefined => typeof value === "string" && /^[A-Za-z_$][\w$]{0,59}$/.test(value) ? value : undefined;
// A Postgres SQLSTATE such as 40001 or 42P01, which safeCode's leading letter would drop.
const sqlState = (value: unknown): string | undefined => typeof value === "string" && /^[0-9A-Z]{5}$/.test(value) ? value : undefined;

function facts(error: unknown): { errorClass?: string; code?: string; status?: number } {
  if (!(error instanceof Error)) return {};
  const fields = error as Error & { statusCode?: unknown; status?: unknown; code?: unknown };
  const status = typeof fields.statusCode === "number" ? fields.statusCode : typeof fields.status === "number" ? fields.status : undefined;
  const errorClass = safeName(error.name === "Error" ? error.constructor.name : error.name);
  const code = safeCode(fields.code) ?? sqlState(fields.code);
  return { ...(errorClass === undefined ? {} : { errorClass }), ...(code === undefined ? {} : { code }), ...(status === undefined ? {} : { status }) };
}

const httpStatus = (value: unknown): number | undefined => {
  const number = typeof value === "string" && /^[45][0-9]{2}$/.test(value) ? Number(value) : value;
  return typeof number === "number" && Number.isInteger(number) && number >= 400 && number <= 599 ? number : undefined;
};

/**
 * The status in the body of a successful response. OpenRouter sends a limit
 * or failure it meets after answering 200 as {"error":{"code":429,...}}.
 * Streamed, Mastra's OpenRouter provider passes that object on as the
 * stream's error, and Mastra's loop makes it an Error with the object's
 * fields, code among them (getErrorFromUnknown); not streamed, the provider
 * throws an APICallError with statusCode 200 and the object as its data.
 */
function bodyStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const fields = error as { statusCode?: unknown; code?: unknown; data?: unknown };
  if (fields.statusCode === 200) return typeof fields.data === "object" && fields.data !== null ? httpStatus((fields.data as { code?: unknown }).code) : undefined;
  return fields.statusCode === undefined ? httpStatus(fields.code) : undefined;
}

const causeOf = (error: unknown): unknown => error instanceof Error ? (error.cause ?? (error as { lastError?: unknown }).lastError) : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** A provider's fixed error token, such as invalid_request_error or 400: never free text, a host or a host:port. */
const providerToken = (value: unknown): string | number | undefined =>
  typeof value === "number" && Number.isInteger(value) ? value : typeof value === "string" && /^[A-Za-z][\w-]{0,63}$/.test(value) ? value : undefined;
/** The request field a provider names as a plain path, such as tools.0.function.parameters: never quoted text. */
const fieldPath = (value: unknown): string | undefined =>
  typeof value === "string" && value.length <= 128 && /^[A-Za-z_][\w-]*(?:\.[\w-]+|\[\d+\])*$/.test(value) ? value : undefined;
const maxBodyChars = 16_384;

/** A refused request's parsed error body: the SDK's `data`, else its raw `responseBody` when that is short JSON. */
function refusedBody(fields: { data?: unknown; responseBody?: unknown }): Record<string, unknown> | undefined {
  if (isRecord(fields.data)) return fields.data;
  if (typeof fields.responseBody !== "string" || fields.responseBody.length > maxBodyChars) return undefined;
  try {
    const parsed: unknown = JSON.parse(fields.responseBody);
    return isRecord(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

/**
 * The fixed tokens of a model request the provider refused with a 4xx, from the first AI SDK APICallError in the
 * chain (here, as a cause or as a retry's last error); any other refused call adds none: the OpenAI-compatible error object's
 * `type`, `code` and `param`, each kept only when it is a token or a field path. Its `message` is never read.
 */
function refusalTokens(error: unknown): Record<string, string | number> {
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 6 && isRecord(current) && !seen.has(current); depth += 1) {
    seen.add(current);
    const status = current["statusCode"];
    if (current["name"] === "AI_APICallError" && typeof status === "number" && status >= 400 && status < 500) {
      const body = refusedBody(current);
      const object = isRecord(body?.["error"]) ? body["error"] : body;
      if (object === undefined) return {};
      const type = providerToken(object["type"]), code = providerToken(object["code"]), param = fieldPath(object["param"]);
      return { ...(type === undefined ? {} : { providerErrorType: type }), ...(code === undefined ? {} : { providerErrorCode: code }), ...(param === undefined ? {} : { providerErrorParam: param }) };
    }
    current = current["cause"] ?? current["lastError"];
  }
  return {};
}

/** The HTTP status of a failed model call: the one in a 200 response's body first, else the response's own. */
function providerStatus(error: unknown): number | undefined {
  const inner = causeOf(error);
  return bodyStatus(error) ?? bodyStatus(inner) ?? facts(error).status ?? facts(inner).status;
}

/** A rate limit or a provider-side failure: a short wait may get an answer, so the run retries it (processors.ts). */
export function providerBusy(error: unknown): boolean {
  const status = providerStatus(error);
  return status !== undefined && (status === 429 || status >= 500);
}

/** The name the refusal carries through Mastra's processor errors, which keep a cause's name. */
export const questionTooLongName = "QuestionTooLong";

/** A question that, with the instructions, does not fit the prompt budget. Its message names no content. */
export class QuestionTooLong extends Error {
  override name = questionTooLongName;
  constructor() { super("the question and the instructions exceed the prompt budget"); }
}

/** Whether this error, or an error it wraps, is the refusal above: Mastra wraps a processor's error three deep. */
export function isQuestionTooLong(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth += 1) {
    if ((current as { name?: unknown }).name === questionTooLongName) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** The name the scan refusal carries through Mastra's processor errors, which keep a cause's name. */
export const promptRefusedName = "PromptRefused";

/** A turn whose messages or request hold a registered value (processors.ts). Its message names no content. */
export class PromptRefused extends Error {
  override name = promptRefusedName;
  constructor() { super("prompt-refused"); }
}

/** Whether this error, or an error it wraps, is the scan refusal above. */
export function isPromptRefused(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth += 1) {
    if ((current as { name?: unknown }).name === promptRefusedName) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

/** The name a refused model request carries through the AI SDK's and Mastra's errors, which keep a cause's name. */
export const modelCallRefusedName = "ModelCallRefused";

/**
 * A model request the route's day call cap refused before it was sent (model-route.ts gatedModel). Only a full cap
 * throws it: a storage fault while taking the call rejects with its own error. Its message names no content.
 */
export class ModelCallRefused extends Error {
  override name = modelCallRefusedName;
  constructor() { super("model-call-refused"); }
}

/** Whether this error, or an error it wraps as a cause or a retry's last error, is the refusal above. */
export function isModelCallRefused(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null && !seen.has(current); depth += 1) {
    seen.add(current);
    const fields = current as { name?: unknown; cause?: unknown; lastError?: unknown };
    if (fields.name === modelCallRefusedName) return true;
    current = fields.cause ?? fields.lastError;
  }
  return false;
}

/**
 * Whether a model call ended before its first content: Mastra's first-content
 * timeout (modelSettings.timeout.firstChunkMs), here or in an error it wraps.
 * Response metadata and keepalives are not content; reasoning and tool-call
 * parts are (#210).
 */
export function isSilent(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && typeof current === "object" && current !== null; depth += 1) {
    const fields = current as { name?: unknown; timeoutType?: unknown; cause?: unknown };
    if (fields.name === "MastraTimeoutError" && fields.timeoutType === "firstChunk") return true;
    current = fields.cause;
  }
  return false;
}

/** The category of a thrown error, with its class, code and cause for the log. */
export function classifyError(error: unknown): Failure {
  const top = facts(error);
  const inner = causeOf(error);
  const cause = facts(inner);
  const log: Record<string, string | number> = {};
  if (top.errorClass !== undefined) log["errorClass"] = top.errorClass;
  if (top.code !== undefined) log["errorCode"] = top.code;
  if (cause.errorClass !== undefined) log["causeClass"] = cause.errorClass;
  if (cause.code !== undefined) log["causeCode"] = cause.code;
  const status = providerStatus(error);
  if (status !== undefined) log["status"] = status;
  if (error instanceof HttpError) return { category: "tool error", detail: error.message, log };
  // Refused before any model call: the question does not fit the model's prompt budget (#209).
  if (isQuestionTooLong(error)) return { category: "question too long", log };
  // Refused before any model call: the turn holds a value registered with the scanner (design 2b section 1).
  if (isPromptRefused(error)) return { category: "question refused", log };
  // An approved workspace call that was already run, or changed since its approval, never runs (ADR 0070).
  if (top.errorClass === "ApprovalReplayRefused") return { category: "approval refused", log };
  // The model sent nothing before the first-content timeout, on the call and on its one retry (#210).
  if (isSilent(error)) return { category: "model did not start", log };
  // The fence refused a write: another copy owns the database now, so this run cannot be saved (ADR 0050).
  if (isFenced(error)) return { category: "ownership lost", log };
  // Refused before the request was sent: the route's day call cap is used up, mid-turn (design section 6 item 4).
  if (isModelCallRefused(error)) return { category: "spend limit", log };
  const code = top.code ?? cause.code;
  if (status !== undefined || top.errorClass?.startsWith("AI_") === true || (code !== undefined && /^(UND_ERR|ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE)/.test(code))) {
    return { category: "provider error", detail: status !== undefined ? `HTTP ${String(status)}` : code ?? top.errorClass, log: { ...log, ...refusalTokens(error) } };
  }
  return { category: "unexpected error", detail: top.errorClass, log };
}

/** The line the thread shows for a failed run, in the persona's words; the category is always named. */
export function failureText(failure: Failure, limits: { deadlineSeconds: number; maxSteps: number }, lines: Lines = coreLines): string {
  const detail = failure.detail === undefined ? "" : ` (${failure.detail})`;
  const seconds = String(limits.deadlineSeconds);
  switch (failure.category) {
    case "queue timeout": return fill(lines.queueTimeout, { seconds });
    case "model timeout": return fill(lines.modelTimeout, { seconds });
    case "tool timeout": return fill(lines.toolTimeout, { seconds, tool: failure.detail ?? "A tool" });
    case "step limit": return fill(lines.stepLimit, { steps: String(limits.maxSteps) });
    case "spend limit": return lines.spendLimit;
    case "question too long": return lines.questionTooLong;
    case "question refused": return lines.questionRefused;
    case "model did not start": return lines.modelDidNotStart;
    case "provider error": {
      const status = failure.log["status"];
      return fill(typeof status === "number" && (status === 429 || status >= 500) ? lines.providerBusy : lines.providerError, { detail });
    }
    case "tool error": return fill(lines.toolError, { detail });
    // What the app's stale check would say later: the service restarted under this question.
    case "ownership lost": return lines.lost;
    case "approval refused": return lines.approvalRefused;
    case "unexpected error": return fill(lines.unexpectedError, { detail });
  }
}
