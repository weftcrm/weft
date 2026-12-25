// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of moving, cancelling and closing a call or an appointment (0154), and of the colleague
// who follows it (0155): one for each guard.
// MUTANT_SUITE=appointment scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const change = "weft.contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)";
const writable = "weft.appointment_writable(uuid,weft.activities)";
const revision = "weft.appointment_revision(weft.activities)";
const page = "weft.appointment_changes_for(uuid[])";
const reminded = "weft.appointment_reminded(uuid,uuid)";
const settle = "weft.web_reminder_settle(uuid)";
const resume = "weft.appointment_resume(weft.activities)";
const closing = "weft.appointment_closing(weft.activities)";
const reopened = "weft.appointment_reopened(weft.activities)";
const calendar = "weft.appointment_calendar(weft.activities,boolean)";
const inverse = "weft.history_inverse_s19(uuid,weft.audit_facts)";
const person = "weft.person_request(uuid,text)";
const receiver = "weft.appointment_receiver_allowed(uuid,uuid,weft.activities)";
const people = "weft.appointment_people(uuid,uuid[])";
const add = "weft.contact_add_activity(uuid,uuid,text,text,text,uuid)";

const MOVE = "moves the same row, in the zone of the shop";
const CLOSE = "closes with an active outcome of the settings and leaves what is still to do";
const CANCEL = "cancels, leaves the Agenda, stays with the contact and comes back";
const TWO = "lets one of two people win, and a retry changes nothing twice";
const ELSE = "asks again after a change that did not come from this page";
const WHO = "asks for the right to work on the activities of the contact";
const TASK = "leaves a task to its own operations";
const ABOUT = "asks for the right on each person that the appointment is about";
const RESTRICTED = "keeps a restricted appointment with the people who may read it";
const SHOP = "keeps the appointment of another shop from who does not read it after a merge";
const BACK = "sends one message when the time comes back before it leaves";
const HANDED = "says that a message already with the provider cannot come back";
const PASSED = "says nothing about an old time that has passed";
const REPEAT = "does not repeat a time that the customer already has";
const STOPS = "stops with a cancellation or an outcome and is planned again by the undo";
const OVER = "plans nothing for an appointment that is over";
const FOLLOW = "stops what an outcome started when it is undone, and goes on when it returns";
const PAUSED = "brings a paused reminder back as paused";
const GOOGLE = "follows a future event of Weft and lets go of one born in Google";
const HISTORY = "shows the change in the history and undoes it from there";
const MERGE = "follows a merge and its undo";
const RIGHTS = "gives the changes to the person and forgets them with the person";
const YEAR = "keeps a change for 365 days and then offers no undo";
const CHOICE = "follows a new one when they can see the contact, and nobody else does";
const LEFT = "leaves out who has left the company, without a word to who does not know the people";
const GIVEN = "receives one that exists, and the undo gives it back";
const RETURNS = "goes to one of two colleagues, and does not come back to who may not follow it";
const UNREAD = "does not receive what they may not read of this contact";
const CUSTOMER = "changes nothing for the customer";
const CALENDARS = "leaves the calendar of the first person and enters the one of the colleague";

export const APPOINTMENT_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  hour: mutant(
    MOVE,
    "skipped hour",
    change,
    "if replacement.scheduled_at is null then",
    "if false then",
  ),
  unknown: mutant(
    CLOSE,
    "unknown outcome",
    change,
    "limit 1) is not true then",
    "limit 1) is false then",
  ),
  inactive: mutant(
    CLOSE,
    "switched off outcome",
    change,
    "limit 1) is not true then",
    "limit 1) is null then",
  ),
  closed: mutant(CLOSE, "closed twice", change, "or prior.outcome_code is not null", ""),
  cancelled: mutant(CANCEL, "closed after its end", change, " or prior.calendar_cancelled", ""),
  stale: mutant(TWO, "two at once", change, "weft.appointment_revision(prior)<>p_revision or", ""),
  again: mutant(
    TWO,
    "same content, later change",
    revision,
    "and h.task_id=a.id",
    "and h.task_id=a.id and false",
  ),
  undone: mutant(
    TWO,
    "undone twice",
    change,
    "not weft.history_task_matches(company,p_revision,target,null)",
    "false",
  ),
  time: mutant(ELSE, "changed by Google", revision, "extract(epoch from a.scheduled_at)", "0"),
  title: mutant(ELSE, "changed by title", revision, "a.title,", ""),
  person: mutant(ELSE, "changed by person", revision, "a.assignee,", ""),
  contact: mutant(MERGE, "page of before the merge", revision, "a.contact_id,", ""),
  target: mutant(
    WHO,
    "another contact",
    change,
    "a.id=target and a.contact_id=p_contact",
    "a.id=target",
  ),
  controls: mutant(
    WHO,
    "no controls",
    page,
    "and weft.grant_covers(me.person,'contact','update','{activities}',c.id,array[c.site_id],c.assignee)",
    "",
  ),
  kind: mutant(TASK, "a task", writable, "a.kind in('call','meeting') and", ""),
  subjects: mutant(
    ABOUT,
    "another person",
    writable,
    "and weft.subjects_visible(p_person,'activity',a.id,true)",
    "",
  ),
  refused: mutant(
    TASK,
    "a task",
    change,
    "weft.appointment_writable(person,prior) is not true",
    "false",
  ),
  offered: mutant(
    RESTRICTED,
    "restricted undo",
    inverse,
    "weft.appointment_writable(p_person,active_task) is not true",
    "false",
  ),
  shop: mutant(
    SHOP,
    "other shop, controls",
    writable,
    `weft.task_origin_writable(p_person,a.company_id,a.contact_id,a.origin_id)
    and weft.activity_origin_visible(p_person,a) and`,
    "",
  ),
  queued: mutant(
    STOPS,
    "queue emptied",
    change,
    "and m.delivery_status='queued'",
    "and m.delivery_status='none'",
  ),
  key: mutant(
    BACK,
    "one message",
    "weft.web_reminder_step(uuid,timestamp with time zone)",
    "coalesce(':'||nullif(count(*),0),'')",
    "left(count(*)::text,0)",
  ),
  told: mutant(
    HANDED,
    "first time again",
    "weft.web_reminder_step(uuid,timestamp with time zone)",
    "or e.activity_id is not null and id is distinct from (weft.appointment_reminded(tenant,e.activity_id)).id",
    "",
  ),
  handed: mutant(HANDED, "handed over", reminded, ",'uncertain')", ")"),
  instant: mutant(
    HANDED,
    "new reminder",
    settle,
    "and e.anchor_at=(m.web_appointment->>'at')::timestamptz",
    "",
  ),
  arrived: mutant(
    HANDED,
    "the new time arrived",
    page,
    "((r.m).web_appointment->>'at')::timestamptz<>(w.a).scheduled_at",
    "true",
  ),
  passed: mutant(
    PASSED,
    "old time passed",
    page,
    "and ((r.m).web_appointment->>'at')::timestamptz>statement_timestamp()",
    "",
  ),
  settled: mutant(
    REPEAT,
    "already told",
    "weft.web_reminder_trigger()",
    "perform weft.web_reminder_settle(new.id);",
    "",
  ),
  restored: mutant(
    STOPS,
    "planned again",
    "weft.activity_cancel_change()",
    "perform weft.appointment_resume(new);",
    "null;",
  ),
  reopened: mutant(
    STOPS,
    "planned again",
    reopened,
    "if weft.activity_live(a) then perform weft.appointment_resume(a); end if;",
    "",
  ),
  before: mutant(
    OVER,
    "moved to the past",
    change,
    "if replacement.scheduled_at<=clock_timestamp() then",
    "if false then",
  ),
  back: mutant(
    OVER,
    "back from the past",
    change,
    "perform weft.appointment_resume(replacement);",
    "null;",
  ),
  over: mutant(OVER, "opened in the past", resume, "a.scheduled_at<=clock_timestamp()", "false"),
  followUps: mutant(
    FOLLOW,
    "stopped by the undo",
    reopened,
    "and state in('active','paused')",
    "and state='none'",
  ),
  completion: mutant(
    FOLLOW,
    "no completion",
    reopened,
    "source_kind='activity_outcome'",
    "source_kind='none'",
  ),
  returns: mutant(FOLLOW, "goes on", closing, "x.stop_reason='activity_reopened'", "false"),
  series: mutant(FOLLOW, "one series", closing, "and o.state in('active','paused')", "and false"),
  pausedAgain: mutant(
    FOLLOW,
    "still paused",
    closing,
    "case when paused_before_cancel then 'paused' else 'active' end",
    "'active'",
  ),
  paused: mutant(PAUSED, "paused before", resume, "when paused_before_cancel then 'paused'", ""),
  pausedClose: mutant(
    PAUSED,
    "paused before",
    change,
    "paused_before_cancel=(state='paused')",
    "paused_before_cancel=false",
  ),
  woken: mutant(
    GOOGLE,
    "woken by a move",
    change,
    "perform weft.appointment_calendar(prior,p_operation='undo');",
    "",
  ),
  twice: mutant(GOOGLE, "not twice", calendar, "then l.value-'state'", "then l.value"),
  one: mutant(
    GOOGLE,
    "one event",
    calendar,
    "p_back and not exists(",
    "p_back and not exists(select where false) or exists(",
  ),
  born: mutant(GOOGLE, "born in Weft", page, "and (l.value->>'external')::boolean)", ")"),
  history: mutant(
    SHOP,
    "other shop, history",
    "weft.history_fact_visible_s20(uuid,text,uuid,text[],weft.audit_facts,boolean)",
    ",'core.contact.appointment_changed'",
    "",
  ),
  captured: mutant(
    HISTORY,
    "in the history",
    "weft.capture_history_inverse()",
    ",'core.contact.appointment_changed'",
    "",
  ),
  exported: mutant(RIGHTS, "outcome in the export", person, "g.code=a.outcome_code", "false"),
  exportedChange: mutant(
    RIGHTS,
    "cancellation in the export",
    person,
    "'calendarCancelled',before_row->'calendar_cancelled',",
    "",
  ),
  expired: mutant(YEAR, "too late", change, "and h.expires_at>clock_timestamp()", ""),
  hidden: mutant(YEAR, "no undo offered", page, "and x.expires_at>statement_timestamp()", ""),
  receiverShop: mutant(
    CHOICE,
    "not of the shop",
    receiver,
    "and c.site_id=any(weft.person_sites(p_receiver))",
    "",
  ),
  receiverReads: mutant(
    CHOICE,
    "does not see the contact",
    receiver,
    "and 'activities'=any(weft.visible_fields(p_receiver,'contact',c.id,array[c.site_id],c.assignee))",
    "",
  ),
  receiverOrigin: mutant(
    UNREAD,
    "came from another shop",
    receiver,
    "and weft.activity_origin_visible(p_receiver,a)",
    "",
  ),
  receiverKnown: mutant(
    LEFT,
    "left the company",
    receiver,
    "weft.activity_assignee_allowed(p_person,p_receiver)",
    "true",
  ),
  addNobody: mutant(
    CHOICE,
    "nobody",
    add,
    "if not weft.activity_assignee_allowed(person, assignee) then",
    "if false then",
  ),
  addAnybody: mutant(
    CHOICE,
    "does not see the contact",
    add,
    "if p_kind <> 'task' and weft",
    "if false and weft",
  ),
  listGone: mutant(LEFT, "left the company", people, "and u.deactivated_at is null", ""),
  listUnknown: mutant(
    LEFT,
    "does not know the people",
    people,
    "and weft.person_name_for(p_person,u.id) is not null",
    "",
  ),
  listShop: mutant(CHOICE, "everybody", people, "where c.site_id=any(t.sites)", ""),
  listReads: mutant(CHOICE, "in the list", people, "filter(where m.reads)", ""),
  listLeft: mutant(CHOICE, "somebody is left out", people, "coalesce(k.left_out,false)", "false"),
  listOrigin: mutant(UNREAD, "came from another shop", page, "or p.people<>t.people", ""),
  given: mutant(
    GIVEN,
    "does not see the contact",
    change,
    "else weft.appointment_receiver_allowed(person,replacement.assignee,prior) end",
    "else true end",
  ),
  givenBack: mutant(
    RETURNS,
    "back to who left",
    change,
    "then weft.activity_assignee_allowed(person,replacement.assignee)",
    "then true",
  ),
  follower: mutant(
    GIVEN,
    "not of the shop",
    page,
    "and p.people@>jsonb_build_array(jsonb_build_object('id',(w.a).assignee))",
    "",
  ),
  sameMessage: mutant(
    CUSTOMER,
    "same message",
    change,
    `and (replacement.scheduled_at,replacement.outcome_code,replacement.calendar_cancelled)
        is distinct from (prior.scheduled_at,prior.outcome_code,prior.calendar_cancelled)`,
    "",
  ),
  second: mutant(
    CALENDARS,
    "entered the second",
    change,
    "if replacement.assignee<>prior.assignee then perform",
    "if false then perform",
  ),
  kept: mutant(CALENDARS, "only born in Google", page, "and b.person<>(w.a).assignee", ""),
  google: mutant(CALENDARS, "said after", page, "and b.person=(w.a).assignee", ""),
};
