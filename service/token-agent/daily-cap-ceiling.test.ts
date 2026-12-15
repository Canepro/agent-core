import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createPageReadBudget } from "../seats/read-budget.ts";
import { createSeatRecordClient, SEAT_HEAD_PATH, SEAT_REPORT_PATH, type SeatTransportRequest, type SeatTransportResponse } from "../seats/transport.ts";
import { tokenTestTeam } from "../test/token-agent.ts";
import { parseRegistry } from "./model.ts";
import { pageRegistrySource } from "./page-source.ts";

// The host's ceiling on each agent's day budget (model.ts, host.maxAgentDailyBudgetUsd): an agent above it runs at
// the ceiling, one below it keeps its own, and with no ceiling every budget is the agent's own. Checked on the
// operator's file and on page records read through the real record client. Every id, name and figure is synthetic.

const engineId = "engine-synthetic-1";
const team = tokenTestTeam();

const binding = (name: string, dailyBudgetUsd?: string) => ({
  agent: {
    agentId: name, userId: `bot-${name}-1`, username: `${name}-bot`, ownerUserId: "owner-1", status: "draft", tokenState: "present",
    roomScope: { mode: "channels_and_dm", roomIds: ["chan-listed"] }, askerScope: { mode: "all_users", userIds: [] }, behaviour: { team: "token-test" },
  },
  tokenFile: `/run/secrets/${name}-bot`,
  ...(dailyBudgetUsd === undefined ? {} : { dailyBudgetUsd }),
});

/** A published page record whose day budget is `dailySpendUsd`, served as its head with its digest. */
const head = (req: SeatTransportRequest, spends: Record<string, number>): SeatTransportResponse => {
  const target = new URL(req.url);
  if (target.pathname.endsWith(SEAT_REPORT_PATH)) return { status: 200, body: Buffer.from(JSON.stringify({ acceptedReportVersions: ["1.10.0"] })) };
  const seatId = target.searchParams.get("seat") ?? "";
  const dailySpendUsd = spends[seatId];
  if (!target.pathname.endsWith(SEAT_HEAD_PATH) || dailySpendUsd === undefined) return { status: 404, body: Buffer.alloc(0) };
  const bytes = JSON.stringify({
    contractVersion: "1.1.0", id: seatId, version: 1, updatedAt: "2026-12-01T00:00:00.000Z", name: `Agent ${seatId}`, instructions: `You are ${seatId}; answer briefly.`,
    model: { provider: "openrouter", id: `synthetic/${seatId}-model` }, tools: ["docs_search"], skills: { commit: "c".repeat(40), ids: [] }, memory: { retentionDays: 30 },
    limits: { perPersonHour: 50, perPersonDay: 200, dailySpendUsd }, status: "published", chat: { claim: "00000000-0000-4000-8000-0000000000c1", rooms: ["chan-listed"] },
  });
  const digest = createHash("sha256").update(bytes).digest("hex");
  return { status: 200, body: Buffer.from(JSON.stringify({ contractVersion: "1.1.0", requestId: req.headers["x-request-id"] ?? "", engineId, seatId, seatState: "claimed", kind: "head", headVersion: 1, version: 1, digest, bytes })) };
};

const fileBudgets = (host: Record<string, unknown>) =>
  Object.fromEntries(parseRegistry({ agents: [binding("alpha", "1.50"), binding("beta", "0.20"), binding("gamma")], host }).agents.map((entry) => [entry.agent.agentId, entry.dailyBudgetNanoUsd]));

/** The day budgets the page source gives the host at its start, for page records of $1.50 (alpha) and $0.20 (beta). */
async function pageBudgets(host: Record<string, unknown>) {
  const log = (): void => undefined;
  const execute = (req: SeatTransportRequest) => Promise.resolve(head(req, { alpha: 1.5, beta: 0.2 }));
  const source = pageRegistrySource({
    bindings: parseRegistry({ agents: [binding("alpha"), binding("beta")], host }),
    client: createSeatRecordClient({ workspaceUrl: "https://page.invalid", boundWorkspaceOrigin: "https://page.invalid", engineId, execute }),
    engineId, workspaceId: "workspace-1", team, githubMode: "token", modelRoutes: ["openrouter/synthetic"], refusal: () => undefined, log,
    reads: createPageReadBudget({ readsPerMinute: 100_000, log }),
  });
  const registry = await source.initial();
  return Object.fromEntries(registry.agents.map((entry) => [entry.agent.agentId, entry.dailyBudgetNanoUsd]));
}

describe("the host's ceiling on each agent's day budget", () => {
  it("holds file and page budgets to the ceiling, keeps lower ones, and changes nothing without one", async () => {
    expect(fileBudgets({ maxAgentDailyBudgetUsd: "0.30" })).toEqual({ alpha: 300_000_000, beta: 200_000_000, gamma: 300_000_000 });
    expect(fileBudgets({})).toEqual({ alpha: 1_500_000_000, beta: 200_000_000, gamma: undefined });
    expect(() => parseRegistry({ agents: [], host: { maxAgentDailyBudgetUsd: "0.30", maxAgentDailyBudgetNanoUsd: 1 } })).toThrow("token-agent-registry-invalid: host");
    expect(await pageBudgets({ maxAgentDailyBudgetUsd: "0.30" })).toEqual({ alpha: 300_000_000, beta: 200_000_000 });
    expect(await pageBudgets({})).toEqual({ alpha: 1_500_000_000, beta: 200_000_000 });
  });

  it("defaults the per-agent ceiling to host.dailyBudgetUsd when maxAgentDailyBudget is unset", async () => {
    const parsed = parseRegistry({ agents: [binding("alpha", "1.50"), binding("beta", "0.20"), binding("gamma")], host: { dailyBudgetUsd: "0.50" } });
    expect(parsed.host.maxAgentDailyBudgetNanoUsd).toBe(500_000_000);
    expect(fileBudgets({ dailyBudgetUsd: "0.50" })).toEqual({ alpha: 500_000_000, beta: 200_000_000, gamma: 500_000_000 });
    expect(await pageBudgets({ dailyBudgetUsd: "0.50" })).toEqual({ alpha: 500_000_000, beta: 200_000_000 });
  });

  it("honours an explicit lower maxAgentDailyBudgetUsd below host.dailyBudgetUsd", async () => {
    const host = { dailyBudgetUsd: "0.50", maxAgentDailyBudgetUsd: "0.30" };
    expect(parseRegistry({ agents: [], host }).host.maxAgentDailyBudgetNanoUsd).toBe(300_000_000);
    expect(fileBudgets(host)).toEqual({ alpha: 300_000_000, beta: 200_000_000, gamma: 300_000_000 });
    expect(await pageBudgets(host)).toEqual({ alpha: 300_000_000, beta: 200_000_000 });
  });
});
