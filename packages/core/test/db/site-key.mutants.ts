// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the key of a website and of its requests: one for each guard.
// MUTANT_SUITE=site-key scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const receive = "weft.web_receive(bytea,uuid,bytea,jsonb)";
const deliver = "weft.web_deliver(weft.web_requests)";
const job = "weft.web_job()";
const keys = "weft.site_keys_for()";
const set = "weft.team_set_site_key(uuid,uuid,jsonb)";
const visible = "weft.notification_visible(uuid,weft.notifications)";
const erase = "weft.erase_subject_before_purpose(uuid)";

const OPEN = "opens for the key of a site only, and never for one replaced or switched off";
const RACE = "does not take a request while its key is being replaced";
const RIGHT = "lets only a person who may change a site see and change its key";
const TWO = "lets one of two changes win, and refuses a person who does not receive contacts there";
const SAME = "gives the same answer to the same request, and refuses another one with its number";
const NEW = "makes a new contact with the source of the website, for the person chosen";
const ADD = "adds the request to the one contact it matches and changes nothing on it";
const REVIEW = "puts a request that matches two contacts in review";
const QUEUE = "warns the people responsible when nobody follows the contact, until somebody does";
const LIMIT = "limits a phone, an email, a minute and a day, and counts what it refuses";
const BELL = "does not push other notices out of the bell, nor write for each repeat";
const ERASED = "does not bring an erased person back";
const EXPORT = "gives the requests in the export, also after a merge";
const ORDER = "keeps the requests in order while the worker is stopped, and says since when";

const graceOf = (condition: string, hours: string) =>
  `old_digest = case when ${condition} then x.digest end,
        old_until = case when ${condition} then clock_timestamp() + make_interval(hours => ${hours}) end`;

export const KEY_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  openOff: mutant(
    OPEN,
    "key switched off",
    receive,
    "'open' from weft.web_keys x where x.company_id = company and x.active",
    "'open' from weft.web_keys x where x.company_id = company",
  ),
  openOld: mutant(
    OPEN,
    "key after its last hour",
    receive,
    "x.old_digest = p_key and x.old_until > clock_timestamp()));",
    "x.old_digest = p_key));",
  ),
  takeOff: mutant(
    OPEN,
    "key switched off",
    receive,
    "select * into k from weft.web_keys x where x.company_id = company and x.active",
    "select * into k from weft.web_keys x where x.company_id = company",
  ),
  takeOld: mutant(
    OPEN,
    "key after its last hour",
    receive,
    "and x.old_until > clock_timestamp()) for update",
    ") for update",
  ),
  atOnce: mutant(
    OPEN,
    "replaced key",
    set,
    graceOf("grace > 0 and x.active", "grace"),
    graceOf("x.active", "1"),
  ),
  wasOff: mutant(
    OPEN,
    "key that was off gets no last hours",
    set,
    graceOf("grace > 0 and x.active", "grace"),
    graceOf("grace > 0", "grace"),
  ),
  stop: mutant(
    OPEN,
    "old key after a stop",
    set,
    "op = 'on', old_digest = null, old_until = null",
    "op = 'on'",
  ),
  hours: mutant(OPEN, "other hours", set, "grace not in (0, 1, 24)", "false"),
  useOfOld: mutant(
    OPEN,
    "use of the old key",
    receive,
    "k.digest = p_key and (k.used_at",
    "(k.used_at",
  ),
  keyLock: mutant(RACE, "key replaced in the meantime", receive, ") for update;", ");"),
  seeKeys: mutant(
    RIGHT,
    "sales reads",
    keys,
    "weft.grant_covers(viewer, 'site', 'update', '{name}', s.id, array[s.id], null)",
    "true",
  ),
  stale: mutant(
    TWO,
    "late change",
    set,
    "k.id is distinct from (p_data ->> 'seen')::uuid",
    "false",
  ),
  chosen: mutant(
    TWO,
    "person without the site",
    set,
    "chosen is not null and weft.meta_agent(chosen, p_site) is not true",
    "false",
  ),
  content: mutant(
    SAME,
    "different content",
    receive,
    "case when seen = p_content then 'received' else 'different' end",
    "'received'",
  ),
  numberSite: mutant(SAME, "other site", receive, "':web:' || k.site_id || ':'", "':web:'"),
  reader: mutant(
    NEW,
    "colleague",
    "weft.web_requests_for(uuid)",
    "not weft.meta_can_read(viewer, p_contact)",
    "false",
  ),
  contactSite: mutant(
    ADD,
    "other site",
    deliver,
    "c.company_id = r.company_id and c.site_id = r.site_id",
    "c.company_id = r.company_id",
  ),
  former: mutant(
    "does not take a number or an address that a contact had before for that contact",
    "number of before",
    deliver,
    "from weft.contact_channels h",
    "from (select company_id, contact_id, kind, value from weft.contact_channels union all select company_id, contact_id, 'phone', phone from weft.web_reminder_numbers) h",
  ),
  two: mutant(REVIEW, "neither", deliver, "cardinality(matches) = 1", "cardinality(matches) >= 1"),
  review: mutant(REVIEW, "review", deliver, "review = cardinality(matches) > 1", "review = false"),
  reviewers: mutant(REVIEW, "only owners", deliver, "m where weft.sales_owner(m) loop", "m loop"),
  reviewView: mutant(
    REVIEW,
    "review is for owners",
    visible,
    "w.review and weft.sales_owner(p_person)",
    "w.review",
  ),
  limitView: mutant(
    REVIEW,
    "limit is for managers",
    visible,
    "and weft.meta_manager(p_person, p_notification.subject_id)",
    "",
  ),
  queued: mutant(QUEUE, "given to somebody", visible, "w.queued and", ""),
  given: mutant(
    QUEUE,
    "given to somebody",
    "weft.contact_handover_move(uuid,uuid,uuid,uuid,text,text[])",
    `where company_id=company and queued and weft.meta_contact(contact,site_id)=p_contact;
  update weft.meta_requests`,
    `where false;
  update weft.meta_requests`,
  ),
  follower: mutant(QUEUE, "handed over", visible, "c.assignee = p_person", "true"),
  left: mutant(
    QUEUE,
    "person who left",
    deliver,
    "weft.meta_agent(agent, r.site_id) is not true",
    "false",
  ),
  phone: mutant(
    LIMIT,
    "phone",
    receive,
    "weft.duplicate_phone_key(w.details ->> 'phone') = weft.duplicate_phone_key(p_details ->> 'phone')",
    "false",
  ),
  email: mutant(LIMIT, "email", receive, "w.details ->> 'email' = p_details ->> 'email'", "false"),
  minute: mutant(LIMIT, "minute", receive, ">= 20 then", "< 0 then"),
  day: mutant(LIMIT, "day", receive, ">= 300 then", "< 0 then"),
  onceADay: mutant(
    LIMIT,
    "refused",
    receive,
    "k.refused_at is null or k.refused_at < today",
    "true",
  ),
  limitSite: mutant(LIMIT, "other site", receive, "w.site_id = k.site_id and", ""),
  counter: mutant(LIMIT, "refused limit", receive, "k.refused < 1000", "true"),
  window: mutant(
    LIMIT,
    "a day later",
    receive,
    "and w.arrived > clock_timestamp() - interval '24 hours'",
    "",
  ),
  today: mutant(LIMIT, "today", keys, "and w.arrived >= weft.web_today(s.id)", ""),
  yesterday: mutant(
    LIMIT,
    "refused yesterday",
    keys,
    "k.refused_at >= weft.web_today(s.id)",
    "true",
  ),
  ownLimit: mutant(
    BELL,
    "own limit",
    "weft.web_notice(uuid,text,uuid)",
    "offset 50)",
    "offset 5000)",
  ),
  oneWrite: mutant(
    BELL,
    "no write",
    receive,
    "k.used_at is null or k.used_at < clock_timestamp() - interval '1 minute'",
    "true",
  ),
  waitingErased: mutant(
    ERASED,
    "nobody comes back",
    erase,
    "or w.contact is null and w.details is not null and exists(",
    "or false and exists(",
  ),
  textErased: mutant(
    ERASED,
    "only the hashes stay",
    erase,
    "(w.contact=p_subject or w.contact is null",
    "(w.contact is null",
  ),
  noticeErased: mutant(
    ERASED,
    "notices",
    erase,
    "and n.kind in ('web_request','web_queue','web_review')",
    "and false",
  ),
  others: mutant(
    EXPORT,
    "export",
    "weft.person_request(uuid,text)",
    `w.contact=any(visible)
        and w.site_id`,
    `w.contact is not null
        and w.site_id`,
  ),
  oldest: mutant(ORDER, "order", job, "order by w.arrived, w.id", "order by w.arrived desc, w.id"),
  failing: mutant(
    ORDER,
    "one that fails",
    job,
    "raise warning 'a request of a website waits: %', sqlstate;",
    "raise;",
  ),
  later: mutant(ORDER, "order", job, "if not done then", "if false then"),
  soon: mutant(
    ORDER,
    "just arrived",
    keys,
    "and w.arrived < clock_timestamp() - interval '2 minutes'",
    "",
  ),
};
