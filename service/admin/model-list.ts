import { keyHeaders } from "../consumers/model.ts";
import { modelIdPattern } from "../model-catalogue.ts";
import { offline } from "../offline.ts";
import { labelModel, type ModelLabels, type ProviderModel } from "../model-labels.ts";
import { containsSecretShape } from "../tools/secret-shapes.ts";
import type { KeyRead, ProviderEntry } from "./providers.ts";

// A provider's own model list, read with its stored key (ADR 0079, "the administrator chooses the models", section 2).
// The address comes only from code: the kind's fixed base (model-destinations.ts providerBases) and the path below,
// never a caller value, so an entry with its own `url`, or a kind with no reader here, answers `{ listed: false }` and
// sends nothing; the administrator types model ids instead. Every page goes to the same origin and path, with
// redirects refused and one 10-second deadline for the whole read, every page and body included; bodies count against 4 MiB and 2,000 models across all pages together.
// Anthropic's next-page cursor must be a valid model id that is not shaped like a key. Each parser keeps only the
// fields listed, strings at most 200 characters with control characters removed. An id the route schema refuses is
// still listed, marked `routable: false`. Nothing is stored: answers are kept in memory per entry and key fingerprint
// for 10 minutes, a refresh reads again at most once a minute, and concurrent reads share one request.

const maxBytes = 4 * 1024 * 1024;
const maxModels = 2000;
const readMs = 10_000;
const keepMs = 10 * 60_000;
const refreshMs = 60_000;

type Raw = Record<string, unknown>;
const isRecord = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => typeof value === "string" || typeof value === "number" ? String(value).replace(/\p{Cc}/gu, "").slice(0, 200) : undefined;
const count = (value: unknown): number | undefined => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
const day = (value: unknown): string | undefined => {
  const at = typeof value === "number" ? new Date(value * 1000) : typeof value === "string" ? new Date(value) : undefined;
  return at === undefined || Number.isNaN(at.getTime()) ? undefined : at.toISOString().slice(0, 10);
};
const textOutput = (modalities: unknown): boolean | undefined => Array.isArray(modalities) ? modalities.includes("text") : undefined;

/** USD per token, as the provider writes it, to USD per million tokens with exact decimal arithmetic. */
export function perMillion(value: unknown): string | undefined {
  const match = /^(\d{1,12})(?:\.(\d{1,18}))?$/.exec(typeof value === "string" ? value : typeof value === "number" ? String(value) : "");
  if (match === null) return undefined;
  const fraction = (match[2] ?? "").padEnd(6, "0");
  const whole = `${match[1] ?? "0"}${fraction.slice(0, 6)}`.replace(/^0+(?=\d)/, "");
  const rest = fraction.slice(6).replace(/0+$/, "");
  return rest === "" ? whole : `${whole}.${rest}`;
}

/** A provider's token prices and whether its pricing names any other fee (per request, search, image or audio). */
function pricing(raw: unknown): Pick<ProviderModel, "price" | "extraFees"> {
  if (!isRecord(raw)) return {};
  const tokenFields = new Set(["prompt", "completion", "input", "output", "input_cache_read", "input_cache_write", "input_cache_write_1h", "internal_reasoning", "overrides"]);
  const extraFees = Object.entries(raw).some(([name, value]) => !tokenFields.has(name) && perMillion(value) !== undefined && perMillion(value) !== "0");
  const input = perMillion(raw["prompt"] ?? raw["input"]);
  const output = perMillion(raw["completion"] ?? raw["output"]);
  const cachedInput = perMillion(raw["input_cache_read"]);
  return {
    ...(input === undefined || output === undefined ? {} : { price: { input, output, ...(cachedInput === undefined ? {} : { cachedInput }) } }),
    ...(extraFees ? { extraFees } : {}),
  };
}

interface Reader { readonly path: string; readonly model: (raw: Raw) => ProviderModel; readonly paged?: true }
const readers: Readonly<Record<string, Reader>> = {
  openai: { path: "/models", model: (raw) => ({ id: text(raw["id"]) ?? "", released: day(raw["created"]), retires: day(raw["shutdown_date"]) }) },
  groq: {
    path: "/models",
    model: (raw) => ({
      id: text(raw["id"]) ?? "", released: day(raw["created"]), retires: raw["active"] === false ? "inactive" : undefined,
      window: count(raw["context_window"]), chat: textOutput(raw["output_modalities"]), ...pricing(raw["pricing"]),
    }),
  },
  openrouter: {
    path: "/models",
    model: (raw) => ({
      id: text(raw["id"]) ?? "", released: day(raw["created"]), retires: day(raw["expiration_date"]), window: count(raw["context_length"]),
      chat: isRecord(raw["architecture"]) ? textOutput(raw["architecture"]["output_modalities"]) : undefined, ...pricing(raw["pricing"]),
    }),
  },
  anthropic: {
    path: "/models?limit=1000", paged: true,
    model: (raw) => ({
      id: text(raw["id"]) ?? "", name: text(raw["display_name"]), released: day(raw["created_at"]), window: count(raw["max_input_tokens"]), chat: true,
      retires: day(raw["retires_at"]) ?? day(raw["deprecated_at"]) ?? (raw["lifecycle"] === "retired" ? "inactive" : undefined),
    }),
  },
};

/** An id the route schema takes and that is not shaped like a key: only such an id may become a route or a cursor. */
export const routableId = (id: string): boolean => id.length <= 200 && modelIdPattern.test(id) && !containsSecretShape(id);

export type ListedModel = { readonly id: string; readonly name?: string; readonly routable: boolean } & ModelLabels;
export type ListAnswer =
  | { readonly ok: true; readonly listed: false }
  | { readonly ok: true; readonly listed: true; readonly models: readonly ListedModel[] }
  | { readonly ok: false; readonly status: 409 | 502; readonly code: string };

class ListFailed extends Error {
  override name = "ListFailed";
  readonly code: "provider-key-refused" | "provider-list-unavailable";
  readonly statusClass: string;
  constructor(code: "provider-key-refused" | "provider-list-unavailable", statusClass: string) { super(code); this.code = code; this.statusClass = statusClass; }
}

/** One page's body, counted against what earlier pages already used. */
async function page(url: string, headers: Headers, used: { bytes: number }, deadline: AbortSignal): Promise<unknown> {
  let response: Response;
  try { response = await fetch(url, { method: "GET", headers, redirect: "error", signal: deadline }); } catch {
    throw new ListFailed("provider-list-unavailable", deadline.aborted ? "timeout" : "transport");
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const refused = response.status === 401 || response.status === 403;
    throw new ListFailed(refused ? "provider-key-refused" : "provider-list-unavailable", `${String(Math.floor(response.status / 100))}xx`);
  }
  const chunks: Uint8Array[] = [];
  const reader = response.body?.getReader();
  try {
    for (let next = await reader?.read(); next !== undefined && !next.done; next = await reader?.read()) {
      used.bytes += next.value.byteLength;
      if (used.bytes > maxBytes) throw new ListFailed("provider-list-unavailable", "too-large");
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch (error) {
    await reader?.cancel().catch(() => undefined);
    throw error instanceof ListFailed ? error : new ListFailed("provider-list-unavailable", deadline.aborted ? "timeout" : "bad-body");
  }
}

async function readAll(base: string, reader: Reader, headers: Headers): Promise<ProviderModel[]> {
  const used = { bytes: 0 };
  // One deadline for the whole read: each fetch and each body read takes this signal, so a slow or trickling provider
  // ends at ten seconds however many pages it sends.
  const deadline = AbortSignal.timeout(readMs);
  const models: ProviderModel[] = [];
  let url = base + reader.path;
  for (let pages = 1; ; pages++) {
    const body = await page(url, headers, used, deadline);
    if (!isRecord(body) || !Array.isArray(body["data"])) throw new ListFailed("provider-list-unavailable", "bad-body");
    for (const raw of body["data"]) {
      if (isRecord(raw) && text(raw["id"]) !== undefined) models.push(reader.model(raw));
      if (models.length > maxModels) throw new ListFailed("provider-list-unavailable", "too-many");
    }
    if (reader.paged !== true || body["has_more"] !== true) return models;
    const cursor = body["last_id"];
    if (pages >= 10 || typeof cursor !== "string" || !routableId(cursor)) throw new ListFailed("provider-list-unavailable", "bad-cursor");
    url = `${base}${reader.path}&after_id=${encodeURIComponent(cursor)}`;
  }
}

export interface ModelListDeps {
  /** Each kind's fixed base address (model-destinations.ts providerBases). */
  readonly bases: Readonly<Record<string, string>>;
  /** The live entry's key (providers.ts readProviderKey). */
  readonly key: (entry: ProviderEntry) => Promise<KeyRead>;
  readonly log: (line: Record<string, unknown>) => void;
}

/** The model list reader: `read` answers one provider's labelled list, or why it has none. */
export function modelLists(deps: ModelListDeps) {
  const kept = new Map<string, { readonly key: string; readonly at: number; readonly answer: Promise<ListAnswer> }>();
  const read = async (entry: ProviderEntry, refresh: boolean): Promise<ListAnswer> => {
    const reader = readers[entry.provider];
    const base = deps.bases[entry.provider];
    if (entry.url !== undefined || reader === undefined || base === undefined) return { ok: true, listed: false };
    // Offline, no public model address is reached, even for an entry written before the switch was turned on, and no
    // list kept from before is shown.
    if (offline()) return { ok: false, status: 409, code: "offline-public-destination" };
    const key = await deps.key(entry);
    if (key.state !== "set") return { ok: false, status: 409, code: key.state === "missing" ? "provider-key-missing" : key.reason };
    // Kept per key, by the slot's keyed fingerprint: a generation restarts at 1 once a provider's slots are erased.
    const cacheKey = key.version;
    const held = kept.get(entry.id);
    const age = held === undefined ? Infinity : Date.now() - held.at;
    if (held?.key === cacheKey && age < (refresh ? refreshMs : keepMs)) return held.answer;
    const answer = (async (): Promise<ListAnswer> => {
      const headers = new Headers(keyHeaders(key.key, base));
      try {
        const now = new Date();
        const models = (await readAll(base, reader, headers)).map((model) => ({
          id: model.id, ...(model.name === undefined ? {} : { name: model.name }), routable: routableId(model.id), ...labelModel(entry.provider, model, now),
        }));
        deps.log({ event: "admin-provider-list-read", provider: entry.id, outcome: "listed", models: models.length });
        return { ok: true, listed: true, models };
      } catch (error) {
        const failed = error instanceof ListFailed ? error : new ListFailed("provider-list-unavailable", "internal");
        deps.log({ event: "admin-provider-list-read", provider: entry.id, outcome: failed.code, statusClass: failed.statusClass });
        return { ok: false, status: 502, code: failed.code };
      }
    })();
    kept.set(entry.id, { key: cacheKey, at: Date.now(), answer });
    // A failed read is not kept, so the next read tries again.
    void answer.then((done) => { if (!done.ok && kept.get(entry.id)?.answer === answer) kept.delete(entry.id); });
    return answer;
  };
  return { read };
}
