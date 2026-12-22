-- SPDX-License-Identifier: AGPL-3.0-only
-- Stage S90: SMS service delivery, timed verification codes (distinct from login 2FA),
-- owner-approved fixed templates, channel oppositions, rate limits, daily spend cap,
-- and signed delivery status webhooks.

create table weft.sms_settings (
  company_id uuid primary key references weft.companies,
  id uuid not null default gen_random_uuid(),
  provider text not null check (provider in ('seven')),
  sender_id text check (sender_id is null or sender_id ~ '^[a-zA-Z0-9]{1,11}$' or sender_id ~ '^[0-9]{3,16}$'),
  sealed_api_key bytea not null,
  sealed_webhook_secret bytea not null,
  webhook_proof bytea not null check (octet_length(webhook_proof) = 32),
  key_id text not null check (char_length(key_id) between 1 and 64),
  allowed_countries text[] not null default '{}',
  daily_spend_cap_cents integer not null default 0 check (daily_spend_cap_cents between 0 and 1000000),
  estimated_cost_cents integer not null default 10 check (estimated_cost_cents between 1 and 1000),
  max_per_actor_hour integer not null default 20 check (max_per_actor_hour between 1 and 200),
  max_per_phone_hour integer not null default 3 check (max_per_phone_hour between 1 and 20),
  max_per_site_hour integer not null default 50 check (max_per_site_hour between 1 and 500),
  max_per_company_hour integer not null default 100 check (max_per_company_hour between 1 and 1000),
  phone_cooldown_seconds integer not null default 30 check (phone_cooldown_seconds between 0 and 3600),
  code_ttl_seconds integer not null default 600 check (code_ttl_seconds between 60 and 1800),
  max_code_attempts integer not null default 5 check (max_code_attempts between 1 and 10),
  updated_at timestamptz not null default now(),
  unique (company_id, id)
);

create table weft.sms_templates (
  company_id uuid not null references weft.companies,
  id uuid not null default gen_random_uuid(),
  template_key text not null check (template_key ~ '^[a-z][a-z0-9_.-]{1,63}$'),
  kind text not null check (kind in ('verification_code', 'service_notice')),
  body text not null check (
    char_length(body) between 8 and 320
    and body !~* 'https?://|www\.'
    and body !~ E'[\\r\\n]'
    and (
      (kind = 'verification_code' and strpos(body, '{{code}}') > 0)
      or (kind = 'service_notice' and strpos(body, '{{') = 0)
    )
  ),
  approved_by uuid not null,
  approved_at timestamptz not null default now(),
  active boolean not null default true,
  primary key (company_id, template_key),
  unique (company_id, id)
);

create table weft.sms_oppositions (
  company_id uuid not null references weft.companies,
  id uuid not null default gen_random_uuid(),
  phone_key bytea not null check (octet_length(phone_key) = 32),
  recorded_by uuid,
  recorded_at timestamptz not null default now(),
  primary key (company_id, phone_key),
  unique (company_id, id)
);

create table weft.sms_deliveries (
  company_id uuid not null references weft.companies,
  id uuid not null default gen_random_uuid(),
  effect_key text not null check (effect_key ~ '^[a-zA-Z0-9._:-]{8,64}$'),
  provider text not null check (provider in ('seven')),
  provider_message_id text,
  template_key text not null,
  kind text not null check (kind in ('verification_code', 'service_notice')),
  purpose text not null check (purpose in ('remote_signature', 'service_notice')),
  target_ref text not null check (char_length(target_ref) between 1 and 128),
  contact_id uuid,
  site_id uuid not null,
  actor_id uuid not null,
  phone_key bytea not null check (octet_length(phone_key) = 32),
  phone_country text not null check (phone_country ~ '^[A-Z]{2}$'),
  phone_last4 text check (phone_last4 is null or phone_last4 ~ '^[0-9]{4}$'),
  customer_requested boolean not null default false,
  delivery_status text not null default 'pending' check (
    delivery_status in ('pending', 'uncertain', 'queued', 'sent', 'delivered', 'failed')
  ),
  error_code text check (error_code is null or error_code ~ '^[a-z0-9_.-]{1,64}$'),
  reserved_cost_cents integer not null check (reserved_cost_cents >= 0),
  actual_cost_cents integer check (actual_cost_cents is null or actual_cost_cents >= 0),
  parts integer not null default 1 check (parts >= 1),
  created_at timestamptz not null default now(),
  last_event_at timestamptz,
  primary key (company_id, id),
  unique (company_id, effect_key),
  foreign key (company_id, site_id) references weft.sites(company_id, id),
  foreign key (company_id, contact_id) references weft.contacts(company_id, id)
);

create unique index sms_deliveries_provider_msg
  on weft.sms_deliveries (company_id, provider, provider_message_id)
  where provider_message_id is not null;
create index sms_deliveries_company_created
  on weft.sms_deliveries (company_id, created_at desc);
create index sms_deliveries_actor_created
  on weft.sms_deliveries (company_id, actor_id, created_at desc);
create index sms_deliveries_phone_created
  on weft.sms_deliveries (company_id, phone_key, created_at desc);
create index sms_deliveries_site_created
  on weft.sms_deliveries (company_id, site_id, created_at desc);

create table weft.sms_codes (
  company_id uuid not null references weft.companies,
  id uuid not null default gen_random_uuid(),
  delivery_id uuid not null,
  purpose text not null check (purpose in ('remote_signature')),
  target_ref text not null check (char_length(target_ref) between 1 and 128),
  phone_key bytea not null check (octet_length(phone_key) = 32),
  code_digest bytea not null check (octet_length(code_digest) = 32),
  status text not null default 'active' check (
    status in ('active', 'verified', 'expired', 'locked', 'superseded')
  ),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null check (max_attempts between 1 and 10),
  expires_at timestamptz not null,
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (company_id, id),
  foreign key (company_id, delivery_id) references weft.sms_deliveries(company_id, id)
);

create unique index sms_codes_one_active
  on weft.sms_codes (company_id, purpose, target_ref)
  where status = 'active';

create table weft.sms_webhook_nonces (
  company_id uuid not null references weft.companies,
  id uuid not null default gen_random_uuid(),
  nonce text not null check (nonce ~ '^[a-zA-Z0-9]{16,64}$'),
  received_at timestamptz not null default now(),
  primary key (company_id, nonce),
  unique (company_id, id)
);

do $$
declare tab text;
begin
  foreach tab in array array[
    'sms_settings',
    'sms_templates',
    'sms_oppositions',
    'sms_deliveries',
    'sms_codes',
    'sms_webhook_nonces'
  ] loop
    execute format('alter table weft.%I enable row level security', tab);
    execute format('alter table weft.%I force row level security', tab);
    execute format('create policy sms_company on weft.%I using(company_id=weft.current_company_id())', tab);
  end loop;
end $$;

create trigger rights_guard before insert or update on weft.sms_deliveries
  for each row execute function weft.guard_erased('contact_id');

create function weft.sms_enabled() returns boolean language sql stable set search_path='' as $$
  select exists(
    select from weft.plugins
    where company_id = weft.require_company()
      and plugin_id = 'com.weft.sms'
      and manifest->>'publisher' = 'weft'
      and state = 'enabled'
  )
$$;

create function weft.sms_is_owner(person uuid) returns boolean language sql stable set search_path='' as $$
  select exists(
    select from weft.user_roles ur
    join weft.roles r on r.id = ur.role_id
    where ur.company_id = weft.require_company()
      and ur.user_id = person
      and r.ready_key = 'owner'
  )
$$;

create function weft.sms_status_rank(s text) returns integer language sql immutable set search_path='' as $$
  select case s
    when 'pending' then 0
    when 'uncertain' then 1
    when 'queued' then 2
    when 'sent' then 3
    when 'delivered' then 4
    when 'failed' then 4
    else -1
  end
$$;

create function weft.sms_settings_save(
  p_provider text,
  p_sender_id text,
  p_sealed_api_key bytea,
  p_sealed_webhook_secret bytea,
  p_webhook_proof bytea,
  p_key_id text,
  p_allowed_countries text[],
  p_daily_spend_cap_cents integer,
  p_estimated_cost_cents integer,
  p_max_per_actor_hour integer,
  p_max_per_phone_hour integer,
  p_max_per_site_hour integer,
  p_max_per_company_hour integer,
  p_phone_cooldown_seconds integer,
  p_code_ttl_seconds integer,
  p_max_code_attempts integer
) returns boolean language plpgsql security definer set search_path='' as $$
declare
  t uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  if not weft.sms_enabled() or not weft.sms_is_owner(viewer) then
    return false;
  end if;
  insert into weft.sms_settings (
    company_id, provider, sender_id, sealed_api_key, sealed_webhook_secret, webhook_proof, key_id,
    allowed_countries, daily_spend_cap_cents, estimated_cost_cents,
    max_per_actor_hour, max_per_phone_hour, max_per_site_hour, max_per_company_hour,
    phone_cooldown_seconds, code_ttl_seconds, max_code_attempts, updated_at
  ) values (
    t, p_provider, p_sender_id, p_sealed_api_key, p_sealed_webhook_secret, p_webhook_proof, p_key_id,
    coalesce(p_allowed_countries, '{}'), p_daily_spend_cap_cents, p_estimated_cost_cents,
    p_max_per_actor_hour, p_max_per_phone_hour, p_max_per_site_hour, p_max_per_company_hour,
    p_phone_cooldown_seconds, p_code_ttl_seconds, p_max_code_attempts, now()
  )
  on conflict (company_id) do update set
    provider = excluded.provider,
    sender_id = excluded.sender_id,
    sealed_api_key = excluded.sealed_api_key,
    sealed_webhook_secret = excluded.sealed_webhook_secret,
    webhook_proof = excluded.webhook_proof,
    key_id = excluded.key_id,
    allowed_countries = excluded.allowed_countries,
    daily_spend_cap_cents = excluded.daily_spend_cap_cents,
    estimated_cost_cents = excluded.estimated_cost_cents,
    max_per_actor_hour = excluded.max_per_actor_hour,
    max_per_phone_hour = excluded.max_per_phone_hour,
    max_per_site_hour = excluded.max_per_site_hour,
    max_per_company_hour = excluded.max_per_company_hour,
    phone_cooldown_seconds = excluded.phone_cooldown_seconds,
    code_ttl_seconds = excluded.code_ttl_seconds,
    max_code_attempts = excluded.max_code_attempts,
    updated_at = now();
  return true;
end $$;

create function weft.sms_settings_disconnect() returns boolean language plpgsql security definer set search_path='' as $$
declare
  t uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  if not weft.sms_is_owner(viewer) then
    return false;
  end if;
  delete from weft.sms_settings where company_id = t;
  update weft.sms_codes set status = 'expired' where company_id = t and status = 'active';
  return true;
end $$;

create function weft.sms_template_save(
  p_key text,
  p_kind text,
  p_body text
) returns boolean language plpgsql security definer set search_path='' as $$
declare
  t uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  if not weft.sms_enabled() or not weft.sms_is_owner(viewer) then
    return false;
  end if;
  insert into weft.sms_templates (company_id, template_key, kind, body, approved_by, approved_at, active)
  values (t, p_key, p_kind, p_body, viewer, now(), true)
  on conflict (company_id, template_key) do update set
    kind = excluded.kind,
    body = excluded.body,
    approved_by = excluded.approved_by,
    approved_at = now(),
    active = true;
  return true;
end $$;

create function weft.sms_opposition_add(p_phone_key bytea) returns boolean language plpgsql security definer set search_path='' as $$
declare
  t uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
begin
  if not weft.sms_enabled() then
    return false;
  end if;
  if not exists (select from weft_auth.users u where u.id = viewer and u.deactivated_at is null) then
    return false;
  end if;
  insert into weft.sms_oppositions (company_id, phone_key, recorded_by, recorded_at)
  values (t, p_phone_key, viewer, now())
  on conflict (company_id, phone_key) do nothing;
  return true;
end $$;

create function weft.sms_send_start(
  p_effect_key text,
  p_template_key text,
  p_kind text,
  p_purpose text,
  p_target_ref text,
  p_site_id uuid,
  p_contact_id uuid,
  p_phone_key bytea,
  p_phone_country text,
  p_phone_last4 text,
  p_customer_requested boolean,
  p_code_digest bytea,
  p_now timestamptz default now()
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  t uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  cfg weft.sms_settings;
  tpl weft.sms_templates;
  existing weft.sms_deliveries;
  spent_today integer;
  day_start timestamptz := date_trunc('day', p_now at time zone 'UTC') at time zone 'UTC';
  window_start timestamptz := p_now - interval '1 hour';
  actor_count integer;
  phone_count integer;
  site_count integer;
  company_count integer;
  v_delivery_id uuid;
  v_code_id uuid;
begin
  if not weft.sms_enabled() then
    return jsonb_build_object('ok', false, 'error', 'plugin_disabled');
  end if;
  if not exists (select from weft_auth.users u where u.id = viewer and u.deactivated_at is null) then
    return jsonb_build_object('ok', false, 'error', 'actor_inactive');
  end if;
  if not (p_site_id = any(weft.person_sites(viewer))) then
    return jsonb_build_object('ok', false, 'error', 'site_denied');
  end if;
  if p_contact_id is not null then
    if not exists (
      select from weft.contacts c
      where c.company_id = t
        and c.id = p_contact_id
        and c.site_id = p_site_id
        and c.erased_at is null
        and c.merged_into is null
        and array['phone'] <@ weft.visible_fields(viewer, 'contact', c.id, array[c.site_id], c.assignee)
    ) then
      return jsonb_build_object('ok', false, 'error', 'contact_denied');
    end if;
  end if;

  -- Serialize all spend cap and rate limit checks per company.
  select * into cfg from weft.sms_settings where company_id = t for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'not_configured');
  end if;

  -- Deduplicate by effect_key before any spend or side effect.
  select * into existing from weft.sms_deliveries where company_id = t and effect_key = p_effect_key;
  if found then
    return jsonb_build_object(
      'ok', false,
      'error', 'duplicate_effect',
      'delivery_id', existing.id,
      'status', existing.delivery_status
    );
  end if;

  -- Country allowlist (owner-configured, fail-closed).
  if not (p_phone_country = any(cfg.allowed_countries)) then
    return jsonb_build_object('ok', false, 'error', 'country_not_allowed');
  end if;

  -- Owner-approved fixed service template only.
  select * into tpl from weft.sms_templates
  where company_id = t and template_key = p_template_key and active = true and kind = p_kind;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'template_not_approved');
  end if;

  -- Channel oppositions apply to all SMS except a verification code just requested by the customer.
  if exists (select from weft.sms_oppositions where company_id = t and phone_key = p_phone_key) then
    if not (p_kind = 'verification_code' and p_customer_requested = true) then
      return jsonb_build_object('ok', false, 'error', 'channel_opposed');
    end if;
  end if;

  -- Rate limits: per actor, per phone (plus cooldown), per site, per company.
  select count(*)::integer into actor_count
  from weft.sms_deliveries
  where company_id = t and actor_id = viewer and created_at > window_start;
  if actor_count >= cfg.max_per_actor_hour then
    return jsonb_build_object('ok', false, 'error', 'rate_limit_actor');
  end if;

  select count(*)::integer into phone_count
  from weft.sms_deliveries
  where company_id = t and phone_key = p_phone_key and created_at > window_start;
  if phone_count >= cfg.max_per_phone_hour then
    return jsonb_build_object('ok', false, 'error', 'rate_limit_phone');
  end if;

  if cfg.phone_cooldown_seconds > 0 and exists (
    select from weft.sms_deliveries
    where company_id = t
      and phone_key = p_phone_key
      and created_at > p_now - make_interval(secs => cfg.phone_cooldown_seconds)
  ) then
    return jsonb_build_object('ok', false, 'error', 'rate_limit_cooldown');
  end if;

  select count(*)::integer into site_count
  from weft.sms_deliveries
  where company_id = t and site_id = p_site_id and created_at > window_start;
  if site_count >= cfg.max_per_site_hour then
    return jsonb_build_object('ok', false, 'error', 'rate_limit_site');
  end if;

  select count(*)::integer into company_count
  from weft.sms_deliveries
  where company_id = t and created_at > window_start;
  if company_count >= cfg.max_per_company_hour then
    return jsonb_build_object('ok', false, 'error', 'rate_limit_company');
  end if;

  -- Daily spend cap: uncertain and pending deliveries keep their reserved cost counted.
  select coalesce(sum(coalesce(actual_cost_cents, reserved_cost_cents)), 0)::integer
  into spent_today
  from weft.sms_deliveries
  where company_id = t and created_at >= day_start;
  if cfg.daily_spend_cap_cents <= 0 or (spent_today + cfg.estimated_cost_cents) > cfg.daily_spend_cap_cents then
    return jsonb_build_object('ok', false, 'error', 'daily_spend_cap');
  end if;

  if p_kind = 'verification_code' then
    if p_code_digest is null or octet_length(p_code_digest) <> 32 or p_purpose <> 'remote_signature' then
      return jsonb_build_object('ok', false, 'error', 'invalid_code_request');
    end if;
    -- Supersede any previous active code for this purpose and target so only one code is valid.
    update weft.sms_codes
    set status = 'superseded'
    where company_id = t and purpose = p_purpose and target_ref = p_target_ref and status = 'active';
  end if;

  insert into weft.sms_deliveries (
    company_id, effect_key, provider, template_key, kind, purpose, target_ref,
    contact_id, site_id, actor_id, phone_key, phone_country, phone_last4,
    customer_requested, delivery_status, reserved_cost_cents, created_at
  ) values (
    t, p_effect_key, cfg.provider, p_template_key, p_kind, p_purpose, p_target_ref,
    p_contact_id, p_site_id, viewer, p_phone_key, p_phone_country, p_phone_last4,
    p_customer_requested, 'pending', cfg.estimated_cost_cents, p_now
  )
  returning id into v_delivery_id;

  if p_kind = 'verification_code' then
    insert into weft.sms_codes (
      company_id, delivery_id, purpose, target_ref, phone_key, code_digest,
      status, attempts, max_attempts, expires_at, created_at
    ) values (
      t, v_delivery_id, p_purpose, p_target_ref, p_phone_key, p_code_digest,
      'active', 0, cfg.max_code_attempts, p_now + make_interval(secs => cfg.code_ttl_seconds), p_now
    )
    returning id into v_code_id;
  end if;

  return jsonb_build_object(
    'ok', true,
    'delivery_id', v_delivery_id,
    'code_id', v_code_id,
    'provider', cfg.provider,
    'sender_id', cfg.sender_id,
    'template_body', tpl.body,
    'code_ttl_seconds', cfg.code_ttl_seconds,
    'key_id', cfg.key_id,
    'sealed_api_key', encode(cfg.sealed_api_key, 'hex')
  );
end $$;

create function weft.sms_send_finish(
  p_delivery_id uuid,
  p_outcome text,
  p_provider_message_id text,
  p_actual_cost_cents integer,
  p_parts integer,
  p_error_code text
) returns boolean language plpgsql security definer set search_path='' as $$
declare
  t uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  row weft.sms_deliveries;
  next_status text;
begin
  select * into row from weft.sms_deliveries
  where company_id = t and id = p_delivery_id and actor_id = viewer
  for update;
  if not found then
    return false;
  end if;
  if p_outcome = 'accepted' then
    next_status := case when row.delivery_status = 'pending' then 'queued' else row.delivery_status end;
    update weft.sms_deliveries
    set delivery_status = next_status,
        provider_message_id = coalesce(p_provider_message_id, provider_message_id),
        actual_cost_cents = coalesce(p_actual_cost_cents, actual_cost_cents),
        parts = coalesce(p_parts, parts)
    where company_id = t and id = p_delivery_id;
  elsif p_outcome = 'rejected' then
    next_status := case when row.delivery_status = 'pending' then 'failed' else row.delivery_status end;
    update weft.sms_deliveries
    set delivery_status = next_status,
        actual_cost_cents = 0,
        error_code = p_error_code
    where company_id = t and id = p_delivery_id;
    update weft.sms_codes
    set status = 'expired'
    where company_id = t and delivery_id = p_delivery_id and status = 'active';
  elsif p_outcome = 'uncertain' then
    next_status := case when row.delivery_status = 'pending' then 'uncertain' else row.delivery_status end;
    update weft.sms_deliveries
    set delivery_status = next_status,
        error_code = p_error_code
    where company_id = t and id = p_delivery_id;
  else
    return false;
  end if;
  return true;
end $$;

create function weft.sms_code_verify(
  p_purpose text,
  p_target_ref text,
  p_phone_key bytea,
  p_code_digest bytea,
  p_now timestamptz default now()
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  t uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  rec weft.sms_codes;
  next_attempts integer;
begin
  if not weft.sms_enabled() then
    return jsonb_build_object('ok', false, 'reason', 'plugin_disabled');
  end if;
  if not exists (select from weft_auth.users u where u.id = viewer and u.deactivated_at is null) then
    return jsonb_build_object('ok', false, 'reason', 'actor_inactive');
  end if;

  select * into rec from weft.sms_codes
  where company_id = t and purpose = p_purpose and target_ref = p_target_ref and status = 'active'
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if rec.expires_at <= p_now then
    update weft.sms_codes set status = 'expired' where company_id = t and id = rec.id;
    return jsonb_build_object('ok', false, 'reason', 'expired');
  end if;

  if rec.attempts >= rec.max_attempts then
    update weft.sms_codes set status = 'locked' where company_id = t and id = rec.id;
    return jsonb_build_object('ok', false, 'reason', 'locked');
  end if;

  if rec.phone_key <> p_phone_key then
    next_attempts := rec.attempts + 1;
    update weft.sms_codes
    set attempts = next_attempts,
        status = case when next_attempts >= rec.max_attempts then 'locked' else 'active' end
    where company_id = t and id = rec.id;
    return jsonb_build_object(
      'ok', false,
      'reason', case when next_attempts >= rec.max_attempts then 'locked' else 'recipient_mismatch' end
    );
  end if;

  if rec.code_digest = p_code_digest then
    update weft.sms_codes
    set status = 'verified', verified_at = p_now
    where company_id = t and id = rec.id;
    return jsonb_build_object('ok', true, 'code_id', rec.id, 'delivery_id', rec.delivery_id);
  end if;

  next_attempts := rec.attempts + 1;
  update weft.sms_codes
  set attempts = next_attempts,
      status = case when next_attempts >= rec.max_attempts then 'locked' else 'active' end
  where company_id = t and id = rec.id;
  return jsonb_build_object(
    'ok', false,
    'reason', case when next_attempts >= rec.max_attempts then 'locked' else 'invalid_code' end,
    'remaining', greatest(0, rec.max_attempts - next_attempts)
  );
end $$;

create function weft.sms_webhook_load() returns jsonb language plpgsql security definer set search_path='' as $$
declare
  t uuid := weft.require_company();
  cfg weft.sms_settings;
begin
  if not weft.sms_enabled() then
    return null;
  end if;
  select * into cfg from weft.sms_settings where company_id = t for share;
  if not found then
    return null;
  end if;
  return jsonb_build_object(
    'provider', cfg.provider,
    'key_id', cfg.key_id,
    'sealed_webhook_secret', encode(cfg.sealed_webhook_secret, 'hex')
  );
end $$;

create function weft.sms_webhook_apply(
  p_proof bytea,
  p_nonce text,
  p_provider_message_id text,
  p_effect_key text,
  p_status text,
  p_event_at timestamptz
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  t uuid := weft.require_company();
  cfg weft.sms_settings;
  row weft.sms_deliveries;
  inserted_nonce text;
  cur_rank integer;
  inc_rank integer;
begin
  if not weft.sms_enabled() then
    return jsonb_build_object('ok', false, 'reason', 'plugin_disabled');
  end if;
  select * into cfg from weft.sms_settings where company_id = t for share;
  if not found or p_proof is null or sha256(p_proof) <> cfg.webhook_proof then
    return jsonb_build_object('ok', false, 'reason', 'unauthorized');
  end if;
  if p_status not in ('queued', 'sent', 'delivered', 'failed') then
    return jsonb_build_object('ok', false, 'reason', 'invalid_status');
  end if;

  insert into weft.sms_webhook_nonces (company_id, nonce, received_at)
  values (t, p_nonce, now())
  on conflict (company_id, nonce) do nothing
  returning nonce into inserted_nonce;
  if inserted_nonce is null then
    return jsonb_build_object('ok', true, 'applied', false, 'reason', 'replay');
  end if;

  delete from weft.sms_webhook_nonces
  where company_id = t and received_at < now() - interval '1 hour';

  select * into row from weft.sms_deliveries
  where company_id = t
    and (
      (provider_message_id is not null and provider_message_id = p_provider_message_id)
      or (p_effect_key is not null and effect_key = p_effect_key)
    )
  for update;
  if not found then
    return jsonb_build_object('ok', true, 'applied', false, 'reason', 'unknown_delivery');
  end if;

  if row.delivery_status = p_status then
    return jsonb_build_object('ok', true, 'applied', false, 'reason', 'duplicate', 'delivery_id', row.id, 'status', row.delivery_status);
  end if;

  if row.delivery_status in ('delivered', 'failed') then
    return jsonb_build_object('ok', true, 'applied', false, 'reason', 'out_of_order', 'delivery_id', row.id, 'status', row.delivery_status);
  end if;

  cur_rank := weft.sms_status_rank(row.delivery_status);
  inc_rank := weft.sms_status_rank(p_status);
  if inc_rank < cur_rank or (row.last_event_at is not null and p_event_at < row.last_event_at and inc_rank <= cur_rank) then
    return jsonb_build_object('ok', true, 'applied', false, 'reason', 'out_of_order', 'delivery_id', row.id, 'status', row.delivery_status);
  end if;

  update weft.sms_deliveries
  set delivery_status = p_status,
      provider_message_id = coalesce(provider_message_id, p_provider_message_id),
      last_event_at = greatest(coalesce(last_event_at, p_event_at), p_event_at)
  where company_id = t and id = row.id;

  return jsonb_build_object('ok', true, 'applied', true, 'reason', 'applied', 'delivery_id', row.id, 'status', p_status);
end $$;

create function weft.sms_view() returns jsonb language plpgsql security definer set search_path='' as $$
declare
  t uuid := weft.require_company();
  viewer uuid := weft.require_web_credential();
  is_owner boolean := weft.sms_is_owner(viewer);
  cfg weft.sms_settings;
  has_cfg boolean;
  spent_today integer;
  day_start timestamptz := date_trunc('day', now() at time zone 'UTC') at time zone 'UTC';
begin
  if not weft.sms_enabled() then
    return null;
  end if;
  select * into cfg from weft.sms_settings where company_id = t;
  has_cfg := found;
  select coalesce(sum(coalesce(actual_cost_cents, reserved_cost_cents)), 0)::integer
  into spent_today
  from weft.sms_deliveries
  where company_id = t and created_at >= day_start;

  return jsonb_build_object(
    'owner', is_owner,
    'configured', has_cfg,
    'settings', case when has_cfg then jsonb_build_object(
      'provider', cfg.provider,
      'senderId', cfg.sender_id,
      'allowedCountries', cfg.allowed_countries,
      'dailySpendCapCents', cfg.daily_spend_cap_cents,
      'estimatedCostCents', cfg.estimated_cost_cents,
      'maxPerActorHour', cfg.max_per_actor_hour,
      'maxPerPhoneHour', cfg.max_per_phone_hour,
      'maxPerSiteHour', cfg.max_per_site_hour,
      'maxPerCompanyHour', cfg.max_per_company_hour,
      'phoneCooldownSeconds', cfg.phone_cooldown_seconds,
      'codeTtlSeconds', cfg.code_ttl_seconds,
      'maxCodeAttempts', cfg.max_code_attempts
    ) else null end,
    'spentTodayCents', spent_today,
    'templates', coalesce((
      select jsonb_agg(jsonb_build_object(
        'key', tp.template_key,
        'kind', tp.kind,
        'body', tp.body,
        'active', tp.active
      ) order by tp.template_key)
      from weft.sms_templates tp
      where tp.company_id = t and tp.active = true
    ), '[]'::jsonb),
    'sites', coalesce((
      select jsonb_agg(jsonb_build_object('id', s.id, 'name', s.name) order by s.name)
      from weft.sites s
      where s.company_id = t and s.id = any(weft.person_sites(viewer))
    ), '[]'::jsonb),
    'deliveries', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', d.id,
        'effectKey', d.effect_key,
        'purpose', d.purpose,
        'targetRef', d.target_ref,
        'phoneCountry', d.phone_country,
        'phoneLast4', d.phone_last4,
        'status', d.delivery_status,
        'errorCode', d.error_code,
        'costCents', coalesce(d.actual_cost_cents, d.reserved_cost_cents),
        'createdAt', d.created_at
      ) order by d.created_at desc)
      from (
        select * from weft.sms_deliveries
        where company_id = t and site_id = any(weft.person_sites(viewer))
        order by created_at desc
        limit 25
      ) d
    ), '[]'::jsonb)
  );
end $$;

revoke all on function
  weft.sms_enabled(),
  weft.sms_is_owner(uuid),
  weft.sms_status_rank(text),
  weft.sms_settings_save(text,text,bytea,bytea,bytea,text,text[],integer,integer,integer,integer,integer,integer,integer,integer,integer),
  weft.sms_settings_disconnect(),
  weft.sms_template_save(text,text,text),
  weft.sms_opposition_add(bytea),
  weft.sms_send_start(text,text,text,text,text,uuid,uuid,bytea,text,text,boolean,bytea,timestamptz),
  weft.sms_send_finish(uuid,text,text,integer,integer,text),
  weft.sms_code_verify(text,text,bytea,bytea,timestamptz),
  weft.sms_webhook_load(),
  weft.sms_webhook_apply(bytea,text,text,text,text,timestamptz),
  weft.sms_view()
from public;

grant execute on function
  weft.sms_settings_save(text,text,bytea,bytea,bytea,text,text[],integer,integer,integer,integer,integer,integer,integer,integer,integer),
  weft.sms_settings_disconnect(),
  weft.sms_template_save(text,text,text),
  weft.sms_opposition_add(bytea),
  weft.sms_send_start(text,text,text,text,text,uuid,uuid,bytea,text,text,boolean,bytea,timestamptz),
  weft.sms_send_finish(uuid,text,text,integer,integer,text),
  weft.sms_code_verify(text,text,bytea,bytea,timestamptz),
  weft.sms_webhook_load(),
  weft.sms_webhook_apply(bytea,text,text,text,text,timestamptz),
  weft.sms_view()
to weft_business;

-- Never revive SMS credentials or active codes after plugin disable or removal.
create function weft.sms_disable() returns trigger language plpgsql set search_path='' as $$
begin
  if old.plugin_id = 'com.weft.sms'
     and old.manifest->>'publisher' = 'weft'
     and (tg_op = 'DELETE' or new.state <> 'enabled') then
    delete from weft.sms_settings where company_id = old.company_id;
    update weft.sms_codes set status = 'expired' where company_id = old.company_id and status = 'active';
    if tg_op = 'DELETE' then
      delete from weft.sms_webhook_nonces where company_id = old.company_id;
    end if;
  end if;
  return null;
end $$;
revoke all on function weft.sms_disable() from public;
create trigger sms_disable after update of state or delete on weft.plugins
  for each row execute function weft.sms_disable();

-- Integrate SMS deliveries and active codes with S69a person rights export and erasure.
do $migration$
declare definition text; needle text;
begin
  definition := pg_get_functiondef('weft.person_request(uuid,text)'::regprocedure);
  needle := $find$'mailOppositions',array($find$;
  if strpos(definition, needle) = 0 then raise exception 'missing export point'; end if;
  execute replace(definition, needle, $add$'smsDeliveries',array(
    select jsonb_build_object(
      'id', d.id,
      'purpose', d.purpose,
      'targetRef', d.target_ref,
      'status', d.delivery_status,
      'phoneCountry', d.phone_country,
      'createdAt', d.created_at
    )
    from weft.sms_deliveries d
    where d.company_id = tenant
      and d.contact_id = any(visible)
      and d.site_id = any(weft.person_sites(viewer))
      and array['phone'] <@ fields
    order by d.created_at, d.id),
    $add$ || needle);

  definition := pg_get_functiondef('weft.erase_subject(uuid)'::regprocedure);
  needle := 'perform weft.erase_calendar(p_subject);';
  if strpos(definition, needle) = 0 then raise exception 'missing erasure point'; end if;
  execute replace(definition, needle, needle || $add$
    update weft.sms_codes sc
    set status = 'expired'
    from weft.sms_deliveries sd
    where sc.company_id = tenant
      and sd.company_id = tenant
      and sc.delivery_id = sd.id
      and sd.contact_id = p_subject
      and sc.status = 'active';
    update weft.sms_deliveries
    set contact_id = null,
        phone_last4 = null
    where company_id = tenant
      and contact_id = p_subject;
  $add$);
end $migration$;
