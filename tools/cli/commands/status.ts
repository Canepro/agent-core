import { browserSummary } from "../../../service/workspace/browser-state.ts";
import type { Context } from "../catalogue.ts";
import type { Answer } from "../output.ts";
import { short, teamOf, waitingFor, driverOf } from "../shared.ts";

export async function run(context: Context): Promise<Answer> {
  const driver = driverOf(context), team = teamOf(context);
  const deployment = await driver.show();
  const api = deployment.services.find((service) => service.name === "api");
  const health = deployment.health;
  const release = driver.name === "image" ? "" : `, release ${short(deployment.image)}`;
  if (health === undefined || api?.state !== "running") {
    return { state: "BLOCKED", answer: `${team.agent.name}'s service is down or not answering on ${context.where}${release}`, evidence: [`api ${api?.state ?? "missing"}`] };
  }
  // The token engine: each agent's listening and token state, "present" or "needs-token" (service/token-agent/host.ts).
  if (health.agents !== undefined) {
    const total = health.agents.length, up = health.agents.filter((agent) => agent.listening).length;
    const badToken = health.agents.filter((agent) => agent.tokenState !== "present");
    const held = health.held ?? [];
    const evidence = [`agents: ${String(up)} of ${String(total)} listening`, ...health.agents.map((agent) => `${agent.agentId} ${agent.listening ? "listening" : "down"} (${agent.tokenState})${agent.browser ? " · " + browserSummary(agent.browser) : ""}`),
      ...held.map((one) => `${one.agentId} ${one.state} (${one.reason})`)];
    if (health.noAgentYet === true && total === 0 && held.length === 0) {
      return { state: "ATTENTION", answer: `No agent yet on ${context.where}${release}`, evidence: [...evidence, "waiting for first agent"], next: "In Rocket.Chat, run /agent-admin agents create. For terminal setup, run agent-core agents create --help on the operator machine." };
    }
    if (total === 0 || up === 0) return { state: "BLOCKED", answer: `No token agent is listening on ${context.where}${release}`, evidence };
    if (up < total || badToken.length > 0 || held.length > 0) return { state: "ATTENTION", answer: `${String(up)} of ${String(total)} token agent(s) listening on ${context.where}${release}`, evidence };
    return { state: "OK", answer: `${String(total)} token agent(s) listening on ${context.where}${release}`, evidence };
  }
  const waiting = waitingFor(context, health, driver.team);
  if (waiting !== undefined) return { state: "BLOCKED", answer: waiting, evidence: [`api ${api.state} · ${health.status}`] };
  // A connection no tool of the team uses is off (service/health.ts): it is neither counted nor something to check.
  const connections = Object.entries(health.connections).filter(([, status]) => status !== "off");
  const notOk = connections.filter(([, status]) => status !== "ok");
  const attention: string[] = [...notOk.map(([name, status]) => `${name} ${status}`)];
  // A team without skills.json pins none, and its service reports no commit (#89).
  if (health.skillsCommit !== team.skills?.commit) attention.push(`skills ${health.skillsCommit?.slice(0, 7) ?? (team.skills === undefined ? "none" : "unknown")} deployed, ${team.skills?.commit.slice(0, 7) ?? "none"} pinned`);
  const evidence = [`service ${health.status} · ${String(connections.length - notOk.length)} of ${String(connections.length)} connections ok · skills ${health.skillsCommit?.slice(0, 7) ?? (team.skills === undefined ? "none" : "unknown")}`];
  if (attention.length > 0) return { state: "ATTENTION", answer: `${team.agent.name}'s service is up on ${context.where}${release}, with ${String(attention.length)} thing(s) to check`, evidence: [...evidence, ...attention] };
  // Service health alone: whether the workspace app routes to it is app show's question.
  return { state: "OK", answer: `${team.agent.name}'s service is up on ${context.where}${release}`, evidence };
}
