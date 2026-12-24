// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of records.series (0130), one for each rule. Run them with
// MUTANT_SUITE=record-series scripts/record-mutants.sh.
import type pg from "pg";
import { applyRecordMutant, mutant, type RecordMutant } from "./record-permission.mutants.ts";

const series = "weft.plugin_record_series(bytea,text,uuid,text,text)";
const keep = "weft.keep_record_run()";
const forget = "weft.forget_record_run()";

const ORDER = "gives the records of the prefix in the order of the key, and only them";
const LIMIT = "refuses above 99 records and never cuts the list";
const FIELDS = "gives only the fields that the card may read together with the key";
const PARITY =
  "reads exactly what records.read gives, for each viewer and each state of the people";
const SUBJECT =
  "gives only records in which the contact of the job is a subject, also after a merge";
const CLOSED =
  "refuses with records.read when the job, the plugin or the person no longer allows it";
const WIRING = "asks the same functions as records.read: when one refuses, both refuse";
const HIGHEST =
  "keeps the highest number after a record is lost, and says it only to who reads the numbering";
const WITHDRAWN =
  "stops at once when consent is withdrawn, then keeps no number of the erased records";

export const MUTANTS: Readonly<Record<string, RecordMutant>> = {
  order: mutant(
    ORDER,
    "records",
    series,
    `order by d.record_key collate "C"),'[]')`,
    `order by d.record_key collate "C" desc),'[]')`,
  ),
  contact: mutant(ORDER, "records", series, "and d.contact_id=p_target ", ""),
  prefix_contact: mutant(
    ORDER,
    "records",
    series,
    "<p_prefix||'{'\n      union all",
    "<'z'\n      union all",
  ),
  prefix_company: mutant(
    ORDER,
    "records",
    series,
    "<p_prefix||'{'\n          and weft.purpose_subjects",
    "<'z'\n          and weft.purpose_subjects",
  ),
  prefix_shape: mutant(
    "refuses a prefix that is not the start of a numbering",
    "database prefix",
    series,
    "if (p_prefix ~ '^[a-z0-9][a-z0-9_-]{0,60}[_-]$') is not true then",
    "if p_prefix is null then",
  ),
  limit: mutant(LIMIT, "100 records", series, "count(*)>99", "count(*)>100"),
  limit_low: mutant(LIMIT, "99 records", series, "count(*)>99", "count(*)>98"),
  silent_cut: mutant(LIMIT, "100 records", series, "limit 100", "limit 99"),
  fields: mutant(FIELDS, "fields", series, "where key=any(readable)", "where true"),
  key: mutant(
    FIELDS,
    "no key",
    series,
    "'read',array['record_key',f])\n      else",
    "'read',array[f])\n      else",
  ),
  visibility: mutant(
    PARITY,
    "parity owner course.steps",
    series,
    "and weft.company_link(viewer,d.id,false) is not null",
    "",
  ),
  subject: mutant(
    SUBJECT,
    "left",
    series,
    "and weft.purpose_subjects(d.id) && (select weft.purpose_tree(p_target))",
    "",
  ),
  merged: mutant(
    SUBJECT,
    "merged",
    series,
    "(select weft.purpose_tree(p_target))",
    "array[p_target]",
  ),
  context: mutant(
    CLOSED,
    "series expired",
    series,
    `if ctx.id is null then return '{"status":"denied"}'; end if;`,
    "ctx.id:=coalesce(ctx.id,(select id from weft.plugin_contexts where token_hash=p_token));",
  ),
  company_type: mutant(
    CLOSED,
    "company type",
    series,
    "weft.company_only(card.manifest,p_resource) or ",
    "",
  ),
  company_job: mutant(CLOSED, "company job", series, " or p_target=tenant", ""),
  budget: mutant(CLOSED, "budget", series, "calls_used=calls_used+1", "calls_used=calls_used"),
  access: mutant(
    WIRING,
    "series weft.company_access(uuid,text,text)",
    series,
    " or not weft.company_access(viewer,p_plugin,p_resource)",
    "",
  ),
  waiting: mutant(
    WITHDRAWN,
    "waiting",
    series,
    "if weft.purpose_stopped(card.id,p_resource,array[p_target]) then",
    "if false then",
  ),
  shared: mutant(
    "hides a shared record while the erasure of its other person waits",
    "shared",
    series,
    "and not weft.purpose_stopped(card.id,p_resource,weft.purpose_subjects(d.id))",
    "",
  ),
  moment: mutant(
    "reads the records and the number of one moment while two sessions write",
    "moment",
    series,
    "    into answer from page d;",
    `    into answer from page d;
  answer:=answer||jsonb_build_object('highest',(select r.run||r.last from weft.plugin_record_runs r
    where r.plugin=card.id and r.resource=p_resource and r.run=p_prefix));`,
  ),
  own_numbering: mutant(
    HIGHEST,
    "nothing to say",
    series,
    "and exists(select from page o where weft.record_run(o.record_key)=p_prefix)",
    "",
  ),
  same_numbering: mutant(
    HIGHEST,
    "other numbering",
    series,
    "where weft.record_run(o.record_key)=p_prefix",
    "",
  ),
  lost: mutant(HIGHEST, "lost", forget, "if weft.purpose_engine_active() then", "if true then"),
  lower: mutant(
    HIGHEST,
    "lower",
    keep,
    "case when excluded.last::numeric>r.last::numeric then excluded.last else r.last end",
    "excluded.last",
  ),
  numeric: mutant(
    HIGHEST,
    "numeric",
    keep,
    "excluded.last::numeric>r.last::numeric",
    "excluded.last>r.last",
  ),
  erased: mutant(
    WITHDRAWN,
    "after the sweep",
    forget,
    "if weft.purpose_engine_active() then",
    "if false then",
  ),
};

export const applyMutant = (admin: pg.Client | pg.Pool, name: string | undefined) =>
  applyRecordMutant(admin, name, MUTANTS);
