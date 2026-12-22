-- SPDX-License-Identifier: AGPL-3.0-only
-- A delegation belongs to one credential generation. Rotation invalidates it.
alter table weft.connector_keys add column delegations jsonb not null default '{}';
alter table weft.connector_effects add column sender uuid, add column response_action text,
  add column authorization_hash bytea;
alter table weft.private_assets add column received_at timestamptz;
alter table weft.private_assets alter column received_at set default clock_timestamp();

create function weft.connector_delegation(p_reference uuid,p_action text,p_enable boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare viewer uuid := weft.connector_owner(); k weft.connector_keys; grants jsonb;
begin
  select * into k from weft.connector_keys where company_id=weft.require_company() and id=p_reference for update;
  if not found then return null; end if;
  grants := coalesce(k.delegations->p_reference::text,'{}');
  if p_enable is null then return grants; end if;
  if not exists(select from weft.plugins p, jsonb_array_elements(p.manifest->'connectors') c,
    jsonb_array_elements(c->'responses') r where p.company_id=k.company_id and p.id=k.plugin
    and (not p_enable or p.state='enabled') and c->>'id'=k.connector and r->>'action'=p_action)
    then return null; end if;
  if (grants ? p_action) <> p_enable then
    grants := case when p_enable then grants || jsonb_build_object(p_action,gen_random_uuid()) else grants-p_action end;
    update weft.connector_keys set delegations=jsonb_build_object(p_reference::text,grants) where id=p_reference;
    perform weft.plugin_fact(k.plugin,'connector_changed',viewer,
      array[case when p_enable then 'delegate' else 'revoke' end,k.connector,p_action]);
  end if;
  return grants;
end $$;

create function weft.connector_status(p_plugin uuid,p_effect uuid)
returns text language sql stable security definer set search_path='' as $$
  select status from weft.connector_effects where company_id=weft.require_company()
    and plugin=p_plugin and effect=p_effect and sender=weft.require_web_credential()
$$;

-- Only the trusted host receives the sealed credential. The runner receives
-- a validated JSON value or a receipt. No provider data enters the effect log.
create function weft.connector_response(p_plugin uuid,p_token bytea,p_target uuid,p_call jsonb,p_phase text,p_reference uuid,p_bytes bytea)
returns table(card jsonb,reference uuid,origin text,key_id text,sealed bytea,asset uuid,authorization_context text)
language plpgsql security definer set search_path='' as $$
declare tenant uuid := weft.require_company(); viewer uuid := weft.require_web_credential();
  k weft.connector_keys; spec jsonb; rule jsonb; evidence jsonb; entry jsonb; subject uuid;
  links jsonb := '{}'; binding jsonb; grant_id text; stamp bytea; sites jsonb := '{}';
  request_id uuid := (p_call->>'effect')::uuid; plugin_name text;
begin
  perform weft.lock_team(tenant);
  select p.manifest,p.plugin_id into card,plugin_name from weft.plugins p
    where p.company_id=tenant and p.id=p_plugin and p.state='enabled' for share;
  if not found or (weft.plugin_context_for(p_token,viewer,plugin_name,'core.plugin.records@1',p_target,clock_timestamp())).id is null then return; end if;
  select * into k from weft.connector_keys where company_id=tenant and plugin=p_plugin
    and connector=p_call->>'connector' for share;
  if not found or (p_phase<>'prepare' and k.id is distinct from p_reference) then return; end if;
  select c,r into spec,rule from jsonb_array_elements(card->'connectors') c,
    jsonb_array_elements(c->'responses') r where c->>'id'=k.connector and r->>'action'=p_call->>'action';
  if not found or spec->>'baseUrl' is distinct from 'configured-at-install' then return; end if;
  grant_id := k.delegations->k.id::text->>(rule->>'action');
  if not weft.sales_owner(viewer) and grant_id is null then return; end if;
  evidence := card#>'{data,consentEvidence}';
  if (jsonb_array_length(p_call->'subjects') between 1 and 64 and
    weft.company_declared(card,evidence->>'state','update',array['value']) and
    weft.company_declared(card,evidence->>'proof','read',array['version'])) is not true then return; end if;
  for entry in select value from jsonb_array_elements(p_call->'subjects') loop
    subject := (entry->>'subject')::uuid;
    if links ? subject::text then return; end if;
    select sites || jsonb_build_object(subject::text,c.site_id) into sites from weft.contacts c
      where c.company_id=tenant and c.id=subject and c.merged_into is null and c.assignee=viewer
      and c.site_id=any(weft.person_sites(viewer))
      and 'files'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)) for share;
    if not found then return; end if;
    select jsonb_build_object('proof',d.id,'proofVersion',d.version,'state',st.id,'version',st.version)
      into binding from weft.plugin_company_records st join weft.plugin_company_records d
      on d.company_id=st.company_id and d.plugin=st.plugin
      where st.company_id=tenant and st.plugin=p_plugin and st.resource=evidence->>'state'
      and d.resource=evidence->>'proof' and st.record_key=entry->>'state' and d.record_key=entry->>'proof'
      and to_jsonb(st.version)=entry->'version' and to_jsonb(d.version)=entry->'proofVersion' for share;
    if not found or weft.valid_evidence(subject,rule->>'purpose',binding) is not true then return; end if;
    links := links || jsonb_build_object(subject::text,binding);
  end loop;
  if (links ? p_target::text) is not true then return; end if;
  authorization_context := jsonb_build_array(tenant,p_plugin,request_id,viewer,k.id,grant_id,sites,links,rule,p_target)::text;
  stamp := decode(p_call->>'authorizationMac','hex');
  if p_phase <> 'prepare' and octet_length(stamp) is distinct from 32 then return; end if;
  reference := k.id; origin := k.origin; key_id := k.key_id;
  if p_phase='claim' then
    insert into weft.connector_effects(company_id,plugin,connector,effect,sender,response_action,authorization_hash)
      values(tenant,p_plugin,k.connector,request_id,viewer,rule->>'action',stamp) on conflict do nothing;
    if not found then return; end if;
    sealed := k.sealed;
  elsif p_phase='save' then
    update weft.connector_effects set status='sent' where company_id=tenant and effect=request_id
      and plugin=p_plugin and connector=k.connector and sender=viewer and authorization_hash=stamp and status='uncertain';
    if not found then return; end if;
    if rule->>'kind'='asset' then
      if (octet_length(p_bytes) between 1 and least(8388608,(rule->>'maxBytes')::integer)) is not true
        then raise exception 'invalid asset'; end if;
      perform weft.disk_admits('upload');
      asset := gen_random_uuid();
      perform weft.bind_subjects('asset',asset,p_target,jsonb_build_object('origin','asset',
        'subjects',(select jsonb_agg(x) from jsonb_object_keys(links) x),'label','consent'),false);
      insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,consent_purpose,bindings)
        values(tenant,asset,'consent',case rule->>'extension'
          when 'pdf' then 'application/pdf' when 'png' then 'image/png' when 'jpeg' then 'image/jpeg'
          else 'application/octet-stream' end,asset::text||'.'||(rule->>'extension'),
          p_bytes,sha256(p_bytes),rule->>'purpose',links);
      if weft.asset_visible(asset) is not true then raise exception 'asset denied'; end if;
    end if;
  elsif p_phase<>'prepare' then return;
  end if;
  return next;
end $$;
revoke all on function weft.connector_delegation(uuid,text,boolean) from public;
grant execute on function weft.connector_delegation(uuid,text,boolean) to weft_business;
revoke all on function weft.connector_status(uuid,uuid) from public;
grant execute on function weft.connector_status(uuid,uuid) to weft_business;
revoke all on function weft.connector_response(uuid,bytea,uuid,jsonb,text,uuid,bytea) from public;
grant execute on function weft.connector_response(uuid,bytea,uuid,jsonb,text,uuid,bytea) to weft_business;

create or replace function weft.contact_private_assets(p_contact uuid)
returns table(id uuid, display_name text, media_type text, byte_size integer)
language plpgsql stable security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
begin
  perform weft.require_web_credential();
  if p_contact is null then return; end if;
  return query
    select a.id, a.display_name, a.media_type, octet_length(a.original)
      from weft.private_assets a
      join weft.record_subjects s
        on s.company_id = a.company_id
       and s.record_id = a.id
       and s.kind = 'asset'
       and s.ended_at is null
     where a.company_id = tenant
       and s.subject_id = p_contact
       and a.revoked_at is null
       and weft.asset_visible(a.id) is true
     order by coalesce((select max(i.original_created_at) from weft.import_records i
       where i.company_id=a.company_id and i.target_kind='asset' and i.target_id=a.id),a.received_at) desc nulls last,a.id;
end $$;
