-- SPDX-License-Identifier: AGPL-3.0-only
-- An owner opts in to each signed package operation separately. Never revive
-- an old decision on rollback, even when the previous package returns.
alter table weft.private_plugin_packages add column assistant_reads text[] not null default '{}';
create function weft.reset_plugin_reads() returns trigger language plpgsql set search_path='' as $$
begin
  if old.package_digest is distinct from new.package_digest then new.assistant_reads := '{}'; end if;
  return new;
end $$;
revoke all on function weft.reset_plugin_reads() from public;
create trigger reset_reads before update on weft.private_plugin_packages
  for each row execute function weft.reset_plugin_reads();
create trigger grants_update after update on weft.private_plugin_packages
  referencing old table as removed new table as added for each statement execute function weft.advance_grants();

-- Retention preserves data, never the owner's MCP authorization. The
-- lifecycle lock also serializes this transition with Settings changes.
create function weft.clear_uninstalled_reads() returns trigger language plpgsql set search_path='' as $$
begin
  update weft.private_plugin_packages set assistant_reads='{}'
    where company_id=new.company_id and plugin=new.id and cardinality(assistant_reads)>0;
  return new;
end $$;
revoke all on function weft.clear_uninstalled_reads() from public;
create trigger clear_uninstalled_reads after update of state on weft.plugins
  for each row when (new.state='uninstalled_retained' and old.state is distinct from new.state)
  execute function weft.clear_uninstalled_reads();

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
values ('core.plugin.read_enabled',1,'plugin','{}',365,'plugin','update','{lifecycle}',true),
       ('core.plugin.read_disabled',1,'plugin','{}',365,'plugin','update','{lifecycle}',true);

create function weft.private_read_actions() returns table(
  installation uuid, plugin_id text, digest text, action text, enabled boolean, resource text, fields text[]
) language sql stable set search_path='' as $$
  select p.id,p.plugin_id,k.package_digest,a->>'id',a->>'id'=any(k.assistant_reads),r->>'resource',f.names
  from weft.private_plugin_packages k join weft.plugins p on p.company_id=k.company_id and p.id=k.plugin
  cross join lateral jsonb_array_elements(p.manifest->'actions') a
  cross join lateral (select a#>'{mcp,read,0}') item(r)
  cross join lateral (select array(select jsonb_array_elements_text(r->'fields'))) f(names)
  where p.state <> 'uninstalled_retained'
    and k.company_id=weft.require_company() and p.manifest=k.manifest and k.code_digest is not null
    and a->>'risk'='read' and a->'effects'='[]' and coalesce(a->'calls','[]')='[]'
    and length(a->>'id') between 1 and 57 and jsonb_array_length(a#>'{mcp,read}')=1
    and f.names <@ array['record_key','version','label'] and cardinality(f.names)>0
    and weft.plugin_record_declared(p.manifest,r->>'resource','read',f.names)
    and (a#>'{mcp,outputSchema,properties}') - 'references' = '{}'
    and a#>>'{mcp,outputSchema,properties,references,type}'='array'
    and (a#>'{mcp,inputSchema,properties}') - 'limit' = '{}'
$$;
revoke all on function weft.private_read_actions() from public;

create function weft.plugin_read_settings() returns table(
  installation uuid, plugin_id text, digest text, action text, enabled boolean, resource text, fields text[]
) language sql stable security definer set search_path='' as $$
  select * from weft.private_read_actions() where weft.can_manage_plugins(weft.require_full_person())
    and (weft.current_proof()).credential='web'
$$;
revoke all on function weft.plugin_read_settings() from public;
grant execute on function weft.plugin_read_settings() to weft_business;

create function weft.plugin_read_set(p_id uuid,p_digest text,p_action text,p_enabled boolean) returns void
language plpgsql security definer set search_path='' as $$
declare person uuid := weft.require_full_person(); item record;
begin
  perform weft.lock_team(weft.require_company());
  begin
    perform weft.import_require_owner();
  exception when insufficient_privilege then
    raise exception 'plugin_read_owner_required' using errcode='42501';
  end;
  select * into strict item from weft.plugin_read_settings()
    where installation=p_id and digest=p_digest and action=p_action;
  if item.enabled=p_enabled then return; end if;
  if p_enabled is null then raise exception 'missing decision'; end if;
  update weft.private_plugin_packages set assistant_reads=case when p_enabled
    then array_append(assistant_reads,p_action) else array_remove(assistant_reads,p_action) end
    where company_id=weft.require_company() and plugin=p_id and package_digest=p_digest;
  if not found then raise exception 'package changed'; end if;
  perform weft.plugin_fact(p_id,case when p_enabled then 'read_enabled' else 'read_disabled' end,
    person,array[item.plugin_id,p_action,p_digest]);
end $$;
revoke all on function weft.plugin_read_set(uuid,text,text,boolean) from public;
grant execute on function weft.plugin_read_set(uuid,text,text,boolean) to weft_business;

create function weft.assistant_private_reads() returns table(
  installation uuid, action text, manifest jsonb, manifest_text text, digests jsonb,
  publisher_key text, package_digest text, code_digest text, approval jsonb
) language sql stable security definer set search_path='' as $$
  select r.installation,r.action,k.manifest,k.manifest_text,k.digests,k.publisher_key,
         k.package_digest,k.code_digest,k.approval
    from weft.private_read_actions() r join weft.private_plugin_packages k on k.plugin=r.installation
    join weft.plugins p on p.id=k.plugin and p.company_id=k.company_id
    where r.enabled and p.state='enabled' and not p.integrity_failed
      and (weft.current_proof()).credential='assistant' and weft.require_full_person() is not null
$$;
revoke all on function weft.assistant_private_reads() from public;
grant execute on function weft.assistant_private_reads() to weft_assistant;

create function weft.assistant_private_rows(
  p_installation uuid,p_manifest jsonb,p_action text,p_version integer,p_limit integer,p_ids uuid[]
) returns table(id uuid,projection jsonb)
language plpgsql stable security definer set search_path='' as $$
declare bound record; item record;
begin
  if p_limit is null or p_limit not between 1 and 16 or cardinality(p_ids)>p_limit then return; end if;
  select * into bound from weft.assistant_plugin_read(p_installation,p_manifest,p_action,p_version,null,null);
  if not found then return; end if;
  select * into item from weft.private_read_actions()
    where installation=p_installation and action=p_action and enabled;
  if not found then return; end if;
  return query select d.id,jsonb_build_object('id',d.id)||weft.plugin_record_project(d,item.fields)
    from weft.plugin_data d join weft.contacts c on c.id=d.contact_id and c.company_id=d.company_id
    where d.company_id=weft.require_company() and d.plugin=p_installation and d.resource=item.resource
      and c.merged_into is null and (p_ids is null or d.id=any(p_ids))
      and weft.grant_covers(bound.person,'contact','read','{notes}',c.id,array[c.site_id],c.assignee)
      and weft.subjects_visible(bound.person,'plugin',d.id)
      and not exists(select from weft.record_subjects s where s.company_id=d.company_id
        and s.kind='plugin' and s.record_id=d.id and s.restricted)
    order by d.id limit p_limit;
end $$;
revoke all on function weft.assistant_private_rows(uuid,jsonb,text,integer,integer,uuid[]) from public;
grant execute on function weft.assistant_private_rows(uuid,jsonb,text,integer,integer,uuid[]) to weft_assistant;

create or replace function weft.assistant_plugin_sales_rows(
  p_installation uuid, p_manifest jsonb, p_action text, p_version integer, p_limit integer, p_ids uuid[]
) returns table (id uuid, projection jsonb)
language plpgsql stable security definer set search_path = '' as $$
declare
  bound record;
  scope_company uuid := weft.require_company();
  resource text;
  fields text[];
  read_set jsonb;
begin
  if p_limit is null or p_limit not between 1 and 16 or cardinality(p_ids) > p_limit
    or p_version is distinct from 1 or p_action is null
    or p_action not in ('sales.quotes.list', 'sales.orders.list','sales.products.list','sales.deals.list')
    or p_installation is distinct from weft.assistant_plugin_installation(p_manifest)
    or p_installation is null then return; end if;
  select * into bound from weft.assistant_plugin_read(p_installation,p_manifest,p_action,p_version,null,null);
  if not found then return; end if;
  if p_action = 'sales.quotes.list' then
    resource := 'sales.quote'; fields := array['id','contact_id','title','status'];
  elsif p_action='sales.products.list' then
    resource := 'sales.product'; fields := array['id','name'];
  elsif p_action='sales.deals.list' then
    resource := 'sales.deal'; fields := array['id','title'];
  else
    resource := 'sales.order'; fields := array['id','quote_id','contact_id','title','number','revision'];
  end if;
  read_set := jsonb_build_array(jsonb_build_object('resource',resource,'fields',to_jsonb(fields)));
  if not exists (select from jsonb_array_elements(p_manifest->'actions') a
    where a->>'id'=p_action and a->'version'=to_jsonb(p_version) and a->'mcp'->'read' @> read_set)
    or not (p_manifest->'data'->'grants') @> jsonb_build_array(
      jsonb_build_object('resource',resource,'op','read','fields',to_jsonb(fields))) then return; end if;

  if p_action = 'sales.quotes.list' then
    return query select q.id, jsonb_build_object('id',q.id,'contact_id',c.id,'title',q.title,'status',q.status)
      from weft.quotes q join weft.contacts c on c.company_id=q.company_id and c.id=q.contact_id
      where q.company_id=scope_company and c.merged_into is null
        and (p_ids is null or q.id=any(p_ids))
        and weft.grant_covers(bound.person,'quote','read','{title}',q.id,array[c.site_id],c.assignee)
      order by q.number_year,q.number_seq,q.revision,q.id limit p_limit;
  elsif p_action='sales.products.list' then
    return query select p.id,jsonb_build_object('id',p.id,'name',p.name)
      from weft.products p where p.company_id=scope_company and weft.catalog_can_read()
        and (p_ids is null or p.id=any(p_ids)) order by p.id limit p_limit;
  elsif p_action='sales.deals.list' then
    return query select d.id,jsonb_build_object('id',d.id,'title',d.title)
      from weft.deals_for(null) d where p_ids is null or d.id=any(p_ids) order by d.id limit p_limit;
  else
    return query select r.id, jsonb_build_object('id',r.id,'quote_id',q.id,'contact_id',c.id,
        'title',q.title,'number',r.number,'revision',r.revision)
      from weft.quotes q join weft.contacts c on c.company_id=q.company_id and c.id=q.contact_id
      cross join lateral (select o.id,o.number,o.revision from weft.order_revisions o
        where o.company_id=q.company_id and o.quote_id=q.id order by o.revision desc limit 1) r
      where q.company_id=scope_company and c.merged_into is null
        and (p_ids is null or r.id=any(p_ids))
        and weft.grant_covers(bound.person,'quote','read','{title,lines}',q.id,array[c.site_id],c.assignee)
      order by q.id limit p_limit;
  end if;
end $$;
revoke all on function weft.assistant_plugin_sales_rows(uuid,jsonb,text,integer,integer,uuid[]) from public;
grant execute on function weft.assistant_plugin_sales_rows(uuid,jsonb,text,integer,integer,uuid[]) to weft_assistant;

create or replace function weft.team_write_role(p_id uuid,p_row jsonb,p_new boolean) returns void
language plpgsql set search_path='' as $$
declare c uuid := weft.require_company(); b record;
begin
  if p_new then
    insert into weft.roles(company_id,id,name,second_factor_required)
    values(c,p_id,btrim(p_row->>'name'),(p_row->>'required')::boolean);
  else
    update weft.roles set name=btrim(p_row->>'name')
      where id=p_id and ready_key is null;
    if not found then raise exception 'expected_custom_role'; end if;
    delete from weft.role_grants where role_id=p_id;
  end if;
  if jsonb_typeof(p_row->'bundles') is distinct from 'array' then raise exception 'expected_role_bundles'; end if;
  if jsonb_array_length(p_row->'bundles')=0 then raise exception 'missing_role_permissions'; end if;
  for b in select * from jsonb_to_recordset(p_row->'bundles') as x(resource text,operation text,fields text[],scope text)
  loop
    if coalesce(cardinality(b.fields),0)=0 or not exists (select from weft.team_templates() t where t.resource=b.resource
       and t.operation=b.operation and t.fields @> b.fields) then
      raise exception 'role_permission_not_delegable' using errcode='22023';
    end if;
    insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
    values(c,p_id,b.resource,b.operation,b.fields,b.scope);
  end loop;
end $$;
revoke all on function weft.team_write_role(uuid,jsonb,boolean) from public;

create or replace function weft.import_team(p_call uuid,p_id uuid,p_session uuid,p_token_hash bytea,p_batch text,
  p_table text,p_key text,p_version integer,p_row jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  c uuid := weft.require_company();
  s weft.import_sessions%rowtype;
  old_row weft.import_records%rowtype;
  k text := p_row->>'kind';
  n text := btrim(p_row->>'name');
  addr text := lower(btrim(p_row->>'email'));
  enabled boolean := (p_row->>'active')::boolean;
  fp bytea := sha256(convert_to(p_row::text,'UTF8'));
  rid uuid;
  roles_wanted uuid[];
  sites_wanted uuid[];
  answer text;
  is_new boolean;
begin
  perform weft.lock_team(c);
  if p_batch is null or k is null or k not in ('site','role','person') or coalesce(n,'')='' then
    raise exception 'invalid_team_record' using errcode='22023';
  end if;
  s := weft.import_require_open_session(p_session,p_token_hash,'team',p_batch);
  if s.expires_at <= clock_timestamp() or s.opened_by <> weft.require_full_person() then
    raise exception 'import_session_refused' using errcode='42501';
  end if;
  select * into old_row from weft.import_records where company_id=c and source=s.source
    and source_table=p_table and source_key=p_key for update;
  is_new := not found;
  if not is_new then
    if old_row.target_kind<>k or old_row.target_id<>p_id or old_row.team_snapshot is null then
      raise exception 'import_target_kind_mismatch' using errcode='22023';
    end if;
    if p_version < old_row.transform_version then raise exception 'import_version_downgrade' using errcode='22023'; end if;
    if old_row.outcome='conflict' or old_row.team_snapshot is distinct from weft.team_digest(k,p_id)
       or (k='role' and not exists(select from weft.roles where id=p_id
           and second_factor_required=(p_row->>'required')::boolean))
       or (k='person' and not exists(select from weft_auth.users where id=p_id and email=addr)) then
      answer := 'conflict';
    elsif fp=old_row.fingerprint and p_version=old_row.transform_version then
      answer := 'skipped';
    end if;
  end if;
  if k='role' and exists(
    select from jsonb_to_recordset(p_row->'bundles') as b(resource text,operation text,fields text[],scope text)
      where b.scope is null or b.scope not in ('own','site','all') or not exists(
        select from weft.team_templates() t where t.resource=b.resource
          and t.operation=b.operation and t.fields @> b.fields)
  ) then raise exception 'role_permission_not_delegable' using errcode='22023'; end if;
  if is_new and k='person' and exists(select from weft_auth.users where email=addr) then
    raise exception 'team_address_taken' using errcode='22023';
  end if;
  -- A read-only probe avoids opening an audit attempt for an unchanged row.
  if p_call is null then
    if answer='skipped' or old_row.outcome='conflict' then
      return jsonb_build_object('outcome',answer,'targetId',p_id,'receiptId',old_row.id);
    end if;
    return null;
  end if;
  perform weft.team_effect(p_call,'core.'||k||'.imported',case when k='person' then 'user' else k end,p_id);
  if answer is not null then
    if answer='conflict' then
      update weft.import_records set outcome=answer,updated_at=now(),last_fact_id=p_call,session_id=p_session,batch_key=p_batch where id=old_row.id;
    end if;
    return jsonb_build_object('outcome',answer,'targetId',p_id,'receiptId',old_row.id);
  end if;
  if k='role' then
    perform weft.team_write_role(p_id,p_row,is_new);
  elsif k='site' then
    if is_new then insert into weft.sites(company_id,id,name) values(c,p_id,n);
    else update weft.sites set name=n where id=p_id; end if;
  else
    if coalesce(addr,'')='' or enabled is null or jsonb_typeof(p_row->'roleIds') is distinct from 'array'
       or jsonb_typeof(p_row->'siteIds') is distinct from 'array' then raise exception 'invalid_team_person'; end if;
    roles_wanted := weft.id_set(array(select jsonb_array_elements_text(p_row->'roleIds')::uuid));
    sites_wanted := weft.id_set(array(select jsonb_array_elements_text(p_row->'siteIds')::uuid));
    set constraints weft_auth.users_two_factor_needs_secret immediate;
    if is_new then
      insert into weft_auth.users(id,name,email,email_verified,created_at,updated_at,deactivated_at)
      values(p_id,n,addr,false,coalesce((p_row->>'createdAt')::timestamptz,now()),now(),case when not enabled then now() end);
    else
      perform weft.team_other_person(p_id);
      update weft_auth.users set name=n,updated_at=now(),credential_version=credential_version+1,
        deactivated_at=case when not enabled then coalesce(deactivated_at,now()) end where id=p_id;
      perform weft.team_close_sessions(p_id);
      update weft_auth.password_resets set revoked_at=now() where user_id=p_id and used_at is null and revoked_at is null;
      delete from weft.user_roles where user_id=p_id;
      delete from weft.user_sites where user_id=p_id;
    end if;
    set constraints weft_auth.users_two_factor_needs_secret deferred;
    insert into weft.user_roles(company_id,user_id,role_id) select c,p_id,i from unnest(roles_wanted) i;
    insert into weft.user_sites(company_id,user_id,site_id) select c,p_id,i from unnest(sites_wanted) i;
    perform weft.require_protected_owner();
  end if;
  answer := case when is_new then 'applied' else 'updated' end;
  rid := coalesce(old_row.id,gen_random_uuid());
  if is_new then
    insert into weft.import_records(company_id,id,session_id,source,source_table,source_key,transform_version,
      fingerprint,target_kind,target_id,outcome,batch_key,last_fact_id,team_snapshot,original_created_at)
    values(c,rid,p_session,s.source,p_table,p_key,p_version,fp,k,p_id,answer,p_batch,p_call,weft.team_digest(k,p_id),
      (p_row->>'createdAt')::timestamptz);
  else
    update weft.import_records set session_id=p_session,transform_version=p_version,fingerprint=fp,
      outcome=answer,batch_key=p_batch,last_fact_id=p_call,team_snapshot=weft.team_digest(k,p_id),updated_at=now()
      where id=rid;
  end if;
  return jsonb_build_object('outcome',answer,'targetId',p_id,'receiptId',rid);
end $$;
revoke all on function weft.import_team(uuid,uuid,uuid,bytea,text,text,text,integer,jsonb) from public;
grant execute on function weft.import_team(uuid,uuid,uuid,bytea,text,text,text,integer,jsonb) to weft_business;
