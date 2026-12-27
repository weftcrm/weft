// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the history without an author (0173): one for each guard.
// MUTANT_SUITE=unrecorded-author scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const row = "(uuid,bytea,text,text,text,integer,jsonb)";
const declared = "weft.import_unrecorded(jsonb,text,text)";
const timeline = `weft.import_timeline${row}`;
const subject = `weft.import_subject_base${row}`;
const task = "weft.contact_change_task(uuid,uuid,text,uuid,uuid,text,text,uuid)";
const day = "weft.agenda_for(date,uuid,uuid)";

const BEFORE = "keeps what was imported before the upgrade, and undoes and repeats its merges";
const DECLARED = "stops an import that has no author and does not say so, or says both";
const MISPLACED = "refuses on a note and on a record of a plugin what only an activity can declare";
const CALENDAR =
  "keeps an imported cancellation out of Google Calendar, unless an event is linked to it";
const AUTHOR = "imports a note, an activity and a change of status whose author is not recorded";
const CLOSED = "accepts an assignee who is not recorded only on what is closed or cancelled";
const CANCELLED = "imports a cancelled activity, which stays out of every list of work";
const CONSTRAINT = "refuses in the database an empty author on what was not imported";
const SHOP = "shows a closed activity without an assignee in the shop, and in nobody's own Agenda";
const UNDO = "gives a task back to nobody when its reassignment is undone";

const recorded = (table: string, name: string, fails: string, column: string) =>
  mutant(
    CONSTRAINT,
    fails,
    `constraint weft.${table} ${table}_${name}_recorded`,
    `(${column} IS NOT NULL)`,
    "true",
  );

export const AUTHOR_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  both: mutant(DECLARED, "note both", declared, "or p_row ? p_value", ""),
  onlyTrue: mutant(DECLARED, "note false", declared, "p_row->p_declared<>'true' or", ""),
  plugin: mutant(
    DECLARED,
    "record of a plugin",
    subject,
    "or (item_kind is distinct from 'note' and p_row ? 'authorNotRecorded')",
    "",
  ),
  misplacedCancelled: mutant(
    MISPLACED,
    "database cancelled",
    subject,
    "array['cancelled','assigneeNotRecorded']",
    "array['assigneeNotRecorded']",
  ),
  misplacedAssignee: mutant(
    MISPLACED,
    "database unassigned",
    subject,
    "array['cancelled','assigneeNotRecorded']",
    "array['cancelled']",
  ),
  feed: mutant(
    CALENDAR,
    "not in the feed",
    "weft.calendar_items(uuid)",
    "a.receipt_id is null or weft.activity_live(a) or",
    "true or",
  ),
  linked: mutant(CALENDAR, "linked", "weft.calendar_items(uuid)", "l.value->>'item'", "null::text"),
  ofWeft: mutant(
    CALENDAR,
    "of Weft",
    "weft.calendar_items(uuid)",
    "a.receipt_id is null or weft.activity_live(a)",
    "weft.activity_live(a)",
  ),
  // An open activity has two guards: the import and the constraint of the table.
  closed: mutant(
    CLOSED,
    "both",
    timeline,
    "unassigned := weft.import_unrecorded(p_row,'assignee','assigneeNotRecorded');",
    "unassigned := p_row ? 'assigneeNotRecorded';",
  ),
  done: mutant(
    CANCELLED,
    "done",
    timeline,
    "(p_row->>'completed')::boolean or outcome_key",
    "outcome_key",
  ),
  outcome: mutant(
    CANCELLED,
    "with an outcome",
    timeline,
    "or outcome_key is not null) then",
    ") then",
  ),
  cancelledTask: mutant(CANCELLED, "cancelled complete", task, "or prior.calendar_cancelled", ""),
  editable: mutant(
    CANCELLED,
    "not to change",
    "weft.contact_activities_for(uuid,uuid,text)",
    "and weft.activity_live(s.a)",
    "",
  ),
  noteAuthor: recorded("notes", "author", "note", "author"),
  activityAuthor: recorded("activities", "author", "activity", "created_by"),
  activityAssignee: recorded("activities", "assignee", "assignee", "assignee"),
  statusAuthor: recorded("contact_status_changes", "author", "status", "changed_by"),
  flag: mutant(
    AUTHOR,
    "activity",
    "weft.activity_projection_details(weft.activities,uuid,text)",
    "when p_activity.created_by is null",
    "when false",
  ),
  oldMerge: mutant(
    BEFORE,
    "merge undone",
    "weft.merge_move_digest(text,uuid)",
    "to_jsonb(n) - 'receipt_id'",
    "to_jsonb(n)",
  ),
  oldUnmerge: mutant(
    BEFORE,
    "merge repeated",
    "weft.history_merge_state(uuid,uuid,uuid)",
    "to_jsonb(n) - 'receipt_id'",
    "to_jsonb(n)",
  ),
  shop: mutant(
    SHOP,
    "shop",
    day,
    "a.company_id=company and (a.assignee=any(people) or (p_site is not null and a.assignee is null))",
    "a.company_id=company and a.assignee=any(people)",
  ),
  own: mutant(
    SHOP,
    "own",
    day,
    "a.company_id=company and (a.assignee=any(people) or (p_site is not null and a.assignee is null))",
    "a.company_id=company and (a.assignee=any(people) or a.assignee is null)",
  ),
  nextPage: mutant(
    SHOP,
    "next page",
    day,
    "a.id=p_after and (a.assignee=any(people) or (p_site is not null and a.assignee is null))",
    "a.id=p_after and a.assignee=any(people)",
  ),
  shopDays: mutant(
    SHOP,
    "day of the shop",
    "weft.agenda_days(date,date,boolean,uuid)",
    "or (p_site is not null and a.assignee is null)",
    "",
  ),
  undoOffered: mutant(
    UNDO,
    "offered",
    "weft.history_inverse_s19(uuid,weft.audit_facts)",
    "if replacement.assignee is not null and replacement.assignee is distinct",
    "if replacement.id is not null and replacement.assignee is distinct",
  ),
  undone: mutant(UNDO, "undone", task, "and replacement.assignee is not null", ""),
};
