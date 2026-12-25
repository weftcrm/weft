-- SPDX-License-Identifier: AGPL-3.0-only
-- A call or an appointment can belong to a colleague of the shop, and the Agenda can show the
-- work of the whole shop. No row is readable that was not readable before: the reads ask for more
-- people, and the rights on each contact decide as they did.

-- The shops whose Agenda a person may open.
create function weft.agenda_shop_open(p_person uuid,p_site uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.sites s,lateral(select weft.activity_read_scopes(p_person) as scopes) r
    where s.company_id=weft.require_company() and s.id=p_site and ('all'=any(r.scopes)
      or cardinality(r.scopes)>0 and s.id=any(weft.person_sites(p_person))))
$$;

create function weft.agenda_shops() returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('id',s.id,'name',s.name) order by s.name,s.id),'[]')
  from (select x.id,case when 'name'=any(weft.visible_fields(me.person,'site',x.id,array[x.id],null)) then x.name end as name
    from (select weft.require_company() as company,weft.require_full_person() as person) me
      join weft.sites x on x.company_id=me.company and weft.agenda_shop_open(me.person,x.id)) s
$$;

-- Whose work the Agenda looks for: the reader's own, or everybody's in one shop. A person who
-- left still has work there that somebody must see.
create function weft.agenda_people(p_person uuid,p_site uuid) returns uuid[]
language plpgsql stable set search_path='' as $$
begin
  if p_site is null then return array[p_person]; end if;
  if weft.agenda_shop_open(p_person,p_site) is not true then
    raise exception 'shop denied' using errcode='42501';
  end if;
  return array(select u.id from weft_auth.users u);
end $$;

create function weft.agenda_shop_today(p_company uuid,p_person uuid,p_site uuid) returns date
language sql stable set search_path='' as $$
  select coalesce((select (statement_timestamp() at time zone coalesce(s.time_zone,c.time_zone))::date
      from weft.sites s join weft.companies c on c.id=s.company_id where s.company_id=p_company and s.id=p_site),
    weft.agenda_today(p_company,p_person,statement_timestamp()))
$$;

-- Who can follow a call or an appointment: the person who writes, or an active colleague of the
-- shop whose name they read and who reads this appointment.
create function weft.appointment_receiver_allowed(p_person uuid,p_receiver uuid,a weft.activities) returns boolean
language sql stable set search_path='' as $$
  select p_receiver=p_person or weft.activity_assignee_allowed(p_person,p_receiver)
    and exists(select from weft.contacts c where c.company_id=a.company_id and c.id=a.contact_id
      and c.site_id=any(weft.person_sites(p_receiver))
      and 'activities'=any(weft.visible_fields(p_receiver,'contact',c.id,array[c.site_id],c.assignee)))
    and weft.activity_origin_visible(p_receiver,a)
$$;

-- The same people for the choice on the page, with one read of the team for all the contacts.
-- "left" says that a colleague whose name the reader knows is not there.
create function weft.appointment_people(p_person uuid,p_contacts uuid[]) returns table(contact uuid,people jsonb,left_out boolean)
language sql stable set search_path='' as $$
  with team as materialized (
    select u.id,u.name,weft.activity_read_scopes(u.id) as scopes,weft.person_sites(u.id) as sites
      from weft_auth.users u where u.id<>p_person and u.deactivated_at is null
        and weft.person_name_for(p_person,u.id) is not null)
  select c.id,jsonb_build_array(jsonb_build_object('id',p_person,'name',weft.person_name_for(p_person,p_person)))
      ||coalesce(k.people,'[]'),coalesce(k.left_out,false)
  from weft.contacts c cross join lateral (
    select jsonb_agg(jsonb_build_object('id',m.id,'name',m.name) order by lower(m.name),m.id) filter(where m.reads) as people,
      bool_or(not m.reads) as left_out
    from (select t.id,t.name,weft.activity_scope_allows(t.id,t.scopes,t.sites,r.own_within_sites,c) as reads
      from team t join weft_meta.resources r on r.resource='contact' where c.site_id=any(t.sites)) m) k
  where c.company_id=weft.require_company() and c.id=any(p_contacts)
$$;

do $$
declare c record; body text;
begin
  -- The same function with one more argument, beside the one of before: a process that does not
  -- know this migration, or a database that does not have it, keeps the name that it knows.
  for c in select * from(values
    ('agenda_overdue()','weft.agenda_overdue()','weft.agenda_overdue(p_site uuid)'),
    ('agenda_days(date,date,boolean)','p_visits boolean)','p_visits boolean, p_site uuid)'),
    ('after_sales_day(date)','p_day date)
 RETURNS TABLE(id uuid, name text, local_time text)','p_day date, p_site uuid)
 RETURNS TABLE(id uuid, name text, local_time text, colleague text)'),
    ('contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text)','p_outcome text)','p_outcome text, p_assignee uuid)')
  ) x(fn,was,now) loop
    body:=pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if length(body)-length(replace(body,c.was,''))<>length(c.was) then
      raise exception 'unexpected definition of %: %',c.fn,c.was;
    end if;
    execute replace(body,c.was,c.now);
  end loop;

  for c in select * from(values
    ('agenda_overdue(uuid)','today pg_catalog.date := weft.agenda_today(company, person, statement_timestamp());',
      'people pg_catalog.uuid[] := weft.agenda_people(person, p_site);
    today pg_catalog.date := weft.agenda_shop_today(company, person, p_site);'),
    ('agenda_overdue(uuid)','a.assignee = person','a.assignee = any (people)'),
    ('agenda_overdue(uuid)','c.id = t.contact_id and c.merged_into is null','c.id = t.contact_id and c.merged_into is null
               and (p_site is null or c.site_id = p_site)'),
    ('agenda_days(date,date,boolean,uuid)','from weft_meta.resources r where r.resource = ''contact'');','from weft_meta.resources r where r.resource = ''contact'');
    people pg_catalog.uuid[] := weft.agenda_people(person, p_site);'),
    ('agenda_days(date,date,boolean,uuid)','a.assignee = person','a.assignee = any (people)'),
    ('agenda_days(date,date,boolean,uuid)','v.assignee = person','(case when p_site is null then v.assignee = person else v.site_id = p_site end)'),
    -- Each contact once, and not once for each entry: a colleague of the shop can have many.
    ('agenda_days(date,date,boolean,uuid)','), visits as materialized (','), reached as materialized (
        select c as contact, c.id
          from (select distinct e.contact_id as id from entries e) k
          join lateral (
            select c.* from weft.contacts c
             where c.company_id = company and c.id = k.id and c.merged_into is null
               and (p_site is null or c.site_id = p_site)
               and weft.activity_scope_allows(person, scopes, sites, within_sites, c)
             offset 0
          ) c on true
      ), visits as materialized ('),
    ('agenda_days(date,date,boolean,uuid)','from entries e
            join lateral (
              select c.* from weft.contacts c
               where c.company_id = company and c.id = e.contact_id and c.merged_into is null
                 and weft.activity_scope_allows(person, scopes, sites, within_sites, c)
               offset 0
            ) c on true','from entries e
            join lateral (select (r.contact).* from reached r where r.id = e.contact_id offset 0) c on true'),
    ('after_sales_day(date,uuid)','begin
','begin
  perform weft.agenda_people(viewer,p_site);
'),
    ('after_sales_day(date,uuid)','''HH24:MI'')','''HH24:MI''),
      case when p_site is not null then weft.person_name_for(viewer,a.assignee) end'),
    ('after_sales_day(date,uuid)','a.assignee=viewer','(case when p_site is null then a.assignee=viewer else a.site_id=p_site end)'),
    -- A colleague in the place of the person who writes. A task keeps its own rule.
    ('contact_add_activity(uuid,uuid,text,text,text,uuid)','if (p_kind = ''task'') is distinct from (p_assignee is not null)
       or not weft.activity_assignee_allowed(person, assignee) then','if p_kind is null or p_kind = ''task''
       and (p_assignee is null or not weft.activity_assignee_allowed(person, assignee)) then'),
    ('contact_add_activity(uuid,uuid,text,text,text,uuid)','    select coalesce(s.time_zone, co.time_zone) into strict zone','    if not weft.activity_assignee_allowed(person, assignee) then
      raise exception ''the colleague cannot follow it'' using errcode = ''55006'';
    end if;
    select coalesce(s.time_zone, co.time_zone) into strict zone'),
    ('contact_add_activity(uuid,uuid,text,text,text,uuid)','assignee, person, instant, local_time, zone);','assignee, person, instant, local_time, zone);
    if p_kind <> ''task'' and weft.appointment_receiver_allowed(person, assignee,
        (select a from weft.activities a where a.company_id = company and a.id = p_call)) is not true then
      raise exception ''the colleague cannot follow it'' using errcode = ''55006'';
    end if;'),
    ('contact_activities_for(uuid,uuid,text)','''assignees'', assignees,','''assignees'', assignees, ''colleagues'', case when can_add then
        (select jsonb_build_object(''people'',p.people,''left'',p.left_out)
          from weft.appointment_people(person,array[p_contact]) p) end,'),
    ('contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)','replacement.scheduled_local:=weft.activity_wall_time(p_local);',
      'replacement.assignee:=coalesce(p_assignee,prior.assignee);
    replacement.scheduled_local:=weft.activity_wall_time(p_local);'),
    ('contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)','  insert into weft.task_changes(',
      '  if replacement.assignee<>prior.assignee and (case when p_operation=''undo''
      then weft.activity_assignee_allowed(person,replacement.assignee)
      else weft.appointment_receiver_allowed(person,replacement.assignee,prior) end) is not true then
    raise exception ''the colleague cannot follow it'' using errcode=''55006'';
  end if;
  insert into weft.task_changes('),
    -- The customer hears nothing new when only the colleague changes.
    ('contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)','and m.id=e.web_message and m.delivery_status=''queued'';',
      'and m.id=e.web_message and m.delivery_status=''queued''
      and (replacement.scheduled_at,replacement.outcome_code,replacement.calendar_cancelled)
        is distinct from (prior.scheduled_at,prior.outcome_code,prior.calendar_cancelled);'),
    ('contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)','update weft.activities a set scheduled_local=',
      'update weft.activities a set assignee=replacement.assignee,scheduled_local='),
    ('contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)','perform weft.appointment_calendar(prior,p_operation=''undo'');',
      'perform weft.appointment_calendar(prior,p_operation=''undo'');
  if replacement.assignee<>prior.assignee then perform weft.appointment_calendar(replacement,true); end if;'),
    -- The colleague hears about it as about a task.
    ('activities_notify()','if new.kind=''task'' and (','if ('),
    ('notify_task_assigned(weft.activities,uuid)',' or p_task.kind <> ''task''',''),
    ('notification_task_visible(uuid,weft.activities)',' and p_task.kind = ''task''',''),
    ('task_notification_view(uuid,weft.notifications)','weft.actor_details(p_person,p_notification.actor,p_notification.connection)',
      'weft.actor_details(p_person,p_notification.actor,p_notification.connection)
    || case when p_notification.kind=''task_assigned'' then jsonb_build_object(''activity'',(select a.kind from weft.activities a
      where a.company_id=p_notification.company_id and a.id=p_notification.subject_id)) else ''{}'' end')
  ) x(fn,was,now) loop
    body:=pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if length(body)-length(replace(body,c.was,''))<>length(c.was) then
      raise exception 'unexpected definition of %: %',c.fn,c.was;
    end if;
    execute replace(body,c.was,c.now);
  end loop;
end $$;

-- As agenda_overdue: in the order of time, and the rights only until the page is full. A shop has
-- hundreds of rows in a day, and the rights are the slow part.
create function weft.agenda_for(p_day date,p_after uuid,p_site uuid) returns jsonb
language plpgsql stable security definer set search_path='' set plan_cache_mode='force_custom_plan' as $$
declare
  company uuid:=weft.require_company();
  person uuid:=weft.require_full_person();
  scopes text[]:=weft.activity_read_scopes(person);
  sites uuid[]:=weft.person_sites(person);
  within_sites boolean:=(select r.own_within_sites from weft_meta.resources r where r.resource='contact');
  people uuid[]:=weft.agenda_people(person,p_site);
  day date:=coalesce(p_day,weft.agenda_shop_today(company,person,p_site));
  after_time timestamptz;
begin
  if day<date '1900-01-01' or day>=date '9999-01-01' then
    raise exception 'invalid agenda day' using errcode='22007';
  end if;
  select a.scheduled_at into after_time
    from weft.activities a join weft.contacts c on c.company_id=a.company_id and c.id=a.contact_id
   where weft.activity_live(a) and a.company_id=company and a.id=p_after and a.assignee=any(people)
     and not exists(select from weft.record_subjects rs where rs.company_id=company
       and rs.kind='activity' and rs.record_id=a.id and rs.restricted)
     and a.scheduled_local::date=day and c.merged_into is null and (p_site is null or c.site_id=p_site)
     and 'activities'=any(weft.visible_fields(person,'contact',c.id,array[c.site_id],c.assignee))
     and weft.activity_origin_visible(person,a);
  return (
    with page as materialized (
      select t.a,c as contact,f.fields
        from (
          select a,a.scheduled_at,a.id,a.contact_id,a.origin_id from weft.activities a
           where weft.activity_live(a) and a.company_id=company and a.assignee=any(people)
             and a.scheduled_local::date=day
             and not exists(select from weft.record_subjects rs where rs.company_id=company
               and rs.kind='activity' and rs.record_id=a.id and rs.restricted)
             and (after_time is null or (a.scheduled_at,a.id)>(after_time,p_after))
           order by a.scheduled_at,a.id offset 0
        ) t
        -- Resolve the one contact of each dated assignment by id. Do not let a hash join scan the
        -- company's contact table for this day.
        join lateral (
          select c.* from weft.contacts c
           where c.company_id=company and c.id=t.contact_id and c.merged_into is null
             and (p_site is null or c.site_id=p_site)
             and weft.activity_scope_allows(person,scopes,sites,within_sites,c)
           offset 0
        ) c on true
        left join lateral (
          select o.* from weft.contacts o
           where t.origin_id<>t.contact_id and o.company_id=company and o.id=t.origin_id
             and weft.activity_scope_allows(person,scopes,sites,within_sites,o)
           offset 0
        ) origin on true
        join lateral (
          select weft.visible_fields(person,'contact',c.id,array[c.site_id],c.assignee) as fields
           where t.origin_id=t.contact_id or origin.id is not null
           offset 0
        ) f on 'activities'=any(f.fields)
       -- An entry written on this contact and about nobody else has nothing more to check.
       where case when t.origin_id=t.contact_id and not exists(select from weft.record_subjects rs
                    where rs.company_id=company and rs.kind='activity' and rs.record_id=t.id and rs.ended_at is null)
                  then true else weft.activity_origin_visible(person,t.a) end
       order by t.scheduled_at,t.id limit 51
    ), shown as (
      select p.* from page p order by (p.a).scheduled_at,(p.a).id limit 50
    )
    select jsonb_build_object('day',to_char(day,'YYYY-MM-DD'),
      'rows',coalesce((select jsonb_agg(weft.activity_projection(s.a,person,
        case when 'name'=any(s.fields) then (s.contact).name end) order by (s.a).scheduled_at,(s.a).id) from shown s),'[]'),
      'next',case when (select count(*) from page)>50 then
        (select (s.a).id from shown s order by (s.a).scheduled_at desc,(s.a).id desc limit 1) end));
end $$;

-- One text for each: the functions of before ask the new ones for the reader's own work, and for
-- an appointment that stays with who follows it.
create or replace function weft.agenda_for(p_day date,p_after uuid) returns jsonb
language sql stable security definer set search_path='' as $$ select weft.agenda_for(p_day,p_after,null) $$;
create or replace function weft.agenda_overdue() returns jsonb
language sql stable security definer set search_path='' as $$ select weft.agenda_overdue(null) $$;
create or replace function weft.agenda_days(p_from date,p_to date,p_visits boolean) returns date[]
language sql stable security definer set search_path='' as $$ select weft.agenda_days(p_from,p_to,p_visits,null) $$;
create or replace function weft.after_sales_day(p_day date) returns table(id uuid,name text,local_time text)
language sql stable security definer set search_path='' as $$ select d.id,d.name,d.local_time from weft.after_sales_day(p_day,null) d $$;
create or replace function weft.contact_change_appointment(p_call uuid,p_contact uuid,p_operation text,p_activity uuid,
  p_revision uuid,p_local text,p_outcome text) returns text[]
language sql security definer set search_path='' as $$
  select weft.contact_change_appointment(p_call,p_contact,p_operation,p_activity,p_revision,p_local,p_outcome,null)
$$;

-- As in 0154, and who can follow each one that is still open.
create or replace function weft.appointment_changes_for(p_ids uuid[]) returns jsonb
language sql stable security definer set search_path='' as $$
  with me as materialized (select weft.require_company() as company,weft.require_full_person() as person),
  wanted as materialized (
    select a,a.outcome_code is null and not a.calendar_cancelled as open from me join weft.activities a on a.company_id=me.company
     where a.id=any(p_ids[1:200]) and a.kind in('call','meeting')),
  contacts as materialized (
    select c.id from me join weft.contacts c on c.company_id=me.company
     where c.id in(select (w.a).contact_id from wanted w) and c.merged_into is null and c.erased_at is null
       and 'activities'=any(weft.visible_fields(me.person,'contact',c.id,array[c.site_id],c.assignee))
       and weft.grant_covers(me.person,'contact','update','{activities}',c.id,array[c.site_id],c.assignee)),
  born as materialized (
    select distinct k.person,l.value->>'item' as item from me join weft.calendar_accounts k on k.company_id=me.company
      cross join lateral jsonb_each(k.links) l
     where k.sealed is not null and l.value->>'item'=any(select (w.a).id::text from wanted w)
       and (l.value->>'external')::boolean),
  team as materialized (
    select p.* from me cross join lateral weft.appointment_people(me.person,array(select c.id from contacts c)) p)
  select coalesce(jsonb_object_agg((w.a).id,jsonb_strip_nulls(jsonb_build_object(
    'undo',case when not w.open then h.id end,
    'google',case when exists(select from born b where b.item=(w.a).id::text and b.person=(w.a).assignee) then true end,
    'kept',case when w.open and (w.a).scheduled_at>statement_timestamp()
      and exists(select from born b where b.item=(w.a).id::text and b.person<>(w.a).assignee) then true end,
    'people',case when w.open then p.people end,
    'left',case when w.open and (t.left_out or p.people<>t.people) then true end,
    'follower',case when w.open and p.people@>jsonb_build_array(jsonb_build_object('id',(w.a).assignee)) then (w.a).assignee end,
    'reminded',case when (r.m).id is not null and ((w.a).calendar_cancelled
        or ((r.m).web_appointment->>'at')::timestamptz<>(w.a).scheduled_at)
      and ((r.m).web_appointment->>'at')::timestamptz>statement_timestamp() then true end))),'{}')
  from me cross join wanted w join contacts c on c.id=(w.a).contact_id join team t on t.contact=c.id
    -- One about somebody else, or that came from another contact, can be closed to a colleague
    -- who reads this contact.
    left join lateral (select case when (w.a).origin_id=(w.a).contact_id and not exists(select from weft.record_subjects s
        where s.company_id=me.company and s.kind='activity' and s.record_id=(w.a).id) then t.people
      else (select jsonb_agg(x.value order by x.ordinality) from jsonb_array_elements(t.people) with ordinality x
        where weft.appointment_receiver_allowed(me.person,(x.value->>'id')::uuid,w.a)) end as people) p on w.open
    left join lateral (select x.id from weft.task_changes x where x.company_id=me.company and x.task_id=(w.a).id
      and x.contact_id=(w.a).contact_id and x.before_row is not null and x.expires_at>statement_timestamp()
      and weft.history_task_matches(me.company,x.id,(w.a).id,null) order by x.seq desc limit 1) h on not w.open
    left join lateral (select weft.appointment_reminded(me.company,(w.a).id) as m offset 0) r on true
  where weft.appointment_writable(me.person,w.a)
$$;

revoke all on function weft.agenda_shop_open(uuid,uuid),weft.agenda_shops(),weft.agenda_people(uuid,uuid),
  weft.agenda_shop_today(uuid,uuid,uuid),weft.appointment_receiver_allowed(uuid,uuid,weft.activities),
  weft.appointment_people(uuid,uuid[]),weft.agenda_for(date,uuid,uuid),weft.agenda_overdue(uuid),
  weft.agenda_days(date,date,boolean,uuid),weft.after_sales_day(date,uuid),
  weft.contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid) from public;
grant execute on function weft.agenda_shops(),weft.agenda_for(date,uuid,uuid),weft.agenda_overdue(uuid),
  weft.agenda_days(date,date,boolean,uuid),weft.after_sales_day(date,uuid),
  weft.contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid) to weft_business;
grant execute on function weft.contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid) to weft_assistant;
