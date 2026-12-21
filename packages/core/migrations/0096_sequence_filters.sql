-- SPDX-License-Identifier: AGPL-3.0-only
-- Optional plugin classification is separate from the outbound channel line.
alter table weft.activities add column sequence_metadata jsonb;
alter table weft.after_sales add column sequence_metadata jsonb;
alter table weft.conversation_sequences add column trigger_filter jsonb;
alter table weft.conversation_sequence_enrollments
  add column filter_snapshot jsonb,
  drop constraint conversation_sequence_enrollments_stop_reason_check,
  add constraint conversation_sequence_enrollments_stop_reason_check check (stop_reason in (
    'appointment_passed','steps_expired','duplicate_enrollment','activity_cancelled',
    'appointment_cancelled','appointment_unscheduled','activity_completed','contact_not_visible',
    'contact_merged','filter_mismatch'));

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields) values
  ('core.plugin.anchor.changed',1,'contact','{}',365,'contact','update',array['activities']);

-- Reuse the contact-scoped records context. No new transport method or record grant.
create or replace function weft.plugin_records_declared(p_card jsonb) returns boolean
language sql stable set search_path='' as $$
  select coalesce((p_card#>'{data,adds}') ?| array['sequenceTypes','sequenceLines'],false) or exists (
    select from jsonb_array_elements(p_card#>'{data,grants}') g
    where ((p_card#>'{data,adds,recordTypes}') ? (g->>'resource')
        or (p_card#>'{data,adds,companyRecordTypes}') ? (g->>'resource'))
      and g->>'op' in ('read','create','update','link') and jsonb_typeof(g->'fields')='array')
$$;

create function weft.sequence_declared(meta jsonb) returns boolean
language sql stable set search_path='' as $$
  select exists (select from weft.plugins p where p.company_id=weft.require_company()
    and p.state='enabled' and p.plugin_id=meta->>'plugin'
    and (p.manifest#>'{data,adds}') ?| array['sequenceTypes','sequenceLines']
    and (not meta ? 'type' or (p.manifest#>'{data,adds,sequenceTypes}') ? (meta->>'type'))
    and (not meta ? 'line' or (p.manifest#>'{data,adds,sequenceLines}') ? (meta->>'line')))
$$;
revoke all on function weft.sequence_declared(jsonb) from public;

create function weft.plugin_anchor(p_token bytea,p_plugin text,p_target uuid,p_source text,
  p_id uuid,p_type text,p_line text) returns boolean
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  meta jsonb := jsonb_strip_nulls(jsonb_build_object('plugin',p_plugin,'type',p_type,'line',p_line));
  fact uuid := gen_random_uuid();
  installation uuid;
  c weft.contacts;
begin
  if (p_type is null and p_line is null) or not weft.sequence_declared(meta) then return false; end if;
  perform weft.lock_team(tenant);
  select id into installation from weft.plugins where company_id=tenant and plugin_id=p_plugin and state='enabled' for share;
  if not found or not weft.sequence_declared(meta) or
    (weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_target,clock_timestamp())).id is null
    then return false; end if;
  select * into c from weft.contacts where company_id=tenant and id=p_target and merged_into is null for share;
  if not found or not weft.grant_covers(viewer,'contact','read',array['activities'],c.id,array[c.site_id],c.assignee)
    or not weft.grant_covers(viewer,'contact','update',array['activities'],c.id,array[c.site_id],c.assignee)
    then return false; end if;
  if p_source='activity' then
    update weft.activities set sequence_metadata=meta
      where company_id=tenant and id=p_id and contact_id=p_target and receipt_id is null
        and not completed and outcome_code is null
        and (sequence_metadata is null or sequence_metadata->>'plugin'=p_plugin);
  elsif p_source='after_sales' then
    update weft.after_sales set sequence_metadata=meta
      where company_id=tenant and id=p_id and weft.after_contact(contact_id)=p_target
        and state in ('open','assigned','scheduled') and weft.after_access(viewer,c,order_id,true,site_id)
        and (sequence_metadata is null or sequence_metadata->>'plugin'=p_plugin);
  else return false;
  end if;
  if not found then return false; end if;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.plugin.anchor.changed',1,'contact',p_target,'plugin_actions',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.plugin.anchor.changed',1,'contact',p_target,
    jsonb_build_object('installation',installation,'anchor_id',p_id,'source',p_source));
  perform weft.close_attempt_row(fact);
  return true;
end $$;
revoke all on function weft.plugin_anchor(bytea,text,uuid,text,uuid,text,text) from public;
grant execute on function weft.plugin_anchor(bytea,text,uuid,text,uuid,text,text) to weft_business;

-- A missing field cannot match. A disabled plugin contributes no classification.
create function weft.sequence_anchor(p_activity uuid,p_case uuid) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_strip_nulls(jsonb_build_object('kind',kind,'outcome',outcome)) ||
    case when meta is not null and weft.sequence_declared(meta) then meta else '{}'::jsonb end
  from (
    select kind,coalesce(outcome_code,case when completed then 'completed' end) outcome,sequence_metadata meta
      from weft.activities where company_id=weft.require_company() and id=p_activity
    union all
    select kind,case when state in ('resolved','delivered') then state end,sequence_metadata
      from weft.after_sales where company_id=weft.require_company() and id=p_case
  ) anchor
$$;
revoke all on function weft.sequence_anchor(uuid,uuid) from public;

drop function weft.conversation_sequence_save(uuid,text,text,text,text,text,jsonb,boolean);
create or replace function weft.conversation_sequence_save(
  p_call uuid,
  p_slug text,
  p_name text,
  p_trigger_kind text,
  p_channel_kind text,
  p_line_key text,
  p_steps jsonb,
  p_active boolean default true,
  p_filter jsonb default null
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
  if p_filter is not null and (
    p_trigger_kind='manual' or jsonb_typeof(p_filter)<>'object' or p_filter='{}'
    or p_filter - array['kind','plugin','type','line','outcome'] <> '{}'
    or exists(select from jsonb_each(p_filter) e where jsonb_typeof(e.value)<>'string'
      or (e.key <> 'plugin' and (e.value#>>'{}') collate "C" !~ '^[a-z][a-z0-9_.-]{0,63}$'))
    or p_filter->>'kind' not in ('call','meeting','task','delivery','ticket')
    or (p_trigger_kind='before_appointment' and (p_filter ? 'outcome' or p_filter->>'kind'='task'))
    or (p_filter ?| array['plugin','type','line'] and not weft.sequence_declared(p_filter))
  ) then raise exception 'invalid trigger filter' using errcode='22023'; end if;
  perform weft.conversation_validate_steps_for(p_steps, p_trigger_kind);
  insert into weft.conversation_sequences(
    company_id, slug, name, trigger_kind, channel_kind, line_key, steps, active, trigger_filter, created_by, updated_by
  ) values (
    tenant, norm_slug, btrim(p_name), p_trigger_kind, p_channel_kind, norm_line, p_steps, p_active, p_filter, viewer, viewer
  )
  on conflict (company_id, slug) do update set
    name = excluded.name,
    trigger_kind = excluded.trigger_kind,
    channel_kind = excluded.channel_kind,
    line_key = excluded.line_key,
    steps = excluded.steps,
    active = excluded.active,
    trigger_filter = excluded.trigger_filter,
    updated_by = viewer,
    updated_at = clock_timestamp()
  where not weft.conversation_sequences.historical
  returning id into seq_id;
  if not found then raise exception 'reserved historical slug' using errcode = '22023'; end if;
  return seq_id;
end $$;

revoke all on function weft.conversation_sequence_save(uuid,text,text,text,text,text,jsonb,boolean,jsonb) from public;
grant execute on function weft.conversation_sequence_save(uuid,text,text,text,text,text,jsonb,boolean,jsonb) to weft_business;

drop function weft.conversation_sequences_list();
create function weft.conversation_sequences_list()
returns table(
  id uuid, slug text, name text, trigger_kind text,
  channel_kind text, line_key text, step_count integer, active boolean, trigger_filter jsonb
) language plpgsql stable security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  if not weft.conversations_enabled() then return; end if;
  return query
    select s.id, s.slug, s.name, s.trigger_kind, s.channel_kind, s.line_key, jsonb_array_length(s.steps), s.active, s.trigger_filter
    from weft.conversation_sequences s
    where s.company_id = tenant and not s.historical
      and exists(select from weft.person_bundles(viewer) b where b.resource='contact'
        and b.operation='update' and 'notes'=any(b.fields))
    order by s.name, s.id;
end $$;
revoke all on function weft.conversation_sequences_list() from public;
grant execute on function weft.conversation_sequences_list() to weft_business;

create or replace function weft.conversation_auto_enroll(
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
  attributes jsonb := weft.sequence_anchor(p_activity_id,p_after_sales_id);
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
       and (s.trigger_filter is null or attributes @> s.trigger_filter)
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
      next_due_at, enrolled_at, step_snapshot, name_snapshot, filter_snapshot
    ) values (
      tenant, seq.id, resolved_contact, p_activity_id, p_after_sales_id, assignee_id,
      seq.channel_kind, seq.line_key, p_trigger, p_anchor, 'active', 1,
      due_ts, clock_timestamp(), seq.steps, seq.name, seq.trigger_filter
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

create or replace function weft.conversation_recalculate_anchor(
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
  attributes jsonb := weft.sequence_anchor(p_activity_id,p_after_sales_id);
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

    if enr.filter_snapshot is not null and (attributes @> enr.filter_snapshot) is not true then
      update weft.conversation_sequence_enrollments
         set state='stopped_activity',stop_reason='filter_mismatch',next_due_at=null,
             revision=gen_random_uuid(),updated_at=clock_timestamp()
       where company_id=tenant and id=enr.id;
      perform weft.conversation_sequence_audit('core.conversations.sequence.stopped',enr.id);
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

create or replace function weft.conversation_activity_trigger() returns trigger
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
    if new.kind='task' and old.kind<>'task' then
      perform weft.conversation_stop_anchor(new.id,null,'appointment_cancelled');
    end if;
    if new.kind <> 'task' and (new.scheduled_at is distinct from old.scheduled_at or
        (new.kind is distinct from old.kind or new.sequence_metadata is distinct from old.sequence_metadata)) and not new.completed and new.outcome_code is null then
      perform weft.conversation_recalculate_anchor(new.id, null, new.scheduled_at, new.time_zone);
      if old.scheduled_at <= clock_timestamp() or
        (new.kind is distinct from old.kind or new.sequence_metadata is distinct from old.sequence_metadata) then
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

drop trigger conversation_activity_update on weft.activities;
create trigger conversation_activity_update
  after update of kind, sequence_metadata, scheduled_at, completed, outcome_code on weft.activities
  for each row execute function weft.conversation_activity_trigger();

create or replace function weft.conversation_after_sales_trigger() returns trigger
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
    if old.state = 'scheduled' and (old.appointment is distinct from new.appointment or
        (new.kind is distinct from old.kind or new.sequence_metadata is distinct from old.sequence_metadata)) then
      perform weft.conversation_recalculate_anchor(null, new.id, new.appointment, zone);
      if old.appointment <= clock_timestamp() or
        (new.kind is distinct from old.kind or new.sequence_metadata is distinct from old.sequence_metadata) then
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

drop trigger conversation_after_sales_change on weft.after_sales;
create trigger conversation_after_sales_change
  after update of kind, sequence_metadata, state, appointment on weft.after_sales
  for each row execute function weft.conversation_after_sales_trigger();

