declare const opaque: unique symbol;
export interface Handle<K extends string> { readonly [opaque]: K }
export type ReadbackPermit = Handle<"readback-permit">;
export type ConnectionRevision = string & Handle<"connection-incarnation-sha256">;

export interface SlotSpec {
  readonly name: string;
  readonly scope: "installation" | "agent" | "bot" | "person";
}
export interface SlotRef extends SlotSpec {
  readonly installationId: string;
  readonly entryKey: string;
  readonly generation: number;
}
export const managedKey = "engine-managed";
export { Secret, seal } from "./reveal.ts";

export type Refusal = "personal-tools-closed" | "slot-unavailable" | "grant-revoked" | "readback-permit-missing" | "restore-pending"
  | "connection-not-in-fence" | "operation-refused" | "token-unsupported" | "stale-after-revoke" | "person-needs-signed-sender";
export type Result<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: Refusal };
export const refused = (reason: Refusal) => ({ ok: false, reason }) as const;
