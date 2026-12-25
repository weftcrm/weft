-- SPDX-License-Identifier: AGPL-3.0-only
-- A contact passes from the person in charge to a colleague of its site. One
-- function, weft.contact_hand_over, moves the contact and everything that
-- would otherwise stay on an agenda nobody reads, in one transaction.

-- Handing over is an update field of its own, as the relations are (0018). It
-- changes no visibility and no rule that asks for every field of a contact.
insert into weft_meta.resource_fields(resource,field,write_only) values('contact','assignee',true);
alter table weft_meta.ready_role_grants add constraint ready_grants_assignee_only_updates
  check(resource<>'contact' or operation='update' or not('assignee'=any(fields)));
alter table weft.role_grants add constraint role_grants_assignee_only_updates
  check(resource<>'contact' or operation='update' or not('assignee'=any(fields)));
update weft_meta.ready_role_grants set fields=fields||'{assignee}'::text[]
  where resource='contact' and operation='update' and role_key in('owner','site_manager','sales');
do $$
declare
  saved text:=current_setting('weft.company_id',true);
  company uuid;
begin
  alter table weft.companies no force row level security;
  for company in select c.id from weft.companies c loop
    perform set_config('weft.company_id',company::text,true);
    update weft.role_grants g set fields=g.fields||'{assignee}'::text[] from weft.roles r
      where r.company_id=company and r.id=g.role_id and r.ready_key in('owner','site_manager','sales')
        and g.resource='contact' and g.operation='update';
  end loop;
  alter table weft.companies force row level security;
  perform set_config('weft.company_id',coalesce(saved,''),true);
end $$;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
  values('core.contact.handed_over',1,'contact','{}',365,'contact','update','{assignee}',true);

-- A call or a meeting was always of its author. A handed-over one is not: the
-- author stays, and the agenda is the new person's.
do $$
declare found text;
begin
  select conname into strict found from pg_constraint where conrelid='weft.activities'::regclass
    and contype='c' and pg_get_constraintdef(oid) like '%assignee = created_by%';
  execute format('alter table weft.activities drop constraint %I',found);
end $$;

-- Who may receive a contact: active, of its site, with a role that works on it.
-- A contact with an open personal data request goes to the owner only. The
-- owner and the person responsible for the site may name themselves.
create function weft.contact_receiver_allowed(p_receiver uuid,c weft.contacts) returns boolean
language sql stable set search_path='' as $$
  select coalesce(p_receiver<>c.assignee
    and exists(select from weft_auth.users u where u.id=p_receiver and u.deactivated_at is null)
    and c.site_id=any(weft.person_sites(p_receiver))
    and '{name,notes,activities}'::text[]<@weft.visible_fields(p_receiver,'contact',c.id,array[c.site_id],p_receiver)
    and weft.grant_covers(p_receiver,'contact','update','{notes,activities}',c.id,array[c.site_id],p_receiver)
    and (not weft.rights_pending(c.id) or weft.conversation_owner(p_receiver)),false)
$$;

-- An open task, or a call or meeting still to come.
create function weft.activity_ahead(a weft.activities) returns boolean
language sql stable set search_path='' as $$
  select weft.activity_live(a) and a.outcome_code is null and not a.completed
    and (a.kind='task' or a.scheduled_at>statement_timestamp())
$$;

-- A hand-over of this contact, or the undo of a merge into it, runs in this
-- transaction. Only weft.team_effect writes such a row, and nobody else sees it
-- before the commit, when the fact is already recorded.
create index team_effects_running on weft.team_effects(company_id,target_id) where not recorded;
create function weft.contact_handover_running(p_contact uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.team_effects e where e.company_id=weft.require_company()
    and e.target_kind='contact' and e.target_id=p_contact and not e.recorded
    and e.action_id in('core.contact.handed_over','core.contact.unmerged'))
$$;

-- A task that only the person in charge reads follows the contact, whoever hands
-- it over. Every other change still asks for a person who reads it (0070).
create or replace function weft.check_task_subjects() returns trigger
language plpgsql set search_path = '' as $$
declare task uuid := coalesce(new.id,old.id);
begin
  if exists (select from weft.record_subjects where kind='activity' and record_id=task)
    and not (tg_op='UPDATE' and new.assignee is distinct from old.assignee
      and (to_jsonb(new)-'{assignee,revision}'::text[])=(to_jsonb(old)-'{assignee,revision}'::text[])
      and weft.contact_handover_running(new.contact_id))
    and not weft.subjects_visible(weft.require_full_person(),'activity',task,true) then
    raise exception 'activity target denied' using errcode='42501';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;

-- The rights of after_access (0097) without the state of the plugin: a case
-- changes person also while the plugin is off.
do $$
declare
  found text:=pg_get_functiondef('weft.after_access(uuid,weft.contacts,uuid,boolean,uuid)'::regprocedure);
  state text:=E'    and exists(select from weft.plugins where company_id=c.company_id and plugin_id=''com.weft.after-sales''\n      and manifest->>''publisher''=''weft'' and state=''enabled'')\n';
  rights text:=replace(replace(found,state,''),'FUNCTION weft.after_access(','FUNCTION weft.after_access_rights(');
begin
  if length(rights)<>length(found)-length(state)+length('_rights') then raise exception 'unexpected after_access'; end if;
  execute rights;
end $$;
revoke all on function weft.after_access_rights(uuid,weft.contacts,uuid,boolean,uuid) from public;
create or replace function weft.after_access(reader uuid,c weft.contacts,ord uuid,writing boolean,site uuid)
returns boolean language sql stable set search_path='' as $$
  select exists(select from weft.plugins where company_id=c.company_id and plugin_id='com.weft.after-sales'
      and manifest->>'publisher'='weft' and state='enabled')
    and weft.after_access_rights(reader,c,ord,writing,site)
$$;

-- Whether a person who receives contact c writes on a line: a mailbox is
-- personal, a WhatsApp or website line has its own operators, any other line is
-- open. Without a thread the line alone answers. The confirmation and the save
-- both ask here, and the answer does not depend on a plugin that is off.
create function weft.contact_line_open(p_person uuid,c weft.contacts,p_channel uuid,p_thread uuid) returns boolean
language sql stable set search_path='' as $$
  select coalesce((select b.operator_id=p_person and b.site_id=c.site_id and weft.mail_operator(p_person,b.site_id)
        and (p_thread is null or exists(select from weft.conversation_threads t
          where t.company_id=b.company_id and t.id=p_thread and t.received_by=p_person))
      from weft.mailboxes b where b.company_id=c.company_id and b.channel_id=p_channel),
    (select weft.queue_operator(p_person,q) from weft.conversation_queues q where q.company_id=c.company_id and q.channel_id=p_channel),true)
$$;
create function weft.contact_sequence_open(p_person uuid,c weft.contacts,e weft.conversation_sequence_enrollments)
returns boolean language sql stable set search_path='' as $$
  select not exists(select from weft.conversation_threads t where t.company_id=e.company_id and t.id=e.thread_id
      and t.state<>'open')
    and coalesce((select weft.contact_line_open(p_person,c,h.id,e.thread_id) from weft.conversation_channels h
      where h.company_id=e.company_id and h.kind=e.channel_kind and h.line_key=e.line_key),true)
$$;

-- A reply registered and not yet handed to its channel. A reminder has its own
-- worker, which chooses the author again (0127).
create function weft.reply_waiting(m weft.conversation_messages) returns boolean
language sql immutable set search_path='' as $$
  select m.direction='outbound' and m.delivery_status='queued' and not m.imported and m.web_enrollment is null
$$;

-- What a hand-over stops or leaves closed, for the confirmation only.
create function weft.contact_handover_stops(p_contact uuid,p_from uuid,p_to uuid) returns text[]
language sql stable set search_path='' as $$
  with who as (select c from weft.contacts c where c.company_id=weft.require_company() and c.id=p_contact),
  threads as (
    select t.id,exists(select from weft.mailboxes b where b.company_id=t.company_id and b.channel_id=t.channel_id) mail,
      weft.contact_line_open(p_to,who.c,t.channel_id,t.id) open
    from weft.conversation_threads t,who
    where t.company_id=weft.require_company() and t.contact_id is not null
      and weft.web_thread_contact(t)=p_contact
  )
  select array_remove(array[
    case when exists(select from weft.quote_shares s join weft.quotes q on q.company_id=s.company_id and q.id=s.quote_id
        where s.company_id=weft.require_company() and q.contact_id=p_contact and s.issuer=p_from
          and s.revoked_at is null and s.expires_at>statement_timestamp())
      or exists(select from weft.quote_signing_requests r join weft.quotes q on q.company_id=r.company_id and q.id=r.quote_id
        where r.company_id=weft.require_company() and q.contact_id=p_contact and r.salesperson=p_from
          and r.state='open' and r.expires_at>statement_timestamp()) then 'quotes' end,
    case when exists(select from weft.consent_requests r where r.company_id=weft.require_company()
      and p_contact in(r.subject,r.responder) and r.expires_at>statement_timestamp()) then 'consents' end,
    case when exists(select from weft.conversation_messages m join threads t on t.id=m.thread_id
      where m.company_id=weft.require_company() and m.author_id=p_from and weft.reply_waiting(m)) then 'replies' end,
    case when exists(select from weft.conversation_sequence_enrollments e,who
      where e.company_id=weft.require_company() and e.author_id=p_from and e.state in('active','paused')
        and weft.conversation_contact(e.contact_id)=p_contact and weft.web_reminder_managed(e.sequence_id) is null
        and not weft.contact_sequence_open(p_to,who.c,e)) then 'sequences' end,
    case when exists(select from threads where not mail and not open) then 'chats' end,
    case when exists(select from threads where mail and not open) then 'mail' end],null)
$$;

-- The bell tells the person who loses a contact, without its name, and the one
-- who receives it. It keeps only the latest word on that contact.
alter table weft.notifications add column stays integer,drop constraint notifications_kind,
  add constraint notifications_kind check(kind in('task_assigned','assistant_confirmation','assistant_reuse',
    'assistant_connected','ai_limit','mail_blocked','mail_expiring','ai_suspended','meta_request','meta_review',
    'meta_expiring','meta_blocked','meta_queue','wa_waiting','contact_received','contact_lost'));
create function weft.contact_handover_notice(p_recipient uuid,p_kind text,p_contact uuid,p_actor uuid,p_stays integer)
returns void
language plpgsql set search_path='' as $$
declare company uuid:=weft.require_company();
begin
  delete from weft.notifications where company_id=company and recipient=p_recipient and subject_id=p_contact
    and kind in('contact_received','contact_lost');
  if p_recipient=p_actor then return; end if;
  perform weft.notification_person_lock(company,p_recipient);
  insert into weft.notifications(company_id,id,recipient,kind,subject_id,actor,in_bell,emailed,stays)
    values(company,gen_random_uuid(),p_recipient,p_kind,p_contact,p_actor,true,false,p_stays);
  delete from weft.notifications where company_id=company and id in(
    select n.id from weft.notifications n where n.company_id=company and n.recipient=p_recipient
    order by n.created_at desc,n.id desc offset (weft.notification_limits()->>'stored')::int);
end $$;

alter function weft.notification_visible(uuid,weft.notifications) rename to notification_visible_before_handover;
create function weft.notification_visible(p_person uuid,p_notification weft.notifications)
returns boolean language sql stable set search_path='' as $$
  select case when p_notification.kind in('contact_received','contact_lost') then
    p_notification.recipient=p_person and exists(select from weft.contacts c
      where c.company_id=p_notification.company_id and c.id=p_notification.subject_id and c.erased_at is null)
  else weft.notification_visible_before_handover(p_person,p_notification) end
$$;
alter function weft.notification_view(uuid,weft.notifications) rename to notification_view_before_handover;
create function weft.notification_view(p_person uuid,p_notification weft.notifications)
returns jsonb language sql stable set search_path='' as $$
  select case when p_notification.kind in('contact_received','contact_lost') then
    jsonb_build_object('id',p_notification.id,'kind',p_notification.kind,'createdAt',p_notification.created_at,
      'read',p_notification.read_at is not null,'actorName',weft.person_name_for(p_person,p_notification.actor),
      'stays',coalesce(p_notification.stays,0),'canOpen',(select c.merged_into is null
          and cardinality(weft.visible_fields(p_person,'contact',c.id,array[c.site_id],c.assignee))>0
        from weft.contacts c where c.company_id=p_notification.company_id and c.id=p_notification.subject_id))
  else weft.notification_view_before_handover(p_person,p_notification) end
  where weft.notification_visible(p_person,p_notification)
$$;
create or replace function weft.notification_open(p_id uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare person uuid:=weft.require_web_credential(); found_contact uuid;
begin
  update weft.notifications n set read_at=coalesce(n.read_at,statement_timestamp())
    where n.company_id=weft.require_company() and n.id=$1
      and n.kind in('contact_received','contact_lost')
      and (weft.notification_view(person,n)->>'canOpen')::boolean
    returning n.subject_id into found_contact;
  return coalesce(found_contact,weft.notification_open_base($1));
end $$;

-- One notice for the whole hand-over, not one for each task that moves.
create or replace function weft.activities_notify() returns trigger
language plpgsql volatile security definer set search_path='' as $$
declare actor uuid;
begin
  if new.kind='task' and (tg_op='INSERT' or new.assignee is distinct from old.assignee) then
    if tg_op='UPDATE' then
      delete from weft.notifications n where n.company_id=old.company_id and n.kind='task_assigned'
        and n.subject_id=old.id and n.recipient=old.assignee;
    end if;
    actor:=weft.proven_person();
    -- A write with no proved person (the migrator, a repair by hand) notifies no one.
    if actor is not null and not weft.contact_handover_running(new.contact_id) then
      perform weft.notify_task_assigned(new,actor);
    end if;
  end if;
  return null;
end $$;

-- The relatives that pass with a contact, as the page shows them: linked as
-- family, and not already with p_to. Null when p_giver cannot give one of them to
-- p_to: they pass all together or not at all, and nothing says who or why.
create function weft.contact_handover_family(p_giver uuid,p_contact uuid,p_to uuid) returns jsonb
language sql stable set search_path='' as $$
  select case when count(*)>10 or not coalesce(bool_and(
      'name'=any(weft.visible_fields(p_giver,'contact',f.id,array[f.site_id],f.assignee))
      and weft.grant_covers(p_giver,'contact','update','{assignee}',f.id,array[f.site_id],f.assignee)
      and weft.contact_receiver_allowed(p_to,f)),true) then null
    else coalesce(jsonb_agg(jsonb_build_object('id',f.id,'name',f.name,'from',f.assignee,
      'stops',weft.contact_handover_stops(f.id,f.assignee,p_to)) order by lower(f.name),f.id),'[]') end
  from weft.contact_relations r join weft.contacts f on f.company_id=r.company_id
    and f.id=case when r.first_id=p_contact then r.second_id else r.first_id end
  where r.company_id=weft.require_company() and p_contact in(r.first_id,r.second_id) and r.type='family'
    and f.merged_into is null and f.erased_at is null and f.assignee is distinct from p_to
$$;

-- The open restricted activities that name one of p_contacts and also a contact
-- outside p_passing, the contacts that pass together. Only who has every contact
-- an activity names reads it (0097): with that person it stays, on the first of
-- the other contacts, and its links to those that pass end. No reader means that
-- nobody read it before the hand-over.
create function weft.contact_shared_work(p_contacts uuid[],p_passing uuid[])
returns table(activity uuid,reader uuid,main uuid,links uuid[]) language sql stable set search_path='' as $$
  with recursive tree(id) as (select unnest(p_contacts) union
    select c.id from weft.contacts c join tree t on c.merged_into=t.id where c.company_id=weft.require_company()),
  named(activity,link,id) as (
    select s.record_id,s.id,s.subject_id from weft.record_subjects s where s.company_id=weft.require_company()
        and s.kind='activity' and s.ended_at is null and s.record_id in(
          select o.record_id from weft.record_subjects o join tree t on t.id=o.subject_id
            where o.company_id=weft.require_company() and o.kind='activity' and o.restricted and o.ended_at is null)
    union all select n.activity,n.link,c.merged_into from named n join weft.contacts c on c.id=n.id
      where c.merged_into is not null)
  select a.id,case when count(distinct c.assignee)=1 then (array_agg(c.assignee))[1] end,
    (array_agg(c.id order by c.id<>a.contact_id,c.id) filter(where c.id<>all(p_passing)))[1],
    array_agg(n.link) filter(where c.id=any(p_passing))
  from named n join weft.contacts c on c.id=n.id and c.merged_into is null
    join weft.activities a on a.company_id=c.company_id and a.id=n.activity
  where weft.activity_ahead(a) group by a.id having bool_or(c.id<>all(p_passing))
$$;

-- What is still of the old person on a contact that passed: nothing, or the
-- whole hand-over is refused. It counts rows, not what somebody may read, except
-- p_hidden: the activities that nobody read before either.
create function weft.contact_handover_left(p_contact uuid,p_from uuid,p_hidden uuid[]) returns text[]
language sql stable set search_path='' as $$
  with quotes as (select id from weft.quotes where company_id=weft.require_company() and contact_id=p_contact)
  select array_remove(array[
    case when exists(select from weft.activities a where a.company_id=weft.require_company()
      and a.contact_id=p_contact and a.assignee=p_from and weft.activity_ahead(a) and a.id<>all(p_hidden)) then 'activities' end,
    case when exists(select from weft.after_sales a where a.company_id=weft.require_company() and a.assignee=p_from
      and a.state not in('resolved','delivered','cancelled') and weft.after_contact(a.contact_id)=p_contact) then 'cases' end,
    case when exists(select from weft.conversation_sequence_enrollments e where e.company_id=weft.require_company()
      and e.author_id=p_from and e.state in('active','paused') and weft.conversation_contact(e.contact_id)=p_contact
      and weft.web_reminder_managed(e.sequence_id) is null) then 'sequences' end,
    case when exists(select from weft.conversation_messages m join weft.conversation_threads t
      on t.company_id=m.company_id and t.id=m.thread_id where m.company_id=weft.require_company()
      and m.author_id=p_from and weft.reply_waiting(m) and t.contact_id is not null
      and weft.web_thread_contact(t)=p_contact) then 'replies' end,
    case when exists(select from weft.quote_shares s join quotes q on q.id=s.quote_id
        where s.company_id=weft.require_company() and s.issuer=p_from and s.revoked_at is null)
      or exists(select from weft.quote_signing_requests r join quotes q on q.id=r.quote_id
        where r.company_id=weft.require_company() and r.salesperson=p_from and r.state='open') then 'quotes' end,
    case when exists(select from weft.record_shares s where s.company_id=weft.require_company()
      and s.user_id=p_from and s.record_id=p_contact) then 'shares' end],null)
$$;

-- Hands p_contact over from p_from to p_to. weft.team_effect proves the open
-- session and the right to give under the team lock, so two people who hand
-- over the same contact wait for each other. The second reads a person in
-- charge who is not p_from (55006), and nothing changes.
-- p_reason is 'given'. Taking a contact will use this same function. p_family is
-- the relatives the person saw on the page, as id:person in charge, when they
-- pass too: each has a call of its own after this one, in this transaction.
create function weft.contact_hand_over(p_call uuid,p_contact uuid,p_from uuid,p_to uuid,p_reason text,p_family text[])
returns text[] language plpgsql security definer set search_path='' as $$
declare
  company uuid:=weft.team_effect(p_call,'core.contact.handed_over','contact',p_contact,
    jsonb_build_object('from',p_from,'to',p_to,'reason',p_reason));
  person uuid:=weft.require_person();
  c weft.contacts;
  kept text[]:=array[p_from::text,p_to::text,p_reason];
  moved text[];
  intact uuid[];
  passing uuid[];
  hidden uuid[]:='{}';
  stays integer:=0;
  e record;
begin
  if p_reason is distinct from 'given' then raise exception 'unknown reason' using errcode='22023'; end if;
  select * into strict c from weft.contacts where company_id=company and id=p_contact for update;
  if c.assignee is distinct from p_from then
    raise exception 'the contact passed to another person' using errcode='55006';
  end if;
  if not weft.contact_receiver_allowed(p_to,c) then
    raise exception 'this person cannot receive the contact' using errcode='42501';
  end if;
  if p_family is not null and array(select f from unnest(p_family) f order by f) is distinct from (
    select array(select (f->>'id')||':'||(f->>'from') from jsonb_array_elements(family) f order by 1)
      from weft.contact_handover_family(person,p_contact,p_to) family where family is not null) then
    raise exception 'the relatives of the contact changed' using errcode='55006',constraint='family';
  end if;
  -- The relatives named here pass in calls of their own, which read them here.
  kept:=kept||array(select 'with:'||split_part(f,':',1) from unnest(p_family) f);
  update weft.team_effects set previous=kept where id=p_call;
  passing:=array(select distinct p.id from weft.team_effects x cross join lateral (select x.target_id id
      union all select substr(w,6)::uuid from unnest(x.previous) w where w like 'with:%') p
    where x.company_id=company and not x.recorded and x.action_id='core.contact.handed_over');
  -- An open activity that also concerns a contact that does not pass stays with
  -- who reads it now. The new person reads nothing about the other contact. No
  -- activity changes meanwhile: each write of one waits for the team lock (0107).
  for e in select * from weft.contact_shared_work(array[p_contact],passing) order by activity loop
    if e.reader is null then
      hidden:=hidden||e.activity;
      continue;
    end if;
    update weft.record_subjects set ended_at=clock_timestamp() where company_id=company and id=any(e.links);
    update weft.activities set contact_id=e.main,origin_id=e.main
      where company_id=company and id=e.activity and contact_id<>e.main;
    -- It is no more of a merge of this contact, whose undo leaves it there.
    if found then
      delete from weft.contact_merge_moves v using weft.contact_merges m where v.company_id=company and v.kind='activity'
        and v.row_id=e.activity and m.company_id=company and m.id=v.merge_id and m.undone_at is null;
    end if;
    kept:=kept||('stays:'||e.activity);
    stays:=stays+1;
  end loop;
  -- The undo of a merge compares each row the merge moved (0017). What changes
  -- here is not a change made by somebody, so a row that was intact stays so.
  select array_agg(v.id) into intact from weft.contact_merge_moves v join weft.contact_merges m
    on m.company_id=v.company_id and m.id=v.merge_id
    where v.company_id=company and m.survivor_id=p_contact and m.undone_at is null
      and v.digest=weft.merge_move_digest(v.kind,v.row_id);
  -- The assignment closes open consent requests (0109) and unissued documents (0125).
  update weft.contacts set assignee=p_to where company_id=company and id=p_contact returning * into c;

  -- An older change of one of these tasks cannot be undone any more: its undo
  -- compares the whole task (0020).
  with m as (update weft.activities a set assignee=p_to
    where a.company_id=company and a.contact_id=p_contact and a.assignee=p_from and weft.activity_ahead(a)
      and a.id<>all(hidden) returning a.id)
  select array_agg('activity:'||id order by id) into moved from m;
  kept:=kept||coalesce(moved,'{}');

  with m as (update weft.after_sales a set assignee=p_to,history=a.history||jsonb_build_array(jsonb_build_object(
      'state',a.state,'author',person,'at',clock_timestamp(),'reason',null,'assignee',p_to,'appointment',a.appointment))
    where a.company_id=company and a.state not in('resolved','delivered','cancelled') and a.assignee=p_from
      and weft.after_contact(a.contact_id)=p_contact and weft.after_access_rights(p_to,c,a.order_id,false,a.site_id)
    returning a.id)
  select array_agg('case:'||id order by id) into moved from m;
  kept:=kept||coalesce(moved,'{}');

  -- A sequence goes on only where the new person writes on its line.
  for e in select s.*,weft.contact_sequence_open(p_to,c,s) allowed
      from weft.conversation_sequence_enrollments s
      where s.company_id=company and s.author_id=p_from and s.state in('active','paused')
        and weft.conversation_contact(s.contact_id)=p_contact and weft.web_reminder_managed(s.sequence_id) is null
      order by s.id for update of s loop
    if e.allowed then
      update weft.conversation_sequence_enrollments set author_id=p_to,revision=gen_random_uuid(),
        updated_at=clock_timestamp() where company_id=company and id=e.id;
      kept:=kept||('sequence:'||e.id);
    else
      update weft.conversation_sequence_enrollments set state='stopped_access',stop_reason='contact_not_visible',
        last_error='access_denied',next_due_at=null,revision=gen_random_uuid(),updated_at=clock_timestamp()
        where company_id=company and id=e.id;
      perform weft.conversation_sequence_audit('core.conversations.sequence.stopped',e.id);
    end if;
  end loop;

  -- A reply not yet handed to its channel does not leave: the sender claims only
  -- a queued one, under the team lock. The new person may send it again.
  update weft.conversation_messages m set delivery_status='failed',web_failure='handed_over'
    from weft.conversation_threads t where m.company_id=company and m.author_id=p_from and weft.reply_waiting(m)
      and t.company_id=company and t.id=m.thread_id and t.contact_id is not null and weft.web_thread_contact(t)=p_contact;

  -- A share names one person on purpose. It ends for the person who loses the
  -- contact, on the contact and on what belongs to it.
  delete from weft.record_shares s where s.company_id=company and s.user_id=p_from and s.record_id in(
    select p_contact union all select id from weft.quotes where company_id=company and contact_id=p_contact
    union all select id from weft.deals where company_id=company and contact_id=p_contact
    union all select record_id from weft.record_subjects where company_id=company and subject_id=p_contact and kind='record');

  -- The links and signing requests of the old person end, whatever they still read.
  with ended as (update weft.quote_shares s set revoked_at=clock_timestamp() from weft.quotes q
    where s.company_id=company and s.issuer=p_from and s.revoked_at is null
      and q.company_id=company and q.id=s.quote_id and q.contact_id=p_contact returning s.asset_id)
  update weft.private_assets a set link_hash=null,expires_at=null from ended
    where a.company_id=company and a.id=ended.asset_id;
  perform weft.quote_sign_changed(array(select r.id from weft.quote_signing_requests r
    join weft.quotes q on q.company_id=r.company_id and q.id=r.quote_id
    where r.company_id=company and r.state='open' and r.salesperson=p_from and q.contact_id=p_contact));
  -- A request that waited for someone has its person now.
  update weft.meta_requests set queued=false
    where company_id=company and queued and weft.meta_contact(contact,site)=p_contact;

  if weft.contact_handover_left(p_contact,p_from,hidden)<>'{}' then
    raise exception 'some work of the contact cannot pass' using errcode='55006',constraint='stays';
  end if;
  update weft.contact_merge_moves v set digest=weft.merge_move_digest(v.kind,v.row_id)
    where v.company_id=company and v.id=any(intact);

  perform weft.contact_handover_notice(p_from,'contact_lost',p_contact,person,stays);
  perform weft.contact_handover_notice(p_to,'contact_received',p_contact,person,0);
  update weft.team_effects set previous=kept where id=p_call;
  return kept;
end $$;

-- When a merge is undone after a hand-over, the open work of the contact that
-- returns goes to its own person: the one who received the other contact may not
-- read this one. It runs before the rows go back.
create function weft.contact_unmerge_work(p_merge uuid,p_survivor uuid,p_absorbed uuid) returns void
language plpgsql set search_path='' as $$
declare company uuid:=weft.require_company(); person uuid:=weft.require_person(); holder uuid; back uuid;
begin
  select assignee into strict holder from weft.contacts where company_id=company and id=p_survivor;
  select assignee into strict back from weft.contacts where company_id=company and id=p_absorbed;
  if holder=back or not exists(select from weft.audit_facts f join weft.contact_merges m on m.id=p_merge
    where f.company_id=company and f.target_kind='contact' and f.target_id=p_survivor
      and f.action_id='core.contact.handed_over' and f.outcome='succeeded' and f.occurred_at>m.merged_at) then return; end if;
  -- An open restricted activity that names both contacts goes on with the one it is on, for its person.
  with recursive side(id,back) as (values(p_survivor,false),(p_absorbed,true) union
    select c.id,s.back from weft.contacts c join side s on c.merged_into=s.id where c.company_id=company and c.id<>p_absorbed),
  links as (select r.id,r.record_id,s.back from weft.record_subjects r join side s on s.id=r.subject_id
    where r.company_id=company and r.kind='activity' and r.restricted and r.ended_at is null)
  update weft.record_subjects r set ended_at=clock_timestamp() from links l join weft.activities a on a.id=l.record_id
    where r.id=l.id and a.contact_id=p_survivor and weft.activity_ahead(a)
      and l.back<>exists(select from weft.contact_merge_moves v where v.merge_id=p_merge and v.kind='activity' and v.row_id=a.id)
      and exists(select from links o where o.record_id=l.record_id and o.back<>l.back);
  update weft.activities a set assignee=back where a.company_id=company and a.contact_id=p_survivor
    and a.assignee=holder and weft.activity_ahead(a) and exists(select from weft.contact_merge_moves v
      where v.merge_id=p_merge and v.kind='activity' and v.row_id=a.id);
  update weft.after_sales a set assignee=back,history=a.history||jsonb_build_array(jsonb_build_object(
      'state',a.state,'author',person,'at',clock_timestamp(),'reason',null,'assignee',back,'appointment',a.appointment))
    where a.company_id=company and a.assignee=holder and a.state not in('resolved','delivered','cancelled')
      and a.contact_id in(with recursive tree(id) as (select p_absorbed union
        select c.id from weft.contacts c join tree on c.merged_into=tree.id where c.company_id=company) select id from tree);
end $$;
do $$
declare
  found text:=pg_get_functiondef('weft.contact_unmerge(uuid,uuid,uuid)'::regprocedure);
  place text:='    update weft.activities a set contact_id = p_absorbed';
  added text:=E'    perform weft.contact_unmerge_work(undone.id, p_survivor, p_absorbed);\n';
  changed text:=replace(found,place,added||place);
begin
  if length(changed)<>length(found)+length(added) then raise exception 'unexpected contact_unmerge'; end if;
  execute changed;
end $$;

-- What the page of a contact offers: who can receive it and, for one of them,
-- what stops, with the relatives that pass together or null when they cannot.
create function weft.contact_handover_for(p_contact uuid,p_to uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare company uuid:=weft.require_company(); viewer uuid:=weft.require_full_person(); c weft.contacts;
  family jsonb; together uuid[];
begin
  select * into c from weft.contacts where company_id=company and id=p_contact and merged_into is null and erased_at is null
    and weft.grant_covers(viewer,'contact','update','{assignee}',id,array[site_id],assignee);
  if not found then return null; end if;
  family:=weft.contact_handover_family(viewer,c.id,p_to);
  together:=c.id||array(select (f->>'id')::uuid from jsonb_array_elements(family) f);
  return jsonb_build_object('from',c.assignee,
    'people',(select coalesce(jsonb_agg(jsonb_build_object('id',u.id,'name',u.name) order by lower(u.name),u.id),'[]')
      from weft_auth.users u join weft.user_sites s on s.user_id=u.id and s.site_id=c.site_id
      where weft.contact_receiver_allowed(u.id,c) and weft.activity_assignee_allowed(viewer,u.id)),
    'stops',to_jsonb(weft.contact_handover_stops(c.id,c.assignee,p_to)),
    -- Only the person who reads such an activity is told that it stays.
    'stays',(select count(*) from weft.contact_shared_work(array[c.id],array[c.id]) where reader=viewer),
    'familyStays',(select count(*) from weft.contact_shared_work(together,together) where reader=viewer),
    'family',family);
end $$;

-- The name of who has a contact now, for a person who lost it in the last hour
-- and was about to hand it over again from an older page.
create function weft.contact_holder_for(p_contact uuid) returns text
language sql stable security definer set search_path='' as $$
  select weft.person_name_for(weft.require_full_person(),c.assignee) from weft.contacts c
    where c.company_id=weft.require_company() and c.id=$1 and exists(select from weft.audit_facts f
      join weft.audit_content a on a.company_id=f.company_id and a.fact_id=f.id
      where f.company_id=c.company_id and f.target_kind='contact' and f.target_id=c.id
        and f.action_id='core.contact.handed_over' and f.outcome='succeeded'
        and f.occurred_at>statement_timestamp()-interval '1 hour'
        and a.body->'previous'->>0=weft.require_full_person()::text)
$$;

-- The undo gives the contact back, by the same function and the same rules.
alter function weft.history_inverse(uuid,weft.audit_facts) rename to history_before_handover;
create function weft.history_inverse(p_person uuid,f weft.audit_facts) returns jsonb
language plpgsql stable set search_path='' as $$
declare c weft.contacts; kept jsonb;
begin
  if f.action_id is distinct from 'core.contact.handed_over' then
    return weft.history_before_handover(p_person,f);
  end if;
  select a.body->'previous' into kept from weft.audit_content a
    where a.company_id=f.company_id and a.fact_id=f.id;
  select * into c from weft.contacts where company_id=f.company_id and id=f.target_id;
  if f.outcome<>'succeeded' or kept is null or c.assignee is distinct from (kept->>1)::uuid
    or not weft.contact_receiver_allowed((kept->>0)::uuid,c)
    or exists(select from weft.audit_facts l where l.company_id=f.company_id and l.target_kind='contact'
      and l.target_id=f.target_id and l.action_id=f.action_id and l.outcome='succeeded'
      and (l.occurred_at,l.id)>(f.occurred_at,f.id)) then return null; end if;
  perform weft.audit_admitted('user',p_person::text,f.action_id,1,'contact',c.id);
  return jsonb_build_object('source',f.action_id||'@1','action',f.action_id||'@1','kind','contact','id',c.id,
    'input',jsonb_build_object('from',kept->>1,'to',kept->>0,'reason','given'));
exception when insufficient_privilege then return null;
end $$;

alter function weft.record_history_for(text,uuid,uuid) rename to record_history_before_handover;
revoke all on function weft.record_history_before_handover(text,uuid,uuid) from weft_business,weft_assistant;
create function weft.record_history_for(p_kind text,p_record uuid,p_after uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb:=weft.record_history_before_handover(p_kind,p_record,p_after);
  viewer uuid:=weft.require_full_person();
begin
  if result is null or p_kind<>'contact' then return result; end if;
  return jsonb_set(result,'{rows}',(
    select coalesce(jsonb_agg(case when a.body is null then r.item else r.item||jsonb_build_object('handover',
        jsonb_build_object('from',weft.person_name_for(viewer,(a.body->'previous'->>0)::uuid),
          'to',weft.person_name_for(viewer,(a.body->'previous'->>1)::uuid))) end order by r.ord),'[]')
    from jsonb_array_elements(result->'rows') with ordinality r(item,ord)
    left join weft.audit_content a on r.item->>'action'='core.contact.handed_over'
      and a.company_id=weft.require_company() and a.fact_id=(r.item->>'id')::uuid));
end $$;

revoke all on function weft.contact_receiver_allowed(uuid,weft.contacts),
  weft.contact_handover_running(uuid),weft.contact_line_open(uuid,weft.contacts,uuid,uuid),
  weft.contact_sequence_open(uuid,weft.contacts,weft.conversation_sequence_enrollments),
  weft.reply_waiting(weft.conversation_messages),weft.contact_handover_family(uuid,uuid,uuid),
  weft.contact_handover_left(uuid,uuid,uuid[]),weft.contact_shared_work(uuid[],uuid[]),weft.contact_unmerge_work(uuid,uuid,uuid),
  weft.activity_ahead(weft.activities),weft.contact_handover_stops(uuid,uuid,uuid),
  weft.contact_handover_notice(uuid,text,uuid,uuid,integer),weft.notification_visible(uuid,weft.notifications),
  weft.notification_view(uuid,weft.notifications),weft.contact_hand_over(uuid,uuid,uuid,uuid,text,text[]),
  weft.contact_handover_for(uuid,uuid),weft.contact_holder_for(uuid),
  weft.history_inverse(uuid,weft.audit_facts),weft.record_history_for(text,uuid,uuid) from public;
grant execute on function weft.contact_hand_over(uuid,uuid,uuid,uuid,text,text[]),weft.contact_handover_for(uuid,uuid),
  weft.contact_holder_for(uuid),weft.record_history_for(text,uuid,uuid) to weft_business;
grant execute on function weft.record_history_for(text,uuid,uuid) to weft_assistant;
