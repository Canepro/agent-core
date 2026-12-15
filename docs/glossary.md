# Glossary

This guide is for anyone reading the `agent-core` documentation. Use it to look
up plain one- or two-sentence definitions of terms used across the guides, in
alphabetical order. A term in `code` font is a name you can type or search
for.

[A](#a) · [B](#b) · [C](#c) · [D](#d) · [E](#e) · [F](#f) · [G](#g) ·
[H](#h) · [I](#i) · [K](#k) · [L](#l) · [M](#m) · [N](#n) · [O](#o) ·
[P](#p) · [R](#r) · [S](#s) · [T](#t) · [U](#u) · [W](#w) · [Z](#z)

## A

### about_me

A built-in tool on every agent that answers questions about itself (versions,
tools, skills, limits, recent changes) from the running release
([Asking the agent](using.md#asking-the-bot-about-itself)).

### Access ledger

A Postgres table recording every credentialed tool read (asker, tool, record
refs, outcome, never content), queried with `agent-core ledger`
([Operating it](operating.md#access-ledger)).

### Acquisition

A random ID the engine draws when it becomes the owning copy of its database;
only its hash is stored beside the epoch
(ADR 0050).

### ADR

Architecture decision record. A numbered reference in the source identifies
a design decision. This checkout includes the implementation and user guides.

### Admin layer

The engine's own admin tools: an admin API on the
[admin listener](#admin-listener) and views at
[`/agent-admin`](#agent-admin), with admin state in Postgres. In `hybrid` or
`postgres-primary`, the admin API can create, edit, and remove its own agents
(file and Agents page agents are edited at their source), and so can
`/agent-admin` in chat with relay `0.4.0` or later (earlier relays only show
them). See
[How agents are set up](deploying.md#how-agents-are-set-up) and
[Agents through the admin API](operating.md#agents-through-the-admin-api)
(ADR 0079).

### Admin listener

The engine's admin API on its own port (`TOKEN_AGENT_ADMIN_PORT`), off unless
`TOKEN_AGENT_ADMIN_MODE` is `hybrid` or `postgres-primary`. The operator calls
it with a bearer token; the relay app calls it signed for a workspace
administrator ([Admin listener](configuration.md#admin-listener-opt-in)).

### Advisory lock

A Postgres session lock kept until the database session ends; the owning engine
copy holds one on its database and schema so a second copy waits
([Operating it](operating.md#running-one-copy)).

### Agent

The AI part of the engine: a model that reads the question, chooses which tools
and skills to use, and writes the answer ([How it works](how-it-works.md)).

### Agent id

Short identifier of an agent (from its entry in the registry file, `team.json`
under `agent.id`, or an agent record on Rocket.Chat's Agents page) carried on
named requests, rows, metrics, and logs. The engine records every id it has
run and never gives a used id to a new agent, even across restarts
(ADR 0060,
ADR 0079).

### agent-core

This repository and system: one Mastra token engine that runs many agents in a
Rocket.Chat workspace, paired with the Agent Core relay app
([README](../README.md)).

### `/agent-admin`

The relay app's slash command for workspace administrators, backed by the
[admin listener](#admin-listener): private views of the engine's admin mode
and the thumbs-down queue (`0.2.0` or later), the agents list and details
(`0.3.0` or later), creating, editing, and removing admin agents (`0.4.0` or
later), browsing connector setup options read-only where supported, and
managing admin model providers and routes (`0.6.0` or later, where supported
by the engine)
([Asking the agent](using.md#admin-views-for-workspace-administrators)).

### Agents page

An optional Rocket.Chat administration page for creating and editing agents,
which the engine reads from `TOKEN_AGENT_PAGE_URL`. A stock install may not
have it; without it, agents live in the [registry file](#registry-file) or,
in `hybrid` or `postgres-primary` mode, in Postgres admin storage managed
through the [admin listener](#admin-listener), the [CLI](#cli), or
[`/agent-admin`](#agent-admin) (relay `0.4.0` or later)
([How agents are set up](deploying.md#how-agents-are-set-up)).

### Agent Core relay app

A small Rocket.Chat app (`tools/token-app/`) that passes slash commands and
button clicks to the [token engine](#token-engine), signed, and shows
workspace administrators the [`/agent-admin`](#agent-admin) views
([relay README](../tools/token-app/README.md)).

### Allowed rooms

Channels and private groups listed in an agent's `roomScope.roomIds` (alongside
its `roomScope.mode` of `channels_only`, `channels_and_dm`, or `dm_only`, live
bot room membership, and per-user `askerScope` of `all_users`,
`selected_users`, or `all_except_selected`, excluding federated users, apps,
typed bots, and inactive accounts, plus guests, anonymous users, and
REST-created bots whenever a role source is configured). `channels_only`
allows only listed channels or private groups the bot is in (DMs are refused);
`channels_and_dm` allows those listed rooms plus two-person DMs for askers who
also belong to a listed room (and is the default for page-created agents);
`dm_only` allows only two-person DMs (channels
and private groups are always refused even when `roomIds` is non-empty, with
empty `roomIds` requiring no listed room and non-empty `roomIds` restricting DM
askers to members of a listed channel or private group the bot is in). When
bot-token `users.info` omits `roles` for other users under default Rocket.Chat
permissions, asker role checks use the Agent Core relay app's signed
`POST /asker-roles` endpoint (`0.1.4` or later)
([Asking the agent](using.md#who-can-ask-and-where)).

### Amendment

A dated section inside an existing ADR recording a later change without a new
ADR.

### Approval card

An interactive Rocket.Chat message the engine shows when a working-file action
needs a person's decision before running (any file delete, or an unwaived save
to a room's shared folder). Drawn from engine data with a scrubbed preview and
handled through the Agent Core relay app (`0.1.5` or later;
[Asking the agent](using.md#working-files-and-approval-cards)).

### App id

The unique ID of a Rocket.Chat app in `team.json` or its app manifest
([Configuration](configuration.md)).

### App slug

The short name of a Rocket.Chat app (such as `agent-core-relay`) that
also names its app bot user ([Configuration](configuration.md)).

### `--apply`

A mutating CLI command first prints its plan and changes nothing; rerun with
`--apply` to make the change after confirming `Apply to <target>? [y/N]`
([Operating it](operating.md#the-agent-core-cli)).

### Apps-Engine

Rocket.Chat's framework for workspace apps, which agent-core's Rocket.Chat app
is built on.

## B

### Bedrock

Amazon Bedrock, a model service proposed as a configured model provider; not
enabled
(ADR 0038).

### Bot user

The Rocket.Chat user an app posts as; people see its display name when the
workspace shows real names.

## C

### Cap

Size limit on tool results sent to the model (e.g. Jira 20 items per list and
32 KB; [Security](security.md#what-reaches-the-model)).

### CLI

The `agent-core` operator command-line tool for status, usage, skills (mounted
source `fetch`/`update` and, where supported, admin skill package
`add`/`remove`), relay apps, the access ledger, legacy run receipts, read-only
connector setup options (`connector list`), and `remote`-driver admin
management through the engine's [admin listener](#admin-listener) (`agents
list`, `view`, `show`, `create`, `set`, `remove`, and, where supported,
`models providers`, `provider-set`, `provider-remove`, `list`, and `pick`)
([Operating it](operating.md#the-agent-core-cli)).

### Commit SHA

The 40-character git commit ID; the first seven characters usually suffice
([Build from source](deploying.md#build-from-source)).

### Compose project

A set of Docker containers started together from `compose.yml`
([Running the token engine](../deploy/engine/README.md)).

### Connection pooler

Proxy sharing Postgres connections; untested with agent-core, which connects
directly to Postgres ([Operating it](operating.md#running-one-copy)).

### Connector

A link from an agent to an outside tool server that speaks MCP (Model Context
Protocol, a standard way to give AI agents tools). Read-only unless the
operator allows actions ([Connectors](connectors.md)).

### Conventional commit

A commit subject starting with a type such as `feat:`, `fix:` or `docs:`
([Contributing](contributing.md)).

### Core, the

The token engine and token relay app code in this repository run by every
agent ([Configuration](configuration.md)).

### Credential label

Name recorded in the access ledger for the credential a tool used, never its
value ([Operating it](operating.md#access-ledger)).

### Cut

Truncating a tool result to its size cap, noting truncation, and counting it in
logs ([Security](security.md#what-reaches-the-model)).

## D

### Data collection

Whether a model provider may store or train on requests; OpenRouter requests
send `data_collection: "deny"` by default
([Security](security.md#what-reaches-the-model)).

### Deployment

One running installation: the token engine, its Postgres database, and the
Rocket.Chat token relay app ([Deploying](deploying.md#what-a-deployment-is)).

### Direct message and group direct message

A DM is a two-person chat with the bot (`room.type === "d"` with exactly the
asker and the bot). Group DMs (3+ people) are refused by the token engine
([Asking the agent](using.md#who-can-ask-and-where)).

### Docker image

Packaged engine container image (`agent-core`), built per release.

### Drain

Graceful shutdown of the token engine (`service/token-agent/main.ts`,
`service/token-agent/lifecycle.ts`): stops taking new questions immediately,
aborts running answers immediately, waits up to the 15-second work-settle
deadline for aborted work to settle, then persists token state, flushes pending
usage writes, and releases the database ownership lock
([Operating it](operating.md#stopping)).

### Driver

How `agent-core` reaches a target: `workspace` talks to Rocket.Chat for app
commands; `image` runs inside the released engine container; `remote` calls
the engine's admin API with a bearer token
([Operating it](operating.md#the-agent-core-cli)).

## E

### Effective set

Tools and skills available to one question after applying the team template,
agent registry or Agents page profile, and host exclusions
(`AGENT_CORE_TOOLS_OFF`), frozen for that question (earlier conversation
evidence remains usable).

### Epoch

Monotonic database counter incremented by each new owning engine copy to fence
older owners (ADR 0050).

### Exit code

Command return status: `0` OK/plan, `1` ATTENTION, `2` BLOCKED, `3` ERROR,
`64` usage error ([Operating it](operating.md#the-agent-core-cli)).

## F

### Fence

Database trigger on fenced tables refusing writes from any engine copy that no
longer holds ownership
(ADR 0050).

## G

### Gate

Checks a contributor runs before proposing a change ([Contributing](contributing.md)).

### Grafana

Dashboard tool reading Prometheus metrics ([Operating it](operating.md#prometheus-metrics-opt-in)).

## H

### `/healthz`

Token engine HTTP health endpoint (`service/token-agent/host.ts`): returns
HTTP `200` (`ok: true`) while at least one agent is listening and at least one
configured model route is `available`, and HTTP `503` (`ok: false`) when none
is listening or every configured route is `unavailable`, with each agent's
`agentId`, `listening`, `tokenState`, `tools`, `withheld`, `reasons`, and
optional `files` (`none`, `thread`, or `room`), `routes` (`routeId`, `provider`,
`state`, optional `reason`), plus `roleSource` (`relay`, `users-info`, or
`none`), `missingRolesPolicy` (when `none`), and `roleLookup` (`ok` or
`failing` with `since` and `reason`, when `relay`)
([Operating it](operating.md#running-the-service)). The token engine does not
serve `/readyz`.

## I

### Ingress

Kubernetes rule exposing external HTTP routes.

### Instructions

Standing model instructions in `teams/<team>/instructions.md` or an agent
record on Rocket.Chat's Agents page ([Configuration](configuration.md)).

## K

### Kubernetes Deployment and rollout

Kubernetes workload controller and update flow; single-owner agent-core uses a
StatefulSet, `Recreate`, or `RollingUpdate` (`maxSurge: 0`, `maxUnavailable: 1`;
[Operating it](operating.md#running-one-copy)).

## L

### `license-prevented`

Rocket.Chat log error when a workspace's licence forbids private apps, leaving
the uploaded app disabled ([Deploying](deploying.md#check-this-first)).

### Liveness and readiness

Health probe split used in Kubernetes: liveness checks whether a process is
alive and readiness checks whether it accepts new work. On the token engine,
`GET /healthz` returns `200` while at least one agent is listening and at least
one configured model route is `available`, and `503` when none is listening or
every configured route is `unavailable`
([Operating it](operating.md#running-the-service)).

### Luna

Short name for `openai/gpt-6-luna`, the default model for a single route
whose key is `AGENT_CORE_OPENROUTER_API_KEY` on OpenRouter's own address;
every other single route names its model
([Configuration](configuration.md#model-provider-and-key)).

## M

### Mastra

Open-source TypeScript agent framework powering the engine's runtime, tools,
and thread memory ([mastra.ai](https://mastra.ai)).

### Memory thread

Per-agent conversation history in Postgres keyed
`token-<agentId>-rc-<threadId>` (`service/token-agent/presence.ts`), swept
after 30 idle days by default
([How it works](how-it-works.md#mechanisms-and-their-defaults)).

### Mention

Writing `@username` in a message; required (or a slash command) to ask a bot in
a room ([Asking the agent](using.md)).

### Model and model provider

The AI model (for example `openai/gpt-6-luna`) and the provider serving it,
such as OpenRouter, OpenAI, Groq, or any OpenAI-compatible server at an
address the operator sets. Each route names its provider: a single route in
`AGENT_CORE_MODEL_PROVIDER`, a routes document once per route. Only a single
route keyed by `AGENT_CORE_OPENROUTER_API_KEY` with no other address falls
back to OpenRouter when it names none ([Configuration](configuration.md#model)).

### Model route

One configured provider and model entry (`<provider>/<modelId>`) with its own
key file, route class (`priced`, `unmetered`, or `local`), cap (daily dollar
cap for `priced`, daily call cap for `unmetered`, none for `local`), and data
policy ([Configuration](configuration.md#multi-route-catalogue-token_agent_model_routes_file-and-token_agent_model_routes)).

### `modelVisible`

Gate every tool result crosses before reaching the model, applying email
redaction and size caps ([Security](security.md#what-reaches-the-model)).

## N

### NetworkPolicy

Kubernetes resource restricting which namespaces or pods may send ingress to or
receive egress from a pod's ports
([Security](security.md#prometheus-metrics-opt-in)).

## O

### Offline browser

The default offline mode of the headless browser box on the
[sandbox runner](#sandbox-runner). One-page HTML and SVG working-file previews
(`browser_screenshot_file`) always run offline on a local copy, require Files,
and stay off for any agent with an external connector. Interactive browser
sessions (click, type, select) also run offline by default on a local copy of
a folder; on Docker Compose or Kubernetes installs where the operator explicitly enables
internet access and an administrator grants it for the agent (plus a connector
data zone with `--sandbox` for connector agents), interactive sessions can also
open scoped public HTTPS sites
([Screenshots of working files](using.md#screenshots-of-working-files),
[Using pages in the agent's browser](using.md#using-pages-in-the-agents-browser),
[Sandboxed commands](security.md#sandboxed-commands-opt-in),
[Operating it](operating.md#offline-browser-opt-in)).

### OK, ATTENTION, BLOCKED and ERROR

First word of every `agent-core` CLI reply: OK means all is well, ATTENTION
means something needs a look, BLOCKED means the bot cannot work or the change
did not take, and ERROR means the CLI could not reach or read the target
([Troubleshooting](troubleshooting.md#the-cli-answers-attention-blocked-or-error)).

### OpenRouter

A model provider that routes to many upstream models, one a route can name
with `provider: "openrouter"`; on its own address the engine asks per request
for zero data retention and no data collection
([Security](security.md#what-reaches-the-model)).

### Operator

Person who deploys, configures, and operates the token engine and token relay
app ([Operating it](operating.md)).

### Owner

Either the decision owner recorded in ADRs, or (in ADR 0050) the single active
engine copy holding the database ownership lock
([Operating it](operating.md#running-one-copy)).

### Ownership lock

Postgres advisory lock ensuring only one active engine copy owns its database
while any standby waits unready ([Operating it](operating.md#running-one-copy)).

## P

### Pack

Retired term for a team configuration folder
(ADR 0031).

### `parseUrls`

Rocket.Chat message flag kept `false` on every bot message so no link previews
load ([Security](security.md)).

### Peer bots

Neighbour bots on the same workspace listed in `AGENT_CORE_PEER_BOTS` so an
agent can describe them ([Configuration](configuration.md#peer-bots)).

### Persona

Bot name, voice, and fixed refusal/failure/help lines, customisable in
`team.json` ([Configuration](configuration.md)).

### Personal access token

A token a Rocket.Chat account creates so a program can act as it; for automated
app installs, the operator uses a token from a company-owned app-management
service account held by the workspace administration team
([Deploying](deploying.md#what-you-need-before-you-start)).

### Pinned skill and skills pin

A specific commit of your skills repository, recorded in the skills folder's
`pin.json` ([Operating it](operating.md#skills)).

### Place and dynamic places

A running slot on a token engine where one AI agent lives, with its own
Rocket.Chat bot account, allowed rooms, conversation memory, and spending
history, tracked internally under a permanent short ID (`seatId`). When an
agent is deleted, its ID stays retired forever in Postgres so old memory,
votes, or approvals never mix into a new agent. With dynamic places enabled
(`TOKEN_AGENT_CLAIMED_TOKENS_DIR` and a `1.8.0` Agents page), creating an agent
provisions its bot account and hands the engine a one-time sealed token
automatically up to the engine's place limit, which privileged admins can
adjust live without file edits or restarts
([Dynamic places and engine ceilings](configuration.md#dynamic-places-and-engine-ceilings),
[How it works](how-it-works.md#agent-places-and-dynamic-handover),
ADR 0075).

### Placeholder

The opening working message a token agent posts when it starts on a
question, after any wait for its turn. When `TOKEN_AGENT_RELAY_UPDATE_URL` is
configured, the engine updates that message in place via signed `POST /update` with live progress
steps and checked drafts, ending with the final answer, sources, footer, and
(when `TOKEN_AGENT_RELAY_APP_ID` is also set) 👍 / 👎 vote buttons and a
Retry button on retriable answers; if that final relay update fails, it posts
the answer as a new plain-text message in the thread with no buttons. When
`TOKEN_AGENT_RELAY_UPDATE_URL` is unset, the agent updates the message via
plain-text `chat.update` with no buttons and no new-message fallback
([Asking the agent](using.md#what-you-see)).

### PodMonitor

Kubernetes Prometheus Operator resource telling Prometheus how to scrape
metrics directly from matching pod ports without a `Service`
([Operating it](operating.md#prometheus-metrics-opt-in),
ADR 0074).

### Private app

Rocket.Chat app installed by upload rather than the Marketplace; requires a
workspace licence that permits private apps
([Deploying](deploying.md#check-this-first)).

### Prometheus and `rate()`

Metrics scraper and its per-second counter rate function
(Operating it).

### Prune backstop

Mastra's cleanup of old memory at twice the retention period, catching anything
the hourly sweep missed
([How it works](how-it-works.md#mechanisms-and-their-defaults)).

## R

### `redactPrompt`, redaction and `[redacted_email]`

Replacing email addresses with `[redacted_email]` in tool results and again in
`redactPrompt` right before any model request leaves
([Security](security.md#what-reaches-the-model)).

### Registered workspace

A workspace connected to Rocket.Chat Cloud; registering moves a Community
workspace to the free Starter plan, whose licence allows private apps
([Deploying](deploying.md#check-this-first)).

### Registry file

The JSON file the operator keeps on the engine host (`TOKEN_AGENT_REGISTRY`)
listing the agents the engine runs, each with its rooms, askers, tools,
skills, model route and token file; re-read on `SIGHUP` or a signed
`POST /reload`
([Add an agent with the registry file](deploying.md#add-an-agent-with-the-registry-file)).

### Retention and sweep

How long data is kept (default 30 days memory, 365 days access ledger) and the
hourly job deleting older rows
([How it works](how-it-works.md#mechanisms-and-their-defaults)).

### Run

One question's execution from admission to answer (240 s default deadline;
[How it works](how-it-works.md#mechanisms-and-their-defaults)).

### Run deadline

Maximum runtime for one question, 240 seconds by default and settable per
agent up to the host's value; a run still going then ends with a timeout
line, after what it found so far when it found something
([How it works](how-it-works.md#mechanisms-and-their-defaults)).

### Run slot

One concurrent run capacity unit (defaults on the token engine: 4 in flight
across the host, 2 in flight and 4 queued per agent); when full, new questions
are refused as busy ("This agent is busy right now. Try again in a moment.";
[How it works](how-it-works.md#mechanisms-and-their-defaults)).

## S

### Sandbox runner

An optional sibling service (`service/sandbox-runner/`) that runs an agent's
commands and agent browser ([offline by default](#offline-browser)) in
hardened boxes with no network by default, over a signed internal connection.
On Docker Compose installs where the operator explicitly enables internet
access and an administrator grants it for the agent (plus a connector data zone
with `--sandbox` for connector agents), commands (in temporary `/tmp` scratch
storage) and interactive browser sessions can reach scoped public HTTPS sites;
file previews stay offline
([Sandboxed commands](security.md#sandboxed-commands-opt-in)).

### ServiceMonitor

Kubernetes resource telling Prometheus how to scrape metrics
([Operating it](operating.md#prometheus-metrics-opt-in)).

### SIGTERM and stop grace period

`SIGTERM` tells the token engine to stop taking new questions immediately,
abort running answers immediately, wait up to the 15-second work-settle
deadline, persist token state, flush pending usage writes, release the
ownership lock, and exit; stop grace period is how long Docker or Kubernetes
waits before sending `SIGKILL` ([Operating it](operating.md#stopping)).

### Skill

Written task procedure read via `skill`, `skill_search`, and `skill_read`,
loaded either from the deployment's mounted skills source
(`AGENT_CORE_SKILLS_DIR`) or, where supported in `hybrid` or
`postgres-primary` mode, from optional admin skill packages installed via the
CLI or admin API for admin agents. An agent uses a skill only while it has what
the skill needs; otherwise the skill stays selected and unavailable (`greyed`)
with the reason and who can help, while the agent keeps answering other
questions without it ([How it works](how-it-works.md#what-it-can-read),
[Skills](operating.md#skills)).

### Slash command

Command typed after `/` in Rocket.Chat, such as `/agent`
([Asking the agent](using.md)).

### SRE

Site reliability engineering team operating Kubernetes infrastructure.

### Standing approval

A per-person rule created when someone clicks **Approve for this thread**
or **Always in this room** on an approval card, letting the same kind of call
run again without another card until expiry or withdrawal: new saves to the
room's shared folder, sandboxed commands, or a connector tool. It never waives
deletes or edits to existing room files
([Security](security.md#agent-files-and-approval-cards)).

### Starter plan

Free plan for registered Rocket.Chat workspaces; allows private apps
([Deploying](deploying.md#check-this-first)).

### StatefulSet

Kubernetes controller running a fixed number of pods with stable names, used on
Kubernetes for single-replica Postgres beside a single-replica token engine
`Deployment` with `strategy: Recreate`.

### Step

One model call inside a run (40 steps max by default, settable per agent up
to the host's value; a run that needs more ends with the step limit line;
[Configuration](configuration.md#service-settings)).

### Supersede

Replace a settled ADR with a newer ADR naming the old one.

## T

### Tag

Git commit label (for example `vX.Y.Z`) or Docker image label
([Build from source](deploying.md#build-from-source)).

### Target

Named workspace or engine target saved locally for `--target <name>`
([Operating it](operating.md#the-agent-core-cli)).

### Team and team folder

Template folder `teams/<team>/` holding instructions, tools, skills pin,
persona, and app identity ([Configuration](configuration.md)).

### Thread

Reply chain under one Rocket.Chat message; the bot answers in a thread, and one
thread is one remembered conversation ([Asking the agent](using.md)).

### Token

Text unit used by AI models, roughly a short word or part of one; model cost is
charged per token ([Model usage](operating.md#model-usage)). Not the
[token engine](#token-engine).

### Token engine

The backend service that runs every agent. "Token" here means the access token
each agent's bot user signs in with, not the text [tokens](#token) a model is
billed for ([How it works](how-it-works.md)).

### Tool and tool catalogue

Read-only data capability in `service/tools/catalogue.ts`, off until enabled
([How it works](how-it-works.md#what-it-can-read)). Optional per-agent working
files are enabled separately through the `workspace_files` switch.

## U

### Unverified citation

Link or reference neither returned by a tool nor written by the asker, marked
_(unverified)_ ([Asking the agent](using.md#how-the-answer-is-checked)).

### `userKey` and keyed hash

One-way keyed hash of a person's user ID used to count question limits without
storing raw user IDs
([How it works](how-it-works.md#mechanisms-and-their-defaults)).

## W

### Working files (`workspace_files`)

Opt-in per-agent folders on the engine's `agent_files` volume (one folder per
conversation thread and one shared `_room` folder per room), guarded by a
real-path fence, scrubbing, and Rocket.Chat approval cards
([Asking the agent](using.md#working-files-and-approval-cards),
[Security](security.md#agent-files-and-approval-cards)).

### Workspace administrator

A person with the Rocket.Chat `admin` role. Decides which agents exist and
what they do; the [operator](#operator) runs the service they run on
([How agents are set up](deploying.md#how-agents-are-set-up)).

## Z

### ZDR

Zero data retention: provider promise not to keep requests after answering,
requested by default on OpenRouter
([Security](security.md#what-reaches-the-model)).
