-- SPDX-License-Identifier: AGPL-3.0-only
-- Preserve the serialized receipt and local edit checks from 0071.
drop function weft.import_apply_contact(
  uuid, uuid, bytea, text, text, integer, bytea, text, uuid, text, text, text, text, uuid, uuid, uuid, timestamptz, text, text
);
create function weft.import_apply_contact(
  p_call uuid,
  p_session uuid,
  p_token_hash bytea,
  p_source_table text,
  p_source_key text,
  p_transform_version integer,
  p_fingerprint bytea,
  p_batch_key text,
  p_target_id uuid,
  p_kind text,
  p_name text,
  p_source text,
  p_address text,
  p_site uuid,
  p_assignee uuid,
  p_created_by uuid,
  p_created_at timestamptz,
  p_email text,
  p_phone text,
  p_status_id uuid default null
) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    sess weft.import_sessions%rowtype;
    existing weft.import_records%rowtype;
    target_contact weft.contacts%rowtype;
    has_local_edits boolean;
    receipt_id uuid;
  begin
    sess := weft.import_require_open_session(p_session, p_token_hash, 'contacts', p_batch_key);

    if p_status_id is not null and not exists (
      select from weft.contact_statuses where company_id = company and id = p_status_id
    ) then
      raise exception 'import_invalid_status' using errcode = '22023';
    end if;
    if not exists (select from weft.sites s where s.company_id = company and s.id = p_site) then
      raise exception 'import_invalid_site' using errcode = '22023';
    end if;
    if not weft.import_person_in_company(company, p_assignee, p_site) then
      raise exception 'import_invalid_assignee' using errcode = '22023';
    end if;
    if not weft.import_person_in_company(company, p_created_by, null) then
      raise exception 'import_invalid_author' using errcode = '22023';
    end if;

    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'weft.import_contact:' || company::text || ':' || sess.source || ':'
          || p_source_table || ':' || p_source_key,
        0
      )
    );

    select r.* into existing
      from weft.import_records r
     where r.company_id = company
       and r.source = sess.source
       and r.source_table = p_source_table
       and r.source_key = p_source_key
     for update;

    if existing.id is not null then
      if existing.target_kind <> 'contact' then
        raise exception 'import_target_kind_mismatch' using errcode = '22023';
      end if;
      if p_transform_version < existing.transform_version then
        raise exception 'import_version_downgrade' using errcode = '22023';
      end if;
      if existing.fingerprint = p_fingerprint
         and existing.transform_version = p_transform_version
         and existing.outcome in ('applied', 'updated') then
        raise exception 'import_already_applied' using errcode = 'P0005';
      end if;

      select c.* into target_contact
        from weft.contacts c
       where c.company_id = company and c.id = existing.target_id
       for update;

      has_local_edits := exists (
        select from weft.audit_facts f
         where f.company_id = company
           and f.target_kind = 'contact'
           and f.target_id = existing.target_id
           and f.outcome = 'succeeded'
           and f.action_id not in ('core.contact.imported', 'core.contact.import_conflict')
           and f.occurred_at >= existing.first_imported_at
      );

      if target_contact.id is null or target_contact.merged_into is not null or has_local_edits then
        if existing.outcome = 'conflict' then
          raise exception 'import_conflict_recorded' using errcode = 'P0006';
        end if;
        raise exception 'import_conflict' using errcode = 'P0004';
      end if;

      update weft.contacts
         set status_id = coalesce(p_status_id, status_id),
             kind = p_kind,
             name = p_name,
             source = p_source,
             address = p_address,
             site_id = p_site,
             assignee = p_assignee
       where company_id = company and id = existing.target_id;

      delete from weft.contact_channels
       where company_id = company and contact_id = existing.target_id and kind = 'email';
      if p_email is not null then
        insert into weft.contact_channels (company_id, contact_id, kind, value)
        values (company, existing.target_id, 'email', p_email);
      end if;

      delete from weft.contact_channels
       where company_id = company and contact_id = existing.target_id and kind = 'phone';
      if p_phone is not null then
        insert into weft.contact_channels (company_id, contact_id, kind, value)
        values (company, existing.target_id, 'phone', p_phone);
      end if;

      update weft.import_records
         set session_id = sess.id,
             transform_version = p_transform_version,
             fingerprint = p_fingerprint,
             outcome = 'updated',
             batch_key = p_batch_key,
             last_fact_id = p_call,
             original_author = p_created_by,
             original_created_at = coalesce(p_created_at, original_created_at),
             updated_at = now()
       where company_id = company and id = existing.id;

      return jsonb_build_object(
        'outcome', 'updated',
        'targetId', existing.target_id,
        'receiptId', existing.id
      );
    end if;

    insert into weft.contacts
      (company_id, id, kind, name, source, address, site_id, assignee, created_by, created_at, status_id)
    values (
      company, p_target_id, p_kind, p_name, p_source, p_address,
      p_site, p_assignee, p_created_by, coalesce(p_created_at, now()), p_status_id
    );

    if p_email is not null then
      insert into weft.contact_channels (company_id, contact_id, kind, value)
      values (company, p_target_id, 'email', p_email)
      on conflict (company_id, contact_id, kind, value) do nothing;
    end if;
    if p_phone is not null then
      insert into weft.contact_channels (company_id, contact_id, kind, value)
      values (company, p_target_id, 'phone', p_phone)
      on conflict (company_id, contact_id, kind, value) do nothing;
    end if;

    insert into weft.import_records (
      company_id, session_id, source, source_table, source_key,
      transform_version, fingerprint, target_kind, target_id,
      outcome, batch_key, last_fact_id, original_author, original_created_at
    ) values (
      company, sess.id, sess.source, p_source_table, p_source_key,
      p_transform_version, p_fingerprint, 'contact', p_target_id,
      'applied', p_batch_key, p_call, p_created_by, coalesce(p_created_at, now())
    )
    returning id into receipt_id;

    return jsonb_build_object(
      'outcome', 'applied',
      'targetId', p_target_id,
      'receiptId', receipt_id
    );
  end
  $$;
revoke all on function weft.import_apply_contact(
  uuid, uuid, bytea, text, text, integer, bytea, text, uuid, text, text, text, text, uuid, uuid, uuid, timestamptz, text, text, uuid
) from public;
grant execute on function weft.import_apply_contact(
  uuid, uuid, bytea, text, text, integer, bytea, text, uuid, text, text, text, text, uuid, uuid, uuid, timestamptz, text, text, uuid
) to weft_business;

alter table weft.activities
  add column deadline_date date check (isfinite(deadline_date)),
  add column starts_on date,
  add column ends_on date,
  add check ((starts_on is null and ends_on is null) or
    (starts_on is not null and ends_on is not null and isfinite(starts_on)
      and isfinite(ends_on) and ends_on >= starts_on));

create or replace function weft.activity_projection(p_activity weft.activities,p_person uuid,p_contact_name text)
returns jsonb language sql stable set search_path='' as $$
  select weft.activity_projection_base(p_activity,p_person,p_contact_name) ||
    jsonb_strip_nulls(jsonb_build_object('deadlineDate',p_activity.deadline_date,
      'startsOn',p_activity.starts_on,'endsOn',p_activity.ends_on)) ||
    coalesce((select jsonb_build_object('imported',true,'originalAuthorName',
        weft.person_name_for(p_person,r.original_author),'originalOccurredAt',r.original_created_at)
      from weft.import_records r where r.company_id=p_activity.company_id and r.id=p_activity.receipt_id),'{}') ||
    coalesce((select jsonb_build_object('outcome',jsonb_build_object('code',code,'it',it,'en',en))
      from weft.agenda_settings where company_id=p_activity.company_id and code=p_activity.outcome_code
      order by seq desc limit 1),'{}')
$$;

create or replace function weft.import_timeline(p_session uuid,p_token_hash bytea,p_batch_key text,
  p_source_table text,p_source_key text,p_version integer,p_row jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  contact uuid;
  author uuid;
  instant timestamptz;
  item uuid := gen_random_uuid();
  item_kind text := p_row->>'kind';
  site uuid;
  assignee uuid;
  outcome_key text := p_row->>'outcome';
  zone text := p_row->>'timeZone';
  scheduled timestamptz;
  first_day date;
  last_day date;
  due date;
  digest bytea := sha256(convert_to(p_row::text,'UTF8'));
  receipt uuid;
begin
  perform weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session,p_token_hash,'timeline',p_batch_key);
  contact := (p_row->>'contactId')::uuid;
  author := (p_row->>'authorId')::uuid;
  instant := (p_row->>'createdAt')::timestamptz;
  assignee := (p_row->>'assignee')::uuid;
  if p_batch_key is distinct from sess.batch_key or p_version is distinct from sess.adapter_version
     or p_version is distinct from 1
     or (p_row->>'createdAt' ~ '(Z|[+-][0-9]{2}:[0-9]{2})$') is not true
     or (p_row->>'deadline' is not null and p_row->>'deadline' !~ '(Z|[+-][0-9]{2}:[0-9]{2})$')
     or instant is null or not isfinite(instant) or author is null
     or weft.import_person_in_company(tenant,author,null) is not true or contact is null then
    raise exception 'invalid timeline import' using errcode='22023';
  end if;
  select * into prior from weft.import_records r where r.company_id=tenant
    and r.source=sess.source and r.source_table=p_source_table and r.source_key=p_source_key for update;
  if found then
    if prior.target_kind=item_kind and prior.fingerprint=digest and prior.transform_version=p_version then
      return jsonb_build_object('outcome','skipped','targetId',prior.target_id,'receiptId',prior.id);
    end if;
    return jsonb_build_object('outcome','conflict');
  end if;
  insert into weft.import_records(company_id,session_id,source,source_table,source_key,
    transform_version,fingerprint,target_kind,target_id,outcome,batch_key,original_author,original_created_at)
    values(tenant,sess.id,sess.source,p_source_table,p_source_key,p_version,digest,item_kind,item,
      'applied',sess.batch_key,author,instant) returning id into receipt;

  select c.site_id into strict site from weft.contacts c
    where c.company_id=tenant and c.id=contact and c.merged_into is null for update;
  if item_kind='activity' then
    if exists (
      select from jsonb_each_text(p_row) d
       where d.key in ('deadlineDate','startsOn','endsOn')
         and (d.value ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$') is not true
    ) then
      raise exception 'invalid activity date' using errcode='22023';
    end if;
    due := (p_row->>'deadlineDate')::date;
    if p_row ? 'startsOn' then
      if p_row ? 'startsAt' or p_row ? 'timeZone' then
        raise exception 'ambiguous activity schedule' using errcode='22023';
      end if;
      first_day := (p_row->>'startsOn')::date;
      last_day := coalesce((p_row->>'endsOn')::date,first_day);
      if last_day < first_day then
        raise exception 'invalid activity interval' using errcode='22023';
      end if;
      select time_zone into strict zone from weft.companies where id=tenant;
      scheduled := first_day::timestamp at time zone zone;
      if (scheduled at time zone zone)::date <> first_day then
        raise exception 'invalid activity date' using errcode='22023';
      end if;
    else
      if p_row ? 'endsOn' or (p_row->>'startsAt' ~ '(Z|[+-][0-9]{2}:[0-9]{2})$') is not true then
        raise exception 'invalid activity schedule' using errcode='22023';
      end if;
      scheduled := (p_row->>'startsAt')::timestamptz;
    end if;
    if weft.import_person_in_company(tenant,assignee,site) is not true
       or not exists(select from pg_catalog.pg_timezone_names z where z.name=zone)
       or scheduled is null or not isfinite(scheduled) then
      raise exception 'invalid historical activity' using errcode='22023';
    end if;
    if outcome_key is not null and not exists(select from weft.agenda_settings where code=outcome_key) then
      insert into weft.agenda_settings(company_id,code,en,it,active,changed_by)
        values(tenant,outcome_key,outcome_key,outcome_key,false,sess.opened_by);
    end if;
    -- Bind before commit but after insertion: the interactive task guard
    -- must not require the importer to be a restricted subject's assignee.
    insert into weft.activities(company_id,id,contact_id,origin_id,kind,title,assignee,created_by,
      scheduled_at,scheduled_local,time_zone,completed,outcome_code,receipt_id,deadline_date,starts_on,ends_on)
      values(tenant,item,contact,contact,p_row->>'activityKind',p_row->>'title',assignee,author,
        scheduled,scheduled at time zone zone,zone,(p_row->>'completed')::boolean,outcome_key,receipt,due,first_day,last_day);
    perform weft.bind_subjects('activity',item,contact,p_row->'policy',true);
  elsif item_kind='status_change' then
    insert into weft.contact_status_changes(company_id,id,contact_id,from_status,to_status,
      changed_by,changed_at,receipt_id,deadline)
      values(tenant,item,contact,(p_row->>'fromStatus')::uuid,(p_row->>'toStatus')::uuid,
        author,instant,receipt,(p_row->>'deadline')::timestamptz);
  else
    raise exception 'invalid timeline import' using errcode='22023';
  end if;
  return jsonb_build_object('outcome','applied','targetId',item,'receiptId',receipt);
exception
  when data_exception or integrity_constraint_violation then
    raise exception 'invalid timeline import' using errcode='22023';
end $$;
