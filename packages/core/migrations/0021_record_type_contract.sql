-- SPDX-License-Identifier: AGPL-3.0-only
-- S20: bounded record contracts, pinned data and auditable changes.

create function weft.record_contract_limits() returns jsonb
  language sql immutable set search_path = ''
  as $$
    select '{"types":32,"versions":16,"fields":32,"schemaBytes":16384,"dataBytes":16384,"depth":8,"links":32,"name":80,
             "jsonDepth":24,"jsonInputFactor":8,"numericIntegerDigits":15,"numericScale":15}'::jsonb
  $$;

-- A deliberately restricted 2020-12 vocabulary. Reject unsupported
-- keywords even if the draft would otherwise treat them as annotations.
create function weft.record_schema_fields(s jsonb, depth integer, max_depth integer) returns integer
  language plpgsql immutable set search_path = ''
  as $$
  declare
    kind text := s->>'type';
    keys text[] := array['type','title','description'];
    props jsonb := s->'properties';
    item jsonb;
    k text;
    n integer := 0;
  begin
    if depth > max_depth or jsonb_typeof(s) is distinct from 'object'
       or kind is null or kind not in ('object','array','string','number','integer','boolean','null')
       or jsonb_typeof(s->'type') <> 'string' then
      raise exception using errcode = '22023', message = 'record_schema';
    end if;
    if depth = 1 then keys := keys || '$schema'::text; end if;
    case kind
      when 'object' then
        keys := keys || array['properties','required','additionalProperties'];
        if jsonb_typeof(props) is distinct from 'object' or s->'additionalProperties' is distinct from 'false'::jsonb then
          raise exception using errcode = '22023', message = 'record_schema';
        end if;
        if s ? 'required' then
          if jsonb_typeof(s->'required') <> 'array' or exists (
            select from jsonb_array_elements(s->'required') r(value)
             where jsonb_typeof(r.value) <> 'string' or not props ? (r.value #>> '{}')
          ) or exists (
            select from jsonb_array_elements(s->'required') r(value) group by r.value having count(*) > 1
          ) then raise exception using errcode = '22023', message = 'record_schema'; end if;
        end if;
        for item in select value from jsonb_each(props) loop
          n := n + 1 + weft.record_schema_fields(item, depth + 1, max_depth);
        end loop;
      when 'array' then
        keys := keys || array['items','minItems','maxItems'];
        n := weft.record_schema_fields(s->'items', depth + 1, max_depth);
      when 'string' then
        keys := keys || array['enum','minLength','maxLength'];
        if s ? 'enum' then
          if jsonb_typeof(s->'enum') <> 'array' or jsonb_array_length(s->'enum') = 0 or exists (
            select from jsonb_array_elements(s->'enum') e(value) where jsonb_typeof(e.value) <> 'string'
          ) or exists (
            select from jsonb_array_elements(s->'enum') e(value) group by e.value having count(*) > 1
          ) then raise exception using errcode = '22023', message = 'record_schema'; end if;
        end if;
      when 'number', 'integer' then keys := keys || array['minimum','maximum'];
      else null;
    end case;
    if exists (select from jsonb_object_keys(s) as key where not key = any(keys)) then
      raise exception using errcode = '22023', message = 'record_schema';
    end if;
    foreach k in array array['title','description'] loop
      if s ? k and jsonb_typeof(s->k) <> 'string' then
        raise exception using errcode = '22023', message = 'record_schema';
      end if;
    end loop;
    foreach k in array array['minLength','maxLength','minItems','maxItems','minimum','maximum'] loop
      if s ? k then
        if jsonb_typeof(s->k) <> 'number' then
          raise exception using errcode = '22023', message = 'record_schema';
        end if;
        if k not in ('minimum','maximum') and
           ((s->>k)::numeric < 0 or mod((s->>k)::numeric, 1) <> 0) then
          raise exception using errcode = '22023', message = 'record_schema';
        end if;
      end if;
    end loop;
    if (s->>'minLength')::numeric > (s->>'maxLength')::numeric
       or (s->>'minItems')::numeric > (s->>'maxItems')::numeric
       or (s->>'minimum')::numeric > (s->>'maximum')::numeric then
      raise exception using errcode = '22023', message = 'record_schema';
    end if;
    return n;
  end
  $$;

create function weft.require_record_schema(s jsonb) returns void
  language plpgsql immutable set search_path = ''
  as $$
  declare limits jsonb := weft.record_contract_limits();
  begin
    if s->>'$schema' is distinct from 'https://json-schema.org/draft/2020-12/schema'
       or s->>'type' is distinct from 'object' then
      raise exception using errcode = '22023', message = 'record_schema';
    end if;
    if weft.record_schema_fields(s, 1, (limits->>'depth')::integer) > (limits->>'fields')::integer then
      raise exception using errcode = '22023', message = 'record_limit';
    end if;
  end
  $$;

create function weft.record_schema_matches(s jsonb, d jsonb) returns boolean
  language plpgsql immutable set search_path = ''
  as $$
  declare
    kind text := s->>'type';
    actual text := jsonb_typeof(d);
    size integer;
    prop record;
    entry jsonb;
  begin
    if actual is distinct from (case when kind = 'integer' then 'number' else kind end) then
      return false;
    end if;
    case kind
      when 'object' then
        if not (d ?& array(select jsonb_array_elements_text(s->'required'))) then return false; end if;
        for prop in select key, value from jsonb_each(d) loop
          if not s->'properties' ? prop.key
             or not weft.record_schema_matches(s->'properties'->prop.key, prop.value) then
            return false;
          end if;
        end loop;
      when 'array' then
        size := jsonb_array_length(d);
        if size < (s->>'minItems')::numeric or size > (s->>'maxItems')::numeric then return false; end if;
        for entry in select value from jsonb_array_elements(d) loop
          if not weft.record_schema_matches(s->'items', entry) then return false; end if;
        end loop;
      when 'string' then
        size := char_length(d #>> '{}');
        if size < (s->>'minLength')::numeric or size > (s->>'maxLength')::numeric
           or (s ? 'enum' and not exists (select from jsonb_array_elements(s->'enum') e(value) where e.value = d))
           then return false; end if;
      when 'number', 'integer' then
        if (d::numeric < (s->>'minimum')::numeric or d::numeric > (s->>'maximum')::numeric)
           or (kind = 'integer' and mod(d::numeric, 1) <> 0) then return false; end if;
      else null;
    end case;
    return true;
  end
  $$;

create function weft.record_schema_additive(old_schema jsonb, new_schema jsonb) returns boolean
  language sql immutable set search_path = ''
  as $$
    select old_schema - 'properties' = new_schema - 'properties'
       and old_schema->'properties' <> new_schema->'properties'
       and not exists (select from jsonb_each(old_schema->'properties') p(key, value)
                        where new_schema->'properties'->p.key is distinct from p.value)
  $$;

-- Form and API writes use the same cleaned, PostgreSQL-parsed JSON. Keys
-- stay exact. Reject controls in keys and strip controls from string values.
create function weft.record_clean_json(d jsonb, depth integer) returns jsonb
  language plpgsql immutable set search_path = ''
  as $$
  begin
    if depth > (weft.record_contract_limits()->>'jsonDepth')::integer then
      raise exception using errcode = '22023', message = 'record_limit';
    end if;
    case jsonb_typeof(d)
      when 'string' then return to_jsonb(regexp_replace(d #>> '{}', U&'[\0001-\001F\007F-\009F]', '', 'g'));
      when 'number' then return to_jsonb(trim_scale(d::numeric));
      when 'object' then
        if exists (select from jsonb_object_keys(d) k where k ~ U&'[\0001-\001F\007F-\009F]') then
          raise exception using errcode = '22023', message = 'record_json';
        end if;
        return (select coalesce(jsonb_object_agg(e.key,weft.record_clean_json(e.value,depth+1)), '{}')
                from jsonb_each(d) e);
      when 'array' then
        return (select coalesce(jsonb_agg(weft.record_clean_json(e.value,depth+1) order by e.n), '[]')
                from jsonb_array_elements(d) with ordinality e(value,n));
      else return d;
    end case;
  end
  $$;

create table weft.record_types (
  company_id uuid not null references weft.companies (id),
  id uuid primary key,
  name text not null,
  active boolean not null default true,
  unique (company_id, id)
);
create table weft.record_type_versions (
  company_id uuid not null references weft.companies (id),
  id uuid primary key default gen_random_uuid(),
  type_id uuid not null,
  version integer not null check (version > 0),
  schema jsonb not null,
  active boolean not null default true,
  unique (company_id,id),
  unique (company_id,type_id,version),
  foreign key (company_id,type_id) references weft.record_types (company_id,id)
);
create table weft.records (
  company_id uuid not null references weft.companies (id),
  id uuid primary key,
  version_id uuid not null,
  site_id uuid not null,
  assignee uuid not null references weft_auth.users (id),
  data jsonb,
  unique (company_id,id),
  foreign key (company_id,version_id) references weft.record_type_versions (company_id,id),
  foreign key (company_id,site_id) references weft.sites (company_id,id)
);
create index records_version on weft.records (company_id,version_id,id) where data is not null;
create index records_version_site on weft.records (company_id,version_id,site_id,id) where data is not null;
create index records_version_own on weft.records (company_id,version_id,assignee,site_id,id) where data is not null;
create table weft.record_links (
  company_id uuid not null references weft.companies (id),
  id uuid primary key default gen_random_uuid(),
  first_id uuid not null,
  second_id uuid not null,
  unique (company_id,id),
  unique (company_id,first_id,second_id),
  foreign key (company_id,first_id) references weft.records (company_id,id),
  foreign key (company_id,second_id) references weft.records (company_id,id),
  check (first_id < second_id)
);
create index record_links_second on weft.record_links (company_id,second_id,first_id);

do $$
declare tab text;
begin
  foreach tab in array array['record_types','record_type_versions','records','record_links'] loop
    execute format('alter table weft.%I enable row level security', tab);
    execute format('alter table weft.%I force row level security', tab);
    execute format('create policy company_scope on weft.%I using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id())', tab);
  end loop;
end
$$;

insert into weft_meta.resources (resource,own_within_sites) values ('record_type',false), ('record',true);
insert into weft_meta.resource_fields (resource,field) values
  ('record_type','schema'),('record','data'),('record','links');

with bundles(role_key,resource,operation,fields,scope) as (
  values ('owner','record_type','read',array['schema'],'all'),
         ('owner','record_type','update',array['schema'],'all'),
         ('site_manager','record_type','read',array['schema'],'all'),
         ('sales','record_type','read',array['schema'],'all'),
         ('read_only','record_type','read',array['schema'],'all'),
         ('owner','record','read',array['data','links'],'all'),
         ('owner','record','create',array['data'],'all'),
         ('owner','record','update',array['data','links'],'all'),
         ('owner','record','delete',array['data'],'all'),
         ('site_manager','record','read',array['data','links'],'site'),
         ('site_manager','record','create',array['data'],'site'),
         ('site_manager','record','update',array['data'],'site'),
         ('site_manager','record','delete',array['data'],'site'),
         ('sales','record','read',array['data','links'],'own'),
         ('sales','record','create',array['data'],'own'),
         ('sales','record','update',array['data'],'own'),
         ('sales','record','delete',array['data'],'own'),
         ('read_only','record','read',array['data','links'],'site')
)
insert into weft_meta.ready_role_grants (role_key,resource,operation,fields,scope)
select * from bundles;

do $$
declare
  setting text := current_setting('weft.company_id', true);
  company uuid;
begin
  alter table weft.companies no force row level security;
  for company in select id from weft.companies loop
    perform set_config('weft.company_id',company::text,true);
    insert into weft.role_grants (company_id,role_id,resource,operation,fields,scope)
    select r.company_id,r.id,g.resource,g.operation,g.fields,g.scope from weft.roles r
    join weft_meta.ready_role_grants g on g.role_key = r.ready_key
    where r.company_id = company and g.resource in ('record','record_type');
  end loop;
  alter table weft.companies force row level security;
  perform set_config('weft.company_id',coalesce(setting,''),true);
end
$$;

insert into weft_meta.actions
  (action_id,action_version,target_kind,allow_system,keep_days,grant_resource,grant_operation,grant_fields,changes_team)
select a.id,1,a.kind,'{}',365,a.kind,a.op,array[a.field],true
from (values
  ('core.record_type.defined','record_type','update','schema'),
  ('core.record_type.versioned','record_type','update','schema'),
  ('core.record.created','record','create','data'),
  ('core.record.changed','record','update','data'),
  ('core.record.deleted','record','delete','data'),
  ('core.record.link_added','record','update','links'),
  ('core.record.link_removed','record','update','links')
) a(id,kind,op,field);

create or replace function weft.record_scope(p_kind text, p_record uuid, out sites uuid[], out assignee uuid)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    sites := null;
    assignee := null;
    case p_kind
      when 'user' then
        if exists (select from weft_auth.users u where u.id = p_record) then
          sites := weft.person_sites(p_record);
          assignee := p_record;
        end if;
      when 'site' then
        if exists (select from weft.sites s where s.id = p_record) then
          sites := array[p_record];
        end if;
      when 'contact' then
        select array[c.site_id], c.assignee into sites, assignee from weft.contacts c where c.id = p_record;
      when 'record' then
        select array[r.site_id], r.assignee into sites, assignee from weft.records r where r.id = p_record;
      else null;
    end case;
  end
  $$;

create or replace function weft.new_record_scope(p_kind text, p_person uuid, out sites uuid[], out assignee uuid)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    sites := null;
    assignee := null;
    if p_kind in ('contact','record') then
      sites := nullif(weft.person_sites(p_person), '{}');
      if sites is not null then assignee := p_person; end if;
    end if;
  end
  $$;

create function weft.contract_fields(p_person uuid, p_kind text, p_id uuid) returns text[]
  language sql stable set search_path = ''
  as $$
    select coalesce(case p_kind
      when 'record' then (select weft.visible_fields(p_person,'record',r.id,array[r.site_id],r.assignee)
        from weft.records r join weft.record_type_versions v
          on v.company_id = r.company_id and v.id = r.version_id
        where r.id = p_id and 'schema' = any(weft.visible_fields(p_person,'record_type',v.type_id,null,null)))
      when 'record_type' then (select weft.visible_fields(p_person,'record_type',r.id,null,null)
                                from weft.record_types r where r.id = p_id)
    end, '{}')
  $$;

-- Existing actions continue through the S19 admission rules. For new
-- actions also apply the strict field read rule before an attempt opens.
alter function weft.audit_admitted(text,text,text,integer,text,uuid) rename to audit_admitted_s19;
create function weft.audit_admitted(
  p_actor_kind text, p_actor_name text, p_action_id text, p_action_version integer,
  p_target_kind text, p_target_id uuid
) returns weft_meta.actions language plpgsql stable set search_path = ''
  as $$
  declare
    registered weft_meta.actions := weft.audit_admitted_s19(p_actor_kind,p_actor_name,p_action_id,
      p_action_version,p_target_kind,p_target_id);
    viewer uuid;
    seen text[];
  begin
    if p_target_kind not in ('record','record_type') or p_actor_kind <> 'user' then return registered; end if;
    viewer := p_actor_name::uuid;
    if p_target_kind = 'record_type' and not weft.grant_covers(viewer,'record','read','{data}',null,null,null) then
      raise exception using errcode = '42501', message = 'record denied';
    end if;
    if p_action_id = 'core.record_type.defined' then
      seen := weft.visible_fields(viewer,'record_type',p_target_id,null,null);
    elsif registered.grant_operation = 'create' then
      return registered;
    else
      seen := weft.contract_fields(viewer,p_target_kind,p_target_id);
    end if;
    if cardinality(seen) = 0 or (not registered.append_only and exists (
      select from weft_meta.resource_fields rf
      where rf.resource = registered.grant_resource and rf.field = any(registered.grant_fields)
        and not rf.write_only and not rf.field = any(seen)
    )) then raise exception using errcode = '42501', message = 'record denied'; end if;
    return registered;
  end
  $$;
revoke all on function weft.audit_admitted(text,text,text,integer,text,uuid) from public;

create function weft.record_link_permitted(viewer uuid, first_record uuid, second_record uuid, writing boolean)
  returns boolean language sql stable set search_path = ''
  as $$
    select first_record <> second_record
       and weft.contract_fields(viewer,'record',first_record) @> '{data,links}'::text[]
       and weft.contract_fields(viewer,'record',second_record) @> '{data,links}'::text[]
       and (not writing or (weft.grant_covers(viewer,'record','read','{data,links}',null,null,null)
         and exists (select from weft.records r where r.id = second_record
           and weft.grant_covers(viewer,'record','update','{links}',r.id,array[r.site_id],r.assignee))))
  $$;

create function weft.record_links_have_space(p_company uuid, p_first uuid, p_second uuid)
  returns boolean language sql stable set search_path = ''
  as $$
    select not exists (
      select from unnest(array[p_first,p_second]) endpoint
      where (select count(*) from weft.record_links l where l.company_id = p_company
               and (l.first_id = endpoint or l.second_id = endpoint))
        >= (weft.record_contract_limits()->>'links')::integer
    )
  $$;

create function weft.record_version_tip(p_type uuid) returns uuid
  language sql stable set search_path = ''
  as $$
    select v.id from weft.record_type_versions v where v.type_id = p_type and v.active
      order by v.version desc limit 1
  $$;

-- The inverse input is a fact ID. Resolve it again inside the write so a
-- direct database caller cannot turn a saved snapshot into an arbitrary edit.
create function weft.record_contract_inverse(viewer uuid, f weft.audit_facts) returns text
  language plpgsql stable set search_path = ''
  as $$
  declare
    saved jsonb;
    record_type weft.record_types%rowtype;
    pinned weft.record_type_versions%rowtype;
    item weft.records%rowtype;
    other uuid;
    expected boolean;
    inverse text;
  begin
    if f.id is null or f.action_version <> 1 or f.outcome <> 'succeeded'
       or f.retain_until <= statement_timestamp() then return null; end if;
    select a.body->'previous' into saved from weft.audit_content a
      where a.company_id = f.company_id and a.fact_id = f.id and a.expires_at > statement_timestamp();
    if saved is null then return null; end if;
    case f.action_id
      when 'core.record_type.defined', 'core.record_type.versioned' then
        if not weft.grant_covers(viewer,'record','read','{data}',null,null,null) then return null; end if;
        select * into record_type from weft.record_types t where t.id = f.target_id;
        select * into pinned from weft.record_type_versions v
          where v.type_id = record_type.id and v.id = (saved->>0)::uuid;
        expected := (saved->>1)::boolean;
        if pinned.id is null then return null; end if;
        if f.action_id = 'core.record_type.defined' then
          if record_type.active is distinct from expected
             or weft.record_version_tip(record_type.id) is distinct from pinned.id then return null; end if;
        elsif not record_type.active or pinned.active is distinct from expected
          or weft.record_version_tip(record_type.id) is distinct from
             (case when expected then pinned.id else (saved->>2)::uuid end) then return null;
        end if;
        if expected and exists (select from weft.records r
           where r.version_id = pinned.id and r.data is not null) then return null; end if;
        inverse := f.action_id;
      when 'core.record.created', 'core.record.changed', 'core.record.deleted' then
        if not ('data' = any(weft.contract_fields(viewer,'record',f.target_id))) then return null; end if;
        select * into item from weft.records r where r.id = f.target_id;
        if item.id is null or weft.history_digest(item.data) <> saved->>1 then return null; end if;
        if f.action_id = 'core.record.deleted' and not exists (
          select from weft.record_type_versions v join weft.record_types t
            on t.company_id = v.company_id and t.id = v.type_id
          where v.id = item.version_id and v.active and t.active
        ) then return null; end if;
        if f.action_id = 'core.record.deleted' and not weft.grant_covers(viewer,'record','create','{data}',
          item.id,array[item.site_id],item.assignee) then return null; end if;
        inverse := case f.action_id when 'core.record.created' then 'core.record.deleted'
          when 'core.record.deleted' then 'core.record.created' else f.action_id end;
      when 'core.record.link_added', 'core.record.link_removed' then
        other := (saved->>0)::uuid;
        if weft.record_link_permitted(viewer,f.target_id,other,true) is not true then return null; end if;
        expected := f.action_id = 'core.record.link_added';
        if expected <> exists (select from weft.record_links l
          where l.company_id = f.company_id and l.first_id = least(f.target_id,other)
            and l.second_id = greatest(f.target_id,other)) then return null; end if;
        if not expected and (not weft.record_links_have_space(f.company_id,f.target_id,other) or
          exists (select from weft.records r where r.id in (f.target_id,other) and r.data is null))
          then return null; end if;
        inverse := case when expected then 'core.record.link_removed' else 'core.record.link_added' end;
      else return null;
    end case;
    perform weft.audit_admitted('user',viewer::text,inverse,1,f.target_kind,f.target_id);
    return inverse;
  exception when insufficient_privilege then return null;
  end
  $$;

-- json preserves the source number token. Size the compact representation
-- incrementally and check expansion before converting a number to text.
create function weft.record_json_measure(p_value json, p_limits jsonb, p_depth integer)
  returns integer language plpgsql immutable set search_path = ''
  as $$
  declare
    n numeric;
    number_text text;
    exponent text;
    max_digits integer := (p_limits->>'numericIntegerDigits')::integer;
    max_scale integer := (p_limits->>'numericScale')::integer;
    size integer := 0;
    member record;
    element json;
  begin
    if p_depth > (p_limits->>'jsonDepth')::integer then
      raise exception using errcode = '22023', message = 'record_limit';
    end if;
    case json_typeof(p_value)
      when 'object' then
        size := 1;
        for member in select key, value from json_each(p_value) loop
          size := size + octet_length(to_json(member.key)::text) + 2;
          size := size + weft.record_json_measure(member.value,p_limits,p_depth+1);
        end loop;
        return greatest(size,2);
      when 'array' then
        size := 1;
        for element in select value from json_array_elements(p_value) loop
          size := size + 1 + weft.record_json_measure(element,p_limits,p_depth+1);
        end loop;
        return greatest(size,2);
      when 'number' then
        number_text := btrim(p_value::text,' '||chr(9)||chr(10)||chr(13));
        exponent := substring(number_text collate "C" from '[eE]([+-]?[0-9]+)$');
        if exponent is not null and abs(exponent::numeric) > max_digits then
          raise exception using errcode = '22023', message = 'record_json';
        end if;
        n := number_text::numeric;
        if abs(n) >= power(10::numeric,max_digits) or scale(n) > max_scale then
          raise exception using errcode = '22023', message = 'record_json';
        end if;
        return octet_length(trim_scale(n)::text);
      when 'string' then return octet_length(to_json(p_value #>> '{}')::text);
      else return octet_length(btrim(p_value::text,' '||chr(9)||chr(10)||chr(13)));
    end case;
  end
  $$;

create function weft.record_contract_json(p_input jsonb, p_key text, p_limit text) returns jsonb
  language plpgsql immutable set search_path = ''
  as $$
  declare
    raw text := p_input->>p_key;
    limits jsonb := weft.record_contract_limits();
    max_bytes integer := (limits->>p_limit)::integer;
    input_limit integer := max_bytes * (limits->>'jsonInputFactor')::integer;
  begin
    if raw is null or jsonb_typeof(p_input->p_key) <> 'string' then
      raise exception using errcode = '22023', message = 'record_json';
    end if;
    if octet_length(raw) > 2 * input_limit then
      raise exception using errcode = '22023', message = 'record_limit';
    end if;
    raw := replace(replace(raw,chr(13)||chr(10),chr(10)),chr(13),chr(10));
    if octet_length(raw) > input_limit then
      raise exception using errcode = '22023', message = 'record_limit';
    end if;
    if weft.record_json_measure(raw::json,limits,1) > max_bytes then
      raise exception using errcode = '22023', message = 'record_limit';
    end if;
    return weft.record_clean_json(raw::jsonb,1);
  exception
    when invalid_text_representation or untranslatable_character or numeric_value_out_of_range then
      raise exception using errcode = '22023', message = 'record_json';
    when program_limit_exceeded or statement_too_complex then
      raise exception using errcode = '22023', message = 'record_limit';
  end
  $$;

create function weft.record_contract_uuid(p_value jsonb) returns uuid
  language sql immutable set search_path = ''
  as $$
    select case when jsonb_typeof(p_value) = 'string' and (p_value #>> '{}') collate "C"
      ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
      then (p_value #>> '{}')::uuid end
  $$;

create function weft.record_contract_write(p_call uuid, p_action text, p_target uuid, p_input jsonb)
  returns text[] language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    kind text;
    company uuid;
    viewer uuid;
    limits jsonb := weft.record_contract_limits();
    source weft.audit_facts%rowtype;
    saved jsonb;
    snapshot text[];
    contract weft.record_types%rowtype;
    pinned weft.record_type_versions%rowtype;
    item weft.records%rowtype;
    other uuid;
    site uuid;
    new_schema jsonb;
    new_data jsonb;
    new_name text;
    tip uuid;
    changes integer;
  begin
    case p_action
      when 'core.record_type.defined', 'core.record_type.versioned' then kind := 'record_type';
      when 'core.record.created', 'core.record.changed', 'core.record.deleted',
           'core.record.link_added', 'core.record.link_removed' then kind := 'record';
      else raise exception using errcode = '42501', message = 'record denied';
    end case;
    company := weft.team_effect(p_call,p_action,kind,p_target);
    viewer := weft.require_full_person();
    if p_input ? 'sourceFact' then
      select * into source from weft.audit_facts f where f.company_id = company
        and f.id = weft.record_contract_uuid(p_input->'sourceFact') and f.target_kind = kind and f.target_id = p_target;
      if weft.record_contract_inverse(viewer,source) is distinct from p_action then
        raise exception using errcode = '42501', message = 'record denied';
      end if;
      select a.body->'previous' into saved from weft.audit_content a
        where a.company_id = company and a.fact_id = source.id and a.expires_at > statement_timestamp();
      if saved is null then raise exception using errcode = '42501', message = 'record denied'; end if;
    end if;

    case p_action
      when 'core.record_type.defined' then
        if saved is null then
          if exists (select from weft.record_types t where t.id = p_target) then
            raise exception using errcode = '42501', message = 'record denied';
          end if;
          if (select count(*) from weft.record_types t where t.company_id = company) >= (limits->>'types')::integer then
            raise exception using errcode = '22023', message = 'record_limit';
          end if;
          new_name := btrim(regexp_replace(p_input->>'name', U&'[\0001-\001F\007F-\009F]', '', 'g'));
          if jsonb_typeof(p_input->'name') is distinct from 'string' or new_name = '' or char_length(new_name) > (limits->>'name')::integer then
            raise exception using errcode = '22023', message = 'record_name';
          end if;
          new_schema := weft.record_contract_json(p_input,'schema','schemaBytes');
          perform weft.require_record_schema(new_schema);
          insert into weft.record_types(company_id,id,name) values (company,p_target,new_name);
          insert into weft.record_type_versions(company_id,type_id,version,schema)
            values (company,p_target,1,new_schema) returning * into pinned;
          snapshot := array[pinned.id::text,'true'];
        else
          update weft.record_types t set active = not t.active where t.id = p_target returning * into contract;
          snapshot := array[saved->>0,contract.active::text];
        end if;

      when 'core.record_type.versioned' then
        if not exists (select from weft.record_types t where t.id = p_target and t.active) then
          raise exception using errcode = '42501', message = 'record denied';
        end if;
        if saved is null then
          select max(v.version) into changes from weft.record_type_versions v
            where v.company_id = company and v.type_id = p_target;
          if changes >= (limits->>'versions')::integer then
            raise exception using errcode = '22023', message = 'record_limit';
          end if;
          tip := weft.record_version_tip(p_target);
          select * into pinned from weft.record_type_versions v where v.id = tip;
          new_schema := weft.record_contract_json(p_input,'schema','schemaBytes');
          perform weft.require_record_schema(new_schema);
          if weft.record_schema_additive(pinned.schema,new_schema) is not true then
            raise exception using errcode = '22023', message = 'record_non_additive';
          end if;
          insert into weft.record_type_versions(company_id,type_id,version,schema)
            values (company,p_target,changes+1,new_schema) returning * into pinned;
          snapshot := array[pinned.id::text,'true',tip::text];
        else
          update weft.record_type_versions v set active = not v.active
            where v.id = (saved->>0)::uuid returning * into pinned;
          snapshot := array[pinned.id::text,pinned.active::text,saved->>2];
        end if;

      when 'core.record.created', 'core.record.changed', 'core.record.deleted' then
        select * into item from weft.records r where r.id = p_target;
        if p_action = 'core.record.created' and saved is null then
          if item.id is not null then raise exception using errcode = '42501', message = 'record denied'; end if;
          select * into pinned from weft.record_type_versions v where v.id = weft.record_contract_uuid(p_input->'versionId');
          site := weft.record_contract_uuid(p_input->'siteId');
          if not exists (select from weft.sites s where s.company_id = company and s.id = site)
             or not weft.grant_covers(viewer,'record','create','{data}',null,array[site],viewer)
             or not ('data' = any(weft.visible_fields(viewer,'record',null,array[site],viewer))) then
            raise exception using errcode = '42501', message = 'record denied';
          end if;
        else
          if item.id is null or (p_action <> 'core.record.created' and item.data is null) then
            raise exception using errcode = '42501', message = 'record denied';
          end if;
          select * into pinned from weft.record_type_versions v where v.id = item.version_id;
        end if;
        if pinned.id is null or not pinned.active or not exists (
          select from weft.record_types t where t.id = pinned.type_id and t.active
             and 'schema' = any(weft.contract_fields(viewer,'record_type',t.id))
        ) then raise exception using errcode = '42501', message = 'record denied'; end if;
        if p_action <> 'core.record.deleted' then
          new_data := case when saved is null then weft.record_contract_json(p_input,'data','dataBytes')
                           else (saved->>0)::jsonb end;
          if not weft.record_schema_matches(pinned.schema,new_data) then
            raise exception using errcode = '22023', message = 'record_data';
          end if;
        end if;
        if item.id is null then
          insert into weft.records(company_id,id,version_id,site_id,assignee,data)
            values (company,p_target,pinned.id,site,viewer,new_data);
        elsif new_data is distinct from item.data then
          update weft.records r set data = new_data where r.id = p_target;
        else
          return null;
        end if;
        snapshot := array[item.data::text,weft.history_digest(new_data)];

      when 'core.record.link_added', 'core.record.link_removed' then
        other := case when saved is null then weft.record_contract_uuid(p_input->'otherId') else (saved->>0)::uuid end;
        if weft.record_link_permitted(viewer,p_target,other,true) is not true then
          raise exception using errcode = '42501', message = 'record denied';
        end if;
        if p_action = 'core.record.link_added' then
          if exists (select from weft.records r where r.id in (p_target,other) and r.data is null)
             or exists (select from weft.record_links l where l.company_id = company
               and l.first_id = least(p_target,other) and l.second_id = greatest(p_target,other)) then
            raise exception using errcode = '42501', message = 'record denied';
          end if;
          if not weft.record_links_have_space(company,p_target,other) then
            raise exception using errcode = '22023', message = 'record_limit';
          end if;
          insert into weft.record_links(company_id,id,first_id,second_id)
            values (company,coalesce((saved->>1)::uuid,gen_random_uuid()),least(p_target,other),greatest(p_target,other))
            returning id into tip;
        else
          delete from weft.record_links l where l.company_id = company
            and l.first_id = least(p_target,other) and l.second_id = greatest(p_target,other) returning id into tip;
          if tip is null then raise exception using errcode = '42501', message = 'record denied'; end if;
        end if;
        snapshot := array[other::text,tip::text];
    end case;
    update weft.team_effects e set previous = snapshot where e.id = p_call;
    return snapshot;
  end
  $$;
revoke all on function weft.record_contract_write(uuid,text,uuid,jsonb) from public;
grant execute on function weft.record_contract_write(uuid,text,uuid,jsonb) to weft_business;

create or replace function weft.history_record_fields(p_person uuid, p_kind text, p_id uuid, p_merged boolean)
  returns text[] language sql stable set search_path = ''
  as $$
    select coalesce(case p_kind
      when 'record' then weft.contract_fields(p_person,p_kind,p_id)
      when 'record_type' then weft.contract_fields(p_person,p_kind,p_id)
      when 'contact' then (select weft.visible_fields(p_person, 'contact', c.id, array[c.site_id], c.assignee)
        from weft.contacts c where c.id = p_id and (p_merged or c.merged_into is null))
      when 'contact_status' then (select weft.visible_fields(p_person, 'contact_status', s.id, null, null)
        from weft.contact_statuses s where s.id = p_id)
    end, '{}')
  $$;

create or replace function weft.history_search_fields(p_person uuid, p_kind text, p_id uuid)
  returns text[] language sql stable set search_path = ''
  as $$
    select case
      when p_kind in ('contact', 'contact_status', 'record', 'record_type')
        then weft.history_record_fields(p_person, p_kind, p_id, true)
      when p_kind in ('user', 'site', 'role', 'company', 'audit_search')
        then (select weft.visible_fields(p_person, p_kind, p_id, s.sites, s.assignee)
              from weft.record_scope(p_kind, p_id) s)
      else '{}'
    end
  $$;

create or replace function weft.history_fact_visible(
  p_person uuid, p_kind text, p_anchor uuid, p_fields text[], f weft.audit_facts,
  p_actor_search boolean default false
) returns boolean
  language plpgsql stable set search_path = ''
  as $$
  declare
    needed text[];
    origin uuid;
    other uuid;
  begin
    if f.id is null or f.target_kind <> p_kind or f.retain_until <= statement_timestamp()
       or cardinality(p_fields) = 0 then return false; end if;
    if f.action_id = 'core.contact.relation_changed' and f.outcome = 'succeeded' then
      return weft.history_relation_visible(p_person, f.company_id, f.id, p_anchor, p_actor_search);
    end if;
    if f.target_id <> p_anchor then return false; end if;
    select coalesce(array_agg(requested.field), '{}') into needed
      from weft_meta.actions a cross join lateral unnest(a.grant_fields) requested(field)
      join weft_meta.resource_fields rf on rf.resource = a.grant_resource and rf.field = requested.field
     where a.action_id = f.action_id and a.action_version = f.action_version and not rf.write_only;
    if not (p_fields @> needed) then return false; end if;
    if f.action_id in ('core.record.link_added','core.record.link_removed') and f.outcome = 'succeeded' then
      select (a.body->'previous'->>0)::uuid into other from weft.audit_content a
        where a.company_id = f.company_id and a.fact_id = f.id;
      return weft.record_link_permitted(p_person,p_anchor,other,false) is true;
    end if;
    -- Failure may have no effect row. Search returns only the target's fact,
    -- after its own visibility check, without revealing any secondary record.
    if p_actor_search and f.outcome = 'failed' then return true; end if;
    case f.action_id
      when 'core.contact.relation_changed' then return false;
      when 'core.contact.merged', 'core.contact.unmerged' then
        select m.absorbed_id into other from weft.contact_merges m
         where m.company_id = f.company_id and m.survivor_id = p_anchor
           and (m.id = f.id or m.undo_call = f.id);
        return cardinality(weft.history_record_fields(p_person, 'contact', other, true)) > 0;
      when 'core.contact.task_changed' then
        select h.origin_id into origin from weft.task_changes h where h.company_id = f.company_id and h.id = f.id;
        return origin is not null and (origin = p_anchor or
          'activities' = any (weft.history_record_fields(p_person, 'contact', origin, true)));
      when 'core.contact_status.moved' then
        -- The sibling is a second record even though the fact targets this one.
        select (ac.body->'previous'->>1)::uuid into other from weft.audit_content ac
         where ac.company_id = f.company_id and ac.fact_id = f.id;
        return 'position' = any (weft.history_record_fields(p_person, 'contact_status', other, false));
      else return true;
    end case;
  end
  $$;

alter function weft.history_inverse(uuid,weft.audit_facts) rename to history_inverse_s19;
create function weft.history_inverse(p_person uuid, f weft.audit_facts) returns jsonb
  language plpgsql stable set search_path = ''
  as $$
  declare inverse text;
  begin
    if f.target_kind not in ('record','record_type') or f.id is null then
      return weft.history_inverse_s19(p_person,f);
    end if;
    inverse := weft.record_contract_inverse(p_person,f);
    if inverse is null then return null; end if;
    return jsonb_build_object('source',f.action_id || '@1','action',inverse || '@1',
      'kind',f.target_kind,'id',f.target_id,'input',jsonb_build_object('sourceFact',f.id));
  end
  $$;
revoke all on function weft.history_inverse(uuid,weft.audit_facts) from public;

create function weft.record_types_for(p_type uuid) returns jsonb
  language plpgsql stable security definer set search_path = '' set plan_cache_mode = force_custom_plan
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    selected weft.record_types%rowtype;
    versions jsonb;
    sites jsonb;
    manage boolean;
    all_sites boolean;
  begin
    if not ('schema' = any(weft.visible_fields(viewer,'record_type',p_type,null,null))) then return null; end if;
    manage := weft.grant_covers(viewer,'record_type','update','{schema}',p_type,null,null)
      and weft.grant_covers(viewer,'record','read','{data}',null,null,null);
    if p_type is not null then
      select * into selected from weft.record_types t where t.company_id = company and t.id = p_type;
      if selected.id is null then return null; end if;
      if selected.active then
        select coalesce(jsonb_agg(jsonb_build_object('id',v.id,'number',v.version,'schema',v.schema::text)
          order by v.version desc), '[]') into versions
        from weft.record_type_versions v where v.company_id = company and v.type_id = p_type and v.active;
      end if;
    end if;
    -- Use the ordinary site catalogue. Placement still rechecks the exact
    -- site's create and read grants before making the record.
    if selected.active then
      all_sites := weft.grant_covers(viewer,'record','create','{data}',null,null,viewer)
        and weft.grant_covers(viewer,'record','read','{data}',null,null,viewer);
      select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'name',s.name) order by s.name,s.id), '[]') into sites
      from (
        select s.id,s.name from weft.sites s where s.company_id = company
          and (all_sites or s.id = any(weft.person_sites(viewer)))
          and 'name' = any(weft.visible_fields(viewer,'site',s.id,array[s.id],null))
          and weft.grant_covers(viewer,'record','create','{data}',null,array[s.id],viewer)
          and 'data' = any(weft.visible_fields(viewer,'record',null,array[s.id],viewer))
        order by s.id limit 50
      ) s;
    end if;
    return jsonb_build_object('types',(
      select coalesce(jsonb_agg(jsonb_build_object('id',t.id,'name',t.name) order by t.name,t.id),'[]')
        from weft.record_types t where t.company_id = company and t.active
          and 'schema' = any(weft.visible_fields(viewer,'record_type',t.id,null,null))
    ),'selected',case when selected.id is not null then jsonb_build_object(
      'id',selected.id,'name',selected.name,'active',selected.active,'versions',coalesce(versions,'[]'),
      'sites',coalesce(sites,'[]')) end,'manage',manage,'limits',weft.record_contract_limits());
  end
  $$;

create function weft.records_for(p_version uuid,p_after uuid) returns jsonb
  language plpgsql stable security definer set search_path = '' set plan_cache_mode = force_custom_plan
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    at_sites uuid[] := weft.person_sites(viewer);
    scopes text[];
    start_after uuid;
  begin
    if not exists (
      select from weft.record_type_versions v join weft.record_types t
        on t.company_id = v.company_id and t.id = v.type_id
        where v.id = p_version and t.active and v.active
          and 'schema' = any(weft.contract_fields(viewer,'record_type',t.id))
    ) then return null; end if;
    select coalesce(array_agg(distinct b.scope),'{}') into scopes from weft.person_bundles(viewer) b
      where b.resource = 'record' and b.operation = 'read' and 'data' = any(b.fields);
    if p_after is not null and exists (select from weft.records r where r.id = p_after
      and r.version_id = p_version and r.data is not null
      and 'data' = any(weft.contract_fields(viewer,'record',r.id))) then start_after := p_after; end if;
    return (
      with page as materialized (
        select distinct id from (
          (select r.id from weft.records r where 'all' = any(scopes) and r.company_id = company
             and r.version_id = p_version and r.data is not null and (start_after is null or r.id > start_after)
             and 'data' = any(weft.contract_fields(viewer,'record',r.id))
           order by r.id limit 51)
          union all
          (select scoped.id from unnest(at_sites) site(id) cross join lateral (
            select r.id from weft.records r where 'site' = any(scopes) and not 'all' = any(scopes)
              and r.company_id = company and r.version_id = p_version and r.site_id = site.id
              and r.data is not null and (start_after is null or r.id > start_after) and 'data' = any(weft.contract_fields(viewer,'record',r.id))
            order by r.id limit 51
          ) scoped order by scoped.id limit 51)
          union all
          (select scoped.id from unnest(at_sites) site(id) cross join lateral (
            select r.id from weft.records r where 'own' = any(scopes) and not scopes && '{site,all}'
              and r.company_id = company and r.version_id = p_version and r.site_id = site.id and r.assignee = viewer
              and r.data is not null and (start_after is null or r.id > start_after) and 'data' = any(weft.contract_fields(viewer,'record',r.id))
            order by r.id limit 51
          ) scoped order by scoped.id limit 51)
          union all
          (select matched.id from weft.record_shares share
            cross join lateral (
              select r.id from weft.records r where r.company_id = company and r.id = share.record_id
                and r.version_id = p_version and r.data is not null offset 0
            ) matched
            where 'own' = any(scopes) and not 'all' = any(scopes) and share.company_id = company
              and share.user_id = viewer and share.resource = 'record' and (start_after is null or share.record_id > start_after)
              and 'data' = any(weft.contract_fields(viewer,'record',matched.id))
            order by share.record_id limit 51)
        ) candidates order by id limit 51
      ), shown as (select id from page order by id limit 50)
      select jsonb_build_object('ids',coalesce((select jsonb_agg(id order by id) from shown),'[]'),
        'next',case when (select count(*) from page) = 51 then (select id from shown order by id desc limit 1) end)
    );
  end
  $$;

create function weft.record_for(p_record uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    item weft.records%rowtype;
    pinned weft.record_type_versions%rowtype;
    links jsonb;
    fields text[] := weft.contract_fields(viewer,'record',p_record);
  begin
    if not ('data' = any(fields)) then return null; end if;
    select * into item from weft.records r where r.company_id = company and r.id = p_record;
    select * into pinned from weft.record_type_versions v where v.id = item.version_id;
    if not ('schema' = any(weft.contract_fields(viewer,'record_type',pinned.type_id))) then return null; end if;
    if 'links' = any(fields) then
      select coalesce(jsonb_agg(e.other order by e.other),'[]') into links
        from (
          select l.second_id as other from weft.record_links l where l.company_id = company and l.first_id = p_record
          union all
          select l.first_id from weft.record_links l where l.company_id = company and l.second_id = p_record
        ) e where weft.record_link_permitted(viewer,p_record,e.other,false);
    end if;
    return jsonb_build_object('id',item.id,'typeId',pinned.type_id,'version',pinned.version,'versionId',pinned.id,
      'data',item.data::text,'links',coalesce(links,'[]'),
      'edit',item.data is not null and weft.grant_covers(viewer,'record','update','{data}',item.id,array[item.site_id],item.assignee),
      'delete',item.data is not null and weft.grant_covers(viewer,'record','delete','{data}',item.id,array[item.site_id],item.assignee),
      'link','links' = any(fields) and weft.grant_covers(viewer,'record','read','{data,links}',null,null,null)
        and weft.grant_covers(viewer,'record','update','{links}',item.id,array[item.site_id],item.assignee));
  end
  $$;

do $$
declare fn text;
begin
  foreach fn in array array['record_contract_limits()','record_schema_fields(jsonb,integer,integer)',
    'require_record_schema(jsonb)','record_schema_matches(jsonb,jsonb)','record_schema_additive(jsonb,jsonb)',
    'record_clean_json(jsonb,integer)','contract_fields(uuid,text,uuid)','record_link_permitted(uuid,uuid,uuid,boolean)',
    'record_links_have_space(uuid,uuid,uuid)','record_version_tip(uuid)','record_contract_inverse(uuid,weft.audit_facts)','record_contract_json(jsonb,text,text)','record_contract_uuid(jsonb)',
    'record_json_measure(json,jsonb,integer)',
    'record_types_for(uuid)','records_for(uuid,uuid)','record_for(uuid)'] loop
    execute 'revoke all on function weft.' || fn || ' from public';
  end loop;
end
$$;
grant execute on function weft.record_contract_limits(),weft.record_types_for(uuid),
  weft.records_for(uuid,uuid),weft.record_for(uuid) to weft_business;
