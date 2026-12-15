# Postgres for the token engine

This guide is for operators running Postgres separately from the combined
engine Compose file or preparing a managed Postgres database. Use it to
initialize the token engine's schema, enforce SCRAM-SHA-256 roles, and verify
there is no schema drift.

This folder provides a standalone Postgres 18.6 Compose stack for the token engine (`name: agent-core-shared`). It runs one database container with its own volume (`shared_data`), its own internal Docker network (`database`), and SCRAM-SHA-256 authentication. It publishes no host ports.

## Files

| File | What it does |
| --- | --- |
| [`compose.yml`](compose.yml) | Runs digest-pinned `postgres:18.6-alpine` on an internal `database` network, mounts the files below read-only, loads two secret files, and checks readiness with `pg_isready -U agent_core -d agent_core`. |
| [`schema.sql`](schema.sql) | Defines the token engine's 32 tables, 25 named indexes, and 2 sequences (`agent_core_access_ledger_id_seq` from `bigserial` and `agent_core_vote_revision`), matching the engine's own `create table if not exists` statements. |
| [`bootstrap.sh`](bootstrap.sh) | Mounted at `/docker-entrypoint-initdb.d/10-schema.sh`. Runs once on a fresh volume to create role `agent_core`, create its schema, apply `schema.sql`, set its password, and open its login. |
| [`pg_hba.conf`](pg_hba.conf) | Enforces SCRAM-SHA-256 authentication with zero `trust` lines and confines superuser `agent_core_bootstrap` to the container-local Unix socket. |
| `README.md` | This guide. |

## What `schema.sql` owns

`schema.sql` contains the token engine's 32 tables, 25 named indexes, and 2 sequences (`agent_core_access_ledger_id_seq` via `bigserial` and `agent_core_vote_revision`) using unqualified names applied under the session `search_path`. Every statement is idempotent and matches the engine's own `create table if not exists` statements column for column:

- Ownership lock (`service/ownership.ts`): `agent_core_identity`, `agent_core_owner`.
- Access ledger (`service/ledger.ts`): `agent_core_access_ledger` (3 indexes).
- Per-person question limits (`service/limits.ts`): `agent_core_questions` (1 index).
- Votes and vote triage (`service/votes.ts`, `service/vote-triage.ts`, ADR 0043, ADR 0078): `agent_core_votes` (2 indexes), `agent_core_vote_clicks` (1 index), `agent_core_vote_triage` (1 index), and sequence `agent_core_vote_revision`.
- Model usage and daily spend (`service/token-agent/accounting.ts`): `token_agent_usage`, `token_agent_usage_totals`, `token_agent_spend`.
- Token agent cursors and claimed events (`service/token-agent/state.ts`): `token_agent_cursor`, `token_agent_events` (1 index), `token_agent_room_cursor`.
- Workspace file actions and approval cards (`service/workspace/store.ts`, `service/workspace/standing.ts`, ADR 0070): `workspace_actions` (4 indexes), `workspace_standing_approvals` (2 indexes). The engine creates both on start whether or not `TOKEN_AGENT_WORKSPACE_ROOT` is set, so an existing installation gains them on its next start.
- Dynamic agent places and peer state (`service/token-agent/place-store.ts`, ADR 0075): `token_agent_retired`, `token_agent_bindings`, `token_agent_peer_state`.
- Admin state and sealed-secret slots (`service/admin/store.ts`, ADR 0079): `admin_config_entries`, `admin_secrets`, `admin_tokens` (1 index), `admin_audit_events` (2 indexes). In `service/token-agent/schema-spec.ts`, these 4 tables and 3 indexes carry `createOnStart: true` so release self-checks in every mode, `--mode=post-restore` included, pass on an existing owned schema before the upgraded engine creates them on start, while fresh schemas and `tools/deploy/postgres-schema.test.ts` still require them.
- Daily quality and capability rollups (`service/token-agent/quality-store.ts`, ADR 0078): `token_agent_daily_stats`, `token_agent_capability_daily`.
- Per-answer data guard and cross-turn taint (`service/token-agent/data-guard.ts`, ADR 0083): `token_agent_taint` (2 indexes), `createOnStart: true`.
- Per-agent behavioural lessons (`service/lessons.ts`, ADR 0084): `agent_core_lessons` (2 indexes), `createOnStart: true`.

Mastra's `PostgresStore` manages its own thread, message, and snapshot tables on start. On start, the token engine also sets each `agent_core_` table's `agent_id` default to the running agent's id (`service/agent-id.ts`).

## How first-start initialization works

On a fresh volume, the Postgres image runs [`bootstrap.sh`](bootstrap.sh) as `/docker-entrypoint-initdb.d/10-schema.sh` using `agent_core_bootstrap` over the container's local Unix socket:

1. Validates `TOKEN_AGENT_SCHEMA` (default `agent_memory`) as a lower-case identifier of at most 63 characters (`[a-z_][a-z0-9_]*`).
2. Opens a single transaction that creates role `agent_core` with `NOLOGIN`, grants `CONNECT`, `CREATE`, and `TEMPORARY` on database `agent_core`, creates the schema owned by `agent_core`, switches to `SET LOCAL ROLE agent_core` with `SET LOCAL search_path`, and applies `schema.sql`.
3. Only after that transaction commits, sets the `agent_core` password from `/run/secrets/runtime_password` via `psql`'s `\password` (hashed client-side so the password never appears in command arguments or server logs) and runs `ALTER ROLE agent_core LOGIN`.

Because login opens only after the schema commits, an interrupted first start leaves no working login against a half-initialized schema.

## Roles and access policy

[`pg_hba.conf`](pg_hba.conf) allows SCRAM-SHA-256 only and contains zero `trust` lines:

- `agent_core_bootstrap` (cluster superuser) can authenticate only over the container-local Unix socket (`local all agent_core_bootstrap scram-sha-256`). TCP logins as `agent_core_bootstrap` are rejected.
- `agent_core` (non-superuser runtime role, no `CREATEDB`, no `CREATEROLE`) can authenticate only to database `agent_core` over the local socket or TCP.
- Every other local or TCP connection is rejected.

Give the token engine container only the `agent_core` login and runtime password, never `agent_core_bootstrap`.

## Operator setup

Before starting `compose.yml`, create two distinct password files from your secret store and export their paths:

- `ENGINE_BOOTSTRAP_PASSWORD_FILE`: password for `agent_core_bootstrap`.
- `ENGINE_RUNTIME_PASSWORD_FILE`: password for `agent_core`.
- `TOKEN_AGENT_SCHEMA` (optional, default `agent_memory`): Postgres schema the engine reads and writes.

Both password files must be readable by uid `70` (the `postgres` user in `postgres:18.6-alpine`). Attach the token engine container to the `database` network created by this stack, or use the combined Compose stack in [`deploy/engine/README.md`](../engine/README.md) when running the engine and Postgres together on one host.

## Schema drift check

[`tools/deploy/postgres-schema.test.ts`](../../tools/deploy/postgres-schema.test.ts) guards against drift between `schema.sql` and the engine's runtime store initialization. It initializes one schema from `schema.sql` and one empty schema on a throwaway Postgres instance (`AGENT_CORE_TEST_DATABASE_URL`), starts every token-engine store on both in `service/token-agent/main.ts` order, and compares their Postgres catalogues (columns, constraints, indexes, and relations). Because the engine runs `create table if not exists`, a stale `schema.sql` would otherwise hide missing columns or indexes on a pre-initialized database.
