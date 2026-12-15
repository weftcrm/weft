-- SPDX-License-Identifier: AGPL-3.0-only
-- S39. The signed sheet belongs to the revision. Its bytes live in S23.
alter table weft.quotes drop constraint quotes_status,
  add constraint quotes_status check (status in ('draft','superseded','cancelled','accepted')),
  add column signed_upload uuid,
  add column signed_sha256 bytea,
  add column signed_size bigint,
  add column signed_type text,
  add column accepted_by uuid references weft_auth.users(id),
  add column accepted_at timestamptz,
  add constraint quotes_signed check (
    case when status = 'accepted' then
      signed_upload is not null and signed_sha256 is not null and pg_catalog.octet_length(signed_sha256) = 32
      and signed_size is not null and signed_size between 1 and 8388608
      and signed_type is not null and signed_type in ('application/pdf','image/jpeg','image/png')
      and accepted_by is not null and accepted_at is not null
    else
      signed_upload is null and signed_sha256 is null and signed_size is null and signed_type is null
      and accepted_by is null and accepted_at is null
    end
  );
create index quotes_signed_hash on weft.quotes(company_id, signed_sha256)
  where signed_sha256 is not null;

create function weft.quote_fixed() returns trigger
  language plpgsql set search_path = ''
  as $$
  begin
    if old.status = 'accepted' then
      raise exception 'an accepted quote is fixed' using errcode = '22023';
    end if;
    if tg_op = 'UPDATE' and new.status = 'accepted' then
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
revoke all on function weft.quote_fixed() from public;
create trigger quote_fixed before update or delete on weft.quotes
  for each row execute function weft.quote_fixed();

-- Lock both parents when a line moves. A concurrent acceptance wins or
-- waits for the edit, including direct writes outside the action functions.
drop trigger quote_lines_open on weft.quote_lines;
create or replace function weft.quote_lines_open() returns trigger
  language plpgsql set search_path = ''
  as $$
  declare
    state text;
  begin
    for state in select q.status from weft.quotes q
      where q.id in (old.quote_id, new.quote_id) order by q.id for update
    loop
      if state <> 'draft' then
        raise exception 'only the current draft revision of a quote changes' using errcode = '22023';
      end if;
    end loop;
    return case when tg_op = 'DELETE' then old else new end;
  end
  $$;
create trigger quote_lines_open before insert or update or delete on weft.quote_lines
  for each row execute function weft.quote_lines_open();

-- Only the runtime can issue an upload receipt. Bind the single-use
-- receipt to this revision and uploader, separately from contact uploads.
alter table weft.file_uploads add column signed_quote uuid, add column uploader uuid,
  add column sheet_ready boolean not null default false;
create index file_uploads_signed_hash on weft.file_uploads(company_id, sha256)
  where signed_quote is not null;
create function weft.quote_sheet_store(p_upload uuid, p_quote uuid, p_person uuid,
  p_sha256 bytea, p_size bigint, p_type text) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  begin
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(weft.require_company()::text || pg_catalog.encode(p_sha256, 'hex'))::bigint
    );
    perform weft.file_upload_store(p_upload, p_sha256, p_size, p_type);
    update weft.file_uploads set signed_quote = p_quote, uploader = p_person where id = p_upload;
  end
  $$;
revoke all on function weft.quote_sheet_store(uuid,uuid,uuid,bytea,bigint,text) from public;
grant execute on function weft.quote_sheet_store(uuid,uuid,uuid,bytea,bigint,text) to weft_runtime;

-- Mark ready in the transaction that holds the bytes through publication
-- and verification. A crash rolls back readiness and leaves a reapable row.
create function weft.quote_sheet_hold(p_upload uuid) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    hash bytea;
  begin
    update weft.file_uploads u set sheet_ready = true
      where u.company_id = company and u.id = p_upload and u.signed_quote is not null
      returning u.sha256 into hash;
    if not found then
      raise exception 'missing signed sheet reservation' using errcode = '22023';
    end if;
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(company::text || pg_catalog.encode(hash, 'hex'))::bigint
    );
  end
  $$;
revoke all on function weft.quote_sheet_hold(uuid) from public;
grant execute on function weft.quote_sheet_hold(uuid) to weft_runtime;

-- Dropped, expired or consumed receipts release their temporary hold.
-- The sweeper rechecks every live reference under the hash lock.
create function weft.quote_sheet_release() returns trigger
  language plpgsql set search_path = ''
  as $$
  begin
    insert into weft.file_byte_drops(company_id, sha256) values(old.company_id, old.sha256)
      on conflict (company_id, sha256) do nothing;
    return old;
  end
  $$;
revoke all on function weft.quote_sheet_release() from public;
create trigger quote_sheet_release after delete on weft.file_uploads
  for each row when (old.signed_quote is not null) execute function weft.quote_sheet_release();

insert into weft_meta.actions
  (action_id, action_version, target_kind, allow_system, keep_days, grant_resource,
   grant_operation, grant_fields, changes_team)
values ('core.quote.accepted', 1, 'quote', '{}', 365, 'quote', 'update', '{lines}', true);

create function weft.quote_accept(p_call uuid, p_quote uuid, p_upload uuid) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.team_effect(p_call, 'core.quote.accepted', 'quote', p_quote);
    person uuid := weft.require_full_person();
    draft weft.quotes%rowtype;
    sheet weft.file_uploads%rowtype;
    kept text[];
  begin
    if not weft.quote_sales_on() then
      raise exception 'Sales is off' using errcode = '55000';
    end if;
    perform weft.disk_admits('upload');
    -- Same lock as quote_revise, quote_cancel and line edits. Check state after waiting.
    select q.* into draft from weft.quotes q where q.id = p_quote for update;
    if not found or not exists (
      select from weft.contacts c where c.id = draft.contact_id and c.merged_into is null
        and weft.grant_covers(person,'quote','update','{lines}',draft.id,array[c.site_id],c.assignee)
        and weft.grant_covers(person,'quote','read','{title,lines}',draft.id,array[c.site_id],c.assignee)
    ) then
      raise exception 'quote access required' using errcode = '42501';
    end if;
    if draft.status <> 'draft' then
      raise exception 'only a draft can be accepted' using errcode = '22023';
    end if;
    select u.* into sheet from weft.file_uploads u
      where u.company_id = company and u.id = p_upload and u.sheet_ready
        and u.signed_quote = draft.id and u.uploader = person for update;
    if not found then
      raise exception 'a signed sheet is required' using errcode = '22023';
    end if;
    update weft.quotes set status = 'accepted', signed_upload = sheet.id,
      signed_sha256 = sheet.sha256,
      signed_size = sheet.byte_size, signed_type = sheet.media_type,
      accepted_by = person, accepted_at = pg_catalog.clock_timestamp() where id = draft.id;
    kept := array[draft.number, draft.revision::text, sheet.id::text,
      pg_catalog.encode(sheet.sha256, 'hex'), sheet.byte_size::text, sheet.media_type];
    update weft.team_effects e set previous = kept where e.id = p_call;
    return kept;
  end
  $$;
revoke all on function weft.quote_accept(uuid,uuid,uuid) from public;
grant execute on function weft.quote_accept(uuid,uuid,uuid) to weft_business;

create function weft.quote_sheet_for(p_quote uuid)
  returns table (sha256 bytea, byte_size bigint, media_type text)
  language plpgsql stable security definer set search_path = ''
  as $$
  declare
    doc weft.quotes%rowtype;
  begin
    doc := weft.quote_print_quote(weft.require_full_person(), p_quote);
    if doc.status = 'accepted' then
      return query select doc.signed_sha256, doc.signed_size, doc.signed_type;
    end if;
  exception when sqlstate 'P0002' then return;
  end
  $$;
revoke all on function weft.quote_sheet_for(uuid) from public;
grant execute on function weft.quote_sheet_for(uuid) to weft_business;

-- A print started on a draft cannot be published after acceptance.
alter function weft.quote_print_publish(uuid,uuid,uuid) rename to quote_print_publish_open;
revoke all on function weft.quote_print_publish_open(uuid,uuid,uuid) from weft_business;
create function weft.quote_print_publish(p_call uuid, p_quote uuid, p_print uuid) returns text[]
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    state text;
  begin
    perform weft.lock_team(weft.require_company());
    perform weft.quote_print_quote(weft.require_full_person(), p_quote);
    select q.status into state from weft.quotes q where q.id = p_quote for update;
    if state = 'accepted' then
      raise exception 'an accepted quote is never regenerated' using errcode = '22023';
    end if;
    return weft.quote_print_publish_open(p_call, p_quote, p_print);
  end
  $$;
revoke all on function weft.quote_print_publish(uuid,uuid,uuid) from public;
grant execute on function weft.quote_print_publish(uuid,uuid,uuid) to weft_business;

create or replace function weft.file_drop_hold(p_sha256 bytea) returns boolean
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
  begin
    if p_sha256 is null or pg_catalog.octet_length(p_sha256) <> 32 then
      return false;
    end if;
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(company::text || pg_catalog.encode(p_sha256, 'hex'))::bigint
    );
    if not exists (select from weft.file_byte_drops d where d.sha256 = p_sha256) then
      return false;
    end if;
    if exists (select from weft.files f where f.sha256 = p_sha256)
       or exists (select from weft.file_uploads u where u.signed_quote is not null and u.sha256 = p_sha256)
       or exists (select from weft.quotes q where q.signed_sha256 = p_sha256)
       or exists (select from weft.quote_prints p where p.sha256 = p_sha256) then
      delete from weft.file_byte_drops d where d.sha256 = p_sha256;
      return false;
    end if;
    return true;
  end
  $$;
