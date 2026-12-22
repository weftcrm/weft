-- SPDX-License-Identifier: AGPL-3.0-only
create table weft.calendar_accounts (
 company_id uuid not null references weft.companies,
 person uuid not null references weft_auth.users,
 id uuid not null default gen_random_uuid(), unique(company_id,id),
 identity_hash text not null,
 sealed bytea,
 checkpoint text,
 window_day date,
 private_events jsonb not null default '{}',
 links jsonb not null default '{}',
 version uuid not null default gen_random_uuid(),
 failures integer not null default 0, error_since timestamptz, revoked boolean not null default false,
 due timestamptz not null default now(),
 primary key(company_id,person,identity_hash)
);
create unique index calendar_person on weft.calendar_accounts(company_id,person) where sealed is not null;
create unique index calendar_identity on weft.calendar_accounts(company_id,identity_hash) where sealed is not null;
create table weft.calendar_history (
 company_id uuid not null references weft.companies,
 id uuid not null default gen_random_uuid(),
 seq bigint generated always as identity primary key,
 person uuid not null references weft_auth.users,
 at_time timestamptz not null default clock_timestamp(),
 operation text not null,
 item uuid,
 settings jsonb,
 unique(company_id,id)
);
alter table weft.calendar_accounts enable row level security;
alter table weft.calendar_accounts force row level security;
create policy calendar_tenant on weft.calendar_accounts using(company_id=weft.current_company_id());
alter table weft.calendar_history enable row level security;
alter table weft.calendar_history force row level security;
create policy calendar_tenant on weft.calendar_history using(company_id=weft.current_company_id());

alter table weft.activities add column calendar_cancelled boolean not null default false;

-- The live appointment predicate is shared by scheduling and delivery.
-- History keeps the row and uses the same projection as contact and agent reads.
create function weft.activity_live(a weft.activities) returns boolean
language sql immutable as $$
 select not a.calendar_cancelled
$$;
revoke all on function weft.activity_live(weft.activities) from public;

alter function weft.activity_projection(weft.activities,uuid,text) rename to activity_projection_details;
create function weft.activity_projection(p_activity weft.activities,p_person uuid,p_contact_name text)
returns jsonb language sql stable set search_path='' as $$
 select weft.activity_projection_details(p_activity,p_person,p_contact_name) ||
 case when weft.activity_live(p_activity) then '{}'::jsonb else '{"cancelled":true}'::jsonb end
$$;
revoke all on function weft.activity_projection(weft.activities,uuid,text) from public;

-- Preserve existing privilege, visibility and sequence checks. Fail the
-- migration if the predicate being extended no longer matches its definition.
do $migration$
declare patch record; definition text;
begin
 for patch in select * from (values
 ('notification_task_visible','p_task.id is not null','weft.activity_live(p_task) and p_task.id is not null'),
 ('calls_today','a.outcome_code is null','weft.activity_live(a) and a.outcome_code is null'),
 ('calls_today','x.outcome_code is null','weft.activity_live(x) and x.outcome_code is null'),
 ('conversation_activity_trigger','if new.receipt_id is not null','if not weft.activity_live(new) or new.receipt_id is not null'),
 ('conversation_sequence_enrollment_change','and not a.completed and a.outcome_code is null','and weft.activity_live(a) and not a.completed and a.outcome_code is null'),
 ('conversation_sequences_prepare','a.id = enr.activity_id;','a.id = enr.activity_id and weft.activity_live(a);'),
 ('conversation_auto_enroll','if not weft.conversations_enabled()', $guard$if exists(select from weft.activities a where a.id=p_activity_id and not weft.activity_live(a)) then return 0; end if;
 if not weft.conversations_enabled()$guard$),
 ('conversation_recalculate_anchor','begin
  for enr in', $guard$begin
  if exists(select from weft.activities a where a.id=p_activity_id and not weft.activity_live(a)) then return 0; end if;
  for enr in$guard$)
 ) changes(fn,needle,replacement) loop
 select pg_get_functiondef(p.oid) into strict definition from pg_proc p
 where p.pronamespace='weft'::regnamespace and p.proname=patch.fn;
 if strpos(definition,patch.needle)=0 then raise exception 'Missing activity guard in %',patch.fn; end if;
 execute replace(definition,patch.needle,patch.replacement);
 end loop;
end $migration$;

-- Preserve paused reminders and the step already reached. Recalculate checks
-- current grants, filters and expired steps before the transaction commits.
alter table weft.conversation_sequence_enrollments add column paused_before_cancel boolean not null default false;
create function weft.activity_cancel_change() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if new.calendar_cancelled then
 update weft.conversation_sequence_enrollments set paused_before_cancel=(state='paused')
 where company_id=new.company_id and activity_id=new.id and state in ('active','paused') and not imported
 and trigger_kind='before_appointment';
 perform weft.conversation_stop_anchor(new.id,null,'activity_cancelled');
 elsif new.kind in ('meeting','call') and not new.completed and new.outcome_code is null and new.receipt_id is null then
 update weft.conversation_sequence_enrollments
 set state=case when paused_before_cancel then 'paused' else 'active' end,stop_reason=null,
 next_due_at=new.scheduled_at,paused_before_cancel=false,revision=gen_random_uuid()
 where company_id=new.company_id and activity_id=new.id and state='stopped_activity'
 and stop_reason='activity_cancelled' and trigger_kind='before_appointment' and not imported;
 perform weft.conversation_recalculate_anchor(new.id,null,new.scheduled_at,new.time_zone);
 perform weft.conversation_auto_enroll('before_appointment',new.contact_id,new.scheduled_at,new.time_zone,new.id,null);
 end if;
 return new;
end $$;
revoke all on function weft.activity_cancel_change() from public;
create trigger activity_cancel_change after update of calendar_cancelled on weft.activities
 for each row when (new.calendar_cancelled is distinct from old.calendar_cancelled)
 execute function weft.activity_cancel_change();

-- The queue has no event data, user identifiers or plaintext credentials.
create table weft.calendar_revocations (
 company_id uuid not null references weft.companies,
 id uuid not null default gen_random_uuid(),
 sealed bytea not null,
 due timestamptz not null default now(),
 expires timestamptz not null default now()+interval '3 days',
 primary key(company_id,id)
);
alter table weft.calendar_revocations enable row level security;
alter table weft.calendar_revocations force row level security;
create policy calendar_tenant on weft.calendar_revocations using(company_id=weft.current_company_id());

create function weft.calendar_revoke_job(done uuid) returns jsonb language plpgsql security definer set search_path='' as $$
declare t uuid:=weft.require_company(); r weft.calendar_revocations;
begin
 delete from weft.calendar_revocations where company_id=t and (expires<=now() or id=done);
 if done is not null then return null; end if;
 select * into r from weft.calendar_revocations where company_id=t and due<=now() order by due limit 1 for update skip locked;
 if not found then return null; end if;
 update weft.calendar_revocations set due=now()+interval '15 minutes' where company_id=t and id=r.id;
 return jsonb_build_object('id',r.id,'sealed',r.sealed);
end $$;
revoke all on function weft.calendar_revoke_job(uuid) from public;
grant execute on function weft.calendar_revoke_job(uuid) to weft_jobs;

create function weft.calendar_enabled() returns boolean language sql stable set search_path='' as $$
 select exists(select from weft.plugins where company_id=weft.require_company()
 and plugin_id='com.weft.google-calendar' and manifest->>'publisher'='weft' and state='enabled')
$$;
revoke all on function weft.calendar_enabled() from public;

create function weft.calendar_items(p uuid) returns jsonb language sql stable set search_path='' as $$
 with items as (
 select a.id,a.kind,a.scheduled_at as instant,c.id as contact,c.name,c.site_id,c.assignee,
 not weft.activity_live(a) as cancelled,
 weft.grant_covers(p,'contact','update','{activities}',c.id,array[c.site_id],c.assignee)
 and weft.subjects_visible(p,'activity',a.id,true) as editable
 from weft.activities a join weft.contacts c on c.id=a.contact_id and c.company_id=a.company_id
 where a.company_id=weft.require_company() and a.assignee=p and a.kind in ('meeting','call')
 and a.outcome_code is null and c.merged_into is null and c.site_id=any(weft.person_sites(p))
 and 'activities'=any(weft.visible_fields(p,'contact',c.id,array[c.site_id],c.assignee))
 and weft.activity_origin_visible(p,a)
 and not exists(select from weft.record_subjects where kind='activity' and record_id=a.id and restricted)
 union all
 select a.id,a.kind,a.appointment,c.id,c.name,a.site_id,c.assignee,false,weft.after_access(p,c,a.order_id,true,a.site_id)
 from weft.after_sales a join weft.contacts c on c.id=weft.after_contact(a.contact_id) and c.company_id=a.company_id
 where a.company_id=weft.require_company() and a.assignee=p and a.state='scheduled'
 and weft.after_access(p,c,a.order_id,false,a.site_id)
 )
 select coalesce(jsonb_object_agg(i.id,jsonb_build_object('kind',i.kind,'start',floor(extract(epoch from instant)*1000),
 'site',s.name,'cancelled',cancelled,'editable',editable,'name',case when
 'name'=any(weft.visible_fields(p,'contact',i.contact,array[c.site_id],i.assignee)) then i.name end)),'{}')
 from items i join weft.sites s on s.id=i.site_id join weft.contacts c on c.id=i.contact
 where instant>=statement_timestamp() or cancelled
$$;
revoke all on function weft.calendar_items(uuid) from public;

create function weft.calendar_clear(p uuid) returns void language sql set search_path='' as $$
 update weft.calendar_accounts set sealed=null,checkpoint=null,window_day=null,private_events='{}',
 version=gen_random_uuid() where company_id=weft.require_company() and person=p and sealed is not null
$$;
revoke all on function weft.calendar_clear(uuid) from public;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
 grant_resource,grant_operation,grant_fields,changes_team)
values ('core.plugin.calendar.settings',1,'user','{}',365,'user','read','{name}',false);

create function weft.calendar_web(op text, data jsonb, secret bytea) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 t uuid:=weft.require_company(); p uuid:=weft.require_web_credential();
 a weft.calendar_accounts; k text:=data->>'event'; b jsonb; x uuid; item jsonb; z text;
 d timestamptz; duration bigint; contact uuid; f text; fact uuid:=gen_random_uuid();
begin
 perform weft.lock_team(t);
 if op='revoked' and secret is not null then
 delete from weft.calendar_revocations where company_id=t and id=(data->>'id')::uuid and sealed=secret;
 return 'true';
 end if;
 if not weft.calendar_enabled() and op<>'disconnect' then return null; end if;
 select * into a from weft.calendar_accounts where company_id=t and person=p and sealed is not null for update;
 if op='view' then
 return jsonb_build_object('errorSince',a.error_since,'revoked',a.person is null and exists(
 select from weft.calendar_accounts where company_id=t and person=p and revoked),
 'connected',a.person is not null,'privateEvents',a.private_events,'links',a.links,
 'contacts',(select coalesce(jsonb_agg(jsonb_build_object('id',c.id,'name',c.name) order by c.name),'[]')
 from weft.contacts c where c.company_id=t and c.assignee=p and c.site_id=any(weft.person_sites(p))
 and c.merged_into is null and a.person is not null
 and weft.grant_covers(p,'contact','read','{name,activities}',c.id,array[c.site_id],p)
 and weft.grant_covers(p,'contact','update','{activities}',c.id,array[c.site_id],p)),
 'version',a.version,'items',weft.calendar_items(p),'settings',(select settings from weft.calendar_history
 where company_id=t and operation='settings' order by seq desc limit 1));
 elsif op='settings' then
 perform weft.automation_owner();
 foreach f in array array['call','meeting','ticket','delivery'] loop
 if (data->'minutes'->>f ~ '^[1-9][0-9]{0,3}$') is not true then raise exception 'invalid duration'; end if;
 end loop;
 foreach f in array array['place','type','contact'] loop
 if jsonb_typeof(data->f) is distinct from 'boolean' then raise exception 'invalid option'; end if;
 end loop;
 perform weft.open_action_attempt(fact,'user',p::text,'web','core.plugin.calendar.settings',1,'user',p,'plugin_actions',30);
 perform weft.write_action_fact(fact,'succeeded','user',p::text,'web','core.plugin.calendar.settings',1,'user',p,
 jsonb_build_object('type',data->'type','place',data->'place','contact',data->'contact'));
 perform weft.close_attempt_row(fact);
 update weft.calendar_accounts set due=case when failures=0 then now() else due end,version=gen_random_uuid() where company_id=t and sealed is not null;
 elsif op='connect' and secret is not null then
 delete from weft.calendar_revocations where company_id=t and substring(sealed from 1 for 32)=substring(secret from 1 for 32);
 update weft.calendar_accounts set revoked=false where company_id=t and person=p;
 perform weft.calendar_clear(p);
 insert into weft.calendar_accounts(company_id,person,identity_hash,sealed) values(t,p,data->>'identity',secret)
 on conflict(company_id,person,identity_hash) do update set sealed=excluded.sealed,failures=0,error_since=null,due=now(),version=gen_random_uuid();
 elsif op='disconnect' then
 if a.sealed is not null then
 insert into weft.calendar_revocations(company_id,sealed,due) values(t,a.sealed,now()+interval '30 seconds') returning id into x;
 end if;
 perform weft.calendar_clear(p);
 else
 if a.version is null or a.version is distinct from (data->>'version')::uuid then raise exception 'stale calendar'; end if;
 b:=a.links->k;
 if op='link' then
 b:=a.private_events->k;
 contact:=(data->>'contact')::uuid;
 select coalesce(s.time_zone,co.time_zone) into strict z from weft.contacts c
 join weft.sites s on s.id=c.site_id join weft.companies co on co.id=c.company_id
 where c.id=contact and c.company_id=t and c.assignee=p and c.site_id=any(weft.person_sites(p))
 and c.merged_into is null and weft.grant_covers(p,'contact','update','{activities}',c.id,array[c.site_id],p)
 and 'activities'=any(weft.visible_fields(p,'contact',c.id,array[c.site_id],p));
 if b is null then raise exception 'event unavailable'; end if;
 if b->>'date' is not null then
 d:=weft.activity_instant(weft.activity_wall_time(data->>'local'),z);
 duration:=(data->>'minutes')::bigint*60000;
 else d:=to_timestamp((b->>'start')::double precision/1000); duration:=(b->>'end')::bigint-(b->>'start')::bigint; end if;
 if (duration>0 and d>=now()) is not true then raise exception 'invalid time'; end if;
 x:=gen_random_uuid();
 insert into weft.activities(company_id,id,contact_id,origin_id,kind,title,assignee,created_by,scheduled_at,scheduled_local,time_zone)
 values(t,x,contact,contact,'meeting','Weft',p,p,d,date_trunc('minute',d at time zone z),z);
 a.private_events:=a.private_events-k;
 a.links:=a.links||jsonb_build_object(k,jsonb_build_object('item',x,'external',true,'etag',b->>'etag',
 'start',extract(epoch from d)*1000,'end',extract(epoch from d)*1000+duration,'actual',true,'date',b->>'date'));
 elsif op='sync' then null;
 else
 x:=(b->>'item')::uuid;
 item:=weft.calendar_items(p)->(x::text);
 if (item->>'editable')::boolean is not true then raise exception 'access denied'; end if;
 if op='cancel' and b->>'state'='confirm' and (item->>'start')::numeric=(b->>'start')::numeric then
 if item->>'kind' in ('call','meeting') then
 update weft.activities set calendar_cancelled=true where id=x and assignee=p;

 else
 update weft.after_sales set state='assigned',appointment=null,history=history||jsonb_build_array(
 jsonb_build_object('state','assigned','author',p,'at',now(),'assignee',p)) where id=x and assignee=p;
 end if;
 a.links:=jsonb_set(a.links,array[k,'state'],'"retired"');
 elsif op='undo' and item->>'cancelled'='true' then
 update weft.activities set calendar_cancelled=false where id=x and assignee=p;
 a.links:=jsonb_set(a.links,array[k,'state'],'"retired"');
 elsif op='keep' and b->>'state'='confirm' then a.links:=jsonb_set(a.links,array[k,'state'],'"retired"');
 elsif op in ('local','remote') and b->>'state'='conflict' then
 if op='local' and b->'remote'='null'::jsonb then
 a.links:=jsonb_set(a.links,array[k,'state'],'"retired"');
 else a.links:=jsonb_set(a.links,array[k,'choice'],to_jsonb(op)); end if;
 else raise exception 'invalid operation'; end if;
 end if;
 update weft.calendar_accounts set links=a.links,private_events=a.private_events,version=gen_random_uuid(),due=case when failures=0 then now() else due end
 where version=a.version and company_id=t and person=p;
 end if;
 insert into weft.calendar_history(company_id,person,operation,item,settings)
 values(t,p,op,case when op<>'disconnect' then x end,case when op='settings' then data end);
 if op='disconnect' and x is not null then return jsonb_build_object('id',x,'sealed',a.sealed); end if;
 return 'true';
end $$;
revoke all on function weft.calendar_web(text,jsonb,bytea) from public;
grant execute on function weft.calendar_web(text,jsonb,bytea) to weft_business;
create or replace function weft.agenda_for(p_day date, p_after uuid) returns jsonb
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
     where weft.activity_live(a) and a.company_id = company and a.id = p_after and a.assignee = person
       and not exists (select from weft.record_subjects rs where rs.company_id=company
         and rs.kind='activity' and rs.record_id=a.id and rs.restricted)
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
         where weft.activity_live(a) and a.company_id = company and a.assignee = person
       and not exists (select from weft.record_subjects rs where rs.company_id=company
         and rs.kind='activity' and rs.record_id=a.id and rs.restricted)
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

create function weft.calendar_job(v uuid, result jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
 t uuid:=weft.require_company(); a weft.calendar_accounts; m jsonb; x uuid; d timestamptz;
begin
 perform weft.lock_team(t);
 if not weft.calendar_enabled() then return null; end if;
 select * into a from weft.calendar_accounts where company_id=t and sealed is not null
 and case when v is null then due<=now() else version=v end order by due limit 1 for update skip locked;
 if not found then return null; end if;
 if not exists(select from weft_auth.users u join weft.user_roles r on r.user_id=u.id
 where u.id=a.person and u.deactivated_at is null and r.company_id=t) then
 insert into weft.calendar_revocations(company_id,sealed) values(t,a.sealed);
 perform weft.calendar_clear(a.person); return null; end if;
 if result->>'revoked'='true' then
 update weft.calendar_accounts set revoked=true where company_id=t and version=v;
 perform weft.calendar_clear(a.person); return null; end if;
 if v is null then
 update weft.calendar_accounts set due=now()+interval '15 minutes',version=gen_random_uuid()
 where version=a.version returning * into a;
 return to_jsonb(a)||jsonb_build_object('items',weft.calendar_items(a.person),'settings',
 (select settings from weft.calendar_history where company_id=t and operation='settings' order by seq desc limit 1),
 'today',weft.agenda_today(t,a.person,now()),
 'zone',(select case when count(distinct coalesce(s.time_zone,c.time_zone))=1 then min(coalesce(s.time_zone,c.time_zone))
 else c.time_zone end from weft.companies c left join weft.sites s on s.company_id=c.id
 and s.id=any(weft.person_sites(a.person)) where c.id=t group by c.time_zone));
 end if;
 if result is null then return 'true'; end if;
 if result ? 'retry' then
 update weft.calendar_accounts set failures=least(failures+1,8),error_since=coalesce(error_since,now()),
 due=now()+make_interval(secs=>greatest(least(86400,(result->>'retry')::integer),least(21600,900*power(2,failures))))
 where company_id=t and version=v;
 if not result ? 'before' then return 'true'; end if;
 else
 update weft.calendar_accounts set failures=0,error_since=null where company_id=t and version=v;
 end if;
 if result->'before' is distinct from weft.calendar_items(a.person) then raise exception 'stale calendar'; end if;
 for m in select value from jsonb_array_elements(result->'moves') loop
 x:=(m->>'item')::uuid; d:=to_timestamp((m->>'start')::double precision/1000);
 if (result->'before'->(x::text)->>'editable')::boolean is not true then raise exception 'access denied'; end if;
 if result->'before'->(x::text)->>'kind' in ('call','meeting') then
 update weft.activities set scheduled_at=d,scheduled_local=date_trunc('minute',d at time zone time_zone)
 where company_id=t and id=x and assignee=a.person and weft.activity_live(activities);
 else
 update weft.after_sales set appointment=d,history=history||jsonb_build_array(
 jsonb_build_object('state','scheduled','author',a.person,'at',now(),'assignee',a.person,'appointment',d))
 where company_id=t and id=x and assignee=a.person and state='scheduled';
 end if;
 if not found then raise exception 'missing appointment'; end if;
 insert into weft.calendar_history(company_id,person,operation,item) values(t,a.person,'move',x);
 end loop;
 update weft.calendar_accounts set links=result->'links',checkpoint=result->>'cursor',
 window_day=(result->>'today')::date,private_events=result->'privateEvents',version=gen_random_uuid()
 where company_id=t and version=v;
 return 'true';
end $$;
revoke all on function weft.calendar_job(uuid,jsonb) from public;
grant execute on function weft.calendar_job(uuid,jsonb) to weft_jobs;

create function weft.calendar_disable() returns trigger language plpgsql set search_path='' as $$
begin
 if old.plugin_id='com.weft.google-calendar' and old.manifest->>'publisher'='weft' then
 if tg_op='DELETE' or new.state<>'enabled' then
 insert into weft.calendar_revocations(company_id,sealed)
 select company_id,sealed from weft.calendar_accounts where company_id=old.company_id and sealed is not null;
 end if;
 if tg_op='DELETE' then
 delete from weft.calendar_accounts where company_id=old.company_id;
 elsif new.state<>'enabled' then
 update weft.calendar_accounts set sealed=null,checkpoint=null,private_events='{}',window_day=null,
 version=gen_random_uuid() where company_id=old.company_id;
 end if;
 end if;
 return null;
end $$;
revoke all on function weft.calendar_disable() from public;
create trigger calendar_disable after update of state or delete on weft.plugins
 for each row execute function weft.calendar_disable();
