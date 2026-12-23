-- SPDX-License-Identifier: AGPL-3.0-only
-- Cover letter and supplier share (slice S103). Duration, open counts and the
-- closed field list are owner settings. A share token opens one generated file
-- through the existing private-asset path. Visit does not consume an open.
-- Every request that starts from the beginning of the file consumes one open.
-- Unknown field keys are refused. Health data stays out of this slice.

create table weft.quote_share_settings (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid(),
  seconds integer not null default 1800 check (seconds between 1 and 604800),
  max_opens integer not null default 3 check (max_opens between 1 and 10),
  fields jsonb not null,
  warning_ack boolean not null default false,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (company_id),
  unique (company_id, id)
);
alter table weft.quote_share_settings enable row level security;
alter table weft.quote_share_settings force row level security;
create policy tenant on weft.quote_share_settings
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create table weft.quote_letters (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid(),
  quote_id uuid not null,
  revision integer not null,
  body text not null,
  body_hash bytea not null check (octet_length(body_hash) = 32),
  approved_at timestamptz,
  approved_hash bytea check (approved_hash is null or octet_length(approved_hash) = 32),
  approved_revision integer,
  send_state text not null default 'draft'
    check (send_state in ('draft','approved','sending','sent','uncertain')),
  send_by uuid,
  -- One attempt: the message that leaves must match all of these.
  send_call uuid,
  send_thread uuid,
  send_recipient text,
  send_status text,
  send_revision integer,
  send_hash bytea check (send_hash is null or octet_length(send_hash) = 32),
  -- The quote changed while a send was open. The approval ends when it settles.
  quote_changed boolean not null default false,
  sent_at timestamptz,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (company_id, id),
  unique (company_id, quote_id),
  foreign key (company_id, quote_id) references weft.quotes (company_id, id),
  check (
    char_length(body) between 1 and 8000
    and regexp_replace(body, E'[\n\t]', '', 'g') !~ '[[:cntrl:]]'
  )
);
alter table weft.quote_letters enable row level security;
alter table weft.quote_letters force row level security;
create policy tenant on weft.quote_letters
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create table weft.quote_shares (
  company_id uuid not null references weft.companies (id),
  id uuid not null default gen_random_uuid(),
  quote_id uuid not null,
  asset_id uuid not null,
  issuer uuid not null,
  revision integer not null,
  seconds integer not null check (seconds between 1 and 604800),
  max_opens integer not null check (max_opens between 1 and 10),
  opens_used integer not null default 0 check (opens_used >= 0),
  fields jsonb not null,
  -- Fingerprint of the data printed in the file. The link opens only while it holds.
  source_hash bytea not null check (octet_length(source_hash) = 32),
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  primary key (company_id, id),
  unique (company_id, asset_id),
  foreign key (company_id, quote_id) references weft.quotes (company_id, id),
  foreign key (company_id, asset_id) references weft.private_assets (company_id, id)
);
create unique index quote_shares_live on weft.quote_shares (company_id, quote_id)
  where revoked_at is null;
alter table weft.quote_shares enable row level security;
alter table weft.quote_shares force row level security;
create policy tenant on weft.quote_shares
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create table weft.quote_share_downloads (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  share_id uuid not null,
  download_id uuid not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (company_id, share_id, download_id),
  unique (company_id, id),
  foreign key (company_id, share_id) references weft.quote_shares (company_id, id)
);
alter table weft.quote_share_downloads enable row level security;
alter table weft.quote_share_downloads force row level security;
create policy tenant on weft.quote_share_downloads
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create table weft.quote_share_texts (
  company_id uuid not null,
  id uuid not null default gen_random_uuid(),
  quote_id uuid not null,
  revision integer not null,
  text_hash bytea not null check (octet_length(text_hash) = 32),
  original text not null,
  choice text not null check (choice in ('include','correct','exclude')),
  corrected text,
  primary key (company_id, quote_id, revision, text_hash),
  unique (company_id, id),
  foreign key (company_id, quote_id) references weft.quotes (company_id, id),
  check (choice <> 'correct' or (corrected is not null and char_length(corrected) between 1 and 8000))
);
alter table weft.quote_share_texts enable row level security;
alter table weft.quote_share_texts force row level security;
create policy tenant on weft.quote_share_texts
  using (company_id = weft.current_company_id())
  with check (company_id = weft.current_company_id());

create function weft.quote_share_default_fields() returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'reference', true, 'product', true, 'description', true,
    'variant', true, 'quantity', true,
    'customer_name', false, 'delivery_address', false, 'delivery_phone', false)
$$;
revoke all on function weft.quote_share_default_fields() from public;

create function weft.quote_share_fields_ok(p_fields jsonb) returns boolean
language plpgsql immutable set search_path = '' as $$
declare k text; v jsonb;
  allowed text[] := array[
    'reference','product','description','variant','quantity',
    'customer_name','delivery_address','delivery_phone'];
  never text[] := array[
    'prices','discounts','margins','tax_code','customer_email','internal_notes','health'];
begin
  if p_fields is null or jsonb_typeof(p_fields) <> 'object' then return false; end if;
  for k, v in select key, value from jsonb_each(p_fields) loop
    if k = any(never) or not (k = any(allowed)) or jsonb_typeof(v) <> 'boolean' then
      return false;
    end if;
  end loop;
  return true;
end $$;
revoke all on function weft.quote_share_fields_ok(jsonb) from public;

create function weft.quote_share_settings_row() returns weft.quote_share_settings
language plpgsql stable security definer set search_path = '' as $$
declare tenant uuid := weft.require_company(); row weft.quote_share_settings;
begin
  select * into row from weft.quote_share_settings where company_id = tenant;
  if not found then
    row.company_id := tenant;
    row.seconds := 1800;
    row.max_opens := 3;
    row.fields := weft.quote_share_default_fields();
    row.warning_ack := false;
    row.updated_at := clock_timestamp();
  end if;
  return row;
end $$;
revoke all on function weft.quote_share_settings_row() from public;

create function weft.quote_share_settings_for() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  company uuid := weft.require_company();
  row weft.quote_share_settings := weft.quote_share_settings_row();
begin
  if not weft.grant_covers(person, 'catalog', 'update', '{regime}', company, null, null) then
    raise exception 'Sales settings grant required' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'seconds', row.seconds, 'maxOpens', row.max_opens, 'fields', row.fields,
    'warningAck', row.warning_ack);
end $$;
revoke all on function weft.quote_share_settings_for() from public;
grant execute on function weft.quote_share_settings_for() to weft_business;

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource, grant_operation,
   grant_fields, changes_team)
values
  ('core.catalog.share_settings_changed', 1, 'catalog', '{}', 365, 'catalog', 'update', '{regime}', true),
  ('core.quote.letter_saved', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true),
  ('core.quote.letter_approved', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true),
  ('core.quote.letter_sent', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true),
  ('core.quote.letter_send_closed', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true),
  ('core.quote.share_issued', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true),
  ('core.quote.share_revoked', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true),
  ('core.quote.share_text_decided', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true);

create function weft.quote_share_settings_change(
  p_call uuid, p_seconds integer, p_opens integer, p_fields jsonb, p_warning boolean
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  company uuid := weft.team_effect(
    p_call, 'core.catalog.share_settings_changed', 'catalog', weft.require_company());
  person uuid := weft.require_full_person();
  old weft.quote_share_settings;
  merged jsonb := weft.quote_share_default_fields() || coalesce(p_fields, '{}'::jsonb);
  off_on boolean;
  kept text[];
begin
  if not weft.grant_covers(person, 'catalog', 'update', '{regime}', company, null, null) then
    raise exception 'Sales settings grant required' using errcode = '42501';
  end if;
  if not weft.quote_sales_on() then
    raise exception 'Sales is off' using errcode = '55000';
  end if;
  if (p_seconds between 1 and 604800) is not true
     or (p_opens between 1 and 10) is not true
     or weft.quote_share_fields_ok(p_fields) is not true then
    raise exception 'share settings refused' using errcode = '22023';
  end if;
  off_on := coalesce((merged->>'customer_name')::boolean, false)
    or coalesce((merged->>'delivery_address')::boolean, false)
    or coalesce((merged->>'delivery_phone')::boolean, false);
  if off_on and p_warning is not true then
    raise exception 'share warning required' using errcode = '22023';
  end if;
  old := weft.quote_share_settings_row();
  insert into weft.quote_share_settings as s
    (company_id, seconds, max_opens, fields, warning_ack)
  values (company, p_seconds, p_opens, merged, off_on and p_warning)
  on conflict (company_id) do update
    set seconds = excluded.seconds, max_opens = excluded.max_opens,
        fields = excluded.fields, warning_ack = excluded.warning_ack,
        updated_at = clock_timestamp();
  kept := array[
    old.seconds::text, old.max_opens::text, old.fields::text, old.warning_ack::text,
    p_seconds::text, p_opens::text, merged::text, (off_on and p_warning)::text];
  update weft.team_effects e set previous = kept where e.id = p_call;
  return weft.quote_share_settings_for() || jsonb_build_object('previous', to_jsonb(kept));
end $$;
revoke all on function weft.quote_share_settings_change(uuid, integer, integer, jsonb, boolean) from public;
grant execute on function weft.quote_share_settings_change(uuid, integer, integer, jsonb, boolean) to weft_business;

create function weft.quote_letter_ready(p_person uuid, p_quote uuid) returns weft.quotes
language plpgsql stable security definer set search_path = '' as $$
declare q weft.quotes;
begin
  q := weft.quote_print_quote(p_person, p_quote);
  if q.status = 'cancelled' then
    raise exception 'the quote does not exist' using errcode = 'P0002';
  end if;
  if weft.rights_pending(q.contact_id) then
    raise exception 'the quote does not exist' using errcode = 'P0002';
  end if;
  if not exists (
    select from weft.contacts c
     where c.company_id = q.company_id and c.id = q.contact_id
       and c.merged_into is null and c.erased_at is null
  ) then
    raise exception 'the quote does not exist' using errcode = 'P0002';
  end if;
  if not exists (
    select from weft_auth.users u where u.id = p_person and u.deactivated_at is null
  ) then
    raise exception 'the quote does not exist' using errcode = 'P0002';
  end if;
  return q;
end $$;
revoke all on function weft.quote_letter_ready(uuid, uuid) from public;

create function weft.quote_letter_write(p_person uuid, p_quote uuid) returns weft.quotes
language plpgsql stable security definer set search_path = '' as $$
declare
  q weft.quotes := weft.quote_letter_ready(p_person, p_quote);
  site_id uuid;
  assignee uuid;
begin
  if not weft.quote_sales_on() then
    raise exception 'sales quotes are not enabled' using errcode = '55000';
  end if;
  if q.status not in ('draft','accepted') then
    raise exception 'the quote does not exist' using errcode = 'P0002';
  end if;
  select c.site_id, c.assignee into site_id, assignee
    from weft.contacts c
   where c.company_id = q.company_id and c.id = q.contact_id;
  if not weft.grant_covers(
    p_person, 'quote', 'update', '{lines}', q.id, array[site_id], assignee
  ) then
    raise exception 'the quote does not exist' using errcode = 'P0002';
  end if;
  return q;
end $$;
revoke all on function weft.quote_letter_write(uuid, uuid) from public;

-- A draft for the letter needs the same permission as saving it.
create function weft.quote_letter_prepare(p_quote uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  perform weft.quote_letter_write(weft.require_full_person(), p_quote);
end $$;
revoke all on function weft.quote_letter_prepare(uuid) from public;
grant execute on function weft.quote_letter_prepare(uuid) to weft_business;

create function weft.quote_letter_can_write(p_person uuid, p_quote uuid) returns boolean
language plpgsql stable security definer set search_path = '' as $$
begin
  perform weft.quote_letter_write(p_person, p_quote);
  return true;
exception when no_data_found or insufficient_privilege or object_not_in_prerequisite_state then
  return false;
end $$;
revoke all on function weft.quote_letter_can_write(uuid, uuid) from public;

-- The only threads a letter can leave from: mail that this person may answer now.
-- The recipient is the address the mail goes to, not the one on the contact.
create function weft.quote_letter_mail_targets(p_quote uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  q weft.quotes := weft.quote_letter_write(person, p_quote);
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object(
        'threadId', t.id, 'channel', b.address, 'recipient', t.peer_address)
      order by t.last_message_at desc, t.id)
      from weft.conversation_threads t
      join weft.mailboxes b on b.company_id = t.company_id and b.channel_id = t.channel_id
     where t.company_id = q.company_id and t.contact_id = q.contact_id
       and t.peer_address is not null and weft.mail_allowed(person, t)
  ), '[]'::jsonb);
end $$;
revoke all on function weft.quote_letter_mail_targets(uuid) from public;
grant execute on function weft.quote_letter_mail_targets(uuid) to weft_business;

create function weft.quote_letter_for(p_quote uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  q weft.quotes := weft.quote_letter_ready(person, p_quote);
  letter weft.quote_letters;
begin
  -- A process that stops in sending ends as uncertain, never as a second send.
  -- A younger row belongs to a send that may still be running: a read leaves it.
  update weft.quote_letters
     set send_state = 'uncertain', updated_at = clock_timestamp()
   where company_id = q.company_id and quote_id = q.id and send_state = 'sending'
     and updated_at < clock_timestamp() - interval '5 minutes';
  select * into letter from weft.quote_letters
   where company_id = q.company_id and quote_id = q.id;
  if not found then
    return jsonb_build_object('revision', q.revision, 'body', '', 'hash', '',
      'state', 'draft', 'approved', false, 'sent', false, 'canClose', false,
      'canWrite', weft.quote_letter_can_write(person, q.id), 'attempt', null);
  end if;
  return jsonb_build_object(
    'revision', q.revision, 'body', letter.body, 'hash', encode(letter.body_hash, 'hex'),
    'state', letter.send_state,
    'approved', letter.approved_at is not null
      and letter.approved_revision = q.revision
      and letter.approved_hash = letter.body_hash,
    'sent', letter.send_state in ('sent','uncertain'),
    'canClose', weft.record_web_owner(person),
    'canWrite', weft.quote_letter_can_write(person, q.id),
    'attempt', case when letter.send_state = 'uncertain' and weft.record_web_owner(person)
      then letter.send_call end,
    'letterRevision', letter.revision);
end $$;
revoke all on function weft.quote_letter_for(uuid) from public;
grant execute on function weft.quote_letter_for(uuid) to weft_business;

create function weft.quote_letter_save(p_call uuid, p_quote uuid, p_body text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  q weft.quotes;
  digest bytea;
  old_revision text := '';
  old_hash text := '';
  kept text[];
begin
  q := weft.quote_letter_write(person, p_quote);
  perform weft.team_effect(p_call, 'core.quote.letter_saved', 'quote', q.id);
  if p_body is null or char_length(p_body) not between 1 and 8000
     or regexp_replace(p_body, E'[\n\t]', '', 'g') ~ '[[:cntrl:]]' then
    raise exception 'letter refused' using errcode = '22023';
  end if;
  digest := sha256(convert_to(p_body, 'UTF8'));
  select l.revision::text, encode(l.body_hash, 'hex') into old_revision, old_hash
    from weft.quote_letters l
   where l.company_id = q.company_id and l.quote_id = q.id;
  insert into weft.quote_letters as l
    (company_id, quote_id, revision, body, body_hash, send_state)
  values (q.company_id, q.id, q.revision, p_body, digest, 'draft')
  on conflict (company_id, quote_id) do update
    set revision = excluded.revision, body = excluded.body, body_hash = excluded.body_hash,
        approved_at = case when l.send_state in ('sent','uncertain') then l.approved_at else null end,
        approved_hash = case when l.send_state in ('sent','uncertain') then l.approved_hash else null end,
        approved_revision = case when l.send_state in ('sent','uncertain') then l.approved_revision else null end,
        send_state = case when l.send_state in ('sent','uncertain','sending') then l.send_state else 'draft' end,
        quote_changed = false,
        updated_at = clock_timestamp()
    where l.send_state not in ('sent','uncertain','sending');
  if not found and exists (
    select from weft.quote_letters
     where company_id = q.company_id and quote_id = q.id
       and send_state in ('sent','uncertain','sending')
  ) then
    raise exception 'letter refused' using errcode = '22023';
  end if;
  kept := array[
    coalesce(old_revision, ''), coalesce(old_hash, ''),
    q.revision::text, encode(digest, 'hex')];
  update weft.team_effects e set previous = kept where e.id = p_call;
  return weft.quote_letter_for(p_quote) || jsonb_build_object('previous', to_jsonb(kept));
end $$;
revoke all on function weft.quote_letter_save(uuid, uuid, text) from public;
grant execute on function weft.quote_letter_save(uuid, uuid, text) to weft_business;

create function weft.quote_letter_approve(
  p_call uuid, p_quote uuid, p_revision integer, p_hash bytea
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  q weft.quotes;
  letter weft.quote_letters;
  kept text[];
begin
  q := weft.quote_letter_write(person, p_quote);
  perform weft.team_effect(p_call, 'core.quote.letter_approved', 'quote', q.id);
  select * into letter from weft.quote_letters
   where company_id = q.company_id and quote_id = q.id for update;
  if not found or letter.send_state in ('sent','uncertain','sending')
     or letter.revision <> q.revision or q.revision is distinct from p_revision
     or letter.body_hash is distinct from p_hash then
    raise exception 'letter refused' using errcode = '22023';
  end if;
  -- Recheck immediately before the approval is stored.
  q := weft.quote_letter_write(person, p_quote);
  update weft.quote_letters
     set approved_at = clock_timestamp(), approved_hash = body_hash,
         approved_revision = q.revision, send_state = 'approved', quote_changed = false,
         updated_at = clock_timestamp()
   where company_id = q.company_id and quote_id = q.id;
  kept := array[q.revision::text, encode(letter.body_hash, 'hex')];
  update weft.team_effects e set previous = kept where e.id = p_call;
  return weft.quote_letter_for(p_quote) || jsonb_build_object('previous', to_jsonb(kept));
end $$;
revoke all on function weft.quote_letter_approve(uuid, uuid, integer, bytea) from public;
grant execute on function weft.quote_letter_approve(uuid, uuid, integer, bytea) to weft_business;

create function weft.quote_letter_begin_send(
  p_call uuid, p_quote uuid, p_revision integer, p_hash bytea, p_thread uuid, p_recipient text
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  q weft.quotes;
  letter weft.quote_letters;
  kept text[];
begin
  q := weft.quote_letter_write(person, p_quote);
  perform weft.team_effect(p_call, 'core.quote.letter_sent', 'quote', q.id);
  select * into letter from weft.quote_letters
   where company_id = q.company_id and quote_id = q.id for update;
  if not found or letter.send_state <> 'approved'
     or letter.approved_revision is distinct from q.revision
     or q.revision is distinct from p_revision
     or letter.approved_hash is distinct from letter.body_hash
     or letter.body_hash is distinct from p_hash then
    raise exception 'letter refused' using errcode = '22023';
  end if;
  if not exists (
    select from jsonb_array_elements(weft.quote_letter_mail_targets(q.id)) m
     where (m->>'threadId')::uuid = p_thread and m->>'recipient' = p_recipient
  ) then
    raise exception 'letter send refused: recipient' using errcode = '22023';
  end if;
  update weft.quote_letters
     set send_state = 'sending', send_by = person, send_call = p_call,
         send_thread = p_thread, send_recipient = p_recipient, send_status = q.status,
         send_revision = q.revision, send_hash = p_hash, updated_at = clock_timestamp()
   where company_id = q.company_id and quote_id = q.id and send_state = 'approved';
  if not found then
    raise exception 'letter refused' using errcode = '22023';
  end if;
  kept := array[q.revision::text, encode(letter.body_hash, 'hex')];
  update weft.team_effects e set previous = kept where e.id = p_call;
  return jsonb_build_object(
    'previous', to_jsonb(kept), 'body', letter.body, 'call', p_call);
end $$;
revoke all on function weft.quote_letter_begin_send(uuid, uuid, integer, bytea, uuid, text) from public;
grant execute on function weft.quote_letter_begin_send(uuid, uuid, integer, bytea, uuid, text) to weft_business;

-- A letter reply is recorded only for the attempt that is still open, to the
-- recipient shown, on an unchanged quote. The check shares the transaction of the
-- insert, which commits before any transport is called. Its key names the attempt.
create function weft.quote_letter_attempt() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  letter weft.quote_letters;
  q weft.quotes;
  t weft.conversation_threads;
begin
  select * into letter from weft.quote_letters l
   where l.company_id = new.company_id
     and 'quote-letter:' || l.send_call::text = new.client_key
   for update;
  if not found or letter.send_state <> 'sending' or letter.send_by is distinct from person then
    raise exception 'letter send refused: attempt' using errcode = '22023';
  end if;
  select * into q from weft.quotes
   where company_id = letter.company_id and id = letter.quote_id for share;
  if q.status is distinct from letter.send_status
     or q.revision is distinct from letter.send_revision
     or letter.quote_changed
     or letter.approved_hash is distinct from letter.send_hash
     or letter.body_hash is distinct from letter.send_hash
     or sha256(convert_to(new.body, 'UTF8')) is distinct from letter.send_hash then
    raise exception 'letter send refused: quote' using errcode = '22023';
  end if;
  select * into t from weft.conversation_threads
   where company_id = new.company_id and id = new.thread_id;
  if new.thread_id is distinct from letter.send_thread
     or t.peer_address is distinct from letter.send_recipient then
    raise exception 'letter send refused: recipient' using errcode = '22023';
  end if;
  if t.contact_id is distinct from q.contact_id or weft.mail_allowed(person, t) is not true then
    raise exception 'letter send refused: mail' using errcode = '22023';
  end if;
  perform weft.quote_letter_write(person, q.id);
  return new;
end $$;
revoke all on function weft.quote_letter_attempt() from public;
-- Before mail_prepare by name, so the stored body and state are still as sent.
create trigger letter_attempt before insert on weft.conversation_messages
  for each row when (new.direction = 'outbound' and new.client_key like 'quote-letter:%')
  execute function weft.quote_letter_attempt();

-- Nothing left: the letter is approved again, or a draft when the approval no
-- longer covers the quote.
create function weft.quote_letter_release(p_company uuid, p_quote uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  letter weft.quote_letters;
  q weft.quotes;
  holds boolean;
begin
  select * into letter from weft.quote_letters
   where company_id = p_company and quote_id = p_quote;
  select * into q from weft.quotes where company_id = p_company and id = p_quote;
  holds := not letter.quote_changed and q.status in ('draft','accepted')
    and letter.approved_revision is not distinct from q.revision
    and letter.approved_hash is not distinct from letter.body_hash;
  update weft.quote_letters
     set send_state = case when holds then 'approved' else 'draft' end,
         approved_at = case when holds then approved_at end,
         approved_hash = case when holds then approved_hash end,
         approved_revision = case when holds then approved_revision end,
         send_by = null, send_call = null, send_thread = null, send_recipient = null,
         send_status = null, send_revision = null, send_hash = null,
         quote_changed = false, updated_at = clock_timestamp()
   where company_id = p_company and quote_id = p_quote;
end $$;
revoke all on function weft.quote_letter_release(uuid, uuid) from public;

-- Only the attempt that is still open reports its outcome. An older one changes nothing.
create function weft.quote_letter_finish_send(p_quote uuid, p_call uuid, p_outcome text)
returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  company uuid := weft.require_company();
  letter weft.quote_letters;
begin
  if p_outcome not in ('sent','uncertain','approved') then
    raise exception 'letter refused' using errcode = '22023';
  end if;
  perform weft.lock_team(company);
  select * into letter from weft.quote_letters
   where company_id = company and quote_id = p_quote for update;
  if not found or letter.send_state <> 'sending' or letter.send_call is distinct from p_call
     or letter.send_by is distinct from person then
    raise exception 'letter refused' using errcode = '22023';
  end if;
  if p_outcome = 'approved' then
    perform weft.quote_letter_release(company, p_quote);
    return;
  end if;
  update weft.quote_letters
     set send_state = p_outcome,
         send_recipient = case when p_outcome = 'uncertain' then send_recipient end,
         sent_at = case when p_outcome = 'sent' then clock_timestamp() else sent_at end,
         updated_at = clock_timestamp()
   where company_id = company and quote_id = p_quote;
end $$;
revoke all on function weft.quote_letter_finish_send(uuid, uuid, text) from public;
grant execute on function weft.quote_letter_finish_send(uuid, uuid, text) to weft_business;

create function weft.quote_letter_close_send(
  p_call uuid, p_quote uuid, p_attempt uuid, p_outcome text
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  q weft.quotes := weft.quote_letter_write(person, p_quote);
  letter weft.quote_letters;
  kept text[];
begin
  perform weft.team_effect(p_call, 'core.quote.letter_send_closed', 'quote', q.id);
  if not weft.record_web_owner(person) then
    raise exception 'owner required' using errcode = '42501';
  end if;
  if p_outcome not in ('sent','approved') then
    raise exception 'letter refused' using errcode = '22023';
  end if;
  select * into letter from weft.quote_letters
   where company_id = q.company_id and quote_id = q.id for update;
  if not found or letter.send_state <> 'uncertain' or letter.send_call is distinct from p_attempt then
    raise exception 'letter refused' using errcode = '22023';
  end if;
  if p_outcome = 'approved' then
    perform weft.quote_letter_release(q.company_id, q.id);
  else
    update weft.quote_letters
       set send_state = 'sent', send_recipient = null, sent_at = clock_timestamp(),
           updated_at = clock_timestamp()
     where company_id = q.company_id and quote_id = q.id;
  end if;
  kept := array[letter.send_state, p_outcome];
  update weft.team_effects e set previous = kept where e.id = p_call;
  return weft.quote_letter_for(p_quote) || jsonb_build_object('previous', to_jsonb(kept));
end $$;
revoke all on function weft.quote_letter_close_send(uuid, uuid, uuid, text) from public;
grant execute on function weft.quote_letter_close_send(uuid, uuid, uuid, text) to weft_business;

create function weft.quote_share_text_hash(p_original text, p_revision integer) returns bytea
language sql immutable set search_path = '' as $$
  select sha256(convert_to(p_revision::text || E'\n' || p_original, 'UTF8'))
$$;
revoke all on function weft.quote_share_text_hash(text, integer) from public;

create function weft.quote_share_free_texts(p_quote uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  q weft.quotes := weft.quote_letter_ready(person, p_quote);
  texts jsonb := '[]'::jsonb;
  line record;
  saved weft.quote_share_texts;
begin
  select * into saved from weft.quote_share_texts
   where company_id = q.company_id and quote_id = q.id and revision = q.revision
     and text_hash = weft.quote_share_text_hash(q.title, q.revision);
  texts := texts || jsonb_build_array(jsonb_build_object(
    'original', q.title, 'hash', encode(weft.quote_share_text_hash(q.title, q.revision), 'hex'),
    'choice', saved.choice, 'corrected', saved.corrected));
  for line in
    select body from weft.quote_lines
     where company_id = q.company_id and quote_id = q.id order by position
  loop
    select * into saved from weft.quote_share_texts
     where company_id = q.company_id and quote_id = q.id and revision = q.revision
       and text_hash = weft.quote_share_text_hash(line.body, q.revision);
    texts := texts || jsonb_build_array(jsonb_build_object(
      'original', line.body,
      'hash', encode(weft.quote_share_text_hash(line.body, q.revision), 'hex'),
      'choice', saved.choice, 'corrected', saved.corrected));
  end loop;
  return jsonb_build_object('revision', q.revision, 'texts', texts);
end $$;
revoke all on function weft.quote_share_free_texts(uuid) from public;
grant execute on function weft.quote_share_free_texts(uuid) to weft_business;

create function weft.quote_share_decide_text(
  p_call uuid, p_quote uuid, p_hash bytea, p_choice text, p_corrected text
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  q weft.quotes := weft.quote_letter_write(person, p_quote);
  original text;
  kept text[];
begin
  perform weft.team_effect(p_call, 'core.quote.share_text_decided', 'quote', q.id);
  if p_choice not in ('include','correct','exclude') then
    raise exception 'share text refused' using errcode = '22023';
  end if;
  if p_choice = 'correct' and (p_corrected is null or char_length(p_corrected) not between 1 and 8000) then
    raise exception 'share text refused' using errcode = '22023';
  end if;
  select q.title into original where weft.quote_share_text_hash(q.title, q.revision) = p_hash;
  if original is null then
    select l.body into original from weft.quote_lines l
     where l.company_id = q.company_id and l.quote_id = q.id
       and weft.quote_share_text_hash(l.body, q.revision) = p_hash
     limit 1;
  end if;
  if original is null then
    raise exception 'share text refused' using errcode = '22023';
  end if;
  insert into weft.quote_share_texts as t
    (company_id, quote_id, revision, text_hash, original, choice, corrected)
  values (q.company_id, q.id, q.revision, p_hash, original, p_choice,
          case when p_choice = 'correct' then p_corrected else null end)
  on conflict (company_id, quote_id, revision, text_hash) do update
    set choice = excluded.choice, corrected = excluded.corrected;
  -- The log keeps no copy of the corrected text: erasing the decision removes it.
  kept := array[encode(p_hash, 'hex'), p_choice,
    encode(sha256(convert_to(coalesce(p_corrected, ''), 'UTF8')), 'hex')];
  update weft.team_effects e set previous = kept where e.id = p_call;
  return weft.quote_share_free_texts(p_quote) || jsonb_build_object('previous', to_jsonb(kept));
end $$;
revoke all on function weft.quote_share_decide_text(uuid, uuid, bytea, text, text) from public;
grant execute on function weft.quote_share_decide_text(uuid, uuid, bytea, text, text) to weft_business;

create function weft.quote_share_applied_text(p_quote uuid, p_revision integer, p_original text)
returns text
language plpgsql stable security definer set search_path = '' as $$
declare d weft.quote_share_texts;
begin
  select * into d from weft.quote_share_texts
   where company_id = weft.require_company() and quote_id = p_quote
     and revision = p_revision
     and text_hash = weft.quote_share_text_hash(p_original, p_revision);
  if not found then return null; end if;
  if d.choice = 'exclude' then return null; end if;
  if d.choice = 'correct' then return d.corrected; end if;
  return d.original;
end $$;
revoke all on function weft.quote_share_applied_text(uuid, integer, text) from public;

-- Everything printed in the supplier file, for one field list. Issue and open
-- compare its fingerprint, so no change of this data can go unnoticed.
create function weft.quote_share_document(q weft.quotes, fields jsonb) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  contact weft.contacts;
  lines jsonb := '[]'::jsonb;
  line record;
  title text;
  phone text;
begin
  select * into contact from weft.contacts
   where company_id = q.company_id and id = q.contact_id;
  title := weft.quote_share_applied_text(q.id, q.revision, q.title);
  select c.value into phone from weft.contact_channels c
   where c.company_id = q.company_id and c.contact_id = q.contact_id and c.kind = 'phone'
   order by c.created_at, c.id limit 1;
  for line in
    select l.position, l.body, l.quantity, l.price_id,
           p.name as product, v.name as variant
      from weft.quote_lines l
      left join weft.prices pr on pr.company_id = l.company_id and pr.id = l.price_id
      left join weft.product_variants v on v.company_id = pr.company_id and v.id = pr.variant_id
      left join weft.products p on p.company_id = v.company_id and p.id = v.product_id
     where l.company_id = q.company_id and l.quote_id = q.id
     order by l.position
  loop
    lines := lines || jsonb_build_array(jsonb_build_object(
      'position', line.position,
      'product', case when (fields->>'product')::boolean then coalesce(line.product, '') else null end,
      'description', case when (fields->>'description')::boolean
        then weft.quote_share_applied_text(q.id, q.revision, line.body) else null end,
      'variant', case when (fields->>'variant')::boolean then coalesce(line.variant, '') else null end,
      'quantity', case when (fields->>'quantity')::boolean then line.quantity else null end
    ));
  end loop;
  return jsonb_build_object(
    'company', (select name from weft.companies where id = q.company_id),
    'reference', case when (fields->>'reference')::boolean
      then jsonb_build_object('number', q.number, 'revision', q.revision, 'title', title)
      else null end,
    'customer_name', case when (fields->>'customer_name')::boolean then contact.name else null end,
    'delivery_address', case when (fields->>'delivery_address')::boolean then contact.address else null end,
    'delivery_phone', case when (fields->>'delivery_phone')::boolean then phone else null end,
    'fields', fields,
    'lines', lines,
    'revision', q.revision,
    'fileName', 'document.pdf'
  );
end $$;
revoke all on function weft.quote_share_document(weft.quotes, jsonb) from public;

create function weft.quote_share_fingerprint(q weft.quotes, fields jsonb) returns bytea
language sql stable security definer set search_path = '' as $$
  select sha256(convert_to(weft.quote_share_document(q, fields)::text, 'UTF8'))
$$;
revoke all on function weft.quote_share_fingerprint(weft.quotes, jsonb) from public;

create function weft.quote_share_source(p_quote uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  q weft.quotes := weft.quote_letter_write(person, p_quote);
  settings weft.quote_share_settings := weft.quote_share_settings_row();
  missing integer;
begin
  select count(*) into missing from (
    select q.title as original
    union all
    select body from weft.quote_lines where company_id = q.company_id and quote_id = q.id
  ) t
  where not exists (
    select from weft.quote_share_texts d
     where d.company_id = q.company_id and d.quote_id = q.id and d.revision = q.revision
       and d.text_hash = weft.quote_share_text_hash(t.original, q.revision)
  );
  if missing > 0 then
    raise exception 'share text refused' using errcode = '22023';
  end if;
  if weft.quote_share_fields_visible(person, q.contact_id, settings.fields) is not true then
    raise exception 'share field refused' using errcode = '22023';
  end if;
  return weft.quote_share_document(q, settings.fields) || jsonb_build_object(
    'source', encode(weft.quote_share_fingerprint(q, settings.fields), 'hex'));
end $$;
revoke all on function weft.quote_share_source(uuid) from public;
grant execute on function weft.quote_share_source(uuid) to weft_business;

create function weft.quote_share_fields_visible(
  p_person uuid, p_contact uuid, p_fields jsonb
) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare contact weft.contacts; seen text[];
begin
  select * into contact from weft.contacts
   where company_id = weft.require_company() and id = p_contact;
  if not found then return false; end if;
  seen := weft.visible_fields(p_person, 'contact', contact.id, array[contact.site_id], contact.assignee);
  if coalesce((p_fields->>'customer_name')::boolean, false) and not ('name' = any(seen)) then
    return false;
  end if;
  if coalesce((p_fields->>'delivery_address')::boolean, false) and not ('address' = any(seen)) then
    return false;
  end if;
  if coalesce((p_fields->>'delivery_phone')::boolean, false) and not ('phone' = any(seen)) then
    return false;
  end if;
  return true;
end $$;
revoke all on function weft.quote_share_fields_visible(uuid, uuid, jsonb) from public;

create function weft.quote_share_live(p_share weft.quote_shares) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare
  q weft.quotes;
  site_id uuid;
  assignee uuid;
begin
  if not weft.quote_sales_on() then return false; end if;
  if p_share.revoked_at is not null then return false; end if;
  if p_share.expires_at is null or p_share.expires_at <= clock_timestamp() then return false; end if;
  if not exists (
    select from weft.private_assets a
     where a.company_id = p_share.company_id and a.id = p_share.asset_id
       and a.revoked_at is null and a.link_hash is not null
       and a.expires_at > clock_timestamp()
  ) then return false; end if;
  if not exists (
    select from weft_auth.users u where u.id = p_share.issuer and u.deactivated_at is null
  ) then return false; end if;
  begin
    q := weft.quote_print_quote(p_share.issuer, p_share.quote_id);
  exception when no_data_found then
    return false;
  end;
  if q.status not in ('draft','accepted') then return false; end if;
  if p_share.revision is distinct from q.revision then return false; end if;
  select c.site_id, c.assignee into site_id, assignee
    from weft.contacts c
   where c.company_id = q.company_id and c.id = q.contact_id;
  if not weft.grant_covers(
    p_share.issuer, 'quote', 'update', '{lines}', q.id, array[site_id], assignee
  ) then return false; end if;
  if weft.quote_share_fields_visible(p_share.issuer, q.contact_id, p_share.fields) is not true then
    return false;
  end if;
  if weft.rights_pending(q.contact_id) then return false; end if;
  if not exists (
    select from weft.contacts c
     where c.company_id = q.company_id and c.id = q.contact_id
       and c.merged_into is null and c.erased_at is null
  ) then return false; end if;
  if p_share.source_hash is distinct from weft.quote_share_fingerprint(q, p_share.fields) then
    return false;
  end if;
  return true;
end $$;
revoke all on function weft.quote_share_live(weft.quote_shares) from public;

create function weft.quote_share_of_asset(p_asset uuid) returns weft.quote_shares
language sql stable security definer set search_path = '' as $$
  select s from weft.quote_shares s
   where s.company_id = weft.require_company() and s.asset_id = p_asset
$$;
revoke all on function weft.quote_share_of_asset(uuid) from public;

create function weft.quote_share_authorized(p_asset uuid, p_hash bytea) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare share weft.quote_shares;
begin
  share := weft.quote_share_of_asset(p_asset);
  if share.id is null then return false; end if;
  if not weft.quote_share_live(share) then return false; end if;
  return exists (
    select from weft.private_assets a
     where a.company_id = share.company_id and a.id = p_asset
       and a.link_hash = p_hash and a.revoked_at is null
       and a.expires_at > clock_timestamp()
  );
end $$;
revoke all on function weft.quote_share_authorized(uuid, bytea) from public;

create function weft.quote_share_preview(p_asset uuid, p_hash bytea) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare share weft.quote_shares;
begin
  if weft.quote_share_authorized(p_asset, p_hash) is not true then
    return null;
  end if;
  share := weft.quote_share_of_asset(p_asset);
  return jsonb_build_object(
    'company', (select name from weft.companies where id = share.company_id),
    'fileName', 'document.pdf',
    'expiresAt', share.expires_at);
end $$;
revoke all on function weft.quote_share_preview(uuid, bytea) from public;
grant execute on function weft.quote_share_preview(uuid, bytea) to weft_business;

-- Only the supplier share path can issue or replace a share file code.
create or replace function weft.asset_link(p_asset uuid, p_hash bytea, p_seconds integer) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
begin
  -- A signing proof writes nothing here: refuse it before anything else.
  perform weft.signing_gate();
  perform weft.lock_team(weft.require_company());
  if p_hash is null or (p_seconds between 1 and 604800) is not true
    or weft.internal_asset(p_asset) is not true then return false; end if;
  if exists (
    select from weft.quote_shares s
     where s.company_id = weft.require_company() and s.asset_id = p_asset
  ) then return false; end if;
  update weft.private_assets set history_viewer=case when history_plugin is not null then weft.require_web_credential() end,link_hash=p_hash,expires_at=clock_timestamp()+make_interval(secs=>p_seconds)
    where company_id=weft.require_company() and id=p_asset and revoked_at is null;
  if found then
    perform weft.asset_trace(p_asset,'linked');
    return true;
  end if;
  return false;
end $$;

create or replace function weft.asset_authorized(p_asset uuid, p_hash bytea) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
begin
  -- asset_download and asset_chunk ask here first.
  perform weft.signing_gate();
  if (weft.current_proof()).id is null then
    return weft.quote_share_authorized(p_asset, p_hash);
  end if;
  if exists (
    select from weft.quote_shares s
     where s.company_id = weft.require_company() and s.asset_id = p_asset
  ) then return false; end if;
  return exists (
    select from weft.private_assets a
     where a.company_id = weft.require_company() and a.id = p_asset
       and (a.history_plugin is null or a.history_viewer = weft.require_web_credential())
       and a.link_hash = p_hash and a.expires_at > clock_timestamp()
       and weft.internal_asset(a.id)
  );
end $$;

create or replace function weft.asset_download(p_asset uuid, p_hash bytea)
returns table(display_name text, media_type text, original bytea, fingerprint bytea)
language plpgsql volatile security definer set search_path = '' as $$
begin
  -- A supplier file leaves only through asset_chunk, which counts the open.
  if (weft.current_proof()).id is null then return; end if;
  if weft.asset_authorized(p_asset, p_hash) is not true then return; end if;
  return query select a.display_name, a.media_type, a.original, a.fingerprint from weft.private_assets a
    where a.company_id = weft.require_company() and a.id = p_asset and a.revoked_at is null
      and a.link_hash = p_hash and a.expires_at > clock_timestamp();
  if found then
    perform weft.trace_original(p_asset, true);
  end if;
end $$;

revoke all on function weft.asset_chunk(uuid, bytea, integer) from public;
drop function weft.asset_chunk(uuid, bytea, integer);

create function weft.asset_chunk(
  p_asset uuid, p_hash bytea, p_offset integer, p_download uuid default null
) returns table(display_name text, media_type text, byte_size integer, chunk bytea)
language plpgsql volatile security definer set search_path = '' as $$
declare share weft.quote_shares;
begin
  if weft.asset_authorized(p_asset, p_hash) is not true then return; end if;
  if (weft.current_proof()).id is null then
    share := weft.quote_share_of_asset(p_asset);
    if share.id is null then return; end if;
    perform weft.lock_team(weft.require_company());
    select * into share from weft.quote_shares
     where company_id = share.company_id and id = share.id
     for update;
    if not found or not weft.quote_share_live(share) then return; end if;
    if p_offset is null then
      if p_download is null then return; end if;
      if share.opens_used >= share.max_opens then return; end if;
      update weft.quote_shares set opens_used = opens_used + 1
       where company_id = share.company_id and id = share.id
         and opens_used < max_opens and revoked_at is null;
      if not found then return; end if;
      insert into weft.quote_share_downloads(company_id, share_id, download_id)
        values (share.company_id, share.id, p_download)
        on conflict (company_id, share_id, download_id) do nothing;
    elsif p_offset <= 0 or p_offset % 65536 <> 0 or p_download is null or not exists (
      select from weft.quote_share_downloads d
       where d.company_id = share.company_id and d.share_id = share.id
         and d.download_id = p_download
    ) then
      return;
    end if;
  end if;
  return query select a.display_name, a.media_type, octet_length(a.original),
    substr(a.original, coalesce(p_offset, 0) + 1, 65536) from weft.private_assets a
    where a.company_id = weft.require_company() and a.id = p_asset and a.link_hash = p_hash
      and a.revoked_at is null and a.expires_at > clock_timestamp()
      and coalesce(p_offset, 0) between 0 and octet_length(a.original) - 1
      and (p_offset is not null or sha256(a.original) = a.fingerprint);
  if found and p_offset is null and (weft.current_proof()).id is not null then
    perform weft.trace_original(p_asset, true);
  end if;
end $$;
revoke all on function weft.asset_chunk(uuid, bytea, integer, uuid) from public;
grant execute on function weft.asset_chunk(uuid, bytea, integer, uuid) to weft_business;

create function weft.quote_share_issue(
  p_call uuid, p_quote uuid, p_bytes bytea, p_hash bytea, p_revision integer,
  p_fields jsonb, p_source bytea
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  q weft.quotes;
  settings weft.quote_share_settings;
  asset uuid := gen_random_uuid();
  share uuid := gen_random_uuid();
  previous weft.quote_shares;
  kept text[];
begin
  q := weft.quote_letter_write(person, p_quote);
  perform weft.team_effect(p_call, 'core.quote.share_issued', 'quote', q.id);
  if p_bytes is null or octet_length(p_bytes) not between 1 and 8388608
     or p_hash is null or octet_length(p_hash) <> 32 then
    raise exception 'share refused' using errcode = '22023';
  end if;
  perform weft.lock_team(q.company_id);
  -- Recheck under the lock, before the file is stored and the link is issued.
  q := weft.quote_letter_write(person, p_quote);
  if q.revision is distinct from p_revision then
    raise exception 'share changed' using errcode = '22023';
  end if;
  settings := weft.quote_share_settings_row();
  -- The file was built from these fields and this data.
  if settings.fields is distinct from p_fields
     or p_source is distinct from weft.quote_share_fingerprint(q, p_fields) then
    raise exception 'share changed' using errcode = '22023';
  end if;
  if weft.quote_share_fields_visible(person, q.contact_id, settings.fields) is not true then
    raise exception 'share field refused' using errcode = '22023';
  end if;
  select * into previous from weft.quote_shares
   where company_id = q.company_id and quote_id = q.id and revoked_at is null
   for update;
  if found then
    update weft.quote_shares set revoked_at = clock_timestamp()
     where company_id = previous.company_id and id = previous.id;
    update weft.private_assets set link_hash = null, expires_at = null
     where company_id = previous.company_id and id = previous.asset_id;
  end if;
  insert into weft.private_assets
    (company_id, id, purpose, media_type, display_name, original, fingerprint, bindings)
  values (q.company_id, asset, 'operational', 'application/pdf', 'document.pdf',
          p_bytes, sha256(p_bytes), '{}');
  perform weft.bind_subjects(
    'asset', asset, q.contact_id,
    jsonb_build_object('origin', 'record', 'label', 'operational',
      'subjects', jsonb_build_array(q.contact_id)),
    true);
  insert into weft.quote_shares
    (company_id, id, quote_id, asset_id, issuer, revision, seconds, max_opens, fields, source_hash)
  values (q.company_id, share, q.id, asset, person, q.revision,
          settings.seconds, settings.max_opens, p_fields, p_source);
  update weft.private_assets
     set link_hash = p_hash,
         expires_at = clock_timestamp() + make_interval(secs => settings.seconds)
   where company_id = q.company_id and id = asset and revoked_at is null;
  if not found then
    raise exception 'share refused' using errcode = '22023';
  end if;
  perform weft.asset_trace(asset, 'linked');
  update weft.quote_shares s set expires_at = a.expires_at
    from weft.private_assets a
   where s.company_id = q.company_id and s.id = share
     and a.company_id = q.company_id and a.id = asset;
  kept := array[asset::text, share::text, q.revision::text, settings.seconds::text];
  update weft.team_effects e set previous = kept where e.id = p_call;
  return jsonb_build_object(
    'previous', to_jsonb(kept), 'asset', asset, 'share', share, 'seconds', settings.seconds);
end $$;
revoke all on function weft.quote_share_issue(uuid, uuid, bytea, bytea, integer, jsonb, bytea) from public;
grant execute on function weft.quote_share_issue(uuid, uuid, bytea, bytea, integer, jsonb, bytea) to weft_business;

create function weft.quote_share_revoke(p_call uuid, p_quote uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  q weft.quotes := weft.quote_letter_write(person, p_quote);
  share weft.quote_shares;
  kept text[];
begin
  perform weft.team_effect(p_call, 'core.quote.share_revoked', 'quote', q.id);
  perform weft.lock_team(q.company_id);
  select * into share from weft.quote_shares
   where company_id = q.company_id and quote_id = q.id and revoked_at is null
   for update;
  if not found then
    kept := array[]::text[];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return jsonb_build_object('previous', to_jsonb(kept), 'revoked', false);
  end if;
  q := weft.quote_letter_write(person, p_quote);
  update weft.quote_shares set revoked_at = clock_timestamp()
   where company_id = share.company_id and id = share.id;
  update weft.private_assets set link_hash = null, expires_at = null
   where company_id = share.company_id and id = share.asset_id;
  kept := array[share.id::text, share.asset_id::text];
  update weft.team_effects e set previous = kept where e.id = p_call;
  return jsonb_build_object('previous', to_jsonb(kept), 'revoked', true);
end $$;
revoke all on function weft.quote_share_revoke(uuid, uuid) from public;
grant execute on function weft.quote_share_revoke(uuid, uuid) to weft_business;

create function weft.quote_share_for(p_quote uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  person uuid := weft.require_full_person();
  q weft.quotes := weft.quote_letter_ready(person, p_quote);
  share weft.quote_shares;
  settings weft.quote_share_settings := weft.quote_share_settings_row();
begin
  select * into share from weft.quote_shares
   where company_id = q.company_id and quote_id = q.id and revoked_at is null;
  return jsonb_build_object(
    'seconds', settings.seconds, 'maxOpens', settings.max_opens, 'fields', settings.fields,
    'live', share.id is not null and weft.quote_share_live(share),
    'asset', share.asset_id, 'expiresAt', share.expires_at,
    'opensUsed', coalesce(share.opens_used, 0),
    'fileName', 'document.pdf');
end $$;
revoke all on function weft.quote_share_for(uuid) from public;
grant execute on function weft.quote_share_for(uuid) to weft_business;

create function weft.quote_share_close_stale() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.status in ('superseded','cancelled') and old.status is distinct from new.status then
    update weft.quote_shares
       set revoked_at = clock_timestamp()
     where company_id = new.company_id and quote_id = new.id and revoked_at is null;
    update weft.private_assets a
       set link_hash = null, expires_at = null
      from weft.quote_shares s
     where s.company_id = new.company_id and s.quote_id = new.id
       and a.company_id = s.company_id and a.id = s.asset_id;
  end if;
  return new;
end $$;
revoke all on function weft.quote_share_close_stale() from public;
create trigger quote_share_close_stale
  after update of status on weft.quotes
  for each row execute function weft.quote_share_close_stale();

-- A changed line or title ends the approval and closes the link, by every route.
-- A send that is open keeps its state: the attempt decides, and then the approval ends.
create function weft.quote_outdated(p_company uuid, p_quote uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update weft.quote_letters
     set send_state = case when send_state = 'approved' then 'draft' else send_state end,
         approved_at = case when send_state = 'approved' then null else approved_at end,
         approved_hash = case when send_state = 'approved' then null else approved_hash end,
         approved_revision = case when send_state = 'approved' then null else approved_revision end,
         quote_changed = send_state in ('sending','uncertain'),
         updated_at = clock_timestamp()
   where company_id = p_company and quote_id = p_quote
     and send_state in ('approved','sending','uncertain');
  with closed as (
    update weft.quote_shares set revoked_at = clock_timestamp()
     where company_id = p_company and quote_id = p_quote and revoked_at is null
    returning asset_id
  )
  update weft.private_assets set link_hash = null, expires_at = null
   where company_id = p_company and id in (select asset_id from closed);
end $$;
revoke all on function weft.quote_outdated(uuid, uuid) from public;

create function weft.quote_lines_outdate() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op <> 'INSERT' then perform weft.quote_outdated(old.company_id, old.quote_id); end if;
  if tg_op <> 'DELETE' then perform weft.quote_outdated(new.company_id, new.quote_id); end if;
  return null;
end $$;
revoke all on function weft.quote_lines_outdate() from public;
create trigger quote_lines_outdate after insert or delete on weft.quote_lines
  for each row execute function weft.quote_lines_outdate();
create trigger quote_lines_outdate_change after update on weft.quote_lines
  for each row when (old.* is distinct from new.*) execute function weft.quote_lines_outdate();

create function weft.quote_title_outdate() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform weft.quote_outdated(new.company_id, new.id);
  return null;
end $$;
revoke all on function weft.quote_title_outdate() from public;
create trigger quote_title_outdate after update of title on weft.quotes
  for each row when (old.title is distinct from new.title)
  execute function weft.quote_title_outdate();

-- The evidence a contact holds for health data and for one AI provider. It only
-- finds it: weft.ai_health_card decides, as for any other health request.
create function weft.ai_health_subject(destination text, subject uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  found jsonb;
begin
  if not exists (
    select from weft.contacts c where c.company_id = tenant and c.id = subject
      and c.merged_into is null and weft.company_contact_allowed(viewer, c, true, false)
  ) then return null; end if;
  with held as (
    select p.id as installation, k.kind, jsonb_build_object(
        'state', s.id, 'version', s.version, 'proof', d.id, 'proofVersion', d.version) as evidence
      from weft.plugins p
      cross join lateral (select p.manifest#>'{data,consentEvidence}' as e) spec
      cross join lateral (values
        ('health', spec.e#>>'{ai,health}'),
        ('provider', spec.e#>>array['ai','providers',destination])) k(kind, purpose)
      join weft.plugin_company_records s on s.company_id = p.company_id and s.plugin = p.id
        and s.resource = spec.e->>'state' and s.value->>(spec.e#>>'{fields,purpose}') = k.purpose
      join weft.record_subjects l on l.company_id = s.company_id and l.record_id = s.id
        and l.kind = 'plugin' and l.subject_id = subject
      join weft.plugin_company_records d on d.company_id = s.company_id and d.plugin = s.plugin
        and d.resource = spec.e->>'proof' and d.record_key = s.value->>(spec.e#>>'{fields,proofRef}')
     where p.company_id = tenant and p.state = 'enabled'
       and weft.valid_evidence(subject, k.purpose, jsonb_build_object(
         'state', s.id, 'version', s.version, 'proof', d.id, 'proofVersion', d.version))
  )
  select jsonb_build_object('installation', h.installation, 'health', h.evidence,
      'provider', a.evidence)
    into found
    from held h join held a on a.installation = h.installation and a.kind = 'provider'
     and a.evidence->>'proof' <> h.evidence->>'proof'
   where h.kind = 'health'
   order by h.installation, h.evidence->>'state', a.evidence->>'state'
   limit 1;
  return found;
end $$;
revoke all on function weft.ai_health_subject(text, uuid) from public;
grant execute on function weft.ai_health_subject(text, uuid) to weft_business;

-- Rights export and erasure follow the live function bodies. A quote still holds
-- an erasure for review. The hold, which every erasure and replay passes through,
-- removes the letter, the text decisions, the links and the generated files.
do $rights$
declare
  projection text := pg_get_functiondef('weft.person_request(uuid,text)'::regprocedure);
  holder text := pg_get_functiondef('weft.hold_subject(uuid)'::regprocedure);
  marker text := $part$'quotes',array(select jsonb_build_object('number',q.number,'title',q.title,'status',q.status,'revision',q.revision,$part$;
  needle text := 'update weft.private_assets a set';
begin
  if strpos(projection, marker) = 0 or strpos(holder, needle) = 0 then
    raise exception 'missing person rights handler';
  end if;
  execute replace(projection, marker, marker || $part$
      'letter',(select jsonb_build_object('revision',l.revision,'body',l.body,'state',l.send_state)
        from weft.quote_letters l where l.quote_id=q.id),
      'shares',array(select jsonb_build_object('revision',s.revision,'expires',s.expires_at,
        'revoked',s.revoked_at is not null,'opens',s.opens_used)
        from weft.quote_shares s where s.quote_id=q.id),
      'texts',array(select jsonb_build_object('revision',t.revision,'original',t.original,
        'choice',t.choice,'corrected',t.corrected)
        from weft.quote_share_texts t where t.quote_id=q.id),$part$);
  execute replace(holder, needle, $part$delete from weft.quote_share_downloads where company_id=tenant and share_id in (
      select s.id from weft.quote_shares s join weft.quotes q on q.company_id=s.company_id and q.id=s.quote_id
       where s.company_id=tenant and q.contact_id=p_subject);
  with gone as (
    delete from weft.quote_shares where company_id=tenant and quote_id in (
      select id from weft.quotes where company_id=tenant and contact_id=p_subject)
    returning asset_id
  ), unbound as (
    delete from weft.record_subjects where company_id=tenant and kind='asset'
      and record_id in (select asset_id from gone)
  )
  delete from weft.private_assets where company_id=tenant and id in (select asset_id from gone);
  delete from weft.quote_share_texts where company_id=tenant and quote_id in (
      select id from weft.quotes where company_id=tenant and contact_id=p_subject);
  delete from weft.quote_letters where company_id=tenant and quote_id in (
      select id from weft.quotes where company_id=tenant and contact_id=p_subject);
  $part$ || needle);
end $rights$;
