-- SPDX-License-Identifier: AGPL-3.0-only
-- A call or an appointment is moved, cancelled or closed with an outcome on its own row, and
-- each change can be undone. The change of a task (0019) stays as it is: its history, its 365
-- days, its erasure and its export now hold these changes too.

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team,assistant)
  values('core.contact.appointment_changed',1,'contact','{}',365,'contact','update','{activities}',true,'exposed');

alter table weft.conversation_sequence_enrollments
  drop constraint conversation_sequence_enrollments_stop_reason_check,
  add constraint conversation_sequence_enrollments_stop_reason_check check(stop_reason in(
    'appointment_passed','steps_expired','duplicate_enrollment','activity_cancelled','appointment_cancelled',
    'appointment_unscheduled','activity_completed','activity_reopened','contact_not_visible','contact_merged',
    'filter_mismatch'));

-- What a person must still be able to do on this row, beside the grant on its contact.
create function weft.appointment_writable(p_person uuid,a weft.activities) returns boolean
language sql stable set search_path='' as $$
  select a.kind in('call','meeting') and weft.task_origin_writable(p_person,a.company_id,a.contact_id,a.origin_id)
    and weft.activity_origin_visible(p_person,a) and weft.subjects_visible(p_person,'activity',a.id,true)
$$;

-- What a page saw. It follows the content, because Google, a hand-over and a merge change the row
-- without a call of 0154, and the last change, so that a time that comes back is not the same page.
create function weft.appointment_revision(a weft.activities) returns uuid
language sql stable set search_path='' as $$
  select md5(jsonb_build_array(a.id,a.contact_id,a.kind,a.title,a.assignee,extract(epoch from a.scheduled_at),
    a.time_zone,a.outcome_code,a.calendar_cancelled,(select h.id from weft.task_changes h
      where h.company_id=a.company_id and h.task_id=a.id order by h.seq desc limit 1))::text)::uuid
$$;

do $$
declare c record; body text;
begin
  for c in select * from(values
    ('history_fact_visible_s20(uuid,text,uuid,text[],weft.audit_facts,boolean)',
      'when ''core.contact.task_changed'' then','when ''core.contact.task_changed'',''core.contact.appointment_changed'' then'),
    ('capture_history_inverse()',
      'when ''core.contact.task_changed'' then','when ''core.contact.task_changed'',''core.contact.appointment_changed'' then'),
    ('history_inverse_s19(uuid,weft.audit_facts)',
      'when ''core.contact.task_changed'' then','when ''core.contact.task_changed'',''core.contact.appointment_changed'' then'),
    ('history_inverse_s19(uuid,weft.audit_facts)',
      'if active_task.id is not null and active_task.contact_id <> target then return null; end if;',
      'if active_task.id is not null and active_task.contact_id <> target then return null; end if;
        if f.action_id=''core.contact.appointment_changed'' and weft.appointment_writable(p_person,active_task) is not true
          then return null; end if;'),
    ('history_inverse_s19(uuid,weft.audit_facts)','action := ''core.contact.task_changed'';','action := f.action_id;'),
    ('assistant_write(text,uuid,uuid)',
      'when ''core.contact.task_changed'' then ''contact.task_change''',
      'when ''core.contact.task_changed'' then ''contact.task_change''
      when ''core.contact.appointment_changed'' then ''contact.appointment_change'''),
    ('person_request(uuid,text)','''calendarCancelled'',a.calendar_cancelled,',
      '''calendarCancelled'',a.calendar_cancelled,''outcome'',(select jsonb_build_object(''it'',g.it,''en'',g.en)
        from weft.agenda_settings g where g.company_id=a.company_id and g.code=a.outcome_code order by g.seq desc limit 1),'),
    ('person_request(uuid,text)','''completed'',before_row->''completed'',',
      '''completed'',before_row->''completed'',''calendarCancelled'',before_row->''calendar_cancelled'',
      ''outcome'',before_row->''outcome_code'','),
    -- An assistant reads the revision and the outcomes where it reads those of a task.
    ('activity_projection(weft.activities,uuid,text)','''{"cancelled":true}''::jsonb end',
      '''{"cancelled":true}''::jsonb end || case when p_activity.kind<>''task'' and p_activity.outcome_code is null
        and not p_activity.calendar_cancelled
      then jsonb_build_object(''revision'',weft.appointment_revision(p_activity)) else ''{}''::jsonb end'),
    ('contact_activities_for(uuid,uuid,text)','''canAdd'', can_add,','''canAdd'', can_add, ''outcomes'', case when can_add then
        (select coalesce(jsonb_agg(jsonb_build_object(''code'',o.code,''it'',o.it,''en'',o.en) order by o.code),''[]'') from (
          select distinct on(g.code) g.* from weft.agenda_settings g where g.company_id=company and g.code is not null
           order by g.code,g.seq desc) o where o.active) end,'),
    ('conversation_activity_trigger()','if (not old.completed and new.completed) or',
      'if old.outcome_code is not null and new.outcome_code is null then perform weft.appointment_reopened(new); end if;
    if (not old.completed and new.completed) or'),
    ('conversation_activity_trigger()','perform weft.conversation_stop_anchor(new.id, null, ''activity_completed'');',
      'perform weft.appointment_closing(new);
      perform weft.conversation_stop_anchor(new.id, null, ''activity_completed'');'),
    ('web_reminder_trigger()','perform weft.web_reminder_track(new.id,null); end if;',
      'perform weft.web_reminder_track(new.id,null); perform weft.web_reminder_settle(new.id); end if;'),
    -- A time that comes back needs a message of its own, when the first was stopped or when the
    -- customer heard another time after it.
    ('web_reminder_step(uuid,timestamp with time zone)','insert into weft.conversation_messages(',
      'select key||coalesce('':''||nullif(count(*),0),'''') into key from weft.conversation_messages
 where company_id=tenant and web_enrollment=e.id and starts_with(client_key,key) and (delivery_status=''failed''
   or e.activity_id is not null and id is distinct from (weft.appointment_reminded(tenant,e.activity_id)).id);
 insert into weft.conversation_messages(')
  ) x(fn,was,now) loop
    body:=pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if length(body)-length(replace(body,c.was,''))<>length(c.was) then
      raise exception 'unexpected definition of %: %',c.fn,c.was;
    end if;
    execute replace(body,c.was,c.now);
  end loop;
end $$;

-- The last reminder that left for the customer, automatic. Nobody can call it back.
create function weft.appointment_reminded(p_company uuid,p_activity uuid) returns weft.conversation_messages
language sql stable set search_path='' as $$
  select m from weft.conversation_sequence_enrollments e
    join weft.conversation_messages m on m.company_id=e.company_id and m.web_enrollment=e.id
   where e.company_id=p_company and e.activity_id=p_activity
     and m.delivery_status in('sent','delivered','read','uncertain')
   order by m.sent_at desc,m.id limit 1
$$;

-- The customer already has the right time, after a move and its undo: no second reminder.
create function weft.web_reminder_settle(p_activity uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); m weft.conversation_messages:=weft.appointment_reminded(tenant,p_activity);
begin
  if m.id is null then return; end if;
  update weft.conversation_sequence_enrollments e set web_message=m.id,web_at=e.anchor_at,next_due_at=null,
    state=case when m.delivery_status='uncertain' then 'paused' else 'completed' end,
    uncertain_step=case when m.delivery_status='uncertain' then 1 end,
    last_error=case when m.delivery_status='uncertain' then 'uncertain_step' end,
    web_reason=case when m.delivery_status='uncertain' then 'uncertain' end,
    last_sent_at=m.sent_at,revision=gen_random_uuid(),updated_at=clock_timestamp()
  where e.company_id=tenant and e.id=m.web_enrollment and e.state='active' and e.web_message is distinct from m.id
    and e.anchor_at=(m.web_appointment->>'at')::timestamptz;
end $$;

-- The messages before an appointment that is open again: an undone cancellation or outcome, or a
-- new time after one in the past.
create function weft.appointment_resume(a weft.activities) returns void
language plpgsql set search_path='' as $$
declare past boolean:=a.scheduled_at<=clock_timestamp();
begin
  update weft.conversation_sequence_enrollments set
    state=case when past then 'stopped_activity' when paused_before_cancel then 'paused' else 'active' end,
    stop_reason=case when past then 'appointment_passed' end,next_due_at=case when not past then a.scheduled_at end,
    paused_before_cancel=false,revision=gen_random_uuid(),updated_at=clock_timestamp()
  where company_id=a.company_id and activity_id=a.id and state='stopped_activity'
    and stop_reason in('activity_cancelled','activity_completed','appointment_passed')
    and trigger_kind='before_appointment' and not imported;
  perform weft.conversation_recalculate_anchor(a.id,null,a.scheduled_at,a.time_zone);
  perform weft.conversation_auto_enroll('before_appointment',a.contact_id,a.scheduled_at,a.time_zone,a.id,null);
end $$;

create or replace function weft.activity_cancel_change() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.calendar_cancelled then
    update weft.conversation_sequence_enrollments set paused_before_cancel=(state='paused')
      where company_id=new.company_id and activity_id=new.id and state in('active','paused') and not imported
        and trigger_kind='before_appointment';
    perform weft.conversation_stop_anchor(new.id,null,'activity_cancelled');
  elsif new.kind in('meeting','call') and not new.completed and new.outcome_code is null and new.receipt_id is null then
    perform weft.appointment_resume(new);
  end if;
  return new;
end $$;

-- An outcome arrives. The follow-up messages that an undo stopped go on from where they were.
create function weft.appointment_closing(a weft.activities) returns void
language plpgsql set search_path='' as $$
declare e record; step jsonb; instant timestamptz:=clock_timestamp();
begin
  for e in select x.* from weft.conversation_sequence_enrollments x where x.company_id=a.company_id and x.activity_id=a.id
      and x.trigger_kind='after_activity' and x.state='stopped_activity' and x.stop_reason='activity_reopened'
      and not exists(select from weft.conversation_sequence_enrollments o where o.company_id=x.company_id
        and o.sequence_id=x.sequence_id and o.contact_id=x.contact_id and o.state in('active','paused')) loop
    step:=e.step_snapshot->(e.current_step-1);
    update weft.conversation_sequence_enrollments set state=case when paused_before_cancel then 'paused' else 'active' end,
      paused_before_cancel=false,stop_reason=null,anchor_at=instant,
      next_due_at=weft.conversation_sequence_due(instant,(step->>'delayMinutes')::integer,step->>'sendHourLocal',
        step->>'sendHourUtc',weft.conversation_team_zone(weft.conversation_contact(e.contact_id),a.time_zone),'after'),
      revision=gen_random_uuid(),updated_at=instant where company_id=e.company_id and id=e.id and state='stopped_activity';
    if found then perform weft.conversation_sequence_audit('core.conversations.sequence.recalculated',e.id); end if;
  end loop;
end $$;

-- An outcome is undone. What it started and has not left yet stops; the reminder comes back.
create function weft.appointment_reopened(a weft.activities) returns void
language plpgsql set search_path='' as $$
declare e uuid;
begin
  for e in update weft.conversation_sequence_enrollments set paused_before_cancel=(state='paused'),state='stopped_activity',
      stop_reason='activity_reopened',next_due_at=null,revision=gen_random_uuid(),updated_at=clock_timestamp()
    where company_id=a.company_id and activity_id=a.id and trigger_kind='after_activity' and not imported
      and state in('active','paused') returning id loop
    perform weft.conversation_sequence_audit('core.conversations.sequence.stopped',e);
  end loop;
  delete from weft.activity_completion_events where company_id=a.company_id and activity_id=a.id
    and source_kind='activity_outcome';
  if weft.activity_live(a) then perform weft.appointment_resume(a); end if;
end $$;

-- Google Calendar looks again at once. An event born there that Weft had let go is followed
-- again when its appointment comes back, or the calendar would hold it twice.
create function weft.appointment_calendar(a weft.activities,p_back boolean) returns void
language sql set search_path='' as $$
  update weft.calendar_accounts c set version=gen_random_uuid(),due=case when failures=0 then now() else due end,
    links=case when p_back and not exists(select from jsonb_each(c.links) l where l.value->>'item'=a.id::text
        and (l.value->>'external')::boolean is not true and l.value->>'state' is distinct from 'retired')
      then (select coalesce(jsonb_object_agg(l.key,case when l.value->>'item'=a.id::text
        and (l.value->>'external')::boolean and l.value->>'state'='retired' then l.value-'state' else l.value end),'{}')
        from jsonb_each(c.links) l) else c.links end
  where c.company_id=a.company_id and c.person=a.assignee and c.sealed is not null
$$;

create function weft.contact_change_appointment(p_call uuid,p_contact uuid,p_operation text,p_activity uuid,
  p_revision uuid,p_local text,p_outcome text)
returns text[] language plpgsql security definer set search_path='' set timezone='UTC' as $$
declare
  company uuid:=weft.team_effect(p_call,'core.contact.appointment_changed','contact',p_contact);
  person uuid:=weft.require_full_person();
  change weft.task_changes; prior weft.activities; replacement weft.activities;
  target uuid:=p_activity; inverse text[]:=array[p_call::text,p_operation];
begin
  if p_revision is null or p_operation is null or p_operation not in('move','cancel','close','undo')
    or (p_operation='undo')<>(p_activity is null) or (p_operation='move')<>(p_local is not null)
    or (p_operation='close')<>(p_outcome is not null) then
    raise exception 'activity target denied' using errcode='42501';
  end if;
  if p_operation='undo' then
    select h.* into change from weft.task_changes h where h.company_id=company and h.id=p_revision
      and h.contact_id=p_contact and h.before_row is not null and h.expires_at>clock_timestamp();
    target:=change.task_id;
  end if;
  -- The team lock of the call serializes the changes, the merges, Google and the reminders.
  select a.* into prior from weft.activities a where a.company_id=company and a.id=target and a.contact_id=p_contact;
  if prior.id is null or weft.appointment_writable(person,prior) is not true then
    raise exception 'activity target denied' using errcode='42501';
  end if;
  -- Somebody else was faster, or this is the same request again.
  if (case when p_operation='undo' then not weft.history_task_matches(company,p_revision,target,null)
    else weft.appointment_revision(prior)<>p_revision or prior.outcome_code is not null or prior.calendar_cancelled end) then
    raise exception 'stale appointment' using errcode='55000';
  end if;
  replacement:=prior;
  if p_operation='undo' then
    replacement:=jsonb_populate_record(null::weft.activities,change.before_row);
  elsif p_operation='move' then
    replacement.scheduled_local:=weft.activity_wall_time(p_local);
    replacement.scheduled_at:=weft.activity_instant(replacement.scheduled_local,prior.time_zone);
    if replacement.scheduled_at is null then raise exception 'local time does not exist' using errcode='22008'; end if;
  elsif p_operation='cancel' then
    replacement.calendar_cancelled:=true;
  else
    if (select g.active from weft.agenda_settings g where g.company_id=company and g.code=p_outcome
      order by g.seq desc limit 1) is not true then raise exception 'unknown outcome' using errcode='22023'; end if;
    replacement.outcome_code:=p_outcome;
  end if;
  insert into weft.task_changes(company_id,id,task_id,contact_id,origin_id,before_row,expires_at)
    select company,p_call,target,p_contact,prior.origin_id,to_jsonb(prior),
      ((now() at time zone 'UTC')+make_interval(days=>a.keep_days)) at time zone 'UTC'
    from weft_meta.actions a where a.action_id='core.contact.appointment_changed' and a.action_version=1;
  -- A message in the queue never leaves with what was true before this change.
  update weft.conversation_messages m set delivery_status='failed',web_failure='blocked'
    from weft.conversation_sequence_enrollments e where e.company_id=company and e.activity_id=target
      and m.company_id=company and m.id=e.web_message and m.delivery_status='queued';
  -- A message that a person paused stays paused when the appointment comes back.
  update weft.conversation_sequence_enrollments set paused_before_cancel=(state='paused')
    where company_id=company and activity_id=target and state in('active','paused') and not imported
      and trigger_kind='before_appointment';
  update weft.activities a set scheduled_local=replacement.scheduled_local,scheduled_at=replacement.scheduled_at,
    outcome_code=replacement.outcome_code,calendar_cancelled=replacement.calendar_cancelled
    where a.company_id=company and a.id=target;
  if replacement.scheduled_at<=clock_timestamp() then
    perform weft.conversation_stop_anchor(target,null,'appointment_passed');
  elsif prior.scheduled_at<=clock_timestamp() and replacement.outcome_code is null
    and not replacement.calendar_cancelled then
    perform weft.appointment_resume(replacement);
  end if;
  perform weft.appointment_calendar(prior,p_operation='undo');
  update weft.team_effects e set previous=inverse where e.id=p_call;
  return inverse;
end $$;

-- What the reader may do on these calls and appointments, and what Weft cannot take back.
create function weft.appointment_changes_for(p_ids uuid[]) returns jsonb
language sql stable security definer set search_path='' as $$
  with me as materialized (select weft.require_company() as company,weft.require_full_person() as person),
  wanted as materialized (
    select a from me join weft.activities a on a.company_id=me.company
     where a.id=any(p_ids[1:200]) and a.kind in('call','meeting')),
  contacts as materialized (
    select c.id from me join weft.contacts c on c.company_id=me.company
     where c.id in(select (w.a).contact_id from wanted w) and c.merged_into is null and c.erased_at is null
       and 'activities'=any(weft.visible_fields(me.person,'contact',c.id,array[c.site_id],c.assignee))
       and weft.grant_covers(me.person,'contact','update','{activities}',c.id,array[c.site_id],c.assignee)),
  born as materialized (
    select distinct l.value->>'item' as item from me join weft.calendar_accounts k on k.company_id=me.company
      cross join lateral jsonb_each(k.links) l
     where k.sealed is not null and k.person in(select (w.a).assignee from wanted w)
       and (l.value->>'external')::boolean)
  select coalesce(jsonb_object_agg((w.a).id,jsonb_strip_nulls(jsonb_build_object(
    'undo',case when (w.a).outcome_code is not null or (w.a).calendar_cancelled then h.id end,
    'google',case when b.item is not null then true end,
    'reminded',case when (r.m).id is not null and ((w.a).calendar_cancelled
        or ((r.m).web_appointment->>'at')::timestamptz<>(w.a).scheduled_at)
      and ((r.m).web_appointment->>'at')::timestamptz>statement_timestamp() then true end))),'{}')
  from me cross join wanted w join contacts c on c.id=(w.a).contact_id
    left join born b on b.item=(w.a).id::text
    left join lateral (select x.id from weft.task_changes x where x.company_id=me.company and x.task_id=(w.a).id
      and x.contact_id=(w.a).contact_id and x.before_row is not null and x.expires_at>statement_timestamp()
      and weft.history_task_matches(me.company,x.id,(w.a).id,null) order by x.seq desc limit 1) h on true
    left join lateral (select weft.appointment_reminded(me.company,(w.a).id) as m offset 0) r on true
  where weft.appointment_writable(me.person,w.a)
$$;

revoke all on function weft.appointment_writable(uuid,weft.activities),weft.appointment_revision(weft.activities),
  weft.appointment_reminded(uuid,uuid),weft.web_reminder_settle(uuid),weft.appointment_resume(weft.activities),
  weft.appointment_closing(weft.activities),weft.appointment_reopened(weft.activities),
  weft.appointment_calendar(weft.activities,boolean),
  weft.contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text),weft.appointment_changes_for(uuid[]) from public;
grant execute on function weft.contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text),
  weft.appointment_changes_for(uuid[]) to weft_business;
grant execute on function weft.contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text) to weft_assistant;
