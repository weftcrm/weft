-- SPDX-License-Identifier: AGPL-3.0-only
-- The contact page fills the fields in with one control for each type. A
-- reader gets the definition of every field they may see, and never one of a
-- field they may not. A save names what the person saw, so a value written in
-- the meantime is not replaced in silence.

-- One field as a person sees it: its definition and its value. SQL NULL is a
-- field without a value. JSON null may be a valid value.
create function weft.contact_custom_revision(p_definition jsonb,p_data jsonb) returns text
  language sql immutable set search_path = ''
  as $$
    select weft.history_digest(jsonb_build_array(p_definition,p_data is not null,p_data))
  $$;
revoke all on function weft.contact_custom_revision(jsonb,jsonb) from public;

-- As in 0023, with the definition and the revision of each readable field.
create or replace function weft.contact_custom_for(p_contact uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    fields text[] := weft.contact_custom_mask(viewer,p_contact);
    contact weft.contacts%rowtype;
    schema_doc jsonb;
    tip uuid;
  begin
    if not fields && '{custom_fields,private_custom_fields}' then return null; end if;
    select c.* into contact from weft.contacts c where c.company_id = company and c.id = p_contact;
    select v.schema,v.id into schema_doc,tip from weft.record_types t join weft.record_type_versions v
      on v.company_id = t.company_id and v.id = weft.record_version_tip(t.id)
     where t.company_id = company and t.contact_custom;
    if schema_doc is null then return null; end if;
    return jsonb_build_object('limits',weft.record_contract_limits(),'fields',(
      select coalesce(jsonb_agg(jsonb_build_object('id',f.id,'key',f.key,
        'label',coalesce(schema_doc->'properties'->f.key->>'title',f.key),
        'value',v.data::text,
        'schema',(pinned.schema->'properties'->f.key)::text,
        'revision',weft.contact_custom_revision(pinned.schema->'properties'->f.key,v.data),
        'access',case f.grant_field when 'custom_fields' then 'team' else 'owner' end,
        'edit',weft.grant_covers(viewer,'contact','update',array[f.grant_field],
          p_contact,array[contact.site_id],contact.assignee)
          and weft.contact_unique_writable(viewer,f.id,f.grant_field)) order by f.key),'[]')
        from weft.contact_custom_fields f left join weft.contact_custom_values v
          on v.company_id = f.company_id and v.field_id = f.id and v.contact_id = p_contact
        join weft.record_type_versions pinned
          on pinned.company_id = f.company_id and pinned.id = coalesce(v.version_id,tip)
       where f.company_id = company and f.grant_field = any(fields)
    ));
  end
  $$;

-- As in 0054, with the revision a caller may send. A caller that sends none
-- writes as before.
CREATE OR REPLACE FUNCTION weft.contact_custom_write(p_call uuid, p_action text, p_contact uuid, p_input jsonb)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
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
    error_hint text;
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
    if (weft.current_proof()).credential <> 'web' and new_data is null then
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
