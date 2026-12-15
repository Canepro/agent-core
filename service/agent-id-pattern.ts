/** An agent id's shape: lower-case letters, digits and dashes, at most 41 characters, as team.json's agent.id. */
export const agentIdPattern = /^[a-z0-9][a-z0-9-]{0,40}$/;

/** The Rocket.Chat fork mints these ids for new agents on the Agents page. */
export const dynamicAgentIdPattern = /^dyn-[a-z0-9]+$/;
