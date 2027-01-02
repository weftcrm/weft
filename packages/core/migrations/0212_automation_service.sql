-- SPDX-License-Identifier: AGPL-3.0-only
-- A service is a capability of one rule, never an account. The existing
-- author FK records the owner who approved its use. No auth or team row.
alter table weft.automation_rules
  add column service_id uuid,
  add column service_scope jsonb,
  add column service_rights text[],
  add column service_hold text,
  add column service_block uuid;
create unique index automation_service_identity on weft.automation_rules(service_id) where service_id is not null;
alter table weft.automation_results
  add column service_id uuid,
  add column entrusted_by uuid,
  add column decision_by uuid,
  add column decision_role text,
  add column reason text,
  add column loss text;

-- Erasure still cascades through definitions and receipts. Only an opaque
-- rule handle and a fresh close token survive, on the site, with no link
-- to the erased contact, its payload, people, events or timestamps.
alter table weft.sites add column erased_services jsonb;

create function weft.service_erased() returns trigger
language plpgsql security definer set search_path='' as $$
declare prior text := current_setting('weft.company_id',true);
begin
  perform set_config('weft.company_id',old.company_id::text,true);
  if tg_table_name='contacts' then
    -- Direct erasure or replay can also leave a native definition behind.
    delete from weft.automation_rules a where a.company_id=old.company_id and a.contact_id=old.id
      and a.service_id is not null and a.installation is null;
  else
    update weft.sites s set erased_services=coalesce(s.erased_services,'{}')
        || jsonb_build_object(old.id::text,gen_random_uuid())
      from weft.contacts c where s.company_id=old.company_id and c.company_id=s.company_id
        and c.id=old.contact_id and s.id=c.site_id
        and (c.erased_at is not null or weft.purpose_engine_active());
  end if;
  perform set_config('weft.company_id',prior,true);
  return null;
end $$;
revoke all on function weft.service_erased() from public;
create trigger service_erased after delete on weft.automation_rules
  for each row when (old.service_id is not null and old.contact_id is not null)
  execute function weft.service_erased();
create trigger service_erased after update of erased_at on weft.contacts
  for each row when (old.erased_at is null and new.erased_at is not null)
  execute function weft.service_erased();

-- A grant is limited to the exact source, destination and operation.
-- Names, titles, payloads and wall times are values, not permissions.
create function weft.service_scope(r weft.automation_rules) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object(
    'role',(select id from weft.roles where company_id=r.company_id and ready_key='owner'),
    'site',case when r.contact_id is null then (r.value->>'siteId')::uuid else
      (select c.site_id from weft.contacts c where c.company_id=r.company_id and c.id=r.contact_id
        and c.erased_at is null and c.merged_into is null) end,
    'contact',r.contact_id,'trigger',r.trigger_ref,'action',r.action_ref,'resource',r.resource,
    'installation',r.installation,'context',r.plugin_revision,
    'target',case when r.installation is null then r.value-array['localTime','value'] end,
    'unique',r.action_ref='core.contact.custom_value_changed@1' and r.installation is null and
      exists(select from weft.index_builds b where b.company_id=r.company_id
        and b.field_id=weft.record_contract_uuid(r.value->'fieldId') and b.state='ready' and b.mode='unique'))
$$;
revoke all on function weft.service_scope(weft.automation_rules) from public;

create function weft.service_rights(r weft.automation_rules) returns text[]
language sql stable set search_path='' as $$
  select case
    when r.installation is not null then
      case r.trigger_ref when 'core.contact.status_changed@1' then array['status']
        when 'core.contact.activity_completed@1' then array['activities'] else '{}'::text[] end
      || array['notes','writeNotes','plugin']
    when r.action_ref='core.contact.activity_added@1' then array['status','activities','task']
    when r.action_ref='core.contact.status_notified@1' then array['status','writeStatus','notify']
    when r.action_ref='core.record.notified@1' then array['schema','record','notify']
    when r.action_ref='core.contact.custom_value_changed@1' then array['status','field','writeField']
      || case when (weft.service_scope(r)->>'unique')::boolean then array['unique'] else '{}'::text[] end
  end
$$;
revoke all on function weft.service_rights(weft.automation_rules) from public;

-- The owner's role supplies a ceiling, not membership. Neither the identity
-- nor the site memberships of any particular owner are used at run time.
create function weft.service_ceiling(r weft.automation_rules) returns boolean
language sql stable set search_path='' as $$
  select not exists(
    select from unnest(weft.service_rights(r)) needed
    join (values
      ('status','contact','read','status'),('writeStatus','contact','update','status'),
      ('notes','contact','read','notes'),('writeNotes','contact','update','notes'),
      ('activities','contact','read','activities'),('task','contact','update','activities'),
      ('task','user','read','name'),('field','contact','read','custom_fields'),
      ('writeField','contact','update','custom_fields'),('unique','contact','read','name'),
      ('unique','contact','read','custom_fields'),('schema','record_type','read','schema'),
      ('record','record','read','data')
    ) p(permission,resource,operation,field) on p.permission=needed
    where not exists(select from weft.role_grants g
      where g.company_id=r.company_id and g.role_id=(r.service_scope->>'role')::uuid
        and g.resource=p.resource and g.operation=p.operation and p.field=any(g.fields)
        and (g.scope='all' or (g.scope='site' and p.resource in ('contact','record') and needed<>'unique'))))
$$;
revoke all on function weft.service_ceiling(weft.automation_rules) from public;

-- Keep one writer for the web and worker. Only the worker may substitute
-- the verified rule capability for a person's checks. The FK on a task
-- records its sponsor. Its notification has no human sender.
do $$
declare src text; patch record;
begin
  for patch in select * from (values
    ('apply_contact_activity(uuid,uuid,uuid,text,text,text,uuid)','apply_contact_activity','p_assignee uuid)',
      'person,p_call,p_contact,p_kind,p_title,p_local,p_assignee','void'),
    ('apply_contact_custom(uuid,uuid,text,uuid,jsonb,text[])','apply_contact_custom','snapshot text[])',
      'viewer,p_call,p_action,p_contact,p_input,snapshot','text[]'),
    ('automation_effect_allowed(uuid,uuid,text,text,jsonb)','automation_effect_allowed','data jsonb)',
      'person,contact,action,resource,data','boolean'),
    ('notify_task_assigned(weft.activities,uuid)','notify_task_assigned','p_actor uuid)',
      'p_task,p_actor','uuid')
  ) p(signature,fn,tail,args,result) loop
    src := pg_get_functiondef(('weft.'||patch.signature)::regprocedure);
    if strpos(src,patch.tail)=0 then raise exception 'missing signature %',patch.fn; end if;
    src := replace(replace(src,patch.fn,'checked_'||patch.fn),patch.tail,left(patch.tail,-1)||', by_service boolean)');
    if patch.fn='apply_contact_activity' then
      src := replace(src,'if p_kind is null or','if by_service then
    if p_kind is distinct from ''task'' or p_assignee is null then raise insufficient_privilege; end if;
  elsif p_kind is null or');
      src := replace(src,'if not weft.activity_assignee_allowed','if not by_service and not weft.activity_assignee_allowed');
    elsif patch.fn='apply_contact_custom' then
      src := replace(src,'fields := weft.contact_custom_mask(viewer,p_contact);',
        'fields := case when by_service then array[''custom_fields''] else weft.contact_custom_mask(viewer,p_contact) end;');
      src := replace(src,'if not found or not weft.contact_unique_writable','if not found or not by_service and not weft.contact_unique_writable');
    elsif patch.fn='automation_effect_allowed' then
      src := replace(src,'if not weft.status_readable(person,contact) or','if not by_service and not weft.status_readable(person,contact) or');
      src := replace(src,'and (notice or','and (by_service or notice or');
      src := replace(src,'and weft.grant_covers(person,','and (by_service or weft.grant_covers(person,');
      src := replace(src,'c.assignee)) then','c.assignee))) then');
      src := replace(src,'and weft.contact_unique_writable(person,f.id,f.grant_field)',
        'and (by_service or weft.contact_unique_writable(person,f.id,f.grant_field))');
    else
      src := replace(src,'or p_task.assignee = p_actor','or not by_service and p_task.assignee = p_actor');
      src := replace(src,'p_task.id, p_actor,','p_task.id, case when not by_service then p_actor end,');
    end if;
    execute src;
    execute format('revoke all on function weft.checked_%I from public',patch.fn);
    src := pg_get_functiondef(('weft.'||patch.signature)::regprocedure);
    execute split_part(src,'AS $function$',1)||'AS $function$ begin '||
      case when patch.result='void' then 'perform ' else 'return ' end||
      'weft.checked_'||patch.fn||'('||patch.args||',false); end $function$';
  end loop;
end $$;

create function weft.service_allowed(r weft.automation_rules) returns boolean
language plpgsql stable set search_path='' as $$
declare recipient uuid;
begin
  if r.service_id is null or r.company_id<>weft.require_company() or r.service_scope->>'site' is null
    or r.service_scope is distinct from weft.service_scope(r)
    or r.service_rights is distinct from weft.service_rights(r) or r.service_rights is null
    or not weft.service_ceiling(r) then return false; end if;
  if r.installation is not null then return weft.automation_declared(r); end if;
  if r.trigger_ref='core.record.saved@1' then
    recipient := (r.value->>'recipient')::uuid;
    return weft.automation_record_allowed(recipient,r.value);
  elsif r.action_ref='core.contact.activity_added@1' then
    return exists(select from weft_meta.actions a where a.action_id='core.contact.activity_added'
      and a.action_version=1 and not a.historical and a.target_kind='contact'
      and a.grant_resource='contact' and a.grant_operation='update' and a.grant_fields='{activities}')
      and weft.automation_task_valid((r.value->>'assignee')::uuid,r.contact_id,r.label,r.value);
  else
    return weft.checked_automation_effect_allowed(null,r.contact_id,r.action_ref,r.resource,r.value,true);
  end if;
end $$;
revoke all on function weft.service_allowed(weft.automation_rules) from public;

-- Read access to a source survives an invalid destination. Check it before
-- reading receipts, computing an offer or comparing optimistic lock tokens.
create function weft.service_source(r weft.automation_rules,viewer uuid)
returns boolean language sql stable set search_path='' as $$
  select case when r.trigger_ref='core.record.saved@1' then
      'schema'=any(weft.contract_fields(viewer,'record_type',(r.value->>'typeId')::uuid))
      and weft.grant_covers(viewer,'record','read','{data}',null,array[(r.value->>'siteId')::uuid],null)
    when r.trigger_ref='core.contact.status_changed@1' then weft.status_readable(viewer,weft.conversation_contact(r.contact_id))
    else exists(select from weft.contacts c where c.company_id=r.company_id and c.id=weft.conversation_contact(r.contact_id)
      and c.erased_at is null and c.merged_into is null
      and (case when r.trigger_ref='core.contact.activity_completed@1' then 'activities' else 'notes' end)
        =any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))) end
$$;
revoke all on function weft.service_source(weft.automation_rules,uuid) from public;

create function weft.service_hidden(r weft.automation_rules,viewer uuid)
returns boolean language plpgsql stable set search_path='' as $$
begin
  if r.service_id is null and r.service_hold is distinct from 'closed' and not exists(
      select from weft.automation_revisions where company_id=r.company_id and rule_id=r.id
        and definition->>'service_id' is not null) then return false; end if;
  if weft.service_source(r,viewer) is not true then return true; end if;
  -- A record rule can change site. Apply the same gate to prior sources
  -- even with an empty queue, independently of any worker outcome.
  if r.trigger_ref='core.record.saved@1' then
    for r.value in select distinct definition->'value' from weft.automation_revisions
      where company_id=r.company_id and rule_id=r.id loop
      if weft.service_source(r,viewer) is not true then return true; end if;
    end loop;
  end if;
  return false;
end $$;
revoke all on function weft.service_hidden(weft.automation_rules,uuid) from public;

-- Resolve only names the viewer may see. Codes disambiguate equal names.
create function weft.service_target(scope jsonb,viewer uuid)
returns jsonb language plpgsql stable set search_path='' as $$
declare target jsonb := scope->'target'; who uuid; recipient text; field_name text; type_name text;
begin
  who := coalesce(target->>'assignee',target->>'recipient')::uuid;
  if who is not null then
    recipient := weft.person_name_for(viewer,who);
    if recipient is not null then recipient := recipient||' · '||left(who::text,8); end if;
  end if;
  if target ? 'fieldId' and exists(select from weft.contacts c where c.company_id=weft.require_company()
    and c.id=(scope->>'contact')::uuid and 'custom_fields'=any(weft.contact_custom_read_fields(
      weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)))) then
    select coalesce(live.schema#>>array['properties',f.key,'title'],f.key)||' · '||left(f.id::text,8)
      into field_name from weft.contact_custom_fields f
      join weft.record_types t on t.company_id=f.company_id and t.contact_custom
      join weft.record_type_versions live on live.company_id=t.company_id and live.id=weft.record_version_tip(t.id)
      where f.company_id=weft.require_company() and f.id=(target->>'fieldId')::uuid
        and f.grant_field='custom_fields' and live.schema->'properties' ? f.key;
  end if;
  if target ? 'typeId' then
    select t.name||' · '||left(t.id::text,8)||' / '||left(target->>'versionId',8)
      into type_name from weft.record_types t where t.company_id=weft.require_company()
      and t.id=(target->>'typeId')::uuid and 'schema'=any(weft.contract_fields(viewer,'record_type',t.id));
  end if;
  return jsonb_strip_nulls(jsonb_build_object('recipient',recipient,'field',field_name,'type',type_name));
end $$;
revoke all on function weft.service_target(jsonb,uuid) from public;

-- One selector for queued native events, used only after checking the
-- viewer's source. Never report counts. Paused intervals are excluded,
-- including the still-open interval before the next resume.
create function weft.service_obstacle(r weft.automation_rules,viewer uuid)
returns boolean language plpgsql stable set search_path='' as $$
declare edge bigint; item record; candidate weft.automation_rules := r;
begin
  if r.installation is not null then return false; end if;
  if r.paused then
    select coalesce((select paused_seq from weft.automation_results where company_id=r.company_id
      and rule_id=r.id and id=r.revision),(select retry_after from weft.automation_revisions
      where company_id=r.company_id and rule_id=r.id and id=r.revision),
      (select h.paused_seq from weft.automation_results h where h.company_id=r.company_id
        and h.rule_id=r.id and h.id=r.service_block),r.last_seq) into edge;
  end if;
  for item in
    select distinct v.number,v.definition from (
      select h.seq,null::uuid as site_id,null::uuid as version_id,null::uuid as record_id from weft.contact_status_changes h
        join weft.audit_facts a on a.company_id=h.company_id and a.id=h.call_id
        where h.company_id=r.company_id and h.contact_id=r.contact_id and h.seq>r.last_seq
          and a.outcome='succeeded' and a.action_id='core.contact.status_changed'
          and a.action_version=1 and a.target_id=r.contact_id and a.target_kind='contact'
      union all
      select e.seq,e.site_id,e.version_id,e.record_id from weft.automation_record_events e
        where e.company_id=r.company_id and e.rule_id=r.id and e.seq>r.last_seq
          and weft.subjects_visible(null,'record',e.record_id)
          and exists(select from weft.records d where d.company_id=e.company_id and d.id=e.record_id
            and d.site_id=e.site_id and d.version_id=e.version_id and d.data is not null)
          and weft.automation_record_readable(viewer,e.record_id)
    ) q cross join lateral (
      select d.* from weft.automation_revisions d where d.company_id=r.company_id and d.rule_id=r.id
        and (d.after_seq<q.seq or (d.definition->>'operation'='retarget' and d.definition->>'retry_occurrence'=q.seq::text))
        order by d.number desc limit 1
    ) v where (edge is null or q.seq<=edge)
      and (q.site_id is null or (q.site_id=(v.definition#>>'{value,siteId}')::uuid
          and q.version_id=(v.definition#>>'{value,versionId}')::uuid))
      and not exists(
      select from weft.automation_revisions gap where gap.company_id=r.company_id and gap.rule_id=r.id
        and q.seq>gap.skip_after and q.seq<=gap.after_seq)
  loop
    candidate.value := item.definition->'value';
    candidate.label := item.definition->>'label';
    -- Eligibility belongs to the revision. An own-only reader silently
    -- skips other people's records, just as on a human-owned rule.
    if weft.service_allowed(candidate) is not true then return true; end if;
  end loop;
  return false;
end $$;
revoke all on function weft.service_obstacle(weft.automation_rules,uuid) from public;

-- Include the live site, plugin context, field uniqueness and warning in
-- the confirmation, even when the definition UUID itself did not change.
create function weft.service_offer(r weft.automation_rules,viewer uuid) returns jsonb
language plpgsql stable set search_path='' as $$
declare site_name text; warning boolean; target jsonb; previous jsonb; prior_scope jsonb; prior_rights jsonb;
begin
  if weft.automation_access(r,viewer) is not true or weft.purpose_on_hold(r.id) then return null; end if;
  select definition->'service_scope',definition->'service_rights' into prior_scope,prior_rights from weft.automation_revisions
    where company_id=r.company_id and rule_id=r.id and definition->>'operation'='service'
      and definition->>'service_id'=r.service_id::text order by number desc limit 1;
  r.service_id := coalesce(r.service_id,r.id);
  if r.installation is not null then
    select p.context_revision into r.plugin_revision from weft.plugins p where p.id=r.installation;
  end if;
  r.service_scope := weft.service_scope(r);
  r.service_rights := weft.service_rights(r);
  if weft.service_allowed(r) is not true then return null; end if;
  select s.name into site_name from weft.sites s where s.company_id=r.company_id
    and s.id=(r.service_scope->>'site')::uuid
    and 'name'=any(weft.visible_fields(viewer,'site',s.id,array[s.id],null));
  if site_name is null then return null; end if;
  -- Own-only access is not permission to delegate a whole site.
  if r.contact_id is null and not weft.grant_covers(viewer,'record','read','{data}',null,
      array[(r.service_scope->>'site')::uuid],null) then return null; end if;
  target := weft.service_target(r.service_scope,viewer);
  if r.installation is null and ((r.value ?| array['assignee','recipient'] and not target ? 'recipient')
    or (r.value ? 'fieldId' and not target ? 'field') or (r.value ? 'typeId' and not target ? 'type')) then
    return null;
  end if;
  if prior_scope is not null then
    previous := weft.service_target(prior_scope,viewer);
  end if;
  warning := weft.service_obstacle(r,viewer);
  return jsonb_build_object('site',site_name,'rights',r.service_rights,'warning',warning,
    'target',target,'previous',previous,'priorRights',prior_rights,
    'siteChanged',prior_scope is not null and prior_scope->'site' is distinct from r.service_scope->'site',
    'token',md5(jsonb_build_array(viewer,r.revision,r.service_scope,r.service_rights,site_name,warning,target,previous)::text));
end $$;
revoke all on function weft.service_offer(weft.automation_rules,uuid) from public;

-- A stopped occurrence survives changes of owner, hold, revision and
-- restore. Only advancing the cursor retires it. Take the original payload
-- from the first refusal and the recipient from the latest explicit choice.
create function weft.service_pending(r weft.automation_rules)
returns table(seq bigint,version integer,payload jsonb,title text)
language sql stable set search_path='' as $$
  select h.occurrence::bigint,v.number,
    (v.definition->'value') || coalesce(choice.recipient,'{}'),v.definition->>'label'
    from weft.automation_results h join weft.automation_revisions v
      on v.company_id=r.company_id and v.rule_id=r.id and v.number=h.number
    left join lateral (
      select case when d.definition->'value' ? 'assignee'
          then jsonb_build_object('assignee',d.definition#>'{value,assignee}')
          else jsonb_build_object('recipient',d.definition#>'{value,recipient}') end as recipient
        from weft.automation_revisions d where d.company_id=r.company_id and d.rule_id=r.id
          and d.definition->>'operation'='retarget' and d.definition->>'retry_occurrence'=h.occurrence
        order by d.number desc limit 1
    ) choice on true
    where h.company_id=r.company_id and h.rule_id=r.id and h.id=r.service_block
      and case when h.reason='backlog' then h.occurrence::bigint>r.last_seq end
$$;
revoke all on function weft.service_pending(weft.automation_rules) from public;

create function weft.service_successor(r weft.automation_rules,person uuid)
returns boolean language plpgsql stable set search_path='' as $$
declare item uuid; saved weft.automation_rules := r;
begin
  if r.service_block is null then return true; end if;
  select h.payload,h.title,e.record_id into saved.value,saved.label,item
    from weft.service_pending(r) h left join weft.automation_record_events e
      on e.company_id=r.company_id and e.rule_id=r.id and e.seq=h.seq;
  if not found then return false; end if;
  return weft.automation_access(saved,person) and (saved.contact_id is not null or
    (weft.automation_record_readable(person,item)
      and weft.automation_record_readable((saved.value->>'recipient')::uuid,item)));
end $$;
revoke all on function weft.service_successor(weft.automation_rules,uuid) from public;

-- Never publish the cursor or the protected record id.
create function weft.service_event(r weft.automation_rules,viewer uuid)
returns jsonb language plpgsql stable set search_path='' as $$
declare blocked record; old_rule weft.automation_rules := r;
  call uuid; item uuid; recipient uuid; replaceable boolean := false; departed boolean := false;
begin
  if r.service_block is null or not r.paused or weft.automation_access(r,viewer) is not true then return null; end if;
  select * into blocked from weft.service_pending(r);
  if not found then return null; end if;
  old_rule.value := blocked.payload;
  old_rule.label := blocked.title;
  recipient := coalesce(old_rule.value->>'assignee',old_rule.value->>'recipient')::uuid;
  if r.contact_id is null then
    select e.call_id,e.record_id into call,item from weft.automation_record_events e
      where e.company_id=r.company_id and e.rule_id=r.id and e.seq=blocked.seq
        and weft.automation_record_readable(viewer,e.record_id) and weft.subjects_visible(null,'record',e.record_id);
    if not found then return null; end if;
    departed := not weft.automation_record_scope(recipient,old_rule.value)
      or not weft.automation_record_readable(recipient,item);
    replaceable := departed and old_rule.value-'recipient'=r.value-'recipient'
      and weft.automation_record_readable((r.value->>'recipient')::uuid,item);
  else
    select h.call_id into call from weft.contact_status_changes h
      where h.company_id=r.company_id and h.contact_id=r.contact_id and h.seq=blocked.seq;
    if not found then return null; end if;
    departed := case r.action_ref
      when 'core.contact.activity_added@1' then not weft.activity_assignee_allowed(recipient,recipient)
      when 'core.contact.status_notified@1' then not weft.status_readable(recipient,r.contact_id)
      else false end;
    replaceable := departed;
  end if;
  if not departed and exists(select from weft_auth.users u where u.deactivated_at is null
    and weft.automation_access(r,u.id) and weft.service_successor(r,u.id)) then return null; end if;
  return jsonb_build_object('seq',blocked.seq::text,'version',blocked.version,'code',left(call::text,8),
    'at',(select occurred_at from weft.audit_facts where company_id=r.company_id and id=call),
    'replaceable',replaceable and weft.service_offer(r,viewer) is not null);
end $$;
revoke all on function weft.service_event(weft.automation_rules,uuid) from public;


-- A loss outside the editor must persist even if access returns before
-- the next pass. Preserve the first pause boundary across further losses.
create function weft.service_guard() returns trigger
language plpgsql security definer set search_path='' as $$
declare company uuid; prior text := current_setting('weft.company_id',true);
  r weft.automation_rules; edge bigint; head integer; ticket uuid; stamp timestamptz;
begin
  if tg_table_name='companies' then company := new.id; else company := new.company_id; end if;
  perform set_config('weft.company_id',company::text,true);
  -- The generation changes even for a direct, out-of-session update of
  -- weft_auth.users. Its final state covers import_team replacements.
  if tg_table_name='companies' then perform weft.sequence_guard(null); end if;
  if exists(select from weft.automation_rules where company_id=company and service_id is not null) then
    perform weft.lock_team(company);
  end if;
  for r in select * from weft.automation_rules a where a.company_id=company
      and a.service_id is not null and a.service_hold is null
      and weft.service_allowed(a) is not true order by a.id for update loop
    if r.paused then
      select coalesce((select paused_seq from weft.automation_results where company_id=company
        and rule_id=r.id and id=r.revision),(select retry_after from weft.automation_revisions
        where company_id=company and rule_id=r.id and id=r.revision)) into edge;
    else
      edge := r.last_seq;
      if r.trigger_ref='core.record.saved@1' then
        select greatest(edge,max(seq)) into edge from weft.automation_record_events where company_id=company and rule_id=r.id;
      elsif r.trigger_ref='core.contact.status_changed@1' then
        select greatest(edge,max(seq)) into edge from weft.contact_status_changes where company_id=company
          and (contact_id=r.contact_id or merged_from=r.contact_id);
      elsif r.trigger_ref='core.contact.activity_completed@1' then
        select greatest(edge,max(seq)) into edge from weft.activity_completion_events where company_id=company
          and weft.conversation_contact(contact_id)=r.contact_id;
      elsif r.next_due>clock_timestamp() then edge := null;
      end if;
    end if;
    select max(number) into head from weft.automation_revisions where company_id=company and rule_id=r.id;
    ticket := gen_random_uuid();
    stamp := clock_timestamp();
    insert into weft.automation_results(company_id,rule_id,number,at_time,outcome,id,paused_version,
      paused_seq,service_id,entrusted_by,decision_by,decision_role,reason,loss)
      values(company,r.id,head,stamp,'access',ticket,head,edge,r.service_id,r.author,weft.proven_person(),session_user,'access',
        case when r.service_rights is distinct from weft.service_rights(r) or not weft.service_ceiling(r)
          then 'permissions'
          when r.service_scope is distinct from weft.service_scope(r) or r.installation is not null
            or r.action_ref='core.contact.custom_value_changed@1' then 'source'
          else 'recipient' end);
    update weft.automation_rules set paused=true,service_hold='access',revision=ticket,last_result='access',
      last_at=stamp where company_id=company and id=r.id;
  end loop;
  perform set_config('weft.company_id',prior,true);
  return null;
end $$;
revoke all on function weft.service_guard() from public;
create constraint trigger automation_permissions after update of grant_generation on weft.companies
  deferrable initially deferred for each row when (new.grant_generation<>old.grant_generation)
  execute function weft.service_guard();
create constraint trigger automation_rights after update of service_rights,service_scope on weft.automation_rules
  deferrable initially deferred for each row when (new.service_id is not null)
  execute function weft.service_guard();

-- Releasing a privacy hold must not undo an intervening service stop.
create function weft.service_pause() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.service_hold is not null then new.paused := true; end if;
  return new;
end $$;
revoke all on function weft.service_pause() from public;
create trigger service_pause before update on weft.automation_rules
  for each row execute function weft.service_pause();

create or replace function weft.sequence_holds() returns table(id uuid, hold text)
language sql stable security definer set search_path='' as $$
  select s.id,case when weft.conversation_owner(weft.proven_person()) then weft.sequence_hold(s)
    when weft.sequence_hold(s) is not null then 'manual' end
    from weft.conversation_sequences_list() visible
    join weft.conversation_sequences s on s.id=visible.id and s.company_id=weft.require_company()
    where s.web_site is null
$$;

-- Extend the same optimistic lock, pause boundaries, retry corrections
-- and version append used by the previous web and core entry points.
do $$
declare patch record; src text;
begin
  for patch in select * from (values
    ('automation_change(text,jsonb,uuid,uuid,uuid)','  prior uuid;',
      $new$  prior uuid;
  requested text := op;
  offer jsonb;
  decision jsonb;
  was_paused boolean;
  old_service uuid;$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$elsif op in ('pause','assign','edit') then$old$,
      $new$elsif op in ('pause','assign','edit','service','revoke','close','decline','retarget') then$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$    if not found then return null; end if;
    select max(v.number) into edition$old$,
      $new$    if not found then
      if op='close' then
        update weft.sites s set erased_services=s.erased_services-rule_id::text
          where s.company_id=weft.require_company() and s.erased_services->>rule_id::text=expected::text
            and s.id=any(weft.person_sites(person));
        if found then return rule_id; end if;
      end if;
      return null;
    end if;
    if weft.service_hidden(r,person) then return null; end if;
    select max(v.number) into edition$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$    if op='edit' then
      -- Contact$old$,
      $new$    if r.paused and retry_from is null and r.service_block is not null then
      select h.paused_seq into strict retry_from from weft.automation_results h
        where h.company_id=r.company_id and h.rule_id=r.id and h.id=r.service_block;
    end if;
    old_service := r.service_id;
    was_paused := r.paused;
    if op in ('retarget','decline') then
      decision := weft.service_event(r,person);
      if decision is null then return null; end if;
    end if;
    if op in ('service','retarget') then
      perform from weft.contacts where id=r.contact_id for share;
      perform from weft.plugins where id=r.installation for share;
      offer := weft.service_offer(r,person);
      if offer is null or offer->>'token' is distinct from definition->>'token' then return null; end if;
      if op='retarget' and decision->>'replaceable' is distinct from 'true' then return null; end if;
      -- A decision cannot re-open a closed service or renew lost rights.
      if op='retarget' and (r.service_hold is not null and r.service_hold<>'backlog'
          or weft.service_allowed(r) is not true) then
        op := 'pause';
      else
        r.service_id := coalesce(r.service_id,gen_random_uuid());
        r.service_hold := null;
        assignee := person;
        op := 'assign';
      end if;
    elsif op='assign' then
      if weft.service_successor(r,assignee) is not true then return null; end if;
      if (r.service_id is not null or r.service_hold is not distinct from 'closed')
        and weft.automation_access(r,person) is not true then return null; end if;
      r.service_id := null; r.service_scope := null; r.service_rights := null; r.service_hold := null;
    elsif op in ('close','revoke','decline') then
      if r.service_id is null and op<>'decline' then return null; end if;
      if op='revoke' then
        if weft.automation_access(r,person) is not true or not coalesce(definition->>'right'=any(r.service_rights),false) then return null; end if;
        r.service_rights := array_remove(r.service_rights,definition->>'right');
        r.service_hold := 'revoked';
      elsif op='close' then
        r.service_id := null; r.service_rights := null; r.service_scope := null;
        r.service_hold := 'closed';
      else
        r.last_seq := (decision->>'seq')::bigint;
        r.service_block := null;
        insert into weft.automation_results(company_id,rule_id,number,at_time,outcome,occurrence,
          service_id,entrusted_by,decision_by,reason)
          values(r.company_id,r.id,(decision->>'version')::integer,start_at,'refused',decision->>'seq',
            r.service_id,r.author,person,'declined');
        delete from weft.automation_record_events e where e.company_id=r.company_id and e.rule_id=r.id
          and seq=r.last_seq;
        if r.service_id is not null then r.service_hold := 'declined'; end if;
      end if;
      op := 'pause';
    end if;
    if op='edit' then
      -- Contact$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)',
      $old$    if (r.installation is not null and not weft.automation_declared(r))$old$,
      $new$    if requested='service' then
      r.service_scope := weft.service_scope(r);
      r.service_rights := weft.service_rights(r);
      if weft.service_allowed(r) is not true then return null; end if;
    elsif op='edit' and r.service_id is not null and r.service_scope is distinct from weft.service_scope(r) then
      -- The edit is saved, but never delegates the new destination.
      r.service_scope := null; r.service_rights := '{}'; r.service_hold := 'review';
    end if;
    if (r.installation is not null and not weft.automation_declared(r))$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$or (not (r.installation is null and r.paused and op='edit')$old$,
      $new$or (not (op='edit' and (r.service_id is not null or r.service_hold is not distinct from 'closed' or r.installation is null and r.paused))$new$),
    -- A permission confirmation is never an instruction to rewrite a
    -- queued action. Only a separate, one-event decision can replace it.
    ('automation_change(text,jsonb,uuid,uuid,uuid)',
      $old$  if r.trigger_ref='core.record.saved@1' and op='assign' and r.paused then$old$,
      $new$  if requested='retarget' then
    retry_occurrence := decision->>'seq';
    r.author := prior;
  elsif requested='service' or (requested='assign' and r.service_block is not null) then
    retry_occurrence := null;
  elsif r.trigger_ref='core.record.saved@1' and op='assign' and r.paused then$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$  if op<>'edit' then r.paused := op='pause'; end if;$old$,
      $new$  if op<>'edit' then r.paused := op='pause'; end if;
  if r.service_hold is not null then r.paused := true; end if;$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', 'set name=r.name,label=r.label,value=r.value,author=r.author,',
      'set service_id=r.service_id,service_scope=r.service_scope,service_block=r.service_block,
      service_rights=r.service_rights,service_hold=r.service_hold,name=r.name,label=r.label,value=r.value,author=r.author,'),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$'last_at','last_record_skip'$old$,
      $new$'last_at','last_record_skip','service_block'$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$case when r.installation is null then jsonb_build_object('saved_by',person,'operation',op,'saved_at',start_at)$old$,
      $new$case when r.installation is null or old_service is not null or r.service_id is not null
              then jsonb_build_object('saved_by',person,'operation',requested,'saved_at',start_at,
                'previous_service',old_service,'decision',decision-array['seq','replaceable'],
                'withdrawn',case when requested='revoke' then definition->>'right' end)$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$case when op='edit' then retry_from
         when op='pause' and$old$,
      $new$case when r.paused and was_paused then retry_from
         when r.paused and$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', 'array[op,r.id::text,prior::text,r.author::text,edition::text]',
      'array[requested,r.id::text,prior::text,coalesce(r.service_id,r.author)::text,edition::text]'),

    -- Check the head before choosing an occurrence. When the saved
    -- destination differs, the old rights never follow it automatically.
    ('automation_run()','  allowed boolean;',
      '  allowed boolean;
  backlog boolean := false;
  service boolean;
  head_valid boolean;
  protected_event boolean;'),
    ('automation_run()', '    target := r.contact_id;',
      $new$    service := r.service_id is not null;
    head_valid := case when service then r.service_hold is null and weft.service_allowed(r)
      else weft.automation_access(r,r.author) end;
    target := r.contact_id;$new$),
    ('automation_run()', '      if weft.automation_access(r,r.author) then','      if head_valid then'),
    ('automation_run()', $old$    elsif r.trigger_ref='core.contact.status_changed@1' then
      select h.seq$old$,
      $new$    elsif service and head_valid is not true then
      occurrence := null;
    elsif r.trigger_ref='core.contact.status_changed@1' then
      select h.seq$new$),
    ('automation_run()', $old$or (r.installation is null and v.definition->>'retry_occurrence'=event_seq::text)$old$,
      $new$or (r.installation is null and v.definition->>'retry_occurrence'=event_seq::text
            and (not service or v.definition->>'operation'='retarget'))$new$),
    ('automation_run()', $old$    allowed := weft.automation_access(r,r.author);
    if event_seq$old$,
      $new$    -- Keep the original task and due time. Only its recipient changes.
    if snapshot.definition->>'operation'='retarget' and snapshot.definition->>'retry_occurrence'=event_seq::text
       and r.action_ref='core.contact.activity_added@1' then
      select v.definition->>'label',(v.definition->'value')||jsonb_build_object('assignee',r.value->>'assignee')
        into strict r.label,r.value from weft.automation_revisions v where v.company_id=company
          and v.rule_id=r.id and v.number=(snapshot.definition#>>'{decision,version}')::integer;
    end if;
    allowed := case when service then head_valid and weft.service_allowed(r)
      else weft.automation_access(r,r.author) end;
    protected_event := not service and event_seq is not null and r.service_block is not null;
    if protected_event and target_kind='record' then
      allowed := allowed and weft.automation_record_readable(r.author, target)
        and weft.automation_record_readable((r.value->>'recipient')::uuid,target);
    end if;
    backlog := (service and head_valid or protected_event) and event_seq is not null and allowed is not true;
    if event_seq$new$),
    ('automation_run()', $old$      if not allowed and (live.definition->'value')-'recipient'=r.value-'recipient' then$old$,
      $new$      if not service and not protected_event and not allowed and (live.definition->'value')-'recipient'=r.value-'recipient' then$new$),
    -- The queue also contains other sites and versions. Only the saved
    -- source can stop a service. Deleted and protected records stay private.
    ('automation_run()', $old$        when not allowed then 'retired'$old$,
      $new$        when (service or protected_event) and (not weft.subjects_visible(null,'record',target) or not exists(
          select from weft.records d where d.company_id=company and d.id=target and d.data is not null
            and d.site_id=event.site_id and d.version_id=event.version_id)) then 'unreadable'
        when backlog then null
        when not allowed then 'retired'$new$),
    ('automation_run()', 'and weft.automation_record_readable(r.author,target)',
      'and (service or weft.automation_record_readable(r.author,target))'),
    ('automation_run()', '    if not allowed then result',
      '    if allowed is not true then result'),
    ('automation_run()', $old$weft.apply_contact_custom(r.author,receipt,'core.contact.custom_value_changed',r.contact_id,r.value,null)$old$,
      $new$weft.checked_apply_contact_custom(r.author,receipt,'core.contact.custom_value_changed',r.contact_id,r.value,null,service)$new$),
    ('automation_run()', $old$weft.apply_contact_activity(r.author,receipt,r.contact_id,'task',r.label,
          r.value->>'localTime',(r.value->>'assignee')::uuid)$old$,
      $new$weft.checked_apply_contact_activity(r.author,receipt,r.contact_id,'task',r.label,
          r.value->>'localTime',(r.value->>'assignee')::uuid,service)$new$),
    ('automation_run()', 'weft.notify_task_assigned(a,r.author)','weft.checked_notify_task_assigned(a,r.author,service)'),
    ('automation_run()', $old$'acting_for_user',r.author,$old$,
      $new$'acting_for_user',case when not service then r.author end,
          'service',r.service_id,'entrusted_by',case when service then r.author end,$new$),
    ('automation_run()', 'acting_for,assignee_refused)',
      'acting_for,service_id,entrusted_by,reason,assignee_refused)'),
    ('automation_run()', 'pause_seq,case when r.installation is null then r.author end,',
      $new$pause_seq,case when r.installation is null then coalesce(r.service_id,r.author) end,
        r.service_id,case when service then r.author end,case when backlog then 'backlog'
          when service and result='access' then 'access' end,$new$),
    ('automation_run()', $old$not weft.activity_assignee_allowed(r.author,(r.value->>'assignee')::uuid) end$old$,
      $new$not weft.activity_assignee_allowed(case when service then (r.value->>'assignee')::uuid else r.author end,
            (r.value->>'assignee')::uuid) end$new$),
    ('automation_run()', 'set last_seq=event_seq,last_record_skip=skip_reason',
      'set last_seq=event_seq,last_record_skip=skip_reason,service_block=null'),
    ('automation_run()', 'set last_result=result,last_at=at_time,',
      $new$set last_result=result,last_at=at_time,
    service_block=case when backlog then coalesce(service_block,receipt)
      when result<>'saved' then service_block end,
    service_hold=case when service and backlog then 'backlog' when service and result='access' then 'access' end,$new$)
  ) changes(signature, old_part, new_part) loop
    src := pg_get_functiondef(('weft.'||patch.signature)::regprocedure);
    if cardinality(string_to_array(src,patch.old_part))<>2 then
      raise exception 'unexpected definition of % at %',patch.signature,patch.old_part;
    end if;
    execute replace(src,patch.old_part,patch.new_part);
  end loop;
end $$;

-- Keep the previous list shape. Service receipts are never offered as
-- person choices, and closed services keep their immutable attribution.
do $$
declare src text := pg_get_functiondef('weft.automation_list()'::regprocedure);
begin
  src := replace(src,$old$'author',u.name,
      'authorId',r.author$old$,$new$'author',case when r.service_id is not null then 'Service'
        when r.service_hold is distinct from 'closed' then u.name end,
      'authorId',case when r.service_hold is distinct from 'closed' then coalesce(r.service_id,r.author) end$new$);
  src := replace(src,$old$'authorId',v.definition->'author'$old$,
    $new$'authorId',coalesce(v.definition->>'service_id',v.definition->>'author'),
        'entrustedBy',case when v.definition->>'service_id' is not null then v.definition->>'author' end$new$);
  -- Keep the hidden branch independent of the number of receipts,
  -- eligible people and revisions. The old page needs an empty choices list.
  src := replace(src,$old$select pg_catalog.jsonb_build_object('id',r.id,'name',r.name$old$,
    $new$select case when weft.service_hidden(r,viewer) then
      jsonb_build_object('id',r.id,'restricted',true,'history','[]'::jsonb,'name','','trigger','',
        'choices','[]'::jsonb,'result',null,'at',null,'resultVersion',null,'enabled',false)
      else pg_catalog.jsonb_build_object('id',r.id,'name',r.name$new$);
  src := replace(src,$old$from weft_auth.users v where weft.automation_access(r,v.id)),'[]'::jsonb))$old$,
    $new$from weft_auth.users v where weft.automation_access(r,v.id)
      and ((r.service_id is null and r.service_hold is distinct from 'closed') or weft.person_name_for(viewer,v.id) is not null)
      and weft.service_successor(r,v.id)),'[]'::jsonb)) end$new$);
  src := replace(src,$old$begin
  perform weft.automation_owner();
  return query$old$,$new$declare item jsonb; viewer uuid := weft.automation_owner();
begin
  for item in$new$);
  if strpos(src,'for item in')=0 or strpos(src,'order by r.name,r.id;')=0 then
    raise exception 'missing automation list boundary';
  end if;
  execute replace(src,'order by r.name,r.id;',$new$order by r.id loop
    if jsonb_path_exists(item->'history','$[*] ? (@.entrustedBy != null)') then
      if not (item->'choices' @> jsonb_build_array(jsonb_build_object('id',viewer))) then
        item := item || jsonb_build_object('name','','history','[]'::jsonb,
          'result',null,'at',null,'resultVersion',null);
      elsif item->>'trigger'='core.record.saved@1' and item->>'result' is not null and not exists(
        select from weft.automation_results h
          left join weft.audit_facts f on f.company_id=h.company_id and f.id=h.id and f.target_kind='record'
          left join weft.automation_record_events e on e.company_id=h.company_id and e.rule_id=h.rule_id
            and e.seq=h.occurrence::bigint
        where h.company_id=weft.require_company() and h.rule_id=(item->>'id')::uuid
          and h.at_time=(item->>'at')::timestamptz and h.outcome=item->>'result'
          and ((h.occurrence is null and f.id is null and h.outcome='access')
            or weft.automation_record_readable(viewer,coalesce(f.target_id,e.record_id)))) then
        item := item || jsonb_build_object('result',null,'at',null,'resultVersion',null);
      end if;
    end if;
    return next item;
  end loop;$new$);
end $$;

create function weft.service_summary(entry jsonb,viewer uuid) returns jsonb
language plpgsql volatile set search_path='' as $$
declare r weft.automation_rules; visible boolean; log jsonb; last_run jsonb; proposal jsonb; decision jsonb;
begin
  select * into strict r from weft.automation_rules where company_id=weft.require_company() and id=(entry->>'id')::uuid;
  visible := weft.service_source(r,viewer);
  if visible then
    proposal := weft.service_offer(r,viewer);
    decision := weft.service_event(r,viewer);
    select jsonb_agg(jsonb_build_object('version',d.number,'op',d.operation,
      'by',weft.person_name_for(viewer,d.actor),'outside',d.outside,'event',d.event,'loss',d.loss,
      'recipient',case when d.operation='retarget' then weft.person_name_for(viewer,d.recipient) end,
      'at',d.stamp,'right',d.withdrawn) order by d.stamp desc,d.number desc) into log from (
      select v.number,v.definition->>'operation' as operation,(v.definition->>'saved_by')::uuid as actor,
        false as outside,v.definition->'decision' as event,(v.definition->>'saved_at')::timestamptz as stamp,
        v.definition->>'withdrawn' as withdrawn,null::text as loss,
        case when v.definition->>'operation'='retarget' then
          coalesce(v.definition#>>'{value,assignee}',v.definition#>>'{value,recipient}')::uuid end as recipient
        from weft.automation_revisions v where v.company_id=r.company_id and v.rule_id=r.id
          and (v.definition->>'service_id' is not null or v.definition->>'previous_service' is not null
            or v.definition->>'operation' in ('decline','retarget'))
      union all
      select h.number,'access',h.decision_by,h.decision_by is null,null,h.at_time,null,h.loss,null
        from weft.automation_results h where h.company_id=r.company_id and h.rule_id=r.id
          and h.reason='access' and h.decision_role is not null
    ) d;
    if entry->>'result' is not null and log is not null then
      select jsonb_build_object('by',weft.person_name_for(viewer,h.entrusted_by),'id',h.service_id)
        into last_run from weft.automation_results h where h.company_id=r.company_id
        and h.rule_id=r.id and h.at_time=r.last_at and h.service_id is not null;
    end if;
  end if;
  return jsonb_build_object('name',case when visible and (r.service_id is not null or r.service_hold='closed') then r.name else entry->>'name' end,
    'merged',visible and r.contact_id is not null and weft.conversation_contact(r.contact_id)<>r.contact_id,
    'offer',proposal,'serviceId',r.service_id,
    'sponsor',case when r.service_id is not null and visible then weft.person_name_for(viewer,r.author) end,
    'rights',case when visible and r.service_scope=weft.service_scope(r) then r.service_rights end,
    'hold',case when visible or r.service_hold='closed' then r.service_hold end,
    'canDecline',decision is not null,'event',decision-'seq',
    'serviceLog',coalesce(log,'[]'::jsonb),'serviceRun',last_run);
end $$;
revoke all on function weft.service_summary(jsonb,uuid) from public;

do $$
declare src text := pg_get_functiondef('weft.automation_register()'::regprocedure);
begin
  src := replace(src,$old$order by a->>'id' loop$old$,
    $new$order by a->>'id' loop
    if r ? 'restricted' then
      -- The previous renderer expects choices, trigger and effect.
      -- These constants are unrelated to the protected definition.
      return next jsonb_build_object('id',r->>'id','kind','restricted',
        'choices','[]'::jsonb,'trigger','','effect','plugin');
      continue;
    end if;$new$);
  -- The old renderer gets a disabled row with no actions. The new page
  -- offers only close, using a fresh token unrelated to the last revision.
  src := replace(src,'  enabled := weft.conversations_enabled();',$new$  return query
    select jsonb_build_object('id',e.key,'revision',e.value,'kind','rule','erased',true,
        'trigger','','effect','plugin','choices','[]'::jsonb,'paused',true,'enabled',false)
      from weft.sites s cross join lateral jsonb_each_text(s.erased_services) e
      where s.company_id=weft.require_company()
        and s.id=any(weft.person_sites(viewer))
      order by e.key;
  enabled := weft.conversations_enabled();$new$);
  execute replace(src,$old$return next (r-'action') ||$old$,
    $new$return next (r-'action') || weft.service_summary(r,viewer) ||$new$);
end $$;

-- Enrich only facts that survived the ordinary history filter and page
-- cursor. A service can close without breaking the link to any receipt.
do $$
declare src text := pg_get_functiondef('weft.record_history_for(text,uuid,uuid)'::regprocedure);
  anchor text := '  if result is null or p_kind<>''contact'' then return result; end if;';
begin
  if strpos(src,anchor)=0 then raise exception 'missing history boundary'; end if;
  execute replace(src,anchor,$new$  if result is not null and p_kind in ('contact','record') then
    result := jsonb_set(result,'{rows}',(
      select coalesce(jsonb_agg(case when h.service_id is null then r.item else
        r.item||jsonb_build_object('service',jsonb_build_object('id',h.service_id,'version',h.number,
          'by',weft.person_name_for(weft.require_full_person(),h.entrusted_by))) end order by r.ord),'[]')
        from jsonb_array_elements(result->'rows') with ordinality r(item,ord)
        left join weft.automation_results h on h.company_id=weft.require_company()
          and h.id=(r.item->>'id')::uuid and h.outcome='saved'));
  end if;
$new$||anchor);
end $$;
