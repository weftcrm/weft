-- SPDX-License-Identifier: AGPL-3.0-only
-- The action log: one fact for every call Weft allowed, saying whether it was
-- carried out, and the bodies some actions keep with their fact.
--
-- audit_facts says who acted, what they did, to which record, when, how, and the
-- outcome. Its id is the id of the call, fixed before the effect runs, so a call
-- has at most one fact. A call that was carried out has a "succeeded" fact,
-- written in the same transaction as its effect. A call whose transaction did not
-- commit has a "failed" fact, written afterwards in a transaction of its own, and
-- nothing else: no business write and no body. A denied call has no fact. Facts
-- hold no body and are kept for 12 months (retain_until); the deletion job
-- arrives with S19.
--
-- audit_content holds a body where an action needs one (for example what a record
-- looked like before a change, so the change can be undone). Every body has its
-- own expiry, set from the days the action declares, at most 12 months after it
-- was written; once expired no Weft role sees it, even before the deletion job
-- removes it.
--
-- No runtime role may write either table. The one way in is weft.record_action(),
-- the audit writer: it runs as the owner, applies the rules of authorize() to the
-- actions registered in weft_meta.actions, and sets every time itself. Before a
-- handler runs, weft.admit_action() asks the same registry, so a call the
-- database would not record never runs. No role may
-- read either table but the owner, which forced row-level security binds: no
-- route lists audit rows yet. The status page reads only when Weft was installed,
-- through weft.installed_at().
--
-- Row-level security and the triggers below bind the Weft roles. The schema owner
-- can still change the schema (drop a trigger, grant itself a privilege back,
-- disable row-level security), and a superuser bypasses all of it: protecting the
-- log against them takes a separate trust boundary, such as a copy outside this
-- database.

-- The actions the database knows: the audit writer accepts a fact only for one of
-- them. It mirrors the registry of the code (src/core-actions.ts); a database test
-- compares the two. It is not tenant data: every company has the same actions.
create table weft_meta.actions (
  action_id text not null,
  -- 1 to 2147483647, the range of an integer: MAX_ACTION_VERSION in src/actions.ts.
  action_version integer not null,
  -- The kind of record the action applies to.
  target_kind text not null,
  -- The system components that may run it. Deny by default: an empty list allows nobody.
  allow_system text[] not null,
  -- How many days a body lives, when the action keeps one (MAX_KEEP_DAYS).
  keep_days integer,
  primary key (action_id, action_version),
  constraint actions_id check (
    action_id ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$' and length(action_id) <= 120
  ),
  constraint actions_version check (action_version between 1 and 2147483647),
  constraint actions_target check (
    target_kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$' and length(target_kind) <= 120
  ),
  constraint actions_keep_days check (keep_days between 1 and 365)
);

-- The actions of the core.
insert into weft_meta.actions (action_id, action_version, target_kind, allow_system, keep_days)
values ('core.system.installed', 1, 'company', '{installer}', null);

create table weft.audit_facts (
  company_id uuid not null references weft.companies (id),
  -- The id of the call.
  id uuid not null primary key,
  -- When: the start of the transaction that wrote the fact.
  occurred_at timestamptz not null default now(),
  -- 12 calendar months later, in UTC.
  retain_until timestamptz not null generated always as (
    ((occurred_at at time zone 'UTC') + interval '12 months') at time zone 'UTC'
  ) stored,
  -- Whether the call was carried out.
  outcome text not null,
  -- Who: until people exist (S06), only the system acts, as a named component.
  actor_kind text not null,
  actor_name text not null,
  -- How the call reached Weft.
  via text not null,
  -- What: the registered action and its version.
  action_id text not null,
  action_version integer not null,
  -- The record the action applied to.
  target_kind text not null,
  target_id uuid not null,
  constraint audit_facts_company_id_id_key unique (company_id, id),
  constraint audit_facts_outcome check (outcome in ('succeeded', 'failed')),
  constraint audit_facts_actor check (
    actor_kind = 'system' and actor_name ~ '^[a-z][a-z0-9_]{0,62}$'
  ),
  constraint audit_facts_via check (via in ('cli', 'web')),
  constraint audit_facts_action check (
    action_id ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'
    and length(action_id) <= 120
    and action_version between 1 and 2147483647
  ),
  constraint audit_facts_target check (
    target_kind ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$' and length(target_kind) <= 120
  )
);

-- The history of one record (S19) reads its facts in order.
create index audit_facts_target on weft.audit_facts (company_id, target_kind, target_id, occurred_at);

create table weft.audit_content (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  fact_id uuid not null,
  body jsonb not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  constraint audit_content_company_id_id_key unique (company_id, id),
  -- A body never outlives its fact.
  constraint audit_content_fact foreign key (company_id, fact_id)
    references weft.audit_facts (company_id, id) on delete cascade,
  constraint audit_content_expiry check (
    expires_at > created_at
    and expires_at <= ((created_at at time zone 'UTC') + interval '12 months') at time zone 'UTC'
  )
);

create index audit_content_fact_id on weft.audit_content (company_id, fact_id);

-- Row-level security, forced so that it binds the table owner too, and with it
-- the audit writer. There is no update or delete policy: no Weft role can change
-- or remove a fact or a body.
alter table weft.audit_facts enable row level security;
alter table weft.audit_facts force row level security;

create policy audit_facts_insert on weft.audit_facts
  for insert
  with check (company_id = weft.current_company_id());

create policy audit_facts_read on weft.audit_facts
  for select
  using (company_id = weft.current_company_id());

alter table weft.audit_content enable row level security;
alter table weft.audit_content force row level security;

create policy audit_content_insert on weft.audit_content
  for insert
  with check (company_id = weft.current_company_id());

-- An expired body is invisible, whoever asks. statement_timestamp() is the start
-- of the current statement, so a transaction that stays open does not keep
-- seeing a body after it expires.
create policy audit_content_read on weft.audit_content
  for select
  using (company_id = weft.current_company_id() and expires_at > pg_catalog.statement_timestamp());

-- TRUNCATE is outside row-level security. The owner gives up the privilege, and a
-- trigger refuses a truncate even if the owner takes it back.
revoke truncate on weft.audit_facts, weft.audit_content from weft_migrator;

create function weft.audit_refuse_truncate() returns trigger
  language plpgsql
  set search_path = ''
  as $$
  begin
    raise exception 'the action log cannot be truncated (%)', tg_table_name
      using errcode = '42501';
  end
  $$;

revoke all on function weft.audit_refuse_truncate() from public;

create trigger audit_facts_no_truncate
  before truncate on weft.audit_facts
  for each statement execute function weft.audit_refuse_truncate();

create trigger audit_content_no_truncate
  before truncate on weft.audit_content
  for each statement execute function weft.audit_refuse_truncate();

-- The registered action of a call, when the registry of the database admits the
-- call in the company of the transaction: the company exists in weft.companies
-- (a fact needs it), the action is in weft_meta.actions, lists the actor, and
-- applies to the target's kind (a company target is the company of the
-- transaction). It refuses (42501) anything else, the rules of
-- authorize() again, deny by default. No role may call it: the two functions
-- below call it as the owner.
create function weft.audit_admitted(
  p_actor_kind text,
  p_actor_name text,
  p_action_id text,
  p_action_version integer,
  p_target_kind text,
  p_target_id uuid
) returns weft_meta.actions
  language plpgsql
  stable
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.current_company_id();
    registered weft_meta.actions%rowtype;
  begin
    if company is null then
      raise exception 'the action log needs the company of the transaction' using errcode = '42501';
    end if;
    if not exists (select from weft.companies c where c.id = company) then
      raise exception 'the company of the transaction does not exist' using errcode = '42501';
    end if;
    select a.* into registered
      from weft_meta.actions a
     where a.action_id = p_action_id and a.action_version = p_action_version;
    if not found then
      raise exception 'no such action is registered' using errcode = '42501';
    end if;
    if p_actor_kind is distinct from 'system'
       or not coalesce(p_actor_name = any (registered.allow_system), false) then
      raise exception 'the action does not allow this actor' using errcode = '42501';
    end if;
    if p_target_kind is distinct from registered.target_kind
       or p_target_id is null
       or (p_target_kind = 'company' and p_target_id <> company) then
      raise exception 'the target is not a record of the kind the action applies to'
        using errcode = '42501';
    end if;
    return registered;
  end
  $$;

revoke all on function weft.audit_admitted(text, text, text, integer, text, uuid) from public;

-- Whether the registry of the database admits a call: it returns nothing, or
-- refuses (42501). The registry of the code (src/audit.ts) asks before it runs
-- the handler, so a call the database would not record never runs. It runs as
-- the owner, with an empty search_path, and reveals nothing but the refusal.
create function weft.admit_action(
  p_actor_kind text,
  p_actor_name text,
  p_action_id text,
  p_action_version integer,
  p_target_kind text,
  p_target_id uuid
) returns void
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.audit_admitted(
      p_actor_kind, p_actor_name, p_action_id, p_action_version, p_target_kind, p_target_id
    );
  end
  $$;

revoke all on function weft.admit_action(text, text, text, integer, text, uuid) from public;
grant execute on function weft.admit_action(text, text, text, integer, text, uuid) to weft_runtime;

-- The audit writer. It writes the fact of call p_call_id, in the company of the
-- transaction, and the body when one is given. It refuses (42501) a call the
-- registry of the database does not admit (weft.audit_admitted()), and a body
-- for a failed call or for an action that keeps none. The times and the expiry
-- come from the database.
--
-- A "failed" fact never replaces a fact already written for the call: when the
-- commit of a call succeeded but its answer was lost, the "succeeded" fact holds
-- the id and the "failed" write changes nothing. The writer then returns the
-- outcome stored for the call, and only that: one word, "succeeded" or "failed",
-- for this call id, and only when the stored fact has the same company, action,
-- actor, target and via as the call being written. Otherwise it refuses (42501)
-- and the stored fact stays as it is. This is what lets the registry reconcile a
-- lost answer; it reveals nothing else about the log.
--
-- It runs as the owner, which forced row-level security still binds. Every name
-- is schema-qualified and the search_path is empty, so the caller cannot change
-- what it reads or writes.
create function weft.record_action(
  p_call_id uuid,
  p_outcome text,
  p_actor_kind text,
  p_actor_name text,
  p_via text,
  p_action_id text,
  p_action_version integer,
  p_target_kind text,
  p_target_id uuid,
  p_body jsonb
) returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.current_company_id();
    registered weft_meta.actions%rowtype;
    recorded pg_catalog.text;
  begin
    if p_call_id is null or p_outcome is null or p_outcome not in ('succeeded', 'failed') then
      raise exception 'a fact needs the id of its call and an outcome, succeeded or failed'
        using errcode = '22023';
    end if;
    registered := weft.audit_admitted(
      p_actor_kind, p_actor_name, p_action_id, p_action_version, p_target_kind, p_target_id
    );
    if p_body is not null and (p_outcome <> 'succeeded' or registered.keep_days is null) then
      raise exception 'the action keeps no body for this call' using errcode = '42501';
    end if;

    if p_outcome = 'failed' then
      insert into weft.audit_facts
        (company_id, id, outcome, actor_kind, actor_name, via, action_id, action_version, target_kind, target_id)
      values
        (company, p_call_id, p_outcome, p_actor_kind, p_actor_name, p_via, p_action_id, p_action_version, p_target_kind, p_target_id)
      on conflict (id) do nothing;
    else
      insert into weft.audit_facts
        (company_id, id, outcome, actor_kind, actor_name, via, action_id, action_version, target_kind, target_id)
      values
        (company, p_call_id, p_outcome, p_actor_kind, p_actor_name, p_via, p_action_id, p_action_version, p_target_kind, p_target_id);
    end if;

    if p_body is not null then
      -- Whole days in UTC from the start of the transaction, the same instant as created_at.
      insert into weft.audit_content (company_id, fact_id, body, expires_at)
      values (
        company, p_call_id, p_body,
        ((pg_catalog.now() at time zone 'UTC') + pg_catalog.make_interval(days => registered.keep_days))
          at time zone 'UTC'
      );
    end if;

    select f.outcome into recorded
      from weft.audit_facts f
     where f.id = p_call_id
       and f.company_id = company
       and f.action_id = p_action_id
       and f.action_version = p_action_version
       and f.actor_kind = p_actor_kind
       and f.actor_name = p_actor_name
       and f.target_kind = p_target_kind
       and f.target_id = p_target_id
       and f.via = p_via;
    if not found then
      raise exception 'the call is already recorded with other details' using errcode = '42501';
    end if;
    return recorded;
  end
  $$;

revoke all on function weft.record_action(uuid, text, text, text, text, text, integer, text, uuid, jsonb) from public;
grant execute on function weft.record_action(uuid, text, text, text, text, text, integer, text, uuid, jsonb) to weft_runtime;

-- When Weft was installed for the company of the transaction: the time of its
-- first "core.system.installed" call that succeeded, or null. It runs as the
-- owner, which forced row-level security still binds, so it sees only the
-- current company's facts. It returns one time and nothing else about the log.
-- Every name is schema-qualified and the search_path is empty, so the caller
-- cannot change what it reads.
create function weft.installed_at() returns pg_catalog.timestamptz
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select pg_catalog.min(f.occurred_at)
      from weft.audit_facts f
     where f.action_id = 'core.system.installed'
       and f.action_version = 1
       and f.outcome = 'succeeded'
  $$;

revoke all on function weft.installed_at() from public;
grant execute on function weft.installed_at() to weft_runtime;
