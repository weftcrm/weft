-- SPDX-License-Identifier: AGPL-3.0-only
-- An interactive operation may name in `linked` company record types whose records have people.
-- It reaches the records whose only person is the contact of the call, and creates such records.
-- Everything else about these types stays as 0131 left it: refused.

-- Says of the call that `call_xact` opened whether it reads or writes a type of `linked`.
alter table weft.plugin_contexts add column call_linked boolean not null default false;

-- 'company' for a catalogue in `reads`, 'linked' for a type in `linked`, 'contact' for the
-- plugin's records of one contact, null for the rest. The records that prove a consent are never
-- 'linked': an operation must not write the proof that lets it run.
create or replace function weft.interactive_scope(card jsonb, action jsonb, resource text) returns text
language sql immutable set search_path='' as $$
  select case
    when card#>'{data,adds,companyRecordTypes}' ? resource then case
      when weft.company_only(card,resource) then
        case when action->'reads' ? resource
          and (card->'data'->'companySchemas'->resource ? 'access') is not true then 'company' end
      when action->'linked' ? resource
        and (resource in (card#>>'{data,consentEvidence,proof}',card#>>'{data,consentEvidence,state}'))
          is not true then 'linked' end
    when card#>'{data,adds,recordTypes}' ? resource then 'contact' end
$$;

-- The contact, only while a type of `linked` is read or written. The consent of the same call is
-- weighed outside of it: a proof that belongs to two people stays a proof.
create function weft.interactive_linked() returns uuid
language sql stable security definer set search_path='' as $$
  select c.target from weft.plugin_contexts c where c.company_id=weft.current_company_id()
    and c.call_xact=pg_current_xact_id_if_assigned() and c.call_linked limit 1
$$;
revoke all on function weft.interactive_linked() from public;

-- A new record has no person until the next statement binds it, and the triggers that stop an
-- erased purpose must find it in between. So a record without people passes here, and
-- weft.company_link asks for the link.
create policy plugin_interactive on weft.plugin_company_records as restrictive for all
  using (case when (select weft.interactive_linked()) is null then true
    else weft.interactive_alone(id,(select weft.interactive_linked())) end);

-- A live link to the contact, no link to anybody else, also an ended one, and what records.read asks.
create function weft.interactive_own(ctx weft.plugin_contexts, d weft.plugin_company_records) returns boolean
language sql stable set search_path='' as $$
  select weft.interactive_alone(d.id,ctx.target)
    and weft.company_link(ctx.person,d.id,false) is not null
    and not weft.purpose_stopped(d.plugin,d.resource,weft.purpose_subjects(d.id))
$$;
revoke all on function weft.interactive_own(weft.plugin_contexts,weft.plugin_company_records) from public;

create or replace function weft.interactive_enter(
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
  if not weft.interactive_open() then return null; end if;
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
    then jsonb_array_length(action->'reads')>4 else action ? 'reads' end)
    or (case jsonb_typeof(action->'linked') when 'array'
    then jsonb_array_length(action->'linked')>8 else action ? 'linked' end) then return null; end if;
  if p_resource is not null then scope := weft.interactive_scope(card,action,p_resource); end if;
  if scope is null or (scope='company' and p_write) then return null; end if;
  update weft.plugin_contexts set call_xact=pg_current_xact_id(),call_linked=scope='linked',
    call_target=case scope when 'company' then company else p_target end
    where id=ctx.id returning * into ctx;
  return ctx;
end $$;

-- The right on a record of `linked` is on the record, not on its type. A read proves it in an earlier
-- statement and only by key, so it is proved here again, on the row that gives the value. So is the
-- web session, which can end between the two.
create or replace function weft.interactive_page(ctx weft.plugin_contexts,p_plugin text,p_resource text,p_fields text[],
  p_record_key text,p_after text,p_limit integer) returns jsonb
language sql stable set search_path='' as $$
  with found as (
    select d.id,d.record_key,(select jsonb_object_agg(key,value) from jsonb_each(to_jsonb(d)) where key=any(p_fields)) item
      from weft.plugins p cross join lateral (
        select r.id,r.record_key,r.label,r.value,r.version from weft.plugin_data r where r.company_id=p.company_id
          and r.plugin=p.id and r.contact_id=ctx.call_target and r.resource=p_resource
        union all
        select r.id,r.record_key,r.label,r.value,r.version from weft.plugin_company_records r where r.company_id=p.company_id
          and r.plugin=p.id and r.resource=p_resource and r.company_scoped<>ctx.call_linked
          and case when ctx.call_linked then weft.interactive_own(ctx,r) else ctx.call_target=p.company_id end
      ) d
      where ctx.person=weft.require_web_credential() and p.company_id=ctx.company_id and p.plugin_id=p_plugin
        and (p_record_key is null or d.record_key=p_record_key)
        and (p_after is null or d.record_key collate "C">p_after collate "C")
      order by d.record_key collate "C" limit p_limit+1
  ), counted as (
    select f.*,row_number() over w n,sum(octet_length(f.item::text)+2) over w bytes from found f
      window w as (order by f.record_key collate "C")
  )
  select jsonb_build_object('items',coalesce(jsonb_agg(c.item order by c.n),'[]'),
      'ids',coalesce(jsonb_agg(c.id order by c.n),'[]'),
      'next_cursor',case when count(*)<(select count(*) from found) then max(c.record_key collate "C") end)
    from counted c where c.n<=p_limit and (c.n=1 or c.bytes+128<=49152)
$$;

-- The ordinary function finds the key in one statement and weft.interactive_page gives the value in
-- the next. A record that stopped being readable in between answers as a key that was never used:
-- 'denied' for company records, as weft.company_record says, and 'missing' for those of one contact.
create or replace function weft.interactive_record_read(p_token bytea,p_plugin text,p_target uuid,p_resource text,
  p_record_key text,p_fields text[]) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; answer jsonb; page jsonb;
begin
  ctx := weft.interactive_enter(p_token,p_plugin,p_target,coalesce(p_resource,''));
  if ctx.id is null then return '{"status":"denied"}'; end if;
  answer := weft.plugin_record_read(p_token,p_plugin,ctx.call_target,p_resource,p_record_key,p_fields);
  if answer->>'status'='ok' then
    page := weft.interactive_page(ctx,p_plugin,p_resource,p_fields,p_record_key,null,1);
    answer := case when page#>'{items,0}' is not null
        then jsonb_build_object('status','ok','record',page#>'{items,0}','ids',page->'ids')
      when ctx.call_linked or ctx.call_target=ctx.company_id then '{"status":"denied"}'
      else '{"status":"missing"}' end;
  end if;
  perform weft.interactive_leave(ctx.id);
  return answer;
end $$;

-- The records and their ids come from the one statement of weft.record_series.
create function weft.interactive_record_series(p_token bytea,p_plugin text,p_target uuid,p_resource text,p_prefix text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; answer jsonb;
begin
  ctx := weft.interactive_enter(p_token,p_plugin,p_target,coalesce(p_resource,''));
  if ctx.id is null then return '{"status":"denied"}'; end if;
  answer := weft.record_series(p_token,p_plugin,ctx.call_target,p_resource,p_prefix);
  perform weft.interactive_leave(ctx.id);
  return answer;
end $$;
revoke all on function weft.interactive_record_series(bytea,text,uuid,text,text) from public;
grant execute on function weft.interactive_record_series(bytea,text,uuid,text,text) to weft_business;

create or replace function weft.interactive_readable(ctx weft.plugin_contexts,p_plugin text,p_read uuid[]) returns boolean
language sql stable set search_path='' as $$
  select (cardinality(p_read)<=500 and array_position(p_read,null) is null) is true
    and (select count(distinct r) from unnest(p_read) r)=(
      select count(*) from weft.plugins p
        cross join lateral weft.interactive_action(p.manifest,ctx.interactive) a cross join lateral (
        select from weft.plugin_data d where d.company_id=p.company_id and d.plugin=p.id and d.id=any(p_read)
          and weft.interactive_scope(p.manifest,a,d.resource)='contact'
          and not weft.purpose_stopped(p.id,d.resource,array[ctx.target])
        union all
        select from weft.plugin_company_records d where d.company_id=p.company_id and d.plugin=p.id and d.id=any(p_read)
          and case weft.interactive_scope(p.manifest,a,d.resource) when 'company' then d.company_scoped
            when 'linked' then weft.interactive_own(ctx,d) end
      ) d where p.company_id=ctx.company_id and p.plugin_id=p_plugin)
$$;

create or replace function weft.interactive_record_write(p_token bytea,p_plugin text,p_target uuid,p_op text,p_resource text,
  p_record_key text,p_fields jsonb,p_expected_version integer,p_idempotency_key uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; tried boolean; answer jsonb:='{"status":"denied"}';
begin
  if (p_op in ('create','update')) is not true or p_idempotency_key is not null
    or (p_fields ? 'policy' and lower((p_fields#>'{policy,subjects}')::text)::jsonb
      is distinct from jsonb_build_array(p_target)) then return '{"status":"denied"}'; end if;
  ctx := weft.interactive_enter(p_token,p_plugin,p_target,coalesce(p_resource,''),true);
  if ctx.id is null then return '{"status":"denied"}'; end if;
  -- The call is open now, so there is no way out before weft.interactive_leave. An exception undoes
  -- the opening with everything else.
  tried := ctx.commit_xact=pg_current_xact_id() and (p_op='create' or not ctx.call_linked);
  if tried then
    answer := weft.plugin_record_write(p_token,p_plugin,p_target,p_op,p_resource,p_record_key,p_fields,
      p_expected_version,null);
  end if;
  perform weft.interactive_leave(ctx.id);
  -- The key of a record that this call may not see is taken all the same: a conflict, as in 0131.
  if tried and ctx.call_linked and answer->>'status'='denied' and exists(select from weft.plugin_company_records d
      join weft.plugins p on p.company_id=d.company_id and p.id=d.plugin
      where d.company_id=ctx.company_id and p.plugin_id=p_plugin and d.resource=p_resource and d.record_key=p_record_key)
    then return '{"status":"record_exists"}'; end if;
  return answer;
end $$;

-- What Weft itself tells an operation when it starts, in the one statement that proves the web
-- session and the right on the contact. 'site' is the branch of the contact, which always has exactly one. 'proof' is the
-- record that proves the live consent of the operation's purpose, the first by key when there are
-- more: its key, for the plugin, and what weft.valid_evidence weighs, for the host. Another record
-- can take the key, and a consent can end and come back, so the key alone names no proof. It is
-- null when no proof holds, and for an operation without a purpose. The host asks again at the end
-- and compares the whole answer.
create function weft.interactive_start(p_token bytea,p_plugin text,p_target uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare ctx weft.plugin_contexts; answer jsonb;
begin
  ctx := weft.interactive_enter(p_token,p_plugin,p_target);
  if ctx.id is null then return null; end if;
  select jsonb_build_object('site',c.site_id,'proof',(
    select jsonb_build_object('key',proof.record_key,'evidence',evidence) from weft.plugins p
      cross join lateral weft.interactive_action(p.manifest,ctx.interactive) a
      cross join lateral (select p.manifest#>'{data,consentEvidence}' e) spec
      join weft.record_subjects l on l.company_id=p.company_id and l.kind='plugin' and l.subject_id=p_target
      join weft.plugin_company_records state on state.company_id=p.company_id and state.plugin=p.id
        and state.id=l.record_id and state.resource=e->>'state'
      join weft.plugin_company_records proof on proof.company_id=p.company_id and proof.plugin=p.id
        and proof.resource=e->>'proof' and proof.record_key=state.value->>(e#>>'{fields,proofRef}')
      cross join lateral jsonb_build_object('state',state.id,'version',state.version,
        'proof',proof.id,'proofVersion',proof.version) evidence
      where p.company_id=ctx.company_id and p.plugin_id=p_plugin
        and weft.valid_evidence(p_target,a->>'purpose',evidence)
      order by proof.record_key collate "C",state.id limit 1)) into answer
    from weft.contacts c where ctx.person=weft.require_web_credential() and c.company_id=ctx.company_id and c.id=p_target
      and (weft.plugin_context_for(p_token,ctx.person,p_plugin,'core.plugin.records@1',p_target,clock_timestamp())).id is not null;
  perform weft.interactive_leave(ctx.id);
  return answer;
end $$;
revoke all on function weft.interactive_start(bytea,text,uuid) from public;
grant execute on function weft.interactive_start(bytea,text,uuid) to weft_business;
