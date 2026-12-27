#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Runs, for each mutant in packages/core/test/db/$MUTANT_SUITE.mutants.ts, the test it
# names, and prints one line. "caught" means that the assertion the mutant names is the one
# that failed. Any other end is not: "SURVIVED" (the test passed) or "BROKEN" (anything else,
# such as a time limit, a failed setup or another assertion). The whole suite runs first
# without a mutant and must pass. MUTANT_JOBS runs that many at once (each has its own
# database); MUTANT_TIMEOUT_MS raises the time limits.
#
#   DATABASE_URL=postgres://user@127.0.0.1:5432/postgres PG_MAJOR=18 \
#     scripts/record-mutants.sh [name ...]
#
# MUTANT_SUITE is record-permission (the default), checked-lines, larger-card, record-series,
# sheet-access, linked-records, older-entries, contact-handover, appointment,
# shop-agenda, opening-hours, conversation-queue, contact-details, collect-imported,
# receivables, site-key, address, site-booking, order-sheets, line-price,
# quote-discounts, whatsapp-opened, contact-mail, unrecorded-author,
# order-cancel, letter, web-reminders, unrecorded-sales, tax-included,
# balance-to-verify or unrecorded-original.

set -uo pipefail

CORE="$(cd "$(dirname "$0")/.." && pwd)/packages/core"
: "${DATABASE_URL:?set DATABASE_URL}"
: "${PG_MAJOR:?set PG_MAJOR}"
REPORTS="$(mktemp -d)"
trap 'rm -rf "$REPORTS"' EXIT
SUITE="${MUTANT_SUITE:-record-permission}"
export CORE REPORTS SUITE

suite() {
  (cd "$CORE" && WEFT_RECORD_MUTANT="$1" WEFT_TEST_CLASS=db \
    npx vitest run --config ../../scripts/vitest.config.mjs "test/db/$SUITE.db.test.ts" \
    --testTimeout="${MUTANT_TIMEOUT_MS:-60000}" --hookTimeout="${MUTANT_TIMEOUT_MS:-60000}" \
    "${@:2}" >/dev/null 2>&1)
}

one() {
  suite "$1" -t "$2" --reporter=json --outputFile="$REPORTS/$1.json"
  node -e '
    const [path, name, title, fails] = process.argv.slice(1);
    let verdict = "BROKEN";
    try {
      const report = JSON.parse(require("node:fs").readFileSync(path, "utf8"));
      const test = report.testResults.flatMap((file) => file.assertionResults).find((t) => t.title === title);
      const [why = ""] = test.failureMessages;
      if (test.status === "passed" && report.success) verdict = "SURVIVED";
      else if (why.startsWith(`AssertionError: ${fails}: `)) verdict = "caught";
    } catch {}
    console.log(`${verdict} ${name}`);
  ' "$REPORTS/$1.json" "$1" "$2" "$3"
}
export -f suite one

if ! suite ""; then
  echo "BROKEN the suite fails without a mutant" >&2
  exit 1
fi

results="$(cd "$CORE" && node -e '
  import(`./test/db/${process.env.SUITE}.mutants.ts`).then((suite) => {
    const mutants =
      suite.SIGNER_MUTANTS ?? suite.ORIGINAL_MUTANTS ?? suite.BALANCE_MUTANTS ?? suite.INCLUDED_MUTANTS ?? suite.SALES_MUTANTS ?? suite.AUTHOR_MUTANTS ?? suite.ORDER_CANCEL_MUTANTS ?? suite.LETTER_MUTANTS ?? suite.REMINDER_MUTANTS ?? suite.MAIL_MUTANTS ?? suite.WHATSAPP_MUTANTS ?? suite.DISCOUNT_MUTANTS ?? suite.PRICE_MUTANTS ?? suite.ORDER_SHEET_MUTANTS ?? suite.BOOKING_MUTANTS ?? suite.ADDRESS_MUTANTS ?? suite.KEY_MUTANTS ?? suite.RECEIVABLE_MUTANTS ?? suite.COLLECT_MUTANTS ?? suite.DETAILS_MUTANTS ?? suite.QUEUE_MUTANTS ?? suite.HOURS_MUTANTS ?? suite.SHOP_AGENDA_MUTANTS ?? suite.APPOINTMENT_MUTANTS ?? suite.HANDOVER_MUTANTS ?? suite.SHEET_MUTANTS ?? suite.CARD_MUTANTS ??
      suite.LINE_MUTANTS ?? suite.RECORD_MUTANTS;
    const wanted = process.argv.slice(1);
    for (const name of wanted) if (!mutants[name]) throw Error(`unknown mutant ${name}`);
    for (const [name, mutant] of Object.entries(mutants))
      if (wanted.length === 0 || wanted.includes(name))
        process.stdout.write([name, mutant.test, mutant.fails].join("\0") + "\0");
  });' "$@" | xargs -0 -n 3 -P "${MUTANT_JOBS:-1}" bash -c 'one "$1" "$2" "$3"' _ | tee /dev/stderr)"
[ -n "$results" ] && ! grep -qvE "^caught " <<<"$results"
