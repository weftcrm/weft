-- SPDX-License-Identifier: AGPL-3.0-only
-- Fold combining marks after decomposition, compact dimensions and join SKU
-- prefixes to their digits. Never pass user punctuation to a tsquery parser.
create function weft.knowledge_fold(raw text)
returns text language sql immutable strict set search_path='' as $$
  select regexp_replace(regexp_replace(regexp_replace(
    replace(lower(pg_catalog.normalize(raw,'NFD')),'/',' '),U&'[\0300-\036f]','','g'),
    '([0-9])\s*[x×]\s*(?=[0-9])','\1x','g'),
    '([a-z])-(?=[0-9])','\1','g')
$$;

-- Snowball sometimes interprets noun plurals as verb endings. Add a
-- conservative final-vowel alternative for long Italian words. Keep codes
-- and measurements intact. Separate weights prevent a stem in one channel
-- from matching an unrelated literal (e.g. English 'forli' stems to 'for').
create function weft.knowledge_literal(lang text, folded text)
returns text language sql immutable strict set search_path='' as $$
  select case when lang='it' then regexp_replace(folded,'\m([a-z]{5,})[aeio]\M','\1','g')
    else folded end
$$;

create function weft.knowledge_vector(lang text, raw text, heading boolean)
returns tsvector language sql immutable strict set search_path='' as $$
  select setweight(case when lang='it' then to_tsvector('italian',f)
    else to_tsvector('english',f) end,case when heading then 'A'::"char" else 'C'::"char" end)
    || setweight(to_tsvector('simple',weft.knowledge_literal(lang,f)),
      case when heading then 'B'::"char" else 'D'::"char" end)
  from (select weft.knowledge_fold(raw) f) folded
$$;

create function weft.knowledge_words(lang text, raw text)
returns text[] language sql immutable strict set search_path='' as $$
  -- One OR group per significant word, so an exact and a stem match
  -- for a single term never count twice. Ignore stop words.
  select array(
    select distinct case when token ~ '[0-9]' or token in ('cm','mm','kg','ml')
      then quote_literal(token) || ':BD'
      else '(' || quote_literal(stem) || ':AC | ' ||
        quote_literal(weft.knowledge_literal(lang,token)) || ':BD)' end
    from unnest(tsvector_to_array(to_tsvector('simple',weft.knowledge_fold(left(raw,200))))) token
    cross join lateral unnest(tsvector_to_array(case when lang='it'
      then to_tsvector('italian',token) else to_tsvector('english',token) end)) stem
  )
$$;

create function weft.knowledge_query(words text[])
returns tsquery language sql immutable strict set search_path='' as $$
  select string_agg(word,' | ')::tsquery from unnest(words) word
$$;

-- Distinct matches dominate. Cover density rewards close terms and title
-- weights. Normalization 32 keeps that bonus strictly below one.
create function weft.knowledge_score(doc tsvector, words text[])
returns double precision language sql immutable strict set search_path='' as $$
  select count(*) + coalesce(ts_rank_cd(doc,string_agg(word,' & ')::tsquery,32),0)
  from unnest(words) word where doc @@ word::tsquery
$$;
revoke all on function weft.knowledge_fold(text),weft.knowledge_literal(text,text),weft.knowledge_vector(text,text,boolean),
  weft.knowledge_words(text,text),weft.knowledge_query(text[]),weft.knowledge_score(tsvector,text[]) from public;

-- Keep one live revision. A citation holds only its random revision key.
create table weft.knowledge_sources (
  company_id uuid not null references weft.companies(id),
  id uuid not null, revision uuid not null, primary key(company_id,id),
  unique(company_id,revision),
  title text not null check(length(title) between 1 and 120 and title ~ '[^[:space:]]'),
  body text not null check(octet_length(body) between 1 and 65536 and body ~ '[^[:space:]]'),
  published boolean not null, role_id uuid, site_id uuid,
  foreign key(company_id,role_id) references weft.roles(company_id,id),
  foreign key(company_id,site_id) references weft.sites(company_id,id),
  check ((role_id is null)=(site_id is null) and (not published or role_id is null)),
  lang text not null check(lang in ('it','en')),
  changed_at timestamptz not null default clock_timestamp(),
  ordinal bigint generated always as identity,
  terms tsvector generated always as (weft.knowledge_vector(lang,title,true)
    || weft.knowledge_vector(lang,body,false)) stored
);
alter table weft.knowledge_sources enable row level security;
alter table weft.knowledge_sources force row level security;
create policy knowledge_company on weft.knowledge_sources using(company_id=weft.current_company_id());
create index knowledge_public_terms on weft.knowledge_sources using gin(terms) where published;
create index knowledge_internal_terms on weft.knowledge_sources using gin(terms) where not published;

create table weft.knowledge_audit (
  company_id uuid not null references weft.companies(id),
  source_id uuid not null, id uuid not null, previous uuid,
  actor uuid not null, happened_at timestamptz not null default clock_timestamp(),
  operation text not null check(operation in ('internal','publish','remove')),
  primary key(company_id,id)
);
alter table weft.knowledge_audit enable row level security;
alter table weft.knowledge_audit force row level security;
create policy knowledge_company on weft.knowledge_audit using(company_id=weft.current_company_id());

create function weft.knowledge_change(op text, expected uuid, draft jsonb)
returns uuid language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.connector_owner();
  source uuid:=gen_random_uuid(); fresh uuid:=gen_random_uuid();
begin
  if expected is not null then
    delete from weft.knowledge_sources where company_id=tenant and revision=expected returning id into source;
    if not found then return null; end if;
  elsif op='remove' then return null;
  end if;
  if op<>'remove' then
    perform weft.disk_admits('upload');
    insert into weft.knowledge_sources(company_id,id,revision,title,body,published,role_id,site_id,lang)
      values(tenant,source,fresh,draft->>'title',draft->>'body',op='publish',
        (draft->>'role')::uuid,(draft->>'site')::uuid,draft->>'language');
  end if;
  insert into weft.knowledge_audit(company_id,source_id,id,previous,actor,operation)
    values(tenant,source,fresh,expected,viewer,op);
  return fresh;
end $$;

-- The visitor entry point has no actor, staff fields, totals or internal lookup.
create function weft.knowledge_public(q text, ref uuid)
returns setof jsonb language sql stable security definer set search_path='' as $$
  with queries as materialized (
    select lang,weft.knowledge_words(lang,q) words from (values ('it'),('en')) configs(lang)
  )
  select jsonb_build_object('revision',revision,'title',title,'body',body)
    from weft.knowledge_sources join queries using(lang)
    where company_id=weft.require_company() and published
      and (revision=ref or (ref is null and terms @@ weft.knowledge_query(words)))
    order by weft.knowledge_score(terms,words) desc,changed_at desc,ordinal desc limit 10
$$;

create function weft.knowledge_staff(q text, ref uuid, after_id uuid)
returns setof jsonb language plpgsql stable security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
  manager boolean:=weft.record_web_owner(viewer);
begin
  return query with queries as materialized (
    select lang,weft.knowledge_words(lang,q) words from (values ('it'),('en')) configs(lang)
  ), matches as (
    select s.*, row_number() over(order by weft.knowledge_score(s.terms,words) desc,
      changed_at desc,ordinal desc) position_number
    from weft.knowledge_sources s join queries using(lang) where s.company_id=tenant
      and (manager or (not s.published and s.site_id=any(weft.person_sites(viewer))
        and exists(select from weft.user_roles r where r.company_id=tenant
          and r.user_id=viewer and r.role_id=s.role_id)))
      and (s.revision=ref or (ref is null and
        ((manager and q is null) or s.terms @@ weft.knowledge_query(words))))
  )
  select jsonb_build_object('revision',revision,'title',title,'body',body,'language',lang,
      'published',published,'role',role_id,'site',site_id)
    from matches where after_id is null or position_number >
      (select position_number from matches where revision=after_id)
    order by position_number limit 10;
end $$;

revoke all on function weft.knowledge_change(text,uuid,jsonb), weft.knowledge_public(text,uuid),
  weft.knowledge_staff(text,uuid,uuid) from public;
grant execute on function weft.knowledge_change(text,uuid,jsonb), weft.knowledge_public(text,uuid),
  weft.knowledge_staff(text,uuid,uuid) to weft_business;
