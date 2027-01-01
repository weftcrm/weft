-- SPDX-License-Identifier: AGPL-3.0-only
-- The mutable rule owns the cursor and the optimistic lock. The number belongs
-- to the saved definition. A worker refusal rotates the lock without editing it.
create table weft.automation_revisions (
  company_id uuid not null,
  rule_id uuid not null,
  number integer not null check (number > 0),
  id uuid not null,
  unique (company_id,id),
  definition jsonb not null,
  after_seq bigint not null,
  carried_due timestamptz,
  -- A resume skips only (skip_after, after_seq]. A paused edit carries
  -- the original refusal boundary forward until the owner resumes.
  skip_after bigint,
  retry_after bigint,
  primary key (company_id,rule_id,number),
  foreign key (company_id,rule_id) references weft.automation_rules(company_id,id) on delete cascade
);

-- No roles have table grants. Only the migration owner bypasses the policy
-- during this transaction, while the parent is locked.
alter table weft.automation_rules no force row level security;
insert into weft.automation_revisions(company_id,rule_id,number,id,definition,after_seq)
  select company_id,id,1,revision,
    to_jsonb(r) - array['last_seq','next_due','last_result','last_at'],last_seq
  from weft.automation_rules r;
alter table weft.automation_rules force row level security;

alter table weft.automation_revisions enable row level security;
alter table weft.automation_revisions force row level security;
create policy revision_tenant on weft.automation_revisions
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

create table weft.automation_results (
  company_id uuid not null,
  rule_id uuid not null,
  number integer not null,
  at_time timestamptz not null,
  outcome text not null,
  occurrence text,
  -- A failed attempt can run an old version while pausing a newer one.
  -- Its id doubles as the rotated lock token for that newer version.
  paused_version integer,
  paused_seq bigint,
  id uuid primary key default pg_catalog.gen_random_uuid(),
  unique (company_id,id),
  foreign key (company_id,rule_id,number)
    references weft.automation_revisions(company_id,rule_id,number) on delete cascade
);
create index automation_result_time on weft.automation_results(company_id,rule_id,at_time desc);
alter table weft.automation_results enable row level security;
alter table weft.automation_results force row level security;
create policy result_tenant on weft.automation_results
  using (company_id=weft.current_company_id()) with check (company_id=weft.current_company_id());

-- Plugin payloads need manual review, including the ones only present in history.
do $$
declare
  body text := pg_get_functiondef('weft.person_request(uuid,text)'::regprocedure);
  anchor text := 'perform weft.rights_trace(p_subject,''exported'');';
begin
  if position(anchor in body)=0 then raise exception 'missing export trace'; end if;
  execute replace(body,anchor,
    'review := review or exists(select from weft.automation_rules where company_id=tenant and contact_id=any(visible));
  ' || anchor);
end $$;

create or replace function weft.automation_list() returns setof jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform weft.automation_owner();
  return query
    select pg_catalog.jsonb_build_object('id',r.id,'name',r.name,'revision',r.revision,'author',u.name,
      'authorId',r.author,'trigger',r.trigger_ref,'action',r.action_ref,'paused',r.paused,
      'version',(select max(v.number) from weft.automation_revisions v where v.company_id=r.company_id and v.rule_id=r.id),
      'history',(select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'version',v.number,'name',v.definition->'name','authorId',v.definition->'author',
        'trigger',v.definition->'trigger_ref','action',v.definition->'action_ref','paused',v.definition->'paused')
        order by v.number) from weft.automation_revisions v where v.company_id=r.company_id and v.rule_id=r.id),
      'resultVersion',(select h.number from weft.automation_results h
        where h.company_id=r.company_id and h.rule_id=r.id and h.at_time=r.last_at and h.outcome=r.last_result limit 1),
      'result',r.last_result,'at',r.last_at,'enabled',p.state='enabled',
      'choices',coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id',v.id,'name',v.name) order by v.name,v.id)
        from weft_auth.users v where weft.automation_access(r,v.id)),'[]'::jsonb))
    from weft.automation_rules r join weft_auth.users u on u.id=r.author
    join weft.plugins p on p.id=r.installation
    order by r.name,r.id;
end $$;

create or replace function weft.automation_change(op text, definition jsonb, rule_id uuid,
  expected uuid, assignee uuid) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid;
  r weft.automation_rules;
  prior uuid;
  start_at timestamptz;
  boundary bigint;
  overdue timestamptz;
  edition integer;
  retry_from bigint;
begin
  perform weft.lock_team(weft.require_company());
  person := weft.automation_owner();
  perform weft.require_open_session();
  start_at := pg_catalog.clock_timestamp();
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
    if pg_catalog.octet_length(r.value::text) > 8192 or pg_catalog.pg_column_size(r.value) > 16384 then
      return null;
    end if;
    select p.id into r.installation from weft.plugins p where p.plugin_id=definition->>'plugin';
  elsif op in ('pause','assign','edit') then
    select * into r from weft.automation_rules where id=rule_id for update;
    if not found then return null; end if;
    select max(v.number) into edition from weft.automation_revisions v
      where v.company_id=r.company_id and v.rule_id=r.id;
    if edition is null then raise exception 'missing automation revision'; end if;
    if r.revision is distinct from expected then
      insert into weft.automation_results(company_id,rule_id,number,at_time,outcome,occurrence)
        select r.company_id,r.id,v.number,start_at,'stale',null from weft.automation_revisions v
          where v.company_id=r.company_id and v.rule_id=r.id and v.id=expected
        union all
        select r.company_id,r.id,h.paused_version,start_at,'stale',null from weft.automation_results h
          where h.company_id=r.company_id and h.rule_id=r.id and h.id=expected and h.paused_version is not null;
      return null;
    end if;
    if op='pause' and r.paused then
      insert into weft.automation_results(company_id,rule_id,number,at_time,outcome)
        values(r.company_id,r.id,edition,start_at,'refused');
      return null;
    end if;
    prior := r.author;
    if r.paused then
      select h.paused_seq into retry_from from weft.automation_results h
        where h.company_id=r.company_id and h.rule_id=r.id and h.id=r.revision;
      if not found then
        select v.retry_after into retry_from from weft.automation_revisions v
          where v.company_id=r.company_id and v.rule_id=r.id and v.id=r.revision;
      end if;
    end if;
    if op='edit' then
      -- Contact, plugin, resource and event stream stay bound to the same rule.
      if pg_catalog.jsonb_typeof(definition) is distinct from 'object'
        or definition - array['name','label','value'] <> '{}'
        or not definition ?& array['name','label','value']
        or pg_catalog.jsonb_typeof(definition->'name') <> 'string'
        or pg_catalog.jsonb_typeof(definition->'label') <> 'string'
        or pg_catalog.btrim(definition->>'name')=''
        or pg_catalog.octet_length(definition->>'name')>128
        or pg_catalog.btrim(definition->>'label')=''
        or pg_catalog.octet_length(definition->>'label')>256
        or pg_catalog.octet_length((definition->'value')::text)>8192
        or pg_catalog.pg_column_size(definition->'value')>16384 then
        insert into weft.automation_results(company_id,rule_id,number,at_time,outcome)
          values(r.company_id,r.id,edition,start_at,'refused');
        return null;
      end if;
      r.name := definition->>'name';
      r.label := definition->>'label';
      r.value := definition->'value';
    end if;
    if op='assign' then r.author := assignee; end if;
  else return null;
  end if;
  r.revision := pg_catalog.gen_random_uuid();
  if op<>'pause' then
    -- Only explicit assignment can renew a changed plugin context.
    if op='edit' then
      perform from weft.plugins where id=r.installation for share;
    else
      select context_revision into r.plugin_revision from weft.plugins where id=r.installation for share;
    end if;
    if not weft.automation_declared(r) or not weft.automation_access(r,r.author)
       or (op='assign' and weft.purpose_on_hold(r.id))
       or (op='edit' and not weft.automation_access(r,person)) then
      if edition is not null then
        insert into weft.automation_results(company_id,rule_id,number,at_time,outcome,occurrence)
          values(r.company_id,r.id,edition,start_at,'refused',null);
      end if;
      return null;
    end if;
  end if;
  -- Freeze the event boundary on every save, even during a privacy hold.
  -- Releasing that hold restores the original cursor without an assignment.
  perform from weft.contacts where id=r.contact_id for share;
  boundary := coalesce(r.last_seq,0);
  if r.trigger_ref='core.contact.activity_completed@1' then
    select greatest(boundary,max(seq)) into boundary from weft.activity_completion_events
      where company_id=r.company_id and weft.conversation_contact(contact_id)=r.contact_id;
  elsif r.trigger_ref='core.contact.status_changed@1' then
    select greatest(boundary,max(seq)) into boundary from weft.contact_status_changes where contact_id=r.contact_id;
  elsif r.next_due<=start_at then overdue := r.next_due;
  end if;
  if op='create' or (op='assign' and r.paused and retry_from is null) then
    r.last_seq := boundary;
    r.next_due := weft.automation_next(r.trigger_ref,start_at);
    overdue := null;
  end if;
  if op<>'edit' then r.paused := op='pause'; end if;
  if op='create' then
    insert into weft.automation_rules select r.*;
  else
    update weft.automation_rules set name=r.name,label=r.label,value=r.value,author=r.author,paused=r.paused,revision=r.revision,
      plugin_revision=r.plugin_revision,last_seq=r.last_seq,next_due=r.next_due where id=r.id;
  end if;
  edition := coalesce(edition,0)+1;
  insert into weft.automation_revisions values(r.company_id,r.id,edition,r.revision,
    pg_catalog.to_jsonb(r) - array['last_seq','next_due','last_result','last_at'],boundary,overdue,
    case when op='assign' then retry_from end,
    case when op='edit' then retry_from
         when op='pause' and (boundary>r.last_seq or overdue is not null) then boundary end);
  perform weft.plugin_fact(r.installation,'automation_changed',person,
    array[op,r.id::text,prior::text,r.author::text,edition::text]);
  return r.id;
end $$;

create or replace function weft.automation_run() returns text
language plpgsql volatile security definer set search_path = '' as $$
declare
  company uuid := weft.require_company();
  r weft.automation_rules;
  head_number integer;
  pause_seq bigint;
  receipt uuid := pg_catalog.gen_random_uuid();
  snapshot weft.automation_revisions;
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
  select * into snapshot from weft.automation_revisions v
    where v.company_id=company and v.rule_id=r.id and v.id=r.revision;
  if not found then
    -- Quarantine a damaged rule without inventing a version or starving others.
    update weft.automation_rules set paused=true,last_result='error',last_at=at_time,
      revision=receipt where id=r.id;
    return 'error';
  end if;
  head_number := snapshot.number;
  begin
    perform from weft.plugins where id=r.installation for share;
    perform from weft.contacts where id=r.contact_id for share;
    if r.trigger_ref='core.contact.status_changed@1' then
      select h.seq into event_seq from weft.contact_status_changes h
        join weft.audit_facts f on f.company_id=h.company_id and f.id=h.call_id
        where h.contact_id=r.contact_id and h.seq>r.last_seq
          and not exists(select from weft.automation_revisions gap
            where gap.company_id=company and gap.rule_id=r.id
              and h.seq>gap.skip_after and h.seq<=gap.after_seq) and f.outcome='succeeded'
          and f.action_id='core.contact.status_changed' and f.action_version=1
          and f.target_id=r.contact_id and f.target_kind='contact'
        order by h.seq limit 1;
      occurrence := event_seq::text;
    elsif r.trigger_ref='core.contact.activity_completed@1' then
      select e.seq into event_seq from weft.activity_completion_events e
        where e.company_id=company and weft.conversation_contact(e.contact_id)=r.contact_id
          and e.seq>r.last_seq
          and not exists(select from weft.automation_revisions gap
            where gap.company_id=company and gap.rule_id=r.id
              and e.seq>gap.skip_after and e.seq<=gap.after_seq)
        order by e.seq limit 1;
      occurrence := 'act_' || event_seq::text;
    else
      occurrence := extract(epoch from r.next_due)::text;
    end if;
    if event_seq is not null then
      select * into snapshot from weft.automation_revisions v
        where v.company_id=company and v.rule_id=r.id and v.after_seq<event_seq
        order by v.number desc limit 1;
    elsif occurrence is not null then
      select * into snapshot from weft.automation_revisions v
        where v.company_id=company and v.rule_id=r.id and v.number=coalesce((
          select min(d.number)-1 from weft.automation_revisions d
          where d.company_id=company and d.rule_id=r.id and d.carried_due=r.next_due),snapshot.number);
    end if;
    if snapshot.number is null then raise exception 'missing automation definition'; end if;
    -- Keep JSON null distinct from SQL NULL. The relational context (rule,
    -- contact, installation and trigger) cannot change in an edit.
    -- The owner-approved successor acts under live grants and the declaration
    -- accepted at assignment. Never impersonate the historical author.
    r.label := snapshot.definition->>'label';
    r.value := snapshot.definition->'value';
    if not weft.automation_access(r,r.author) then result := 'access';
    elsif not weft.automation_declared(r) then result := 'plugin';
    elsif occurrence is null then
      update weft.automation_rules set next_due=weft.automation_next(r.trigger_ref,at_time) where id=r.id;
      return 'idle';
    else
      record_key := 'auto_' || pg_catalog.left(pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(r.id::text || '/' || occurrence,'UTF8')),'hex'),58);
      perform weft.open_action_attempt(fact,'system','plugin_runner','cli',
        'core.plugin.data.created',1,'plugin',r.installation,'automation',30);
      insert into weft.plugin_data(company_id,plugin,contact_id,resource,record_key,label,value)
        values(company,r.installation,r.contact_id,r.resource,record_key,r.label,r.value);
      perform weft.write_action_fact(fact,'succeeded','system','plugin_runner','cli',
        'core.plugin.data.created',1,'plugin',r.installation,
        pg_catalog.jsonb_build_object('installation',r.installation,'acting_for_user',r.author,
          'rule',r.id,'version',snapshot.number,'action',r.action_ref,'occurrence',occurrence,'contact_id',r.contact_id,
          'resource',r.resource,'record_key',record_key));
      perform weft.close_attempt_row(fact);
      result := 'saved';
    end if;
  exception
    when unique_violation then result := 'conflict';
    when sqlstate 'WFD01' or sqlstate 'WFD02' or sqlstate 'WFD03' then result := 'disk';
    when others then
      if sqlstate = '55P03' or pg_catalog.left(sqlstate,2) in ('08','40','53','57','58') then raise; end if;
      result := 'error';
  end;
  if result<>'saved' then
    pause_seq := r.last_seq;
    if r.trigger_ref='core.contact.activity_completed@1' then
      select greatest(pause_seq,max(seq)) into pause_seq from weft.activity_completion_events
        where company_id=company and weft.conversation_contact(contact_id)=r.contact_id;
    elsif r.trigger_ref='core.contact.status_changed@1' then
      select greatest(pause_seq,max(seq)) into pause_seq from weft.contact_status_changes where contact_id=r.contact_id;
    end if;
  end if;
  if snapshot.number is not null then
    insert into weft.automation_results(company_id,rule_id,number,at_time,outcome,occurrence,id,paused_version,paused_seq)
      values(company,r.id,snapshot.number,at_time,result,occurrence,receipt,
        case when result<>'saved' then head_number end,pause_seq);
  end if;
  update weft.automation_rules set last_result=result,last_at=at_time,
    paused=result<>'saved',revision=case when result='saved' then revision else receipt end,
    last_seq=case when result='saved' then coalesce(event_seq,last_seq) else last_seq end,
    next_due=case when result<>'saved' then next_due when event_seq is not null then at_time
      else weft.automation_next(r.trigger_ref,at_time) end
    where id=r.id;
  return result;
end $$;
