# Operating it

This page is for the [operator](glossary.md#operator): the person who runs
the engine, checks that its agents answer, and puts things right
when they do not. You do not need to know how the service is built to use
it.

The page has two parts. [Your routine](#your-routine) covers what you do on
a normal day: check health, upgrade, roll back, change a setting, and look
into a problem. [Reference](#reference) holds the detail behind each of
those. Host setup and Compose commands are in
[the token-engine guide](../deploy/engine/README.md), and a first install
is in [Deploying](deploying.md). Words in
links are explained in the [glossary](glossary.md).

## Before you start

You use `agent-core`, the [CLI](glossary.md#cli), together with the host
commands in [`deploy/engine/`](../deploy/engine/README.md).

[Build the CLI and relay](deploying.md#build-from-source) with Node 22.
In this guide, `agent-core` runs that CLI. From a trusted checkout with
`npm ci --ignore-scripts` complete, you can also run `node tools/cli/main.ts`.

Three rules hold for every CLI command:

- **Every answer starts with one word**: `OK`, `ATTENTION`, `BLOCKED` or
  `ERROR` ([what each means](glossary.md#ok-attention-blocked-and-error)).
  Then come the evidence and at most one suggested next command.
- **A command that changes something only prints its plan.** It says
  "Plan only, nothing changed". Run it again with
  [`--apply`](glossary.md#--apply) to make the change, and answer `y` when
  it asks `Apply to <target>? [y/N]`.
- **Pass `--target <name>`** to choose which
  [target](glossary.md#target) a workspace command acts on. Inside the
  released engine container, `status` and `usage` act on the running token
  engine beside them without a target (`usage` calls the engine's signed
  `POST /v1/usage` first and falls back to reading
  `<TOKEN_AGENT_SCHEMA>.token_agent_usage*` directly from Postgres only when
  the engine is unreachable; `receipt` and `ledger` read the `agent_memory`
  schema through the image driver; see
  [The agent-core CLI](#the-agent-core-cli)).

## Your routine

### Every day: check that the bot answers

Check the Rocket.Chat token relay app and its settings from your operator
machine, and the engine health on the engine host:

```bash
agent-core app show --target <name>
```

On the engine host, check `/healthz` or run `agent-core status` inside the
engine container ([Status](#status)):

```bash
curl -fsS http://127.0.0.1:8090/healthz
docker compose -f compose.yml exec engine agent-core status
```

### When something looks wrong

Start from what you see in [Troubleshooting](troubleshooting.md). It is
ordered by symptom and says who fixes each one. Then inspect the engine
container's recent JSON log (`docker compose -f compose.yml logs --tail 20 engine`
on Compose).
Each line is one event, such as `answered` or `failed`, with ids, counts,
and error classes. It never holds the question, the answer, or a
credential, so it is safe to share with a colleague.

### Every week

- **Check that the access ledger writes.** The engine refuses to use a
  record it could not log. If the log shows
  `ledger-write-failed`, find out why ([Access ledger](#access-ledger)).
- **Verify backups include both Postgres and agent files.** When
  `TOKEN_AGENT_WORKSPACE_ROOT` is enabled, include the `agent_files` volume in
  your backup schedule alongside `pgdata`
  ([Agent files and backups](#agent-files-and-backups)).

### Upgrade the engine and relay

1. [Build the candidate image, relay zip and CLI](deploying.md#build-from-source)
   from the same commit. Keep the existing image, zip and settings for rollback.
2. Run the read-only pre-swap release self-check against the candidate image
   before replacing the live engine:
   On Docker Compose, run the `--entrypoint sh` pre-swap self-check command
     (including `-f compose.multi-route.yml` and/or `-f compose.sandbox.yml`
     when active; see
     [Pre-swap release self-check](../deploy/engine/README.md#pre-swap-release-self-check)).
   Run the check on the engine host. Step `1` (`config`) validates
   `TOKEN_AGENT_ADMIN_MODE` (`exit 2`,
   `setting-invalid: TOKEN_AGENT_ADMIN_MODE`). It also fails a single route
   that does not name its provider and model with `errorCode`
   `model-provider-required` and `settings` listing the missing settings
   (set `AGENT_CORE_MODEL_PROVIDER` and `AGENT_CORE_MODEL`;
   [Configuration](configuration.md#model-provider-and-key)). A route on
   another known provider's own address (`model-url-provider-mismatch`), or
   with a provider or model id shaped like a key (`model-route-key-shaped`),
   also fails `config`, for a single route and for a routes document. A
   provider or model id holding a model key the self-check read, or the
   engine's GitHub, Jira or web-search credential, fails
   `registry-and-routes` with `errorCode` `model-route-key-shaped`. The new
   engine makes some tables, columns and indexes itself at start: the four
   `admin_*` tables (ADR 0079), and every
   column an older release's tables lack. `service/token-agent/schema-spec.ts`
   marks them `createOnStart`. Every mode, `--mode=post-restore` included,
   treats them as optional on an existing owned schema, so a database from any
   older release passes before the swap. Fresh schemas still require them, and
   so does `--expect-started` (step 4). When `TOKEN_AGENT_ADMIN_MODE` is `hybrid` or `postgres-primary`, Step
   `4b` (`admin-state`) also runs read-only, including under `--mode=pre-cutover`
   and `--skip-mounts` (skipping with `skip-mounts` only when neither
   `TOKEN_AGENT_ADMIN_KEK_FILE` nor `TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE` is
   set and the fallback `<registry>.key` resides inside an unmounted workspace
   or claimed-tokens volume). It validates `TOKEN_AGENT_ADMIN_KEK_FILE` and
   `TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE` (which is always parsed and
   validated when set, even beside a KEK, and kept for key adoption when
   upgrading from a dedicated fingerprint key to a KEK) or `<registry>.key`,
   checks that every `sealed-db` secret opens (`unopened`), every `host-ref`
   secret reads using `TOKEN_AGENT_CONNECTOR_SECRETS_DIR` (`unreadable`), and
   readable `host-ref` values match their stored fingerprints under the recorded
   key when held (`mismatched`). Every non-empty check reports `mismatched` and
   `fingerprintKeyChanged` alongside `unopened` and `unreadable`, with reason
   precedence `admin-secret-unreadable` (`fail` on `post-restore`, `degraded`
   before cutover), then `admin-secret-fingerprint-mismatch` (`degraded` for
   readable swapped slots), then `admin-fingerprint-key-changed` (`degraded`).
3. Upgrade the relay app and the engine as described in
   [Rollout and rollback order](#rollout-and-rollback-order).
4. Confirm health via `agent-core app show --target <name>`, `/healthz`,
   and `agent-core status` inside the engine container. Then run the same
   self-check against the running engine with `--expect-started` added: it
   fails `schema-drift` if the new engine's start did not make every
   `createOnStart` table, column and index. It cannot be combined with
   `--allow-fresh-db`.
   To check which relay app calls the engine without asking a model, run
   `/agent <alias> status` in Rocket.Chat (Agent Core relay `0.1.6+`; a bare
   `/agent` never reaches the engine), then read `/healthz`: `relayVersion`
   should equal `appVersion`. If it does not, see
   [The relay app calling the engine is a different version](troubleshooting.md#the-relay-app-calling-the-engine-is-a-different-version).
5. [Check the installation](deploying.md#check-that-it-works) with an allowed
   user in a test room and confirm the relay forwards the command.

When the old token engine stops, every agent stops accepting new questions
immediately (`GET /healthz` returns `503` once none is listening) and aborts
any in-flight answer runs, waiting up to 15 seconds for aborted work to settle
before persisting token state, flushing usage writes, and releasing the
database ownership lock ([Stopping](#stopping)). Upgrade when no answer is in
flight if you want to avoid interrupting active replies.

### Roll back

[Rollout and rollback order](#rollout-and-rollback-order) gives the order of
the engine and the relay app, and the connector registry step. See
[the token-engine guide](../deploy/engine/README.md) for host rollback steps.

### Change a setting

How a change takes effect depends on where the setting lives
([Configuration](configuration.md)):

- **Model key files (`apiKeyFile` in a routes document, or
  `AGENT_CORE_MODEL_API_KEY_FILE`):** replace the key file on disk (keeping
  owner-only `0400`/`0600` or Kubernetes `root:<engine group> 0440`
  permissions). Every 30 seconds (`KEY_FILE_CHECK_MS`), the engine runs a local
  check on every key-file route: healthy (`ready`) routes stay `stat`-only
  (zero network traffic and zero model calls) and re-read only when modified or
  replaced, installing rotated keys automatically without waiting for a `401`
  or sending a reload signal. Routes that started or became `key-unavailable`
  retry reading locally on every 30-second check while the file exists on disk,
  so fixing permissions alone (for example, `chmod 0600`) recovers the route
  and its agents automatically within about 30 seconds without recreating the
  file (`token-agent-model-route-recovered`, `reason: "key-file"`); when a
  previously unreadable OpenRouter-native route recovers with
  `TOKEN_AGENT_KEY_READ_SECONDS` set, initializing its key ceiling still makes
  an unpaid `GET /api/v1/key` read. Sending `SIGHUP` or signed `POST /reload`
  still applies a key change immediately without waiting up to 30 seconds and
  also probes an auth-failed route right away.
- **Model routes file (`TOKEN_AGENT_MODEL_ROUTES_FILE`) or agent registry
  (`TOKEN_AGENT_REGISTRY`):** edit the JSON file on disk and reload without
  restarting the container using a signed `POST /reload` (for an ordered
  routes-then-registry reload or an immediate Agents page re-read) or
  `docker compose -f compose.yml kill -s HUP engine` ([how `SIGHUP` and
  `POST /reload` differ](#running-the-service)). Route reloads run one at a
  time. The engine parses and validates the whole document (schema, `version`,
  caps, and key-ceiling plans), builds the new routes beside the running ones,
  and reads OpenRouter key limits before publishing anything in one step:
  - On any validation refusal (`invalid`, `version-regressed`,
    `model-route-class-required`, `model-route-cap-required`,
    `token-agent-key-ceiling-unavailable`, `peer-route-cap`) or when shutdown
    starts before publication (including during key-limit reads, returning
    `scope: "routes"`, `reason: "stopping"`), nothing from the new document is
    published: the previous catalogue version, routes, caps, and key ceilings
    stay as before, staged routes are released, no agent is rebuilt or started,
    and `POST /reload` returns HTTP `409` without reading the registry (during
    shutdown, routes still stop because the host is shutting down).
  - If shutdown begins after route publication, the published routes stay
    published (with their `token-agent-model-routes-reload` applied line
    logged), the reloader skips rebuilding or starting agents, and the registry
    step refuses `POST /reload` as stopping across both file and Agents page
    modes, returning HTTP `409`
    `{"outcome":"refused","version":<registry>,"reason":"stopping"}` (no
    `scope`, no `routes` field) and logging the request's `token-agent-reload`
    refusal.
  - An unexpected error returns HTTP `409` with `scope: "routes"`,
    `reason: "unavailable"` with no rollback: if it occurs after publication
    while applying the new routes to agents, the new routes document is
    already published and running, the `token-agent-model-routes-reload`
    applied line is logged, agents on changed routes may already be rebuilt,
    and the registry is not read by that request (an unexpected error while
    building routes before publication publishes nothing).
  When applied:
  - Unchanged ready routes keep their dispatch, key, health state, and
    OpenRouter key ceiling running untouched (checking any changed key file,
    probing any down route immediately, and refreshing OpenRouter ceilings), so
    answers on unchanged ready routes keep running across reloads without
    interruption. Each OpenRouter key ceiling belongs to its key file path and
    keeps its open holds and charges across reloads. Any single provider HTTP
    request already dispatched before a reload finishes under the cap, prices,
    and key ceiling it started on, while every subsequent provider request of
    an already-running (or just-renewed) answer (next step or retry) checks
    that its route is still the published one: if a reload deleted, disabled,
    or replaced that route, that next request is refused before sending
    (`ModelCallRefused`), no retry runs, the run logs `failed` with
    `category: "spend limit"` and `errorClass: "ModelCallRefused"`, the
    placeholder message is edited to the team's usage-limit notice
    (`spendLimit`), and the spend hold releases cleanly. An already-queued turn
    whose slot opens after a reload (before or after agent rebuild) renews
    against the published routes and cap: if its route was replaced, it renews
    onto the new route's cap and runs on the new route; if its route was
    deleted, disabled, or lost its key, it refuses without calling the
    provider, posts the unavailable notice where the answer would have gone,
    logs `token-agent-refused` with `reason: "spend-unavailable"`, and releases
    its hold (if the agent stops first, queued turns abort silently with zero
    model calls). A newly arriving turn in the brief pre-rebuild window also
    refuses with `spend-unavailable` without calling the provider (posting the
    notice in the thread for mentions and DMs, or returning `unavailable` to
    the relay for `/agent`).
  - Only agents bound to added, changed, disabled, removed, or recovered routes
    rebuild, stop, or start. In Agents page mode, previously read agent entries
    are re-judged in memory without making extra page reads.
  - When every route in a multi-route catalogue temporarily goes down, the host
    keeps running so key-file recovery, an unpaid probe recovery, or a later
    reload restarts affected agents cleanly.
  Host-level settings and agent identities still require a restart.
  Each agent id is used once (ADR 0079
  section 3). A `token-agent-file-entry-held` line with `agent-id-retired`
  means the entry's id was already used with another bot or by another
  source: give the entry a new id.
- **Dynamic agent place limits (Agents page `1.8.0`):** when connected to an
  Agents page that negotiates report contract `1.8.0`, privileged workspace
  administrators can adjust per-engine `maxPlaces` live with no file edit and
  no engine restart; `limits.maxModelRoutes` is echoed in
  `capacity.maxModelRoutes` for the page picker, while engine route trimming
  and `peer-route-cap` reload refusal follow `peerLimits.maxModelRoutes` and
  `TOKEN_AGENT_MAX_MODEL_ROUTES`. The engine applies validated values on the
  next report reply (`token-agent-limits-updated`) and persists them in
  `<schema>.token_agent_peer_state` across restarts. Lowering `maxPlaces` or
  `TOKEN_AGENT_MAX_AGENTS` below current usage is non-destructive: existing
  bound agents stay running and keep their files and standing approvals, while
  only new claims are refused (`capacity-full`) and the engine logs
  `token-agent-over-capacity`. Released seats stay in reports and replay across
  restarts while still listed in `tokenClaims` or reply `heads`, then are
  acknowledged (`release_acked_at`) and pruned from active capacity after a
  `2xx` report once absent from both. Breaking upgrade requirement for
  unbudgeted hosts: any host with `TOKEN_AGENT_CLAIMED_TOKENS_DIR` set now
  requires `host.dailyBudget*` at startup (a claim-only host that previously
  left `TOKEN_AGENT_REGISTRY` unset must supply `TOKEN_AGENT_REGISTRY` with
  `{"agents":[],"host":{"dailyBudgetUsd":"..."}}`); when
  `host.maxAgentDailyBudget*` is unset, the per-agent ceiling defaults to the
  host daily budget and can be lowered explicitly.
  See [Dynamic places and engine ceilings](configuration.md#dynamic-places-and-engine-ceilings)
  and ADR 0075 for defaults, ceilings, and
  staging load-proof requirements.
- **Other engine environment or mounted secret files (`engine.env`, `.env`,
  inline `TOKEN_AGENT_MODEL_ROUTES`, `ENGINE_ROOT/secrets/`):** update the file
  and recreate the engine container
  (`docker compose -f compose.yml up -d --no-deps --force-recreate engine`,
  adding `-f compose.multi-route.yml` after `-f compose.yml` in multi-route
  mode; see [the token-engine guide](../deploy/engine/README.md)).
- **Token relay app settings:** update `engine_url`, `relay_secret`, or
  optional `routes_json` on the app's settings page in Rocket.Chat
  ([App settings](configuration.md#app-settings)).

Revoking a credential at its provider applies straight away: ask the person
who manages the company's account for that service to revoke or disable the
old value at its provider through the company-owned service account (never
a personal account) as soon as the replacement works, and if a credential
may have leaked, revoke it straight away.

### Add a second provider and move one agent to it

Switching from single-route environment variables to a multi-route catalogue
requires **one** container restart (which briefly stops agents and aborts any
in-flight answers; see [Stopping](#stopping)). Once the engine runs in catalogue
mode, later route edits and agent moves happen live without restarting the
container or disrupting agents on unchanged routes.

1. **Create the provider key files.** Put each provider's API key (both your
   existing route and the new provider) in its own regular file under
   `${ENGINE_ROOT}/secrets/model-keys/`, for example
   `${ENGINE_ROOT}/secrets/model-keys/groq_api_key` and
   `${ENGINE_ROOT}/secrets/model-keys/openai_api_key`. Each file must be owned
   by the engine user (`1000:1000` on Compose) with mode `0600` or `0400` (or
   `root:<engine group> 0440` under Kubernetes with `runAsGroup` matching the
   pod's shared volume group `fsGroup`, mounted in the engine container only).
2. **Write the routes JSON document.** Create
   `${ENGINE_ROOT}/model-routes/model-routes.json` declaring both your existing route and
   the new provider route (each with `id`, `provider`, `modelId`, `class`,
   `apiKeyFile` under `/run/secrets/model-keys/...`, cap, and `dataPolicy`; see
   the [example routes document](configuration.md#multi-route-catalogue-token_agent_model_routes_file-and-token_agent_model_routes)).
3. **Bind every existing agent before the first switch.** Multi-route mode has
   no silent default route: any unbound agent starts disabled, and `/healthz`
   returns `503` if zero agents listen. Before recreating the container, bind
   every existing agent that should keep running on the original route:
   - In `TOKEN_AGENT_REGISTRY`, set `profile.model` to
     `{ "provider": "<provider>", "id": "<modelId>" }` (adding `"address"` only
     when the route sets `url`) on every unbound agent, preserve any
     already-explicit bindings, confirm every bound route appears in
     `model-routes.json`, and increment the registry `version`.
   - On the Rocket.Chat Agents page, select the explicit model for every agent
     that relied on the host default, preserving any already-explicit selections
     and confirming each one appears in `model-routes.json`.
4. **First switch from single-route env vars: add the multi-route Compose
   file and recreate once.** [`deploy/engine/compose.multi-route.yml`](../deploy/engine/compose.multi-route.yml)
   sets `TOKEN_AGENT_MODEL_ROUTES_FILE=/var/lib/agent-core/model-routes/model-routes.json`,
   mounts `${ENGINE_ROOT}/model-routes/` and `${ENGINE_ROOT}/secrets/model-keys/`
   read-only, and stops mounting `secrets/model_api_key`, so the engine no
   longer exports `AGENT_CORE_MODEL_API_KEY` ([Multi-route mode](../deploy/engine/README.md#multi-route-mode)).
   In `engine.env`, remove all single-route `AGENT_CORE_MODEL*`,
   `AGENT_CORE_OPENROUTER_*`, `OPENROUTER_BASE_URL`, `OPENAI_BASE_URL`,
   `GROQ_BASE_URL`, and `ANTHROPIC_BASE_URL` variables (keep `AGENT_CORE_MODEL_RETRY_WAITS_SECONDS` if
   set). Then recreate the engine container once with both Compose files:

   ```bash
   docker compose -f compose.yml -f compose.multi-route.yml up -d --no-deps --force-recreate engine
   ```

   Pass both files to every later Compose command for this deployment.
5. **Confirm both routes are healthy and existing agents are listening.** On the
   engine host, run both checks before moving any agent (the health check
   uses the host port, `8090` unless `ENGINE_PORT` sets another):

   ```bash
   curl -fsS "http://127.0.0.1:${ENGINE_PORT:-8090}/healthz"
   docker compose -f compose.yml -f compose.multi-route.yml exec engine agent-core status
   ```

   Confirm `/healthz` reports `"ok": true` with both entries in `routes` showing
   `"state": "available"`, and `agent-core status` shows your existing bound
   agents listening.
6. **Move one agent to the new route.** In `TOKEN_AGENT_REGISTRY`, update that
   agent's `profile.model` object to
   `{ "provider": "<provider>", "id": "<modelId>" }` (adding `"address"` only
   when the route sets `url`), increment `version`, and reload (step 7), or
   select the new route for that agent on the Rocket.Chat Agents page. Only that
   agent rebuilds; the other bound agents on the existing route stay untouched.
7. **On later edits to the routes file or registry, reload without restarting.**
   Increment `version` in the mounted routes JSON file (or registry), then
   trigger a reload: send a signed `POST /reload` with
   `{"kind":"reload","nonce":"<uuid>"}` signed with the relay secret
   (`x-agent-core-timestamp` and `x-agent-core-signature`; see
   [active token-engine routes](agent-builder-contract.md#active-token-engine-and-token-relay-routes)),
   or send `SIGHUP`
   (`docker compose -f compose.yml -f compose.multi-route.yml kill -s HUP engine`)
   when using file-mode `TOKEN_AGENT_REGISTRY`.

## Reference

You need this part only when the routine above points here, or when you
want to know why something behaves as it does. Each section stands on its
own.

- [The agent-core CLI](#the-agent-core-cli): every command and exit code
- [Agents through the admin API](#agents-through-the-admin-api)
- [Running the service](#running-the-service): HTTP endpoints, `/healthz`, and opt-in Prometheus `/metrics`
- [Running one copy](#running-one-copy): why a second copy waits
- [Stopping](#stopping): what happens during a release or restart
- [Status](#status): checking engine and relay health
- [Access ledger](#access-ledger), [Agent files and backups](#agent-files-and-backups), [Forgetting a thread](#forgetting-a-thread) and [Skills](#skills)
- [Build from source](deploying.md#build-from-source)
- [Turning on Jira](#turning-on-jira)
- [Model usage](#model-usage): token usage and daily spend tables
- [Standalone Postgres stack](#standalone-postgres-stack): what `deploy/shared-postgres/` provides

## The agent-core CLI

`agent-core` is the operator CLI
(ADR 0033). Commands
read noun then verb.

| Command | Answers |
| --- | --- |
| `agent-core status` | Is the service up, and which token agents are listening? (image driver inside the engine container; [Status](#status)) |
| `agent-core status doctor` | Can this engine run commands in a box? Asks the sandbox runner the self-check's signed doctor question: `OK` ready, `ATTENTION` not set up, or ready but reporting a check as false, `BLOCKED` not ready with its fixed reason, `ERROR` no signed answer ([Sandboxed commands](#sandboxed-commands-opt-in)) |
| `agent-core usage` | Calls the running token engine's signed `POST /v1/usage` first (settling queued writes for up to 2 s across all built agents and applying live route catalogue prices and classes), falling back to reading `<TOKEN_AGENT_SCHEMA>.token_agent_usage*` directly from Postgres only when the engine is unreachable; does not read `token_agent_spend` ([Model usage](#model-usage)) |
| `agent-core skills fetch` | Copy the pinned skills into a skills source folder (`--pin <file>`, or `--team` for a team that still pins its own). (`agent-core skills show` currently expects `skillsCommit` in `/healthz`, which the token engine does not return yet; check `pin.json` in the skills source folder instead) |
| `agent-core skills list` | Each agent's skills and their state, from the running engine (`read:ops`; [Moving the skills version on a Compose host](#moving-the-skills-version-on-a-compose-host)) |
| `agent-core skills add <folder>`, `agent-core skills remove <name>` | Preview or apply a [skill package change](#adding-a-skill-package) with a remote target. |
| `agent-core skills update <commit>` | Which agents keep and lose which skills at that skills version; `--apply` moves a Compose host to it and restarts the engine, and `--pin` without `--compose` prints a plan for image-based deployments ([Moving the skills version on a Compose host](#moving-the-skills-version-on-a-compose-host)) |
| `agent-core app show`, `app package`, `app install` | The installed token relay app and its three settings (`workspace` driver); build the relay app zip; install or upgrade it with a token |
| `agent-core receipt <reply-id>` | Legacy run-receipt reader (`agent_memory.agent_core_run_receipts`); the token engine does not write run receipts ([Capability receipts](#capability-receipts)) |
| `agent-core ledger --record <system>:<id>`, `--user <username>` | Reads `agent_memory.agent_core_access_ledger` (supports `--from`, `--to`, `--limit`, and `--json`, without filtering by `agent_id`; [Access ledger](#access-ledger)) |
| `agent-core agents list`, `agents show <id>` | Which agents the engine runs, who owns each and whether any is held; one agent's owner, bot user, token state, model, tools and skills (`remote` driver; see Agents through the admin API below) |
| `agent-core agents view` | Search agents and preview, confirm or cancel changes in a terminal (`remote` driver, no `--json`). See Browsing agents in a terminal below. |
| `agent-core agents create <id>`, `agents set <id>`, `agents remove <id>` | Preview a change to an admin agent, then run it again with `--apply` to create, edit or remove the agent (`remote` driver). The engine can record a refused preview in its audit log. |
| `agent-core connector list [<id>]` | Directory of connector setup options and exact operator `command.ts add` commands offline (`status unknown`); with `--target <name>` (`remote` driver), adds live configured and tools-available counts (`read:ops`) |
| `agent-core connector preview --zone <zone> --connectors <a,b> --target <name>` | [Check a proposed data zone](connectors.md#zone) against running agents (`remote`, `operator:admin`). Read-only. |
| `agent-core models providers`, `models list <provider-id>` | Configured model providers and each key's state (`set`, `missing`, `unreadable`); a provider's reachable models with labels and route ownership (`remote` driver) |
| `agent-core models provider-set <id>`, `models provider-remove <id>`, `models pick <provider-id>` | Preview and apply provider entries (with the API key piped on stdin, never as an argument), provider removals, and provider model selections (with estimated worst day, route count, and admin day-calls bound) (`remote` driver) |
| `agent-core self version`, `self targets list`, `self targets add`, `self targets use` | This CLI version and the targets it knows |

`agent-core --help` lists the groups, one line each, and no commands.
`agent-core <group> --help` lists that group's commands, each with its usage,
one example and its question. A command named like its group, such as
`status` or `usage`, also shows its states and exit codes there.
`agent-core <group> <command> --help` shows one command's usage, states and
exit codes.

Replace the example targets, names, paths and checksums with your own.
None of the examples includes `--apply` or `--yes`. Commands that manage
agents preview changes first. **Build commands write files immediately.**
Choose unused output paths before running the examples. In a checkout,
`app package` can overwrite `relay.zip` and `skills fetch` replaces the
output directory (`./demo-skills` in the example).

Exit codes are `0` for OK or a plan, `1` for ATTENTION or a declined
prompt, `2` for BLOCKED, `3` for ERROR and `64` for a usage error. See
[Troubleshooting](troubleshooting.md#the-cli-answers-attention-blocked-or-error).
`--yes` confirms `--apply` in scripts.

ATTENTION, BLOCKED and ERROR answers end with one `Next` line. If the
command gives no suggestion, the CLI uses the command catalogue. Outside
the image, an ERROR from a command that acts on a target suggests
`agent-core self targets list`. Inside the image, a service read other
than `status` that returns BLOCKED or ERROR suggests `agent-core status`.
Other commands suggest their group's help. For example, a blocked
`app package` inside the image suggests `agent-core app --help`.
Usage errors print help guidance separately.

A plan normally suggests the command again with `--apply`. The CLI
escapes control characters and hides credentials and query values in
URLs. Plans for `agents create`, `agents set`, `agents remove`,
`models provider-set`, `models provider-remove` and `models pick` say
"Run the same command with --apply." without repeating your arguments.
`--json` prints one versioned JSON object with the same suggestion in
`next`, or `null` when there is none, on every command except `agents view`.
A plan's suggestion omits `--json`.

**Database reporting commands (`usage`, `receipt`, `ledger`).**
Inside the engine image, `tools/cli/drivers/image.ts` uses the service's
environment settings. In token mode (when `TOKEN_AGENT_REGISTRY`,
`TOKEN_AGENT_PAGE_URL`, or `TOKEN_AGENT_RECORD` is set), `agent-core usage`
calls the running engine's signed `POST /v1/usage` first (signing with
`TOKEN_AGENT_RELAY_SECRET_FILE`, falling back to
`AGENT_CORE_ROCKETCHAT_APP_SECRET` when unset or empty), so the engine can
settle queued count writes across every built agent for up to 2 seconds and
read `<TOKEN_AGENT_SCHEMA>.token_agent_usage` and
`<TOKEN_AGENT_SCHEMA>.token_agent_usage_totals` (default schema `agent_memory`)
with live route prices and classes. Only when the engine is unreachable on an
enumerated connection failure (such as `ECONNREFUSED` or `ENOTFOUND`) does
`agent-core usage` fall back to querying those Postgres tables directly
(unsynchronised); redirects, TLS or protocol failures, timeouts, non-`200`
replies, and invalid reports exit `BLOCKED` without falling back. `receipt`
and `ledger` still query schema `agent_memory` directly. These commands take
only their single-layout flags (`--json` on `usage`; `<reply-id>` and `--json`
on `receipt`; `--record`, `--user`, `--from`, `--to`, `--limit`, and `--json`
on `ledger`). To inspect `<schema>.token_agent_spend` (including
`_route:<routeId>` and `_route_calls:<routeId>`), per-agent usage breakdowns,
or `<schema>.agent_core_access_ledger` under a custom `TOKEN_AGENT_SCHEMA`,
query Postgres directly.

**Running from a checkout.** Team templates and app packaging need `@mastra/core`
and `typescript`, so run `npm ci --ignore-scripts` once (and after lockfile
changes); the bundled `agent-core.js` needs neither.

**Targets and workspace token.** Targets live in
`~/.config/agent-core/targets.json` (first target is default; `workspace`
[driver](glossary.md#driver) talks to Rocket.Chat, `image` acts on the local
container). `app show` and `app install` use `AGENT_CORE_RC_USER_ID` and
`AGENT_CORE_RC_TOKEN` (a [personal access token](glossary.md#personal-access-token)
on an account permitted to manage apps); otherwise use `app package` to build a
zip and print its SHA-256 for a workspace administrator to upload.

### The `remote` driver (the engine's admin API)

A `remote` target reaches a
deployment you cannot exec into, such as a Kubernetes one, through the
engine's admin API (ADR 0079) and never
through `kubectl exec`. It needs the admin listener on (`TOKEN_AGENT_ADMIN_MODE`
`hybrid` or `postgres-primary`, with `TOKEN_AGENT_ADMIN_PORT`) and a bearer
token: the root token or one minted with `POST /v1/admin/tokens`. Replace
the team and admin origin below with yours before saving this target.

```bash
agent-core self targets add prod --team example-team --driver remote \
  --admin https://admin.example.com --token-file "$HOME/.config/agent-core/prod.token" --apply
```

`--admin` is the admin origin: HTTPS, or plain HTTP only to `127.0.0.1` or
`[::1]` through an SSH tunnel or a port-forward, so the token never crosses a
network in clear text. `--token-file` is where the token comes from, never the
token itself: an absolute path to a file only you can read (mode `0600`, owned
by you, not a link), or `-` to pipe it on stdin from a secret store, for
example `pass show agent-core/prod | agent-core ... --yes`. `agents view`
needs stdin for the keyboard. If the target uses `--token-file -`, save the
admin token in a `0600` file only you can read and repeat the full target
command above with that file's absolute path. The token is
never taken from the command line and never printed. A refused call prints
the engine's fixed code (for example `BLOCKED The engine answered 409:
agent-owned-by-page`), with the field names it named.

**Agents through the admin API.** Use `agents list`, `agents show <id>` and
`agents view` to inspect agents on a `remote` target. You can
create, edit and remove agents managed by the admin API. Change file and
page agents at their source (`agent-owned-by-file` or
`agent-owned-by-page`).

**Preview a new agent.** For the `prod` target above, replace `BOT_USER_ID`
with the active bot's user ID and `ROOM_ID` with a room it belongs to.
Use the bot's own token file. This example limits replies to that room.

```bash
agent-core agents create help-bot --target prod \
  --bot-user BOT_USER_ID --rooms ROOM_ID \
  --bot-token-file "$HOME/.config/agent-core/help-bot.token"
```

Look for `rooms: 1`, `room mode: channels_only` and the engine's dry run.
To save, repeat the command with `--apply` and confirm the target. Use
`--yes` with `--apply` only to skip the prompt in a script. Check the
result with `agent-core agents show help-bot --target prod`.

**Change one setting.** Preview a new profile name without resending the
rest of the agent. The plan shows the name's length and the room count
when those fields change. Its `Next` line never repeats your arguments.

```bash
agent-core agents set help-bot --target prod --name "Support helper"
```

On each run, `agents set` and `agents remove` read the current revision.
If it changes between that run's dry run and write, the engine refuses
the write with `409 revision-conflict`. Review the new state before trying
again. If the engine reports revision zero for an admin agent, the CLI
stops after the read with `revision-invalid` and sends no write.

A preview leaves the agent unchanged. A security or ownership refusal (`403` or
`409`) can still add a `refused` audit record. A malformed reply gives
`ERROR ... reply-invalid`. A bad dry run sends no write.

**Choose the fields.** On create, supply the bot (`--bot-user` or
`agent.userId`) and the room scope (`--rooms`, `--room-mode` or
`agent.roomScope` in the file). Use `--room-mode dm_only` for direct
messages only. The bot ID is fixed after creation. The other options
also work on `set`. Separate list items with commas. A list replaces the
previous selection.

| Setting | What to pass |
| --- | --- |
| Bot | `--bot-user BOT_USER_ID`. The CLI also refuses to change `agent.userId` through a file. |
| Rooms | `--rooms ROOM_ID,OTHER_ID` and `--room-mode channels_only`, `channels_and_dm` or `dm_only`. On create, `--rooms` alone selects `channels_only`. |
| Who can ask | `--askers everyone` (the default within the allowed rooms), `only:ID,ID2` or `except:ID,ID2`. |
| Model | `--model provider/model` selects a route the engine offers. |
| Tools and skills | `--tools docs_search,docs_read` and `--skills skill-a,skill-b`. The CLI pins the offered skills version. The deployment needs a [skills source](#skills) for `--skills`. |
| Added skills (`agents set`) | `--add-skill name[@sha256]` and `--remove-skill name[@sha256]` assign or unassign [added skill packages](#adding-a-skill-package) while keeping unrelated assignments. `--added-skills name[@sha256],...` replaces all added skill assignments (`""` clears them). |
| Capacity | `--limits 2,30,200` sets simultaneous runs, runs per hour and runs per day, in that order. |
| Commands | `--commands off`, `ask` or `allow`. Use `--command-rooms ROOM_ID` to restrict both commands and the browser to a subset of the agent's rooms. |
| Browser | `--browser off`, `ask` or `allow`. Both `ask` and `allow` run offline previews without a card. In offline browser sessions, `ask` prompts on a card before click, type or select, while `allow` runs them without a card. Neither grants internet access on its own. |
| With connectors | `--connector-workspace-approval once` (default) or `conversation`. With asker approval, the latter offers thread consent separately for new shared files, offline clicks, typing and selections. Return to `once` to end those grants. |
| Internet | `--internet off` (default), `approved-sites` or `public` (in `--file`, `agent.approvalPolicy.internet` uses `none`, `allow-list` or `full`). One choice and host list cover both commands and the browser whenever either is enabled. Every server and agent starts offline (`none` / `off`), and any setting above `off` is refused (`internet-not-available`) until an operator explicitly enables internet access on Docker Compose. |
| Approved sites | `--approved-sites-file ./sites.txt` (sets `agent.approvalPolicy.allowList`; there is no inline `--approved-sites` flag). Used with `--internet approved-sites`, or kept as a fallback if a server caps `public` down to approved sites. |
| Profile name and instructions | `--name "Support helper"` and `--instructions-file ./help-bot.md`. |

Use `""` to clear `--rooms`, `--tools`, `--skills`, `--added-skills` or `--command-rooms`.
`--command-rooms` restricts both commands and the browser within the rooms the
agent answers in (`--rooms` and `--room-mode`). With `--command-rooms ""`,
neither commands nor the browser has a permitted room, even in rooms where the
agent answers. With `--command-rooms any`, that extra room restriction is gone
and both follow the agent's room scope. In rooms outside `--command-rooms`,
commands and the browser stay off while the agent still answers everything
else. The engine still checks the agent's permissions on the dry run.

**Browser Ask and internet access.** Every server starts offline (`none`) and
every agent starts at `--internet off`, so `--browser ask` works for offline
browser sessions out of the box. On a Docker Compose host where an operator
explicitly raises the server's internet ceiling and enables egress,
`--internet approved-sites` reaches only listed public HTTPS sites (a fooled
command can send anything it sees to those sites) and `--internet public`
reaches any public HTTPS site (commands ask each time unless an operator sets
conversation approval, and online browser sessions ask before opening or
reading each new site, even under `--browser allow`). Online commands always
run in a temporary scratch folder with no saved files mounted. Kubernetes
deployments offer the same once the platform team installs the egress
policies and admission rules (see [the Kubernetes runner](#sandboxed-commands-opt-in)).

Put approved sites in a UTF-8 file of at most 64 KiB, one entry per line:

```text
# Approved docs sites
docs.example.com  # inline comment
*.example.org
```

```bash
agent-core agents set help-bot --target prod \
  --browser ask --internet approved-sites --approved-sites-file ./sites.txt
```

The same flags work on `agents create` alongside `--bot-user`, `--rooms` or
`--room-mode`, and a token option. The plan prints `browser: ask`,
`internet: approved-sites` and `approved sites: 2` (counts only, never host
names). While the server allows no internet (the default), omit `--internet` and `--approved-sites-file` to enable
`--browser ask` offline. Passing `--internet` above `off` is refused with
`internet-not-available`.

Blank lines and `#` comments (full-line or inline after whitespace) in
`--approved-sites-file` are ignored. List up to 100 distinct public DNS hosts
(`docs.example.com`) or `*.` wildcards of at least two labels
(`*.example.org`). Entries are lowercased, converted to Punycode ASCII and
stripped of a trailing dot; canonical duplicates, URLs (`https://...`), paths,
ports, IP literals, single-label names and reserved top-level domains
(`localhost`, `local`, `internal`, `arpa`, `test`, `invalid`, `example`,
`onion`) are refused before any request. An exact host matches only itself; a
`*.` wildcard matches deeper subdomains, never its apex.

A host list is only a limit, never a grant. `--approved-sites-file` does not
turn on internet access while `--internet` is `off`, and
`--internet approved-sites` refuses an empty list (`internet-allow-list-empty`).
Passing `--approved-sites-file` replaces the saved list (an empty or
comment-only file sets `[]`; in `--file`, `"allowList": null` clears it).
Omitting `--internet` or `--approved-sites-file` on `agents set` keeps existing
`approvalPolicy` siblings, including saved sites, `--browser ask`, named
approvers and operator-only online sub-settings. Passing the same field in both
`--file` and a flag is refused before any request. Creates, edits and dry runs
from the CLI, operator tokens and workspace tokens (Class 1) check new or
changed internet grants against the engine ceiling (and
`TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE` for `approved-sites`) and against the
server's live effective limit, which combines the engine ceiling, the runner's
signed report and egress readiness, and `AGENT_CORE_OFFLINE=true`. During a
runner outage or while `AGENT_CORE_OFFLINE=true` is active, new or widening
internet grants are refused, while edits that keep the same internet mode and
canonical site list, narrow the whole agent change without widening another
field, or switch internet back to `off` still save, keeping held restrictions
on non-operator agents in place. At runtime, a stricter engine or runner
ceiling, a narrower host ceiling file, `AGENT_CORE_OFFLINE=true`, pending
revocation (`internet-revoke-pending`) or unavailable runner egress clamps
effective access without rewriting the saved agent. Under
`TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE`, host checks apply only to
`approved-sites` (`allow-list`), where exact hosts must fall inside the server
list and any `*.` wildcard must match the same wildcard there. If a server caps
an agent set to `public` down to `approved-sites`, it uses its usable approved
sites or stays offline when it has none.

**Supply a token on create.** Choose one of these options. Neither takes
the token value on the command line or prints it.

- `--bot-token-file` reads the bot's personal access token from a file only
  you can read. The engine seals it in the database using
  `TOKEN_AGENT_ADMIN_KEK_FILE`. The CLI refuses the admin bearer's file or
  a copy of it as `bot-token-is-admin-bearer` before any request.
- `--host-ref` uses `<id>.token` in the engine's
  `TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR` folder.

**Reuse a file.** You can also put fields in `agent.json`. Keep tokens out
of the file, including free text such as instructions, which the engine
stores as written. A field supplied both in the file and as a flag is an
error. If the file names an agent ID, it must match the command.

```json
{
  "agent": { "userId": "BOT_USER_ID" },
  "profile": { "tools": ["docs_search"] }
}
```

This alternative supplies the room on the command line. Replace the user
ID in the file and the room ID below before you run it.

```bash
agent-core agents create help-bot --target prod --file agent.json \
  --rooms ROOM_ID --bot-token-file "$HOME/.config/agent-core/help-bot.token"
```

`agents list` prints one line per agent, so scripts can read it: its ID, its
state sentence and its next step, as `/agent-admin agents` shows in chat. For
an agent kept in the registry file or on the Agents page, the line puts where
it is managed before the next step, for example "fileagent: Held because this
agent ID is reserved. This agent is managed in the registry file. Ask the
operator to give it a different agent ID in the registry file."
`agents show <id>` adds its owner (`admin`, `file` or `page`), revision, token
state and hold code when the engine gives them. When reported, it also prints
browser preview and session status and an optional `Internet:` line comparing
the agent's saved setting (`Off`, `Approved sites` or `Public internet`) with
what is effective now, using site counts only and never host names. While the
server allows no internet, no revocation is pending and an agent stays `Off`,
the engine omits `internet` and no `Internet:` line appears. Once a server's
internet ceiling is raised above `none`, `agents show` prints `Internet:` for
running agents (including agents still set to `Off`). A server can further
limit what an
agent uses, and the `Internet:` line reports that clamp or offline reason
without raising `ATTENTION`. One shared definition
(`service/admin-client/agent-state.ts`) writes both, so the CLI and chat
cannot drift; [Admin views](using.md#admin-views-for-workspace-administrators)
lists the sentences. The owner line ("This agent is managed in the registry file." or
"This agent is managed on the Agents page.") is printed apart from the
state and before the next step. "Configured." means the agent is set up,
not that it is listening or that its model answers; there is no "ready"
state yet. `agents list` and `agents show` exit `1` (`ATTENTION`) for an
empty list or when any agent shows a hold, a missing or unreadable token, a
disabled, unavailable or unknown model route, "Not listening." or "No model
route matches this agent.". A retiring or retired agent never raises
`ATTENTION`, and neither do "Configured." or "The engine cannot tell whether
this agent is listening." with an available route. An Agents page agent its
owner switched off or left as a draft prints one line, "Managed on the
Agents page. Its owner turns it on or off there.", with no owner line, and
exits `0`. One the engine refuses to run reads as not listening or by its
route state, with `ATTENTION`. Only the `remote`
driver supplies these reads today, and a configured agent shows no next step
there, for two separate reasons. `agent-core status` answers `BLOCKED`
there, because the engine's admin API has no container status. And the
engine's answer does not prove that a relay app is installed and bound to
the agent's alias, so the CLI does not suggest `/agent <alias> status`
either. A refused read keeps its status, code and exit class and adds a
fixed sentence for its code, the same one chat shows for most codes, for
example `BLOCKED The engine answered 404: agent-not-found. No agent has that
ID.`; `coordinator-unavailable` adds "The engine cannot read agents right
now. Try again in a moment.". For `unauthorized` and `signin-throttled`,
chat gives the relay app's advice about its admin secret, while the CLI
keeps "The engine could not verify the admin request." The JSON rows still
carry no token, secret, token reference, room ID or instructions. An optional
`internet` object on a JSON row carries only `setting`, `effective`, an
optional fixed `reason` and the integer `sites` count, never host names; older
engines omit it, and the CLI drops malformed or unrecognised `internet` objects
without failing the read.

**Browsing agents in a terminal.** Use `agents view` to watch the agents on a
`remote` target and open individual details on one screen. Replace `prod` with
your `remote` target name, or omit `--target` to use the default target.

```bash
agent-core agents view --target prod
```

Opening the view only reads the list. It uses the target's admin token and
the same commands and permissions as the plain CLI. It exits `2` (`BLOCKED`)
on drivers other than `remote`. You confirm each change inside the view.
The view takes neither `--apply` nor `--yes`. Agent changes require at least
`write:workspace` access.

The top bar shows the target and the time of the last successful read.
The list opens on active agents and shows how many are active out of the
total. Active means the agent is listening. If its model route is unavailable
or its status is unknown, the row keeps that warning.

Press `a` to show all agents, including those with a disabled route, a missing
or unreadable token, or a hold. This view also shows stopped and retiring
agents and unused reservations. Press `a` again to return to active agents.
Plain `agents list`, JSON and chat still show the full list.

Press `Enter` to see who manages the agent, any advice and which browser
features it can use. When the engine reports internet access, the details
show the effective setting and site count. They omit site names.

| Key | Action |
| --- | --- |
| Arrow keys or `j` and `k` | Select an agent or scroll through its details. |
| `a` | Switch between active (listening) agents and all agents on the list. |
| `/` | Filter by ID, owner or state on this screen. Use the arrows to select a match. |
| `Enter` | Open the selected agent once the list has loaded. |
| `c` | Create an admin agent, even when the list is empty. |
| `s` | Set fields on the selected or open admin agent. |
| `d` | Preview removing that agent. Removal retires its ID permanently. |
| `Esc` | Close help or details, cancel a preview or clear the list filter. |
| `r` | Refresh the list and the open agent, or retry a failed read. |
| `?` | Show or hide keyboard help. |
| `q` | Leave and restore the terminal. |

While typing a filter, letters such as `a`, `q` and `r` go into the search box.
Press `Esc` first to use them as shortcuts. The list refreshes every 30 seconds
when you are outside search and the change screens. If a read fails,
`Last list from HH:MM:SS` marks the previous results. Press `r` to retry
before opening or changing an agent.

**Make a change.** Press `c` or `s`. Move between fields with the arrows.
Press `Enter`, type a value and press `Enter` again to mark it with `*`.
The fields use the same values as the flags above. On edit, leave a field
unmarked to keep its current value. Press `x` to unmark it. Submitting an
empty list clears that list. File and page agents show where to manage them.

For a new agent, fill in the ID, bot user and rooms. To supply or replace a
bot token, enter the absolute path of its owner-only file in `bot-token-file`,
or press `Enter` on `host-ref` to use the operator's existing file. Never paste
a token. The view hides file paths. Each path must start with `/`. If the view discards input, press
`Esc` and reopen the field.

Press `p` to preview. Removal goes straight to preview. Read the plan, using
the down arrow if needed. Wait for `Apply to <target>? [y/N]`, then type
`y` or `yes` and press `Enter`. An empty answer, `Esc` or `Ctrl-C` cancels.
After confirmation, the view waits for the result even if you press `Ctrl-C`.
The view discards answers typed ahead. If someone else changed the agent
after preview, the engine refuses the write. Press `Enter` to leave the
result and review the refreshed list.

Use a terminal at least 80 columns wide and 24 rows high. If you shrink
it, the view shows the plain list command until you resize it. Set
`NO_COLOR=1` to turn off styling. Press `Ctrl-C` to interrupt a read and
exit. If a forced kill leaves the terminal unresponsive, type `reset` and
press `Enter`.

**For scripts**, use `agent-core agents list --json` or
`agent-core agents show <id> --json` with the same remote target. The
interactive view exits `64` before calling the engine if you pass `--json`,
pipe input or output, leave `TERM` unset or set it to `dumb`. A target with
`--token-file -` also gets exit `64`. Follow the file setup above to use
that target interactively.

**Connector setup options.** Run `agent-core connector list` (or
`agent-core connector list <id>` for one option's setup steps, docs link and
exact `node /app/service/connectors/command.ts add ...` command) with no
`--target` for an offline reference lookup (`status unknown`). Without
`--target`, it never contacts a default target and also works inside the engine
image. Pass `--target <name>` with a `remote` target (`read:ops`) to add live
configured and tools-available counts from `GET /v1/admin/connectors/catalogue`
(`--json` returns the same entries in `rows`). Counts come from explicit
`satisfies` declarations and approved non-withheld runtime tools, not per-user
sign-ins or live provider calls. The catalogue lists setup options, not
guaranteed integrations. When the server reports `off` or `unavailable`, or an older
engine returns `404`, the command prints the local setup options and exits `1`
(`ATTENTION`). For timeouts, access errors or a malformed reply, retry without
`--target` to see the local options.

**Preview a connector data zone.** Use [`agent-core connector preview`](connectors.md#zone)
with a remote target. The CLI sends one zone to `POST /v1/admin/connectors/zone-preview`
on the admin listener. The body uses the registry's zone fields. The response
counts matching agents in `checkedAgents` and lists new refusals in
`affectedAgents`. CLI JSON gives totals and omitted agents in `counts` and
individual results in `rows`. The API gives omission counts in
`affectedAgentsTruncated` and each row's `blockedToolsTruncated`. If the host
or connector registry is unavailable, the API returns `503 zone-preview-unavailable`.
A file-only or older engine needs the local estimate instead.

**Model providers and routes through the CLI.** On a `remote` target in
`hybrid` or `postgres-primary` mode (ADR 0079),
use the `models` group to manage model providers and admin model selections
without editing host files:

- `agent-core models providers --target prod` lists configured providers and
  each key's state (`set`, `missing`, or `unreadable`).
- `agent-core models provider-set <id> --kind <provider> --data-policy <policy> --target prod`
  reads the provider API key from piped standard input (never a flag or a
  terminal), previews the change against `GET /v1/admin/providers`, and sends
  the provider entry and sealed key in one queued `PUT /v1/admin/providers/:id`
  with `If-Match`. Because it reads the provider key from stdin, the target
  must use an owner-only `--token-file <file>` rather than `--token-file -`.
  The key is never printed in plans, errors or JSON output.
- `agent-core models provider-remove <id> --target prod` previews against
  `GET /v1/admin/providers` and removes the provider, all of its routes, and
  its sealed key slot in one `DELETE /v1/admin/providers/:id` commit with
  `If-Match`.
- `agent-core models list <provider-id> --target prod` lists the models that
  provider's key can reach, with labels and route ownership, or reports when
  the provider does not publish a list.
- `agent-core models pick <provider-id> --models <id1,id2> --target prod`
  (or `--file <json>` with full route `class`, `dailyCallCap`, `dailyCapUsd`,
  `prices`, `budget`, and `enabled` fields, or `--clear`) sends the provider's
  full desired model set with `ifRevision` to
  `PUT /v1/admin/providers/:id/selection?dryRun=true`, showing each route's
  estimated worst day, the total, the shared admin day-calls bound, the route
  count against the host limit, and any agents a removal stops, then applies
  with `PUT /v1/admin/providers/:id/selection`. On `partly-applied` or
  `not-applied`, `pick` re-reads live routes and prints the live, held and
  not-run routes, stopped agents, and plain recovery commands (`models pick`
  with the live set for `discard-held`, and `POST /v1/admin/state/resolve`
  for `operator-resolve`), then exits `1`. The line `Based on revision N`
  identifies the settings behind the recovery command. Check the current
  models again if the revision changes. If the engine cannot confirm the
  complete set, including disabled routes, the CLI prints `live: unavailable`
  and omits the discard command. Check the provider again before retrying.

## Agents through the admin API

In `hybrid` or `postgres-primary` an agent
can live in Postgres instead of the registry file: `GET /v1/admin/agents`,
`GET /v1/admin/agents/<id>`, `POST /v1/admin/agents`, and `PATCH` or `DELETE`
on `/v1/admin/agents/<id>` with `If-Match: "rev-<n>"` from the read. The create
request is a registry entry without `tokenFile`, plus `token`. The two required
top-level keys are `agent` and `token`. The entry's other sections, such as
`profile`, may sit beside them. The `token` object holds either
`{ "custody": "sealed-db", "value": "<personal access token>" }`, which needs
`TOKEN_AGENT_ADMIN_KEK_FILE` (otherwise `409 sealed-secrets-disabled`), or
`{ "custody": "host-ref", "ref": "file:<agentId>.token" }`, which reads that
file from the folder `TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR` names. A create
needs only `agent.agentId`, `agent.userId` (the bot's user id), and
`agent.roomScope`, plus the top-level `token`
([complete create request example](deploying.md#deploy-steps), step 5):
the engine sets `behaviour.team` to the host's team (another team is `409
team-mismatch`), `ownerUserId` to the bot, `askerScope` to every user the
rooms allow, `status` to `active` and `username` to the bot's. A body may
set the others; its team must be the host's, and the username is always the
bot's. An id that is a fixed route under `/v1/admin/agents/`, such as
`offer`, is `409 agent-id-reserved`, and no agent is created. A raw `PATCH`
merges each object one level deep. The CLI reads and merges `roomScope`
and `approvalPolicy` before it sends the patch, so changing one setting
keeps its siblings, including named approvers. A read lists
every agent with its `source` (`admin`, `file` or `page`) and the fixed reason
it is `held` for. Reads include `name` and `botUsername` when known. The name
falls back to the bot username. For page agents, `summary` gives room and
tool counts, room and asker rules and the model when known. If a refused
save left the previous version running, `lastRefusal` gives the reason,
advice and save time when available. An admin agent also shows its `revision`, its token as
`set`, `missing` or `unreadable`, and its fields under `agent`. For a running
agent, a read can also include an optional `internet` status (`setting`,
`effective`, optional fixed `reason` and usable `sites` count, never host
names), omitted while the host has no internet enabled and the agent is `none`. A file or page
agent has no revision, and a write to it is `409 agent-owned-by-file` or
`409 agent-owned-by-page`. That folder must not be, hold or
sit inside the claimed-tokens, connector secrets, admin key, workspace or
skills folders (`setting-invalid: TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR` at
start). Before storing a token the engine asks the workspace who it belongs
to: a token for another account is `409 identity-mismatch`, and an account
that is not an active bot is `409 agent-not-bot`. The agent takes its
`username` from that account; a `PATCH` naming another is `409 identity-mismatch`.
A read never shows the token
or where it is kept. Add `?dryRun=true` to check a write
without saving it. A successful `POST` or `PATCH` (including `?dryRun=true`)
returns a `skills` list (`skill`, `state`, optional `reason` and `uses`) when
the agent has selected or default skills. A skill whose required or optional
capability is missing is still saved as `greyed` or `ready-partial` with no
tool turned on; only a skill content defect (`409 skill-refused`, with `fields`
naming the defect) or a skill absent from the current pinned commit
(`409 skill-not-pinned`) refuses the write ([Skills](#skills)).

A mixed `PATCH` can remove access and add access in one request. The engine
checks both changes against the original revision before publishing either.
It publishes restrictions first and records two revisions on success
(`change: "mixed"`). A dry run writes neither. If the second step fails,
`agent-partly-applied` identifies the applied restriction revision. Read the
agent again before retrying. If the engine cannot separate the changes
safely, `mixed-change` asks you to save restrictions separately.

Relay 0.3.0 only lists and shows agents. Upgrade the engine before
using relay writes that send the optional `X-Agent-Core-Interface`
header. The relay signs its value (`rc-slash` or `rc-modal`) on the line
before the body hash. An older engine cannot verify that signature.
The updated engine rejects other values with `400 invalid-interface`.

For agent changes, the audit record identifies the relay interface and
uses a keyed identifier for the person making the change. Without the
header, the interface defaults to `api`. Bearer requests always use `api`
for audited changes, even when the caller sends the header.

The engine allows the relay app to create and edit agents within
the offer `GET /v1/admin/agents/offer` shows, the same one the Agents page
gets; past it is `403 over-offer` with the capability names, and before the
engine knows its agents such a write is `503 offer-unavailable`. A `write:workspace` token may too and is not held to the offer's tools, but its
agents' commands and browser stay within the operator's `pageComputer` and
browser setting, and only while the host runs commands. A create or edit past
those ceilings is refused with `403 operator-token-required`. The engine checks
them only against the configured ceilings when an agent is saved: lowering a
ceiling later does not lower the agents already saved, so an operator narrows
those agents with an `operator:admin` token, and a missing browser image does
not block an unrelated workspace edit that stays within `pageBrowser`. From either caller, credential groups, a
`host-ref` token, a `turnReserveNanoUsd` other than the default (what one
answer holds against the day's budgets) and relaxed online command sub-settings
(`fullInternetCommandApproval: "conversation"` or
`networkedCommandFiles: "conversation"`, though online commands remain
scratch-only with no saved files mounted in this release) need an
`operator:admin` token (`403 operator-token-required`). Once an agent holds any
of them, anyone else may only narrow it (a larger turn reserve narrows). Every
server starts with its internet ceiling at `none`, so any write setting
`agent.approvalPolicy.internet` above `none` is refused
(`internet-not-available`, or `403 over-offer` from the relay) until an
operator explicitly enables internet access on Docker Compose and the runner
reports egress ready. Lowering a server internet ceiling later, enabling
`AGENT_CORE_OFFLINE=true` or losing runner egress clamps effective access at
runtime without rewriting the saved agent or blocking unrelated edits that
leave its saved internet choice unchanged. Admin agents
count against `TOKEN_AGENT_MAX_AGENTS` with the running and retiring agents
and the file's free seats, each place once (a claimed free seat is one): a create past it is `409 agent-limit-reached`, and an
admin agent left over after the file grows is held as `agent-limit-reached`. A new
Agents page claim counts admin agents the same way, held and retiring ones included, and is refused as
`capacity-full` when they fill the ceiling. An admin create and a page claim each hold their place from
their check until the agent is published, so the two never both take the last place. A claim that binds
nothing (a `429`, a refused token or a claim the page ended) gives its place back before the next claim is judged.
A token kept on disk, from a claim that failed after writing it or from before a restart, binds only while a place is
free; otherwise it waits as `capacity-full`, and its file is removed once the page stops listing the seat. `DELETE` stops the agent at once; its token is
logged out and erased once the workspace answers 401 for it. An erase that
fails, or that a stop cut off, runs again at the next reload or start. An id
is used once: a removed id is `409 agent-id-retired` for good.

One owner holds each id and each bot. A file entry or free seat wins any id
or bot no admin agent holds, running or not, and a seat the Agents page
recorded keeps its bot; a file entry naming an admin agent's id or bot is held,
not started, as `id-held-by-admin-agent` or `identity-held-by-admin-agent`
(rename it, or give it its own bot). The host still starts and reloads when
that leaves the file with no runnable entry, even when no admin agent runs and
no retirement is pending (a file reload that holds any entry
`agent-id-unrecorded` because the id ledger could not be read is still
refused, keeping running file agents up). An Agents page claim for an admin
agent's bot is `seat-collision`: register that bot under a new seat id, also
after a bot is recreated. One agent answers to each name `/agent <name>`
takes: a create or rename whose id, alias, username or page name another
agent answers to is `409 name-taken`. A free seat or a recorded page seat
answers to its id, so an alias equal to that id is refused too, and a page
claim for a seat whose id an admin agent answers to is `seat-collision`. If a
file or page agent still ends up with an admin agent's id, bot or alias, or a
free seat with its id, as when a page claim lands while a rename waits, the
admin agent is held as `name-taken` and every other agent keeps running:
rename it to start it again. The same holds between two admin agents on any
name, and the earlier one keeps it. A page name or username an admin agent
shares with a file or page agent holds neither. A name that is one agent's id
reaches that agent. Any other shared name is refused as ambiguous, and each
agent's id still reaches it. A retirement whose token another entry also holds
waits as `token-shared` until that entry has its own token. `/healthz` lists
held admin agents and pending retirements under `admin.agents`.

With the admin layer on (`hybrid` or `postgres-primary`) and no Agents page,
the host can start with no agent yet, stay up until stopped, and report
`noAgentYet: true` on `/healthz` while waiting
([Running the service](#running-the-service)). Startup accepts a registry file
with an empty agents list (for example `{"agents":[]}`); a blank file fails to
parse. When `TOKEN_AGENT_REGISTRY` is set to a path that does not exist, that
missing path reads as an empty agents list at startup only while the id ledger
shows no file agent ever ran there; otherwise startup refuses the missing path
before admin state loads or the admin listener opens, and reloads still refuse
a missing path. Leaving `TOKEN_AGENT_REGISTRY` unset is not a missing path:
when it is unset, the engine reads the single-agent `TOKEN_AGENT_RECORD` and
`TOKEN_AGENT_TOKEN_FILE` settings instead. With the admin layer off
(`file-only`), startup still refuses both a missing path and a registry file
with an empty agents list. By contrast, the pre-swap release self-check
accepts a valid `{"agents":[]}` file (not a blank file) when the admin layer
is on and no Agents page is set, but still fails a missing
`TOKEN_AGENT_REGISTRY` path because its registry check does not read the
database.

## Capability receipts

The active token engine (`service/token-agent/main.ts`) and Agent Core relay app
(`tools/token-app/`) do not write legacy run receipts. `agent-core receipt <reply-id>`
remains only as a read-only reader for older `agent_memory.agent_core_run_receipts`
tables when present.

### Rollout and rollback order

This is the one place that states the upgrade order of the token engine and
the Agent Core relay app (`tools/token-app/`). An upgrade has two steps:

- **Relay:** install and enable the relay zip the new release packages via
  `agent-core app install --target <name> --zip <zip> --sha256 <sha256> --apply`,
  then check `engine_url`, `relay_secret` and optional `routes_json` with
  `agent-core app show --target <name>`.
- **Engine:** set the new pinned `ENGINE_IMAGE` and run
  `docker compose -f compose.yml up -d`, ideally when no answer is in flight,
  because stopping the engine aborts active runs at once (see
  [Stopping](#stopping), [Upgrade, roll back and change settings](deploying.md#upgrade-roll-back-and-change-settings)
  and [the token-engine guide](../deploy/engine/README.md)).

Use the relay zip and engine from the same build. Install the relay first
when a feature requires a new relay route or button. Until the components
match, a missing route can prevent role checks or leave an approval card
unanswered. Run `/agent <alias> status` in Rocket.Chat and compare
`relayVersion` and `appVersion` on `/healthz`. If they differ, check the
[installed relay](troubleshooting.md#the-relay-app-calling-the-engine-is-a-different-version).

For [personal connectors](connectors.md#personal-connector-tokens), check
the callback and permissions before enabling sign-in. People can
[disconnect their own sign-ins](using.md#disconnecting-your-account)
by direct message. An operator can [revoke one person's sign-in](connectors.md#revoke)
if they lose access to the agent.

To roll back, wait for active answers to finish. If the previous engine
requires an older connector registry format, follow the
[connector rollback steps](connectors.md#rolling-back-to-an-earlier-engine)
before starting it. Restore the previous relay zip, engine image and their
settings, then check status again.

**The engine and the sandbox runner.** Upgrade the engine before or together
with the runner, never the runner first, and roll back the runner before or
together with the engine. The engine refuses a runner doctor answer that has
a field it does not know, and this release's runner adds `browserDriver` and
`liveSessions` to that answer. An older engine then fails every doctor read:
its browser preview drops out and the self-check's `sandbox-runner` check
fails (`sandbox-not-ready`) until the engine catches up. A newer engine reads
an older runner's answer and keeps the preview, with sessions reported as
`sessions-unsupported`. On Compose the runner runs the engine's own image
(`ENGINE_IMAGE` in `compose.sandbox.yml`), so one
`docker compose ... up -d` moves both together.

## Host room limit

If you run Agents page agents, upgrade the page to accept report `1.10.0`
first. The engine needs that report to run page agents. For
[entry checks](../tools/token-app/README.md#how-an-entry-check-is-passed-on-post-entry-check-021),
pair the Agent Core relay app (`0.8.0` or later) with the page that sends `engineId`.
The engine waits for a fresh offer before starting page agents. If the
page offers only older versions, `GET /healthz` and `GET /v1/admin/host`
show `page-update-required`. The engine checks again on its next report.
Admin agents and file mode keep working.

**Before upgrading**, rename `TOKEN_AGENT_CLAIMED_ROOMS` to
`TOKEN_AGENT_ROOM_CEILING` or the registry's `claimedRooms` to `roomCeiling`.
Remove `freeSeats[].allowedRooms`. The engine refuses the old names.
Check every file agent's room list first. The limit now covers every agent.
For a narrower list on one agent, turn on **Only these rooms**.

Set `"roomCeiling": ["room-a", "room-b"]` at the top of the registry and
reload, or set `TOKEN_AGENT_ROOM_CEILING=room-a,room-b` and restart. The file
wins if both are set. An empty list stops startup. With the admin API on,
removing both settings unlocks the list and keeps the same rooms. An
administrator can then change or clear it. Without the admin API, removing
both settings removes the limit.

On the admin listener, `GET /v1/admin/host` returns the engine ID, room limit,
lock status and warnings. Send the response's `ETag` as `If-Match` on
`PUT /v1/admin/host/room-ceiling`. Send `{"mode":"listed","rooms":["room-a"]}`
to set the limit or `{"mode":"none"}` to clear it. Both operator and chat
administrators get `409 setting-locked` while configuration owns the limit.
Startup and reload check the lock again. An administrator's choice survives
a restart while neither setting is present.

The response lists affected file agent IDs in `held`. If a file agent lists
a room outside the limit, the host holds that agent and keeps serving the
admin API. Check `/healthz` for `room-not-allowed`. Remove the room from
the file and reload, or ask an administrator or the operator to allow it.
The agent resumes when all its rooms are allowed. Grant standing approvals
again and start new browser sessions, as the hold ends both.

## Running the service

The engine starts with `node service/main.ts`, which boots the token engine
(`service/token-agent/main.ts`) directly on Node 22. The
[token-engine guide](../deploy/engine/README.md) lists the files, secrets,
and Compose setup it needs.

Once the host holds its database ownership lock and builds its agents, it
opens its main HTTP listener on `TOKEN_AGENT_HOST` (default `0.0.0.0`) and
`TOKEN_AGENT_PORT` (default `8090`, bound to `127.0.0.1` on the Compose host)
with four routes (and an optional second internal listener for
[Prometheus metrics](#prometheus-metrics-opt-in) when
`TOKEN_AGENT_METRICS_PORT` is set):

- **`GET /healthz`** (`service/token-agent/host.ts`): unsigned health endpoint
  returning HTTP `200` (`ok: true`) while at least one configured model route
  is `available` (keeping `200` during a partial outage in multi-route mode
  while healthy routes still serve) and either at least one agent is listening
  or the host is waiting for its first agent (`noAgentYet: true`,
  `listening: false`, `agents: []`). That waiting `200` applies only when the
  admin layer is on (`TOKEN_AGENT_ADMIN_MODE` is `hybrid` or
  `postgres-primary`), no Agents page is configured, the host is not stopping,
  the running registry has no agent (drafts and disabled entries count), no
  agent is held or retiring, and not every configured route is down. `/healthz`
  returns HTTP `503` (`ok: false`) when every configured route is
  `unavailable` (`route-auth-failed`, `route-key-unreadable`, or
  `model-route-unavailable`), or whenever no agent is listening outside that
  waiting case: on an Agents page host, when any agent is held or retiring, or
  while the host is stopping (stopping drops the waiting exception, so with no
  agent listening it answers `503`). The JSON body holds `listening`, `status`
  (`"ok"` or `"degraded"`), `connectorActions` (boolean: the host-level
  `TOKEN_AGENT_CONNECTOR_ACTIONS` setting, with zero tool ids or connector
  names; distinct from the per-agent `connectorActions` field in `about_me`,
  which is true only when that specific agent holds a live acting connector
  tool), `ok`, `agents` (`agentId`, `botUserId` (while it listens, the bot
  user the engine holds that agent's token for), `listening` (`false` for an agent switched off by its setup), `tokenState`, `tools` as `"ok"` or `"degraded"`, integer `withheld` count,
  optional integer `skillsUnavailable` count (present only when above zero, with no skill names),
  and deduplicated fixed `reasons` with zero tool ids or connector names,
  `files` as `"none"`, `"thread"` or `"room"` (how far that agent's working
  files reach now, `"none"` unless the host keeps agent files and the agent
  ticks Files), and optional `browser` (`preview` and `sessions` availability
  and fixed reason)),
  `routes`
  (`[{"routeId": "...", "provider": "...", "state": "available" | "unavailable", "reason"?: "route-auth-failed" | "route-key-unreadable" | "model-route-unavailable"}]`),
  `roleSource`, and `roleLookup`. Because `GET /healthz` is unsigned and lists
  each route's provider, model id (in `routeId`), and state (with no keys,
  paths, caps, or spend), keep the engine's listening port on loopback or a
  private network. Withheld connector tools or unavailable skills alone set
  `status` and the affected agent's `tools` to `"degraded"` and never turn
  HTTP `200` into `503`.
  In `hybrid` and `postgres-primary` modes a held settings change also sets
  `status` to `"degraded"` and adds `admin.held`, and a stopped settings
  document turns the answer into `503`
  ([Held settings changes](#held-settings-changes-admin-modes)).
  **Kubernetes probe guidance:** bind `GET /healthz` to
  `readinessProbe` only, never `livenessProbe`. Because `/healthz` returns
  `503` while every configured model route is down or key-ceiling paused, using
  it as a liveness probe would restart-loop the container instead of letting
  the engine stay up and recover via its 30-second key-file check, unpaid
  backoff probe, hot-reload, or next OpenRouter key read. Use a process or TCP
  socket check on `TOKEN_AGENT_PORT` for `livenessProbe`.
- **`POST /relay`** (`service/token-agent/ingress.ts`): HMAC-signed ingress
  for slash commands, private status checks (`kind: "status"`,
  ADR 0076), Retry clicks, thumbs
  votes, and approval card clicks from the Agent Core relay app.
- **`POST /reload`** (`service/token-agent/ingress.ts`): HMAC-signed trigger
  (strict JSON `{"kind":"reload","nonce":"<uuid>"}`) that runs model routes
  reload first and then the registry step, one at a time, without restarting
  the process: validates `TOKEN_AGENT_MODEL_ROUTES_FILE` (re-reading from disk)
  or re-checks key files, down routes, and ceilings against inline
  `TOKEN_AGENT_MODEL_ROUTES`, keeps unchanged routes untouched, rebuilds, stops,
  or starts only agents bound to changed routes, reloads `TOKEN_AGENT_REGISTRY`
  (or forces an immediate Agents page re-read), probes unavailable model routes
  immediately, and refreshes OpenRouter key ceilings. `SIGHUP` and signed
  `POST /reload` behave differently:

  | Trigger | What it runs |
  | --- | --- |
  | `SIGHUP` | Reloads routes and the registry, checks the host room limit and rechecks cached Agents page entries. With a registry file it also requests all page records within the shared read budget. |
  | Signed `POST /reload` | Reloads routes first. If that succeeds, reloads the registry and host room limit and requests fresh records in page mode. |

  `POST /reload` responses carry only fixed codes, versions, and counts:
  - **HTTP `200` (applied):**
    `{"outcome":"applied","version":<registry>,"started":<n>,"stopped":<n>,"updated":<n>,"retiring":<n>,"routes":{"version":<routes>,"changed":<count>}}`
    (`retiring` is included when retirements are settling; `routes` is included
    only when a routes document is configured).
  - **HTTP `409` (routes refused):**
    `{"outcome":"refused","scope":"routes","reason":"<code>"}` with `reason`
    one of `invalid`, `version-regressed`, `model-route-class-required`,
    `model-route-cap-required`, `token-agent-key-ceiling-unavailable`,
    `peer-route-cap` (the routes document lists more routes than the Agents
    page's negotiated `maxModelRoutes` cap), `stopping`, or `unavailable`,
    and in `hybrid` and `postgres-primary` modes also `admin-change-held` or
    `revision-conflict`, with `unavailable` also meaning Postgres could not be
    written ([Held settings changes](#held-settings-changes-admin-modes)). The
    registry is not read by this request.
    State guarantees depend on the reason:
    - Validation refusals (`invalid`, `version-regressed`,
      `model-route-class-required`, `model-route-cap-required`,
      `token-agent-key-ceiling-unavailable`, `peer-route-cap`) and `stopping` (shutdown started
      before the reload or during its key-limit reads) publish nothing from
      the new routes document: the running catalogue version, routes, caps,
      and key ceilings stay as before, any staged routes are released, and no
      agent is rebuilt or started (during shutdown, routes still stop because
      the host is shutting down).
    - `unavailable` is an unexpected error with no rollback: if it occurs
      after publication while applying the new routes to agents, the new
      routes document is already published and running, the
      `token-agent-model-routes-reload` applied line is logged, and agents on
      changed routes may already be rebuilt (an unexpected error while
      building routes before publication publishes nothing).
  - **HTTP `409` (registry refused):**
    `{"outcome":"refused","version":<registry>,"reason":"<code>"}` (no `scope`,
    no `routes` field; `version` is omitted on `invalid`) with `reason` one of
    `invalid`, `version-regressed`, `host-settings-changed`, `team-mismatch`,
    `identity-changed`, `spec-refused`, `token-unreadable`, or `stopping`.
    In page mode you can reload `roomCeiling`, `pageComputer`, `pageBrowser`,
    `pageCredentialGroups` and existing bindings' `roomScope.roomIds`. Bump
    `version` and send `SIGHUP` or signed `POST /reload`. Restart to change
    other bindings, free seats or `host` settings. Invalid files and older
    versions leave the running configuration in place. If
    shutdown begins after the new routes are published, the published routes
    stay published (logging `token-agent-model-routes-reload` applied), the
    reloader skips rebuilding or starting agents, and the registry step refuses
    `POST /reload` across both file and Agents page modes, returning this
    registry-scoped HTTP `409` with `reason: "stopping"` and logging the
    request's `token-agent-reload` refusal.
- **`POST /v1/usage`** (`service/token-agent/ingress.ts`): HMAC-signed
  read-only endpoint used by `agent-core usage`. Requires `POST` (`405`
  otherwise), a body of at most `1000` bytes (`413` otherwise), relay-secret
  HMAC headers (`401` otherwise), and strict JSON
  `{"kind":"usage","nonce":"<uuid>"}` (`400` otherwise); each nonce is accepted
  once (a replayed nonce returns `401`). On a valid request, the engine waits
  up to 2 seconds across every built agent's usage recorder (`settleAll`),
  reads `<TOKEN_AGENT_SCHEMA>.token_agent_usage*` with live route catalogue
  prices and classes, and returns HTTP `200` with the JSON `UsageReport` (or
  `503` and a `token-agent-usage-failed` log event carrying only `errorClass`
  and `errorCode` if the read fails).

On the main port (`TOKEN_AGENT_PORT`), the token engine does not serve
`/readyz`, `/metrics`, or `/operator/usage` (each returns `404`).

### Held settings changes (admin modes)

In `hybrid` and `postgres-primary` modes
(ADR 0079), one queue, the admin-change
coordinator (`service/admin/coordinator.ts`), makes every settings change the
engine applies while it runs. Today that is the model routes document
(`TOKEN_AGENT_MODEL_ROUTES_FILE` or `TOKEN_AGENT_MODEL_ROUTES`). Each change is
written to Postgres with its audit row, then applied, then marked good. In
`file-only` mode, or with a single route and no routes document, nothing in
this section applies.

**SIGHUP and `POST /reload` need the database.** The routes part of both goes
through the coordinator. While Postgres cannot be written, a routes change is
refused `unavailable`, an emergency route disable included, and the running
routes stay. The owner lock bounds how long that can last
(ADR 0050). A reload with an
unchanged routes document writes nothing: it reads the key files again and
probes a down route, as before. At start, before the relay port opens and the
agents start (step `admin coordinator`), each document loads its last good
revision from Postgres and the routes document is reconciled. A database
failure there stops the start at that step.

**When a change is refused before it is stored.** The routes file is
parsed and its route names are checked before anything is written. A file the
routes parser refuses gets the parser's code, for example `invalid` or
`model-route-key-shaped` for a model id shaped like a key. A route whose
provider or model id holds a model key or the engine's GitHub, Jira or
web-search credential gets `model-route-key-shaped`. Nothing is written to
Postgres, nothing is held, and the running routes stay. The operator sees:

- `admin-mutation` with `outcome: "refused"` and the code, and
  `token-agent-model-routes-reload` refused with the same reason;
- an audit row with outcome `refused` and that code;
- `/healthz` with its usual status code, `status: "degraded"` and
  `admin: {"held": [], "refused": [{"document": "routes", "reason": "<code>"}]}`
  until a later read of the file passes these checks;
- `POST /reload` answering `409` with `scope: "routes"` and the code.

**When a change is held.** A change is held when the routes reload refuses it,
for example `version-regressed` or `model-route-cap-required`, or fails part
way. The operator sees:

- `admin-publish-failed` in the log with the reason and, for a refusal, the
  reload's code, then `admin-change-held` with `document`, `reason`
  (`publish-refused`, `publish-threw`, `publish-interrupted` or
  `good-republish-failed`) and `revision`, the held revision;
- the last good routes put back, so agents keep answering on them; for a file
  change that both narrows and widens, only its narrowing part is kept, and
  it becomes the good routes;
- `/healthz` with its usual status code, `status: "degraded"` and
  `admin: {"held": [{"document": "routes", "reason": "<code>"}]}`;
- `POST /reload` answering `409` with `scope: "routes"` and the reload's own
  reason, or `unavailable` when the reload threw.

**When a document stops.** If the good routes cannot be put back, or the
failed change only narrowed them (the engine never undoes a narrowing with
the wider good routes), the routes document stops:

- `/healthz` answers `503` with `admin.held`; its `ok` field does not change,
  so a probe must read the status code;
- every agent refuses each new question `settings-held`
  (`token-agent-refused`, counted under `settings_held` in
  `agent_core_refusals_total`); a message gets one notice in its thread,
  "This agent is paused while an administrator fixes a settings change.", and
  a slash command or Retry asker is told privately by the relay app;
- answers already running finish.

**How to recover.** Any of these lifts the hold, and a stop with it once the
routes publish:

1. Fix the routes file and send `SIGHUP` or a signed `POST /reload`. A
   different document replaces the held revision, audited as `superseded`.
   The same document again is refused `admin-change-held`.
2. Send `POST /v1/admin/state/resolve` on the admin listener with an operator
   bearer that holds `operator:admin` (the relay app gets `403`), and the body
   `{"document": "routes", "action": "keep-good" | "retry", "heldRevision": <revision>}`,
   where `<revision>` is the one `admin-change-held` logged. `keep-good`
   writes the last good routes over exactly that revision and applies them.
   `retry` checks the held revision again and applies it, for when the cause
   was outside the document, such as a key file fixed since. Success answers
   `200` with `auditId` and `revision`. Refusals: `409` `not-held`,
   `revision-conflict` (with the current `revision`) or `no-good-revision`,
   `400` with the document's own code on `retry`, `503`
   `coordinator-unavailable` before the coordinator has started, and `503`
   `admin-publish-failed` when applying failed again, which holds the document
   again.
3. Restart the engine. Each document loads its last good revision. A newer
   committed revision that only narrows it is applied and kept, so a route
   turned off survives a crash; any other newer revision is held as
   `publish-interrupted`. The start then reconciles the routes document, so a
   fixed file also mends the hold here.

### What an agent form reads (admin modes)

Three reads on the admin listener give an agent form its choices. Each needs a
bearer with `read:ops`, or the relay app's signed request.

- `GET /v1/admin/routes` lists each enabled model route as `id`, `provider`,
  `model`, `dataPolicyClass` (only on a route that declares one) and
  `dataPolicySummary`, the line the Agents page shows. It never carries a key,
  a key file or an address. It answers `503 routes-unavailable` before the
  routes are read.
- `GET /v1/admin/agents/offer` gives `tools` and `toolEntries`: the tools this
  host has settings for, Files, commands and the browser up to the configured
  `pageComputer` and `pageBrowser` ceilings (while the Agents page report hides
  a new Browser tick during a runtime browser outage), and the connector tools
  the operator approves now. It also gives `skillsCommit`, `skills` and
  `skillEntries`: the deployment's skills, each judged on this engine against
  its configured settings and ceilings with its state, reason and what it uses. This
  is the catalogue the Agents page report sends at its newest contract; a page
  that negotiated an older one is sent a subset.

  The admin API also returns `internet`, which the page report omits.
  Its `mode` is the lower of `TOKEN_AGENT_SANDBOX_INTERNET_CEILING` and the
  sandbox runner's signed ceiling. The default is `none` on every install. A
  missing or incomplete runner report, failed egress checks or
  `AGENT_CORE_OFFLINE=true` also force `none`. Only hosts where an operator
  explicitly enables internet access and the runner reports egress ready
  (Docker Compose, or Kubernetes with its egress policies and admission rules)
  offer `allow-list` or `full`, and only those
  non-`none` offers include `hosts` from
  `TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE`. If the engine has yet to build
  the offer, the endpoint returns `503 offer-unavailable`.
- `GET /v1/admin/connectors/catalogue` gives the connector setup choices with
  this engine's counts, as `{ "state", "items" }`. `state` is `off` when
  `TOKEN_AGENT_CONNECTORS_FILE` is unset and `unavailable` while that file
  cannot be read; both carry no items. `on` carries one item per choice in the
  shared catalogue, zeros included, each `{ "id", "configured", "available" }`.
  `configured` counts the registered connectors whose
  [`satisfies`](connectors.md#satisfies) lists that id; a connector's name
  never counts. `available` counts those with at least one approved tool open
  now: a withheld tool, one that needs re-approval included, does not count.
  It means tools are available on this engine, not that anyone signed in or
  that a call works. The read lists no connector, calls no server and never
  carries a connector name, registration id, address, path, credential
  reference or scope note. The catalogue is a list of setup options, not a
  list of tested integrations.

### Model providers an administrator adds (admin modes)

An administrator adds a model provider, with its key, on the admin listener,
then picks the models agents may use. Each picked model becomes a route named
`@<provider id>/<model id>` beside the routes file's, with its own day caps,
and agents choose it from `GET /v1/admin/routes` like any other route.
Admin routes need a routes file (`TOKEN_AGENT_MODEL_ROUTES_FILE`); on a single
route a selection answers `409 routes-document-required`.

The relay app must seal the request body before sending a key, whether
adding a provider or replacing its key. This protects the request from the
relay to the engine. Rocket.Chat still receives the form submission.

- `GET /v1/admin/providers` (`read:ops`) lists each provider with its
  `destination` (a digest of where it sends), its key as `set`, `missing`
  or `unreadable` (never the key itself), and `routes` (every configured admin
  route on that provider as `{ id, modelId, enabled }`, disabled ones and
  orphans included; `GET /v1/admin/routes` stays enabled-only for agent
  creation).
- `PUT /v1/admin/providers/<id>` (`operator:admin`, or the relay app's live
  administrator) adds or replaces one provider (`<id>` is lowercase letters,
  digits and hyphens, up to 63 characters so `@<id>` stays within 64
  characters across route and agent records): `provider` (the kind, such as
  `openai`, `groq`, `openrouter` or `anthropic`; any other kind needs a `url`), optional
  `url`, `plainHttp` and `api`, and `dataPolicy` as a routes file route takes
  it. Both clients send the revision from the provider list in `If-Match`.
  On the first save, `"rev-0"` requires the document to still be empty.
  A competing save returns `409 revision-conflict`. Refresh before retrying.
  An optional `key` is sealed in the same commit. A `url` is checked
  against `TOKEN_AGENT_ADMIN_ROUTE_PRIVATE_RANGES` and answers
  `400 route-destination-refused` when it points inward. Changing the kind or
  any address field erases the stored key, so a moved provider needs its key
  again. Use the optional `If-Match` header to reject stale edits. A key needs
  `TOKEN_AGENT_ADMIN_KEK_FILE` or the write returns `409 sealed-secrets-disabled`.
  Both key writes return `400 sealed-body-required` for an unsealed app request.
- `PUT /v1/admin/providers/<id>/key` takes `key` and the `destination` the
  caller was shown: `400 provider-destination-required` without it,
  `409 provider-destination-changed` when the provider moved since, and
  `409 sealed-secrets-disabled` without `TOKEN_AGENT_ADMIN_KEK_FILE`. A host
  file or environment reference is `400 route-key-file-host-only`.
- `GET /v1/admin/providers/<id>/models` reads that provider's own model list
  with its key and labels each model from the provider's fields first and
  Mastra's registry second; `?refresh=true` reads again at most once a minute.
  Both listed and unlisted (`listed: false`) answers include `routes` (every
  configured admin route on that provider with its `enabled` flag), and
  matched listed models carry `routeId`, `owner` and `enabled`. A missing,
  moved or unreadable key returns `409 provider-key-missing`,
  `409 provider-key-destination-changed` or `409 provider-key-unreadable`.
  A provider with its own `url` answers `{ "listed": false, "routes": [...] }`
  and sends nothing.
  While `AGENT_CORE_OFFLINE` is on, a provider must be operator-local as every
  route must: one without its own private `url` is refused when written
  (`400 offline-public-destination`), and a list read answers
  `409 offline-public-destination` and sends nothing.
- `DELETE /v1/admin/providers/<id>` removes the provider, every route on it
  and its key in one commit.
- `PUT /v1/admin/providers/<id>/selection` (`write:workspace`, or the relay
  app's live administrator) sets which models on that provider are routes:
  `{ "models": [{ "modelId", "class"?, "dailyCallCap"?, "dailyCapUsd"?,
  "prices"?, "budget"?, "enabled"? }], "ifRevision"? }`. A model not yet a
  route is added, a route left out is removed, and other providers' routes and
  the file's are never touched. `?dryRun=true` answers what would be added,
  changed and removed, each route's estimated worst day, the total, the admin
  day bound, the route count against `TOKEN_AGENT_MAX_MODEL_ROUTES` and the
  agents a removal stops, and writes and sends nothing. A saved selection
  answers `outcome` `applied`, `partly-applied` (removals are live, additions
  held) or `not-applied`, read from what is live afterwards, with the stopped
  agents and the way back (`discard-held`: send the live selection again;
  `operator-resolve`: `POST /v1/admin/state/resolve`).
- Every admin route has caps: a priced route (one given `prices`) a day dollar
  cap, and every route a day call cap, from `TOKEN_AGENT_ROUTE_DEFAULT_DAY_CAP_USD`
  and `TOKEN_AGENT_ROUTE_DEFAULT_DAY_CALLS` unless the selection sets them.
  Each request on any admin route also takes one call from the host's
  `TOKEN_AGENT_ADMIN_MAX_DAY_CALLS` (250 a day by default); once used up,
  every admin route refuses until the next UTC day and the file's routes
  answer as before. Lower it, or lock `routes`, before putting a company-paid
  key into an administrator's provider. Each admin-route request asks for at
  most the route's `budget.reservedTokens` of output.
- The relay app's administrator stays within ceilings the operator can lower
  in `host.ceilings`: at most 8 admin routes (`maxAdminRoutes`), and per route
  the default day dollar cap, day call cap and context window
  (`maxRouteDayCapNanoUsd`, `maxRouteDayCalls`, `maxRouteContextTokens`). When
  the operator lowers those route limits below the host defaults, a new model
  selected by the relay app takes admitted defaults bounded to the ceilings
  without modifying explicit values or existing routes. Past any ceiling, a
  widening answers `403 over-ceiling` naming it. Removing or disabling a route
  always passes.
- An admin route on a provider with its own `url` is refused
  (`route-destination-not-fenced`) until the model transport fences each dial.
- Setting a provider's key reaches its routes at once. Each route's day spend
  rows (`_route:<id>`, `_route_calls:<id>`) survive a removal, a new key and a
  restart.

### Prometheus metrics (opt-in)

In the bare engine, leaving `TOKEN_AGENT_METRICS_PORT` unset keeps Prometheus
metrics OFF by default. When enabled, bind `/metrics` only to an internal pod
or host-loopback port (never a public `Service` port or `Ingress`).

When `TOKEN_AGENT_METRICS_PORT` is set (`1024` to `65535`, different from
`TOKEN_AGENT_PORT`), the token engine opens a second internal
HTTP listener on `TOKEN_AGENT_METRICS_HOST` (default `127.0.0.1`) serving
unsigned Prometheus `GET /metrics` only (`service/token-agent/metrics.ts`,
ADR 0074). Other paths return
`404`, other HTTP methods return `405` with `Allow: GET`, responses carry
`Cache-Control: no-store`, and render errors return `500` with an empty body.
Post-listen socket errors emit `token-agent-metrics-server-error` with optional
`errorClass` and `errorCode` only (never paths or error text).

Keep this port off public interfaces, `Service`, and `Ingress`:

- **Standalone hosts:** `TOKEN_AGENT_METRICS_PORT` stays unset (off) unless set
  explicitly; when enabled, the `127.0.0.1` default keeps `/metrics`
  host-loopback-only.
- **Docker Compose:** `deploy/engine/compose.yml` leaves `/metrics` off and
  unpublished by default. Because `127.0.0.1` inside a container binds
  only the container's own loopback (unreachable from the host), scraping from
  a Compose host requires setting `TOKEN_AGENT_METRICS_HOST=0.0.0.0` in
  `engine.env` and adding a host-loopback port mapping
  (`127.0.0.1:<port>:<port>`) in a Compose override (matching `TOKEN_AGENT_HOST`;
  see [deploy/engine/README.md](../deploy/engine/README.md#prometheus-metrics-optional)).
- **Kubernetes:** expose `TOKEN_AGENT_METRICS_PORT` only on an internal pod
  port (omitted from `Service` and `Ingress`), restrict ingress to your
  monitoring namespace with a `NetworkPolicy`, and scrape it from Prometheus.
  See [deploy/engine/README.md](../deploy/engine/README.md#prometheus-metrics-optional)
  for Compose and host-side alerting options.

Scrapes never query Postgres and run serially (`renderQueue`) so overlapping
scrapes cannot observe torn gauge resets. `GET /metrics` paints exclusively from
live in-memory engine state (the same objects `/healthz` reads) and in-memory
mirrors for daily spend, unmetered route calls, and pending approval cards:

- Mirrors seed once at startup, update synchronously on matching writes
  (`reserveCall` mirrors `spent + reserved` immediately on hold and drops it on
  release; prior-day cross-midnight writes with `day !== spendDay` are ignored;
  UTC midnight rolls today's spend and call gauges over to empty), and reconcile
  from Postgres every 60 seconds on a single-flight `unref()`'d background
  timer.
- A slow reconcile skips overlapping ticks, and a generation guard discards a
  reconcile snapshot if a concurrent live write (`noteSpendWrite`,
  `noteApproval`, or `notePending`) landed while the query was in flight. If a
  reconcile query fails, the engine keeps the last-known mirror values and logs
  `token-agent-metrics-reconcile-failed` with optional `errorClass` and
  `errorCode` only.
- Approval mirroring counts `expired` only for cards that were still open (never
  double-counting previously cancelled or replay-closed cards), decrements
  pending once when a replay closes an open pending card, and skips cardless
  refusals rather than labelling them `file`.

Exported metric groups (27 `agent_core_*` series: 10 counters, 16 gauges, and 1 histogram;
all `agent_core_*` labels use closed allow-lists or validated catalogue
`route_id`/`provider` values, with zero agent IDs, seat IDs, room IDs, user
IDs, key file paths, or message text; `route_id` accepts file routes
`<provider>/<model>` and admin routes `@<providerId>/<model>` (3 to 128 chars,
`providerId` matching `^[a-z0-9][a-z0-9-]{0,62}$`, model segments allowing `~`),
`provider` matches `^[a-z0-9-]{1,64}$`, and any route, key balance, or spend
row failing those patterns is silently omitted without logging):

- **Process and Node.js runtime (`prom-client` default collectors):**
  `process_*` CPU, memory, start time, and open FDs plus `nodejs_*` heap,
  external memory, event-loop lag, and active handles/resources.
- **Host, agent, route, and role-lookup health:** `agent_core_owner_lock_held`,
  `agent_core_agents{state}` (`listening`, `stopped`, `needs_token`, `degraded`,
  and `disabled`, read from raw configured agent entries with precedence
  `disabled > needs_token > stopped > degraded > listening` so intentionally
  `draft`/`disabled` seats stay out of `stopped` and `needs_token` while stopped
  active seats still count), `agent_core_withheld_tools`,
  `agent_core_model_route_available{route_id,provider}` (enabled routes only;
  intentionally `enabled: false` routes stay on `/healthz` and are omitted
  here), and `agent_core_role_lookup_ok`.
- **Relay app version:** `agent_core_relay_version{source,part}` holds the
  numeric parts of two relay app versions, the same two that `/healthz` shows
  as `appVersion` and `relayVersion` (see [Status](#status)).
  `source="shipped"` is the version packaged with this engine. Its samples
  exist from start whenever `appVersion` does. `source="seen"` is the last
  plain `X.Y.Z` version a verified relay call carried, with no samples until
  the first one. `part` is `major`,
  `minor` or `patch`, so version `0.2.2` is three samples with values `0`, `2`
  and `2`. `agent_core_relay_last_seen_timestamp_seconds{matches_shipped}` is
  the Unix time of the last verified relay call that carried a plain `X.Y.Z`
  version.
  `matches_shipped` is `"true"` when all three parts equal the shipped
  version's and `"false"` otherwise. Parts compare as numbers, so `0.02.0`
  matches `0.2.0`. The gauge holds one sample at a time and none before the
  first call. A restart clears the `seen` samples and the timestamp. The
  version string never becomes a label. To alert when the calling relay app
  differs from the shipped one, use
  `agent_core_relay_last_seen_timestamp_seconds{matches_shipped="false"}`. No
  shipped alert rule covers it.
- **Answers, votes, failures, refusals, and dynamic-place claims:**
  `agent_core_answers_total{via,outcome}`,
  `agent_core_answer_duration_seconds{via,outcome}` (histogram with buckets
  `[1, 2, 5, 10, 15, 30, 60, 120, 300]` seconds, observed on terminal non-paused
  runs only),
  `agent_core_votes_total{vote,outcome}` (`vote` in `up`/`down`, `outcome` in
  `new`/`changed`/`same`/`refused`),
  `agent_core_answer_failures_total{category}`,
  `agent_core_refusals_total{reason}`,
  `agent_core_ingress_refusals_total{door,reason}`, and
  `agent_core_claim_refusals_total{reason}` (18 closed reasons from
  claim-refusal sites, deduplicated per seat/claim/store episode with
  `claim_rate_limited` reset per poll cycle, mapping `http-<status>` and
  unlisted codes to `other`).
- **Approvals and connectors:** `agent_core_approvals_pending{subject_kind}`
  and `agent_core_approval_decisions_total{subject_kind,decision}`
  (`subject_kind` is `file`, `command`, `browser`, or `connector_tool`),
  `agent_core_personal_token_sweep_failures` (personal-token leaver sweeps
  failed in a row; 3 or more needs an operator),
  `agent_core_connector_calls_total{decision,outcome}` (39 closed outcomes,
  including `tool_error` and the six `connector_secret_*` codes, with any unlisted audit code
  mapped to `other`), and `agent_core_connector_captures_evicted_total`.
- **Aggregate UTC daily spend, caps, unmetered route calls, and OpenRouter key
  balances:** `agent_core_spend_today_nano_usd{scope}`,
  `agent_core_spend_reserved_nano_usd{scope}`,
  `agent_core_spend_limit_nano_usd{scope}` (`scope` is `_host` or
  `_route:<routeId>` only; limit omitted when unset or `<= 0`),
  `agent_core_route_calls_today{route_id}` (today's `spent + reserved`
  unmetered calls), `agent_core_route_calls_limit{route_id}` (enabled unmetered
  routes with `dailyCallCap > 0`), `agent_core_key_remaining_nano_usd{route_id,provider}`
  and `agent_core_key_limit_nano_usd{route_id,provider}` (atomic remaining and
  limit for ready total-limit OpenRouter keys when key polling is on; omitted
  for daily, paused, unread, or non-positive-limit keys), and
  `agent_core_spend_write_failures_total`. All dynamic cap and key-balance
  gauges reset on every scrape so removed caps, disabled routes, or paused keys
  clear immediately.

### Running offline

On a network with no internet access, set `AGENT_CORE_OFFLINE=true` with a
model route at a literal private or loopback address declared
`operator-local` ([Offline profile](configuration.md#offline-profile-air-gapped-networks)).
A start with a public destination left in the settings stops, and its
`token-agent-startup-failed` line names the settings in `settings` with the
reason `offline-public-destination`; change those and start again. A
Rocket.Chat server on a private address, or a name that resolves to one,
starts. Postgres is not checked, and a private model server
or SearXNG can still forward to the internet, so close their own outbound
access. A good start logs one line such as
`{"event":"offline-profile-active","docs":"off","heldTools":3,"modelRoutes":1,"connectors":"private-only","telemetry":"off"}`.
Agents that ticked a public tool keep answering without it, so `/healthz`
reads `degraded` with HTTP `200`; untick the tool on the Agents page to clear
it. The engine's own check is not a firewall: keep the host's outbound rules
closed as well.

## Running one copy

In short: an installation runs one active engine copy at a time, enforced
through the database ownership lock and write fences
(ADR 0050).

What you will notice as an operator:

- **A second copy waits** for the
  [ownership lock](glossary.md#ownership-lock) before opening its HTTP
  listener or connecting agents to Rocket.Chat. It takes over
  within about 10 seconds of the first copy exiting, or about 80 seconds if
  the first copy was cut off.
- **Connect to Postgres directly.** No
  [connection pooler](glossary.md#connection-pooler) has been tested, and
  Postgres must be version 14 or later.
- **Do not hold a transaction on the ownership lock row by hand.** A new
  copy waits for it to end.

ADR 0050 explains how the lock and fence work, how to repair a missing
identity row, and how takeover times follow from the settings.

## Stopping

In short: when the token engine is told to stop (for a release, a restart, a
rollback, or a lost database ownership lock), it stops accepting new questions
immediately and **aborts in-flight answer runs immediately**. It does **not**
let accepted questions run for up to six minutes to completion, and there is no
forced-exit watchdog or `AGENT_CORE_DRAIN_SECONDS` drain loop in
`service/token-agent/main.ts`. Restarting during a question interrupts the
active run, so restart when no answer is in flight whenever practical.

### What happens, step by step

On [SIGTERM or SIGINT](glossary.md#sigterm-and-stop-grace-period) (or when the
database ownership lock is lost):

1. `service/token-agent/main.ts` marks the host as shutting down (so any route
   reload before publication refuses with `stopping` and starts no agents, and
   `POST /reload`'s registry step refuses with `stopping`), stops watching for
   registry or Agents page reloads, stops route timers, and stops the host (a
   lost lock triggers the same stop). Any in-flight routes reload that has not
   yet published refuses with `stopping` and publishes nothing, while one that
   already published keeps its routes published and skips rebuilding or
   starting agents; shutdown awaits it before final cleanup.
2. Every agent stops accepting new questions immediately (`GET /healthz`
   returns `503` once no agent is listening), flushes admitted-question
   markers, closes its live Rocket.Chat connection, logs `token-agent-stopped`
   with `reason: "signal"` and the count of aborted runs, and starts presence
   lifecycle shutdown (`service/token-agent/presence.ts`,
   `service/token-agent/lifecycle.ts`).
3. `lifecycle.end()` advances the presence generation so queued work starts
   nothing new and **aborts every running answer immediately**
   (`service/token-agent/lifecycle.ts`), passing the abort signal to both model
   streams and answer REST writes (`service/token-agent/runner.ts`). A write
   Rocket.Chat already accepted cannot be recalled, and no new write starts.
4. Each agent presence waits up to **15 seconds** (`createLifecycle(15_000)`
   default) for aborted answer work and queued REST writes to settle, then
   awaits durable token-state persistence (such as `needs-token` or
   deactivation writes) **without a work deadline**.
5. Once every presence finishes, `service/token-agent/main.ts` stops periodic
   timers and connector relisting, stops the memory, access-ledger, workspace,
   votes, and quality sweepers, flushes pending usage writes across all built
   agents and pending quality rollups, stops the 60-second metrics reconcile
   timer and closes the optional metrics listener (when enabled), releases the
   database ownership lock, closes Postgres storage and the pool, and exits (`3`
   if at least one agent remains and every remaining agent is in `needs-token`,
   `0` otherwise).

### How long it waits

On the token engine (`service/token-agent/main.ts`), each presence waits up to
15 seconds (`createLifecycle(15_000)`) for aborted answer work to settle, then
waits without a deadline for durable token-state persistence, memory-sweeper
shutdown, usage flush, ownership-lock release, and Postgres close. There is no
forced-exit watchdog and no `AGENT_CORE_DRAIN_SECONDS` drain loop in
`service/token-agent/main.ts`. If you override Docker's default 10-second stop
grace period on Compose, allow at least 20 to 30 seconds so the 15-second
settle wait, usage flush, and lock release can complete before `SIGKILL`.

**Legacy compatibility (`service/drain.ts` and `AGENT_CORE_DRAIN_SECONDS`).**
`service/drain.ts` and `AGENT_CORE_DRAIN_SECONDS` (default 365 seconds with the
default 240-second run deadline, plus a 10-second closing allowance and
`drain-forced` watchdog) remain only as legacy compatibility code and
configuration parsed by `service/config.ts` for uncalled library code
(`service/server.ts` / `service/drain.ts`). They are **not** used by
`service/token-agent/main.ts`.

### Edge cases

- Restarting the token engine while a question is in flight aborts that run
  immediately rather than finishing it. The aborted run is not retried
  automatically; ask again once the engine is back up.
- A Rocket.Chat message write already accepted before the abort cannot be
  recalled, and no new write starts after the abort lands.
- Durable token-state persistence (`needs-token` or deactivation writes) is
  awaited outside the 15-second work-settle deadline, and `service/token-agent/main.ts`
  has no forced-exit watchdog if Postgres hangs during shutdown.
- Losing the database ownership lock runs the same shutdown path and stops
  every agent before the process exits.
- The memory sweeper stops after presences finish and before the ownership lock
  is released.

### What the log shows

The token engine logs `token-agent-stopped` for each agent with its `agentId`,
`reason` (`"signal"` on `SIGTERM`/`SIGINT` or `"ownership-lost"`), and
`aborted` (the count of in-flight runs aborted at stop).

Legacy events `drain-started`, `question-restarting`, `drain-run-finished`,
`drain-ended`, `drain-interrupted`, and `drain-forced` belong only to the
uncalled legacy `service/drain.ts` helper and are not emitted by
`service/token-agent/main.ts`.

## Status

On the token engine, check engine and agent health from the host, and check
the token relay app from your operator machine:

- **`GET /healthz`** (`http://127.0.0.1:8090/healthz` on Compose) returns
  `200` (`ok: true`) when any agent is listening and at least one configured
  model route is `available` (keeping `200` during a partial route outage), or
  when an admin-on host with at least one available route is waiting for its
  first agent (`noAgentYet: true`, `listening: false`, `agents: []`; see
  [Running the service](#running-the-service) for the full rule). It returns
  `503` (`ok: false`) when every configured route is `unavailable`
  (`route-auth-failed`, `route-key-unreadable`, or `model-route-unavailable`),
  or when no agent is listening outside that waiting case (including an Agents
  page host, held or retiring agents, or a stopping host, which loses the
  waiting exception). It lists `status` (`"ok"` or `"degraded"`),
  host-level `connectorActions` (distinct from per-agent `about_me`; see
  [Running the service](#running-the-service)), each
  agent's `agentId`, `botUserId` while it listens, `listening` flag, `tokenState` (`present` or
  `needs-token`), `tools` (`"ok"` or `"degraded"`), `withheld` count, optional
  `skillsUnavailable` count (omitted when zero, with no skill names), and fixed
  `reasons`, `roleSource`/`roleLookup`, and `ok` plus `routes` with each
  route's `routeId`, `provider`, `state`, and optional `reason`. Because
  `GET /healthz` is unsigned and lists each route's provider, model id (in
  `routeId`), and state (no keys, paths, caps, or spend), keep its port on
  loopback or a private network. Withheld connector tools or unavailable skills
  alone mark `status` and `tools` `"degraded"` while keeping HTTP `200`, and so
  do public tools an agent ticks on an offline engine (`AGENT_CORE_OFFLINE=true`,
  reason `not-available-offline`; see
  [Offline profile](configuration.md#offline-profile-air-gapped-networks)). Use `/healthz` for
  readiness probes only on Kubernetes, never for liveness probes.
- **Relay app version on `/healthz`:** three fields compare the Agent Core
  relay app this engine release ships with the one that actually calls it:
  - `appVersion`: the relay app version packaged with this engine release
    (`tools/token-app/app.json` in the image). It is left out when that file
    is missing or its version is not plain `X.Y.Z`.
  - `relayVersion`: the last plain `X.Y.Z` version a verified relay call carried, or the text
    `"not seen yet"`.
  - `relayLastSeenAt`: when that call arrived, as an ISO 8601 UTC time. It is
    absent while `relayVersion` is `"not seen yet"`.

  The relay app sends its version on slash commands that reach the engine
  (`/agent <alias> <question>` and `/agent <alias> status`; a bare `/agent`
  or an empty question is answered by the app itself), Retry and vote buttons, approval card buttons and
  sign-in links. `/agent <alias> status` (relay `0.1.6+`) is the way to
  refresh these fields on purpose, because it asks no model. Plain @mentions and direct messages reach the agent's bot
  without the relay app, so they do not refresh these fields. When the version
  would push a call past the engine's 16 KiB body limit (16,384 bytes of
  UTF-8), as a long question in a script with several bytes per character
  can, the relay leaves the version out. These fields do not change. Only a verified call
  that carries a plain `X.Y.Z` version updates these fields, and only such a
  call sets `relayLastSeenAt`. A call with no version, as from a relay app
  from before this feature, is still served and changes nothing. A version
  of at most 32 characters that is not plain `X.Y.Z` is ignored the same
  way: the call is served and the fields keep the last good value. A version
  longer than 32 characters, or one that is not text, fails the shape check,
  and the relay sends the call once more without it. After the relay app is rolled back to a
  version from before this feature, they keep showing the newer version until
  the engine restarts. The engine keeps the value in memory only: a restart sets
  `relayVersion` back to `"not seen yet"`. So `relayVersion` is what this
  engine process last heard, not what is installed: confirm the installed
  relay app with `agent-core app show --target <name>` before installing or
  rolling back anything. These fields are unsigned like the rest of
  `/healthz`. To fix a mismatch, see
  [The relay app calling the engine is a different version](troubleshooting.md#the-relay-app-calling-the-engine-is-a-different-version).
- **Agents page report (contract `1.7.0` to `1.10.0`):** in Agents page mode,
  workspaces negotiating `1.7.0` receive host-level `setup.connectorActions`
  (distinct from per-agent `about_me`), and workspaces negotiating `1.8.0` also
  receive `capacity` (active and effective place/route counts, operator
  ceilings, the host's tool ceiling, and report byte/row usage), optional
  `seatsTruncated`, and optional `refusedClaims`. Workspaces negotiating `1.9.1`
  also receive `capacity.newAgentAllowedTools`, the tools a new Agents page
  agent may get under `pageCredentialGroups`. Report `1.10.0` adds
  `setup.warnings` and a single `capacity.roomCeiling` for every agent.
  If a report grows past the
  negotiated byte or seat ceiling, the engine degrades payload detail in four
  tiers rather than failing the report and logs `page-report-degraded` (`tier`,
  `bytes`, `rows`) on every degraded report: removal rows stay ahead of active
  claimed seats and have their optional detail stripped first (`advice`,
  `retainedSelections`, `toolHealth`, `withheld`, legacy `allowedRooms`,
  `allowedTools`), and if removal rows alone exceed either cap they are capped
  too (`removing` before `release-complete`, rotated by `seatId`), setting
  `seatsTruncated: true` on `1.8.0` whenever any claimed or removal row is
  omitted (with a final oversize guard if even an empty seat list exceeds
  `maxBytes`). See
  [Agents page report contract](agent-builder-contract.md#agents-page-report-contract-120-to-1100)
  and ADR 0075.
- **`agent-core status`** (run inside the engine container via the `image`
  driver, e.g. `docker compose -f compose.yml exec engine agent-core status`;
  it does not support `--target <workspace>`) reads `/healthz` and prints
  `OK` when every agent is listening with a valid token, `ATTENTION` (exit `1`)
  when any agent is down, held, retiring or in `needs-token`, or when an
  admin-on host is up and waiting for its first agent (`/healthz` `200` with
  `noAgentYet: true`, `listening: false`, `agents: []`, `ok` not `false`, and
  no held or retiring agents). The `Next` line points to the chat form and
  `agent-core agents create --help`. Status is `BLOCKED` (exit `2`)
  when no agent is listening outside
  that waiting state (including route outages returning `503` or held/retiring
  agents with none listening) or the service is down.
- **`agent-core app show --target <name>`** verifies that the token relay app
  is installed, enabled, and has valid `engine_url`, `relay_secret`, and
  optional `routes_json` settings.
- **`/agent <alias> status` (Agent Core relay `0.1.6+`,
  ADR 0076):** zero-token private
  ephemeral notice in Rocket.Chat visible only to the caller. Verified agent
  owners and workspace administrators can run it from any channel, private
  group, or direct message (even outside `roomScope` and even when the agent is
  `stopped`, `needs_token`, `disabled`, or `draft`) to inspect live state,
  model route health and reason, active and withheld tool counts and reasons,
  files/commands/acting-connector posture, memory retention, question limits,
  the tightest daily budget percentage band (read directly from Postgres even
  when `TOKEN_AGENT_METRICS_PORT` is unset, with zero raw USD figures), and
  whether Prometheus `/metrics` is enabled (bind class and port). Regular
  allowed callers in an allowed room or direct message see only the standard
  listening/degraded summary. Upgrade the engine before installing relay
  `0.1.6`: an older `0.1.5` relay lacks the `status` branch and forwards the
  command as a normal question, while `0.1.6` against an older engine returns
  `"Status check requires a newer engine release."` on HTTP `400 shape`.
  Offline owner/admin status checks require `TOKEN_AGENT_RELAY_ROLES_URL` (or
  `TOKEN_AGENT_RELAY_UPDATE_URL` / `TOKEN_AGENT_RELAY_NOTIFY_URL` so the engine
  can derive `/asker-roles`) and relay `0.1.6+` (which returns `federated:
  boolean`); otherwise offline status fails closed with
  `asker-roles-unavailable` regardless of `TOKEN_AGENT_MISSING_ROLES_POLICY`.

- **Mastra Studio is ruled out as a status page.** It lists the memory
  threads, which hold conversation text. Keep Studio private and use the
  read-only status command instead.

## Access ledger

The [access ledger](glossary.md#access-ledger) records every read the bot
makes with one of the engine's credentials, so you can answer "who looked
at this record through the bot?"
(ADR 0047).

### What a row holds

Each tool call that uses a credential writes rows to
`<schema>.agent_core_access_ledger` in Postgres (where `<schema>` is
`TOKEN_AGENT_SCHEMA`, `agent_memory` by default),
before its result reaches the model. A row holds:

- the agent id (`agent_id`), the time (`at`), the tool, the system, and the
  [credential label](glossary.md#credential-label);
- one record the call read (`record_type`, `record_id`), or none for the
  call's own row;
- the outcome and its HTTP status;
- the asker's Rocket.Chat user id and username;
- the room, thread and run.

It never holds the question, the answer or a record's content.

### Reading it

Inside the engine image, `agent-core ledger` reads
`agent_memory.agent_core_access_ledger` using the service's database settings.
It takes `--record <system>:<id>` (or `<system>:<type>:<id>`, with `rc` as an
alias for `rocketchat`), `--user <username>`, or both, plus optional `--from`,
`--to`, `--limit` (`1` to `1000`, default `100`), and `--json`:

```bash
agent-core ledger --record jira:PROJ-123 --from 2026-11-01 --to 2026-11-10
agent-core ledger --user jane.doe --json
```

**CLI limitations (`tools/cli/drivers/image.ts`).** `agent-core ledger` always
reads schema `agent_memory` (ignoring a custom `TOKEN_AGENT_SCHEMA`) and does
not filter or display by `agent_id`. When you use a custom schema or want to
filter by `agent_id`, query `<schema>.agent_core_access_ledger` directly in
Postgres (for example via
`docker compose -f compose.yml exec postgres psql -U agent_core -d agent_core`),
filtering by `agent_id`, `system`, `record_id`, `username`, and `at`.

The active `system` values and record id formats written by `postgresLedger`
are:

| System | Types and ids |
| --- | --- |
| `jira` | `issue` by key, such as `PROJ-123` |
| `github` | `issue` as `owner/name#123`, `release` as `owner/name@8.9.0`, `file` as `owner/name:path@ref`, `compare` as `owner/name:base...head`, `folder` as `owner/name:path@ref` |
| `rocketchat` | `thread` and `file` by id |
| `connection` | `connection-tool` as `<connector>/<tool>` |
| `web-search` | provider query rows (`record_id` null) |

### What a row proves

- A row shows that the service fetched a record for that asker. It does
  not show that the answer showed the record to them.
- A call that failed upstream, including a record that is not there (404),
  has a row with outcome `error`, the status and no record.

### Retention and write failures

`AGENT_CORE_LEDGER_RETENTION_DAYS` (365 by default) controls how long rows stay
in `agent_core_access_ledger`. On the token engine (`service/token-agent/main.ts`
and `service/ledger.ts`), `ledgerSweeper` sweeps expired rows across every agent
in the schema at startup and every hour, skipping an hourly tick if a sweep is
already running. On shutdown, `stop()` starts no new sweep and waits for any
in-flight sweep to finish before the ownership lock, storage, and Postgres pool
close. Each sweep logs `ledger-swept` with the deleted count and retention days,
or `ledger-sweep-failed` with the error class and code only. When a row cannot be
written, the tool call fails closed: the model gets a fixed error instead of
the result, and the service logs `ledger-write-failed` with the tool name, row
count, and error class and code.

## Agent files and backups

Working files and approval cards (`service/workspace/`,
ADR 0070) are opt-in at two
levels:

1. **Host switch:** install and enable the Agent Core relay app (`0.1.5` or
   later), set `TOKEN_AGENT_WORKSPACE_ROOT`, `TOKEN_AGENT_RELAY_UPDATE_URL`,
   and `TOKEN_AGENT_RELAY_APP_ID` in `engine.env`, and restart the engine
   ([Agent files (optional)](../deploy/engine/README.md#agent-files-optional)).
2. **Per-agent switch:** tick **Files** on Rocket.Chat's Agents page or add
   `workspace_files` to the agent's `profile.tools` in `TOKEN_AGENT_REGISTRY`
   (off by default for every agent).

What to monitor and back up:

- **Back up `agent_files` alongside Postgres (`pgdata`):** files live on the
  `agent_files` volume (`/var/lib/agent-core/files` on Compose; a
  `PersistentVolumeClaim` on Kubernetes) under
  `<root>/<agentId>/<roomKey>/{_room,<threadKey>}`. Shared `_room` folders are
  never swept automatically, and pending approval cards expect their files to
  survive restarts. Running `docker compose down -v` deletes both Postgres and
  `agent_files`.
- **Hourly cleanup (`workspaceSweeper`, `service/workspace/sweep.ts`):** runs
  at startup and every hour. It marks pending cards past
  `TOKEN_AGENT_APPROVAL_EXPIRY_HOURS` (default `24`) as `expired` and deletes
  idle 32-hex thread folders untouched for
  `TOKEN_AGENT_WORKSPACE_RETENTION_DAYS` (default `30`), skipping `_room`,
  active turns, and threads waiting on a pending card. Logs `workspace-swept`
  (counts and retention days) or `workspace-sweep-failed` (error class and code
  only).
- **Restart recovery (`recoverInterrupted`, `service/token-agent/host.ts`):**
  pending (unclicked) approval cards stay open across restarts until they
  expire. Any card already clicked `approved` whose resumed call was still
  running when the engine stopped is closed at startup as `interrupted` with no
  buttons and is never re-run automatically.
- **Unticking Files or removing an agent ends cards and standing rules
  permanently:** when Files is unticked for an agent, the engine withdraws its
  active `room-save` standing approvals (stored `withdrawn_reason = 'tool-changed'`,
  logged as `workspace-standing-withdrawn`) and marks its open file cards
  `files-disabled` (`workspace-approval-cancelled`) with no buttons. When an
  agent is removed or retired, it withdraws `room-save`, `computer` and `browser`
  standing approvals (`tool-changed`) and cancels open file cards
  (`files-disabled`), command cards (`commands-disabled`) and browser cards
  (`browser-disabled`) with no buttons. On retirement, settlement awaits all
  three withdrawals before ending the
  bot token (if withdrawal fails, `token-agent-retire` stays `pending` with
  `reason: "approvals-withdraw-failed"` and retries on the next read). Ticking
  Files or re-adding the agent revives neither.
- **Health and audit:** `GET /healthz` shows each agent's live `files` reach
  (`"none"`, `"thread"`, or `"room"`). Postgres tables `workspace_actions` and
  `workspace_standing_approvals` hold ids, workspace-relative paths, sizes,
  digests, decisions, and outcomes, never file content or host paths.

### Fenced Postgres backup and restore

Host operators and SRE run `tools/deploy/pg-backup.ts` and
`tools/deploy/pg-restore.ts` (ADR 0077);
database backups and restores are never configured or triggered from the
Rocket.Chat UI.

- **Snapshot-consistent backups (`tools/deploy/pg-backup.ts`):** exports
  `pg_export_snapshot()` so `pg_dump --format=custom --snapshot=` and manifest
  `tableRows` share one MVCC snapshot (sequence values are point-in-time floors
  only). Publishes an atomic mode-`0600` three-file bundle (`schema.dump`,
  `schema.dump.sha256`, `manifest.json`) inside an ancestor-checked `0700`
  `<backup-root>` using `PGPASSFILE`-only credentials isolated in
  `.cred-<uuid>/` (on Docker Compose, run it as root with the stack's own
  `db_password` in place, as the
  [Compose guide](../deploy/engine/README.md#back-up-and-restore-the-database)
  shows), and verifies SHA-256 and `pg_restore --list` (17 engine
  tables, zero `BLOB` entries) before pruning older copies (default keep `14`,
  honouring `retainUntilUtc`). The manifest's schema catalogue digest records
  checks, defaults, and indexes as a restore will print them, so `verify-db`
  compares like with like. Run backups as the engine's runtime role (the
  default `--user=agent_core`), never a superuser: that step evaluates the
  schema owner's `IMMUTABLE` functions as the backup role. An unsafe
  `<backup-root>` or a held backup lock still prints the usual JSON receipt
  (`exitClass: "unsafe-path"` or `"lock-busy"`). `exitClass: "schema-changed"`
  at phase `dump` means a schema change landed during the backup: rerun it
  after migrations finish. `pg-sql-error` or `pg-tool-error` at phase `dump`
  usually means the backup role lacks `TEMPORARY` on the database or the host
  is a read-only standby, because the catalogue step creates temp tables.
  Each statement and lock wait in that step is limited by `--timeout-ms`; a
  hit reports `exitClass: "timeout"` at phase `dump`.
- **Fenced three-phase restore (`tools/deploy/pg-restore.ts`):**
  1. Verifies checksum, TOC, schema ownership, zero extension-owned objects,
     and fail-closed cross-schema external dependents (including views,
     foreign keys, column defaults, triggers, RLS policies, and unmapped
     schema members), scales `Deployment/agent-core-engine` to `0`
     automatically under `--transport=kubectl-exec`. With `--transport=direct`,
     stop the engine yourself before restoring. The tool then acquires
     the dedicated Postgres advisory-lock fence
     (`agent-core:restore-fence:<operationId>`), and confirms zero other
     writers.
  2. Takes a `safety-<operationId>` backup (`engineRelease: "quiesced"`),
     streams host-side `pg_restore` into single-stdin `psql` inside an
     explicit `BEGIN; ... COMMIT;`, carries forward `token_agent_retired`,
     withdrawn `workspace_standing_approvals`, `token_agent_room_cursor`,
     `token_agent_cursor` (taking newer safety `token_state` and `active`),
     `token_agent_events`, `token_agent_spend` (`day >= current_date - 1` UTC,
     carrying `safety.spent + safety.reserved` in `EXCLUDED.spent_nano`),
     `agent_core_access_ledger` (time-margin capture with
     `ON CONFLICT (id) DO NOTHING`, or pinning `safety-<operationId>` via
     `retainUntilUtc` when `--skip-ledger-row-carry` is set), and monotonic
     sequence floors, and runs `verify-db` inside the open transaction before
     `COMMIT;`. After `verify-db`, still before `COMMIT;`, it carries forward
     the agent id ledger `token_agent_ids` and each tombstone's `source`
     (ADR 0079 section 3), so an id used
     after the backup stays used. A backup from before them gets the column and
     the table the engine's start makes, and the next start also fills the
     ledger from the restored tombstones, bindings and memory threads before it
     serves.
  3. Persists a write-ahead `unknown` generation in
     `<backup-root>/operations/restore.<n>.json` before `COMMIT;`, runs
     `service/token-agent/self-check.ts --mode=post-restore --expect-restore-fence=<operationId>`
     while the DB fence stays held (forwarding target `AGENT_CORE_DATABASE_*`
     and `TOKEN_AGENT_SCHEMA` under `--transport=direct`, or running a one-shot
     PVC-free `batch/v1` `Job` labeled `app.kubernetes.io/name: agent-core-engine-self-check`
     under `--transport=kubectl-exec`; its `config` check reports a setting
     refusal with the same `errorCode` and `settings` as the pre-swap check),
     and replaces the generation with `ok`
     before unlocking the fence and scaling back up under
     `--transport=kubectl-exec` (under `--transport=direct`, the operator
     restarts the engine after the restore
     succeeds). A backup taken before ADR 0078 passes this check without the
     three quality and triage tables, which the engine creates on its next start.
     After a rolled-back or timed-out `--transport=kubectl-exec`
     run, the runner releases the DB fence but leaves
     `Deployment/agent-core-engine` at `0` replicas so the operator can
     confirm database state and scale back to `1` explicitly. Any `unknown` or
     `verify-db`/`self-check` `failed` generation blocks further runs until
     acknowledged (`--acknowledge-unknown=<id>` or
     `--acknowledge-failed=<id>`). Keep the engine stopped and any automatic restarts
     paused until recovery completes because the session-level DB fence drops
     when the restore runner exits. When verifying restored cursors, note that
     in token-agent mode per-room cursors advance in `token_agent_room_cursor`
     while global `token_agent_cursor.last_seen` stays `0` (normal, not stale).
- **Least-privilege transport:** prefer `--transport=direct` with
  `--password-file` (owner-only `0400`/`0600` or Kubelet `root:<fsGroup> 0440`
  single-hop `..data` projection). Supply the settings and secrets needed by
  the post-restore self-check. Granting `pods/exec` on a database pod can
  expose bootstrap credentials if you mount them alongside the runtime
  password. Backup and
  restore under `--transport=kubectl-exec` require RBAC for `apps`
  `deployments` (`get`, `list`, `watch`), `apps` `deployments/scale` (`get`,
  `patch`), `pods` (`get`, `list`, `watch`), `pods/exec` (`create`),
  `pods/log` (`get`), and `batch` `jobs` (`create`, `get`, `delete`)).

## Sandboxed commands (opt-in)

Sandboxed foreground command execution (`service/sandbox-runner/`,
ADR 0071) is opt-in at both
host and agent level:

1. **Host setup:** install and enable the Agent Core relay app (`0.1.5` or
   later). On Docker Compose, `sudo ./sandbox-prepare.sh` in
   `deploy/engine/` does the rest of this step: a workspace image of fixed
   size on its own disk, mounted `nosuid,nodev` and kept across reboots
   (an `/etc/fstab` line with `nofail` and a `docker.service` drop-in so
   Docker waits for the mount), the secret, the socket's group, the box
   image by id and the isolation level
   ([Sandboxed commands (optional)](../deploy/engine/README.md#sandboxed-commands-optional)).
   By hand: prepare a dedicated size-bounded or quota-backed host mount for
   `SANDBOX_WORKSPACE_ROOT` (separate from `/` and Docker's data root: a sized
   `tmpfs`, a quota-enabled mount with `prjquota`/`pquota` on a subdirectory
   bind (mount-table heuristic; does not verify project ID assignment), or a
   dedicated block volume mounted at its root `/`, not a subdirectory bind mount
   of a shared partition; set `SANDBOX_RUNNER_ALLOW_UNBOUNDED_WORKSPACE=true`
   only on test hosts), mounted
   `nosuid,nodev`, owned `1000:1000`, mode `0700`, create `secrets/sandbox_secret`
   (a single value of at least 32 characters, regular file, mode `0600` or
   `0400`, owned `1000:1000`), build or pull the pinned box image
   (`deploy/engine/box.Dockerfile`) by digest, and layer
   `deploy/engine/compose.sandbox.yml` on top of `deploy/engine/compose.yml`
   ([Sandboxed commands (optional)](../deploy/engine/README.md#sandboxed-commands-optional)).
2. **Host-path and UID parity:** `SANDBOX_RUNNER_WORKSPACE_ROOT` (and
   `TOKEN_AGENT_WORKSPACE_ROOT`) must resolve to the exact same path on the
   host Docker daemon, inside `sandbox-runner`, and inside `engine`, and
   `SANDBOX_RUNNER_UID` / `SANDBOX_RUNNER_GID` (`1000:1000`) must match the
   engine user so host file reads, sanitization, and sweeps keep ownership.
3. **Run `--doctor` before enabling traffic:** run
   `node service/sandbox-runner/main.ts --doctor` inside the runner container
   configuration. It logs one `sandbox-runner-doctor` JSON line reporting
   `isolation`, `docker`, `runsc`, `kvm`, `seccomp`, `workspaceMountOk`,
   `workspaceQuotaBacked`, `runtimeFingerprintOk` (whether one probe box
   showed the promised runtime from inside), `ready`, optional `reason`, and a
   plain `diagnosis`, and exits `0` when ready or `1` otherwise. Once the stack
   runs, `agent-core status doctor` inside the engine container asks the same
   question over the signed socket, and `token-agent-self-check` Step 8
   reports the result under `sandbox-runner`. If a ready runner reports
   `runtimeFingerprintOk`, `workspaceMountOk` or `workspaceQuotaBacked` as
   false, `status doctor` shows `ATTENTION`.

   Every server starts offline with `SANDBOX_INTERNET_MAX=none`, requiring no
   egress proxy or egress image. On Docker Compose, an operator opts in to
   outgoing internet access by building the pinned egress image
   (`deploy/engine/egress.Dockerfile`), setting `SANDBOX_INTERNET_MAX`
   (`allow-list` or `full`), `SANDBOX_EGRESS_IMAGE`,
   `SANDBOX_RUNNER_EGRESS_RESOLVERS` (up to three public IPv4 `ip:53`
   resolvers) and `SANDBOX_RUNNER_EGRESS_DENY_CIDRS`, and ensuring the
   `agent-core-egress-upstream` Docker bridge network exists (plus optional
   `TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE` to bound `allow-list` sites). When
   `SANDBOX_RUNNER_INTERNET_CEILING` is above `none`, pre-flight `--doctor`
   exits `1` if the egress checks fail while noting that offline commands can
   still run. Once the runner is serving, `agent-core status doctor` prints the
   extra lines for outgoing network access (egress) and browser isolation
   without changing its exit status. A ceiling alone does not show that
   outgoing access works. The runner must also report that it is ready, has
   passed its egress checks and has identified the command image, settings
   revision and running instance.

   `browser unavailable or disabled` can mean the image is missing. An older
   runner may leave isolation `unknown`. If the runner requires gVisor and
   Docker lacks `runsc`, the reason is `online-isolation`. `runsc listed
   (unprobed)` means Docker lists it but the check did not run a gVisor box.
   `container-opt-in` means an operator explicitly allowed container
   isolation. The CLI and self-check omit image digests, runner and session
   identifiers, build dates and free-form diagnosis text.
4. **Isolation level (`SANDBOX_RUNNER_ISOLATION`):** defaults to `container`
   in `compose.sandbox.yml`, so an upgrade never stops a host without `runsc`;
   `sandbox-prepare.sh` writes `gvisor` to `.env` when Docker has `runsc`.
   `gvisor` runs every box on Docker's `runsc` runtime (install gVisor and
   register `runsc` with Docker first) and refuses to start when the daemon
   has no `runsc` or a box does not show gVisor from inside. `microvm` is an
   accepted setting that fails closed with `isolation-unavailable` until its
   driver lands. Neither ever downgrades to `container`.
5. **Per-agent enablement and live off switch:** set
   `agent.approvalPolicy.computer` to `"ask"` or `"allow"` (and optionally
   restrict rooms with `computerRoomIds`) in `TOKEN_AGENT_REGISTRY` and reload
   (`SIGHUP` or signed `POST /reload`). Setting `computer: "off"` or removing a
   room from `computerRoomIds` takes effect immediately on reload: active
   `computer` standing rules for removed rooms end as `policy-changed`, open
   command cards are cancelled as `commands-disabled` with no buttons, and
   turning commands back on revives neither. Agents page agents take their
   computer from the page's Commands ticks instead, capped by the top-level
   `pageComputer` ([Commands for Agents page agents](configuration.md#commands-for-agents-page-agents)).
6. **Reaping, owner labels, and clean stops:** give each runner sharing a
   Docker daemon a distinct `SANDBOX_RUNNER_OWNER` (default `agent-core-engine`
   in `compose.sandbox.yml`). Each runner process tags its boxes with a random
   `agent-core.sandbox.instance` label so it reaps its own unleased boxes
   immediately and another instance's boxes under the same owner only once
   older than `SANDBOX_RUNNER_TIMEOUT_SECONDS + 60` seconds. Before it
   listens, a Docker runner also tries to remove every container and network
   whose `agent-core.sandbox.egress-owner` label equals its own
   `SANDBOX_RUNNER_OWNER`, the online leftovers of an earlier runner under
   that owner. A removal it cannot confirm does not stop the start and logs
   nothing. Offline commands run as usual, online requests stay refused
   until a later sweep confirms, and at `none` the
   next sweep runs when the runner stops or starts again. It touches nothing
   under another owner, and while online access is off it normally finds
   nothing. A command or browser image that carries any of the three owner
   labels (`agent-core.sandbox.owner`,
   `agent-core.sandbox.session-owner` or `agent-core.sandbox.egress-owner`)
   is refused at start. On `SIGTERM` or
   `SIGINT`, `sandbox-runner` stops accepting requests, kills and confirms
   removal of every running box, unlinks its Unix socket, logs
   `sandbox-runner-stopped`, and exits `0` (`stop_grace_period: 60s`). Note on
   host clock steps: after any RPC nonce has been evicted, stepping the host
   wall clock backward by more than about `301` seconds causes new runner
   requests to fail closed with `401` until the wall clock passes the eviction
   floor again or `sandbox-runner` restarts.
7. **Metrics and audit:** Prometheus `agent_core_approval_decisions_total` and
   `agent_core_approvals_pending` report `subject_kind="command"` alongside
   `"file"`, `"browser"` and `"connector_tool"`. `workspace_actions` records
   scrubbed `command_line` (up to 512 chars), `exit_code`, `duration_ms`,
   `output_bytes`, and `timed_out`; stdout JSON logs never include command text
   or output.
8. **Shared files volume (`TOKEN_AGENT_SANDBOX_IO_MODE=pvc`, Kubernetes
   runner, ADR 0080):**
   the engine writes each command into its own
   run folder under `<files>/_runs/` and sends the runner only the folder's id.
   When a command ends, the engine first takes the run's start claim, so a box
   that has not started by then never will. If a box did start and the runner
   cannot confirm it stopped, the room is paused: its files stay exactly as the
   box left them, and file tools, commands, attachment pulls and the sweep in
   that room answer one fixed line. The engine asks the runner again after 5
   seconds, doubling to once a minute, and logs `workspace-command-reconciled`
   when the room is cleaned and open again, or
   `workspace-command-reconcile-failed` when cleaning it failed; the room then
   stays paused and is tried again. A file call that was already waiting
   behind the command checks the pause again once it gets the room, so it
   cannot slip in. Anything under a run's folder the engine did not make
   itself, of another owner or kind, is counted `foreign` and left alone. On `SIGTERM` it gives the runs in
   flight one 20-second budget to settle; any still open are paused again at
   the next start from their folder (`startup-fence`).
9. **Recovering the runs' folder:** the engine refuses to start (log
   `token-agent-startup-failed`, `step` `run custody`) when `<files>/_runs` is
   not a tree it knows. With the engine and runner stopped, run
   `node service/workspace/run-fence.ts --custody-recover <files> --op <id>`
   as uid `1000` with `AGENT_CORE_POD_UID` set to the Pod's UID. Make the id
   with `op-$(date -u +%s)-$(head -c16 /dev/urandom | base32 | tr -d = | tr A-Z a-z)`;
   it must be under 15 minutes old. The tool takes a lock named by the id
   beside `<files>`, moves an unknown tree aside to `_runs.unknown-<UTC>`
   (never opened again), and writes a fresh one. A stopped run can be run
   again with a new id. If it reports `custody-marker-partial`, run it once
   with `--clear-partial-marker` instead, then again with `--custody-recover`.
   A `_runs` owned by another user is refused (`runs-dir-foreign`) and needs a
   person to look at it. The full runbook ships with the Kubernetes manifests.

10. **The Kubernetes runner (`SANDBOX_RUNNER_DRIVER=k8s`):** each command is
   one Job named `box-<run id>` in the runner's namespace, scheduled onto the
   engine's node. Before it takes a command, and again every 30 seconds, the
   runner checks the files volume's storage class, that no NetworkPolicy but
   the box one could select a box Pod and allow it traffic (judged on every
   label the Pod carries, the Job controller's included; a value the runner
   cannot know matches anything), that the admission policy admits a box Job
   and denies one that mounts a Secret, and that a probe box measures what the
   settings promise; `--doctor` prints the first failing reason. A command
   still waiting for a free slot 15 seconds after the runner accepted it is
   refused with `capacity` before any Job is made. Each answer except
   `cleanup-unconfirmed` means the Job and every Pod it had are gone; for
   `cleanup-unconfirmed` the doctor's `unconfirmed` counts the runs left and
   each sweep tries again. From the first sweep that finds the engine Ready on
   another node the runner takes no command (`runner-node-mismatch`); at the
   second in a row it stops every run in flight, then deletes its own Pod
   (`sandbox-runner-self-delete`) so it restarts beside the volume, and it
   stays closed if that delete hangs or fails. On `SIGTERM` it stops every run in flight
   and waits up to 20 seconds until none of its Jobs or Pods is live
   (`sandbox-runner-not-quiescent` when that wait runs out).
   With a browser image, each browser session is a Pod the runner reaches
   over one TCP connection; the runner checks the session policy and
   admission rule at every sweep and removes session Pods it no longer leases.
   With internet on, each online conversation gets one egress gate Job and
   each online box two NetworkPolicies of its own; the runner counts the
   gate's bytes against the same rolling allowance as on Docker, so a new
   gate for the same conversation starts from what the last one used. It
   removes the box, its policies and then the gate, and confirms each is
   gone. If any egress policy or admission rule is missing, the doctor says
   `Internet unavailable` and online requests answer `internet-not-available`;
   offline commands keep running.
   Settings:
   [Kubernetes driver settings](configuration.md#kubernetes-driver-settings-sandbox_runner_driverk8s).

### Offline browser (opt-in)

The offline browser lets an agent open an HTML or SVG file from its working
files and post a screenshot of it into the thread. It runs on the same sandbox
runner, in its own box per page, with no network, and that preview only looks.
Where the runner also supports sessions, the same setting lists tools that
click, type and choose in an offline copy of a folder
([Browser sessions on the runner](#browser-sessions-on-the-runner)). Neither
uploads files or opens web addresses
(ADR 0071 section 5).
An operator turns it on for the host, then per agent:

1. Build the browser image from the repository root,
   `docker build --file deploy/engine/browser.Dockerfile --tag agent-core-browser:<version> .`,
   and give the runner its digest as `SANDBOX_RUNNER_BROWSER_IMAGE` beside
   `SANDBOX_RUNNER_IMAGE` (the runner needs `SANDBOX_RUNNER_WORKSPACE_ROOT` for
   it, and never pulls it). At start the runner admits the image from the host
   and renders one probe page. A failure stops the whole start, commands
   too. An image the runner cannot admit, such as one missing from the host or
   one that carries the `agent-core.sandbox.owner`,
   `agent-core.sandbox.session-owner` or `agent-core.sandbox.egress-owner`
   label, logs `sandbox-runner-error` with
   `reason: "setting-invalid"` and `settings` naming `SANDBOX_RUNNER_IMAGE` or
   `SANDBOX_RUNNER_BROWSER_IMAGE`. A probe page that does not render logs
   `sandbox-runner-error` with `step: "browser-probe"` beside its reason. Take
   `SANDBOX_RUNNER_BROWSER_IMAGE` away to start without the browser. `--doctor` always reports `browser: true` or `false`, with
   `browserImageBuilt` (the image's build date) and `browserImageOld: true`
   once the image is more than 30 days old. Chromium's security fixes reach
   the box only through a rebuild, so rebuild and redeploy the image when it
   turns old. Taking the setting away and restarting the runner turns the
   browser off: the doctor reports `browser: false`, and within a minute the
   engine stops listing the tool. Turning it back on lists it again within a
   minute; the engine logs `workspace-browser-state` at each change.
2. Size it if needed: `SANDBOX_RUNNER_BROWSER_MEMORY_MB` (default `1024`),
   `SANDBOX_RUNNER_BROWSER_PIDS` (`512`), `SANDBOX_RUNNER_BROWSER_NOFILE`
   (`1024`) and `SANDBOX_RUNNER_BROWSER_TMP_MB` (`256`). CPUs, the `/tmp` inode
   cap and the file-size limit are the command box's own. A page has its own
   deadline, `SANDBOX_RUNNER_BROWSER_TIMEOUT_SECONDS` (default 20, at most
   `SANDBOX_RUNNER_TIMEOUT_SECONDS`); a page that runs past it gets the tool's
   timeout answer.
3. Set `agent.approvalPolicy.browser` to `"ask"` or `"allow"` (default
   `"off"`) for each agent that should have it, and reload. Both list the same
   screenshot tool with no card; `"ask"` decides that clicks, typing and
   choices in a browser session wait for a card
   ([settings](configuration.md#agent-files-and-per-agent-approval-policy)).
   The preview tool requires Files and `browser: true` from the runner's doctor.
   When the agent has a `computerRoomIds` list, the room
   is on it (with no list, every room, as for commands). Interactive browser
   sessions for an unzoned connector agent work alongside Files within all
   existing room, host ceiling, runner and site approvals. The per-answer
   data guard holds screenshots after private reads. Only connectors in a declared zone require
   `--sandbox` and `--memory` on that zone. If the runner loses the browser later, the tool answers
   that the browser is not available on this host. Agents page agents take it from
   the page's Browser tick instead, offered only with the top-level
   `pageBrowser: "allow"` ([Commands for Agents page agents](configuration.md#commands-for-agents-page-agents)).
   If the engine logs `workspace-browser-unreachable` (once, at the first doctor
   ask that fails), the runner is not answering: agents with Browser ticked keep
   answering, but without the browser tool, until the doctor answers again.
   Wherever the screenshot tool is listed, the agent also gets
   `workspace_withdraw_browser_approval`, which ends the asker's standing
   browser approvals in that room, which a person creates with a card's
   **Approve for this thread** or **Always in this room**.

A page is at most 10 MB, the screenshot is 1280 by 800 pixels, and its scripts
get five seconds of virtual time. Chromium's own sandbox needs user namespaces,
which Docker's default seccomp profile refuses, so the runner starts Chromium
with `--no-sandbox` and the box is the sandbox; seccomp and capabilities are
never weakened to allow it. The offline browser box uses the runner's isolation
level and checks its runtime from inside like any box.

Every host starts with website access off (`SANDBOX_INTERNET_MAX=none`).
Changing [`SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION`](configuration.md) does not
enable internet access on its own. Once an operator enables internet access on
Docker Compose and grants it to an agent with interactive browser sessions,
online sessions require gVisor (`runsc`) by default and refuse to open websites
(`online-isolation`) on hosts without `runsc` unless the operator explicitly
sets `SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION=container` (keeping
`--no-sandbox` inside a hardened container without gVisor). File previews
always stay offline.

With `browser: "ask"` or `"allow"`, the agent can run untrusted page code
in a box, the same exposure as `computer: "allow"`
([security](security.md#offline-browser-opt-in)). The runner stages each page
under `<workspace root>/_browser/` and removes it after the box ends; pages a
crash left behind go at the next start or reaper sweep, even after the
browser is turned off.

#### Browser sessions on the runner

A Docker runner with the browser on also answers three signed routes for a
browser session: one box per conversation (offline by default, or online over
HTTPS on Docker Compose when both host and agent opt in and online browser
isolation is ready) that stays open between actions
(ADR 0071 section 6.3).
The engine calls them through eight session tools (`browser_open`,
`browser_goto`, `browser_snapshot`, `browser_click`, `browser_type`,
`browser_select`, `browser_screenshot` and `browser_close`). An agent without
connectors gets them wherever it gets the preview, and only while this runner's signed doctor
reports both `browserSessions: true` and `browserDriver: true`. Connectors
in a declared zone also need `--sandbox` and `--memory` for sessions. Their
screenshots, like the preview's, post only from answers that have not read
connected-account data (ADR 0083). Actions with connectors ask every time
unless an offline action has a matching thread approval. A runner that
reports `browser: true` without them, such as an older runner, keeps the
one-page screenshot working and offers no sessions. `agent-core status` adds
each agent's browser state to its line, for example
`browser preview available, sessions sessions-unsupported`, and `/healthz`
carries the same as each agent's `browser`
([reasons](troubleshooting.md#the-browser-preview-or-sessions-are-unavailable)).

The browser image built from this repository carries the session driver and
the label `io.rocketchat.agent-core.browser-driver="1"`. This command prints
`1` for such an image and an empty line for one without the label:

```sh
docker image inspect --format '{{if .Config.Labels}}{{index .Config.Labels "io.rocketchat.agent-core.browser-driver"}}{{end}}' <image>
```

An image built before the driver has neither the label nor the driver. It is
preview-only: it still renders the one-page screenshot but cannot drive a
session, so rebuild it to get the driver. The runner reads the label when it
admits the image and reports it as `browserDriver`.

Four settings bound sessions, read only when `SANDBOX_RUNNER_BROWSER_IMAGE` is
set:
`SANDBOX_RUNNER_BROWSER_SESSIONS` (default `2`, `1` to `8`),
`SANDBOX_RUNNER_BROWSER_SESSIONS_PER_AGENT` (`1`, at most the first),
`SANDBOX_RUNNER_BROWSER_IDLE_SECONDS` (`300`, `30` to `900`) and
`SANDBOX_RUNNER_BROWSER_SESSION_SECONDS` (`900`, `60` to `3600`)
([settings](configuration.md#sandbox-runner-settings-sandbox_runner_)). `compose.sandbox.yml`
does not pass them, so a Compose runner uses the defaults. Commands and
one-page screenshots share the `SANDBOX_RUNNER_CONCURRENCY` slots. Sessions
have their own, and each session slot adds two connections to the runner's
cap. `SANDBOX_RUNNER_BROWSER_TIMEOUT_SECONDS` covers only the one-page
screenshot.

A session box carries `agent-core.sandbox.session-owner` with the runner's
owner value instead of the owner label, so the command reaper never lists it
and a separate session reaper removes it. A session box that exits before its
runtime check answers `isolation-unavailable` and stops the runner admitting
new boxes until a runtime probe passes, as a failed command check does. The
runner's doctor reports five more fields. `agent-core status doctor` asks the
runner's doctor but shows none of them.

- `browserSessions`: `true` when this Docker runner could list its session
  boxes, admits the browser image, has a workspace root and can attach to a
  box. It does not depend on `ready`, and it does not show that the image
  carries the session driver; `browserDriver` does.
- `browserDriver`: `true` when the admitted browser image carries
  `io.rocketchat.agent-core.browser-driver` set to exactly `"1"`, `false`
  otherwise, and left out when no browser image is admitted. The engine offers
  sessions only when this and `browserSessions` are both `true`.
- `liveSessions`: SHA-256 digests of this runner's open session ids, at most
  eight (the `SANDBOX_RUNNER_BROWSER_SESSIONS` ceiling), never a raw id. The
  engine asks the doctor every minute and forgets a session it holds once a
  successful answer no longer lists it, for example after the runner
  restarted. Only the signed `GET /v1/doctor` route reports it; `--doctor`
  leaves it out.
- `stoppedSessions`: session boxes under this owner that have stopped and are
  not removed yet, for example after a rollback to a runner without sessions.
  The next session-aware runner's sweep removes them. `0` means none; the
  field is left out when the runner cannot list its boxes.
- `sessionCleanupPending`: session boxes whose removal this runner could not
  confirm and will retry at its next sweep. Only the signed `GET /v1/doctor`
  route reports it; `--doctor` leaves it out.

Under Kubernetes the same fields come from session Pods instead of
containers, except `stoppedSessions`: a stopped session Pod is removed at the
next sweep. Without the session NetworkPolicy or admission rule the session
routes answer `sessions-unsupported`.

## Forgetting a thread

On the token engine (`service/token-agent/main.ts` and `service/memory.ts`),
`memorySweeper` runs at startup and every hour to delete each agent's idle
memory threads (`token-<agentId>-rc-...`) older than that agent's effective
memory retention (`min(memoryRetentionDays, AGENT_CORE_MEMORY_RETENTION_DAYS)`,
defaulting to `AGENT_CORE_MEMORY_RETENTION_DAYS`, 30 days by default), together
with their messages, workflow snapshots, run ownership, memory fences, and
thread state. Setting an agent's `memory.retentionDays` (or registry
`memoryRetentionDays`) to `0` turns conversation memory off for that agent:
turns omit Mastra `Memory` and write zero rows to the memory tables, approval
cards still suspend and resume through Mastra's workflow snapshot storage, and
any prior idle, unprotected threads for that agent (as well as expired or
interrupted `0`-day run snapshots and leftover run-owner and memory-fence rows)
are deleted on the next hourly sweep (up to an hour). Threads with an answer
currently in flight (`turns`) or waiting on a
pending approval card (`protectedThreads`) are always skipped, and Mastra's
built-in retention backstop prunes unreachable rows at twice the host ceiling
`AGENT_CORE_MEMORY_RETENTION_DAYS`. Messages already posted in Rocket.Chat stay
in the room, cleanup makes no promise about database backups, and there is no
shipped operator CLI command to trigger an immediate forget on the token engine.

## Skills

A [skill](glossary.md#skill) is a written procedure the bot follows for a
kind of task. The engine image holds no skills. Each deployment gives the
engine a skills source: a folder of `skills/<name>/SKILL.md`, mounted at
`AGENT_CORE_SKILLS_DIR` (`/var/lib/agent-core/skills` in the image) and read
at start. An empty or missing folder supplies no source skills. A
`pin.json` in the folder names the repository and commit it came from;
without one, the engine versions the folder by a digest of its files.

To fill a skills folder from a Git repository using your pin file:

```bash
npm ci --ignore-scripts
node tools/cli/main.ts skills fetch <folder> [git source] --pin <pin.json>
```

On a Compose host, fill the engine's mounted folder as in
[Moving the skills version on a Compose host](#moving-the-skills-version-on-a-compose-host),
so that `skills update` can move it later.

The engine refuses to start if a team folder still pins its own
`skills.json` and the source differs from it.

### Adding a skill package

A workspace administrator can add a procedure without changing the deployment's
skills commit. Review every file first. The procedure becomes instructions for
the agents you assign it to. It grants no tools, credentials or extra budget.

An operator must first enable the [admin API](#agents-through-the-admin-api) and give
the engine persistent storage. By default it uses `_skills` under
`TOKEN_AGENT_WORKSPACE_ROOT`. To keep packages elsewhere or run without agent
files, set `TOKEN_AGENT_SKILLS_ADDED_DIR` to an existing, dedicated absolute
directory owned by the engine user and writable only by that user. Keep it separate
from the skills source, tokens, secrets and agent folders. Back it up with
the admin database. Without either location, listing still works and adding
returns `skills-add-disabled`. File-only deployments keep their existing source.

Use a remote target with `read:ops` for listing and `write:workspace` for changes.
Create a folder called `index-guide` and put this in `index-guide/SKILL.md`.
Use regular files and subfolders. Each name can have up to 128 characters.
Start with an ASCII letter or digit. The remaining characters may also include
dots, underscores and hyphens. Spaces are invalid. Leave out hidden entries such
as `.DS_Store`, `.git` and `.env`. The uploader refuses the whole folder if it
finds one and keeps its name private.

```markdown
---
name: index-guide
description: Find a topic in a document index.
metadata:
  needs: docs
---

Look up the topic in the index and cite the matching section.
```

```bash
agent-core skills add ./index-guide --target lab
agent-core skills add ./index-guide --target lab --apply
agent-core skills list --target lab
```

The first command sends the zip for validation. Review the SHA-256 digest and
each agent's readiness before confirming the second command. Neither assigns
the skill. A greyed skill stays unavailable until its needs are met. With
`--json`, `skills list` keeps per-agent records in `rows` and installed skill
packages in `added`.

To assign or unassign an added skill on an admin agent from the CLI, use
`agent-core agents set`. Preview first, review the skill name, SHA-256 digest
and kept assignments, then repeat with `--apply` to confirm:

```bash
# Assign while keeping unrelated added skills (append @<64-hex-sha256> to pin an exact digest)
agent-core agents set helper --target lab --add-skill index-guide
agent-core agents set helper --target lab --add-skill index-guide --apply

# Unassign one skill while keeping unrelated added skills
agent-core agents set helper --target lab --remove-skill index-guide
agent-core agents set helper --target lab --remove-skill index-guide --apply

# Explicitly replace all added skills on an agent, or pass "" to clear them
agent-core agents set helper --target lab --added-skills index-guide
agent-core agents set helper --target lab --added-skills "" --apply
```

The CLI looks up each added skill's current `name` and `sha256` from the engine
and refuses missing, disabled or stale `@<sha256>` entries before writing.
`--add-skill` and `--remove-skill` preserve unrelated package assignments;
`--added-skills` replaces them all.

API clients can also take the `name` and full `sha256` from the `added` list in
`GET /v1/admin/skills` and send the following field in an admin agent create
or `PATCH /v1/admin/agents/<id>` with the agent's current `If-Match` revision.
Replace the placeholder with the digest. The array replaces all that agent's
package assignments. An empty array clears them. Source selections stay in
`profile.skills`. File and Agents page records use the deployment's source.

```json
{ "addedSkills": [{ "name": "index-guide", "sha256": "<64 lowercase hex digits>" }] }
```

Use `agent-core skills remove index-guide --target lab` to see which agents
will lose it. Repeat with `--apply` to remove it and their assignments together.
To change a package, remove it, add the new version and assign it again.
An existing source name is reserved. If a source update later takes that name,
the report marks the package `shadowed-by-source`. Its explicit pins still
select the added version. Remove source skills through the source.

API clients post the zip as the body of `POST /v1/admin/skills`. Use one top
folder matching the skill name, regular files only, no directory entries and no
hidden entries. Each name inside the top folder must match
`[A-Za-z0-9][A-Za-z0-9._-]{0,127}` from start to finish.
Limits are 2 MiB compressed, 8 MiB expanded, 256 files, 2 MiB per file, 256 KiB
for `SKILL.md` and eight path components including the top folder. Permanent
package refusals (`skill-archive-refused`, `skill-invalid`, `skill-holds-secret`
and `skill-needs-invalid`) return `400` and record a refused audit row. Temporary
worker or storage failures return retryable `503` (`skill-check-unavailable` when
the unpack worker is busy, timed out or unavailable, without a bad-package audit
row, or `skill-storage-unavailable` when package storage cannot be written). For
`DELETE /v1/admin/skills/<name>`, use the package's own revision in
`If-Match: "rev-<number>"`. Both calls accept `?dryRun=true` for preview.
A stale revision returns `409 revision-conflict`, and a held affected agent
returns `409 admin-change-held` without changing the skill or any agent. Read
the list again before retrying. A running answer can finish with its original
files. The hourly cleanup removes unreferenced versions older than an hour.

### What each skill needs

A skill says what it needs in its `SKILL.md` metadata, as comma-separated
capability ids: `needs` (it cannot work without them) and
`needs-better-with` (it works, but less well). A source whose skills do not
state them yet carries a sidecar, `skills-needs.json`, at its root; a
skill's own metadata wins over the sidecar. The ids are defined once, in
`service/skill-state.ts`:

| Id | Equipped when |
| --- | --- |
| `docs` | the agent has docs search and the docs page reader |
| `web-search` | the agent has web search |
| `github` | the agent has the public GitHub file reader |
| `github-token` | the agent has GitHub code search, compare and folder listing |
| `jira` | the agent has Jira search and issue read |
| `files` | the agent keeps working files |
| `commands` | the agent runs commands and the command runner answers |
| `browser` | interactive browser sessions are available for this agent and room (Browser and Files on, any declared connector zone permits `--sandbox` and `--memory`, room allowed, and a runner with interactive browser sessions) |
| `browser-preview` | offline browser previews are available for this agent and room (Browser and Files on, any declared connector zone permits `--memory`, room allowed, and a runner with the browser image; screenshots are held once an answer reads connected-account data) |
| `internet` | for command skills, the agent's commands may reach the internet. For skills that also need `browser` or `browser-preview`, command internet alone does not equip an online browser, which also requires active interactive browser sessions and ready online browser isolation on a Docker runner |
| `connector:<kind>` | the agent has a tool of a connector named `<kind>`, or one whose `satisfies` lists it ([Connectors](connectors.md#satisfies)) |
| `connector-actions` | connector actions are on for this engine |
| `checkout`, `gh-cli` | nothing equips these yet |

Each skill then has one state, the same across the Agents page (report contract
`1.9.0`), the admin API, `agent-core skills list`, and the agent's "about me":

- `ready`: every `needs` id is equipped.
- `ready-partial`: ready, but a `needs-better-with` id is missing; the agent
  still runs the skill, and the note says what would help and who turns it on.
- `greyed`: a `needs` id is missing, unavailable right now (for example, an
  unanswered command or browser runner, a room outside `computerRoomIds`, or a
  turned-off `pageComputer` or `pageBrowser` ceiling), or unknown to this
  engine. The reason names what is missing and who can help: an administrator
  for the agent, or an operator for the engine or runner.
- `needs-not-stated`: the skill states nothing, and is offered as it is.
  With `AGENT_CORE_SKILLS_REQUIRE_STATED_NEEDS=true` it is greyed instead.

An unknown `needs-better-with` id is ignored, with a note. Only a person
with authority turns on a capability; a skill's text never does.

#### When a skill's capability is missing or returns

A missing required or optional capability never refuses an agent. Saving an
agent (on the Agents page, through the admin API, or from the CLI), starting
the engine, running preflight self-checks, reloading, publishing an admin
change, and re-judging page agents all succeed. The skill stays selected
(including across unrelated edits), no tool or policy is turned on
automatically, and the agent keeps answering other questions without that
skill's instructions (the model cannot list or read a greyed skill). Other
agents on the same engine are unaffected.

How to see what remains available and who can help:

- **In chat (`about_me`):** ask the agent what it can do. `about_me` lists the
  active `skills` and every selected skill's `skillStates` entry, naming what
  is missing and whether an administrator or an operator can turn it on or
  check the runner. When any pinned skill is `greyed`, the engine adds one
  short bounded note to the agent's instructions (up to 3 skill ids with plain
  capability labels, plus `and <n> more`, never raw reasons, connector names,
  descriptions, or stale ids) so the agent can briefly say it cannot do that
  part right now and still help with the rest. Unrelated questions get normal
  answers with no extra alerts.
- **Agents page (`1.6.0` or later):** a live agent with unavailable skills
  stays `available`, reports `toolHealth: "degraded"`, and carries plain-text
  advice (`The skill <skill> is unavailable. <reason> The agent answers
  everything else.`).
- **Admin API and CLI:** `POST` and `PATCH /v1/admin/agents` return each
  skill's verdict in `skills`, and `GET /v1/admin/skills` (or
  `agent-core skills list --target <name>`) lists every agent's verdicts and
  `selected` state.
- **Health and logs:** `/healthz` reports each agent's optional
  `skillsUnavailable` count (zero skill names) and marks `tools` and top-level
  `status` as `"degraded"` while keeping HTTP `200`. The engine logs
  `skill-unavailable` and `skill-available` (`agentId` and `skill` only) once
  on overall status changes, never for a per-room `computerRoomIds`
  restriction.

What still refuses an agent:

- **Skill content defects (`skill-refused`):** a skill no tool change can fix
  still refuses a save (`409 skill-refused` on the admin API, refused seat on
  the Agents page): more than 128 declared needs (`needs-over-limit`), a file
  larger than 2 MiB (`file-over-limit`), or unstated needs while
  `AGENT_CORE_SKILLS_REQUIRE_STATED_NEEDS=true`. The refusal names the defect
  and tells the administrator to ask the skill's author to fix it or untick it.
- **Pin and source integrity:** an agent saved on the current skills commit
  that names a skill absent from that commit is refused (`skill-not-pinned`),
  and startup pin or sidecar integrity failures still stop startup.
- **Explicit tool or policy violations:** selecting a tool or policy the host
  does not allow still refuses as before, such as Files without workspace
  storage (`workspace-files-disabled`), Commands or Browser past the configured
  `pageComputer` or `pageBrowser` ceiling or without a runner
  (`workspace-commands-disabled`, `workspace-commands-over-ceiling`,
  `workspace-browser-disabled`), unapproved connector tools, connector zone
  conflicts, or unsupported internet ceilings.

What happens on recovery:

The save check, the Agents page, `GET /v1/admin/skills`, and the running agent
share one reach judgement: what the agent allows, capped by what the engine
has (a command runner, agent files, its internet ceiling, its connectors, and
the configured `pageComputer` and `pageBrowser` ceilings). On each answer, the
running agent also checks live runner reachability, the runner's browser
doctor state, withheld connector tools, its connector zone's live files limit,
and the current room against `computerRoomIds`. An unreachable runner never
makes a command or browser skill `ready`. When the missing capability, runner,
or browser image returns, or an administrator or operator turns the setting
on, the next answer makes the skill `ready` automatically with no edit to the
agent, and the engine logs `skill-available`. In a room outside
`computerRoomIds`, command and browser skills are unavailable for that room
only and stay `ready` in allowed rooms.

The engine reads only the skills folder's own `pin.json` and
`skills-needs.json`: each must be a regular file, not a link, of at most
256 KiB. `skills fetch` checks the sidecar before it copies it, and writes it
within the same cap, so a wrong sidecar fails the build, not the engine's
start. Summaries and reasons reach people as plain text: no links, markdown,
HTML or mentions, at most 300 and 600 characters.

Every need a skill names is judged. A skill naming more than 128 needs, or
holding a file larger than 2 MiB, is greyed for every agent with a fixed
reason, and the engine starts without it. The engine never reads the
oversized file; it reads and hashes the skill's other files up to 2 MiB to
version the folder, and never loads the skill.

The skills are read once, at start. A new skills version reaches a running
engine only through a restart. On Compose, `agent-core skills update` moves
the folder and restarts the engine; on image-based deployments, a new skills
content image does it.

### When the skills version moves

An agent keeps the skills commit it was saved on. When the engine's commit
moves, an agent saved on the old one keeps running with every skill it named
that the new commit still has. A skill the new commit removed is dropped from
that agent until it is saved again: its "about me" lists the skill as
unavailable, and the Agents page (report contract `1.6.0` or later) shows the
agent as degraded with advice that names the skill. An agent saved on the
engine's current commit that names a skill the commit lacks is still refused
(`skill-not-pinned`). The save refusal for skill content defects
(`skill-refused`) applies only to an agent saved on the current commit, so a
version move never stops an agent.

The engine reads the folder at start only. To move it on a Compose host,
use [`skills update`](#moving-the-skills-version-on-a-compose-host); it
restarts the engine for you.

### Moving the skills version on a Compose host

This is a host operator's job, done in a shell on the Docker host. You need
Docker on that host, ordinary Git access to the skills repository, and a CLI
target on the engine's admin listener. A Rocket.Chat admin acting alone
cannot move the version: nothing in Rocket.Chat changes the folder the
engine reads.

Run every command below as the user that owns the folder above `skills`:
root when `$ENGINE_ROOT` belongs to root, as
[sandboxed commands](#sandboxed-commands-opt-in) need, or uid `1000` when it
belongs to `1000:1000`. That user's own CLI target, token file and Git
credentials are the ones used. For that user, run `agent-core` with the
[installed launcher or a trusted checkout](#before-you-start). From another
directory, use the full path to `agent-core.js` or `tools/cli/main.ts` with Node.

#### 1. Fill the mounted folder

Compose mounts `$ENGINE_ROOT/skills` read-only as the engine's skills
source. Keep that folder for fetched content only: `skills update` refuses
a folder that holds anything besides `pin.json`, `skills` and
`skills-needs.json`. The folder must be named `skills`, and its path must
not pass through a symlink.

From a checkout, after `npm ci --ignore-scripts`:

```bash
(umask 077; node tools/cli/main.ts skills fetch "$ENGINE_ROOT/skills" [git source] --pin <pin.json>)
```

The `umask 077` keeps the copy private to you from the first file, so
other users on the host cannot read a private repository's skills before
the next step narrows them.

It worked when the answer reads `Copied <n> skills at <commit> to
<folder>`. The folder now holds the skills, `pin.json` with the repository
and commit, and the `skills-needs.json` sidecar from beside the pin file.

Give the folder to the engine's user, readable by it alone, then restart
the engine from `deploy/engine/`:

```bash
sudo chown -R 1000:1000 "$ENGINE_ROOT/skills"
sudo find "$ENGINE_ROOT/skills" -type d -exec chmod 700 {} +
sudo find "$ENGINE_ROOT/skills" -type f -exec chmod 600 {} +
docker compose restart engine
```

#### 2. Point the CLI at the admin listener

In [Deploy steps](deploying.md#deploy-steps), step 5, follow sub-steps 1
and 2 to set up the admin listener. Only follow sub-step 3 if you also
want to create your first agent with a host token file. Run the Compose
command in sub-step 4 to start the listener.

On the Docker host, add a [remote target](#the-remote-driver-the-engines-admin-api)
at the local address published by `compose.admin.yml`. This connection
does not use the TLS proxy from sub-step 5.

```bash
agent-core self targets add compose --team <team> --driver remote \
  --admin http://127.0.0.1:8091 --token-file <home>/.config/agent-core/compose.token --apply
```

The token needs only `read:ops`. Mint one for this job with
`POST /v1/admin/tokens` rather than copying the engine's root token into
your home folder; use the root token only if you cannot mint one.
The token file must belong to the user who runs the command, with no
access for group or others (mode `0600` or `0400`). The CLI refuses
anything else. `skills update` checks that the target's address
is a port the local engine publishes on `127.0.0.1`, so it never picks a
folder from a remote reply.

If the listener is missing or refuses the connection, `skills update`
answers with this setup step instead of a bare connection error.

```text
ERROR     No answer from the engine's admin API: unreachable
Next      Follow docs/deploying.md step 5 for compose.admin.yml (hybrid mode, TOKEN_AGENT_ADMIN_HOST=0.0.0.0 with TOKEN_AGENT_ADMIN_PUBLIC_BIND=true, host port 127.0.0.1:8091 only). On the Docker host use a remote target at http://127.0.0.1:8091
```

#### 3. See what each agent has

```bash
agent-core skills list --target compose
```

The first line reads `<target> · skills <commit> · <n> skills for <m>
agents`, with `none` when the folder is empty. Then one line per agent and
skill:

```text
<agent> · <skill> · <state> · selected · <reason>
```

- The state is `ready`, `ready-partial`, `greyed` or `needs-not-stated`, as
  in [What each skill needs](#what-each-skill-needs). The reason appears
  only when the engine gives one.
- `selected` means the agent has chosen the skill: from its saved list, or
  from the pin's ticked `skills` when it has none saved. Chosen is not the
  same as in use: a `greyed` skill stays selected but unused until what it
  needs is set up.
  `unticked` means offered but not chosen.
- `<agent> · <skill> · gone` means the agent saved a skill this version no
  longer has. It runs without it until it is saved again.
- `<agent>: no skills` means the agent has none at this version.

#### 4. Plan the move

Run this from `deploy/engine/`, the Compose project folder. The version is a
full 40-character Git commit:

```bash
agent-core skills update <commit> [git source] --target compose
```

The plan fetches that commit into a scratch folder and checks the engine can
load it. It changes nothing. It prints `move skills from <old> to <new>`,
then:

- one line per agent that selects a skill in either version:
  `<agent> · selected: <skills> · loses: <skills>`. A skill the new commit
  no longer has is listed under `loses`;
- which `skills-needs.json` it uses;
- `Apply restarts the Compose engine. Answers in flight are cut off.`

By default the update starts with the mounted pin's `skills` and
`available` lists and keeps the mounted `skills-needs.json`. Moving to a
new commit alone will not add a new skill. To include it, list it in a
new pin. Put the matching `skills-needs.json` beside the pin if needed,
then pass the pin with `--compose --pin`.

```bash
agent-core skills update <commit> [git source] --compose --pin <file> --target compose
```

The new pin must name the same repository as the mounted `pin.json`.

The plan refuses when the engine is unhealthy, when the mounted `pin.json`
is not the commit the engine reports, when the image pins its own skills,
or when you run it outside the Compose project.

For image-based deployments, `--pin <file>` without `--compose` gives a plan
only. The answer starts `Image deployment plan only:` and its next step is
`Release the new skills content image through your image deployment pipeline`.
`--apply` there is refused.

#### 5. Apply

Run the same command with `--apply`. The CLI prints the plan and asks
before it changes anything; `--yes` answers that question in a script.

Apply then:

1. fetches the commit again into `$ENGINE_ROOT/.skills-update/source` and
   stops if the engine, the mounted folder or the source changed since the
   plan;
2. gives the new tree the mounted folder's owner, group and mode
   on directories and clears execute bits on files;
3. moves the old folder to `$ENGINE_ROOT/.skills-update/previous` and the
   new one into its place;
4. restarts the engine container and waits up to 60 seconds for it to
   report healthy at the new commit;
5. deletes the previous folder and the lock.

The restart cuts off answers in flight. Anyone asking at that moment has to
ask again, so pick a quiet time. It worked when the answer reads
`Engine healthy with skills <commit>`.

#### 6. Check every agent

A matching version and a healthy engine do not prove every agent came back
with its skills. Run `agent-core skills list --target compose` and read each
agent's lines: the skills it should use show `selected` and `ready`. Follow
up any `greyed` or `gone` line.

### Why update restarts the engine

Mastra, the library the engine uses, can refresh a workspace's skills
without a restart. That does not work here. The update swaps in a new
folder, and the container's bind mount keeps pointing at the old one until
the container restarts, so a refresh would read the old skills again. The
update restarts the engine instead, and the engine reads the new folder at
start.

### If an update stops or fails

The lock is the folder `.skills-update` beside the mounted folder, at
`$ENGINE_ROOT/.skills-update`. It exists while an update runs, and holds the
staged tree and, during the swap, the previous folder.

| Answer | What it means | What to do |
| --- | --- | --- |
| `Check the update lock at <lock>` | Interrupted: the lock is already there. Another update is running, or one stopped part way, for example when its shell closed | Check no update is running. If `previous` is in the lock, it is the folder the engine used before. Then move the stale lock aside |
| `Cannot write beside the mounted skills folder` | You cannot write beside the mounted folder | Run as the user that owns `$ENGINE_ROOT` |
| `The folder above skills, or a folder above it, belongs to another user or others can write to it` | Another account could change these folders while the update runs, which could change files outside the skills folder. Nothing moved and no lock was made | Run as the user that owns the folder above skills. Remove group and other write access from it and every folder above it; for a root run, make the folder above skills `0700` |
| `Cannot preserve the skills folder owner, group and permissions` | The new tree cannot keep the folder's owner and mode, for example when a user other than root would have to change the owner. Nothing moved, the engine did not restart, and the old folder is untouched | Run as the user that owns the folder above skills, with a umask that keeps the folder's mode (for example umask 022), or narrow the mounted folder first. |
| `The engine or source changed. Review a fresh plan` | Something moved between the plan and apply | Run the plan again |
| `Swap failed. The previous skills are in place and the engine was not restarted` | The new folder did not go into place | Check access to `$ENGINE_ROOT`, then plan again |
| `Update failed. The previous skills were restored and verified` | The engine did not come up healthy at the new commit, so the update put the old folder back and restarted it | Check `docker compose logs engine` before trying again |
| `Previous skills remain at <lock>/previous` | The update could not restore the old folder | Follow its Next line: move `previous` back to `$ENGINE_ROOT/skills`, then `docker restart <container>` |
| `Previous skills are back at <folder> but engine health is unconfirmed` | The old folder is in place, but the engine did not confirm health | `docker compose logs engine` |
| `Engine healthy with skills <commit>`, with a Next line about a leftover lock | The update worked, but cleanup did not finish | Check no update is running, then move the lock aside |

After any recovery, run `agent-core skills list --target compose` and check
each agent.

## Turning on Jira

The Jira tools read Jira Cloud's REST API v3 with an API token by basic
auth: the account's email and the token. Every request is a GET, and
reading an issue leaves the account's recently viewed list as it was.

Basic auth works on the site and on Atlassian's gateway,
`api.atlassian.com/ex/jira/<cloud id>`
([Atlassian: basic auth for REST APIs](https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/)).
A service account's token works only through the gateway
([Atlassian: API tokens for service accounts](https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/)),
so it needs the site's cloud id as well.

To turn Jira on for an agent:

1. Create the token for a service account that can browse the projects the
   team needs, with the scopes `read:jira-work` (search, issues and
   comments) and `read:jira-user` (the health check's `/myself`).
2. Put `AGENT_CORE_JIRA_URL` (for example `https://your-company.atlassian.net`),
   `AGENT_CORE_JIRA_EMAIL`, `AGENT_CORE_JIRA_API_TOKEN`, and (for a
   scoped or service account token) `AGENT_CORE_JIRA_CLOUD_ID` in the
   engine environment (`engine.env`), and include `"jira"` in the agent's
   `credentialGroups` in `TOKEN_AGENT_REGISTRY` (for agents made on the Agents
   page, in the top-level `pageCredentialGroups`; see
   [Credential groups for Agents page agents](configuration.md#credential-groups-for-agents-page-agents)).
   `https://<site>.atlassian.net/_edge/tenant_info` returns the cloud id.
3. Enable `"jira_search"` and `"jira_read_issue"` for the agent and
   restart or reload the engine.

Jira results have a 32 KB per-result and 20-item per-list limit, have
their email addresses hidden, and link only to the Jira site.

## Model usage

On the token engine (`service/token-agent/accounting.ts`,
`service/token-agent/main.ts`), model usage and daily spend are written to
Postgres in `<schema>` (`TOKEN_AGENT_SCHEMA`, `agent_memory` by default):

- **`<schema>.token_agent_usage`**: daily rows keyed by
  `(agent_id, day, model, purpose)` (UTC `day`) holding `input_tokens`,
  `cached_input_tokens`, `output_tokens`, `calls`, and `unreported_calls`.
- **`<schema>.token_agent_usage_totals`**: cumulative totals keyed by
  `(agent_id, model, purpose)` holding the same columns, updated atomically
  with each daily row.
- **`<schema>.token_agent_spend`**: daily spend and active holds keyed by
  `(agent_id, day)` (UTC `day`), holding `spent_nano` and `reserved_nano`:
  - Per-agent rows (`<agentId>`) and one host-wide row (`_host`) track whole
    nano-USD spend and holds.
  - A `priced` route adds `_route:<routeId>` for whole nano-USD spend and holds
    under its route daily cap (`dailyCapUsd` / `dailyCapNanoUsd` in a routes
    document, or `AGENT_CORE_MODEL_DAILY_CAP_USD`, when set). Before an
    answer's first model call, a worst-case hold is reserved atomically across
    the agent row, `_host`, and `_route:<routeId>`; each call charges its
    priced cost (from the routes document's `prices`, or
    `AGENT_CORE_MODEL_*_PRICE_PER_MILLION` and `AGENT_CORE_USAGE_CURRENCY=USD`;
    see [Model usage and budget estimates](configuration.md#model-usage-and-budget-estimates)),
    and the hold is released once usage writes flush. A priced call that
    returns with no usage report, or reports `0` input tokens, has an unknown
    cost: each such call is charged one turn's hold (`turnReserveNanoUsd`, as
    set when its answer started, whatever a reload sets meanwhile) on the
    agent row, `_host`, and `_route:<routeId>` as an estimate, so the caps
    still fill and stop further answers. The estimate is not the real cost,
    which can be higher, so real spend on a route that reports no usage can
    pass its cap.
  - An `unmetered` route adds `_route_calls:<routeId>`, counting whole integer
    model calls in `spent_nano` and `reserved_nano` under its `dailyCallCap`
    (or `AGENT_CORE_MODEL_DAILY_CALL_CAP`) with no schema change. Turn
    admission checks in one locked transaction that at least one call remains;
    then `gatedModel` (`service/model-route.ts`) reserves 1 call on
    `_route_calls:<routeId>` before every individual provider request (every
    step and retry) and counts it as spent when the request ends. Exhausting
    the call cap before a turn or mid-turn returns the team's daily-limit reply
    (`lines.spendLimit`). `unmetered` and `local` routes charge `0` nano-USD
    to the agent and `_host` rows, and a `local` route holds nothing.
  - If a usage or spend write fails, the hold stays counted as spent; on
    startup, any open `reserved_nano` left on any row (including
    `_route:<routeId>` and `_route_calls:<routeId>`) by a stopped process is
    folded into `spent_nano`, and spend rows older than 62 UTC days are
    deleted.

### Reading token-engine usage and CLI limitations

Inside the engine container, `agent-core usage` (with optional `--json`) runs
in token mode whenever `TOKEN_AGENT_REGISTRY`, `TOKEN_AGENT_PAGE_URL`, or
`TOKEN_AGENT_RECORD` is set (`tools/cli/drivers/image.ts`):

- **Primary path (`POST /v1/usage`):** the CLI calls `POST <service>/v1/usage`
  first (6-second timeout, `redirect: "manual"`) with a single-use JSON body
  `{"kind":"usage","nonce":"<uuid>"}` signed with `TOKEN_AGENT_RELAY_SECRET_FILE`
  (falling back to `AGENT_CORE_ROCKETCHAT_APP_SECRET` only when
  `TOKEN_AGENT_RELAY_SECRET_FILE` is unset or empty). The engine waits up to 2
  seconds across every built agent's usage recorder (`settleAll`) so queued
  count writes flush first, then reads `<TOKEN_AGENT_SCHEMA>.token_agent_usage`
  and `<TOKEN_AGENT_SCHEMA>.token_agent_usage_totals` using the live route
  catalogue's prices and classes (`consistency: { source: "service", settled,
  failedWrites }`). The CLI validates the entire returned `UsageReport` with
  `checkedUsageReport` (`service/usage.ts`), including strict string validation
  that `budget.state` (when present) is one of `"below"`, `"warning"`,
  `"exhausted"`, or `"unknown"` (never a non-string value that stringifies to
  one).
- **`OK` vs `ATTENTION` vs `BLOCKED`:**
  - **`OK` (exit `0`):** returned from `POST /v1/usage` when `settled` is
    `true`, `failedWrites` is `0`, `unreportedCalls` is `"0"`, any configured
    monthly budget is `"below"`, and every model used this month has either a
    configured price or a declared zero-cost class (`unmetered` or `local`).
  - **`ATTENTION` (exit `1`):** returned when writes did not settle within 2
    seconds (`settled: false`), `failedWrites > 0`, `unreportedCalls !== "0"`,
    a monthly budget warning or breach is active, an unpriced model appears in
    the month's usage, or the CLI fell back to direct Postgres because the
    engine was unreachable.
  - **`BLOCKED` (exit `2`, no Postgres fallback):** returned in any of these
    cases:
    - `TOKEN_AGENT_RELAY_SECRET_FILE` cannot be read (`"The relay secret file
      could not be read"`).
    - The running service answers with any non-`200` status, including other
      `2xx` statuses such as `206`, HTTP `3xx` redirects (`redirect: "manual"`
      returns redirects as responses rather than following them or treating
      them as unreachable), and `401`, `405`, `413`, or `503` (`"The running
      service refused the usage read"`).
    - The 6-second request timeout or abort fires (`TimeoutError` or
      `AbortError`: `"The running service's usage read did not finish"`).
    - Fetch fails with a TLS, protocol, or other non-unreachable error whose
      code and `cause` chain do not match an unreachable connection code
      (`"The running service's usage read failed before it answered"`).
    - The response JSON cannot be parsed or fails full `checkedUsageReport`
      validation of periods, `runningTotals`, whole-number token strings,
      finite non-negative amounts and exact decimals, currency, budget (including
      exact string `budget.state`), and service `consistency` (`"The running
      service's usage read was invalid"`).
- **Direct Postgres fallback (strict unreachable connection errors only):**
  only when `fetch` to `POST /v1/usage` fails with one of the enumerated
  unreachable connection codes (on the error or its `cause` chain up to depth
  4: `ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`, `ECONNRESET`, `EHOSTUNREACH`,
  `ENETUNREACH`, `EHOSTDOWN`, `ENETDOWN`, `EPIPE`, `ETIMEDOUT`, or
  `UND_ERR_CONNECT_TIMEOUT`) does `agent-core usage` query
  `<TOKEN_AGENT_SCHEMA>.token_agent_usage*` directly from Postgres, reading
  route prices and classes from `TOKEN_AGENT_MODEL_ROUTES_FILE` /
  `TOKEN_AGENT_MODEL_ROUTES` (without reading any model key files) or
  single-route settings. That fallback sets
  `consistency: { source: "database", settled: false }`, notes that the service
  is unreachable and pending writes may trail, and exits `ATTENTION` (code `1`).
- **Zero-cost `unmetered` and `local` routes:** `service/usage.ts` reports
  `unmetered` and `local` routes as a known `0` cost (`estimated 0 USD`, or the
  configured `AGENT_CORE_USAGE_CURRENCY` on a single route) without flagging
  them as unpriced. Older routes in the same history that have neither
  configured prices nor a declared zero-cost class remain visibly unpriced
  (never silently reported as zero) and leave the period estimate unavailable.
- **Direct Postgres queries for spend caps and per-agent rows:** `agent-core
  usage` aggregates across all agents per model and purpose and does not read
  `<schema>.token_agent_spend`. To inspect per-agent usage or daily spend/call
  cap rows (`_host`, `_route:<routeId>`, `_route_calls:<routeId>`), query
  Postgres directly (for example via
  `docker compose -f compose.yml exec postgres psql -U agent_core -d agent_core`).
- **No detailed usage view in chat:** `/agent <alias> status` (Agent Core relay
  `0.1.6+`, ADR 0076) shows
  owners and workspace administrators only the tightest daily budget percentage
  band (`ok`, `warning`, `critical`, or `exhausted`, with no raw USD or token
  totals), and the token engine does not serve `/operator/usage`.

### What is counted

The count uses what the engine saw, on every configured provider route. Input
tokens exclude the cached input listed separately, so cached tokens are never
priced twice. A call that throws before returning a stream, a failed probe
fetch, or an error response with no usage is not counted. A returned call with
no reported usage, or `0` input tokens, increments `unreported_calls`; on a
priced route each such call is charged one turn's hold (`turnReserveNanoUsd`)
as an estimate of its unknown cost ([Model usage](#model-usage)), so the day's
caps still fill while token totals and usage estimates are lower bounds. The provider's bill is
the truth: credits, extra provider fees, and charges without reported tokens are
outside these rows. No prompts, answers, or customer records enter the usage or
spend tables.

Restoring the database with `tools/deploy/pg-restore.ts` carries forward
`token_agent_spend` rows for `day >= (now() AT TIME ZONE 'UTC')::date - 1`
(`EXCLUDED.spent_nano` carries `safety.spent + safety.reserved` with
`reserved_nano = 0`) so daily host budgets cannot reset across a restore
(ADR 0077);
historical `token_agent_usage` rows after the backup time are still restored to
the backup snapshot. Restarts and releases do not
reset cumulative totals. Writing the count is best effort via a bounded
in-memory queue (up to 1,024 pending writes in `service/usage.ts`), and either
failure path logs `usage-write-failed` (alert on any such line):

- **Store write rejection:** when an attempted usage or spend store write
  rejects inside `chargingUsage` (`service/token-agent/accounting.ts`),
  `chargingUsage.failures()` increments and `usageRecorder` logs
  `usage-write-failed`. On budgeted hosts, `service/token-agent/host.ts` sees
  the incremented failure count after flushing usage and keeps the active spend
  hold as spent (`hold.keep()`, failing closed).
- **Full in-memory queue:** when 1,024 writes are already pending,
  `usageRecorder.record()` (`service/usage.ts`) logs `usage-write-failed` and
  drops the call before invoking `chargingUsage`. That dropped call is missing
  from both saved usage counts and day spend totals and does **not** increment
  `chargingUsage.failures()`; if the other writes for that answer succeed, the
  active spend hold is released rather than marked spent.

On graceful shutdown, `service/token-agent/main.ts` flushes pending
usage writes before releasing the ownership lock; a crash or `SIGKILL` can lose
writes still pending. Note that while `AGENT_CORE_USAGE_RETENTION_DAYS` (at
least 31 days) is validated and passed to `postgresTokenUsage`,
`service/token-agent/main.ts` does not yet schedule an automatic daily usage
sweep timer.

## Agent lessons

Each agent can learn short one-line operational lessons from explicit durable-preference chat corrections or workspace administrators (ADR 0084). Lessons are stored in `agent_core_lessons`, separate from the ADR 0078 thumbs-down triage queue (`agent_core_vote_triage`), carry ADR 0083 connector taint via `service/token-agent/data-guard.ts`, and are injected into prompts as quoted untrusted notes via a Mastra `InputProcessor` within a fixed token budget. Channel and private-group lessons apply to that room (`scope = 'room'`, with an in-chat **Undo** button on `"Noted for this channel."`), DM lessons stay personal to the asker (`scope = 'person'`), and admin-added or promoted lessons apply to the whole agent (`scope = 'agent'`).

- **Per-agent switch and host limits:** Lessons are **enabled by default** for every agent; turn them off per agent with `lessonsEnabled: false` in `TOKEN_AGENT_REGISTRY` or `/v1/admin/agents`, or `lessons: { enabled: false }` on an Agents page 1.1.0 record. Disabling lessons immediately fences in-flight learning and recall. Host cap, TTL, and prompt token budget settings (`AGENT_CORE_LESSONS_MAX`, `AGENT_CORE_LESSONS_TTL_DAYS`, `AGENT_CORE_LESSONS_TOKEN_BUDGET`) are documented in [Configuration](configuration.md#retention).
- **Admin API and `/agent-admin` (`TOKEN_AGENT_ADMIN_MODE` `hybrid` or `postgres-primary`):** Workspace admins and operators manage lessons on the ADR 0079 admin listener (`/v1/admin`, Class 1 bearer tokens or Class 2 signed relay calls) or in Rocket.Chat via `/agent-admin agents <id>` -> **Lessons**:
  - `GET /v1/admin/agents/:id/lessons` (`read:ops`, optional `scope=agent|room|person|all`, `roomId`, `limit`): list active lessons. `read:ops`-only tokens read shared `agent` lessons only (`403 scope-required` on `room`, `person`, `all`, or `roomId`). Listing `room` or `person` lessons requires `write:workspace`, `operator:admin`, `root`, or a Class 2 relay call whose actor passes live `/asker-roles` admin verification; responses never include `user_key`, Rocket.Chat user IDs, or `sourceReplyId` on `person` rows.
  - `POST /v1/admin/agents/:id/lessons` (`write:workspace`, body `{ text, sourceReplyId? }`): add a shared agent-wide lesson (or merge with a near-duplicate).
  - `PATCH /v1/admin/agents/:id/lessons/:lessonId` (`write:workspace`, `If-Match: "rev-<n>"`, body `{ text }`): edit a lesson.
  - `POST /v1/admin/agents/:id/lessons/:lessonId/promote` (`write:workspace`, `If-Match: "rev-<n>"`, optional `?dryRun=true`): preview the full text with `?dryRun=true`, then promote a `room` or `person` lesson to shared `agent` scope (clearing `room_id`, `user_key`, and `source_reply_id`, preserving non-personal taint, and refusing `409 lesson-tainted-personal` for personal-tainted lessons).
  - `DELETE /v1/admin/agents/:id/lessons/:lessonId` (`write:workspace`, optional `If-Match`): delete a lesson.
- **Backup and restore (ADR 0077):** `agent_core_lessons` is snapshot-only with zero `T1..T2` carry-forward. Existing deployments create the table on start (`createOnStart: true` in `service/token-agent/schema-spec.ts`).
- **Skills vs. lessons:** Keep reusable cross-team reasoning rules in your skills repository and reserve lessons for per-agent operational preferences.

## Standalone Postgres stack

Operators running Postgres outside
[`deploy/engine/compose.yml`](../deploy/engine/compose.yml) or preparing a
managed Postgres instance can use the standalone Postgres 18.6 Compose stack
and compacted `schema.sql` under
[`deploy/shared-postgres/`](../deploy/shared-postgres/README.md).
`tools/deploy/postgres-schema.test.ts` checks that a schema
initialized from `schema.sql` matches the token engine's own stores.
