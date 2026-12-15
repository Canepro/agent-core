import type { BrowserHealth } from "../../service/workspace/browser-state.ts";
import type { AdminClient } from "../../service/admin-client/client.ts";
import type { UsageReport } from "../../service/usage.ts";
import type { Receipt } from "../../service/receipts.ts";
import type { Target } from "./targets.ts";
import type { Query, Entry as LedgerRow } from "../../service/ledger.ts";
import type { CheckResult } from "../../service/token-agent/self-check-db.ts";

/** The legacy service's /healthz, or the token engine's (service/token-agent/host.ts), which has `listening` and one entry per agent. */
export interface Health { status: string; team?: string; model?: string; skillsCommit?: string; skills?: number; tools?: number; connections: Record<string, string>; ownership?: string; holderTeam?: string; listening?: boolean; noAgentYet?: boolean; agents?: { agentId: string; listening: boolean; tokenState: string; browser?: BrowserHealth }[]; held?: { agentId: string; state: "held" | "retiring"; reason: string }[] }
export interface Deployment { image?: string; services: { name: string; state: string; health: string; image: string }[]; health?: Health }

/** What differs between targets. A driver without a method cannot do it; the catalogue says which. */
export interface Driver {
  usage?: () => Promise<UsageReport>;
  name: string;
  team: string;
  workspace?: string;
  show: () => Promise<Deployment>;
  /** The access ledger's rows matching the query, newest first, at most its limit; truncated when more match (ADR 0047). */
  receipt?: (replyId: string) => Promise<Receipt | undefined>;
  ledger?: (query: Query) => Promise<{ rows: LedgerRow[]; truncated: boolean }>;
  /** The engine's self-check Step 8 against its sandbox runner, or undefined when commands in a box are not set up. */
  sandboxDoctor?: () => Promise<CheckResult | undefined>;
  /** The engine's admin API, signed in with the target's bearer, read on first use (ADR 0079 PR 3). */
  admin?: () => Promise<AdminClient>;
}

export interface Context {
  args: string[];
  flags: Record<string, string | boolean | undefined>;
  target?: Target;
  driver?: Driver;
  /** The target's name, "this service" inside the image, or "this machine". */
  where: string;
  /** The folder that holds teams/ and tools/token-app/app.json: the checkout, or the release file's own copy. */
  root: string;
}
