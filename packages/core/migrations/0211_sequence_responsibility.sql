-- SPDX-License-Identifier: AGPL-3.0-only
-- A definition has one owner. Its enrollments keep their own authors, frozen
-- steps and receipts. Both the old and new dispatchers require s.active.
alter table weft.conversation_sequences
  add column responsible uuid,
  add column definition_revision uuid,
  add column edition integer,
  add column hold text;

create function weft.sequence_owner(person uuid) returns boolean
language sql stable set search_path='' as $$
  select weft.conversation_owner(person) and exists(
    select from weft_auth.users where id=person and deactivated_at is null)
$$;
revoke all on function weft.sequence_owner(uuid) from public;

-- Never infer a new owner from whoever happens to read the page first.
-- Preserve the existing active bit even if neither historical editor remains.
do $$
declare company uuid; prior text := current_setting('weft.company_id',true);
begin
  alter table weft.companies no force row level security;
  for company in select id from weft.companies loop
    perform set_config('weft.company_id',company::text,true);
    update weft.conversation_sequences set edition=1,definition_revision=gen_random_uuid(),
      hold=case when not active then 'manual' end,
      responsible=case when weft.sequence_owner(updated_by) then updated_by
                       when weft.sequence_owner(created_by) then created_by end
      where company_id=company and not historical and web_site is null;
  end loop;
  alter table weft.companies force row level security;
  perform set_config('weft.company_id',prior,true);
end $$;

create function weft.sequence_edition() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.historical or new.web_site is not null then return new; end if;
  if tg_op='INSERT' then
    new.responsible := new.updated_by;
    new.edition := 1;
    if not new.active then new.hold := 'manual'; end if;
  else
    new.edition := old.edition+1;
    -- The editor in either release can pause, never restart. Only the
    -- worker clears a resuming hold after recalculating the calendar.
    if new.updated_at is distinct from old.updated_at then
      new.hold := case when not new.active then 'manual' else old.hold end;
    end if;
    if not new.active and new.hold is null then new.hold := 'manual'; end if;
  end if;
  if new.hold is not null then new.active := false; end if;
  new.definition_revision := gen_random_uuid();
  return new;
end $$;
revoke all on function weft.sequence_edition() from public;
create trigger sequence_edition before insert or update on weft.conversation_sequences
  for each row execute function weft.sequence_edition();

-- A missing owner on a legacy definition is distinct from a lost owner.
-- Project the same live state even before the next dispatch or recovery.
create function weft.sequence_hold(s weft.conversation_sequences) returns text
language sql stable set search_path='' as $$
  select case when s.hold='manual' then 'manual'
    when s.responsible is not null and not weft.sequence_owner(s.responsible) then 'access'
    else s.hold end
$$;
revoke all on function weft.sequence_hold(weft.conversation_sequences) from public;

create function weft.sequence_holds() returns table(id uuid, hold text)
language sql stable security definer set search_path='' as $$
  select s.id,weft.sequence_hold(s) from weft.conversation_sequences_list() visible
    join weft.conversation_sequences s on s.id=visible.id and s.company_id=weft.require_company()
    where s.web_site is null
$$;
revoke all on function weft.sequence_holds() from public;
grant execute on function weft.sequence_holds() to weft_business;

-- Team writers and both delivery passes take the team lock. A restored
-- role never silently releases a hold. Manual pauses keep their reason.
create function weft.sequence_guard(person uuid) returns void
language sql volatile set search_path='' as $$
  update weft.conversation_sequences set active=false,hold='access'
    where company_id=weft.require_company() and not historical and web_site is null
      and (active or hold='resuming') and responsible is not null
      and (person is null or responsible=person) and not weft.sequence_owner(responsible)
$$;
revoke all on function weft.sequence_guard(uuid) from public;

create function weft.sequence_owner_lost() returns trigger
language plpgsql security definer set search_path='' as $$
declare person uuid; prior text := current_setting('weft.company_id',true);
begin
  if tg_table_name='team_effects' then person := new.target_id;
  else
    -- Offline role maintenance may have no session company.
    perform set_config('weft.company_id',old.company_id::text,true);
    if tg_table_name='user_roles' then person := old.user_id; end if;
  end if;
  if person is null or not weft.sequence_owner(person) then
    perform weft.sequence_guard(person);
  end if;
  perform set_config('weft.company_id',prior,true);
  return null;
end $$;
revoke all on function weft.sequence_owner_lost() from public;
create trigger sequence_owner_left after update of recorded on weft.team_effects
  for each row when (new.recorded and not old.recorded and new.action_id='core.person.deactivated')
  execute function weft.sequence_owner_lost();
-- import_team deletes and recreates memberships in one transaction.
create constraint trigger sequence_role_lost after delete or update of role_id,user_id,company_id on weft.user_roles
  deferrable initially deferred for each row execute function weft.sequence_owner_lost();
create constraint trigger sequence_owner_role after update of ready_key on weft.roles
  deferrable initially deferred for each row when (old.ready_key='owner' and new.ready_key is distinct from 'owner')
  execute function weft.sequence_owner_lost();

-- The previous release and direct SQL callers still have the original
-- dispatcher. Fail the whole transaction before it can return a delivery
-- or advance a step if an offline change escaped the team lock.
create function weft.sequence_delivery_check() returns trigger
language plpgsql security definer set search_path='' as $$
declare s weft.conversation_sequences;
begin
  select d.* into s from weft.conversation_sequence_enrollments e
    join weft.conversation_sequences d on d.company_id=e.company_id and d.id=e.sequence_id
    where e.company_id=new.company_id and e.id=split_part(new.client_key,':',2)::uuid
      and not d.historical and d.web_site is null for share of d;
  if found and s.responsible is not null then
    perform from weft_auth.users u join weft.user_roles m on m.user_id=u.id
      join weft.roles r on r.company_id=m.company_id and r.id=m.role_id
      where u.id=s.responsible and u.deactivated_at is null and m.company_id=s.company_id
        and r.ready_key='owner' for share of u,m,r;
    if not found or not s.active then raise insufficient_privilege; end if;
  end if;
  return new;
end $$;
revoke all on function weft.sequence_delivery_check() from public;
create trigger sequence_delivery_check before insert on weft.conversation_messages
  for each row when (new.direction='outbound' and not new.imported and new.delivery_status='queued'
    and new.client_key ~ '^seq:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}:step:[0-9]+$')
  execute function weft.sequence_delivery_check();

-- Never consult enrollments to decide whether to offer the results link.
create function weft.automation_register() returns setof jsonb
language plpgsql volatile security definer set search_path='' as $$
declare choices jsonb; enabled boolean; viewer uuid := weft.automation_owner(); r jsonb;
begin
  -- Contact rules keep a fixed contact and choices already check its
  -- visibility. A record rule can change source. Resolve only the exact
  -- last receipt, including failures whose effect was rolled back.
  for r in select a-'history' from weft.automation_list() a order by a->>'id' loop
    if not (r->'choices' @> jsonb_build_array(jsonb_build_object('id',viewer))) then
      r := r || jsonb_build_object('name',null,'result',null,'at',null,'resultVersion',null);
    elsif r->>'trigger'='core.record.saved@1' and r->>'result' is not null and not exists(
      select from weft.automation_results h
        left join weft.audit_facts f on f.company_id=h.company_id and f.id=h.id and f.target_kind='record'
        left join weft.automation_record_events e on e.company_id=h.company_id and e.rule_id=h.rule_id
          and e.seq=h.occurrence::bigint
      where h.company_id=weft.require_company() and h.rule_id=(r->>'id')::uuid
        and h.at_time=(r->>'at')::timestamptz and h.outcome=r->>'result'
        and ((h.occurrence is null and f.id is null and h.outcome='access')
          or weft.automation_record_readable(viewer,coalesce(f.target_id,e.record_id)))) then
      r := r || jsonb_build_object('result',null,'at',null,'resultVersion',null);
    end if;
    return next (r-'action') || jsonb_build_object('kind','rule','effect',case r->>'action'
      when 'core.contact.activity_added@1' then 'task'
      when 'core.contact.custom_value_changed@1' then 'field'
      when 'core.record.notified@1' then 'notify'
      when 'core.contact.status_notified@1' then 'notify'
      else 'plugin' end);
  end loop;
  enabled := weft.conversations_enabled();
  select jsonb_agg(jsonb_build_object('id',u.id,'name',u.name) order by u.name,u.id)
    into choices from weft_auth.users u where weft.sequence_owner(u.id);
  return query
    select jsonb_build_object('kind','sequence','id',s.id,'name',s.name,'trigger',s.trigger_kind,
      'authorId',s.responsible,'author',u.name,'version',s.edition,'revision',s.definition_revision,
      'paused',weft.sequence_hold(s) is not null,'hold',weft.sequence_hold(s),'enabled',enabled,'choices',coalesce(choices,'[]'::jsonb))
    from weft.conversation_sequences s left join weft_auth.users u on u.id=s.responsible
    where s.company_id=weft.require_company() and not s.historical and s.web_site is null
    order by s.id;
end $$;
revoke all on function weft.automation_register() from public;
grant execute on function weft.automation_register() to weft_business;

create function weft.sequence_transfer(p_call uuid,p_id uuid,p_op text,p_revision uuid,p_owner uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare viewer uuid := weft.automation_owner(); s weft.conversation_sequences;
begin
  perform weft.team_effect(p_call,'core.conversations.sequence.changed','user',viewer);
  select * into s from weft.conversation_sequences
    where company_id=weft.require_company() and id=p_id and not historical and web_site is null for update;
  if not found or p_revision is distinct from s.definition_revision or p_op is null
    or p_op not in ('pause','assign','resume') then return '{"changed":false}'; end if;
  s.hold := weft.sequence_hold(s);
  s.active := s.hold is null;
  if p_op='pause' then
    if not s.active and s.hold is distinct from 'resuming' then return '{"changed":false}'; end if;
    s.hold := 'manual';
  else
    if not weft.sequence_owner(p_owner) or s.hold='resuming' then return '{"changed":false}'; end if;
    s.responsible := p_owner;
    if not s.active and p_op='assign' then s.hold := 'manual'; end if;
    if p_op='resume' then
      if s.active or not weft.conversations_enabled() then return '{"changed":false}'; end if;
      s.hold := 'resuming';
    end if;
  end if;
  update weft.conversation_sequences set responsible=s.responsible,hold=s.hold
    where company_id=s.company_id and id=s.id;
  return '{"changed":true}';
end $$;
revoke all on function weft.sequence_transfer(uuid,uuid,text,uuid,uuid) from public;
grant execute on function weft.sequence_transfer(uuid,uuid,text,uuid,uuid) to weft_business;

create function weft.sequence_run_now() returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
  perform weft.lock_team(weft.require_company());
  perform weft.automation_owner();
  perform weft.sequence_guard(null);
  return weft.conversation_sequences_run_now();
end $$;
revoke all on function weft.sequence_run_now() from public;
grant execute on function weft.sequence_run_now() to weft_business;

-- Only the worker touches pending steps. The owner's request has constant
-- work per definition regardless of other sites. Keep the old dispatcher
-- closed until rescheduling commits, including during a signed return.
create function weft.sequence_restart() returns void
language plpgsql volatile security definer set search_path='' as $$
declare
  company uuid := weft.require_company();
  s weft.conversation_sequences;
  e weft.conversation_sequence_enrollments;
  step jsonb; zone text; resumed timestamptz;
begin
  perform weft.lock_team(company);
  perform weft.sequence_guard(null);
  if not weft.conversations_enabled() then return; end if;
  resumed := clock_timestamp();
  for s in select * from weft.conversation_sequences where company_id=company
      and hold='resuming' and not historical and web_site is null order by id for update loop
    if not weft.sequence_owner(s.responsible) then
      update weft.conversation_sequences set hold='access' where company_id=company and id=s.id;
      continue;
    end if;
    for e in select * from weft.conversation_sequence_enrollments
        where company_id=company and sequence_id=s.id and state='active'
          and next_due_at<=resumed and uncertain_step is null and not imported
        order by id for update loop
      zone := weft.conversation_team_zone(e.contact_id,
        (select time_zone from weft.activities where company_id=company and id=e.activity_id));
      if e.trigger_kind='before_appointment' then
        perform weft.conversation_skip_expired(e.id,zone,resumed);
      else
        step := e.step_snapshot->(e.current_step-1);
        update weft.conversation_sequence_enrollments set next_due_at=weft.conversation_sequence_due(
          resumed,(step->>'delayMinutes')::integer,step->>'sendHourLocal',step->>'sendHourUtc',zone,'after')
          where company_id=company and id=e.id;
        perform weft.conversation_sequence_audit('core.conversations.sequence.recalculated',e.id);
      end if;
      update weft.conversation_sequence_enrollments set revision=gen_random_uuid(),updated_at=resumed
        where company_id=company and id=e.id;
    end loop;
    update weft.conversation_sequences set active=true,hold=null where company_id=company and id=s.id;
  end loop;
end $$;
revoke all on function weft.sequence_restart() from public;
grant execute on function weft.sequence_restart() to weft_jobs;
