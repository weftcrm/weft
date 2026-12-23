-- SPDX-License-Identifier: AGPL-3.0-only
-- Purpose erasure. A plugin declares, for each record type and purpose, whether
-- the type belongs to the purpose and which parts belong to which person. A
-- health withdrawal, a declared client's No or an owner decision starts one
-- erasure per person, plugin and purpose. The engine works item by item: each
-- stored item ends erased, kept with the owner's written reason, or in review.
-- A part that cannot be told apart is moved out of the record into a hold that
-- nobody reads, and the item waits for the owner. Another person's part stays.
-- The journal stays opaque: operation 6 stores a declaration id, operation 7
-- the id of the content-addressed declaration snapshot used for the erasure,
-- and operation 8, right before 7, the contact whose withdrawal it erases.

alter table weft.person_rights drop constraint person_rights_operation_check;
alter table weft.person_rights add constraint person_rights_operation_check
  check (operation in (1,2,3,4,5,6,7,8));

-- Content-addressed snapshots of what a plugin declared, without personal data.
create table weft.purpose_declarations (
  company_id uuid not null,
  id uuid not null,
  body jsonb not null check (octet_length(body::text) <= 262144),
  created_at timestamptz not null default clock_timestamp(),
  primary key (company_id, id)
);
alter table weft.purpose_declarations enable row level security;
alter table weft.purpose_declarations force row level security;
create policy purpose_declarations_tenant on weft.purpose_declarations
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

create table weft.purpose_erasures (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  subject_id uuid not null,
  plugin uuid not null,
  plugin_name text not null,
  purpose text not null,
  source text not null check (source in ('withdrawal','declared_no','merge_close','owner')),
  journal_id uuid,
  status text not null check (status in ('queued','running','done','review')),
  reason text check (reason in ('merge_close','declaration_missing','declaration_incomplete','withdrawer_unknown')),
  declaration_id uuid,
  files_reminder boolean not null default false,
  note text check (length(note) between 1 and 500),
  decided_by uuid,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  unique (company_id, id),
  unique (company_id, subject_id, plugin, purpose)
);
create index purpose_erasures_open on weft.purpose_erasures(company_id, plugin, status)
  where status in ('queued','running');
alter table weft.purpose_erasures enable row level security;
alter table weft.purpose_erasures force row level security;
create policy purpose_erasures_tenant on weft.purpose_erasures
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- One stored item of one erasure. No protected value is ever stored here.
create table weft.purpose_erasure_items (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  erasure_id uuid not null,
  kind text not null check (kind in ('record','company','sheet','original','message','event','automation')),
  record_id uuid not null,
  resource text,
  record_key text,
  outcome text not null check (outcome in ('pending','erased','kept','review')),
  reason text check (reason in ('shared','undeclared','value','signers','failed','withdrawal','residue')),
  note text check (length(note) between 1 and 500),
  decided_by uuid,
  decided_at timestamptz,
  updated_at timestamptz not null default clock_timestamp(),
  unique (company_id, id),
  unique (company_id, erasure_id, kind, record_id),
  foreign key (company_id, erasure_id) references weft.purpose_erasures(company_id, id) on delete cascade
);
create index purpose_items_pending on weft.purpose_erasure_items(company_id, erasure_id)
  where outcome='pending';
create index purpose_items_record on weft.purpose_erasure_items(company_id, record_id);
alter table weft.purpose_erasure_items enable row level security;
alter table weft.purpose_erasure_items force row level security;
create policy purpose_items_tenant on weft.purpose_erasure_items
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- Parts moved out of a record while the owner reviews the item. Only engine
-- code reads them: to put them back when the owner keeps the item.
create table weft.purpose_holds (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null,
  record_id uuid not null,
  position integer not null,
  path text[] not null,
  value jsonb,
  unique (company_id, id),
  foreign key (company_id, item_id) references weft.purpose_erasure_items(company_id, id) on delete cascade
);
create index purpose_holds_record on weft.purpose_holds(company_id, record_id);
alter table weft.purpose_holds enable row level security;
alter table weft.purpose_holds force row level security;
create policy purpose_holds_tenant on weft.purpose_holds
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- The engine marks its own transaction. Only engine functions write here, and
-- they remove the mark before they return. No session setting can stand in:
-- business, runtime, jobs and assistant roles cannot execute the functions that
-- write the mark, and hold no privilege on the table.
create table weft.purpose_runs (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  xact xid8 not null,
  primary key (company_id, xact),
  unique (company_id, id)
);
alter table weft.purpose_runs enable row level security;
alter table weft.purpose_runs force row level security;
create policy purpose_runs_tenant on weft.purpose_runs
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- The contact a plugin context writes for, for the length of one write. Only
-- the record write of the owner role puts it here and removes it again, so a
-- withdrawal on a state with several people names the person who withdrew.
create table weft.purpose_writers (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  xact xid8 not null,
  record_id uuid not null,
  subject_id uuid not null,
  primary key (company_id, xact, record_id),
  unique (company_id, id)
);
alter table weft.purpose_writers enable row level security;
alter table weft.purpose_writers force row level security;
create policy purpose_writers_tenant on weft.purpose_writers
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- Who withdrew a state bound to several people. When a state has rows here,
-- its withdrawal counts only for these people; the others keep their consent.
create table weft.consent_withdrawers (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  state_id uuid not null,
  subject_id uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (company_id, state_id, subject_id),
  unique (company_id, id)
);
alter table weft.consent_withdrawers enable row level security;
alter table weft.consent_withdrawers force row level security;
create policy consent_withdrawers_tenant on weft.consent_withdrawers
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- The owner's acceptance of a card that erases less, for one plugin and the
-- length of one transaction. Only weft.accept_weaker_erasure writes here.
create table weft.purpose_weaker_accepts (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  plugin_id text not null,
  xact xid8 not null,
  primary key (company_id, plugin_id, xact),
  unique (company_id, id)
);
alter table weft.purpose_weaker_accepts enable row level security;
alter table weft.purpose_weaker_accepts force row level security;
create policy purpose_weaker_accepts_tenant on weft.purpose_weaker_accepts
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

create function weft.purpose_engine_active() returns boolean
language sql stable security definer set search_path='' as $$
  select pg_current_xact_id_if_assigned() is not null and exists(select from weft.purpose_runs
    where company_id=weft.current_company_id() and xact=pg_current_xact_id_if_assigned())
$$;
revoke all on function weft.purpose_engine_active() from public;

create function weft.purpose_engine_begin() returns boolean
language plpgsql security definer set search_path='' as $$
begin
  insert into weft.purpose_runs(company_id,xact) values(weft.require_company(),pg_current_xact_id())
    on conflict do nothing;
  return found;
end $$;
revoke all on function weft.purpose_engine_begin() from public;

create function weft.purpose_engine_end(started boolean) returns void
language plpgsql security definer set search_path='' as $$
begin
  if started then
    delete from weft.purpose_runs where company_id=weft.require_company() and xact=pg_current_xact_id();
  end if;
end $$;
revoke all on function weft.purpose_engine_end(boolean) from public;

-- Shape of the declaration. Paths are dotted, "[]" after a key means every
-- element of that list, eight segments at most.
create function weft.purpose_path_valid(path text) returns boolean
language sql immutable set search_path='' as $$
  select path is not null and length(path)<=160
    and path ~ '^[a-zA-Z][a-zA-Z0-9_]*(\[\])?(\.[a-zA-Z][a-zA-Z0-9_]*(\[\])?){0,7}$'
$$;
revoke all on function weft.purpose_path_valid(text) from public;

create function weft.purpose_types(card jsonb) returns text[]
language sql immutable set search_path='' as $$
  select coalesce(array(select distinct t from (
    select jsonb_array_elements_text(coalesce(card#>'{data,adds,recordTypes}','[]')) t
    union select jsonb_array_elements_text(coalesce(card#>'{data,adds,companyRecordTypes}','[]'))) x
    order by t), '{}')
$$;
revoke all on function weft.purpose_types(jsonb) from public;

create function weft.purpose_erasure_shape(card jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
declare rec jsonb; part jsonb; seen text[] := '{}'; paths text[]; key text; types text[];
begin
  if not coalesce(card->'data' ? 'purposeErasure', false) then return true; end if;
  if jsonb_typeof(card#>'{data,purposeErasure}') is distinct from 'object'
    or card#>'{data,purposeErasure,version}' is distinct from '1'::jsonb
    or (select count(*) from jsonb_object_keys(card#>'{data,purposeErasure}') k where k not in ('version','records'))>0
    or jsonb_typeof(card#>'{data,purposeErasure,records}') is distinct from 'array'
    or jsonb_array_length(card#>'{data,purposeErasure,records}') > 256 then
    return false;
  end if;
  types := weft.purpose_types(card);
  for rec in select value from jsonb_array_elements(card#>'{data,purposeErasure,records}') loop
    if jsonb_typeof(rec) is distinct from 'object'
      or (select count(*) from jsonb_object_keys(rec) k
          where k not in ('resource','purpose','erase','owner','person','parts'))>0
      or not coalesce(rec->>'resource' = any(types), false)
      or coalesce(rec->>'purpose','') !~ '^[a-z][a-z0-9_.-]{0,63}$'
      or coalesce(rec->>'erase','') not in ('none','record','parts')
      or (rec ? 'owner' and not weft.purpose_path_valid(rec->>'owner'))
      or (rec ? 'person' and coalesce(rec->>'person','') !~ '^[a-zA-Z][a-zA-Z0-9_]{0,63}$')
      or (rec ? 'owner' and rec ? 'person')
      or ((rec->>'erase' in ('none','parts')) and (rec ? 'owner' or rec ? 'person'))
      or ((rec->>'erase'='parts') <> (rec ? 'parts')) then
      return false;
    end if;
    key := (rec->>'resource') || ':' || (rec->>'purpose');
    if key = any(seen) then return false; end if;
    seen := seen || key;
    if rec ? 'parts' then
      if jsonb_typeof(rec->'parts') is distinct from 'array'
        or jsonb_array_length(rec->'parts') not between 1 and 64 then return false; end if;
      paths := '{}';
      for part in select value from jsonb_array_elements(rec->'parts') loop
        if jsonb_typeof(part) is distinct from 'object'
          or (select count(*) from jsonb_object_keys(part) k where k not in ('path','owner','person','file'))>0
          or not weft.purpose_path_valid(part->>'path')
          or (part ? 'owner' and not weft.purpose_path_valid(part->>'owner'))
          or (part ? 'person' and coalesce(part->>'person','') !~ '^[a-zA-Z][a-zA-Z0-9_]{0,63}$')
          or (part ? 'owner' and part ? 'person')
          or (part ? 'file' and part->'file' is distinct from 'true'::jsonb)
          or part->>'path' = any(paths) then
          return false;
        end if;
        paths := paths || (part->>'path');
      end loop;
    end if;
  end loop;
  return true;
end $$;
revoke all on function weft.purpose_erasure_shape(jsonb) from public;

-- What the engine needs from a card for one purpose: no personal data.
create function weft.purpose_snapshot_body(card jsonb, installation uuid, p_purpose text) returns jsonb
language sql immutable set search_path='' as $$
  select jsonb_build_object(
    'plugin', installation,
    'purpose', p_purpose,
    'declared', coalesce(card#>'{data,purposeErasure,version}' = '1'::jsonb, false)
      and weft.purpose_erasure_shape(card),
    'records', coalesce((select jsonb_agg(r order by r->>'resource')
      from jsonb_array_elements(coalesce(card#>'{data,purposeErasure,records}','[]')) r
      where r->>'purpose'=p_purpose), '[]'),
    'types', to_jsonb(weft.purpose_types(card)),
    'flows', coalesce((select jsonb_agg(jsonb_build_object('resource', v#>>'{content,flow,resource}',
        'protected', coalesce((select jsonb_agg(b->>'name' order by b->>'name')
          from jsonb_array_elements(coalesce(v#>'{content,flow,blocks}','[]')) b
          where b->'protected'='true'::jsonb and b ? 'name'), '[]'))
        order by v#>>'{content,flow,resource}')
      from jsonb_array_elements(coalesce(card->'ui','[]')) v
      where v#>>'{content,flow,purpose}'=p_purpose and v#>>'{content,flow,resource}' is not null), '[]'),
    'evidence', case when coalesce(card#>'{data,consentEvidence,purposes}' ? p_purpose, false) then
      jsonb_build_object('proof', card#>>'{data,consentEvidence,proof}',
        'state', card#>>'{data,consentEvidence,state}',
        'fields', card#>'{data,consentEvidence,fields}') end)
$$;
revoke all on function weft.purpose_snapshot_body(jsonb,uuid,text) from public;

create function weft.purpose_entry(snap jsonb, p_resource text) returns jsonb
language sql immutable set search_path='' as $$
  select r from jsonb_array_elements(coalesce(snap->'records','[]')) r where r->>'resource'=p_resource limit 1
$$;
revoke all on function weft.purpose_entry(jsonb,text) from public;

-- Complete: every type of the plugin is accounted for, the purpose's flows name
-- every protected block, and the consent proof and state belong to the purpose.
create function weft.purpose_snapshot_complete(snap jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
declare t text; flow jsonb; entry jsonb; name text;
begin
  if snap is null or snap->'declared' is distinct from 'true'::jsonb then return false; end if;
  for t in select jsonb_array_elements_text(snap->'types') loop
    if weft.purpose_entry(snap, t) is null then return false; end if;
  end loop;
  for flow in select value from jsonb_array_elements(snap->'flows') loop
    entry := weft.purpose_entry(snap, flow->>'resource');
    if entry is null or entry->>'erase'='none' then return false; end if;
    if entry->>'erase'='parts' then
      for name in select jsonb_array_elements_text(flow->'protected') loop
        if not exists(select from jsonb_array_elements(entry->'parts') p where p->>'path'=name) then
          return false;
        end if;
      end loop;
    end if;
  end loop;
  if jsonb_typeof(snap->'evidence')='object' then
    foreach name in array array[snap#>>'{evidence,proof}', snap#>>'{evidence,state}'] loop
      entry := weft.purpose_entry(snap, name);
      if entry is null or entry->>'erase'='none' then return false; end if;
    end loop;
  end if;
  return true;
end $$;
revoke all on function weft.purpose_snapshot_complete(jsonb) from public;

create function weft.purpose_erasure_complete(card jsonb, purpose text) returns boolean
language sql immutable set search_path='' as $$
  select weft.purpose_snapshot_complete(weft.purpose_snapshot_body(card, null, purpose))
$$;
revoke all on function weft.purpose_erasure_complete(jsonb,text) from public;

alter function weft.plugin_card_shape(jsonb) rename to plugin_card_before_purpose;
create function weft.plugin_card_shape(p_card jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
begin
  if weft.plugin_card_before_purpose(p_card) is not true then return false; end if;
  return weft.purpose_erasure_shape(p_card);
end $$;
revoke all on function weft.plugin_card_shape(jsonb) from public;

-- A card that promises erasure on refusal publishes only with a complete
-- declaration for that purpose.
create function weft.consent_copy_issue(card jsonb, manifest jsonb, purpose text) returns text
language plpgsql immutable set search_path='' as $$
declare variant text; field text; content text; ready boolean;
begin
  ready := weft.purpose_erasure_complete(manifest, purpose);
  if card ? 'eraseOnDecline' and card->'eraseOnDecline' is distinct from 'false'::jsonb and not ready then
    return 'Automatic erasure on refusal is not available';
  end if;
  foreach variant in array array['self','declared','declaredParent','declaredSoleParent','declaredGuardian','renew','parent','soleParent','guardian'] loop
    for field,content in select key,value from jsonb_each_text(card->variant) loop
      if not ready and ((field in ('decline','no') and content ~* 'cancellazion')
        or content ~* '(cancelliamo|cancelleremo|eliminiamo|elimineremo|rimuoviamo|rimuoveremo|verranno cancellat|saranno cancellat|vengono cancellat|we[''’]ll (delet|eras|remov)|data (is|are) (delet|eras|remov)|will (be )?(delet|eras|remov)|we (delet|eras|remov))') then
        return 'Automatic erasure on refusal is not available';
      end if;
      if content ~ '[{}]' and (variant not in ('parent','soleParent','guardian','declaredParent','declaredSoleParent','declaredGuardian') or field<>'question'
          or content !~ '^[^{}]*[{]givenName[}][^{}]*$') then
        return 'Use {givenName} once in a parent or guardian question only';
      end if;
    end loop;
  end loop;
  return null;
end $$;
revoke all on function weft.consent_copy_issue(jsonb,jsonb,text) from public;

do $migration$
declare patch record; definition text;
begin
  for patch in select * from (values
    ('consent_pin',$old$weft.consent_copy_issue(r.value)$old$,
      $new$weft.consent_copy_issue(r.value,new.manifest,r.key)$new$),
    ('consent_issue',$old$weft.consent_copy_issue(p.manifest->'data'->'consentRequests'->p_purpose)$old$,
      $new$weft.consent_copy_issue(p.manifest->'data'->'consentRequests'->p_purpose,p.manifest,p_purpose)$new$),
    ('consent_answer',$old$weft.consent_copy_issue(q)$old$,
      $new$weft.consent_copy_issue(q,p.manifest,r.purpose)$new$)
  ) changes(fn,needle,replacement) loop
    select pg_get_functiondef(p.oid) into strict definition from pg_proc p
      where p.pronamespace='weft'::regnamespace and p.proname=patch.fn;
    if strpos(definition,patch.needle)=0 then raise exception 'Missing consent copy guard in %',patch.fn; end if;
    execute replace(definition,patch.needle,patch.replacement);
  end loop;
end $migration$;
drop function weft.consent_copy_issue(jsonb);

-- All contacts merged into this person, at any depth, and the person.
create function weft.purpose_tree(person uuid) returns uuid[]
language sql stable set search_path='' as $$
  with recursive tree(id) as (
    select $1
    union select c.id from weft.contacts c join tree on c.merged_into=tree.id
      where c.company_id=weft.current_company_id())
  select array_agg(id order by id) from tree
$$;
revoke all on function weft.purpose_tree(uuid) from public;

-- A queued or running erasure whose tree holds this contact. A review never
-- counts: it holds only its own items.
create function weft.purpose_erasure_active(person uuid) returns boolean
language sql stable set search_path='' as $$
  select weft.current_company_id() is not null and exists(select from weft.purpose_erasures e
    where e.company_id=weft.current_company_id() and e.status in ('queued','running')
      and $1 = any(weft.purpose_tree(e.subject_id)))
$$;
revoke all on function weft.purpose_erasure_active(uuid) from public;

-- A new question, a new declaration and new use of one purpose wait only for
-- that person, plugin and purpose, while its erasure is queued or running or
-- waits because nobody knows who withdrew. In review the person can answer a
-- new Yes for new data. Other plugins and purposes go on.
create function weft.purpose_erasure_blocks(person uuid, installation uuid, p_purpose text) returns boolean
language sql stable set search_path='' as $$
  select weft.current_company_id() is not null and exists(select from weft.purpose_erasures e
    where e.company_id=weft.current_company_id() and e.plugin=$2 and e.purpose=$3
      and (e.status in ('queued','running') or (e.status='review' and e.reason='withdrawer_unknown'))
      and $1 = any(weft.purpose_tree(e.subject_id)))
$$;
revoke all on function weft.purpose_erasure_blocks(uuid,uuid,text) from public;

-- A new question, an answer, a declaration and the reading of that consent
-- wait for the same person, plugin and purpose only.
do $block$
declare f record; definition text;
begin
  for f in select * from (values
    ('consent_issue', 'if weft.consent_pending(p_subject) or weft.consent_pending(p_responder) then return null; end if;',
      'if weft.consent_pending(p_subject) or weft.consent_pending(p_responder)
    or weft.purpose_erasure_blocks(p_subject,p_plugin,p_purpose) then return null; end if;'),
    ('consent_answer', 'or weft.consent_pending(r.subject) or weft.consent_pending(r.responder) or',
      'or weft.consent_pending(r.subject) or weft.consent_pending(r.responder)
    or weft.purpose_erasure_blocks(r.subject,r.plugin,r.purpose) or'),
    ('consent_declare', 'if not found or weft.consent_pending(p_subject) or weft.consent_status(p_subject,p,p_purpose)<>''none''',
      'if not found or weft.consent_pending(p_subject) or weft.purpose_erasure_blocks(p_subject,p_plugin,p_purpose)
    or weft.consent_status(p_subject,p,p_purpose)<>''none'''),
    ('history_status', 'and not weft.consent_pending($1)',
      'and not weft.consent_pending($1) and not weft.purpose_erasure_blocks($1,$2,$3)'),
    ('consent_live', 'and not weft.consent_pending(c.id) and c.id=p_subject',
      'and not weft.consent_pending(c.id) and not weft.purpose_erasure_blocks(c.id,p.id,p_purpose) and c.id=p_subject'),
    ('consent_history', 'and not weft.consent_pending(c.id) and c.id=p_subject',
      'and not weft.consent_pending(c.id) and not weft.purpose_erasure_blocks(c.id,p.id,p_purpose) and c.id=p_subject')
  ) v(name, needle, replacement) loop
    select pg_get_functiondef(p.oid) into strict definition from pg_proc p
      where p.pronamespace='weft'::regnamespace and p.proname=f.name;
    if strpos(definition, f.needle)=0 then raise exception 'Missing consent check in %', f.name; end if;
    execute replace(definition, f.needle, f.replacement);
  end loop;
end $block$;

-- New processing of a resource stops while the erasure of one of these people
-- for that plugin is queued or running, or waits for the owner because the
-- core cannot tell who withdrew, unless the resource is declared as not
-- belonging to the purpose. A record that names its purpose, as a sheet does,
-- stops only for an erasure of that purpose. Other people, plugins and
-- purposes go on.
create function weft.purpose_stopped(installation uuid, p_resource text, persons uuid[], p_purpose text)
returns boolean language sql stable set search_path='' as $$
  select weft.current_company_id() is not null and coalesce(cardinality(persons),0)>0 and exists(
    select from weft.purpose_erasures e
      left join weft.purpose_declarations d on d.company_id=e.company_id and d.id=e.declaration_id
    where e.company_id=weft.current_company_id() and e.plugin=installation
      and (e.status in ('queued','running') or (e.status='review' and e.reason='withdrawer_unknown'))
      and weft.purpose_tree(e.subject_id) && persons
      and (p_purpose is null or e.purpose=p_purpose)
      and coalesce(weft.purpose_entry(d.body, p_resource)->>'erase','undeclared')<>'none')
$$;
revoke all on function weft.purpose_stopped(uuid,text,uuid[],text) from public;

create function weft.purpose_stopped(installation uuid, p_resource text, persons uuid[]) returns boolean
language sql stable set search_path='' as $$
  select weft.purpose_stopped($1, $2, $3, null)
$$;
revoke all on function weft.purpose_stopped(uuid,text,uuid[]) from public;

create function weft.purpose_subjects(record uuid) returns uuid[]
language sql stable set search_path='' as $$
  select coalesce(array_agg(distinct subject_id), '{}') from weft.record_subjects
    where company_id=weft.current_company_id() and kind='plugin' and record_id=$1 and ended_at is null
$$;
revoke all on function weft.purpose_subjects(uuid) from public;

create function weft.purpose_on_hold(record uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.purpose_holds where company_id=weft.current_company_id() and record_id=$1)
$$;
revoke all on function weft.purpose_on_hold(uuid) from public;

-- Parts of this record that another item holds may be anybody's: the item
-- waits for the owner instead of cutting what is left.
create function weft.purpose_held_elsewhere(record uuid, p_item uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.purpose_holds where company_id=weft.current_company_id()
    and record_id=$1 and item_id<>$2)
$$;
revoke all on function weft.purpose_held_elsewhere(uuid,uuid) from public;

create function weft.purpose_declaration_id(body jsonb) returns uuid
language sql immutable set search_path='' as $$
  select encode(substring(sha256(convert_to(body::text,'UTF8')) from 1 for 16),'hex')::uuid
$$;
revoke all on function weft.purpose_declaration_id(jsonb) from public;

-- Store the snapshot of this plugin's declaration for this purpose.
create function weft.purpose_snapshot(installation uuid, p_purpose text) returns uuid
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); card jsonb; body jsonb; item uuid;
begin
  select manifest into card from weft.plugins where company_id=tenant and id=installation;
  body := weft.purpose_snapshot_body(coalesce(card,'{}'), installation, p_purpose);
  item := weft.purpose_declaration_id(body);
  insert into weft.purpose_declarations(company_id,id,body) values(tenant,item,body) on conflict do nothing;
  return item;
end $$;
revoke all on function weft.purpose_snapshot(uuid,text) from public;

-- A new erasure takes the snapshot it is given. A queued or running one keeps
-- its own snapshot until it ends.
create function weft.enqueue_purpose_erasure(person uuid, installation uuid, p_purpose text,
  p_source text, journal uuid, snapshot uuid)
returns uuid language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); name text;
begin
  perform weft.lock_team(tenant);
  select plugin_id into name from weft.plugins where company_id=tenant and id=installation;
  insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,journal_id,status,declaration_id)
    values(tenant,person,installation,coalesce(name,'removed'),p_purpose,p_source,journal,'queued',snapshot)
  on conflict (company_id,subject_id,plugin,purpose) do update
    set declaration_id=case when weft.purpose_erasures.status in ('queued','running')
          then weft.purpose_erasures.declaration_id else excluded.declaration_id end,
        status=case when weft.purpose_erasures.status='running' then 'running' else 'queued' end,
        source=excluded.source, journal_id=coalesce(excluded.journal_id,weft.purpose_erasures.journal_id),
        plugin_name=coalesce(name, weft.purpose_erasures.plugin_name),
        reason=null, note=null, decided_by=null, updated_at=clock_timestamp();
  return snapshot;
end $$;
revoke all on function weft.enqueue_purpose_erasure(uuid,uuid,text,text,uuid,uuid) from public;

-- Whose is each protected value of a sheet, and for which purpose: the one
-- answer for the withdrawal, the sweep, the collection, the restore replay and
-- every reading of a sheet. A sheet with owner rows or owners in its payload
-- (from 0121 on) answers from its active owner rows only: one row names the
-- person and purpose of the value; no row, or rows of several people or
-- purposes, cannot be told apart ('unknown': never erased, never read, and
-- the item waits for the owner). Only a sheet saved before 0121, with neither,
-- answers 'legacy': its declaration decides. Asked for one person and purpose,
-- 'mine' is theirs and 'other' surely not theirs; a value several other people
-- claim is not theirs either. Asked for nobody, a value is 'other' or 'unknown'.
create function weft.sheet_value_whose(p_sheet uuid, tree uuid[], p_purpose text)
returns table(field text, whose text, subject_id uuid, purpose text)
language sql stable set search_path='' as $$
  with s as (select x.payload from weft.plugin_sheets x
      where x.company_id=weft.current_company_id() and x.id=$1),
    protected as (select distinct b->>'name' f from s,
        jsonb_array_elements(coalesce(s.payload#>'{template,blocks}','[]')) b
      where b->'protected'='true'::jsonb and b ? 'name' and coalesce(s.payload->'values','{}') ? (b->>'name')),
    claims as (select p.f, count(o.id) n,
        array_agg(o.subject_id order by o.subject_id) filter (where o.id is not null) subjects,
        array_agg(o.purpose order by o.subject_id) filter (where o.id is not null) purposes
      from protected p left join weft.plugin_sheet_owners o on o.company_id=weft.current_company_id()
        and o.sheet=$1 and o.removed_at is null and p.f=any(o.fields)
      group by p.f),
    structured as (select exists(select from weft.plugin_sheet_owners o
        where o.company_id=weft.current_company_id() and o.sheet=$1)
      or coalesce((select s.payload ? 'owners' from s), false) yes)
  select c.f,
    case when not (select yes from structured) then 'legacy'
      when c.n=1 then case when c.subjects[1]=any(coalesce($2,'{}')) and c.purposes[1]=$3 then 'mine' else 'other' end
      when c.n>1 and $2 is not null and not (c.subjects && $2) then 'other'
      else 'unknown' end,
    case when c.n=1 then c.subjects[1] end,
    case when c.n=1 then c.purposes[1] end
  from claims c
$$;
revoke all on function weft.sheet_value_whose(uuid,uuid[],text) from public;

-- The people of a consent state: its subjects or, for a state bound to nobody,
-- whoever its sheets and owner rows name as bound to it.
create function weft.purpose_state_people(state uuid) returns uuid[]
language sql stable set search_path='' as $$
  select case when cardinality(weft.purpose_subjects($1))>0 then weft.purpose_subjects($1)
    else coalesce((select array_agg(distinct x order by x) from (
      select o.subject_id x from weft.plugin_sheet_owners o
        where o.company_id=weft.current_company_id() and o.evidence_id=$1
      union select s.subject_id from weft.plugin_sheets s
        where s.company_id=weft.current_company_id() and s.evidence_id=$1) y), '{}') end
$$;
revoke all on function weft.purpose_state_people(uuid) from public;

-- Who withdrew a state: its only person, or the people recorded as having
-- withdrawn it. Empty when nobody knows: then nothing is erased by a guess.
create function weft.purpose_state_withdrawers(state uuid) returns uuid[]
language sql stable set search_path='' as $$
  select case when cardinality(x.people)=1 then x.people
    else coalesce(array(select w.subject_id from weft.consent_withdrawers w
      where w.company_id=weft.current_company_id() and w.state_id=$1 and w.subject_id=any(x.people)
      order by w.subject_id), '{}') end
  from (select weft.purpose_state_people($1) people) x
$$;
revoke all on function weft.purpose_state_withdrawers(uuid) from public;

-- After values of a sheet are gone, their keys leave payload.owners. A value
-- held for review keeps its key: keeping it puts the value back.
create function weft.purpose_sheet_owner_keys(p_sheet uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company();
begin
  update weft.plugin_sheets s set payload=jsonb_set(s.payload,'{owners}',
      (select coalesce(jsonb_object_agg(k,o),'{}') from jsonb_each(s.payload->'owners') e(k,o)
        where coalesce(s.payload->'values','{}') ? k or exists(select from weft.purpose_holds h
          where h.company_id=tenant and h.record_id=p_sheet and h.path[1]=k)))
    where s.company_id=tenant and s.id=p_sheet and jsonb_typeof(s.payload->'owners')='object'
      and exists(select from jsonb_object_keys(s.payload->'owners') k
        where not coalesce(s.payload->'values','{}') ? k and not exists(select from weft.purpose_holds h
          where h.company_id=tenant and h.record_id=p_sheet and h.path[1]=k));
end $$;
revoke all on function weft.purpose_sheet_owner_keys(uuid) from public;

-- After an erasure step on a sheet: an owner row of these people and purpose
-- whose values are all gone, and none held, closes and keeps no proof link,
-- as after a withdrawal. The keys of gone values leave payload.owners.
create function weft.purpose_sheet_close(p_sheet uuid, tree uuid[], p_purpose text) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company();
begin
  update weft.plugin_sheet_owners o set removed_at=clock_timestamp(), evidence_id=null
    from weft.plugin_sheets s
    where o.company_id=tenant and o.sheet=p_sheet and o.removed_at is null
      and o.subject_id=any(tree) and o.purpose=p_purpose
      and s.company_id=tenant and s.id=p_sheet
      and not exists(select from unnest(o.fields) f where coalesce(s.payload->'values','{}') ? f
        or exists(select from weft.purpose_holds h where h.company_id=tenant and h.record_id=p_sheet and h.path[1]=f));
  perform weft.purpose_sheet_owner_keys(p_sheet);
end $$;
revoke all on function weft.purpose_sheet_close(uuid,uuid[],text) from public;

-- The erasure of one person's sheet values of 0121 asks the same question:
-- only a value whose one open owner row is that person's for that purpose
-- goes. A value another person also claims stays, and the row stays open
-- while it holds a value.
create or replace function weft.erase_sheet_values(p_subject uuid,p_plugin uuid,p_purpose text) returns integer
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); owner record; total integer:=0;
begin
  perform weft.lock_team(tenant);
  for owner in select o.* from weft.plugin_sheet_owners o join weft.plugin_sheets s
      on s.company_id=o.company_id and s.id=o.sheet
    where o.company_id=tenant and o.subject_id=p_subject and o.purpose=p_purpose
      and s.plugin=p_plugin and o.removed_at is null for update of o loop
    perform weft.sheet_remove_fields(owner.sheet, array(select w.field
      from weft.sheet_value_whose(owner.sheet, array[p_subject], p_purpose) w
      where w.whose='mine' and w.field=any(owner.fields)));
    perform weft.purpose_sheet_close(owner.sheet, array[p_subject], p_purpose);
    total:=total+1;
  end loop;
  return total;
end $$;
revoke all on function weft.erase_sheet_values(uuid,uuid,text) from public;

-- A withdrawal erases at once only the sheet values that surely belong to the
-- person who withdrew and are bound to that proof through the person's owner
-- row (its own proof, or the sheet's). Another person's value stays readable
-- and unchanged; a value nobody can tell apart, and a sheet saved before 0121
-- whose declaration decides, wait for the erasure queued in the same
-- transaction. With nobody known as the withdrawer, nothing is erased here.
create function weft.purpose_withdraw_sheets(state uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); s weft.plugin_sheets%rowtype; persons uuid[]; person uuid;
  fields text[]; started boolean;
begin
  -- Reentrant: the caller already holds the team lock; taking it here keeps the order.
  perform weft.lock_team(tenant);
  persons := weft.purpose_state_withdrawers(state);
  if cardinality(persons)=0 then return; end if;
  started := weft.purpose_engine_begin();
  for s in select x.* from weft.plugin_sheets x where x.company_id=tenant and (x.evidence_id=state
      or exists(select from weft.plugin_sheet_owners o where o.company_id=tenant and o.sheet=x.id
        and o.evidence_id=state and o.removed_at is null))
    order by x.id for update loop
    foreach person in array persons loop
      fields := array(select distinct w.field from weft.plugin_sheet_owners o
        cross join lateral weft.sheet_value_whose(s.id, array[person], o.purpose) w
        where o.company_id=tenant and o.sheet=s.id and o.removed_at is null and o.subject_id=person
          and (o.evidence_id=state or (o.evidence_id is null and s.evidence_id=state))
          and w.whose='mine' and w.field=any(o.fields));
      perform weft.sheet_remove_fields(s.id, fields);
      update weft.plugin_sheet_owners o set removed_at=clock_timestamp(), evidence_id=null
        where o.company_id=tenant and o.sheet=s.id and o.removed_at is null and o.subject_id=person
          and (o.evidence_id=state or (o.evidence_id is null and s.evidence_id=state))
          and not exists(select from unnest(o.fields) f, weft.plugin_sheets x
            where x.company_id=tenant and x.id=s.id and coalesce(x.payload->'values','{}') ? f);
    end loop;
    perform weft.purpose_sheet_owner_keys(s.id);
    -- The sheet's own proof was the withdrawer's: it proves nothing any more.
    if s.evidence_id=state and s.subject_id=any(persons) then
      update weft.plugin_sheets set evidence_id=null where company_id=tenant and id=s.id;
    end if;
  end loop;
  perform weft.purpose_engine_end(started);
end $$;
revoke all on function weft.purpose_withdraw_sheets(uuid) from public;

-- S69a calls this on withdrawal and on replay after a restore. A shared link
-- of an asset bound to the state closes, unless the asset is known to be only
-- other people's; its bytes go only when its one person is the withdrawer.
-- Sheets keep only what weft.purpose_withdraw_sheets may erase at once.
create or replace function weft.withdraw_evidence(item uuid, health boolean) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); persons uuid[] := '{}';
begin
  perform weft.lock_team(tenant);
  if health then persons := weft.purpose_state_withdrawers(item); end if;
  update weft.private_assets a set link_hash=null,expires_at=null,revoked_at=coalesce(a.revoked_at,clock_timestamp())
    where a.company_id=tenant and exists(select from jsonb_each(a.bindings) b where b.value->>'state'=item::text)
      and not (cardinality(persons)>0
        and exists(select from weft.record_subjects s where s.company_id=tenant and s.kind='asset' and s.record_id=a.id)
        and not exists(select from weft.record_subjects s where s.company_id=tenant and s.kind='asset'
          and s.record_id=a.id and s.subject_id=any(persons)));
  if not health then return; end if;
  delete from weft.conversation_attachments x using weft.private_assets a
    where x.company_id=tenant and a.company_id=tenant and x.id=a.id
      and exists(select from jsonb_each(a.bindings) b where b.value->>'state'=item::text)
      and 1=(select count(*) from weft.record_subjects s where s.company_id=tenant and s.kind='asset' and s.record_id=a.id)
      and exists(select from weft.record_subjects s where s.company_id=tenant and s.kind='asset'
        and s.record_id=a.id and s.subject_id=any(persons));
  with erased as (delete from weft.private_assets a where a.company_id=tenant
      and exists(select from jsonb_each(a.bindings) b where b.value->>'state'=item::text)
      and 1=(select count(*) from weft.record_subjects s where s.company_id=tenant and s.kind='asset' and s.record_id=a.id)
      and exists(select from weft.record_subjects s where s.company_id=tenant and s.kind='asset'
        and s.record_id=a.id and s.subject_id=any(persons))
    returning a.id)
  delete from weft.record_subjects s using erased where s.company_id=tenant and s.kind='asset' and s.record_id=erased.id;
  perform weft.purpose_withdraw_sheets(item);
end $$;
revoke all on function weft.withdraw_evidence(uuid,boolean) from public;

-- The protected values of a sheet that no reader may show now: a value its
-- owner rows cannot tell apart, and a value whose person and purpose wait for
-- an erasure (queued, running, or waiting for the owner to say who withdrew,
-- when every person of the state waits). A sheet saved before 0121 waits with
-- the people the collection reads it for: its subject and linked people, for
-- its purpose or, with none, for any. When the erasure ends, or the owner
-- says the person did not withdraw, the values are read again.
create function weft.sheet_closed_fields(p_sheet uuid) returns text[]
language sql stable set search_path='' as $$
  select coalesce(array_agg(distinct w.field order by w.field), '{}')
  from weft.plugin_sheets s cross join lateral weft.sheet_value_whose(s.id, null, null) w
  where s.company_id=weft.current_company_id() and s.id=$1
    and (w.whose='unknown'
      or (w.subject_id is not null and weft.purpose_erasure_blocks(w.subject_id, s.plugin, w.purpose))
      or (w.whose='legacy' and exists(select from weft.purpose_erasures e
        where e.company_id=s.company_id and e.plugin=s.plugin
          and e.purpose=coalesce(s.target->>'purpose', e.purpose)
          and (weft.purpose_erasure_blocks(s.subject_id, s.plugin, e.purpose)
            or exists(select from weft.record_subjects rs where rs.company_id=s.company_id
              and rs.kind='plugin' and rs.record_id=s.id and rs.ended_at is null
              and weft.purpose_erasure_blocks(rs.subject_id, s.plugin, e.purpose))))))
$$;
revoke all on function weft.sheet_closed_fields(uuid) from public;

-- Every reader of a sheet (plugin_flow at opening and in print, sheet_archive
-- and a source sheet) closes those values, as it closes the values of a person
-- out of reach. A closed value takes the computed output with it.
alter function weft.sheet_open_payload(uuid,uuid,weft.plugin_sheets,weft.plugins,boolean)
  rename to sheet_open_payload_before_purpose;
create function weft.sheet_open_payload(viewer uuid,anchor uuid,sheet weft.plugin_sheets,card weft.plugins,print boolean)
returns jsonb language plpgsql stable set search_path='' as $$
declare result jsonb; closed text[];
begin
  result := weft.sheet_open_payload_before_purpose(viewer,anchor,sheet,card,print);
  closed := weft.sheet_closed_fields(sheet.id);
  if cardinality(closed)=0 then return result; end if;
  return result||jsonb_build_object(
    'closed',(select to_jsonb(array_agg(distinct x order by x)) from (
      select jsonb_array_elements_text(coalesce(result->'closed','[]')) x union select unnest(closed)) y),
    'values',coalesce(result->'values','{}')-closed,'decisions',coalesce(result->'decisions','{}')-closed,
    'output','{"summary":[],"rows":[]}'::jsonb);
end $$;
revoke all on function weft.sheet_open_payload(uuid,uuid,weft.plugin_sheets,weft.plugins,boolean) from public;

alter function weft.flow_source(uuid,weft.plugins,uuid,jsonb,uuid) rename to flow_source_before_purpose;
create function weft.flow_source(viewer uuid,card weft.plugins,owner uuid,block jsonb,item uuid)
returns jsonb language sql stable set search_path='' as $$
  select case when x.r is null then null else x.r||jsonb_build_object(
      'values',coalesce(x.r->'values','{}')-y.closed,'owners',coalesce(x.r->'owners','{}')-y.closed) end
  from (select weft.flow_source_before_purpose($1,$2,$3,$4,$5) r) x
  cross join lateral (select coalesce(weft.sheet_closed_fields((x.r->>'id')::uuid), '{}') closed) y
$$;
revoke all on function weft.flow_source(uuid,weft.plugins,uuid,jsonb,uuid) from public;

-- A state bound to several people whose withdrawal names nobody: nothing is
-- erased. Each person's erasure waits for the owner, and new processing of
-- the purpose's records stops for them until the owner decides.
create function weft.open_withdrawer_review(person uuid, installation uuid, p_purpose text,
  journal uuid, snapshot uuid)
returns void language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); name text;
begin
  perform weft.lock_team(tenant);
  select plugin_id into name from weft.plugins where company_id=tenant and id=installation;
  insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,journal_id,status,reason,declaration_id)
    values(tenant,person,installation,coalesce(name,'removed'),p_purpose,'withdrawal',journal,'review','withdrawer_unknown',snapshot)
  on conflict (company_id,subject_id,plugin,purpose) do update
    set status=case when weft.purpose_erasures.status in ('queued','running') then weft.purpose_erasures.status
          else 'review' end,
        reason=case when weft.purpose_erasures.status in ('queued','running') then weft.purpose_erasures.reason
          else 'withdrawer_unknown' end,
        source=case when weft.purpose_erasures.status in ('queued','running') then weft.purpose_erasures.source
          else 'withdrawal' end,
        journal_id=case when weft.purpose_erasures.status in ('queued','running') then weft.purpose_erasures.journal_id
          else excluded.journal_id end,
        declaration_id=case when weft.purpose_erasures.status in ('queued','running')
          then weft.purpose_erasures.declaration_id else excluded.declaration_id end,
        note=case when weft.purpose_erasures.status in ('queued','running') then weft.purpose_erasures.note end,
        decided_by=null, plugin_name=coalesce(name, weft.purpose_erasures.plugin_name), updated_at=clock_timestamp();
end $$;
revoke all on function weft.open_withdrawer_review(uuid,uuid,text,uuid,uuid) from public;

-- Trigger functions cannot be invoked with PERFORM. Repeat the S69a body, then
-- enqueue purpose erasure in the same transaction as the journal write, and
-- journal the snapshot right after the withdrawal.
create or replace function weft.capture_withdrawal() returns trigger language plpgsql set search_path='' as $$
declare spec jsonb; revoked text; health boolean; person uuid; withdrawn_purpose text; journal uuid; snap uuid;
  people uuid[]; writer uuid; withdrawers uuid[] := '{}';
begin
  select manifest#>'{data,consentEvidence}' into spec from weft.plugins where id=new.plugin and company_id=new.company_id;
  revoked:=spec#>>'{fields,revoked}';
  if new.resource=spec->>'state' and not exists(select from weft.person_rights
      where company_id=new.company_id and subject_id=new.id and operation in (3,4))
    and (new.value->revoked='true'::jsonb
    or coalesce(new.value->(spec#>>'{fields,revokedAt}'),'null')<>'null')
    and (tg_op='INSERT' or (old.value->revoked is distinct from 'true'::jsonb
      and coalesce(old.value->(spec#>>'{fields,revokedAt}'),'null')='null')) then
    health:=coalesce(spec->'healthPurposes' ? (new.value->>(spec#>>'{fields,purpose}')),false)
      or (tg_op='UPDATE' and coalesce(spec->'healthPurposes' ? (old.value->>(spec#>>'{fields,purpose}')),false));
    perform weft.rights_append(case when health then 4 else 3 end,new.id);
    if health then
      people := weft.purpose_state_people(new.id);
      -- Only the person who withdrew: the state's only person, or the person
      -- the plugin context wrote for. Nobody is erased by a guess. Who it is
      -- is known before anything is erased.
      if cardinality(people)=1 then
        withdrawers := people;
      else
        select w.subject_id into writer from weft.purpose_writers w
          where w.company_id=new.company_id and w.xact=pg_current_xact_id() and w.record_id=new.id;
        if writer=any(people) then withdrawers := array[writer]; end if;
      end if;
      if cardinality(people)>1 then
        foreach person in array withdrawers loop
          insert into weft.consent_withdrawers(company_id,state_id,subject_id)
            values(new.company_id,new.id,person) on conflict do nothing;
        end loop;
      end if;
    end if;
    perform weft.withdraw_evidence(new.id,health);
    if health then
      withdrawn_purpose := coalesce(new.value->>(spec#>>'{fields,purpose}'), old.value->>(spec#>>'{fields,purpose}'));
      select id into journal from weft.person_rights
        where company_id=new.company_id and subject_id=new.id and operation=4 order by ordinal desc limit 1;
      snap := weft.purpose_snapshot(new.plugin, withdrawn_purpose);
      if cardinality(withdrawers)>0 then
        foreach person in array withdrawers loop
          perform weft.rights_append(8, person);
          perform weft.enqueue_purpose_erasure(person, new.plugin, withdrawn_purpose, 'withdrawal', journal, snap);
        end loop;
      else
        foreach person in array people loop
          perform weft.open_withdrawer_review(person, new.plugin, withdrawn_purpose, journal, snap);
        end loop;
      end if;
      perform weft.rights_append(7, snap);
    end if;
  end if;
  return new;
end $$;
revoke all on function weft.capture_withdrawal() from public;

-- A declared client's No on a health purpose, while the declaration was live,
-- starts the erasure with a fresh snapshot.
do $migration$
declare definition text;
begin
  select pg_get_functiondef(p.oid) into strict definition from pg_proc p
    where p.pronamespace='weft'::regnamespace and p.proname='consent_answer';
  if strpos(definition, 'proof_id uuid:=gen_random_uuid(); state_id uuid:=gen_random_uuid(); file bytea; state_value jsonb;')=0 then
    raise exception 'Missing consent answer locals';
  end if;
  definition := replace(definition,
    'proof_id uuid:=gen_random_uuid(); state_id uuid:=gen_random_uuid(); file bytea; state_value jsonb;',
    'proof_id uuid:=gen_random_uuid(); state_id uuid:=gen_random_uuid(); file bytea; state_value jsonb; declaration_id uuid; live boolean; snap uuid;');
  if strpos(definition, $old$    if found then
      perform weft.write_action_fact(gen_random_uuid(),'succeeded','system','policy','cli',
        'core.consent.revoked',1,'contact',r.subject,null);
    end if;$old$)=0 then
    raise exception 'Missing consent refusal close';
  end if;
  definition := replace(definition,
    $old$    if found then
      perform weft.write_action_fact(gen_random_uuid(),'succeeded','system','policy','cli',
        'core.consent.revoked',1,'contact',r.subject,null);
    end if;$old$,
    $new$    live := found;
    if live then
      perform weft.write_action_fact(gen_random_uuid(),'succeeded','system','policy','cli',
        'core.consent.revoked',1,'contact',r.subject,null);
    end if;$new$);
  if strpos(definition, $old$    return jsonb_build_object('choiceDate',weft.tax_company_date(instant),'confirmation',copy->'no','tablet',r.channel='tablet');$old$)=0 then
    raise exception 'Missing consent refusal return';
  end if;
  definition := replace(definition,
    $old$    return jsonb_build_object('choiceDate',weft.tax_company_date(instant),'confirmation',copy->'no','tablet',r.channel='tablet');$old$,
    $new$    if not live and p.manifest->'data'->'consentEvidence'->'healthPurposes' ? r.purpose then
      select decl.id into declaration_id from weft.consent_declarations decl
        where decl.company_id=tenant and decl.subject=r.subject and decl.plugin=p.id
          and decl.purpose=r.purpose and decl.ended_by='no'
        order by decl.ended_at desc limit 1;
      if found then
        perform weft.rights_append(6, declaration_id);
        snap := weft.purpose_snapshot(p.id, r.purpose);
        perform weft.enqueue_purpose_erasure(r.subject, p.id, r.purpose, 'declared_no',
          (select id from weft.person_rights where company_id=tenant and subject_id=declaration_id and operation=6
            order by ordinal desc limit 1), snap);
        perform weft.rights_append(7, snap);
      end if;
    end if;
    return jsonb_build_object('choiceDate',weft.tax_company_date(instant),'confirmation',copy->'no','tablet',r.channel='tablet');$new$);
  execute definition;
end $migration$;

create function weft.purpose_sheet_stopped(record uuid, installation uuid, p_resource text, persons uuid[],
  target jsonb) returns boolean
language sql stable set search_path='' as $$
  select (target->'manual' is distinct from 'true'::jsonb
      and weft.purpose_stopped(installation, p_resource, persons, target->>'purpose'))
    or exists(select from weft.plugin_sheet_owners o where o.company_id=weft.current_company_id()
      and o.sheet=record and o.removed_at is null
      and weft.purpose_stopped(installation, p_resource, array[o.subject_id], o.purpose))
$$;
revoke all on function weft.purpose_sheet_stopped(uuid,uuid,text,uuid[],jsonb) from public;

-- Writes stop on a held record, and on the person's declared records while
-- the erasure is queued or running. Other people are never stopped. A sheet
-- names its purpose: it stops only for that purpose, or for a person whose
-- owner row on it is of the purpose erased. A sheet of the manual mode asks no
-- consent and goes on.
create function weft.purpose_write_stop() returns trigger language plpgsql set search_path='' as $$
declare persons uuid[]; installation uuid; resource text; record uuid; target jsonb; stopped boolean;
begin
  if weft.purpose_engine_active() then return coalesce(new, old); end if;
  if tg_op='DELETE' then
    record := old.id; installation := old.plugin; resource := old.resource;
  else
    record := new.id; installation := new.plugin; resource := new.resource;
  end if;
  persons := weft.purpose_subjects(record);
  if tg_table_name='plugin_data' then
    persons := persons || case when tg_op='DELETE' then array_remove(array[old.contact_id], null)
      when tg_op='UPDATE' then array_remove(array[new.contact_id, old.contact_id], null)
      else array_remove(array[new.contact_id], null) end;
  elsif tg_table_name='plugin_sheets' then
    persons := persons || case when tg_op='DELETE' then array_remove(array[old.subject_id], null)
      when tg_op='UPDATE' then array_remove(array[new.subject_id, old.subject_id], null)
      else array_remove(array[new.subject_id], null) end;
  end if;
  if tg_table_name='plugin_sheets' then
    target := case when tg_op='DELETE' then old.target else new.target end;
    stopped := weft.purpose_sheet_stopped(record, installation, resource, persons, target);
  else
    stopped := weft.purpose_stopped(installation, resource, persons);
  end if;
  if weft.purpose_on_hold(record) or stopped then
    raise exception 'purpose erasure in progress' using errcode = '42501';
  end if;
  return coalesce(new, old);
end $$;
revoke all on function weft.purpose_write_stop() from public;
create trigger purpose_write_stop before insert or update or delete on weft.plugin_data
  for each row execute function weft.purpose_write_stop();
create trigger purpose_write_stop before insert or update or delete on weft.plugin_company_records
  for each row execute function weft.purpose_write_stop();
create trigger purpose_write_stop before insert or update or delete on weft.plugin_sheets
  for each row execute function weft.purpose_write_stop();

-- An update, a reinstall, a rollback or a restore that erases less for a
-- purpose needs the owner's acceptance in the same transaction. Every path
-- that replaces a manifest writes weft.plugins.manifest, so the check sits on
-- that column. Erasing less: a declaration, a type or a part goes, a type
-- erases less (record, then parts, then none), or a part changes its owner.
create function weft.purpose_same_owner(a jsonb, b jsonb) returns boolean
language sql immutable set search_path='' as $$
  select a->'owner' is not distinct from b->'owner' and a->'person' is not distinct from b->'person'
    and a->'file' is not distinct from b->'file'
$$;
revoke all on function weft.purpose_same_owner(jsonb,jsonb) from public;

create function weft.purpose_erasure_weaker(before jsonb, after jsonb) returns boolean
language plpgsql immutable set search_path='' as $$
declare r jsonb; m jsonb; part jsonb; kept jsonb; was integer; now integer;
begin
  if jsonb_typeof(before#>'{data,purposeErasure}') is distinct from 'object' then return false; end if;
  if jsonb_typeof(after#>'{data,purposeErasure}') is distinct from 'object' then return true; end if;
  for r in select value from jsonb_array_elements(coalesce(before#>'{data,purposeErasure,records}','[]')) loop
    m := null;
    select value into m from jsonb_array_elements(coalesce(after#>'{data,purposeErasure,records}','[]'))
      where value->>'resource'=r->>'resource' and value->>'purpose'=r->>'purpose' limit 1;
    if m is null then return true; end if;
    was := case r->>'erase' when 'none' then 0 when 'parts' then 1 when 'record' then 2 end;
    now := case m->>'erase' when 'none' then 0 when 'parts' then 1 when 'record' then 2 end;
    if now is null or now<was then return true; end if;
    if now=was and r->>'erase'='record' and not weft.purpose_same_owner(r,m) then return true; end if;
    if now=was and r->>'erase'='parts' then
      for part in select value from jsonb_array_elements(coalesce(r->'parts','[]')) loop
        kept := null;
        select value into kept from jsonb_array_elements(coalesce(m->'parts','[]'))
          where value->>'path'=part->>'path' limit 1;
        if kept is null or not weft.purpose_same_owner(part,kept) then return true; end if;
      end loop;
    end if;
  end loop;
  return false;
end $$;
revoke all on function weft.purpose_erasure_weaker(jsonb,jsonb) from public;

create function weft.accept_weaker_erasure(p_plugin text) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  if not weft.require_erasure_owner() then return false; end if;
  -- An acceptance lasts one transaction: one of an earlier transaction is spent.
  delete from weft.purpose_weaker_accepts where company_id=weft.require_company() and xact<>pg_current_xact_id();
  insert into weft.purpose_weaker_accepts(company_id,plugin_id,xact)
    values(weft.require_company(),p_plugin,pg_current_xact_id()) on conflict do nothing;
  return true;
end $$;
revoke all on function weft.accept_weaker_erasure(text) from public;
grant execute on function weft.accept_weaker_erasure(text) to weft_business;

-- The acceptance is used once, by the change it was given for, and removed with it.
create function weft.purpose_weaker_spend(company uuid, p_plugin text) returns boolean
language plpgsql security definer set search_path='' as $$
begin
  delete from weft.purpose_weaker_accepts a where a.company_id=company
    and a.plugin_id=p_plugin and a.xact=pg_current_xact_id();
  return found;
end $$;
revoke all on function weft.purpose_weaker_spend(uuid,text) from public;

create function weft.purpose_keep_erasure() returns trigger language plpgsql set search_path='' as $$
begin
  if weft.purpose_erasure_weaker(old.manifest, new.manifest)
    and not weft.purpose_weaker_spend(new.company_id, new.plugin_id) then
    raise exception 'erasure_review' using errcode='WPE01';
  end if;
  return new;
end $$;
revoke all on function weft.purpose_keep_erasure() from public;
create trigger purpose_keep_erasure before update of manifest on weft.plugins
  for each row when (old.manifest is distinct from new.manifest)
  execute function weft.purpose_keep_erasure();

-- A consent state names exactly one person: a second person is refused when the
-- state is created and when a person is linked to it later.
create function weft.consent_state_one_subject() returns trigger language plpgsql set search_path='' as $$
begin
  if new.kind is distinct from 'plugin' or new.ended_at is not null then return new; end if;
  if exists(select from weft.plugin_company_records d join weft.plugins p
      on p.company_id=d.company_id and p.id=d.plugin
      where d.company_id=new.company_id and d.id=new.record_id
        and d.resource=p.manifest#>>'{data,consentEvidence,state}')
    and exists(select from weft.record_subjects s where s.company_id=new.company_id and s.kind='plugin'
      and s.record_id=new.record_id and s.ended_at is null and s.subject_id<>new.subject_id
      and s.id is distinct from new.id) then
    raise exception 'a consent state names one person' using errcode='WPS01';
  end if;
  return new;
end $$;
revoke all on function weft.consent_state_one_subject() from public;
create trigger consent_state_one_subject before insert or update of subject_id, ended_at on weft.record_subjects
  for each row execute function weft.consent_state_one_subject();

-- A company record gets its people after the insert: stop the link instead.
create function weft.purpose_subject_stop() returns trigger language plpgsql set search_path='' as $$
declare installation uuid; resource text; target jsonb;
begin
  if new.kind is distinct from 'plugin' or weft.purpose_engine_active() then return new; end if;
  select d.plugin, d.resource into installation, resource from weft.plugin_company_records d
    where d.company_id=new.company_id and d.id=new.record_id;
  if installation is null then
    select d.plugin, d.resource into installation, resource from weft.plugin_data d
      where d.company_id=new.company_id and d.id=new.record_id;
  end if;
  if installation is null then
    select s.plugin, s.resource, s.target into installation, resource, target from weft.plugin_sheets s
      where s.company_id=new.company_id and s.id=new.record_id;
  end if;
  if installation is not null and (weft.purpose_on_hold(new.record_id)
      or (target is null and weft.purpose_stopped(installation, resource, array[new.subject_id]))
      or (target is not null and weft.purpose_sheet_stopped(new.record_id, installation, resource,
        array[new.subject_id], target))) then
    raise exception 'purpose erasure in progress' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function weft.purpose_subject_stop() from public;
create trigger purpose_subject_stop before insert or update of subject_id, record_id on weft.record_subjects
  for each row execute function weft.purpose_subject_stop();

-- Messages on a line of the purpose stop for that person only.
create function weft.purpose_conversation_stop() returns trigger language plpgsql set search_path='' as $$
declare person uuid; queue_purpose text;
begin
  if weft.purpose_engine_active() then return new; end if;
  select t.contact_id, q.purpose into person, queue_purpose
    from weft.conversation_threads t
    left join weft.conversation_queues q
      on q.company_id=t.company_id and q.channel_id=t.channel_id
    where t.company_id=new.company_id and t.id=new.thread_id;
  if person is not null and queue_purpose is not null
    and exists(select from weft.purpose_erasures e
      where e.company_id=new.company_id and e.purpose=queue_purpose
        and e.status in ('queued','running') and person = any(weft.purpose_tree(e.subject_id))) then
    raise exception 'purpose erasure in progress' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function weft.purpose_conversation_stop() from public;
create trigger purpose_conversation_stop before insert or update on weft.conversation_messages
  for each row execute function weft.purpose_conversation_stop();

-- An unmerge while the erasure runs would split the tree it is erasing.
create function weft.purpose_unmerge_stop() returns trigger language plpgsql set search_path='' as $$
begin
  if old.merged_into is not null and new.merged_into is distinct from old.merged_into
    and not weft.purpose_engine_active()
    and (weft.purpose_erasure_active(old.id) or weft.purpose_erasure_active(old.merged_into)) then
    raise exception 'purpose erasure in progress' using errcode = '42501';
  end if;
  return new;
end $$;
revoke all on function weft.purpose_unmerge_stop() from public;
create trigger purpose_unmerge_stop before update of merged_into on weft.contacts
  for each row execute function weft.purpose_unmerge_stop();

-- Jobs sweep and restore replay have no web person. FORCE RLS still evaluates
-- these restrictive policies, so the engine's own transaction skips the person
-- check. No role can mark a transaction as the engine's.
drop policy plugin_subjects on weft.plugin_data;
create policy plugin_subjects on weft.plugin_data as restrictive for select
  using (case when weft.purpose_engine_active() then true
    when contact_id is null then true
    else weft.subjects_visible(weft.require_full_person(),'plugin',id) end);
drop policy plugin_subject_writes on weft.plugin_data;
create policy plugin_subject_writes on weft.plugin_data as restrictive for update
  using (case when weft.purpose_engine_active() then true
    when contact_id is null then true
    else weft.subjects_visible(weft.require_full_person(),'plugin',id,true) end);
-- History is append-only, except that the engine takes erased values out of
-- the previous values it keeps.
create policy purpose_redact on weft.audit_content for update
  using (company_id=weft.current_company_id() and weft.purpose_engine_active())
  with check (company_id=weft.current_company_id() and weft.purpose_engine_active());

alter function weft.contact_merge_reason(uuid,uuid,uuid) rename to contact_merge_reason_before_purpose;
create function weft.contact_merge_reason(p_person uuid, p_survivor uuid, p_absorbed uuid) returns text
language sql stable set search_path='' as $$
  select coalesce(weft.contact_merge_reason_before_purpose(p_person,p_survivor,p_absorbed),
    case when weft.purpose_erasure_active(p_survivor) or weft.purpose_erasure_active(p_absorbed)
      then 'merge' end)
$$;
revoke all on function weft.contact_merge_reason(uuid,uuid,uuid) from public;

-- Reads of the person's declared records stop while the erasure is queued or
-- running. Held parts are already out of the record.
alter function weft.company_record(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid)
  rename to company_record_before_purpose;
create function weft.company_record(p_token bytea,p_plugin text,p_target uuid,p_op text,p_resource text,
  p_key text,p_read text[],p_fields jsonb,p_version integer,p_receipt uuid) returns jsonb
language plpgsql volatile set search_path='' as $$
declare result jsonb; item weft.plugin_company_records%rowtype; tenant uuid:=weft.require_company();
begin
  -- The context's target, checked by the write below, names who withdraws a
  -- state bound to several people. It lasts for this write only.
  if p_op='update' then
    select d.* into item from weft.plugin_company_records d
      join weft.plugins p on p.company_id=d.company_id and p.id=d.plugin
      where d.company_id=tenant and p.plugin_id=p_plugin and d.resource=p_resource and d.record_key=p_key;
    if found then
      insert into weft.purpose_writers(company_id,xact,record_id,subject_id)
        values(tenant,pg_current_xact_id(),item.id,p_target)
        on conflict (company_id,xact,record_id) do update set subject_id=excluded.subject_id;
    end if;
  end if;
  begin
    result := weft.company_record_before_purpose($1,$2,$3,$4,$5,$6,$7,$8,$9,$10);
  exception when sqlstate 'WPS01' then
    result := '{"status":"denied"}';
  end;
  if p_op='update' then
    delete from weft.purpose_writers where company_id=tenant and xact=pg_current_xact_id();
  end if;
  if p_op is distinct from 'read' or result->>'status' is distinct from 'ok' then return result; end if;
  select d.* into item from weft.plugin_company_records d
    join weft.plugins p on p.company_id=d.company_id and p.id=d.plugin
    where d.company_id=weft.require_company() and p.plugin_id=p_plugin
      and d.resource=p_resource and d.record_key=p_key;
  if found and weft.purpose_stopped(item.plugin, p_resource, weft.purpose_subjects(item.id)) then
    return '{"status":"denied"}';
  end if;
  return result;
end $$;
revoke all on function weft.company_record(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid) from public;

alter function weft.plugin_record_read(bytea,text,uuid,text,text,text[])
  rename to plugin_record_read_before_purpose;
revoke all on function weft.plugin_record_read_before_purpose(bytea,text,uuid,text,text,text[])
  from public,weft_business;
create function weft.plugin_record_read(p_token bytea,p_plugin text,p_target uuid,p_resource text,
  p_record_key text,p_fields text[]) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare result jsonb; installation uuid; company uuid:=weft.require_company();
begin
  result := weft.plugin_record_read_before_purpose($1,$2,$3,$4,$5,$6);
  if result->>'status' is distinct from 'ok' or p_target=company then return result; end if;
  select p.id into installation from weft.plugins p
    where p.company_id=company and p.plugin_id=p_plugin;
  if found and weft.purpose_stopped(installation, p_resource, array[p_target]) then
    return '{"status":"denied"}';
  end if;
  return result;
end $$;
revoke all on function weft.plugin_record_read(bytea,text,uuid,text,text,text[]) from public;
grant execute on function weft.plugin_record_read(bytea,text,uuid,text,text,text[]) to weft_business;

alter function weft.plugin_record_list(bytea,text,uuid,text,text[],integer,text)
  rename to plugin_record_list_before_purpose;
revoke all on function weft.plugin_record_list_before_purpose(bytea,text,uuid,text,text[],integer,text)
  from public,weft_business;
create function weft.plugin_record_list(p_token bytea,p_plugin text,p_target uuid,p_resource text,
  p_fields text[],p_limit integer,p_after text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare result jsonb; item jsonb; items jsonb := '[]'; record uuid;
  installation uuid; company uuid:=weft.require_company();
begin
  result := weft.plugin_record_list_before_purpose($1,$2,$3,$4,$5,$6,$7);
  if result->>'status' is distinct from 'ok' then return result; end if;
  select p.id into installation from weft.plugins p
    where p.company_id=company and p.plugin_id=p_plugin;
  if not found then return result; end if;
  if p_target <> company then
    if weft.purpose_stopped(installation, p_resource, array[p_target]) then
      return '{"status":"denied"}';
    end if;
    return result;
  end if;
  for item in select value from jsonb_array_elements(coalesce(result->'items','[]'::jsonb)) loop
    record := null;
    select d.id into record from weft.plugin_company_records d
      where d.company_id=company and d.plugin=installation and d.resource=p_resource
        and d.record_key=item->>'record_key';
    if record is not null and weft.purpose_stopped(installation, p_resource, weft.purpose_subjects(record)) then
      continue;
    end if;
    items := items || jsonb_build_array(item);
  end loop;
  return jsonb_set(result, '{items}', items);
end $$;
revoke all on function weft.plugin_record_list(bytea,text,uuid,text,text[],integer,text) from public;
grant execute on function weft.plugin_record_list(bytea,text,uuid,text,text[],integer,text) to weft_business;

-- Concrete paths in a value for one declared path. A value of an unexpected
-- type raises WPV01: the engine sends that item alone to review.
create function weft.purpose_paths(v jsonb, pattern text[], prefix text[] default '{}') returns setof text[]
language plpgsql immutable set search_path='' as $$
declare seg text; key text; list jsonb; i integer;
begin
  if coalesce(cardinality(pattern),0)=0 then return next prefix; return; end if;
  if v is null or v='null'::jsonb then return; end if;
  if jsonb_typeof(v) <> 'object' then raise exception 'purpose value' using errcode='WPV01'; end if;
  seg := pattern[1];
  if right(seg,2)='[]' then
    key := left(seg,-2);
    if not v ? key or v->key='null'::jsonb then return; end if;
    list := v->key;
    if jsonb_typeof(list) <> 'array' then raise exception 'purpose value' using errcode='WPV01'; end if;
    for i in 0..jsonb_array_length(list)-1 loop
      if cardinality(pattern)=1 then
        return next prefix||key||i::text;
      else
        return query select * from weft.purpose_paths(list->i, pattern[2:], prefix||key||i::text);
      end if;
    end loop;
  else
    if not v ? seg then return; end if;
    if cardinality(pattern)=1 then return next prefix||seg; return; end if;
    return query select * from weft.purpose_paths(v->seg, pattern[2:], prefix||seg);
  end if;
end $$;
revoke all on function weft.purpose_paths(jsonb,text[],text[]) from public;

-- The owner's concrete path for one concrete part. Leading segments shared
-- with the part, lists included, take the part's own element.
create function weft.purpose_owner_path(part text[], concrete text[], owner text[]) returns text[]
language plpgsql immutable set search_path='' as $$
declare result text[] := '{}'; k integer; at integer := 1; shared boolean := true;
begin
  for k in 1..cardinality(owner) loop
    if shared and k < cardinality(part) and part[k]=owner[k] then
      if right(owner[k],2)='[]' then
        result := result || concrete[at] || concrete[at+1]; at := at+2;
      else
        result := result || concrete[at]; at := at+1;
      end if;
    else
      shared := false;
      if right(owner[k],2)='[]' then raise exception 'purpose value' using errcode='WPV01'; end if;
      result := result || owner[k];
    end if;
  end loop;
  return result;
end $$;
revoke all on function weft.purpose_owner_path(text[],text[],text[]) from public;

-- The other people of an item: its current subjects that are live contacts of
-- this company, outside the erased person's tree.
create function weft.purpose_known(people uuid[], tree uuid[]) returns uuid[]
language sql stable set search_path='' as $$
  select coalesce(array_agg(c.id order by c.id), '{}') from weft.contacts c
    where c.company_id=weft.current_company_id() and c.id=any(coalesce($1,'{}'))
      and not c.id=any(coalesce($2,'{}')) and c.erased_at is null
$$;
revoke all on function weft.purpose_known(uuid[],uuid[]) from public;

-- Whose part this is: 'mine', 'other' or 'unknown'. Without an owner the part
-- belongs to the item's only person; with several people it cannot be told apart.
-- An owner ID is another person's only when that person is a current subject
-- of the item; any other ID cannot be told apart.
create function weft.purpose_whose(v jsonb, owner text[], tree uuid[], shared boolean, known uuid[]) returns text
language plpgsql immutable set search_path='' as $$
declare found_id text;
begin
  if owner is null then return case when shared then 'unknown' else 'mine' end; end if;
  if v #> owner is null or v #> owner='null'::jsonb then return 'unknown'; end if;
  if jsonb_typeof(v #> owner) <> 'string' then raise exception 'purpose value' using errcode='WPV01'; end if;
  found_id := v #>> owner;
  if found_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'purpose value' using errcode='WPV01';
  end if;
  return case when found_id::uuid = any(tree) then 'mine'
    when found_id::uuid = any(coalesce(known,'{}')) then 'other' else 'unknown' end;
end $$;
revoke all on function weft.purpose_whose(jsonb,text[],uuid[],boolean,uuid[]) from public;

-- Decide each part of one value. Result: whole ('erase', 'other', 'hold') for
-- a whole-record entry; else the value without the erased and held parts, the
-- parts to hold, the files to erase and a review reason.
create function weft.purpose_cut(v jsonb, entry jsonb, tree uuid[], shared boolean, sheet boolean,
  protected text[] default null, known uuid[] default null)
returns jsonb language plpgsql immutable set search_path='' as $$
declare parts jsonb; part jsonb; concrete text[]; pattern text[]; owner text[]; whose text;
  plan jsonb := '[]'; step jsonb; holds jsonb := '[]'; files jsonb := '[]';
  review text; result jsonb := v; base jsonb := coalesce(v,'{}'::jsonb); i integer; name text;
begin
  if entry is null and not sheet then
    return jsonb_build_object('whole','hold','review','undeclared');
  end if;
  if not sheet and entry->>'erase'='record' then
    owner := case when entry ? 'owner' then string_to_array(entry->>'owner','.')
      when entry ? 'person' then array[entry->>'person'] end;
    whose := weft.purpose_whose(base, owner, tree, shared, known);
    return case whose when 'mine' then '{"whole":"erase"}'::jsonb
      when 'other' then '{"whole":"other"}'::jsonb
      else '{"whole":"hold","review":"shared"}'::jsonb end;
  end if;
  -- Sheets: every protected block is a part. A part declared for it names its owner.
  if sheet then
    parts := '[]';
    foreach name in array coalesce(protected,'{}') loop
      part := null;
      select p into part from jsonb_array_elements(coalesce(entry->'parts','[]')) p where p->>'path'=name;
      if part is null then
        part := jsonb_build_object('path', name);
        if entry ? 'owner' then part := part||jsonb_build_object('owner', entry->>'owner'); end if;
        if entry ? 'person' then part := part||jsonb_build_object('person', entry->>'person'); end if;
      end if;
      parts := parts || jsonb_build_array(part);
    end loop;
  else
    parts := coalesce(entry->'parts','[]');
  end if;
  for part in select value from jsonb_array_elements(parts) loop
    pattern := string_to_array(part->>'path','.');
    owner := case when part ? 'owner' then string_to_array(part->>'owner','.')
      when part ? 'person' then array[part->>'person'] end;
    for concrete in select * from weft.purpose_paths(base, pattern) loop
      whose := weft.purpose_whose(base,
        case when owner is null then null when part ? 'person' then owner
          else weft.purpose_owner_path(pattern, concrete, owner) end,
        tree, shared, known);
      if whose='other' then continue; end if;
      if whose='mine' and part->'file'='true'::jsonb then
        if jsonb_typeof(base #> concrete) is distinct from 'string'
          or (base #>> concrete) !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
          raise exception 'purpose value' using errcode='WPV01';
        end if;
        files := files || to_jsonb(base #>> concrete);
      end if;
      plan := plan || jsonb_build_array(jsonb_build_object('path', to_jsonb(concrete),
        'hold', whose='unknown', 'value', base #> concrete));
      if whose='unknown' then review := 'shared'; end if;
    end loop;
  end loop;
  -- Remove from the end so that list positions stay valid.
  for i in reverse jsonb_array_length(plan)-1..0 loop
    step := plan->i;
    result := result #- array(select jsonb_array_elements_text(step->'path'));
    if (step->>'hold')::boolean then
      holds := jsonb_build_array(jsonb_build_object('path', step->'path', 'value', step->'value')) || holds;
    end if;
  end loop;
  return jsonb_build_object('value', result, 'holds', holds, 'files', files, 'review', review,
    'changed', jsonb_array_length(plan)>0,
    'erased', (select coalesce(jsonb_agg(s->'path'),'[]') from jsonb_array_elements(plan) s
      where not (s->>'hold')::boolean));
end $$;
revoke all on function weft.purpose_cut(jsonb,jsonb,uuid[],boolean,boolean,text[],uuid[]) from public;

-- Erase a stored file that belongs to the purpose: for real, with its links,
-- and its bytes are dropped without a restore window.
create function weft.purpose_drop_file(p_file uuid, tree uuid[]) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); hash bytea;
begin
  if exists(select from weft.files where company_id=tenant and id=p_file and contact_id=any(tree)) then
    update weft.conversation_messages set attachment_file_id=null
      where company_id=tenant and attachment_file_id=p_file;
    delete from weft.file_capabilities where company_id=tenant and file_id=p_file;
    delete from weft.files where company_id=tenant and id=p_file returning sha256 into hash;
    if hash is not null and not exists(select from weft.files where sha256=hash) then
      insert into weft.file_byte_drops(company_id,sha256) values(tenant,hash) on conflict do nothing;
    end if;
  elsif exists(select from weft.private_assets a join weft.record_subjects s
      on s.company_id=a.company_id and s.kind='asset' and s.record_id=a.id
      where a.company_id=tenant and a.id=p_file and s.subject_id=any(tree))
    and not exists(select from weft.record_subjects where company_id=tenant and kind='asset'
      and record_id=p_file and not subject_id=any(tree)) then
    delete from weft.conversation_attachments where company_id=tenant and id=p_file;
    delete from weft.private_assets where company_id=tenant and id=p_file;
    delete from weft.record_subjects where company_id=tenant and kind='asset' and record_id=p_file;
  end if;
end $$;
revoke all on function weft.purpose_drop_file(uuid,uuid[]) from public;

create function weft.purpose_hold(p_item uuid, record uuid, holds jsonb) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); h jsonb; n integer;
begin
  select coalesce(max(position),0) into n from weft.purpose_holds where company_id=tenant and item_id=p_item;
  for h in select value from jsonb_array_elements(coalesce(holds,'[]')) loop
    n := n+1;
    insert into weft.purpose_holds(company_id,item_id,record_id,position,path,value)
      values(tenant,p_item,record,n,array(select jsonb_array_elements_text(h->'path')),
        case when h ? 'decision' then jsonb_build_object('value',h->'value','decision',h->'decision') else h->'value' end);
  end loop;
end $$;
revoke all on function weft.purpose_hold(uuid,uuid,jsonb) from public;

create function weft.purpose_item_done(p_item uuid, p_outcome text, p_reason text) returns void
language sql set search_path='' as $$
  update weft.purpose_erasure_items set outcome=p_outcome, reason=p_reason, updated_at=clock_timestamp()
    where company_id=weft.require_company() and id=p_item
$$;
revoke all on function weft.purpose_item_done(uuid,text,text) from public;

-- Apply one cut to a plugin record of either table.
create function weft.purpose_apply_value(p_item uuid, kind text, record uuid, original jsonb, cut jsonb, tree uuid[])
returns void language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); f text; whole text := cut->>'whole';
begin
  if whole='erase' then
    if kind='record' then delete from weft.plugin_data where company_id=tenant and id=record;
    else delete from weft.plugin_company_records where company_id=tenant and id=record; end if;
    perform weft.purpose_item_done(p_item,'erased',null);
  elsif whole='other' then
    delete from weft.purpose_erasure_items where company_id=tenant and id=p_item;
  elsif whole='hold' then
    perform weft.purpose_hold(p_item, record, jsonb_build_array(jsonb_build_object('path','[]'::jsonb,'value',original)));
    if kind='record' then
      update weft.plugin_data set value='{}'::jsonb, version=version+1 where company_id=tenant and id=record;
    else
      update weft.plugin_company_records set value='{}'::jsonb, version=version+1 where company_id=tenant and id=record;
    end if;
    perform weft.purpose_item_done(p_item,'review',cut->>'review');
  elsif (cut->>'changed')::boolean then
    for f in select jsonb_array_elements_text(cut->'files') loop perform weft.purpose_drop_file(f::uuid, tree); end loop;
    perform weft.purpose_hold(p_item, record, cut->'holds');
    if kind='record' then
      update weft.plugin_data set value=cut->'value', version=version+1 where company_id=tenant and id=record;
    else
      update weft.plugin_company_records set value=cut->'value', version=version+1 where company_id=tenant and id=record;
    end if;
    perform weft.purpose_item_done(p_item, case when cut->>'review' is null then 'erased' else 'review' end, cut->>'review');
  else
    delete from weft.purpose_erasure_items where company_id=tenant and id=p_item;
  end if;
end $$;
revoke all on function weft.purpose_apply_value(uuid,text,uuid,jsonb,jsonb,uuid[]) from public;

-- One stored item. Raises on an unexpected value; the caller isolates it.
create function weft.purpose_item_apply(p_item uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); item weft.purpose_erasure_items%rowtype;
  e weft.purpose_erasures%rowtype; snap jsonb; tree uuid[]; cut jsonb; people uuid[];
  shared boolean; d weft.plugin_data%rowtype; c weft.plugin_company_records%rowtype; s weft.plugin_sheets%rowtype;
  protected text[]; decisions jsonb; removed jsonb; p text; held jsonb; assets uuid[]; m weft.conversation_messages%rowtype;
  undeclared boolean; mine text[]; owned text[]; loose text[]; rest jsonb; plain jsonb;
begin
  -- Reentrant: callers already hold the team lock; taking it here keeps the order.
  perform weft.lock_team(tenant);
  select * into item from weft.purpose_erasure_items where company_id=tenant and id=p_item for update;
  select * into e from weft.purpose_erasures where company_id=tenant and id=item.erasure_id;
  select body into snap from weft.purpose_declarations where company_id=tenant and id=e.declaration_id;
  tree := weft.purpose_tree(e.subject_id);
  if item.kind='record' then
    select * into d from weft.plugin_data where company_id=tenant and id=item.record_id for update;
    if not found then perform weft.purpose_item_done(p_item,'erased',null); return; end if;
    if weft.purpose_held_elsewhere(d.id, p_item) then
      perform weft.purpose_item_done(p_item,'review','shared'); return;
    end if;
    people := array(select distinct x from unnest(weft.purpose_subjects(d.id)||array_remove(array[d.contact_id],null)) x);
    -- A record of nobody belongs to nobody: none of its parts is the person's
    -- without an owner that says so.
    shared := coalesce(cardinality(people),0)=0 or exists(select from unnest(people) x where not x=any(tree));
    cut := weft.purpose_cut(d.value, weft.purpose_entry(snap,d.resource), tree, shared, false, null,
      weft.purpose_known(people, tree));
    perform weft.purpose_apply_value(p_item, 'record', d.id, d.value, cut, tree);
  elsif item.kind='company' then
    select * into c from weft.plugin_company_records where company_id=tenant and id=item.record_id for update;
    if not found then perform weft.purpose_item_done(p_item,'erased',null); return; end if;
    if c.resource=snap#>>'{evidence,state}' then
      -- The state record is the record of the withdrawal: it stays, revoked,
      -- with only the purpose, the state, its time and the opaque proof
      -- reference. Any other field and the label go.
      update weft.plugin_company_records set label='—', version=version+1,
        value=(select coalesce(jsonb_object_agg(k, c.value->k), '{}'::jsonb)
          from jsonb_array_elements_text(jsonb_build_array(snap#>'{evidence,fields,purpose}',
            snap#>'{evidence,fields,proofRef}', snap#>'{evidence,fields,revoked}',
            snap#>'{evidence,fields,revokedAt}')) k
          where c.value ? k)
        where company_id=tenant and id=c.id;
      perform weft.purpose_item_done(p_item,'kept','withdrawal');
      return;
    end if;
    if weft.purpose_held_elsewhere(c.id, p_item) then
      perform weft.purpose_item_done(p_item,'review','shared'); return;
    end if;
    people := weft.purpose_subjects(c.id);
    shared := coalesce(cardinality(people),0)=0 or exists(select from unnest(people) x where not x=any(tree));
    cut := weft.purpose_cut(c.value, weft.purpose_entry(snap,c.resource), tree, shared, false, null,
      weft.purpose_known(people, tree));
    perform weft.purpose_apply_value(p_item, 'company', c.id, c.value, cut, tree);
  elsif item.kind='sheet' then
    select * into s from weft.plugin_sheets where company_id=tenant and id=item.record_id for update;
    if not found then perform weft.purpose_item_done(p_item,'erased',null); return; end if;
    if weft.purpose_held_elsewhere(s.id, p_item) then
      perform weft.purpose_item_done(p_item,'review','shared'); return;
    end if;
    protected := array(select b->>'name' from jsonb_array_elements(coalesce(s.payload#>'{template,blocks}','[]')) b
      where b->'protected'='true'::jsonb and b ? 'name' and coalesce(s.payload->'values','{}') ? (b->>'name'));
    plain := weft.purpose_entry(snap,s.resource);
    if exists(select from weft.sheet_value_whose(s.id, tree, e.purpose) w where w.whose<>'legacy') then
      -- From 0121 on the owner rows alone say whose each value is
      -- (weft.sheet_value_whose): the person's values of this purpose go,
      -- another person's stay, a value nobody can tell apart is held for the
      -- owner. The declaration only says which value is a stored file.
      mine := array(select w.field from weft.sheet_value_whose(s.id, tree, e.purpose) w where w.whose='mine');
      loose := array(select w.field from weft.sheet_value_whose(s.id, tree, e.purpose) w where w.whose='unknown');
      plain := case when plain is null then null else (plain-'owner'-'person')||jsonb_build_object('parts',
        (select coalesce(jsonb_agg(x-'owner'-'person'),'[]') from jsonb_array_elements(coalesce(plain->'parts','[]')) x)) end;
      cut := weft.purpose_cut(coalesce(s.payload->'values','{}'), plain, tree, false, true, mine);
      cut := jsonb_build_object('value', (cut->'value')-loose,
        'holds', (select coalesce(jsonb_agg(jsonb_build_object('path', jsonb_build_array(f),
          'value', s.payload->'values'->f) order by f), '[]') from unnest(loose) f),
        'files', cut->'files', 'review', case when cardinality(loose)>0 then 'shared' end,
        'changed', (cut->>'changed')::boolean or cardinality(loose)>0, 'erased', cut->'erased');
    else
      -- A sheet saved before 0121: its declaration decides, as for a record.
      people := array(select distinct x from unnest(weft.purpose_subjects(s.id)||array_remove(array[s.subject_id],null)) x);
      shared := exists(select from unnest(people) x where not x=any(tree));
      -- A sheet of an undeclared type outside the purpose's flows: nothing says
      -- its protected values are this purpose's, so they wait for the owner.
      undeclared := plain is null and s.target->>'purpose' is distinct from e.purpose;
      cut := weft.purpose_cut(coalesce(s.payload->'values','{}'), plain, tree, shared or undeclared, true, protected,
        weft.purpose_known(people, tree));
      if undeclared and cut->>'review' is not null then cut := jsonb_set(cut, '{review}', '"undeclared"'); end if;
    end if;
    if not (cut->>'changed')::boolean then
      perform weft.purpose_sheet_close(s.id, tree, e.purpose);
      delete from weft.purpose_erasure_items where company_id=tenant and id=p_item;
      return;
    end if;
    for p in select jsonb_array_elements_text(cut->'files') loop perform weft.purpose_drop_file(p::uuid, tree); end loop;
    decisions := coalesce(s.payload->'decisions','{}');
    removed := coalesce(s.payload->'removed','[]');
    for p in select jsonb_array_elements(cut->'erased')->>0 loop
      decisions := decisions - p;
      if not removed ? p then removed := removed || to_jsonb(p); end if;
    end loop;
    held := (select coalesce(jsonb_agg(h || jsonb_build_object('decision', decisions->(h#>>'{path,0}'))), '[]')
      from jsonb_array_elements(cut->'holds') h);
    perform weft.purpose_hold(p_item, s.id, held);
    for p in select jsonb_array_elements(cut->'holds')#>>'{path,0}' loop decisions := decisions - p; end loop;
    update weft.plugin_sheets set fingerprint='',
      payload=payload||jsonb_build_object('removed',removed,'values',cut->'value','decisions',decisions,
        'output','{"summary":[],"rows":[]}'::jsonb)
      where company_id=tenant and id=s.id;
    perform weft.purpose_sheet_close(s.id, tree, e.purpose);
    perform weft.purpose_item_done(p_item, case when cut->>'review' is null then 'erased' else 'review' end, cut->>'review');
  elsif item.kind='original' then
    if exists(select from weft.record_subjects where company_id=tenant and kind='asset'
        and record_id=item.record_id and not subject_id=any(tree)) then
      update weft.private_assets set link_hash=null, expires_at=null, revoked_at=coalesce(revoked_at, clock_timestamp())
        where company_id=tenant and id=item.record_id;
      perform weft.purpose_item_done(p_item,'review','signers');
    else
      delete from weft.conversation_attachments where company_id=tenant and id=item.record_id;
      delete from weft.private_assets where company_id=tenant and id=item.record_id;
      delete from weft.record_subjects where company_id=tenant and kind='asset' and record_id=item.record_id;
      perform weft.purpose_item_done(p_item,'erased',null);
    end if;
  elsif item.kind='message' then
    select * into m from weft.conversation_messages where company_id=tenant and id=item.record_id for update;
    if not found then perform weft.purpose_item_done(p_item,'erased',null); return; end if;
    assets := array(select x.id from weft.conversation_attachments x where x.company_id=tenant and x.message_id=m.id);
    if exists(select from weft.record_subjects rs where rs.company_id=tenant
        and ((rs.kind='conversation_message' and rs.record_id=m.id) or (rs.kind='asset' and rs.record_id=any(assets)))
        and not rs.subject_id=any(tree)) then
      perform weft.purpose_hold(p_item, m.id, jsonb_build_array(jsonb_build_object('path','["body"]'::jsonb,'value',to_jsonb(m.body))));
      update weft.conversation_messages set body='—' where company_id=tenant and id=m.id;
      perform weft.purpose_item_done(p_item,'review','shared');
      return;
    end if;
    delete from weft.conversation_attachments where company_id=tenant and id=any(assets);
    delete from weft.private_assets where company_id=tenant and id=any(assets);
    delete from weft.record_subjects where company_id=tenant and kind='asset' and record_id=any(assets);
    update weft.conversation_messages set body='—', external_id=null, attachment_file_id=null,
      mail_parent=null, mail_attachment=null, wa_media=null, wa_template=null, wa_parent=null,
      wa_filename=null, wa_mime=null, web_appointment=null, web_failure=null,
      delivery_status=case when direction='outbound' and delivery_status in ('queued','uncertain') then 'failed'
        else delivery_status end
      where company_id=tenant and id=m.id;
    perform weft.purpose_item_done(p_item,'erased',null);
  elsif item.kind='event' then
    -- An event still to be delivered keeps only a tombstone, as a revoke does.
    update weft.wa_events set media_bytes=null, media_lease=null,
      payload=(payload-array['name','mime','media','body'])||jsonb_build_object('body','—','removed',true)
      where company_id=tenant and id=item.record_id and payload is not null;
    perform weft.purpose_item_done(p_item,'erased',null);
  elsif item.kind='automation' then
    if weft.purpose_entry(snap,item.resource) is null then
      -- An automation of a type the declaration does not name: it stops
      -- running and waits for the owner.
      if exists(select from weft.automation_rules where company_id=tenant and id=item.record_id and not paused) then
        perform weft.purpose_hold(p_item, item.record_id, '[{"path":[],"value":{"paused":false}}]');
        update weft.automation_rules set paused=true where company_id=tenant and id=item.record_id;
      end if;
      perform weft.purpose_item_done(p_item,'review','undeclared');
      return;
    end if;
    delete from weft.automation_rules where company_id=tenant and id=item.record_id;
    perform weft.purpose_item_done(p_item,'erased',null);
  end if;
end $$;
revoke all on function weft.purpose_item_apply(uuid) from public;

-- One savepoint per item. A failure holds the whole item for review and never
-- stops the sweep.
create function weft.purpose_item_run(p_item uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); code text; item weft.purpose_erasure_items%rowtype; v jsonb;
begin
  begin
    perform weft.purpose_item_apply(p_item);
    -- An item the engine could not settle never stays pending: the sweep
    -- would run it again and again.
    update weft.purpose_erasure_items set outcome='review', reason='failed', updated_at=clock_timestamp()
      where company_id=tenant and id=p_item and outcome='pending';
  exception when others then
    get stacked diagnostics code = returned_sqlstate;
    select * into item from weft.purpose_erasure_items where company_id=tenant and id=p_item;
    begin
      if item.kind in ('record','company') and not weft.purpose_on_hold(item.record_id) then
        if item.kind='record' then
          select value into v from weft.plugin_data where company_id=tenant and id=item.record_id;
        else
          select value into v from weft.plugin_company_records where company_id=tenant and id=item.record_id;
        end if;
        if v is not null then
          perform weft.purpose_hold(p_item, item.record_id, jsonb_build_array(jsonb_build_object('path','[]'::jsonb,'value',v)));
          if item.kind='record' then
            update weft.plugin_data set value='{}'::jsonb, version=version+1 where company_id=tenant and id=item.record_id;
          else
            update weft.plugin_company_records set value='{}'::jsonb, version=version+1 where company_id=tenant and id=item.record_id;
          end if;
        end if;
      end if;
    exception when others then null;
    end;
    update weft.purpose_erasure_items set outcome='review',
      reason=case when code='WPV01' then 'value' else 'failed' end, updated_at=clock_timestamp()
      where company_id=tenant and id=p_item;
  end;
end $$;
revoke all on function weft.purpose_item_run(uuid) from public;

-- Find every item of the person through every link and the merge tree.
create function weft.purpose_collect(p_erasure uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); e weft.purpose_erasures%rowtype; snap jsonb; tree uuid[];
  state_res text; proof_res text; purpose_field text; ref_field text;
begin
  select * into e from weft.purpose_erasures where company_id=tenant and id=p_erasure;
  select body into snap from weft.purpose_declarations where company_id=tenant and id=e.declaration_id;
  tree := weft.purpose_tree(e.subject_id);
  state_res := snap#>>'{evidence,state}'; proof_res := snap#>>'{evidence,proof}';
  purpose_field := snap#>>'{evidence,fields,purpose}'; ref_field := snap#>>'{evidence,fields,proofRef}';
  -- A new run looks again at every item: kept and review items stay as decided.
  update weft.purpose_erasure_items set outcome='pending', updated_at=clock_timestamp()
    where company_id=tenant and erasure_id=p_erasure and outcome='erased';
  insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,resource,record_key,outcome)
    select tenant,p_erasure,'record',d.id,d.resource,d.record_key,'pending' from weft.plugin_data d
      where d.company_id=tenant and d.plugin=e.plugin
        and (d.contact_id=any(tree) or exists(select from weft.record_subjects s where s.company_id=tenant
          and s.kind='plugin' and s.record_id=d.id and s.subject_id=any(tree) and s.ended_at is null)
          -- A record of nobody that names the person in its value.
          or (d.contact_id is null and not exists(select from weft.record_subjects s where s.company_id=tenant
            and s.kind='plugin' and s.record_id=d.id and s.ended_at is null)
            and exists(select from unnest(tree) t where strpos(d.value::text, t::text)>0)))
        and coalesce(weft.purpose_entry(snap,d.resource)->>'erase','undeclared')<>'none'
    on conflict do nothing;
  insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,resource,record_key,outcome)
    select tenant,p_erasure,'company',d.id,d.resource,d.record_key,'pending' from weft.plugin_company_records d
      where d.company_id=tenant and d.plugin=e.plugin and not d.company_scoped
        and (exists(select from weft.record_subjects s where s.company_id=tenant
          and s.kind='plugin' and s.record_id=d.id and s.subject_id=any(tree) and s.ended_at is null)
          or (not exists(select from weft.record_subjects s where s.company_id=tenant
            and s.kind='plugin' and s.record_id=d.id and s.ended_at is null)
            and exists(select from unnest(tree) t where strpos(d.value::text, t::text)>0)))
        and coalesce(weft.purpose_entry(snap,d.resource)->>'erase','undeclared')<>'none'
        -- Consent evidence of another purpose is not this purpose's data.
        and (d.resource is distinct from state_res or d.value->>purpose_field=e.purpose)
        and (d.resource is distinct from proof_res or exists(select from weft.plugin_company_records st
          where st.company_id=tenant and st.plugin=e.plugin and st.resource=state_res
            and st.value->>ref_field=d.record_key and st.value->>purpose_field=e.purpose))
    on conflict do nothing;
  insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,resource,outcome)
    select tenant,p_erasure,'sheet',s.id,s.resource,'pending' from weft.plugin_sheets s
      where s.company_id=tenant and s.plugin=e.plugin
        and (((s.target->>'purpose'=e.purpose or (s.target->>'purpose' is null
            and coalesce(weft.purpose_entry(snap,s.resource)->>'erase','undeclared')<>'none'))
          and (s.subject_id=any(tree) or exists(select from weft.record_subjects rs where rs.company_id=tenant
            and rs.kind='plugin' and rs.record_id=s.id and rs.subject_id=any(tree) and rs.ended_at is null)))
          -- An owner row of this person and purpose is enough, whatever the
          -- sheet's own purpose or subject: a value copied into a sheet of
          -- another purpose or person is still this purpose's. A row the
          -- withdrawal already closed still leads here, to the values of that
          -- sheet nobody can tell apart.
          or exists(select from weft.plugin_sheet_owners o where o.company_id=tenant and o.sheet=s.id
            and o.subject_id=any(tree) and o.purpose=e.purpose))
    on conflict do nothing;
  -- Consent originals of the same plugin and purpose only.
  insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,outcome)
    select distinct tenant,p_erasure,'original',a.id,'pending' from weft.private_assets a
      join weft.record_subjects s on s.company_id=a.company_id and s.kind='asset' and s.record_id=a.id
      where a.company_id=tenant and a.purpose='consent' and s.subject_id=any(tree)
        and a.consent_purpose=e.purpose
        and (a.history_plugin=e.plugin or exists(select from jsonb_each(coalesce(a.bindings,'{}')) b
          join weft.plugin_company_records st on st.company_id=tenant and st.id::text=b.value->>'state'
          where st.plugin=e.plugin))
    on conflict do nothing;
  insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,outcome)
    select tenant,p_erasure,'message',m.id,'pending' from weft.conversation_messages m
      join weft.conversation_threads t on t.company_id=m.company_id and t.id=m.thread_id
      join weft.conversation_queues q on q.company_id=t.company_id and q.channel_id=t.channel_id
      where m.company_id=tenant and q.purpose=e.purpose and m.body is distinct from '—'
        and (t.contact_id=any(tree) or t.id=any(weft.web_covers(tree)))
    on conflict do nothing;
  -- Messages still to be delivered on a line of that purpose, from this person.
  insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,outcome)
    select tenant,p_erasure,'event',ev.id,'pending' from weft.wa_events ev
      join weft.wa_lines l on l.company_id=ev.company_id and l.account=ev.account and l.phone_id=ev.phone_id
      join weft.conversation_queues q on q.company_id=l.company_id and q.channel_id=l.channel_id
      where ev.company_id=tenant and q.purpose=e.purpose and ev.payload is not null
        and coalesce(ev.payload->>'removed','false')<>'true'
        and exists(select from weft.conversation_threads t where t.company_id=tenant and t.channel_id=l.channel_id
          and t.contact_id=any(tree)
          and t.wa_peer in ('u:'||coalesce(ev.payload->>'user',''), 'p:'||coalesce(ev.payload->>'phone','')))
    on conflict do nothing;
  -- Queued automation of that person, plugin and declared resource.
  insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,resource,outcome)
    select tenant,p_erasure,'automation',r.id,r.resource,'pending' from weft.automation_rules r
      where r.company_id=tenant and r.installation=e.plugin and r.contact_id=any(tree)
        and coalesce(weft.purpose_entry(snap,r.resource)->>'erase','undeclared')<>'none'
    on conflict do nothing;
end $$;
revoke all on function weft.purpose_collect(uuid) from public;

create function weft.purpose_json(t text) returns jsonb
language plpgsql immutable set search_path='' as $$
begin
  return t::jsonb;
exception when others then return null;
end $$;
revoke all on function weft.purpose_json(text) from public;

-- One history binding of a plugin record change, without the protected values.
-- An erased or held record loses its previous value and cannot be undone.
create function weft.purpose_redact_binding(b jsonb, entry jsonb, tree uuid[], cut_parts boolean,
  known uuid[] default null) returns jsonb
language plpgsql immutable set search_path='' as $$
declare cut jsonb;
begin
  if b is null or jsonb_typeof(b->'previous') is distinct from 'object' then return b; end if;
  if cut_parts and entry->>'erase'='parts' then
    begin
      cut := weft.purpose_cut(b#>'{previous,value}', entry, tree, true, false, null, known);
      return jsonb_set(b, '{previous,value}', coalesce(cut->'value','{}'::jsonb));
    exception when others then null;
    end;
  end if;
  return (b - 'previous') || jsonb_build_object('previous', null)
    || case when b ? 'op' then '{"op":"erased"}'::jsonb else '{}'::jsonb end;
end $$;
revoke all on function weft.purpose_redact_binding(jsonb,jsonb,uuid[],boolean,uuid[]) from public;

-- Previous values in history and undo, for the items of this erasure: record
-- changes from plugins and from the assistant, and the assistant's own undo.
create function weft.purpose_redact_history(p_erasure uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); e weft.purpose_erasures%rowtype; snap jsonb; tree uuid[];
  item weft.purpose_erasure_items%rowtype; fact record; texts text[]; changed boolean; b jsonb; i integer;
  entry jsonb; parts boolean; known uuid[];
begin
  select * into e from weft.purpose_erasures where company_id=tenant and id=p_erasure;
  select body into snap from weft.purpose_declarations where company_id=tenant and id=e.declaration_id;
  tree := weft.purpose_tree(e.subject_id);
  for item in select * from weft.purpose_erasure_items where company_id=tenant and erasure_id=p_erasure
      and kind in ('record','company') and outcome in ('erased','review') loop
    entry := weft.purpose_entry(snap, item.resource);
    known := weft.purpose_known(weft.purpose_subjects(item.record_id)
      || array(select d.contact_id from weft.plugin_data d where d.company_id=tenant and d.id=item.record_id
        and d.contact_id is not null), tree);
    -- A record cut by parts keeps its other parts in history; a whole one loses all.
    parts := entry->>'erase'='parts'
      and (exists(select from weft.plugin_data where company_id=tenant and id=item.record_id)
        or exists(select from weft.plugin_company_records where company_id=tenant and id=item.record_id))
      and not exists(select from weft.purpose_holds where company_id=tenant and item_id=item.id
        and cardinality(path)=0);
    for fact in select ac.id, ac.body from weft.audit_content ac join weft.audit_facts f
        on f.company_id=ac.company_id and f.id=ac.fact_id
      where ac.company_id=tenant and f.action_id like 'core.plugin.record.%'
        and ac.body->>'installation'=e.plugin::text and ac.body->>'resource'=item.resource
        and ac.body->>'record_key'=item.record_key and jsonb_typeof(ac.body->'previous')='object' loop
      update weft.audit_content set body=weft.purpose_redact_binding(fact.body, entry, tree, parts, known)
        where company_id=tenant and id=fact.id;
    end loop;
    for fact in select ac.id, ac.body from weft.audit_content ac join weft.audit_facts f
        on f.company_id=ac.company_id and f.id=ac.fact_id
      where ac.company_id=tenant and f.target_kind='contact' and f.target_id=any(tree)
        and f.action_id like 'core.plugin.record.%' and jsonb_typeof(ac.body->'previous')='array' loop
      changed := false;
      texts := array(select jsonb_array_elements_text(fact.body->'previous'));
      for i in 1..coalesce(cardinality(texts),0) loop
        b := weft.purpose_json(texts[i]);
        if b->>'id'=item.record_id::text then
          texts[i] := weft.purpose_redact_binding(b, entry, tree, parts, known)::text;
          changed := true;
        end if;
      end loop;
      if changed then
        update weft.audit_content set body=jsonb_set(body,'{previous}',to_jsonb(texts))
          where company_id=tenant and id=fact.id;
      end if;
    end loop;
    for fact in select t.id, t.previous from weft.team_effects t
      where t.company_id=tenant and t.target_kind='contact' and t.target_id=any(tree)
        and t.previous is not null and t.action_id like 'core.plugin.record.%' loop
      changed := false;
      texts := fact.previous;
      for i in 1..coalesce(cardinality(texts),0) loop
        b := weft.purpose_json(texts[i]);
        if b->>'id'=item.record_id::text then
          texts[i] := weft.purpose_redact_binding(b, entry, tree, parts, known)::text;
          changed := true;
        end if;
      end loop;
      if changed then
        update weft.team_effects set previous=texts where company_id=tenant and id=fact.id;
      end if;
    end loop;
  end loop;
end $$;
revoke all on function weft.purpose_redact_history(uuid) from public;

-- The engine checks its own result before an erasure says done: on the
-- plugin's sheets no active owner row of the person and purpose is left, and
-- no value of theirs can still be found through their owner rows. A sheet that
-- fails goes to review, unless the owner already decided it.
create function weft.purpose_residue(p_erasure uuid) returns boolean
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); e weft.purpose_erasures%rowtype; tree uuid[]; sheet record;
  left_over boolean := false;
begin
  select * into e from weft.purpose_erasures where company_id=tenant and id=p_erasure;
  -- A review that waits for the owner before anything runs erased nothing yet.
  if e.reason in ('withdrawer_unknown','merge_close') then return false; end if;
  tree := weft.purpose_tree(e.subject_id);
  for sheet in select distinct s.id, s.resource from weft.plugin_sheets s
      join weft.plugin_sheet_owners o on o.company_id=s.company_id and o.sheet=s.id
    where s.company_id=tenant and s.plugin=e.plugin and o.subject_id=any(tree) and o.purpose=e.purpose
      and (o.removed_at is null or exists(select from weft.sheet_value_whose(s.id, tree, e.purpose) w
        where w.field=any(o.fields) and w.whose in ('mine','unknown')))
      and not exists(select from weft.purpose_erasure_items i where i.company_id=tenant and i.erasure_id=p_erasure
        and i.kind='sheet' and i.record_id=s.id and i.outcome in ('review','kept'))
  loop
    insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,resource,outcome,reason)
      values(tenant,p_erasure,'sheet',sheet.id,sheet.resource,'review','residue')
      on conflict (company_id,erasure_id,kind,record_id) do update
        set outcome='review', reason='residue', updated_at=clock_timestamp();
    left_over := true;
  end loop;
  return left_over;
end $$;
revoke all on function weft.purpose_residue(uuid) from public;

-- When no item is pending: clear what derives from the purpose and settle.
create function weft.purpose_finish(p_erasure uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); e weft.purpose_erasures%rowtype; snap jsonb; tree uuid[];
  review boolean; complete boolean;
begin
  select * into e from weft.purpose_erasures where company_id=tenant and id=p_erasure;
  select body into snap from weft.purpose_declarations where company_id=tenant and id=e.declaration_id;
  tree := weft.purpose_tree(e.subject_id);
  perform weft.purpose_redact_history(p_erasure);
  update weft.consent_declarations set
    declared_yes_at=null, declared_yes_receipt=null, declared_yes_respondent=null,
    declared_yes_role=null, declared_yes_variant=null
    where company_id=tenant and subject=any(tree) and plugin=e.plugin
      and purpose=e.purpose and declared_yes_at is not null;
  delete from weft.consent_receipts r
    using weft.plugin_company_records s
    where r.company_id=tenant and r.subject=any(tree)
      and s.company_id=tenant and s.id=r.state and s.plugin=e.plugin
      and s.value->>(snap#>>'{evidence,fields,purpose}')=e.purpose;
  update weft.record_ai_turns t set content='{}'::jsonb
    from weft.record_ai_events ev
    where t.company_id=tenant and ev.company_id=tenant and ev.id=t.id and ev.contact=any(tree)
      and t.content<>'{}'::jsonb;
  perform weft.purpose_residue(p_erasure);
  review := exists(select from weft.purpose_erasure_items where company_id=tenant and erasure_id=p_erasure
    and outcome='review');
  complete := weft.purpose_snapshot_complete(snap);
  update weft.purpose_erasures set
    status=case when review or not complete then 'review' else 'done' end,
    reason=case when complete then null when snap->'declared'='true'::jsonb then 'declaration_incomplete'
      else 'declaration_missing' end,
    files_reminder=exists(select from weft.files f where f.company_id=tenant and f.contact_id=any(tree)
      and f.removed_at is null),
    updated_at=clock_timestamp()
    where company_id=tenant and id=p_erasure;
end $$;
revoke all on function weft.purpose_finish(uuid) from public;

-- A small batch per call, so that the company lock stays short.
create function weft.purpose_sweep(budget integer) returns integer
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); job uuid; item uuid; n integer:=0; started boolean;
begin
  perform weft.lock_team(tenant);
  started := weft.purpose_engine_begin();
  for job in select id from weft.purpose_erasures
    where company_id=tenant and status in ('queued','running') order by created_at, id loop
    exit when n>=budget;
    if (select status from weft.purpose_erasures where company_id=tenant and id=job)='queued' then
      update weft.purpose_erasures set status='running', updated_at=clock_timestamp()
        where company_id=tenant and id=job;
      perform weft.purpose_collect(job);
    end if;
    for item in select id from weft.purpose_erasure_items
      where company_id=tenant and erasure_id=job and outcome='pending' order by kind, id limit budget-n loop
      perform weft.purpose_item_run(item);
      n := n+1;
    end loop;
    if not exists(select from weft.purpose_erasure_items where company_id=tenant and erasure_id=job and outcome='pending') then
      perform weft.purpose_finish(job);
      n := n+1;
    end if;
  end loop;
  perform weft.purpose_engine_end(started);
  return n;
end $$;
revoke all on function weft.purpose_sweep(integer) from public;

create function weft.sweep_purpose_erasures() returns integer
language plpgsql security definer set search_path='' as $$
begin
  return weft.purpose_sweep(100);
end $$;
revoke all on function weft.sweep_purpose_erasures() from public;
grant execute on function weft.sweep_purpose_erasures() to weft_jobs;

-- Offline restore: finish every queued erasure. False when an item of the
-- given erasures could not be erased.
create function weft.finish_purpose_erasures(ids uuid[]) returns boolean
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company();
begin
  while exists(select from weft.purpose_erasures where company_id=tenant and status in ('queued','running')) loop
    perform weft.purpose_sweep(1000);
  end loop;
  return not exists(select from weft.purpose_erasure_items i
    where i.company_id=tenant and i.erasure_id=any(ids) and i.outcome='review' and i.reason in ('failed','value','residue'));
end $$;
revoke all on function weft.finish_purpose_erasures(uuid[]) from public;

-- Restore puts back a snapshot from the replica. Its id is its content hash.
create function weft.purpose_declaration_restore(body jsonb) returns uuid
language plpgsql set search_path='' as $$
declare item uuid := weft.purpose_declaration_id(body);
begin
  insert into weft.purpose_declarations(company_id,id,body) values(weft.require_company(),item,body)
    on conflict do nothing;
  return item;
end $$;
revoke all on function weft.purpose_declaration_restore(jsonb) from public;

-- Replay: operation 6 is a marker; operation 8 names who withdrew; operation 7
-- erases again with the snapshot recorded when the erasure was carried out,
-- for the people named right before it, or else the state's only person.
alter function weft.replay_right(uuid,bigint,integer,uuid) rename to replay_right_before_purpose;
create function weft.replay_right(event uuid, seq bigint, op integer, item uuid) returns boolean
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); prior weft.person_rights%rowtype; snap jsonb;
  installation uuid; p_purpose text; person uuid; decl weft.consent_declarations%rowtype;
  ids uuid[] := '{}'; named uuid[] := '{}'; people uuid[]; at bigint := seq; head integer;
begin
  if op not in (6,7,8) then
    return weft.replay_right_before_purpose(event, seq, op, item);
  end if;
  perform weft.lock_team(tenant);
  insert into weft.person_rights(company_id,id,ordinal,operation,subject_id) values(tenant,event,seq,op,item);
  if op=6 then return true; end if;
  if op=8 then
    -- Right after a withdrawal of a state with several people: who withdrew.
    loop
      select * into prior from weft.person_rights where company_id=tenant and ordinal<at
        order by ordinal desc limit 1;
      exit when not found or prior.operation<>8;
      at := prior.ordinal;
    end loop;
    if found and prior.operation=4 and cardinality(weft.purpose_state_people(prior.subject_id))>1 then
      insert into weft.consent_withdrawers(company_id,state_id,subject_id)
        values(tenant,prior.subject_id,item) on conflict do nothing;
      -- Operation 4 erased nothing of a state with several people: now the
      -- withdrawer is known, and only that person's values go.
      perform weft.withdraw_evidence(prior.subject_id, true);
    end if;
    return true;
  end if;
  select body into snap from weft.purpose_declarations where company_id=tenant and id=item;
  if not found then
    raise exception 'purpose erasure declaration unavailable' using errcode='WPD01';
  end if;
  installation := (snap->>'plugin')::uuid;
  p_purpose := snap->>'purpose';
  -- The people named right before this snapshot, then what they follow.
  loop
    select * into prior from weft.person_rights where company_id=tenant and ordinal<at
      order by ordinal desc limit 1;
    exit when not found or prior.operation<>8;
    named := named || prior.subject_id;
    at := prior.ordinal;
  end loop;
  head := case when found then prior.operation end;
  if cardinality(named)>0 then
    foreach person in array named loop
      perform weft.enqueue_purpose_erasure(person, installation, p_purpose,
        case when head=4 then 'withdrawal' else 'owner' end, case when head=4 then prior.id end, item);
      ids := ids || person;
    end loop;
  elsif head=4 then
    people := weft.purpose_state_people(prior.subject_id);
    if cardinality(people)=1 then
      perform weft.enqueue_purpose_erasure(people[1], installation, p_purpose, 'withdrawal', prior.id, item);
      ids := people;
    else
      foreach person in array coalesce(people,'{}') loop
        perform weft.open_withdrawer_review(person, installation, p_purpose, prior.id, item);
      end loop;
    end if;
  elsif head=6 then
    select * into decl from weft.consent_declarations where company_id=tenant and id=prior.subject_id;
    if found then
      perform weft.enqueue_purpose_erasure(decl.subject, installation, p_purpose, 'declared_no', prior.id, item);
      ids := ids || decl.subject;
    end if;
  end if;
  return weft.finish_purpose_erasures(array(select id from weft.purpose_erasures
    where company_id=tenant and plugin=installation and purpose=p_purpose and subject_id=any(ids)));
end $$;
revoke all on function weft.replay_right(uuid,bigint,integer,uuid) from public;

-- A merge that closes a health declaration of the absorbed contact asks the
-- owner: erase now, or keep with a written reason.
create function weft.open_merge_close_review(person uuid, installation uuid, p_purpose text)
returns void language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); name text; snap uuid;
begin
  perform weft.lock_team(tenant);
  select plugin_id into name from weft.plugins where company_id=tenant and id=installation;
  snap := weft.purpose_snapshot(installation, p_purpose);
  insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status,reason,declaration_id)
    values(tenant,person,installation,coalesce(name,'removed'),p_purpose,'merge_close','review','merge_close',snap)
  on conflict (company_id,subject_id,plugin,purpose) do update
    set status=case when weft.purpose_erasures.status in ('queued','running') then weft.purpose_erasures.status
          else 'review' end,
        source=case when weft.purpose_erasures.status in ('queued','running') then weft.purpose_erasures.source
          else 'merge_close' end,
        reason=case when weft.purpose_erasures.status in ('queued','running') then weft.purpose_erasures.reason
          else 'merge_close' end,
        note=case when weft.purpose_erasures.status in ('queued','running') then weft.purpose_erasures.note end,
        declaration_id=case when weft.purpose_erasures.status in ('queued','running')
          then weft.purpose_erasures.declaration_id else excluded.declaration_id end,
        plugin_name=coalesce(name, weft.purpose_erasures.plugin_name), updated_at=clock_timestamp();
end $$;
revoke all on function weft.open_merge_close_review(uuid,uuid,text) from public;

create function weft.capture_merge_close() returns trigger
language plpgsql set search_path='' as $$
declare health boolean;
begin
  if new.ended_by is distinct from 'merged' or old.ended_by is not distinct from 'merged' then
    return new;
  end if;
  select coalesce(manifest#>'{data,consentEvidence,healthPurposes}' ? new.purpose, false)
    into health from weft.plugins where company_id=new.company_id and id=new.plugin;
  if health then
    perform weft.open_merge_close_review(new.subject, new.plugin, new.purpose);
  end if;
  return new;
end $$;
revoke all on function weft.capture_merge_close() from public;
create trigger capture_merge_close after update of ended_by on weft.consent_declarations
  for each row execute function weft.capture_merge_close();

-- The owner of the company with a proven session, on a person in their scope.
-- An absorbed person is seen through the contact that absorbed it.
create function weft.purpose_owner_scope(viewer uuid, p_subject uuid) returns boolean
language plpgsql stable set search_path='' as $$
declare c weft.contacts%rowtype; depth integer := 0;
begin
  select * into c from weft.contacts where company_id=weft.require_company() and id=p_subject;
  if not found then return false; end if;
  while c.merged_into is not null and depth < 64 loop
    select * into c from weft.contacts where company_id=weft.require_company() and id=c.merged_into;
    depth := depth+1;
  end loop;
  return c.assignee=viewer and c.site_id=any(weft.person_sites(viewer));
end $$;
revoke all on function weft.purpose_owner_scope(uuid,uuid) from public;

-- Accepting a weaker erasure declaration at a plugin update is an owner act.
create function weft.require_erasure_owner() returns boolean
language plpgsql stable security definer set search_path='' as $$
begin
  perform weft.import_require_owner();
  return true;
exception when insufficient_privilege then return false;
end $$;
revoke all on function weft.require_erasure_owner() from public;
grant execute on function weft.require_erasure_owner() to weft_business;

-- Put held parts back into the record, in their order.
create function weft.purpose_release(p_item uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); item weft.purpose_erasure_items%rowtype; h weft.purpose_holds%rowtype;
  v jsonb; decisions jsonb;
begin
  perform weft.lock_team(tenant);
  select * into item from weft.purpose_erasure_items where company_id=tenant and id=p_item;
  if item.kind in ('record','company') then
    if item.kind='record' then
      select value into v from weft.plugin_data where company_id=tenant and id=item.record_id for update;
    else
      select value into v from weft.plugin_company_records where company_id=tenant and id=item.record_id for update;
    end if;
    if v is not null then
      for h in select * from weft.purpose_holds where company_id=tenant and item_id=p_item order by position loop
        if cardinality(h.path)=0 then v := h.value;
        elsif h.path[cardinality(h.path)] ~ '^[0-9]+$' then v := jsonb_insert(v, h.path, h.value);
        else v := jsonb_set(v, h.path, h.value, true); end if;
      end loop;
      if item.kind='record' then
        update weft.plugin_data set value=v, version=version+1 where company_id=tenant and id=item.record_id;
      else
        update weft.plugin_company_records set value=v, version=version+1 where company_id=tenant and id=item.record_id;
      end if;
    end if;
  elsif item.kind='sheet' then
    select payload->'values', payload->'decisions' into v, decisions
      from weft.plugin_sheets where company_id=tenant and id=item.record_id for update;
    if found then
      for h in select * from weft.purpose_holds where company_id=tenant and item_id=p_item order by position loop
        v := jsonb_set(coalesce(v,'{}'), h.path, coalesce(h.value->'value',h.value), true);
        if jsonb_typeof(h.value->'decision') is not null and h.value->'decision'<>'null'::jsonb then
          decisions := jsonb_set(coalesce(decisions,'{}'), h.path, h.value->'decision', true);
        end if;
      end loop;
      update weft.plugin_sheets set payload=payload||jsonb_build_object('values',v,'decisions',coalesce(decisions,'{}'))
        where company_id=tenant and id=item.record_id;
    end if;
  elsif item.kind='message' then
    update weft.conversation_messages m set body=h.value#>>'{}'
      from weft.purpose_holds h where h.company_id=tenant and h.item_id=p_item
        and m.company_id=tenant and m.id=item.record_id;
  elsif item.kind='automation' then
    update weft.automation_rules set paused=false where company_id=tenant and id=item.record_id
      and exists(select from weft.purpose_holds x where x.company_id=tenant and x.item_id=p_item);
  end if;
  delete from weft.purpose_holds where company_id=tenant and item_id=p_item;
end $$;
revoke all on function weft.purpose_release(uuid) from public;

-- Erase a held item now: the held parts are already out of the record.
create function weft.purpose_purge(p_item uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); item weft.purpose_erasure_items%rowtype; whole boolean; removed jsonb; p text; e weft.purpose_erasures%rowtype;
begin
  select * into item from weft.purpose_erasure_items where company_id=tenant and id=p_item;
  whole := exists(select from weft.purpose_holds where company_id=tenant and item_id=p_item and cardinality(path)=0);
  if item.kind='record' and whole then
    delete from weft.plugin_data where company_id=tenant and id=item.record_id;
  elsif item.kind='company' and whole then
    delete from weft.plugin_company_records where company_id=tenant and id=item.record_id;
  elsif item.kind='sheet' then
    select coalesce(payload->'removed','[]') into removed from weft.plugin_sheets where company_id=tenant and id=item.record_id;
    for p in select path[1] from weft.purpose_holds where company_id=tenant and item_id=p_item loop
      if not removed ? p then removed := removed || to_jsonb(p); end if;
    end loop;
    update weft.plugin_sheets set payload=payload||jsonb_build_object('removed',removed)
      where company_id=tenant and id=item.record_id;
  elsif item.kind='original' then
    delete from weft.conversation_attachments where company_id=tenant and id=item.record_id;
    delete from weft.private_assets where company_id=tenant and id=item.record_id;
    delete from weft.record_subjects where company_id=tenant and kind='asset' and record_id=item.record_id;
  elsif item.kind='message' then
    update weft.conversation_messages set external_id=null, attachment_file_id=null
      where company_id=tenant and id=item.record_id;
  elsif item.kind='automation' then
    delete from weft.automation_rules where company_id=tenant and id=item.record_id;
  end if;
  delete from weft.purpose_holds where company_id=tenant and item_id=p_item;
  if item.kind='sheet' then
    select * into e from weft.purpose_erasures where company_id=tenant and id=item.erasure_id;
    perform weft.purpose_sheet_close(item.record_id, weft.purpose_tree(e.subject_id), e.purpose);
  end if;
end $$;
revoke all on function weft.purpose_purge(uuid) from public;

create function weft.purpose_settle(p_erasure uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); e weft.purpose_erasures%rowtype;
begin
  select * into e from weft.purpose_erasures where company_id=tenant and id=p_erasure;
  if e.status<>'review' then return; end if;
  perform weft.purpose_residue(p_erasure);
  if not exists(select from weft.purpose_erasure_items where company_id=tenant and erasure_id=p_erasure
      and outcome in ('review','pending'))
    and (e.reason is null or e.note is not null) then
    update weft.purpose_erasures set status='done', updated_at=clock_timestamp() where company_id=tenant and id=p_erasure;
  end if;
end $$;
revoke all on function weft.purpose_settle(uuid) from public;

-- The owner closes one item in review: erase it now, or keep it with a reason.
create function weft.decide_purpose_item(p_item uuid, p_decision text, p_note text) returns boolean
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid; item weft.purpose_erasure_items%rowtype;
  e weft.purpose_erasures%rowtype; started boolean; retry boolean;
begin
  viewer := weft.import_require_owner();
  perform weft.lock_team(tenant);
  if p_decision is null or p_decision not in ('erase','keep')
    or (p_decision='keep' and length(btrim(coalesce(p_note,''))) not between 1 and 500) then
    return false;
  end if;
  select i.* into item from weft.purpose_erasure_items i
    where i.company_id=tenant and i.id=p_item and i.outcome='review' for update;
  if not found then return false; end if;
  select * into e from weft.purpose_erasures where company_id=tenant and id=item.erasure_id for update;
  if e.status<>'review' or not weft.purpose_owner_scope(viewer, e.subject_id) then return false; end if;
  retry := p_decision='erase' and item.kind in ('record','company','sheet') and (item.reason='failed'
    or not exists(select from weft.purpose_holds where company_id=tenant and item_id=p_item));
  -- What another item holds is decided there first.
  if retry and weft.purpose_held_elsewhere(item.record_id, p_item) then return false; end if;
  started := weft.purpose_engine_begin();
  if retry then
    -- A failed item, or one that waited for another item's hold, is erased
    -- again from what the record holds now. It may come back for review.
    perform weft.purpose_release(p_item);
    update weft.purpose_erasure_items set outcome='pending', reason=null, updated_at=clock_timestamp()
      where company_id=tenant and id=p_item;
    perform weft.purpose_item_run(p_item);
    update weft.purpose_erasure_items set decided_by=viewer, decided_at=clock_timestamp()
      where company_id=tenant and id=p_item and outcome='erased';
  elsif p_decision='erase' then
    perform weft.purpose_purge(p_item);
    update weft.purpose_erasure_items set outcome='erased', decided_by=viewer, decided_at=clock_timestamp(),
      updated_at=clock_timestamp() where company_id=tenant and id=p_item;
  else
    perform weft.purpose_release(p_item);
    update weft.purpose_erasure_items set outcome='kept', note=btrim(p_note), decided_by=viewer,
      decided_at=clock_timestamp(), updated_at=clock_timestamp() where company_id=tenant and id=p_item;
  end if;
  perform weft.purpose_redact_history(e.id);
  perform weft.purpose_settle(e.id);
  perform weft.purpose_engine_end(started);
  return true;
end $$;
revoke all on function weft.decide_purpose_item(uuid,text,text) from public;
grant execute on function weft.decide_purpose_item(uuid,text,text) to weft_business;

-- The owner closes a review of the whole erasure: erase now (a merge close) or
-- keep with a reason (a merge close, or a declaration that is incomplete).
create function weft.decide_purpose_erasure(p_id uuid, p_decision text, p_note text) returns boolean
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid; e weft.purpose_erasures%rowtype; decl uuid; snap uuid;
  state uuid;
begin
  viewer := weft.import_require_owner();
  perform weft.lock_team(tenant);
  if p_decision is null or p_decision not in ('erase','keep')
    or (p_decision='keep' and length(btrim(coalesce(p_note,''))) not between 1 and 500) then
    return false;
  end if;
  select * into e from weft.purpose_erasures where company_id=tenant and id=p_id and status='review' for update;
  if not found or e.reason is null or e.note is not null
    or not weft.purpose_owner_scope(viewer, e.subject_id) then return false; end if;
  if p_decision='erase' and e.reason='withdrawer_unknown' then
    -- The owner says this person withdrew: journal who, then erase as a
    -- withdrawal would have, with the declaration installed now.
    select subject_id into state from weft.person_rights where company_id=tenant and id=e.journal_id and operation=4;
    if state is not null and cardinality(weft.purpose_state_people(state))>1 then
      insert into weft.consent_withdrawers(company_id,state_id,subject_id)
        values(tenant,state,e.subject_id) on conflict do nothing;
    end if;
    perform weft.rights_append(8, e.subject_id);
    snap := weft.purpose_snapshot(e.plugin, e.purpose);
    perform weft.enqueue_purpose_erasure(e.subject_id, e.plugin, e.purpose, 'owner',
      (select id from weft.person_rights where company_id=tenant and subject_id=e.subject_id and operation=8
        order by ordinal desc limit 1), snap);
    perform weft.rights_append(7, snap);
    update weft.purpose_erasures set decided_by=viewer where company_id=tenant and id=p_id;
    return true;
  end if;
  if p_decision='erase' then
    if e.reason<>'merge_close' then return false; end if;
    -- Journal it like a declared No, so that a restore erases it again.
    select d.id into decl from weft.consent_declarations d where d.company_id=tenant and d.subject=e.subject_id
      and d.plugin=e.plugin and d.purpose=e.purpose order by d.ended_at desc nulls last limit 1;
    if decl is null then return false; end if;
    perform weft.rights_append(6, decl);
    snap := weft.purpose_snapshot(e.plugin, e.purpose);
    perform weft.enqueue_purpose_erasure(e.subject_id, e.plugin, e.purpose, 'owner',
      (select id from weft.person_rights where company_id=tenant and subject_id=decl and operation=6
        order by ordinal desc limit 1), snap);
    perform weft.rights_append(7, snap);
    update weft.purpose_erasures set decided_by=viewer where company_id=tenant and id=p_id;
  else
    update weft.purpose_erasures set note=btrim(p_note), decided_by=viewer, updated_at=clock_timestamp()
      where company_id=tenant and id=p_id;
    perform weft.purpose_settle(p_id);
  end if;
  return true;
end $$;
revoke all on function weft.decide_purpose_erasure(uuid,text,text) from public;
grant execute on function weft.decide_purpose_erasure(uuid,text,text) to weft_business;

-- The owner's outcome: the person's name, never a protected value. Other
-- plugins that declare health purposes and hold data of that person are named:
-- each plugin erases its own data.
create function weft.open_purpose_erasures()
returns table(id uuid, subject_id uuid, subject_name text, plugin_name text, purpose text, status text,
  reason text, source text, note text, files_reminder boolean, other_plugins text[], items jsonb,
  withdrawal uuid)
language plpgsql stable security definer set search_path='' as $$
declare viewer uuid; tenant uuid:=weft.require_company();
begin
  viewer := weft.import_require_owner();
  return query select e.id, e.subject_id, c.name, e.plugin_name, e.purpose,
    case e.status when 'done' then 'done' when 'review' then 'review' else 'progress' end,
    e.reason, e.source, e.note, e.files_reminder,
    array(select distinct p.plugin_id from weft.plugins p
      where p.company_id=tenant and p.id<>e.plugin
        and jsonb_array_length(coalesce(p.manifest#>'{data,consentEvidence,healthPurposes}','[]'))>0
        and (exists(select from weft.plugin_data d where d.company_id=tenant and d.plugin=p.id
              and d.contact_id=any(weft.purpose_tree(e.subject_id)))
          or exists(select from weft.consent_declarations d where d.company_id=tenant and d.plugin=p.id
              and d.subject=any(weft.purpose_tree(e.subject_id)))
          or exists(select from weft.plugin_company_records d join weft.record_subjects s
              on s.company_id=d.company_id and s.kind='plugin' and s.record_id=d.id
              where d.company_id=tenant and d.plugin=p.id and s.subject_id=any(weft.purpose_tree(e.subject_id))))
      order by 1),
    coalesce((select jsonb_agg(jsonb_build_object('id',i.id,'kind',i.kind,'outcome',i.outcome,
        'reason',i.reason,'note',i.note) order by i.outcome desc, i.kind, i.id)
      from weft.purpose_erasure_items i where i.company_id=tenant and i.erasure_id=e.id
        and i.outcome in ('review','kept')), '[]'),
    case when e.status='review' and e.reason='withdrawer_unknown' and e.note is null then e.journal_id end
    from weft.purpose_erasures e
    join weft.contacts c on c.company_id=e.company_id and c.id=e.subject_id
    where e.company_id=tenant and weft.purpose_owner_scope(viewer, e.subject_id)
    order by e.updated_at desc, e.id;
end $$;
revoke all on function weft.open_purpose_erasures() from public;
grant execute on function weft.open_purpose_erasures() to weft_business;

do $export$
declare definition text; needle text; replacement text;
begin
  select pg_get_functiondef(p.oid) into strict definition from pg_proc p
    where p.pronamespace='weft'::regnamespace and p.proname='consent_export';
  needle := $old$'refusals',array(select jsonb_build_object('purpose',purpose,'at',decided_at,'version',version)
      from weft.consent_refusals where company_id=weft.require_company() and subject=any(people))$old$;
  replacement := $new$'refusals',array(select jsonb_build_object('purpose',purpose,'at',decided_at,'version',version,'hadProof',had_proof)
      from weft.consent_refusals where company_id=weft.require_company() and subject=any(people))$new$;
  if strpos(definition, needle)=0 then raise exception 'Missing refusal export in consent_export'; end if;
  execute replace(definition, needle, replacement);
end $export$;

-- A state record kept as the record of a withdrawal still answers revoked
-- after its proof is erased.
create function weft.purpose_withdrawn(state uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.purpose_erasure_items i where i.company_id=weft.current_company_id()
    and i.kind='company' and i.record_id=$1 and i.outcome='kept' and i.reason='withdrawal')
$$;
revoke all on function weft.purpose_withdrawn(uuid) from public;

-- A state bound to several people whose withdrawers are known: the others
-- never read it as their withdrawal.
create function weft.withdrawn_by_others(state uuid, person uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.consent_withdrawers w where w.company_id=weft.current_company_id()
      and w.state_id=$1)
    and not exists(select from weft.consent_withdrawers w where w.company_id=weft.current_company_id()
      and w.state_id=$1 and w.subject_id=$2)
$$;
revoke all on function weft.withdrawn_by_others(uuid,uuid) from public;

do $status$
declare definition text; needle text := 'then case when bool_or((r.subject=c and r.proof=d.id) or exists(';
  scope text := $old$where s.company_id=p.company_id and s.plugin=p.id and s.resource=e->>'state' and s.value->>(f->>'purpose')=k;$old$;
begin
  select pg_get_functiondef(p.oid) into strict definition from pg_proc p
    where p.pronamespace='weft'::regnamespace and p.proname='consent_status';
  if strpos(definition, needle)=0 then raise exception 'Missing revoked branch in consent_status'; end if;
  if strpos(definition, scope)=0 then raise exception 'Missing state scope in consent_status'; end if;
  definition := replace(definition, needle,
    'then case when bool_or(weft.purpose_withdrawn(s.id) or (r.subject=c and r.proof=d.id) or exists(');
  execute replace(definition, scope, replace(scope, 'k;', 'k
      and not weft.withdrawn_by_others(s.id,c);'));
end $status$;

-- Held parts may be another person's data: a full erasure waits for the owner.
-- A full erasure removes the person's purpose erasures and refusal proofs.
do $migration$
declare definition text;
begin
  select pg_get_functiondef(p.oid) into strict definition from pg_proc p
    where p.pronamespace='weft'::regnamespace and p.proname='rights_modules';
  if strpos(definition, '  ) holds order by module)')=0 then raise exception 'Missing rights modules end'; end if;
  execute replace(definition, '  ) holds order by module)',
    '    union all select ''purpose'' from weft.purpose_holds h
      join weft.purpose_erasure_items i on i.company_id=h.company_id and i.id=h.item_id
      join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
      where e.subject_id=$1
  ) holds order by module)');
  select pg_get_functiondef(p.oid) into strict definition from pg_proc p
    where p.pronamespace='weft'::regnamespace and p.proname='erase_subject';
  if strpos(definition, 'update weft.contacts set erased_at=clock_timestamp(),name=')=0 then
    raise exception 'Missing erase close';
  end if;
  -- The body names its parameter after the function: build the base under
  -- its new name, so that the engine wrapper below can take the old one.
  definition := replace(replace(definition, 'FUNCTION weft.erase_subject(', 'FUNCTION weft.erase_subject_before_purpose('),
    'erase_subject.', 'erase_subject_before_purpose.');
  execute replace(definition,
    'update weft.contacts set erased_at=clock_timestamp(),name=',
    'update weft.consent_refusals set had_proof=null where company_id=tenant and subject=p_subject;
  -- A withdrawal record the purpose erasure kept goes with the person, unless
  -- it still records the withdrawal of someone else.
  delete from weft.plugin_company_records c using weft.purpose_erasure_items i, weft.purpose_erasures e
    where c.company_id=tenant and i.company_id=tenant and e.company_id=tenant and i.erasure_id=e.id
      and e.subject_id=p_subject and i.kind=''company'' and i.outcome=''kept'' and i.reason=''withdrawal''
      and c.id=i.record_id and not exists(select from weft.record_subjects s
        where s.company_id=tenant and s.kind=''plugin'' and s.record_id=c.id);
  delete from weft.purpose_erasures where company_id=tenant and subject_id=p_subject;
  delete from weft.consent_withdrawers where company_id=tenant and subject_id=p_subject;
  update weft.contacts set erased_at=clock_timestamp(),name=');
end $migration$;

-- The withdrawal record a purpose erasure kept is the person's own consent
-- record, as a receipt's is: a full erasure removes it without a plugin handler.
create or replace function weft.own_consent_record(person uuid, item uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.consent_receipts r where r.company_id=weft.require_company()
    and r.subject=person and r.responder=person and item in (r.proof,r.state)
    and not weft.rights_shared(person,'plugin',r.proof) and not weft.rights_shared(person,'plugin',r.state))
  or exists(select from weft.purpose_erasure_items i join weft.purpose_erasures e
      on e.company_id=i.company_id and e.id=i.erasure_id
    where i.company_id=weft.require_company() and e.subject_id=person and i.record_id=item
      and i.kind='company' and i.outcome='kept' and i.reason='withdrawal'
      and not weft.rights_shared(person,'plugin',item))
$$;

-- A full erasure is the engine's own work for the length of the call only.
revoke all on function weft.erase_subject_before_purpose(uuid) from public;
create or replace function weft.erase_subject(p_subject uuid) returns boolean
language plpgsql set search_path='' as $$
declare started boolean; result boolean;
begin
  started := weft.purpose_engine_begin();
  result := weft.erase_subject_before_purpose(p_subject);
  perform weft.purpose_engine_end(started);
  return result;
end $$;
revoke all on function weft.erase_subject(uuid) from public;

-- Classify refusals recorded before 0114, once. The migration reads every
-- company with the companies policy relaxed for this pass alone, and updates
-- each company in batches of 5000 refusals.
do $classify$
declare tenant uuid; n integer; previous text := current_setting('weft.company_id', true);
begin
  alter table weft.companies no force row level security;
  for tenant in select c.id from weft.companies c order by c.id loop
    perform set_config('weft.company_id', tenant::text, true);
    loop
      update weft.consent_refusals r set had_proof = coalesce(weft.consent_status(r.subject, p, r.purpose)='revoked', false)
        from weft.plugins p
        where r.company_id=tenant and p.company_id=tenant and p.id=r.plugin
          and r.id in (select x.id from weft.consent_refusals x where x.company_id=tenant
            and x.had_proof is null and x.plugin is not null
            and not exists(select from weft.contacts c where c.company_id=tenant and c.id=x.subject
              and c.erased_at is not null)
          order by x.id limit 5000);
      get diagnostics n = row_count;
      exit when n=0;
    end loop;
    update weft.consent_refusals r set had_proof=false where r.company_id=tenant and r.had_proof is null
      and not exists(select from weft.contacts c where c.company_id=tenant and c.id=r.subject
        and c.erased_at is not null);
  end loop;
  perform set_config('weft.company_id', coalesce(previous, ''), true);
  alter table weft.companies force row level security;
end $classify$;
