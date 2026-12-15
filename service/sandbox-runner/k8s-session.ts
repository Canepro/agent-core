import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { connect, type Socket } from "node:net";
import { writeLog } from "../log-line.ts";
import type { K8sConfig, RunnerConfig } from "./admission.ts";
import { closeAction } from "./browser-protocol.ts";
import type { SessionHost } from "./browser-session.ts";
import { conversationLabel, endsLabel, instanceLabel, sessionOwner } from "./docker-spec.ts";
import { opens } from "./k8s-checks.ts";
import { type Json, type K8sApi, K8sError } from "./k8s-http.ts";
import { admissionRules, foreignLabel, type PodLabel, sameSpec, sessionLabel, sessionNetworkPolicy, sessionPolicy, sessionPort } from "./k8s-names.ts";
import { assertHardenedSessionPod, sessionPod, type SessionPodInput } from "./k8s-pods.ts";
import { podName, podPhase, podUid, wait } from "./k8s-runs.ts";
import { type K8sPlace, wrapperWords } from "./k8s-spec.ts";
import { keptSession } from "./session-reaper.ts";
import { BrowserError, RunnerError, type RunnerReason } from "./protocol.ts";

// A browser session's box on Kubernetes (ADR 0081 section 11, amendment of 14 December 2026): one bare Pod from
// k8s-pods.ts, reached over one TCP connection to its relay on the session port (the runner has no attach, exec or
// logs). Each side proves it holds the session's secret (in the Pod's spec only) without sending it: a nonce from the
// runner answered by the relay, then the relay's nonce answered by the runner. A Pod that took over the address, or
// any other listener there, cannot answer, and learns nothing it could replay. Then the relay takes the staged files,
// and from then on carries the driver's stdin and stdout exactly as Docker's attach does. The Pod is deleted by UID
// and confirmed gone. The host takes sessions only while the last check found the session policy exactly as built, no
// other policy opening a session Pod, and the session admission rule denying a known-bad Pod by name.

const obj = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {});
const list = (value: unknown): Json[] => (Array.isArray(value) ? value.map(obj) : []);
const startMs = 60_000, connectMs = 10_000, deleteMs = 15_000;

/**
 * One side's answer to the other's nonce under the session's secret (deploy/engine/browser-session/relay.mjs computes
 * the same): `relay` proves the Pod at this address is the one this runner made, `runner` proves the caller is its runner.
 */
export const relayAnswer = (secret: Buffer, role: "relay" | "runner", nonce: string): Buffer =>
  createHmac("sha256", secret).update(`agent-core-session-relay:v2:${role}:${nonce}`).digest();

/**
 * Why sessions are refused now, or undefined: the session policy must be exactly as built, no other policy that could
 * pick a session Pod (judged on every label it carries) may allow anything, a valid session Pod must be admitted, and
 * the session admission rule must deny one on the host network by name.
 */
export async function sessionReason(api: K8sApi, runner: PodLabel, sample: Json): Promise<RunnerReason | undefined> {
  const policies = await api.listNetworkPolicies();
  const own = policies.find((one) => obj(one["metadata"])["name"] === sessionNetworkPolicy);
  const labels: Record<string, string | undefined> = { ...obj(obj(sample["metadata"])["labels"]) as Record<string, string>, [instanceLabel]: undefined, [conversationLabel]: undefined, [endsLabel]: undefined };
  const opened = policies.some((one) => one !== own && opens(one, labels));
  if (!sameSpec(own, sessionPolicy(runner)) || opened) return "isolation-unavailable";
  // Two known-bad Pods the session rule alone stands between and the cluster: one on the host network, and one without
  // the session label, which no static policy would select.
  const host = structuredClone(sample);
  Object.assign(obj(host["spec"]), { hostNetwork: true });
  const unlabelled = structuredClone(sample);
  Reflect.deleteProperty(obj(obj(unlabelled["metadata"])["labels"]), sessionLabel);
  // And two the shape pins alone stop: a session Pod wearing another workload's label, and one running as root.
  const foreign = structuredClone(sample);
  Object.assign(obj(obj(foreign["metadata"])["labels"]), { [foreignLabel]: "true" });
  const root = structuredClone(sample);
  Object.assign(obj(obj(root["spec"])["securityContext"]), { runAsUser: 0, runAsNonRoot: false });
  const denied = (pod: Json) => api.dryRunCreatePod(pod).then(() => false, (error: unknown) => error instanceof K8sError && error.deniedBy === admissionRules.session);
  const valid = await api.dryRunCreatePod(sample).then(() => true, () => false);
  return valid && await denied(host) && await denied(unlabelled) && await denied(foreign) && await denied(root) ? undefined : "isolation-unavailable";
}

/** Opens a TCP connection to `ip`, retrying while the relay is not yet listening, until `until`. */
async function reach(ip: string, until: number, closing: () => boolean): Promise<Socket> {
  for (;;) {
    const socket = await new Promise<Socket | undefined>((resolve) => {
      const one = connect({ host: ip, port: sessionPort, timeout: 2000 });
      one.once("connect", () => { one.setTimeout(0); resolve(one); }).once("error", () => { one.destroy(); resolve(undefined); }).once("timeout", () => { one.destroy(); resolve(undefined); });
    });
    if (socket !== undefined) return socket;
    if (closing() || performance.now() > until) throw new RunnerError("runner-failed");
    await wait(250);
  }
}

/** Reads one line of at most 160 bytes from `socket`; any byte after it stays unread. */
function firstLine(socket: Socket, until: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const timer = setTimeout(() => { done(); reject(new RunnerError("runner-failed")); }, Math.max(0, until - performance.now()));
    const done = () => { clearTimeout(timer); socket.off("data", data).off("close", closed); };
    const closed = () => { done(); reject(new RunnerError("isolation-unavailable")); };
    const data = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const lf = buffered.indexOf(10);
      if (lf < 0 && buffered.length <= 160) return;
      done();
      socket.pause();
      if (lf < 0 || lf > 160) { reject(new RunnerError("runner-failed")); return; }
      if (lf + 1 < buffered.length) socket.unshift(buffered.subarray(lf + 1));
      resolve(buffered.subarray(0, lf).toString("utf8"));
    };
    socket.on("data", data).on("close", closed);
    socket.resume();
  });
}

export interface K8sSessionOptions {
  config: RunnerConfig; k8s: K8sConfig; api: K8sApi; image: string;
  /** The last check's verdict (k8s-driver.ts): sessions only while it is undefined. */
  reason: () => string | undefined;
}

export function k8sSessionHost(options: K8sSessionOptions): SessionHost<K8sPlace> {
  const { config, k8s, api, image } = options;
  const input = (plan: { sessionId: string; instance: string; conversation: string; ends: number; isolation: SessionPodInput["isolation"] }, secret: string, online?: K8sPlace): SessionPodInput => ({
    ...plan, image, runtimeClass: plan.isolation === "container" ? undefined : k8s.runtimeClass, serviceAccount: k8s.boxServiceAccount, owner: config.owner,
    idle: config.browser?.idle ?? 300, secret, limits: config.browser?.limits ?? config.limits, engine: k8s.engine, online,
  });
  return {
    config,
    supported: () => config.browser !== undefined && options.reason() === undefined,
    // The Pod runs under the runner's one runtime class: gVisor when the runner is gVisor, else only on the operator's opt-in.
    onlineIsolation: (optIn) => (config.isolation === "gvisor" || optIn ? Promise.resolve(config.isolation) : Promise.reject(new BrowserError("online-isolation"))),
    open: ({ sessionId, instance, conversation, ends, isolation, request, slot }, events, closing) => {
      let made: { name: string; uid: string } | undefined, socket: Socket | undefined;
      const box = {
        network: slot === undefined ? "none" as const : "online" as const,
        write: (chunk: Buffer) => new Promise<void>((resolve, reject) => {
          if (socket === undefined || socket.destroyed) { reject(new RunnerError("runner-failed")); return; }
          socket.write(chunk, (error) => { if (error) reject(new RunnerError("runner-failed")); else resolve(); });
        }),
        end: async (graceful: boolean) => {
          if (graceful && socket !== undefined && !socket.destroyed) {
            const closed = new Promise<void>((resolve) => { socket?.once("close", () => { resolve(); }); });
            socket.end(JSON.stringify(closeAction) + "\n");
            await Promise.race([closed, wait(5000)]);
          }
          socket?.destroy();
          if (made === undefined) return;
          const { name } = made;
          // A create with no certain answer: the Pod under this random name, if any, is this session's.
          const uid = made.uid !== "" ? made.uid : await api.getPod(name).then((pod) => (pod === undefined ? undefined : podUid(pod)), () => "");
          if (uid === undefined) return;
          if (uid === "") throw new RunnerError("cleanup-unconfirmed");
          await api.deletePod(name, uid, 1).catch(() => undefined);
          const until = performance.now() + deleteMs;
          for (;;) {
            const left = await api.getPod(name).then((pod) => pod !== undefined && podUid(pod) === uid, () => true);
            if (!left) return;
            if (performance.now() > until) throw new RunnerError("cleanup-unconfirmed");
            await wait(250);
          }
        },
      };
      const started = (async () => {
        if (closing()) return;
        const secret = randomBytes(32);
        const plan = input({ sessionId, instance, conversation, ends, isolation }, secret.toString("hex"), slot?.place);
        const pod = sessionPod(plan);
        assertHardenedSessionPod(pod, plan);
        const name = String(obj(pod["metadata"])["name"]);
        // An online member's policies are checked before its Pod exists, and again once it does.
        await slot?.created(name);
        if (closing()) return;
        const answer = await api.createPod(pod).catch((error: unknown) => {
          const answered = error instanceof K8sError && error.status >= 400 && error.status < 500 ? error : undefined;
          // No certain answer (a timeout, a dropped connection): the Pod may exist, so the end looks it up by name.
          if (answered === undefined) made = { name, uid: "" };
          throw answered !== undefined && (answered.admission || answered.deniedBy === admissionRules.session) ? new RunnerError("box-not-admitted") : new RunnerError("runner-failed");
        });
        made = { name, uid: podUid(answer) };
        if (closing()) return;
        // Its address once it runs, from the Pod with this UID only. A box that stopped first proved nothing.
        const until = performance.now() + startMs;
        let ip: string | undefined;
        while (ip === undefined) {
          if (closing()) return;
          const seen = await api.getPod(made.name).catch(() => undefined);
          if (seen !== undefined && podUid(seen) !== made.uid) throw new RunnerError("runner-failed");
          const status = obj(seen?.["status"]);
          if (podPhase(seen ?? {}) === "Failed" || podPhase(seen ?? {}) === "Succeeded") {
            const box2 = list(status["containerStatuses"])[0];
            const message = obj(obj(obj(box2)["state"])["terminated"])["message"];
            if (message === wrapperWords.mismatch) events.verified(false);
            throw new RunnerError(message === wrapperWords.mismatch ? "isolation-unavailable" : "runner-failed");
          }
          if (podPhase(seen ?? {}) === "Running" && typeof status["podIP"] === "string") ip = status["podIP"];
          else if (performance.now() > until) throw new RunnerError("timeout");
          else await wait(250);
        }
        socket = await reach(ip, performance.now() + connectMs, closing);
        socket.on("error", () => undefined);
        const nonce = randomBytes(32).toString("hex");
        socket.write(nonce + "\n");
        const [proof = "", theirs = ""] = (await firstLine(socket, performance.now() + connectMs)).split(" ");
        const given = /^[0-9a-f]{64}$/.test(proof) ? Buffer.from(proof, "hex") : Buffer.alloc(32);
        // The relay runs only after the runtime check passed: its answer is this box's verified line.
        const verified = timingSafeEqual(given, relayAnswer(secret, "relay", nonce)) && /^[0-9a-f]{64}$/.test(theirs);
        events.verified(verified);
        if (!verified) throw new RunnerError("isolation-unavailable");
        socket.write(relayAnswer(secret, "runner", theirs).toString("hex") + "\n");
        if ("files" in request) socket.write(JSON.stringify({ files: request.files }) + "\n");
        socket.on("data", events.output).on("end", events.ended).on("close", events.ended);
        socket.resume();
        if (!closing()) await slot?.admitted(made.name);
      })();
      return { box, started };
    },
    /** Session Pods no lease of this process holds, by the shared keep rule (session-reaper.ts); answers failed removals. */
    reap: async (instance, leases) => {
      const pods = await api.listPods(`${sessionOwner}=${config.owner},${sessionLabel}=true`);
      let failed = 0;
      for (const pod of pods) {
        const metadata = obj(pod["metadata"]);
        const labels = { ...obj(metadata["labels"]), [conversationLabel]: obj(metadata["annotations"])["agent-core.sandbox.conversation-full"] } as Record<string, string>;
        const phase = podPhase(pod);
        const { keep, lease } = keptSession(labels, phase === "Succeeded" || phase === "Failed", instance, leases);
        if (keep) continue;
        // As Docker's reaper: logged only once removed; a lease awaiting a retry is counted by the doctor already.
        const removed = await api.deletePod(podName(pod), podUid(pod), 1).then(() => true, () => false);
        if (removed) writeLog({ event: "workspace-browser-session-ended", reason: "reaped" });
        else {
          writeLog({ event: "sandbox-runner-error", reason: "cleanup-unconfirmed" });
          if (!lease?.retry) failed++;
        }
      }
      return failed;
    },
  };
}

/**
 * A runner without the browser removes every session Pod under its owner: one that had the browser before a restart
 * left them, and a session's deadline ends its Pod without deleting it. Answers how many removals failed.
 */
export async function removeSessions(api: K8sApi, owner: string): Promise<number> {
  let failed = 0;
  for (const pod of await api.listPods(`${sessionOwner}=${owner},${sessionLabel}=true`)) {
    const removed = await api.deletePod(podName(pod), podUid(pod), 1).then(() => true, () => false);
    if (removed) writeLog({ event: "workspace-browser-session-ended", reason: "reaped" });
    else { writeLog({ event: "sandbox-runner-error", reason: "cleanup-unconfirmed" }); failed++; }
  }
  return failed;
}
