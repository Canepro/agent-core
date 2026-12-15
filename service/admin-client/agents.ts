// The admin API's agent routes (ADR 0079, amendment of 11 December 2026, section 2): `GET/POST /agents`,
// `GET/PATCH/DELETE /agents/:id` and `GET /agents/offer`. Every reply is checked for the fields its operation needs and
// read field by field into ids, plain words and counts: a reply of another shape is `reply-invalid`, never an empty list
// or a success, and nothing else it carries, an agent's instructions or a room id among them, reaches a caller's output.

import type { Secret } from "../secrets/types.ts";
import { type AdminClient, AdminError, type Reply } from "./client.ts";
import { agentDetail, agentIdProblem, agentList, agentOffer, agentOfferRoute, editView, Malformed, routeList, shapes, writeView, type WriteView } from "./agent-views.ts";
import { writeProblem as explain } from "./agent-fields.ts";
import { agentProblem, type AgentView } from "./agent-state.ts";

export type { AgentView, WriteView };
export const writeProblem = (code: string, fields: readonly string[] = []) => explain(code, fields, shapes, agentProblem);

/** The token a create or set gives an agent: a pasted token sealed in the engine's database, or its file on the host. */
export type AgentToken = { custody: "sealed-db"; value: Secret } | { custody: "host-ref"; ref: string };

/** The parsed body of a reply, or `reply-invalid` with the reply's status when its shape is not the operation's. */
async function parsed<T>(reply: Promise<Reply>, parse: (body: unknown) => T): Promise<T> {
  const { status, body } = await reply;
  try { return parse(body); } catch (error) {
    if (error instanceof Malformed) throw new AdminError("reply-invalid", { status });
    throw error;
  }
}

/** The client's agent calls. An id outside the engine's grammar is refused before any request. */
export function agentsApi(client: AdminClient) {
  const path = (id: string): string[] => {
    const problem = agentIdProblem(id);
    if (problem !== undefined) throw new AdminError(problem);
    return ["agents", id];
  };
  return {
    /** Whether a token is the admin bearer itself, so it is never sent as a bot's token. */
    holds: (token: Secret): boolean => client.holds(token),
    list: (): Promise<AgentView[]> => parsed(client.get(["agents"]), agentList),
    show: (id: string): Promise<AgentView> => parsed(client.get(path(id)), (body) => agentDetail(body, id)),
    shapes,
    edit: (id: string) => parsed(client.get(path(id)), (body) => editView(body, id)),
    offer: () => parsed(client.get(["agents", agentOfferRoute]), agentOffer),
    routes: () => parsed(client.get(["routes"]), routeList),
    create: (payload: object, dryRun: boolean): Promise<WriteView> => parsed(client.write("POST", ["agents"], { body: payload, dryRun }), (body) => writeView(body, dryRun)),
    // A file or page agent has no document revision: the write goes without If-Match and the engine answers its owner's code.
    set: (id: string, patch: object, revision: number | undefined, dryRun: boolean): Promise<WriteView> =>
      parsed(client.write("PATCH", path(id), { body: patch, dryRun, ...(revision === undefined ? {} : { ifMatch: revision }) }), (body) => writeView(body, dryRun)),
    remove: (id: string, revision: number | undefined, dryRun: boolean): Promise<WriteView> =>
      parsed(client.write("DELETE", path(id), { dryRun, ...(revision === undefined ? {} : { ifMatch: revision }) }), (body) => writeView(body, dryRun)),
  };
}
export type AgentsApi = ReturnType<typeof agentsApi>;
