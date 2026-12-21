-- SPDX-License-Identifier: AGPL-3.0-only
-- Temporal sequence triggers (before_appointment / after_activity), team
-- time-zone local send-hour scheduling across DST, appointment reschedule and
-- cancellation lifecycle, one active enrollment per contact/sequence or appointment
-- across merges (R1), S71 activity-completed event stream, and metadata-only audit.

-- 1. Live activity-completion event stream (shared by S71 rules and sequences).
-- Imported activities never enter this stream.
create table weft.activity_completion_events (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  seq bigint generated always as identity primary key,
  contact_id uuid not null,
  activity_id uuid,
  after_sales_id uuid,
  source_kind text not null check (source_kind in ('activity_task','activity_outcome','after_sales')),
  occurred_at timestamptz not null default clock_timestamp(),
  unique (company_id, id),
  unique (company_id, seq),
  foreign key (company_id, contact_id) references weft.contacts(company_id, id),
  foreign key (company_id, activity_id) references weft.activities(company_id, id) on delete set null (activity_id),
  foreign key (company_id, after_sales_id) references weft.after_sales(company_id, id) on delete set null (after_sales_id)
);
create index activity_completion_events_contact_idx
  on weft.activity_completion_events(company_id, contact_id, seq);

alter table weft.activity_completion_events enable row level security;
alter table weft.activity_completion_events force row level security;
create policy activity_completion_events_company on weft.activity_completion_events
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- 2. Extend S71 automation rules to support core.contact.activity_completed@1.
alter table weft.automation_rules
  drop constraint automation_rules_trigger_ref_check,
  add constraint automation_rules_trigger_ref_check check (
    trigger_ref in ('core.contact.status_changed@1','core.contact.activity_completed@1','every5m')
    or trigger_ref ~ '^([01][0-9]|2[0-3]):[0-5][0-9]Z$'
  );

create or replace function weft.automation_access(r weft.automation_rules, person uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select from weft.contacts c join weft_auth.users u on u.id=person
     where c.id=r.contact_id and c.company_id=r.company_id and c.merged_into is null
       and u.deactivated_at is null
       and weft.visible_fields(person,'contact',c.id,array[c.site_id],c.assignee)
           @> case
                when r.trigger_ref='core.contact.status_changed@1' then array['notes','status']
                when r.trigger_ref='core.contact.activity_completed@1' then array['notes','activities']
                else array['notes']
              end
       and weft.grant_covers(person,'contact','update',array['notes'],c.id,array[c.site_id],c.assignee)
  )
$$;

create or replace function weft.automation_declared(r weft.automation_rules) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select from weft.plugins p cross join lateral pg_catalog.jsonb_array_elements(p.manifest->'actions') a
     where p.id=r.installation and p.company_id=r.company_id and p.state='enabled'
       and p.context_revision=r.plugin_revision
       and (a->>'id') || '@' || (a->>'version') = r.action_ref
       and a->>'risk'='internal_write' and a->'effects'='["records.write"]'::jsonb
       and a->'calls'='["core.plugin.record.created@1"]'::jsonb
       and weft.plugin_record_declared(p.manifest,r.resource,'create',array['record_key','label','value'])
       and (r.trigger_ref<>'core.contact.status_changed@1' or (
         weft.plugin_contact_read_declared(p.manifest,'contact_id')
         and p.manifest#>'{events,subscribes}' @>
           '[{"id":"core.contact.status_changed","version":1,"fields":["contact_id"]}]'::jsonb))
       and (r.trigger_ref<>'core.contact.activity_completed@1' or (
         weft.plugin_contact_read_declared(p.manifest,'contact_id')
         and p.manifest#>'{events,subscribes}' @>
           '[{"id":"core.contact.activity_completed","version":1,"fields":["contact_id"]}]'::jsonb))
  )
$$;

create or replace function weft.automation_next(t text, at_time timestamptz) returns timestamptz
language plpgsql immutable set search_path = '' as $$
declare candidate timestamp;
begin
  if t in ('every5m','core.contact.status_changed@1','core.contact.activity_completed@1') then
    return pg_catalog.date_bin('5 minutes',at_time,timestamptz '2000-01-01 00:00+00') + interval '5 minutes';
  end if;
  candidate := (at_time at time zone 'UTC')::date + pg_catalog.left(t,5)::time;
  if candidate <= (at_time at time zone 'UTC') then candidate := candidate + interval '1 day'; end if;
  return candidate at time zone 'UTC';
end $$;

create or replace function weft.automation_change(op text, definition jsonb, rule_id uuid,
  expected uuid, assignee uuid) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid := weft.automation_owner();
  r weft.automation_rules;
  prior uuid;
  start_at timestamptz := pg_catalog.clock_timestamp();
begin
  perform weft.require_open_session();
  if op='create' then
    if pg_catalog.jsonb_typeof(definition) is distinct from 'object' or
      definition - array['name','contactId','plugin','trigger','action','resource','label','value'] <> '{}'
      or not definition ?& array['name','contactId','plugin','trigger','action','resource','label','value']
      or exists (select from pg_catalog.jsonb_each(definition) e where e.key<>'value' and pg_catalog.jsonb_typeof(e.value)<>'string')
      then return null; end if;
    r.company_id := weft.require_company();
    r.id := pg_catalog.gen_random_uuid();
    r.name := definition->>'name';
    r.created_by := person;
    r.author := person;
    r.contact_id := (definition->>'contactId')::uuid;
    r.trigger_ref := definition->>'trigger';
    r.action_ref := definition->>'action';
    r.resource := definition->>'resource';
    r.label := definition->>'label';
    r.value := definition->'value';
    if pg_catalog.octet_length(r.value::text) > 8192 or pg_catalog.pg_column_size(r.value) > 16384 then
      return null;
    end if;
    select p.id into r.installation from weft.plugins p where p.plugin_id=definition->>'plugin';
  elsif op in ('pause','assign') then
    select * into r from weft.automation_rules where id=rule_id and revision=expected for update;
    if not found then return null; end if;
    prior := r.author;
    if op='assign' then r.author := assignee; end if;
  else return null;
  end if;
  r.revision := pg_catalog.gen_random_uuid();
  if op<>'pause' then
    select context_revision into r.plugin_revision from weft.plugins where id=r.installation for share;
    if not weft.automation_declared(r) or not weft.automation_access(r,r.author) then return null; end if;
    if op='create' or r.paused then
      perform from weft.contacts where id=r.contact_id for share;
      if r.trigger_ref='core.contact.activity_completed@1' then
        select coalesce(pg_catalog.max(seq),0) into r.last_seq
          from weft.activity_completion_events
         where company_id=r.company_id and weft.conversation_contact(contact_id)=r.contact_id;
      else
        select coalesce(pg_catalog.max(seq),0) into r.last_seq
          from weft.contact_status_changes where contact_id=r.contact_id;
      end if;
      r.next_due := weft.automation_next(r.trigger_ref,start_at);
    end if;
  end if;
  r.paused := op='pause';
  if op='create' then
    insert into weft.automation_rules select r.*;
  else
    update weft.automation_rules set author=r.author,paused=r.paused,revision=r.revision,
      plugin_revision=r.plugin_revision,last_seq=r.last_seq,next_due=r.next_due where id=r.id;
  end if;
  perform weft.plugin_fact(r.installation,'automation_changed',person,
    array[op,r.id::text,prior::text,r.author::text]);
  return r.id;
end $$;

create or replace function weft.automation_run() returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  company uuid := weft.require_company();
  r weft.automation_rules;
  at_time timestamptz;
  event_seq bigint;
  occurrence text;
  result text;
  record_key text;
  fact uuid := pg_catalog.gen_random_uuid();
begin
  if not exists (select from weft.automation_rules where not paused and next_due<=pg_catalog.statement_timestamp())
    then return 'idle'; end if;
  perform weft.lock_team(company);
  at_time := pg_catalog.clock_timestamp();
  select * into r from weft.automation_rules where not paused and next_due<=at_time
    order by next_due,id limit 1 for update;
  if not found then return 'idle'; end if;
  begin
    perform from weft.plugins where id=r.installation for share;
    perform from weft.contacts where id=r.contact_id for share;
    if not weft.automation_access(r,r.author) then result := 'access';
    elsif not weft.automation_declared(r) then result := 'plugin';
    else
      if r.trigger_ref='core.contact.status_changed@1' then
        select h.seq into event_seq from weft.contact_status_changes h
          join weft.audit_facts f on f.company_id=h.company_id and f.id=h.call_id
          where h.contact_id=r.contact_id and h.seq>r.last_seq and f.outcome='succeeded'
            and f.action_id='core.contact.status_changed' and f.action_version=1
            and f.target_id=r.contact_id and f.target_kind='contact'
          order by h.seq limit 1;
        if not found then
          update weft.automation_rules set next_due=weft.automation_next(r.trigger_ref,at_time) where id=r.id;
          return 'idle';
        end if;
        occurrence := event_seq::text;
      elsif r.trigger_ref='core.contact.activity_completed@1' then
        select e.seq into event_seq from weft.activity_completion_events e
          where e.company_id=company and weft.conversation_contact(e.contact_id)=r.contact_id
            and e.seq>r.last_seq
          order by e.seq limit 1;
        if not found then
          update weft.automation_rules set next_due=weft.automation_next(r.trigger_ref,at_time) where id=r.id;
          return 'idle';
        end if;
        occurrence := 'act_' || event_seq::text;
      else
        occurrence := extract(epoch from r.next_due)::text;
      end if;
      record_key := 'auto_' || pg_catalog.left(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(r.id::text || '/' || occurrence,'UTF8')),'hex'),58);
      perform weft.open_action_attempt(fact,'system','plugin_runner','cli',
        'core.plugin.data.created',1,'plugin',r.installation,'automation',30);
      insert into weft.plugin_data(company_id,plugin,contact_id,resource,record_key,label,value)
        values(company,r.installation,r.contact_id,r.resource,record_key,r.label,r.value);
      perform weft.write_action_fact(fact,'succeeded','system','plugin_runner','cli',
        'core.plugin.data.created',1,'plugin',r.installation,
        pg_catalog.jsonb_build_object('installation',r.installation,'acting_for_user',r.author,
          'rule',r.id,'action',r.action_ref,'occurrence',occurrence,'contact_id',r.contact_id,
          'resource',r.resource,'record_key',record_key));
      perform weft.close_attempt_row(fact);
      result := 'saved';
    end if;
  exception
    when unique_violation then result := 'conflict';
    when sqlstate 'WFD01' or sqlstate 'WFD02' or sqlstate 'WFD03' then result := 'disk';
    when others then
      if sqlstate = '55P03' or pg_catalog.left(sqlstate,2) in ('08','40','53','57','58') then raise; end if;
      result := 'error';
  end;
  update weft.automation_rules set last_result=result,last_at=at_time,
    paused=result<>'saved',revision=case when result='saved' then revision else pg_catalog.gen_random_uuid() end,
    last_seq=case when result='saved' then coalesce(event_seq,last_seq) else last_seq end,
    next_due=case when result<>'saved' then next_due when event_seq is not null then at_time
      else weft.automation_next(r.trigger_ref,at_time) end
    where id=r.id;
  return result;
end $$;

-- 3. Extend conversation_sequence_enrollments for temporal anchors and stop reasons.
alter table weft.conversation_sequence_enrollments
  add column after_sales_id uuid,
  add column trigger_kind text not null default 'manual'
    check (trigger_kind in ('manual','after_activity','before_appointment')),
  add column anchor_at timestamptz,
  add column stop_reason text
    check (stop_reason is null or stop_reason in (
      'appointment_passed','steps_expired','duplicate_enrollment','activity_cancelled','appointment_cancelled','appointment_unscheduled',
      'activity_completed','contact_not_visible','contact_merged'
    )),
  add foreign key (company_id, after_sales_id)
    references weft.after_sales(company_id, id) on delete set null (after_sales_id);

alter table weft.conversation_sequence_enrollments
  drop constraint conversation_sequence_enrollments_state_check,
  add constraint conversation_sequence_enrollments_state_check check (
    state in (
      'active','paused','completed','stopped_reply','stopped_channel',
      'stopped_manual','stopped_access','stopped_activity','stopped_duplicate'
    )
  );

create unique index conversation_seq_enr_after_sales_idx
  on weft.conversation_sequence_enrollments(company_id, sequence_id, after_sales_id)
  where after_sales_id is not null;

-- Manual enrollment keeps its user-targeted v1 contract. Automatic actions
-- carry only lifecycle metadata, with the same retention as automation.
insert into weft_meta.actions(action_id, action_version, target_kind, allow_system, keep_days)
values
  ('core.conversations.sequence.enrolled', 2, 'contact', '{sequence_lifecycle}', 365),
  ('core.conversations.sequence.recalculated', 1, 'contact', '{sequence_lifecycle}', 365),
  ('core.conversations.sequence.stopped', 1, 'contact', '{sequence_lifecycle}', 365);

create function weft.conversation_sequence_audit(
  p_action text, p_id uuid, p_skipped_step integer default null
) returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  e weft.conversation_sequence_enrollments%rowtype;
  fact uuid := gen_random_uuid();
  v integer := case when p_action = 'core.conversations.sequence.enrolled' then 2 else 1 end;
  target uuid;
begin
  select * into strict e from weft.conversation_sequence_enrollments
   where company_id = weft.require_company() and id = p_id;
  target := coalesce(weft.conversation_contact(e.contact_id), e.contact_id);
  perform weft.open_action_attempt(fact,'system','sequence_lifecycle','cli',
    p_action,v,'contact',target,'sequence_lifecycle',30);
  perform weft.write_action_fact(fact,'succeeded','system','sequence_lifecycle','cli',
    p_action,v,'contact',target,jsonb_build_object(
      'acting_for_user',e.author_id,'enrollment_id',e.id,'sequence_id',e.sequence_id,
      'activity_id',e.activity_id,'after_sales_id',e.after_sales_id,'anchor_at',e.anchor_at,
      'stop_reason',e.stop_reason,'skipped_step',p_skipped_step));
  perform weft.close_attempt_row(fact);
end $$;
revoke all on function weft.conversation_sequence_audit(text, uuid, integer) from public;

-- 4. Team time-zone resolution and DST-safe due timestamp calculation.
create function weft.conversation_team_zone(p_contact uuid, p_activity_zone text default null)
returns text language sql stable set search_path = '' as $$
  select coalesce(
    nullif(btrim(p_activity_zone), ''),
    (
      select coalesce(s.time_zone, co.time_zone)
        from weft.contacts c
        join weft.sites s on s.company_id = c.company_id and s.id = c.site_id
        join weft.companies co on co.id = c.company_id
       where c.company_id = weft.require_company()
         and c.id = weft.conversation_contact(p_contact)
    ),
    (select co.time_zone from weft.companies co where co.id = weft.require_company())
  )
$$;
revoke all on function weft.conversation_team_zone(uuid, text) from public;

-- Computes due timestamp with optional sendHourLocal in the team IANA time zone
-- (or legacy sendHourUtc).
-- - p_direction = 'before': latest occurrence of sendHour not after delayed.
-- - p_direction = 'after': earliest occurrence of sendHour not before delayed.
create function weft.conversation_sequence_due(
  p_base timestamptz,
  p_delay_minutes integer,
  p_send_hour_local text default null,
  p_send_hour_utc text default null,
  p_zone text default null,
  p_direction text default 'after'
) returns timestamptz language plpgsql stable set search_path = '' as $$
declare
  delayed timestamptz := p_base + pg_catalog.make_interval(mins => p_delay_minutes);
  local_hour text := nullif(btrim(coalesce(p_send_hour_local, '')), '');
  utc_hour text := nullif(btrim(coalesce(p_send_hour_utc, '')), '');
  zone text;
  candidate timestamp;
  resolved timestamptz;
begin
  if p_direction not in ('before','after') then
    raise exception 'invalid schedule direction' using errcode = '22023';
  end if;
  if local_hour is not null and utc_hour is not null then
    raise exception 'conflicting send hours' using errcode = '22023';
  end if;
  if local_hour is null and utc_hour is null then
    return delayed;
  end if;

  if utc_hour is not null then
    if utc_hour !~ '^([01][0-9]|2[0-3]):[0-5][0-9]Z$' then
      raise exception 'invalid sendHourUtc' using errcode = '22023';
    end if;
    candidate := (delayed at time zone 'UTC')::date + pg_catalog.left(utc_hour, 5)::time;
    if p_direction = 'before' then
      if candidate > (delayed at time zone 'UTC') then
        candidate := candidate - interval '1 day';
      end if;
    else
      if candidate < (delayed at time zone 'UTC') then
        candidate := candidate + interval '1 day';
      end if;
    end if;
    return candidate at time zone 'UTC';
  end if;

  if local_hour !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    raise exception 'invalid sendHourLocal' using errcode = '22023';
  end if;
  zone := coalesce(
    nullif(btrim(p_zone), ''),
    (select co.time_zone from weft.companies co where co.id = weft.require_company())
  );
  if zone is null or not exists (select from pg_catalog.pg_timezone_names z where z.name = zone) then
    raise exception 'unknown IANA time zone' using errcode = '22023';
  end if;

  with base_day as (
    select (delayed at time zone zone)::date as d,
           local_hour::time as t
  ),
  days as (
    select (b.d + off) + b.t as wall
      from base_day b
      cross join (values (-2), (-1), (0), (1), (2)) as v(off)
  ),
  guesses as (
    select wall, wall at time zone zone as guess from days
  ),
  offsets as (
    select distinct g.wall,
           (sample at time zone zone) - (sample at time zone 'UTC') as delta
      from guesses g
      cross join lateral (values
        (g.guess - interval '36 hours'),
        (g.guess),
        (g.guess + interval '36 hours')
      ) as s(sample)
  ),
  instants as (
    select distinct (wall - delta) at time zone 'UTC' as instant
      from offsets
     where ((wall - delta) at time zone 'UTC') at time zone zone = wall
  )
  select case
    when p_direction = 'before' then (select max(instant) from instants where instant <= delayed)
    else (select min(instant) from instants where instant >= delayed)
  end into resolved;

  if resolved is null then
    raise exception 'could not resolve local send hour' using errcode = '22023';
  end if;
  return resolved;
end $$;
revoke all on function weft.conversation_sequence_due(timestamptz, integer, text, text, text, text) from public;

-- 5. Step validation supporting negative delays for before_appointment and sendHourLocal.
create function weft.conversation_validate_steps_for(p_steps jsonb, p_trigger_kind text) returns void
language plpgsql immutable set search_path = '' as $$
declare
  step_count integer;
  idx integer;
  step_obj jsonb;
  order_text text;
  delay_text text;
  delay_val integer;
  body_val text;
  hour_utc text;
  hour_local text;
  min_delay integer := case when p_trigger_kind = 'before_appointment' then -525600 else 0 end;
  max_delay integer := case when p_trigger_kind = 'before_appointment' then 0 else 525600 end;
begin
  if jsonb_typeof(p_steps) is distinct from 'array' then
    raise exception 'invalid sequence steps' using errcode = '22023';
  end if;
  step_count := jsonb_array_length(p_steps);
  if step_count < 1 or step_count > 20 then
    raise exception 'invalid sequence steps' using errcode = '22023';
  end if;
  for idx in 0 .. step_count - 1 loop
    step_obj := p_steps->idx;
    if jsonb_typeof(step_obj) is distinct from 'object' then
      raise exception 'invalid sequence step' using errcode = '22023';
    end if;
    order_text := step_obj->>'stepOrder';
    delay_text := step_obj->>'delayMinutes';
    if jsonb_typeof(step_obj->'stepOrder') is distinct from 'number'
      or order_text is null or order_text !~ '^[0-9]+$'
      or jsonb_typeof(step_obj->'delayMinutes') is distinct from 'number'
      or delay_text is null or delay_text !~ '^-?[0-9]+$'
      or jsonb_typeof(step_obj->'body') is distinct from 'string'
      or (step_obj ? 'sendHourUtc' and jsonb_typeof(step_obj->'sendHourUtc') not in ('string','null'))
      or (step_obj ? 'sendHourLocal' and jsonb_typeof(step_obj->'sendHourLocal') not in ('string','null')) then
      raise exception 'invalid sequence step' using errcode = '22023';
    end if;
    if order_text::integer is distinct from idx + 1 then
      raise exception 'invalid sequence step' using errcode = '22023';
    end if;
    delay_val := delay_text::integer;
    body_val := step_obj->>'body';
    hour_utc := nullif(btrim(coalesce(step_obj->>'sendHourUtc', '')), '');
    hour_local := nullif(btrim(coalesce(step_obj->>'sendHourLocal', '')), '');
    if delay_val < min_delay or delay_val > max_delay
      or body_val is null or length(btrim(body_val)) not between 1 and 4000
      or (hour_utc is not null and hour_utc !~ '^([01][0-9]|2[0-3]):[0-5][0-9]Z$')
      or (hour_local is not null and hour_local !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
      or (hour_utc is not null and hour_local is not null) then
      raise exception 'invalid sequence step' using errcode = '22023';
    end if;
  end loop;
end $$;
revoke all on function weft.conversation_validate_steps_for(jsonb, text) from public;

create or replace function weft.conversation_validate_steps(p_steps jsonb) returns void
language sql immutable set search_path = '' as $$
  select weft.conversation_validate_steps_for(p_steps, 'manual')
$$;

-- 6. Sequence definition save: allow manual, after_activity, and before_appointment.
create or replace function weft.conversation_sequence_save(
  p_call uuid,
  p_slug text,
  p_name text,
  p_trigger_kind text,
  p_channel_kind text,
  p_line_key text,
  p_steps jsonb,
  p_active boolean default true
) returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  norm_slug text := lower(btrim(p_slug));
  norm_line text := lower(btrim(p_line_key));
  seq_id uuid;
begin
  perform weft.team_effect(p_call, 'core.conversations.sequence.saved', 'user', viewer);
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if not weft.conversation_owner(viewer) then
    raise exception 'denied' using errcode = '42501';
  end if;
  if p_trigger_kind not in ('manual','after_activity','before_appointment') then
    raise exception 'invalid sequence trigger' using errcode = '22023';
  end if;
  if norm_slug !~ '^[a-z][a-z0-9_-]{1,63}$'
    or p_name is null or length(btrim(p_name)) not between 1 and 120
    or p_channel_kind not in ('email','whatsapp_business','whatsapp_web','simulated')
    or norm_line !~ '^[a-z][a-z0-9_-]{0,63}$'
    or jsonb_typeof(p_steps) is distinct from 'array' then
    raise exception 'invalid sequence definition' using errcode = '22023';
  end if;
  perform weft.conversation_validate_steps_for(p_steps, p_trigger_kind);
  insert into weft.conversation_sequences(
    company_id, slug, name, trigger_kind, channel_kind, line_key, steps, active, created_by, updated_by
  ) values (
    tenant, norm_slug, btrim(p_name), p_trigger_kind, p_channel_kind, norm_line, p_steps, p_active, viewer, viewer
  )
  on conflict (company_id, slug) do update set
    name = excluded.name,
    trigger_kind = excluded.trigger_kind,
    channel_kind = excluded.channel_kind,
    line_key = excluded.line_key,
    steps = excluded.steps,
    active = excluded.active,
    updated_by = viewer,
    updated_at = clock_timestamp()
  where not weft.conversation_sequences.historical
  returning id into seq_id;
  if not found then raise exception 'reserved historical slug' using errcode = '22023'; end if;
  return seq_id;
end $$;

-- 7. Manual enrollment: enforce R1 (single active/paused enrollment per contact & sequence).
create or replace function weft.conversation_sequence_enroll(
  p_call uuid,
  p_sequence_id uuid,
  p_contact_id uuid,
  p_thread_id uuid default null,
  p_activity_id uuid default null,
  p_start_at timestamptz default null,
  p_intent uuid default null
) returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  seq weft.conversation_sequences%rowtype;
  resolved_contact uuid;
  first_step jsonb;
  start_ts timestamptz := coalesce(p_start_at, clock_timestamp());
  due_ts timestamptz;
  enr_id uuid;
begin
  perform weft.team_effect(p_call, 'core.conversations.sequence.enrolled', 'user', viewer);
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if p_activity_id is not null or exists(select from weft.conversation_sequences
    where company_id = tenant and id = p_sequence_id and trigger_kind <> 'manual') then
    raise exception 'only manual enrollment is supported' using errcode = '22023';
  end if;
  if p_intent is null then
    raise exception 'missing enrollment intent' using errcode = '22023';
  end if;
  select * into seq from weft.conversation_sequences
    where company_id = tenant and id = p_sequence_id and active and not historical and trigger_kind = 'manual';
  if not found then
    raise exception 'sequence not found' using errcode = '22023';
  end if;
  resolved_contact := weft.conversation_contact(p_contact_id);
  if resolved_contact is null
    or not weft.conversation_sequence_author_allowed(viewer, resolved_contact) then
    raise exception 'denied' using errcode = '42501';
  end if;
  if not weft.conversation_matches_thread(viewer, resolved_contact, p_thread_id, seq.channel_kind, seq.line_key) then
    raise exception 'denied' using errcode = '42501';
  end if;

  -- Check intent idempotency before R1 duplicate check so retries of the same
  -- form intent always return the original enrollment id.
  select id into enr_id from weft.conversation_sequence_enrollments
    where company_id = tenant and author_id = viewer and intent_id = p_intent;
  if found then
    select id into enr_id from weft.conversation_sequence_enrollments
      where company_id = tenant and author_id = viewer and intent_id = p_intent
        and sequence_id = seq.id and weft.conversation_contact(contact_id) = resolved_contact
        and requested_thread_id is not distinct from p_thread_id
        and requested_start is not distinct from p_start_at;
    if not found then
      raise exception 'conflicting enrollment intent' using errcode = '22023';
    end if;
    return enr_id;
  end if;

  -- R1: at most one active or paused executable enrollment per (sequence, effective contact).
  if exists (
    select from weft.conversation_sequence_enrollments e
     where e.company_id = tenant
       and e.sequence_id = seq.id
       and weft.conversation_contact(e.contact_id) = resolved_contact
       and e.state in ('active','paused')
       and not (e.imported and (e.historical_activity_id is not null or e.trigger_kind <> 'manual'))
  ) then
    raise exception 'already enrolled in sequence' using errcode = '23505';
  end if;

  first_step := seq.steps->0;
  due_ts := weft.conversation_sequence_due(
    start_ts,
    (first_step->>'delayMinutes')::integer,
    nullif(btrim(coalesce(first_step->>'sendHourLocal', '')), ''),
    nullif(btrim(coalesce(first_step->>'sendHourUtc', '')), ''),
    weft.conversation_team_zone(resolved_contact, null),
    'after'
  );

  insert into weft.conversation_sequence_enrollments(
    company_id, sequence_id, contact_id, thread_id, activity_id, author_id,
    channel_kind, line_key, trigger_kind, state, current_step, next_due_at, enrolled_at,
    intent_id, requested_thread_id, requested_start, step_snapshot, name_snapshot
  ) values (
    tenant, seq.id, resolved_contact, p_thread_id, null, viewer,
    seq.channel_kind, seq.line_key, 'manual', 'active', 1, due_ts, start_ts,
    p_intent, p_thread_id, p_start_at, seq.steps, seq.name
  ) returning id into enr_id;
  return enr_id;
end $$;

-- 8. Pause, resume, or cancel an enrollment (supports non-historical temporal enrollments).
create or replace function weft.conversation_sequence_enrollment_change(
  p_call uuid,
  p_enrollment_id uuid,
  p_op text,
  p_expected_revision uuid default null,
  p_now timestamptz default null
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  enr weft.conversation_sequence_enrollments%rowtype;
  seq weft.conversation_sequences%rowtype;
  resolved_contact uuid;
  step_obj jsonb;
  now_ts timestamptz := coalesce(p_now, clock_timestamp());
  anchor_ts timestamptz;
  anchor_zone text;
  next_due timestamptz;
  new_rev uuid := gen_random_uuid();
begin
  perform weft.team_effect(p_call, 'core.conversations.sequence.changed', 'user', viewer);
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if p_op not in ('pause','resume','cancel') then
    raise exception 'invalid enrollment operation' using errcode = '22023';
  end if;
  select * into enr from weft.conversation_sequence_enrollments
    where company_id = tenant and id = p_enrollment_id for update;
  if not found then
    raise exception 'enrollment not found' using errcode = '22023';
  end if;
  resolved_contact := weft.conversation_contact(enr.contact_id);
  if not weft.conversation_sequence_author_allowed(viewer, resolved_contact) then
    raise exception 'denied' using errcode = '42501';
  end if;
  if p_expected_revision is not null and enr.revision is distinct from p_expected_revision then
    return jsonb_build_object('changed', false, 'reason', 'conflict', 'state', enr.state, 'revision', enr.revision);
  end if;

  if p_op = 'pause' then
    if enr.state <> 'active' then
      return jsonb_build_object('changed', false, 'reason', 'not_active', 'state', enr.state, 'revision', enr.revision);
    end if;
    update weft.conversation_sequence_enrollments
      set state = 'paused', revision = new_rev, updated_at = now_ts
      where company_id = tenant and id = enr.id;
    return jsonb_build_object('changed', true, 'state', 'paused', 'currentStep', enr.current_step, 'revision', new_rev);
  elsif p_op = 'cancel' then
    if enr.state in ('completed','stopped_reply','stopped_manual','stopped_activity','stopped_duplicate') then
      return jsonb_build_object('changed', false, 'reason', 'already_stopped', 'state', enr.state, 'revision', enr.revision);
    end if;
    update weft.conversation_sequence_enrollments
      set state = 'stopped_manual', next_due_at = null, revision = new_rev, updated_at = now_ts
      where company_id = tenant and id = enr.id;
    return jsonb_build_object('changed', true, 'state', 'stopped_manual', 'currentStep', enr.current_step, 'revision', new_rev);
  else
    if enr.state not in ('paused','stopped_channel') then
      return jsonb_build_object('changed', false, 'reason', 'cannot_resume', 'state', enr.state, 'revision', enr.revision);
    end if;
    if enr.uncertain_step is not null then
      return jsonb_build_object('changed', false, 'reason', 'uncertain_step', 'state', enr.state, 'revision', enr.revision);
    end if;
    select * into seq from weft.conversation_sequences
      where company_id = tenant and id = enr.sequence_id;
    -- Historical imported sequences with temporal triggers or activity refs stay permanently non-executable.
    if not seq.active
      or (enr.imported and (
        seq.trigger_kind <> 'manual'
        or enr.trigger_kind <> 'manual'
        or enr.historical_activity_id is not null
        or not exists(select from weft.import_sessions i where i.company_id = tenant
          and i.id = enr.import_session_id and i.state = 'completed')
      ))
      or not weft.conversation_sequence_author_allowed(enr.author_id, resolved_contact)
      or not weft.conversation_matches_thread(enr.author_id, resolved_contact, enr.thread_id, enr.channel_kind, enr.line_key) then
      return jsonb_build_object('changed', false, 'reason', 'cannot_resume', 'state', enr.state, 'revision', enr.revision);
    end if;
    -- R1: refuse resume if another active enrollment already exists for this (sequence, contact).
    if exists (
      select from weft.conversation_sequence_enrollments o
       where o.company_id = tenant and o.sequence_id = enr.sequence_id and o.id <> enr.id
         and weft.conversation_contact(o.contact_id) = resolved_contact
         and o.state = 'active' and enr.trigger_kind <> 'before_appointment'
    ) then
      return jsonb_build_object('changed', false, 'reason', 'already_active', 'state', enr.state, 'revision', enr.revision);
    end if;

    step_obj := enr.step_snapshot->(enr.current_step - 1);
    if step_obj is null then
      update weft.conversation_sequence_enrollments
        set state = 'completed', next_due_at = null, revision = new_rev, updated_at = now_ts
        where company_id = tenant and id = enr.id;
      return jsonb_build_object('changed', true, 'state', 'completed', 'currentStep', enr.current_step, 'revision', new_rev);
    end if;

    if enr.trigger_kind = 'before_appointment' then
      if enr.activity_id is not null then
        select a.scheduled_at, a.time_zone into anchor_ts, anchor_zone
          from weft.activities a
         where a.company_id = tenant and a.id = enr.activity_id
           and not a.completed and a.outcome_code is null;
        if not found then
          return jsonb_build_object('changed', false, 'reason', 'cannot_resume', 'state', enr.state, 'revision', enr.revision);
        end if;
      elsif enr.after_sales_id is not null then
        select a.appointment into anchor_ts
          from weft.after_sales a
         where a.company_id = tenant and a.id = enr.after_sales_id
           and a.state = 'scheduled' and a.appointment is not null;
        if not found then
          return jsonb_build_object('changed', false, 'reason', 'cannot_resume', 'state', enr.state, 'revision', enr.revision);
        end if;
      else
        return jsonb_build_object('changed', false, 'reason', 'cannot_resume', 'state', enr.state, 'revision', enr.revision);
      end if;
      next_due := weft.conversation_sequence_due(
        anchor_ts,
        (step_obj->>'delayMinutes')::integer,
        nullif(btrim(coalesce(step_obj->>'sendHourLocal', '')), ''),
        nullif(btrim(coalesce(step_obj->>'sendHourUtc', '')), ''),
        weft.conversation_team_zone(resolved_contact, anchor_zone),
        'before'
      );
    else
      anchor_ts := enr.anchor_at;
      next_due := weft.conversation_sequence_due(
        now_ts,
        (step_obj->>'delayMinutes')::integer,
        nullif(btrim(coalesce(step_obj->>'sendHourLocal', '')), ''),
        nullif(btrim(coalesce(step_obj->>'sendHourUtc', '')), ''),
        weft.conversation_team_zone(resolved_contact, null),
        'after'
      );
    end if;

    update weft.conversation_sequence_enrollments
      set state = 'active', anchor_at = anchor_ts, next_due_at = next_due, last_error = null,
          revision = new_rev, updated_at = now_ts
      where company_id = tenant and id = enr.id;
    return jsonb_build_object(
      'changed', true, 'state', 'active', 'currentStep', enr.current_step,
      'nextDueAt', next_due, 'revision', new_rev
    );
  end if;
end $$;

-- 9. Update enrollments list to expose trigger_kind, anchor references, and stop_reason.
drop function weft.conversation_sequence_enrollments_list(uuid);
create function weft.conversation_sequence_enrollments_list(p_contact_id uuid default null)
returns table(
  id uuid, sequence_id uuid, sequence_name text, contact_id uuid, contact_name text,
  thread_id uuid, channel_kind text, line_key text, trigger_kind text,
  activity_id uuid, after_sales_id uuid, anchor_at timestamptz,
  state text, stop_reason text, current_step integer,
  total_steps integer, next_due_at timestamptz, last_sent_at timestamptz,
  last_error text, uncertain_step integer, revision uuid
) language plpgsql stable security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  target_contact uuid := case when p_contact_id is null then null else weft.conversation_contact(p_contact_id) end;
begin
  if not weft.conversations_enabled() then return; end if;
  return query
    select e.id, e.sequence_id,
      case when e.imported and viewer is distinct from c.assignee then '' else e.name_snapshot end as sequence_name,
      weft.conversation_contact(e.contact_id) as contact_id,
      case when 'name' = any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
        then c.name else '' end as contact_name,
      case when weft.conversation_matches_thread(viewer,c.id,e.thread_id,e.channel_kind,e.line_key)
        then e.thread_id end,
      e.channel_kind, e.line_key, e.trigger_kind,
      e.activity_id, e.after_sales_id, e.anchor_at,
      e.state, e.stop_reason, e.current_step,
      jsonb_array_length(e.step_snapshot) as total_steps,
      e.next_due_at, e.last_sent_at, e.last_error, e.uncertain_step, e.revision
    from weft.conversation_sequence_enrollments e
    join weft.contacts c on c.company_id = tenant and c.id = weft.conversation_contact(e.contact_id)
    where e.company_id = tenant
      and (p_contact_id is null or c.id = target_contact)
      and 'notes' = any(weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee))
    order by e.updated_at desc, e.id;
end $$;
revoke all on function weft.conversation_sequence_enrollments_list(uuid) from public;
grant execute on function weft.conversation_sequence_enrollments_list(uuid) to weft_business;

-- 10. Automatic enrollment, recalculation, cancellation, and merge deduplication helpers.
-- Only a newly set or moved anchor expires earlier steps. A late worker
-- may still deliver a due reminder until the appointment actually starts.
create function weft.conversation_skip_expired(p_id uuid, p_zone text, p_now timestamptz)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  e weft.conversation_sequence_enrollments%rowtype;
  step_obj jsonb;
  reason text;
begin
  select * into strict e from weft.conversation_sequence_enrollments
   where company_id = weft.require_company() and id = p_id for update;
  if e.anchor_at <= p_now then
    reason := 'appointment_passed';
  else
    while e.next_due_at < p_now loop
      perform weft.conversation_sequence_audit('core.conversations.sequence.recalculated',e.id,e.current_step);
      step_obj := e.step_snapshot->e.current_step;
      if step_obj is null then
        reason := 'steps_expired';
        exit;
      end if;
      e.current_step := e.current_step + 1;
      e.next_due_at := weft.conversation_sequence_due(e.anchor_at,
        (step_obj->>'delayMinutes')::integer,step_obj->>'sendHourLocal',step_obj->>'sendHourUtc',p_zone,'before');
    end loop;
  end if;
  update weft.conversation_sequence_enrollments
     set current_step = e.current_step, stop_reason = reason,
         state = case when reason is null then e.state else 'stopped_activity' end,
         next_due_at = case when reason is null then e.next_due_at end
   where company_id = e.company_id and id = e.id;
  if reason is not null then
    perform weft.conversation_sequence_audit('core.conversations.sequence.stopped',e.id);
  end if;
end $$;
revoke all on function weft.conversation_skip_expired(uuid,text,timestamptz) from public;

create function weft.conversation_auto_enroll(
  p_trigger text,
  p_contact uuid,
  p_anchor timestamptz,
  p_zone text,
  p_activity_id uuid,
  p_after_sales_id uuid
) returns integer language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  resolved_contact uuid;
  assignee_id uuid;
  zone text;
  seq record;
  first_step jsonb;
  due_ts timestamptz;
  direction text := case when p_trigger = 'before_appointment' then 'before' else 'after' end;
  enrollment uuid;
  enrolled_count integer := 0;
begin
  if not weft.conversations_enabled() then return 0; end if;
  if p_trigger = 'before_appointment' and p_anchor <= clock_timestamp() then return 0; end if;
  if p_trigger not in ('before_appointment','after_activity') or p_anchor is null then return 0; end if;
  resolved_contact := weft.conversation_contact(p_contact);
  if resolved_contact is null then return 0; end if;

  select c.assignee into assignee_id
    from weft.contacts c
   where c.company_id = tenant and c.id = resolved_contact and c.merged_into is null;
  if assignee_id is null or not weft.conversation_sequence_author_allowed(assignee_id, resolved_contact) then
    return 0;
  end if;
  zone := weft.conversation_team_zone(resolved_contact, p_zone);

  for seq in
    select * from weft.conversation_sequences s
     where s.company_id = tenant and s.active and not s.historical and s.trigger_kind = p_trigger
     order by s.id
  loop
    -- Appointment identity is enforced by the activity and after-sales indexes.
    if p_trigger <> 'before_appointment' and exists (
      select from weft.conversation_sequence_enrollments e
       where e.company_id = tenant
         and e.sequence_id = seq.id
         and weft.conversation_contact(e.contact_id) = resolved_contact
         and e.state in ('active','paused')
         and not (e.imported and (e.historical_activity_id is not null or e.trigger_kind <> 'manual'))
    ) then
      continue;
    end if;
    if p_activity_id is not null and exists (
      select from weft.conversation_sequence_enrollments e
       where e.company_id = tenant and e.sequence_id = seq.id and e.activity_id = p_activity_id
    ) then
      continue;
    end if;
    if p_after_sales_id is not null and exists (
      select from weft.conversation_sequence_enrollments e
       where e.company_id = tenant and e.sequence_id = seq.id and e.after_sales_id = p_after_sales_id
    ) then
      continue;
    end if;

    first_step := seq.steps->0;
    due_ts := weft.conversation_sequence_due(
      p_anchor,
      (first_step->>'delayMinutes')::integer,
      nullif(btrim(coalesce(first_step->>'sendHourLocal', '')), ''),
      nullif(btrim(coalesce(first_step->>'sendHourUtc', '')), ''),
      zone,
      direction
    );

    insert into weft.conversation_sequence_enrollments(
      company_id, sequence_id, contact_id, activity_id, after_sales_id, author_id,
      channel_kind, line_key, trigger_kind, anchor_at, state, current_step,
      next_due_at, enrolled_at, step_snapshot, name_snapshot
    ) values (
      tenant, seq.id, resolved_contact, p_activity_id, p_after_sales_id, assignee_id,
      seq.channel_kind, seq.line_key, p_trigger, p_anchor, 'active', 1,
      due_ts, clock_timestamp(), seq.steps, seq.name
    ) returning id into enrollment;
    perform weft.conversation_sequence_audit('core.conversations.sequence.enrolled', enrollment);
    if p_trigger = 'before_appointment' and due_ts < clock_timestamp() then
      perform weft.conversation_skip_expired(enrollment, zone, clock_timestamp());
    end if;
    enrolled_count := enrolled_count + 1;
  end loop;
  return enrolled_count;
end $$;
revoke all on function weft.conversation_auto_enroll(text, uuid, timestamptz, text, uuid, uuid) from public;

create function weft.conversation_recalculate_anchor(
  p_activity_id uuid,
  p_after_sales_id uuid,
  p_new_anchor timestamptz,
  p_zone text
) returns integer language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  enr weft.conversation_sequence_enrollments%rowtype;
  resolved_contact uuid;
  step_obj jsonb;
  new_due timestamptz;
  updated_count integer := 0;
begin
  for enr in
    select * from weft.conversation_sequence_enrollments e
     where e.company_id = tenant
       and e.trigger_kind = 'before_appointment'
       and e.state in ('active','paused')
       and not e.imported
       and ((p_activity_id is not null and e.activity_id = p_activity_id)
         or (p_after_sales_id is not null and e.after_sales_id = p_after_sales_id))
     order by e.id
     for update
  loop
    resolved_contact := weft.conversation_contact(enr.contact_id);
    if resolved_contact is null or not weft.conversation_sequence_author_allowed(enr.author_id, resolved_contact) then
      update weft.conversation_sequence_enrollments
         set state = 'stopped_access',
             stop_reason = 'contact_not_visible',
             last_error = 'access_denied',
             next_due_at = null,
             revision = gen_random_uuid(),
             updated_at = clock_timestamp()
       where company_id = tenant and id = enr.id;
      perform weft.conversation_sequence_audit(
        'core.conversations.sequence.stopped', enr.id
      );
      continue;
    end if;

    step_obj := enr.step_snapshot->(enr.current_step - 1);
    if step_obj is null then continue; end if;

    new_due := weft.conversation_sequence_due(
      p_new_anchor,
      (step_obj->>'delayMinutes')::integer,
      nullif(btrim(coalesce(step_obj->>'sendHourLocal', '')), ''),
      nullif(btrim(coalesce(step_obj->>'sendHourUtc', '')), ''),
      weft.conversation_team_zone(resolved_contact, p_zone),
      'before'
    );
    update weft.conversation_sequence_enrollments
       set anchor_at = p_new_anchor,
           next_due_at = new_due,
           revision = gen_random_uuid(),
           updated_at = clock_timestamp()
     where company_id = tenant and id = enr.id;
    perform weft.conversation_sequence_audit(
      'core.conversations.sequence.recalculated', enr.id
    );
    if new_due < clock_timestamp() or p_new_anchor <= clock_timestamp() then
      perform weft.conversation_skip_expired(enr.id, weft.conversation_team_zone(resolved_contact,p_zone), clock_timestamp());
    end if;
    updated_count := updated_count + 1;
  end loop;
  return updated_count;
end $$;
revoke all on function weft.conversation_recalculate_anchor(uuid, uuid, timestamptz, text) from public;

create function weft.conversation_stop_anchor(
  p_activity_id uuid,
  p_after_sales_id uuid,
  p_reason text
) returns integer language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  enr weft.conversation_sequence_enrollments%rowtype;
  stopped_count integer := 0;
begin
  for enr in
    select * from weft.conversation_sequence_enrollments e
     where e.company_id = tenant
       and e.trigger_kind = 'before_appointment'
       and e.state in ('active','paused')
       and not e.imported
       and ((p_activity_id is not null and e.activity_id = p_activity_id)
         or (p_after_sales_id is not null and e.after_sales_id = p_after_sales_id))
     order by e.id
     for update
  loop
    update weft.conversation_sequence_enrollments
       set state = 'stopped_activity',
           stop_reason = p_reason,
           next_due_at = null,
           revision = gen_random_uuid(),
           updated_at = clock_timestamp()
     where company_id = tenant and id = enr.id;
    perform weft.conversation_sequence_audit(
      'core.conversations.sequence.stopped', enr.id
    );
    stopped_count := stopped_count + 1;
  end loop;
  return stopped_count;
end $$;
revoke all on function weft.conversation_stop_anchor(uuid, uuid, text) from public;

-- R1: Deduplicate active/paused enrollments per (sequence, effective contact) on merge or sweep.
create function weft.conversation_dedup_contact(p_contact uuid default null, p_upgrade boolean default false)
returns integer language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  target_contact uuid := case when p_contact is null then null else weft.conversation_contact(p_contact) end;
  dup record;
  stopped_count integer := 0;
begin
  for dup in
    with ranked as (
      select e.id,
             row_number() over (
               partition by e.sequence_id, weft.conversation_contact(e.contact_id)
               order by e.current_step desc, e.last_sent_at desc nulls last,
                        (e.contact_id = weft.conversation_contact(e.contact_id)) desc,
                        (e.state = 'active') desc,
                        e.enrolled_at asc,
                        e.id asc
             ) as rn
        from weft.conversation_sequence_enrollments e
       where e.company_id = tenant
         and e.trigger_kind <> 'before_appointment'
         and (not p_upgrade or (e.state = 'active' and not e.imported))
         and (e.state = 'active' or (e.state = 'paused' and not e.imported))
         and not (e.imported and (e.historical_activity_id is not null or e.trigger_kind <> 'manual'))
         and (target_contact is null or weft.conversation_contact(e.contact_id) = target_contact)
    )
    select id from ranked where rn > 1 order by id
  loop
    update weft.conversation_sequence_enrollments
       set state = 'stopped_duplicate',
           stop_reason = case when p_upgrade then 'duplicate_enrollment' else 'contact_merged' end,
           next_due_at = null,
           revision = gen_random_uuid(),
           updated_at = clock_timestamp()
     where company_id = tenant and id = dup.id and state in ('active','paused');
    if found then
      perform weft.conversation_sequence_audit(
        'core.conversations.sequence.stopped', dup.id
      );
      stopped_count := stopped_count + 1;
    end if;
  end loop;
  return stopped_count;
end $$;
revoke all on function weft.conversation_dedup_contact(uuid,boolean) from public;

-- Forced RLS also applies to the migrator. Enter each tenant before
-- backfilling snapshots and reconciling active duplicates left by S94.
do $$
declare
  tenant uuid;
  prior text := current_setting('weft.company_id',true);
begin
  alter table weft.companies no force row level security;
  for tenant in select id from weft.companies loop
    perform set_config('weft.company_id',tenant::text,true);
    update weft.conversation_sequence_enrollments e
       set trigger_kind = s.trigger_kind
      from weft.conversation_sequences s
     where s.company_id = e.company_id and s.id = e.sequence_id and e.imported;
    perform weft.conversation_dedup_contact(null,true);
  end loop;
  alter table weft.companies force row level security;
  perform set_config('weft.company_id',coalesce(prior,''),true);
end $$;

create unique index conversation_seq_enr_active_contact_idx
  on weft.conversation_sequence_enrollments(company_id, sequence_id, contact_id)
  where state = 'active' and not imported and trigger_kind <> 'before_appointment';

-- 11. Live triggers on weft.activities, weft.after_sales, and weft.contacts.
create function weft.conversation_activity_trigger() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  tenant uuid := coalesce(new.company_id, old.company_id);
begin
  if weft.current_company_id() is distinct from tenant then
    return coalesce(new, old);
  end if;
  if tg_op = 'DELETE' then
    if old.receipt_id is null then
      perform weft.conversation_stop_anchor(old.id, null, 'activity_cancelled');
    end if;
    return old;
  end if;
  -- Historical imported activities never trigger live sequences or S71 events.
  if new.receipt_id is not null then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if not new.completed and new.outcome_code is null then
      if new.kind = 'task' then return new; end if;
      perform weft.conversation_auto_enroll(
        'before_appointment', new.contact_id, new.scheduled_at, new.time_zone, new.id, null
      );
    else
      insert into weft.activity_completion_events(company_id, contact_id, activity_id, source_kind)
      values (tenant, new.contact_id, new.id, case when new.completed then 'activity_task' else 'activity_outcome' end);
      perform weft.conversation_auto_enroll(
        'after_activity', new.contact_id, clock_timestamp(), new.time_zone, new.id, null
      );
    end if;
  elsif tg_op = 'UPDATE' then
    if new.kind <> 'task' and new.scheduled_at is distinct from old.scheduled_at and not new.completed and new.outcome_code is null then
      perform weft.conversation_recalculate_anchor(new.id, null, new.scheduled_at, new.time_zone);
      if old.scheduled_at <= clock_timestamp() then
        perform weft.conversation_auto_enroll(
          'before_appointment', new.contact_id, new.scheduled_at, new.time_zone, new.id, null
        );
      end if;
    end if;
    if (not old.completed and new.completed) or (old.outcome_code is null and new.outcome_code is not null) then
      perform weft.conversation_stop_anchor(new.id, null, 'activity_completed');
      insert into weft.activity_completion_events(company_id, contact_id, activity_id, source_kind)
      values (tenant, new.contact_id, new.id, case when new.completed then 'activity_task' else 'activity_outcome' end);
      perform weft.conversation_auto_enroll(
        'after_activity', new.contact_id, clock_timestamp(), new.time_zone, new.id, null
      );
    end if;
  end if;
  return new;
end $$;
revoke all on function weft.conversation_activity_trigger() from public;

create trigger conversation_activity_insert
  after insert on weft.activities
  for each row execute function weft.conversation_activity_trigger();
create trigger conversation_activity_update
  after update of scheduled_at, completed, outcome_code on weft.activities
  for each row execute function weft.conversation_activity_trigger();
create trigger conversation_activity_delete
  before delete on weft.activities
  for each row execute function weft.conversation_activity_trigger();

create function weft.conversation_after_sales_trigger() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  tenant uuid := coalesce(new.company_id, old.company_id);
  zone text;
begin
  if weft.current_company_id() is distinct from tenant then
    return coalesce(new, old);
  end if;
  if tg_op = 'DELETE' then
    perform weft.conversation_stop_anchor(null, old.id, 'appointment_cancelled');
    return old;
  end if;
  -- Live cases always start open. Only an UPDATE can schedule or
  -- complete one. S60 inserts a snapshot directly in its historical state.
  select coalesce(s.time_zone, co.time_zone) into zone
    from weft.sites s
    join weft.companies co on co.id = s.company_id
   where s.company_id = tenant and s.id = new.site_id;

  if new.state = 'scheduled' and new.appointment is not null then
    if old.state = 'scheduled' and old.appointment is distinct from new.appointment then
      perform weft.conversation_recalculate_anchor(null, new.id, new.appointment, zone);
      if old.appointment <= clock_timestamp() then
        perform weft.conversation_auto_enroll(
          'before_appointment', new.contact_id, new.appointment, zone, null, new.id
        );
      end if;
    else
      perform weft.conversation_auto_enroll(
        'before_appointment', new.contact_id, new.appointment, zone, null, new.id
      );
    end if;
  elsif old.state = 'scheduled' and new.state = 'assigned' then
    perform weft.conversation_stop_anchor(null, new.id, 'appointment_unscheduled');
  elsif new.state = 'cancelled' and old.state <> 'cancelled' then
    perform weft.conversation_stop_anchor(null, new.id, 'appointment_cancelled');
  elsif new.state in ('delivered','resolved') and old.state not in ('delivered','resolved') then
    perform weft.conversation_stop_anchor(null, new.id, 'activity_completed');
    insert into weft.activity_completion_events(company_id, contact_id, after_sales_id, source_kind)
    values (tenant, new.contact_id, new.id, 'after_sales');
    perform weft.conversation_auto_enroll(
      'after_activity', new.contact_id, clock_timestamp(), zone, null, new.id
    );
  end if;
  return new;
end $$;
revoke all on function weft.conversation_after_sales_trigger() from public;

create trigger conversation_after_sales_change
  after update of state, appointment on weft.after_sales
  for each row execute function weft.conversation_after_sales_trigger();
create trigger conversation_after_sales_delete
  before delete on weft.after_sales
  for each row execute function weft.conversation_after_sales_trigger();

create function weft.conversation_contact_merge_dedup_trigger() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if weft.current_company_id() is distinct from new.company_id then
    return new;
  end if;
  perform weft.conversation_dedup_contact(new.merged_into);
  return new;
end $$;
revoke all on function weft.conversation_contact_merge_dedup_trigger() from public;

create trigger conversation_contact_merge_dedup
  after update of merged_into on weft.contacts
  for each row when (old.merged_into is null and new.merged_into is not null)
  execute function weft.conversation_contact_merge_dedup_trigger();

-- 12. Worker execution: temporal triggers, live anchor/visibility re-check, R1 dedup.
create or replace function weft.conversation_sequences_prepare(p_now timestamptz, p_viewer uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  run_at timestamptz;
  cand record;
  enr weft.conversation_sequence_enrollments%rowtype;
  ch weft.conversation_channels%rowtype;
  resolved_contact uuid;
  v_thread_id uuid;
  v_msg_id uuid;
  step_obj jsonb;
  next_step_obj jsonb;
  c_key text;
  origin_name text;
  anchor_ts timestamptz;
  anchor_zone text;
  anchor_done boolean;
  next_due timestamptz;
  sent_count integer := 0;
  stopped_reply_count integer := 0;
  channel_missing_count integer := 0;
  stopped_access_count integer := 0;
  stopped_activity_count integer := 0;
  stopped_duplicate_count integer := 0;
  uncertain_blocked_count integer := 0;
  alerted_count integer := 0;
  wait_rule weft.conversation_wait_rules%rowtype;
  wait_minutes integer := 10;
  wait_enabled boolean := true;
  w_thread weft.conversation_threads%rowtype;
  alert_recipient uuid;
  contact_assignee uuid;
  deliveries jsonb := '[]';
begin
  perform weft.lock_team(tenant);
  run_at := coalesce(p_now, clock_timestamp());
  if not weft.conversations_enabled() then
    return jsonb_build_object(
      'sent', 0, 'stoppedReply', 0, 'channelMissing', 0,
      'stoppedAccess', 0, 'stoppedActivity', 0, 'stoppedDuplicate', 0,
      'uncertainBlocked', 0, 'unansweredAlerted', 0
    );
  end if;

  -- Defense-in-depth R1 deduplication before any delivery.
  stopped_duplicate_count := weft.conversation_dedup_contact(null);

  for cand in
    select e.id, e.channel_kind, e.line_key, e.contact_id, e.thread_id
    from weft.conversation_sequence_enrollments e
    where e.company_id = tenant
      and e.state = 'active'
      and e.next_due_at is not null
      and e.next_due_at <= run_at
      and (p_viewer is null or e.author_id = p_viewer)
      and exists(select from weft.conversation_sequences s where s.company_id = tenant and s.id = e.sequence_id and s.active)
      and (not e.imported or (
        e.historical_activity_id is null
        and e.trigger_kind = 'manual'
        and exists(select from weft.import_sessions i
          where i.company_id = tenant and i.id = e.import_session_id and i.state = 'completed')
      ))
      and (e.last_error is distinct from 'channel_missing' or exists(
        select from weft.conversation_channels c where c.company_id = tenant and c.kind = e.channel_kind
          and weft.conversation_has_simulator(c.kind, c.line_key) and c.line_key = e.line_key and c.active))
    order by e.next_due_at, e.id
    limit 50
  loop
    select * into ch from weft.conversation_channels
      where company_id = tenant and kind = cand.channel_kind and line_key = cand.line_key
      for share;
    resolved_contact := weft.conversation_contact(cand.contact_id);
    perform from weft.contacts where company_id = tenant and id = resolved_contact for share;
    if cand.thread_id is not null then
      perform from weft.conversation_threads
        where company_id = tenant and id = cand.thread_id for update;
    end if;
    select * into enr from weft.conversation_sequence_enrollments
      where company_id = tenant and id = cand.id
        and state = 'active' and next_due_at is not null and next_due_at <= run_at
      for update skip locked;
    if not found then
      continue;
    end if;

    if enr.uncertain_step is not null then
      update weft.conversation_sequence_enrollments
        set state = 'paused', revision = gen_random_uuid(), last_error = 'uncertain_step', updated_at = run_at
        where company_id = tenant and id = enr.id;
      uncertain_blocked_count := uncertain_blocked_count + 1;
      continue;
    end if;

    -- Re-verify live anchor for before_appointment enrollments.
    anchor_ts := enr.anchor_at;
    anchor_zone := null;
    if enr.trigger_kind = 'before_appointment' and not enr.imported then
      if enr.activity_id is not null then
        select a.scheduled_at, a.time_zone, (a.completed or a.outcome_code is not null)
          into anchor_ts, anchor_zone, anchor_done
          from weft.activities a
         where a.company_id = tenant and a.id = enr.activity_id;
        if not found or anchor_done then
          update weft.conversation_sequence_enrollments
             set state = 'stopped_activity',
                 stop_reason = case when not found then 'activity_cancelled' else 'activity_completed' end,
                 next_due_at = null, revision = gen_random_uuid(), updated_at = run_at
           where company_id = tenant and id = enr.id;
          perform weft.conversation_sequence_audit(
            'core.conversations.sequence.stopped', enr.id
          );
          stopped_activity_count := stopped_activity_count + 1;
          continue;
        end if;
      elsif enr.after_sales_id is not null then
        select a.appointment, coalesce(s.time_zone, co.time_zone), (a.state <> 'scheduled' or a.appointment is null)
          into anchor_ts, anchor_zone, anchor_done
          from weft.after_sales a
          join weft.sites s on s.company_id = a.company_id and s.id = a.site_id
          join weft.companies co on co.id = a.company_id
         where a.company_id = tenant and a.id = enr.after_sales_id;
        if not found or anchor_done then
          update weft.conversation_sequence_enrollments
             set state = 'stopped_activity',
                 stop_reason = 'appointment_cancelled',
                 next_due_at = null, revision = gen_random_uuid(), updated_at = run_at
           where company_id = tenant and id = enr.id;
          perform weft.conversation_sequence_audit(
            'core.conversations.sequence.stopped', enr.id
          );
          stopped_activity_count := stopped_activity_count + 1;
          continue;
        end if;
      else
        update weft.conversation_sequence_enrollments
           set state = 'stopped_activity',
               stop_reason = 'activity_cancelled',
               next_due_at = null, revision = gen_random_uuid(), updated_at = run_at
         where company_id = tenant and id = enr.id;
        perform weft.conversation_sequence_audit(
          'core.conversations.sequence.stopped', enr.id
        );
        stopped_activity_count := stopped_activity_count + 1;
        continue;
      end if;

      if anchor_ts <= greatest(run_at,clock_timestamp()) then
        perform weft.conversation_stop_anchor(enr.activity_id,enr.after_sales_id,'appointment_passed');
        stopped_activity_count := stopped_activity_count + 1;
        continue;
      end if;
      if anchor_ts is distinct from enr.anchor_at then
        perform weft.conversation_recalculate_anchor(enr.activity_id,enr.after_sales_id,anchor_ts,anchor_zone);
        continue;
      end if;
    end if;

    -- Check for any inbound reply since enrollment or last sent step.
    if exists(
      select from weft.conversation_messages m
      join weft.conversation_threads t on t.company_id = tenant and t.id = m.thread_id
      where m.company_id = tenant
        and m.direction = 'inbound'
        and m.sent_at >= coalesce(enr.last_sent_at, enr.enrolled_at)
        and (
          (enr.thread_id is not null and m.thread_id = enr.thread_id)
          or (t.contact_id is not null and weft.conversation_contact(t.contact_id) = resolved_contact)
        )
    ) then
      update weft.conversation_sequence_enrollments
        set state = 'stopped_reply', next_due_at = null, revision = gen_random_uuid(), updated_at = run_at
        where company_id = tenant and id = enr.id;
      stopped_reply_count := stopped_reply_count + 1;
      continue;
    end if;

    -- Re-verify author live permissions (S71).
    if not weft.conversation_sequence_author_allowed(enr.author_id, resolved_contact)
      or not weft.conversation_matches_thread(enr.author_id, resolved_contact, enr.thread_id, enr.channel_kind, enr.line_key) then
      update weft.conversation_sequence_enrollments
        set state = 'stopped_access',
            stop_reason = 'contact_not_visible',
            next_due_at = null, last_error = 'access_denied',
            revision = gen_random_uuid(), updated_at = run_at
        where company_id = tenant and id = enr.id;
      perform weft.conversation_sequence_audit(
        'core.conversations.sequence.stopped', enr.id
      );
      stopped_access_count := stopped_access_count + 1;
      continue;
    end if;

    if ch.id is null or ch.active is not true or not weft.conversation_has_simulator(ch.kind, ch.line_key) then
      update weft.conversation_sequence_enrollments
        set last_error = 'channel_missing', updated_at = run_at
        where company_id = tenant and id = enr.id;
      channel_missing_count := channel_missing_count + 1;
      continue;
    end if;

    step_obj := enr.step_snapshot->(enr.current_step - 1);
    if step_obj is null then
      update weft.conversation_sequence_enrollments
        set state = 'completed', next_due_at = null, last_error = null,
            revision = gen_random_uuid(), updated_at = run_at
        where company_id = tenant and id = enr.id;
      continue;
    end if;

    v_thread_id := enr.thread_id;
    if v_thread_id is null then
      select t.id into v_thread_id from weft.conversation_threads t
        where t.company_id = tenant and t.channel_id = ch.id and t.state = 'open'
          and weft.conversation_contact(t.contact_id) = resolved_contact
        order by t.last_message_at desc limit 1 for update;
    end if;
    if v_thread_id is null then
      insert into weft.conversation_threads(
        company_id, channel_id, contact_id, received_by, subject, state, awaiting_reply, last_message_at
      ) values (
        tenant, ch.id, resolved_contact, enr.author_id, enr.name_snapshot, 'open', false, run_at
      ) returning id into v_thread_id;
    else
      update weft.conversation_threads
        set awaiting_reply = false, last_message_at = greatest(last_message_at, run_at)
        where company_id = tenant and id = v_thread_id;
    end if;

    c_key := 'seq:' || enr.id::text || ':step:' || enr.current_step::text;
    origin_name := case when ch.kind = 'email' then 'email' else 'whatsapp' end;

    select m.id into v_msg_id from weft.conversation_messages m
      where m.company_id = tenant and m.thread_id = v_thread_id and m.client_key = c_key;
    if found then
      update weft.conversation_sequence_enrollments
        set state = 'paused', uncertain_step = current_step, last_error = 'uncertain_step',
            revision = gen_random_uuid(), updated_at = run_at
        where company_id = tenant and id = enr.id;
      uncertain_blocked_count := uncertain_blocked_count + 1;
      continue;
    else
      insert into weft.conversation_messages(
        company_id, channel_id, thread_id, direction, author_id, client_key, delivery_status,
        body, origin, label, restricted, imported, sent_at
      ) values (
        tenant, ch.id, v_thread_id, 'outbound', enr.author_id, c_key, 'queued',
        btrim(step_obj->>'body'), origin_name, 'uncertain', true, false, run_at
      ) returning id into v_msg_id;

      perform weft.bind_subjects(
        'conversation_message',
        v_msg_id,
        resolved_contact,
        jsonb_build_object('origin', origin_name, 'label', 'uncertain', 'subjects', jsonb_build_array(resolved_contact)),
        importing => true
      );
      deliveries := deliveries || jsonb_build_array(jsonb_build_object(
        'id', v_msg_id, 'kind', ch.kind, 'lineKey', ch.line_key, 'threadId', v_thread_id,
        'recipient', resolved_contact, 'clientKey', c_key, 'body', btrim(step_obj->>'body')));
      sent_count := sent_count + 1;
    end if;

    next_step_obj := enr.step_snapshot->(enr.current_step);
    if next_step_obj is not null then
      next_due := weft.conversation_sequence_due(
        case when enr.trigger_kind = 'before_appointment' then anchor_ts else run_at end,
        (next_step_obj->>'delayMinutes')::integer,
        nullif(btrim(coalesce(next_step_obj->>'sendHourLocal', '')), ''),
        nullif(btrim(coalesce(next_step_obj->>'sendHourUtc', '')), ''),
        weft.conversation_team_zone(resolved_contact, anchor_zone),
        case when enr.trigger_kind = 'before_appointment' then 'before' else 'after' end
      );
      update weft.conversation_sequence_enrollments
        set thread_id = v_thread_id,
            current_step = enr.current_step + 1,
            next_due_at = next_due,
            last_sent_at = run_at,
            last_error = null,
            revision = gen_random_uuid(),
            updated_at = run_at
        where company_id = tenant and id = enr.id;
    else
      update weft.conversation_sequence_enrollments
        set thread_id = v_thread_id,
            state = 'completed',
            next_due_at = null,
            last_sent_at = run_at,
            last_error = null,
            revision = gen_random_uuid(),
            updated_at = run_at
        where company_id = tenant and id = enr.id;
    end if;
  end loop;

  -- Unanswered wait-time sweep (F36): alert once per wait, strictly text-free.
  select * into wait_rule from weft.conversation_wait_rules where company_id = tenant;
  if found then
    wait_minutes := wait_rule.unanswered_minutes;
    wait_enabled := wait_rule.enabled;
  end if;

  if wait_enabled then
    for w_thread in
      select t.*
      from weft.conversation_threads t
      where t.company_id = tenant
        and t.state = 'open'
        and t.awaiting_reply = true
        and coalesce(t.waiting_since, t.last_message_at) <= run_at - pg_catalog.make_interval(mins => wait_minutes)
        and t.unanswered_alerted_at is null
        and weft.conversation_thread_visible(coalesce((select c.assignee from weft.contacts c
          where c.company_id = tenant and c.id = weft.conversation_contact(t.contact_id)), t.received_by), t)
      order by t.last_message_at, t.id
      limit 50
      for update skip locked
    loop
      if w_thread.contact_id is not null then
        select c.assignee into contact_assignee from weft.contacts c
          where c.company_id = tenant and c.id = weft.conversation_contact(w_thread.contact_id);
        alert_recipient := coalesce(contact_assignee, w_thread.received_by);
      else
        alert_recipient := w_thread.received_by;
      end if;

      if alert_recipient is not null and weft.conversation_thread_visible(alert_recipient, w_thread) then
        insert into weft.conversation_alerts(company_id, recipient_id, thread_id, unread_count, read_at)
        values (tenant, alert_recipient, w_thread.id, 1, null)
        on conflict (company_id, recipient_id, thread_id)
        do update set
          unread_count = case when weft.conversation_alerts.read_at is null then weft.conversation_alerts.unread_count else 1 end,
          read_at = null,
          created_at = run_at;
        alerted_count := alerted_count + 1;
        update weft.conversation_threads set unanswered_alerted_at = run_at
          where company_id = tenant and id = w_thread.id;
      end if;
    end loop;
  end if;

  return jsonb_build_object(
    'deliveries', deliveries,
    'sent', sent_count,
    'stoppedReply', stopped_reply_count,
    'channelMissing', channel_missing_count,
    'stoppedAccess', stopped_access_count,
    'stoppedActivity', stopped_activity_count,
    'stoppedDuplicate', stopped_duplicate_count,
    'uncertainBlocked', uncertain_blocked_count,
    'unansweredAlerted', alerted_count
  );
end $$;

-- 13. Historical import: validate steps for trigger_val, store trigger_kind, keep inert.
create or replace function weft.import_conversation_sequence(
  p_session uuid,
  p_token_hash bytea,
  p_batch_key text,
  p_source_table text,
  p_source_key text,
  p_row jsonb
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  digest bytea := sha256(convert_to(p_row::text, 'UTF8'));
  slug_val text := lower(btrim(coalesce(p_row->>'sequenceSlug', '')));
  name_val text := btrim(coalesce(p_row->>'sequenceName', ''));
  trigger_val text := coalesce(p_row->>'triggerKind', 'manual');
  kind_val text := p_row->>'channelKind';
  line_val text := lower(btrim(coalesce(p_row->>'lineKey', '')));
  steps_val jsonb := p_row->'steps';
  contact_val uuid := (p_row->>'contactId')::uuid;
  thread_val uuid := (p_row->>'threadId')::uuid;
  author_val uuid := (p_row->>'authorId')::uuid;
  state_val text := coalesce(p_row->>'state', 'paused');
  step_val integer := coalesce((p_row->>'currentStep')::integer, 1);
  next_due_val timestamptz := (p_row->>'nextDueAt')::timestamptz;
  last_sent_val timestamptz := (p_row->>'lastSentAt')::timestamptz;
  uncertain_val integer := (p_row->>'uncertainStep')::integer;
  enrolled_val timestamptz := coalesce((p_row->>'enrolledAt')::timestamptz, clock_timestamp());
  seq_id uuid;
  enr_id uuid;
  receipt uuid;
  owner_id uuid;
begin
  owner_id := weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session, p_token_hash, 'conversation_sequences', p_batch_key);
  if p_batch_key is null or sess.adapter_version <> 1
    or slug_val !~ '^[a-z][a-z0-9_-]{1,63}$'
    or length(name_val) not between 1 and 120
    or trigger_val not in ('manual','after_activity','before_appointment')
    or kind_val not in ('email','whatsapp_business','whatsapp_web','simulated')
    or line_val !~ '^[a-z][a-z0-9_-]{0,63}$'
    or jsonb_typeof(steps_val) is distinct from 'array'
    or jsonb_array_length(steps_val) not between 1 and 20
    or contact_val is null
    or state_val not in ('active','paused','completed','stopped_reply','stopped_channel','stopped_manual','stopped_access','stopped_activity','stopped_duplicate')
    or step_val not between 1 and jsonb_array_length(steps_val)
    or (uncertain_val is not null and uncertain_val not between 1 and jsonb_array_length(steps_val))
    or (author_val is not null and weft.import_person_in_company(tenant, author_val, null) is not true) then
    raise exception 'invalid historical sequence row' using errcode = '22023';
  end if;

  select * into prior from weft.import_records r
    where r.company_id = tenant
      and r.source = sess.source
      and r.source_table = p_source_table
      and r.source_key = p_source_key
    for update;
  if found then
    if prior.target_kind = 'conversation_sequence_enrollment' and prior.fingerprint = digest and prior.transform_version = 1 then
      return jsonb_build_object('outcome', 'skipped', 'targetId', prior.target_id, 'receiptId', prior.id);
    end if;
    return jsonb_build_object('outcome', 'conflict');
  end if;

  perform weft.conversation_validate_steps_for(steps_val, trigger_val);
  if weft.conversation_contact(contact_val) is null
    or not weft.conversation_matches_thread(owner_id, weft.conversation_contact(contact_val), thread_val, kind_val, line_val)
    or (uncertain_val is not null and uncertain_val <> step_val) then
    raise exception 'invalid historical target' using errcode = '22023';
  end if;
  insert into weft.conversation_sequences(
    company_id, slug, name, trigger_kind, channel_kind, line_key, steps, active, historical, import_source,
    created_by, updated_by, created_at, updated_at
  ) values (
    tenant, slug_val, name_val, trigger_val, kind_val, line_val, steps_val, true, true, sess.source,
    coalesce(author_val, owner_id), coalesce(author_val, owner_id), enrolled_val, enrolled_val
  )
  on conflict (company_id, slug) do update set
    updated_at = weft.conversation_sequences.updated_at
  where weft.conversation_sequences.historical and weft.conversation_sequences.import_source = sess.source
    and weft.conversation_sequences.name = name_val
    and weft.conversation_sequences.trigger_kind = trigger_val and weft.conversation_sequences.channel_kind = kind_val
    and weft.conversation_sequences.line_key = line_val and weft.conversation_sequences.steps = steps_val
  returning id into seq_id;
  if not found then return jsonb_build_object('outcome', 'conflict'); end if;

  insert into weft.conversation_sequence_enrollments(
    company_id, sequence_id, contact_id, thread_id, author_id,
    channel_kind, line_key, trigger_kind, state, current_step, next_due_at,
    last_sent_at, last_error, uncertain_step, imported, enrolled_at, updated_at,
    step_snapshot, name_snapshot, import_session_id, source_state, historical_activity_id
  ) values (
    tenant, seq_id, contact_val, thread_val, coalesce(author_val, owner_id),
    kind_val, line_val, trigger_val, case when state_val = 'active' then 'paused' else state_val end, step_val, next_due_val,
    last_sent_val, case when uncertain_val is not null then 'uncertain_step' else null end,
    uncertain_val, true, enrolled_val, enrolled_val,
    steps_val, name_val, sess.id, state_val, (p_row->>'activityId')::uuid
  ) returning id into enr_id;

  insert into weft.import_records(
    company_id, session_id, source, source_table, source_key,
    transform_version, fingerprint, target_kind, target_id, outcome,
    batch_key, original_author, original_created_at
  ) values (
    tenant, sess.id, sess.source, p_source_table, p_source_key,
    1, digest, 'conversation_sequence_enrollment', enr_id, 'applied',
    sess.batch_key, author_val, enrolled_val
  ) returning id into receipt;

  return jsonb_build_object(
    'outcome', 'applied',
    'targetId', enr_id,
    'sequenceId', seq_id,
    'receiptId', receipt
  );
end $$;
