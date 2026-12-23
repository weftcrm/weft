#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs the purpose erasure suite once per mutant in
# packages/core/test/db/purpose-erasure.mutants.ts and prints one line each:
# "caught", "SURVIVED" or "equivalent". Every mutant that is not equivalent
# must be caught. DATABASE_URL and PG_MAJOR name the server, as for test:db.
#
#   DATABASE_URL=postgres://user@127.0.0.1:5432/postgres PG_MAJOR=18 \
#     scripts/purpose-mutants.sh [name ...]

set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CORE="$ROOT/packages/core"
LIST="$CORE/test/db/purpose-erasure.mutants.ts"
: "${DATABASE_URL:?set DATABASE_URL}"
: "${PG_MAJOR:?set PG_MAJOR}"

# One line per mutant: its name, then "equivalent" when it cannot be caught.
table="$(cd "$CORE" && node -e '
  import("./test/db/purpose-erasure.mutants.ts").then(({ MUTANTS }) => {
    const wanted = process.argv.slice(1);
    for (const [name, mutant] of Object.entries(MUTANTS))
      if (wanted.length === 0 || wanted.includes(name))
        console.log([name, mutant.equivalent ? "equivalent" : "-",
          mutant.suite?.file ?? "test/db/purpose-erasure.db.test.ts", mutant.suite?.test ?? ""].join("\t"));
  });' "$@")"

survived=0
while IFS=$'\t' read -r name kind file only; do
  [ -n "$name" ] || continue
  if [ "$kind" = "equivalent" ]; then
    echo "equivalent $name"
    continue
  fi
  if output="$(cd "$CORE" && WEFT_PURPOSE_MUTANT="$name" WEFT_TEST_CLASS=db \
      npx vitest run --config ../../scripts/vitest.config.mjs \
      "$file" ${only:+-t "$only"} --reporter=dot 2>&1)"; then
    echo "SURVIVED $name"
    survived=$((survived + 1))
  elif grep -q "does not match" <<<"$output"; then
    # A fragment that is no longer in the function catches nothing.
    echo "BROKEN $name"
    survived=$((survived + 1))
  else
    echo "caught $name $(grep -m1 -oE '[0-9]+ failed' <<<"$output")"
  fi
done <<<"$table"
exit "$survived"
