-- SPDX-License-Identifier: AGPL-3.0-only
-- Activities, assigned tasks and the personal agenda (S18).

-- A site can override its company's clock. Existing sites inherit the company
-- default. Bookings keep the resolved instant and the local time entered.
alter table weft.companies add column time_zone text not null default 'Europe/Rome';
alter table weft.sites add column time_zone text;

-- The setup role can still insert a company with its default. Zone validation
-- runs as the schema owner, so setup needs no new function privilege.
create function weft.validate_time_zone() returns trigger
  language plpgsql security definer set search_path = ''
  as $$
  begin
    if new.time_zone is not null and (
      (new.time_zone <> 'UTC' and new.time_zone collate pg_catalog."C" !~ '^[A-Za-z_]+(/[A-Za-z0-9_+-]+)+$')
      or not exists (select from pg_catalog.pg_timezone_names z where z.name = new.time_zone)
    ) then
      raise exception 'unknown IANA time zone' using errcode = '23514';
    end if;
    return new;
  end
  $$;
revoke all on function weft.validate_time_zone() from public;
create trigger company_time_zone before insert or update of time_zone on weft.companies
  for each row execute function weft.validate_time_zone();
create trigger site_time_zone before insert or update of time_zone on weft.sites
  for each row execute function weft.validate_time_zone();

-- Round-trip each applicable offset. A gap has zero matches, a repeat has
-- two. Keep the earlier instant, including a non-hour DST shift.
create function weft.activity_instant(p_local timestamp, p_zone text) returns timestamptz
  language sql stable set search_path = ''
  as $$
    with guess as (select p_local at time zone p_zone as instant),
    offsets as (
      select (sample at time zone p_zone) - (sample at time zone 'UTC') as delta
        from guess
       cross join lateral (values
         (instant - interval '36 hours'), (instant), (instant + interval '36 hours')
       ) v(sample)
    ),
    choices as (select (p_local - delta) at time zone 'UTC' as instant from offsets)
    select min(instant) from choices where instant at time zone p_zone = p_local
  $$;
revoke all on function weft.activity_instant(timestamp, text) from public;

insert into weft_meta.resource_fields (resource, field) values ('contact', 'activities');

update weft_meta.ready_role_grants set fields = fields || '{activities}'::text[]
 where resource = 'contact'
   and ((operation = 'read' and role_key <> 'warehouse')
     or (operation = 'update' and role_key in ('owner', 'site_manager', 'sales')));

do $$
declare
  saved_company pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    update weft.role_grants g set fields = g.fields || '{activities}'::text[]
      from weft.roles r
     where r.company_id = company and r.id = g.role_id
       and g.resource = 'contact'
       and ((g.operation = 'read' and r.ready_key <> 'warehouse')
         or (g.operation = 'update' and r.ready_key in ('owner', 'site_manager', 'sales')));
  end loop;
  alter table weft.companies force row level security;
  perform pg_catalog.set_config('weft.company_id', coalesce(saved_company, ''), true);
end
$$;

-- The detail mask and S16 merge grant describe the original contact fields.
-- Activities have their own projection and never expose an absorbed origin
-- unless the reader still has the activity grant on it.


create or replace function weft.contact_hidden(p_visible text[]) returns text[]
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select coalesce(pg_catalog.array_agg(rf.field order by rf.field), '{}')
      from weft_meta.resource_fields rf
     where rf.resource = 'contact' and not rf.write_only and rf.field <> 'activities' and not (rf.field = any (p_visible))
  $$;

create or replace function weft.contact_all_fields() returns text[]
  language sql
  stable
  security definer
  set search_path = ''
  as $$
    select coalesce(pg_catalog.array_agg(rf.field order by rf.field), '{}')
      from weft_meta.resource_fields rf
     where rf.resource = 'contact' and not rf.write_only and rf.field <> 'activities'
  $$;


-- A call and a meeting belong to the creator's agenda. A task may belong to
-- another person. Neither relationship grants access to the contact.
create table weft.activities (
  company_id uuid not null references weft.companies (id),
  id uuid primary key,
  contact_id uuid not null,
  origin_id uuid not null,
  kind text not null check (kind in ('call', 'meeting', 'task')),
  title text not null,
  assignee uuid not null references weft_auth.users (id),
  created_by uuid not null references weft_auth.users (id),
  scheduled_at timestamptz not null,
  scheduled_local timestamp not null
    check (scheduled_local >= timestamp '1900-01-01' and scheduled_local < timestamp '9999-01-01'
      and date_trunc('minute', scheduled_local) = scheduled_local),
  time_zone text not null,
  revision uuid,
  completed boolean not null default false,
  check (kind = 'task' or (revision is null and not completed)),
  unique (company_id, id),
  foreign key (company_id, contact_id) references weft.contacts (company_id, id),
  foreign key (company_id, origin_id) references weft.contacts (company_id, id),
  check (kind = 'task' or assignee = created_by),
  check (title = btrim(title) and title !~ U&'[\0001-\001F\007F-\009F]'
    and length(title) + length(regexp_replace(title, U&'[^\+010000-\+10FFFF]', '', 'g'))
      between 1 and 200)
);
create index activities_contact on weft.activities (company_id, contact_id, scheduled_local desc, id desc);
create index activities_agenda on weft.activities
  (company_id, assignee, (scheduled_local::date), scheduled_at, id);
create index users_activity_name_prefix on weft_auth.users
  ((lower(name) collate pg_catalog."C"), id) where deactivated_at is null;

alter table weft.activities enable row level security;
alter table weft.activities force row level security;
create policy activities_tenant on weft.activities
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource,
   grant_operation, grant_fields, changes_team)
values ('core.contact.activity_added', 1, 'contact', '{}', null, 'contact',
        'update', '{activities}', true);

create function weft.activity_title(p_title text) returns text
  language sql immutable set search_path = ''
  as $$
    select btrim(regexp_replace(p_title, U&'[\0001-\001F\007F-\009F]', '', 'g'))
  $$;
revoke all on function weft.activity_title(text) from public;

create function weft.activity_wall_time(p_local text) returns timestamp
  language plpgsql stable set search_path = ''
  as $$
  declare
    local_time pg_catalog.timestamp;
  begin
    if p_local is null or p_local collate pg_catalog."C" !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}$' then
      raise exception 'invalid local time' using errcode = '22007';
    end if;
    local_time := p_local::pg_catalog.timestamp;
    if to_char(local_time, 'YYYY-MM-DD"T"HH24:MI') <> p_local
       or local_time < timestamp '1900-01-01' or local_time >= timestamp '9999-01-01' then
      raise exception 'invalid local time' using errcode = '22007';
    end if;
    return local_time;
  end
  $$;
revoke all on function weft.activity_wall_time(text) from public;

create function weft.activity_assignee_allowed(p_person uuid, p_assignee uuid) returns boolean
  language sql stable set search_path = ''
  as $$
    select exists (select from weft_auth.users u where u.id = p_assignee and u.deactivated_at is null)
       and (p_assignee = p_person or weft.person_name_for(p_person, p_assignee) is not null)
  $$;
revoke all on function weft.activity_assignee_allowed(uuid, uuid) from public;

-- The assignee must be the actor or a person the actor may name. The lock
-- taken by team_effect stabilizes deactivation, grants, and contact merges.
create function weft.contact_add_activity(
  p_call uuid, p_contact uuid, p_kind text, p_title text, p_local text, p_assignee uuid
) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.activity_added', 'contact', p_contact);
    person pg_catalog.uuid := weft.require_full_person();
    zone pg_catalog.text;
    local_time pg_catalog.timestamp;
    instant pg_catalog.timestamptz;
    assignee pg_catalog.uuid := coalesce(p_assignee, person);
  begin
    if (p_kind = 'task') is distinct from (p_assignee is not null)
       or not weft.activity_assignee_allowed(person, assignee) then
      raise exception 'activity target denied' using errcode = '42501';
    end if;
    select coalesce(s.time_zone, co.time_zone) into strict zone
      from weft.contacts c
      join weft.sites s on s.company_id = c.company_id and s.id = c.site_id
      join weft.companies co on co.id = c.company_id
     where c.company_id = company and c.id = p_contact;
    local_time := weft.activity_wall_time(p_local);
    instant := weft.activity_instant(local_time, zone);
    if instant is null then
      raise exception 'local time does not exist' using errcode = '22008';
    end if;
    insert into weft.activities
      (company_id, id, contact_id, origin_id, kind, title, assignee, created_by,
       scheduled_at, scheduled_local, time_zone)
    values (company, p_call, p_contact, p_contact, p_kind,
            weft.activity_title(p_title), assignee, person, instant, local_time, zone);
  end
  $$;
revoke all on function weft.contact_add_activity(uuid, uuid, text, text, text, uuid) from public;
grant execute on function weft.contact_add_activity(uuid, uuid, text, text, text, uuid) to weft_business;

-- The private inverse stores the full previous row. The audit body keeps
-- only the undo reference and operation, without task or assignee content.
create table weft.task_changes (
  company_id uuid not null,
  id uuid primary key,
  seq bigint generated always as identity,
  task_id uuid not null,
  contact_id uuid not null,
  origin_id uuid not null,
  before_row jsonb,
  expires_at timestamptz not null,
  unique (company_id, id),
  foreign key (company_id, id) references weft.audit_facts (company_id, id)
    on delete cascade deferrable initially deferred,
  foreign key (company_id, contact_id) references weft.contacts (company_id, id),
  foreign key (company_id, origin_id) references weft.contacts (company_id, id)
);
create index task_changes_latest on weft.task_changes (company_id, task_id, seq desc);
create index task_changes_snapshot_expiry on weft.task_changes (company_id, expires_at, id)
  where before_row is not null;
alter table weft.task_changes enable row level security;
alter table weft.task_changes force row level security;
create policy task_changes_tenant on weft.task_changes
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- Only the private snapshot expires. Keep the revision marker so that an
-- expired newer deletion can never make an older change current again.
create function weft.sweep_task_snapshots() returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    cleared pg_catalog.int4;
  begin
    with expired as (
      select h.id from weft.task_changes h
       where h.company_id = company and h.expires_at <= pg_catalog.statement_timestamp()
         and h.before_row is not null
       order by h.expires_at, h.id limit 100
       for update skip locked
    )
    update weft.task_changes h set before_row = null
      from expired e where h.id = e.id;
    get diagnostics cleared = row_count;
    return cleared;
  end
  $$;
revoke all on function weft.sweep_task_snapshots() from public;
grant execute on function weft.sweep_task_snapshots() to weft_jobs;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource,
   grant_operation, grant_fields, changes_team)
values ('core.contact.task_changed', 1, 'contact', '{}', 365, 'contact',
        'update', '{activities}', true);

-- A moved task also requires permission to change activities at its origin.
create function weft.task_origin_writable(p_person uuid, p_company uuid, p_contact uuid, p_origin uuid)
  returns boolean language sql stable set search_path = ''
  as $$
    select p_contact = p_origin or exists (
      select from weft.contacts c where c.company_id = p_company and c.id = p_origin
       and 'activities' = any (weft.visible_fields(p_person, 'contact', c.id, array[c.site_id], c.assignee))
       and weft.grant_covers(p_person, 'contact', 'update', '{activities}', c.id, array[c.site_id], c.assignee)
    )
  $$;
revoke all on function weft.task_origin_writable(uuid, uuid, uuid, uuid) from public;

create function weft.contact_change_task(
  p_call uuid, p_contact uuid, p_operation text, p_task uuid, p_revision uuid,
  p_title text, p_local text, p_assignee uuid
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  set timezone to 'UTC'
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.task_changed', 'contact', p_contact);
    person pg_catalog.uuid := weft.require_full_person();
    change weft.task_changes%rowtype;
    prior weft.activities%rowtype;
    replacement weft.activities%rowtype;
    task pg_catalog.uuid := p_task;
    origin pg_catalog.uuid;
    active_revision pg_catalog.uuid;
    cutoff pg_catalog.timestamptz;
    inverse pg_catalog.text[] := array[p_call::pg_catalog.text, p_operation];
  begin
    if p_revision is null or p_operation is null
       or p_operation not in ('complete', 'edit', 'reassign', 'delete', 'undo')
       or (p_operation = 'undo') <> (p_task is null)
       or (p_operation = 'edit') <> (p_title is not null and p_local is not null)
       or (p_operation <> 'edit' and (p_title is not null or p_local is not null))
       or (p_operation = 'reassign') <> (p_assignee is not null) then
      raise exception 'activity target denied' using errcode = '42501';
    end if;

    if p_operation = 'undo' then
      cutoff := pg_catalog.clock_timestamp();
      select h.* into change from weft.task_changes h
       where h.company_id = company and h.id = p_revision and h.contact_id = p_contact
         and h.before_row is not null and h.expires_at > cutoff
         and exists (select from weft.audit_content ac
           where ac.company_id = company and ac.fact_id = h.id and ac.expires_at > cutoff);
      task := change.task_id;
    end if;
    -- The team lock serializes task changes and contact merges. Read the
    -- target without a row lock until both contact checks have passed.
    select a.* into prior from weft.activities a
     where a.company_id = company and a.id = task and a.contact_id = p_contact and a.kind = 'task';
    origin := coalesce(prior.origin_id, change.origin_id);
    if origin is null or not weft.task_origin_writable(person, company, p_contact, origin) then
      raise exception 'activity target denied' using errcode = '42501';
    end if;
    active_revision := coalesce(prior.revision, prior.id);
    if p_operation = 'undo' and prior.id is null then
      -- A deleted row is absent. Only its last change can restore it, and
      -- only while that same task id is absent everywhere in the company.
      if not exists (select from weft.activities a where a.company_id = company and a.id = task) then
        select h.id into active_revision from weft.task_changes h
         where h.company_id = company and h.task_id = task order by h.seq desc limit 1;
      end if;
    end if;
    if active_revision is distinct from p_revision then
      raise exception 'activity target denied' using errcode = '42501';
    end if;

    replacement := prior;
    case p_operation
      when 'undo' then
        replacement := jsonb_populate_record(null::weft.activities, nullif(change.before_row, 'null'::jsonb));
      when 'complete' then
        replacement.completed := true;
      when 'edit' then
        replacement.title := weft.activity_title(p_title);
        replacement.scheduled_local := weft.activity_wall_time(p_local);
        replacement.scheduled_at := weft.activity_instant(replacement.scheduled_local, prior.time_zone);
        if replacement.scheduled_at is null then
          raise exception 'local time does not exist' using errcode = '22008';
        end if;
      when 'reassign' then
        replacement.assignee := p_assignee;
      when 'delete' then
        replacement := null;
    end case;
    if (p_operation = 'reassign' or replacement.assignee is distinct from prior.assignee)
       and replacement.id is not null
       and not weft.activity_assignee_allowed(person, replacement.assignee) then
      raise exception 'activity target denied' using errcode = '42501';
    end if;

    -- Use the same transaction time and registered retention as the audit
    -- body written at the end of this call. JSON null means the task was
    -- absent. SQL NULL means cleanup scrubbed the snapshot.
    insert into weft.task_changes (company_id, id, task_id, contact_id, origin_id, before_row, expires_at)
    select company, p_call, task, p_contact, origin,
           case when prior.id is not null then to_jsonb(prior) else 'null'::jsonb end,
           ((pg_catalog.now() at time zone 'UTC') + pg_catalog.make_interval(days => a.keep_days))
             at time zone 'UTC'
      from weft.team_effects e join weft_meta.actions a
        on a.action_id = e.action_id and a.action_version = e.action_version
     where e.company_id = company and e.id = p_call;
    if replacement.id is null then
      delete from weft.activities a where a.company_id = company and a.id = task;
    elsif prior.id is null then
      replacement.revision := p_call;
      insert into weft.activities select (replacement).*;
    else
      update weft.activities a set
        title = replacement.title, assignee = replacement.assignee, completed = replacement.completed,
        scheduled_local = replacement.scheduled_local, scheduled_at = replacement.scheduled_at, revision = p_call
       where a.company_id = company and a.id = task;
    end if;
    update weft.team_effects e set previous = inverse where e.id = p_call;
    return inverse;
  end
  $$;
revoke all on function weft.contact_change_task(uuid, uuid, text, uuid, uuid, text, text, uuid) from public;
grant execute on function weft.contact_change_task(uuid, uuid, text, uuid, uuid, text, text, uuid) to weft_business;

-- A moved activity keeps its source grant as a second gate. The source can
-- be merged but its assignee, site and explicit shares are still evaluable.
create function weft.activity_origin_visible(p_person uuid, p_activity weft.activities) returns boolean
  language sql stable set search_path = ''
  as $$
    select p_activity.contact_id = p_activity.origin_id
       or exists (
         select from weft.contacts c
          where c.company_id = p_activity.company_id and c.id = p_activity.origin_id
            and 'activities' = any (weft.visible_fields(p_person, 'contact', c.id, array[c.site_id], c.assignee))
       )
  $$;
revoke all on function weft.activity_origin_visible(uuid, weft.activities) from public;

-- Both entry points project the same values. No reader gets the origin id.
create function weft.activity_projection(
  p_activity weft.activities, p_person uuid, p_contact_name text
) returns jsonb
  language sql stable set search_path = ''
  as $$
    select jsonb_build_object(
      'id', p_activity.id, 'contactId', p_activity.contact_id, 'contactName', p_contact_name,
      'kind', p_activity.kind, 'title', p_activity.title,
      'assigneeName', weft.person_name_for(p_person, p_activity.assignee),
      'localTime', to_char(p_activity.scheduled_local, 'YYYY-MM-DD"T"HH24:MI'),
      'startsAt', to_char(p_activity.scheduled_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'), 'timeZone', p_activity.time_zone
    ) || case when p_activity.kind = 'task' then jsonb_build_object(
      'revision', coalesce(p_activity.revision, p_activity.id), 'completed', p_activity.completed
    ) else '{}'::jsonb end
  $$;
revoke all on function weft.activity_projection(weft.activities, uuid, text) from public;

-- The picker uses the same membership test as every other grant check. It
-- computes the caller's bundles and sites once, and only evaluates the exact
-- guards on eligible candidates in the indexed name range.
create function weft.scope_membership(
  p_scopes text[], p_at_site boolean, p_assigned boolean,
  p_shared boolean, p_own_within_sites boolean
) returns boolean
  language sql immutable set search_path = ''
  as $$
    select 'all' = any (p_scopes)
       or ('site' = any (p_scopes) and p_at_site)
       or ('own' = any (p_scopes) and (p_shared
         or (p_assigned and (not p_own_within_sites or p_at_site))))
  $$;
revoke all on function weft.scope_membership(text[], boolean, boolean, boolean, boolean) from public;

create or replace function weft.scope_matches(
  p_person uuid, p_scope text, p_resource text, p_record uuid, p_sites uuid[], p_assignee uuid
) returns boolean
  language sql stable security definer set search_path = ''
  as $$
    select weft.scope_membership(
      array[p_scope],
      case when p_scope in ('site', 'own')
        then coalesce(p_sites operator(pg_catalog.&&) weft.person_sites(p_person), false)
        else false end,
      coalesce(p_assignee = p_person, false),
      case when p_scope = 'own' then exists (
        select from weft.record_shares s
         where s.resource = p_resource and s.record_id = p_record and s.user_id = p_person
      ) else false end,
      case when p_scope = 'own' then coalesce((
        select r.own_within_sites from weft_meta.resources r where r.resource = p_resource
      ), false) else false end
    ) is true
  $$;

create index record_shares_person_resource on weft.record_shares (company_id, user_id, resource, record_id);

-- Scope facts are computed once for the reader. These filters are only a
-- precondition. The final predicates still call the ordinary visibility gate.
create function weft.activity_read_scopes(p_person uuid) returns text[]
  language sql stable set search_path = ''
  as $$
    select coalesce(array_agg(distinct b.scope), '{}')
      from weft.person_bundles(p_person) b
     where b.resource = 'contact' and b.operation = 'read' and 'activities' = any (b.fields)
  $$;
revoke all on function weft.activity_read_scopes(uuid) from public;

create function weft.activity_scope_allows(
  p_person uuid, p_scopes text[], p_sites uuid[], p_within_sites boolean, p_contact weft.contacts
) returns boolean
  language sql stable set search_path = ''
  as $$
    select p_contact.id is not null and weft.scope_membership(
      p_scopes, p_contact.site_id = any (p_sites), p_contact.assignee = p_person,
      case when 'own' = any (p_scopes) then exists (
        select from weft.record_shares r
         where r.company_id = p_contact.company_id and r.resource = 'contact'
           and r.record_id = p_contact.id and r.user_id = p_person
      ) else false end,
      p_within_sites
    )
  $$;
revoke all on function weft.activity_scope_allows(uuid, text[], uuid[], boolean, weft.contacts) from public;

create function weft.contact_activities_for(p_contact uuid, p_after uuid, p_people_prefix text)
  returns jsonb
  language plpgsql stable security definer set search_path = ''
  set plan_cache_mode = force_custom_plan
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    scopes pg_catalog.text[] := weft.activity_read_scopes(person);
    sites pg_catalog.uuid[] := weft.person_sites(person);
    within_sites pg_catalog.bool := (select r.own_within_sites
      from weft_meta.resources r where r.resource = 'contact');
    target weft.contacts%rowtype;
    fields pg_catalog.text[];
    can_add pg_catalog.bool;
    zone pg_catalog.text;
    after_time pg_catalog.timestamp;
    assignees pg_catalog.jsonb := '[]';
    wanted pg_catalog.text := left(regexp_replace(coalesce(p_people_prefix, ''),
      U&'[\0001-\001F\007F-\009F]', '', 'g'), 200);
    prefix pg_catalog.text := replace(replace(replace(lower(btrim(wanted)),
      '!', '!!'), '%', '!%'), '_', '!_') || '%';
  begin
    select c.* into target from weft.contacts c
     where c.company_id = company and c.id = p_contact and c.merged_into is null;
    if not found then return null; end if;
    fields := weft.visible_fields(person, 'contact', target.id, array[target.site_id], target.assignee);
    if not ('activities' = any (fields)) then return null; end if;
    can_add := weft.grant_covers(person, 'contact', 'update', '{activities}',
      target.id, array[target.site_id], target.assignee);
    if can_add then
      select coalesce(s.time_zone, c.time_zone) into zone
        from weft.sites s join weft.companies c on c.id = s.company_id
       where s.company_id = company and s.id = target.site_id;
      select coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'name', u.name)
        order by (u.id <> person), u.search_name, u.id), '[]')
        into assignees
        from (
          select u.id, weft.person_name_for(person, u.id) as name,
                 lower(u.name) collate pg_catalog."C" as search_name
            from weft_auth.users u where u.id = person
          union all
          (select u.id, u.name, lower(u.name) collate pg_catalog."C" as search_name
             from weft_auth.users u
            where length(btrim(wanted)) >= 2 and u.id <> person and u.deactivated_at is null
              and lower(u.name) collate pg_catalog."C" like prefix escape '!'
              and weft.person_name_for(person, u.id) is not null
            order by search_name, u.id limit 49)
        ) u;
    end if;
    select a.scheduled_local into after_time from weft.activities a
     where a.company_id = company and a.contact_id = p_contact and a.id = p_after
       and weft.activity_origin_visible(person, a);
    return (
      with page as materialized (
        select a from weft.activities a
          left join lateral (
            select o.* from weft.contacts o
             where a.origin_id <> a.contact_id and o.company_id = a.company_id and o.id = a.origin_id
               and weft.activity_scope_allows(person, scopes, sites, within_sites, o)
             offset 0
          ) origin on true
         where a.company_id = company and a.contact_id = p_contact
           and (a.scheduled_local, a.id) < (coalesce(after_time, 'infinity'), p_after)
           and case when a.origin_id = a.contact_id then true
                    when origin.id is not null
                      then weft.activity_origin_visible(person, a)
                    else false end
         order by a.scheduled_local desc, a.id desc limit 51
      ), shown as (
        select p.a from page p order by (p.a).scheduled_local desc, (p.a).id desc limit 50
      )
      select jsonb_build_object(
        'canAdd', can_add, 'timeZone', zone, 'assignees', assignees,
        'editableTasks', coalesce((select jsonb_agg((s.a).id order by (s.a).id) from shown s
          where can_add and (s.a).kind = 'task' and weft.task_origin_writable(
            person, company, p_contact, (s.a).origin_id)), '[]'),
        'rows', coalesce((select jsonb_agg(weft.activity_projection(s.a, person,
          case when 'name' = any (fields) then target.name end)
          order by (s.a).scheduled_local desc, (s.a).id desc) from shown s), '[]'),
        'next', case when (select count(*) from page) > 50 then
          (select (s.a).id from shown s order by (s.a).scheduled_local, (s.a).id limit 1) end
      )
    );
  end
  $$;
revoke all on function weft.contact_activities_for(uuid, uuid, text) from public;
grant execute on function weft.contact_activities_for(uuid, uuid, text) to weft_business;

-- With one effective site clock (including several sites on that clock),
-- Today uses it. No sites or conflicting clocks use the company default.
create function weft.agenda_today(p_company uuid, p_person uuid, p_now timestamptz) returns date
  language sql stable set search_path = ''
  as $$
    select (p_now at time zone (
      select case when count(distinct coalesce(s.time_zone, c.time_zone)) = 1
               then min(coalesce(s.time_zone, c.time_zone)) else c.time_zone end
        from weft.companies c
        left join weft.sites s on s.company_id = c.id and s.id = any (weft.person_sites(p_person))
       where c.id = p_company group by c.time_zone
    ))::date
  $$;
revoke all on function weft.agenda_today(uuid, uuid, timestamptz) from public;

create function weft.agenda_for(p_day date, p_after uuid) returns jsonb
  language plpgsql stable security definer set search_path = ''
  set plan_cache_mode = force_custom_plan
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.uuid := weft.require_full_person();
    scopes pg_catalog.text[] := weft.activity_read_scopes(person);
    sites pg_catalog.uuid[] := weft.person_sites(person);
    within_sites pg_catalog.bool := (select r.own_within_sites
      from weft_meta.resources r where r.resource = 'contact');
    day pg_catalog.date;
    after_time pg_catalog.timestamptz;
  begin
    day := coalesce(p_day, weft.agenda_today(company, person, statement_timestamp()));
    if day < date '1900-01-01' or day >= date '9999-01-01' then
      raise exception 'invalid agenda day' using errcode = '22007';
    end if;
    select a.scheduled_at into after_time
      from weft.activities a join weft.contacts c on c.company_id = a.company_id and c.id = a.contact_id
     where a.company_id = company and a.id = p_after and a.assignee = person
       and a.scheduled_local::date = day and c.merged_into is null
       and 'activities' = any (weft.visible_fields(person, 'contact', c.id, array[c.site_id], c.assignee))
       and weft.activity_origin_visible(person, a);
    return (
      with page as materialized (
        select a, c as contact
          from weft.activities a
          -- Resolve the one contact of each dated assignment by id. Do not
          -- let a hash join scan the company's contact table for this day.
          join lateral (
            select c.* from weft.contacts c
             where c.company_id = a.company_id and c.id = a.contact_id and c.merged_into is null
               and weft.activity_scope_allows(person, scopes, sites, within_sites, c)
             offset 0
          ) c on true
          left join lateral (
            select o.* from weft.contacts o
             where a.origin_id <> a.contact_id and o.company_id = a.company_id and o.id = a.origin_id
               and weft.activity_scope_allows(person, scopes, sites, within_sites, o)
             offset 0
          ) origin on true
         where a.company_id = company and a.assignee = person
           and a.scheduled_local::date = day
           and (after_time is null or (a.scheduled_at, a.id) > (after_time, p_after))
           and case when a.origin_id = a.contact_id or origin.id is not null
                    then 'activities' = any (weft.visible_fields(person, 'contact', c.id,
                           array[c.site_id], c.assignee))
                         and weft.activity_origin_visible(person, a)
                    else false end
         order by a.scheduled_at, a.id limit 51
      ), shown as (
        select p.* from page p order by (p.a).scheduled_at, (p.a).id limit 50
      )
      select jsonb_build_object(
        'day', to_char(day, 'YYYY-MM-DD'),
        'rows', coalesce((select jsonb_agg(weft.activity_projection(s.a, person,
          case when 'name' = any (weft.visible_fields(person, 'contact', (s.contact).id,
            array[(s.contact).site_id], (s.contact).assignee)) then (s.contact).name end)
          order by (s.a).scheduled_at, (s.a).id) from shown s), '[]'),
        'next', case when (select count(*) from page) > 50 then
          (select (s.a).id from shown s order by (s.a).scheduled_at desc, (s.a).id desc limit 1) end
      )
    );
  end
  $$;
revoke all on function weft.agenda_for(date, uuid) from public;
grant execute on function weft.agenda_for(date, uuid) to weft_business;

-- Extend the S16 inverse journal without changing its signatures or the
-- digests of the row kinds already recorded by earlier versions.
alter table weft.contact_merge_moves drop constraint contact_merge_moves_kind;
alter table weft.contact_merge_moves add constraint contact_merge_moves_kind
  check (kind in ('channel', 'note', 'status_change', 'activity'));


create or replace function weft.merge_move_digest(p_kind text, p_row uuid) returns text
  language plpgsql
  stable
  security definer
  set search_path = ''
  set timezone to 'UTC'
  as $$
  declare
    found pg_catalog.jsonb;
  begin
    case p_kind
      when 'channel' then
        select pg_catalog.to_jsonb(ch) into found from weft.contact_channels ch where ch.id = p_row;
      when 'note' then
        select pg_catalog.to_jsonb(n) into found from weft.notes n where n.id = p_row;
      when 'status_change' then
        select pg_catalog.to_jsonb(h) into found from weft.contact_status_changes h where h.id = p_row;
      when 'activity' then
        -- A fresh revision rejects stale task forms. It does not change the
        -- contents that a merge must be able to give back.
        select pg_catalog.to_jsonb(a) - 'revision' into found from weft.activities a where a.id = p_row;
      else
        return null;
    end case;
    if found is null then
      return null;
    end if;
    return pg_catalog.encode(
      pg_catalog.sha256(pg_catalog.convert_to(found::pg_catalog.text, 'UTF8')), 'hex'
    );
  end
  $$;



-- Use the same grants for every pair. A probe of merge or undo must not
-- answer differently when there are activities the caller cannot read.
create function weft.contact_activity_merge_fields(
  p_person uuid, survivor weft.contacts, absorbed weft.contacts, fields text[]
) returns boolean
  language sql stable set search_path = ''
  as $$
    select weft.visible_fields(p_person, 'contact', survivor.id, array[survivor.site_id], survivor.assignee)
               operator(pg_catalog.@>) fields
           and weft.visible_fields(p_person, 'contact', absorbed.id, array[absorbed.site_id], absorbed.assignee)
               operator(pg_catalog.@>) fields
           and weft.grant_covers_both(p_person, 'contact', 'update', fields,
             survivor.id, array[survivor.site_id], survivor.assignee,
             absorbed.id, array[absorbed.site_id], absorbed.assignee)
  $$;
revoke all on function weft.contact_activity_merge_fields(uuid, weft.contacts, weft.contacts, text[]) from public;

create or replace function weft.contact_merge_allowed(p_person uuid, p_survivor uuid, p_absorbed uuid)
  returns boolean
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    fields pg_catalog.text[] := weft.contact_all_fields() || '{activities}'::text[];
    survivor weft.contacts%rowtype;
    absorbed weft.contacts%rowtype;
  begin
    if p_person is null or p_survivor is null or p_absorbed is null or p_survivor = p_absorbed then
      return false;
    end if;
    select c.* into survivor from weft.contacts c where c.id = p_survivor and c.merged_into is null;
    if not found then
      return false;
    end if;
    select c.* into absorbed from weft.contacts c where c.id = p_absorbed and c.merged_into is null;
    if not found then
      return false;
    end if;
    return weft.contact_activity_merge_fields(p_person, survivor, absorbed, fields);
  end
  $$;

create or replace function weft.contact_undo_permitted(p_person uuid, p_survivor uuid, p_absorbed uuid)
  returns weft.contact_merges
  language plpgsql
  stable
  security definer
  set search_path = ''
  as $$
  declare
    fields pg_catalog.text[] := weft.contact_all_fields() || '{activities}'::text[];
    survivor weft.contacts%rowtype;
    absorbed weft.contacts%rowtype;
    latest weft.contact_merges%rowtype;
  begin
    if p_person is null or p_survivor is null or p_absorbed is null then
      return null;
    end if;
    select c.* into survivor from weft.contacts c where c.id = p_survivor and c.merged_into is null;
    if not found then
      return null;
    end if;
    select c.* into absorbed from weft.contacts c where c.id = p_absorbed and c.merged_into = p_survivor;
    if not found then
      return null;
    end if;
    select m.* into latest
      from weft.contact_merges m
     where m.survivor_id = p_survivor and m.undone_at is null
     order by m.seq desc
     limit 1;
    if latest.id is null or latest.absorbed_id <> p_absorbed then
      return null;
    end if;
    if not weft.contact_activity_merge_fields(p_person, survivor, absorbed, fields) then
      return null;
    end if;
    return latest;
  end
  $$;

create or replace function weft.contact_merge(p_call uuid, p_survivor uuid, p_absorbed uuid) returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.merged', 'contact', p_survivor);
    person pg_catalog.uuid := weft.require_person();
  begin
    if not weft.contact_merge_allowed(person, p_survivor, p_absorbed) then
      raise exception 'no single bundle of the person''s roles merges these two contacts'
        using errcode = '42501';
    end if;
    -- Both rows, locked in the order of their ids after authorization.
    perform from weft.contacts c where c.id in (p_survivor, p_absorbed) order by c.id for update;
    insert into weft.contact_merges (company_id, id, survivor_id, absorbed_id, merged_by)
    values (company, p_call, p_survivor, p_absorbed, person);
    with moved as (
      update weft.contact_channels ch
         set contact_id = p_survivor
       where ch.contact_id = p_absorbed
         and not exists (
           select from weft.contact_channels o
            where o.contact_id = p_survivor and o.kind = ch.kind and o.value = ch.value
         )
      returning ch.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'channel', m.id from moved m;
    with moved as (
      update weft.notes n set contact_id = p_survivor where n.contact_id = p_absorbed returning n.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'note', m.id from moved m;
    -- The join reads each row as it was before this update: its origin then.
    with moved as (
      update weft.contact_status_changes h
         set contact_id = p_survivor, merged_from = coalesce(o.merged_from, p_absorbed)
        from weft.contact_status_changes o
       where o.id = h.id and h.contact_id = p_absorbed
      returning h.id, o.merged_from
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id, merged_from)
    select company, p_call, 'status_change', m.id, m.merged_from from moved m;
    with moved as (
      update weft.activities a set contact_id = p_survivor
       where a.contact_id = p_absorbed returning a.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'activity', m.id from moved m;
    -- Each moved row as it is now, read by a statement of its own, which sees
    -- the moves above.
    update weft.contact_merge_moves v
       set digest = weft.merge_move_digest(v.kind, v.row_id)
     where v.merge_id = p_call;
    update weft.contacts c set merged_into = p_survivor where c.id = p_absorbed;
    -- The fact of the call keeps the contact it absorbed (its body).
    update weft.team_effects e set previous = array[p_absorbed::pg_catalog.text] where e.id = p_call;
    return array[p_absorbed::pg_catalog.text];
  end
  $$;

create or replace function weft.contact_unmerge(p_call uuid, p_survivor uuid, p_absorbed uuid) returns text[]
  language plpgsql
  volatile
  security definer
  set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.contact.unmerged', 'contact', p_survivor);
    person pg_catalog.uuid := weft.require_person();
    permitted weft.contact_merges%rowtype;
    undone weft.contact_merges%rowtype;
  begin
    permitted := weft.contact_undo_permitted(person, p_survivor, p_absorbed);
    if permitted.id is null then
      raise exception 'no merge of these two contacts that the person may undo now'
        using errcode = '42501';
    end if;
    perform from weft.contacts c where c.id in (p_survivor, p_absorbed) order by c.id for update;
    -- That merge, and every row it moved, locked before
    -- weft.contact_undoable_merge() compares them.
    perform from weft.contact_merges m where m.id = permitted.id for update;
    perform from weft.contact_channels ch
     where ch.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'channel'
     )
     order by ch.id
       for update;
    perform from weft.notes n
     where n.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'note'
     )
     order by n.id
       for update;
    perform from weft.contact_status_changes h
     where h.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'status_change'
     )
     order by h.id
       for update;
    perform from weft.activities a
     where a.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'activity'
     )
     order by a.id for update;
    undone := weft.contact_undoable_merge(person, p_survivor, p_absorbed);
    if undone.id is distinct from permitted.id then
      raise exception 'no merge of these two contacts that the person may undo now'
        using errcode = '42501';
    end if;
    update weft.contact_channels ch
       set contact_id = p_absorbed
     where ch.contact_id = p_survivor
       and ch.id in (
         select v.row_id from weft.contact_merge_moves v where v.merge_id = undone.id and v.kind = 'channel'
       );
    update weft.notes n
       set contact_id = p_absorbed
     where n.contact_id = p_survivor
       and n.id in (
         select v.row_id from weft.contact_merge_moves v where v.merge_id = undone.id and v.kind = 'note'
       );
    update weft.contact_status_changes h
       set contact_id = p_absorbed, merged_from = v.merged_from
      from weft.contact_merge_moves v
     where v.merge_id = undone.id and v.kind = 'status_change' and v.row_id = h.id
       and h.contact_id = p_survivor;
    update weft.activities a set contact_id = p_absorbed
     where a.contact_id = p_survivor and a.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = undone.id and v.kind = 'activity'
     );
    update weft.contacts c set merged_into = null where c.id = p_absorbed;
    update weft.contact_merges m
       set undone_at = pg_catalog.clock_timestamp(), undone_by = person, undo_call = p_call
     where m.id = undone.id;
    update weft.contact_merge_moves v set digest = null where v.merge_id = undone.id;
    -- The fact of the call keeps the contact it gave back (its body).
    update weft.team_effects e set previous = array[p_absorbed::pg_catalog.text] where e.id = p_call;
    return array[p_absorbed::pg_catalog.text];
  end
  $$;

create or replace function weft.contact_relation_candidates(
  p_person uuid, p_target weft.contacts, p_wanted text
) returns table (id uuid, name text, "siteName" text, types jsonb)
  language plpgsql
  stable
  set search_path = ''
  set plan_cache_mode = force_custom_plan
  as $$
  declare
    prefix pg_catalog.text;
    read_scopes pg_catalog.text[];
    write_scopes pg_catalog.text[];
    sites pg_catalog.uuid[] := weft.person_sites(p_person);
    within_sites pg_catalog.bool := (select r.own_within_sites
      from weft_meta.resources r where r.resource = 'contact');
  begin
    if pg_catalog.length(p_wanted) < 2 then return; end if;
    prefix := pg_catalog.replace(pg_catalog.replace(pg_catalog.replace(p_wanted, '!', '!!'), '%', '!%'), '_', '!_') || '%';
    select coalesce(array_agg(b.scope) filter (where b.operation = 'read'
             and 'name' = any (b.fields)), '{}'),
           coalesce(array_agg(b.scope) filter (where b.operation = 'update'
             and 'relations' = any (b.fields)
             and weft.scope_matches(p_person, b.scope, 'contact', p_target.id,
                                   array[p_target.site_id], p_target.assignee)), '{}')
      into read_scopes, write_scopes
      from weft.person_bundles(p_person) b where b.resource = 'contact';
    if cardinality(read_scopes) = 0 or cardinality(write_scopes) = 0 then return; end if;
    return query
      with eligible as materialized (
        select c.*, pg_catalog.lower(c.name) collate pg_catalog."C" as search_name
          from weft.contacts c
          cross join lateral (select
            c.site_id = any (sites) as at_site,
            c.assignee = p_person as assigned,
            case when 'own' = any (read_scopes || write_scopes) then c.id in (
              select s.record_id from weft.record_shares s where s.company_id = p_target.company_id
                and s.user_id = p_person and s.resource = 'contact'
            ) else false end as shared
          ) membership
         where c.company_id = p_target.company_id and c.merged_into is null and c.id <> p_target.id
           and pg_catalog.lower(c.name) collate pg_catalog."C" like prefix escape '!'
           and case when
             weft.scope_membership(read_scopes, membership.at_site, membership.assigned,
                                   membership.shared, within_sites)
             and weft.scope_membership(write_scopes, membership.at_site, membership.assigned,
                                       membership.shared, within_sites)
           then 'name' = any (weft.contact_relation_fields(p_person, c))
                and weft.contact_relation_allowed(p_person, p_target, c)
           else false end
           and not exists (
             select from weft.contact_relations r where r.company_id = c.company_id
                and r.first_id = least(p_target.id, c.id) and r.second_id = greatest(p_target.id, c.id)
                and r.type is not null
           )
         order by search_name, c.id
         limit 51
      )
      select e.id, e.name, weft.site_name_for(p_person, e.site_id),
             weft.contact_relation_types_for(p_target.kind, e.kind)
        from eligible e order by e.search_name, e.id;
  end
  $$;
