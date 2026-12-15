import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fingerprintCheck } from "./fingerprint.ts";
import type { Json } from "./k8s-http.ts";
import { arbitrate } from "./k8s-runs.ts";
import { assertHardenedK8s, boxWrapper, buildJob, type K8sBoxInput, userPaths, wrapperWords } from "./k8s-spec.ts";
import type { IsolationLevel } from "./protocol.ts";
import { testConfig } from "./test/fake-docker.ts";

// The one Job shape, the box wrapper run for real by the host's /bin/sh, and which Pod's result counts. Synthetic.

const config = testConfig();
const runId = "0123456789abcdef0123456789abcdef";
const input = (overrides: Partial<K8sBoxInput> = {}): K8sBoxInput => ({
  runId, image: "registry.invalid/box@sha256:" + "a".repeat(64), isolation: "gvisor", runtimeClass: "gvisor", owner: "runner-synthetic",
  instance: "0123456789abcdef01234567", conversation: "c".repeat(64), limits: config.limits, maxOutputBytes: 1024, fileBytes: 4096,
  pvc: "files", serviceAccount: "box", engine: { key: "app", value: "engine" }, files: { thread: "a/r/t", room: "a/r/_room" }, ...overrides,
});
const pod = (job: Json): Json => (((job["spec"] as Json)["template"] as Json)["spec"] as Json);
const box = (job: Json): Json => ((pod(job)["containers"] as Json[])[0] ?? {});

describe("assertHardenedK8s", () => {
  it("accepts the built Job for a user run and a probe at each level, and refuses each loosened field", () => {
    for (const isolation of ["container", "gvisor"] as IsolationLevel[]) {
      const runtimeClass = isolation === "gvisor" ? "gvisor" : undefined;
      const user = buildJob(input({ isolation, runtimeClass }));
      expect(() => { assertHardenedK8s(user, runId, isolation); }).not.toThrow();
      expect((user["metadata"] as Json)["name"]).toBe(`box-${runId}`);
      expect(() => { assertHardenedK8s(buildJob(input({ isolation, runtimeClass, files: undefined, probeArgs: ["10.0.0.10", "10.0.0.1:443", "192.0.2.1:443"] })), runId, isolation); }).not.toThrow();
      expect(() => { assertHardenedK8s(buildJob(input({ isolation, runtimeClass, files: { thread: "a/r/t" } })), runId, isolation); }).not.toThrow();
      expect(() => { assertHardenedK8s(buildJob(input({ isolation, runtimeClass, files: {} })), runId, isolation); }).not.toThrow();
    }
    const loosened: [string, (job: Json) => void][] = [
      ["parallelism", (job) => { (job["spec"] as Json)["parallelism"] = 2; }],
      ["completions", (job) => { (job["spec"] as Json)["completions"] = 2; }],
      ["backoffLimit", (job) => { (job["spec"] as Json)["backoffLimit"] = 1; }],
      ["podFailurePolicy", (job) => { (job["spec"] as Json)["podFailurePolicy"] = { rules: [] }; }],
      ["podReplacementPolicy", (job) => { (job["spec"] as Json)["podReplacementPolicy"] = "TerminatingOrFailed"; }],
      ["restartPolicy", (job) => { pod(job)["restartPolicy"] = "OnFailure"; }],
      ["a fifth label", (job) => { ((job["metadata"] as Json)["labels"] as Json)["extra"] = "x"; }],
      ["hostname", (job) => { pod(job)["hostname"] = "other"; }],
      ["grace", (job) => { pod(job)["terminationGracePeriodSeconds"] = 30; }],
      ["the wrapper's bytes", (job) => { const command = box(job)["command"] as string[]; command[2] = `${command[2] ?? ""} `; }],
      ["the user arg set", (job) => { (box(job)["command"] as string[])[9] = "/run/box/other.sh"; }],
      ["no claim container", (job) => { delete pod(job)["initContainers"]; }],
      ["a workingDir", (job) => { box(job)["workingDir"] = "/tmp"; }],
      ["the run folder mounted whole", (job) => { (box(job)["volumeMounts"] as Json[]).push({ name: "workspace", mountPath: "/run/x", subPath: `files/_runs/${"f".repeat(32)}/out` }); }],
      ["another job name", (job) => { (job["metadata"] as Json)["name"] = "box-other"; }],
      ["an unexpected Pod key", (job) => { pod(job)["priorityClassName"] = "high"; }],
      ["a node selector", (job) => { pod(job)["nodeSelector"] = { "kubernetes.io/hostname": "node-b" }; }],
      ["a mounted token", (job) => { pod(job)["automountServiceAccountToken"] = true; }],
      ["no ServiceAccount", (job) => { delete pod(job)["serviceAccountName"]; }],
      ["another resolver", (job) => { pod(job)["dnsConfig"] = { nameservers: ["10.0.0.10"] }; }],
      ["a second scheduling rule", (job) => { ((pod(job)["affinity"] as Json)["podAntiAffinity"]) = {}; }],
      ["a Secret volume", (job) => { (pod(job)["volumes"] as Json[]).push({ name: "s", secret: { secretName: "x" } }); }],
      ["a hostPath in place of /tmp", (job) => { (pod(job)["volumes"] as Json[])[0] = { name: "tmp", hostPath: { path: "/" } }; }],
      ["another mount of the volume", (job) => { (box(job)["volumeMounts"] as Json[]).push({ name: "workspace", mountPath: "/data", subPath: "files" }); }],
      ["the whole volume as the thread", (job) => { (box(job)["volumeMounts"] as Json[]).splice(3, 1, { name: "workspace", mountPath: "/workspace", subPath: "files/../" }); }],
      ["a writable room", (job) => { (box(job)["volumeMounts"] as Json[]).splice(4, 1, { name: "workspace", mountPath: "/workspace/_room", subPath: "files/a/r/_room" }); }],
    ];
    for (const [name, loosen] of loosened) {
      const job = buildJob(input());
      loosen(job);
      expect(() => { assertHardenedK8s(job, runId, "gvisor"); }, name).toThrow(expect.objectContaining({ reason: "runner-failed" }));
    }
  });
});

// The wrapper exactly as the Job carries it, run by this host's /bin/sh with its three fixed paths moved into a
// temporary folder and the runtime check (fingerprint.ts, covered on k3s) answered true.
describe("the box wrapper, run for real", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  /** `script` undefined: no script file at all. */
  const run = (script: string | undefined, cap: number, outPath?: string) => {
    const dir = mkdtempSync(join(tmpdir(), "k8s-wrapper-"));
    dirs.push(dir);
    const log = join(dir, "termination-log");
    writeFileSync(log, "");
    if (script !== undefined) writeFileSync(join(dir, "cmd.sh"), script);
    const shell = boxWrapper("container").replace(fingerprintCheck("container"), "true").replaceAll("/dev/termination-log", log).replaceAll("/tmp/.box_", join(dir, ".box_"));
    const args = ["64", "8192", String(cap + 1), String(Math.ceil((cap + 1) / 512) + 1), "", join(dir, "cmd.sh"), outPath ?? join(dir, "stdout"), join(dir, "stderr")];
    const result = spawnSync("/bin/sh", ["-c", shell, "--", ...args], { timeout: 20_000 });
    return { exit: result.status, message: readFileSync(log, "utf8"), stdout: () => readFileSync(join(dir, "stdout"), "utf8"), dir };
  };

  it("cuts loud output at the cap plus one byte, exits as the command did, and sets hard limits", () => {
    const loud = run("ulimit -H -n; head -c 5000 /dev/zero | tr '\\0' a; exit 0\n", 100);
    expect([loud.exit, loud.message, loud.stdout().length, statSync(join(loud.dir, "stdout")).size]).toEqual([0, wrapperWords.ok, 101, 101]);
    expect(loud.stdout().startsWith("64\n")).toBe(true);
    expect(run("exit 7\n", 100)).toMatchObject({ exit: 7, message: wrapperWords.ok });
  });

  // Regression: a capture that could not write was reported as complete, so cut output passed for the whole of it.
  it("reports capture-incomplete when the output cannot be written, keeping the command's own exit", () => {
    expect(run("echo printed; exit 0\n", 100, "/dev/full")).toMatchObject({ exit: 0, message: wrapperWords.incomplete });
  });

  it("stops before the command with its exact word when the script is missing", () => {
    expect(userPaths[0]).toBe("/run/box/cmd.sh");
    expect(run(undefined, 100)).toMatchObject({ exit: 123, message: wrapperWords.missing });
  });
});

// Regression: under a umask that clears the owner's write bit the claim made a 0400 `started`, which the engine's
// fence reads as its own, so a run a box had started was retired as never started (Rev 9 res. 3).
describe("the claim init container's script, run for real", () => {
  it("makes started 0600 under any umask, and a second claim exits 121", () => {
    const dir = mkdtempSync(join(tmpdir(), "k8s-claim-"));
    try {
      const script = join(dir, "claim.mjs");
      writeFileSync(script, readFileSync(join(import.meta.dirname, "..", "..", "deploy", "engine", "box-claim.mjs"), "utf8").replaceAll("/run/claim/", `${dir}/`));
      const claim = () => spawnSync("/bin/sh", ["-c", `umask 0277; exec "${process.execPath}" "${script}"`]).status;
      expect([claim(), statSync(join(dir, "started")).mode & 0o777, claim()]).toEqual([0, 0o600, 121]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("arbitrate", () => {
  const claim = (exitCode: number) => ({ name: "claim", state: { terminated: { exitCode } } });
  const boxDone = (exitCode: number, message: string) => ({ name: "box", state: { terminated: { exitCode, message } } });
  const p = (init: Json[], containers: Json[]): Json => ({ metadata: { name: "p", uid: "u" }, status: { phase: "Failed", initContainerStatuses: init, containerStatuses: containers } });

  it("reads the claim's codes from the claim container only and the box's words exactly", () => {
    const rows: [string, Json[], ReturnType<typeof arbitrate>["kind"], Partial<Record<string, unknown>>?][] = [
      ["winner", [p([claim(0)], [boxDone(3, wrapperWords.ok)])], "result", { exitCode: 3, outputIncomplete: false }],
      ["winner and a 121 duplicate", [p([claim(0)], [boxDone(0, wrapperWords.ok)]), p([claim(121)], [])], "result", { exitCode: 0 }],
      ["no winner, a 121", [p([claim(121)], [])], "failed"],
      ["claim 122 with no box status: did not run", [p([claim(122)], [])], "failed"],
      ["box 122 with claim 0: the command's own exit", [p([claim(0)], [boxDone(122, wrapperWords.ok)])], "result", { exitCode: 122 }],
      ["winner without a terminated box", [p([claim(0)], [{ name: "box", state: { running: {} } }])], "failed"],
      ["two winners", [p([claim(0)], [boxDone(0, wrapperWords.ok)]), p([claim(0)], [boxDone(0, wrapperWords.ok)])], "failed"],
      ["123 with the exact word: did not run", [p([claim(0)], [boxDone(123, wrapperWords.missing)])], "failed"],
      ["123 with another word: the command's own", [p([claim(0)], [boxDone(123, wrapperWords.ok)])], "result", { exitCode: 123 }],
      ["119 with its word", [p([claim(0)], [boxDone(119, wrapperWords.mismatch)])], "isolation"],
      ["120 with its word", [p([claim(0)], [boxDone(120, wrapperWords.setup)])], "isolation"],
      ["capture-incomplete", [p([claim(0)], [boxDone(0, wrapperWords.incomplete)])], "result", { exitCode: 0, outputIncomplete: true }],
      ["an empty message", [p([claim(0)], [boxDone(5, "")])], "result", { exitCode: 5, outputIncomplete: true }],
      ["any other text", [p([claim(0)], [boxDone(5, "capture-ok ")])], "result", { exitCode: 5, outputIncomplete: true }],
    ];
    for (const [name, pods, kind, fields] of rows) expect(arbitrate(pods, true), name).toMatchObject({ kind, ...fields });
  });
});
