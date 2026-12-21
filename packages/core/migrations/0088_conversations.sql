-- SPDX-License-Identifier: AGPL-3.0-only
-- Conversations (S83): channel lines, threads, messages, reusable templates
-- and quick replies, text-free service alerts, cross-site duplicate notices,
-- and S60 historical archive import.

alter table weft.record_subjects drop constraint record_subjects_kind_check;
alter table weft.record_subjects add constraint record_subjects_kind_check
  check (kind in ('note','activity','record','plugin','asset','sales_revision','conversation_message'));

create or replace function weft.subjects_visible(viewer uuid,item_kind text,item uuid,writing boolean default false)
returns boolean language sql stable set search_path='' as $$
  with recursive subjects(id,restricted) as (
    select subject_id,restricted from weft.record_subjects
      where company_id=weft.require_company() and kind=item_kind and record_id=item and ended_at is null
    union
    select c.merged_into,s.restricted from subjects s join weft.contacts c on c.id=s.id
      where c.company_id=weft.require_company() and c.merged_into is not null
  ), required as (select case when item_kind='activity' then 'activities' else 'notes' end as field)
  select not exists(select from subjects s cross join required join weft.contacts c on true
    where c.company_id=weft.require_company() and c.id=s.id and (not s.restricted or item_kind not in ('note','activity','plugin','record','conversation_message') or c.merged_into is null)
      and (viewer is not null and (not s.restricted or viewer=c.assignee)
        and field=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
        and (not writing or weft.grant_covers(viewer,'contact','update',array[field],c.id,array[c.site_id],c.assignee))) is not true)
$$;

create function weft.conversation_contact(anchor uuid) returns uuid
language sql stable strict set search_path='' as $$
  with recursive chain(id,parent) as (
    select id,merged_into from weft.contacts where company_id=weft.require_company() and id=anchor
    union
    select c.id,c.merged_into from weft.contacts c join chain on c.id=chain.parent
      where c.company_id=weft.require_company()
  ) select id from chain where parent is null
$$;
revoke all on function weft.conversation_contact(uuid) from public;

create function weft.conversation_manager(viewer uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.user_roles u join weft.roles r
    on r.company_id=u.company_id and r.id=u.role_id
    where u.company_id=weft.require_company() and u.user_id=viewer and r.ready_key in ('owner','site_manager'))
$$;
revoke all on function weft.conversation_manager(uuid) from public;

create table weft.conversation_channels (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  kind text not null check (kind in ('email','whatsapp_business','whatsapp_web','simulated')),
  line_key text not null check (line_key ~ '^[a-z][a-z0-9_-]{0,63}$'),
  label text not null check (length(btrim(label)) between 1 and 80),
  updated_by uuid not null default weft.require_web_credential() references weft_auth.users(id),
  active boolean not null default true,
  created_at timestamptz not null default clock_timestamp(),
  primary key (company_id, id),
  unique (company_id, kind, line_key)
);

create table weft.conversation_threads (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  channel_id uuid not null,
  contact_id uuid,
  received_by uuid not null default weft.require_web_credential() references weft_auth.users(id),
  external_thread_id text,
  peer_name text,
  peer_address text,
  peer_phone text,
  subject text,
  state text not null default 'open' check (state in ('open','closed','archived')),
  awaiting_reply boolean not null default false,
  last_message_at timestamptz not null default clock_timestamp(),
  created_at timestamptz not null default clock_timestamp(),
  archived_at timestamptz,
  primary key (company_id, id),
  unique(company_id,id,channel_id),
  foreign key (company_id, channel_id) references weft.conversation_channels(company_id, id),
  foreign key (company_id, contact_id) references weft.contacts(company_id, id)
);
create index conversation_threads_filter_idx
  on weft.conversation_threads(company_id, state, last_message_at desc, id);
create index conversation_threads_contact_idx
  on weft.conversation_threads(company_id, contact_id) where contact_id is not null;
create unique index conversation_threads_ext_idx
  on weft.conversation_threads(company_id, channel_id, external_thread_id)
  where external_thread_id is not null;

create table weft.conversation_messages (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  thread_id uuid not null,
  channel_id uuid not null,
  direction text not null check (direction in ('inbound','outbound')),
  author_id uuid references weft_auth.users(id),
  external_id text,
  client_key text,
  delivery_status text not null check (delivery_status in ('received','queued','sent','delivered','read','failed','uncertain')),
  body text not null check (length(body) between 1 and 10000),
  attachment_file_id uuid,
  origin text not null check (origin ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  label text not null check (label ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  restricted boolean not null default true,
  imported boolean not null default false,
  sent_at timestamptz not null default clock_timestamp(),
  created_at timestamptz not null default clock_timestamp(),
  primary key (company_id, id),
  foreign key (company_id, thread_id, channel_id) references weft.conversation_threads(company_id, id, channel_id),
  foreign key (company_id, attachment_file_id) references weft.files(company_id, id)
);
create index conversation_messages_thread_idx
  on weft.conversation_messages(company_id, thread_id, sent_at, id);
create unique index conversation_messages_client_key_idx
  on weft.conversation_messages(company_id, thread_id, client_key)
  where client_key is not null;
create unique index conversation_messages_external_id_idx
  on weft.conversation_messages(company_id, channel_id, external_id)
  where external_id is not null;

create table weft.conversation_templates (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  kind text not null check (kind in ('template','quick_reply')),
  slug text not null check (slug ~ '^[a-z][a-z0-9_-]{1,63}$'),
  title text not null check (length(btrim(title)) between 1 and 120),
  body text not null check (length(body) between 1 and 4000),
  variables text[] not null default '{}',
  channels text[] not null check (cardinality(channels) >= 1),
  updated_by uuid not null default weft.require_web_credential() references weft_auth.users(id),
  created_by uuid not null references weft_auth.users(id),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (company_id, id),
  unique (company_id, kind, slug)
);

-- Service alerts intentionally store no message text, customer name or excerpt.
create table weft.conversation_alerts (
  company_id uuid not null references weft.companies(id),
  id uuid not null default gen_random_uuid(),
  recipient_id uuid not null references weft_auth.users(id),
  thread_id uuid not null,
  unread_count integer not null default 1 check (unread_count >= 1),
  read_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  primary key (company_id, id),
  unique (company_id, recipient_id, thread_id),
  foreign key (company_id, thread_id) references weft.conversation_threads(company_id, id)
);

alter table weft.conversation_channels enable row level security;
alter table weft.conversation_channels force row level security;
create policy conversation_channels_company on weft.conversation_channels
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());

alter table weft.conversation_threads enable row level security;
alter table weft.conversation_threads force row level security;
create policy conversation_threads_company on weft.conversation_threads
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());

alter table weft.conversation_messages enable row level security;
alter table weft.conversation_messages force row level security;
create policy conversation_messages_company on weft.conversation_messages
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());

alter table weft.conversation_templates enable row level security;
alter table weft.conversation_templates force row level security;
create policy conversation_templates_company on weft.conversation_templates
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());

alter table weft.conversation_alerts enable row level security;
alter table weft.conversation_alerts force row level security;
create policy conversation_alerts_company on weft.conversation_alerts
  using (company_id = weft.current_company_id()) with check (company_id = weft.current_company_id());

create function weft.conversations_enabled() returns boolean
language sql stable set search_path = '' as $$
  select exists(
    select from weft.plugins
    where company_id = weft.require_company()
      and plugin_id = 'com.weft.conversations'
      and manifest->>'publisher' = 'weft'
      and manifest->'providesCapabilities'->>'conversations.channel' = '1'
      and state = 'enabled'
  )
$$;
revoke all on function weft.conversations_enabled() from public;

create or replace function weft.tax_capability_refusal(p_manifest jsonb) returns text language plpgsql volatile security definer set search_path = ''
as $$
begin
  if exists (select from pg_catalog.jsonb_each_text(p_manifest->'requiresCapabilities') r
      where r.key like 'sales.%' and (weft.sales_provider(r.key) is null
        or r.value not in ('1','1.0','1.0.0','^1','^1.0','^1.0.0','>=1 <2','>=1.0.0 <2.0.0'))) then
    return 'capability_missing';
  end if;
  if exists (select from pg_catalog.jsonb_each_text(p_manifest->'requiresCapabilities') r
      where r.key='conversations.channel' and (not weft.conversations_enabled()
        or r.value not in ('1','1.0','1.0.0','^1','^1.0','^1.0.0','>=1 <2','>=1.0.0 <2.0.0'))) then
    return 'capability_missing';
  end if;
  return weft.tax_requirement_refusal(p_manifest);
end
$$;
create or replace function weft.conversation_suspend() returns trigger language plpgsql set search_path = ''
as $$
declare
  consumer weft.plugins%rowtype;
  person uuid;
  identity_fields text[];
  call_id uuid;
  attempt weft.action_attempts%rowtype;
begin
  begin
    person := weft.require_open_session();
  exception when insufficient_privilege then
    -- Quarantine initiated by the host has no person session.
    person := null;
  end;
  for consumer in select c.* from weft.plugins c where c.company_id=new.company_id and c.state='enabled'
      and (c.manifest->'requiresCapabilities') ? 'conversations.channel' order by c.plugin_id loop
    update weft.plugins set state='disabled' where id=consumer.id and state='enabled';
    if found then
      update weft.plugin_jobs set state='cancelled' where plugin=consumer.id and state='queued';
      identity_fields := weft.plugin_identity(consumer)||old.plugin_id;
      if person is not null then
        perform weft.plugin_fact(consumer.id,'suspended',person,identity_fields);
      else
        -- plugin_fact reserves its system path for retention. Quarantine
        -- uses the integrity actor with the same team effect and receipt.
        call_id := pg_catalog.gen_random_uuid();
        perform weft.open_action_attempt(call_id,'system','plugin_integrity','cli',
          'core.plugin.suspended',1,'plugin',consumer.id,'plugin_lifecycle',60);
        select a.* into strict attempt from weft.action_attempts a where a.id=call_id;
        perform weft.team_effect_begin(attempt);
        update weft.team_effects set previous=identity_fields where id=call_id;
        perform weft.write_action_fact(call_id,'succeeded','system','plugin_integrity','cli',
          'core.plugin.suspended',1,'plugin',consumer.id,pg_catalog.jsonb_build_object('previous',identity_fields));
        perform weft.close_attempt_row(call_id);
      end if;
    end if;
  end loop;
  return new;
end
$$;

revoke all on function weft.conversation_suspend() from public;
create trigger conversation_suspend after update of state on weft.plugins
  for each row when (old.state='enabled' and new.state<>'enabled' and old.plugin_id='com.weft.conversations')
  execute function weft.conversation_suspend();

-- The actor is the common audit target even for unlinked threads. The SQL
-- handlers check management and live notes grants inside the admitted call.
insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,
  grant_resource,grant_operation,grant_fields,changes_team)
select 'core.conversations.'||event,1,'user','{}','user','read','{name}',true
from unnest(array['message.sent','message.received','channel.saved','template.saved']) event;

-- Checks whether a viewer can currently see a conversation thread.
-- Linked threads follow live contact visibility (site + assignee + notes grant).
-- Unlinked threads require a contact read grant on the viewer.
create function weft.conversation_thread_visible(viewer uuid, thread_row weft.conversation_threads)
returns boolean language plpgsql stable set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  contact_row weft.contacts%rowtype;
begin
  if viewer is null then return false; end if;
  if thread_row.contact_id is null then
    return thread_row.received_by = viewer and weft.conversation_manager(viewer) and exists(
      select from weft.person_bundles(viewer) b
      where b.resource = 'contact' and b.operation = 'read' and 'name' = any(b.fields)
    );
  end if;
  select * into contact_row from weft.contacts c
    where c.company_id=tenant and c.id=weft.conversation_contact(thread_row.contact_id);
  return found and 'notes' = any(weft.visible_fields(
    viewer, 'contact', contact_row.id, array[contact_row.site_id], contact_row.assignee
  ));
end $$;
revoke all on function weft.conversation_thread_visible(uuid, weft.conversation_threads) from public;

create function weft.conversation_channel_upsert(p_call uuid, p_kind text, p_line_key text, p_label text)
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
  do update set label = excluded.label, active = true, updated_by = viewer
  returning id into channel_id;
  return channel_id;
end $$;
revoke all on function weft.conversation_channel_upsert(uuid, text, text, text) from public;
grant execute on function weft.conversation_channel_upsert(uuid, text, text, text) to weft_business;

create function weft.conversation_channels_list()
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
    where c.company_id = tenant and c.active = true
    order by c.kind, c.line_key;
end $$;
revoke all on function weft.conversation_channels_list() from public;
grant execute on function weft.conversation_channels_list() to weft_business;

-- Lists visible threads without ever exposing message body previews.
create function weft.conversation_threads_list(
  p_kind text default null,
  p_line_key text default null,
  p_state text default null,
  p_contact_id uuid default null,
  p_offset integer default 0
) returns table(
  id uuid,
  channel_kind text,
  line_key text,
  channel_label text,
  contact_id uuid,
  contact_name text,
  subject text,
  state text,
  awaiting_reply boolean,
  last_message_at timestamptz,
  last_direction text,
  last_delivery_status text,
  has_restricted boolean
) language plpgsql stable security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  if not weft.conversations_enabled() then return; end if;
  return query
    select
      t.id,
      ch.kind as channel_kind,
      ch.line_key,
      ch.label as channel_label,
      ct.id,
      case when t.contact_id is not null then
        case when 'name' = any(weft.visible_fields(viewer, 'contact', ct.id, array[ct.site_id], ct.assignee))
          then ct.name else null end
      else t.peer_name end as contact_name,
      case when not exists(select from weft.conversation_messages m
        where m.company_id=tenant and m.thread_id=t.id and m.restricted) then t.subject end,
      t.state,
      t.awaiting_reply,
      t.last_message_at,
      lm.direction as last_direction,
      lm.delivery_status as last_delivery_status,
      exists(
        select from weft.conversation_messages rm
        where rm.company_id = tenant and rm.thread_id = t.id and rm.restricted = true
      ) as has_restricted
    from weft.conversation_threads t
    join weft.conversation_channels ch on ch.company_id = tenant and ch.id = t.channel_id
    left join weft.contacts ct on ct.company_id = tenant and ct.id = weft.conversation_contact(t.contact_id)
    left join lateral (
      select m.direction, m.delivery_status
      from weft.conversation_messages m
      where m.company_id = tenant and m.thread_id = t.id
      order by m.sent_at desc, m.id desc
      limit 1
    ) lm on true
    where t.company_id = tenant
      and (p_kind is null or ch.kind = p_kind)
      and (p_line_key is null or ch.line_key = p_line_key)
      and (p_state is null or t.state = p_state)
      and (p_contact_id is null or ct.id = p_contact_id)
      and weft.conversation_thread_visible(viewer, t)
    order by t.awaiting_reply desc, t.last_message_at desc, t.id
    limit 51 offset greatest(0, p_offset);
end $$;
revoke all on function weft.conversation_threads_list(text, text, text, uuid, integer) from public;
grant execute on function weft.conversation_threads_list(text, text, text, uuid, integer) to weft_business;

-- Reads a single thread with live visibility checks on every message.
-- Restricted messages are returned only when weft.subjects_visible allows the viewer.
create function weft.conversation_thread_read(p_thread_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  t weft.conversation_threads%rowtype;
  ch weft.conversation_channels%rowtype;
  contact_name text;
  msgs jsonb;
  hidden_count integer;
  dup_notice jsonb := null;
begin
  if not weft.conversations_enabled() then return null; end if;
  select * into t from weft.conversation_threads
    where company_id = tenant and id = p_thread_id;
  if not found or weft.conversation_thread_visible(viewer, t) is not true then
    return null;
  end if;
  select * into ch from weft.conversation_channels
    where company_id = tenant and id = t.channel_id;
  t.contact_id := weft.conversation_contact(t.contact_id);
  if t.contact_id is not null then
    select case when 'name' = any(weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee))
      then c.name else null end into contact_name
    from weft.contacts c
    where c.company_id = tenant and c.id = t.contact_id;
  else
    contact_name := t.peer_name;
    -- Minimal cross-site duplicate check for unlinked inbound threads.
    select jsonb_build_object(
      'exists', true,
      'siteName', d.site_label,
      'assigneeName', d.assignee_display_name
    ) into dup_notice
    from weft.contact_duplicate_check(t.peer_name, t.peer_address, t.peer_phone) d
    where d.seen = false and not d.limited
    limit 1;
  end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', m.id,
      'direction', m.direction,
      'authorId', m.author_id,
      'externalId', m.external_id,
      'clientKey', m.client_key,
      'deliveryStatus', m.delivery_status,
      'body', m.body,
      'attachmentFileId', m.attachment_file_id,
      'origin', m.origin,
      'label', m.label,
      'restricted', m.restricted,
      'imported', m.imported,
      'sentAt', to_char(m.sent_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    ) order by m.sent_at asc, m.id asc
  ), '[]'::jsonb) into msgs
  from weft.conversation_messages m
  where m.company_id = tenant
    and m.thread_id = t.id
    and (t.contact_id is null or (
      exists(select from weft.record_subjects rs where rs.company_id=tenant and rs.kind='conversation_message'
        and rs.record_id=m.id and rs.ended_at is null)
      and weft.subjects_visible(viewer,'conversation_message',m.id,false)
    ));

  select count(*)::integer - jsonb_array_length(msgs) into hidden_count
  from weft.conversation_messages m
  where m.company_id=tenant and m.thread_id=t.id;

  -- Mark viewer's text-free alert read when opening the thread.
  update weft.conversation_alerts
    set read_at = clock_timestamp()
    where company_id = tenant and recipient_id = viewer and thread_id = t.id and read_at is null;

  return jsonb_build_object(
    'id', t.id,
    'channelKind', ch.kind,
    'lineKey', ch.line_key,
    'channelLabel', ch.label,
    'contactId', t.contact_id,
    'contactName', contact_name,
    'subject', case when hidden_count=0 then t.subject end,
    'state', t.state,
    'awaitingReply', t.awaiting_reply,
    'lastMessageAt', to_char(t.last_message_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'messages', msgs,
    'hiddenRestrictedCount', hidden_count,
    'crossSiteDuplicate', dup_notice
  );
end $$;
revoke all on function weft.conversation_thread_read(uuid) from public;
grant execute on function weft.conversation_thread_read(uuid) to weft_business;

-- Receives an inbound message on a channel line, classifies text locally,
-- checks cross-site duplicates when unlinked, and records a text-free alert.
create function weft.conversation_message_receive(p_call uuid, p_kind text,
  p_line_key text,
  p_external_id text,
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
  do update set active = true
  returning id into v_channel_id;

  -- The line upsert locks this channel until commit, including concurrent retries.
  if p_contact_id is not null then
    p_contact_id := weft.conversation_contact(p_contact_id);
    select * into contact_row from weft.contacts c
      where c.company_id=tenant and c.id=p_contact_id
        and 'notes'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))
        and weft.grant_covers(viewer,'contact','update',array['notes'],c.id,array[c.site_id],c.assignee);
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
      order by t.last_message_at desc limit 1;
  else
    select t.id into v_thread_id from weft.conversation_threads t
      where t.company_id=tenant and t.channel_id=v_channel_id and t.state='open'
        and t.contact_id is null and t.received_by=viewer
        and (lower(t.peer_address)=lower(nullif(p_peer_address,'')) or
          (p_peer_address is null and t.peer_phone=nullif(p_peer_phone,'')))
      order by t.last_message_at desc limit 1;
    -- Check minimal cross-site duplicate notice for unlinked inbound peers.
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
revoke all on function weft.conversation_message_receive(uuid, text, text, text, text, text, text, text, text, uuid, text, text, uuid) from public;
grant execute on function weft.conversation_message_receive(uuid, text, text, text, text, text, text, text, text, uuid, text, text, uuid) to weft_business;

-- Sends an outbound reply with strict client_key idempotency (never double-sends).
create function weft.conversation_message_send(p_call uuid, p_thread_id uuid,
  p_client_key text,
  p_body text,
  p_attachment_file_id uuid default null
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  t weft.conversation_threads%rowtype;
  ch weft.conversation_channels%rowtype;
  existing weft.conversation_messages%rowtype;
  msg_id uuid;
  origin_name text;
begin
  perform weft.team_effect(p_call,'core.conversations.message.sent','user',viewer);
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if p_client_key is null or p_client_key !~ '^[A-Za-z0-9_.:-]{8,128}$' then
    raise exception 'invalid client key' using errcode = '22023';
  end if;
  if p_body is null or length(btrim(p_body)) = 0 or length(p_body) > 10000 then
    raise exception 'invalid message body' using errcode = '22023';
  end if;
  select * into t from weft.conversation_threads
    where company_id = tenant and id = p_thread_id for update;
  if not found or weft.conversation_thread_visible(viewer, t) is not true then
    raise exception 'denied' using errcode = '42501';
  end if;
  if t.contact_id is null and not exists(
    select from weft.person_bundles(viewer) b
    where b.resource = 'contact' and b.operation = 'update' and 'notes' = any(b.fields)
  ) then
    raise exception 'denied' using errcode = '42501';
  end if;

  select * into existing from weft.conversation_messages m
    where m.company_id = tenant and m.thread_id = p_thread_id and m.client_key = p_client_key;
  if found then
    return jsonb_build_object(
      'messageId', existing.id,
      'deduplicated', true,
      'deliveryStatus', existing.delivery_status
    );
  end if;

  select * into ch from weft.conversation_channels
    where company_id = tenant and id = t.channel_id;
  origin_name := case when ch.kind = 'email' then 'email' else 'whatsapp' end;

  insert into weft.conversation_messages(
    company_id, channel_id, thread_id, direction, author_id, client_key, delivery_status,
    body, attachment_file_id, origin, label, restricted, imported
  ) values (
    tenant, t.channel_id, p_thread_id, 'outbound', viewer, p_client_key, 'sent',
    btrim(p_body), p_attachment_file_id, origin_name, 'uncertain', true, false
  ) returning id into msg_id;

  t.contact_id := weft.conversation_contact(t.contact_id);
  if t.contact_id is not null then
    perform weft.bind_subjects(
      'conversation_message',
      msg_id,
      t.contact_id,
      jsonb_build_object('origin', origin_name, 'label', 'uncertain', 'subjects', jsonb_build_array(t.contact_id)),
      false
    );
  end if;

  update weft.conversation_threads
    set awaiting_reply = false, last_message_at = clock_timestamp()
    where company_id = tenant and id = p_thread_id;

  update weft.conversation_alerts
    set read_at = clock_timestamp()
    where company_id = tenant and recipient_id = viewer and thread_id = p_thread_id and read_at is null;

  return jsonb_build_object(
    'messageId', msg_id,
    'deduplicated', false,
    'deliveryStatus', 'sent'
  );
end $$;
revoke all on function weft.conversation_message_send(uuid, uuid, text, text, uuid) from public;
grant execute on function weft.conversation_message_send(uuid, uuid, text, text, uuid) to weft_business;

-- Lists unread text-free service alerts for the viewer, re-checking live thread visibility.
create function weft.conversation_alerts_list()
returns table(id uuid, thread_id uuid, unread_count integer, created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  if not weft.conversations_enabled() then return; end if;
  return query
    select a.id, a.thread_id, a.unread_count, a.created_at
    from weft.conversation_alerts a
    join weft.conversation_threads t on t.company_id = tenant and t.id = a.thread_id
    where a.company_id = tenant
      and a.recipient_id = viewer
      and a.read_at is null
      and weft.conversation_thread_visible(viewer, t)
    order by a.created_at desc, a.id;
end $$;
revoke all on function weft.conversation_alerts_list() from public;
grant execute on function weft.conversation_alerts_list() to weft_business;

create function weft.conversation_templates_list(p_kind text default null, p_channel text default null)
returns table(id uuid, kind text, slug text, title text, body text, variables text[], channels text[])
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
    select tpl.id, tpl.kind, tpl.slug, tpl.title, tpl.body, tpl.variables, tpl.channels
    from weft.conversation_templates tpl
    where tpl.company_id = tenant
      and (p_kind is null or tpl.kind = p_kind)
      and (p_channel is null or p_channel = any(tpl.channels))
    order by tpl.kind, tpl.slug;
end $$;
revoke all on function weft.conversation_templates_list(text, text) from public;
grant execute on function weft.conversation_templates_list(text, text) to weft_business;

create function weft.conversation_template_save(p_call uuid, p_kind text,
  p_slug text,
  p_title text,
  p_body text,
  p_variables text[],
  p_channels text[]
) returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  tpl_id uuid;
begin
  perform weft.team_effect(p_call,'core.conversations.template.saved','user',viewer);
  if not weft.conversations_enabled() then
    raise exception 'conversations plugin disabled' using errcode = '42501';
  end if;
  if not weft.conversation_manager(viewer) then
    raise exception 'denied' using errcode = '42501';
  end if;
  insert into weft.conversation_templates(
    company_id, kind, slug, title, body, variables, channels, created_by
  ) values (
    tenant, p_kind, lower(btrim(p_slug)), btrim(p_title), btrim(p_body),
    coalesce(p_variables, '{}'), p_channels, viewer
  )
  on conflict (company_id, kind, slug)
  do update set
    updated_by = viewer,
    title = excluded.title,
    body = excluded.body,
    variables = excluded.variables,
    channels = excluded.channels,
    updated_at = clock_timestamp()
  returning id into tpl_id;
  return tpl_id;
end $$;
revoke all on function weft.conversation_template_save(uuid, text, text, text, text, text[], text[]) from public;
grant execute on function weft.conversation_template_save(uuid, text, text, text, text, text[], text[]) to weft_business;

-- S60 controlled historical import for conversations archive.
-- Emits zero service alerts or outbound effects; classifies uncertain/health text locally.
create function weft.import_conversation(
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
  do update set active = true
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
revoke all on function weft.import_conversation(uuid, bytea, text, text, text, jsonb) from public;
grant execute on function weft.import_conversation(uuid, bytea, text, text, text, jsonb) to weft_business;
