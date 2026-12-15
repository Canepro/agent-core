# Running the token engine with Docker Compose

This guide is for operators running the token engine and its Postgres database
on a Linux Docker host. Use it to prepare secret files, start and reload the
engine, turn on optional agent files or multiple model routes, and back up its
volumes.

`compose.yml` runs two containers: the token engine
(`node service/token-agent/main.ts`), which answers as each agent through
that agent's own bot token, and the Postgres database it keeps memory,
usage, spend, and approval records in.

## Build the engine image

From the root of a clean checkout, build a local image tagged with the
commit you plan to run. Use the same commit for the
[CLI and relay](../../docs/deploying.md#build-from-source).

```sh
ENGINE_IMAGE_PINNED="agent-core:$(git rev-parse HEAD)"
docker build --tag "$ENGINE_IMAGE_PINNED" .
docker image inspect --format '{{.Id}}' "$ENGINE_IMAGE_PINNED"
cd deploy/engine
```

Record the image ID with the commit. Keep the tag for this build only.
If you push to your own registry, use the resulting `name@sha256:...`
digest as `ENGINE_IMAGE`. Run the Compose commands from `deploy/engine`.

## Fresh database boundary

`compose.yml` initializes a fresh `pgdata` volume with database `agent_core`
and a non-superuser runtime role (`agent_core`) created by
`init-runtime-role.sh` during first start. It does not migrate a volume from
the retired shared/bridge stack in place. Operators moving from that retired
stack start on a fresh volume.

## Pre-flight on hosts that ran an older stack

Older Compose stacks and `deploy/engine/compose.yml` both default to
`COMPOSE_PROJECT_NAME=agent-core-engine`. Running `docker compose -f compose.yml up`
under the same project name adopts colliding containers belonging to
`agent-core-engine` and automatically removes legacy hyphen-named networks
(such as `agent-core-engine-internal` and `agent-core-engine-egress`).

Before starting `deploy/engine/compose.yml` on a host that previously ran the
retired stack, check for existing containers and networks under that project
name:

```sh
docker ps -a --filter label=com.docker.compose.project=agent-core-engine
docker network ls --filter label=com.docker.compose.project=agent-core-engine
```

If either command returns containers or networks from the retired stack,
choose one of two paths:

- Stop and remove the retired stack cleanly first, then start
  `deploy/engine/compose.yml` on a fresh volume.
- Or set a distinct `COMPOSE_PROJECT_NAME` (for example
  `COMPOSE_PROJECT_NAME=agent-core-token-engine` in `.env`) while running a
  side-by-side cutover so Compose creates separate containers and networks.

## Prepare the engine folder

Pick one folder on the host for `ENGINE_ROOT`. Every file under
`ENGINE_ROOT/secrets/` and every token file under `ENGINE_ROOT/agents/`
is a regular file owned by the engine's user, `1000:1000`, with mode `0600`
(or `0400`), never a host symlink.
`ENGINE_ROOT` and `ENGINE_ROOT/secrets/` belong to root (for example
`root:root 0700`) or to `1000:1000`, with no write bit for group or others,
so [database backups](#back-up-and-restore-the-database) can read
`db_password` in place. [Sandboxed commands](#sandboxed-commands-optional)
need root's: `sandbox-prepare.sh` refuses an `ENGINE_ROOT`, a `secrets/` or
any folder above `ENGINE_ROOT` that another user owns or can write. The engine
still reads its files, because Compose mounts each secret file into the
container, where its `1000:1000` owner and `0600` mode apply. `ENGINE_ROOT`
and `secrets/` themselves are never mounted; `agents/` is, and so is
`model-keys/` in multi-route mode.

What each part checks:

- Before Node starts, the engine container refuses `db_password`,
  `relay_secret` and, whenever it is mounted, `model_api_key` unless each
  file has mode `0400` or `0600`, is a regular file, and is not a symlink
  inside the container. It exports the model key only in single-route mode.
- In [multi-route mode](#multi-route-mode) the engine's own key reader
  checks every route's key file when it reads it. It refuses a symlink and
  anything other than a regular file, and accepts a file with no group or
  other permission bits, or a file owned by `root` in the engine's group
  with only group read added (such as `0440`).
- The token loader refuses any symlink, and any file readable by group or
  others, for the files it reads under `agents/`.
- Docker Compose bind-mounts each file named under `secrets:` by following
  a host-side symlink to its target, so neither container can see that the
  host path was a symlink. That includes Postgres's
  `db_bootstrap_password`. Before `up -d`, run this from the folder that
  holds `compose.yml` (and `.env`, if used). It runs in a child shell so
  exported `ENGINE_ROOT` takes precedence over `.env` just as Compose does,
  and fails on any named source that is missing, a symlink or not a regular
  file. In multi-route mode, drop `model_api_key` from the `secrets/` list
  and check each file under `secrets/model-keys/` the same way:

```sh
sh -eu -c '
  if [ -z "${ENGINE_ROOT+x}" ]; then
    . ./.env
  fi
  for name in db_bootstrap_password db_password model_api_key relay_secret; do
    f="${ENGINE_ROOT:?set ENGINE_ROOT}/secrets/$name"
    [ -f "$f" ] && [ ! -L "$f" ] || { echo "invalid host secret source: $name" >&2; exit 1; }
  done
'
```

The multi-route version of the same check:

```sh
sh -eu -c '
  if [ -z "${ENGINE_ROOT+x}" ]; then
    . ./.env
  fi
  for name in db_bootstrap_password db_password relay_secret; do
    f="${ENGINE_ROOT:?set ENGINE_ROOT}/secrets/$name"
    [ -f "$f" ] && [ ! -L "$f" ] || { echo "invalid host secret source: $name" >&2; exit 1; }
  done
  keys="$ENGINE_ROOT/secrets/model-keys"
  [ -d "$keys" ] && [ ! -L "$keys" ] || { echo "invalid model key folder" >&2; exit 1; }
  for f in "$keys"/*; do
    [ -f "$f" ] && [ ! -L "$f" ] || { echo "invalid model key file: ${f##*/}" >&2; exit 1; }
  done
'
```

| Path under `ENGINE_ROOT` | What it holds |
| --- | --- |
| `secrets/db_bootstrap_password` | Password for Postgres's `agent_core_bootstrap` init user. Mounted only in Postgres, never in the engine. |
| `secrets/db_password` | Password for the non-superuser `agent_core` runtime role. Scoped to database `agent_core`. |
| `secrets/model_api_key` | Single-route mode only: the model provider's API key (`AGENT_CORE_MODEL_API_KEY`). |
| `model-routes/model-routes.json` | Multi-route mode only: the routes document (`TOKEN_AGENT_MODEL_ROUTES_FILE`). |
| `secrets/model-keys/$NAME` | Multi-route mode only: one provider key per file, named by a route's `apiKeyFile` as `/run/secrets/model-keys/$NAME`. |
| `secrets/relay_secret` | The secret the agent token relay app and the engine sign requests with. |
| `agents/registry.json` | The agents this engine runs (`TOKEN_AGENT_REGISTRY`), each with its `tokenFile`. |
| `agents/$AGENT_ID.token` | Each agent's bot token, named as `/agents/$AGENT_ID.token` in the registry, where `AGENT_ID` is that agent's id. |

Take each secret from your secret store, never from a shell history
or a chat message.

## Skills

The image holds no skills. Compose mounts `$ENGINE_ROOT/skills` read-only as
the engine's skills source (`/var/lib/agent-core/skills`); an empty folder
means the engine serves none. To serve skills from a Git repository, fill the
folder on the host with git credentials that can read your skills repository,
then restart the engine:

```bash
node ../../tools/cli/main.ts skills fetch "$ENGINE_ROOT/skills" [git source] --pin <pin.json>
```

The folder must be readable by uid `1000`. What each skill needs and how the
engine shows it are in [Operating it](../../docs/operating.md#skills).

## Agent files (optional)

Agents can keep working files for each conversation and a shared folder for
each room, with approval cards before a delete or a save to a room's folder
(ADR 0070). It
is off until you turn it on, on the engine and then for each agent:

1. Install and enable the Agent Core relay app (`0.1.5` or later) first. An
   older relay ignores approval card buttons, so a card would stay open until
   it expires.
2. Add `TOKEN_AGENT_WORKSPACE_ROOT=/var/lib/agent-core/files` to `engine.env`
   (alongside `TOKEN_AGENT_RELAY_UPDATE_URL` and `TOKEN_AGENT_RELAY_APP_ID`),
   then restart the engine. Compose already mounts the engine's own
   volume, `agent_files`, there; the image makes that folder owned by the
   engine's user with mode `0700`, which the engine requires.
3. Tick `Files` for each agent that should keep files, on the Agents page,
   or add `workspace_files` to its `tools` in the registry. Files stay off
   for every agent until then, even with the engine set up.
4. Optional limits: `TOKEN_AGENT_APPROVAL_EXPIRY_HOURS`,
   `TOKEN_AGENT_APPROVAL_PREVIEW_BYTES`, `TOKEN_AGENT_WORKSPACE_MAX_MB`,
   `TOKEN_AGENT_WORKSPACE_MAX_READ_MB`, and
   `TOKEN_AGENT_WORKSPACE_RETENTION_DAYS`
   ([Configuration](../../docs/configuration.md)).

The files stay on the `agent_files` volume across restarts; `docker compose
down -v` deletes them along with the database. Include the `agent_files`
volume in your host backups alongside Postgres (`pgdata`): shared room folders
(`_room`) are never swept automatically, and pending approval cards expect
their files to survive restarts. On Kubernetes, use a
`PersistentVolumeClaim` for this folder: an `emptyDir` loses the files on a
restart, and a card's paused answer would then find no file to change.

## Sandboxed commands (optional)

Agents whose `approvalPolicy.computer` is `"ask"` or `"allow"` can run
one-shot foreground shell commands inside locked-down Docker containers
managed by a sibling `sandbox-runner` service with no network by default
(ADR 0071;
optional scoped public HTTPS access on Docker Compose is described in
[Internet access for commands and the browser (optional)](#internet-access-for-commands-and-the-browser-optional)).
`compose.sandbox.yml` layers `sandbox-runner` onto `compose.yml` (and
`compose.multi-route.yml` when used). The runner alone mounts
`/var/run/docker.sock` and holds no engine, bot, model, database, or relay
secrets; the engine reaches the runner over a `0600` Unix domain socket in a
shared `0700` volume signed with `secrets/sandbox_secret`.

To turn sandboxed commands on:

1. Install and enable the Agent Core relay app (`0.1.5` or later) and set
   `TOKEN_AGENT_RELAY_UPDATE_URL` and `TOKEN_AGENT_RELAY_APP_ID` in
   `engine.env`.
2. Run `sandbox-prepare.sh` as root from this folder, with `ENGINE_IMAGE` and
   `ENGINE_ROOT` already in `.env`. Pass the box image by digest: a registry
   reference (`name@sha256:...`, pulled here, because `sandbox-runner` never
   pulls) or the id of a local
   build. A local build uses this folder as its context, which
   `box.Dockerfile.dockerignore` narrows to the two scripts the image bakes
   read-only (`docker build --file box.Dockerfile --tag agent-core-box:local .`,
   then `docker image inspect --format '{{.Id}}' agent-core-box:local`).

   ```sh
   sudo ./sandbox-prepare.sh --size 10G --image-dir /data/agent-core \
     --box-image "$BOX_IMAGE"
   ```

   Root acts on this folder, so the script refuses to run when the folder,
   `compose.yml`, `compose.sandbox.yml`, `.env`, `box-image.pin` or
   `egress-image.pin` is a symlink, belongs to anyone but root or the operator
   who ran `sudo`, or is group- or world-writable. Whoever runs it is root:
   never grant it through a restricted sudoers rule, since its doctor runs this
   folder's compose files as root. `ENGINE_ROOT` and `ENGINE_ROOT/secrets/`
   must be root's and writable by root alone. Paths may use
   letters, digits and `. _ - /` only, and may not pass through a symlink.
   The script stops before changing anything when the Docker socket belongs
   to group `0` (pass `--allow-root-group` to accept that), when an image
   is not pinned by digest or missing locally, when `--isolation gvisor` is
   asked for (or `.env` already has `gvisor`) and Docker has no `runsc`
   runtime, when online internet settings are missing or invalid, or when an
   existing `agent-core-egress-upstream` network has a conflicting shape. Then it:

   - creates a workspace image of the full size up front (`fallocate`, never a
     sparse file), formats it `ext4` once, and mounts it
     `loop,nosuid,nodev,noatime` at `/var/lib/agent-core/sandbox-workspace`
     (`--mount` changes the path), owned `1000:1000`, mode `0700`. The image
     must sit on a disk apart from `/` and Docker's data root, so
     `--image-dir` names a folder on another disk; the script refuses one on
     the same filesystem, and refuses when the disk lacks the size plus a
     margin (10% of it, at least 512 MiB). Every folder above the image and
     the mount must be root's and writable by root alone, the image is created
     new (never an existing file), and `/etc/fstab` may not already name the
     mount or the image. To use a volume you mounted yourself (a block volume,
     or XFS with `prjquota`), pass `--existing-mount DIR` instead. It must be
     a disk volume mounted `nosuid,nodev` for the workspace alone, under
     folders only root can write: not `/`, `/tmp`, `/home` or anything under
     it, `/var`, `/srv`, `/media` or `/run/media` (a desktop automount),
     `/var/lib/agent-core` or another system folder, not `tmpfs` or
     `overlay`, and not holding Docker's data or `ENGINE_ROOT`. The
     script sets its owner to `1000:1000` and mode `0700` only while it is
     empty. It refuses a volume that already holds files, unless its own record
     says it prepared that volume, or you pass `--reuse-volume` for one an
     earlier install left `1000:1000 0700` (it is never chowned then);
   - adds the mount to `/etc/fstab` with `nofail`, so a missing image never
     stops the host booting, and writes
     `/etc/systemd/system/docker.service.d/agent-core-sandbox-workspace.conf`
     (`RequiresMountsFor=` the mount) and reloads systemd. Docker then waits
     for the workspace after a reboot, so no container starts against the
     bare folder underneath it on `/`. The drop-in ties all of Docker to the
     workspace: if the image or its disk goes missing, Docker does not start
     for the whole host, so every other container on it stays down too. To
     recover, put the image back (or bring its disk back), then run
     `sudo systemctl reset-failed` and
     `sudo systemctl start docker`. Clearing the failed state first matters,
     because Docker's socket retries the failed mount until systemd stops
     trying. `--no-persist` skips both, for a rehearsal;
   - creates `ENGINE_ROOT/secrets/sandbox_secret` (64 random characters,
     `1000:1000`, `0600`) unless it exists;
   - creates `agent-core-pin-box-image`, a container labelled
     `agent-core.pin=box-image` that references the box image and never
     starts, so `docker image prune -a` (a nightly prune, say) keeps the image.
     `docker container prune` and `docker system prune` remove it, and the
     next image prune then deletes the box image: add
     `--filter label!=agent-core.pin` to those, or run the script again to
     recreate the pin. `docker rm agent-core-pin-box-image` undoes only the
     pin;
   - writes `SANDBOX_WORKSPACE_ROOT`, `SANDBOX_BOX_IMAGE` (the image's id),
     `DOCKER_SOCKET_GID`, `SANDBOX_RUNNER_ISOLATION`, `SANDBOX_INTERNET_MAX`
     (default `none`, unchanged on upgrade) and
     `SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION` (default `gvisor`, never
     downgraded automatically) to `.env`.
     Isolation is `gvisor` when Docker has the `runsc` runtime and
     `container` otherwise (`--isolation container` keeps `container`, and a
     host that already recorded `gvisor` refuses to downgrade automatically if
     `runsc` is missing). Under `gvisor` the doctor runs one probe box and
     reports `runtimeFingerprintOk`, and the runner refuses to start if the
     daemon has no `runsc` or a box does not show gVisor from inside;
   - runs the runner's pre-flight doctor and stops with its reason unless the
     runner is ready.

   It records what it made in `/var/lib/agent-core/sandbox-prepare.state`
   (root's, `0600`). Running it again with the same options changes nothing:
   it never formats an existing image, adds no second `/etc/fstab` line, and
   keeps the secret. Different options are refused until `--remove`.
3. Start the layered stack and check it from inside the engine:

   ```sh
   docker compose -f compose.yml -f compose.sandbox.yml up -d
   docker compose -f compose.yml -f compose.sandbox.yml exec engine agent-core status doctor
   ```

   `agent-core status doctor` asks the runner the same signed question the
   engine's self-check asks: `OK` when it is ready, `BLOCKED` with the
   runner's fixed reason when it is not, `ERROR` when it does not answer or
   its answer is not signed with the shared secret.

To rotate the secret, run `sudo ./sandbox-prepare.sh --rotate-secret`, then
recreate both services:
`docker compose -f compose.yml -f compose.sandbox.yml up -d --force-recreate sandbox-runner engine`.
`sudo ./sandbox-prepare.sh --doctor` runs the pre-flight doctor alone.
On Docker it reports the configured internet limit and checks the proxy
settings. With the default limit of `none`, `egress: false` is expected.
When you enable internet access (`SANDBOX_INTERNET_MAX` set to `allow-list` or
`full`), the check also requires `ENGINE_IMAGE` to report that ceiling with
`egress: true` (catching an older offline release before enabling), the local
proxy image, a suitable upstream bridge and a temporary network without a
gateway. A failed internet check returns a nonzero status. Offline commands can
still run. This check does not visit a website.

To take the workspace off this host, stop the stack, then run
`sudo ./sandbox-prepare.sh --remove`. It acts only on what the state file
records, and checks the image is the one it made before it touches anything.
It removes the `docker.service` drop-in first, because with it in place an
unmount stops Docker for the whole host. Then it unmounts the workspace image
and removes the `/etc/fstab` line it added and the image pins
(`agent-core-pin-box-image` and, if present, `agent-core-pin-egress-image`).
It leaves `agent-core-egress-upstream` untouched because that bridge is shared
host infrastructure. Before each edit of
`/etc/fstab`, the script copies it to `/etc/fstab.agent-core-backup`, so that
file holds the version from just before its latest edit: after `--remove`,
the one that still has the workspace line. It keeps the image
file, and with it every agent file; `--remove --delete-image` deletes it, also
on a later run. A volume you passed with `--existing-mount` stays mounted and
in `/etc/fstab`, and the script refuses `--delete-image` for it. Remove
`-f compose.sandbox.yml` from your commands afterwards.

4. Enable commands per agent in `TOKEN_AGENT_REGISTRY` by setting
   `agent.approvalPolicy.computer` (`"ask"` or `"allow"`) and optional
   `computerRoomIds`, then reload with
   `docker compose -f compose.yml -f compose.sandbox.yml kill -s HUP engine`.

7. Optionally, turn on the offline browser, which posts screenshots of an
   agent's HTML or SVG files
   ([Offline browser (opt-in)](../../docs/operating.md#offline-browser-opt-in)):
   build `browser.Dockerfile` from the repository root, set its digest as
   `SANDBOX_BROWSER_IMAGE` in `.env` (`compose.sandbox.yml` passes it to the
   runner as `SANDBOX_RUNNER_BROWSER_IMAGE`; empty leaves the browser off), and
   set `agent.approvalPolicy.browser` to `"ask"` or `"allow"` for each
   agent that should have it. Both post screenshots with no card; `"ask"`
   only means that later page actions, such as clicking or typing, wait for
   approval. A page is untrusted code running in a box, the same exposure as
   `computer: "allow"`. Rebuild the image for Chromium's
   security fixes; the runner's `--doctor` flags it with
   `browserImageOld: true` after 30 days.

   ```sh
   docker build --file deploy/engine/browser.Dockerfile --tag agent-core-browser:local .
   docker image inspect --format '{{.Id}}' agent-core-browser:local
   ```

   After changing the image or its dependencies, run
   `node deploy/engine/browser-session/drive.test.mjs agent-core-browser:local`
   on a disposable Docker test host with runsc and the repository dependencies installed.

### Internet access for commands and the browser (optional)

Internet access stays `none` by default, including on upgrades from an offline
install, so offline hosts need no egress image, resolver, deny list or upstream
bridge (ADR 0081).

To enable internet access up to `allow-list` (approved public HTTPS sites per
agent) or `full` (any public HTTPS site, with per-command approval by default):

1. Build the proxy locally from the repository root with Node 22 and an
   authenticated GitHub CLI.
   The first command verifies the Smokescreen image against its source commit
   in `stripe/smokescreen`. The build runs only if verification succeeds.

   ```sh
   node tools/images/verify-egress-pin.ts deploy/engine/egress.Dockerfile &&
   docker build --file deploy/engine/egress.Dockerfile --tag agent-core-egress:local . &&
   docker image inspect --format '{{.Id}}' agent-core-egress:local
   ```

2. Set `EGRESS_IMAGE` to the image ID printed above, including `sha256:`.
   From the deployment directory, run the installer with the command below.
   Replace the example address with your host's public IPv4 address and
   choose `allow-list` or `full`. Keep the doctor check enabled so you
   find out before restarting if your engine image only works offline.

   ```sh
   sudo ./sandbox-prepare.sh \
     --internet-max allow-list \
     --egress-image "$EGRESS_IMAGE" \
     --egress-resolvers 9.9.9.9:53 \
     --egress-deny-cidrs "<host-public-ip>/32"
   ```

   - `--egress-resolvers` (`SANDBOX_RUNNER_EGRESS_RESOLVERS`) accepts 1 to 3
     public IPv4 `address:53` entries and refuses private, loopback,
     link-local, carrier-grade NAT, documentation and reserved addresses. The
     chosen resolver receives every host name a box visits in plain DNS, so
     pick a resolver whose data policy you accept.
   - `--egress-deny-cidrs` (`SANDBOX_RUNNER_EGRESS_DENY_CIDRS`) lists IPv4
     CIDRs for public addresses that belong to this host or allowlist traffic
     from its public IP (such as your Rocket.Chat server, database or admin
     panel), because box traffic leaves from the host's public address; pass
     `--egress-deny-cidrs none` only when none apply.
   - To bound which sites admins may list under `allow-list`, set
     `TOKEN_AGENT_SANDBOX_HOST_CEILING_FILE=/agents/approved-sites.txt` in
     `engine.env` and place the site list at
     `ENGINE_ROOT/agents/approved-sites.txt`.
   - `SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION` stays `gvisor` unless you pass
     `--browser-online-isolation container` explicitly on a host without
     `runsc`.
   - `sandbox-prepare.sh` creates or validates the shared IPv4-only bridge
     `agent-core-egress-upstream` (ICC off, NAT), pins the egress image as
     `agent-core-pin-egress-image`, writes the settings to `.env`, and verifies
     that `ENGINE_IMAGE`'s `--doctor` reports that ceiling and `egress: true`.
     If an older offline `ENGINE_IMAGE` does not support the requested ceiling,
     `sandbox-prepare.sh` restores `SANDBOX_INTERNET_MAX=none` and exits
     nonzero.

3. Recreate both services so they read the new settings. Run the doctor
   and check for `egress available` and the chosen ceiling.

   ```sh
   docker compose -f compose.yml -f compose.sandbox.yml up -d --force-recreate sandbox-runner engine
   docker compose -f compose.yml -f compose.sandbox.yml exec engine agent-core status doctor
   ```

### Return to offline operation

If you are staying on this release, you can keep each agent's settings.
They take effect again if you raise the host ceiling.

Before downgrading to an older offline release, remove every saved grant
while the current engine can still read the registry.

- For admin agents, set **Internet** to **Off**.
- For file agents, set `approvalPolicy.internet` to `none` and remove
  `approvalPolicy.allowList`.
- In every `freeSeats` entry, remove both `internet` and `allowList`. An
  older engine rejects these fields even when `internet` is `"none"`.

1. While the current release is still installed, set the host ceiling to
   `none` and recreate both services. A restart alone keeps the old settings.
   The runner removes leftover proxies and networks at startup.

   ```sh
   sudo ./sandbox-prepare.sh --internet-max none
   docker compose -f compose.yml -f compose.sandbox.yml up -d --force-recreate sandbox-runner engine
   docker compose -f compose.yml -f compose.sandbox.yml exec engine agent-core status doctor
   ```

   Check for `egress disabled` and `internet ceiling none`. To continue
   offline on this release, stop here.

2. Before removing the stack or downgrading, check for runtime objects.
   `docker compose down` does not remove objects the runner created. If
   anything remains under your `SANDBOX_RUNNER_OWNER` (default
   `agent-core-engine`), clean it up by label:

   ```sh
   OWNER="${SANDBOX_RUNNER_OWNER:-agent-core-engine}"
   docker ps -aq --filter "label=agent-core.sandbox.egress-owner=$OWNER" | xargs -r docker rm -f
   docker network ls -q --filter "label=agent-core.sandbox.egress-owner=$OWNER" | xargs -r docker network rm
   ```

See [Sandboxed commands (opt-in)](../../docs/operating.md#sandboxed-commands-opt-in),
[Sandboxed commands](../../docs/security.md#sandboxed-commands-opt-in), and
[Sandbox runner settings](../../docs/configuration.md#sandbox-runner-settings-sandbox_runner_)
for all `TOKEN_AGENT_SANDBOX_*`, `TOKEN_AGENT_COMMAND_*`,
`TOKEN_AGENT_WORKSPACE_MAX_INODES`, and `SANDBOX_RUNNER_*` knobs.

## Prometheus metrics (optional)

Prometheus scraping is off by default: `TOKEN_AGENT_METRICS_PORT` is unset and
`compose.yml` publishes only `8090` (`TOKEN_AGENT_PORT`, which always returns
`404` on `/metrics`). Inside the engine container, the default
`TOKEN_AGENT_METRICS_HOST=127.0.0.1` binds only the container's own loopback
interface, which is unreachable from the Docker host.

To scrape `GET /metrics` from the host on Compose:

1. Set `TOKEN_AGENT_METRICS_PORT` (for example `9090`, distinct from
   `TOKEN_AGENT_PORT=8090`) and `TOKEN_AGENT_METRICS_HOST=0.0.0.0` in
   `engine.env`.
2. Add a Compose override file that publishes that port on host loopback only
   (`127.0.0.1:9090:9090`, following the same pattern as `TOKEN_AGENT_HOST` in
   `compose.yml`), and pass `-f` with that override on `docker compose`
   commands so `/metrics` never binds on a public interface.

See [Prometheus metrics (opt-in)](../../docs/operating.md#prometheus-metrics-opt-in)
and [Ports, paths and neighbours](../../docs/configuration.md#ports-paths-and-neighbours)
for the exported series and isolation rules.

Without Kubernetes or Prometheus Operator, Compose operators can alert on
broken agents and spend headroom with zero new outbound engine writes:

- **Local Prometheus, Grafana Alloy, or VictoriaMetrics agent:** scrape
  `http://127.0.0.1:9090/metrics` (when running Prometheus on the same host,
  choose a metrics port other than Prometheus's own default `9090`). Set alerts
  for your own budget and availability thresholds.
- **Host cron or systemd check:** poll `http://127.0.0.1:8090/healthz` (HTTP
  `200`, `ok: true`, per-agent `listening`, `tokenState`, and `withheld`) and
  `http://127.0.0.1:9090/metrics` (`agent_core_spend_today_nano_usd +
  agent_core_spend_reserved_nano_usd` against `agent_core_spend_limit_nano_usd`,
  plus `agent_core_key_remaining_nano_usd / agent_core_key_limit_nano_usd`).
- **Structured stdout JSON logs:** log collectors already see fixed-field
  events for broken agents (`token-agent-needs-token`, `token-agent-stopped`,
  `token-agent-model-route-unavailable`, `token-agent-key-paused`,
  `token-agent-role-lookup-failed`, `token-claim-refused`, and
  `connector-tool-withheld`). Raw dollar spend figures stay out of stdout logs
  (ADR 0074).

These host-side checks are operator setup; a workspace administrator cannot
configure them from Rocket.Chat.

## Start, check and stop

Persist the required Compose variables in a `.env` file beside `compose.yml`
(or export them in the same shell) so `up`, `exec`, `kill` and `down` all
resolve the same values:

```sh
# Use the image built above, or set ENGINE_IMAGE_PINNED to your registry digest.
: "${ENGINE_IMAGE_PINNED:?Build or select an engine image first}"
TEAM_FOLDER="default-seat"
cat > .env <<EOF
ENGINE_IMAGE=$ENGINE_IMAGE_PINNED
ENGINE_ROOT=/srv/agent-core
AGENT_CORE_TEAM=$TEAM_FOLDER
TOKEN_AGENT_RC_URL=https://chat.example.com
EOF
# Replace the example model with one your provider key can use.
cat > engine.env <<EOF
AGENT_CORE_MODEL_PROVIDER=openrouter
AGENT_CORE_MODEL=your-model-id
EOF
# Or, with an Anthropic key in secrets/model_api_key, a native Anthropic route
# instead, read from the file so the key never enters the engine's environment
# (the class, cap and data policy are yours; docs/configuration.md#anthropic):
#   AGENT_CORE_MODEL_API_KEY_FILE=/run/secrets/model_api_key
#   AGENT_CORE_MODEL_PROVIDER=anthropic
#   AGENT_CORE_MODEL=claude-haiku-5-5
#   AGENT_CORE_MODEL_DATA_POLICY=provider-attested
#   AGENT_CORE_MODEL_ROUTE_CLASS=priced
#   AGENT_CORE_USAGE_CURRENCY=USD
#   AGENT_CORE_MODEL_INPUT_PRICE_PER_MILLION=<from Anthropic's pricing page>
#   AGENT_CORE_MODEL_CACHED_INPUT_PRICE_PER_MILLION=<its cache-read price>
#   AGENT_CORE_MODEL_OUTPUT_PRICE_PER_MILLION=<its output price>
#   AGENT_CORE_MODEL_DAILY_CAP_USD=<your daily cap>
docker compose -f compose.yml up -d
curl -fsS http://127.0.0.1:8090/healthz
docker compose -f compose.yml exec engine agent-core status
```

Leave the stack running while you check the relay. To stop it later, run
`docker compose -f compose.yml down`.

`AGENT_CORE_TEAM` names a folder in `teams/` whose tools, skills and voice
the agents run with. The model is not in that folder. With one route (the
default, a key in `secrets/model_api_key`), `engine.env` must set
`AGENT_CORE_MODEL_PROVIDER` and `AGENT_CORE_MODEL` to the provider and model
that key belongs to. Without them the engine prints
`model-provider-required: set AGENT_CORE_MODEL_PROVIDER and AGENT_CORE_MODEL in engine.env ...`
and restarts, so `docker compose ps` shows it `restarting` and `/healthz`
does not connect. With a routes document (`compose.multi-route.yml`), each
route names its own provider and model. `ENGINE_PORT` (default `8090`) sets the host port;
`compose.yml` always binds strictly to `127.0.0.1`, never to a wider
interface. Docker Engine 28 or newer is recommended: on older Docker releases, containers or hosts on the same network segment could reach ports published on 127.0.0.1 unless host firewall rules block them. Every other setting, such as the model's address, the Agents page
(`TOKEN_AGENT_PAGE_URL`) or connectors, also goes in `engine.env`, which is
optional only with a routes document. [The configuration
guide](../../docs/configuration.md) lists the `AGENT_CORE_*` settings, and
the comment at the top of `service/token-agent/main.ts` lists the
`TOKEN_AGENT_*` ones. To reload a changed registry without a restart, run
`docker compose -f compose.yml kill -s HUP engine`. `down` keeps the
database volume; `down -v` deletes every agent's memory and spend record.

### Pre-swap release self-check

Before replacing the running `engine` container with a candidate digest, run
the read-only self-check against the candidate image while the live container
continues serving. Because `compose.yml` sets `entrypoint: [sh, -euc]`, pass
`--entrypoint sh` explicitly (omitting it executes `sh -euc sh -euc '...'`
and exits `0` without running `self-check.ts`). Include
`-f compose.multi-route.yml` and/or `-f compose.sandbox.yml` when those
overlays are active on the host so route documents, model keys, and the
sandbox socket are mounted identically to production:

```sh
# Include -f compose.multi-route.yml and/or -f compose.sandbox.yml when active on this host.
ENGINE_IMAGE="$CANDIDATE_IMAGE_PINNED" \
  docker compose -f compose.yml run --rm --no-deps -T --entrypoint sh \
  engine -euc '
    single_route=true
    if [ -n "$(printf "%s%s%s" "${TOKEN_AGENT_MODEL_ROUTES_FILE:-}" "${TOKEN_AGENT_MODEL_ROUTES:-}" "${AGENT_CORE_MODEL_API_KEY_FILE:-}" | tr -d "[:space:]")" ]; then
      single_route=false
    fi
    check_secret() {
      [ -f "$1" ] && [ ! -L "$1" ] || { echo "secret file missing or symlink" >&2; exit 1; }
      m=$(stat -c %a "$1")
      case "$m" in 400|600) ;; *) echo "secret file must be mode 0400 or 0600" >&2; exit 1 ;; esac
    }
    check_secret /run/secrets/db_password
    check_secret /run/secrets/relay_secret
    if $single_route || [ -e /run/secrets/model_api_key ] || [ -L /run/secrets/model_api_key ]; then
      check_secret /run/secrets/model_api_key
    fi
    AGENT_CORE_DATABASE_PASSWORD=$(cat /run/secrets/db_password)
    AGENT_CORE_ROCKETCHAT_APP_SECRET=$(cat /run/secrets/relay_secret)
    export AGENT_CORE_DATABASE_PASSWORD AGENT_CORE_ROCKETCHAT_APP_SECRET
    if $single_route; then
      AGENT_CORE_MODEL_API_KEY=$(cat /run/secrets/model_api_key)
      export AGENT_CORE_MODEL_API_KEY
    fi
    exec node service/token-agent/self-check.ts --mode=compose
  '
```

The self-check reports a missing provider or model instead of stopping at a
shell line: its `config` check fails with `errorCode` `model-provider-required`
and `settings` naming what to add to `engine.env`. A route whose address is
another known provider's own address (`model-url-provider-mismatch`), or whose
provider or model id is shaped like a key (`model-route-key-shaped`), also
fails the `config` check, for one route and for a routes document. A provider
or model id that holds one of the model keys the self-check read, or the
engine's GitHub, Jira or web-search credential, fails the
`registry-and-routes` check with `errorCode` `model-route-key-shaped`. Fix
those before the swap.

Because `--no-deps` publishes no ports and `self-check.ts` takes no ownership
lock and opens no listeners, the live `engine` container stays untouched.
Pre-swap self-check commands are host-operator tasks and are not configured or
triggered from the Rocket.Chat UI.

## Back up and restore the database

Back up as root with
[`tools/deploy/pg-backup.ts`](../../tools/deploy/pg-backup.ts), and pass
the stack's own `ENGINE_ROOT/secrets/db_password` as `--password-file`.
Read it where it is: do not copy it, `chown` it or `chmod` it.
[`tools/deploy/pg-restore.ts`](../../tools/deploy/pg-restore.ts) restores a
backup the same way
(ADR 0077).

### Check the folder owners once

Root reads that file in place only when nobody but root and the engine's
user (`1000`) could have read it or swapped it. So `ENGINE_ROOT`,
`ENGINE_ROOT/secrets/` and every folder above them must belong to root or
`1000`, with no write bit for group or others, and the file itself must be
`1000:1000` with mode `0600` or `0400`. Set `ENGINE_ROOT` to the value in
your `.env`, then check:

```sh
ENGINE_ROOT=/srv/agent-core
p=$(sudo realpath "$ENGINE_ROOT/secrets/db_password")
while :; do sudo stat -c '%u:%g %a %n' "$p"; [ "$p" = / ] && break; p=$(dirname "$p"); done
```

The path to the file must contain no symlinks: if `sudo realpath` prints
anything other than `$ENGINE_ROOT/secrets/db_password`, the tool refuses.
Set `ENGINE_ROOT` (in `.env` too) to the real path it printed, without
`/secrets/db_password`. The first line is the file and
must read `1000:1000 600` or `1000:1000 400`. Every folder line after it
must start with `0:` or `1000:`, and the last two digits of the mode must
each be `0`, `1`, `4` or `5`, as in `0:0 700`, `0:0 755` or
`1000:1000 700`. A root-owned sticky folder such as `/tmp` (`0:0 1777`)
also passes. Otherwise the tool refuses with `exitClass: "unsafe-path"`.

If a line fails, change only `ENGINE_ROOT` or `ENGINE_ROOT/secrets/`, for
example `sudo chown root:root "$ENGINE_ROOT/secrets"` or
`sudo chmod go-w "$ENGINE_ROOT"`. The engine is not affected: Docker mounts
each secret file into the container on its own. If a folder above
`ENGINE_ROOT` fails, such as your home folder, do not change it. Move
`ENGINE_ROOT` to a root-owned place such as `/srv/agent-core` instead.

### Run a backup

Run every command below from the root of an agent-core checkout of the
release you run, with its `node_modules` installed. Set the variables
first. `STACK_DIR` is the folder that holds this stack's `compose.yml` and
`.env`, `NODE22` is the absolute path of a Node `22.19` or later `22.x` binary
(because `sudo` does not keep your `PATH`), and `ENGINE_RELEASE` reads the
exact running engine version from that release checkout's `version.txt` so
`pg-backup.ts` records it in the backup manifest (`manifest.json`); never pass
a moving tag or an outdated version literal. Postgres publishes no host port,
so the commands look up its address on the `internal` network. The backup root
is a root-owned `0700` folder.

```sh
ENGINE_ROOT=/srv/agent-core
STACK_DIR=/srv/agent-core-stack
NODE22=$(command -v node)   # check: "$NODE22" --version prints v22.19 or later, below v23
ENGINE_RELEASE=$(tr -d '[:space:]' < version.txt)
sudo install -d -m 0700 -o root -g root /srv/agent-core-backups
PG_ADDR=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' \
  "$(docker compose -f "$STACK_DIR/compose.yml" ps -q postgres)")
sudo "$NODE22" tools/deploy/pg-backup.ts --transport=direct \
  --backup-root=/srv/agent-core-backups --target=my-host --engine-release="$ENGINE_RELEASE" \
  --host="$PG_ADDR" --port=5432 --database=agent_core --user=agent_core \
  --password-file="$ENGINE_ROOT/secrets/db_password"
```

The last line it prints is a JSON receipt with `"result":"ok"` and the
`backupId`.

### Restore a backup

On Docker Compose, a restore that worked still ends with
`exitClass: "self-check-failed"` today. The tool's last step runs the
post-restore self-check on the host with only the database settings. The
host has none of the engine's settings, skills or secret mounts, so that
check cannot pass there. The restore has already committed by then, and
its final line carries the counts `verify-db` produced (`tableCount` and
the carried-forward rows). The check that proves the restore is the one
below, run inside the engine image. A Compose route for the tool's own
check is not built yet.

1. Stop the engine: `docker compose -f "$STACK_DIR/compose.yml" stop engine`.
2. From the same checkout and with the same variables, run:

   ```sh
   sudo "$NODE22" tools/deploy/pg-restore.ts --transport=direct \
     --backup-root=/srv/agent-core-backups --backup-id=<backupId> --target=my-host \
     --host="$PG_ADDR" --port=5432 --database=agent_core --user=agent_core \
     --password-file="$ENGINE_ROOT/secrets/db_password"
   ```

   Note the `operationId` in its last line.
3. With the engine still stopped, run the post-restore self-check in the
   engine image. Use the [pre-swap self-check](#pre-swap-release-self-check)
   block from `$STACK_DIR` with two changes: leave out the
   `ENGINE_IMAGE="$CANDIDATE_IMAGE_PINNED"` line so it uses the running
   image, and end it with
   `exec node service/token-agent/self-check.ts --mode=post-restore`. Do not
   add `--expect-restore-fence`: the restore's fence lasts only while
   `pg-restore.ts` runs, so that flag fails with `restore-fence-missing`
   once the tool has exited. Without it, `post-restore` mode fails if any
   other writer holds the schema's lock. Exit `0` with `"ok":true` is the
   pass.
4. If step 3 failed, leave the engine stopped and roll back as described
   below. If it passed, start the engine with
   `docker compose -f "$STACK_DIR/compose.yml" start engine`. With the sandbox
   enabled, use the following command instead. It recreates both services
   with the restored settings and resets the runner's in-memory policy
   epochs to match the database.

   ```sh
   docker compose -f "$STACK_DIR/compose.yml" -f "$STACK_DIR/compose.sandbox.yml" up -d --force-recreate sandbox-runner engine
   ```

The tool's own failed self-check leaves a record in the backup root, so the
next restore into it needs `--acknowledge-failed=<operationId>`. Pass it
only for an operation whose step 3 check passed, or to roll back that
operation. To roll back, restore the backup the tool took just before it
restored, named by `safetyBackupId` in the same final line:

```sh
sudo "$NODE22" tools/deploy/pg-restore.ts --transport=direct \
  --backup-root=/srv/agent-core-backups --from-safety \
  --backup-id=<safetyBackupId> --acknowledge-failed=<operationId> --target=my-host \
  --host="$PG_ADDR" --port=5432 --database=agent_core --user=agent_core \
  --password-file="$ENGINE_ROOT/secrets/db_password"
```

That rollback is a restore too: it ends `self-check-failed` with a new
`operationId`. Run step 3 again, and start the engine only once it passes.

## Multi-route mode

`compose.yml` alone runs one model route keyed from `secrets/model_api_key`.
To serve several routes from a routes document, add `compose.multi-route.yml`
to every command:

```sh
docker compose -f compose.yml -f compose.multi-route.yml up -d
docker compose -f compose.yml -f compose.multi-route.yml kill -s HUP engine
curl -fsS "http://127.0.0.1:${ENGINE_PORT:-8090}/healthz"
```

The health check uses the host port, `8090` unless `ENGINE_PORT` sets
another. The override sets
`TOKEN_AGENT_MODEL_ROUTES_FILE=/var/lib/agent-core/model-routes/model-routes.json`,
mounts `ENGINE_ROOT/model-routes/` and `ENGINE_ROOT/secrets/model-keys/`
read-only, and stops mounting `model_api_key`, so that file is not needed.
It needs Docker Compose 2.24.4 or newer. Remove every single-route
`AGENT_CORE_MODEL*` setting from `engine.env` (except
`AGENT_CORE_MODEL_RETRY_WAITS_SECONDS`), because the engine refuses to
start with any of them beside a routes document. Each route's `apiKeyFile` names
`/run/secrets/model-keys/$NAME`; keep `secrets/model-keys/` at mode `0700`
and each key file at `0600` or `0400`, all owned by `1000:1000`. An
Anthropic route, for example, reads `secrets/model-keys/anthropic_api_key`
([example route](../../docs/configuration.md#anthropic)).

The routes folder is mounted, not the file, so a replaced document reaches
the running container. Write the new document beside the old one, then move
it into place and reload:

```sh
cp model-routes.json "$ENGINE_ROOT/model-routes/.model-routes.json.new"
mv "$ENGINE_ROOT/model-routes/.model-routes.json.new" "$ENGINE_ROOT/model-routes/model-routes.json"
docker compose -f compose.yml -f compose.multi-route.yml kill -s HUP engine
```

[Add a second provider](../../docs/operating.md#add-a-second-provider-and-move-one-agent-to-it)
walks through the first switch from one route, and [the configuration
guide](../../docs/configuration.md#multi-route-catalogue-token_agent_model_routes_file-and-token_agent_model_routes)
describes the routes document.

## Interrupted first start

If first-time Postgres initialization is interrupted after `PG_VERSION` is
created, the TCP login healthcheck keeps `postgres` unhealthy so `engine`
never starts against an incomplete volume. On an unused fresh volume, run
`docker compose -f compose.yml down -v` and `up -d` again to re-run
initialization cleanly. The temporary password copy lives on an in-memory
`tmpfs` (`/run/agent-core-init`), so an interrupted start leaves no copy on
disk.
