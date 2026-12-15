#!/usr/bin/env bash
# Secret scan over git history and the working tree with a pinned gitleaks
# release. With GATE_SECRET_SCAN_BASE unset (pushes to main, the weekly run,
# local runs) it scans every commit on every ref in the checkout. With it set
# to a commit (pull_request and merge_group runs pass their base sha) it scans
# only the commits HEAD adds to that base, so a commit on an unrelated branch
# cannot fail a pull request's check. The binary is fetched once into
# .runtime/tools and its SHA-256 is checked against the published checksum,
# so local and CI runs use the same scanner without a system install.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

version="8.30.1"
tool_dir=".runtime/tools/gitleaks-${version}"
bin="${tool_dir}/gitleaks"

case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)  asset="linux_x64";   sha="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb" ;;
  Linux-aarch64) asset="linux_arm64"; sha="e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080" ;;
  Darwin-x86_64) asset="darwin_x64";  sha="dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709" ;;
  Darwin-arm64)  asset="darwin_arm64";sha="b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5" ;;
  *) echo "secret-scan: unsupported platform $(uname -s)-$(uname -m)" >&2; exit 1 ;;
esac

sha256_check() {
  # macOS has shasum, not sha256sum.
  if command -v sha256sum >/dev/null 2>&1; then
    echo "$1  $2" | sha256sum -c - >/dev/null
  else
    echo "$1  $2" | shasum -a 256 -c - >/dev/null
  fi
}

archive="${tool_dir}/gitleaks_${version}_${asset}.tar.gz"
if [[ ! -f "${archive}" ]]; then
  mkdir -p "${tool_dir}"
  url="https://github.com/gitleaks/gitleaks/releases/download/v${version}/gitleaks_${version}_${asset}.tar.gz"
  echo "secret-scan: fetching gitleaks ${version} (${asset})"
  curl -fsSL --retry 3 -o "${archive}" "${url}"
fi
# The archive is verified and the binary re-extracted on every run, so a
# replaced binary in .runtime cannot stand in for the pinned release.
sha256_check "${sha}" "${archive}"
tar -xzf "${archive}" -C "${tool_dir}" gitleaks
chmod +x "${bin}"

"${bin}" version
# The rule set and the ignore list are read from this owned directory, never
# from the repository root: an unowned .gitleaks.toml or .gitleaksignore at
# the root would otherwise replace the default rules or silence findings.
config="tools/gate/gitleaks.toml"
ignore_path="tools/gate"
# gitleaks also honours a .gitleaksignore or .gitleaks.toml found at the scan
# root, tracked or not, which would silence findings outside review. Refuse
# any such file that is not the owned one.
# find's own failure is kept apart from "nothing found": a search that could
# not read the tree must not pass as clean.
if ! found="$(find . \( -path ./node_modules -o -path ./.runtime -o -path ./.git -o -path '*/node_modules' \) -prune -o \
  \( -name .gitleaksignore -o -name .gitleaks.toml -o -name gitleaks.toml \) -print)"; then
  echo "secret-scan: could not search the tree for stray gitleaks configuration" >&2
  exit 1
fi
stray="$(printf '%s\n' "${found}" | grep -vE '^(\./tools/gate/(\.gitleaksignore|gitleaks\.toml))?$' || true)"
if [[ -n "${stray}" ]]; then
  echo "secret-scan: gitleaks configuration is read only from tools/gate; remove:" >&2
  printf '%s\n' "${stray}" >&2
  exit 1
fi
# The history scope: every ref (gitleaks' own default), or base..HEAD when a
# base is given. The base must be a full commit id that exists here: a
# malformed or missing one fails the scan rather than widening, narrowing or
# emptying the range, and nothing but the id reaches --log-opts. A merge
# commit's own change against its first parent is scanned too; git log
# leaves merge patches out by default, so a secret added while resolving a
# merge and removed later would otherwise appear in no scanned diff.
history="--full-history --diff-merges=first-parent"
base="${GATE_SECRET_SCAN_BASE:-}"
if [[ -n "${base}" ]]; then
  if ! [[ "${base}" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]]; then
    echo "secret-scan: GATE_SECRET_SCAN_BASE is not a full commit id" >&2
    exit 1
  fi
  if ! git rev-parse --verify --quiet "${base}^{commit}" >/dev/null; then
    echo "secret-scan: GATE_SECRET_SCAN_BASE is not a commit in this checkout" >&2
    exit 1
  fi
  range="${base}..HEAD"
  scope="the commits HEAD adds to ${base:0:10}"
else
  range="--all"
  scope="every ref's history"
fi
# History first, then the working tree, so an uncommitted secret is caught
# before it is committed. An inline "gitleaks:allow" comment is not honoured;
# a false positive is recorded in the owned ignore file under review.
echo "secret-scan: scanning ${scope}"
"${bin}" git --no-banner --redact --exit-code 1 --ignore-gitleaks-allow --config "${config}" --gitleaks-ignore-path "${ignore_path}" --log-opts "${history} ${range}" .
"${bin}" dir --no-banner --redact --exit-code 1 --ignore-gitleaks-allow --config "${config}" --gitleaks-ignore-path "${ignore_path}" .
echo "secret-scan: no leaks found in ${scope} or the working tree"
