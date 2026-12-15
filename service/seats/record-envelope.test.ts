import { describe, expect, it } from "vitest";
import { agentRecord } from "../contract/builder.ts";
import seatVectors from "../contract/fixtures/seat-record-vectors.json" with { type: "json" };
import secretVectors from "../contract/fixtures/secret-shape-vectors.json" with { type: "json" };
import { decodeSeatEnvelope110, evaluateSeatEnvelope110, MAX_ENVELOPE_BYTES } from "./envelope.ts";
import {
  agentRecord110Schema,
  containsSecretShape,
  decodeRecord110,
  MAX_INSTRUCTIONS_BYTES,
  MAX_NAME_CHARS,
  MAX_RECORD_BYTES,
  recordBytesDigest,
  SeatRecordError,
} from "./record.ts";
import { createSeatRecordClient, MAX_REPORT_BODY_BYTES, SEAT_HEAD_PATH, SEAT_REPORT_PATH, SEAT_VERSION_PATH } from "./transport.ts";

const REQ_ID = "22222222-3333-4444-8555-666666666666";
const docsCeiling = ["docs_search", "docs_read"] as const;

describe("Step 3 1.1.0 record decoder, envelope, transport shell, and C01 golden vectors", () => {
  it("C01: matches golden 1.1.0 record bytes and SHA-256, and keeps 1.0.0 strict peers isolated", () => {
    const pub = seatVectors.publishedPublicDocs;
    expect(JSON.stringify(pub.record)).toBe(pub.rawBytes);
    expect(recordBytesDigest(pub.rawBytes)).toBe(pub.sha256);

    const decoded = decodeRecord110(pub.rawBytes, {
      isSeat: true,
      allowedRooms: ["room-general"],
      seatAllowedTools: ["docs_search", "docs_read"],
      templateCeiling: docsCeiling,
    });
    expect(decoded.sha256).toBe(pub.sha256);
    expect(decoded.record).toEqual(pub.record);

    // Disabled golden vector also matches byte-for-byte.
    const dis = seatVectors.disabledHead;
    expect(JSON.stringify(dis.record)).toBe(dis.rawBytes);
    expect(recordBytesDigest(dis.rawBytes)).toBe(dis.sha256);
    expect(decodeRecord110(dis.rawBytes, { isSeat: true, allowedRooms: ["room-general"], templateCeiling: docsCeiling }).record.status).toBe("disabled");

    // Legacy 1.0.0 strict decoder refuses 1.1.0 record and chat block.
    expect(agentRecord.safeParse(pub.record).success).toBe(false);
    // 1.1.0 decoder refuses 1.0.0 record with contract-version-unsupported.
    const v100 = { ...pub.record, contractVersion: "1.0.0", chat: undefined };
    expect(() => decodeRecord110(JSON.stringify(v100), { isSeat: false })).toThrow("contract-version-unsupported");
  });

  it("enforces strict chat block, allowed room set, public-docs tool ceiling, and §6 byte/NFC/secret-shape guards (S03, R11)", () => {
    const base = seatVectors.publishedPublicDocs.record;
    // chat required on seat, refused on non-seat
    const withoutChat = Object.fromEntries(Object.entries(base).filter(([k]) => k !== "chat"));
    expect(() => decodeRecord110(JSON.stringify(withoutChat), { isSeat: true })).toThrow("chat-missing");
    expect(() => decodeRecord110(JSON.stringify(base), { isSeat: false })).toThrow("chat-not-allowed");
    expect(decodeRecord110(JSON.stringify(withoutChat), { isSeat: false }).record.id).toBe("seat-1");

    // Room outside seat's allowed set, omitted allowedRooms, & duplicate room
    expect(() =>
      decodeRecord110(JSON.stringify(base), { isSeat: true, allowedRooms: ["room-other"] }),
    ).toThrow("room-not-allowed");
    try {
      decodeRecord110(JSON.stringify(base), { isSeat: true });
      expect.unreachable("expected room-not-allowed when allowedRooms is omitted for a seat");
    } catch (err) {
      expect(err).toBeInstanceOf(SeatRecordError);
      expect((err as SeatRecordError).code).toBe("room-not-allowed");
      expect((err as Error).message).not.toContain("room-general");
    }
    expect(() =>
      decodeRecord110(
        JSON.stringify({ ...base, chat: { ...base.chat, rooms: ["room-general", "room-general"] } }),
        { isSeat: true, allowedRooms: ["room-general"] },
      ),
    ).toThrow("duplicate-room");

    // Default template ceiling is empty: docs_search is refused unless the ceiling explicitly allows it.
    expect(() =>
      decodeRecord110(JSON.stringify({ ...base, tools: ["docs_search"] }), { isSeat: true, allowedRooms: ["room-general"] }),
    ).toThrow("tool-not-allowed");

    // The Files switch is no catalogue tool: the record passes, and whether this host keeps files is the host's check (spec.ts).
    expect(decodeRecord110(JSON.stringify({ ...base, tools: ["docs_search", "workspace_files"] }), { isSeat: true, allowedRooms: ["room-general"], templateCeiling: docsCeiling }).record.tools).toEqual(["docs_search", "workspace_files"]);
    // Ineligible tool refused on seat
    expect(() =>
      decodeRecord110(JSON.stringify({ ...base, tools: ["thread_read"] }), { isSeat: true, allowedRooms: ["room-general"] }),
    ).toThrow("tool-not-allowed");
    expect(() =>
      decodeRecord110(JSON.stringify({ ...base, tools: ["docs_read"] }), {
        isSeat: true,
        allowedRooms: ["room-general"],
        seatAllowedTools: ["docs_search"],
      }),
    ).toThrow("tool-not-allowed");
    // weather_get is refused under default ceiling, accepted when enabled by manifest ceiling, while thread_/file_ stay refused even if passed.
    expect(() =>
      decodeRecord110(JSON.stringify({ ...base, tools: ["weather_get"] }), {
        isSeat: true,
        allowedRooms: ["room-general"],
      }),
    ).toThrow("tool-not-allowed");
    expect(
      decodeRecord110(JSON.stringify({ ...base, tools: ["weather_get"] }), {
        isSeat: true,
        allowedRooms: ["room-general"],
        seatAllowedTools: ["docs_search", "docs_read", "weather_get"],
        templateCeiling: ["docs_search", "docs_read", "weather_get"],
      }).record.tools,
    ).toEqual(["weather_get"]);
    // A room tool the seat room fence covers (decision 535) is not forbidden; a file outside Rocket.Chat still is.
    for (const forbidden of ["thread_read", "file_read", "zoho_desk_attachment_read", "reproduce"]) {
      expect(() =>
        decodeRecord110(JSON.stringify({ ...base, tools: [forbidden] }), {
          isSeat: true,
          allowedRooms: ["room-general"],
          seatAllowedTools: [forbidden],
          templateCeiling: [forbidden],
        }),
      ).toThrow("tool-not-allowed");
    }

    // §6 Byte and character limits
    expect(() => decodeRecord110("x".repeat(MAX_RECORD_BYTES + 1), { isSeat: true })).toThrow("record-too-large");
    expect(() =>
      decodeRecord110(JSON.stringify({ ...base, name: "a".repeat(MAX_NAME_CHARS + 1) }), { isSeat: true }),
    ).toThrow("name-too-long");
    expect(() =>
      decodeRecord110(JSON.stringify({ ...base, name: "Bad\u0007Name" }), { isSeat: true }),
    ).toThrow("name-control-char");
    expect(() =>
      decodeRecord110(JSON.stringify({ ...base, instructions: "a".repeat(MAX_INSTRUCTIONS_BYTES + 1) }), { isSeat: true }),
    ).toThrow("instructions-too-large");
    expect(() =>
      decodeRecord110(JSON.stringify({ ...base, instructions: "bad\u0000nul" }), { isSeat: true }),
    ).toThrow("instructions-nul-char");

    // NFC normalization applied to name & instructions
    const nfdName = "Cafe\u0301 Bot";
    const decodedNfc = decodeRecord110(JSON.stringify({ ...base, name: nfdName }), { isSeat: true, allowedRooms: ["room-general"], templateCeiling: docsCeiling });
    expect(decodedNfc.record.name).toBe("Caf\u00e9 Bot");

    // Shared secret-shape vectors: positive refused without echoing secret; negative accepted
    for (const vec of secretVectors.positive) {
      const text = vec.parts.join("");
      expect(containsSecretShape(text), `positive:${vec.id}`).toBe(true);
      try {
        decodeRecord110(JSON.stringify({ ...base, instructions: text }), { isSeat: true, allowedRooms: ["room-general"], templateCeiling: docsCeiling });
        expect.unreachable(`expected secret-shape refusal for ${vec.id}`);
      } catch (err) {
        expect(err).toBeInstanceOf(SeatRecordError);
        expect((err as SeatRecordError).code).toBe("text-secret-shape");
        expect((err as Error).message).not.toContain(vec.parts[1] ?? text);
      }
    }
    for (const vec of secretVectors.negative) {
      expect(containsSecretShape(vec.text), `negative:${vec.id}`).toBe(false);
      expect(
        decodeRecord110(JSON.stringify({ ...base, instructions: vec.text }), { isSeat: true, allowedRooms: ["room-general"], templateCeiling: docsCeiling }).record.instructions,
      ).toBe(vec.text.normalize("NFC"));
    }
  });

  it("evaluates 1.1.0 envelopes: computes raw SHA-256 before schema validation, handles retired/absent/malformed heads", () => {
    const pub = seatVectors.publishedPublicDocs;
    const okEnvelope = JSON.stringify({
      contractVersion: "1.1.0",
      requestId: REQ_ID,
      engineId: "eng-demo-1",
      seatId: "seat-1",
      seatState: "claimed",
      kind: "head",
      headVersion: pub.record.version,
      version: pub.record.version,
      digest: pub.sha256,
      bytes: pub.rawBytes,
    });
    const evaluated = evaluateSeatEnvelope110(
      okEnvelope,
      { requestId: REQ_ID, engineId: "eng-demo-1", seatId: "seat-1", kind: "head" },
      { isSeat: true, allowedRooms: ["room-general"], templateCeiling: docsCeiling },
    );
    expect(evaluated.ok).toBe(true);
    if (evaluated.ok) {
      expect(evaluated.conflictInput.rawSha256).toBe(pub.sha256);
      expect(evaluated.record.id).toBe("seat-1");
    }

    // Malformed body at a newer head still supplies rawSha256 conflict input BEFORE failing schema validation.
    const badRaw = "{not-valid-json";
    const badSha = recordBytesDigest(badRaw);
    const malformedHead = JSON.stringify({
      contractVersion: "1.1.0",
      requestId: REQ_ID,
      engineId: "eng-demo-1",
      seatId: "seat-1",
      seatState: "claimed",
      kind: "head",
      headVersion: pub.record.version + 10,
      version: pub.record.version + 10,
      digest: badSha,
      bytes: badRaw,
    });
    const badEval = evaluateSeatEnvelope110(
      malformedHead,
      { requestId: REQ_ID, engineId: "eng-demo-1", seatId: "seat-1", kind: "head" },
      { isSeat: true, allowedRooms: ["room-general"] },
    );
    expect(badEval.ok).toBe(false);
    if (!badEval.ok) {
      expect(badEval.reason).toBe("record-malformed-at-head");
      expect(badEval.conflictInput.rawSha256).toBe(badSha);
      expect(badEval.conflictInput.headVersion).toBe(pub.record.version + 10);
    }

    // Absent head body returns head-body-unavailable while preserving headVersion so the seat closes.
    const absentHead = JSON.stringify({
      contractVersion: "1.1.0",
      requestId: REQ_ID,
      engineId: "eng-demo-1",
      seatId: "seat-1",
      seatState: "claimed",
      kind: "head",
      headVersion: pub.record.version + 20,
      version: pub.record.version + 20,
      digest: null,
    });
    const absentEval = evaluateSeatEnvelope110(
      absentHead,
      { requestId: REQ_ID, engineId: "eng-demo-1", seatId: "seat-1", kind: "head" },
      { isSeat: true, allowedRooms: ["room-general"] },
    );
    expect(absentEval.ok).toBe(false);
    if (!absentEval.ok) {
      expect(absentEval.reason).toBe("head-body-unavailable");
      expect(absentEval.conflictInput.headVersion).toBe(pub.record.version + 20);
    }

    // Oversized record body (> 64 KiB, within 96 KiB envelope) returns structured refusal with headVersion intact (never throws).
    const oversizedBody = "a".repeat(MAX_RECORD_BYTES + 512);
    const oversizedHead = JSON.stringify({
      contractVersion: "1.1.0",
      requestId: REQ_ID,
      engineId: "eng-demo-1",
      seatId: "seat-1",
      seatState: "claimed",
      kind: "head",
      headVersion: pub.record.version + 30,
      version: pub.record.version + 30,
      digest: recordBytesDigest(oversizedBody),
      bytes: oversizedBody,
    });
    const oversizedEval = evaluateSeatEnvelope110(
      oversizedHead,
      { requestId: REQ_ID, engineId: "eng-demo-1", seatId: "seat-1", kind: "head" },
      { isSeat: true, allowedRooms: ["room-general"] },
    );
    expect(oversizedEval.ok).toBe(false);
    if (!oversizedEval.ok) {
      expect(oversizedEval.reason).toBe("record-too-large");
      expect(oversizedEval.conflictInput.headVersion).toBe(pub.record.version + 30);
      expect(oversizedEval.conflictInput.version).toBe(pub.record.version + 30);
      expect(oversizedEval.conflictInput.seatState).toBe("claimed");
    }

    // Present bytes with null digest is refused with structured digest-mismatch and headVersion intact.
    const nullDigestHead = JSON.stringify({
      contractVersion: "1.1.0",
      requestId: REQ_ID,
      engineId: "eng-demo-1",
      seatId: "seat-1",
      seatState: "claimed",
      kind: "head",
      headVersion: pub.record.version + 40,
      version: pub.record.version + 40,
      digest: null,
      bytes: pub.rawBytes,
    });
    const nullDigestEval = evaluateSeatEnvelope110(
      nullDigestHead,
      { requestId: REQ_ID, engineId: "eng-demo-1", seatId: "seat-1", kind: "head" },
      { isSeat: true, allowedRooms: ["room-general"] },
    );
    expect(nullDigestEval.ok).toBe(false);
    if (!nullDigestEval.ok) {
      expect(nullDigestEval.reason).toBe("digest-mismatch");
      expect(nullDigestEval.conflictInput.headVersion).toBe(pub.record.version + 40);
    }

    // Registry seatState === "retired" closes seat immediately.
    const retiredEnv = JSON.stringify({
      contractVersion: "1.1.0",
      requestId: REQ_ID,
      engineId: "eng-demo-1",
      seatId: "seat-1",
      seatState: "retired",
      kind: "head",
      headVersion: pub.record.version,
      version: pub.record.version,
      digest: pub.sha256,
      bytes: pub.rawBytes,
    });
    const retiredEval = evaluateSeatEnvelope110(
      retiredEnv,
      { requestId: REQ_ID, engineId: "eng-demo-1", seatId: "seat-1", kind: "head" },
      { isSeat: true, allowedRooms: ["room-general"] },
    );
    expect(retiredEval.ok).toBe(false);
    if (!retiredEval.ok) expect(retiredEval.reason).toBe("seat-retired");

    // Envelope > 96 KiB refused before parse; wrong requestId refused.
    expect(() =>
      decodeSeatEnvelope110("x".repeat(MAX_ENVELOPE_BYTES + 1), {
        requestId: REQ_ID,
        engineId: "eng-demo-1",
        seatId: "seat-1",
        kind: "head",
      }),
    ).toThrow("envelope-too-large");
    expect(() =>
      decodeSeatEnvelope110(okEnvelope, {
        requestId: "99999999-3333-4444-8555-666666666666",
        engineId: "eng-demo-1",
        seatId: "seat-1",
        kind: "head",
      }),
    ).toThrow("envelope-request-mismatch");
  });

  it("transport shell fixes destination origin, refuses redirects/wrong origin/oversize, and handles 404 version-unavailable (S10, D03)", async () => {
    let wrongOriginHits = 0;
    const seenUrls: string[] = [];
    const pub = seatVectors.publishedPublicDocs;

    // Wrong workspace origin refuses construction before any request leaves (zero hits to wrong receiver).
    expect(() =>
      createSeatRecordClient({
        workspaceUrl: "https://evil.example.invalid",
        boundWorkspaceOrigin: "https://chat.fixture.test",
        engineId: "eng-demo-1",
        execute: () => {
          wrongOriginHits += 1;
          return Promise.resolve({ status: 200, body: Buffer.from("{}") });
        },
      }),
    ).toThrow("destination-mismatch");
    expect(wrongOriginHits).toBe(0);

    const client = createSeatRecordClient({
      workspaceUrl: "https://chat.fixture.test",
      boundWorkspaceOrigin: "https://chat.fixture.test",
      engineId: "eng-demo-1",
      execute: (req) => {
        seenUrls.push(`${req.method} ${req.url}`);
        expect(req.redirect).toBe("error");
        // Reads stay at 2 s; the background report waits the 10 s default (report-timeout.test.ts).
        expect(req.timeoutMs).toBe(req.url.includes(SEAT_REPORT_PATH) ? 10_000 : 2_000);
        if (req.url.includes(SEAT_VERSION_PATH) && req.url.includes("version=1")) {
          return Promise.resolve({ status: 404, body: Buffer.from("{}") });
        }
        if (req.url.includes(SEAT_REPORT_PATH)) {
          return Promise.resolve({ status: 200, body: Buffer.from('{"ok":true}') });
        }
        return Promise.resolve({
          status: 200,
          body: Buffer.from(
            JSON.stringify({
              contractVersion: "1.1.0",
              requestId: req.headers["x-request-id"],
              engineId: "eng-demo-1",
              seatId: "seat-1",
              seatState: "claimed",
              kind: "head",
              headVersion: pub.record.version,
              version: pub.record.version,
              digest: pub.sha256,
              bytes: pub.rawBytes,
            }),
          ),
        });
      },
    });

    const head = await client.fetchHead("seat-1", { isSeat: true, allowedRooms: ["room-general"], templateCeiling: docsCeiling }, REQ_ID);
    expect(head.ok).toBe(true);
    expect(seenUrls[0]).toBe(`GET https://chat.fixture.test${SEAT_HEAD_PATH}?seat=seat-1`);

    const missing = await client.fetchVersion("seat-1", 1, { isSeat: true, allowedRooms: ["room-general"] }, REQ_ID);
    expect(missing).toEqual({ ok: false, reason: "version-unavailable" });

    await client.postReport({ contractVersion: "1.1.0", seats: [] }, REQ_ID);
    expect(seenUrls[2]).toBe(`POST https://chat.fixture.test${SEAT_REPORT_PATH}`);

    // Oversized report (> 256 KiB) refused before sending.
    await expect(client.postReport({ pad: "x".repeat(MAX_REPORT_BODY_BYTES + 10) }, REQ_ID)).rejects.toThrow("report-too-large");

    // Redirect refused immediately.
    const redirectClient = createSeatRecordClient({
      workspaceUrl: "https://chat.fixture.test",
      boundWorkspaceOrigin: "https://chat.fixture.test",
      engineId: "eng-demo-1",
      execute: () => Promise.resolve({ status: 302, location: "https://evil.example.invalid", body: Buffer.alloc(0) }),
    });
    await expect(redirectClient.fetchHead("seat-1", { isSeat: true, allowedRooms: ["room-general"] }, REQ_ID)).rejects.toThrow("redirect-refused");
  });

  it("checks a connector tool id for its shape only, and carries only a fixed code out of a body that does not decode", () => {
    const pub = seatVectors.publishedPublicDocs;
    const base = JSON.parse(pub.rawBytes) as Record<string, unknown>;
    const options = { isSeat: true, allowedRooms: ["room-general"], seatAllowedTools: ["docs_search", "docs_read"], templateCeiling: docsCeiling };
    // Whether the operator approves a connector tool is the host's admission check: the record decoder never asks.
    expect(decodeRecord110(JSON.stringify({ ...base, tools: ["docs_search", "connection_catalog_lookup"] }), options).record.tools).toEqual(["docs_search", "connection_catalog_lookup"]);
    expect(() => decodeRecord110(JSON.stringify({ ...base, tools: ["connection_Catalog-lookup"] }), options)).toThrow("record-invalid");
    const envelope = (bytes: string) => JSON.stringify({
      contractVersion: "1.1.0", requestId: REQ_ID, engineId: "eng-demo-1", seatId: "seat-1", seatState: "claimed", kind: "head",
      headVersion: pub.record.version, version: pub.record.version, digest: recordBytesDigest(bytes), bytes,
    });
    const expected = { requestId: REQ_ID, engineId: "eng-demo-1", seatId: "seat-1", kind: "head" } as const;
    // A record error keeps its own fixed code; any other error's text never leaves, only `record-malformed`.
    const refused = evaluateSeatEnvelope110(envelope(JSON.stringify({ ...base, tools: ["thread_read"] })), expected, options);
    expect(refused).toMatchObject({ ok: false, reason: "record-malformed-at-head", decodeError: "tool-not-allowed" });
    const thrown = evaluateSeatEnvelope110(envelope(pub.rawBytes), expected, {
      ...options, connectors: { approved: () => true, zoneRefusal: () => { throw new Error("internal detail of a zone check"); } },
    });
    expect(thrown).toMatchObject({ ok: false, reason: "record-malformed-at-head", decodeError: "record-malformed" });
    expect(JSON.stringify(thrown)).not.toContain("internal detail");
  });

  it("refuses a model address holding user info with the shared rule's fixed code, never the value", () => {
    const base = seatVectors.publishedPublicDocs.record;
    const keyed = agentRecord110Schema.safeParse({ ...base, model: { ...base.model, address: "https://synthetic-user:synthetic-key@models.example.test/v1" } });
    expect(keyed.error?.issues.map(({ path, message }) => ({ path, message }))).toEqual([{ path: ["model", "address"], message: "model-address-holds-credential" }]);
    expect(JSON.stringify(keyed.error?.issues)).not.toContain("synthetic-key");
  });

  it("bounds memory.retentionDays to integers in 0..3650", () => {
    const base = seatVectors.publishedPublicDocs.record;
    const options = { isSeat: true, allowedRooms: ["room-general"], seatAllowedTools: ["docs_search", "docs_read"], templateCeiling: docsCeiling };
    for (const valid of [0, 1, 7, 3650]) {
      const decoded = decodeRecord110(JSON.stringify({ ...base, memory: { retentionDays: valid } }), options);
      expect(decoded.record.memory.retentionDays).toBe(valid);
    }
    for (const invalid of [-1, 1.5, 3651, "7", null]) {
      expect(() => decodeRecord110(JSON.stringify({ ...base, memory: { retentionDays: invalid } }), options)).toThrow("record-invalid");
    }
  });
});
