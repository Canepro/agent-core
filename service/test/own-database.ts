import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll } from "vitest";

/**
 * A database of the calling test file's own on the test Postgres that AGENT_CORE_TEST_DATABASE_URL names, created
 * before the file's tests and dropped after them; undefined when no test Postgres is set. Test files run side by side,
 * and service/main.test.ts drops the agent_memory schema of the shared database, so a file that uses agent_memory
 * calls this at its top level and connects to the address it returns.
 */
export function ownDatabase(prefix: string): string | undefined {
  const shared = process.env["AGENT_CORE_TEST_DATABASE_URL"];
  if (shared === undefined) return undefined;
  const name = `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const admin = (statement: string) => async () => {
    const client = new pg.Client({ connectionString: shared });
    await client.connect();
    try { await client.query(statement); } finally { await client.end(); }
  };
  beforeAll(admin(`create database "${name}"`));
  afterAll(admin(`drop database if exists "${name}" with (force)`));
  const address = new URL(shared);
  address.pathname = `/${name}`;
  return address.toString();
}

/**
 * A pool on a test database, ended after the file's tests once every client's socket has closed. pool.end() settles
 * before its clients' sockets close, so own-database.ts's forced drop could otherwise end a closing client with
 * 57P01, an error no test caused; that code, once the pool is ending, is the only one let pass, and any other pool or
 * client error fails the file. As token-agent/host.test.ts keeps its own pool.
 */
export function ownPool(url: string | undefined, max = 4): pg.Pool | undefined {
  if (url === undefined) return undefined;
  const pool = new pg.Pool({ connectionString: url, max });
  const closed: Promise<unknown>[] = [];
  const errors: unknown[] = [];
  const keep = (error: Error): void => { if (!(pool.ending && "code" in error && error.code === "57P01")) errors.push(error); };
  pool.on("error", keep);
  pool.on("connect", (client) => {
    client.on("error", keep);
    closed.push(new Promise((resolve) => { client.once("end", resolve); }));
  });
  afterAll(async () => {
    if (!pool.ending) await pool.end();
    await Promise.all(closed);
    if (errors.length > 0) throw new Error(`test pool errors: ${String(errors.length)}`);
  });
  return pool;
}
