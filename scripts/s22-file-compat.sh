#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# An S22 web process and an S22 worker stay up when migration 0024 is applied
# on the database they are already using. 0024 creates the file objects and
# revokes them from public. It grants nothing, so a fresh S22 connection opened
# after the migration commits is still a connection S22 accepts. Grants land in
# 0025, which this script does not apply.
#
# The checkout that runs this script is the version under test. S22 is a
# detached worktree of the recorded pin, outside this repository. The recorded
# process ids are next and the worker, not a shell around them.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PIN="962feaa7aee28a5939efdb2d4799d54e86fca053"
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

redact() {
  if [ -n "$AUTH" ]; then
    sed -e "s/${AUTH}/[redacted]/g" -e "s/compat-not-a-secret/[redacted]/g"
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
    if ! alive "$WORKER_PID"; then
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

git -C "$ROOT" worktree add --detach "$WORKTREE" "$PIN"
(
  cd "$WORKTREE"
  pnpm install --frozen-lockfile
  pnpm --filter @weft/web build
)

AUTH="$(openssl rand -hex 32)"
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

NODE_ENV=production bash -c 'cd "$1/apps/web" && exec ./node_modules/.bin/next start --hostname 127.0.0.1 --port 3100' _ "$WORKTREE" >"$WEB_LOG" 2>&1 &
WEB_PID=$!
bash -c 'cd "$1/packages/core" && exec node src/cli.ts work --interval-ms=200' _ "$WORKTREE" >"$WORKER_LOG" 2>&1 &
WORKER_PID=$!

wait_for_stato "before migration 0024"

WEFT_MIGRATOR_DATABASE_URL="$MIGRATOR" node "$ROOT/packages/core/src/cli.ts" migrate --through=24
echo "migration 0024 applied"

(
  cd "$ROOT/packages/core"
  WEFT_COMPAT_ADMIN="$TARGET" node --input-type=module <<'EOF'
import pg from "pg";
const client = new pg.Client({ connectionString: process.env.WEFT_COMPAT_ADMIN });
await client.connect();
const roles = ["weft_runtime", "weft_jobs"];
const live = await client.query(
  `select usename
     from pg_stat_activity
    where datname = current_database()
      and usename = any($1::text[])
      and pid <> pg_backend_pid()`,
  [roles],
);
const names = new Set(live.rows.map((row) => row.usename));
if (!names.has("weft_runtime") || !names.has("weft_jobs")) {
  throw new Error("no live runtime or jobs backend to replace");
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

contacts="$(status_of "${BASE}/contacts")"
case "$contacts" in
  "" | 000 | 5*)
    echo "contacts answered ${contacts:-000}"
    exit 1
    ;;
esac
echo "contacts answered ${contacts}"

(
  cd "$WORKTREE/packages/core"
  node src/cli.ts enqueue-ping
)
echo "enqueue-ping exited 0"

sleep 2
if ! alive "$WEB_PID" || ! alive "$WORKER_PID"; then
  echo "a process exited after the fresh connection"
  exit 1
fi
echo "web and worker are still running"
