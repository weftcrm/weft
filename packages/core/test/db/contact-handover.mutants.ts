// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of handing a contact to a colleague (0136): one for each guard.
// MUTANT_SUITE=contact-handover scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const receiver = "weft.contact_receiver_allowed(uuid,weft.contacts)";
const give = "weft.contact_hand_over(uuid,uuid,uuid,uuid,text,text[])";
const ahead = "weft.activity_ahead(weft.activities)";
const page = "weft.contact_handover_for(uuid,uuid)";
const notice = "weft.contact_handover_notice(uuid,text,uuid,uuid)";
const open = "weft.notification_open(uuid)";
const holder = "weft.contact_holder_for(uuid)";
const family = "weft.contact_handover_family(uuid,uuid,uuid)";
const line = "weft.contact_line_open(uuid,weft.contacts,uuid,uuid)";
const running = "weft.contact_handover_running(uuid)";
const waiting = "weft.reply_waiting(weft.conversation_messages)";
const returns = "weft.contact_unmerge_work(uuid,uuid,uuid)";
const inverse = "weft.history_inverse(uuid,weft.audit_facts)";

const GIVE = "lets the owner and the person responsible give, also to themselves, and nobody else";
const WORKS = "asks the colleague for a role that reads the notes and works on the contact";
const REFUSE = "refuses a person who cannot work on the contact, and changes nothing";
const REQUEST = "gives a contact with an open personal data request to the owner only";
const RIGHT = "asks for the right to hand over, which a role of the company may lack";
const REASON = "knows one reason only until a contact can be taken";
const AGENDA = "moves the open tasks and the future calls and meetings of the old person only";
const TELL = "tells each person once, without the name of the contact";
const CASES = "moves the after-sales cases that are still open";
const SEQUENCE =
  "passes a sequence where the new person writes on its line, and stops it elsewhere";
const LINKS = "ends the links, signing requests and consent requests of the old person";
const QUEUE = "takes the contact out of the queue of requests without a person";
const TWO = "lets one of two people win and tells the other who has the contact";
const OFF = "moves the open cases also while the plugin is off";
const LEFT = "refuses the whole hand-over when one open case would stay behind";
const SHARES = "ends the shares of the old person on the contact and its records";
const RESTRICTED = "moves an activity that only the person in charge reads, whoever gives";
const REPLY = "stops a reply that has not left, and lets the new person send it once";
const LINE = "checks the line of a sequence that has no thread yet";
const FAMILY = "offers all the relatives together, and passes them all or none";
const NONE = "does not offer the relatives when one of them cannot pass, and says no more";
const OFFER = "offers the relatives only to a person who reads their names";
const UNDO = "undoes a merge after a hand-over, and gives the open work back with the contact";
const BEFORE = "leaves every activity with its person when no hand-over came after the merge";
const CHANGED = "still refuses to undo a merge whose activities someone changed";
const NAMES = "offers only the colleagues the person may name";
const ERASED = "forgets an erased contact";
const TRACE = "shows from whom and to whom, and lets the new person or the manager give back";
const SINCE = "does not give back a contact that another part of Weft assigned since";
const GONE = "does not give back to a person who cannot receive any more";
const MERGED = "follows the main contact, and returns to its own person when the merge is undone";

export const HANDOVER_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  same: mutant(REFUSE, "same", receiver, "p_receiver<>c.assignee", "true"),
  mergedPage: mutant(MERGED, "absorbed page", page, "and merged_into is null", ""),
  erasedPage: mutant(ERASED, "erased page", page, "and erased_at is null", ""),
  active: mutant(REFUSE, "inactive", receiver, "and u.deactivated_at is null", ""),
  branch: mutant(
    REFUSE,
    "owner of another branch",
    receiver,
    "and c.site_id=any(weft.person_sites(p_receiver))",
    "",
  ),
  reads: mutant(
    WORKS,
    "blind",
    receiver,
    "and '{name,notes,activities}'::text[]<@weft.visible_fields(p_receiver,'contact',c.id,array[c.site_id],p_receiver)",
    "",
  ),
  works: mutant(
    WORKS,
    "reads only",
    receiver,
    "and weft.grant_covers(p_receiver,'contact','update','{notes,activities}',c.id,array[c.site_id],p_receiver)",
    "",
  ),
  request: mutant(
    REQUEST,
    "request",
    receiver,
    "and (not weft.rights_pending(c.id) or weft.conversation_owner(p_receiver))",
    "",
  ),
  reason: mutant(
    REASON,
    "reason",
    give,
    "if p_reason is distinct from 'given' then",
    "if false then",
  ),
  stale: mutant(
    TWO,
    "one winner",
    give,
    "if c.assignee is distinct from p_from then",
    "if false then",
  ),
  receiver: mutant(
    REFUSE,
    "owner of another branch",
    give,
    "if not weft.contact_receiver_allowed(p_to,c) then",
    "if false then",
  ),
  agendaOwner: mutant(
    AGENDA,
    "colleague",
    give,
    "and a.assignee=p_from and weft.activity_ahead(a)",
    "and weft.activity_ahead(a)",
  ),
  agendaOpen: mutant(
    AGENDA,
    "completed task",
    ahead,
    "and a.outcome_code is null and not a.completed",
    "",
  ),
  agendaFuture: mutant(
    AGENDA,
    "past call",
    ahead,
    "and (a.kind='task' or a.scheduled_at>statement_timestamp())",
    "",
  ),
  caseOpen: mutant(
    CASES,
    "closed case",
    give,
    "and a.state not in('resolved','delivered','cancelled') and a.assignee=p_from",
    "and a.assignee=p_from",
  ),
  caseOwner: mutant(
    CASES,
    "colleague case",
    give,
    "and a.state not in('resolved','delivered','cancelled') and a.assignee=p_from",
    "and a.state not in('resolved','delivered','cancelled')",
  ),
  caseBranch: mutant(
    LEFT,
    "left behind",
    give,
    "and weft.after_access_rights(p_to,c,a.order_id,false,a.site_id)",
    "",
  ),
  casePlugin: mutant(
    OFF,
    "plugin off",
    give,
    "weft.after_access_rights(p_to",
    "weft.after_access(p_to",
  ),
  left: mutant(
    LEFT,
    "left behind",
    give,
    "if weft.contact_handover_left(p_contact,p_from)<>'{}' then",
    "if false then",
  ),
  shareOwner: mutant(SHARES, "other person", give, "and s.user_id=p_from", ""),
  restricted: mutant(
    RESTRICTED,
    "restricted",
    "weft.check_task_subjects()",
    "and weft.contact_handover_running(new.contact_id)",
    "and false",
  ),
  recorded: mutant(RESTRICTED, "outside a hand-over", running, "and not e.recorded", ""),
  replyAuthor: mutant(
    REPLY,
    "colleague reply",
    give,
    "and m.author_id=p_from and weft.reply_waiting(m)",
    "and weft.reply_waiting(m)",
  ),
  replyLeft: mutant(REPLY, "gives", waiting, "and m.delivery_status='queued'", ""),
  lineQueue: mutant(LINE, "phone", line, "weft.queue_operator(p_person,q)", "true"),
  lineMailbox: mutant(LINE, "mailbox", line, "b.operator_id=p_person and ", ""),
  sequenceLine: mutant(SEQUENCE, "stops", give, "if e.allowed then", "if true then"),
  sequenceOwner: mutant(SEQUENCE, "colleague sequence", give, "and s.author_id=p_from", ""),
  sequenceReminder: mutant(
    SEQUENCE,
    "reminder",
    give,
    "and weft.web_reminder_managed(s.sequence_id) is null",
    "",
  ),
  linkOwner: mutant(LINKS, "other links", give, "and s.issuer=p_from", ""),
  linkFile: mutant(LINKS, "old links", give, "and a.id=ended.asset_id", "and false"),
  signingOwner: mutant(LINKS, "other links", give, "and r.salesperson=p_from", ""),
  queue: mutant(QUEUE, "other", give, "and weft.meta_contact(contact,site)=p_contact", ""),
  oneNotice: mutant(
    TELL,
    "one notice",
    "weft.activities_notify()",
    "and not weft.contact_handover_running(new.contact_id)",
    "",
  ),
  ownNotice: mutant(GIVE, "own", notice, "if p_recipient=p_actor then return; end if;", ""),
  replaced: mutant(TELL, "replaced", notice, "and subject_id=p_contact", "and false"),
  opensLost: mutant(
    TELL,
    "open lost",
    open,
    "and (weft.notification_view(person,n)->>'canOpen')::boolean",
    "",
  ),
  offersLost: mutant(
    TELL,
    "lost",
    "weft.notification_view(uuid,weft.notifications)",
    "and cardinality(weft.visible_fields(p_person,'contact',c.id,array[c.site_id],c.assignee))>0",
    "",
  ),
  erased: mutant(
    ERASED,
    "erased",
    "weft.notification_visible(uuid,weft.notifications)",
    "and c.erased_at is null",
    "",
  ),
  pageRight: mutant(
    RIGHT,
    "offer",
    page,
    "and weft.grant_covers(viewer,'contact','update','{assignee}',id,array[site_id],assignee)",
    "",
  ),
  people: mutant(REFUSE, "people", page, "weft.contact_receiver_allowed(u.id,c) and ", ""),
  peopleNames: mutant(NAMES, "names", page, "and weft.activity_assignee_allowed(viewer,u.id)", ""),
  familyType: mutant(FAMILY, "offered", family, "and r.type='family'", ""),
  familyTheirs: mutant(FAMILY, "offered", family, "and f.assignee is distinct from p_to", ""),
  familySame: mutant(FAMILY, "subset", give, "if p_family is not null and", "if false and"),
  familyAll: mutant(NONE, "right", family, "bool_and(", "bool_or("),
  familyMany: mutant(NONE, "too many", family, "count(*)>10", "false"),
  familyReceiver: mutant(NONE, "receiver", family, "and weft.contact_receiver_allowed(p_to,f)", ""),
  familyRight: mutant(
    NONE,
    "right",
    family,
    "and weft.grant_covers(p_giver,'contact','update','{assignee}',f.id,array[f.site_id],f.assignee)",
    "",
  ),
  familyName: mutant(
    OFFER,
    "name",
    family,
    "'name'=any(weft.visible_fields(p_giver,'contact',f.id,array[f.site_id],f.assignee))",
    "true",
  ),
  holderStranger: mutant(
    TWO,
    "stranger",
    holder,
    "and a.body->'previous'->>0=weft.require_full_person()::text",
    "",
  ),
  holderLater: mutant(
    TWO,
    "later",
    holder,
    "and f.occurred_at>statement_timestamp()-interval '1 hour'",
    "",
  ),
  undoMerge: mutant(UNDO, "undo", give, "and v.id=any(intact)", "and false"),
  undoMergeOnce: mutant(
    CHANGED,
    "changed activity",
    give,
    "and v.digest=weft.merge_move_digest(v.kind,v.row_id)",
    "",
  ),
  returns: mutant(UNDO, "returns", returns, "if holder=back or", "if true or"),
  returnsMoved: mutant(UNDO, "stays", returns, "and v.row_id=a.id", ""),
  returnsOwner: mutant(
    UNDO,
    "colleague work",
    returns,
    "and a.assignee=holder and weft.activity_ahead(a)",
    "and weft.activity_ahead(a)",
  ),
  returnsAfter: mutant(BEFORE, "no hand-over", returns, "and f.occurred_at>m.merged_at", ""),
  undoSince: mutant(
    SINCE,
    "assigned since",
    inverse,
    "or c.assignee is distinct from (kept->>1)::uuid",
    "",
  ),
  undoLatest: mutant(
    TRACE,
    "latest only",
    inverse,
    "and (l.occurred_at,l.id)>(f.occurred_at,f.id)",
    "and false",
  ),
  undoRight: mutant(
    TRACE,
    "reader",
    inverse,
    "perform weft.audit_admitted('user',p_person::text,f.action_id,1,'contact',c.id);",
    "",
  ),
  undoReceiver: mutant(
    GONE,
    "gone",
    inverse,
    "or not weft.contact_receiver_allowed((kept->>0)::uuid,c)",
    "",
  ),
};
