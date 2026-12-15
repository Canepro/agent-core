#!/usr/bin/env bash
# Conventional commit subjects for every commit a pull request adds, and the
# pull request title when the workflow supplies it (the title becomes the
# squash subject). Locally the range is merge-base(main, HEAD)..HEAD. In CI
# the workflow passes the base revision and the title. A merge_group run has
# no commits or title of its own; its pull request already passed this check
# on its latest head and title, so the workflow skips the step there.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

if [[ -n "${GATE_SKIP_COMMITS:-}" ]]; then
  echo "commit-messages: skipped (GATE_SKIP_COMMITS set; merge_group runs carry no new commits)"
  exit 0
fi

base="${GATE_COMMIT_BASE:-}"
whole_history=0
if [[ "${base}" =~ ^0+$ ]]; then
  # A push event that creates the branch reports an all-zero "before" sha:
  # every commit is new, so check the whole history rather than an empty range.
  base=""
  whole_history=1
fi
if [[ -z "${base}" && "${whole_history}" -eq 0 ]]; then
  if git rev-parse --verify --quiet refs/heads/main >/dev/null; then
    base="$(git merge-base main HEAD)"
  elif git rev-parse --verify --quiet refs/remotes/origin/main >/dev/null; then
    base="$(git merge-base origin/main HEAD)"
  else
    echo "commit-messages: no main branch to compare against; set GATE_COMMIT_BASE" >&2
    exit 1
  fi
fi

if (( whole_history )); then
  range="HEAD"
else
  if ! git rev-parse --verify --quiet "${base}^{commit}" >/dev/null; then
    echo "commit-messages: base revision ${base} does not exist in this checkout" >&2
    exit 1
  fi
  range="${base}..HEAD"
fi

# Keep commit subjects short and scope names lower case.
pattern="$(< tools/gate/conventional-subject.txt)"
status=0
count=0
# Captured first so a git failure stops the script instead of reading as an
# empty range.
log="$(git log --no-merges --format='%H %s' "${range}")"
while IFS= read -r line; do
  [[ -z "${line}" ]] && continue
  sha="${line%% *}"
  subject="${line#* }"
  count=$((count + 1))
  if ! [[ "${subject}" =~ ${pattern} ]]; then
    echo "commit-messages: ${sha:0:10} does not follow conventional commits: ${subject}" >&2
    status=1
  fi
done <<< "${log}"

if [[ -n "${GATE_PR_TITLE:-}" ]]; then
  if [[ "${GATE_PR_TITLE}" =~ ${pattern} ]]; then
    echo "commit-messages: pull request title is conventional"
  else
    echo "commit-messages: pull request title does not follow conventional commits: ${GATE_PR_TITLE}" >&2
    status=1
  fi
fi

if (( status )); then
  echo "commit-messages: expected '<type>(<scope>)!: <subject>' with type in build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test" >&2
  exit 1
fi
echo "commit-messages: ${count} commit(s) checked in ${range:0:21}"
