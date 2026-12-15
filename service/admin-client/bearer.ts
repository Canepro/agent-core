// Where the admin client's bearer comes from (ADR 0079 PR 3): an owner-only
// file, or stdin piped from a secret store. Never a command-line word, so it
// never sits in a shell history, a process list or a target list. Every
// refusal is a fixed code that names neither the path's contents nor the token.

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { bearerShape, fromFile } from "../consumers/admin-api.ts";
import { type Secret, seal } from "../secrets/types.ts";
import { AdminError } from "./client.ts";

const cap = 4096 + 2;

/** The token as one line: a single trailing newline (LF or CRLF) is the file's, anything else must match the grammar. */
function tokenOf(bytes: Buffer): Secret {
  try {
    const text = bytes.toString("utf8").replace(/\r?\n$/, "");
    if (!bearerShape.test(text)) throw new AdminError("token-invalid");
    return seal(text);
  } finally { bytes.fill(0); }
}

/**
 * Reads the bearer from a file only this user can read: a regular file, owned by this user, with no group or other
 * access (the claimed-token rule in `service/token-agent/token-file.ts`). A link is refused, so the file checked is the
 * file read, and the open never blocks, so a FIFO is refused rather than waited on.
 */
export function bearerFromFile(path: string): Secret {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { throw new AdminError("token-file-unreadable"); }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new AdminError("token-file-unreadable");
    if ((stat.mode & 0o077) !== 0 || (process.getuid !== undefined && stat.uid !== process.getuid())) throw new AdminError("token-file-not-private");
    const buffer = Buffer.alloc(cap);
    let length = 0;
    for (let read = 1; read > 0 && length < cap; length += read) read = readSync(fd, buffer, length, cap - length, null);
    return fromFile(tokenOf(buffer.subarray(0, length)), stat);
  } finally { closeSync(fd); }
}

/** Reads the bearer from piped stdin. A terminal is refused: typed there, the token would echo on screen. */
export async function bearerFromStdin(input: NodeJS.ReadableStream & { isTTY?: boolean } = process.stdin): Promise<Secret> {
  if (input.isTTY === true) throw new AdminError("token-stdin-terminal");
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of input) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    chunks.push(bytes);
    length += bytes.length;
    if (length > cap) break;
  }
  const all = Buffer.concat(chunks);
  for (const chunk of chunks) chunk.fill(0);
  if (all.length > cap) { all.fill(0); throw new AdminError("token-invalid"); }
  return tokenOf(all);
}
