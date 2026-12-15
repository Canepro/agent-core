import { z } from "zod";
import { linkSafe, type ToolResult } from "./checks.ts";
import { asRecord } from "./tools/http.ts";
import { formatWeatherCoord, knownWeatherSymbol, normalizeWeatherSymbol, parseStrictWeatherTimestamp, weatherAttribution } from "./tools/weather.ts";

// Fixed, code-built weather card derived strictly from weather_get's structured
// tool result (ADR 0064 / ADR 0037). No model-written text and no URL from the
// model or tool enters any render-loaded field; symbols come from a fixed
// Unicode emoji map, and every text field passes checkAnswer's link rule.

export const weatherCardSchema = z.strictObject({
  place: z.string().min(1).max(64),
  time: z.string().min(1).max(40),
  emoji: z.string().min(1).max(16),
  temperature: z.string().min(1).max(32),
  conditions: z.string().min(1).max(120),
  wind: z.string().min(1).max(64).optional(),
  precipitation: z.string().min(1).max(64).optional(),
  humidity: z.string().min(1).max(32).optional(),
  credit: z.string().min(1).max(300),
});

export type WeatherCard = z.infer<typeof weatherCardSchema>;

const compassPoints = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;

const periodLabels: ReadonlyMap<string, string> = new Map<string, string>([
  ["next_1_hours", "next 1 h"],
  ["next_6_hours", "next 6 h"],
  ["next_12_hours", "next 12 h"],
]);

/** Fixed Unicode emoji map for MET Norway symbol_code values (never an image URL). */
export function weatherSymbolEmoji(symbolCode: string | undefined): string {
  const normalized = normalizeWeatherSymbol(symbolCode);
  if (normalized === undefined || knownWeatherSymbol(symbolCode) === undefined) return "🌡️";
  const { base, night } = normalized;
  if (base === "clearsky") return night ? "🌙" : "☀️";
  if (base === "fair") return night ? "🌙" : "🌤️";
  if (base === "partlycloudy") return night ? "☁️" : "⛅";
  if (base === "cloudy") return "☁️";
  if (base === "fog") return "🌫️";
  if (base.includes("thunder")) return "⛈️";
  if (base.includes("snow")) return "❄️";
  if (base.includes("sleet")) return "🌨️";
  if (base.includes("rainshowers")) return "🌦️";
  if (base.includes("rain")) return "🌧️";
  return "🌡️";
}

function finiteInRange(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : undefined;
}

function roundOne(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  const normalized = Object.is(rounded, -0) ? 0 : rounded;
  return Number.isInteger(normalized) ? String(normalized) : normalized.toFixed(1);
}

function formatPlace(latitude: number, longitude: number): string {
  const latDir = latitude < 0 ? "°S" : "°N";
  const lonDir = longitude < 0 ? "°W" : "°E";
  return `${formatWeatherCoord(Math.abs(latitude))}${latDir}, ${formatWeatherCoord(Math.abs(longitude))}${lonDir}`;
}

function formatUtcTime(iso: string): string | undefined {
  const ms = parseStrictWeatherTimestamp(iso);
  if (ms === undefined) return undefined;
  const date = new Date(ms);
  const yyyy = String(date.getUTCFullYear()).padStart(4, "0");
  const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(date.getUTCDate()).padStart(2, "0");
  const hh = String(date.getUTCHours()).padStart(2, "0");
  const min = String(date.getUTCMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${min} UTC`;
}

function compassPoint(degrees: number): string {
  const normalized = ((degrees % 360) + 360) % 360;
  return compassPoints[Math.round(normalized / 45) % 8] ?? "N";
}

function capitalize(value: string): string {
  return value === "" ? "" : `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
}

const noHosts: ReadonlySet<string> = new Set();

function cleanField(value: string): string {
  return linkSafe(value.replace(/[\r\n]+/g, " ").trim(), noHosts);
}

/** True when `value` contains `://` outside inline backtick code spans (bare/clickable URL). */
function hasBareScheme(value: string): boolean {
  return value.replace(/`[^`\n]+`/g, "").includes("://");
}

/** Strict runtime validator for a serialized WeatherCard. */
export function weatherCardOf(value: unknown): WeatherCard | undefined {
  const parsed = weatherCardSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const card = parsed.data;
  const dataFields = [card.place, card.time, card.emoji, card.temperature, card.conditions, card.wind, card.precipitation, card.humidity];
  for (const field of dataFields) {
    if (field === undefined) continue;
    if (field.trim() === "" || /[\r\n]/.test(field) || field.includes("![") || hasBareScheme(field)) return undefined;
  }
  if (card.credit.trim() === "" || /[\r\n]/.test(card.credit) || card.credit.includes("![")) return undefined;
  return card;
}

/**
 * Re-applies checkAnswer's link rule to every text field of a WeatherCard:
 * data fields with zero allowed hosts (never clickable), credit with the current allowed hosts.
 */
export function sanitizeWeatherCard(card: WeatherCard, rewriteCredit: (text: string) => string): WeatherCard {
  return {
    place: cleanField(card.place),
    time: cleanField(card.time),
    emoji: cleanField(card.emoji),
    temperature: cleanField(card.temperature),
    conditions: cleanField(card.conditions),
    ...(card.wind === undefined ? {} : { wind: cleanField(card.wind) }),
    ...(card.precipitation === undefined ? {} : { precipitation: cleanField(card.precipitation) }),
    ...(card.humidity === undefined ? {} : { humidity: cleanField(card.humidity) }),
    credit: rewriteCredit(card.credit).replace(/[\r\n]+/g, " ").trim(),
  };
}

/**
 * Extracts one validated WeatherCard from this run's `weather_get` tool results.
 * Returns undefined when no complete forecast exists or when multiple distinct
 * locations were queried (so callers fall back to plain text).
 */
export function weatherCardFromResults(results: readonly ToolResult[], linkHosts: ReadonlySet<string>): WeatherCard | undefined {
  const byPlace = new Map<string, Record<string, unknown>>();
  for (const entry of results) {
    if (entry.tool !== "weather_get") continue;
    const record = asRecord(entry.result);
    if (record["error"] !== undefined || typeof record["attribution"] !== "string") continue;
    const location = asRecord(record["location"]);
    const lat = finiteInRange(location["latitude"], -90, 90);
    const lon = finiteInRange(location["longitude"], -180, 180);
    if (lat === undefined || lon === undefined) return undefined;
    const key = `${formatWeatherCoord(lat)},${formatWeatherCoord(lon)}`;
    byPlace.set(key, record);
  }
  if (byPlace.size !== 1) return undefined;

  const [record] = byPlace.values();
  if (record === undefined) return undefined;
  const location = asRecord(record["location"]);
  const lat = finiteInRange(location["latitude"], -90, 90);
  const lon = finiteInRange(location["longitude"], -180, 180);
  const time = typeof record["forecastTime"] === "string" ? formatUtcTime(record["forecastTime"]) : undefined;
  const temp = finiteInRange(record["temperatureC"], -100, 100);
  if (lat === undefined || lon === undefined || time === undefined || temp === undefined) return undefined;

  const rawSymbol = typeof record["symbolCode"] === "string" ? record["symbolCode"] : undefined;
  const knownLabel = knownWeatherSymbol(rawSymbol);
  const rawConditions = knownLabel ?? (typeof record["conditions"] === "string" ? record["conditions"].trim() : undefined);
  if (rawConditions === undefined || rawConditions === "" || rawConditions.length > 80) return undefined;
  const conditions = cleanField(capitalize(rawConditions));
  if (conditions === "") return undefined;

  const windSpeed = finiteInRange(record["windSpeedMs"], 0, 200);
  const windDir = finiteInRange(record["windDirectionDeg"], 0, 360);
  const wind = windSpeed === undefined ? undefined : cleanField(`${roundOne(windSpeed)} m/s${windDir === undefined ? "" : ` ${compassPoint(windDir)}`}`);

  const precipMm = finiteInRange(record["precipitationMm"], 0, 1000);
  const precipPeriod = typeof record["precipitationPeriod"] === "string" ? periodLabels.get(record["precipitationPeriod"]) : undefined;
  const precipitation = precipMm === undefined ? undefined : cleanField(`${roundOne(precipMm)} mm${precipPeriod === undefined ? "" : ` (${precipPeriod})`}`);

  const humidityPct = finiteInRange(record["humidityPercent"], 0, 100);
  const humidity = humidityPct === undefined ? undefined : cleanField(`${roundOne(humidityPct)}%`);

  const credit = linkSafe(weatherAttribution, linkHosts).replace(/[\r\n]+/g, " ").trim();
  return weatherCardOf({
    place: cleanField(formatPlace(lat, lon)),
    time: cleanField(time),
    emoji: cleanField(weatherSymbolEmoji(rawSymbol)),
    temperature: cleanField(`${roundOne(temp)} °C`),
    conditions,
    ...(wind === undefined ? {} : { wind }),
    ...(precipitation === undefined ? {} : { precipitation }),
    ...(humidity === undefined ? {} : { humidity }),
    credit,
  });
}

/** One-line plain-text weather summary kept in `message.text` beside the UiKit card. */
export function weatherCardPlainSummary(card: WeatherCard): string {
  const metrics = [
    card.wind === undefined ? undefined : `Wind: ${card.wind}`,
    card.precipitation === undefined ? undefined : `Precipitation: ${card.precipitation}`,
    card.humidity === undefined ? undefined : `Humidity: ${card.humidity}`,
  ].filter((part): part is string => part !== undefined);
  return `${card.emoji} ${card.temperature} · ${card.conditions} — ${card.place} · ${card.time}${metrics.length === 0 ? "" : ` · ${metrics.join(" · ")}`}`;
}

/** Multi-line `mrkdwn` content rendered inside the weather card's UiKit `section` block. */
export function weatherCardMarkdown(card: WeatherCard): string {
  const metrics = [
    card.wind === undefined ? undefined : `💨 Wind: ${card.wind}`,
    card.precipitation === undefined ? undefined : `🌧️ Precipitation: ${card.precipitation}`,
    card.humidity === undefined ? undefined : `💧 Humidity: ${card.humidity}`,
  ].filter((part): part is string => part !== undefined);
  return [
    `${card.emoji} **${card.temperature} · ${card.conditions}**`,
    `📍 ${card.place} · ${card.time}`,
    ...(metrics.length === 0 ? [] : [metrics.join(" · ")]),
  ].join("\n");
}
