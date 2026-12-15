import type { ConnectionRevision, Handle, Refusal, SlotRef } from "./types.ts";

export interface PersonalProfile {
  readonly providerProfile: string;
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly revocationEndpoint?: string;
  readonly resource: string;
  readonly audience: string;
  readonly tokenType: string;
  readonly readScopes: readonly string[];
  readonly issuerParameter: "required" | "optional";
  readonly clientId: string;
  readonly clientCredential: SlotRef;
}
export type EffectiveIdentity =
  | { readonly kind: "anonymous" }
  | { readonly kind: "agent-slot"; readonly slot: SlotRef }
  | { readonly kind: "person"; readonly profile: PersonalProfile; readonly namespace: Handle<"namespace">; readonly tokenSetVersion: number };

export type ConnectionOperation = "mcp-session" | "mcp-list" | "mcp-call";
export interface RequestBinding {
  readonly attemptId: string;
  readonly operation: ConnectionOperation;
  readonly incarnation: ConnectionRevision;
  readonly receiver: string;
  readonly bodyDigest: string;
  readonly identity: EffectiveIdentity;
  readonly permit?: Handle<"approved-tool-permit">;
}

export type ConnectionRequest = Readonly<RequestBinding> & Handle<"vetted-connection-request">;

export type ScanBoundary = "request" | "frame" | "decoded" | "tool-result" | "tool-definition" | "arguments";
// The later slot/person consumers alone can issue a one-shot attachment for a
// vetted request and generation. The sender can apply it but cannot inspect its value.
declare const attachmentBinding: unique symbol;
export interface Attachment extends Handle<"request-bound-attachment"> {
  readonly [attachmentBinding]: ConnectionRequest;
  apply(headers: Pick<Headers, "set">): void;
}
export interface ConnectionCapability extends Handle<"connection-attempt"> {
  current(request: ConnectionRequest): void;
  scanDecoded(value: unknown, boundary: ScanBoundary): void;
  prepareAttachment(request: ConnectionRequest): Attachment;
}
export class ConnectionRefusal extends Error {
  readonly reason: Refusal;
  constructor(reason: Refusal) {
    super(reason);
    this.name = "ConnectionRefusal";
    this.reason = reason;
  }
}
