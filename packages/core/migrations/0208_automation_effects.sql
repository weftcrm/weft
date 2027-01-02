-- SPDX-License-Identifier: AGPL-3.0-only
-- Preserve 0207's queue, task binding and plugin limits. A team value is
-- JSON text measured by record_contract_json, including escaped input.
alter table weft.automation_rules
  drop constraint automation_binding,
  add constraint automation_binding check (
    (installation is not null and plugin_revision is not null) or
    (installation is null and plugin_revision is null and trigger_ref='core.contact.status_changed@1'
      and ((action_ref='core.contact.activity_added@1' and resource='activities'
             and value->>'kind' is not distinct from 'task')
        or (action_ref='core.contact.status_notified@1' and resource='notifications')
        or (action_ref='core.contact.custom_value_changed@1' and resource='custom_fields')))),
  drop constraint automation_rules_value_check,
  add constraint automation_rules_value_check check (
    case when installation is null and action_ref='core.contact.custom_value_changed@1'
      then jsonb_typeof(value->'value') is not distinct from 'string' and octet_length(value->>'value')<=262144
      else octet_length(value::text)<=8192 and pg_column_size(value)<=16384 end);

-- Find the last event across all contacts without scanning the history.
create index automation_status_boundary on weft.contact_status_changes(company_id,seq);

do $$
declare body text := pg_get_constraintdef((select oid from pg_constraint
  where conname='notifications_kind' and conrelid='weft.notifications'::regclass));
begin
  if strpos(body,'''sales_review_due''::text')=0 then raise exception 'missing notice kinds'; end if;
  alter table weft.notifications drop constraint notifications_kind;
  execute 'alter table weft.notifications add constraint notifications_kind '
    || replace(body,'''sales_review_due''::text','''sales_review_due''::text, ''contact_status''::text');
end $$;

update weft_meta.actions set allow_system='{automation}'
  where action_id='core.contact.custom_value_changed' and action_version=1;
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,changes_team)
  values ('core.contact.status_notified',1,'contact','{automation}',true);

-- A bell row carries no contact text, status or message. Recheck even for
-- a previously visible notification and a direct POST with its UUID.
create function weft.status_readable(person uuid, contact uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.contacts c join weft_auth.users u on u.id=person
    where c.company_id=weft.require_company() and c.id=contact and c.merged_into is null
      and c.erased_at is null and u.deactivated_at is null
      and 'status'=any(weft.visible_fields(person,'contact',c.id,array[c.site_id],c.assignee)))
$$;
revoke all on function weft.status_readable(uuid,uuid) from public;

create function weft.notify_contact_status(receipt uuid, contact uuid, recipient_id uuid) returns void
language plpgsql set search_path='' as $$
declare company uuid := weft.require_company();
begin
  if not weft.status_readable(recipient_id,contact) then raise insufficient_privilege; end if;
  perform weft.notification_person_lock(company,recipient_id);
  insert into weft.notifications(company_id,id,recipient,kind,subject_id,in_bell,emailed)
    values(company,receipt,recipient_id,'contact_status',contact,true,false);
  delete from weft.notifications where company_id=company and id in (
    select n.id from weft.notifications n where n.company_id=company and n.recipient=recipient_id
      order by n.created_at desc,n.id desc offset (weft.notification_limits()->>'stored')::int);
end $$;
revoke all on function weft.notify_contact_status(uuid,uuid,uuid) from public;

-- Both entry points admit their own attempt and pass the live principal
-- to the 0198 writer. Only interactive calls may clear a value or undo.
create function weft.apply_contact_custom(viewer uuid,p_call uuid,p_action text,p_contact uuid,p_input jsonb,snapshot text[])
returns text[] language plpgsql volatile set search_path='' as $$
  declare
    company uuid := weft.require_company();

    fields text[];
    item weft.contact_custom_fields%rowtype;
    slot weft.contact_custom_values%rowtype;
    pinned weft.record_type_versions%rowtype;
    chosen_field uuid;
    new_data jsonb;
    error_hint text;
  begin
    if p_action not in ('core.contact.custom_value_changed','core.contact.private_custom_value_changed') then
      raise exception using errcode = '42501', message = 'contact custom fields denied';
    end if;

    chosen_field := case when snapshot is not null then snapshot[1]::uuid
      else weft.record_contract_uuid(p_input->'fieldId') end;
    fields := weft.contact_custom_mask(viewer,p_contact);
    select f.* into item from weft.contact_custom_fields f
      where f.company_id = company and f.id = chosen_field and f.grant_field = any(fields)
        and weft.contact_custom_action(f.grant_field) = p_action;
    if not found or not weft.contact_unique_writable(viewer,item.id,item.grant_field) then
      raise exception using errcode = '42501', message = 'contact custom fields denied';
    end if;
    select v.* into slot from weft.contact_custom_values v
      where v.company_id = company and v.contact_id = p_contact and v.field_id = item.id;
    if slot.version_id is null then
      select v.* into pinned from weft.record_types t join weft.record_type_versions v
        on v.company_id = t.company_id and v.id = weft.record_version_tip(t.id)
       where t.company_id = company and t.contact_custom;
    else
      select v.* into pinned from weft.record_type_versions v where v.company_id = company and v.id = slot.version_id;
    end if;
    if snapshot is not null then new_data := snapshot[2]::jsonb;
    elsif p_input->'clear' is distinct from 'true'::jsonb then
      new_data := weft.record_contract_json(p_input,'value','dataBytes');
    end if;
    if new_data is null and (weft.current_proof()).credential <> 'web' then
      raise exception 'assistant_excluded' using errcode = '42501';
    end if;
    -- The team lock is held and the field is readable. Writing the value that
    -- is already there loses nothing, so it is never a conflict.
    if p_input ? 'revision' and slot.data is distinct from new_data
      and p_input->>'revision' is distinct from
        weft.contact_custom_revision(pinned.schema->'properties'->item.key,slot.data) then
      raise exception using errcode = '22023', message = 'record_conflict';
    end if;
    if new_data is not null and weft.record_schema_matches(pinned.schema,jsonb_build_object(item.key,new_data)) is not true then
      raise exception using errcode = '22023', message = 'record_data';
    end if;
    if slot.data is not distinct from new_data then return null; end if;
    insert into weft.contact_custom_values (company_id,contact_id,field_id,version_id,data)
      values (company,p_contact,item.id,pinned.id,new_data)
      on conflict (company_id,contact_id,field_id) do update set data = excluded.data;
    snapshot := array[item.id::text,slot.data::text,weft.contact_custom_digest(pinned.id,new_data),new_data::text];
    update weft.team_effects e set previous = snapshot where e.id = p_call;
    return snapshot;
  exception when invalid_parameter_value then
    get stacked diagnostics error_hint = pg_exception_hint;
    if p_input ? 'sourceFact' and error_hint = 'record_duplicate' then
      raise exception using errcode = '42501', message = 'contact custom fields denied';
    end if;
    raise;
  end
  $$;
revoke all on function weft.apply_contact_custom(uuid,uuid,text,uuid,jsonb,text[]) from public;

create or replace function weft.contact_custom_write(p_call uuid,p_action text,p_contact uuid,p_input jsonb)
returns text[] language plpgsql volatile security definer set search_path='' as $$
declare
  viewer uuid;
  source weft.audit_facts%rowtype;
  snapshot text[];
begin
  perform weft.team_effect(p_call,p_action,'contact',p_contact);
  viewer := weft.require_full_person();
  if p_input ? 'sourceFact' then
    select f.* into source from weft.audit_facts f where f.company_id=weft.require_company()
      and f.id=weft.record_contract_uuid(p_input->'sourceFact')
      and f.action_id=p_action and f.target_id=p_contact;
    snapshot := weft.contact_custom_snapshot(viewer,source);
    if snapshot is null then raise exception using errcode='42501', message='contact custom fields denied'; end if;
  end if;
  return weft.apply_contact_custom(viewer,p_call,p_action,p_contact,p_input,snapshot);
end $$;

-- NULL data describes the catalog option. Resolve the published UUID in
-- this company. A pinned value must still satisfy the current definition.
create function weft.automation_effect_allowed(person uuid, contact uuid, action text, resource text, data jsonb)
returns boolean language plpgsql stable set search_path='' as $$
declare
  chosen uuid;
  proposed jsonb;
  notice boolean := action='core.contact.status_notified@1';
begin
  if not weft.status_readable(person,contact) or not exists(
    select from weft.contacts c cross join weft_meta.actions a
    where c.company_id=weft.require_company() and c.id=contact
      and a.action_id=case when notice then 'core.contact.status_changed' else 'core.contact.custom_value_changed' end
      and a.action_version=1 and not a.historical and a.target_kind='contact'
      and a.grant_resource='contact' and a.grant_operation='update'
      and a.grant_fields=case when notice then array['status'] else array['custom_fields'] end
      and (notice or 'custom_fields'=any(weft.contact_custom_read_fields(
        weft.visible_fields(person,'contact',c.id,array[c.site_id],c.assignee))))
      and weft.grant_covers(person,a.grant_resource,a.grant_operation,a.grant_fields,
        c.id,array[c.site_id],c.assignee)) then return false; end if;
  if data is not null and jsonb_typeof(data)<>'object' then return false; end if;
  if notice and resource='notifications' then
    return data is null or (data-'recipient'='{}' and data ? 'recipient'
      and weft.status_readable(weft.record_contract_uuid(data->'recipient'),contact));
  end if;
  if action is distinct from 'core.contact.custom_value_changed@1'
      or resource is distinct from 'custom_fields' then return false; end if;
  if data is not null then
    if data-array['fieldId','value']<>'{}' or not data ?& array['fieldId','value'] then return false; end if;
    chosen := weft.record_contract_uuid(data->'fieldId');
    proposed := weft.record_contract_json(data,'value','dataBytes');
  end if;
  return exists(
    select from weft.contact_custom_fields f
      join weft.record_types t on t.company_id=f.company_id and t.contact_custom
      join weft.record_type_versions live on live.company_id=t.company_id and live.id=weft.record_version_tip(t.id)
      left join weft.contact_custom_values slot on slot.company_id=f.company_id
        and slot.contact_id=contact and slot.field_id=f.id
      join weft.record_type_versions pinned on pinned.company_id=t.company_id and pinned.type_id=t.id
        and pinned.id=coalesce(slot.version_id,live.id)
    where f.company_id=weft.require_company() and f.grant_field='custom_fields'
      and live.schema->'properties' ? f.key and pinned.schema->'properties' ? f.key
      and weft.contact_unique_writable(person,f.id,f.grant_field)
      and (automation_effect_allowed.data is null or (f.id=chosen
        and weft.record_schema_matches(live.schema,jsonb_build_object(f.key,proposed))
        and weft.record_schema_matches(pinned.schema,jsonb_build_object(f.key,proposed)))));
exception when data_exception then return false;
end $$;
revoke all on function weft.automation_effect_allowed(uuid,uuid,text,text,jsonb) from public;

create function weft.automation_effect_preview(p_token text,p_person uuid,p_contact uuid,p_action text,p_resource text,p_data jsonb)
returns boolean language sql stable security definer set search_path='' as $$
  select p_data is not null and exists(
    select from weft.automation_catalog(p_token,p_person,p_contact) c
    where c.plugin is null and c.action=p_action and c.resource=p_resource
      and weft.automation_effect_allowed(p_person,p_contact,c.action,c.resource,p_data))
$$;
revoke all on function weft.automation_effect_preview(text,uuid,uuid,text,text,jsonb) from public;
grant execute on function weft.automation_effect_preview(text,uuid,uuid,text,text,jsonb) to weft_business;

-- Keep one scheduler, cursor, revision stream, pause gap and receipt.
-- Match every edit exactly once in the installed 0207 functions.
do $$
declare patch record; body text;
begin
  for patch in select * from (values
    -- A grant on this system-only action would also admit user attempts.
    -- Filter before pagination, including actor searches and history anchors.
    ('history_fact_visible(uuid,text,uuid,text[],weft.audit_facts,boolean)',
      '  return weft.history_visible_before_access(',
      $new$  if f.action_id='core.contact.status_notified' and ('status'=any(p_fields)) is not true
    then return false; end if;
  return weft.history_visible_before_access($new$),
    ('notification_visible(uuid,weft.notifications)', $old$select case when p_notification.kind='sales_review_due'$old$,
      $new$select case when p_notification.kind='contact_status' then
    p_person=p_notification.recipient and p_notification.company_id=weft.require_company()
    and weft.status_readable(p_person,p_notification.subject_id)
  when p_notification.kind='sales_review_due'$new$),
    ('notification_view(uuid,weft.notifications)', $old$p_notification.kind='sales_review_due'$old$,
      $new$p_notification.kind in ('sales_review_due','contact_status')$new$),
    ('notification_open(uuid)', '  update weft.notifications n set read_at',
      $new$  update weft.notifications n set read_at=coalesce(n.read_at,statement_timestamp())
    where n.company_id=weft.require_company() and n.id=$1 and n.kind='contact_status'
      and weft.notification_visible(person,n)
    returning n.subject_id into found_contact;
  if found then return found_contact; end if;
  update weft.notifications n set read_at$new$),
    ('erase_subject_before_purpose(uuid)', '  delete from weft.automation_rules',
      $new$  delete from weft.notifications where company_id=tenant and subject_id=p_subject and kind='contact_status';
  delete from weft.automation_rules$new$),
    ('automation_access(weft.automation_rules,uuid)', '  select case when r.installation is null',
      $new$  select case when r.installation is null and r.action_ref in
      ('core.contact.status_notified@1','core.contact.custom_value_changed@1') then
    r.trigger_ref='core.contact.status_changed@1'
    and weft.automation_effect_allowed(person,r.contact_id,r.action_ref,r.resource,r.value)
  when r.installation is null$new$),
    ('automation_catalog(text,uuid,uuid)', $old$  end if;
end$old$, $new$  end if;
  for candidate.action_ref,candidate.resource in values
    ('core.contact.status_notified@1','notifications'),
    ('core.contact.custom_value_changed@1','custom_fields') loop
    if weft.automation_access(candidate,p_person) then
      plugin := null;
      "pluginRevision" := null;
      action := candidate.action_ref;
      resource := candidate.resource;
      trigger := candidate.trigger_ref;
      return next;
    end if;
  end loop;
end$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)',
      $old$if r.action_ref<>'core.contact.activity_added@1' or r.resource<>'activities'$old$,
      $new$if (r.action_ref,r.resource) not in (('core.contact.activity_added@1','activities'),
          ('core.contact.status_notified@1','notifications'),('core.contact.custom_value_changed@1','custom_fields'))$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)',
      'if pg_catalog.octet_length(r.value::text) > 8192 or pg_catalog.pg_column_size(r.value) > 16384 then',
      $new$if not (definition->'plugin'='null'::jsonb and r.action_ref='core.contact.custom_value_changed@1')
       and (pg_catalog.octet_length(r.value::text)>8192 or pg_catalog.pg_column_size(r.value)>16384) then$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)',
      $old$or pg_catalog.octet_length((definition->'value')::text)>8192
        or pg_catalog.pg_column_size(definition->'value')>16384$old$,
      $new$or (not (r.installation is null and r.action_ref='core.contact.custom_value_changed@1')
          and (pg_catalog.octet_length((definition->'value')::text)>8192
            or pg_catalog.pg_column_size(definition->'value')>16384))$new$),
    -- Only a failed occurrence can take a correction. Recheck the old
    -- target under the successor first, even if the old author had no roles.
    ('automation_change(text,jsonb,uuid,uuid,uuid)',
      $old$if r.installation is null and op='assign' and r.paused and r.last_result='access' then$old$,
      $new$if r.installation is null and op='assign' and r.paused
       and r.action_ref in ('core.contact.status_notified@1','core.contact.custom_value_changed@1')
       and r.last_result in ('access','conflict','error') then
    select h.occurrence into retry_occurrence from weft.automation_results h
      join weft.automation_revisions failed on failed.company_id=h.company_id
        and failed.rule_id=h.rule_id and failed.number=h.number
      where h.company_id=r.company_id and h.rule_id=r.id and h.at_time=r.last_at
        and h.outcome=case when r.last_result='error' then 'cycle' else r.last_result end
        and h.paused_seq=retry_from and h.occurrence is not null
        and failed.definition->'value'<>r.value
        and (h.outcome in ('conflict','cycle') or not weft.automation_effect_allowed(r.author,r.contact_id,
          r.action_ref,r.resource,failed.definition->'value'));
  elsif r.installation is null and op='assign' and r.paused and r.last_result='access' then$new$),
    ('automation_run()', '  record_key text;', $new$  record_key text;
  previous text[];
  status_boundary bigint;
  stopped boolean := false;
  error_hint text;$new$),
    ('automation_run()', '  if not exists (select from weft.automation_rules',
      $new$  if pg_trigger_depth()>0 then raise exception 'nested automation' using errcode='WFA01'; end if;
  if not exists (select from weft.automation_rules$new$),
    ('automation_run()', $old$      perform weft.open_action_attempt(receipt,'system','automation','cli',
        'core.contact.activity_added',1,'contact',r.contact_id,'automation',30);$old$,
      $new$      -- A native action is one hop. The team lock serializes changes
      -- even on another contact. Abort before a new status can feed back.
      if r.action_ref<>'core.contact.activity_added@1' then
        select coalesce(max(seq),0) into status_boundary from weft.contact_status_changes where company_id=company;
      end if;
      perform weft.open_action_attempt(receipt,'system','automation','cli',
        split_part(r.action_ref,'@',1),1,'contact',r.contact_id,'automation',30);$new$),
    ('automation_run()', $old$      perform weft.apply_contact_activity(r.author,receipt,r.contact_id,'task',r.label,
        r.value->>'localTime',(r.value->>'assignee')::uuid);
      -- The interactive trigger requires a session proof. This worker
      -- has none, so use the same notification policy with the live author.
      perform weft.notify_task_assigned(a,r.author) from weft.activities a
        where a.company_id=company and a.id=receipt and weft.proven_person() is null
          and not weft.contact_handover_running(a.contact_id);
$old$,
      $new$      if r.action_ref='core.contact.status_notified@1' then
        perform weft.notify_contact_status(receipt,r.contact_id,(r.value->>'recipient')::uuid);
      elsif r.action_ref='core.contact.custom_value_changed@1' then
        previous := weft.apply_contact_custom(r.author,receipt,'core.contact.custom_value_changed',r.contact_id,r.value,null);
      else
        perform weft.apply_contact_activity(r.author,receipt,r.contact_id,'task',r.label,
          r.value->>'localTime',(r.value->>'assignee')::uuid);
        -- The interactive trigger requires a session proof. This worker
        -- has none, so use the same notification policy with the live author.
        perform weft.notify_task_assigned(a,r.author) from weft.activities a
          where a.company_id=company and a.id=receipt and weft.proven_person() is null
            and not weft.contact_handover_running(a.contact_id);
      end if;
$new$),
    ('automation_run()', $old$        'core.contact.activity_added',1,'contact',r.contact_id,null);
      perform weft.close_attempt_row(receipt);$old$,
      $new$        split_part(r.action_ref,'@',1),1,'contact',r.contact_id,
        case when previous is not null then jsonb_build_object('previous',previous) end);
      perform weft.close_attempt_row(receipt);
      if status_boundary is not null and exists(
        select from weft.contact_status_changes where company_id=company and seq>status_boundary)
        then raise exception 'nested status event' using errcode='WFA01'; end if;$new$),
    ('automation_run()', '    when unique_violation then',
      $new$    when sqlstate 'WFA01' then stopped := true; result := 'error';
    when invalid_parameter_value then
      get stacked diagnostics error_hint=pg_exception_hint;
      result := case when r.installation is null and r.action_ref='core.contact.custom_value_changed@1'
        and error_hint='record_duplicate' then 'conflict' else 'error' end;
    when unique_violation then$new$),
    ('automation_run()', 'snapshot.number,at_time,result,occurrence,receipt',
      $new$snapshot.number,at_time,case when stopped then 'cycle' else result end,occurrence,receipt$new$),
    ('automation_run()', $old$case when r.installation is null and result='access' and event_seq is not null$old$,
      $new$case when r.installation is null and r.action_ref='core.contact.activity_added@1'
          and result='access' and event_seq is not null$new$),
    ('automation_list()', 'and h.outcome=r.last_result limit 1',
      $new$and (h.outcome=r.last_result or (h.outcome='cycle' and r.last_result='error')) limit 1$new$)
  ) changes(signature, old_part, new_part) loop
    body := pg_get_functiondef(('weft.'||patch.signature)::regprocedure);
    if cardinality(string_to_array(body,patch.old_part))<>2 then
      raise exception 'unexpected definition of % at %',patch.signature,patch.old_part;
    end if;
    execute replace(body,patch.old_part,patch.new_part);
  end loop;
end $$;
