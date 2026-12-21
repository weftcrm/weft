-- SPDX-License-Identifier: AGPL-3.0-only
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team) values
  ('core.plugin.number.reserved',1,'company','{}',365,'company','update','{import}',false);

create function weft.reserve_plugin_number(p_session uuid,p_token_hash bytea,p_batch_key text,
  p_plugin text,p_series text,p_number bigint) returns bigint
language plpgsql volatile security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  sess weft.import_sessions%rowtype;
  installation uuid;
  counter uuid;
  previous bigint;
  fact uuid := gen_random_uuid();
begin
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session,p_token_hash,'subject_records',p_batch_key);
  if p_batch_key is distinct from sess.batch_key or sess.adapter_version <> 1
    or (p_number between 1 and 9007199254740991) is not true then
    raise exception 'invalid number reservation' using errcode='22023';
  end if;
  select id into installation from weft.plugins where company_id=tenant and plugin_id=p_plugin
    and state='enabled' and (manifest#>'{data,adds,numberSeries}') ? p_series for share;
  if not found then raise exception 'undeclared series' using errcode='42501'; end if;

  -- Use the same lock order as allocate_number, leaving historical slots unassigned.
  insert into weft.plugin_counters(company_id,plugin_id,series,last_number)
    values(tenant,p_plugin,p_series,0) on conflict do nothing;
  select id,last_number into strict counter,previous from weft.plugin_counters
    where company_id=tenant and plugin_id=p_plugin and series=p_series for update;
  if previous >= p_number then return previous; end if;
  update weft.plugin_counters set last_number=p_number where company_id=tenant and id=counter;
  perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.plugin.number.reserved',1,
    'company',tenant,'plugin_actions',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.plugin.number.reserved',1,
    'company',tenant,jsonb_build_object('installation',installation,'counter',counter,
      'session',p_session,'previous',previous,'number',p_number));
  perform weft.close_attempt_row(fact);
  return p_number;
end $$;
revoke all on function weft.reserve_plugin_number(uuid,bytea,text,text,text,bigint) from public;
grant execute on function weft.reserve_plugin_number(uuid,bytea,text,text,text,bigint) to weft_business;
