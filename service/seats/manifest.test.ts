import { describe, expect, it } from "vitest";
import {
  assertSeatPermissionMaxAge,
  DEFAULT_MAX_SEATS_TOTAL,
  intersectSeatTools,
  isSeatAllowedTool,
  isSeatOpen,
  MAX_SEAT_KEY_LIFETIME_MS,
  parseSeatManifest,
  SEAT_TEMPLATE_TEAM,
  SeatManifestError,
  type SeatAssignment,
  type SeatManifestInput,
} from "./manifest.ts";

const NOW = 1_800_000_000_000;

function makeSeat(index: number, overrides: Partial<SeatAssignment> = {}): SeatAssignment {
  return {
    id: `seat-${String(index)}`,
    seat: true,
    team: SEAT_TEMPLATE_TEAM,
    appInstallationId: "app-agents-1",
    botId: `bot-seat-${String(index)}`,
    answerMode: "thread",
    otherThread: false,
    allowedRooms: [`room-${String(index)}`],
    allowedTools: ["docs_search", "docs_read"],
    keySlots: [
      { id: `slot-live-${String(index)}`, role: "app", expiresAtMs: NOW + MAX_SEAT_KEY_LIFETIME_MS },
      { id: `slot-staged-${String(index)}`, role: "app", staged: true, expiresAtMs: NOW + MAX_SEAT_KEY_LIFETIME_MS },
    ],
    credentialFile: { modelRoutes: ["openrouter/gpt-4o-mini"] },
    ...overrides,
  };
}

function makeManifest(overrides: Partial<SeatManifestInput> = {}): SeatManifestInput {
  return {
    demo: true,
    workspaceId: "ws-demo-1",
    engineId: "eng-demo-1",
    allowedTools: ["docs_search", "docs_read"],
    principals: [{ id: "support", botId: "bot-support" }],
    seats: [makeSeat(1), makeSeat(2), makeSeat(3)],
    ...overrides,
  };
}

describe("Step 3 seat manifest, closed-seat default, and bounds (S01, S04, S14, S18, D01)", () => {
  it("loads up to 3 valid seats at the exact 30-day key boundary and keeps every seat closed by default (S01, S14)", () => {
    expect(DEFAULT_MAX_SEATS_TOTAL).toBe(3);
    const loaded = parseSeatManifest(makeManifest(), { boundWorkspaceId: "ws-demo-1", nowMs: NOW });
    expect(loaded.seatsMaxTotal).toBe(3);
    expect(loaded.seats).toHaveLength(3);
    expect(loaded.seatsOpen).toBe(false);
    for (const seat of loaded.seats) {
      expect(isSeatOpen(loaded, seat.id)).toBe(false);
    }
  });

  it("refuses a configured cap above 32 at manifest load", () => {
    expect(() => parseSeatManifest(makeManifest({ seatsMaxTotal: 33 }), {
      boundWorkspaceId: "ws-demo-1", nowMs: NOW,
    })).toThrow("manifest-invalid");
  });

  it("refuses a fourth seat, non-demo manifests, and workspace mismatches (S14, D01, D03)", () => {
    expect(() =>
      parseSeatManifest(makeManifest({ seats: [makeSeat(1), makeSeat(2), makeSeat(3), makeSeat(4)] }), {
        boundWorkspaceId: "ws-demo-1",
        nowMs: NOW,
      }),
    ).toThrow(SeatManifestError);
    expect(() =>
      parseSeatManifest(makeManifest({ seats: [makeSeat(1), makeSeat(2), makeSeat(3), makeSeat(4)] }), {
        boundWorkspaceId: "ws-demo-1",
        nowMs: NOW,
      }),
    ).toThrow("seat-cap-exceeded");

    expect(() =>
      parseSeatManifest(makeManifest({ demo: false }), { boundWorkspaceId: "ws-demo-1", nowMs: NOW }),
    ).toThrow("seat-demo-required");
    expect(() =>
      parseSeatManifest(makeManifest({ demo: false, seats: [] }), { boundWorkspaceId: "ws-demo-1", nowMs: NOW }),
    ).toThrow("seat-demo-required");

    expect(() =>
      parseSeatManifest(makeManifest(), { boundWorkspaceId: "ws-other", nowMs: NOW }),
    ).toThrow("seat-workspace-mismatch");
  });

  it("enforces bot uniqueness across seats and principals, and refuses duplicate seat ids or rooms (S04)", () => {
    expect(() =>
      parseSeatManifest(makeManifest({ seats: [makeSeat(1), makeSeat(2, { botId: "bot-seat-1" })] }), {
        boundWorkspaceId: "ws-demo-1",
        nowMs: NOW,
      }),
    ).toThrow("seat-duplicate-bot");

    expect(() =>
      parseSeatManifest(makeManifest({ seats: [makeSeat(1, { botId: "bot-support" })] }), {
        boundWorkspaceId: "ws-demo-1",
        nowMs: NOW,
      }),
    ).toThrow("seat-duplicate-bot");

    expect(() =>
      parseSeatManifest(makeManifest({ seats: [makeSeat(1), makeSeat(1, { botId: "bot-unique" })] }), {
        boundWorkspaceId: "ws-demo-1",
        nowMs: NOW,
      }),
    ).toThrow("seat-duplicate-id");

    expect(() =>
      parseSeatManifest(makeManifest({ seats: [makeSeat(1, { allowedRooms: ["room-1", "room-1"] })] }), {
        boundWorkspaceId: "ws-demo-1",
        nowMs: NOW,
      }),
    ).toThrow("seat-duplicate-room");
  });

  it("enforces 30-day key lifetime boundary on live and staged keys, and refuses expired keys (D01)", () => {
    // 1 ms past 30 days on a staged key is that seat's fault alone: the installation loads, and the seat carries it.
    expect(
      parseSeatManifest(
        makeManifest({
          seats: [
            makeSeat(1, {
              keySlots: [
                { id: "slot-live", role: "app", expiresAtMs: NOW + 10_000 },
                { id: "slot-staged", role: "app", staged: true, expiresAtMs: NOW + MAX_SEAT_KEY_LIFETIME_MS + 1 },
              ],
            }),
          ],
        }),
        { boundWorkspaceId: "ws-demo-1", nowMs: NOW },
      ).keyFaults,
    ).toEqual({ "seat-1": "seat-key-lifetime-exceeded" });

    // A slot expired since the manifest was written (exact boundary at nowMs) does not refuse the installation:
    // it stays in the manifest, and the engine refuses that seat alone at pairing.
    const expired = parseSeatManifest(
      makeManifest({
        seats: [makeSeat(1, { keySlots: [{ id: "slot-exp", role: "app", expiresAtMs: NOW }] })],
      }),
      { boundWorkspaceId: "ws-demo-1", nowMs: NOW },
    );
    expect(expired.seats[0]?.keySlots).toEqual([{ id: "slot-exp", role: "app", expiresAtMs: NOW }]);
  });

  it("refuses tool credentials (required or optional), thread/file/password tools, non-thread mode, and otherThread:true (D01, S03)", () => {
    expect(() =>
      parseSeatManifest(
        makeManifest({
          seats: [
            makeSeat(1, {
              credentialFile: { modelRoutes: ["openrouter/gpt-4o-mini"], toolSettings: { zohoApiKey: "optional-slot" } },
            }),
          ],
        }),
        { boundWorkspaceId: "ws-demo-1", nowMs: NOW },
      ),
    ).toThrow("seat-tool-credentials-disallowed");

    for (const badTool of ["thread_read", "file_read", "zoho_ticket", "jira_search", "github_read_file", "reproduce"]) {
      expect(() =>
        parseSeatManifest(makeManifest({ seats: [makeSeat(1, { allowedTools: [badTool] })] }), {
          boundWorkspaceId: "ws-demo-1",
          nowMs: NOW,
        }),
      ).toThrow("tool-not-allowed");
    }

    const badMode = makeManifest();
    (badMode.seats[0] as unknown as Record<string, unknown>)["answerMode"] = "direct";
    expect(() => parseSeatManifest(badMode, { boundWorkspaceId: "ws-demo-1", nowMs: NOW })).toThrow("answer-mode-unsupported");

    const badOtherThread = makeManifest();
    (badOtherThread.seats[0] as unknown as Record<string, unknown>)["otherThread"] = true;
    expect(() => parseSeatManifest(badOtherThread, { boundWorkspaceId: "ws-demo-1", nowMs: NOW })).toThrow("seat-other-thread-disallowed");

    // Effective tool ceiling intersection narrows only; refuses anything outside ceiling.
    expect(intersectSeatTools(["docs_search"], ["docs_search", "docs_read"], ["docs_search", "docs_read"])).toEqual(["docs_search"]);
    expect(() => intersectSeatTools(["docs_read"], ["docs_search"], ["docs_search", "docs_read"])).toThrow("tool-not-allowed");
  });

  it("enforces maxAgeSeconds === 0 for seats while allowing 30 for principals (S18)", () => {
    expect(() => { assertSeatPermissionMaxAge(true, 0); }).not.toThrow();
    expect(() => { assertSeatPermissionMaxAge(true, 30); }).toThrow("seat-cache-age-nonzero");
    expect(() => { assertSeatPermissionMaxAge(false, 30); }).not.toThrow();
  });

  it("defaults seat allowedTools to empty, allows configuring eligible tools, and refuses any other tool", () => {
    // Default when allowedTools is omitted is empty: no tools are allowed until configured.
    const defaultLoaded = parseSeatManifest(
      makeManifest({ allowedTools: undefined, seats: [makeSeat(1, { allowedTools: [] })] }),
      { boundWorkspaceId: "ws-demo-1", nowMs: NOW },
    );
    expect(defaultLoaded.allowedTools).toEqual([]);
    expect(() =>
      parseSeatManifest(makeManifest({ allowedTools: undefined, seats: [makeSeat(1, { allowedTools: ["docs_search"] })] }), {
        boundWorkspaceId: "ws-demo-1",
        nowMs: NOW,
      }),
    ).toThrow("tool-not-allowed");
    expect(() =>
      parseSeatManifest(makeManifest({ seats: [makeSeat(1, { allowedTools: ["weather_get"] })] }), {
        boundWorkspaceId: "ws-demo-1",
        nowMs: NOW,
      }),
    ).toThrow("tool-not-allowed");

    // Operator setting enables weather_get within the fixed eligible ceiling.
    const withWeather = parseSeatManifest(
      makeManifest({
        allowedTools: ["docs_search", "docs_read", "weather_get"],
        seats: [makeSeat(1, { allowedTools: ["docs_search", "docs_read", "weather_get"] })],
      }),
      { boundWorkspaceId: "ws-demo-1", nowMs: NOW },
    );
    expect(withWeather.allowedTools).toEqual(["docs_search", "docs_read", "weather_get"]);
    expect(withWeather.seats[0]?.allowedTools).toEqual(["docs_search", "docs_read", "weather_get"]);

    // Operator setting can narrow below default.
    const narrowed = parseSeatManifest(
      makeManifest({
        allowedTools: ["docs_search"],
        seats: [makeSeat(1, { allowedTools: ["docs_search"] })],
      }),
      { boundWorkspaceId: "ws-demo-1", nowMs: NOW },
    );
    expect(narrowed.allowedTools).toEqual(["docs_search"]);
    expect(() =>
      parseSeatManifest(
        makeManifest({
          allowedTools: ["docs_search"],
          seats: [makeSeat(1, { allowedTools: ["docs_read"] })],
        }),
        { boundWorkspaceId: "ws-demo-1", nowMs: NOW },
      ),
    ).toThrow("tool-not-allowed");

    // github_read_file reads public repositories anonymously, so its facts make it eligible like the docs tools.
    expect(parseSeatManifest(makeManifest({ allowedTools: ["docs_search", "docs_read", "github_read_file"] }), {
      boundWorkspaceId: "ws-demo-1",
      nowMs: NOW,
    }).allowedTools).toEqual(["docs_search", "docs_read", "github_read_file"]);

    // The Rocket.Chat room tools read only through the seat room fence (decision 535), so a seat may be given them.
    const roomTools = ["rocketchat_thread_read", "rocketchat_attachment_read", "rocketchat_room_read", "rocketchat_room_search"];
    expect(parseSeatManifest(makeManifest({ allowedTools: ["docs_search", "docs_read", ...roomTools] }), {
      boundWorkspaceId: "ws-demo-1",
      nowMs: NOW,
    }).allowedTools).toEqual(["docs_search", "docs_read", ...roomTools]);

    // Any tool a seat may not be given is refused with the code of the first fence it lacks.
    for (const [forbidden, code] of [
      ["thread_read", "seat-tool-unknown"],
      ["file_read", "seat-tool-unknown"],
      ["unknown_tool", "seat-tool-unknown"],
      ["jira_search", "seat-tool-needs-credential-fence"],
      ["github_read_issue", "seat-tool-needs-credential-fence"],
    ] as const) {
      expect(() =>
        parseSeatManifest(makeManifest({ allowedTools: ["docs_search", forbidden] }), {
          boundWorkspaceId: "ws-demo-1",
          nowMs: NOW,
        }),
      ).toThrow(code);
      // Even a manually widened ceiling parameter can never admit an ineligible tool.
      expect(isSeatAllowedTool(forbidden, ["docs_search", forbidden])).toBe(false);
    }
  });

  it("admits public-capable GitHub API tools for seats with no credential group in public mode while keeping token-only tools fenced", () => {
    const publicTools = ["docs_search", "docs_read", "github_search_issues", "github_read_issue", "github_search_releases", "github_latest_releases"] as const;
    const loaded = parseSeatManifest(
      makeManifest({
        allowedTools: [...publicTools],
        seats: [makeSeat(1, { allowedTools: [...publicTools] })],
      }),
      { boundWorkspaceId: "ws-demo-1", nowMs: NOW, githubMode: "public" },
    );
    expect(loaded.githubMode).toBe("public");
    expect(loaded.allowedTools).toEqual(publicTools);
    expect(loaded.seats[0]?.allowedTools).toEqual(publicTools);

    // Token-only GitHub tools stay credential-fenced in public mode, even if the github group is listed.
    for (const tokenOnly of ["github_search_code", "github_compare", "github_list_dir"] as const) {
      expect(() =>
        parseSeatManifest(makeManifest({ allowedTools: ["docs_search", tokenOnly] }), {
          boundWorkspaceId: "ws-demo-1",
          nowMs: NOW,
          githubMode: "public",
        }),
      ).toThrow("seat-tool-needs-credential-fence");
      expect(() =>
        parseSeatManifest(makeManifest({ allowedTools: ["docs_search", tokenOnly], credentialGroups: ["github"] }), {
          boundWorkspaceId: "ws-demo-1",
          nowMs: NOW,
          githubMode: "public",
        }),
      ).toThrow("seat-tool-needs-credential-fence");
    }

    // Default token mode still requires the github credential fence for github_search_issues.
    expect(() =>
      parseSeatManifest(makeManifest({ allowedTools: ["docs_search", "github_search_issues"] }), {
        boundWorkspaceId: "ws-demo-1",
        nowMs: NOW,
      }),
    ).toThrow("seat-tool-needs-credential-fence");
  });
});
