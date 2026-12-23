#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Run in the disposable database harness, serially. Pass keys to select rows.
set -euo pipefail
: "${DATABASE_URL:?set DATABASE_URL for the test server}"
cd "$(dirname "$0")/../packages/core"
keys="$(node --input-type=module -e '
  import { guards } from "./test/db/document.mutants.ts";
  const wanted = process.argv.slice(1);
  for (const key of wanted.length ? wanted : Object.keys(guards)) {
    if (!Object.hasOwn(guards, key)) throw Error("Unknown mutant " + key);
    console.log(key);
  }' "$@")"
failed=0
while read -r key; do
  if output="$(WEFT_DOCUMENT_MUTANT="$key" WEFT_TEST_CLASS=db pnpm exec vitest run \
      --config ../../scripts/vitest.config.mjs test/db/letter.db.test.ts \
      -t 'freezes purchase choices' --hookTimeout=120000 --testTimeout=60000 2>&1)"; then
    echo "SURVIVED $key"
  elif grep -q 'AssertionError:' <<<"$output"; then
    echo "caught $key"
    continue
  else
    echo "BROKEN $key" >&2
    tail -30 <<<"$output" >&2
  fi
  failed=1
done <<<"$keys"
exit "$failed"
