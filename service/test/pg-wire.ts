import { createServer, type Server, type Socket } from "node:net";
import { TOKEN_ENGINE_INDEXES, TOKEN_ENGINE_SEQUENCES, TOKEN_ENGINE_TABLES } from "../token-agent/schema-spec.ts";

// Minimal loopback PostgreSQL v3 wire stub for exercising real `pg.Client`
// connections, startup parameters, transient connect retries, and catalog
// queries without adding test-only DI seams to production code.

export interface PgWireState {
  versionNum?: number;
  role?: { rolsuper: boolean; rolcreatedb: boolean; rolcreaterole: boolean; db_privs: boolean };
  ns?: { is_owner: boolean; has_privs: boolean } | undefined;
  identityTeam?: string | undefined;
  ownerRows?: number;
  locks?: { granted: boolean; app_name: string | null }[];
  mastraTables?: string[];
  emptyEngineTables?: boolean;
  omitCreateOnStart?: boolean;
  dropTable?: string;
  dropSequence?: string;
  badAgentDefault?: boolean;
  tablePrivsOk?: boolean;
  seqPrivsOk?: boolean;
  nonOwnedRel?: string;
  procOwned?: boolean;
}

export interface PgWireServer {
  readonly port: number;
  readonly url: string;
  readonly startups: readonly Readonly<Record<string, string>>[];
  readonly queries: readonly string[];
  close(): Promise<void>;
}

const AUTH_OK = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
const READY = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
const PARSE_OK = Buffer.from([0x31, 0, 0, 0, 4]);
const BIND_OK = Buffer.from([0x32, 0, 0, 0, 4]);
const NO_DATA = Buffer.from([0x6e, 0, 0, 0, 4]);

function frame(tag: string, body: Buffer): Buffer {
  const out = Buffer.allocUnsafe(5 + body.length);
  out[0] = tag.charCodeAt(0);
  out.writeInt32BE(4 + body.length, 1);
  body.copy(out, 5);
  return out;
}

const errorFrame = (code: string, message: string, severity: "FATAL" | "ERROR" = "FATAL"): Buffer =>
  frame("E", Buffer.from(`S${severity}\0V${severity}\0C${code}\0M${message}\0\0`, "utf8"));

const cmdComplete = (count: number): Buffer => frame("C", Buffer.from(`SELECT ${count}\0`, "utf8"));

function colsOf(rows: readonly Record<string, unknown>[]): { name: string; oid: number }[] {
  const first = rows[0];
  if (first === undefined) return [];
  return Object.keys(first).map((name) => {
    let oid = 25;
    for (const row of rows) {
      const v = row[name];
      if (v === null || v === undefined) continue;
      if (typeof v === "boolean") oid = 16;
      else if (typeof v === "number") oid = 23;
      break;
    }
    return { name, oid };
  });
}

function rowDescFrame(cols: readonly { name: string; oid: number }[]): Buffer {
  const head = Buffer.allocUnsafe(2);
  head.writeUInt16BE(cols.length, 0);
  const parts: Buffer[] = [head];
  for (const col of cols) {
    const meta = Buffer.allocUnsafe(18);
    meta.writeInt32BE(0, 0);
    meta.writeInt16BE(0, 4);
    meta.writeInt32BE(col.oid, 6);
    meta.writeInt16BE(-1, 10);
    meta.writeInt32BE(-1, 12);
    meta.writeInt16BE(0, 16);
    parts.push(Buffer.from(`${col.name}\0`, "utf8"), meta);
  }
  return frame("T", Buffer.concat(parts));
}

function dataRowFrame(cols: readonly { name: string; oid: number }[], row: Record<string, unknown>): Buffer {
  const head = Buffer.allocUnsafe(2);
  head.writeUInt16BE(cols.length, 0);
  const parts: Buffer[] = [head];
  for (const col of cols) {
    const val = row[col.name];
    const len = Buffer.allocUnsafe(4);
    if (val === null || val === undefined) {
      len.writeInt32BE(-1, 0);
      parts.push(len);
    } else {
      const text = typeof val === "boolean" ? (val ? "t" : "f") : typeof val === "number" ? String(val) : typeof val === "string" ? val : "";
      const buf = Buffer.from(text, "utf8");
      len.writeInt32BE(buf.length, 0);
      parts.push(len, buf);
    }
  }
  return frame("D", Buffer.concat(parts));
}

function parseStartupParams(pkt: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let pos = 8;
  while (pos < pkt.length) {
    const kEnd = pkt.indexOf(0, pos);
    if (kEnd <= pos) break;
    const key = pkt.subarray(pos, kEnd).toString("utf8");
    const vEnd = pkt.indexOf(0, kEnd + 1);
    if (vEnd < 0) break;
    out[key] = pkt.subarray(kEnd + 1, vEnd).toString("utf8");
    pos = vEnd + 1;
  }
  return out;
}

function parseBindParams(body: Buffer): (string | null)[] {
  const portalEnd = body.indexOf(0);
  if (portalEnd < 0) return [];
  const stmtEnd = body.indexOf(0, portalEnd + 1);
  if (stmtEnd < 0 || stmtEnd + 3 > body.length) return [];
  let pos = stmtEnd + 1;
  const fmtCount = body.readInt16BE(pos);
  pos += 2 + fmtCount * 2;
  if (pos + 2 > body.length) return [];
  const paramCount = body.readInt16BE(pos);
  pos += 2;
  const params: (string | null)[] = [];
  for (let i = 0; i < paramCount && pos + 4 <= body.length; i += 1) {
    const len = body.readInt32BE(pos);
    pos += 4;
    if (len < 0) {
      params.push(null);
    } else {
      params.push(body.subarray(pos, pos + len).toString("utf8"));
      pos += len;
    }
  }
  return params;
}

function parsePgTextArray(raw: string | null | undefined): string[] {
  if (raw === null || raw === undefined || !raw.startsWith("{") || !raw.endsWith("}")) return [];
  const inner = raw.slice(1, -1);
  if (inner === "") return [];
  return inner.split(",").map((part) => part.replace(/^"(.*)"$/, "$1"));
}

type QueryOutcome = Record<string, unknown>[] | { error: { code: string; message: string } };

/** Standard catalog query responder for `self-check-db.ts` queries. */
export function selfCheckCatalogRows(state: PgWireState = {}): (sql: string, params?: readonly (string | null)[]) => QueryOutcome {
  const activeTables = state.emptyEngineTables
    ? []
    : TOKEN_ENGINE_TABLES.filter((t) => !(state.omitCreateOnStart === true && t.createOnStart === true) && t.name !== state.dropTable);
  const activeTableNames = new Set(activeTables.map((t) => t.name));
  const activeIndexes = state.emptyEngineTables
    ? []
    : TOKEN_ENGINE_INDEXES.filter((i) => !(state.omitCreateOnStart === true && i.createOnStart === true) && i.table !== state.dropTable);
  return (text, params) => {
    if (text.includes("server_version_num")) return [{ ok: 1, version_num: state.versionNum ?? 180_006 }];
    if (text.includes("from pg_roles")) return [state.role ?? { rolsuper: false, rolcreatedb: false, rolcreaterole: false, db_privs: true }];
    if (text.includes("from pg_namespace where nspname")) return "ns" in state ? (state.ns === undefined ? [] : [state.ns]) : [{ is_owner: true, has_privs: true }];
    if (text.includes("to_regclass($1)")) return [{ identity: !state.emptyEngineTables, owner: !state.emptyEngineTables }];
    if (text.includes("agent_core_identity where id = 1")) return state.identityTeam === undefined ? [] : [{ team: state.identityTeam }];
    if (text.includes("from pg_proc")) return [{ ok: state.procOwned ?? true }];
    if (text.includes(".agent_core_owner")) return [{ cnt: state.ownerRows ?? 0 }];
    if (text.includes("from pg_locks")) return state.locks ?? [];
    if (text.includes("from pg_class")) {
      const rows: Record<string, unknown>[] = [];
      if (!state.emptyEngineTables) {
        for (const t of activeTables) rows.push({ name: t.name, kind: "r", is_owner: t.name !== state.nonOwnedRel });
        for (const s of TOKEN_ENGINE_SEQUENCES) if (s !== state.dropSequence) rows.push({ name: s, kind: "S", is_owner: s !== state.nonOwnedRel });
      }
      for (const m of state.mastraTables ?? []) rows.push({ name: m, kind: "r", is_owner: m !== state.nonOwnedRel });
      return rows;
    }
    if (text.includes("information_schema.columns")) {
      return activeTables.flatMap((t) => t.columns.map((c) => ({
        table_name: t.name, column_name: c.name, data_type: c.dataType, is_nullable: c.nullable ? "YES" : "NO",
        column_default: c.dynamicAgentDefault === true
          ? (state.badAgentDefault === true ? "nextval('bad')" : t.name === "agent_core_votes" ? "'agent-1'::text" : null)
          : null,
      })));
    }
    if (text.includes("from pg_indexes")) return activeIndexes.map((i) => ({ table_name: i.table, index_name: i.name }));
    if (text.includes("has_table_privilege")) {
      const requested = parsePgTextArray(params?.[1]);
      for (const name of requested) {
        if (!activeTableNames.has(name)) {
          return { error: { code: "42P01", message: `relation "${name}" does not exist` } };
        }
      }
      return [{ ok: state.tablePrivsOk ?? true }];
    }
    if (text.includes("has_sequence_privilege")) return [{ ok: state.seqPrivsOk ?? true }];
    return [];
  };
}

/** Starts a loopback PostgreSQL v3 wire stub bound to `127.0.0.1:0`. */
export async function startPgWireServer(options: {
  state?: PgWireState;
  onConnect?: (attempt: number, params: Readonly<Record<string, string>>) => { code: string; message?: string } | undefined;
} = {}): Promise<PgWireServer> {
  const onQuery = selfCheckCatalogRows(options.state);
  const startups: Record<string, string>[] = [];
  const queries: string[] = [];
  const sockets = new Set<Socket>();
  let attempts = 0;

  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.on("close", () => { sockets.delete(socket); });
    let buf: Buffer = Buffer.alloc(0);
    let started = false;
    let pendingSql = "";
    let pendingRows: Record<string, unknown>[] = [];
    let pendingError: { code: string; message: string } | undefined;

    socket.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (!started) {
        if (buf.length < 8) return;
        const len = buf.readInt32BE(0);
        if (buf.length < len) return;
        const pkt = buf.subarray(0, len);
        buf = buf.subarray(len);
        if (pkt.readInt32BE(4) === 80_877_103) { socket.write("N"); continue; }
        attempts += 1;
        const params = parseStartupParams(pkt);
        startups.push(params);
        const fail = options.onConnect?.(attempts, params);
        if (fail !== undefined) {
          socket.write(errorFrame(fail.code, fail.message ?? "connection refused"));
          socket.end();
          return;
        }
        socket.write(AUTH_OK);
        socket.write(READY);
        started = true;
      }
      while (buf.length >= 5) {
        const tag = String.fromCharCode(buf[0]!);
        const len = buf.readInt32BE(1);
        if (buf.length < 1 + len) return;
        const body = buf.subarray(5, 1 + len);
        buf = buf.subarray(1 + len);
        if (tag === "X") { socket.end(); return; }
        if (tag === "Q") {
          const end = body.indexOf(0);
          const sql = body.subarray(0, end >= 0 ? end : body.length).toString("utf8");
          queries.push(sql);
          const out = onQuery(sql);
          if ("error" in out) {
            socket.write(errorFrame(out.error.code, out.error.message, "ERROR"));
          } else {
            const cols = colsOf(out);
            if (cols.length > 0) { socket.write(rowDescFrame(cols)); for (const r of out) socket.write(dataRowFrame(cols, r)); }
            socket.write(cmdComplete(out.length));
          }
          socket.write(READY);
        } else if (tag === "P") {
          const i1 = body.indexOf(0);
          const i2 = body.indexOf(0, i1 + 1);
          pendingSql = body.subarray(i1 + 1, i2 >= 0 ? i2 : body.length).toString("utf8");
          queries.push(pendingSql);
          pendingRows = [];
          pendingError = undefined;
          socket.write(PARSE_OK);
        } else if (tag === "B") {
          const out = onQuery(pendingSql, parseBindParams(body));
          if ("error" in out) {
            pendingError = out.error;
            pendingRows = [];
          } else {
            pendingError = undefined;
            pendingRows = out;
          }
          socket.write(BIND_OK);
        } else if (tag === "D") {
          const cols = colsOf(pendingRows);
          socket.write(cols.length === 0 ? NO_DATA : rowDescFrame(cols));
        } else if (tag === "E") {
          if (pendingError !== undefined) {
            socket.write(errorFrame(pendingError.code, pendingError.message, "ERROR"));
          } else {
            const cols = colsOf(pendingRows);
            for (const r of pendingRows) socket.write(dataRowFrame(cols, r));
            socket.write(cmdComplete(pendingRows.length));
          }
        } else if (tag === "S") {
          pendingError = undefined;
          socket.write(READY);
        }
      }
    });
  });

  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return {
    port,
    url: `postgres://agent_core:synthetic@127.0.0.1:${port}/agent_core`,
    startups,
    queries,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
    },
  };
}
