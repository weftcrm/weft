-- SPDX-License-Identifier: AGPL-3.0-only
-- Keep the last approval separate from progress so it survives partial saves.
alter table weft.companies
  add column acceptance_version text,
  add column acceptance_approval jsonb;

do $$
declare
  prior text := pg_catalog.current_setting('weft.company_id',true);
  version_id text;
  company uuid;
begin
  alter table weft.companies no force row level security;
  for company in select id from weft.companies where acceptance='11111111' loop
    -- Never treat an unidentified legacy approval as approval of a later checkout.
    version_id := coalesce(nullif(pg_catalog.current_setting('weft.source_version',true),''),'unknown');
    perform pg_catalog.set_config('weft.company_id',company::text,true);
    -- A completed checklist's last successful change is its approval.
    -- Do not invent a person or date if retention already removed the fact.
    update weft.companies set acceptance_version=version_id,
      acceptance_approval=pg_catalog.jsonb_build_object('version',version_id) ||
        coalesce((select pg_catalog.jsonb_build_object('actor',actor_name,'at',occurred_at)
          from weft.audit_facts where company_id=company
            and action_id='core.acceptance.changed' and outcome='succeeded'
          order by occurred_at desc limit 1), '{}'::jsonb)
      where id=company;
  end loop;
  perform pg_catalog.set_config('weft.company_id',coalesce(prior,''),true);
  alter table weft.companies force row level security;
end
$$;

drop function weft.acceptance_checklist(text);
create function weft.acceptance_checklist(p_steps text, p_version text) returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  company uuid := weft.require_company();
  person uuid;
  prior text;
  approval jsonb;
  receipt text[];
  fact uuid := pg_catalog.gen_random_uuid();
begin
  perform weft.lock_team(company);
  person := weft.require_full_person();
  if not exists (select from weft.user_roles u join weft.roles r on r.id=u.role_id
      where u.user_id=person and r.ready_key='owner') then return null; end if;
  if (p_version is null and p_steps is not null) or p_version !~ '^[0-9a-f]{40}$' then
    raise exception 'a source commit is required to save the checklist';
  end if;
  select case when acceptance_version is null or acceptance_version=p_version
              then acceptance else '00000000' end, acceptance_approval
    into strict prior, approval from weft.companies where id=company;
  if p_steps is not null and p_steps<>prior then
    perform weft.open_action_attempt(fact,'user',person::text,'web','core.acceptance.changed',1,
      'company',company,'acceptance',60);
    perform weft.team_effect(fact,'core.acceptance.changed','company',company);
    receipt := array[prior,p_steps,p_version];
    update weft.team_effects set previous=receipt where id=fact;
    perform weft.write_action_fact(fact,'succeeded','user',person::text,'web',
      'core.acceptance.changed',1,'company',company,pg_catalog.jsonb_build_object('previous',receipt));
    if p_steps='11111111' then
      select pg_catalog.jsonb_build_object('version',p_version,'actor',actor_name,'at',occurred_at)
        into strict approval from weft.audit_facts where id=fact;
    end if;
    update weft.companies set acceptance=p_steps, acceptance_version=p_version,
      acceptance_approval=approval where id=company;
    perform weft.close_attempt_row(fact);
    prior := p_steps;
  end if;
  if approval->>'actor' is not null then
    approval := approval || pg_catalog.jsonb_build_object('name',
      (select name from weft_auth.users where id=(approval->>'actor')::uuid));
  end if;
  return pg_catalog.jsonb_build_object('steps',prior,'version',p_version,'approval',approval);
end
$$;
revoke all on function weft.acceptance_checklist(text,text) from public;
grant execute on function weft.acceptance_checklist(text,text) to weft_business;
