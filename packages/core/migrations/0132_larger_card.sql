-- SPDX-License-Identifier: AGPL-3.0-only
-- A plugin card may have 128 KiB instead of 64.

-- The only place of the limit in the database. MAX_MANIFEST_BYTES is the same number in the
-- code, and a test compares them.
create function weft.plugin_card_bytes() returns integer
  language sql immutable parallel safe set search_path = ''
  as $$ select 131072 $$;
revoke all on function weft.plugin_card_bytes() from public;

alter table weft.private_plugin_packages
  drop constraint private_plugin_packages_manifest_text_check,
  add constraint private_plugin_packages_manifest_text_check
    check (pg_catalog.octet_length(manifest_text) between 2 and weft.plugin_card_bytes());

-- A version of Weft from before this migration takes a card over 64 KiB for a damaged one and
-- turns the plugin off. The code says how large a card it can read in weft.card_bytes. Without
-- that word, only a card of 64 KiB or less may be judged.
create function weft.plugin_card_unreadable(p_plugin uuid) returns boolean
  language sql stable set search_path = ''
  as $$
    select exists (
      select from weft.private_plugin_packages k
       where k.company_id = weft.current_company_id() and k.plugin = p_plugin
         and pg_catalog.octet_length(k.manifest_text) > coalesce(
           nullif(pg_catalog.current_setting('weft.card_bytes', true), '')::integer, 65536))
  $$;
revoke all on function weft.plugin_card_unreadable(uuid) from public;

do $patch$
declare
  r record;
  src text;
begin
  for r in select * from (values
    -- The signed text has the exact limit. p_card is the checked copy, with the lists that the
    -- file leaves out, and jsonb is written with a space after every comma and colon: a card
    -- can grow when it is passed or read back. These bounds are twice the limit.
    ('plugin_install(text,boolean)', 'octet_length(p_card) > 65536',
     'octet_length(p_card) > 2 * weft.plugin_card_bytes()', 1),
    ('plugin_private_install(text,boolean,text,jsonb,text,text,text,text,jsonb,text)',
     'octet_length(p_card) > 65536', 'octet_length(p_card) > 2 * weft.plugin_card_bytes()', 1),
    ('plugin_private_install(text,boolean,text,jsonb,text,text,text,text,jsonb,text)',
     'octet_length(p_manifest_text) not between 2 and 65536',
     'octet_length(p_manifest_text) not between 2 and weft.plugin_card_bytes()', 1),
    ('plugin_cards_for_reload(text,text,text[])', '131072', '2 * weft.plugin_card_bytes()', 8),
    ('connector_cards(uuid,uuid)', 'octet_length(p.manifest::text)<=131072',
     'octet_length(p.manifest::text)<=2*weft.plugin_card_bytes()', 1),
    -- Nothing changes in the plugin, and the older code does not run it.
    ('plugin_private_quarantine(text,text,uuid)', 'if target is null then return; end if;',
     'if target is null then return; end if;
    if weft.plugin_card_unreadable(target) then
      raise warning ''the card of plugin % needs a newer version of Weft'', p_id;
      return;
    end if;', 1),
    ('plugin_private_refuse(text,text,boolean)',
     'if target is not null then perform weft.plugin_integrity_disable(target); end if;',
     'if weft.plugin_card_unreadable(target) then
      perform weft.plugin_fact(target, ''installed'', person, null);
      return ''engine_mismatch'';
    end if;
    if target is not null then perform weft.plugin_integrity_disable(target); end if;', 1)
  ) changes(signature, needle, replacement, times) loop
    src := pg_catalog.pg_get_functiondef(('weft.' || r.signature)::regprocedure);
    if (pg_catalog.length(src) - pg_catalog.length(pg_catalog.replace(src, r.needle, '')))
       / pg_catalog.length(r.needle) <> r.times then
      raise exception 'Unexpected text in %', r.signature;
    end if;
    execute pg_catalog.replace(src, r.needle, r.replacement);
  end loop;
end $patch$;
