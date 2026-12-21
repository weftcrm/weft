-- SPDX-License-Identifier: AGPL-3.0-only
-- Only the owner can create a custom role. Never extend the delegated vocabulary
-- with fields from the owner, or combine partial grants from different rows.
insert into weft_meta.ready_role_grants(role_key,resource,operation,fields,scope)
values ('owner','role','create','{name,grants}','all');
do $$
declare prior text := current_setting('weft.company_id',true); c uuid;
begin
  alter table weft.companies no force row level security;
  for c in select id from weft.companies loop
    perform set_config('weft.company_id',c::text,true);
    insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
    select c,id,'role','create','{name,grants}','all' from weft.roles where ready_key='owner';
  end loop;
  perform set_config('weft.company_id',coalesce(prior,''),true);
  alter table weft.companies force row level security;
end $$;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team) values
 ('core.role.created',1,'role','{}',null,'role','create','{name,grants}',true),
 ('core.role.imported',1,'role','{}',null,'role','create','{name,grants}',true),
 ('core.site.imported',1,'site','{}',null,'site','create','{name}',true),
 ('core.person.imported',1,'user','{}',null,'user','create','{name,email}',true);

create function weft.team_templates() returns table(resource text, operation text, fields text[])
language sql stable security definer set search_path='' as $$
  select distinct g.resource,g.operation,g.fields from weft_meta.ready_role_grants g
  where g.role_key in ('site_manager','sales','warehouse','read_only')
    and weft.grant_covers(weft.require_full_person(),'role','create','{name,grants}',null,null,null)
  order by 1,2,3
$$;
revoke all on function weft.team_templates() from public;
grant execute on function weft.team_templates() to weft_business;

create function weft.team_write_role(p_id uuid,p_row jsonb,p_new boolean) returns void
language plpgsql set search_path='' as $$
declare c uuid := weft.require_company(); b record;
begin
  if p_new then
    insert into weft.roles(company_id,id,name,second_factor_required)
    values(c,p_id,btrim(p_row->>'name'),(p_row->>'required')::boolean);
  else
    update weft.roles set name=btrim(p_row->>'name'), second_factor_required=(p_row->>'required')::boolean
      where id=p_id and ready_key is null;
    if not found then raise exception 'expected_custom_role'; end if;
    delete from weft.role_grants where role_id=p_id;
  end if;
  if jsonb_typeof(p_row->'bundles') is distinct from 'array' then raise exception 'expected_role_bundles'; end if;
  for b in select * from jsonb_to_recordset(p_row->'bundles') as x(resource text,operation text,fields text[],scope text)
  loop
    if not exists (select from weft.team_templates() t where t.resource=b.resource
       and t.operation=b.operation and t.fields @> b.fields) then
      raise exception 'role_permission_not_delegable' using errcode='22023';
    end if;
    insert into weft.role_grants(company_id,role_id,resource,operation,fields,scope)
    values(c,p_id,b.resource,b.operation,b.fields,b.scope);
  end loop;
end $$;
revoke all on function weft.team_write_role(uuid,jsonb,boolean) from public;

create function weft.team_create_role(p_call uuid,p_id uuid,p_row jsonb) returns void
language plpgsql security definer set search_path='' as $$
begin
  perform weft.team_effect(p_call,'core.role.created','role',p_id);
  perform weft.import_require_owner();
  perform weft.team_write_role(p_id,p_row,true);
end $$;
revoke all on function weft.team_create_role(uuid,uuid,jsonb) from public;
grant execute on function weft.team_create_role(uuid,uuid,jsonb) to weft_business;

-- Store a digest of the destination separately from the source fingerprint.
-- Never use an address or a name to find a person, even on restart.
alter table weft.import_records add column team_snapshot bytea;
create function weft.team_digest(k text,t uuid) returns bytea
language sql stable set search_path='' as $$
  select sha256(convert_to((case k
    when 'site' then (select to_jsonb(s.name) from weft.sites s where s.id=t)
    when 'role' then (select jsonb_build_array(r.name,r.second_factor_required,
      (select jsonb_agg(jsonb_build_array(resource,operation,fields,scope) order by id)
       from weft.role_grants where role_id=t)) from weft.roles r where r.id=t and ready_key is null)
    when 'person' then (select jsonb_build_array(u.name,u.email,u.deactivated_at is null,
      array(select role_id from weft.user_roles where user_id=t order by role_id),
      array(select site_id from weft.user_sites where user_id=t order by site_id))
      from weft_auth.users u where u.id=t)
  end)::text,'UTF8'))
$$;
revoke all on function weft.team_digest(text,uuid) from public;

create function weft.import_team(p_call uuid,p_id uuid,p_session uuid,p_token_hash bytea,p_batch text,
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
       or (k='person' and not exists(select from weft_auth.users where id=p_id and email=addr)) then
      answer := 'conflict';
    elsif fp=old_row.fingerprint and p_version=old_row.transform_version then
      answer := 'skipped';
    end if;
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
