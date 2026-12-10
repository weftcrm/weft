-- SPDX-License-Identifier: AGPL-3.0-only
-- Sites, roles and grants (slice S10).
--
-- A person sees and changes data only through the roles the company gives them.
-- A role is a set of bundles (weft.role_grants), and one row is one bundle:
-- what may be done (operation) on which kind of data (resource), to which of
-- its fields, and on which rows (scope):
--   all   every row of the company;
--   site  rows of a site the person works at (weft.user_sites);
--   own   rows assigned to the person, or shared with them (weft.record_shares).
-- "Own" means assigned, never created: a record handed to someone else stops
-- being the creator's (design §1.4).
--
-- A bundle is evaluated as a whole (design §C.3, decision D19). A request is
-- covered when one single bundle covers its operation, every field it asks for,
-- and the row. Fields of one bundle are never combined with the scope of
-- another: with (contact, read, {address}, all) and (contact, read, {phone},
-- own), a person reads the address of every contact and the phone of their own
-- contacts only, never the phone of all of them. Field masking follows the same
-- rule per row: a field is visible on a row only when one bundle that matches
-- that row names it.
--
-- Everything is decided here, in the database, where the data leaves it, for
-- the person whose session the transaction proved (weft.prove_session()): no
-- function takes the person as a parameter, and the app never filters or
-- hides fields itself. A person with no role, or no bundle for a resource,
-- gets nothing.
--
-- The app reads and changes this data as weft_business, a role that holds no
-- privilege on any table and cannot read the sign-in tables: it reaches the
-- data only through the functions below. weft_runtime, the role of sign-in and
-- setup, which can read the session tokens, holds no privilege here at all,
-- and loses its direct privileges on weft.sites (0003): sites, too, are read
-- and changed only through these functions.
--
-- The five ready roles are the generic ones of the design: owner, site_manager,
-- sales, warehouse, read_only. They are the same for every company, live in
-- weft_meta, and are copied into each company's own tables when the company is
-- created. No other role is ready: a role mapping for one customer's migration
-- belongs to that customer's migration work, never to these defaults.
--
-- The actions of a person are admitted by the same writer as the system's (0004):
-- weft_meta.actions says which bundle an action needs, and the audit writer
-- refuses the call unless one bundle of the person covers it on its target.
-- weft_business reaches the log only through the functions of the person
-- (weft.open_person_attempt() and the others below), which take the person
-- from the proven session; it may not admit, open or record a call of the
-- system.

-- What can be granted: the kinds of data and their fields. Not tenant data; a
-- later slice adds its resource here (contacts arrive with S14, which may add
-- fields to "contact").
create table weft_meta.resources (
  resource text not null primary key,
  constraint resources_name check (resource ~ '^[a-z][a-z0-9_]*$' and length(resource) <= 60)
);

create table weft_meta.resource_fields (
  resource text not null references weft_meta.resources (resource),
  field text not null,
  primary key (resource, field),
  constraint resource_fields_name check (field ~ '^[a-z][a-z0-9_]*$' and length(field) <= 60)
);

insert into weft_meta.resources (resource)
values ('contact'), ('role'), ('site'), ('user');

insert into weft_meta.resource_fields (resource, field)
values
  ('contact', 'address'),
  ('contact', 'email'),
  ('contact', 'name'),
  ('contact', 'phone'),
  ('role', 'grants'),
  ('role', 'name'),
  ('site', 'name'),
  ('user', 'email'),
  ('user', 'name'),
  ('user', 'roles'),
  ('user', 'sites');

-- Every field of a bundle is a field of its resource, named once. A trigger,
-- because the fields live in another table; it runs as the owner, so whoever
-- writes the bundle needs no privilege on the catalog.
create function weft_meta.require_grant_fields() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    if new.fields is null
       or pg_catalog.cardinality(new.fields) = 0
       or pg_catalog.array_position(new.fields, null) is not null
       or (select pg_catalog.count(distinct f) from pg_catalog.unnest(new.fields) as f)
          <> pg_catalog.cardinality(new.fields)
       or exists (
         select from pg_catalog.unnest(new.fields) as f
          where not exists (
            select from weft_meta.resource_fields rf
             where rf.resource = new.resource and rf.field = f
          )
       ) then
      raise exception 'a bundle names one or more fields of its resource, each once'
        using errcode = '23514';
    end if;
    return new;
  end
  $$;

revoke all on function weft_meta.require_grant_fields() from public;

-- The ready roles and their bundles, the same for every company. [proposal: the
-- bundles; the five roles are decided]
create table weft_meta.ready_roles (
  role_key text not null primary key,
  position integer not null unique,
  constraint ready_roles_generic check (
    role_key in ('owner', 'site_manager', 'sales', 'warehouse', 'read_only')
  )
);

create table weft_meta.ready_role_grants (
  role_key text not null references weft_meta.ready_roles (role_key),
  resource text not null references weft_meta.resources (resource),
  operation text not null,
  fields text[] not null,
  scope text not null,
  primary key (role_key, resource, operation, scope),
  constraint ready_role_grants_operation check (operation in ('read', 'create', 'update', 'delete')),
  constraint ready_role_grants_scope check (scope in ('all', 'site', 'own'))
);

create trigger ready_role_grants_fields
  before insert or update on weft_meta.ready_role_grants
  for each row execute function weft_meta.require_grant_fields();

insert into weft_meta.ready_roles (role_key, position)
values ('owner', 1), ('site_manager', 2), ('sales', 3), ('warehouse', 4), ('read_only', 5);

insert into weft_meta.ready_role_grants (role_key, resource, operation, fields, scope)
values
  -- The owner sees and runs everything, in every site.
  ('owner', 'contact', 'read', '{name,email,phone,address}', 'all'),
  ('owner', 'contact', 'create', '{name,email,phone,address}', 'all'),
  ('owner', 'contact', 'update', '{name,email,phone,address}', 'all'),
  ('owner', 'contact', 'delete', '{name,email,phone,address}', 'all'),
  ('owner', 'user', 'read', '{name,email,roles,sites}', 'all'),
  ('owner', 'user', 'create', '{name,email}', 'all'),
  ('owner', 'user', 'update', '{name,email,roles,sites}', 'all'),
  ('owner', 'site', 'read', '{name}', 'all'),
  ('owner', 'site', 'create', '{name}', 'all'),
  ('owner', 'site', 'update', '{name}', 'all'),
  ('owner', 'role', 'read', '{name,grants}', 'all'),
  -- A site manager works the contacts of their sites and sees who works there.
  ('site_manager', 'contact', 'read', '{name,email,phone,address}', 'site'),
  ('site_manager', 'contact', 'create', '{name,email,phone,address}', 'site'),
  ('site_manager', 'contact', 'update', '{name,email,phone,address}', 'site'),
  ('site_manager', 'user', 'read', '{name,email,roles,sites}', 'site'),
  ('site_manager', 'user', 'read', '{name}', 'all'),
  ('site_manager', 'site', 'read', '{name}', 'all'),
  ('site_manager', 'role', 'read', '{name}', 'all'),
  -- A salesperson works the contacts assigned to them.
  ('sales', 'contact', 'read', '{name,email,phone,address}', 'own'),
  ('sales', 'contact', 'create', '{name,email,phone,address}', 'own'),
  ('sales', 'contact', 'update', '{name,email,phone,address}', 'own'),
  ('sales', 'user', 'read', '{name}', 'all'),
  ('sales', 'site', 'read', '{name}', 'all'),
  ('sales', 'role', 'read', '{name}', 'all'),
  -- The warehouse reads names and addresses of the contacts of its sites.
  ('warehouse', 'contact', 'read', '{name,address}', 'site'),
  ('warehouse', 'user', 'read', '{name}', 'all'),
  ('warehouse', 'site', 'read', '{name}', 'all'),
  ('warehouse', 'role', 'read', '{name}', 'all'),
  -- Read-only reads the contacts of its sites and changes nothing.
  ('read_only', 'contact', 'read', '{name,email,phone,address}', 'site'),
  ('read_only', 'user', 'read', '{name}', 'all'),
  ('read_only', 'site', 'read', '{name}', 'all'),
  ('read_only', 'role', 'read', '{name}', 'all');

-- The roles of a company: the ready ones, named by their key (the interface
-- translates it), and later the company's own, named by the owner.
create table weft.roles (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  ready_key text references weft_meta.ready_roles (role_key),
  name text,
  created_at timestamptz not null default now(),
  constraint roles_company_id_id_key unique (company_id, id),
  constraint roles_ready_key unique (company_id, ready_key),
  constraint roles_named check ((ready_key is null) = (name is not null)),
  constraint roles_name_not_blank check (name is null or btrim(name) <> '')
);

-- One row is one bundle, evaluated as a whole.
create table weft.role_grants (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  role_id uuid not null,
  resource text not null references weft_meta.resources (resource),
  operation text not null,
  fields text[] not null,
  scope text not null,
  constraint role_grants_company_id_id_key unique (company_id, id),
  constraint role_grants_role foreign key (company_id, role_id)
    references weft.roles (company_id, id) on delete cascade,
  constraint role_grants_operation check (operation in ('read', 'create', 'update', 'delete')),
  constraint role_grants_scope check (scope in ('all', 'site', 'own'))
);

create index role_grants_role on weft.role_grants (company_id, role_id);

create trigger role_grants_fields
  before insert or update on weft.role_grants
  for each row execute function weft_meta.require_grant_fields();

-- The roles of each person, and the sites they work at.
create table weft.user_roles (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  user_id uuid not null references weft_auth.users (id) on delete cascade,
  role_id uuid not null,
  created_at timestamptz not null default now(),
  constraint user_roles_company_id_id_key unique (company_id, id),
  constraint user_roles_once unique (company_id, user_id, role_id),
  constraint user_roles_role foreign key (company_id, role_id)
    references weft.roles (company_id, id)
);

create index user_roles_role on weft.user_roles (company_id, role_id);

create table weft.user_sites (
  company_id uuid not null,
  id uuid not null default gen_random_uuid() primary key,
  user_id uuid not null references weft_auth.users (id) on delete cascade,
  site_id uuid not null,
  created_at timestamptz not null default now(),
  constraint user_sites_company_id_id_key unique (company_id, id),
  constraint user_sites_once unique (company_id, user_id, site_id),
  constraint user_sites_site foreign key (company_id, site_id)
    references weft.sites (company_id, id)
);

-- A record shared with a person counts as their own (scope "own").
create table weft.record_shares (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  resource text not null references weft_meta.resources (resource),
  record_id uuid not null,
  user_id uuid not null references weft_auth.users (id) on delete cascade,
  shared_by uuid references weft_auth.users (id),
  created_at timestamptz not null default now(),
  constraint record_shares_company_id_id_key unique (company_id, id),
  constraint record_shares_once unique (company_id, resource, record_id, user_id)
);

alter table weft.roles enable row level security;
alter table weft.roles force row level security;
create policy roles_tenant on weft.roles
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.role_grants enable row level security;
alter table weft.role_grants force row level security;
create policy role_grants_tenant on weft.role_grants
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.user_roles enable row level security;
alter table weft.user_roles force row level security;
create policy user_roles_tenant on weft.user_roles
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.user_sites enable row level security;
alter table weft.user_sites force row level security;
create policy user_sites_tenant on weft.user_sites
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

alter table weft.record_shares enable row level security;
alter table weft.record_shares force row level security;
create policy record_shares_tenant on weft.record_shares
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- No Weft role holds a privilege on the roles, the bundles, who has which role
-- or site, or the shares. They are read only through the functions below,
-- which answer for the proven person, and changed only by the team functions,
-- inside that person's admitted call (weft.team_effect()).

-- Copies the ready roles and their bundles into company p_company, in the
-- company of the transaction (forced row-level security binds the owner too).
create function weft.seed_ready_roles(p_company uuid) returns void
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    insert into weft.roles (company_id, ready_key)
    select p_company, r.role_key from weft_meta.ready_roles r order by r.position
    on conflict (company_id, ready_key) do nothing;
    insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
    select p_company, ro.id, g.resource, g.operation, g.fields, g.scope
      from weft_meta.ready_role_grants g
      join weft.roles ro on ro.company_id = p_company and ro.ready_key = g.role_key
     where not exists (select from weft.role_grants x where x.role_id = ro.id);
  end
  $$;

revoke all on function weft.seed_ready_roles(uuid) from public;

-- Every new company gets the ready roles. The row passed its policy, so the
-- transaction already names it, except for an admin who bypasses row-level
-- security: the trigger then names it for the copy alone, and restores the
-- setting it found.
create function weft.companies_ready_roles() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  declare
    found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  begin
    perform pg_catalog.set_config('weft.company_id', new.id::pg_catalog.text, true);
    perform weft.seed_ready_roles(new.id);
    perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
    return null;
  end
  $$;

revoke all on function weft.companies_ready_roles() from public;

create trigger companies_ready_roles
  after insert on weft.companies
  for each row execute function weft.companies_ready_roles();

-- A company created before this migration gets the ready roles now, and its
-- first owner the owner role. The policies show a company's rows only to a
-- transaction that names it, and no transaction can name a company it cannot
-- read, so the owner of the table reads the companies, for this copy alone,
-- with its policy not forced; it is forced again before the migration commits.
do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    perform weft.seed_ready_roles(company);
    insert into weft.user_roles (company_id, user_id, role_id)
    select company, ic.owner_user_id, r.id
      from weft.install_codes ic
      join weft.roles r on r.company_id = company and r.ready_key = 'owner'
     where ic.company_id = company and ic.used_at is not null
    on conflict (company_id, user_id, role_id) do nothing;
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

-- The person whose session the transaction proved. The app passes on the
-- session token the person's browser sent; weft.prove_session() checks it as
-- the sign-in of Weft checks a full session (S07, S08) and keeps the person for
-- the rest of the transaction, in the company of the transaction. Every
-- function that reads or changes data for a person asks weft.proven_person(),
-- never a parameter, so a caller cannot name someone else. Only weft_business
-- may prove a session, and it cannot read any token from the database; the
-- runtime role, which can, may not call these functions.
--
-- A proof belongs to its transaction (xact, a 64-bit id that is never used
-- again), so it proves nothing to any later transaction: a rollback removes it,
-- and after the commit it only waits to be removed. The row stays until the
-- transaction ends, so whatever the caller does with deferred constraints, a
-- second person cannot be proved in the same transaction (session_proofs_once).
-- weft.prove_session() removes the proofs of transactions that have ended
-- before it writes its own. Under the company's policy, a transaction that
-- names another company sees no proof.
--
-- A proof keeps the session it was made with (session_id, the id of the row,
-- never its token): a change of the team checks that session again, by the
-- clock of that moment, once it holds the lock of the team
-- (weft.require_open_session()).
create table weft.session_proofs (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid() primary key,
  xact xid8 not null,
  person uuid not null,
  session_id uuid not null,
  constraint session_proofs_company_id_id_key unique (company_id, id),
  constraint session_proofs_once unique (company_id, xact)
);

alter table weft.session_proofs enable row level security;
alter table weft.session_proofs force row level security;
create policy session_proofs_tenant on weft.session_proofs
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- Proves the session whose token is p_token for this transaction, and returns
-- its person; refuses (42501) a token that is not a full session now: unknown,
-- expired, not past the second factor, or issued under an older credential
-- version. A transaction proves one person only.
create function weft.prove_session(p_token text) returns uuid
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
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
       and s.second_factor_at is not null
       and u.two_factor_enabled
       and s.credential_version = u.credential_version;
    if person is null then
      raise exception 'the session does not prove a person' using errcode = '42501';
    end if;
    select p.person into proven
      from weft.session_proofs p
     where p.xact = pg_catalog.pg_current_xact_id();
    if found then
      if proven <> person then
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

revoke all on function weft.prove_session(text) from public;

-- The person this transaction proved, in its company, or null.
create function weft.proven_person() returns uuid
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select p.person
      from weft.session_proofs p
     where p.xact = pg_catalog.pg_current_xact_id_if_assigned()
  $$;

revoke all on function weft.proven_person() from public;

-- The proven person, or a refusal.
create function weft.require_person() returns uuid
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    person pg_catalog.uuid := weft.proven_person();
  begin
    if person is null then
      raise exception 'the transaction proved no person' using errcode = '42501';
    end if;
    return person;
  end
  $$;

revoke all on function weft.require_person() from public;

-- The proven person, whose session is still a full one now, by the clock of
-- this moment, or a refusal (42501): not signed out, not expired, and of the
-- current credential version. The session's row and the person's row are
-- locked in share mode until the transaction ends, so a sign-out, or a change
-- of password, that is running either commits first, and is seen here, or
-- waits for this transaction. A change of the team asks it once it holds the
-- lock of the team, after any wait.
create function weft.require_open_session() returns uuid
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    person pg_catalog.uuid := weft.require_person();
    session pg_catalog.uuid;
  begin
    select p.session_id into session
      from weft.session_proofs p
     where p.xact = pg_catalog.pg_current_xact_id();
    perform 1
      from weft_auth.sessions s
      join weft_auth.users u on u.id = s.user_id
     where s.id = session
       and s.user_id = person
       and s.expires_at > pg_catalog.clock_timestamp()
       and s.second_factor_at is not null
       and u.two_factor_enabled
       and s.credential_version = u.credential_version
       for share of s, u;
    if not found then
      raise exception 'the session of the person is not open any more' using errcode = '42501';
    end if;
    return person;
  end
  $$;

revoke all on function weft.require_open_session() from public;

-- The sites of person p_person, in the company of the transaction.
create function weft.person_sites(p_person uuid) returns uuid[]
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select coalesce(pg_catalog.array_agg(us.site_id order by us.site_id), '{}')
      from weft.user_sites us
     where us.user_id = p_person
  $$;

revoke all on function weft.person_sites(uuid) from public;

-- Whether a bundle of scope p_scope, held by p_person, matches the row p_record
-- of p_resource, which belongs to sites p_sites and is assigned to p_assignee.
-- Unknown or missing values match nothing but "all".
create function weft.scope_matches(
  p_person uuid,
  p_scope text,
  p_resource text,
  p_record uuid,
  p_sites uuid[],
  p_assignee uuid
) returns boolean
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select case p_scope
      when 'all' then true
      when 'site' then coalesce(p_sites operator(pg_catalog.&&) weft.person_sites(p_person), false)
      when 'own' then coalesce(p_assignee = p_person, false)
        or exists (
          select from weft.record_shares s
           where s.resource = p_resource and s.record_id = p_record and s.user_id = p_person
        )
      else false
    end
  $$;

revoke all on function weft.scope_matches(uuid, text, text, uuid, uuid[], uuid) from public;

-- The bundles of person p_person, through every role they hold, in the company
-- of the transaction. No role may call it: the app reads the bundles of the
-- proven person (weft.my_bundles()).
create function weft.person_bundles(p_person uuid)
  returns table (resource text, operation text, fields text[], scope text)
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select distinct g.resource, g.operation, g.fields, g.scope
      from weft.user_roles ur
      join weft.role_grants g on g.company_id = ur.company_id and g.role_id = ur.role_id
     where ur.user_id = p_person
     order by 1, 2, 4, 3
  $$;

revoke all on function weft.person_bundles(uuid) from public;

-- The bundles of the proven person. The app reads them to know which forms to
-- offer; whether a request is allowed is decided again on every call.
create function weft.my_bundles()
  returns table (resource text, operation text, fields text[], scope text)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.require_company();
    return query select b.resource, b.operation, b.fields, b.scope
                   from weft.person_bundles(weft.require_person()) b;
  end
  $$;

revoke all on function weft.my_bundles() from public;

-- Whether one single bundle of p_person covers operation p_operation on every
-- field of p_fields of the row (D19). Nothing is covered without fields.
create function weft.grant_covers(
  p_person uuid,
  p_resource text,
  p_operation text,
  p_fields text[],
  p_record uuid,
  p_sites uuid[],
  p_assignee uuid
) returns boolean
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select coalesce(pg_catalog.cardinality(p_fields), 0) > 0
       and pg_catalog.array_position(p_fields, null) is null
       and exists (
         select from weft.person_bundles(p_person) b
          where b.resource = p_resource
            and b.operation = p_operation
            and b.fields operator(pg_catalog.@>) p_fields
            and weft.scope_matches(p_person, b.scope, p_resource, p_record, p_sites, p_assignee)
       )
  $$;

revoke all on function weft.grant_covers(uuid, text, text, text[], uuid, uuid[], uuid) from public;

-- The fields p_person may read on the row: each one named by a bundle that
-- matches that row. Empty when no bundle matches: the row is not visible.
create function weft.visible_fields(
  p_person uuid,
  p_resource text,
  p_record uuid,
  p_sites uuid[],
  p_assignee uuid
) returns text[]
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select coalesce(pg_catalog.array_agg(distinct f order by f), '{}')
      from weft.person_bundles(p_person) b
      cross join lateral pg_catalog.unnest(b.fields) as f
     where b.resource = p_resource
       and b.operation = 'read'
       and weft.scope_matches(p_person, b.scope, p_resource, p_record, p_sites, p_assignee)
  $$;

revoke all on function weft.visible_fields(uuid, text, uuid, uuid[], uuid) from public;

-- The sites and the assignee of a record the core knows, for the scope of an
-- action on it: a person belongs to their sites and is their own; a site is in
-- itself. A record that does not exist yet, or a kind the core does not know,
-- has neither, so only a bundle of scope "all" covers it. A later slice adds its
-- kind here (contacts with S14).
create function weft.record_scope(p_kind text, p_record uuid, out sites uuid[], out assignee uuid)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  begin
    sites := null;
    assignee := null;
    if p_kind = 'user' then
      if exists (select from weft_auth.users u where u.id = p_record) then
        sites := weft.person_sites(p_record);
        assignee := p_record;
      end if;
    elsif p_kind = 'site' then
      if exists (select from weft.sites s where s.id = p_record) then
        sites := array[p_record];
      end if;
    end if;
  end
  $$;

revoke all on function weft.record_scope(text, uuid) from public;

-- The people of the company as the proven person (the viewer) may see them: a
-- person is listed only when a bundle of the viewer matches them, and each field only when such a
-- bundle names it; "hidden" lists the fields withheld from that row. v1 serves
-- one company per database, so every person who can sign in is one of its
-- people.
create function weft.team_members()
  returns table (
    id uuid,
    name text,
    email text,
    role_ids uuid[],
    site_ids uuid[],
    hidden text[]
  )
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    person record;
    person_site_ids pg_catalog.uuid[];
    visible pg_catalog.text[];
    viewer pg_catalog.uuid;
  begin
    perform weft.require_company();
    viewer := weft.require_person();
    for person in
      select u.id, u.name, u.email from weft_auth.users u order by u.name, u.id
    loop
      person_site_ids := weft.person_sites(person.id);
      visible := weft.visible_fields(viewer, 'user', person.id, person_site_ids, person.id);
      continue when pg_catalog.cardinality(visible) = 0;
      id := person.id;
      name := case when 'name' = any (visible) then person.name end;
      email := case when 'email' = any (visible) then person.email end;
      role_ids := case when 'roles' = any (visible) then (
        select coalesce(pg_catalog.array_agg(ur.role_id order by ur.role_id), '{}')
          from weft.user_roles ur where ur.user_id = person.id
      ) end;
      site_ids := case when 'sites' = any (visible) then person_site_ids end;
      select coalesce(pg_catalog.array_agg(rf.field order by rf.field), '{}') into hidden
        from weft_meta.resource_fields rf
       where rf.resource = 'user' and not (rf.field = any (visible));
      return next;
    end loop;
  end
  $$;

revoke all on function weft.team_members() from public;

-- The sites the proven person may read the name of: every site for a bundle of
-- scope "all", their own sites for one of scope "site".
create function weft.sites_for() returns table (id uuid, name text)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
  begin
    perform weft.require_company();
    viewer := weft.require_person();
    return query
      select s.id, s.name
        from weft.sites s
       where 'name' = any (weft.visible_fields(viewer, 'site', s.id, array[s.id], null))
       order by s.name, s.id;
  end
  $$;

revoke all on function weft.sites_for() from public;

-- The roles the proven person may read the name of. A role belongs to no site
-- and to no one, so only a bundle of scope "all" reaches it. A ready role has
-- no name of its own: its key is what the interface translates.
create function weft.roles_for() returns table (id uuid, ready_key text, name text)
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
  begin
    perform weft.require_company();
    viewer := weft.require_person();
    return query
      select r.id, r.ready_key, r.name
        from weft.roles r
        left join weft_meta.ready_roles rr on rr.role_key = r.ready_key
       where 'name' = any (weft.visible_fields(viewer, 'role', r.id, null, null))
       order by rr.position nulls last, r.name, r.id;
  end
  $$;

revoke all on function weft.roles_for() from public;

-- Actions a person may run. An action that allows people names the bundle it
-- needs: the resource is the kind of its target, the operation, and the fields
-- it writes or reads. A person may run it only when one single bundle of their
-- roles covers that operation, all those fields, and the target (D19).
alter table weft_meta.actions
  add column grant_resource text references weft_meta.resources (resource),
  add column grant_operation text,
  add column grant_fields text[],
  add constraint actions_grant check (
    (grant_resource is null and grant_operation is null and grant_fields is null)
    or (
      grant_resource = target_kind
      and grant_operation in ('read', 'create', 'update', 'delete')
      and pg_catalog.cardinality(grant_fields) > 0
    )
  );

-- An action whose effect changes the team (weft.team_effects, below): its
-- "succeeded" fact is written only with that change, in the same transaction,
-- and the change commits only with that fact.
alter table weft_meta.actions
  add column changes_team boolean not null default false;

-- A fact or an attempt now names a person too: actor_kind "user", and the
-- person's id, in lowercase, as actor_name.
alter table weft.audit_facts
  drop constraint audit_facts_actor,
  add constraint audit_facts_actor check (
    (actor_kind = 'system' and actor_name ~ '^[a-z][a-z0-9_]{0,62}$')
    or (
      actor_kind = 'user'
      and actor_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
  );

alter table weft.action_attempts
  drop constraint attempts_actor,
  add constraint attempts_actor check (
    (actor_kind = 'system' and actor_name ~ '^[a-z][a-z0-9_]{0,62}$')
    or (
      actor_kind = 'user'
      and actor_name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
  );

-- The registered action of a call whose actor and target fit it, without the
-- grants of a person: the company exists, the action is registered, it lists
-- the system component or allows people (and the person's id is well formed),
-- and the target is of its kind. The audit writer records a failed call on
-- this alone, so a call that was admitted can always end in a fact, even when
-- the person lost a role meanwhile. No role may call it.
create function weft.audit_registered(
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
    if p_actor_kind = 'system' then
      if not coalesce(p_actor_name = any (registered.allow_system), false) then
        raise exception 'the action does not allow this actor' using errcode = '42501';
      end if;
    elsif p_actor_kind = 'user' then
      if registered.grant_resource is null
         or p_actor_name is null
         or p_actor_name !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        raise exception 'the action does not allow this actor' using errcode = '42501';
      end if;
    else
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

revoke all on function weft.audit_registered(text, text, text, integer, text, uuid) from public;

-- The registered action of a call the registry of the database admits now: as
-- weft.audit_registered(), and, for a person, the person this transaction
-- proved (weft.prove_session()) and one single bundle of their roles that
-- covers the action's operation and fields on the target. Still refuses
-- (42501) anything else, deny by default: a person's call whose transaction
-- proved no one, or someone else, is refused.
create or replace function weft.audit_admitted(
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
    registered weft_meta.actions%rowtype;
    person pg_catalog.uuid;
    target_sites pg_catalog.uuid[];
    target_assignee pg_catalog.uuid;
  begin
    registered := weft.audit_registered(
      p_actor_kind, p_actor_name, p_action_id, p_action_version, p_target_kind, p_target_id
    );
    if p_actor_kind = 'user' then
      person := p_actor_name::pg_catalog.uuid;
      if weft.proven_person() is distinct from person then
        raise exception 'the action does not allow this actor' using errcode = '42501';
      end if;
      select s.sites, s.assignee into target_sites, target_assignee
        from weft.record_scope(p_target_kind, p_target_id) s;
      if not weft.grant_covers(
        person, registered.grant_resource, registered.grant_operation, registered.grant_fields,
        p_target_id, target_sites, target_assignee
      ) then
        raise exception 'no single bundle of the person''s roles covers the call'
          using errcode = '42501';
      end if;
    end if;
    return registered;
  end
  $$;

-- weft.team_effects holds one row for each call that changed the team: the
-- call, its actor, channel, action and target, as its attempt names them. While
-- the transaction runs it holds the set the change replaced (previous); the
-- audit writer moves that set into the body of the call's "succeeded" fact and
-- marks the row recorded (weft.write_action_fact()). A deferred trigger
-- refuses the commit unless the row is recorded and the call's attempt is
-- closed, in the same transaction: a change without its fact, or a fact
-- without its change, never commits, and the set replaced is kept only in the
-- body, which expires with it. The primary key refuses a second change under
-- the same call. No role holds a privilege on it.
create table weft.team_effects (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  actor_kind text not null,
  actor_name text not null,
  via text not null,
  action_id text not null,
  action_version integer not null,
  target_kind text not null,
  target_id uuid not null,
  previous text[],
  recorded boolean not null default false,
  constraint team_effects_company_id_id_key unique (company_id, id),
  constraint team_effects_previous_until_recorded check (not recorded or previous is null)
);

alter table weft.team_effects enable row level security;
alter table weft.team_effects force row level security;
create policy team_effects_tenant on weft.team_effects
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- The audit writer, as in 0004 (weft.record_action()), with two changes, now
-- the body of an internal function that no role may call.
--
-- People. The grants of a person are checked when the call is admitted
-- (weft.admit_person_action() and the attempt, weft.open_person_attempt()) and
-- again by the registry right before the effect, in the effect's own
-- transaction; the effect may change them (an owner who changes their own
-- roles), so the "succeeded" fact of a person's call is accepted only for the
-- call's own pending attempt, which an admitted call alone can open, in a
-- transaction that proved the same person. A "failed" fact of a person's call
-- needs weft.audit_registered() and the call's attempt, so no fact names a
-- person for a call that was never admitted; the reconciliation of an attempt
-- writes it without a session.
--
-- The team. The "succeeded" fact of an action that changes the team is written
-- only when this transaction made the change of that call
-- (weft.team_effects), for the same actor, channel, action and target, and
-- its body must be the set the change replaced, or none. Writing the fact
-- moves that set into the body: weft.team_effects keeps none of it.
create function weft.write_action_fact(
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
    change weft.team_effects%rowtype;
  begin
    if p_call_id is null or p_outcome is null or p_outcome not in ('succeeded', 'failed') then
      raise exception 'a fact needs the id of its call and an outcome, succeeded or failed'
        using errcode = '22023';
    end if;
    if p_outcome = 'succeeded' and p_actor_kind is distinct from 'user' then
      registered := weft.audit_admitted(
        p_actor_kind, p_actor_name, p_action_id, p_action_version, p_target_kind, p_target_id
      );
    else
      registered := weft.audit_registered(
        p_actor_kind, p_actor_name, p_action_id, p_action_version, p_target_kind, p_target_id
      );
      if p_outcome = 'succeeded'
         and weft.proven_person() is distinct from p_actor_name::pg_catalog.uuid then
        raise exception 'a person''s call is recorded only in a transaction that proved them'
          using errcode = '42501';
      end if;
      if p_actor_kind = 'user' and not exists (
        select from weft.action_attempts a
         where a.id = p_call_id
           and a.company_id = company
           and (a.state = 'pending' or p_outcome = 'failed')
           and a.actor_kind = p_actor_kind
           and a.actor_name = p_actor_name
           and a.via = p_via
           and a.action_id = p_action_id
           and a.action_version = p_action_version
           and a.target_kind = p_target_kind
           and a.target_id = p_target_id
      ) then
        raise exception 'a person''s call is recorded only with its admitted attempt'
          using errcode = '42501';
      end if;
    end if;
    if p_body is not null and (p_outcome <> 'succeeded' or registered.keep_days is null) then
      raise exception 'the action keeps no body for this call' using errcode = '42501';
    end if;
    if p_outcome = 'succeeded' and registered.changes_team then
      -- Not recorded yet, so made by this transaction: a change of a call that
      -- committed is recorded, or its transaction would not have committed.
      select e.* into change
        from weft.team_effects e
       where e.id = p_call_id
         and e.company_id = company
         and not e.recorded
         and e.actor_kind = p_actor_kind
         and e.actor_name = p_actor_name
         and e.via = p_via
         and e.action_id = p_action_id
         and e.action_version = p_action_version
         and e.target_kind = p_target_kind
         and e.target_id = p_target_id
         for update;
      if not found then
        raise exception 'the call made no change of the team in this transaction'
          using errcode = '42501';
      end if;
      if p_body is distinct from (
        case when change.previous is null then null
             else pg_catalog.jsonb_build_object('previous', pg_catalog.to_jsonb(change.previous)) end
      ) then
        raise exception 'the body of the fact is not the set the change replaced'
          using errcode = '42501';
      end if;
      update weft.team_effects e
         set recorded = true, previous = null
       where e.id = p_call_id;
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

revoke all on function weft.write_action_fact(uuid, text, text, text, text, text, integer, text, uuid, jsonb) from public;

-- The audit writer of 0004 for the system's calls. A person's call is recorded
-- only through the functions of the person below, which take the person from
-- the session the transaction proved and the details from the call's attempt.
create or replace function weft.record_action(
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
  begin
    if p_actor_kind is distinct from 'system' then
      raise exception 'a person''s call is recorded only through the functions of the person'
        using errcode = '42501';
    end if;
    return weft.write_action_fact(
      p_call_id, p_outcome, p_actor_kind, p_actor_name, p_via, p_action_id, p_action_version,
      p_target_kind, p_target_id, p_body
    );
  end
  $$;

-- As in 0006, writing through the internal writer, so that the worker, and the
-- functions of the person below, can end a person's call that was given up.
create or replace function weft.reconcile_attempt_row(p_call_id uuid, p_ignore_lease boolean) returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    attempt weft.action_attempts%rowtype;
    recorded pg_catalog.text;
  begin
    perform weft.require_company();
    select * into attempt from weft.action_attempts where id = p_call_id for update;
    if not found then
      raise exception 'no such attempt' using errcode = 'P0002';
    end if;
    if attempt.state = 'reconciled' then
      -- The same details record_action checks. A mismatch is a refusal, not a guess.
      select f.outcome into recorded
        from weft.audit_facts f
       where f.id = attempt.id
         and f.company_id = attempt.company_id
         and f.action_id = attempt.action_id
         and f.action_version = attempt.action_version
         and f.actor_kind = attempt.actor_kind
         and f.actor_name = attempt.actor_name
         and f.target_kind = attempt.target_kind
         and f.target_id = attempt.target_id
         and f.via = attempt.via;
      if not found then
        raise exception 'the call is already recorded with other details' using errcode = '42501';
      end if;
      return recorded;
    end if;
    if not p_ignore_lease and attempt.lease_expires_at > pg_catalog.clock_timestamp() then
      return null;
    end if;
    recorded := weft.write_action_fact(
      attempt.id, 'failed', attempt.actor_kind, attempt.actor_name, attempt.via,
      attempt.action_id, attempt.action_version, attempt.target_kind, attempt.target_id,
      null
    );
    perform weft.close_action_attempt(p_call_id);
    return recorded;
  end
  $$;

-- The functions of the person: the only way weft_business reaches the action
-- log. Each takes the person from the session the transaction proved
-- (weft.require_person()), never from a parameter, and works only on an
-- attempt of that person; none admits, opens or records a call of the
-- system. The lease of a person's attempt is recovered by the worker
-- (weft.reconcile_expired_attempts()), or by the process that holds it
-- (weft.fail_person_call()).

-- Whether the registry of the database admits the proven person's call now:
-- returns nothing, or refuses (42501).
create function weft.admit_person_action(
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
      'user', weft.require_person()::pg_catalog.text, p_action_id, p_action_version,
      p_target_kind, p_target_id
    );
  end
  $$;

revoke all on function weft.admit_person_action(text, integer, text, uuid) from public;

-- Opens the pending attempt of the proven person's call, as
-- weft.open_action_attempt() does for the system, with the lease held by
-- p_owner.
create function weft.open_person_attempt(
  p_call_id uuid,
  p_via text,
  p_action_id text,
  p_action_version integer,
  p_target_kind text,
  p_target_id uuid,
  p_owner text,
  p_lease_seconds integer
) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    perform weft.open_action_attempt(
      p_call_id, 'user', weft.require_person()::pg_catalog.text, p_via, p_action_id,
      p_action_version, p_target_kind, p_target_id, p_owner, p_lease_seconds
    );
  end
  $$;

revoke all on function weft.open_person_attempt(uuid, text, text, integer, text, uuid, text, integer) from public;

-- Extends the lease of an attempt of the proven person; false when it was
-- already reconciled. Refuses (42501) an attempt of anyone else.
create function weft.touch_person_attempt(p_call_id uuid, p_lease_seconds integer) returns boolean
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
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
    return weft.touch_action_attempt(p_call_id, p_lease_seconds);
  end
  $$;

revoke all on function weft.touch_person_attempt(uuid, integer) from public;

-- Ends the proven person's call that succeeded: writes its "succeeded" fact,
-- with p_body, and closes its attempt, in one step, while the person's session
-- is still open. The details of the fact are the attempt's. Returns the
-- outcome the log holds. Refuses (42501) an attempt of anyone else, or one
-- that is not pending.
create function weft.finish_person_call(p_call_id uuid, p_body jsonb) returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    person pg_catalog.text := weft.require_open_session()::pg_catalog.text;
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
    recorded := weft.write_action_fact(
      attempt.id, 'succeeded', attempt.actor_kind, attempt.actor_name, attempt.via,
      attempt.action_id, attempt.action_version, attempt.target_kind, attempt.target_id,
      p_body
    );
    perform weft.close_action_attempt(p_call_id);
    return recorded;
  end
  $$;

revoke all on function weft.finish_person_call(uuid, jsonb) from public;

-- Ends a person's call that failed, for the process that holds its lease
-- (p_owner, as given to weft.open_person_attempt()): writes its "failed" fact
-- and closes the attempt, or returns the outcome already recorded. Needs no
-- session: the session may be what ended the call. Refuses (42501) a pending
-- attempt whose lease another process holds, and (P0002) a call that is not a
-- person's.
create function weft.fail_person_call(p_call_id uuid, p_owner text) returns text
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    attempt weft.action_attempts%rowtype;
  begin
    perform weft.require_owner(p_owner);
    select a.* into attempt
      from weft.action_attempts a
     where a.id = p_call_id
       and a.company_id = weft.require_company()
       and a.actor_kind = 'user'
       for update;
    if not found then
      raise exception 'no such attempt' using errcode = 'P0002';
    end if;
    if attempt.state = 'pending' and attempt.lease_owner is distinct from p_owner then
      raise exception 'another process holds the lease of this call' using errcode = '42501';
    end if;
    return weft.reconcile_attempt_row(p_call_id, true);
  end
  $$;

revoke all on function weft.fail_person_call(uuid, text) from public;

-- The actions of this slice: people act in their own name, each action needing
-- one bundle. Changing roles or sites keeps the set it replaced, as long as the
-- fact, so the change can be put back (S19).
insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.site.created', 1, 'site', '{}', null, 'site', 'create', '{name}', true),
  ('core.person.created', 1, 'user', '{}', null, 'user', 'create', '{name,email}', true),
  ('core.person.roles_set', 1, 'user', '{}', 365, 'user', 'update', '{roles}', true),
  ('core.person.sites_set', 1, 'user', '{}', 365, 'user', 'update', '{sites}', true);

-- Creating the first owner gives them the owner role (below).
update weft_meta.actions
   set changes_team = true
 where action_id = 'core.owner.created' and action_version = 1;

-- The changes of the team: a new site or person, and who has which role and
-- which site. Each runs only inside the admitted call of its action, for the
-- person the transaction proved, and commits only with that call's fact.
--
-- Every change of the team takes one lock per company first, then checks the
-- call again under it (weft.team_effect()): the roles and sites that admit the
-- call cannot change between the check and the write, two changes never
-- overlap, and the set a change replaces is read under the same lock. A call
-- whose person lost the bundle while it waited is refused, and ends failed.
--
-- The row as it is at the commit, not as it was inserted. The attempt was
-- locked by this transaction when the change was made (weft.team_effect()), so
-- a closed attempt was closed here. Raising early, when a caller makes the
-- check immediate before the fact, only aborts the transaction.
create function weft.team_effects_recorded() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    perform pg_catalog.set_config('weft.company_id', new.company_id::pg_catalog.text, true);
    if not exists (
      select from weft.team_effects e
       where e.id = new.id and e.company_id = new.company_id and e.recorded
    ) or not exists (
      select from weft.action_attempts a
       where a.id = new.id and a.company_id = new.company_id and a.state = 'reconciled'
    ) then
      raise exception 'a change of the team commits only with the fact of its call'
        using errcode = '42501';
    end if;
    return null;
  end
  $$;

revoke all on function weft.team_effects_recorded() from public;

create constraint trigger team_effects_recorded
  after insert on weft.team_effects
  deferrable initially deferred
  for each row execute function weft.team_effects_recorded();

-- Takes the lock of the team of the company.
create function weft.lock_team(p_company uuid) returns void
  language sql
  volatile
  security definer
  set search_path = ''
  as $$
    select pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('weft.team:' || p_company::pg_catalog.text, 0))
  $$;

revoke all on function weft.lock_team(uuid) from public;

-- Writes the row of weft.team_effects for the pending attempt `attempt`, which
-- the caller locked, once no fact names the call yet.
create function weft.team_effect_begin(attempt weft.action_attempts) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  begin
    if exists (select from weft.audit_facts f where f.id = attempt.id) then
      raise exception 'the call is recorded already' using errcode = '42501';
    end if;
    insert into weft.team_effects
      (company_id, id, actor_kind, actor_name, via, action_id, action_version, target_kind,
       target_id)
    values
      (attempt.company_id, attempt.id, attempt.actor_kind, attempt.actor_name, attempt.via,
       attempt.action_id, attempt.action_version, attempt.target_kind, attempt.target_id);
  end
  $$;

revoke all on function weft.team_effect_begin(weft.action_attempts) from public;

-- Under the lock of the team: the proven person's session still open now
-- (weft.require_open_session()), the pending attempt of call p_call, of action
-- p_action on target p_target, opened for that person, with its lease, and the
-- registry of the database admitting it again now. Locks the attempt until the
-- transaction ends and writes the call's row of weft.team_effects. Refuses
-- (42501) anything else.
create function weft.team_effect(p_call uuid, p_action text, p_target_kind text, p_target uuid)
  returns uuid
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.text;
    attempt weft.action_attempts%rowtype;
  begin
    perform weft.lock_team(company);
    person := weft.require_open_session()::pg_catalog.text;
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
    perform weft.audit_admitted(
      attempt.actor_kind, attempt.actor_name, attempt.action_id, attempt.action_version,
      attempt.target_kind, attempt.target_id
    );
    perform weft.team_effect_begin(attempt);
    return company;
  end
  $$;

revoke all on function weft.team_effect(uuid, text, text, uuid) from public;

-- A sorted, duplicate-free set of ids, or a refusal for a missing set or id.
create function weft.id_set(p_ids uuid[]) returns uuid[]
  language plpgsql
  immutable
  security definer
  set search_path = ''
  as $$
  begin
    if p_ids is null or pg_catalog.array_position(p_ids, null) is not null then
      raise exception 'a set of ids holds no empty id' using errcode = '22023';
    end if;
    return array(select distinct i from pg_catalog.unnest(p_ids) as i order by i);
  end
  $$;

revoke all on function weft.id_set(uuid[]) from public;

create function weft.team_create_site(p_call uuid, p_site uuid, p_name text) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.site.created', 'site', p_site);
  begin
    insert into weft.sites (company_id, id, name) values (company, p_site, p_name);
  end
  $$;

revoke all on function weft.team_create_site(uuid, uuid, text) from public;

-- An address already in use fails with users_email_key (23505), and so only
-- inside the admitted call: who may not create people learns nothing of it.
create function weft.team_create_person(
  p_call uuid,
  p_person uuid,
  p_name text,
  p_email text,
  p_password_hash text
) returns void
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.person.created', 'user', p_person);
  begin
    -- The check of the second factor on a new person (0007) is deferred to the
    -- commit, where it would run as the caller, which may not read the sign-in
    -- tables: it runs here, as the owner, when the person is written.
    set constraints weft_auth.users_two_factor_needs_secret immediate;
    insert into weft_auth.users (id, name, email, email_verified, created_at, updated_at)
    values (p_person, p_name, p_email, false, pg_catalog.now(), pg_catalog.now());
    set constraints weft_auth.users_two_factor_needs_secret deferred;
    insert into weft_auth.accounts (user_id, account_id, provider_id, password, created_at, updated_at)
    values (p_person, p_person::pg_catalog.text, 'credential', p_password_hash,
            pg_catalog.now(), pg_catalog.now());
  end
  $$;

revoke all on function weft.team_create_person(uuid, uuid, text, text, text) from public;

-- Sets the roles of p_person to exactly p_roles; returns the set it replaced.
-- The company keeps at least one owner: checked under the lock of the team, so
-- two owners who take the role from each other at once cannot both succeed.
create function weft.team_set_roles(p_call uuid, p_person uuid, p_roles uuid[]) returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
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
    delete from weft.user_roles ur where ur.user_id = p_person and not (ur.role_id = any (wanted));
    insert into weft.user_roles (company_id, user_id, role_id)
    select company, p_person, r from pg_catalog.unnest(wanted) as r
    on conflict (company_id, user_id, role_id) do nothing;
    if not exists (
      select from weft.user_roles ur
        join weft.roles r on r.company_id = ur.company_id and r.id = ur.role_id
       where r.ready_key = 'owner'
    ) then
      raise exception 'the company would be left without an owner' using errcode = '23514';
    end if;
    update weft.team_effects e set previous = replaced where e.id = p_call;
    return replaced;
  end
  $$;

revoke all on function weft.team_set_roles(uuid, uuid, uuid[]) from public;

-- Sets the sites of p_person to exactly p_sites; returns the set it replaced.
create function weft.team_set_sites(p_call uuid, p_person uuid, p_sites uuid[]) returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.person.sites_set', 'user', p_person);
    wanted pg_catalog.uuid[] := weft.id_set(p_sites);
    replaced pg_catalog.text[];
  begin
    if not exists (select from weft_auth.users u where u.id = p_person) then
      raise exception 'the person does not exist' using errcode = 'P0002';
    end if;
    select coalesce(pg_catalog.array_agg(us.site_id::pg_catalog.text order by us.site_id), '{}')
      into replaced
      from weft.user_sites us where us.user_id = p_person;
    if (select pg_catalog.count(*) from weft.sites s where s.id = any (wanted))
       <> pg_catalog.cardinality(wanted) then
      raise exception 'a site does not exist' using errcode = 'P0002';
    end if;
    delete from weft.user_sites us where us.user_id = p_person and not (us.site_id = any (wanted));
    insert into weft.user_sites (company_id, user_id, site_id)
    select company, p_person, s from pg_catalog.unnest(wanted) as s
    on conflict (company_id, user_id, site_id) do nothing;
    update weft.team_effects e set previous = replaced where e.id = p_call;
    return replaced;
  end
  $$;

revoke all on function weft.team_set_sites(uuid, uuid, uuid[]) from public;

-- The first owner holds the ready role "owner". The install code is spent only
-- once per company (install_codes_one_use), by the installer's admitted call
-- core.owner.created for that person: this trigger finds that call's pending
-- attempt, gives the role under the lock of the team, and the commit needs the
-- call's fact, as for every change of the team. Spending the code any other
-- way is refused.
create function weft.install_codes_first_owner() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  declare
    attempt weft.action_attempts%rowtype;
    owner_role pg_catalog.uuid;
  begin
    perform weft.lock_team(new.company_id);
    select a.* into attempt
      from weft.action_attempts a
     where a.company_id = new.company_id
       and a.state = 'pending'
       and a.lease_expires_at > pg_catalog.clock_timestamp()
       and a.actor_kind = 'system'
       and a.actor_name = 'installer'
       and a.action_id = 'core.owner.created'
       and a.target_kind = 'user'
       and a.target_id = new.owner_user_id
       and not exists (select from weft.audit_facts f where f.id = a.id)
     order by a.id
     limit 1
       for update;
    if not found then
      raise exception 'the first owner is made only by the installer''s call' using errcode = '42501';
    end if;
    select r.id into owner_role
      from weft.roles r
     where r.company_id = new.company_id and r.ready_key = 'owner';
    if not found then
      raise exception 'the company has no owner role' using errcode = 'P0002';
    end if;
    insert into weft.user_roles (company_id, user_id, role_id)
    values (new.company_id, new.owner_user_id, owner_role);
    perform weft.team_effect_begin(attempt);
    return null;
  end
  $$;

revoke all on function weft.install_codes_first_owner() from public;

create trigger install_codes_first_owner
  after update of used_at on weft.install_codes
  for each row
  when (old.used_at is null and new.used_at is not null)
  execute function weft.install_codes_first_owner();

-- weft_business: what the app reads and changes for a person. It holds no
-- privilege on any table; it proves the person's session, reads through the
-- functions that answer for that person, changes the team only through its
-- admitted actions, and reaches the action log only through the functions of
-- the person: none of the functions of 0004 and 0006, which act for the system.
grant usage on schema weft to weft_business;
grant execute on function weft.prove_session(text) to weft_business;
grant execute on function weft.my_bundles() to weft_business;
grant execute on function weft.team_members() to weft_business;
grant execute on function weft.sites_for() to weft_business;
grant execute on function weft.roles_for() to weft_business;
grant execute on function weft.team_create_site(uuid, uuid, text) to weft_business;
grant execute on function weft.team_create_person(uuid, uuid, text, text, text) to weft_business;
grant execute on function weft.team_set_roles(uuid, uuid, uuid[]) to weft_business;
grant execute on function weft.team_set_sites(uuid, uuid, uuid[]) to weft_business;
grant execute on function weft.admit_person_action(text, integer, text, uuid) to weft_business;
grant execute on function weft.open_person_attempt(uuid, text, text, integer, text, uuid, text, integer) to weft_business;
grant execute on function weft.touch_person_attempt(uuid, integer) to weft_business;
grant execute on function weft.finish_person_call(uuid, jsonb) to weft_business;
grant execute on function weft.fail_person_call(uuid, text) to weft_business;

-- Sites are now changed only by core.site.created@1, through
-- weft.team_create_site(), and read only through weft.sites_for() and the
-- other functions that mask them: the direct privileges of 0003 go.
revoke select, insert on weft.sites from weft_runtime;
revoke update (name) on weft.sites from weft_runtime;
revoke select on weft.sites from weft_jobs;
