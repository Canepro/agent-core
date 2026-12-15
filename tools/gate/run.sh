#!/usr/bin/env bash
# One-command gate. Local runs and CI (.github/workflows/gate.yml) run this
# same script. A failing step does not stop the others, so one run reports
# every failure; the exit status is non-zero when any step failed.
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.." || exit 2
unset NODE_OPTIONS
# A value left in the environment would replace the worker count that
# vitest.config.ts sets (issue #348).
unset VITEST_MAX_WORKERS

expected_node="$(tr -d '[:space:]' < .nvmrc)"
actual_node="$(node --version | sed 's/^v//')"
if [[ "${actual_node%%.*}" != "${expected_node%%.*}" ]]; then
  echo "gate: Node ${actual_node} is running but .nvmrc pins ${expected_node}; use that major." >&2
  exit 2
fi

declare -a names=() results=()
failed=0
step() {
  local name="$1"; shift
  echo
  echo "=== gate: ${name} ==="
  local started=$SECONDS
  if "$@"; then results+=("pass"); else results+=("FAIL"); failed=1; fi
  names+=("${name} ($((SECONDS - started))s)")
}

# Tools run from their own entry files by package path, never through a
# package.json alias or node_modules/.bin.
step "lockfile"        node tools/gate/lockfile.ts
# The joined v0.5.4 program needs about 2.3 GB to type-check, past Node's default heap on a 9 GB machine
# (about 2 GB); NODE_OPTIONS is cleared above, so the limit is on this command, as on lint's below.
step "typecheck"       node --max-old-space-size=6144 node_modules/typescript/bin/tsc -p tsconfig.json
# --no-inline-config: a file cannot switch a rule off with a comment.
# Type-checked lint holds one TypeScript program for the configured project.
# Peak memory of the lint process grew past 4,096 MB once the shared-engine,
# lifecycle, and app-cutover lanes joined; 6,144 MB completes cleanly with room
# to spare on standard 16 GB CI runners.
# The flag is on this one command because NODE_OPTIONS is cleared above, and
# ESLint lints in this process when --concurrency is not given. If
# --concurrency is ever passed to ESLint, its worker threads may not get this
# limit; check before relying on it. The "lint" script in package.json runs
# the same command; keep the two identical.
step "lint"            node --max-old-space-size=6144 node_modules/eslint/bin/eslint.js --config eslint.config.js --no-inline-config .
step "tests"           node node_modules/vitest/vitest.mjs run
step "shellcheck"      bash tools/gate/shellcheck.sh
step "secret scan"     bash tools/gate/secret-scan.sh
step "commit messages" bash tools/gate/commit-messages.sh

echo
echo "=== gate summary ==="
for i in "${!names[@]}"; do printf '%-6s %s\n' "${results[$i]}" "${names[$i]}"; done
if (( failed )); then echo "gate: FAILED" >&2; exit 1; fi
echo "gate: passed"
