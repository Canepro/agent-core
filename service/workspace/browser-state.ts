import { z } from "zod";
import { type BrowserHealth, browserReasons, readBrowserHealth } from "./browser-health.ts";
import type { ApprovalPolicy, BrowserRunner, WorkspaceParts } from "./call.ts";

export { type BrowserHealth, browserSummary } from "./browser-health.ts";

const capability = z.strictObject({ available: z.boolean(), reason: z.enum(browserReasons).optional() });
const cards = ["click", "type", "select"] as const;
export const browserHealthSchema = z.custom<BrowserHealth>((value) => readBrowserHealth(value) !== undefined);
export const browserStateSchema = z.strictObject({
  setting: z.enum(["off", "ask", "allow"]), preview: capability,
  sessions: capability.extend({ open: z.int().min(0).max(8), cards: z.tuple([z.literal("click"), z.literal("type"), z.literal("select")]).optional() }),
});
export type BrowserState = z.infer<typeof browserStateSchema>;
export type BrowserStatus = Pick<BrowserRunner, "ready" | "sessions" | "reachable" | "pages" | "doctor">;
interface Source extends Pick<WorkspaceParts, "agentId" | "reach" | "hasConnectors" | "standingHeld" | "connectorBlock"> {
  connectorSandbox?(): boolean;
  browser?: BrowserStatus | undefined;
  approvalPolicy(): Pick<ApprovalPolicy, "browser" | "computerRoomIds">;
}

export function browserSetupReason(parts: Source, rooms: ApprovalPolicy["computerRoomIds"], roomId?: string, sessions = false) {
  // Withheld connectors can also take files out of reach. Show why before suggesting Files is off.
  const noFiles = parts.reach() === "none";
  const block = (sessions || noFiles) && parts.hasConnectors() && parts.connectorSandbox?.() !== true
    ? parts.connectorBlock?.() ?? "connector-attached" : undefined;
  return noFiles ? (block && block !== "connector-attached" ? block : "files-off")
    : sessions && block ? block
    : rooms && (roomId ? !rooms.includes(roomId) : !rooms.length) ? "room-not-allowed" : undefined;
}

export function browserState(parts: Source, roomId?: string, hostEnabled = true): BrowserState {
  const { browser: setting, computerRoomIds: rooms } = parts.approvalPolicy();
  const runner = parts.browser;
  const shared = setting === "off" ? "browser-off" : !hostEnabled || !runner ? "host-browser-off"
    : runner.reachable?.() === false ? "runner-unavailable" : undefined;
  const missing = !shared && !runner?.ready() ? "browser-image-missing" : undefined;
  const preview = shared ?? browserSetupReason(parts, rooms, roomId, false) ?? missing;
  const blocked = shared ?? browserSetupReason(parts, rooms, roomId, true) ?? missing
    ?? (parts.standingHeld?.() ? "consent-cleanup" : runner?.sessions?.() ? undefined : "sessions-unsupported");
  let open = 0;
  if (runner?.pages) for (const page of runner.pages.values()) if (page.agentId === parts.agentId && (!roomId || page.roomId === roomId)) open++;
  return { setting, preview: preview ? { available: false, reason: preview } : { available: true },
    sessions: { available: !blocked, ...(blocked && { reason: blocked }), open, ...((setting === "ask" || (setting === "allow" && parts.hasConnectors())) && { cards: [...cards] }) } };
}

// The main listener is unauthenticated. Keep policy, open counts and card details on the admin side.
export function browserHealth(state: BrowserState): BrowserHealth {
  const status = ({ available, reason }: BrowserHealth["preview"]) => ({ available, ...(reason && { reason }) });
  return { preview: status(state.preview), sessions: status(state.sessions) };
}
