#!/bin/sh
set -eu
# Runs once on fresh Postgres initialization as POSTGRES_USER (agent_core_bootstrap).
# Creates the non-superuser runtime role (agent_core) scoped to its database only.
# The image's entrypoint has already exported PGPASSWORD from db_bootstrap_password.
# Init scripts run as the postgres user, which cannot read the engine's owner-only
# secret file, so compose.yml's root step leaves a postgres-only copy, removed here.
# The copy lives on a tmpfs, and the trap removes it even when this script stops early.
copy=/run/agent-core-init/db_password
trap 'rm -f "$copy"' EXIT INT TERM
password=$(cat "$copy")
rm -f "$copy"
test -n "$password"
psql -Xq -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agent_core') THEN CREATE ROLE agent_core LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION; END IF; END $$;
GRANT CONNECT, CREATE, TEMPORARY ON DATABASE agent_core TO agent_core;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE, CREATE ON SCHEMA public TO agent_core;
SQL
# psql hashes the password client-side; it never enters a command argument or server log.
printf '%s\n%s\n' "$password" "$password" | psql -Xq -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -c '\password agent_core'
