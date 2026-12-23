-- SPDX-License-Identifier: AGPL-3.0-only
-- S93. Sign one quote revision on a tablet with a code sent by SMS. It is an
-- electronic signature with a code sent by SMS, never a qualified signature.
--
-- The salesperson starts a request for one exact revision, one adult signer
-- and one of the signer's numbers. Their own web session ends in the browser;
-- the request holds a signing session of its own, never shown to a browser,
-- which proves the salesperson only for the signature and the order it makes.
-- The customer screen holds a capability and no cookie. It reads the frozen
-- document, asks for a code and types it. Every check runs again when the
-- code is sent and at confirmation, under the salesperson's authority as it
-- is then. Confirmation writes the acceptance, its immutable evidence and the
-- single order in one transaction.

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource,
   grant_operation, grant_fields, changes_team)
values ('core.quote.signature_started', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true),
       ('core.quote.signed', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true);

create table weft.quote_signing_requests (
  company_id uuid not null references weft.companies(id),
  id uuid primary key,
  quote_id uuid not null,
  revision integer not null check (revision between 1 and 9999),
  number text not null,
  document jsonb not null,
  document_digest bytea not null check (octet_length(document_digest) = 32),
  locale text not null check (locale in ('it', 'en')),
  consent_text text not null check (char_length(consent_text) between 1 and 2000),
  text_digest bytea not null check (octet_length(text_digest) = 32),
  signer_id uuid not null,
  signer_name text not null,
  adult_confirmed_by uuid not null references weft_auth.users(id),
  channel_id uuid not null,
  phone_key bytea not null check (octet_length(phone_key) = 32),
  phone_country text not null check (phone_country ~ '^[A-Z]{2}$'),
  phone_last4 text not null check (phone_last4 ~ '^[0-9]{4}$'),
  salesperson uuid not null references weft_auth.users(id),
  session_id uuid,
  token_hash bytea not null unique check (octet_length(token_hash) = 32),
  state text not null default 'open' check (state in ('open', 'signed', 'closed')),
  -- Why a request closed, for the salesperson: never for an open or signed one.
  closed_reason text check (closed_reason in ('cancelled', 'changed', 'expired', 'replaced', 'erased')),
  signature_id uuid,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  expires_at timestamptz not null,
  unique (company_id, id),
  foreign key (company_id, quote_id) references weft.quotes(company_id, id),
  foreign key (company_id, signer_id) references weft.contacts(company_id, id),
  check ((state = 'signed') = (signature_id is not null)),
  check ((state = 'closed') = (closed_reason is not null))
);
create unique index quote_signing_one_open on weft.quote_signing_requests(company_id, quote_id)
  where state = 'open';
create index quote_signing_signer on weft.quote_signing_requests(company_id, signer_id);

create table weft.quote_signatures (
  company_id uuid not null references weft.companies(id),
  id uuid primary key default pg_catalog.gen_random_uuid(),
  quote_id uuid not null,
  request_id uuid not null,
  code_id uuid not null,
  method text not null check (method = 'sms_code'),
  revision integer not null,
  number text not null,
  document jsonb not null,
  document_digest bytea not null check (octet_length(document_digest) = 32),
  locale text not null check (locale in ('it', 'en')),
  consent_text text not null,
  text_digest bytea not null check (octet_length(text_digest) = 32),
  signer_id uuid not null,
  signer_name text not null,
  adult_confirmed_by uuid not null,
  phone_masked text not null check (phone_masked ~ '^\*{4}[0-9]{4}$'),
  phone_country text not null,
  delivery_id uuid not null,
  delivery_reference text,
  code_sent_at timestamptz not null,
  salesperson uuid not null,
  salesperson_name text not null,
  signed_at timestamptz not null default pg_catalog.clock_timestamp(),
  unique (company_id, id),
  unique (company_id, quote_id),
  unique (company_id, request_id),
  unique (company_id, code_id),
  foreign key (company_id, quote_id) references weft.quotes(company_id, id),
  foreign key (company_id, request_id) references weft.quote_signing_requests(company_id, id),
  foreign key (company_id, code_id) references weft.sms_codes(company_id, id),
  foreign key (company_id, delivery_id) references weft.sms_deliveries(company_id, id),
  foreign key (company_id, signer_id) references weft.contacts(company_id, id)
);
create index quote_signatures_signer on weft.quote_signatures(company_id, signer_id);

do $$
declare tab text;
begin
  foreach tab in array array['quote_signing_requests', 'quote_signatures'] loop
    execute format('alter table weft.%I enable row level security', tab);
    execute format('alter table weft.%I force row level security', tab);
    execute format('create policy tenant on weft.%I using (company_id = weft.current_company_id())
      with check (company_id = weft.current_company_id())', tab);
    execute format('create trigger rights_lock before insert or update or delete on weft.%I
      for each statement execute function weft.rights_write_lock()', tab);
    execute format('create trigger rights_guard before insert or update on weft.%I
      for each row execute function weft.guard_erased(''signer_id'')', tab);
  end loop;
end $$;

-- Evidence is never edited or removed, by the owner either. Each row refuses
-- an edit or a deletion. TRUNCATE skips row triggers, so a statement trigger
-- refuses it.
create function weft.quote_signature_fixed() returns trigger language plpgsql set search_path = ''
  as $$
  begin
    raise exception 'signature evidence is immutable' using errcode = '42501';
  end
  $$;
revoke all on function weft.quote_signature_fixed() from public;
create trigger quote_signatures_fixed before update or delete on weft.quote_signatures
  for each row execute function weft.quote_signature_fixed();
create trigger quote_signatures_kept before truncate on weft.quote_signatures
  for each statement execute function weft.quote_signature_fixed();
revoke truncate on weft.quote_signatures from weft_migrator;

-- An accepted revision holds either a verified sheet or one signature.
alter table weft.quotes add column signature_id uuid,
  add foreign key (company_id, signature_id) references weft.quote_signatures(company_id, id),
  drop constraint quotes_signed,
  add constraint quotes_signed check (
    case when status = 'accepted' then
      accepted_by is not null and accepted_at is not null and (
        (signature_id is null and signed_upload is not null and signed_sha256 is not null
          and pg_catalog.octet_length(signed_sha256) = 32
          and signed_size is not null and signed_size between 1 and 8388608
          and signed_type is not null and signed_type in ('application/pdf','image/jpeg','image/png'))
        or (signature_id is not null and signed_upload is null and signed_sha256 is null
          and signed_size is null and signed_type is null))
    else
      signed_upload is null and signed_sha256 is null and signed_size is null and signed_type is null
      and accepted_by is null and accepted_at is null and signature_id is null
    end
  );

create or replace function weft.quote_fixed() returns trigger
  language plpgsql set search_path = ''
  as $$
  begin
    if old.status = 'accepted' then
      raise exception 'an accepted quote is fixed' using errcode = '22023';
    end if;
    if tg_op = 'UPDATE' and new.status = 'accepted' then
      if new.signature_id is not null then
        if old.status <> 'draft' or not exists (
          select from weft.quote_signatures s
           where s.company_id = old.company_id and s.id = new.signature_id
             and s.quote_id = old.id and s.revision = old.revision
             and s.salesperson = new.accepted_by
        ) then
          raise exception 'a verified electronic signature is required' using errcode = '22023';
        end if;
        return new;
      end if;
      delete from weft.file_uploads u
        where old.status = 'draft' and u.company_id = old.company_id and u.signed_quote = old.id
          and u.id = new.signed_upload and u.uploader = new.accepted_by and u.sheet_ready
          and u.sha256 = new.signed_sha256 and u.byte_size = new.signed_size
          and u.media_type = new.signed_type;
      if not found then
        raise exception 'a verified signed sheet is required' using errcode = '22023';
      end if;
    end if;
    return case when tg_op = 'DELETE' then old else new end;
  end
  $$;

-- An electronically signed revision has no sheet to download.
create or replace function weft.quote_sheet_for(p_quote uuid)
  returns table (sha256 bytea, byte_size bigint, media_type text)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    doc weft.quotes%rowtype;
  begin
    doc := weft.quote_print_quote(weft.require_full_person(), p_quote);
    if doc.status = 'accepted' and doc.signed_sha256 is not null then
      return query select doc.signed_sha256, doc.signed_size, doc.signed_type;
    end if;
  exception when sqlstate 'P0002' then return;
  end
  $$;

-- The signing session. Normal sign-in never proves it; only prove_signing
-- does, and only while its request is open.
alter table weft_auth.sessions add column signing_request uuid
  references weft.quote_signing_requests(id) on delete cascade;
create unique index sessions_signing_request on weft_auth.sessions(signing_request)
  where signing_request is not null;
-- A signing proof names its request. Its step says how far the signature
-- went in this transaction: none yet, signing (core.quote.signed admitted for
-- the request's quote) or signed (the signature written, so only the order,
-- the deal and the customer of that quote may follow). A step admits actions;
-- it proves nobody. The proof proves its person only while a function of the
-- chain runs: such a function raises signing_depth when it starts and lowers it
-- before it returns, and an error undoes the raise with the transaction or
-- the savepoint around the call. No role but the owner writes this table, so
-- between two statements the depth is always zero.
alter table weft.session_proofs add column signing uuid,
  add column signing_step text check (signing_step in ('signing', 'signed')),
  add column signing_depth integer not null default 0 check (signing_depth >= 0),
  add check (signing is not null or (signing_step is null and signing_depth = 0));

create or replace function weft.proven_person() returns uuid
  language sql stable security definer set search_path = '' as $$
  select p.person from weft.session_proofs p
   where p.xact = pg_catalog.pg_current_xact_id_if_assigned()
     and (p.signing is null or p.signing_depth > 0)
$$;

-- Refuses a signing proof outside the signature chain of its own request.
create function weft.signing_gate() returns void
  language plpgsql stable security definer set search_path = '' as $$
begin
  if exists (select from weft.session_proofs p
      where p.xact = pg_catalog.pg_current_xact_id_if_assigned()
        and p.signing is not null and p.signing_depth = 0) then
    raise exception 'a signing proof runs only the signature' using errcode = '42501';
  end if;
end $$;
revoke all on function weft.signing_gate() from public;

-- Holds and releases the signing proof of this transaction, from inside a
-- function of the chain only. No application role may run either.
create function weft.signing_hold() returns void
  language sql volatile security definer set search_path = '' as $$
  update weft.session_proofs set signing_depth = signing_depth + 1
   where xact = pg_catalog.pg_current_xact_id_if_assigned() and signing is not null
$$;
revoke all on function weft.signing_hold() from public;
create function weft.signing_release() returns void
  language sql volatile security definer set search_path = '' as $$
  update weft.session_proofs set signing_depth = signing_depth - 1
   where xact = pg_catalog.pg_current_xact_id_if_assigned() and signing is not null
$$;
revoke all on function weft.signing_release() from public;

-- Under a signing proof, the one action each step admits, asked when the
-- call is admitted and again by its effect. The signature is for the
-- request's quote; what follows is that quote's order, deal and customer,
-- after the signature of this transaction.
create function weft.quote_sign_step(p_action text, p_target uuid) returns void
  language plpgsql volatile security definer set search_path = '' as $$
declare
  p weft.session_proofs;
  req weft.quote_signing_requests%rowtype;
  q weft.quotes%rowtype;
begin
  select * into p from weft.session_proofs
   where xact = pg_catalog.pg_current_xact_id_if_assigned();
  if p.signing is null then return; end if;
  select * into req from weft.quote_signing_requests where id = p.signing;
  select * into q from weft.quotes where company_id = req.company_id and id = req.quote_id;
  if coalesce(p.signing_step, 'signing') = 'signing' and p_action = 'core.quote.signed'
     and req.state = 'open' and p_target = req.quote_id then
    update weft.session_proofs set signing_step = 'signing' where id = p.id;
    return;
  end if;
  if p.signing_step = 'signed' and req.state = 'signed' and q.signature_id = req.signature_id
     and ((p_action = 'core.order.created' and p_target = req.quote_id)
       or (p_action = 'core.deal.moved' and p_target = q.deal_id)
       or (p_action = 'core.contact.became_customer' and p_target = q.contact_id)) then
    return;
  end if;
  raise exception 'a signing proof runs only the signature' using errcode = '42501';
end $$;
revoke all on function weft.quote_sign_step(text,uuid) from public;

-- Whether this transaction runs under a signing proof. A read only: the
-- generic steps below call their body at once without one.
create function weft.signing_proven() returns boolean
  language sql stable security definer set search_path = '' as $$
  select exists (select from weft.session_proofs
    where xact = pg_catalog.pg_current_xact_id_if_assigned() and signing is not null)
$$;
revoke all on function weft.signing_proven() from public;

-- Under a signing proof, the calls whose attempt may be touched or finished:
-- the signature of the request's quote, and after it the follows its step
-- admits. Asked before the hold, as the step is for an attempt to open.
create function weft.quote_sign_call(p_call uuid) returns void
  language plpgsql stable security definer set search_path = '' as $$
declare
  p weft.session_proofs;
  a weft.action_attempts%rowtype;
  req weft.quote_signing_requests%rowtype;
  q weft.quotes%rowtype;
begin
  select * into p from weft.session_proofs
   where xact = pg_catalog.pg_current_xact_id_if_assigned();
  if p.signing is null then return; end if;
  select * into a from weft.action_attempts where company_id = p.company_id and id = p_call;
  select * into req from weft.quote_signing_requests where id = p.signing;
  select * into q from weft.quotes where company_id = req.company_id and id = req.quote_id;
  if a.action_id = 'core.quote.signed' and a.target_id = req.quote_id then return; end if;
  if p.signing_step = 'signed' and req.state = 'signed' and q.signature_id = req.signature_id
     and ((a.action_id = 'core.order.created' and a.target_id = req.quote_id)
       or (a.action_id = 'core.deal.moved' and a.target_id = q.deal_id)
       or (a.action_id = 'core.contact.became_customer' and a.target_id = q.contact_id)) then
    return;
  end if;
  raise exception 'a signing proof runs only the signature' using errcode = '42501';
end $$;
revoke all on function weft.quote_sign_call(uuid) from public;

create or replace function weft.admit_person_action(p_action_id text, p_action_version integer,
  p_target_kind text, p_target_id uuid) returns void
  language plpgsql volatile security definer set search_path = '' as $$
begin
  perform weft.quote_sign_step(p_action_id, p_target_id);
  perform weft.signing_hold();
  perform weft.audit_admitted(
    'user', weft.require_person()::pg_catalog.text, p_action_id, p_action_version,
    p_target_kind, p_target_id
  );
  perform weft.signing_release();
end $$;

do $migration$
declare definition text; needle text;
begin
  definition := pg_get_functiondef('weft.prove_session(text)'::regprocedure);
  needle := 'and u.deactivated_at is null';
  if array_length(string_to_array(definition, needle), 1) <> 2 then
    raise exception 'missing session point';
  end if;
  execute replace(definition, needle, needle || ' and s.signing_request is null');

  definition := pg_get_functiondef('weft.team_effect(uuid,text,text,uuid,jsonb)'::regprocedure);
  needle := 'person := weft.require_person()::pg_catalog.text;';
  if array_length(string_to_array(definition, needle), 1) <> 2 then
    raise exception 'missing effect point';
  end if;
  execute replace(definition, needle, 'perform weft.quote_sign_step(p_action, p_target);
    ' || needle);

  -- A full person and an open session refuse a signing proof by default.
  -- Admission names the action, so it asks the step first.
  foreach needle in array array['weft.require_full_person()', 'weft.require_open_session()'] loop
    definition := pg_get_functiondef(needle::regprocedure);
    if array_length(string_to_array(definition, E'\nbegin\n'), 1) <> 2 then
      raise exception 'missing gate point';
    end if;
    execute replace(definition, E'\nbegin\n', E'\nbegin\n  perform weft.signing_gate();\n');
  end loop;
end $migration$;

-- The generic steps of a call that the signature chain runs from the app:
-- opening, touching and finishing its attempt, and the effects that follow
-- the signature. Each keeps its name and grants, and runs its former body,
-- renamed and granted to nobody. Without a signing proof it calls that body at
-- once, so the effects still enter weft.team_effect first and touch no proof
-- row. Under one it asks the step for its action and target, then holds the
-- proof around the body. A later migration that replaces one of them without
-- the hold makes it refuse a signing proof.
alter function weft.open_person_attempt(uuid,text,text,integer,text,uuid,text,integer)
  rename to open_person_attempt_held;
revoke all on function weft.open_person_attempt_held(uuid,text,text,integer,text,uuid,text,integer)
  from public, weft_business, weft_assistant;
create function weft.open_person_attempt(p_call_id uuid, p_via text, p_action_id text,
  p_action_version integer, p_target_kind text, p_target_id uuid, p_owner text,
  p_lease_seconds integer) returns void
  language plpgsql volatile security definer set search_path = '' as $$
begin
  if not weft.signing_proven() then
    perform weft.open_person_attempt_held(p_call_id, p_via, p_action_id, p_action_version,
      p_target_kind, p_target_id, p_owner, p_lease_seconds);
    return;
  end if;
  perform weft.quote_sign_step(p_action_id, p_target_id);
  perform weft.signing_hold();
  perform weft.open_person_attempt_held(p_call_id, p_via, p_action_id, p_action_version,
    p_target_kind, p_target_id, p_owner, p_lease_seconds);
  perform weft.signing_release();
end $$;
revoke all on function weft.open_person_attempt(uuid,text,text,integer,text,uuid,text,integer) from public;
grant execute on function weft.open_person_attempt(uuid,text,text,integer,text,uuid,text,integer)
  to weft_business, weft_assistant;

alter function weft.touch_person_attempt(uuid,integer) rename to touch_person_attempt_held;
revoke all on function weft.touch_person_attempt_held(uuid,integer)
  from public, weft_business, weft_assistant;
create function weft.touch_person_attempt(p_call_id uuid, p_lease_seconds integer) returns boolean
  language plpgsql volatile security definer set search_path = '' as $$
declare held boolean;
begin
  if not weft.signing_proven() then
    return weft.touch_person_attempt_held(p_call_id, p_lease_seconds);
  end if;
  perform weft.quote_sign_call(p_call_id);
  perform weft.signing_hold();
  held := weft.touch_person_attempt_held(p_call_id, p_lease_seconds);
  perform weft.signing_release();
  return held;
end $$;
revoke all on function weft.touch_person_attempt(uuid,integer) from public;
grant execute on function weft.touch_person_attempt(uuid,integer) to weft_business, weft_assistant;

alter function weft.finish_person_call(uuid,jsonb) rename to finish_person_call_held;
revoke all on function weft.finish_person_call_held(uuid,jsonb)
  from public, weft_business, weft_assistant;
create function weft.finish_person_call(p_call_id uuid, p_body jsonb) returns text
  language plpgsql volatile security definer set search_path = '' as $$
declare finished text;
begin
  if not weft.signing_proven() then
    return weft.finish_person_call_held(p_call_id, p_body);
  end if;
  perform weft.quote_sign_call(p_call_id);
  perform weft.signing_hold();
  finished := weft.finish_person_call_held(p_call_id, p_body);
  perform weft.signing_release();
  return finished;
end $$;
revoke all on function weft.finish_person_call(uuid,jsonb) from public;
grant execute on function weft.finish_person_call(uuid,jsonb) to weft_business, weft_assistant;

alter function weft.order_write(uuid,uuid,uuid,jsonb) rename to order_write_held;
revoke all on function weft.order_write_held(uuid,uuid,uuid,jsonb) from public, weft_business;
create function weft.order_write(p_call uuid, p_quote uuid, p_previous uuid, p_change jsonb)
  returns text[]
  language plpgsql volatile security definer set search_path = '' as $$
declare receipt text[];
begin
  if not weft.signing_proven() then
    return weft.order_write_held(p_call, p_quote, p_previous, p_change);
  end if;
  perform weft.quote_sign_step(case when p_previous is null then 'core.order.created'
    else 'core.order.revised' end, p_quote);
  perform weft.signing_hold();
  receipt := weft.order_write_held(p_call, p_quote, p_previous, p_change);
  perform weft.signing_release();
  return receipt;
end $$;
revoke all on function weft.order_write(uuid,uuid,uuid,jsonb) from public;
grant execute on function weft.order_write(uuid,uuid,uuid,jsonb) to weft_business;

alter function weft.deal_move(uuid,uuid,uuid) rename to deal_move_held;
revoke all on function weft.deal_move_held(uuid,uuid,uuid) from public, weft_business, weft_assistant;
create function weft.deal_move(p_call uuid, p_deal uuid, p_stage uuid) returns text[]
  language plpgsql volatile security definer set search_path = '' as $$
declare previous text[];
begin
  if not weft.signing_proven() then
    return weft.deal_move_held(p_call, p_deal, p_stage);
  end if;
  perform weft.quote_sign_step('core.deal.moved', p_deal);
  perform weft.signing_hold();
  previous := weft.deal_move_held(p_call, p_deal, p_stage);
  perform weft.signing_release();
  return previous;
end $$;
revoke all on function weft.deal_move(uuid,uuid,uuid) from public;
grant execute on function weft.deal_move(uuid,uuid,uuid) to weft_business, weft_assistant;

alter function weft.contact_become_customer(uuid,uuid) rename to contact_become_customer_held;
revoke all on function weft.contact_become_customer_held(uuid,uuid)
  from public, weft_business, weft_assistant;
create function weft.contact_become_customer(p_call uuid, p_contact uuid) returns uuid
  language plpgsql volatile security definer set search_path = '' as $$
declare contact uuid;
begin
  if not weft.signing_proven() then
    return weft.contact_become_customer_held(p_call, p_contact);
  end if;
  perform weft.quote_sign_step('core.contact.became_customer', p_contact);
  perform weft.signing_hold();
  contact := weft.contact_become_customer_held(p_call, p_contact);
  perform weft.signing_release();
  return contact;
end $$;
revoke all on function weft.contact_become_customer(uuid,uuid) from public;
grant execute on function weft.contact_become_customer(uuid,uuid) to weft_business, weft_assistant;

create or replace function weft.require_web_credential() returns uuid
  language plpgsql stable security definer set search_path = '' as $$
begin
  if (weft.current_proof()).credential is distinct from 'web'
     or (weft.current_proof()).signing is not null then
    raise exception 'web credential required' using errcode = '42501';
  end if;
  return weft.require_full_person();
end $$;

-- The text the customer agrees to. Built here from the frozen document, so
-- no caller supplies it.
create function weft.quote_sign_text(p_locale text, p_doc jsonb, p_signer text, p_last4 text)
  returns text language sql immutable set search_path = '' as $$
  select case p_locale
    when 'it' then pg_catalog.format(
      'Io, %s, dichiaro di aver letto per intero il preventivo %s, revisione %s, di %s, con le condizioni di vendita. '
      'Lo accetto con una firma elettronica, digitando il codice ricevuto via SMS al numero che termina con %s. '
      'Con questa firma il preventivo diventa un ordine.',
      p_signer, p_doc->>'number', p_doc->>'revision', p_doc->>'company', p_last4)
    when 'en' then pg_catalog.format(
      'I, %s, confirm that I have read in full quote %s, revision %s, from %s, with its terms of sale. '
      'I accept it with an electronic signature by typing the code sent by SMS to the number ending in %s. '
      'With this signature the quote becomes an order.',
      p_signer, p_doc->>'number', p_doc->>'revision', p_doc->>'company', p_last4)
  end
$$;
revoke all on function weft.quote_sign_text(text,jsonb,text,text) from public;

create function weft.quote_sign_digest(p_value text) returns bytea
  language sql immutable set search_path = '' as $$
  select pg_catalog.sha256(pg_catalog.convert_to(p_value, 'UTF8'))
$$;
revoke all on function weft.quote_sign_digest(text) from public;

create function weft.quote_sign_last4(p_value text) returns text
  language sql immutable set search_path = '' as $$
  select pg_catalog.right(pg_catalog.regexp_replace(p_value, '[^0-9]', '', 'g'), 4)
$$;
revoke all on function weft.quote_sign_last4(text) from public;

-- SMS readiness for codes: the plugin, its settings and the approved template.
create function weft.quote_sign_sms(p_country text) returns text
  language plpgsql stable set search_path = '' as $$
declare cfg weft.sms_settings;
begin
  if not weft.sms_enabled() then return 'sms_off'; end if;
  select * into cfg from weft.sms_settings where company_id = weft.require_company();
  if not found then return 'sms_off'; end if;
  if not exists (select from weft.sms_templates t where t.company_id = cfg.company_id
      and t.template_key = 'quote_signature' and t.kind = 'verification_code' and t.active) then
    return 'sms_template';
  end if;
  if p_country is not null and not coalesce(p_country = any(cfg.allowed_countries), false) then
    return 'sms_country';
  end if;
  return null;
end $$;
revoke all on function weft.quote_sign_sms(text) from public;

-- Every check of a signature, for one person, as things are now: role,
-- site, assignment, quote state and totals, person rights, merge, erasure,
-- the signer's family link, a known minor and the chosen number.
create function weft.quote_sign_problem(p_person uuid, p_quote uuid, p_revision integer,
  p_signer uuid, p_channel uuid) returns text
  language plpgsql stable set search_path = '' as $$
declare
  tenant uuid := weft.require_company();
  q weft.quotes%rowtype;
  c weft.contacts%rowtype;
  s weft.contacts%rowtype;
begin
  if not exists (select from weft_auth.users u where u.id = p_person and u.deactivated_at is null) then
    return 'denied';
  end if;
  if not weft.quote_sales_on() then return 'sales_off'; end if;
  select * into q from weft.quotes where company_id = tenant and id = p_quote;
  if not found then return 'denied'; end if;
  select * into c from weft.contacts where company_id = tenant and id = q.contact_id;
  if c.merged_into is not null or c.erased_at is not null then return 'contact'; end if;
  if not weft.grant_covers(p_person, 'quote', 'update', '{lines}', q.id, array[c.site_id], c.assignee)
     or not weft.grant_covers(p_person, 'quote', 'read', '{title,lines}', q.id, array[c.site_id], c.assignee) then
    return 'denied';
  end if;
  if q.status <> 'draft' or (p_revision is not null and q.revision <> p_revision) then
    return 'state';
  end if;
  if q.tax_snapshot is null or not exists (select from weft.quote_lines l where l.quote_id = q.id) then
    return 'totals';
  end if;
  if weft.rights_pending(c.id) then return 'rights'; end if;
  if p_signer is null then return null; end if;
  select * into s from weft.contacts where company_id = tenant and id = p_signer;
  if not found or s.kind <> 'person' or s.merged_into is not null or s.erased_at is not null then
    return 'signer';
  end if;
  if s.id <> c.id and not exists (select from weft.contact_relations r where r.company_id = tenant
      and r.first_id = least(s.id, c.id) and r.second_id = greatest(s.id, c.id) and r.type = 'family') then
    return 'signer';
  end if;
  if not s.site_id = any(weft.person_sites(p_person))
     or not array['name','phone'] <@ weft.visible_fields(p_person, 'contact', s.id, array[s.site_id], s.assignee) then
    return 'signer';
  end if;
  if weft.rights_pending(s.id) then return 'rights'; end if;
  if exists (select from weft.consent_receipts m where m.company_id = tenant and m.subject = s.id
      and m.majority > weft.tax_company_date(pg_catalog.clock_timestamp())) then
    return 'minor';
  end if;
  if p_channel is not null and not exists (select from weft.contact_channels ch
      where ch.company_id = tenant and ch.id = p_channel and ch.contact_id = s.id and ch.kind = 'phone') then
    return 'phone';
  end if;
  return null;
end $$;
revoke all on function weft.quote_sign_problem(uuid,uuid,integer,uuid,uuid) from public;

-- What the salesperson may choose: the quote contact and its family, each
-- with its numbers masked. A known minor is listed as refused.
create function weft.quote_sign_options(p_quote uuid) returns jsonb
  language plpgsql stable security definer set search_path = '' as $$
declare
  person uuid := weft.require_web_credential();
  tenant uuid := weft.require_company();
  q weft.quotes%rowtype;
  problem text;
begin
  select * into q from weft.quotes where company_id = tenant and id = p_quote;
  if not found then return null; end if;
  problem := weft.quote_sign_problem(person, p_quote, null, null, null);
  if problem = 'denied' then return null; end if;
  return pg_catalog.jsonb_build_object(
    'problem', coalesce(problem, weft.quote_sign_sms(null)),
    'revision', q.revision,
    -- The latest screen of this revision, so the salesperson sees why it ended.
    'last', (select pg_catalog.jsonb_build_object('state', r.state, 'reason', r.closed_reason)
      from weft.quote_signing_requests r
     where r.company_id = tenant and r.quote_id = q.id and r.revision = q.revision
     order by r.created_at desc, r.id desc limit 1),
    'candidates', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', k.id, 'name', k.name, 'quoteContact', k.id = q.contact_id,
        'problem', weft.quote_sign_problem(person, p_quote, null, k.id, null),
        'phones', coalesce((select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
            'id', ch.id, 'last4', weft.quote_sign_last4(ch.value)) order by ch.created_at, ch.id)
          from weft.contact_channels ch where ch.company_id = tenant and ch.contact_id = k.id
            and ch.kind = 'phone'), '[]'::jsonb))
        order by k.id <> q.contact_id, k.name, k.id)
      from weft.contacts k
     where k.company_id = tenant and k.kind = 'person' and k.merged_into is null and k.erased_at is null
       and k.site_id = any(weft.person_sites(person))
       and array['name','phone'] <@ weft.visible_fields(person, 'contact', k.id, array[k.site_id], k.assignee)
       and (k.id = q.contact_id or exists (select from weft.contact_relations r where r.company_id = tenant
         and r.type = 'family' and r.first_id = least(k.id, q.contact_id)
         and r.second_id = greatest(k.id, q.contact_id)))), '[]'::jsonb));
end $$;
revoke all on function weft.quote_sign_options(uuid) from public;
grant execute on function weft.quote_sign_options(uuid) to weft_business;

-- The full number of the chosen channel, for the server to normalise and key,
-- with what the signed copy would print: the document, the text, the signer
-- and the salesperson. The server refuses a start it could not print.
create function weft.quote_sign_number(p_quote uuid, p_signer uuid, p_channel uuid, p_locale text)
  returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  person uuid := weft.require_web_credential();
  phone text;
  signer text;
  source jsonb;
  problem text;
begin
  if p_locale is null or p_locale not in ('it', 'en') then return null; end if;
  problem := weft.quote_sign_problem(person, p_quote, null, p_signer, p_channel);
  if problem is not null then return pg_catalog.jsonb_build_object('problem', problem); end if;
  select ch.value into phone from weft.contact_channels ch
   where ch.company_id = weft.require_company() and ch.id = p_channel;
  select k.name into signer from weft.contacts k
   where k.company_id = weft.require_company() and k.id = p_signer;
  source := weft.quote_print_source(p_quote) - 'status';
  return pg_catalog.jsonb_build_object('phone', phone, 'document', source, 'signer', signer,
    'salesperson', (select u.name from weft_auth.users u where u.id = person),
    'text', weft.quote_sign_text(p_locale, source, signer, weft.quote_sign_last4(phone)));
end $$;
revoke all on function weft.quote_sign_number(uuid,uuid,uuid,text) from public;
grant execute on function weft.quote_sign_number(uuid,uuid,uuid,text) to weft_business;

-- Signing sessions of requests that are no longer open never prove anyone.
-- The retention pass names its company; every other caller runs in one. A
-- request another transaction holds is left for the next pass, so two sweeps
-- never wait on each other.
create function weft.quote_sign_sweep(p_company uuid default null) returns void
  language plpgsql volatile set search_path = '' as $$
declare
  t uuid := coalesce(p_company, weft.require_company());
  done uuid[];
begin
  select coalesce(pg_catalog.array_agg(r.id), '{}') into done from (
    select r.id from weft.quote_signing_requests r
     where r.company_id = t
       and (r.state <> 'open' or r.expires_at <= pg_catalog.clock_timestamp())
       and (r.state = 'open' or r.session_id is not null
            or exists (select from weft_auth.sessions s where s.signing_request = r.id)
            or exists (select from weft.sms_codes c where c.company_id = t
                and c.purpose = 'remote_signature' and c.target_ref = r.id::text and c.status = 'active'))
     order by r.id
       for update skip locked) r;
  perform weft.quote_sign_end(t, done, 'expired');
end $$;
revoke all on function weft.quote_sign_sweep(uuid) from public;

-- Ends requests the caller holds: closed with its reason, no active code,
-- and no session. Every path locks a request before its codes. A signing
-- session a confirmation still holds is left for the next sweep: it proves
-- nobody once its request is closed, and waiting for it here could deadlock.
create function weft.quote_sign_end(t uuid, done uuid[], p_reason text) returns void
  language plpgsql volatile set search_path = '' as $$
begin
  if pg_catalog.cardinality(done) = 0 then return; end if;
  update weft.quote_signing_requests set state = 'closed', closed_reason = p_reason
   where company_id = t and id = any(done) and state = 'open';
  update weft.quote_signing_requests set session_id = null
   where company_id = t and id = any(done) and session_id is not null;
  update weft.sms_codes set status = 'expired'
   where company_id = t and purpose = 'remote_signature' and status = 'active'
     and target_ref = any(select pg_catalog.unnest(done)::text);
  delete from weft_auth.sessions where id in (select s.id from weft_auth.sessions s
    where s.signing_request = any(done) for update skip locked);
end $$;
revoke all on function weft.quote_sign_end(uuid,uuid[],text) from public;

create function weft.quote_sign_start(p_call uuid, p_quote uuid, p_request uuid, p_signer uuid,
  p_channel uuid, p_locale text, p_adult boolean, p_token_hash bytea, p_phone_key bytea,
  p_country text, p_last4 text) returns text[]
  language plpgsql volatile security definer set search_path = '' as $$
declare
  company uuid := weft.team_effect(p_call, 'core.quote.signature_started', 'quote', p_quote);
  person uuid := weft.require_web_credential();
  proof weft.session_proofs := weft.current_proof();
  q weft.quotes%rowtype;
  signer weft.contacts%rowtype;
  number text;
  problem text;
  source jsonb;
  consent text;
  kept text[];
begin
  if p_locale is null or p_locale not in ('it', 'en') or p_token_hash is null
     or pg_catalog.octet_length(p_token_hash) <> 32
     or p_phone_key is null or pg_catalog.octet_length(p_phone_key) <> 32 then
    raise exception 'invalid signature request' using errcode = '22023';
  end if;
  perform weft.quote_sign_sweep();
  select * into q from weft.quotes where company_id = company and id = p_quote for update;
  if not found or not weft.quote_accept_allowed(p_quote) then
    raise exception 'quote access required' using errcode = '42501';
  end if;
  problem := coalesce(weft.quote_sign_problem(person, p_quote, q.revision, p_signer, p_channel),
    weft.quote_sign_sms(p_country));
  if problem is null and p_adult is not true then problem := 'adult'; end if;
  select ch.value into number from weft.contact_channels ch where ch.company_id = company and ch.id = p_channel;
  if problem is null and weft.quote_sign_last4(number) is distinct from p_last4 then problem := 'phone'; end if;
  if problem is not null then
    raise exception 'signature unavailable' using errcode = 'P3931', detail = problem;
  end if;
  select * into signer from weft.contacts where company_id = company and id = p_signer;
  source := weft.quote_print_source(p_quote) - 'status';
  consent := weft.quote_sign_text(p_locale, source, signer.name, p_last4);
  -- One open request per revision. A new one closes the previous one.
  perform weft.quote_sign_end(company, array(select r.id from weft.quote_signing_requests r
    where r.company_id = company and r.quote_id = p_quote and r.state = 'open' order by r.id for update),
    'replaced');
  perform weft.quote_sign_sweep();
  insert into weft.quote_signing_requests(company_id, id, quote_id, revision, number, document,
    document_digest, locale, consent_text, text_digest, signer_id, signer_name, adult_confirmed_by,
    channel_id, phone_key, phone_country, phone_last4, salesperson, token_hash, expires_at)
  values (company, p_request, p_quote, q.revision, q.number, source,
    weft.quote_sign_digest(source::text), p_locale, consent, weft.quote_sign_digest(consent),
    signer.id, signer.name, person, p_channel, p_phone_key, p_country, p_last4, person, p_token_hash,
    pg_catalog.clock_timestamp() + interval '30 minutes');
  insert into weft_auth.sessions(id, user_id, token, expires_at, second_factor_at, credential_version,
    first_factor, signing_request)
  select n.s2, s.user_id,
    pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
      pg_catalog.gen_random_uuid()::text || pg_catalog.gen_random_uuid()::text, 'UTF8')), 'hex'),
    least(s.expires_at, pg_catalog.clock_timestamp() + interval '30 minutes'),
    s.second_factor_at, s.credential_version, s.first_factor, p_request
    from weft_auth.sessions s cross join lateral (select pg_catalog.gen_random_uuid() s2) n
   where s.id = proof.session_id and s.user_id = person and s.signing_request is null;
  if not found then
    raise exception 'a web session is required' using errcode = '42501';
  end if;
  update weft.quote_signing_requests r set session_id = s.id
    from weft_auth.sessions s where r.id = p_request and s.signing_request = p_request;
  kept := array[p_request::text, q.number, q.revision::text, signer.id::text, p_last4];
  update weft.team_effects e set previous = kept where e.id = p_call;
  return kept;
end $$;
revoke all on function weft.quote_sign_start(uuid,uuid,uuid,uuid,uuid,text,boolean,bytea,bytea,text,text) from public;
grant execute on function weft.quote_sign_start(uuid,uuid,uuid,uuid,uuid,text,boolean,bytea,bytea,text,text) to weft_business;

-- Proves the salesperson of one open request, through its signing session.
create function weft.prove_signing(p_token text) returns uuid
  language plpgsql volatile security definer set search_path = '' as $$
declare
  company uuid := weft.require_company();
  req weft.quote_signing_requests%rowtype;
  person uuid;
  proven weft.session_proofs;
begin
  select r.* into req from weft.quote_signing_requests r
   where r.company_id = company and p_token is not null
     and r.token_hash = weft.quote_sign_digest(p_token);
  -- Within the transaction that proved it, the proof stays: the follows of
  -- the signature prove it again after the request is signed.
  select p.* into proven from weft.session_proofs p where p.xact = pg_catalog.pg_current_xact_id();
  if found then
    if req.id is null or proven.signing is distinct from req.id or proven.person <> req.salesperson then
      raise exception 'the transaction proved another person' using errcode = '42501';
    end if;
    return proven.person;
  end if;
  if req.state = 'open' and req.expires_at > pg_catalog.clock_timestamp() then
    select s.user_id into person from weft_auth.sessions s join weft_auth.users u on u.id = s.user_id
     where s.id = req.session_id and s.user_id = req.salesperson and s.signing_request = req.id
       and s.expires_at > pg_catalog.clock_timestamp() and s.credential_version = u.credential_version
       and u.deactivated_at is null
       and weft.session_full(s.user_id, s.second_factor_at, u.two_factor_enabled, s.first_factor);
  end if;
  if person is null then
    raise exception 'invalid credential' using errcode = '42501';
  end if;
  delete from weft.session_proofs p
   where p.id in (
     select o.id from weft.session_proofs o
      where o.xact < pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())
        for update skip locked
   );
  insert into weft.session_proofs (company_id, xact, person, session_id, signing)
  values (company, pg_catalog.pg_current_xact_id(), person, req.session_id, req.id);
  return person;
end $$;
revoke all on function weft.prove_signing(text) from public;
grant execute on function weft.prove_signing(text) to weft_business;

-- The request of a capability, locked for this transaction.
create function weft.quote_sign_open_request(p_token_hash bytea) returns weft.quote_signing_requests
  language plpgsql volatile set search_path = '' as $$
declare req weft.quote_signing_requests%rowtype;
begin
  select r.* into req from weft.quote_signing_requests r
   where r.company_id = weft.require_company() and r.token_hash = p_token_hash for update;
  return req;
end $$;
revoke all on function weft.quote_sign_open_request(bytea) from public;

-- The checks of a request as things are now, under its salesperson's
-- authority. Null when it may go on. The document digest needs the
-- salesperson's proof, so the signing proof checks it again at confirmation.
create function weft.quote_sign_live(req weft.quote_signing_requests) returns text
  language plpgsql stable set search_path = '' as $$
begin
  if req.id is null then return 'missing'; end if;
  if req.state = 'signed' then return 'signed'; end if;
  if req.state <> 'open' or req.expires_at <= pg_catalog.clock_timestamp() then return 'expired'; end if;
  if not exists (select from weft_auth.sessions s join weft_auth.users u on u.id = s.user_id
      where s.id = req.session_id and s.signing_request = req.id
        and s.expires_at > pg_catalog.clock_timestamp() and s.credential_version = u.credential_version
        and u.deactivated_at is null) then
    return 'expired';
  end if;
  return coalesce(
    weft.quote_sign_problem(req.salesperson, req.quote_id, req.revision, req.signer_id, req.channel_id),
    weft.quote_sign_sms(req.phone_country));
end $$;
revoke all on function weft.quote_sign_live(weft.quote_signing_requests) from public;

-- Whether the frozen document, the text and the signer still match the quote
-- as its salesperson reads it now. It runs under the signing proof of this
-- transaction and closes the request when anything changed. Before a code
-- is sent and after a confirmation refused as changed.
create function weft.quote_sign_recheck(p_token_hash bytea) returns text
  language plpgsql volatile security definer set search_path = '' as $$
declare
  p weft.session_proofs;
  req weft.quote_signing_requests%rowtype;
  problem text;
  source jsonb;
begin
  select * into p from weft.session_proofs
   where xact = pg_catalog.pg_current_xact_id_if_assigned();
  req := weft.quote_sign_open_request(p_token_hash);
  if req.id is null or p.signing is distinct from req.id or p.signing_step is not null then
    raise exception 'signature request required' using errcode = '42501';
  end if;
  problem := weft.quote_sign_live(req);
  if problem is not null then return problem; end if;
  perform weft.signing_hold();
  source := weft.quote_print_source(req.quote_id) - 'status';
  if source is null or weft.quote_sign_digest(source::text) <> req.document_digest
     or weft.quote_sign_text(req.locale, source, req.signer_name, req.phone_last4) <> req.consent_text
     or (select k.name from weft.contacts k where k.company_id = req.company_id and k.id = req.signer_id)
        is distinct from req.signer_name then
    problem := 'changed';
  end if;
  perform weft.signing_release();
  if problem is not null then
    perform weft.quote_sign_end(req.company_id, array[req.id], 'changed');
  end if;
  return problem;
end $$;
revoke all on function weft.quote_sign_recheck(bytea) from public;
grant execute on function weft.quote_sign_recheck(bytea) to weft_business;

-- What the customer screen shows. No identity beyond the signer's name and
-- the last four digits of the number.
create function weft.quote_sign_view(p_token_hash bytea) returns jsonb
  language plpgsql volatile security definer set search_path = '' as $$
declare
  req weft.quote_signing_requests%rowtype;
  state text;
begin
  if (weft.current_proof()).person is not null then return null; end if;
  req := weft.quote_sign_open_request(p_token_hash);
  state := weft.quote_sign_live(req);
  if state = 'missing' then return null; end if;
  if state = 'signed' then
    return pg_catalog.jsonb_build_object('state', 'signed', 'locale', req.locale,
      'order', (select r.number from weft.order_revisions r where r.company_id = req.company_id
        and r.quote_id = req.quote_id and r.revision = 1));
  end if;
  if state is not null then
    return pg_catalog.jsonb_build_object('state', 'unavailable', 'locale', req.locale);
  end if;
  return pg_catalog.jsonb_build_object('state', 'open', 'locale', req.locale,
    'document', req.document, 'text', req.consent_text, 'signer', req.signer_name,
    'last4', req.phone_last4, 'expiresAt', req.expires_at,
    'codeSent', exists (select from weft.sms_codes c where c.company_id = req.company_id
      and c.purpose = 'remote_signature' and c.target_ref = req.id::text and c.status = 'active'));
end $$;
revoke all on function weft.quote_sign_view(bytea) from public;
grant execute on function weft.quote_sign_view(bytea) to weft_business;

-- The request and the full number of its bound channel, for the server to
-- normalise and key before it sends or checks a code. Refused once anything
-- changed.
create function weft.quote_sign_channel(p_token_hash bytea) returns jsonb
  language plpgsql volatile security definer set search_path = '' as $$
declare req weft.quote_signing_requests%rowtype;
begin
  if (weft.current_proof()).person is not null then return null; end if;
  req := weft.quote_sign_open_request(p_token_hash);
  if weft.quote_sign_live(req) is not null then return null; end if;
  return (select pg_catalog.jsonb_build_object('request', req.id, 'phone', ch.value)
    from weft.contact_channels ch
   where ch.company_id = req.company_id and ch.id = req.channel_id and ch.contact_id = req.signer_id);
end $$;
revoke all on function weft.quote_sign_channel(bytea) from public;
grant execute on function weft.quote_sign_channel(bytea) to weft_business;

-- What a confirmation signs, once its code is verified: the request, its
-- quote and the salesperson whose signing session runs it.
create function weft.quote_sign_target(p_token_hash bytea) returns jsonb
  language plpgsql volatile security definer set search_path = '' as $$
declare req weft.quote_signing_requests%rowtype;
begin
  if (weft.current_proof()).person is not null then return null; end if;
  req := weft.quote_sign_open_request(p_token_hash);
  if weft.quote_sign_live(req) is not null then return null; end if;
  return pg_catalog.jsonb_build_object('request', req.id, 'quote', req.quote_id,
    'salesperson', req.salesperson);
end $$;
revoke all on function weft.quote_sign_target(bytea) from public;
grant execute on function weft.quote_sign_target(bytea) to weft_business;

-- Ask for a code. The code is bound to this request, which is bound to the
-- company, quote, revision, document digest, text, signer and number. The
-- SMS stage applies its own limits, cooldown, spend cap and attempts, and
-- refuses any proven person.
create function weft.quote_sign_send(p_token_hash bytea, p_effect_key text, p_phone_key bytea,
  p_country text, p_last4 text, p_code_digest bytea) returns jsonb
  language plpgsql volatile security definer set search_path = '' as $$
declare
  req weft.quote_signing_requests%rowtype;
  problem text;
  signer weft.contacts%rowtype;
  started jsonb;
begin
  req := weft.quote_sign_open_request(p_token_hash);
  problem := weft.quote_sign_live(req);
  if problem is not null then
    return pg_catalog.jsonb_build_object('ok', false, 'error', problem);
  end if;
  if p_phone_key is distinct from req.phone_key or p_country is distinct from req.phone_country
     or p_last4 is distinct from req.phone_last4 then
    return pg_catalog.jsonb_build_object('ok', false, 'error', 'phone');
  end if;
  select * into signer from weft.contacts where company_id = req.company_id and id = req.signer_id;
  started := weft.sms_customer_start(p_effect_key, 'quote_signature', req.id::text, signer.site_id,
    signer.id, req.phone_key, req.phone_country, req.phone_last4, p_code_digest);
  if started is null then
    return pg_catalog.jsonb_build_object('ok', false, 'error', 'actor_inactive');
  end if;
  return started;
end $$;
revoke all on function weft.quote_sign_send(bytea,text,bytea,text,text,bytea) from public;
grant execute on function weft.quote_sign_send(bytea,text,bytea,text,text,bytea) to weft_business;

-- Close a delivery started by quote_sign_send.
create function weft.quote_sign_sent(p_token_hash bytea, p_delivery uuid, p_outcome text,
  p_provider_message_id text, p_actual_cost_cents integer, p_parts integer, p_error_code text)
  returns boolean language plpgsql volatile security definer set search_path = '' as $$
declare req weft.quote_signing_requests%rowtype;
begin
  if (weft.current_proof()).person is not null then return false; end if;
  req := weft.quote_sign_open_request(p_token_hash);
  if req.id is null or not exists (select from weft.sms_deliveries d where d.company_id = req.company_id
      and d.id = p_delivery and d.target_ref = req.id::text and d.customer_requested) then
    return false;
  end if;
  return weft.sms_finish(null, p_delivery, p_outcome, p_provider_message_id, p_actual_cost_cents,
    p_parts, p_error_code);
end $$;
revoke all on function weft.quote_sign_sent(bytea,uuid,text,text,integer,integer,text) from public;
grant execute on function weft.quote_sign_sent(bytea,uuid,text,text,integer,integer,text) to weft_business;

-- Check the typed code. A retry with the code already verified for this
-- request passes again, so a lost answer gives the same single order.
create function weft.quote_sign_verify(p_token_hash bytea, p_phone_key bytea, p_code_digest bytea)
  returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  req weft.quote_signing_requests%rowtype;
  problem text;
  done weft.sms_codes%rowtype;
begin
  req := weft.quote_sign_open_request(p_token_hash);
  problem := weft.quote_sign_live(req);
  if problem = 'signed' then
    return pg_catalog.jsonb_build_object('ok', true, 'signed', true);
  end if;
  if problem is not null then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', problem);
  end if;
  if p_phone_key is distinct from req.phone_key then
    return pg_catalog.jsonb_build_object('ok', false, 'reason', 'phone');
  end if;
  select c.* into done from weft.sms_codes c
   where c.company_id = req.company_id and c.purpose = 'remote_signature'
     and c.target_ref = req.id::text and c.status = 'verified' and c.phone_key = req.phone_key
     and c.code_digest = p_code_digest and c.expires_at > pg_catalog.clock_timestamp()
     and not exists (select from weft.quote_signatures s where s.company_id = c.company_id and s.code_id = c.id);
  if found and (weft.current_proof()).person is null then
    return pg_catalog.jsonb_build_object('ok', true, 'code_id', done.id);
  end if;
  return weft.sms_code_verify('remote_signature', req.id::text, p_phone_key, p_code_digest);
end $$;
revoke all on function weft.quote_sign_verify(bytea,bytea,bytea) from public;
grant execute on function weft.quote_sign_verify(bytea,bytea,bytea) to weft_business;

-- Confirmation, under the signing proof. One transaction writes the
-- acceptance and its evidence; the order follows in the same transaction.
create function weft.quote_sign(p_call uuid, p_quote uuid, p_request uuid) returns text[]
  language plpgsql volatile security definer set search_path = '' as $$
declare
  company uuid;
  person uuid;
  proof weft.session_proofs;
  req weft.quote_signing_requests%rowtype;
  q weft.quotes%rowtype;
  problem text;
  source jsonb;
  code weft.sms_codes%rowtype;
  delivery weft.sms_deliveries%rowtype;
  signature uuid := pg_catalog.gen_random_uuid();
  kept text[];
begin
  perform weft.quote_sign_step('core.quote.signed', p_quote);
  perform weft.signing_hold();
  company := weft.team_effect(p_call, 'core.quote.signed', 'quote', p_quote);
  person := weft.require_full_person();
  proof := weft.current_proof();
  -- Sales off is a live problem below, after the locks.
  -- Same lock order as paper acceptance: the quote first, then the request.
  select * into q from weft.quotes where company_id = company and id = p_quote for update;
  select * into req from weft.quote_signing_requests
   where company_id = company and id = p_request and quote_id = p_quote for update;
  if not found or proof.signing is distinct from req.id or req.salesperson <> person
     or proof.session_id is distinct from req.session_id then
    raise exception 'signature request required' using errcode = '42501';
  end if;
  if not weft.quote_accept_allowed(p_quote) then
    raise exception 'quote access required' using errcode = '42501';
  end if;
  problem := weft.quote_sign_live(req);
  if problem is not null then
    raise exception 'signature unavailable' using errcode = 'P3931', detail = problem;
  end if;
  perform weft.quote_require_totals(q.id, q.tax_snapshot);
  source := weft.quote_print_source(p_quote) - 'status';
  if weft.quote_sign_digest(source::text) <> req.document_digest
     or weft.quote_sign_digest(req.consent_text) <> req.text_digest
     or weft.quote_sign_text(req.locale, source, req.signer_name, req.phone_last4) <> req.consent_text
     or (select k.name from weft.contacts k where k.company_id = company and k.id = req.signer_id)
        is distinct from req.signer_name then
    raise exception 'signature unavailable' using errcode = 'P3931', detail = 'changed';
  end if;
  select c.* into code from weft.sms_codes c
   where c.company_id = company and c.purpose = 'remote_signature' and c.target_ref = req.id::text
     and c.status = 'verified' and c.phone_key = req.phone_key
     and c.created_at >= req.created_at and c.expires_at > pg_catalog.clock_timestamp()
   order by c.verified_at desc limit 1 for update;
  if not found then
    raise exception 'signature unavailable' using errcode = 'P3931', detail = 'code';
  end if;
  select d.* into delivery from weft.sms_deliveries d where d.company_id = company and d.id = code.delivery_id;
  insert into weft.quote_signatures(company_id, id, quote_id, request_id, code_id, method, revision,
    number, document, document_digest, locale, consent_text, text_digest, signer_id, signer_name,
    adult_confirmed_by, phone_masked, phone_country, delivery_id, delivery_reference, code_sent_at,
    salesperson, salesperson_name)
  values (company, signature, q.id, req.id, code.id, 'sms_code', q.revision, q.number, source,
    req.document_digest, req.locale, req.consent_text, req.text_digest, req.signer_id, req.signer_name,
    req.adult_confirmed_by, '****' || req.phone_last4, req.phone_country, delivery.id,
    delivery.provider_message_id, delivery.created_at, person,
    (select u.name from weft_auth.users u where u.id = person));
  update weft.quotes set status = 'accepted', signature_id = signature, accepted_by = person,
    accepted_at = pg_catalog.clock_timestamp() where id = q.id;
  update weft.quote_signing_requests set state = 'signed', signature_id = signature where id = req.id;
  -- Only the order, the deal and the customer of this quote follow now.
  update weft.session_proofs p set signing_step = 'signed'
   where p.xact = pg_catalog.pg_current_xact_id() and p.signing = req.id and p.signing_step = 'signing';
  if not found then
    raise exception 'signature request required' using errcode = '42501';
  end if;
  kept := array[q.number, q.revision::text, signature::text, req.signer_id::text, '****' || req.phone_last4];
  update weft.team_effects e set previous = kept where e.id = p_call;
  perform weft.signing_release();
  return kept;
end $$;
revoke all on function weft.quote_sign(uuid,uuid,uuid) from public;
grant execute on function weft.quote_sign(uuid,uuid,uuid) to weft_business;

-- Ends the signing session after confirmation, cancellation or expiry.
create function weft.quote_sign_close(p_token_hash bytea) returns void
  language plpgsql volatile security definer set search_path = '' as $$
declare req weft.quote_signing_requests%rowtype;
begin
  if (weft.current_proof()).person is not null then return; end if;
  -- The same order as a confirmation: its signing session first, then the
  -- request. A confirmation that runs now ends before the screen closes.
  perform from weft_auth.sessions s join weft.quote_signing_requests r on r.id = s.signing_request
   where r.company_id = weft.require_company() and r.token_hash = p_token_hash
     for update of s;
  req := weft.quote_sign_open_request(p_token_hash);
  if req.id is null then return; end if;
  perform weft.quote_sign_end(req.company_id, array[req.id], 'cancelled');
end $$;
revoke all on function weft.quote_sign_close(bytea) from public;
grant execute on function weft.quote_sign_close(bytea) to weft_business;

-- Closes open requests whose document, text, signer or number changed.
create function weft.quote_sign_changed(p_requests uuid[]) returns void
  language plpgsql volatile set search_path = '' as $$
declare company uuid;
begin
  for company in select distinct r.company_id from weft.quote_signing_requests r
      where r.id = any(p_requests) and r.state = 'open' loop
    perform weft.quote_sign_end(company, array(select r.id from weft.quote_signing_requests r
      where r.company_id = company and r.id = any(p_requests) and r.state = 'open'
      order by r.id for update), 'changed');
  end loop;
end $$;
revoke all on function weft.quote_sign_changed(uuid[]) from public;

-- Any change to the quote or a new revision closes its open request and
-- expires its code. Confirmation checks the digest again as well.
create function weft.quote_sign_invalidate() returns trigger
  language plpgsql set search_path = '' as $$
declare target uuid;
begin
  if tg_table_name = 'quotes' then
    target := new.id;
  elsif tg_op = 'DELETE' then
    target := old.quote_id;
  else
    target := new.quote_id;
  end if;
  perform weft.quote_sign_changed(array(select r.id from weft.quote_signing_requests r
    where r.quote_id = target and r.state = 'open'));
  return null;
end $$;
revoke all on function weft.quote_sign_invalidate() from public;
create trigger quote_sign_invalidate after update on weft.quotes
  for each row when (old.* is distinct from new.* and new.signature_id is null)
  execute function weft.quote_sign_invalidate();
create trigger quote_sign_invalidate after insert or update or delete on weft.quote_lines
  for each row execute function weft.quote_sign_invalidate();

-- What else the document and the text hold: the terms and the company
-- details, the company's name and time zone, the names of the quote contact
-- and of the signer, and the chosen number. A change closes the request
-- before any further code leaves.
create function weft.quote_sign_invalidate_inputs() returns trigger
  language plpgsql security definer set search_path = '' as $$
declare row_ record;
begin
  row_ := case when tg_op = 'DELETE' then old else new end;
  if tg_table_name = 'companies' then
    perform weft.quote_sign_changed(array(select r.id from weft.quote_signing_requests r
      where r.company_id = row_.id and r.state = 'open'));
  elsif tg_table_name = 'sales_print_settings' then
    perform weft.quote_sign_changed(array(select r.id from weft.quote_signing_requests r
      where r.company_id = row_.company_id and r.state = 'open'));
  elsif tg_table_name = 'contacts' then
    perform weft.quote_sign_changed(array(select r.id from weft.quote_signing_requests r
      join weft.quotes q on q.company_id = r.company_id and q.id = r.quote_id
      where r.company_id = row_.company_id and r.state = 'open'
        and (r.signer_id = row_.id or q.contact_id = row_.id)));
  else
    perform weft.quote_sign_changed(array(select r.id from weft.quote_signing_requests r
      where r.company_id = row_.company_id and r.state = 'open' and r.channel_id = row_.id));
  end if;
  return null;
end $$;
revoke all on function weft.quote_sign_invalidate_inputs() from public;
create trigger quote_sign_invalidate after insert or update or delete on weft.sales_print_settings
  for each row execute function weft.quote_sign_invalidate_inputs();
create trigger quote_sign_invalidate after update on weft.companies
  for each row when (old.name is distinct from new.name or old.time_zone is distinct from new.time_zone)
  execute function weft.quote_sign_invalidate_inputs();
create trigger quote_sign_invalidate after update on weft.contacts
  for each row when (old.name is distinct from new.name or old.kind is distinct from new.kind)
  execute function weft.quote_sign_invalidate_inputs();
create trigger quote_sign_invalidate after update or delete on weft.contact_channels
  for each row execute function weft.quote_sign_invalidate_inputs();

-- The signing session ends with the transaction that signs, once the order
-- and what follows it are written. The request is signed: nothing proves it
-- again.
create function weft.quote_sign_done() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  update weft.quote_signing_requests set session_id = null
   where id = new.id and session_id is not null;
  delete from weft_auth.sessions where signing_request = new.id;
  update weft.sms_codes set status = 'expired'
   where company_id = new.company_id and purpose = 'remote_signature' and status = 'active'
     and target_ref = new.id::text;
  return null;
end $$;
revoke all on function weft.quote_sign_done() from public;
create constraint trigger quote_sign_done after update on weft.quote_signing_requests
  deferrable initially deferred
  for each row when (old.state = 'open' and new.state = 'signed')
  execute function weft.quote_sign_done();

-- The evidence and the document as signed, for those who may read the quote.
create function weft.quote_signature_for(p_quote uuid) returns jsonb
  language plpgsql stable security definer set search_path = '' as $$
declare
  doc weft.quotes%rowtype;
  s weft.quote_signatures%rowtype;
begin
  doc := weft.quote_print_quote(weft.require_full_person(), p_quote);
  if doc.signature_id is null then return null; end if;
  select * into s from weft.quote_signatures where company_id = doc.company_id and id = doc.signature_id;
  return pg_catalog.jsonb_build_object('id', s.id, 'method', s.method, 'revision', s.revision,
    'number', s.number, 'document', s.document, 'documentDigest', pg_catalog.encode(s.document_digest, 'hex'),
    'locale', s.locale, 'text', s.consent_text, 'textDigest', pg_catalog.encode(s.text_digest, 'hex'),
    'signer', s.signer_name,
    'adultConfirmedBy', (select u.name from weft_auth.users u where u.id = s.adult_confirmed_by),
    'phone', s.phone_masked, 'deliveryId', s.delivery_id, 'deliveryReference', s.delivery_reference,
    'codeSentAt', s.code_sent_at, 'salesperson', s.salesperson_name, 'signedAt', s.signed_at);
exception when sqlstate 'P0002' then return null;
end $$;
revoke all on function weft.quote_signature_for(uuid) from public;
grant execute on function weft.quote_signature_for(uuid) to weft_business;

-- S90 follow-up. The customer functions are security definers, as the staff
-- entry points are, and refuse any proven person. 0116 revokes them, and
-- sms_reserve, from PUBLIC, and no migration grants them to an application
-- role: the signing functions above reach them for one bound request only.
alter function weft.sms_customer_start(text,text,text,uuid,uuid,bytea,text,text,bytea) security definer;

-- A customer code goes to the number the salesperson chose, so a contact
-- with several numbers is no longer ambiguous for it. Staff notices keep
-- refusing such a contact.
create or replace function weft.sms_recipient(cid uuid, site uuid, viewer uuid) returns text
language sql set search_path='' as $$
  select (select ch.value from weft.contacts c join weft.contact_channels ch
    on ch.company_id=c.company_id and ch.contact_id=c.id and ch.kind='phone'
    where c.company_id=weft.require_company() and c.id=cid and c.site_id=site
      and c.erased_at is null and c.merged_into is null
      and (viewer is null or (site=any(weft.person_sites(viewer))
        and array['phone'] <@ weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)))
    and (viewer is null or not exists (select from weft.contact_channels other where other.company_id=c.company_id
      and other.contact_id=c.id and other.kind='phone' and other.id<>ch.id))
    order by ch.created_at, ch.id limit 1
    for share of c,ch)
$$;

-- Person rights: export the evidence of a signer; a signature is a
-- contractual document, so it holds erasure for a privacy review.
do $migration$
declare definition text; needle text;
begin
  definition := pg_get_functiondef('weft.person_request(uuid,text)'::regprocedure);
  needle := $find$'mailOppositions',array($find$;
  if array_length(string_to_array(definition,needle),1) <> 2 then raise exception 'missing export point'; end if;
  execute replace(definition, needle, $add$'quoteSignatures',array(
    select jsonb_build_object(
      'id', s.id,
      'method', s.method,
      'number', s.number,
      'revision', s.revision,
      'signer', s.signer_name,
      'phone', s.phone_masked,
      'text', s.consent_text,
      'signedAt', s.signed_at
    )
    from weft.quote_signatures s
    where s.company_id = tenant
      and s.signer_id = any(visible)
    order by s.signed_at, s.id),
    $add$ || needle);

  definition := pg_get_functiondef('weft.rights_modules(uuid)'::regprocedure);
  needle := $find$union all select 'afterSales'$find$;
  if array_length(string_to_array(definition,needle),1) <> 2 then raise exception 'missing hold point'; end if;
  execute replace(definition, needle,
    $add$union all select 'quoteSignatures' from weft.quote_signatures where signer_id=$1
    $add$ || needle);

  definition := pg_get_functiondef('weft.erase_subject(uuid)'::regprocedure);
  needle := 'perform weft.erase_calendar(p_subject);';
  if array_length(string_to_array(definition,needle),1) <> 2 then raise exception 'missing erasure point'; end if;
  execute replace(definition, needle, needle || $add$
    perform weft.quote_sign_end(tenant, array(select r.id from weft.quote_signing_requests r
      where r.company_id = tenant and r.state = 'open' and (r.signer_id = p_subject
        or r.quote_id in (select q.id from weft.quotes q where q.company_id = tenant and q.contact_id = p_subject))
      order by r.id), 'erased');
    perform weft.quote_sign_sweep();
    delete from weft.quote_signing_requests r
      where r.company_id = tenant and r.state <> 'signed' and r.signer_id = p_subject;
  $add$);
end $migration$;

-- Run with the tenant retention pass, as SMS does.
create function weft.quote_sign_retention() returns trigger language plpgsql set search_path='' as $$
begin
  perform weft.quote_sign_sweep(new.company_id);
  return null;
end $$;
revoke all on function weft.quote_sign_retention() from public;
create trigger quote_sign_retention after update of next_pass on weft.audit_retention
  for each row execute function weft.quote_sign_retention();
