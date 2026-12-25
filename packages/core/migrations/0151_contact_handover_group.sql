-- SPDX-License-Identifier: AGPL-3.0-only
-- The contacts of a colleague who leaves pass in one go, each by the call of
-- 0144: the contacts that cannot pass stay, and the others pass. An assistant
-- may propose to give one contact, and a person confirms it in Weft.

-- One notice for the whole group to each person. handover is the group,
-- contacts how many passed in it.
alter table weft.notifications add column handover uuid,add column contacts integer;
create unique index notifications_handover on weft.notifications(company_id,recipient,handover) where handover is not null;
do $$
declare c record; body text;
begin
  for c in select * from(values
    -- A later word on one contact does not take away the notice of a group.
    ('contact_handover_notice(uuid,text,uuid,uuid,integer)','subject_id=p_contact','subject_id=p_contact and handover is null'),
    ('notification_visible(uuid,weft.notifications)','c.erased_at is null)',
      'c.erased_at is null) or p_notification.recipient=p_person and p_notification.contacts>1'),
    -- A notice about more contacts opens none of them.
    ('notification_view(uuid,weft.notifications)','''canOpen'',(select c.merged_into is null',
      '''contacts'',coalesce(p_notification.contacts,1),''canOpen'',(select coalesce(p_notification.contacts,1)=1 and c.merged_into is null'),
    -- The erasure of one contact (0148) leaves the notice of a group: it says how many, and names none.
    ('erase_subject(uuid)','and subject_id=p_subject','and subject_id=p_subject and coalesce(contacts,1)=1')
  ) x(fn,was,now) loop
    body:=pg_get_functiondef(('weft.'||c.fn)::regprocedure);
    if length(body)-length(replace(body,c.was,''))<>length(c.was) then
      raise exception 'unexpected definition of %: %',c.fn,c.was;
    end if;
    execute replace(body,c.was,c.now);
  end loop;
end $$;

-- Who may give any contact of a site: its owner or the person responsible for it.
create function weft.contact_group_allowed(p_person uuid,p_site uuid) returns boolean
language sql stable set search_path='' as $$
  select weft.grant_covers(p_person,'contact','update','{assignee}',null,array[p_site],null)
$$;

-- One contact of the group p_batch: the hand-over of 0144, then its two notices
-- join those of the contacts of the group that passed before it.
create function weft.contact_hand_over_group(p_call uuid,p_contact uuid,p_from uuid,p_to uuid,p_family text[],p_batch uuid)
returns text[] language plpgsql security definer set search_path='' as $$
declare
  company uuid:=weft.require_company();
  person uuid:=weft.require_web_credential();
  kept text[]:=weft.contact_handover_move(p_call,p_contact,p_from,p_to,'given',p_family);
  n weft.notifications;
begin
  if not weft.contact_group_allowed(person,(select site_id from weft.contacts where company_id=company and id=p_contact)) then
    raise exception 'only the person responsible gives the contacts of a colleague' using errcode='42501';
  end if;
  for n in select * from weft.notifications where company_id=company and recipient in(p_from,p_to) and subject_id=p_contact
      and actor=person and handover is null and kind in('contact_lost','contact_received') for update loop
    update weft.notifications set contacts=contacts+1,stays=stays+n.stays
      where company_id=company and recipient=n.recipient and handover=p_batch and actor=person;
    if found then delete from weft.notifications where company_id=company and id=n.id;
    else update weft.notifications set handover=p_batch,contacts=1 where company_id=company and id=n.id; end if;
  end loop;
  return kept;
end $$;

-- What the list of a colleague's contacts offers to the person responsible: who
-- can receive them and, for p_to, how each one stands. It names a contact and
-- its new person only as the viewer reads them.
create function weft.contact_group_for(p_from uuid,p_to uuid,p_contacts uuid[]) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare company uuid:=weft.require_company(); viewer uuid:=weft.require_full_person();
begin
  if cardinality(p_contacts)>100 then raise exception 'too many contacts' using errcode='22023'; end if;
  return (with own as materialized (
    select c from weft.contacts c where c.company_id=company and c.id=any(p_contacts) and c.merged_into is null
      and c.erased_at is null and weft.contact_group_allowed(viewer,c.site_id)
  ), example as materialized (
    -- One contact speaks for its site: a personal data request narrows the choice for its own contact only.
    select distinct on((c).site_id) c from own where p_to is null and (c).assignee=p_from
      order by (c).site_id,weft.rights_pending((c).id),(c).id
  )
  select jsonb_build_object('person',weft.person_name_for(viewer,p_from),'receiver',weft.person_name_for(viewer,p_to),
    'people',(select coalesce(jsonb_agg(jsonb_build_object('id',u.id,'name',u.name) order by lower(u.name),u.id),'[]')
      from weft_auth.users u where weft.activity_assignee_allowed(viewer,u.id)
        and exists(select from example e where weft.contact_receiver_allowed(u.id,e.c))),
    'contacts',(select coalesce(jsonb_agg(jsonb_build_object('id',(c).id,
        'name',case when 'name'=any(weft.visible_fields(viewer,'contact',(c).id,array[(c).site_id],(c).assignee)) then (c).name end)
      ||case when (c).assignee<>p_from then jsonb_build_object('why','passed','holder',weft.person_name_for(viewer,(c).assignee))
        when not weft.contact_receiver_allowed(p_to,c) then '{"why":"receiver"}'
        else jsonb_build_object('stops',weft.contact_handover_stops((c).id,p_from,p_to),
          'family',(select jsonb_agg(jsonb_build_object('id',m->'id','from',m->'from'))
            from jsonb_array_elements(nullif(weft.contact_handover_family(viewer,(c).id,p_to),'null')) m)) end
      order by lower((c).name),(c).id),'[]') from own where p_to is not null)));
end $$;

update weft_meta.actions set assistant='confirmable'
  where action_id='core.contact.handed_over' and action_version=1;
insert into weft_meta.assistant_reviews(tool,action_id) values('contact.hand_over','core.contact.handed_over');

-- An assistant may propose to give one contact, never to the person it works
-- for: it must not open private notes to them.
alter function weft.review_plan(text,uuid,jsonb,uuid) rename to review_before_handover;
create function weft.review_plan(p_action text,p_target uuid,p_input jsonb,p_origin uuid)
returns jsonb language plpgsql set search_path='' as $$
declare person uuid; c weft.contacts; receiver uuid; stops text[];
begin
  if p_action<>'core.contact.handed_over' then
    return weft.review_before_handover(p_action,p_target,p_input,p_origin);
  end if;
  person:=weft.require_full_person(); receiver:=(p_input->>'to')::uuid;
  select * into strict c from weft.contacts where company_id=weft.require_company() and id=p_target for update;
  if c.erased_at is not null
    or p_input is distinct from jsonb_build_object('from',c.assignee,'to',receiver,'reason','given')
    or receiver=person or not weft.contact_receiver_allowed(receiver,c)
    or not weft.grant_covers(person,'contact','read','{name,status}',c.id,array[c.site_id],c.assignee) then
    raise exception 'invalid hand-over' using errcode='42501';
  end if;
  stops:=weft.contact_handover_stops(c.id,c.assignee,receiver);
  return jsonb_build_object('steps',jsonb_build_array(weft.review_step(null,p_action,c.id,p_input)),
    'input',p_input,'snapshot',jsonb_build_object(
      'label',(select label from weft.assistant_connections where id=p_origin and level='write'),
      'view',jsonb_build_object('action',p_action,'target',c.id,'destination',null,
        'contacts',(select jsonb_build_array(jsonb_build_object('id',c.id,'name',c.name,
          'status',jsonb_build_object('label',s.label,'readyKey',s.ready_key)))
          from weft.contact_statuses s where s.id=c.status_id),
        'handover',jsonb_build_object('from',weft.person_name_for(person,c.assignee),
          'to',weft.person_name_for(person,receiver),'stops',stops),
        'timeZone',(select time_zone from weft.companies where id=weft.require_company())),
      'revision',encode(sha256(convert_to(to_jsonb(c)::text,'UTF8')),'hex')));
end $$;

revoke all on function weft.review_plan(text,uuid,jsonb,uuid),weft.contact_group_allowed(uuid,uuid),
  weft.contact_hand_over_group(uuid,uuid,uuid,uuid,text[],uuid),weft.contact_group_for(uuid,uuid,uuid[]) from public;
grant execute on function weft.contact_hand_over_group(uuid,uuid,uuid,uuid,text[],uuid),
  weft.contact_group_for(uuid,uuid,uuid[]) to weft_business;
