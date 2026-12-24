#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs, for each mutant in packages/core/test/db/record-permission.mutants.ts, the test it
# names, and prints one line. "caught" means that this test ran and failed. Any other end is
# not: "SURVIVED" (it passed), "TIMEOUT", or "BROKEN" (it did not run, the mutant does not
# install, the database is not there). The same tests run first without a mutant and must
# pass. MUTANT_JOBS runs that many at once (each run has its own database);
# MUTANT_TIMEOUT_MS raises the time limits.
#
#   DATABASE_URL=postgres://user@127.0.0.1:5432/postgres PG_MAJOR=18 \
#     scripts/record-mutants.sh [name ...]

set -uo pipefail

CORE="$(cd "$(dirname "$0")/.." && pwd)/packages/core"
: "${DATABASE_URL:?set DATABASE_URL}"
: "${PG_MAJOR:?set PG_MAJOR}"
REPORTS="$(mktemp -d)"
trap 'rm -rf "$REPORTS"' EXIT
export CORE REPORTS

one() {
  local name="$1" file="$2" title="$3" pattern mutant="$1"
  [ "$name" = "without-mutant-$file" ] && mutant=""
  # The title is a pattern for -t: its special characters are escaped.
  pattern="$(sed 's/[][().*+?^$|{}\\]/\\&/g' <<<"$title")"
  [ "$title" = . ] && pattern=.
  (cd "$CORE" && WEFT_RECORD_MUTANT="$mutant" WEFT_TEST_CLASS=db \
    npx vitest run --config ../../scripts/vitest.config.mjs "test/db/$file.db.test.ts" -t "$pattern" \
    --reporter=json --outputFile="$REPORTS/$name.json" --testTimeout="${MUTANT_TIMEOUT_MS:-60000}" \
    --hookTimeout="${MUTANT_TIMEOUT_MS:-60000}" >/dev/null 2>&1)
  node -e '
    const [path, name, title, mutant] = process.argv.slice(1);
    let verdict = "BROKEN";
    try {
      const report = JSON.parse(require("node:fs").readFileSync(path, "utf8"));
      const tests = report.testResults.flatMap((file) => file.assertionResults);
      const wanted = mutant === "" && title === "." ? tests : tests.filter((test) => test.title === title);
      const failures = wanted.filter((test) => test.status === "failed");
      const why = failures.flatMap((test) => test.failureMessages).join("\n");
      if (/timed out/.test(why)) verdict = "TIMEOUT";
      else if (/mutant \S+ does not|ECONNREFUSED|ECONNRESET|too many clients|starting up|shutting down/.test(why))
        verdict = "BROKEN";
      else if (failures.length > 0) verdict = "caught";
      else if (report.success && wanted.some((test) => test.status === "passed")) verdict = "SURVIVED";
    } catch {}
    console.log(`${verdict} ${name}`);
  ' "$REPORTS/$name.json" "$name" "$title" "$mutant"
}
export -f one

run() { xargs -0 -n 3 -P "${MUTANT_JOBS:-1}" bash -c 'one "$1" "$2" "$3"' _ | tee /dev/stderr; }

# Without a mutant every one of these tests passes, or a failure below would mean nothing.
clean="$(printf '%s\0' without-mutant-record-permission record-permission . \
  without-mutant-letter letter "freezes purchase choices and issues one preview per supplier line, bound to both people" | run)"
[ "$(grep -c '^SURVIVED ' <<<"$clean")" = 2 ] || exit 1

results="$(cd "$CORE" && node -e '
  import("./test/db/record-permission.mutants.ts").then(({ RECORD_MUTANTS }) => {
    const wanted = process.argv.slice(1);
    for (const name of wanted) if (!RECORD_MUTANTS[name]) throw Error(`unknown mutant ${name}`);
    for (const [name, mutant] of Object.entries(RECORD_MUTANTS))
      if (wanted.length === 0 || wanted.includes(name))
        process.stdout.write([name, mutant.file, mutant.test].join("\0") + "\0");
  });' "$@" | run)"
[ -n "$results" ] && ! grep -qvE "^caught " <<<"$results"
