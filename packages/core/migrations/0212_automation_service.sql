-- SPDX-License-Identifier: AGPL-3.0-only
-- A service is a capability of one rule, never an account. The existing
-- author FK records the owner who approved its use. No auth or team row.
alter table weft.automation_rules
  add column service_id uuid,
  add column service_scope jsonb,
  add column service_rights text[],
  add column service_hold text;
create unique index automation_service_identity on weft.automation_rules(service_id) where service_id is not null;
alter table weft.automation_results
  add column service_id uuid,
  add column entrusted_by uuid,
  add column decision_by uuid,
  add column decision_role text,
  add column reason text;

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

-- One selector for queued native events, used only after checking the
-- viewer's source. Never report counts. Paused intervals are excluded,
-- including the still-open interval before the next resume.
create function weft.service_obstacle(r weft.automation_rules,viewer uuid)
returns boolean language plpgsql stable set search_path='' as $$
declare edge bigint; item record; candidate weft.automation_rules := r;
begin
  if r.installation is not null or not exists(select from weft.automation_revisions
      where company_id=r.company_id and rule_id=r.id and number>1) then return false; end if;
  if r.paused then
    select coalesce((select paused_seq from weft.automation_results where company_id=r.company_id
      and rule_id=r.id and id=r.revision),(select retry_after from weft.automation_revisions
      where company_id=r.company_id and rule_id=r.id and id=r.revision),r.last_seq) into edge;
  end if;
  for item in
    select distinct v.number,v.definition from (
      select h.seq,null::uuid as site_id,null::uuid as version_id from weft.contact_status_changes h
        join weft.audit_facts a on a.company_id=h.company_id and a.id=h.call_id
        where h.company_id=r.company_id and h.contact_id=r.contact_id and h.seq>r.last_seq
          and a.outcome='succeeded' and a.action_id='core.contact.status_changed'
          and a.action_version=1 and a.target_id=r.contact_id and a.target_kind='contact'
      union all
      select e.seq,e.site_id,e.version_id from weft.automation_record_events e
        where e.company_id=r.company_id and e.rule_id=r.id and e.seq>r.last_seq
          and weft.subjects_visible(null,'record',e.record_id)
          and weft.automation_record_readable(viewer,e.record_id)
    ) q cross join lateral (
      select d.* from weft.automation_revisions d where d.company_id=r.company_id and d.rule_id=r.id
        and (d.after_seq<q.seq or d.definition->>'retry_occurrence'=q.seq::text)
        order by d.number desc limit 1
    ) v where (edge is null or q.seq<=edge)
      and (q.site_id is null or (q.site_id=(v.definition#>>'{value,siteId}')::uuid
          and q.version_id=(v.definition#>>'{value,versionId}')::uuid))
      and not exists(
      select from weft.automation_revisions gap where gap.company_id=r.company_id and gap.rule_id=r.id
        and q.seq>gap.skip_after and q.seq<=gap.after_seq)
  loop
    candidate.value := item.definition->'value';
    -- The record worker can use the corrected recipient when the old
    -- one lost access to this same record source.
    if r.trigger_ref='core.record.saved@1' and candidate.value-'recipient'=r.value-'recipient'
      and not weft.automation_record_scope((candidate.value->>'recipient')::uuid,candidate.value)
      then continue; end if;
    if weft.service_scope(candidate) is distinct from weft.service_scope(r) then return true; end if;
  end loop;
  return false;
end $$;
revoke all on function weft.service_obstacle(weft.automation_rules,uuid) from public;

-- Include the live site, plugin context, field uniqueness and warning in
-- the confirmation, even when the definition UUID itself did not change.
create function weft.service_offer(r weft.automation_rules,viewer uuid) returns jsonb
language plpgsql stable set search_path='' as $$
declare site_name text; warning boolean;
begin
  if weft.automation_access(r,viewer) is not true or weft.purpose_on_hold(r.id) then return null; end if;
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
  warning := weft.service_obstacle(r,viewer);
  return jsonb_build_object('site',site_name,'rights',r.service_rights,'warning',warning,
    'token',md5(jsonb_build_array(r.revision,r.service_scope,r.service_rights,site_name,warning)::text));
end $$;
revoke all on function weft.service_offer(weft.automation_rules,uuid) from public;

-- A blocked event can be declined only if no person can take both the
-- current rule and that event. A denial never discloses an occurrence.
create function weft.service_decline(r weft.automation_rules, viewer uuid, commit_it boolean)
returns boolean language plpgsql volatile set search_path='' as $$
declare blocked weft.automation_results; old_rule weft.automation_rules := r;
begin
  if r.service_hold is distinct from 'backlog' or not r.paused
    or weft.automation_access(r,viewer) is not true then return false; end if;
  select * into blocked from weft.automation_results h where h.company_id=r.company_id
    and h.rule_id=r.id and h.at_time=r.last_at and h.reason='backlog' and h.occurrence is not null;
  if not found or blocked.occurrence::bigint<=r.last_seq then return false; end if;
  select definition->'value',definition->>'label' into old_rule.value,old_rule.label
    from weft.automation_revisions where company_id=r.company_id and rule_id=r.id and number=blocked.number;
  if r.contact_id is null and not exists(
    select from weft.automation_record_events e where e.company_id=r.company_id and e.rule_id=r.id
      and e.seq=blocked.occurrence::bigint and weft.automation_record_readable(viewer,e.record_id)
      and weft.subjects_visible(null,'record',e.record_id)) then return false; end if;
  if exists(select from weft_auth.users u where u.deactivated_at is null
    and weft.automation_access(r,u.id) and weft.automation_access(old_rule,u.id)) then return false; end if;
  if commit_it then
    insert into weft.automation_results(company_id,rule_id,number,at_time,outcome,occurrence,
      service_id,entrusted_by,decision_by,reason)
      values(r.company_id,r.id,blocked.number,clock_timestamp(),'refused',blocked.occurrence,
        r.service_id,r.author,viewer,'declined');
    delete from weft.automation_record_events where company_id=r.company_id and rule_id=r.id
      and seq=blocked.occurrence::bigint;
  end if;
  return true;
end $$;
revoke all on function weft.service_decline(weft.automation_rules,uuid,boolean) from public;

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
      paused_seq,service_id,entrusted_by,decision_by,decision_role,reason)
      values(company,r.id,head,stamp,'access',ticket,head,edge,r.service_id,r.author,weft.proven_person(),session_user,'access');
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
  was_paused boolean;
  old_service uuid;$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$elsif op in ('pause','assign','edit') then$old$,
      $new$elsif op in ('pause','assign','edit','service','revoke','close','decline') then$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$    if op='edit' then
      -- Contact$old$,
      $new$    old_service := r.service_id;
    was_paused := r.paused;
    if op='service' then
      perform from weft.contacts where id=r.contact_id for share;
      perform from weft.plugins where id=r.installation for share;
      offer := weft.service_offer(r,person);
      if offer is null or offer->>'token' is distinct from definition->>'token' then return null; end if;
      r.service_id := coalesce(r.service_id,gen_random_uuid());
      r.service_hold := null;
      assignee := person;
      op := 'assign';
    elsif op='assign' then
      if (r.service_id is not null or r.service_hold is not distinct from 'closed')
        and weft.automation_access(r,person) is not true then return null; end if;
      r.service_id := null; r.service_scope := null; r.service_rights := null; r.service_hold := null;
    elsif op in ('close','revoke','decline') then
      if r.service_id is null then return null; end if;
      if op='revoke' then
        if weft.automation_access(r,person) is not true or not coalesce(definition->>'right'=any(r.service_rights),false) then return null; end if;
        r.service_rights := array_remove(r.service_rights,definition->>'right');
        r.service_hold := 'revoked';
      elsif op='close' then
        r.service_id := null; r.service_rights := null; r.service_scope := null;
        r.service_hold := 'closed';
      else
        if not weft.service_decline(r,person,true) then return null; end if;
        select occurrence::bigint into r.last_seq from weft.automation_results h where company_id=r.company_id
          and h.rule_id=r.id and at_time=r.last_at and reason='backlog';
        r.service_hold := 'declined';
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
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$  if op<>'edit' then r.paused := op='pause'; end if;$old$,
      $new$  if op<>'edit' then r.paused := op='pause'; end if;
  if r.service_hold is not null then r.paused := true; end if;$new$),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', 'set name=r.name,label=r.label,value=r.value,author=r.author,',
      'set service_id=r.service_id,service_scope=r.service_scope,
      service_rights=r.service_rights,service_hold=r.service_hold,name=r.name,label=r.label,value=r.value,author=r.author,'),
    ('automation_change(text,jsonb,uuid,uuid,uuid)', $old$case when r.installation is null then jsonb_build_object('saved_by',person,'operation',op,'saved_at',start_at)$old$,
      $new$case when r.installation is null or old_service is not null or r.service_id is not null
              then jsonb_build_object('saved_by',person,'operation',requested,'saved_at',start_at,
                'previous_service',old_service,'withdrawn',case when requested='revoke' then definition->>'right' end)$new$),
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
  head_valid boolean;'),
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
    ('automation_run()', $old$    allowed := weft.automation_access(r,r.author);
    if event_seq$old$,
      $new$    allowed := case when service then head_valid and weft.service_allowed(r)
      else weft.automation_access(r,r.author) end;
    backlog := service and head_valid and event_seq is not null and
      r.service_scope is distinct from weft.service_scope(r);
    if event_seq$new$),
    ('automation_run()', $old$      if not allowed and (live.definition->'value')-'recipient'=r.value-'recipient' then$old$,
      $new$      if not allowed and (live.definition->'value')-'recipient'=r.value-'recipient'
        and (not service or not weft.automation_record_scope((r.value->>'recipient')::uuid,r.value)) then$new$),
    ('automation_run()', $old$        allowed := weft.automation_access(r,r.author);$old$,
      $new$        allowed := case when service then weft.service_allowed(r) else weft.automation_access(r,r.author) end;
        backlog := false;$new$),
    ('automation_run()', $old$        when not allowed then 'retired'$old$,
      $new$        when not allowed and not backlog then 'retired'$new$),
    ('automation_run()', 'and weft.automation_record_readable(r.author,target)',
      'and (service or weft.automation_record_readable(r.author,target))'),
    ('automation_run()', 'and d.site_id=event.site_id and d.version_id=event.version_id',
      'and d.site_id=event.site_id and d.version_id=event.version_id and d.data is not null'),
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
    ('automation_run()', 'set last_result=result,last_at=at_time,',
      $new$set last_result=result,last_at=at_time,
    service_hold=case when backlog then 'backlog' when service and result='access' then 'access' end,$new$)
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
  -- The earlier core API also returns revisions. Keep the same shape,
  -- but do not expose service history, titles or times through this route.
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
declare r weft.automation_rules; visible boolean; log jsonb; last_run jsonb; proposal jsonb;
begin
  select * into strict r from weft.automation_rules where company_id=weft.require_company() and id=(entry->>'id')::uuid;
  visible := entry->'choices' @> jsonb_build_array(jsonb_build_object('id',viewer));
  if visible then
    proposal := weft.service_offer(r,viewer);
    select jsonb_agg(jsonb_build_object('version',v.number,'op',v.definition->>'operation',
      'by',weft.person_name_for(viewer,(v.definition->>'saved_by')::uuid),
      'at',v.definition->>'saved_at','right',v.definition->>'withdrawn') order by v.number desc)
      into log from weft.automation_revisions v where v.company_id=r.company_id and v.rule_id=r.id
      and (v.definition->>'service_id' is not null or v.definition->>'previous_service' is not null);
    if entry->>'result' is not null and log is not null then
      select jsonb_build_object('by',weft.person_name_for(viewer,h.entrusted_by),'id',h.service_id)
        into last_run from weft.automation_results h where h.company_id=r.company_id
        and h.rule_id=r.id and h.at_time=r.last_at and h.service_id is not null;
    end if;
  end if;
  return jsonb_build_object('offer',proposal,'serviceId',r.service_id,
    'sponsor',case when r.service_id is not null and visible then weft.person_name_for(viewer,r.author) end,
    'rights',case when visible and r.service_scope=weft.service_scope(r) then r.service_rights end,
    'hold',case when visible or r.service_hold='closed' then r.service_hold end,
    'canDecline',case when visible then weft.service_decline(r,viewer,false) else false end,
    'serviceLog',coalesce(log,'[]'::jsonb),'serviceRun',last_run);
end $$;
revoke all on function weft.service_summary(jsonb,uuid) from public;

do $$
declare src text := pg_get_functiondef('weft.automation_register()'::regprocedure);
begin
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
