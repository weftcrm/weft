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

-- A company record may grant subject changes independently of value edits.
create or replace function weft.plugin_card_shape(p_card jsonb) returns boolean language plpgsql immutable set search_path='' as $$
declare
  schemas jsonb := p_card#>'{data,companySchemas}';
  types jsonb := p_card#>'{data,adds,companyRecordTypes}';
  evidence jsonb := p_card#>'{data,consentEvidence}';
  names jsonb := evidence->'fields';
  fields jsonb := schemas->(evidence->>'state')->'publicFields';
begin
  if weft.company_card_shape(p_card) is not true then return false; end if;
  if exists(select from jsonb_each(schemas) s where (types ? s.key) is not true
    or coalesce(s.value->>'visibility','any') not in ('any','all')) then return false; end if;
  if exists(select from jsonb_each(schemas) s where s.value ? 'immutable'
    and jsonb_typeof(s.value->'immutable') is distinct from 'boolean') then return false; end if;
  if exists(select from jsonb_array_elements(p_card#>'{data,grants}') g
    where g->>'op'='link' and ((types ? (g->>'resource')) is not true
      or g->'fields' is distinct from '["subject"]'::jsonb)) then return false; end if;
  if evidence is null then return true; end if;
  if jsonb_typeof(fields) is distinct from 'object' or jsonb_typeof(names) is distinct from 'object'
    or exists(select from jsonb_each(names) n where jsonb_typeof(n.value)<>'string'
      or n.key not in ('purpose','proofRef','revoked','revokedAt'))
    then return false; end if;
  return (types ? (evidence->>'proof') and types ? (evidence->>'state')
    and evidence->>'proof'<>evidence->>'state'
    and coalesce(schemas->(evidence->>'state')->'immutable','false'::jsonb) <> 'true'::jsonb
    and jsonb_array_length(evidence->'purposes') between 1 and 64
    and not exists(select from jsonb_array_elements(evidence->'purposes') v
      where jsonb_typeof(v)<>'string' or v#>>'{}' !~ '^[a-z][a-z0-9_.-]{0,63}$')
    and names->>'purpose'<>names->>'proofRef'
    and fields->>(names->>'purpose')='text' and fields->>(names->>'proofRef')='text'
    and fields->>(names->>'revoked')='boolean'
    and (not names ? 'revokedAt' or fields->>(names->>'revokedAt')='timestamp')) is true;
exception when data_exception then return false;
end $$;

create or replace function weft.plugin_records_declared(p_card jsonb) returns boolean
language sql stable set search_path='' as $$
  select exists (select from jsonb_array_elements(p_card#>'{data,grants}') g
    where ((p_card#>'{data,adds,recordTypes}') ? (g->>'resource')
        or (p_card#>'{data,adds,companyRecordTypes}') ? (g->>'resource'))
      and g->>'op' in ('read','create','update','link') and jsonb_typeof(g->'fields')='array')
$$;

create or replace function weft.company_record(p_token bytea,p_plugin text,p_target uuid,p_op text,p_resource text,
  p_key text,p_read text[],p_fields jsonb,p_version integer,p_receipt uuid) returns jsonb
language plpgsql volatile set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid;
  ctx weft.plugin_contexts%rowtype;
  card weft.plugins%rowtype;
  item weft.plugin_company_records%rowtype;
  needed text[];
  linked uuid;
  fact uuid := gen_random_uuid();
  action_name text;
  subject uuid;
  active weft.record_subjects%rowtype;
  evidence jsonb;
  binding jsonb;
  asset_id uuid;
  purpose_name text;
  mapping jsonb;
begin
  if p_op <> 'read' then perform weft.lock_team(tenant); end if;
  viewer := weft.require_web_credential();
  select * into card from weft.plugins p where p.company_id=tenant and p.plugin_id=p_plugin and p.state='enabled' for share;
  if not found or ((card.manifest#>'{data,adds,companyRecordTypes}') ? p_resource) is not true then
    return '{"status":"denied"}';
  end if;
  ctx := weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_target,clock_timestamp());
  if ctx.id is null then return '{"status":"denied"}'; end if;
  if (p_key ~ '^[a-z0-9][a-z0-9_-]{0,62}$') is not true or p_receipt is not null then
    return '{"status":"invalid"}';
  end if;
  if p_op='read' and p_read is not null then
    needed := p_read;
    if cardinality(needed) not between 1 and 4 or array_ndims(needed)<>1 or array_lower(needed,1)<>1
      or (select count(distinct f) from unnest(needed) f)<>cardinality(needed)
      or not needed <@ array['record_key','version','label','value']
      then return '{"status":"invalid"}'; end if;
  elsif p_op in ('link','unlink','bindAsset') then
    if p_version is null or p_version<1 or jsonb_typeof(p_fields) is distinct from 'object'
      or (p_fields->>'subject' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$') is not true
      then return '{"status":"invalid"}'; end if;
    subject := (p_fields->>'subject')::uuid;
    needed := case when p_op='bindAsset' then array['value'] else array['subject'] end;
  elsif p_op in ('create','update') and jsonb_typeof(p_fields)='object' then
    needed := array(select jsonb_object_keys(p_fields));
    if (p_fields ? 'label' and (jsonb_typeof(p_fields->'label')<>'string' or octet_length(p_fields->>'label') not between 1 and 256))
      or pg_column_size(p_fields->'value')>16384 then return '{"status":"invalid"}'; end if;
    if p_op='create' then
      if p_version is not null or cardinality(needed)<>3 or not needed <@ array['label','value','policy']
        then return '{"status":"invalid"}'; end if;
      needed := array['record_key','label','value'];
      -- A write-only grant must not double as an existence probe.
      if not exists (select from jsonb_array_elements(card.manifest#>'{data,grants}') g
          where g->>'resource'=p_resource and g->>'op'='read'
            and (g->'fields') ?| array['record_key','label','value','version']) then
        return '{"status":"denied"}';
      end if;
    elsif p_version is null or p_version<1 or cardinality(needed)=0 or not needed <@ array['label','value']
      then return '{"status":"invalid"}'; end if;
  else return '{"status":"invalid"}';
  end if;
  -- Refuse before record lookup, even with an explicit update grant.
  if p_op='update' and p_fields ? 'value'
    and card.manifest->'data'->'companySchemas'->p_resource->'immutable'='true'::jsonb
    then return '{"status":"denied"}'; end if;
  if weft.company_declared(card.manifest,p_resource,
    case p_op when 'unlink' then 'link' when 'bindAsset' then 'update' else p_op end,needed) is not true
    then return '{"status":"denied"}'; end if;
  update weft.plugin_contexts set calls_used=calls_used+1
    where id=ctx.id and calls_used<16 and expires_at>clock_timestamp();
  if not found then return '{"status":"budget_exceeded"}'; end if;

  if p_op='read' then
    select d.* into item from weft.plugin_company_records d where d.company_id=tenant and d.plugin=card.id
      and d.resource=p_resource and d.record_key=p_key and weft.company_link(viewer,d.id,false) is not null;
    if not found then return '{"status":"denied"}'; end if;
    return jsonb_build_object('status','ok','record',
      (select jsonb_object_agg(key,value) from jsonb_each(to_jsonb(item)) where key=any(needed)));
  end if;
  select * into item from weft.plugin_company_records d where d.company_id=tenant and d.plugin=card.id
    and d.resource=p_resource and d.record_key=p_key for update;
  if found then
    linked := weft.company_link(viewer,item.id,true);
    -- Joint visibility also gates writes, before disclosing a version.
    if linked is null or (card.manifest->'data'->'companySchemas'->p_resource->>'visibility'='all'
        and weft.company_link(viewer,item.id,false) is null) then return '{"status":"denied"}'; end if;
    if p_op='create' then return '{"status":"record_exists"}'; end if;
    evidence := card.manifest#>'{data,consentEvidence}';
    mapping := evidence->'fields';
    if subject is not null then
      select * into active from weft.record_subjects s where s.company_id=tenant and s.kind='plugin'
        and s.record_id=item.id and s.ended_at is null
        and (p_op='link' or s.subject_id=subject) order by s.restricted desc limit 1;
      -- End the original link, checking the current survivor for an unlink.
      if not found or not exists(
        with recursive targets(id) as (
          select subject
          union
          select c.merged_into from targets t join weft.contacts c on c.id=t.id
            where p_op='unlink' and c.company_id=tenant and c.merged_into is not null
        )
        select from targets t join weft.contacts c on c.id=t.id
          where c.company_id=tenant and c.merged_into is null
            and weft.company_contact_allowed(viewer,c,active.restricted,true))
        then return '{"status":"denied"}'; end if;
    end if;
    if item.version<>p_version then
      if p_op in ('link','unlink') and
         weft.company_declared(card.manifest,p_resource,'read',array['version']) is not true
        then return '{"status":"denied"}'; end if;
      return jsonb_build_object('status','version_conflict','current_version',item.version);
    end if;
    action_name := 'core.plugin.record.updated';
    if p_op='bindAsset' then
      purpose_name := p_fields->>'purpose';
      if (item.resource=evidence->>'state' and (evidence->'purposes') ? purpose_name
          and weft.company_declared(card.manifest,evidence->>'proof','read',array['version'])
          and p_fields->>'asset' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$') is not true
        then return '{"status":"denied"}'; end if;
      asset_id := (p_fields->>'asset')::uuid;
      select jsonb_build_object('proof',d.id,'proofVersion',d.version,'state',item.id,'version',item.version)
        into binding from weft.plugin_company_records d where d.company_id=tenant and d.plugin=card.id
          and d.resource=evidence->>'proof' and d.record_key=p_fields->>'proof'
          and to_jsonb(d.version)=p_fields->'proofVersion' and weft.company_link(viewer,d.id,false) is not null;
      if not found or not weft.valid_evidence(subject,purpose_name,binding) then return '{"status":"denied"}'; end if;
      update weft.private_assets a set consent_purpose=purpose_name,link_hash=null,expires_at=null,
        bindings=bindings || jsonb_build_object(subject::text,binding)
        where a.company_id=tenant and a.id=asset_id and a.purpose='consent' and a.revoked_at is null
          and (a.consent_purpose is null or a.consent_purpose=purpose_name)
          and exists(select from weft.record_subjects s where s.company_id=tenant and s.kind='asset'
            and s.record_id=a.id and s.subject_id=subject)
          and not exists(select from weft.record_subjects s join weft.contacts c on c.id=s.subject_id
            where s.company_id=tenant and s.kind='asset' and s.record_id=a.id
              and (c.merged_into is not null or c.assignee is distinct from viewer or
                ('files'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))) is not true));
      if not found then return '{"status":"denied"}'; end if;
    else
      if p_op='link' then
        if 64<=(select count(*) from weft.record_subjects where company_id=tenant and kind='plugin'
          and record_id=item.id and ended_at is null) then return '{"status":"denied"}'; end if;
        insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
          values(tenant,'plugin',item.id,subject,active.origin,active.label,active.restricted) on conflict do nothing;
        if not found then return '{"status":"denied"}'; end if;
      elsif p_op='unlink' then
        if not exists(select from weft.record_subjects where company_id=tenant and kind='plugin'
          and record_id=item.id and subject_id<>subject and ended_at is null) then return '{"status":"denied"}'; end if;
        update weft.record_subjects set ended_at=clock_timestamp() where id=active.id;
      else
        -- Revocation is terminal for this state record, including after rebinding.
        if item.resource=evidence->>'state' and p_fields ? 'value' and
          (item.value->(mapping->>'revoked')='true'::jsonb or
           coalesce(item.value->(mapping->>'revokedAt'),'null')<>'null') then return '{"status":"denied"}'; end if;
      end if;
      update weft.plugin_company_records set
        label=case when p_op='update' then coalesce(p_fields->>'label',item.label) else item.label end,
        value=case when p_op='update' then coalesce(p_fields->'value',item.value) else item.value end,
        version=item.version+1 where id=item.id returning * into item;
    end if;
  elsif p_op='create' then
    begin
      insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
        values(tenant,card.id,p_resource,p_key,p_fields->>'label',p_fields->'value') returning * into item;
      perform weft.bind_subjects('plugin',item.id,ctx.target,p_fields->'policy');
    exception when data_exception or insufficient_privilege or unique_violation then
      return '{"status":"denied"}';
    end;
    linked := ctx.target;
    action_name := 'core.plugin.record.created';
  else return '{"status":"denied"}';
  end if;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web',action_name,1,'contact',linked,'plugin_actions',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web',action_name,1,'contact',linked,
    jsonb_build_object('operation',p_op,'installation',card.id,'record_id',item.id,'version',item.version));
  perform weft.close_attempt_row(fact);
  return jsonb_build_object('status','saved','record_key',p_key,'version',item.version,'fact_id',fact);
end $$;
