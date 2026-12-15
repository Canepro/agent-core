import { expect, it } from "vitest";
import { recordConnections } from "../contract/connections.ts";
import { admitConnections, connectionFence, type DataZone, vettedDestination, type Scope } from "./profile.ts";

const mcp = { origin: "https://records.invalid", path: "/mcp" };
const destination = { id: "records", agents: ["seat-one"], generation: 1, mcp, privateRanges: [], identity: "anonymous",
  readOnlyByContract: { identity: "anonymous", signIn: "none", mcp } };
const record = { id: "catalog", name: "Catalog", destination: "records", signIn: "none", enabled: true, tools: [] };
const strictZone: DataZone = { name: "records-only", connectors: ["records"], groups: [], publicTools: false, memory: false };
const scope: Scope = { installationId: "site", agentId: "seat-one", connection: recordConnections.parse([record])[0]! };
const parsed = () => connectionFence.parse({ enabled: true, destinations: [destination] });

it("keeps the personal record representable but closed at normal admission and use", () => {
  const [person] = recordConnections.parse([{ ...record, signIn: "person" }]);
  expect(person?.signIn).toBe("person");
  expect(() => admitConnections({ memory: { retentionDays: 0 }, connections: [person], tools: [] }, parsed(), "site", "seat-one")).toThrow("personal-tools-closed");
  expect(() => vettedDestination(parsed(), { ...scope, connection: person! })).toThrow("personal-tools-closed");
});

it("requires fresh vetting against the slot owner's generation on rotation", () => {
  const fence = parsed();
  const entry = fence.destinations[0]!;
  entry.identity = entry.readOnlyByContract!.identity = "agent-slot/lookup";
  const currentSlot = () => generation;
  let generation = 1;
  expect(() => vettedDestination(fence, scope, currentSlot)).toThrow("destination-not-read-only");
  entry.readOnlyByContract!.slotGeneration = 1;
  expect(() => vettedDestination(fence, scope)).toThrow("destination-not-read-only");
  const prior = vettedDestination(fence, scope, currentSlot);
  generation++;
  expect(() => admitConnections({ memory: { retentionDays: 0 }, connections: [record], tools: [] }, fence, "site", "seat-one", currentSlot)).toThrow("destination-not-read-only");
  entry.readOnlyByContract!.slotGeneration = generation;
  expect(vettedDestination(fence, scope, currentSlot).incarnation).not.toBe(prior.incarnation);
});

it("allows unzoned connections alongside built-in tools and enforces strict declared zones", () => {
  const admit = (connections: unknown[], tools: string[], zones: readonly DataZone[] = []) =>
    admitConnections({ connections, tools, memory: { retentionDays: 0 } }, parsed(), "site", "seat-one", undefined, zones);
  const approval = { name: "lookup", incarnation: vettedDestination(parsed(), scope).incarnation, digest: "a".repeat(64),
    modelDescription: "Read one record", arguments: {}, result: { mode: "text" } };
  expect(() => admit([record], ["about_me"])).toThrow("tool-not-discovered");
  expect(admit([{ ...record, tools: [approval] }], ["about_me", "docs_search"])).toHaveLength(1);
  expect(() => admit([record, { ...record, id: "another" }], [], [strictZone])).toThrow();
  for (const id of ["rocketchat_thread_read", "zoho_desk_ticket", "docs_search", "unknown"]) {
    expect(() => admit([record], [id], [strictZone])).toThrow("connection-needs-own-agent");
    expect(admit([], [id], [strictZone])).toEqual([]);
  }
});

it("refuses a copied approval at a vetted replacement, including after a fresh reader starts", () => {
  const fence = parsed();
  const { incarnation } = vettedDestination(fence, scope);
  const approval = { name: "lookup", digest: "a".repeat(64), incarnation, modelDescription: "Read one record",
    arguments: {}, result: { mode: "text" } };
  const agent = { memory: { retentionDays: 0 }, connections: [{ ...record, tools: [approval] }], tools: [] };
  const admit = () => admitConnections(agent, connectionFence.parse(structuredClone(fence)), "site", "seat-one");
  expect(admit()[0]?.tools).toEqual([approval]);
  fence.destinations[0]!.generation++;
  expect(admit).toThrow("approval-stale");
  approval.incarnation = vettedDestination(fence, scope).incarnation;
  expect(admit()[0]?.tools).toEqual([approval]);
  expect(recordConnections.safeParse([{ ...record, tools: [{ ...approval, incarnation: undefined }] }]).success).toBe(false);
});

it("allows memory for unzoned connections and requires disabled memory inside a strict declared zone", () => {
  const { incarnation } = vettedDestination(parsed(), scope);
  const approval = { name: "lookup", digest: "a".repeat(64), incarnation, modelDescription: "Read one record", arguments: {}, result: { mode: "text" } };
  for (const memory of [undefined, { retentionDays: 1 }, { retentionDays: 30 }]) {
    expect(admitConnections({ connections: [{ ...record, tools: [approval] }], tools: [], memory }, parsed(), "site", "seat-one")).toHaveLength(1);
    expect(() => admitConnections({ connections: [record], tools: [], memory }, parsed(), "site", "seat-one", undefined, [strictZone]))
      .toThrow("connection-needs-memory-off");
    expect(admitConnections({ connections: [], tools: [], memory }, parsed(), "site", "seat-one", undefined, [strictZone])).toEqual([]);
  }
});
