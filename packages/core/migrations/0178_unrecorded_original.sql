-- SPDX-License-Identifier: AGPL-3.0-only
-- An older system does not always say who produced a file. An original that comes from an import may
-- now declare it, as the documents and the notes do. No original written before changes, and nothing
-- that decides who may open a file, or when, reads the new columns.
alter table weft.private_assets
  add column receipt_id uuid,
  add column author_not_recorded boolean not null default false,
  add constraint private_assets_receipt foreign key (company_id,receipt_id,id)
    references weft.import_records(company_id,id,target_id),
  add constraint private_assets_author_recorded check (not author_not_recorded or receipt_id is not null);
create trigger immutable_original_author before update of author_not_recorded,receipt_id on weft.private_assets
  for each row execute function weft.asset_immutable();

do $patch$
declare c record; body text;
begin
  for c in select * from (values
    ('asset_immutable()',$q$if new.owner_uncertain is distinct from old.owner_uncertain
$q$,$q$if new.owner_uncertain is distinct from old.owner_uncertain
    or (new.author_not_recorded,new.receipt_id) is distinct from (old.author_not_recorded,old.receipt_id)
$q$),
    ('import_original(text,uuid,bytea,text,text,text,jsonb,bytea)',$q$  receipt uuid;
begin$q$,$q$  receipt uuid;
  unsigned boolean;
begin$q$),
    -- Only a file of its own may lack its author: one that came with a message has the author of the message.
    ('import_original(text,uuid,bytea,text,text,text,jsonb,bytea)',$q$or author is null
     or weft.import_person_in_company(tenant,author,null) is not true then$q$,
$q$or (p_adapter is distinct from 'private_assets' and p_row ? 'authorNotRecorded')
     or (not p_row ? 'authorNotRecorded' and weft.import_person_in_company(tenant,author,null) is not true) then$q$),
    -- Before the receipt is read: both forms together are a mistake, also for a row that is already there.
    ('import_original(text,uuid,bytea,text,text,text,jsonb,bytea)',$q$  select * into prior from weft.import_records$q$,
$q$  unsigned := weft.import_unrecorded(p_row,'authorId','authorNotRecorded');
  select * into prior from weft.import_records$q$),
    -- The original names its receipt, so the receipt comes first.
    ('import_original(text,uuid,bytea,text,text,text,jsonb,bytea)',$q$  insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,consent_purpose,bindings,history_plugin,owner_uncertain)
    values(tenant,item,p_row->>'purpose',p_row->>'mediaType',p_row->>'displayName',p_bytes,fingerprint_bytes,
      evidence->>'purpose',links,(evidence->>'historyPlugin')::uuid,coalesce((p_row->>'ownerUncertain')::boolean,false));
$q$,''),
    ('import_original(text,uuid,bytea,text,text,text,jsonb,bytea)',$q$(p_row->>'ownerUncertain')::boolean) returning id into receipt;
$q$,$q$(p_row->>'ownerUncertain')::boolean) returning id into receipt;
  insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,consent_purpose,bindings,history_plugin,owner_uncertain,receipt_id,author_not_recorded)
    values(tenant,item,p_row->>'purpose',p_row->>'mediaType',p_row->>'displayName',p_bytes,fingerprint_bytes,
      evidence->>'purpose',links,(evidence->>'historyPlugin')::uuid,coalesce((p_row->>'ownerUncertain')::boolean,false),receipt,unsigned);
$q$),
    ('consent_options(uuid)',$q$jsonb_build_object('id',a.id,'name',a.display_name)$q$,
$q$jsonb_build_object('id',a.id,'name',a.display_name)
        || case when a.author_not_recorded then '{"authorNotRecorded":true}'::jsonb else '{}' end$q$),
    ('person_request(uuid,text)',$q$'receivedAt',a.received_at,'mediaType',a.media_type)$q$,
$q$'receivedAt',a.received_at,'mediaType',a.media_type)
        || case when a.author_not_recorded then '{"authorNotRecorded":true}'::jsonb else '{}' end$q$)
  ) as v(fn,was,now) loop
    body := pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if array_length(string_to_array(body,c.was),1) is distinct from 2 then
      raise exception '% does not contain the text to replace once: %',c.fn,c.was; end if;
    execute replace(body,c.was,c.now);
  end loop;
  -- A new column of the answer needs a new function: the same body, with the same people who may call it.
  body := pg_get_functiondef('weft.contact_private_assets(uuid)'::regprocedure);
  for c in select * from (values
    ('byte_size integer)','byte_size integer, author_not_recorded boolean)'),
    ('octet_length(a.original)','octet_length(a.original), a.author_not_recorded')
  ) as v(was,now) loop
    if array_length(string_to_array(body,c.was),1) is distinct from 2 then
      raise exception 'contact_private_assets does not contain the text to replace once: %',c.was; end if;
    body := replace(body,c.was,c.now);
  end loop;
  drop function weft.contact_private_assets(uuid);
  execute body;
end $patch$;
revoke all on function weft.contact_private_assets(uuid) from public;
grant execute on function weft.contact_private_assets(uuid) to weft_business;
