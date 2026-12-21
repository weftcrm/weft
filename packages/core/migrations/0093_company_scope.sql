-- SPDX-License-Identifier: AGPL-3.0-only
-- Company-only records use the company as context and the acting user as audit target.
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields) values
  ('core.plugin.company_record.created',1,'user','{}',365,'user','read','{name}'),
  ('core.plugin.company_record.updated',1,'user','{}',365,'user','read','{name}');

create function weft.company_only(card jsonb, resource text) returns boolean
language sql immutable set search_path='' as $$
  select coalesce(card->'data'->'companySchemas'->resource->>'scope'='company',false)
$$;
revoke all on function weft.company_only(jsonb,text) from public;

-- Retained rows outlive a rollback or uninstall. All pre-existing rows have subjects.
alter table weft.plugin_company_records add column company_scoped boolean not null default false;

create function weft.keep_record_scope() returns trigger language plpgsql set search_path='' as $$
begin
  if exists(select from jsonb_array_elements_text(new.manifest#>'{data,adds,companyRecordTypes}') t
    where ((old.manifest#>'{data,adds,companyRecordTypes}') ? t
      and weft.company_only(old.manifest,t) <> weft.company_only(new.manifest,t))
    or exists(select from weft.plugin_company_records d
      where d.company_id=old.company_id and d.plugin=old.id and d.resource=t
        and d.company_scoped <> weft.company_only(new.manifest,t))) then
    raise exception 'record scope cannot change' using errcode='23514';
  end if;
  return new;
end $$;
revoke all on function weft.keep_record_scope() from public;
create trigger keep_record_scope before update of manifest on weft.plugins
  for each row execute function weft.keep_record_scope();

create or replace function weft.plugin_card_shape(p_card jsonb) returns boolean language plpgsql immutable set search_path='' as $$
declare
  schemas jsonb := p_card#>'{data,companySchemas}';
  types jsonb := p_card#>'{data,adds,companyRecordTypes}';
  evidence jsonb := p_card#>'{data,consentEvidence}';
  names jsonb := evidence->'fields';
  fields jsonb := schemas->(evidence->>'state')->'publicFields';
begin
  if weft.company_card_shape(p_card) is not true then return false; end if;
  if exists(select from jsonb_each(schemas) s where (types ? s.key) is not true
    or coalesce(s.value->>'visibility','any') not in ('any','all')) then return false; end if;
  if exists(select from jsonb_each(schemas) s where s.value ? 'immutable'
    and jsonb_typeof(s.value->'immutable') is distinct from 'boolean') then return false; end if;
  if exists(select from jsonb_array_elements(p_card#>'{data,grants}') g
    where g->>'op'='link' and ((types ? (g->>'resource')) is not true
      or g->'fields' is distinct from '["subject"]'::jsonb)) then return false; end if;
  if exists(select from jsonb_each(schemas) s where s.value ? 'scope' and
    (s.value->'scope' is distinct from '"company"'::jsonb
      or s.value ?| array['visibility','publicFields']
      or s.key in (evidence->>'proof',evidence->>'state')
      or exists(select from jsonb_array_elements(p_card#>'{data,grants}') g
        where g->>'resource'=s.key and (g->>'op' not in ('read','create','update')
          or (g->'fields' <@ '["record_key","label","value","version"]'::jsonb) is not true))))
    then return false; end if;
  if evidence is null then return true; end if;
  if jsonb_typeof(fields) is distinct from 'object' or jsonb_typeof(names) is distinct from 'object'
    or exists(select from jsonb_each(names) n where jsonb_typeof(n.value)<>'string'
      or n.key not in ('purpose','proofRef','revoked','revokedAt'))
    then return false; end if;
  return (types ? (evidence->>'proof') and types ? (evidence->>'state')
    and evidence->>'proof'<>evidence->>'state'
    and coalesce(schemas->(evidence->>'state')->'immutable','false'::jsonb) <> 'true'::jsonb
    and jsonb_array_length(evidence->'purposes') between 1 and 64
    and not exists(select from jsonb_array_elements(evidence->'purposes') v
      where jsonb_typeof(v)<>'string' or v#>>'{}' !~ '^[a-z][a-z0-9_.-]{0,63}$')
    and names->>'purpose'<>names->>'proofRef'
    and fields->>(names->>'purpose')='text' and fields->>(names->>'proofRef')='text'
    and fields->>(names->>'revoked')='boolean'
    and (not names ? 'revokedAt' or fields->>(names->>'revokedAt')='timestamp')) is true;
exception when data_exception then return false;
end $$;

create or replace function weft.plugin_context_rights(
  p_person uuid, p_chain text[], p_operation text, p_target uuid
) returns table (fields text[], revisions uuid[])
  language plpgsql stable set search_path = ''
  as $$
  declare
    hop text;
    plugin weft.plugins%rowtype;
    contact uuid;
    site uuid;
    assignee uuid;
  begin
    if p_operation='core.plugin.records@1' and p_target=weft.require_company() then
      fields := array['records'];
      revisions := '{}';
      foreach hop in array p_chain loop
        select p.* into plugin from weft.plugins p where p.plugin_id=hop and p.state='enabled';
        if not found or not exists(select from jsonb_array_elements(plugin.manifest#>'{data,grants}') g
          where weft.company_only(plugin.manifest,g->>'resource')) then return; end if;
        revisions := array_append(revisions,plugin.context_revision);
      end loop;
      return next;
      return;
    end if;
    if p_operation in ('core.contact.read@1', 'core.plugin.records@1') then
      contact := p_target;
    elsif p_operation = 'core.contact.created@1' then
      contact := weft.plugin_contact_created_target(p_target);
    else
      return;
    end if;
    select c.site_id, c.assignee into site, assignee from weft.contacts c
     where c.id = contact and c.merged_into is null;
    if not found then return; end if;
    fields := weft.visible_fields(p_person, 'contact', contact, array[site], assignee);
    if pg_catalog.cardinality(fields) = 0 then return; end if;
    if p_operation = 'core.contact.created@1' then
      -- S14 exposes a contact's identity to a person who can read that row.
      fields := array['contact_id'];
    elsif p_operation = 'core.plugin.records@1' then
      fields := array['records'];
    else
      fields := array(select f from unnest(fields) f where f in ('name', 'phone') order by f);
    end if;

    revisions := '{}';
    foreach hop in array p_chain loop
      select p.* into plugin from weft.plugins p where p.plugin_id = hop and p.state = 'enabled';
      if not found then return; end if;
      revisions := pg_catalog.array_append(revisions, plugin.context_revision);
      if p_operation = 'core.plugin.records@1' then
        if not weft.plugin_records_declared(plugin.manifest) then return; end if;
      else
        fields := array(
          select f from unnest(fields) f
           where case when p_operation = 'core.contact.created@1'
             then weft.plugin_contact_created_declared(plugin.manifest)
             else weft.plugin_contact_read_declared(plugin.manifest, f)
           end
        );
        if pg_catalog.cardinality(fields) = 0 then return; end if;
      end if;
    end loop;
    return next;
  end
  $$;

create or replace function weft.plugin_record_list(
  p_token bytea, p_plugin text, p_target uuid, p_resource text, p_fields text[],
  p_limit integer, p_after text
) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    person uuid := weft.require_full_person();
    ctx weft.plugin_contexts%rowtype;
    card weft.plugins%rowtype;
    row_rec record;
    row_json jsonb;
    row_bytes integer;
    total_bytes integer := 128;
    max_page_bytes constant integer := 49152;
    items jsonb := '[]';
    next_cursor text := null;
    last_key text := null;
    seen integer := 0;
    page_limit integer;
  begin
    if p_plugin is null or pg_catalog.octet_length(p_plugin) > 120
       or p_resource is null or pg_catalog.octet_length(p_resource) > 120
       or coalesce(pg_catalog.cardinality(p_fields), 0) not between 1 and 4
       or pg_catalog.array_ndims(p_fields) <> 1
       or pg_catalog.array_lower(p_fields, 1) <> 1
       or not (p_fields <@ array['record_key', 'label', 'value', 'version'])
       or (select count(distinct f) from unnest(p_fields) f) <> pg_catalog.cardinality(p_fields)
       or p_limit is null or p_limit not between 1 and 50
       or (p_after is not null and p_after !~ '^[a-z0-9][a-z0-9_-]{0,62}$') then
      return pg_catalog.jsonb_build_object('status', 'invalid');
    end if;
    ctx := weft.plugin_context_for(
      p_token, person, p_plugin, 'core.plugin.records@1', p_target, pg_catalog.clock_timestamp()
    );
    if ctx.id is null or ctx.expires_at <= pg_catalog.clock_timestamp() then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    select p.* into card from weft.plugins p
     where p.plugin_id = p_plugin and p.state = 'enabled';
    if not found or (case when p_target=company then
      weft.company_only(card.manifest,p_resource) and weft.company_declared(card.manifest,p_resource,'read',p_fields)
      else weft.plugin_record_declared(card.manifest,p_resource,'read',p_fields) end) is not true then
      return pg_catalog.jsonb_build_object('status', 'denied');
    end if;
    update weft.plugin_contexts c
       set calls_used = c.calls_used + 1
     where c.id = ctx.id and c.calls_used < 16 and c.expires_at > pg_catalog.clock_timestamp();
    if not found then
      return pg_catalog.jsonb_build_object('status', 'budget_exceeded');
    end if;
    page_limit := p_limit;
    for row_rec in
      select d.* from (
        select record_key,label,value,version from weft.plugin_data
         where p_target<>company and company_id=company and plugin=card.id and contact_id=p_target and resource=p_resource
        union all
        select record_key,label,value,version from weft.plugin_company_records
         where p_target=company and company_scoped and company_id=company and plugin=card.id and resource=p_resource
      ) d where p_after is null or d.record_key collate "C" > p_after collate "C"
       order by d.record_key collate "C"
       limit page_limit + 1
    loop
      if seen = page_limit then
        next_cursor := last_key;
        exit;
      end if;
      select jsonb_object_agg(key,value) into row_json from jsonb_each(to_jsonb(row_rec)) where key=any(p_fields);
      row_bytes := pg_catalog.octet_length(row_json::text) + 2;
      if seen > 0 and total_bytes + row_bytes > max_page_bytes then
        next_cursor := last_key;
        exit;
      end if;
      items := items || pg_catalog.jsonb_build_array(row_json);
      total_bytes := total_bytes + row_bytes;
      last_key := row_rec.record_key;
      seen := seen + 1;
    end loop;
    return pg_catalog.jsonb_build_object(
      'status', 'ok',
      'items', items,
      'next_cursor', next_cursor
    );
  end
  $$;

create or replace function weft.company_record(p_token bytea,p_plugin text,p_target uuid,p_op text,p_resource text,
  p_key text,p_read text[],p_fields jsonb,p_version integer,p_receipt uuid) returns jsonb
language plpgsql volatile set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid;
  ctx weft.plugin_contexts%rowtype;
  card weft.plugins%rowtype;
  item weft.plugin_company_records%rowtype;
  needed text[];
  standalone boolean;
  audit_kind text := 'contact';
  linked uuid;
  fact uuid := gen_random_uuid();
  action_name text;
  subject uuid;
  active weft.record_subjects%rowtype;
  evidence jsonb;
  binding jsonb;
  asset_id uuid;
  purpose_name text;
  mapping jsonb;
begin
  if p_op <> 'read' then perform weft.lock_team(tenant); end if;
  viewer := weft.require_web_credential();
  select * into card from weft.plugins p where p.company_id=tenant and p.plugin_id=p_plugin and p.state='enabled' for share;
  if not found or ((card.manifest#>'{data,adds,companyRecordTypes}') ? p_resource) is not true then
    return '{"status":"denied"}';
  end if;
  standalone := weft.company_only(card.manifest,p_resource);
  if standalone <> (p_target=tenant) or (standalone and p_op not in ('read','create','update'))
    then return '{"status":"denied"}'; end if;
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
  elsif p_op in ('link','unlink','bindAsset') then
    if p_version is null or p_version<1 or jsonb_typeof(p_fields) is distinct from 'object'
      or (p_fields->>'subject' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$') is not true
      then return '{"status":"invalid"}'; end if;
    subject := (p_fields->>'subject')::uuid;
    needed := case when p_op='bindAsset' then array['value'] else array['subject'] end;
  elsif p_op in ('create','update') and jsonb_typeof(p_fields)='object' then
    needed := array(select jsonb_object_keys(p_fields));
    if (p_fields ? 'label' and (jsonb_typeof(p_fields->'label')<>'string' or octet_length(p_fields->>'label') not between 1 and 256))
      or pg_column_size(p_fields->'value')>16384 then return '{"status":"invalid"}'; end if;
    if p_op='create' then
      if p_version is not null or (standalone and not (needed @> array['label','value'] and cardinality(needed)=2))
        or (not standalone and (cardinality(needed)<>3 or not needed <@ array['label','value','policy']))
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
  -- Refuse before record lookup, even with an explicit update grant.
  if p_op='update' and p_fields ? 'value'
    and card.manifest->'data'->'companySchemas'->p_resource->'immutable'='true'::jsonb
    then return '{"status":"denied"}'; end if;
  if weft.company_declared(card.manifest,p_resource,
    case p_op when 'unlink' then 'link' when 'bindAsset' then 'update' else p_op end,needed) is not true
    then return '{"status":"denied"}'; end if;
  update weft.plugin_contexts set calls_used=calls_used+1
    where id=ctx.id and calls_used<16 and expires_at>clock_timestamp();
  if not found then return '{"status":"budget_exceeded"}'; end if;

  if p_op='read' then
    select d.* into item from weft.plugin_company_records d where d.company_id=tenant and d.plugin=card.id
      and d.company_scoped=standalone and d.resource=p_resource and d.record_key=p_key and (standalone or weft.company_link(viewer,d.id,false) is not null);
    if not found then return '{"status":"denied"}'; end if;
    return jsonb_build_object('status','ok','record',
      (select jsonb_object_agg(key,value) from jsonb_each(to_jsonb(item)) where key=any(needed)));
  end if;
  select * into item from weft.plugin_company_records d where d.company_id=tenant and d.plugin=card.id
    and d.company_scoped=standalone and d.resource=p_resource and d.record_key=p_key for update;
  if found then
    if not standalone then
      linked := weft.company_link(viewer,item.id,true);
      -- Joint visibility also gates writes, before disclosing a version.
      if linked is null or (card.manifest->'data'->'companySchemas'->p_resource->>'visibility'='all'
          and weft.company_link(viewer,item.id,false) is null) then return '{"status":"denied"}'; end if;
    end if;
    if p_op='create' then return '{"status":"record_exists"}'; end if;
    evidence := card.manifest#>'{data,consentEvidence}';
    mapping := evidence->'fields';
    if subject is not null then
      select * into active from weft.record_subjects s where s.company_id=tenant and s.kind='plugin'
        and s.record_id=item.id and s.ended_at is null
        and (p_op='link' or s.subject_id=subject) order by s.restricted desc limit 1;
      -- End the original link, checking the current survivor for an unlink.
      if not found or not exists(
        with recursive targets(id) as (
          select subject
          union
          select c.merged_into from targets t join weft.contacts c on c.id=t.id
            where p_op='unlink' and c.company_id=tenant and c.merged_into is not null
        )
        select from targets t join weft.contacts c on c.id=t.id
          where c.company_id=tenant and c.merged_into is null
            and weft.company_contact_allowed(viewer,c,active.restricted,true))
        then return '{"status":"denied"}'; end if;
    end if;
    if item.version<>p_version then
      if p_op in ('link','unlink') and
         weft.company_declared(card.manifest,p_resource,'read',array['version']) is not true
        then return '{"status":"denied"}'; end if;
      return jsonb_build_object('status','version_conflict','current_version',item.version);
    end if;
    action_name := 'core.plugin.record.updated';
    if p_op='bindAsset' then
      purpose_name := p_fields->>'purpose';
      if (item.resource=evidence->>'state' and (evidence->'purposes') ? purpose_name
          and weft.company_declared(card.manifest,evidence->>'proof','read',array['version'])
          and p_fields->>'asset' ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$') is not true
        then return '{"status":"denied"}'; end if;
      asset_id := (p_fields->>'asset')::uuid;
      select jsonb_build_object('proof',d.id,'proofVersion',d.version,'state',item.id,'version',item.version)
        into binding from weft.plugin_company_records d where d.company_id=tenant and d.plugin=card.id and not d.company_scoped
          and d.resource=evidence->>'proof' and d.record_key=p_fields->>'proof'
          and to_jsonb(d.version)=p_fields->'proofVersion' and weft.company_link(viewer,d.id,false) is not null;
      if not found or not weft.valid_evidence(subject,purpose_name,binding) then return '{"status":"denied"}'; end if;
      update weft.private_assets a set consent_purpose=purpose_name,link_hash=null,expires_at=null,
        bindings=bindings || jsonb_build_object(subject::text,binding)
        where a.company_id=tenant and a.id=asset_id and a.purpose='consent' and a.revoked_at is null
          and (a.consent_purpose is null or a.consent_purpose=purpose_name)
          and exists(select from weft.record_subjects s where s.company_id=tenant and s.kind='asset'
            and s.record_id=a.id and s.subject_id=subject)
          and not exists(select from weft.record_subjects s join weft.contacts c on c.id=s.subject_id
            where s.company_id=tenant and s.kind='asset' and s.record_id=a.id
              and (c.merged_into is not null or c.assignee is distinct from viewer or
                ('files'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))) is not true));
      if not found then return '{"status":"denied"}'; end if;
    else
      if p_op='link' then
        if 64<=(select count(*) from weft.record_subjects where company_id=tenant and kind='plugin'
          and record_id=item.id and ended_at is null) then return '{"status":"denied"}'; end if;
        insert into weft.record_subjects(company_id,kind,record_id,subject_id,origin,label,restricted)
          values(tenant,'plugin',item.id,subject,active.origin,active.label,active.restricted) on conflict do nothing;
        if not found then return '{"status":"denied"}'; end if;
      elsif p_op='unlink' then
        if not exists(select from weft.record_subjects where company_id=tenant and kind='plugin'
          and record_id=item.id and subject_id<>subject and ended_at is null) then return '{"status":"denied"}'; end if;
        update weft.record_subjects set ended_at=clock_timestamp() where id=active.id;
      else
        -- Revocation is terminal for this state record, including after rebinding.
        if item.resource=evidence->>'state' and p_fields ? 'value' and
          (item.value->(mapping->>'revoked')='true'::jsonb or
           coalesce(item.value->(mapping->>'revokedAt'),'null')<>'null') then return '{"status":"denied"}'; end if;
      end if;
      update weft.plugin_company_records set
        label=case when p_op='update' then coalesce(p_fields->>'label',item.label) else item.label end,
        value=case when p_op='update' then coalesce(p_fields->'value',item.value) else item.value end,
        version=item.version+1 where id=item.id returning * into item;
    end if;
  elsif p_op='create' then
    begin
      insert into weft.plugin_company_records(company_id,plugin,resource,record_key,label,value,company_scoped)
        values(tenant,card.id,p_resource,p_key,p_fields->>'label',p_fields->'value',standalone) returning * into item;
      if not standalone then perform weft.bind_subjects('plugin',item.id,ctx.target,p_fields->'policy'); end if;
    exception when data_exception or insufficient_privilege or unique_violation then
      return '{"status":"denied"}';
    end;
    linked := ctx.target;
    action_name := 'core.plugin.record.created';
  else return '{"status":"denied"}';
  end if;
  if standalone then
    audit_kind := 'user';
    linked := viewer;
    action_name := replace(action_name,'.record.','.company_record.');
  end if;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web',action_name,1,audit_kind,linked,'plugin_actions',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web',action_name,1,audit_kind,linked,
    jsonb_build_object('operation',p_op,'installation',card.id,'record_id',item.id,'version',item.version));
  perform weft.close_attempt_row(fact);
  return jsonb_build_object('status','saved','record_key',p_key,'version',item.version,'fact_id',fact);
end $$;

create or replace function weft.import_subject_base(p_session uuid,p_token_hash bytea,p_batch_key text,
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
  standalone boolean := false;
  receipt uuid;
begin
  perform weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session,p_token_hash,'subject_records',p_batch_key);
  if p_batch_key is distinct from sess.batch_key or p_version is distinct from sess.adapter_version
     or instant is null or not isfinite(instant) or author is null
     or weft.import_person_in_company(tenant,author,null) is not true then
    raise exception 'invalid subject import' using errcode='22023';
  end if;
  if item_kind='plugin' then
    select * into card from weft.plugins p where p.company_id=tenant and p.state='enabled'
      and p.plugin_id=p_row->>'pluginId' for share;
    standalone := weft.company_only(card.manifest,p_row->>'resource');
  end if;
  if standalone then
    if p_row ?| array['contactId','policy','numbers']
      or weft.company_declared(card.manifest,p_row->>'resource','create',array['label','value','record_key']) is not true
      then raise exception 'plugin import denied' using errcode='42501'; end if;
  elsif contact is null then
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
      insert into weft.plugin_company_records(company_id,id,plugin,resource,record_key,label,value,company_scoped)
        values(tenant,item,card.id,p_row->>'resource',p_row->>'recordKey',p_row->>'label',p_row->'value',standalone)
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
  if not standalone then perform weft.bind_subjects(item_kind,item,contact,p_row->'policy',true); end if;
  insert into weft.import_records(company_id,session_id,source,source_table,source_key,
    transform_version,fingerprint,target_kind,target_id,outcome,batch_key,original_author,original_created_at)
    values(tenant,sess.id,sess.source,p_source_table,p_source_key,p_version,digest,item_kind,item,
      'applied',sess.batch_key,author,instant) returning id into receipt;
  return jsonb_build_object('outcome','applied','targetId',item,'receiptId',receipt);
end $$;

create or replace function weft.plugin_record_read(p_token bytea,p_plugin text,p_target uuid,p_resource text,p_record_key text,p_fields text[])
returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  if exists (select from weft.plugins p where p.plugin_id=p_plugin
      and (p.manifest#>'{data,adds,companyRecordTypes}') ? p_resource) then
    return weft.company_record($1,$2,$3,'read',$4,$5,$6,null,null,null);
  end if;
  if p_target=weft.require_company() then return '{"status":"denied"}'; end if;
  return weft.contact_record_read($1,$2,$3,$4,$5,$6);
end $$;

create or replace function weft.plugin_record_write(p_token bytea,p_plugin text,p_target uuid,p_op text,p_resource text,p_record_key text,p_fields jsonb,p_expected_version integer,p_idempotency_key uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  if exists (select from weft.plugins p where p.plugin_id=p_plugin
      and (p.manifest#>'{data,adds,companyRecordTypes}') ? p_resource) then
    return weft.company_record($1,$2,$3,$4,$5,$6,null,$7,$8,$9);
  end if;
  if p_target=weft.require_company() then return '{"status":"denied"}'; end if;
  return weft.contact_record_write($1,$2,$3,$4,$5,$6,$7,$8,$9);
end $$;
