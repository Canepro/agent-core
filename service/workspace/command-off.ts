import { RunnerError } from "../sandbox-runner/protocol.ts";
import type { InternetSelf } from "../tools/self.ts";
import { sha256, type CommandParts } from "./call.ts";
import { egressPolicy, type EgressPolicy } from "./egress-policy.ts";
import { browserOnlineReady, internetState } from "./internet-state.ts";
import { inFolder } from "./locks.ts";
import { closeSessions } from "./browser-session.ts";
import { classifyError } from "../failures.ts";
import type { ApprovalPolicy, WorkspaceParts } from "./call.ts";
import type { ActionRow, WorkspaceActionStore } from "./store.ts";

// The live off switch for commands (ADR 0071), run by the host at start-up and at every reload, after the agent's new
// entry is in place (host.ts filesOff): with no runner, or its policy's `computer` off, every `computer` standing rule
// of the agent ends for good as `policy-changed` and every command card it has open is cancelled and closed; with its
// room list narrowed, the same for the rooms that left it. Turning commands on again revives neither. A turn already
// waiting checks again before it claims a click (approval.ts live), so nothing runs under the old policy meanwhile.

interface Desk { readonly operatorOffline?: boolean; hasConnectors?(): boolean; connectorSandbox?(): boolean; actions: WorkspaceActionStore; log: (line: Record<string, unknown>) => void }
type Close = (row: ActionRow, reason?: "internet-changed") => Promise<void>;

export async function cancelCommandApprovals(parts: Desk, agentId: string, reason: "policy-changed" | "tool-changed" | "internet-changed", keep: readonly string[], close: Close, kind: "computer" | "browser"): Promise<boolean> {
  try {
    for (const rule of await parts.actions.withdrawAgentStanding(agentId, reason === "internet-changed" ? "policy-changed" : reason, kind, keep)) {
      parts.log({ event: "workspace-standing-withdrawn", agentId, roomId: rule.roomId, ...(rule.threadId === undefined ? {} : { threadId: rule.threadId }), standingApprovalId: rule.standingId, scope: rule.scope, kind, reason });
    }
    const cards = await parts.actions.cancelPendingCommands(agentId, keep, kind === "browser" ? "browser" : "command");
    await Promise.all(cards.map((row) => {
      parts.log({ event: "workspace-approval-cancelled", agentId, roomId: row.roomId, threadId: row.threadId, replyId: row.replyId, actionId: row.actionId, reason: reason === "internet-changed" ? reason : kind === "browser" ? "browser-disabled" : "commands-disabled" });
      return close(row, reason === "internet-changed" ? reason : undefined);
    }));
    return true;
  } catch (error) {
    parts.log({ event: "workspace-commands-off-failed", agentId, errorClass: classifyError(error).log["errorClass"] ?? "Error" });
    return false;
  }
}

function sandboxAccess(parts: Desk) {
  return !parts.hasConnectors?.() ? "ordinary" : parts.connectorSandbox?.() === true ? "shared" : "blocked";
}

interface Gate {
  commands: CommandParts | undefined;
  policy: ApprovalPolicy;
  files: boolean;
  close: Close;
  browser?: WorkspaceParts["browser"];
  active: AbortController;
  reads: Map<string, Promise<Online | undefined>>;
  pending?: boolean;
}
export interface Online {
  connector?: true;
  egress: EgressPolicy;
  incarnation: string;
  egressEpoch: number;
  digest: string;
  subjectKey: string;
}
const gates = new WeakMap<WorkspaceActionStore, Map<string, Gate>>();
export function internetPending(actions: WorkspaceActionStore, agentId: string): boolean {
  return gates.get(actions)?.get(agentId)?.pending === true;
}
const gateKey = (id: string) => "internet:" + id;
const dispatchKey = (id: string) => "dispatch:" + id;
const busy = () => new RunnerError("egress-busy");

// The host installs the current policy at startup and on reload. Commands also read the runner once per action.
// Nothing from a previous host instance counts as evidence of a successful revoke.
async function reconcile(parts: Desk, agentId: string, gate: Gate, stale = false): Promise<Online | undefined> {
  const { actions } = parts;
  const { commands, policy, files, close } = gate;
  const previous = await actions.internetPolicy(agentId);
  gate.pending = previous?.pending === true;
  const client = commands?.client;
  const access = sandboxAccess(parts);
  const ceiling = parts.operatorOffline || access === "blocked" ? undefined : commands?.settings.internet;
  if ((!policy.internet || policy.internet === "none" || !ceiling || ceiling.mode === "none") && !previous?.pending && !previous?.digest) return undefined;
  // The engine prefix alone identifies a change even when the signed runner half is unavailable.
  const engine = sha256(JSON.stringify([ceiling?.revision, ceiling?.mode, files, policy.mode, policy.internet,
    [...policy.allowList ?? []].sort(), policy.computer, policy.computerRoomIds?.slice().sort(), policy.browser,
    policy.fullInternetCommandApproval, policy.networkedCommandFiles, ...(access === "shared" ? ["connector"] : [])])) + ".";
  const doctor = await client?.doctor().catch(() => undefined);
  const { runnerRevision, incarnation, commandImage } = doctor ?? {};
  const withdraw = async (digest: string, epoch: number, revoke: boolean) => {
    await inFolder(dispatchKey(agentId), async () => {
      await actions.saveInternet(agentId, digest, epoch, true);
      gate.pending = true;
      gate.active.abort();
      gate.active = new AbortController();
    });
    try {
      for (const kind of ["computer", "browser"] as const) {
        if (!await cancelCommandApprovals(parts, agentId, "internet-changed", [], close, kind)) throw busy();
      }
      if (!await closeSessions(gate.browser, agentId)) throw busy();
      if (revoke) {
        if (!client || !incarnation) throw busy();
        const send = (id: string) => client.revoke({ agentId, incarnation: id, egressEpoch: epoch });
        try { await send(incarnation); } catch (error) {
          if (!(error instanceof RunnerError) || error.reason !== "runner-restarted") throw error;
          const fresh = await client.doctor();
          if (!fresh.incarnation) throw busy();
          await send(fresh.incarnation);
          await actions.saveInternet(agentId, digest, epoch, false);
          gate.pending = false;
          return false;
        }
      }
      await actions.saveInternet(agentId, digest, epoch, false);
      gate.pending = false;
      return true;
    } catch {
      parts.log({ event: "workspace-internet-revoke-failed", agentId, epoch });
      throw new RunnerError("internet-revoke-pending");
    }
  };
  if (!doctor) {
    if (previous?.digest && !previous.digest.startsWith(engine)) await withdraw(engine, previous.epoch + 1, true);
    throw busy();
  }
  // Finish a prefix-only withdrawal at the epoch already reserved for it.
  const completing = previous?.pending && previous.digest === engine;
  let state = internetState(policy, ceiling, doctor, previous?.pending && !completing);
  if (state.reason && previous) {
    // Complete the journalled epoch first, even if the requested policy has changed again.
    if (!await withdraw(previous.digest, previous.epoch, true)) throw busy();
    state = internetState(policy, ceiling, doctor);
  }
  const commandLine = policy.computer !== "off" && policy.computerRoomIds?.length !== 0;
  const egress = state.effective !== "none" && (commandLine || policy.browser !== "off") && runnerRevision && ceiling
    ? egressPolicy({ ...policy, files, commandLine, internet: state.effective, allowList: state.sites }, { engineRevision: ceiling.revision, runnerRevision }) : undefined;
  const digest = egress ? engine + sha256(JSON.stringify([egress.policyDigest, commandImage, incarnation])) : "";
  const changed = stale || digest !== (previous?.digest ?? "");
  const epoch = (previous?.epoch ?? 0) + (changed && !completing ? 1 : 0);
  if (changed && !await withdraw(digest, epoch, !!previous?.digest)) throw busy();
  if (!egress || !incarnation) return undefined;
  const scope = egress.policy.mode === "allow-list" ? "room" : egress.policy.fullInternetCommandApproval;
  return { ...(access === "shared" && { connector: true as const }), egress, incarnation, egressEpoch: epoch, digest, subjectKey: [scope, digest, epoch].join(":") };
}

/** Withdraw the previous network grant even when the operator quickly switches a zone on again.
 * Leave the current agent policy installed. A fresh action must reconcile under the new zone. */
export function withdrawZoneAccess(parts: Desk, agentId: string): Promise<boolean> {
  return inFolder(gateKey(agentId), async () => {
    const gate = gates.get(parts.actions)?.get(agentId);
    if (!gate) return true;
    gate.reads.clear();
    try {
      await reconcile({ ...parts, operatorOffline: true }, agentId, gate);
      return true;
    } catch { return false; }
  });
}

export function revokeRemoved(parts: Desk, agentId: string, commands: CommandParts | undefined): Promise<boolean> {
  return inFolder(gateKey(agentId), async () => {
    const agents = gates.get(parts.actions);
    const policy: ApprovalPolicy = { mode: "asker", approverUserIds: [], roomSaves: "ask", computer: "off", browser: "off" };
    const active = agents?.get(agentId)?.active ?? new AbortController();
    try {
      await reconcile(parts, agentId, { commands, policy, active, files: false, close: () => Promise.resolve(), reads: new Map() });
      agents?.delete(agentId);
      return true;
    } catch { return false; }
  });
}

export function commandInternet(parts: WorkspaceParts, action: "stale" | { key: string; execute: boolean }) {
  return inFolder(gateKey(parts.agentId), async () => {
    const gate = gates.get(parts.actions)?.get(parts.agentId);
    if (!gate) {
      if (parts.approvalPolicy().internet && parts.approvalPolicy().internet !== "none") throw busy();
      return undefined;
    }
    if (action === "stale") return reconcile(parts, parts.agentId, gate, true);
    // Mastra checks approval, posts a card and executes in separate hooks. Share this action's
    // signed answer (or refusal) only. Dispatch still checks the durable digest and epoch.
    const { key, execute } = action;
    const result = gate.reads.get(key) ?? reconcile(parts, parts.agentId, gate);
    if (execute) gate.reads.delete(key);
    else {
      gate.reads.set(key, result);
      for (const oldest of gate.reads.keys()) { if (gate.reads.size <= 256) break; gate.reads.delete(oldest); }
    }
    return result;
  });
}

// Check the durable epoch and attach the abort signal in the same critical section as dispatch. Release
// before waiting on the runner, so a downgrade can interrupt a call in flight.
export async function dispatchOnline<T>(parts: WorkspaceParts, access: Online, kind: "command" | "browser", send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const { result } = await inFolder(dispatchKey(parts.agentId), async () => {
    const gate = gates.get(parts.actions)?.get(parts.agentId);
    const current = await parts.actions.internetPolicy(parts.agentId);
    if (!gate || !current || current.pending || !(kind === "browser" ? gate.policy.browser !== "off" : access.egress.policy.commandLine) || current.epoch !== access.egressEpoch
      || current.digest !== access.digest || sandboxAccess(parts) !== (access.connector ? "shared" : "ordinary") || parts.standingHeld?.()) throw busy();
    return { result: send(gate.active.signal) };
  });
  return result;
}

export async function endCommandApprovals(parts: Desk, agent: { agentId: string; approvalPolicy: ApprovalPolicy }, commands: CommandParts | undefined, filesTicked: boolean, browser: WorkspaceParts["browser"], close: Close): Promise<boolean> {
  const { agentId, approvalPolicy: policy } = agent;
  await inFolder(gateKey(agentId), async () => {
    const agents = gates.get(parts.actions) ?? new Map<string, Gate>();
    gates.set(parts.actions, agents);
    const gate: Gate = { commands, files: filesTicked, policy, close, browser, reads: new Map(), active: agents.get(agentId)?.active ?? new AbortController() };
    agents.set(agentId, gate);
    await reconcile(parts, agentId, gate);
    if (!policy.internet || policy.internet === "none") agents.delete(agentId);
  });
  const rooms = policy.computerRoomIds;
  const keep = !commands || policy.computer === "off" ? [] : rooms;
  if (keep !== undefined) await cancelCommandApprovals(parts, agentId, "policy-changed", keep, close, "computer");
  const saved = parts.actions.browserPolicy;
  const reset = !filesTicked || !browser || policy.browser === "off" || await saved.narrowed(agentId, policy);
  if (reset) await closeSessions(browser, agentId, parts.log);
  const keepBrowser = reset ? [] : rooms;
  if (keepBrowser !== undefined && !await cancelCommandApprovals(parts, agentId, filesTicked ? "policy-changed" : "tool-changed", keepBrowser, close, "browser")) return false;
  await saved.save(agentId, policy);
  return true;
}

/** What about_me says about its commands now (tools/self.ts), or undefined when it runs none in any room. */
export function commandsSelf(files: WorkspaceParts): { mode: "ask" | "allow"; files: "none" | "thread" | "room"; named: boolean; someRooms: boolean; connectors: boolean } | undefined {
  const policy = files.approvalPolicy();
  if (files.commands === undefined || (policy.computer !== "ask" && policy.computer !== "allow") || policy.computerRoomIds?.length === 0) return undefined;
  return { mode: policy.computer, files: files.reach(), named: policy.mode === "named_approvers", someRooms: policy.computerRoomIds !== undefined, connectors: files.hasConnectors() };
}

/** Effective internet state for about_me (tools/self.ts): follows lower of ceilings, revoke-pending and operator offline mode. */
export function internetSelf(files: WorkspaceParts): InternetSelf | undefined {
  const policy = files.approvalPolicy();
  const pending = internetPending(files.actions, files.agentId);
  const doctor = files.browser?.doctor?.();
  const ceiling = sandboxAccess(files) === "blocked" ? undefined : files.commands?.settings.internet;
  if (!pending && !files.operatorOffline && policy.internet && policy.internet !== "none" && ceiling && ceiling.mode !== "none" && !doctor) {
    return { effective: "none", reason: "runner-unavailable" };
  }
  const state = internetState(policy, ceiling, doctor, pending, files.operatorOffline);
  if (state.effective === "none" && state.reason === undefined) return undefined;
  return {
    effective: state.effective, browserOnlineReady: browserOnlineReady(doctor),
    ...(state.effective === "allow-list" ? { sites: state.sites.length } : {}),
    ...(state.reason === undefined ? {} : { reason: state.reason }),
    ...(state.effective === "full" ? { fullApproval: policy.fullInternetCommandApproval ?? "once" } : {}),
  };
}
