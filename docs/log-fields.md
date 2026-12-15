# Allowed log fields

This reference is for contributors adding or changing log events and operators
reviewing what the service writes to logs. It lists the only fields allowed on
service log lines. Keep credentials, questions and answers out of logs.

A line of the service's JSON log (`log` in
`service/main.ts`) holds only these fields:

## Service

- the timestamp, the event name, and request, room and thread ids;
- the agent id of the agent a request, its run or a tool call is for,
  and in an `agent-refused` event the route and the agent id the request
  named (ADR 0060);
- in a question-limit event, the asker's `userKey`, a keyed hash of their
  user id, never the id or username, and the limit's reason, number and
  retry-after seconds (ADR 0039);
- in a vote event, the reply, room and thread ids and the vote, `up` or
  `down`, never the voter's `userKey` or user id, and in a vote sweep the
  count it deleted and the retention period in days
  (ADR 0043);
- in agent lesson events (`service/lessons.ts`, `service/token-agent/host.ts`,
  ADR 0084): `lessons-learned` with `agentId`,
  `source` (`chat` or `admin`), `scope` (`agent`, `room`, or `person`),
  `outcome` (`added`, `merged`, or `unannounced`), and `evicted` count;
  `lessons-undone` with `agentId` and `roomId` when a channel lesson is removed
  via the Undo button; `lessons-loaded` with `agentId`, `count`, `roomCount`,
  `personCount`, and `dropped` (lessons loaded but left out of the prompt
  for any reason: token budget, count cap, or a personal-data-tainted lesson
  held back outside a confirmed DM);
  `lessons-skipped-secret` with `agentId` and `count` only when a stored lesson
  matches a later-registered secret at load time; `lessons-write-refused` with
  `agentId`, `source`, and fixed refusal `reason` (`lesson-too-short`,
  `lesson-too-long`, `lesson-secret-shaped`, `lesson-contains-email`,
  `lesson-permission-refused`, `lesson-tainted-personal`, `lesson-disabled`,
  `lesson-room-id-missing`, or `lesson-user-key-missing`);
  `lessons-write-failed`, `lessons-read-failed`, `lessons-use-failed`,
  `lessons-taint-failed`, and `lessons-sweep-failed` with `agentId` (when
  scoped) and `errorClass`/`errorCode` only; and `lessons-swept` with `deleted`
  count and `ttlDays`. Lesson text, `userKey`, and Rocket.Chat user IDs never
  appear in logs;
- in an access ledger event, the tool name and row count of a
  `ledger-write-failed` event with the error's class and code, the
  count a `ledger-swept` event deleted and the retention period in days,
  and a `ledger-sweep-failed` event with the error's class and code only.
  The ledger's own table holds user ids, usernames and record ids
  (ADR 0047);
  the log never copies them, except the source room id of a `room-read` event;
- in a `room-read` event (ADR 0053),
  the source room id (only when a room was read), the counts of messages
  scanned and returned (omitted when an indeterminate callback error leaves
  the scan count unknown), the stop reason (`floor`, `end_of_history`, `count`,
  `time`, `budget` or `error`), and counts of rooms skipped per fixed reason
  code (`not_listed`, `type_refused`, `team_refused`, `abac_refused`,
  `metadata_unknown`, `bot_not_member`, `private_elsewhere`); never message
  text, search terms, authors or a room's name;
- the names of registered skills and tools, and in a skill-load event the
  name of a skill pinned in the team's `skills.json`;
- step, token, redacted-email, cut-result, unverified-citation,
  disarmed-link and removed-image counts, the counts of files and images
  the run's file tools read and their bytes, and the bytes the PDFs and
  archives they read unpacked to, never a file's or an entry's name,
  the memory sweep's counts of what it deleted or kept (threads, messages,
  snapshots, thread states) and its retention period in days,
  the answer-check flags, the model's finish reason, a stopped run's
  `wrapUp` outcome (`posted` or `failed`), the names of the
  providers OpenRouter routed the run to, and durations;
- at startup, the team name and its agent id, the service release and the app version the
  image carries, model id, the model data policy's settings on
  OpenRouter or, on another provider or another address, its declared class
  as the fixed code `operator-local` or `provider-attested` (ADR 0067),
  port, skills commit, run deadline, memory and access ledger retention periods, question
  limits, skill and tool counts, whether the team reads the public docs, the
  legacy drain deadline in seconds (`service/drain.ts`, unused by
  `service/token-agent/main.ts`), and the ownership lock's check and timeout
  in seconds;

## Token agent

- on the token agent (`service/token-agent/`), only through `writeLog`
  and only with the agent id, room and reply ids, a fixed `via` (`live`,
  `catch-up`, `slash`, `retry` or `approval`) and fixed `reason` codes: the events
  `token-agent-started`, `token-agent-listening`, `token-agent-needs-token`
  and `token-agent-startup-failed` (with `step` and the error's class and
  code, including configuration rejections thrown as
  `setting-invalid: TOKEN_AGENT_ROOM_CEILING` (empty or invalid list),
  `setting-invalid: TOKEN_AGENT_CLAIMED_ROOMS` or `TOKEN_AGENT_REGISTRY` for
  old room settings, with fixed `advice` on what to change,
  `setting-invalid: TOKEN_AGENT_MISSING_ROLES_POLICY`,
  `setting-invalid: TOKEN_AGENT_METRICS_PORT`,
  `setting-invalid: TOKEN_AGENT_METRICS_HOST`,
  `setting-invalid: TOKEN_AGENT_MAX_AGENTS`,
  `setting-invalid: TOKEN_AGENT_MAX_FREE_SEATS`,
  `setting-invalid: TOKEN_AGENT_MAX_MODEL_ROUTES`,
  `setting-invalid: TOKEN_AGENT_ALLOWED_BOT_ROLES`,
  `setting-invalid: TOKEN_AGENT_ADMIN_MODE`,
  `setting-invalid: TOKEN_AGENT_ADMIN_KEK_FILE`,
  `setting-invalid: TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE`,
  `setting-missing: TOKEN_AGENT_ADMIN_FINGERPRINT_KEY_FILE`,
  `setting-missing: TOKEN_AGENT_ADMIN_PORT`,
  `setting-invalid: TOKEN_AGENT_ADMIN_PORT`,
  `setting-invalid: TOKEN_AGENT_ADMIN_HOST`,
  `setting-invalid: TOKEN_AGENT_ADMIN_ROUTE_PRIVATE_RANGES`,
  `setting-invalid: TOKEN_AGENT_ADMIN_PUBLIC_BIND`,
  `setting-missing: TOKEN_AGENT_ADMIN_TOKEN_FILE`,
  `setting-invalid: TOKEN_AGENT_ADMIN_TOKEN_FILE`,
  `setting-invalid: TOKEN_AGENT_ADMIN_APP_SECRET_FILE`,
  `setting-invalid: TOKEN_AGENT_ADMIN_AGENT_TOKENS_DIR`,
  `setting-invalid: TOKEN_AGENT_ADMIN_FAILED_SIGNINS_PER_MINUTE`,
  `setting-invalid: TOKEN_AGENT_CONNECTORS_FILE`,
  `setting-invalid: TOKEN_AGENT_PERSONAL_SWEEP_MAX_USERS`,
  `setting-invalid: TOKEN_AGENT_PERSONAL_SWEEP_MAX_PERCENT`,
  `setting-invalid: TOKEN_AGENT_PERSONAL_TOKEN_MAX_DAYS`,
  `setting-invalid: TOKEN_AGENT_PERSONAL_SHARE_MINUTES`,
  `setting-invalid: AGENT_CORE_LESSONS_MAX`,
  `setting-invalid: AGENT_CORE_LESSONS_TTL_DAYS`,
  `setting-invalid: AGENT_CORE_LESSONS_TOKEN_BUDGET`,
  `setting-invalid: TOKEN_AGENT_PAGE_READS_PER_MINUTE` (unset or empty string
  defaults to `60`; non-canonical forms outside `/^[0-9]+$/` stop startup),
  `token-agent-registry-invalid: host.dailyBudget` (when dynamic claims are
  enabled without `host.dailyBudget*`; unset `host.maxAgentDailyBudget*`
  defaults to the host daily budget),
  `token-agent-retired-store-unavailable` (when `restoreRetired()` cannot read
  unacked tombstones at startup), and
  `token-agent-relay-roles-url-invalid`, where the JSON log line records
  `step`, `errorClass`, and optional `errorCode` with no raw setting value,
  plus, for a setting refusal, its fixed `reason` (`model-provider-required`,
  `model-route-class-required`, `model-route-cap-required`,
  `model-url-provider-mismatch` or `model-route-key-shaped`) and `settings`,
  the setting names only, or with `reason: "token-agent-no-healthy-model-route"` when `step` is
  `"model routes"` and no enabled route's key file can be read);
  `token-agent-capabilities` with the count of agents the
  host runs, the tool ids the runner binds, the count of skills,
  `skillsCommit`, `skillStates` (each skill's `skill` id and `state`, judged
  against the engine's reach including configured `pageComputer` and
  `pageBrowser` ceilings), `routes`,
  each enabled model route's `provider`, `model` and `dataPolicy`
  (`operator-local`, `provider-attested`, `none`, or `openrouter` with
  `dataCollection` and `zdr`), never a key, key file or address, and, on
  the Agents page, `pageReadsPerMinute`, the page read budget
  (`TOKEN_AGENT_PAGE_READS_PER_MINUTE`);
  `token-agent-not-started` and `token-agent-stopped` with a
  reason (`draft`, `disabled`, `needs-token`, `token-refused`,
  `ownership-lost`, `identity-mismatch`, `agent-not-bot` (the agent's own
  user lacks the `bot` role), `retired-store-unavailable`, `removed`,
  `start-failed` or `signal`) and the count of answers it aborted;
  `token-agent-token-state-failed`, `token-agent-admitted-state-failed` and `token-agent-start-failed` with an
  error class; `token-agent-reload` with `via` (`signal`, `request`,
  `source` or `routes`), `outcome` (`applied` or `refused`), the registry version, the
  counts of agents started, stopped and updated, or a refusal reason
  (`invalid`, `version-regressed`, `host-settings-changed`,
  `team-mismatch`, `identity-changed`, `spec-refused`,
  `token-unreadable` or `stopping`), and `retiring`, the count of retirements it asked to
  settle, each in the background apart from later reloads;
  `token-agent-retire` with the agent id and `outcome` `released` with
  `token` (`revoked` or `already-invalid`), or `pending` with `reason`
  (`drain-incomplete`, `approvals-withdraw-failed`, `revoke-unconfirmed`,
  `token-shared` (another live or held entry holds the same token, so no
  logout yet) or `agent-unknown`; file approval withdrawal runs before token revocation and
  keeps stored DB `withdrawn_reason` as `"tool-changed"` so `schema.sql` stays
  unchanged);
  `token-agent-revoke-failed` with the HTTP status or an error class;
  from the Agents page source, `page-source-sync-failed` with a transport
  code, `page-source-entry-refused` with a fixed record, envelope or spec
  code (a body that fails record decoding carries its own fixed decode code
  rather than `record-malformed-at-head`), `retired-store-unavailable` (on an
  already-admitted seat during a tombstone read failure, this means the head
  read was skipped and nudged for retry while the seat stayed running),
  `release-ack-failed` (logged once when stamping `release_acked_at` fails,
  retried next cycle), or
  `head-advanced` or `head-regressed` (never the record's name, instructions
  or tools),
  `page-source-reads-paused` once when a 429 on a
  page read pauses every head, record and claim listing read, with `read`
  (`head`, `record` or `claims`) and `seconds`, the length of the pause
  (a 429 during the pause extends it without another line, and no
  `page-source-sync-failed` is logged for it), `page-source-report-failed` with a transport
  code (`report-refused` among them) or error class,
  `token-agent-limits-updated` with `source` (`page`) and numeric `maxPlaces`,
  `maxModelRoutes`, `maxReportBodyBytes` and `maxReportSeats` only,
  `token-agent-over-capacity` with numeric `activePlaces`, `maxPlaces` and
  `source` (`page` or `operator`) only (logged when active/retiring/free usage
  exceeds `maxPlaces`, and also at startup or file reload when only excess
  hand-listed `freeSeats` are refused, with `activePlaces` set to the file's
  agent count),
  `token-agent-file-entry-held` with the agent id and `reason`
  (`agent-id-retired` or `agent-id-unrecorded`) when the id ledger
  (`service/token-agent/agent-ids.ts`) holds a registry file entry, or
  (`id-held-by-admin-agent` or `identity-held-by-admin-agent`) when an admin
  agent document holds its id or bot (`service/admin/owners.ts`), or
  `room-not-allowed` when its room list exceeds the host limit.
  `room-ceiling-reconcile-failed` records `via` and the registry `version`
  when the file applied but the engine could not save the lock. Check the
  database and reload to retry.
  `token-agent-file-retire-failed` with no extra fields when a `file`
  tombstone could not be written,
  `page-report-limits-invalid` with only the invalid `field` name (once per
  field name across `limits` and `peerLimits`, never the value),
  `page-report-degraded` on every degraded report (not once per episode) with
  numeric `tier`, `bytes` and `rows` only (never seat text),
  `page-report-routes-exceed-peer-limit` with numeric `configured` and `cap`
  only,
  `page-report-peer-state-failed` with no extra fields, and, with
  connectors, `connector-definitions-upload-failed` with only the
  connector's name and a fixed `reason`;

  ### Token claims

  with `TOKEN_AGENT_CLAIMED_TOKENS_DIR` (the page's token handover,
  `service/token-agent/token-claim.ts`), `token-claim-bound` with the seat
  id once its token is confirmed, on disk and acknowledged,
  `token-claim-refused` with the seat id (omitted on host-wide
  `retired-store-unavailable`, logged once per failure episode) and `reason`
  (`claim-already-consumed`, `claim-not-found`, `answer-invalid`,
  `decrypt-failed`, `payload-invalid`, `identity-mismatch`,
  `identity-unconfirmed`, `listing-mismatch`, `token-file-unsafe`,
  `token-file-mismatch`, `capacity-full`, `seat-collision`, `seat-retired`,
  `seat-id-invalid`, `agent-not-bot`, `retired-store-unavailable` or
  `http-<status>`; on the `1.8.0` wire report, `refusedClaims` carries only the
  five codes `capacity-full`, `seat-collision`, `seat-retired`,
  `agent-not-bot`, and `seat-id-invalid`, while `retired-store-unavailable` is
  logged only and never sent on the wire), `token-claim-failed` with
  `step` (`list`, `claim`, `confirm`, `ledger`, `read`, `write`, `ack`,
  `state` or `remove`; `ledger` with `agent-id-unrecorded` when the id
  ledger could not record the bind), optional `seatId` (omitted on `list` and on per-cycle HTTP 429
  `step: "claim"`, `reason: "claim-rate-limited"`), and a transport, file
  system or fixed code,
  `token-claim-removed` with the seat id once a released agent's token
  file is gone, and the alert
  `token-agent-claim-unexpected-state` with the seat id and the page's
  `mintState` (`claimed` or `acked`) when the page says a token was taken
  that this engine does not hold; `token-agent-refused` and `token-agent-duplicate`
  with a reason from `service/token-agent/policy.ts` (including
  `asker-roles-unavailable`), `dm-not-joined`, a question limit
  (`user_busy`, `hourly_limit`, `daily_limit` or `questions-disabled`),
  `busy`, `spend-limit`, `spend-unavailable` (the OpenRouter key is
  paused, so spend cannot be checked, or the provider refuses the model
  route's key), `settings-held` (a settings document every agent here runs
  on is stopped, `service/admin/engine-documents.ts`) or `duplicate`;
  for the host's model routes (`service/token-agent/model-routes.ts`,
  `service/token-agent/route-health.ts`, `service/token-agent/routes.ts`),
  `token-agent-key-ceiling-skipped` once at start with only `reason`
  `no-openrouter-route` when `TOKEN_AGENT_KEY_READ_SECONDS` is set and no
  enabled route polls OpenRouter's own address,
  `token-agent-model-route-unavailable` with only `routeId`, `provider`,
  and either `reason` `route-auth-failed` with `statusClass` (`status-401`
  or `status-403`), `reason` `route-key-unreadable` with `keyRefusal`
  (`model-key-file-path`, `model-key-file-missing`,
  `model-key-file-outside`, `model-key-file-not-file`,
  `model-key-file-open`, `model-key-file-too-large`, or
  `model-key-file-unusable`, or for an administrator's route
  `provider-key-missing`, `provider-key-destination-changed`,
  `provider-key-unreadable` or `model-destination-refused`), or `reason` `model-route-name-holds-key`
  (a down route the key file check keeps down, logged once, without
  `routeId` and `provider` when the route's own name holds the value),
  `token-agent-model-route-recovered` with only
  `routeId`, `provider`, `reason` (`probe-ok`, `reload`, or `key-file`) and
  `downSeconds`, and `token-agent-model-routes-reload` with `via` (`signal`
  or `request`), `outcome` `applied` with `version` and `changed` (count of
  affected routes), or `outcome` `refused` with `reason` (`invalid`,
  `version-regressed`, `model-route-class-required`,
  `model-route-cap-required`, `model-url-provider-mismatch`,
  `model-route-key-shaped`, `token-agent-key-ceiling-unavailable`,
  `peer-route-cap`, `route-limit`, `routes-document-required`, or `stopping`), never the key, the key file's path or contents, a route URL,
  or a provider's status text or body;
  `token-agent-role-source` with `source` (`relay`, `users-info` or `none`),
  and when `source` is `none` also `level: "warn"`, `policy`
  (`allow-without-roles` or `refuse`) and
  `gap: "guests-and-rest-bots-unfiltered"`;
  `token-agent-role-lookup-failed` with `level: "warn"`, `state: "failing"`
  and a fixed `reason` (`http-404`, `http-401`, `http-4xx`, `http-5xx`,
  `timeout`, `network`, `invalid-response` or `bot-role-missing`);
  `token-agent-role-lookup-recovered` with `state: "ok"`;
  `token-agent-notify-failed` with only `agentId`, `roomId`, and fixed HTTP
  `status` or error class `error` (never `userId`, username, room name, or
  notice text);
  `token-agent-heard`; `token-agent-caught-up` with the counts of rooms
  and messages it read; `token-agent-early-overflow` once a connection
  attempt keeps its most messages or bytes from before it listens, with
  `reason` (`count` or `bytes`) and `kept`, the count of messages it kept;
  `token-agent-live-closed` (`closed` or `silent`)
  and `token-agent-reconnecting` with the attempt and an error class;
  `token-agent-turn-failed` with an error class;
  `token-agent-answer-posted` with the counts of progress edits made and
  skipped and of drafts held back by the answer checks, and whether the
  final answer fell back to a new plain message; `voted` with the agent,
  reply, room and thread ids and the vote, never who voted, and
  `votes-swept` or `votes-sweep-failed` as for the Agents app; and
  `token-agent-ingress-refused` with `method`, `size`, `signature`,
  `shape` or `replay` (and `door: "reload"` for POST /reload or
  `door: "usage"` for POST /v1/usage),
  `unknown-agent` or `ambiguous-agent`, never the name or id the event
  named: a slash command's name is what the person typed, which may be a
  username, and an ambiguous one names no matching agent;

  ### Status and usage

  `token-agent-status` (ADR 0076)
  with only `agentId`, `roomId`, `outcome` (`ok`, `refused`, or
  `unavailable`), optional fixed `reason` (from `service/token-agent/policy.ts`,
  `dm-not-joined`, `not-listening`, or `status-rate-limit`), and `ownerView`
  boolean, never `userId`, `userKey`, username, typed alias, raw bind host,
  or budget figures;
  `token-agent-usage-failed` with only `errorClass` and `errorCode` (never
  cause fields or HTTP status) when `POST /v1/usage` cannot read usage;

  ### Release self-check

  from the read-only release self-check entry point
  (`service/token-agent/self-check.ts`), a single `token-agent-self-check` line
  with `ok`, `mode` (`pre-cutover`, `post-restore` or `compose`), optional
  `release`, `team` and 8-hex `schemaTag` (never the raw schema name),
  `durationMs`, and `checks[]` (`cli`, `config`, `secrets`,
  `registry-and-routes`, `postgres`, `admin-state`, `model-probes`,
  `connectors`, `mounts`, `sandbox-runner`), each carrying only `status`
  (`ok`, `degraded`, `fail` or
  `skipped`), `durationMs`, integer `counts` (plus fixed `schemaState: "fresh"`
  when `--allow-fresh-db` admits an empty schema), optional closed `reason`
  (`invalid-arguments`, `setting-invalid`, `skills-pin-mismatch`,
  `secret-file-open`, `secret-file-missing`, `secret-file-invalid`,
  `team-mismatch`, `agent-spec-refused`, `agent-route-unavailable`,
  `no-healthy-model-route`, `token-agent-spend-unpriced`, `db-unreachable`,
  `db-version-unsupported`, `db-role-superuser`, `db-privilege-missing`,
  `db-query-failed`, `schema-missing`, `schema-privilege-missing`,
  `schema-non-owner`, `schema-team-mismatch`, `schema-identity-missing`,
  `schema-drift`, `writer-lock-held`, `restore-fence-missing`,
  `admin-keys-unavailable`, `admin-secret-unreadable`,
  `admin-secret-fingerprint-mismatch`, `admin-fingerprint-key-changed`,
  `model-route-probe-failed`, `connector-registry-unreadable`,
  `connector-drops-unreadable`, `connector-registration-migration-required`,
  `connector-credential-unseeded`, `connector-credential-invalidated`,
  `connector-secret-open`, `connector-secret-unreadable`,
  `connector-credential-mismatch`, `connector-fingerprint-key-unreadable`,
  `mount-unsafe`, `sandbox-not-ready`, `skip-network`, `skip-mounts`,
  `pre-cutover` (the runner check, which rolls after the engine) or
  `not-configured`), optional `setting` (validated setting name only, never a
  raw error message or value), optional `settings` (setting names only) with
  a setting refusal's fixed reason as `errorCode`, optional `sandbox` on
  `sandbox-runner` carrying the runner check fields (`isolation`, `doctorReason`,
  `runtimeFingerprintOk`, `workspaceMountOk`, `workspaceQuotaBacked`, canonical
  `internetCeiling`, `egress`, `browser`, and `browserOnlineIsolationState`),
  and optional `errorClass` and `errorCode` on failed checks or an unexpected
  top-level failure (never secrets, file paths, URLs, raw database errors or
  user ids). The runner check omits unreported fields. `egress` is true only
  for a ready runner with a complete signed report and an internet ceiling
  above `none`. A missing or disabled browser has no online isolation state.
  Neither the runner identifiers nor its diagnosis text appear here. With the
  optional `TOKEN_AGENT_CONNECTORS_FILE` set (and, when connectors need
  them, `TOKEN_AGENT_CONNECTOR_SECRETS_DIR` for `file:` secrets and
  `TOKEN_AGENT_CONNECTOR_RELIST_MINUTES`, 15 by default), the token host
  logs the connector runtime's events listed below,
  `connector-call` with `revision` 0 (a token agent has no record
  revision), `connector-tool-withheld` (`agentId`, `connector`, `tool`, and
  `reason`: `tool-changed`, `relist-failed`, `pending-verification`,
  `drops-unavailable`, `unapproved`, `registry-unreadable`, or
  `actions-disabled`) and
  `connector-tool-restored` (`agentId`, `connector`, `tool`, and `reason`:
  `reapproved`, `relist-succeeded`, or `verified`, selected as a recovery
  bucket from the prior withheld reason), each logged once per agent on
  change and never carrying a definition, digest, schema, scope note, URL,
  or secret, `connector-zone-refused` with the agent id and `reason`
  `seat-tool-zone-changed` (once an answer, only on a real zone change when
  its zone changes or stops holding after it compiled; withdrawing a tool
  alone does not log it), `connector-compile-refused` with the agent id
  and a fixed `reason` code or `error`, `connector-personal-drift` with
  `connector` and `tool` (the record id) when a person's own listing no
  longer holds the approved digest, so that person's call is refused and
  nothing is dropped, and `connector-personal-needs-dm` with `agentId` and
  `connector`, once per agent and connector while the engine runs, when a
  `channels_only` agent carries a personal connector's tool, which it never
  compiles; unset, it logs none of them.
  For per-agent skill availability (`service/token-agent/host.ts`), the token
  host logs `skill-unavailable` (`agentId` and `skill`) and `skill-available`
  (`agentId` and `skill`), each once per agent when that agent's overall skill
  availability changes (never for a per-room `computerRoomIds` restriction),
  and never carrying capability reasons, tool ids, connector names, or skill
  text.

  ### Working files, commands and browser

  With the optional `TOKEN_AGENT_WORKSPACE_ROOT` set (an absolute, existing directory
  the engine's user owns, not writable by group or others, never a symlink;
  it needs `TOKEN_AGENT_RELAY_UPDATE_URL`, `TOKEN_AGENT_RELAY_APP_ID` and relay
  `0.1.5` or later), and `TOKEN_AGENT_APPROVAL_EXPIRY_HOURS` (1 to 720, 24 by default,
  never longer than the memory retention), `TOKEN_AGENT_WORKSPACE_MAX_MB` (1
  to 10,240, 500 by default, bounding each room's `_room` folder and thread
  folders together), `TOKEN_AGENT_WORKSPACE_MAX_INODES` (100 to 1,000,000,
  10,000 by default), `TOKEN_AGENT_WORKSPACE_RETENTION_DAYS` (1 to 3,650, 30
  by default) and `TOKEN_AGENT_WORKSPACE_MAX_READ_MB` (1 to 100, 10 by
  default, the largest file a read or search takes), each agent has per-thread files, a per-room folder
  (`../_room`), and approval cards
  (ADR 0070), only
  while its entry ticks Files (`workspace_files`; an entry that ticks it on a
  host without agent files is refused with the fixed code
  `workspace-files-disabled`) and as far
  as its connector data zone allows, with the agent record's `approvalPolicy`
  (`mode`: `asker` by default, or `named_approvers` with their user ids;
  `roomSaves`: `ask` by default, or `allow`; and, with `TOKEN_AGENT_SANDBOX_URL`
  and `TOKEN_AGENT_SANDBOX_SECRET_FILE` also set alongside
  `TOKEN_AGENT_COMMAND_TIMEOUT_SECONDS` 1 to 300, 30 by default, and
  `TOKEN_AGENT_COMMAND_MAX_OUTPUT_BYTES` 4,096 to 524,288, 65,536 by default,
  ADR 0071 `computer`:
  `off` by default, `ask`, or `allow`, and optional `computerRoomIds`; and, with
  the runner's `SANDBOX_RUNNER_BROWSER_IMAGE`, ADR 0071 section 5 `browser`:
  `off` by default, `ask`, or `allow`, whose `browser_screenshot_file` and
  section 6 session tools (`browser_open`, `browser_goto`, `browser_snapshot`,
  `browser_click`, `browser_type`, `browser_select`, `browser_screenshot` and
  `browser_close`, listed only while the runner's signed doctor also reports
  `browserSessions: true` and `browserDriver: true`) log no page, page text,
  typed text, URL, path or browser output, and which logs
  `workspace-browser-state` with only `browser` when the runner's reported
  browser capability changes, and `workspace-browser-unreachable` with no
  other field once, at the first failed doctor ask, and with only `agentId`
  when a browser reset could not reach the runner to close that agent's
  sessions, which the engine then stops using and the runner removes at its
  idle limit; the engine keeps each agent's last applied browser level and
  room list in the `workspace_browser_policy` table (`agent_id` key, `level`
  `off`, `ask` or `allow`, and `rooms`, `NULL` for every room), which it
  creates at start and which counts as state under the agent id; it reads the
  row for every entry at each start and reload and resets the agent's browser
  consent (closes its sessions, withdraws its `browser` standing rules and
  cancels its open browser cards) when the row is missing, the level is `off`
  or fell from `allow` to `ask`, the room list narrowed, Files is unticked or
  the host has no runner, then saves the policy it applied). It logs
  `workspace-action` with
  the agent, room, thread and reply ids, the action id, `tool`, `scope`
  (`thread`, `room`, or `scratch` for a command with no files in reach),
  `needsApproval`, `decision` (`not-needed`,
  `approved`, `standing`, `policy`, or `denied` for a `browser_click`,
  `browser_type` or `browser_select` that had no approved card, no standing
  rule and no `allow`, so it did not run; under `ask` that includes a write
  refused before its card; and for any browser call whose card is required
  on Public internet whatever the Browser setting says, a visit to a site not
  approved in this thread or a write into one, that had no approved card), `standingApprovalId` when `decision`
  is `standing`, `outcome` (`ok`, `error`, `unknown`, `edit-refused`,
  `quota-exceeded`, `quota-unreadable`, `path-refused`, `replay-refused`,
  `unavailable`, `refused`, or `timed-out`; for a browser session tool, `ok`
  or a fixed reason such as `browser-disabled`, `session-ended`,
  `path-refused`, `page-outside-site`, `arguments-refused`,
  `typed-text-refused`, `element-changed`, `page-changed`,
  `approval-expired`, `action-failed`, `screenshots-used`, `actions-used`,
  `post-failed`, `visit-needed` (an online page on Public internet whose
  site no person in this thread approved, so nothing of it reached the
  model), `online-isolation` (a website open on a runner that has no gVisor
  and no operator opt-in), or a runner reason such as `capacity`,
  `internet-not-available`, `policy-stale` or `timeout`), `bytes` when known, and for a
  command (`subjectKind: "command"`), optional `exitCode`, `timedOut`,
  `durationMs`, and `outputBytes`;
  `workspace-approval-requested` with those ids, the action id, `tool`,
  `scope`, and `subjectKind: "command"` on a command card or
  `subjectKind: "browser"` (with `scope: "thread"`) on a browser card;
  `workspace-approval-decided` with those ids, the action id and
  `decision` (`approved` or `denied`); `workspace-approval-interrupted` with
  the agent, room, thread and reply ids and the action id, once at start-up
  for each approved card whose call had not finished when the service
  stopped (its row gets `outcome = 'interrupted'`, its card says to ask
  again, and nothing runs); `workspace-standing-approved` with the
  agent, room and thread ids, the action id, `standingApprovalId` and
  `scope`; `workspace-standing-withdrawn` with the agent and room ids, the
  thread id for a `thread` rule, `standingApprovalId`, `scope`, optional
  `kind` (`computer`, `browser` or `connector-tool`; none for a room-save
  rule), and `reason`
  (`user-withdrawn`, `approver-dropped`, `policy-changed`, or `tool-changed`
  when Files is
  unticked or an agent is removed/retired, keeping the stored DB
  `withdrawn_reason` as `"tool-changed"` so `schema.sql` stays unchanged; the
  table also allows `class-changed`, `credential-changed` and
  `policy-changed`; `internet-changed` for a `computer` or `browser` rule
  withdrawn because the agent's Internet policy changed, stored as
  `policy-changed`); `workspace-approval-cancelled` with
  the agent, room, thread and reply ids, the action id and `reason`
  (`files-changed` when a waiting command would have different access to saved files,
  `files-disabled`, `commands-disabled`, `browser-disabled`, or
  `internet-changed` for a command or browser card closed by an Internet
  policy change), once
  for each open file, command or browser card closed because Files, commands
  or the browser were turned off, access to saved files changed, the browser moved from `allow` to `ask`,
  `computerRoomIds` narrowed, no saved browser policy was found at start, the
  agent's Internet policy changed, or the agent was
  removed/retired, including a card its turn was still posting;
  `workspace-files-off-failed` and `workspace-commands-off-failed` with the
  agent id and `errorClass` (`workspace-commands-off-failed` also when a
  browser consent reset or an Internet change's consent withdrawal failed;
  the engine retries a browser reset every 30 seconds and the agent's
  sessions report `consent-cleanup` until it lands);
  `workspace-internet-revoke-failed` with only the agent id and `epoch` (the
  Internet policy change number) when the engine could not withdraw consent,
  reach the runner or record the revoke; that command refuses with
  `internet-revoke-pending`, and the engine retries the revoke on later
  commands, at start-up and when the agent is removed;
  `workspace-validation-deferred` with only `reason`, the Postgres code
  `55P03` (lock not available) or `57014` (query cancelled), when start-up
  could not yet validate the widened `browser` kind check on an older table;
  new writes already obey the check, and the next start retries;
  `workspace-command-refused` with the agent, room, thread and reply ids and
  fixed `reason` (`commands-off`, `command-background`, `command-invalid`,
  `command-cwd-invalid`, `command-timeout-invalid`, `quota-unreadable`,
  `quota-exceeded`, `runner-unavailable`, `files-changed`, `room-paused`, or the engine's
  Internet reasons `internet-revoke-pending`, `internet-changed` and `egress-busy`);
  `workspace-command-sanitized`
  with the agent, room and reply ids, `removed`, `fixed`, and `complete`;
  `workspace-command-over-quota` with the agent, room and reply ids and
  `readable`; in `pvc` mode
  (ADR 0080),
  `workspace-command-quarantined` with the agent, room and reply ids and
  `reason` `stop-unconfirmed`, `workspace-command-reconciled` with the agent
  id, the room id when known and `waitedMs`,
  `workspace-command-reconcile-failed` with the agent id, the room id when
  known and the error's class and code, and
  `workspace-command-unsettled` with only `runs` (a count) at shutdown;
  `workspace-startup-sanitized`, from the Kubernetes `init-sanitize` step
  before the engine starts, with `outcome` `done` and the counts `rooms`,
  `threads`, `held` (rooms a live run holds, left alone), `removed`, `fixed`
  and `complete`, `skipped` with `reason` `run-record-invalid` (nothing
  touched), `refused` with `reason` `setting-invalid` and `settings`, or
  `failed` with the error's class and code;
  `startup-fence` with only `fenced`, `claimed`, `foreign` (counts) and
  `format`, or `outcome` `refused` with `reason` (`custody-format-unknown`,
  `custody-format-newer`, `custody-marker-partial` or `runs-dir-foreign`);
  `token-agent-startup-failed` with `step` `run custody` and one of those
  reasons, or `run-record-invalid` with the run id; and, from the
  `run-fence.ts` recovery tool, `custody-recover` with `outcome` (`recovered`
  with `renamedDirs`, `cleared-partial`, `refused` with `reason`, or `failed`
  with the error's class), the refusal reasons being `custody-healthy`,
  `custody-nothing-to-recover`, `custody-marker-partial`,
  `custody-not-partial`, `custody-format-unknown`, `custody-format-newer`,
  `runs-dir-foreign`, `rename-target-exists`, `op-invalid`, `op-expired`,
  `op-future`, `pod-uid-missing` and `op-lock-held`, and `run-fence` with
  `outcome` `refused` and `reason` `usage`, never a path, op id, Pod UID or
  file content;
  `workspace-standing-withdraw-failed` and `workspace-approval-check-failed`
  with the agent id and `errorClass`; `workspace-approval-refused` with the
  agent, room and reply ids and `reason` (`not-approver`,
  `approval-expired`, `approval-decided`, `unknown-approval`,
  `approval-once-only` or `replay-refused`); `workspace-swept` with the
  counts of expired approvals and removed workspaces, the count of run
  tombstones it removed (`removedTombstones`), the retention period in days
  and the duration; and `workspace-sweep-failed` with the error's class
  and code. A refused replay fails the run with the category
  `approval refused`. Never a file's name or path, its contents, an argument,
  a command line, stdout, stderr, or a host path; unset, it logs none of them.

  ### Connector approvals

  With `TOKEN_AGENT_CONNECTOR_ACTIONS` set to `true` (`false` by default; it
  needs `TOKEN_AGENT_RELAY_UPDATE_URL` and `TOKEN_AGENT_RELAY_APP_ID`, never
  `TOKEN_AGENT_WORKSPACE_ROOT`, and uses `TOKEN_AGENT_APPROVAL_EXPIRY_HOURS`
  and `TOKEN_AGENT_APPROVAL_CARD_MAX_BYTES`, 1,024 to 4,000, 3,072 by default),
  connector cards (ADR 0072 P3) and
  per-answer data-guard cards (ADR 0083)
  reuse the events above: `workspace-approval-requested`,
  `workspace-approval-decided`, `workspace-approval-refused`,
  `workspace-standing-approved` and `workspace-standing-withdrawn` about a
  connector card add `subject_kind` (`connector-tool`) and, when the tool is
  open in the runtime, `connector`, `tool` (the record id), `class` and
  `credential` (`shared`, `none` for an `--auth none` connector, or
  `personal` for the asker's own sign-in), replacing
  a file `workspace-approval-requested` event's `tool` and `scope` while
  standing events keep their `scope`; data-guard cards add
  `subject_kind: "data-guard"` and `tool` (plus `connector` when guarding a
  cross-connector call); unzoned `connector-call` events log `zone: "default"`;
  `workspace-approval-refused` adds the reasons `too-large-to-show`,
  `no-approvers`, `credential-changed`, `connector-drops-unwritable` and
  `replay-refused`, and for an approved personal card whose call can no
  longer use the asker's sign-in, the lookup's reason
  (`personal-token-required`, `personal-token-revoked`,
  `personal-agent-not-allowed`, `personal-unavailable` or `token-unsupported`)
  while its row's `outcome` becomes `personal-token-refused`;
  `workspace-standing-withdrawn` adds the reasons
  `class-changed`, `credential-changed` and `policy-changed` (a registry change
  or reconciliation sweep ends rules host-wide, so its event carries each rule's
  own agent id, `scope`, `subject_kind`, `connector` and, for per-tool changes,
  `tool`, without `class` or `credential`), and
  `workspace-standing-withdraw-failed` from a host-wide or held connector
  withdrawal carries `errorClass` only; `workspace-approval-check-failed` also
  covers a connector preflight that threw. For a connector card,
  `workspace-approval-interrupted` adds `subject_kind` (`connector-tool`) and,
  when the operator's registry still lists the tool, `connector` and `tool`
  (the record id). At start-up, an uncarded connector call that was still
  executing when the service stopped moves to `outcome = 'unknown'` and logs
  `workspace-action-unknown` with the agent, room and thread ids, the action
  id, `subject_kind` (`connector-tool`) and, when the registry still lists the
  tool, `connector` and `tool`. When connector actions are on without a
  workspace root, the start-up and hourly card-only sweep logs
  `workspace-approvals-swept` with the count of expired cards and the duration,
  or `workspace-approvals-sweep-failed` with the error's class and code. When
  an agent's pending connector-call captures pass the gate's 256-key limit, the
  gate evicts the oldest keys and logs `connector-capture-evicted` with the
  agent id and the count of evicted captures (`lost`); any evicted call fails
  closed as a replay. Never an argument, `args_sha256`, card text or a tool
  result.

  ### Health

  On `/healthz` (`service/token-agent/host.ts`), the token host returns HTTP
  `200` while at least one configured model route is available and either at
  least one agent listens or an admin-on host is waiting for its first agent
  (`noAgentYet: true`, `listening: false`, `agents: []`; see
  [docs/operating.md](operating.md#running-the-service) for the full
  rule). It returns HTTP `503` (`ok: false`) when every configured model route
  is `unavailable`, or when no agent listens outside that waiting case
  (including an Agents page host, a host with held or retiring agents, or a
  stopping host, which loses the waiting exception). The JSON body holds
  `listening`, `status` (`ok` or `degraded`), `connectorActions` (whether
  connector actions are on for this host, with zero tool ids or connector
  names), `agents` (each with `agentId`, `botUserId` (while it listens, the
  bot user the engine holds its token for), `listening`, `tokenState`, `tools` as `ok` or `degraded`, integer
  `withheld` count, optional positive integer `skillsUnavailable` count
  (omitted when zero, with zero skill names), and deduplicated fixed `reasons`, with zero tool ids or
  connector names, and `files` as `none`, `thread` or `room`, how far its
  working files reach now, and `browser` with `preview` and `sessions`, each
  `available` and, when that is false, its first fixed `reason` from
  `service/workspace/browser-state.ts`, never the browser setting, open session
  count or cards, which wait for the authenticated admin agent view),
  `roleSource`, `missingRolesPolicy` (when `roleSource` is
  `none`), `roleLookup` (when `roleSource` is `relay`), `ok`, and `routes`
  (`routeId`, `provider`, `state`, and optional `reason`, one per configured
  model route). Withheld connector tools or unavailable skills
  (`skillsUnavailable`) alone set `status` and the affected agent's `tools` to
  `degraded` and never turn HTTP `200` into `503`.

  ### Metrics

  With the optional `TOKEN_AGENT_METRICS_PORT` set (`1024` to `65535`, never
  equal to `TOKEN_AGENT_PORT`; unset by default, and then no metrics socket
  opens) and optional `TOKEN_AGENT_METRICS_HOST` (`127.0.0.1` by default),
  the token host serves Prometheus `GET /metrics` on that separate internal
  port (`service/token-agent/metrics.ts`, `service/token-agent/metrics-catalog.ts`,
  ADR 0074,
  ADR 0078) from memory
  only (zero Postgres queries on scrape), exporting `prom-client` default
  runtime collectors and 27 `agent_core_*` series (10 counters, 16 gauges, 1
  histogram) with
  closed label sets (including `agent_core_answer_duration_seconds{via,outcome}`
  with buckets `[1, 2, 5, 10, 15, 30, 60, 120, 300]` observed on terminal
  non-paused runs only, `agent_core_votes_total{vote,outcome}` with closed
  `up`/`down` and `new`/`changed`/`same`/`refused` labels, 5
  `agent_core_agents{state}` values
  `listening`, `stopped`, `needs_token`, `degraded`, `disabled` read from raw
  `host.entries()` and `host.presences` with precedence
  `disabled > needs_token > stopped > degraded > listening`, 5 `subject_kind`
  values `file`, `command`, `browser`, `connector_tool`, `data_guard`, 39 connector outcomes
  with any unlisted audit code mapped to `other`, and 18
  `agent_core_claim_refusals_total{reason}` values deduplicated at refusal
  emission sites except `claim_rate_limited`, which resets per poll cycle, with
  `http-<status>` and unlisted codes mapped to `other`) and
  validated catalogue `route_id` (`<provider>/<model>` or admin
  `@<providerId>/<model>`) / `provider` values only: never `agent_id`,
  `seat_id`, room ids, user ids, `userKey`, usernames, prompts, file names,
  connector names, tool names, key file paths or hashes, credentials or raw
  error text. `agent_core_model_route_available{route_id,provider}` omits
  intentionally disabled (`enabled: false`) routes. Aggregate `_host` and
  `_route:<routeId>` day-spend and positive daily cap gauges
  (`agent_core_spend_limit_nano_usd{scope}`), unmetered
  `_route_calls:<routeId>` call counts and positive daily caps
  (`agent_core_route_calls_limit{route_id}`), and atomic ready OpenRouter
  total-key balance gauges (`agent_core_key_remaining_nano_usd{route_id,provider}`
  and `agent_core_key_limit_nano_usd{route_id,provider}`) appear on `/metrics`
  only and reset on every scrape (per-agent spend rows stay off `/metrics`, and
  spend and key balances never enter stdout JSON logs). Its 60-second
  background reconcile logs only `token-agent-metrics-reconcile-failed` with
  optional `errorClass` and `errorCode` (never database text) on failure, and
  post-listen socket errors log only `token-agent-metrics-server-error` with
  optional `errorClass` and `errorCode` (never paths or error text).
  Daily quality and capability rollups (`service/token-agent/quality-store.ts`,
  ADR 0078) write
  asynchronously off the answer path and sweep hourly alongside expired vote
  triage rows (`AGENT_CORE_VOTES_RETENTION_DAYS`, `1..3650`, default
  `max(memoryRetentionDays, 90)`; in `hybrid` and `postgres-primary` it is
  imported once and then set with `PUT /v1/admin/quality/retention`): they log only
  `quality-stats-write-failed` with optional `errorClass` and `errorCode`
  (never database text), `quality-stats-swept` with `deletedStats`,
  `deletedCapabilities`, `deletedTriage`, `statsRetentionDays`, and
  `triageRetentionDays`, and `quality-stats-sweep-failed` with optional
  `errorClass` and `errorCode`.

  ### Personal tokens

  The personal-token leaver sweep (`service/connectors/personal-tokens.ts`)
  runs at start and hourly and logs only `personal-token-sweep` with
  `revoked`, `leavers` and `unread` counts; `personal-token-sweep-breaker`
  with `leavers` and `unread` when the breaker held every revoke;
  `personal-token-sweep-account-unread` with `unread`;
  `personal-token-sweep-skipped` with `reason`
  (`account-reader-unavailable`); `personal-token-sweep-busy` with no other
  field; `personal-token-sweep-failed` with the error's class and code; and
  `personal-token-sweep-stalled` with `failedInARow` on the third failed
  sweep in a row. Before it, `personal-token-reconcile` with `erased` when it
  erased tokens of connectors no longer registered,
  `personal-token-reconcile-skipped` with `reason` (`registry-unreadable`),
  or `personal-token-reconcile-failed` with the error's class and code.
  Never a user id, `userKey`, connector name, token or ciphertext. The connector command's `revoke` and `remove`
  (`service/connectors/command.ts`) write `personal-token-revoked` to
  stderr, outside the service log, with `connector`, `registrationId`,
  `reason` (`operator` or `connector-removed`), `onePerson` and the
  `erased`, `revokedAtProvider`, `skipped` and `skippedBecause` counts, never
  a user id or a token.
  Personal sign-in (`service/connectors/personal-signin.ts`) logs only
  `personal-signin-offered` with `connector` and `agentId`;
  `personal-signin-connected` with `connector` and `agentId`;
  `personal-signin-refused` with `reason`, optional `connector` and the
  error's class and code; `personal-signin-card-failed` with the error's
  class and code; and `personal-token-issuer-revoke` with the `revoked`
  count and `skipped` counts by reason. The relay ingress logs
  `personal-signin-failed` with `kind` and the error's class and code, and
  the token host logs `token-agent-after-answer-failed` with the error's
  class and code. Never a user id, username, email, state, code, link or
  token. The relay app's confirm page logs only "a sign-in was not saved"
  with the engine's fixed reason word, and "a sign-in waits" when it could
  not read the person's account.

  Personal account controls log `personal-connections-failed` with `agentId`
  and `kind` (`list` or `disconnect` for a command that could not be checked
  or answered, `button` for a refused or failed Disconnect click). A successful
  disconnect records `user-disconnect` on the revoked row.

  Answers that may use a person's own sign-in
  (`service/token-agent/presence.ts`, `service/token-agent/personal-share.ts`)
  log only `personal-redirect-skipped` with `agentId` and `reason`
  (`room-type` when the room's type could not be read, `connected` when the
  sign-in read failed), after which the turn answers in the room as usual,
  without personal tools; `personal-share-skipped` with `agentId` and
  `reason` (`not-own-dm`, `answer-mismatch` or `unavailable`) when a delivered
  answer gets no Share button; `personal-share` with `agentId` and `outcome`
  (`shared`, `expired`, `used`, `changed`, `left` or `unavailable`), plus
  `reason: "card-update-failed"` when the relay did not take the button's
  new line, once for each Share click, and from the relay ingress with
  `outcome: "unavailable"` when the engine refuses a click before it reaches
  a button's row; and `personal-share-sweep-failed` with the error's class
  and code. Never a user id, username, room id, answer text or digest.
  The `personal_answer_shares` table holds one row per Share button:
  `share_id`, `agent_id`, `user_id`, `room_id`, `thread_id`, `dm_room_id`,
  `answer_message_id`, `share_message_id`, `answer_sha256`, `created_at`,
  `expires_at` and `used_at`, with an index on `expires_at`. It holds no
  answer text, token or sealed value. The engine creates it at start, and
  `deploy/shared-postgres/schema.sql` and `service/token-agent/schema-spec.ts`
  match it. A click spends its row in one update keyed on the share, agent,
  clicker, direct message and button message ids. At start and every 24
  hours the engine deletes every row past `expires_at`, spent or not. While a
  row is unspent and unexpired it counts as live state for its agent id
  (`service/token-agent/agent-state.ts`). `token_agent_events` also keeps
  `origin_room_id` and `origin_thread_id` for an answer moved to the asker's
  direct message, so a Retry or an approval resume stays there.
  The relay's `POST /notify` carries two more notice kinds, as reason codes
  only, whose text the relay app writes: `answered-in-dm` ("I answered you
  in a direct message.") once a moved answer is delivered, and `ask-in-dm`
  ("Ask me in a direct message to use your own account.") when the direct
  message cannot be opened or is not the asker's own two-person direct
  message, in which case no model runs. Neither has the one-a-minute
  cooldown, in the engine or the relay, because each belongs to one
  question and the question limits already bound them. A relay app older
  than `0.5.0` refuses both, logged as `token-agent-notify-failed` with the
  HTTP status.

  ### Key limits

  With the optional `TOKEN_AGENT_KEY_READ_SECONDS` set (whole seconds,
  5 to 86,400; unset by default, and then the key is never read), the
  token host reads the OpenRouter key's own limit at start and on that
  timer. Only a good read refreshes the key's figures and its grace
  clock. Any other failed read (a transport error or timeout, a 5xx, 429,
  408 or other status, or a body without numeric figures) keeps the key
  open on the last good figures, less local holds and charges, for the
  optional `TOKEN_AGENT_KEY_READ_GRACE_SECONDS` (whole seconds, 0 to 300,
  30 by default; 0 pauses at once) after the last good read, then pauses.
  Grace is measured from the last good read, so any non-zero grace must
  be at least twice (and in practice several times)
  `TOKEN_AGENT_KEY_READ_SECONDS` (or `0` to pause at once). A 401, a 403
  or the model consumer's own refusal pauses at once. On a total key, a
  good read whose usage fell or whose remaining rose (a top-up, a usage
  reset or a late replica) never pauses: a lower remaining applies at
  once, and a higher one only once a second read agrees with it. On routes
  on OpenRouter's own address (grouped per distinct key file in multi-route
  mode, unless `openRouterKeyCeiling` is `false`), each ceiling needs a day
  cap, the host's day budget or the route's own daily USD cap
  (`AGENT_CORE_MODEL_DAILY_CAP_USD`, `dailyCapUsd`, or `dailyCapNanoUsd`;
  `token-agent-key-ceiling-unavailable` stops start-up or refuses a routes
  reload otherwise); when no enabled route polls OpenRouter, it is skipped
  (`token-agent-key-ceiling-skipped`). It
  logs `token-agent-key-ready` with `rule` `daily` or `total`,
  `token-agent-key-paused` with `reason` `key-limit-missing`,
  `key-limit-above-ceiling`, `limit-reset-not-daily` or `read-failed`
  (a failed read adds `cause` `no-fresh-read-expired` or `key-refused`
  and `outcome` `transport`, `status-5xx`, `status-429`, `status-408`,
  `status-other`, `bad-body`, `status-401`, `status-403` or
  `consumer-refused`), `token-agent-key-rebased` (no fields) when a
  second read confirms a higher remaining or a usage reset, and
  `token-agent-key-refused` with the agent id and one of those reasons
  or `key-room-exhausted`; never the key, its limit, remaining, usage,
  or a status text or body.

  ### Room reads

  A token agent's room read or search reads public channels only (a listed
  private group answers `not_listed`), no message older than 365 days and
  at most 2,000 messages a call, within one 12-second deadline. It reads
  history only on a Rocket.Chat server whose `/api/info` version is one
  listed as carrying the team, ABAC, federation and encryption fields on
  `rooms.info` (defaulting to the app's list: 8.9, 9.0, 9.1, 9.2), set by the
  optional `TOKEN_AGENT_ROOM_VERIFIED_VERSIONS` (comma-separated
  `major.minor`, unset by default; a malformed entry stops start-up). Any
  other server answers `metadata_unknown`. It adds no log event.

  ### Relay app

  The relay app (`tools/token-app/`) logs only `token-relay: update refused` with a
  fixed reason (`size`, `signature`, `shape`, `replay`, `busy`, `stale`,
  `no-app-user`, `unknown-message`, `author` (not the signed bot user, or an
  author without the bot role), `room` or `thread`), `token-relay: notify refused`
  with a fixed reason (`size`, `signature`, `shape`, `replay`, `busy`, `bot`,
  `user` or `room`), `token-relay: asker-roles refused` with a fixed reason
  (`size`, `signature`, `shape`, `replay`, `busy` or `user`),
  `token-relay: /entry-check refused` with a fixed reason
  (`size`, `signature`, `shape`, `replay`, `busy` or `editor`), and, when a packaged slash command cannot be registered at start-up,
  `token-relay: /<command> could not be registered and was skipped; another app may own it`
  naming only that validated packaged command name, and the fixed line
  `token-relay: bot-password-not-rotated` when a bot the one-step create made
  could not replace its first password (ADR 0087), never raw error text, the
  request body, room names, user names or message text. The question log keys a person by an HMAC of their id
  under a key derived from the relay secret, and the day's spend is
  whole nano-USD in Postgres, never in a log line. Never the token, the
  relay secret, message text, file names, usernames or URLs;

## Admin listener and changes

- on the engine admin listener (`service/admin/http.ts`,
  `service/admin/tokens.ts`,
  ADR 0079), `admin-listening` with
  `port`; `admin-listener-error` with the error's class and code;
  `admin-auth-refused` with a fixed `reason` (`ambiguous`, `invalid-header`,
  `invalid`, `missing`, `stale`, `app-disabled`, `throttled`,
  `invalid-nonce`, `replay`, `busy`, `invalid-body-encoding`,
  `invalid-sealed-body`, `sealed-body-required`, `caller-class`, `scope`,
  `rate-limited`, or, on a relay app write's live role check, `role-lookup`
  or `actor-role`), the HTTP `status` and, once the caller is known,
  `actorKind` (`root`, `token` or `app`) with `tokenId` for a minted token or
  `actor` for the relay app, a keyed hash of the Rocket.Chat user id; a
  throttled address logs `reason: "throttled"` with `status: 429` once a
  minute, never the address; `admin-mutation` with `action` (`token-mint` or
  `token-revoke`), `outcome: "applied"`, `tokenId`, `auditId` and the same
  actor fields; `admin-request-failed` with the error's class and code; and
  `admin-token-refresh-failed` and `admin-token-touch-failed` with no other
  field; and `admin-provider-list-read` with the administrator's `provider`
  id, `outcome` (`listed`, `provider-key-refused` or
  `provider-list-unavailable`), on `listed` the `models` count and otherwise a
  fixed `statusClass` (`4xx`, `5xx`, `transport`, `timeout`, `too-large`,
  `too-many`, `bad-cursor`, `bad-body` or `internal`). Never a presented credential, a
  minted token, a provider key, a model list body, a user id or a remote
  address;
- `page-update-required` once when the Agents page offers no report
  `1.10.0`. `highestOffered` is the highest version on the page's list or
  `none` if there was no valid list. A compatible reply clears the warning.
  A later downgrade logs it again.
- `page-entry-checked` carries `agentId` and `reason`. On a save check,
  `engine-mismatch` and `unknown-agent` mean the check could not run.
  Neither is a verdict on the record.
- `room-limit-advised` once when the affected set changes and is nonempty.
  `agents` counts unrestricted agents and unclaimed seats with operator
  credentials. `groups` counts distinct credential groups and shared connectors.
  The log contains no room IDs or group names.
- on the admin-change coordinator (`service/admin/coordinator.ts`,
  `service/admin/engine-documents.ts`, `service/admin/skill-documents.ts`), `admin-mutation` with the
  `document` name (`routes`, `routes.admin`, `host.room_ceiling`, `host.votes_retention`, `agent:<id>` or `skill:<name>`), `outcome` (`applied` or `refused`),
  on `applied` the `revision`, `auditId`, `change` (`same`, `narrows`,
  `widens` or `mixed`) and `superseded`, the held revision it replaced, or
  `action` (`resolve-keep-good` or `resolve-retry`) for an operator's
  resolve, and on `refused` a fixed `code` (`revision-conflict`,
  `mixed-change`, `setting-locked`, `room-not-allowed`, `operator-token-required`, `ceiling-exceeded`,
  `below-floor`, `admin-change-held`, `not-held`, `no-good-revision`, or the document's
  own fixed refusal such as `invalid`; for `routes.admin` `provider-not-found`,
  `route-destination-refused`, `route-destination-from-provider`,
  `route-key-file-host-only`, `model-route-key-shaped`, `offline-public-destination`,
  `model-url-provider-mismatch` or `provider-destination-invalid`; an agent document adds `over-offer`,
  `agent-id-taken`, `identity-taken`, `agent-id-retired`, `identity-mismatch`,
  `name-taken`, `agent-limit-reached`, `agent-owned-by-file`, `agent-owned-by-page`,
  `identity-unconfirmed`, `agent-not-bot`, `sealed-secrets-disabled`,
  `token-dir-unset`, `token-unreadable`, `skill-not-pinned` and `skill-refused`. Skill documents can
  report `skill-invalid`, `skill-name-taken`, `already-exists`, `skill-not-added`
  and `skill-storage-unavailable`, plus `admin-change-held` or `revision-conflict`
  when an affected agent withdrawal is refused. Pre-coordinator archive worker
  unavailability returns `503 skill-check-unavailable` without an `admin-mutation`
  log or refused audit row. For `routes.admin` the codes include
  `provider-not-found`, `route-destination-refused`, `route-destination-from-provider`,
  `route-key-file-host-only`, `model-route-key-shaped`, `offline-public-destination`,
  `model-url-provider-mismatch`, `provider-destination-invalid`, `route-destination-not-fenced`,
  `route-window-too-small`, `route-id-too-long`, `model-route-cap-required`,
  `routes-document-required`, `route-limit` or `over-ceiling`), with the caller as the admin
  listener's actor fields or `actorKind` (`engine`, `file`, `class-1` or
  `class-2`); for a vote's triage, `admin-mutation` with `action`
  (`triage-create` or `triage-update`), or for a provider's key `provider-key-set`, or for a
  model selection refused before any change `route-select`, in place of `document`, the same
  `outcome`, on `applied` the `revision` and `auditId`, on `refused` a fixed
  `code` (`operator-token-required`, `vote-not-found`, `already-exists`,
  `revision-conflict`, `provider-not-found`, `provider-destination-changed`, a key
  route's `offline-public-destination`, or a selection's `route-destination-from-provider`,
  `route-key-file-host-only` or `model-route-key-shaped`), and the same caller fields, never an agent, reply or
  room id; `admin-change-held` with `document`, `revision` and `reason`
  (`publish-refused`, `publish-threw`, `publish-interrupted` or
  `good-republish-failed`); and `admin-publish-failed` with `document`,
  `reason` (one of those four, `hold-record-failed`, `good-mark-failed`,
  `stop-failed`, `resume-failed`, `refusal-record-failed` or, for an agent's
  token slot, `slot-erase-failed`), on `publish-refused` the applier's
  fixed `code` (for routes, a `token-agent-model-routes-reload` refusal
  reason), and the error's class and code when one was thrown. Never a
  document's payload;

## GitHub and offline mode

- at start-up when GitHub runs in public-only mode (`AGENT_CORE_GITHUB_MODE=public`)
  and a GitHub token is present in the
  environment (`service/startup.ts`), `github-token-ignored` once with only
  the fixed `reason` `public-mode`, never the token value;
- at start-up with the offline profile on (`AGENT_CORE_OFFLINE=true`,
  `service/offline.ts`, `service/startup.ts`), `offline-profile-active` once
  with only `docs` (`off`), `heldTools` and `modelRoutes` (counts),
  `connectors` (`private-only`) and `telemetry` (`off`), never a tool name,
  host name or URL; a start it refuses logs `token-agent-startup-failed` with
  `reason` `offline-public-destination` and `settings`, the names of the
  settings to change and `AGENT_CORE_OFFLINE`, never a value;

## Connectors

- for the engine's own service addresses in the connector fence
  (`service/service-addresses.ts`), `service-address-unresolved`,
  `service-address-resolved` and, once per setting, `service-address-public`,
  each with only `setting`, the setting's name, never its value or an address;
- on the connector runtime covering both read-only tools and optional
  connector actions (`service/connectors/runtime.ts`), never a secret value,
  tool argument or tool result:
  `connector-zones` (`connectors` as connector names, and `zones`, each with
  `name`, `connectors`, `groups`, `publicTools`, `memory` and, when set,
  `rooms` as `thread` or `listed` and `sandbox` as `true`),
  `connector-registry-refused` (`reason`: `connector-registry-unreadable` or
  `connector-registry-invalid`),
  `connector-registration-migration-required` (`reason`:
  `registration-migration-required`, and `connectors` as connector names
  only),
  `connector-drops-refused` (`reason`: `connector-drops-unreadable` or
  `connector-drops-invalid`),
  `connector-drops-save-failed` (`reason`: `connector-drops-unwritable`),
  `connector-credential-invalidated` (`connector` and `reason`:
  `credential-changed` or `credential-unseeded`; never a value, reference
  content or fingerprint),
  `connector-secret-refused` (`connector`, `reason`, and `reference`, the
  secret reference's name only),
  `connector-tool-dropped` (`connector`, `tool`, and `reason`: `tool-changed`),
  `connector-relist-refused` (`connector`, fixed `reason`, and optional integer
  `capBytes` and `receivedBytes` when `reason` is `connection-reply-too-large`,
  or optional integer `retryAfterSeconds` when `reason` is
  `connector-rate-limited`),
  `connector-relist-failed` (`reason`: `relist-error`),
  `connector-closed` (`connector` and `reason`: `relist-failed`),
  `connector-reopened` (`connector` and `reason`: `relist-succeeded`), and
  `connector-call` (`agentId`, `revision`, `zone`, `connector`, `tool`, fixed
  `outcome` including `tool-error`, `connection-reply-too-large`, `tool-needs-reapproval`,
  `credential-changed`, `credential-key-unreadable`,
  `connector-drops-unwritable`, `connection-not-in-fence`,
  `connector-unreachable`, `connector-unverified`,
  `connector-drops-unavailable`, `connector-registry-unreadable`,
  `connection-rate-limited`, and
  `seat-tool-zone-changed`, optional `reference` when a
  secret reference refusal blocked the call, optional `attestedBy` bounded
  operator identifier when the tool was approved via per-tool read-only
  attestation, optional integer `capBytes` and `receivedBytes` when
  `outcome` is `connection-reply-too-large`, optional integer
  `retryAfterSeconds` when `outcome` is `connection-rate-limited`, or
  `connection-outcome-unknown` after a 429 on the call itself, and, with
  `TOKEN_AGENT_CONNECTOR_ACTIONS` on, `decision` (`free-read`, `approved` or
  `standing`) and `actionId` for a call the approval gate let through, and the
  gate's fixed refusal outcomes `too-large-to-show`, `no-approvers`,
  `content-withheld`, `arguments-refused`, `class-changed`,
  `standing-withdrawn`, `approval-check-failed` and `replay-refused`);

## Web search

- for web search (`service/tools/web-search.ts`), `web-search` with only
  `agentId` (when attached by the runtime logger), `provider` (`none`,
  `searxng`, `brave`, or `tavily`), fixed `outcome` (`ok`, `no-results`,
  `cache-hit`, `cap-reached`, `cap-refused`, `disabled`, or `error`), and
  optional fixed `reason` when `outcome` is `cap-refused`, plus
  `web-search-cap-save-failed` with only fixed `reason` when persisting the
  engine-owned daily attempt cap file fails, never a query, API key, URL, file
  path, or result text;

## Sandbox runner

- on the sandbox runner (`service/sandbox-runner/`), `sandbox-runner-started`
  with only `isolation` (`container`, `gvisor` or `microvm`), `driver: "k8s"`
  on the Kubernetes driver, `browser`
  (whether the offline browser started), `browserImageOld: true` when the
  browser image is more than 30 days old, and `browserOnlineIsolation:
  "container"` when the operator set `SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION`
  so that online browser sessions run without gVisor,
  `sandbox-runner-doctor` with `isolation`, `docker`, `runsc`, `kvm`,
  on Docker `internetCeiling` and `egress` (whether the network checks passed),
  `seccomp`, optional `workspaceMountOk`, optional `workspaceQuotaBacked`,
  optional `runtimeFingerprintOk`, `browser` (always `true` or `false`),
  optional `browserImageBuilt` (a date), optional `browserImageOld`, on the
  Docker driver `browserSessions`, optional `browserDriver` (whether the
  admitted browser image carries `io.rocketchat.agent-core.browser-driver`
  set to exactly `"1"`) and optional `stoppedSessions` (the signed
  `GET /v1/doctor` answer also carries `sessionCleanupPending` and optional
  `liveSessions`, at most eight SHA-256 hex digests of the runner's live
  session ids and never a raw id, from which the engine drops sessions the
  runner no longer holds; this line carries neither), `ready`,
  optional `reason`, fixed `diagnosis`, and on the Kubernetes driver
  `previousPairOpen` and `unconfirmed` (a count),
  `sandbox-runner-runtime-mismatch` and `sandbox-runner-not-quiescent` with
  only `driver`, `sandbox-runner-self-delete` with only fixed `reason`
  (`runner-node-mismatch`),
  `sandbox-runner-reaped` with only `removed` (count of removed containers),
  `sandbox-runner-stopped` with `reason` (`sigterm` or `sigint`) and
  `removed`,
  and `sandbox-runner-error` with only fixed `reason` (`timeout`, `transport`,
  `auth`, `capacity`, `isolation-unavailable`, `runner-failed`,
  `cleanup-unconfirmed`, `box-not-admitted`, `runner-node-mismatch`,
  `k8s-token-unreadable`,
  `internet-not-available`, `policy-invalid`, `policy-stale`,
  `runner-restarted`, `egress-busy`, `egress-teardown-failed`,
  `egress-image-missing`, `lease-too-short`, `allowance-used`, or
  `setting-invalid` with `settings` naming only invalid setting names) and,
  when the browser's start probe page failed, `step: "browser-probe"`, never a
  command, output, secret, host path, container id or raw daemon error;

## Ownership and drain

- for the ownership lock (ADR 0050),
  its check and timeout in seconds, the time a copy waited for it, the
  team whose deployment holds it while a copy waits and whether that is
  the copy's own team, the owner's epoch and the count of fenced tables,
  the reason code of a loss or of a wait (`schema-bound`,
  `identity-missing`), the count of a
  former owner's sessions a new owner ended to take over, the count of
  sessions holding the ownership row that it would not end (not named as
  its former owner's) or could not, with the class and
  code of the error that kept it from ending them, and the step a copy
  stopped at before it started; a `database-client-error` event carries
  only the error's class and code;
- for a stop signal's drain (legacy `service/drain.ts` helper, unused by
  `service/token-agent/main.ts`), the signal's name or the reason
  `ownership-lost`, the counts of runs
  running, left, finished and abandoned, the reply id of a run that ended
  during it, the drain deadline, the closing allowance and the drain's
  duration;

## Backup and restore

- for fenced Postgres backup and restore tooling (`tools/deploy/pg-backup.ts`,
  `tools/deploy/pg-restore.ts`,
  ADR 0077),
  only the closed-schema events `database-backup` and `database-restore` with
  `operationId` (lowercase UUID), fixed `phase` (`preflight`, `quiesce`,
  `safety-snapshot`, `dump`, `verify-archive`, `restore`, `verify-db`,
  `self-check`, `resume`, `complete`), fixed `result` (`ok`, `refused`,
  `failed`, `rolled-back`, `unknown`), validated `target` label (never a
  hostname, URL, or IP), 8-hex `schemaTag` (never the raw schema name),
  optional `restoreStrategy` (`drop-schema`, `per-object`), `backupId`,
  `safetyBackupId`, integer `bytes`, `sha256`, `tableCount`, carry-forward
  counts (`expiredPendingCards`, `closedUncardedExecuting`,
  `carriedRetiredTombstones`, `carriedWithdrawnStanding`,
  `carriedRoomCursors`, `carriedEventClaims`, `carriedSpendRows`,
  `carriedLedgerRows`, `ledgerRowsNotRestored`), `durationMs`, and closed
  `exitClass` (`ok`, `usage`, `unsafe-path`, `lock-busy`,
  `unresolved-operation`, `schema-not-owned`, `external-dependents`,
  `writer-active`, `checksum-mismatch`, `space-low`, `schema-changed`,
  `pg-sql-error`, `pg-auth-error`, `pg-connect-error`, `pg-tool-error`,
  `verify-db-failed`, `self-check-failed`, `timeout`, `unknown`),
  suppressing all raw database, shell, path, credential, and transfer errors;

## Failures

- on failure, the failure category, the reply outcome, the class and code
  of the error and its cause, one HTTP status taken from either, and for a
  startup failure the step that failed; for a model request the provider
  refused with a 4xx, its error body's `type`, `code` and `param` as
  `providerErrorType`, `providerErrorCode` and `providerErrorParam`, each
  only when it is a single token or a plain field path
  (`service/failures.ts`), never the message or any other field.
