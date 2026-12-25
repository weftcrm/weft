// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the conversations as a queue. WEFT_RECORD_MUTANT=<name> replaces one
// fragment of one installed function before the suite runs. scripts/record-mutants.sh runs, for
// each mutant, the one test that must fail: a mutant is caught only when the assertion with its
// message is the one that fails.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const times = "weft.conversation_queue_times(uuid,uuid,timestamptz)";
const message = "weft.conversation_queue_message()";
const answer = "weft.conversation_may_answer(uuid,weft.conversation_threads)";
const clear = "weft.conversation_queue_clear(uuid,boolean)";
const access = "weft.conversation_row_access(uuid,weft.conversation_threads)";
const search = "weft.conversation_search_match(uuid,weft.conversation_threads,text,text)";
const list = "weft.conversation_queue_list(text,text,text,boolean,integer)";
const state = "weft.conversation_thread_state(uuid,text)";
const check = "weft.conversation_start_check(uuid,weft.contacts,weft.conversation_queues)";
const startFor = "weft.conversation_start_for(uuid)";
const begin = "weft.conversation_start(uuid,uuid)";

const WAITS = "waits from the first message that nobody answered";
const ANSWER = "takes for an answer only what a person wrote and what left";
const HISTORY = "never lets the history of another program wait";
const BOUNCED =
  "brings the customer back with the old time when the answer did not arrive after all";
const MOVES = "follows a message that moves, and one that the customer changes after the answer";
const STOP = "takes a STOP out of the queue, and brings back what the person writes after it";
const CLEARED =
  "takes the conversation out until the customer writes again, says who did it, and goes back";
const BACK = "goes back only while nothing happened after it";
const BELONGS = "belongs to whoever may answer, and to nobody else";
const COLLEAGUE =
  "tells a colleague who reads the customer that they wait, and nothing of the message";
const NOTHING = "tells nothing, not even in a number, to who does not read the customer";
const UNSENT = "says nothing of a message that did not leave, and leaves with the wait";
const NEEDS = "needs a line that is on, a decided number and the notes of the customer";
const TEXT = "leaves the database only for who asked, and only where they open that message";
const FINDS = "finds by the name, the number and the address that the person reads";
const ARCHIVED = "keeps the archived conversations apart, and out of the numbers";
const EMPTY = "leaves out a conversation without a message";
const DOES = "says whether it waits, who may answer and what can go back";
const APART = "keeps the right to answer an archived conversation apart from the right to read it";
const OFFERS = "offers only the person's own contacts with the number or the address of the sender";
const JOINS = "offers to join only an open conversation of the same number";
const CLOSED =
  "says for each channel why it is closed, and opens only with the consent of the contact";
const PEOPLE = "is only for the people of the line, and for who follows the contact";
const OFF = "stays closed on a line that is off, and on WhatsApp Web and mail";
const ONE = "opens one conversation, gives it again, and keeps it out of the list until a message";
const MERGED =
  "gives the conversation of a contact that was merged into this one, and opens no second";
const STOPPED = "stays closed for who asked to receive no messages";

const LEFT = "delivery_status in('uncertain','sent','delivered','read')";

export const QUEUE_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  answered: mutant(WAITS, "answered", times, " and m.arrived>edge.at", ""),
  uncertain: mutant(ANSWER, "left: uncertain", times, LEFT, LEFT.replace("'uncertain',", "")),
  failed: mutant(ANSWER, "did not leave: failed", times, LEFT, LEFT.replace("in(", "in('failed',")),
  queued: mutant(ANSWER, "did not leave: queued", times, "in('failed','queued')", "in('failed')"),
  sequence: mutant(
    ANSWER,
    "a step of a sequence",
    times,
    "coalesce(x.client_key like 'seq:%',false)",
    "false",
  ),
  appointment: mutant(
    ANSWER,
    "a reminder: web_appointment='{}'",
    times,
    " or x.web_appointment is not null",
    "",
  ),
  enrollment: mutant(
    ANSWER,
    "a reminder: web_enrollment=gen_random_uuid()",
    times,
    "x.web_enrollment is not null or ",
    "",
  ),
  imported: mutant(HISTORY, "under a new message", times, " and not x.imported", ""),
  unsentEdge: mutant(
    BOUNCED,
    "sent again",
    times,
    "in('failed','queued') and m.created_at>edge.at",
    "in('failed','queued')",
  ),
  deleted: mutant(BOUNCED, "deleted", message, "if tg_op<>'INSERT'", "if tg_op='UPDATE'"),
  moved: mutant(
    MOVES,
    "arrived",
    message,
    " or tg_op='UPDATE' and new.thread_id<>old.thread_id",
    "",
  ),
  changed: mutant(
    MOVES,
    "changed",
    times,
    "greatest(x.created_at,to_timestamp(x.wa_changed))",
    "x.created_at",
  ),
  withdrawn: mutant(MOVES, "withdrawn", times, " and not x.wa_removed", ""),
  clock: mutant(
    MOVES,
    "a clock of tomorrow",
    times,
    " and to_timestamp(x.wa_changed)<=now()+interval '1 minute'",
    "",
  ),
  stop: mutant(STOP, "after STOP", times, "where stop or direction", "where direction"),
  stopWord: mutant(STOP, "only a word", times, " and c.kind='whatsapp_web'", ""),
  cleared: mutant(CLEARED, "cleared", times, "greatest(cleared,", "greatest("),
  clearedAlert: mutant(CLEARED, "no alert for it", clear, ",awaiting_reply=false", ""),
  clearedTwice: mutant(
    CLEARED,
    "twice",
    clear,
    "if t.queue_customer_since is null and t.queue_unsent_since is null then return false; end if;",
    "",
  ),
  restoredAlert: mutant(
    CLEARED,
    "the alert again",
    clear,
    "set awaiting_reply=true",
    "set awaiting_reply=awaiting_reply",
  ),
  undoAnswered: mutant(
    BACK,
    "answered meanwhile",
    clear,
    "and m.created_at>t.queue_cleared_at",
    "and false",
  ),
  undoNever: mutant(BACK, "never cleared", clear, "t.queue_cleared_by is null or ", ""),
  undoChanged: mutant(
    BACK,
    "changed after it",
    clear,
    "or t.queue_customer_since is not null then return false",
    "then return false",
  ),
  clearRight: mutant(
    BELONGS,
    "reads only",
    clear,
    " or weft.conversation_may_answer(viewer,t) is not true",
    "",
  ),
  answerNotes: mutant(
    BELONGS,
    "reads only",
    answer,
    "and weft.grant_covers(viewer,'contact','update','{notes}',c.id,array[c.site_id],c.assignee)",
    "",
  ),
  answerHolder: mutant(
    BELONGS,
    "nobody took it yet",
    answer,
    "coalesce(weft.queue_holder(t,q)=viewer,false)",
    "true",
  ),
  answerStranger: mutant(
    BELONGS,
    "reads an unknown sender",
    answer,
    "return exists(select from weft.person_bundles(viewer) b where b.resource='contact' and b.operation='update' and 'notes'=any(b.fields))",
    "return true",
  ),
  answerMailbox: mutant(
    BELONGS,
    "the mailbox of a colleague",
    answer,
    "if weft.conversation_thread_visible(viewer,t) is not true then return false; end if;",
    "",
  ),
  answerArchived: mutant(BELONGS, "archived", clear, "t.state<>'open' or ", ""),
  closedRow: mutant(
    COLLEAGUE,
    "the whole row",
    list,
    "case when r->>'access'='row' then",
    "case when false then",
  ),
  rowRight: mutant(
    NOTHING,
    "a colleague: list",
    access,
    "and array['name','notes']<@weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)",
    "",
  ),
  numberRight: mutant(
    NOTHING,
    "a colleague: number",
    list,
    "select count(*),min(q.since),",
    "select (select count(*) from weft.conversation_threads x where x.company_id=company and x.queue_customer_since is not null),min(q.since),",
  ),
  rowSite: mutant(
    NEEDS,
    "a role of the whole company",
    access,
    "and c.site_id=any(weft.person_sites(viewer))",
    "",
  ),
  rowUnsent: mutant(UNSENT, "only unsent", access, " or t.queue_customer_since is null", ""),
  rowSince: mutant(
    UNSENT,
    "the wait of the customer",
    list,
    "case when s.access='open' then least(t.queue_customer_since,t.queue_unsent_since) else t.queue_customer_since end as since",
    "least(t.queue_customer_since,t.queue_unsent_since) as since",
  ),
  rowConflict: mutant(NEEDS, "undecided number", access, " or t.web_conflict", ""),
  rowLine: mutant(NEEDS, "line off", access, " and weft.wa_active(l.account)", ""),
  rowNotes: mutant(NEEDS, "no notes", access, "array['name','notes']", "array['name']"),
  rowName: mutant(NEEDS, "no name", access, "array['name','notes']", "array['notes']"),
  textFirst: mutant(
    TEXT,
    "off at first",
    list,
    "c.person=viewer),false)",
    "c.person=viewer),true)",
  ),
  textSign: mutant(
    TEXT,
    "no text at all",
    list,
    "||case when with_text then",
    "||case when true then",
  ),
  textReserved: mutant(
    TEXT,
    "reserved",
    list,
    "\n      and weft.conversation_message_visible(viewer,weft.web_thread_contact(t),l.id) is true as readable",
    " as readable",
  ),
  subjectReserved: mutant(
    TEXT,
    "the subject of a reserved message",
    list,
    "weft.conversation_message_visible(viewer,weft.web_thread_contact(t),m.id) is not true",
    "false",
  ),
  searchRight: mutant(
    FINDS,
    "a hidden number",
    search,
    "hit.fields&&weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee)",
    "true",
  ),
  searchName: mutant(FINDS, "a hidden name", search, "then array['name']", "then array['notes']"),
  searchNumber: mutant(FINDS, "a hidden number", search, "a.kind::text", "'name'"),
  archivedApart: mutant(
    ARCHIVED,
    "not with the open ones",
    list,
    "(t.state='open')=not coalesce(p_archived,false)",
    "true",
  ),
  archivedRight: mutant(
    ARCHIVED,
    "archived, of a colleague",
    list,
    "\n        and weft.conversation_thread_visible(viewer,t)",
    "",
  ),
  empty: mutant(
    EMPTY,
    "nothing to show",
    list,
    "\n        and exists(select from weft.conversation_messages m where m.company_id=company and m.thread_id=t.id)",
    "",
  ),
  stateRight: mutant(
    DOES,
    "another shop",
    state,
    " or weft.conversation_thread_visible(viewer,t) is not true",
    "",
  ),
  stateArchived: mutant(
    APART,
    "archived, reads only",
    state,
    "weft.conversation_may_answer(viewer,t)",
    "(t.state<>'open' or weft.conversation_may_answer(viewer,t))",
  ),
  stateBack: mutant(
    DOES,
    "too late to go back",
    state,
    "and m.created_at>t.queue_cleared_at",
    "and false",
  ),
  offerNumber: mutant(OFFERS, "by number", state, "and weft.queue_contact(viewer,c)", ""),
  offerAddress: mutant(
    OFFERS,
    "by address",
    state,
    "and weft.mail_contact_ok(viewer,box.site_id,c.id,t.peer_address)",
    "",
  ),
  joinNumber: mutant(JOINS, "the same number", state, "and o.wa_peer=t.wa_peer ", ""),
  joinLeaving: mutant(
    JOINS,
    "a message that is leaving",
    state,
    "and m.delivery_status in('queued','uncertain')",
    "and false",
  ),
  startConsent: mutant(
    CLOSED,
    "no consent",
    check,
    "weft.wa_allowed(viewer,t,true)",
    "not weft.wa_opposed(c.company_id,t.wa_peer)",
  ),
  startRefused: mutant(
    CLOSED,
    "refused without consent",
    begin,
    "if number is null then raise exception 'denied' using errcode='42501'; end if;",
    "",
  ),
  startLine: mutant(
    PEOPLE,
    "not on the line",
    check,
    "weft.queue_operator(viewer,q) is not true",
    "false",
  ),
  startFollow: mutant(
    PEOPLE,
    "does not follow",
    check,
    "weft.queue_contact(viewer,c) is not true",
    "false",
  ),
  startShop: mutant(
    PEOPLE,
    "a role of the whole company",
    startFor,
    "c.site_id=any(weft.person_sites(viewer))\n    and ",
    "",
  ),
  startName: mutant(
    PEOPLE,
    "no name",
    startFor,
    "\n    and 'name'=any(weft.visible_fields(viewer,'contact',c.id,array[c.site_id],c.assignee))",
    "",
  ),
  startDelegated: mutant(OFF, "not delegated", check, " or not q.delegated", ""),
  startActive: mutant(OFF, "not active", check, " and ch.active", ""),
  startAnswers: mutant(OFF, "only answers", begin, " and l.account not like 'web:%'", ""),
  startOnce: mutant(
    ONE,
    "the same conversation",
    begin,
    "if not found then\n    insert",
    "if true then\n    insert",
  ),
  startOpen: mutant(
    ONE,
    "of a colleague",
    startFor,
    "\n        and weft.conversation_thread_visible(viewer,t)",
    "",
  ),
  startInherited: mutant(
    MERGED,
    "the inherited conversation",
    begin,
    "weft.web_thread_contact(x)=c.id",
    "x.contact_id=c.id",
  ),
  startMerged: mutant(
    MERGED,
    "shown for the contact that stays",
    startFor,
    "weft.web_thread_contact(t)=c.id",
    "t.contact_id=c.id",
  ),
  startStopped: mutant(STOPPED, "opposed", check, "elsif stopped then reason:='opposed'; ", ""),
};
