#!/usr/bin/env bash
# Prepares a Docker host for commands in a box (ADR 0071) and optional internet access (ADR 0081): a size-bounded
# workspace filesystem, the runner's secret, the Docker socket's group, digest-pinned image ids, isolation levels, and
# SANDBOX_INTERNET_MAX (default none), written to .env beside compose.yml. Run it as root from deploy/engine (the folder
# with compose.yml and .env). A second run with the same options changes nothing.
#   sudo ./sandbox-prepare.sh [--size 10G] [--mount DIR] [--image-dir DIR] [--box-image REF] [--isolation auto]
#     [--internet-max none|allow-list|full] [--egress-image REF] [--egress-resolvers LIST] [--egress-deny-cidrs LIST]
#     [--browser-online-isolation gvisor|container]
#   sudo ./sandbox-prepare.sh --existing-mount DIR ...      use an empty, dedicated volume you mounted yourself instead
#   sudo ./sandbox-prepare.sh --rotate-secret | --doctor | --remove [--delete-image]
# Options: --no-persist (no /etc/fstab line or docker.service drop-in, for a rehearsal), --allow-root-group (accept a
# Docker socket owned by group 0), --no-doctor (skip the runner's pre-flight doctor), --env-file NAME (default .env),
# --reuse-volume (accept a non-empty --existing-mount volume that is already 1000:1000 0700, from an earlier install).
# Offline use (SANDBOX_INTERNET_MAX=none, the default) needs no egress image, resolvers, deny list or upstream bridge.
# Above none (--internet-max allow-list or full) requires --egress-image (by digest), --egress-resolvers (1 to 3 public
# IPv4 address:53 entries) and --egress-deny-cidrs (IPv4 CIDRs or literal none), or their saved values in .env.
# Existing gvisor isolation never downgrades automatically; SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION stays gvisor unless
# --browser-online-isolation container is explicitly passed.
# Its caller is root: never grant it through a restricted sudoers rule, since this folder's compose files run as root.
# What it made is recorded in /var/lib/agent-core/sandbox-prepare.state; --remove undoes only what that record names.
set -euo pipefail
umask 022

size=10G mount=/var/lib/agent-core/sandbox-workspace image_dir="" existing="" box="" egress="" isolation=auto
internet_max="" net_max="" egress_resolvers="" egress_deny_cidrs="" browser_online_isolation="" env_file=.env
persist=1 allow_root_group=0 run_doctor=1 action=prepare delete_image=0 reuse_volume=0
dropin=/etc/systemd/system/docker.service.d/agent-core-sandbox-workspace.conf
state=/var/lib/agent-core/sandbox-prepare.state
pin=agent-core-pin-box-image egress_pin=agent-core-pin-egress-image
upstream_network=agent-core-egress-upstream
die() { echo "sandbox-prepare: $*" >&2; exit 1; }
say() { echo "sandbox-prepare: $*"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --size) size="${2:?}"; shift ;;
    --mount) mount="${2:?}"; shift ;;
    --image-dir) image_dir="${2:?}"; shift ;;
    --existing-mount) existing="${2:?}"; shift ;;
    --box-image) box="${2:?}"; shift ;;
    --egress-image) egress="${2:?}"; shift ;;
    --egress-resolvers) egress_resolvers="${2:?}"; shift ;;
    --egress-deny-cidrs) egress_deny_cidrs="${2:?}"; shift ;;
    --isolation) isolation="${2:?}"; shift ;;
    --internet-max) internet_max="${2:?}"; shift ;;
    --browser-online-isolation) browser_online_isolation="${2:?}"; shift ;;
    --env-file) env_file="${2:?}"; shift ;;
    --no-persist) persist=0 ;;
    --allow-root-group) allow_root_group=1 ;;
    --no-doctor) run_doctor=0 ;;
    --reuse-volume) reuse_volume=1 ;;
    --rotate-secret) action=rotate ;;
    --doctor) action=doctor ;;
    --remove) action=remove ;;
    --delete-image) delete_image=1 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
  shift
done
[ "$(id -u)" = 0 ] || die "run as root"
if [ ! -f compose.yml ] || [ ! -f compose.sandbox.yml ]; then die "run from deploy/engine, beside compose.yml and compose.sandbox.yml"; fi
[ "$delete_image" = 0 ] || [ "$action" = remove ] || die "--delete-image goes with --remove"
{ [[ "$env_file" =~ ^[A-Za-z0-9._][A-Za-z0-9._-]*$ ]] && [ "$env_file" != . ] && [ "$env_file" != .. ]; } || die "--env-file names a file in this folder"

# Root acts on what this folder says, so only root or the operator who ran sudo may own it, .env or image pin files,
# and nobody else may write them. None of them may be a symlink: root would read or write wherever it points.
caller="${SUDO_UID:-0}"
writable_by_others() { (( (8#$(stat -c %a -- "$1") & 8#022) != 0 )); }
trusted() {
  [ ! -L "$1" ] || die "$1 is a symlink; refusing"
  local owner; owner="$(stat -c %u -- "$1")"
  { [ "$owner" = 0 ] || [ "$owner" = "$caller" ]; } || die "$1 belongs to uid $owner; only root or the operator who ran sudo may own it"
  ! writable_by_others "$1" || die "$1 is group- or world-writable; refusing"
}
trusted .
for file in compose.yml compose.sandbox.yml "$env_file" box-image.pin egress-image.pin; do
  if [ -e "$file" ] || [ -L "$file" ]; then trusted "$file"; fi
done

# A path this script mounts, formats or writes into /etc/fstab or a systemd unit: absolute, letters, digits and . _ - /
# only (fstab splits on whitespace and commas, systemd expands %), and through no symlink at all.
safe_path() {
  [[ "$2" =~ ^(/[A-Za-z0-9._-]+)+$ ]] || die "$1 $2: use an absolute path of letters, digits and . _ - / only"
  [[ "$2/" != */./* && "$2/" != */../* ]] || die "$1 $2: no . or .. parts"
  [ "$(realpath -m -- "$2")" = "$2" ] || die "$1 $2 passes through a symlink; give the real path"
}
# Every existing folder from / down to $1 is root's and writable by root alone, so nobody else can swap in a symlink.
root_chain() {
  local d="" part
  local IFS=/
  for part in ${1#/}; do
    d="$d/$part"
    [ -e "$d" ] || [ -L "$d" ] || return 0
    if [ -L "$d" ] || [ ! -d "$d" ]; then die "$d is not a plain folder"; fi
    [ "$(stat -c %u -- "$d")" = 0 ] || die "$d is not owned by root"
    ! writable_by_others "$d" || die "$d is group- or world-writable"
  done
}
safe_path --mount "$mount"
[ -z "$image_dir" ] || safe_path --image-dir "$image_dir"
[ -z "$existing" ] || safe_path --existing-mount "$existing"
[ -e "$env_file" ] || [ -n "${ENGINE_ROOT:-}" ] || die "$env_file is missing"

env_get() { [ ! -e "$env_file" ] || sed -n "s/^$1=//p" "$env_file" | tail -n 1 | sed "s/^[\"']//; s/[\"']\$//"; }
env_set() { # KEY VALUE: replaces the key's line, or appends it, through a file renamed into place.
  local tmp; tmp="$(mktemp "$env_file.XXXXXX")"
  awk -v k="$1=" 'index($0, k) != 1' "$env_file" > "$tmp" # awk ends every line, a last one without a newline included
  printf '%s=%s\n' "$1" "$2" >> "$tmp"
  chown --reference="$env_file" "$tmp"; chmod --reference="$env_file" "$tmp"; mv -fT "$tmp" "$env_file"
}
source_of() { # The filesystem source holding a path, without a btrfs subvolume suffix.
  { findmnt -no SOURCE -T "$1" 2>/dev/null || df --output=source "$1" | tail -n 1; } | sed 's/\[.*\]$//'
}
compose() { docker compose --env-file "$env_file" -f compose.yml -f compose.sandbox.yml "$@"; }
docker_root() { docker info --format '{{.DockerRootDir}}'; }
uuid_of() { blkid -o value -s UUID "$1" 2>/dev/null || true; }

engine_root="${ENGINE_ROOT:-$(env_get ENGINE_ROOT)}"
safe_path ENGINE_ROOT "$engine_root"
[ -d "$engine_root" ] || die "ENGINE_ROOT $engine_root is not a folder"
secret="$engine_root/secrets/sandbox_secret"
img="${image_dir:-$engine_root}/sandbox-workspace.ext4"

# The record of what this script made. Only root writes it, so --remove never acts on a path from .env.
S_MODE="" S_MOUNT="" S_IMAGE="" S_UUID="" S_FSTAB=0 S_DROPIN=0
if [ -e "$state" ] || [ -L "$state" ]; then
  root_chain "$(dirname "$state")"
  if [ -L "$state" ] || [ ! -f "$state" ] || [ "$(stat -c '%u %a' -- "$state")" != "0 600" ]; then
    die "$state is not a root-owned 0600 file; refusing"
  fi
  while IFS='=' read -r key value; do
    case "$key" in MODE) S_MODE="$value" ;; MOUNT) S_MOUNT="$value" ;; IMAGE) S_IMAGE="$value" ;; UUID) S_UUID="$value" ;;
      FSTAB) S_FSTAB="$value" ;; DROPIN) S_DROPIN="$value" ;; esac
  done < "$state"
fi
save_state() {
  root_chain "$(dirname "$state")"; install -d -m 0755 "$(dirname "$state")"
  local tmp; tmp="$(umask 077; mktemp "$state.XXXXXX")"
  printf 'MODE=%s\nMOUNT=%s\nIMAGE=%s\nUUID=%s\nFSTAB=%s\nDROPIN=%s\n' "$S_MODE" "$S_MOUNT" "$S_IMAGE" "$S_UUID" "$S_FSTAB" "$S_DROPIN" > "$tmp"
  mv -fT "$tmp" "$state"
}

# /etc/fstab entries as "source target", comments and blank lines left out.
fstab_entries() { awk '$0 !~ /^[[:space:]]*(#|$)/ { print $1, $2 }' /etc/fstab; }
fstab_ours() { [ "$S_FSTAB" = 1 ] && [ "$1" = "$S_IMAGE" ] && [ "$2" = "$S_MOUNT" ]; }
fstab_rewrite() { # AWK-FILTER [LINE]: the file through the filter, plus LINE, written beside it and renamed into place.
  [ ! -L /etc/fstab ] || die "/etc/fstab is a symlink; refusing to edit it"
  local tmp; tmp="$(mktemp /etc/.fstab.XXXXXX)"
  awk -v s="$img" -v t="$mount" "$1" /etc/fstab > "$tmp" # awk ends every line, a last one without a newline included
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" >> "$tmp"; fi
  chown --reference=/etc/fstab "$tmp"; chmod --reference=/etc/fstab "$tmp"
  cp -p /etc/fstab /etc/fstab.agent-core-backup
  mv -fT "$tmp" /etc/fstab
}

# Only root may write ENGINE_ROOT and secrets/: anyone else could swap secrets/ for a symlink and have root create and
# chown the secret wherever it points. The engine reads the file through Compose, so the folder can stay root's alone.
secrets_folder_ok() {
  root_chain "$engine_root"
  if [ -e "$engine_root/secrets" ] || [ -L "$engine_root/secrets" ]; then root_chain "$engine_root/secrets"; fi
}
write_secret() { # Atomic: a 0600 file owned by 1000:1000 is renamed into place. $1 = replace an existing one.
  secrets_folder_ok
  [ -d "$engine_root/secrets" ] || install -d -m 0700 "$engine_root/secrets"
  [ ! -L "$secret" ] || die "$secret is a symlink"
  if [ -e "$secret" ] && [ "$1" = 0 ]; then say "secret kept"; return; fi
  local tmp; tmp="$(umask 077; mktemp "$secret.XXXXXX")"
  head -c 48 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n' > "$tmp"
  chown 1000:1000 "$tmp"; chmod 0600 "$tmp"; mv -fT "$tmp" "$secret"
  say "secret written ($secret, 0600, 1000:1000)"
}

write_dropin() { # docker.service waits for the workspace mount, so no container starts on the bare folder underneath.
  [ "$persist" = 1 ] || return 0
  local unit; unit="$(systemd-escape -p --suffix=mount "$mount")"
  install -d -m 0755 "$(dirname "$dropin")"
  printf '[Unit]\nRequiresMountsFor=%s\nAfter=%s\n' "$mount" "$unit" > "$dropin.tmp"
  chmod 0644 "$dropin.tmp"; mv -fT "$dropin.tmp" "$dropin"
  systemctl daemon-reload
  S_DROPIN=1; save_state
  say "docker.service waits for $mount ($dropin)"
}

own_root() { # The workspace root, as the runner and the engine need it: 1000:1000, 0700, nothing else at the top.
  [ ! -d "$mount/lost+found" ] || rmdir "$mount/lost+found" 2>/dev/null || true
  chown 1000:1000 "$mount"; chmod 0700 "$mount"
}

same_options() { # A second run must name what the first one made; anything else goes through --remove first.
  [ -z "$S_MODE" ] || { [ "$S_MODE" = "$1" ] && [ "$S_MOUNT" = "$mount" ] && { [ "$1" = existing ] || [ "$S_IMAGE" = "$img" ]; }; } ||
    die "this host was prepared as $S_MODE at $S_MOUNT${S_IMAGE:+ from $S_IMAGE}; run --remove first to change that"
}

prepare_loop() {
  local dir bytes margin avail src tgt
  dir="$(dirname "$img")"
  same_options loop
  # Refusals first, before anything is created or mounted.
  root_chain "$dir"; root_chain "$(dirname "$mount")"
  if [ -L "$mount" ] || { [ -e "$mount" ] && [ ! -d "$mount" ]; }; then die "$mount is not a plain folder"; fi
  while read -r src tgt; do
    if [ "$tgt" = "$mount" ] || [ "$src" = "$img" ]; then
      fstab_ours "$src" "$tgt" || die "/etc/fstab already has an entry for $tgt ($src); remove it or pick another --mount or --image-dir"
    fi
  done < <(fstab_entries)
  if mountpoint -q "$mount" && ! { [ -f "$img" ] && losetup -nO NAME -j "$img" | grep -qxF "$(findmnt -no SOURCE "$mount")"; }; then
    die "$mount is already a mount of something else"
  fi
  if [ -e "$img" ] || [ -L "$img" ]; then
    { [ -f "$img" ] && [ ! -L "$img" ] && [ -n "$S_UUID" ] && [ "$(uuid_of "$img")" = "$S_UUID" ]; } ||
      die "$img exists and is not the image this script made; refusing to use it"
  fi
  [ -d "$dir" ] || install -d -m 0700 "$dir"
  # The runner sees only /dev/loopN, so this script is what keeps the image off `/` and Docker's data root.
  src="$(source_of "$dir")"
  if [ "$src" = "$(source_of /)" ] || [ "$src" = "$(source_of "$(docker_root)")" ]; then
    die "$dir is on the same filesystem as / or Docker's data root ($src); pass --image-dir on another disk, or --existing-mount"
  fi
  if [ ! -e "$img" ]; then
    bytes="$(numfmt --from=iec "$size")"
    margin=$(( bytes / 10 > 536870912 ? bytes / 10 : 536870912 ))
    avail="$(df -B1 --output=avail "$dir" | tail -n 1 | tr -d ' ')"
    [ "$avail" -ge $(( bytes + margin )) ] || die "$dir has $avail bytes free; $size needs $(( bytes + margin )) with its margin"
    # Nothing can be swapped in here: root_chain proved only root can write this folder, and the file did not exist.
    # noclobber is a second guard against a plain file appearing, not the protection itself.
    (umask 077; set -C; : > "$img") || die "could not create $img"
    # fallocate reserves every block now: a sparse file could fill its disk later, under the boxes' writes.
    fallocate -l "$bytes" "$img"
    # nodiscard: mkfs would otherwise punch holes in the file and make it sparse again. -F: the file is the new one above.
    mkfs.ext4 -q -F -m 0 -E nodiscard "$img"
    S_UUID="$(uuid_of "$img")"; [ -n "$S_UUID" ] || die "$img has no filesystem UUID after mkfs"
    S_MODE=loop S_MOUNT="$mount" S_IMAGE="$img"; save_state
    say "workspace image created ($img, $size)"
  fi
  install -d -m 0700 "$mount"
  mountpoint -q "$mount" || mount -o loop,nosuid,nodev,noatime "$img" "$mount"
  own_root
  if [ "$persist" = 1 ] && [ "$S_FSTAB" != 1 ]; then
    # nofail: a missing image never stops the boot. The mount also waits for the disk holding the image.
    fstab_rewrite '1' "$img $mount ext4 loop,nosuid,nodev,noatime,nofail,x-systemd.requires-mounts-for=$dir 0 2"
    S_FSTAB=1; save_state
    say "added to /etc/fstab (nofail)"
  fi
  write_dropin
}

prepare_existing() {
  local opts fstype entries
  mount="$existing"
  same_options existing
  # Every folder above the volume is root's alone, so none can be renamed and replaced while the checks below run.
  root_chain "$(dirname "$mount")"
  [ "$(findmnt -no TARGET -M "$mount" 2>/dev/null || true)" = "$mount" ] || die "$mount is not a mount point"
  # A dedicated volume only: never the host's own folders, and never one that holds Docker's data or the engine's secrets.
  case "$mount" in
    /|/boot|/boot/*|/dev|/dev/*|/etc|/etc/*|/home|/home/*|/var/lib/agent-core|/media|/media/*|/run/media/*|/mnt|/opt|/proc|/proc/*|/root|/run|/run/*|/srv|/sys|/sys/*|/tmp|/usr|/usr/*|/var|/var/lib|/var/log|/var/log/*|/var/tmp|/var/lib/docker|/var/lib/docker/*)
      die "$mount is a system folder; pass an empty volume mounted for the workspace alone" ;;
  esac
  case "$(docker_root)/" in "$mount"/*) die "$mount holds Docker's data root" ;; esac
  case "$engine_root/" in "$mount"/*) die "$mount holds ENGINE_ROOT and its secrets" ;; esac
  fstype="$(findmnt -no FSTYPE -M "$mount")"
  case "$fstype" in tmpfs|ramfs|devtmpfs|proc|sysfs|overlay|squashfs|autofs|cgroup|cgroup2|fuse.*) die "$mount is $fstype, not a disk volume" ;; esac
  if [ "$(source_of "$mount")" = "$(source_of /)" ] || [ "$(source_of "$mount")" = "$(source_of "$(docker_root)")" ]; then
    die "$mount shares its filesystem with / or Docker's data root"
  fi
  opts=",$(findmnt -no OPTIONS -M "$mount"),"
  case "$opts" in *,nosuid,*) ;; *) die "$mount is not mounted nosuid" ;; esac
  case "$opts" in *,nodev,*) ;; *) die "$mount is not mounted nodev" ;; esac
  # Its owner and mode change only while it is empty. A volume already holding files is taken only when the record says
  # this script prepared it, or with --reuse-volume when it already is the workspace (1000:1000 0700); never chowned.
  entries="$(find "$mount" -mindepth 1 -maxdepth 1 ! -name lost+found | wc -l)"
  if [ "$entries" = 0 ]; then
    own_root
  elif [ "$S_MODE" != existing ] && [ "$reuse_volume" = 0 ]; then
    die "$mount is not empty; pass an empty, dedicated volume (or --reuse-volume for one an earlier install prepared)"
  elif [ "$(stat -c '%u:%g %a' -- "$mount")" != "1000:1000 700" ]; then
    die "$mount is not empty and is not 1000:1000 0700; pass an empty, dedicated volume"
  fi
  S_MODE=existing S_MOUNT="$mount"; save_state
  write_dropin
}

resolve_image() { # KIND REF PIN_FILE ENV_KEY REQUIRED: resolves a digest-pinned image to its local sha256:<id>.
  local kind="$1" ref="$2" pin_file="$3" env_key="$4" required="$5" id
  # An offline reinstall must not need a proxy image left in .env or a pin from an earlier online install.
  if [ "$required" = 0 ] && [ -z "$ref" ]; then return 0; fi
  if [ -z "$ref" ] && [ -f "$pin_file" ]; then ref="$(tr -d ' \t\r\n' < "$pin_file")"; fi
  if [ -z "$ref" ]; then ref="$(env_get "$env_key")"; fi
  if [ -z "$ref" ]; then
    die "no $kind image: pass --$kind-image <name@sha256:...>, or a local build's sha256:<id>"
  fi
  if [[ "$ref" =~ ^[a-z0-9][a-z0-9._/:-]*@sha256:[0-9a-f]{64}$ ]]; then
    docker pull --quiet -- "$ref" > /dev/null || die "could not pull $kind image $ref"
  elif ! [[ "$ref" =~ ^sha256:[0-9a-f]{64}$ ]]; then
    die "$kind image $ref is not pinned by digest"
  fi
  id="$(docker image inspect --format '{{.Id}}' -- "$ref")" || die "$kind image $ref is not present locally"
  [[ "$id" =~ ^sha256:[0-9a-f]{64}$ ]] || die "$kind image $ref has no image id"
  if [[ "$ref" == sha256:* ]] && [ "$id" != "$ref" ]; then
    die "$kind image $ref resolved to unexpected image id $id"
  fi
  echo "$id"
}

pin_held() { docker container inspect --format '{{.Image}} {{index .Config.Labels "agent-core.pin"}}' -- "$1" 2> /dev/null || true; }
pin_image() { # NAME LABEL_VALUE IMAGE_ID: a never-started container keeps "docker image prune -a" off the image.
  local name="$1" label="$2" id="$3" held
  held="$(pin_held "$name")"
  [ "$held" != "$id $label" ] || return 0
  if [ -n "$held" ]; then
    [ "${held#* }" = "$label" ] || die "a container named $name exists that this script did not make"
    docker rm -- "$name" > /dev/null
  fi
  docker create --name "$name" --label "agent-core.pin=$label" --network none -- "$id" true > /dev/null
  say "$label pinned by the never-started container $name"
}
unpin_image() {
  local name="$1" label="$2" held
  held="$(pin_held "$name")"
  if [ -n "$held" ] && [ "${held#* }" = "$label" ]; then
    docker rm -- "$name" > /dev/null
    say "$label pin $name removed"
  fi
}

upstream_network_id() {
  local list ids count
  list="$(docker network ls --no-trunc --format '{{.ID}} {{.Name}}')" || die "cannot list Docker networks"
  ids="$(awk -v n="$upstream_network" 'NF == 2 && $2 == n { print $1 }' <<< "$list")"
  [ -n "$ids" ] || return 0
  count="$(wc -l <<< "$ids" | tr -d ' ')"
  [ "$count" = 1 ] || die "multiple Docker networks named $upstream_network exist; resolve the conflict before enabling internet access"
  echo "$ids"
}

validate_upstream_network() {
  local id="$1" raw key value name="" driver="" internal="" ipv6="" icc="" masq="" gw="" subnets=""
  raw="$(docker network inspect --format \
    'name={{.Name}}
driver={{.Driver}}
internal={{.Internal}}
ipv6={{.EnableIPv6}}
icc={{if .Options}}{{index .Options "com.docker.network.bridge.enable_icc"}}{{end}}
masq={{if .Options}}{{index .Options "com.docker.network.bridge.enable_ip_masquerade"}}{{end}}
gw={{if .Options}}{{index .Options "com.docker.network.bridge.gateway_mode_ipv4"}}{{end}}
subnets={{if .IPAM}}{{range .IPAM.Config}}{{.Subnet}},{{end}}{{end}}' \
    -- "$id")" || die "cannot inspect Docker network $upstream_network"
  while IFS='=' read -r key value; do
    case "$key" in
      name) name="$value" ;; driver) driver="$value" ;; internal) internal="$value" ;; ipv6) ipv6="$value" ;;
      icc) icc="$value" ;; masq) masq="$value" ;; gw) gw="$value" ;; subnets) subnets="$value" ;;
    esac
  done <<< "$raw"
  [ "$name" = "$upstream_network" ] || die "Docker network $upstream_network has unexpected name '${name:-unset}'"
  [ "$driver" = bridge ] || die "Docker network $upstream_network uses driver '${driver:-unset}', expected bridge; refusing to modify an existing network"
  [ "$internal" = false ] || die "Docker network $upstream_network is internal; expected a NAT bridge, refusing to modify an existing network"
  [ "$ipv6" = false ] || die "Docker network $upstream_network has IPv6 enabled; expected IPv4-only, refusing to modify an existing network"
  [ "$icc" = false ] || die "Docker network $upstream_network does not disable container-to-container traffic (com.docker.network.bridge.enable_icc=${icc:-unset}); refusing to modify an existing network"
  if [ -n "$masq" ] && [ "$masq" != true ]; then
    die "Docker network $upstream_network disables IP masquerading (com.docker.network.bridge.enable_ip_masquerade=$masq); refusing to modify an existing network"
  fi
  if [ -n "$gw" ] && [ "$gw" != nat ]; then
    die "Docker network $upstream_network uses IPv4 gateway mode '$gw'; expected default NAT bridge, refusing to modify an existing network"
  fi
  local ipv4_re='^([0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])(\.([0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])){3}/([0-9]|[12][0-9]|3[0-2])$'
  local ipv4_count=0 subnet rest="$subnets"
  while [ -n "$rest" ]; do
    subnet="${rest%%,*}"
    if [ "$subnet" = "$rest" ]; then rest=""; else rest="${rest#*,}"; fi
    [ -n "$subnet" ] || continue
    [[ "$subnet" != *:* ]] || die "Docker network $upstream_network has IPv6 subnet '$subnet'; expected IPv4-only, refusing to modify an existing network"
    [[ "$subnet" =~ $ipv4_re ]] || die "Docker network $upstream_network has invalid subnet '$subnet'; refusing to modify an existing network"
    ipv4_count=$(( ipv4_count + 1 ))
  done
  [ "$ipv4_count" -ge 1 ] || die "Docker network $upstream_network has no IPv4 subnet; refusing to modify an existing network"
}

check_upstream_network() { # Preflight: fail closed before changing anything if an existing upstream network conflicts.
  local id
  id="$(upstream_network_id)"
  [ -z "$id" ] || validate_upstream_network "$id"
}

ensure_upstream_network() { # Ensures the shared upstream bridge exists with the required shape before enabling internet.
  local id create_err
  id="$(upstream_network_id)"
  if [ -n "$id" ]; then
    validate_upstream_network "$id"
    say "upstream network $upstream_network verified"
    return 0
  fi
  if ! create_err="$(docker network create --driver bridge --ipv6=false --opt com.docker.network.bridge.enable_icc=false -- "$upstream_network" 2>&1)"; then
    id="$(upstream_network_id)"
    [ -n "$id" ] || die "could not create Docker network $upstream_network: $create_err"
    validate_upstream_network "$id"
    say "upstream network $upstream_network verified"
    return 0
  fi
  id="$(upstream_network_id)"
  [ -n "$id" ] || die "Docker network $upstream_network was not found after creation"
  validate_upstream_network "$id"
  say "upstream network $upstream_network created (bridge, IPv4-only, ICC off)"
}

socket_gid() {
  local gid; gid="$(stat -c %g /var/run/docker.sock)"
  [[ "$gid" =~ ^[0-9]+$ ]] || die "cannot read the Docker socket's group"
  # Group 0 reaches far more than the Docker socket; take it only when the operator says so.
  [ "$gid" != 0 ] || [ "$allow_root_group" = 1 ] || die "/var/run/docker.sock belongs to group 0; give it a docker group, or pass --allow-root-group"
  echo "$gid"
}

pick_isolation() {
  case "$isolation" in
    auto|gvisor|container) ;;
    *) die "--isolation is auto, gvisor or container" ;;
  esac
  local runsc=0 runtimes saved
  runtimes="$(docker info --format '{{json .Runtimes}}')" || die "cannot query Docker runtimes"
  if [[ "$runtimes" == *'"runsc"'* ]]; then runsc=1; fi
  case "$isolation" in
    auto)
      saved="$(env_get SANDBOX_RUNNER_ISOLATION)"
      if [ "$saved" = gvisor ] && [ "$runsc" != 1 ]; then
        die "SANDBOX_RUNNER_ISOLATION is gvisor in $env_file, but Docker has no runsc runtime; restore runsc or pass --isolation container"
      fi
      if [ "$saved" = microvm ]; then
        die "SANDBOX_RUNNER_ISOLATION is microvm in $env_file; refusing to downgrade automatically (pass --isolation gvisor or container explicitly)"
      fi
      if [ "$runsc" = 1 ]; then echo gvisor
      else say "runsc is not installed: boxes use the hardened container" >&2; echo container; fi ;;
    gvisor) [ "$runsc" = 1 ] || die "--isolation gvisor needs the runsc runtime in Docker"; echo gvisor ;;
    container) echo container ;;
  esac
}

pick_internet_max() {
  local chosen="$internet_max"
  if [ -z "$chosen" ]; then chosen="$(env_get SANDBOX_INTERNET_MAX)"; fi
  if [ -z "$chosen" ]; then chosen=none; fi
  case "$chosen" in
    none|allow-list|full) echo "$chosen" ;;
    *) die "--internet-max is none, allow-list or full" ;;
  esac
}

trim_ws() {
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"
  v="${v%"${v##*[![:space:]]}"}"
  printf '%s' "$v"
}

is_public_ipv4() { # Matches service/sandbox-runner/egress-network.ts non-public IPv4 ranges.
  local ip="$1" a b c
  local octet='([0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])'
  local ipv4_re="^${octet}(\\.${octet}){3}$"
  [[ "$ip" =~ $ipv4_re ]] || return 1
  IFS=. read -r a b c _ <<< "$ip"
  if (( a == 0 || a == 10 || a == 127 || a >= 224 )); then return 1; fi
  if (( a == 100 && b >= 64 && b <= 127 )); then return 1; fi
  if (( a == 169 && b == 254 )); then return 1; fi
  if (( a == 172 && b >= 16 && b <= 31 )); then return 1; fi
  if (( a == 192 && b == 168 )); then return 1; fi
  if (( a == 192 && b == 0 && (c == 0 || c == 2) )); then return 1; fi
  if (( a == 198 && (b == 18 || b == 19) )); then return 1; fi
  if (( a == 198 && b == 51 && c == 100 )); then return 1; fi
  if (( a == 203 && b == 0 && c == 113 )); then return 1; fi
  return 0
}

pick_egress_resolvers() { # REQUIRED (0|1): validates 1..3 public IPv4 address:53 entries when required or explicitly passed.
  local required="$1" raw="$egress_resolvers"
  if [ "$required" = 0 ] && [ -z "$raw" ]; then return 0; fi
  if [ -z "$raw" ]; then raw="$(env_get SANDBOX_RUNNER_EGRESS_RESOLVERS)"; fi
  raw="$(trim_ws "$raw")"
  if [ -z "$raw" ]; then
    die "no egress resolvers: pass --egress-resolvers <public-ipv4:53[,...]> (1 to 3 public IPv4 resolvers on port 53)"
  fi
  [[ "$raw" != *$'\n'* && "$raw" != *$'\r'* ]] || die "SANDBOX_RUNNER_EGRESS_RESOLVERS must be a single line"
  [[ "$raw" != *, ]] || die "SANDBOX_RUNNER_EGRESS_RESOLVERS has an empty entry"
  local item host out="" count=0
  local -a parts=()
  IFS=, read -r -a parts <<< "$raw"
  for item in "${parts[@]}"; do
    item="$(trim_ws "$item")"
    [ -n "$item" ] || die "SANDBOX_RUNNER_EGRESS_RESOLVERS has an empty entry"
    [[ "$item" == *:53 ]] || die "egress resolver '$item' must be a public IPv4 address on port 53 (ipv4:53)"
    host="${item%:53}"
    is_public_ipv4 "$host" || die "egress resolver '$item' must use a public IPv4 address (not private, loopback, link-local, CGNAT, documentation or reserved)"
    count=$(( count + 1 ))
    [ "$count" -le 3 ] || die "SANDBOX_RUNNER_EGRESS_RESOLVERS allows at most 3 resolvers"
    out="${out:+$out,}$item"
  done
  [ "$count" -ge 1 ] || die "SANDBOX_RUNNER_EGRESS_RESOLVERS requires 1 to 3 public IPv4 resolvers on port 53"
  echo "$out"
}

pick_egress_deny_cidrs() { # REQUIRED (0|1): validates literal none or 1..256 IPv4 CIDRs when required or explicitly passed.
  local required="$1" raw="$egress_deny_cidrs"
  if [ "$required" = 0 ] && [ -z "$raw" ]; then return 0; fi
  if [ -z "$raw" ]; then raw="$(env_get SANDBOX_RUNNER_EGRESS_DENY_CIDRS)"; fi
  raw="$(trim_ws "$raw")"
  if [ -z "$raw" ]; then
    die "no egress deny CIDRs: pass --egress-deny-cidrs <cidr[,...]> for host or trusted public addresses, or --egress-deny-cidrs none"
  fi
  [[ "$raw" != *$'\n'* && "$raw" != *$'\r'* ]] || die "SANDBOX_RUNNER_EGRESS_DENY_CIDRS must be a single line"
  if [ "$raw" = none ]; then echo none; return 0; fi
  [[ "$raw" != *, ]] || die "SANDBOX_RUNNER_EGRESS_DENY_CIDRS has an empty entry"
  local octet='([0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])'
  local cidr_re="^${octet}(\\.${octet}){3}/([0-9]|[12][0-9]|3[0-2])$"
  local item out="" count=0
  local -a parts=()
  IFS=, read -r -a parts <<< "$raw"
  for item in "${parts[@]}"; do
    item="$(trim_ws "$item")"
    [ -n "$item" ] || die "SANDBOX_RUNNER_EGRESS_DENY_CIDRS has an empty entry"
    [[ "$item" =~ $cidr_re ]] || die "egress deny CIDR '$item' must be an IPv4 CIDR (address/prefix) or the single value none"
    count=$(( count + 1 ))
    [ "$count" -le 256 ] || die "SANDBOX_RUNNER_EGRESS_DENY_CIDRS allows at most 256 entries"
    out="${out:+$out,}$item"
  done
  [ "$count" -ge 1 ] || die "SANDBOX_RUNNER_EGRESS_DENY_CIDRS requires IPv4 CIDRs or none"
  echo "$out"
}

pick_browser_online_isolation() {
  local chosen="$browser_online_isolation"
  if [ -z "$chosen" ]; then chosen="$(env_get SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION)"; fi
  if [ -z "$chosen" ]; then chosen=gvisor; fi
  case "$chosen" in
    gvisor) echo gvisor ;;
    container)
      say "SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION=container: online browser sessions run without gVisor" >&2
      echo container ;;
    *) die "--browser-online-isolation is gvisor or container" ;;
  esac
}

doctor_output_ok() { # EXPECTED_NET OUTPUT: verifies the doctor JSON line confirms egress readiness when online.
  local expected_net="$1" out="$2" line
  if [ -z "$expected_net" ] || [ "$expected_net" = none ]; then return 0; fi
  line="$(awk '/"event":"sandbox-runner-doctor"/' <<< "$out" | tail -n 1)"
  [ -n "$line" ] || return 2
  grep -Fq '"ready":true' <<< "$line" || return 1
  if ! grep -Fq "\"internetCeiling\":\"$expected_net\"" <<< "$line" || ! grep -Fq '"egress":true' <<< "$line"; then
    return 2
  fi
}

doctor() { # RETURN_OFFLINE_CODE (0|1): runs the runner pre-flight doctor; returns 2 on old-offline-release mismatch when 1.
  local return_offline_code="$1" out expected_net rc=0
  expected_net="${net_max:-$(env_get SANDBOX_INTERNET_MAX)}"
  say "runner pre-flight doctor:"
  if ! out="$(compose run --rm --no-deps -T sandbox-runner node service/sandbox-runner/main.ts --doctor)"; then
    [ -z "$out" ] || printf '%s\n' "$out"
    if [ -n "$expected_net" ] && [ "$expected_net" != none ] && grep -Fq '"SANDBOX_RUNNER_INTERNET_CEILING"' <<< "$out"; then
      if [ "$return_offline_code" = 1 ]; then return 2; fi
      die "the runner refused SANDBOX_RUNNER_INTERNET_CEILING=$expected_net (this ENGINE_IMAGE may be an older offline release; upgrade ENGINE_IMAGE or re-run with --internet-max none)"
    fi
    die "the runner is not ready (see the doctor line above)"
  fi
  printf '%s\n' "$out"
  doctor_output_ok "$expected_net" "$out" || rc=$?
  if [ "$rc" = 2 ]; then
    if [ "$return_offline_code" = 1 ]; then return 2; fi
    die "ENGINE_IMAGE does not report egress readiness for SANDBOX_INTERNET_MAX=$expected_net (upgrade ENGINE_IMAGE to a release with internet access, or re-run with --internet-max none)"
  elif [ "$rc" != 0 ]; then
    die "the runner is not ready (see the doctor line above)"
  fi
}

prepare_doctor() { # PREV_NET_MAX: runs doctor after prepare and reverts SANDBOX_INTERNET_MAX if an old offline ENGINE_IMAGE rejects it.
  local prev_net_max="$1" rc=0
  doctor 1 || rc=$?
  if [ "$rc" = 2 ]; then
    if [ -z "$prev_net_max" ] || [ "$prev_net_max" = none ]; then
      env_set SANDBOX_INTERNET_MAX none
      say "restored SANDBOX_INTERNET_MAX=none in $env_file because ENGINE_IMAGE does not support $net_max"
    fi
    die "ENGINE_IMAGE does not support SANDBOX_INTERNET_MAX=$net_max (upgrade ENGINE_IMAGE to a release with internet access, or re-run with --internet-max none)"
  elif [ "$rc" != 0 ]; then
    exit "$rc"
  fi
}

drop_dropin() {
  [ "$S_DROPIN" = 1 ] || return 0
  rm -f "$dropin"; systemctl daemon-reload; S_DROPIN=0; save_state
  say "docker.service drop-in removed"
}

remove() { # Undoes only what the record names. An operator's own volume is never unmounted, edited or deleted.
  [ -n "$S_MODE" ] || die "no record of a preparation in $state; nothing removed"
  mount="$S_MOUNT" img="$S_IMAGE"
  # The folders above the recorded paths must still be root's alone before anything is unmounted or deleted.
  root_chain "$(dirname "$mount")"
  if [ "$S_MODE" = loop ]; then
    [ -n "$S_UUID" ] || die "$state records no image UUID; nothing removed"
    root_chain "$(dirname "$img")"
  fi
  if [ "$S_MODE" = existing ]; then
    [ "$delete_image" = 0 ] || die "$mount is your own volume: this script never unmounts, edits or deletes it; run --remove without --delete-image"
    drop_dropin
  else
    # Every check before the first change: the image must be the one this script made, and the mount must be its own.
    if [ -e "$img" ] || [ -L "$img" ]; then
      { [ -f "$img" ] && [ ! -L "$img" ] && [ "$(uuid_of "$img")" = "$S_UUID" ]; } || die "$img is not the image this script made; nothing removed"
    elif [ "$delete_image" = 1 ]; then
      die "the workspace image $img is missing; nothing removed"
    fi
    if mountpoint -q "$mount"; then
      { [ -f "$img" ] && losetup -nO NAME -j "$img" | grep -qxF "$(findmnt -no SOURCE "$mount")"; } || die "$mount holds something other than $img; nothing removed"
    fi
    # The drop-in goes first: with it in place, unmounting the workspace stops Docker for the whole host.
    drop_dropin
    if mountpoint -q "$mount"; then
      umount "$mount" || die "$mount is busy: stop the stack first (docker compose -f compose.yml -f compose.sandbox.yml down)"
      say "unmounted $mount"
    fi
    if [ "$S_FSTAB" = 1 ]; then
      # shellcheck disable=SC2016 # an awk program: s and t are awk variables
      fstab_rewrite '!($0 !~ /^[[:space:]]*#/ && $1 == s && $2 == t)'
      S_FSTAB=0; save_state
      say "removed its line from /etc/fstab"
    fi
  fi
  unpin_image "$pin" box-image
  unpin_image "$egress_pin" egress-image
  # $upstream_network is shared host infrastructure and is never destroyed automatically by --remove.
  if [ "$S_MODE" = existing ]; then rm -f "$state"; say "$mount left mounted and untouched"
  elif [ "$delete_image" = 1 ]; then rm -f -- "$img"; rm -f "$state"; say "workspace image deleted: its files are gone"
  elif [ -e "$img" ]; then say "workspace image kept at $img (--remove --delete-image destroys it and every file in it)"
  else rm -f "$state"; fi
}

case "$action" in
  doctor) doctor 0 ;;
  rotate)
    write_secret 1
    say "now run: docker compose -f compose.yml -f compose.sandbox.yml up -d --force-recreate sandbox-runner engine" ;;
  remove) remove ;;
  prepare)
    # Refusals that change nothing come first: the socket's group, isolation, internet ceiling, mandatory egress
    # config when enabled, digest-pinned images, and any conflicting existing upstream network.
    prev_net_max="$(env_get SANDBOX_INTERNET_MAX)"
    gid="$(socket_gid)"; level="$(pick_isolation)"; net_max="$(pick_internet_max)"; browser_online="$(pick_browser_online_isolation)"
    secrets_folder_ok
    egress_required=0; if [ "$net_max" != none ]; then egress_required=1; fi
    resolved_resolvers="$(pick_egress_resolvers "$egress_required")"
    resolved_deny_cidrs="$(pick_egress_deny_cidrs "$egress_required")"
    image_id="$(resolve_image box "$box" box-image.pin SANDBOX_BOX_IMAGE 1)"
    egress_id="$(resolve_image egress "$egress" egress-image.pin SANDBOX_EGRESS_IMAGE "$egress_required")"
    if [ "$net_max" != none ]; then check_upstream_network; fi
    [ -e "$env_file" ] || install -m 0644 /dev/null "$env_file"
    if [ -n "$existing" ]; then prepare_existing; else prepare_loop; fi
    write_secret 0
    pin_image "$pin" box-image "$image_id"
    if [ -n "$egress_id" ]; then pin_image "$egress_pin" egress-image "$egress_id"; fi
    if [ "$net_max" != none ]; then ensure_upstream_network; fi
    env_set SANDBOX_WORKSPACE_ROOT "$mount"
    env_set SANDBOX_BOX_IMAGE "$image_id"
    env_set DOCKER_SOCKET_GID "$gid"
    env_set SANDBOX_RUNNER_ISOLATION "$level"
    env_set SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION "$browser_online"
    wrote="SANDBOX_WORKSPACE_ROOT, SANDBOX_BOX_IMAGE, DOCKER_SOCKET_GID, SANDBOX_RUNNER_ISOLATION, SANDBOX_INTERNET_MAX and SANDBOX_RUNNER_BROWSER_ONLINE_ISOLATION"
    if [ -n "$egress_id" ]; then
      env_set SANDBOX_EGRESS_IMAGE "$egress_id"
      wrote="SANDBOX_EGRESS_IMAGE, $wrote"
    fi
    if [ -n "$resolved_resolvers" ]; then
      env_set SANDBOX_RUNNER_EGRESS_RESOLVERS "$resolved_resolvers"
      wrote="SANDBOX_RUNNER_EGRESS_RESOLVERS, $wrote"
    fi
    if [ -n "$resolved_deny_cidrs" ]; then
      env_set SANDBOX_RUNNER_EGRESS_DENY_CIDRS "$resolved_deny_cidrs"
      wrote="SANDBOX_RUNNER_EGRESS_DENY_CIDRS, $wrote"
    fi
    env_set SANDBOX_INTERNET_MAX "$net_max"
    say "wrote $wrote to $env_file"
    if [ "$run_doctor" = 1 ]; then prepare_doctor "$prev_net_max"; fi
    say "ready: docker compose -f compose.yml -f compose.sandbox.yml up -d" ;;
esac
