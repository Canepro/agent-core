#!/usr/bin/env bash
# Engineering floor: every shell script in the repository passes shellcheck
# with its default rule set.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

if ! command -v shellcheck >/dev/null 2>&1; then
  echo "shellcheck: not installed (apt install shellcheck, or brew install shellcheck)" >&2
  exit 1
fi

# Captured first so a git failure stops the script instead of reading as an
# empty list.
listed="$(git ls-files -- '*.sh')"
mapfile -t scripts <<< "${listed}"
if [[ -z "${listed}" ]]; then
  echo "shellcheck: no shell scripts tracked"
  exit 0
fi
shellcheck --version | sed -n 's/^version: /shellcheck /p'
# --norc: an unowned .shellcheckrc must not be able to disable rules.
shellcheck --norc --severity=style "${scripts[@]}"
echo "shellcheck: ${#scripts[@]} script(s) clean"
