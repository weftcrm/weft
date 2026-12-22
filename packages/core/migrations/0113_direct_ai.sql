-- SPDX-License-Identifier: AGPL-3.0-only
create table weft.direct_keys (
 company_id uuid primary key references weft.companies(id),
 revision uuid not null, settings jsonb not null, sealed bytea not null,
 id uuid generated always as (revision) stored, unique(company_id,id)
);
create table weft.direct_calls (
 company_id uuid references weft.companies(id), request_id uuid, revision uuid not null,
 id uuid generated always as (request_id) stored, unique(company_id,id), primary key(company_id,request_id), usage jsonb, started bigint generated always as identity
);
alter table weft.direct_keys enable row level security;
alter table weft.direct_keys force row level security;
alter table weft.direct_calls enable row level security;
alter table weft.direct_calls force row level security;
create policy tenant on weft.direct_keys using(company_id=weft.current_company_id());
create policy tenant on weft.direct_calls using(company_id=weft.current_company_id());

-- The server receives ciphertext only. The public view never includes it.
create function weft.direct_ai(op text, expected uuid, request_id uuid, payload jsonb, secret bytea)
returns jsonb language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid; k weft.direct_keys;
begin
 perform weft.lock_team(tenant);
 viewer:=weft.require_web_credential();
 select * into k from weft.direct_keys where company_id=tenant;
 if op in ('read','save','remove','test') then
   perform weft.connector_owner();
 elsif op is null or op not in ('available','use','claim','finish') or k.settings->>'active' is distinct from 'true'
   or not exists(select from weft.user_roles r where r.company_id=tenant and r.user_id=viewer
     and (k.settings->'roles') ? r.role_id::text) then return null;
 end if;
 if op='available' then
   return jsonb_build_object('revision',k.revision,'id',k.settings->'id','model',k.settings->'model',
     'limit',k.settings->'limit','health',k.settings->'health');
 end if;
 if op='read' then
   return k.settings || jsonb_build_object('revision',k.revision,'usage',coalesce(
    (select coalesce(c.usage,'null'::jsonb) from weft.direct_calls c where c.company_id=tenant and c.revision=k.revision
      order by c.started desc limit 1),k.settings->'usage'));
 end if;
 if expected is distinct from k.revision then return null; end if;
 if op='remove' then
   delete from weft.direct_keys where company_id=tenant;
   return 'true';
 elsif op='save' then
   insert into weft.direct_keys(company_id,revision,settings,sealed) values(tenant,(payload->>'revision')::uuid,payload-'revision',secret)
   on conflict(company_id) do update set revision=excluded.revision,settings=excluded.settings,sealed=excluded.sealed;
   return 'true';
 elsif op='claim' then
   insert into weft.direct_calls(company_id,request_id,revision) values(tenant,$3,expected)
     on conflict do nothing;
   if not found then return null; end if;
 elsif op='finish' then
   update weft.direct_calls c set usage=payload where c.company_id=tenant and c.request_id=$3
     and c.revision=expected and c.usage is null;
   return to_jsonb(found);
 end if;
 return k.settings || jsonb_build_object('revision',k.revision,'cipher',encode(k.sealed,'hex'));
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
