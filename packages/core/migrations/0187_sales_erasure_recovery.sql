-- SPDX-License-Identifier: AGPL-3.0-only
-- Sales erasure recovery and expiry reminders:
--   1. Opaque durable trace table weft.sales_erasure_decisions (never stores
--      written notes, contact names, or document numbers; readable only by
--      weft_migrator / security definer functions) so erased decisions survive
--      closure of purpose_erasures and can travel beside recovery-state.
--   2. Offline weft.apply_sales_recovery collects items for open/erased
--      requests, preserves kept decisions that already have a note at the same
--      or newer timestamp, keeps restored_open ahead of restored_kept, re-erases
--      decided sales when allowed, preserves reminded_for, and restores active
--      owner assignee/site on erased contacts with held sales.
--   3. Periodic sweep (called from retain and worker) sends one opaque bell
--      notification ('sales_review_due') to each active owner in scope when a
--      kept sale's review date arrives, resetting if the owner moves the date.
--   4. open_purpose_erasures() exposes 'due' on items whose review date arrived.

alter table weft.purpose_erasure_items add column reminded_for date;

alter table weft.purpose_runs
  drop constraint purpose_runs_purge_kind_check,
  add constraint purpose_runs_purge_kind_check check (purge_kind in ('sale','imported_sale','restore_holder'));

alter table weft.purpose_erasure_items
  drop constraint purpose_erasure_items_reason_check,
  add constraint purpose_erasure_items_reason_check check (reason in (
    'shared','undeclared','value','signers','failed','withdrawal','residue',
    'owner_unknown','sales_retention','restored_open','delivery_unknown','restored_kept'));

-- Durable opaque trace of owner decisions on sales (latest decision wins per
-- company, kind, record_id, subject_id). No runtime role may read or write it directly.
create table weft.sales_erasure_decisions (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  kind text not null check (kind in ('sale','imported_sale')),
  record_id uuid not null,
  subject_id uuid not null,
  outcome text not null check (outcome in ('kept','erased')),
  remind_on date,
  reminded_for date,
  decided_by uuid,
  decided_at timestamptz not null,
  primary key (company_id, id),
  unique (company_id, kind, record_id, subject_id)
);
alter table weft.sales_erasure_decisions enable row level security;
alter table weft.sales_erasure_decisions force row level security;
create policy company_isolation on weft.sales_erasure_decisions
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());
revoke all on table weft.sales_erasure_decisions from public;

-- Backfill existing sales decisions already present in purpose_erasure_items from 0186.
-- Run per company with companies forced RLS briefly lifted, matching 0128/0144/0177.
-- Any kept row whose sale no longer exists becomes erased so backups never see kept+gone.
do $$
declare c uuid; prior text:=current_setting('weft.company_id',true);
begin
  alter table weft.companies no force row level security;
  for c in select id from weft.companies loop
    perform set_config('weft.company_id',c::text,true);
    insert into weft.sales_erasure_decisions
      (company_id, kind, record_id, subject_id, outcome, remind_on, reminded_for, decided_by, decided_at)
    select i.company_id, i.kind, i.record_id, e.subject_id,
      case
        when (i.kind='sale' and not exists(select from weft.quotes q where q.company_id=c and q.id=i.record_id))
          or (i.kind='imported_sale' and not exists(select from weft.sales_revisions r where r.company_id=c and r.id=i.record_id))
        then 'erased'
        when i.outcome='review' and i.reason='restored_kept' then 'kept'
        else i.outcome
      end,
      case
        when (i.kind='sale' and not exists(select from weft.quotes q where q.company_id=c and q.id=i.record_id))
          or (i.kind='imported_sale' and not exists(select from weft.sales_revisions r where r.company_id=c and r.id=i.record_id))
        then null else i.remind_on
      end,
      case
        when (i.kind='sale' and not exists(select from weft.quotes q where q.company_id=c and q.id=i.record_id))
          or (i.kind='imported_sale' and not exists(select from weft.sales_revisions r where r.company_id=c and r.id=i.record_id))
        then null else i.reminded_for
      end,
      i.decided_by, i.decided_at
    from weft.purpose_erasure_items i
    join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
    where e.company_id=c and e.plugin is null and e.purpose='*'
      and i.kind in ('sale','imported_sale')
      and i.decided_at is not null
      and (i.outcome in ('kept','erased') or (i.outcome='review' and i.reason='restored_kept'))
    order by i.decided_at desc, i.id
    on conflict (company_id, kind, record_id, subject_id) do nothing;
  end loop;
  perform set_config('weft.company_id',coalesce(prior,''),true);
  alter table weft.companies force row level security;
end $$;

-- Patch decide_purpose_item, remind_purpose_item, and open_purpose_erasures:
--   - decide_purpose_item: record sales decisions in weft.sales_erasure_decisions
--     before any closure deletes purpose_erasure_items, and clear restored_kept
--     once the owner rewrites the written reason.
--   - remind_purpose_item: reset reminded_for on date change and sync trace.
--   - open_purpose_erasures: expose due (boolean) in the company's time zone.
do $patch$
declare f record; body text; n integer;
begin
  for f in select * from (values
    ('decide_purpose_item(uuid,text,text)', 1,
      $x$    if item.outcome='kept' then
      update weft.purpose_erasures set status='review' where company_id=tenant and id=e.id;
    end if;
    update weft.purpose_erasure_items set outcome='erased', decided_by=viewer, decided_at=clock_timestamp(),
      updated_at=clock_timestamp() where company_id=tenant and id=p_item;$x$,
      $x$    if item.outcome='kept' then
      update weft.purpose_erasures set status='review' where company_id=tenant and id=e.id;
    end if;
    update weft.purpose_erasure_items set outcome='erased', reason=null, note=null,
      remind_on=null, reminded_for=null, resource=null,
      decided_by=viewer, decided_at=clock_timestamp(),
      updated_at=clock_timestamp() where company_id=tenant and id=p_item;
    insert into weft.sales_erasure_decisions
      (company_id,kind,record_id,subject_id,outcome,remind_on,reminded_for,decided_by,decided_at)
    select tenant,item.kind,item.record_id,e.subject_id,'erased',null,null,viewer,
      coalesce((select decided_at from weft.purpose_erasure_items where company_id=tenant and id=p_item),clock_timestamp())
    on conflict (company_id,kind,record_id,subject_id) do update
      set outcome='erased', remind_on=null, reminded_for=null,
        decided_by=excluded.decided_by, decided_at=excluded.decided_at;
    if (item.kind='sale' and not exists(select from weft.quotes where company_id=tenant and id=item.record_id))
      or (item.kind='imported_sale' and not exists(select from weft.sales_revisions where company_id=tenant and id=item.record_id)) then
      update weft.sales_erasure_decisions
        set outcome='erased', remind_on=null, reminded_for=null,
          decided_by=viewer,
          decided_at=coalesce((select decided_at from weft.purpose_erasure_items where company_id=tenant and id=p_item),clock_timestamp())
        where company_id=tenant and kind=item.kind and record_id=item.record_id and outcome='kept';
      update weft.purpose_erasure_items
        set outcome='erased', reason=null, note=null, remind_on=null, reminded_for=null, resource=null,
          decided_by=viewer,
          decided_at=coalesce((select decided_at from weft.purpose_erasure_items where company_id=tenant and id=p_item),clock_timestamp()),
          updated_at=clock_timestamp()
        where company_id=tenant and kind=item.kind and record_id=item.record_id
          and id<>p_item and outcome in ('review','kept');
      perform weft.purpose_settle(oe.id) from (
        select distinct oi.erasure_id as id
        from weft.purpose_erasure_items oi
        join weft.purpose_erasures oe on oe.company_id=oi.company_id and oe.id=oi.erasure_id
        where oi.company_id=tenant and oi.kind=item.kind and oi.record_id=item.record_id
          and oi.id<>p_item and oe.status<>'done'
      ) oe;
      delete from weft.purpose_erasure_items oi
        using weft.purpose_erasures oe, weft.contacts oc
        where oi.company_id=tenant and oi.kind=item.kind and oi.record_id=item.record_id
          and oi.id<>p_item and oi.outcome='erased'
          and oe.company_id=oi.company_id and oe.id=oi.erasure_id
          and oc.company_id=oe.company_id and oc.id=oe.subject_id and oc.erased_at is not null;
      delete from weft.purpose_erasures oe
        using weft.contacts oc
        where oe.company_id=tenant and oe.plugin is null and oe.purpose='*'
          and oe.id<>e.id and oe.status='done'
          and oc.company_id=oe.company_id and oc.id=oe.subject_id and oc.erased_at is not null
          and not exists(select from weft.purpose_erasure_items oi
            where oi.company_id=tenant and oi.erasure_id=oe.id);
    end if;$x$),
    ('decide_purpose_item(uuid,text,text)', 1,
      $x$    update weft.purpose_erasure_items set outcome='kept', note=btrim(p_note), decided_by=viewer,
      decided_at=clock_timestamp(), updated_at=clock_timestamp() where company_id=tenant and id=p_item;$x$,
      $x$    update weft.purpose_erasure_items set outcome='kept', note=btrim(p_note),
      reason=case when reason='restored_kept' then null else reason end,
      decided_by=viewer, decided_at=clock_timestamp(), updated_at=clock_timestamp()
      where company_id=tenant and id=p_item;
    if item.kind in ('sale','imported_sale') then
      insert into weft.sales_erasure_decisions
        (company_id,kind,record_id,subject_id,outcome,remind_on,reminded_for,decided_by,decided_at)
      select tenant,item.kind,item.record_id,e.subject_id,'kept',i.remind_on,i.reminded_for,viewer,i.decided_at
        from weft.purpose_erasure_items i where i.company_id=tenant and i.id=p_item
      on conflict (company_id,kind,record_id,subject_id) do update
        set outcome='kept', remind_on=excluded.remind_on, reminded_for=excluded.reminded_for,
          decided_by=excluded.decided_by, decided_at=excluded.decided_at;
    end if;$x$),
    ('remind_purpose_item(uuid,date)', 1,
      $x$  update weft.purpose_erasure_items i set remind_on=p_on from weft.purpose_erasures e
    where i.company_id=tenant and i.id=p_item and i.outcome='kept' and i.note is not null
      and e.company_id=tenant and e.id=i.erasure_id and weft.purpose_owner_scope(viewer,e.subject_id);
  return found;$x$,
      $x$  update weft.purpose_erasure_items i
    set remind_on=p_on,
      reminded_for=case when i.remind_on is distinct from p_on then null else i.reminded_for end
    from weft.purpose_erasures e
    where i.company_id=tenant and i.id=p_item and i.outcome='kept' and i.note is not null
      and e.company_id=tenant and e.id=i.erasure_id and weft.purpose_owner_scope(viewer,e.subject_id);
  if not found then return false; end if;
  update weft.sales_erasure_decisions d
    set remind_on=i.remind_on, reminded_for=i.reminded_for
    from weft.purpose_erasure_items i
    join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
    where i.company_id=tenant and i.id=p_item and i.kind in ('sale','imported_sale')
      and d.company_id=tenant and d.kind=i.kind and d.record_id=i.record_id and d.subject_id=e.subject_id;
  return true;$x$),
    ('guard_erased()', 1,
      $x$if tg_op='UPDATE' and old.erased_at is not null then raise exception 'erased contact' using errcode='42501'; end if;$x$,
      $x$if tg_op='UPDATE' and old.erased_at is not null then
      if not (exists(select from weft.purpose_runs r where r.company_id=old.company_id
          and r.xact=pg_current_xact_id() and r.purge_kind='restore_holder' and r.purge_id=old.id)
        and (to_jsonb(new)-'assignee'-'site_id')=(to_jsonb(old)-'assignee'-'site_id')) then
        raise exception 'erased contact' using errcode='42501';
      end if;
    end if;
    if tg_op='UPDATE' and old.erased_at is null and new.erased_at is not null
      and new.merged_into is not null and new.merged_into=old.merged_into then
      -- Nested, so an ordinary erase never asks whether a replay is running.
      if exists(select from weft.contacts p where p.company_id=old.company_id
          and p.id=old.merged_into and p.erased_at is not null) then
        if weft.rights_replaying() then return new; end if;
      end if;
    end if;$x$),
    ('open_purpose_erasures()', 1,
      $x$'remind',i.remind_on,$x$,
      $x$'remind',i.remind_on,'due',((i.outcome='kept' or i.reason='restored_kept') and i.remind_on is not null and i.remind_on<=(select (clock_timestamp() at time zone co.time_zone)::date from weft.companies co where co.id=tenant)),$x$),
    ('retained_sale_view(uuid,text)', 1,
      $x$  if not weft.purpose_owner_scope(viewer, e.subject_id) then return null; end if;$x$,
      $x$  if not weft.purpose_owner_scope(viewer, e.subject_id)
    or not weft.sale_belongs_to(item.kind, item.record_id, weft.erasure_people(e)) then return null; end if;$x$),
    ('retained_sale_view(uuid,text)', 1,
      $x$  perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.rights.retained_viewed',1,'contact',e.subject_id,'rights',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.rights.retained_viewed',1,'contact',e.subject_id,null);$x$,
      $x$  with recursive r(id,p,d) as (
    select id,merged_into,0 from weft.contacts where company_id=tenant and id=e.subject_id
    union all
    select c.id,c.merged_into,r.d+1 from weft.contacts c join r on c.id=r.p
    where c.company_id=tenant and r.p is not null and r.d<64
  ) select coalesce((select id from r where p is null limit 1), e.subject_id) into e.subject_id;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.rights.retained_viewed',1,'contact',e.subject_id,'rights',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.rights.retained_viewed',1,'contact',e.subject_id,null);$x$),
    ('collect_sales_erasure(uuid,uuid[],boolean)', 1,
      $x$and (e.subject_id=any(p_people) or weft.erasure_people(e) && p_people)$x$,
      $x$and (e.subject_id=any(p_people)
          or (not p_replaying and weft.erasure_people(e) && p_people)
          or (p_replaying and coalesce(e.people,'{}') && p_people))$x$),
    ('collect_sales_erasure(uuid,uuid[],boolean)', 1,
      $x$      update weft.purpose_erasures set people=p_people, updated_at=clock_timestamp()
        where company_id=tenant and id=eid and people is distinct from p_people;$x$,
      $x$      update weft.purpose_erasures
        set people=p_people, reason=case when reason='merge_check' then null else reason end,
          updated_at=clock_timestamp()
        where company_id=tenant and id=eid and (people is distinct from p_people or reason='merge_check');$x$),
    ('person_blocked(uuid[])', 1,
      $x$and coalesce(s.subject_id=any($1),false)<>coalesce(t.contact_id=any($1),false))$x$,
      $x$and coalesce(s.subject_id=any($1),false)<>coalesce(t.contact_id=any($1),false))
    or (not weft.rights_replaying() and exists(
      select from weft.contacts c
      join weft.contacts top on top.company_id=c.company_id and top.merged_into is null
        and top.id in (select weft.consent_merge_tree(c.id))
      join weft_auth.users u on u.id=top.assignee and u.technical
      where c.company_id=weft.require_company() and c.id=any($1) and c.erased_at is null
        and exists(select from weft.purpose_erasure_items i
          join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
          where e.company_id=c.company_id and e.plugin is null and e.purpose='*'
            and i.kind in ('sale','imported_sale') and i.outcome in ('review','kept')
            and e.subject_id=c.id)))$x$)
  ) v(name, times, needle, replacement) loop
    body := pg_get_functiondef(('weft.'||f.name)::regprocedure);
    n := (length(body)-length(replace(body,f.needle,'')))/length(f.needle);
    if n<>f.times then raise exception 'Unexpected text in %: %',f.name,left(f.needle,60); end if;
    execute replace(body,f.needle,f.replacement);
  end loop;
end $patch$;

-- Destroy one sale (native quote lineage or imported sales chain) and all of its
-- child documents, payments, originals, and personal audit content. Unlocks
-- immutable row triggers strictly for this single sale inside the current transaction.
create function weft.destroy_sale(p_kind text, p_record uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); q weft.quotes%rowtype;
  qids uuid[]; oids uuid[]; rids uuid[]; hashes bytea[];
begin
  if p_kind='sale' then
    select * into q from weft.quotes where company_id=tenant and id=p_record;
    if not found then return; end if;
    qids := array(select id from weft.quotes where company_id=tenant and lineage=q.lineage order by revision desc, id);
    oids := array(select id from weft.order_revisions where company_id=tenant and quote_id=any(qids) order by revision desc, id);
    update weft.purpose_runs
      set purge_kind='sale', purge_id=q.id, purge_ids=qids || oids, purge_lineages=array[q.lineage]
      where company_id=tenant and xact=pg_current_xact_id();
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
  elsif p_kind='imported_sale' then
    rids := weft.imported_sale_revisions(p_record);
    if cardinality(rids)=0 then return; end if;
    update weft.purpose_runs
      set purge_kind='imported_sale', purge_id=p_record, purge_ids=rids, purge_lineages=array[p_record]
      where company_id=tenant and xact=pg_current_xact_id();
    delete from weft.audit_content b using weft.audit_facts f
     where b.company_id=tenant and f.company_id=tenant and f.id=b.fact_id
       and (f.target_id=any(rids) or f.target_id in (
         select a.id from weft.after_sales a where a.company_id=tenant and a.order_id=any(rids)));
    with gone as (
      delete from weft.private_assets where company_id=tenant and sales_revision_id=any(rids) returning id
    ) delete from weft.record_subjects where company_id=tenant and kind='asset' and record_id in (select id from gone);
    delete from weft.order_cancellations where company_id=tenant and sale_root=p_record;
    delete from weft.after_sales where company_id=tenant and order_id=any(rids);
    delete from weft.payment_events where company_id=tenant and lineage=p_record;
    delete from weft.record_subjects where company_id=tenant and kind='sales_revision' and record_id=any(rids);
    delete from weft.sales_revisions where company_id=tenant and id=any(rids);
    update weft.purpose_runs set purge_kind=null, purge_id=null, purge_ids=null, purge_lineages=null
      where company_id=tenant and xact=pg_current_xact_id();
  end if;
end $$;
revoke all on function weft.destroy_sale(text,uuid) from public;

-- Decision logic of purge_kept_sale separated from destroy_sale; ignores stale review
-- items on unmerged erasures while still honouring kept holds.
create or replace function weft.purge_kept_sale(p_item uuid) returns boolean
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); item weft.purpose_erasure_items%rowtype;
  e weft.purpose_erasures%rowtype; tree uuid[]; q weft.quotes%rowtype; rids uuid[]; other_hold boolean;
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
      and not (weft.erasure_people(oe) && tree)
      and (oi.outcome='kept' or weft.sale_belongs_to(oi.kind, oi.record_id, weft.erasure_people(oe))));
  if item.kind='sale' then
    select * into q from weft.quotes where company_id=tenant and id=item.record_id;
    if not found then return true; end if;
    if weft.native_sale_has_other_live(tenant, q.lineage, tree) then return false; end if;
    if other_hold then return true; end if;
  else
    rids := weft.imported_sale_revisions(item.record_id);
    if cardinality(rids)=0 then return true; end if;
    if weft.imported_sale_has_other_live(tenant, item.record_id, tree) then return false; end if;
    if other_hold then
      delete from weft.record_subjects where company_id=tenant and kind='sales_revision'
        and record_id=any(rids) and subject_id=any(tree);
      delete from weft.record_subjects where company_id=tenant and kind='asset'
        and subject_id=any(tree) and record_id in (
          select id from weft.private_assets where company_id=tenant and sales_revision_id=any(rids));
      return true;
    end if;
  end if;
  perform weft.destroy_sale(item.kind, item.record_id);
  return true;
end $$;
revoke all on function weft.purge_kept_sale(uuid) from public;

-- Confirmed people for a subject during recovery:
--   - With live groups: confirmed names (existing erasure people or latest op=1/5
--     op=10/11 names) still in the same live merge group as p_subject, plus already-erased contacts.
--   - Without live groups (older snapshot): p_subject alone plus already-erased contacts.
create function weft.recovery_confirmed_people(p_subject uuid, p_groups jsonb) returns uuid[]
language plpgsql stable set search_path='' as $$
declare tenant uuid:=weft.require_company();
  entry_id uuid; n10_ord bigint; stop_ord bigint; named uuid[];
  live_root text;
begin
  if p_groups is null or jsonb_typeof(p_groups)<>'object' then
    return array(
      select distinct u from (
        select p_subject u
        union
        select c.id u from unnest(weft.purpose_tree(p_subject)) t(id)
          join weft.contacts c on c.company_id=tenant and c.id=t.id where c.erased_at is not null
        union
        select c.id u from weft.purpose_erasures er
          cross join lateral unnest(coalesce(er.people,'{}')) t(id)
          join weft.contacts c on c.company_id=tenant and c.id=t.id
          where er.company_id=tenant and er.purpose='*' and er.subject_id=p_subject and c.erased_at is not null
      ) q order by 1
    );
  end if;
  live_root := p_groups->>p_subject::text;
  select pr.id into entry_id
    from weft.person_rights pr
    where pr.company_id=tenant and pr.subject_id=p_subject and pr.operation in (1, 5)
    order by pr.ordinal desc limit 1;
  if entry_id is not null then
    select pr.ordinal into n10_ord
      from weft.person_rights pr
      where pr.company_id=tenant and pr.operation=10 and pr.subject_id=entry_id
      order by pr.ordinal desc limit 1;
    if n10_ord is not null then
      select min(pr.ordinal) into stop_ord
        from weft.person_rights pr
        where pr.company_id=tenant and pr.ordinal>n10_ord and pr.operation<>11;
      select array_agg(distinct pr.subject_id order by pr.subject_id) into named
        from weft.person_rights pr
        where pr.company_id=tenant and pr.operation=11
          and pr.ordinal>n10_ord and (stop_ord is null or pr.ordinal<stop_ord);
    end if;
  end if;
  return array(
    select distinct u from (
      select cand.id u from (
        select p_subject id
        union
        select unnest(coalesce(named,'{}')) id
        union
        select unnest(coalesce(er.people,'{}')) id
          from weft.purpose_erasures er
          where er.company_id=tenant and er.purpose='*'
            and (er.subject_id=p_subject or p_subject=any(coalesce(er.people,'{}')))
      ) cand
      left join weft.contacts c on c.company_id=tenant and c.id=cand.id
      where cand.id=p_subject
        or c.erased_at is not null
        or (p_groups->>cand.id::text)=p_subject::text
      union
      select c.id u from unnest(weft.purpose_tree(p_subject)) t(id)
        join weft.contacts c on c.company_id=tenant and c.id=t.id where c.erased_at is not null
    ) q order by 1
  );
end $$;
revoke all on function weft.recovery_confirmed_people(uuid,jsonb) from public;

-- Apply owner decisions and live merge groups carried beside recovery-state during offline restore,
-- prune stale review items skipped during replay, and report blocked/custody counts.
-- Called only by weft_migrator inside applySalesDecisions after replayRights and applyState.
create function weft.apply_sales_recovery(p_sales jsonb)
returns table(kept integer, erased integer, held integer, unapplied integer, custody integer, custody_merged integer, unmerge integer, remerge integer)
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); p record; rec record; k record;
  item weft.purpose_erasure_items%rowtype; e weft.purpose_erasures%rowtype;
  started boolean; touched uuid[]:='{}'; eid uuid; rids uuid[]; tree uuid[];
  other_item boolean; sale_exists boolean; sale_locked boolean; sale_visible boolean;
  v_decisions jsonb := case when p_sales is not null and jsonb_typeof(p_sales)='object'
    then p_sales->'decisions' end;
  v_groups jsonb := case when p_sales is not null and jsonb_typeof(p_sales)='object'
    then p_sales->'groups' end;
  has_decisions boolean := v_decisions is not null and jsonb_typeof(v_decisions)='array'
    and jsonb_array_length(v_decisions)>0;
  updated_items integer;
  n_kept integer:=0; n_erased integer:=0; n_held integer:=0; n_unapplied integer:=0;
  n_custody integer:=0; n_custody_merged integer:=0; n_unmerge integer:=0; n_remerge integer:=0;
begin
  perform weft.lock_team(tenant);

  -- Rule 1: Reconcile confirmed people on every open whole-person erasure against live merge
  -- groups (or shrink to subject + erased when groups are absent), winning over stale copy people.
  for rec in
    select er.id, er.subject_id
    from weft.purpose_erasures er
    join weft.contacts s on s.company_id=er.company_id and s.id=er.subject_id
    where er.company_id=tenant and er.purpose='*' and s.erased_at is null
    order by er.id
  loop
    tree := weft.recovery_confirmed_people(rec.subject_id, v_groups);
    update weft.purpose_erasures set people=tree, updated_at=clock_timestamp()
      where company_id=tenant and id=rec.id and people is distinct from tree;
  end loop;

  if has_decisions then
    for rec in
      select distinct c.id
      from jsonb_to_recordset(v_decisions) as x(subject uuid)
      join weft.contacts c on c.company_id=tenant and c.id=x.subject
      where c.erased_at is not null
        or weft.rights_pending(c.id)
        or exists(select from weft.purpose_erasures er
          where er.company_id=tenant and er.plugin is null and er.purpose='*'
            and (er.subject_id=c.id or c.id=any(coalesce(er.people,'{}'))))
      order by c.id
    loop
      tree := weft.recovery_confirmed_people(rec.id, v_groups);
      perform weft.collect_sales_erasure(rec.id, tree, true);
    end loop;
  end if;

  started := weft.purpose_engine_begin();
  if has_decisions then
    for p in
      select * from jsonb_to_recordset(v_decisions) as x(
        item uuid, kind text, subject uuid, outcome text, gone boolean,
        remind_on date, reminded_for date, decided_by uuid, decided_at timestamptz,
        assignee uuid, site uuid)
      order by (x.outcome='erased'), x.subject, x.kind, x.item
    loop
      insert into weft.sales_erasure_decisions
        (company_id,kind,record_id,subject_id,outcome,remind_on,reminded_for,decided_by,decided_at)
      values (tenant,p.kind,p.item,p.subject,p.outcome,p.remind_on,p.reminded_for,
        (select u.id from weft_auth.users u where u.id=p.decided_by),p.decided_at)
      on conflict (company_id,kind,record_id,subject_id) do update
        set outcome=excluded.outcome, remind_on=excluded.remind_on,
          reminded_for=excluded.reminded_for, decided_by=excluded.decided_by,
          decided_at=excluded.decided_at
        where weft.sales_erasure_decisions.decided_at <= excluded.decided_at;

      -- Rule 3: A sale that is gone in the live installation is always destroyed from the copy,
      -- even when its contact is alive with no open request or no item names it.
      if p.outcome='erased' and coalesce(p.gone, false) then
        if exists(select from weft.purpose_erasure_items ci
          where ci.company_id=tenant and ci.kind=p.kind and ci.record_id=p.item
            and ci.decided_at is not null and ci.decided_at > p.decided_at) then
          continue;
        end if;
        sale_exists := (p.kind='sale' and exists(select from weft.quotes where company_id=tenant and id=p.item))
          or (p.kind='imported_sale' and exists(select from weft.sales_revisions where company_id=tenant and id=p.item));
        perform weft.destroy_sale(p.kind, p.item);
        updated_items := 0;
        for eid in
          update weft.purpose_erasure_items i
            set outcome='erased', reason=null, note=null, remind_on=null, reminded_for=null, resource=null,
              decided_by=(select u.id from weft_auth.users u where u.id=p.decided_by),
              decided_at=p.decided_at, updated_at=clock_timestamp()
            where i.company_id=tenant and i.kind=p.kind and i.record_id=p.item
              and i.outcome in ('review','kept')
            returning i.erasure_id
        loop
          updated_items := updated_items + 1;
          if not (eid=any(touched)) then touched := array_append(touched, eid); end if;
        end loop;
        if sale_exists or updated_items > 0 then n_erased := n_erased + 1; end if;
        continue;
      end if;

      select i.* into item
        from weft.purpose_erasure_items i
        join weft.purpose_erasures er on er.company_id=i.company_id and er.id=i.erasure_id
        where i.company_id=tenant and er.plugin is null and er.purpose='*'
          and i.kind=p.kind and i.record_id=p.item and i.outcome in ('review','kept')
          and (er.subject_id=p.subject or p.subject=any(coalesce(er.people,'{}'))
            or (er.people is null and p.subject=any(weft.purpose_tree(er.subject_id))))
        order by (er.subject_id=p.subject) desc, i.id
        limit 1
        for update of i;
      if not found then
        if weft.sale_belongs_to(p.kind, p.item, weft.purpose_tree(p.subject)) then
          sale_locked := exists(select from weft.purpose_erasure_items li
            join weft.purpose_erasures le on le.company_id=li.company_id and le.id=li.erasure_id
            where li.company_id=tenant and le.plugin is null and le.purpose='*'
              and li.kind=p.kind and li.record_id=p.item and li.outcome in ('review','kept')
              and weft.sale_belongs_to(li.kind, li.record_id, weft.erasure_people(le)));
          sale_visible := not sale_locked and exists(
            select from weft.contacts c where c.company_id=tenant and c.id=p.subject
              and c.erased_at is null and not weft.rights_pending(c.id));
          if sale_visible then n_unapplied := n_unapplied + 1;
          else n_held := n_held + 1; end if;
        end if;
        continue;
      end if;
      select * into e from weft.purpose_erasures
        where company_id=tenant and id=item.erasure_id for update;
      if not weft.sale_belongs_to(item.kind, item.record_id, weft.erasure_people(e)) then
        sale_exists := (item.kind='sale' and exists(select from weft.quotes where company_id=tenant and id=item.record_id))
          or (item.kind='imported_sale' and exists(select from weft.sales_revisions where company_id=tenant and id=item.record_id));
        if sale_exists then
          sale_locked := exists(select from weft.purpose_erasure_items li
            join weft.purpose_erasures le on le.company_id=li.company_id and le.id=li.erasure_id
            where li.company_id=tenant and le.plugin is null and le.purpose='*'
              and li.kind=item.kind and li.record_id=item.record_id and li.outcome in ('review','kept')
              and weft.sale_belongs_to(li.kind, li.record_id, weft.erasure_people(le)));
          sale_visible := not sale_locked and (
            (item.kind='sale' and exists(
              select from weft.quotes q join weft.contacts c
                on c.company_id=q.company_id and c.id=q.contact_id
              where q.company_id=tenant and q.id=item.record_id
                and c.erased_at is null and not weft.rights_pending(c.id)))
            or (item.kind='imported_sale' and exists(
              select from weft.record_subjects s join weft.contacts c
                on c.company_id=s.company_id and c.id=s.subject_id
              where s.company_id=tenant and s.kind='sales_revision'
                and s.record_id=any(weft.imported_sale_revisions(item.record_id))
                and c.erased_at is null and not weft.rights_pending(c.id))));
          if sale_visible then n_unapplied := n_unapplied + 1;
          else n_held := n_held + 1; end if;
        end if;
        continue;
      end if;
      if item.decided_at is not null and item.decided_at > p.decided_at then continue; end if;
      if p.outcome='kept' and item.outcome='kept' and item.note is not null
        and item.decided_at is not null and item.decided_at = p.decided_at then
        if item.remind_on is distinct from p.remind_on
          or (p.reminded_for is not null and item.reminded_for is distinct from p.reminded_for
            and p.reminded_for = p.remind_on) then
          update weft.purpose_erasure_items
            set remind_on=p.remind_on, reminded_for=p.reminded_for, updated_at=clock_timestamp()
            where company_id=tenant and id=item.id;
        end if;
        continue;
      end if;
      if p.outcome='kept' then
        update weft.purpose_erasure_items
          set outcome='review',
            reason=case when item.reason='restored_open' then 'restored_open' else 'restored_kept' end,
            remind_on=p.remind_on, reminded_for=p.reminded_for, note=null,
            decided_by=(select u.id from weft_auth.users u where u.id=p.decided_by),
            decided_at=p.decided_at, updated_at=clock_timestamp()
          where company_id=tenant and id=item.id;
        update weft.purpose_erasures set status='review', updated_at=clock_timestamp()
          where company_id=tenant and id=e.id and status<>'review';
        n_kept := n_kept + 1;
      elsif p.outcome='erased' then
        -- gone=false: the sale still lives in the live installation for another person;
        -- never destroy it, detach p.subject only when another subject remains.
        rids := case when item.kind='imported_sale' then weft.imported_sale_revisions(item.record_id) else null end;
        if item.kind='imported_sale' and exists(
          select from weft.record_subjects
          where company_id=tenant and kind='sales_revision'
            and record_id=any(rids) and subject_id<>p.subject
        ) then
          delete from weft.record_subjects
            where company_id=tenant and kind='sales_revision'
              and record_id=any(rids) and subject_id=p.subject;
          delete from weft.record_subjects
            where company_id=tenant and kind='asset' and subject_id=p.subject
              and record_id in (select id from weft.private_assets
                where company_id=tenant and sales_revision_id=any(rids));
          other_item := exists(
            select from weft.purpose_erasure_items oi
            join weft.purpose_erasures oe on oe.company_id=oi.company_id and oe.id=oi.erasure_id
            where oi.company_id=tenant and oe.plugin is null and oe.purpose='*'
              and oi.kind=item.kind and oi.record_id=item.record_id
              and oi.id<>item.id and oi.outcome in ('review','kept')
          );
          if e.subject_id=p.subject and other_item then
            update weft.purpose_erasure_items
              set outcome='erased', reason=null, note=null, remind_on=null, reminded_for=null, resource=null,
                decided_by=(select u.id from weft_auth.users u where u.id=p.decided_by),
                decided_at=p.decided_at, updated_at=clock_timestamp()
              where company_id=tenant and id=item.id;
            if not (e.id=any(touched)) then touched := array_append(touched, e.id); end if;
            n_erased := n_erased + 1;
          else
            n_held := n_held + 1;
          end if;
        else
          select o.remind_on, o.reminded_for into k
            from jsonb_to_recordset(v_decisions) as o(
              item uuid, kind text, subject uuid, outcome text,
              remind_on date, reminded_for date, decided_at timestamptz)
            where o.kind=p.kind and o.item=p.item and o.subject<>p.subject and o.outcome='kept'
            order by o.decided_at desc limit 1;
          if not found then
            select d.remind_on, d.reminded_for into k
              from weft.sales_erasure_decisions d
              where d.company_id=tenant and d.kind=p.kind and d.record_id=p.item
                and d.subject_id<>p.subject and d.outcome='kept'
              order by d.decided_at desc limit 1;
          end if;
          if item.outcome='review' then
            update weft.purpose_erasure_items
              set reason=case when item.reason='restored_open' then 'restored_open' else 'restored_kept' end,
                remind_on=coalesce(k.remind_on, item.remind_on),
                reminded_for=coalesce(k.reminded_for, item.reminded_for),
                updated_at=clock_timestamp()
              where company_id=tenant and id=item.id;
          end if;
          n_held := n_held + 1;
        end if;
      end if;
    end loop;

    foreach eid in array touched loop
      perform weft.purpose_settle(eid);
      if exists(select from weft.purpose_erasures er
          join weft.contacts c on c.company_id=er.company_id and c.id=er.subject_id
          where er.company_id=tenant and er.id=eid and c.erased_at is not null) then
        delete from weft.purpose_erasure_items
          where company_id=tenant and erasure_id=eid and outcome='erased';
        delete from weft.purpose_erasures er
          where er.company_id=tenant and er.id=eid and er.status='done'
            and not exists(select from weft.purpose_erasure_items i
              where i.company_id=tenant and i.erasure_id=eid);
      end if;
    end loop;
  end if;

  -- Prune stale review items whose sale no longer belongs to erasure_people(pe),
  -- then settle/close empty erasures. Never removes kept items with a written reason.
  for eid in
    select distinct pe.id
    from weft.purpose_erasure_items i
    join weft.purpose_erasures pe on pe.company_id=i.company_id and pe.id=i.erasure_id
    where i.company_id=tenant and pe.plugin is null and pe.purpose='*'
      and i.kind in ('sale','imported_sale') and i.outcome='review'
      and not weft.sale_belongs_to(i.kind, i.record_id, weft.erasure_people(pe))
    order by pe.id
  loop
    delete from weft.purpose_erasure_items i
      using weft.purpose_erasures pe
      where i.company_id=tenant and i.erasure_id=eid and pe.company_id=tenant and pe.id=eid
        and i.kind in ('sale','imported_sale') and i.outcome='review'
        and not weft.sale_belongs_to(i.kind, i.record_id, weft.erasure_people(pe));
    perform weft.purpose_settle(eid);
    if exists(select from weft.purpose_erasures er
        join weft.contacts c on c.company_id=er.company_id and c.id=er.subject_id
        where er.company_id=tenant and er.id=eid and c.erased_at is not null) then
      delete from weft.purpose_erasure_items
        where company_id=tenant and erasure_id=eid and outcome='erased';
      delete from weft.purpose_erasures er
        where er.company_id=tenant and er.id=eid and er.status='done'
          and not exists(select from weft.purpose_erasure_items i
            where i.company_id=tenant and i.erasure_id=eid);
    end if;
  end loop;

  if has_decisions then
    -- Rule 2: Restore assignee and site ONLY on the decision subject (carried only when
    -- already erased in live), even if still open in this copy. Never touch a merge root or another person.
    for rec in
      select distinct on (x.subject) x.subject, x.assignee, x.site, c.erased_at
      from jsonb_to_recordset(v_decisions) as x(subject uuid, assignee uuid, site uuid, decided_at timestamptz)
      join weft.contacts c on c.company_id=tenant and c.id=x.subject
      where x.assignee is not null and x.site is not null
        and exists(select from weft.purpose_erasure_items i
          join weft.purpose_erasures er on er.company_id=i.company_id and er.id=i.erasure_id
          where er.company_id=tenant and er.plugin is null and er.purpose='*'
            and er.subject_id=c.id and i.kind in ('sale','imported_sale')
            and i.outcome in ('review','kept'))
      order by x.subject, x.decided_at desc
    loop
      if exists(select from weft_auth.users u where u.id=rec.assignee and not u.technical
          and (u.deactivated_at is null or u.deactivated_at is not distinct from 'infinity'::timestamptz))
        and exists(select from weft.sites s where s.company_id=tenant and s.id=rec.site) then
        if rec.erased_at is not null then
          update weft.purpose_runs set purge_kind='restore_holder', purge_id=rec.subject
            where company_id=tenant and xact=pg_current_xact_id();
        end if;
        update weft.contacts set assignee=rec.assignee, site_id=rec.site
          where company_id=tenant and id=rec.subject
            and (assignee is distinct from rec.assignee or site_id is distinct from rec.site);
        if rec.erased_at is not null then
          update weft.purpose_runs set purge_kind=null, purge_id=null
            where company_id=tenant and xact=pg_current_xact_id();
        end if;
      end if;
    end loop;
  end if;

  -- Count request subjects with held sales whose holder is the technical holder, matching
  -- person_blocked: split unmerged subjects (assign directly) from merged subjects (unmerge first).
  with recursive held_subjects(subject_id) as (
    select distinct er.subject_id
    from weft.purpose_erasure_items i
    join weft.purpose_erasures er on er.company_id=i.company_id and er.id=i.erasure_id
    where er.company_id=tenant and er.plugin is null and er.purpose='*'
      and i.kind in ('sale','imported_sale') and i.outcome in ('review','kept')
  ), roots(subject_id, id, p, d) as (
    select c.id, c.id, c.merged_into, 0
    from weft.contacts c join held_subjects h on h.subject_id=c.id
    where c.company_id=tenant
    union all
    select r.subject_id, c.id, c.merged_into, r.d+1
    from weft.contacts c join roots r on c.id=r.p
    where c.company_id=tenant and r.p is not null and r.d<64
  )
  select
    count(distinct r.subject_id) filter (where own.merged_into is null and uo.technical)::integer,
    count(distinct r.subject_id) filter (where own.merged_into is not null and (uo.technical or ur.technical))::integer
  into n_custody, n_custody_merged
  from roots r
  join weft.contacts root on root.company_id=tenant and root.id=r.id
  join weft_auth.users ur on ur.id=root.assignee
  join weft.contacts own on own.company_id=tenant and own.id=r.subject_id
  join weft_auth.users uo on uo.id=own.assignee
  where r.p is null;

  -- Any subject still open in live (latest op in (1,5) is 5, never erased) keeps its
  -- core sales erasure in review (merge_check) so sweep or rewrites never auto-finish
  -- it ahead of live; explicit resolve clears merge_check.
  update weft.purpose_erasures er
    set status='review', reason='merge_check', updated_at=clock_timestamp()
    from weft.contacts s
    where er.company_id=tenant and er.plugin is null and er.purpose='*'
      and s.company_id=er.company_id and s.id=er.subject_id and s.erased_at is null
      and er.reason is null and er.note is null
      and (select pr.operation from weft.person_rights pr
        where pr.company_id=tenant and pr.subject_id=s.id and pr.operation in (1, 5)
        order by pr.ordinal desc limit 1) = 5;

  -- Count open erasure requests blocked because this copy still has an unconfirmed
  -- living contact merged with the subject (either direction).
  select count(distinct s.id)::integer into n_unmerge
    from weft.contacts s
    left join weft.purpose_erasures er
      on er.company_id=s.company_id and er.subject_id=s.id
        and er.plugin is null and er.purpose='*'
    cross join lateral (
      select coalesce(er.people, weft.recovery_confirmed_people(s.id, v_groups)) as confirmed
    ) g
    where s.company_id=tenant
      and s.erased_at is null
      and weft.rights_pending(s.id)
      and (
        exists(
          select from unnest(weft.purpose_tree(s.id)) t(id)
          join weft.contacts c on c.company_id=tenant and c.id=t.id
          where c.erased_at is null and not t.id=any(g.confirmed)
        )
        or (
          s.merged_into is not null
          and not s.merged_into=any(g.confirmed)
          and exists(select from weft.contacts pc
            where pc.company_id=tenant and pc.id=s.merged_into and pc.erased_at is null)
        )
      );

  -- Count living contacts that in live share the merge group of an open erasure subject
  -- but are not below that subject in this older copy.
  select count(distinct c.id)::integer into n_remerge
    from weft.contacts s
    left join weft.purpose_erasures er
      on er.company_id=s.company_id and er.subject_id=s.id
        and er.plugin is null and er.purpose='*'
    cross join lateral (
      select coalesce(v_groups->>s.id::text, s.id::text) as live_root
    ) lr
    cross join lateral unnest(
      coalesce(er.people, weft.recovery_confirmed_people(s.id, v_groups))
        || case when v_groups is not null and jsonb_typeof(v_groups)='object' then
          array(select gg.key::uuid from jsonb_each_text(v_groups) gg where gg.value=lr.live_root)
        else '{}'::uuid[] end
    ) conf(id)
    join weft.contacts c on c.company_id=tenant and c.id=conf.id
    where s.company_id=tenant
      and s.erased_at is null
      and weft.rights_pending(s.id)
      and c.id <> s.id
      and c.erased_at is null
      and v_groups is not null and jsonb_typeof(v_groups)='object'
      and (v_groups->>c.id::text) = lr.live_root
      -- The live root above the subject is not part of its request. A contact above the
      -- subject in this copy, but below it in live, is.
      and c.id::text <> lr.live_root
      and not c.id = any(weft.purpose_tree(s.id))
      and not (lr.live_root <> s.id::text and c.id in (select weft.consent_merge_tree(s.id)));

  perform weft.purpose_engine_end(started);
  return query select n_kept, n_erased, n_held, n_unapplied, n_custody, n_custody_merged, n_unmerge, n_remerge;
end $$;
revoke all on function weft.apply_sales_recovery(jsonb) from public;

-- Opaque bell notification when a kept sale reaches its owner-set review date.
do $$
declare body text := pg_get_constraintdef((select oid from pg_constraint
    where conname = 'notifications_kind' and conrelid = 'weft.notifications'::regclass));
begin
  if strpos(body, '''web_booking''::text') = 0 then raise exception 'missing notice kinds'; end if;
  alter table weft.notifications drop constraint notifications_kind;
  execute 'alter table weft.notifications add constraint notifications_kind '
    || replace(body, '''web_booking''::text', '''web_booking''::text, ''sales_review_due''::text');
end $$;

alter function weft.notification_visible(uuid,weft.notifications) rename to notification_visible_before_sales_review;
create function weft.notification_visible(p_person uuid,p_notification weft.notifications)
returns boolean language sql stable set search_path='' as $$
  select case when p_notification.kind='sales_review_due' then
    p_person=p_notification.recipient
    and exists(select from weft.user_roles ur join weft.roles r
      on r.company_id=ur.company_id and r.id=ur.role_id and r.ready_key='owner'
      where ur.company_id=p_notification.company_id and ur.user_id=p_person)
    and exists(select from weft.purpose_erasure_items i join weft.purpose_erasures e
      on e.company_id=i.company_id and e.id=i.erasure_id
      where i.company_id=p_notification.company_id and i.id=p_notification.subject_id
        and i.kind in ('sale','imported_sale') and i.outcome='kept'
        and weft.purpose_owner_scope(p_person, e.subject_id))
  else weft.notification_visible_before_sales_review(p_person,p_notification) end
$$;
revoke all on function weft.notification_visible(uuid,weft.notifications) from public;

alter function weft.notification_view(uuid,weft.notifications) rename to notification_view_before_sales_review;
create function weft.notification_view(p_person uuid,p_notification weft.notifications)
returns jsonb language sql stable set search_path='' as $$
  select case when p_notification.kind='sales_review_due' then
    jsonb_build_object('id',p_notification.id,'kind',p_notification.kind,
      'createdAt',p_notification.created_at,'read',p_notification.read_at is not null)
  else weft.notification_view_before_sales_review(p_person,p_notification) end
  where weft.notification_visible(p_person,p_notification)
$$;
revoke all on function weft.notification_view(uuid,weft.notifications) from public;

-- Periodic pass (called from retain and worker): notify every active owner who can
-- decide on a kept sale whose review date has arrived. Never erases anything.
create function weft.sweep_sales_review_reminders() returns integer
language plpgsql volatile security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); today date; item record; person uuid;
  sent integer:=0; notified boolean;
begin
  perform weft.lock_team(tenant);
  select (clock_timestamp() at time zone time_zone)::date into today
    from weft.companies where id=tenant;
  if today is null then return 0; end if;
  for item in
    select i.id, i.kind, i.record_id, i.remind_on, e.subject_id
    from weft.purpose_erasure_items i
    join weft.purpose_erasures e on e.company_id=i.company_id and e.id=i.erasure_id
    where i.company_id=tenant
      and e.plugin is null and e.purpose='*'
      and i.kind in ('sale','imported_sale')
      and i.outcome='kept'
      and i.remind_on is not null
      and i.remind_on <= today
      and i.reminded_for is distinct from i.remind_on
    order by i.remind_on, i.id
    for update of i skip locked
  loop
    notified := false;
    for person in
      select distinct u.id
      from weft_auth.users u
      join weft.user_roles ur on ur.company_id=tenant and ur.user_id=u.id
      join weft.roles r on r.company_id=tenant and r.id=ur.role_id and r.ready_key='owner'
      where u.deactivated_at is null
        and weft.purpose_owner_scope(u.id, item.subject_id)
      order by u.id
    loop
      perform weft.notification_person_lock(tenant, person);
      insert into weft.notifications(company_id,id,recipient,kind,subject_id,in_bell,emailed)
        values(tenant,gen_random_uuid(),person,'sales_review_due',item.id,true,false);
      delete from weft.notifications where company_id=tenant and id in (
        select n.id from weft.notifications n where n.company_id=tenant and n.recipient=person
        order by n.created_at desc, n.id desc offset (weft.notification_limits()->>'stored')::int);
      sent := sent + 1;
      notified := true;
    end loop;
    if notified then
      update weft.purpose_erasure_items set reminded_for=item.remind_on
        where company_id=tenant and id=item.id;
      update weft.sales_erasure_decisions set reminded_for=item.remind_on
        where company_id=tenant and kind=item.kind and record_id=item.record_id
          and subject_id=item.subject_id;
    end if;
  end loop;
  return sent;
end $$;
revoke all on function weft.sweep_sales_review_reminders() from public;
grant execute on function weft.sweep_sales_review_reminders() to weft_jobs;
