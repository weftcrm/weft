-- SPDX-License-Identifier: AGPL-3.0-only
-- An owner composes a record type in a form. The draft stays in the browser.
-- A new version names the version it started from, so of two drafts only the
-- first is published. A new type takes a name that no other type shows and
-- that no plugin can declare.

-- A name as it is saved and shown. Any run of spaces, tabs and line breaks is
-- one space. Control characters, direction marks and characters without an
-- appearance are dropped. The two joiners and the variation selectors stay,
-- because they change how their neighbours look. cleanRecordName in
-- record-json.ts does the same for the page.
create function weft.record_type_name_clean(p_name text) returns text
  language sql immutable set search_path = ''
  as $$
    select btrim(regexp_replace(regexp_replace(p_name,
      '[\u0001-\u0008\u000e-\u001f\u007f-\u0084\u0086-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0\ufff0-\ufffb\U0001bca0-\U0001bca3\U0001d173-\U0001d17a\U000e0000-\U000e00ff\U000e01f0-\U000e0fff]+','','g'),
      '[\u0009-\u000d\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+',' ','g'))
  $$;

-- Two names that people read as the same one. Latin accents, case, spaces and
-- characters that cannot be seen make no difference. recordNameKey in
-- record-json.ts drops the same combining marks for the page.
create function weft.record_type_name_key(p_name text) returns text
  language sql immutable set search_path = ''
  as $$
    select weft.record_type_name_clean(regexp_replace(pg_catalog.normalize(lower(pg_catalog.normalize(
      regexp_replace(weft.record_type_name_clean(p_name),
        '[\u180b-\u180d\u180f\u200c\u200d\ufe00-\ufe0f\U000e0100-\U000e01ef]+','','g'),
      'NFKC')),'NFD'),
      '([a-z\u00c0-\u02af\u1d00-\u1dbf\u1e00-\u1eff\u2c60-\u2c7f\ua720-\ua7ff\uab30-\uab6f])[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]+','\1','g'))
  $$;

-- Types made before this rule may share a name and stay valid. A withdrawn
-- type is in no list, so its name is free.
create function weft.record_type_name_taken(p_type uuid) returns boolean
  language sql stable set search_path = ''
  as $$
    select exists (select from weft.record_types t join weft.record_types o
      on o.company_id = t.company_id and o.id <> t.id and o.active and not o.contact_custom
     where t.company_id = weft.current_company_id() and t.id = p_type
       and weft.record_type_name_key(o.name) = weft.record_type_name_key(t.name))
  $$;
revoke all on function weft.record_type_name_clean(text),weft.record_type_name_key(text),weft.record_type_name_taken(uuid) from public;

-- As in 0070, with the version a draft started from and the name of a new type.
-- Both checks stand behind the permission, so a refusal tells nothing to who
-- cannot read the types.
create or replace function weft.record_contract_write(p_call uuid,p_action text,p_target uuid,p_input jsonb)
returns text[] language plpgsql volatile security definer set search_path = '' as $$
declare
  previous text[];
  new_name text;
begin
  perform weft.lock_team(weft.require_company());
  if not weft.subjects_visible(weft.require_full_person(),'record',p_target,true) then
    raise exception 'record denied' using errcode = '42501';
  end if;
  if p_action='core.record_type.versioned' and p_input ? 'expectedVersion'
    and 'schema' = any(weft.contract_fields(weft.require_full_person(),'record_type',p_target))
    and p_input->'expectedVersion' is distinct from to_jsonb(weft.record_version_tip(p_target)) then
    raise exception using errcode = '22023', message = 'record_conflict';
  end if;
  -- What the page showed is what is saved.
  if p_action='core.record_type.defined' and jsonb_typeof(p_input->'name') = 'string' then
    p_input := jsonb_set(p_input,'{name}',to_jsonb(weft.record_type_name_clean(p_input->>'name')));
  end if;
  previous := weft.record_contract_write_base(p_call,p_action,p_target,p_input);
  if p_action='core.record.created' and p_input ? 'policy' and not p_input ? 'sourceFact' then
    perform weft.bind_subjects('record',p_target,null,p_input->'policy');
  end if;
  if p_action='core.record_type.defined' and not p_input ? 'sourceFact' then
    select weft.record_type_name_key(t.name) into new_name from weft.record_types t where t.id = p_target;
    if new_name = '' then
      raise exception using errcode = '22023', message = 'record_name';
    end if;
    -- Every record type of a plugin has a dotted name. Refusing the form of the
    -- name keeps it free for a plugin installed later and names no plugin.
    if new_name ~ '^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$' then
      raise exception using errcode = '22023', message = 'record_name', hint = 'record_name_reserved';
    end if;
    if weft.record_type_name_taken(p_target) then
      raise exception using errcode = '22023', message = 'record_name', hint = 'record_name_taken';
    end if;
  end if;
  return previous;
end $$;

-- A withdrawn type cannot come back while another one shows its name.
do $patch$
declare
  body text := pg_get_functiondef('weft.record_contract_inverse(uuid,weft.audit_facts)'::regprocedure);
  withdrawn constant text := 'if record_type.active is distinct from expected';
begin
  if cardinality(string_to_array(body,withdrawn)) <> 2 then
    raise exception 'Unexpected type check in record_contract_inverse';
  end if;
  execute replace(body,withdrawn,'if (not expected and weft.record_type_name_taken(record_type.id))
             or record_type.active is distinct from expected');
end
$patch$;

-- What the form needs beside record_types_for: how many types or versions
-- still fit, and whether the ready roles read this kind of data.
create function weft.record_type_draft(p_type uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    limits jsonb := weft.record_contract_limits();
  begin
    if not ('schema' = any(weft.visible_fields(viewer,'record_type',p_type,null,null))
        and weft.grant_covers(viewer,'record_type','update','{schema}',p_type,null,null)
        and weft.grant_covers(viewer,'record','read','{data}',null,null,null))
      or (p_type is not null and not exists (select from weft.record_types t
        where t.company_id = company and t.id = p_type and t.active and not t.contact_custom)) then
      return null;
    end if;
    return jsonb_build_object('room',case when p_type is null
        then (limits->>'types')::integer
          - (select count(*) from weft.record_types t where t.company_id = company)
        else (limits->>'versions')::integer
          - (select max(v.version) from weft.record_type_versions v
              where v.company_id = company and v.type_id = p_type) end,
      'preview',(select coalesce(jsonb_object_agg(r.ready_key,(
          select count(distinct g.resource) = 2 from weft.role_grants g
            join weft_meta.resource_fields f on f.resource = g.resource
              and f.field = any(g.fields) and not f.write_only
           where g.company_id = company and g.role_id = r.id and g.operation = 'read'
             and (f.resource,f.field) in (('record_type','schema'),('record','data')))),'{}')
        from weft.roles r where r.company_id = company and r.ready_key in ('owner','sales')));
  end
  $$;
revoke all on function weft.record_type_draft(uuid) from public;
grant execute on function weft.record_type_draft(uuid) to weft_business;
