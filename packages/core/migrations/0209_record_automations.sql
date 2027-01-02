-- SPDX-License-Identifier: AGPL-3.0-only
-- The record is known only at execution. Keep the contact compulsory on
-- every existing binding, including every plugin and clock rule.
alter table weft.automation_rules
  alter column contact_id drop not null,
  drop constraint automation_rules_trigger_ref_check,
  add constraint automation_rules_trigger_ref_check check (
    trigger_ref in ('core.contact.status_changed@1','core.contact.activity_completed@1',
                    'core.record.saved@1','every5m')
    or trigger_ref ~ '^([01][0-9]|2[0-3]):[0-5][0-9]Z$'),
  drop constraint automation_binding,
  add constraint automation_binding check (
    case when trigger_ref='core.record.saved@1' then
      contact_id is null and installation is null and plugin_revision is null
      and action_ref='core.record.notified@1' and resource='notifications'
      and jsonb_typeof(value)='object' and value ?& array['typeId','versionId','siteId','recipient']
      and value-array['typeId','versionId','siteId','recipient']='{}'
    else contact_id is not null and (
      (installation is not null and plugin_revision is not null) or
      (installation is null and plugin_revision is null and trigger_ref='core.contact.status_changed@1'
        and ((action_ref='core.contact.activity_added@1' and resource='activities'
               and value->>'kind' is not distinct from 'task')
          or (action_ref='core.contact.status_notified@1' and resource='notifications')
          or (action_ref='core.contact.custom_value_changed@1' and resource='custom_fields'))))
    end);

do $$
declare body text := pg_get_constraintdef((select oid from pg_constraint
  where conname='notifications_kind' and conrelid='weft.notifications'::regclass));
begin
  if strpos(body,'''contact_status''::text')=0 then raise exception 'missing notice kinds'; end if;
  alter table weft.notifications drop constraint notifications_kind;
  execute 'alter table weft.notifications add constraint notifications_kind '
    || replace(body,'''contact_status''::text','''contact_status''::text, ''record_saved''::text');
end $$;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,changes_team)
  values ('core.record.notified',1,'record','{automation}',true);

-- Only live, changed records enter the existing scheduler. Enqueue under
-- lock_team *before* commit, after the ordinary writer accepts the data.
-- Another writer cannot allocate a sequence until that transaction ends.
-- No timestamp ordering, history scan, import trigger or replay after a dump.
create table weft.automation_record_events (
  company_id uuid not null,
  id uuid not null default pg_catalog.gen_random_uuid(),
  unique(company_id,id),
  rule_id uuid not null,
  seq bigint generated always as identity,
  call_id uuid not null,
  record_id uuid not null,
  site_id uuid not null,
  version_id uuid not null,
  primary key(company_id,rule_id,seq),
  unique(company_id,rule_id,call_id),
  foreign key(company_id,rule_id) references weft.automation_rules(company_id,id) on delete cascade
);
alter table weft.automation_record_events enable row level security;
alter table weft.automation_record_events force row level security;
create policy event_tenant on weft.automation_record_events
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());
create index automation_record_boundary on weft.automation_record_events(company_id,seq);

-- A pending status may have moved to another contact before a refusal.
create index automation_absorbed_status on weft.contact_status_changes(company_id,merged_from,seq)
  where merged_from is not null;

-- Read the latest *visible* result. Losing access to one record must not
-- hide a previous result for another. Skips leave one private reason per
-- rule, with no record, occurrence, time, count or new audit fact.
alter table weft.automation_results add column record_id uuid;
create index automation_record_latest on weft.automation_results
  (company_id,rule_id,record_id,at_time desc,id desc) include (number,outcome)
  where outcome not in ('refused','stale');
alter table weft.automation_rules add column last_record_skip text
  check (last_record_skip in ('site','version','unreadable','retired'));

create function weft.automation_record_readable(person uuid, item uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.records d join weft_auth.users u on u.id=person
    where d.company_id=weft.require_company() and d.id=item and d.data is not null
      and u.deactivated_at is null and 'data'=any(weft.contract_fields(person,'record',item)))
$$;
revoke all on function weft.automation_record_readable(uuid,uuid) from public;

-- At configuration time a person needs access to the schema and a read
-- grant at that site. Own-only readers still have to pass the real record
-- check (including subject restrictions) at execution, read and open.
create function weft.automation_record_scope(person uuid, data jsonb) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft_auth.users u join weft.sites s on s.company_id=weft.require_company()
    join weft.record_types t on t.company_id=s.company_id and t.active and not t.contact_custom
    join weft.record_type_versions v on v.company_id=t.company_id and v.type_id=t.id and v.active
    where u.id=person and u.deactivated_at is null and t.id=weft.record_contract_uuid(data->'typeId')
      and v.id=weft.record_contract_uuid(data->'versionId') and s.id=weft.record_contract_uuid(data->'siteId')
      and 'schema'=any(weft.contract_fields(person,'record_type',t.id))
      and weft.grant_covers(person,'record','read','{data}',null,array[s.id],person))
$$;
revoke all on function weft.automation_record_scope(uuid,jsonb) from public;

create function weft.automation_record_allowed(person uuid, data jsonb) returns boolean
language plpgsql stable set search_path='' as $$
begin
  return jsonb_typeof(data)='object' and data ?& array['typeId','versionId','siteId','recipient']
    and data-array['typeId','versionId','siteId','recipient']='{}'
    and weft.automation_record_scope(person,data)
    and weft.automation_record_scope(weft.record_contract_uuid(data->'recipient'),data);
exception when data_exception then return false;
end $$;
revoke all on function weft.automation_record_allowed(uuid,jsonb) from public;

create function weft.automation_record_catalog(p_token text,p_person uuid,p_source jsonb)
returns boolean language plpgsql stable security definer set search_path='' as $$
begin
  -- Same full web session and owner gate as the contact catalog. No
  -- contact is supplied and no proof, rule or record is written.
  perform from weft.automation_catalog(p_token,p_person,null);
  if not p_source ? 'recipient' then
    p_source := p_source || jsonb_build_object('recipient',p_person);
  end if;
  return weft.automation_record_allowed(p_person,p_source);
end $$;
revoke all on function weft.automation_record_catalog(text,uuid,jsonb) from public;
grant execute on function weft.automation_record_catalog(text,uuid,jsonb) to weft_business;

create function weft.notify_record_saved(receipt uuid, item uuid, recipient_id uuid) returns void
language plpgsql set search_path='' as $$
declare company uuid := weft.require_company();
begin
  if not weft.automation_record_readable(recipient_id,item) then raise insufficient_privilege; end if;
  perform weft.notification_person_lock(company,recipient_id);
  insert into weft.notifications(company_id,id,recipient,kind,subject_id,in_bell,emailed)
    values(company,receipt,recipient_id,'record_saved',item,true,false);
  delete from weft.notifications where company_id=company and id in (
    select n.id from weft.notifications n where n.company_id=company and n.recipient=recipient_id
      order by n.created_at desc,n.id desc offset (weft.notification_limits()->>'stored')::int);
end $$;
revoke all on function weft.notify_record_saved(uuid,uuid,uuid) from public;

-- Keep the common gate, revision history, scheduler, action attempt,
-- transactional effect, cycle stop and unique success receipt of 0208.
do $$
declare patch record; body text;
begin
  for patch in select * from (values
    ('record_contract_write(uuid,text,uuid,jsonb)', '  return previous;',
      $new$  if previous is not null and p_action in ('core.record.created','core.record.changed') then
    insert into weft.automation_record_events(company_id,rule_id,call_id,record_id,site_id,version_id)
      select d.company_id,r.id,p_call,d.id,d.site_id,d.version_id
      from weft.records d join weft.record_type_versions v on v.company_id=d.company_id and v.id=d.version_id
      join weft.automation_rules r on r.company_id=d.company_id and not r.paused
        and r.trigger_ref='core.record.saved@1' and weft.record_contract_uuid(r.value->'typeId')=v.type_id
      where d.company_id=weft.require_company() and d.id=p_target;
  end if;
  return previous;$new$),
    ('history_fact_visible(uuid,text,uuid,text[],weft.audit_facts,boolean)',
      '  return weft.history_visible_before_access(',
      $new$  if f.action_id='core.record.notified' and (('data'=any(p_fields)) is not true
    or not weft.automation_record_readable(p_person,f.target_id)) then return false; end if;
  return weft.history_visible_before_access($new$),
    ('notification_visible(uuid,weft.notifications)', $old$select case when p_notification.kind='contact_status'$old$,
      $new$select case when p_notification.kind='record_saved' then
    p_person=p_notification.recipient and p_notification.company_id=weft.require_company()
    and weft.automation_record_readable(p_person,p_notification.subject_id)
  when p_notification.kind='contact_status'$new$),
    ('notification_view(uuid,weft.notifications)', $old$'sales_review_due','contact_status'$old$,
      $new$'sales_review_due','contact_status','record_saved'$new$),
    ('notification_open(uuid)', $old$n.kind='contact_status'$old$,
      $new$n.kind in ('contact_status','record_saved')$new$),
    ('automation_next(text,timestamptz)', $old$'every5m'$old$, $new$'every5m','core.record.saved@1'$new$),
    ('automation_access(weft.automation_rules,uuid)', '  select case when r.installation is null',
      $new$  select case when r.trigger_ref='core.record.saved@1' then
    r.installation is null and r.contact_id is null and r.action_ref='core.record.notified@1'
    and r.resource='notifications' and weft.automation_record_allowed(person,r.value)
  when r.installation is null$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$not (e.key='plugin' and e.value='null'::jsonb)$old$,
      $new$not (e.key in ('plugin','contactId') and e.value='null'::jsonb)$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$    if definition->'plugin'='null'::jsonb then$old$,
      $new$    if r.trigger_ref='core.record.saved@1' then
      if definition->'plugin'<>'null'::jsonb or r.contact_id is not null then return null; end if;
    elsif r.contact_id is null then return null;
    elsif definition->'plugin'='null'::jsonb then$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$        or definition - array['name','label','value'] <> '{}'$old$,
      $new$        or (r.trigger_ref='core.record.saved@1' and not r.paused
          and case when jsonb_typeof(definition->'value')='object'
            then (definition->'value')-'recipient' is distinct from r.value-'recipient' else true end)
        or definition - array['name','label','value'] <> '{}'$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', '  elsif r.next_due<=start_at then',
      $new$  elsif r.trigger_ref='core.record.saved@1' then
    select greatest(boundary,max(seq)) into boundary from weft.automation_record_events e
      where e.company_id=r.company_id and e.rule_id=r.id;
  elsif r.next_due<=start_at then$new$),
    -- A merge temporarily moves these rows. Both pause boundaries have
    -- to include the absorbed contact's pending work until an undo.
    ('automation_change(text,jsonb,uuid,uuid,uuid)', 'from weft.contact_status_changes where contact_id=r.contact_id;',
      'from weft.contact_status_changes where contact_id=r.contact_id or merged_from=r.contact_id;'),
    ('automation_run()', 'from weft.contact_status_changes where contact_id=r.contact_id;',
      'from weft.contact_status_changes where contact_id=r.contact_id or merged_from=r.contact_id;'),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$  if r.installation is null and op='assign' and r.paused
       and r.action_ref in$old$,
      $new$  if r.trigger_ref='core.record.saved@1' and op='assign' and r.paused then
    select h.occurrence into retry_occurrence from weft.automation_results h
      join weft.automation_revisions failed on failed.company_id=h.company_id
        and failed.rule_id=h.rule_id and failed.number=h.number
      where h.company_id=r.company_id and h.rule_id=r.id and h.at_time=r.last_at
        and h.paused_seq=retry_from and h.occurrence is not null
        and (failed.definition->'value')-'recipient'=r.value-'recipient'
        and failed.definition->'value'<>r.value
        and h.outcome='cycle';
  elsif r.installation is null and op='assign' and r.paused
       and r.action_ref in$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$'last_result','last_at'$old$,
      $new$'last_result','last_at','last_record_skip'$new$),
    ('automation_run()', '  status_boundary bigint;',
      $new$  status_boundary bigint;
  record_boundary bigint;
  event weft.automation_record_events;
  live weft.automation_revisions;
  skip_reason text;
  allowed boolean;
  target_kind text := 'contact';
  target uuid;$new$),
    ('automation_run()', $old$    if r.trigger_ref='core.contact.status_changed@1' then$old$,
      $new$    target := r.contact_id;
    if r.trigger_ref='core.record.saved@1' then
      target_kind := 'record';
      -- A refusal of the current rule is independent of every record.
      -- Use its head version and leave both occurrence and record null.
      live := snapshot;
      if weft.automation_access(r,r.author) then
        select * into event from weft.automation_record_events e
          where e.company_id=company and e.rule_id=r.id and e.seq>r.last_seq
          order by e.seq limit 1;
        target := event.record_id;
        event_seq := event.seq;
        occurrence := event_seq::text;
      end if;
    elsif r.trigger_ref='core.contact.status_changed@1' then$new$),
    ('automation_run()', 'where h.contact_id=r.contact_id and h.seq>r.last_seq',
      'where (h.contact_id=r.contact_id or h.merged_from=r.contact_id) and h.seq>r.last_seq'),
    -- Discard out-of-scope events before any action attempt. A retired
    -- source can be replaced while paused. Never redirect its old work
    -- to the new source. A valid pending definition still runs as saved.
    ('automation_run()', '    if not weft.automation_access(r,r.author) then result',
      $new$    allowed := weft.automation_access(r,r.author);
    if event_seq is not null and target_kind='record' then
      -- An eligible head can repair every pending invalid recipient on
      -- this exact source. Preserve valid snapshots and never retarget
      -- a record from another source. Recheck both readers below.
      if not allowed and (live.definition->'value')-'recipient'=r.value-'recipient' then
        snapshot := live;
        r.value := snapshot.definition->'value';
        r.label := snapshot.definition->>'label';
        allowed := weft.automation_access(r,r.author);
      end if;
      skip_reason := case
        when event.site_id<>(r.value->>'siteId')::uuid then 'site'
        when event.version_id<>(r.value->>'versionId')::uuid then 'version'
        when not allowed then 'retired'
        when not (
          weft.automation_record_readable(r.author,target)
          and weft.automation_record_readable((r.value->>'recipient')::uuid,target)
          and exists(select from weft.records d where d.company_id=company and d.id=target
            and d.site_id=event.site_id and d.version_id=event.version_id)) then 'unreadable'
      end;
      if skip_reason is not null then
        delete from weft.automation_record_events where company_id=company and rule_id=r.id and seq=event_seq;
        update weft.automation_rules set last_seq=event_seq,last_record_skip=skip_reason,next_due=at_time where id=r.id;
        return 'idle';
      end if;
    end if;
    if not allowed then result$new$),
    ('automation_run()', $old$      if r.action_ref<>'core.contact.activity_added@1' then$old$,
      $new$      select coalesce(max(seq),0) into record_boundary from weft.automation_record_events where company_id=company;
      if r.action_ref<>'core.contact.activity_added@1' then$new$),
    ('automation_run()', $old$1,'contact',r.contact_id,'automation',30$old$, $new$1,target_kind,target,'automation',30$new$),
    ('automation_run()', $old$      if r.action_ref='core.contact.status_notified@1' then$old$,
      $new$      if target_kind='record' then
        perform weft.notify_record_saved(receipt,target,(r.value->>'recipient')::uuid);
      elsif r.action_ref='core.contact.status_notified@1' then$new$),
    ('automation_run()', $old$1,'contact',r.contact_id,
        case when previous$old$,
      $new$1,target_kind,target,
        case when previous$new$),
    ('automation_run()', '      if status_boundary is not null and exists(',
      $new$      if exists(select from weft.automation_record_events where company_id=company and seq>record_boundary)
        then raise exception 'nested record event' using errcode='WFA01'; end if;
      if status_boundary is not null and exists($new$),
    ('automation_run()', '    pause_seq := r.last_seq;',
      $new$    pause_seq := r.last_seq;
    if target_kind='record' then
      select greatest(pause_seq,max(seq)) into pause_seq from weft.automation_record_events e
        where e.company_id=company and e.rule_id=r.id;
    end if;$new$),
    ('automation_run()', '  if snapshot.number is not null then',
      $new$  if result='saved' and target_kind='record' then
    delete from weft.automation_record_events where company_id=company and rule_id=r.id and seq=event_seq;
  end if;
  if snapshot.number is not null then$new$),
    ('automation_run()', 'paused_seq,acting_for,assignee_refused)',
      'paused_seq,record_id,acting_for,assignee_refused)'),
    ('automation_run()', 'then head_number end,pause_seq,case',
      'then head_number end,pause_seq,event.record_id,case'),
    -- The owner role alone is insufficient for a restricted record.
    -- Resolve visibility before picking the latest outcome, just like history.
    ('automation_list()', $old$'resultVersion',(select h.number from weft.automation_results h
        where h.company_id=r.company_id and h.rule_id=r.id and h.at_time=r.last_at and (h.outcome=r.last_result or (h.outcome='cycle' and r.last_result='error')) limit 1),
      'result',r.last_result,'at',r.last_at$old$,
      $new$'resultVersion',case when r.trigger_ref='core.record.saved@1' then seen.number else
        (select h.number from weft.automation_results h where h.company_id=r.company_id and h.rule_id=r.id
          and h.at_time=r.last_at and (h.outcome=r.last_result or (h.outcome='cycle' and r.last_result='error')) limit 1) end,
      'result',case when r.trigger_ref='core.record.saved@1' then seen.outcome else r.last_result end,
      'at',case when r.trigger_ref='core.record.saved@1' then seen.at_time else r.last_at end$new$),
    ('automation_list()', '    order by r.name,r.id;',
      $new$    left join lateral (
      -- Visibility is the same for every receipt on a given record.
      -- OFFSET 0 prevents pushing the access check below DISTINCT ON.
      -- Order first so the first visible record ends the search. A fixed
      -- row limit here would let hidden saves displace a visible result.
      select recent.number,recent.outcome,recent.at_time from (
        select latest.* from (
          select distinct on (h.record_id) h.record_id,h.number,h.outcome,h.at_time,h.id
            from weft.automation_results h
            where r.trigger_ref='core.record.saved@1' and h.company_id=r.company_id and h.rule_id=r.id
              and h.outcome not in ('refused','stale')
            order by h.record_id,h.at_time desc,h.id desc
        ) latest order by latest.at_time desc,latest.id desc offset 0
      ) recent
      where recent.record_id is null or weft.automation_record_readable(weft.proven_person(),recent.record_id)
      order by recent.at_time desc,recent.id desc limit 1
    ) seen on true
    order by r.name,r.id;$new$)
  ) changes(signature, old_part, new_part) loop
    body := pg_get_functiondef(('weft.'||patch.signature)::regprocedure);
    if cardinality(string_to_array(body,patch.old_part))<>2 then
      raise exception 'unexpected definition of % at %',patch.signature,patch.old_part;
    end if;
    execute replace(body,patch.old_part,patch.new_part);
  end loop;
end $$;
