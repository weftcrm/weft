-- SPDX-License-Identifier: AGPL-3.0-only
-- After an erasure no digest of an imported row of the person stays. The receipt of
-- each imported row (0068) keeps a SHA-256 of the whole row, with no expiry: the name,
-- the address and the number of a contact, the text of a note, a message or a sale.
--
-- What recognises a row is not the digest but its source, table and key, which stay.
-- The digest only tells whether the row is the same as last time (skipped) or not
-- (updated, conflict). An erased one becomes 32 zero bytes, which no row gives, so the
-- same file imported again answers conflict and brings nothing back.
--
-- - An imported row goes with the link to its person (record_subjects, 0070): notes,
--   activities, originals, plugin records, sales and messages. Every path that deletes
--   one of these for a person deletes its links, before the contact or with it.
-- - A plugin record can also name a person in its value alone, without a link. Its digest
--   goes where an erasure changes or deletes the record, whichever path it takes.
-- - Payments and after-sales cases have no such link: they go when they are deleted.
-- - A message without a contact has none either: it goes when an erasure takes its text.
-- - The erasure of the contact takes the rest: the contact, its changes of status, its
--   sequences, and what a person decided to keep.
--
-- The end of this file does the same for what was erased before it. No constraint,
-- column, grant or argument changes, and the previous program works on this database.

create function weft.forget_imports(p_company uuid, p_kind text, p_targets uuid[]) returns void
  language sql
  set search_path = ''
  as $$
    update weft.import_records set fingerprint = pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex')
     where company_id = p_company and target_kind = p_kind and target_id = any (p_targets)
       and fingerprint <> pg_catalog.decode(pg_catalog.repeat('00', 32), 'hex')
  $$;

revoke all on function weft.forget_imports(uuid, text, uuid[]) from public;

create function weft.forget_imported_people(p_company uuid, p_people uuid[]) returns void
  language plpgsql
  set search_path = ''
  as $$
  declare
    linked record;
  begin
    perform weft.forget_imports(p_company, 'contact', p_people);
    perform weft.forget_imports(p_company, 'status_change', array(
      select s.id from weft.contact_status_changes s
       where s.company_id = p_company and s.contact_id = any (p_people)));
    perform weft.forget_imports(p_company, 'conversation_sequence_enrollment', array(
      select e.id from weft.conversation_sequence_enrollments e
       where e.company_id = p_company and e.contact_id = any (p_people)));
    perform weft.forget_imports(p_company, 'after_sales', array(
      select a.id from weft.after_sales a
       where a.company_id = p_company and a.contact_id = any (p_people)));
    for linked in
      select s.kind, pg_catalog.array_agg(s.record_id) as ids from weft.record_subjects s
       where s.company_id = p_company and s.subject_id = any (p_people) group by s.kind
    loop
      perform weft.forget_imports(p_company, linked.kind, linked.ids);
      if linked.kind = 'sales_revision' then
        perform weft.forget_imports(p_company, 'payment_event', array(
          select e.id from weft.payment_events e
           where e.company_id = p_company and e.lineage in (
             select weft.payment_history_root(r.id) from pg_catalog.unnest(linked.ids) as r (id))));
      end if;
    end loop;
  end
  $$;

revoke all on function weft.forget_imported_people(uuid, uuid[]) from public;

-- With the kind of the receipt as its argument, or none for a link, which has its own.
create function weft.forget_import() returns trigger
  language plpgsql
  set search_path = ''
  as $$
  begin
    if tg_table_name = 'contacts' then
      perform weft.forget_imported_people(new.company_id, array[new.id]);
    elsif tg_table_name = 'record_subjects' then
      perform weft.forget_imports(old.company_id, old.kind, array[old.record_id]);
    else
      perform weft.forget_imports(old.company_id, tg_argv[0], array[old.id]);
    end if;
    return null;
  end
  $$;

revoke all on function weft.forget_import() from public;

create trigger forget_import after update of erased_at on weft.contacts
  for each row when (old.erased_at is null and new.erased_at is not null)
  execute function weft.forget_import();
create trigger forget_import after delete on weft.record_subjects
  for each row execute function weft.forget_import();
create trigger forget_import after delete on weft.payment_events
  for each row when (old.receipt_id is not null)
  execute function weft.forget_import('payment_event');
create trigger forget_import after delete on weft.after_sales
  for each row execute function weft.forget_import('after_sales');
-- Only while an erasure runs: anybody can write a dash, or correct a record.
create trigger forget_import after update of body on weft.conversation_messages
  for each row when (new.imported and weft.purpose_engine_active())
  execute function weft.forget_import('conversation_message');
create trigger forget_import after update or delete on weft.plugin_data
  for each row when (weft.purpose_engine_active())
  execute function weft.forget_import('plugin');
create trigger forget_import after update or delete on weft.plugin_company_records
  for each row when (weft.purpose_engine_active())
  execute function weft.forget_import('plugin');

-- A changed row of an erased contact answered conflict only because the log says that
-- somebody erased it. A restore replays the erasure without that line, and the import
-- then stopped with an error.
do $patch$
declare
  body text := pg_get_functiondef('weft.import_contact_declared(uuid,uuid,bytea,text,text,integer,bytea,text,uuid,text,text,text,text,uuid,uuid,uuid,timestamptz,text,text,uuid,boolean)'::regprocedure);
  needle constant text := 'or target_contact.merged_into is not null or has_local_edits then';
begin
  if cardinality(string_to_array(body, needle)) <> 2 then
    raise exception 'Unexpected definition of import_contact_declared';
  end if;
  execute replace(body, needle,
    'or target_contact.merged_into is not null or target_contact.erased_at is not null or has_local_edits then');
end
$patch$;

-- What was erased before this update.
--
-- - A row that is not there any more, and has no link to a person: its links went with
--   an erasure. One that somebody deleted from a living contact still has them.
-- - A sale of several people keeps the ids of all of them in its document.
-- - A message counts only with everything that an erasure leaves on it: no text, no id of
--   the channel and no attachment, in a conversation of an erased contact or in the list
--   of an erasure of one purpose. That list also has the texts held for a decision. A
--   dash alone is a text like any other. When in doubt the digest stays.
-- - A plugin record of several people lost the parts of the erased one, and nothing on
--   it says so. Where a contact was erased, each one changed after its import counts.
do $$
declare started boolean; c uuid; people uuid[]; prior text := current_setting('weft.company_id', true);
begin
  alter table weft.companies no force row level security;
  for c in select id from weft.companies loop
    perform set_config('weft.company_id', c::text, true);
    started := weft.purpose_engine_begin();
    people := array(select e.id from weft.contacts e where e.company_id = c and e.erased_at is not null);
    perform weft.forget_imported_people(c, people);
    perform weft.forget_imports(c, 'sales_revision', array(
      select s.id from weft.sales_revisions s
       where s.company_id = c and s.payload->'subjects' ?| people::text[]));
    perform weft.forget_imports(c, 'conversation_message', array(
      select m.id from weft.conversation_messages m
       where m.company_id = c and m.imported and m.body = '—'
         and ((m.external_id is null and m.attachment_file_id is null
             and m.mail_parent is null and m.mail_attachment is null
             and (exists (select from weft.conversation_threads t
                 where t.company_id = c and t.id = m.thread_id and t.contact_id = any (people))
               or exists (select from weft.purpose_erasure_items i
                 where i.company_id = c and i.record_id = m.id and i.kind = 'message' and i.outcome = 'erased')))
           or exists (select from weft.purpose_erasure_items i
             join weft.purpose_holds h on h.company_id = c and h.item_id = i.id
             where i.company_id = c and i.record_id = m.id and i.kind = 'message' and i.outcome = 'review'))));
    perform weft.forget_imports(c, 'plugin', array(
      select d.id from weft.plugin_data d where d.company_id = c and d.version > 1
      union all select d.id from weft.plugin_company_records d
       where d.company_id = c and d.version > 1 and not d.company_scoped)) where cardinality(people) > 0;
    perform weft.forget_imports(c, gone.kind, gone.ids) from (
      select r.target_kind as kind, array_agg(r.target_id) as ids from weft.import_records r
       where r.company_id = c
         and r.target_kind in ('note', 'activity', 'asset', 'plugin', 'sales_revision', 'payment_event', 'after_sales')
         and not exists (select from weft.record_subjects s
           where s.company_id = c and s.kind = r.target_kind and s.record_id = r.target_id)
         and not exists (select from weft.notes x where x.company_id = c and x.id = r.target_id)
         and not exists (select from weft.activities x where x.company_id = c and x.id = r.target_id)
         and not exists (select from weft.private_assets x where x.company_id = c and x.id = r.target_id)
         and not exists (select from weft.plugin_data x where x.company_id = c and x.id = r.target_id)
         and not exists (select from weft.plugin_company_records x where x.company_id = c and x.id = r.target_id)
         and not exists (select from weft.sales_revisions x where x.company_id = c and x.id = r.target_id)
         and not exists (select from weft.payment_events x where x.company_id = c and x.id = r.target_id)
         and not exists (select from weft.after_sales x where x.company_id = c and x.id = r.target_id)
       group by r.target_kind) gone;
    perform weft.purpose_engine_end(started);
  end loop;
  perform set_config('weft.company_id', coalesce(prior, ''), true);
  alter table weft.companies force row level security;
end
$$;
