// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the size of a card (0132), run by scripts/record-mutants.sh with
// MUTANT_SUITE=larger-card. One for each place where the database applies the limit.
import type { RecordMutant } from "./record-permission.mutants.ts";

const signed =
  "weft.plugin_private_install(text,boolean,text,jsonb,text,text,text,text,jsonb,text,text)";
const reload = "weft.plugin_cards_for_reload(text,text,text[])";

const SAME = "has the same limit in the code and in the database";
const LARGEST = "installs, reads and updates a card of exactly 128 KiB";
const BEYOND = "refuses one byte more on every way into the database";
const READ = "reads a stored card up to twice the limit and withholds a larger one";
const OLDER = "lets a version that cannot read a card refuse it and change nothing";

const mutant = (test: string, fails: string, fn: string, from: string, to: string) =>
  ({ test, fails, fn, from, to }) satisfies RecordMutant;

export const CARD_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  limit: mutant(SAME, "limit", "weft.plugin_card_bytes()", "131072", "131071"),
  signed_text: mutant(
    LARGEST,
    "install",
    signed,
    "between 2 and weft.plugin_card_bytes()",
    "between 2 and 65536",
  ),
  signed_text_beyond: mutant(
    BEYOND,
    "signed text",
    signed,
    "pg_catalog.octet_length(p_manifest_text) not between 2 and weft.plugin_card_bytes()",
    "false",
  ),
  signed_card: mutant(
    LARGEST,
    "install",
    signed,
    "octet_length(p_card) > 2 * weft.plugin_card_bytes()",
    "octet_length(p_card) > weft.plugin_card_bytes()",
  ),
  signed_card_beyond: mutant(
    BEYOND,
    "signed card",
    signed,
    "pg_catalog.octet_length(p_card) > 2 * weft.plugin_card_bytes()",
    "false",
  ),
  card: mutant(
    LARGEST,
    "unsigned",
    "weft.plugin_install(text,boolean)",
    "2 * weft.plugin_card_bytes()",
    "weft.plugin_card_bytes()",
  ),
  card_beyond: mutant(
    BEYOND,
    "card",
    "weft.plugin_install(text,boolean)",
    "pg_catalog.octet_length(p_card) > 2 * weft.plugin_card_bytes()",
    "false",
  ),
  stored: mutant(
    LARGEST,
    "install",
    "constraint weft.private_plugin_packages private_plugin_packages_manifest_text_check",
    "weft.plugin_card_bytes()",
    "65536",
  ),
  stored_beyond: mutant(
    BEYOND,
    "stored text",
    "constraint weft.private_plugin_packages private_plugin_packages_manifest_text_check",
    "weft.plugin_card_bytes()",
    "1000000",
  ),
  list: mutant(
    READ,
    "list",
    reload,
    `select p.plugin_id, case when size.bytes <= 2 * weft.plugin_card_bytes() then p.manifest end, size.bytes > 2 * weft.plugin_card_bytes()
          from weft.plugins_for()`,
    `select p.plugin_id, case when size.bytes <= 131072 then p.manifest end, size.bytes > 131072
          from weft.plugins_for()`,
  ),
  page: mutant(
    READ,
    "page",
    reload,
    "select p.plugin_id, case when size.bytes <= 2 * weft.plugin_card_bytes() then p.manifest end as manifest",
    "select p.plugin_id, case when size.bytes <= 131072 then p.manifest end as manifest",
  ),
  page_views: mutant(
    READ,
    "page",
    reload,
    "case when size.bytes <= 2 * weft.plugin_card_bytes() and pg_catalog.jsonb_typeof",
    "case when size.bytes <= 131072 and pg_catalog.jsonb_typeof",
  ),
  page_beyond: mutant(
    READ,
    "page beyond",
    reload,
    "and (size.bytes > 2 * weft.plugin_card_bytes()",
    "and (false",
  ),
  one: mutant(
    READ,
    "one",
    reload,
    `size.bytes > 2 * weft.plugin_card_bytes()
          from weft.plugins p
          cross`,
    `size.bytes > 131072
          from weft.plugins p
          cross`,
  ),
  connector: mutant(
    READ,
    "connector",
    "weft.connector_cards(uuid,uuid)",
    "2*weft.plugin_card_bytes()",
    "131072",
  ),
  connector_beyond: mutant(
    READ,
    "connector beyond",
    "weft.connector_cards(uuid,uuid)",
    "pg_catalog.octet_length(p.manifest::text)<=2*weft.plugin_card_bytes()",
    "true",
  ),
  older_job: mutant(
    OLDER,
    "older job",
    "weft.plugin_private_quarantine(text,text,uuid)",
    "if weft.plugin_card_unreadable(target) then",
    "if false then",
  ),
  older_person: mutant(
    OLDER,
    "older person",
    "weft.plugin_private_refuse(text,text,boolean)",
    "if weft.plugin_card_unreadable(target) then",
    "if false then",
  ),
  older_word: mutant(
    OLDER,
    "damaged",
    "weft.plugin_card_unreadable(uuid)",
    "coalesce(\n           nullif(pg_catalog.current_setting('weft.card_bytes', true), '')::integer, 65536)",
    "65536",
  ),
  older_small: mutant(
    OLDER,
    "small",
    "weft.plugin_card_unreadable(uuid)",
    "::integer, 65536)",
    "::integer, 65535)",
  ),
};
