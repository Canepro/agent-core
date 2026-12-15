import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { checkJson } from "../secrets/handoff.ts";
import { asArray, asRecord, failure, type Fetch, HttpError, parseJson, readText } from "./http.ts";

// Public global weather forecasts from MET Norway Locationforecast 2.0 (CC BY 4.0 / NLOD 2.0,
// free for commercial use with attribution and an identifying User-Agent).
// The host and path are fixed in code (or a demo-only literal loopback rehearsalUrl);
// the model supplies only bounded latitude and longitude.

const weatherOrigin = "https://api.met.no";
const weatherPath = "/weatherapi/locationforecast/2.0/compact";

/** Hosts weather_get attribution links may point to under ADR 0037. */
export const weatherLinkHosts: readonly string[] = ["creativecommons.org"];

/** Fixed refusal code when weather_get is enabled without a valid operator contact. */
export const WEATHER_CONTACT_REQUIRED = "weather-contact-required";

/** Fixed refusal code when weather.rehearsalUrl is set outside demo mode or off literal loopback. */
export const WEATHER_REHEARSAL_URL_REFUSED = "weather-rehearsal-url-refused";

/** Attribution required by MET Norway under CC BY 4.0. */
export const weatherAttribution = "Data from MET Norway (The Norwegian Meteorological Institute), licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).";

/** Model-facing note carried in weather_get results so the model does not duplicate the system-appended credit. */
export const weatherAttributionNote = "The system appends the required MET Norway (CC BY 4.0) data credit automatically; do not write a credit or attribution line in your answer.";

const weatherTimeoutMs = 10_000;
const maxWeatherBytes = 256 * 1024;
const minCacheTtlMs = 60_000;
const defaultCacheTtlMs = 30 * 60_000;
const maxCacheEntries = 256;

const emailPattern = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const ipv4Pattern = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const symbolCodePattern = /^[a-z0-9_]{1,64}$/;

export class WeatherConfigError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

/**
 * Validates an operator-supplied MET Norway User-Agent contact: either a public https:// website
 * URL (no credentials, no localhost or raw IP literal) or an email address, printable ASCII with
 * no spaces or parentheses.
 */
export function isValidWeatherContact(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length < 3 || trimmed.length > 256) return false;
  if (!/^[\x21-\x7e]+$/.test(trimmed) || /[()]/.test(trimmed)) return false;
  if (emailPattern.test(trimmed)) return true;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.search !== "" || parsed.hash !== "" || trimmed.includes("?") || trimmed.includes("#")) return false;
  const host = parsed.hostname.toLowerCase();
  if (!host.includes(".") || host === "localhost" || host.endsWith(".localhost")) return false;
  if (host.startsWith("[") || ipv4Pattern.test(host)) return false;
  return true;
}

export function validateWeatherContact(value: string): string {
  const trimmed = value.trim();
  if (!isValidWeatherContact(trimmed)) throw new WeatherConfigError(WEATHER_CONTACT_REQUIRED);
  return trimmed;
}

/** Formats the MET Norway User-Agent header from the operator's validated contact. */
function formatWeatherUserAgent(contact: string): string {
  return `agent-core (${validateWeatherContact(contact)})`;
}

/**
 * Validates a demo-only rehearsal override URL: strict origin-only plain HTTP to literal
 * 127.0.0.1:<port> or [::1]:<port> with no credentials, path, query, or fragment.
 */
export function isValidWeatherRehearsalUrl(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed === "" || !/^[\x21-\x7e]+$/.test(trimmed)) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  if (parsed.search !== "" || parsed.hash !== "") return false;
  if (parsed.port === "") return false;
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "[::1]") return false;
  return trimmed === parsed.origin;
}

export function validateWeatherRehearsalUrl(value: string): string {
  const trimmed = value.trim();
  if (!isValidWeatherRehearsalUrl(trimmed)) throw new WeatherConfigError(WEATHER_REHEARSAL_URL_REFUSED);
  return trimmed;
}

const weatherInputSchema = z.strictObject({
  latitude: z.number().min(-90).max(90).describe("Latitude in decimal degrees, between -90 and 90"),
  longitude: z.number().min(-180).max(180).describe("Longitude in decimal degrees, between -180 and 180"),
});

export interface WeatherForecast {
  location: { latitude: number; longitude: number };
  forecastTime: string | undefined;
  updatedAt: string | undefined;
  temperatureC: number | undefined;
  conditions: string | undefined;
  symbolCode: string | undefined;
  windSpeedMs: number | undefined;
  windDirectionDeg: number | undefined;
  precipitationMm: number | undefined;
  precipitationPeriod: "next_1_hours" | "next_6_hours" | "next_12_hours" | undefined;
  humidityPercent: number | undefined;
  attribution: string;
  attributionNote: string;
}

type CacheEntry =
  | {
      readonly kind: "forecast";
      readonly expiresAt: number;
      readonly lastModified: string | undefined;
      readonly forecast: WeatherForecast;
    }
  | {
      readonly kind: "wait";
      readonly expiresAt: number;
      readonly lastModified: string | undefined;
      readonly forecast: WeatherForecast | undefined;
    };

export interface WeatherCache {
  get(key: string): CacheEntry | undefined;
  set(key: string, entry: CacheEntry): boolean;
  hasCapacity(key: string, nowMs: number): boolean;
  coalesce<T>(key: string, load: () => Promise<T>): Promise<T>;
  now(): number;
}

export interface WeatherToolOptions {
  contact: string;
  rehearsalUrl?: string;
  cache?: WeatherCache;
}

/**
 * Bounded in-memory forecast cache keyed by 4-decimal coordinates, honoring MET Norway's Expires
 * header and coalescing concurrent misses. Never evicts unexpired entries; only expired entries
 * are reclaimed when full so no coordinate can be re-fetched before its Expires deadline.
 */
export function weatherCache(now: () => number = Date.now): WeatherCache {
  const entries = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<unknown>>();
  const reservedSlots = (): number => {
    let count = entries.size;
    for (const key of inflight.keys()) {
      if (!entries.has(key)) count += 1;
    }
    return count;
  };
  const pruneExpired = (nowMs: number, keepKey?: string): void => {
    for (const [key, entry] of entries) {
      if (key !== keepKey && nowMs >= entry.expiresAt) entries.delete(key);
    }
  };
  return {
    get: (key) => entries.get(key),
    set(key, entry) {
      if (entries.has(key)) {
        entries.set(key, entry);
        return true;
      }
      if (entries.size >= maxCacheEntries) pruneExpired(now(), key);
      if (entries.size >= maxCacheEntries) return false;
      entries.set(key, entry);
      return true;
    },
    hasCapacity(key, nowMs) {
      if (entries.has(key) || inflight.has(key)) return true;
      if (reservedSlots() < maxCacheEntries) return true;
      pruneExpired(nowMs, key);
      return reservedSlots() < maxCacheEntries;
    },
    coalesce<T>(key: string, load: () => Promise<T>): Promise<T> {
      const existing = inflight.get(key);
      if (existing !== undefined) return existing as Promise<T>;
      const promise = load().finally(() => {
        if (inflight.get(key) === promise) inflight.delete(key);
      });
      inflight.set(key, promise);
      return promise;
    },
    now,
  };
}

/** Truncates a coordinate to at most 4 decimal places per MET Norway TOS (5+ decimals risk HTTP 403). */
function truncateCoord(value: number): number {
  const truncated = Math.trunc(value * 10_000) / 10_000;
  return Object.is(truncated, -0) ? 0 : truncated;
}

/** Formats a coordinate to at most 4 decimal places without trailing zeros. */
export function formatWeatherCoord(value: number): string {
  const fixed = value.toFixed(4);
  return fixed.replace(/\.?0+$/, "") || "0";
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

const strictWeatherTimestampPattern = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Parses an ISO-8601 timestamp and rejects impossible calendar dates/times
 * (for example 2026-02-30 or 2026-04-31) that Date.parse would silently roll over.
 */
export function parseStrictWeatherTimestamp(raw: string): number | undefined {
  const trimmed = raw.trim();
  const match = strictWeatherTimestampPattern.exec(trimmed);
  if (match === null) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const msText = match[7] ?? "";
  const millisecond = msText === "" ? 0 : Number(msText.padEnd(3, "0"));
  const tz = match[8] ?? "Z";
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined;
  const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond));
  if (
    check.getUTCFullYear() !== year
    || check.getUTCMonth() !== month - 1
    || check.getUTCDate() !== day
    || check.getUTCHours() !== hour
    || check.getUTCMinutes() !== minute
    || check.getUTCSeconds() !== second
  ) {
    return undefined;
  }
  let offsetMs = 0;
  if (tz !== "Z") {
    const sign = match[9] === "-" ? -1 : 1;
    const offH = Number(match[10]);
    const offM = Number(match[11]);
    if (offH > 23 || offM > 59) return undefined;
    offsetMs = sign * (offH * 60 + offM) * 60_000;
  }
  const epochMs = check.getTime() - offsetMs;
  return Number.isFinite(epochMs) ? epochMs : undefined;
}

function trustedTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return parseStrictWeatherTimestamp(trimmed) === undefined ? undefined : trimmed;
}

function trustedSymbolCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return symbolCodePattern.test(trimmed) ? trimmed : undefined;
}

const symbolLabels: ReadonlyMap<string, string> = new Map<string, string>([
  ["clearsky", "clear sky"],
  ["fair", "fair"],
  ["partlycloudy", "partly cloudy"],
  ["cloudy", "cloudy"],
  ["fog", "fog"],
  ["lightrain", "light rain"],
  ["rain", "rain"],
  ["heavyrain", "heavy rain"],
  ["lightrainshowers", "light rain showers"],
  ["rainshowers", "rain showers"],
  ["heavyrainshowers", "heavy rain showers"],
  ["lightrainandthunder", "light rain and thunder"],
  ["rainandthunder", "rain and thunder"],
  ["heavyrainandthunder", "heavy rain and thunder"],
  ["lightrainshowersandthunder", "light rain showers and thunder"],
  ["rainshowersandthunder", "rain showers and thunder"],
  ["heavyrainshowersandthunder", "heavy rain showers and thunder"],
  ["lightsleet", "light sleet"],
  ["sleet", "sleet"],
  ["heavysleet", "heavy sleet"],
  ["lightsleetshowers", "light sleet showers"],
  ["sleetshowers", "sleet showers"],
  ["heavysleetshowers", "heavy sleet showers"],
  ["lightsleetandthunder", "light sleet and thunder"],
  ["sleetandthunder", "sleet and thunder"],
  ["heavysleetandthunder", "heavy sleet and thunder"],
  ["lightsleetshowersandthunder", "light sleet showers and thunder"],
  ["sleetshowersandthunder", "sleet showers and thunder"],
  ["heavysleetshowersandthunder", "heavy sleet showers and thunder"],
  ["lightsnow", "light snow"],
  ["snow", "snow"],
  ["heavysnow", "heavy snow"],
  ["lightsnowshowers", "light snow showers"],
  ["snowshowers", "snow showers"],
  ["heavysnowshowers", "heavy snow showers"],
  ["lightsnowandthunder", "light snow and thunder"],
  ["snowandthunder", "snow and thunder"],
  ["heavysnowandthunder", "heavy snow and thunder"],
  ["lightsnowshowersandthunder", "light snow showers and thunder"],
  ["snowshowersandthunder", "snow showers and thunder"],
  ["heavysnowshowersandthunder", "heavy snow showers and thunder"],
]);

/** Normalizes a MET Norway symbol_code to its base key (stripping day/night/polartwilight and the documented typo). */
export function normalizeWeatherSymbol(symbolCode: string | undefined): { base: string; night: boolean } | undefined {
  if (symbolCode === undefined) return undefined;
  const trimmed = symbolCode.trim();
  if (!symbolCodePattern.test(trimmed)) return undefined;
  const night = trimmed.endsWith("_night");
  const base = trimmed
    .replace(/_(?:day|night|polartwilight)$/, "")
    // MET Norway's documented typo in lightssleetshowersandthunder / lightssnowshowersandthunder.
    .replace(/^lightss(leet|now)/, "lights$1");
  return { base, night };
}

/** Returns the fixed plain-word label for a known MET Norway symbol_code, or undefined for an unknown code (own-key Map, never prototype). */
export function knownWeatherSymbol(symbolCode: string | undefined): string | undefined {
  const normalized = normalizeWeatherSymbol(symbolCode);
  return normalized === undefined ? undefined : symbolLabels.get(normalized.base);
}

/** Turns a MET Norway symbol_code (such as "partlycloudy_day") into plain words. */
function describeSymbol(symbolCode: string | undefined): string | undefined {
  const normalized = normalizeWeatherSymbol(symbolCode);
  if (normalized === undefined) return undefined;
  return symbolLabels.get(normalized.base) ?? normalized.base.replaceAll("_", " ");
}

/** Honors upstream Expires without ever shortening a valid future deadline (MET Norway TOS). */
function parseExpiresMs(header: string | null, nowMs: number): number {
  if (header !== null && header.trim() !== "") {
    const parsed = Date.parse(header);
    if (Number.isFinite(parsed) && parsed > nowMs) {
      return Math.max(parsed, nowMs + minCacheTtlMs);
    }
  }
  return nowMs + defaultCacheTtlMs;
}

/** Keeps Last-Modified only when it is a valid, non-future HTTP date (MET Norway TOS forbids future dates). */
function parseLastModified(header: string | null, nowMs: number): string | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (trimmed === "" || trimmed.length > 64 || !/^[A-Za-z0-9, :+-]+$/.test(trimmed)) return undefined;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed > nowMs + 60_000) return undefined;
  return trimmed;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel();
    throw new Error("MET Norway response is too large");
  }
  const reader = response.body?.getReader();
  if (reader === undefined) return readText(response, "MET Norway", maxBytes);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("MET Norway response is too large");
      }
      chunks.push(value);
    }
    const text = new TextDecoder("utf-8").decode(Buffer.concat(chunks));
    return text;
  } finally {
    reader.releaseLock();
  }
}

function parseForecast(body: unknown, latitude: number, longitude: number): WeatherForecast {
  const root = asRecord(body);
  const properties = asRecord(root["properties"]);
  const meta = asRecord(properties["meta"]);
  const first = asArray(properties["timeseries"])[0];
  if (first === undefined) throw new Error("MET Norway response held no forecast entries");

  const data = asRecord(first["data"]);
  const instantDetails = asRecord(asRecord(data["instant"])["details"]);
  const periods = ["next_1_hours", "next_6_hours", "next_12_hours"] as const;
  let precipitationPeriod: WeatherForecast["precipitationPeriod"];
  let symbolCode: string | undefined;
  let precipitationMm: number | undefined;
  for (const periodName of periods) {
    const period = data[periodName];
    if (typeof period !== "object" || period === null || Array.isArray(period)) continue;
    const periodRecord = asRecord(period);
    const periodSymbol = trustedSymbolCode(asRecord(periodRecord["summary"])["symbol_code"]);
    const periodPrecip = finiteNumber(asRecord(periodRecord["details"])["precipitation_amount"]);
    if (symbolCode === undefined && periodSymbol !== undefined) symbolCode = periodSymbol;
    if (precipitationMm === undefined && periodPrecip !== undefined) {
      precipitationMm = periodPrecip;
      precipitationPeriod = periodName;
    }
    if (precipitationPeriod === undefined && periodSymbol !== undefined) precipitationPeriod = periodName;
    if (symbolCode !== undefined && precipitationMm !== undefined) break;
  }

  return {
    location: { latitude, longitude },
    forecastTime: trustedTimestamp(first["time"]),
    updatedAt: trustedTimestamp(meta["updated_at"]),
    temperatureC: finiteNumber(instantDetails["air_temperature"]),
    conditions: describeSymbol(symbolCode),
    symbolCode,
    windSpeedMs: finiteNumber(instantDetails["wind_speed"]),
    windDirectionDeg: finiteNumber(instantDetails["wind_from_direction"]),
    precipitationMm,
    precipitationPeriod,
    humidityPercent: finiteNumber(instantDetails["relative_humidity"]),
    attribution: weatherAttribution,
    attributionNote: weatherAttributionNote,
  };
}

export function weatherTools(fetchImpl: Fetch, options: WeatherToolOptions) {
  const userAgent = formatWeatherUserAgent(options.contact);
  const origin = options.rehearsalUrl !== undefined ? validateWeatherRehearsalUrl(options.rehearsalUrl) : weatherOrigin;
  const cache = options.cache ?? weatherCache();

  const weatherGet = createTool({
    id: "weather_get",
    description: "Get the current weather forecast for a location by latitude and longitude from MET Norway (api.met.no). Returns temperature (°C), conditions, wind speed (m/s) and direction, precipitation (mm), and forecast time (UTC). The system appends the required MET Norway (CC BY 4.0) data credit automatically; do not write a credit or attribution line in your answer.",
    inputSchema: weatherInputSchema,
    execute: async (rawInput) => {
      const parsedInput = weatherInputSchema.safeParse(rawInput);
      if (!parsedInput.success) {
        return { error: "Provide only finite latitude (-90 to 90) and longitude (-180 to 180)" };
      }
      const latitude = truncateCoord(parsedInput.data.latitude);
      const longitude = truncateCoord(parsedInput.data.longitude);
      const lat = formatWeatherCoord(latitude);
      const lon = formatWeatherCoord(longitude);
      const key = `${lat},${lon}`;
      const nowBefore = cache.now();
      const cachedBefore = cache.get(key);
      if (cachedBefore !== undefined && nowBefore < cachedBefore.expiresAt) {
        return cachedBefore.kind === "forecast"
          ? cachedBefore.forecast
          : { error: "Weather forecast for this location is temporarily unavailable; try again after the upstream wait window." };
      }
      if (!cache.hasCapacity(key, nowBefore)) {
        return { error: "Weather lookup has too many places at once, try again shortly." };
      }

      return cache.coalesce(key, async () => {
        const nowMs = cache.now();
        const cached = cache.get(key);
        if (cached !== undefined && nowMs < cached.expiresAt) {
          return cached.kind === "forecast"
            ? cached.forecast
            : { error: "Weather forecast for this location is temporarily unavailable; try again after the upstream wait window." };
        }

        const target = new URL(`${origin}${weatherPath}`);
        target.searchParams.set("lat", lat);
        target.searchParams.set("lon", lon);
        if (target.origin !== origin || target.pathname !== weatherPath) {
          return { error: "Weather request target is fixed to api.met.no" };
        }

        try {
          const headers: Record<string, string> = {
            accept: "application/json",
            "user-agent": userAgent,
            ...(cached?.lastModified !== undefined ? { "if-modified-since": cached.lastModified } : {}),
          };
          const response = await fetchImpl(target.toString(), {
            method: "GET",
            headers,
            redirect: "error",
            signal: AbortSignal.timeout(weatherTimeoutMs),
          });
          // Record the upstream Expires wait window immediately upon receiving any response,
          // before body reading or parsing, so a parse/read/HTTP failure can never re-fetch
          // before Expires while preserving prior Last-Modified metadata for later revalidation.
          const receivedMs = cache.now();
          const expiresAt = parseExpiresMs(response.headers.get("expires"), receivedMs);
          cache.set(key, {
            kind: "wait",
            expiresAt,
            lastModified: cached?.lastModified,
            forecast: cached?.forecast,
          });
          if (response.status === 304 && cached?.forecast !== undefined) {
            await response.body?.cancel();
            cache.set(key, {
              kind: "forecast",
              expiresAt,
              lastModified: parseLastModified(response.headers.get("last-modified"), cache.now()) ?? cached.lastModified,
              forecast: cached.forecast,
            });
            return cached.forecast;
          }
          if (!response.ok) {
            await response.body?.cancel();
            throw new HttpError("MET Norway", response.status);
          }
          const text = await readBoundedText(response, maxWeatherBytes);
          const body = parseJson(text, "MET Norway");
          checkJson(text);
          const forecast = parseForecast(body, latitude, longitude);
          cache.set(key, {
            kind: "forecast",
            expiresAt,
            lastModified: parseLastModified(response.headers.get("last-modified"), cache.now()),
            forecast,
          });
          return forecast;
        } catch (error) {
          return failure(error);
        }
      });
    },
  });

  return { weather_get: weatherGet };
}
