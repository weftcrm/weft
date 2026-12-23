#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# Only on an empty, disposable CI runner. Drop only the project this test created.
set -euo pipefail
test "${GITHUB_ACTIONS:-}" = true
test -z "$(docker ps -aq --filter label=com.docker.compose.project=weft)"
test -z "$(docker volume ls -q --filter name=^weft_)"
export WEFT_RELEASE=$1 WEFT_SITE_ADDRESS=weft.example.org WEFT_EDGE_TLS=admin@example.org
export WEFT_COMPANY_NAME=Sample
root=$(mktemp -d /root/recovery.XXXXXX)
export WEFT_HOME=$root/settings WEFT_BACKUPS=$root/archives WEFT_HEADS=$root/witness
mkdir -m 700 "$WEFT_HOME" "$WEFT_BACKUPS" "$WEFT_HEADS"
dc() {
  docker compose -p weft --env-file "$WEFT_HOME/weft.env" -f "$WEFT_HOME/compose.yaml" \
    -f "$WEFT_HOME/compose.override.yaml" "$@"
}
cleanup() {
  if test -f "$WEFT_HOME/compose.override.yaml"; then dc down -v; fi
  for path in "$WEFT_BACKUPS" "$WEFT_HEADS"; do
    if mountpoint -q "$path"; then umount "$path"; fi
  done
  rm -rf -- "$root"
}
trap cleanup EXIT
for path in "$WEFT_BACKUPS" "$WEFT_HEADS"; do mount -t tmpfs -o mode=0700,size=256m tmpfs "$path"; done
server() { python3 -B deploy/production/server.py "$@"; }
sql() { dc exec -T db psql -U postgres -XAtq -v ON_ERROR_STOP=1 -d weft; }
closed() {
  test "$(dc ps --services --status running)" = db
  test "$(echo "select count(*) from pg_roles where rolname like 'weft_%' and rolname <> 'weft_migrator' and rolcanlogin" | sql)" = 0
}
running() { dc ps --services --status running | sort | xargs; }
all='app db edge mcp retain work'
shows() {
  local text=$1 out
  shift
  out=$(server "$@")
  printf '%s\n' "$out"
  [[ $out == *"$text"* ]]
}
refused() { if server "$@" </dev/null; then echo "not refused: $*" >&2; exit 1; fi; }
# No public port, DNS, ACME, provider or outbound network. These edits are
# confined to the runner, and every fresh target writes its files again.
isolate() {
  sed -i 's/tls {$WEFT_EDGE_TLS}/tls internal/' "$WEFT_HOME/Caddyfile"
  sed -i '/^  edge:$/a\    ports: !reset []' "$WEFT_HOME/compose.override.yaml"
  printf '\nnetworks:\n  public:\n    internal: true\n' >> "$WEFT_HOME/compose.override.yaml"
}
# The answers of a person at a terminal, one per line.
person() { script -qec "python3 -B deploy/production/server.py $*" /dev/null; }
server init
sed -i "s|^WEFT_POSTGRES_IMAGE=.*|WEFT_POSTGRES_IMAGE=postgres:$2|" "$WEFT_HOME/weft.env"
server install
closed
# Exercise deliberate opening on the blank source only.
dc down
isolate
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
server seal
closed
company=$(echo 'select id from weft.companies' | sql)
sql <<SQL
set weft.company_id='$company';
insert into weft_auth.users(name,email) values ('Operator','operator@example.org'),('Gone','gone@example.org');
insert into weft_auth.sessions(user_id,token,expires_at,first_factor,credential_version)
 select id,'sample',now()+interval '1 day','password',1 from weft_auth.users where name='Gone';
insert into weft.sites(company_id,name) values ('$company','Sample');
insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by)
 select '$company',gen_random_uuid(),'person',label,s.id,u.id,u.id from weft_auth.users u,
 weft.sites s,unnest(array['erase','keep','hold']) label where u.name='Operator';
insert into weft.files(company_id,contact_id,sha256,byte_size,media_type,display_name,added_by,published_at)
 select company_id,id,sha256(name::bytea),length(name),'image/png','sample.png',assignee,now() from weft.contacts where name<>'hold';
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
 values ('$company',weft.wa_key('$company','p:390000000001'),false,true,1);
SQL
# What every restored copy must show, whatever the archive held.
number=${file#"$company-"}
decided() {
  closed
  test "$(echo "select count(*) from weft.contacts where erased_at is not null" | sql)" = 1
  test "$(echo "select consent_purpose from weft.private_assets where revoked_at is null" | sql)" = other
  test "$(echo "select name from weft_auth.users where deactivated_at is null" | sql)" = Operator
  test "$(echo "select count(*) from weft_auth.sessions" | sql)" = 0
  test "$(echo "select weft.wa_opposed('$company','p:390000000001')" | sql)" = t
  test "$(printf '%s\n' "set weft.company_id='$company';" \
    "select name from weft.contacts where weft.rights_pending(id)" | sql)" = hold
  test "$(echo "select status from weft.purpose_erasures" | sql)" = queued
  test "$(echo 'select count(*) from weft.files' | sql)" = 2
  test "$(ls -A "$(objects)/$company" | wc -l)" = 1
  test "$(cat "$(objects)/$company/"*)" = keep
}
# A nightly backup of an open source. A copy that fails must open it again.
server seal
person open --allow-delivery </dev/null
test "$(running)" = "$all"
echo "set weft.company_id='$company'; insert into weft.files(company_id,contact_id,sha256,byte_size,media_type,display_name,added_by,published_at)
  select company_id,id,sha256('lost'),4,'image/png','lost.png',assignee,now() from weft.contacts where name='keep'" | sql
refused backup
test "$(running)" = "$all"
echo "delete from weft.files where display_name='lost.png'" | sql
server backup
test "$(running)" = "$all"
test "$(ls "$WEFT_BACKUPS"/*.weft | wc -l)" = 2
test -z "$(find "$WEFT_HOME" "$WEFT_BACKUPS" "$WEFT_HEADS" -name '.weft-*')"
server sync
# The machine is lost while the source is open, after its last synchronization.
last=$(server status | sed -n 's/.*last synchronization //p')
cp "$WEFT_HEADS/$company.head" "$root/live.head"
dc down -v
refused restore "$number"
refused restore "$number" --accept-gap
server restore "$number" --drill
decided
cmp "$WEFT_HEADS/$company.head" "$root/live.head"
refused open --allow-delivery
refused seal
dc down -v
printf '%s\n' "${last:0:16}Z" "$last/$last" | person restore "$number" --accept-gap
decided
shows "Accepted without the decisions of $last/$last" status
isolate
refused open --allow-delivery
echo CHECKED | person open --allow-delivery
test "$(running)" = "$all"
# The replacement is the source now. An older head cannot replace its seal.
server seal
closed
cp "$WEFT_HEADS/$company.head" "$root/old.head"
server backup
cp "$WEFT_HEADS/$company.head" "$root/sealed.head"
dc down -v
cp "$root/old.head" "$WEFT_HEADS/$company.head"
refused restore "$number"
cp "$root/sealed.head" "$WEFT_HEADS/$company.head"
server restore "$number"
decided
server status
refused open
refused open --allow-delivery
refused seal
refused backup
closed
