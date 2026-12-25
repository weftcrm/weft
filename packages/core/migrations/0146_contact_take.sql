-- SPDX-License-Identifier: AGPL-3.0-only
-- A colleague of the same site takes a contact over alone, at once, when the
-- customer is in front of them. They need the exact phone number or email
-- address. The person who loses it and the people responsible hear of it.

-- The right is that of adding a contact: who may write this customer as a new
-- one may take the contact there is. The person does not read it yet, so
-- weft.contact_take asks for the customer's own phone number or email address.
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
  values('core.contact.taken',1,'contact','{}',365,'contact','create','{name}',true);

-- 0144 moves the contact; it now has two doors, one for each reason.
alter function weft.contact_hand_over(uuid,uuid,uuid,uuid,text,text[]) rename to contact_handover_move;
revoke all on function weft.contact_handover_move(uuid,uuid,uuid,uuid,text,text[]) from public,weft_business;
create function weft.contact_hand_over(p_call uuid,p_contact uuid,p_from uuid,p_to uuid,p_reason text,p_family text[])
returns text[] language plpgsql security definer set search_path='' as $$
begin
  if p_reason is distinct from 'given' then raise exception 'unknown reason' using errcode='22023'; end if;
  return weft.contact_handover_move(p_call,p_contact,p_from,p_to,p_reason,p_family);
end $$;

alter table weft.notifications drop constraint notifications_kind,
  add constraint notifications_kind check(kind in('task_assigned','assistant_confirmation','assistant_reuse',
    'assistant_connected','ai_limit','mail_blocked','mail_expiring','ai_suspended','meta_request','meta_review',
    'meta_expiring','meta_blocked','meta_queue','wa_waiting','contact_received','contact_lost','contact_taken',
    'contact_taken_team'));

-- Both reasons share the move, the notices, the trace and the undo of 0144.
-- Who takes a contact gives nothing, so nobody's right to give is asked of the
-- relatives: only whether the person may receive them.
do $$
declare
  c record; body text;
  lost constant text:='''contact_lost'''; bell constant text:='''contact_lost'',''contact_taken'',''contact_taken_team''';
  handed constant text:='''core.contact.handed_over'''; either constant text:='in(''core.contact.handed_over'',''core.contact.taken'')';
  family constant text:='''name''=any(weft.visible_fields(p_giver,''contact'',f.id,array[f.site_id],f.assignee))
      and weft.grant_covers(p_giver,''contact'',''update'',''{assignee}'',f.id,array[f.site_id],f.assignee)
      and weft.contact_receiver_allowed';
begin
  for c in select * from(values
    ('contact_handover_move(uuid,uuid,uuid,uuid,text,text[])','p_call,'||handed,
      'p_call,case p_reason when ''taken'' then ''core.contact.taken'' else ''core.contact.handed_over'' end'),
    ('contact_handover_move(uuid,uuid,uuid,uuid,text,text[])','='||handed,' '||either),
    ('contact_handover_move(uuid,uuid,uuid,uuid,text,text[])','if p_reason is distinct from ''given'' then',
      'if p_reason is null or p_reason not in(''given'',''taken'') then'),
    ('contact_handover_move(uuid,uuid,uuid,uuid,text,text[])','contact_handover_family(person,',
      'contact_handover_family(case p_reason when ''given'' then person end,'),
    ('contact_handover_move(uuid,uuid,uuid,uuid,text,text[])','p_from,''contact_lost''',
      'p_from,case p_reason when ''taken'' then ''contact_taken'' else ''contact_lost'' end'),
    ('contact_handover_family(uuid,uuid,uuid)',family,
      '(p_giver is null or '||replace(family,E'\n'||'      and weft.contact_receiver',')'||E'\n'||'      and weft.contact_receiver')),
    ('contact_handover_running(uuid)',handed,handed||',''core.contact.taken'''),
    ('contact_unmerge_work(uuid,uuid,uuid)','='||handed,' '||either),
    ('contact_handover_notice(uuid,text,uuid,uuid,integer)',lost,bell),
    ('notification_visible(uuid,weft.notifications)',lost,bell),
    ('notification_view(uuid,weft.notifications)',lost,bell),
    ('notification_open(uuid)',lost,bell),
    ('contact_holder_for(uuid)','='||handed,' '||either),
    ('record_history_for(text,uuid,uuid)','='||handed,' '||either),
    ('record_history_for(text,uuid,uuid)','(a.body->''previous''->>1)::uuid))','(a.body->''previous''->>1)::uuid),
          ''left'',(select weft.contact_giver_left(viewer,f) from weft.audit_facts f where f.company_id=a.company_id and f.id=a.fact_id))'),
    -- The undo of both is to give the contact back.
    ('history_inverse(uuid,weft.audit_facts)','if f.action_id is distinct from '||handed||' then',
      'if coalesce(f.action_id,'''') not '||either||' then'),
    ('history_inverse(uuid,weft.audit_facts)','l.action_id=f.action_id','l.action_id '||either),
    ('history_inverse(uuid,weft.audit_facts)','p_person::text,f.action_id,1','p_person::text,'||handed||',1'),
    ('history_inverse(uuid,weft.audit_facts)','''action'',f.action_id||''@1''','''action'',''core.contact.handed_over@1'''),
    -- The people responsible read which contact it was, when they read its name.
    ('notification_view(uuid,weft.notifications)','''canOpen'',(select',
      '''contactName'',(select c.name from weft.contacts c where p_notification.kind=''contact_taken_team''
        and c.company_id=p_notification.company_id and c.id=p_notification.subject_id
        and ''name''=any(weft.visible_fields(p_person,''contact'',c.id,array[c.site_id],c.assignee))),
      ''canOpen'',(select')
  ) x(fn,was,now) loop
    body:=pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if length(body)-length(replace(body,c.was,''))<>length(c.was) then
      raise exception 'unexpected definition of %: %',c.fn,c.was;
    end if;
    execute replace(body,c.was,c.now);
  end loop;
end $$;

-- A person who is not active can lose a contact and never receive one, so the
-- undo of that hand-over is closed. Who could have chosen it reads why.
create function weft.contact_giver_left(p_person uuid,f weft.audit_facts) returns boolean
language plpgsql stable set search_path='' as $$
begin
  if not exists(select from weft.audit_content a
      join weft.contacts c on c.company_id=a.company_id and c.id=f.target_id and c.assignee=(a.body->'previous'->>1)::uuid
      join weft_auth.users u on u.id=(a.body->'previous'->>0)::uuid and u.deactivated_at is not null
    where a.company_id=f.company_id and a.fact_id=f.id and f.outcome='succeeded'
      and f.action_id in('core.contact.handed_over','core.contact.taken')) then return false; end if;
  perform weft.audit_admitted('user',p_person::text,'core.contact.handed_over',1,'contact',f.target_id);
  return true;
exception when insufficient_privilege then return false;
end $$;
create or replace function weft.history_undo_target(p_kind text,p_anchor uuid,p_fact uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(weft.history_inverse(v.person,f)-'input',
    case when weft.contact_giver_left(v.person,f) then '{"left":true}'::jsonb end)
  from (select weft.require_full_person() person) v,weft.history_anchor_fact(p_kind,p_anchor,p_fact) f
$$;

-- The contact with exactly this phone number or email address, compared whole
-- by the keys of the duplicate check (0017). When more contacts have it, the one
-- that also has this name, or none. None for a person whose role does not tell
-- them that a contact exists, where it is and who has it.
create function weft.contact_take_match(p_person uuid,p_name text,p_email text,p_phone text) returns uuid
language sql stable set search_path='' as $$
  with found as (
    select c.id,exists(select from weft.duplicate_keys n where n.company_id=c.company_id and n.contact_id=c.id
      and n.kind='name' and n.key=weft.duplicate_name_key(p_name)) named
    from weft.contacts c where c.company_id=weft.require_company() and c.merged_into is null and c.erased_at is null
      and exists(select from weft.duplicate_keys k where k.company_id=c.company_id and k.contact_id=c.id
        and (k.kind,k.key) in(('email',weft.duplicate_email_key(p_email)),('phone',weft.duplicate_phone_key(p_phone))))
  ), sure as (
    select id,count(*) over() n from found where named or not exists(select from found f where f.id<>found.id)
  )
  select id from sure where n=1 and weft.grant_covers(p_person,'contact_duplicate','read','{exists,site,assignee}',null,null,null)
$$;

-- Ten contacts in 24 hours, relatives included. weft.contact_take asks before the
-- contact and not for its relatives, so the last one may bring its family over ten.
create function weft.contact_takes_spent(p_person uuid) returns boolean
language sql stable set search_path='' as $$
  select count(*)>=10 from weft.audit_facts where company_id=weft.require_company()
    and actor_kind='user' and actor_name=p_person::text and action_id='core.contact.taken' and outcome='succeeded'
    and occurred_at>statement_timestamp()-interval '24 hours'
$$;

-- What a colleague may take with these values, for the server only: a page
-- shows who has the contact and how many relatives would follow, never an id or
-- a name of a contact. The question costs one of the 30 checks (0017), unless
-- a check of this person was paid for in this same transaction.
create function weft.contact_take_for(p_name text,p_email text,p_phone text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare company uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential(); c weft.contacts;
begin
  if not exists(select from weft.duplicate_checks d where d.person=viewer and d.xmin=pg_current_xact_id()::xid)
    and not weft.spend_duplicate_check(company,viewer,null,null) then return '{"state":"limited"}'; end if;
  select k.* into c from weft.contacts k where k.company_id=company
    and k.id=weft.contact_take_match(viewer,p_name,p_email,p_phone) and weft.contact_receiver_allowed(viewer,k);
  if not found then return null; end if;
  if weft.contact_takes_spent(viewer) then return '{"state":"spent"}'; end if;
  return jsonb_build_object('state','ready','id',c.id,'from',c.assignee,
    'person',(select u.name from weft_auth.users u where u.id=c.assignee),
    'family',(select case when f<>'null' then (select coalesce(jsonb_agg(jsonb_build_object('id',m->'id','from',m->'from')),'[]')
      from jsonb_array_elements(f) m) end from weft.contact_handover_family(null,c.id,viewer) f));
end $$;

-- Takes p_contact from p_from. The move comes first: it takes the team lock and
-- proves the session, and each refusal after it undoes everything. A relative
-- follows the call p_via that takes the contact in this same transaction.
create function weft.contact_take(p_call uuid,p_contact uuid,p_from uuid,p_name text,p_email text,p_phone text,
  p_family text[],p_via uuid)
returns text[] language plpgsql security definer set search_path='' as $$
declare
  company uuid:=weft.require_company();
  person uuid:=weft.require_web_credential();
  kept text[]:=weft.contact_handover_move(p_call,p_contact,p_from,person,'taken',p_family);
  c weft.contacts;
  boss uuid;
begin
  if (p_via is null and weft.contact_take_match(person,p_name,p_email,p_phone) is distinct from p_contact)
    or (p_via is not null and not exists(select from weft.team_effects e join weft.contact_relations r
      on r.company_id=e.company_id and r.type='family'
      and r.first_id=least(e.target_id,p_contact) and r.second_id=greatest(e.target_id,p_contact)
      where e.company_id=company and e.id=p_via and not e.recorded
        and e.action_id='core.contact.taken' and e.actor_name=person::text)) then
    raise exception 'the phone number or email address is not of this contact' using errcode='42501';
  end if;
  if p_via is null and weft.contact_takes_spent(person) then
    raise exception 'too many contacts taken in one day' using errcode='54000';
  end if;
  -- The people responsible are those of the site who can give any contact of it.
  -- With none there, those of the company: somebody always hears of it.
  select * into strict c from weft.contacts where company_id=company and id=p_contact;
  for boss in
    with able as (select u.id,exists(select from weft.user_sites s where s.user_id=u.id and s.site_id=c.site_id) here
      from weft_auth.users u where u.deactivated_at is null and u.id not in(person,p_from)
        and weft.grant_covers(u.id,'contact','update','{assignee}',null,array[c.site_id],null))
    select id from able where here or not exists(select from able where here) order by id
  loop
    perform weft.contact_handover_notice(boss,'contact_taken_team',p_contact,person,0);
  end loop;
  return kept;
end $$;

revoke all on function weft.contact_hand_over(uuid,uuid,uuid,uuid,text,text[]),weft.contact_take_match(uuid,text,text,text),
  weft.contact_takes_spent(uuid),weft.contact_giver_left(uuid,weft.audit_facts),weft.contact_take_for(text,text,text),
  weft.contact_take(uuid,uuid,uuid,text,text,text,text[],uuid) from public;
grant execute on function weft.contact_hand_over(uuid,uuid,uuid,uuid,text,text[]),weft.contact_take_for(text,text,text),
  weft.contact_take(uuid,uuid,uuid,text,text,text,text[],uuid) to weft_business;
