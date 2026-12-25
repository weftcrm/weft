-- SPDX-License-Identifier: AGPL-3.0-only
-- The export of a person holds their records of the plugins, as the card of each plugin declares
-- them in data.personExport. What belongs to somebody else is cut here, so it never leaves the
-- database. A record that the card does not describe completely stays out, puts the request in
-- review, and its type is named.

-- One record: the values that are the person's, in groups, one for each element of a list. Null
-- when the card does not describe it completely, or when nobody can tell whose a value is. The
-- order of the groups counts only what is shown, so it says nothing of the parts of others.
create function weft.export_record(v jsonb, entry jsonb, tree uuid[], shared boolean, known uuid[])
returns jsonb language plpgsql immutable set search_path='' as $$
declare part jsonb; n integer; shown boolean; pattern text[]; concrete text[]; owner text; whose text; side text;
  item jsonb; words text; rest jsonb:=v; lines jsonb:='[]'; company jsonb:='[]'; mine boolean:=not shared;
  others boolean:=false; list text; place integer[]; last integer; at integer; k integer;
begin
  for part, n, shown in
    select p.value,p.ordinality::integer-1,true from jsonb_array_elements(entry->'fields') with ordinality p
    union all select p.value,p.ordinality::integer-1,false
      from jsonb_array_elements(coalesce(entry->'withheld','[]')) with ordinality p loop
    pattern := string_to_array(part->>'path','.');
    owner := coalesce(part->>'owner',entry->>'owner');
    for concrete in select * from weft.purpose_paths(v,pattern) loop
      item := v #> concrete;
      rest := jsonb_set(rest,concrete,'null');
      if item='null'::jsonb or (not shown and part->>'as'<>'company') then continue; end if;
      if part ? 'when' then
        side := v #>> weft.purpose_owner_path(pattern,concrete,string_to_array(part#>>'{when,path}','.'));
        if side is null then return null; end if;
        if side<>part#>>'{when,is}' then others := true; continue; end if;
      end if;
      whose := weft.purpose_whose(v,case when owner is not null then
        weft.purpose_owner_path(pattern,concrete,string_to_array(owner,'.')) end,tree,shared,known);
      if whose='unknown' then return null; end if;
      if whose='other' then others := true; continue; end if;
      mine := true;
      if not shown then
        if not company @> to_jsonb(n) then company := company||to_jsonb(n); end if;
        continue;
      end if;
      words := item #>> '{}';
      -- An ID is never readable, and it can be somebody else's.
      if jsonb_typeof(item) in ('object','array')
        or words ~* '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
        or (part ? 'values' and not part->'values' ? words)
        or (part->>'kind'='date' and words !~ '^\d{4}-\d\d-\d\d(T\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d))?$')
      then return null; end if;
      list := ''; place := '{}'; last := 0; at := 1;
      for k in 1..cardinality(pattern) loop
        if right(pattern[k],2)='[]' then
          at := at+1;
          if k<cardinality(pattern) then
            list := array_to_string(pattern[1:k],'.'); place := place||concrete[at]::integer;
          else last := concrete[at]::integer; end if;
        end if;
        at := at+1;
      end loop;
      lines := lines||jsonb_build_object('l',list,'p',place,'n',last,'f',n,'v',item);
    end loop;
  end loop;
  if jsonb_path_exists(rest,'strict $.** ? (@.type() != "null" && @.type() != "object" && @.type() != "array")')
  then return null; end if;
  return jsonb_build_object('company',company,'none',others and not mine,'groups',(
    select coalesce(jsonb_agg(g.lines order by g.first,g.l,g.p),'[]') from (
      select x->>'l' l,x->'p' p,
        min(min((x->>'f')::integer)) over (partition by x->>'l') first,
        jsonb_agg(jsonb_build_object('f',x->'f','v',x->'v') order by (x->>'f')::integer,(x->>'n')::integer) lines
        from jsonb_array_elements(lines) x group by x->>'l',x->'p') g));
-- A form that the paths do not expect, or a card that the validator never saw. Any other error is a
-- fault of Weft and must not look like a record to check.
exception when data_exception or sqlstate 'WPV01' then return null;
end $$;
revoke all on function weft.export_record(jsonb,jsonb,uuid[],boolean,uuid[]) from public;

-- The records of these contacts, by type. "check" says that something of the type stays out until
-- somebody looks at it. It never says how many, or why.
create function weft.person_export(people uuid[], viewer uuid) returns jsonb
language sql stable set search_path='' as $$
  with held as materialized (
    select r.*,p.plugin_id,(select e from jsonb_array_elements(p.manifest#>'{data,personExport,records}') e
        where p.manifest#>'{data,personExport,version}'='1' and e->>'resource'=r.resource limit 1) entry,
      d.contact_id,coalesce(d.value,c.value) value
      from weft.person_records($1) r
      join weft.plugins p on p.company_id=weft.require_company() and p.id=r.plugin
      left join weft.plugin_data d on r.kind='record' and d.company_id=p.company_id and d.id=r.record_id
      left join weft.plugin_company_records c on r.kind='company' and c.company_id=p.company_id and c.id=r.record_id
      -- The proofs of a consent have their own place in the export.
      where r.kind in ('record','company','sheet')
        and not exists(select from unnest($1) who where weft.own_consent_record(who,r.record_id))
  ), linked as (
    select h.*,s.ended,array(select distinct x from unnest(s.people||h.contact_id) x where x is not null) subjects
      from held h cross join lateral (select coalesce(bool_or(s.ended_at is not null),false) ended,
        array_agg(s.subject_id) people from weft.record_subjects s
        where s.company_id=weft.require_company() and s.kind='plugin' and s.record_id=h.record_id) s
  ), cut as (
    select l.plugin_id,l.resource,l.entry,l.record_key,case
      when l.kind<>'sheet' and l.entry is not null and (select count(*) from held)<=1000
        and not weft.purpose_on_hold(l.record_id)
        and not weft.purpose_stopped(l.plugin,l.resource,l.subjects||$1)
        and not exists(select from weft.purpose_erasure_items i where i.company_id=weft.require_company()
          and i.record_id=l.record_id and i.outcome in ('pending','review'))
        and not exists(select from weft.contacts c where c.company_id=weft.require_company()
          and c.id=any(l.subjects) and not c.site_id=any(weft.person_sites($2)))
      then weft.export_record(l.value,l.entry,$1,l.ended or cardinality(l.subjects)=0 or not l.subjects<@$1,
        weft.purpose_known(l.subjects,$1)) end made
      from linked l
  ), types as (
    select plugin_id,resource,entry,bool_or(made is null) wait,
      coalesce(bool_or(made->'company'<>'[]'::jsonb),false) company,
      coalesce(jsonb_agg(made-'none' order by record_key) filter(where made->'none'='false'::jsonb),'[]') records
      from cut group by plugin_id,resource,entry
  )
  select jsonb_build_object('review',coalesce(bool_or(wait or company),false),
    'types',coalesce(jsonb_agg(jsonb_build_object('plugin',plugin_id,'type',resource,'entry',entry,
      'check',wait,'records',records) order by plugin_id,resource) filter(where wait or records<>'[]'::jsonb),'[]'))
    from types
$$;
revoke all on function weft.person_export(uuid[],uuid) from public;

-- Whether the card stops showing a value that it showed, or gives it to somebody else.
create function weft.person_export_hides(before jsonb, after jsonb) returns boolean
language sql immutable set search_path='' as $$
  with shown as (select c.old,jsonb_build_array(r->'resource',f->'path',coalesce(f->'owner',r->'owner'),f->'when') field
    from (values(true,$1),(false,$2)) c(old,card)
    cross join lateral jsonb_path_query(c.card,'lax $.data.personExport.records[*]') r
    cross join lateral jsonb_path_query(r,'lax $.fields[*]') f)
  select exists(select field from shown where old except select field from shown where not old)
$$;
revoke all on function weft.person_export_hides(jsonb,jsonb) from public;

-- Who gave or took these contacts (0144, 0146), with the names that the owner may read. The facts
-- expire after a year.
create function weft.holder_export(people uuid[], viewer uuid) returns jsonb
language sql stable set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('at',f.occurred_at,'taken',f.action_id='core.contact.taken',
      'from',weft.person_name_for(viewer,(a.body->'previous'->>0)::uuid),
      'to',weft.person_name_for(viewer,(a.body->'previous'->>1)::uuid)) order by f.occurred_at,f.id),'[]')
    from weft.audit_facts f join weft.audit_content a on a.company_id=f.company_id and a.fact_id=f.id
    where f.company_id=weft.require_company() and f.target_kind='contact' and f.target_id=any(people)
      and f.action_id in ('core.contact.handed_over','core.contact.taken') and f.outcome='succeeded'
$$;
revoke all on function weft.holder_export(uuid[],uuid) from public;

do $patch$
declare body text; f record;
begin
  for f in select * from (values
    ('purpose_keep_erasure()','if weft.purpose_erasure_weaker(old.manifest, new.manifest)',
      'if (weft.purpose_erasure_weaker(old.manifest, new.manifest)
      or weft.person_export_hides(old.manifest, new.manifest))'),
    ('person_request(uuid,text)','  visible uuid[]; covers uuid[];','  visible uuid[]; plugins jsonb; covers uuid[];'),
    ('person_request(uuid,text)','  covers:=weft.web_covers(visible);','  covers:=weft.web_covers(visible);
  plugins:=weft.person_export(visible,viewer);
  review:=review or (plugins->''review'')::boolean;'),
    ('person_request(uuid,text)','((s.kind=''plugin'' and not weft.own_consent_record(s.subject_id,s.record_id)) or weft.rights_shared(s.subject_id,s.kind,s.record_id))',
      's.kind<>''plugin'' and weft.rights_shared(s.subject_id,s.kind,s.record_id)'),
    ('person_request(uuid,text)','
    or exists(select from weft.plugin_data where contact_id=any(visible))',''),
    ('person_request(uuid,text)','    ''consents'',weft.consent_export(visible),','    ''consents'',weft.consent_export(visible),
    ''plugins'',plugins->''types'',
    ''holders'',weft.holder_export(visible,viewer),
    ''timeZone'',(select time_zone from weft.companies where id=tenant),'),
    -- Until when the link of a document opens it, beside when it was made, renewed and closed.
    ('personal_document_export(uuid[])','''events'',coalesce(e.list,''[]'')','''events'',coalesce(e.list,''[]''),
        ''link'',(select l.expires_at from weft.personal_document_links l where l.company_id=d.company_id
          and l.document=d.id and l.expires_at>statement_timestamp())')
  ) v(name,needle,replacement) loop
    body := pg_get_functiondef(('weft.'||f.name)::regprocedure);
    if (length(body)-length(replace(body,f.needle,'')))/length(f.needle)<>1 then
      raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;
