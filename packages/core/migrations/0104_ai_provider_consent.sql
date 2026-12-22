-- SPDX-License-Identifier: AGPL-3.0-only
-- Preserve each owner decision separately from the person's health consent.
create table weft.ai_provider_decisions (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(), primary key(company_id,id),
  ordinal bigint generated always as identity,
  decided_at timestamptz not null default clock_timestamp(), decided_by uuid not null,
  credential uuid not null, terms text not null, supplier text, model text,
  check ((supplier is null) = (model is null))
);
create index ai_provider_latest on weft.ai_provider_decisions(company_id,credential,ordinal desc);
alter table weft.ai_provider_decisions enable row level security;
alter table weft.ai_provider_decisions force row level security;
create policy ai_company on weft.ai_provider_decisions using (company_id=weft.current_company_id());


-- Only counts supplied by the adapter. No exchange rate, content or subject.
create table weft.ai_provider_usage (
  company_id uuid not null, id uuid not null, primary key(company_id,id),
  foreign key(company_id,id) references weft.ai_provider_decisions(company_id,id),
  input_count integer check (input_count >= 0),
  output_count integer check (output_count >= 0)
);
alter table weft.ai_provider_usage enable row level security;
alter table weft.ai_provider_usage force row level security;
create policy ai_company on weft.ai_provider_usage using (company_id=weft.current_company_id());

create function weft.ai_provider_tokens(revision uuid, inbound integer, outbound integer)
returns void language plpgsql security definer set search_path='' as $$
begin
  perform weft.connector_owner();
  insert into weft.ai_provider_usage(company_id,id,input_count,output_count)
    values(weft.require_company(),revision,inbound,outbound)
    on conflict(company_id,id) do update set input_count=inbound,output_count=outbound;
end $$;
revoke all on function weft.ai_provider_tokens(uuid,integer,integer) from public;
grant execute on function weft.ai_provider_tokens(uuid,integer,integer) to weft_business;

-- The credential reference is unique per installation and rotation. An empty
-- selection records withdrawal. A stale form cannot replace a newer decision.
create function weft.ai_provider_choice(ref uuid, expected uuid default null,
  version text default null, supplier_name text default null, model_name text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare tenant uuid := weft.require_company(); viewer uuid := weft.connector_owner();
  current_choice weft.ai_provider_decisions;
begin
  if not exists(select from weft.connector_cards(null,ref) where reference=ref and enabled)
    then return null; end if;
  select * into current_choice from weft.ai_provider_decisions
    where company_id=tenant and credential=ref order by ordinal desc limit 1;
  if version is not null then
    if current_choice.id is distinct from expected then return null; end if;
    insert into weft.ai_provider_decisions(company_id,credential,decided_by,terms,supplier,model)
      values(tenant,ref,viewer,version,supplier_name,model_name) returning * into current_choice;
  end if;
  return jsonb_build_object('revision',current_choice.id,'terms',current_choice.terms,
    'provider',current_choice.supplier,'id',current_choice.model,
    'usage',(select jsonb_build_object('input',input_count,'output',output_count)
      from weft.ai_provider_usage where company_id=tenant and id=current_choice.id));
end $$;
revoke all on function weft.ai_provider_choice(uuid,uuid,text,text,text) from public;
grant execute on function weft.ai_provider_choice(uuid,uuid,text,text,text) to weft_business;
