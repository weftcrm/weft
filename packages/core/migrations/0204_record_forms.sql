-- SPDX-License-Identifier: AGPL-3.0-only
-- People fill in a record with a form made from its type. They search the
-- records of a type, link two of them by name, and a save names the record it
-- started from. A link that a person may not see leaves no trace: not in a
-- limit, in the history or in an error.

-- What a list calls a record: its first text that is not empty. A free text
-- comes before a choice and a required field before an optional one, because
-- jsonb does not keep the order in which the fields were written.
create function weft.record_label(p_schema jsonb,p_data jsonb) returns text
  language sql immutable set search_path = ''
  as $$
    select left(btrim(p_data->>f.key),120)
      from jsonb_each(p_schema->'properties') with ordinality f(key,field,n)
     where f.field->>'type' = 'string' and btrim(p_data->>f.key) <> ''
     order by f.field ? 'enum',coalesce(p_schema->'required' ? f.key,false) desc,f.n limit 1
  $$;

-- Whether a value of the record has this text, never the name of a field. A
-- number is also found as a person writes it, with a decimal comma.
create function weft.record_has_text(p_data jsonb,p_text text) returns boolean
  language sql immutable set search_path = ''
  as $$
    select exists (select from jsonb_path_query(p_data,'$.**') v(value)
      where case jsonb_typeof(v.value)
        when 'string' then strpos(lower(v.value #>> '{}'),p_text) > 0
        when 'number' then strpos(v.value #>> '{}',replace(p_text,',','.')) > 0
        else false end)
  $$;

-- The records of a type that the person may read, of every version, 50 at a
-- time. With p_link only those that the person may link to that record. The
-- answer has no count, and null means that the type cannot be read.
-- Each record is first checked for access and only then compared with the text,
-- so the work never depends on what a hidden record says. One request looks at
-- 1,000 records at most. Then it stops with "partial", also when it found
-- nothing, and next does not name a record that the person cannot read.
create function weft.record_search(p_type uuid,p_text text,p_after uuid,p_link uuid) returns jsonb
  language plpgsql stable security definer set search_path = '' set plan_cache_mode = force_custom_plan
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    at_sites uuid[] := weft.person_sites(viewer);
    wanted text := nullif(lower(btrim(left(p_text,200))),'');
    most constant integer := 1000;
    scopes text[];
    item record;
    looked integer := 0;
    previous uuid;
    shown uuid;
    found jsonb := '[]';
    following uuid;
    partial boolean := false;
  begin
    if not exists (select from weft.record_types t where t.company_id = company and t.id = p_type and t.active
      and 'schema' = any(weft.contract_fields(viewer,'record_type',t.id))) then return null; end if;
    select coalesce(array_agg(distinct b.scope),'{}') into scopes from weft.person_bundles(viewer) b
      where b.resource = 'record' and b.operation = 'read' and 'data' = any(b.fields);
    for item in
      select near.id,near.data,v.version,v.schema
        from weft.record_type_versions v cross join lateral (
          select r.id,r.data from weft.records r
           where r.company_id = company and r.version_id = v.id and r.data is not null
             and (p_after is null or r.id > p_after)
             -- Only what the roles leave out as a whole. contract_fields decides.
             and ('all' = any(scopes)
               or (r.site_id = any(at_sites) and ('site' = any(scopes) or r.assignee = viewer))
               or exists (select from weft.record_shares s where s.company_id = company
                 and s.user_id = viewer and s.resource = 'record' and s.record_id = r.id))
           order by r.id limit most+1
        ) near
       where v.company_id = company and v.type_id = p_type and v.active
       order by near.id limit most+1
    loop
      if looked = most then
        partial := true;
        following := (left(previous::text,13)||'-ffff-ffff-ffffffffffff')::uuid;
        if following >= item.id then following := previous; end if;
        exit;
      end if;
      looked := looked+1;
      previous := item.id;
      continue when ('data' = any(weft.contract_fields(viewer,'record',item.id))) is not true;
      continue when wanted is not null and not weft.record_has_text(item.data,wanted);
      continue when p_link is not null and (weft.record_link_permitted(viewer,p_link,item.id,true) is not true
        or exists (select from weft.record_links l where l.company_id = company
          and l.first_id = least(p_link,item.id) and l.second_id = greatest(p_link,item.id)));
      if jsonb_array_length(found) = 50 then
        following := shown;
        exit;
      end if;
      shown := item.id;
      found := found||jsonb_build_object('id',item.id,'version',item.version,
        'label',weft.record_label(item.schema,item.data));
    end loop;
    return jsonb_build_object('rows',found,'next',following,'partial',partial);
  end
  $$;

-- A record with 32 of the links that the person may see, from p_after on.
-- linksNext is there only when the person may see another one.
create function weft.record_for(p_record uuid,p_after uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    item weft.records%rowtype;
    pinned weft.record_type_versions%rowtype;
    links uuid[] := '{}';
    fields text[] := weft.contract_fields(viewer,'record',p_record);
  begin
    if not ('data' = any(fields)) then return null; end if;
    select * into item from weft.records r where r.company_id = company and r.id = p_record;
    select * into pinned from weft.record_type_versions v where v.id = item.version_id;
    if not ('schema' = any(weft.contract_fields(viewer,'record_type',pinned.type_id))) then return null; end if;
    if 'links' = any(fields) then
      links := array(
        select e.other from (
          select l.second_id as other from weft.record_links l where l.company_id = company and l.first_id = p_record
          union all
          select l.first_id from weft.record_links l where l.company_id = company and l.second_id = p_record
        ) e where (p_after is null or e.other > p_after)
          and weft.contract_fields(viewer,'record',e.other) @> '{data,links}'::text[]
        order by e.other limit 33);
    end if;
    return jsonb_build_object('id',item.id,'typeId',pinned.type_id,'version',pinned.version,'versionId',pinned.id,
      'data',item.data::text,'links',to_jsonb(links[:32]),
      'linksNext',case when cardinality(links) > 32 then links[32] end,
      'edit',item.data is not null and weft.grant_covers(viewer,'record','update','{data}',item.id,array[item.site_id],item.assignee),
      'delete',item.data is not null and weft.grant_covers(viewer,'record','delete','{data}',item.id,array[item.site_id],item.assignee),
      'link','links' = any(fields) and weft.grant_covers(viewer,'record','read','{data,links}',null,null,null)
        and weft.grant_covers(viewer,'record','update','{links}',item.id,array[item.site_id],item.assignee));
  end
  $$;
create or replace function weft.record_for(p_record uuid) returns jsonb
  language sql stable security definer set search_path = ''
  as $$ select weft.record_for(p_record,null) $$;

-- What the page of a record needs beside record_for: what its save compares,
-- its name, the site and the names of the linked records. They stay out of that
-- function, which assistants read.
create function weft.record_form(p_record uuid,p_after uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    viewer uuid := weft.require_full_person();
    seen jsonb := weft.record_for(p_record,p_after);
  begin
    if seen is null then return null; end if;
    return seen||(select jsonb_build_object(
        'revision',weft.history_digest(r.data),
        'label',(select weft.record_label(v.schema,r.data) from weft.record_type_versions v
          where v.company_id = r.company_id and v.id = r.version_id),
        'site',(select s.name from weft.sites s where s.company_id = r.company_id and s.id = r.site_id
          and 'name' = any(weft.visible_fields(viewer,'site',s.id,array[s.id],null))),
        'linked',(select coalesce(jsonb_agg(jsonb_build_object('id',o.id,'type',t.name,
              'label',weft.record_label(v.schema,o.data)) order by t.name,o.id),'[]')
            from jsonb_array_elements_text(seen->'links') e(id)
            join weft.records o on o.company_id = r.company_id and o.id = e.id::uuid
            join weft.record_type_versions v on v.company_id = o.company_id and v.id = o.version_id
            join weft.record_types t on t.company_id = v.company_id and t.id = v.type_id))
      from weft.records r where r.company_id = weft.require_company() and r.id = p_record);
  end
  $$;
revoke all on function weft.record_label(jsonb,jsonb),weft.record_has_text(jsonb,text),
  weft.record_search(uuid,text,uuid,uuid),weft.record_for(uuid,uuid),weft.record_form(uuid,uuid) from public;
grant execute on function weft.record_search(uuid,text,uuid,uuid),weft.record_for(uuid,uuid),
  weft.record_form(uuid,uuid) to weft_business;
grant execute on function weft.record_for(uuid,uuid) to weft_assistant;

-- The limit counts the links that the person may see. Counting the others
-- would refuse a new link and so tell that they exist.
create or replace function weft.record_links_have_space(p_company uuid,p_first uuid,p_second uuid)
  returns boolean language sql stable set search_path = ''
  as $$
    select not exists (
      select from unnest(array[p_first,p_second]) endpoint
      where (select count(*) from weft.record_links l where l.company_id = p_company
               and (l.first_id = endpoint or l.second_id = endpoint)
               and weft.record_link_permitted(weft.require_full_person(),l.first_id,l.second_id,false))
        >= (weft.record_contract_limits()->>'links')::integer
    )
  $$;

-- A change names the record it started from, as a version does since 0200. The
-- comparison stands behind the permission to read the record.
do $patch$
declare
  body text := pg_get_functiondef('weft.record_contract_write(uuid,text,uuid,jsonb)'::regprocedure);
  names constant text := '  -- What the page showed is what is saved.';
begin
  if cardinality(string_to_array(body,names)) <> 2 then
    raise exception 'Unexpected version check in record_contract_write';
  end if;
  execute replace(body,names,$check$  if p_action='core.record.changed' and p_input ? 'expectedRevision'
    and 'data' = any(weft.contract_fields(weft.require_full_person(),'record',p_target))
    and p_input->'expectedRevision' is distinct from
      (select to_jsonb(weft.history_digest(r.data)) from weft.records r where r.id = p_target) then
    raise exception using errcode = '22023', message = 'record_conflict';
  end if;
$check$||names);
end
$patch$;

-- A link that could not be added or removed says nothing about the other
-- record, so only the person who tried sees the attempt. A removal that failed
-- would tell the others that there is a link.
do $patch$
declare
  body text := pg_get_functiondef('weft.history_fact_visible(uuid,text,uuid,text[],weft.audit_facts,boolean)'::regprocedure);
  answer constant text := '  return weft.history_visible_before_access(';
begin
  if cardinality(string_to_array(body,answer)) <> 2 then
    raise exception 'Unexpected answer in history_fact_visible';
  end if;
  execute replace(body,answer,$check$  if f.action_id in ('core.record.link_added','core.record.link_removed') and f.outcome <> 'succeeded'
    and (f.actor_kind = 'user' and f.actor_name = p_person::text) is not true then return false; end if;
$check$||answer);
end
$patch$;
