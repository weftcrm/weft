-- SPDX-License-Identifier: AGPL-3.0-only
-- Delegation is opt-in. No application role can issue credentials or change policy.
alter table weft.companies add column assistants_enabled boolean not null default false;
alter table weft.roles add column assistants_allowed boolean not null default false;
alter table weft_auth.two_factors add column assistant_generation bigint not null default 0;

-- The sign-in transaction already holds this row. Recovery clears the lock,
-- but never restores an earlier generation. A reset also changes the password version.
create function weft_auth.invalidate_assistants() returns trigger
  language plpgsql set search_path = '' as $$
begin
  new.assistant_generation := old.assistant_generation + 1;
  return new;
end $$;
revoke all on function weft_auth.invalidate_assistants() from public;
create trigger invalidate_assistants before update of locked_at on weft_auth.two_factors
  for each row when (old.locked_at is null and new.locked_at is not null)
  execute function weft_auth.invalidate_assistants();

create table weft.assistant_connections (
  company_id uuid not null references weft.companies(id),
  id uuid primary key default gen_random_uuid(),
  person uuid not null references weft_auth.users(id),
  label text not null check (length(btrim(label)) between 1 and 200),
  kind text not null check (kind in ('access','key')),
  level text not null check (level in ('read','write')),
  state text not null default 'live' check (state in ('live','revoked')),
  credential_version integer not null,
  generation bigint not null,
  consented_at timestamptz not null default now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  unique (company_id,id),
  check (kind <> 'key' or (expires_at is not null and expires_at <= consented_at + interval '720 hours')),
  check ((state = 'revoked') = (revoked_at is not null))
);
create index assistant_person on weft.assistant_connections(company_id,person) where state = 'live';

create table weft.assistant_tokens (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  connection uuid not null,
  token_hash bytea unique not null check (octet_length(token_hash) = 32),
  audience text not null,
  expires_at timestamptz not null,
  unique (company_id,id),
  foreign key (company_id,connection) references weft.assistant_connections(company_id,id)
);
create index assistant_tokens_connection on weft.assistant_tokens(company_id,connection);

-- Reserve identities for audit references. There is no approval issuer or executor yet.
create table weft.assistant_confirmations (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  connection uuid not null,
  decided_session uuid,
  state text not null check (state in ('pending','approved','expired')),
  unique (company_id,id),
  unique (company_id,connection,id),
  foreign key (company_id,connection) references weft.assistant_connections(company_id,id)
);

-- A single high water mark. No connection FK, so a use never takes its row lock.
create table weft.assistant_connection_use (
  company_id uuid not null,
  id uuid primary key default gen_random_uuid(),
  connection uuid not null,
  day timestamptz not null,
  unique (company_id,id),
  unique (company_id,connection)
);

do $$
declare t text;
begin
  foreach t in array array['assistant_connections','assistant_tokens','assistant_confirmations',
                            'assistant_connection_use'] loop
    execute format('alter table weft.%I enable row level security',t);
    execute format('alter table weft.%I force row level security',t);
    execute format('create policy tenant on weft.%I using (company_id = weft.current_company_id())
                    with check (company_id = weft.current_company_id())',t);
  end loop;
end $$;

create function weft.assistant_enrollable(p_person uuid) returns boolean
  language sql stable security definer set search_path = '' as $$
  select exists (
    select from weft.companies c
      join weft.user_roles ur on ur.company_id = c.id
      join weft.roles r on r.company_id = c.id and r.id = ur.role_id
      join weft_auth.users u on u.id = ur.user_id
      join weft_auth.two_factors f on f.user_id = u.id
     where c.id = weft.require_company() and c.assistants_enabled and r.assistants_allowed
       and u.id = p_person and u.deactivated_at is null and u.two_factor_enabled
       and f.locked_at is null
  )
$$;
revoke all on function weft.assistant_enrollable(uuid) from public;

create function weft.assistant_usable(p_connection uuid) returns boolean
  language sql stable security definer set search_path = '' as $$
  select exists (
    select from weft.assistant_connections c
      join weft_auth.users u on u.id = c.person
      join weft_auth.two_factors f on f.user_id = u.id
      left join weft.assistant_connection_use h on h.company_id = c.company_id and h.connection = c.id
     where c.company_id = weft.require_company() and c.id = p_connection and c.state = 'live'
       and c.credential_version = u.credential_version and c.generation = f.assistant_generation
       and weft.assistant_enrollable(c.person)
       and (c.expires_at is null or c.expires_at > clock_timestamp())
       and (c.kind = 'key' or (c.consented_at + interval '2160 hours' > clock_timestamp()
         and greatest(c.consented_at,h.day) + interval '720 hours' > clock_timestamp()))
  )
$$;
revoke all on function weft.assistant_usable(uuid) from public;

alter table weft.session_proofs
  alter column session_id drop not null,
  add column credential text not null default 'web',
  add column connection uuid,
  add column confirmation uuid,
  add column token_id uuid,
  add column level text not null default 'write' check (level in ('read','write')),
  add check (
    (credential = 'web' and connection is null and confirmation is null and session_id is not null and token_id is null)
    or (credential = 'assistant' and connection is not null and confirmation is null and session_id is null and token_id is not null)
    or (credential = 'assistant_confirmed' and connection is not null and confirmation is not null and session_id is not null and token_id is null)
  );

-- The verifier deliberately has no writes, even to the proof or usage tables.
create function weft.prove_assistant(p_token text) returns uuid
  language plpgsql stable security definer set search_path = '' as $$
declare
  holder uuid;
begin
  select c.person into holder
    from weft.assistant_tokens t join weft.assistant_connections c
      on c.company_id = t.company_id and c.id = t.connection
   where t.company_id = weft.require_company()
     and t.token_hash = sha256(convert_to(p_token,'UTF8'))
     and left(p_token,4) = case c.kind when 'key' then 'wfk_' else 'wfa_' end
     and t.audience = 'mcp' and t.expires_at > clock_timestamp()
     and weft.assistant_usable(c.id)
     and not exists (select from weft.session_proofs p
       where p.xact = pg_current_xact_id_if_assigned() and p.token_id is distinct from t.id);
  if not found then raise exception 'invalid credential' using errcode = '42501'; end if;
  return holder;
end $$;
revoke all on function weft.prove_assistant(text) from public;

-- As for web sessions, only the definer can pin an identity. A caller-controlled
-- session variable would let a transaction reset its proof between statements.
create function weft.bind_assistant(p_token text) returns uuid
  language plpgsql volatile security definer set search_path = '' as $$
declare
  holder uuid := weft.prove_assistant(p_token);
begin
  if exists (select from weft.session_proofs p where p.xact = pg_current_xact_id()) then
    return holder;
  end if;
  delete from weft.session_proofs p where p.id in (
    select x.id from weft.session_proofs x where x.xact < pg_snapshot_xmin(pg_current_snapshot())
    limit 100 for update skip locked
  );
  insert into weft.session_proofs(company_id,xact,person,credential,connection,level,token_id)
    select c.company_id,pg_current_xact_id(),holder,'assistant',c.id,c.level,t.id
      from weft.assistant_tokens t join weft.assistant_connections c
        on c.company_id = t.company_id and c.id = t.connection
     where t.token_hash = sha256(convert_to(p_token,'UTF8')) and c.person = holder
       and t.company_id = weft.require_company() and t.audience = 'mcp'
       and t.expires_at > clock_timestamp() and weft.assistant_usable(c.id);
  if not found then raise exception 'invalid credential' using errcode = '42501'; end if;
  return holder;
end $$;
revoke all on function weft.bind_assistant(text) from public;

create function weft.prove_confirmed_call(p_confirmation uuid, p_session text) returns uuid
  language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'confirmation unavailable' using errcode = '42501';
end $$;
revoke all on function weft.prove_confirmed_call(uuid,text) from public;

create function weft.current_proof() returns weft.session_proofs
  language sql stable security definer set search_path = '' as $$
  select p from weft.session_proofs p
    where p.company_id = weft.require_company() and p.xact = pg_current_xact_id_if_assigned()
$$;
revoke all on function weft.current_proof() from public;

create function weft.require_web_credential() returns uuid
  language plpgsql stable security definer set search_path = '' as $$
begin
  if (weft.current_proof()).credential is distinct from 'web' then
    raise exception 'web credential required' using errcode = '42501';
  end if;
  return weft.require_full_person();
end $$;
revoke all on function weft.require_web_credential() from public;

alter function weft.require_full_person() rename to require_full_web_session;
alter function weft.require_open_session() rename to lock_open_web_session;

create function weft.check_assistant(p weft.session_proofs) returns void
  language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (
    select from weft.assistant_connections c
     where c.id = p.connection and c.person = p.person and c.level = p.level
       and c.company_id = p.company_id and weft.assistant_usable(c.id)
       and ((p.credential = 'assistant' and exists (
         select from weft.assistant_tokens t where t.id = p.token_id and t.connection = c.id
           and t.audience = 'mcp' and t.expires_at > clock_timestamp()))
         or (p.credential = 'assistant_confirmed' and exists (
           select from weft.assistant_confirmations a where a.id = p.confirmation
             and a.connection = c.id and a.decided_session = p.session_id and a.state = 'approved')))
  ) then raise exception 'invalid credential' using errcode = '42501'; end if;
end $$;
revoke all on function weft.check_assistant(weft.session_proofs) from public;

create function weft.require_full_person() returns uuid
  language plpgsql stable security definer set search_path = '' as $$
declare p weft.session_proofs := weft.current_proof();
begin
  if p.credential <> 'web' then
    perform weft.check_assistant(p);
    if p.credential = 'assistant' then return p.person; end if;
  end if;
  return weft.require_full_web_session();
end $$;
revoke all on function weft.require_full_person() from public;

create function weft.require_open_session() returns uuid
  language plpgsql security definer set search_path = '' as $$
declare p weft.session_proofs := weft.current_proof();
begin
  if p.credential <> 'web' then
    perform weft.check_assistant(p);
    if p.credential = 'assistant' then return p.person; end if;
  end if;
  return weft.lock_open_web_session();
end $$;
revoke all on function weft.require_open_session() from public;

create function weft.record_assistant_use(p_connection uuid) returns void
  language plpgsql security definer set search_path = '' as $$
declare p weft.session_proofs := weft.current_proof();
begin
  if p.credential is distinct from 'assistant' or p.connection is distinct from p_connection then
    raise exception 'invalid connection' using errcode = '42501';
  end if;
  perform weft.check_assistant(p);
  insert into weft.assistant_connection_use as h(company_id,connection,day)
    values (p.company_id,p.connection,clock_timestamp())
    on conflict (company_id,connection) do update set day = excluded.day
      where h.day <= excluded.day - interval '1 hour';
end $$;
revoke all on function weft.record_assistant_use(uuid) from public;


-- All existing actions are denied unless explicitly classified by version.
alter table weft_meta.actions add column assistant text not null default 'excluded'
  check (assistant in ('exposed','confirmable','excluded')),
  add column risk text not null default 'write' check (risk in ('read','write'));
update weft_meta.actions set risk = 'read' where action_id = 'core.audit.actor_searched' and action_version = 1;
update weft_meta.actions set assistant = 'exposed' where action_version = 1 and action_id in (
  'core.contact.created','core.contact.note_added','core.contact.activity_added',
  'core.contact.task_changed','core.contact.phone_changed','core.contact.status_changed',
  'core.contact.became_customer','core.contact.file_restored','core.contact.relation_changed',
  'core.contact.custom_value_changed','core.contact.private_custom_value_changed',
  'core.deal.created','core.deal.moved','core.quote.created','core.quote_line.added'
);
update weft_meta.actions set assistant = 'confirmable' where action_version = 1 and action_id in (
  'core.contact.merged','core.contact.unmerged','core.contact.file_removed',
  'core.person.roles_set','core.person.sites_set','core.quote.cancelled','core.quote_line.removed',
  'core.catalog.price_set','core.catalog.regime_selected','core.catalog.numbering_changed',
  'core.catalog.quote_rule_changed','core.order.created','core.order.revised'
);
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system)
  values ('core.assistant.revoked',1,'assistant_connection','{policy}');

create function weft.check_assistant_action(p_action text,p_version integer,p_target uuid) returns void
  language plpgsql stable security definer set search_path = '' as $$
declare p weft.session_proofs := weft.current_proof();
begin
  if p.credential = 'web' then return; end if;
  perform weft.require_full_person();
  if p.person = p_target and p_action in ('core.person.roles_set','core.person.sites_set') then
    raise exception 'self_change_web_only' using errcode = '42501';
  end if;
  if not exists (
    select from weft_meta.actions a where a.action_id = p_action and a.action_version = p_version
       and (p.level = 'write' or a.risk = 'read')
       and a.assistant = case p.credential when 'assistant' then 'exposed' else 'confirmable' end
  ) then raise exception 'assistant_excluded' using errcode = '42501'; end if;
end $$;
revoke all on function weft.check_assistant_action(text,integer,uuid) from public;

alter function weft.audit_admitted(text,text,text,integer,text,uuid) rename to audit_admitted_person;
create function weft.audit_admitted(
  p_actor_kind text, p_actor_name text, p_action_id text, p_action_version integer,
  p_target_kind text, p_target_id uuid
) returns weft_meta.actions language plpgsql stable set search_path = '' as $$
begin
  if p_actor_kind = 'user' then
    perform weft.check_assistant_action(p_action_id,p_action_version,p_target_id);
  end if;
  return weft.audit_admitted_person(p_actor_kind,p_actor_name,p_action_id,p_action_version,p_target_kind,p_target_id);
end $$;
revoke all on function weft.audit_admitted(text,text,text,integer,text,uuid) from public;

alter table weft.action_attempts drop constraint attempts_via;
alter table weft.audit_facts drop constraint audit_facts_via;
do $$
declare t text;
begin
  foreach t in array array['action_attempts','audit_facts','team_effects'] loop
    execute format($ddl$
      alter table weft.%I
        add column connection uuid,
        add column confirmation uuid,
        add column credential text generated always as (
          case when actor_kind = 'user' then
            case when via <> 'mcp' then 'web'
                 when confirmation is null then 'assistant' else 'assistant_confirmed' end
          end
        ) stored,
        add foreign key (company_id,connection) references weft.assistant_connections(company_id,id),
        add foreign key (company_id,confirmation) references weft.assistant_confirmations(company_id,id),
        add foreign key (company_id,connection,confirmation)
          references weft.assistant_confirmations(company_id,connection,id),
        add check ((
          (via is null and actor_kind is null and connection is null and confirmation is null)
          or (via in ('cli','web') and connection is null and confirmation is null)
          or (via = 'mcp' and actor_kind = 'user' and connection is not null)
        ) is true)
    $ddl$, t);
    execute format('create index on weft.%I(company_id,connection) where connection is not null',t);
  end loop;
end $$;

create function weft.match_attempt(a weft.action_attempts) returns void
  language plpgsql stable security definer set search_path = '' as $$
declare p weft.session_proofs := weft.current_proof();
begin
  if a.actor_kind is distinct from 'user' or a.actor_name is distinct from p.person::text
    or a.credential is distinct from p.credential or a.connection is distinct from p.connection
    or a.confirmation is distinct from p.confirmation then
    raise exception 'credential mismatch' using errcode = '42501';
  end if;
end $$;
revoke all on function weft.match_attempt(weft.action_attempts) from public;

-- Copy from the immutable attempt even when a worker reconciles a failure
-- without a session. Successful writes must still have the same credential.
create function weft.attribute_person_call() returns trigger
  language plpgsql security definer set search_path = '' as $$
declare
  a weft.action_attempts;
begin
  if new.actor_kind is null then
    new.connection := null;
    new.confirmation := null;
  elsif new.via = 'mcp' then
    select * into strict a from weft.action_attempts where company_id = new.company_id and id = new.id;
    if tg_table_name = 'team_effects' then
      perform weft.match_attempt(a);
    elsif new.outcome = 'succeeded' then
      perform weft.match_attempt(a);
    end if;
    new.via := a.via;
    new.connection := a.connection;
    new.confirmation := a.confirmation;
  end if;
  return new;
end $$;
revoke all on function weft.attribute_person_call() from public;
create trigger attribute before insert on weft.audit_facts
  for each row execute function weft.attribute_person_call();
create trigger attribute before insert or update of actor_kind on weft.team_effects
  for each row execute function weft.attribute_person_call();

-- Task notifications are emitted before the audit fact. Capture the same
-- transaction proof here, without storing a name or label in the notification.
alter table weft.notifications add column connection uuid,
  add foreign key (company_id,connection) references weft.assistant_connections(company_id,id);
alter table weft.notifications alter column connection set default
  case when weft.current_company_id() is not null then (weft.current_proof()).connection end;
create index on weft.notifications(company_id,connection) where connection is not null;

-- Policy changes already own the team lock. Sign-in never calls this function.
create function weft.revoke_assistant(p_id uuid) returns void
  language plpgsql security definer set search_path = '' as $$
declare company uuid := weft.require_company();
begin
  perform weft.lock_team(company);
  update weft.assistant_connections set state = 'revoked', revoked_at = clock_timestamp()
    where company_id = company and id = p_id and state = 'live';
  if not found then return; end if;
  update weft.assistant_confirmations set state = 'expired'
    where company_id = company and connection = p_id and state in ('pending','approved');
  delete from weft.assistant_tokens where company_id = company and connection = p_id;
  perform weft.write_action_fact(gen_random_uuid(),'succeeded','system','policy','cli',
    'core.assistant.revoked',1,'assistant_connection',p_id,null);
end $$;
revoke all on function weft.revoke_assistant(uuid) from public;

create function weft.revoke_ineligible(p_person uuid, p_force boolean) returns void
  language plpgsql security definer set search_path = '' as $$
declare c uuid;
begin
  perform weft.lock_team(weft.require_company());
  for c in select id from weft.assistant_connections
    where state = 'live' and (p_person is null or person = p_person)
      and (p_force or not weft.assistant_enrollable(person)) order by id
  loop
    perform weft.revoke_assistant(c);
  end loop;
end $$;
revoke all on function weft.revoke_ineligible(uuid,boolean) from public;

create function weft.assistant_policy_changed() returns trigger
  language plpgsql security definer set search_path = '' as $$
declare
  previous text := current_setting('weft.company_id',true);
  tenant uuid;
begin
  if tg_table_name = 'companies' then tenant := old.id;
  else tenant := old.company_id; end if;
  perform set_config('weft.company_id',tenant::text,true);
  if tg_table_name = 'user_roles' then
    perform weft.revoke_ineligible(old.user_id,false);
  else
    perform weft.revoke_ineligible(null,false);
  end if;
  perform set_config('weft.company_id',coalesce(previous,''),true);
  return null;
end $$;
revoke all on function weft.assistant_policy_changed() from public;
create trigger company_policy after update of assistants_enabled on weft.companies
  for each row when (old.assistants_enabled and not new.assistants_enabled)
  execute function weft.assistant_policy_changed();
create trigger role_policy after update of assistants_allowed on weft.roles
  for each row when (old.assistants_allowed and not new.assistants_allowed)
  execute function weft.assistant_policy_changed();
create trigger membership_policy after delete or update of role_id,user_id on weft.user_roles
  for each row execute function weft.assistant_policy_changed();

-- Pick stale generations only. Re-evaluate after taking the team lock, so
-- connections created after recovery cannot be swept by a delayed pass.
create function weft.sweep_assistants() returns integer
  language plpgsql security definer set search_path = '' as $$
declare
  company uuid := weft.require_company();
  c uuid;
  n integer := 0;
begin
  -- An idle worker must not serialize team edits just because history is retained.
  if not exists (
    select from weft.assistant_connections a where a.company_id = company
      and (a.revoked_at < statement_timestamp() - interval '12 months'
        or (a.state = 'live' and not weft.assistant_usable(a.id)))
  ) then return 0; end if;
  perform weft.lock_team(company);
  for c in select id from weft.assistant_connections
      where company_id = company and state = 'live' and not weft.assistant_usable(id)
      order by id limit 100
  loop
    perform weft.revoke_assistant(c);
    n := n + 1;
  end loop;
  for c in select a.id from weft.assistant_connections a
      where a.company_id = company and a.revoked_at < statement_timestamp() - interval '12 months'
        and not exists (select from weft.action_attempts where connection = a.id)
        and not exists (select from weft.team_effects where connection = a.id)
        and not exists (select from weft.audit_facts where connection = a.id)
        and not exists (select from weft.assistant_confirmations where connection = a.id)
        and not exists (select from weft.notifications where connection = a.id)
      order by a.id limit 100
  loop
    delete from weft.assistant_connection_use where connection = c;
    delete from weft.assistant_connections where id = c;
  end loop;
  return n;
end $$;
revoke all on function weft.sweep_assistants() from public;
grant execute on function weft.sweep_assistants() to weft_jobs;

-- Existing entry points retain their signatures and grants.

CREATE OR REPLACE FUNCTION weft.prove_session(p_token text)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid;
    session pg_catalog.uuid;
    proven pg_catalog.uuid;
  begin
    if not exists (select from weft.companies c where c.id = company) then
      raise exception 'the company of the transaction does not exist' using errcode = '42501';
    end if;
    select s.user_id, s.id into person, session
      from weft_auth.sessions s
      join weft_auth.users u on u.id = s.user_id
     where p_token is not null
       and s.token = p_token
       and s.expires_at > pg_catalog.clock_timestamp()
       and s.credential_version = u.credential_version
       and u.deactivated_at is null
       and weft.session_full(s.user_id, s.second_factor_at, u.two_factor_enabled, s.first_factor);
    if person is null then
      raise exception 'the session does not prove a person' using errcode = '42501';
    end if;
    select p.person into proven
      from weft.session_proofs p
     where p.xact = pg_catalog.pg_current_xact_id();
    if found then
      if proven <> person or (weft.current_proof()).session_id is distinct from session
         or (weft.current_proof()).credential <> 'web' then
        raise exception 'the transaction proved another person' using errcode = '42501';
      end if;
      return person;
    end if;
    -- Every transaction older than the oldest one still running has ended.
    -- Rows another transaction is removing are skipped: no proof waits.
    delete from weft.session_proofs p
     where p.id in (
       select o.id from weft.session_proofs o
        where o.xact < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())
          for update skip locked
     );
    insert into weft.session_proofs (company_id, xact, person, session_id)
    values (company, pg_catalog.pg_current_xact_id(), person, session);
    return person;
  end
  $$;

CREATE OR REPLACE FUNCTION weft.open_action_attempt(p_call_id uuid, p_actor_kind text, p_actor_name text, p_via text, p_action_id text, p_action_version integer, p_target_kind text, p_target_id uuid, p_owner text, p_lease_seconds integer)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.require_company();
    p weft.session_proofs;
    channel text := p_via;
  begin
    if p_actor_kind = 'user' then
      p := weft.current_proof();
      channel := case p.credential when 'web' then 'web' else 'mcp' end;
      if p_via is distinct from channel or p_actor_name is distinct from p.person::text then
        raise exception 'credential mismatch' using errcode = '42501';
      end if;
    end if;
    perform weft.require_owner(p_owner);
    perform weft.require_lease_seconds(p_lease_seconds);
    if p_call_id is null or p_via is null or p_via not in ('cli', 'web', 'mcp') then
      raise exception 'an attempt needs the id of its call and a via of cli, web or mcp'
        using errcode = '22023';
    end if;
    perform weft.audit_admitted(
      p_actor_kind, p_actor_name, p_action_id, p_action_version, p_target_kind, p_target_id
    );
    insert into weft.action_attempts (
      company_id, id, actor_kind, actor_name, via, action_id, action_version,
      target_kind, target_id, state, lease_owner, lease_expires_at, connection, confirmation
    ) values (
      company, p_call_id, p_actor_kind, p_actor_name, channel, p_action_id, p_action_version,
      p_target_kind, p_target_id, 'pending', p_owner,
      pg_catalog.clock_timestamp() + pg_catalog.make_interval(secs => p_lease_seconds), p.connection, p.confirmation
    );
  end
  $$;

CREATE OR REPLACE FUNCTION weft.touch_person_attempt(p_call_id uuid, p_lease_seconds integer)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    person pg_catalog.text := weft.require_person()::pg_catalog.text;
  begin
    if not exists (
      select from weft.action_attempts a
       where a.id = p_call_id
         and a.company_id = weft.require_company()
         and a.actor_kind = 'user'
         and a.actor_name = person
    ) then
      raise exception 'the attempt is not one of the proven person' using errcode = '42501';
    end if;
    perform weft.match_attempt((select a from weft.action_attempts a where a.id = p_call_id));
    return weft.touch_attempt_row(p_call_id, p_lease_seconds);
  end
  $$;

CREATE OR REPLACE FUNCTION weft.finish_person_call(p_call_id uuid, p_body jsonb)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    person pg_catalog.text := weft.require_person()::pg_catalog.text;
    attempt weft.action_attempts%rowtype;
    recorded pg_catalog.text;
  begin
    select a.* into attempt
      from weft.action_attempts a
     where a.id = p_call_id
       and a.company_id = weft.require_company()
       and a.state = 'pending'
       and a.actor_kind = 'user'
       and a.actor_name = person
       for update;
    if not found then
      raise exception 'the call is not a pending call of the proven person' using errcode = '42501';
    end if;
    perform weft.match_attempt(attempt);
    perform weft.require_open_session();
    recorded := weft.write_action_fact(
      attempt.id, 'succeeded', attempt.actor_kind, attempt.actor_name, attempt.via,
      attempt.action_id, attempt.action_version, attempt.target_kind, attempt.target_id,
      p_body
    );
    perform weft.close_attempt_row(p_call_id);
    return recorded;
  end
  $$;

CREATE OR REPLACE FUNCTION weft.team_effect(p_call uuid, p_action text, p_target_kind text, p_target uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.text;
    attempt weft.action_attempts%rowtype;
  begin
    person := weft.require_person()::pg_catalog.text;
    select a.* into attempt
      from weft.action_attempts a
     where a.id = p_call
       and a.company_id = company
       and a.state = 'pending'
       and a.lease_expires_at > pg_catalog.clock_timestamp()
       and a.actor_kind = 'user'
       and a.actor_name = person
       and a.action_id = p_action
       and a.target_kind = p_target_kind
       and a.target_id = p_target
       for update;
    if not found then
      raise exception 'a change of the team runs only inside its admitted call' using errcode = '42501';
    end if;
    perform weft.match_attempt(attempt);
    perform weft.lock_team(company);
    if attempt.connection is not null then
      perform from weft.assistant_connections c
        where c.company_id = company and c.id = attempt.connection for share;
    elsif p_action = 'core.person.roles_set' then
      -- A role replacement may retire connections. Take their locks before
      -- locking the administrator's session, even if a replacement permits access.
      perform from weft.assistant_connections c
        where c.company_id = company and c.person = p_target and c.state = 'live'
        order by c.id for update;
    elsif p_action in ('core.person.deactivated','core.person.second_factor_reset') then
      perform weft.revoke_ineligible(p_target,true);
    end if;
    perform weft.require_open_session();
    perform weft.audit_admitted(
      attempt.actor_kind, attempt.actor_name, attempt.action_id, attempt.action_version,
      attempt.target_kind, attempt.target_id
    );
    perform weft.team_effect_begin(attempt);
    return company;
  end
  $$;

-- Install replacements before removing old memberships, so switching between
-- two permitted roles does not briefly appear to remove the last one.
CREATE OR REPLACE FUNCTION weft.team_set_roles(p_call uuid, p_person uuid, p_roles uuid[])
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.person.roles_set', 'user', p_person);
    wanted pg_catalog.uuid[] := weft.id_set(p_roles);
    replaced pg_catalog.text[];
  begin
    if not exists (select from weft_auth.users u where u.id = p_person) then
      raise exception 'the person does not exist' using errcode = 'P0002';
    end if;
    select coalesce(pg_catalog.array_agg(ur.role_id::pg_catalog.text order by ur.role_id), '{}')
      into replaced
      from weft.user_roles ur where ur.user_id = p_person;
    if (select pg_catalog.count(*) from weft.roles r where r.id = any (wanted))
       <> pg_catalog.cardinality(wanted) then
      raise exception 'a role does not exist' using errcode = 'P0002';
    end if;
    insert into weft.user_roles (company_id, user_id, role_id)
    select company, p_person, r from pg_catalog.unnest(wanted) as r
    on conflict (company_id, user_id, role_id) do nothing;
    delete from weft.user_roles ur where ur.user_id = p_person and not (ur.role_id = any (wanted));
    if not exists (
      select from weft.user_roles ur
        join weft.roles r on r.company_id = ur.company_id and r.id = ur.role_id
       where r.ready_key = 'owner'
    ) then
      raise exception 'the company would be left without an owner' using errcode = '23514';
    end if;
    perform weft.require_protected_owner();
    update weft.team_effects e set previous = replaced where e.id = p_call;
    return replaced;
  end
  $$;

CREATE OR REPLACE FUNCTION weft.prepare_history_undo(p_call uuid, p_kind text, p_anchor uuid, p_fact uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company uuid := weft.require_company();
    viewer uuid;
    inverse jsonb;
  begin
    perform weft.match_attempt(a) from weft.action_attempts a
      where a.company_id = company and a.id = p_call for update;
    if not found then raise exception 'history undo denied' using errcode = '42501'; end if;
    perform weft.lock_team(company);
    viewer := weft.require_full_person();
    inverse := weft.history_inverse(viewer, weft.history_anchor_fact(p_kind, p_anchor, p_fact));
    if inverse is null or not exists (
      select from weft.action_attempts a where a.company_id = company and a.id = p_call
        and a.actor_kind = 'user' and a.actor_name = viewer::text and a.state = 'pending'
        and a.lease_expires_at > clock_timestamp()
        and (a.action_id || '@' || a.action_version) = inverse->>'action'
        and a.target_kind = inverse->>'kind' and a.target_id = (inverse->>'id')::uuid
    ) then raise exception 'history undo denied' using errcode = '42501'; end if;
    perform weft.check_assistant_action(a.action_id,a.action_version,a.target_id)
      from weft.action_attempts a where a.id = p_call;
    return inverse->'input';
  end
  $$;

-- Keep the person's name and the app's self-reported label separate so
-- clients can localize attribution. Both follow the viewer's name permission.
create function weft.actor_details(p_viewer uuid, p_person uuid, p_connection uuid) returns jsonb
  language plpgsql stable set search_path = '' as $$
declare
  person_name text;
  label text;
begin
  if p_person is not null then person_name := weft.person_name_for(p_viewer,p_person); end if;
  if person_name is not null and p_connection is not null then
    select c.label into strict label from weft.assistant_connections c
      where c.id = p_connection and c.company_id = weft.require_company() and c.person = p_person;
    return jsonb_build_object('actorName',person_name,'assistantLabel',label);
  end if;
  return jsonb_build_object('actorName',person_name);
end $$;
revoke all on function weft.actor_details(uuid,uuid,uuid) from public;

CREATE OR REPLACE FUNCTION weft.record_history_for_s20(p_kind text, p_record uuid, p_after uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
 SET plan_cache_mode TO 'force_custom_plan'
AS $$
  declare
    company uuid := weft.require_company();
    viewer uuid := weft.require_full_person();
    fields text[] := weft.history_record_fields(viewer, p_kind, p_record, false);
    cutoff timestamptz;
    actions text[];
  begin
    if cardinality(fields) = 0 then return null; end if;
    cutoff := (weft.history_anchor_fact(p_kind, p_record, p_after)).occurred_at;
    -- Resolve the shared field mask once before scanning the record's index.
    select coalesce(array_agg(a.action_id || '@' || a.action_version), '{}') into actions
      from weft_meta.actions a where a.target_kind = p_kind
       and not exists (
         select from unnest(a.grant_fields) requested(field)
          join weft_meta.resource_fields rf on rf.resource = a.grant_resource and rf.field = requested.field
          where not rf.write_only and not (rf.field = any (fields))
       );
    return (
      with page as materialized (
        select q.f from (
          (select f from weft.audit_facts f where f.company_id = company
            and f.target_kind = p_kind and f.target_id = p_record
            and (cutoff is null or (f.occurred_at, f.id) < (cutoff, p_after))
            and case when (f.action_id || '@' || f.action_version) = any (actions)
                  then weft.history_fact_visible(viewer, p_kind, p_record, fields, f)
                  else false end
            order by f.occurred_at desc, f.id desc limit 51)
          union all
          (select matched.fact from weft.contact_relation_facts r
            join lateral (
              select f as fact from weft.audit_facts f where f.company_id = r.company_id and f.id = r.id offset 0
            ) matched on true
           where p_kind = 'contact' and r.company_id = company and r.related_id = p_record
             and (cutoff is null or ((matched.fact).occurred_at, (matched.fact).id) < (cutoff, p_after))
             and weft.history_fact_visible(viewer, p_kind, p_record, fields, matched.fact)
           order by (matched.fact).occurred_at desc, (matched.fact).id desc limit 51)
        ) q order by (q.f).occurred_at desc, (q.f).id desc limit 51
      ), shown as materialized (
        select p.f from page p order by (p.f).occurred_at desc, (p.f).id desc limit 50
      )
      select jsonb_build_object(
        'rows', coalesce((select jsonb_agg(jsonb_build_object(
          'id', (s.f).id, 'action', (s.f).action_id, 'version', (s.f).action_version,
          'occurredAt', (s.f).occurred_at, 'outcome', (s.f).outcome,
          'canUndo', weft.history_inverse(viewer, s.f) is not null
        ) || weft.actor_details(viewer,case when (s.f).actor_kind = 'user' then (s.f).actor_name::uuid end,
                                (s.f).connection) order by (s.f).occurred_at desc, (s.f).id desc) from shown s), '[]'),
        'next', case when (select count(*) from page) > 50
                then (select (s.f).id from shown s order by (s.f).occurred_at, (s.f).id limit 1) end,
        'timeZone', (select c.time_zone from weft.companies c where c.id = company),
        'canEditPhone', p_kind = 'contact' and 'phone' = any (fields) and exists (
          select from weft.contacts c where c.id = p_record
           and weft.grant_covers(viewer, 'contact', 'update', '{phone}', c.id, array[c.site_id], c.assignee)
        )
      )
    );
  end
  $$;

create or replace function weft.notification_view(p_person uuid, p_notification weft.notifications)
  returns jsonb
  language sql stable set search_path = ''
  as $$
    select pg_catalog.jsonb_build_object(
        'id', p_notification.id, 'kind', p_notification.kind,
        'createdAt', pg_catalog.to_char(p_notification.created_at at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'read', p_notification.read_at is not null,
        'title', a.title, 'contactId', c.id,
        'contactName', case when 'name' = any (weft.visible_fields(p_person, 'contact', c.id,
          array[c.site_id], c.assignee)) then c.name end)
        || weft.actor_details(p_person, p_notification.actor, p_notification.connection)
      from weft.activities a
      join weft.contacts c on c.company_id = a.company_id and c.id = a.contact_id
     where a.company_id = p_notification.company_id and a.id = p_notification.subject_id
       and weft.notification_visible(p_person, p_notification)
  $$;

-- Keep browser-only reads and changes behind an explicit proof check, even
-- if a future delegated call uses the browser login.

alter function weft.appearance_for() rename to appearance_for_base;
revoke all on function weft.appearance_for_base() from weft_business;
create function weft.appearance_for() returns jsonb
  language plpgsql stable security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  return weft.appearance_for_base();
end $$;
revoke all on function weft.appearance_for() from public;
grant execute on function weft.appearance_for() to weft_business;

alter function weft.contact_file_capabilities_for(uuid) rename to contact_file_capabilities_for_base;
revoke all on function weft.contact_file_capabilities_for_base(uuid) from weft_business;
create function weft.contact_file_capabilities_for(p_contact uuid) returns TABLE(id uuid, file_id uuid, expires_at timestamp with time zone)
  language plpgsql stable security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  return query select * from weft.contact_file_capabilities_for_base($1);
end $$;
revoke all on function weft.contact_file_capabilities_for(uuid) from public;
grant execute on function weft.contact_file_capabilities_for(uuid) to weft_business;

CREATE OR REPLACE FUNCTION weft.contact_file_download(p_contact uuid, p_file uuid)
 RETURNS TABLE(sha256 bytea, byte_size bigint, media_type text, display_name text, token_hash bytea)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  declare
    viewer uuid;
    row_site uuid;
    row_assignee uuid;
    row_merged uuid;
    present boolean;
    allowed boolean;
    dummy bytea := pg_catalog.decode(
      '9edb2911e0c60a3770a7848670a1ff8a0a211078739c9898b6c1e09f40c12cd9',
      'hex'
    );
  begin
    perform weft.require_company();
    viewer := weft.require_web_credential();
    select c.site_id, c.assignee, c.merged_into
      into row_site, row_assignee, row_merged
      from weft.contacts c
     where c.id = p_contact;
    present := found and row_merged is null;
    allowed := 'files' = any (
      weft.visible_fields(
        viewer,
        'contact',
        p_contact,
        case when present then array[row_site] else null::uuid[] end,
        case when present then row_assignee else null end
      )
    );
    if not present then
      allowed := false;
    end if;
    return query
      with live as (
        select cap.token_hash as live_hash,
               f.sha256 as live_sha,
               f.byte_size as live_size,
               f.media_type as live_type,
               f.display_name as live_name,
               row_number() over (order by cap.created_at desc, cap.id desc) as n
          from weft.files f
          join weft.file_capabilities cap
            on cap.company_id = f.company_id
           and cap.file_id = f.id
         where allowed
           and f.id = p_file
           and f.contact_id = p_contact
           and f.removed_at is null
           and f.published_at is not null
           and cap.revoked_at is null
           and cap.expires_at > pg_catalog.clock_timestamp()
      )
      select live.live_sha, live.live_size, live.live_type, live.live_name,
             coalesce(live.live_hash, dummy)
        from pg_catalog.generate_series(1, 20) as slot(n)
        left join live on live.n = slot.n;
  end
  $function$;

alter function weft.notification_entry(uuid) rename to notification_entry_base;
revoke all on function weft.notification_entry_base(uuid) from weft_business;
create function weft.notification_entry(p_id uuid) returns jsonb
  language plpgsql stable security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  return weft.notification_entry_base($1);
end $$;
revoke all on function weft.notification_entry(uuid) from public;
grant execute on function weft.notification_entry(uuid) to weft_business;

alter function weft.notification_mark_read(uuid) rename to notification_mark_read_base;
revoke all on function weft.notification_mark_read_base(uuid) from weft_business;
create function weft.notification_mark_read(p_id uuid) returns void
  language plpgsql security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  perform weft.notification_mark_read_base($1);
end $$;
revoke all on function weft.notification_mark_read(uuid) from public;
grant execute on function weft.notification_mark_read(uuid) to weft_business;

alter function weft.notification_open(uuid) rename to notification_open_base;
revoke all on function weft.notification_open_base(uuid) from weft_business;
create function weft.notification_open(p_id uuid) returns uuid
  language plpgsql security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  return weft.notification_open_base($1);
end $$;
revoke all on function weft.notification_open(uuid) from public;
grant execute on function weft.notification_open(uuid) to weft_business;

alter function weft.notification_preferences_for() rename to notification_preferences_for_base;
revoke all on function weft.notification_preferences_for_base() from weft_business;
create function weft.notification_preferences_for() returns jsonb
  language plpgsql stable security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  return weft.notification_preferences_for_base();
end $$;
revoke all on function weft.notification_preferences_for() from public;
grant execute on function weft.notification_preferences_for() to weft_business;

alter function weft.notification_preferences_set(text, boolean, boolean, text) rename to notification_preferences_set_base;
revoke all on function weft.notification_preferences_set_base(text, boolean, boolean, text) from weft_business;
create function weft.notification_preferences_set(p_kind text, p_in_app boolean, p_email boolean, p_locale text) returns void
  language plpgsql security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  perform weft.notification_preferences_set_base($1, $2, $3, $4);
end $$;
revoke all on function weft.notification_preferences_set(text, boolean, boolean, text) from public;
grant execute on function weft.notification_preferences_set(text, boolean, boolean, text) to weft_business;

alter function weft.notification_unread_count() rename to notification_unread_count_base;
revoke all on function weft.notification_unread_count_base() from weft_business;
create function weft.notification_unread_count() returns integer
  language plpgsql stable security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  return weft.notification_unread_count_base();
end $$;
revoke all on function weft.notification_unread_count() from public;
grant execute on function weft.notification_unread_count() to weft_business;

alter function weft.notifications_for(uuid) rename to notifications_for_base;
revoke all on function weft.notifications_for_base(uuid) from weft_business;
create function weft.notifications_for(p_after uuid) returns jsonb
  language plpgsql stable security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  return weft.notifications_for_base($1);
end $$;
revoke all on function weft.notifications_for(uuid) from public;
grant execute on function weft.notifications_for(uuid) to weft_business;

alter function weft.notifications_mark_all_read() rename to notifications_mark_all_read_base;
revoke all on function weft.notifications_mark_all_read_base() from weft_business;
create function weft.notifications_mark_all_read() returns integer
  language plpgsql security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  return weft.notifications_mark_all_read_base();
end $$;
revoke all on function weft.notifications_mark_all_read() from public;
grant execute on function weft.notifications_mark_all_read() to weft_business;

alter function weft.person_appearance_set(text, boolean) rename to person_appearance_set_base;
revoke all on function weft.person_appearance_set_base(text, boolean) from weft_business;
create function weft.person_appearance_set(p_mode text, p_single_key boolean) returns void
  language plpgsql security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  perform weft.person_appearance_set_base($1, $2);
end $$;
revoke all on function weft.person_appearance_set(text, boolean) from public;
grant execute on function weft.person_appearance_set(text, boolean) to weft_business;

alter function weft.quote_create(uuid, uuid, uuid, uuid, text, integer) rename to quote_create_base;
revoke all on function weft.quote_create_base(uuid, uuid, uuid, uuid, text, integer) from weft_business;
create function weft.quote_create(p_call uuid, p_id uuid, p_contact uuid, p_deal uuid, p_title text, p_discount integer) returns text[]
  language plpgsql security definer set search_path = '' as $$
begin
  if (weft.current_proof()).credential <> 'web' and p_discount is distinct from 0 then
    raise exception 'assistant_excluded' using errcode = '42501';
  end if;
  return weft.quote_create_base($1, $2, $3, $4, $5, $6);
end $$;
revoke all on function weft.quote_create(uuid, uuid, uuid, uuid, text, integer) from public;
grant execute on function weft.quote_create(uuid, uuid, uuid, uuid, text, integer) to weft_business;

alter function weft.quote_line_add(uuid, uuid, uuid, text, uuid, text, integer, text, integer) rename to quote_line_add_base;
revoke all on function weft.quote_line_add_base(uuid, uuid, uuid, text, uuid, text, integer, text, integer) from weft_business;
create function weft.quote_line_add(p_call uuid, p_line uuid, p_quote uuid, p_kind text, p_price uuid, p_body text, p_quantity integer, p_category text, p_discount integer) returns text[]
  language plpgsql security definer set search_path = '' as $$
begin
  if (weft.current_proof()).credential <> 'web' and p_discount is distinct from 0 then
    raise exception 'assistant_excluded' using errcode = '42501';
  end if;
  return weft.quote_line_add_base($1, $2, $3, $4, $5, $6, $7, $8, $9);
end $$;
revoke all on function weft.quote_line_add(uuid, uuid, uuid, text, uuid, text, integer, text, integer) from public;
grant execute on function weft.quote_line_add(uuid, uuid, uuid, text, uuid, text, integer, text, integer) to weft_business;

alter function weft.quote_print_download(uuid, uuid) rename to quote_print_download_base;
revoke all on function weft.quote_print_download_base(uuid, uuid) from weft_business;
create function weft.quote_print_download(p_quote uuid, p_print uuid) returns TABLE(sha256 bytea, byte_size bigint, number text, revision integer)
  language plpgsql stable security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  return query select * from weft.quote_print_download_base($1, $2);
end $$;
revoke all on function weft.quote_print_download(uuid, uuid) from public;
grant execute on function weft.quote_print_download(uuid, uuid) to weft_business;

alter function weft.quote_sheet_for(uuid) rename to quote_sheet_for_base;
revoke all on function weft.quote_sheet_for_base(uuid) from weft_business;
create function weft.quote_sheet_for(p_quote uuid) returns TABLE(sha256 bytea, byte_size bigint, media_type text)
  language plpgsql stable security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  return query select * from weft.quote_sheet_for_base($1);
end $$;
revoke all on function weft.quote_sheet_for(uuid) from public;
grant execute on function weft.quote_sheet_for(uuid) to weft_business;

grant usage on schema weft to weft_assistant;
grant execute on function weft.prove_confirmed_call(uuid,text) to weft_business;

grant execute on function
  weft.agenda_for(date, uuid),
  weft.catalog_price_lists(),
  weft.catalog_prices(),
  weft.catalog_products(),
  weft.catalog_variants(),
  weft.contact_activities_for(uuid, uuid, text),
  weft.contact_channels_for(uuid),
  weft.contact_create_problem(uuid, text[]),
  weft.contact_custom_for(uuid),
  weft.contact_directory_for(text, text, text, text, uuid, uuid, uuid, uuid, integer, boolean, uuid),
  weft.contact_duplicates_for(uuid),
  weft.contact_files_for(uuid),
  weft.contact_for(uuid),
  weft.contact_merge_problem(uuid, uuid, boolean),
  weft.contact_merges_for(uuid),
  weft.contact_notes_for(uuid),
  weft.contact_relation_history_for(uuid),
  weft.contact_relations_for(uuid, text, uuid),
  weft.contact_sites_for(),
  weft.contact_status_changes_for(uuid),
  weft.contact_status_for(uuid),
  weft.contact_status_origins_for(uuid),
  weft.contact_statuses_for(),
  weft.contacts_for(text, text, text, text, uuid, uuid, uuid, integer),
  weft.contacts_for(text, text, text, text, uuid, uuid, uuid, uuid, integer),
  weft.deal_stages_for(),
  weft.deals_for(uuid),
  weft.disk_admits(text),
  weft.disk_admits_action(text),
  weft.file_limits(),
  weft.history_undo_target(text, uuid, uuid),
  weft.may_create_deal(uuid),
  weft.may_create_quote(uuid),
  weft.may_read_deals(),
  weft.may_read_quotes(),
  weft.my_bundles(),
  weft.order_for(uuid, uuid),
  weft.orders_for(),
  weft.quote_document_for(uuid),
  weft.quote_line_kinds_for(),
  weft.quote_lines_for(uuid),
  weft.quote_prints_for(uuid),
  weft.quote_rule(uuid),
  weft.quote_writes_open(),
  weft.quotes_for(uuid),
  weft.record_contract_limits(),
  weft.record_for(uuid),
  weft.record_history_for(text, uuid, uuid),
  weft.record_types_for(uuid),
  weft.records_for(uuid, uuid),
  weft.roles_for(),
  weft.sales_available(text),
  weft.sites_for(),
  weft.tax_line(bigint, boolean, text),
  weft.tax_readiness(),
  weft.tax_regimes(),
  weft.team_members(),
  weft.prove_assistant(text),
  weft.bind_assistant(text)
  to weft_assistant;

grant execute on function
  weft.admit_person_action(text, integer, text, uuid),
  weft.contact_add_activity(uuid, uuid, text, text, text, uuid),
  weft.contact_add_note(uuid, uuid, text),
  weft.contact_become_customer(uuid, uuid),
  weft.contact_change_phone(uuid, uuid, uuid, text),
  weft.contact_change_task(uuid, uuid, text, uuid, uuid, text, text, uuid),
  weft.contact_create(uuid, uuid, uuid, text, text, text, text, uuid, text, text),
  weft.contact_custom_write(uuid, text, uuid, jsonb),
  weft.contact_file_restore(uuid, uuid, uuid),
  weft.contact_relation_set(uuid, uuid, uuid, uuid, text, text),
  weft.contact_set_status(uuid, uuid, uuid),
  weft.deal_create(uuid, uuid, uuid, text),
  weft.deal_move(uuid, uuid, uuid),
  weft.fail_person_call(uuid, text),
  weft.finish_person_call(uuid, jsonb),
  weft.open_person_attempt(uuid, text, text, integer, text, uuid, text, integer),
  weft.prepare_history_undo(uuid, text, uuid, uuid),
  weft.quote_create(uuid, uuid, uuid, uuid, text, integer),
  weft.quote_line_add(uuid, uuid, uuid, text, uuid, text, integer, text, integer),
  weft.touch_person_attempt(uuid, integer),
  weft.record_assistant_use(uuid)
  to weft_assistant;
