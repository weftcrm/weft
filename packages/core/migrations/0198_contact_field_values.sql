-- SPDX-License-Identifier: AGPL-3.0-only
-- The contact page fills the fields in with one control for each type. It
-- gets the definition of every field the person may see, and never one of a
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

-- An erased contact reads as one that does not exist, as in 0192. A merged one
-- and one the person may not read already did.
do $patch$
declare
  body text := pg_get_functiondef('weft.contact_custom_for(uuid)'::regprocedure);
  lookup constant text := 'c.id = p_contact;';
begin
  if cardinality(string_to_array(body,lookup)) <> 2 then
    raise exception 'Unexpected contact lookup in contact_custom_for';
  end if;
  execute replace(body,lookup,'c.id = p_contact and c.erased_at is null;
    if not found then return null; end if;');
end
$patch$;

-- What the form needs: the answer of contact_custom_for, with the definition
-- and the revision of each field in it. They stay out of that function. An
-- assistant reads it in pages of 64 KiB, and one more definition could make a
-- contact it already read too large.
create function weft.contact_custom_form(p_contact uuid) returns jsonb
  language sql stable security definer set search_path = ''
  as $$
    select jsonb_set(seen.view,'{fields}',(
      select coalesce(jsonb_agg(item.field||jsonb_build_object(
          'schema',(pinned.schema->'properties'->(item.field->>'key'))::text,
          'revision',weft.contact_custom_revision(
            pinned.schema->'properties'->(item.field->>'key'),v.data)) order by item.n),'[]')
        from jsonb_array_elements(seen.view->'fields') with ordinality item(field,n)
        join weft.record_types t on t.company_id = weft.require_company() and t.contact_custom
        left join weft.contact_custom_values v on v.company_id = t.company_id
          and v.contact_id = p_contact and v.field_id = (item.field->>'id')::uuid
        join weft.record_type_versions pinned on pinned.company_id = t.company_id
          and pinned.id = coalesce(v.version_id,weft.record_version_tip(t.id))
    )) from (select weft.contact_custom_for(p_contact) as view) seen
  $$;

-- The contact that is left of a merged one, for who can read both. To everyone
-- else the merged contact reads as one that does not exist.
create function weft.contact_survivor_for(p_contact uuid) returns uuid
  language sql stable security definer set search_path = ''
  as $$
    with recursive viewer as (select weft.require_full_person() as id), chain as (
      select c.id,c.merged_into,c.erased_at from weft.contacts c, viewer
        where c.company_id = weft.require_company() and c.id = p_contact
          and c.merged_into is not null and c.erased_at is null
          and cardinality(weft.history_record_fields(viewer.id,'contact',c.id,true)) > 0
      union
      select c.id,c.merged_into,c.erased_at from chain
        join weft.contacts c on c.company_id = weft.require_company() and c.id = chain.merged_into
    )
    select chain.id from viewer, chain where merged_into is null and erased_at is null
      and cardinality(weft.history_record_fields(viewer.id,'contact',chain.id,false)) > 0
  $$;
revoke all on function weft.contact_custom_form(uuid),weft.contact_survivor_for(uuid) from public;
grant execute on function weft.contact_custom_form(uuid),weft.contact_survivor_for(uuid)
  to weft_business;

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
