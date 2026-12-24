// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of records.series (0132), one for each rule. Run them with
// MUTANT_SUITE=record-series scripts/record-mutants.sh.
import type { RecordMutant } from "./record-permission.mutants.ts";

const series = "weft.record_series(bytea,text,uuid,text,text)";
const keep = "weft.keep_record_run()";
const forget = "weft.forget_record_run()";
const leave = "weft.forget_lost_numbers()";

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
const REVOKED = "gives no record when the right goes away between the first check and the read";
const WORK = "does the same work whatever the number of hidden records";
const RESIDUE = "keeps no number of a lost record after its person is gone";

const mutant = (test: string, fails: string, fn: string, from: string, to: string) =>
  ({ test, fails, fn, from, to }) satisfies RecordMutant;

export const RECORD_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  order: mutant(
    ORDER,
    "records",
    series,
    `where key=any(readable))
        order by d.record_key collate "C"`,
    `where key=any(readable))
        order by d.record_key collate "C" desc`,
  ),
  prefix: mutant(
    ORDER,
    "records",
    series,
    "<p_prefix||'{'\n        and weft.company_link",
    "<'z'\n        and weft.company_link",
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
  key: mutant(FIELDS, "no key", series, "'read',array['record_key',f])", "'read',array[f])"),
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
    "l.company_id=tenant and l.subject_id=p.id",
    "l.company_id=tenant",
  ),
  merged: mutant(
    SUBJECT,
    "merged",
    series,
    "unnest(weft.purpose_tree(p_target))",
    "unnest(array[p_target])",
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
  unsupported: mutant(
    "refuses a type of one contact with its own reason, and keeps no number for it",
    "contact type",
    series,
    "unsupported_type",
    "denied",
  ),
  ids: mutant(
    "keeps the IDs of the records inside the database",
    "public answer",
    "weft.plugin_record_series(bytea,text,uuid,text,text)",
    "-'ids'",
    "",
  ),
  internal: mutant(
    "refuses the function with the IDs to every role of the application",
    "internal function",
    series,
    "end $function$",
    `end $function$;
grant execute on function ${series} to weft_business`,
  ),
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
    "and not weft.purpose_stopped(card.id,p_resource,array[p_target])",
    "",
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
  same_rights: mutant(
    REVOKED,
    "right taken away",
    series,
    "(weft.plugin_context_for(p_token,viewer,p_plugin,'core.plugin.records@1',p_target,clock_timestamp())).id is not null\n      and viewer=",
    "viewer=",
  ),
  hidden_work: mutant(
    WORK,
    "pages of hidden records",
    series,
    "l.ended_at from weft.record_subjects l\n        where l.company_id=tenant and l.subject_id=p.id offset 0) s\n      where ",
    "l.ended_at,l.subject_id from weft.record_subjects l\n        where l.company_id=tenant offset 0) s\n      where s.subject_id=p.id and ",
  ),
  residue: mutant(RESIDUE, "withdrawn", leave, "r.lost && weft.purpose_tree(person)", "false"),
  residue_merged: mutant(RESIDUE, "erased", leave, "weft.purpose_tree(person)", "array[person]"),
  residue_other: mutant(
    RESIDUE,
    "exported",
    forget,
    "lost=case when r.last=number then people else r.lost end",
    "lost=people",
  ),
  lost: mutant(HIGHEST, "lost", forget, "erasing and r.last=number", "r.last=number"),
  lower: mutant(
    HIGHEST,
    "lower",
    keep,
    "last=case when excluded.last::numeric>=r.last::numeric then excluded.last else r.last end",
    "last=excluded.last",
  ),
  numeric: mutant(
    HIGHEST,
    "numeric",
    keep,
    "last=case when excluded.last::numeric>=r.last::numeric",
    "last=case when excluded.last>=r.last",
  ),
  erased: mutant(
    "erases with the person the number of a record that was lost before",
    "erased without a link",
    forget,
    "erasing and r.last=number",
    "false",
  ),
};
