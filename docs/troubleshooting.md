# Troubleshooting

This guide is for both people asking an agent questions in Rocket.Chat and
operators running the token engine. Start from what you see to find what it
means, what you can fix yourself, and when to ask your
[operator](glossary.md#operator). Examples use `/agent`; 🚫 marks a refusal and
⚠️ a failure. For first-install issues, see
[Deploying: when something goes wrong](deploying.md#when-something-goes-wrong).

## When you ask the bot

### The bot did not answer at all

The bot did not treat your message as a question, or refused it silently. In a
channel or group (even in the bot's own thread), you must mention this specific
bot or use `/agent <alias> <question>`; mentioning another bot or mentioning a
bot in a DM it is not part of gets no reply. In a direct message with the bot,
a plain message is enough.
Because the engine checks who is asking before checking the room, an
unauthorized user (or a guest, bot, federated, or inactive account) stays
silent on live mentions and never receives a room hint. Repeat live mentions
by an eligible person in an unallowed room inside the 60-second per-agent
room-hint cooldown also produce no second private notice.

### The bot answered with a private note

A private refusal explains why before starting (room not allowed, you are not
allowed to ask this agent, unknown agent name, question limit, or daily spend
limit). With the Agent Core relay app, an eligible person who mentions a live
agent or runs `/agent` in an unallowed channel, private group, or non-member DM
receives one private one-line room hint naming where the agent works (at most
once a minute per agent on live mentions and DMs, with zero messages posted to
the room). See [Asking the agent: other replies](using.md#other-replies) and
ask an administrator or operator if you should have access.

### The bot has not posted an answer yet

Each token agent posts an opening working message when it starts on your
question, not when it accepts it. A question that waits behind an earlier one
in the same thread, or for a free [run slot](glossary.md#run-slot), has no
working message yet. A live @mention that waits gets one private line
instead, `"Your question to this agent is queued behind other questions."`
(Agent Core relay app `0.2.2` or later). When the token relay app's update URL (`TOKEN_AGENT_RELAY_UPDATE_URL`)
is configured, that message updates live in place via signed `POST /update`
with progress steps and the checked draft as it writes, and falls back to
posting a new plain-text message in the thread (with no buttons) if the final
in-place relay update fails. When `TOKEN_AGENT_RELAY_UPDATE_URL` is unset, the
agent updates the message via plain-text `chat.update` through its bot token;
`chat.update` failures return HTTP 502 for delivery retry without falling back
to posting a new message, so a persistent plain-update failure can leave the
working message unchanged even after the run finishes (default deadline 240
seconds, up to 4 minutes). If nothing arrives after several minutes, ask again,
or tell the operator if every question stalls.

### Answers stop after the app was disabled and enabled

Check the token relay app with `agent-core app show --target <name>`. If the
relay app is disabled or its settings (`engine_url`, `relay_secret`, and
optional `routes_json`) are missing or invalid, slash commands, live updates,
room hints, Retry, and vote clicks will fail. Re-enable or reinstall the app
package once (settings stay intact).

### The app settings page says "Application Error"

An older app could drop a setting's field type on partial API saves. Update the
app to restore field definitions; if it still fails, have the operator inspect
stored fields without clearing saved values.

### "I'm busy with other questions…" or "This agent is busy right now…"

All [run slots](glossary.md#run-slot) and queue places for the agent are
taken (2 running and 4 waiting per agent by default), or the service cannot
write to its database. Ask again in a minute or two; ask the operator if it
persists. On a live @mention this line, and the per-person "Your earlier
question to this agent is still running" line, come privately from the Agent
Core relay app (`0.2.2` or later), at most once a minute per agent, person
and line. Without the relay app, or with an older one, the mention gets no
reply.

### "You've asked this agent as many questions as it takes…" or "This agent is not taking questions right now."

You reached your hourly or daily question limit for this agent (20 an hour
and 100 a day by default), or its limit is set to 0. Ask again later, or ask
an administrator or operator to change the limit. On a live @mention these
lines come privately from the Agent Core relay app (`0.2.2` or later), at most
once a minute per agent, person and line. Without the relay app, or with an
older one, the mention gets no reply.

### "This agent is not available right now."

Normal while the token engine is restarting or reconnecting: on stop, the token
engine stops accepting new questions immediately and aborts running answers
immediately (interrupted answers do not finish during restart). Ask again in a
minute.

### Why Retry or 👍 / 👎 vote buttons are missing or refused

Token agents render 👍 / 👎 vote buttons on answers and a **Retry** button on
retriable answers (mentions and direct messages) only when both
`TOKEN_AGENT_RELAY_APP_ID` and a working configured
`TOKEN_AGENT_RELAY_UPDATE_URL` are set on the engine alongside the installed
token relay app (`tools/token-app/`). Plain-text delivery (when
`TOKEN_AGENT_RELAY_UPDATE_URL` is unset, or when a failed final relay update
falls back to posting a new plain-text message) carries text only and renders
no buttons:

- **Missing buttons:** check that both `TOKEN_AGENT_RELAY_APP_ID` and
  `TOKEN_AGENT_RELAY_UPDATE_URL` are set in the engine environment, that signed
  `POST /update` succeeds (a fallback new plain-text message has no buttons),
  and that the relay app's `engine_url`, `relay_secret`, and optional
  `routes_json` settings are valid.
- **Retry refused ("Only the person who asked can retry this answer."):**
  only the original requester may retry an answer; once taken, the relay
  removes the Retry row.
- **Vote refused:** the voter must pass the same room and asker checks as a
  question, and hourly vote limits apply (`vote_limit`).

### Working files and approval cards

- **Approval card buttons do nothing when clicked:** the installed Agent Core
  relay app is older than `0.1.5` (which added approval button forwarding). Ask
  the operator to upgrade the Agent Core relay app to `0.1.5` or later; the open
  card will stay until it expires.
- **"Only an authorized approver can decide this request." (private):** you
  clicked a card belonging to someone else's question, or the agent uses named
  approvers and your account is not listed. The card stays open for the allowed
  approver.
- **"This approval request has expired." / "already decided" / "can no longer be used" (private):**
  the card passed its expiry window (`24` hours by default), someone already
  decided it, or an administrator unticked **Files** on the agent. Ask the
  agent again if the change is still needed.
- **"This request can only be approved once. Choose Approve or Deny." (private):**
  a standing choice is never allowed on a once-only card (such as deleting a
  file). Click **Approve** or **Deny**.
- **"I stopped: that change no longer matches what was approved, or it was already made…":**
  the single-use approval guard blocked a replay or changed arguments before
  anything ran. Ask again if you still need the file change.
- **"This approval was interrupted when the service restarted. Ask again if you still need it."**
  the engine restarted between clicking Approve and finishing the file action.
  Nothing re-ran automatically; ask again for a fresh card.
- **"Files were turned off for this agent, so this approval can no longer be used."**
  an administrator turned off **Files** for this agent, which cancels open file
  cards and withdraws standing room approvals permanently (turning Files back on
  does not revive old cards or standing approvals).
- **Room storage limit or file too large:** each room has a shared cap across
  its room folder and all thread folders (`500` MiB by default) and a single
  read/search cap (`10` MiB by default). Ask the agent to delete unneeded files
  (with approval) or split large files before trying again.
- **Agent stopped asking before saving new room files:** either you clicked
  **Always in this room** earlier (say "stop saving to this room's files without
  asking" in that room to turn cards back on) or an administrator configured
  `roomSaves: "allow"` on the agent. Deleting any file and editing an existing
  file in the room folder still ask first.

### "I stopped: …" or "I failed: …"

| Message starts | What it means | What to do |
| --- | --- | --- |
| "I stopped: queue timeout" | Earlier turn in the same thread used up this turn's time | Ask again |
| "This question needs more time than the … seconds I'm allowed" | The run used up the agent's time per question | Ask a narrower question, or ask an administrator to raise the agent's `runLimits.deadlineSeconds` ([configuration](configuration.md#run-limits-per-agent)) |
| "I stopped: tool timeout" | A data source did not answer in time | Ask again |
| "This question needs more steps than the … I'm allowed" | The run used all its steps (40 by default) | Ask a narrower question, mention the bot to continue, or ask an administrator to raise the agent's `runLimits.maxSteps` |
| "Unfinished: …" | A time or step limit stopped the run after it found something; the answer is what it found so far, with the line above under it | As for the line under it. An operator sees `wrapUp: "posted"` on the `failed` log line |
| "I stopped: model did not start" | Model sent no content within first-content timeout, twice | Ask again in a minute; tell operator if persistent |
| "I stopped: question too long" | Question + instructions exceeded context budget (nothing sent) | Ask a shorter question |
| "This agent has reached its usage limit for today. Please try again tomorrow." | Daily budget (`token_agent_spend` agent, `_host`, or `_route:<routeId>`) or `unmetered` daily call cap (`_route_calls:<routeId>`) reached before starting or mid-turn on a later step or retry | Wait for UTC midnight reset, or ask the operator to review daily caps |
| "I failed: provider error" | Model provider failed or refused | Ask again in a minute; tell operator if persistent (key may be out of credit). For an HTTP 4xx the operator reads the `failed` log line: when the provider sends them, `providerErrorType`, `providerErrorCode` and `providerErrorParam` name what the provider refused, such as a tool's schema field, without the provider's message |
| "I failed: tool error" | A tool returned an error | Ask again; tell operator if persistent |
| "I failed: unexpected error" | Another error occurred | Ask again; tell operator if persistent |

### "This agent is not available right now. Try again in a moment." or "This agent is unavailable right now. Please try again later."

The token relay app could not reach the engine's `/relay` endpoint, the agent
is not currently listening, the model route's key was refused
(`route-auth-failed`), or a configured OpenRouter key-ceiling check is paused
(`spend-unavailable`). Wait a minute and retry; if it persists, have the
operator check `GET /healthz`, `agent-core status`, and engine logs.

### "I came back empty-handed."

The model ended with no answer. Rephrase and ask again.

### An Agents page agent refuses to give admin or configuration steps

An agent's instructions decide its audience. An agent written for end users
(for example, "give no admin steps") withholds admin steps by design. To
answer admins or support engineers, give it instructions written for them on
the Agents page.

### A link shows as code, or is marked "(unverified)"

Deliberate safety checks: only links to the agent's allowed hosts stay
clickable (others show as copyable code), and citations neither returned by a
tool nor written by you are marked _(unverified)_. Check it yourself before you
use it.

## Status and health

### Checking engine and relay health

On the token engine, `/healthz` reports live agent state rather than legacy
connection probes:

- Run `curl -fsS http://127.0.0.1:8090/healthz` on the engine host, or
  `docker compose -f compose.yml exec engine agent-core status` inside the
  container. `/healthz` answers HTTP `200` (`ok: true`) while at least one
  configured model route is `available` (keeping `200` on a partial outage in
  multi-route mode while healthy routes still serve) and either at least one
  agent is listening or an admin-on host is waiting for its first agent
  (`noAgentYet: true`, `listening: false`, `agents: []`; see
  [Running the service](operating.md#running-the-service) for the full rule).
  It answers HTTP `503` (`ok: false`) when every configured route is
  `unavailable` (`route-auth-failed`, `route-key-unreadable`, or
  `model-route-unavailable`), or when no agent is listening outside that
  waiting case (including an Agents page host, held or retiring agents, or a
  stopping host, which loses the waiting exception). It lists `status`
  (`"ok"` or `"degraded"`), host-level `connectorActions` (distinct from
  per-agent `about_me`; see [Running the service](operating.md#running-the-service)),
  each agent's `agentId`, `listening`, `tokenState`
  (`present` or `needs-token`), `tools` (`"ok"` or `"degraded"`), `withheld`
  count, optional `skillsUnavailable` count (omitted when zero, with no skill
  names), fixed `reasons` and `browser`
  ([below](#the-browser-preview-or-sessions-are-unavailable)),
  `roleSource`/`roleLookup`, and `routes`
  (`routeId`, `provider`, `state`, optional `reason`). Withheld connector tools
  or unavailable skills alone mark `status` and the affected agent's `tools`
  `"degraded"` and never turn HTTP `200` into `503`. On Kubernetes,
  bind `/healthz` to `readinessProbe` only, never `livenessProbe`.
- Run `agent-core app show --target <name>` from your operator machine to check
  the Agent Core relay app's enabled state, version, and three settings.
- In Rocket.Chat (with Agent Core relay `0.1.6+` and a matching engine release,
  ADR 0076), agent owners and
  workspace administrators can run `/agent <alias> status` from any channel,
  private group, or direct message for a private zero-token diagnostic notice
  (offline checks require `TOKEN_AGENT_RELAY_ROLES_URL` or
  `TOKEN_AGENT_RELAY_UPDATE_URL` / `TOKEN_AGENT_RELAY_NOTIFY_URL` on the
  engine).
- In Prometheus setups loading the shipped alert rules
  ([Prometheus metrics](operating.md#prometheus-metrics-opt-in)),
  each firing alert links to its runbook section in this guide,
  [Operating it](operating.md#model-usage), or
  [Configuration](configuration.md#route-classes-and-caps) (availability alerts
  ignore intentionally `disabled`/`draft` agents and `enabled: false` model
  routes; spend and OpenRouter credit alerts fire before `spend-limit` refusals
  begin).

### The relay app calling the engine is a different version

`/healthz` shows `appVersion`, the Agent Core relay app this engine release
ships, beside `relayVersion`, the last plain `X.Y.Z` version a verified relay call
carried ([Status](operating.md#status)). Calls with no version do not change
it, including a long question the relay sent without its version to stay
within the engine's 16 KiB body limit. On Grafana the same comparison is
`agent_core_relay_last_seen_timestamp_seconds{matches_shipped="false"}`
([Prometheus metrics](operating.md#prometheus-metrics-opt-in)).

`relayVersion` is what this engine process last heard, so it can be stale.
A stale value is not evidence that the installed relay app needs an upgrade
or a rollback. First confirm the installed version, and that the app is
enabled, with `agent-core app show --target <name>`. It compares the installed
app with the version this CLI packages. Then refresh
the value without asking a model: run `/agent <alias> status` (relay `0.1.6+`;
a bare `/agent` never reaches the engine) and read `/healthz` again. If
`app show` reports the installed relay at `appVersion` and enabled, there is
nothing to install or roll back. Otherwise, compare the version `agent-core app show` reports with
`appVersion`:

- **The installed version is lower than `appVersion` (relay behind):** the relay app
  was not upgraded with the engine. Install the relay zip this engine's
  release packages with
  `agent-core app install --target <name> --zip <zip> --sha256 <sha256> --apply`.
  Until then, a feature that needs the newer relay stays off or fails closed.
- **The installed version is higher than `appVersion` (relay ahead):** the engine is
  older than the relay app, usually because the engine upgrade has not run or
  the engine was rolled back. Finish the engine upgrade, or roll the relay app
  back to `appVersion`, in the order in
  [Rollout and rollback order](operating.md#rollout-and-rollback-order).
- **`relayVersion` stays `"not seen yet"`:** nobody has used a slash command,
  button or sign-in link since the engine started, or the installed relay app
  is from before this feature and sends no version. Run
  `/agent <alias> status` and read `/healthz` again. If it still says
  `"not seen yet"`, compare the version `agent-core app show` reports with
  `appVersion`, as above.

`relayVersion` changes only on the next relay call that carries a version.
Right after an upgrade it still shows the old version until someone uses the
relay app. After a rollback to a relay app from before this feature, it keeps
showing the newer version until the engine restarts. In both cases
`agent-core app show` reports what is installed.

## For the operator

### The CLI answers ATTENTION, BLOCKED or ERROR

Every `agent-core` reply starts with one state word, evidence, and at most one
next command (`agent-core <group> <command> --help` lists that command's
states):

| Word | Exit code | Means |
| --- | --- | --- |
| `OK` | 0 | All is well |
| `ATTENTION` | 1 | Needs attention (e.g. no agent yet, an agent down, `needs-token`, or older app) |
| `BLOCKED` | 2 | No agent listening, bot answers nobody, or change did not take |
| `ERROR` | 3 | CLI could not reach or read the [target](glossary.md#target) |

### A command printed a plan and "Not applied, nothing changed"

Mutating commands dry-run first. Re-run with `--apply` and confirm `y` at
`Apply to <target>? [y/N]`.

### A release or restart seems to wait

On stop (`SIGTERM` or `SIGINT`), the token engine (`service/token-agent/main.ts`,
`service/token-agent/lifecycle.ts`) stops taking new questions immediately,
aborts running answers immediately (interrupted answers do **not** finish
during restart), waits up to the 15-second work-settle deadline for aborted
work and REST writes to settle, then persists token state, flushes pending
usage writes, and releases the database ownership lock
([Stopping](operating.md#stopping)). A wait longer than about 15 seconds points
to slow or blocked Postgres persistence, usage flush, or lock release rather
than running questions finishing.

### An agent shows `needs-token` (or the engine exits with code 3)

Rocket.Chat refused the agent's bot token with HTTP 401 (logged as
`token-agent-needs-token`). That agent stops alone without affecting other
agents on the same host; if every agent on the host is in `needs-token`, the
engine exits with status `3`.

1. Mint a fresh personal access token for that bot user in Rocket.Chat.
2. Replace its `0600` token file under `ENGINE_ROOT/agents/` (regular file,
   owned by `1000:1000`, never a symlink).
3. Reload the registry (`docker compose -f compose.yml kill -s HUP engine` or
   signed `POST /reload`), or restart the engine if it exited.
4. Confirm with `docker compose -f compose.yml exec engine agent-core status`
   that the agent is `listening` with `tokenState: "present"`.

### Live updates, room hints, slash commands, or buttons fail between relay and engine

Inspect both the engine log (`token-agent-ingress-refused`,
`token-agent-notify-failed`, `token-agent-role-lookup-failed`) and the
Rocket.Chat app log (`token-relay: update refused`,
`token-relay: notify refused`, `token-relay: asker-roles refused`, and, for a
refused Agents page save, `token-relay: /entry-check refused`):

- `signature` or `replay`: confirm `TOKEN_AGENT_RELAY_SECRET_FILE` on the
  engine matches `relay_secret` in the token relay app settings, and check host
  clocks (signatures allow 5 minutes of skew).
- For `page-update-required`, [upgrade the Agents page](operating.md#host-room-limit).
  Page agents stay off until it offers report `1.10.0`.
- For an entry check, `engine-mismatch` means the relay reached a different
  engine. Check its `engine_url`. With `unknown-agent`, check which seat the
  page picked. Both results let the editor save with a warning.
- For `unknown-agent` on a chat command, run `agent-core app show --target <name>` and verify the
  agent exists in `TOKEN_AGENT_REGISTRY` (or on the Agents page) and any
  override in `routes_json` points to a running agent ID.
- `token-agent-notify-failed` with `status: 404`: the installed relay app is
  older than `0.1.3` and does not serve `POST /notify`. Install and enable the
  Agent Core relay app (`0.1.3` or later for `POST /notify`, `0.1.4` or later
  for `POST /asker-roles`, `0.1.5` or later for approval cards, `0.1.6` or
  later for private `/agent <alias> status` and `federated` on
  `POST /asker-roles`) in the required rollout order.
- `token-agent-notify-failed` with `status: 400`, and `token-relay: notify
  refused` with `shape` in the app log: the relay app is older than `0.2.2`
  and refuses the queued, busy and question-limit notices for live mentions. Room hints and
  answers are unaffected. Upgrade the relay app to `0.2.2` or later.
- `token-agent-role-lookup-failed` with `reason: "http-404"`: the installed
  relay app is older than `0.1.4` and does not serve `POST /asker-roles` (the
  engine logs `reason`, not `status`). Install and enable the Agent Core relay
  app (`0.1.4` or later) before restarting or upgrading the engine; the engine
  recovers automatically on the next 30-second re-probe or live lookup.
- **Approval card clicks ignored by the relay app:** approval card buttons
  require the Agent Core relay app `0.1.5` or later. Install and enable `0.1.5`
  or later before turning on `TOKEN_AGENT_WORKSPACE_ROOT`.

### Private status command (`/agent <alias> status`) fails or runs as a question

- **`"Status check requires a newer engine release."` (`status-unsupported`):**
  Agent Core relay `0.1.6+` pre-validated the caller and room locally and sent
  `kind: "status"`, and the engine returned HTTP `400 { error: "shape" }`
  because it predates ADR 0076.
  Upgrade the engine image first, then run `/agent <alias> status` again.
- **`/agent <alias> status` triggers a public question instead of a private
  notice:** the installed Agent Core relay app is `0.1.5` or older, which lacks
  the `status` branch and forwards the word `status` as a normal `kind: "slash"`
  question. Upgrade the Agent Core relay app to `0.1.6` or later after the
  engine supports `kind: "status"`.
- **`"This agent is not available right now. Try again in a moment."` on
  `/agent <alias> status`:**
  - The relay could not reach the engine's `POST /relay` endpoint: verify
    `engine_url`, `relay_secret`, and engine liveness (`GET /healthz`).
  - For an **offline** agent (`stopped`, `needs_token`, `disabled`, or `draft`),
    offline owner/admin verification failed closed with
    `asker-roles-unavailable`: verify that `TOKEN_AGENT_RELAY_ROLES_URL` (or
    `TOKEN_AGENT_RELAY_UPDATE_URL` / `TOKEN_AGENT_RELAY_NOTIFY_URL`) is set on
    the engine, that the installed relay is `0.1.6+` (returning `federated:
    boolean`), and check engine logs for `token-agent-role-lookup-failed`.
  - For a **regular (non-owner, non-admin)** caller, the agent is offline
    (`not-listening`), or the engine returned a payload rejected by
    `status-view.ts`.
- **`"You've checked status too many times in a minute. Try again in a moment."`
  (`status-rate-limit`):** status checks are capped at 10 per minute per agent
  and 30 per minute across the host; wait for the 60-second window to reset.

### The engine stops with `model-provider-required` (`ModelProviderRequired`)

A single-route engine must name the provider and model its key belongs to
whenever the key is `AGENT_CORE_MODEL_API_KEY` or
`AGENT_CORE_MODEL_API_KEY_FILE`, `AGENT_CORE_MODEL_URL` is set, or
`OPENROUTER_BASE_URL` is off `https://openrouter.ai`
([Configuration](configuration.md#model-provider-and-key)). The standard
Compose setup is in this group. Where you see it:

- **Compose:** `docker compose ps` shows the engine `restarting`, `/healthz`
  does not connect, and `docker compose logs engine` prints, before Node
  starts:
  `model-provider-required: set AGENT_CORE_MODEL_PROVIDER and AGENT_CORE_MODEL in engine.env to the provider and model of secrets/model_api_key`
- **Other hosts:** the engine exits with code `1` after one log line such as
  `{"event":"token-agent-startup-failed","step":"configuration","errorClass":"ModelProviderRequired","reason":"model-provider-required","settings":["AGENT_CORE_MODEL_PROVIDER","AGENT_CORE_MODEL"]}`.
  `settings` names only what is missing.
- **Pre-swap self-check:** the `config` check fails with
  `errorCode: "model-provider-required"` and the same `settings`.

Fix: set the named settings to the provider and model of the key (in
`engine.env` on Compose), then start again. An OpenRouter engine that ran
before without them used `openrouter` and `openai/gpt-6-luna`. Keep the existing provider and configured default model to preserve behaviour. On an unclassed OpenRouter single route, agents may name their own model; a route with a declared class serves only its configured model.

### The engine refuses a model route with `model-url-provider-mismatch` or `model-route-key-shaped`

Both come as `errorClass: "ModelRouteRefusal"` with `reason` and `settings`
on `token-agent-startup-failed`, as `errorCode` in the self-check, and as a
routes reload `reason` ([below](#multi-route-startup-reload-and-agent-refusals)).
In the self-check, `model-url-provider-mismatch` and a name shaped like a key
fail the `config` check, for one route and for a routes document; a name that
holds one of the model keys the self-check read fails `registry-and-routes`.

- `model-url-provider-mismatch`: the route names provider X but its address
  is provider Y's own address, for example provider `openai` with
  `https://api.groq.com/openai/v1`. The single-route form names
  `AGENT_CORE_MODEL_PROVIDER` with `AGENT_CORE_MODEL_URL` or
  `OPENROUTER_BASE_URL`; the routes-document form names the routes setting.
  Set the provider that owns the address, or the address of the provider you
  named. Case, a default port and a trailing dot in the host do not change
  the answer.
- `model-route-key-shaped`: a provider or model id is shaped like a key, or
  holds one of the model keys the engine read, any route's, or the engine's
  GitHub, Jira or web-search credential. The start, the
  self-check and a routes reload all refuse it before any line names a route.
  A key was most likely pasted into the wrong setting. Put the model id back, and replace
  the key if the setting was shared or logged anywhere
  ([If a credential leaked](#if-a-credential-leaked)). A down route whose
  repaired key file holds such a value stays down and logs
  `token-agent-model-route-unavailable` once with `reason`
  `model-route-name-holds-key`, naming the route only when its own name does
  not hold the value.

### Dynamic places startup fails with host budget errors

Any host with `TOKEN_AGENT_CLAIMED_TOKENS_DIR` set requires a host daily spend
budget at startup (breaking upgrade requirement only for hosts omitting
`host.dailyBudget*`; when `host.maxAgentDailyBudget*` is unset, the per-agent
ceiling defaults to the host daily budget and can be lowered explicitly; see
[Dynamic places and engine ceilings](configuration.md#dynamic-places-and-engine-ceilings)):

- **`token-agent-registry-invalid: host.dailyBudget`:** the host registry omits
  both `host.dailyBudgetUsd` and `host.dailyBudgetNanoUsd`. Add one of them to
  `host` in `TOKEN_AGENT_REGISTRY` and restart.
- **Claim-only host with `TOKEN_AGENT_REGISTRY` unset:** previously a host with
  `TOKEN_AGENT_CLAIMED_TOKENS_DIR` and no `TOKEN_AGENT_REGISTRY` defaulted to
  an empty registry with no budgets. It must now supply `TOKEN_AGENT_REGISTRY`
  pointing to a file such as
  `{ "agents": [], "host": { "dailyBudgetUsd": "25.00" } }` (optionally add
  `maxAgentDailyBudgetUsd` for a lower per-agent cap).

### Agent files do not start or the Files tick is missing

- **`setting-invalid: TOKEN_AGENT_WORKSPACE_ROOT` at startup:** the directory
  must be an absolute, existing, non-symlink folder owned and writable by the
  engine user (`1000:1000` on Compose) and not writable by group or others
  (`chmod 0700`; group/other write logs `(writable by group or others)`). Both
  `TOKEN_AGENT_RELAY_UPDATE_URL` and `TOKEN_AGENT_RELAY_APP_ID` must also be
  set.
- **`setting-invalid: TOKEN_AGENT_APPROVAL_EXPIRY_HOURS (longer than AGENT_CORE_MEMORY_RETENTION_DAYS)`:**
  a pending approval card cannot outlive the paused run in Mastra's memory.
  Lower `TOKEN_AGENT_APPROVAL_EXPIRY_HOURS` or raise
  `AGENT_CORE_MEMORY_RETENTION_DAYS` so expiry hours do not exceed retention
  days times 24.
- **Files tick does not appear on the Agents page, or registry entry refused
  with `workspace-files-disabled`:** the engine does not have
  `TOKEN_AGENT_WORKSPACE_ROOT` (with `TOKEN_AGENT_RELAY_UPDATE_URL` and
  `TOKEN_AGENT_RELAY_APP_ID`) configured yet.
- **Files ticked, but `/healthz` reports `files: "thread"` or `files: "none"`:**
  the agent also uses external connectors, and its connector data zone limits
  file reach (`memory` off gives `"none"`; `memory` on without `rooms: listed`
  gives `"thread"` with no shared room folder; see
  [Data zones](connectors.md#data-zones) and
  [Agent files and approval cards](security.md#agent-files-and-approval-cards)).

### The browser preview or sessions are unavailable

`agent-core status` adds each agent's browser state to its line, for example
`browser preview available, sessions sessions-unsupported`. `/healthz` carries
the same as each agent's `browser.preview` and `browser.sessions`, each with
`available` and, when it is `false`, a `reason`. Each gives the first reason
that applies. A pending or unavailable connector check can also prevent
access to Files. A declared zone without sandbox permission blocks sessions
while leaving previews available when Files is allowed.
`/healthz` asks about no particular room, so it shows `room-not-allowed` only
for an agent whose room list is empty.

| Reason | What it means | What to change |
| --- | --- | --- |
| `browser-off` | The agent's `approvalPolicy.browser` is `"off"`, the default. A page agent has it off while Browser is unticked, while the operator's `pageBrowser` is not `"allow"`, or while the agent is a draft, disabled, refused or retiring | Set `browser` to `"ask"` or `"allow"` and reload, or tick Browser on the Agents page under `pageBrowser: "allow"` ([configuration](configuration.md#agent-files-and-per-agent-approval-policy)) |
| `host-browser-off` | This engine has no browser at all: it has no sandbox runner (`TOKEN_AGENT_SANDBOX_URL`) or no agent files (`TOKEN_AGENT_WORKSPACE_ROOT` with the relay update URL and app id) | Set up [sandboxed commands](operating.md#sandboxed-commands-opt-in) and [agent files](#agent-files-do-not-start-or-the-files-tick-is-missing), then restart the engine |
| `runner-unavailable` | The runner's signed doctor did not answer, sent an answer this engine could not read, or answered `ready: false`. It also shows for a moment after the engine starts, before the first answer | Run `agent-core status doctor` and read the runner's log. A runner newer than the engine fails here: upgrade the engine first ([order](operating.md#rollout-and-rollback-order)) |
| `files-off` | The agent keeps no files now: Files (`workspace_files`) is unticked, or its connector data zone gives it no files | Tick Files; for a connector agent in a `--sandbox` data zone, also ensure the zone enables `--memory` |
| `connector-attached` | A declared zone blocks interactive sessions. | Check the zone's `--sandbox` and `--memory` settings with the operator. Unzoned connectors need no zone. |
| `connector-unverified` | The connector check is pending. | Check again when discovery finishes. |
| `connector-unavailable` | The engine cannot confirm connector access. | Check the connector status and policy before changing any settings. |
| `room-not-allowed` | The agent's `computerRoomIds` leaves this room out, or is empty | Add the room to `computerRoomIds`, or remove the list to allow every room |
| `browser-image-missing` | The runner answers `ready: true` but `browser: false`: `SANDBOX_RUNNER_BROWSER_IMAGE` is unset or its image was not admitted. A screenshot that answered `isolation-unavailable` also shows this until the next doctor answer. Agents keep answering chat without browser tools and browser skills until the image returns | Set the image on the runner and restart it ([Offline browser](operating.md#offline-browser-opt-in)). A `sandbox-runner-error` with `step: "browser-probe"` means the start's probe page failed |
| `consent-cleanup` | Sessions only. The engine is ending old browser approvals after a policy change, at a start or a reload. It normally clears at once. If it stays, the withdrawal failed: the engine logs `workspace-commands-off-failed` with `errorClass` and retries every 30 seconds | Check the engine's Postgres connection; sessions come back when a retry succeeds |
| `sessions-unsupported` | Sessions only. The runner's signed doctor does not report both `browserSessions: true` and `browserDriver: true`: an older runner, a Kubernetes runner missing the session NetworkPolicy or admission rule, a browser image without the label `io.rocketchat.agent-core.browser-driver="1"`, or a Docker runner that cannot list or attach to its session boxes | Upgrade the runner together with the engine, rebuild the browser image from this release and give its digest to the runner ([Browser sessions on the runner](operating.md#browser-sessions-on-the-runner)). On Kubernetes, install the `agent-core-sandbox-session` NetworkPolicy and admission rule |

### Internet access for commands or the browser is unavailable

Every server and agent starts offline (`none` / `off`). Only installs where
an operator explicitly opts in can offer internet access (on Kubernetes, after
the platform team installs the egress policies and admission rules). `agent-core agents show <id>`, `/agent-admin`,
`agent-core status doctor` and tool refusals report fixed codes for why an
agent stays offline:

| Code | What it means | What to change |
| --- | --- | --- |
| `internet-not-available`, `host-internet-off`, `403 over-offer` | The server internet ceiling is `none` (the default on every install), `AGENT_CORE_OFFLINE=true` is active, or the runner does not offer the requested mode | On Docker Compose, set `SANDBOX_INTERNET_MAX` (`allow-list` or `full`) with the pinned egress image, public IPv4 resolvers, deny CIDRs and `agent-core-egress-upstream` bridge, ensure `AGENT_CORE_OFFLINE` is not `true`, and confirm with `agent-core status doctor`. On Kubernetes, set `SANDBOX_RUNNER_INTERNET_CEILING` on the runner and install the `agent-core-sandbox-egress` NetworkPolicy and the two egress admission rules ([Kubernetes driver settings](configuration.md#kubernetes-driver-settings-sandbox_runner_driverk8s)) |
| `runner-egress-unavailable`, `runner-unavailable`, `egress-image-missing` | The sandbox runner is unreachable, restarting, failed its egress probe, or cannot admit `SANDBOX_RUNNER_EGRESS_IMAGE`. Offline commands and local browser sessions still work where supported, new or widening internet grants are refused, and unchanged choices, whole-change narrowings or setting internet to `off` still save | Run `agent-core status doctor` and check the runner log and pinned egress image. Re-run the pre-flight `--doctor` check on Docker Compose before enabling traffic |
| `host-internet-limited` | The server ceiling or `TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE` is stricter than the agent's saved setting. Effective access clamps at runtime without rewriting the saved agent. A `public` agent capped to `approved-sites` with no usable saved sites stays offline | Raise the server ceiling or host list if intended, or edit the agent's approved sites within the server limit |
| `internet-revoke-pending` | An internet downgrade, `AGENT_CORE_OFFLINE=true`, or policy change is still waiting for the runner to confirm teardown. Commands and online browser visits pause until revocation succeeds | Restore runner reachability and check the engine log for `workspace-internet-revoke-failed` |
| `online-isolation` | Online browser sessions require gVisor (`runsc`) by default (`SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION=gvisor`), and Docker does not report `runsc`. File previews and offline local-folder sessions keep working | Install and register `runsc` with Docker, or explicitly opt in to `SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION=container` on Docker Compose if you accept running Chromium without gVisor |
| `policy-stale`, `runner-restarted`, `allowance-used`, `lease-too-short` | Runner egress settings changed or the runner restarted (voiding consent so the person asks again), the conversation reached its rolling 24-hour byte allowance (`SANDBOX_RUNNER_EGRESS_MAX_OUT_MB` / `SANDBOX_RUNNER_EGRESS_MAX_IN_MB`), or a command or browser timeout exceeds `SANDBOX_RUNNER_EGRESS_LEASE_MINUTES` minus one minute | Ask again after a policy change or restart, wait for the rolling 24-hour window or raise the egress caps, or raise `SANDBOX_RUNNER_EGRESS_LEASE_MINUTES` above the longest command and browser timeout |

### Answers pause with `token-agent-key-paused`, `token-agent-model-route-unavailable`, or `spend-unavailable`

Two distinct guards return `spend-unavailable` (telling the asker the agent is
unavailable right now) and mark the route `unavailable` on `/healthz` and the
Agents page:

1. **Model route key refused (`token-agent-model-route-unavailable`, `reason: "route-auth-failed"`):**
   Triggered immediately by HTTP `401` on a model call (`statusClass: "status-401"`),
   or by HTTP `403` (`statusClass: "status-403"`) when the route's unpaid probe
   (`GET https://openrouter.ai/api/v1/key` on OpenRouter's own address, or
   `GET <base>/models` on `openai`, `groq`, or a custom URL) also answers `401`
   or `403`. HTTP `402`, `429`, non-auth `403`, and local daily caps never
   trigger this state. While down, only that route and the agents bound to it
   are unavailable: other healthy routes keep answering, `/healthz` stays `200`
   (`ok: true`) until every configured route is `unavailable` (when `/healthz`
   returns `503`), the down route leaves `catalogue.modelRoutes` on the Agents
   page, and the engine probes on backoff (`30`, `60`, `120`, `240`, then
   repeating `300` seconds, +/-10% jitter) without spending model calls,
   re-reading a changed key file before each probe.
   - **Automatic 30-second key-file pickup and immediate recovery:** every 30
     seconds (`KEY_FILE_CHECK_MS`), the engine checks every key-file route
     (`apiKeyFile` or `AGENT_CORE_MODEL_API_KEY_FILE`): healthy (`ready`)
     routes stay stat-only until modified or replaced so rotated keys install
     automatically without waiting for a `401` or sending a reload signal,
     while `key-unavailable` routes retry reading on every 30-second check
     while the file exists on disk (so fixing permissions alone with
     `chmod 0600` recovers within about 30 seconds). If a route already entered
     `route-auth-failed`, replace the key file (matching owner-only
     `0400`/`0600` or Kubernetes `root:<engine group> 0440` custody rules, max
     `4096` bytes) and either wait for the next backoff probe (`reason: "probe-ok"`)
     or send `SIGHUP` (`docker compose -f compose.yml kill -s HUP engine`) or
     signed `POST /reload` to re-read the file and probe immediately
     (`token-agent-model-route-recovered`, `reason: "reload"`).
   - If the key comes from single-route `AGENT_CORE_MODEL_API_KEY` or
     `AGENT_CORE_OPENROUTER_API_KEY` in the environment, update it and recreate
     the engine container.

2. **OpenRouter key ceiling paused (`token-agent-key-paused`):**
   Applies only to OpenRouter's own address when `TOKEN_AGENT_KEY_READ_SECONDS`
   is set and `openRouterKeyCeiling` is not `false` (in multi-route mode, one
   ceiling poller runs per distinct OpenRouter key file; when no enabled route
   polls OpenRouter, startup logs `token-agent-key-ceiling-skipped` with
   `reason: "no-openrouter-route"` and never polls OpenRouter, which is
   expected and not an error). Inspect the `reason` field on
   `token-agent-key-paused`:
   - `key-limit-missing`: set a daily or total spending limit on the OpenRouter
     key.
   - `key-limit-above-ceiling`: lower the OpenRouter key's daily limit to at
     most the host's `dailyBudgetNanoUsd` (or route daily USD cap, summed
     across routes sharing that key file), or update the cap.
   - `limit-reset-not-daily`: use a key with a daily reset or no reset (total
     limit).
   - `read-failed`: check `cause` (`key-refused` for HTTP 401/403 or
     `no-fresh-read-expired` after `TOKEN_AGENT_KEY_READ_GRACE_SECONDS` elapses
     on transient errors) and verify the OpenRouter key and outbound
     connectivity.

### Multi-route startup, reload, and agent refusals

- **`token-agent-no-healthy-model-route` (startup exits with code `1` at step `"model routes"`):**
  No enabled route in `TOKEN_AGENT_MODEL_ROUTES_FILE` or
  `TOKEN_AGENT_MODEL_ROUTES` had a readable `apiKeyFile` at startup. Check the
  preceding `token-agent-model-route-unavailable` lines (`reason: "route-key-unreadable"`)
  and their `keyRefusal` code (`model-key-file-path`, `model-key-file-missing`,
  `model-key-file-outside`, `model-key-file-not-file`, `model-key-file-open`,
  `model-key-file-too-large`, or `model-key-file-unusable`), fix at least one
  enabled route's key file to satisfy the
  [key-file custody rules](configuration.md#model-key-file-custody-and-rotation),
  and start the engine again.
- **`route-key-unreadable` on one route while others boot:**
  When at least one enabled route in a multi-route catalogue has a readable key
  file, the engine starts and serves the healthy routes (`/healthz` returns
  `200`, `ok: true`). Only the route whose `apiKeyFile` could not be read
  starts `unavailable` (`reason: "route-key-unreadable"`), and only agents
  bound to that route stay stopped (Agents page mode emits
  `model-route-key-unavailable` via `page-source-entry-refused`;
  `TOKEN_AGENT_REGISTRY` file mode with a routes document logs
  `token-agent-not-started` or `token-agent-stopped` with `reason: "disabled"`).
  While the file exists on disk, the engine retries reading it on every
  30-second poll (healthy routes remain stat-only until modified or replaced),
  so fixing the file or its permissions alone (for example, `chmod 0600`
  without recreating the file) recovers the route automatically within about 30
  seconds, logs `token-agent-model-route-recovered` (`reason: "key-file"`), and
  starts its agents (or send `SIGHUP` / signed `POST /reload` to recover
  immediately with `reason: "reload"`).
- **Agent stopped or refused for its model route (`model-route-unavailable`,
  `model-route-key-unavailable`, `disabled`, `spec-refused`, or `model-unpriced`):**
  How the engine reports a route mismatch or unreadable route key depends on
  the registry mode: Agents page mode emits `model-route-unavailable` or
  `model-route-key-unavailable` (`page-source-entry-refused`);
  `TOKEN_AGENT_REGISTRY` file mode with a routes document keeps affected agents
  stopped with `token-agent-not-started` or `token-agent-stopped`
  (`reason: "disabled"`); single-route file mode refuses the registry with
  `spec-refused`.
  - Missing, disabled, or mismatched route (`model-route-unavailable` on the
    Agents page, `reason: "disabled"` in multi-route file mode, or
    `spec-refused` in single-route file mode): in `TOKEN_AGENT_REGISTRY`, bind
    each agent with
    `"profile": { "model": { "provider": "<provider>", "id": "<modelId>" } }`
    (adding `"address"` only when the route sets `url`), or choose the route on
    the Agents page. In multi-route mode, agents without `profile.model` stay
    stopped rather than using a default route; an agent also stays stopped when
    its route ID or `address` is not in the routes document or its route has
    `enabled: false`. In single-route mode, the profile's provider, address, or
    classed model ID must match the host's configured route. Update the agent's
    `profile.model` (or Agents page selection) or enable/add the route and
    reload.
  - Unreadable route key (`model-route-key-unavailable` on the Agents page, or
    `reason: "disabled"` in multi-route file mode): the agent's route is
    configured and enabled, but its `apiKeyFile` could not be read
    (`route-key-unreadable`). Fix the key file (or its permissions with
    `chmod 0600`) and wait up to 30 seconds or reload.
  - `model-unpriced`: daily budgets are active and the agent's route is served
    by the host, but its model has no configured USD prices and is neither
    `unmetered` nor `local` (for example, a legacy unclassed single route
    missing `AGENT_CORE_MODEL_*_PRICE_PER_MILLION` and
    `AGENT_CORE_USAGE_CURRENCY=USD`).
- **Routes or registry hot-reload refused (`POST /reload` HTTP `409`, `token-agent-model-routes-reload`, or `token-agent-reload`):**
  On `POST /reload`, routes are validated, staged, read for key limits, and
  published in one step before the registry step runs.
  When routes are refused, `POST /reload` answers HTTP `409` with
  `{"outcome":"refused","scope":"routes","reason":"<code>"}` and leaves the
  registry unread. On validation refusals (`invalid`, `version-regressed`,
  `model-route-class-required`, `model-route-cap-required`,
  `model-url-provider-mismatch`, `model-route-key-shaped`,
  `token-agent-key-ceiling-unavailable`, `peer-route-cap`) and pre-publication
  `stopping`, nothing from the new routes document is published: the running
  catalogue version, routes, caps, and key ceilings stay as before, staged
  routes are released, no agent is rebuilt or started, and
  `token-agent-model-routes-reload` logs `outcome: "refused"` with `reason`
  (during shutdown, routes still stop because the host is shutting down).
  When the registry step is refused, `POST /reload` answers HTTP `409` with
  `{"outcome":"refused","version":<registry>,"reason":"<code>"}` (no `scope`,
  no `routes` field; `version` omitted on `invalid`), and `token-agent-reload`
  logs `outcome: "refused"` (`invalid`, `version-regressed`,
  `host-settings-changed`, `team-mismatch`, `identity-changed`,
  `spec-refused`, `token-unreadable`, or `stopping`). If shutdown starts after
  route publication, the published routes stay published (with
  `token-agent-model-routes-reload` applied logged), agent rebuilds are
  skipped, and the registry step refuses `POST /reload` across both file and
  Agents page modes, returning that registry-scoped HTTP `409` with
  `reason: "stopping"` and emitting the request's `token-agent-reload` refusal
  log. Check `reason` on a routes refusal:
  - `invalid`: unreadable file, malformed JSON, schema violation, unknown field,
    inline key field, missing URL for a non-fixed provider, duplicate route ID,
    or invalid data policy.
  - `version-regressed`: the file's `version` is lower than the currently
    loaded version.
  - `model-route-class-required`: a route omitted `class` (`priced`,
    `unmetered`, or `local`).
  - `model-url-provider-mismatch`: a route's `url` is another known
    provider's own address ([above](#the-engine-refuses-a-model-route-with-model-url-provider-mismatch-or-model-route-key-shaped)).
  - `model-route-key-shaped`: a route's `provider` or `modelId` is shaped like
    a key.
  - `model-route-cap-required`: a `priced` route has neither `dailyCapUsd` /
    `dailyCapNanoUsd` nor a host `dailyBudgetNanoUsd`, or an `unmetered` route
    omitted `dailyCallCap`.
  - `token-agent-key-ceiling-unavailable`: `TOKEN_AGENT_KEY_READ_SECONDS` is
    set, an OpenRouter-native route did not set `openRouterKeyCeiling: false`,
    and neither the host nor that route supplies a daily USD cap.
  - `peer-route-cap`: the reloaded routes document lists more routes than the
    Agents page's negotiated `peerLimits.maxModelRoutes` cap (seeded at `32`
    when no larger peer ceiling is stored, including against legacy `< 1.8.0`
    pages). Trim the document to the peer cap or wait until the page advertises
    a higher `peerLimits.maxModelRoutes`.
  - `stopping`: the engine began shutting down (or lost its database ownership
    lock) before route publication (including during key-limit reads); nothing
    from the new document is published and staged routes are released.
  - `unavailable` (`POST /reload` HTTP `409` with `scope: "routes"` only): the
    routes reload threw unexpectedly, with no rollback. If this occurred after
    publication while applying the new routes to agents, the new routes
    document is already published and running, the
    `token-agent-model-routes-reload` applied line is logged, agents on
    changed routes may already be rebuilt, and the registry is not read by
    that request (an unexpected error while building routes before publication
    publishes nothing).

### `agent-core usage` fails (`POST /v1/usage`) or falls back to direct Postgres

In token mode, `agent-core usage` calls the running engine's signed
`POST /v1/usage` first (6-second timeout, `redirect: "manual"`, signed with
`TOKEN_AGENT_RELAY_SECRET_FILE`, falling back to
`AGENT_CORE_ROCKETCHAT_APP_SECRET` when unset or empty) and falls back to
reading Postgres directly **only** on a proven unreachable connection error:

- **Engine refused the request or read was blocked (`agent-core usage` exits
  `BLOCKED`, code `2`, no Postgres fallback):** inspect the CLI message and
  the engine log for `token-agent-ingress-refused` with `door: "usage"` or
  `token-agent-usage-failed`:
  - HTTP `405` (`reason: "method"`): only `POST` is accepted on `/v1/usage`.
  - HTTP `413` (`reason: "size"`): request body exceeded `1000` bytes.
  - HTTP `400` (`reason: "shape"`): body must be strict JSON
    `{"kind":"usage","nonce":"<uuid>"}`.
  - HTTP `401` (`reason: "signature"` or `reason: "replay"`): HMAC signature
    mismatch, host clock skew over 5 minutes, or a reused nonce (`/v1/usage`
    returns `401` on replay). Verify `TOKEN_AGENT_RELAY_SECRET_FILE` (or
    `AGENT_CORE_ROCKETCHAT_APP_SECRET` fallback) matches the engine's relay
    secret file.
  - HTTP `503` (`token-agent-usage-failed`): the engine could not read
    `<TOKEN_AGENT_SCHEMA>.token_agent_usage*`; check `errorClass` and
    `errorCode` in the engine log (`token-agent-usage-failed` logs only those
    two fields, omitting cause fields and HTTP status) and verify Postgres
    connectivity.
  - Any non-`200` HTTP response, including other `2xx` statuses such as `206`
    and `3xx` redirects (`redirect: "manual"` prevents following redirects or
    treating them as unreachable), exits `BLOCKED` with `"The running service
    refused the usage read"`.
  - `agent-core usage` also exits `BLOCKED` without falling back when
    `TOKEN_AGENT_RELAY_SECRET_FILE` cannot be read (`"The relay secret file
    could not be read"`), when `/v1/usage` times out after 6 seconds or aborts
    (`"The running service's usage read did not finish"`), when a TLS,
    protocol, or other non-unreachable transport failure occurs (`"The running
    service's usage read failed before it answered"`), or when the JSON fails
    full `checkedUsageReport` validation, including exact string checks on
    `budget.state` (`"The running service's usage read was invalid"`).
- **Direct Postgres fallback (`ATTENTION`, code `1`, `consistency: { source: "database", settled: false }`):**
  The CLI printed `"Read directly from the database because the service is
  unreachable"` because connecting to `POST /v1/usage` failed with one of the
  enumerated unreachable connection codes (`ECONNREFUSED`, `ENOTFOUND`,
  `EAI_AGAIN`, `ECONNRESET`, `EHOSTUNREACH`, `ENETUNREACH`, `EHOSTDOWN`,
  `ENETDOWN`, `EPIPE`, `ETIMEDOUT`, or `UND_ERR_CONNECT_TIMEOUT` on the error
  or its `cause` chain). Check that the engine process is running and that
  `AGENT_CORE_SERVICE_URL` (default `http://127.0.0.1:<TOKEN_AGENT_PORT>`)
  points to its HTTP listener.

### External connector rate limits (`connector-rate-limited` / HTTP 429)

External MCP connector throttling is separate from **model-provider HTTP 429**
(`"I failed: provider error (HTTP 429)"`, where the engine retries LLM
completions 3 times by default and asks the person to try again shortly; see
[Other replies](using.md#other-replies)). How the engine and connector CLI
handle HTTP `429` from an external connector depends on when it happens:

- **Setup and listing (`add`, `refresh`, and periodic re-list):**
  - During CLI `add` and `refresh`, an HTTP `429` waits once for a reset up to
    `60` seconds away (from numeric `retry-after` in seconds, or
    `x-ratelimit-reset` as seconds from now, epoch seconds, or epoch
    milliseconds; HTTP-date `retry-after` is not read) and tries listing once
    more. If the wait is longer than 60 seconds, unstated, or a second `429`
    arrives, the command refuses with `connector-rate-limited` (carrying whole
    seconds in `retryAfterSeconds` when stated within an hour) and saves
    nothing ([`add`](connectors.md#add)).
  - During background re-listing of a shared or `--auth none` connector, HTTP
    `429` logs `connector-relist-refused` with `reason: "connector-rate-limited"`
    (and optional `retryAfterSeconds`). Two consecutive
    `connector-relist-refused` failures close the connector
    (`connector-closed`, `reason: "relist-failed"`) and withhold its tools
    (`connector-unreachable`) until a later listing succeeds
    (`connector-reopened`, `reason: "relist-succeeded"`). Wait the stated
    seconds, raise `TOKEN_AGENT_CONNECTOR_RELIST_MINUTES` (default `15`, max
    `1440`), or coordinate request budgets with the connector provider
    ([Re-listing, closures and the drop file](connectors.md#re-listing-closures-and-the-drop-file),
    [Connectors log fields](log-fields.md#connectors)).
- **Personal connectors add a listing check on every call:** a personal
  connector is never re-listed in the background; instead, every call runs an
  extra `tools/list` digest check under the asker's token before `tools/call`
  (compared with a shared connector), consuming extra provider request budget.
  MCP session setup (`initialize` and `notifications/initialized`) and
  multi-page listings (up to four pages) can add further HTTP requests
  depending on the server and provider accounting. An HTTP `429` during session
  setup or personal listing stops the answer, keeps the person's sign-in
  intact, and tells them `"This connector is not answering right now. Try again
  in a moment."`
  ([Personal connector tokens](connectors.md#personal-connector-tokens)).
- **Live tool calls (never automatically replayed):**
  - **Call setup (`tools/list` or session open before `tools/call`):** no tool
    call was sent. The engine logs `connector-call` with
    `outcome: "connection-rate-limited"` (and optional `retryAfterSeconds`) and
    writes no tool-call (`connection-tool`) access-ledger row (a personal
    connector whose `tools/list` check ran still records a `connection-listing`
    ledger row with `outcome: "error"` when `tools/list` fails). For shared or
    `--auth none` connectors, it tells the model the tool was not run and may
    be tried again after waiting; for a personal connector, an HTTP `429`
    during session setup or personal listing stops the answer, keeps the
    person's sign-in intact, and tells the person `"This connector is not
    answering right now. Try again in a moment."`
    ([What the model sees](connectors.md#what-the-model-sees),
    [Personal connector tokens](connectors.md#personal-connector-tokens)).
  - **On `tools/call` itself:** the engine cannot tell whether the external
    server acted before throttling. It logs `connector-call` with
    `outcome: "connection-outcome-unknown"` (and optional `retryAfterSeconds`),
    writes an access-ledger row (`outcome: "unknown"`, `status: 429`), closes
    any approval card action row as `unknown`, and **never retries or replays
    the action automatically**. Wait `retryAfterSeconds` (or a minute if
    unstated) and check the external system before retrying
    ([What the model sees](connectors.md#what-the-model-sees)).

### If a credential leaked

Have the integration's **company owner role** revoke or disable the exposed
credential at its provider through the **company-owned service account**
straight away (accept tool downtime until replaced). Then issue a fresh
credential, update the corresponding secret file under `ENGINE_ROOT/secrets/`
(or `ENGINE_ROOT/agents/` for a bot token, or connector secret store), and
recreate the engine container
(`docker compose -f compose.yml up -d --no-deps --force-recreate engine`) so
the new secret takes effect (for `apiKeyFile` or
`AGENT_CORE_MODEL_API_KEY_FILE`, the 30-second key-file check installs the
replacement automatically, or `SIGHUP` / signed `POST /reload` installs it
immediately, while keeping the retired key redacted in the scanner for 60
minutes). If `relay_secret` leaked, rotate it in both
`ENGINE_ROOT/secrets/relay_secret` and the token relay app's Rocket.Chat
settings.

## Still stuck

Ask your team's operator with what you asked, where, and what the bot answered
(never paste customer data or credentials).
