import type { ConnectorRuntime } from "../connectors/runtime.ts";
import type { Registry } from "./model.ts";
import { isRoomListRestricted } from "./room-scope.ts";

export interface RoomWarning { code: "room-limit-advised"; agentId: string; groups: string[] }

export const pageUpdate = { code: "page-update-required", advice: "Update the AI agents page to report contract 1.10.0." } as const;
export type HostWarning = RoomWarning | typeof pageUpdate;

/** The page accepts fixed group names only. A shared connector's operator-chosen name stays on the host. */
export function setupWarnings(warnings: readonly HostWarning[]) {
  const pageGroups = ["github", "jira", "zoho-desk", "zoho-crm"];
  const affected = warnings.filter((warning) => warning.code === "room-limit-advised")
    .filter((warning) => warning.groups.some((group) => pageGroups.includes(group)));
  const groups = new Set(affected.flatMap((warning) => warning.groups));
  return [
    ...(affected.length ? [{ code: "room-limit-advised", agents: Math.min(500, affected.length),
      groups: pageGroups.filter((group) => groups.has(group)) }] : []),
    ...(warnings.some((warning) => warning.code === pageUpdate.code) ? [{ code: pageUpdate.code }] : []),
  ];
}

/** Only operator credentials count. A personal connector runs in the asker's own DM. */
export function roomWarnings(runtime: Pick<ConnectorRuntime, "connectorOf" | "credentialModeOf"> | undefined, log: (line: Record<string, unknown>) => void) {
  let previous = "";
  return (registry: Pick<Registry, "agents" | "freeSeats">, rooms: readonly string[] | undefined): RoomWarning[] => {
    const warnings: RoomWarning[] = [];
    const add = (agentId: string, groups: readonly string[]) => {
      if (groups.length) warnings.push({ code: "room-limit-advised", agentId, groups: [...new Set(groups)].sort() });
    };
    if (rooms === undefined) {
      const claimed = new Set(registry.agents.map(({ agent }) => agent.agentId));
      for (const { agent, credentialGroups, profile } of registry.agents) {
        if (isRoomListRestricted(agent.roomScope)) continue;
        const groups: string[] = [...credentialGroups];
        for (const tool of profile?.tools ?? []) {
          const name = runtime?.connectorOf(tool);
          if (name !== undefined && runtime?.credentialModeOf(name) === "shared") groups.push(name);
        }
        add(agent.agentId, groups);
      }
      for (const seat of registry.freeSeats ?? []) if (!claimed.has(seat.seatId)) add(seat.seatId, seat.credentialGroups);
    }
    warnings.sort((a, b) => a.agentId.localeCompare(b.agentId));
    const key = JSON.stringify(warnings);
    if (warnings.length && key !== previous) log({ event: "room-limit-advised", agents: warnings.length, groups: new Set(warnings.flatMap((warning) => warning.groups)).size });
    previous = key;
    return warnings;
  };
}
