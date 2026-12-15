import type { RequestLog } from "../requests.ts";

/** The service's request log in memory. Production keeps it in Postgres (requests.ts); one log shared by two servers stands for a restart. */
export function requestLog(): RequestLog {
  const ids = new Set<string>();
  return {
    claim: (id) => {
      if (ids.has(id)) return Promise.resolve(false);
      ids.add(id);
      return Promise.resolve(true);
    },
  };
}
