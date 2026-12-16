-- SPDX-License-Identifier: AGPL-3.0-only
-- An invitation carries no authority until one web session accepts it.
alter table weft.assistant_confirmations
  drop constraint assistant_confirmations_state_check,
  add constraint confirmation_state check (state in
    ('pending','approved','bound','done','failed','denied','changed','expired')),
  add column level text not null default 'write' check (level = 'write'),
  add column created_at timestamptz not null default clock_timestamp(),
  add column expires_at timestamptz not null default clock_timestamp() + interval '15 minutes',
  add column approved_until timestamptz,
  add column bound_until timestamptz,
  add column decision text check (decision in ('approved','denied')),
  add column decided_at timestamptz,
  add column root_call uuid unique,
  add column snapshot jsonb,
  add column input jsonb,
  add column fingerprint text,
  add column outcome jsonb check (octet_length(outcome::text) <= 16384),
  add column ended_at timestamptz;
create index confirmation_recent on weft.assistant_confirmations(company_id,connection,created_at);
create index confirmation_retention on weft.assistant_confirmations(company_id,ended_at)
  where snapshot is not null;
create table weft.assistant_confirmation_steps (
  id uuid not null default gen_random_uuid(),
  unique(company_id,id),
  company_id uuid not null,
  confirmation uuid not null,
  ordinal integer not null check (ordinal between 0 and 100),
  parent_ordinal integer,
  action_id text not null,
  action_version integer not null,
  target_kind text not null,
  target_id uuid not null,
  args jsonb,
  claimed uuid unique,
  effect_checked boolean not null default false,
  primary key(company_id,confirmation,ordinal),
  foreign key(company_id,confirmation) references weft.assistant_confirmations(company_id,id) on delete cascade,
  foreign key(company_id,confirmation,parent_ordinal)
    references weft.assistant_confirmation_steps(company_id,confirmation,ordinal),
  foreign key(action_id,action_version) references weft_meta.actions,
  check ((ordinal=0) = (parent_ordinal is null) and parent_ordinal < ordinal)
);
create table weft.assistant_confirmation_nonces (
  id uuid not null default gen_random_uuid(),
  unique(company_id,id),
  company_id uuid not null,
  confirmation uuid not null,
  session_id uuid not null,
  digest bytea not null,
  expires_at timestamptz not null,
  primary key(company_id,confirmation,session_id,digest),
  foreign key(company_id,confirmation) references weft.assistant_confirmations(company_id,id) on delete cascade
);
alter table weft.assistant_confirmation_steps enable row level security;
alter table weft.assistant_confirmation_steps force row level security;
create policy tenant on weft.assistant_confirmation_steps using (company_id=weft.current_company_id());
alter table weft.assistant_confirmation_nonces enable row level security;
alter table weft.assistant_confirmation_nonces force row level security;
create policy tenant on weft.assistant_confirmation_nonces using (company_id=weft.current_company_id());

-- A planned child must remain available as an ordinary delegated action.
alter table weft_meta.actions add unique(action_id,action_version,assistant);
alter table weft_meta.assistant_follows
  add column child_policy text not null default 'exposed' check(child_policy='exposed'),
  add foreign key(child_id,child_version,child_policy)
    references weft_meta.actions(action_id,action_version,assistant);

-- Include policy changes in the digest. A follow path alone grants no permission.
create function weft.review_step(p_parent integer,p_action text,p_target uuid,p_args jsonb)
returns jsonb language plpgsql stable set search_path = '' as $$
declare a weft_meta.actions;
begin
  select * into strict a from weft_meta.actions where action_id=p_action and action_version=1;
  if a.assistant <> (case when p_parent is null then 'confirmable' else 'exposed' end) then
    raise exception 'assistant_excluded' using errcode='42501';
  end if;
  perform weft.audit_admitted_person('user',weft.require_person()::text,p_action,1,a.target_kind,p_target);
  return jsonb_build_object('parent',p_parent,'action',p_action,'version',1,'kind',a.target_kind,
    'target',p_target,'args',p_args,'policy',to_jsonb(a));
end $$;
revoke all on function weft.review_step(integer,text,uuid,jsonb) from public;

-- Build both the human view and the ordered writer inputs on the server.
-- Revision material stays private, including fields outside the summary.
create function weft.review_plan(p_action text,p_target uuid,p_input jsonb,p_origin uuid)
returns jsonb language plpgsql set search_path = '' set timezone = 'UTC' as $$
declare
  person uuid := weft.require_full_person();
  ids uuid[];
  status uuid;
  q weft.quotes;
  d weft.deals;
  won weft.deal_stages;
  destination weft.contact_statuses;
  contacts jsonb;
  details jsonb := '{}';
  revisions jsonb := '{}';
  steps jsonb;
  member_id uuid;
begin
  if p_action='core.contact.status_changed_many' then
    ids := array(select jsonb_array_elements_text(p_input->'contacts')::uuid);
    status := (p_input->>'status')::uuid;
    if cardinality(ids) not between 1 and 100 or ids[1] is distinct from p_target
       or cardinality(ids) <> (select count(distinct x) from unnest(ids) x)
       or p_input is distinct from jsonb_build_object('contacts',ids,'status',status)
    then raise exception 'invalid batch' using errcode='22023'; end if;
    select * into strict destination from weft.contact_statuses s where s.id=status for share;
    steps := jsonb_build_array(weft.review_step(null,p_action,p_target,p_input));
    foreach member_id in array ids loop
      steps := steps || weft.review_step(0,'core.contact.status_changed',member_id,jsonb_build_object('status',status));
    end loop;
  elsif p_action='core.contact.merged' then
    ids := array[p_target,(p_input->>'absorbedId')::uuid];
    if p_input is distinct from jsonb_build_object('absorbedId',ids[2])
      or not weft.contact_merge_allowed(person,p_target,ids[2])
    then raise exception 'invalid merge' using errcode='42501'; end if;
    steps := jsonb_build_array(weft.review_step(null,p_action,p_target,jsonb_build_object('absorbed',ids[2])));
    revisions := jsonb_build_object('channels',(select jsonb_agg(to_jsonb(ch) order by ch.id)
      from weft.contact_channels ch where ch.contact_id=any(ids)));
  elsif (p_action='core.quote.cancelled' and p_input='{}')
     or (p_action='core.order.created' and p_input='{"previous":null,"change":null}') then
    select * into strict q from weft.quotes t where t.id=p_target for update;
    if not weft.quote_accept_allowed(q.id) or
      q.status <> (case when p_action='core.quote.cancelled' then 'draft' else 'accepted' end)
    then raise exception 'quote unavailable' using errcode='42501'; end if;
    ids := array[q.contact_id];
    perform from weft.quote_lines l where l.quote_id=q.id order by l.id for share;
    perform from weft.quote_lines l join weft.prices p on p.id=l.price_id
      join weft.price_lists pl on pl.id=p.price_list_id where l.quote_id=q.id order by p.id for share of p,pl;
    details := jsonb_build_object('title',q.title,'number',q.number,'revision',q.revision,
      'document',weft.quote_document_for(q.id));
    revisions := jsonb_build_object('quote',to_jsonb(q),'prices',(
      select jsonb_agg(jsonb_build_array(to_jsonb(l),to_jsonb(p),to_jsonb(pl),pl.xmin::text)
        order by l.position) from weft.quote_lines l left join weft.prices p on p.id=l.price_id
        left join weft.price_lists pl on pl.id=p.price_list_id where l.quote_id=q.id));
    if p_action='core.quote.cancelled' then
      steps := jsonb_build_array(weft.review_step(null,p_action,q.id,'{}'));
    else
      if exists(select from weft.order_revisions r where r.quote_id=q.id) then
        raise exception 'already ordered' using errcode='42501';
      end if;
      steps := jsonb_build_array(weft.review_step(null,p_action,q.id,p_input || jsonb_build_object('quote',q.id)));
      if q.deal_id is not null then
        select * into strict d from weft.deals t where t.id=q.deal_id and t.contact_id=q.contact_id for update;
        select * into strict won from weft.deal_stages s where s.type='won'
          order by (s.id=d.stage_id) desc, s.top desc, s.position,s.id limit 1 for share;
        revisions := revisions || jsonb_build_object('deal',to_jsonb(d),'won',to_jsonb(won));
        if not exists(select from weft.contacts c where c.id=d.contact_id
          and weft.grant_covers(person,'deal','read','{title,stage}',d.id,array[c.site_id],c.assignee)) then
          raise exception 'deal unavailable' using errcode='42501';
        end if;
        details := details || jsonb_build_object('deal',d.id,'dealTitle',d.title);
        steps := steps || weft.review_step(0,'core.deal.moved',d.id,jsonb_build_object('stage',won.id));
      end if;
      if q.deal_id is null or exists(select from weft.contacts c join weft.contact_statuses s
          on c.status_id=s.id where c.id=q.contact_id and s.type <> 'customer') then
        select * into strict destination from weft.contact_statuses s where s.type='customer'
          and s.parent_id is null order by s.position,s.id limit 1 for share;
        steps := steps || weft.review_step(case when q.deal_id is null then 0 else 1 end,
          'core.contact.became_customer',q.contact_id,'{}');
      end if;
    end if;
  else
    raise exception 'unsupported review' using errcode='42501';
  end if;
  perform from weft.contacts c where c.id=any(ids) order by c.id for update;
  select jsonb_agg(jsonb_build_object('id',c.id,'name',c.name,'status',jsonb_build_object('label',s.label,'readyKey',s.ready_key))
      order by u.ord),
    revisions || jsonb_build_object('contacts',jsonb_agg(jsonb_build_array(to_jsonb(c),to_jsonb(s))
      order by u.ord),'destination',to_jsonb(destination))
    into contacts,revisions
    from unnest(ids) with ordinality u(cid,ord) join weft.contacts c on c.id=u.cid
    join weft.contact_statuses s on s.id=c.status_id
    where c.merged_into is null and weft.grant_covers(person,'contact','read','{name,status}',
      c.id,array[c.site_id],c.assignee);
  if jsonb_array_length(contacts) is distinct from cardinality(ids) then
    raise exception 'contact unavailable' using errcode='42501';
  end if;
  return jsonb_build_object('steps',steps,'input',p_input,'snapshot',jsonb_build_object(
    'label',(select label from weft.assistant_connections where id=p_origin and level='write'),
    'view',details || jsonb_build_object('action',p_action,'target',p_target,'contacts',contacts,
       'timeZone',(select time_zone from weft.companies where id=weft.require_company()),
       'destination',case when destination.id is not null then
         jsonb_build_object('label',destination.label,'readyKey',destination.ready_key) end),
    'revision',encode(sha256(convert_to(revisions::text,'UTF8')),'hex')));
end $$;
revoke all on function weft.review_plan(text,uuid,jsonb,uuid) from public;

create function weft.review_digest(plan jsonb) returns text
language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to(plan::text,'UTF8')),'hex')
$$;
revoke all on function weft.review_digest(jsonb) from public;

create function weft.review_current(r weft.assistant_confirmations) returns boolean
language plpgsql set search_path = '' as $$
declare
  plan jsonb;
  stored jsonb;
begin
  plan := weft.review_plan(r.snapshot->'view'->>'action',(r.snapshot->'view'->>'target')::uuid,r.input,r.connection);
  select jsonb_agg(jsonb_build_object('parent',s.parent_ordinal,'action',s.action_id,
    'version',s.action_version,'kind',s.target_kind,'target',s.target_id,'args',s.args,
    'policy',to_jsonb(a)) order by s.ordinal) into stored
  from weft.assistant_confirmation_steps s join weft_meta.actions a using(action_id,action_version)
  where s.confirmation=r.id;
  return (plan->'snapshot'=r.snapshot and plan->'steps'=stored and weft.review_digest(plan)=r.fingerprint) is true;
exception when insufficient_privilege or no_data_found or invalid_parameter_value then
  return false;
end $$;
revoke all on function weft.review_current(weft.assistant_confirmations) from public;

-- Terminal transitions include policy revocation and reconciliation without a session.
create function weft.end_review() returns trigger language plpgsql set search_path = '' as $$
begin
  if new.state in ('failed','denied','changed','expired','done') then
    new.ended_at := clock_timestamp();
    new.outcome := coalesce(new.outcome,jsonb_build_object('status',new.state));
    delete from weft.assistant_confirmation_nonces where confirmation=new.id;
  end if;
  return new;
end $$;
revoke all on function weft.end_review() from public;
create trigger end_review before update of state on weft.assistant_confirmations
 for each row when (old.state <> new.state) execute function weft.end_review();

alter table weft.notifications drop constraint notifications_kind,
  add constraint notifications_kind check(kind in ('task_assigned','assistant_confirmation'));
alter function weft.notification_visible(uuid,weft.notifications) rename to task_notification_visible;
create function weft.notification_visible(p_person uuid,p_notification weft.notifications)
returns boolean language sql stable set search_path = '' as $$
  select case when p_notification.kind='assistant_confirmation' then
    p_person=p_notification.recipient and exists(select from weft.assistant_confirmations r
      where r.id=p_notification.subject_id and r.connection=p_notification.connection
      and (r.state='pending' and r.expires_at>clock_timestamp() or
           r.state='approved' and r.approved_until>clock_timestamp()))
    else weft.task_notification_visible(p_person,p_notification) end
$$;
revoke all on function weft.notification_visible(uuid,weft.notifications) from public;
alter function weft.notification_view(uuid,weft.notifications) rename to task_notification_view;
create function weft.notification_view(p_person uuid,p_notification weft.notifications)
returns jsonb language sql stable set search_path = '' as $$
  select case when p_notification.kind='assistant_confirmation' then
    jsonb_build_object('id',p_notification.id,'kind',p_notification.kind,
      'createdAt',p_notification.created_at,'read',p_notification.read_at is not null,
      'confirmation',p_notification.subject_id)
    else weft.task_notification_view(p_person,p_notification) end
  where weft.notification_visible(p_person,p_notification)
$$;
revoke all on function weft.notification_view(uuid,weft.notifications) from public;

create function weft.request_confirmation(p_action text,p_target uuid,p_input jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  p weft.session_proofs := weft.current_proof();
  plan jsonb;
  request uuid := gen_random_uuid();
  created timestamptz;
begin
  if p.credential is distinct from 'assistant' or p.level <> 'write' then
    raise exception 'write credential required' using errcode='42501';
  end if;
  perform weft.lock_team(p.company_id);
  perform from weft.assistant_connections where id=p.connection for share;
  perform weft.check_assistant(p);
  if exists (
    select from weft.assistant_confirmations r join weft.assistant_connections c on c.id=r.connection
    where c.person=p.person and r.created_at>clock_timestamp()-interval '24 hours'
    having count(*)>=30 or count(*) filter(where r.state='pending' and r.expires_at>clock_timestamp())>=10
      or count(*) filter(where r.connection=p.connection and r.state='pending' and r.expires_at>clock_timestamp())>=3
  ) then raise exception 'review limit' using errcode='54000'; end if;
  plan := weft.review_plan(p_action,p_target,p_input,p.connection);
  created := clock_timestamp();
  insert into weft.assistant_confirmations(company_id,id,connection,state,level,created_at,expires_at,
      snapshot,input,fingerprint)
    values(p.company_id,request,p.connection,'pending',p.level,created,created+interval '15 minutes',
      plan->'snapshot',p_input,weft.review_digest(plan));
  insert into weft.assistant_confirmation_steps(company_id,confirmation,ordinal,parent_ordinal,
      action_id,action_version,target_kind,target_id,args)
    select p.company_id,request,i-1,(v->>'parent')::int,v->>'action',(v->>'version')::int,
      v->>'kind',(v->>'target')::uuid,v->'args'
    from jsonb_array_elements(plan->'steps') with ordinality t(v,i);
  perform weft.notification_person_lock(p.company_id,p.person);
  insert into weft.notifications(company_id,id,recipient,kind,subject_id,in_bell,emailed)
    values(p.company_id,gen_random_uuid(),p.person,'assistant_confirmation',request,true,false);
  delete from weft.notifications where id in (select n.id from weft.notifications n
    where n.recipient=p.person order by n.created_at desc,n.id desc
    offset (weft.notification_limits()->>'stored')::int);
  return request;
end $$;
revoke all on function weft.request_confirmation(text,uuid,jsonb) from public;
grant execute on function weft.request_confirmation(text,uuid,jsonb) to weft_assistant;

-- Serialize changes before waiting on a browser session. Read the clock only
-- after all locks have been obtained, including any wait for a target row.
create function weft.lock_review(p_id uuid) returns weft.assistant_confirmations
language plpgsql set search_path = '' as $$
declare
  p weft.session_proofs := weft.current_proof();
  r weft.assistant_confirmations;
  origin uuid;
begin
  perform weft.lock_team(weft.require_company());
  select c.id into origin from weft.assistant_connections c join weft.assistant_confirmations a
    on a.connection=c.id where a.id=p_id and c.person=p.person for share of c;
  select * into r from weft.assistant_confirmations where id=p_id and connection=origin for update;
  if not found or (p.credential <> 'web' and (p.confirmation<>r.id or p.connection<>origin)) then
    raise exception 'confirmation unavailable' using errcode='42501';
  end if;
  perform from weft.assistant_confirmation_steps where confirmation=r.id order by ordinal for update;
  perform from weft_auth.sessions where id=p.session_id for share;
  perform from weft_auth.users where id=p.person for share;
  perform from weft_auth.two_factors where user_id=p.person for share;
  perform weft.lock_open_web_session();
  return r;
end $$;
revoke all on function weft.lock_review(uuid) from public;

-- A null decision opens the review. The browser never supplies the target,
-- action or handler input. A second tab gets its own short-lived challenge.
create function weft.review_confirmation(p_id uuid,p_decision text,p_nonce text,p_digest text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  viewer uuid := weft.require_web_credential();
  session uuid := (weft.current_proof()).session_id;
  r weft.assistant_confirmations := weft.lock_review(p_id);
  nonce text;
  stamp timestamptz;
  current_plan boolean;
begin
  if r.state in ('approved','pending') then
    if r.state='approved' and r.decided_session is distinct from session then
      return '{"state":"expired"}';
    end if;
    current_plan := weft.assistant_usable(r.connection) and weft.review_current(r);
    stamp := clock_timestamp();
    if stamp>=r.expires_at or stamp>=r.approved_until or not weft.assistant_usable(r.connection) then
      update weft.assistant_confirmations set state='expired' where id=r.id returning * into r;
    elsif not current_plan then
      update weft.assistant_confirmations set state='changed' where id=r.id returning * into r;
    end if;
  end if;
  if p_decision is not null then
    if r.state in ('changed','expired') then return jsonb_build_object('state',r.state); end if;
    if r.state<>'pending' or p_decision not in ('approved','denied')
       or p_digest is distinct from r.fingerprint then
      raise exception 'decision refused' using errcode='42501';
    end if;
    delete from weft.assistant_confirmation_nonces where confirmation=r.id and session_id=session
      and digest=sha256(convert_to(p_nonce,'UTF8')) and expires_at>clock_timestamp();
    if not found then raise exception 'invalid challenge' using errcode='42501'; end if;
    delete from weft.assistant_confirmation_nonces where confirmation=r.id;
    update weft.assistant_confirmations set decision=p_decision,state=p_decision,
      decided_session=session,decided_at=stamp,approved_until=case when p_decision='approved'
        then least(r.expires_at,stamp+interval '2 minutes') end
      where id=r.id returning * into r;
  elsif r.state='pending' then
    nonce := gen_random_uuid()::text;
    delete from weft.assistant_confirmation_nonces where confirmation=r.id and digest in (
      select n.digest from weft.assistant_confirmation_nonces n where n.confirmation=r.id
        order by n.expires_at desc offset 15);
    insert into weft.assistant_confirmation_nonces(company_id,confirmation,session_id,digest,expires_at) values(r.company_id,r.id,session,
      sha256(convert_to(nonce,'UTF8')),least(r.expires_at,stamp+interval '10 minutes'));
  end if;
  return jsonb_build_object('state',r.state,'outcome',r.outcome) ||
    case when r.state in ('pending','approved') then jsonb_build_object(
      'view',r.snapshot->'view','nonce',nonce,'digest',r.fingerprint,'expires',coalesce(r.approved_until,r.expires_at),
      'label',r.snapshot->>'label')
      else '{}'::jsonb end;
end $$;
revoke all on function weft.review_confirmation(uuid,text,text,text) from public;
grant execute on function weft.review_confirmation(uuid,text,text,text) to weft_business;

-- Proving a call takes no business row locks. Never upgrade an existing
-- transaction's web proof or switch between two requests.
create or replace function weft.prove_confirmed_call(p_confirmation uuid,p_session text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  p weft.session_proofs := weft.current_proof();
  r weft.assistant_confirmations;
begin
  if p.id is null then
    perform weft.prove_session(p_session);
    p := weft.current_proof();
  elsif p.credential is distinct from 'assistant_confirmed' or p.confirmation<>p_confirmation
    or not exists(select from weft_auth.sessions where id=p.session_id and token=p_session) then
    raise exception 'credential mismatch' using errcode='42501';
  end if;
  select a.* into r from weft.assistant_confirmations a join weft.assistant_connections c
    on a.connection=c.id where a.id=p_confirmation and a.decided_session=p.session_id
    and c.person=p.person and c.level=a.level and weft.assistant_usable(c.id) and (
      (a.state='approved' and a.approved_until>clock_timestamp()) or
      (a.state='bound' and a.bound_until>clock_timestamp()));
  if not found then raise exception 'confirmation unavailable' using errcode='42501'; end if;
  update weft.session_proofs set credential='assistant_confirmed',connection=r.connection,
    confirmation=r.id,level=r.level where id=p.id;
  return weft.require_full_person();
end $$;

create or replace function weft.check_assistant(p weft.session_proofs) returns void
  language plpgsql stable security definer set search_path = '' as $$
begin
  if not exists (
    select from weft.assistant_connections c
     where c.id = p.connection and c.person = p.person and c.level = p.level
       and c.company_id = p.company_id and weft.assistant_usable(c.id)
       and ((p.credential = 'assistant' and exists (
         select from weft.assistant_tokens t where t.id = p.token_id and t.connection = c.id
           and t.audience = 'mcp' and t.expires_at > clock_timestamp()))
         or (p.credential = 'assistant_confirmed' and exists (
           select from weft.assistant_confirmations a where a.id = p.confirmation
             and a.connection = c.id and a.decided_session = p.session_id and a.level=p.level and (
               (a.state='approved' and a.approved_until>clock_timestamp()) or
               (a.state='bound' and a.bound_until>clock_timestamp())))))
  ) then raise exception 'invalid credential' using errcode = '42501'; end if;
end $$;

create or replace function weft.check_assistant_action(p_action text,p_version integer,p_target uuid) returns void
  language plpgsql stable security definer set search_path = '' as $$
declare p weft.session_proofs := weft.current_proof();
begin
  if p.credential = 'web' then return; end if;
  perform weft.require_full_person();
  if p.person = p_target and p_action in ('core.person.roles_set','core.person.sites_set') then
    raise exception 'self_change_web_only' using errcode = '42501';
  end if;
  if not exists (
    select from weft_meta.actions a where a.action_id = p_action and a.action_version = p_version
       and (p.level = 'write' or a.risk = 'read')
       and ((p.credential='assistant' and a.assistant='exposed') or
         (p.credential='assistant_confirmed' and exists(
           select from weft.assistant_confirmation_steps s
           where s.confirmation=p.confirmation and s.action_id=p_action
             and s.action_version=p_version and s.target_id=p_target
             and ((s.ordinal=0 and a.assistant='confirmable') or
                  (s.ordinal>0 and a.assistant='exposed' and exists(
                    select from weft.assistant_confirmation_steps parent
                    where parent.confirmation=s.confirmation and parent.ordinal=s.parent_ordinal
                      and parent.effect_checked))))))
  ) then raise exception 'assistant_excluded' using errcode = '42501'; end if;
end $$;

-- A root is committed before the effect transaction. Any child must open
-- inside that transaction, after its parent writer and before parent finish.
create function weft.open_person_attempt(p_call_id uuid,p_via text,p_action_id text,
  p_action_version integer,p_target_kind text,p_target_id uuid,p_owner text,
  p_lease_seconds integer,p_parent uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  p weft.session_proofs := weft.current_proof();
  r weft.assistant_confirmations;
  step weft.assistant_confirmation_steps;
begin
  if p.credential='assistant_confirmed' then
    r := weft.lock_review(p.confirmation);
    perform weft.check_assistant(p);
    select * into step from weft.assistant_confirmation_steps where confirmation=r.id and claimed is null
      order by ordinal limit 1;
    if not found or row(step.action_id,step.action_version,step.target_kind,step.target_id)
      is distinct from row(p_action_id,p_action_version,p_target_kind,p_target_id) then
      raise exception 'unexpected step' using errcode='42501';
    end if;
    if p_parent is null then
      if step.ordinal<>0 or r.state<>'approved' or r.approved_until<=clock_timestamp() then
        raise exception 'not approved' using errcode='42501';
      end if;
    elsif r.state<>'bound' or not exists (
      select from weft.assistant_confirmation_steps root
        join weft.assistant_confirmation_steps parent on parent.confirmation=root.confirmation
        join weft_meta.assistant_follows e on (e.root_id,e.root_version,e.parent_id,e.parent_version,
          e.child_id,e.child_version)=(root.action_id,root.action_version,parent.action_id,
            parent.action_version,step.action_id,step.action_version)
        join weft.team_effects effect on effect.id=parent.claimed and not effect.recorded
      where root.confirmation=r.id and root.ordinal=0 and root.claimed=r.root_call
        and parent.ordinal=step.parent_ordinal and parent.claimed=p_parent and parent.effect_checked
        and not exists(select from weft.assistant_confirmation_steps prior
          where prior.confirmation=r.id and prior.parent_ordinal=parent.ordinal
            and prior.ordinal<step.ordinal and not exists(
              select from weft.audit_facts f where f.id=prior.claimed and f.outcome='succeeded'))
    ) then raise exception 'unexpected parent' using errcode='42501'; end if;
  elsif p_parent is not null then
    raise exception 'confirmation required' using errcode='42501';
  end if;
  perform weft.open_action_attempt(p_call_id,'user',weft.require_person()::text,p_via,p_action_id,
    p_action_version,p_target_kind,p_target_id,p_owner,p_lease_seconds);
  update weft.action_attempts set owner_check=sha256(convert_to(p_owner,'UTF8')) where id=p_call_id;
  if p.credential='assistant_confirmed' then
    update weft.assistant_confirmation_steps set claimed=p_call_id
      where confirmation=r.id and ordinal=step.ordinal;
    if step.ordinal=0 then
      update weft.assistant_confirmations set root_call=p_call_id,state='bound',
        bound_until=(select lease_expires_at from weft.action_attempts where id=p_call_id)
        where id=r.id and approved_until>clock_timestamp();
      if not found then raise exception 'approval expired' using errcode='42501'; end if;
    end if;
  end if;
end $$;
revoke all on function weft.open_person_attempt(uuid,text,text,integer,text,uuid,text,integer,uuid) from public;
grant execute on function weft.open_person_attempt(uuid,text,text,integer,text,uuid,text,integer,uuid) to weft_business;
create or replace function weft.open_person_attempt(p_call_id uuid,p_via text,p_action_id text,
  p_action_version integer,p_target_kind text,p_target_id uuid,p_owner text,p_lease_seconds integer)
returns void language sql security definer set search_path = '' as $$
  select weft.open_person_attempt(p_call_id,p_via,p_action_id,p_action_version,p_target_kind,
    p_target_id,p_owner,p_lease_seconds,null)
$$;

create function weft.confirmed_input(p_call uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare p weft.session_proofs := weft.current_proof();
  reviewed jsonb;
begin
  perform weft.require_full_person();
  select r.input into reviewed from weft.assistant_confirmations r
    join weft.action_attempts a on a.id=r.root_call and a.confirmation=r.id
    where r.id=p.confirmation and r.root_call=p_call and r.state='bound' and a.state='pending'
      and r.decided_session=p.session_id and r.connection=p.connection;
  if not found then raise exception 'bound root required' using errcode='42501'; end if;
  return reviewed;
end $$;
revoke all on function weft.confirmed_input(uuid) from public;
grant execute on function weft.confirmed_input(uuid) to weft_business;
CREATE OR REPLACE FUNCTION weft.team_effect(p_call uuid, p_action text, p_target_kind text, p_target uuid, p_args jsonb)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.require_company();
    person pg_catalog.text;
    attempt weft.action_attempts%rowtype;
    r weft.assistant_confirmations;
  begin
    person := weft.require_person()::pg_catalog.text;
    select a.* into attempt
      from weft.action_attempts a
     where a.id = p_call
       and a.company_id = company
       and a.state = 'pending'
       and a.lease_expires_at > pg_catalog.clock_timestamp()
       and a.actor_kind = 'user'
       and a.actor_name = person
       and a.action_id = p_action
       and a.target_kind = p_target_kind
       and a.target_id = p_target
       for update;
    if not found then
      raise exception 'a change of the team runs only inside its admitted call' using errcode = '42501';
    end if;
    perform weft.match_attempt(attempt);
    if attempt.confirmation is not null then
      perform weft.check_assistant_action(p_action,attempt.action_version,p_target);
      if p_args is null then raise exception 'assistant_excluded' using errcode='42501'; end if;
      r := weft.lock_review(attempt.confirmation);
    else
      perform weft.lock_team(company);
    end if;
    if attempt.connection is not null and attempt.confirmation is null then
      perform from weft.assistant_connections c
        where c.company_id = company and c.id = attempt.connection for share;
    elsif attempt.connection is null and p_action = 'core.person.roles_set' then
      -- A role replacement may retire connections. Take their locks before
      -- locking the administrator's session, even if a replacement permits access.
      perform from weft.assistant_connections c
        where c.company_id = company and c.person = p_target and c.state = 'live'
        order by c.id for update;
      perform from weft.assistant_confirmations a join weft.assistant_connections c
        on c.id=a.connection where c.person=p_target and a.state in ('pending','approved')
        order by c.id,a.id for update of a;
    elsif attempt.connection is null and p_action in ('core.person.deactivated','core.person.second_factor_reset') then
      perform weft.revoke_ineligible(p_target,true);
    end if;
    perform weft.require_open_session();
    perform weft.audit_admitted(
      attempt.actor_kind, attempt.actor_name, attempt.action_id, attempt.action_version,
      attempt.target_kind, attempt.target_id
    );
    if attempt.confirmation is not null then
      if r.state<>'bound' or r.decided_session is distinct from (weft.current_proof()).session_id
        or (r.root_call=p_call and not weft.review_current(r)) then
        raise exception 'review changed' using errcode='42501';
      end if;
      update weft.assistant_confirmation_steps set effect_checked=true
        where confirmation=r.id and claimed=p_call and not effect_checked
          and action_id=p_action and action_version=attempt.action_version
          and target_kind=p_target_kind and target_id=p_target and args=p_args
          and (ordinal=0)=(p_call=r.root_call);
      if not found or r.bound_until is null or clock_timestamp()>=r.bound_until
         or clock_timestamp()>=attempt.lease_expires_at then
        raise exception 'confirmation unavailable' using errcode='42501';
      end if;
    end if;
    perform weft.team_effect_begin(attempt);
    return company;
  end
  $$;

-- Check the provider inside the admitted effect even for same-stage moves.
CREATE OR REPLACE FUNCTION weft.deal_move(p_call uuid, p_deal uuid, p_stage uuid)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $$
  declare
    company pg_catalog.uuid := weft.team_effect(p_call, 'core.deal.moved', 'deal', p_deal,
      jsonb_build_object('stage', p_stage));
    person pg_catalog.uuid := weft.require_full_person();
    found_deal weft.deals%rowtype;
    site_id pg_catalog.uuid;
    assignee pg_catalog.uuid;
    stage_type pg_catalog.text;
    contact_type pg_catalog.text;
    needs_customer pg_catalog.text := 'f';
    next_seq pg_catalog.int4;
    kept pg_catalog.text[];
  begin
    if weft.sales_provider('sales.deals') is null then
      raise exception 'Sales is off' using errcode='55000';
    end if;
    if p_deal is null or p_stage is null then
      raise exception 'a deal moves to a stage' using errcode = '22023';
    end if;
    select d.* into found_deal from weft.deals d where d.id = p_deal for update;
    if not found then
      raise exception 'the deal does not exist' using errcode = 'P0002';
    end if;
    select c.site_id, c.assignee into site_id, assignee
      from weft.contacts c
     where c.id = found_deal.contact_id;
    if not weft.grant_covers(
      person, 'deal', 'update', '{stage}', found_deal.id, array[site_id], assignee
    ) then
      raise exception 'no bundle moves this deal' using errcode = '42501';
    end if;
    select s.type into stage_type from weft.deal_stages s where s.id = p_stage;
    if stage_type is null then
      raise exception 'the stage does not exist' using errcode = 'P0002';
    end if;
    -- Lock the contact before deciding the customer step, and check the move
    -- again under that lock. A same-stage move still reports the flag.
    if stage_type = 'won' then
      select c.site_id, c.assignee, st.type
        into site_id, assignee, contact_type
        from weft.contacts c
        join weft.contact_statuses st
          on st.company_id = c.company_id and st.id = c.status_id
       where c.id = found_deal.contact_id
         for update of c;
      if not found then
        raise exception 'the contact does not exist' using errcode = 'P0002';
      end if;
      if not weft.grant_covers(
        person, 'deal', 'update', '{stage}', found_deal.id, array[site_id], assignee
      ) then
        raise exception 'no bundle moves this deal' using errcode = '42501';
      end if;
      if contact_type is distinct from 'customer' then
        needs_customer := 't';
      end if;
    end if;
    if found_deal.stage_id = p_stage then
      kept := array[
        found_deal.stage_id::pg_catalog.text, p_stage::pg_catalog.text,
        found_deal.contact_id::pg_catalog.text, stage_type, 'f', needs_customer
      ];
      update weft.team_effects e set previous = kept where e.id = p_call;
      return kept;
    end if;
    select coalesce(pg_catalog.max(m.seq), 0) + 1 into next_seq
      from weft.deal_moves m
     where m.deal_id = found_deal.id;
    insert into weft.deal_moves (company_id, id, deal_id, from_stage, to_stage, seq)
    values (company, p_call, found_deal.id, found_deal.stage_id, p_stage, next_seq);
    update weft.deals d set stage_id = p_stage where d.id = found_deal.id;
    kept := array[
      found_deal.stage_id::pg_catalog.text, p_stage::pg_catalog.text,
      found_deal.contact_id::pg_catalog.text, stage_type, 't', needs_customer
    ];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;


drop function weft.deal_move_enabled(uuid,uuid,uuid);

alter function weft.finish_person_call(uuid,jsonb) rename to finish_unconfirmed;
revoke all on function weft.finish_unconfirmed(uuid,jsonb) from weft_business,weft_assistant;
create function weft.finish_person_call(p_call_id uuid,p_body jsonb) returns text
language plpgsql security definer set search_path = '' as $$
begin
  if (weft.current_proof()).credential='assistant_confirmed' then
    raise exception 'confirmed finish required' using errcode='42501';
  end if;
  return weft.finish_unconfirmed(p_call_id,p_body);
end $$;
revoke all on function weft.finish_person_call(uuid,jsonb) from public;
grant execute on function weft.finish_person_call(uuid,jsonb) to weft_business,weft_assistant;

create function weft.finish_review(p_call uuid,p_owner text,p_body jsonb,p_root boolean)
returns text language plpgsql set search_path = '' as $$
declare
  p weft.session_proofs := weft.current_proof();
  a weft.action_attempts;
  step weft.assistant_confirmation_steps;
  recorded text;
begin
  select * into a from weft.action_attempts where id=p_call and state='pending'
    and owner_check=sha256(convert_to(p_owner,'UTF8')) and confirmation=p.confirmation for update;
  if not found then raise exception 'invalid attempt' using errcode='42501'; end if;
  perform weft.match_attempt(a);
  select s.* into step from weft.assistant_confirmation_steps s
    join weft.assistant_confirmations r on r.id=s.confirmation
    where r.id=p.confirmation and r.state='bound' and r.decided_session=p.session_id
      and s.claimed=p_call and s.effect_checked and (r.root_call=p_call)=p_root and (s.ordinal=0)=p_root;
  -- A parent needs its children's receipts. Its own receipt is being made now.
  if not found or exists(
    select from weft.assistant_confirmation_steps s
    where s.confirmation=p.confirmation and s.ordinal>0 and (p_root or s.parent_ordinal=step.ordinal)
      and (not s.effect_checked or not exists(
        select from weft.audit_facts f join weft.action_attempts child on child.id=f.id
        where f.id=s.claimed and f.confirmation=p.confirmation and f.outcome='succeeded'
          and child.state='reconciled'))
  ) then raise exception 'incomplete review' using errcode='42501'; end if;
  recorded := weft.write_action_fact(a.id,'succeeded',a.actor_kind,a.actor_name,a.via,
    a.action_id,a.action_version,a.target_kind,a.target_id,p_body);
  perform weft.close_attempt_row(a.id);
  if p_root then
    -- Compact tuples keep the maximum batch under the response size limit.
    update weft.assistant_confirmations set state='done',outcome=(
      select jsonb_build_object('status','done','facts',jsonb_agg(
        jsonb_build_array(f.id,f.action_id,f.action_version,f.target_kind,f.target_id,f.outcome)
        order by s.ordinal))
      from weft.assistant_confirmation_steps s join weft.audit_facts f on f.id=s.claimed
      where s.confirmation=p.confirmation)
    where id=p.confirmation;
  end if;
  return recorded;
end $$;
revoke all on function weft.finish_review(uuid,text,jsonb,boolean) from public;
create function weft.finish_confirmed_root(p_call uuid,p_owner text,p_body jsonb) returns text
language sql security definer set search_path = '' as $$
  select weft.finish_review(p_call,p_owner,p_body,true)
$$;
create function weft.finish_confirmed_step(p_call uuid,p_owner text,p_body jsonb) returns text
language sql security definer set search_path = '' as $$
  select weft.finish_review(p_call,p_owner,p_body,false)
$$;
revoke all on function weft.finish_confirmed_root(uuid,text,jsonb),weft.finish_confirmed_step(uuid,text,jsonb) from public;
grant execute on function weft.finish_confirmed_root(uuid,text,jsonb),weft.finish_confirmed_step(uuid,text,jsonb) to weft_business;

-- Both owner recovery and the worker record a failed fact under the attempt lock.
create function weft.fail_review() returns trigger language plpgsql set search_path = '' as $$
begin
  update weft.assistant_confirmations set state='failed'
    where id=new.confirmation and root_call=new.id and state='bound';
  if not found then raise exception 'invalid failed review' using errcode='42501'; end if;
  update weft.assistant_confirmation_steps set claimed=null,effect_checked=false
    where confirmation=new.confirmation;
  return null;
end $$;
revoke all on function weft.fail_review() from public;
create trigger fail_review after insert on weft.audit_facts for each row
  when (new.confirmation is not null and new.outcome='failed') execute function weft.fail_review();

alter function weft.sweep_assistants() rename to sweep_connections;
revoke all on function weft.sweep_connections() from weft_jobs;
create function weft.sweep_assistants() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  n integer := weft.sweep_connections();
  request uuid;
begin
  update weft.assistant_confirmations set state='expired' where id in (
    select id from weft.assistant_confirmations where
      (state='pending' and expires_at<=clock_timestamp()) or
      (state='approved' and approved_until<=clock_timestamp())
    order by id limit 100 for update skip locked);
  for request in select id from weft.assistant_confirmations
    where ended_at<clock_timestamp()-interval '24 hours' and snapshot is not null
    order by ended_at limit 100 for update skip locked
  loop
    update weft.assistant_confirmation_steps set args=null where confirmation=request;
    update weft.assistant_confirmations set snapshot=null,input=null,outcome=null,fingerprint=null where id=request;
    delete from weft.assistant_confirmations where id=request and root_call is null;
  end loop;
  return n;
end $$;
revoke all on function weft.sweep_assistants() from public;
grant execute on function weft.sweep_assistants() to weft_jobs;
