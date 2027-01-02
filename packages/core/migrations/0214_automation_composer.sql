-- SPDX-License-Identifier: AGPL-3.0-only
-- Reuse the writer and its cursor, permissions and immutable revision.
-- The very first row and snapshot are paused, even for a clock rule.
do $$
declare src text := pg_get_functiondef('weft.automation_change'::regproc);
begin
  if strpos(src,'  if op<>''edit'' then r.paused := op=''pause''; end if;')=0
    or strpos(src,'  requested text := op;')=0 then raise exception 'unexpected writer'; end if;
  src := replace(src,'  requested text := op;', '  draft boolean := op=''draft'';
  requested text := case when draft then ''create'' else op end;');
  src := replace(src,'  start_at := pg_catalog.clock_timestamp();',
    '  op := requested;
  start_at := pg_catalog.clock_timestamp();');
  execute replace(src,'r.paused := op=''pause'';', 'r.paused := draft or op=''pause'';');
end $$;

-- Standalone read. Gate on the full owner session before looking up an
-- identifier. No transaction proof or last-seen update on a trial.
create function weft.automation_composer(p_token text,p_person uuid,p_pick jsonb)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := p_person;
  r weft.automation_rules;
  rule jsonb;
  contact uuid;
  source jsonb;
  contacts jsonb;
  sources jsonb;
  effects jsonb;
  people jsonb;
  fields jsonb;
  sample text;
  owner_name text;
  recipient uuid;
  stream text;
  definition jsonb;
  history jsonb;
begin
  perform from weft.automation_catalog(p_token,viewer,null);
  select name into owner_name from weft_auth.users where id=viewer;
  if p_pick->>'id' is not null then
    select * into r from weft.automation_rules a where a.company_id=tenant and a.id=(p_pick->>'id')::uuid;
    if not found or weft.service_source(r,viewer) is not true or weft.service_hidden(r,viewer)
      or weft.purpose_on_hold(r.id) then return null; end if;
    -- The current payload is never part of generic history. Only expose
    -- an editable projection with permission on its specific target.
    select jsonb_agg(jsonb_build_object('number',v.number,'paused',v.definition->'paused')
      order by v.number desc) into history from weft.automation_revisions v
      where v.company_id=tenant and v.rule_id=r.id;
    rule := jsonb_build_object('id',r.id,'revision',r.revision,'name',r.name,'paused',r.paused,
      'service',r.service_id is not null,'hold',r.service_hold,'blocked',r.service_block is not null,
      'mine',r.author=viewer and r.service_id is null and r.service_hold is null,
      'author',case when r.service_id is null and r.service_hold is distinct from 'closed'
        then weft.person_name_for(viewer,r.author) end,'history',history);
  end if;

  -- Materialize visible names before applying user input, sorting or
  -- limiting the directory. Include a selected contact outside the page.
  with visible as materialized (
    select c.id,c.name,c.site_id,c.assignee,c.status_id
      from weft.contacts c where c.company_id=tenant and c.erased_at is null and c.merged_into is null
        and 'name'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
  ), matches as (
    (select * from visible where strpos(lower(name),lower(coalesce(p_pick->>'search','')))>0
      order by name,id limit 50)
    union
    select * from visible where id=coalesce(r.contact_id,(p_pick->>'contactId')::uuid)
  )
  select jsonb_agg(jsonb_build_object('id',c.id,'name',c.name,'site',weft.site_name_for(viewer,c.site_id),
    'zone',case when weft.site_name_for(viewer,c.site_id) is not null then coalesce(s.time_zone,co.time_zone) end,
    'status',case when weft.status_readable(viewer,c.id) then
      jsonb_build_object('label',h.label,'ready',h.ready_key) end) order by c.name,c.id)
    into contacts from matches c join weft.sites s on s.company_id=tenant and s.id=c.site_id
      join weft.companies co on co.id=tenant
      left join weft.contact_statuses h on h.company_id=tenant and h.id=c.status_id;

  select jsonb_agg(jsonb_build_object('id',v.id::text||'.'||s.id::text,'name',t.name,
    'typeId',t.id,'versionId',v.id,'version',v.version,'siteId',s.id,'site',weft.site_name_for(viewer,s.id),
    'latest',weft.record_version_tip(t.id)) order by t.name,t.id,v.version desc,s.name,s.id)
    into sources from weft.record_types t join weft.record_type_versions v
      on v.company_id=t.company_id and v.type_id=t.id and v.active
      join weft.sites s on s.company_id=t.company_id
    where t.company_id=tenant and t.active and not t.contact_custom
      and weft.site_name_for(viewer,s.id) is not null
      and weft.automation_record_scope(viewer,jsonb_build_object('typeId',t.id,'siteId',s.id,'versionId',v.id));

  if r.id is not null then
    stream := case when r.contact_id is null then 'record' else 'contact' end;
  else
    stream := coalesce(p_pick->>'stream',case when contacts is null then 'record' else 'contact' end);
  end if;
  if stream='contact' then
    select (x->>'id')::uuid into contact from jsonb_array_elements(contacts) x
      where x->>'id'=coalesce(r.contact_id::text,p_pick->>'contactId',contacts#>>'{0,id}');
    if contact is not null then
      select jsonb_agg(to_jsonb(c)||jsonb_build_object('title',p.manifest#>'{ui,0,content,title}')
        order by c.plugin nulls first,c.action,c.resource,c.trigger)
        into effects from weft.automation_catalog(p_token,viewer,contact) c
        left join weft.plugins p on p.company_id=tenant and p.plugin_id=c.plugin;
      if effects @> '[{"action":"core.contact.custom_value_changed@1","plugin":null}]' then
        select jsonb_agg(jsonb_build_object('id',f.id,'name',prop->>'title','type',prop->>'type',
          'choices',prop->'enum','version',weft.history_digest(prop),
          'pinned',weft.history_digest(pinned.schema#>array['properties',f.key]),'unique',b.id is not null)
          order by prop->>'title',f.id) into fields
          from weft.contact_custom_fields f
          join weft.record_types t on t.company_id=f.company_id and t.contact_custom
          join weft.record_type_versions live on live.company_id=tenant and live.id=weft.record_version_tip(t.id)
          left join weft.contact_custom_values slot on slot.company_id=tenant and slot.contact_id=contact and slot.field_id=f.id
          join weft.record_type_versions pinned on pinned.company_id=tenant and pinned.type_id=t.id
            and pinned.id=coalesce(slot.version_id,live.id)
          left join weft.index_builds b on b.company_id=tenant and b.field_id=f.id and b.state='ready' and b.mode='unique'
          cross join lateral (select live.schema#>array['properties',f.key] as prop) x
          where f.company_id=tenant and f.grant_field='custom_fields' and weft.contact_unique_writable(viewer,f.id,f.grant_field)
            and pinned.schema->'properties' ? f.key and nullif(btrim(prop->>'title'),'') is not null
            and prop->>'type' in ('string','number','integer','boolean');
      end if;
    end if;
  elsif stream='record' then
    select x into source from jsonb_array_elements(sources) x where x->>'id'=coalesce(
      p_pick->>'source',(r.value->>'versionId')||'.'||(r.value->>'siteId'),sources#>>'{0,id}');
  end if;

  if effects is not null or source is not null then
    with visible as materialized (
      select u.id,weft.person_name_for(viewer,u.id) as name from weft_auth.users u
        where u.deactivated_at is null
    ), permitted as (
      select id,name,contact is not null and effects @> '[{"action":"core.contact.activity_added@1","plugin":null}]'
          and weft.activity_assignee_allowed(viewer,id) as task,
        case when contact is not null then effects @> '[{"action":"core.contact.status_notified@1","plugin":null}]'
          and weft.status_readable(id,contact)
          else weft.automation_record_scope(id,source) end as notice
        from visible where name is not null
    )
    select jsonb_agg(to_jsonb(p) order by name,id) into people from permitted p where task or notice;
  end if;
  if source is not null then
    select (x->>'id')::uuid into recipient from jsonb_array_elements(people) x
      where x->>'id'=coalesce(p_pick->>'recipient',r.value->>'recipient',viewer::text) and (x->>'notice')::boolean;
    if recipient is not null then
      select weft.record_label(v.schema,d.data) into sample from weft.records d
        join weft.record_type_versions v on v.company_id=tenant and v.id=d.version_id
        where d.company_id=tenant and d.site_id=(source->>'siteId')::uuid and d.version_id=(source->>'versionId')::uuid
          and d.data is not null and weft.subjects_visible(null,'record',d.id)
          and weft.automation_record_readable(viewer,d.id) and weft.automation_record_readable(recipient,d.id)
          and weft.record_label(v.schema,d.data) is not null order by d.id limit 1;
    end if;
  end if;

  if rule is not null then
    -- Do not reveal labels or values on a field the viewer cannot read.
    if r.action_ref='core.contact.custom_value_changed@1'
      and not exists(select from weft.contacts c where c.company_id=tenant and c.id=contact
        and 'custom_fields'=any(weft.contact_custom_read_fields(
          weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))))
      and not exists(select from weft.automation_revisions v where v.company_id=tenant
        and v.rule_id=r.id and v.definition->>'service_id' is not null)
    then return null; end if;
    if r.installation is not null then
      if jsonb_typeof(r.value)='string' and weft.automation_access(r,viewer) and weft.automation_declared(r) then
        select jsonb_build_object('plugin',p.plugin_id,'value',r.value) into definition
          from weft.plugins p where p.company_id=tenant and p.id=r.installation;
      end if;
    elsif r.action_ref='core.contact.custom_value_changed@1' then
      if fields @> jsonb_build_array(jsonb_build_object('id',r.value->>'fieldId')) then
        definition := jsonb_build_object('value',r.value);
      end if;
    else
      -- A departed or invisible recipient must be chosen again. Never
      -- send even their identifier to the form.
      recipient := coalesce(r.value->>'recipient',r.value->>'assignee')::uuid;
      if r.contact_id is not null or sources @> jsonb_build_array(r.value-'recipient') then
        definition := jsonb_build_object('value',case when people @> jsonb_build_array(jsonb_build_object('id',recipient))
          then r.value else r.value-array['recipient','assignee'] end);
      end if;
    end if;
    if definition is not null and (contact is not null or r.contact_id is null) then
      rule := rule || jsonb_build_object('definition',jsonb_build_object('name',r.name,'label',r.label,
        'contactId',r.contact_id,'action',r.action_ref,'resource',r.resource,'plugin',null,'trigger',r.trigger_ref)||definition);
    end if;
  end if;
  return jsonb_build_object('owner',owner_name,'contacts',coalesce(contacts,'[]'),'sources',coalesce(sources,'[]'),
    'people',coalesce(people,'[]'),'fields',coalesce(fields,'[]'),'effects',coalesce(effects,'[]'),
    'contactId',contact,'source',source->>'id','stream',stream,'rule',rule,'sample',sample);
end $$;
revoke all on function weft.automation_composer(text,uuid,jsonb) from public;
grant execute on function weft.automation_composer(text,uuid,jsonb) to weft_business;

-- A confirmation starts a fresh read under the normal writer locks.
create function weft.automation_confirm(p_plugin text) returns void
language plpgsql volatile security definer set search_path='' as $$
begin
  perform weft.automation_owner();
  perform weft.require_open_session();
  if p_plugin is not null then
    perform from weft.plugins p where p.company_id=weft.require_company() and p.plugin_id=p_plugin for share;
  end if;
end $$;
revoke all on function weft.automation_confirm(text) from public;
grant execute on function weft.automation_confirm(text) to weft_business;

-- A known conflict is a failed trial. The ordinary preview checks wide
-- read access before inspecting a unique reservation. Return no other ID.
create function weft.automation_unreserved(p_contact uuid,p_action text,p_data jsonb)
returns boolean language plpgsql stable security definer set search_path='' as $$
begin
  if p_action<>'core.contact.custom_value_changed@1' then return true; end if;
  return not exists(
    select from weft.index_builds b join weft_index_data.keys k
      on k.company_id=b.company_id and k.build_id=b.id and k.reserved
    where b.company_id=weft.require_company() and b.field_id=weft.record_contract_uuid(p_data->'fieldId')
      and b.state='ready' and b.mode='unique' and k.contact_id<>p_contact
      and k.key=weft.contact_index_key(b.salt,weft.record_contract_json(p_data,'value','dataBytes')));
end $$;
revoke all on function weft.automation_unreserved(uuid,text,jsonb) from public;

create or replace function weft.automation_effect_preview(p_token text,p_person uuid,p_contact uuid,
    p_action text,p_resource text,p_data jsonb)
returns boolean language sql stable security definer set search_path='' as $$
  select case when p_data is not null and exists(
    select from weft.automation_catalog(p_token,p_person,p_contact) c
    where c.plugin is null and c.action=p_action and c.resource=p_resource
      and weft.automation_effect_allowed(p_person,p_contact,c.action,c.resource,p_data))
  then weft.automation_unreserved(p_contact,p_action,p_data) else false end
$$;
