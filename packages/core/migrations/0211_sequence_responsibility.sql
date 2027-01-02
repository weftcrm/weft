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
  else
    new.edition := old.edition+1;
    -- The ordinary editor (including the previous release) cannot undo
    -- an explicit registry hold by saving steps with active=true.
    if new.updated_at is distinct from old.updated_at and old.hold is not null then
      if not new.active then new.hold := 'manual'; end if;
    end if;
  end if;
  if new.hold is not null then new.active := false; end if;
  new.definition_revision := gen_random_uuid();
  return new;
end $$;
revoke all on function weft.sequence_edition() from public;
create trigger sequence_edition before insert or update on weft.conversation_sequences
  for each row execute function weft.sequence_edition();

-- Team writers and delivery already serialize on the same team lock. A
-- restored role never silently releases the hold. A manual pause takes priority.
create function weft.sequence_owner_lost() returns trigger
language plpgsql security definer set search_path='' as $$
declare person uuid; prior text := current_setting('weft.company_id',true);
begin
  if tg_table_name='team_effects' then person := new.target_id;
  else
    -- Offline role maintenance may have no session company.
    perform set_config('weft.company_id',old.company_id::text,true);
    person := old.user_id;
  end if;
  if not weft.sequence_owner(person) then
    update weft.conversation_sequences set active=false,
      hold=case when active or hold in ('access','resuming') then 'access' else 'manual' end
      where company_id=weft.require_company() and responsible=person
        and not historical and web_site is null;
  end if;
  perform set_config('weft.company_id',prior,true);
  return null;
end $$;
revoke all on function weft.sequence_owner_lost() from public;
create trigger sequence_owner_left after update of recorded on weft.team_effects
  for each row when (new.recorded and not old.recorded and new.action_id='core.person.deactivated')
  execute function weft.sequence_owner_lost();
create trigger sequence_role_lost after delete or update of role_id,user_id on weft.user_roles
  for each row execute function weft.sequence_owner_lost();

-- Do not read enrollments, even to decide whether to offer the results link.
-- Free-form names, slugs, filters, channel keys and message bodies are absent.
create function weft.automation_register() returns setof jsonb
language plpgsql volatile security definer set search_path='' as $$
declare choices jsonb; enabled boolean; viewer uuid := weft.automation_owner(); r jsonb;
begin
  -- Keep the engine's eligibility and revision decisions. Never collect
  -- older receipts to look for a visible one. A record rule can change
  -- source so today's scope alone cannot authorize its last successful run.
  for r in select a-'name'-'history' from weft.automation_list() a order by a->>'id' loop
    if not (r->'choices' @> jsonb_build_array(jsonb_build_object('id',viewer)))
       or (r->>'trigger'='core.record.saved@1' and r->>'result'='saved' and not exists(
         select from weft.automation_results h join weft.audit_facts f
           on f.company_id=h.company_id and f.id=h.id and f.target_kind='record'
         where h.company_id=weft.require_company() and h.rule_id=(r->>'id')::uuid
           and h.at_time=(r->>'at')::timestamptz and h.outcome='saved'
           and weft.automation_record_readable(viewer,f.target_id))) then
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
    select jsonb_build_object('kind','sequence','id',s.id,'trigger',s.trigger_kind,
      'authorId',s.responsible,'author',u.name,'version',s.edition,'revision',s.definition_revision,
      'paused',not s.active,'hold',s.hold,'enabled',enabled,'choices',coalesce(choices,'[]'::jsonb))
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
  if not exists(select from weft.conversation_sequences where company_id=company
      and (hold='resuming' or (active and responsible is not null and not weft.sequence_owner(responsible))))
    then return; end if;
  perform weft.lock_team(company);
  if not weft.conversations_enabled() then return; end if;
  -- Also cover offline account maintenance outside a company transaction.
  update weft.conversation_sequences set active=false,hold='access'
    where company_id=company and active and responsible is not null and not weft.sequence_owner(responsible);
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
