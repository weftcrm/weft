// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of handing a contact to a colleague (0144), of taking one over (0146) and of giving
// those of a colleague who leaves (0151): one for each guard.
// MUTANT_SUITE=contact-handover scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const receiver = "weft.contact_receiver_allowed(uuid,weft.contacts)";
const give = "weft.contact_handover_move(uuid,uuid,uuid,uuid,text,text[])";
const door = "weft.contact_hand_over(uuid,uuid,uuid,uuid,text,text[])";
const match = "weft.contact_take_match(uuid,text,text,text)";
const offer = "weft.contact_take_for(text,text,text)";
const left = "weft.contact_giver_left(uuid,weft.audit_facts)";
const spent = "weft.contact_takes_spent(uuid)";
const take = "weft.contact_take(uuid,uuid,uuid,text,text,text,text[],uuid)";
const ahead = "weft.activity_ahead(weft.activities)";
const page = "weft.contact_handover_for(uuid,uuid)";
const notice = "weft.contact_handover_notice(uuid,text,uuid,uuid,integer)";
const open = "weft.notification_open(uuid)";
const holder = "weft.contact_holder_for(uuid)";
const family = "weft.contact_handover_family(uuid,uuid,uuid)";
const line = "weft.contact_line_open(uuid,weft.contacts,uuid,uuid)";
const running = "weft.contact_handover_running(uuid)";
const waiting = "weft.reply_waiting(weft.conversation_messages)";
const returns = "weft.contact_unmerge_work(uuid,uuid,uuid)";
const shared = "weft.contact_shared_work(uuid[],uuid[])";
const allowed = "weft.contact_group_allowed(uuid,uuid)";
const groupDoor = "weft.contact_hand_over_group(uuid,uuid,uuid,uuid,text[],uuid)";
const groupPage = "weft.contact_group_for(uuid,uuid,uuid[])";
const visible = "weft.notification_visible(uuid,weft.notifications)";
const view = "weft.notification_view(uuid,weft.notifications)";
const plan = "weft.review_plan(text,uuid,jsonb,uuid)";
const inverse = "weft.history_inverse(uuid,weft.audit_facts)";

const GIVE = "lets the owner and the person responsible give, also to themselves, and nobody else";
const WORKS = "asks the colleague for a role that reads the notes and works on the contact";
const REFUSE = "refuses a person who cannot work on the contact, and changes nothing";
const REQUEST = "gives a contact with an open personal data request to the owner only";
const RIGHT = "asks for the right to hand over, which a role of the company may lack";
const REASON = "gives only, and leaves taking a contact to its own call";
const AGENDA = "moves the open tasks and the future calls and meetings of the old person only";
const TELL = "tells each person once, without the name of the contact";
const CASES = "moves the after-sales cases that are still open";
const SEQUENCE =
  "passes a sequence where the new person writes on its line, and stops it elsewhere";
const SILENT =
  "does not tell who takes about a restricted activity that stays with the former person";
const LINKS = "ends the links, signing requests and consent requests of the old person";
const QUEUE = "takes the contact out of the queue of requests without a person";
const TWO = "lets one of two people win and tells the other who has the contact";
const OFF = "moves the open cases also while the plugin is off";
const LEFT = "refuses the whole hand-over when one open case would stay behind";
const SHARES = "ends the shares of the old person on the contact and its records";
const RESTRICTED = "moves an activity that only the person in charge reads, whoever gives";
const KEEPS = "keeps an open restricted activity about another contact with the old person";
const HIDDEN = "leaves as it is an activity that was hidden before, and does not count it";
const FIRST = "chooses the first of several other contacts, and says how many stay";
const RELATIVES =
  "passes a restricted activity about two relatives with both, and keeps one about a third";
const TELLS = "tells the person who gives what stays, alone and with the relatives";
const STAYED = "undoes a merge whose activity stayed with the old person, and leaves it there";
const DIVIDES = "divides the restricted work of two merged contacts between their persons";
const REPLY = "stops a reply that has not left, and lets the new person send it once";
const LINE = "checks the line of a sequence that has no thread yet";
const FAMILY = "offers all the relatives together, and passes them all or none";
const NONE = "does not offer the relatives when one of them cannot pass, and says no more";
const OFFER = "offers the relatives only to a person who reads their names";
const UNDO = "undoes a merge after a hand-over, and gives the open work back with the contact";
const BEFORE = "leaves every activity with its person when no hand-over came after the merge";
const CHANGED = "still refuses to undo a merge whose activities someone changed";
const NAMED = "asks also for the name when more people have the number";
const COLLEAGUE = "offers it to a colleague of the site who may receive it, and to nobody else";
const PRICE = "says in the check on duplicates that it can be taken, for the price of that check";
const TEN = "stops at ten contacts in a day, and lets the last take bring its family";
const TRACED = "keeps the trace, and lets the new person or the responsible give it back";
const LEAVER = "takes the contact of a colleague who has left, and says why it cannot go back";
const TOGETHER = "takes all the relatives or none, and counts them without a name";
const NAMES = "offers only the colleagues the person may name";
const ERASED = "forgets an erased contact";
const TRACE = "shows from whom and to whom, and lets the new person or the manager give back";
const SINCE = "does not give back a contact that another part of Weft assigned since";
const GONE = "does not give back to a person who cannot receive any more";
const MERGED = "follows the main contact, and returns to its own person when the merge is undone";
const RESPONSIBLE = "lets only the owner and the person responsible give them";
const GROUP = "tells each person once for the whole group, and opens none of the contacts";
const STAY = "leaves those that cannot pass, says why, and passes the others";
const READABLE = "names a contact only to a person who reads its name";
const HUNDRED = "takes a hundred contacts at most";
const PROPOSAL = "gives one contact alone, to a colleague, and only what its person reads";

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
    door,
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
    "if weft.contact_handover_left(p_contact,p_from,hidden)<>'{}' then",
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
  shared: mutant(
    KEEPS,
    "announced",
    shared,
    "having bool_or(c.id<>all(p_passing))",
    "having false",
  ),
  sharedOpen: mutant(KEEPS, "announced", shared, "where weft.activity_ahead(a)", "where true"),
  sharedReader: mutant(
    KEEPS,
    "manager told",
    page,
    "where reader=viewer),\n    'familyStays'",
    "),\n    'familyStays'",
  ),
  sharedLinks: mutant(
    KEEPS,
    "place",
    give,
    "where company_id=company and id=any(e.links)",
    "where false",
  ),
  sharedOrigin: mutant(KEEPS, "place", give, ",origin_id=e.main", ""),
  sharedTrace: mutant(KEEPS, "trace", give, "kept:=kept||('stays:'||e.activity);", ""),
  sharedEnded: mutant(
    KEEPS,
    "second transfer",
    shared,
    "and s.kind='activity' and s.ended_at is null",
    "and s.kind='activity'",
  ),
  sharedEndedFirst: mutant(
    KEEPS,
    "given back",
    shared,
    "and o.restricted and o.ended_at is null",
    "and o.restricted",
  ),
  sharedRestricted: mutant(FIRST, "not restricted", shared, "and o.restricted ", ""),
  sharedPlace: mutant(FIRST, "own place", shared, "c.id<>a.contact_id,", ""),
  sharedFirst: mutant(
    FIRST,
    "first",
    shared,
    "c.id<>a.contact_id,c.id)",
    "c.id<>a.contact_id,c.id desc)",
  ),
  sharedTold: mutant(FIRST, "told", give, "stays:=stays+1;", ""),
  sharedHidden: mutant(HIDDEN, "hidden", give, "if e.reader is null then", "if false then"),
  sharedHeld: mutant(HIDDEN, "hidden", shared, "count(distinct c.assignee)=1", "true"),
  sharedLeft: mutant(
    HIDDEN,
    "hidden",
    "weft.contact_handover_left(uuid,uuid,uuid[])",
    " and a.id<>all(p_hidden)",
    "",
  ),
  sharedMoved: mutant(HIDDEN, "hidden", give, "and a.id<>all(hidden)", ""),
  sharedWith: mutant(RELATIVES, "both links", give, "where w like 'with:%'", "where false"),
  sharedTaken: mutant(
    SILENT,
    "relatives",
    give,
    "not x.recorded and x.action_id in('core.contact.handed_over','core.contact.taken')",
    "not x.recorded and x.action_id='core.contact.handed_over'",
  ),
  sharedTakenTold: mutant(SILENT, "told", give, "person,stays);", "person,0);"),
  sharedBefore: mutant(RELATIVES, "passes", give, "(select x.target_id id", "(select p_contact id"),
  sharedFamilyReader: mutant(
    RELATIVES,
    "manager",
    page,
    "contact_shared_work(together,together) where reader=viewer",
    "contact_shared_work(together,together)",
  ),
  sharedFamily: mutant(
    TELLS,
    "only the relative",
    page,
    "contact_shared_work(together,together)",
    "contact_shared_work(together,array[c.id])",
  ),
  sharedFamilyAll: mutant(
    TELLS,
    "with a third",
    page,
    "contact_shared_work(together,together)",
    "contact_shared_work(array[c.id],together)",
  ),
  sharedMerge: mutant(STAYED, "undo", give, "if found then", "if false then"),
  divides: mutant(DIVIDES, "own", returns, "l.back<>exists(", "l.back=exists("),
  dividesOpen: mutant(
    DIVIDES,
    "past",
    returns,
    "and a.contact_id=p_survivor and weft.activity_ahead(a)\n",
    "and a.contact_id=p_survivor\n",
  ),
  dividesOnly: mutant(
    DIVIDES,
    "only link",
    returns,
    "and exists(select from links o where o.record_id=l.record_id and o.back<>l.back)",
    "",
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
  returnsMoved: mutant(UNDO, "stays", returns, " and v.row_id=a.id);", ");"),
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
    "perform weft.audit_admitted('user',p_person::text,'core.contact.handed_over',1,'contact',c.id);",
    "",
  ),
  undoReceiver: mutant(
    GONE,
    "gone",
    inverse,
    "or not weft.contact_receiver_allowed((kept->>0)::uuid,c)",
    "",
  ),
  // Taking a contact over (0146).
  takeNamed: mutant(
    NAMED,
    "named",
    match,
    "where named or not exists(select from found f where f.id<>found.id)",
    "",
  ),
  takeTwins: mutant(NAMED, "twins", match, "n=1 and", ""),
  takeDeaf: mutant(
    COLLEAGUE,
    "deaf role",
    match,
    "and weft.grant_covers(p_person,'contact_duplicate','read','{exists,site,assignee}',null,null,null)",
    "",
  ),
  takeReceiver: mutant(
    COLLEAGUE,
    "offer",
    offer,
    "and weft.contact_receiver_allowed(viewer,k)",
    "",
  ),
  takeNumber: mutant(
    COLLEAGUE,
    "wrong number",
    take,
    "weft.contact_take_match(person,p_name,p_email,p_phone) is distinct from p_contact",
    "false",
  ),
  takeFree: mutant(
    PRICE,
    "the offer is a check too",
    offer,
    "and not weft.spend_duplicate_check(company,viewer,null,null)",
    "and false",
  ),
  takeTwice: mutant(PRICE, "one unit", offer, "d.xmin=pg_current_xact_id()::xid", "false"),
  takeLimit: mutant(
    TEN,
    "tenth",
    take,
    "if p_via is null and weft.contact_takes_spent(person)",
    "if false",
  ),
  takeLimitOffer: mutant(
    TEN,
    "limit",
    offer,
    "if weft.contact_takes_spent(viewer) then",
    "if false then",
  ),
  takeCouple: mutant(TEN, "tenth", spent, "count(*)", "count(distinct occurred_at)"),
  takeLastFamily: mutant(
    TEN,
    "last family",
    take,
    "if p_via is null and weft.contact_takes_spent(person)",
    "if weft.contact_takes_spent(person)",
  ),
  takeDay: mutant(
    TEN,
    "next day",
    spent,
    "and occurred_at>statement_timestamp()-interval '24 hours'",
    "",
  ),
  takeAlone: mutant(
    TOGETHER,
    "alone",
    take,
    "(p_via is not null and not exists(",
    "(false and not exists(",
  ),
  takeEnded: mutant(TOGETHER, "ended call", take, "and not e.recorded", ""),
  leftActive: mutant(TRACED, "trace", left, "and u.deactivated_at is not null", ""),
  leftReader: mutant(
    LEAVER,
    "reader",
    left,
    "perform weft.audit_admitted('user',p_person::text,'core.contact.handed_over',1,'contact',f.target_id);",
    "",
  ),
  leftPassed: mutant(
    LEAVER,
    "passed on",
    left,
    "and c.assignee=(a.body->'previous'->>1)::uuid",
    "",
  ),
  // The contacts of a colleague who leaves (0151).
  groupDoor: mutant(
    RESPONSIBLE,
    "responsible",
    groupDoor,
    "if not weft.contact_group_allowed(person,(select site_id from weft.contacts where company_id=company and id=p_contact)) then",
    "if false then",
  ),
  groupPage: mutant(
    RESPONSIBLE,
    "offer",
    groupPage,
    "and weft.contact_group_allowed(viewer,c.site_id)",
    "",
  ),
  groupBranch: mutant(
    RESPONSIBLE,
    "branch",
    allowed,
    "array[p_site]",
    "weft.person_sites(p_person)",
  ),
  groupMerged: mutant(STAY, "offer", groupPage, "and c.merged_into is null", ""),
  groupPassed: mutant(
    STAY,
    "offer",
    groupPage,
    "when (c).assignee<>p_from then",
    "when false then",
  ),
  groupReceiver: mutant(
    STAY,
    "offer",
    groupPage,
    "when not weft.contact_receiver_allowed(p_to,c) then",
    "when false then",
  ),
  groupRequest: mutant(
    STAY,
    "request",
    groupPage,
    "weft.rights_pending((c).id),",
    "not weft.rights_pending((c).id),",
  ),
  groupName: mutant(
    READABLE,
    "name",
    groupPage,
    "'name'=any(weft.visible_fields(viewer,'contact',(c).id,array[(c).site_id],(c).assignee))",
    "true",
  ),
  groupPeople: mutant(
    READABLE,
    "people",
    groupPage,
    "weft.activity_assignee_allowed(viewer,u.id)\n        and ",
    "",
  ),
  groupMany: mutant(
    HUNDRED,
    "limit",
    groupPage,
    "if cardinality(p_contacts)>100 then",
    "if false then",
  ),
  groupNotice: mutant(
    GROUP,
    "one notice",
    groupDoor,
    "and handover is null and kind",
    "and false and kind",
  ),
  groupCount: mutant(GROUP, "count", groupDoor, "contacts=contacts+1", "contacts=contacts"),
  groupStays: mutant(GROUP, "lost", groupDoor, "stays=stays+n.stays", "stays=stays"),
  groupOpens: mutant(GROUP, "opens", view, "coalesce(p_notification.contacts,1)=1 and ", ""),
  groupKept: mutant(GROUP, "kept", notice, " and handover is null", ""),
  groupVisible: mutant(GROUP, "visible", visible, "p_notification.contacts>1", "false"),
  // The proposal of an assistant (0151).
  planOwn: mutant(PROPOSAL, "own person", plan, "receiver=person or ", ""),
  planErased: mutant(PROPOSAL, "erased", plan, "c.erased_at is not null", "false"),
  planExact: mutant(
    PROPOSAL,
    "exact",
    plan,
    "p_input is distinct from jsonb_build_object('from',c.assignee,'to',receiver,'reason','given')",
    "false",
  ),
  planReceiver: mutant(
    PROPOSAL,
    "receiver",
    plan,
    "or not weft.contact_receiver_allowed(receiver,c)",
    "",
  ),
  planReader: mutant(
    PROPOSAL,
    "reader",
    plan,
    "or not weft.grant_covers(person,'contact','read','{name,status}',c.id,array[c.site_id],c.assignee)",
    "",
  ),
};
