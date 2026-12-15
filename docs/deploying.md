# Deploying agent-core

This guide is for [operators](glossary.md#operator) setting up a new
deployment or upgrading an existing one. Use it to check prerequisites,
install the token engine and the Agent Core relay app on a Rocket.Chat
workspace, verify that everything works, and handle upgrades or rollbacks. For
exact host commands, the Compose file, and its secret files on a Linux Docker
host, use [Running the token engine](../deploy/engine/README.md). If you are
deciding whether your team should use agent-core, start with the
[README](../README.md). Terms in links are in the [glossary](glossary.md).

## Check this first

Two conditions decide whether you can deploy today:

- **A Linux Docker host for the token engine and Postgres.**
  `deploy/engine/compose.yml` runs both on one host.
- **A workspace licence allowing private apps.** agent-core's app is a
  [private app](glossary.md#private-app). Unregistered Community workspaces
  allow none: upload succeeds, then enabling fails with
  [`license-prevented`](glossary.md#license-prevented).
  [Registering the workspace](glossary.md#registered-workspace) with
  Rocket.Chat Cloud (Administration > Workspace > "Register workspace") moves
  it to the free [Starter plan](glossary.md#starter-plan), which allows private
  apps; Enterprise licences also allow them.

## What a deployment is

```mermaid
flowchart TB
    operator["Operator: CLI, settings files, Docker Compose"]
    subgraph ws["Rocket.Chat workspace"]
        people["People in Rocket.Chat"]
        admins["Workspace administrators"]
        app["Agent Core relay app"]
    end
    subgraph host["Docker host"]
        svc["Token engine"]
        adminapi["Admin API, part of the engine (optional)"]
        runner["Sandbox runner (optional)"]
        pg[("Postgres database")]
        files[("Agent files volume (optional)")]
    end
    subgraph outside["Outside services"]
        direction TB
        models["Model providers"]
        sources["Docs, GitHub, Jira, weather, web"]
        mcp["External MCP connectors (read-only by default)"]
    end
    operator -- "installs the app" --> app
    operator -- "starts and checks" --> svc
    operator -- "manages" --> adminapi
    people -- "/agent, Retry, thumbs, approvals" --> app
    admins -- "/agent-admin" --> app
    people <-- "mentions, DMs, answers" --> svc
    app <-- "signed messages" --> svc
    app -- "admin views" --> adminapi
    adminapi -- "same process" --- svc
    svc --> pg
    svc -.-> files
    svc -.-> runner
    svc --> outside
```

The Agent Core relay app and the engine communicate over signed HTTP requests;
each agent hears mentions and direct messages as its own bot user. The engine
serves one or more configured model providers, makes read-only calls to enabled
built-in data tools, connects to operator-registered MCP
[connectors](connectors.md) (read-only by default, and able to act behind the
approval gate when `TOKEN_AGENT_CONNECTOR_ACTIONS` is `true`), and optionally
stores per-agent working files on the `agent_files` volume with approval cards.
With a [sandbox runner](glossary.md#sandbox-runner) beside it, an agent can
also run commands and an agent browser in isolated boxes with no network by
default, plus optional operator-scoped HTTPS access on Docker Compose or
Kubernetes while file previews stay offline
([Sandboxed commands](../deploy/engine/README.md#sandboxed-commands-optional),
[Internet access](../deploy/engine/README.md#internet-access-for-commands-and-the-browser-optional)).
The optional [admin listener](glossary.md#admin-listener) is the engine's admin
API on its own port, for the operator's own HTTP calls and the relay app's
`/agent-admin` views ([How agents are set up](#how-agents-are-set-up)).

## What you need before you start

| You need | Detail |
| --- | --- |
| Source | A trusted Git checkout of `Canepro/agent-core` and, optionally, your own skills repository |
| Operator machine | Node 22 (`.nvmrc`), `git`, and SSH access to the engine host |
| Agent bot users | One Rocket.Chat bot user per agent, with its token in a mode-600 file the engine's registry names ([Running the token engine](../deploy/engine/README.md)), or handed to the engine by the Agents page when it creates the agent ([Dynamic places](configuration.md#dynamic-places-and-engine-ceilings)) |
| Engine host | Linux with Docker, Compose plugin, and standard POSIX tools |
| Workspace licence | Allows private apps ([Check this first](#check-this-first)) |
| App-management service account | Company-owned account (held by workspace administration) with user id and personal access token scoped to manage apps, or a workspace administrator who uploads the relay app zip by hand |
| Model key | A key for each model provider you will use, in a file only its owner can read ([Model settings](#model-settings)) |
| Optional tool credentials | GitHub allowlist (`AGENT_CORE_GITHUB_REPOSITORIES`) and optional token (for code search, compare, folder listing, or private repos), Jira site URL (`AGENT_CORE_JIRA_URL`), email, and API token (`read:jira-work`, `read:jira-user`), weather contact, web search key, or MCP connector secrets ([Configuration](configuration.md)) |

The engine refuses to start an agent when an enabled tool lacks required
settings (naming the setting, never its value).

### Model settings

- **One provider:** set `AGENT_CORE_MODEL_PROVIDER`, `AGENT_CORE_MODEL` and
  `AGENT_CORE_MODEL_API_KEY_FILE`. The default Compose setup reads
  `secrets/model_api_key` for you. Set the provider, model and any required
  route settings in `engine.env` and leave the key file variable unset.
- **Several providers:** list them in a routes file
  (`TOKEN_AGENT_MODEL_ROUTES_FILE`), each route with its own `apiKeyFile`.
- **`openrouter`, `openai` or `groq`:** no address needed.
- **Any other server that speaks the OpenAI API, including your own:** also
  give its address (`AGENT_CORE_MODEL_URL`, or `url` in the routes file).
- **Anything other than OpenRouter's own service:** also say how the provider
  handles your data (`AGENT_CORE_MODEL_DATA_POLICY`, or `dataPolicy` in the
  routes file) and how its use is capped (`AGENT_CORE_MODEL_ROUTE_CLASS`, or
  `class`: `priced` with a daily dollar cap, `unmetered` with a daily call
  cap, or `local`) ([Configuration](configuration.md#model)).

A key file has mode `0400` or `0600`; on Kubernetes, `root:<engine group> 0440`.

## Build from source

Use a trusted checkout of the same commit on the operator machine and Docker
host. This repository has no published builds. Keep the CLI, relay zip and
engine image together for each revision so you can roll back.

On the operator machine, use the Node 22 version in `.nvmrc`. Run these
commands from the root of the checkout. The build replaces
`.runtime/build/files` and writes `.runtime/build/notes.md`.

```bash
npm ci --ignore-scripts
node tools/release/build.ts .runtime/build/files
BUILD_DIR="$PWD/.runtime/build/files"
(cd "$BUILD_DIR" && sha256sum -c SHA256SUMS)
agent-core() { node "$BUILD_DIR/agent-core.js" "$@"; }
agent-core --help
```

Both files should report `OK`, followed by a list of CLI command groups. Keep
this shell open for the `agent-core` commands below. To use the CLI directly
from the checkout, run `node tools/cli/main.ts` after installing dependencies.

On the Docker host, [build the engine image](../deploy/engine/README.md#build-the-engine-image)
before starting Compose.

## Deploy steps

1. **Bring up the token engine and Postgres.** Follow
   [Running the token engine](../deploy/engine/README.md) to prepare
   `ENGINE_ROOT` and its secret files.

   - **With an agent**, prepare `agents/registry.json` and each agent's
     token file ([example entry](#add-an-agent-with-the-registry-file),
     steps 1 to 3), then start `deploy/engine/compose.yml`.
   - **Before adding your first agent**, use `{"agents":[]}` in
     `agents/registry.json`. A blank file is invalid. With no Agents page
     configured, turn on the admin layer from the first boot (step 5,
     including the Compose override). You can then add agents through the
     [admin API](operating.md#agents-through-the-admin-api) without restarting.

   Check `curl -fsS http://127.0.0.1:8090/healthz`.

   To get finished cards and live step updates, set
   `TOKEN_AGENT_RELAY_UPDATE_URL` in `engine.env` to the relay's public
   `/update` URL on the workspace, such as
   `https://chat.example.com/api/apps/public/$RELAY_APP_ID/update`; also set
   `TOKEN_AGENT_RELAY_APP_ID` to render 👍 / 👎 vote buttons, Retry buttons,
   and approval cards.
   When `TOKEN_AGENT_RELAY_UPDATE_URL` ends with `/update`, the engine derives
   both the Agent Core relay app's signed `POST /notify` URL (requires relay
   `0.1.3` or later, for private room hints on unallowed-room mentions and DM
   non-members) and its signed `POST /asker-roles` URL (requires relay `0.1.4`
   or later, for asker role checks without granting `view-full-other-user-info`
   to `bot`) beside it. You can override either with
   `TOKEN_AGENT_RELAY_NOTIFY_URL` or `TOKEN_AGENT_RELAY_ROLES_URL` on the same
   origin; when `TOKEN_AGENT_RELAY_UPDATE_URL` is unset, an explicit
   `TOKEN_AGENT_RELAY_NOTIFY_URL` works on its own and `/asker-roles` derives
   from its trailing `/notify`. On relay-less deployments with no relay roles
   URL, `TOKEN_AGENT_MISSING_ROLES_POLICY` defaults to `allow-without-roles`
   (logging a startup warning that guests and REST bots go unfiltered) or can
   be set to `refuse`. Without `TOKEN_AGENT_RELAY_UPDATE_URL`, the engine
   updates messages via plain-text `chat.update` with no buttons and no
   new-message fallback.

   To enable optional per-agent working files and approval cards, install and
   enable the Agent Core relay app `0.1.5` or later first, then set
   `TOKEN_AGENT_WORKSPACE_ROOT=/var/lib/agent-core/files` in `engine.env` and
   include the `agent_files` volume in your host backups alongside Postgres
   ([Agent files (optional)](../deploy/engine/README.md#agent-files-optional)).

   `compose.yml` publishes the engine only on `127.0.0.1`. `GET /healthz` is
   unsigned and lists each configured route's provider, model id (in
   `routeId`), and state (with no keys, paths, caps, or spend), so keep the
   engine's listening port on loopback or a private network. The Rocket.Chat
   workspace server reaches the engine's `/relay` route only over a private
   path you are authorized to set up, such as a host-local reverse proxy on a
   private network or tailnet forwarding to `127.0.0.1:8090`. Set the relay's
   `engine_url` setting to that private base URL, without `/relay`, because
   the relay app appends `/relay` automatically. Never publish the engine on
   a public interface.
2. **Add a workspace target to the CLI** (stored in
   `~/.config/agent-core/targets.json`, never in the repo). In this guide
   `agent-core` calls the CLI you [built above](#build-from-source). The last command
   below lists your targets; it worked when the new one appears.

   ```bash
   TARGET="team-workspace"
   WORKSPACE_URL="https://chat.example.com"
   agent-core self targets add "$TARGET" --team default-seat \
     --driver workspace --workspace "$WORKSPACE_URL" --apply
   agent-core self targets list
   ```

3. **Install the token relay app.** Use the zip from the build folder. For
   custom shortcuts, run `node tools/token-app/package.ts relay.zip --shortcuts qa,support`
   from the checkout and use that file and its printed SHA-256 instead.

   A workspace administrator can upload the zip from the Marketplace page.
   To use the CLI, load `AGENT_CORE_RC_USER_ID` and `AGENT_CORE_RC_TOKEN` from
   your secret manager into the operator shell. The account needs permission
   to manage apps. Preview the installation before applying it.

   ```bash
   ZIP="$BUILD_DIR/$(awk '/[.]zip$/ {print $2}' "$BUILD_DIR/SHA256SUMS")"
   SHA256="$(awk '/[.]zip$/ {print $1}' "$BUILD_DIR/SHA256SUMS")"
   agent-core app install --target "$TARGET" --zip "$ZIP" --sha256 "$SHA256" &&
     agent-core app install --target "$TARGET" --zip "$ZIP" --sha256 "$SHA256" --apply
   ```

   Install never writes the relay's settings. Set `engine_url` and
   `relay_secret` on the app's settings page
   ([Settings](../tools/token-app/README.md#settings)). `routes_json` is
   optional and defaults to `{}` because the engine resolves agent names live.
   When a shortcut or alias needs to point at a different agent id, print the
   override map from the engine's registry:

   ```bash
   REGISTRY="/srv/agent-core/agents/registry.json"
   node tools/token-app/routes.ts "$REGISTRY" --shortcut help=support
   ```

   Pass `--shortcut name=agent-id` for each override.

4. **Invite the bots.** Invite each agent's bot user to every room its
   registry entry allows ([allowed rooms](glossary.md#allowed-rooms)); install
   does not add bots.

5. **Turn on the admin layer (optional).** You need this only for the admin
   API and `/agent-admin`. The engine serves it on its own port, plain HTTP
   with no TLS, and `compose.yml` does not publish that port. The steps below
   take it from the container to a TLS proxy on the host.

   1. Make two secret files beside the others in `$ENGINE_ROOT/secrets/`,
      owned by `1000:1000` with mode `0600`
      ([Running the token engine](../deploy/engine/README.md)): the *root
      token*, the master password for the admin API, and a *fingerprint key*
      the engine uses to recognise stored credentials. Each is 64 hex
      characters. `secrets/` may belong to root, so write them as root:

      ```bash
      ENGINE_ROOT=/srv/agent-core   # the value in your .env
      sudo sh -eu -c '
        cd "$1/secrets"
        umask 077
        openssl rand -hex 32 > admin_root_token
        openssl rand -hex 32 > admin_fingerprint_key
        chown 1000:1000 admin_root_token admin_fingerprint_key
        ls -ln admin_root_token admin_fingerprint_key
      ' sh "$ENGINE_ROOT"
      ```

      It worked when both files are listed with mode `-rw-------` and owner
      and group `1000 1000`.

   2. Next to `compose.yml`, write your own override file,
      `compose.admin.yml`:

      ```yaml
      services:
        engine:
          environment:
            TOKEN_AGENT_ADMIN_MODE: hybrid
            TOKEN_AGENT_ADMIN_PORT: "8091"
            # The container's own address, so the published port reaches it.
            TOKEN_AGENT_ADMIN_HOST: 0.0.0.0
            TOKEN_AGENT_ADMIN_PUBLIC_BIND: "true"
            TOKEN_AGENT_ADMIN_TOKEN_FILE: /run/secrets/admin_root_token
            TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE: /run/secrets/admin_fingerprint_key
          secrets: [admin_root_token, admin_fingerprint_key]
          # Host loopback only: only a proxy on this host reaches it.
          ports: ["127.0.0.1:8091:8091"]
      secrets:
        admin_root_token: {file: "${ENGINE_ROOT}/secrets/admin_root_token"}
        admin_fingerprint_key: {file: "${ENGINE_ROOT}/secrets/admin_fingerprint_key"}
      ```

      The listener binds to `127.0.0.1` inside the container by default,
      which a published port cannot reach. `0.0.0.0` counts as public, so the
      engine starts with it only when `TOKEN_AGENT_ADMIN_PUBLIC_BIND` is
      `true`. Inside the container that address covers only the Compose
      networks; the `ports` line keeps it on the host's loopback.
   3. **To create your first agent with a host token file (optional).**
      A new admin host with no agents cannot store a bot token until you configure
      either a keyring (`TOKEN_AGENT_ADMIN_KEK_FILE`) or a dedicated host token
      folder (`TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR`).

      On the host, create a separate directory outside the other secret, agent,
      skills, and workspace mounts, owned by `1000:1000` with mode `0700`:

      ```bash
      sudo install -d -o 1000 -g 1000 -m 0700 "$ENGINE_ROOT/admin-agent-tokens"
      ```

      Merge this fragment into `compose.admin.yml` before starting the engine.
      It adds a read-only mount beside `compose.yml`'s existing `volumes`.

      ```yaml
      services:
        engine:
          environment:
            TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR: /var/lib/agent-core/admin-agent-tokens
          volumes:
            - "${ENGINE_ROOT}/admin-agent-tokens:/var/lib/agent-core/admin-agent-tokens:ro"
      ```

      Write the bot's personal access token to
      `$ENGINE_ROOT/admin-agent-tokens/<agentId>.token` through your approved
      secret store, owned by `1000:1000` with mode `0600` (never put the token
      value in shell commands or example files). The bot account must be active
      with the `bot` role and no `admin` role, the same requirement as in
      [Add an agent with the registry file](#add-an-agent-with-the-registry-file)
      (step 1), or the engine refuses the create with `agent-not-bot`. Check
      only the file's owner and mode, not its contents:

      ```bash
      sudo ls -ln "$ENGINE_ROOT/admin-agent-tokens/<agentId>.token"
      ```

      It worked when the file is listed with mode `-rw-------` and owner and
      group `1000 1000`.

   4. Run this from `deploy/engine/`. If you already pass other override
      files, such as `compose.multi-route.yml`, keep them, and include
      `compose.admin.yml` in every later `up`. Start the engine with both
      files: `docker compose -f compose.yml -f compose.admin.yml up -d`. It worked
      when `docker compose -f compose.yml -f compose.admin.yml logs engine`
      shows `admin-listening` with port `8091`.
   5. Put a TLS proxy on the host that forwards to `http://127.0.0.1:8091`,
      before anything reaches the listener over a network. Callers use the
      proxy's `https://` address, at its root with no path.
   6. **For the host-file (`host-ref`) route**, create the agent by sending
      `POST /v1/admin/agents` to your TLS proxy's `https://` address with a
      `Content-Type: application/json` header and Bearer authentication using
      the root token or an `operator:admin` bearer token. Put the agent fields
      under a top-level `agent` object and the token descriptor under a
      top-level `token` object. For a first agent named `docs` whose token file
      from sub-step 3 is `$ENGINE_ROOT/admin-agent-tokens/docs.token`, send
      this complete JSON request body:

      ```json
      {
        "agent": {
          "agentId": "docs",
          "userId": "BOT_USER_ID",
          "roomScope": {
            "mode": "channels_only",
            "roomIds": ["ROOM_ID"]
          }
        },
        "token": {
          "custody": "host-ref",
          "ref": "file:docs.token"
        }
      }
      ```

      Replace `BOT_USER_ID` with the bot account's Rocket.Chat user id and
      `ROOM_ID` with the id of the room it answers in. If you choose a
      different `agentId`, name its file `<agentId>.token` in step 5.3 and
      set `token.ref` to `file:<agentId>.token`. See
      [Agents through the admin API](operating.md#agents-through-the-admin-api)
      for the fields the engine fills in.

      Invite the bot user to its allowed rooms so it can answer in chat.
      It worked when `POST /v1/admin/agents`
      returns HTTP `201`, `GET /v1/admin/agents/<agentId>` shows
      `token: "set"`, and
      `docker compose -f compose.yml -f compose.admin.yml exec engine agent-core status`
      lists the agent as `listening`.

   Every setting is in [Admin listener](configuration.md#admin-listener-opt-in).

   **To move the skills version** with `agent-core skills update`, set up
   the admin listener (sub-steps 1 and 2) and start it (sub-step 4).
   Sub-step 3 is only for a first agent with a host token file.
   On the Docker host, point the CLI at `http://127.0.0.1:8091`.
   See [Moving the skills version on a Compose host](operating.md#moving-the-skills-version-on-a-compose-host).

   **To use `/agent-admin`** (relay app `0.2.0` or later):

   1. Make a third secret file the same way, `admin_app_secret`. It must
      differ from the relay secret. In `compose.admin.yml`, add three
      things, then restart with both Compose files:
      - under `environment`:
        `TOKEN_AGENT_ADMIN_APP_SECRET_FILE: /run/secrets/admin_app_secret`
      - in the engine's list:
        `secrets: [admin_root_token, admin_fingerprint_key, admin_app_secret]`
      - under the bottom `secrets:`:
        `admin_app_secret: {file: "${ENGINE_ROOT}/secrets/admin_app_secret"}`
   2. In the relay app's settings, set `admin_secret` to the same value and
      `admin_url` to the proxy's `https://` address, as the Rocket.Chat server
      reaches it ([Admin views](../tools/token-app/README.md#admin-views-agent-admin)).
   3. Run `/agent-admin` as a workspace administrator. It worked when a
      private view shows the admin mode.

## How agents are set up

A workspace administrator decides which agents run, where they answer, who
may ask, and which tools, skills and model each one uses. With relay app
`0.4.0` or later, `/agent-admin` in chat creates, edits and removes the same
agents the admin API can (earlier relays only show them); where supported by
the engine and relay (`0.6.0` or later for model management), `/agent-admin`
also browses connector setup options and manages admin model providers and
routes. The admin API and `/agent-admin` create, edit, and remove their own
Postgres-stored agents only (in `hybrid` or `postgres-primary`); agents
defined in the registry file or on Rocket.Chat's Agents page are edited at
their source.

| Task | Route today |
| --- | --- |
| Create, change or remove an agent: its rooms, askers, tools, skills and model route | Rocket.Chat's Agents page where the workspace has it (`TOKEN_AGENT_PAGE_URL`), the host registry file (`TOKEN_AGENT_REGISTRY`; [Add an agent with the registry file](#add-an-agent-with-the-registry-file)), or, in `hybrid` or `postgres-primary` mode, Postgres admin storage via `/agent-admin` in chat (relay `0.4.0` or later), the CLI (`agents list`, `show`, `create`, `set`, `remove`, plus interactive terminal `agents view` to browse, search, preview, confirm, or cancel changes where supported), or [Agents through the admin API](operating.md#agents-through-the-admin-api) |
| Choose which skills exist | Two paths: (1) **Mounted skills source** (`AGENT_CORE_SKILLS_DIR`, read at start; populated with `agent-core skills fetch` and updated with `agent-core skills update <commit>`, restart needed; available to file, Agents page, and admin agents in `profile.skills`, [Skills](operating.md#skills)); (2) **Admin skill packages** (where supported in `hybrid` or `postgres-primary` with persistent storage via `TOKEN_AGENT_SKILLS_ADDED_DIR` or `_skills` under `TOKEN_AGENT_WORKSPACE_ROOT`): uploaded and removed through the CLI (`agent-core skills add <folder>`, `agent-core skills remove <name>`) or admin API (`/v1/admin/skills`), never uploaded through `/agent-admin` in chat ([Adding a skill package](operating.md#adding-a-skill-package)) |
| Pick the skills an agent uses | File, Agents page, and admin agents select mounted-source skills in `profile.skills`. Admin agents can also attach admin skill packages with `agent-core agents set ... --add-skill` / `--remove-skill` / `--added-skills` or `PATCH /v1/admin/agents/<id>` (`addedSkills`); file and Agents page agents use the mounted source only. Each skill is `ready`, `ready-partial`, `greyed` or `needs-not-stated` by what it needs. Missing capabilities keep the skill selected and unavailable while the agent answers everything else, with no tool turned on automatically; only skill content defects (`skill-refused`) or unpinned skills on the current commit (`skill-not-pinned`) refuse a save ([Skills](operating.md#skills)) |
| Add or change model providers and routes | The routes document (`TOKEN_AGENT_MODEL_ROUTES_FILE`, re-read on `SIGHUP` or `POST /reload`) or the single-route settings, or, in `hybrid` or `postgres-primary` mode where supported by the engine (and relay `0.6.0` or later in chat), admin providers, API keys, and published model selections via `agent-core models` (`providers`, `provider-set`, `provider-remove`, `list`, `pick`), `/agent-admin models` in chat, or `/v1/admin/providers` ([Managing model providers and routes](using.md#managing-model-providers-and-routes), [The `remote` driver](operating.md#the-remote-driver-the-engines-admin-api)). When a change is refused, the last good routes keep serving. A file the engine cannot read or admit is refused before anything is stored: fix it and reload again. In an admin mode, a change that was stored and then refused while it was being applied is held ([Held settings changes](operating.md#held-settings-changes-admin-modes)) |
| Register a connector, approve tools, or browse setup options | Register and approve through the connector command inside the engine container ([Connectors](connectors.md)); browse setup options and live tool counts read-only (never writes or accepts credentials) via `agent-core connector list [<id>]` or `/agent-admin connectors [<id>]` in chat where supported ([Browsing connector options](using.md#browsing-connector-options)) |
| Mint or revoke a bearer token for the CLI or automation | Admin API: `POST /v1/admin/tokens` with the root token to mint; `DELETE /v1/admin/tokens/<id>` with the root token or an `operator:admin` token to revoke |
| Read the thumbs-down queue and record triage | `/agent-admin votes` in Rocket.Chat to read it; the admin API (`/v1/admin/quality/votes` and `/v1/admin/quality/triage`) to read and record triage |
| Change how long votes are kept | Admin API: `PUT /v1/admin/quality/retention` ([Retention](configuration.md#retention)) |
| Release or retry a held settings change | Admin API: `POST /v1/admin/state/resolve` ([Held settings changes](operating.md#held-settings-changes-admin-modes)) |

The CLI's admin commands use the admin API through a `remote` target:
`agents list`, `agents show`, `agents create`, `agents set`, `agents remove`,
and interactive terminal `agents view` (to browse, search, preview, confirm, or
cancel admin-agent changes), plus `skills add` and `skills remove`, `models`
(`providers`, `provider-set`, `provider-remove`, `list`, `pick`),
`connector list` (which also works offline without `--target`) and
[`connector preview`](connectors.md#zone). Mint an
`operator:admin` bearer token with the root token (`POST /v1/admin/tokens`),
save it in a `remote` target, and run the CLI with that `operator:admin` token;
call the other admin API routes directly with your token. A non-interactive
CLI change command (`agents create`, `agents set`, `agents remove`,
`skills add`, `skills remove`, `skills update`, `models provider-set`,
`models provider-remove`, or `models pick`) without `--apply` runs the
engine's dry run and changes nothing, though a plan refused for a security or
ownership rule (HTTP `403` or `409`) still writes a `refused` record to the
admin audit log. Interactive `agents view` takes neither `--apply` nor
`--yes`; it previews and confirms changes inside the view itself. See
[The `remote` driver](operating.md#the-remote-driver-the-engines-admin-api)
for a complete CLI create example.

### Add an agent with the registry file

On a workspace without the Agents page, agents are not restricted to the
registry file: in `hybrid` or `postgres-primary` mode you can create and store
them in Postgres admin storage through the admin API, `agent-core agents ...`,
or `/agent-admin` in chat (relay `0.4.0` or later). To store agents in the
registry file on the engine host instead, with Docker Compose edit
`$ENGINE_ROOT/agents/registry.json`, which the engine reads as
`/agents/registry.json`.

1. In Rocket.Chat, create the agent's account and a personal access token
   that signs in as it. The account must be active and hold the `bot` role
   and no `admin` role, or the engine does not start the agent
   (`agent-not-bot`). Another role beside `bot` needs
   `TOKEN_AGENT_ALLOWED_BOT_ROLES`
   ([Configuration](configuration.md#token-engine-options-relay-agents-page-connectors-files-and-key-ceiling)).
2. On the engine host, save the token as `$ENGINE_ROOT/agents/<agent-id>.token`,
   owned by `1000:1000` with mode `0600`.
3. Add the agent to `registry.json` with a new agent id. The engine records
   every id it has run and holds back an entry that reuses one for a
   different account (`token-agent-file-entry-held`). If the file already
   lists agents, add only the new object inside `agents` and raise `version`
   by one. The example below is a complete file for the first agent:

   ```json
   {
     "version": 1,
     "agents": [
       {
         "agent": {
           "agentId": "docs",
           "userId": "BOT_USER_ID",
           "username": "docs.bot",
           "ownerUserId": "OWNER_USER_ID",
           "status": "active",
           "tokenState": "present",
           "roomScope": { "mode": "channels_only", "roomIds": ["ROOM_ID"] },
           "askerScope": { "mode": "all_users", "userIds": [] },
           "behaviour": { "team": "default-seat" }
         },
         "tokenFile": "/agents/docs.token"
       }
     ]
   }
   ```

   Replace `BOT_USER_ID` and `docs.bot` with the account's Rocket.Chat user
   id and username, `OWNER_USER_ID` with the user id of the person who owns
   the agent, and `ROOM_ID` with the id of the room it answers in. `team`
   must be the engine's `AGENT_CORE_TEAM`. With no `profile.tools` list, the
   agent starts with no external tools (only `about_me`); list the built-in
   tools or approved connector tools it should use in `profile.tools`.
   People ask it as `/agent docs`, since the agent id is its alias unless the
   entry sets `slashAlias`. Raise `version` on every later edit: the engine
   refuses a file whose version went down. Every field is defined in
   `service/token-agent/model.ts`.
4. Tell the engine to read the file again:
   `docker compose -f deploy/engine/compose.yml kill -s HUP engine`.
5. Invite the bot user to its rooms.

It worked when
`docker compose -f deploy/engine/compose.yml exec engine agent-core status`
lists the agent as `listening`.

## Check that it works

1. Run `agent-core app show --target "$TARGET"` to check that the relay app
   is enabled at the expected version, its engine URL and secret are set,
   and `routes_json` is empty or a valid JSON map. If you installed by hand,
   check the same details in Rocket.Chat under **Administration > Marketplace >
   Installed > Agent Core**. After checking with the CLI, clear the shell
   variables with `unset AGENT_CORE_RC_USER_ID AGENT_CORE_RC_TOKEN`.
2. On the engine host, run `curl -fsS http://127.0.0.1:8090/healthz` and
   `docker compose -f deploy/engine/compose.yml exec engine agent-core status`.
   On an admin-enabled host waiting for its first agent with a model route
   available, `/healthz` returns HTTP `200` with `ok: true` and
   `noAgentYet: true` even with `listening: false`, and `agent-core status`
   reports `ATTENTION` (exit `1`) with a `Next` line for creating the first
   agent. See [Running the service](operating.md#running-the-service) for
   exceptions.

   With an active agent, check that it is listening with token state
   `present` and `routes` lists its model route as `state: "available"`.
   When using the Agent Core relay app (`0.1.4` or later), `/healthz` should report `roleSource: "relay"`
   and `roleLookup: { "state": "ok" }`. On Kubernetes,
   wire `/healthz` to `readinessProbe` only and never to
   `livenessProbe` ([Running the service](operating.md#running-the-service)).
3. In an allowed room, send a slash command, such as
   `/agent docs what can you do?` with the agent's alias in
   place of `docs`, or a configured shortcut, and check that the agent answers.
   A bot mention alone does not count: it reaches the engine
   without the relay, so only the slash command proves the relay path from
   end to end.

## Upgrade, roll back and change settings

Build both components from the same revision. Keep a backup of the database,
the agent files and the previous configuration. Before changing the live
engine, check its tool settings.

- Registry entries without `profile.tools` and seat manifests without
  `seats.allowedTools` default to no tools. List the tools each agent needs.
- GitHub tools require at least one `owner/name` repository in
  `AGENT_CORE_GITHUB_REPOSITORIES`.
- Set `AGENT_CORE_JIRA_URL`, `AGENT_CORE_JIRA_EMAIL` and
  `AGENT_CORE_JIRA_API_TOKEN` together if you enable Jira.

**Model route checks on upgrade:** an existing single-route OpenRouter
deployment with `AGENT_CORE_MODEL_URL` unset or on `https://openrouter.ai`
loads as the legacy OpenRouter default without `AGENT_CORE_MODEL_ROUTE_CLASS`.
If `TOKEN_AGENT_KEY_READ_SECONDS` is also set with neither a host day budget
(`host.dailyBudgetUsd` or `host.dailyBudgetNanoUsd` in the registry) nor a
route day cap (`AGENT_CORE_MODEL_DAILY_CAP_USD`), startup stops with
`token-agent-key-ceiling-unavailable`; set a host day budget or priced route
day cap, unset `TOKEN_AGENT_KEY_READ_SECONDS`, or switch to a multi-route
catalogue with a route day cap or `openRouterKeyCeiling: false`. Any
single-route deployment using a provider other than `openrouter`, `openai`, or
`groq` requires an explicit `AGENT_CORE_MODEL_URL` (plus
`AGENT_CORE_MODEL_DATA_POLICY` and `AGENT_CORE_MODEL_ROUTE_CLASS`).

For a single route, set `AGENT_CORE_MODEL_PROVIDER` and `AGENT_CORE_MODEL`
in `engine.env` to match the key. A provider cannot use another known
provider's address (`model-url-provider-mismatch`). Run the
[pre-swap self-check](../deploy/engine/README.md#pre-swap-release-self-check)
before changing images.

Install the matching relay zip and engine image in the
[rollout and rollback order](operating.md#rollout-and-rollback-order).
Before rolling back, check [Turning tools off](configuration.md#turning-tools-off).
An engine refuses to start if `AGENT_CORE_TOOLS_OFF` names an unknown tool.

### Fresh database and retired settings

`deploy/engine/compose.yml` starts on a fresh `pgdata` volume with the
non-superuser `agent_core` runtime role. Before deploying on a host that ran
an older Compose stack under `COMPOSE_PROJECT_NAME=agent-core-engine`, run the
pre-flight checks in
[Running the token engine](../deploy/engine/README.md#pre-flight-on-hosts-that-ran-an-older-stack)
and remove any retired env vars (`AGENT_CORE_ZOHO_*`,
`AGENT_CORE_EXCLUDED_ACCOUNTS`, `AGENT_CORE_REPRO_*`,
`AGENT_CORE_EXECUTOR_DATABASE_ROLE`, and `AGENT_CORE_LIVE_MOVES`).

## When something goes wrong

| What you see | Cause | Fix |
| --- | --- | --- |
| `app install` returns `ERROR Enabling the app failed: HTTP 400: the app is installed and disabled`, workspace logs `license-prevented` | Workspace licence forbids private apps (e.g. unregistered Community) | Register the workspace and rerun `agent-core app install --target "$TARGET" --zip "$ZIP" --sha256 "$SHA256" --apply` ([Check this first](#check-this-first)) |
| Private refusal `"<Agent> does not answer in this room..."` or `"This agent does not work in this room."` | Bot user is not a member of that room, or the room is outside the agent's room scope | Invite the bot user to the room and add the room to the agent's allowed rooms |
| `agent-core status` shows an agent `down` or token state `needs-token` | The agent's bot token is missing, revoked or unreadable | Replace its token file (mode 600, owned by the engine user) and run `docker compose -f deploy/engine/compose.yml kill -s HUP engine` |
| `agent-core app show` reports invalid routing | `routes_json` is not empty and not a valid JSON map of alias to agent id | Clear it to `{}` or print valid overrides with `node tools/token-app/routes.ts "$REGISTRY" --shortcut name=agent-id` |
| Model route shows `route-auth-failed` or calls fail with HTTP 401/402 | The model key was refused (HTTP 401, or HTTP 403 confirmed by the unpaid probe) or lacks credit (HTTP 402) | For HTTP 401/403 auth refusal when using `apiKeyFile` or `AGENT_CORE_MODEL_API_KEY_FILE`, replace the key file on disk (picked up automatically within 30 seconds on healthy or `key-unavailable` routes) and send `SIGHUP` or signed `POST /reload` to probe immediately (or wait for the unpaid backoff probe, which re-reads the file). If the key comes from `AGENT_CORE_MODEL_API_KEY` or `AGENT_CORE_OPENROUTER_API_KEY` in the environment, update it and recreate the engine container (reload re-reads `TOKEN_AGENT_MODEL_ROUTES_FILE` and key files, never inline `TOKEN_AGENT_MODEL_ROUTES` or environment keys). For HTTP 402, check credits and key limits. Select the provider with `AGENT_CORE_MODEL_PROVIDER` or the routes document |
| Installed relay app version differs from engine release | App came from another release | Build and install the relay zip from the same commit as the engine |
| `/healthz` shows `roleLookup.state: "failing"` or Agents page shows `asker-roles-unavailable` | The Agent Core relay app (`0.1.4` or later) is not installed/enabled yet, `relay_secret` differs, or the relay is unreachable | Install and enable the Agent Core relay app (`0.1.4` or later) and verify `relay_secret` and `TOKEN_AGENT_RELAY_ROLES_URL`; the engine recovers automatically on the next 30-second re-probe or live lookup |
| Command hits wrong workspace | Default target is another workspace | Pass `--target` on every command |

Once running, see [Operating it](operating.md),
[Troubleshooting](troubleshooting.md), and [Configuration](configuration.md).
