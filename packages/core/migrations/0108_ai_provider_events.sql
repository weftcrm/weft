-- SPDX-License-Identifier: AGPL-3.0-only
-- Snapshot only the two routing identifiers. Bell reads do not need access
-- to the consent history, even after the owner authorizes a different route.
alter table weft.notifications drop constraint notifications_kind,
  add column expected_provider text,
  add column reported_provider text,
  add constraint notifications_kind check(kind in
    ('task_assigned','assistant_confirmation','assistant_reuse','assistant_connected','ai_limit','mail_blocked','mail_expiring','ai_suspended'));

alter function weft.notification_visible(uuid,weft.notifications) rename to notification_visible_before_suspension;
create function weft.notification_visible(p_person uuid,p_notification weft.notifications)
returns boolean language sql stable set search_path='' as $$
  select case when p_notification.kind ='ai_suspended' then
    p_person=p_notification.recipient and weft.conversation_owner(p_person)
    else weft.notification_visible_before_suspension(p_person,p_notification) end
$$;
revoke all on function weft.notification_visible(uuid,weft.notifications) from public;

alter function weft.notification_view(uuid,weft.notifications) rename to notification_view_before_suspension;
create function weft.notification_view(p_person uuid,p_notification weft.notifications)
returns jsonb language sql stable set search_path='' as $$
  select case when p_notification.kind ='ai_suspended' then
    jsonb_build_object('id',p_notification.id,'kind',p_notification.kind,
      'createdAt',p_notification.created_at,'read',p_notification.read_at is not null,
      'expected',p_notification.expected_provider,'received',p_notification.reported_provider)
    else weft.notification_view_before_suspension(p_person,p_notification) end
  where weft.notification_visible(p_person,p_notification)
$$;
revoke all on function weft.notification_view(uuid,weft.notifications) from public;

-- Only the owner's opt-in and withdrawal carry a human decision maker.
alter table weft.ai_provider_decisions alter column decided_by drop not null;
create function weft.ai_provider_event() returns trigger language plpgsql set search_path='' as $$
declare person uuid; event jsonb;
begin
  if left(new.terms,1)<>'{' then return new; end if;
  event:=new.terms::jsonb;
  if event->>'status' in ('active','suspended','prices','unavailable') then
    new.decided_by:=null;
  end if;
  if event->>'status'='suspended' then
    for person in select u.id from weft_auth.users u
      where u.deactivated_at is null and weft.conversation_owner(u.id) order by u.id
    loop
      perform weft.notification_person_lock(new.company_id,person);
      insert into weft.notifications(company_id,id,recipient,kind,subject_id,in_bell,emailed,expected_provider,reported_provider)
        values(new.company_id,gen_random_uuid(),person,'ai_suspended',new.id,true,false,new.supplier,event->>'received');
      delete from weft.notifications where company_id=new.company_id and id in (
        select n.id from weft.notifications n where n.company_id=new.company_id and n.recipient=person
        order by n.created_at desc,n.id desc offset (weft.notification_limits()->>'stored')::int);
    end loop;
  end if;
  return new;
end $$;
revoke all on function weft.ai_provider_event() from public;
create trigger ai_provider_event before insert on weft.ai_provider_decisions
  for each row execute function weft.ai_provider_event();

-- Resolve both purposes from the installed caller. No consent codes, instructions
-- or proof contents come from the provider. Recheck assignment and site as well.
create function weft.ai_health_card(caller uuid, destination text, people jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.connector_owner();
  card jsonb; evidence jsonb; medical text; sharing text; person jsonb; subject uuid;
begin
  if jsonb_typeof(people) is distinct from 'array' or jsonb_array_length(people) not between 1 and 32
    then return null; end if;
  select manifest into card from weft.plugins where company_id=tenant and id=caller and state='enabled';
  evidence:=card#>'{data,consentEvidence}';
  medical:=evidence#>>'{ai,health}';
  sharing:=evidence#>>array['ai','providers',destination];
  if (medical<>sharing and (evidence->'purposes') ? medical and (evidence->'purposes') ? sharing)
    is not true then return null; end if;
  for person in select value from jsonb_array_elements(people) loop
    subject:=(person->>'subject')::uuid;
    if not exists(select from weft.contacts c where c.company_id=tenant and c.id=subject
      and c.merged_into is null and weft.company_contact_allowed(viewer,c,true,false))
      or not exists(select from weft.plugin_company_records h
        join weft.plugin_company_records a on a.company_id=h.company_id and a.plugin=h.plugin
        where h.company_id=tenant and h.plugin=caller and h.id=(person#>>'{health,state}')::uuid
          and a.id=(person#>>'{provider,state}')::uuid and a.id<>h.id
          and (person#>>'{health,proof}')::uuid<>(person#>>'{provider,proof}')::uuid)
      or weft.valid_evidence(subject,medical,person->'health') is not true
      or weft.valid_evidence(subject,sharing,person->'provider') is not true
      then return null; end if;
  end loop;
  return card;
exception when data_exception then return null;
end $$;
revoke all on function weft.ai_health_card(uuid,text,jsonb) from public;
grant execute on function weft.ai_health_card(uuid,text,jsonb) to weft_business;
