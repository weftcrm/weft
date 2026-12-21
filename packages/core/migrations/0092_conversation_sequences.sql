-- SPDX-License-Identifier: AGPL-3.0-only
-- Conversation sequences, wait-time rules, unanswered operator alerts,
-- concurrent stop-on-reply protection, and S60 historical import (S94).

alter table weft.conversation_threads
  add column unanswered_alerted_at timestamptz,
  add column waiting_since timestamptz;

-- Capture the transition even when an existing thread is reopened. Older waits
-- use their last message as the initial anchor until the next reply.
create function weft.conversation_wait_transition() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.awaiting_reply and (tg_op='INSERT' or not old.awaiting_reply) then
    new.waiting_since := new.last_message_at;
    new.unanswered_alerted_at := null;
  elsif not new.awaiting_reply then
    new.waiting_since := null;
  elsif new.waiting_since is null then
    new.waiting_since := old.last_message_at;
  end if;
  return new;
end $$;
revoke all on function weft.conversation_wait_transition() from public;
create trigger conversation_wait_transition before insert or update of awaiting_reply
on weft.conversation_threads for each row execute function weft.conversation_wait_transition();

create function weft.conversation_owner(viewer uuid) returns boolean language sql stable set search_path='' as $$
  select exists(select from weft.user_roles u join weft.roles r
    on r.company_id=u.company_id and r.id=u.role_id
    where u.company_id=weft.require_company() and u.user_id=viewer and r.ready_key='owner')
$$;
revoke all on function weft.conversation_owner(uuid) from public;

create table weft.conversation_sequences (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  historical boolean not null default false,
  import_source text,
  slug text not null check (slug ~ '^[a-z][a-z0-9_-]{1,63}$'),
  name text not null check (length(btrim(name)) between 1 and 120),
  trigger_kind text not null default 'manual'
    check (trigger_kind in ('manual','after_activity','before_appointment')),
  channel_kind text not null
    check (channel_kind in ('email','whatsapp_business','whatsapp_web','simulated')),
  line_key text not null check (line_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  steps jsonb not null check (
    jsonb_typeof(steps) = 'array'
    and jsonb_array_length(steps) between 1 and 20
    and octet_length(steps::text) <= 65536
  ),
  active boolean not null default true,
  created_by uuid not null references weft_auth.users(id),
  updated_by uuid not null references weft_auth.users(id),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (company_id, id),
  unique (company_id, slug)
);

create table weft.conversation_sequence_enrollments (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  sequence_id uuid not null,
  contact_id uuid not null,
  thread_id uuid,
  activity_id uuid,
  historical_activity_id uuid,
  import_session_id uuid,
  source_state text,
  intent_id uuid,
  requested_thread_id uuid,
  requested_start timestamptz,
  step_snapshot jsonb not null,
  name_snapshot text not null,
  unique (company_id,author_id,intent_id),
  foreign key (company_id,import_session_id) references weft.import_sessions(company_id,id),
  author_id uuid not null references weft_auth.users(id),
  channel_kind text not null
    check (channel_kind in ('email','whatsapp_business','whatsapp_web','simulated')),
  line_key text not null check (line_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  state text not null default 'active'
    check (state in ('active','paused','completed','stopped_reply','stopped_channel','stopped_manual','stopped_access')),
  current_step integer not null default 1 check (current_step between 1 and 20),
  next_due_at timestamptz,
  last_sent_at timestamptz,
  last_error text check (last_error is null or last_error in ('channel_missing','access_denied','uncertain_step')),
  uncertain_step integer check (uncertain_step is null or uncertain_step between 1 and 20),
  revision uuid not null default gen_random_uuid(),
  imported boolean not null default false,
  enrolled_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (company_id, id),
  foreign key (company_id, sequence_id) references weft.conversation_sequences(company_id, id),
  foreign key (company_id, contact_id) references weft.contacts(company_id, id),
  foreign key (company_id, thread_id) references weft.conversation_threads(company_id, id),
  foreign key (company_id, activity_id) references weft.activities(company_id, id) on delete set null (activity_id)
);

create unique index conversation_seq_enr_activity_idx
  on weft.conversation_sequence_enrollments(company_id, sequence_id, activity_id)
  where activity_id is not null;
create index conversation_seq_enr_due_idx
  on weft.conversation_sequence_enrollments(company_id, next_due_at, id)
  where state = 'active' and next_due_at is not null;
create index conversation_seq_enr_contact_idx
  on weft.conversation_sequence_enrollments(company_id, contact_id)
  where state in ('active','paused');

create table weft.conversation_wait_rules (
  company_id uuid primary key references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  unanswered_minutes integer not null default 10 check (unanswered_minutes between 1 and 10080),
  enabled boolean not null default true,
  updated_by uuid not null references weft_auth.users(id),
  updated_at timestamptz not null default clock_timestamp(),
  unique (company_id, id)
);

alter table weft.conversation_sequences enable row level security;
alter table weft.conversation_sequences force row level security;
create policy conversation_sequences_company on weft.conversation_sequences
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());

alter table weft.conversation_sequence_enrollments enable row level security;
alter table weft.conversation_sequence_enrollments force row level security;
create policy conversation_sequence_enrollments_company on weft.conversation_sequence_enrollments
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());

alter table weft.conversation_wait_rules enable row level security;
alter table weft.conversation_wait_rules force row level security;
create policy conversation_wait_rules_company on weft.conversation_wait_rules
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());

insert into weft_meta.actions(
  action_id, action_version, target_kind, allow_system,
  grant_resource, grant_operation, grant_fields, changes_team
) values
  ('core.conversations.sequence.saved', 1, 'user', '{}', 'user', 'read', '{name}', true),
  ('core.conversations.sequence.enrolled', 1, 'user', '{}', 'user', 'read', '{name}', true),
  ('core.conversations.sequence.changed', 1, 'user', '{}', 'user', 'read', '{name}', true),
  ('core.conversations.channel.toggled', 1, 'user', '{}', 'user', 'read', '{name}', true),
  ('core.conversations.wait_rule.saved', 1, 'user', '{}', 'user', 'read', '{name}', true);

-- Pure UTC due timestamp calculation (never depends on session time zone or DST).
create function weft.conversation_sequence_next_due(
  p_base timestamptz,
  p_delay_minutes integer,
  p_send_hour_utc text default null
) returns timestamptz language plpgsql immutable set search_path = '' as $$
declare
  delayed timestamptz := p_base + pg_catalog.make_interval(mins => p_delay_minutes);
  candidate timestamp;
begin
  if p_send_hour_utc is null or btrim(p_send_hour_utc) = '' then
    return delayed;
  end if;
  if p_send_hour_utc !~ '^([01][0-9]|2[0-3]):[0-5][0-9]Z$' then
    raise exception 'invalid sendHourUtc' using errcode = '22023';
  end if;
  candidate := (delayed at time zone 'UTC')::date + pg_catalog.left(p_send_hour_utc, 5)::time;
  if candidate < (delayed at time zone 'UTC') then
    candidate := candidate + interval '1 day';
  end if;
  return candidate at time zone 'UTC';
end $$;
revoke all on function weft.conversation_sequence_next_due(timestamptz, integer, text) from public;

-- Live author permission check (S71 pattern): re-verified on every automated send.
create function weft.conversation_sequence_author_allowed(
  p_author uuid,
  p_contact uuid
) returns boolean language sql stable set search_path = '' as $$
  select exists (
    select from weft.contacts c
    join weft_auth.users u on u.id = p_author
    where c.company_id = weft.require_company()
      and c.id = p_contact
      and c.merged_into is null
      and u.deactivated_at is null and c.assignee=p_author
      and 'notes' = any(weft.visible_fields(p_author, 'contact', c.id, array[c.site_id], c.assignee))
      and weft.grant_covers(p_author, 'contact', 'update', array['notes'], c.id, array[c.site_id], c.assignee)
  )
$$;
revoke all on function weft.conversation_sequence_author_allowed(uuid, uuid) from public;

-- Toggle a channel line active/inactive (owner).
create function weft.conversation_channel_set_active(
  p_call uuid,
  p_kind text,
  p_line_key text,
  p_active boolean
) returns boolean language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  norm_line text := lower(btrim(p_line_key));
  found_id uuid;
begin
  perform weft.team_effect(p_call, 'core.conversations.channel.toggled', 'user', viewer);
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if not weft.conversation_owner(viewer) then
    raise exception 'denied' using errcode = '42501';
  end if;
  if p_kind not in ('email','whatsapp_business','whatsapp_web','simulated')
    or norm_line !~ '^[a-z][a-z0-9_-]{0,63}$' then
    raise exception 'invalid channel' using errcode = '22023';
  end if;
  update weft.conversation_channels
    set active = p_active, updated_by = viewer
    where company_id = tenant and kind = p_kind and line_key = norm_line
    returning id into found_id;
  return found_id is not null;
end $$;
revoke all on function weft.conversation_channel_set_active(uuid, text, text, boolean) from public;
grant execute on function weft.conversation_channel_set_active(uuid, text, text, boolean) to weft_business;

create function weft.conversation_validate_steps(p_steps jsonb) returns void
language plpgsql immutable set search_path='' as $$
declare
  step_count integer;
  idx integer;
  step_obj jsonb;
  delay_val integer;
  body_val text;
  hour_val text;
begin
  step_count := jsonb_array_length(p_steps);
  if step_count < 1 or step_count > 20 then
    raise exception 'invalid sequence steps' using errcode = '22023';
  end if;
  for idx in 0 .. step_count - 1 loop
    step_obj := p_steps->idx;
    if jsonb_typeof(step_obj) is distinct from 'object' then
      raise exception 'invalid sequence step' using errcode = '22023';
    end if;
    delay_val := (step_obj->>'delayMinutes')::integer;
    body_val := step_obj->>'body';
    hour_val := nullif(btrim(coalesce(step_obj->>'sendHourUtc', '')), '');
    if jsonb_typeof(step_obj->'stepOrder') is distinct from 'number'
      or jsonb_typeof(step_obj->'delayMinutes') is distinct from 'number'
      or jsonb_typeof(step_obj->'body') is distinct from 'string'
      or jsonb_typeof(step_obj->'sendHourUtc') not in ('string','null')
      or (step_obj->>'stepOrder')::integer is distinct from idx + 1
      or delay_val is null or delay_val < 0 or delay_val > 525600
      or body_val is null or length(btrim(body_val)) not between 1 and 4000
      or (hour_val is not null and hour_val !~ '^([01][0-9]|2[0-3]):[0-5][0-9]Z$') then
      raise exception 'invalid sequence step' using errcode = '22023';
    end if;
  end loop;

end $$;
revoke all on function weft.conversation_validate_steps(jsonb) from public;

create function weft.conversation_matches_thread(person uuid, contact uuid, thread uuid, kind text, line text)
returns boolean language sql stable set search_path='' as $$
  select thread is null or exists (
    select from weft.conversation_threads t join weft.conversation_channels ch
      on ch.company_id=t.company_id and ch.id=t.channel_id
    where t.company_id=weft.require_company() and t.id=thread and t.state='open'
      and ch.kind=$4 and ch.line_key=line and weft.conversation_contact(t.contact_id)=contact
      and weft.conversation_thread_visible(person,t))
$$;
revoke all on function weft.conversation_matches_thread(uuid,uuid,uuid,text,text) from public;

-- Create or update a sequence definition (owner).
create function weft.conversation_sequence_save(
  p_call uuid,
  p_slug text,
  p_name text,
  p_trigger_kind text,
  p_channel_kind text,
  p_line_key text,
  p_steps jsonb,
  p_active boolean default true
) returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  norm_slug text := lower(btrim(p_slug));
  norm_line text := lower(btrim(p_line_key));
  seq_id uuid;
begin
  perform weft.team_effect(p_call, 'core.conversations.sequence.saved', 'user', viewer);
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if not weft.conversation_owner(viewer) then
    raise exception 'denied' using errcode = '42501';
  end if;
  if p_trigger_kind is distinct from 'manual' then
    raise exception 'only manual sequences are supported' using errcode='22023';
  end if;
  if norm_slug !~ '^[a-z][a-z0-9_-]{1,63}$'
    or p_name is null or length(btrim(p_name)) not between 1 and 120
    or p_channel_kind not in ('email','whatsapp_business','whatsapp_web','simulated')
    or norm_line !~ '^[a-z][a-z0-9_-]{0,63}$'
    or jsonb_typeof(p_steps) is distinct from 'array' then
    raise exception 'invalid sequence definition' using errcode = '22023';
  end if;
  perform weft.conversation_validate_steps(p_steps);
  insert into weft.conversation_sequences(
    company_id, slug, name, trigger_kind, channel_kind, line_key, steps, active, created_by, updated_by
  ) values (
    tenant, norm_slug, btrim(p_name), p_trigger_kind, p_channel_kind, norm_line, p_steps, p_active, viewer, viewer
  )
  on conflict (company_id, slug) do update set
    name = excluded.name,
    trigger_kind = excluded.trigger_kind,
    channel_kind = excluded.channel_kind,
    line_key = excluded.line_key,
    steps = excluded.steps,
    active = excluded.active,
    updated_by = viewer,
    updated_at = clock_timestamp()
  where not weft.conversation_sequences.historical
  returning id into seq_id;
  if not found then raise exception 'reserved historical slug' using errcode='22023'; end if;
  return seq_id;
end $$;
revoke all on function weft.conversation_sequence_save(uuid, text, text, text, text, text, jsonb, boolean) from public;
grant execute on function weft.conversation_sequence_save(uuid, text, text, text, text, text, jsonb, boolean) to weft_business;

create function weft.conversation_sequences_list()
returns table(
  id uuid, slug text, name text, trigger_kind text,
  channel_kind text, line_key text, step_count integer, active boolean
) language plpgsql stable security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  if not weft.conversations_enabled() then return; end if;
  return query
    select s.id, s.slug, s.name, s.trigger_kind, s.channel_kind, s.line_key, jsonb_array_length(s.steps), s.active
    from weft.conversation_sequences s
    where s.company_id = tenant and not s.historical
      and exists(select from weft.person_bundles(viewer) b where b.resource='contact'
        and b.operation='update' and 'notes'=any(b.fields))
    order by s.name, s.id;
end $$;
revoke all on function weft.conversation_sequences_list() from public;
grant execute on function weft.conversation_sequences_list() to weft_business;

-- Enroll a contact into a sequence. Caller must have write access on contact notes.
create function weft.conversation_sequence_enroll(
  p_call uuid,
  p_sequence_id uuid,
  p_contact_id uuid,
  p_thread_id uuid default null,
  p_activity_id uuid default null,
  p_start_at timestamptz default null,
  p_intent uuid default null
) returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  seq weft.conversation_sequences%rowtype;
  resolved_contact uuid;
  first_step jsonb;
  start_ts timestamptz := coalesce(p_start_at, clock_timestamp());
  due_ts timestamptz;
  enr_id uuid;
begin
  perform weft.team_effect(p_call, 'core.conversations.sequence.enrolled', 'user', viewer);
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if p_activity_id is not null or exists(select from weft.conversation_sequences
    where company_id=tenant and id=p_sequence_id and trigger_kind<>'manual') then raise exception 'only manual enrollment is supported' using errcode='22023'; end if;
  if p_intent is null then raise exception 'missing enrollment intent' using errcode='22023'; end if;
  select * into seq from weft.conversation_sequences
    where company_id = tenant and id = p_sequence_id and active and not historical and trigger_kind='manual';
  if not found then
    raise exception 'sequence not found' using errcode = '22023';
  end if;
  resolved_contact := weft.conversation_contact(p_contact_id);
  if resolved_contact is null
    or not weft.conversation_sequence_author_allowed(viewer, resolved_contact) then
    raise exception 'denied' using errcode = '42501';
  end if;
  if not weft.conversation_matches_thread(viewer,resolved_contact,p_thread_id,seq.channel_kind,seq.line_key) then
    raise exception 'denied' using errcode='42501';
  end if;
  first_step := seq.steps->0;
  due_ts := weft.conversation_sequence_next_due(
    start_ts,
    (first_step->>'delayMinutes')::integer,
    nullif(btrim(coalesce(first_step->>'sendHourUtc', '')), '')
  );

  insert into weft.conversation_sequence_enrollments(
    company_id, sequence_id, contact_id, thread_id, activity_id, author_id,
    channel_kind, line_key, state, current_step, next_due_at, enrolled_at,
    intent_id,requested_thread_id,requested_start,step_snapshot,name_snapshot
  ) values (
    tenant, seq.id, resolved_contact, p_thread_id, p_activity_id, viewer,
    seq.channel_kind, seq.line_key, 'active', 1, due_ts, start_ts,
    p_intent,p_thread_id,p_start_at,seq.steps,seq.name
  ) on conflict (company_id,author_id,intent_id) do nothing returning id into enr_id;
  if not found then
    select id into enr_id from weft.conversation_sequence_enrollments
      where company_id=tenant and author_id=viewer and intent_id=p_intent and sequence_id=seq.id
        and contact_id=resolved_contact and requested_thread_id is not distinct from p_thread_id
        and requested_start is not distinct from p_start_at;
    if not found then raise exception 'conflicting enrollment intent' using errcode='22023'; end if;
  end if;
  return enr_id;
end $$;
revoke all on function weft.conversation_sequence_enroll(uuid, uuid, uuid, uuid, uuid, timestamptz, uuid) from public;
grant execute on function weft.conversation_sequence_enroll(uuid, uuid, uuid, uuid, uuid, timestamptz, uuid) to weft_business;

-- Pause, resume (from next step), or cancel an enrollment with optimistic revision check.
create function weft.conversation_sequence_enrollment_change(
  p_call uuid,
  p_enrollment_id uuid,
  p_op text,
  p_expected_revision uuid default null,
  p_now timestamptz default null
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  enr weft.conversation_sequence_enrollments%rowtype;
  seq weft.conversation_sequences%rowtype;
  resolved_contact uuid;
  step_obj jsonb;
  now_ts timestamptz := coalesce(p_now, clock_timestamp());
  next_due timestamptz;
  new_rev uuid := gen_random_uuid();
begin
  perform weft.team_effect(p_call, 'core.conversations.sequence.changed', 'user', viewer);
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if p_op not in ('pause','resume','cancel') then
    raise exception 'invalid enrollment operation' using errcode = '22023';
  end if;
  select * into enr from weft.conversation_sequence_enrollments
    where company_id = tenant and id = p_enrollment_id for update;
  if not found then
    raise exception 'enrollment not found' using errcode = '22023';
  end if;
  resolved_contact := weft.conversation_contact(enr.contact_id);
  if not weft.conversation_sequence_author_allowed(viewer, resolved_contact) then
    raise exception 'denied' using errcode = '42501';
  end if;
  if p_expected_revision is not null and enr.revision is distinct from p_expected_revision then
    return jsonb_build_object('changed', false, 'reason', 'conflict', 'state', enr.state, 'revision', enr.revision);
  end if;

  if p_op = 'pause' then
    if enr.state <> 'active' then
      return jsonb_build_object('changed', false, 'reason', 'not_active', 'state', enr.state, 'revision', enr.revision);
    end if;
    update weft.conversation_sequence_enrollments
      set state = 'paused', revision = new_rev, updated_at = now_ts
      where company_id = tenant and id = enr.id;
    return jsonb_build_object('changed', true, 'state', 'paused', 'currentStep', enr.current_step, 'revision', new_rev);
  elsif p_op = 'cancel' then
    if enr.state in ('completed','stopped_reply','stopped_manual') then
      return jsonb_build_object('changed', false, 'reason', 'already_stopped', 'state', enr.state, 'revision', enr.revision);
    end if;
    update weft.conversation_sequence_enrollments
      set state = 'stopped_manual', next_due_at = null, revision = new_rev, updated_at = now_ts
      where company_id = tenant and id = enr.id;
    return jsonb_build_object('changed', true, 'state', 'stopped_manual', 'currentStep', enr.current_step, 'revision', new_rev);
  else
    -- resume from the next step without re-sending previous steps
    if enr.state not in ('paused','stopped_channel') then
      return jsonb_build_object('changed', false, 'reason', 'cannot_resume', 'state', enr.state, 'revision', enr.revision);
    end if;
    if enr.uncertain_step is not null then
      return jsonb_build_object('changed', false, 'reason', 'uncertain_step', 'state', enr.state, 'revision', enr.revision);
    end if;
    select * into seq from weft.conversation_sequences
      where company_id = tenant and id = enr.sequence_id;
    if not seq.active or seq.trigger_kind <> 'manual' or enr.historical_activity_id is not null
      or (enr.imported and not exists(select from weft.import_sessions i where i.company_id=tenant
        and i.id=enr.import_session_id and i.state='completed'))
      or not weft.conversation_sequence_author_allowed(enr.author_id,resolved_contact)
      or not weft.conversation_matches_thread(enr.author_id,resolved_contact,enr.thread_id,enr.channel_kind,enr.line_key) then
      return jsonb_build_object('changed',false,'reason','cannot_resume','state',enr.state,'revision',enr.revision);
    end if;
    step_obj := enr.step_snapshot->(enr.current_step - 1);
    if step_obj is null then
      update weft.conversation_sequence_enrollments
        set state = 'completed', next_due_at = null, revision = new_rev, updated_at = now_ts
        where company_id = tenant and id = enr.id;
      return jsonb_build_object('changed', true, 'state', 'completed', 'currentStep', enr.current_step, 'revision', new_rev);
    end if;
    next_due := weft.conversation_sequence_next_due(
      now_ts,
      (step_obj->>'delayMinutes')::integer,
      nullif(btrim(coalesce(step_obj->>'sendHourUtc', '')), '')
    );
    update weft.conversation_sequence_enrollments
      set state = 'active', next_due_at = next_due, last_error = null,
          revision = new_rev, updated_at = now_ts
      where company_id = tenant and id = enr.id;
    return jsonb_build_object(
      'changed', true, 'state', 'active', 'currentStep', enr.current_step,
      'nextDueAt', next_due, 'revision', new_rev
    );
  end if;
end $$;
revoke all on function weft.conversation_sequence_enrollment_change(uuid, uuid, text, uuid, timestamptz) from public;
grant execute on function weft.conversation_sequence_enrollment_change(uuid, uuid, text, uuid, timestamptz) to weft_business;

-- Lists enrollments whose linked contact is visible to the current viewer.
create function weft.conversation_sequence_enrollments_list(p_contact_id uuid default null)
returns table(
  id uuid, sequence_id uuid, sequence_name text, contact_id uuid, contact_name text,
  thread_id uuid, channel_kind text, line_key text, state text, current_step integer,
  total_steps integer, next_due_at timestamptz, last_sent_at timestamptz,
  last_error text, uncertain_step integer, revision uuid
) language plpgsql stable security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  target_contact uuid := case when p_contact_id is null then null else weft.conversation_contact(p_contact_id) end;
begin
  if not weft.conversations_enabled() then return; end if;
  return query
    select e.id, e.sequence_id, case when e.imported and viewer is distinct from c.assignee then '' else e.name_snapshot end as sequence_name,
      weft.conversation_contact(e.contact_id) as contact_id,
      case when 'name'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
        then c.name else '' end as contact_name,
      case when weft.conversation_matches_thread(viewer,c.id,e.thread_id,e.channel_kind,e.line_key) then e.thread_id end, e.channel_kind, e.line_key, e.state, e.current_step,
      jsonb_array_length(e.step_snapshot) as total_steps,
      e.next_due_at, e.last_sent_at, e.last_error, e.uncertain_step, e.revision
    from weft.conversation_sequence_enrollments e
    join weft.contacts c on c.company_id = tenant and c.id = weft.conversation_contact(e.contact_id)
    where e.company_id = tenant
      and (p_contact_id is null or c.id = target_contact)
      and 'notes' = any(weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee))
    order by e.updated_at desc, e.id;
end $$;
revoke all on function weft.conversation_sequence_enrollments_list(uuid) from public;
grant execute on function weft.conversation_sequence_enrollments_list(uuid) to weft_business;

-- Save/read F36 unanswered-message wait rule (owner).
create function weft.conversation_wait_rule_save(
  p_call uuid,
  p_unanswered_minutes integer,
  p_enabled boolean
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  perform weft.team_effect(p_call, 'core.conversations.wait_rule.saved', 'user', viewer);
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if not weft.conversation_owner(viewer) then
    raise exception 'denied' using errcode = '42501';
  end if;
  if p_unanswered_minutes is null or p_unanswered_minutes not between 1 and 10080 then
    raise exception 'invalid unanswered minutes' using errcode = '22023';
  end if;
  insert into weft.conversation_wait_rules(company_id, unanswered_minutes, enabled, updated_by)
  values (tenant, p_unanswered_minutes, p_enabled, viewer)
  on conflict (company_id) do update set
    unanswered_minutes = excluded.unanswered_minutes,
    enabled = excluded.enabled,
    updated_by = viewer,
    updated_at = clock_timestamp();
  return jsonb_build_object('unansweredMinutes', p_unanswered_minutes, 'enabled', p_enabled);
end $$;
revoke all on function weft.conversation_wait_rule_save(uuid, integer, boolean) from public;
grant execute on function weft.conversation_wait_rule_save(uuid, integer, boolean) to weft_business;

create function weft.conversation_wait_rule_read()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  rule weft.conversation_wait_rules%rowtype;
begin
  perform weft.require_web_credential();
  if not weft.conversations_enabled() then
    return jsonb_build_object('unansweredMinutes', 10, 'enabled', false);
  end if;
  select * into rule from weft.conversation_wait_rules where company_id = tenant;
  if not found then
    return jsonb_build_object('unansweredMinutes', 10, 'enabled', true);
  end if;
  return jsonb_build_object('unansweredMinutes', rule.unanswered_minutes, 'enabled', rule.enabled);
end $$;
revoke all on function weft.conversation_wait_rule_read() from public;
grant execute on function weft.conversation_wait_rule_read() to weft_business;

-- Update conversation_message_receive (from 0090) so inbound replies lock in
-- consistent order (channel -> contact -> thread -> enrollments) and
-- immediately stop active or paused sequences for the replying contact/thread.
create or replace function weft.conversation_message_receive(
  p_call uuid,
  p_kind text,
  p_line_key text,
  p_external_id text default null,
  p_peer_name text default null,
  p_peer_address text default null,
  p_peer_phone text default null,
  p_subject text default null,
  p_body text default '',
  p_contact_id uuid default null,
  p_origin text default null,
  p_label text default 'uncertain',
  p_attachment_file_id uuid default null
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  v_channel_id uuid;
  v_thread_id uuid;
  v_msg_id uuid;
  norm_line text := lower(btrim(p_line_key));
  norm_origin text := coalesce(nullif(lower(btrim(p_origin)), ''), case when p_kind = 'email' then 'email' else 'whatsapp' end);
  norm_label text := coalesce(nullif(lower(btrim(p_label)), ''), 'uncertain');
  is_restricted boolean;
  contact_row weft.contacts%rowtype;
  dup_notice jsonb := null;
  alert_recipient uuid;
begin
  perform weft.team_effect(p_call,'core.conversations.message.received','user',viewer);
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if not weft.conversation_manager(viewer) then
    raise exception 'denied' using errcode = '42501';
  end if;
  if p_body is null or length(btrim(p_body)) = 0 or length(p_body) > 10000 then
    raise exception 'invalid message body' using errcode = '22023';
  end if;

  insert into weft.conversation_channels(company_id, kind, line_key, label, active)
  values (tenant, p_kind, norm_line, initcap(replace(norm_line, '_', ' ')), true)
  on conflict (company_id, kind, line_key)
  do update set label = weft.conversation_channels.label
  returning id into v_channel_id;

  -- Lock order: channel -> contact -> thread -> enrollments (matches sequence runner).
  if p_contact_id is not null then
    p_contact_id := weft.conversation_contact(p_contact_id);
    select * into contact_row from weft.contacts c
      where c.company_id=tenant and c.id=p_contact_id
        and 'notes'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
        and weft.grant_covers(viewer,'contact','update',array['notes'],c.id,array[c.site_id],c.assignee)
      for share;
    if not found then raise exception 'denied' using errcode='42501'; end if;
  end if;
  if p_external_id is not null then
    select m.thread_id,m.id,m.restricted into v_thread_id,v_msg_id,is_restricted
      from weft.conversation_messages m where m.company_id=tenant
        and m.channel_id=v_channel_id and m.external_id=p_external_id;
    if found then
      if not exists(select from weft.conversation_threads t where t.company_id=tenant and t.id=v_thread_id
        and weft.conversation_thread_visible(viewer,t)) then
        raise exception 'denied' using errcode='42501';
      end if;
      return jsonb_build_object('threadId',v_thread_id,'messageId',v_msg_id,
        'deduplicated',true,'restricted',is_restricted,'crossSiteDuplicate',null);
    end if;
  end if;
  is_restricted := norm_label <> 'operational'
    or norm_origin not in ('email','whatsapp','chat','note','activity','transcript','memory','record','plugin');

  if p_contact_id is not null then
    select t.id into v_thread_id from weft.conversation_threads t
      where t.company_id=tenant and t.channel_id=v_channel_id and t.state='open'
        and weft.conversation_contact(t.contact_id)=p_contact_id
      order by t.last_message_at desc limit 1 for update;
  else
    select t.id into v_thread_id from weft.conversation_threads t
      where t.company_id=tenant and t.channel_id=v_channel_id and t.state='open'
        and t.contact_id is null and t.received_by=viewer
        and (lower(t.peer_address)=lower(nullif(p_peer_address,'')) or
          (p_peer_address is null and t.peer_phone=nullif(p_peer_phone,'')))
      order by t.last_message_at desc limit 1 for update;
    select jsonb_build_object(
      'exists', true,
      'siteName', d.site_label,
      'assigneeName', d.assignee_display_name
    ) into dup_notice
    from weft.contact_duplicate_check(p_peer_name, p_peer_address, p_peer_phone) d
    where d.seen = false and not d.limited
    limit 1;
  end if;

  if v_thread_id is null then
    insert into weft.conversation_threads(
      company_id, channel_id, contact_id, peer_name, peer_address, peer_phone, subject, state, awaiting_reply
    ) values (
      tenant, v_channel_id, p_contact_id, p_peer_name, p_peer_address, p_peer_phone, p_subject, 'open', true
    ) returning id into v_thread_id;
  else
    update weft.conversation_threads
      set awaiting_reply = true, last_message_at = clock_timestamp()
      where company_id = tenant and id = v_thread_id;
  end if;

  insert into weft.conversation_messages(
    company_id, channel_id, thread_id, direction, author_id, external_id, delivery_status,
    body, attachment_file_id, origin, label, restricted, imported
  ) values (
    tenant, v_channel_id, v_thread_id, 'inbound', null, p_external_id, 'received',
    p_body, p_attachment_file_id, norm_origin, norm_label, is_restricted, false
  ) returning id into v_msg_id;

  if p_contact_id is not null then
    perform weft.bind_subjects(
      'conversation_message',
      v_msg_id,
      p_contact_id,
      jsonb_build_object('origin', norm_origin, 'label', norm_label, 'subjects', jsonb_build_array(p_contact_id)),
      importing => true
    );
    alert_recipient := coalesce(contact_row.assignee, viewer);
  else
    alert_recipient := viewer;
  end if;

  -- Stop any active or paused sequences for this thread or contact (S94).
  update weft.conversation_sequence_enrollments e
    set state = 'stopped_reply',
        next_due_at = null,
        revision = gen_random_uuid(),
        updated_at = clock_timestamp()
    where e.company_id = tenant
      and e.state in ('active','paused')
      and (
        e.thread_id = v_thread_id
        or (p_contact_id is not null and weft.conversation_contact(e.contact_id) = p_contact_id)
      );

  -- Text-free service alert: stores only recipient, thread link and unread count.
  insert into weft.conversation_alerts(company_id, recipient_id, thread_id, unread_count, read_at)
  values (tenant, alert_recipient, v_thread_id, 1, null)
  on conflict (company_id, recipient_id, thread_id)
  do update set
    unread_count = case when weft.conversation_alerts.read_at is null then weft.conversation_alerts.unread_count + 1 else 1 end,
    read_at = null,
    created_at = clock_timestamp();

  return jsonb_build_object(
    'threadId', v_thread_id,
    'messageId', v_msg_id,
    'deduplicated', false,
    'restricted', is_restricted,
    'crossSiteDuplicate', dup_notice
  );
end $$;

-- Match the S83 simulator registry. An inbound line alone is not an adapter.
create function weft.conversation_has_simulator(kind text,line text)
returns boolean language sql immutable set search_path='' as $$
  select (kind,line) in (('simulated','sales'),('simulated','support'),('email','default'))
$$;
revoke all on function weft.conversation_has_simulator(text,text) from public;

-- Execute due sequence steps + unanswered-message wait alerts (internal worker).
-- Serializes with concurrent inbound replies via identical lock order
-- (channel -> contact -> thread -> enrollment). Never sends when channel is
-- missing/inactive, author lost permission, or an uncertain step is pending.
-- Every team_effect (including merge, grants and inbound) takes the same
-- transaction lock. Acquire it before scanning any line in the batch.
create function weft.conversation_sequences_prepare(p_now timestamptz, p_viewer uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  run_at timestamptz;
  cand record;
  enr weft.conversation_sequence_enrollments%rowtype;
  ch weft.conversation_channels%rowtype;
  resolved_contact uuid;
  v_thread_id uuid;
  v_msg_id uuid;
  step_obj jsonb;
  next_step_obj jsonb;
  c_key text;
  origin_name text;
  next_due timestamptz;
  sent_count integer := 0;
  stopped_reply_count integer := 0;
  channel_missing_count integer := 0;
  stopped_access_count integer := 0;
  uncertain_blocked_count integer := 0;
  alerted_count integer := 0;
  wait_rule weft.conversation_wait_rules%rowtype;
  wait_minutes integer := 10;
  wait_enabled boolean := true;
  w_thread weft.conversation_threads%rowtype;
  alert_recipient uuid;
  contact_assignee uuid;
  deliveries jsonb := '[]';
begin
  perform weft.lock_team(tenant);
  run_at := coalesce(p_now,clock_timestamp());
  if not weft.conversations_enabled() then
    return jsonb_build_object(
      'sent', 0, 'stoppedReply', 0, 'channelMissing', 0,
      'stoppedAccess', 0, 'uncertainBlocked', 0, 'unansweredAlerted', 0
    );
  end if;

  for cand in
    select e.id, e.channel_kind, e.line_key, e.contact_id, e.thread_id
    from weft.conversation_sequence_enrollments e
    where e.company_id = tenant
      and e.state = 'active'
      and e.next_due_at is not null
      and e.next_due_at <= run_at
      and (p_viewer is null or e.author_id=p_viewer)
      and exists(select from weft.conversation_sequences s where s.company_id=tenant and s.id=e.sequence_id
        and s.active and s.trigger_kind='manual')
      and e.historical_activity_id is null
      and (not e.imported or exists(select from weft.import_sessions i
        where i.company_id=tenant and i.id=e.import_session_id and i.state='completed'))
      and (e.last_error is distinct from 'channel_missing' or exists(
        select from weft.conversation_channels c where c.company_id=tenant and c.kind=e.channel_kind
          and weft.conversation_has_simulator(c.kind,c.line_key) and c.line_key=e.line_key and c.active))
    order by e.next_due_at, e.id
    limit 50
  loop
    -- 1. Lock channel row (if it exists) in the same order as message_receive.
    select * into ch from weft.conversation_channels
      where company_id = tenant and kind = cand.channel_kind and line_key = cand.line_key
      for share;
    -- 2. Lock resolved contact row.
    resolved_contact := weft.conversation_contact(cand.contact_id);
    perform from weft.contacts where company_id = tenant and id = resolved_contact for share;
    -- 3. Lock thread row if already linked.
    if cand.thread_id is not null then
      perform from weft.conversation_threads
        where company_id = tenant and id = cand.thread_id for update;
    end if;
    -- 4. Re-read and lock the enrollment row; skip if a concurrent tx already updated it.
    select * into enr from weft.conversation_sequence_enrollments
      where company_id = tenant and id = cand.id
        and state = 'active' and next_due_at is not null and next_due_at <= run_at
      for update skip locked;
    if not found then
      continue;
    end if;

    -- Never retry an uncertain imported/previous step until reconciled.
    if enr.uncertain_step is not null then
      update weft.conversation_sequence_enrollments
        set state='paused', revision=gen_random_uuid(), last_error = 'uncertain_step', updated_at = run_at
        where company_id = tenant and id = enr.id;
      uncertain_blocked_count := uncertain_blocked_count + 1;
      continue;
    end if;

    -- Check for any inbound reply since enrollment or last sent step.
    if exists(
      select from weft.conversation_messages m
      join weft.conversation_threads t on t.company_id = tenant and t.id = m.thread_id
      where m.company_id = tenant
        and m.direction = 'inbound'
        and m.sent_at >= coalesce(enr.last_sent_at, enr.enrolled_at)
        and (
          (enr.thread_id is not null and m.thread_id = enr.thread_id)
          or (t.contact_id is not null and weft.conversation_contact(t.contact_id) = resolved_contact)
        )
    ) then
      update weft.conversation_sequence_enrollments
        set state = 'stopped_reply', next_due_at = null, revision = gen_random_uuid(), updated_at = run_at
        where company_id = tenant and id = enr.id;
      stopped_reply_count := stopped_reply_count + 1;
      continue;
    end if;

    -- Re-verify author live permissions (S71).
    if not weft.conversation_sequence_author_allowed(enr.author_id, resolved_contact)
      or not weft.conversation_matches_thread(enr.author_id,resolved_contact,enr.thread_id,enr.channel_kind,enr.line_key) then
      update weft.conversation_sequence_enrollments
        set state = 'stopped_access', next_due_at = null, last_error = 'access_denied',
            revision = gen_random_uuid(), updated_at = run_at
        where company_id = tenant and id = enr.id;
      stopped_access_count := stopped_access_count + 1;
      continue;
    end if;

    -- Refuse to send if the channel is missing or inactive.
    if ch.id is null or ch.active is not true or not weft.conversation_has_simulator(ch.kind,ch.line_key) then
      update weft.conversation_sequence_enrollments
        set last_error = 'channel_missing', updated_at = run_at
        where company_id = tenant and id = enr.id;
      channel_missing_count := channel_missing_count + 1;
      continue;
    end if;

    step_obj := enr.step_snapshot->(enr.current_step - 1);
    if step_obj is null then
      update weft.conversation_sequence_enrollments
        set state = 'completed', next_due_at = null, last_error = null,
            revision = gen_random_uuid(), updated_at = run_at
        where company_id = tenant and id = enr.id;
      continue;
    end if;

    -- Resolve or create open thread on this active channel.
    v_thread_id := enr.thread_id;
    if v_thread_id is null then
      select t.id into v_thread_id from weft.conversation_threads t
        where t.company_id = tenant and t.channel_id = ch.id and t.state = 'open'
          and weft.conversation_contact(t.contact_id) = resolved_contact
        order by t.last_message_at desc limit 1 for update;
    end if;
    if v_thread_id is null then
      insert into weft.conversation_threads(
        company_id, channel_id, contact_id, received_by, subject, state, awaiting_reply, last_message_at
      ) values (
        tenant, ch.id, resolved_contact, enr.author_id, enr.name_snapshot, 'open', false, run_at
      ) returning id into v_thread_id;
    else
      update weft.conversation_threads
        set awaiting_reply = false, last_message_at = greatest(last_message_at, run_at)
        where company_id = tenant and id = v_thread_id;
    end if;

    c_key := 'seq:' || enr.id::text || ':step:' || enr.current_step::text;
    origin_name := case when ch.kind = 'email' then 'email' else 'whatsapp' end;

    select m.id into v_msg_id from weft.conversation_messages m
      where m.company_id = tenant and m.thread_id = v_thread_id and m.client_key = c_key;
    if found then
      -- A client key without this step's own transaction is not proof of delivery.
      update weft.conversation_sequence_enrollments
        set state='paused', uncertain_step=current_step,last_error='uncertain_step',
            revision=gen_random_uuid(),updated_at=run_at
        where company_id=tenant and id=enr.id;
      uncertain_blocked_count:=uncertain_blocked_count+1;
      continue;
    else
      insert into weft.conversation_messages(
        company_id, channel_id, thread_id, direction, author_id, client_key, delivery_status,
        body, origin, label, restricted, imported, sent_at
      ) values (
        tenant, ch.id, v_thread_id, 'outbound', enr.author_id, c_key, 'queued',
        btrim(step_obj->>'body'), origin_name, 'uncertain', true, false, run_at
      ) returning id into v_msg_id;

      perform weft.bind_subjects(
        'conversation_message',
        v_msg_id,
        resolved_contact,
        jsonb_build_object('origin', origin_name, 'label', 'uncertain', 'subjects', jsonb_build_array(resolved_contact)),
        importing => true
      );
      deliveries := deliveries || jsonb_build_array(jsonb_build_object(
        'id',v_msg_id,'kind',ch.kind,'lineKey',ch.line_key,'threadId',v_thread_id,
        'recipient',resolved_contact,'clientKey',c_key,'body',btrim(step_obj->>'body')));
      sent_count := sent_count + 1;
    end if;

    next_step_obj := enr.step_snapshot->(enr.current_step);
    if next_step_obj is not null then
      next_due := weft.conversation_sequence_next_due(
        run_at,
        (next_step_obj->>'delayMinutes')::integer,
        nullif(btrim(coalesce(next_step_obj->>'sendHourUtc', '')), '')
      );
      update weft.conversation_sequence_enrollments
        set thread_id = v_thread_id,
            current_step = enr.current_step + 1,
            next_due_at = next_due,
            last_sent_at = run_at,
            last_error = null,
            revision = gen_random_uuid(),
            updated_at = run_at
        where company_id = tenant and id = enr.id;
    else
      update weft.conversation_sequence_enrollments
        set thread_id = v_thread_id,
            state = 'completed',
            next_due_at = null,
            last_sent_at = run_at,
            last_error = null,
            revision = gen_random_uuid(),
            updated_at = run_at
        where company_id = tenant and id = enr.id;
    end if;
  end loop;

  -- Unanswered wait-time sweep (F36): alert once per wait, strictly text-free.
  select * into wait_rule from weft.conversation_wait_rules where company_id = tenant;
  if found then
    wait_minutes := wait_rule.unanswered_minutes;
    wait_enabled := wait_rule.enabled;
  end if;

  if wait_enabled then
    for w_thread in
      select t.*
      from weft.conversation_threads t
      where t.company_id = tenant
        and t.state = 'open'
        and t.awaiting_reply = true
        and coalesce(t.waiting_since,t.last_message_at) <= run_at - pg_catalog.make_interval(mins => wait_minutes)
        and t.unanswered_alerted_at is null
        and weft.conversation_thread_visible(coalesce((select c.assignee from weft.contacts c
          where c.company_id=tenant and c.id=weft.conversation_contact(t.contact_id)),t.received_by),t)
      order by t.last_message_at, t.id
      limit 50
      for update skip locked
    loop
      if w_thread.contact_id is not null then
        select c.assignee into contact_assignee from weft.contacts c
          where c.company_id = tenant and c.id = weft.conversation_contact(w_thread.contact_id);
        alert_recipient := coalesce(contact_assignee, w_thread.received_by);
      else
        alert_recipient := w_thread.received_by;
      end if;

      if alert_recipient is not null and weft.conversation_thread_visible(alert_recipient, w_thread) then
        insert into weft.conversation_alerts(company_id, recipient_id, thread_id, unread_count, read_at)
        values (tenant, alert_recipient, w_thread.id, 1, null)
        on conflict (company_id, recipient_id, thread_id)
        do update set
          unread_count = case when weft.conversation_alerts.read_at is null then weft.conversation_alerts.unread_count else 1 end,
          read_at = null,
          created_at = run_at;
        alerted_count := alerted_count + 1;
        update weft.conversation_threads set unanswered_alerted_at = run_at
          where company_id = tenant and id = w_thread.id;
      end if;
    end loop;
  end if;

  return jsonb_build_object(
    'deliveries',deliveries,'sent', sent_count,
    'stoppedReply', stopped_reply_count,
    'channelMissing', channel_missing_count,
    'stoppedAccess', stopped_access_count,
    'uncertainBlocked', uncertain_blocked_count,
    'unansweredAlerted', alerted_count
  );
end $$;
revoke all on function weft.conversation_sequences_prepare(timestamptz,uuid) from public;

-- Simulation has no external side effects. Cursor changes and receipts commit
-- together. An interrupted or rejected adapter call rolls back the entire pass.
create function weft.conversation_require_receipt() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if not exists(select from weft.conversation_messages m where m.company_id=new.company_id
      and m.id=new.id and m.delivery_status='sent' and m.external_id is not null) then
    raise exception 'missing simulation receipt' using errcode='23514';
  end if;
  return null;
end $$;
revoke all on function weft.conversation_require_receipt() from public;
create constraint trigger conversation_require_receipt after insert on weft.conversation_messages
  deferrable initially deferred for each row
  when (new.delivery_status='queued' and new.client_key like 'seq:%')
  execute function weft.conversation_require_receipt();

create function weft.conversation_sequence_worker_receipt(p_message uuid,p_receipt text) returns void
language plpgsql security definer set search_path='' as $$
declare
  tenant uuid := weft.require_company();
  msg weft.conversation_messages;
begin
  update weft.conversation_messages m set delivery_status='sent',external_id=p_receipt
    where m.company_id=tenant and m.id=p_message and m.delivery_status='queued'
      and m.client_key like 'seq:%' and exists(
        select from weft.conversation_channels c where c.company_id=tenant and c.id=m.channel_id
          and p_receipt ~ ('^sim:'||c.kind||':'||c.line_key||':[0-9]+:'||m.client_key||'$'))
    returning * into msg;
  if not found then raise exception 'invalid simulation receipt' using errcode='22023'; end if;
  -- Use the message id as the immutable link to the thread and step key.
  insert into weft.audit_facts(company_id,id,outcome,actor_kind,actor_name,via,
    action_id,action_version,target_kind,target_id)
  values(tenant,msg.id,'succeeded','user',msg.author_id::text,
    case when session_user='weft_jobs' then 'cli' else 'web' end,
    'core.conversations.message.sent',1,'user',msg.author_id);
end $$;
revoke all on function weft.conversation_sequence_worker_receipt(uuid,text) from public;
grant execute on function weft.conversation_sequence_worker_receipt(uuid,text) to weft_jobs;

-- Keep the web entry point credential-bound and separate from the jobs grant.
create function weft.conversation_sequence_receipt(p_message uuid,p_receipt text) returns void
language plpgsql security definer set search_path='' as $$
declare
  viewer uuid := weft.require_web_credential();
begin
  if not weft.conversation_owner(viewer) or not exists(
    select from weft.conversation_messages m where m.company_id=weft.require_company()
      and m.id=p_message and m.author_id=viewer and m.delivery_status='queued'
  ) then raise exception 'denied' using errcode='42501'; end if;
  perform weft.conversation_sequence_worker_receipt(p_message,p_receipt);
end $$;
revoke all on function weft.conversation_sequence_receipt(uuid,text) from public;
grant execute on function weft.conversation_sequence_receipt(uuid,text) to weft_business;

create function weft.conversation_sequences_run_internal(p_now timestamptz default null)
returns jsonb language sql volatile security definer set search_path='' as $$
  select weft.conversation_sequences_prepare(p_now,null)
$$;
revoke all on function weft.conversation_sequences_run_internal(timestamptz) from public;
grant execute on function weft.conversation_sequences_run_internal(timestamptz) to weft_jobs;

-- Owner-only web trigger for running due simulated sequence steps immediately.
create function weft.conversation_sequences_run_now()
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  viewer uuid;
begin
  perform weft.lock_team(weft.require_company());
  viewer := weft.require_web_credential();
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if not weft.conversation_owner(viewer) then
    raise exception 'denied' using errcode = '42501';
  end if;
  -- Do not project other assignees' private delivery requests into a web session.
  return weft.conversation_sequences_prepare(null,viewer);
end $$;
revoke all on function weft.conversation_sequences_run_now() from public;
grant execute on function weft.conversation_sequences_run_now() to weft_business;

-- S60 controlled historical import for sequences and enrollments.
-- Emits zero outbound messages or alerts; resumes from next allowed step and
-- preserves uncertain steps so they are never retried without reconciliation.
create function weft.import_conversation_sequence(
  p_session uuid,
  p_token_hash bytea,
  p_batch_key text,
  p_source_table text,
  p_source_key text,
  p_row jsonb
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  digest bytea := sha256(convert_to(p_row::text, 'UTF8'));
  slug_val text := lower(btrim(coalesce(p_row->>'sequenceSlug', '')));
  name_val text := btrim(coalesce(p_row->>'sequenceName', ''));
  trigger_val text := coalesce(p_row->>'triggerKind', 'manual');
  kind_val text := p_row->>'channelKind';
  line_val text := lower(btrim(coalesce(p_row->>'lineKey', '')));
  steps_val jsonb := p_row->'steps';
  contact_val uuid := (p_row->>'contactId')::uuid;
  thread_val uuid := (p_row->>'threadId')::uuid;
  author_val uuid := (p_row->>'authorId')::uuid;
  state_val text := coalesce(p_row->>'state', 'paused');
  step_val integer := coalesce((p_row->>'currentStep')::integer, 1);
  next_due_val timestamptz := (p_row->>'nextDueAt')::timestamptz;
  last_sent_val timestamptz := (p_row->>'lastSentAt')::timestamptz;
  uncertain_val integer := (p_row->>'uncertainStep')::integer;
  enrolled_val timestamptz := coalesce((p_row->>'enrolledAt')::timestamptz, clock_timestamp());
  seq_id uuid;
  enr_id uuid;
  receipt uuid;
  owner_id uuid;
begin
  owner_id := weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session, p_token_hash, 'conversation_sequences', p_batch_key);
  if p_batch_key is null or sess.adapter_version <> 1
    or slug_val !~ '^[a-z][a-z0-9_-]{1,63}$'
    or length(name_val) not between 1 and 120
    or trigger_val not in ('manual','after_activity','before_appointment')
    or kind_val not in ('email','whatsapp_business','whatsapp_web','simulated')
    or line_val !~ '^[a-z][a-z0-9_-]{0,63}$'
    or jsonb_typeof(steps_val) is distinct from 'array'
    or jsonb_array_length(steps_val) not between 1 and 20
    or contact_val is null
    or state_val not in ('active','paused','completed','stopped_reply','stopped_channel','stopped_manual','stopped_access')
    or step_val not between 1 and jsonb_array_length(steps_val)
    or (uncertain_val is not null and uncertain_val not between 1 and jsonb_array_length(steps_val))
    or (author_val is not null and weft.import_person_in_company(tenant, author_val, null) is not true) then
    raise exception 'invalid historical sequence row' using errcode = '22023';
  end if;

  select * into prior from weft.import_records r
    where r.company_id = tenant
      and r.source = sess.source
      and r.source_table = p_source_table
      and r.source_key = p_source_key
    for update;
  if found then
    if prior.target_kind = 'conversation_sequence_enrollment' and prior.fingerprint = digest and prior.transform_version = 1 then
      return jsonb_build_object('outcome', 'skipped', 'targetId', prior.target_id, 'receiptId', prior.id);
    end if;
    return jsonb_build_object('outcome', 'conflict');
  end if;

  perform weft.conversation_validate_steps(steps_val);
  if weft.conversation_contact(contact_val) is null
    or not weft.conversation_matches_thread(owner_id,weft.conversation_contact(contact_val),thread_val,kind_val,line_val)
    or (uncertain_val is not null and uncertain_val<>step_val) then
    raise exception 'invalid historical target' using errcode='22023';
  end if;
  insert into weft.conversation_sequences(
    company_id, slug, name, trigger_kind, channel_kind, line_key, steps, active, historical, import_source,
    created_by, updated_by, created_at, updated_at
  ) values (
    tenant, slug_val, name_val, trigger_val, kind_val, line_val, steps_val, true, true, sess.source,
    coalesce(author_val, owner_id), coalesce(author_val, owner_id), enrolled_val, enrolled_val
  )
  on conflict (company_id, slug) do update set
    updated_at = weft.conversation_sequences.updated_at
  where weft.conversation_sequences.historical and weft.conversation_sequences.import_source=sess.source
    and weft.conversation_sequences.name=name_val
    and weft.conversation_sequences.trigger_kind=trigger_val and weft.conversation_sequences.channel_kind=kind_val
    and weft.conversation_sequences.line_key=line_val and weft.conversation_sequences.steps=steps_val
  returning id into seq_id;
  if not found then return jsonb_build_object('outcome','conflict'); end if;

  insert into weft.conversation_sequence_enrollments(
    company_id, sequence_id, contact_id, thread_id, author_id,
    channel_kind, line_key, state, current_step, next_due_at,
    last_sent_at, last_error, uncertain_step, imported, enrolled_at, updated_at,
    step_snapshot,name_snapshot,import_session_id,source_state,historical_activity_id
  ) values (
    tenant, seq_id, contact_val, thread_val, coalesce(author_val, owner_id),
    kind_val, line_val, case when state_val='active' then 'paused' else state_val end, step_val, next_due_val,
    last_sent_val, case when uncertain_val is not null then 'uncertain_step' else null end,
    uncertain_val, true, enrolled_val, enrolled_val,
    steps_val,name_val,sess.id,state_val,(p_row->>'activityId')::uuid
  ) returning id into enr_id;

  insert into weft.import_records(
    company_id, session_id, source, source_table, source_key,
    transform_version, fingerprint, target_kind, target_id, outcome,
    batch_key, original_author, original_created_at
  ) values (
    tenant, sess.id, sess.source, p_source_table, p_source_key,
    1, digest, 'conversation_sequence_enrollment', enr_id, 'applied',
    sess.batch_key, author_val, enrolled_val
  ) returning id into receipt;

  return jsonb_build_object(
    'outcome', 'applied',
    'targetId', enr_id,
    'sequenceId', seq_id,
    'receiptId', receipt
  );
end $$;
revoke all on function weft.import_conversation_sequence(uuid, bytea, text, text, text, jsonb) from public;
grant execute on function weft.import_conversation_sequence(uuid, bytea, text, text, text, jsonb) to weft_business;


create or replace function weft.conversation_channel_upsert(p_call uuid, p_kind text, p_line_key text, p_label text)
returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  channel_id uuid;
begin
  perform weft.team_effect(p_call,'core.conversations.channel.saved','user',viewer);
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if not weft.conversation_manager(viewer) then
    raise exception 'denied' using errcode = '42501';
  end if;
  insert into weft.conversation_channels(company_id, kind, line_key, label, active)
  values (tenant, p_kind, lower(btrim(p_line_key)), btrim(p_label), true)
  on conflict (company_id, kind, line_key)
  do update set label = excluded.label, updated_by = viewer
  returning id into channel_id;
  return channel_id;
end $$;

create or replace function weft.conversation_channels_list()
returns table(id uuid, kind text, line_key text, label text, active boolean)
language plpgsql stable security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  if not weft.conversations_enabled() then return; end if;
  if not exists(select from weft.person_bundles(viewer) b where b.resource = 'contact' and b.operation = 'read') then
    return;
  end if;
  return query
    select c.id, c.kind, c.line_key, c.label, c.active
    from weft.conversation_channels c
    where c.company_id = tenant and (c.active or weft.conversation_owner(viewer))
    order by c.kind, c.line_key;
end $$;

create or replace function weft.import_conversation(
  p_session uuid,
  p_token_hash bytea,
  p_batch_key text,
  p_source_table text,
  p_source_key text,
  p_row jsonb
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  sess weft.import_sessions%rowtype;
  prior weft.import_records%rowtype;
  digest bytea := sha256(convert_to(p_row::text, 'UTF8'));
  kind_val text := p_row->>'channelKind';
  line_val text := lower(btrim(coalesce(p_row->>'lineKey', '')));
  line_label text := coalesce(nullif(btrim(p_row->>'channelLabel'), ''), initcap(replace(line_val, '_', ' ')));
  ext_thread text := nullif(btrim(p_row->>'externalThreadId'), '');
  ext_msg text := nullif(btrim(p_row->>'externalId'), '');
  dir_val text := p_row->>'direction';
  status_val text := coalesce(p_row->>'deliveryStatus', case when dir_val = 'inbound' then 'received' else 'sent' end);
  state_val text := coalesce(p_row->>'threadState', 'archived');
  body_val text := p_row->>'body';
  contact_val uuid := (p_row->>'contactId')::uuid;
  author_val uuid := (p_row->>'authorId')::uuid;
  sent_val timestamptz := (p_row->>'sentAt')::timestamptz;
  origin_val text := coalesce(nullif(lower(btrim(p_row->>'origin')), ''), case when kind_val = 'email' then 'email' else 'whatsapp' end);
  label_val text := coalesce(nullif(lower(btrim(p_row->>'label')), ''), 'uncertain');
  is_restricted boolean;
  v_channel_id uuid;
  v_thread_id uuid;
  v_msg_id uuid;
  receipt uuid;
begin
  perform weft.require_web_credential();
  perform weft.lock_team(tenant);
  sess := weft.import_require_open_session(p_session, p_token_hash, 'conversations', p_batch_key);
  if p_batch_key is null or sess.adapter_version <> 1
    or kind_val not in ('email','whatsapp_business','whatsapp_web','simulated')
    or line_val !~ '^[a-z][a-z0-9_-]{0,63}$'
    or dir_val not in ('inbound','outbound')
    or status_val not in ('received','queued','sent','delivered','read','failed','uncertain')
    or state_val not in ('open','closed','archived')
    or body_val is null or length(body_val) not between 1 and 10000
    or sent_val is null or not isfinite(sent_val)
    or (author_val is not null and weft.import_person_in_company(tenant, author_val, null) is not true) then
    raise exception 'invalid historical conversation row' using errcode = '22023';
  end if;

  select * into prior from weft.import_records r
    where r.company_id = tenant
      and r.source = sess.source
      and r.source_table = p_source_table
      and r.source_key = p_source_key
    for update;
  if found then
    if prior.target_kind = 'conversation_message' and prior.fingerprint = digest and prior.transform_version = 1 then
      return jsonb_build_object('outcome', 'skipped', 'targetId', prior.target_id, 'receiptId', prior.id);
    end if;
    return jsonb_build_object('outcome', 'conflict');
  end if;

  is_restricted := label_val <> 'operational'
    or origin_val not in ('email','whatsapp','chat','note','activity','transcript','memory','record','plugin');

  insert into weft.conversation_channels(company_id, kind, line_key, label, active)
  values (tenant, kind_val, line_val, line_label, true)
  on conflict (company_id, kind, line_key)
  do update set label = weft.conversation_channels.label
  returning id into v_channel_id;

  if exists(select from weft.conversation_messages m where m.company_id=tenant
    and m.channel_id=v_channel_id and m.external_id=ext_msg) then
    return '{"outcome":"conflict"}';
  end if;
  if ext_thread is not null then
    select t.id into v_thread_id from weft.conversation_threads t
      where t.company_id = tenant and t.channel_id = v_channel_id and t.external_thread_id = ext_thread;
    if found and exists(select from weft.conversation_threads t where t.company_id=tenant and t.id=v_thread_id
        and t.contact_id is distinct from contact_val) then
      return '{"outcome":"conflict"}';
    end if;
  end if;

  if v_thread_id is null then
    insert into weft.conversation_threads(
      company_id, channel_id, contact_id, external_thread_id,
      peer_name, peer_address, peer_phone, subject, state,
      awaiting_reply, last_message_at, created_at,
      archived_at
    ) values (
      tenant, v_channel_id, contact_val, ext_thread,
      p_row->>'peerName', p_row->>'peerAddress', p_row->>'peerPhone', p_row->>'subject', state_val,
      false, sent_val, sent_val,
      case when state_val = 'archived' then sent_val else null end
    ) returning id into v_thread_id;
  else
    update weft.conversation_threads
      set last_message_at = greatest(last_message_at, sent_val)
      where company_id = tenant and id = v_thread_id;
  end if;

  insert into weft.conversation_messages(
    company_id, channel_id, thread_id, direction, author_id, external_id, delivery_status,
    body, origin, label, restricted, imported, sent_at, created_at
  ) values (
    tenant, v_channel_id, v_thread_id, dir_val, author_val, ext_msg, status_val,
    body_val, origin_val, label_val, is_restricted, true, sent_val, sent_val
  ) returning id into v_msg_id;

  if contact_val is not null then
    perform weft.bind_subjects(
      'conversation_message',
      v_msg_id,
      contact_val,
      jsonb_build_object('origin', origin_val, 'label', label_val, 'subjects', jsonb_build_array(contact_val)),
      true
    );
  end if;

  insert into weft.import_records(
    company_id, session_id, source, source_table, source_key,
    transform_version, fingerprint, target_kind, target_id, outcome,
    batch_key, original_author, original_created_at
  ) values (
    tenant, sess.id, sess.source, p_source_table, p_source_key,
    1, digest, 'conversation_message', v_msg_id, 'applied',
    sess.batch_key, author_val, sent_val
  ) returning id into receipt;

  return jsonb_build_object(
    'outcome', 'applied',
    'targetId', v_msg_id,
    'threadId', v_thread_id,
    'receiptId', receipt
  );
end $$;
