-- SPDX-License-Identifier: AGPL-3.0-only
-- The key of the website of a site, and the contact form of that website. The key is not a
-- person: it can only leave a request here. It reads nothing, and no answer depends on the
-- contacts, because a job looks for the contact later.

-- One key for each site. Only the hash of the key reaches the database: the key is 32 random
-- bytes, so nobody gets it back from its hash. id changes with each new key.
create table weft.web_keys (
  company_id uuid not null references weft.companies,
  id uuid not null default gen_random_uuid(),
  site_id uuid not null,
  digest bytea not null check (octet_length(digest) = 32),
  -- The key before this one, while the owner lets it work.
  old_digest bytea check (octet_length(old_digest) = 32),
  old_until timestamptz,
  active boolean not null default true,
  -- Who receives the new contacts. Without one, the people responsible hear of each request.
  agent uuid references weft_auth.users,
  author uuid not null references weft_auth.users,
  made_at timestamptz not null default clock_timestamp(),
  -- The last use of this key, not of the one before it, so the owner sees when the website has it.
  used_at timestamptz,
  -- The requests that a limit refused on the day of refused_at.
  refused integer not null default 0,
  refused_at timestamptz,
  primary key (company_id, site_id), unique (company_id, id), unique (company_id, digest),
  foreign key (company_id, site_id) references weft.sites (company_id, id),
  check ((old_digest is null) = (old_until is null))
);

-- One row for each request. number is the hash of its number, and content the hash of what it
-- held together with that number, so neither gives a person back. After an erasure only the
-- two hashes, the site and the time stay, and a late repeat brings nobody back.
create table weft.web_requests (
  company_id uuid not null references weft.companies,
  id uuid not null default gen_random_uuid(),
  site_id uuid not null,
  number bytea not null check (octet_length(number) = 32),
  content bytea not null check (octet_length(content) = 32),
  arrived timestamptz not null default clock_timestamp(),
  due timestamptz not null default clock_timestamp(),
  details jsonb check (pg_column_size(details) <= 65536),
  contact uuid,
  -- Nobody was chosen for the contact: true until somebody gives it to a person.
  queued boolean not null default false,
  -- More than one contact of the site had this phone number or email address.
  review boolean not null default false,
  primary key (company_id, id), unique (company_id, number),
  foreign key (company_id, site_id) references weft.sites (company_id, id),
  foreign key (company_id, contact) references weft.contacts (company_id, id),
  check (contact is null or details is not null)
);
create index web_requests_site on weft.web_requests (company_id, site_id, arrived);
create index web_requests_contact on weft.web_requests (company_id, contact) where contact is not null;
create index web_requests_waiting on weft.web_requests (company_id, arrived) where contact is null and details is not null;
do $$
declare tab text;
begin
  foreach tab in array array['web_keys','web_requests'] loop
    execute format('alter table weft.%I enable row level security', tab);
    execute format('alter table weft.%I force row level security', tab);
    execute format('create policy web_company on weft.%I using (company_id = weft.current_company_id())', tab);
  end loop;
end $$;
create trigger rights_guard before insert or update on weft.web_requests
  for each row execute function weft.guard_erased('contact');

insert into weft_meta.actions (action_id, action_version, target_kind, allow_system, keep_days,
  grant_resource, grant_operation, grant_fields, changes_team)
values ('core.site.key_set', 1, 'site', '{}', 365, 'site', 'update', '{name}', true);

-- The notices. They have a limit of their own, so that a flood of requests cannot push every
-- other notice of a person out of the bell.
do $$
declare rule text := pg_get_constraintdef((select oid from pg_constraint
  where conname = 'notifications_kind' and conrelid = 'weft.notifications'::regclass));
begin
  if strpos(rule, '''contact_taken_team''::text') = 0 then raise exception 'missing notice kinds'; end if;
  alter table weft.notifications drop constraint notifications_kind;
  execute 'alter table weft.notifications add constraint notifications_kind '
    || replace(rule, '''contact_taken_team''::text', '''contact_taken_team''::text, ''web_request''::text,
      ''web_queue''::text, ''web_review''::text, ''web_limit''::text');
end $$;
create function weft.web_notice(p_recipient uuid, p_kind text, p_subject uuid) returns void
language plpgsql set search_path = '' as $$
declare company uuid := weft.require_company();
begin
  perform weft.notification_person_lock(company, p_recipient);
  insert into weft.notifications (company_id, id, recipient, kind, subject_id, in_bell, emailed)
    values (company, gen_random_uuid(), p_recipient, p_kind, p_subject, true, false);
  delete from weft.notifications where company_id = company and id in (
    select n.id from weft.notifications n where n.company_id = company and n.recipient = p_recipient
      and n.kind in ('web_request','web_queue','web_review','web_limit')
    order by n.created_at desc, n.id desc offset 50);
  delete from weft.notifications where company_id = company and id in (
    select n.id from weft.notifications n where n.company_id = company and n.recipient = p_recipient
    order by n.created_at desc, n.id desc offset (weft.notification_limits() ->> 'stored')::int);
end $$;
create function weft.web_managers(p_site uuid) returns setof uuid language sql stable set search_path = '' as $$
  select u.id from weft_auth.users u where u.deactivated_at is null and weft.meta_manager(u.id, p_site) order by u.id
$$;

alter function weft.notification_visible(uuid,weft.notifications) rename to notification_visible_before_web;
create function weft.notification_visible(p_person uuid, p_notification weft.notifications)
returns boolean language sql stable set search_path = '' as $$
  select case when p_notification.kind = 'web_limit' then p_notification.recipient = p_person
      and weft.meta_manager(p_person, p_notification.subject_id)
    when p_notification.kind in ('web_request','web_queue','web_review') then p_notification.recipient = p_person
      and exists (select from weft.web_requests w
        join weft.contacts c on c.company_id = w.company_id and c.id = weft.meta_contact(w.contact, w.site_id)
        where w.company_id = p_notification.company_id and w.id = p_notification.subject_id
          and weft.meta_can_read(p_person, c.id)
          and case p_notification.kind when 'web_request' then c.assignee = p_person
            when 'web_queue' then w.queued and weft.meta_manager(p_person, w.site_id)
            else w.review and weft.sales_owner(p_person) end)
    else weft.notification_visible_before_web(p_person, p_notification) end
$$;
alter function weft.notification_view(uuid,weft.notifications) rename to notification_view_before_web;
create function weft.notification_view(p_person uuid, p_notification weft.notifications)
returns jsonb language sql stable set search_path = '' as $$
  select case when p_notification.kind in ('web_request','web_queue','web_review','web_limit') then
    jsonb_build_object('id', p_notification.id, 'kind', p_notification.kind,
      'createdAt', p_notification.created_at, 'read', p_notification.read_at is not null)
  else weft.notification_view_before_web(p_person, p_notification) end
  where weft.notification_visible(p_person, p_notification)
$$;
alter function weft.notification_open(uuid) rename to notification_open_before_web;
revoke all on function weft.notification_open_before_web(uuid) from public, weft_business;
create function weft.notification_open(p_id uuid) returns uuid
language plpgsql security definer set search_path = '' as $$
declare person uuid := weft.require_web_credential(); found_contact uuid;
begin
  update weft.notifications n set read_at = coalesce(n.read_at, statement_timestamp())
    from weft.web_requests w
    where n.company_id = weft.require_company() and n.id = $1 and n.kind in ('web_request','web_queue','web_review')
      and w.company_id = n.company_id and w.id = n.subject_id and weft.notification_visible(person, n)
    returning weft.meta_contact(w.contact, w.site_id) into found_contact;
  return coalesce(found_contact, weft.notification_open_before_web($1));
end $$;

-- What the website sends. Without a number it only says whether the key opens, so that nobody
-- else makes the server read a body. Null is every key that does not open: unknown, replaced
-- or switched off. The other answers depend on what this website sent before, never on the
-- contacts. The row of the key puts the requests of a site one after the other, and a key
-- replaced in the meantime does not open.
create function weft.web_receive(p_key bytea, p_number uuid, p_content bytea, p_details jsonb) returns text
language plpgsql security definer set search_path = '' as $$
declare
  company uuid := weft.require_company();
  k weft.web_keys;
  mark bytea;
  seen bytea;
  answer text;
  person uuid;
  today timestamptz;
begin
  if p_number is null then
    return (select 'open' from weft.web_keys x where x.company_id = company and x.active
      and (x.digest = p_key or x.old_digest = p_key and x.old_until > clock_timestamp()));
  end if;
  select * into k from weft.web_keys x where x.company_id = company and x.active
    and (x.digest = p_key or x.old_digest = p_key and x.old_until > clock_timestamp()) for update;
  if not found then return null; end if;
  -- At most one write a minute, so repeats do not fill the disk.
  if k.digest = p_key and (k.used_at is null or k.used_at < clock_timestamp() - interval '1 minute') then
    update weft.web_keys x set used_at = clock_timestamp() where x.company_id = company and x.site_id = k.site_id;
  end if;
  mark := sha256(convert_to(company || ':web:' || k.site_id || ':' || p_number, 'UTF8'));
  select w.content into seen from weft.web_requests w where w.company_id = company and w.number = mark;
  if found then return case when seen = p_content then 'received' else 'different' end; end if;

  select case
      when count(*) >= 300 then 'day'
      when count(*) filter (where weft.duplicate_phone_key(w.details ->> 'phone') = weft.duplicate_phone_key(p_details ->> 'phone')) >= 5 then 'day'
      when count(*) filter (where w.details ->> 'email' = p_details ->> 'email') >= 5 then 'day'
      when count(*) filter (where w.arrived > clock_timestamp() - interval '1 minute') >= 20 then 'minute' end
    into answer from weft.web_requests w
    where w.company_id = company and w.site_id = k.site_id and w.arrived > clock_timestamp() - interval '24 hours';
  if answer is null then
    insert into weft.web_requests (company_id, site_id, number, content, details)
      values (company, k.site_id, mark, p_content, p_details);
    return 'received';
  end if;
  today := weft.web_today(k.site_id);
  if k.refused_at is null or k.refused_at < today then
    update weft.web_keys x set refused = 1, refused_at = clock_timestamp() where x.company_id = company and x.site_id = k.site_id;
    for person in select weft.web_managers(k.site_id) loop
      perform weft.web_notice(person, 'web_limit', k.site_id);
    end loop;
  elsif k.refused < 1000 then
    update weft.web_keys x set refused = x.refused + 1 where x.company_id = company and x.site_id = k.site_id;
  end if;
  return answer;
end $$;
-- When the day of the site started.
create function weft.web_today(p_site uuid) returns timestamptz language sql stable set search_path = '' as $$
  select date_trunc('day', clock_timestamp(), coalesce(s.time_zone, c.time_zone))
    from weft.sites s join weft.companies c on c.id = s.company_id
    where s.company_id = weft.require_company() and s.id = p_site
$$;

-- Gives a request its contact, under the lock of the team. One contact of the site with the
-- phone number or the email address: the request goes on it and nothing on the contact changes.
-- None: a new contact. Several: a new contact, and the owners look at it. False: no active
-- owner of the site can keep a new contact, so the request waits.
create function weft.web_deliver(r weft.web_requests) returns boolean
language plpgsql set search_path = '' as $$
declare
  k weft.web_keys; holder uuid; matches uuid[]; target uuid; agent uuid; person uuid;
begin
  -- web_job has this lock already. It is here too, so that no caller can lock a contact before the team.
  perform weft.lock_team(r.company_id);
  select * into k from weft.web_keys x where x.company_id = r.company_id and x.site_id = r.site_id;
  select u.id into holder from weft_auth.users u where u.deactivated_at is null and weft.sales_owner(u.id)
    and r.site_id = any(weft.person_sites(u.id)) order by (u.id = k.author) desc, u.id limit 1;
  if holder is null then return false; end if;
  matches := array(select c.id from weft.contacts c where c.company_id = r.company_id and c.site_id = r.site_id
    and c.erased_at is null and c.merged_into is null and exists (select from weft.contact_channels h
      where h.company_id = c.company_id and h.contact_id = c.id and case h.kind
        when 'phone' then weft.duplicate_phone_key(h.value) = weft.duplicate_phone_key(r.details ->> 'phone')
        else h.value = r.details ->> 'email' end));
  if cardinality(matches) = 1 then
    target := matches[1];
    select c.assignee into agent from weft.contacts c where c.company_id = r.company_id and c.id = target for update;
    if not weft.meta_can_read(agent, target) then agent := null; end if;
  else
    agent := k.agent;
  end if;
  if weft.meta_agent(agent, r.site_id) is not true then agent := null; end if;
  if target is null then
    target := gen_random_uuid();
    insert into weft.contacts (company_id, id, kind, name, source, site_id, assignee, created_by)
      values (r.company_id, target, 'person', r.details ->> 'name', 'website', r.site_id, coalesce(agent, holder), holder);
    insert into weft.contact_channels (company_id, contact_id, kind, value)
      select r.company_id, target, x, r.details ->> x from unnest(array['email','phone']) x where r.details ->> x is not null;
  end if;
  update weft.web_requests w set contact = target, queued = agent is null, review = cardinality(matches) > 1
    where w.company_id = r.company_id and w.id = r.id;
  if agent is not null then perform weft.web_notice(agent, 'web_request', r.id);
  else
    for person in select weft.web_managers(r.site_id) loop perform weft.web_notice(person, 'web_queue', r.id); end loop;
  end if;
  if cardinality(matches) > 1 then
    for person in select m from weft.web_managers(r.site_id) m where weft.sales_owner(m) loop
      perform weft.web_notice(person, 'web_review', r.id);
    end loop;
  end if;
  return true;
end $$;

-- The worker: the oldest request first. One that cannot have its contact now tries again in
-- five minutes and does not stop the others. Settings says since when the oldest waits.
create function weft.web_job() returns boolean language plpgsql security definer set search_path = '' as $$
declare company uuid := weft.require_company(); r weft.web_requests; done boolean;
begin
  if not exists (select from weft.web_requests w where w.company_id = company and w.contact is null
    and w.details is not null and w.due <= clock_timestamp()) then return false; end if;
  perform weft.lock_team(company);
  select * into r from weft.web_requests w where w.company_id = company and w.contact is null
    and w.details is not null and w.due <= clock_timestamp() order by w.arrived, w.id limit 1 for update;
  if not found then return false; end if;
  begin
    done := weft.web_deliver(r);
  exception when others then
    -- The code only: the message can hold what the visitor wrote.
    raise warning 'a request of a website waits: %', sqlstate;
    done := false;
  end;
  if not done then
    update weft.web_requests w set due = clock_timestamp() + interval '5 minutes' where w.company_id = company and w.id = r.id;
  end if;
  return true;
end $$;

-- The key of each site that the person may change, without the key and without its hash.
create function weft.site_keys_for() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare company uuid := weft.require_company(); viewer uuid := weft.require_full_person();
begin
  return coalesce((select jsonb_agg(jsonb_build_object('id', s.id, 'zone', coalesce(s.time_zone, c.time_zone),
      'key', (select jsonb_build_object('id', k.id, 'active', k.active, 'madeAt', k.made_at, 'usedAt', k.used_at,
          'agent', k.agent, 'oldUntil', case when k.old_until > clock_timestamp() then k.old_until end,
          'refused', case when k.refused_at >= weft.web_today(s.id) then k.refused else 0 end)
        from weft.web_keys k where k.company_id = company and k.site_id = s.id),
      'today', (select count(*) from weft.web_requests w where w.company_id = company and w.site_id = s.id
        and w.arrived >= weft.web_today(s.id)),
      'waiting', (select min(w.arrived) from weft.web_requests w where w.company_id = company and w.site_id = s.id
        and w.contact is null and w.details is not null and w.arrived < clock_timestamp() - interval '2 minutes'),
      'people', coalesce((select jsonb_agg(jsonb_build_object('id', u.id, 'name', n.name) order by n.name, u.id)
        from weft_auth.users u cross join lateral (select weft.person_name_for(viewer, u.id) as name) n
        where u.deactivated_at is null and weft.meta_agent(u.id, s.id)), '[]')) order by s.name, s.id)
    from weft.sites s join weft.companies c on c.id = s.company_id
    where s.company_id = company
      and weft.grant_covers(viewer, 'site', 'update', '{name}', s.id, array[s.id], null)), '[]');
end $$;

-- Makes a key, switches it on or off, or chooses who receives the new contacts. p_data.seen is
-- the key that the person saw: when it is no longer that one, nothing changes (WFK01). The
-- fact keeps what was done, never the key or its hash.
create function weft.team_set_site_key(p_call uuid, p_site uuid, p_data jsonb) returns text[]
language plpgsql volatile security definer set search_path = '' as $$
declare
  company uuid := weft.team_effect(p_call, 'core.site.key_set', 'site', p_site);
  op text := p_data ->> 'op';
  grace integer := coalesce((p_data ->> 'grace')::integer, 0);
  chosen uuid := (p_data ->> 'agent')::uuid;
  k weft.web_keys;
  kept text[];
begin
  select * into k from weft.web_keys x where x.company_id = company and x.site_id = p_site for update;
  if k.id is distinct from (p_data ->> 'seen')::uuid then
    raise exception 'the key changed after this change was made from it' using errcode = 'WFK01';
  end if;
  if op = 'new' then
    if grace not in (0, 1, 24) then raise exception 'invalid grace' using errcode = '22023'; end if;
    insert into weft.web_keys as x (company_id, site_id, digest, author)
      values (company, p_site, decode(p_data ->> 'digest', 'hex'), weft.require_person())
      on conflict (company_id, site_id) do update set id = gen_random_uuid(), digest = excluded.digest,
        old_digest = case when grace > 0 and x.active then x.digest end,
        old_until = case when grace > 0 and x.active then clock_timestamp() + make_interval(hours => grace) end,
        active = true, author = excluded.author, made_at = clock_timestamp(), used_at = null;
    kept := array[op, grace::text];
  elsif op in ('on', 'off') and k.id is not null then
    update weft.web_keys x set active = op = 'on', old_digest = null, old_until = null
      where x.company_id = company and x.site_id = p_site;
    kept := array[op];
  elsif op = 'agent' and k.id is not null then
    if chosen is not null and weft.meta_agent(chosen, p_site) is not true then
      raise exception 'the person does not receive contacts here' using errcode = 'WFK01';
    end if;
    update weft.web_keys x set agent = chosen where x.company_id = company and x.site_id = p_site;
    kept := array[op, coalesce(k.agent::text, ''), coalesce(chosen::text, '')];
  else raise exception 'unknown change' using errcode = '22023';
  end if;
  update weft.team_effects e set previous = kept where e.id = p_call;
  return kept;
end $$;

-- The requests of a contact and of the contacts merged into it, newest first, for the people
-- who read everything that a request can hold.
create function weft.web_requests_for(p_contact uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare company uuid := weft.require_company(); viewer uuid := weft.require_web_credential();
begin
  if not weft.meta_can_read(viewer, p_contact) then return '[]'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('id', w.id, 'at', w.arrived, 'details', w.details)
      order by w.arrived desc, w.id)
    from (select x.* from weft.web_requests x where x.company_id = company and x.contact = any(weft.purpose_tree(p_contact))
      and x.site_id = any(weft.person_sites(viewer)) order by x.arrived desc, x.id limit 50) w), '[]');
end $$;

revoke all on function weft.web_notice(uuid,text,uuid), weft.web_managers(uuid), weft.web_today(uuid),
  weft.web_deliver(weft.web_requests), weft.notification_visible(uuid,weft.notifications),
  weft.notification_view(uuid,weft.notifications), weft.notification_open(uuid),
  weft.web_receive(bytea,uuid,bytea,jsonb), weft.web_job(), weft.site_keys_for(),
  weft.team_set_site_key(uuid,uuid,jsonb), weft.web_requests_for(uuid) from public;
grant execute on function weft.notification_open(uuid), weft.web_receive(bytea,uuid,bytea,jsonb),
  weft.site_keys_for(), weft.team_set_site_key(uuid,uuid,jsonb), weft.web_requests_for(uuid) to weft_business;
grant execute on function weft.web_job() to weft_jobs;

-- The export, the erasure and the hand-over of a contact include the requests.
do $patch$
declare f record; body text;
begin
  for f in select * from (values
    ('person_request(uuid,text)', $x$'mailOppositions',array($x$, $x$'webRequests',array(
      select jsonb_build_object('at',w.arrived,'site',(select s.name from weft.sites s where s.id=w.site_id),'request',w.details)
      from weft.web_requests w where w.company_id=tenant and w.contact=any(visible)
        and w.site_id=any(weft.person_sites(viewer))
        and array['name','email','phone','source','address','notes'] <@ fields order by w.arrived,w.id),
    'mailOppositions',array($x$),
    -- Also a request that still waits for its contact, when it has a number or an address of
    -- this person: the worker would bring them back.
    ('erase_subject_before_purpose(uuid)', 'perform weft.erase_calendar(p_subject);', $x$perform weft.erase_calendar(p_subject);
  delete from weft.notifications n using weft.web_requests w where n.company_id=tenant and w.company_id=tenant
    and n.kind in ('web_request','web_queue','web_review') and n.subject_id=w.id and w.contact=p_subject;
  update weft.web_requests w set details=null,contact=null,queued=false,review=false where w.company_id=tenant
    and (w.contact=p_subject or w.contact is null and w.details is not null and exists(
      select from weft.contact_channels h join weft.contacts c on c.company_id=h.company_id and c.id=h.contact_id
      where h.company_id=tenant and h.contact_id=p_subject and c.site_id=w.site_id and case h.kind
        when 'phone' then weft.duplicate_phone_key(h.value)=weft.duplicate_phone_key(w.details->>'phone')
        else h.value=w.details->>'email' end));$x$),
    ('contact_handover_move(uuid,uuid,uuid,uuid,text,text[])', 'update weft.meta_requests set queued=false',
      $x$update weft.web_requests set queued=false
    where company_id=company and queued and weft.meta_contact(contact,site_id)=p_contact;
  update weft.meta_requests set queued=false$x$)
  ) v(name, needle, replacement) loop
    body := pg_get_functiondef(('weft.' || f.name)::regprocedure);
    if (length(body) - length(replace(body, f.needle, ''))) / length(f.needle) <> 1 then
      raise exception 'Unexpected text in %', f.name; end if;
    execute replace(body, f.needle, f.replacement);
  end loop;
end $patch$;
