-- SPDX-License-Identifier: AGPL-3.0-only
create table weft.inbound_keys (
 company_id uuid not null, plugin uuid not null, connector text not null, action text not null,
 reference uuid unique not null, key_id text not null, sealed bytea not null, proof_hash bytea not null,
 id uuid generated always as (reference) stored, unique(company_id,id),
 attempts timestamptz[] not null default '{}',
 primary key(company_id,plugin,connector,action),
 foreign key(company_id,plugin) references weft.plugins(company_id,id) on delete cascade
);
create table weft.connector_inbox (
 company_id uuid not null, plugin uuid not null, connector text not null, action text not null,
 id uuid not null default gen_random_uuid(), unique(company_id,id),
 event_id text not null check(octet_length(event_id) between 1 and 128),
 reference uuid not null, payload bytea not null, received_at timestamptz not null default now(),
 primary key(company_id,plugin,connector,action,event_id),
 foreign key(company_id,plugin) references weft.plugins(company_id,id) on delete cascade
);
create table weft.connector_effects (
 company_id uuid not null, plugin uuid not null, connector text not null, effect uuid not null,
 id uuid generated always as (effect) stored, unique(company_id,id),
 status text not null default 'uncertain' check(status in ('uncertain','sent','verified')),
 started_at timestamptz not null default clock_timestamp(),
 primary key(company_id,effect),
 foreign key(company_id,plugin) references weft.plugins(company_id,id) on delete cascade
);
alter table weft.inbound_keys enable row level security;
alter table weft.inbound_keys force row level security;
create policy connector_company on weft.inbound_keys using (company_id=weft.current_company_id());
alter table weft.connector_inbox enable row level security;
alter table weft.connector_inbox force row level security;
create policy connector_company on weft.connector_inbox using (company_id=weft.current_company_id());
alter table weft.connector_effects enable row level security;
alter table weft.connector_effects force row level security;
create policy connector_company on weft.connector_effects using (company_id=weft.current_company_id());

create or replace function weft.connector_forget() returns trigger
  language plpgsql security definer set search_path='' as $$
declare prior text := pg_catalog.current_setting('weft.company_id',true);
begin
  perform pg_catalog.set_config('weft.company_id',old.company_id::text,true);
  delete from weft.connector_keys where company_id=old.company_id and plugin=old.id;
  delete from weft.inbound_keys where company_id=old.company_id and plugin=old.id;
  perform pg_catalog.set_config('weft.company_id',coalesce(prior,''),true);
  return new;
end $$;

create function weft.inbound_change(p_plugin uuid,p_connector text,p_action text,p_old uuid,p_new uuid,p_key text,p_sealed bytea,p_hash bytea)
returns boolean language plpgsql security definer set search_path='' as $$
declare company uuid := weft.require_company(); person uuid := weft.connector_owner();
begin
 if p_new is null then
   delete from weft.inbound_keys where company_id=company and plugin=p_plugin and connector=p_connector and action=p_action and reference=p_old;
 else
   perform 1 from weft.plugins p cross join lateral pg_catalog.jsonb_array_elements(p.manifest->'connectors') d(item)
    where p.company_id=company and p.id=p_plugin and p.state='enabled' and d.item->>'id'=p_connector
      and d.item->'inbound' ? p_action for share of p;
   if not found then return false; end if;
   if p_old is null then
     insert into weft.inbound_keys(company_id,plugin,connector,action,reference,key_id,sealed,proof_hash)
       values(company,p_plugin,p_connector,p_action,p_new,p_key,p_sealed,p_hash) on conflict do nothing;
   else
     update weft.inbound_keys set reference=p_new,key_id=p_key,sealed=p_sealed,proof_hash=p_hash,attempts='{}'
       where company_id=company and plugin=p_plugin and connector=p_connector and action=p_action and reference=p_old and p_new<>p_old;
   end if;
 end if;
 if not found then return false; end if;
 perform weft.plugin_fact(p_plugin,'connector_changed',person,array['inbound',p_connector,p_action]);
 return true;
end $$;

create function weft.inbound_list() returns table(plugin uuid,connector text,action text,reference uuid)
language plpgsql security definer set search_path='' as $$
begin
 perform weft.connector_owner();
 return query select k.plugin,k.connector,k.action,k.reference from weft.inbound_keys k where k.company_id=weft.require_company();
end $$;

-- Serialize the sliding window across app instances. Never hold a lock while reading HTTP.
create function weft.inbound_attempt(p_reference uuid,p_action text)
returns table(plugin uuid,connector text,key_id text,sealed bytea,max_kb integer)
language plpgsql security definer set search_path='' as $$
declare recent timestamptz[]; company uuid := weft.require_company();
begin
 select k.attempts into recent from weft.inbound_keys k where k.company_id=company
   and k.reference=p_reference and k.action=p_action for update;
 if not found then return; end if;
 recent := array(select t from pg_catalog.unnest(recent) t where t>clock_timestamp()-interval '1 minute');
 if cardinality(recent)>=60 then return; end if;
 update weft.inbound_keys set attempts=array_append(recent,clock_timestamp()) where reference=p_reference;
 return query select k.plugin,k.connector,k.key_id,k.sealed,(d.item->>'maxBodyKb')::integer
 from weft.inbound_keys k join weft.plugins p on (p.company_id,p.id)=(k.company_id,k.plugin)
 cross join lateral pg_catalog.jsonb_array_elements(p.manifest->'connectors') d(item)
 where k.company_id=company and k.reference=p_reference and p.state='enabled'
 and d.item->>'id'=k.connector and d.item->'inbound' ? p_action;
end $$;

create function weft.inbound_accept(p_reference uuid,p_action text,p_event text,p_payload bytea,p_proof bytea)
returns boolean language plpgsql security definer set search_path='' as $$
declare binding weft.inbound_keys%rowtype;
begin
 select k.* into binding
 from weft.inbound_keys k join weft.plugins p on (p.company_id,p.id)=(k.company_id,k.plugin)
 cross join lateral pg_catalog.jsonb_array_elements(p.manifest->'connectors') d(item)
 where k.company_id=weft.require_company() and k.reference=p_reference and k.action=p_action
 and p.state='enabled' and d.item->>'id'=k.connector and d.item->'inbound' ? p_action
 and k.proof_hash=pg_catalog.sha256(p_proof)
 and octet_length(p_payload) between 1 and (d.item->>'maxBodyKb')::integer*1024
 for share of p,k;
 if not found then return false; end if;
 -- A lost acknowledgement must not cause another delivery or reveal prior event IDs.
 insert into weft.connector_inbox(company_id,plugin,connector,action,event_id,reference,payload)
 values(binding.company_id,binding.plugin,binding.connector,binding.action,p_event,binding.reference,p_payload)
 on conflict (company_id,plugin,connector,action,event_id) do nothing;
 return true;
end $$;

create function weft.effect_start(p_reference uuid,p_effect uuid)
returns boolean language plpgsql security definer set search_path='' as $$
begin
 perform weft.connector_owner();
 insert into weft.connector_effects(company_id,plugin,connector,effect)
 select k.company_id,k.plugin,k.connector,p_effect from weft.connector_keys k
 join weft.plugins p on (p.company_id,p.id)=(k.company_id,k.plugin)
 where k.company_id=weft.require_company() and k.id=p_reference and p.state='enabled'
 for share of p,k on conflict do nothing;
 return found;
end $$;

create function weft.effect_finish(p_effect uuid,p_verified boolean)
returns boolean language plpgsql security definer set search_path='' as $$
begin
 perform weft.connector_owner();
 update weft.connector_effects set status=case when p_verified then 'verified' else 'sent' end
 where company_id=weft.require_company() and effect=p_effect and status='uncertain'
 and (not p_verified or started_at < clock_timestamp()-interval '5 seconds');
 return found;
end $$;

create function weft.effect_pending() returns table(effect uuid,plugin uuid,connector text,started_at timestamptz)
language plpgsql security definer set search_path='' as $$
begin
 perform weft.connector_owner();
 return query select e.effect,e.plugin,e.connector,e.started_at from weft.connector_effects e
 where e.company_id=weft.require_company() and e.status='uncertain' order by e.started_at;
end $$;
revoke all on function weft.inbound_change(uuid,text,text,uuid,uuid,text,bytea,bytea) from public;
grant execute on function weft.inbound_change(uuid,text,text,uuid,uuid,text,bytea,bytea) to weft_business;
revoke all on function weft.inbound_list() from public;
grant execute on function weft.inbound_list() to weft_business;
revoke all on function weft.inbound_attempt(uuid,text) from public;
grant execute on function weft.inbound_attempt(uuid,text) to weft_business;
revoke all on function weft.inbound_accept(uuid,text,text,bytea,bytea) from public;
grant execute on function weft.inbound_accept(uuid,text,text,bytea,bytea) to weft_business;
revoke all on function weft.effect_start(uuid,uuid) from public;
grant execute on function weft.effect_start(uuid,uuid) to weft_business;
revoke all on function weft.effect_finish(uuid,boolean) from public;
grant execute on function weft.effect_finish(uuid,boolean) to weft_business;
revoke all on function weft.effect_pending() from public;
grant execute on function weft.effect_pending() to weft_business;
