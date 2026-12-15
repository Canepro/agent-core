# What the app, engine and Rocket.Chat send

This guide is for developers and integrators working on the HTTP routes and
JSON contracts between Rocket.Chat, the Agent Core relay app, and the token
engine. Use it to check active wire routes, Agents page report contract
versions, and schema rules.

`service/main.ts` boots the token engine (`service/token-agent/main.ts`), which
serves only `POST /relay`, `POST /reload`, `POST /v1/usage`,
`POST /v1/entry-check` (only when the Agents page is its registry source), and
`GET /healthz`
on `TOKEN_AGENT_PORT` and returns HTTP `404` for every other path (opt-in
Prometheus `GET /metrics` runs only on its own separate listener when
`TOKEN_AGENT_METRICS_PORT` is set; see
[operating.md](operating.md#prometheus-metrics-opt-in)). The earlier per-team
Rocket.Chat app and shared-engine bridge were retired when the token engine
replaced them (superseding ADR 0062 and
ADR 0063).

Language-neutral schemas live in
[`service/contract/json/`](../service/contract/json/), each identified by
contract version and message name. After changing a Zod shape in
`service/contract/`, regenerate them with `node service/contract/generate.ts`.

This guide separates:

1. The active token-engine and token-relay HTTP routes (`service/signing.ts`,
   `service/token-agent/ingress.ts`, `tools/token-app/`).
2. The retained agent-builder record, catalogue, audit, switching, and
   reserved sender-attestation contracts in `service/contract/json/`.
3. Historical compatibility notes for legacy v1/v2 chat messages (`service/server.ts`)
   and legacy contract fixtures.

## Active token-engine and token-relay routes

The token relay app (`tools/token-app/`) and token engine
(`service/token-agent/main.ts`) sign HTTP requests in both directions with
`service/signing.ts`: HMAC-SHA256 of `<unix seconds>.<exact body>` keyed by the
relay secret (`TOKEN_AGENT_RELAY_SECRET_FILE` / `relay_secret`), in headers
`x-agent-core-timestamp` and `x-agent-core-signature`, with a 5-minute default
clock-skew window (`maxSkewSeconds = 300`) and in-memory nonce replay caches
kept for twice that window (10 minutes):

- **Relay app to token engine (`POST /relay`, `service/token-agent/ingress.ts`):**
  forwards signed JSON events (`kind: "slash"`, `"retry"`, `"vote"`,
  `"approval"` on Agent Core relay app `0.1.5` or later, or `"status"` on
  `0.1.6` or later) carrying a fresh UUID `nonce`, `agentId`, room/user
  metadata, and either slash text, retry target `replyId`, vote direction
  (`"up"` or `"down"`), approval `actionId` and `decision` (`"approve"`,
  `"approve-thread"`, `"approve-room"`, or `"deny"`), or a status request.
  Returns a JSON outcome (`accepted`, `refused`, `200 { outcome: "status", status }`
  for `"status"` requests, or HTTP `503` `unavailable`, including
  `asker-roles-unavailable` when the relay role lookup fails); on a
  slash-command or status room refusal (or DM `asker-no-allowed-room`) after
  the asker check passes, the response also carries `hint` and `botUserId` so
  the Agent Core relay app can format a private room hint. An accepted vote
  also carries `recorded` (`"new"`, `"changed"` or `"same"`), and relay `0.1.8`
  tells the voter privately in the answer's thread what their click did. The
  relay formats status replies, vote notes and refusals as private notices
  (`parseUrls: false`) and never posts a room message of its own.
  Relay `0.5.0` adds signed `personal-allow`, `personal-disconnect` and
  `personal-share` clicks with the agent, clicker, direct message room and
  clicked message ids. Allow and Disconnect name the connector registration
  (`registrationId`). Share names the
  single-use button (`shareId`). The engine reads the destination and
  answer from its own records.
- **Operator or source to token engine (`POST /reload`,
  `service/token-agent/ingress.ts`):** signed `{ "kind": "reload", "nonce": "<uuid>" }`
  triggering a whole-document model routes reload when either
  `TOKEN_AGENT_MODEL_ROUTES_FILE` or inline `TOKEN_AGENT_MODEL_ROUTES` is set
  (re-reading the file on disk for `TOKEN_AGENT_MODEL_ROUTES_FILE`, or
  re-checking key files, down routes, and ceilings against the startup document
  for inline `TOKEN_AGENT_MODEL_ROUTES`), returning
  `routes: { version, changed }`, followed by a whole-registry reload (`200`
  `applied`, or `409` `refused` with `scope: "routes"` on a routes refusal or
  without `scope` on a registry refusal).
- **Operator CLI to token engine (`POST /v1/usage`,
  `service/token-agent/ingress.ts`):** signed `{ "kind": "usage", "nonce": "<uuid>" }`
  read-only endpoint (max `1000`-byte body, `401` on replayed nonce) used by
  `agent-core usage`. Settles queued usage writes across built agents for up to
  2 seconds and returns HTTP `200` with the JSON `UsageReport` (or `503` on
  read failure).
- **Agents page server to relay app (`POST /entry-check`,
  `tools/token-app/`, requires `0.8.0` or later):** signed with the same
  `relay_secret` headers over the exact JSON body
  `{ "kind": "page-entry-check", "nonce": "<uuid>", "editorId": "<user id>", "manageAgentRoles": ["<role id>", ...], "engineId": "<engine id>", "agentId": "<seat id>", "record": { ... } }`
  (body at most 68 KiB, the 64 KiB record cap plus 4 KiB; at most 50 role ids
  of at most 64 characters each; `record` a 1.1.0 candidate). Only the
  Rocket.Chat server calls it, after it has authenticated the editor, checked
  the AI licence and authorized the create or update. The Rocket.Chat server
  becomes a `relay_secret` holder: it reads the Agent Core app's own
  `relay_secret` setting on the server and never sends it to the browser.
  The relay trusts the server's authentication, licence check, authorization
  of this `agentId` and the signed role list. It re-checks only that the named
  editor is a live, active user holding one of those roles, which is not a
  boundary against another `relay_secret` holder. The Rocket.Chat server
  signs the authenticated editor's user id and the ids of the workspace
  roles that grant `manage-ai-agents` now; neither field comes from the
  browser. The relay
  refuses without calling the engine on a bad signature (`401`), a replayed
  nonce (`409`, ten-minute cache), a wrong `kind` or shape (`400`), an
  oversized body (`413`), a full nonce cache (`429`), or an editor who is not
  a live, active user holding one of the signed roles (`403`). Otherwise it
  sends `engineId`, `agentId` and `record` to `POST /v1/entry-check` at its fixed
  `engine_url` with a fresh signature and nonce, and returns the engine's
  status, verdict and advice unchanged. It answers `503` when the engine's
  answer is missing or invalid or the user lookup fails. The relay decides no
  zones and writes no advice. A page that calls this check blocks Save only for
  an HTTP 200 refusal. If the check is unavailable, the engine differs or
  the agent is unknown, the page can warn the editor and continue. The
  engine checks the saved revision again before running it.
- **Relay app to token engine (`POST /v1/entry-check`,
  `service/token-agent/ingress.ts`):** signed
  `{ "kind": "entry-check", "nonce": "<uuid>", "engineId": "<engine id>", "agentId": "<seat id>", "record": { ... } }`
  read-only check available before a save, reached through the
  relay's `POST /entry-check` (body at most 64 KiB plus 1 KiB, `409` on a
  replayed nonce). The page update for report 1.10.0 does not yet call this
  check. The engine decodes and judges the 1.1.0
  record exactly as it would judge that seat's next published version
  (`page-source.ts` `checkEntry`) and answers `200 { "outcome": "ok" }` or
  `200 { "outcome": "refused", "reason": "<fixed code>", "advice"?: "<bounded sentence>" }`,
  the same code and advice the seat report would carry (for `connector-zone-mixed`
  and `connector-memory-off`, advice names the declared zone and up to 5 conflicting
  tool IDs from the checked record, capped at 500 characters). The engine
  checks `engineId` first. A different ID returns
  `409 { "outcome": "refused", "reason": "engine-mismatch" }`. The relay
  passes this response through unchanged. After the page picks a seat, a
  version 1 candidate can use a declared free seat, retry a claim without
  a first record, or use a fresh dynamic ID when dynamic places are on.
  The check uses the seat's credential grants and the host room limit.
  The check neither reserves the seat nor mints a token or saves a record. Place capacity and the claim gate are not part of
  the check; the page reads them from the offer. A retired or any other
  unknown seat is `400 unknown-agent`. A code the server's model setup causes (a
  model route missing, off or without its key, or a model with no price:
  `page-report.ts` `REFUSAL_FIXED_BY`) carries advice that the operator
  fixes that setup. For a model with no price, an administrator may instead
  pick another available model on the Agents page. It writes nothing and logs one
  `page-entry-checked` line with the seat ID and reason. A check that fails answers
  `503 { "error": "entry check unavailable" }` and logs
  `page-entry-check-failed` with the error's class and code only. Served only
  when the Agents page is the registry source.
- **Health probe (`GET /healthz`, `service/token-agent/host.ts`):** unsigned
  readiness and listening summary returning HTTP `200` (`ok: true`) while at
  least one agent is listening and at least one configured model route is
  `available`, and HTTP `503` (`ok: false`) when no agent is listening or every
  configured model route is `unavailable`. The JSON body lists `listening`,
  `status` (`"ok"` or `"degraded"`), `connectorActions` (host-level boolean
  for `TOKEN_AGENT_CONNECTOR_ACTIONS`, distinct from the per-agent
  `connectorActions` field in `about_me`, which is true only when that specific
  agent holds a live acting connector tool; see
  [Running the service](operating.md#running-the-service)), `ok`, each agent's
  `agentId`, `listening` (`false` for an Agents page agent switched off by
  its setup, which listens only to tell each asker once that it is off),
  `tokenState`, `tools` (`"ok"` or `"degraded"`), integer `withheld` count,
  deduplicated fixed `reasons` (with zero tool ids or connector names), and
  optional `files` (`"none"`, `"thread"`, or `"room"`),
  `routes` (`routeId`, `provider`, `state`, and optional `reason`, one per
  configured route; no keys, paths, caps, or spend; keep the engine port on
  loopback or a private network), plus `roleSource` (`relay`, `users-info`, or
  `none`),
  `missingRolesPolicy` (when `none`), and `roleLookup` (`{ "state": "ok" }` or
  `{ "state": "failing", "since", "reason" }`, when `relay`). Withheld connector
  tools alone set `status` and the affected agent's `tools` to `"degraded"` and
  never turn HTTP `200` into `503`.
- **Token engine to relay app (`POST /update`, `tools/token-app/`):** signed
  in-place updates for a message written by the named agent's bot user, with
  monotonic `seq` ordering and `final: true` fencing (`409` `stale` on out-of-order
  or post-final writes; see
  [How an update is checked](../tools/token-app/README.md#how-an-update-is-checked)).
- **Token engine to relay app (`POST /notify`, `tools/token-app/`, requires `0.1.3` or later):**
  signed structured room-hint request sent after a live `@mention` in an
  unallowed room or a DM `asker-no-allowed-room` refusal by an eligible asker.
  Verifies signature, nonce, bot role, active non-bot/non-guest/non-anonymous
  target user, target room type and membership, and a 60-second
  per-agent/per-person cooldown, then formats and delivers one private
  ephemeral room-hint line (`parseUrls: false`, zero room messages). When zero
  visible destinations remain and `dmAllowed` is false, `POST /notify` returns
  HTTP `200` `{"notified": false, "reason": "no-visible-destination"}` with
  total live silence and leaves the cooldown untouched (see
  [How room hints work](../tools/token-app/README.md#how-room-hints-work-post-notify-and-agent)).
  From relay `0.2.2`, the same route also takes `reason` (`queued`, `busy`,
  `user_busy`, `hourly_limit`, `daily_limit` or `questions-disabled`) and an
  optional `threadId` in place of the hint fields, after a live `@mention`
  that waits or is refused as busy or under a question limit, with its
  cooldown per outcome (see
  [Queued, busy and limit notices](../tools/token-app/README.md#queued-busy-and-limit-notices-post-notify-022)).
  Relay `0.5.0` also accepts `answered-in-dm` and `ask-in-dm` once per
  question, without the cooldown. Only the asker sees these notices.
- **Token engine to relay app (`POST /asker-roles`, `tools/token-app/`, requires `0.1.4` or later):**
  signed `{ "nonce": "<uuid>", "userId": "<chatId>" }` lookup answering minimal
  zero-PII JSON (`{ "found": true, "roles": [...], "type": "...", "active": boolean, "federated": boolean }`
  or `{ "found": false }`, with `"federated": boolean` added in `0.1.6` and
  required for offline status checks; `0.1.4`-`0.1.5` omit `federated`, so
  offline status checks fail closed with `asker-roles-unavailable`) via the
  relay's existing `user.read` permission so bots never need
  `view-full-other-user-info`. On startup or live failure, the engine flips
  bound active listening agents in its Agents page report
  (`service/token-agent/page-report.ts`) to `availability: "unavailable"`,
  `reason: "asker-roles-unavailable"`, plus `advice` on report contract
  `1.3.0+` (omitted at `1.2.0`), with no report contract version bump.
- **Direct bot-token traffic:** mentions, direct messages, opening placeholders,
  plain-text updates and relay-update fallbacks, and scoped thread/file/room
  reads travel directly between `service/token-agent/` and Rocket.Chat over
  each agent's bot personal access token
  ([How it works](how-it-works.md#one-question-end-to-end)).
- **Scoped memory keys:** `token-<agentId>-rc-<threadId>`
  (`service/token-agent/presence.ts`).

### Agents page report contract (`1.2.0` to `1.10.0`)

In Agents page mode (`service/token-agent/page-report-contract.ts`,
`service/token-agent/page-report.ts`), the token engine negotiates the highest
report contract version offered by the workspace that the engine can build now,
falling back to `1.2.0` when the workspace offers no supported version.
The engine waits for a fresh offer of `1.10.0` before starting page agents.
Older reports let the two sides negotiate and carry upgrade advice from
`1.3.0` on. A downgrade stops page agents until the offer recovers.
A refused report changes the offer only if the reply includes a valid,
nonempty version list. An authentication error without a list leaves the
last offer in effect.

- **`1.2.0`:** default baseline; adds `seats[].allowedTools` and
  `catalogue.toolEntries` to `1.1.0`.
- **`1.3.0`:** adds approved connector tools to `catalogue.tools`,
  `catalogue.toolEntries` (with operator scope `note`), and
  `seats[].allowedTools`, plus `seats[].advice` on zone refusals (naming the
  declared zone and up to 5 conflicting tool IDs from that agent's record,
  capped at 500 characters, falling back to fixed text when detail is
  unavailable) and failing relay role lookups. Highest version built when no `setup` block can
  be sent (`SEAT_REPORT_HIGHEST_WITHOUT_SETUP`). The Agents page rejects the
  whole report if any tool note falls outside 20 to 500 characters.
  Seat advice is allowed only when the seat is unavailable or its tools
  are degraded. The complete message must fit 500 characters through 1.5.0
  and 2,000 characters from 1.6.0. When a healthy agent keeps its previous
  version after a refused save, the report carries that accepted version.
  Check `/agent-admin` for the refusal and what to change. The entry check
  also returns advice to clients that call it before saving.
- **`1.4.0`:** adds the `setup` block (`connectors`, `zones`,
  `credentialGroups`, and `modelRoutes` when configured). Inside
  `setup.connectors[].tools[]`, a stored approval whose definition no longer
  hashes to its own stored digest reports `approved: false`, `dropped: false`,
  and `refusedReason: "tool-needs-reapproval"` without writing a remote drift
  drop.
- **`1.5.0`:** adds per-agent `removing` state and `removal` observation
  (`operationId`, `releasedAt`).
- **`1.6.0`:** adds per-running-agent connector tool health (`toolHealth`:
  `"ok"` or `"degraded"`, `withheld`: `[{ tool, reason }]`, plain-text
  `advice` built from fixed sentences that may name skills and capabilities, and
  `retainedSelections`:
  `[{ tool, state: "unapproved" | "unavailable", selectable: false }]`, capped
  at 32), adds `catalogue.toolEntries[].state` (`"needs-reapproval"` or
  `"unavailable"`) so still-admissible withheld tools remain in
  `catalogue.tools` and `seats[].allowedTools` across unrelated edits, and adds
  `setup.availability` (`"available"` or `"unavailable"`).
  - On an engine started with `AGENT_CORE_OFFLINE=true`, `withheld` also
    carries built-in tools that reach a public host, with the reason
    `not-available-offline` and the advice that starts "Not available
    offline". Those tools leave `catalogue.tools` and `seats[].allowedTools`
    and appear in `retainedSelections` as `"unavailable"`, `selectable: false`.
    The contract version does not change. Receiver work required: the Agents
    page must accept this reason value and show the advice.
  - An agent saved on an older skills commit that names a skill the engine's
    commit no longer has, or an agent whose selected skill is missing a needed
    capability or runner, keeps running without that skill. Its `toolHealth` is
    `"degraded"` and its `advice` names the skill, with `withheld` listing only
    connector or offline tools. The contract version does not change.
  - When `TOKEN_AGENT_CONNECTORS_FILE` cannot be read and `1.6.0` or later is
    negotiated, the engine sends
    `setup: { availability: "unavailable", reason, credentialGroups, modelRoutes? }`
    (plus `connectorActions` from `1.7.0`), omitting `connectors` and `zones`
    and skipping connector definition uploads so Rocket.Chat keeps its last
    stored setup instead of treating connectors as deleted, while still
    carrying `setup.modelRoutes` (model routes do not come from the connector
    file).
  - When setup is unavailable and the workspace offers only versions below
    `1.6.0` (`1.2.0` to `1.5.0`), the engine skips `1.4.0` and `1.5.0`
    (`SEAT_REPORT_VERSIONS_NEEDING_SETUP`) and falls back to `1.3.0` without
    `setup` (and therefore without `setup.modelRoutes`) until the connector
    file is readable again.
  - **Receiver work required (not implemented or verified by this engine):**
    Rocket.Chat must adopt `1.6.0` on its receiver and Agents page UI to render
    `toolHealth`, `withheld`, `advice`, and `catalogue.toolEntries[].state`, to
    handle `setup.availability: "unavailable"` without overwriting stored
    connectors or zones, and to preserve `retainedSelections` cleanly. For
    `retainedSelections` (`selectable: false`), the receiver must render each
    entry as a visible disabled or revoked badge beside the agent's tools
    rather than silently stripping it on unrelated edits, and must require
    explicit administrator confirmation to remove those selections before
    publishing a new agent record version. The engine refuses any new version
    that still names an unapproved tool with `seat-tool-connector-unapproved`,
    and cannot tell an intentional administrator removal apart from a receiver
    silently dropping the selection.
- **`1.7.0`:** carries everything `1.6.0` does (`toolHealth`, `withheld`,
  `retainedSelections`, `catalogue.toolEntries[].state`, and
  `setup.availability`) and adds `setup.connectorActions` (boolean: the
  host-level `TOKEN_AGENT_CONNECTOR_ACTIONS` setting, distinct from the
  per-agent `connectorActions` field in `about_me`, which is true only when
  that specific agent holds a live acting connector tool). The field is sent on
  both `availability: "available"` and `availability: "unavailable"` setups,
  including when `TOKEN_AGENT_CONNECTORS_FILE` is unset or unreadable.
  Workspaces negotiating `1.5.0` or `1.6.0` (or below) never receive
  `setup.connectorActions`. Report contract `1.7.0` is frozen at this shape
  (`setup.connectorActions` over `1.6.0`); every later `P4b` report addition
  (connector list, review state, tool picker fields) takes a later contract
  version above `1.8.0`
  (ADR 0072).
  - **Receiver work required (not implemented or verified by this engine):**
    Rocket.Chat must negotiate `1.7.0` on its receiver, store
    `setup.connectorActions`, and display the connector-actions state on the
    Agents page.
- **`1.8.0`:** carries everything `1.7.0` does (`toolHealth`, `withheld`,
  `retainedSelections`, `catalogue.toolEntries[].state`, `setup.availability`,
  and `setup.connectorActions`) and adds dynamic-place capacity reporting and
  live limit negotiation (`service/token-agent/places.ts`,
  `service/token-agent/page-report.ts`,
  ADR 0075):
  - **Engine to page (`POST /api/experimental/ai-agents.engine.report`):**
    - `capacity`: engine place, route, and report-usage counts:
      - `activePlaces`: count of non-retired bound places currently held by this
        engine.
      - `maxPlaces`: effective place ceiling (`effectiveMaxPlaces`, the minimum
        of admin `maxPlaces`, operator ceiling, `effectiveReportSeats - 5`,
        `worstCaseSeats`, and `500`), not the raw admin-requested value.
      - `dynamicPlaces`: boolean indicating whether dynamic claiming
        (`TOKEN_AGENT_CLAIMED_TOKENS_DIR`) is enabled.
      - `activeModelRoutes`: count of available model routes named in this
        report after peer route-cap trimming.
      - `maxModelRoutes`: echoed admin model-route picker limit
        (`peer.adminMaxModelRoutes`, default `32`) for the Agents page picker;
        engine route trimming and `peer-route-cap` reload refusal follow
        `peerLimits.maxModelRoutes` and `TOKEN_AGENT_MAX_MODEL_ROUTES`, not
        this field.
      - `claimedRooms`: host room limit in the older report format (empty
        when no limit is configured).
      - `defaultAllowedTools`: sorted host ceiling tool IDs (`team.tools`).
        It is the same on every version from `1.8.0` and is not the list a new
        Agents page agent may get; `1.9.1` sends that list as
        `newAgentAllowedTools`.
      - `operatorMaxPlaces?`: optional operator hard place ceiling
        (`TOKEN_AGENT_MAX_AGENTS`, omitted when unset on a page host).
      - `operatorMaxModelRoutes`: operator route ceiling
        (`TOKEN_AGENT_MAX_MODEL_ROUTES`, always present on page hosts, default
        `32`).
      - `reportBytesUsed`: exact UTF-8 serialized byte length of the report
        JSON containing it (`stampReportUsage`).
      - `reportBytesLimit`: negotiated effective byte cap
        (`effectiveReportBytes`).
      - `reportSeatsUsed`: count of rows in `seats[]` of this report.
      - `reportSeatsLimit`: negotiated effective seat cap
        (`effectiveReportSeats`).
    - `seatsTruncated?`: `true` whenever the send-time degrade ladder reached
      tier `4` and omitted any seat row (claimed or removal) to stay within
      `effectiveReportBytes` and `effectiveReportSeats`; omitted otherwise and
      never sent below `1.8.0`.
    - `refusedClaims?`: up to `32` `{ seatId, claimId?, reason }` entries from
      the engine's claim gate carrying only the five wire refusal codes
      `capacity-full`, `seat-collision`, `seat-retired`, `agent-not-bot`, and
      `seat-id-invalid`, omitted when empty. `retired-store-unavailable` is
      logged and retried locally and never sent on the wire in `refusedClaims`.
      Queued refusals stay until a `2xx` report acknowledges the exact sent
      slice so a failed post does not lose them.
  - **Page to engine (`200` report reply):** may add:
    - `limits`: `{ maxPlaces (1..500, default 50), maxModelRoutes (1..256,
      default 32) }`. `limits.maxPlaces` adjusts the engine's place ceiling
      (within operator and report bounds); `limits.maxModelRoutes` is echoed in
      `capacity.maxModelRoutes` for the page picker while engine route trimming
      and reload refusal follow `peerLimits.maxModelRoutes` and
      `TOKEN_AGENT_MAX_MODEL_ROUTES`.
    - `peerLimits`: `{ maxReportBodyBytes (262144..1048576, default 262144),
      maxReportSeats (256..500, default 256), maxModelRoutes (32..256, default
      32) }`.
    The engine validates every present field as a safe integer within those
    bounds, ignores invalid or below-floor values (keeping the previous value
    and logging `page-report-limits-invalid` once per field name across
    `limits` and `peerLimits`), and persists validated peer state in
    `<schema>.token_agent_peer_state` keyed by `(engine_id, page_origin)` so
    restarts above `256 KiB` keep the agreed ceiling on their first report.
    HTTP `413`, or HTTP `400` whose `acceptedReportVersions` excludes the sent
    version, resets peer state to `legacyPeer` (`256 KiB`, `256` seats, `32`
    routes, admin `maxPlaces: 50`, and admin `maxModelRoutes: 32`), using the
    `400` reply's offered `acceptedReportVersions` list when present (or
    `["1.2.0"]` when absent, such as on `413`). A transient `413` therefore
    drops raised admin limits back to `50` and `32` until the next `200` reply
    restores them.
  - **Send-time degrade order (`fitReport`):** if a report exceeds
    `effectiveReportBytes` or `effectiveReportSeats`, the engine shrinks it in
    four fixed tiers rather than throwing `report-too-large`: (1) strip
    per-seat `advice` and `retainedSelections`; (2) clear `withheld` on
    non-retiring seats; (3) omit unclaimed `provisioned` (`freeSeats`) rows;
    (4) keep removal rows (`removing` and `release-complete`) ahead of active
    claimed seats. If removal rows alone exceed the byte or seat cap, their
    optional detail is stripped first (`advice`, `retainedSelections`, and
    `toolHealth` deleted; `withheld`, `allowedRooms`, and `allowedTools`
    emptied); if removal rows still exceed either cap, they are capped too
    (`removing` before `release-complete`, each group rotated by `seatId`).
    Remaining room is filled with claimed seats rotated by `seatId` across
    cycles, setting `seatsTruncated: true` on `1.8.0` whenever any claimed or
    removal row is omitted. If even an empty seat list exceeds `maxBytes`,
    `fitReport` returns tier `4` with `degraded: true`. Because the transport
    ceiling is fixed at `1 MiB`, a degraded body between the negotiated cap and
    `1 MiB` is posted and answered with `413` (resetting peer state to legacy
    caps), while any body past `1 MiB` is refused locally by the transport; the
    engine logs `page-report-degraded` on every degraded report.
  - **Workspaces below `1.8.0`:** reports built below `1.8.0` never include
    `capacity`, `seatsTruncated`, or `refusedClaims`; `page-report.ts` clamps
    bytes to `256 KiB` and seats to `256` even when a saved peer snapshot is
    larger, and `peerRouteCap` seeds at `32` when no larger
    `peerLimits.maxModelRoutes` is stored. If the engine has more configured
    routes than the peer's route cap, it trims `catalogue.modelRoutes` and
    `setup.modelRoutes` to the cap (prioritizing routes bound to live seats),
    logs `page-report-routes-exceed-peer-limit` once, and refuses later
    route-file reloads past the cap with `peer-route-cap`.
  - **Release acknowledgement and pruning:** released seats stay in reports and
    replay across restarts while still listed in `GET tokenClaims` or report
    reply `heads`. After a `2xx` report carries a seat's `release-complete` row
    and a later reply's `heads` and `GET tokenClaims` listing both omit that
    seat, the engine stamps `release_acked_at` (`markAcked`) and prunes the row
    from active state.
  - **Receiver work required (not implemented or verified by this engine):**
    Rocket.Chat must validate cumulative `1.6.0`, `1.7.0`, and `1.8.0` fields
    before advertising `1.8.0`, enforce fixed `1.8.0` wire limits (`500` seats,
    `256` routes, `1 MiB` post-auth) independent of admin policy, merge
    `observed.seats` by `seatId` when `seatsTruncated: true` is set, return
    `limits` and `peerLimits` in `200` report replies, handle `refusedClaims`,
    and filter released seats out of `GET tokenClaims` and reply `heads`.
- **`1.9.0`:** carries everything `1.8.0` does and adds `catalogue.skillEntries`
  (`service/token-agent/page-report.ts`, `service/skill-state.ts`): one entry
  per skill the deployment's skills source serves, `{ id, name, summary, state,
  reason?, uses }`. `state` is `ready`, `ready-partial`, `greyed` or
  `needs-not-stated`, judged against the most this engine can equip (including
  configured `pageComputer` and `pageBrowser` ceilings, and distinguishing
  `browser` interactive sessions from `browser-preview`); `reason`
  says what is missing and who turns it on; `uses` lists the capability ids the
  skill names. `summary` and `reason` are plain text, one line, with no links,
  markdown, HTML or mentions, at most 300 and 600 characters; a capability id
  outside lowercase letters, digits, `:` and `-` is named only as one the engine
  does not recognise. Below `1.9.0` the field is absent. On every version from
  `1.6.0`, a running agent whose skill lacks a required capability (at save
  time or later) stays `available`, keeps the skill selected, and reports
  `toolHealth: "degraded"` with an `advice` sentence (`The skill <skill> is
  unavailable. <reason> The agent answers everything else.`). Missing
  capabilities never refuse a save (`skill-needs-unmet` is no longer emitted);
  only a skill content defect (`needs-over-limit`, `file-over-limit`, or
  unstated needs when required) refuses the save with `skill-refused` and an
  `advice` sentence naming the defect (`Ask its author to fix it, or untick
  it.`) ([Operating it](operating.md#skills)).
  - **Receiver work required (not implemented or verified by this engine):**
    Rocket.Chat must accept `1.9.0`, store `catalogue.skillEntries`, show each
    skill's state and reason in the Agents page's skill picker, and keep
    selected unavailable skills intact across unrelated edits.
- **`1.9.1`:** carries everything `1.9.0` does and adds
  `capacity.newAgentAllowedTools` (`service/token-agent/page-report.ts`): the
  sorted tool IDs a new Agents page agent may be given now. They are the host's
  tools within the credential groups the operator opens to page agents
  (`pageCredentialGroups`), the switches the host honours, and the connector
  tools it approves. The engine builds this list from the same definition as
  the agent offer, so it matches what the engine accepts on a new agent. It
  takes its own version because a page that validates `1.9.0` refuses a
  capacity field it does not know.
  - **Absent and empty differ:** an empty list means no tool may go to a new
    page agent. An absent field means the engine or the negotiated version is
    older, and the page keeps excluding GitHub and Jira tools for a new agent.
    Engines up to `0.14.0` never send it.
  - **Editing an agent does not change:** an existing page agent's tools
    follow its own row in `seats[]` (`allowedTools`), as before.
  - **Receiver work required (not implemented or verified by this engine):**
    Rocket.Chat must accept `1.9.1` or later and read `capacity.newAgentAllowedTools`,
    not `defaultAllowedTools`, for the tools it offers and accepts when an
    administrator creates an agent.

- **`1.10.0`** keeps the skill catalogue and new-agent tool list. It replaces
  `capacity.claimedRooms` and every `seats[].allowedRooms` with one required
  `capacity.roomCeiling`. No limit is `{"mode":"none","rooms":[],"locked":false}`.
  Mode `rooms` lists 1 to 500 distinct room IDs. A limit set in the engine
  configuration has `locked: true`. The page's setup read returns only
  `mode` and `locked`.
  - Both available and unavailable setup can carry `setup.warnings`. Each
    code occurs once. `room-limit-advised` includes the affected count in
    `agents` and the distinct supported credential `groups`. The count
    includes only agents with at least one such group. Warnings for agents
    that use only shared connectors stay on the host. Connector names and
    agent IDs stay out of the report warnings.
  - A page that omits `1.10.0` triggers `page-update-required` on the host.
    See [upgrade order](operating.md#host-room-limit).

## Agent builder messages for steps 2 and 3

These schemas in [`service/contract/json/`](../service/contract/json/) carry
`contractVersion: "1.0.0"` (breaking changes bump major); `version` is a
per-agent positive integer starting at 1.

- **Agent record (Rocket.Chat -> engine):** Rocket.Chat owns `ai_agents`
  (`ai-agents.*`; a file source can stand in). Each revision holds name,
  instructions, model/provider, tool ids, skill ids + shared commit, memory
  retention days (`0` disables memory), per-person hourly/daily limits, daily
  USD spend (`0` means none allowed), state, and UTC update time. Optional
  `fallbackModel` stays for compatibility and is refused with
  `fallback-model-not-granted` if set. Both the form and the file writer
  resolve each blank limit to its operator default before publish (explicit `0`
  stays `0`); missing defaults or values above operator ceilings refuse
  publication and are rechecked on read. Start with the deployment's per-person
  limits and no paid spend until the operator enables it.
- **Catalogue (engine -> Agents page):** offers tool ids, names, read/write
  classification, and available skills with their shared commit
  ([catalogueAnswer.json](../service/contract/json/catalogueAnswer.json)).
  Selecting an id or OpenAI-compatible model URL never grants access; step 2
  checks both against operator policy. Keys stay with the operator; remote model
  URLs require HTTPS by default.
- **Audit event (Rocket.Chat or engine -> audit reader):** actor id, agent id,
  revision, action, UTC time, and outcome (never instructions or chat text;
  [auditEvent.json](../service/contract/json/auditEvent.json)).

### From the stored document to the engine record

Rocket.Chat resolves a mention or direct message to the stored agent using its
routing identity (for example `botUserId`; core registration can supply that
identity when it ships) and applies its room policy (`allowedRooms`), keeping
those fields local to Rocket.Chat. Its definition read maps the stable public
agent identifier to `id` and the selected immutable revision to `version`,
serialises the revision's update time as a UTC string, resolves limits,
includes `contractVersion`, and sends only
[agentRecord.json](../service/contract/json/agentRecord.json) fields (never
MongoDB docs, room lists, or bot credentials).

## Reserved sender attestation

`senderAttestation` ([reservedRequestFields.json](../service/contract/json/reservedRequestFields.json),
[senderClaims.json](../service/contract/json/senderClaims.json)) is reserved
outside today's schemas; nothing sends or verifies it yet. Once Rocket.Chat
provides it from authenticated sessions, the relay or transport forwards
Rocket.Chat's signed assertion alongside its own signature. Claims bind person,
workspace, intended engine, agent, action (+ digest of original action bytes),
room, thread, request id, unique `eventId`, and expiry within 30 seconds of
issue. The verifier trusts the workspace's installed public key, checks those
claim bindings and times, and key distribution and rotation belong to that
integration. Step 2 must atomically claim
`(workspace issuer, intended engine, eventId)` in Postgres before acting on any
attested action (including asks and votes), across all engine copies, surviving
restart through expiry, and refusing duplicates or Postgres failures.

Today, token agents atomically claim Rocket.Chat event ids per agent in Postgres
(`service/token-agent/state.ts`), `/relay`, `/reload`, `/v1/usage`, and
`/v1/entry-check` reject
replayed UUID nonces within the freshness window in process memory, record
responses match
outstanding request id, and repeated change notifications cannot lower the
revision fence; none of these consumes the sender's `eventId`.

## Switching an agent off

Each save creates an immutable revision; drafts are visible to a
version-specific reader while leaving the public version alone, whereas
publish, rollback, and disable create a new public revision. On the token
engine, moving an active agent to `disabled` or `draft` on reload stops that
agent immediately and aborts its in-flight runs (`service/token-agent/presence.ts`).
At the generic record-source contract layer:

- **Freshness and deadlines:** operator sets maximum age in seconds (default
  30) and read deadline in milliseconds (default 2,000), measured from send on
  the engine's monotonic clock (cache hits never extend either bound). At zero
  max age, each question starts its own read after arrival, usable only by that
  question before its deadline: questions arriving more than the read deadline
  after a disable are refused while the agent stays disabled even if a push is
  lost, while a question already waiting when the disable commits may still use
  its own earlier observation within that window. Step 2 must also test a
  queued question whose read starts after a disable (even when arrival preceded
  the disable), confirming that read observes the disable. At positive max age,
  the earlier of maximum age and read deadline limits a read, and cached
  permission ends on a higher revision or max age, whichever comes first.
- **Authoritative read ([currentAgentRead.json](../service/contract/json/currentAgentRead.json)):**
  sends a fresh request id; the authoritative source observes all public
  changes committed before read start and returns request id, agent id, and
  current public revision (its `checkedAt` observation timestamp is for
  diagnostics only; replicas may serve only matching head; tombstones or
  unavailable bodies omit the record while still raising the minimum revision
  and refusing their question).
  Keep the highest trusted revision; the newest-started completed read decides
  admission (failed reads count and close admission until a fresh read
  succeeds; earlier reads may raise the fence but cannot admit or reopen).
- **Push signal ([agentChanged.json](../service/contract/json/agentChanged.json)):**
  accepted only from the trusted source; raises the revision fence immediately
  (including for in-flight reads), ignores duplicates/older signals, and never
  grants permission without a matching current read confirming a published
  record.

## Historical compatibility: legacy v1/v2 chat messages (contract 1.0.0)

The retired single-team library (`service/server.ts`, not started by
`service/main.ts`) retains v1/v2 routes and schemas in `service/contract/json/`
(`askV1.json`, `askV2.json`, `statusV1.json`, `statusV2.json`, `voteV1.json`,
`voteV2.json`, `voteRefusal.json`, `replyCallback.json`, `threadCallback.json`,
`threadProbe.json`, `fileCallback.json`) for compatibility fixtures and tests:

| Sender | Recipient and signed POST | Body and purpose (historical v1/v2) |
| --- | --- | --- |
| App | Legacy engine, `/v1/rocketchat/ask` | Question, asker, room, thread, and reply placeholder |
| App | Legacy engine, `/v2/rocketchat/ask` | Same plus saved tool/skill choices |
| App | Legacy engine, `/v1/rocketchat/status` | Legacy status read (checks optional agent id only) |
| App | Legacy engine, `/v2/rocketchat/status` | Status read with current choices |
| App | Legacy engine, `/v1/rocketchat/vote` | Click id, voter, reply, and up/down vote |
| App | Legacy engine, `/v2/rocketchat/vote` | Vote or recovery read with required agent id |
| Legacy engine | App, `/reply` | Progress, final answer, failure, or plan closure |
| Legacy engine | App, `/thread` | Read thread messages (nonce-only probe expects HTTP 400) |
| Legacy engine | App, `/file` | Read attachment by room, thread, message, file id (text reads carry offset/length) |

The legacy app supported named and unnamed requests. V2 refused
unknown top-level fields, and on ask and status it also checked the choice
fingerprint; V1 asks ignored extra fields.

**Choice fingerprint:** lowercase hex SHA-256 of UTF-8
`JSON.stringify([toolsOff, skillsOff, extraSkills])`, each list sorted by
UTF-16 code unit with no spaces (e.g. `[["docs_read"],[],[]]`; `observedAt`
excluded). Empty choice hashes to
`5ae1625b488b3935122d8dd627fe575b388a5aa360378fa4407aad08baaed1e2`
(`fingerprint()` in [`service/contract/choice.ts`](../service/contract/choice.ts)). Legacy status also accepts an empty
or non-JSON signed body
([signed examples and refusals](../service/test/request-examples.ts)).

**Question text rule:** signature verifies on original bytes; ask routes then
trim with JavaScript `String.prototype.trim` (stripping tab, LF, VT, FF, CR,
space, `U+00A0`, `U+1680`, `U+2000` to `U+200A`, `U+2028`, `U+2029`, `U+202F`,
`U+205F`, `U+3000`, `U+FEFF`; keeping `U+0085`, `U+180E`, `U+200B`). Remaining
text must be 1 to 8,000 Unicode code points (supplementary characters count as
one). The published pattern accepts the original wire text, including its
padding. Equivalent raw-text regex validation requires positive and
negative lookahead. The engine also checks freshness, agent id, unique choice
ids, and choice fingerprint. Accepting different question text requires a new
contract version that clients select explicitly, with this rule remaining
available to existing clients.

### Historical wire fixtures

- [`service/test/contract-vectors/legacy.json`](../service/test/contract-vectors/legacy.json)
  remains as a historical record only: it pins the signed ask/status bytes
  (named and unnamed) and `rawQuestions` outcomes the retired per-team app and
  its parser exchanged.
