-- SPDX-License-Identifier: AGPL-3.0-only
-- Deals (S34). A deal belongs to one contact. Many deals share a contact.
-- Each stage has a fixed type: in_progress, won or lost. A sub-stage is one
-- level deep and keeps its parent's type. The database never writes a contact
-- from a deal: when a deal is won, the application calls
-- core.contact.became_customer@1 (D7).

create table weft_meta.deal_stage_types (
  type text primary key,
  position integer not null unique,
  constraint deal_stage_types_key check (type in ('in_progress', 'won', 'lost'))
);

insert into weft_meta.deal_stage_types (type, position)
values ('in_progress', 1), ('won', 2), ('lost', 3);

create table weft_meta.ready_deal_stages (
  stage_key text primary key,
  type text not null references weft_meta.deal_stage_types (type),
  colour text not null references weft_meta.contact_status_colours (colour),
  position integer not null unique,
  constraint ready_deal_stages_key check (stage_key ~ '^[a-z][a-z0-9_]*$' and length(stage_key) <= 60)
);

insert into weft_meta.ready_deal_stages (stage_key, type, colour, position)
values
  ('new', 'in_progress', 'blue', 1),
  ('proposal', 'in_progress', 'teal', 2),
  ('won', 'won', 'green', 3),
  ('lost', 'lost', 'gray', 4);

create table weft.deal_stages (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  parent_id uuid,
  type text not null references weft_meta.deal_stage_types (type),
  ready_key text references weft_meta.ready_deal_stages (stage_key),
  label text,
  colour text not null references weft_meta.contact_status_colours (colour),
  position integer not null,
  top boolean not null generated always as (parent_id is null) stored,
  parent_top boolean not null generated always as (true) stored,
  created_at timestamptz not null default now(),
  constraint deal_stages_company_id_id_key unique (company_id, id),
  constraint deal_stages_typed unique (company_id, id, type, top),
  constraint deal_stages_ready_once unique (company_id, ready_key),
  constraint deal_stages_parent foreign key (company_id, parent_id, type, parent_top)
    references weft.deal_stages (company_id, id, type, top),
  constraint deal_stages_not_own_parent check (parent_id is distinct from id),
  constraint deal_stages_named check (ready_key is not null or label is not null),
  constraint deal_stages_ready_top check (ready_key is null or parent_id is null),
  constraint deal_stages_label check (
    label is null or (
      label ~ '[^\t\n\v\f\r    -     　﻿]'
      and label !~ '[\x01-\x1f\x7f-\x9f]'
      and length(label) <= 60
    )
  ),
  constraint deal_stages_position check (position between 1 and 1000000)
);

create unique index deal_stages_position on weft.deal_stages
  (company_id, coalesce(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), position);

alter table weft.deal_stages enable row level security;
alter table weft.deal_stages force row level security;
create policy deal_stages_tenant on weft.deal_stages
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create function weft.deal_stages_fixed() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    if new.type is distinct from old.type
       or new.parent_id is distinct from old.parent_id
       or new.ready_key is distinct from old.ready_key
       or new.company_id is distinct from old.company_id
       or new.id is distinct from old.id then
      raise exception 'the type, the parent and the key of a deal stage never change'
        using errcode = '23514';
    end if;
    return new;
  end
  $$;

revoke all on function weft.deal_stages_fixed() from public;

create trigger deal_stages_fixed
  before update on weft.deal_stages
  for each row execute function weft.deal_stages_fixed();

create function weft.seed_deal_stages(p_company uuid) returns void
  language plpgsql
  security definer
  set search_path = ''
  as $$
  begin
    if exists (select from weft.deal_stages s where s.company_id = p_company) then
      return;
    end if;
    insert into weft.deal_stages (company_id, id, type, ready_key, colour, position)
    select p_company, pg_catalog.gen_random_uuid(), r.type, r.stage_key, r.colour, r.position
      from weft_meta.ready_deal_stages r
     order by r.position;
  end
  $$;

revoke all on function weft.seed_deal_stages(uuid) from public;

create function weft.companies_deal_stages() returns trigger
  language plpgsql
  security definer
  set search_path = ''
  as $$
  declare
    found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  begin
    perform pg_catalog.set_config('weft.company_id', new.id::pg_catalog.text, true);
    perform weft.seed_deal_stages(new.id);
    perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
    return null;
  end
  $$;

revoke all on function weft.companies_deal_stages() from public;

create trigger companies_deal_stages
  after insert on weft.companies
  for each row execute function weft.companies_deal_stages();

create table weft.deals (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  contact_id uuid not null,
  stage_id uuid not null,
  title text not null,
  created_at timestamptz not null default pg_catalog.statement_timestamp(),
  constraint deals_company_id_id_key unique (company_id, id),
  constraint deals_contact foreign key (company_id, contact_id)
    references weft.contacts (company_id, id),
  constraint deals_stage foreign key (company_id, stage_id)
    references weft.deal_stages (company_id, id),
  constraint deals_title check (
    char_length(title) between 1 and 80 and title !~ '[[:cntrl:]]' and btrim(title) <> ''
  )
);

create index deals_contact_idx on weft.deals (company_id, contact_id);
create index deals_stage_idx on weft.deals (company_id, stage_id);

alter table weft.deals enable row level security;
alter table weft.deals force row level security;
create policy deals_tenant on weft.deals
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- One row per move that changed the stage. The id is the call id, so undo
-- finds the move from the fact. A move onto the stage the deal already has
-- writes no row.
create table weft.deal_moves (
  company_id uuid not null references weft.companies (id),
  id uuid not null primary key,
  deal_id uuid not null,
  from_stage uuid not null,
  to_stage uuid not null,
  seq integer not null,
  constraint deal_moves_company_id_id_key unique (company_id, id),
  constraint deal_moves_deal foreign key (company_id, deal_id)
    references weft.deals (company_id, id),
  constraint deal_moves_from foreign key (company_id, from_stage)
    references weft.deal_stages (company_id, id),
  constraint deal_moves_to foreign key (company_id, to_stage)
    references weft.deal_stages (company_id, id),
  constraint deal_moves_seq unique (company_id, deal_id, seq),
  constraint deal_moves_changed check (from_stage <> to_stage),
  constraint deal_moves_seq_positive check (seq >= 1)
);

alter table weft.deal_moves enable row level security;
alter table weft.deal_moves force row level security;
create policy deal_moves_tenant on weft.deal_moves
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

insert into weft_meta.resources (resource, own_within_sites)
values ('deal', true), ('deal_stage', false);

insert into weft_meta.resource_fields (resource, field)
values
  ('deal', 'title'),
  ('deal', 'stage'),
  ('deal_stage', 'label'),
  ('deal_stage', 'colour'),
  ('deal_stage', 'position');

-- A deal is visible where its contact is visible. Warehouse keeps names and
-- addresses only, and has no deals. The owner alone edits the stage list.
insert into weft_meta.ready_role_grants (role_key, resource, operation, fields, scope)
values
  ('owner', 'deal', 'create', '{title,stage}', 'all'),
  ('owner', 'deal', 'read', '{title,stage}', 'all'),
  ('owner', 'deal', 'update', '{title,stage}', 'all'),
  ('site_manager', 'deal', 'create', '{title,stage}', 'site'),
  ('site_manager', 'deal', 'read', '{title,stage}', 'site'),
  ('site_manager', 'deal', 'update', '{title,stage}', 'site'),
  ('sales', 'deal', 'create', '{title,stage}', 'own'),
  ('sales', 'deal', 'read', '{title,stage}', 'own'),
  ('sales', 'deal', 'update', '{title,stage}', 'own'),
  ('read_only', 'deal', 'read', '{title,stage}', 'site'),
  ('owner', 'deal_stage', 'create', '{label,colour,position}', 'all'),
  ('owner', 'deal_stage', 'read', '{label,colour,position}', 'all'),
  ('owner', 'deal_stage', 'update', '{label,colour,position}', 'all');

do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    perform weft.seed_deal_stages(company);
    insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
    select company, r.id, g.resource, g.operation, g.fields, g.scope
      from weft.roles r
      join weft_meta.ready_role_grants g on g.role_key = r.ready_key
     where r.company_id = company and g.resource in ('deal', 'deal_stage')
       and not exists (
         select from weft.role_grants x
          where x.company_id = company and x.role_id = r.id
            and x.resource = g.resource and x.operation = g.operation and x.scope = g.scope
       );
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

-- A deal that exists takes the site and the assignee of its contact, so a
-- move is admitted on the same rule as a change of that contact. A new deal
-- is admitted like a new contact (the creator's sites, the creator as
-- assignee); the create then checks the contact itself.
create or replace function weft.record_scope(p_kind text, p_record uuid, out sites uuid[], out assignee uuid)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    sites := null;
    assignee := null;
    case p_kind
      when 'user' then
        if exists (select from weft_auth.users u where u.id = p_record) then
          sites := weft.person_sites(p_record);
          assignee := p_record;
        end if;
      when 'site' then
        if exists (select from weft.sites s where s.id = p_record) then
          sites := array[p_record];
        end if;
      when 'contact' then
        select array[c.site_id], c.assignee into sites, assignee from weft.contacts c where c.id = p_record;
      when 'record' then
        select array[r.site_id], r.assignee into sites, assignee from weft.records r where r.id = p_record;
      when 'deal' then
        select array[c.site_id], c.assignee into sites, assignee
          from weft.deals d
          join weft.contacts c on c.company_id = d.company_id and c.id = d.contact_id
         where d.id = p_record;
      else null;
    end case;
  end
  $$;

create or replace function weft.new_record_scope(p_kind text, p_person uuid, out sites uuid[], out assignee uuid)
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    sites := null;
    assignee := null;
    if p_kind in ('contact', 'record', 'deal') then
      sites := nullif(weft.person_sites(p_person), '{}');
      if sites is not null then assignee := p_person; end if;
    end if;
  end
  $$;

create function weft.deal_title(p_title text) returns boolean
  language sql immutable set search_path = ''
  as $$
    select p_title is not null and char_length(p_title) between 1 and 80
      and p_title !~ '[[:cntrl:]]' and btrim(p_title) <> ''
  $$;
revoke all on function weft.deal_title(text) from public;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.deal.created', 1, 'deal', '{}', 365, 'deal', 'create', '{title}', true),
  ('core.deal.moved', 1, 'deal', '{}', 365, 'deal', 'update', '{stage}', true),
  ('core.deal_stage.created', 1, 'deal_stage', '{}', 365, 'deal_stage', 'create', '{label,colour}', true),
  ('core.deal_stage.changed', 1, 'deal_stage', '{}', 365, 'deal_stage', 'update', '{label,colour}', true),
  ('core.deal_stage.moved', 1, 'deal_stage', '{}', 365, 'deal_stage', 'update', '{position}', true);

create function weft.deal_create(p_call uuid, p_id uuid, p_contact uuid, p_title text) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.deal.created', 'deal', p_id);
    person pg_catalog.uuid := weft.require_full_person();
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    merged pg_catalog.uuid;
    stage_id pg_catalog.uuid;
    kept pg_catalog.text[];
  begin
    if p_id is null or p_contact is null or not weft.deal_title(p_title) then
      raise exception 'a deal needs a contact and a title' using errcode = '22023';
    end if;
    select c.site_id, c.assignee, c.merged_into into site_id, assignee, merged
      from weft.contacts c
     where c.id = p_contact
       for update;
    if not found then
      raise exception 'the contact does not exist' using errcode = 'P0002';
    end if;
    if merged is not null then
      raise exception 'a merged contact has no new deal' using errcode = '22023';
    end if;
    if not weft.grant_covers(person, 'deal', 'create', '{title}', p_id, array[site_id], assignee) then
      raise exception 'no bundle creates a deal for this contact' using errcode = '42501';
    end if;
    select s.id into stage_id
      from weft.deal_stages s
     where s.type = 'in_progress' and s.parent_id is null
     order by s.position, s.id
     limit 1;
    if stage_id is null then
      raise exception 'the company has no stage in progress' using errcode = 'P0002';
    end if;
    insert into weft.deals (company_id, id, contact_id, stage_id, title)
    values (company, p_id, p_contact, stage_id, btrim(p_title));
    kept := array[btrim(p_title), stage_id::pg_catalog.text, p_contact::pg_catalog.text];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.deal_create(uuid, uuid, uuid, text) from public;

-- Answers the stage it left, the stage it took, the contact, the type of the
-- destination, t when the stage changed, and t when the destination is won
-- and the contact is not a customer yet. A deal already on that stage answers
-- f for the change and writes no move. This function does not change the
-- contact. The action runs core.contact.became_customer in the same
-- transaction when the sixth value is t.
create function weft.deal_move(p_call uuid, p_deal uuid, p_stage uuid) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.deal.moved', 'deal', p_deal);
    person pg_catalog.uuid := weft.require_full_person();
    found_deal weft.deals%rowtype;
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    stage_type pg_catalog.text;
    contact_type pg_catalog.text;
    needs_customer pg_catalog.text := 'f';
    next_seq pg_catalog.int4;
    kept pg_catalog.text[];
  begin
    if p_deal is null or p_stage is null then
      raise exception 'a deal moves to a stage' using errcode = '22023';
    end if;
    select d.* into found_deal from weft.deals d where d.id = p_deal for update;
    if not found then
      raise exception 'the deal does not exist' using errcode = 'P0002';
    end if;
    select c.site_id, c.assignee into site_id, assignee
      from weft.contacts c
     where c.id = found_deal.contact_id;
    if not weft.grant_covers(
      person, 'deal', 'update', '{stage}', found_deal.id, array[site_id], assignee
    ) then
      raise exception 'no bundle moves this deal' using errcode = '42501';
    end if;
    select s.type into stage_type from weft.deal_stages s where s.id = p_stage;
    if stage_type is null then
      raise exception 'the stage does not exist' using errcode = 'P0002';
    end if;
    -- Lock the contact before deciding the customer step, and check the move
    -- again under that lock. A same-stage move still reports the flag.
    if stage_type = 'won' then
      select c.site_id, c.assignee, st.type
        into site_id, assignee, contact_type
        from weft.contacts c
        join weft.contact_statuses st
          on st.company_id = c.company_id and st.id = c.status_id
       where c.id = found_deal.contact_id
         for update of c;
      if not found then
        raise exception 'the contact does not exist' using errcode = 'P0002';
      end if;
      if not weft.grant_covers(
        person, 'deal', 'update', '{stage}', found_deal.id, array[site_id], assignee
      ) then
        raise exception 'no bundle moves this deal' using errcode = '42501';
      end if;
      if contact_type is distinct from 'customer' then
        needs_customer := 't';
      end if;
    end if;
    if found_deal.stage_id = p_stage then
      kept := array[
        found_deal.stage_id::pg_catalog.text, p_stage::pg_catalog.text,
        found_deal.contact_id::pg_catalog.text, stage_type, 'f', needs_customer
      ];
      update weft.team_effects e set previous = kept where e.id = p_call;
      return kept;
    end if;
    select coalesce(pg_catalog.max(m.seq), 0) + 1 into next_seq
      from weft.deal_moves m
     where m.deal_id = found_deal.id;
    insert into weft.deal_moves (company_id, id, deal_id, from_stage, to_stage, seq)
    values (company, p_call, found_deal.id, found_deal.stage_id, p_stage, next_seq);
    update weft.deals d set stage_id = p_stage where d.id = found_deal.id;
    kept := array[
      found_deal.stage_id::pg_catalog.text, p_stage::pg_catalog.text,
      found_deal.contact_id::pg_catalog.text, stage_type, 't', needs_customer
    ];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.deal_move(uuid, uuid, uuid) from public;

create function weft.deal_stage_create(
  p_call uuid, p_stage uuid, p_type text, p_parent uuid, p_label text, p_colour text
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.deal_stage.created', 'deal_stage', p_stage);
    person pg_catalog.uuid := weft.require_full_person();
    status_type pg_catalog.text := p_type;
    next_position pg_catalog.int4;
    kept_label pg_catalog.text;
    kept pg_catalog.text[];
  begin
    if p_stage is null then
      raise exception 'a stage needs an id' using errcode = '22023';
    end if;
    if not weft.grant_covers(person, 'deal_stage', 'create', '{label,colour}', null, null, null) then
      raise exception 'no bundle creates a deal stage' using errcode = '42501';
    end if;
    if p_parent is not null then
      select s.type into status_type
        from weft.deal_stages s
       where s.id = p_parent and s.parent_id is null
         for update;
      if not found then
        raise exception 'the parent stage does not exist' using errcode = 'P0002';
      end if;
      if p_type is not null and p_type <> status_type then
        raise exception 'a sub-stage has the type of its parent' using errcode = '22023';
      end if;
    elsif not exists (select from weft_meta.deal_stage_types t where t.type = p_type) then
      raise exception 'the type of a deal stage is in_progress, won or lost' using errcode = '22023';
    end if;
    kept_label := weft.contact_status_label(p_label);
    if kept_label is null
       or not exists (select from weft_meta.contact_status_colours c where c.colour = p_colour) then
      raise exception 'a stage needs a label and a colour from the palette' using errcode = '22023';
    end if;
    select coalesce(pg_catalog.max(s.position), 0) + 1 into next_position
      from weft.deal_stages s
     where s.parent_id is not distinct from p_parent;
    insert into weft.deal_stages (company_id, id, parent_id, type, label, colour, position)
    values (company, p_stage, p_parent, status_type, kept_label, p_colour, next_position);
    kept := array[status_type, coalesce(p_parent::pg_catalog.text, ''), kept_label, p_colour];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.deal_stage_create(uuid, uuid, text, uuid, text, text) from public;

create function weft.deal_stage_change(p_call uuid, p_stage uuid, p_label text, p_colour text)
  returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.deal_stage.changed', 'deal_stage', p_stage);
    person pg_catalog.uuid := weft.require_full_person();
    found_stage weft.deal_stages%rowtype;
    kept_label pg_catalog.text;
    replaced pg_catalog.text[];
  begin
    if not weft.grant_covers(person, 'deal_stage', 'update', '{label,colour}', p_stage, null, null) then
      raise exception 'no bundle renames a deal stage' using errcode = '42501';
    end if;
    if not exists (select from weft_meta.contact_status_colours c where c.colour = p_colour) then
      raise exception 'a stage colour comes from the palette' using errcode = '22023';
    end if;
    select s.* into found_stage from weft.deal_stages s where s.id = p_stage for update;
    if not found then
      raise exception 'the stage does not exist' using errcode = 'P0002';
    end if;
    kept_label := weft.contact_status_label(p_label);
    if kept_label is null and found_stage.ready_key is null then
      raise exception 'a stage the company added keeps a label' using errcode = '22023';
    end if;
    replaced := array[coalesce(found_stage.label, ''), found_stage.colour];
    update weft.deal_stages s
       set label = kept_label, colour = p_colour
     where s.id = p_stage;
    update weft.team_effects e set previous = replaced where e.id = p_call;
    return replaced;
  end
  $$;
revoke all on function weft.deal_stage_change(uuid, uuid, text, text) from public;

create function weft.deal_stage_move(p_call uuid, p_stage uuid, p_direction text) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.deal_stage.moved', 'deal_stage', p_stage);
    person pg_catalog.uuid := weft.require_full_person();
    moving weft.deal_stages%rowtype;
    other weft.deal_stages%rowtype;
    spare pg_catalog.int4;
    swapped pg_catalog.text[];
  begin
    if p_direction is null or p_direction not in ('up', 'down') then
      raise exception 'a stage moves up or down' using errcode = '22023';
    end if;
    if not weft.grant_covers(person, 'deal_stage', 'update', '{position}', null, null, null) then
      raise exception 'no bundle reorders every deal stage' using errcode = '42501';
    end if;
    select s.* into moving from weft.deal_stages s where s.id = p_stage for update;
    if not found then
      raise exception 'the stage does not exist' using errcode = 'P0002';
    end if;
    if p_direction = 'up' then
      select s.* into other
        from weft.deal_stages s
       where s.parent_id is not distinct from moving.parent_id and s.position < moving.position
       order by s.position desc
       limit 1
         for update;
    else
      select s.* into other
        from weft.deal_stages s
       where s.parent_id is not distinct from moving.parent_id and s.position > moving.position
       order by s.position
       limit 1
         for update;
    end if;
    if other.id is null then
      return null;
    end if;
    select coalesce(pg_catalog.max(s.position), 0) + 1 into spare
      from weft.deal_stages s
     where s.parent_id is not distinct from moving.parent_id;
    update weft.deal_stages s set position = spare where s.id = moving.id;
    update weft.deal_stages s set position = moving.position where s.id = other.id;
    update weft.deal_stages s set position = other.position where s.id = moving.id;
    swapped := array[
      p_direction, other.id::pg_catalog.text, moving.position::pg_catalog.text,
      other.position::pg_catalog.text
    ];
    update weft.team_effects e set previous = swapped where e.id = p_call;
    return swapped;
  end
  $$;
revoke all on function weft.deal_stage_move(uuid, uuid, text) from public;

-- p_contact null lists every deal the person may read. A merged contact's
-- deals stay in the database and are left off this list.
create function weft.deals_for(p_contact uuid)
  returns table (
    id uuid,
    contact_id uuid,
    contact_name text,
    stage_id uuid,
    title text,
    created_at timestamptz,
    can_move boolean
  )
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person pg_catalog.uuid;
  begin
    perform weft.require_company();
    person := weft.require_full_person();
    return query
      select d.id, d.contact_id, c.name, d.stage_id, d.title, d.created_at,
             weft.grant_covers(
               person, 'deal', 'update', '{stage}', d.id, array[c.site_id], c.assignee
             )
        from weft.deals d
        join weft.contacts c on c.company_id = d.company_id and c.id = d.contact_id
        join weft.deal_stages s on s.company_id = d.company_id and s.id = d.stage_id
       where c.merged_into is null
         and (p_contact is null or d.contact_id = p_contact)
         and weft.grant_covers(person, 'deal', 'read', '{title}', d.id, array[c.site_id], c.assignee)
       order by s.position, d.created_at, d.id;
  end
  $$;
revoke all on function weft.deals_for(uuid) from public;

-- Stage names are labels for anyone who can read a deal or a stage. Row
-- scope is applied when the deals themselves are listed. grant_covers with a
-- null record is the wrong check: a site scope does not match null sites.
create function weft.may_read_deals() returns boolean
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person pg_catalog.uuid;
  begin
    perform weft.require_company();
    person := weft.require_full_person();
    return exists (
      select from weft.person_bundles(person) b
       where b.resource in ('deal', 'deal_stage')
         and b.operation = 'read'
    );
  end
  $$;
revoke all on function weft.may_read_deals() from public;

create function weft.may_create_deal(p_contact uuid) returns boolean
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    person pg_catalog.uuid;
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    merged pg_catalog.uuid;
  begin
    perform weft.require_company();
    person := weft.require_full_person();
    if p_contact is null then
      return false;
    end if;
    select c.site_id, c.assignee, c.merged_into
      into site_id, assignee, merged
      from weft.contacts c
     where c.id = p_contact;
    if not found or merged is not null then
      return false;
    end if;
    return weft.grant_covers(
      person, 'deal', 'create', '{title}', null, array[site_id], assignee
    );
  end
  $$;
revoke all on function weft.may_create_deal(uuid) from public;

create function weft.deal_stages_for()
  returns table (
    id uuid,
    parent_id uuid,
    type text,
    ready_key text,
    label text,
    colour text,
    stage_position integer
  )
  language plpgsql stable security definer set search_path = ''
  as $$
  begin
    if not weft.may_read_deals() then
      raise exception 'no bundle reads deal stages' using errcode = '42501';
    end if;
    return query
      select s.id, s.parent_id, s.type, s.ready_key, s.label, s.colour, s.position
        from weft.deal_stages s
        left join weft.deal_stages p on p.company_id = s.company_id and p.id = s.parent_id
       order by coalesce(p.position, s.position), coalesce(p.id, s.id), s.parent_id nulls first,
                s.position, s.id;
  end
  $$;
revoke all on function weft.deal_stages_for() from public;

create function weft.manages_deal_stages() returns boolean
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    viewer pg_catalog.uuid;
  begin
    perform weft.require_company();
    viewer := weft.require_full_person();
    return weft.grant_covers(viewer, 'deal_stage', 'update', '{label,colour}', null, null, null);
  end
  $$;
revoke all on function weft.manages_deal_stages() from public;

create or replace function weft.history_record_fields(
  p_person uuid, p_kind text, p_id uuid, p_merged boolean
) returns text[] language sql stable set search_path = ''
  as $$
    select coalesce(case p_kind
      when 'record' then weft.contract_fields(p_person, p_kind, p_id)
      when 'record_type' then weft.contract_fields(p_person, p_kind, p_id)
      when 'contact' then (select weft.visible_fields(p_person, 'contact', c.id, array[c.site_id], c.assignee)
        from weft.contacts c where c.id = p_id and (p_merged or c.merged_into is null))
      when 'contact_status' then (select weft.visible_fields(p_person, 'contact_status', s.id, null, null)
        from weft.contact_statuses s where s.id = p_id)
      when 'company_theme' then (select weft.visible_fields(p_person, 'company_theme', c.id, null, null)
        from weft.companies c where c.id = p_id)
      when 'deal' then (select weft.visible_fields(p_person, 'deal', d.id, array[c.site_id], c.assignee)
        from weft.deals d
        join weft.contacts c on c.company_id = d.company_id and c.id = d.contact_id
        where d.id = p_id and (p_merged or c.merged_into is null))
      when 'deal_stage' then (select weft.visible_fields(p_person, 'deal_stage', s.id, null, null)
        from weft.deal_stages s where s.id = p_id)
    end, '{}')
  $$;

create or replace function weft.history_search_fields(p_person uuid, p_kind text, p_id uuid)
  returns text[] language sql stable set search_path = ''
  as $$
    select case
      when p_kind = 'plugin' then
        case when weft.can_manage_plugins(p_person) then array['lifecycle'] else '{}' end
      when p_kind in (
        'contact', 'contact_status', 'record', 'record_type', 'company_theme', 'deal', 'deal_stage'
      ) then weft.history_record_fields(p_person, p_kind, p_id, true)
      when p_kind in ('user', 'site', 'role', 'company', 'audit_search', 'contact_custom_type')
        then (select weft.visible_fields(p_person, p_kind, p_id, s.sites, s.assignee)
              from weft.record_scope(p_kind, p_id) s)
      else '{}'
    end
  $$;

alter function weft.history_inverse(uuid, weft.audit_facts) rename to history_inverse_s33;

-- Undo of a deal move puts the deal back on the stage it left, and only while
-- it is still on the stage that move chose. It does not change the contact.
create function weft.history_inverse(p_person uuid, f weft.audit_facts) returns jsonb
  language plpgsql stable set search_path = ''
  as $$
  declare
    moved weft.deal_moves%rowtype;
    current_stage pg_catalog.uuid;
  begin
    if f.id is null or f.action_id is distinct from 'core.deal.moved' then
      return weft.history_inverse_s33(p_person, f);
    end if;
    if f.outcome <> 'succeeded' or f.action_version <> 1
       or f.retain_until <= pg_catalog.statement_timestamp() then
      return null;
    end if;
    if f.target_kind is distinct from 'deal' then
      return null;
    end if;
    if not (weft.history_record_fields(p_person, f.target_kind, f.target_id, false)
            operator(pg_catalog.@>) '{stage}'::pg_catalog.text[]) then
      return null;
    end if;
    select m.* into moved
      from weft.deal_moves m
     where m.company_id = f.company_id and m.id = f.id and m.deal_id = f.target_id;
    if moved.id is null or moved.from_stage = moved.to_stage then
      return null;
    end if;
    select d.stage_id into current_stage from weft.deals d where d.id = f.target_id;
    if current_stage is distinct from moved.to_stage then
      return null;
    end if;
    if not exists (select from weft.deal_stages s where s.id = moved.from_stage) then
      return null;
    end if;
    perform weft.audit_admitted(
      'user', p_person::pg_catalog.text, 'core.deal.moved', 1, f.target_kind, f.target_id);
    return pg_catalog.jsonb_build_object(
      'source', f.action_id || '@' || f.action_version,
      'action', 'core.deal.moved@1',
      'kind', f.target_kind,
      'id', f.target_id,
      'input', pg_catalog.jsonb_build_object('stageId', moved.from_stage));
  exception when insufficient_privilege then return null;
  end
  $$;
revoke all on function weft.history_inverse(uuid, weft.audit_facts) from public;

-- A merge moves the absorbed contact's deals with the rest of its rows, and
-- undo gives them back. Digests of the kinds already recorded stay as they were.
alter table weft.contact_merge_moves drop constraint contact_merge_moves_kind;
alter table weft.contact_merge_moves add constraint contact_merge_moves_kind
  check (kind in ('channel', 'note', 'status_change', 'activity', 'deal'));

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
        select pg_catalog.to_jsonb(a) - 'revision' into found from weft.activities a where a.id = p_row;
      when 'deal' then
        select pg_catalog.to_jsonb(d) into found from weft.deals d where d.id = p_row;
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
    with moved as (
      update weft.deals d set contact_id = p_survivor
       where d.contact_id = p_absorbed returning d.id
    )
    insert into weft.contact_merge_moves (company_id, merge_id, kind, row_id)
    select company, p_call, 'deal', m.id from moved m;
    update weft.contact_merge_moves v
       set digest = weft.merge_move_digest(v.kind, v.row_id)
     where v.merge_id = p_call;
    update weft.contacts c set merged_into = p_survivor where c.id = p_absorbed;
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
    perform from weft.deals d
     where d.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = permitted.id and v.kind = 'deal'
     )
     order by d.id for update;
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
    update weft.deals d set contact_id = p_absorbed
     where d.contact_id = p_survivor and d.id in (
       select v.row_id from weft.contact_merge_moves v
        where v.merge_id = undone.id and v.kind = 'deal'
     );
    update weft.contacts c set merged_into = null where c.id = p_absorbed;
    update weft.contact_merges m
       set undone_at = pg_catalog.clock_timestamp(), undone_by = person, undo_call = p_call
     where m.id = undone.id;
    update weft.contact_merge_moves v set digest = null where v.merge_id = undone.id;
    update weft.team_effects e set previous = array[p_absorbed::pg_catalog.text] where e.id = p_call;
    return array[p_absorbed::pg_catalog.text];
  end
  $$;

-- A merge reparents deals. One bundle that updates deals must cover both
-- contacts, on the site and assignee a deal of that contact would use.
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
    return weft.contact_activity_merge_fields(p_person, survivor, absorbed, fields)
       and weft.grant_covers_both(
         p_person, 'deal', 'update', '{title,stage}',
         null, array[survivor.site_id], survivor.assignee,
         null, array[absorbed.site_id], absorbed.assignee);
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
    if not weft.contact_activity_merge_fields(p_person, survivor, absorbed, fields)
       or not weft.grant_covers_both(
         p_person, 'deal', 'update', '{title,stage}',
         null, array[survivor.site_id], survivor.assignee,
         null, array[absorbed.site_id], absorbed.assignee) then
      return null;
    end if;
    return latest;
  end
  $$;

grant execute on function weft.deal_create(uuid, uuid, uuid, text) to weft_business;
grant execute on function weft.deal_move(uuid, uuid, uuid) to weft_business;
grant execute on function weft.deal_stage_create(uuid, uuid, text, uuid, text, text) to weft_business;
grant execute on function weft.deal_stage_change(uuid, uuid, text, text) to weft_business;
grant execute on function weft.deal_stage_move(uuid, uuid, text) to weft_business;
grant execute on function weft.deals_for(uuid) to weft_business;
grant execute on function weft.deal_stages_for() to weft_business;
grant execute on function weft.manages_deal_stages() to weft_business;
grant execute on function weft.may_read_deals() to weft_business;
grant execute on function weft.may_create_deal(uuid) to weft_business;
