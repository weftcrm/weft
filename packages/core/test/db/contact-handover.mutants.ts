// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of handing a contact to a colleague (0136): one for each guard.
// MUTANT_SUITE=contact-handover scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const receiver = "weft.contact_receiver_allowed(uuid,weft.contacts)";
const give = "weft.contact_hand_over(uuid,uuid,uuid,uuid,text)";
const ahead = "weft.activity_ahead(weft.activities)";
const page = "weft.contact_handover_for(uuid,uuid)";
const notice = "weft.contact_handover_notice(uuid,text,uuid,uuid)";
const open = "weft.notification_open(uuid)";
const holder = "weft.contact_holder_for(uuid)";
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
const FAMILY = "offers the relatives the person can give, and passes them all or none";
const OFFER = "offers a relative only to a person who reads its name and may give it";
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
  caseOpen: mutant(CASES, "closed case", give, "and a.state in('assigned','scheduled')", ""),
  caseOwner: mutant(
    CASES,
    "colleague case",
    give,
    "and a.state in('assigned','scheduled') and a.assignee=p_from",
    "and a.state in('assigned','scheduled')",
  ),
  caseBranch: mutant(
    CASES,
    "other branch",
    give,
    "and weft.after_access(p_to,c,a.order_id,false,a.site_id)",
    "",
  ),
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
    give,
    "'weft.contact_handover','on'",
    "'weft.contact_handover','off'",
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
  familyType: mutant(FAMILY, "offered", page, "and r.type='family'", ""),
  familyReceiver: mutant(FAMILY, "offered", page, "and weft.contact_receiver_allowed(p_to,f)", ""),
  familyRight: mutant(
    OFFER,
    "right",
    page,
    "and weft.grant_covers(viewer,'contact','update','{assignee}',f.id,array[f.site_id],f.assignee)",
    "",
  ),
  familyName: mutant(
    OFFER,
    "name",
    page,
    "and 'name'=any(weft.visible_fields(viewer,'contact',f.id,array[f.site_id],f.assignee))",
    "",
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
