import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { boxEnvKeys, egressEntrypoint } from "../../service/sandbox-runner/docker-spec.ts";
import { probeAgrees } from "../../service/sandbox-runner/k8s-checks.ts";
import { wrapperWords } from "../../service/sandbox-runner/k8s-spec.ts";

// The sandbox image recipes (deploy/engine/box.Dockerfile and deploy/engine/egress.Dockerfile). A VOLUME would give
// a container a writable folder outside its read-only root and outside the workspace quota, and the runner refuses such
// an image at start; this check stops it before a build. Every FROM stays pinned by digest, Node matches the service
// image's digest, and each build context passes only its own sources so an operator's .env never reaches a build.

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const instructions = (text: string) => text.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
const SMOKESCREEN_PIN = "ghcr.io/stripe/smokescreen:v1.0.1@sha256:e62052a184ce5ef97c32b00a32583fc5376d4ca5d9ec941cf9a4566eef0556e8";
const SMOKESCREEN_COMMIT = "b464c02dc079a541730affa3912dc1252618478f";

describe("deploy/engine/box.Dockerfile", () => {
  const box = instructions(read("deploy/engine/box.Dockerfile"));

  it("declares no volume and keeps the service image's base digest", () => {
    expect(box.filter((line) => /^volume\b/i.test(line))).toEqual([]);
    const from = box.filter((line) => /^from\b/i.test(line));
    expect(from).toEqual(instructions(read("Dockerfile")).filter((line) => /^from\b/i.test(line)));
    expect(from[0]).toMatch(/@sha256:[0-9a-f]{64}$/);
  });

  it("bakes the probe and claim scripts read-only and builds from those two files alone", () => {
    expect(box.filter((line) => /^(copy|add)\b/i.test(line))).toEqual([
      "COPY --chmod=0555 box-probe.sh /usr/local/lib/agent-core/probe.sh",
      "COPY --chmod=0555 box-claim.mjs /usr/local/lib/agent-core/claim.mjs",
    ]);
    expect(box.at(-2)).toBe("USER 1000:1000");
    expect(instructions(read("deploy/engine/box.Dockerfile.dockerignore"))).toEqual(["*", "!box-probe.sh", "!box-claim.mjs"]);
  });

  it("probes the API server at the address and port the Kubernetes runner passes (k8s-driver.ts)", async () => {
    const server = createServer().listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const probe = (api: string) => {
      const run = spawnSync("sh", [new URL("../../deploy/engine/box-probe.sh", import.meta.url).pathname, "", api, ""], { encoding: "utf8" });
      return (JSON.parse(run.stdout) as { egress: Record<string, string> }).egress["apiTcp"];
    };
    try {
      expect(probe(`127.0.0.1:${String(port)}`)).toBe("open");
    } finally {
      server.close();
    }
    await once(server, "close");
    expect(probe(`127.0.0.1:${String(port)}`)).toBe("closed");
    expect(probe("api.invalid:443")).toBe("skipped");
  });

  it("gives the runner a probe it accepts only when the DNS address is set, so the package must render one", () => {
    const limits = { nanoCpus: 1e9, memoryBytes: 256 << 20, pids: 64, nofile: 256, fileBytes: 256 << 20, tmpfsBytes: 64 << 20, tmpfsInodes: 1000 };
    // The probe's real reach results, here with closed loopback targets; the facts a box itself would show are filled in.
    const message = (dns: string) => {
      const run = spawnSync("sh", [new URL("../../deploy/engine/box-probe.sh", import.meta.url).pathname, dns, "127.0.0.1:1", "127.0.0.1:1"], { encoding: "utf8" });
      const fact = JSON.parse(run.stdout) as Record<string, unknown>;
      const box = {
        ...fact, uid: 1000, gid: 1000, hostname: "box", env: [...boxEnvKeys].sort(), procVersion: "Linux version 4.19.0-gvisor #1 SMP Sun Jan 10 15:06:54 PST 2016",
        ulimit: { core: "0", nofile: String(limits.nofile), fsize: String(Math.floor(limits.fileBytes / 512)) },
      };
      return `${JSON.stringify(box)}\n${wrapperWords.ok}`;
    };
    expect(probeAgrees(message("127.0.0.1"), "gvisor", limits)).toBe(true);
    expect(probeAgrees(message(""), "gvisor", limits)).toBe(false);
  });
});

describe("deploy/engine/egress.Dockerfile", () => {
  const egress = instructions(read("deploy/engine/egress.Dockerfile"));
  const serviceNodeFrom = instructions(read("Dockerfile")).find((line) => /^from\b/i.test(line)) ?? "";

  it("declares no volume, pins every stage by digest, and matches Smokescreen and Node pins", () => {
    expect(egress.filter((line) => /^volume\b/i.test(line))).toEqual([]);
    const froms = egress.filter((line) => /^from\b/i.test(line));
    expect(froms).toHaveLength(3);
    for (const from of froms) expect(from).toMatch(/@sha256:[0-9a-f]{64}(?:\s+AS\s+[a-z0-9_-]+)?$/i);
    expect(froms[0]).toBe(`FROM ${SMOKESCREEN_PIN} AS smokescreen`);
    expect(froms[1]).toBe(`${serviceNodeFrom} AS node`);
    expect(egress.filter((line) => /^add\b/i.test(line))).toEqual([
      `ADD --checksum=sha256:87f4c6e8082dfe39d705be46f91dd329cfca135cbabff1ebdd278e934b9964ea https://raw.githubusercontent.com/stripe/smokescreen/${SMOKESCREEN_COMMIT}/LICENSE.txt /usr/share/doc/smokescreen/LICENSE.txt`,
    ]);
  });

  it("checks the exact image and source commit with gh and propagates a failed check", () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-pin-"));
    const calls = join(dir, "calls");
    const file = join(dir, "egress.Dockerfile");
    const script = join(import.meta.dirname, "../images/verify-egress-pin.ts");
    const recipe = read("deploy/engine/egress.Dockerfile");
    const digest = SMOKESCREEN_PIN.slice(SMOKESCREEN_PIN.indexOf("@") + 1);
    const verify = (source: string, exit = 0) => {
      writeFileSync(file, source);
      writeFileSync(calls, "");
      const result = spawnSync(process.execPath, [script, file], {
        env: { PATH: dir, CALLS: calls, RESULT: String(exit) }, encoding: "utf8",
      });
      return { status: result.status, args: readFileSync(calls, "utf8").trim() };
    };
    try {
      writeFileSync(join(dir, "gh"), '#!/bin/sh\nprintf "%s\\n" "$@" > "$CALLS"\nexit "$RESULT"\n', { mode: 0o700 });
      const args = [
        "attestation", "verify", "oci://ghcr.io/stripe/smokescreen@" + digest,
        "--repo", "stripe/smokescreen", "--signer-repo", "stripe/smokescreen",
        "--source-digest", SMOKESCREEN_COMMIT, "--deny-self-hosted-runners",
      ].join("\n");
      expect(verify(recipe)).toEqual({ status: 0, args });
      expect(verify(recipe, 2)).toEqual({ status: 1, args });
      const next = (source: string) => source.replace(digest, "sha256:" + "a".repeat(64)).replace(SMOKESCREEN_COMMIT, "b".repeat(40));
      expect(verify(next(recipe))).toEqual({ status: 0, args: next(args) });
      for (const bad of [recipe.replace("/stripe/", "/other/"), recipe.replace(SMOKESCREEN_COMMIT, "main"), recipe + recipe]) {
        expect(verify(bad)).toEqual({ status: 1, args: "" });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs as non-root with the runner's egress entrypoint and narrows its build context", () => {
    expect(egress).toContain("USER 65532:65532");
    expect(egress).toContain("ENV NODE_OPTIONS=--no-warnings");
    const entrypointLine = egress.at(-1) ?? "";
    expect(entrypointLine.startsWith("ENTRYPOINT ")).toBe(true);
    expect(JSON.parse(entrypointLine.slice("ENTRYPOINT ".length)) as unknown).toEqual([...egressEntrypoint]);
    expect(instructions(read("deploy/engine/egress.Dockerfile.dockerignore"))).toEqual([
      "**",
      "!service/workspace/egress-policy.ts",
      "!service/sandbox-egress/argument.ts",
      "!service/sandbox-egress/gate.ts",
      "!service/sandbox-egress/main.ts",
    ]);
  });
});
