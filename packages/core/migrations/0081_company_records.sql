-- SPDX-License-Identifier: AGPL-3.0-only
-- Keep shared values out of the global settings, search and undo paths.
create table weft.plugin_company_records (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  plugin uuid not null,
  resource text not null,
  record_key text not null,
  label text not null,
  value jsonb not null,
  version integer not null default 1,
  unique (company_id,id),
  unique (company_id,plugin,resource,record_key),
  foreign key (company_id,plugin) references weft.plugins(company_id,id) on delete cascade
);
alter table weft.plugin_company_records enable row level security;
alter table weft.plugin_company_records force row level security;
create policy company_records_tenant on weft.plugin_company_records
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

create function weft.cleanup_company_links() returns trigger language plpgsql set search_path='' as $$
begin
  delete from weft.record_subjects where company_id=old.company_id and kind='plugin' and record_id=old.id;
  return old;
end $$;
revoke all on function weft.cleanup_company_links() from public;
create trigger company_links after delete on weft.plugin_company_records
  for each row execute function weft.cleanup_company_links();

alter function weft.plugin_card_shape(jsonb) rename to plugin_card_base_shape;
create function weft.plugin_card_shape(p_card jsonb) returns boolean language plpgsql immutable set search_path='' as $$
declare
  types jsonb := p_card#>'{data,adds,companyRecordTypes}';
begin
  if not weft.plugin_card_base_shape(p_card) then return false; end if;
  if types is null then return true; end if;
  if jsonb_typeof(types)<>'array' then return false; end if;
  return jsonb_array_length(types)<=64 and not exists (
    select from jsonb_array_elements(types) t
    where jsonb_typeof(t)<>'string' or (p_card#>'{data,adds,recordTypes}') ? (t#>>'{}')
      or (p_card#>'{data,search}') ? (t#>>'{}'));
end $$;
revoke all on function weft.plugin_card_shape(jsonb) from public;

create or replace function weft.plugin_records_declared(p_card jsonb) returns boolean
language sql stable set search_path='' as $$
  select exists (select from jsonb_array_elements(p_card#>'{data,grants}') g
    where ((p_card#>'{data,adds,recordTypes}') ? (g->>'resource')
        or (p_card#>'{data,adds,companyRecordTypes}') ? (g->>'resource'))
      and g->>'op' in ('read','create','update') and jsonb_typeof(g->'fields')='array')
$$;

create function weft.company_declared(card jsonb, resource text, op text, fields text[]) returns boolean
language sql stable set search_path='' as $$
  select weft.plugin_record_declared(jsonb_set(card,'{data,adds,recordTypes}',
    card#>'{data,adds,companyRecordTypes}'),resource,op,fields) is true
$$;
revoke all on function weft.company_declared(jsonb,text,text,text[]) from public;

create function weft.company_contact_allowed(viewer uuid,c weft.contacts,restricted boolean,writing boolean)
returns boolean language sql stable set search_path='' as $$
  select (not restricted or c.assignee=viewer)
    and 'notes'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
    and (not writing or weft.grant_covers(viewer,'contact','update',array['notes'],c.id,array[c.site_id],c.assignee))
$$;
revoke all on function weft.company_contact_allowed(uuid,weft.contacts,boolean,boolean) from public;

-- Keep the original subject for unmerge. Every hop of one path must pass
-- the notes, site and assignment checks before its survivor can confer access.
create function weft.company_link(viewer uuid,item uuid,writing boolean) returns uuid
language sql stable set search_path='' as $$
  with recursive links(id,restricted) as (
    select s.subject_id,s.restricted from weft.record_subjects s
      where s.company_id=weft.require_company() and s.kind='plugin' and s.record_id=item
    union
    select c.merged_into,l.restricted from links l join weft.contacts c on c.id=l.id
      where c.company_id=weft.require_company() and c.merged_into is not null
        and weft.company_contact_allowed(viewer,c,l.restricted,writing)
  )
  select c.id from links l join weft.contacts c on c.id=l.id
    where c.company_id=weft.require_company() and c.merged_into is null
      and weft.company_contact_allowed(viewer,c,l.restricted,writing)
    order by c.id limit 1
$$;
revoke all on function weft.company_link(uuid,uuid,boolean) from public;

create function weft.company_record(p_token bytea,p_plugin text,p_target uuid,p_op text,p_resource text,
  p_key text,p_read text[],p_fields jsonb,p_version integer,p_receipt uuid) returns jsonb
language plpgsql volatile set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid;
  ctx weft.plugin_contexts%rowtype;
  card weft.plugins%rowtype;
  item weft.plugin_company_records%rowtype;
  needed text[];
  linked uuid;
  fact uuid := gen_random_uuid();
  action_name text;
begin
  if p_op <> 'read' then perform weft.lock_team(tenant); end if;
  viewer := weft.require_web_credential();
  select * into card from weft.plugins p where p.company_id=tenant and p.plugin_id=p_plugin and p.state='enabled' for share;
  if not found or ((card.manifest#>'{data,adds,companyRecordTypes}') ? p_resource) is not true then
    return '{"status":"denied"}';
  end if;
  ctx := weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_target,clock_timestamp());
  if ctx.id is null then return '{"status":"denied"}'; end if;
  if (p_key ~ '^[a-z0-9][a-z0-9_-]{0,62}$') is not true or p_receipt is not null then
    return '{"status":"invalid"}';
  end if;
  if p_op='read' and p_read is not null then
    needed := p_read;
    if cardinality(needed) not between 1 and 4 or array_ndims(needed)<>1 or array_lower(needed,1)<>1
      or (select count(distinct f) from unnest(needed) f)<>cardinality(needed)
      or not needed <@ array['record_key','version','label','value']
      then return '{"status":"invalid"}'; end if;
  elsif p_op in ('create','update') and jsonb_typeof(p_fields)='object' then
    needed := array(select jsonb_object_keys(p_fields));
    if (p_fields ? 'label' and (jsonb_typeof(p_fields->'label')<>'string' or octet_length(p_fields->>'label') not between 1 and 256))
      or pg_column_size(p_fields->'value')>16384 then return '{"status":"invalid"}'; end if;
    if p_op='create' then
      if p_version is not null or cardinality(needed)<>3 or not needed <@ array['label','value','policy']
        then return '{"status":"invalid"}'; end if;
      needed := array['record_key','label','value'];
      -- A write-only grant must not double as an existence probe.
      if not exists (select from jsonb_array_elements(card.manifest#>'{data,grants}') g
          where g->>'resource'=p_resource and g->>'op'='read'
            and (g->'fields') ?| array['record_key','label','value','version']) then
        return '{"status":"denied"}';
      end if;
    elsif p_version is null or p_version<1 or cardinality(needed)=0 or not needed <@ array['label','value']
      then return '{"status":"invalid"}'; end if;
  else return '{"status":"invalid"}';
  end if;
  if not weft.company_declared(card.manifest,p_resource,p_op,needed) then return '{"status":"denied"}'; end if;
  update weft.plugin_contexts set calls_used=calls_used+1
    where id=ctx.id and calls_used<16 and expires_at>clock_timestamp();
  if not found then return '{"status":"budget_exceeded"}'; end if;

  if p_op='read' then
    select d.* into item from weft.plugin_company_records d where d.company_id=tenant and d.plugin=card.id
      and d.resource=p_resource and d.record_key=p_key and weft.company_link(viewer,d.id,false) is not null;
    if not found then return '{"status":"denied"}'; end if;
    return jsonb_build_object('status','ok','record',
      (select jsonb_object_agg(key,value) from jsonb_each(to_jsonb(item)) where key=any(needed)));
  end if;
  select * into item from weft.plugin_company_records d where d.company_id=tenant and d.plugin=card.id
    and d.resource=p_resource and d.record_key=p_key for update;
  if found then
    linked := weft.company_link(viewer,item.id,true);
    if linked is null then return '{"status":"denied"}'; end if;
    if p_op='create' then return '{"status":"record_exists"}'; end if;
    if item.version<>p_version then
      return jsonb_build_object('status','version_conflict','current_version',item.version);
    end if;
    update weft.plugin_company_records set label=coalesce(p_fields->>'label',item.label),
      value=coalesce(p_fields->'value',item.value), version=item.version+1
      where id=item.id returning * into item;
    action_name := 'core.plugin.record.updated';
  elsif p_op='create' then
    begin
      insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value)
        values(tenant,card.id,p_resource,p_key,p_fields->>'label',p_fields->'value') returning * into item;
      perform weft.bind_subjects('plugin',item.id,ctx.target,p_fields->'policy');
    exception when data_exception or insufficient_privilege or unique_violation then
      return '{"status":"denied"}';
    end;
    linked := ctx.target;
    action_name := 'core.plugin.record.created';
  else return '{"status":"denied"}';
  end if;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web',action_name,1,'contact',linked,'plugin_actions',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web',action_name,1,'contact',linked,
    jsonb_build_object('installation',card.id,'record_id',item.id,'version',item.version));
  perform weft.close_attempt_row(fact);
  return jsonb_build_object('status','saved','record_key',p_key,'version',item.version,'fact_id',fact);
end $$;
revoke all on function weft.company_record(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid) from public;
-- Route only opted-in resources. The contact functions remain private.
alter function weft.plugin_record_read(bytea,text,uuid,text,text,text[]) rename to contact_record_read;
revoke all on function weft.contact_record_read(bytea,text,uuid,text,text,text[]) from weft_business;
create function weft.plugin_record_read(p_token bytea,p_plugin text,p_target uuid,p_resource text,p_record_key text,p_fields text[])
returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  if exists (select from weft.plugins p where p.plugin_id=p_plugin
      and (p.manifest#>'{data,adds,companyRecordTypes}') ? p_resource) then
    return weft.company_record($1,$2,$3,'read',$4,$5,$6,null,null,null);
  end if;
  return weft.contact_record_read($1,$2,$3,$4,$5,$6);
end $$;
revoke all on function weft.plugin_record_read(bytea,text,uuid,text,text,text[]) from public;
grant execute on function weft.plugin_record_read(bytea,text,uuid,text,text,text[]) to weft_business;

alter function weft.plugin_record_write(bytea,text,uuid,text,text,text,jsonb,integer,uuid) rename to contact_record_write;
revoke all on function weft.contact_record_write(bytea,text,uuid,text,text,text,jsonb,integer,uuid) from weft_business;
create function weft.plugin_record_write(p_token bytea,p_plugin text,p_target uuid,p_op text,p_resource text,p_record_key text,p_fields jsonb,p_expected_version integer,p_idempotency_key uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  if exists (select from weft.plugins p where p.plugin_id=p_plugin
      and (p.manifest#>'{data,adds,companyRecordTypes}') ? p_resource) then
    return weft.company_record($1,$2,$3,$4,$5,$6,null,$7,$8,$9);
  end if;
  return weft.contact_record_write($1,$2,$3,$4,$5,$6,$7,$8,$9);
end $$;
revoke all on function weft.plugin_record_write(bytea,text,uuid,text,text,text,jsonb,integer,uuid) from public;
grant execute on function weft.plugin_record_write(bytea,text,uuid,text,text,text,jsonb,integer,uuid) to weft_business;

create or replace function weft.import_subject_record(p_session uuid,p_token_hash bytea,p_batch_key text,
  p_source_table text,p_source_key text,p_version integer,p_row jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  contact uuid := (p_row->>'contactId')::uuid;
  author uuid := (p_row->>'authorId')::uuid;
  instant timestamptz := (p_row->>'createdAt')::timestamptz;
  item uuid := gen_random_uuid();
  item_kind text := p_row->>'kind';
  card weft.plugins%rowtype;
  digest bytea := sha256(convert_to(p_row::text,'UTF8'));
  receipt uuid;
begin
  perform weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session,p_token_hash,'subject_records',p_batch_key);
  if p_batch_key is distinct from sess.batch_key or p_version is distinct from sess.adapter_version
     or instant is null or not isfinite(instant) or author is null
     or weft.import_person_in_company(tenant,author,null) is not true or contact is null then
    raise exception 'invalid subject import' using errcode='22023';
  end if;
  select * into prior from weft.import_records r where r.company_id=tenant
    and r.source=sess.source and r.source_table=p_source_table and r.source_key=p_source_key for update;
  if found then
    if prior.target_kind=item_kind and prior.fingerprint=digest and prior.transform_version=p_version then
      return jsonb_build_object('outcome','skipped','targetId',prior.target_id,'receiptId',prior.id);
    end if;
    return jsonb_build_object('outcome','conflict');
  end if;

  if item_kind='plugin' then
    select * into card from weft.plugins p where p.company_id=tenant and p.state='enabled'
      and p.plugin_id=p_row->>'pluginId' for share;
    if not found
       or (p_row->>'recordKey' ~ '^[a-z0-9][a-z0-9_-]{0,62}$') is not true
       or jsonb_typeof(p_row->'label') is distinct from 'string' then
      raise exception 'plugin import denied' using errcode='42501';
    end if;
    if weft.company_declared(card.manifest,p_row->>'resource','create',array['label','value','record_key']) then
      if not p_row ? 'value' or pg_column_size(p_row->'value')>16384
        or octet_length(p_row->>'label') not between 1 and 256 then
        raise exception 'invalid company record' using errcode='22023';
      end if;
      insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value)
        values(tenant,item,card.id,p_row->>'resource',p_row->>'recordKey',p_row->>'label',p_row->'value')
        on conflict do nothing;
      if not found then return jsonb_build_object('outcome','conflict'); end if;
    elsif weft.plugin_record_declared(card.manifest,p_row->>'resource','create',array['label','value','record_key']) then
      insert into weft.plugin_data(company_id,id,plugin,contact_id,resource,record_key,label,value)
      values(tenant,item,card.id,contact,p_row->>'resource',p_row->>'recordKey',p_row->>'label',p_row->'value');
    else
      raise exception 'plugin import denied' using errcode='42501';
    end if;
  elsif item_kind='note' then
    insert into weft.notes(company_id,id,contact_id,body,author,created_at)
      values(tenant,item,contact,p_row->>'body',author,instant);
  else
    raise exception 'invalid subject import' using errcode='22023';
  end if;
  perform weft.bind_subjects(item_kind,item,contact,p_row->'policy',true);
  insert into weft.import_records(company_id,session_id,source,source_table,source_key,
    transform_version,fingerprint,target_kind,target_id,outcome,batch_key,original_author,original_created_at)
    values(tenant,sess.id,sess.source,p_source_table,p_source_key,p_version,digest,item_kind,item,
      'applied',sess.batch_key,author,instant) returning id into receipt;
  return jsonb_build_object('outcome','applied','targetId',item,'receiptId',receipt);
end $$;

create or replace function weft.review_record(p_kind text, p_id uuid, p_reason text)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  perform weft.lock_team(tenant);
  if not exists (select from weft.record_subjects s where s.company_id = tenant
        and s.kind = p_kind and s.record_id = p_id and s.restricted)
    or not weft.subjects_visible(viewer,p_kind,p_id,true)
    or (p_kind = 'record' and not ('data' = any(weft.contract_fields(viewer,'record',p_id))))
    or (p_kind = 'plugin' and not exists (
      select from weft.plugin_data d join weft.plugins p on p.company_id=d.company_id and p.id=d.plugin
       where d.company_id=tenant and d.id=p_id and p.state='enabled'
      union all
      select from weft.plugin_company_records d join weft.plugins p on p.company_id=d.company_id and p.id=d.plugin
       where d.company_id=tenant and d.id=p_id and p.state='enabled'))
    or (p_kind = 'activity' and not exists (select from weft.activities where id=p_id))
    or (p_kind = 'note' and not exists (select from weft.notes where id=p_id)) then
    raise exception 'review denied' using errcode = '42501';
  end if;
  insert into weft.record_reviews(company_id,kind,record_id,reviewer,reason)
    values (tenant,p_kind,p_id,viewer,p_reason);
  update weft.record_subjects set restricted=false
    where company_id=tenant and kind=p_kind and record_id=p_id;
end $$;
