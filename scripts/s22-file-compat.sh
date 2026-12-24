#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# An S22 web process and an S22 worker stay up when migration 0024 is applied
# on the database they are already using. 0024 creates the file objects and
# revokes them from public. It grants nothing, so a fresh S22 connection opened
# after the migration commits is still a connection S22 accepts. Replace both
# processes before granting access in 0025. The app under test refuses that old
# database and says so, then exercises the upload once the migrations are in.
#
# The checkout that runs this script is the version under test. S22 is a
# detached worktree of the recorded pin, outside this repository. The recorded
# process ids are next and the worker, not a shell around them.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# S22 as merged on main (the parent of the S23 merge), so the pin stays in
# the history of every checkout. Its packages and app match the earlier pin.
PIN="52bb19b210d61c81ff980acf631584d0d474dae0"
DB="weft_s22compat"
COMPANY="11111111-1111-4111-8111-111111111111"
BASE="http://127.0.0.1:3100"
PORT="5432"

ADMIN="postgres://postgres@127.0.0.1:${PORT}/postgres"
TARGET="postgres://postgres@127.0.0.1:${PORT}/${DB}"
RUNTIME="postgres://weft_runtime@127.0.0.1:${PORT}/${DB}"
BUSINESS="postgres://weft_business@127.0.0.1:${PORT}/${DB}"
JOBS="postgres://weft_jobs@127.0.0.1:${PORT}/${DB}"
INDEXER="postgres://weft_indexer@127.0.0.1:${PORT}/${DB}"
MIGRATOR="postgres://weft_migrator@127.0.0.1:${PORT}/${DB}"

PARENT="$(mktemp -d)"
WORKTREE="${PARENT}/s22"
WEB_LOG="$(mktemp)"
WORKER_LOG="$(mktemp)"
WEB_PID=""
WORKER_PID=""
AUTH=""
PASSWORD=""

redact() {
  if [ -n "$AUTH" ]; then
    sed -e "s/${AUTH}/[redacted]/g" -e "s/${PASSWORD}/[redacted]/g" -e "s/compat-not-a-secret/[redacted]/g"
  else
    sed -e "s/compat-not-a-secret/[redacted]/g"
  fi
}

dump_logs() {
  echo "last lines of the web log:"
  if [ -f "$WEB_LOG" ]; then
    tail -n 40 "$WEB_LOG" | redact || true
  fi
  echo "last lines of the worker log:"
  if [ -f "$WORKER_LOG" ]; then
    tail -n 40 "$WORKER_LOG" | redact || true
  fi
}

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    dump_logs
  fi
  if [ -n "$WEB_PID" ]; then
    kill "$WEB_PID" 2>/dev/null || true
    wait "$WEB_PID" 2>/dev/null || true
  fi
  if [ -n "$WORKER_PID" ]; then
    kill "$WORKER_PID" 2>/dev/null || true
    wait "$WORKER_PID" 2>/dev/null || true
  fi
  if [ -d "$WORKTREE" ]; then
    git -C "$ROOT" worktree remove --force "$WORKTREE" 2>/dev/null || rm -rf "$WORKTREE"
  fi
  rm -rf "$PARENT"
  rm -f "$WEB_LOG" "$WORKER_LOG"
  exit "$status"
}
trap cleanup EXIT

alive() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null
}

status_of() {
  curl -s -o /dev/null -w "%{http_code}" --max-time 5 "$1" || true
}

wait_for_stato() {
  local label="$1"
  local attempt code
  for attempt in $(seq 1 90); do
    if ! alive "$WEB_PID"; then
      echo "the web process exited during ${label}"
      exit 1
    fi
    if [ -n "$WORKER_PID" ] && ! alive "$WORKER_PID"; then
      echo "the worker exited during ${label}"
      exit 1
    fi
    code="$(status_of "${BASE}/stato")"
    if [ "$code" = "200" ]; then
      echo "${label}: /stato 200"
      return 0
    fi
    sleep 1
  done
  echo "${label}: /stato did not answer 200"
  exit 1
}

cd "$ROOT"
WEFT_ADMIN_DATABASE_URL="$ADMIN" WEFT_DATABASE_NAME="$DB" pnpm db:provision
WEFT_MIGRATOR_DATABASE_URL="$MIGRATOR" node packages/core/src/cli.ts migrate --through=23
WEFT_DATABASE_URL="$RUNTIME" WEFT_COMPANY_ID="$COMPANY" node packages/core/src/cli.ts load-fixture
pnpm --filter @weft/web build

git -C "$ROOT" worktree add --detach "$WORKTREE" "$PIN"
(
  cd "$WORKTREE"
  pnpm install --frozen-lockfile
  pnpm --filter @weft/web build
)

AUTH="$(openssl rand -hex 32)"
PASSWORD="$(openssl rand -hex 16)"
export WEFT_FILE_ROOT="$PARENT/files"
export WEFT_DATABASE_URL="$RUNTIME"
export WEFT_BUSINESS_DATABASE_URL="$BUSINESS"
export WEFT_JOBS_DATABASE_URL="$JOBS"
export WEFT_INDEXER_DATABASE_URL="$INDEXER"
export WEFT_COMPANY_ID="$COMPANY"
export WEFT_AUTH_SECRET="$AUTH"
export WEFT_BASE_URL="$BASE"
export WEFT_SMTP_HOST="127.0.0.1"
export WEFT_SMTP_PORT="2525"
export WEFT_SMTP_USER="compat"
export WEFT_SMTP_PASSWORD="compat-not-a-secret"
export WEFT_SMTP_FROM="compat@example.test"
export WEFT_MAIL_ALLOWLIST=""

# Seed an ordinary salesperson with a real Better Auth password. The HTTP
# request below makes the compiled app use both validated pools.
CONTACT="$(
  cd "$ROOT/apps/web"
  WEFT_COMPAT_PASSWORD="$PASSWORD" node --input-type=module <<'EOF'
import { hashPassword } from "better-auth/crypto";
import {
  createPool, createOwner, issueInstallCode, createPerson, createSite,
  setPersonRoles, setPersonSites, readRoles, createContact, RUNTIME_ROLE, BUSINESS_ROLE,
} from "@weft/core";
import { openFullSession } from "@weft/core/testing";
import pg from "pg";
const company = process.env.WEFT_COMPANY_ID;
const runtime = createPool(process.env.WEFT_DATABASE_URL, { role: RUNTIME_ROLE, behind: true });
const business = createPool(process.env.WEFT_BUSINESS_DATABASE_URL, { role: BUSINESS_ROLE, behind: true });
const hash = () => hashPassword(process.env.WEFT_COMPAT_PASSWORD);
const code = await issueInstallCode(runtime, company);
const ownerId = await createOwner(runtime, company, {
  code, name: "Owner", email: "owner-rollout@example.test",
}, hash);
const adminUrl = new URL(process.env.WEFT_DATABASE_URL);
adminUrl.username = "postgres";
const ownerSession = await openFullSession({ adminUrl: adminUrl.href }, ownerId);
const owner = { kind: "user", id: ownerId, credential: { kind: "web", session: ownerSession } };
const siteId = await createSite(business, company, owner, "Rollout site");
const seller = await createPerson(business, company, owner, {
  name: "Seller", email: "seller-rollout@example.test",
}, hash);
const sales = (await readRoles(business, company, owner)).find((role) => role.readyKey === "sales");
if (!sales) throw new Error("no sales role");
await setPersonRoles(business, company, owner, seller, [sales.id]);
await setPersonSites(business, company, owner, seller, [siteId]);
const contact = await createContact(business, company, owner, {
  kind: "person", name: "Rollout Contact", siteId,
});
const admin = new pg.Client({ connectionString: adminUrl.href });
await admin.connect();
try {
  await admin.query("update weft.contacts set assignee = $1 where id = $2", [seller, contact]);
} finally {
  await admin.end();
}
await Promise.all([runtime.end(), business.end()]);
process.stdout.write(contact);
EOF
)"
[[ "$CONTACT" =~ ^[0-9a-f-]{36}$ ]]

sign_in() {
  local code
  code="$(curl -sS --max-time 10 -o /dev/null -c "$PARENT/cookies" -w '%{http_code}' \
    -H "Origin: $BASE" -H 'Content-Type: application/json' --data-binary @- \
    "$BASE/api/auth/sign-in/email" <<EOF
{"email":"seller-rollout@example.test","password":"$PASSWORD"}
EOF
)"
  test "$code" = 200
}

read_contact() {
  local code
  for attempt in $(seq 1 10); do
    code="$(curl -sS --max-time 10 -b "$PARENT/cookies" -H 'Accept-Language: en' \
      -o "$PARENT/contact.html" -w '%{http_code}' "$BASE/contacts/$CONTACT")"
    if [ "$code" = 200 ] && grep -q 'Rollout Contact' "$PARENT/contact.html"; then return 0; fi
    sleep 1
  done
  echo "authenticated contact request failed ($code)"
  return 1
}

NODE_ENV=production bash -c 'cd "$1/apps/web" && exec ./node_modules/.bin/next start --hostname 127.0.0.1 --port 3100' _ "$WORKTREE" >"$WEB_LOG" 2>&1 &
WEB_PID=$!
bash -c 'cd "$1/packages/core" && exec node src/cli.ts work --interval-ms=200' _ "$WORKTREE" >"$WORKER_LOG" 2>&1 &
WORKER_PID=$!

wait_for_stato "before migration 0024"
sign_in
read_contact

WEFT_MIGRATOR_DATABASE_URL="$MIGRATOR" node "$ROOT/packages/core/src/cli.ts" migrate --through=24
echo "migration 0024 applied"

(
  cd "$ROOT/packages/core"
  WEFT_COMPAT_ADMIN="$TARGET" node --input-type=module <<'EOF'
import pg from "pg";
const client = new pg.Client({ connectionString: process.env.WEFT_COMPAT_ADMIN });
await client.connect();
const roles = ["weft_runtime", "weft_business", "weft_jobs"];
const live = await client.query(
  `select usename
     from pg_stat_activity
    where datname = current_database()
      and usename = any($1::text[])
      and pid <> pg_backend_pid()`,
  [roles],
);
const names = new Set(live.rows.map((row) => row.usename));
if (roles.some((role) => !names.has(role))) {
  throw new Error("a runtime, business or jobs backend is missing");
}
const gone = await client.query(
  `select pg_terminate_backend(pid)
     from pg_stat_activity
    where datname = current_database()
      and usename = any($1::text[])
      and pid <> pg_backend_pid()`,
  [roles],
);
console.log(`terminated ${gone.rowCount} backends`);
await client.end();
EOF
)

wait_for_stato "after migration 0024"

read_contact

ping_count() {
  psql "$TARGET" -Atqc 'select count(*) from weft.pings'
}
before="$(ping_count)"
(cd "$WORKTREE/packages/core" && node src/cli.ts enqueue-ping)
for attempt in $(seq 1 15); do
  if [ "$(ping_count)" -gt "$before" ]; then break; fi
  sleep 1
done
test "$(ping_count)" -gt "$before"

kill "$WORKER_PID" "$WEB_PID"
wait "$WORKER_PID" || true
wait "$WEB_PID" || true
WORKER_PID=""
WEB_PID=""

NODE_ENV=production PORT=3100 bash -c 'cd "$1/apps/web" && exec node server.ts' _ "$ROOT" >"$WEB_LOG" 2>&1 &
WEB_PID=$!
wait_for_stato "this app before its migrations"
# The database is behind this app: it says so and serves no page with data.
curl -sS --max-time 10 -H 'Accept-Language: en' -o "$PARENT/stato.html" "$BASE/stato"
grep -q 'The database is behind this version of Weft' "$PARENT/stato.html"
curl -sS --max-time 10 -b "$PARENT/cookies" -o "$PARENT/contact.html" "$BASE/contacts/$CONTACT"
if grep -q 'Rollout Contact' "$PARENT/contact.html"; then
  echo "the app served a contact from a database behind its version"
  exit 1
fi

printf '%s\n' '%PDF-1.4' '% Rollout fixture' >"$PARENT/check.pdf"
post_upload() {
  curl -sS --max-time 10 -b "$PARENT/cookies" -D "$PARENT/upload.headers" -o /dev/null \
    -w '%{http_code}' -H "Origin: $BASE" -F "file=@$PARENT/check.pdf;type=application/pdf" \
    "$BASE/contacts/$CONTACT/files"
}
test ! -e "$WEFT_FILE_ROOT"

WEFT_MIGRATOR_DATABASE_URL="$MIGRATOR" node "$ROOT/packages/core/src/cli.ts" migrate
# The same process serves again, without a restart.
read_contact
grep -q 'id="contact-file"' "$PARENT/contact.html"
test "$(post_upload)" = 303
grep -qi 'done=attached' "$PARENT/upload.headers"
read_contact
grep -q 'check.pdf' "$PARENT/contact.html"

before="$(ping_count)"
NODE_ENV=production bash -c 'cd "$1/packages/core" && exec node src/cli.ts work --interval-ms=200' _ "$ROOT" >"$WORKER_LOG" 2>&1 &
WORKER_PID=$!
(cd "$ROOT/packages/core" && node src/cli.ts enqueue-ping)
for attempt in $(seq 1 15); do
  if [ "$(ping_count)" -gt "$before" ]; then break; fi
  sleep 1
done
test "$(ping_count)" -gt "$before"
echo "S22 reconnected at 0024. This app refused the old database, then served an authenticated upload and processed jobs after the migrations"
