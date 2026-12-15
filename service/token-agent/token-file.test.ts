import { chmodSync, chownSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { tokenFiles } from "./token-file.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "token-files-"));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
};

it("sweeps crash temp files, keeps token and ack names, and refuses a token another user owns or the group can read", async () => {
  const dir = scratch();
  writeFileSync(join(dir, ".crash-left.tmp"), "nope", { mode: 0o600 });
  writeFileSync(join(dir, "keep.token"), "synthetic-token-0123456789\n", { mode: 0o600 });
  writeFileSync(join(dir, "keep.ack"), "claim-1\n", { mode: 0o600 });
  const files = tokenFiles(dir);
  expect(readdirSync(dir).sort()).toEqual(["keep.ack", "keep.token"]);
  await files.writeAck("seat", "claim-2");
  expect(await files.readAck("seat")).toBe("claim-2");
  await files.removeAck("seat");
  expect(await files.readAck("seat")).toBeUndefined();
  expect(readdirSync(dir).sort()).toEqual(["keep.ack", "keep.token"]);
  chmodSync(files.file("keep"), 0o640);
  await expect(files.read("keep")).rejects.toThrow("token-file-unsafe");
  if (process.getuid?.() === 0) {
    const owned = scratch();
    const other = tokenFiles(owned);
    await other.write("seat", "synthetic-token-0123456789");
    chownSync(other.file("seat"), 1, 1);
    await expect(other.read("seat")).rejects.toThrow("token-file-unsafe");
  }
});
