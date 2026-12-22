-- SPDX-License-Identifier: AGPL-3.0-only
create table weft.direct_keys (
 company_id uuid primary key references weft.companies(id),
 revision uuid not null, settings jsonb not null, sealed bytea not null,
 id uuid generated always as (revision) stored, unique(company_id,id)
);
create table weft.direct_calls (
 company_id uuid references weft.companies(id), request_id uuid, revision uuid not null,
 id uuid generated always as (request_id) stored, unique(company_id,id), primary key(company_id,request_id), usage jsonb,
 probe boolean not null default false, supplier text not null, receipt uuid not null default gen_random_uuid(),
 lease_until timestamptz default clock_timestamp()+interval '6 minutes'

);
create index direct_open on weft.direct_calls(company_id,lease_until) where lease_until is not null;
create index direct_totals on weft.direct_calls(company_id,revision);
alter table weft.direct_keys enable row level security;
alter table weft.direct_keys force row level security;
alter table weft.direct_calls enable row level security;
alter table weft.direct_calls force row level security;
create policy tenant on weft.direct_keys using(company_id=weft.current_company_id());
create policy tenant on weft.direct_calls using(company_id=weft.current_company_id());

-- The server receives ciphertext only. The public view never includes it.
create function weft.direct_ai(op text, expected uuid, request_id uuid, payload jsonb, secret bytea)
returns jsonb language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid; k weft.direct_keys; ticket uuid;
begin
 perform weft.lock_team(tenant);
 viewer:=weft.require_web_credential();
 select * into k from weft.direct_keys where company_id=tenant;
 -- Settle once using the private receipt, even if access has since been revoked.
 if op='finish' then
   if (payload->>'input')::bigint<0 or (payload->>'output')::bigint<0 or (payload->>'ticks')::bigint<0
     then return 'false'; end if;
   update weft.direct_calls c set usage=jsonb_build_object('input',(payload->>'input')::bigint,
     'output',(payload->>'output')::bigint,'ticks',(payload->>'ticks')::bigint),lease_until=null
     where c.company_id=tenant and c.request_id=$3 and c.revision=expected
       and c.receipt=(payload->>'receipt')::uuid and c.lease_until is not null;
   return to_jsonb(found);
 end if;
 if op in ('read','save','remove','test','probe','totals') then
   perform weft.connector_owner();
 elsif op is null or op not in ('available','use','claim') or k.settings->>'active' is distinct from 'true'
   or not exists(select from weft.user_roles r where r.company_id=tenant and r.user_id=viewer
     and (k.settings->'roles') ? r.role_id::text) then return null;
 end if;
 if op='available' then
   return jsonb_build_object('revision',k.revision,'id',k.settings->'id','model',k.settings->'model',
     'limit',k.settings->'limit','health',k.settings->'health');
 end if;
 if op='totals' then
   return coalesce((select jsonb_agg(t) from (
     select revision,supplier,sum((usage->>'input')::bigint) as input,
       sum((usage->>'output')::bigint) as output,sum((usage->>'ticks')::bigint) as ticks
     from weft.direct_calls where company_id=tenant and usage->>'input' is not null
     group by revision,supplier order by revision
   ) t),'[]'::jsonb);
 end if;
 if op='read' then
   return k.settings || jsonb_build_object('revision',k.revision,'usage',
    (select jsonb_build_object('input',sum((usage->>'input')::bigint),'output',sum((usage->>'output')::bigint),
      'ticks',sum((usage->>'ticks')::bigint)) from weft.direct_calls c
      where c.company_id=tenant and c.revision=k.revision having count(usage->>'input')>0));
 end if;
 if expected is distinct from k.revision then return null; end if;
 if op='remove' then
   delete from weft.direct_keys where company_id=tenant;
   return 'true';
 elsif op='save' then
   insert into weft.direct_keys(company_id,revision,settings,sealed) values(tenant,(payload->>'revision')::uuid,payload-'revision',secret)
   on conflict(company_id) do update set revision=excluded.revision,settings=excluded.settings,sealed=excluded.sealed;
   return 'true';
 elsif op='use' then
   return 'true';
 elsif op in ('claim','probe') then
   if (select count(*) from weft.direct_calls where company_id=tenant and lease_until>clock_timestamp())>=2
     then return '{"busy":true}'; end if;
   -- Keep a candidate separate from the live key until its paid probe succeeds.
   if op='probe' and exists(select from weft.direct_calls where company_id=tenant
       and probe and lease_until>clock_timestamp()) then return '{"busy":true}'; end if;
   insert into weft.direct_calls(company_id,request_id,revision,supplier,probe)
     values(tenant,$3,case when op='probe' then $3 else expected end,k.settings->>'id',op='probe')
     on conflict do nothing returning receipt into ticket;
   if not found then return null; end if;
   if op='probe' then return jsonb_build_object('receipt',ticket); end if;
 end if;
 return k.settings || jsonb_build_object('revision',k.revision,'receipt',ticket,'cipher',encode(k.sealed,'hex'));
end $$;
revoke all on function weft.direct_ai(text,uuid,uuid,jsonb,bytea) from public;
grant execute on function weft.direct_ai(text,uuid,uuid,jsonb,bytea) to weft_business;

-- Direct EU requests evaluate contact access as the live caller.
create or replace function weft.ai_health_card(caller uuid, destination text, people jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=case when destination in ('openai','mistral') then weft.require_web_credential() else weft.connector_owner() end;
  card jsonb; evidence jsonb; medical text; sharing text; person jsonb; subject uuid;
begin
  if jsonb_typeof(people) is distinct from 'array' or jsonb_array_length(people) not between 1 and 32
    then return null; end if;
  select manifest into card from weft.plugins where company_id=tenant and id=caller and state='enabled';
  evidence:=card#>'{data,consentEvidence}';
  medical:=evidence#>>'{ai,health}';
  sharing:=evidence#>>array['ai','providers',destination];
  if (medical<>sharing and (evidence->'purposes') ? medical and (evidence->'purposes') ? sharing)
    is not true then return null; end if;
  for person in select value from jsonb_array_elements(people) loop
    subject:=(person->>'subject')::uuid;
    if not exists(select from weft.contacts c where c.company_id=tenant and c.id=subject
      and c.merged_into is null and weft.company_contact_allowed(viewer,c,true,false))
      or not exists(select from weft.plugin_company_records h
        join weft.plugin_company_records a on a.company_id=h.company_id and a.plugin=h.plugin
        where h.company_id=tenant and h.plugin=caller and h.id=(person#>>'{health,state}')::uuid
          and a.id=(person#>>'{provider,state}')::uuid and a.id<>h.id
          and (person#>>'{health,proof}')::uuid<>(person#>>'{provider,proof}')::uuid)
      or weft.valid_evidence(subject,medical,person->'health') is not true
      or weft.valid_evidence(subject,sharing,person->'provider') is not true
      then return null; end if;
  end loop;
  return card;
exception when data_exception then return null;
end $$;
