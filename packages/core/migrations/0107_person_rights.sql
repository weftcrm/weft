-- SPDX-License-Identifier: AGPL-3.0-only
-- Replicate only opaque identities and operation codes. No filenames, purposes,
-- free text or copies of consent evidence belong in the recovery journal.
create table weft.person_rights (
  company_id uuid not null references weft.companies(id),
  id uuid primary key default gen_random_uuid(),
  ordinal bigint not null check (ordinal>0),
  operation smallint not null check (operation in (1,2,3,4,5)),
  subject_id uuid not null,
  unique(company_id,id), unique(company_id,ordinal)
);
alter table weft.person_rights enable row level security;
alter table weft.person_rights force row level security;
create policy rights_read on weft.person_rights for select using(company_id=weft.current_company_id());
create policy rights_append on weft.person_rights for insert with check(company_id=weft.current_company_id());

create function weft.rights_append(op integer,subject uuid) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company();
begin
  perform weft.lock_team(tenant);
  insert into weft.person_rights(company_id,ordinal,operation,subject_id)
    select tenant,coalesce(max(ordinal),0)+1,op,subject from weft.person_rights where company_id=tenant;
end $$;
revoke all on function weft.rights_append(integer,uuid) from public;

create function weft.asset_immutable() returns trigger language plpgsql set search_path='' as $$
begin
  if (new.company_id,new.id,new.original,new.fingerprint,new.purpose,new.media_type,new.display_name,new.received_at)
    is distinct from (old.company_id,old.id,old.original,old.fingerprint,old.purpose,old.media_type,old.display_name,old.received_at)
    or (old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at)
  then raise exception 'immutable original'; end if;
  return new;
end $$;
revoke all on function weft.asset_immutable() from public;
create trigger immutable_original before update of company_id,id,original,fingerprint,purpose,media_type,display_name,received_at,revoked_at
  on weft.private_assets for each row execute function weft.asset_immutable();

create or replace function weft.subject_asset_visible(p_asset uuid) returns boolean
language plpgsql stable set search_path='' as $$
declare viewer uuid:=weft.require_web_credential();
begin
  if exists (
    select from weft.conversation_attachments x
    join weft.conversation_messages m on (m.company_id,m.id)=(x.company_id,x.message_id)
    join weft.conversation_threads t on (t.company_id,t.id)=(m.company_id,m.thread_id)
    where x.company_id=weft.require_company() and x.id=p_asset
      and (weft.conversations_enabled() and weft.conversation_thread_visible(viewer,t)
        and weft.conversation_message_visible(viewer,t.contact_id,m.id)) is not true
  ) then return false; end if;
  return (with recursive path(subject,id) as (
    select subject_id,subject_id from weft.record_subjects
      where company_id=weft.require_company() and kind='asset' and record_id=p_asset
    union
    select p.subject,c.merged_into from path p join weft.contacts c on c.id=p.id
      where c.company_id=weft.require_company() and c.merged_into is not null
  )
  select bool_and((c.site_id=any(weft.person_sites(viewer)) and
    (c.merged_into is not null or (c.assignee=viewer and
      'files'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))))
    and (a.purpose='operational' or weft.valid_evidence(p.subject,a.consent_purpose,a.bindings->p.subject::text))) is true)
    and bool_or(c.merged_into is null)
    from path p join weft.contacts c on c.id=p.id join weft.private_assets a on a.company_id=c.company_id
    where a.company_id=weft.require_company() and a.id=p_asset and a.revoked_at is null) is true;
end $$;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
select 'core.asset.'||op,1,'contact','{}',null,'contact','read','{files}',false
  from unnest(array['linked','downloaded','revoked']) op;

create function weft.asset_trace(item uuid,op text) returns void
language plpgsql set search_path='' as $$
declare viewer uuid:=weft.require_web_credential(); subject uuid; fact uuid;
begin
  for subject in with recursive path(id) as (
    select subject_id from weft.record_subjects where company_id=weft.require_company() and kind='asset' and record_id=item
    union select c.merged_into from path p join weft.contacts c on c.id=p.id where c.merged_into is not null
  ) select c.id from path p join weft.contacts c on c.id=p.id where c.merged_into is null loop
    fact:=gen_random_uuid();
    perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.asset.'||op,1,
      'contact',subject,'asset',30);
    perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.asset.'||op,1,
      'contact',subject,null);
    perform weft.close_attempt_row(fact);
  end loop;
end $$;
revoke all on function weft.asset_trace(uuid,text) from public;
create or replace function weft.asset_link(p_asset uuid,p_hash bytea,p_seconds integer) returns boolean
language plpgsql volatile security definer set search_path='' as $$
begin
  perform weft.lock_team(weft.require_company());
  if p_hash is null or (p_seconds between 1 and 604800) is not true
    or weft.asset_visible(p_asset) is not true then return false; end if;
  update weft.private_assets set link_hash=p_hash,expires_at=clock_timestamp()+make_interval(secs=>p_seconds)
    where company_id=weft.require_company() and id=p_asset and revoked_at is null;

  if found then
    perform weft.asset_trace(p_asset,'linked');
    return true;
  end if;
  return false;
end $$;

create or replace function weft.asset_revoke(p_asset uuid) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform weft.require_web_credential();
  perform weft.import_require_owner();
  perform weft.lock_team(weft.require_company());
  if not weft.asset_visible(p_asset) then return false; end if;
  update weft.private_assets set revoked_at=clock_timestamp(),link_hash=null,expires_at=null
    where company_id=weft.require_company() and id=p_asset and revoked_at is null;

  if found then
    perform weft.asset_trace(p_asset,'revoked');
    perform weft.rights_append(2,p_asset);
    return true;
  end if;
  return false;
end $$;

create or replace function weft.asset_download(p_asset uuid,p_hash bytea)
returns table(display_name text,media_type text,original bytea,fingerprint bytea)
language plpgsql volatile security definer set search_path = '' as $$
begin
  if weft.asset_visible(p_asset) is not true then return; end if;
  return query select a.display_name,a.media_type,a.original,a.fingerprint from weft.private_assets a
    where a.company_id=weft.require_company() and a.id=p_asset and a.revoked_at is null
      and a.link_hash=p_hash and a.expires_at>clock_timestamp();
  if found then
    perform weft.asset_trace(p_asset,'downloaded');
  end if;
end $$;

create or replace function weft.asset_chunk(p_asset uuid,p_hash bytea,p_offset integer)
returns table(display_name text,media_type text,byte_size integer,chunk bytea)
language plpgsql volatile security definer set search_path='' as $$
begin
  if weft.asset_authorized(p_asset,p_hash) is not true then return; end if;
  return query select a.display_name,a.media_type,octet_length(a.original),
    substr(a.original,coalesce(p_offset,0)+1,65536) from weft.private_assets a
    where a.company_id=weft.require_company() and a.id=p_asset and a.link_hash=p_hash
      and a.revoked_at is null and a.expires_at>clock_timestamp()
      and coalesce(p_offset,0) between 0 and octet_length(a.original)-1
      and (p_offset is not null or sha256(a.original)=a.fingerprint);
  if found and p_offset is null then
    perform weft.asset_trace(p_asset,'downloaded');
  end if;
end $$;

create function weft.rotate_merged_assets() returns trigger language plpgsql security definer set search_path='' as $$
begin
  update weft.private_assets a set link_hash=null,expires_at=null where a.company_id=new.company_id
    and a.link_hash is not null and exists(with recursive chain(id) as (
      select new.id union select c.id from weft.contacts c join chain x on c.merged_into=x.id
    ) select from weft.record_subjects s join chain x on x.id=s.subject_id
      where s.company_id=a.company_id and s.kind='asset' and s.record_id=a.id);
  return new;
end $$;
revoke all on function weft.rotate_merged_assets() from public;
create trigger rotate_merged_assets after update of merged_into on weft.contacts
  for each row when (new.merged_into is distinct from old.merged_into) execute function weft.rotate_merged_assets();

-- Shared and detached links are holds, never permission to disclose the other party.
create function weft.rights_shared(p_subject uuid,k text,item uuid) returns boolean
language sql stable set search_path='' as $$
  select exists(select from weft.record_subjects s where s.company_id=weft.require_company()
    and s.kind=k and s.record_id=item and (s.subject_id<>p_subject or s.ended_at is not null))
$$;
revoke all on function weft.rights_shared(uuid,text,uuid) from public;

-- Both entry points can pin a contact before the first guarded write.
-- Acquire the team lock at entry, before session, rule or contact rows.
create or replace function weft.automation_change(op text, definition jsonb, rule_id uuid,
  expected uuid, assignee uuid) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare
  person uuid;
  r weft.automation_rules;
  prior uuid;
  start_at timestamptz := pg_catalog.clock_timestamp();
begin
  perform weft.lock_team(weft.require_company());
  person := weft.automation_owner();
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
    if op='create' or r.paused then
      perform from weft.contacts where id=r.contact_id for share;
      if r.trigger_ref='core.contact.activity_completed@1' then
        select coalesce(pg_catalog.max(seq),0) into r.last_seq
          from weft.activity_completion_events
         where company_id=r.company_id and weft.conversation_contact(contact_id)=r.contact_id;
      else
        select coalesce(pg_catalog.max(seq),0) into r.last_seq
          from weft.contact_status_changes where contact_id=r.contact_id;
      end if;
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

create or replace function weft.import_apply_contact(
  p_call uuid,
  p_session uuid,
  p_token_hash bytea,
  p_source_table text,
  p_source_key text,
  p_transform_version integer,
  p_fingerprint bytea,
  p_batch_key text,
  p_target_id uuid,
  p_kind text,
  p_name text,
  p_source text,
  p_address text,
  p_site uuid,
  p_assignee uuid,
  p_created_by uuid,
  p_created_at timestamptz,
  p_email text,
  p_phone text,
  p_status_id uuid default null
) returns jsonb
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    sess weft.import_sessions%rowtype;
    existing weft.import_records%rowtype;
    target_contact weft.contacts%rowtype;
    has_local_edits boolean;
    receipt_id uuid;
  begin
    perform weft.lock_team(company);
    sess := weft.import_require_open_session(p_session, p_token_hash, 'contacts', p_batch_key);

    if p_status_id is not null and not exists (
      select from weft.contact_statuses where company_id = company and id = p_status_id
    ) then
      raise exception 'import_invalid_status' using errcode = '22023';
    end if;
    if not exists (select from weft.sites s where s.company_id = company and s.id = p_site) then
      raise exception 'import_invalid_site' using errcode = '22023';
    end if;
    if not weft.import_person_in_company(company, p_assignee, p_site) then
      raise exception 'import_invalid_assignee' using errcode = '22023';
    end if;
    if not weft.import_person_in_company(company, p_created_by, null) then
      raise exception 'import_invalid_author' using errcode = '22023';
    end if;

    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'weft.import_contact:' || company::text || ':' || sess.source || ':'
          || p_source_table || ':' || p_source_key,
        0
      )
    );

    select r.* into existing
      from weft.import_records r
     where r.company_id = company
       and r.source = sess.source
       and r.source_table = p_source_table
       and r.source_key = p_source_key
     for update;

    if existing.id is not null then
      if existing.target_kind <> 'contact' then
        raise exception 'import_target_kind_mismatch' using errcode = '22023';
      end if;
      if p_transform_version < existing.transform_version then
        raise exception 'import_version_downgrade' using errcode = '22023';
      end if;
      if existing.fingerprint = p_fingerprint
         and existing.transform_version = p_transform_version
         and existing.outcome in ('applied', 'updated') then
        raise exception 'import_already_applied' using errcode = 'P0005';
      end if;

      select c.* into target_contact
        from weft.contacts c
       where c.company_id = company and c.id = existing.target_id
       for update;

      has_local_edits := exists (
        select from weft.audit_facts f
         where f.company_id = company
           and f.target_kind = 'contact'
           and f.target_id = existing.target_id
           and f.outcome = 'succeeded'
           and f.action_id not in ('core.contact.imported', 'core.contact.import_conflict')
           and f.occurred_at >= existing.first_imported_at
      );

      if target_contact.id is null or target_contact.merged_into is not null or has_local_edits then
        if existing.outcome = 'conflict' then
          raise exception 'import_conflict_recorded' using errcode = 'P0006';
        end if;
        raise exception 'import_conflict' using errcode = 'P0004';
      end if;

      update weft.contacts
         set status_id = coalesce(p_status_id, status_id),
             kind = p_kind,
             name = p_name,
             source = p_source,
             address = p_address,
             site_id = p_site,
             assignee = p_assignee
       where company_id = company and id = existing.target_id;

      delete from weft.contact_channels
       where company_id = company and contact_id = existing.target_id and kind = 'email';
      if p_email is not null then
        insert into weft.contact_channels (company_id, contact_id, kind, value)
        values (company, existing.target_id, 'email', p_email);
      end if;

      delete from weft.contact_channels
       where company_id = company and contact_id = existing.target_id and kind = 'phone';
      if p_phone is not null then
        insert into weft.contact_channels (company_id, contact_id, kind, value)
        values (company, existing.target_id, 'phone', p_phone);
      end if;

      update weft.import_records
         set session_id = sess.id,
             transform_version = p_transform_version,
             fingerprint = p_fingerprint,
             outcome = 'updated',
             batch_key = p_batch_key,
             last_fact_id = p_call,
             original_author = p_created_by,
             original_created_at = coalesce(p_created_at, original_created_at),
             updated_at = now()
       where company_id = company and id = existing.id;

      return jsonb_build_object(
        'outcome', 'updated',
        'targetId', existing.target_id,
        'receiptId', existing.id
      );
    end if;

    insert into weft.contacts
      (company_id, id, kind, name, source, address, site_id, assignee, created_by, created_at, status_id)
    values (
      company, p_target_id, p_kind, p_name, p_source, p_address,
      p_site, p_assignee, p_created_by, coalesce(p_created_at, now()), p_status_id
    );

    if p_email is not null then
      insert into weft.contact_channels (company_id, contact_id, kind, value)
      values (company, p_target_id, 'email', p_email)
      on conflict (company_id, contact_id, kind, value) do nothing;
    end if;
    if p_phone is not null then
      insert into weft.contact_channels (company_id, contact_id, kind, value)
      values (company, p_target_id, 'phone', p_phone)
      on conflict (company_id, contact_id, kind, value) do nothing;
    end if;

    insert into weft.import_records (
      company_id, session_id, source, source_table, source_key,
      transform_version, fingerprint, target_kind, target_id,
      outcome, batch_key, last_fact_id, original_author, original_created_at
    ) values (
      company, sess.id, sess.source, p_source_table, p_source_key,
      p_transform_version, p_fingerprint, 'contact', p_target_id,
      'applied', p_batch_key, p_call, p_created_by, coalesce(p_created_at, now())
    )
    returning id into receipt_id;

    return jsonb_build_object(
      'outcome', 'applied',
      'targetId', p_target_id,
      'receiptId', receipt_id
    );
  end
  $$;

-- An erased identity remains only as a foreign-key anchor. Take the team
-- lock before any row locks, including on the write side of a merge.
-- Expiring audit facts cascades to task_changes, whose DELETE now takes
-- the team lock. Acquire it before the retention cursor and audit rows.
create or replace function weft.sweep_audit_retention() returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    cutoff timestamptz := statement_timestamp();
    expired uuid[];
    linked uuid[];
  begin
    perform weft.lock_team(weft.require_company());
    insert into weft.audit_retention (company_id) values (company) on conflict (company_id) do nothing;
    perform from weft.audit_retention r
     where r.company_id = company and r.next_pass <= cutoff for update skip locked;
    if not found then return 0; end if;
    expired := array(
      select f.id from weft.audit_facts f
      where f.company_id = company and f.retain_until <= cutoff
        and not exists (
          select from weft.action_attempts a
          where a.company_id = company and a.id = f.id and a.state = 'pending'
        )
      order by f.retain_until, f.id limit 100
    );
    with kept as (
      update weft.team_effects e
         set actor_kind = null, actor_name = null, via = null, action_id = null,
             action_version = null, target_kind = null, target_id = null, previous = null
       where e.company_id = company and e.id = any(expired) and e.recorded
         and (exists (select from weft.contact_status_changes s
                      where s.company_id = company and s.call_id = e.id)
           or exists (select from weft.contact_merges m
                      where m.company_id = company and (m.id = e.id or m.undo_call = e.id)))
      returning e.id
    )
    select coalesce(array_agg(id), '{}') into linked from kept;
    delete from weft.team_effects e where e.company_id = company and e.id = any(expired)
      and e.recorded and not (e.id = any(linked));
    delete from weft_auth.audited_writes w where w.company_id = company and w.call_id = any(expired);
    delete from weft.action_attempts a where a.company_id = company and a.id = any(expired)
      and a.state = 'reconciled';
    delete from weft.quote_line_facts f where f.company_id = company and f.id = any(expired);
    delete from weft.audit_facts f where f.company_id = company and f.id = any(expired);
    if cardinality(expired) < 100 then
      update weft.audit_retention r set next_pass =
        (((cutoff at time zone c.time_zone)::date + 1)::timestamp at time zone c.time_zone)
        from weft.companies c where r.company_id = company and c.id = company;
    end if;
    return cardinality(expired);
  end
  $$;

-- Lock before the first row or object lock in each maintenance transaction.
-- A file sweep starts with pruning. A draft can be abandoned after a publish hold.
create or replace function weft.sweep_plugins() returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    plugin weft.plugins%rowtype;
    removed integer := 0;
  begin
    perform weft.lock_team(weft.require_company());
    -- Work and retain already call this entry point. Keep its installation count.
    with expired as materialized (
      select c.id from weft.plugin_contexts c
       where c.company_id = weft.require_company()
         and c.expires_at <= pg_catalog.statement_timestamp()
       order by c.expires_at, c.id limit 100 for update skip locked
    )
    delete from weft.plugin_contexts c using expired where c.id = expired.id;
    for plugin in
      select p.* from weft.plugins p
       where p.company_id = weft.require_company()
         and p.state = 'uninstalled_retained' and p.retain_until < pg_catalog.statement_timestamp()
       order by p.retain_until, p.id limit 100 for update skip locked
    loop
      perform weft.plugin_purge(plugin, null);
      removed := removed + 1;
    end loop;
    return removed;
  end
  $$;

create or replace function weft.file_prune_uploads(p_limit integer) returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    batch integer := least(greatest(coalesce(p_limit, 100), 1), 100);
    removed integer;
  begin
    perform weft.lock_team(weft.require_company());
    delete from weft.file_uploads u
     where u.id in (
       select old.id
         from weft.file_uploads old
        where old.created_at <= pg_catalog.clock_timestamp() - interval '1 hour'
        order by old.created_at, old.id
        limit batch
     );
    get diagnostics removed = row_count;
    return removed;
  end
  $$;

create or replace function weft.file_prune_capabilities(p_limit integer) returns integer
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    batch integer := least(greatest(coalesce(p_limit, 100), 1), 100);
    removed integer;
  begin
    perform weft.lock_team(weft.require_company());
    delete from weft.file_capabilities cap
     where cap.id in (
       select old.id
         from weft.file_capabilities old
        where old.revoked_at is not null
           or old.expires_at <= pg_catalog.clock_timestamp()
        order by old.id
        limit batch
     );
    get diagnostics removed = row_count;
    return removed;
  end
  $$;

create or replace function weft.file_reap(p_limit integer) returns setof bytea
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    batch integer := least(greatest(coalesce(p_limit, 100), 1), 100);
    company uuid := weft.require_company();
    doomed uuid;
    hash bytea;
    hashes bytea[] := '{}';
  begin
    perform weft.lock_team(weft.require_company());
    for doomed in
      select f.id
        from weft.files f
       where f.removed_at is not null
         and f.retain_until <= pg_catalog.clock_timestamp()
       order by f.retain_until, f.id
       limit batch
       for update of f
    loop
      begin
        delete from weft.file_capabilities cap
         where cap.company_id = company
           and cap.file_id = doomed;
        delete from weft.files f
         where f.company_id = company
           and f.id = doomed
        returning f.sha256 into hash;
        if hash is not null then
          hashes := hashes || hash;
        end if;
      exception
        when foreign_key_violation then
          null;
      end;
    end loop;
    return query
      insert into weft.file_byte_drops (company_id, sha256)
      select company, h.sha256
        from pg_catalog.unnest(hashes) as h(sha256)
       where h.sha256 is not null
         and not exists (
           select from weft.files f where f.sha256 = h.sha256
         )
      on conflict (company_id, sha256) do nothing
      returning sha256;
  end
  $$;

create or replace function weft.file_publish_hold(p_file uuid) returns text
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    hash bytea;
  begin
    perform weft.lock_team(weft.require_company());
    select f.sha256 into hash
      from weft.files f
     where f.company_id = company and f.id = p_file;
    if not found then return null; end if;
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(company::text || pg_catalog.encode(hash, 'hex'))::bigint
    );
    return (
      select case when f.published_at is not null then 'published' else 'pending' end
        from weft.files f
       where f.company_id = company and f.id = p_file and f.removed_at is null
    );
  end
  $$;

create or replace function weft.file_publish(p_file uuid) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    item weft.files%rowtype;
  begin
    perform weft.lock_team(weft.require_company());
    if p_file is null then
      raise exception 'file' using errcode = '22023';
    end if;
    select f.* into item
      from weft.files f
     where f.company_id = company
       and f.id = p_file;
    if not found or item.published_at is not null or item.removed_at is not null then
      return;
    end if;
    perform weft.file_lock_quota(company, item.contact_id);
    perform weft.file_check_quota(company, item.contact_id);
    update weft.files f
       set published_at = pg_catalog.clock_timestamp()
     where f.company_id = company
       and f.id = p_file
       and f.published_at is null
       and f.removed_at is null;
  end
  $$;

create or replace function weft.file_abandon(p_file uuid) returns void
  language plpgsql volatile security definer set search_path = ''
  as $$
  declare
    company uuid := weft.require_company();
    item weft.files%rowtype;
  begin
    perform weft.lock_team(weft.require_company());
    if weft.file_publish_hold(p_file) is distinct from 'pending' then return; end if;
    select f.* into item
      from weft.files f
     where f.company_id = company and f.id = p_file
       and f.published_at is null and f.removed_at is null
     for update;
    if not found then return; end if;

    -- A pending attachment has no usable links and no history entry.
    delete from weft.audit_facts f where f.company_id = company and f.id = item.attach_call;
    delete from weft.team_effects e where e.company_id = company and e.id = item.attach_call;
    delete from weft.action_attempts a where a.company_id = company and a.id = item.attach_call;
    delete from weft.files f where f.company_id = company and f.id = item.id;

    insert into weft.file_byte_drops (company_id, sha256)
    values (company, item.sha256)
    on conflict (company_id, sha256) do nothing;
  end
  $$;

create or replace function weft.inbound_accept(p_reference uuid,p_action text,p_event text,p_payload bytea,p_proof bytea)
returns boolean language plpgsql security definer set search_path='' as $$
declare binding weft.inbound_keys%rowtype;
begin
  perform weft.lock_team(weft.require_company());
 select k.* into binding
 from weft.inbound_keys k join weft.plugins p on (p.company_id,p.id)=(k.company_id,k.plugin)
 cross join lateral pg_catalog.jsonb_array_elements(p.manifest->'connectors') d(item)
 where k.company_id=weft.require_company() and k.reference=p_reference and k.action=p_action
 and p.state='enabled' and d.item->>'id'=k.connector and d.item->'inbound' ? p_action
 and k.proof_hash=pg_catalog.sha256(p_proof)
 -- Only the mail gateway receives a normalized envelope after the HTTP
 -- byte limit. Quarantine encoding can be larger than the wire body.
 and octet_length(p_payload)>0 and (
   (k.connector='conversation_mail' and p_action='receive' and weft.mail_gateway(k.plugin))
   or octet_length(p_payload)<=(d.item->>'maxBodyKb')::integer*1024)
 for share of p,k;
 if not found then return false; end if;
 -- Failed events have a separate deduplication key so a gateway can
 -- resubmit the corrected message with its original event identifier.
 if binding.connector='conversation_mail' and p_action='receive' and weft.mail_gateway(binding.plugin)
   and p_payload in (convert_to('{"failure":413}','UTF8'),convert_to('{"failure":422}','UTF8')) then
   insert into weft.connector_inbox(company_id,plugin,connector,action,event_id,reference,payload,mail_failed)
   values(binding.company_id,binding.plugin,binding.connector,'receive_failed',p_event,binding.reference,''::bytea,true)
   on conflict (company_id,plugin,connector,action,event_id) do nothing;
   return true;
 end if;
 -- A lost acknowledgement must not cause another delivery or reveal prior event IDs.
 insert into weft.connector_inbox(company_id,plugin,connector,action,event_id,reference,payload)
 values(binding.company_id,binding.plugin,binding.connector,binding.action,p_event,binding.reference,p_payload)
 on conflict (company_id,plugin,connector,action,event_id) do nothing;
 return true;
end $$;

-- Keep the suppression key after erasure, scoped to one company. Convert
-- existing rows in the same rewrite as the primary key, including every tenant.
create function weft.mail_suppression_key(tenant uuid,addr text) returns bytea
language sql immutable strict set search_path='' as $$
  select sha256(uuid_send(tenant)||convert_to(lower(btrim(addr)),'UTF8'))
$$;
revoke all on function weft.mail_suppression_key(uuid,text) from public;
alter table weft.mail_oppositions alter column address type bytea
  using weft.mail_suppression_key(company_id,address);

create or replace function weft.mail_deliver(mail jsonb) returns boolean language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); box weft.mailboxes; tid uuid; mid uuid; contact uuid;
 originals bytea[]; file jsonb; bytes bytea; asset uuid; pos int:=0; maximum int;
begin
 if mail->>'kind'='unprocessed' then return false; end if;
 -- Decode fresh arrivals before taking the team lock. Replay during a
 -- configuration change already owns it.
 select array_agg(decode(item->>'data','base64') order by n) into originals
 from jsonb_array_elements(mail->'attachments') with ordinality files(item,n);
 perform weft.lock_team(tenant);
 select b.* into box from weft.mailboxes b join weft.conversation_channels c
 on (c.company_id,c.id)=(b.company_id,b.channel_id)
 where b.company_id=tenant and b.address=mail->>'to' and c.active for update of b;
 if not found or not weft.mail_enabled() then return false; end if;
 if mail->>'kind' in ('opposition','revocation') then
   insert into weft.mail_oppositions(company_id,address) values(tenant,weft.mail_suppression_key(tenant,mail->>'from')) on conflict do nothing;
   return true;
 end if;
 if not weft.mail_operator(box.operator_id,box.site_id) then return false; end if;
 if mail->>'kind'='bounce' then
   update weft.conversation_messages set delivery_status='failed'
   where company_id=tenant and channel_id=box.channel_id and external_id=mail->>'id' and direction='outbound';
   return found;
 end if;
 if exists(select from weft.conversation_messages where company_id=tenant and channel_id=box.channel_id
    and external_id=mail->>'id') then return true; end if;
 select t.id,t.contact_id into tid,contact from jsonb_array_elements_text(mail->'parents') with ordinality r(ref,n)
 join weft.conversation_messages m on m.company_id=tenant and m.channel_id=box.channel_id and m.external_id=r.ref
 join weft.conversation_threads t on t.company_id=tenant and t.id=m.thread_id
 where t.mail_verified and mail->'authenticated'='true'::jsonb and t.peer_address=mail->>'from' and t.received_by=box.operator_id and t.state='open'
 order by r.n limit 1 for update of t;
 if tid is null then
   insert into weft.conversation_threads(company_id,channel_id,received_by,external_thread_id,peer_address,peer_name,subject,awaiting_reply,mail_verified)
   values(tenant,box.channel_id,box.operator_id,mail->>'id',mail->>'from',mail->>'from',mail->>'subject',true,coalesce(mail->'authenticated'='true'::jsonb,false))
   returning id into tid;
 else
   if contact is not null and not weft.mail_contact_ok(box.operator_id,box.site_id,contact,mail->>'from') then return false; end if;
   update weft.conversation_threads set awaiting_reply=true,last_message_at=clock_timestamp()
   where company_id=tenant and id=tid;
 end if;
 insert into weft.conversation_messages(company_id,channel_id,thread_id,direction,external_id,delivery_status,body,origin,label)
 values(tenant,box.channel_id,tid,'inbound',mail->>'id','received',mail->>'body','email','uncertain')
 returning id into mid;
 if contact is not null then
   perform weft.bind_subjects('conversation_message',mid,contact,jsonb_build_object('origin','email','label','uncertain','subjects',jsonb_build_array(contact)),true);
 end if;
 maximum:=coalesce((select max_bytes from weft.asset_import_limits where company_id=tenant),67108864);
 for file in select value from jsonb_array_elements(mail->'attachments') loop
   pos:=pos+1;
   bytes:=originals[pos];
   if octet_length(bytes)>maximum then
     update weft.conversation_messages set mail_skipped=array_append(mail_skipped,octet_length(bytes)::bigint)
       where company_id=tenant and id=mid;
     continue;
   end if;
   asset:=gen_random_uuid();
   insert into weft.private_assets(company_id,id,purpose,media_type,display_name,original,fingerprint,bindings)
     values(tenant,asset,'operational','application/octet-stream',file->>'name',bytes,sha256(bytes),'{}');
   insert into weft.conversation_attachments(company_id,message_id,position,id) values(tenant,mid,pos,asset);
   if contact is not null then
     perform weft.bind_subjects('asset',asset,contact,jsonb_build_object('origin','email','label','uncertain','subjects',jsonb_build_array(contact)),true);
   end if;
 end loop;
 update weft.conversation_sequence_enrollments set state='stopped_reply',next_due_at=null,revision=gen_random_uuid(),updated_at=clock_timestamp()
 where company_id=tenant and thread_id=tid and state in ('active','paused');
 insert into weft.conversation_alerts(company_id,recipient_id,thread_id,unread_count)
 values(tenant,box.operator_id,tid,1) on conflict(company_id,recipient_id,thread_id) do update
 set unread_count=case when weft.conversation_alerts.read_at is null then weft.conversation_alerts.unread_count+1 else 1 end,
 read_at=null,created_at=clock_timestamp();
 return true;
end $$;

create or replace function weft.mail_oppose(addr text) returns void language plpgsql security definer set search_path='' as $$
declare manager uuid:=weft.connector_owner(); item uuid;
begin
 if not weft.mail_enabled() then raise exception 'denied' using errcode='42501'; end if;
 insert into weft.mail_oppositions(company_id,address) values(weft.require_company(),weft.mail_suppression_key(weft.require_company(),addr))
 on conflict(company_id,address) do update set address=excluded.address returning id into item;
 perform weft.mail_audit('mail.opposed',item);
end $$;

create or replace function weft.mail_allowed(viewer uuid,t weft.conversation_threads) returns boolean language sql stable set search_path='' as $$
 select weft.conversation_thread_visible(viewer,t) and t.state='open' and exists(
 select from weft.mailboxes b join weft.conversation_channels c on c.company_id=b.company_id and c.id=b.channel_id
 where b.company_id=weft.require_company() and b.channel_id=t.channel_id and b.delegated and b.consent_purpose is not null and t.mail_verified and c.active)
 and not exists(select from weft.mail_oppositions where company_id=t.company_id and address=weft.mail_suppression_key(t.company_id,t.peer_address))
 and not exists(
   select from weft.mailboxes b join weft.record_subjects rs on rs.company_id=b.company_id and rs.kind='plugin'
   join weft.plugin_company_records st on st.company_id=b.company_id and st.id=rs.record_id
   join weft.plugins p on p.company_id=b.company_id and p.id=st.plugin
   cross join lateral (select p.manifest#>'{data,consentEvidence}' as e) spec
   where b.company_id=t.company_id and b.channel_id=t.channel_id and rs.ended_at is null
   and (rs.subject_id=t.contact_id or exists(select from weft.contacts c join weft.contact_channels a
     on (a.company_id,a.contact_id)=(c.company_id,c.id)
     where c.company_id=b.company_id and c.id=rs.subject_id and c.site_id=b.site_id
       and a.kind='email' and a.value=t.peer_address))
   and st.resource=e->>'state' and (e->'purposes') ? b.consent_purpose
   and st.value->>(e#>>'{fields,purpose}')=b.consent_purpose
   and (st.value->>(e#>>'{fields,revoked}')='true' or st.value->>(e#>>'{fields,revokedAt}') is not null))
 and exists(select from weft.conversation_messages where company_id=t.company_id and thread_id=t.id and direction='inbound' and not imported)
$$;

alter table weft.contacts add column erased_at timestamptz;
create function weft.rights_write_lock() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if weft.current_company_id() is not null then perform weft.lock_team(weft.current_company_id()); end if;
  return null;
end $$;
revoke all on function weft.rights_write_lock() from public;

create function weft.guard_erased() returns trigger language plpgsql security definer set search_path='' as $$
declare ids uuid[]; key text;
begin
  if tg_table_name='contacts' then
    if tg_op='UPDATE' and old.erased_at is not null then raise exception 'erased contact' using errcode='42501'; end if;
    ids:=array[new.merged_into];
  elsif tg_table_name='conversation_messages' then
    select array[t.contact_id] into ids from weft.conversation_threads t where t.company_id=new.company_id and t.id=new.thread_id;
  else
    foreach key in array tg_argv loop
      ids:=array_append(ids,(to_jsonb(new)->>key)::uuid);
      if tg_op='UPDATE' then ids:=array_append(ids,(to_jsonb(old)->>key)::uuid); end if;
    end loop;
  end if;
  if exists(select from weft.contacts c where c.company_id=new.company_id and c.id=any(ids) and c.erased_at is not null)
    then raise exception 'erased contact' using errcode='42501'; end if;
  return new;
end $$;
revoke all on function weft.guard_erased() from public;
do $$
declare tab text; args text;
begin
  foreach tab in array array['contacts','contact_channels','notes','activities','files','plugin_data',
    'record_subjects','contact_custom_values','contact_relations','contact_merges','deals','quotes','after_sales',
    'conversation_threads','conversation_messages','conversation_sequence_enrollments','automation_rules','task_changes',
    'contact_status_changes'] loop
    args:=case tab when 'record_subjects' then '''subject_id''' when 'contact_relations' then '''first_id'',''second_id'''
      when 'contact_merges' then '''survivor_id'',''absorbed_id''' when 'activities' then '''contact_id'',''origin_id'''
      when 'task_changes' then '''contact_id'',''origin_id'''
      else '''contact_id''' end;
    execute format('create trigger rights_lock before insert or update or delete on weft.%I for each statement execute function weft.rights_write_lock()',tab);
    execute format('create trigger rights_guard before insert or update on weft.%I for each row execute function weft.guard_erased(%s)',tab,args);
  end loop;
end $$;

create function weft.rights_modules(subject uuid) returns text[] language sql stable set search_path='' as $$
  select array(select distinct module from (
    select 'merge' module from weft.contacts where merged_into=$1 or (id=$1 and merged_into is not null)
    union all select 'quotes' from weft.quotes where contact_id=$1
    union all select 'afterSales' from weft.after_sales where contact_id=$1
    union all select s.kind from weft.record_subjects s where s.subject_id=$1
      and (s.kind in ('sales_revision','plugin') or weft.rights_shared($1,s.kind,s.record_id))
    union all select 'plugin' from weft.plugin_data where contact_id=$1
    union all select 'automation' from weft.automation_rules where contact_id=$1
    union all select 'files' from weft.conversation_messages m join weft.files f on f.id=m.attachment_file_id
      join weft.conversation_threads t on t.id=m.thread_id where f.contact_id=$1 and t.contact_id is distinct from $1
    union all select 'asset' from weft.conversation_attachments x
      join weft.conversation_messages m on m.id=x.message_id
      join weft.conversation_threads t on t.id=m.thread_id
      join weft.record_subjects s on s.record_id=x.id and s.kind='asset'
      where (s.subject_id=$1 and t.contact_id is distinct from $1) or (t.contact_id=$1 and s.subject_id<>$1)
  ) holds order by module)
$$;
revoke all on function weft.rights_modules(uuid) from public;

create function weft.rights_pending(subject uuid) returns boolean language sql stable set search_path='' as $$
  select coalesce((select operation=5 or exists(
    select from weft.contacts where company_id=weft.require_company() and id=$1 and erased_at is null)
    from weft.person_rights where company_id=weft.require_company()
    and subject_id=$1 and operation in (1,5) order by ordinal desc limit 1),false)
$$;
revoke all on function weft.rights_pending(uuid) from public;

-- Count only exports still present at the last sync, including disconnected
-- calendars. A private event linked by the operator is not an export.
create function weft.rights_calendar_copies(subject uuid) returns integer
language sql stable set search_path='' as $$
  select count(distinct (a.identity_hash,l.key))::integer
  from weft.calendar_accounts a cross join lateral jsonb_each(a.links) l
  where a.company_id=weft.require_company() and l.value->>'item' in (
    select id::text from weft.activities where company_id=a.company_id and contact_id=subject
    union all select id::text from weft.after_sales where company_id=a.company_id and contact_id=subject)
    and l.value->>'external' is distinct from 'true'
    and coalesce(l.value->>'state','') not in ('retired','confirm')
    and l.value->'remote' is distinct from 'null'::jsonb
$$;
revoke all on function weft.rights_calendar_copies(uuid) from public;

create function weft.open_rights() returns table(subject_id uuid,modules text[],erasure boolean,calendar_copies integer)
language plpgsql stable security definer set search_path='' as $$
declare viewer uuid:=weft.require_web_credential();
begin
  perform weft.import_require_owner();
  -- Operation 4 is also the durable review request for any inseparable
  -- original left by withdrawal. It never authorizes whole-person erasure.
  return query select c.id,case when p.pending then weft.rights_modules(c.id) else array['asset'] end,p.pending,
    weft.rights_calendar_copies(c.id)
    from weft.contacts c cross join lateral (select weft.rights_pending(c.id) pending) p
    where c.company_id=weft.require_company() and c.assignee=viewer and c.site_id=any(weft.person_sites(viewer))
      and c.merged_into is null and (p.pending or exists(
        select from weft.record_subjects s join weft.private_assets a on a.id=s.record_id and a.company_id=s.company_id
        join weft.person_rights j on j.company_id=a.company_id and j.operation=4
          and j.subject_id::text=a.bindings->s.subject_id::text->>'state'
        where s.kind='asset' and s.subject_id=c.id and weft.rights_shared(c.id,'asset',a.id))) order by c.id;
end $$;
revoke all on function weft.open_rights() from public;
grant execute on function weft.open_rights() to weft_business;

insert into weft_meta.actions(action_id,action_version,target_kind,allow_system,keep_days,
  grant_resource,grant_operation,grant_fields,changes_team)
select 'core.contact.data_'||op,1,'contact','{}',null,'contact','read','{name}',false
  from unnest(array['exported','erased','held']) op;
create function weft.rights_trace(subject uuid,op text) returns void language plpgsql set search_path='' as $$
declare viewer uuid:=weft.require_web_credential(); fact uuid:=gen_random_uuid();
begin
  perform weft.open_action_attempt(fact,'user',viewer::text,'web','core.contact.data_'||op,1,'contact',subject,'rights',30);
  perform weft.write_action_fact(fact,'succeeded','user',viewer::text,'web','core.contact.data_'||op,1,'contact',subject,null);
  perform weft.close_attempt_row(fact);
end $$;
revoke all on function weft.rights_trace(uuid,text) from public;

-- Only an erase event created by this transaction can authorize removing
-- inverse bodies. No role receives table privileges or a general delete API.
create policy erase_inverse on weft.audit_content for delete using (
  company_id=weft.current_company_id() and exists (
    select from weft.person_rights j join weft.audit_facts f on f.company_id=j.company_id
      where j.company_id=audit_content.company_id and j.operation=1 and j.xmin=pg_current_xact_id()::xid
      and f.id=audit_content.fact_id and (f.target_id=j.subject_id or f.target_id in (
        select id from weft.activities where contact_id=j.subject_id
        union all select id from weft.notes where contact_id=j.subject_id
        union all select id from weft.files where contact_id=j.subject_id
        union all select id from weft.deals where contact_id=j.subject_id
        union all select record_id from weft.record_subjects where subject_id=j.subject_id
      )))
);

create function weft.hold_subject(p_subject uuid) returns void language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company();
begin
  update weft.private_assets a set revoked_at=clock_timestamp(),link_hash=null,expires_at=null
    where a.company_id=tenant and a.revoked_at is null and exists(select from weft.record_subjects s
      where s.subject_id=p_subject and s.kind='asset' and s.record_id=a.id);
  update weft.conversation_sequence_enrollments set state='stopped_access',next_due_at=null
    where company_id=tenant and contact_id=p_subject and state in ('active','paused');
  delete from weft.file_capabilities where company_id=tenant and file_id in
    (select id from weft.files where contact_id=p_subject);
end $$;
revoke all on function weft.hold_subject(uuid) from public;

-- A calendar belongs to the staff member. Project only the appointment,
-- never their identity, provider event ID, cursor, etag or private titles.
create function weft.rights_calendar(item_id uuid) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object(
    'links',array(select jsonb_strip_nulls(jsonb_build_object(
      'start',b->'start','end',b->'end','state',b->'state','choice',b->'choice',
      'remoteStart',b#>'{remote,start}','remoteEnd',b#>'{remote,end}'))
      from weft.calendar_accounts a cross join lateral jsonb_each(a.links) l(k,b)
      where a.company_id=weft.require_company() and b->>'item'=item_id::text),
    'history',array(select jsonb_build_object('operation',h.operation,'at',h.at_time)
      from weft.calendar_history h where h.company_id=weft.require_company() and h.item=item_id order by h.seq))
$$;
revoke all on function weft.rights_calendar(uuid) from public;

-- Forget the link even on disconnected accounts. A later full sync must
-- not turn a forgotten event into a newly discovered private event.
alter table weft.calendar_accounts add column erased_events bytea[] not null default '{}';
create function weft.calendar_filter_erased() returns trigger language plpgsql set search_path='' as $$
begin
  if cardinality(new.erased_events)>0 then
    new.private_events:=new.private_events-array(select k from jsonb_object_keys(new.private_events) k
      where sha256(uuid_send(new.id)||convert_to(k,'UTF8'))=any(new.erased_events));
  end if;
  return new;
end $$;
revoke all on function weft.calendar_filter_erased() from public;
create trigger calendar_filter_erased before update of private_events,erased_events on weft.calendar_accounts
  for each row execute function weft.calendar_filter_erased();

create function weft.erase_calendar(subject uuid) returns void language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company(); items uuid[];
begin
  items:=array(select id from weft.activities where company_id=tenant and contact_id=subject
    union all select id from weft.after_sales where company_id=tenant and contact_id=subject);
  if cardinality(items)=0 then return; end if;
  delete from weft.calendar_history where company_id=tenant and item=any(items);
  -- Invalidate any snapshot taken before erasure, including on replay.
  with matches as (
    select a.id,array_agg(l.k) keys,array_agg(sha256(uuid_send(a.id)||convert_to(l.k,'UTF8'))) hashes
    from weft.calendar_accounts a cross join lateral jsonb_each(a.links) l(k,b)
    where a.company_id=tenant and l.b->>'item'=any(items::text[]) group by a.id
  )
  update weft.calendar_accounts a set links=a.links-m.keys,erased_events=a.erased_events||m.hashes,
    version=gen_random_uuid() from matches m where a.company_id=tenant and a.id=m.id;
end $$;
revoke all on function weft.erase_calendar(uuid) from public;

create function weft.erase_subject(p_subject uuid) returns boolean language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company();
begin
  if cardinality(weft.rights_modules(p_subject))>0 then return false; end if;
  perform weft.hold_subject(p_subject);
  perform weft.erase_calendar(p_subject);
  delete from weft.task_changes where company_id=tenant and p_subject in (contact_id,origin_id);
  delete from weft.record_reviews r using weft.record_subjects s
    where r.company_id=tenant and s.company_id=tenant and s.subject_id=p_subject and r.kind=s.kind and r.record_id=s.record_id;
  delete from weft.audit_content b using weft.audit_facts f where b.company_id=tenant and f.company_id=tenant
    and f.id=b.fact_id and (f.target_id=p_subject or f.target_id in (
      select id from weft.activities where contact_id=p_subject union all select id from weft.notes where contact_id=p_subject
      union all select id from weft.files where contact_id=p_subject union all select id from weft.deals where contact_id=p_subject
      union all select record_id from weft.record_subjects where subject_id=p_subject));
  delete from weft_index_data.keys where company_id=tenant and contact_id=p_subject;
  delete from weft.contact_custom_values where company_id=tenant and contact_id=p_subject;
  delete from weft.contact_channels where company_id=tenant and contact_id=p_subject;
  delete from weft.notes where company_id=tenant and contact_id=p_subject;
  delete from weft.record_subjects where company_id=tenant and subject_id=p_subject and kind='activity';
  delete from weft.activities where company_id=tenant and contact_id=p_subject;
  update weft.deals set title='—' where company_id=tenant and contact_id=p_subject;
  update weft.contact_relations set type=null,from_first=null where company_id=tenant and p_subject in(first_id,second_id);
  update weft.conversation_messages set body='—',external_id=null,attachment_file_id=null,
    mail_parent=null,mail_attachment=null,mail_skipped='{}',
    delivery_status=case when delivery_status='queued' then 'failed' else delivery_status end
    where company_id=tenant and thread_id in(select id from weft.conversation_threads where contact_id=erase_subject.p_subject);
  update weft.conversation_threads set peer_name=null,peer_address=null,peer_phone=null,subject=null,
    external_thread_id=null,state='closed',awaiting_reply=false where company_id=tenant and contact_id=erase_subject.p_subject;
  insert into weft.file_byte_drops(company_id,sha256)
    select distinct tenant,sha256 from weft.files where contact_id=p_subject on conflict do nothing;
  delete from weft.files where company_id=tenant and contact_id=p_subject;
  delete from weft.conversation_attachments where company_id=tenant and id in (
    select record_id from weft.record_subjects where kind='asset' and subject_id=p_subject);
  delete from weft.private_assets where company_id=tenant and id in (
    select record_id from weft.record_subjects where kind='asset' and subject_id=p_subject);
  update weft.records set data=null where company_id=tenant and id in (
    select record_id from weft.record_subjects where kind='record' and subject_id=p_subject);
  delete from weft.record_subjects where company_id=tenant and subject_id=p_subject;
  update weft.contacts set erased_at=clock_timestamp(),name='—',address=null,source=null where company_id=tenant and id=p_subject;
  return true;
end $$;
revoke all on function weft.erase_subject(uuid) from public;

-- Capture revocation in the same transaction as the state revision. An
-- opaque state id binds the purpose even when no contact exists.
create function weft.withdraw_evidence(item uuid,health boolean) returns void
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company();
begin
  update weft.private_assets a set link_hash=null,expires_at=null,revoked_at=coalesce(a.revoked_at,clock_timestamp())
    where a.company_id=tenant and exists(select from jsonb_each(a.bindings) b where b.value->>'state'=item::text);
  if health then
    delete from weft.conversation_attachments x using weft.private_assets a
      where x.company_id=tenant and a.company_id=tenant and x.id=a.id
      and exists(select from jsonb_each(a.bindings) b where b.value->>'state'=item::text)
      and 1=(select count(*) from weft.record_subjects s where s.kind='asset' and s.record_id=a.id);
    with erased as (delete from weft.private_assets a where a.company_id=tenant and
      exists(select from jsonb_each(a.bindings) b where b.value->>'state'=item::text)
      and 1=(select count(*) from weft.record_subjects s where s.kind='asset' and s.record_id=a.id) returning a.id)
    delete from weft.record_subjects s using erased where s.company_id=tenant and s.kind='asset' and s.record_id=erased.id;
  end if;
end $$;
revoke all on function weft.withdraw_evidence(uuid,boolean) from public;

create function weft.capture_withdrawal() returns trigger language plpgsql set search_path='' as $$
declare spec jsonb; revoked text; health boolean;
begin
  select manifest#>'{data,consentEvidence}' into spec from weft.plugins where id=new.plugin and company_id=new.company_id;
  revoked:=spec#>>'{fields,revoked}';
  if new.resource=spec->>'state' and not exists(select from weft.person_rights
      where company_id=new.company_id and subject_id=new.id and operation in (3,4))
    and (new.value->revoked='true'::jsonb
    or coalesce(new.value->(spec#>>'{fields,revokedAt}'),'null')<>'null')
    and (tg_op='INSERT' or (old.value->revoked is distinct from 'true'::jsonb
      and coalesce(old.value->(spec#>>'{fields,revokedAt}'),'null')='null')) then
    health:=coalesce(spec->'healthPurposes' ? (new.value->>(spec#>>'{fields,purpose}')),false)
      or (tg_op='UPDATE' and coalesce(spec->'healthPurposes' ? (old.value->>(spec#>>'{fields,purpose}')),false));
    perform weft.rights_append(case when health then 4 else 3 end,new.id);
    perform weft.withdraw_evidence(new.id,health);
  end if;
  return new;
end $$;
revoke all on function weft.capture_withdrawal() from public;
-- Withdrawal can acquire the team lock in a row trigger. Serialize the
-- originating statement before locking any evidence row.
create trigger rights_lock before insert or update of value on weft.plugin_company_records
  for each statement execute function weft.rights_write_lock();
create trigger capture_withdrawal after insert or update of value on weft.plugin_company_records
  for each row execute function weft.capture_withdrawal();

create function weft.person_request(p_subject uuid,op text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare tenant uuid:=weft.require_company(); viewer uuid:=weft.require_web_credential();
  person weft.contacts%rowtype; fields text[]; review boolean; copies integer;
  visible uuid[]; excluded uuid[]; quote_ids uuid[]; historical uuid[]; originals uuid[]; original_id uuid;
begin
  if op<>'check' then perform weft.lock_team(tenant); end if;
  perform weft.import_require_owner();
  select * into person from weft.contacts c where c.company_id=tenant and c.id=p_subject
    and c.kind='person' and c.merged_into is null and c.assignee=viewer and c.site_id=any(weft.person_sites(viewer));
  if not found then return null; end if;
  fields:=weft.visible_fields(viewer,'contact',p_subject,array[person.site_id],viewer);
  if ('name'=any(fields)) is not true then return null; end if;
  if op='check' then return jsonb_build_object('calendarCopies',weft.rights_calendar_copies(p_subject)); end if;
  if op in ('erase','resolve') then
    -- Team, then file quota, then rows, as in file publication.
    perform weft.file_lock_quota(tenant,p_subject);
    perform from weft.contacts where id=p_subject for update;
    if person.erased_at is not null then return '{"review":false}'; end if;
    if exists(select from weft.records r join weft.record_subjects s on s.record_id=r.id and s.kind='record'
      where s.subject_id=p_subject and (r.assignee<>viewer or not r.site_id=any(weft.person_sites(viewer))
        or not 'data'=any(weft.contract_fields(viewer,'record',r.id)))) then return null; end if;
    copies:=weft.rights_calendar_copies(p_subject);
    review:=weft.rights_pending(p_subject);
    if op='resolve' and not review then return null; end if;
    if (review and op='erase') or cardinality(weft.rights_modules(p_subject))>0 then
      if not review then
        perform weft.rights_append(5,p_subject);
        perform weft.rights_trace(p_subject,'held');
      end if;
      perform weft.hold_subject(p_subject);
      return jsonb_build_object('review',true,'calendarCopies',copies);
    end if;
    perform weft.rights_append(1,p_subject);
    if not weft.erase_subject(p_subject) then raise exception 'review required'; end if;
    perform weft.rights_trace(p_subject,'erased');
    return jsonb_build_object('review',false,'calendarCopies',copies);
  end if;
  if op is distinct from 'export' then return null; end if;
  -- Carry the site decision down every branch. A hidden ancestor also hides
  -- rows moved onto the survivor by a later merge.
  with recursive tree(id,allowed) as (
    select p_subject,true union all
    select c.id,t.allowed and c.site_id=any(weft.person_sites(viewer)) from tree t join weft.contacts c on c.merged_into=t.id
      where c.company_id=tenant
  ) select array_agg(id) filter(where allowed),bool_or(allowed is not true) into visible,review from tree;
  excluded:=array(select v.row_id from weft.contact_merge_moves v join weft.contact_merges m on m.id=v.merge_id
    where m.company_id=tenant and m.undone_at is null and m.survivor_id=any(visible) and not m.absorbed_id=any(visible));
  review:=review or exists(select from weft.record_subjects s where s.subject_id=any(visible) and
    (s.kind='plugin' or weft.rights_shared(s.subject_id,s.kind,s.record_id)))
    or exists(select from weft.plugin_data where contact_id=any(visible))
    or exists(select from weft.after_sales a where a.contact_id=any(visible) and not a.site_id=any(weft.person_sites(viewer)))
    or exists(select from weft.records r join weft.record_subjects s on s.record_id=r.id and s.kind='record'
      where s.subject_id=any(visible) and (r.assignee<>viewer or not r.site_id=any(weft.person_sites(viewer))
        or not 'data'=any(weft.contract_fields(viewer,'record',r.id))));
  quote_ids:=array(select q.id from weft.quotes q where q.contact_id=any(visible) and not q.id=any(excluded)
    and weft.grant_covers(viewer,'quote','read','{title,lines}',q.id,array[person.site_id],viewer));
  historical:=array(select s.record_id from weft.record_subjects s where s.kind='sales_revision' and s.subject_id=any(visible)
    and not weft.rights_shared(s.subject_id,s.kind,s.record_id) and exists(select from weft.sales_history(s.record_id,p_subject)));
  originals:=array(select s.record_id from weft.record_subjects s where s.subject_id=any(visible) and s.kind='asset'
    and not weft.rights_shared(s.subject_id,s.kind,s.record_id) and weft.asset_visible(s.record_id)
    and not exists(select from weft.conversation_attachments x join weft.conversation_messages m on m.id=x.message_id
      join weft.conversation_threads t on t.id=m.thread_id where x.id=s.record_id and
      ((t.contact_id=any(visible)) is not true or weft.rights_shared(t.contact_id,'conversation_message',m.id))));
  review:=review or exists(select from weft.conversation_attachments x join weft.conversation_messages m on m.id=x.message_id
      join weft.conversation_threads t on t.id=m.thread_id where t.contact_id=any(visible) and not x.id=any(originals))
    or exists(select from weft.quotes q where q.contact_id=any(visible) and not q.id=any(quote_ids))
    or exists(select from weft.record_subjects s where s.subject_id=any(visible) and
      ((s.kind='asset' and not s.record_id=any(originals)) or
       (s.kind='sales_revision' and not s.record_id=any(historical))))
    or exists(select from weft.conversation_messages m join weft.files f on f.id=m.attachment_file_id
      join weft.conversation_threads t on t.id=m.thread_id where f.contact_id=any(visible)
      and (t.contact_id=any(visible)) is not true);
  perform weft.rights_trace(p_subject,'exported');
  foreach original_id in array originals loop perform weft.asset_trace(original_id,'downloaded'); end loop;
  return jsonb_build_object('review',review,
    'contact',jsonb_build_object('name',person.name,'address',case when 'address'=any(fields) then person.address end),
    'merged',array(select jsonb_build_object('name',c.name,'address',case when 'address'=any(fields) then c.address end)
      from weft.contacts c where c.id=any(visible) and c.id<>p_subject),
    'channels',array(select jsonb_build_object('kind',kind,'value',value) from weft.contact_channels
      where company_id=tenant and contact_id=any(visible) and kind=any(fields) and not id=any(excluded)),
    'mailOppositions',array(select distinct a.value from weft.contact_channels a
      join weft.mail_oppositions o on o.company_id=a.company_id and o.address=weft.mail_suppression_key(a.company_id,a.value)
      where a.company_id=tenant and a.contact_id=any(visible) and a.kind='email' and 'email'=any(fields) and not a.id=any(excluded)),
    'custom',array(select v.data from weft.contact_custom_values v join weft.contact_custom_fields f on f.id=v.field_id
      where v.company_id=tenant and v.contact_id=any(visible) and f.grant_field=any(fields)),
    'notes',array(select n.body from weft.contact_notes_for(p_subject) n where not n.id=any(excluded)
      and not exists(select from weft.record_subjects s where s.kind='note' and s.record_id=n.id
        and (not s.subject_id=any(visible) or weft.rights_shared(s.subject_id,s.kind,n.id)))),
    'activities',array(select jsonb_build_object('title',a.title,'at',a.scheduled_at,'kind',a.kind,'completed',a.completed,
      'calendarCancelled',a.calendar_cancelled,'calendar',weft.rights_calendar(a.id)) from weft.activities a
      where a.company_id=tenant and a.contact_id=p_subject and a.origin_id=any(visible) and 'activities'=any(fields)
        and not weft.rights_shared(a.origin_id,'activity',a.id) and weft.activity_origin_visible(viewer,a)),
    'taskChanges',array(select jsonb_build_object('title',before_row->'title','completed',before_row->'completed',
      'at',before_row->'scheduled_at') from weft.task_changes h where h.contact_id=any(visible) and h.origin_id=any(visible)
      and before_row is not null and expires_at>statement_timestamp() and 'activities'=any(fields)
      and not weft.rights_shared(h.origin_id,'activity',h.task_id)),
    'records',array(select r.data from weft.records r join weft.record_subjects s on s.record_id=r.id
      where s.subject_id=any(visible) and s.kind='record' and r.assignee=viewer and r.site_id=any(weft.person_sites(viewer))
        and not weft.rights_shared(s.subject_id,s.kind,r.id) and 'data'=any(weft.contract_fields(viewer,'record',r.id))),
    'messages',array(select jsonb_build_object('at',m.sent_at,'body',m.body)
      || case when m.mail_attachment is null then '{}'::jsonb else jsonb_build_object('attachment',m.mail_attachment) end from weft.conversation_messages m
      join weft.conversation_threads t on t.id=m.thread_id and t.company_id=m.company_id
      where t.company_id=tenant and t.contact_id=any(visible) and weft.conversations_enabled()
        and weft.conversation_thread_visible(viewer,t) and weft.conversation_message_visible(viewer,t.contact_id,m.id)
        and not weft.rights_shared(t.contact_id,'conversation_message',m.id)),
    'files',array(select jsonb_build_object('name',f.display_name,'sha',encode(f.sha256,'hex')) from weft.files f
      where f.company_id=tenant and f.contact_id=any(visible) and f.removed_at is null and f.published_at is not null
        and 'files'=any(fields) and not exists(select from weft.conversation_messages m join weft.conversation_threads t
          on t.id=m.thread_id and t.company_id=m.company_id where m.attachment_file_id=f.id and
          (t.contact_id=any(visible) and weft.conversations_enabled() and weft.conversation_thread_visible(viewer,t)
          and weft.conversation_message_visible(viewer,t.contact_id,m.id)
          and not weft.rights_shared(t.contact_id,'conversation_message',m.id)) is not true)),
    'originals',array(select jsonb_build_object('name',a.display_name,'bytes',encode(a.original,'base64'),
      'receivedAt',a.received_at,'mediaType',a.media_type)
      from weft.private_assets a where a.company_id=tenant and a.id=any(originals)),
    'deals',array(select jsonb_build_object('title',d.title,'created',d.created_at,'stage',st.label,'type',st.type,
      'moves',array(select jsonb_build_object('from',a.label,'to',b.label) from weft.deal_moves m
        join weft.deal_stages a on a.id=m.from_stage join weft.deal_stages b on b.id=m.to_stage where m.deal_id=d.id order by m.seq))
      from weft.deals d join weft.deal_stages st on st.id=d.stage_id where d.contact_id=any(visible) and not d.id=any(excluded)
      and 'title'=any(weft.visible_fields(viewer,'deal',d.id,array[person.site_id],person.assignee))),
    'quotes',array(select jsonb_build_object('number',q.number,'title',q.title,'status',q.status,'revision',q.revision,
      'created',q.created_at,'discountBps',q.discount_bps,'lines',array(select to_jsonb(l)-'{company_id,id,quote_id,price_id}'::text[]
        from weft.quote_lines l where l.quote_id=q.id order by l.position)) from weft.quotes q where q.id=any(quote_ids)),
    'orders',array(select jsonb_build_object('number',r.number,'revision',r.revision,'document',r.document,'created',r.created_at)
      from weft.order_revisions r where r.quote_id=any(quote_ids)),
    'salesRevisions',array(select jsonb_build_object('kind',r.kind,'number',r.number,'revision',r.revision,'document',r.payload->'document')
      from weft.sales_revisions r where r.id=any(historical)),
    'afterSales',array(select jsonb_build_object('kind',a.kind,'detail',a.detail,'state',a.state,'appointment',a.appointment,
      'calendar',weft.rights_calendar(a.id),'history',array(select e-'author'-'assignee' from jsonb_array_elements(a.history) e))
      from weft.after_sales a where a.contact_id=any(visible) and a.site_id=any(weft.person_sites(viewer)) and 'activities'=any(fields)),
    'sequences',array(select jsonb_build_object('name',e.name_snapshot,'state',e.state,'step',e.current_step,
      'enrolled',e.enrolled_at,'lastSent',e.last_sent_at,'next',e.next_due_at,'channel',e.channel_kind)
      from weft.conversation_sequence_enrollments e where e.contact_id=any(visible) and 'notes'=any(fields)),
    'payments',array(select jsonb_build_object('at',e.recorded_at,'kind',e.kind,'amount',e.amount::text)
      from weft.payment_events e where e.company_id=tenant and (e.revision_id=any(historical)
        or exists(select from weft.quotes q where q.lineage=e.lineage and q.id=any(quote_ids)))));
end $$;
revoke all on function weft.person_request(uuid,text) from public;
grant execute on function weft.person_request(uuid,text) to weft_business;

-- No runtime grant. During recovery the migrator has no web credential.
create function weft.replay_right(event uuid,seq bigint,op integer,item uuid) returns boolean
language plpgsql set search_path='' as $$
declare tenant uuid:=weft.require_company();
begin
  perform weft.lock_team(tenant);
  insert into weft.person_rights(company_id,id,ordinal,operation,subject_id) values(tenant,event,seq,op,item);
  if op=1 then
    -- A restored copy can predate the change that cleared the last hold.
    -- Preserve the replica prefix. An unerased contact reopens the review.
    if not weft.erase_subject(item) then perform weft.hold_subject(item); end if;
    return true;
  end if;
  if op=5 then perform weft.hold_subject(item); return true; end if;
  if op=2 then
    update weft.private_assets set revoked_at=coalesce(revoked_at,clock_timestamp()),link_hash=null,expires_at=null
      where company_id=tenant and id=item;
  else
    perform weft.withdraw_evidence(item,op=4);
    -- Keep the unique record key occupied so import cannot recreate a live decision.
    update weft.plugin_company_records d set version=d.version+1,
      value=jsonb_set(d.value,array[p.manifest#>>'{data,consentEvidence,fields,revoked}'],'true')
      from weft.plugins p where d.company_id=tenant and d.id=item and p.id=d.plugin
        and d.resource=p.manifest#>>'{data,consentEvidence,state}';
    if not found and exists(select from weft.plugin_company_records where company_id=tenant and id=item)
      then return false; end if;
  end if;
  return true;
end $$;
revoke all on function weft.replay_right(uuid,bigint,integer,uuid) from public;
