-- SPDX-License-Identifier: AGPL-3.0-only
-- Contact values use S20 schemas. They stay with their original contact
-- across merge and unmerge, like the contact's relation endpoints.

alter table weft.record_types add column contact_custom boolean not null default false;
create unique index record_types_contact_custom on weft.record_types (company_id) where contact_custom;

create table weft.contact_custom_fields (
  company_id uuid not null references weft.companies (id),
  id uuid primary key default gen_random_uuid(),
  key text not null check (key collate "C" ~ '^[a-z][a-z0-9_]{0,62}$'),
  grant_field text not null check (grant_field in ('custom_fields','private_custom_fields')),
  unique (company_id,id),
  unique (company_id,key)
);
create table weft.contact_custom_values (
  company_id uuid not null references weft.companies (id),
  id uuid primary key default gen_random_uuid(),
  contact_id uuid not null,
  field_id uuid not null,
  version_id uuid not null,
  data jsonb,
  unique (company_id,id),
  unique (company_id,contact_id,field_id),
  foreign key (company_id,contact_id) references weft.contacts (company_id,id) on delete cascade,
  foreign key (company_id,field_id) references weft.contact_custom_fields (company_id,id),
  foreign key (company_id,version_id) references weft.record_type_versions (company_id,id)
);
alter table weft.contact_custom_fields enable row level security;
alter table weft.contact_custom_fields force row level security;
create policy contact_custom_fields_company on weft.contact_custom_fields
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());
alter table weft.contact_custom_values enable row level security;
alter table weft.contact_custom_values force row level security;
create policy contact_custom_values_company on weft.contact_custom_values
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());

insert into weft_meta.resources (resource) values ('contact_custom_type');
insert into weft_meta.resource_fields (resource,field) values
  ('contact_custom_type','schema'),('contact','custom_fields'),('contact','private_custom_fields');

update weft_meta.ready_role_grants set fields = fields || '{custom_fields,private_custom_fields}'::text[]
 where resource = 'contact' and role_key = 'owner' and operation in ('read','update');
update weft_meta.ready_role_grants set fields = fields || '{custom_fields}'::text[]
 where resource = 'contact' and (
   (role_key in ('sales','site_manager','read_only') and operation = 'read')
   or (role_key in ('sales','site_manager') and operation = 'update')
 );
insert into weft_meta.ready_role_grants (role_key,resource,operation,fields,scope) values
  ('owner','contact_custom_type','read','{schema}','all'),
  ('owner','contact_custom_type','update','{schema}','all');

do $$
declare
  setting text := current_setting('weft.company_id',true);
  company uuid;
begin
  alter table weft.companies no force row level security;
  for company in select id from weft.companies loop
    perform set_config('weft.company_id',company::text,true);
    -- Update the matching ready bundle without restoring other fields that
    -- an existing installation may have taken out of it.
    update weft.role_grants g set fields = g.fields || case r.ready_key
      when 'owner' then '{custom_fields,private_custom_fields}'::text[] else '{custom_fields}'::text[] end
    from weft.roles r join weft_meta.ready_role_grants b on b.role_key = r.ready_key
    where r.company_id = company and g.company_id = company and r.id = g.role_id
      and g.resource = 'contact' and b.resource = g.resource and b.operation = g.operation
      and b.scope = g.scope and 'custom_fields' = any(b.fields)
      and g.fields = array_remove(array_remove(b.fields,'custom_fields'),'private_custom_fields');
    insert into weft.role_grants (company_id,role_id,resource,operation,fields,scope)
    select r.company_id,r.id,b.resource,b.operation,b.fields,b.scope from weft.roles r
      join weft_meta.ready_role_grants b on b.role_key = r.ready_key
    where r.company_id = company and b.resource = 'contact_custom_type';
  end loop;
  alter table weft.companies force row level security;
  perform set_config('weft.company_id',coalesce(setting,''),true);
end
$$;

insert into weft_meta.actions
  (action_id,action_version,target_kind,allow_system,keep_days,grant_resource,grant_operation,grant_fields,changes_team)
values
  ('core.contact_custom_type.fields_published',1,'contact_custom_type','{}',null,'contact_custom_type','update','{schema}',true),
  ('core.contact.custom_value_changed',1,'contact','{}',365,'contact','update','{custom_fields}',true),
  ('core.contact.private_custom_value_changed',1,'contact','{}',365,'contact','update','{private_custom_fields}',true);

-- The contact contract is not a general record type. It still occupies a
-- company type slot and uses the same numbered, immutable version rows.
create or replace function weft.contract_fields(p_person uuid, p_kind text, p_id uuid) returns text[]
  language sql stable set search_path = ''
  as $$
    select coalesce(case p_kind
      when 'record' then (select weft.visible_fields(p_person,'record',r.id,array[r.site_id],r.assignee)
        from weft.records r join weft.record_type_versions v
          on v.company_id = r.company_id and v.id = r.version_id
        join weft.record_types t on t.company_id = v.company_id and t.id = v.type_id
        where r.id = p_id and not t.contact_custom
          and 'schema' = any(weft.visible_fields(p_person,'record_type',v.type_id,null,null)))
      when 'record_type' then (select weft.visible_fields(p_person,'record_type',r.id,null,null)
        from weft.record_types r where r.id = p_id and not r.contact_custom)
    end, '{}')
  $$;

alter function weft.record_types_for(uuid) rename to record_types_for_s20;
revoke all on function weft.record_types_for_s20(uuid) from weft_business;
create function weft.record_types_for(p_type uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    reserved uuid;
    catalogue jsonb;
  begin
    select t.id into reserved from weft.record_types t
      where t.company_id = weft.require_company() and t.contact_custom;
    if p_type is not null and p_type = reserved then return null; end if;
    catalogue := weft.record_types_for_s20(p_type);
    if catalogue is null or reserved is null then return catalogue; end if;
    return jsonb_set(catalogue,'{types}',(
      select coalesce(jsonb_agg(entry order by n),'[]')
        from jsonb_array_elements(catalogue->'types') with ordinality t(entry,n)
       where entry->>'id' <> reserved::text
    ));
  end
  $$;
revoke all on function weft.record_types_for(uuid) from public;
grant execute on function weft.record_types_for(uuid) to weft_business;

create function weft.contact_custom_manage(p_person uuid, p_company uuid) returns boolean
  language sql stable set search_path = ''
  as $$
    select 'schema' = any(weft.visible_fields(p_person,'contact_custom_type',p_company,null,null))
       and weft.grant_covers(p_person,'contact_custom_type','update','{schema}',p_company,null,null)
       and weft.grant_covers(p_person,'record_type','update','{schema}',null,null,null)
  $$;

create function weft.contact_custom_empty_schema() returns jsonb
  language sql immutable set search_path = ''
  as $$
    select '{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{},"additionalProperties":false}'::jsonb
  $$;

create function weft.contact_custom_settings() returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    schema_doc jsonb;
  begin
    if not weft.contact_custom_manage(viewer,company) then return null; end if;
    select v.schema into schema_doc from weft.record_types t join weft.record_type_versions v
      on v.company_id = t.company_id and v.id = weft.record_version_tip(t.id)
     where t.company_id = company and t.contact_custom;
    return jsonb_build_object('schema',coalesce(schema_doc,weft.contact_custom_empty_schema())::text,
      'limits',weft.record_contract_limits(),'privateKeys',(
        select coalesce(jsonb_agg(f.key order by f.key),'[]') from weft.contact_custom_fields f
         where f.company_id = company and f.grant_field = 'private_custom_fields'
      ));
  end
  $$;

create function weft.contact_custom_publish(p_call uuid,p_target uuid,p_input jsonb) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    limits jsonb := weft.record_contract_limits();
    contact_type uuid;
    old_schema jsonb;
    new_schema jsonb;
    old_version integer;
    access_field text;
  begin
    if p_target is distinct from company or not weft.contact_custom_manage(viewer,company) then
      raise exception using errcode = '42501', message = 'contact custom fields denied';
    end if;
    perform weft.team_effect(p_call,'core.contact_custom_type.fields_published','contact_custom_type',p_target);
    viewer := weft.require_full_person();
    if not weft.contact_custom_manage(viewer,company) then
      raise exception using errcode = '42501', message = 'contact custom fields denied';
    end if;
    access_field := case p_input->>'access' when 'team' then 'custom_fields'
      when 'owner' then 'private_custom_fields' end;
    if access_field is null then raise exception using errcode = '22023', message = 'record_schema'; end if;

    select t.id,v.version,v.schema into contact_type,old_version,old_schema
      from weft.record_types t left join weft.record_type_versions v
        on v.company_id = t.company_id and v.id = weft.record_version_tip(t.id)
     where t.company_id = company and t.contact_custom;
    new_schema := weft.record_contract_json(p_input,'schema','schemaBytes');
    perform weft.require_record_schema(new_schema);
    if weft.record_schema_additive(coalesce(old_schema,weft.contact_custom_empty_schema()),new_schema) is not true then
      raise exception using errcode = '22023', message = 'record_non_additive';
    end if;
    if exists (select from jsonb_object_keys(new_schema->'properties') key
      where key collate "C" !~ '^[a-z][a-z0-9_]{0,62}$') then
      raise exception using errcode = '22023', message = 'record_schema';
    end if;
    if coalesce(old_version,0) >= (limits->>'versions')::integer then
      raise exception using errcode = '22023', message = 'record_limit';
    end if;
    if contact_type is null then
      if (select count(*) from weft.record_types t where t.company_id = company) >= (limits->>'types')::integer then
        raise exception using errcode = '22023', message = 'record_limit';
      end if;
      insert into weft.record_types (company_id,id,name,contact_custom)
        values (company,gen_random_uuid(),'Contact custom fields',true) returning id into contact_type;
    end if;
    insert into weft.record_type_versions (company_id,type_id,version,schema)
      values (company,contact_type,coalesce(old_version,0)+1,new_schema);
    insert into weft.contact_custom_fields (company_id,key,grant_field)
      select company,key,access_field from jsonb_object_keys(new_schema->'properties') key
       where not coalesce(old_schema->'properties','{}'::jsonb) ? key;
  end
  $$;

create function weft.contact_custom_action(p_grant text) returns text
  language sql immutable set search_path = ''
  as $$
    select case p_grant when 'custom_fields' then 'core.contact.custom_value_changed'
      when 'private_custom_fields' then 'core.contact.private_custom_value_changed' end
  $$;

create function weft.contact_custom_digest(p_version uuid,p_data jsonb) returns text
  language sql stable set search_path = ''
  as $$
    -- SQL NULL represents a cleared slot. JSON null may be a valid value.
    select weft.history_digest(jsonb_build_array(p_version,p_data is not null,p_data))
  $$;

-- A custom-only bundle cannot give access to a contact by itself.
create function weft.contact_custom_read_fields(p_fields text[]) returns text[]
  language sql stable set search_path = ''
  as $$
    select case when p_fields && weft.contact_all_fields() then array(
      select rf.field from weft_meta.resource_fields rf
       where rf.resource = 'contact' and rf.field = any(p_fields) and not rf.write_only
    ) else '{}' end
  $$;

create function weft.contact_custom_mask(p_viewer uuid,p_contact uuid) returns text[]
  language sql stable set search_path = ''
  as $$
    select weft.contact_custom_read_fields(weft.history_record_fields(p_viewer,'contact',p_contact,false))
  $$;

create function weft.contact_custom_snapshot(p_viewer uuid,f weft.audit_facts) returns text[]
  language plpgsql stable set search_path = ''
  as $$
  declare
    previous text[];
    item weft.contact_custom_fields%rowtype;
    current_value weft.contact_custom_values%rowtype;
    fields text[] := weft.contact_custom_mask(p_viewer,f.target_id);
  begin
    if f.id is null then return null; end if;
    if f.action_version <> 1 or f.outcome <> 'succeeded' or f.target_kind <> 'contact'
      or f.retain_until <= statement_timestamp() then return null; end if;
    select array[a.body->'previous'->>0,a.body->'previous'->>1,a.body->'previous'->>2] into previous
      from weft.audit_content a where a.company_id = f.company_id and a.fact_id = f.id
        and a.expires_at > statement_timestamp();
    if previous is null then return null; end if;
    select d.* into item from weft.contact_custom_fields d
      where d.company_id = f.company_id and d.id = previous[1]::uuid
        and d.grant_field = any(fields) and weft.contact_custom_action(d.grant_field) = f.action_id;
    if not found then return null; end if;
    select v.* into current_value from weft.contact_custom_values v
      where v.company_id = f.company_id and v.contact_id = f.target_id and v.field_id = item.id;
    if not found or weft.contact_custom_digest(current_value.version_id,current_value.data)
                   is distinct from previous[3] then return null; end if;
    perform weft.audit_admitted('user',p_viewer::text,f.action_id,1,'contact',f.target_id);
    return previous;
  exception when insufficient_privilege then return null;
  end
  $$;

create function weft.contact_custom_write(p_call uuid,p_action text,p_contact uuid,p_input jsonb)
  returns text[] language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    fields text[];
    item weft.contact_custom_fields%rowtype;
    slot weft.contact_custom_values%rowtype;
    pinned weft.record_type_versions%rowtype;
    chosen_field uuid;
    snapshot text[];
    source weft.audit_facts%rowtype;
    new_data jsonb;
  begin
    if p_action not in ('core.contact.custom_value_changed','core.contact.private_custom_value_changed') then
      raise exception using errcode = '42501', message = 'contact custom fields denied';
    end if;
    perform weft.team_effect(p_call,p_action,'contact',p_contact);
    viewer := weft.require_full_person();
    if p_input ? 'sourceFact' then
      select f.* into source from weft.audit_facts f where f.company_id = company
        and f.id = weft.record_contract_uuid(p_input->'sourceFact')
        and f.action_id = p_action and f.target_id = p_contact;
      snapshot := weft.contact_custom_snapshot(viewer,source);
      if snapshot is null then raise exception using errcode = '42501', message = 'contact custom fields denied'; end if;
      chosen_field := snapshot[1]::uuid;
    else
      chosen_field := weft.record_contract_uuid(p_input->'fieldId');
    end if;
    fields := weft.contact_custom_mask(viewer,p_contact);
    select f.* into item from weft.contact_custom_fields f
      where f.company_id = company and f.id = chosen_field and f.grant_field = any(fields)
        and weft.contact_custom_action(f.grant_field) = p_action;
    if not found then raise exception using errcode = '42501', message = 'contact custom fields denied'; end if;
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
  end
  $$;

-- The original contact list and merge contracts cover the native fields.
-- Custom grant buckets have their own projection and neither value nor an
-- indication of a private definition belongs in the native hidden mask.
create or replace function weft.contact_hidden(p_visible text[]) returns text[]
  language sql stable security definer set search_path = ''
  as $$
    select coalesce(array_agg(rf.field order by rf.field),'{}') from weft_meta.resource_fields rf
     where rf.resource = 'contact' and not rf.write_only
       and rf.field not in ('activities','custom_fields','private_custom_fields')
       and not (rf.field = any(p_visible))
  $$;
create or replace function weft.contact_all_fields() returns text[]
  language sql stable security definer set search_path = ''
  as $$
    select coalesce(array_agg(rf.field order by rf.field),'{}') from weft_meta.resource_fields rf
     where rf.resource = 'contact' and not rf.write_only
       and rf.field not in ('activities','custom_fields','private_custom_fields')
  $$;

create function weft.contact_custom_for(p_contact uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    fields text[] := weft.contact_custom_mask(viewer,p_contact);
    contact weft.contacts%rowtype;
    schema_doc jsonb;
  begin
    if not fields && '{custom_fields,private_custom_fields}' then return null; end if;
    select c.* into contact from weft.contacts c where c.company_id = company and c.id = p_contact;
    select v.schema into schema_doc from weft.record_types t join weft.record_type_versions v
      on v.company_id = t.company_id and v.id = weft.record_version_tip(t.id)
     where t.company_id = company and t.contact_custom;
    if schema_doc is null then return null; end if;
    return jsonb_build_object('limits',weft.record_contract_limits(),'fields',(
      select coalesce(jsonb_agg(jsonb_build_object('id',f.id,'key',f.key,
        'label',coalesce(schema_doc->'properties'->f.key->>'title',f.key),
        'value',v.data::text,
        'access',case f.grant_field when 'custom_fields' then 'team' else 'owner' end,
        'edit',weft.grant_covers(viewer,'contact','update',array[f.grant_field],
          p_contact,array[contact.site_id],contact.assignee)) order by f.key),'[]')
        from weft.contact_custom_fields f left join weft.contact_custom_values v
          on v.company_id = f.company_id and v.field_id = f.id and v.contact_id = p_contact
       where f.company_id = company and f.grant_field = any(fields)
    ));
  end
  $$;

-- Existing history RPCs keep their signatures. A value's scoped grant
-- controls both whether its fact appears and whether its body may be read.
alter function weft.history_fact_visible(uuid,text,uuid,text[],weft.audit_facts,boolean)
  rename to history_fact_visible_s20;
create function weft.history_fact_visible(
  p_person uuid,p_kind text,p_anchor uuid,p_fields text[],f weft.audit_facts,p_actor_search boolean default false
) returns boolean language sql stable set search_path = ''
  as $$
    select case f.action_id
      when 'core.contact.custom_value_changed' then 'custom_fields' = any(weft.contact_custom_read_fields(p_fields))
      when 'core.contact.private_custom_value_changed' then 'private_custom_fields' = any(weft.contact_custom_read_fields(p_fields))
      else true end
    and weft.history_fact_visible_s20(p_person,p_kind,p_anchor,p_fields,f,p_actor_search)
  $$;

alter function weft.history_inverse(uuid,weft.audit_facts) rename to history_inverse_s20;
create function weft.history_inverse(p_person uuid,f weft.audit_facts) returns jsonb
  language plpgsql stable set search_path = ''
  as $$
  begin
    if f.id is null or f.action_id not in ('core.contact.custom_value_changed','core.contact.private_custom_value_changed') then
      return weft.history_inverse_s20(p_person,f);
    end if;
    if weft.contact_custom_snapshot(p_person,f) is null then return null; end if;
    return jsonb_build_object('source',f.action_id || '@1','action',f.action_id || '@1','kind','contact',
      'id',f.target_id,'input',jsonb_build_object('sourceFact',f.id));
  end
  $$;

create or replace function weft.history_search_fields(p_person uuid, p_kind text, p_id uuid)
  returns text[] language sql stable set search_path = ''
  as $$
    select case
      when p_kind in ('contact','contact_status','record','record_type')
        then weft.history_record_fields(p_person,p_kind,p_id,true)
      when p_kind in ('user','site','role','company','audit_search','contact_custom_type')
        then (select weft.visible_fields(p_person,p_kind,p_id,s.sites,s.assignee)
              from weft.record_scope(p_kind,p_id) s)
      else '{}'
    end
  $$;

create function weft.contact_custom_fact_detail(
  p_company uuid,p_fact uuid,p_action text,p_fields text[]
) returns jsonb language sql stable set search_path = ''
  as $$
    select jsonb_build_object('label',coalesce(v.schema->'properties'->f.key->>'title',f.key),
      'value',a.body->'previous'->>3)
      from weft.audit_content a
      join weft.contact_custom_fields f on f.company_id = a.company_id and f.id = (a.body->'previous'->>0)::uuid
      join weft.record_types t on t.company_id = f.company_id and t.contact_custom
      join weft.record_type_versions v on v.company_id = t.company_id and v.id = weft.record_version_tip(t.id)
     where a.company_id = p_company and a.fact_id = p_fact and a.expires_at > statement_timestamp()
       and f.grant_field = any(p_fields) and weft.contact_custom_action(f.grant_field) = p_action
  $$;

alter function weft.record_history_for(text,uuid,uuid) rename to record_history_for_s20;
revoke all on function weft.record_history_for_s20(text,uuid,uuid) from weft_business;
create function weft.record_history_for(p_kind text,p_record uuid,p_after uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    base jsonb := weft.record_history_for_s20(p_kind,p_record,p_after);
    company uuid := weft.require_company();
    viewer uuid;
    fields text[];
  begin
    if p_kind <> 'contact' or base is null then return base; end if;
    viewer := weft.require_full_person();
    fields := weft.contact_custom_mask(viewer,p_record);
    if not fields && '{custom_fields,private_custom_fields}' then return base; end if;
    return jsonb_set(base,'{rows}',(
      select coalesce(jsonb_agg(e.row || case when detail.part is null then '{}'::jsonb
        else jsonb_build_object('custom',detail.part) end order by e.n),'[]')
      from jsonb_array_elements(base->'rows') with ordinality e(row,n)
      cross join lateral (select case
        when e.row->>'outcome' = 'succeeded'
          and e.row->>'action' in ('core.contact.custom_value_changed','core.contact.private_custom_value_changed')
        then weft.contact_custom_fact_detail(company,(e.row->>'id')::uuid,e.row->>'action',fields)
      end as part) detail
    ));
  end
  $$;

revoke all on function weft.contact_custom_manage(uuid,uuid),weft.contact_custom_empty_schema(),
  weft.contact_custom_settings(),weft.contact_custom_publish(uuid,uuid,jsonb),weft.contact_custom_action(text),
  weft.contact_custom_digest(uuid,jsonb),weft.contact_custom_read_fields(text[]),weft.contact_custom_mask(uuid,uuid),weft.contact_custom_snapshot(uuid,weft.audit_facts),
  weft.contact_custom_write(uuid,text,uuid,jsonb),weft.contact_custom_for(uuid),
  weft.history_fact_visible(uuid,text,uuid,text[],weft.audit_facts,boolean),
  weft.history_inverse(uuid,weft.audit_facts),weft.contact_custom_fact_detail(uuid,uuid,text,text[]),
  weft.record_history_for(text,uuid,uuid) from public;
grant execute on function weft.contact_custom_settings(),weft.contact_custom_publish(uuid,uuid,jsonb),
  weft.contact_custom_write(uuid,text,uuid,jsonb),weft.contact_custom_for(uuid),
  weft.record_history_for(text,uuid,uuid) to weft_business;
