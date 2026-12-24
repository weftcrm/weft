// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the linked record types of interactive operations (0137) and of the
// contacts merged into the one of a job (0142), one for each rule. Run
// them with MUTANT_SUITE=linked-records scripts/record-mutants.sh.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const scope = "weft.interactive_scope(jsonb,jsonb,text)";
const linked = "weft.interactive_linked()";
const own = "weft.interactive_own(weft.plugin_contexts,weft.plugin_company_records)";
const enter = "weft.interactive_enter(bytea,text,uuid,text,boolean)";
const page = "weft.interactive_page(weft.plugin_contexts,text,text,text[],text,text,integer)";
const read = "weft.interactive_record_read(bytea,text,uuid,text,text,text[])";
const readable = "weft.interactive_readable(weft.plugin_contexts,text,uuid[])";
const write = "weft.interactive_record_write(bytea,text,uuid,text,text,text,jsonb,integer,uuid)";
const series = "weft.interactive_record_series(bytea,text,uuid,text,text)";
const start = "weft.interactive_start(bytea,text,uuid)";

const merged = "weft.merged_from(weft.plugin_contexts)";
const reads = "weft.context_reads(weft.plugin_contexts,weft.plugins,weft.plugin_company_records)";

const LIST =
  "tells a job the contacts merged into its own, at every level, that the person may see";
const EXACT = "names an absorbed contact exactly when the job reads a record of it";
const ONLY = "names an absorbed contact only for the records that this operation can read";
const LIVE = "gives the list only to the live context of that contact";
const SAVES = "saves a step for the contact, and reads it back alone and in its series";
const SHARED = "treats a visits.step of two people as a key never used";
const LINKS = "counts a link that ended, and joins the contacts that were merged";
const TYPES = "keeps every other type out, whatever the card in the database says";
const ALONE = "creates only for the contact alone, and changes nothing";
const AGAIN = "proves again that the operation names the type of a record";
const RACE =
  "answers as for a key never used when a visits.joint gives its key to a restricted record during the read";
const SESSION = (name: string) =>
  `gives nothing when the session ends between the statements of a ${name}`;
const VIEWER = "ctx.person=weft.require_web_credential()";
const ending = (name: string) =>
  `gives no answer from a record that ${name} after records.series of a show`;

export const RECORD_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  merged_level: mutant(
    LIST,
    "every level",
    merged,
    "unnest(weft.purpose_tree(ctx.target)) m(id)",
    "(select id from weft.contacts where merged_into=ctx.target) m(id)",
  ),
  merged_self: mutant(LIST, "every level", merged, "m.id<>ctx.target", "true"),
  merged_ended: mutant(ONLY, "ended link", merged, "and s.ended_at is null", ""),
  merged_link: mutant(
    EXACT,
    "seller, ordinary",
    reads,
    "weft.company_link(ctx.person,d.id,false) is not null",
    "true",
  ),
  // The rule of the review: the contact is visible, not its records.
  merged_visible: mutant(
    EXACT,
    "seller, restricted",
    merged,
    "where m.id<>ctx.target",
    `join weft.contacts c on c.id=m.id where weft.company_contact_allowed(ctx.person,c,false,false)
      and m.id<>ctx.target`,
  ),
  merged_alone: mutant(
    ONLY,
    "two people",
    reads,
    "weft.interactive_alone(d.id,ctx.target)",
    "true",
  ),
  merged_type: mutant(
    ONLY,
    "a type that the other operation does not name",
    reads,
    "='linked')",
    " is distinct from 'none')",
  ),
  merged_declared: mutant(
    ONLY,
    "a type that the card does not read",
    reads,
    "weft.company_declared(card.manifest,d.resource,'read',array[f])",
    "true",
  ),
  merged_stopped: mutant(
    ONLY,
    "stopped by an erasure",
    reads,
    "not weft.purpose_stopped(card.id,d.resource,weft.purpose_subjects(d.id)||ctx.target)",
    "true",
  ),
  merged_context: mutant(
    LIVE,
    "interactive context",
    "weft.plugin_records_start(bytea,text,uuid)",
    "ctx.id is not null",
    "true",
  ),
  merged_during: mutant(
    "saves nothing when contacts are merged or separated during the job",
    "merged",
    start,
    "'mergedFrom',weft.merged_from(ctx)",
    "'mergedFrom','[]'::jsonb",
  ),
  listed: mutant(TYPES, "not listed", scope, "action->'linked' ? resource", "true"),
  evidence: mutant(
    TYPES,
    "evidence",
    scope,
    "is not true then 'linked'",
    "is not null then 'linked'",
  ),
  many: mutant(TYPES, "too many", enter, "jsonb_array_length(action->'linked')>8", "false"),
  // A read by key holds without the policy too, so the series shows it.
  policy: mutant(SHARED, "shared series", linked, "and c.call_linked", "and false"),
  policy_ended: mutant(LINKS, "ended series", linked, "and c.call_linked", "and false"),
  merged: mutant(
    LINKS,
    "merged",
    "weft.interactive_alone(uuid,uuid)",
    "weft.conversation_contact(s.subject_id)",
    "s.subject_id",
  ),
  unbound: mutant(
    SAVES,
    "save",
    "weft.interactive_alone(uuid,uuid)",
    "select not exists(",
    "select exists(select from weft.record_subjects s where s.record_id=item) and not exists(",
  ),
  consent: mutant(
    "keeps a consent whose proof belongs to two people",
    "shared proof",
    enter,
    "call_linked=scope='linked'",
    "call_linked=true",
  ),
  page: mutant(SHARED, "own", page, "r.company_scoped<>ctx.call_linked", "r.company_scoped"),
  row: mutant(RACE, "during", page, "weft.interactive_own(ctx,r)", "true"),
  never: mutant(RACE, "during", read, "ctx.call_linked or ctx.call_target=ctx.company_id", "false"),
  open: mutant(
    "leaves an ordinary read as it was after a write before the check",
    "after",
    write,
    "if tried then",
    `if tried is not true then return '{"status":"denied"}'; end if; if tried then`,
  ),
  open_update: mutant(
    "leaves an ordinary read as it was after an update",
    "after",
    write,
    "if tried then",
    `if p_op='update' then return '{"status":"denied"}'; end if; if tried then`,
  ),
  identity: mutant(
    "gives nothing and saves nothing with another proof under the same key, for a save",
    "same key",
    start,
    "'evidence',evidence",
    "'evidence',null",
  ),
  ids: mutant(SAVES, "series", series, "return answer;", "return answer-'ids';"),
  alone: mutant(
    ending("gets a second person"),
    "gets a second person",
    own,
    "weft.interactive_alone(d.id,ctx.target)",
    "true",
  ),
  link: mutant(
    ending("loses its person"),
    "loses its person",
    own,
    "weft.company_link(ctx.person,d.id,false) is not null",
    "true",
  ),
  charge: mutant(
    "gives a restricted record only to the person in charge, and proves it again",
    "colleague",
    own,
    "weft.company_link(ctx.person,d.id,false) is not null",
    "true",
  ),
  stopped: mutant(
    ending("is stopped by an erasure"),
    "is stopped by an erasure",
    own,
    "not weft.purpose_stopped(d.plugin,d.resource,weft.purpose_subjects(d.id))",
    "true",
  ),
  checked: mutant(
    AGAIN,
    "listed",
    readable,
    "when 'linked' then weft.interactive_own(ctx,d)",
    "else weft.interactive_own(ctx,d)",
  ),
  removed: mutant(
    ending("is removed"),
    "is removed",
    readable,
    "(select count(distinct r) from unnest(p_read) r)=",
    "0<=",
  ),
  update: mutant(ALONE, "update", write, "(p_op='create' or not ctx.call_linked)", "true"),
  taken: mutant(
    SHARED,
    "shared key",
    write,
    "if tried and ctx.call_linked and answer",
    "if false and answer",
  ),
  people: mutant(
    ALONE,
    "two people",
    write,
    "is distinct from jsonb_build_array(p_target)",
    "= '[]'",
  ),
  proof: mutant(
    "tells the operation who asks, and which record proves the consent",
    "start",
    start,
    "and weft.valid_evidence(",
    "and true or weft.valid_evidence(",
  ),
  branch: mutant(
    "gives nothing when the contact moves to another branch during a save",
    "moved",
    start,
    "'site',c.site_id",
    "'site',null",
  ),
  branch_right: mutant(
    "tells the branch only to a person who may open the contact at that moment",
    "closed branch",
    start,
    ")).id is not null;",
    ")).id is not null or true;",
  ),
  session: mutant(SESSION("start"), "ended session", start, VIEWER, "true"),
  session_page: mutant(SESSION("read"), "ended session", page, VIEWER, "true"),
};
