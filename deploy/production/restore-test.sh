#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Only on an empty, disposable CI runner. Drop only the project this test created.
# Links, codes and the secret of the review go to private files, never to the log.
#   restore-test.sh RELEASE POSTGRES_IMAGE NODE
set -euo pipefail
trap 'echo "failed on line $LINENO" >&2' ERR
test "${GITHUB_ACTIONS:-}" = true
test -z "$(docker ps -aq --filter label=com.docker.compose.project=weft)"
test -z "$(docker volume ls -q --filter name=^weft_)"
export WEFT_RELEASE=$1 WEFT_SITE_ADDRESS=weft.example.org WEFT_EDGE_TLS=internal
export WEFT_COMPANY_NAME=Sample
node=$3
docker compose version
root=$(mktemp -d /root/recovery-XXXXXX)
export WEFT_HOME=$root/settings WEFT_BACKUPS=$root/archives WEFT_HEADS=$root/witness
target=$root/target.sock
mkdir -m 700 "$WEFT_HOME" "$WEFT_BACKUPS" "$WEFT_HEADS" "$root/drill"
dc() {
  docker compose -p weft --env-file "$WEFT_HOME/weft.env" -f "$WEFT_HOME/compose.yaml" \
    -f "$WEFT_HOME/compose.override.yaml" "$@"
}
cleanup() {
  if test -n "${daemon:-}"; then
    DOCKER_HOST=unix://$target docker ps -aq | DOCKER_HOST=unix://$target xargs -r docker rm -f >/dev/null || true
    kill "$daemon" && wait "$daemon" || true
  fi
  ip netns del weft-drill 2>/dev/null || true
  rm -f /usr/local/bin/docker
  deploy/production/isolate.sh off || true
  if test -f "$WEFT_HOME/compose.override.yaml"; then dc down -v; fi
  for path in "$WEFT_BACKUPS" "$WEFT_HEADS" "$root/continuous"; do
    if mountpoint -q "$path"; then umount "$path"; fi
  done
  rm -rf -- "$root" || true
}
trap cleanup EXIT
for path in "$WEFT_BACKUPS" "$WEFT_HEADS"; do mount -t tmpfs -o mode=0700,size=256m tmpfs "$path"; done
server() { ${inside:-} python3 -B deploy/production/server.py "$@"; }
sql() { dc exec -T db psql -U postgres -XAtq -v ON_ERROR_STOP=1 -d weft; }
closed() {
  test "$(dc ps --services --status running)" = db
  test "$(echo "select count(*) from pg_roles where rolname like 'weft_%' and rolname <> 'weft_migrator' and rolcanlogin" | sql)" = 0
}
running() { dc ps --services --status running | sort | xargs; }
all='app db edge mcp retain work' web='app db edge retain'
logins() { echo "select string_agg(rolname,' ' order by rolname) from pg_roles where rolname like 'weft_%' and rolcanlogin" | sql; }
shows() {
  local text=$1 out
  shift
  out=$(server "$@")
  printf '%s\n' "$out"
  [[ $out == *"$text"* ]]
}
# The exact reason, so another failure never looks like the refusal.
fails() {
  local why=$1 out
  shift
  if out=$("$@" 2>&1); then echo "not refused: $*" >&2; exit 1; fi
  if [[ $out != *"Weft refused: "*"$why"* ]]; then echo "refused for another reason: $*: $out" >&2; exit 1; fi
}
refused() { fails "$1" server "${@:2}" </dev/null; }
# No public port, DNS, ACME, provider or outbound network. This runner reaches
# the edge on its bridge. Every fresh target writes its files again.
offline() {
  sed -i '/^  edge:$/a\    ports: !reset []' "$WEFT_HOME/compose.override.yaml"
  printf 'networks:\n  public:\n    internal: true\n' >>"$WEFT_HOME/compose.override.yaml"
}
isolation() { ${inside:-} deploy/production/isolate.sh "$@"; }
edge() { docker inspect -f '{{(index .NetworkSettings.Networks "weft_public").IPAddress}}' "$(dc ps -q edge)"; }
# A person in a real browser. The JSON of the secrets goes to its stdin.
browser() { "$node" deploy/production/restore-browser.mjs "$1" "$(edge)" "$root/session.json"; }
secret() { tr -d '\r' <"$1" | sed -nE "s/$2/\1/p" | tail -1; }
fresh_link() { secret "$1" '^(https:\/\/weft\.example\.org\/reset-password#token=wpr_[A-Za-z0-9_-]{43})$'; }
# Every route of the application, by its files, and one that nobody wrote.
routes() {
  find apps/web/app \( -name page.tsx -o -name route.ts -o -name route.tsx \) -printf '/%P\n' |
    sed -E 's|/[^/]*$||; s|/\([^)]*\)||g; s|\[[^]]*\]|sample|g; s|^$|/|' | sort -u
  printf '%s\n' /mcp /.well-known/oauth-protected-resource/mcp /api/auth/sign-in/email /_next/static/sample \
    "/$(head -c 9 /dev/urandom | base64 | tr '+/' ab)"
}
# The status and the size of an answer. Its headers and its body stay in files.
ask() {
  : >"$root/headers"
  curl -s --cacert "$root/authority" --resolve "*:443:$address" --resolve "*:80:$address" --max-time 20 \
    -D "$root/headers" -o "$root/body" -w '%{http_code} %{size_download}\n' "$@" || true
}
# The edge adds Via to what the app answered. Without the secret nothing has it.
stopped() {
  local want=$1 got
  shift
  got=$(ask "$@")
  if test "$got" != "$want" || grep -qi '^via:' "$root/headers"; then echo "$got, not $want: $*" >&2; exit 1; fi
}
gated() {
  local path address count=0 site=https://weft.example.org peer
  address=$(edge)
  dc cp edge:/data/caddy/pki/authorities/local/root.crt "$root/authority" >/dev/null
  while read -r path; do
    for method in GET POST; do stopped '401 0' -X "$method" "$site$path"; done
    count=$((count + 1))
  done < <(routes)
  test "$count" -gt 70
  stopped '401 0' -u review:sample "$site/sign-in"
  printf 'user = "review:%s"\n' "$gate" >"$root/curl"
  [[ $(ask -K "$root/curl" "$site/sign-in") == '200 '[1-9]* ]]
  grep -qi '^via:' "$root/headers"
  # Ways around it: methods, an upgrade, odd paths, other names, other headers.
  stopped '401 0' -I "$site/sign-in"
  for method in PUT PATCH DELETE OPTIONS TRACE PROPFIND SAMPLE; do stopped '401 0' -X "$method" "$site/sign-in"; done
  stopped '401 0' --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: c2FtcGxlc2FtcGxlc2FtcA==' "$site/"
  for path in // //sign-in /%2e%2e/sign-in /../sign-in /./sign-in /%73ign-in /sign-in%00 /sign-in%2f.. '/;/sign-in' \
    '/sign-in?x=/ready' /ready '/\sign-in' /%0d%0asample /_next/static/../../sign-in; do
    stopped '401 0' --path-as-is "$site$path"
  done
  for header in 'Authorization: Bearer sample' 'Authorization: Basic cmV2aWV3Og==' 'X-Weft-Edge-Secret: sample' \
    'X-Forwarded-For: 127.0.0.1' 'X-Original-URL: /ready' 'Next-Action: sample'; do
    stopped '401 0' -H "$header" "$site/sign-in"
  done
  # Another name finds an empty edge, or no certificate. HTTP only redirects.
  stopped '200 0' -H 'Host: other.example.org' "$site/sign-in"
  stopped '200 0' --http1.1 --request-target http://app:3000/sign-in "$site/"
  stopped '000 0' -k https://other.example.org/sign-in
  for path in /sign-in /api/auth/sign-in/email; do stopped '308 0' -X POST "http://weft.example.org$path"; done
  grep -qi '^location: https://weft.example.org/' "$root/headers"
  # The application has no port of its own and no network with a way out. It
  # answers nothing without the secret of the edge, to this machine and to a
  # container beside it, and other containers do not reach it.
  test "$(docker inspect -f '{{json .HostConfig.PortBindings}} {{range $name, $_ := .NetworkSettings.Networks}}{{$name}}{{end}}' \
    "$(dc ps -q app)")" = '{} weft_internal'
  test "$(docker network inspect -f '{{.Internal}}' weft_internal)" = true
  peer=http://$(docker inspect -f '{{.NetworkSettings.Networks.weft_internal.IPAddress}}' "$(dc ps -q app)"):3000
  for path in / /sign-in /api/auth/sign-in/email /stato; do
    for method in GET POST; do stopped '403 0' -X "$method" -H 'X-Weft-Edge-Secret: sample' "$peer$path"; done
  done
  docker network create beside >/dev/null
  for network in 'weft_internal 403 0' 'weft_public closed' 'beside closed'; do
    test "${network#* }" = "$(docker run --rm --network "${network%% *}" --entrypoint node "weft-app:$WEFT_RELEASE" -e '
      fetch(process.argv[1], { signal: AbortSignal.timeout(5000) }).then(async (answer) =>
        console.log(answer.status, (await answer.text()).length), () => console.log("closed"))' "$peer/sign-in")"
  done
  docker network rm beside >/dev/null
  echo "$count routes closed without the secret"
}
# The real command runs or not, and its answer is lost.
breaks() {
  printf '#!/bin/sh\ncase "$*" in *"recovery.mjs %s"*) %s exit 1 ;; esac\nexec /usr/bin/docker "$@"\n' \
    "$1" "${2:-}" >/usr/local/bin/docker
  chmod 755 /usr/local/bin/docker
}
# The answers of a person at a terminal, one per line.
person() { ${inside:-} script -qec "python3 -B deploy/production/server.py $*" /dev/null; }
server init
sed -i "s|^WEFT_POSTGRES_IMAGE=.*|WEFT_POSTGRES_IMAGE=postgres:$2|" "$WEFT_HOME/weft.env"
server install
closed
# Exercise deliberate opening on the blank source only.
dc down
offline
dc up -d --wait db
person open --allow-delivery </dev/null
test "$(running)" = "$all"
# No container can gain privileges. Only the database writes to its own image layer.
test "$(dc ps -q | xargs docker inspect -f '{{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}} {{if .HostConfig.PidsLimit}}limited{{end}}' | sort -u)" = \
  '[ALL] [no-new-privileges:true] limited'
test "$(dc ps -q | xargs docker inspect -f '{{if not .HostConfig.ReadonlyRootfs}}{{index .Config.Labels "com.docker.compose.service"}}{{end}}' | xargs)" = db
# An assistant service that cannot sign in to the database is not healthy.
health() { docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q mcp)"; }
test "$(health)" = healthy
echo 'alter role weft_assistant nologin' | sql
for _ in {1..90}; do
  if test "$(health)" = unhealthy; then break; fi
  sleep 1
done
test "$(health)" = unhealthy
echo 'alter role weft_assistant login' | sql
server sync
# The first owner comes in through the page, and keeps a session.
password=$(openssl rand -hex 16)
docker exec -t -w /srv/weft/packages/core "$(dc ps -q app)" node src/cli.ts install-code >"$root/code"
code=$(secret "$root/code" '^  ([0-9A-Z]{5}(-[0-9A-Z]{5}){4})$')
test -n "$code"
printf '{"password":"%s","code":"%s"}' "$password" "$code" | browser setup
server seal
closed
company=$(echo 'select id from weft.companies' | sql)
sql <<SQL
set weft.company_id='$company';
insert into weft_auth.users(name,email) values ('Second','second@example.org'),
 ('Gone','gone@example.org'),('Colleague','colleague@example.org');
insert into weft_auth.accounts(user_id,account_id,provider_id,password) select id,id::text,'credential','old'
 from weft_auth.users where name<>'Operator';
insert into weft.user_roles(company_id,user_id,role_id) select '$company',u.id,r.id from weft_auth.users u,weft.roles r
 where u.name='Second' and r.ready_key='owner';
insert into weft.sites(company_id,name) values ('$company','Sample');
insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by)
 select '$company',gen_random_uuid(),'person',label,s.id,u.id,u.id from weft_auth.users u,
 weft.sites s,unnest(array['erase','keep','hold']) label where u.name='Operator';
insert into weft.files(company_id,contact_id,sha256,byte_size,media_type,display_name,added_by,published_at)
 select company_id,id,sha256(name::bytea),length(name),'image/png','sample.png',assignee,now() from weft.contacts where name<>'hold';
-- A person who changed number twice. Weft remembers all three.
insert into weft.contact_channels(company_id,contact_id,kind,value)
 select company_id,id,'phone','+390000000002' from weft.contacts where name='keep';
update weft.contact_channels set value='+390000000005';
update weft.contact_channels set value='+390000000003';
-- Work that waited, and may have been done after the backup.
insert into weft.jobs(company_id,kind,payload,state) values ('$company','sample.outside','{}','queued');
insert into weft.external_effects(company_id,effect_key,payload,idempotency_key,state)
 values ('$company','sample.outside','{"template":"sample"}','sample','pending');
-- Normal states of a healthy company: a request that waits for a person, an
-- erasure in progress, an upload whose bytes never arrived.
select weft.replay_right(gen_random_uuid(),1,5,id) from weft.contacts where name='hold';
insert into weft.plugins(company_id,plugin_id,manifest,state)
 values ('$company','com.example.sample','{"id":"com.example.sample"}','disabled');
insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status)
 select p.company_id,c.id,p.id,'Sample','sample','owner','queued' from weft.plugins p,weft.contacts c where c.name='keep';
insert into weft.files(company_id,contact_id,sha256,byte_size,media_type,display_name,added_by)
 select company_id,id,sha256('half'),4,'image/png','half.png',assignee from weft.contacts where name='keep';
insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,consent_purpose,bindings)
 select company_id,gen_random_uuid(),'consent','image/png','sample.png','x',sha256('x'::bytea),purpose,
 jsonb_build_object(id::text,jsonb_build_object('state',state))
 from weft.contacts cross join (values ('archive','11111111-1111-4111-8111-111111111111'),
 ('other','22222222-2222-4222-8222-222222222222')) p(purpose,state) where name='keep';
SQL
objects() { docker volume inspect -f '{{.Mountpoint}}' weft_file_objects; }
for text in erase keep; do
  printf '%s' "$text" >"$(objects)/$company/$(printf '%s' "$text" | sha256sum | cut -d' ' -f1)"
done
# The settings of outside services, as the guide writes them.
cat >>"$WEFT_HOME/weft.env" <<'END'
WEFT_SMTP_HOST=smtp.example.org
WEFT_SMTP_PORT=465
WEFT_SMTP_USER=sample
WEFT_SMTP_PASSWORD=sample
WEFT_SMTP_FROM=weft@example.org
WEFT_MAIL_ALLOWLIST=operator@example.org
END
# A second owner has a link that nobody used yet.
echo second@example.org | person owner >"$root/link"
old_link=$(fresh_link "$root/link")
test -n "$old_link"
shows '2 privacy request(s) wait' backup
file=$(basename "$WEFT_BACKUPS"/*.weft)
# Exercise the exact replay functions before taking down the source. Keep
# each mutant in a rolled-back transaction. Both still append the journal.
replay_case() {
  sql <<SQL
begin;
set weft.company_id='$company';
select replace(pg_get_functiondef('weft.replay_right_before_purpose(uuid,bigint,integer,uuid)'::regprocedure),
  '$1', '$2') \gexec
do \$\$
begin
  perform weft.replay_right(gen_random_uuid(),2,1,id) from weft.contacts where name='erase';
  perform weft.replay_right(gen_random_uuid(),3,3,'11111111-1111-4111-8111-111111111111');
end \$\$;
select exists(select from weft.contacts where erased_at is not null),
  exists(select from weft.private_assets where consent_purpose='archive' and revoked_at is not null);
$3;
SQL
}
test "$(replay_case 'if op=1 then' 'if op=1 then return true;' rollback)" = 'f|t'
test "$(replay_case 'perform weft.withdraw_evidence(item,op=4);' 'null;' rollback)" = 't|f'
test "$(replay_case 'if op=1 then' 'if op=1 then' commit)" = 't|t'
sql <<SQL
set weft.company_id='$company';
update weft_auth.users set deactivated_at=now(),credential_version=credential_version+1 where name='Gone';
insert into weft.wa_oppositions(company_id,identity_key,manual,stopped,changed)
 values ('$company',weft.wa_key('$company','p:390000000001'),false,true,1),
 ('$company',weft.wa_key('$company','p:390000000002'),false,true,1);
SQL
# What every restored copy must show, whatever the archive held. The people named
# here may be admitted again. Everybody else was dismissed for good.
number=${file#"$company-"}
decided() {
  closed
  test "$(echo "select count(*) from weft.contacts where erased_at is not null" | sql)" = 1
  test "$(echo "select consent_purpose from weft.private_assets where revoked_at is null" | sql)" = other
  test "$(echo "select count(*) from weft_auth.users where deactivated_at is null" | sql)" = 0
  test "$(echo "select count(*) from weft_auth.sessions" | sql)" = 0
  test "$(echo "select name from weft_auth.users where deactivated_at='infinity' order by name" | sql | xargs)" = "$1"
  test "$(echo "select obj_description('weft_meta'::regnamespace)" | sql)" = review
  # STOP reaches every number of that person, and nobody else.
  test "$(echo "select string_agg(right(n,1),'' order by n) from unnest(array['390000000001','390000000002',
    '390000000003','390000000004','390000000005']) n where weft.wa_opposed('$company','p:'||n)" | sql)" = 1235
  test "$(printf '%s\n' "set weft.company_id='$company';" \
    "select name from weft.contacts where weft.rights_pending(id)" | sql)" = hold
  test "$(echo "select status from weft.purpose_erasures" | sql)" = queued
  test "$(echo 'select count(*) from weft.files' | sql)" = 2
  # PostgreSQL measured every table, the empty ones too, before anybody came in.
  test "$(echo "select count(*) from pg_class where relkind='r' and reltuples<0
    and relnamespace in ('weft'::regnamespace,'weft_auth'::regnamespace)" | sql)" = 0
  test "$(ls -A "$(objects)/$company" | wc -l)" = 1
  test "$(cat "$(objects)/$company/"*)" = keep
}
# A nightly backup of an open source. A copy that fails must open it again.
server seal
expected_backups=2
if [[ $2 == 19.* ]]; then
  # Upgrade a database-only continuous installation, with the real inventory.
  mkdir "$root/continuous"
  mount -t tmpfs -o mode=0700,size=512m tmpfs "$root/continuous"
  repo=$root/continuous/weft
  install -d -o 999 -g 999 -m 700 "$repo"
  install -d -m 700 "$repo-files"
  (umask 077
   openssl rand -hex 32 >"$WEFT_HOME/pitr.key"
   openssl rand -hex 32 >"$WEFT_HOME/files.key")
  chown 999:999 "$WEFT_HOME/pitr.key"
  printf 'WEFT_PITR_IMAGE=weft-postgres:19-files\nWEFT_PITR_REPO=%s\n' "$repo" >>"$WEFT_HOME/weft.env"
  dc -f deploy/production/pitr/compose.yaml up -d --wait --no-deps db
  dc exec -T -u postgres db weft-pgbackrest init
  dc exec -T -u postgres db weft-pgbackrest full
  fails 'continuous files not initialized' person open --allow-delivery </dev/null
  closed
  server files-init
  hold="$(objects)/$company/.archive"
  keep=$(printf keep | sha256sum | cut -d' ' -f1)
  mv "$(objects)/$company/$keep" "$hold/$keep.$company"
  refused 'only copy' files-stop
  shows 'recovered a missing published file' files
  test "$(cat "$(objects)/$company/$keep")" = keep
  test ! -e "$hold/$keep.$company"
fi
person open --allow-delivery </dev/null
test "$(running)" = "$all"
echo "set weft.company_id='$company'; insert into weft.files(company_id,contact_id,sha256,byte_size,media_type,display_name,added_by,published_at)
  select company_id,id,sha256('lost'),4,'image/png','lost.png',assignee,now() from weft.contacts where name='keep'" | sql
refused 'missing file. Weft is open again' backup
test "$(running)" = "$all"
echo "delete from weft.files where display_name='lost.png'" | sql
if [[ $2 == 19.* ]]; then
  # Hold an actual readback open until both other operators have finished.
  WEFT_WAIT_SECONDS=0 PYTHONPATH=deploy/production python3 -B - files <<'PY'
import subprocess
import sys
import server
from file_archive import Archive

restore = Archive.restore
def paused(*args):
    Archive.restore = restore
    restore(*args)
    for command in ("sync", "backup"):
        subprocess.run([sys.executable, "-B", server.__file__, command], check=True)
Archive.restore = paused
server.main()
assert Archive.restore is restore
PY
  test "$(running)" = "$all"
  server files-expire
  cp "$repo-files/coverage" "$root/verified"
  dc up -d --no-deps --force-recreate retain
  refused 'file coverage interrupted' files
  dc -f deploy/production/pitr/compose.yaml up -d --no-deps --force-recreate retain
  refused 'file coverage interrupted' files
  test "$(ls "$WEFT_BACKUPS"/*.weft | wc -l)" = 2
  shows 'WARNING file coverage interrupted' backup
  expected_backups=3
  test "$(running)" = "$all"
  for service in app work retain; do
    test "$(dc exec -T "$service" printenv WEFT_HOLD_PUBLICATIONS)" = 0
  done
  refused 'file coverage interrupted' files
  cmp "$repo-files/coverage" "$root/verified"
  server seal
  person open --allow-delivery </dev/null
  test "$(running)" = "$all"
  refused 'operator attention' status
  refused 'file coverage interrupted' files
  server seal
  ln "$(objects)/$company/$keep" "$hold/$keep.$company"
  server files-stop
  test ! -e "$hold"
  cmp "$repo-files/coverage" "$root/verified"
  # A new interval can do its full transfer and readback after opening.
  mv "$repo-files" "$repo-previous"
  mv "$WEFT_HOME/files.key" "$root/previous.key"
  install -d -m 700 "$repo-files"
  (umask 077; openssl rand -hex 32 >"$WEFT_HOME/files.key")
  shows 'coverage pending' files-init --defer
  test ! -e "$repo-files/coverage"
  person open --allow-delivery </dev/null
  test "$(running)" = "$all"
  refused 'coverage pending' files-expire
  server files
  test -s "$repo-files/coverage"
  cmp "$repo-previous/coverage" "$root/verified"
  server seal
  server files-stop
  sed -i '/^WEFT_PITR_/d' "$WEFT_HOME/weft.env"
  dc up -d --wait --no-deps db
  person open --allow-delivery </dev/null
else
  server backup
fi
test "$(running)" = "$all"
test "$(ls "$WEFT_BACKUPS"/*.weft | wc -l)" = "$expected_backups"
test -z "$(find "$WEFT_HOME" "$WEFT_BACKUPS" "$WEFT_HEADS" -name '.weft-*')"
server sync
# A drill beside the open source: another Docker daemon in its own network,
# and the folders of the source read-only. Not a byte of them changes.
tree() {
  find "$WEFT_HOME" "$WEFT_BACKUPS" "$WEFT_HEADS" -printf '%p %m %s %T@\n' | sort
  find "$WEFT_HOME" "$WEFT_BACKUPS" "$WEFT_HEADS" -type f -exec sha256sum {} + | sort
}
ip netns add weft-drill
ip -n weft-drill link set lo up
ip -n weft-drill link add lan type dummy
ip -n weft-drill addr add 198.51.100.1/24 dev lan
ip -n weft-drill -6 addr add 2001:db8:1::1/64 dev lan nodad
ip -n weft-drill link set lan up
ip -n weft-drill route add default via 198.51.100.2
ip -n weft-drill -6 route add default via 2001:db8:1::2
second() {
  "$@" dockerd -H "unix://$target" --data-root "$root/target" --exec-root "$root/exec" --pidfile "$root/target.pid" \
    --containerd-namespace weft-target --containerd-plugins-namespace weft-target-plugins --bridge none >>"$root/target.log" 2>&1 &
  daemon=$!
  for _ in {1..60}; do
    if docker -H "unix://$target" info >/dev/null 2>&1; then return; fi
    sleep 1
  done
  exit 1
}
# It takes its images while it has a network, then starts again without one.
second env
docker save "weft-app:$WEFT_RELEASE" | docker -H "unix://$target" load -q
docker -H "unix://$target" pull -q "postgres:$2"
kill "$daemon"
wait "$daemon" || true
second nsenter --net=/run/netns/weft-drill
elsewhere() {
  env WEFT_DRILL="$root/drill" nsenter --net=/run/netns/weft-drill unshare --mount bash -ec '
    mount --bind "$1" "$(readlink -f /var/run/docker.sock)"
    for place in "$WEFT_HOME" "$WEFT_BACKUPS" "$WEFT_HEADS"; do
      mount --bind "$place" "$place"
      mount -o remount,bind,ro "$place"
    done
    shift
    exec "$@"' sh "$target" "$@"
}
tree >"$root/before"
inside=elsewhere
refused 'run isolate.sh on' restore "$number" --drill
isolation on "weft-app:$WEFT_RELEASE"
test "$(isolation check)" = on
shows 'Drill passed' restore "$number" --drill
(export DOCKER_HOST=unix://$target && decided 'Colleague Operator Second')
shows "drill of $number" status
fails 'recovery drill, it never opens' person open --review </dev/null
fails 'recovery drill, it never opens' person open --allow-delivery </dev/null
hostname | person empty "$number"
test -z "$(docker -H "unix://$target" volume ls -q)"
inside=
test "$(running)" = "$all"
tree | diff "$root/before" -
cp "$root/drill/$company.tested" "$WEFT_HEADS/"
shows "drill of $number" status
kill "$daemon"
wait "$daemon" || true
daemon=
# The machine is lost while the source is open, after its last synchronization.
fails 'Weft is open here. Run seal first' person empty "$number" </dev/null
last=$(server status | sed -n 's/.*last synchronization //p')
dc down -v
refused 'run isolate.sh on' restore "$number"
isolation on "weft-app:$WEFT_RELEASE"
refused 'rights head unsealed' restore "$number"
refused 'requires an interactive terminal' restore "$number" --accept-gap
end=${last:0:17}59Z
if test "$end" = "$last"; then end=$(date -u -d "$last + 1 second" +%FT%TZ); fi
printf '%s\n' "${last:0:16}Z" "$last/$end" | person restore "$number" --accept-gap | tee "$root/restored"
decided 'Colleague Operator Second'
# Nothing that may reach an outside service stays in the settings.
grep -q 'type again only the ones you still want: WEFT_SMTP_HOST WEFT_SMTP_PORT WEFT_SMTP_USER WEFT_SMTP_PASSWORD' "$root/restored"
test "$(grep -E '^WEFT_(SMTP|MAIL)_' "$WEFT_HOME/weft.env" | grep -vc '=$')" = 0
test "$(isolation check)" = on
next() {
  server status >"$root/status" 2>&1 || true
  test "$(grep -c 'Next: ' "$root/status")" = 1
  grep -qxF "Next: $1" "$root/status"
}
next 'isolate.sh off, then open --review'
shows "without the decisions of $last/$end from archive $number" status
offline
# Step 1: only the web, behind the secret, for an owner with a new sign-in.
fails 'run isolate.sh off' person open --review </dev/null
isolation off
next 'open --review'
fails 'the review of this restored copy is not closed' person open --allow-delivery </dev/null
opens() {
  person open --review </dev/null >"$root/open"
  gate=$(secret "$root/open" '^  password +([A-Za-z0-9_-]{32})$')
  test -n "$gate"
  test "$(running)" = "$web"
}
opens
if grep -rqF "$gate" "$WEFT_HOME" "$WEFT_BACKUPS" "$WEFT_HEADS"; then exit 1; fi
test "$(logins)" = 'weft_business weft_jobs weft_migrator weft_runtime'
gated
printf '{"gate":"%s","password":"%s","oldLink":"%s"}' "$gate" "$password" "$old_link" | browser refused
# The worker takes the erasure that waited, and nothing else moves. The sample
# plugin declares nothing, so this erasure ends in the hands of a person.
erasure() { echo "select status||' '||coalesce(reason,'') from weft.purpose_erasures" | sql; }
for _ in {1..90}; do
  if test "$(erasure)" != 'queued '; then break; fi
  sleep 1
done
test "$(erasure)" = 'review declaration_missing'
waiting() { echo "select (select state from weft.jobs where kind='sample.outside')||' '||(select state from weft.external_effects)" | sql; }
test "$(waiting)" = 'queued pending'
server sync
server backup
test "$(running)" = "$web"
refused 'close the review of this copy before an update' update
fails 'no owner has a complete sign-in in this copy' person review </dev/null
test "$(running)" = "$web"
echo operator@example.org | person owner >"$root/link"
new_password=$(openssl rand -hex 16)
printf '{"gate":"%s","link":"%s","newPassword":"%s"}' "$gate" "$(fresh_link "$root/link")" "$new_password" | browser enter
# The answer of the last transaction is lost: nothing starts, and the database
# says what happened.
breaks close '/usr/bin/docker "$@";'
if printf '%s\n' '' 1 'CLOSE THE REVIEW' | person review >"$root/review" 2>&1; then exit 1; fi
rm /usr/local/bin/docker
grep -qE '^[0-9]+\. job: sample.outside [0-9a-f]{12} [0-9-]{10}T[0-9:]{8}' "$root/review"
grep -qE '^[0-9]+\. message: sample [0-9a-f]{12} [0-9-]{10}T[0-9:]{8}' "$root/review"
grep -q 'Dismissed, owners included: Second' "$root/review"
grep -q 'Next: seal, then open --allow-delivery' "$root/review"
closed
fails 'no review to do' person open --review </dev/null
server seal
test "$(echo "select string_agg(name,' ' order by name) from weft_auth.users where deactivated_at is null" | sql)" = 'Colleague Operator'
test "$(waiting)" = 'dead failed'
# A colleague who may enter again needs a new password and a new authenticator.
test "$(echo "select string_agg(u.name,' ') from weft_auth.accounts a join weft_auth.users u on u.id=a.user_id where a.password<>'reset required'" | sql)" = Operator
# Step 2: everything else, without the secret and with the same session.
person open --allow-delivery </dev/null
test "$(running)" = "$all"
next 'nothing, Weft is open'
test ! -e "$WEFT_HOME/gate"
echo '{}' | browser home
test "$(logins)" = 'weft_assistant weft_business weft_indexer weft_jobs weft_migrator weft_runtime'
# The replacement is the source now. An older head cannot replace its seal.
server seal
closed
cp "$WEFT_HEADS/$company.head" "$root/old.head"
server backup
cp "$WEFT_HEADS/$company.head" "$root/sealed.head"
hostname | person empty "$number"
test -z "$(docker volume ls -q --filter name=^weft_)"
cp "$root/old.head" "$WEFT_HEADS/$company.head"
isolation on "weft-app:$WEFT_RELEASE"
refused 'a newer rights journal exists' restore "$number"
cp "$root/sealed.head" "$WEFT_HEADS/$company.head"
# A restore that stops halfway, and the way back it prints.
breaks replay
if server restore "$number" >"$root/half" 2>&1; then exit 1; fi
rm /usr/local/bin/docker
grep -q 'Next: empty unfinished, then restore' "$root/half"
next 'empty unfinished, then restore. Nobody opened a copy on this machine'
hostname | person empty unfinished
server restore "$number"
# The owner dismissed at the review does not come back with the old archive.
decided 'Colleague Operator'
shows "restore of $number" status
refused 'wrong options for open' open
refused 'interactive terminal' open --allow-delivery
refused 'restored copy cannot certify itself' seal
refused 'restored copy cannot certify itself' backup
closed
