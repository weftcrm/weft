-- SPDX-License-Identifier: AGPL-3.0-only
-- A subject link says who brought the original. It need not identify its owner.
alter table weft.private_assets add column owner_uncertain boolean not null default false;
-- Null preserves omission on old receipts and on imports from earlier exports.
alter table weft.import_records add column owner_uncertain boolean;
create index uncertain_originals on weft.private_assets(company_id,consent_purpose) where owner_uncertain;
alter table weft.purpose_erasure_items drop constraint purpose_erasure_items_reason_check,
  add constraint purpose_erasure_items_reason_check check (reason in
    ('shared','undeclared','value','signers','failed','withdrawal','residue','owner_unknown'));

create trigger immutable_original_owner before update of owner_uncertain on weft.private_assets
  for each row execute function weft.asset_immutable();

create function weft.original_matches(a weft.private_assets, e weft.purpose_erasures)
returns boolean language sql stable set search_path='' as $$
  select (a.history_plugin=e.plugin or exists(select from jsonb_each(a.bindings) b
          join weft.plugin_company_records st on st.company_id=a.company_id and st.id::text=b.value->>'state'
          where st.plugin=e.plugin))
        and exists(select from weft.record_subjects s where s.company_id=a.company_id and s.kind='asset'
          and s.record_id=a.id and s.subject_id=any(weft.purpose_tree(e.subject_id)))
$$;
revoke all on function weft.original_matches(weft.private_assets,weft.purpose_erasures) from public;

-- Close links in the withdrawal transaction, including during restore. A keep
-- answers only one withdrawal. Reopen its item before the next sweep starts.
create function weft.queue_uncertain_originals() returns trigger
language plpgsql set search_path='' as $$
begin
  with closed as (
    update weft.private_assets a set link_hash=null, expires_at=null, history_viewer=null
      where a.company_id=new.company_id and a.owner_uncertain and a.consent_purpose=new.purpose
        and weft.original_matches(a,new)
      returning a.id)
  insert into weft.purpose_erasure_items(company_id,erasure_id,kind,record_id,outcome)
    select new.company_id,new.id,'original',id,'pending' from closed where new.status in ('queued','running')
    on conflict (company_id,erasure_id,kind,record_id) do update
      set outcome='pending',reason=null,note=null,decided_by=null,decided_at=null,updated_at=clock_timestamp();
  return new;
end $$;
revoke all on function weft.queue_uncertain_originals() from public;
create trigger queue_uncertain_originals after insert or update on weft.purpose_erasures
  for each row when (new.status<>'done') execute function weft.queue_uncertain_originals();

create function weft.original_waits(item uuid) returns boolean language sql stable set search_path='' as $$
  select exists(select from weft.purpose_erasure_items i where i.company_id=weft.require_company()
    and i.kind='original' and i.record_id=$1 and i.outcome in ('pending','review'))
  -- Whole-erasure reviews can open without a sweep or an item. A written
  -- decision settles that question independently of individual item reviews.
  or exists(select from weft.private_assets a join weft.purpose_erasures e
    on e.company_id=a.company_id and e.purpose=a.consent_purpose
    where a.company_id=weft.require_company() and a.id=$1 and a.owner_uncertain
      and e.status='review' and e.reason is not null and e.note is null and weft.original_matches(a,e))
$$;
revoke all on function weft.original_waits(uuid) from public;

-- A keep grants manual access only, even after fresh consent.
create function weft.original_kept(item uuid) returns boolean language sql stable set search_path='' as $$
  select exists(select from weft.purpose_erasure_items i where i.company_id=weft.require_company()
    and i.kind='original' and i.record_id=$1 and i.outcome='kept')
$$;
revoke all on function weft.original_kept(uuid) from public;

-- A host proof belongs to the receipt subject, even when a representative
-- answered. A copied receipt must never authenticate another proof.
create function weft.receipt_cut(c weft.plugin_company_records, entry jsonb, tree uuid[], evidence jsonb, p_purpose text)
returns jsonb language plpgsql stable set search_path='' as $$
declare person uuid; path text[];
begin
  if entry->>'erase' is distinct from 'record' or not (c.value ? 'receipt') then return null; end if;
  select r.subject into person from weft.consent_receipts r
    join weft.plugin_company_records st on st.company_id=r.company_id and st.id=r.state
    cross join lateral (select convert_from(r.body,'UTF8')::jsonb body) ticket
    where r.company_id=c.company_id and st.plugin=c.plugin and r.proof=c.id
      and r.id::text=c.value->>'receipt' and encode(r.digest,'hex')=c.value->>'sha256'
      and c.value->>'format'='application/json'
      and st.resource=evidence->>'state'
      and st.value->>(evidence#>>'{fields,proofRef}')=c.record_key
      and st.value->>(evidence#>>'{fields,purpose}')=p_purpose
      and ticket.body->>'purpose'=p_purpose and ticket.body->>'session'=r.id::text
      and ticket.body->>'subject'=r.subject::text and ticket.body->>'responder'=r.responder::text
      and weft.purpose_subjects(st.id)=array[r.subject]
      and r.subject=any(weft.purpose_subjects(c.id));
  path := string_to_array(entry->>'owner','.');
  if person is null or not person=any(tree) or (path is not null and c.value #> path is not null
      and c.value #> path is distinct from to_jsonb(person)) then
    return '{"whole":"hold","review":"shared"}';
  end if;
  return '{"whole":"erase"}';
end $$;
revoke all on function weft.receipt_cut(weft.plugin_company_records,jsonb,uuid[],jsonb,text) from public;

-- Patch the installed definitions so the existing credential, team lock,
-- signing and access checks stay in place. The receipt already hashes p_row.
do $migration$
declare f record; definition text;
begin
  for f in select * from (values
    ('asset_immutable', 'if (new.company_id', 'if new.owner_uncertain is distinct from old.owner_uncertain
    or (new.company_id'),
    ('import_original', 'if (octet_length(p_bytes)>0)', $new$if p_row ? 'ownerUncertain' and
    (jsonb_typeof(p_row->'ownerUncertain') <> 'boolean' or p_adapter is distinct from 'private_assets'
      or p_row->>'purpose' is distinct from 'consent' or jsonb_typeof(evidence) is distinct from 'object') then
    raise exception 'invalid asset import' using errcode='22023';
  end if;
  if (octet_length(p_bytes)>0)$new$),
    ('import_original', 'bindings,history_plugin)', 'bindings,history_plugin,owner_uncertain)'),
    ('import_original', $old$(evidence->>'historyPlugin')::uuid);$old$,
      $new$(evidence->>'historyPlugin')::uuid,coalesce((p_row->>'ownerUncertain')::boolean,false));$new$),
    ('import_original', 'original_author,original_created_at)', 'original_author,original_created_at,owner_uncertain)'),
    ('import_original', 'author,instant) returning id into receipt',
      $new$author,instant,(p_row->>'ownerUncertain')::boolean) returning id into receipt$new$),
    ('import_original', $old$'receiptId',prior.id);$old$,
      $new$'receiptId',prior.id)||jsonb_strip_nulls(jsonb_build_object('ownerUncertain',prior.owner_uncertain));$new$),
    ('import_original', $old$'receiptId',receipt);$old$,
      $new$'receiptId',receipt)||jsonb_strip_nulls(jsonb_build_object('ownerUncertain',p_row->'ownerUncertain'));$new$),
    -- An evidence withdrawal precedes collection. Do not revoke permanently
    -- or delete these bytes before the review can see them.
    ('withdraw_before_documents', 'revoked_at=coalesce(a.revoked_at,clock_timestamp())',
      'revoked_at=case when health and a.owner_uncertain then a.revoked_at else coalesce(a.revoked_at,clock_timestamp()) end'),
    ('withdraw_before_documents', 'delete from weft.private_assets a where a.company_id=tenant',
      'delete from weft.private_assets a where a.company_id=tenant and not a.owner_uncertain'),
    ('purpose_drop_file', 'a.id=p_file and s.subject_id', 'a.id=p_file and not a.owner_uncertain and s.subject_id'),
    ('purpose_item_apply', $old$elsif item.kind='original' then$old$,
      $new$elsif item.kind='original' then
    if exists(select from weft.private_assets where company_id=tenant and id=item.record_id and owner_uncertain) then
      perform weft.purpose_item_done(p_item,'review','owner_unknown');
      return;
    end if;$new$),
    ('purpose_item_apply', $old$perform weft.purpose_apply_value(p_item, 'company'$old$,
      $new$if c.resource=snap#>>'{evidence,proof}' then
      cut := coalesce(weft.receipt_cut(c,weft.purpose_entry(snap,c.resource),tree,snap->'evidence',e.purpose),cut);
    end if;
    perform weft.purpose_apply_value(p_item, 'company'$new$),
    ('asset_visible', 'if exists(select from weft.conversation_attachments',
      'if weft.original_waits(p_asset) or weft.original_kept(p_asset) then return false; end if;
 if exists(select from weft.conversation_attachments'),
    ('person_request', 'and h.revoked_at is null', 'and not weft.original_waits(h.id) and not weft.original_kept(h.id) and h.revoked_at is null'),
    -- Keep restores assigned web access only. It never restores consent,
    -- a bearer, an ended subject link or an independently revoked original.
    ('internal_asset', 'if weft.asset_visible(item)', $new$if weft.original_waits(item) then return false; end if;
  if weft.asset_visible(item)$new$),
    ('internal_asset', $old$and h.status in ('yes','declared')$old$,
      $new$and (h.status in ('yes','declared') or (a.owner_uncertain and not weft.consent_pending(c.id)
        and weft.original_kept(a.id)))$new$),
    ('internal_asset', 'and a.history_plugin is not null', 'and (a.history_plugin is not null or a.owner_uncertain)')
  ) v(name,needle,replacement) loop
    select pg_get_functiondef(p.oid) into strict definition from pg_proc p
      where p.pronamespace='weft'::regnamespace and p.proname=f.name;
    if strpos(definition,f.needle)=0 then raise exception 'Missing % in %',f.needle,f.name; end if;
    execute replace(definition,f.needle,f.replacement);
  end loop;
end $migration$;
