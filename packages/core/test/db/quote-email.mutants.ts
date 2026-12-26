// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the quote-email permission checks and mailbox isolation (0182).
// WEFT_QUOTE_EMAIL_MUTANT=<name> replaces one fragment of one installed
// function before quote-email.db.test.ts runs.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const okFn = "weft.quote_email_contact_ok(uuid,weft.quotes)";
const visFn = "weft.conversation_before_queue(uuid,weft.conversation_threads)";
const threadVisFn = "weft.quote_email_thread_visible(uuid,weft.conversation_threads)";
const guardFn = "weft.quote_mail_thread_guard()";
const refFn = "weft.quote_email_refused(uuid,weft.mailboxes,text)";
const liveFn = "weft.quote_email_live(uuid,uuid,text,text,text,text)";
const viewFn = "weft.quote_email_view(uuid)";
const claimFn = "weft.quote_email_claim(uuid,jsonb)";
const deliverFn = "weft.mail_deliver(jsonb)";

export const QUOTE_EMAIL_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  "quote-update": mutant(
    "enforces permissions, shop boundary, email visibility and refusals",
    "read-only refused",
    okFn,
    "and weft.grant_covers(p_person, 'quote', 'update', '{lines}', q.id, array[c.site_id], c.assignee)",
    "",
  ),
  "contact-email": mutant(
    "enforces permissions, shop boundary, email visibility and refusals",
    "no-email-visibility refused",
    okFn,
    "and 'email' = any(weft.visible_fields(p_person, 'contact', c.id, array[c.site_id], c.assignee))",
    "",
  ),
  "shop-site": mutant(
    "enforces permissions, shop boundary, email visibility and refusals",
    "other-shop seller refused",
    okFn,
    "and c.site_id = any(weft.person_sites(p_person))",
    "",
  ),
  "quote-read": mutant(
    "enforces permissions, shop boundary, email visibility and refusals",
    "no-quote-read refused",
    okFn,
    "and weft.grant_covers(p_person, 'quote', 'read', '{title,lines}', q.id, array[c.site_id], c.assignee)",
    "",
  ),
  "mailbox-isolation": mutant(
    "keeps other mailbox threads hidden from non-operator sellers across lists, counts, search, export and MCP",
    "other thread hidden in list",
    visFn,
    "if thread_row.quote_mail then\n      return weft.quote_email_thread_visible(viewer, thread_row);\n    end if;",
    "return true;",
  ),
  "thread-guard": mutant(
    "prevents runtime and import from forging the quote_mail thread mark",
    "runtime insert refused",
    guardFn,
    "stack not like '%weft.quote_email_begin(%'",
    "false",
  ),
  refusal: mutant(
    "enforces permissions, shop boundary, email visibility and refusals",
    "opposed contact refused",
    refFn,
    "o.address = weft.mail_suppression_key(p_box.company_id, p_recipient)",
    "false",
  ),
  "live-recipient": mutant(
    "P1.2 & P3.1: quote_email_live rechecks current recipient and envelope, and claim verifies attachment SHA-256",
    "live check refuses old address",
    liveFn,
    "and lower(btrim(a.value)) = lower(btrim(p_to))",
    "",
  ),
  "view-recipient": mutant(
    "P1.4: hides recipient and subject from former sender who lost thread and email visibility",
    "former sender recipient hidden",
    viewFn,
    "case when vis.can_open or can_see_email then t.peer_address else null end",
    "t.peer_address",
  ),
  "view-mailbox": mutant(
    "P1.4: hides recipient and subject from former sender who lost thread and email visibility",
    "former sender mailbox hidden",
    viewFn,
    "case when vis.can_open then b.address else null end",
    "b.address",
  ),
  "operator-role": mutant(
    "P2.2: lets mailbox operator read the quote thread and delivers replies to operator if assignee loses role",
    "other seller cannot read quote thread",
    threadVisFn,
    "b.operator_id = viewer",
    "true",
  ),
  "erased-thread-vis": mutant(
    "R2-P1: erasure request closes and wipes all quote-email threads (attached, link, uncertain, queued, reply) and blocks post-request replies",
    "erased quote thread closed immediately",
    threadVisFn,
    "and not weft.rights_pending(c.id)",
    "",
  ),
  "alert-site-check": mutant(
    "R2-P2.3: routes reply alert to mailbox operator when assignee loses the shop site",
    "operator gets alert when assignee loses site",
    deliverFn,
    "when weft.quote_email_thread_visible(c_row.assignee, t_row) then c_row.assignee",
    "when weft.mail_reader_ok(c_row.assignee, box.site_id, c_row.id) then c_row.assignee",
  ),
  "claim-sha": mutant(
    "P1.2 & P3.1: quote_email_live rechecks current recipient and envelope, and claim verifies attachment SHA-256",
    "claim rejects mismatched attachment sha256",
    claimFn,
    "and pg_catalog.sha256(pg_catalog.decode(p_attachment->>'data', 'base64')) = s.print_sha256",
    "",
  ),
  "merge-undo-quote-email": mutant(
    "R4-Merge-Undo: refuses undo after quote email on moved quote (queued/uncertain/sent/failed/bounced), allows without/survivor-quote, handles race and pre-merge email with merge-time replies",
    "merge_quote_email",
    "weft.contact_merge_later_quote(uuid)",
    "or weft.contact_merge_quote_email(p_merge)",
    "",
  ),
  "live-newest-send": mutant(
    "R4-P1.1: stale seenSendStatus refuses K2 in all four sequences and quote_email_live refuses non-newest send",
    "liveK1",
    liveFn,
    `       and not exists (
         select from weft.quote_email_sends newer
          where newer.company_id = tenant
            and newer.quote_id = s.quote_id
            and (newer.created_at, newer.id) > (s.created_at, s.id)
       )`,
    "",
  ),
  "restricted-initial-mail": mutant(
    "R4-Merge-Undo: refuses undo after quote email on moved quote (queued/uncertain/sent/failed/bounced), allows without/survivor-quote, handles race and pre-merge email with merge-time replies",
    "Prima della fusione",
    "weft.quote_email_begin(uuid,uuid,uuid,integer,text,text,text,text,text,uuid,bytea,bytea,text,uuid,text)",
    "jsonb_build_object('origin', 'email', 'label', 'uncertain', 'subjects', jsonb_build_array(c.id))",
    "jsonb_build_object('origin', 'email', 'label', 'operational', 'subjects', jsonb_build_array(c.id))",
  ),
  "erase-merge-tree": mutant(
    "R6-P3.2: erasing B during merge immediately deletes A's files in the quote-email thread",
    "merged contact files deleted immediately on erase",
    "weft.quote_email_erase_threads(uuid)",
    "and rs.subject_id not in (select weft.consent_merge_tree(p_subject))",
    "and rs.subject_id <> p_subject",
  ),
};
