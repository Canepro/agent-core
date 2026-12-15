import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, request, type Server } from "node:http";
import { createServer as createNetServer, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { observeLog, writeLog } from "../log-line.ts";
import { sign } from "../signing.ts";
import { egressPolicy, type PolicyObject, policyDigest } from "../workspace/egress-policy.ts";
import { BoxDriver } from "./driver.ts";
import {
  browserOnlineIsolationState, deriveRequestKey, deriveResponseKey, doctorInternetHeader, type ExecRequest, type ExecResult, nonceHeader, responseSignatureHeader, type RunnerDoctor, RunnerError, type RunnerReason,
  signatureHeader, signResponse, timestampHeader,
} from "./protocol.ts";
import { rpcClient } from "./rpc-client.ts";
import { createRpcServer, listenRunner } from "./rpc.ts";
import { readSecret } from "./secret.ts";
import { FakeDocker, testConfig, testImage } from "./test/fake-docker.ts";

// The engine-to-runner contract over a real Unix socket: signed calls succeed; an unsigned, wrongly signed, replayed
// or stale call is refused; every answer must be signed with the other key over its own request; failures arrive as
// fixed reasons; a client that goes away cancels its box; and the socket is made only in a private folder.

const { concurrency } = testConfig();
const secret = "synthetic-runner-secret-0123456789abcdef";
const keys = { requestKey: deriveRequestKey(secret), responseKey: deriveResponseKey(secret) };
const exec: ExecRequest = { conversation: { agentId: "agent-1", roomId: "room-1", threadId: "thread-1" }, command: "ls", files: false };
const ok: ExecResult = { exitCode: 0, timedOut: false, stdout: "synthetic", stderr: "", truncated: false, durationMs: 5 };
const okDoctor: RunnerDoctor = { isolation: "container", docker: true, runsc: false, kvm: false, seccomp: true, ready: true, diagnosis: "synthetic", browser: false };
let dir = "";
let socket = "";
let server: Server;
let next: () => Promise<ExecResult> = () => Promise.resolve(ok);
let nextDoctor: () => Promise<RunnerDoctor> = () => Promise.resolve(okDoctor);
const seen: ExecRequest[] = [];

const closeServer = (srv: Server) => new Promise<void>((resolve) => { srv.close(() => { resolve(); }); });
const listen = (srv: Server, path: string) => new Promise<void>((resolve) => { srv.listen(path, resolve); });

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "sandbox-rpc-")));
  socket = join(dir, "runner.sock");
  server = createRpcServer(keys, {
    concurrency,
    exec: (body) => { seen.push(body); return next(); },
    render: () => Promise.resolve({ png: "YWJj" }),
    doctor: () => nextDoctor(),
  });
  await listen(server, socket);
});
afterAll(async () => {
  await closeServer(server);
  await rm(dir, { recursive: true, force: true });
});

const client = (given = keys, maxResponseBytes = 65_536) => rpcClient(`unix:${socket}`, given, 5000, maxResponseBytes);

function raw(targetSocket: string, path: string, body: string, headers: Record<string, string>, method = "POST") {
  return new Promise<{ status: number; text: string; signature: string | undefined }>((resolve, reject) => {
    const req = request({ socketPath: targetSocket, method, path, headers }, (res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => { text += chunk.toString(); });
      res.on("end", () => {
        const given = res.headers[responseSignatureHeader];
        resolve({ status: res.statusCode ?? 0, text, signature: typeof given === "string" ? given : undefined });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

function signedHeaders(body: string, nonce: string, seconds = Math.floor(Date.now() / 1000), key = keys.requestKey) {
  return { [timestampHeader]: String(seconds), [nonceHeader]: nonce, [signatureHeader]: sign(key, seconds, `${nonce}\nPOST\n/v1/exec\n${body}`) };
}

describe("signed runner calls", () => {
  it("runs a signed exec, answers the doctor and the health check, and signs each answer to its own nonce", async () => {
    expect(await client().exec(exec)).toEqual(ok);
    expect(seen.at(-1)).toEqual(exec);
    expect(await client().doctor()).toMatchObject({ isolation: "container", ready: true });
    expect(await client().health()).toBe(true);
    const body = JSON.stringify(exec);
    const answer = await raw(socket, "/v1/exec", body, signedHeaders(body, "synthetic-nonce-answer-01"));
    expect(answer.signature).toBe(signResponse(keys.responseKey, "synthetic-nonce-answer-01", 200, answer.text));
  });

  it("negotiates Internet and online browser isolation extensions without sending new fields to strict old doctor readers", async () => {
    const older = await client().doctor();
    expect(older).toEqual(okDoctor);
    expect(browserOnlineIsolationState(older)).toBe("unknown");
    const internetReport = { ...okDoctor, internetCeiling: "allow-list" as const, commandImage: testImage };
    const fullReport = { ...internetReport, browser: true, browserOnlineIsolation: "gvisor" as const };
    try {
      nextDoctor = () => Promise.resolve(internetReport);
      const fromInternetRunner = await client().doctor();
      expect(fromInternetRunner).toEqual(internetReport);
      expect(browserOnlineIsolationState(fromInternetRunner)).toBe("unknown");
      nextDoctor = () => Promise.resolve(fullReport);
      const askRaw = async (extra: Record<string, string> = {}) => {
        const nonce = randomUUID();
        const seconds = Math.floor(Date.now() / 1000);
        const reply = await raw(socket, "/v1/doctor", "", {
          [timestampHeader]: String(seconds), [nonceHeader]: nonce,
          [signatureHeader]: sign(keys.requestKey, seconds, `${nonce}\nGET\n/v1/doctor\n`),
          ...extra,
        }, "GET");
        expect(reply.status).toBe(200);
        expect(reply.signature).toBe(signResponse(keys.responseKey, nonce, 200, reply.text));
        return JSON.parse(reply.text) as unknown;
      };
      expect(await askRaw()).toEqual({ ...okDoctor, browser: true });
      expect(await askRaw({ [doctorInternetHeader]: "1" })).toEqual({ ...internetReport, browser: true });
      const current = await client().doctor();
      expect(current).toEqual(fullReport);
      expect(browserOnlineIsolationState(current)).toBe("online-isolation");
    } finally { nextDoctor = () => Promise.resolve(okDoctor); }
  });

  it("rejects an oversized or unauthenticated render before inviting the body", async () => {
    const offer = (length: number, headers = {}) => new Promise<number>((resolve, reject) => {
      const req = request({ socketPath: socket, method: "POST", path: "/v1/render",
        headers: { expect: "100-continue", "content-length": length, ...headers } }, (res) => { res.resume(); resolve(res.statusCode ?? 0); });
      req.on("continue", () => { resolve(100); req.destroy(); });
      req.on("error", reject);
      req.flushHeaders();
    });
    expect(await Promise.all([offer(15_000_000), offer(100), offer(100, signedHeaders("", "synthetic-nonce-render-1"))])).toEqual([413, 401, 401]);
    expect(await client().render({ conversation: exec.conversation, page: "YWJj", kind: "html" })).toEqual({ png: "YWJj" });
  });

  const revisions = { runnerRevision: "b".repeat(64), engineRevision: "c".repeat(64) };
  const agent = { internet: "allow-list" as const, allowList: ["docs.example.com", "api.example.com"], files: true, commandLine: true };
  const staged = egressPolicy(agent, revisions)!;
  const conversation = egressPolicy({ ...agent, networkedCommandFiles: "conversation" }, revisions)!;
  const thread = { room: ["agent-1", "room-key"] as const, thread: "thread-key", includeRoom: false };

  it("refuses an online command or a revoke on a runner that gives no internet, and a request that breaks the contract", async () => {
    const online = { ...exec, egress: staged, incarnation: "incarnation-synthetic-a", egressEpoch: 3 };
    const before = seen.length;
    await expect(client().exec(online)).rejects.toMatchObject({ reason: "internet-not-available" });
    await expect(client().revoke({ agentId: "agent-1", incarnation: "incarnation-synthetic-a", egressEpoch: 4 })).rejects.toMatchObject({ reason: "internet-not-available" });
    const policy = (change: object) => ({ ...online, egress: { ...staged, policy: { ...staged.policy, ...change } } });
    for (const bad of [policy({ ports: [25] }), policy({ hosts: ["Docs.Example.com"] }), { ...exec, egress: staged }]) {
      await expect(client().exec(bad)).rejects.toMatchObject({ reason: "runner-failed" });
    }
    expect(seen.length).toBe(before);
  });

  describe("a runner that gives internet", () => {
    const onlineSocket = () => join(dir, "online.sock");
    const revoked: [string, number][] = [];
    const ran: ExecRequest[] = [];
    let onlineServer: Server;
    beforeAll(async () => {
      onlineServer = createRpcServer(keys, {
        concurrency,
        exec: (request) => { ran.push(request); return Promise.resolve(ok); }, render: () => Promise.reject(new Error("unused")), doctor: () => Promise.resolve(okDoctor),
        egress: { incarnation: "incarnation-synthetic-now", revoke: (agentId, epoch) => { revoked.push([agentId, epoch]); return Promise.resolve(2); } },
      });
      await listen(onlineServer, onlineSocket());
    });
    afterAll(async () => { await closeServer(onlineServer); });
    beforeEach(() => { ran.length = 0; revoked.length = 0; });
    const runner = () => rpcClient(`unix:${onlineSocket()}`, keys, 5000);
    const online = { ...exec, egress: conversation, files: thread, incarnation: "incarnation-synthetic-now", egressEpoch: 1 };
    const resigned = (change: Partial<PolicyObject>) => {
      const policy = { ...conversation.policy, ...change };
      return { ...online, egress: { policy, policyDigest: policyDigest(policy) } };
    };
    const filesOff = egressPolicy({ ...agent, files: false, networkedCommandFiles: "conversation" }, revisions)!;

    // Each case is its own test, so a guard that goes missing names the exact request that reached the box.
    const refusals: [string, ExecRequest, RunnerReason][] = [
      ["the thread folder under staged", { ...online, egress: staged }, "runner-failed"],
      ["the thread folder with Files off", { ...online, egress: filesOff }, "runner-failed"],
      ["the room folder under conversation", { ...online, files: { ...thread, includeRoom: true } }, "runner-failed"],
      ["another runner incarnation", { ...online, incarnation: "incarnation-synthetic-old" }, "runner-restarted"],
      ["a policy that is not its digest", { ...online, egress: { ...conversation, policy: { ...conversation.policy, mode: "full" as const } } }, "policy-invalid"],
      ["rehashed hosts out of order", resigned({ hosts: [...conversation.policy.hosts].reverse() }), "policy-invalid"],
      ["a rehashed allow list with no hosts", resigned({ hosts: [] }), "policy-invalid"],
      ["rehashed full internet that lists hosts", resigned({ mode: "full" }), "policy-invalid"],
      ["a rehashed repeated port", resigned({ ports: [443, 443] }), "policy-invalid"],
    ];
    it.each(refusals)("refuses %s before any box starts", async (_name, request, reason) => {
      await expect(runner().exec(request)).rejects.toMatchObject({ reason });
      expect(ran).toEqual([]);
    });

    it("revokes the dispatched epoch through the signed socket even when the command has no files", async () => {
      const request = { ...online, egress: filesOff, files: false as const, egressEpoch: 6 };
      await expect(runner().exec(request)).resolves.toEqual(ok);
      expect(ran).toEqual([request]);
      await expect(runner().revoke({ agentId: request.conversation.agentId, incarnation: request.incarnation, egressEpoch: 7 })).resolves.toBe(2);
      expect(revoked).toEqual([[request.conversation.agentId, 7]]);
    });

    it("runs a canonical conversation command with the thread folder alone, and revokes under its own incarnation", async () => {
      await expect(runner().revoke({ agentId: "agent-1", incarnation: "incarnation-synthetic-old", egressEpoch: 2 })).rejects.toMatchObject({ reason: "runner-restarted" });
      expect(await runner().exec(online)).toEqual(ok);
      expect(ran).toEqual([online]);
      expect(await runner().revoke({ agentId: "agent-1", incarnation: "incarnation-synthetic-now", egressEpoch: 2 })).toBe(2);
      expect(revoked).toEqual([["agent-1", 2]]);
    });
  });

  it("carries every refusal ADR 0081 names across the signed route as itself, never as a failed runner", async () => {
    const reasonSocket = join(dir, "reasons.sock");
    let next: RunnerReason = "policy-stale";
    const reasonServer = createRpcServer(keys, { concurrency, exec: () => Promise.reject(new RunnerError(next)), render: () => Promise.reject(new Error("unused")), doctor: () => Promise.resolve(okDoctor) });
    await listen(reasonServer, reasonSocket);
    try {
      const runner = rpcClient(`unix:${reasonSocket}`, keys, 5000);
      const named = [
        "internet-not-available", "policy-invalid", "policy-stale", "runner-restarted", "egress-busy", "egress-teardown-failed",
        "egress-image-missing", "lease-too-short", "allowance-used",
      ] as const;
      for (const reason of named) {
        next = reason;
        await expect(runner.exec(exec)).rejects.toMatchObject({ reason });
      }
    } finally {
      await closeServer(reasonServer);
    }
  });

  it("refuses the raw secret or the response key as a request key, a replayed nonce, a stale timestamp and an altered body", async () => {
    await expect(client({ requestKey: secret, responseKey: keys.responseKey }).exec(exec)).rejects.toMatchObject({ reason: "auth" });
    await expect(client({ requestKey: keys.responseKey, responseKey: keys.responseKey }).exec(exec)).rejects.toMatchObject({ reason: "auth" });
    const body = JSON.stringify(exec);
    const headers = signedHeaders(body, "synthetic-nonce-replay-01");
    expect((await raw(socket, "/v1/exec", body, headers)).status).toBe(200);
    expect(await raw(socket, "/v1/exec", body, headers)).toEqual({ status: 401, text: JSON.stringify({ error: "auth" }), signature: undefined });
    const stale = signedHeaders(body, "synthetic-nonce-stale-001", Math.floor(Date.now() / 1000) - 3600);
    expect((await raw(socket, "/v1/exec", body, stale)).status).toBe(401);
    expect((await raw(socket, "/v1/exec", `${body} `, signedHeaders(body, "synthetic-nonce-altered-1"))).status).toBe(401);
  });

  it("refuses once the nonce cache is full, blocks skew-edge replay and sweeps expired entries cleanly", async () => {
    const capSocket = join(dir, "cap.sock");
    const capServer = createRpcServer(keys, { concurrency: 1, sessionCap: 2, exec: () => Promise.resolve(ok), render: () => Promise.reject(new Error("unused")), doctor: () => Promise.resolve(okDoctor) }, 3);
    await listen(capServer, capSocket);
    let nowMs = 1_000_000_001;
    let monoMs = 10_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.spyOn(performance, "now").mockImplementation(() => monoMs);
    try {
      const body = JSON.stringify(exec);
      expect(capServer.maxConnections).toBe(6);
      const firstHeaders = signedHeaders(body, "synthetic-nonce-cap-0001", 1_000_300);
      expect((await raw(capSocket, "/v1/exec", body, firstHeaders)).status).toBe(200);
      nowMs += 1000; monoMs += 1000;
      expect((await raw(capSocket, "/v1/exec", body, signedHeaders(body, "synthetic-nonce-cap-0002", 1_000_001))).status).toBe(200);
      nowMs += 1000; monoMs += 1000;
      expect((await raw(capSocket, "/v1/exec", body, signedHeaders(body, "synthetic-nonce-cap-0003", 1_000_002))).status).toBe(200);
      nowMs += 1000; monoMs += 1000;
      expect((await raw(capSocket, "/v1/exec", body, signedHeaders(body, "synthetic-nonce-cap-0004", 1_000_003))).status).toBe(401);
      // 600.5 s after the first accept: still inside verify()'s window for its timestamp, so the replay is refused.
      nowMs = 1_000_600_500; monoMs = 610_500;
      expect((await raw(capSocket, "/v1/exec", body, firstHeaders)).status).toBe(401);
      // Past the first entry's monotonic and wall expiry only: one slot frees while entries 2 and 3 remain.
      nowMs = 1_000_602_500; monoMs = 612_500;
      expect((await raw(capSocket, "/v1/exec", body, signedHeaders(body, "synthetic-nonce-cap-0005", 1_000_602))).status).toBe(200);
      expect((await raw(capSocket, "/v1/exec", body, signedHeaders(body, "synthetic-nonce-cap-0006", 1_000_602))).status).toBe(401);
      nowMs = 1_000_605_000; monoMs = 615_000;
      expect((await raw(capSocket, "/v1/exec", body, signedHeaders(body, "synthetic-nonce-cap-0007", 1_000_605))).status).toBe(200);
    } finally {
      vi.restoreAllMocks();
      await closeServer(capServer);
    }
  });

  it("keeps a nonce past its monotonic expiry while the wall clock steps back into its window", async () => {
    const stepSocket = join(dir, "step.sock");
    const stepServer = createRpcServer(keys, { concurrency, exec: () => Promise.resolve(ok), render: () => Promise.reject(new Error("unused")), doctor: () => Promise.resolve(okDoctor) });
    await listen(stepServer, stepSocket);
    let nowMs = 2_000_000_000;
    let monoMs = 50_000;
    vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    vi.spyOn(performance, "now").mockImplementation(() => monoMs);
    try {
      const body = JSON.stringify(exec);
      const headers = signedHeaders(body, "synthetic-nonce-step-0001", 2_000_000);
      expect((await raw(stepSocket, "/v1/exec", body, headers)).status).toBe(200);
      // 602 s later on the monotonic clock, but the wall clock was set back 600 s: the timestamp verifies again.
      monoMs += 602_500;
      nowMs += 2500;
      expect((await raw(stepSocket, "/v1/exec", body, headers)).status).toBe(401);
      // Advance both clocks past eviction and send a fresh request so the original nonce is evicted.
      nowMs = 2_000_602_500;
      monoMs += 602_500;
      expect((await raw(stepSocket, "/v1/exec", body, signedHeaders(body, "synthetic-nonce-step-0002", 2_000_602))).status).toBe(200);
      // Stepping the wall clock back into the evicted request's window still refuses replay via the evicted wall floor.
      nowMs = 2_000_005_000;
      monoMs += 1000;
      expect((await raw(stepSocket, "/v1/exec", body, headers)).status).toBe(401);
    } finally {
      vi.restoreAllMocks();
      await closeServer(stepServer);
    }
  });
});

describe("answers the client refuses", () => {
  // A status of 0 cuts the answer part way; -1 never answers and runs `heard` instead.
  type Forge = (nonce: string, body: string) => { status: number; body: string; signature?: string };
  let heard = (): void => undefined;
  let forge: Forge = (nonce, body) => ({ status: 200, body, signature: signResponse(keys.responseKey, nonce, 200, body) });
  let lastNonce = "";
  let forger: Server;
  const forgerSocket = () => join(dir, "forger.sock");
  beforeAll(async () => {
    forger = createServer((req, res) => {
      const nonce = String(req.headers[nonceHeader] ?? "");
      const answer = forge(nonce, JSON.stringify(ok));
      lastNonce = nonce;
      if (answer.status === 0) { res.writeHead(200).write(answer.body.slice(0, 5)); res.socket?.destroy(); return; }
      if (answer.status === -1) { heard(); return; }
      res.writeHead(answer.status, answer.signature === undefined ? {} : { [responseSignatureHeader]: answer.signature }).end(answer.body);
    });
    await listen(forger, forgerSocket());
  });
  afterAll(async () => { await closeServer(forger); });
  const forged = () => rpcClient(`unix:${forgerSocket()}`, keys, 5000).exec(exec);

  it("accepts a correctly signed answer and refuses a missing, request-key, tampered, re-statused or cross-nonce one", async () => {
    expect(await forged()).toEqual(ok);
    const previous = lastNonce;
    const cases: Forge[] = [
      (_nonce, body) => ({ status: 200, body }),
      (nonce, body) => ({ status: 200, body, signature: signResponse(keys.requestKey, nonce, 200, body) }),
      (nonce, body) => ({ status: 200, body: body.replace("synthetic", "forged-out"), signature: signResponse(keys.responseKey, nonce, 200, body) }),
      (nonce) => ({ status: 503, body: JSON.stringify({ error: "capacity" }), signature: signResponse(keys.responseKey, nonce, 200, JSON.stringify({ error: "capacity" })) }),
      (_nonce, body) => ({ status: 200, body, signature: signResponse(keys.responseKey, previous, 200, body) }),
    ];
    for (const one of cases) {
      forge = one;
      await expect(forged()).rejects.toEqual(new RunnerError("auth"));
    }
    forge = (nonce) => ({ status: 503, body: JSON.stringify({ error: "capacity" }), signature: signResponse(keys.responseKey, nonce, 503, JSON.stringify({ error: "capacity" })) });
    await expect(forged()).rejects.toEqual(new RunnerError("capacity", true));
  });

  // Regression: a failure made on the engine's side taken as the runner's word would let the engine treat a box that
  // may still run as stopped (Rev 8 res. 1). Only a signed non-200 answer naming a known reason is verified.
  it("marks a failure verified only when the runner signed a known reason", async () => {
    const signed = (status: number, body: string): Forge => (nonce) => ({ status, body, signature: signResponse(keys.responseKey, nonce, status, body) });
    const verifiedOf = async (one: Forge, signal?: AbortSignal) => {
      forge = one;
      const failed: unknown = await rpcClient(`unix:${forgerSocket()}`, keys, 5000, 4096).exec(exec, signal).catch((error: unknown) => error);
      return failed instanceof RunnerError ? [failed.reason, failed.verified] : failed;
    };
    expect(await verifiedOf(signed(500, JSON.stringify({ error: "cleanup-unconfirmed" })))).toEqual(["cleanup-unconfirmed", true]);
    expect(await verifiedOf(() => ({ status: 200, body: "x".repeat(5000) }))).toEqual(["runner-failed", false]);
    expect(await verifiedOf(signed(500, JSON.stringify({ error: "box-melted" })))).toEqual(["runner-failed", false]);
    expect(await verifiedOf(signed(200, JSON.stringify({ exitCode: "zero" })))).toEqual(["runner-failed", false]);
    expect(await verifiedOf(() => ({ status: 0, body: JSON.stringify(ok) }))).toEqual(["transport", false]);
    const abort = new AbortController();
    heard = () => { abort.abort(); };
    expect(await verifiedOf(() => ({ status: -1, body: "" }), abort.signal)).toEqual(["timeout", false]);
  });
});

describe("requests, client targets and concurrency", () => {
  let other: Server;
  let otherSocket = "";
  beforeAll(async () => {
    other = createRpcServer(keys, { concurrency, exec: () => next(), render: () => Promise.reject(new Error("unused")), doctor: () => nextDoctor() });
    otherSocket = join(dir, "other.sock");
    await listen(other, otherSocket);
  });
  afterAll(async () => { await closeServer(other); });
  const otherClient = (maxResponseBytes = 65_536) => rpcClient(`unix:${otherSocket}`, keys, 5000, maxResponseBytes);

  it("refuses malformed requests, malformed JSON and oversize bodies before the driver sees them", async () => {
    expect(await otherClient().exec({ ...exec, files: { room: ["agent-1", "room-1"], thread: "thread-1" } })).toEqual(ok);
    expect(await otherClient().exec({ ...exec, files: { room: ["agent-1", "room-1"], thread: "thread-1", includeRoom: false } })).toEqual(ok);
    const badRequests: unknown[] = [
      { ...exec, command: "" },
      { ...exec, command: "a\0b" },
      { ...exec, files: { room: ["..", "room-1"], thread: "t" } },
      { ...exec, files: { room: ["agent-1", "room-1"], thread: "_room" } },
      { ...exec, files: { room: ["agent-1", "_room"], thread: "thread-1" } },
      { ...exec, files: { room: ["_room", "room-1"], thread: "thread-1" } },
      { ...exec, files: { room: ["agent-1"], thread: "thread-1" } },
      { ...exec, files: { room: ["agent-1", "room-1", "extra"], thread: "thread-1" } },
      { ...exec, files: { room: ["agent-1", "room-1"], thread: "thread-1", includeRoom: "no" } },
      { ...exec, extra: 1 },
    ];
    for (const bad of badRequests) {
      await expect(otherClient().exec(bad as ExecRequest)).rejects.toMatchObject({ reason: "runner-failed" });
    }
    const badJson = "{truncated";
    const answer = await raw(otherSocket, "/v1/exec", badJson, signedHeaders(badJson, "synthetic-nonce-badjson-1"));
    expect(answer.status).toBe(400);
    expect(answer.signature).toBe(signResponse(keys.responseKey, "synthetic-nonce-badjson-1", 400, answer.text));
    expect((await raw(otherSocket, "/v1/exec", "x".repeat(65_537), {})).status).toBe(413);
  });

  it("passes a runner reason through, validates doctor responses and hides raw errors", async () => {
    next = () => Promise.reject(new RunnerError("capacity"));
    await expect(otherClient().exec(exec)).rejects.toEqual(new RunnerError("capacity", true));
    next = () => Promise.reject(new Error("/srv/ws/agent-1/room-1 container 0123abcd: permission denied"));
    const thrown = await otherClient().exec(exec).catch((error: unknown) => error as RunnerError);
    expect(thrown).toMatchObject({ reason: "runner-failed", message: "runner-failed" });
    next = () => Promise.resolve(ok);
    nextDoctor = () => Promise.resolve({ bad: true } as unknown as RunnerDoctor);
    await expect(otherClient().doctor()).rejects.toMatchObject({ reason: "runner-failed" });
    nextDoctor = () => Promise.resolve(okDoctor);
  });

  // Regression: a runner with no run custody (the Docker path) must answer run and settle as its own signed failure,
  // never as a transport error the engine would quarantine on.
  it("answers run and settle as a signed runner-failed where the runner has no run custody", async () => {
    const runId = "0".repeat(32);
    await expect(otherClient().run({ conversation: exec.conversation, files: false, runId })).rejects.toEqual(new RunnerError("runner-failed", true));
    await expect(otherClient().settle(runId)).rejects.toEqual(new RunnerError("runner-failed", true));
  });

  // Regression: a run that failed by accident (a reset in the middle of teardown) was signed `transport`, which the
  // engine reads as every box gone, so it reopened a room a box could still write.
  it("signs a run's unintended failure as cleanup-unconfirmed and passes the driver's own reasons through", async () => {
    let fail = (): Promise<never> => Promise.reject(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }));
    const runner = createRpcServer(keys, { concurrency, exec: () => next(), render: () => Promise.reject(new Error("unused")), doctor: () => nextDoctor(), run: () => fail(), settle: () => Promise.resolve({ state: "stopped", unconfirmed: 0 }) });
    const socket = join(dir, "run.sock");
    await listen(runner, socket);
    try {
      const client = rpcClient(`unix:${socket}`, keys, 5000, 65_536);
      const run = { conversation: exec.conversation, files: false as const, runId: "0".repeat(32) };
      await expect(client.run(run)).rejects.toEqual(new RunnerError("cleanup-unconfirmed", true));
      fail = () => Promise.reject(new RunnerError("timeout"));
      await expect(client.run(run)).rejects.toEqual(new RunnerError("timeout", true));
    } finally {
      await closeServer(runner);
    }
  });

  it("refuses a response larger than the client allows", async () => {
    next = () => Promise.resolve({ ...ok, stdout: "x".repeat(10_000) });
    await expect(otherClient(4096).exec(exec)).rejects.toMatchObject({ reason: "runner-failed" });
    expect((await otherClient(65_536).exec(exec)).stdout).toHaveLength(10_000);
    next = () => Promise.resolve(ok);
  });

  it("refuses non-http or invalid client targets and honors implicit port 80 on http targets", async () => {
    for (const badTarget of ["https://127.0.0.1:8443", "http://user:pass@127.0.0.1:8080", "http://127.0.0.1:8080/path", "http://127.0.0.1:8080?q=1", "http://127.0.0.1:0", "unix:/tmp/../bad.sock"]) {
      expect(() => rpcClient(badTarget, keys, 5000)).toThrow("runner-failed");
    }
    const tcpServer = createRpcServer(keys, { concurrency, exec: () => Promise.resolve(ok), render: () => Promise.reject(new Error("unused")), doctor: () => Promise.resolve(okDoctor) });
    await new Promise<void>((resolve) => { tcpServer.listen(0, "127.0.0.1", resolve); });
    const addr = tcpServer.address();
    const tcpPort = typeof addr === "object" && addr !== null ? addr.port : 0;
    const origConnect = Object.getOwnPropertyDescriptor(Socket.prototype, "connect")?.value as (this: Socket, ...rest: unknown[]) => Socket;
    let dialedPort: number | undefined;
    vi.spyOn(Socket.prototype, "connect").mockImplementation(function (this: Socket, ...args: unknown[]) {
      const first: unknown = args[0];
      const candidate: unknown = Array.isArray(first) ? first[0] : first;
      if (typeof candidate === "object" && candidate !== null && "host" in candidate && "port" in candidate) {
        const opts = candidate as { host?: unknown; port?: unknown };
        if (opts.host === "127.0.0.1" && Number(opts.port) === 80) {
          dialedPort = Number(opts.port);
          opts.port = tcpPort;
        }
      }
      return origConnect.apply(this, args);
    });
    try {
      expect(await rpcClient("http://127.0.0.1", keys, 5000).exec(exec)).toEqual(ok);
      expect(dialedPort).toBe(80);
    } finally {
      vi.restoreAllMocks();
      await closeServer(tcpServer);
    }
  });

  it("rejects the second of two simultaneous signed exec calls for the same conversation with capacity", async () => {
    const docker = new FakeDocker();
    docker.behaviour = { ...docker.behaviour, hang: true };
    const driver = new BoxDriver({ config: testConfig(), image: { ref: testImage, id: testImage, inheritedEnvKeys: [] }, docker });
    const concSocket = join(dir, "conc.sock");
    const concServer = createRpcServer(keys, { concurrency, exec: (body, signal) => driver.exec(body, signal), render: () => Promise.reject(new Error("unused")), doctor: () => Promise.resolve(okDoctor) });
    await listen(concServer, concSocket);
    try {
      const concClient = rpcClient(`unix:${concSocket}`, keys, 5000);
      const settled = await Promise.allSettled([
        concClient.exec({ ...exec, timeoutSeconds: 1 }),
        concClient.exec({ ...exec, timeoutSeconds: 1 }),
      ]);
      expect(settled.filter((item) => item.status === "fulfilled")).toHaveLength(1);
      const rejected = settled.filter((item) => item.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toMatchObject({ reason: "capacity" });
      expect(driver.leases).toBe(0);
    } finally {
      driver.close();
      await closeServer(concServer);
    }
  });

  it("kills and removes the box and frees the lease when the client goes away before its answer", async () => {
    const docker = new FakeDocker();
    docker.behaviour = { ...docker.behaviour, hang: true };
    const driver = new BoxDriver({ config: testConfig(), image: { ref: testImage, id: testImage, inheritedEnvKeys: [] }, docker });
    const goneSocket = join(dir, "gone.sock");
    const goneServer = createRpcServer(keys, { concurrency, exec: (body, signal) => driver.exec(body, signal), render: () => Promise.reject(new Error("unused")), doctor: () => Promise.resolve(okDoctor) });
    await listen(goneServer, goneSocket);
    try {
      const leaving = new AbortController();
      const call = rpcClient(`unix:${goneSocket}`, keys, 60_000).exec({ ...exec, timeoutSeconds: 300 }, leaving.signal);
      await vi.waitFor(() => { expect(docker.calls).toContain("startContainer"); });
      leaving.abort();
      await expect(call).rejects.toMatchObject({ reason: "timeout" });
      await vi.waitFor(() => { expect(driver.leases).toBe(0); });
      expect(docker.calls).toContain("killContainer");
      expect(docker.boxes.size).toBe(0);
    } finally {
      driver.close();
      await closeServer(goneServer);
    }
  });
});

describe("readSecret custody", () => {
  it("refuses open, short or symlinked secret files and registers the secret and both keys with the log scanner", async () => {
    const uniqueSecret = "synthetic-registered-secret-0123456789abcdef";
    const file = join(dir, "secret");
    await writeFile(file, uniqueSecret, { mode: 0o600 });
    const loaded = readSecret(file);
    expect(loaded).toEqual({ requestKey: deriveRequestKey(uniqueSecret), responseKey: deriveResponseKey(uniqueSecret) });
    expect(loaded.requestKey).not.toBe(loaded.responseKey);
    const observed: Record<string, unknown>[] = [];
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const stop = observeLog((fields) => { observed.push(fields); });
    try {
      for (const value of [uniqueSecret, loaded.requestKey, loaded.responseKey]) writeLog({ event: "sandbox-runner-error", reason: value });
      expect(observed.map((fields) => fields["reason"])).toEqual(["withheld", "withheld", "withheld"]);
    } finally {
      stop();
      vi.restoreAllMocks();
    }
    const link = join(dir, "secret-link");
    await symlink(file, link);
    expect(() => readSecret(link)).toThrow("setting-invalid: SANDBOX_RUNNER_SECRET_FILE");
    expect(() => readSecret(link, "TOKEN_AGENT_SANDBOX_SECRET_FILE")).toThrow("setting-invalid: TOKEN_AGENT_SANDBOX_SECRET_FILE");
    await chmod(file, 0o644);
    expect(() => readSecret(file)).toThrow("setting-invalid: SANDBOX_RUNNER_SECRET_FILE");
    await writeFile(file, "short", { mode: 0o600 });
    await chmod(file, 0o600);
    expect(() => readSecret(file)).toThrow("setting-invalid: SANDBOX_RUNNER_SECRET_FILE");
  });
});

describe("listenRunner", () => {
  const fresh = () => createRpcServer(keys, { concurrency, exec: () => Promise.resolve(ok), render: () => Promise.reject(new Error("unused")), doctor: () => Promise.resolve(okDoctor) });

  it("makes a 0600 socket in a private folder and removes a stale socket file left behind", async () => {
    const home = join(dir, "listen-ok");
    await mkdir(home, { mode: 0o700 });
    const tmpSock = join(home, "tmp-stale.sock");
    const staleSock = join(home, "runner.sock");
    const stale = createNetServer();
    await listen(stale as unknown as Server, tmpSock);
    await rename(tmpSock, staleSock);
    await new Promise<void>((resolve) => { stale.close(() => { resolve(); }); });
    expect((await lstat(staleSock)).isSocket()).toBe(true);
    const started = fresh();
    await listenRunner(started, `unix:${staleSock}`);
    try {
      expect((await stat(staleSock)).mode & 0o777).toBe(0o600);
      expect(await rpcClient(`unix:${staleSock}`, keys, 5000).health()).toBe(true);
      // A second runner finds a live listener on the path: it stops instead of taking the socket away.
      await expect(listenRunner(fresh(), `unix:${staleSock}`)).rejects.toThrow("setting-invalid: SANDBOX_RUNNER_LISTEN");
      expect(await rpcClient(`unix:${staleSock}`, keys, 5000).health()).toBe(true);
    } finally {
      await closeServer(started);
    }
  });

  it("refuses a shared, linked or missing folder and a path that is not a socket", async () => {
    const open = join(dir, "listen-open");
    await mkdir(open, { mode: 0o700 });
    await chmod(open, 0o755);
    await expect(listenRunner(fresh(), `unix:${join(open, "runner.sock")}`)).rejects.toThrow("setting-invalid: SANDBOX_RUNNER_LISTEN");
    const real = join(dir, "listen-real");
    await mkdir(real, { mode: 0o700 });
    const linked = join(dir, "listen-link");
    await symlink(real, linked);
    await expect(listenRunner(fresh(), `unix:${join(linked, "runner.sock")}`)).rejects.toThrow("setting-invalid: SANDBOX_RUNNER_LISTEN");
    await expect(listenRunner(fresh(), `unix:${join(dir, "missing", "runner.sock")}`)).rejects.toThrow("setting-invalid: SANDBOX_RUNNER_LISTEN");
    const regularFile = join(real, "not-a-socket");
    await writeFile(regularFile, "keep");
    await expect(listenRunner(fresh(), `unix:${regularFile}`)).rejects.toThrow("setting-invalid: SANDBOX_RUNNER_LISTEN");
    expect((await lstat(regularFile)).isFile()).toBe(true);
  });
});
