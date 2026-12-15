# How it works

This guide is for administrators, operators, and contributors who want to see
how `agent-core` works under the hood. Use it to trace a question end to end,
check the canonical list of built-in tools, and review runtime defaults and
known limits. Terms in links are in the [glossary](glossary.md).

agent-core has these parts:

- **The Agent Core relay app** (`tools/token-app/`): forwards the
  [slash command](glossary.md#slash-command) and the Retry, thumbs, and
  approval card buttons (`0.1.5` or later) to the engine, signed, handles
  private status checks (`/agent <alias> status` and `/<shortcut> status`,
  `0.1.6` or later), updates an agent's own answer in place when the engine
  asks (`POST /update`), tells eligible people privately where an agent works
  on room refusals (`/agent` and `POST /notify`, `0.1.3` or later) and when a
  live @mention waits or is refused as busy or under a question limit
  (`POST /notify`, `0.2.2` or later), and answers
  signed asker-role checks (`POST /asker-roles`, `0.1.4` or later, adding
  `federated` in `0.1.6` for offline status checks) using its existing
  `user.read` permission so bots never need `view-full-other-user-info`. It
  never posts a message of its own ([its README](../tools/token-app/README.md)).
- **The token engine** (`service/token-agent/`): one Node program
  (`service/main.ts` -> `service/token-agent/main.ts`) running multiple token
  [agents](glossary.md#agent) on [Mastra](glossary.md#mastra) across one or
  more configured [model routes](glossary.md#model-route), with Postgres
  memory, access ledger, votes, daily spend caps, and optional per-agent
  working files. Each route names its provider: `openrouter`, `openai` and
  `groq` have fixed addresses in code (`service/model-destinations.ts`), and
  any other OpenAI-compatible provider sends only to the address the operator
  sets ([Model](configuration.md#model)).
- **The admin listener** (`service/admin/`, optional): the engine's admin API,
  on its own port. It is off unless `TOKEN_AGENT_ADMIN_MODE` is `hybrid` or
  `postgres-primary`. The operator signs in with the root token, which can do
  everything, including issuing more bearer tokens. An issued token does only
  what its scopes allow, such as revoking tokens (`operator:admin`) or
  reviewing thumbs-down answers (`read:ops`, and `write:quality` to record
  triage). The admin API can create, edit, and remove its own agents (agents
  from the registry file or Rocket.Chat's Agents page are edited at their
  source), and so can `/agent-admin` in Rocket.Chat with relay `0.4.0` or
  later (earlier relays only show them). Every change
  through the admin API is written to an audit log in Postgres
  (ADR 0079,
  [How agents are set up](deploying.md#how-agents-are-set-up),
  [Agents through the admin API](operating.md#agents-through-the-admin-api)).
- **The sandbox runner** (`service/sandbox-runner/`, optional): a sibling
  service that runs an agent's approved commands and agent browser in
  isolated boxes with no network by default, plus optional operator-scoped
  HTTPS access on Docker Compose while file previews and Kubernetes stay
  offline ([Optional sandboxed commands](#optional-sandboxed-commands-adr-0071)).
- **Templates and agent records** (`teams/<team>/` such as
  `teams/default-seat/`, plus agent records from `TOKEN_AGENT_REGISTRY`,
  Rocket.Chat's Agents page, or
  [the admin API](operating.md#agents-through-the-admin-api)):
  instructions, tools, skills, and persona
  ([Configuration](configuration.md)). An agent id is used once: the engine
  records every id it has run in Postgres (`token_agent_ids`,
  `service/token-agent/agent-ids.ts`) and never gives a used id to a new
  agent, across restarts.

See [agent builder contract](agent-builder-contract.md) for the wire messages
and records.

Operators can also register external HTTPS MCP servers and approve their
read-only tools ([Connectors](connectors.md)). With connector
actions on (`TOKEN_AGENT_CONNECTOR_ACTIONS`, off by default), their other
tools run through the approval gate: `free-read` tools run without a card,
`ask-once` tools pause on a fresh card every time, and `ask` and `routine`
tools pause unless covered by an allowed per-person standing approval
([Connector actions and approval cards](connectors.md#connector-actions-and-approval-cards)).

## One question, end to end

Each token agent is a Rocket.Chat bot user that holds a personal access
token. `service/token-agent/main.ts` runs many of them in one process, with
the engine's model, tools, memory, and answer checks.

This flow shows the successful configured-relay path
(`TOKEN_AGENT_RELAY_UPDATE_URL` set):

```mermaid
flowchart TD
    ask["Person asks in Rocket.Chat"]
    direct["Bot token hears mention or DM"]
    relay_in["Agent Core relay app sends signed POST /relay"]
    admit["Token engine checks asker roles via POST /asker-roles if needed, room, limits, and claim"]
    open["Token engine posts opening working message"]
    work["Token engine calls model providers, read-only tools, file tools, or connector tools"]
    step{"While the run works"}
    card["Relay app shows approval card via signed POST /update"]
    decision["Approver clicks Approve or Deny and relay sends signed POST /relay"]
    verify["Token engine verifies approver and args digest"]
    progress["Paced progress edit via signed POST /update"]
    check["Token engine checks links and citations"]
    final["Relay app replaces working message via signed POST /update"]

    ask -- "Mention or DM" --> direct
    ask -- "/agent or Retry" --> relay_in
    direct --> admit
    relay_in --> admit
    admit --> open
    open --> work
    work --> step
    step -- "Delete, room save, or carded connector call" --> card
    card --> decision
    decision --> verify
    verify --> work
    step -- "Progress update" --> progress
    progress --> work
    step -- "Answer ready or deadline" --> check
    check --> final
```

Delivery alternatives (`service/token-agent/live-message.ts`,
`service/token-agent/reply-sink.ts`):

- **No relay configured (`TOKEN_AGENT_RELAY_UPDATE_URL` unset):** both progress
  edits and the final answer update the opening message directly via bot-token
  `chat.update` (plain text, no buttons).
- **Relay progress update fails:** only later progress updates switch to direct
  bot-token `chat.update`.
- **Final answer with a configured relay:** the engine still tries the
  configured relay's signed `POST /update` (even after an earlier progress
  failure) and, if that final attempt fails, posts the answer as a new
  plain-text message in the thread with no buttons.

Thumbs votes also travel through `POST /relay`, write directly to Postgres
(`service/token-agent/feedback.ts`), and return without running the model.

### Access and refusal order

This flowchart shows admission for an active listening agent after early
agent-state (`draft`, `disabled`) and known-identity refusals, when a role
source is configured (such as the Agent Core relay app's `POST /asker-roles`;
without a role source, standalone `TOKEN_AGENT_MISSING_ROLES_POLICY` defaults
to `allow-without-roles`, leaving guests and REST-created bots unfiltered
unless set to `refuse`). Checked in `service/token-agent/presence.ts`,
`service/token-agent/authority.ts`, and `service/token-agent/policy.ts`:

```mermaid
flowchart TD
    roles{"Asker roles available?"}
    noRoles["Unavailable, role check failed"]
    asker{"Asker allowed and not excluded?"}
    noAsker["Silent on mention or refuse /agent"]
    room{"Room allowed and bot joined?"}
    hint["Send one private room hint if visible"]
    admit{"Slots, limits and claim ok?"}
    busy["Refuse as busy or rate limited"]
    dup["Already received as duplicate"]
    route{"Model route healthy and within cap?"}
    noCap["Refuse as daily limit or unavailable"]
    run["Re-check scope and run answer"]
    roles -- "No" --> noRoles
    roles -- "Yes" --> asker
    asker -- "No" --> noAsker
    asker -- "Yes" --> room
    room -- "No" --> hint
    room -- "Yes" --> admit
    admit -- "Busy or limit" --> busy
    admit -- "Duplicate" --> dup
    admit -- "Allowed" --> route
    route -- "No" --> noCap
    route -- "Yes" --> run
```

1. **Hearing the question:** an agent hears mentions and direct messages live
   through its token (`stream-room-messages` on `__my_messages__`) and catches
   up each room after a reconnect. Because Rocket.Chat's `bot` role holds
   `view-c-room`, each agent's `__my_messages__` DDP stream receives every
   message posted in every ordinary public channel of the workspace;
   `service/token-agent/presence.ts` drops live non-DM messages that do not
   mention that bot in memory before any claim, cursor update, or model call,
   with nothing stored in Postgres, logged, or sent to a model provider (a join
   or leave system event on any streamed room clears the room cache, and a
   message without a room type refreshes the bot's own subscription list, but
   neither stores, logs, or forwards any message text). On reconnect, catch-up
   reads only the agent's allowed rooms that the bot has joined (skipping
   unjoined public channels); for unmentioned messages it records only the
   fetched message count and newest cursor timestamp without copying text, while
   eligible missed mentions and DMs still follow the normal answer path. A slash
   command or a button click reaches the relay app, which sends it to the engine
   signed with the relay secret.
2. **Access check (asker before room):** the agent checks the person before
   the room against its rules each time an event arrives and again when a
   queued answer starts
   (ADR 0030). Because a bot
   token's `users.info` call omits `roles` for other users under default
   Rocket.Chat permissions, the engine resolves asker roles down a 3-step
   ladder (`service/token-agent/relay-roles.ts`): (a) use `users.info` directly
   when it carries a `roles` array; (b) otherwise, when a relay roles URL is
   configured (explicitly or derived from `/update` or `/notify`), call the Agent
   Core relay app's signed `POST /asker-roles` (requires relay `0.1.4` or
   later; failing closed with `asker-roles-unavailable` on error, never
   bypassed by `TOKEN_AGENT_MISSING_ROLES_POLICY`); (c) only when no relay
   roles URL is configured, apply `TOKEN_AGENT_MISSING_ROLES_POLICY`
   (`allow-without-roles` default with a loud startup warning, or `refuse`).
   Unauthorized users are refused on asker scope (staying silent on mentions)
   and never learn where an agent works. When an eligible person mentions a
   live default-mode agent in a channel or private group the bot is not in, the
   engine asks the Agent Core relay app (`POST /notify`, at most once a minute
   per agent and person) to tell only that person that the agent is not in the
   room yet and anyone who can add members there can add it. When **Only these
   rooms** is on, or when the room type is disallowed (such as a DM to a
   `channels_only` agent) or the asker DMs a restricted agent whose listed
   rooms they do not belong to (`asker-no-allowed-room`), the relay shows one
   private line naming where the agent works, posting nothing to the room;
   if no visible room and no DM remain (`no-visible-destination`), live asks
   stay silent. `/agent` room refusals (and DM `asker-no-allowed-room`) show
   the same private line (keeping the opening refusal sentence alone when
   nothing visible can be named, without leaking private group names). Allowed
   events are claimed once in Postgres, so two copies never answer the same
   message.
3. **Agent run, optional approval pause, and answer checks:** the agent loads
   needed skills, calls enabled read-only tools (and, when **Files** is on,
   fenced workspace file tools), pauses on a Rocket.Chat approval card before
   any file delete or unwaived room-folder save, and passes the answer through
   citation and link checks against tool results and the person's words
   ([How the answer is checked](using.md#how-the-answer-is-checked)).
4. **Answer:** the agent posts the answer in the thread as its bot user. An
   update to that answer goes through the relay app, which changes only a
   message that agent's bot user wrote
   ([How an update is checked](../tools/token-app/README.md#how-an-update-is-checked)).

## Agent places and dynamic handover

A [place](glossary.md#place-and-dynamic-places) is one running slot on a token
engine where an AI agent lives. Each place has its own Rocket.Chat bot account,
allowed rooms, conversation memory, and spending history, tagged internally
with a permanent short ID (`seatId`). When an agent is deleted, the engine
writes a retirement tombstone in `<schema>.token_agent_retired` before draining
the agent or removing its token file, so a retired ID can never be reused and
old memory, votes, or approvals can never mix into a new agent.

With dynamic places enabled (`TOKEN_AGENT_CLAIMED_TOKENS_DIR` and a `1.8.0`
Agents page), creating an agent on the Agents page provisions its bot account
and hands the engine a one-time RSA-OAEP-sealed personal access token
automatically, without hand-listed `freeSeats` or an engine restart. The engine
verifies on `/api/v1/users.info` that the bot account is active and holds only
approved bot roles (`bot` by default; `admin` is always refused), writes the
token durably as `0600` `<seatId>.token` alongside a transient `<seatId>.ack`
sidecar, and acknowledges the claim outside the shared page-read pause.

Privileged workspace admins can adjust an engine's place limit live over report
contract `1.8.0` with no file edit and no engine restart, bounded by any
operator ceiling (`TOKEN_AGENT_MAX_AGENTS`) and report size caps; the admin
model-route picker limit (`limits.maxModelRoutes`) is echoed in
`capacity.maxModelRoutes` for the Agents page picker, while engine route
trimming and reload refusal follow `peerLimits.maxModelRoutes` and
`TOKEN_AGENT_MAX_MODEL_ROUTES`. Lowering a limit only stops new places from
being created; running agents stay up and keep their files and approvals.
Deleting an agent keeps its `release-complete` row in reports (and replayed
across restarts) while still listed in `tokenClaims` or reply `heads`, then
acknowledges (`release_acked_at`) and prunes the seat after a `2xx` report once
absent from both, freeing a spot for a new agent with a fresh ID
([Dynamic places and engine ceilings](configuration.md#dynamic-places-and-engine-ceilings),
ADR 0075).

## Mechanisms and their defaults

| Mechanism | What happens |
| --- | --- |
| Relay signing (`service/signing.ts`) | Bidirectional HMAC-SHA256 of `<unix seconds>.<exact body>` keyed by the relay secret (`TOKEN_AGENT_RELAY_SECRET_FILE` / `relay_secret`) for `POST /relay`, `POST /reload`, `POST /v1/usage`, `POST /v1/entry-check`, the relay app's `POST /update`, `POST /notify`, and `POST /asker-roles`, and the Agents page server's call to the relay app's `POST /entry-check` (`0.2.1` or later). Rejects bad signatures and timestamps outside the 5-minute default clock skew (`maxSkewSeconds = 300`). |
| Replay protection and claims | In-memory UUID nonce caches kept for twice the 5-minute signature window (10 minutes) on engine `/relay`, `/reload`, `/v1/usage`, and `/v1/entry-check` (`service/token-agent/ingress.ts`) and relay `POST /update`, `POST /notify`, `POST /asker-roles`, and `POST /entry-check` (`tools/token-app/`), monotonic `seq` ordering and `final: true` fencing per message on `POST /update`, a 60-second per-agent, per-person cooldown on both the engine and relay for `POST /notify` room hints (per outcome for its queued, busy and limit notices), and atomic per-agent event claims in Postgres (`service/token-agent/state.ts`) so two copies never answer the same message. |
| Asker role lookup (`service/token-agent/relay-roles.ts`) | 3-step ladder: (a) `users.info` when it returns a `roles` array; (b) configured Agent Core relay app `POST /asker-roles` (`0.1.4` or later; 3,000 ms timeout, 30-second user cache, never bypassed by `TOKEN_AGENT_MISSING_ROLES_POLICY`); (c) standalone `TOKEN_AGENT_MISSING_ROLES_POLICY` (`allow-without-roles` default with startup warning, or `refuse`). With the relay configured, the engine self-probes `POST /asker-roles` at startup with an active bot user ID (rotating across active bots if one stops) and re-probes every 30 seconds while failing. On failure (or cache miss during an outage), it logs one transition warning, keeps `/healthz` HTTP `200` with `roleSource: "relay"` and `roleLookup: { state: "failing", since, reason }`, reports listening agents to the Agents page as `availability: "unavailable"`, `reason: "asker-roles-unavailable"`, plus `advice` on report contract `1.3.0+` (with zero contract bump), stays silent on live asks while advancing the room cursor so no delayed surprise reply runs later, and answers `/agent` (and Retry or votes) with the generic unavailable notice. Recovery clears via a 30-second re-probe or any successful live lookup. |
| Run deadline | 240 seconds from acceptance (`AGENT_CORE_RUN_DEADLINE_SECONDS`); aborts the model call and reports a timeout on expiry. |
| Direct posting and live updates | Each agent posts an opening working message as its bot user. When `TOKEN_AGENT_RELAY_UPDATE_URL` is configured, the engine updates that message in place via the relay app's signed `POST /update` with live progress steps and checked drafts, and falls back to posting a new plain-text message in the thread (with no buttons) if the final in-place relay update fails (`service/token-agent/live-message.ts`). When `TOKEN_AGENT_RELAY_UPDATE_URL` is unset, the agent updates the message via plain-text `chat.update` through its bot token; `chat.update` failures return HTTP 502 (`service/token-agent/reply-sink.ts`) for delivery retry and do not fall back to posting a new message, so a persistent plain-update failure can leave the working message unchanged. Interactive 👍 / 👎 vote buttons (stored in Postgres via `service/votes.ts`, up to 60 clicks/hour per person) and a **Retry** button on retriable answers (mentions and direct messages) require both `TOKEN_AGENT_RELAY_APP_ID` and a working configured `TOKEN_AGENT_RELAY_UPDATE_URL` (with the installed token relay app); plain-text delivery renders text only with no buttons. |
| Concurrency and order | Defaults of 4 in-flight runs across the host (`maxInFlight`), 2 in flight (`maxInFlightPerAgent`) and 4 queued (`maxQueuedPerAgent`) per agent (`service/token-agent/model.ts`); anything beyond is refused as busy. Turns within one thread run sequentially. A live @mention that waits for a slot or an earlier turn, or is refused as busy, gets one private relay notice ([Queued, busy and limit notices](../tools/token-app/README.md#queued-busy-and-limit-notices-post-notify-022)). |
| Question limits | Defaults of 2 running/waiting, 20/hour, and 100/day per person per agent, counted in Postgres under keyed hash `userKey` derived from `TOKEN_AGENT_PERSON_KEY_FILE` (or the relay secret when unset; ADR 0039). A live @mention refused under them gets one private relay notice, as for busy. |
| Memory | Scoped Mastra key `token-<agentId>-rc-<threadId>` (`service/token-agent/presence.ts`) in Postgres so agents answering in the same thread never share memory; the agent sees the last 40 messages. The cap is Mastra's `lastMessages` (`service/agent.ts`), which Mastra marks deprecated in favour of the token budget `messageHistory`; that budget counts tokens, not messages, so the engine sets both: `messageHistory` trims history to the prompt budget and `lastMessages` keeps the 40-message cap. |
| Access ledger | Every credentialed tool call (Jira, GitHub, Rocket.Chat token reads, MCP connectors) writes to `agent_core_access_ledger` (asker user id/username, tool, credential label, record refs, outcome, never content) before the model sees the result. Credentialed requests outside a tool call or without an asker are never sent; failed writes withhold the result. `ledgerSweeper` (`service/ledger.ts`) deletes rows older than `AGENT_CORE_LEDGER_RETENTION_DAYS` across every agent in the schema at startup and hourly, skipping overlapping ticks, logging `ledger-swept` or `ledger-sweep-failed`, and stopping cleanly before lock, storage, and pool close (ADR 0047, [Operating it](operating.md#access-ledger)). |
| Retention | Threads idle for `AGENT_CORE_MEMORY_RETENTION_DAYS` (default 30), votes older than `AGENT_CORE_VOTES_RETENTION_DAYS` (default `max(AGENT_CORE_MEMORY_RETENTION_DAYS, 90)`), vote triage rows past `AGENT_CORE_VOTES_RETENTION_DAYS + 7`, daily quality/capability rollups past 400 days, access ledger rows older than `AGENT_CORE_LEDGER_RETENTION_DAYS` (default 365), and (when files are enabled) expired approval cards and idle thread folders older than `TOKEN_AGENT_WORKSPACE_RETENTION_DAYS` (default 30; `_room` is never swept) are swept at startup and hourly (`memory-swept`, `votes-swept`, `quality-stats-swept`, `ledger-swept`, and `workspace-swept` counts only), with Mastra's prune backstop for memory at twice `AGENT_CORE_MEMORY_RETENTION_DAYS` (ADR 0036, ADR 0047, ADR 0070, ADR 0078). |
| Agent files and approval cards (`service/workspace/`, `service/token-agent/approval.ts`) | Opt-in per host (`TOKEN_AGENT_WORKSPACE_ROOT` with `TOKEN_AGENT_RELAY_UPDATE_URL`, `TOKEN_AGENT_RELAY_APP_ID`, and relay `0.1.5` or later) and per agent (`workspace_files`, off by default). Stores thread folders and shared `_room` folders on the `agent_files` volume (500 MiB room cap, 10 MiB max read, 30-day idle thread sweep, `_room` never swept) and tracks cards and standing rules in `workspace_actions` and `workspace_standing_approvals` (`24`-hour default card expiry, `1,500`-byte default preview). Real-path fence, once-only delete approvals, single-use `args_sha256` + `offered_scopes`, and scrubbing + untrusted wrapping never switch off ([Security](security.md#agent-files-and-approval-cards)). |
| Daily spend book, route caps, and OpenRouter key ceiling | In `<schema>.token_agent_spend` (`service/token-agent/accounting.ts`), each budgeted turn reserves its worst-case `turnReserveNanoUsd` hold on the agent row, `_host`, and (on a `priced` route) `_route:<routeId>`, charges each model call's priced nano-USD cost as it is recorded, and settles the hold after flushing usage (keeping the hold as spent on a store write error or crash; a priced call that reports no usage or no input tokens is charged one turn's hold as an estimate). On an `unmetered` route, turn admission checks that at least one call remains under its daily call cap (`dailyCallCap` in a routes document or `AGENT_CORE_MODEL_DAILY_CALL_CAP`) on `_route_calls:<routeId>`, and `gatedModel` (`service/model-route.ts`) atomically reserves one call before every individual provider request (every step and retry) and marks it spent once the request ends; hitting the cap before a turn or mid-turn returns the team's daily-limit reply (`lines.spendLimit`, `"This agent has reached its usage limit for today. Please try again tomorrow."`). `unmetered` and `local` routes charge `0` nano-USD against dollar budgets while still recording full token and call counts. When `TOKEN_AGENT_KEY_READ_SECONDS` is set on OpenRouter-native routes (grouped per distinct key file in multi-route mode unless `openRouterKeyCeiling` is `false`), the engine polls OpenRouter's `GET https://openrouter.ai/api/v1/key` ceiling (`service/token-agent/key-ceiling.ts`) against the host daily budget or the route daily USD cap(s); when no enabled route polls OpenRouter, key-ceiling polling is skipped (`token-agent-key-ceiling-skipped`, `reason: "no-openrouter-route"`) and Postgres caps alone apply. |
| Model route health and unpaid recovery | If a provider answers a model call with HTTP `401`, or with HTTP `403` confirmed by the route's unpaid probe returning `401` or `403` (run outside the model-send context), the engine marks that route `unavailable` (`reason: "route-auth-failed"`, logging `token-agent-model-route-unavailable`) and never silently fails over to another provider (`service/token-agent/route-health.ts`, `service/token-agent/model-routes.ts`). Non-auth `403` responses (whose unpaid probe returns `200`), HTTP `402`, HTTP `429`, and local daily caps stay on their own paths and never trigger `route-auth-failed`. A multi-route key file that cannot be read marks only that route `unavailable` (`reason: "route-key-unreadable"`) while healthy sibling routes keep serving. While a route is unavailable (`route-auth-failed`, `route-key-unreadable`, or OpenRouter key-ceiling paused `model-route-unavailable`), new turns for agents on that route refuse before any model call, the route leaves `catalogue.modelRoutes` on Agents page reports (keeping its `setup.modelRoutes` row with `capLabel: "unavailable"` on contract `1.4.0+`), and `/healthz` stays `200` (`ok: true`) while another configured route remains available and reports `503` (`ok: false`) when every configured route is unavailable. Every 30 seconds (`KEY_FILE_CHECK_MS`), the engine runs a local check on every key-file route (`apiKeyFile` or `AGENT_CORE_MODEL_API_KEY_FILE`): `stat`-only on healthy routes (no network traffic) and local retry on `key-unavailable` routes, while recovering a previously unreadable OpenRouter route with key-limit polling configured can initialize its key ceiling with an unpaid `GET /api/v1/key` read; while `route-auth-failed`, an unpaid bodyless `GET` probe runs on backoff (`30`, `60`, `120`, `240`, then repeating `300` seconds, each +/-10% jitter, zero model calls spent), re-reading a changed key file before each attempt; HTTP `200` clears the fault (`token-agent-model-route-recovered`), and `SIGHUP` or signed `POST /reload` re-reads changed routes/key files and probes immediately. |
| Dynamic agent places and report limits (`service/token-agent/places.ts`, `service/token-agent/place-store.ts`) | Dynamic places and live limits over report contract `1.8.0`, with `RETIRE_HEADROOM = 5` rows reserved and at most `5` new claims per cycle (see [Dynamic places and engine ceilings](configuration.md#dynamic-places-and-engine-ceilings) and ADR 0075 for defaults, ceilings, and load-proof requirements). Fenced Postgres tables `token_agent_retired`, `token_agent_bindings`, and `token_agent_peer_state` initialize under an early `owner.fence()` before the first claim or report. Write-ahead tombstones stop removed seats even on Postgres write errors (via non-destructive `retired-store-unavailable` pause), replay `release-complete` across restarts while listed, and stamp `release_acked_at` (`markAcked`) to prune released seats after a `2xx` report once absent from `tokenClaims` and reply `heads`. Oversized reports degrade in four tiers (`fitReport`): removal rows stay ahead of claimed seats and have detail stripped first, and are capped too (`removing` before `release-complete`, rotated by `seatId`) if removal rows alone exceed the caps, setting `seatsTruncated: true` on `1.8.0` whenever any claimed or removal row is omitted (with a final oversize guard if even an empty seat list exceeds `maxBytes`). |

## The footer's check mark

The rendered footer starts with plain `✓` because Rocket.Chat draws `✅` too
large in small footer text; the underlying message text (notifications, search,
Copy) keeps `✅ Done · …`.

## What it can read

This section is the canonical list of built-in tools. Every agent gets Mastra's
three skill tools (`skill`, `skill_search`, `skill_read`) for its
[pinned skills](glossary.md#pinned-skill-and-skills-pin), its enabled read-only
source tools from `service/tools/catalogue.ts`, `about_me` (always on), and
optionally working file tools when **Files** (`workspace_files`) is ticked.
Catalogue tools are off until enabled for an agent, and none of the catalogue
tools writes.

| Tool | Reads | Credential / requirement |
| --- | --- | --- |
| `rocketchat_thread_read` | Messages and file metadata (id, name, type, size) of a thread in the origin room | Bot personal access token (scoped room and asker fence in `service/token-agent/scoped-read.ts`) |
| `rocketchat_room_read` | Recent messages from a listed Rocket.Chat room ([Reading listed rooms](security.md#reading-listed-rocketchat-rooms)) | Bot personal access token (listed public channels only; room fence in `service/token-agent/room-read.ts`) |
| `rocketchat_room_search` | Literal-term search across listed Rocket.Chat rooms ([Reading listed rooms](security.md#reading-listed-rocketchat-rooms)) | Bot personal access token (listed public channels only; room fence in `service/token-agent/room-read.ts`) |
| `rocketchat_attachment_read` | A file posted in the thread, or on the asking message and the asker's file-only messages right after it, whose name, type and id the question lists ([Reading listed rooms](security.md#reading-listed-rocketchat-rooms)): text files, documents (PDF, Word, Excel), emails, log bundles (decoded and redacted whole before 12 KB redacted-text windowing via `textBytes`; archive file list then entry), and screenshots when `"images": true` and the agent's model reads images ([Images for Agents page agents](configuration.md#images-for-agents-page-agents)); refused when `"attachments": false` | Bot personal access token (scoped room and thread fence in `service/token-agent/scoped-read.ts`) |
| `github_search_issues` | Issues and pull requests in allowed repositories | `AGENT_CORE_GITHUB_REPOSITORIES`; GitHub token in `token` mode; none in `public` mode |
| `github_read_issue` | One issue or PR, linked PRs, and comments | `AGENT_CORE_GITHUB_REPOSITORIES`; GitHub token in `token` mode; none in `public` mode |
| `github_search_releases` | Searches notes of up to 300 newest releases for text, or reads an exact tag (8,000 chars per tag-read page) | `AGENT_CORE_GITHUB_REPOSITORIES`; GitHub token in `token` mode; none in `public` mode |
| `github_latest_releases` | GitHub Latest release, newest stable releases, and pre-releases | `AGENT_CORE_GITHUB_REPOSITORIES`; GitHub token in `token` mode; none in `public` mode |
| `github_search_code` | Source code in an allowed repository | `AGENT_CORE_GITHUB_REPOSITORIES`, `AGENT_CORE_GITHUB_TOKEN` |
| `github_read_file` | A file from an allowed repository at a tag, commit, or branch | `AGENT_CORE_GITHUB_REPOSITORIES` (public repositories only) |
| `github_compare` | Commits and changed files between two tags or commits of an allowed repository (optional path filter) | `AGENT_CORE_GITHUB_REPOSITORIES`, `AGENT_CORE_GITHUB_TOKEN` |
| `github_list_dir` | Folder entries in an allowed repository at a tag, commit, or branch | `AGENT_CORE_GITHUB_REPOSITORIES`, `AGENT_CORE_GITHUB_TOKEN` |
| `docs_search` | Indexes of public Rocket.Chat documentation only (docs, developer docs, handbook, forums; a customer's own documentation needs a connector) | None |
| `docs_read` | One page from public Rocket.Chat documentation only (docs, developer docs, handbook, forums; a customer's own documentation needs a connector) | None |
| `weather_get` | Public weather forecasts from MET Norway (`api.met.no`) by lat/lon | `AGENT_CORE_WEATHER_CONTACT` |
| `web_search` | Public web search via configured provider (`searxng`, `brave`, `tavily`; off when `none`): untrusted titles, URLs, descriptions | `AGENT_CORE_WEB_PROVIDER` (and provider key if needed) |
| `jira_search` | Jira issues matching JQL (key, summary, status, priority, assignee, updated, type, project, link) | `AGENT_CORE_JIRA_URL`, `AGENT_CORE_JIRA_EMAIL`, `AGENT_CORE_JIRA_API_TOKEN` |
| `jira_read_issue` | One Jira issue by key with description text and latest comments | `AGENT_CORE_JIRA_URL`, `AGENT_CORE_JIRA_EMAIL`, `AGENT_CORE_JIRA_API_TOKEN` |
| `about_me` | Running release facts: versions, tools, skills, limits, recent changes ([Asking the agent](using.md#asking-the-bot-about-itself)) | Always on |

The shipped `teams/default-seat/team.json` enables all 18 read-only catalogue
tools in the table above (aside from the always-on `about_me` tool) as the host
ceiling, while a registry entry with no `profile` or `profile.tools`
starts with no external tools (`defaultRegistryTools` in
`service/token-agent/model.ts`) plus `about_me`. `"attachments"` defaults to
`true`; `"images"` defaults to `false`, and the default seat template sets it
to `true`, so an agent there reads images when its model can
([Security](security.md#what-reaches-the-model)). The engine refuses to start
an agent when an enabled tool lacks required settings
([Configuration](configuration.md)). See [GitHub](configuration.md#github) for
`token` vs `public` mode and [Turning on Jira](operating.md#turning-on-jira)
for Jira setup.

### Optional agent file tools (`workspace_files`)

`workspace_files` is a per-agent switch (`service/tools/catalogue.ts`, off by
default and never part of a team template's tool list). When the host sets
`TOKEN_AGENT_WORKSPACE_ROOT` (with the Agent Core relay app `0.1.5` or later)
and an agent ticks **Files** (and its connector data zone allows memory), each
run binds Mastra's 8 contained filesystem tools (`mastra_workspace_read_file`,
`mastra_workspace_write_file`, `mastra_workspace_edit_file`,
`mastra_workspace_list_files`, `mastra_workspace_delete`,
`mastra_workspace_file_stat`, `mastra_workspace_mkdir`,
`mastra_workspace_grep`) plus up to 3 bridge tools:

- `workspace_pull_attachment`: copies a UTF-8 text attachment from the current
  thread into the thread folder, redacted whole before saving (omitted when a
  connector data zone sets `rooms: none`).
- `workspace_post_file`: posts a file from the thread folder or `../_room` back
  into the current thread.
- `workspace_withdraw_room_approval`: withdraws the asker's standing room-save
  approvals for this agent in this room (bound only when the room folder is in
  reach).

See [Asking the agent](using.md#working-files-and-approval-cards) and
[Security](security.md#agent-files-and-approval-cards) for the approval rules
and the four mechanics that never switch off.

### Optional sandboxed commands (ADR 0071)

When the host sets `TOKEN_AGENT_SANDBOX_URL`, `TOKEN_AGENT_SANDBOX_SECRET_FILE`,
`TOKEN_AGENT_WORKSPACE_ROOT`, `TOKEN_AGENT_RELAY_UPDATE_URL`, and
`TOKEN_AGENT_RELAY_APP_ID`, and an agent sets `approvalPolicy.computer` to
`"ask"` or `"allow"` (optionally scoped by `computerRoomIds`), each run binds
`mastra_workspace_execute_command` (backed by the sibling `sandbox-runner`
over a signed internal RPC) plus `workspace_withdraw_command_approval`.
Background process tools (`mastra_workspace_get_process_output`,
`mastra_workspace_kill_process`) stay disabled and `background: true` is
refused. An Agents page agent turns commands on with the **Commands** and
**Commands without asking** ticks (`workspace_commands` and
`workspace_commands_unasked`), offered only up to the operator's
`pageComputer` ceiling, `off` by default
([Commands for Agents page agents](configuration.md#commands-for-agents-page-agents)).
Commands run with a read-only root and no network by default. Offline commands
can write to `/workspace` when Files is in reach and read `/workspace/_room`
when room files are in reach. Otherwise they use temporary storage in `/tmp`.
The engine scrubs command output and marks it as `untrusted: true`.

On [Docker Compose](../deploy/engine/README.md#internet-access-for-commands-and-the-browser-optional),
an operator can opt in to public HTTPS access (`SANDBOX_INTERNET_MAX=allow-list`
or `full` with the egress proxy, public IPv4 resolvers, and deny CIDRs), and an
administrator then chooses approved sites or public internet for each agent.
Commands and interactive browser sessions share that choice. Online commands
always run in temporary scratch storage (`/tmp`, with no saved files or
`/workspace/_room` mounted) and ask approval even under `computer: "allow"`.
Kubernetes (`SANDBOX_RUNNER_DRIVER=k8s`) stays offline (`internet-not-available`)
and has no interactive browser sessions. See
[Sandboxed commands](security.md#sandboxed-commands-opt-in) and
[Operating the sandbox runner](operating.md#sandboxed-commands-opt-in).

With a browser image on the runner (`SANDBOX_RUNNER_BROWSER_IMAGE`), an
agent whose `approvalPolicy.browser` is `"ask"` or `"allow"`, or an Agents
page agent with the **Browser** tick under the operator's `pageBrowser`
ceiling, also gets `browser_screenshot_file`: it opens a local copy of an HTML
or SVG working file in an offline browser and posts a screenshot, with no card.
File previews always stay offline and need working files in reach (including
zone `--memory` when a connector belongs to a declared data zone). Connector
agents keep `browser_screenshot_file`, and screenshots post only from answers
that have not read connected-account data
([Offline browser](operating.md#offline-browser-opt-in)).

On Docker Compose hosts whose browser image supports it, the agent can also
run interactive sessions: offline by default on a local copy of a folder from
your files, or against public HTTPS sites when the host and agent allow
internet access, opening pages and clicking, typing, or selecting options as
policy allows ([Using pages in the agent's browser](using.md#using-pages-in-the-agents-browser)).
An agent with an external connector can still use interactive browser sessions
and online commands within all existing agent, room, host ceiling, runner, and
site limits; only when a connector belongs to an operator-declared data zone
must that zone also set `--sandbox` (separate from `--public` and `--memory`),
with interactive sessions still needing Files and zone `--memory`
([Data zones](connectors.md#data-zones)). Session screenshots are held in
tainted answers just like file previews. With connectors, every command and
every online browser click, type, or selection asks once only. Offline browser
clicks, typing, and selections also ask once only by default, even under
`"allow"`, unless an administrator enables `connectorWorkspaceApproval:
"conversation"` in `asker` mode to allow separate thread-only grants per
operation while the answer is untainted and free of sensitive or scrubbed
content.

## Limits and known gaps

- **Room and asker scope, not Rocket.Chat roles:** access is checked in code
  against `askerScope` (`all_users`, `selected_users`, or
  `all_except_selected`, refusing federated users, apps, typed bots, and
  inactive accounts, plus guests, anonymous users, and REST-created bots
  whenever a role source is configured) before `roomScope`
  (`channels_and_dm` by default, `channels_only`, or `dm_only`, with live bot
  room membership as the default gate and an opt-in `onlyListedRooms` fixed
  list; upgraded agents with a non-empty `roomIds` list keep that list). Group
  DMs (3+ people) and omnichannel/livechat rooms are always refused, and
  Rocket.Chat role-based access is not implemented yet. Anyone permitted reads
  through the agent's configured credentials. Room facts cache for 10 seconds
  (cleared immediately on membership, subscription, or scope events), while
  user account facts cache for 30 seconds. See [Who may ask](security.md#who-may-ask)
  for the exact fencing, refresh bounds, and room-hint rules.
- **One active engine instance:** concurrency slots and thread order live in
  process memory, and the ownership lock allows one active engine at a time.
  On stop (`SIGTERM` or `SIGINT`), the token engine stops accepting new
  questions and aborts in-flight answers immediately, waiting up to the
  15-second work-settle deadline before persisting token state, flushing
  pending usage writes, and releasing the lock ([Stopping](operating.md#stopping));
  interrupted answers do not finish during restart.
- **Turn order in one thread:** turn order within a thread is serialized in
  memory in the single active token engine's `turns` map
  (`service/token-agent/presence.ts`), while the token relay app only forwards
  events. Multiple Rocket.Chat instances forwarding through the relay still
  serialize inside that single active engine process; turn ordering does not
  survive an engine restart.
- **GitHub token vs public mode:** `github_search_code`, `github_compare`, and
  `github_list_dir` require `AGENT_CORE_GITHUB_TOKEN`. For anonymous public
  issue/PR/release lookups under GitHub's unauthenticated rate limits, use
  `public` mode ([Configuration](configuration.md#github)).
- **Read-only built-in tools, optional connector actions, working files, and
  sandboxed commands:** built-in data source tools (`service/tools/catalogue.ts`)
  stay read-only in code. External MCP connectors also stay read-only unless
  the operator turns on `TOKEN_AGENT_CONNECTOR_ACTIONS` (off by default), which
  enables acting connector tools through the approval gate (`free-read` runs
  without a card; `ask-once` asks every time; `ask` and `routine` pause unless
  covered by an allowed per-person standing approval;
  ADR 0072). Optional per-agent working
  files (`workspace_files`) act only inside fenced thread and room folders
  under ADR 0070, and
  optional sandboxed commands run only inside the sibling runner (offline by
  default under ADR 0071,
  or with optional operator-scoped HTTPS access on Docker Compose under
  ADR 0081 and
  ADR 0082 while Kubernetes stays offline);
  adding any other write tool requires its own ADR first.
- **Jira scope:** the model supplies JQL, so scope the Jira service account to
  only the projects the team needs.
- **Health probes:** on the token engine, auth-failure confirmation and
  recovery use an unpaid bodyless `GET` probe pinned to the route's own
  destination (`GET https://openrouter.ai/api/v1/key` on OpenRouter's own
  address; `GET <base>/models` on `openai`, `groq`, and custom URLs), spending
  zero model calls. Probes confirm credentials work, not every tool call.
- **No telemetry or licence calls:** the engine disables Mastra telemetry
  (`MASTRA_TELEMETRY_DISABLED=1`), sets neither `MASTRA_LICENSE_KEY` nor
  `MASTRA_EE_LICENSE`, refuses any other `MASTRA_*` env var at startup, and
  makes no outbound call to `license.mastra.ai` (or `MASTRA_LICENSE_URL`).
- **Model data policy:** every model route says how the provider may handle
  your data. For OpenRouter's own service, the engine asks for this on each
  request. For any other provider or address, the operator declares it in the
  settings. OpenRouter requests send `data_collection: "deny"`
  and `zdr: true` by default (`model-data-policy-off` logged if disabled;
  HTTP 404 provider error if no ZDR endpoint serves the model). Providers other
  than `openrouter` (such as `groq` or `openai`) never receive OpenRouter
  attribution headers or `providerOptions.openrouter` routing options; if a
  route uses `openrouter` with a custom URL (`AGENT_CORE_MODEL_URL` or route
  `url`) or non-OpenRouter `OPENROUTER_BASE_URL`, it still constructs
  OpenRouter attribution headers and retained routing options alongside its
  declared data policy. Every route off OpenRouter's own address requires
  declaring its data policy (`AGENT_CORE_MODEL_DATA_POLICY` or
  `dataPolicy.class`) as `operator-local` (literal loopback or private-network
  IP) or `provider-attested`
  (ADR 0035,
  ADR 0067,
  [Configuration](configuration.md#data-policy-on-another-provider)). For a
  `provider-attested` route, Engine Setup displays this exact statement: "The
  workspace operator, not Rocket.Chat or agent-core, attests that this provider
  account's contract and settings meet the organization's retention and
  training rules."
- **Redaction and link bounds:** every tool that cuts, windows, pages, clips,
  or searches source text (plus `jira_search` and `jira_read_issue` for
  `summary`, `assignee`, and `project.name`, `jira_read_issue` for
  `latestComments[].author` under `recordLimits`, and external connectors for
  projected envelopes) decodes its source text up to its existing ceiling and
  runs `redactSource` (`service/tools/source-text.ts`) before cutting it.
  Uncapped metadata fields (`docs_search` forum topic rows and GitHub issue/PR
  titles, labels, milestones, release names, and directory entries) and short
  cuttable metadata labels (`status`, `statusCategory`, `priority`, `issueType`,
  `project.key` in Jira, and Rocket.Chat usernames in `room-read.ts` `author`)
  stay outside `redactSource` and are covered by `modelVisible` and
  `scanPrompt`. `redactSource` checks registered engine credentials twice (as
  received and in `shapeNormal`) to withhold the full result on a hit, then runs
  whole-source secret-shape redaction (`redactSecretShapes`). In
  `redactSecretShapes`, each matched key block becomes one `[redacted_secret]`
  marker on its first masked line followed by only its original bare line breaks
  via `lineBreaks()`, preserving line count while keeping
  `output.length <= input.length`, with paired blocks matched within `256` lines
  and before another `BEGIN`; for the `48`-character base64url rule, skipped
  `http(s)://` URLs stop at `urlRunCharacter` (whitespace, quotes, angle
  brackets, `,`, `;`, and `|`), judging delimited tokens right after a URL while
  keeping tokens inside a URL path, query, or fragment skipped. Window, clip,
  and size cuts (`markerSafe`, `cutRedacted`, and `cutAt` via `outsideMarker`)
  keep cut edges outside split `[redacted_secret]` and `[redacted_email]`
  markers. For Office files, PDF and Word extraction stops at page or paragraph
  boundaries under `2 * docText` with `leftOutNote`, while Excel drops
  overflowing rows under `docText` into `rowsCut`, so the registered check
  covers only the extracted text returned. In room search, `shapesForMatch` runs
  secret-shape redaction before term matching (under the heavy slot when over
  `1 MiB`, with `scoped-read.ts` mapping a full heavy queue or 20 s timeout
  `sourceBusy` to HTTP `503` `{ error: sourceBusy }` so the room tool returns
  `{ error: sourceBusy }`), while full redaction with the registered check runs
  on returned messages after `readRoom` releases the slot. Unpacking (returning
  `"Other files are being unpacked; ask again in a minute."` when busy or timed
  out) and large (> 1 MiB) redactions (throwing `sourceBusy`, `"Other large
  files are being read; ask again in a minute."`) across attachments, archives,
  documents, `docs_read`, `docs_search` `llms.txt` index check/parse/redaction
  (`parseLargeSource`), GitHub, Jira, thread/room reads, and room-search shape
  passes share the single heavy slot and queue (`1` running, `2` waiting, `20` s
  wait). `modelVisible` (whose final size cut `cutAt`, via `outsideMarker`,
  steps back out of split `[redacted_secret]` and `[redacted_email]` markers)
  and `redactPrompt` apply email and secret-shape redaction unconditionally
  (including key-aware structured-field redaction, with `cutText` and
  `withoutCutAddress` handling edge-split addresses). What a person typed still reaches the model as written;
  spelled-out emails, screenshot pixels (when images are enabled), unkeyed
  high-entropy values outside the prefix and 48-character mixed-case+digit
  base64url rules, and cuts applied upstream by external providers before
  agent-core receives the text (provider snippets, truncating MCP servers,
  tokens wrapped across lines in PDFs) are not caught. Bare domains without a
  scheme (such as `example.com/x`) still link on click in Rocket.Chat, and an
  allowed host can redirect after click.
- **Text-pattern answer checks:** unusual citation forms can pass unmarked; a
  citation from an earlier answer (or earlier turn when memory read exceeds
  5 seconds) is marked unverified. Checks do not judge accuracy.
- **Run deadlines:** slow questions fail at `AGENT_CORE_RUN_DEADLINE_SECONDS`
  (default 240 seconds). Each agent posts and updates its own answer message
  directly and enforces its run deadline in the engine.
- **Place scale boundary:** each running place holds its own DDP WebSocket
  connection alongside one shared Postgres pool (`max: 10`) and a
  `60`-reads/minute default page budget. See
  [Dynamic places and engine ceilings](configuration.md#dynamic-places-and-engine-ceilings)
  for the default and wire ceiling and
  ADR 0075 for the staging load-proof
  rationale.
