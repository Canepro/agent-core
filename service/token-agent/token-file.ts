import { randomUUID } from "node:crypto";
import { constants as fs, lstatSync, readdirSync, rmSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { agentIdPattern } from "../agent-id.ts";
import { registerDerived } from "../secrets/registered.ts";

// The files the page's handed-over bot tokens rest in (token-claim.ts, Option
// B-plus, thrown away with it): one 0600 `<seatId>.token` per seat, in a real
// 0700 directory of this process's user, never a link. A token is written
// durably (exclusive no-follow create, fsync, rename, fsync of the directory)
// and read back on its own no-follow descriptor, registered with the log
// scanner before it is returned. Every seat id reaching here matched
// agentIdPattern. A relative directory is named by its absolute path (resolve
// follows no link, so lstat still refuses one), because main loads each file
// through the sealed-file reader, which takes absolute paths only.

const MAX_TOKEN_BYTES = 16 * 1024;

/** A refusal with a fixed code; any other failure carries the file system's own code. */
export class Refused extends Error {}

export function tokenFiles(configured: string) {
  const dir = resolve(configured);
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) throw new Error("token-agent-claims-dir-unsafe");
  const file = (seatId: string): string => join(dir, `${seatId}.token`);
  const ackFile = (seatId: string): string => join(dir, `${seatId}.ack`);
  // A crash between the temp write and the rename leaves `.seat.uuid.tmp`. Those are not tokens and not ack sidecars.
  for (const name of readdirSync(dir)) if (/^\..+\.tmp$/.test(name)) rmSync(join(dir, name), { force: true });
  // The seats with a token on disk at start, each named exactly as `file` names it: what a restart must still clean up.
  const kept = readdirSync(dir).flatMap((name) => name.endsWith(".token") && agentIdPattern.test(name.slice(0, -6)) ? [name.slice(0, -6)] : []);
  const syncDir = async (): Promise<void> => { const handle = await open(dir, "r"); try { await handle.sync(); } finally { await handle.close(); } };
  const writeFile = async (path: string, text: string): Promise<void> => {
    const temp = join(dir, `.${randomUUID()}.tmp`);
    try {
      const handle = await open(temp, fs.O_WRONLY | fs.O_CREAT | fs.O_EXCL | fs.O_NOFOLLOW, 0o600);
      try { await handle.writeFile(text, "utf8"); await handle.sync(); } finally { await handle.close(); }
      await rename(temp, path);
      await syncDir();
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  };
  /** The kept token, read on its own descriptor without following a link, and registered before it is returned. */
  const read = async (seatId: string): Promise<string> => {
    const handle = await open(file(seatId), fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
    try {
      const kept = await handle.stat();
      const uid = process.getuid?.();
      if (!kept.isFile() || (uid !== undefined && kept.uid !== uid) || (kept.mode & 0o077) !== 0 || kept.size > MAX_TOKEN_BYTES) throw new Refused("token-file-unsafe");
      const token = (await handle.readFile("utf8")).trim();
      registerDerived(`token-agent:${seatId}`, token);
      return token;
    } finally { await handle.close(); }
  };
  return {
    file,
    kept,
    read,
    /** Writes the token durably, then reads it back as it rests; throws with the step's error code. */
    async write(seatId: string, token: string): Promise<void> {
      await writeFile(file(seatId), `${token}\n`);
      if (await read(seatId) !== token) throw new Refused("token-file-mismatch");
    },
    /** The claim still to acknowledge, beside the token. Only the claim id is stored. */
    async writeAck(seatId: string, claimId: string): Promise<void> { await writeFile(ackFile(seatId), `${claimId}\n`); },
    async readAck(seatId: string): Promise<string | undefined> {
      try {
        const handle = await open(ackFile(seatId), fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
        try {
          const kept = await handle.stat();
          const uid = process.getuid?.();
          if (!kept.isFile() || (uid !== undefined && kept.uid !== uid) || (kept.mode & 0o077) !== 0 || kept.size > 256) return undefined;
          const claimId = (await handle.readFile("utf8")).trim();
          return claimId === "" ? undefined : claimId;
        } finally { await handle.close(); }
      } catch { return undefined; }
    },
    /** Removes the ack sidecar once the page has accepted it, leaving the token in place. */
    async removeAck(seatId: string): Promise<void> { await rm(ackFile(seatId), { force: true }); await syncDir(); },
    /** Removes the seat's token and its ack sidecar, if any, and syncs the directory. */
    async remove(seatId: string): Promise<void> {
      await rm(file(seatId), { force: true });
      await rm(ackFile(seatId), { force: true });
      await syncDir();
    },
  };
}
