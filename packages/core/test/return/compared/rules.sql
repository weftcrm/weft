-- SPDX-License-Identifier: AGPL-3.0-only
-- Used only by the return rehearsal: rules that can refuse what the previous program writes. It
-- starts on this database, so each one needs a person.
create unique index contacts_once on weft.contacts (company_id, id, source);
create index contacts_without_source on weft.contacts (company_id) where source is null;
create index contacts_by_small_name on weft.contacts (company_id, lower(name));
-- A note can be longer than an index takes.
create index notes_by_text on weft.notes (company_id, body);
-- An address fits once, not twice. Columns that are only stored always need a person.
create index contacts_by_address_cover on weft.contacts (company_id, address) include (id, address);
create index contacts_by_address_twice on weft.contacts (company_id, address, address);
create index contacts_by_source_cover on weft.contacts (company_id, source) include (id);
-- The previous program leaves a new column empty.
alter table weft.notes add column seen_by uuid;
alter table weft.notes add constraint notes_seen check (seen_by is not null) not valid;
create trigger notes_late before update on weft.notes
  for each row execute function weft.guard_erased('contact_id');
-- One the rehearsal has used, and one it has not.
alter sequence weft.plugin_event_order restart;
alter sequence weft.record_ai_policy_seq_seq restart;
