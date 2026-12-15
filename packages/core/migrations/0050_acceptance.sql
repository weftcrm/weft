-- SPDX-License-Identifier: AGPL-3.0-only
-- A repeated disable still expresses intent. Cancel automatic recovery under
-- the same team lock as the transition, even if the state did not change.
create or replace function weft.plugin_change(p_operation text, p_plugin_id text) returns text
language plpgsql volatile security definer set search_path = ''
as $$
declare answer text;
begin
  if p_operation is null or p_operation not in ('enable','disable','uninstall') then
    return 'invalid';
  end if;
  answer := weft.plugin_transition(p_operation,p_plugin_id,null);
  if answer in ('enabled','disabled','unchanged') then
    if p_operation='disable' then
      update weft.plugins set sales_resume=null where plugin_id=p_plugin_id and sales_resume is not null;
    end if;
    if p_plugin_id='com.weft.vendite' and (p_operation='disable' or (p_operation='enable' and answer='unchanged'))
       and pg_catalog.current_setting('weft.sales_auto_disable',true) is distinct from 'yes'
       and pg_catalog.current_setting('weft.sales_auto_enable',true) is distinct from 'yes' then
      update weft.plugins set sales_resume=null where sales_resume in
        (select id from weft.plugins where plugin_id=p_plugin_id);
    end if;
  end if;
  return answer;
end
$$;

-- A manual enable can also come through plugin_install. A restore keeps the
-- same provider id, even when the barrier leaves the restored row disabled.
create function weft.sales_forget_dependants() returns trigger
language plpgsql set search_path = ''
as $$
begin
  if pg_catalog.current_setting('weft.sales_auto_enable',true) is distinct from 'yes'
     and pg_catalog.current_setting('weft.sales_auto_disable',true) is distinct from 'yes' then
    update weft.plugins set sales_resume=null where sales_resume=new.id;
  end if;
  return new;
end
$$;
revoke all on function weft.sales_forget_dependants() from public;
create trigger sales_forget_dependants after update of state on weft.plugins
  for each row when (new.plugin_id='com.weft.vendite' and
    (old.state='uninstalled_retained' or new.state='enabled'))
  execute function weft.sales_forget_dependants();

-- Eight fixed positions in chapter order. Never store free text from the form.
alter table weft.companies add column acceptance text not null default '00000000'
  check (acceptance ~ '^[01]{8}$');
insert into weft_meta.resource_fields(resource,field) values ('company','acceptance');
update weft_meta.ready_role_grants set fields=fields||array['acceptance']
  where role_key='owner' and resource='company' and operation in ('read','update') and scope='all';
do $$
declare
  prior text := pg_catalog.current_setting('weft.company_id',true);
  company uuid;
begin
  alter table weft.companies no force row level security;
  for company in select id from weft.companies loop
    perform pg_catalog.set_config('weft.company_id',company::text,true);
    update weft.role_grants g set fields=g.fields||array['acceptance']
      from weft.roles r where r.company_id=company and r.ready_key='owner'
      and g.role_id=r.id and g.resource='company' and g.operation in ('read','update') and g.scope='all';
  end loop;
  perform pg_catalog.set_config('weft.company_id',coalesce(prior,''),true);
  alter table weft.companies force row level security;
end
$$;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
values ('core.acceptance.changed',1,'company','{}',365,'company','update','{acceptance}',true);

create function weft.acceptance_checklist(p_steps text) returns text
language plpgsql volatile security definer set search_path = ''
as $$
declare
  company uuid := weft.require_company();
  person uuid;
  prior text;
  fact uuid := pg_catalog.gen_random_uuid();
begin
  perform weft.lock_team(company);
  person := weft.require_full_person();
  if not exists (select from weft.user_roles u join weft.roles r on r.id=u.role_id
      where u.user_id=person and r.ready_key='owner') then return null; end if;
  select acceptance into strict prior from weft.companies where id=company;
  if p_steps is null or p_steps=prior then return prior; end if;
  perform weft.open_action_attempt(fact,'user',person::text,'web','core.acceptance.changed',1,
    'company',company,'acceptance',60);
  perform weft.team_effect(fact,'core.acceptance.changed','company',company);
  update weft.companies set acceptance=p_steps where id=company;
  update weft.team_effects set previous=array[prior,p_steps] where id=fact;
  perform weft.write_action_fact(fact,'succeeded','user',person::text,'web',
    'core.acceptance.changed',1,'company',company,pg_catalog.jsonb_build_object('previous',array[prior,p_steps]));
  perform weft.close_attempt_row(fact);
  return p_steps;
end
$$;
revoke all on function weft.acceptance_checklist(text) from public;
grant execute on function weft.acceptance_checklist(text) to weft_business;
