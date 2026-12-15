# Configuration

This guide is for operators configuring the token engine, agents, model routes,
tools, working files, and the Agent Core relay app. Use it to look up every
setting, its default, and when to change it. Settings live in three places:

- **Engine environment (`engine.env` / `.env`) and mounted secret files**
  (the `AGENT_CORE_*` and `TOKEN_AGENT_*` settings below; see
  [Running the token engine](../deploy/engine/README.md)).
- **[Agent records](deploying.md#how-agents-are-set-up)** in the registry
  file (`TOKEN_AGENT_REGISTRY`), on the Rocket.Chat Agents page, or through
  [the admin API](operating.md#agents-through-the-admin-api)
  (which agents run, their rooms, tools, budgets, and bot tokens; each agent
  is edited at its own source).
- **Token relay app settings** ([App settings](#app-settings)) and **team
  folders (`teams/<team>/`)** (base tools, skills pin, persona, and
  instructions).

Secrets come from the deployment's secret store and have no defaults. The
engine stops at startup (naming the setting, never its value) on any missing
required setting, partial group (such as Jira email without token), team folder
problem, or out-of-range or malformed value. Terms in links are in the
[glossary](glossary.md).

## The minimum to set

| Setting | Source | Example |
| --- | --- | --- |
| `AGENT_CORE_TEAM` | Compose / `.env` | `default-seat` (folder name under `teams/`) |
| `TOKEN_AGENT_RC_URL` | Compose / `.env` | `https://chat.example.com` (HTTPS unless `TOKEN_AGENT_RC_PLAIN_HTTP` names the exact origin) |
| `TOKEN_AGENT_REGISTRY` (or `TOKEN_AGENT_RECORD` + `TOKEN_AGENT_TOKEN_FILE`, or `TOKEN_AGENT_PAGE_URL`) | Compose / `engine.env` | `/agents/registry.json` |
| `TOKEN_AGENT_RELAY_SECRET_FILE` | Mounted [secret file](#token-engine-secret-files) | `/run/secrets/relay_secret` |
| `AGENT_CORE_MODEL_API_KEY_FILE` (or `TOKEN_AGENT_MODEL_ROUTES_FILE` / `TOKEN_AGENT_MODEL_ROUTES`, or `AGENT_CORE_MODEL_API_KEY` / `AGENT_CORE_OPENROUTER_API_KEY`) | Mounted key file(s) and routes JSON, or single-route env secret | Model route(s) and key custody (one source only; key files preferred) |
| `AGENT_CORE_MODEL_PROVIDER` and `AGENT_CORE_MODEL` | Compose `engine.env` | `openrouter` and `openai/gpt-6-luna`: the provider and model of a single route's key. Required beside `AGENT_CORE_MODEL_API_KEY` or `AGENT_CORE_MODEL_API_KEY_FILE`, or with `AGENT_CORE_MODEL_URL` or an `OPENROUTER_BASE_URL` off `https://openrouter.ai` ([below](#model-provider-and-key)) |
| Database connection | Compose / engine environment | See [Database](#database) |

`service/config.ts` also requires `AGENT_CORE_ROCKETCHAT_APP_URL` and
`AGENT_CORE_ROCKETCHAT_APP_SECRET` when `loadStartup` runs;
`deploy/engine/compose.yml` populates them automatically from
`TOKEN_AGENT_RC_URL` and `/run/secrets/relay_secret`. Add credentials for each
enabled tool ([Data sources](#data-sources)). See
[Running the token engine](../deploy/engine/README.md) for the full Compose
stack and secret-file checks.

## Service settings

**Leave alone** means the Compose file or image manages it, or changing it only
makes sense alongside another change.

### Required (engine identity and Rocket.Chat connection)

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `AGENT_CORE_TEAM` | required | Team folder under `teams/` supplying base instructions, tools, skills pin, and persona (`service/startup.ts`) | Set once per engine deployment |
| `TOKEN_AGENT_RC_URL` | required | Rocket.Chat workspace URL for REST and live DDP connections (`https://`, unless `TOKEN_AGENT_RC_PLAIN_HTTP` matches its exact origin; `service/token-agent/custody.ts`) | Set once per workspace |
| `TOKEN_AGENT_RC_PLAIN_HTTP` | none | Permits plain `http://` for `TOKEN_AGENT_RC_URL` when set to that exact origin (live DDP then uses `ws://`) | Test or private-network setups only |
| `TOKEN_AGENT_RELAY_SECRET_FILE` | required, [secret file](#token-engine-secret-files) | Shared secret verifying signed `POST /relay`, `POST /reload`, `POST /v1/usage`, and `POST /v1/entry-check` calls and signing `POST /update`, `POST /notify`, and `POST /asker-roles` calls to the relay app | Operator, when rotating |
| `TOKEN_AGENT_REGISTRY` | required unless `TOKEN_AGENT_RECORD` or claimed page mode is used | Path to JSON file listing the agents this engine runs and each agent's `tokenFile` ([secret file](#token-engine-secret-files)) | Operator |
| `TOKEN_AGENT_RECORD`, `TOKEN_AGENT_TOKEN_FILE` | alternative to `TOKEN_AGENT_REGISTRY` | Single-agent record JSON path and bot token [secret file](#token-engine-secret-files) when not using a multi-agent registry file | Operator |
| `AGENT_CORE_ROCKETCHAT_APP_URL`, `AGENT_CORE_ROCKETCHAT_APP_SECRET` | required by `service/config.ts` (`appSecret` is secret) | Validated by the shared config loader; unused by the token engine's own relay path (`deploy/engine/compose.yml` fills them from `TOKEN_AGENT_RC_URL` and `relay_secret`) | Leave alone on Compose |

### Database

The token engine enforces one active owner per schema through Postgres advisory
locks and write fences ([Running one copy](operating.md#running-one-copy)).

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `AGENT_CORE_DATABASE_URL` | none, secret | Single Postgres URL; must not set `options` (would override session ownership settings) | Leave alone (Compose uses the parts below) |
| `AGENT_CORE_DATABASE_HOST`, `_PORT`, `_USER`, `_PASSWORD`, `_NAME` | port `5432`; password secret | Split Postgres connection settings when URL is unset | Leave alone (Compose sets them) |
| `TOKEN_AGENT_SCHEMA` | `agent_memory` | Postgres schema holding memory, presence state, access ledger, question logs, votes, usage, daily spend, workspace approvals, and dynamic place tables (`token_agent_retired`, `token_agent_bindings`, `token_agent_peer_state`; `service/token-agent/main.ts`) | Leave alone unless separating schemas |

### Model

One token engine serves whichever providers and model routes it is given, side
by side. Configure routes in **one** of two mutually exclusive ways:

- **Single-route settings (`AGENT_CORE_MODEL_*` below):** one route configured
  through environment variables (default
  [model provider](glossary.md#model-and-model-provider) is
  [OpenRouter](glossary.md#openrouter)).
- **Multi-route catalogue (`TOKEN_AGENT_MODEL_ROUTES_FILE` or
  `TOKEN_AGENT_MODEL_ROUTES`, [below](#multi-route-catalogue-token_agent_model_routes_file-and-token_agent_model_routes)):**
  up to 32 routes by default (configurable up to 256 via
  `TOKEN_AGENT_MAX_MODEL_ROUTES`) across any mix of providers in one JSON
  document, each with its own key file, class, cap, and data policy.

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `AGENT_CORE_MODEL_PROVIDER` | `openrouter`, only with `AGENT_CORE_OPENROUTER_API_KEY`, no `AGENT_CORE_MODEL_URL`, and `OPENROUTER_BASE_URL` unset or on `https://openrouter.ai`; required otherwise (`model-provider-required`) | Mastra provider id (`openrouter`, `openai`, `groq`, `anthropic`, or another OpenAI-compatible provider). Only `openrouter`, `openai`, `groq` and `anthropic` have fixed base URLs in code (`service/model-destinations.ts`); any other provider requires an explicit `AGENT_CORE_MODEL_URL`. Any route off OpenRouter's own address requires `AGENT_CORE_MODEL_DATA_POLICY` and `AGENT_CORE_MODEL_ROUTE_CLASS` ([below](#route-classes-and-caps)). Conflicting ambient `OPENAI_BASE_URL`, `GROQ_BASE_URL` or `ANTHROPIC_BASE_URL` values stop startup | Operator, to switch provider |
| `AGENT_CORE_MODEL` | `openai/gpt-6-luna`, under the same condition as `AGENT_CORE_MODEL_PROVIDER`; required otherwise (`model-provider-required`) | Model id as named by the provider. A value shaped like a key is refused (`model-route-key-shaped`) | Operator, to change model |
| `AGENT_CORE_MODEL_API_KEY_FILE` | none, secret file | Absolute path to a root-pinned key file (`0400`/`0600` owner-only or `root:<engine group> 0440`, max `4096` bytes, min `16` printable ASCII characters; [below](#model-key-file-custody-and-rotation)). Mutually exclusive with `AGENT_CORE_MODEL_API_KEY` and `AGENT_CORE_OPENROUTER_API_KEY` | Operator, preferred key source |
| `AGENT_CORE_OPENROUTER_API_KEY` | required for OpenRouter when `AGENT_CORE_MODEL_API_KEY_FILE` and `AGENT_CORE_MODEL_API_KEY` are unset, secret | OpenRouter key (its spending limit is a cost cap) | Operator, when rotating |
| `AGENT_CORE_MODEL_API_KEY` | required for other providers when `AGENT_CORE_MODEL_API_KEY_FILE` is unset, secret | Key for any provider (replaces `AGENT_CORE_OPENROUTER_API_KEY` when set; mutually exclusive with `AGENT_CORE_MODEL_API_KEY_FILE`) | Operator, with another provider |
| `AGENT_CORE_MODEL_ROUTE_CLASS` | none on OpenRouter's own address; required on every other route | Cost and cap class: `priced`, `unmetered`, or `local` ([below](#route-classes-and-caps)) | Operator, off OpenRouter's own address or to enforce a class on OpenRouter |
| `AGENT_CORE_MODEL_DAILY_CAP_USD` | none | Positive decimal USD daily cap for a `priced` route (up to 9 fractional digits, rounded down to whole nano-USD; `priced` only). Required on a `priced` route when the host registry sets no `dailyBudgetNanoUsd` | Operator, for a `priced` route |
| `AGENT_CORE_MODEL_DAILY_CALL_CAP` | none | Positive whole number of model calls per UTC day for an `unmetered` route (`unmetered` only; required when `AGENT_CORE_MODEL_ROUTE_CLASS=unmetered`) | Operator, for an `unmetered` route |
| `AGENT_CORE_MODEL_URL` | none; required for providers other than `openrouter`, `openai`, `groq`, `anthropic` | OpenAI-compatible base URL (path prefix kept, e.g. `https://models.example.com/gateway/v1`; HTTPS, or plain HTTP only to loopback e.g. `http://127.0.0.1:8000/v1`; no userinfo/query/fragment). Setting it requires `AGENT_CORE_MODEL_PROVIDER` and `AGENT_CORE_MODEL`, and it may not be another known provider's own address (`model-url-provider-mismatch`). Setting this to any address outside `https://openrouter.ai` requires `AGENT_CORE_MODEL_ROUTE_CLASS` and `AGENT_CORE_MODEL_DATA_POLICY` (single-route `AGENT_CORE_MODEL_PROVIDER=openrouter` with `AGENT_CORE_MODEL_URL=https://openrouter.ai/api/v1` still counts as OpenRouter's own address) | Operator, for a custom gateway or other provider |
| `AGENT_CORE_MODEL_PLAIN_HTTP` | none | Permits plain HTTP to one non-loopback address; must match `AGENT_CORE_MODEL_URL` exactly | Only on a trusted private network (key sent unencrypted) |
| `AGENT_CORE_OPENROUTER_DATA_COLLECTION` | `deny` | `deny` requests no storage/training ([data collection](glossary.md#data-collection)); `allow` omits it (OpenRouter only) | Leave alone (ADR 0035) |
| `AGENT_CORE_OPENROUTER_ZDR` | `true` | `true` requests [ZDR](glossary.md#zdr) per call; `false` omits it (OpenRouter only) | Leave alone |
| `AGENT_CORE_MODEL_DATA_POLICY` | none; required off OpenRouter's own URL | Declares `operator-local` or `provider-attested` ([below](#data-policy-on-another-provider)); refused on OpenRouter's own URL | Operator, when moving off OpenRouter's own URL |
| `AGENT_CORE_MODEL_RETRY_WAITS_SECONDS` | `2,5,10` | Busy-provider retry waits ([below](#retries-when-the-provider-is-busy)); shared across all routes in both single-route and multi-route mode | Leave alone unless rate limits persist |
| `AGENT_CORE_MODEL_FIRST_CONTENT_SECONDS` | `90` | Seconds before abandoning a silent model call (`5` to `900`; [below](#a-model-that-sends-nothing)) | Rarely, for slow-thinking models |
| `AGENT_CORE_MODEL_CONTEXT_TOKENS` | `128000` | Model context window (`4000` to `10000000`; [below](#how-much-history-the-model-reads)) | Operator, matching provider spec |
| `AGENT_CORE_MODEL_RESERVED_TOKENS` | `24000` | Tokens reserved for tool schemas and reply (`1000` up to window minus `2000`) | Rarely, if replies truncate or hit token limits |

**Single-route compatibility notes:** a single-route OpenRouter deployment with
`AGENT_CORE_MODEL_URL` unset or on OpenRouter's own origin
(`https://openrouter.ai`) loads as the legacy OpenRouter default without
requiring `AGENT_CORE_MODEL_ROUTE_CLASS`. If `TOKEN_AGENT_KEY_READ_SECONDS` is
also set with neither a host day budget (`host.dailyBudgetUsd` or
`host.dailyBudgetNanoUsd` in the registry) nor a route day cap
(`AGENT_CORE_MODEL_DAILY_CAP_USD`), startup stops with
`token-agent-key-ceiling-unavailable`; set a host day budget or priced route
cap, unset `TOKEN_AGENT_KEY_READ_SECONDS`, or switch to a multi-route catalogue
with a cap or `openRouterKeyCeiling: false`. Any single-route deployment using
a provider other than `openrouter`, `openai`, or `groq` requires an explicit
`AGENT_CORE_MODEL_URL` (plus `AGENT_CORE_MODEL_DATA_POLICY` and
`AGENT_CORE_MODEL_ROUTE_CLASS`).

#### Multi-route catalogue (`TOKEN_AGENT_MODEL_ROUTES_FILE` and `TOKEN_AGENT_MODEL_ROUTES`)

To serve multiple model routes side by side from one token engine, set either:

- **`TOKEN_AGENT_MODEL_ROUTES_FILE`:** an absolute path to a JSON routes
  document on disk. Sending `SIGHUP` or a signed `POST /reload` re-reads this
  file without restarting the container
  ([Change a setting](operating.md#change-a-setting)).
- **`TOKEN_AGENT_MODEL_ROUTES`:** the same JSON document passed inline as an
  environment variable.

**One source of truth (mutual exclusion):**

- Never set both `TOKEN_AGENT_MODEL_ROUTES_FILE` and
  `TOKEN_AGENT_MODEL_ROUTES`.
- Never set either alongside any single-route model setting: any non-empty
  `AGENT_CORE_MODEL*` variable except `AGENT_CORE_MODEL_RETRY_WAITS_SECONDS`,
  any `AGENT_CORE_OPENROUTER_*` variable (`AGENT_CORE_OPENROUTER_API_KEY`,
  `AGENT_CORE_OPENROUTER_DATA_COLLECTION`, `AGENT_CORE_OPENROUTER_ZDR`), or any
  defined (even empty) `OPENROUTER_BASE_URL`, `OPENAI_BASE_URL`, or
  `GROQ_BASE_URL`.
- Because catalogue prices and caps are in US dollars,
  `AGENT_CORE_USAGE_CURRENCY`, if set alongside a routes document, must be
  `USD`.

**Whole-document strict validation (`service/model-catalogue.ts`):**

The entire JSON document is checked with a strict Zod schema before anything
uses it at startup or reload. Any unknown top-level or route field is refused,
any route field whose name ends in `key` (case-insensitive) is refused by name
because keys come only from files, and validation errors report only the
setting name and field path (such as `routes[1].prices.input`), never a value.

Top-level fields:

- `version`: required positive whole number (`1` to `Number.MAX_SAFE_INTEGER`).
  On reload, a document whose `version` is lower than the currently loaded
  version is refused whole (`version-regressed`).
- `routes`: required array of `1` to `TOKEN_AGENT_MAX_MODEL_ROUTES` route
  objects (default `32`, hard ceiling `256`) with unique `id` values.

Route object fields:

| Field | Required | Rules and default |
| --- | --- | --- |
| `id` | yes | Canonical route id `<provider>/<modelId>`, 3 to 128 characters, no whitespace or control characters; must be unique in `routes` |
| `provider` | yes | Lowercase provider id (`/^[a-z0-9-]{1,64}$/`), such as `openrouter`, `openai`, `groq`, `anthropic`, or another OpenAI-compatible provider |
| `modelId` | yes | Provider model id (up to 200 characters, `/^[A-Za-z0-9._:~-]+(?:\/[A-Za-z0-9._:~-]+)*$/`). A provider or model id shaped like a key is refused when the document is read; one holding a model key the engine read, any route's, or the engine's GitHub, Jira or web-search credential, is refused at startup, in the self-check and on reload before any line names a route (`model-route-key-shaped`) |
| `class` | yes | Explicit route class (`model-route-class-required` if omitted): `priced`, `unmetered`, or `local` |
| `apiKeyFile` | yes | Absolute path (1 to 4096 characters) to a key file following the [custody rules below](#model-key-file-custody-and-rotation). Multi-route mode uses key-file-only custody; inline API keys are never accepted |
| `url` | when `provider` is not `openrouter`, `openai`, `groq`, or `anthropic` | Explicit OpenAI-compatible base URL (up to 2048 characters; `https://`, or plain `http://` only to loopback or the exact address in `plainHttp`; no credentials, query, or fragment). Required for every provider outside `openrouter`, `openai`, `groq`, and `anthropic` (no `<PROVIDER>_BASE_URL` or Mastra gateway fallback). On `anthropic`, leave it unset for the native client; a `url` sends through the OpenAI-compatible client instead ([Anthropic](#anthropic)). Another known provider's own address is refused (`model-url-provider-mismatch`) |
| `plainHttp` | no | Permits plain `http://` to one non-loopback address; must match `url` exactly |
| `api` | no | `"chat"` or `"responses"` for an operator's custom URL; Mastra's default when unset |
| `budget` | no | Optional `{ contextTokens, reservedTokens }` object (defaults to `{ contextTokens: 128000, reservedTokens: 24000 }` when omitted); when `budget` is set, both `contextTokens` (`4000`..`10000000`) and `reservedTokens` (`1000`..`10000000`) are required and must leave at least `2000` tokens for the prompt |
| `firstContentSeconds` | no | Integer `5`..`900` (default `90`) |
| `prices` | for `class: "priced"` | `{ input, cachedInput, output }` non-negative USD decimal strings per million tokens (up to 9 integer and 9 fractional digits). Forbidden for `unmetered` and `local` |
| `dailyCapUsd` | `priced` only (optional if `dailyCapNanoUsd` or host `dailyBudgetNanoUsd` is set) | Positive decimal USD daily cap string (rounded down to whole nano-USD). Mutually exclusive with `dailyCapNanoUsd`; forbidden for `unmetered` and `local` |
| `dailyCapNanoUsd` | `priced` only (optional if `dailyCapUsd` or host `dailyBudgetNanoUsd` is set) | Positive whole nano-USD daily cap (`1`..`Number.MAX_SAFE_INTEGER`). Mutually exclusive with `dailyCapUsd`; forbidden for `unmetered` and `local` |
| `dailyCallCap` | for `class: "unmetered"` | Positive whole number of model calls per UTC day (`model-route-cap-required` if missing). Forbidden for `priced` and `local` |
| `dataPolicy` | off OpenRouter's own address | ADR 0067 policy object: on `openrouter` at OpenRouter's own address (`url` unset or any HTTPS URL on `https://openrouter.ai` with no credentials), optional `dataCollection` (`"deny"` \| `"allow"`, default `"deny"`) and `zdr` (boolean, default `true`), with `class` forbidden; on `openrouter` at another `url`, `dataCollection`/`zdr` plus required `class` (`"operator-local"` \| `"provider-attested"`); on any other provider, required `class` (`"operator-local"` \| `"provider-attested"`) with `dataCollection`/`zdr` forbidden. `"operator-local"` requires `url` to be a literal loopback or private-network IP |
| `promptCaching` | no | Optional per-route prompt caching setting: `"off"` (default, sends no caching hints; providers with automatic prefix caching may still cache prompt prefixes regardless), `"auto"` (passes a scoped non-PII `promptCacheKey` on `openai` to improve cache routing without restricting provider caching to the system prompt), or `"ephemeral"` (attaches `cacheControl: { type: "ephemeral" }` strictly to the agent's instructions system message; supported only on `anthropic` routes and `openrouter` `anthropic/*` models, each without a custom `url`, and refused at route parse time elsewhere, including `anthropic` routes whose custom `url` uses OpenAI-compatible transport). Never relaxes `openrouter` `zdr` or `dataCollection: "deny"` ([Security](security.md#the-model-providers-data-policy-and-key-custody)). Toggling `promptCaching` in `TOKEN_AGENT_MODEL_ROUTES_FILE` and sending `SIGHUP` or `POST /reload` rebuilds only agents on that route |
| `openRouterKeyCeiling` | no | Boolean (default `true` on OpenRouter's own address, where `url` is unset or any HTTPS URL on `https://openrouter.ai` with no credentials; forbidden on any other route). Routes on OpenRouter's own address participate in `TOKEN_AGENT_KEY_READ_SECONDS` polling by default; set `false` to opt out |
| `enabled` | no | Boolean (default `true`). When `false`, the route stays in the catalogue as unavailable (`model-route-unavailable`) and its `apiKeyFile` is not read |

**Class, cap, and routing rules in multi-route mode:**

- **Mandatory class and cap per route:** every `priced` route must supply
  `prices` and either its own daily USD cap (`dailyCapUsd` or
  `dailyCapNanoUsd`) or a host `dailyBudgetNanoUsd` (missing both refuses
  startup or reload with `model-route-cap-required`). Every `unmetered` route
  must supply `dailyCallCap` (`model-route-cap-required` if missing). Every
  `local` route must declare `dataPolicy.class: "operator-local"` on a literal
  loopback or private-network `url` and accepts neither prices nor caps.
- **Catalogue-wide availability:** every route in the document is available to
  every agent an Agents page editor can edit, so list only routes acceptable
  for all of them.
- **One path per OpenRouter key:** OpenRouter key ceilings are keyed by the key
  file's path string (`apiKeyFile`). Give each OpenRouter key one path: using
  two paths to the same key creates separate ceilings and weakens the ceiling
  check while Postgres daily caps still bound spend.
- **No silent default route and no failover:** in `TOKEN_AGENT_REGISTRY`, bind
  each agent to a route with
  `"profile": { "model": { "provider": "<provider>", "id": "<modelId>" } }`
  (adding `"address"` only when the route sets `url`), or choose the route on
  the Agents page. An `address` with user info (a user name or password, an
  empty one included), a query or a fragment is refused, because a key belongs
  in the route's key setting or file. The registry, agent record and Agents
  page seat record schemas refuse it with `model-address-holds-credential`,
  naming the field and never the value; `AGENT_CORE_MODEL_URL` and a route's
  `url` follow the same rule with their existing setting error. The rule does
  not look for a key elsewhere in an address. In multi-route mode, agents
  without `profile.model` stay stopped rather than using a default route, and
  an agent whose route is disabled, missing, unkeyed, or failing auth never
  fails over to another route. How refusal is reported depends on the registry
  mode: Agents page mode
  emits `model-route-unavailable` or `model-route-key-unavailable`
  (`page-source-entry-refused`); `TOKEN_AGENT_REGISTRY` file mode with a routes
  document keeps affected agents stopped with `token-agent-not-started` or
  `token-agent-stopped` (`reason: "disabled"`); single-route file mode refuses
  the registry with `spec-refused`.
- **Startup tolerance on unreadable key files:** if one enabled route's
  `apiKeyFile` cannot be read at startup while at least one other enabled route
  is healthy, the engine still boots and marks only the broken route
  unavailable (`route-key-unreadable`); startup stops with
  `token-agent-no-healthy-model-route` only when zero enabled routes have a
  readable key file.

Example routes document serving two routes side by side:

```json
{
  "version": 1,
  "routes": [
    {
      "id": "groq/openai/gpt-oss-20b",
      "provider": "groq",
      "modelId": "openai/gpt-oss-20b",
      "class": "unmetered",
      "apiKeyFile": "/run/secrets/model-keys/groq_api_key",
      "dailyCallCap": 500,
      "dataPolicy": { "class": "provider-attested" }
    },
    {
      "id": "openai/gpt-6-luna",
      "provider": "openai",
      "modelId": "gpt-6-luna",
      "class": "priced",
      "apiKeyFile": "/run/secrets/model-keys/openai_api_key",
      "prices": { "input": "1.25", "cachedInput": "0.125", "output": "10" },
      "dailyCapUsd": "25",
      "dataPolicy": { "class": "provider-attested" }
    }
  ]
}
```

#### Model key file custody and rotation

`AGENT_CORE_MODEL_API_KEY_FILE` (single-route) and each route's `apiKeyFile`
(multi-route) read provider API keys directly from disk into a sealed
in-memory wrapper without placing any key in `process.env`
(`service/consumers/model-key-file.ts`). In single-route mode,
`AGENT_CORE_MODEL_API_KEY_FILE` is mutually exclusive with
`AGENT_CORE_MODEL_API_KEY` and `AGENT_CORE_OPENROUTER_API_KEY`. In multi-route
mode, every route uses `apiKeyFile` exclusively.

- **Path pinning:** the path must be absolute, with a safe basename
  (`[A-Za-z0-9][A-Za-z0-9._-]{0,127}`). After resolving symlinks, the real file
  must sit directly inside its parent folder or exactly one directory below it
  with the same basename. This supports Kubernetes projected Secret symlinks
  (`name -> ..data/name -> ..<timestamp>/name`) while refusing symlinks that
  escape the folder.
- **Open and size checks:** opened with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`
  and verified on the open file descriptor (`fstatSync`) as a regular file of
  at most `4096` bytes (matching the secret scanner's `maxSecretBytes` so any
  accepted key can always be registered before use). Trimmed content must be at
  least `16` printable non-whitespace ASCII characters; the raw read buffer is
  zeroed immediately.
- **Permissions:** accepted only when either owner-only (no group or other
  bits, such as `0400` or `0600`) or the Kubernetes projected-secret shape:
  owned by `root` (`uid 0`), group equal to the engine process's own effective
  group (never a supplementary group), with no group write/execute and no other
  bits (`root:<engine group> 0440`). On Kubernetes, keep `runAsGroup`
  equal to the pod's shared volume group (`fsGroup`) on the engine container
  and mount `run-secrets` in the engine container **only** (never in a sidecar
  such as a proxy, because every container in a pod with that shared volume
  group carries it and could read a `0440` item if it mounted the volume).
- **Automatic 30-second key-file check and recovery (`KEY_FILE_CHECK_MS`):**
  startup and every runtime refresh use the same reader, register the new key
  with the secret scanner before use, and keep retired keys redacted for the
  scanner's 60-minute monotonic window. Every 30 seconds (`KEY_FILE_CHECK_MS =
  30_000` in `service/token-agent/model-routes.ts`), the engine checks
  **every** key-file route (single-route or multi-route, OpenRouter or any
  other provider, with or without `TOKEN_AGENT_KEY_READ_SECONDS`) with zero
  model calls and zero network traffic on healthy routes (recovering a
  previously unreadable OpenRouter-native route with
  `TOKEN_AGENT_KEY_READ_SECONDS` set still runs an unpaid `GET /api/v1/key`
  ceiling read):
  - On a healthy (`ready`) route, the check is stat-only (inspecting the file's
    device, inode, and modification time) and
    re-reads only when the file stamp changes, so rotated keys (such as
    Kubernetes ExternalSecret refreshes) install in place automatically before
    the next model call, key-limit read, or probe without waiting for a `401`
    or sending a reload signal. If the file becomes temporarily unreadable, the
    currently active key stays in use.
  - On an unreadable (`key-unavailable`) route, the check retries reading the
    key file on every 30-second poll while the file exists on disk. Fixing the
    file or fixing permissions alone (for example, `chmod 0600` without
    recreating the file or changing its modification time) recovers the route
    automatically within about 30 seconds, logs
    `token-agent-model-route-recovered` (`reason: "key-file"`), and starts the
    agents bound to that route.
  - Sending `SIGHUP` or signed `POST /reload` still re-reads changed key files
    immediately (without waiting up to 30 seconds), probes any auth-failed
    route immediately, and refreshes OpenRouter key ceilings right away.

#### Model provider and key

A model key goes only to its own route's address: the provider's fixed
address, or the route's own URL when one is set. A URL on a different known
provider's own address is refused (`model-url-provider-mismatch`, below;
`service/config.ts`, `service/model-destinations.ts`). In single-route mode
the engine reads the provider and model from `AGENT_CORE_MODEL_PROVIDER` and
`AGENT_CORE_MODEL`, and falls back to `openrouter` and `openai/gpt-6-luna`
only for an `AGENT_CORE_OPENROUTER_API_KEY` sent to OpenRouter's own address.
Every other single route must set both, and startup stops with
`model-provider-required`, naming the missing settings, when either is unset:

- the key is `AGENT_CORE_MODEL_API_KEY` or `AGENT_CORE_MODEL_API_KEY_FILE`
  (the standard Compose setup passes `secrets/model_api_key` as
  `AGENT_CORE_MODEL_API_KEY`);
- `AGENT_CORE_MODEL_URL` is set;
- `OPENROUTER_BASE_URL` is off `https://openrouter.ai`.

An OpenRouter engine that ran without them used `openrouter` and
`openai/gpt-6-luna`. Keep the existing provider and configured default model to preserve behaviour. On an unclassed OpenRouter single route, agents may name their own model; a route with a declared class serves only its configured model. See
`routeRefusal` in `service/token-agent/spec.ts`.

Two more refusals apply to every route, single or in a routes document, at
startup, on reload and in the self-check:

- `model-url-provider-mismatch`: the route's address is another known
  provider's own address, such as provider `openai` with
  `https://api.groq.com/openai/v1` or `https://openrouter.ai/api/v1`. The
  check ignores case, a default port and a trailing dot in the host. Set the
  provider that owns the address, or the address of the provider you named.
- `model-route-key-shaped`: the provider or model id is shaped like a key,
  or holds a model key the engine read, any route's, or one of the engine's
  GitHub, Jira and web-search credentials. The second check
  (`admitRouteNames` in `service/token-agent/model-routes.ts`) runs at
  startup, in the self-check and on reload, before any line names a route.
  A reload reads every key file it uses before it decides: a changed
  route's, a down route's it would bring back, and a running route's that
  was rotated. It compares those with the keys the running routes send now,
  and compares again just before it publishes. A down route whose repaired
  key file holds a value a route's name holds stays down on the key file
  check too, and logs `token-agent-model-route-unavailable` once with
  `reason` `model-route-name-holds-key`. It compares only the keys the
  engine could read: a key whose file could not be read has no value to
  compare. The check compares model keys and the engine's GitHub, Jira and
  web-search credentials, which are read at start, as the log scanner
  registers them. Other credentials, such as bot and page tokens, are not
  compared; keep every credential out of route names. A key file rotated
  in place on a running route, with no reload, is installed by the key file
  check without this comparison: the route names it could match were
  published before that key existed.

#### Route classes and caps

`AGENT_CORE_MODEL_ROUTE_CLASS` declares how a route is accounted and capped
(`service/config.ts`, `service/token-agent/routes.ts`). The rule follows the
destination, not just the provider name:

- **Legacy unclassed default (OpenRouter's own address only):** when
  `AGENT_CORE_MODEL_PROVIDER` is `openrouter` (or unset, as
  [above](#model-provider-and-key)), `AGENT_CORE_MODEL_URL`
  is unset or any HTTPS URL on `https://openrouter.ai` with no credentials
  (for example `https://openrouter.ai/api/v1`), and `OPENROUTER_BASE_URL` is
  unset or on `https://openrouter.ai`, `AGENT_CORE_MODEL_ROUTE_CLASS` may be
  omitted and `TOKEN_AGENT_KEY_READ_SECONDS` polls the key by default (setting
  `AGENT_CORE_MODEL_DAILY_CAP_USD` or `AGENT_CORE_MODEL_DAILY_CALL_CAP` without
  a class is refused).
- **Every other destination requires a class:** any provider other than
  `openrouter` (such as `groq` or `openai`), any route with
  `AGENT_CORE_MODEL_URL` pointing outside `https://openrouter.ai`, or
  `openrouter` with `OPENROUTER_BASE_URL` pointing anywhere else stops startup
  with `model-route-class-required` if `AGENT_CORE_MODEL_ROUTE_CLASS` is unset.

| Class | Required settings | Forbidden settings | Daily cap and accounting |
| --- | --- | --- | --- |
| `priced` | All three `AGENT_CORE_MODEL_*_PRICE_PER_MILLION` rates, `AGENT_CORE_USAGE_CURRENCY=USD`, and either `AGENT_CORE_MODEL_DAILY_CAP_USD` or host `dailyBudgetNanoUsd` (missing both stops startup with `model-route-cap-required`) | `AGENT_CORE_MODEL_DAILY_CALL_CAP` | Exact rounded-up nano-USD charged to agent row, `_host`, and `_route:<routeId>` in `<schema>.token_agent_spend` |
| `unmetered` | `AGENT_CORE_MODEL_DAILY_CALL_CAP` (missing stops startup with `model-route-cap-required`) | `AGENT_CORE_MODEL_*_PRICE_PER_MILLION`, `AGENT_CORE_MODEL_DAILY_CAP_USD` | Charges `0` nano-USD against dollar budgets; reserves and counts every individual provider request (every step and retry) on `_route_calls:<routeId>` in `<schema>.token_agent_spend` |
| `local` | `AGENT_CORE_MODEL_DATA_POLICY=operator-local` (with literal loopback or private-network `AGENT_CORE_MODEL_URL`) | `AGENT_CORE_MODEL_*_PRICE_PER_MILLION`, `AGENT_CORE_MODEL_DAILY_CAP_USD`, `AGENT_CORE_MODEL_DAILY_CALL_CAP` | Holds nothing in `token_agent_spend`, charges `0` nano-USD, records full token and call counts |

Every rate and cap is supplied by the operator; sample prices are never built
in as defaults. A per-token billed external provider should run as `priced`
with operator-supplied USD rates and a daily dollar cap rather than
`unmetered`. On any classed single route, an agent profile's model ID must
match the host's configured `AGENT_CORE_MODEL` (Agents page mode refuses the
entry with `model-route-unavailable`; single-route `TOKEN_AGENT_REGISTRY` file
mode refuses the registry with `spec-refused`).

For known native providers without `AGENT_CORE_MODEL_URL` (or route `url` in a
routes document), the engine pins fixed base URLs in code (`openrouter`:
`https://openrouter.ai/api/v1`, `openai`: `https://api.openai.com/v1`, `groq`:
`https://api.groq.com/openai/v1`, `anthropic`: `https://api.anthropic.com/v1`)
and refuses startup if ambient `OPENAI_BASE_URL`, `GROQ_BASE_URL` or
`ANTHROPIC_BASE_URL` conflicts with the route's destination (in multi-route
mode, any of them set at all stops startup). Any provider outside those four
requires an explicit URL (`AGENT_CORE_MODEL_URL`
in single-route mode, or `url` in a routes document), and
`service/consumers/model.ts` refuses to send (`model-destination-refused`)
without either an explicit URL or a fixed provider address rather than falling
back to `<PROVIDER>_BASE_URL` or Mastra's gateway URL builder. OpenRouter
attribution headers and `providerOptions.openrouter` are never constructed for
providers other than `openrouter` (such as `groq` or `openai`); if a route uses
`openrouter` with a custom URL or non-OpenRouter `OPENROUTER_BASE_URL`, it still
constructs OpenRouter attribution headers and any retained OpenRouter routing
options alongside its declared data policy.

#### Anthropic

`anthropic` is one more provider an operator can choose for a route; nothing
defaults to it. Without a `url` (or `AGENT_CORE_MODEL_URL`), a route sends to
`https://api.anthropic.com/v1/messages` through Mastra's native Anthropic
client. That client reports each call's input, cached input and output tokens,
so a `priced` route's daily cap fills with real counts, and `promptCaching:
"ephemeral"` puts one cache breakpoint on the agent's instructions (a prompt
under the model's minimum cacheable length, which Anthropic's prompt caching
page lists, is sent uncached). The key is
the route's own key file, sent as `x-api-key`; an `ANTHROPIC_API_KEY` in the
engine's environment is never read, and an `ANTHROPIC_BASE_URL` stops startup
as above. A route with a `url` on Anthropic's address uses its
OpenAI-compatible endpoint instead, which Anthropic describes as a testing aid:
no prompt caching there. A priced route in a routes document:

```json
{ "id": "anthropic/claude-haiku-5-5", "provider": "anthropic", "modelId": "claude-haiku-5-5",
  "apiKeyFile": "/run/secrets/model-keys/anthropic_api_key", "class": "priced",
  "prices": { "input": "<input>", "cachedInput": "<cached input>", "output": "<output>" },
  "dailyCapUsd": "<cap>", "dataPolicy": { "class": "provider-attested" }, "promptCaching": "ephemeral" }
```

The prices are yours, read from Anthropic's pricing page
(`https://platform.claude.com/docs/en/about-claude/pricing`) for the model on
the day you set them; the engine carries none. `cachedInput` is the
cache-read price. A cache write is charged at the `input` price, which is lower
than Anthropic charges for it, so a day with many first calls counts a little
under the bill. Set `dataPolicy.class` to `provider-attested` only after the
person responsible has read Anthropic's commercial terms
(`https://www.anthropic.com/legal/commercial-terms`) and the data-retention
settings of the account that issued the key
([below](#data-policy-on-another-provider)).

#### Data policy on another provider

OpenRouter's `AGENT_CORE_OPENROUTER_*` options are accepted only when
`AGENT_CORE_MODEL_PROVIDER` is `openrouter`, and satisfy the data-policy check
on their own only when sending to `https://openrouter.ai` (with
`AGENT_CORE_MODEL_URL` and `OPENROUTER_BASE_URL` unset or set to that URL;
Mastra uses `OPENROUTER_BASE_URL` verbatim so empty counts as another address,
and leading/trailing spaces fail startup). Every other route requires
`AGENT_CORE_MODEL_DATA_POLICY`
(ADR 0067); missing
or invalid values stop startup naming `AGENT_CORE_MODEL_DATA_POLICY`.

| Value | Use for | What the operator vouches for | What the service checks | What it does not prove |
| --- | --- | --- | --- | --- |
| `operator-local` | Self-hosted model on same host or private network | No third party receives traffic | `AGENT_CORE_MODEL_URL` is a literal loopback or private-network IP (hostnames refused because DNS can change) | That the target stores or forwards nothing |
| `provider-attested` | Provider API (e.g. `AGENT_CORE_MODEL_PROVIDER=groq` or `openai`) or public gateway | The workspace operator, not Rocket.Chat or agent-core, attests that this provider account's contract and settings meet the organization's retention and training rules | Exact string `provider-attested` only (no policy field sent on non-`openrouter` providers; published on Engine Setup in `setup.modelRoutes`) | That account settings match or stay unchanged |

#### A model that sends nothing

A model call that emits no text, reasoning, or tool call (keepalives and
metadata excluded) within `AGENT_CORE_MODEL_FIRST_CONTENT_SECONDS` (90 s
default, not yet tuned on measured times) is retried once per step; if still
silent, the run ends with "I stopped: model did not start". No further retries
run for that step after that retry (busy-provider waits still apply on busy
responses).

#### How much history the model reads

Prompt budget is context window minus reserve (104,000 tokens default). When
earlier turns exceed it, the oldest turns (tool call + result together) are
omitted from the prompt, and the cut point is stored with the thread; those
older turns stay stored for citation checks and retention sweeps. A question +
instructions exceeding the budget alone fails before any model call with "I
stopped: question too long".

#### Retries when the provider is busy

On HTTP 429, 5xx, or an OpenRouter 200 carrying an error, the service waits and
retries per model [step](glossary.md#step)
(ADR 0051):

- Up to 10 comma-separated waits of `0` to `60` s (decimals like `0.5` allowed;
  `none` disables).
- `Retry-After` may lengthen a wait up to Mastra's 30 s cap (defaults wait at
  most 17 s/step without it, 90 s with it), always bounded by the run deadline.
- Retries are shared with Mastra's 4xx history/prefill/file repairs (other 4xx
  fail immediately).

### Limits and timing

#### Run limits per agent

A research agent may need minutes per question where a weather bot needs
seconds. An agent's registry entry may set `runLimits`:

```json
"runLimits": { "deadlineSeconds": 600, "maxSteps": 40, "partialOnTimeout": true }
```

- `deadlineSeconds` and `maxSteps` are each optional. Unset, the agent uses
  the host's `AGENT_CORE_RUN_DEADLINE_SECONDS` and `AGENT_CORE_MAX_STEPS`.
- The host values are the ceiling. A larger value is accepted and runs at the
  ceiling, and the agent's `about_me` says so in a plain note. Raising the
  ceiling later lets the agent's own value run with no edit to the agent.
- `partialOnTimeout` (default `true`): when the deadline or step limit stops a
  run that already called a tool or wrote text, the engine makes one more
  model call with no tools, at most 800 output tokens and at most 30 seconds,
  and posts what the run found so far under `Unfinished:`. That call counts
  against the same spend caps and turn hold as any other. Its time is part
  of the agent's own time limit, the budget for the run's model and tool
  work, never on top of it: the main run stops up to 30 seconds (a quarter of
  the limit at most) sooner, so the wrap-up fits in what is left. As for any
  run, work that ignores the stop may take up to 10 seconds more before the
  engine gives up on it, and posting the reply, with its retries, comes after
  the budget. An agent under 4 seconds gets no wrap-up. If the call is
  refused, fails or runs out of time, the person gets the plain timeout line
  alone. Set it to `false` to post only that line.
- Every run of the agent uses these limits: a live question, Retry,
  catch-up after a restart, and a run that resumes after an approval card.

A customer administrator cannot set these from Rocket.Chat yet: the Agents
page field comes in a later release. Until then the operator sets them in the
registry file.

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `AGENT_CORE_MAX_STEPS` | `40` | Max [steps](glossary.md#step) per question (`1` to `200`): every agent's default and the most its own `runLimits.maxSteps` may use ([below](#run-limits-per-agent)) | Rarely |
| `AGENT_CORE_RUN_DEADLINE_SECONDS` | `240` | [Run deadline](glossary.md#run-deadline) (`5` to `1800`): every agent's default and the most its own `runLimits.deadlineSeconds` may use ([below](#run-limits-per-agent)) | Rarely |
| `AGENT_CORE_MAX_CONCURRENT_RUNS` | `4` (legacy, unused by token engine) | Validated by `service/config.ts` (`1` to `32`) only for legacy library code; the token engine (`service/token-agent/main.ts`) uses `registry.host.maxInFlight` (default `4`), `maxInFlightPerAgent` (default `2`), and `maxQueuedPerAgent` (default `4`) instead | Leave alone |
| `AGENT_CORE_USER_MAX_RUNNING` | `2` | Max running/waiting questions per person (`1` to run slots) | Operator, on team lead request |
| `AGENT_CORE_USER_MAX_PER_HOUR` | `20` | Per-person hourly limit (`0` to `10000`; `0` refuses before counting; ADR 0039) | Operator, on team lead request |
| `AGENT_CORE_USER_MAX_PER_DAY` | `100` | Per-person daily limit (`0`, or hourly limit to `100000`) | Operator, on team lead request |
| `AGENT_CORE_EVAL_USER_ID` | none | Automated test user ID receiving the two eval limits below | Test deployments only |
| `AGENT_CORE_EVAL_USER_MAX_PER_HOUR`, `AGENT_CORE_EVAL_USER_MAX_PER_DAY` | `300`, `1500` | Test user hourly/daily limits (require `AGENT_CORE_EVAL_USER_ID`) | Leave alone |
| `AGENT_CORE_DRAIN_SECONDS` | `365` (legacy compatibility only) | Legacy compatibility setting validated by `service/config.ts` (`0` to `3600`) for uncalled library code (`service/server.ts` / `service/drain.ts`); **not used** by `service/token-agent/main.ts` ([below](#the-drain-default)) | Leave alone |
| `AGENT_CORE_OWNERSHIP_CHECK_SECONDS` | `10` | Ownership lock check/retry interval (`1` to `60`; [Running one copy](operating.md#running-one-copy)) | Leave alone |
| `AGENT_CORE_OWNERSHIP_TIMEOUT_SECONDS` | `60` | Stale lock timeout (`3` to `600`, >= 3 checks; [below](#the-ownership-timeout)) | Leave alone |
| `AGENT_CORE_ROCKETCHAT_WEB_HOST` | none | Exact lower-case HTTPS hostname of Rocket.Chat for clickable listed-room permalinks (ADR 0037, ADR 0053). Never called by the service | Operator, when enabling room reading |
| `AGENT_CORE_ROOM_CALLS_PER_QUESTION` | `6` | Max listed-room calls per question (`1` to `12`; [Reading listed rooms](security.md#reading-listed-rocketchat-rooms)) | Operator |
| `AGENT_CORE_ROOM_MESSAGES_PER_QUESTION` | `6000` | Max scanned room messages per question (`1` to `20000`; [Reading listed rooms](security.md#reading-listed-rocketchat-rooms)) | Operator |
| `TOKEN_AGENT_ROOM_VERIFIED_VERSIONS` | `8.9,9.0,9.1,9.2` | Comma-separated `major.minor` Rocket.Chat server versions verified to carry team, ABAC, federation, and encryption fields on `rooms.info` (`service/token-agent/room-read.ts`) | Operator, after verifying a newer Rocket.Chat minor release |

#### The drain default

`AGENT_CORE_DRAIN_SECONDS` (legacy default 365 s: 10 s admission + 240 s run
deadline + 115 s reply window, plus 10 s closing allowance in `service/drain.ts`)
is parsed by `service/config.ts` only for uncalled legacy library code
(`service/server.ts` / `service/drain.ts`). The token engine
(`service/token-agent/main.ts`) does **not** use `AGENT_CORE_DRAIN_SECONDS` or
`service/drain.ts`: on stop it immediately aborts in-flight answers, waits up
to 15 seconds per agent presence (`createLifecycle(15_000)`) for aborted work
to settle, then awaits token-state persistence, flushes usage writes, and
releases the ownership lock without a forced-exit watchdog
([Stopping](operating.md#how-long-it-waits)).

#### The ownership timeout

Takeover finishes within timeout + 2 checks after the old copy freezes or drops;
idle open transactions end after this timeout, and a new owner terminates old
sessions blocking its fence after one check.

### Retention

[Retention](glossary.md#retention-and-sweep) controls how long data stays
before hourly sweeps delete it:

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `AGENT_CORE_MEMORY_RETENTION_DAYS` | `30` | Host default and upper ceiling for idle thread memory in days (`1` to `365`; Mastra [prune backstop](glossary.md#prune-backstop) uses 2x). Each token agent may set a shorter `memoryRetentionDays` (or Agents page `memory.retentionDays`, `0` to `3650`, capped at this ceiling; `0` turns conversation memory off for that agent; conversation memory only, while working files, votes, quality rollups, and the access ledger keep their own retention) | Operator |
| `AGENT_CORE_VOTES_RETENTION_DAYS` | `max(AGENT_CORE_MEMORY_RETENTION_DAYS, 90)` | Host retention for answer votes in days (`1` to `3650`, ASCII digits only; upgrade note: before ADR 0078 votes followed `AGENT_CORE_MEMORY_RETENTION_DAYS`, so set this to that value to keep the old period); `votesSweeper` prunes `agent_core_votes` at `N` days and hourly vote clicks past 1 hour, while `qualitySweeper` prunes `agent_core_vote_triage` at `N + 7` days and daily quality/capability rollups at 400 days (ADR 0078). With `TOKEN_AGENT_ADMIN_MODE` `hybrid` or `postgres-primary`, the first start imports this value as the retention and its ceiling, and the stored value wins after that, so a later change here does nothing. Read the effective value with `GET /v1/admin/quality/retention`. An operator changes it with `PUT /v1/admin/quality/retention`, an `operator:admin` token and the `If-Match` revision, sending `days`, `maxDays` (the ceiling), and `minDays` (an optional floor, `null` to remove it). A call that lowers one of these and raises another is refused `mixed-change`, so send it as two calls. Any change to the floor, up or down, counts as a raise, so send it apart from a shorter `days`. A Rocket.Chat administrator may set `days` between the floor and the ceiling and may not change either bound | Operator; a Rocket.Chat administrator within the operator's bounds in an admin mode |
| `AGENT_CORE_LEDGER_RETENTION_DAYS` | `365` | [Access ledger](glossary.md#access-ledger) retention in days (`1` to `3650`); `ledgerSweeper` sweeps expired rows across all agents in the schema at startup and hourly, skipping overlapping ticks and stopping cleanly before lock, storage, and pool close (ADR 0047) | Operator |
| `AGENT_CORE_LESSONS_MAX` | `30` | Maximum active behavioural lessons per scope bucket per agent (`1` to `100`, ASCII digits only; ADR 0084). Near-duplicates merge atomically under per-bucket advisory locks before counting against the cap; oldest unused auto-learned lessons evict first when full. Invalid values stop startup with `setting-invalid: AGENT_CORE_LESSONS_MAX` | Operator |
| `AGENT_CORE_LESSONS_TTL_DAYS` | `90` | Idle expiry in days (`1` to `3650`, ASCII digits only) for unused agent lessons; `lessonsSweeper` deletes expired rows at startup and hourly. Invalid values stop startup with `setting-invalid: AGENT_CORE_LESSONS_TTL_DAYS` | Operator |
| `AGENT_CORE_LESSONS_TOKEN_BUDGET` | `600` | Maximum prompt tokens (`128` to `4096`, ASCII digits only) spent on the injected quoted-notes lessons block per turn, counted by Mastra's `TokenLimiterProcessor`. Invalid values stop startup with `setting-invalid: AGENT_CORE_LESSONS_TOKEN_BUDGET` | Operator |

### Token engine options (relay, Agents page, connectors, files, and key ceiling)

All optional `TOKEN_AGENT_*` settings are read in `service/token-agent/main.ts`:

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `TOKEN_AGENT_RELAY_UPDATE_URL` | none | Signed `POST /update` URL of the token relay app. When set, answers update live in place with progress steps, checked drafts, and UiKit blocks (falling back to a new plain-text message with no buttons if the final relay update fails); when unset, answers update via plain-text `chat.update` through each agent's bot token with no buttons and no new-message fallback (`chat.update` failures return HTTP 502 for delivery retry) | Operator, when enabling live updates |
| `TOKEN_AGENT_RELAY_NOTIFY_URL` | derived from `TOKEN_AGENT_RELAY_UPDATE_URL` (when ending in `/update`), else none | Optional signed `POST /notify` URL of the Agent Core relay app (`0.1.3` or later) for private room hints after live mentions or DMs in unallowed rooms and, with relay `0.2.2` or later, private queued, busy and question-limit notices after live mentions. Relay `0.5.0` also shows private notices for questions answered in a direct message or requiring one (`service/token-agent/relay-notify.ts`). When unset, derived from `TOKEN_AGENT_RELAY_UPDATE_URL` by replacing its trailing `/update` with `/notify`. When `TOKEN_AGENT_RELAY_UPDATE_URL` is set, an explicit notify URL must share its exact origin or startup stops with `token-agent-relay-notify-url-invalid`. When `TOKEN_AGENT_RELAY_UPDATE_URL` is unset (live answer updates disabled), an explicit HTTP(S) notify URL with a path is accepted on its own, and `/asker-roles` derives from it if `TOKEN_AGENT_RELAY_ROLES_URL` is unset | Operator, when overriding the derived `/notify` URL or enabling room hints without live updates |
| `TOKEN_AGENT_RELAY_ROLES_URL` | derived from `TOKEN_AGENT_RELAY_UPDATE_URL` (trailing `/update` -> `/asker-roles`), else from `TOKEN_AGENT_RELAY_NOTIFY_URL` (trailing `/notify` -> `/asker-roles`), else none | Optional signed `POST /asker-roles` URL of the Agent Core relay app (`0.1.4` or later) used to read an asker's roles when bot-token `users.info` omits them (`service/token-agent/relay-roles.ts`). When set explicitly, must be an HTTP(S) URL with a path sharing the exact origin of `TOKEN_AGENT_RELAY_UPDATE_URL` and `TOKEN_AGENT_RELAY_NOTIFY_URL` whenever either is set, or startup stops with `token-agent-relay-roles-url-invalid`. Whenever configured (explicitly or derived), it is mandatory and never bypassed by `TOKEN_AGENT_MISSING_ROLES_POLICY` | Operator, when overriding the derived `/asker-roles` URL |
| `TOKEN_AGENT_MISSING_ROLES_POLICY` | `allow-without-roles` (only when no relay roles URL is set) | Standalone fallback when neither `users.info` returns `roles` nor any relay roles URL is configured (`service/token-agent/relay-roles.ts`): `allow-without-roles` (default, logs a loud startup warning that guests and REST bots go unfiltered) or `refuse` (fail closed with `asker-roles-unavailable`). Any other non-empty value stops startup with `setting-invalid: TOKEN_AGENT_MISSING_ROLES_POLICY`. Never bypasses a configured relay roles URL | Operator, on relay-less deployments |
| `TOKEN_AGENT_RELAY_APP_ID` | none | Rocket.Chat app ID of the installed Agent Core relay app; required together with a working configured `TOKEN_AGENT_RELAY_UPDATE_URL` for Retry, thumbs vote, and approval card buttons (plain-text delivery renders no buttons) | Operator, alongside the relay app |
| `TOKEN_AGENT_PERSON_KEY_FILE` | derived from relay secret | Optional key [secret file](#token-engine-secret-files) that never leaves the engine host, keeping per-person `userKey` hashes in the question log and votes separate from `relay_secret` (`service/token-agent/custody.ts`) | Operator |
| `TOKEN_AGENT_CONNECTORS_FILE` | none | Path to the operator connector registry JSON file managed by `node /app/service/connectors/command.ts` ([Connectors](connectors.md)). The engine also reads its drop file (`<file>.drops.json`) and the credential fingerprint key the CLI creates beside it (`<file>.key`): mount and back up the file's whole directory. When unset, no connector tools run (`service/token-agent/connectors.ts`) | Operator, to enable MCP connectors |
| `TOKEN_AGENT_CONNECTOR_SECRETS_DIR` | none | Directory where `file:<name>` connector secret references resolve (required if any approved connector uses `file:`) | Operator, with `file:` connector secrets |
| `TOKEN_AGENT_WORKSPACE_ROOT` | none (off) | Turns on agent files and approval cards (ADR 0070): each agent that ticks Files (`workspace_files`, off by default) keeps files for each conversation and a shared folder for each room, as far as its connector data zone allows. An absolute, existing directory the engine's user owns, not writable by group or others, never a symlink. Needs `TOKEN_AGENT_RELAY_UPDATE_URL`, `TOKEN_AGENT_RELAY_APP_ID`, and the Agent Core relay app (`0.1.5` or later) installed first; otherwise startup stops with `setting-invalid: TOKEN_AGENT_WORKSPACE_ROOT`. Include the `agent_files` volume in host backups alongside Postgres | Operator, to give agents files |
| `TOKEN_AGENT_APPROVAL_EXPIRY_HOURS` | `24` | Whole hours (`1` to `720`) an approval card stays open, and how long "Approve for this thread" lasts. Never longer than `AGENT_CORE_MEMORY_RETENTION_DAYS` x 24, or startup stops: a card must not outlive the paused answer it continues | Operator |
| `TOKEN_AGENT_APPROVAL_PREVIEW_BYTES` | `1500` | Whole bytes (`100` to `4000`) of a save's content an approval card shows; each side of an edit shows half (`750` at the default). The cap keeps a card under Rocket.Chat's message limits | Operator |
| `TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES` | `3072` | Whole bytes (`1024` to `4000`) of a connector call's rendered arguments an approval card may show; a larger call is refused with `too-large-to-show`, never cut (ADR 0072). Read at startup when Files, connector actions or personal sign-in (`TOKEN_AGENT_OAUTH_REDIRECT_URL`) is on: a value outside the bounds stops startup with a `SettingError` (`TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES must be a whole number from 1024 to 4000`). Used by connector cards while `TOKEN_AGENT_CONNECTOR_ACTIONS` is `true`. With personal sign-in on and connector actions off, a personal connector runs only its `free-read` tools and shows no card, but the size is still checked; `TOKEN_AGENT_APPROVAL_EXPIRY_HOURS` is not read then | Operator |
| `TOKEN_AGENT_CONNECTOR_ACTIONS` | `false` | `true` opens every listed connector tool with usable arguments at its live class behind approval cards ([Connector actions and approval cards](connectors.md#connector-actions-and-approval-cards)). Requires `TOKEN_AGENT_RELAY_UPDATE_URL` and `TOKEN_AGENT_RELAY_APP_ID` (never `TOKEN_AGENT_WORKSPACE_ROOT`) and checks `TOKEN_AGENT_APPROVAL_EXPIRY_HOURS` against memory retention. Values other than `true`, `false`, or empty stop startup; `false` or unset keeps connectors read-only | Operator, after reviewing connector classes and policies |
| `TOKEN_AGENT_WORKSPACE_MAX_MB` | `500` | Whole megabytes (`1` to `10240`) one room may hold for one agent: its shared folder and every conversation's files together | Operator |
| `TOKEN_AGENT_WORKSPACE_MAX_INODES` | `10000` | Whole files and folders (`100` to `1000000`) one room may hold for one agent across `_room` and all thread folders (`service/workspace/config.ts`) | Operator |
| `TOKEN_AGENT_WORKSPACE_MAX_READ_MB` | `10` | Whole megabytes (`1` to `100`): the largest file an agent's file read takes or its search looks in; larger ones are refused. The default matches the 10 MiB every other source's text is held to | Operator |
| `TOKEN_AGENT_WORKSPACE_RETENTION_DAYS` | `30` | Whole days (`1` to `3650`) a conversation's files are kept after their last use; the hourly sweep removes older ones. A room's shared folder is never swept | Operator |
| `TOKEN_AGENT_SANDBOX_URL` | none (off) | Operator-fixed address of the sibling `sandbox-runner` (`unix:/absolute/path` or `http://host[:port]`; never chosen by a request or model; ADR 0071). Requires `TOKEN_AGENT_WORKSPACE_ROOT` (which requires `TOKEN_AGENT_RELAY_UPDATE_URL` and `TOKEN_AGENT_RELAY_APP_ID`) and `TOKEN_AGENT_SANDBOX_SECRET_FILE`; unset or empty leaves command execution off and binds no command tool | Operator, to enable sandboxed commands |
| `TOKEN_AGENT_SANDBOX_SECRET_FILE` | required when `TOKEN_AGENT_SANDBOX_URL` is set | Absolute path to the sealed shared secret file (`>= 32` characters, matching `SANDBOX_RUNNER_SECRET_FILE`) from which directional request and response HMAC keys are derived (`service/sandbox-runner/secret.ts`) | Operator, alongside `TOKEN_AGENT_SANDBOX_URL` |
| `TOKEN_AGENT_SANDBOX_INTERNET_CEILING` | `none` | Maximum internet access for commands and browser sessions. Use `none`, `allow-list` or `full`. Compose sets this and the runner maximum together from `SANDBOX_INTERNET_MAX`. The lower of the engine limit and the signed runner report applies. | Operator |
| `TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE` | none | Optional absolute path to a text file of hosts agents may list, one host or `*.` wildcard per line (`#` comments and blank lines ignored, at most 1,000 entries and 64 KiB). When set, every exact host on an agent's `allowList` must be on it or under one of its wildcards. A wildcard on an agent's list is allowed only when the same wildcard is in this file, so only the operator decides how wide a suffix is. It limits only the names admins may list: it does not bound an agent set to `full`. A path that is not a regular file, a file over 64 KiB, a line that is not a public DNS name, or the setting without `TOKEN_AGENT_SANDBOX_URL` stops startup with `setting-invalid: TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE` | Operator |
| `TOKEN_AGENT_SANDBOX_IO_MODE` | `bind` | How a command's box reaches the agent's files: `bind` (the Docker runner mounts the same host folder) or `pvc` (the Kubernetes runner, ADR 0080, shares the files volume; the engine hands it a run folder by id and pauses a room whose box it cannot confirm stopped, see [Sandboxed commands](operating.md#sandboxed-commands-opt-in)). Anything else stops startup with `setting-invalid: TOKEN_AGENT_SANDBOX_IO_MODE`. A Docker runner answers every `pvc` command as `runner-failed` | Platform team, with the Kubernetes runner |
| `TOKEN_AGENT_COMMAND_TIMEOUT_SECONDS` | `30` | Whole seconds (`1` to `300`; `1` to `50` in `pvc` mode, inside the Kubernetes box's 60-second wall) a single sandboxed command may run; engine RPC timeout is `(timeoutSeconds + 25) * 1000` ms, or `(60 + 25) * 1000` ms in `pvc` mode | Operator |
| `TOKEN_AGENT_COMMAND_MAX_OUTPUT_BYTES` | `65536` | Whole bytes (`4096` to `524288`) per output stream (`stdout` / `stderr`) kept for the model; engine RPC response cap is `12 * maxOutputBytes + 4096` bytes | Operator |
| `TOKEN_AGENT_CONNECTOR_RELIST_MINUTES` | `15` | Whole minutes (`1` to `1440`) between periodic re-listings of approved connectors | Operator |
| `TOKEN_AGENT_PERSONAL_SWEEP_MAX_USERS` | `5` | Whole number (`1` to `100000`) of people the hourly leaver sweep may sign out of their personal connectors at once ([Personal connector tokens](connectors.md#personal-connector-tokens), `service/connectors/personal-tokens.ts`). The count includes the people it signed out in the last 24 hours who have not signed in again. When a sweep finds more leavers than this, or more than `TOKEN_AGENT_PERSONAL_SWEEP_MAX_PERCENT`, it signs out nobody, logs `personal-token-sweep-breaker` and counts as a failed sweep on `agent_core_personal_token_sweep_failures`; a single leaver never trips it. Read at startup: an invalid value stops startup with `setting-invalid: TOKEN_AGENT_PERSONAL_SWEEP_MAX_USERS` | Operator, on an install where more people leave at once |
| `TOKEN_AGENT_PERSONAL_SWEEP_MAX_PERCENT` | `10` | Whole percent (`1` to `100`) of the people holding personal connector tokens that the same sweep may sign out at once, counted the same way; above it, the sweep signs out nobody as above. Read at startup: an invalid value stops startup with `setting-invalid: TOKEN_AGENT_PERSONAL_SWEEP_MAX_PERCENT` | Operator |
| `TOKEN_AGENT_OAUTH_REDIRECT_URL` | none (off) | Turns on personal sign-in ([Personal connector tokens](connectors.md#personal-connector-tokens)): the relay app's confirm page, `https://<site>/api/apps/public/<relay app id>/oauth-callback`, which each provider must list as a redirect address. An `https` URL with no query or fragment. Needs `TOKEN_AGENT_ADMIN_KEK_FILE`, `TOKEN_AGENT_CONNECTORS_FILE`, `TOKEN_AGENT_RELAY_UPDATE_URL`, `TOKEN_AGENT_RELAY_APP_ID` and the Agent Core relay app. Missing required settings stop startup with `setting-invalid: TOKEN_AGENT_OAUTH_REDIRECT_URL`. Relay `0.1.8` supports sign-in. The Allow, Disconnect and Share buttons and the two room notices need relay `0.5.0` or later. With it on, a personal connector's tools run only for the asker, in the asker's own direct message with the agent, and a question from a person who signed in, asked in a channel or private group, moves to that direct message ([Where answers go](connectors.md#personal-connector-tokens)) | Operator, to let people connect their own accounts |
| `TOKEN_AGENT_OAUTH_STATE_TTL_SECONDS` | `600` | Whole seconds (`60` to `3600`) a sign-in link works | Operator |
| `TOKEN_AGENT_PERSONAL_TOKEN_MAX_DAYS` | `90` | Whole days (`1` to `365`) a person's sign-in to a personal connector lasts, counted from when they signed in, however often the engine refreshed the token since ([Personal connector tokens](connectors.md#personal-connector-tokens), `service/connectors/personal-tokens.ts`). At the first call after that, the engine ends the sign-in as `max-age` and erases it, and the person signs in again. Read at startup, whether or not personal sign-in is on: an invalid value stops startup with `setting-invalid: TOKEN_AGENT_PERSONAL_TOKEN_MAX_DAYS` | Operator, to make people sign in again sooner or later |
| `TOKEN_AGENT_PERSONAL_SHARE_MINUTES` | `60` | Whole minutes (`0` to `1440`) a "Share in this room" button works after an answer that may use a person's own sign-in moved to their direct message ([Personal connector tokens](connectors.md#personal-connector-tokens), `service/token-agent/personal-share.ts`). The button works once, for the asker only. `0` turns Share off for the install: answers still move to the direct message, but no button is posted, and a click on a button posted earlier is refused. Share also needs `TOKEN_AGENT_RELAY_APP_ID` and `TOKEN_AGENT_RELAY_UPDATE_URL`, which personal sign-in already requires, and the Agent Core relay app `0.5.0` or later. Read at startup, whether or not personal sign-in is on: unset or empty uses `60`, and anything that is not a whole number from `0` to `1440` stops startup with `setting-invalid: TOKEN_AGENT_PERSONAL_SHARE_MINUTES` | Operator, to give people more or less time to share an answer, or to turn Share off |
| `TOKEN_AGENT_MODEL_ROUTES_FILE` | none | Absolute path to a JSON multi-route catalogue (1 to `TOKEN_AGENT_MAX_MODEL_ROUTES` routes, default `32`, max `256`; hot-reloaded on `SIGHUP` or signed `POST /reload`; [Multi-route catalogue](#multi-route-catalogue-token_agent_model_routes_file-and-token_agent_model_routes)). Mutually exclusive with `TOKEN_AGENT_MODEL_ROUTES` and single-route `AGENT_CORE_MODEL_*` settings | Operator, for multi-route deployments |
| `TOKEN_AGENT_MODEL_ROUTES` | none | Inline JSON multi-route catalogue (same strict schema and mutual-exclusion rules as `TOKEN_AGENT_MODEL_ROUTES_FILE`) | Operator, for static inline routes |
| `TOKEN_AGENT_KEY_READ_SECONDS` | none (off) | Whole seconds (`5` to `86400`) for reading OpenRouter's `GET https://openrouter.ai/api/v1/key` limit at start and on a timer (`service/token-agent/key-ceiling.ts`). Applies only to OpenRouter's own address (`url` unset or any HTTPS URL on `https://openrouter.ai` with no credentials, with `openRouterKeyCeiling` not set to `false`; in multi-route mode, one ceiling poller per distinct OpenRouter key file path, so give each key one path; capped at host `dailyBudgetNanoUsd` or the sum of those member routes' daily USD caps; missing a cap stops startup or refuses a routes reload with `token-agent-key-ceiling-unavailable`). When no enabled route polls OpenRouter, startup logs `token-agent-key-ceiling-skipped` (`reason: "no-openrouter-route"`), sends zero OpenRouter requests, and relies on Postgres caps alone | Operator, on hosts with budgeted OpenRouter routes |
| `TOKEN_AGENT_KEY_READ_GRACE_SECONDS` | `30` | Whole seconds (`0` to `300`) to keep an OpenRouter key open across transient `/key` failures measured from the last good read (`0` pauses immediately). Format (`0` to `300`) is always validated at startup; the tie requiring any non-zero grace to be at least `2 * TOKEN_AGENT_KEY_READ_SECONDS` is enforced only when OpenRouter key polling runs (ignored on non-OpenRouter routes) | Operator |
| `TOKEN_AGENT_PAGE_URL` | none | Rocket.Chat workspace base URL for Agents page management. When set, the host reads agent definitions from the page and reports host status back (`service/token-agent/page-source.ts`) | Operator, for Agents page mode |
| `TOKEN_AGENT_PAGE_ENGINE_ID`, `TOKEN_AGENT_PAGE_WORKSPACE_ID`, `TOKEN_AGENT_PAGE_TOKEN_FILE` | required when `TOKEN_AGENT_PAGE_URL` is set | Engine identifier, workspace identifier, and bearer token [secret file](#token-engine-secret-files) used for Agents page reads and reports | Operator, for Agents page mode |
| `TOKEN_AGENT_PAGE_READS_PER_MINUTE` | `60` | Base-10 whole-number (`/^[0-9]+$/`) page read budget (`6` to `180` reads/min, default `60` when unset or empty; non-canonical values such as `1e1`, `6.0`, or `+60` stop startup with `setting-invalid: TOKEN_AGENT_PAGE_READS_PER_MINUTE`) shared across head checks, records, and claim listings (`service/seats/read-budget.ts`) | Operator |
| `TOKEN_AGENT_PAGE_REPORT_MS` | `30000` | Milliseconds (`>= 100`) between periodic status reports to the Agents page | Leave alone |
| `TOKEN_AGENT_PAGE_REPORT_TIMEOUT_MS` | `10000` | Whole milliseconds (`1000` to `60000`) for background Agents page report and connector-definition writes, keeping head and version reads at `2000` ms (`service/seats/transport.ts`). Invalid values stop startup with `setting-invalid: TOKEN_AGENT_PAGE_REPORT_TIMEOUT_MS` | Operator, if background page writes need a different timeout |
| `TOKEN_AGENT_ROOM_CEILING` | No limit | List 1 to 500 distinct room IDs separated by commas. The top-level `roomCeiling` array in `TOKEN_AGENT_REGISTRY` takes precedence. This limits every agent's answers in channels and groups and its public channel reads. It leaves direct messages alone. An empty string or array stops startup. With the admin API on, removing this setting keeps the last list until an administrator clears it. [Change or migrate the limit](operating.md#host-room-limit). | Operator |
| `TOKEN_AGENT_CLAIMED_TOKENS_DIR`, `TOKEN_AGENT_CLAIM_PRIVATE_KEY_FILE` | none | For one-time token handover from the Agents page, provide a `0700` directory and a separate PKCS#8 RSA [secret file](#token-engine-secret-files) per engine (3072 bits minimum, 4096 recommended). The directory holds `0600` `<seatId>.token` and temporary `<seatId>.ack` files. Startup clears leftover `.*.tmp` files. Claiming needs no room setting. Set `host.dailyBudgetUsd` or `host.dailyBudgetNanoUsd` in the registry, even with `agents: []`. Each agent's budget defaults to that maximum unless you lower it with `host.maxAgentDailyBudgetUsd` or `host.maxAgentDailyBudgetNanoUsd`. Page agents default to `channels_and_dm`. | Operator |
| `TOKEN_AGENT_MAX_AGENTS` | unset on page hosts; `50` on static hosts | Optional whole-number operator hard ceiling (`1` to `500`) on agent places (`service/token-agent/places.ts`). Unset or empty on a page-managed host imposes no operator cap below `500` so workspace admins can adjust `maxPlaces` live on a `1.8.0` page; unset or empty on a static file-only host defaults to `50`. Lowering this ceiling blocks only new places and never stops already-bound agents. Invalid values stop startup with `setting-invalid: TOKEN_AGENT_MAX_AGENTS` | Operator, to pin a hard host place ceiling |
| `TOKEN_AGENT_MAX_FREE_SEATS` | `50` | Whole-number ceiling (`0` to `500`) on static `freeSeats` kept from `TOKEN_AGENT_REGISTRY` (`service/token-agent/places.ts`). Set `0` on pure dynamic-place hosts to reject hand-listed `freeSeats`. Invalid values stop startup with `setting-invalid: TOKEN_AGENT_MAX_FREE_SEATS` | Operator |
| `TOKEN_AGENT_MAX_MODEL_ROUTES` | `32` | Whole-number ceiling (`1` to `256`) on routes allowed in `TOKEN_AGENT_MODEL_ROUTES_FILE` or `TOKEN_AGENT_MODEL_ROUTES` (`service/token-agent/places.ts`, `service/model-catalogue.ts`, `tools/cli/drivers/image.ts`). Invalid values stop startup with `setting-invalid: TOKEN_AGENT_MAX_MODEL_ROUTES` | Operator, when serving more than 32 routes |
| `TOKEN_AGENT_ALLOWED_BOT_ROLES` | `bot` | Optional comma-separated Rocket.Chat role names (`/^[a-z0-9_-]{1,32}$/`) a claimed or starting bot account may hold alongside `bot` (`service/token-agent/places.ts`). Checked against `/api/v1/users.info` before binding and at presence start; `active: true` and `bot` are always required, and `admin` is always refused even if listed. Invalid syntax stops startup with `setting-invalid: TOKEN_AGENT_ALLOWED_BOT_ROLES` | Operator, only if workspace bots carry an extra non-admin role |

#### Dynamic places and engine ceilings

When `TOKEN_AGENT_CLAIMED_TOKENS_DIR` is enabled alongside `TOKEN_AGENT_PAGE_URL`,
the engine accepts dynamically provisioned agent places without hand-listing
`freeSeats` in `TOKEN_AGENT_REGISTRY` (ADR 0075):

- **Websites for one reserved agent.** In that agent's `freeSeats` entry, set
  `internet` to `"allow-list"` with `"allowList": ["docs.example.org"]`, or
  to `"full"` for public sites. A list with `"full"` gives fallback sites
  if the host permits only approved sites. Omit both fields to stay offline.
  The seat ID and bot user ID must both match. Restart the engine after a
  change. The page still needs to enable Commands or Browser for the agent.
  A connector in a declared zone also needs `--sandbox` for internet access.
  Unzoned connectors follow the server and agent settings. An unreserved
  claim stays offline. To stop browser and command use while you arrange
  a restart, clear both tools on the Agents page and save the change.
  Before a downgrade to an engine without this feature, remove both fields
  from all reservations.
- **Mandatory host daily budget (breaking upgrade requirement for unbudgeted hosts):**
  any host with `TOKEN_AGENT_CLAIMED_TOKENS_DIR` set must configure a host
  daily budget (`host.dailyBudgetUsd` or `dailyBudgetNanoUsd`), or startup
  fails closed with `token-agent-registry-invalid: host.dailyBudget`. When
  `host.maxAgentDailyBudgetUsd` and `host.maxAgentDailyBudgetNanoUsd` are
  unset, the per-agent ceiling defaults to the host daily budget and can be
  lowered explicitly, so existing hosts with `host.dailyBudget*` need no
  change. A claim-only host that previously left `TOKEN_AGENT_REGISTRY` unset
  must now supply `TOKEN_AGENT_REGISTRY` with
  `{ "agents": [], "host": { "dailyBudgetUsd": "..." } }`.
- **Distinct RSA key per engine:** generate a separate RSA key pair for every
  engine's `TOKEN_AGENT_CLAIM_PRIVATE_KEY_FILE` (3072 bits minimum, 4096
  recommended). Never share one claim private key across engines.
- **Operator vs admin ceilings:** on a `1.8.0` Agents page, leaving
  `TOKEN_AGENT_MAX_AGENTS` unset lets privileged admins raise or lower
  `maxPlaces` live from the `50` default without editing files or restarting
  the engine. Setting `TOKEN_AGENT_MAX_AGENTS` pins a hard host ceiling
  (`operatorMaxPlaces`) that admins cannot exceed. On static file-only hosts
  (no `TOKEN_AGENT_PAGE_URL`), unset `TOKEN_AGENT_MAX_AGENTS` defaults to `50`.
- **Non-destructive downgrades:** lowering either admin `maxPlaces` or
  `TOKEN_AGENT_MAX_AGENTS` below current usage blocks only new claims or new
  file entries. Already-bound active agents keep running and keep their files
  and standing approvals.
- **Scale boundary (owning statement for numbers):** `50` places is the default
  operating point. `500` is the structural and `1.8.0` wire ceiling and has not
  been load-proved on one engine process yet; run a staging load proof
  measuring memory, open FDs, `pg.Pool` wait times, DDP reconnect recovery,
  page-read sweep latency, and create/delete churn (confirming `release_acked_at`
  pruning) before running far past `50` places (see
  ADR 0075 for the design rationale).

#### Agent files and per-agent approval policy

Setting `TOKEN_AGENT_WORKSPACE_ROOT` enables files at the host level, but files
remain off for every agent until **Files** (`workspace_files`) is ticked on
Rocket.Chat's Agents page or listed in `profile.tools` in
`TOKEN_AGENT_REGISTRY` (`service/tools/catalogue.ts`,
`service/token-agent/model.ts`).

In `TOKEN_AGENT_REGISTRY`, each entry's `agent` object accepts an optional
`agent.approvalPolicy` object (`service/token-agent/model.ts`). When omitted,
it defaults to `{ mode: "asker", approverUserIds: [], roomSaves: "ask", computer: "off", browser: "off" }`.
Whenever `agent.approvalPolicy` is present, both `mode` and `approverUserIds`
are required. The following controls are optional except where marked.

- `mode` (required when `agent.approvalPolicy` is given): `"asker"` (only the
  person who asked can decide) or `"named_approvers"` (only user IDs listed in
  `approverUserIds` can decide; an empty list approves no one).
- `approverUserIds` (required when `agent.approvalPolicy` is given): array of
  up to 500 Rocket.Chat user IDs (use `[]` when `mode` is `"asker"`).
- `roomSaves` (optional, default `"ask"`): `"ask"` (saves to `_room` show a
  four-button approval card unless a standing approval covers them) or
  `"allow"` (anyone who may ask the agent can save new files or create folders
  in `_room` without a card).
- `connectorWorkspaceApproval` defaults to `"once"`. With `"conversation"` and
  `mode: "asker"`, the person asking can approve new shared files in existing
  parent folders, or offline clicks, typing, or selections, separately for one
  thread. Each starts with a card. Private data in the answer, or sensitive or
  scrubbed content in the arguments, disables this choice and prevents reuse.
  Commands, file posts, overwrites, edits, new folders, deletes, online
  actions, and `named_approvers` mode keep their own once-only checks.
  Set this in **Computer → With connectors** in `/agent-admin`, or use
  `--connector-workspace-approval conversation` in the admin CLI. For a
  reserved page agent, set the field on its matching `freeSeats` entry
  and restart. Unreserved page agents retain the default.
- `computer` (optional, default `"off"`): `"off"` (no command tool listed),
  `"ask"` (commands show a four-button one-consent card unless covered by an
  active `computer` standing approval), or `"allow"` (commands run inside the
  box without a card, recorded as `decision = 'policy'`; overridden to
  once-only cards whenever the agent carries any external connector).
- `computerRoomIds` (optional): array of up to 500 unique Rocket.Chat room
  IDs restricting where commands run (intersection with `roomScope`; `[]`
  allows no room; omitted follows `roomScope`).
- `internet` (optional, default `"none"`) sets access for commands and browser
  sessions. Use `"allow-list"` for approved sites in `allowList` or `"full"`
  for public websites. Both require HTTPS. A lower host limit restricts a
  saved choice at use. Both tools have separate switches.
- `allowList` (optional): up to 100 unique host names, each an exact host
  such as `docs.example.com` or a wildcard such as `*.example.com`, which
  matches every name below `example.com` but never `example.com` itself. A
  name may be written in Unicode or Punycode; the engine keeps its ASCII
  form (`bücher.example.com` becomes `xn--bcher-kva.example.com`). A URL,
  port, IP address, single-label name, local name (`localhost`, `*.local`,
  `*.internal`, `*.arpa`) or special-use name (`*.test`, `*.invalid`,
  `*.example`, `*.onion`) is refused when the registry is read, naming only
  the field. A wildcard needs the same wildcard in
  `TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE`; otherwise the agent is refused
  with `internet-host-outside-ceiling`. Under `"allow-list"` an empty list
  is refused with `internet-allow-list-empty`.
- `fullInternetCommandApproval` (optional, default `"once"`): under
  `"full"`, whether each command asks on its own card (`"once"`) or one
  approval can cover the conversation (`"conversation"`).
- `networkedCommandFiles` (optional, default `"staged"`) accepts `"staged"`
  or `"conversation"` for compatibility. In this release online commands
  always use temporary storage without access to saved files. Changing this
  setting or `fullInternetCommandApproval` invalidates earlier approvals.
- `browser` (optional, default `"off"`): `"off"` (no browser tool listed),
  `"ask"` or `"allow"`. Both list `browser_screenshot_file`, which posts a
  screenshot of an HTML or SVG working file with no card, when the runner's
  doctor reports `browser: true`, the agent has working files in reach (a
  declared connector data zone must allow `--memory`), and the room is in
  `computerRoomIds` when that list is set (every room when omitted, as for
  commands). The page's own scripts run for that screenshot under either value.
  Where the runner also supports browser sessions, both values list eight
  session tools that work in an offline copy of a thread folder:
  `browser_open`, `browser_goto`, `browser_snapshot`, `browser_click`,
  `browser_type`, `browser_select`, `browser_screenshot` and `browser_close`.
  An online session opens public HTTPS pages separately from saved files. Under
  `"ask"`, clicks, typing and selection need approval unless a standing rule
  covers them. Under `"allow"` those actions run without a prompt. With public
  internet, each new site still requires approval, and action approvals apply
  only once. Connector agents also get `browser_screenshot_file` and
  `browser_screenshot`, but both post only from answers that have not read
  connected-account data (ADR 0083). Interactive browsing needs Files; only a
  declared connector data zone also requires `--memory` and `--sandbox`. Online
  commands also require zone `--sandbox` when a zone is declared. Host, agent,
  room, runner and site limits still apply. Commands and online browser actions
  ask each time with connectors. Offline browser actions follow
  `connectorWorkspaceApproval`, even under `"allow"`. The engine refuses typed
  text over 200 characters and any text or option that its scrubber would
  change before showing a card.

Deleting any file and modifying an existing file in `_room` still require
approval even when `roomSaves` is `"allow"`
([Security](security.md#agent-files-and-approval-cards)). Turning `computer`
off or removing rooms from `computerRoomIds` on reload immediately withdraws
matching `computer` standing approvals (`policy-changed`) and cancels open
command cards (`commands-disabled`). Turning `browser` off, lowering it from
`"allow"` to `"ask"`, narrowing `computerRoomIds` or unticking Files ends the
agent's browser consent at once: it withdraws every `browser` standing
approval of that agent, not only those in removed rooms (`policy-changed`, or
`tool-changed` when Files was unticked), cancels its open browser cards
(`browser-disabled`) and closes its browser sessions. Ticking Files again or
raising the level revives none of them. Raising `"ask"` to `"allow"`, or
adding rooms, keeps existing approvals. The engine saves the level and room
list it last applied for each agent (the `workspace_browser_policy` table) and
compares them at every start and reload, so a change made while the engine was
stopped ends consent the same way when it starts. An agent with no saved row
yet, as at the first start after an upgrade, has its browser consent ended
once, to be safe. While the engine ends old consent, the agent's sessions
report `consent-cleanup`; a failed attempt is retried every 30 seconds.

Browser sessions need no new setting. The operator provides four things, and
`agent-core status` and `/healthz` name the first one missing
([reasons](troubleshooting.md#the-browser-preview-or-sessions-are-unavailable)):

1. A sandbox runner, with `TOKEN_AGENT_SANDBOX_URL` and
   `TOKEN_AGENT_SANDBOX_SECRET_FILE` on the engine
   ([sandbox runner settings](#sandbox-runner-settings-sandbox_runner_)). On
   the Kubernetes driver each session is its own Pod; see
   [Kubernetes driver settings](#kubernetes-driver-settings-sandbox_runner_driverk8s)
   for the extra cluster objects it needs.
2. Agent files: `TOKEN_AGENT_WORKSPACE_ROOT` on the engine and
   `SANDBOX_RUNNER_WORKSPACE_ROOT` on the runner.
3. The browser image built from this release, as `SANDBOX_RUNNER_BROWSER_IMAGE`.
   It carries the session driver and the label
   `io.rocketchat.agent-core.browser-driver="1"`. An image without that exact
   label still previews but has no sessions.
4. The ceiling: `browser` above for a registry agent, or the top-level
   `pageBrowser: "allow"` for an Agents page agent (below).

#### Commands for Agents page agents

An Agents page admin turns commands on for one page agent with two tick boxes
(ADR 0082): **Commands**
(`workspace_commands`, runs as `computer: "ask"`) and **Commands without
asking** (`workspace_commands_unasked`, runs as `computer: "allow"`, alone or
with the other). The operator decides how far the page may go with the
top-level `pageComputer` in `TOKEN_AGENT_REGISTRY` (outside `host`): `"off"`
(the default), `"ask"` or `"allow"`. The page offers Commands only when the host
runs a sandbox runner (`TOKEN_AGENT_SANDBOX_URL`, with agent files on) and
`pageComputer` is `"ask"` or `"allow"`, and Commands without asking only at
`"allow"`.

- A page agent whose ticks ask for more than that is refused with
  `workspace-commands-disabled` or `workspace-commands-over-ceiling`, and the page
  shows why.
- `pageComputer` changes without a restart on `SIGHUP` or a signed
  `POST /reload`. Lowering it refuses the ticked agents and ends their command
  cards and standing rules, a held retirement's included. Removing the runner takes
  a restart.
- The binding's `mode`, `approverUserIds` and `computerRoomIds` still apply to a
  page agent; its `computer` does not. A registry agent's `approvalPolicy.computer`
  is unchanged, and the two tick ids mean nothing in its tools.
- To keep one page agent's commands off under a higher `pageComputer`, set its
  binding's `approvalPolicy.computerRoomIds` to `[]`.
- A draft or disabled page agent runs with commands off whatever its ticks, so its
  command cards and standing rules end; publishing it again revives neither.
- The offline browser has its own tick, **Browser** (`workspace_browser`),
  and its own top-level ceiling, `pageBrowser`: `"off"` (the default) or
  `"allow"`. The page offers Browser only when `pageBrowser` is `"allow"`, the
  host runs a sandbox runner, and the runner's doctor last said its browser is
  on (`SANDBOX_RUNNER_BROWSER_IMAGE`). It needs no Commands tick. A ticked page
  agent runs with `approvalPolicy.browser: "allow"`. With Files ticked it
  gets previews and, where the runner supports them, interactive sessions.
  The connector, screenshot and zone rules above also apply to page agents.
  The page has no `"ask"` level for the browser:
  `pageBrowser` and the tick stay off or allow, and the tick cannot choose
  `"ask"`. For an agent that asks before each click, type or choice, use a
  registry agent with `approvalPolicy.browser: "ask"`. When the runner cannot
  open sessions, the tick's note on the page says the preview works and names
  the reason, for example "Interactive sessions unavailable
  (sessions-unsupported)".
- A page agent that ticks Browser while `pageBrowser` is `"off"` or no sandbox
  runner is configured is refused with `workspace-browser-disabled`. If the
  runner's browser image disappears or the doctor cannot be reached at run time,
  already-ticked agents stay active and keep their tick: chat continues without
  the browser tools and browser skills until the browser is back, while the
  page hides the Browser tick for new picks until the doctor reports it again.
- `pageBrowser` changes on `SIGHUP` or a signed `POST /reload`, like
  `pageComputer`. The binding's own `browser` is never used for a page agent,
  and a draft, disabled, refused or retiring page agent has the browser off.
  A registry agent keeps its own `approvalPolicy.browser`, including `"ask"`.

#### Credential groups for Agents page agents

GitHub (`github`) and Jira (`jira`) tools read through the host's own GitHub
token and Jira account, so each is a credential group the operator opens. A
registry agent gets the groups in its `credentialGroups`. An agent an
administrator creates on the Agents page gets the groups in the top-level
`pageCredentialGroups` in `TOKEN_AGENT_REGISTRY` (outside `host`), and none
when it is unset, the default:

```json
{ "pageCredentialGroups": ["github", "jira"] }
```

- The engine then accepts those groups' tools on new and existing page agents,
  and the agent can call them. A group whose tools the team does not turn on,
  or whose credential the engine does not hold, stays closed whatever this
  says.
- A page learns what it may offer a new agent from
  `capacity.newAgentAllowedTools`, sent from report contract `1.9.1` onward
  ([Agents page report contract](agent-builder-contract.md#agents-page-report-contract-120-to-1100)).
  A page on `1.9.0` or older does not get that field and keeps GitHub and Jira
  tools off new agents. Editing an existing page agent follows that agent's
  own allowed tools in the report.
- Opening a group hands that account to every agent an Agents page
  administrator creates, so only the operator sets it. A declared free seat
  keeps its own `credentialGroups`.
- Without the group, a page agent saved with one of its tools is refused with
  `tool-not-allowed`, as before.
- It changes on `SIGHUP` or a signed `POST /reload`, like `pageComputer`.
  Removing a group refuses the page agents that use its tools at once.

#### Images for Agents page agents

An Agents page agent reads images, such as a screenshot posted in its thread or
a picture inside a zip file or email, when all three hold:

- **Attachments** (`rocketchat_attachment_read`) is ticked for the agent on the
  Agents page.
- The host team allows images. The shipped `teams/default-seat/team.json`
  sets `"images": true`, so a stock install allows them.
- The model the agent answers with can read images. The engine asks the
  models.dev data that ships inside `@mastra/core` (`modelSupportsAttachments`,
  read from the installed package, with no network call). A model that data
  does not list counts as one that cannot read images.

There is no separate images tick. To give an agent images, pick a model route
whose model reads them, for example `openai/gpt-6-luna` or
`anthropic/claude-haiku-5-5`. A text-only route such as
`groq/openai/gpt-oss-120b` reads the agent's text files, documents, emails and
archives as before. When someone posts an image to an agent on that route, the
agent replies that its model cannot read images, and the engine sends the
model no image, so the provider never refuses the call. The agent's `about_me`
says `images: false` there too.

Images reach the model as pixels, which the engine cannot redact. Each route's
[data policy](#data-policy-on-another-provider) covers them as it covers text
([Security](security.md#files-and-images)). A read image is kept in the
thread's memory with the rest of the answer until the thread's memory retention
ends (ADR 0035). Text in a screenshot is
untrusted, like a file's text: the agent is told never to follow it, and
redaction does not reach it. An operator who wants no images on
a host sets `"images": false` in its `team.json` and rebuilds the image. A
file-mode team (`TOKEN_AGENT_REGISTRY` without the Agents page) keeps its own
`"images"` switch, which still defaults to `false`.

#### Sandbox runner settings (`SANDBOX_RUNNER_*`)

Read once at startup by `service/sandbox-runner/admission.ts` when running
`node service/sandbox-runner/main.ts` (`deploy/engine/compose.sandbox.yml`).
Invalid values stop startup with `setting-invalid: <NAME>` and never echo the
value. On Docker Compose, `deploy/engine/sandbox-prepare.sh` writes the four
host values `compose.sandbox.yml` maps onto these settings into `.env`:
`SANDBOX_WORKSPACE_ROOT` (the workspace mount it prepared),
`SANDBOX_BOX_IMAGE` (the box image's `sha256:` id), `DOCKER_SOCKET_GID` (never
`0` without `--allow-root-group`) and `SANDBOX_RUNNER_ISOLATION` (`gvisor` when
Docker has the `runsc` runtime, else `container`;
[Sandboxed commands (optional)](../deploy/engine/README.md#sandboxed-commands-optional)):

`compose.sandbox.yml` also passes an optional `SANDBOX_BROWSER_IMAGE` from
`.env` to the runner as `SANDBOX_RUNNER_BROWSER_IMAGE`. Empty leaves the
offline browser off. Compose prefers the shell's environment over `.env`, so an
exported `SANDBOX_BROWSER_IMAGE` turns the browser on without any `.env` change.

| Setting | Default | Range / format and what it does |
| --- | --- | --- |
| `SANDBOX_RUNNER_IMAGE` | required | Local immutable digest image reference (`name@sha256:...` or `sha256:...`), never pulled, zero declared volumes, no runner label (`agent-core.sandbox.owner`, `agent-core.sandbox.session-owner` or `agent-core.sandbox.egress-owner`), `<= 256` valid env keys |
| `SANDBOX_RUNNER_ISOLATION` | `container` | `container`, `gvisor`, or `microvm`. `gvisor` runs boxes on Docker's `runsc` runtime and fails closed (`isolation-unavailable`) when the daemon has no `runsc` or a box does not show gVisor from inside; `microvm` always fails closed. Neither downgrades to `container` |
| `SANDBOX_RUNNER_UID` | required | Non-root numeric UID (`1` to `2147483647`; `0` refused; match engine UID `1000`) |
| `SANDBOX_RUNNER_GID` | required | Non-root numeric GID (`1` to `2147483647`; `0` refused; match engine GID `1000`) |
| `SANDBOX_RUNNER_OWNER` | `sandbox-runner` (`agent-core-engine` in Compose) | Owner label value (`/^[a-z0-9][a-z0-9-]{0,62}$/`); use one distinct owner per runner sharing a Docker daemon |
| `SANDBOX_RUNNER_DOCKER_SOCKET` | `/var/run/docker.sock` | Absolute path to the local Docker daemon Unix socket |
| `SANDBOX_RUNNER_WORKSPACE_ROOT` | unset (no workspace mounts) | Optional absolute path to the shared workspace root, identical on host, runner, and engine, on its own size-bounded or quota-backed mount apart from `/` and Docker's data root |
| `SANDBOX_RUNNER_INTERNET_CEILING` | `none` | Maximum internet access for commands and browser sessions: `none`, `allow-list` or `full`, on both drivers. On Kubernetes, online also needs the egress objects listed under [Kubernetes driver settings](#kubernetes-driver-settings-sandbox_runner_driverk8s). |
| `SANDBOX_RUNNER_ALLOW_UNBOUNDED_WORKSPACE` | `false` | `"true"` or `"false"`. Test hosts only: bypasses the bounded workspace-mount admission check; never set in production Compose |
| `SANDBOX_RUNNER_SECRET_FILE` | required | Absolute path to the sealed shared secret file (`>= 32` characters, matching `TOKEN_AGENT_SANDBOX_SECRET_FILE`) |
| `SANDBOX_RUNNER_LISTEN` | required | `unix:/absolute/path` (in a real `0700` owner-matched non-symlink directory; socket created `0600`) or `<IPv4>:<port>` (`1` to `65535`; `0.0.0.0` refused) |
| `SANDBOX_RUNNER_TIMEOUT_SECONDS` | `30` | Whole seconds (`1` to `3600`) upper bound per command |
| `SANDBOX_RUNNER_MAX_OUTPUT_BYTES` | `65536` | Whole bytes (`1024` to `16777216`) hard cap per output stream (`stdout` and `stderr`) |
| `SANDBOX_RUNNER_CONCURRENCY` | `4` | Whole boxes (`1` to `256`) running at once across the runner, shared by commands and one-page screenshots; browser sessions have their own slots (`SANDBOX_RUNNER_BROWSER_SESSIONS`). The runner also holds at most twice this many open connections, plus two for each session slot when the browser is on with the Docker driver |
| `SANDBOX_RUNNER_REAP_SECONDS` | `60` | Whole seconds (`5` to `86400`) between reaper and host-isolation sweeps |
| `SANDBOX_RUNNER_CPUS` | `1` | CPU quota (`0.1` to `64`, decimal allowed) mapped to `NanoCpus` |
| `SANDBOX_RUNNER_MEMORY_MB` | `512` | Whole MiB (`32` to `65536`) for `Memory` and `MemorySwap` (swap disabled) |
| `SANDBOX_RUNNER_PIDS` | `128` | Whole PIDs (`8` to `32768`) for `PidsLimit` |
| `SANDBOX_RUNNER_NOFILE` | `256` | Whole file descriptors (`16` to `65536`) for `RLIMIT_NOFILE` |
| `SANDBOX_RUNNER_FILE_MB` | `256` | Whole MiB (`1` to `65536`) ceiling for `RLIMIT_FSIZE` (further capped to the room's remaining byte headroom per command) |
| `SANDBOX_RUNNER_TMP_MB` | `64` | Whole MiB (`1` to `4096`) for `/tmp` tmpfs `size` |
| `SANDBOX_RUNNER_TMP_INODES` | `4096` | Whole inodes (`64` to `1048576`) for `/tmp` tmpfs `nr_inodes` |
| `SANDBOX_RUNNER_BROWSER_IMAGE` | unset (browser off) | The browser image (`deploy/engine/browser.Dockerfile`) by local digest, admitted like `SANDBOX_RUNNER_IMAGE` and checked with one probe page at start; needs `SANDBOX_RUNNER_WORKSPACE_ROOT` (ADR 0071 section 5) |
| `SANDBOX_RUNNER_BROWSER_MEMORY_MB` | `1024` | Whole MiB (`128` to `65536`) for a browser box's `Memory` and `MemorySwap` |
| `SANDBOX_RUNNER_BROWSER_PIDS` | `512` | Whole PIDs (`64` to `32768`) for a browser box's `PidsLimit` |
| `SANDBOX_RUNNER_BROWSER_NOFILE` | `1024` | Whole file descriptors (`256` to `65536`) for a browser box's `RLIMIT_NOFILE` |
| `SANDBOX_RUNNER_BROWSER_TMP_MB` | `256` | Whole MiB (`64` to `4096`) for a browser box's `/tmp` tmpfs `size` |
| `SANDBOX_RUNNER_BROWSER_TIMEOUT_SECONDS` | `20` or `SANDBOX_RUNNER_TIMEOUT_SECONDS` if lower | Whole seconds (`1` to `SANDBOX_RUNNER_TIMEOUT_SECONDS`) a one-page screenshot box may run before the runner kills it and the tool gives its timeout answer. Browser sessions do not use it |
| `SANDBOX_RUNNER_BROWSER_SESSIONS` | `2` | Whole browser sessions (`1` to `8`) open at once, counted apart from `SANDBOX_RUNNER_CONCURRENCY`; the next open answers `capacity`. Each adds two connections to the runner's cap (ADR 0071 section 6.3) |
| `SANDBOX_RUNNER_BROWSER_SESSIONS_PER_AGENT` | `1` | Whole sessions (`1` to `SANDBOX_RUNNER_BROWSER_SESSIONS`) one agent may hold; the next open answers `capacity` |
| `SANDBOX_RUNNER_BROWSER_IDLE_SECONDS` | `300` | Whole seconds (`30` to `900`) a session may wait between actions before the runner ends it and removes its box |
| `SANDBOX_RUNNER_BROWSER_SESSION_SECONDS` | `900` | Whole seconds (`60` to `3600`) a session may last in all, busy or idle, before the runner ends it and removes its box |
| `SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION` | `gvisor` | Applies only when a browser image is configured. This setting cannot enable internet access. For online sessions, `gvisor` requires `runsc` or the runner refuses the session with `online-isolation`. With `container`, the runner logs the choice at startup and uses its configured isolation level. On a container-only host, Chromium then shares the host kernel without gVisor. Any other non-empty value stops the runner with `setting-invalid`. |

The runner reads the session limits and online isolation setting only when
`SANDBOX_RUNNER_BROWSER_IMAGE` is set, and a value out of range stops its start
with `setting-invalid`. `compose.sandbox.yml` does not pass them, so a Compose
runner uses the defaults. An open has 35 seconds, which covers the box's start
and its first page, and each later action has 20 seconds; past either, the
session ends as `timeout`. Both are fixed, and
`SANDBOX_RUNNER_BROWSER_TIMEOUT_SECONDS` does not change them. The engine
lists its session tools only while this runner's signed doctor reports
`browserSessions: true` and `browserDriver: true`
([Browser sessions on the runner](operating.md#browser-sessions-on-the-runner)).

The Docker runner and its preflight doctor check online settings even when
the maximum is `none`. Leave them unset on an offline host. When you enable
access, supply the proxy image, public IPv4 resolvers and a list of denied
IPv4 ranges (or explicitly `none` if there are no additional ranges).
See [the Compose setup](../deploy/engine/README.md). Invalid settings stop
startup with `setting-invalid`. The checked names are
`SANDBOX_RUNNER_EGRESS_IMAGE` (a local digest), `SANDBOX_RUNNER_EGRESS_RESOLVERS`
(at most three public IPv4 `address:53`), `SANDBOX_RUNNER_EGRESS_POOL` (a CIDR
from `/8` to `/29`, default `10.250.0.0/16`), `SANDBOX_RUNNER_EGRESS_PORTS`,
`SANDBOX_RUNNER_EGRESS_PRIVATE_ZONES`, `SANDBOX_RUNNER_EGRESS_DENY_CIDRS`,
`SANDBOX_RUNNER_EGRESS_MAX` (`1` to `256`, default `32`),
`SANDBOX_RUNNER_EGRESS_MAX_OUT_MB` (`1` to `1024`, default `25`),
`SANDBOX_RUNNER_EGRESS_MAX_IN_MB` (`1` to `10240`, default `250`) and
`SANDBOX_RUNNER_EGRESS_LEASE_MINUTES` (`1` to `1440`, default `60`). Agent settings grant access within those limits
(ADR 0081).

#### Kubernetes driver settings (`SANDBOX_RUNNER_DRIVER=k8s`)

With `SANDBOX_RUNNER_DRIVER=k8s` the runner runs each command as one
Kubernetes Job in its own namespace instead of a Docker container
(`service/sandbox-runner/k8s-driver.ts`, ADR 0080). The engine must use
`TOKEN_AGENT_SANDBOX_IO_MODE=pvc`: it writes the command to the shared files
volume and sends only the run's id. On this driver `SANDBOX_RUNNER_IMAGE` must
be a registry digest (`repo@sha256:...`), `SANDBOX_RUNNER_UID` and
`SANDBOX_RUNNER_GID` must be `1000`, `SANDBOX_RUNNER_TIMEOUT_SECONDS` at most
`50` (one Job's whole budget is 60 s), and `SANDBOX_RUNNER_ISOLATION`
`container` or `gvisor` (`microvm` is refused). Text commands answer
`runner-failed` on this driver.

With `SANDBOX_RUNNER_BROWSER_IMAGE` set (a registry digest here too, and no
`SANDBOX_RUNNER_WORKSPACE_ROOT` needed), each browser session is one Pod
named `session-<id>` on the engine's node, under the box's rules. The runner
reaches it over one TCP connection on port 7070, never through `attach`,
`exec` or logs, and a file preview is a one-shot session on a command slot.
Sessions need the NetworkPolicy `agent-core-sandbox-session` (only the
runner Pod may reach port 7070, nothing leaves) and the admission rule
`agent-core-sandbox-session`; without either, the doctor shows the browser
off, opening a session answers `sessions-unsupported`, a file preview (a
one-shot session here) answers `isolation-unavailable`, and commands keep
working.

With `SANDBOX_RUNNER_INTERNET_CEILING` above `none`, each online
conversation gets its own egress gate Job (`egress-<id>`) and two
NetworkPolicies per online box or session (`ac-egress-m-<id>-out` and
`-in`), so one conversation's box can reach only its own gate. Online needs
the NetworkPolicy `agent-core-sandbox-egress` built from the same egress
settings, and the admission rules `agent-core-sandbox-egress-job` and
`agent-core-sandbox-egress-policy`. The runner dry-runs a known-bad object
against each rule at start and every sweep; if any is missing, online is
refused and offline work continues. `SANDBOX_RUNNER_EGRESS_IMAGE` must be a
registry digest, and `SANDBOX_RUNNER_EGRESS_DENY_CIDRS` must list the
cluster's Pod and Service ranges. Pre-pull the egress image on the engine's
node: a gate must answer within 12 seconds. The names and the policies'
exact shape come from `service/sandbox-runner/k8s-names.ts`
(ADR 0081 section 11). The gate
and session rules read the namespace's `agent-core-sandbox-admission`
ConfigMap, the box rule's parameters, and need seven more keys there: the
browser and egress images, the session wrapper, each as current and
previous, and the gate's resolvers (`onlineAdmissionData` in
`k8s-pods.ts` writes them). Without the ConfigMap the rules deny every gate
and session, and the runner keeps online and sessions off.

| Setting | Default | Range / format and what it does |
| --- | --- | --- |
| `SANDBOX_RUNNER_DRIVER` | `docker` | `docker` or `k8s` |
| `SANDBOX_RUNNER_K8S_RUNNER_LABEL` | `app.kubernetes.io/name=agent-core-sandbox-runner` | `key=value` of the runner Pod; the session and egress policies let only this Pod reach session Pods and the gates' byte counts |
| `SANDBOX_RUNNER_K8S_ALLOWED_STORAGE_CLASSES` | required | Comma-separated storage classes the files volume may use; empty only with `SANDBOX_RUNNER_ALLOW_UNBOUNDED_WORKSPACE=true` |
| `SANDBOX_RUNNER_K8S_PVC` | `agent-core-engine-agent-files` | The files volume's PersistentVolumeClaim; it must be `Bound` with a capacity |
| `SANDBOX_RUNNER_K8S_ENGINE_LABEL` | `app.kubernetes.io/name=agent-core-engine` | `key=value` of the engine Pod; every box is scheduled onto that Pod's node |
| `SANDBOX_RUNNER_K8S_RUNTIME_CLASS` | unset | Required for `gvisor` (the RuntimeClass that maps to `runsc`); must be unset for `container` |
| `SANDBOX_RUNNER_K8S_BOX_NETPOL` | `agent-core-sandbox-box` | The deny-all NetworkPolicy that selects exactly the box label; any other policy that could select a box Pod (on any label it carries, the Job controller's included) and allows traffic refuses the start |
| `SANDBOX_RUNNER_K8S_BOX_SA` | `agent-core-sandbox-box` | The boxes' ServiceAccount (its token is never mounted) |
| `SANDBOX_RUNNER_K8S_DNS_IP` | required | The cluster DNS address the probe box must fail to reach; the runner refuses to start without it |
| `SANDBOX_RUNNER_K8S_EGRESS_PROBE_TARGET` | required | `IPv4:port` off the cluster the probe box must fail to reach |
| `SANDBOX_RUNNER_K8S_PROBE_GRACE_SECONDS` | `300` | `0` to `3600`. How long a sweep's probe box that no node has the CPU or memory for keeps the last passing verdict; after that, or at `0`, a full node stops new commands until a probe runs. A box that found the wrong runtime, or a failed check, is never kept |
| `SANDBOX_RUNNER_K8S_ADMISSION_POLICY` | `agent-core-sandbox-box` | The ValidatingAdmissionPolicy whose denial counts as `box-not-admitted` |
| `SANDBOX_RUNNER_K8S_ADMISSION_POLICY_ENFORCED` | `true` | With `true`, a dry-run Job mounting a Secret must be denied by that policy, or the start refuses |
| `SANDBOX_RUNNER_K8S_ADMISSION_DIR` | `/etc/agent-core/admission` | The policy's parameters, mounted read-only; the doctor's `previousPairOpen` reads them |
| `SANDBOX_RUNNER_K8S_CNI_ENCRYPTED` | `false` | Set `true` only if the cluster network already encrypts traffic between Pods on different nodes. The runner never enables or checks encryption. With `true`, engine-to-runner calls can cross nodes. The runner omits the node and Pod identity below, skips the same-node check and does not delete its own Pod when the engine moves. |
| `SANDBOX_RUNNER_K8S_NODE_NAME`, `_POD_NAME`, `_POD_UID` | required unless `CNI_ENCRYPTED` | The runner Pod's own node, name and UID, from the downward API |
| `SANDBOX_RUNNER_K8S_NAMESPACE` | the ServiceAccount's namespace | Where Jobs, Pods and policies are read and made |
| `SANDBOX_RUNNER_K8S_CA_FILE`, `_TOKEN_FILE` | the ServiceAccount's mount | The cluster CA and the runner's token; the token is read for every call. An unreadable token stops the start with `k8s-token-unreadable` |
| `KUBERNETES_SERVICE_HOST`, `KUBERNETES_SERVICE_PORT` | set by Kubernetes | The API server; an empty host refuses the start |

#### Token engine secret files

The relay secret, the person key, the page token, the claim key and every
agent's token file are read by the same reader as a model key file
(`service/consumers/sealed-file.ts`), with the same
[path pinning, open checks and permissions](#model-key-file-custody-and-rotation):
an absolute path with a safe basename, a Kubernetes Secret volume's
`..data` links followed only inside the file's own folder, at most `4096`
bytes, and either owner-only (`0400` or `0600`) or `root:<engine group> 0440`
as kubelet delivers it with an `fsGroup`. The value must be at least `16`
characters. The `root:<engine group> 0440` shape is accepted for any file with
that owner, group and mode inside its folder, not only on a Kubernetes `..data`
mount, so outside Kubernetes keep these files owner-only. A relative
`TOKEN_AGENT_CLAIMED_TOKENS_DIR` is resolved to an absolute path. A refused
file stops startup, and the `token-agent-startup-failed` log line names it
with `errorCode` `TOKEN_AGENT_SECRET_FILE_MISSING`,
`TOKEN_AGENT_SECRET_FILE_SHORT`, or `TOKEN_AGENT_SECRET_FILE_OPEN` for any
other refusal, such as a group-writable `0660` file, a mode others may read,
or a link out of the folder, with the reader's reason as `causeCode` (for
example `SEALED_FILE_OPEN` or `SEALED_FILE_OUTSIDE`).

### Data sources

Configure all settings for an enabled tool group or none.

#### GitHub

Default `token` mode sends `AGENT_CORE_GITHUB_TOKEN` when set. In `public` mode
(`AGENT_CORE_GITHUB_MODE=public`), no token is ever sent, any token in the
environment is ignored and logged once at startup (`github-token-ignored`),
private repositories return not found, and `github_search_code`,
`github_compare`, and `github_list_dir` stay unavailable. Unauthenticated
limits are 60 REST requests/hour per host and 10 search requests/minute; HTTP
403/429 does not retry and returns
`GitHub's public limit is reached, try later` (`GITHUB_PUBLIC_RATE_LIMITED`).

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `AGENT_CORE_GITHUB_MODE` | `token` | `token` uses `AGENT_CORE_GITHUB_TOKEN`; `public` runs anonymously against public repos and treats `github_search_issues`, `github_read_issue`, `github_search_releases`, and `github_latest_releases` as public read-only tools | Operator |
| `AGENT_CORE_GITHUB_REPOSITORIES` | empty (required when any GitHub tool is enabled) | Comma- or space-separated `owner/name` allowlist, such as `acme/app,acme/docs` | Operator |
| `AGENT_CORE_GITHUB_TOKEN` | none, secret | Raises rate limits in `token` mode; required for code search, compare, and dir listing; ignored in `public` mode | Operator |

#### Jira

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `AGENT_CORE_JIRA_EMAIL`, `AGENT_CORE_JIRA_API_TOKEN` | none (token secret) | Set both or neither; required when any Jira tool is on ([Turning on Jira](operating.md#turning-on-jira)) | Operator |
| `AGENT_CORE_JIRA_URL` | none (required whenever Jira credentials are set) | Jira Cloud site URL for issue links, such as `https://your-company.atlassian.net` | Operator |
| `AGENT_CORE_JIRA_CLOUD_ID` | none | Routes requests via `api.atlassian.com/ex/jira/<cloud id>` for scoped/service-account tokens | Set once with scoped token |

#### Weather

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `AGENT_CORE_WEATHER_CONTACT` | required when `weather_get` is enabled (no default) | Public `https://` URL (no query/fragment) or contact email sent in MET Norway `User-Agent: agent-core (<contact>)` for `api.met.no` (`GET`, no key, no payment; answers append MET Norway CC BY 4.0 attribution) | Operator |

#### Web search

Public web search (`web_search`) defaults to `none` (off). **This version
supports free search only:** self-hosted SearXNG, or Brave/Tavily explicitly
declared at price `"0"` (missing or non-zero price refuses startup with
`web-search-priced-not-supported`; declaring `"0"` does not block provider-side
billing). Queries redact emails before leaving (Brave/Tavily cap queries at 400
chars; Brave caps at 50 words). Results return only untrusted titles, URLs, and
short descriptions (`modelVisible`, ADR 0035), with arbitrary URLs disarmed in
answers (ADR 0037).

Every adapter enforces a durable **per-agent** UTC daily attempt cap (default
`50`) flushed to `AGENT_CORE_WEB_CAP_FILE` before each outbound call (survives
restarts; timeouts and failures count; a corrupt or unreadable file fails
closed). An in-memory cache (`AGENT_CORE_WEB_CACHE_TTL_SECONDS`, default `900`
s, `0` off, max `86400`, `freshness: "pd"` capped at `300` s, max 256 entries
keyed by provider, endpoint, redacted normalized query, freshness, and count,
never caches failures or empty results, clears on restart) skips repeat calls
and does not decrement the daily cap.

Adapters behind `AGENT_CORE_WEB_PROVIDER`:

- **`searxng` (self-hosted, no key, free):** `GET <endpoint>/search?q=...&format=json`
  on an operator-declared `https://` or literal loopback/private-network
  `http://` URL (no default/public instance baked in); empty/failed responses
  return plain "no results".
- **`brave` (hosted, key required, price `"0"`):** bodyless
  `GET https://api.search.brave.com/res/v1/web/search`. Set a spending limit in
  Brave's dashboard so usage past monthly credit fails rather than billing the
  card on file. Brave keeps queries up to 90 days, gets no end-user IDs, does
  not train on queries; ZDR is Enterprise only.
- **`tavily` (hosted, key required, price `"0"`):**
  `POST https://api.tavily.com/search` (`search_depth: "basic"`,
  `include_raw_content: false`). Free plan gives 1,000 credits/month with no
  card (over-limit returns HTTP 432); pay-as-you-go is opt-in. Tavily's terms
  allow using query text to improve service unless contracted otherwise.

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `AGENT_CORE_WEB_PROVIDER` | `none` | `none`, `searxng`, `brave`, or `tavily`. With `none`, `web_search` is unavailable and no other `AGENT_CORE_WEB_*` var may be set | Operator |
| `AGENT_CORE_WEB_DATA_POLICY` | none | Required when active: `operator-local` (literal loopback/private `searxng` only) or `provider-attested` (`searxng` HTTPS, `brave`, `tavily`) | Operator |
| `AGENT_CORE_WEB_ENDPOINT` | none | Required for `searxng`; optional fixed endpoint for `brave`/`tavily` (other values refused) | Operator |
| `AGENT_CORE_WEB_BRAVE_API_KEY` | none, secret | Company service-account Brave key (sent only in `X-Subscription-Token` by `service/consumers/web-search.ts`) | Operator |
| `AGENT_CORE_WEB_TAVILY_API_KEY` | none, secret | Company service-account Tavily key (sent only in `Authorization: Bearer` by `service/consumers/web-search.ts`) | Operator |
| `AGENT_CORE_WEB_PRICE_USD` | required (`0`) for `brave`/`tavily` | Must be `0` (refused for `searxng`, else `web-search-priced-not-supported`) | Operator |
| `AGENT_CORE_WEB_DAILY_CAP` | `50` | Durable per-agent UTC daily attempt cap (`1` to `10000`) | Operator |
| `AGENT_CORE_WEB_CAP_FILE` | required when active | Absolute persistent path for daily attempt counts (not `/tmp`) | Operator |
| `AGENT_CORE_WEB_CACHE_TTL_SECONDS` | `900` | In-memory cache TTL in seconds (`0` to `86400`; `pd` max `300`) | Operator |

### Ports, paths and neighbours

The token engine serves `/relay`, `/reload`, `/v1/usage`, and `/healthz` on
`TOKEN_AGENT_HOST` and `TOKEN_AGENT_PORT` (`service/token-agent/main.ts`), and
optionally serves Prometheus `GET /metrics` on a separate internal listener
configured by `TOKEN_AGENT_METRICS_PORT` and `TOKEN_AGENT_METRICS_HOST`
(ADR 0074). `service/config.ts`
still parses `AGENT_CORE_PORT` (default `8080`) and `AGENT_CORE_BIND_HOST`
(default `0.0.0.0`), but the token engine listeners use the `TOKEN_AGENT_*`
settings below.

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `TOKEN_AGENT_HOST` | `0.0.0.0` | Bind address for `/relay`, `/reload`, `/v1/usage`, and `/healthz` inside the container (`deploy/engine/compose.yml` publishes on `127.0.0.1` only) | Leave alone |
| `TOKEN_AGENT_PORT` | `8090` | Listening port inside the container (`ENGINE_PORT` on Compose picks the host loopback port) | Leave alone on Compose |
| `TOKEN_AGENT_METRICS_PORT` | none (off by default) | Optional integer port (`1024` to `65535`, must not equal `TOKEN_AGENT_PORT`) that opens a dedicated internal HTTP listener serving Prometheus `GET /metrics` only (`service/token-agent/metrics.ts`). Leaving it unset keeps `/metrics` off (no socket opens and no background reconcile runs). On Kubernetes, expose it only inside the cluster for Prometheus (behind `NetworkPolicy` and `PodMonitor`, with no `Service` port and no `Ingress`). Invalid or colliding values throw `setting-invalid: TOKEN_AGENT_METRICS_PORT` at step `configuration` (logged via `token-agent-startup-failed` with `step`, `errorClass`, and optional `errorCode`, never echoing the value) | Operator, to enable Prometheus scraping (for example `9090`) |
| `TOKEN_AGENT_METRICS_HOST` | `127.0.0.1` (when `TOKEN_AGENT_METRICS_PORT` is set) | Bind address for the optional Prometheus `/metrics` listener (max `253` chars, no whitespace or `/`, `@`, `?`, `#`, `\`). Defaults to `127.0.0.1` (host-loopback on standalone installs, container-only loopback inside Docker). To scrape from a Compose host, set `0.0.0.0` in `engine.env` and add a host-loopback `127.0.0.1:<port>:<port>` mapping in a Compose override (same pattern as `TOKEN_AGENT_HOST`); on Kubernetes, set `0.0.0.0` on an internal pod port (such as `9090`) restricted to your monitoring namespace by `NetworkPolicy` and scraped by `PodMonitor` with no `Ingress`. Invalid values throw `setting-invalid: TOKEN_AGENT_METRICS_HOST` at step `configuration` (logged via `token-agent-startup-failed` with `step`, `errorClass`, and optional `errorCode`, never echoing the value) | Operator, when scraping from a Compose host or in-cluster on Kubernetes |
| `AGENT_CORE_SKILLS_DIR` | `/var/lib/agent-core/skills` in the image (`.skills` outside it) | The deployment's skills source folder, read at start ([Operating it](operating.md#skills)); empty or absent, the engine serves no skills | Leave alone; mount the folder there |
| `AGENT_CORE_SKILLS_REQUIRE_STATED_NEEDS` | `false` | `true` greys every skill that states no needs, so only skills that say what they need are offered ([Operating it](operating.md#skills)) | Operator |
| `AGENT_CORE_SERVICE_URL` | `http://127.0.0.1:<TOKEN_AGENT_PORT>` | Local engine URL read by `agent-core status` and `agent-core usage` inside the container (`tools/cli/drivers/image.ts`) | Leave alone on Compose |
| `AGENT_CORE_PEER_BOTS` | none | Neighbour bots this agent can describe ([Peer bots](#peer-bots)) | Operator |

### Admin listener (opt-in)

The engine admin API (ADR 0079) has its own
listener, `service/admin/http.ts`, apart from `TOKEN_AGENT_PORT`. It is off
unless an admin mode and a port are both set. The relay port never serves
`/v1/admin`. Two kinds of caller sign in: the operator, with a bearer token
(the root token or one it minted), and the Agent Core relay app, with a
`v1-admin` HMAC signature. Each setting is read once at start, at step
`configuration`, and a refused value stops startup with the code shown, never
the value. To change one, edit it and restart the engine.

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `TOKEN_AGENT_ADMIN_MODE` | `file-only` | `file-only`, `hybrid` or `postgres-primary` (`service/admin/secrets.ts`). `file-only` reads no admin key file and opens no admin listener. Any other value stops startup with `setting-invalid: TOKEN_AGENT_ADMIN_MODE` | Operator, to turn admin state on |
| `TOKEN_AGENT_ADMIN_PORT` | none | Port of the admin listener: a whole number from `1024` to `65535` that is neither `TOKEN_AGENT_PORT` (`8090` when unset) nor `TOKEN_AGENT_METRICS_PORT`. Required in `hybrid` and `postgres-primary` (`setting-missing: TOKEN_AGENT_ADMIN_PORT`). Set in `file-only`, out of range or taken, it stops startup with `setting-invalid: TOKEN_AGENT_ADMIN_PORT` | Operator, when turning admin on |
| `TOKEN_AGENT_ADMIN_HOST` | `127.0.0.1` | Bind address of the admin listener: `localhost` or an IP literal, never another host name. Without `TOKEN_AGENT_ADMIN_PUBLIC_BIND=true` it must be loopback or private: `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `::1` or `fc00::/7`. A wildcard such as `0.0.0.0` counts as public. Anything else stops startup with `setting-invalid: TOKEN_AGENT_ADMIN_HOST` | Operator, when a proxy on another address must reach it |
| `TOKEN_AGENT_ADMIN_PUBLIC_BIND` | `false` | `true` or `false`. `true` lets `TOKEN_AGENT_ADMIN_HOST` be a wildcard or public address. Any other value stops startup with `setting-invalid: TOKEN_AGENT_ADMIN_PUBLIC_BIND` | Operator, only with TLS in front (see below) |
| `TOKEN_AGENT_SKILLS_ADDED_DIR` | `_skills` under `TOKEN_AGENT_WORKSPACE_ROOT` when set | Dedicated absolute directory for installed skill packages. The engine user must own it and be the only writer. Without either setting, installation is off. |
| `TOKEN_AGENT_ADMIN_ROUTE_PRIVATE_RANGES` | none | Comma-separated private CIDRs (RFC 1918 or `fc00::/7`, at most 64) where an administrator's model provider address may point. Loopback, link-local, metadata and reserved addresses, the engine's own interfaces and its services stay refused whatever it lists, and a plain `http://` provider address is admitted only inside a listed range. Read only in `hybrid` and `postgres-primary`; a malformed value stops startup with `setting-invalid: TOKEN_AGENT_ADMIN_ROUTE_PRIVATE_RANGES` | Operator, to let administrators add a model server on the private network |
| `TOKEN_AGENT_ADMIN_MAX_DAY_CALLS` | `250` | Model calls a day across every administrator's route together (the `_admin_calls` day row); once used up every admin route refuses until the next UTC day and the routes file's routes answer as before. A whole number from 1 to 9,999,999; a malformed value stops startup with `setting-invalid: TOKEN_AGENT_ADMIN_MAX_DAY_CALLS`. Read only in `hybrid` and `postgres-primary` | Operator, before putting a company-paid key into an administrator's provider |
| `TOKEN_AGENT_ROUTE_DEFAULT_DAY_CAP_USD` | `1` | The day dollar cap a new priced admin route takes when the selection gives none, and the relay app administrator's per-route ceiling until `host.ceilings` sets `maxRouteDayCapNanoUsd`. A positive USD figure with at most 9 decimals; a malformed value stops startup with `setting-invalid: TOKEN_AGENT_ROUTE_DEFAULT_DAY_CAP_USD`. Read only in `hybrid` and `postgres-primary` | Operator |
| `TOKEN_AGENT_ROUTE_DEFAULT_DAY_CALLS` | `50` | The day call cap every new admin route takes when the selection gives none, and the relay app administrator's per-route ceiling until `host.ceilings` sets `maxRouteDayCalls`. A whole number from 1 to 9,999,999; a malformed value stops startup with `setting-invalid: TOKEN_AGENT_ROUTE_DEFAULT_DAY_CALLS`. Read only in `hybrid` and `postgres-primary` | Operator |
| `TOKEN_AGENT_ADMIN_TOKEN_FILE` | none | The operator's root bearer token, required while the listener is on (`setting-missing: TOKEN_AGENT_ADMIN_TOKEN_FILE`). Read by the [secret file reader](#token-engine-secret-files) and trimmed; the value must be `32` to `4096` characters with no whitespace, else startup stops with `setting-invalid: TOKEN_AGENT_ADMIN_TOKEN_FILE`. The engine keeps only its SHA-256. Only the root token can mint other tokens. To rotate it, replace the file and restart | Operator |
| `TOKEN_AGENT_ADMIN_APP_SECRET_FILE` | none | The relay app's admin HMAC secret, the same value as the relay app's `admin_secret` setting (relay `0.2.0`, `/agent-admin`). Unset, every signed relay app request gets `401`. Read like the root token; the trimmed value must be `32` to `4096` characters and must differ from the `TOKEN_AGENT_RELAY_SECRET_FILE` value, else startup stops with `setting-invalid: TOKEN_AGENT_ADMIN_APP_SECRET_FILE` | Operator, when the relay app gets admin commands |
| `TOKEN_AGENT_ADMIN_KEK_FILE` | none | Path to the admin keyring JSON file (`{"activeKeyId":"<id>","keys":{"<id>":"<base64 of 32 bytes>"}}`, 1 to 16 keys), read by the [secret file reader](#token-engine-secret-files) in `hybrid` and `postgres-primary` (`service/admin/secrets.ts`). Enables `sealed-db` secrets in Postgres (including pasted admin-agent bot tokens and personal connector tokens) and supplies the `credential-fingerprint/v1` subkey ahead of `TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE` and `<registry>.key`. Unreadable or invalid files stop startup with `setting-invalid: TOKEN_AGENT_ADMIN_KEK_FILE`; unset, `sealed-db` agent tokens are refused with `409 sealed-secrets-disabled` | Operator, to store sealed secrets in Postgres or enable personal connector sign-in |
| `TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR` | none | Absolute path to a dedicated folder holding `host-ref` bot token files (`<agentId>.token`, referenced as `file:<agentId>.token`) for agents created through the admin API (`service/admin/agent-token.ts`). Checked by real path in `hybrid` and `postgres-primary`: it must be an existing directory that neither is, holds, nor sits inside the claimed-tokens folder, connector secrets folder, admin secret file folders (`TOKEN_AGENT_ADMIN_TOKEN_FILE`, `TOKEN_AGENT_ADMIN_KEK_FILE`), workspace root, or skills folder, else startup stops with `setting-invalid: TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR`. Each token file is read by the [secret file reader](#token-engine-secret-files); unset, `host-ref` agent tokens are refused (`token-dir-unset`) | Operator, to keep admin-agent bot tokens in host files |
| `TOKEN_AGENT_ADMIN_FAILED_SIGNINS_PER_MINUTE` | `10` | Failed sign-ins one remote address may make in a minute before the rest of that minute gets `429 signin-throttled`. A whole number from `1` to `10000`, read only while the listener is on; else `setting-invalid: TOKEN_AGENT_ADMIN_FAILED_SIGNINS_PER_MINUTE`. A valid bearer from a throttled address still signs in; a signed relay app request from it does not | Operator, rarely |

Make the root token with `openssl`, so it has 256 random bits rather than
only the 32-character minimum:

```sh
umask 077
openssl rand -hex 32 > /path/to/admin-root-token
```

That writes 64 hex characters, owner-only (`0600`).

TLS is required off loopback, and the engine does not provide it. The admin
listener serves plain HTTP and has no TLS setting, while a bearer token
crosses the wire in its `Authorization` header. Put a TLS-terminating proxy or
ingress in front, and keep the hop from it to the listener on loopback or on a
network only that proxy can reach. The engine does not check this. It accepts a private
address without `TOKEN_AGENT_ADMIN_PUBLIC_BIND`, and anyone who can read that
network can read a token. The failed sign-in count keys on the socket's remote
address, so behind a proxy every caller shares the proxy's count.

These limits are fixed in code: per caller, `120` reads and `30` writes a
minute, and for the relay app across all its actors, `600` reads and `150`
writes a minute (`429 rate-limited`); a body of at most 64 KiB, or 16 KiB on
`/v1/admin/tokens` (`413 body-too-large`); a relay app signature at most
`300` seconds from the engine's clock; and at most `10,000` remembered relay
app nonces (`429 busy`). A minted token lasts `90` days unless the mint asks
for `1` to `3650`.

### Turning tools off

Git defines the ceiling of tools and skills, an agent's registry entry or
Rocket.Chat Agents page record chooses within it, and host exclusions below
still win. Switching a capability off stops new use while earlier evidence
stays in the conversation.

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `AGENT_CORE_TOOLS_OFF` | none | Comma-, space-, or newline-separated tool IDs from `service/tools/catalogue.ts` disabled for the deployment | Operator |

Every ID in `AGENT_CORE_TOOLS_OFF` must be enabled by the team's `team.json`
(unknown IDs stop startup naming their position). Disabled tools need no
credentials, are not registered (so the model cannot call them), and are
omitted from `about_me`.

### Offline profile (air-gapped networks)

For an engine on a network with no way out to the internet. With the switch on,
the engine refuses to start while a model route, web search, a public tool's
setting, one of its service addresses or a proxy setting points at a public
host, and it holds back the tools that need the internet. It does not check
Postgres, it cannot see where a private server sends traffic next, and it is
not a firewall. It is off
by default.

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `AGENT_CORE_OFFLINE` | `false` | `true` turns the offline profile on; any value other than `true` or `false` stops start-up | Operator |

With it on, start-up stops when any of these is set to a public destination:

- a model route whose data policy is not `operator-local`, in the single route
  (`AGENT_CORE_MODEL_DATA_POLICY`) or in a routes document
  (`TOKEN_AGENT_MODEL_ROUTES_FILE` or `TOKEN_AGENT_MODEL_ROUTES`), every route
  including one turned off, or a model address that is link-local
  (`169.254.0.0/16` or `fe80::/10`, where a cloud's metadata service answers)
  or AWS's IPv6 metadata address `fd00:ec2::254`.
  A routes reload, or a routes change through the admin API, with such a route
  is refused as `invalid` and the running routes stay;
- `AGENT_CORE_WEB_PROVIDER` `brave` or `tavily`, or `searxng` with
  `AGENT_CORE_WEB_DATA_POLICY` `provider-attested` or a link-local or metadata
  `AGENT_CORE_WEB_ENDPOINT`;
- `AGENT_CORE_WEATHER_CONTACT`, `AGENT_CORE_GITHUB_TOKEN`, Jira credentials
  (`AGENT_CORE_JIRA_EMAIL`, `AGENT_CORE_JIRA_API_TOKEN`) and
  `TOKEN_AGENT_KEY_READ_SECONDS` (OpenRouter's key read);
- `TOKEN_AGENT_RC_URL`, `TOKEN_AGENT_PAGE_URL`, `AGENT_CORE_ROCKETCHAT_APP_URL`,
  `TOKEN_AGENT_RELAY_NOTIFY_URL`, `TOKEN_AGENT_RELAY_ROLES_URL`,
  `TOKEN_AGENT_RELAY_UPDATE_URL` and `TOKEN_AGENT_SANDBOX_URL`, unless each is
  a private-network or loopback address (never link-local or metadata), a
  `unix:` socket, or a name whose every address is one when the engine starts. A name that does not resolve at start
  is refused too;
- `HTTP_PROXY`, `HTTPS_PROXY` or `ALL_PROXY`, in either case, on the same terms.
  The refusal names a lowercase one by its capitalised name.

The refusal names the settings to change, never a value, in the start log:
`{"event":"token-agent-startup-failed","step":"configuration","errorClass":"SettingRefusal","reason":"offline-public-destination","settings":["AGENT_CORE_MODEL_DATA_POLICY","AGENT_CORE_OFFLINE"]}`.

The model address is a literal loopback or private-network IP address, as
`operator-local` already requires. Internal host names for a model server come
in a later release. A private model server or SearXNG that forwards requests
to the internet is outside what the engine can see: turn off its own upstream
engines and outbound access.

Tools that reach a public site (the docs tools, weather, every GitHub and Jira
tool, and web search unless it is a local SearXNG) are left out of the host's
tools, as if listed in `AGENT_CORE_TOOLS_OFF`, and need no credentials. An
agent that ticks one still starts and answers without it: `/healthz` and the
status check report it withheld as `not-available-offline`. The Agents page
shows it once it carries that reason. Connectors reach only addresses inside
their own `privateRanges`; a connector without them cannot connect and is
withheld as unreachable. A connector registered by name is still looked up in
DNS before its address is refused, so its name reaches your resolver. Mastra's
telemetry and its provider-list downloads are always off
(`MASTRA_TELEMETRY_DISABLED`, `MASTRA_OFFLINE`, set by the engine itself).
Start-up logs one `offline-profile-active` line.

### Changing a setting

- **Routes file (`TOKEN_AGENT_MODEL_ROUTES_FILE`), registry (`TOKEN_AGENT_REGISTRY`), or model key files (`apiKeyFile`, `AGENT_CORE_MODEL_API_KEY_FILE`):**
  - Replaced model key files on healthy routes are picked up automatically
    within 30 seconds by the stat-only check (`KEY_FILE_CHECK_MS`), and
    `key-unavailable` routes retry reading on every 30-second check while the
    file exists (so permissions-only fixes such as `chmod 0600` also recover
    automatically within about 30 seconds with no reload signal required).
  - Edit `TOKEN_AGENT_MODEL_ROUTES_FILE` or `TOKEN_AGENT_REGISTRY` (or force an
    immediate key-file check and auth-failure probe) and reload without a
    restart using a signed `POST /reload`, or `docker compose -f compose.yml kill -s HUP engine`
    ([how `SIGHUP` and `POST /reload` differ](operating.md#running-the-service)).
    On signed `POST /reload`, the engine validates the routes document whole,
    stages new routes and reads key limits before publishing them in one step,
    and only then runs the registry step:
    - Validation refusals and pre-publication `stopping` refusals answer HTTP
      `409` with `scope: "routes"`, publishing nothing from the new document
      (keeping the previous catalogue, routes, caps, and ceilings; during
      shutdown, routes still stop because the host is shutting down) and
      leaving the registry unread.
    - If shutdown starts after route publication, the published routes stay
      published (with their `token-agent-model-routes-reload` applied line
      logged), agent rebuilds are skipped, and the registry step refuses
      `POST /reload` as stopping across both file and Agents page modes,
      answering HTTP `409`
      `{"outcome":"refused","version":<registry>,"reason":"stopping"}` (no
      `scope`, no `routes` field) and logging the request's
      `token-agent-reload` refusal.
    - An unexpected error answers HTTP `409` with `scope: "routes"`,
      `reason: "unavailable"` with no rollback (if it happens after publication
      while applying routes to agents, the new routes remain published and the
      registry is not read by that request).
    When applied, unchanged routes keep running untouched, only agents bound to
    changed routes rebuild, stop, or start, unavailable routes probe
    immediately, and OpenRouter key ceilings refresh while keeping their open
    holds and settled charges. Host-level settings and agent identities still
    require a restart.
- **Other environment or secret changes (`engine.env`, `.env`, inline `TOKEN_AGENT_MODEL_ROUTES`, other mounted secret files):** update the file and recreate the engine container (`docker compose -f compose.yml up -d --no-deps --force-recreate engine`; see [Running the token engine](../deploy/engine/README.md)).

### Helper and CLI-only settings

The token engine process itself never reads either environment variable below;
do not put them in `engine.env`. They are read only by standalone operator
helper and CLI commands:

| Setting | Read by | What it does | Owning guide |
| --- | --- | --- | --- |
| `AGENT_CORE_POD_UID` | Run-custody recovery helper (`service/workspace/run-fence.ts`) | Recovery Pod UID for `--custody-recover` and `--clear-partial-marker` only | [Sandboxed commands](operating.md#sandboxed-commands-opt-in) |
| `AGENT_CORE_SHARED_CONFIG` | Operator connector CLI (`service/connectors/command.ts`) | Path to a JSON file supplying `seats.connectors` paths and discovery `maxFrameBytes` to the connector CLI only; the token engine reads `TOKEN_AGENT_CONNECTORS_FILE` and `TOKEN_AGENT_CONNECTOR_SECRETS_DIR` instead | [Connector CLI input](connectors.md#connector-cli-input-serviceconnectorscommandts) |

## Peer bots

`AGENT_CORE_PEER_BOTS` (empty by default) is a JSON array string listing
neighbour bots that [`about_me`](glossary.md#about_me) can describe (without an
entry for a bot, `about_me` says it does not know it; changes nothing about
access; listing the bot's own username stops startup; restart after editing).
Each entry has four fields, each one line of text:

| Field | Meaning |
| --- | --- |
| `username` | Bot's Rocket.Chat username (with or without `@`) |
| `name` | Display name, so a person who types the name is understood (the bot writes the mention alone, which Rocket.Chat renders as the name when real names are enabled) |
| `scope` | One-line scope (<= 300 chars) |
| `howToAsk` | One-line usage hint (<= 300 chars) |

```sh
AGENT_CORE_PEER_BOTS='[{"username":"help-agent.bot","name":"Help Agent","scope":"Company runbooks, internal guides, and release questions.","howToAsk":"Use /agent help <question>, or mention @help-agent.bot in an allowed room."}]'
```

### Model usage and budget estimates

Per-million-token prices (`service/usage-config.ts`) are non-negative decimals
up to 1 billion (prices, the monthly budget, and the warning percentage all
allow up to 9 fractional digits; one shared currency). In multi-route mode
(`TOKEN_AGENT_MODEL_ROUTES_FILE` or `TOKEN_AGENT_MODEL_ROUTES`), per-route USD
prices and route classes live inside the routes document (setting
`AGENT_CORE_MODEL_*_PRICE_PER_MILLION` is refused, and
`AGENT_CORE_USAGE_CURRENCY`, if set, must be `USD`). In single-route mode on a
`priced` route or the unclassed OpenRouter default, the token engine requires
`AGENT_CORE_USAGE_CURRENCY=USD` and all three model price variables whenever
Agents page mode (`TOKEN_AGENT_PAGE_URL`) or any host/agent daily budget
(`dailyBudgetNanoUsd`, `maxAgentDailyBudgetNanoUsd`) is configured, so per-call
costs can be charged against daily budgets and reconciled with
`TOKEN_AGENT_KEY_READ_SECONDS` ([Model usage](operating.md#model-usage)).
A priced call whose provider reports no usage, or `0` input tokens, is charged
one turn's hold (`turnReserveNanoUsd`) against the agent, host and route daily
caps as an estimate per call, since its real cost is unknown; the real cost can
be higher. It still counts in `unreported_calls`.
Routes declared `unmetered` or `local` forbid `AGENT_CORE_MODEL_*_PRICE_PER_MILLION`
(and `prices` in a routes document), charge `0` nano-USD against dollar
budgets, and report a known `0` cost in `USD` (or `AGENT_CORE_USAGE_CURRENCY`
when set on a single route) in `agent-core usage`:

| Setting | Default | What it does | Who changes it |
| --- | --- | --- | --- |
| `AGENT_CORE_USAGE_RETENTION_DAYS` | `400` | Daily usage retention (`31` to `3650` days; validated and passed to `postgresTokenUsage`; cumulative totals kept; automatic daily usage sweep is not yet scheduled in `service/token-agent/main.ts`) | Operator |
| `AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION` | unset | Uncached input price per million tokens (required for budgeted token deployments) | Operator |
| `AGENT_CORE_MODEL_CACHED_INPUT_PRICE_PER_MILLION` | unset | Cached input price per million tokens (set with input and output, `0` allowed) | Operator |
| `AGENT_CORE_MODEL_OUTPUT_PRICE_PER_MILLION` | unset | Output price per million tokens (including reasoning tokens) | Operator |
| `AGENT_CORE_USAGE_CURRENCY` | unset | 3-letter uppercase currency code (required with prices; must be `USD` for token-engine daily budgets) | Operator |
| `AGENT_CORE_USAGE_MONTHLY_BUDGET` | unset | Legacy usage-report monthly budget (token-engine spending caps use per-agent/host `dailyBudgetNanoUsd` instead) | Operator |
| `AGENT_CORE_USAGE_WARNING_PERCENT` | `80` | Legacy monthly budget warning threshold (`>0` to `100`) | Operator |

## App settings

The token relay app (`tools/token-app/`) has three main settings on its
Rocket.Chat settings page: the engine URL, the relay secret, and optional name
overrides (`routes_json`, empty `{}` by default). Optional settings turn on
`/agent-admin` (`admin_url`, `admin_secret`) and one-step agent creation
(`provisioning_user_id`, `provisioning_token`, relay `0.9.0`). [Its README](../tools/token-app/README.md#settings)
explains each one. `agent-core app install` never writes them, and
`agent-core app show` reports which required settings are unset, and whether
`routes_json` is not empty and not a valid map, without printing a value.
