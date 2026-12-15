// Each browser capability's availability and fixed reason as /healthz and the admin agent views carry it, and the
// sentence every view prints. No dependency, so the relay app bundles it beside the admin views (tools/token-app).

/** Why a capability is off, in the order browser-state.ts checks them; the last two stop sessions alone. */
export const connectorBlocks = ["connector-attached", "connector-unverified", "connector-unavailable"] as const;
export type ConnectorBlock = (typeof connectorBlocks)[number];
export const browserReasons = ["browser-off", "host-browser-off", "runner-unavailable", "files-off", ...connectorBlocks,
  "room-not-allowed", "browser-image-missing", "consent-cleanup", "sessions-unsupported"] as const;
export type BrowserReason = (typeof browserReasons)[number];
export interface BrowserCapability { available: boolean; reason?: BrowserReason | undefined }
export interface BrowserHealth { preview: BrowserCapability; sessions: BrowserCapability }

const only = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).every((key) => keys.includes(key));

function capability(value: unknown): BrowserCapability | undefined {
  if (!only(value, ["available", "reason"]) || typeof value["available"] !== "boolean") return undefined;
  const { available, reason } = value;
  if (reason === undefined) return { available };
  return browserReasons.includes(reason as BrowserReason) ? { available, reason: reason as BrowserReason } : undefined;
}

/** The field when it is exactly this shape, else undefined (a newer engine's reason reads as no browser state). */
export function readBrowserHealth(value: unknown): BrowserHealth | undefined {
  if (!only(value, ["preview", "sessions"])) return undefined;
  const preview = capability(value["preview"]), sessions = capability(value["sessions"]);
  return preview && sessions ? { preview, sessions } : undefined;
}

export function browserSummary({ preview, sessions }: BrowserHealth) {
  return `browser preview ${preview.reason ?? "available"}, sessions ${sessions.reason ?? "available"}`;
}
