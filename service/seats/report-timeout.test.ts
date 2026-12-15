import { describe, expect, it } from "vitest";
import type { ConnectorDefinitionChunk } from "./setup.ts";
import {
  createSeatRecordClient,
  pageReportTimeoutMs,
  SEAT_CONNECTOR_DEFINITIONS_PATH,
  SEAT_HEAD_PATH,
  SEAT_REPORT_PATH,
  SEAT_VERSION_PATH,
  type SeatRecordClientOptions,
  type SeatTransportRequest,
} from "./transport.ts";

const ORIGIN = "https://chat.fixture.test";
const CHUNK: ConnectorDefinitionChunk = {
  engineId: "eng-demo-1", connectorName: "demo", registrationId: "reg-1", listingDigest: "a".repeat(64),
  chunkIndex: 0, chunkCount: 1, chunkDigest: "b".repeat(64), tools: [], refused: [],
};

/** Every request the client sends, by path, with the timeout it asked for. */
async function timeouts(extra: Partial<SeatRecordClientOptions> = {}): Promise<Map<string, number>> {
  const seen = new Map<string, number>();
  const client = createSeatRecordClient({
    workspaceUrl: ORIGIN, boundWorkspaceOrigin: ORIGIN, engineId: "eng-demo-1",
    execute: (req: SeatTransportRequest) => {
      seen.set(new URL(req.url).pathname, req.timeoutMs);
      return Promise.resolve({ status: req.method === "POST" ? 200 : 503, body: Buffer.from("{}") });
    },
    ...extra,
  });
  await expect(client.fetchHead("seat-1", { isSeat: true, allowedRooms: ["room-general"] })).rejects.toThrow("source-http-503");
  await expect(client.fetchVersion("seat-1", 2, { isSeat: true, allowedRooms: ["room-general"] })).rejects.toThrow("source-http-503");
  await client.postReport({ contractVersion: "1.2.0", seats: [] });
  await client.postConnectorDefinitionsChunk(CHUNK);
  return seen;
}

describe("page report timeout: reads stay 2 s, background writes wait longer", () => {
  it("sends reads at 2 s and the report and definition chunks at 10 s by default", async () => {
    const seen = await timeouts();
    expect(seen.get(SEAT_HEAD_PATH)).toBe(2_000);
    expect(seen.get(SEAT_VERSION_PATH)).toBe(2_000);
    expect(seen.get(SEAT_REPORT_PATH)).toBe(10_000);
    expect(seen.get(SEAT_CONNECTOR_DEFINITIONS_PATH)).toBe(10_000);
  });

  it("honours a set report timeout and leaves reads at 2 s", async () => {
    const seen = await timeouts({ reportTimeoutMs: 15_000 });
    expect(seen.get(SEAT_HEAD_PATH)).toBe(2_000);
    expect(seen.get(SEAT_VERSION_PATH)).toBe(2_000);
    expect(seen.get(SEAT_REPORT_PATH)).toBe(15_000);
    expect(seen.get(SEAT_CONNECTOR_DEFINITIONS_PATH)).toBe(15_000);
  });

  it("refuses a report timeout that is not a whole number of milliseconds up to 60 s", () => {
    for (const reportTimeoutMs of [0, -1, 60_001, 1_500.5, Number.NaN]) {
      expect(() => createSeatRecordClient({
        workspaceUrl: ORIGIN, boundWorkspaceOrigin: ORIGIN, engineId: "eng-demo-1",
        execute: () => Promise.resolve({ status: 200, body: Buffer.from("{}") }), reportTimeoutMs,
      }), String(reportTimeoutMs)).toThrow("invalid-timeout");
    }
  });

  it("parses TOKEN_AGENT_PAGE_REPORT_TIMEOUT_MS strictly", () => {
    expect(pageReportTimeoutMs(undefined)).toBe(10_000);
    expect(pageReportTimeoutMs("")).toBe(10_000);
    expect(pageReportTimeoutMs("1000")).toBe(1_000);
    expect(pageReportTimeoutMs("15000")).toBe(15_000);
    expect(pageReportTimeoutMs("60000")).toBe(60_000);
    for (const raw of ["999", "60001", "10s", "10.5", " 10000 ", "1e4", "-1000", "0x2710"]) {
      expect(() => pageReportTimeoutMs(raw), raw).toThrow("setting-invalid: TOKEN_AGENT_PAGE_REPORT_TIMEOUT_MS");
    }
  });
});
