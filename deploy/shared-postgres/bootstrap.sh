#!/bin/sh
# Runs once, on a fresh volume, as the Postgres image's init script: as POSTGRES_USER over the
# container's Unix socket, with the password the image's entrypoint exported (SCRAM, pg_hba.conf).
# It creates the engine's role agent_core and its schema (TOKEN_AGENT_SCHEMA, the setting the engine
# reads, default agent_memory), applies schema.sql as that role, and only then sets its password and
# lets it log in, so a start that stops part way leaves no login to a half-made schema.
set -eu
schema=${TOKEN_AGENT_SCHEMA:-agent_memory}
case "$schema" in
  "" | [!a-z_]* | *[!a-z0-9_]*) echo "TOKEN_AGENT_SCHEMA must be a lower-case identifier" >&2; exit 1 ;;
esac
[ "${#schema}" -le 63 ] || { echo "TOKEN_AGENT_SCHEMA must be at most 63 characters" >&2; exit 1; }
password=$(cat /run/secrets/runtime_password)
test -n "$password"
run() { psql -Xq -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" "$@"; }
run -v db="$POSTGRES_DB" -v schema="$schema" <<'SQL'
begin;
select 'create role agent_core nologin' where not exists (select 1 from pg_roles where rolname = 'agent_core') \gexec
grant connect, create, temporary on database :"db" to agent_core;
create schema if not exists :"schema" authorization agent_core;
set local role agent_core;
set local search_path = :"schema";
\i /opt/shared/schema.sql
commit;
SQL
# psql hashes the password client-side; it never enters a command argument or the server's log.
printf '%s\n%s\n' "$password" "$password" | run -c '\password agent_core'
run -c 'alter role agent_core login'
