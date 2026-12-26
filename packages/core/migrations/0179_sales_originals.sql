-- SPDX-License-Identifier: AGPL-3.0-only
alter table weft.private_assets
  add column sales_revision_id uuid,
  add constraint original_sale foreign key(company_id,sales_revision_id)
    references weft.sales_revisions(company_id,id) on delete set null (sales_revision_id),
  add constraint original_import check (sales_revision_id is null or
    (receipt_id is not null and purpose='operational'));
create index originals_by_revision on weft.private_assets(company_id,sales_revision_id)
  where sales_revision_id is not null;

-- Only erasure of the parent revision can detach the original.
create function weft.original_revision_fixed() returns trigger language plpgsql set search_path='' as $$
begin
  if new.sales_revision_id is distinct from old.sales_revision_id and
    (new.sales_revision_id is not null or exists(select from weft.sales_revisions
      where company_id=old.company_id and id=old.sales_revision_id)) then
    raise exception 'immutable original revision';
  end if;
  return new;
end $$;
revoke all on function weft.original_revision_fixed() from public;
create trigger immutable_original_revision before update of sales_revision_id on weft.private_assets
  for each row execute function weft.original_revision_fixed();

do $patch$
declare c record; body text;
begin
  for c in select * from (values
    ('import_original(text,uuid,bytea,text,text,text,jsonb,bytea)',
$q$  perform weft.disk_admits('upload');$q$,
$q$  if p_row ? 'salesRevisionId' and (p_adapter='private_assets' and p_row->>'purpose'='operational'
      and exists(select from weft.sales_revisions r join weft.import_records i
        on i.company_id=r.company_id and i.target_kind='sales_revision' and i.target_id=r.id
        where r.company_id=tenant and r.id=(p_row->>'salesRevisionId')::uuid and i.source=sess.source
          and r.payload->>'purpose'='operational' and r.payload->'subjects'=p_row->'subjects')) is not true then
    raise exception 'invalid original revision' using errcode='22023';
  end if;
  perform weft.disk_admits('upload');$q$),
    ('import_original(text,uuid,bytea,text,text,text,jsonb,bytea)',
      'receipt_id,author_not_recorded)','receipt_id,author_not_recorded,sales_revision_id)'),
    ('import_original(text,uuid,bytea,text,text,text,jsonb,bytea)',
      'receipt,unsigned);',$q$receipt,unsigned,(p_row->>'salesRevisionId')::uuid);$q$),
    ('person_request(uuid,text)',
$q$'revision',r.revision,'document',weft.sales_payload(r)->'document')$q$,
$q$'revision',r.revision,'document',weft.sales_payload(r)->'document')
      || case when exists(select from weft.private_assets f where f.company_id=tenant
           and f.sales_revision_id=r.id and f.id=any(originals))
         then jsonb_build_object('id',r.id) else '{}'::jsonb end$q$),
    ('person_request(uuid,text)',
$q$'receivedAt',a.received_at,'mediaType',a.media_type)$q$,
$q$'receivedAt',a.received_at,'mediaType',a.media_type)
        || case when a.sales_revision_id=any(historical)
           then jsonb_build_object('salesRevisionId',a.sales_revision_id) else '{}'::jsonb end$q$)
  ) as v(fn,was,now) loop
    body := pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if array_length(string_to_array(body,c.was),1) is distinct from 2 then
      raise exception '% does not contain the text to replace once: %',c.fn,c.was; end if;
    execute replace(body,c.was,c.now);
  end loop;
end $patch$;

create function weft.sales_originals(p_id uuid) returns setof jsonb
language plpgsql volatile security definer set search_path='' as $$
declare tenant uuid := weft.require_company();
begin
  perform weft.require_web_credential();
  if p_id is null or not exists(select from weft.sales_history(p_id,null)) then return; end if;
  return query select jsonb_build_object('id',a.id,'name',a.display_name,'revision',r.revision,
      'date',i.original_created_at,'author',u.name,'authorNotRecorded',a.author_not_recorded)
    from weft.sales_revisions selected
    join weft.sales_revisions r on r.company_id=selected.company_id and r.chain_key=selected.chain_key
    join weft.private_assets a on a.company_id=r.company_id and a.sales_revision_id=r.id
    join weft.import_records i on i.company_id=a.company_id and i.id=a.receipt_id
    left join weft_auth.users u on u.id=i.original_author
    where selected.company_id=tenant and selected.id=p_id
      and a.purpose='operational' and weft.internal_asset(a.id) is true
      and exists(select from weft.sales_history(r.id,null))
    order by r.revision desc,i.original_created_at desc,a.id;
end $$;
revoke all on function weft.sales_originals(uuid) from public;
grant execute on function weft.sales_originals(uuid) to weft_business;
