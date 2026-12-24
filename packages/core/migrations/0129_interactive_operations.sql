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

-- Where one operation finds a record type: with its contact, or in the company for a
-- catalogue that it names. Null for every other type, also when its access is limited.
create function weft.interactive_scope(card jsonb, action jsonb, resource text) returns text
language sql immutable set search_path='' as $$
  select case
    when card#>'{data,adds,companyRecordTypes}' ? resource then
      case when action->'reads' ? resource and weft.company_only(card,resource)
        and (card->'data'->'companySchemas'->resource ? 'access') is not true then 'company' end
    when card#>'{data,adds,recordTypes}' ? resource then 'contact' end
$$;
revoke all on function weft.interactive_scope(jsonb,jsonb,text) from public;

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

-- Open one call. Without a resource the scope is the contact. With one, it is the scope of
-- that type, and a catalogue is only read. A card that names more than four catalogues, or
-- none that can be counted, serves no call: the owner never saw such a list. The locks keep
-- the order team, plugin, context.
create function weft.interactive_enter(
  p_token bytea, p_plugin text, p_target uuid, p_resource text default null, p_write boolean default false
) returns weft.plugin_contexts language plpgsql volatile set search_path='' as $$
declare
  company uuid:=weft.require_company();
  viewer uuid:=weft.require_web_credential();
  ctx weft.plugin_contexts;
  card jsonb;
  action jsonb;
  scope text:='contact';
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
  if action is null or (case jsonb_typeof(action->'reads') when 'array'
    then jsonb_array_length(action->'reads')>4 else action ? 'reads' end) then return null; end if;
  if p_resource is not null then scope := weft.interactive_scope(card,action,p_resource); end if;
  if scope is null or (scope='company' and p_write) then return null; end if;
  update weft.plugin_contexts
    set call_xact=pg_current_xact_id(),call_target=case scope when 'company' then company else p_target end
    where id=ctx.id returning * into ctx;
  return ctx;
end $$;
revoke all on function weft.interactive_enter(bytea,text,uuid,text,boolean) from public;

create function weft.interactive_leave(p_context uuid) returns void
language sql volatile set search_path='' as $$
  update weft.plugin_contexts set call_xact=null,call_target=null where id=p_context
$$;
revoke all on function weft.interactive_leave(uuid) from public;

-- The records with these keys, by id. A key can later name another record.
create function weft.interactive_ids(ctx weft.plugin_contexts, p_plugin text, p_resource text, keys text[])
returns uuid[] language sql stable set search_path='' as $$
  select array_agg(d.id) from weft.plugins p cross join lateral (
      select r.id from weft.plugin_data r where r.company_id=p.company_id and r.plugin=p.id
        and r.contact_id=ctx.call_target and r.resource=p_resource and r.record_key=any(keys)
      union all
      select r.id from weft.plugin_company_records r where r.company_id=p.company_id and r.plugin=p.id
        and ctx.call_target=p.company_id and r.company_scoped and r.resource=p_resource and r.record_key=any(keys)
    ) d where p.company_id=ctx.company_id and p.plugin_id=p_plugin
$$;
revoke all on function weft.interactive_ids(weft.plugin_contexts,text,text,text[]) from public;

-- A read also tells the host which records it answered with, in ids. The host never passes
-- them to the plugin: it gives them back to weft.interactive_check before the answer leaves.
create function weft.interactive_record_list(p_token bytea,p_plugin text,p_target uuid,p_resource text,
  p_fields text[],p_limit integer,p_after text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; answer jsonb; ids uuid[];
  keyed boolean:=p_fields is null or 'record_key'=any(p_fields);
begin
  ctx := weft.interactive_enter(p_token,p_plugin,p_target,coalesce(p_resource,''));
  if ctx.id is null then return '{"status":"denied"}'; end if;
  answer := weft.plugin_record_list(p_token,p_plugin,ctx.call_target,p_resource,
    case when keyed then p_fields else p_fields||'record_key'::text end,p_limit,p_after);
  if answer->>'status'='ok' then
    ids := weft.interactive_ids(ctx,p_plugin,p_resource,
      array(select i->>'record_key' from jsonb_array_elements(answer->'items') i));
    if coalesce(cardinality(ids),0)<>jsonb_array_length(answer->'items') then answer := '{"status":"denied"}';
    else
      answer := answer||jsonb_build_object('ids',coalesce(to_jsonb(ids),'[]'),'items',case when keyed then answer->'items'
        else (select coalesce(jsonb_agg(i-'record_key' order by n),'[]')
          from jsonb_array_elements(answer->'items') with ordinality t(i,n)) end);
    end if;
  end if;
  perform weft.interactive_leave(ctx.id);
  return answer;
end $$;
revoke all on function weft.interactive_record_list(bytea,text,uuid,text,text[],integer,text) from public;
grant execute on function weft.interactive_record_list(bytea,text,uuid,text,text[],integer,text) to weft_business;

create function weft.interactive_record_read(p_token bytea,p_plugin text,p_target uuid,p_resource text,
  p_record_key text,p_fields text[]) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; answer jsonb; ids uuid[];
begin
  ctx := weft.interactive_enter(p_token,p_plugin,p_target,coalesce(p_resource,''));
  if ctx.id is null then return '{"status":"denied"}'; end if;
  answer := weft.plugin_record_read(p_token,p_plugin,ctx.call_target,p_resource,p_record_key,p_fields);
  if answer->>'status'='ok' then
    ids := weft.interactive_ids(ctx,p_plugin,p_resource,array[p_record_key]);
    answer := case when ids is null then '{"status":"denied"}'
      else answer||jsonb_build_object('ids',to_jsonb(ids)) end;
  end if;
  perform weft.interactive_leave(ctx.id);
  return answer;
end $$;
revoke all on function weft.interactive_record_read(bytea,text,uuid,text,text,text[]) from public;
grant execute on function weft.interactive_record_read(bytea,text,uuid,text,text,text[]) to weft_business;

-- Whether every record that a call read could be read again now. The policies of
-- weft.plugin_data decide the contact, the other subjects and the person. A value that
-- changed is no reason to refuse, only a right that ended.
create function weft.interactive_readable(p_token bytea,p_plugin text,p_target uuid,p_read uuid[]) returns boolean
language plpgsql volatile set search_path='' as $$
declare ctx weft.plugin_contexts; readable boolean;
begin
  if (cardinality(p_read)<=500 and array_position(p_read,null) is null) is not true then return false; end if;
  ctx := weft.interactive_enter(p_token,p_plugin,p_target);
  if ctx.id is null then return false; end if;
  select (select count(distinct r) from unnest(p_read) r)=count(*) into readable
    from weft.plugins p cross join lateral (
      select from weft.plugin_data d where d.company_id=p.company_id and d.plugin=p.id and d.id=any(p_read)
        and weft.interactive_scope(p.manifest,weft.interactive_action(p.manifest,ctx.interactive),d.resource)='contact'
        and not weft.purpose_stopped(p.id,d.resource,array[p_target])
      union all
      select from weft.plugin_company_records d where d.company_id=p.company_id and d.plugin=p.id and d.id=any(p_read)
        and d.company_scoped
        and weft.interactive_scope(p.manifest,weft.interactive_action(p.manifest,ctx.interactive),d.resource)='company'
    ) d where p.company_id=ctx.company_id and p.plugin_id=p_plugin;
  perform weft.interactive_leave(ctx.id);
  return readable;
end $$;
revoke all on function weft.interactive_readable(bytea,text,uuid,uuid[]) from public;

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

-- The state of the operation's own purpose, for the contact of the call and nobody else. Only
-- an operation that reads may ask: a saved record would keep what may only be displayed.
create function weft.interactive_consent(p_token bytea,p_plugin text,p_target uuid,p_subject uuid,p_purpose text)
returns text language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; answer text;
begin
  if p_subject is distinct from p_target then return null; end if;
  ctx := weft.interactive_enter(p_token,p_plugin,p_target);
  if ctx.id is null then return null; end if;
  select weft.consent_live(p_token,p_plugin,p_target,p_subject,p_purpose) into answer from weft.plugins p,
      lateral weft.interactive_action(p.manifest,ctx.interactive) action
    where p.company_id=weft.require_company() and p.plugin_id=p_plugin
      and action->>'purpose'=p_purpose and action->'writes'='false'::jsonb;
  perform weft.interactive_leave(ctx.id);
  return answer;
end $$;
revoke all on function weft.interactive_consent(bytea,text,uuid,uuid,text) from public;
grant execute on function weft.interactive_consent(bytea,text,uuid,uuid,text) to weft_business;

-- The plugin and the consent behind one call, for the two functions below. No role of the
-- application may call it: it tells the consent to an operation that writes too.
create function weft.interactive_live(
  p_token bytea,p_plugin text,p_target uuid,p_digest text,p_publisher text,p_version text
) returns table(installation uuid,publisher text,version text,manifest jsonb,action jsonb,consent boolean)
language plpgsql volatile set search_path='' as $$
declare ctx weft.plugin_contexts;
begin
  ctx := weft.interactive_enter(p_token,p_plugin,p_target);
  if ctx.id is null then return; end if;
  return query select r.*,a,not a ? 'purpose'
      or weft.consent_live(p_token,p_plugin,p_target,p_target,a->>'purpose') is not distinct from 'yes'
    from weft.plugin_runner_records_person(p_token,p_plugin,p_target,p_digest,p_publisher,p_version) r,
      lateral weft.interactive_action(r.manifest,ctx.interactive) a;
  perform weft.interactive_leave(ctx.id);
end $$;
revoke all on function weft.interactive_live(bytea,text,uuid,text,text,text) from public;

-- A withdrawn consent stops a running job like a lost session or a changed plugin.
create function weft.interactive_runner_person(
  p_token bytea,p_plugin text,p_target uuid,p_digest text,p_publisher text,p_version text
) returns table(installation uuid,publisher text,version text,manifest jsonb)
language sql volatile security definer set search_path='' as $$
  select installation,publisher,version,manifest from weft.interactive_live($1,$2,$3,$4,$5,$6) where consent
$$;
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
  -- The key of another person does not exist for this one.
  primary key (company_id,installation,person,key),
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
-- p_input is the SHA-256 that the host made of the input, in hex, and p_read the records
-- that the job read.
create function weft.interactive_check(
  p_token bytea,p_plugin text,p_target uuid,p_digest text,p_publisher text,p_version text,
  p_key uuid,p_input text,p_save boolean,p_read uuid[]
) returns table(status text,manifest jsonb)
language plpgsql volatile security definer set search_path='' as $$
declare
  company uuid:=weft.require_company();
  viewer uuid:=weft.require_web_credential();
  ctx weft.plugin_contexts;
  live record;
  receipt weft.interactive_receipts;
  salt uuid:=gen_random_uuid();
begin
  if p_save then perform weft.lock_team(company); end if;
  perform weft.lock_open_web_session();
  select * into live from weft.interactive_live(p_token,p_plugin,p_target,p_digest,p_publisher,p_version);
  if not found then return query select 'denied',null::jsonb; return; end if;
  select c.* into ctx from weft.plugin_contexts c where c.company_id=company and c.token_hash=p_token;
  if (live.action->'writes'='true'::jsonb) is distinct from (p_key is not null)
    or (p_key is null and p_save) or (p_key is not null and p_input !~ '^[0-9a-f]{64}$') is not false then
    return query select 'denied',null::jsonb; return; end if;
  if live.consent is not true then return query select 'consent_missing',live.manifest; return; end if;
  if weft.interactive_readable(p_token,p_plugin,p_target,p_read) is not true then
    return query select 'denied',null::jsonb; return; end if;
  if p_key is null then return query select 'ready',live.manifest; return; end if;
  select r.* into receipt from weft.interactive_receipts r
    where r.company_id=company and r.installation=live.installation and r.person=viewer and r.key=p_key;
  if found then
    return query select case when receipt.action=ctx.interactive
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
revoke all on function weft.interactive_check(bytea,text,uuid,text,text,text,uuid,text,boolean,uuid[]) from public;
grant execute on function weft.interactive_check(bytea,text,uuid,text,text,text,uuid,text,boolean,uuid[]) to weft_business;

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
