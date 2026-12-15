import type * as FileSystem from "node:fs";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { classifyError } from "../failures.ts";
import { maxSecretBytes } from "../secrets/registered.ts";
import { reveal } from "../secrets/reveal.ts";
import { routeKeyFile } from "../token-agent/route-health.ts";
import { readAdminReference } from "./admin-secret.ts";
import { readModelKeyFile } from "./model-key-file.ts";
import { sealedFile } from "./rocketchat-token.ts";

// Which secret files the engine's one reader takes (R3, Kubernetes Option A, Kubernetes P1): owner-only files, and the one
// shape kubelet delivers a Secret item in as a pod with an fsGroup, root:<the engine's effective group> 0440; nothing
// else, for a model route's key or a token engine secret, at start or on a later refresh, and never more than the
// secret scanner holds. A test cannot create a root-owned file, so the descriptor's owner and group are set here on
// the real stat of a real file with its real mode; the files, links and sizes are real. Every value is synthetic.

const owner = vi.hoisted(() => ({ uid: undefined as number | undefined, gid: undefined as number | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof FileSystem>();
  return {
    ...real,
    fstatSync: (fd: number) => {
      const stat = real.fstatSync(fd);
      if (owner.uid !== undefined) stat.uid = owner.uid;
      if (owner.gid !== undefined) stat.gid = owner.gid;
      return stat;
    },
  };
});

const dir = mkdtempSync(join(tmpdir(), "sealed-file-"));
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });
afterEach(() => { owner.uid = undefined; owner.gid = undefined; });

const key = "synthetic-groq-route-value-0001";
const egid = (): number => process.getegid?.() ?? -1;
let stamps = 0;

/** Writes the item into a new ..<stamp> folder of `root` and points ..data at it in one rename, as kubelet's AtomicWriter does. */
function publish(root: string, value: string, mode: number): void {
  const stamp = `..2026_12_04_00_00_00.${String(++stamps).padStart(9, "0")}`;
  mkdirSync(join(root, stamp, "model-keys"), { recursive: true });
  writeFileSync(join(root, stamp, "model-keys", "groq_api_key"), value);
  chmodSync(join(root, stamp, "model-keys", "groq_api_key"), mode);
  symlinkSync(stamp, join(root, "..data_tmp"));
  renameSync(join(root, "..data_tmp"), join(root, "..data"));
}

/** A secret root laid out as kubelet projects one: model-keys -> ..data/model-keys, ..data -> ..<stamp>. */
function projected(value: string, mode: number): string {
  const root = mkdtempSync(join(dir, "run-secrets-"));
  publish(root, value, mode);
  symlinkSync(join("..data", "model-keys"), join(root, "model-keys"));
  return join(root, "model-keys", "groq_api_key");
}

const kubelet = (): void => { owner.uid = 0; owner.gid = egid(); };

/** Each consumer of the reader, with its own fixed codes for a refused owner, mode or place, a missing file and a short value. */
const readers = [
  { consumer: "a model route's key", read: (path: string) => reveal(readModelKeyFile(path).credential), open: "model-key-file-open", outside: "model-key-file-outside", missing: "model-key-file-missing", short: "model-key-file-unusable" },
  { consumer: "a token engine secret", read: (path: string) => reveal(sealedFile(path, "token-agent:sealed-file")), open: "token-agent-secret-file-open", outside: "token-agent-secret-file-open", missing: "token-agent-secret-file-missing", short: "token-agent-secret-file-short" },
];

const refusal = (read: (path: string) => string, path: string): string => {
  try { read(path); } catch (error) { return (error as Error).message; }
  return "read";
};

describe.each(readers)("$consumer's file owner, mode and place", ({ read, open, outside, missing, short }) => {
  it("reads an owner-only file whoever owns it, and kubelet's root:<own group> 0440 projection", () => {
    owner.uid = 4242;
    expect(read(projected(key, 0o400))).toBe(key);
    expect(read(projected(key, 0o600))).toBe(key);
    kubelet();
    expect(read(projected(key, 0o440))).toBe(key);
  });

  it("refuses group read with another owner or group, group write, any bit for others, and group execute", () => {
    owner.uid = 4242;
    owner.gid = egid();
    expect(refusal(read, projected(key, 0o440))).toBe(open);
    owner.uid = 0;
    owner.gid = egid() + 1;
    expect(refusal(read, projected(key, 0o440))).toBe(open);
    kubelet();
    expect(refusal(read, projected(key, 0o660))).toBe(open);
    expect(refusal(read, projected(key, 0o444))).toBe(open);
    expect(refusal(read, projected(key, 0o404))).toBe(open);
    expect(refusal(read, projected(key, 0o450))).toBe(open);
  });

  it("refuses a link out of the secret root, even to a file of kubelet's shape", () => {
    kubelet();
    const outsideDir = mkdtempSync(join(dir, "outside-"));
    writeFileSync(join(outsideDir, "groq_api_key"), key);
    chmodSync(join(outsideDir, "groq_api_key"), 0o440);
    const root = mkdtempSync(join(dir, "escape-"));
    symlinkSync(join(outsideDir, "groq_api_key"), join(root, "groq_api_key"));
    expect(refusal(read, join(root, "groq_api_key"))).toBe(outside);
  });

  it("names a missing file and a value under 16 characters by their own codes", () => {
    kubelet();
    expect(refusal(read, join(dirname(projected(key, 0o440)), "absent_key"))).toBe(missing);
    expect(refusal(read, projected("synthetic-short", 0o440))).toBe(short);
  });
});

describe("a refused token engine secret in the startup log", () => {
  it("is named by fixed codes for the refusal and the reader's reason, never by its path or value", () => {
    kubelet();
    const logged = (path: string) => {
      try { sealedFile(path, "token-agent:sealed-file"); } catch (error) { return classifyError(error).log; }
      return {};
    };
    const path = projected(key, 0o444);
    expect(logged(path)).toEqual({ errorClass: "Error", errorCode: "TOKEN_AGENT_SECRET_FILE_OPEN", causeClass: "SealedFileError", causeCode: "SEALED_FILE_OPEN" });
    expect(logged(join(dirname(path), "absent_key"))).toEqual({ errorClass: "Error", errorCode: "TOKEN_AGENT_SECRET_FILE_MISSING", causeClass: "SealedFileError", causeCode: "SEALED_FILE_MISSING" });
  });
});

describe("an admin credential's file: host reference (ADR 0079)", () => {
  it("reads kubelet's flat ..data projection at root:<own group> 0440, and refuses more than 4096 bytes or a world-readable file", () => {
    kubelet();
    const read = (value: string, mode: number): string => {
      const root = mkdtempSync(join(dir, "run-secrets-"));
      const stamp = `..2026_12_09_00_00_00.${String(++stamps).padStart(9, "0")}`;
      mkdirSync(join(root, stamp));
      writeFileSync(join(root, stamp, "connector_token"), value);
      chmodSync(join(root, stamp, "connector_token"), mode);
      symlinkSync(stamp, join(root, "..data"));
      symlinkSync(join("..data", "connector_token"), join(root, "connector_token"));
      try { return reveal(readAdminReference("file:connector_token", { dir: root })); } catch (error) { return (error as Error).message; }
    };
    expect(read(key, 0o440)).toBe(key);
    expect(read("k".repeat(4097), 0o440)).toBe("connector-secret-too-large");
    expect(read(key, 0o644)).toBe("connector-secret-open");
  });
});

describe("the model key file's size and rotation", () => {
  const read = (path: string): string => reveal(readModelKeyFile(path).credential);

  it("reads a key up to the scanner's 4096 bytes and refuses a larger file", () => {
    expect(maxSecretBytes).toBe(4096);
    kubelet();
    expect(read(projected("k".repeat(4096), 0o440))).toHaveLength(4096);
    expect(refusal(read, projected("k".repeat(4097), 0o440))).toBe("model-key-file-too-large");
  });

  it("applies the same rule when kubelet rotates the key: a refused shape leaves the key in use until a good one comes", () => {
    kubelet();
    const path = projected(key, 0o440);
    const root = dirname(dirname(path));
    const first = readModelKeyFile(path);
    const file = routeKeyFile("groq/openai/gpt-oss-120b", path, first.credential, first.stamp);
    try {
      // A rotation published with a bit for others: refused with the same fixed code the start uses.
      publish(root, "synthetic-groq-route-value-0002", 0o444);
      expect(() => { file.refresh(); }).toThrow("model-key-file-open");
      publish(root, "synthetic-groq-route-value-0003", 0o440);
      expect(() => { file.refresh(); }).not.toThrow();
      expect(read(path)).toBe("synthetic-groq-route-value-0003");
    } finally { file.release(); }
  });
});
