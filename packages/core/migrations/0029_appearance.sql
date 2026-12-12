-- SPDX-License-Identifier: AGPL-3.0-only
-- S24b Appearance: the company theme and each person's own appearance.
--
-- 1. The contrast validator of DESIGN.md, section 7, as immutable functions:
--    the same derivation rule and the same checks as packages/theme (and the
--    Python reference in design/identity/source), so that a theme whose colour
--    fails is refused by the database itself, whoever writes it.
-- 2. weft.company_themes: one theme per company (action colour and its label,
--    font, text size, corners). A company without a row uses the ready theme
--    Indigo. A check constraint runs the validator on every row.
-- 3. weft.person_appearance: each person's light, dark or system mode and
--    whether single-key shortcuts are on (WCAG 2.1.4). Personal state, not
--    audited, as the notification choices of S24.
-- 4. The resource company_theme, which the ready role owner reads and updates,
--    and the audited action core.company_theme.changed@1, which is its own
--    inverse and is undone through the record history of S19. Every change
--    names the revision of the theme it was made from, and a change made
--    from an older one is refused, so no owner overwrites a change they have
--    not seen. Its fact keeps the theme it replaced and the theme it stored.
-- 5. The colour keys of the status badges move to the palette of DESIGN.md:
--    gray and indigo join. The undo of a status change made with grey or
--    orange keeps working once 0030 has stored them as gray and amber.
--
-- This file grants nothing: a process built for S24 checks, on every new
-- connection, that it holds only the grants it already lists. The grants and
-- the move of the stored colour keys are in 0030_appearance_grants.sql, applied
-- after the S24 app and worker have been replaced. Until then the S24 app keeps
-- working: the functions it calls keep their signatures, and a status it saves
-- with grey or orange is stored and read back as it saved it.

-- 1. The validator.

-- The colour tokens of design/identity/weft-tokens.css, light and dark.
create function weft.theme_palette() returns table (name text, light text, dark text)
  language sql immutable parallel safe set search_path = ''
  as $$
    values
    ('bg/chrome', '#F7F7F9', '#101014'), ('bg/surface', '#FFFFFF', '#16161A'), ('bg/subtle', '#F2F2F5', '#1C1C22'),
    ('bg/raised', '#FFFFFF', '#1E1E24'), ('bg/select', '#EEF0FC', '#1D2036'), ('bg/scrim', '#1B1B2166', '#000000A6'),
    ('line/default', '#E8E8EC', '#26262C'), ('line/strong', '#D6D6DD', '#33333B'), ('line/control', '#858590', '#72727D'),
    ('text/primary', '#1B1B21', '#E6E6EA'), ('text/secondary', '#5B5B66', '#A0A0AB'), ('text/muted', '#6B6B76', '#8A8A94'),
    ('accent/default', '#4F5BD5', '#5560D8'), ('accent/hover', '#4350C4', '#5D69E0'), ('accent/pressed', '#3A45AE', '#4450C8'),
    ('accent/soft', '#EEF0FC', '#1F2340'), ('accent/text', '#4350C4', '#8F98F5'), ('accent/on', '#FFFFFF', '#FFFFFF'),
    ('focus/ring', '#4F5BD5', '#8F98F5'), ('success/text', '#17693F', '#6FD3A8'), ('success/soft', '#E3F5EC', '#14291F'),
    ('success/solid', '#1C7A4B', '#2F9E68'), ('warning/text', '#7F4F0B', '#E8B46A'), ('warning/soft', '#FBF0DE', '#2E2416'),
    ('warning/solid', '#B7791F', '#D69E2E'), ('danger/text', '#B42318', '#FF8A80'), ('danger/soft', '#FDECEA', '#331A1A'),
    ('danger/solid', '#C4320A', '#C2392F'), ('danger/on', '#FFFFFF', '#FFFFFF')
  $$;

-- The pairs the validator checks in both modes, with the minimum ratio: 4.5
-- for text, 3 for marks and controls. The status hues are fixed and pass in
-- both modes; no theme changes them, so they are left out here.
create function weft.theme_pairs() returns table (fg text, bg text, minimum double precision)
  language sql immutable parallel safe set search_path = ''
  as $$
    values
    ('text/primary', 'bg/surface', 4.5::float8), ('text/primary', 'bg/chrome', 4.5),
    ('text/primary', 'bg/subtle', 4.5), ('text/primary', 'bg/raised', 4.5),
    ('text/primary', 'bg/select', 4.5), ('text/secondary', 'bg/surface', 4.5),
    ('text/secondary', 'bg/chrome', 4.5), ('text/secondary', 'bg/subtle', 4.5),
    ('text/secondary', 'bg/select', 4.5), ('text/muted', 'bg/surface', 4.5),
    ('text/muted', 'bg/chrome', 4.5), ('text/muted', 'bg/subtle', 4.5),
    ('text/muted', 'bg/raised', 4.5), ('text/muted', 'bg/select', 4.5),
    ('accent/on', 'accent/default', 4.5), ('accent/on', 'accent/hover', 4.5),
    ('accent/on', 'accent/pressed', 4.5), ('accent/text', 'bg/surface', 4.5),
    ('accent/text', 'bg/chrome', 4.5), ('accent/text', 'bg/select', 4.5),
    ('accent/text', 'accent/soft', 4.5), ('success/text', 'success/soft', 4.5),
    ('success/text', 'bg/surface', 4.5), ('warning/text', 'warning/soft', 4.5),
    ('warning/text', 'bg/surface', 4.5), ('danger/text', 'danger/soft', 4.5),
    ('danger/text', 'bg/surface', 4.5), ('danger/on', 'danger/solid', 4.5),
    ('focus/ring', 'bg/surface', 3.0), ('focus/ring', 'bg/chrome', 3.0),
    ('focus/ring', 'bg/select', 3.0), ('accent/default', 'bg/surface', 3.0),
    ('accent/default', 'bg/select', 3.0), ('success/solid', 'bg/surface', 3.0),
    ('warning/solid', 'bg/surface', 3.0), ('danger/solid', 'bg/surface', 3.0),
    ('line/control', 'bg/surface', 3.0), ('line/control', 'bg/chrome', 3.0),
    ('line/control', 'bg/subtle', 3.0), ('line/control', 'bg/raised', 3.0)
  $$;

-- WCAG relative luminance of "#RRGGBB" (any alpha after it is ignored). All
-- arithmetic is double precision, in the order of contrast.py, so the answers
-- are the same as Python's and JavaScript's.
create function weft.theme_channel(p_value integer) returns double precision
  language sql immutable strict parallel safe set search_path = ''
  as $$
    select case when p_value::float8 / 255::float8 <= 0.04045::float8
      then (p_value::float8 / 255::float8) / 12.92::float8
      else ((p_value::float8 / 255::float8 + 0.055::float8) / 1.055::float8) ^ 2.4::float8 end
  $$;

create function weft.theme_luminance(p_hex text) returns double precision
  language sql immutable strict parallel safe set search_path = ''
  as $$
    select 0.2126::float8 * weft.theme_channel(('x' || substr(p_hex, 2, 2))::bit(8)::integer)
         + 0.7152::float8 * weft.theme_channel(('x' || substr(p_hex, 4, 2))::bit(8)::integer)
         + 0.0722::float8 * weft.theme_channel(('x' || substr(p_hex, 6, 2))::bit(8)::integer)
  $$;

create function weft.theme_ratio(p_a text, p_b text) returns double precision
  language sql immutable strict parallel safe set search_path = ''
  as $$
    select (greatest(x, y) + 0.05::float8) / (least(x, y) + 0.05::float8)
      from (select weft.theme_luminance(p_a) as x, weft.theme_luminance(p_b) as y) l
  $$;

-- p_t = 0 gives p_a, 1 gives p_b, per sRGB channel. round() of a double
-- rounds halves to even, as Python's round() and the TypeScript port do.
create function weft.theme_mix(p_a text, p_b text, p_t double precision) returns text
  language sql immutable strict parallel safe set search_path = ''
  as $$
    select '#' || string_agg(
      upper(lpad(to_hex(round(c.x::float8 + (c.y - c.x)::float8 * p_t)::integer), 2, '0')), ''
      order by c.i)
      from (select i, ('x' || substr(p_a, i, 2))::bit(8)::integer as x,
                      ('x' || substr(p_b, i, 2))::bit(8)::integer as y
              from unnest(array[2, 4, 6]) as i) c
  $$;

-- Whether colour p_c, as token p_token in mode p_mode, reaches every minimum
-- the validator sets it against a background that is not an accent token,
-- and, when p_extra is given, p_minimum against p_extra.
create function weft.theme_passes(
  p_c text, p_token text, p_mode text, p_extra text, p_minimum double precision
) returns boolean
  language sql immutable parallel safe set search_path = ''
  as $$
    select coalesce(bool_and(
             weft.theme_ratio(p_c, case p_mode when 'light' then p.light else p.dark end) >= t.minimum),
             true)
       and (p_extra is null or weft.theme_ratio(p_c, p_extra) >= p_minimum)
      from weft.theme_pairs() t
      join weft.theme_palette() p on p.name = t.bg
     where t.fg = p_token and t.bg not like 'accent/%'
  $$;

-- The first colour from p_base toward p_toward, in 2 % steps, that passes.
create function weft.theme_until(
  p_base text, p_toward text, p_token text, p_mode text, p_extra text, p_minimum double precision
) returns text
  language plpgsql immutable parallel safe set search_path = ''
  as $$
  declare
    c text;
  begin
    for i in 0..50 loop
      c := weft.theme_mix(p_base, p_toward, i::float8 / 50::float8);
      if weft.theme_passes(c, p_token, p_mode, p_extra, p_minimum) then
        return c;
      end if;
    end loop;
    return weft.theme_mix(p_base, p_toward, 1::float8);
  end
  $$;

-- One action colour to the seven accent tokens, {"accent/default": [light,
-- dark], ...}: theme.py's derive(). p_on forces the label colour; null takes
-- white or #1B1B21, whichever contrasts more with the fill.
create function weft.theme_derive(p_accent text, p_on text) returns jsonb
  language plpgsql immutable parallel safe set search_path = ''
  as $$
  declare
    white constant text := '#FFFFFF';
    ink constant text := '#1B1B21';
    black constant text := '#000000';
    modes constant text[] := array['light', 'dark'];
    fill text[] := array[null, null];
    hover text[] := array[null, null];
    pressed text[] := array[null, null];
    soft text[] := array[null, null];
    txt text[] := array[null, null];
    label text[] := array[null, null];
    ring text[] := array[null, null];
    m text;
    d text;
    l text;
    away text;
    lighter text;
  begin
    for i in 1..2 loop
      m := modes[i];
      if m = 'light' then
        d := p_accent;
      else
        d := weft.theme_until(p_accent, white, 'accent/default', 'dark', null, null);
      end if;
      l := coalesce(nullif(p_on, ''),
        case when weft.theme_ratio(white, d) >= weft.theme_ratio(ink, d) then white else ink end);
      away := case when l = white then black else white end;
      if m = 'light' then
        hover[i] := weft.theme_mix(d, away, 0.12::float8);
        pressed[i] := weft.theme_mix(d, away, 0.24::float8);
      else
        lighter := weft.theme_mix(d, white, 0.10::float8);
        if weft.theme_ratio(l, lighter) >= 4.5::float8
           and weft.theme_ratio(l, weft.theme_mix(d, black, 0.10::float8)) >= 4.5::float8 then
          hover[i] := lighter;
          pressed[i] := weft.theme_mix(d, black, 0.10::float8);
        else
          hover[i] := weft.theme_mix(d, away, 0.12::float8);
          pressed[i] := weft.theme_mix(d, away, 0.24::float8);
        end if;
      end if;
      soft[i] := case when m = 'light' then weft.theme_mix(d, white, 0.90::float8)
                      else weft.theme_mix(d, '#16161A', 0.80::float8) end;
      txt[i] := weft.theme_until(d, case when m = 'light' then black else white end,
                                 'accent/text', m, soft[i], 4.5::float8);
      ring[i] := case when weft.theme_passes(d, 'focus/ring', m, null, null) then d else txt[i] end;
      fill[i] := d;
      label[i] := l;
    end loop;
    return jsonb_build_object(
      'accent/default', to_jsonb(fill), 'accent/hover', to_jsonb(hover),
      'accent/pressed', to_jsonb(pressed), 'accent/soft', to_jsonb(soft),
      'accent/text', to_jsonb(txt), 'accent/on', to_jsonb(label), 'focus/ring', to_jsonb(ring));
  end
  $$;

-- The seven accent tokens of a theme (packages/theme, themeTokens): Indigo
-- keeps its hand-tuned values unless its label is forced dark; every other
-- colour gets the derived ones. p_label is auto, white or dark.
create function weft.theme_tokens(p_accent text, p_label text) returns jsonb
  language sql immutable parallel safe set search_path = ''
  as $$
    select case
      when p_accent = '#4F5BD5' and p_label <> 'dark' then
        (select jsonb_object_agg(p.name, jsonb_build_array(p.light, p.dark))
           from weft.theme_palette() p
          where p.name like 'accent/%' or p.name = 'focus/ring')
      else weft.theme_derive(p_accent,
        case p_label when 'white' then '#FFFFFF' when 'dark' then '#1B1B21' end)
    end
  $$;

-- The one validator: how many of the checked pairs fail, in light and dark,
-- with the theme's accent tokens in place of the defaults. 0 means the theme
-- may be applied. A colour that is not "#RRGGBB" in capitals, or a label that
-- is not auto, white or dark, answers -1, so a check constraint refuses it.
create function weft.theme_failure_count(p_accent text, p_label text) returns integer
  language plpgsql immutable parallel safe set search_path = ''
  as $$
  declare
    tokens jsonb;
    failed integer;
  begin
    if p_accent is null or p_label is null or p_accent !~ '^#[0-9A-F]{6}$'
       or p_label not in ('auto', 'white', 'dark') then
      return -1;
    end if;
    tokens := weft.theme_tokens(p_accent, p_label);
    with colours as (
      select p.name, coalesce(tokens->p.name->>0, p.light) as light,
             coalesce(tokens->p.name->>1, p.dark) as dark
        from weft.theme_palette() p
    )
    select count(*)::integer into failed
      from weft.theme_pairs() t
      join colours f on f.name = t.fg
      join colours b on b.name = t.bg
     cross join (values ('light'), ('dark')) as m (mode)
     where weft.theme_ratio(case m.mode when 'light' then f.light else f.dark end,
                            case m.mode when 'light' then b.light else b.dark end) < t.minimum;
    return failed;
  end
  $$;

revoke all on function weft.theme_palette(), weft.theme_pairs(), weft.theme_channel(integer),
  weft.theme_luminance(text), weft.theme_ratio(text, text), weft.theme_mix(text, text, double precision),
  weft.theme_passes(text, text, text, text, double precision),
  weft.theme_until(text, text, text, text, text, double precision), weft.theme_derive(text, text),
  weft.theme_tokens(text, text), weft.theme_failure_count(text, text) from public;

-- 2. The company theme. The settings and their keys are those of
-- packages/theme (company.ts); every one is checked here as well.
create table weft.company_themes (
  company_id uuid not null references weft.companies (id),
  id uuid not null default pg_catalog.gen_random_uuid() primary key,
  accent text not null,
  label text not null,
  font text not null,
  size text not null,
  radius integer not null,
  -- Renewed by every change: a change names the revision it was made from.
  revision uuid not null default pg_catalog.gen_random_uuid(),
  updated_at timestamptz not null default pg_catalog.statement_timestamp(),
  updated_by uuid not null references weft_auth.users (id),
  constraint company_themes_company_id_id_key unique (company_id, id),
  constraint company_themes_company unique (company_id),
  constraint company_themes_accent check (accent ~ '^#[0-9A-F]{6}$'),
  constraint company_themes_label check (label in ('auto', 'white', 'dark')),
  constraint company_themes_font check (font in ('inter', 'geist', 'ibm-plex-sans', 'nunito')),
  constraint company_themes_size check (size in ('compact', 'normal', 'large')),
  constraint company_themes_radius check (radius between 0 and 14),
  constraint company_themes_contrast check (weft.theme_failure_count(accent, label) = 0)
);
alter table weft.company_themes enable row level security;
alter table weft.company_themes force row level security;
create policy company_themes_tenant on weft.company_themes
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- The theme of company p_company as [accent, label, font, size, radius]: its
-- row, or the ready theme Indigo when it has none.
create function weft.company_theme_values(p_company uuid) returns text[]
  language sql stable set search_path = ''
  as $$
    select coalesce(
      (select array[t.accent, t.label, t.font, t.size, t.radius::text]
         from weft.company_themes t where t.company_id = p_company),
      array['#4F5BD5', 'auto', 'inter', 'normal', '6'])
  $$;
revoke all on function weft.company_theme_values(uuid) from public;

-- 3. Each person's own appearance.
create table weft.person_appearance (
  company_id uuid not null references weft.companies (id),
  id uuid not null default pg_catalog.gen_random_uuid() primary key,
  person uuid not null references weft_auth.users (id),
  -- light, dark, or system (follows prefers-color-scheme).
  mode text not null default 'system',
  -- Single-key shortcuts (G C, /, ?) on; modifier shortcuts are always on.
  single_key boolean not null default true,
  updated_at timestamptz not null default pg_catalog.statement_timestamp(),
  constraint person_appearance_company_id_id_key unique (company_id, id),
  constraint person_appearance_person unique (company_id, person),
  constraint person_appearance_mode check (mode in ('light', 'dark', 'system'))
);
alter table weft.person_appearance enable row level security;
alter table weft.person_appearance force row level security;
create policy person_appearance_tenant on weft.person_appearance
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

-- 4. Who changes the theme. The owner reads and updates it; no other ready
-- role does. Everyone sees the theme applied: reading it to draw the pages
-- needs no grant (weft.appearance_for()), but its history and its editor do.
insert into weft_meta.resources (resource) values ('company_theme');
insert into weft_meta.resource_fields (resource, field)
values ('company_theme', 'accent'), ('company_theme', 'label'), ('company_theme', 'font'),
       ('company_theme', 'size'), ('company_theme', 'radius');
insert into weft_meta.ready_role_grants (role_key, resource, operation, fields, scope)
values
  ('owner', 'company_theme', 'read', '{accent,label,font,size,radius}', 'all'),
  ('owner', 'company_theme', 'update', '{accent,label,font,size,radius}', 'all');

-- The companies that exist get the same bundles on their ready owner role,
-- with the policy of the companies not forced for this copy alone.
do $$
declare
  found_setting pg_catalog.text := pg_catalog.current_setting('weft.company_id', true);
  company pg_catalog.uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform pg_catalog.set_config('weft.company_id', company::pg_catalog.text, true);
    insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
    select company, r.id, 'company_theme', o.operation, '{accent,label,font,size,radius}', 'all'
      from weft.roles r
     cross join (values ('read'), ('update')) as o (operation)
     where r.company_id = company and r.ready_key = 'owner'
       and not exists (
         select from weft.role_grants x
          where x.company_id = company and x.role_id = r.id
            and x.resource = 'company_theme' and x.operation = o.operation
       );
  end loop;
  perform pg_catalog.set_config('weft.company_id', coalesce(found_setting, ''), true);
  alter table weft.companies force row level security;
end
$$;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.company_theme.changed', 1, 'company_theme', '{}', 365, 'company_theme', 'update',
   '{accent,label,font,size,radius}', true);

-- Applies a theme to the company of the session, inside its admitted call
-- p_call, whose target is that company. The grant is checked again under the
-- team's lock; a person without it is refused (42501), as is a call whose
-- target is another company. The change is made from revision
-- p_expected_revision of the theme (null: the company has no theme of its
-- own yet); when the theme has changed since, it is refused (WFT01), under
-- the same lock, so the person sees the other change before making theirs. A
-- setting out of range is 22023; a colour whose set fails the validator is
-- 23514, as the check constraint would answer. Answers the theme it replaced
-- and then the theme the write stored, [accent, label, font, size, radius,
-- accent, label, font, size, radius], which the fact of the call keeps as its
-- body: one fact holds both, the second read back from the row written (the
-- inverse applies the first back).
create function weft.company_theme_set(
  p_call uuid, p_expected_revision uuid, p_accent text, p_label text, p_font text, p_size text,
  p_radius integer
) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.team_effect(
      p_call, 'core.company_theme.changed', 'company_theme', weft.require_company());
    person pg_catalog.uuid := weft.require_full_person();
    current_revision pg_catalog.uuid;
    replaced pg_catalog.text[];
    applied pg_catalog.text[];
  begin
    if not weft.grant_covers(person, 'company_theme', 'update', '{accent,label,font,size,radius}',
                             company, null, null) then
      raise exception 'no single bundle of the person''s roles updates the company theme'
        using errcode = '42501';
    end if;
    select t.revision into current_revision
      from weft.company_themes t where t.company_id = company for update;
    if current_revision is distinct from p_expected_revision then
      raise exception 'the company theme changed after this change was made from it'
        using errcode = 'WFT01';
    end if;
    if p_accent is null or p_label is null or p_font is null or p_size is null or p_radius is null
       or p_accent !~ '^#[0-9A-F]{6}$' or p_label not in ('auto', 'white', 'dark')
       or p_font not in ('inter', 'geist', 'ibm-plex-sans', 'nunito')
       or p_size not in ('compact', 'normal', 'large') or p_radius not between 0 and 14 then
      raise exception 'a company theme needs a colour, a label, a font, a size and corners'
        using errcode = '22023';
    end if;
    if weft.theme_failure_count(p_accent, p_label) <> 0 then
      raise exception 'the colour of the theme fails the contrast check' using errcode = '23514';
    end if;
    replaced := weft.company_theme_values(company);
    insert into weft.company_themes as t
      (company_id, accent, label, font, size, radius, revision, updated_at, updated_by)
    values (company, p_accent, p_label, p_font, p_size, p_radius, pg_catalog.gen_random_uuid(),
            pg_catalog.statement_timestamp(), person)
    on conflict (company_id) do update
      set accent = excluded.accent, label = excluded.label, font = excluded.font,
          size = excluded.size, radius = excluded.radius, revision = excluded.revision,
          updated_at = excluded.updated_at, updated_by = excluded.updated_by
    returning array[t.accent, t.label, t.font, t.size, t.radius::pg_catalog.text] into applied;
    update weft.team_effects e set previous = replaced || applied where e.id = p_call;
    return replaced || applied;
  end
  $$;
revoke all on function weft.company_theme_set(uuid, uuid, text, text, text, text, integer) from public;

-- What every page needs to draw itself for the proved person: the company's
-- theme and its revision (null while the company has no theme of its own),
-- their own mode and shortcut switch, and whether they may change the theme
-- (the editor asks it to decide what to show; every change is checked
-- again).
create function weft.appearance_for() returns jsonb
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    me pg_catalog.uuid := weft.require_full_person();
    theme pg_catalog.text[] := weft.company_theme_values(company);
    found_mode pg_catalog.text;
    found_single_key pg_catalog.bool;
    found_revision pg_catalog.uuid;
  begin
    select a.mode, a.single_key into found_mode, found_single_key
      from weft.person_appearance a where a.company_id = company and a.person = me;
    select t.revision into found_revision from weft.company_themes t where t.company_id = company;
    return pg_catalog.jsonb_build_object(
      'theme', pg_catalog.jsonb_build_object(
        'accent', theme[1], 'label', theme[2], 'font', theme[3], 'size', theme[4],
        'radius', theme[5]::pg_catalog.int4),
      'revision', found_revision,
      'mode', coalesce(found_mode, 'system'),
      'singleKey', coalesce(found_single_key, true),
      'canChangeTheme', weft.grant_covers(
        me, 'company_theme', 'update', '{accent,label,font,size,radius}', company, null, null)
    );
  end
  $$;
revoke all on function weft.appearance_for() from public;

-- Saves the person's own mode and shortcut switch. The person is the proved
-- session: there is no way to name someone else, an owner included. A value
-- out of range is 22023.
create function weft.person_appearance_set(p_mode text, p_single_key boolean) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company pg_catalog.uuid := weft.require_company();
    me pg_catalog.uuid := weft.require_full_person();
  begin
    if p_mode is null or p_single_key is null or p_mode not in ('light', 'dark', 'system') then
      raise exception 'an appearance needs a mode and a shortcut switch' using errcode = '22023';
    end if;
    insert into weft.person_appearance (company_id, person, mode, single_key, updated_at)
    values (company, me, p_mode, p_single_key, pg_catalog.statement_timestamp())
    on conflict (company_id, person) do update
      set mode = excluded.mode, single_key = excluded.single_key, updated_at = excluded.updated_at;
  end
  $$;
revoke all on function weft.person_appearance_set(text, boolean) from public;

-- The record history of S19 shows the theme's changes to who reads the theme.
create or replace function weft.history_record_fields(p_person uuid, p_kind text, p_id uuid, p_merged boolean)
  returns text[] language sql stable set search_path = ''
  as $$
    select coalesce(case p_kind
      when 'record' then weft.contract_fields(p_person,p_kind,p_id)
      when 'record_type' then weft.contract_fields(p_person,p_kind,p_id)
      when 'contact' then (select weft.visible_fields(p_person, 'contact', c.id, array[c.site_id], c.assignee)
        from weft.contacts c where c.id = p_id and (p_merged or c.merged_into is null))
      when 'contact_status' then (select weft.visible_fields(p_person, 'contact_status', s.id, null, null)
        from weft.contact_statuses s where s.id = p_id)
      when 'company_theme' then (select weft.visible_fields(p_person, 'company_theme', c.id, null, null)
        from weft.companies c where c.id = p_id)
    end, '{}')
  $$;

create or replace function weft.history_search_fields(p_person uuid, p_kind text, p_id uuid)
  returns text[] language sql stable set search_path = ''
  as $$
    select case
      when p_kind in ('contact','contact_status','record','record_type','company_theme')
        then weft.history_record_fields(p_person,p_kind,p_id,true)
      when p_kind in ('user','site','role','company','audit_search','contact_custom_type')
        then (select weft.visible_fields(p_person,p_kind,p_id,s.sites,s.assignee)
              from weft.record_scope(p_kind,p_id) s)
      else '{}'
    end
  $$;

-- The fact of a theme change keeps a digest of the theme it applied: undo is
-- offered only while the theme is still that one.
create or replace function weft.capture_history_inverse() returns trigger
  language plpgsql security definer set search_path = ''
  as $$
  declare
    fact weft.audit_facts%rowtype;
    task uuid;
    file_id uuid;
    capability_id uuid;
  begin
    select f.* into fact
      from weft.audit_facts f
     where f.company_id = new.company_id
       and f.id = new.fact_id;
    if fact.action_version = 1 then
      case fact.action_id
        when 'core.contact_status.changed' then
          select weft.history_digest(pg_catalog.jsonb_build_array(s.label, s.colour))
            into new.undo_digest
            from weft.contact_statuses s
           where s.company_id = new.company_id
             and s.id = fact.target_id;
        when 'core.contact.unmerged' then
          new.undo_digest := weft.history_merge_state(
            new.company_id, fact.target_id, (new.body->'previous'->>0)::uuid
          );
        when 'core.contact.task_changed' then
          select h.task_id into task
            from weft.task_changes h
           where h.company_id = new.company_id
             and h.id = new.fact_id;
          if task is not null then
            new.undo_digest := weft.history_task_state(new.company_id, task);
          end if;
        when 'core.contact.file_added', 'core.contact.file_removed', 'core.contact.file_restored' then
          file_id := (new.body->'previous'->>0)::uuid;
          new.undo_digest := weft.history_file_state(new.company_id, file_id);
        when 'core.contact.file_capability_created' then
          capability_id := (new.body->'previous'->>1)::uuid;
          new.undo_digest := weft.history_capability_state(new.company_id, capability_id);
        when 'core.company_theme.changed' then
          new.undo_digest := weft.history_digest(
            pg_catalog.to_jsonb(weft.company_theme_values(new.company_id)));
        else null;
      end case;
    end if;
    return new;
  end
  $$;

-- The colour key of a status badge in the palette of DESIGN.md: grey and
-- orange, the keys before S24b, are gray and amber (0030 moves the stored
-- ones); every other key is itself.
create function weft.contact_status_colour_key(p_colour text) returns text
  language sql immutable set search_path = ''
  as $$
    select case p_colour when 'grey' then 'gray' when 'orange' then 'amber' else p_colour end
  $$;
revoke all on function weft.contact_status_colour_key(text) from public;

-- The key before S24b that became colour key p_colour, or null.
create function weft.contact_status_colour_legacy(p_colour text) returns text
  language sql immutable set search_path = ''
  as $$
    select case p_colour when 'gray' then 'grey' when 'amber' then 'orange' end
  $$;
revoke all on function weft.contact_status_colour_legacy(text) from public;

alter function weft.history_inverse(uuid, weft.audit_facts) rename to history_inverse_s24;

-- Two inverses change here.
--
-- A status change (core.contact_status.changed) keeps a digest of the label
-- and the colour key it stored, grey or orange included. Until 0030 the S24
-- app may still run and the palette still holds grey and orange: the undo is
-- then exactly the one of S24 (history_inverse_s24), which compares the keys
-- as stored and puts back the key as recorded, so the S24 app never receives
-- a key it cannot draw and orange and amber stay two colours. Once 0030 has
-- stored grey and orange as gray and amber and removed them from the palette,
-- the undo is offered while the status still has that label and that colour
-- under either key; it is not offered when it would change nothing, the two
-- keys counting as one colour; and it applies the replaced colour under its
-- key of today.
--
-- The inverse of a theme change applies the theme it replaced, through the
-- same action and the same admission: only while the theme is still the one
-- that change applied, the replaced one differs from it and still passes the
-- validator, and the person reads and updates the theme. It is made from the
-- theme's revision of the moment.
create function weft.history_inverse(p_person uuid, f weft.audit_facts) returns jsonb
  language plpgsql stable set search_path = ''
  as $$
  declare
    ac weft.audit_content%rowtype;
    present pg_catalog.text[];
    before pg_catalog.jsonb;
    revision pg_catalog.uuid;
    status weft.contact_statuses%rowtype;
    legacy pg_catalog.text;
  begin
    if f.id is null
       or f.action_id not in ('core.company_theme.changed', 'core.contact_status.changed') then
      return weft.history_inverse_s24(p_person, f);
    end if;
    if f.outcome <> 'succeeded' or f.action_version <> 1
       or f.retain_until <= pg_catalog.statement_timestamp() then
      return null;
    end if;

    if f.action_id = 'core.contact_status.changed' then
      -- Before 0030: the palette of S24, and its undo.
      if exists (select 1 from weft_meta.contact_status_colours c where c.colour = 'grey') then
        return weft.history_inverse_s24(p_person, f);
      end if;
      if not (weft.history_record_fields(p_person, f.target_kind, f.target_id, false)
              operator(pg_catalog.@>) '{label,colour}'::pg_catalog.text[]) then
        return null;
      end if;
      select a.* into ac
        from weft.audit_content a
       where a.company_id = f.company_id
         and a.fact_id = f.id;
      if ac.id is null or ac.undo_digest is null then
        return null;
      end if;
      select s.* into status from weft.contact_statuses s where s.id = f.target_id;
      legacy := weft.contact_status_colour_legacy(status.colour);
      before := ac.body->'previous';
      if (weft.history_digest(pg_catalog.jsonb_build_array(status.label, status.colour))
            is distinct from ac.undo_digest
          and (legacy is null
               or weft.history_digest(pg_catalog.jsonb_build_array(status.label, legacy))
                    is distinct from ac.undo_digest))
         or pg_catalog.jsonb_build_array(
              coalesce(status.label, ''), weft.contact_status_colour_key(status.colour))
            = pg_catalog.jsonb_build_array(
                before->0, weft.contact_status_colour_key(before->>1)) then
        return null;
      end if;
      perform weft.audit_admitted('user', p_person::pg_catalog.text, 'core.contact_status.changed', 1,
                                  f.target_kind, f.target_id);
      return pg_catalog.jsonb_build_object(
        'source', f.action_id || '@' || f.action_version,
        'action', 'core.contact_status.changed@1',
        'kind', f.target_kind,
        'id', f.target_id,
        'input', pg_catalog.jsonb_build_object(
          'label', nullif(before->>0, ''),
          'colour', weft.contact_status_colour_key(before->>1)));
    end if;

    if f.target_id <> f.company_id then
      return null;
    end if;
    if not (weft.history_record_fields(p_person, 'company_theme', f.target_id, false)
            operator(pg_catalog.@>) '{accent,label,font,size,radius}'::pg_catalog.text[]) then
      return null;
    end if;
    select a.* into ac
      from weft.audit_content a
     where a.company_id = f.company_id
       and a.fact_id = f.id
       and a.expires_at > pg_catalog.statement_timestamp();
    if ac.id is null or ac.undo_digest is null then
      return null;
    end if;
    present := weft.company_theme_values(f.company_id);
    -- The body holds the replaced theme, then the applied one.
    if pg_catalog.jsonb_typeof(ac.body->'previous') is distinct from 'array'
       or pg_catalog.jsonb_array_length(ac.body->'previous') <> 10 then
      return null;
    end if;
    before := pg_catalog.jsonb_build_array(
      ac.body->'previous'->0, ac.body->'previous'->1, ac.body->'previous'->2,
      ac.body->'previous'->3, ac.body->'previous'->4);
    if weft.history_digest(pg_catalog.to_jsonb(present)) <> ac.undo_digest
       or pg_catalog.to_jsonb(present) = before
       or before->>4 !~ '^[0-9]{1,2}$'
       or weft.theme_failure_count(before->>0, before->>1) <> 0 then
      return null;
    end if;
    select t.revision into revision from weft.company_themes t where t.company_id = f.company_id;
    perform weft.audit_admitted('user', p_person::pg_catalog.text, 'core.company_theme.changed', 1,
                                'company_theme', f.target_id);
    return pg_catalog.jsonb_build_object(
      'source', f.action_id || '@' || f.action_version,
      'action', 'core.company_theme.changed@1',
      'kind', 'company_theme',
      'id', f.target_id,
      'input', pg_catalog.jsonb_build_object(
        'expectedRevision', revision,
        'accent', before->>0, 'label', before->>1, 'font', before->>2, 'size', before->>3,
        'radius', (before->>4)::pg_catalog.int4));
  exception when insufficient_privilege then return null;
  end
  $$;
revoke all on function weft.history_inverse(uuid, weft.audit_facts) from public;

-- 5. The palette of the status badges (DESIGN.md, section 10): gray and
-- indigo join it now; 0030 moves the stored grey and orange to gray and amber
-- and removes them. Until then a status keeps the key it is saved with, so
-- the S24 app, which knows only its own keys, reads back what it saved.
insert into weft_meta.contact_status_colours (colour, position)
values ('gray', 9), ('indigo', 10);
