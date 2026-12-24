-- SPDX-License-Identifier: AGPL-3.0-only
-- An interactive operation answers a person who waits on one contact. Its context
-- opens nothing by itself: weft.plugin_context_for knows it only while one of the
-- functions below runs, in that transaction and for the scope they chose. Every
-- other plugin function therefore refuses it, also one that a later release adds.
alter table weft.plugin_contexts
  add column interactive text check (octet_length(interactive) <= 140),
  add column call_xact xid8,
  add column call_target uuid,
  add column commit_xact xid8;
create index plugin_contexts_call on weft.plugin_contexts(company_id,call_xact) where call_xact is not null;

create or replace function weft.plugin_context_for(
  p_hash bytea, p_person uuid, p_plugin text, p_operation text, p_target uuid, p_now timestamptz
) returns weft.plugin_contexts
  language plpgsql stable set search_path = ''
  as $$
  declare
    ctx weft.plugin_contexts%rowtype;
    rights record;
  begin
    if pg_catalog.octet_length(p_hash) is distinct from 32 then return null; end if;
    select c.* into ctx from weft.plugin_contexts c
     where c.token_hash = p_hash and c.person = p_person
       and c.session_id = weft.plugin_context_session()
       and c.plugin_chain[pg_catalog.cardinality(c.plugin_chain)] = p_plugin
       and c.operation = p_operation
       and case when c.interactive is null then c.target = p_target
         else c.call_target = p_target and c.call_xact = pg_catalog.pg_current_xact_id_if_assigned() end
       and c.expires_at > p_now;
    if not found then return null; end if;
    select * into rights from weft.plugin_context_rights(p_person, ctx.plugin_chain, p_operation, p_target);
    if not found or rights.revisions is distinct from ctx.revisions or not (ctx.fields <@ rights.fields) then
      return null;
    end if;
    return ctx;
  end
  $$;

create function weft.interactive_action(card jsonb, reference text) returns jsonb
language sql immutable set search_path='' as $$
  select a->'interactive' || jsonb_build_object('writes',a->>'risk'='internal_write')
    from jsonb_array_elements(card->'actions') a
    where a ? 'interactive' and (a->>'id')||'@'||(a->>'version')=reference limit 1
$$;
revoke all on function weft.interactive_action(jsonb,text) from public;

-- The contact of the interactive call that this transaction is in, or null.
create function weft.interactive_contact() returns uuid
language sql stable security definer set search_path='' as $$
  select c.target from weft.plugin_contexts c
    where c.company_id=weft.current_company_id() and c.call_xact=pg_current_xact_id_if_assigned() limit 1
$$;
revoke all on function weft.interactive_contact() from public;

create function weft.interactive_alone(item uuid, contact uuid) returns boolean
language sql stable set search_path='' as $$
  select not exists(select from weft.record_subjects s where s.company_id=weft.current_company_id()
    and s.kind='plugin' and s.record_id=item and weft.conversation_contact(s.subject_id) is distinct from contact)
$$;
revoke all on function weft.interactive_alone(uuid,uuid) from public;

-- During an interactive call a record with a second person does not exist, neither
-- for a list nor for a read or an update.
create policy plugin_interactive on weft.plugin_data as restrictive for all
  using (case when (select weft.interactive_contact()) is null then true
    else contact_id=(select weft.interactive_contact())
      and weft.interactive_alone(id,(select weft.interactive_contact())) end);

create function weft.interactive_issue(
  p_hash bytea, p_plugin text, p_target uuid, p_publisher text, p_action text
) returns boolean language plpgsql volatile security definer set search_path='' as $$
declare company uuid:=weft.require_company();
begin
  perform weft.require_web_credential();
  if p_action is null or p_target is null or p_target=company or not exists(select from weft.plugins p
      where p.company_id=company and p.plugin_id=p_plugin and p.state='enabled'
        and weft.interactive_action(p.manifest,p_action) is not null)
    or weft.plugin_context_issue(p_hash,p_plugin,'core.plugin.records@1',p_target,null,null,p_publisher) is not true
    then return false; end if;
  update weft.plugin_contexts set interactive=p_action where company_id=company and token_hash=p_hash;
  return found;
end $$;
revoke all on function weft.interactive_issue(bytea,text,uuid,text,text) from public;
grant execute on function weft.interactive_issue(bytea,text,uuid,text,text) to weft_business;

-- Open one call. Without a resource the scope is the contact. With one, it is the
-- contact for a record type of contacts, and the company only for a catalogue that
-- the operation names, to read it. The locks keep the order team, plugin, context.
create function weft.interactive_enter(
  p_token bytea, p_plugin text, p_target uuid, p_resource text default null, p_write boolean default false
) returns weft.plugin_contexts language plpgsql volatile set search_path='' as $$
declare
  company uuid:=weft.require_company();
  viewer uuid:=weft.require_web_credential();
  ctx weft.plugin_contexts;
  card jsonb;
  action jsonb;
  scope uuid:=p_target;
begin
  if p_write then perform weft.lock_team(company); end if;
  select p.manifest into card from weft.plugins p
    where p.company_id=company and p.plugin_id=p_plugin and p.state='enabled' for share;
  if not found then return null; end if;
  select c.* into ctx from weft.plugin_contexts c where c.company_id=company and c.token_hash=p_token
    and c.person=viewer and c.session_id=weft.plugin_context_session() and c.plugin_chain=array[p_plugin]
    and c.interactive is not null and c.target=p_target and c.expires_at>clock_timestamp();
  if not found then return null; end if;
  action := weft.interactive_action(card,ctx.interactive);
  if action is null then return null; end if;
  if p_resource is not null and (card#>'{data,adds,recordTypes}' ? p_resource) is not true
    or card#>'{data,adds,companyRecordTypes}' ? p_resource then
    if p_write or (action->'reads' ? p_resource) is not true or not weft.company_only(card,p_resource)
      or card->'data'->'companySchemas'->p_resource ? 'access' then return null; end if;
    scope := company;
  end if;
  update weft.plugin_contexts set call_xact=pg_current_xact_id(),call_target=scope
    where id=ctx.id returning * into ctx;
  return ctx;
end $$;
revoke all on function weft.interactive_enter(bytea,text,uuid,text,boolean) from public;

create function weft.interactive_leave(p_context uuid) returns void
language sql volatile set search_path='' as $$
  update weft.plugin_contexts set call_xact=null,call_target=null where id=p_context
$$;
revoke all on function weft.interactive_leave(uuid) from public;

create function weft.interactive_record_list(p_token bytea,p_plugin text,p_target uuid,p_resource text,
  p_fields text[],p_limit integer,p_after text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; answer jsonb;
begin
  ctx := weft.interactive_enter(p_token,p_plugin,p_target,coalesce(p_resource,''));
  if ctx.id is null then return '{"status":"denied"}'; end if;
  answer := weft.plugin_record_list(p_token,p_plugin,ctx.call_target,p_resource,p_fields,p_limit,p_after);
  perform weft.interactive_leave(ctx.id);
  return answer;
end $$;
revoke all on function weft.interactive_record_list(bytea,text,uuid,text,text[],integer,text) from public;
grant execute on function weft.interactive_record_list(bytea,text,uuid,text,text[],integer,text) to weft_business;

create function weft.interactive_record_read(p_token bytea,p_plugin text,p_target uuid,p_resource text,
  p_record_key text,p_fields text[]) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; answer jsonb;
begin
  ctx := weft.interactive_enter(p_token,p_plugin,p_target,coalesce(p_resource,''));
  if ctx.id is null then return '{"status":"denied"}'; end if;
  answer := weft.plugin_record_read(p_token,p_plugin,ctx.call_target,p_resource,p_record_key,p_fields);
  perform weft.interactive_leave(ctx.id);
  return answer;
end $$;
revoke all on function weft.interactive_record_read(bytea,text,uuid,text,text,text[]) from public;
grant execute on function weft.interactive_record_read(bytea,text,uuid,text,text,text[]) to weft_business;

-- A write counts only in the transaction that weft.interactive_check opened for it.
create function weft.interactive_record_write(p_token bytea,p_plugin text,p_target uuid,p_op text,p_resource text,
  p_record_key text,p_fields jsonb,p_expected_version integer,p_idempotency_key uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; answer jsonb;
begin
  if (p_op in ('create','update')) is not true or p_idempotency_key is not null
    or (p_fields ? 'policy' and lower((p_fields#>'{policy,subjects}')::text)::jsonb
      is distinct from jsonb_build_array(p_target)) then return '{"status":"denied"}'; end if;
  ctx := weft.interactive_enter(p_token,p_plugin,p_target,coalesce(p_resource,''),true);
  if ctx.id is null or ctx.commit_xact is distinct from pg_current_xact_id() then
    return '{"status":"denied"}'; end if;
  answer := weft.plugin_record_write(p_token,p_plugin,p_target,p_op,p_resource,p_record_key,p_fields,
    p_expected_version,null);
  perform weft.interactive_leave(ctx.id);
  return answer;
end $$;
revoke all on function weft.interactive_record_write(bytea,text,uuid,text,text,text,jsonb,integer,uuid) from public;
grant execute on function weft.interactive_record_write(bytea,text,uuid,text,text,text,jsonb,integer,uuid) to weft_business;

-- The state of the operation's own purpose, for the contact of the call and nobody else.
create function weft.interactive_consent(p_token bytea,p_plugin text,p_target uuid,p_subject uuid,p_purpose text)
returns text language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; answer text;
begin
  if p_subject is distinct from p_target then return null; end if;
  ctx := weft.interactive_enter(p_token,p_plugin,p_target);
  if ctx.id is null then return null; end if;
  select weft.consent_live(p_token,p_plugin,p_target,p_subject,p_purpose) into answer from weft.plugins p
    where p.company_id=weft.require_company() and p.plugin_id=p_plugin
      and weft.interactive_action(p.manifest,ctx.interactive)->>'purpose'=p_purpose;
  perform weft.interactive_leave(ctx.id);
  return answer;
end $$;
revoke all on function weft.interactive_consent(bytea,text,uuid,uuid,text) from public;
grant execute on function weft.interactive_consent(bytea,text,uuid,uuid,text) to weft_business;

create function weft.interactive_runner_person(
  p_token bytea,p_plugin text,p_target uuid,p_digest text,p_publisher text,p_version text
) returns table(installation uuid,publisher text,version text,manifest jsonb)
language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts;
begin
  ctx := weft.interactive_enter(p_token,p_plugin,p_target);
  if ctx.id is null then return; end if;
  return query select * from weft.plugin_runner_records_person(
    p_token,p_plugin,p_target,p_digest,p_publisher,p_version);
  perform weft.interactive_leave(ctx.id);
end $$;
revoke all on function weft.interactive_runner_person(bytea,text,uuid,text,text,text) from public;
grant execute on function weft.interactive_runner_person(bytea,text,uuid,text,text,text) to weft_business;

-- That a call was saved, never what it said. No plugin reads or writes here.
create table weft.interactive_receipts (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  installation uuid not null,
  key uuid not null,
  contact uuid not null,
  person uuid not null,
  action text not null,
  salt uuid not null default gen_random_uuid(),
  digest bytea not null check (octet_length(digest)=32),
  saved_at timestamptz not null default clock_timestamp(),
  primary key (company_id,installation,key),
  unique (company_id,id),
  foreign key (company_id,installation) references weft.plugins(company_id,id) on delete cascade,
  foreign key (company_id,contact) references weft.contacts(company_id,id) on delete cascade
);
create index interactive_receipts_contact on weft.interactive_receipts(company_id,contact);
create index interactive_receipts_age on weft.interactive_receipts(company_id,saved_at);
alter table weft.interactive_receipts enable row level security;
alter table weft.interactive_receipts force row level security;
create policy interactive_receipts_tenant on weft.interactive_receipts
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

create function weft.interactive_digest(salt uuid,input text) returns bytea
language sql immutable set search_path='' as $$
  select sha256(convert_to(salt::text||':'||input,'UTF8'))
$$;
revoke all on function weft.interactive_digest(uuid,text) from public;

-- An erased contact keeps its row, so the cascade above does not see the erasure.
create function weft.forget_interactive_receipts() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  delete from weft.interactive_receipts where company_id=new.company_id
    and (contact=new.id or weft.conversation_contact(contact)=new.id);
  return null;
end $$;
revoke all on function weft.forget_interactive_receipts() from public;
create trigger forget_interactive_receipts after update of erased_at on weft.contacts
  for each row when (new.erased_at is not null) execute function weft.forget_interactive_receipts();

-- What must hold for an answer of an operation to leave: before the queue, before a
-- repeated answer and, with p_save, in the transaction that saves. There the locks on
-- the team, the session and the plugin stay until the commit, so a session, a right, a
-- consent or a plugin that ends first is seen here, and one that ends later comes after.
-- p_input is the SHA-256 that the host made of the input, in hex.
create function weft.interactive_check(
  p_token bytea,p_plugin text,p_target uuid,p_digest text,p_publisher text,p_version text,
  p_key uuid,p_input text,p_save boolean
) returns table(status text,manifest jsonb)
language plpgsql volatile security definer set search_path='' as $$
declare
  company uuid:=weft.require_company();
  viewer uuid:=weft.require_web_credential();
  ctx weft.plugin_contexts;
  live record;
  action jsonb;
  receipt weft.interactive_receipts;
  salt uuid:=gen_random_uuid();
begin
  if p_save then perform weft.lock_team(company); end if;
  perform weft.lock_open_web_session();
  select * into live from weft.interactive_runner_person(p_token,p_plugin,p_target,p_digest,p_publisher,p_version);
  if not found then return query select 'denied',null::jsonb; return; end if;
  select c.* into ctx from weft.plugin_contexts c where c.company_id=company and c.token_hash=p_token;
  action := weft.interactive_action(live.manifest,ctx.interactive);
  if (action->'writes'='true'::jsonb) is distinct from (p_key is not null)
    or (p_key is null and p_save) or (p_key is not null and p_input !~ '^[0-9a-f]{64}$') is not false then
    return query select 'denied',null::jsonb; return; end if;
  if action ? 'purpose' and weft.interactive_consent(p_token,p_plugin,p_target,p_target,action->>'purpose')
    is distinct from 'yes' then return query select 'consent_missing',live.manifest; return; end if;
  if p_key is null then return query select 'ready',live.manifest; return; end if;
  select r.* into receipt from weft.interactive_receipts r
    where r.company_id=company and r.installation=live.installation and r.key=p_key;
  if found then
    return query select case when receipt.person=viewer and receipt.action=ctx.interactive
      and weft.conversation_contact(receipt.contact)=p_target
      and receipt.digest=weft.interactive_digest(receipt.salt,p_input) then 'already_saved' else 'key_reused' end,
      live.manifest;
    return;
  end if;
  if p_save then
    insert into weft.interactive_receipts(company_id,installation,key,contact,person,action,salt,digest)
      values(company,live.installation,p_key,p_target,viewer,ctx.interactive,salt,weft.interactive_digest(salt,p_input));
    update weft.plugin_contexts set commit_xact=pg_current_xact_id() where id=ctx.id;
  end if;
  return query select 'ready',live.manifest;
end $$;
revoke all on function weft.interactive_check(bytea,text,uuid,text,text,text,uuid,text,boolean) from public;
grant execute on function weft.interactive_check(bytea,text,uuid,text,text,text,uuid,text,boolean) to weft_business;

-- A page repeats a key only while it is open. Thirty days are far beyond that.
create or replace function weft.sweep_plugins() returns integer
language plpgsql security definer set search_path='' as $$
begin
  perform weft.lock_team(weft.require_company());
  perform weft.expire_consent();
  delete from weft.interactive_receipts
    where company_id=weft.require_company() and saved_at<clock_timestamp()-interval '30 days';
  return weft.sweep_plugin_installations();
end $$;
