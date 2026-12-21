-- SPDX-License-Identifier: AGPL-3.0-only
-- Settings retain every revision. A stale form cannot overwrite or undo a newer edit.
create table weft.agenda_settings (
  company_id uuid not null references weft.companies,
  id uuid not null default gen_random_uuid(),
  unique(company_id,id),
  seq bigint generated always as identity primary key,
  code text check (code collate "C" ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  status_id uuid,
  foreign key (company_id,status_id) references weft.contact_statuses(company_id,id),
  days integer check (days between 0 and 36500),
  en text, it text, active boolean,
  changed_by uuid not null references weft_auth.users,
  changed_at timestamptz not null default clock_timestamp(),
  check ((status_id is not null and code is null and en is null and it is null and active is null)
      or (status_id is null and code is not null and days is null and active is not null
        and en is not null and it is not null and length(trim(en)) between 1 and 100
        and length(trim(it)) between 1 and 100 and (en || it) !~ '[[:cntrl:]]'))
);
create index agenda_settings_latest on weft.agenda_settings(company_id,status_id,code,seq desc);
alter table weft.agenda_settings enable row level security;
alter table weft.agenda_settings force row level security;
create policy agenda_settings_company on weft.agenda_settings using(company_id=weft.current_company_id());

create function weft.agenda_options() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  perform weft.require_full_person();
  return (select coalesce(jsonb_agg(jsonb_build_object('code',code,'statusId',status_id,
    'days',days,'en',en,'it',it,'active',active,'revision',seq::text,'canRestore',n>1)
    order by code,status_id),'[]') from (
      select distinct on (status_id,code) *,count(*) over(partition by status_id,code) n
      from weft.agenda_settings where company_id=weft.require_company()
      order by status_id,code,seq desc
    ) latest);
end $$;

create function weft.agenda_configure(p_input jsonb) returns void
language plpgsql volatile security definer set search_path='' as $$
declare
  person uuid := weft.automation_owner();
  company uuid := weft.require_company();
  entry weft.agenda_settings%rowtype;
  key_status uuid := (p_input->>'statusId')::uuid;
  key_code text := p_input->>'code';
begin
  select * into entry from weft.agenda_settings a where a.company_id=company
    and a.status_id is not distinct from key_status and a.code is not distinct from key_code
    order by seq desc limit 1;
  if entry.seq is distinct from (p_input->>'revision')::bigint then
    raise exception 'stale settings' using errcode='40001';
  end if;
  if p_input->>'restore'='true' then
    select * into strict entry from weft.agenda_settings a where a.company_id=company
      and a.status_id is not distinct from key_status and a.code is not distinct from key_code
      order by seq desc offset 1 limit 1;
  else
    entry.days := (p_input->>'days')::integer;
    entry.en := trim(p_input->>'en');
    entry.it := trim(p_input->>'it');
    entry.active := (p_input->>'active')::boolean;
  end if;
  insert into weft.agenda_settings(company_id,code,status_id,days,en,it,active,changed_by)
    values(company,key_code,key_status,entry.days,entry.en,entry.it,entry.active,person);
end $$;

alter table weft.activities add column receipt_id uuid,
  add foreign key(company_id,receipt_id) references weft.import_records(company_id,id);
alter table weft.activities add column outcome_code text;
alter function weft.activity_projection(weft.activities,uuid,text) rename to activity_projection_base;
create function weft.activity_projection(p_activity weft.activities,p_person uuid,p_contact_name text)
returns jsonb language sql stable set search_path='' as $$
  select weft.activity_projection_base(p_activity,p_person,p_contact_name) ||
    coalesce((select jsonb_build_object('imported',true,'originalAuthorName',
        weft.person_name_for(p_person,r.original_author),'originalOccurredAt',r.original_created_at)
      from weft.import_records r where r.company_id=p_activity.company_id and r.id=p_activity.receipt_id),'{}') ||
    coalesce((select jsonb_build_object('outcome',jsonb_build_object('code',code,'it',it,'en',en))
      from weft.agenda_settings where company_id=p_activity.company_id and code=p_activity.outcome_code
      order by seq desc limit 1),'{}')
$$;
revoke all on function weft.activity_projection(weft.activities,uuid,text) from public;

create function weft.activity_with_outcome(p_call uuid,p_contact uuid,p_kind text,p_title text,
  p_local text,p_assignee uuid,p_policy jsonb,p_code text) returns void
language plpgsql volatile security definer set search_path='' as $$
begin
  perform weft.require_web_credential();
  if p_policy is null then
    perform weft.contact_add_activity(p_call,p_contact,p_kind,p_title,p_local,p_assignee);
  else
    perform weft.add_subject_text(p_call,p_contact,p_policy,p_title,p_kind,p_local,p_assignee);
  end if;
  if (select active from weft.agenda_settings where code=p_code order by seq desc limit 1) is not true then
    raise exception 'inactive outcome' using errcode='42501';
  end if;
  update weft.activities set outcome_code=p_code where id=p_call;
end $$;

-- Imported transitions have a receipt instead of a live action. They do not
-- join the rule engine's successful action stream.
alter table weft.contact_status_changes alter column call_id drop not null,
  add column receipt_id uuid,
  add foreign key(company_id,receipt_id) references weft.import_records(company_id,id),
  add check ((call_id is null) <> (receipt_id is null)),
  add column deadline timestamptz check(isfinite(deadline));

create function weft.status_default_deadline() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.deadline is null then
    select new.changed_at + days * interval '24 hours' into new.deadline
      from weft.agenda_settings where company_id=new.company_id and status_id=new.to_status
      order by seq desc limit 1;
  end if;
  return new;
end $$;
revoke all on function weft.status_default_deadline() from public;
create trigger status_default_deadline before insert on weft.contact_status_changes
  for each row execute function weft.status_default_deadline();

create function weft.status_with_deadline(p_call uuid,p_contact uuid,p_status uuid,p_due timestamptz)
returns boolean language plpgsql volatile security definer set search_path='' as $$
begin
  perform weft.require_web_credential();
  if not weft.contact_set_status(p_call,p_contact,p_status) then return false; end if;
  update weft.contact_status_changes set deadline=p_due where call_id=p_call and contact_id=p_contact;
  return true;
end $$;

-- The ordinary inverse decides access and conflicts. Restoring a status
-- also restores its original instant, even if its default has since changed.
alter function weft.history_inverse(uuid,weft.audit_facts) rename to history_inverse_before_deadlines;
create function weft.history_inverse(p_person uuid,f weft.audit_facts) returns jsonb
language plpgsql stable set search_path='' as $$
declare
  inverse jsonb := weft.history_inverse_before_deadlines(p_person,f);
  previous_due timestamptz;
begin
  if inverse->>'action'='core.contact.status_changed@1'
     and (weft.current_proof()).credential='web' then
    select prior.deadline into previous_due
      from weft.contact_status_changes current_change
      join weft.contact_status_changes prior
        on prior.company_id=current_change.company_id
       and prior.contact_id=current_change.contact_id
       and prior.merged_from is not distinct from current_change.merged_from
       and prior.to_status=current_change.from_status
       and (prior.changed_at,prior.seq)<(current_change.changed_at,current_change.seq)
     where current_change.company_id=f.company_id and current_change.call_id=f.id
     order by prior.changed_at desc,prior.seq desc limit 1;
    return jsonb_set(inverse,'{input,deadline}',coalesce(to_jsonb(previous_due),'null'::jsonb));
  end if;
  return inverse;
end $$;
revoke all on function weft.history_inverse(uuid,weft.audit_facts) from public;

create function weft.status_deadlines(p_contact uuid)
returns table(id uuid,deadline timestamptz,imported boolean)
language sql stable security definer set search_path='' as $$
  select h.id,h.deadline,h.receipt_id is not null from weft.contact_status_changes_for(p_contact) visible
    join weft.contact_status_changes h on h.id=visible.id
$$;

drop trigger activities_notify on weft.activities;
create trigger activities_notify after insert on weft.activities
  for each row when (new.receipt_id is null) execute function weft.activities_notify();
create trigger activities_reassign_notify after update of assignee on weft.activities
  for each row execute function weft.activities_notify();

create function weft.import_timeline(p_session uuid,p_token_hash bytea,p_batch_key text,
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
  site uuid;
  assignee uuid := (p_row->>'assignee')::uuid;
  outcome_key text := p_row->>'outcome';
  zone text := p_row->>'timeZone';
  scheduled timestamptz := (p_row->>'startsAt')::timestamptz;
  digest bytea := sha256(convert_to(p_row::text,'UTF8'));
  receipt uuid;
begin
  perform weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session,p_token_hash,'timeline',p_batch_key);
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
    if weft.import_person_in_company(tenant,assignee,site) is not true
       or not exists(select from pg_catalog.pg_timezone_names z where z.name=zone)
       or (p_row->>'startsAt' ~ '(Z|[+-][0-9]{2}:[0-9]{2})$') is not true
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
      scheduled_at,scheduled_local,time_zone,completed,outcome_code,receipt_id)
      values(tenant,item,contact,contact,p_row->>'activityKind',p_row->>'title',assignee,author,
        scheduled,scheduled at time zone zone,zone,(p_row->>'completed')::boolean,outcome_key,receipt);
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
end $$;
revoke all on function weft.agenda_options() from public;
grant execute on function weft.agenda_options() to weft_business;
revoke all on function weft.agenda_configure(p_input jsonb) from public;
grant execute on function weft.agenda_configure(p_input jsonb) to weft_business;
revoke all on function weft.activity_with_outcome(p_call uuid, p_contact uuid, p_kind text, p_title text, p_local text, p_assignee uuid, p_policy jsonb, p_code text) from public;
grant execute on function weft.activity_with_outcome(p_call uuid, p_contact uuid, p_kind text, p_title text, p_local text, p_assignee uuid, p_policy jsonb, p_code text) to weft_business;
revoke all on function weft.status_with_deadline(p_call uuid, p_contact uuid, p_status uuid, p_due timestamp with time zone) from public;
grant execute on function weft.status_with_deadline(p_call uuid, p_contact uuid, p_status uuid, p_due timestamp with time zone) to weft_business;
revoke all on function weft.status_deadlines(p_contact uuid) from public;
grant execute on function weft.status_deadlines(p_contact uuid) to weft_business;
revoke all on function weft.import_timeline(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_version integer, p_row jsonb) from public;
grant execute on function weft.import_timeline(p_session uuid, p_token_hash bytea, p_batch_key text, p_source_table text, p_source_key text, p_version integer, p_row jsonb) to weft_business;
