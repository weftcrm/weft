-- SPDX-License-Identifier: AGPL-3.0-only
-- Commercial fields are copied once, independently of consent evidence.
alter table weft.plugin_sheets add column purchase jsonb, add column purchase_owners jsonb,
  add column purchase_people uuid[], add column purchase_current boolean not null default false;
create unique index purchase_line on weft.plugin_sheets(company_id,(target->>'quote'),(target->>'line'))
  where purchase_current;
-- The current pack only authorizes issue. Labels, buyer type and date belong to the revision.
alter table weft.order_revisions add column document_case jsonb;
create function weft.freeze_document_case() returns trigger language plpgsql set search_path='' as $$
begin
  select jsonb_build_object('labels',p.manifest->'fiscalIdentifiers','kind',c.kind,
    'date',(new.created_at at time zone t.time_zone)::date::text,'buyer',c.name)
    into new.document_case from weft.plugins p join weft.companies t on t.id=p.company_id
    join weft.quotes q on q.company_id=t.id and q.id=new.quote_id join weft.contacts c on c.id=q.contact_id
    where p.company_id=new.company_id and p.plugin_id=new.tax_snapshot->>'pluginId'
      and p.manifest->>'version'=new.tax_snapshot->>'version';
  return new;
end $$;
revoke all on function weft.freeze_document_case() from public;
-- PostgreSQL runs BEFORE triggers alphabetically. The order store must have filled tax_snapshot.
create trigger z_document_case before insert on weft.order_revisions for each row execute function weft.freeze_document_case();
-- Each explicit case review is tied to one immutable revision and a real owner.
create table weft.order_document_checks (
  company_id uuid not null, id uuid primary key default gen_random_uuid(),
  revision_id uuid not null, reviewer uuid not null, checked_at timestamptz not null default clock_timestamp(),
  identifiers jsonb not null check(jsonb_typeof(identifiers)='object' and octet_length(identifiers::text)<=8192),
  unique(company_id,id), unique(company_id,revision_id),
  foreign key(company_id,revision_id) references weft.order_revisions(company_id,id)
);
alter table weft.order_document_checks enable row level security;
alter table weft.order_document_checks force row level security;
create policy tenant on weft.order_document_checks using(company_id=weft.current_company_id());
create trigger rights_lock before insert or update or delete on weft.order_document_checks
  for each statement execute function weft.rights_write_lock();

alter table weft.quote_share_settings add column document_settings jsonb not null default '{}';
alter table weft.quote_shares add column line_id uuid, add column recipient text,
  add column reference uuid, add column participants uuid[], add column generation uuid;
drop index weft.quote_shares_live;
create unique index quote_shares_live on weft.quote_shares(company_id,quote_id,line_id)
  nulls not distinct where revoked_at is null;

create table weft.plugin_documents (
  company_id uuid not null, id uuid primary key default gen_random_uuid(),
  quote_id uuid not null, actor uuid not null, participants uuid[] not null,
  owner_only boolean not null, options jsonb not null, evidence jsonb not null, context_hash bytea not null, original bytea not null,
  created_at timestamptz not null default clock_timestamp(), issued_at timestamptz,
  unique(company_id,id), foreign key(company_id,quote_id) references weft.quotes(company_id,id),
  check (octet_length(original) between 1 and 8388608)
);
alter table weft.plugin_documents enable row level security;
alter table weft.plugin_documents force row level security;
create policy tenant on weft.plugin_documents using(company_id=weft.current_company_id());
create trigger rights_lock before insert or update or delete on weft.plugin_documents
  for each statement execute function weft.rights_write_lock();

create function weft.document_freeze() returns trigger language plpgsql set search_path='' as $$
declare spec jsonb; policy jsonb; erasures jsonb; b jsonb; k text; v jsonb; side text;
  choices jsonb:='{}'; excluded jsonb:='[]'; required_text boolean:=false;
begin
  if new.target->>'slot' is distinct from 'sales.quote.line' then return new; end if;
  -- Supersede explicitly. Never fall back to another version if a sheet disappears.
  update weft.plugin_sheets set purchase_current=false where company_id=new.company_id
    and purchase_current and target->>'quote'=new.target->>'quote' and target->>'line'=new.target->>'line';
  new.purchase_current:=true;
  select view#>'{content,flow}',p.manifest->'documents',p.manifest#>'{data,purposeErasure,records}'
    into spec,policy,erasures
    from weft.plugins p, jsonb_array_elements(p.manifest->'ui') view
    where p.company_id=new.company_id and p.id=new.plugin and p.context_revision=new.generation
      and view->>'slot'='sales.quote.line' and view#>>'{content,flow,resource}'=new.resource
      and view#>'{content,flow,blocks}'=new.payload#>'{template,blocks}';
  if policy is null then return new; end if;
  new.purchase_people:=array(select distinct who from (
    select new.subject_id as who union all
    select (new.payload->'values'->>(x->>'name'))::uuid from jsonb_array_elements(spec->'blocks') x
      where x->>'component'='person' and nullif(new.payload->'values'->>(x->>'name'),'') is not null) selected order by who);
  new.purchase_owners:='{}';
  for b in select value from jsonb_array_elements(spec->'blocks') loop
    if b->>'component'='step' then side:=null; end if;
    if b->>'component'='side' then side:=b->>'side'; end if;
    k:=b->>'name';
    if k is null then continue; end if;
    v:=new.payload->'values'->k;
    -- A purpose declaration may also claim an otherwise ordinary field.
    if exists(select from jsonb_array_elements(erasures) e where e->>'resource'=new.resource
      and (e->>'erase'='record' or exists(select from jsonb_array_elements(e->'parts') part
        where rtrim(split_part(part->>'path','.',1),'[]')=k))) then
      excluded:=excluded||to_jsonb(k);
      continue;
    end if;
    if b->'protected' is distinct from 'true' and b->>'component'='choice'
      and policy->'purchaseFields' ? k and v is not null
      and ((jsonb_typeof(v)='string' and b->'options' ? (v#>>'{}'))
        or (jsonb_typeof(v)='array' and b->'multiple'='true' and b->'options' @> v)) then
      new.purchase_owners:=new.purchase_owners||jsonb_build_object(k,
        weft.flow_field_owner(weft.flow_field_persons(spec),k,new.subject_id,new.payload->'values'));
      choices:=choices||jsonb_build_object(k,jsonb_build_object('side',side,'value',v));
    else
      excluded:=excluded||to_jsonb(k);
      if b->'protected' is distinct from 'true' and b->>'component' in ('text','note')
        and b->'required'='true' and length(trim(v#>>'{}'))>0 then required_text:=true; end if;
    end if;
  end loop;
  new.purchase:=jsonb_build_object('choices',choices,'requiredText',required_text,'excluded',excluded);
  return new;
end $$;
revoke all on function weft.document_freeze() from public;
create trigger document_freeze before insert on weft.plugin_sheets for each row execute function weft.document_freeze();

create function weft.document_bound(q uuid) returns boolean language sql stable set search_path='' as $$
  select exists(select from weft.plugin_sheets s where s.company_id=weft.require_company()
    and s.target->>'slot'='sales.quote.line' and s.target->>'quote'=q::text)
$$;
revoke all on function weft.document_bound(uuid) from public;

-- Climb to the survivor and descend through every branch. UNION on the ID
-- alone bounds both walks even if legacy data contains a merge cycle.
-- This read acquires no row locks. Never use it to redact purchase choices.
create function weft.document_contact_family(who uuid) returns uuid[]
language sql stable set search_path='' as $$
  with recursive ancestors(id) as (
    select who
    union select c.merged_into from weft.contacts c join ancestors a on c.id=a.id
      where c.company_id=weft.require_company() and c.merged_into is not null
  ), family(id) as (
    select id from ancestors
    union select c.id from weft.contacts c join family f on c.merged_into=f.id
      where c.company_id=weft.require_company()
  )
  select array_agg(id order by id) from family
$$;
revoke all on function weft.document_contact_family(uuid) from public;

-- Both the immutable file and its open capabilities go away on a rights event.
create function weft.document_forget(who uuid) returns void language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); ids uuid[]; tree uuid[]:=weft.document_contact_family(who);
begin
  delete from weft.plugin_documents where company_id=tenant and issued_at is null and participants && tree;
  ids:=array(select s.asset_id from weft.quote_shares s where s.company_id=tenant and
    (s.participants && tree or (s.line_id is null and exists(
      select from weft.quotes q where q.company_id=tenant and q.id=s.quote_id and q.contact_id=any(tree)))
      or (s.line_id is null and exists(select from weft.plugin_sheets f join weft.record_subjects r
      on r.company_id=f.company_id and r.kind='plugin' and r.record_id=f.id
      where f.company_id=tenant and f.target->>'quote'=s.quote_id::text and r.subject_id=any(tree)))));
  delete from weft.quote_share_downloads where company_id=tenant and share_id in
    (select id from weft.quote_shares where company_id=tenant and asset_id=any(ids));
  delete from weft.quote_shares where company_id=tenant and asset_id=any(ids);
  delete from weft.record_subjects where company_id=tenant and kind='asset' and record_id=any(ids);
  delete from weft.private_assets where company_id=tenant and id=any(ids);
end $$;
revoke all on function weft.document_forget(uuid) from public;
alter function weft.hold_subject(uuid) rename to hold_subject_before_documents;
create function weft.hold_subject(p_subject uuid) returns void language plpgsql set search_path='' as $$
begin
  perform weft.document_forget(p_subject);
  perform weft.hold_subject_before_documents(p_subject);
end $$;
revoke all on function weft.hold_subject(uuid) from public;

create function weft.document_close() returns trigger language plpgsql security definer set search_path='' as $$
declare target_id uuid; started boolean; tree uuid[];
begin
  if weft.current_company_id() is null then return new; end if;
  if tg_table_name='contacts' then
    -- AFTER UPDATE sees the new component. The old parent still identifies
    -- the detached family, including on an undo or a move between roots.
    if old.merged_into is not null then perform weft.document_forget(old.merged_into); end if;
    if new.merged_into is not null then perform weft.document_forget(new.merged_into);
    else perform weft.document_forget(new.id); end if;
    if new.erased_at is not null then
      started:=weft.purpose_engine_begin();
      tree:=weft.purpose_tree(new.id);
      -- A redacted sheet cannot authorize even a partial production run.
      with affected as (
        select h.id, array(select key from jsonb_each_text(h.purchase_owners)
          where value::uuid=any(tree)) keys,
          array(select x from unnest(h.purchase_people) x
            where x<>all(tree)) remaining
        from weft.plugin_sheets h where h.company_id=new.company_id
          and (h.purchase_people && tree or exists(
            select from jsonb_each_text(h.purchase_owners) where value::uuid=any(tree))))
      update weft.plugin_sheets h set purchase_current=false, purchase_people=a.remaining,
        purchase_owners=h.purchase_owners-a.keys,
        purchase=jsonb_set(h.purchase,'{choices}',(h.purchase->'choices')-a.keys)
        from affected a where h.company_id=new.company_id and h.id=a.id;
      perform weft.purpose_engine_end(started);
    end if;
    return new;
  elsif tg_table_name='plugin_sheet_owners' then perform weft.document_forget(new.subject_id); return new;
  elsif tg_table_name='plugin_sheets' then target_id:=(new.target->>'quote')::uuid;
  else target_id:=new.quote_id; end if;
  delete from weft.plugin_documents where company_id=new.company_id and quote_id=target_id and issued_at is null;
  with closed as (update weft.quote_shares set revoked_at=clock_timestamp()
    where company_id=new.company_id and quote_id=target_id and revoked_at is null returning asset_id)
  update weft.private_assets set link_hash=null,expires_at=null
    where company_id=new.company_id and id in (select asset_id from closed);
  return new;
end $$;
revoke all on function weft.document_close() from public;
create trigger document_order after insert on weft.order_revisions for each row execute function weft.document_close();
create trigger document_sheet after insert on weft.plugin_sheets for each row execute function weft.document_close();
create trigger document_sheet_access after update of target on weft.plugin_sheets
  for each row when (old.target->>'access' is distinct from new.target->>'access')
  execute function weft.document_close();
create trigger document_owner after update of removed_at on weft.plugin_sheet_owners for each row
  when (new.removed_at is not null) execute function weft.document_close();
create trigger document_contact after update of merged_into,erased_at on weft.contacts for each row
  when (old.merged_into is distinct from new.merged_into or new.erased_at is not null) execute function weft.document_close();

-- A private, repeatable source. No sheet id, field value or verification flag comes from the caller.
create function weft.document_context(viewer uuid,q weft.quotes,opts jsonb) returns jsonb
language plpgsql stable set search_path='' as $$
declare settings weft.quote_share_settings:=weft.quote_share_settings_row();
  config jsonb:=settings.document_settings; card weft.plugins; ord weft.order_revisions;
  sheets jsonb:='[]'; persons uuid[]:=array[q.contact_id]; s weft.plugin_sheets;
  reserved boolean:=false; production boolean:=opts->>'line' is not null; result jsonb; proof jsonb; labels jsonb;
begin
  select * into strict card from weft.plugins p where p.company_id=q.company_id and p.state='enabled'
    and p.context_revision::text=config->>'generation' and p.plugin_id=config->>'plugin';
  if card.integrity_failed or not weft.quote_sales_on() or (card.manifest->'documents' ?
    (case when production then 'supplierDocument' else 'orderDocument' end)) is not true then raise no_data_found; end if;
  select * into ord from weft.order_revisions where company_id=q.company_id and quote_id=q.id order by revision desc limit 1;
  if production then
    if not exists(select from jsonb_array_elements_text(config->'suppliers') n where n=opts->>'supplier')
      or not exists(select from weft.quote_lines l where l.quote_id=q.id and l.id::text=opts->>'line')
      or (ord.id is not null and not exists(select from jsonb_array_elements(ord.document->'lines') l
         where l->>'id'=opts->>'line')) then raise no_data_found; end if;
  else
    if ord.id is null or weft.order_for(q.id,ord.id) is null then raise no_data_found; end if;
    select jsonb_build_object('id',c.id,'values',c.identifiers) into proof
      from weft.order_document_checks c where c.company_id=q.company_id and c.revision_id=ord.id;
    labels:=ord.document_case->'labels';
    if not exists(select from weft.plugins p
      join weft.tax_regime_selection t using(company_id,plugin_id)
      where p.company_id=q.company_id and p.plugin_id=ord.tax_snapshot->>'pluginId'
        and p.manifest->>'version'=ord.tax_snapshot->>'version' and t.regime_id=ord.tax_snapshot->>'regimeId') then raise exception 'unverified case' using errcode='22023'; end if;
    if jsonb_typeof(labels) is distinct from 'array' then raise exception 'missing identifiers' using errcode='22023'; end if;
    if weft.selected_tax_readiness() is distinct from 'ready'
      or proof is null or (ord.document_case->>'kind' in ('person','company')) is not true
      or ord.document_case->>'date' is null
      or exists(select from jsonb_array_elements_text(labels) n where jsonb_typeof(proof->'values'->n) is distinct from 'string' or nullif(trim(proof->'values'->>n),'') is null)
      then raise exception 'unverified case' using errcode='22023'; end if;
    result:=jsonb_build_object('print',weft.quote_print_source(q.id)||jsonb_build_object(
      'document',ord.document,'contact',ord.document_case->>'buyer','number',ord.number,'revision',ord.revision,'date',ord.document_case->>'date'),
      'check',proof->'id','tax',jsonb_build_object('revisionId',ord.id,'pack',ord.tax_snapshot->>'pluginId',
      'version',ord.tax_snapshot->>'version','regime',ord.tax_snapshot->>'regimeId','kind',ord.document_case->>'kind',
      'identifiers',coalesce((select jsonb_agg(jsonb_build_object('label',n,'value',proof->'values'->>n))
        from jsonb_array_elements_text(labels) n),'[]')),'settings',config->'company');
  end if;
  if exists(select from weft.plugin_sheets f where f.company_id=q.company_id and f.target->>'quote'=q.id::text
    and (not production or f.target->>'line'=opts->>'line') and not exists(
      select from weft.plugin_sheets a where a.company_id=f.company_id and a.purchase_current
        and a.target->>'quote'=f.target->>'quote' and a.target->>'line'=f.target->>'line'))
    then raise no_data_found; end if;
  for s in select f.* from weft.plugin_sheets f
    where f.purchase_current and f.company_id=q.company_id and f.target->>'quote'=q.id::text and f.target->>'slot'='sales.quote.line'
      and (case when production then f.target->>'line'=opts->>'line' else exists(
        select from jsonb_array_elements(ord.document->'lines') l where l->>'id'=f.target->>'line') end)
    order by f.target->>'line' loop
    if s.generation<>card.context_revision or s.plugin<>card.id or s.purchase is null
      or s.target->>'revision' is distinct from q.revision::text or s.subject_id<>q.contact_id
      or s.purchase_people is null or exists(select from unnest(s.purchase_people) x where not exists(
        select from weft.record_subjects r where r.company_id=q.company_id and r.kind='plugin'
          and r.record_id=s.id and r.subject_id=x))
      or exists(select from jsonb_object_keys(s.purchase->'choices') k where not exists(
        select from weft.record_subjects r where r.company_id=q.company_id and r.kind='plugin'
          and r.record_id=s.id and r.subject_id::text=s.purchase_owners->>k))
      or s.purchase->'choices'='{}' or weft.plugin_record_declared(card.manifest,s.resource,'read',array['value']) is not true
      or (s.target->>'access'='owner' and not weft.record_web_owner(viewer))
      or not exists(select from weft.record_subjects r where r.kind='plugin' and r.record_id=s.id and r.subject_id=q.contact_id)
      then raise no_data_found; end if;
    reserved:=reserved or coalesce(s.target->>'access'='owner',false);
    persons:=persons||array(select r.subject_id from weft.record_subjects r where r.company_id=q.company_id
      and r.kind='plugin' and r.record_id=s.id);
    sheets:=sheets||jsonb_build_object('binding',jsonb_build_object('quoteId',q.id,'revision',q.revision,
      'lineId',s.target->>'line','sheetId',s.id,'version',s.version),'payload',s.purchase-'excluded','excluded',s.purchase->'excluded');
  end loop;
  if production and jsonb_array_length(sheets)<>1 then raise no_data_found; end if;
  if not production and exists(select from jsonb_array_elements(ord.document->'lines') l
    where card.manifest#>'{documents,technicalKinds}' ? (l->>'kind')
      and not exists(select from jsonb_array_elements(sheets) row where row#>>'{binding,lineId}'=l->>'id'))
    then raise exception 'missing sheet' using errcode='22023'; end if;
  persons:=array(select distinct x from unnest(persons) x order by x);
  if exists(select from unnest(persons) x where weft.flow_person_ok(viewer,q.contact_id,x) is not true
    or exists(select from unnest(weft.document_contact_family(x)) t where weft.rights_pending(t))) then raise no_data_found; end if;
  return coalesce(result,'{}')||jsonb_build_object('plugin',card.plugin_id,'version',card.manifest->>'version','generation',card.context_revision,
    'revision',q.revision,'status',q.status,'orderId',ord.id,'sheets',sheets,'people',persons,'reserved',reserved,
    'seconds',settings.seconds,'opens',settings.max_opens,'suppliers',config->'suppliers','options',opts);
end $$;
revoke all on function weft.document_context(uuid,weft.quotes,jsonb) from public;

-- Log the decision without retaining a bearer, PDF, field value or tax identifier.
create table weft.plugin_document_events (
  company_id uuid not null references weft.companies(id),
  id uuid primary key default gen_random_uuid(), actor uuid not null, quote_id uuid, document_id uuid,
  decision text not null check(decision in ('configure','verify','preview','issue','original')),
  occurred_at timestamptz not null default clock_timestamp(), unique(company_id,id)
);
alter table weft.plugin_document_events enable row level security;
alter table weft.plugin_document_events force row level security;
create policy tenant on weft.plugin_document_events using(company_id=weft.current_company_id());

-- Access is the stricter of the issue-time and current sheet policies.
create function weft.document_readable(viewer uuid,anchor uuid,d weft.plugin_documents)
returns boolean language sql stable set search_path='' as $$
  select not exists(select from unnest(d.participants) x
    where weft.flow_person_ok(viewer,anchor,x) is not true
      or exists(select from unnest(weft.document_contact_family(x)) t where weft.rights_pending(t)))
    and (weft.record_web_owner(viewer) or (not d.owner_only and not exists(
      select from jsonb_array_elements(d.evidence->'bindings') b join weft.plugin_sheets h
        on h.company_id=d.company_id and h.target->>'quote'=d.quote_id::text
          and (h.id::text=b->>'sheetId' or (h.purchase_current and h.target->>'line'=b->>'lineId'))
      where h.target->>'access'='owner')))
$$;
revoke all on function weft.document_readable(uuid,uuid,weft.plugin_documents) from public;

create function weft.plugin_document(p_mode text,p_quote uuid,p_options jsonb,p_bytes bytea)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare viewer uuid:=weft.require_full_person(); tenant uuid:=weft.require_company();
  ord weft.order_revisions; fiscal jsonb; q weft.quotes; ctx jsonb; config jsonb; d weft.plugin_documents; opts jsonb; digest bytea;
begin
  perform weft.lock_team(tenant);
  -- Failed requests roll back this event with the rest of the transaction.
  if p_mode in ('configure','verify','preview','issue','original') then
    insert into weft.plugin_document_events(company_id,actor,quote_id,document_id,decision)
      values(tenant,viewer,p_quote,coalesce(p_options->>'id',p_options->>'reference',
        p_options->>'revision',p_options->>'generation')::uuid,p_mode);
  end if;
  -- The standard defaults are a synthetic row until the first settings save.
  config:=coalesce((weft.quote_share_settings_row()).document_settings,'{}'::jsonb);
  if p_mode in ('configure','settings') then
    if not weft.record_web_owner(viewer) or not weft.quote_sales_on() then raise no_data_found; end if;
    if p_mode='settings' then return config||jsonb_build_object('available',array(
      select jsonb_build_object('plugin',p.plugin_id,'generation',p.context_revision,
        'version',p.manifest->>'version','rows',p.manifest#>'{documents,supplierRows}')
        from weft.plugins p where p.company_id=tenant and p.state='enabled' and not p.integrity_failed
        and p.manifest ? 'documents' order by p.plugin_id)); end if;
    if jsonb_typeof(p_options) is distinct from 'object' or octet_length(p_options::text)>262144
      or p_options-array['plugin','generation','suppliers','company']<>'{}' then raise no_data_found; end if;
    if p_options<>'{}' and (not exists(select from weft.plugins p where p.company_id=tenant
      and not p.integrity_failed and p.plugin_id=p_options->>'plugin' and p.context_revision::text=p_options->>'generation'
      and p.state='enabled' and p.manifest ? 'documents')
      or jsonb_typeof(p_options->'suppliers') is distinct from 'array'
      or jsonb_array_length(p_options->'suppliers')>100 or exists(
        select from jsonb_array_elements(p_options->'suppliers') v where jsonb_typeof(v)<>'string'
          or length(trim(v#>>'{}')) not between 1 and 120)) then raise no_data_found; end if;
    insert into weft.quote_share_settings(company_id,fields,document_settings)
      values(tenant,weft.quote_share_default_fields(),p_options)
      on conflict(company_id) do update set document_settings=excluded.document_settings,updated_at=clock_timestamp();
    delete from weft.plugin_documents where company_id=tenant and issued_at is null;
    with closed as (update weft.quote_shares set revoked_at=clock_timestamp()
      where company_id=tenant and line_id is not null and revoked_at is null returning asset_id)
    update weft.private_assets set link_hash=null,expires_at=null
      where company_id=tenant and id in (select asset_id from closed);
    return '{}';
  end if;
  q:=weft.quote_print_quote(viewer,p_quote);
  if p_mode='original' then
    select * into strict d from weft.plugin_documents where company_id=tenant and quote_id=q.id
      and id=(p_options->>'id')::uuid and issued_at is not null;
    if weft.document_readable(viewer,q.contact_id,d) is not true
      then raise no_data_found; end if;
    return jsonb_build_object('pdf',encode(d.original,'base64'));
  end if;
  if p_mode in ('list','verify') and weft.record_web_owner(viewer) and weft.quote_sales_on() then
    select * into ord from weft.order_revisions where company_id=tenant and quote_id=q.id order by revision desc limit 1;
    if ord.id is not null and jsonb_typeof(ord.document_case->'labels')='array'
      and weft.flow_person_ok(viewer,q.contact_id,q.contact_id)
      and not exists(select from unnest(weft.document_contact_family(q.contact_id)) t where weft.rights_pending(t)) then
      fiscal:=(ord.document_case-'buyer')||jsonb_build_object('revision',ord.id,
        'regime',ord.tax_snapshot->>'regimeId','pack',ord.tax_snapshot->>'pluginId',
        'version',ord.tax_snapshot->>'version','checked',exists(select from weft.order_document_checks
          where company_id=tenant and revision_id=ord.id));
      if p_mode='verify' and p_options->>'revision'=ord.id::text then
        if weft.selected_tax_readiness() is distinct from 'ready'
          or jsonb_typeof(p_options->'values') is distinct from 'object'
          or (p_options->'values') - array(select jsonb_array_elements_text(fiscal->'labels'))<>'{}'
          or exists(select from jsonb_array_elements_text(fiscal->'labels') k
            where jsonb_typeof(p_options->'values'->k) is distinct from 'string'
              or length(trim(p_options->'values'->>k)) not between 1 and 200)
          then raise exception 'unverified case' using errcode='22023'; end if;
        insert into weft.order_document_checks(company_id,revision_id,reviewer,identifiers)
          values(tenant,ord.id,viewer,p_options->'values')
          on conflict(company_id,revision_id) do update set id=excluded.id,reviewer=viewer,
            checked_at=excluded.checked_at,identifiers=excluded.identifiers;
        return '{}';
      end if;
    end if;
  end if;
  if p_mode='verify' then raise no_data_found; end if;
  if p_mode='list' then
    if not weft.quote_letter_can_write(viewer,q.id) then config:=config-'suppliers'; end if;
    return jsonb_build_object('fiscal',fiscal,'bound',weft.document_bound(q.id),'suppliers',config->'suppliers',
      'active',config ? 'plugin','lines',array(select f.target->>'line' from weft.plugin_sheets f
        where f.company_id=tenant and f.purchase_current and f.target->>'quote'=q.id::text
          and f.generation::text=config->>'generation'),
      'originals',array(select id from weft.plugin_documents doc
        where company_id=tenant and quote_id=q.id and issued_at is not null
          and weft.document_readable(viewer,q.contact_id,doc)
        order by issued_at desc),
      'links',array(select jsonb_build_object('line',s.line_id,'reference',s.reference,'recipient',s.recipient)
        from weft.quote_shares s where s.company_id=tenant and s.quote_id=q.id and s.line_id is not null
        and weft.quote_letter_can_write(viewer,q.id) and weft.quote_share_live(s)));
  end if;
  if p_mode='issue' then
    select * into strict d from weft.plugin_documents where company_id=tenant and quote_id=q.id
      and actor=viewer and id=(p_options->>'id')::uuid and issued_at is null
      and created_at>clock_timestamp()-interval '15 minutes' for update;
    opts:=d.options;
    if opts->>'line' is not null then raise no_data_found; end if;
  else
    opts:=p_options-'digest';
  end if;
  if (opts->>'lang' in ('en','it')) is not true then raise no_data_found; end if;
  if opts->>'line' is not null then q:=weft.quote_letter_write(viewer,p_quote); end if;
  ctx:=weft.document_context(viewer,q,opts);
  digest:=sha256(convert_to(ctx::text,'UTF8'));
  if opts->>'line' is not null and (opts->>'reference')::uuid is null then raise no_data_found; end if;
  if opts->>'line' is null and opts->>'orderId' is distinct from ctx->>'orderId' then
    raise exception 'stale document' using errcode='22023'; end if;
  if p_mode='source' then return (ctx-'people')||jsonb_build_object('digest',encode(digest,'hex')); end if;
  if p_mode='preview' and encode(digest,'hex')=p_options->>'digest' then
    perform weft.disk_admits('upload');
    delete from weft.plugin_documents where company_id=tenant and issued_at is null
      and created_at<=clock_timestamp()-interval '15 minutes';
    insert into weft.plugin_documents(company_id,actor,quote_id,participants,owner_only,options,evidence,context_hash,original)
      values(tenant,viewer,q.id,array(select jsonb_array_elements_text(ctx->'people')::uuid),(ctx->>'reserved')::boolean,opts,
        jsonb_build_object('plugin',ctx->'plugin','version',ctx->'version','generation',ctx->'generation',
          'check',ctx->'check','settings',ctx->'settings','tax',ctx->'tax','bindings',array(select x->'binding' from jsonb_array_elements(ctx->'sheets') x)),
        digest,p_bytes)
      returning * into d;
    return jsonb_build_object('id',d.id);
  end if;
  if p_mode='issue' and digest=d.context_hash then
    update weft.plugin_documents set issued_at=clock_timestamp() where company_id=tenant and id=d.id;
    return jsonb_build_object('id',d.id);
  end if;
  raise no_data_found;
end $$;
revoke all on function weft.plugin_document(text,uuid,jsonb,bytea) from public;
grant execute on function weft.plugin_document(text,uuid,jsonb,bytea) to weft_business;

-- Preserve the existing typed effect, lock order, token, clock, budget and download protocol.
do $migration$
declare body text;
begin
  body:=pg_get_functiondef('weft.quote_share_source(uuid)'::regprocedure);
  execute replace(body,'select count(*) into missing', 'if weft.document_bound(p_quote) then raise no_data_found; end if;
  select count(*) into missing');
  body:=pg_get_functiondef('weft.quote_share_issue(uuid,uuid,bytea,bytea,integer,jsonb,bytea)'::regprocedure);
  body:=replace(body,'if p_bytes is null or octet_length(p_bytes) not between 1 and 8388608',
    $part$if (not coalesce(p_fields ? 'preview', false) and (p_bytes is null or octet_length(p_bytes) not between 1 and 8388608))$part$);
  body:=replace(body,'previous weft.quote_shares;', 'previous weft.quote_shares;
  d weft.plugin_documents; ctx jsonb; line_key uuid;');
  body:=replace(body,'if q.revision is distinct from p_revision then',$part$
  if p_fields ? 'preview' then
    select * into strict d from weft.plugin_documents where company_id=q.company_id and quote_id=q.id
      and actor=person and id=(p_fields->>'preview')::uuid and issued_at is null
      and created_at>clock_timestamp()-interval '15 minutes' for update;
    line_key:=(d.options->>'line')::uuid;
    if line_key is null or q.status<>'accepted' then raise no_data_found; end if;
    ctx:=weft.document_context(person,q,d.options);
    if d.context_hash<>sha256(convert_to(ctx::text,'UTF8')) then raise no_data_found; end if;
    p_bytes:=d.original;
    p_revision:=q.revision;
    settings:=weft.quote_share_settings_row();
    p_fields:=weft.quote_share_default_fields();
    p_source:=d.context_hash;
    delete from weft.plugin_documents where company_id=q.company_id and id=d.id;
  else
  if weft.document_bound(q.id) then raise no_data_found; end if;
  if q.revision is distinct from p_revision then$part$);
  body:=replace(body,'select * into previous from weft.quote_shares','end if;
  select * into previous from weft.quote_shares');
  body:=replace(body,'and revoked_at is null
   for update;', 'and revoked_at is null and line_id is not distinct from line_key
   for update;');
  body:=replace(body,'jsonb_build_array(q.contact_id)', 'coalesce(to_jsonb(d.participants),jsonb_build_array(q.contact_id))');
  body:=replace(body,'fields, source_hash)', 'fields, source_hash,line_id,recipient,reference,participants,generation)');
  body:=replace(body,'p_fields, p_source);',$part$p_fields, p_source,line_key,d.options->>'supplier',
          (d.options->>'reference')::uuid,d.participants,(ctx->>'generation')::uuid);$part$);
  if position('line_id is not distinct from line_key' in body)=0 then raise exception 'issue signature changed'; end if;
  execute body;
  body:=pg_get_functiondef('weft.quote_share_live(weft.quote_shares)'::regprocedure);
  execute replace(body,'if p_share.source_hash is distinct',$part$
  if p_share.line_id is not null then
    return q.status='accepted' and q.contact_id=any(p_share.participants)
      and exists(select from weft.plugin_sheets f where f.company_id=q.company_id and f.purchase_current
        and f.generation=p_share.generation and f.target->>'quote'=q.id::text
        and f.target->>'line'=p_share.line_id::text and f.purchase_people <@ p_share.participants
        and (f.target->>'access' is distinct from 'owner' or exists(select from weft.user_roles u
          join weft.roles r on r.id=u.role_id and r.company_id=u.company_id
          where u.company_id=q.company_id and u.user_id=p_share.issuer and r.ready_key='owner')))
      and exists(select from weft.quote_share_settings config where config.company_id=q.company_id
        and config.document_settings->>'generation'=p_share.generation::text
        and config.document_settings->'suppliers' ? p_share.recipient)
      and exists(select from weft.plugins p where p.company_id=q.company_id
        and p.context_revision=p_share.generation and p.state='enabled' and not p.integrity_failed)
      and not exists(select from unnest(p_share.participants) x where exists(select from unnest(weft.document_contact_family(x)) t where weft.rights_pending(t))
        or weft.flow_person_ok(p_share.issuer,q.contact_id,x) is not true);
  end if;
  if weft.document_bound(q.id) then return false; end if;
  if exists(select from unnest(weft.document_contact_family(q.contact_id)) t where weft.rights_pending(t))
    then return false; end if;
  if p_share.source_hash is distinct$part$);
  body:=pg_get_functiondef('weft.quote_share_revoke(uuid,uuid)'::regprocedure);
  execute replace(body,'kept := array[share.id::text, share.asset_id::text];',$part$
  with closed as (update weft.quote_shares set revoked_at=clock_timestamp()
    where company_id=q.company_id and quote_id=q.id and revoked_at is null returning asset_id)
  update weft.private_assets set link_hash=null,expires_at=null
    where company_id=q.company_id and id in (select asset_id from closed);
  kept := array[share.id::text, share.asset_id::text];$part$);
end $migration$;

-- A person can withdraw even when no protected answer survived confirmation.
alter function weft.withdraw_evidence(uuid,boolean) rename to withdraw_before_documents;
create function weft.withdraw_evidence(item uuid,health boolean) returns void language plpgsql set search_path='' as $$
declare who uuid; people uuid[];
begin
  perform weft.lock_team(weft.require_company());
  people:=weft.purpose_state_withdrawers(item);
  if cardinality(people)=0 then people:=weft.purpose_state_people(item); end if;
  foreach who in array people loop
    perform weft.document_forget(who);
  end loop;
  perform weft.withdraw_before_documents(item,health);
end $$;
revoke all on function weft.withdraw_evidence(uuid,boolean) from public;

-- A purpose request or restore can start without an evidence row. Delete
-- the shared copy immediately, before the purpose worker examines the sheet.
create function weft.document_purpose_close() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if weft.current_company_id()=new.company_id then perform weft.document_forget(new.subject_id); end if;
  return new;
end $$;
revoke all on function weft.document_purpose_close() from public;
create trigger document_purpose after insert or update of source on weft.purpose_erasures
  for each row execute function weft.document_purpose_close();

do $rights$
declare
  body text:=pg_get_functiondef('weft.person_request(uuid,text)'::regprocedure);
  marker text:=$part$'quotes',array(select jsonb_build_object('number',q.number$part$;
begin
  if position(marker in body)=0 then raise exception 'missing person rights handler'; end if;
  execute replace(body,marker,$part$
    'documentChecks',array(select jsonb_build_object('order',o.number,'revision',o.revision,
      'date',c.checked_at,'identifiers',c.identifiers) from weft.order_document_checks c
      join weft.order_revisions o on o.company_id=c.company_id and o.id=c.revision_id
      where c.company_id=tenant and o.quote_id=any(quote_ids)),
    'documentShares',array(select jsonb_build_object('reference',s.reference,'recipient',s.recipient,
      'expires',s.expires_at,'revoked',s.revoked_at is not null,'opens',s.opens_used)
      from weft.quote_shares s where s.company_id=tenant and s.participants && visible),
    'purchaseChoices',array(select jsonb_build_object('field',f.key,'choice',f.value)
      from weft.plugin_sheets h,jsonb_each(h.purchase->'choices') f where h.company_id=tenant
        and (h.purchase_owners->>f.key)::uuid=any(visible)),
    $part$||marker);
end $rights$;

-- A later reassignment, renewal or reinstallation must never revive an old capability.
create function weft.document_access_changed() returns trigger
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.current_company_id(); people uuid[]; actors uuid[]; old_generation uuid;
begin
  if tenant is null or tenant<>old.company_id then return null; end if;
  case tg_table_name
    when 'contacts' then people:=weft.document_contact_family(old.id);
    when 'contact_relations' then people:=weft.document_contact_family(old.first_id)||weft.document_contact_family(old.second_id);
    when 'plugins' then
      if old.plugin_id<>'com.weft.vendite' then old_generation:=old.context_revision; end if;
    when 'role_grants' then actors:=array(select user_id from weft.user_roles
      where company_id=tenant and role_id=old.role_id);
    else actors:=array[old.user_id];
  end case;
  if not exists(select from weft.plugin_documents where company_id=tenant and issued_at is null)
    and not exists(select from weft.quote_shares where company_id=tenant and line_id is not null and revoked_at is null)
    then return null; end if;
  delete from weft.plugin_documents d where d.company_id=tenant and d.issued_at is null
    and (people is null or people && d.participants) and (actors is null or d.actor=any(actors))
    and (old_generation is null or d.evidence->>'generation'=old_generation::text);
  with closed as (update weft.quote_shares s set revoked_at=clock_timestamp()
    where s.company_id=tenant and s.line_id is not null and s.revoked_at is null
      and (people is null or people && s.participants) and (actors is null or s.issuer=any(actors))
      and (old_generation is null or s.generation=old_generation)
      and weft.quote_share_live(s) is not true returning asset_id)
  update weft.private_assets set link_hash=null,expires_at=null
    where company_id=tenant and id in (select asset_id from closed);
  return null;
end $$;
revoke all on function weft.document_access_changed() from public;
create trigger document_move after update of assignee,site_id on weft.contacts for each row
  when (old.assignee is distinct from new.assignee or old.site_id is distinct from new.site_id)
  execute function weft.document_access_changed();
create trigger document_relation after delete or update of type on weft.contact_relations
  for each row execute function weft.document_access_changed();
create trigger document_membership after delete or update on weft.user_roles
  for each row execute function weft.document_access_changed();
create trigger document_sites after delete or update on weft.user_sites
  for each row execute function weft.document_access_changed();
create trigger document_grants after delete or update on weft.role_grants
  for each row execute function weft.document_access_changed();
create trigger document_provider after update on weft.plugins
  for each row when (old.state is distinct from new.state or old.integrity_failed is distinct from new.integrity_failed
    or old.context_revision is distinct from new.context_revision)
  execute function weft.document_access_changed();

create trigger document_provider_removed after delete on weft.plugins
  for each row execute function weft.document_access_changed();
