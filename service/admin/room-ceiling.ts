import { z } from "zod";
import type { ReloadOutcome } from "../token-agent/host.ts";
import { roomCeilingSchema } from "../token-agent/model.ts";
import { ChangeRefused, type Coordinator, type DocumentSpec } from "./coordinator.ts";
import { fileCaller } from "./engine-documents.ts";

export const ROOM_CEILING = "host.room_ceiling";
const document = z.discriminatedUnion("owner", [
  z.strictObject({ owner: z.literal("file"), rooms: roomCeilingSchema }),
  z.strictObject({ owner: z.literal("admin"), rooms: roomCeilingSchema.optional() }),
]);
const unlimited = { owner: "admin" } as const;
export const roomDocument = (value: unknown) => document.parse(value ?? unlimited);

export function roomCeilingSpec(apply: (rooms: readonly string[] | undefined) => void, rejoin?: () => Promise<ReloadOutcome | undefined>): DocumentSpec {
  return {
    name: ROOM_CEILING, kind: ROOM_CEILING, namespace: "host", key: "room_ceiling",
    prepare(value) {
      const parsed = document.safeParse(value);
      return parsed.success ? { ok: true, payload: parsed.data } : { ok: false, code: "invalid-body" };
    },
    async publish({ payload, action }) {
      apply(document.parse(payload).rooms);
      // A file reload already applied its own registry. An admin change must stop or resume file agents now.
      if (action === "room-ceiling-put") {
        const applied = await rejoin?.();
        if (applied?.outcome === "refused") return { outcome: "refused", code: applied.reason };
      }
      return { outcome: "applied" };
    },
  };
}

/** An absent setting preserves an administrator's choice. Removing a file setting releases only its lock. */
export async function reconcileRooms(coordinator: Coordinator, rooms: readonly string[] | undefined): Promise<boolean> {
  const result = await coordinator.change({
    document: ROOM_CEILING, action: "room-ceiling-reconcile", caller: fileCaller,
    source: rooms === undefined ? "bootstrap-mutable" : "gitops-locked",
    next(current) {
      if (rooms !== undefined) return { owner: "file", rooms };
      const previous = roomDocument(current);
      return previous.owner === "file" ? { owner: "admin", rooms: previous.rooms } : previous;
    },
  });
  return result.ok;
}

export const roomLimitInput = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("listed"), rooms: roomCeilingSchema }),
  z.strictObject({ mode: z.literal("none"), rooms: z.array(z.never()).max(0).optional() }),
]);

export function refuseLockedRooms(): never {
  throw new ChangeRefused("setting-locked", 409, { audited: true });
}

/** Check the owner inside the coordinator's queue, including when a reload raced the form. */
export function changeRooms(current: unknown, input: z.infer<typeof roomLimitInput>) {
  if (roomDocument(current).owner === "file") refuseLockedRooms();
  return input.mode === "none" ? unlimited : { owner: "admin", rooms: input.rooms };
}
