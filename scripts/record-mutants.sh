#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs the record permission tests once per mutant in
# packages/core/test/db/record-permission.mutants.ts and prints one line each: "caught",
# "SURVIVED", "BROKEN" or "TIMEOUT". Every mutant must be caught. MUTANT_JOBS runs that
# many at once (each run has its own database); MUTANT_TIMEOUT_MS raises the time limits.
#
#   DATABASE_URL=postgres://user@127.0.0.1:5432/postgres PG_MAJOR=18 \
#     scripts/record-mutants.sh [name ...]

set -uo pipefail

CORE="$(cd "$(dirname "$0")/.." && pwd)/packages/core"
: "${DATABASE_URL:?set DATABASE_URL}"
: "${PG_MAJOR:?set PG_MAJOR}"

one() {
  local name="$1" file="$2" only="$3" output
  # Every argument is non-empty: some versions of xargs drop an empty one.
  if output="$(cd "$CORE" && WEFT_RECORD_MUTANT="$name" WEFT_TEST_CLASS=db \
      npx vitest run --config ../../scripts/vitest.config.mjs "$file" -t "$only" \
      --bail=1 --reporter=dot --testTimeout="${MUTANT_TIMEOUT_MS:-60000}" \
      --hookTimeout="${MUTANT_TIMEOUT_MS:-60000}" 2>&1)"; then
    echo "SURVIVED $name"
  elif grep -qE "Test timed out|Hook timed out" <<<"$output"; then
    echo "TIMEOUT $name"
  elif grep -qE "does not match|does not install|ECONNREFUSED|too many clients" <<<"$output"; then
    echo "BROKEN $name"
  else
    echo "caught $name"
  fi
}
export -f one
export CORE

results="$(cd "$CORE" && node -e '
  import("./test/db/record-permission.mutants.ts").then(({ RECORD_MUTANTS }) => {
    const wanted = process.argv.slice(1);
    for (const [name, mutant] of Object.entries(RECORD_MUTANTS))
      if (wanted.length === 0 || wanted.includes(name))
        process.stdout.write([name,
          `test/db/${mutant.letter ? "letter" : "record-permission"}.db.test.ts`,
          mutant.letter ? "freezes purchase choices" : "."].join("\0") + "\0");
  });' "$@" | xargs -0 -n 3 -P "${MUTANT_JOBS:-1}" bash -c 'one "$1" "$2" "$3"' _ | tee /dev/stderr)"
! grep -qvE "^caught " <<<"$results"
