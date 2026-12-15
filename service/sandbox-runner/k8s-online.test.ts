import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createStats } from "../sandbox-egress/gate.ts";
import type { K8sConfig } from "./admission.ts";
import { egressLabel } from "./docker-spec.ts";
import { readEgressSettings } from "./egress-network.ts";
import { k8sEgressPlane, readGateBytes } from "./k8s-egress.ts";
import { deniedBy, type Json, type K8sApi, K8sError } from "./k8s-http.ts";
import { admissionRules, egressNetworkPolicy, egressPodLabel, egressPolicy, foreignImage, foreignLabel, gateStatsPort, memberLabel } from "./k8s-names.ts";
import { relayAnswer } from "./k8s-session.ts";

// ADR 0081 section 11 (amendment of 14 December 2026) at its edges: online stays off until both admission rules deny
// their known-bad objects by name, a gate's byte counts count only under that gate's own key, and a session Pod's
// relay answers only the session's key. The whole path runs on a real k3s cluster in the PR's proof. Synthetic data.

const closers: (() => void)[] = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

const runner = { key: "app", value: "runner" };
const settings = readEgressSettings({
  SANDBOX_RUNNER_EGRESS_IMAGE: "registry.invalid/egress@sha256:" + "e".repeat(64), SANDBOX_RUNNER_EGRESS_RESOLVERS: "9.9.9.9:53",
  SANDBOX_RUNNER_EGRESS_DENY_CIDRS: "10.42.0.0/16,10.43.0.0/16",
}, "full");
const k8s = { boxServiceAccount: "box" } as K8sConfig;

/** The rules' gaps a probe must catch, each one alone: what the cluster would let the runner's own account do. */
interface Gaps { prefixOnly?: boolean; noDelete?: boolean; noJobRule?: boolean; unlabelledGate?: boolean; openGate?: boolean; noPolicyRule?: boolean; labelOnly?: boolean }

/** An API server whose admission rules behave as admissionObjects() writes them, less the given gaps. */
function api(gaps: Gaps = {}): K8sApi {
  const deny = (name: string) => Promise.reject(new K8sError("answer", 403, false, name));
  const text = (one: Json) => JSON.stringify(one);
  const name = (one: Json) => String((one["metadata"] as Json)["name"]);
  const open = (policy: Json) => text(policy).includes("0.0.0.0/0");
  const gateLabelled = (job: Json) => text(((job["spec"] as Json)["template"] as Json)["metadata"] as Json).includes(egressPodLabel);
  const others = gaps.openGate === true ? [{ metadata: { name: "team-allow-all" }, spec: { podSelector: {}, egress: [{}] } }] : [];
  return {
    listNetworkPolicies: () => Promise.resolve([egressPolicy(runner, settings), ...others]),
    dryRunCreateNetworkPolicy: (policy: Json) => gaps.noPolicyRule !== true && open(policy) && (gaps.prefixOnly !== true || name(policy).startsWith("ac-egress-m-"))
      ? deny(admissionRules.memberPolicy) : Promise.resolve({}),
    dryRunDeleteNetworkPolicy: (policy: string) => gaps.noPolicyRule !== true && gaps.noDelete !== true && !policy.startsWith("ac-egress-m-") ? deny(admissionRules.memberPolicy) : Promise.resolve(),
    // The rule judges only the Jobs gateJobCondition picks: the egress label on the Job or on its Pod template.
    dryRunCreateJob: (job: Json) => gaps.noJobRule !== true && (text(job["metadata"] as Json).includes(egressPodLabel) || gateLabelled(job))
      && (text(job).includes("hostNetwork") || (gaps.unlabelledGate !== true && !gateLabelled(job))
        || (gaps.labelOnly !== true && (text(job).includes(foreignLabel) || text(job).includes(foreignImage))))
      ? deny(admissionRules.egressJob) : Promise.resolve({}),
  } as unknown as K8sApi;
}

it("keeps online off unless the rules deny every way out by name, and nothing else opens a gate", async () => {
  const probe = (gaps: Gaps) => k8sEgressPlane(api(gaps), k8s, settings, runner, "runner").probe({ [egressLabel.member]: "0a1b2c3d" });
  expect((await probe({})).isolated).toBe(true);
  // Each gap alone, as a rule written too narrowly or a policy someone else added would leave it.
  for (const gap of ["prefixOnly", "noDelete", "noJobRule", "unlabelledGate", "openGate", "noPolicyRule", "labelOnly"] as const) {
    expect({ gap, isolated: (await probe({ [gap]: true })).isolated }).toEqual({ gap, isolated: false });
  }
  // A static egress policy that drifted from these settings (here: the cluster's own ranges no longer denied).
  const drifted = { ...api(), listNetworkPolicies: () => Promise.resolve([egressPolicy(runner, { ...settings, denyCidrs: [] })]) };
  expect((await k8sEgressPlane(drifted, k8s, settings, runner, "runner").probe({})).isolated).toBe(false);
  expect(egressPolicy(runner, settings)["metadata"]).toMatchObject({ name: egressNetworkPolicy });
});

it("admits a member by the id its box carries and the pair it joined, and refuses a widened policy or another that opens it", async () => {
  // An API server that keeps the policies it is given.
  const stored: Json[] = [];
  const store = {
    createNetworkPolicy: (policy: Json) => { stored.push(structuredClone(policy)); return Promise.resolve(policy); },
    listNetworkPolicies: () => Promise.resolve(stored),
  } as unknown as K8sApi;
  const plane = k8sEgressPlane(store, k8s, settings, runner, "runner");
  const proxy = { id: "egress-a", ip: "10.42.0.9", key: "k" };
  const { place, member } = await plane.join(proxy, { [egressLabel.pair]: "a".repeat(64), [egressLabel.member]: "0a1b2c3d" });
  expect(place.labels[memberLabel]).toBe("0a1b2c3d");
  await expect(plane.admit(member, proxy, "box-1", false)).resolves.toBeUndefined();
  // Another policy that picks the member and lets it out, whatever it is named.
  stored.push({ metadata: { name: "team-allow" }, spec: { podSelector: { matchLabels: { [memberLabel]: "0a1b2c3d" } }, egress: [{}] } });
  await expect(plane.admit(member, proxy, "box-1", false)).rejects.toThrow();
  stored.pop();
  // The member's own policy retargeted at another pair's gate, labels and all, is not the place it joined.
  const retargeted = structuredClone(stored);
  stored.splice(0, stored.length, ...JSON.parse(JSON.stringify(retargeted).replaceAll("a".repeat(40), "b".repeat(40))) as Json[]);
  await expect(plane.admit(member, proxy, "box-1", false)).rejects.toThrow();
});

it("reads a gate's byte counts only under that gate's own key", async () => {
  const key = randomBytes(32).toString("hex");
  const stats: Server = createStats(key, () => ({ out: 1234, in: 5678 }));
  closers.push(() => stats.close());
  const listening = await new Promise<boolean>((resolve) => { stats.once("error", () => { resolve(false); }).listen(gateStatsPort, "127.0.0.1", () => { resolve(true); }); });
  if (!listening) throw new Error(`port ${String(gateStatsPort)} is taken on this host`);
  expect(await readGateBytes({ id: "egress-a", ip: "127.0.0.1", key })).toEqual({ out: 1234, in: 5678 });
  // Another gate now on the same address (an IP reused after the first ended) answers under its own key: no count.
  expect(await readGateBytes({ id: "egress-b", ip: "127.0.0.1", key: randomBytes(32).toString("hex") })).toBeUndefined();
});

/** The relay as the session Pod runs it, on a free port, offline, with the given secret and idle time. */
async function relay(secret: Buffer, idle = 60): Promise<number> {
  const free = createServer();
  await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
  const { port } = free.address() as AddressInfo;
  await new Promise((resolve) => free.close(resolve));
  const script = join(import.meta.dirname, "..", "..", "deploy", "engine", "browser-session", "relay.mjs");
  const child = spawn(process.execPath, [script, String(port), secret.toString("hex"), String(idle), String(Math.floor(Date.now() / 1000) + 60)], { stdio: "ignore" });
  closers.push(() => child.kill());
  return port;
}

/** A connection to the relay once it listens, with its lines as they arrive. */
async function dial(port: number): Promise<{ socket: Socket; line: () => Promise<string>; closed: Promise<void> }> {
  for (let tries = 0; tries < 50; tries++) {
    const socket = await new Promise<Socket | undefined>((resolve) => {
      const one = connect(port, "127.0.0.1").once("connect", () => { resolve(one); }).once("error", () => { resolve(undefined); });
    });
    if (socket === undefined) { await new Promise((resolve) => setTimeout(resolve, 100)); continue; }
    closers.push(() => socket.destroy());
    let seen = "";
    const waiting: ((text: string) => void)[] = [];
    const closed = new Promise<void>((resolve) => socket.on("close", () => { resolve(); for (const one of waiting.splice(0)) one("closed"); }));
    socket.on("error", () => undefined).on("data", (chunk: Buffer) => {
      seen += chunk.toString("utf8");
      for (let lf = seen.indexOf("\n"); lf >= 0 && waiting.length > 0; lf = seen.indexOf("\n")) { waiting.shift()?.(seen.slice(0, lf)); seen = seen.slice(lf + 1); }
    });
    return { socket, closed, line: () => new Promise((resolve) => { waiting.push(resolve); }) };
  }
  throw new Error("relay never listened");
}
const settle = (closed: Promise<void>, ms: number) => Promise.race([closed.then(() => "closed"), new Promise((resolve) => setTimeout(() => { resolve("open"); }, ms))]);

it("proves the Pod holds the session's secret without either side sending it, and keeps a verified session past its claim time", async () => {
  const secret = randomBytes(32);
  const { socket, line, closed } = await dial(await relay(secret, 2));
  const nonce = randomBytes(32).toString("hex");
  socket.write(nonce + "\n");
  const [proof = "", theirs = ""] = (await line()).split(" ");
  // Only a holder of the secret gives this answer; the runner sent nothing a listener at the Pod's address could replay.
  expect(proof).toBe(relayAnswer(secret, "relay", nonce).toString("hex"));
  socket.write(relayAnswer(secret, "runner", theirs).toString("hex") + "\n");
  // Claimed: the two-second claim time passes and the relay still holds the connection, waiting for its files.
  expect(await settle(closed, 3500)).toBe("open");
}, 15_000);

it("fails a Pod that took over the address, and closes on a caller without the secret, even one reflecting its answer", async () => {
  const secret = randomBytes(32), nonce = randomBytes(32).toString("hex");
  // Another Pod at the address, with its own secret, answers the runner's nonce with something the runner refuses.
  const rogue = await dial(await relay(randomBytes(32)));
  rogue.socket.write(nonce + "\n");
  expect((await rogue.line()).split(" ")[0]).not.toBe(relayAnswer(secret, "relay", nonce).toString("hex"));
  // The session's own relay closes on an answer made without its secret...
  const wrong = await dial(await relay(secret));
  wrong.socket.write(nonce + "\n");
  const [, theirs = ""] = (await wrong.line()).split(" ");
  wrong.socket.write(relayAnswer(randomBytes(32), "runner", theirs).toString("hex") + "\n");
  expect(await settle(wrong.closed, 3000)).toBe("closed");
  // ...and on its own relay-side answer sent back as the runner's: the two roles never answer for each other.
  const reflected = await dial(await relay(secret));
  reflected.socket.write(nonce + "\n");
  const [proof = ""] = (await reflected.line()).split(" ");
  reflected.socket.write(proof + "\n");
  expect(await settle(reflected.closed, 3000)).toBe("closed");
}, 20_000);

it("ends a session Pod nobody claims within its idle time", async () => {
  const { closed } = await dial(await relay(randomBytes(32), 1));
  expect(await settle(closed, 4000)).toBe("closed");
}, 15_000);

it("reads which admission rule denied a request from the API server's own message shapes", () => {
  // As a k3s 1.37 API server answered a box Job with a Secret: reason Forbidden (403) and the default reason (422).
  const words = "ValidatingAdmissionPolicy 'agent-core-sandbox-box' with binding 'agent-core-sandbox-box' denied request: failed expression: x";
  expect(deniedBy(`jobs.batch "box-0" is forbidden: ${words}`)).toBe("agent-core-sandbox-box");
  expect(deniedBy(`The jobs "box-0" is invalid: : ${words}`)).toBe("agent-core-sandbox-box");
  expect(deniedBy(words)).toBe("agent-core-sandbox-box");
  // A policy name quoted later in other text is not a denial by it.
  expect(deniedBy(`admission webhook "other" denied the request: ${words}`)).toBeUndefined();
});
