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
server init
sed -i "s|^WEFT_POSTGRES_IMAGE=.*|WEFT_POSTGRES_IMAGE=postgres:$2|" "$WEFT_HOME/weft.env"
server install
closed
# Exercise deliberate opening on the blank source only. No public port, DNS,
# ACME, provider or outbound network. These edits are confined to the runner.
dc down
sed -i 's/tls {$WEFT_EDGE_TLS}/tls internal/' "$WEFT_HOME/Caddyfile"
sed -i '/^  edge:$/a\    ports: !reset []' "$WEFT_HOME/compose.override.yaml"
printf '\nnetworks:\n  public:\n    internal: true\n' >> "$WEFT_HOME/compose.override.yaml"
dc up -d --wait db
script -qec 'python3 -B deploy/production/server.py open --allow-delivery' /dev/null
test "$(dc ps --services --status running | sort | xargs)" = "app db edge mcp retain work"
server sync
server seal
closed
company=$(echo 'select id from weft.companies' | sql)
sql <<SQL
set weft.company_id='$company';
insert into weft_auth.users(name,email) values ('Operator','operator@example.org');
insert into weft.sites(company_id,name) values ('$company','Sample');
insert into weft.contacts(company_id,id,kind,name,site_id,assignee,created_by)
 select '$company',gen_random_uuid(),'person',label,s.id,u.id,u.id from weft_auth.users u,
 weft.sites s,unnest(array['erase','keep']) label;
insert into weft.files(company_id,contact_id,sha256,byte_size,media_type,display_name,added_by,published_at)
 select company_id,id,sha256(name::bytea),length(name),'image/png','sample.png',assignee,now() from weft.contacts;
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
server backup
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
  perform weft.replay_right(gen_random_uuid(),1,1,id) from weft.contacts where name='erase';
  perform weft.replay_right(gen_random_uuid(),2,3,'11111111-1111-4111-8111-111111111111');
end \$\$;
select exists(select from weft.contacts where erased_at is not null),
  exists(select from weft.private_assets where consent_purpose='archive' and revoked_at is not null);
$3;
SQL
}
test "$(replay_case 'if op=1 then' 'if op=1 then return true;' rollback)" = 'f|t'
test "$(replay_case 'perform weft.withdraw_evidence(item,op=4);' 'null;' rollback)" = 't|f'
test "$(replay_case 'if op=1 then' 'if op=1 then' commit)" = 't|t'
server seal
dc down -v
server restore "${file#"$company-"}"
closed
server status
if server open || server open --allow-delivery </dev/null || server seal || server backup; then exit 1; fi
closed
test "$(echo "select count(*) from weft.contacts where erased_at is not null" | sql)" = 1
test "$(echo "select consent_purpose from weft.private_assets where revoked_at is null" | sql)" = other
test "$(echo 'select count(*) from weft.files' | sql)" = 1
test "$(ls -A "$(objects)/$company" | wc -l)" = 1
test "$(cat "$(objects)/$company/"*)" = keep
