-- SPDX-License-Identifier: AGPL-3.0-only
-- S69b PR 1: Person erasure with locked sales retention.
-- One sale (accepted quote lineage, order revisions, payments, signature receipt,
-- and closed after-sales of that order; or one imported order chain with its
-- signed originals) is one review item in weft.purpose_erasure_items. Plugin
-- sheets follow plugin erasure. Unaccepted quotes without orders or payments are
-- erased automatically, keeping document_numbers intact. Open orders (unpaid, to
-- verify, refund due, waiting production, or open delivery) and open after-sales
-- hold the request until closed (outside backup replay). Kept sales stay intact
-- for SHA-256 verification, hidden from all CRM reads and exports, and readable
-- only by a 2FA-verified owner via weft.retained_sale_view with a logged reason.
-- Expiry purge unlocks immutable triggers strictly for that single authorized
-- sale in the current transaction.

-- Allow core sales erasure rows in purpose_erasures (plugin is null).
alter table weft.purpose_erasures alter column plugin drop not null;
create unique index purpose_erasures_core_sale
  on weft.purpose_erasures(company_id, subject_id, purpose) where plugin is null;

alter table weft.purpose_erasure_items
  drop constraint purpose_erasure_items_kind_check,
  add constraint purpose_erasure_items_kind_check
    check (kind in ('record','company','sheet','original','message','event','automation','sale','imported_sale'));
alter table weft.purpose_erasure_items
  drop constraint purpose_erasure_items_reason_check,
  add constraint purpose_erasure_items_reason_check
    check (reason in ('shared','undeclared','value','signers','failed','withdrawal','residue','owner_unknown','sales_retention','restored_open','delivery_unknown'));

-- Transaction-scoped single-sale purge authorization (never writable by roles).
-- Precomputed purge_ids / purge_lineages avoid recomputing roots while rows disappear mid-DELETE.
alter table weft.purpose_runs
  add column purge_kind text check (purge_kind in ('sale','imported_sale')),
  add column purge_id uuid,
  add column purge_ids uuid[],
  add column purge_lineages uuid[],
  add check ((purge_kind is null) = (purge_id is null));

-- Allow deleting quote_signatures and its accepted quote in one transaction
-- without updating the immutable quote row.
do $defer$
declare con text;
begin
  select conname into con from pg_constraint
    where conrelid='weft.quotes'::regclass and confrelid='weft.quote_signatures'::regclass and contype='f';
  if con is not null then
    execute format('alter table weft.quotes alter constraint %I deferrable initially deferred', con);
  end if;
end $defer$;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
values ('core.rights.retained_viewed',1,'contact','{}',null,'contact','read','{name}',false);

-- Whether the current transaction is replaying the rights journal after a restore.
create function weft.rights_replaying() returns boolean
language sql stable set search_path='' as $$
  select exists(
    select from weft.rights_replays r
    where r.company_id=weft.require_company()
      and r.xact=pg_current_xact_id_if_assigned())
$$;
revoke all on function weft.rights_replaying() from public;

-- Canonical single quote ID for a native lineage (accepted revision, or latest revision).
create function weft.sale_representative(p_company uuid, p_lineage uuid) returns uuid
language sql stable set search_path='' as $$
  select q.id from weft.quotes q
  where q.company_id=p_company and q.lineage=p_lineage
  order by (q.status='accepted') desc, q.revision desc, q.id desc
  limit 1
$$;
revoke all on function weft.sale_representative(uuid,uuid) from public;

-- Fast indexed lookup of every sales_revisions.id belonging to one imported sale root.
-- Uses PK (id), sales_revisions_chain (company_id, chain_key, revision), and sales_revisions_quote.
create function weft.imported_sale_revisions(p_root uuid) returns uuid[]
language sql stable set search_path='' as $$
  with base as (
    select q.company_id, q.id, q.kind, q.chain_key
    from weft.sales_revisions first
    join weft.sales_revisions q
      on q.company_id=first.company_id and q.chain_key=first.chain_key
    where first.company_id=weft.require_company() and first.id=$1
  ), orders as (
    select distinct o.chain_key
    from base b
    join weft.sales_revisions o
      on o.company_id=weft.require_company() and o.quote_id is not null and o.quote_id=b.id
    where b.kind='quote'
  ), all_ids as (
    select id from base
    union
    select r.id from orders o
    join weft.sales_revisions r
      on r.company_id=weft.require_company() and r.chain_key=o.chain_key
  )
  select coalesce(array_agg(id order by id), '{}') from all_ids
$$;
revoke all on function weft.imported_sale_revisions(uuid) from public;

-- Whether a private_assets row is a signed original of a retained imported sale.
create function weft.asset_kept_sale(p_subject uuid, p_asset uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(
    select from weft.private_assets a
    where a.company_id=weft.require_company() and a.id=p_asset
      and a.sales_revision_id is not null
      and weft.rights_kept(p_subject, weft.payment_history_root(a.sales_revision_id)))
$$;
revoke all on function weft.asset_kept_sale(uuid,uuid) from public;

-- Whether the current transaction is explicitly purging one authorized sale.
-- Reads only precomputed ids/lineages on purpose_runs (never joins rows being deleted).
create function weft.sale_purge_allows_quote(p_company uuid, p_quote uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(
    select from weft.purpose_runs r
    where r.company_id=p_company and r.xact=pg_current_xact_id_if_assigned()
      and r.purge_kind='sale' and p_quote=any(coalesce(r.purge_ids,'{}')))
$$;
revoke all on function weft.sale_purge_allows_quote(uuid,uuid) from public;

create function weft.sale_purge_allows_revision(p_company uuid, p_revision uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(
    select from weft.purpose_runs r
    where r.company_id=p_company and r.xact=pg_current_xact_id_if_assigned()
      and r.purge_kind='sale' and p_revision=any(coalesce(r.purge_ids,'{}')))
$$;
revoke all on function weft.sale_purge_allows_revision(uuid,uuid) from public;

create function weft.sale_purge_allows_lineage(p_company uuid, p_lineage uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(
    select from weft.purpose_runs r
    where r.company_id=p_company and r.xact=pg_current_xact_id_if_assigned()
      and p_lineage=any(coalesce(r.purge_lineages,'{}')))
$$;
revoke all on function weft.sale_purge_allows_lineage(uuid,uuid) from public;

create function weft.sale_purge_allows_imported_id(p_company uuid, p_id uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(
    select from weft.purpose_runs r
    where r.company_id=p_company and r.xact=pg_current_xact_id_if_assigned()
      and r.purge_kind='imported_sale' and p_id=any(coalesce(r.purge_ids,'{}')))
$$;
revoke all on function weft.sale_purge_allows_imported_id(uuid,uuid) from public;

create function weft.sale_purge_allows_imported(p_company uuid, p_root uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(
    select from weft.purpose_runs r
    where r.company_id=p_company and r.xact=pg_current_xact_id_if_assigned()
      and r.purge_kind='imported_sale' and p_root=any(coalesce(r.purge_lineages,'{}')))
$$;
revoke all on function weft.sale_purge_allows_imported(uuid,uuid) from public;

-- Whether a native quote lineage is unaccepted and has no orders, signatures or payments.
create function weft.quote_unaccepted_erasable(p_company uuid, p_quote uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(
    select from weft.quotes q where q.company_id=p_company and q.id=p_quote
      and not exists(select from weft.quotes x where x.company_id=p_company and x.lineage=q.lineage and x.status='accepted')
      and not exists(select from weft.order_revisions o join weft.quotes x on x.company_id=o.company_id and x.id=o.quote_id
        where o.company_id=p_company and x.lineage=q.lineage)
      and not exists(select from weft.quote_signatures s join weft.quotes x on x.company_id=s.company_id and x.id=s.quote_id
        where s.company_id=p_company and x.lineage=q.lineage)
      and not exists(select from weft.payment_events e where e.company_id=p_company and e.lineage=q.lineage))
$$;
revoke all on function weft.quote_unaccepted_erasable(uuid,uuid) from public;

-- Row-level immutable guard: UPDATE/TRUNCATE always refused; DELETE allowed only
-- for the precomputed ids/lineages of the single authorized sale in purpose_runs.
create function weft.sale_row_fixed() returns trigger language plpgsql set search_path='' as $$
declare row_data jsonb; company uuid; qid uuid; rev uuid; root uuid; lin uuid; rid uuid;
begin
  if tg_op='DELETE' then
    row_data := to_jsonb(old);
    company := (row_data->>'company_id')::uuid;
    if tg_table_name in ('order_revisions','order_completions') then
      qid := (row_data->>'quote_id')::uuid;
      if weft.sale_purge_allows_quote(company, qid) then return old; end if;
    elsif tg_table_name='order_delivery' then
      rev := (row_data->>'revision_id')::uuid;
      if weft.sale_purge_allows_revision(company, rev) then return old; end if;
    elsif tg_table_name='order_cancellations' then
      qid := (row_data->>'quote_id')::uuid;
      root := (row_data->>'sale_root')::uuid;
      if (qid is not null and weft.sale_purge_allows_quote(company, qid))
        or (root is not null and weft.sale_purge_allows_imported(company, root)) then return old; end if;
    elsif tg_table_name='sales_revisions' then
      rid := (row_data->>'id')::uuid;
      if weft.sale_purge_allows_imported_id(company, rid) then return old; end if;
    elsif tg_table_name='payment_events' then
      lin := (row_data->>'lineage')::uuid;
      if lin is not null and weft.sale_purge_allows_lineage(company, lin) then return old; end if;
    end if;
  end if;
  raise exception 'order revisions are immutable' using errcode='42501';
end $$;
revoke all on function weft.sale_row_fixed() from public;

-- Replace statement-level UPDATE/DELETE triggers with row-level sale_row_fixed, keeping TRUNCATE blocked.
drop trigger orders_fixed on weft.order_revisions;
create trigger orders_fixed before update or delete on weft.order_revisions
  for each row execute function weft.sale_row_fixed();
create trigger orders_kept before truncate on weft.order_revisions
  for each statement execute function weft.order_fixed();

drop trigger sales_revisions_fixed on weft.sales_revisions;
create trigger sales_revisions_fixed before update or delete on weft.sales_revisions
  for each row execute function weft.sale_row_fixed();
create trigger sales_revisions_kept before truncate on weft.sales_revisions
  for each statement execute function weft.order_fixed();

drop trigger payment_fixed on weft.payment_events;
create trigger payment_fixed before update or delete on weft.payment_events
  for each row execute function weft.sale_row_fixed();
create trigger payment_kept before truncate on weft.payment_events
  for each statement execute function weft.order_fixed();

drop trigger orders_fixed on weft.order_delivery;
create trigger orders_fixed before update or delete on weft.order_delivery
  for each row execute function weft.sale_row_fixed();
create trigger orders_kept before truncate on weft.order_delivery
  for each statement execute function weft.order_fixed();

drop trigger orders_fixed on weft.order_completions;
create trigger orders_fixed before update or delete on weft.order_completions
  for each row execute function weft.sale_row_fixed();

drop trigger orders_fixed on weft.order_cancellations;
create trigger orders_fixed before update or delete on weft.order_cancellations
  for each row execute function weft.sale_row_fixed();

create or replace function weft.quote_signature_fixed() returns trigger language plpgsql set search_path='' as $$
begin
  if tg_op='DELETE' and weft.sale_purge_allows_quote(old.company_id, old.quote_id) then return old; end if;
  raise exception 'signature evidence is immutable' using errcode='42501';
end $$;

-- Patch quote_fixed in place to preserve 0122's electronic signature branch.

create or replace function weft.quote_lines_open() returns trigger language plpgsql set search_path='' as $$
declare state text;
begin
  if tg_op='DELETE' and (weft.sale_purge_allows_quote(old.company_id, old.quote_id)
    or (weft.purpose_engine_active() and weft.quote_unaccepted_erasable(old.company_id, old.quote_id))) then
    return old;
  end if;
  for state in select q.status from weft.quotes q
    where q.id in (old.quote_id, new.quote_id) order by q.id for update
  loop
    if state <> 'draft' then
      raise exception 'only the current draft revision of a quote changes' using errcode='22023';
    end if;
  end loop;
  return case when tg_op='DELETE' then old else new end;
end $$;

create or replace function weft.quote_prints_fixed() returns trigger language plpgsql set search_path='' as $$
begin
  if tg_op='DELETE' then
    if old.published_at is not null
      and not weft.sale_purge_allows_quote(old.company_id, old.quote_id)
      and not (weft.purpose_engine_active() and weft.quote_unaccepted_erasable(old.company_id, old.quote_id)) then
      raise exception 'a published print is kept' using errcode='22023';
    end if;
    return old;
  end if;
  if old.published_at is not null or new.published_at is null
     or (new.company_id, new.id, new.quote_id, new.sha256, new.byte_size, new.language, new.template_version)
        is distinct from
        (old.company_id, old.id, old.quote_id, old.sha256, old.byte_size, old.language, old.template_version) then
    raise exception 'a print never changes' using errcode='22023';
  end if;
  return new;
end $$;

-- Patch shop_check_fixed in place to preserve 0167's supplier-sheet guard.

-- Decision 1 + 3: whether a native sale lineage is still open (evaluated on its
-- canonical representative quote so superseded revisions never look open).
create function weft.sale_open(p_quote uuid) returns boolean
language plpgsql stable set search_path='' as $$
declare tenant uuid:=weft.require_company(); q weft.quotes%rowtype; rep weft.quotes%rowtype;
  ord weft.order_revisions%rowtype; net numeric; total numeric;
begin
  select * into q from weft.quotes where company_id=tenant and id=p_quote;
  if not found then return false; end if;
  select * into rep from weft.quotes
    where company_id=tenant and id=weft.sale_representative(tenant, q.lineage);
  if not found then return false; end if;
  if exists(select from weft.quotes x cross join lateral weft.order_cases(x.id) a
    where x.company_id=tenant and x.lineage=rep.lineage
      and a.state in ('open','assigned','scheduled')) then
    return true;
  end if;
  if weft.balance_state(rep.lineage)='to_verify' then return true; end if;
  net := weft.payment_net(rep.lineage);
  if weft.order_cancelled(rep.id) then
    return net <> 0;
  end if;
  if rep.status <> 'accepted' then
    return net <> 0;
  end if;
  if weft.production_waits(rep.id) then return true; end if;
  select * into ord from weft.order_revisions where company_id=tenant and quote_id=rep.id
    order by revision desc limit 1;
  if not found then return true; end if;
  total := weft.payment_total(ord.document);
  return net <> total;
end $$;
revoke all on function weft.sale_open(uuid) from public;

-- Decision 3: whether an imported sale root is still open (uses indexed chain lookup).
create function weft.imported_sale_open(p_root uuid) returns boolean
language plpgsql stable set search_path='' as $$
declare tenant uuid:=weft.require_company(); rids uuid[]; net numeric; total numeric; cancelled boolean;
begin
  if weft.balance_state(p_root)='to_verify' then return true; end if;
  rids := weft.imported_sale_revisions(p_root);
  if exists(select from weft.after_sales a
    where a.company_id=tenant and a.order_id=any(rids)
      and a.state in ('open','assigned','scheduled')) then
    return true;
  end if;
  net := weft.payment_net(p_root);
  cancelled := exists(select from weft.order_cancellations x
    where x.company_id=tenant and x.sale_root=p_root);
  if cancelled then return net <> 0; end if;
  select (r.payload#>>'{document,money,payableMinor}')::numeric into total
    from weft.sales_revisions r
    where r.company_id=tenant and r.id=any(rids) and r.kind='order'
    order by r.revision desc, r.id desc limit 1;
  if total is not null and net <> total then return true; end if;
  return false;
end $$;
revoke all on function weft.imported_sale_open(uuid) from public;

-- Sales belonging to one contact tree that require owner decision (one item per lineage / root).
-- Includes shared imported quote-only chains and flags delivery_unknown for non-cancelled orders
-- without a completed delivery case.
create function weft.person_sales(people uuid[])
returns table(kind text, record_id uuid, label text, shared boolean, delivery_unknown boolean)
language sql stable set search_path='' as $$
  with native_lineages as (
    select distinct q.lineage from weft.quotes q
    where q.company_id=weft.require_company() and (
      (q.contact_id=any($1) and (q.status='accepted'
        or exists(select from weft.order_revisions o join weft.quotes x on x.company_id=o.company_id and x.id=o.quote_id
          where o.company_id=q.company_id and x.lineage=q.lineage)
        or exists(select from weft.payment_events e where e.company_id=q.company_id and e.lineage=q.lineage)))
      or exists(select from weft.quote_signatures s where s.company_id=q.company_id and s.quote_id=q.id
        and s.signer_id=any($1)))
  ), native_reps as (
    select l.lineage, weft.sale_representative(weft.require_company(), l.lineage) rep_id
    from native_lineages l
  ), imported_seed as (
    select distinct weft.payment_history_root(r.id) root
    from weft.record_subjects s join weft.sales_revisions r
      on r.company_id=s.company_id and r.id=s.record_id
    where s.company_id=weft.require_company() and s.kind='sales_revision' and s.subject_id=any($1)
  ), imported_chains as materialized (
    select isd.root, weft.imported_sale_revisions(isd.root) rids
    from imported_seed isd
  ), imported_roots as materialized (
    select ic.root, ic.rids
    from imported_chains ic
    where exists(select from weft.sales_revisions o
        where o.company_id=weft.require_company() and o.id=any(ic.rids) and o.kind='order')
      or exists(select from weft.payment_events e
        where e.company_id=weft.require_company() and e.lineage=ic.root)
      or exists(select from weft.record_subjects s
        where s.company_id=weft.require_company() and s.kind='sales_revision'
          and s.record_id=any(ic.rids) and not s.subject_id=any($1))
  )
  select 'sale'::text, q.id, coalesce(
      (select o.number from weft.order_revisions o where o.company_id=q.company_id and o.quote_id=q.id order by o.revision desc limit 1),
      q.number),
    (exists(select from weft.quotes x where x.company_id=q.company_id and x.lineage=q.lineage and not x.contact_id=any($1))
      or exists(select from weft.quote_signatures s join weft.quotes x on x.company_id=s.company_id and x.id=s.quote_id
        where s.company_id=q.company_id and x.lineage=q.lineage and not s.signer_id=any($1))
      or exists(select from weft.after_sales a join weft.order_revisions o on o.company_id=a.company_id and o.id=a.order_id
        join weft.quotes x on x.company_id=o.company_id and x.id=o.quote_id
        where a.company_id=q.company_id and x.lineage=q.lineage and not a.contact_id=any($1))
      or exists(select from weft.plugin_sheets sh join weft.record_subjects rs
        on rs.company_id=sh.company_id and rs.kind='plugin' and rs.record_id=sh.id
        join weft.quotes x on x.company_id=sh.company_id and sh.target->>'quote'=x.id::text
        where sh.company_id=q.company_id and x.lineage=q.lineage and not rs.subject_id=any($1))),
    (exists(select from weft.order_revisions o where o.company_id=q.company_id and o.quote_id=q.id)
      and not weft.order_cancelled(q.id)
      and not exists(select from weft.quotes x cross join lateral weft.order_cases(x.id) a
        where x.company_id=q.company_id and x.lineage=q.lineage and a.kind='delivery' and a.state='delivered'))
  from native_reps nr join weft.quotes q on q.company_id=weft.require_company() and q.id=nr.rep_id
  union all
  select 'imported_sale'::text, ir.root, (select coalesce(r.number, r.label) from weft.sales_revisions r
      where r.company_id=weft.require_company() and r.id=any(ir.rids)
      order by (r.kind='order') desc, r.revision desc, r.id desc limit 1),
    (exists(select from weft.record_subjects s
      where s.company_id=weft.require_company() and s.kind='sales_revision'
        and s.record_id=any(ir.rids) and not s.subject_id=any($1))
      or exists(select from weft.after_sales a
        where a.company_id=weft.require_company() and a.order_id=any(ir.rids)
          and not a.contact_id=any($1))),
    (exists(select from weft.sales_revisions o
        where o.company_id=weft.require_company() and o.id=any(ir.rids) and o.kind='order')
      and not exists(select from weft.order_cancellations x
        where x.company_id=weft.require_company() and x.sale_root=ir.root)
      and not exists(select from weft.after_sales a
        where a.company_id=weft.require_company() and a.order_id=any(ir.rids)
          and a.kind='delivery' and a.state='delivered'))
  from imported_roots ir
$$;
revoke all on function weft.person_sales(uuid[]) from public;

-- Current people covered by a sales erasure row: today's merge tree of subject_id
-- plus any contacts recorded in people that have already been erased.
-- Never includes a still-live contact that was unmerged after the request opened.
create function weft.erasure_people(p_erasure weft.purpose_erasures) returns uuid[]
language sql stable set search_path='' as $$
  select array(
    select distinct id from (
      select unnest(weft.purpose_tree($1.subject_id)) id
      union all
      select c.id from weft.contacts c
      where c.company_id=$1.company_id and c.id=any(coalesce($1.people,'{}'))
        and c.erased_at is not null
    ) x order by id
  )
$$;
revoke all on function weft.erasure_people(weft.purpose_erasures) from public;

-- Whether a native or imported sale belongs to at least one contact in p_people
-- (pure ownership check, independent of whether person_sales would collect it).
create function weft.sale_belongs_to(p_kind text, p_record uuid, p_people uuid[]) returns boolean
language sql stable set search_path='' as $$
  select case
    when $1='sale' then exists(
      select from weft.quotes q
      where q.company_id=weft.require_company()
        and q.lineage=(select lineage from weft.quotes where company_id=weft.require_company() and id=$2)
        and (q.contact_id=any($3)
          or exists(select from weft.quote_signatures s
            where s.company_id=q.company_id and s.quote_id=q.id and s.signer_id=any($3))))
    when $1='imported_sale' then exists(
      select from weft.record_subjects rs
      where rs.company_id=weft.require_company() and rs.kind='sales_revision'
        and rs.record_id=any(weft.imported_sale_revisions($2))
        and rs.subject_id=any($3))
    else false
  end
$$;
revoke all on function weft.sale_belongs_to(text,uuid,uuid[]) from public;

-- Collect core purpose_erasures rows (plugin is null) per sale:
-- chooses the contact per sale (preferring the merge survivor recorded in person_rights,
-- otherwise the contact in p_people owning that specific sale), never creates a duplicate
-- item for the same sale within the same merge tree, and reopens done erasures on insert.
create function weft.collect_sales_erasure(root uuid, p_people uuid[], p_replaying boolean default false) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); journal_survivor uuid; canonical uuid;
  eid uuid; inserted integer; s record; reason_code text; existing_eid uuid;
  touched_eids uuid[]:='{}';
begin
  select pr.subject_id into journal_survivor
    from weft.person_rights pr join weft.contacts c
      on c.company_id=pr.company_id and c.id=pr.subject_id
    where pr.company_id=tenant and pr.operation=5 and pr.subject_id=any(p_people)
      and c.merged_into is null
    order by pr.ordinal desc limit 1;
  for s in select * from weft.person_sales(p_people) loop
    select e.id into existing_eid
      from weft.purpose_erasure_items i join weft.purpose_erasures e
        on e.company_id=i.company_id and e.id=i.erasure_id
      where i.company_id=tenant and i.kind=s.kind and i.record_id=s.record_id
        and e.plugin is null and e.purpose='*'
        and (e.subject_id=any(p_people) or weft.erasure_people(e) && p_people)
      limit 1;
    if found then
      update weft.purpose_erasures set people=p_people, updated_at=clock_timestamp()
        where company_id=tenant and id=existing_eid;
      if not (existing_eid=any(touched_eids)) then
        touched_eids := array_append(touched_eids, existing_eid);
      end if;
      continue;
    end if;
    if not p_replaying then
      canonical := root;
    elsif journal_survivor is not null then
      canonical := journal_survivor;
    else
      select coalesce(
        (select c.id from weft.contacts c where c.company_id=tenant and c.id=any(p_people)
          and (
            (s.kind='sale' and (
              exists(select from weft.quotes q where q.company_id=tenant and q.contact_id=c.id
                and q.lineage=(select lineage from weft.quotes where company_id=tenant and id=s.record_id))
              or exists(select from weft.quote_signatures gs join weft.quotes q
                on q.company_id=gs.company_id and q.id=gs.quote_id
                where gs.company_id=tenant and gs.signer_id=c.id
                  and q.lineage=(select lineage from weft.quotes where company_id=tenant and id=s.record_id))))
            or (s.kind='imported_sale' and exists(select from weft.record_subjects rs
              where rs.company_id=tenant and rs.kind='sales_revision'
                and rs.record_id=any(weft.imported_sale_revisions(s.record_id))
                and rs.subject_id=c.id)))
          order by (c.merged_into is null) desc, (c.id=root) desc, c.id limit 1),
        (select c.id from weft.contacts c where c.company_id=tenant and c.id=root and c.merged_into is null),
        (select c.id from weft.contacts c where c.company_id=tenant and c.id=any(p_people)
          and c.merged_into is null order by c.id limit 1),
        root) into canonical;
    end if;
    select id into eid from weft.purpose_erasures
      where company_id=tenant and subject_id=canonical and plugin is null and purpose='*';
    if not found then
      insert into weft.purpose_erasures(company_id,subject_id,plugin,plugin_name,purpose,source,status,people)
        values(tenant,canonical,null,'','*','owner','review',p_people) returning id into eid;
    else
      update weft.purpose_erasures set people=p_people, updated_at=clock_timestamp()
        where company_id=tenant and id=eid;
    end if;
    reason_code := case
      when p_replaying and ((s.kind='sale' and weft.sale_open(s.record_id))
        or (s.kind='imported_sale' and weft.imported_sale_open(s.record_id))) then 'restored_open'
      when s.shared then 'shared'
      when s.delivery_unknown then 'delivery_unknown'
      else 'sales_retention'
    end;
    insert into weft.purpose_erasure_items
      (company_id,erasure_id,kind,record_id,resource,outcome,reason)
      values(tenant,eid,s.kind,s.record_id,s.label,'review',reason_code)
      on conflict (company_id,erasure_id,kind,record_id) do nothing;
    get diagnostics inserted = row_count;
    if inserted > 0 then
      update weft.purpose_erasures set status='review', updated_at=clock_timestamp()
        where company_id=tenant and id=eid and status<>'review';
    end if;
    if not (eid=any(touched_eids)) then
      touched_eids := array_append(touched_eids, eid);
    end if;
  end loop;
  -- Prune stale review items on this person's core sales erasure(s) whose sale no longer
  -- belongs to erasure_people(e) (e.g. after an unmerge while the request was open), then settle.
  -- Skip during journal replay, where p_people is the historical merge group on a pre-merge backup.
  if not p_replaying then
    for eid in
      select e.id from weft.purpose_erasures e
      where e.company_id=tenant and e.plugin is null and e.purpose='*'
        and e.subject_id=any(p_people)
    loop
      update weft.purpose_erasures set people=p_people, updated_at=clock_timestamp()
        where company_id=tenant and id=eid and people is distinct from p_people;
      delete from weft.purpose_erasure_items i
        using weft.purpose_erasures e
        where i.company_id=tenant and i.erasure_id=eid and e.company_id=tenant and e.id=eid
          and i.kind in ('sale','imported_sale') and i.outcome='review'
          and not weft.sale_belongs_to(i.kind, i.record_id, weft.erasure_people(e));
      if not (eid=any(touched_eids)) then
        touched_eids := array_append(touched_eids, eid);
      end if;
    end loop;
  end if;
  foreach eid in array touched_eids loop
    perform weft.purpose_settle(eid);
  end loop;
end $$;
revoke all on function weft.collect_sales_erasure(uuid,uuid[],boolean) from public;

-- Whether a native quote lineage has another live contact (not p_subject and not in p_tree).
create function weft.native_sale_has_other_live(p_company uuid, p_lineage uuid, p_tree uuid[]) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.quotes x join weft.contacts c
      on c.company_id=x.company_id and c.id=x.contact_id
    where x.company_id=p_company and x.lineage=p_lineage and not x.contact_id=any(p_tree) and c.erased_at is null)
  or exists(select from weft.quote_signatures s join weft.quotes x
      on x.company_id=s.company_id and x.id=s.quote_id
    join weft.contacts c on c.company_id=s.company_id and c.id=s.signer_id
    where s.company_id=p_company and x.lineage=p_lineage and not s.signer_id=any(p_tree) and c.erased_at is null)
  or exists(select from weft.after_sales a join weft.order_revisions o
      on o.company_id=a.company_id and o.id=a.order_id
    join weft.quotes x on x.company_id=o.company_id and x.id=o.quote_id
    join weft.contacts c on c.company_id=a.company_id and c.id=a.contact_id
    where a.company_id=p_company and x.lineage=p_lineage and not a.contact_id=any(p_tree) and c.erased_at is null)
  or exists(select from weft.plugin_sheets sh join weft.record_subjects rs
      on rs.company_id=sh.company_id and rs.kind='plugin' and rs.record_id=sh.id
    join weft.contacts c on c.company_id=rs.company_id and c.id=rs.subject_id
    join weft.quotes x on x.company_id=sh.company_id and sh.target->>'quote'=x.id::text
    where sh.company_id=p_company and x.lineage=p_lineage and not rs.subject_id=any(p_tree) and c.erased_at is null)
$$;
revoke all on function weft.native_sale_has_other_live(uuid,uuid,uuid[]) from public;

-- Whether an imported sale chain has another live contact (not in p_tree).
create function weft.imported_sale_has_other_live(p_company uuid, p_root uuid, p_tree uuid[]) returns boolean
language sql stable set search_path='' as $$
  with chain as materialized (select weft.imported_sale_revisions(p_root) rids)
  select exists(select from chain, weft.record_subjects s join weft.contacts c
      on c.company_id=s.company_id and c.id=s.subject_id
    where s.company_id=p_company and s.kind='sales_revision' and s.record_id=any(chain.rids)
      and not s.subject_id=any(p_tree) and c.erased_at is null)
  or exists(select from chain, weft.after_sales a join weft.contacts c
      on c.company_id=a.company_id and c.id=a.contact_id
    where a.company_id=p_company and a.order_id=any(chain.rids)
      and not a.contact_id=any(p_tree) and c.erased_at is null)
$$;
revoke all on function weft.imported_sale_has_other_live(uuid,uuid,uuid[]) from public;

-- Exclude sales_revision from legacy erase_inverse policy (handled by erase_sales_inverse
-- with shared-partner protection).
drop policy erase_inverse on weft.audit_content;
create policy erase_inverse on weft.audit_content for delete using (
  company_id=weft.current_company_id() and exists (
    select from weft.person_rights j join weft.audit_facts f on f.company_id=j.company_id
      where j.company_id=audit_content.company_id and j.operation=1 and j.xmin=pg_current_xact_id()::xid
      and f.id=audit_content.fact_id and (f.target_id=j.subject_id or f.target_id in (
        select id from weft.activities where contact_id=j.subject_id
        union all select id from weft.notes where contact_id=j.subject_id
        union all select id from weft.files where contact_id=j.subject_id
        union all select id from weft.deals where contact_id=j.subject_id
        union all select record_id from weft.record_subjects where subject_id=j.subject_id and kind<>'sales_revision'
      )))
);

-- Allow deleting audit_content for sales targets during person erasure (op=1) ONLY when
-- no other live contact shares that sale, or during an authorized single-sale purge.
create policy erase_sales_inverse on weft.audit_content for delete using (
  company_id=weft.current_company_id() and (
    exists (
      select from weft.person_rights j join weft.audit_facts f on f.company_id=j.company_id
      where j.company_id=audit_content.company_id and j.operation=1 and j.xmin=pg_current_xact_id()::xid
        and f.id=audit_content.fact_id and f.target_id in (
          select q.id from weft.quotes q
           where q.company_id=j.company_id and q.contact_id=j.subject_id
             and not weft.native_sale_has_other_live(j.company_id, q.lineage, weft.erasing_people(j.subject_id))
          union all select o.id from weft.order_revisions o join weft.quotes q
            on q.company_id=o.company_id and q.id=o.quote_id
           where o.company_id=j.company_id and q.contact_id=j.subject_id
             and not weft.native_sale_has_other_live(j.company_id, q.lineage, weft.erasing_people(j.subject_id))
          union all select s.quote_id from weft.quote_signatures s join weft.quotes q
            on q.company_id=s.company_id and q.id=s.quote_id
           where s.company_id=j.company_id and s.signer_id=j.subject_id
             and not weft.native_sale_has_other_live(j.company_id, q.lineage, weft.erasing_people(j.subject_id))
          union all select a.id from weft.after_sales a
           where a.company_id=j.company_id and a.contact_id=j.subject_id
             and (a.order_id is null
               or (not exists(select from weft.order_revisions o join weft.quotes q
                     on q.company_id=o.company_id and q.id=o.quote_id
                     where o.company_id=j.company_id and o.id=a.order_id
                       and weft.native_sale_has_other_live(j.company_id, q.lineage, weft.erasing_people(j.subject_id)))
                 and not exists(select from weft.sales_revisions r
                     where r.company_id=j.company_id and r.id=a.order_id
                       and weft.imported_sale_has_other_live(j.company_id, weft.payment_history_root(r.id), weft.erasing_people(j.subject_id)))))
          union all select r.record_id from weft.record_subjects r
           where r.company_id=j.company_id and r.kind='sales_revision' and r.subject_id=j.subject_id
             and not weft.imported_sale_has_other_live(j.company_id, weft.payment_history_root(r.record_id), weft.erasing_people(j.subject_id))))
    or exists (
      select from weft.purpose_runs r join weft.audit_facts f on f.company_id=r.company_id
      where r.company_id=audit_content.company_id and r.xact=pg_current_xact_id_if_assigned()
        and r.purge_id is not null and f.id=audit_content.fact_id
        and (f.target_id=any(coalesce(r.purge_ids,'{}'))
          or f.target_id in (select a.id from weft.after_sales a
            where a.company_id=r.company_id and a.order_id=any(coalesce(r.purge_ids,'{}')))))
  ));

-- Remove personal audit_content for quotes, orders, after-sales, and imported
-- sales revisions of a person ONLY when no other live contact shares the sale.
create function weft.erase_sales_audit_content(p_subject uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); tree uuid[]:=weft.erasing_people(p_subject);
begin
  delete from weft.audit_content b using weft.audit_facts f
   where b.company_id=tenant and f.company_id=tenant and f.id=b.fact_id
     and f.target_id in (
       select q.id from weft.quotes q
        where q.company_id=tenant and q.contact_id=p_subject
          and not weft.native_sale_has_other_live(tenant, q.lineage, tree)
       union all select o.id from weft.order_revisions o join weft.quotes q
         on q.company_id=o.company_id and q.id=o.quote_id
        where o.company_id=tenant and q.contact_id=p_subject
          and not weft.native_sale_has_other_live(tenant, q.lineage, tree)
       union all select s.quote_id from weft.quote_signatures s join weft.quotes q
         on q.company_id=s.company_id and q.id=s.quote_id
        where s.company_id=tenant and s.signer_id=p_subject
          and not weft.native_sale_has_other_live(tenant, q.lineage, tree)
       union all select a.id from weft.after_sales a
        where a.company_id=tenant and a.contact_id=p_subject
          and (a.order_id is null
            or (not exists(select from weft.order_revisions o join weft.quotes q
                  on q.company_id=o.company_id and q.id=o.quote_id
                  where o.company_id=tenant and o.id=a.order_id
                    and weft.native_sale_has_other_live(tenant, q.lineage, tree))
              and not exists(select from weft.sales_revisions r
                  where r.company_id=tenant and r.id=a.order_id
                    and weft.imported_sale_has_other_live(tenant, weft.payment_history_root(r.id), tree))))
       union all select r.record_id from weft.record_subjects r
        where r.company_id=tenant and r.kind='sales_revision' and r.subject_id=p_subject
          and not weft.imported_sale_has_other_live(tenant, weft.payment_history_root(r.record_id), tree));
end $$;
revoke all on function weft.erase_sales_audit_content(uuid) from public;

-- Erase unaccepted native quotes, unlinked imported quotes, and closed standalone after-sales.
create function weft.erase_unaccepted_sales(p_subject uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); qids uuid[]; rids uuid[]; started boolean;
begin
  qids := array(select q.id from weft.quotes q
    where q.company_id=tenant and q.contact_id=p_subject
      and weft.quote_unaccepted_erasable(tenant, q.id)
    order by q.revision desc, q.id);
  if cardinality(qids) > 0 then
    delete from weft.quote_email_sends where company_id=tenant and quote_id=any(qids);
    delete from weft.quote_signing_requests where company_id=tenant and quote_id=any(qids) and state<>'signed';
    delete from weft.quote_share_downloads where company_id=tenant and share_id in (
      select id from weft.quote_shares where company_id=tenant and quote_id=any(qids));
    with gone as (
      delete from weft.quote_shares where company_id=tenant and quote_id=any(qids) returning asset_id
    ), unbound as (
      delete from weft.record_subjects where company_id=tenant and kind='asset' and record_id in (select asset_id from gone)
    ) delete from weft.private_assets where company_id=tenant and id in (select asset_id from gone);
    delete from weft.quote_share_texts where company_id=tenant and quote_id=any(qids);
    delete from weft.quote_letters where company_id=tenant and quote_id=any(qids);
    delete from weft.plugin_documents where company_id=tenant and quote_id=any(qids);
    with dropped as (
      delete from weft.quote_prints where company_id=tenant and quote_id=any(qids) returning sha256
    ) insert into weft.file_byte_drops(company_id,sha256)
      select distinct tenant, d.sha256 from dropped d
       where not exists(select from weft.files f where f.company_id=tenant and f.sha256=d.sha256)
         and not exists(select from weft.quote_prints p where p.company_id=tenant and p.sha256=d.sha256)
         and not exists(select from weft.quotes q where q.company_id=tenant and q.signed_sha256=d.sha256)
      on conflict do nothing;
    delete from weft.quote_line_facts where company_id=tenant and quote_id=any(qids);
    delete from weft.quote_lines where company_id=tenant and quote_id=any(qids);
    delete from weft.quotes where company_id=tenant and id=any(qids);
  end if;
  -- Orphaned quote_shares whose private asset belongs to this person (e.g. partial restore replay).
  delete from weft.quote_share_downloads where company_id=tenant and share_id in (
    select s.id from weft.quote_shares s join weft.record_subjects rs
      on rs.company_id=s.company_id and rs.kind='asset' and rs.record_id=s.asset_id
    where s.company_id=tenant and rs.subject_id=p_subject);
  delete from weft.quote_shares where company_id=tenant and asset_id in (
    select record_id from weft.record_subjects
     where company_id=tenant and kind='asset' and subject_id=p_subject);
  -- Unlinked imported quote chains with no orders, no payments, and no other subject (indexed).
  with seed as (
    select distinct weft.payment_history_root(r.id) root
    from weft.record_subjects s join weft.sales_revisions r
      on r.company_id=s.company_id and r.id=s.record_id
    where s.company_id=tenant and s.kind='sales_revision' and s.subject_id=p_subject and r.kind='quote'
  ), chains as materialized (
    select sd.root, weft.imported_sale_revisions(sd.root) cids from seed sd
  ), erasable as (
    select unnest(c.cids) rid from chains c
    where not exists(select from weft.sales_revisions o
        where o.company_id=tenant and o.id=any(c.cids) and o.kind='order')
      and not exists(select from weft.payment_events e
        where e.company_id=tenant and e.lineage=c.root)
      and not exists(select from weft.record_subjects rs
        where rs.company_id=tenant and rs.kind='sales_revision'
          and rs.record_id=any(c.cids) and rs.subject_id<>p_subject)
  ) select array_agg(distinct rid order by rid) into rids from erasable;
  if coalesce(cardinality(rids), 0) > 0 then
    started := weft.purpose_engine_begin();
    update weft.purpose_runs set purge_kind='imported_sale', purge_id=rids[1], purge_ids=rids, purge_lineages='{}'
      where company_id=tenant and xact=pg_current_xact_id();
    delete from weft.record_subjects where company_id=tenant and kind='sales_revision' and record_id=any(rids);
    delete from weft.sales_revisions where company_id=tenant and id=any(rids);
    update weft.purpose_runs set purge_kind=null, purge_id=null, purge_ids=null, purge_lineages=null
      where company_id=tenant and xact=pg_current_xact_id();
    perform weft.purpose_engine_end(started);
  end if;
  -- Closed standalone after-sales tickets (or open standalone tickets during backup replay).
  delete from weft.after_sales where company_id=tenant and contact_id=p_subject
    and order_id is null and (state in ('resolved','cancelled') or weft.rights_replaying());
end $$;
revoke all on function weft.erase_unaccepted_sales(uuid) from public;

-- Decision 7 + 8: purge a single kept/reviewed sale strictly inside the current transaction.
-- Refuses if another live contact still owns, signed, has after-sales, or has a plugin sheet on it.
-- If all people are already erased but another request still holds a review/kept item on this sale,
-- detaches only this person's link so the other request stays intact and the last erase destroys the sale.
create function weft.purge_kept_sale(p_item uuid) returns boolean
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); item weft.purpose_erasure_items%rowtype;
  e weft.purpose_erasures%rowtype; tree uuid[]; q weft.quotes%rowtype; qids uuid[];
  oids uuid[]; rids uuid[]; hashes bytea[]; other_hold boolean;
begin
  select * into item from weft.purpose_erasure_items where company_id=tenant and id=p_item;
  if not found or item.kind not in ('sale','imported_sale') then return false; end if;
  select * into e from weft.purpose_erasures where company_id=tenant and id=item.erasure_id;
  tree := weft.erasure_people(e);
  other_hold := exists(
    select from weft.purpose_erasure_items oi
    join weft.purpose_erasures oe on oe.company_id=oi.company_id and oe.id=oi.erasure_id
    where oi.company_id=tenant and oi.kind=item.kind and oi.record_id=item.record_id
      and oi.erasure_id<>item.erasure_id and oi.outcome in ('review','kept')
      and not (weft.erasure_people(oe) && tree));
  if item.kind='sale' then
    select * into q from weft.quotes where company_id=tenant and id=item.record_id;
    if not found then return true; end if;
    if weft.native_sale_has_other_live(tenant, q.lineage, tree) then
      return false;
    end if;
    -- All people are erased, but another request still keeps or reviews this sale:
    -- mark this item erased without destroying the underlying sale until the last request erases.
    if other_hold then
      return true;
    end if;
    qids := array(select id from weft.quotes where company_id=tenant and lineage=q.lineage order by revision desc, id);
    oids := array(select id from weft.order_revisions where company_id=tenant and quote_id=any(qids) order by revision desc, id);
    update weft.purpose_runs
      set purge_kind='sale', purge_id=q.id, purge_ids=qids || oids, purge_lineages=array[q.lineage]
      where company_id=tenant and xact=pg_current_xact_id();
    -- Clear any remaining audit_content for this sale's documents (audit_facts stay).
    delete from weft.audit_content b using weft.audit_facts f
     where b.company_id=tenant and f.company_id=tenant and f.id=b.fact_id
       and (f.target_id=any(qids) or f.target_id=any(oids) or f.target_id in (
         select a.id from weft.after_sales a where a.company_id=tenant and a.order_id=any(oids)));
    hashes := array(select distinct h from (
      select signed_sha256 h from weft.quotes where company_id=tenant and id=any(qids) and signed_sha256 is not null
      union select sha256 h from weft.quote_prints where company_id=tenant and quote_id=any(qids)
    ) x);
    delete from weft.order_document_checks where company_id=tenant and revision_id=any(oids);
    delete from weft.order_delivery where company_id=tenant and revision_id=any(oids);
    delete from weft.order_completions where company_id=tenant and quote_id=any(qids);
    delete from weft.order_shop_checks where company_id=tenant and quote_id=any(qids);
    delete from weft.order_cancellations where company_id=tenant and quote_id=any(qids);
    delete from weft.after_sales where company_id=tenant and order_id=any(oids);
    delete from weft.payment_events where company_id=tenant and lineage=q.lineage;
    delete from weft.order_revisions where company_id=tenant and id=any(oids);
    delete from weft.quote_email_sends where company_id=tenant and quote_id=any(qids);
    delete from weft.quote_share_downloads where company_id=tenant and share_id in (
      select id from weft.quote_shares where company_id=tenant and quote_id=any(qids));
    with gone as (
      delete from weft.quote_shares where company_id=tenant and quote_id=any(qids) returning asset_id
    ), unbound as (
      delete from weft.record_subjects where company_id=tenant and kind='asset' and record_id in (select asset_id from gone)
    ) delete from weft.private_assets where company_id=tenant and id in (select asset_id from gone);
    delete from weft.quote_share_texts where company_id=tenant and quote_id=any(qids);
    delete from weft.quote_letters where company_id=tenant and quote_id=any(qids);
    delete from weft.plugin_documents where company_id=tenant and quote_id=any(qids);
    delete from weft.quote_prints where company_id=tenant and quote_id=any(qids);
    delete from weft.quote_line_facts where company_id=tenant and quote_id=any(qids);
    delete from weft.quote_lines where company_id=tenant and quote_id=any(qids);
    delete from weft.quote_signatures where company_id=tenant and quote_id=any(qids);
    delete from weft.quote_signing_requests where company_id=tenant and quote_id=any(qids);
    delete from weft.quotes where company_id=tenant and id=any(qids);
    if cardinality(hashes) > 0 then
      insert into weft.file_byte_drops(company_id,sha256)
        select distinct tenant, h from unnest(hashes) h
         where not exists(select from weft.files f where f.company_id=tenant and f.sha256=h)
           and not exists(select from weft.quote_prints p where p.company_id=tenant and p.sha256=h)
           and not exists(select from weft.quotes x where x.company_id=tenant and x.signed_sha256=h)
        on conflict do nothing;
    end if;
    update weft.purpose_runs set purge_kind=null, purge_id=null, purge_ids=null, purge_lineages=null
      where company_id=tenant and xact=pg_current_xact_id();
    return true;
  else
    rids := weft.imported_sale_revisions(item.record_id);
    if cardinality(rids)=0 then return true; end if;
    if weft.imported_sale_has_other_live(tenant, item.record_id, tree) then
      return false;
    end if;
    if other_hold then
      -- Detach only this person's subject links while the other request still keeps the sale.
      delete from weft.record_subjects where company_id=tenant and kind='sales_revision'
        and record_id=any(rids) and subject_id=any(tree);
      delete from weft.record_subjects where company_id=tenant and kind='asset'
        and subject_id=any(tree) and record_id in (
          select id from weft.private_assets where company_id=tenant and sales_revision_id=any(rids));
      return true;
    end if;
    update weft.purpose_runs
      set purge_kind='imported_sale', purge_id=item.record_id, purge_ids=rids, purge_lineages=array[item.record_id]
      where company_id=tenant and xact=pg_current_xact_id();
    delete from weft.audit_content b using weft.audit_facts f
     where b.company_id=tenant and f.company_id=tenant and f.id=b.fact_id
       and (f.target_id=any(rids) or f.target_id in (
         select a.id from weft.after_sales a where a.company_id=tenant and a.order_id=any(rids)));
    with gone as (
      delete from weft.private_assets where company_id=tenant and sales_revision_id=any(rids) returning id
    ) delete from weft.record_subjects where company_id=tenant and kind='asset' and record_id in (select id from gone);
    delete from weft.order_cancellations where company_id=tenant and sale_root=item.record_id;
    delete from weft.after_sales where company_id=tenant and order_id=any(rids);
    delete from weft.payment_events where company_id=tenant and lineage=item.record_id;
    delete from weft.record_subjects where company_id=tenant and kind='sales_revision' and record_id=any(rids);
    delete from weft.sales_revisions where company_id=tenant and id=any(rids);
    update weft.purpose_runs set purge_kind=null, purge_id=null, purge_ids=null, purge_lineages=null
      where company_id=tenant and xact=pg_current_xact_id();
    return true;
  end if;
end $$;
revoke all on function weft.purge_kept_sale(uuid) from public;

-- Decision 1 + §3: Owner-only audited view of one kept or under-review sale (2FA verified, site scoped, reason required).
create function weft.retained_sale_view(p_item uuid, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid; item weft.purpose_erasure_items%rowtype;
  e weft.purpose_erasures%rowtype; q weft.quotes%rowtype; rids uuid[]; fact uuid:=gen_random_uuid();
  result jsonb;
begin
  viewer := weft.import_require_owner();
  if length(btrim(coalesce(p_reason,''))) not between 1 and 500 or p_reason ~ '[[:cntrl:]]' then
    raise exception 'reason required' using errcode='22023';
  end if;
  select * into item from weft.purpose_erasure_items
    where company_id=tenant and id=p_item and kind in ('sale','imported_sale')
      and ((outcome='kept' and note is not null) or outcome='review');
  if not found then return null; end if;
  select * into e from weft.purpose_erasures where company_id=tenant and id=item.erasure_id;
  if not weft.purpose_owner_scope(viewer, e.subject_id) then return null; end if;
  if item.kind='sale' then
    select * into q from weft.quotes where company_id=tenant and id=item.record_id;
    if not found then return null; end if;
    result := jsonb_build_object(
      'kind','sale','id',q.id,'number',q.number,'revision',q.revision,'title',q.title,'status',q.status,
      'acceptedAt',q.accepted_at,'signedSha256',case when q.signed_sha256 is not null then encode(q.signed_sha256,'hex') end,
      'signedSize',q.signed_size,'signedType',q.signed_type,
      'note',item.note,'remindOn',item.remind_on,'decidedAt',item.decided_at,
      'orders',coalesce((select jsonb_agg(jsonb_build_object('id',o.id,'number',o.number,'revision',o.revision,
        'document',o.document,'taxSnapshot',o.tax_snapshot,'createdAt',o.created_at) order by o.revision)
        from weft.order_revisions o join weft.quotes x on x.company_id=o.company_id and x.id=o.quote_id
        where o.company_id=tenant and x.lineage=q.lineage),'[]'),
      'documentChecks',coalesce((select jsonb_agg(jsonb_build_object('id',d.id,'revisionId',d.revision_id,
        'checkedAt',d.checked_at,'identifiers',d.identifiers) order by d.checked_at)
        from weft.order_document_checks d join weft.order_revisions o on o.company_id=d.company_id and o.id=d.revision_id
        join weft.quotes x on x.company_id=o.company_id and x.id=o.quote_id
        where d.company_id=tenant and x.lineage=q.lineage),'[]'),
      'signature',(select jsonb_build_object('id',s.id,'number',s.number,'revision',s.revision,'document',s.document,
        'documentDigest',encode(s.document_digest,'hex'),'consentText',s.consent_text,
        'textDigest',encode(s.text_digest,'hex'),'signer',s.signer_name,'phone',s.phone_masked,'signedAt',s.signed_at)
        from weft.quote_signatures s join weft.quotes x on x.company_id=s.company_id and x.id=s.quote_id
        where s.company_id=tenant and x.lineage=q.lineage limit 1),
      'payments',coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'at',p.recorded_at,'kind',p.kind,
        'amount',p.amount::text,'input',p.input) order by p.recorded_at, p.id)
        from weft.payment_events p where p.company_id=tenant and p.lineage=q.lineage),'[]'),
      'cancellation',(select jsonb_build_object('at',x.created_at,'reason',x.reason)
        from weft.order_cancellations x where x.company_id=tenant and x.quote_id=q.id),
      'completions',coalesce((select jsonb_agg(jsonb_build_object('part',c.part,'confirmedBy',c.confirmed_by,
        'confirmedVia',c.confirmed_via,'confirmedOn',c.confirmed_on) order by c.created_at)
        from weft.order_completions c where c.company_id=tenant and c.quote_id=q.id),'[]'),
      'shopChecks',coalesce((select jsonb_agg(jsonb_build_object('checkedAt',c.checked_at,'notes',c.notes)
        order by c.checked_at) from weft.order_shop_checks c where c.company_id=tenant and c.quote_id=q.id),'[]'),
      'afterSales',coalesce((select jsonb_agg(jsonb_build_object('kind',a.kind,'detail',a.detail,'state',a.state,
        'history',a.history) order by a.id) from weft.quotes x cross join lateral weft.order_cases(x.id) a
        where x.company_id=tenant and x.lineage=q.lineage),'[]'));
  else
    rids := weft.imported_sale_revisions(item.record_id);
    result := jsonb_build_object(
      'kind','imported_sale','id',item.record_id,'note',item.note,'remindOn',item.remind_on,'decidedAt',item.decided_at,
      'revisions',coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'kind',r.kind,'number',r.number,
        'label',r.label,'revision',r.revision,'payload',r.payload) order by (r.kind='order'), r.revision, r.id)
        from weft.sales_revisions r where r.company_id=tenant and r.id=any(rids)),'[]'),
      'originals',coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'name',a.display_name,
        'mediaType',a.media_type,'byteSize',octet_length(a.original),'salesRevisionId',a.sales_revision_id,
        'receivedAt',a.received_at) order by a.received_at, a.id)
        from weft.private_assets a where a.company_id=tenant and a.sales_revision_id=any(rids)),'[]'),
      'payments',coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'at',p.recorded_at,'kind',p.kind,
        'amount',p.amount::text,'input',p.input) order by p.recorded_at, p.id)
        from weft.payment_events p where p.company_id=tenant and p.lineage=item.record_id),'[]'),
      'cancellation',(select jsonb_build_object('at',x.created_at,'reason',x.reason)
        from weft.order_cancellations x where x.company_id=tenant and x.sale_root=item.record_id),
      'afterSales',coalesce((select jsonb_agg(jsonb_build_object('kind',a.kind,'detail',a.detail,'state',a.state,
        'history',a.history) order by a.id) from weft.after_sales a
        where a.company_id=tenant and a.order_id=any(rids)),'[]'));
  end if;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.rights.retained_viewed',1,'contact',e.subject_id,'rights',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.rights.retained_viewed',1,'contact',e.subject_id,null);
  perform weft.close_attempt_row(fact);
  return result;
end $$;
revoke all on function weft.retained_sale_view(uuid,text) from public;
grant execute on function weft.retained_sale_view(uuid,text) to weft_business;

-- Update rights_modules: distinguish open orders/after-sales (hard blockers outside replay, Decision 3)
-- from closed sales (handled as one lineage-level review/kept item, Decision 1), and ignore unaccepted quotes (Decision 2).
-- Uses indexed imported_sale_revisions instead of scanning sales_revisions.
create or replace function weft.rights_modules(subject uuid) returns text[]
language sql stable set search_path='' as $$
  with imported_seed as (
    select distinct weft.payment_history_root(r.id) root
    from weft.record_subjects s join weft.sales_revisions r
      on r.company_id=s.company_id and r.id=s.record_id
    where s.company_id=weft.require_company() and s.kind='sales_revision' and s.subject_id=$1
  ), imported_chains as materialized (
    select isd.root, weft.imported_sale_revisions(isd.root) rids
    from imported_seed isd
  )
  select array(select distinct module from (
    select 'merge' module from weft.contacts
      where (merged_into=$1 and not id=any(weft.erasing_people($1)))
        or (id=$1 and not merged_into=any(weft.erasing_people($1)))
    union all select 'openOrder' from (
      select distinct q.lineage from weft.quotes q where q.contact_id=$1
    ) l where not weft.rights_replaying()
      and weft.sale_open(weft.sale_representative(weft.require_company(), l.lineage))
    union all select 'openOrder' from imported_chains ic
      where not weft.rights_replaying() and weft.imported_sale_open(ic.root)
    union all select 'openAfterSales' from weft.after_sales a
      where not weft.rights_replaying() and a.contact_id=$1 and a.state in ('open','assigned','scheduled')
    union all select 'quotes' from weft.quotes q
      where q.contact_id=$1 and not weft.quote_unaccepted_erasable(q.company_id, q.id)
        and not weft.rights_kept($1, weft.sale_representative(q.company_id, q.lineage))
    union all select 'quoteSignatures' from weft.quote_signatures s join weft.quotes q
      on q.company_id=s.company_id and q.id=s.quote_id
      where s.signer_id=$1 and not weft.rights_kept($1, weft.sale_representative(q.company_id, q.lineage))
    union all select 'afterSales' from weft.after_sales a join weft.order_revisions o
      on o.company_id=a.company_id and o.id=a.order_id
      join weft.quotes q on q.company_id=o.company_id and q.id=o.quote_id
      where a.contact_id=$1 and (a.state not in ('open','assigned','scheduled') or weft.rights_replaying())
        and not weft.rights_kept($1, weft.sale_representative(q.company_id, q.lineage))
    union all select 'afterSales' from weft.after_sales a join weft.sales_revisions r
      on r.company_id=a.company_id and r.id=a.order_id
      where a.contact_id=$1 and (a.state not in ('open','assigned','scheduled') or weft.rights_replaying())
        and not weft.rights_kept($1, weft.payment_history_root(r.id))
    union all select 'sales_revision' from imported_chains ic
      where (exists(select from weft.sales_revisions o
            where o.company_id=weft.require_company() and o.id=any(ic.rids) and o.kind='order')
          or exists(select from weft.payment_events e
            where e.company_id=weft.require_company() and e.lineage=ic.root)
          or exists(select from weft.record_subjects s
            where s.company_id=weft.require_company() and s.kind='sales_revision'
              and s.record_id=any(ic.rids) and not s.subject_id=any(weft.erasing_people($1))))
        and not weft.rights_kept($1, ic.root)
    union all select s.kind from weft.record_subjects s where s.subject_id=$1
      and s.kind<>'sales_revision'
      and not (s.kind in ('plugin','asset') and (weft.rights_kept($1,s.record_id)
        or (s.kind='asset' and weft.asset_kept_sale($1,s.record_id))))
      and (s.kind='plugin' and not weft.own_consent_record($1,s.record_id)
        or (s.kind<>'plugin' and weft.rights_shared($1,s.kind,s.record_id)))
    union all select 'plugin' from weft.consent_receipts
      where subject=$1 and not weft.own_consent_record($1,state) and not weft.rights_kept($1,state)
    union all select 'plugin' from weft.plugin_data where contact_id=$1 and not weft.rights_kept($1,id)
    union all select 'automation' from weft.automation_rules where contact_id=$1 and not weft.rights_kept($1,id)
    union all select 'files' from weft.conversation_messages m join weft.files f on f.id=m.attachment_file_id
      join weft.conversation_threads t on t.id=m.thread_id where f.contact_id=$1 and t.contact_id is distinct from $1
    union all select 'asset' from weft.conversation_attachments x
      join weft.conversation_messages m on m.id=x.message_id
      join weft.conversation_threads t on t.id=m.thread_id
      join weft.record_subjects s on s.record_id=x.id and s.kind='asset'
      where (s.subject_id=$1 and t.contact_id is distinct from $1) or (t.contact_id=$1 and s.subject_id<>$1)
    union all select 'purpose' from weft.purpose_holds h
      join weft.purpose_erasure_items i on i.company_id=h.company_id and i.id=h.item_id
      join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
      where e.subject_id=$1 and not weft.rights_kept($1,h.record_id)
  ) holds order by module)
$$;

-- person_blocked: closed sales are handled as review items, not hard pre-blockers.
-- Open orders and open after-sales remain hard blockers outside replay (Decision 3).
create or replace function weft.person_blocked(people uuid[]) returns boolean
language sql stable set search_path='' as $$
  select exists(select from unnest($1) p(id) cross join lateral unnest(weft.rights_modules(p.id)) m
      where m not in ('plugin','automation','asset','purpose','quotes','quoteSignatures','afterSales','sales_revision'))
    or exists(select from weft.consent_receipts where company_id=weft.require_company()
      and responder=any($1) and not subject=any($1))
    or exists(select from weft.purpose_holds h
      join weft.purpose_erasure_items i on i.company_id=h.company_id and i.id=h.item_id
      join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
      where h.company_id=weft.require_company() and e.subject_id=any($1) and e.purpose<>'*')
    or exists(select from weft.record_subjects s
      left join weft.private_assets a on a.company_id=s.company_id and a.id=s.record_id
      where s.company_id=weft.require_company() and s.kind='asset' and s.subject_id=any($1)
        and weft.rights_shared(s.subject_id,'asset',s.record_id)
        and a.purpose is distinct from 'consent' and a.sales_revision_id is null)
    or exists(select from weft.conversation_attachments x
      join weft.conversation_messages m on m.company_id=x.company_id and m.id=x.message_id
      join weft.conversation_threads t on t.company_id=m.company_id and t.id=m.thread_id
      join weft.record_subjects s on s.company_id=x.company_id and s.record_id=x.id and s.kind='asset'
      where x.company_id=weft.require_company()
        and coalesce(s.subject_id=any($1),false)<>coalesce(t.contact_id=any($1),false))
$$;

-- Patch existing functions in place for Decisions 1–9 and all review items.
do $patch$
declare f record; body text; n integer;
begin
  for f in select * from (values
    -- Preserve 0122's signature branch in quote_fixed while allowing single-sale purge DELETE.
    ('quote_fixed()', 1,
      $x$    if old.status = 'accepted' then
      raise exception 'an accepted quote is fixed' using errcode = '22023';
    end if;$x$,
      $x$    if old.status = 'accepted' then
      if tg_op = 'DELETE' and weft.sale_purge_allows_quote(old.company_id, old.id) then
        return old;
      end if;
      raise exception 'an accepted quote is fixed' using errcode = '22023';
    end if;$x$),
    -- Preserve 0167's patch in shop_check_fixed while allowing single-sale purge DELETE.
    ('shop_check_fixed()', 1,
      'if tg_op=''DELETE'' or',
      'if tg_op=''DELETE'' and weft.sale_purge_allows_quote(old.company_id, old.quote_id) then return old; end if;
  if tg_op=''DELETE'' or'),
    -- Do not revoke a sales original (sales_revision_id is not null) while another live person
    -- outside the subject's current merge tree / erasure group is still on it; revoke on the last person.
    ('hold_subject_before_documents(uuid)', 1,
      $x$where s.subject_id=p_subject and s.kind='asset' and s.record_id=a.id);$x$,
      $x$where s.subject_id=p_subject and s.kind='asset' and s.record_id=a.id)
    and (a.sales_revision_id is null or (
      not exists(select from weft.record_subjects s2 join weft.contacts c2
        on c2.company_id=s2.company_id and c2.id=s2.subject_id
        where s2.company_id=tenant and s2.kind='asset' and s2.record_id=a.id
          and not s2.subject_id=any(weft.purpose_tree(p_subject) || weft.erasing_people(p_subject))
          and c2.erased_at is null)
      and not weft.imported_sale_has_other_live(tenant, weft.payment_history_root(a.sales_revision_id),
        weft.purpose_tree(p_subject) || weft.erasing_people(p_subject))));$x$),
    -- Close open quote signing requests immediately on hold_subject (Decision 2).
    ('hold_subject(uuid)', 1,
      'perform weft.quote_email_erase_threads(p_subject);',
      $x$perform weft.quote_sign_end(weft.require_company(), array(
    select r.id from weft.quote_signing_requests r
    where r.company_id=weft.require_company() and r.state='open'
      and (r.signer_id=p_subject or r.quote_id in (
        select q.id from weft.quotes q where q.company_id=weft.require_company() and q.contact_id=p_subject))
    order by r.id), 'erased');
  perform weft.quote_email_erase_threads(p_subject);$x$),
    -- Collect sales review items in person_erase_run (Decision 1).
    ('person_erase_run(uuid,boolean)', 1,
      '    if by_owner then perform weft.purpose_sweep(100); end if;',
      $x$    perform weft.collect_sales_erasure(root, tree, false);
    if by_owner then perform weft.purpose_sweep(100); end if;$x$),
    -- On op=1 replay, collect sales once on canonical root so restore keeps them locked in review (Decision 9).
    ('erase_subject(uuid)', 1,
      '  perform weft.person_unlink(weft.erasing_people(p_subject));',
      $x$  if weft.rights_replaying() then
    perform weft.collect_sales_erasure(p_subject, weft.erasing_people(p_subject), true);
  end if;
  perform weft.person_unlink(weft.erasing_people(p_subject));$x$),
    -- Clear sales audit_content and erase unaccepted quotes / standalone after-sales (Decisions 2 & 6).
    ('erase_subject_before_purpose(uuid)', 1,
      '  perform weft.erase_calendar(p_subject);',
      $x$  perform weft.erase_calendar(p_subject);
  perform weft.erase_sales_audit_content(p_subject);
  perform weft.erase_unaccepted_sales(p_subject);$x$),
    -- Exclude sales_revision from legacy audit_content delete in erase_subject_before_purpose (handled by erase_sales_audit_content).
    ('erase_subject_before_purpose(uuid)', 1,
      'union all select record_id from weft.record_subjects where subject_id=p_subject));',
      $x$union all select record_id from weft.record_subjects where subject_id=p_subject and kind<>'sales_revision'));$x$),
    -- Keep signed originals (private_assets) belonging to retained imported sales (Review #3).
    ('erase_subject_before_purpose(uuid)', 2,
      'and not weft.rights_kept(p_subject,record_id)',
      'and not weft.rights_kept(p_subject,record_id) and not weft.asset_kept_sale(p_subject,record_id)'),
    -- Preserve sales_revision and kept-sale asset record_subjects for retained imported sales.
    ('erase_subject_before_purpose(uuid)', 1,
      $x$and not (kind in ('plugin','asset') and weft.rights_kept(p_subject,record_id));$x$,
      $x$and not (kind in ('plugin','asset') and weft.rights_kept(p_subject,record_id))
        and not (kind='asset' and weft.asset_kept_sale(p_subject,record_id))
        and not (kind='sales_revision' and weft.rights_kept(p_subject,weft.payment_history_root(record_id)));$x$),
    -- Do not flip purpose_erasures.status to 'review' before purge_kept_sale succeeds (Review #12).
    ('decide_purpose_item(uuid,text,text)', 1,
      $x$  if item.outcome='kept' then
    update weft.purpose_erasures set status='review' where company_id=tenant and id=e.id;
  end if;$x$,
      $x$  if item.outcome='kept' and item.kind not in ('sale','imported_sale') then
    update weft.purpose_erasures set status='review' where company_id=tenant and id=e.id;
  end if;$x$),
    -- Refuse erasing or keeping a sale that no longer belongs to this erasure's current people
    -- (e.g. unmerged live contact) or that reopened while a covered contact is still live.
    ('decide_purpose_item(uuid,text,text)', 1,
      '  started := weft.purpose_engine_begin();',
      $x$  if item.kind in ('sale','imported_sale')
    and not weft.sale_belongs_to(item.kind, item.record_id, weft.erasure_people(e)) then
    return false;
  end if;
  if item.kind in ('sale','imported_sale')
    and exists(select from weft.contacts c where c.company_id=tenant
      and c.id=any(weft.erasure_people(e)) and c.erased_at is null)
    and ((item.kind='sale' and weft.sale_open(item.record_id))
      or (item.kind='imported_sale' and weft.imported_sale_open(item.record_id))) then
    return false;
  end if;
  started := weft.purpose_engine_begin();$x$),
    -- Handle sale / imported_sale in decide_purpose_item (Decisions 1, 7, 8 & Review #12).
    ('decide_purpose_item(uuid,text,text)', 1,
      $x$  elsif p_decision='erase' then
    perform weft.purpose_purge(p_item);$x$,
      $x$  elsif p_decision='erase' and item.kind in ('sale','imported_sale') then
    if not weft.purge_kept_sale(p_item) then
      perform weft.purpose_engine_end(started);
      return false;
    end if;
    if item.outcome='kept' then
      update weft.purpose_erasures set status='review' where company_id=tenant and id=e.id;
    end if;
    update weft.purpose_erasure_items set outcome='erased', decided_by=viewer, decided_at=clock_timestamp(),
      updated_at=clock_timestamp() where company_id=tenant and id=p_item;
  elsif p_decision='erase' then
    perform weft.purpose_purge(p_item);$x$),
    -- Review #8 (blind): export of an already-erased contact must not include retained sales or their originals.
    ('person_request(uuid,text)', 1,
      'quote_ids:=array(select q.id from weft.quotes q where q.contact_id=any(visible)',
      'quote_ids:=array(select q.id from weft.quotes q where person.erased_at is null and q.contact_id=any(visible)'),
    ('person_request(uuid,text)', 1,
      'from weft.after_sales a where a.contact_id=any(visible) and a.site_id=any(weft.person_sites(viewer))',
      'from weft.after_sales a where person.erased_at is null and a.contact_id=any(visible) and a.site_id=any(weft.person_sites(viewer))'),
    -- Decision 6: hide erased contacts from all CRM sales readers via smallest common gates.
    ('asset_visible(uuid)', 1,
      'return weft.asset_before_queue(p_asset);',
      $x$if exists(select from weft.private_assets a where a.company_id=weft.require_company()
    and a.id=p_asset and a.sales_revision_id is not null
    and not exists(select from weft.record_subjects s join weft.contacts c
      on c.company_id=s.company_id and c.id=s.subject_id
      where s.company_id=a.company_id and s.kind='asset' and s.record_id=a.id and c.erased_at is null)) then
    return false;
  end if;
  return weft.asset_before_queue(p_asset);$x$),
    ('quote_proposal_place(uuid)', 1,
      'if home.id is null then return null; end if;',
      'if home.id is null or exists(select from weft.contacts c where c.company_id=home.company_id and c.id=home.contact_id and c.erased_at is not null) then return null; end if;'),
    ('quote_print_quote(uuid,uuid)', 1,
      'and c.merged_into is null;',
      'and c.merged_into is null and c.erased_at is null;'),
    ('quotes_for(uuid)', 1,
      'where c.merged_into is null',
      'where c.merged_into is null and c.erased_at is null'),
    ('quote_lines_for(uuid)', 1,
      'where q.id = p_quote and c.merged_into is null;',
      'where q.id = p_quote and c.merged_into is null and c.erased_at is null;'),
    ('quote_accept_allowed(uuid)', 1,
      'and c.merged_into is null',
      'and c.merged_into is null and c.erased_at is null'),
    ('order_view(uuid,uuid)', 1,
      'and c.merged_into is null and weft.grant_covers',
      'and c.merged_into is null and c.erased_at is null and weft.grant_covers'),
    ('orders_for()', 1,
      'and c.merged_into is null',
      'and c.merged_into is null and c.erased_at is null'),
    ('order_production(uuid)', 1,
      'and c.merged_into is null',
      'and c.merged_into is null and c.erased_at is null'),
    ('after_access_rights(uuid,weft.contacts,uuid,boolean,uuid)', 1,
      'and c.merged_into is null',
      'and c.merged_into is null and c.erased_at is null'),
    ('quote_line_offer(uuid,text,jsonb,integer,text,integer,text)', 1,
      'and c.merged_into is null',
      'and c.merged_into is null and c.erased_at is null'),
    ('refunds_due(uuid,jsonb)', 1,
      'and c.merged_into is null',
      'and c.merged_into is null and c.erased_at is null'),
    ('receivables(uuid,jsonb)', 1,
      'from weft.contacts c left join given g on g.id=c.id where c.company_id=tenant',
      'from weft.contacts c left join given g on g.id=c.id where c.company_id=tenant and c.erased_at is null'),
    ('sales_history(uuid,uuid,text,text,integer)', 2,
      'select c.id,c.merged_into,c.assignee,c.site_id',
      'select c.id,c.merged_into,c.assignee,c.site_id,c.erased_at'),
    ('sales_history(uuid,uuid,text,text,integer)', 1,
      'and (p_contact is null or bool_or(id=p_contact and merged_into is null)) from chain) is true',
      'and bool_or(erased_at is null) and (p_contact is null or bool_or(id=p_contact and merged_into is null and erased_at is null)) from chain) is true'),
    ('assistant_plugin_sales_rows(uuid,jsonb,text,integer,integer,uuid[])', 2,
      'where q.company_id=scope_company and c.merged_into is null',
      'where q.company_id=scope_company and c.merged_into is null and c.erased_at is null'),
    ('history_record_fields(uuid,text,uuid,boolean)', 1,
      'where q.id = p_id and (p_merged or c.merged_into is null))',
      'where q.id = p_id and c.erased_at is null and (p_merged or c.merged_into is null))'),
    ('quote_sign_options(uuid)', 1,
      'select * into q from weft.quotes where company_id = tenant and id = p_quote;',
      'select qq.* into q from weft.quotes qq join weft.contacts c on c.company_id=qq.company_id and c.id=qq.contact_id where qq.company_id = tenant and qq.id = p_quote and c.erased_at is null;')
  ) v(name, times, needle, replacement) loop
    body := pg_get_functiondef(('weft.'||f.name)::regprocedure);
    n := (length(body)-length(replace(body,f.needle,'')))/length(f.needle);
    if n<>f.times then raise exception 'Unexpected text in % (expected %, found %): %',f.name,f.times,n,left(f.needle,60); end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;
