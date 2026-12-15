-- The token engine's own tables, in the schema the session's search_path names first.
-- bootstrap.sh runs it as the engine's login role, so the engine owns every table it alters.
-- The engine creates the same tables on start (create table if not exists), so a schema made
-- from this file and one the engine made itself are alike. Mastra's PostgresStore creates its
-- own thread, message and snapshot tables. Each agent_core_ table's agent_id default is the
-- running agent's id, which the engine sets on start (service/agent-id.ts, ADR 0060).

-- The ownership lock (service/ownership.ts, ADR 0050): the team the schema belongs to, and the
-- owner's epoch (row 1) and the newest claim (row 2).
create table if not exists agent_core_identity (
  id integer primary key check (id = 1), team text not null, since timestamptz not null default now());
create table if not exists agent_core_owner (
  id integer primary key check (id in (1, 2)), epoch bigint not null, acquisition_hash text,
  since timestamptz not null default now());

-- The access ledger (service/ledger.ts, ADR 0047).
create table if not exists agent_core_access_ledger (
  id bigserial primary key, at timestamptz not null default now(), call_id uuid not null, tool text not null,
  system text not null, identity text not null, record_type text, record_id text,
  outcome text not null constraint agent_core_access_ledger_outcome_check check (outcome in ('ok', 'error', 'refused', 'unknown')),
  status integer, excluded integer not null default 0,
  user_id text not null, username text not null, via text not null check (via in ('asker', 'trigger')),
  room_id text, thread_id text, run_id text, agent_id text not null, action_id text);
create index if not exists agent_core_access_ledger_record on agent_core_access_ledger (system, record_id, at);
create index if not exists agent_core_access_ledger_username on agent_core_access_ledger (lower(username), at);
create index if not exists agent_core_access_ledger_at on agent_core_access_ledger (at);

-- Each person's questions of the last day (service/limits.ts, ADR 0039).
create table if not exists agent_core_questions (
  reply_id text primary key, user_key text not null, asked_at timestamptz not null default now(), agent_id text not null);
create index if not exists agent_core_questions_user_asked on agent_core_questions (user_key, asked_at);

-- Answer votes and each person's vote clicks (service/votes.ts, ADR 0043).
create table if not exists agent_core_votes (
  reply_id text not null, user_key text not null, room_id text not null, thread_id text not null,
  vote text not null check (vote in ('up', 'down')), voted_at timestamptz not null default now(),
  agent_id text not null, primary key (reply_id, user_key));
create index if not exists agent_core_votes_user_voted on agent_core_votes (user_key, voted_at);
create index if not exists agent_core_votes_agent_voted on agent_core_votes (agent_id, voted_at);
create table if not exists agent_core_vote_clicks (
  user_key text not null, clicked_at timestamptz not null default now(), agent_id text not null);
create index if not exists agent_core_vote_clicks_user on agent_core_vote_clicks (user_key, clicked_at);
create sequence if not exists agent_core_vote_revision;
-- Thumbs-down triage state without free text or PII (service/vote-triage.ts, ADR 0078).
create table if not exists agent_core_vote_triage (
  agent_id text not null, reply_id text not null,
  status text not null check (status in ('open', 'test-added', 'skill-pr', 'wontfix', 'duplicate')),
  category text check (category is null or category in ('accuracy', 'tool-use', 'formatting', 'refusal', 'latency', 'other')),
  reference text check (
    reference is null or (
      char_length(reference) <= 120
      and reference ~ '^(#[1-9][0-9]{0,7}|[A-Za-z0-9_.-]{1,39}/[A-Za-z0-9_.-]{1,64}#[1-9][0-9]{0,7})$'
    )
  ),
  triaged_at timestamptz not null default now(),
  revision bigint not null default 1 check (revision >= 1),
  primary key (agent_id, reply_id));
create index if not exists agent_core_vote_triage_at on agent_core_vote_triage (triaged_at);

-- Model usage per agent, day, model and purpose, and running totals (service/token-agent/accounting.ts).
create table if not exists token_agent_usage (
  agent_id text not null, day date not null, model text not null, purpose text not null,
  input_tokens bigint not null, cached_input_tokens bigint not null, output_tokens bigint not null,
  calls bigint not null, unreported_calls bigint not null, primary key (agent_id, day, model, purpose));
create table if not exists token_agent_usage_totals (
  agent_id text not null, model text not null, purpose text not null,
  input_tokens bigint not null, cached_input_tokens bigint not null, output_tokens bigint not null,
  calls bigint not null, unreported_calls bigint not null, primary key (agent_id, model, purpose));
-- The day's spend and open reservations per agent, and the host's row (service/token-agent/accounting.ts).
create table if not exists token_agent_spend (
  agent_id text not null, day date not null, spent_nano bigint not null default 0,
  reserved_nano bigint not null default 0, primary key (agent_id, day));

-- Each agent's cursor and token state, its claimed events, and its per-room catch-up cursors
-- (service/token-agent/state.ts).
create table if not exists token_agent_cursor (
  agent_id text primary key, last_seen bigint not null default 0, token_state text,
  active boolean not null default false, catch_up_floor bigint not null default 0,
  admitted_question_seen boolean not null default false);
create table if not exists token_agent_events (
  agent_id text not null, event_id text not null, claimed_at timestamptz not null default now(),
  reply_id text, room_id text, thread_id text, asked_id text, asker_id text, asked_messages text[], origin_room_id text, origin_thread_id text, primary key (agent_id, event_id));
create index if not exists token_agent_events_reply on token_agent_events (agent_id, reply_id);
create table if not exists token_agent_room_cursor (
  agent_id text not null, room_id text not null, last_seen bigint not null, primary key (agent_id, room_id));

-- Workspace file actions, commands and approval cards, one row per call (service/workspace/store.ts, ADR 0070,
-- ADR 0071): ids, the subject, the workspace-relative path, sizes and digests only, never file contents or a host
-- path; a command's row adds its scrubbed command line (at most 512 characters) and how it ended.
create table if not exists workspace_actions (
  action_id text primary key, agent_id text not null, room_id text not null, thread_id text not null, reply_id text not null,
  run_id text not null, tool_call_id text not null, requester_user_id text not null,
  subject_kind text not null default 'file' constraint workspace_actions_subject_kind_check check (subject_kind in ('file', 'command', 'browser', 'connector-tool', 'data-guard')), subject_key text,
  tool_name text not null, target_path text not null default '', bytes bigint, content_sha256 text, args_sha256 text not null,
  offered_scopes text not null default 'once' constraint workspace_actions_offered_scopes_check check (offered_scopes in ('once', 'once-thread', 'once-thread-room')),
  needs_approval boolean not null,
  decision text not null constraint workspace_actions_decision_check check (decision in ('not-needed', 'pending', 'approved', 'denied', 'expired', 'standing', 'policy')),
  approver_user_id text, decided_at timestamptz, outcome text, created_at timestamptz not null default now(), standing_approval_id text,
  command_line text, exit_code integer, duration_ms integer, output_bytes bigint, timed_out boolean);
create index if not exists workspace_actions_pending_idx on workspace_actions (agent_id, reply_id) where decision = 'pending';
create index if not exists workspace_actions_thread_idx on workspace_actions (agent_id, thread_id, created_at);
create index if not exists workspace_actions_created_idx on workspace_actions (created_at);
create unique index if not exists workspace_actions_run_call_idx on workspace_actions (agent_id, run_id, tool_call_id) where needs_approval = true;
-- Last applied browser level and rooms per agent, compared at startup (service/workspace/command-off.ts).
create table if not exists workspace_browser_policy (agent_id text primary key, level text not null check (level in ('off','ask','allow')), rooms text[]);

-- Last applied internet digest, epoch and revoke-pending per agent (service/workspace/command-off.ts).
create table if not exists workspace_internet_policy (agent_id text primary key, digest text not null, epoch bigint not null, pending boolean not null);

-- Standing approvals a card's button made, until withdrawn (service/workspace/standing.ts, ADR 0070).
create table if not exists workspace_standing_approvals (
  standing_id text primary key, agent_id text not null, room_id text not null, thread_id text, requester_user_id text not null,
  approver_user_id text not null, kind text not null default 'room-save' constraint workspace_standing_kind_check check (kind in ('room-save', 'computer', 'browser', 'connector-tool')), subject_key text,
  scope text not null constraint workspace_standing_scope_check check (scope in ('thread', 'room')), expires_at timestamptz,
  created_at timestamptz not null default now(), withdrawn_at timestamptz,
  withdrawn_reason text constraint workspace_standing_withdrawn_reason_check check (withdrawn_reason is null or withdrawn_reason in ('user-withdrawn', 'approver-dropped', 'class-changed', 'tool-changed', 'credential-changed', 'policy-changed')),
  registration_id text);
create index if not exists workspace_standing_active_idx on workspace_standing_approvals (agent_id, room_id, requester_user_id, kind, subject_key) where withdrawn_at is null;
create index if not exists workspace_standing_registration_idx on workspace_standing_approvals (agent_id, registration_id) where withdrawn_at is null;

-- Dynamic places (service/token-agent/place-store.ts): a retirement written before the token
-- file goes, the first time a place bound, and the last validated page limits.
create table if not exists token_agent_retired (
  agent_id text primary key, bot_user_id text not null, retired_at timestamptz not null,
  operation_id text, released_at timestamptz, release_acked_at timestamptz,
  source text not null default 'page' check (source in ('page', 'file', 'admin')));
-- Every agent id the engine has run, from any source, written before the agent listens (ADR 0079 section 3).
create table if not exists token_agent_ids (
  agent_id text primary key, source text not null check (source in ('page', 'file', 'admin')),
  bot_user_id text, first_started_at timestamptz not null);
create table if not exists token_agent_bindings (
  agent_id text primary key, bound_at timestamptz not null);
create table if not exists token_agent_peer_state (
  engine_id text not null, page_origin text not null, accepted_report_versions text[] not null,
  max_report_body_bytes integer not null, max_report_seats integer not null, max_model_routes integer not null,
  admin_max_places integer, admin_max_model_routes integer, updated_at timestamptz not null,
  primary key (engine_id, page_origin));

-- Admin state (service/admin/store.ts, ADR 0079): mutable settings with their source and digests (the engine seeds
-- the row (host, _fence) every admin write locks first), credential slots holding a host reference or a sealed value and
-- a keyed fingerprint, never a plain value, operator tokens by their SHA-256 only, and the admin audit trail.
create table if not exists admin_config_entries (
  namespace text not null check (namespace in ('host', 'route', 'connector', 'connector_zone', 'connector_drops', 'tool_builtin', 'agent_override', 'agent', 'skill')),
  entry_key text not null check (char_length(entry_key) >= 1 and char_length(entry_key) <= 128),
  revision bigint not null default 1 check (revision >= 1),
  source text not null check (source in ('gitops-locked', 'bootstrap-mutable', 'admin-api')),
  payload_json jsonb not null,
  payload_sha256 text not null check (payload_sha256 ~ '^[0-9a-f]{64}$'),
  bootstrap_sha256 text check (bootstrap_sha256 is null or bootstrap_sha256 ~ '^[0-9a-f]{64}$'),
  disk_sha256 text check (disk_sha256 is null or disk_sha256 ~ '^[0-9a-f]{64}$'),
  updated_at timestamptz not null default now(),
  updated_by_kind text not null check (updated_by_kind in ('bootstrap', 'operator-token', 'rc-admin')),
  updated_by_id text not null check (char_length(updated_by_id) >= 1 and char_length(updated_by_id) <= 128),
  primary key (namespace, entry_key));
create table if not exists admin_secrets (
  slot_kind text not null check (slot_kind in ('model_route', 'connector_token', 'connector_url', 'builtin_github', 'builtin_jira', 'builtin_web', 'agent_token')),
  slot_id text not null check (char_length(slot_id) >= 1 and char_length(slot_id) <= 128 and slot_id ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'),
  registration_id uuid,
  custody_mode text not null check (custody_mode in ('host-ref', 'sealed-db')),
  secret_ref text check (secret_ref is null or secret_ref ~ '^(?:file:[A-Za-z0-9][A-Za-z0-9._-]{0,127}|env:AGENT_CORE_(?:CONNECTOR|ADMIN)_SECRET_[A-Z0-9_]{1,99})$'),
  key_id text check (key_id is null or key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  nonce_hex text, ciphertext_b64 text, tag_hex text,
  fingerprint_hmac text not null check (fingerprint_hmac ~ '^[0-9a-f]{64}$'),
  generation integer not null default 1 check (generation >= 1),
  updated_at timestamptz not null default now(),
  primary key (slot_kind, slot_id),
  check ((slot_kind in ('connector_token', 'connector_url') and registration_id is not null)
    or (slot_kind not in ('connector_token', 'connector_url') and registration_id is null)),
  check ((custody_mode = 'host-ref' and secret_ref is not null and key_id is null and nonce_hex is null and ciphertext_b64 is null and tag_hex is null)
    or (custody_mode = 'sealed-db' and secret_ref is null and key_id is not null and nonce_hex ~ '^[0-9a-f]{24}$' and ciphertext_b64 is not null and tag_hex ~ '^[0-9a-f]{32}$')));
create table if not exists admin_tokens (
  token_id uuid primary key,
  label text not null check (label ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  idempotency_hash text unique check (idempotency_hash is null or idempotency_hash ~ '^[0-9a-f]{64}$'),
  created_audit_id uuid,
  scopes text[] not null check (scopes <@ array['read:ops', 'write:quality', 'write:workspace', 'operator:admin']::text[] and cardinality(scopes) >= 1),
  created_at timestamptz not null default now(), expires_at timestamptz, revoked_at timestamptz, last_used_at timestamptz);
create index if not exists admin_tokens_active_idx on admin_tokens (expires_at) where revoked_at is null;
create table if not exists admin_audit_events (
  audit_id uuid primary key,
  at timestamptz not null default now(),
  actor_kind text not null check (actor_kind in ('bootstrap', 'operator-token', 'rc-admin')),
  actor_id text not null check (char_length(actor_id) >= 1 and char_length(actor_id) <= 128),
  surface text not null check (surface in ('bootstrap', 'api', 'cli', 'rc-slash', 'rc-modal')),
  action text not null check (action ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  target_namespace text not null check (target_namespace in ('host', 'route', 'connector', 'connector_zone', 'connector_drops', 'tool_builtin', 'agent_override', 'agent', 'skill', 'secret', 'token', 'quality_triage')),
  target_key text not null check (char_length(target_key) >= 1 and char_length(target_key) <= 128),
  from_revision bigint, to_revision bigint,
  outcome text not null check (outcome in ('applied', 'refused', 'conflict')),
  reason_code text check (reason_code is null or reason_code ~ '^[a-z0-9][a-z0-9_-]{0,63}$'));
create index if not exists admin_audit_events_at_idx on admin_audit_events (at);
create index if not exists admin_audit_events_target_idx on admin_audit_events (target_namespace, target_key, at);

-- Personal connector tokens (service/connectors/personal-tokens.ts, ADR 0072, ADR 0079): one active row per connector
-- registration and Rocket.Chat user, sealed under the keyring, erased on revoke; sign-in states stored by SHA-256.
create table if not exists connector_personal_tokens (
  token_id uuid primary key,
  registration_id uuid not null,
  user_id text not null check (char_length(user_id) >= 1 and char_length(user_id) <= 128),
  allowed_agent_ids text[] not null,
  issuer text not null check (char_length(issuer) >= 1 and char_length(issuer) <= 2048),
  scopes text[] not null,
  policy_sha256 text check (policy_sha256 is null or policy_sha256 ~ '^[0-9a-f]{64}$'),
  key_id text check (key_id is null or key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  access_nonce_hex text, access_ct_b64 text, access_tag_hex text,
  refresh_nonce_hex text, refresh_ct_b64 text, refresh_tag_hex text,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  revoked_reason text check (revoked_reason is null or revoked_reason in ('user-disconnect', 'operator', 'rebound', 'refresh-refused', 'issuer-mismatch', 'account-inactive', 'connector-removed', 'max-age')),
  check ((revoked_at is null and revoked_reason is null and key_id is not null and access_nonce_hex ~ '^[0-9a-f]{24}$' and access_ct_b64 is not null and access_tag_hex ~ '^[0-9a-f]{32}$'
      and ((refresh_nonce_hex is null and refresh_ct_b64 is null and refresh_tag_hex is null) or (refresh_nonce_hex ~ '^[0-9a-f]{24}$' and refresh_ct_b64 is not null and refresh_tag_hex ~ '^[0-9a-f]{32}$')))
    or (revoked_at is not null and revoked_reason is not null and key_id is null and access_nonce_hex is null and access_ct_b64 is null and access_tag_hex is null and refresh_nonce_hex is null and refresh_ct_b64 is null and refresh_tag_hex is null)));
create unique index if not exists connector_personal_tokens_active_idx on connector_personal_tokens (registration_id, user_id) where revoked_at is null;
create table if not exists connector_oauth_states (
  state_sha256 text primary key check (state_sha256 ~ '^[0-9a-f]{64}$'),
  user_id text not null check (char_length(user_id) >= 1 and char_length(user_id) <= 128),
  username text not null check (char_length(username) >= 1 and char_length(username) <= 128),
  agent_id text not null check (char_length(agent_id) >= 1 and char_length(agent_id) <= 128),
  agent_name text not null check (char_length(agent_name) >= 1 and char_length(agent_name) <= 128),
  room_id text not null check (char_length(room_id) >= 1 and char_length(room_id) <= 128),
  message_id text check (message_id is null or (char_length(message_id) >= 1 and char_length(message_id) <= 128)),
  registration_id uuid not null,
  issuer text not null check (char_length(issuer) >= 1 and char_length(issuer) <= 2048),
  key_id text not null check (key_id ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  verifier_nonce_hex text not null check (verifier_nonce_hex ~ '^[0-9a-f]{24}$'),
  verifier_ct_b64 text not null,
  verifier_tag_hex text not null check (verifier_tag_hex ~ '^[0-9a-f]{32}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null);
create index if not exists connector_oauth_states_expires_idx on connector_oauth_states (expires_at);

create table if not exists personal_answer_shares (
  share_id uuid primary key, agent_id text not null, user_id text not null, room_id text not null, thread_id text,
  dm_room_id text not null, answer_message_id text not null, share_message_id text not null, answer_sha256 text not null,
  created_at timestamptz not null default now(), expires_at timestamptz not null, used_at timestamptz);
create index if not exists personal_answer_shares_expires_idx on personal_answer_shares (expires_at);

-- Daily answer quality and capability rollups (service/token-agent/quality-store.ts, ADR 0078).
create table if not exists token_agent_daily_stats (
  agent_id text not null,
  day date not null,
  via text not null check (via in ('live', 'catch-up', 'slash', 'retry', 'approval')),
  outcome text not null check (outcome in ('ok', 'failed', 'aborted', 'fallback_plain')),
  answers bigint not null default 0,
  duration_ms_sum bigint not null default 0,
  duration_ms_count bigint not null default 0,
  b_le_5s bigint not null default 0,
  b_5_15s bigint not null default 0,
  b_15_30s bigint not null default 0,
  b_30_60s bigint not null default 0,
  b_60_120s bigint not null default 0,
  b_gt_120s bigint not null default 0,
  primary key (agent_id, day, via, outcome),
  check (
    answers >= 0
    and duration_ms_sum >= 0
    and duration_ms_count >= 0
    and b_le_5s >= 0
    and b_5_15s >= 0
    and b_15_30s >= 0
    and b_30_60s >= 0
    and b_60_120s >= 0
    and b_gt_120s >= 0
    and b_le_5s + b_5_15s + b_15_30s + b_30_60s + b_60_120s + b_gt_120s = duration_ms_count
  ));
create table if not exists token_agent_capability_daily (
  agent_id text not null,
  day date not null,
  kind text not null check (kind in ('skill', 'tool')),
  name text not null check (char_length(name) >= 1 and char_length(name) <= 128 and name ~ '^[a-z0-9][a-z0-9_:-]{0,127}$'),
  calls bigint not null default 0 check (calls >= 0),
  failures bigint not null default 0 check (failures >= 0 and failures <= calls),
  primary key (agent_id, day, kind, name));

-- Per-answer and cross-turn data-guard taint (service/token-agent/data-guard.ts, ADR 0083).
create table if not exists token_agent_taint (
  scope_kind text not null constraint token_agent_taint_scope_kind_check check (scope_kind in ('run', 'thread', 'thread-files', 'room-files', 'chat-message')),
  agent_id text not null,
  scope_id text not null,
  sources text[] not null,
  personal boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (scope_kind, agent_id, scope_id));
create index if not exists token_agent_taint_updated_idx on token_agent_taint (updated_at);
create index if not exists token_agent_taint_scope_idx on token_agent_taint (scope_kind, scope_id);

-- Per-agent behavioural lessons (service/lessons.ts, ADR 0084).
create table if not exists agent_core_lessons (
  lesson_id uuid primary key,
  agent_id text not null check (char_length(agent_id) >= 1 and char_length(agent_id) <= 64),
  scope text not null check (scope in ('agent', 'room', 'person')),
  room_id text check ((scope = 'room' and room_id is not null and room_id ~ '^[A-Za-z0-9_-]{1,64}$') or (scope <> 'room' and room_id is null)),
  user_key text check ((scope = 'person' and user_key is not null and user_key ~ '^[0-9a-f]{64}$') or (scope <> 'person' and user_key is null)),
  text text not null check (char_length(text) >= 8 and char_length(text) <= 240 and text !~ E'[\r\n]'),
  source text not null check (source in ('chat', 'admin')),
  source_reply_id text check (source_reply_id is null or (char_length(source_reply_id) >= 1 and char_length(source_reply_id) <= 128)),
  taint_sources text[] not null default '{}',
  taint_personal boolean not null default false,
  use_count integer not null default 1 check (use_count >= 1),
  revision bigint not null default 1 check (revision >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_used_at timestamptz not null default now());
create index if not exists agent_core_lessons_agent_scope_idx on agent_core_lessons (agent_id, scope, room_id, user_key, last_used_at desc);
create index if not exists agent_core_lessons_last_used_idx on agent_core_lessons (last_used_at);
