// The request ids the service has accepted. A signed request stays valid for
// five minutes either side of its timestamp, so each id is kept in Postgres
// for fifteen: a captured request cannot start a second run, even after the
// service restarts (ADR 0029). Each row names the agent the request was for
// (ADR 0060).

export interface RequestLog {
  /** True the first time an id is claimed; false while it is remembered. */
  claim(id: string): Promise<boolean>;
}

/** The part of @mastra/pg's PostgresStore.db (a client over a pg Pool) this needs. */
export interface Sql {
  none(query: string, values?: unknown[]): Promise<unknown>;
  oneOrNone(query: string, values?: unknown[]): Promise<unknown>;
  manyOrNone<T>(query: string, values?: unknown[]): Promise<T[]>;
}
