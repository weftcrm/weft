-- SPDX-License-Identifier: AGPL-3.0-only
-- Rules carry data only. The worker cannot supply a principal, payload, event or clock.
create table weft.automation_rules (
  company_id uuid not null,
  id uuid primary key default pg_catalog.gen_random_uuid(),
  name text not null check (pg_catalog.btrim(name) <> '' and pg_catalog.octet_length(name) <= 128),
  created_by uuid not null references weft_auth.users(id),
  author uuid not null references weft_auth.users(id),
  contact_id uuid not null,
  installation uuid not null,
  plugin_revision uuid not null,
  action_ref text not null check (pg_catalog.octet_length(action_ref) between 1 and 131),
  resource text not null check (pg_catalog.octet_length(resource) between 1 and 120),
  label text not null check (pg_catalog.octet_length(label) between 1 and 256),
  value jsonb not null check (pg_catalog.octet_length(value::text) <= 8192 and pg_catalog.pg_column_size(value) <= 16384),
  trigger_ref text not null check (trigger_ref in ('core.contact.status_changed@1','every5m')
    or trigger_ref ~ '^([01][0-9]|2[0-3]):[0-5][0-9]Z$'),
  revision uuid not null default pg_catalog.gen_random_uuid(),
  paused boolean not null default false,
  last_seq bigint not null default 0,
  next_due timestamptz not null,
  last_result text check (last_result in ('saved','access','plugin','conflict','disk','error')),
  last_at timestamptz,
  unique (company_id,id),
  foreign key (company_id,contact_id) references weft.contacts(company_id,id) on delete cascade,
  foreign key (company_id,installation) references weft.plugins(company_id,id) on delete cascade
);
alter table weft.automation_rules enable row level security;
alter table weft.automation_rules force row level security;
create policy automation_tenant on weft.automation_rules
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());
create index automation_due on weft.automation_rules(company_id,next_due,id) where not paused;

insert into weft_meta.actions (action_id, action_version, target_kind, allow_system,
  keep_days, grant_resource, grant_operation, grant_fields, changes_team)
values ('core.plugin.automation_changed',1,'plugin','{}',365,'plugin','update','{lifecycle}',true);

create function weft.automation_owner() returns uuid
language plpgsql volatile set search_path = '' as $$
declare person uuid;
begin
  perform weft.lock_team(weft.require_company());
  person := weft.require_web_credential();
  if not exists (select from weft.user_roles u join weft.roles r
      on r.company_id=u.company_id and r.id=u.role_id
      where u.user_id=person and r.ready_key='owner') then
    raise exception 'owner required' using errcode='42501';
  end if;
  return person;
end $$;
revoke all on function weft.automation_owner() from public;

-- S62 read and write scopes, including the live site and assignee. Event
-- subscriptions additionally need the field whose change triggered the rule.
create function weft.automation_access(r weft.automation_rules, person uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select from weft.contacts c join weft_auth.users u on u.id=person
     where c.id=r.contact_id and c.company_id=r.company_id and c.merged_into is null
       and u.deactivated_at is null
       and weft.visible_fields(person,'contact',c.id,array[c.site_id],c.assignee)
           @> case when r.trigger_ref='core.contact.status_changed@1'
                   then array['notes','status'] else array['notes'] end
       and weft.grant_covers(person,'contact','update',array['notes'],c.id,array[c.site_id],c.assignee)
  )
$$;
revoke all on function weft.automation_access(weft.automation_rules,uuid) from public;

create function weft.automation_declared(r weft.automation_rules) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select from weft.plugins p cross join lateral pg_catalog.jsonb_array_elements(p.manifest->'actions') a
     where p.id=r.installation and p.company_id=r.company_id and p.state='enabled'
       and p.context_revision=r.plugin_revision
       and (a->>'id') || '@' || (a->>'version') = r.action_ref
       and a->>'risk'='internal_write' and a->'effects'='["records.write"]'::jsonb
       and a->'calls'='["core.plugin.record.created@1"]'::jsonb
       and weft.plugin_record_declared(p.manifest,r.resource,'create',array['record_key','label','value'])
       and (r.trigger_ref<>'core.contact.status_changed@1' or (
         weft.plugin_contact_read_declared(p.manifest,'contact_id')
         and p.manifest#>'{events,subscribes}' @>
           '[{"id":"core.contact.status_changed","version":1,"fields":["contact_id"]}]'::jsonb))
  )
$$;
revoke all on function weft.automation_declared(weft.automation_rules) from public;

-- One future occurrence. A late worker processes the outstanding occurrence
-- once, then skips missed clock ticks. Session time zone and DST never enter.
create function weft.automation_next(t text, at_time timestamptz) returns timestamptz
language plpgsql immutable set search_path = '' as $$
declare candidate timestamp;
begin
  if t in ('every5m','core.contact.status_changed@1') then
    return pg_catalog.date_bin('5 minutes',at_time,timestamptz '2000-01-01 00:00+00') + interval '5 minutes';
  end if;
  candidate := (at_time at time zone 'UTC')::date + pg_catalog.left(t,5)::time;
  if candidate <= (at_time at time zone 'UTC') then candidate := candidate + interval '1 day'; end if;
  return candidate at time zone 'UTC';
end $$;
revoke all on function weft.automation_next(text,timestamptz) from public;

create function weft.automation_list() returns setof jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform weft.automation_owner();
  return query
    select pg_catalog.jsonb_build_object('id',r.id,'name',r.name,'revision',r.revision,'author',u.name,
      'authorId',r.author,'trigger',r.trigger_ref,'action',r.action_ref,'paused',r.paused,
      'result',r.last_result,'at',r.last_at,'enabled',p.state='enabled',
      'choices',coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id',v.id,'name',v.name) order by v.name,v.id)
        from weft_auth.users v where weft.automation_access(r,v.id)),'[]'::jsonb))
    from weft.automation_rules r join weft_auth.users u on u.id=r.author
    join weft.plugins p on p.id=r.installation
    order by r.name,r.id;
end $$;
revoke all on function weft.automation_list() from public;
grant execute on function weft.automation_list() to weft_business;

-- New rules always start with their creator. A stale browser cannot restart
-- one after a pause or take it away from a newer assignee.
create function weft.automation_change(op text, definition jsonb, rule_id uuid,
  expected uuid, assignee uuid) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid := weft.automation_owner();
  r weft.automation_rules;
  prior uuid;
  start_at timestamptz := pg_catalog.clock_timestamp();
begin
  perform weft.require_open_session();
  if op='create' then
    if pg_catalog.jsonb_typeof(definition) is distinct from 'object' or
      definition - array['name','contactId','plugin','trigger','action','resource','label','value'] <> '{}'
      or not definition ?& array['name','contactId','plugin','trigger','action','resource','label','value']
      or exists (select from pg_catalog.jsonb_each(definition) e where e.key<>'value' and pg_catalog.jsonb_typeof(e.value)<>'string')
      then return null; end if;
    r.company_id := weft.require_company();
    r.id := pg_catalog.gen_random_uuid();
    r.name := definition->>'name';
    r.created_by := person;
    r.author := person;
    r.contact_id := (definition->>'contactId')::uuid;
    r.trigger_ref := definition->>'trigger';
    r.action_ref := definition->>'action';
    r.resource := definition->>'resource';
    r.label := definition->>'label';
    r.value := definition->'value';
    -- Check the extracted JSONB before storage can compress it. A compact
    -- text array can still exceed the plugin record's binary limit.
    if pg_catalog.octet_length(r.value::text) > 8192 or pg_catalog.pg_column_size(r.value) > 16384 then
      return null;
    end if;
    select p.id into r.installation from weft.plugins p where p.plugin_id=definition->>'plugin';
  elsif op in ('pause','assign') then
    select * into r from weft.automation_rules where id=rule_id and revision=expected for update;
    if not found then return null; end if;
    prior := r.author;
    if op='assign' then r.author := assignee; end if;
  else return null;
  end if;
  r.revision := pg_catalog.gen_random_uuid();
  if op<>'pause' then
    select context_revision into r.plugin_revision from weft.plugins where id=r.installation for share;
    if not weft.automation_declared(r) or not weft.automation_access(r,r.author) then return null; end if;
    -- Only activation skips history. Active reassignment keeps all pending work.
    if op='create' or r.paused then
      -- Status changes take a write lock on this contact.
      perform from weft.contacts where id=r.contact_id for share;
      select coalesce(pg_catalog.max(seq),0) into r.last_seq from weft.contact_status_changes where contact_id=r.contact_id;
      r.next_due := weft.automation_next(r.trigger_ref,start_at);
    end if;
  end if;
  r.paused := op='pause';
  if op='create' then
    insert into weft.automation_rules select r.*;
  else
    update weft.automation_rules set author=r.author,paused=r.paused,revision=r.revision,
      plugin_revision=r.plugin_revision,last_seq=r.last_seq,next_due=r.next_due where id=r.id;
  end if;
  perform weft.plugin_fact(r.installation,'automation_changed',person,
    array[op,r.id::text,prior::text,r.author::text]);
  return r.id;
end $$;
revoke all on function weft.automation_change(text,jsonb,uuid,uuid,uuid) from public;
grant execute on function weft.automation_change(text,jsonb,uuid,uuid,uuid) to weft_business;

-- Check one due rule per pass. The cursor, record and audit fact commit
-- together. A lost response or competing worker cannot repeat the write.
create function weft.automation_run() returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  company uuid := weft.require_company();
  r weft.automation_rules;
  at_time timestamptz;
  event_seq bigint;
  occurrence text;
  result text;
  record_key text;
  fact uuid := pg_catalog.gen_random_uuid();
begin
  if not exists (select from weft.automation_rules where not paused and next_due<=pg_catalog.statement_timestamp())
    then return 'idle'; end if;
  perform weft.lock_team(company);
  at_time := pg_catalog.clock_timestamp();
  select * into r from weft.automation_rules where not paused and next_due<=at_time
    order by next_due,id limit 1 for update;
  if not found then return 'idle'; end if;
  -- Keep the selected row locked while rolling back a failed rule's effects.
  begin
    perform from weft.plugins where id=r.installation for share;
    perform from weft.contacts where id=r.contact_id for share;
    if not weft.automation_access(r,r.author) then result := 'access';
    elsif not weft.automation_declared(r) then result := 'plugin';
    else
      if r.trigger_ref='core.contact.status_changed@1' then
        select h.seq into event_seq from weft.contact_status_changes h
          join weft.audit_facts f on f.company_id=h.company_id and f.id=h.call_id
          where h.contact_id=r.contact_id and h.seq>r.last_seq and f.outcome='succeeded'
            and f.action_id='core.contact.status_changed' and f.action_version=1
            and f.target_id=r.contact_id and f.target_kind='contact'
          order by h.seq limit 1;
        if not found then
          update weft.automation_rules set next_due=weft.automation_next(r.trigger_ref,at_time) where id=r.id;
          return 'idle';
        end if;
        occurrence := event_seq::text;
      else
        occurrence := extract(epoch from r.next_due)::text;
      end if;
      record_key := 'auto_' || pg_catalog.left(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(r.id::text || '/' || occurrence,'UTF8')),'hex'),58);
      perform weft.open_action_attempt(fact,'system','plugin_runner','cli',
        'core.plugin.data.created',1,'plugin',r.installation,'automation',30);
      insert into weft.plugin_data(company_id,plugin,contact_id,resource,record_key,label,value)
        values(company,r.installation,r.contact_id,r.resource,record_key,r.label,r.value);
      perform weft.write_action_fact(fact,'succeeded','system','plugin_runner','cli',
        'core.plugin.data.created',1,'plugin',r.installation,
        pg_catalog.jsonb_build_object('installation',r.installation,'acting_for_user',r.author,
          'rule',r.id,'action',r.action_ref,'occurrence',occurrence,'contact_id',r.contact_id,
          'resource',r.resource,'record_key',record_key));
      perform weft.close_attempt_row(fact);
      result := 'saved';
    end if;
  exception
    when unique_violation then result := 'conflict';
    when sqlstate 'WFD01' or sqlstate 'WFD02' or sqlstate 'WFD03' then result := 'disk';
    when others then
      -- Leave transient database failures to the worker's retry policy.
      if sqlstate = '55P03' or pg_catalog.left(sqlstate,2) in ('08','40','53','57','58') then raise; end if;
      result := 'error';
  end;
  update weft.automation_rules set last_result=result,last_at=at_time,
    paused=result<>'saved',revision=case when result='saved' then revision else pg_catalog.gen_random_uuid() end,
    last_seq=case when result='saved' then coalesce(event_seq,last_seq) else last_seq end,
    next_due=case when result<>'saved' then next_due when event_seq is not null then at_time
      else weft.automation_next(r.trigger_ref,at_time) end
    where id=r.id;
  return result;
end $$;
revoke all on function weft.automation_run() from public;
grant execute on function weft.automation_run() to weft_jobs;
