-- SPDX-License-Identifier: AGPL-3.0-only
-- Each row contains only recent, admitted requests. Lock the person before
-- the connection, including when two tokens share the same grant.
create table weft.assistant_person_rates (
  company_id uuid not null references weft.companies,
  id uuid not null references weft_auth.users on delete cascade,
  hits timestamptz[] not null default '{}',
  primary key (company_id,id)
);
create table weft.assistant_connection_rates (
  company_id uuid not null,
  id uuid not null,
  hits timestamptz[] not null default '{}',
  primary key (company_id,id),
  foreign key (company_id,id) references weft.assistant_connections(company_id,id) on delete cascade
);
alter table weft.assistant_person_rates enable row level security;
alter table weft.assistant_person_rates force row level security;
create policy tenant on weft.assistant_person_rates using (company_id=weft.current_company_id());
alter table weft.assistant_connection_rates enable row level security;
alter table weft.assistant_connection_rates force row level security;
create policy tenant on weft.assistant_connection_rates using (company_id=weft.current_company_id());

create function weft.assistant_admission() returns table(connection_id uuid, access_level text)
language plpgsql security definer set search_path='' as $$
declare
  p weft.session_proofs := weft.current_proof();
  t timestamptz;
  personal timestamptz[];
  recent timestamptz[];
begin
  if p.credential is distinct from 'assistant' then
    raise exception 'missing proof' using errcode='42501';
  end if;
  perform weft.check_assistant(p);
  insert into weft.assistant_person_rates(company_id,id) values (p.company_id,p.person)
    on conflict do nothing;
  select hits into strict personal from weft.assistant_person_rates
    where company_id=p.company_id and id=p.person for update;
  insert into weft.assistant_connection_rates(company_id,id) values (p.company_id,p.connection)
    on conflict do nothing;
  select hits into strict recent from weft.assistant_connection_rates
    where company_id=p.company_id and id=p.connection for update;
  t := clock_timestamp();
  personal := array(select h from unnest(personal) h where h>t-interval '1 minute');
  recent := array(select h from unnest(recent) h where h>t-interval '1 hour');
  if cardinality(personal)>=240 or cardinality(recent)>=2000 or
     (select count(*) from unnest(recent) h where h>t-interval '1 minute')>=120 then
    return;
  end if;
  update weft.assistant_person_rates set hits=array_append(personal,t)
    where company_id=p.company_id and id=p.person;
  update weft.assistant_connection_rates set hits=array_append(recent,t)
    where company_id=p.company_id and id=p.connection;
  return query select p.connection,p.level;
end $$;
revoke all on function weft.assistant_admission() from public;
grant execute on function weft.assistant_admission() to weft_assistant;
