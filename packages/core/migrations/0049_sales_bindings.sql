-- SPDX-License-Identifier: AGPL-3.0-only
-- Default installation retains its original assignments. Disabling suspends
-- an assignment. A replacement takes it away, even if Vendite returns later.
alter table weft.plugins add column sales_bindings text[] not null default '{}';

-- A purge must not turn a later reinstall into a first install.
alter table weft.companies add column sales_initialized boolean not null default false;
alter table weft.plugins add column sales_resume uuid;
alter table weft.companies no force row level security;
alter table weft.plugins no force row level security;
update weft.companies c set sales_initialized=true where exists (
  select from weft.plugins p where p.company_id=c.id and p.plugin_id='com.weft.vendite'
    and p.manifest->>'publisher'='weft');
alter table weft.companies force row level security;
update weft.plugins set sales_bindings = '{sales.products,sales.deals,sales.quotes,sales.orders}'
 where plugin_id='com.weft.vendite' and manifest->>'publisher'='weft';
alter table weft.plugins force row level security;

-- The company lock serializes lifecycle changes. Unique indexes also
-- enforce single assignment independently of the caller.
create unique index sales_quote_provider on weft.plugins(company_id) where 'sales.quotes'=any(sales_bindings);
create unique index sales_order_provider on weft.plugins(company_id) where 'sales.orders'=any(sales_bindings);
create unique index sales_deal_provider on weft.plugins(company_id) where 'sales.deals'=any(sales_bindings);
create unique index sales_product_provider on weft.plugins(company_id) where 'sales.products'=any(sales_bindings);

create function weft.sales_defaults() returns trigger language plpgsql set search_path = ''
as $$
begin
  if tg_op='UPDATE' then
    if old.manifest is distinct from new.manifest and old.plugin_id <> 'com.weft.vendite' then
      new.sales_bindings := '{}';
    end if;
    return new;
  end if;
  if new.plugin_id='com.weft.vendite' and new.manifest->>'publisher'='weft' then
    update weft.companies set sales_initialized=true where id=new.company_id and not sales_initialized;
    if not found then return new; end if;
    new.sales_bindings := array(select cap from pg_catalog.unnest(
      array['sales.products','sales.deals','sales.quotes','sales.orders']) cap
      where not exists (select from weft.plugins p where cap=any(p.sales_bindings)));
  end if;
  return new;
end
$$;
revoke all on function weft.sales_defaults() from public;
create trigger sales_defaults before insert or update of manifest on weft.plugins for each row execute function weft.sales_defaults();

create function weft.sales_provider(cap text) returns text language sql stable set search_path = ''
as $$
  select plugin_id from weft.plugins where state='enabled' and cap=any(sales_bindings)
    and manifest #>> array['providesCapabilities',cap] in ('1','1.0','1.0.0')
$$;
revoke all on function weft.sales_provider(text) from public;

create or replace function weft.quote_sales_on() returns boolean language sql stable security definer set search_path = ''
as $$ select weft.sales_provider('sales.quotes') is not null $$;
create or replace function weft.order_sales_on() returns boolean language sql stable set search_path = ''
as $$ select weft.quote_sales_on() and weft.sales_provider('sales.orders') is not null $$;

create function weft.sales_available(cap text) returns boolean language plpgsql stable security definer set search_path = ''
as $$
begin
  perform weft.require_full_person();
  if cap is null then
    return exists (select from weft.plugins p cross join lateral pg_catalog.unnest(p.sales_bindings) k
      where p.plugin_id<>'com.weft.vendite' and weft.sales_provider(k)=p.plugin_id);
  end if;
  return weft.sales_provider(cap) is not null;
end
$$;
revoke all on function weft.sales_available(text) from public;
grant execute on function weft.sales_available(text) to weft_business;

-- A merge updates the same rows as a direct change. Abort the entire
-- transaction, including any earlier moves, if a provider is unavailable.
create function weft.sales_guard() returns trigger language plpgsql set search_path = ''
as $$
begin
  if weft.sales_provider(tg_argv[0]) is null or
     pg_catalog.current_setting('weft.sales_barrier',true)='closed' then
    raise exception 'Sales is off' using errcode='55000';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end
$$;
revoke all on function weft.sales_guard() from public;
create trigger deal_sales before insert or update or delete on weft.deals
  for each row execute function weft.sales_guard('sales.deals');
create trigger stage_sales before update or delete on weft.deal_stages
  for each row execute function weft.sales_guard('sales.deals');
create trigger stage_add_sales before insert on weft.deal_stages
  for each row when (new.ready_key is null) execute function weft.sales_guard('sales.deals');
create trigger merge_sales before update of contact_id on weft.quotes
  for each row when (new.contact_id is distinct from old.contact_id) execute function weft.sales_guard('sales.quotes');

create function weft.sales_no_truncate() returns trigger language plpgsql set search_path = ''
as $$
begin
  raise exception 'sales records cannot be truncated (%)', tg_table_name using errcode='42501';
end
$$;
revoke all on function weft.sales_no_truncate() from public;

create trigger products_sales before insert or update or delete on weft.products
  for each row execute function weft.sales_guard('sales.products');
create trigger product_variants_sales before insert or update or delete on weft.product_variants
  for each row execute function weft.sales_guard('sales.products');
create trigger price_lists_sales before insert or update or delete on weft.price_lists
  for each row execute function weft.sales_guard('sales.products');
create trigger prices_sales before insert or update or delete on weft.prices
  for each row execute function weft.sales_guard('sales.products');
create trigger deals_no_truncate before truncate on weft.deals
  for each statement execute function weft.sales_no_truncate();
create trigger deal_stages_no_truncate before truncate on weft.deal_stages
  for each statement execute function weft.sales_no_truncate();
create trigger deal_moves_no_truncate before truncate on weft.deal_moves
  for each statement execute function weft.sales_no_truncate();
create trigger products_no_truncate before truncate on weft.products
  for each statement execute function weft.sales_no_truncate();
create trigger product_variants_no_truncate before truncate on weft.product_variants
  for each statement execute function weft.sales_no_truncate();
create trigger price_lists_no_truncate before truncate on weft.price_lists
  for each statement execute function weft.sales_no_truncate();
create trigger prices_no_truncate before truncate on weft.prices
  for each statement execute function weft.sales_no_truncate();

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
values ('core.plugin.bound',1,'plugin','{}',365,'plugin','update','{lifecycle}',true),
       ('core.plugin.suspended',1,'plugin','{plugin_integrity}',365,'plugin','update','{lifecycle}',true);

create function weft.sales_owner(person uuid) returns boolean language sql stable set search_path = ''
as $$
  select exists (select from weft.user_roles u join weft.roles r on r.id=u.role_id
    where u.user_id=person and r.ready_key='owner') and weft.can_manage_plugins(person)
$$;
revoke all on function weft.sales_owner(uuid) from public;

-- Only enabled consumers are affected. UNION also bounds cycles.
create function weft.sales_dependants(provider text) returns setof text language sql stable set search_path = ''
as $$
  with recursive affected(id) as (
    select provider
    union
    select c.plugin_id from affected a join weft.plugins p on p.plugin_id=a.id
      join weft.plugins c on c.state='enabled' and (c.manifest->'requiresCapabilities') ?| p.sales_bindings
  ) select id from affected where id<>provider order by id
$$;
revoke all on function weft.sales_dependants(text) from public;

create function weft.sales_suspend() returns trigger language plpgsql set search_path = ''
as $$
declare
  consumer weft.plugins%rowtype;
  person uuid;
  resume uuid := new.sales_resume;
  identity_fields text[];
  call_id uuid;
  attempt weft.action_attempts%rowtype;
begin
  begin
    person := weft.require_open_session();
  exception when insufficient_privilege then
    -- Quarantine initiated by the host has no person session.
    person := null;
  end;
  if new.plugin_id='com.weft.vendite' and new.state='disabled' and not new.integrity_failed
     and pg_catalog.current_setting('weft.sales_auto_disable',true)='yes' then
    resume := new.id;
  end if;
  for consumer in select c.* from weft.plugins c where c.state='enabled'
      and (c.manifest->'requiresCapabilities') ?| old.sales_bindings order by c.plugin_id loop
    update weft.plugins set state='disabled',sales_resume=resume where id=consumer.id and state='enabled';
    if found then
      update weft.plugin_jobs set state='cancelled' where plugin=consumer.id and state='queued';
      identity_fields := weft.plugin_identity(consumer)||old.plugin_id;
      if person is not null then
        perform weft.plugin_fact(consumer.id,'suspended',person,identity_fields);
      else
        -- plugin_fact reserves its system path for retention. Quarantine
        -- uses the integrity actor with the same team effect and receipt.
        call_id := pg_catalog.gen_random_uuid();
        perform weft.open_action_attempt(call_id,'system','plugin_integrity','cli',
          'core.plugin.suspended',1,'plugin',consumer.id,'plugin_lifecycle',60);
        select a.* into strict attempt from weft.action_attempts a where a.id=call_id;
        perform weft.team_effect_begin(attempt);
        update weft.team_effects set previous=identity_fields where id=call_id;
        perform weft.write_action_fact(call_id,'succeeded','system','plugin_integrity','cli',
          'core.plugin.suspended',1,'plugin',consumer.id,pg_catalog.jsonb_build_object('previous',identity_fields));
        perform weft.close_attempt_row(call_id);
      end if;
    end if;
  end loop;
  return new;
end
$$;
revoke all on function weft.sales_suspend() from public;
create trigger sales_suspend after update of state on weft.plugins
  for each row when (old.state='enabled' and new.state<>'enabled' and pg_catalog.cardinality(old.sales_bindings)>0)
  execute function weft.sales_suspend();

-- Extend the admission check used by install, restore and enable.
alter function weft.tax_capability_refusal(jsonb) rename to tax_requirement_refusal;
create function weft.tax_capability_refusal(p_manifest jsonb) returns text language plpgsql volatile security definer set search_path = ''
as $$
begin
  if exists (select from pg_catalog.jsonb_each_text(p_manifest->'requiresCapabilities') r
      where r.key like 'sales.%' and (weft.sales_provider(r.key) is null
        or r.value not in ('1','1.0','1.0.0','^1','^1.0','^1.0.0','>=1 <2','>=1.0.0 <2.0.0'))) then
    return 'capability_missing';
  end if;
  return weft.tax_requirement_refusal(p_manifest);
end
$$;
revoke all on function weft.tax_capability_refusal(jsonb) from public;

-- A manual enable, removal or restore ends the suspension for this installation.
create function weft.sales_clear_resume() returns trigger language plpgsql set search_path = ''
as $$
begin
  new.sales_resume := null;
  return new;
end
$$;
revoke all on function weft.sales_clear_resume() from public;
create trigger sales_clear_resume before update of state on weft.plugins
  for each row when (new.state<>'disabled') execute function weft.sales_clear_resume();

-- Only the gate reconciliation writes ready after a barrier outage. Recover
-- in dependency order, through normal admission, without recreating jobs.
create function weft.sales_recover() returns trigger language plpgsql set search_path = ''
as $$
declare
  consumer text;
  restored boolean;
begin
  if not exists (select from weft.plugins where id=new.plugin and plugin_id='com.weft.vendite'
      and manifest->>'publisher'='weft' and state='enabled') then return new; end if;
  loop
    restored := false;
    for consumer in select p.plugin_id from weft.plugins p
      where p.state='disabled' and p.sales_resume=new.plugin and not p.integrity_failed
        and not exists (select from weft_meta.official_plugins o where o.plugin_id=p.plugin_id)
        and weft.tax_capability_refusal(p.manifest) is null order by p.plugin_id
    loop
      if weft.plugin_transition('enable',consumer,null,true)='enabled' then restored := true; end if;
    end loop;
    exit when not restored;
  end loop;
  update weft.plugins set sales_resume=null where sales_resume=new.plugin;
  return new;
end
$$;
revoke all on function weft.sales_recover() from public;
create trigger sales_recover after update of value on weft.plugin_data
  for each row when (new.resource='vendite.settings' and new.record_key='gate'
    and old.value #>> '{}' like 'barrier_report_%' and new.value='"ready"'::jsonb)
  execute function weft.sales_recover();

create function weft.sales_options() returns table(plugin text, offered jsonb, required jsonb,
  bound text[], dependants text[], may_bind boolean) language plpgsql stable security definer set search_path = ''
as $$
declare person uuid := weft.require_full_person();
begin
  if not weft.can_manage_plugins(person) then return; end if;
  return query select p.plugin_id,p.manifest->'providesCapabilities',p.manifest->'requiresCapabilities',
    p.sales_bindings,case when p.state='enabled' then array(select weft.sales_dependants(p.plugin_id))
      else '{}'::text[] end,weft.sales_owner(person) and p.state='enabled'
    from weft.plugins p where p.state in ('enabled','disabled');
end
$$;
revoke all on function weft.sales_options() from public;
grant execute on function weft.sales_options() to weft_business;

-- Vendite uses the built-in reader. Replacement cards must request the
-- corresponding record and fields. This check grants no plugin data access.
create function weft.sales_reader(card jsonb, cap text) returns boolean
language sql immutable set search_path = ''
as $$
  select (card->>'id'='com.weft.vendite' and card->>'publisher'='weft') or exists (
    select from (values
      ('sales.quotes','sales.quote',array['number','lines']),
      ('sales.orders','sales.order',array['number','lines']),
      ('sales.deals','sales.deal',array['title','stage']),
      ('sales.products','sales.product',array['name'])
    ) contract(capability,resource,fields)
    join lateral pg_catalog.jsonb_array_elements(card #> '{data,grants}') g on
      g->>'resource'=contract.resource and g->>'op'='read' and g->'fields' ?& contract.fields
    where contract.capability=cap and (card #> '{data,adds,recordTypes}') ? contract.resource
  )
$$;
revoke all on function weft.sales_reader(jsonb,text) from public;

-- The host reads through the same v1 adapter used by all declarative
-- providers. Serialize the probe and binding with lifecycle and sale writes.
create function weft.sales_bind(p_plugin text, cap text, p_failed boolean default false) returns setof jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  person uuid;
  candidate weft.plugins%rowtype;
  prior text;
begin
  perform weft.lock_team(weft.require_company());
  person := weft.require_open_session();
  select * into candidate from weft.plugins p where p.plugin_id=p_plugin and p.state='enabled'
    and p.manifest #>> array['providesCapabilities',cap] in ('1','1.0','1.0.0');
  if not weft.sales_owner(person) or candidate.id is null or cap not in
      ('sales.quotes','sales.orders','sales.deals','sales.products') or
      (candidate.manifest->'requiresCapabilities') ? cap then
    perform weft.plugin_fact(coalesce(candidate.id,pg_catalog.gen_random_uuid()),'bound',person,null);
    return next '{"answer":"denied"}'::jsonb;
    return;
  end if;
  if p_failed or weft.sales_reader(candidate.manifest,cap) is not true then
    perform weft.plugin_fact(candidate.id,'bound',person,null);
    return next '{"answer":"incompatible"}'::jsonb;
    return;
  end if;
  if cap=any(candidate.sales_bindings) then
    return next '{"answer":"unchanged"}'::jsonb;
    return;
  end if;
  -- The assignment and its fact are provisional. The host checks these
  -- rows and the original files before committing the viewer transaction.
  if cap in ('sales.quotes','sales.orders') then
    return query select pg_catalog.jsonb_build_object('id',q.id,'number',q.number,
      'document',weft.quote_document_for(q.id),'sha',pg_catalog.encode(q.signed_sha256,'hex'),
      'size',q.signed_size,'count',(select count(*) from weft.quote_lines l where l.quote_id=q.id))
      from weft.quotes q;
    return query select pg_catalog.jsonb_build_object('id',r.id,'number',r.number,'document',r.document)
      from weft.order_revisions r;
  elsif cap='sales.deals' then
    return query select pg_catalog.to_jsonb(d) from weft.deals d;
  else
    return query select pg_catalog.to_jsonb(p) from weft.products p
      union all select pg_catalog.to_jsonb(v) from weft.product_variants v
      union all select pg_catalog.to_jsonb(l) from weft.price_lists l
      union all select pg_catalog.to_jsonb(i) from weft.prices i;
  end if;

  update weft.plugins set sales_bindings=pg_catalog.array_remove(sales_bindings,cap)
    where cap=any(sales_bindings) returning plugin_id into prior;
  update weft.plugins set sales_bindings=sales_bindings||cap where id=candidate.id;
  perform weft.plugin_fact(candidate.id,'bound',person,weft.plugin_identity(candidate)||pg_catalog.array_remove(array[cap,prior],null));
  return next '{"answer":"bound"}'::jsonb;
end
$$;
revoke all on function weft.sales_bind(text,text,boolean) from public;
grant execute on function weft.sales_bind(text,text,boolean) to weft_business;

-- Match the two follow-up actions on the creation path. Amendments do
-- not change the deal or the contact and need neither additional grant.
alter function weft.order_for(uuid,uuid) rename to order_view;
revoke all on function weft.order_view(uuid,uuid) from weft_business;
create function weft.order_for(p_quote uuid,p_revision uuid) returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  person uuid := weft.require_full_person();
  view jsonb := weft.order_view(p_quote,p_revision);
begin
  if view->>'id' is null and view->>'canEdit'='true' and not exists (
    select from weft.quotes q join weft.contacts c on c.id=q.contact_id
      join weft.contact_statuses s on s.id=c.status_id
    where q.id=p_quote
      and (q.deal_id is null or (weft.sales_provider('sales.deals') is not null
        and weft.grant_covers(person,'deal','update','{stage}',q.deal_id,array[c.site_id],c.assignee)))
      and ((q.deal_id is not null and s.type='customer') or
        weft.grant_covers(person,'contact','update','{status}',c.id,array[c.site_id],c.assignee))
  ) then return view || '{"canEdit":false}'::jsonb; end if;
  return view;
end
$$;
revoke all on function weft.order_for(uuid,uuid) from public;
grant execute on function weft.order_for(uuid,uuid) to weft_business;

-- Plugin managers can inspect a consumer's resolution. This is not a plugin RPC.
create function weft.sales_resolve(consumer text, cap text) returns text
language plpgsql stable security definer set search_path = ''
as $$
begin
  if not weft.can_manage_plugins(weft.require_full_person()) then return null; end if;
  return (select weft.sales_provider(cap) from weft.plugins p where p.plugin_id=consumer
    and p.state='enabled' and (p.manifest->'requiresCapabilities') ? cap);
end
$$;
revoke all on function weft.sales_resolve(text,text) from public;
grant execute on function weft.sales_resolve(text,text) to weft_business;

-- A same-stage move can still run the customer follow without an UPDATE.
alter function weft.deal_move(uuid,uuid,uuid) rename to deal_move_enabled;
revoke all on function weft.deal_move_enabled(uuid,uuid,uuid) from weft_business;
create function weft.deal_move(p_call uuid,p_deal uuid,p_stage uuid) returns text[]
language plpgsql volatile security definer set search_path = ''
as $$
begin
  perform weft.lock_team(weft.require_company());
  if weft.sales_provider('sales.deals') is null then
    raise exception 'Sales is off' using errcode='55000';
  end if;
  return weft.deal_move_enabled(p_call,p_deal,p_stage);
end
$$;
revoke all on function weft.deal_move(uuid,uuid,uuid) from public;
grant execute on function weft.deal_move(uuid,uuid,uuid) to weft_business;

-- Preserve the existing permission and signed-document refusals. Do not
-- reveal a hidden deal or quote through the contact merge preview.
alter function weft.contact_merge_reason(uuid,uuid,uuid) rename to contact_merge_reason_before_sales;
create function weft.contact_merge_reason(p_person uuid,p_survivor uuid,p_absorbed uuid)
returns text language sql stable set search_path = ''
as $$
  select coalesce(weft.contact_merge_reason_before_sales(p_person,p_survivor,p_absorbed),
    case when (weft.sales_provider('sales.deals') is null and exists
        (select from weft.deals where contact_id=p_absorbed))
      or (not weft.quote_sales_on() and exists
        (select from weft.quotes where contact_id=p_absorbed))
    then 'merge' end)
$$;
revoke all on function weft.contact_merge_reason(uuid,uuid,uuid) from public;

alter function weft.contact_undoable_merge(uuid,uuid,uuid) rename to contact_undoable_before_sales;
create function weft.contact_undoable_merge(p_person uuid,p_survivor uuid,p_absorbed uuid)
returns weft.contact_merges language plpgsql stable security definer set search_path = ''
as $$
declare
  latest weft.contact_merges%rowtype := weft.contact_undoable_before_sales(p_person,p_survivor,p_absorbed);
begin
  if exists (select from weft.contact_merge_moves v where v.merge_id=latest.id and
    ((v.kind='deal' and weft.sales_provider('sales.deals') is null)
      or (v.kind='quote' and not weft.quote_sales_on()))) then return null; end if;
  return latest;
end
$$;
revoke all on function weft.contact_undoable_merge(uuid,uuid,uuid) from public;
