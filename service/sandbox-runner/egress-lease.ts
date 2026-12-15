import { createHmac, randomBytes } from "node:crypto";
import type { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { writeLog } from "../log-line.ts";
import type { GateArgument } from "../sandbox-egress/argument.ts";
import { aboveCeiling, type EgressPolicy, policyCanonical, policyDigest } from "../workspace/egress-policy.ts";
import type { AdmittedImage } from "./admission.ts";
import { type BoxLimits, conversationHash, egressLabel, egressOwnerLabel, gateTunnels, holdFrame, type OnlinePlace } from "./docker-spec.ts";
import { type EgressSettings, runnerRevision } from "./egress-network.ts";
import { type Conversation, RunnerError } from "./protocol.ts";

// ADR 0081 sections 5 and 9 on the runner: its egress settings, one lock per (agent, conversation) pair, each agent's
// policy epoch floor, this process's random incarnation, and the runner fence. Every request for a pair takes the
// pair's lock. An offline request, or one whose policy digest differs from the live proxy's, first tears the pair's
// egress down and confirms it; an unconfirmed teardown refuses the pair as `egress-teardown-failed` until a retry
// confirms. An online request checks its epoch, the runner's live settings and that no other runner made egress under
// this owner, then gets its conversation's proxy and a new member network. Revoke raises the agent's floor first.
// A proxy lives for one lease from its create (actions never extend it) and goes after 15 idle minutes. Each
// conversation's bytes are charged at teardown against a rolling 24-hour allowance: a final read from the running proxy,
// else everything that proxy was given. The lifecycle is the same on every host: what a proxy, a member's place and a
// teardown are is the plane's (egress-network.ts for Docker, k8s-egress.ts for Kubernetes).

const lockWaitMs = 10_000, idleMs = 15 * 60_000, windowMs = 24 * 3_600_000;
type Bytes = GateArgument["allowance"];

/** One lock per pair, handed to waiters in order. A wait ends as `egress-busy` after `waitMs`, or leaves the queue on abort. */
class PairLocks {
  readonly #pairs = new Map<string, { agent: string; queue: (() => void)[] }>();
  has(pair: string): boolean { return this.#pairs.has(pair); }
  pairsOf(agent: string): string[] { return [...this.#pairs].filter(([, entry]) => entry.agent === agent).map(([pair]) => pair); }
  async take(pair: string, agent: string, signal?: AbortSignal): Promise<() => void> {
    const held = this.#pairs.get(pair);
    const entry = held ?? { agent, queue: [] };
    if (held === undefined) this.#pairs.set(pair, entry);
    else {
      await new Promise<void>((resolve, reject) => {
        const leave = (reason: "egress-busy" | "timeout") => {
          const index = entry.queue.indexOf(go);
          if (index >= 0) entry.queue.splice(index, 1);
          clearTimeout(timer);
          reject(new RunnerError(reason));
        };
        const go = () => { clearTimeout(timer); signal?.removeEventListener("abort", stop); resolve(); };
        const stop = () => { leave("timeout"); };
        const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); leave("egress-busy"); }, lockWaitMs);
        entry.queue.push(go);
        if (signal?.aborted === true) stop();
        else signal?.addEventListener("abort", stop, { once: true });
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = entry.queue.shift();
      if (next === undefined) this.#pairs.delete(pair);
      else next();
    };
  }
}

/** A proxy as its plane made it: an id the plane's lists use, and what the plane needs to read its bytes. */
export interface ProxyRef { id: string; ip?: string; key?: string }

/** What one host does for the lease core: everything here is a host object, none of it a lease decision. */
export interface EgressPlane<Place = OnlinePlace, Member = unknown> {
  /** The host's prerequisites for online (section 5 on Docker, section 11 on Kubernetes) and extra deny ranges. */
  probe(labels: Record<string, string>): Promise<{ isolated: boolean; pools: string[] }>;
  upstreamSubnet(): Promise<string>;
  startProxy(plan: { argument: GateArgument; image: AdmittedImage; owner: string; instance: string; limits: BoxLimits; labels: Record<string, string>; leaseSeconds: number }): Promise<ProxyRef>;
  /** The proxy's counts so far, or undefined when they cannot be read. */
  bytes(proxy: ProxyRef): Promise<{ out: number; in: number } | undefined>;
  /** One member's place by its proxy, checked to hold only that proxy. */
  join(proxy: ProxyRef, labels: Record<string, string>): Promise<{ place: Place; member: Member }>;
  /** Refuses unless the member's place holds exactly its proxy and `box` (`created`: the box may not show yet). */
  admit(member: Member, proxy: ProxyRef, box: string, created: boolean): Promise<void>;
  /** Removes one member's place; true once confirmed gone. */
  leave(member: Member): Promise<boolean>;
  /** Removes what `selector` picks under the owner (members, then `beforeProxies`, then proxies) except what `keep` keeps. */
  teardown(selector: string, keep?: (labels: Record<string, string>) => boolean, beforeProxies?: () => Promise<void>): Promise<boolean>;
  listed(owner: string): Promise<{ id: string; labels: Record<string, string> }[]>;
  /** Docker's hold: a box's stdin, for the command frame. A host without a hold has none. */
  input?(box: string): Promise<Writable>;
}

/** One online member's place, handed to the driver while it holds the pair (driver.ts). */
export interface OnlineSlot<Place = OnlinePlace> {
  place: Place;
  /** After create: the network holds the proxy and, if the daemon lists created members, this box at its address. */
  created(boxId: string): Promise<void>;
  /**
   * After start, still under the pair's lock: attaches the box's stdin, checks exactly the proxy and this box and the
   * epoch, then hands the framed command in within `stop`. The lock goes only after a whole handoff, else at finished().
   */
  dispatch(boxId: string, command: string, stop: AbortSignal): Promise<void>;
  /** A browser session's handoff (browser-session.ts): after start, checks exactly the proxy and this box and the epoch, then releases the lock. */
  admitted(boxId: string): Promise<void>;
  /** The epoch floor and runnerRevision check, run in the same turn as each later write to the session. */
  fence(): void;
  /** When the proxy's lease ends, in epoch milliseconds: a session ends no later. */
  ends: number;
  /** After the box is confirmed gone: its network goes too, or the whole pair when the box was refused. */
  finished(): Promise<void>;
}

/** `actionSeconds`: the longest one command or browser action may run; a lease must outlast it by a minute. */
export interface EgressOptions { owner: string; image: AdmittedImage | undefined; limits: BoxLimits; actionSeconds: number }

/** An online request's checks before its lock (rpc.ts, browser-session.ts): this runner's incarnation and a canonical, matching policy digest. */
export function checkOnline(egress: { incarnation: string } | undefined, request: { egress: EgressPolicy; incarnation?: string | undefined }): void {
  if (egress === undefined) throw new RunnerError("internet-not-available");
  if (egress.incarnation !== request.incarnation) throw new RunnerError("runner-restarted");
  if (!policyCanonical(request.egress.policy) || policyDigest(request.egress.policy) !== request.egress.policyDigest) throw new RunnerError("policy-invalid");
}

export class Egress<Place = OnlinePlace, Member = unknown> {
  readonly incarnation = randomBytes(18).toString("base64url");
  readonly #key = randomBytes(32);
  readonly #settings: EgressSettings;
  readonly #plane: EgressPlane<Place, Member>;
  readonly #options: EgressOptions;
  readonly #locks = new PairLocks();
  readonly #floors = new Map<string, number>();
  /** Each pair with a live proxy, and each pair whose teardown is not yet confirmed, with its agent. */
  readonly #live = new Map<string, { agent: string; digest: string; proxy: ProxyRef; generation: string; revision: string; given: Bytes; started: number; acted: number }>();
  readonly #pending = new Map<string, string>();
  /** Each conversation's charges in the rolling window. */
  readonly #spent = new Map<string, (Bytes & { at: number })[]>();
  /** The daemon's checks (ADR 0081 section 5) passed at the last probe, and its default address pools. */
  #isolated = false;
  #pools: string[] = [];
  /** Until a sweep confirms nothing is left of another incarnation, online requests are refused. */
  #unswept = true;
  /** Proxies being created, counted toward the cap with the live ones. */
  #starting = 0;
  #timer: NodeJS.Timeout | undefined;
  #stopped = false;
  #sweeping: Promise<boolean> | undefined;

  constructor(settings: EgressSettings, plane: EgressPlane<Place, Member>, options: EgressOptions) {
    this.#settings = settings;
    this.#plane = plane;
    this.#options = options;
  }

  /** runnerRevision over the effective deny list: the operator's ranges and the daemon's default pools, as of the last probe. */
  get revision(): string { return runnerRevision({ ...this.#settings, denyCidrs: this.#deny() }); }
  #deny(): string[] { return [...new Set([...this.#settings.denyCidrs, ...this.#pools])].sort(); }

  #agent(agentId: string): string { return createHmac("sha256", this.#key).update(JSON.stringify([agentId])).digest("hex"); }
  #labels(pair: string, agent: string, member: string, digest: string, generation = ""): Record<string, string> {
    return { [egressOwnerLabel]: this.#options.owner, [egressLabel.pair]: pair, [egressLabel.agent]: agent, [egressLabel.member]: member,
      [egressLabel.policy]: digest, [egressLabel.incarnation]: this.incarnation, [egressLabel.generation]: generation };
  }

  /** `whole`: a member step that may have finished in the daemon failed, so the read cannot settle what the proxy did. */
  async #teardownPair(pair: string, agent: string, reason: string, whole = false): Promise<boolean> {
    const live = this.#live.get(pair);
    let read: { out: number; in: number } | undefined;
    const confirmed = await this.#plane.teardown(`${egressLabel.pair}=${pair}`, undefined, async () => {
      if (live !== undefined) read = await this.#plane.bytes(live.proxy).catch(() => undefined);
    }).catch(() => false);
    this.#live.delete(pair);
    if (confirmed) this.#pending.delete(pair);
    else this.#pending.set(pair, agent);
    // A confirmed teardown charges the running proxy's read. An uncertain member step, an unconfirmed removal or no read charges all it was given, once.
    const used = confirmed && !whole && read !== undefined ? { outBytes: read.out, inBytes: read.in } : live?.given;
    if (used !== undefined) this.#charge(pair, used);
    writeLog({ event: confirmed ? "sandbox-egress-closed" : "sandbox-runner-error", reason: confirmed ? reason : "egress-teardown-failed",
      ...(live === undefined || used === undefined ? {} : { bytesOut: used.outBytes, bytesIn: used.inBytes, seconds: Math.round((Date.now() - live.started) / 1000) }) });
    return confirmed;
  }

  #charge(pair: string, used: Bytes): void { this.#spent.set(pair, [...this.#spent.get(pair) ?? [], { ...used, at: Date.now() }]); }
  /** What the conversation's allowance has left in the rolling window. */
  #remaining(pair: string): Bytes {
    const recent = (this.#spent.get(pair) ?? []).filter((one) => one.at > Date.now() - windowMs);
    this.#spent.set(pair, recent);
    const sum = (key: keyof Bytes) => recent.reduce((total, one) => total + one[key], 0);
    return { outBytes: Math.max(0, this.#settings.outBytes - sum("outBytes")), inBytes: Math.max(0, this.#settings.inBytes - sum("inBytes")) };
  }

  /**
   * Startup and the doctor check the host's prerequisites: the image was admitted, the lease outlasts the longest action
   * by a minute, and the plane's own checks pass (on Docker: the upstream bridge, a 28.0 or later daemon and a scratch
   * network with no IPv4 gateway). Anything else leaves offline running and online refused.
   */
  async probe(): Promise<boolean> {
    if (this.#settings.ceiling === "none" || this.#options.image === undefined || this.#short()) return false;
    // Held under its own lock, so a sweep keeps the scratch network while it is checked.
    const release = await this.#locks.take("probe", "probe");
    try {
      const found = await this.#plane.probe(this.#labels("probe", "probe", randomBytes(4).toString("hex"), "")).catch(() => ({ isolated: false, pools: [] }));
      this.#isolated = found.isolated;
      this.#pools = found.pools;
    } finally {
      release();
    }
    return this.#isolated;
  }

  /** The signed report must also account for any unfinished startup or cleanup on the running instance. */
  async available(): Promise<boolean> {
    return await this.probe() && !this.#unswept;
  }

  #short(): boolean { return this.#settings.leaseMinutes * 60 < this.#options.actionSeconds + 60; }

  /** The lease timer: the next tick is set only once this one ends, so ticks never overlap or wait on the driver's sweep. */
  start(everyMs: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => { void this.tick().catch(() => undefined).finally(() => { this.start(everyMs); }); }, everyMs);
    this.#timer.unref();
  }

  /**
   * Each live pair at once, each under its own lock: it goes at its lease's end, when idle for 15 minutes or its longest
   * action, once the effective deny list changed, when its proxy gives no byte read (`proxy-exited`), or once the read
   * reached what its gate was given (`allowance-used`). Then the second-runner check and the sweep.
   */
  async tick(): Promise<void> {
    await Promise.all([...this.#live].map(async ([pair, { agent }]) => {
      const release = await this.#locks.take(pair, agent).catch(() => undefined), live = this.#live.get(pair);
      if (release === undefined) return;
      try {
        const reason = live === undefined ? undefined : Date.now() >= live.started + this.#settings.leaseMinutes * 60_000 ? "expired"
          : Date.now() - live.acted >= Math.max(idleMs, this.#options.actionSeconds * 1000) ? "idle" : live.revision !== this.revision ? "policy-changed"
            : this.#spentRead(live.given, await this.#plane.bytes(live.proxy).catch(() => undefined));
        if (reason !== undefined) await this.#teardownPair(pair, agent, reason);
      } finally {
        release();
      }
    }));
    await this.#oneRunner().catch(() => undefined);
    await this.sweep();
  }

  /** A proxy with no byte read has exited; one whose read reached what its gate was given has used its allowance. */
  #spentRead(given: Bytes, read: { out: number; in: number } | undefined): string | undefined {
    return read === undefined ? "proxy-exited" : read.out >= given.outBytes || read.in >= given.inBytes ? "allowance-used" : undefined;
  }

  /** Step 0 at every boundary: the request's epoch is not below the agent's floor, and its client is still there. */
  #check(agent: string, epoch: number, signal?: AbortSignal): void {
    const floor = this.#floors.get(agent) ?? 0;
    if (epoch < floor) throw new RunnerError("policy-stale");
    if (signal?.aborted === true) throw new RunnerError("timeout");
    this.#floors.set(agent, epoch);
  }

  /** The live-settings check of section 9: mode, ports and runnerRevision against what this runner runs now. */
  #current({ policy }: EgressPolicy): void {
    const { ceiling, ports } = this.#settings;
    if (aboveCeiling(policy.mode, ceiling) || policy.runnerRevision !== this.revision || !policy.ports.every((port) => ports.includes(port))) throw new RunnerError("policy-stale");
  }

  /**
   * Startup removes every egress object under this owner; later sweeps retry unconfirmed teardowns and remove every
   * owner-labelled object but a locked pair's and a live proxy's own generation: another incarnation's, one with no
   * incarnation label, and a create the client gave up on that the daemon finished. Online requests are taken again
   * only once a sweep confirms all of it. One sweep runs at a time; a caller during one shares its answer.
   */
  sweep(startup = false): Promise<boolean> {
    return this.#sweeping ??= this.#sweepOnce(startup).finally(() => { this.#sweeping = undefined; });
  }

  async #sweepOnce(startup: boolean): Promise<boolean> {
    let clean = true;
    for (const [pair, agent] of [...this.#pending]) {
      const release = await this.#locks.take(pair, agent).catch(() => undefined);
      if (release === undefined) { clean = false; continue; }
      clean = await this.#teardownPair(pair, agent, "reaped").finally(release) && clean;
    }
    const held = (labels: Record<string, string>) => !startup && labels[egressLabel.incarnation] === this.incarnation
      && (this.#locks.has(labels[egressLabel.pair] ?? "") || [...this.#live].some(([pair, live]) => pair === labels[egressLabel.pair] && live.generation === labels[egressLabel.generation]));
    clean = await this.#plane.teardown(`${egressOwnerLabel}=${this.#options.owner}`, held).catch(() => false) && clean;
    this.#unswept = !clean;
    return !this.#unswept;
  }

  /** Another runner under this owner made egress, or one of this runner's proxies vanished: refuse online until a sweep. */
  async #oneRunner(): Promise<void> {
    const listed = await this.#plane.listed(this.#options.owner);
    const ids = new Set(listed.map((one) => one.id));
    if (listed.some((one) => one.labels[egressLabel.incarnation] !== this.incarnation) || [...this.#live.values()].some((live) => !ids.has(live.proxy.id))) {
      this.#unswept = true;
      await this.sweep().catch(() => false);
      throw new RunnerError("isolation-unavailable");
    }
  }

  /**
   * Steps 0 to 4 of section 5 for one request, under the pair's lock: the fence (a teardown when the request is
   * offline or its digest changed), then for an online request its epoch, the live settings, the proxy and a new
   * member network. Undefined for an offline request, which runs as before once the pair has no egress.
   */
  async enter(ids: Conversation, online: { egress: EgressPolicy; egressEpoch: number } | undefined, signal?: AbortSignal): Promise<OnlineSlot<Place> | undefined> {
    const pair = conversationHash(this.#key, ids), agent = this.#agent(ids.agentId);
    if (online === undefined && !this.#live.has(pair) && !this.#pending.has(pair) && !this.#locks.has(pair)) return undefined;
    const release = await this.#locks.take(pair, agent, signal);
    let made = false, uncertain = false, slot: OnlineSlot<Place> | undefined;
    try {
      if (online !== undefined) this.#check(agent, online.egressEpoch, signal);
      const live = this.#live.get(pair);
      // A command or action that could run past the lease's end starts on a new lease.
      const ending = live !== undefined && Date.now() + this.#options.actionSeconds * 1000 > live.started + this.#settings.leaseMinutes * 60_000;
      if (this.#pending.has(pair) || (live !== undefined && (ending || live.digest !== online?.egress.policyDigest))) {
        if (!(await this.#teardownPair(pair, agent, online === undefined ? "offline" : ending ? "expired" : "policy-changed"))) throw new RunnerError("egress-teardown-failed");
      }
      if (online === undefined) return undefined;
      const { egress, egressEpoch } = online;
      if (this.#settings.ceiling === "none") throw new RunnerError("internet-not-available");
      const { image } = this.#options;
      if (image === undefined) throw new RunnerError("egress-image-missing");
      if (this.#short()) throw new RunnerError("lease-too-short");
      this.#current(egress);
      if (this.#unswept || !this.#isolated) throw new RunnerError("isolation-unavailable");
      // The request keeps the runnerRevision it was checked against: a probe that changes it meanwhile makes the request stale.
      const fence = (stop?: AbortSignal) => {
        this.#check(agent, egressEpoch, stop);
        if (egress.policy.runnerRevision !== this.revision) throw new RunnerError("policy-stale");
      };
      await this.#oneRunner();
      fence(signal);
      let proxy = this.#live.get(pair);
      made = true;
      if (proxy === undefined) {
        if (this.#live.size + this.#starting >= this.#settings.max) throw new RunnerError("capacity");
        const given = this.#remaining(pair);
        if (given.outBytes === 0 || given.inBytes === 0) throw new RunnerError("allowance-used");
        this.#starting++;
        const generation = randomBytes(8).toString("hex"), revision = egress.policy.runnerRevision;
        const started = await this.#startProxy(pair, agent, egress, image, given, generation).finally(() => { this.#starting--; });
        proxy = { agent, digest: egress.policyDigest, proxy: started, generation, revision, given, started: Date.now(), acted: 0 };
        this.#live.set(pair, proxy);
        writeLog({ event: "sandbox-egress-ready", mode: egress.policy.mode, hosts: egress.policy.hosts.length, policy: egress.policyDigest.slice(0, 12) });
      }
      proxy.acted = Date.now();
      fence(signal);
      // A runner refusal is a certain answer; a Docker call that failed may still have finished in the daemon.
      const doubt = (error: unknown) => {
        if (error instanceof RunnerError) throw error;
        uncertain = true;
        throw new RunnerError("isolation-unavailable");
      };
      const { place, member } = await this.#plane.join(proxy.proxy, this.#labels(pair, agent, randomBytes(4).toString("hex"), egress.policyDigest, proxy.generation)).catch(doubt);
      fence(signal);
      const ref = proxy.proxy;
      let refused = false, held = true;
      const guard = (step: () => Promise<void>) => step().catch(doubt).then(() => { fence(signal); })
        .catch((error: unknown) => { refused = true; throw error instanceof RunnerError ? error : new RunnerError("isolation-unavailable"); });
      slot = {
        place,
        created: (boxId) => guard(() => this.#plane.admit(member, ref, boxId, true)),
        dispatch: async (boxId, command, stop) => {
          if (this.#plane.input === undefined) throw new RunnerError("runner-failed");
          const input = (await this.#plane.input(boxId)).on("error", () => undefined);
          try {
            await guard(() => this.#plane.admit(member, ref, boxId, false));
            // The last check shares the write's turn: a raised floor, a new runnerRevision or a spent deadline sends nothing.
            try { fence(stop); } catch (error) { refused = true; throw error; }
            input.end(holdFrame(command));
            await finished(input, { signal: stop, readable: false }).catch(() => { throw new RunnerError(stop.aborted ? "timeout" : "runner-failed"); });
          } finally {
            input.destroy();
          }
          held = false;
          release();
        },
        admitted: async (boxId) => {
          await guard(() => this.#plane.admit(member, ref, boxId, false));
          held = false;
          release();
        },
        fence: () => { fence(); },
        ends: proxy.started + this.#settings.leaseMinutes * 60_000,
        finished: async () => {
          const unlock = held ? release : await this.#locks.take(pair, agent).catch(() => undefined);
          held = false;
          if (unlock === undefined) { this.#pending.set(pair, agent); return; }
          try {
            if (refused) await this.#teardownPair(pair, agent, "refused", uncertain);
            else if (!(await this.#plane.leave(member))) this.#pending.set(pair, agent);
          } finally {
            unlock();
          }
        },
      };
      return slot;
    } catch (error) {
      if (made) await this.#teardownPair(pair, agent, "refused", uncertain);
      throw error;
    } finally {
      if (slot === undefined) release(); // A returned slot owns the lock from here.
    }
  }

  async #startProxy(pair: string, agent: string, { policy, policyDigest }: EgressPolicy, image: AdmittedImage, allowance: Bytes, generation: string): Promise<ProxyRef> {
    const { resolvers, privateZones, pool } = this.#settings;
    const argument: GateArgument = {
      mode: policy.mode, hosts: policy.hosts, ports: policy.ports, resolvers, denyCidrs: [pool, ...this.#deny()], privateZones,
      upstreamSubnet: await this.#plane.upstreamSubnet(), allowance, tunnels: gateTunnels, attemptsPerMinute: 60, idleSeconds: 120,
    };
    // A create or start the client gave up on may still run on the host: that proxy is charged all it was given.
    return await this.#plane.startProxy({
      argument, image, owner: this.#options.owner, instance: this.incarnation, limits: this.#options.limits,
      labels: this.#labels(pair, agent, "proxy", policyDigest, generation), leaseSeconds: this.#settings.leaseMinutes * 60,
    }).catch((error: unknown) => { this.#charge(pair, allowance); throw error; });
  }

  /**
   * POST /v1/egress/revoke: raises the agent's floor, then takes each of its pairs' locks in turn (live, pending,
   * held, queued or labelled) and tears that pair down. Answers how many pairs it walked.
   */
  async revoke(agentId: string, epoch: number): Promise<number> {
    const agent = this.#agent(agentId);
    this.#floors.set(agent, Math.max(this.#floors.get(agent) ?? 0, epoch));
    const labelled = (await this.#plane.listed(this.#options.owner)).filter((one) => one.labels[egressLabel.agent] === agent);
    const pairs = new Set([
      ...[...this.#live].filter(([, live]) => live.agent === agent).map(([pair]) => pair), ...[...this.#pending].filter(([, owner]) => owner === agent).map(([pair]) => pair),
      ...this.#locks.pairsOf(agent), ...labelled.map((one) => one.labels[egressLabel.pair] ?? ""),
    ]);
    for (const pair of pairs) {
      const release = await this.#locks.take(pair, agent);
      try {
        if (!(await this.#teardownPair(pair, agent, "revoked"))) throw new RunnerError("egress-teardown-failed");
      } finally {
        release();
      }
    }
    return pairs.size;
  }

  /** Shutdown: the timer stops, then every pair this runner holds goes under its lock, each confirmed; answers whether all were. */
  async drain(): Promise<boolean> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    let clean = true;
    for (const [pair, { agent }] of [...this.#live]) {
      const release = await this.#locks.take(pair, agent).catch(() => undefined);
      if (release === undefined) { clean = false; continue; }
      try {
        if (this.#live.has(pair)) clean = await this.#teardownPair(pair, agent, "drain") && clean;
      } finally {
        release();
      }
    }
    return await this.sweep() && clean;
  }
}
