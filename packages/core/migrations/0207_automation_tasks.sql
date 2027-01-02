-- SPDX-License-Identifier: AGPL-3.0-only
-- Keep the 0072 row, including its cursor, and the 0205 revision stream.
-- A plugin rule still needs both references. A task has neither.
alter table weft.automation_rules
  alter column installation drop not null,
  alter column plugin_revision drop not null,
  add constraint automation_binding check (
    (installation is not null and plugin_revision is not null) or
    (installation is null and plugin_revision is null and action_ref='core.contact.activity_added@1'
      and resource='activities' and trigger_ref='core.contact.status_changed@1'
      and value->>'kind' is not distinct from 'task'));

-- A pending revision can run under a successor. For native attempts record
-- that person with the occurrence. A success shares its ID with the fact.
alter table weft.automation_results
  add column acting_for uuid,
  add column assignee_refused boolean;
create unique index automation_task_once on weft.automation_results(company_id,rule_id,occurrence)
  where acting_for is not null and outcome='saved';

update weft_meta.actions set allow_system='{automation}'
  where action_id='core.contact.activity_added' and action_version=1;

-- Use the current action's grant on the live contact, including the read
-- mask. Neither a plugin grant nor write access to notes covers a task.
create function weft.activity_allowed(person uuid, contact uuid) returns boolean
language sql stable set search_path='' as $$
  select exists (
    select from weft.contacts c join weft_auth.users u on u.id=person
      cross join weft_meta.actions a
    where c.company_id=weft.require_company() and c.id=contact and c.merged_into is null
      and c.erased_at is null and u.deactivated_at is null
      and a.action_id='core.contact.activity_added' and a.action_version=1 and not a.historical
      and a.target_kind='contact' and a.grant_resource='contact' and a.grant_operation='update'
      and weft.visible_fields(person,'contact',c.id,array[c.site_id],c.assignee) @> a.grant_fields
      and weft.grant_covers(person,a.grant_resource,a.grant_operation,a.grant_fields,
        c.id,array[c.site_id],c.assignee))
$$;
revoke all on function weft.activity_allowed(uuid,uuid) from public;

-- Both entry points admit their own attempt. Only the interactive one
-- accepts arguments from a caller. The private action body is shared.
create function weft.apply_contact_activity(
  person uuid, p_call uuid, p_contact uuid, p_kind text, p_title text, p_local text, p_assignee uuid
) returns void language plpgsql volatile set search_path='' as $$
declare
  company uuid := weft.require_company();
  zone text;
  local_time timestamp;
  instant timestamptz;
  assignee uuid := coalesce(p_assignee, person);
begin
  if p_kind is null or p_kind='task' and (p_assignee is null
      or not weft.activity_allowed(person,p_contact)
      or not weft.activity_assignee_allowed(person,assignee)) then
    raise exception 'activity target denied' using errcode='42501';
  end if;
  if not weft.activity_assignee_allowed(person,assignee) then
    raise exception 'the colleague cannot follow it' using errcode='55006';
  end if;
  select coalesce(s.time_zone,co.time_zone) into strict zone
    from weft.contacts c
    join weft.sites s on s.company_id=c.company_id and s.id=c.site_id
    join weft.companies co on co.id=c.company_id
    where c.company_id=company and c.id=p_contact;
  local_time := weft.activity_wall_time(p_local);
  instant := weft.activity_instant(local_time,zone);
  if instant is null then
    raise exception 'local time does not exist' using errcode='22008';
  end if;
  insert into weft.activities
    (company_id,id,contact_id,origin_id,kind,title,assignee,created_by,scheduled_at,scheduled_local,time_zone)
    values(company,p_call,p_contact,p_contact,p_kind,weft.activity_title(p_title),assignee,person,
      instant,local_time,zone);
  if p_kind<>'task' and weft.appointment_receiver_allowed(person,assignee,
      (select a from weft.activities a where a.company_id=company and a.id=p_call)) is not true then
    raise exception 'the colleague cannot follow it' using errcode='55006';
  end if;
end $$;
revoke all on function weft.apply_contact_activity(uuid,uuid,uuid,text,text,text,uuid) from public;

create or replace function weft.contact_add_activity(
  p_call uuid, p_contact uuid, p_kind text, p_title text, p_local text, p_assignee uuid
) returns void language plpgsql volatile security definer set search_path='' as $$
begin
  perform weft.team_effect(p_call,'core.contact.activity_added','contact',p_contact);
  perform weft.apply_contact_activity(weft.require_full_person(),p_call,p_contact,p_kind,p_title,p_local,p_assignee);
end $$;

-- Catalog entries have no payload. On a preview, save and run validate
-- the whole task, including the assignee and gaps in the site's clock.
create function weft.automation_task_valid(person uuid, contact uuid, title text, data jsonb)
returns boolean language plpgsql stable set search_path='' as $$
declare zone text;
begin
  if jsonb_typeof(data) is distinct from 'object' then return false; end if;
  if data - array['kind','localTime','assignee'] <> '{}'
     or data->>'kind' is distinct from 'task'
     or jsonb_typeof(data->'assignee') is distinct from 'string'
     or jsonb_typeof(data->'localTime') is distinct from 'string'
     or title is null or title<>weft.activity_title(title) or octet_length(title)>256
     or length(title)+length(regexp_replace(title,U&'[^\+010000-\+10FFFF]','','g')) not between 1 and 200
     or not weft.activity_assignee_allowed(person,(data->>'assignee')::uuid) then return false; end if;
  select coalesce(s.time_zone,co.time_zone) into zone
    from weft.contacts c join weft.sites s on s.company_id=c.company_id and s.id=c.site_id
    join weft.companies co on co.id=c.company_id
    where c.company_id=weft.require_company() and c.id=contact;
  return weft.activity_instant(weft.activity_wall_time(data->>'localTime'),zone) is not null;
exception when data_exception then return false;
end $$;
revoke all on function weft.automation_task_valid(uuid,uuid,text,jsonb) from public;

create or replace function weft.automation_access(r weft.automation_rules, person uuid) returns boolean
language sql stable set search_path='' as $$
  select case when r.installation is null and r.action_ref='core.contact.activity_added@1' then
    r.trigger_ref='core.contact.status_changed@1' and r.resource='activities'
    and weft.activity_allowed(person,r.contact_id)
    and exists(select from weft.contacts c where c.id=r.contact_id and c.company_id=r.company_id
      and 'status'=any(weft.visible_fields(person,'contact',c.id,array[c.site_id],c.assignee)))
    and (r.value is null or weft.automation_task_valid(person,r.contact_id,r.label,r.value))
  else exists (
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
  ) end
$$;

-- Test the task separately from a plugin declaration. A missing plugin
-- must never turn a failed lookup into a native rule.
create function weft.automation_task_preview(p_token text, p_person uuid, p_contact uuid, p_title text, p_data jsonb)
returns boolean language plpgsql stable security definer set search_path='' as $$
begin
  if not exists(select from weft.automation_catalog(p_token,p_person,p_contact) c
      where c.plugin is null and c.action='core.contact.activity_added@1') then return false; end if;
  return weft.automation_task_valid(p_person,p_contact,p_title,p_data);
end $$;
revoke all on function weft.automation_task_preview(text,uuid,uuid,text,jsonb) from public;
grant execute on function weft.automation_task_preview(text,uuid,uuid,text,jsonb) to weft_business;

-- Keep the existing scheduler, pause gaps, revision selection, retry and
-- plugin write intact. Each edit must match exactly once in the old body.
do $$
declare patch record; body text;
begin
  for patch in select * from (values
    ('automation_catalog(text,uuid,uuid)', $old$  end loop;
end$old$, $new$  end loop;
  candidate.installation := null;
  candidate.plugin_revision := null;
  candidate.action_ref := 'core.contact.activity_added@1';
  candidate.resource := 'activities';
  candidate.trigger_ref := 'core.contact.status_changed@1';
  if weft.automation_access(candidate,p_person) then
    plugin := null;
    "pluginRevision" := null;
    action := candidate.action_ref;
    resource := candidate.resource;
    trigger := candidate.trigger_ref;
    return next;
  end if;
end$new$),
    ('automation_list()', $old$'enabled',p.state='enabled'$old$,
      $new$'enabled',r.installation is null or p.state='enabled'$new$),
    ('automation_list()', 'join weft.plugins p on p.id=r.installation',
      'left join weft.plugins p on p.id=r.installation'),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$e.key<>'value' and$old$,
      $new$e.key<>'value' and not (e.key='plugin' and e.value='null'::jsonb) and$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)',
      $old$    select p.id into r.installation from weft.plugins p where p.plugin_id=definition->>'plugin';$old$,
      $new$    if definition->'plugin'='null'::jsonb then
      if r.action_ref<>'core.contact.activity_added@1' or r.resource<>'activities'
        or r.trigger_ref<>'core.contact.status_changed@1' then return null; end if;
    else
      select p.id into r.installation from weft.plugins p where p.plugin_id=definition->>'plugin';
      if not found then return null; end if;
    end if;$new$),
    -- A paused task can lose its author and assignee together. Its owner
    -- must still pass the edit check. Resuming checks the chosen author.
    ('automation_change(text,jsonb,uuid,uuid,uuid)',
      'if not weft.automation_declared(r) or not weft.automation_access(r,r.author)',
      $new$if (r.installation is not null and not weft.automation_declared(r))
       or (not (r.installation is null and r.paused and op='edit')
           and not weft.automation_access(r,r.author))$new$),
    -- Only an explicit resume can approve a replacement for a refused
    -- assignee. Pin that occurrence to the resume snapshot, even if the
    -- owner edited before the refusal or edits again after the resume.
    ('automation_change(text,jsonb,uuid,uuid,uuid)', 'retry_from bigint;',
      'retry_from bigint; retry_occurrence text;'),
    ('automation_change(text,jsonb,uuid,uuid,uuid)',
      $old$  if op<>'edit' then r.paused := op='pause'; end if;$old$,
      $new$  if r.installation is null and op='assign' and r.paused and r.last_result='access' then
    select h.occurrence into retry_occurrence from weft.automation_results h
      join weft.automation_revisions failed on failed.company_id=h.company_id
        and failed.rule_id=h.rule_id and failed.number=h.number
      where h.company_id=r.company_id and h.rule_id=r.id and h.at_time=r.last_at
        and h.assignee_refused and h.paused_seq=retry_from
        -- The former author may simply have lost visibility of a valid colleague.
        and not weft.activity_assignee_allowed(r.author,(failed.definition#>>'{value,assignee}')::uuid)
        and (failed.definition#>>'{value,assignee}')::uuid<>(r.value->>'assignee')::uuid;
  end if;
  if op<>'edit' then r.paused := op='pause'; end if;$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)',
      $old$pg_catalog.to_jsonb(r) - array['last_seq','next_due','last_result','last_at'],boundary$old$,
      $new$(pg_catalog.to_jsonb(r) - array['last_seq','next_due','last_result','last_at'])
      || case when r.installation is null then jsonb_build_object('saved_by',person,'operation',op,'saved_at',start_at)
              else '{}'::jsonb end
      || case when retry_occurrence is not null then jsonb_build_object('retry_occurrence',retry_occurrence)
              else '{}'::jsonb end,boundary$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)',
      $old$  perform weft.plugin_fact(r.installation,'automation_changed',person,
    array[op,r.id::text,prior::text,r.author::text,edition::text]);$old$,
      $new$  if r.installation is not null then
    perform weft.plugin_fact(r.installation,'automation_changed',person,
      array[op,r.id::text,prior::text,r.author::text,edition::text]);
  end if;$new$),
    ('automation_run()', 'and v.after_seq<event_seq',
      $new$and (v.after_seq<event_seq
          or (r.installation is null and v.definition->>'retry_occurrence'=event_seq::text))$new$),
    ('automation_run()', 'elsif not weft.automation_declared(r) then',
      'elsif r.installation is not null and not weft.automation_declared(r) then'),
    ('automation_run()', $old$    else
      record_key :=$old$, $new$    elsif r.installation is null then
      -- Only this worker chooses the principal and arguments, under the
      -- team and rule locks. No session or grant is issued to the worker.
      perform weft.open_action_attempt(receipt,'system','automation','cli',
        'core.contact.activity_added',1,'contact',r.contact_id,'automation',30);
      perform weft.team_effect_begin(a) from weft.action_attempts a
        where a.company_id=company and a.id=receipt;
      perform weft.apply_contact_activity(r.author,receipt,r.contact_id,'task',r.label,
        r.value->>'localTime',(r.value->>'assignee')::uuid);
      -- The interactive trigger requires a session proof. This worker
      -- has none, so use the same notification policy with the live author.
      perform weft.notify_task_assigned(a,r.author) from weft.activities a
        where a.company_id=company and a.id=receipt and weft.proven_person() is null
          and not weft.contact_handover_running(a.contact_id);
      perform weft.write_action_fact(receipt,'succeeded','system','automation','cli',
        'core.contact.activity_added',1,'contact',r.contact_id,null);
      perform weft.close_attempt_row(receipt);
      result := 'saved';
    else
      record_key :=$new$),
    ('automation_run()', 'occurrence,id,paused_version,paused_seq)',
      'occurrence,id,paused_version,paused_seq,acting_for,assignee_refused)'),
    ('automation_run()', 'then head_number end,pause_seq);',
      $new$then head_number end,pause_seq,case when r.installation is null then r.author end,
        case when r.installation is null and result='access' and event_seq is not null then
          not weft.activity_assignee_allowed(r.author,(r.value->>'assignee')::uuid) end);$new$),
    -- Tasks and their templates belong to the contact itself. Only plugin
    -- payloads have a declaration to collect in a plugin erasure request.
    ('person_records(uuid[])', 'from weft.automation_rules r
    where r.company_id', 'from weft.automation_rules r
    where r.installation is not null and r.company_id'),
    ('rights_modules(uuid)', 'from weft.automation_rules where contact_id=$1',
      'from weft.automation_rules where installation is not null and contact_id=$1'),
    ('erase_subject_before_purpose(uuid)', 'delete from weft.activities where company_id=tenant and contact_id=p_subject;',
      'delete from weft.automation_rules where company_id=tenant and contact_id=p_subject and installation is null;
  delete from weft.activities where company_id=tenant and contact_id=p_subject;')
  ) changes(signature, old_part, new_part) loop
    body := pg_get_functiondef(('weft.'||patch.signature)::regprocedure);
    if cardinality(string_to_array(body,patch.old_part))<>2 then
      raise exception 'unexpected definition of %',patch.signature;
    end if;
    execute replace(body,patch.old_part,patch.new_part);
  end loop;
end $$;
