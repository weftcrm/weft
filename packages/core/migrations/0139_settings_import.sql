-- SPDX-License-Identifier: AGPL-3.0-only
-- The owner imports a settings file of a plugin. The record is written by the functions that
-- already write company records. Here are the lock that puts two confirmations in a row, and the
-- fact that says which kind and which version of the file was imported, never its content.

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields)
values ('core.plugin.settings_imported',1,'plugin','{}',365,'plugin','update','{lifecycle}');

-- One statement that proves the session, the owner, the second factor and the plugin, before the
-- file goes to the check, before an answer of the check leaves and before the write. The proof
-- comes after the wait for the lock, and the rows it read stay as they are until the transaction
-- ends. True only while the examined installation is still the current one.
create function weft.plugin_import_lock(p_plugin text,p_revision uuid) returns boolean
language plpgsql volatile security definer set search_path='' as $$
declare tenant uuid:=weft.require_company();
begin
  perform weft.lock_team(tenant);
  perform weft.require_open_session();
  perform weft.import_require_owner();
  perform from weft.plugins p where p.company_id=tenant and p.plugin_id=p_plugin
    and p.state='enabled' and p.context_revision=p_revision for share;
  return found;
end $$;
revoke all on function weft.plugin_import_lock(text,uuid) from public;
grant execute on function weft.plugin_import_lock(text,uuid) to weft_business;

-- The key of one version, by the rule of a kind that keeps its versions. Null when the number does
-- not fit.
create function weft.import_version_key(kind jsonb,p_version bigint) returns text
language sql immutable set search_path='' as $$
  select case when n>=0 and length(n::text)<=digits then (kind->>'key')||lpad(n::text,digits,'0') end
    from (select coalesce((kind#>>'{versions,downFrom}')::bigint-p_version,p_version) n,
      (kind#>>'{versions,digits}')::integer digits) rule
$$;
revoke all on function weft.import_version_key(jsonb,bigint) from public;

-- Where a kind that keeps its versions puts this one, and the record with the highest version of
-- its type, whoever wrote it: the higher of the version in the value and the number in the key.
-- The same statement proves the session, the owner, the second factor and the plugin.
create function weft.plugin_import_version(p_plugin text,p_kind text,p_version integer) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid:=weft.require_company();
  card weft.plugins%rowtype;
  kind jsonb;
  highest uuid;
  last bigint;
begin
  perform weft.require_open_session();
  perform weft.import_require_owner();
  select * into card from weft.plugins p where p.company_id=tenant and p.plugin_id=p_plugin
    and p.state='enabled' for share;
  select k into kind from jsonb_array_elements(card.manifest->'imports') k
    where k->>'id'=p_kind and k ? 'versions';
  if kind is null then return null; end if;
  select d.id,v.number into highest,last from weft.plugin_company_records d
    cross join lateral (select case when starts_with(d.record_key,kind->>'key')
      then substring(d.record_key from length(kind->>'key')+1) end tail) t
    cross join lateral (select max(n) number from unnest(array[
        case when jsonb_typeof(d.value->'version')='number' then (d.value->>'version')::numeric end,
        case when t.tail ~ '^[0-9]+$' and length(t.tail)=(kind#>>'{versions,digits}')::integer
          then coalesce((kind#>>'{versions,downFrom}')::numeric-t.tail::numeric,t.tail::numeric) end]) n
      where n between 1 and 2147483647 and n=trunc(n)) v
    where d.company_id=tenant and d.plugin=card.id and d.company_scoped
      and d.resource=kind->>'resource' and v.number is not null
    order by v.number desc,d.record_key collate "C" limit 1;
  return jsonb_build_object('key',weft.import_version_key(kind,p_version),'record',
    (select jsonb_build_object('value',d.value,'version',d.version,'last',last)
      from weft.plugin_company_records d where d.company_id=tenant and d.id=highest));
end $$;
revoke all on function weft.plugin_import_version(text,text,integer) from public;
grant execute on function weft.plugin_import_version(text,text,integer) to weft_business;

-- Record an import in the transaction that wrote it. The card names the kind, and its record
-- must hold the version that the fact declares.
create function weft.plugin_import_record(p_plugin text,p_kind text,p_version integer) returns void
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid:=weft.require_company();
  viewer uuid:=weft.import_require_owner();
  card weft.plugins%rowtype;
  fact uuid:=gen_random_uuid();
begin
  perform weft.lock_team(tenant);
  select * into card from weft.plugins p where p.company_id=tenant and p.plugin_id=p_plugin
    and p.state='enabled' for share;
  if not found or not exists(select from jsonb_array_elements(card.manifest->'imports') k
    join weft.plugin_company_records d on d.company_id=tenant and d.plugin=card.id
      and d.company_scoped and d.resource=k->>'resource' and d.record_key=
        case when k ? 'versions' then weft.import_version_key(k,p_version) else k->>'key' end
    where k->>'id'=p_kind and d.value->'version'=to_jsonb(p_version)) then
    raise exception 'settings import denied' using errcode='42501';
  end if;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.plugin.settings_imported',1,
    'plugin',card.id,'plugin_actions',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web',
    'core.plugin.settings_imported',1,'plugin',card.id,
    jsonb_build_object('kind',p_kind,'version',p_version));
  perform weft.close_attempt_row(fact);
end $$;
revoke all on function weft.plugin_import_record(text,text,integer) from public;
grant execute on function weft.plugin_import_record(text,text,integer) to weft_business;

-- The last 50 imports of a plugin that is on, newest first. The same statement proves the session,
-- the owner, the second factor and the plugin.
create function weft.plugin_imports(p_plugin text)
returns table(kind text,version integer,imported_at timestamptz,person text)
language plpgsql volatile security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid;
begin
  perform weft.require_open_session();
  viewer:=weft.import_require_owner();
  perform from weft.plugins p where p.company_id=tenant and p.plugin_id=p_plugin
    and p.state='enabled' for share;
  if not found then
    raise exception 'settings import denied' using errcode='42501';
  end if;
  return query select c.body->>'kind',(c.body->>'version')::integer,f.occurred_at,
      weft.person_name_for(viewer,f.actor_name::uuid)
    from weft.plugins p
    join weft.audit_facts f on f.company_id=p.company_id and f.target_kind='plugin' and f.target_id=p.id
    join weft.audit_content c on c.company_id=f.company_id and c.fact_id=f.id
    where p.company_id=tenant and p.plugin_id=p_plugin
      and f.action_id='core.plugin.settings_imported' and f.outcome='succeeded'
      and f.retain_until>statement_timestamp()
    order by f.occurred_at desc,f.id desc limit 50;
end $$;
revoke all on function weft.plugin_imports(text) from public;
grant execute on function weft.plugin_imports(text) to weft_business;
