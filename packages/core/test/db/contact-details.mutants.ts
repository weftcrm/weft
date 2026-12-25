// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the correction of a contact (0159): one for each guard.
// MUTANT_SUITE=contact-details scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const open = "weft.contact_details_open(uuid,weft.contacts)";
const kind = "weft.contact_kind_open(weft.contacts)";
const save = "weft.contact_change_details(uuid,uuid,jsonb)";
const inverse = "weft.history_inverse(uuid,weft.audit_facts)";
const shown = "weft.record_history_for(text,uuid,uuid)";
const same = "weft.phone_digits(text)";
const gone = "weft.contact_phone_left(uuid,text)";
const opposed = "weft.wa_opposed_before(uuid,text)";
const refusedMail = "weft.mail_opposed_before(uuid)";
const former = "weft.sms_former_phones(uuid,uuid)";
const refusedSms = "weft.sms_opposed(bytea[])";
const unsure = "weft.sms_unsure(uuid)";
const reader = "weft.conversation_before_queue(uuid,weft.conversation_threads)";
const peer = "weft.mail_peer_now(weft.conversation_threads)";
const reply = "weft.wa_allowed(uuid,weft.conversation_threads,boolean)";
const letter = "weft.mail_allowed(uuid,weft.conversation_threads)";
const arrival = "weft.mail_deliver(jsonb)";
const step = "weft.conversation_matches_thread(uuid,uuid,uuid,text,text)";
const list = "weft.conversation_opposed(weft.conversation_threads)";
const check = "weft.conversation_start_check(uuid,weft.contacts,weft.conversation_queues)";
const offer = "weft.conversation_start_for(uuid)";
const state = "weft.conversation_thread_state(uuid,text)";
const erase = "weft.erase_subject_before_purpose(uuid)";
const left = "weft.contact_channel_left()";

const SINCE = "does not take back a save when one of its fields changed after it";
const BACK = "does not add twice a number that came back in another way";
const PLACE = "lets two numbers change place, and never touches a row by another name";
const FIELDS = "offers and accepts only the fields that a role of the person changes";
const READER = "shows in the history only the fields that its reader reads";
const CLOSED = "refuses a merged, an erased and a given contact, and one with an open erasure";
const TWO = "tells the second person that the data changed, and loses nothing";
const PERSON = "stays a person while something needs one: ";
const UNDO = "changes a company to a person and back, and refuses the undo by the same rule";
const CHAT = "keeps the conversation readable and sends nothing more to the old number";
const START = "starts a new conversation with the new number, and leaves the old one closed";
const AROUND = "opens no way around a refusal given from the old number";
const STOP = "keeps a WhatsApp opt-out through a correction, a removal and an undo";
const SMS = "keeps an SMS opt-out through a correction, and through its undo";
const LINKS = "closes the links that went to it, never opens one again, and keeps the consents";
const IMPORT = "closes them also when an assistant or an import changes the number";
const MAIL = "keeps the conversation readable and answers no more to the old address";
const COPY = "keeps the opt-outs given from the newer number and address";
const REFUSED = "keeps an email opt-out, and forgets it with the person";

export const DETAILS_MUTANTS: Record<string, RecordMutant> = {
  update: mutant(
    FIELDS,
    "only reads",
    open,
    "and weft.grant_covers(p_person,'contact','update',array[f],c.id,array[c.site_id],c.assignee)",
    "",
  ),
  read: mutant(
    FIELDS,
    "unread",
    open,
    "and f=any(weft.visible_fields(p_person,'contact',c.id,array[c.site_id],c.assignee))",
    "",
  ),
  fields: mutant(FIELDS, "one of two", save, "=any(able)) is not true", "=any(able)) is null"),
  kindField: mutant(
    FIELDS,
    "kind",
    save,
    "case x.field when 'kind' then 'name' else x.field end=any(able)",
    "case x.field when 'kind' then 'address' else x.field end=any(able)",
  ),
  merged: mutant(CLOSED, "merged", open, "and c.merged_into is null", ""),
  held: mutant(CLOSED, "held", save, "if weft.rights_pending(c.id) then", "if false then"),
  changed: mutant(
    TWO,
    "same field",
    save,
    'if weft.contact_detail_now(c,x.field,x.id) is distinct from x."from" then',
    "if false then",
  ),
  otherRow: mutant(PLACE, "another row", save, "and a.kind=k::jsonb->>'field'", ""),
  kindClosed: mutant(
    `${PERSON}family`,
    "family",
    save,
    "if not weft.contact_kind_open(c) then",
    "if false then",
  ),
  family: mutant(`${PERSON}family`, "family", kind, "c.id in(r.first_id,r.second_id)", "false"),
  request: mutant(
    `${PERSON}request`,
    "request",
    kind,
    "from weft.consent_requests r where r.company_id=c.company_id and",
    "from weft.consent_requests r where false and",
  ),
  refusal: mutant(
    `${PERSON}refusal`,
    "refusal",
    kind,
    "from weft.consent_refusals r where",
    "from weft.consent_refusals r where false and",
  ),
  receipt: mutant(
    `${PERSON}receipt`,
    "receipt",
    kind,
    "from weft.consent_receipts r where",
    "from weft.consent_receipts r where false and",
  ),
  declaration: mutant(
    `${PERSON}declaration`,
    "declaration",
    kind,
    "from weft.consent_declarations r where",
    "from weft.consent_declarations r where false and",
  ),
  sheet: mutant(`${PERSON}sheet`, "sheet", kind, "and r.kind='plugin'", "and false"),
  document: mutant(`${PERSON}document`, "document", kind, "and d.contact=c.id", "and false"),
  signature: mutant(`${PERSON}signature`, "signature", kind, "and q.signer_id=c.id", "and false"),
  undoSince: mutant(
    SINCE,
    "changed since",
    inverse,
    "and weft.contact_detail_now(c,v->>'field',(v->>'id')::uuid) is not distinct from v->>'to'",
    "",
  ),
  undoTwice: mutant(BACK, "came back", inverse, "and h.value=v->>'from'", "and false"),
  undoField: mutant(
    READER,
    "undo",
    inverse,
    "case v->>'field' when 'kind' then 'name' else v->>'field' end=any(able)",
    "true",
  ),
  undoKind: mutant(UNDO, "family", kind, "c.kind='company' or not(", "true or not("),
  shown: mutant(
    READER,
    "history",
    shown,
    "where case v->>'field' when 'kind' then 'name' else v->>'field' end=any(able)",
    "",
  ),
  zeros: mutant(CHAT, "another writing", same, ",'^00',''", ",'^$',''"),
  reply: mutant(
    CHAT,
    "old number",
    reply,
    "weft.contact_phone_left(t.contact_id,t.peer_phone) or",
    "",
  ),
  sequence: mutant(
    CHAT,
    "sequence",
    step,
    "and not weft.contact_phone_left(contact,t.peer_phone)",
    "",
  ),
  present: mutant(
    CHAT,
    "before",
    gone,
    "and weft.phone_digits(a.value)=weft.phone_digits(p_phone)",
    "and false",
  ),
  startHidden: mutant(
    START,
    "offered",
    offer,
    "or not coalesce(weft.contact_phone_left(c.id,t.peer_phone),false)",
    "or true",
  ),
  startSaid: mutant(
    START,
    "said before",
    state,
    "coalesce(weft.contact_phone_left(t.contact_id,t.peer_phone),false) or",
    "",
  ),
  startMail: mutant(REFUSED, "old address", state, "or not weft.mail_peer_now(t)", ""),
  startWhy: mutant(AROUND, "why", check, "or weft.wa_opposed_before(c.id,t.wa_peer)", ""),
  listOpposed: mutant(
    AROUND,
    "said",
    list,
    "and weft.wa_opposed_before(t.contact_id,t.wa_peer)",
    "and false",
  ),
  listMail: mutant(
    REFUSED,
    "said",
    list,
    "and weft.mail_opposed_before(t.contact_id)",
    "and false",
  ),
  opposed: mutant(
    STOP,
    "corrected",
    reply,
    "or weft.wa_opposed_before(t.contact_id,t.wa_peer)",
    "",
  ),
  opposedZeros: mutant(
    STOP,
    "written with 00",
    opposed,
    "'p:'||weft.phone_digits(n.phone)",
    "'p:'||n.phone",
  ),
  resumed: mutant(STOP, "resumed", opposed, "and d.changed>o.changed", "and false"),
  objection: mutant(STOP, "objection", opposed, "(o.manual or ", "(false or "),
  smsOpposed: mutant(SMS, "corrected", refusedSms, "and phone_key=any(p_keys)", "and false"),
  smsSite: mutant(
    SMS,
    "another site",
    former,
    "weft.sms_recipient(p_contact,p_site,weft.require_web_credential()) is not null\n      and",
    "",
  ),
  linkSame: mutant(IMPORT, "same number", left, "and a.contact_id=any(tree)", "and false"),
  linkConsent: mutant(LINKS, "link", left, "channel in('link','message')", "channel in('message')"),
  linkMessage: mutant(
    IMPORT,
    "changed",
    left,
    "channel in('link','message')",
    "channel in('link')",
  ),
  linkAnswer: mutant(LINKS, "answered by them", left, "or responder=any(tree)", ""),
  linkDocument: mutant(LINKS, "document", left, "and d.contact=any(tree)", "and false"),
  linkDesk: mutant(LINKS, "at the desk", left, "and channel in('link','message')", ""),
  mailRead: mutant(
    MAIL,
    "readable",
    reader,
    "weft.mail_reader_ok(viewer,b.site_id,thread_row.contact_id)",
    "weft.mail_contact_ok(viewer,b.site_id,thread_row.contact_id,thread_row.peer_address)",
  ),
  mailOld: mutant(MAIL, "old address", letter, "and weft.mail_peer_now(t)", ""),
  mailStep: mutant(MAIL, "sequence", step, "and weft.mail_peer_now(t)", ""),
  mailArrives: mutant(MAIL, "received", arrival, "and weft.mail_peer_now(t)", ""),
  mailPeer: mutant(MAIL, "old address", peer, "and a.value=t.peer_address", ""),
  mailOpposed: mutant(
    REFUSED,
    "corrected",
    letter,
    "and not coalesce(weft.mail_opposed_before(t.contact_id),false)",
    "",
  ),
  mailOther: mutant(REFUSED, "somebody else", refusedMail, "and o.address=any(c.former_mail)", ""),
  mailForgets: mutant(REFUSED, "erased", erase, "former_mail='{}',", ""),
  copyUnsure: mutant(COPY, "older copy", former, "or not weft.sms_unsure(p_contact)", "or true"),
  copySite: mutant(
    COPY,
    "another site",
    former,
    "weft.sms_recipient(p_contact,p_site,weft.require_web_credential()) is null or",
    "",
  ),
  copyBack: mutant(
    COPY,
    "number back",
    unsure,
    "and not exists(select from weft.web_reminder_numbers n where n.company_id=c.company_id",
    "and not exists(select from weft.web_reminder_numbers n where false",
  ),
  copyForgets: mutant(COPY, "erased", erase, "missing_phones='{}',", ""),
};
