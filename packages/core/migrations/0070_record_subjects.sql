-- SPDX-License-Identifier: AGPL-3.0-only
-- A subject is the original contact, even while absorbed. Moving a note or
-- task never rewrites the subject set or a previous decision on its text.
create table weft.record_subjects (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('note','activity','record','plugin')),
  record_id uuid not null,
  subject_id uuid not null,
  origin text not null,
  label text not null,
  restricted boolean not null,
  unique (company_id, id),
  unique (company_id, kind, record_id, subject_id),
  foreign key (company_id, subject_id) references weft.contacts(company_id, id)
);
create index record_subject_lookup on weft.record_subjects(company_id, subject_id);

create table weft.record_reviews (
  company_id uuid not null references weft.companies(id),
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  record_id uuid not null,
  reviewer uuid not null references weft_auth.users(id),
  reviewed_at timestamptz not null default clock_timestamp(),
  reason text not null check (reason ~ '[^[:space:]]' and length(reason) <= 1000),
  unique (company_id,id),
  unique (company_id,kind,record_id)
);
alter table weft.record_reviews enable row level security;
alter table weft.record_reviews force row level security;
create policy record_reviews_tenant on weft.record_reviews
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());
alter table weft.record_subjects enable row level security;
alter table weft.record_subjects force row level security;
create policy record_subjects_tenant on weft.record_subjects
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());
create trigger grants_insert after insert on weft.record_subjects
  referencing new table as added for each statement execute function weft.advance_grants();
create trigger grants_update after update on weft.record_subjects
  referencing old table as removed new table as added for each statement execute function weft.advance_grants();
create trigger grants_delete after delete on weft.record_subjects
  referencing old table as removed for each statement execute function weft.advance_grants();

-- No subject rows means an ordinary native record. For protected records
-- check every original subject AND every current survivor. An owner has no
-- override. Explicit sharing as an assignment remains an open policy question.
create function weft.subjects_visible(
  viewer uuid, item_kind text, item uuid, writing boolean default false
) returns boolean language plpgsql stable set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  field text := case when item_kind = 'activity' then 'activities' else 'notes' end;
  person weft.contacts%rowtype;
  link weft.record_subjects%rowtype;
  current_id uuid;
begin
  for link in select s.* from weft.record_subjects s
    where s.company_id = tenant and s.kind = item_kind and s.record_id = item
  loop
    current_id := link.subject_id;
    while current_id is not null loop
      select * into person from weft.contacts c where c.company_id = tenant and c.id = current_id;
      if not found or viewer is null or (link.restricted and person.assignee is distinct from viewer)
        or (field = any(weft.visible_fields(viewer,'contact',person.id,array[person.site_id],person.assignee))) is not true
        or (writing and weft.grant_covers(viewer,'contact','update',array[field],
          person.id,array[person.site_id],person.assignee) is not true) then
        return false;
      end if;
      current_id := person.merged_into;
    end loop;
  end loop;
  return true;
end $$;
revoke all on function weft.subjects_visible(uuid,text,uuid,boolean) from public;

-- Internal only. Import can populate another person's history, never read it.
-- Only a known operational origin with an explicit ordinary label is clear.
create function weft.bind_subjects(
  item_kind text, item uuid, anchor uuid, policy jsonb, importing boolean default false
) returns void language plpgsql volatile set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  source_name text := coalesce(policy->>'origin','unknown');
  classification text := coalesce(policy->>'label','unknown');
  subjects uuid[];
  private_text boolean;
begin
  if jsonb_typeof(policy->'subjects') is distinct from 'array'
    or jsonb_array_length(policy->'subjects') not between 1 and 64
    or source_name !~ '^[a-z][a-z0-9_.-]{0,63}$'
    or classification !~ '^[a-z][a-z0-9_.-]{0,63}$' then
    raise exception 'invalid subjects' using errcode = '22023';
  end if;
  subjects := array(select value::uuid from jsonb_array_elements_text(policy->'subjects'));
  if (anchor is not null and (anchor = any(subjects)) is not true)
    or cardinality(subjects) <> (select count(*) from weft.contacts c
      where c.company_id = tenant and c.id = any(subjects) and c.merged_into is null) then
    raise exception 'subject denied' using errcode = '42501';
  end if;
  private_text := classification <> 'operational' or source_name not in
    ('note','activity','chat','email','whatsapp','transcript','memory','record','plugin');
  insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
    select tenant,item_kind,item,s,source_name,classification,private_text from unnest(subjects) s;
  if not importing and not weft.subjects_visible(weft.require_full_person(),item_kind,item,true) then
    raise exception 'subject denied' using errcode = '42501';
  end if;
end $$;
revoke all on function weft.bind_subjects(text,uuid,uuid,jsonb,boolean) from public;

-- A review releases only the assignment restriction. Subject links, original
-- labels, field grants and the private reason survive. No public table access.
create function weft.review_record(p_kind text, p_id uuid, p_reason text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  perform weft.lock_team(tenant);
  if not exists (select from weft.record_subjects s where s.company_id = tenant
        and s.kind = p_kind and s.record_id = p_id and s.restricted)
    or not weft.subjects_visible(viewer,p_kind,p_id,true)
    or (p_kind = 'record' and not ('data' = any(weft.contract_fields(viewer,'record',p_id))))
    or (p_kind = 'plugin' and not exists (
      select from weft.plugin_data d join weft.plugins p on p.company_id=d.company_id and p.id=d.plugin
       where d.company_id=tenant and d.id=p_id and p.state='enabled'))
    or (p_kind = 'activity' and not exists (select from weft.activities where id=p_id))
    or (p_kind = 'note' and not exists (select from weft.notes where id=p_id)) then
    raise exception 'review denied' using errcode = '42501';
  end if;
  insert into weft.record_reviews(company_id,kind,record_id,reviewer,reason)
    values (tenant,p_kind,p_id,viewer,p_reason);
  update weft.record_subjects set restricted=false
    where company_id=tenant and kind=p_kind and record_id=p_id;
end $$;
revoke all on function weft.review_record(text,uuid,text) from public;
grant execute on function weft.review_record(text,uuid,text) to weft_business;

-- Filter the shared projections before pagination, link expansion or history.
alter function weft.contract_fields(uuid,text,uuid) rename to contract_fields_base;
create function weft.contract_fields(p_person uuid,p_kind text,p_id uuid) returns text[]
language sql stable set search_path = '' as $$
  select case when p_kind='record' and not weft.subjects_visible(p_person,p_kind,p_id)
    then '{}'::text[] else weft.contract_fields_base(p_person,p_kind,p_id) end
$$;
revoke all on function weft.contract_fields(uuid,text,uuid) from public;

alter function weft.record_contract_write(uuid,text,uuid,jsonb) rename to record_contract_write_base;
revoke all on function weft.record_contract_write_base(uuid,text,uuid,jsonb) from weft_business;
create function weft.record_contract_write(p_call uuid,p_action text,p_target uuid,p_input jsonb)
returns text[] language plpgsql volatile security definer set search_path = '' as $$
declare previous text[];
begin
  perform weft.lock_team(weft.require_company());
  if not weft.subjects_visible(weft.require_full_person(),'record',p_target,true) then
    raise exception 'record denied' using errcode = '42501';
  end if;
  previous := weft.record_contract_write_base(p_call,p_action,p_target,p_input);
  if p_action='core.record.created' and p_input ? 'policy' and not p_input ? 'sourceFact' then
    perform weft.bind_subjects('record',p_target,null,p_input->'policy');
  end if;
  return previous;
end $$;
revoke all on function weft.record_contract_write(uuid,text,uuid,jsonb) from public;
grant execute on function weft.record_contract_write(uuid,text,uuid,jsonb) to weft_business;

create or replace function weft.contact_notes_for(p_contact uuid)
returns table(id uuid,body text,author uuid,author_name text,created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare viewer uuid := weft.require_full_person();
begin
  return query select n.id,n.body,n.author,weft.person_name_for(viewer,n.author),n.created_at
    from weft.notes n join weft.contacts c on c.company_id=n.company_id and c.id=n.contact_id
    where n.company_id=weft.require_company() and n.contact_id=p_contact and c.merged_into is null
      and 'notes'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
      and weft.subjects_visible(viewer,'note',n.id)
    order by n.created_at desc,n.id desc;
end $$;

alter function weft.activity_origin_visible(uuid,weft.activities) rename to activity_origin_visible_base;
create function weft.activity_origin_visible(p_person uuid,p_activity weft.activities)
returns boolean language sql stable set search_path = '' as $$
  select weft.activity_origin_visible_base(p_person,p_activity)
     and weft.subjects_visible(p_person,'activity',p_activity.id)
$$;
revoke all on function weft.activity_origin_visible(uuid,weft.activities) from public;

-- Task edits and restores use the same test. A merge only changes contact_id.
create function weft.check_task_subjects() returns trigger
language plpgsql set search_path = '' as $$
declare task uuid := coalesce(new.id,old.id);
begin
  if exists (select from weft.record_subjects where kind='activity' and record_id=task)
    and not weft.subjects_visible(weft.require_full_person(),'activity',task,true) then
    raise exception 'activity target denied' using errcode='42501';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
revoke all on function weft.check_task_subjects() from public;
create trigger check_task_subjects before insert or update of title,assignee,completed,scheduled_at or delete
  on weft.activities for each row execute function weft.check_task_subjects();

-- The bell and the email landing page carry an opaque notification link.
-- Only notification_open resolves the contact after another visibility check.
create or replace function weft.task_notification_view(p_person uuid,p_notification weft.notifications)
returns jsonb language sql stable set search_path = '' as $$
  select jsonb_build_object('id',p_notification.id,'kind',p_notification.kind,
    'createdAt',to_char(p_notification.created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'read',p_notification.read_at is not null)
    || weft.actor_details(p_person,p_notification.actor,p_notification.connection)
    where weft.notification_visible(p_person,p_notification)
$$;

-- Bind before scheduling, so even the assignment trigger sees the restriction.
create function weft.add_subject_text(p_call uuid,p_contact uuid,p_policy jsonb,p_body text,
  p_kind text,p_local text,p_assignee uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare tenant uuid := weft.require_company();
begin
  perform weft.lock_team(tenant);
  if p_kind is null then
    perform weft.team_effect(p_call,'core.contact.note_added','contact',p_contact);
    perform weft.bind_subjects('note',p_call,p_contact,p_policy);
    insert into weft.notes(company_id,id,contact_id,body,author)
      values(tenant,p_call,p_contact,p_body,weft.require_full_person());
  else
    perform weft.bind_subjects('activity',p_call,p_contact,p_policy);
    perform weft.contact_add_activity(p_call,p_contact,p_kind,p_body,p_local,p_assignee);
  end if;
end $$;
revoke all on function weft.add_subject_text(uuid,uuid,jsonb,text,text,text,uuid) from public;
grant execute on function weft.add_subject_text(uuid,uuid,jsonb,text,text,text,uuid) to weft_business;

-- Apply the predicate before SDK list limits, reads, version checks, receipt
-- replay and undo. Tenant-wide settings and event records have no contact.
create policy plugin_subjects on weft.plugin_data as restrictive for select
  using (case when contact_id is null then true
    else weft.subjects_visible(weft.require_full_person(),'plugin',id) end);
create policy plugin_subject_writes on weft.plugin_data as restrictive for update
  using (case when contact_id is null then true
    else weft.subjects_visible(weft.require_full_person(),'plugin',id,true) end);

-- The import session is a write-only authority. Never project existing values
-- to the importer, even on a conflicting retry. Preserve provenance in S60.
create function weft.import_subject_record(p_session uuid,p_token_hash bytea,p_batch_key text,
  p_source_table text,p_source_key text,p_version integer,p_row jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  contact uuid := (p_row->>'contactId')::uuid;
  author uuid := (p_row->>'authorId')::uuid;
  instant timestamptz := (p_row->>'createdAt')::timestamptz;
  item uuid := gen_random_uuid();
  item_kind text := p_row->>'kind';
  card weft.plugins%rowtype;
  digest bytea := sha256(convert_to(p_row::text,'UTF8'));
  receipt uuid;
begin
  perform weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session,p_token_hash,'subject_records',p_batch_key);
  if p_batch_key is distinct from sess.batch_key or p_version is distinct from sess.adapter_version
     or instant is null or not isfinite(instant) or author is null
     or weft.import_person_in_company(tenant,author,null) is not true or contact is null then
    raise exception 'invalid subject import' using errcode='22023';
  end if;
  select * into prior from weft.import_records r where r.company_id=tenant
    and r.source=sess.source and r.source_table=p_source_table and r.source_key=p_source_key for update;
  if found then
    if prior.target_kind=item_kind and prior.fingerprint=digest and prior.transform_version=p_version then
      return jsonb_build_object('outcome','skipped','targetId',prior.target_id,'receiptId',prior.id);
    end if;
    return jsonb_build_object('outcome','conflict');
  end if;
  perform weft.bind_subjects(item_kind,item,contact,p_row->'policy',true);
  if item_kind='plugin' then
    select * into card from weft.plugins p where p.company_id=tenant and p.state='enabled'
      and p.plugin_id=p_row->>'pluginId' for share;
    if not found or weft.plugin_record_declared(card.manifest,p_row->>'resource','create',
         array['label','value','record_key']) is not true
       or (p_row->>'recordKey' ~ '^[a-z0-9][a-z0-9_-]{0,62}$') is not true
       or jsonb_typeof(p_row->'label') is distinct from 'string' then
      raise exception 'plugin import denied' using errcode='42501';
    end if;
    insert into weft.plugin_data(company_id,id,plugin,contact_id,resource,record_key,label,value)
      values(tenant,item,card.id,contact,p_row->>'resource',p_row->>'recordKey',p_row->>'label',p_row->'value');
  elsif item_kind='note' then
    insert into weft.notes(company_id,id,contact_id,body,author,created_at)
      values(tenant,item,contact,p_row->>'body',author,instant);
  else
    raise exception 'invalid subject import' using errcode='22023';
  end if;
  insert into weft.import_records(company_id,session_id,source,source_table,source_key,
    transform_version,fingerprint,target_kind,target_id,outcome,batch_key,original_author,original_created_at)
    values(tenant,sess.id,sess.source,p_source_table,p_source_key,p_version,digest,item_kind,item,
      'applied',sess.batch_key,author,instant) returning id into receipt;
  return jsonb_build_object('outcome','applied','targetId',item,'receiptId',receipt);
end $$;
revoke all on function weft.import_subject_record(uuid,bytea,text,text,text,integer,jsonb) from public;
grant execute on function weft.import_subject_record(uuid,bytea,text,text,text,integer,jsonb) to weft_business;

-- Keep private titles off the general agenda, even for an assignee.
create or replace function weft.agenda_for(p_day date, p_after uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  set plan_cache_mode = force_custom_plan
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    scopes pg_catalog.text[] := weft.activity_read_scopes(person);
    sites pg_catalog.uuid[] := weft.person_sites(person);
    within_sites pg_catalog.bool := (select r.own_within_sites
      from weft_meta.resources r where r.resource = 'contact');
    day pg_catalog.date;
    after_time pg_catalog.timestamptz;
  begin
    day := coalesce(p_day, weft.agenda_today(company, person, statement_timestamp()));
    if day < date '1900-01-01' or day >= date '9999-01-01' then
      raise exception 'invalid agenda day' using errcode = '22007';
    end if;
    select a.scheduled_at into after_time
      from weft.activities a join weft.contacts c on c.company_id = a.company_id and c.id = a.contact_id
     where a.company_id = company and a.id = p_after and a.assignee = person
       and not exists (select from weft.record_subjects rs where rs.company_id=company
         and rs.kind='activity' and rs.record_id=a.id and rs.restricted)
       and a.scheduled_local::date = day and c.merged_into is null
       and 'activities' = any (weft.visible_fields(person, 'contact', c.id, array[c.site_id], c.assignee))
       and weft.activity_origin_visible(person, a);
    return (
      with page as materialized (
        select a, c as contact
          from weft.activities a
          -- Resolve the one contact of each dated assignment by id. Do not
          -- let a hash join scan the company's contact table for this day.
          join lateral (
            select c.* from weft.contacts c
             where c.company_id = a.company_id and c.id = a.contact_id and c.merged_into is null
               and weft.activity_scope_allows(person, scopes, sites, within_sites, c)
             offset 0
          ) c on true
          left join lateral (
            select o.* from weft.contacts o
             where a.origin_id <> a.contact_id and o.company_id = a.company_id and o.id = a.origin_id
               and weft.activity_scope_allows(person, scopes, sites, within_sites, o)
             offset 0
          ) origin on true
         where a.company_id = company and a.assignee = person
       and not exists (select from weft.record_subjects rs where rs.company_id=company
         and rs.kind='activity' and rs.record_id=a.id and rs.restricted)
           and a.scheduled_local::date = day
           and (after_time is null or (a.scheduled_at, a.id) > (after_time, p_after))
           and case when a.origin_id = a.contact_id or origin.id is not null
                    then 'activities' = any (weft.visible_fields(person, 'contact', c.id,
                           array[c.site_id], c.assignee))
                         and weft.activity_origin_visible(person, a)
                    else false end
         order by a.scheduled_at, a.id limit 51
      ), shown as (
        select p.* from page p order by (p.a).scheduled_at, (p.a).id limit 50
      )
      select jsonb_build_object(
        'day', to_char(day, 'YYYY-MM-DD'),
        'rows', coalesce((select jsonb_agg(weft.activity_projection(s.a, person,
          case when 'name' = any (weft.visible_fields(person, 'contact', (s.contact).id,
            array[(s.contact).site_id], (s.contact).assignee)) then (s.contact).name end)
          order by (s.a).scheduled_at, (s.a).id) from shown s), '[]'),
        'next', case when (select count(*) from page) > 50 then
          (select (s.a).id from shown s order by (s.a).scheduled_at desc, (s.a).id desc limit 1) end
      )
    );
  end
  $$;

-- S62 includes the policy in the idempotency hash, never in the value.
create or replace function weft.plugin_record_write(
  p_token bytea, p_plugin text, p_target uuid, p_op text, p_resource text, p_record_key text,
  p_fields jsonb, p_expected_version integer, p_idempotency_key uuid
) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
    ctx weft.plugin_contexts%rowtype;
    card weft.plugins%rowtype;
    site uuid;
    assignee uuid;
    field_keys text[];
    grant_fields text[];
    existing weft.plugin_data%rowtype;
    next_label text;
    next_value jsonb;
    hash bytea;
    previous_hash bytea;
    call_id uuid := pg_catalog.gen_random_uuid();
  begin
    if p_plugin is null or pg_catalog.octet_length(p_plugin) > 120
       or p_op is null or p_op not in ('create', 'update')
       or p_resource is null or pg_catalog.octet_length(p_resource) > 120
       or p_record_key is null or p_record_key !~ '^[a-z0-9][a-z0-9_-]{0,62}$'
       or p_fields is null or pg_catalog.jsonb_typeof(p_fields) <> 'object' then
      return pg_catalog.jsonb_build_object('status', 'invalid');
    end if;
    if p_fields ? 'policy' and p_op <> 'create' then
      return pg_catalog.jsonb_build_object('status', 'invalid');
    end if;
    field_keys := array(select k from pg_catalog.jsonb_object_keys(p_fields - 'policy') k order by k);
    if pg_catalog.cardinality(field_keys) < 1 or not (field_keys <@ array['label', 'value']) then
      return pg_catalog.jsonb_build_object('status', 'invalid');
    end if;
    if p_op = 'create' then
      if not (p_fields ? 'label' and p_fields ? 'value') or p_expected_version is not null then
        return pg_catalog.jsonb_build_object('status', 'invalid');
      end if;
      grant_fields := array['record_key', 'label', 'value'];
    else
      if p_expected_version is null or p_expected_version < 1 then
        return pg_catalog.jsonb_build_object('status', 'invalid');
      end if;
      grant_fields := field_keys;
    end if;
    if p_fields ? 'label' then
      if pg_catalog.jsonb_typeof(p_fields->'label') <> 'string' then
        return pg_catalog.jsonb_build_object('status', 'invalid');
      end if;
      next_label := p_fields->>'label';
      if pg_catalog.octet_length(next_label) not between 1 and 256 then
        return pg_catalog.jsonb_build_object('status', 'invalid');
      end if;
    end if;
    if p_fields ? 'value' then
      next_value := p_fields->'value';
      if pg_catalog.pg_column_size(next_value) > 16384 then
        return pg_catalog.jsonb_build_object('status', 'invalid');
      end if;
    end if;

    perform weft.lock_team(company);
    ctx := weft.plugin_context_for(
      p_token, person, p_plugin, 'core.plugin.records@1', p_target, pg_catalog.clock_timestamp()
    );
    if ctx.id is null or ctx.expires_at <= pg_catalog.clock_timestamp() then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    select c.site_id, c.assignee into site, assignee from weft.contacts c
     where c.id = p_target and c.merged_into is null;
    if not found or not weft.grant_covers(
      person, 'contact', 'update', array['notes'], p_target, array[site], assignee
    ) then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    select p.* into card from weft.plugins p
     where p.plugin_id = p_plugin and p.state = 'enabled'
     for share;
    if not found or not weft.plugin_record_declared(card.manifest, p_resource, p_op, grant_fields) then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    update weft.plugin_contexts c
       set calls_used = c.calls_used + 1
     where c.id = ctx.id and c.calls_used < 16 and c.expires_at > pg_catalog.clock_timestamp();
    if not found then
      return pg_catalog.jsonb_build_object('status', 'budget_exceeded');
    end if;

    if p_idempotency_key is not null then
      hash := pg_catalog.sha256(pg_catalog.convert_to(
        pg_catalog.jsonb_build_array(
          p_op, p_target, p_resource, p_record_key, p_fields, p_expected_version
        )::text, 'UTF8'
      ));
      select r.input_hash into previous_hash from weft.plugin_write_receipts r
       where r.installation = card.id and r.idempotency_key = p_idempotency_key;
      if found then
        if previous_hash = hash then
          select d.* into existing from weft.plugin_data d
           where d.company_id = company and d.plugin = card.id
             and d.contact_id = p_target and d.resource = p_resource and d.record_key = p_record_key;
          if not found then return jsonb_build_object('status','missing'); end if;
          return pg_catalog.jsonb_build_object(
            'status', 'replayed',
            'record_key', p_record_key,
            'version', existing.version
          );
        end if;
        return pg_catalog.jsonb_build_object('status', 'idempotency_conflict');
      end if;
      if (select count(*) from weft.plugin_write_receipts r where r.installation = card.id) >= 2048 then
        return pg_catalog.jsonb_build_object('status', 'receipt_limit');
      end if;
    end if;

    if p_op = 'create' then
      insert into weft.plugin_data
        (company_id, plugin, contact_id, resource, record_key, label, value, version)
      values (company, card.id, p_target, p_resource, p_record_key, next_label, next_value, 1)
      on conflict (company_id, plugin, contact_id, resource, record_key)
        where contact_id is not null do nothing returning * into existing;
      if not found then
        return pg_catalog.jsonb_build_object('status', 'record_exists');
      end if;
      if p_fields ? 'policy' then
        perform weft.bind_subjects('plugin',existing.id,p_target,p_fields->'policy');
      end if;
      if p_idempotency_key is not null then
        insert into weft.plugin_write_receipts (company_id, installation, idempotency_key, input_hash)
        values (company, card.id, p_idempotency_key, hash);
      end if;
      perform weft.open_action_attempt(call_id, 'user', person::text, 'web',
        'core.plugin.record.created', 1, 'contact', p_target, 'plugin_actions', 30);
      perform weft.write_action_fact(call_id, 'succeeded', 'user', person::text, 'web',
        'core.plugin.record.created', 1, 'contact', p_target,
        pg_catalog.jsonb_build_object(
          'installation', card.id,
          'plugin_id', p_plugin,
          'contact_id', p_target,
          'resource', p_resource,
          'record_key', p_record_key,
          'version', 1
        ));
      perform weft.close_attempt_row(call_id);
      return pg_catalog.jsonb_build_object(
        'status', 'saved',
        'record_key', p_record_key,
        'version', 1,
        'fact_id', call_id
      );
    end if;

    select d.* into existing from weft.plugin_data d
     where d.company_id = company
       and d.plugin = card.id
       and d.contact_id = p_target
       and d.resource = p_resource
       and d.record_key = p_record_key
     for update;
    if not found then
      return pg_catalog.jsonb_build_object('status', 'missing');
    end if;
    if existing.version <> p_expected_version then
      return pg_catalog.jsonb_build_object(
        'status', 'version_conflict',
        'current_version', existing.version
      );
    end if;
    update weft.plugin_data d
       set label = coalesce(next_label, d.label),
           value = coalesce(next_value, d.value),
           version = d.version + 1
     where d.id = existing.id;
    if p_idempotency_key is not null then
      insert into weft.plugin_write_receipts (company_id, installation, idempotency_key, input_hash)
      values (company, card.id, p_idempotency_key, hash);
    end if;
    perform weft.open_action_attempt(call_id, 'user', person::text, 'web',
      'core.plugin.record.updated', 1, 'contact', p_target, 'plugin_actions', 30);
    perform weft.write_action_fact(call_id, 'succeeded', 'user', person::text, 'web',
      'core.plugin.record.updated', 1, 'contact', p_target,
      pg_catalog.jsonb_build_object(
        'installation', card.id,
        'plugin_id', p_plugin,
        'contact_id', p_target,
        'resource', p_resource,
        'record_key', p_record_key,
        'previous', pg_catalog.jsonb_build_object(
          'label', existing.label,
          'value', existing.value,
          'version', existing.version
        ),
        'version', existing.version + 1
      ));
    perform weft.close_attempt_row(call_id);
    return pg_catalog.jsonb_build_object(
      'status', 'saved',
      'record_key', p_record_key,
      'version', existing.version + 1,
      'fact_id', call_id
    );
  end
  $$;

-- The unmerged fast path must filter subjects before LIMIT too.
create or replace function weft.contact_activities_for(p_contact uuid, p_after uuid, p_people_prefix text)
  returns jsonb
  language plpgsql stable security definer set search_path = ''
  set plan_cache_mode = force_custom_plan
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    scopes pg_catalog.text[] := weft.activity_read_scopes(person);
    sites pg_catalog.uuid[] := weft.person_sites(person);
    within_sites pg_catalog.bool := (select r.own_within_sites
      from weft_meta.resources r where r.resource = 'contact');
    target weft.contacts%rowtype;
    fields pg_catalog.text[];
    can_add pg_catalog.bool;
    zone pg_catalog.text;
    after_time pg_catalog.timestamp;
    assignees pg_catalog.jsonb := '[]';
    wanted pg_catalog.text := left(regexp_replace(coalesce(p_people_prefix, ''),
      U&'[\0001-\001F\007F-\009F]', '', 'g'), 200);
    prefix pg_catalog.text := replace(replace(replace(lower(btrim(wanted)),
      '!', '!!'), '%', '!%'), '_', '!_') || '%';
  begin
    select c.* into target from weft.contacts c
     where c.company_id = company and c.id = p_contact and c.merged_into is null;
    if not found then return null; end if;
    fields := weft.visible_fields(person, 'contact', target.id, array[target.site_id], target.assignee);
    if not ('activities' = any (fields)) then return null; end if;
    can_add := weft.grant_covers(person, 'contact', 'update', '{activities}',
      target.id, array[target.site_id], target.assignee);
    if can_add then
      select coalesce(s.time_zone, c.time_zone) into zone
        from weft.sites s join weft.companies c on c.id = s.company_id
       where s.company_id = company and s.id = target.site_id;
      select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name)
        order by (u.id <> person), u.search_name, u.id), '[]')
        into assignees
        from (
          select u.id, weft.person_name_for(person, u.id) as name,
                 lower(u.name) collate pg_catalog."C" as search_name
            from weft_auth.users u where u.id = person
          union all
          (select u.id, u.name, lower(u.name) collate pg_catalog."C" as search_name
             from weft_auth.users u
            where length(btrim(wanted)) >= 2 and u.id <> person and u.deactivated_at is null
              and lower(u.name) collate pg_catalog."C" like prefix escape '!'
              and weft.person_name_for(person, u.id) is not null
            order by search_name, u.id limit 49)
        ) u;
    end if;
    select a.scheduled_local into after_time from weft.activities a
     where a.company_id = company and a.contact_id = p_contact and a.id = p_after
       and weft.activity_origin_visible(person, a);
    return (
      with page as materialized (
        select a from weft.activities a
          left join lateral (
            select o.* from weft.contacts o
             where a.origin_id <> a.contact_id and o.company_id = a.company_id and o.id = a.origin_id
               and weft.activity_scope_allows(person, scopes, sites, within_sites, o)
             offset 0
          ) origin on true
         where a.company_id = company and a.contact_id = p_contact
           and (a.scheduled_local, a.id) < (coalesce(after_time, 'infinity'), p_after)
           and case when a.origin_id = a.contact_id then weft.subjects_visible(person,'activity',a.id)
                    when origin.id is not null
                      then weft.activity_origin_visible(person, a)
                    else false end
         order by a.scheduled_local desc, a.id desc limit 51
      ), shown as (
        select p.a from page p order by (p.a).scheduled_local desc, (p.a).id desc limit 50
      )
      select jsonb_build_object(
        'canAdd', can_add, 'timeZone', zone, 'assignees', assignees,
        'editableTasks', coalesce((select jsonb_agg((s.a).id order by (s.a).id) from shown s
          where can_add and (s.a).kind = 'task' and weft.task_origin_writable(
            person, company, p_contact, (s.a).origin_id)), '[]'),
        'rows', coalesce((select jsonb_agg(weft.activity_projection(s.a, person,
          case when 'name' = any (fields) then target.name end)
          order by (s.a).scheduled_local desc, (s.a).id desc) from shown s), '[]'),
        'next', case when (select count(*) from page) > 50 then
          (select (s.a).id from shown s order by (s.a).scheduled_local, (s.a).id limit 1) end
      )
    );
  end
  $$;
