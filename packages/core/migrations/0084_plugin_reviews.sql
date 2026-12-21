-- SPDX-License-Identifier: AGPL-3.0-only
-- A signed record binding fixes the operation, resource and key. The assistant
-- supplies only the contact, new fields and (for replacements) current version.
alter table weft.private_plugin_packages add column assistant_writes text[] not null default '{}',
  add column write_revision uuid not null default gen_random_uuid();
create or replace function weft.reset_plugin_reads() returns trigger language plpgsql set search_path='' as $$
begin
  if old.package_digest is distinct from new.package_digest then
    new.assistant_reads := '{}';
    new.assistant_writes := '{}';
  end if;
  if old.assistant_writes is distinct from new.assistant_writes then new.write_revision := gen_random_uuid(); end if;
  return new;
end $$;
create or replace function weft.clear_uninstalled_reads() returns trigger language plpgsql set search_path='' as $$
begin
  update weft.private_plugin_packages set assistant_reads='{}',assistant_writes='{}'
    where company_id=new.company_id and plugin=new.id
      and (cardinality(assistant_reads)>0 or cardinality(assistant_writes)>0);
  return new;
end $$;

-- Removing write approvals rotates write_revision, invalidating pending decisions
-- even if the owner later grants the same set of actions again.
create function weft.clear_inactive_writes() returns trigger language plpgsql set search_path='' as $$
begin
  update weft.private_plugin_packages set assistant_writes='{}'
    where company_id=new.company_id and plugin=new.id and cardinality(assistant_writes)>0;
  return new;
end $$;

revoke all on function weft.clear_inactive_writes() from public;
create trigger clear_inactive_writes after update of state,integrity_failed on weft.plugins
  for each row when (new.state<>'uninstalled_retained' and
    (new.state is distinct from old.state or new.integrity_failed is distinct from old.integrity_failed)
    and (new.state<>'enabled' or new.integrity_failed))
  execute function weft.clear_inactive_writes();

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team,assistant)
values ('core.plugin.write_enabled',1,'plugin','{}',365,'plugin','update','{lifecycle}',true,'excluded'),
       ('core.plugin.write_disabled',1,'plugin','{}',365,'plugin','update','{lifecycle}',true,'excluded'),
       ('core.plugin.record.applied',1,'contact','{}',365,'contact','update','{notes}',true,'exposed'),
       ('core.plugin.record.reviewed',1,'contact','{}',365,'contact','update','{notes}',true,'confirmable'),
       ('core.plugin.record.reversed',1,'contact','{}',365,'contact','update','{notes}',true,'excluded');
insert into weft_meta.assistant_reviews(tool,action_id) values ('plugin.review','core.plugin.record.reviewed');

create function weft.private_write_actions() returns table(
  installation uuid,plugin_id text,digest text,action text,enabled boolean,resource text,
  record_key text,op text,risk text,revision uuid,active boolean
) language sql stable set search_path='' as $$
  select p.id,p.plugin_id,k.package_digest,a->>'id',a->>'id'=any(k.assistant_writes),
    r->>'resource',r->>'key',r->>'op',a->>'risk',k.write_revision,p.state='enabled' and not p.integrity_failed
  from weft.private_plugin_packages k join weft.plugins p on p.company_id=k.company_id and p.id=k.plugin
  cross join lateral jsonb_array_elements(p.manifest->'actions') a
  cross join lateral (select a->'record') binding(r)
  where k.company_id=weft.require_company() and p.state<>'uninstalled_retained'
    and p.manifest=k.manifest and k.code_digest is not null and length(a->>'id') between 1 and 57
    and r->'mcp'='true' and r->>'op' in ('create','update') and a->>'risk'<>'read'
    and a->'effects'='["records.write"]' and coalesce(a->'calls','[]')='[]' and not a ? 'mcp'
    and weft.plugin_record_declared(p.manifest,r->>'resource',r->>'op',
      case when r->>'op'='create' then array['record_key','label','value'] else array['label','value'] end)
    and not exists (
      select from jsonb_array_elements(p.manifest->'ui') v
      cross join lateral jsonb_array_elements(v#>'{content,blocks}') b
      join jsonb_array_elements(p.manifest->'actions') x on b->>'action'=concat(x->>'id','@',x->>'version')
      where b->>'component'='button' and x#>>'{record,resource}'=r->>'resource')
$$;
revoke all on function weft.private_write_actions() from public;

create function weft.plugin_tool_settings() returns table(
  installation uuid,plugin_id text,digest text,action text,enabled boolean,resource text,fields text[],
  op text,risk text,active boolean
) language sql stable security definer set search_path='' as $$
  select r.*, 'read','read',p.state='enabled' and not p.integrity_failed
    from weft.plugin_read_settings() r join weft.plugins p on p.id=r.installation
  union all
  select installation,plugin_id,digest,action,enabled,resource,array[record_key],op,risk,active
    from weft.private_write_actions() where weft.can_manage_plugins(weft.require_full_person())
      and (weft.current_proof()).credential='web'
$$;
revoke all on function weft.plugin_tool_settings() from public;
grant execute on function weft.plugin_tool_settings() to weft_business;

create function weft.plugin_write_set(p_id uuid,p_digest text,p_action text,p_enabled boolean) returns void
language plpgsql security definer set search_path='' as $$
declare person uuid := weft.require_full_person(); item record;
begin
  perform weft.lock_team(weft.require_company());
  begin
    perform weft.import_require_owner();
  exception when insufficient_privilege then
    raise exception 'plugin_read_owner_required' using errcode='42501';
  end;
  select * into strict item from weft.plugin_tool_settings()
    where installation=p_id and digest=p_digest and action=p_action and op<>'read';
  if p_enabled and not item.active then raise exception 'plugin unavailable' using errcode='42501'; end if;
  if item.enabled=p_enabled then return; end if;
  if p_enabled is null then raise exception 'missing decision'; end if;
  update weft.private_plugin_packages set assistant_writes=case when p_enabled
    then array_append(assistant_writes,p_action) else array_remove(assistant_writes,p_action) end
    where company_id=weft.require_company() and plugin=p_id and package_digest=p_digest;
  if not found then raise exception 'package changed'; end if;
  perform weft.plugin_fact(p_id,case when p_enabled then 'write_enabled' else 'write_disabled' end,
    person,array[item.plugin_id,p_action,p_digest]);
end $$;
revoke all on function weft.plugin_write_set(uuid,text,text,boolean) from public;
grant execute on function weft.plugin_write_set(uuid,text,text,boolean) to weft_business;

create function weft.assistant_private_writes() returns table(
  installation uuid, action text, manifest jsonb, manifest_text text, digests jsonb,
  publisher_key text, package_digest text, code_digest text, approval jsonb,revision uuid
) language sql stable security definer set search_path='' as $$
  select w.installation,w.action,k.manifest,k.manifest_text,k.digests,k.publisher_key,
         k.package_digest,k.code_digest,k.approval,w.revision
    from weft.private_write_actions() w join weft.private_plugin_packages k on k.plugin=w.installation
    where w.enabled and w.active and (weft.current_proof()).credential='assistant'
      and (weft.current_proof()).level='write' and weft.require_full_person() is not null
$$;
revoke all on function weft.assistant_private_writes() from public;
grant execute on function weft.assistant_private_writes() to weft_assistant;

create function weft.plugin_write_plan(p_target uuid,p_input jsonb,p_review boolean) returns jsonb
language plpgsql stable set search_path='' as $$
declare
  w record;
  person uuid := weft.require_full_person();
  c weft.contacts;
  d weft.plugin_data;
begin
  select * into w from weft.private_write_actions()
    where installation=(p_input->>'installation')::uuid and digest=p_input->>'digest'
      and revision=(p_input->>'revision')::uuid and action=p_input->>'action'
      and enabled and active and (risk<>'internal_write')=p_review;
  if not found or (select count(*) from (
    select action from weft.private_write_actions() where enabled and active
    union all select r.action from weft.private_read_actions() r join weft.plugins p on p.id=r.installation
      where r.enabled and p.state='enabled' and not p.integrity_failed
  ) t where replace(t.action,'.','_')=replace(w.action,'.','_'))<>1 then
    raise exception 'plugin unavailable' using errcode='42501';
  end if;
  select * into c from weft.contacts where id=p_target and merged_into is null;
  if not found or not weft.grant_covers(person,'contact','update','{notes}',p_target,array[c.site_id],c.assignee)
    or not weft.grant_covers(person,'contact','read','{notes}',p_target,array[c.site_id],c.assignee) then
    raise exception 'contact unavailable' using errcode='42501';
  end if;
  if jsonb_typeof(p_input->'label') is distinct from 'string' or octet_length(p_input->>'label') not between 1 and 256
    or jsonb_typeof(p_input->'value') is distinct from 'string' or octet_length(p_input->>'value') not between 1 and 256
    or p_input-array['installation','digest','revision','action','label','value','expectedVersion']<>'{}' then
    raise exception 'invalid fields' using errcode='22023';
  end if;
  select * into d from weft.plugin_data where plugin=w.installation and contact_id=p_target
    and resource=w.resource and record_key=w.record_key;
  if (w.op='create' and (d.id is not null or p_input?'expectedVersion')) or
     (w.op='update' and (d.id is null or to_jsonb(d.version) is distinct from p_input->'expectedVersion'
       or exists(select from weft.record_subjects where kind='plugin' and record_id=d.id))) then
    raise exception 'record unavailable or changed' using errcode='42501';
  end if;
  return to_jsonb(w)||jsonb_build_object('id',d.id,'version',d.version);
end $$;
revoke all on function weft.plugin_write_plan(uuid,jsonb,boolean) from public;

alter function weft.review_plan(text,uuid,jsonb,uuid) rename to review_before_plugins;
create function weft.review_plan(p_action text,p_target uuid,p_input jsonb,p_origin uuid)
returns jsonb language plpgsql set search_path='' as $$
declare binding jsonb;
begin
  if p_action<>'core.plugin.record.reviewed' then
    return weft.review_before_plugins(p_action,p_target,p_input,p_origin);
  end if;
  binding := weft.plugin_write_plan(p_target,p_input,true);
  return jsonb_build_object('steps',jsonb_build_array(weft.review_step(null,p_action,p_target,p_input)),
    'input',p_input,'snapshot',jsonb_build_object(
      'label',(select label from weft.assistant_connections where id=p_origin and level='write'),
      'view',jsonb_build_object('action',p_action,'target',p_target,'contacts','[]'::jsonb,'destination',null,
        'pluginWrite',binding||jsonb_build_object('label',p_input->'label','value',p_input->'value',
          'contactName',(select c.name from weft.contacts c where c.id=p_target and
            weft.grant_covers(weft.require_full_person(),'contact','read','{name}',c.id,array[c.site_id],c.assignee))),
        'timeZone',(select time_zone from weft.companies where id=weft.require_company()))));
end $$;
revoke all on function weft.review_plan(text,uuid,jsonb,uuid) from public;

create function weft.plugin_assistant_apply(p_call uuid,p_action text,p_target uuid,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  company uuid := weft.team_effect(p_call,p_action,'contact',p_target,p_input);
  reviewed boolean := p_action='core.plugin.record.reviewed';
  binding jsonb;
  d weft.plugin_data;
  prior jsonb;
begin
  if p_action not in ('core.plugin.record.applied','core.plugin.record.reviewed')
    or (weft.current_proof()).credential is distinct from
      (case when reviewed then 'assistant_confirmed' else 'assistant' end) then
    raise exception 'assistant required' using errcode='42501';
  end if;
  binding := weft.plugin_write_plan(p_target,p_input,reviewed);
  if binding->>'op'='create' then
    insert into weft.plugin_data(company_id,plugin,contact_id,resource,record_key,label,value)
      values(company,(binding->>'installation')::uuid,p_target,binding->>'resource',binding->>'record_key',
        p_input->>'label',p_input->'value') returning * into d;
  else
    select * into strict d from weft.plugin_data where id=(binding->>'id')::uuid
      and version=(binding->>'version')::integer for update;
    prior := jsonb_build_object('label',d.label,'value',d.value);
    update weft.plugin_data set label=p_input->>'label',value=p_input->'value',version=version+1
      where id=d.id returning * into d;
  end if;
  binding := binding||jsonb_build_object('id',d.id,'version',d.version,'previous',prior);
  update weft.team_effects set previous=array[binding::text] where id=p_call;
  return jsonb_build_object('receipt',binding::text,'package',(select jsonb_build_object(
    'installation',plugin,'company',company_id,'action',binding->>'action','manifest',manifest,
    'manifest_text',manifest_text,'digests',digests,'publisher_key',publisher_key,
    'package_digest',package_digest,'code_digest',code_digest,'approval',approval)
    from weft.private_plugin_packages where plugin=d.plugin));

end $$;
revoke all on function weft.plugin_assistant_apply(uuid,text,uuid,jsonb) from public;
grant execute on function weft.plugin_assistant_apply(uuid,text,uuid,jsonb) to weft_assistant,weft_business;

alter function weft.history_inverse(uuid,weft.audit_facts) rename to history_before_plugin_writes;
create function weft.history_inverse(p_person uuid,f weft.audit_facts) returns jsonb
language plpgsql stable set search_path='' as $$
declare b jsonb; d weft.plugin_data;
begin
  if f.action_id not in ('core.plugin.record.applied','core.plugin.record.reviewed','core.plugin.record.reversed') then
    return weft.history_before_plugin_writes(p_person,f);
  end if;
  if (weft.current_proof()).credential is distinct from 'web' or f.outcome<>'succeeded' then return null; end if;
  perform weft.audit_admitted('user',p_person::text,'core.plugin.record.reversed',1,'contact',f.target_id);
  select (body#>>'{previous,0}')::jsonb into b from weft.audit_content where fact_id=f.id;
  if not found or not exists(select from weft.private_write_actions() w where w.active
    and w.installation=(b->>'installation')::uuid and w.digest=b->>'digest' and w.action=b->>'action')
    or not exists(select from weft.contacts c where c.id=f.target_id and c.merged_into is null
      and weft.grant_covers(p_person,'contact','read','{notes}',c.id,array[c.site_id],c.assignee)) then return null; end if;
  select * into d from weft.plugin_data where plugin=(b->>'installation')::uuid and contact_id=f.target_id
    and resource=b->>'resource' and record_key=b->>'record_key';
  if b->>'op'='restore' then
    if d.id is not null or exists(
      select from weft.audit_content ac join weft.audit_facts af on af.id=ac.fact_id
      where af.target_id=f.target_id and af.occurred_at>=f.occurred_at
      and case when af.action_id='core.plugin.record.reversed'
        then (ac.body#>>'{previous,0}')::jsonb->>'source'=f.id::text else false end)
      then return null; end if;
  elsif d.id is distinct from (b->>'id')::uuid or d.version is distinct from (b->>'version')::integer
    or exists(select from weft.record_subjects where kind='plugin' and record_id=d.id) then return null;
  end if;
  return jsonb_build_object('source',f.action_id||'@1','action','core.plugin.record.reversed@1',
    'kind','contact','id',f.target_id,'input',jsonb_build_object('fact',f.id));
exception when insufficient_privilege then return null;
end $$;
revoke all on function weft.history_inverse(uuid,weft.audit_facts) from public;

create function weft.plugin_assistant_reverse(p_call uuid,p_target uuid,p_fact uuid) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  company uuid := weft.team_effect(p_call,'core.plugin.record.reversed','contact',p_target,null);
  person uuid := weft.require_web_credential();
  b jsonb;
  d weft.plugin_data;
  prior jsonb;
begin
  if weft.history_inverse(person,weft.history_anchor_fact('contact',p_target,p_fact))->>'action'
      is distinct from 'core.plugin.record.reversed@1' then
    raise exception 'plugin record changed or key occupied' using errcode='42501';
  end if;
  select (body#>>'{previous,0}')::jsonb into strict b from weft.audit_content where fact_id=p_fact;
  if b->>'op'='restore' then
    insert into weft.plugin_data(company_id,id,plugin,contact_id,resource,record_key,label,value,version)
      values(company,(b->>'id')::uuid,(b->>'installation')::uuid,p_target,b->>'resource',b->>'record_key',
        b#>>'{previous,label}',b#>'{previous,value}',(b->>'version')::integer+1) returning * into d;
    b := b||jsonb_build_object('op','create','version',d.version,'previous',null);
  else
    select * into strict d from weft.plugin_data where id=(b->>'id')::uuid
      and version=(b->>'version')::integer for update;
    prior := jsonb_build_object('label',d.label,'value',d.value);
    if b->>'op'='create' then
      delete from weft.plugin_data where id=d.id;
      b := b||jsonb_build_object('op','restore');
    else
      update weft.plugin_data set label=b#>>'{previous,label}',value=b#>'{previous,value}',version=version+1
        where id=d.id returning * into d;
    end if;
    b := b||jsonb_build_object('version',d.version,'previous',prior);
  end if;
  b := b||jsonb_build_object('source',p_fact);
  update weft.team_effects set previous=array[b::text] where id=p_call;
  return jsonb_build_object('receipt',b::text);
end $$;
revoke all on function weft.plugin_assistant_reverse(uuid,uuid,uuid) from public;
grant execute on function weft.plugin_assistant_reverse(uuid,uuid,uuid) to weft_business;
