// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the free hours and the bookings of a website: one for each guard.
// MUTANT_SUITE=site-booking scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const visits = "weft.site_free_visits(uuid,date,integer,timestamptz)";
const slots = "weft.web_slots(bytea,date,integer)";
const ask = "weft.web_ask(bytea)";
const book = "weft.web_book(bytea,uuid,bytea,jsonb,timestamptz,boolean)";
const appoint = "weft.web_appoint(uuid)";
const deliver = "weft.web_deliver(weft.web_requests)";
const settle = "weft.contact_settle_booking(uuid,uuid,uuid,uuid)";
const free = "weft.web_booking_free()";
const moment = "weft.web_moment(timestamptz,text)";
const change = "weft.contact_change_appointment(uuid,uuid,text,uuid,uuid,text,text,uuid)";
const text = "weft.web_reminder_text(uuid,timestamptz,text,boolean,boolean)";
const notify = "weft.notify_task_assigned(weft.activities,uuid)";
const keys = "weft.site_keys_for()";
const exported = "weft.person_request(uuid,text)";

const LIST = "shows the free hours with their distance from UTC, and what the site offers";
const OPEN = "opens for the key of a site only, and never for one replaced or switched off";
const ONE = "gives an hour to one visitor for each person who is free";
const SURE = "is certain at once, and becomes a contact with an appointment";
const SAME = "answers a repeat as the first time, whatever happened to the visit";
const EDGE = "books only an hour that is in the list";
const CLOCK = "keeps both changes of the clock apart";
const BETWEEN = "sees an appointment that a colleague makes between the list and the booking";
const GONE = "keeps the place of a booking whose person is gone before the worker runs";
const OTHER = "gives the visit to the person who follows the contact when the other one is gone";
const TWO = "holds at most two visits to come for a phone number or an address at a site";
const DAY = "stops the bookings of a site at the limit of the day, and says it to the owner";
const MINUTE = "limits the questions in a minute, for the list and the bookings together";
const VIDEO = "books by video only where the site offers it, and the shop can change it";
const WORD = "says in the reminder when the appointment is by video";
const FOLLOWS = "gives a known contact to the person who follows it, when they are free";
const WHO = "gives the visit to the one of the website, then to who has less to do that day";
const STUCK = "never loses a booking that cannot have its appointment";
const BACK = "gives the hour back when a person decides so";
const WHY = "says why a booking has no appointment";
const FAULT =
  "makes the contact and the appointment together, and tries again after a passing fault";
const STOPPED = "holds the hours while the worker is stopped";
const ERASED = "gives back the hour of a person who is erased, and brings nobody back";

export const BOOKING_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  slotsOff: mutant(OPEN, `key switched off`, slots, `and x.active and`, `and`),
  slotsOld: mutant(
    OPEN,
    `old key after its last hour`,
    slots,
    `x.old_digest = p_key and x.old_until > clock_timestamp()`,
    `x.old_digest = p_key`,
  ),
  askOff: mutant(OPEN, `key switched off`, ask, `and x.active`, ``),
  askOld: mutant(
    OPEN,
    `old key after its last hour`,
    ask,
    `x.old_digest = p_key and x.old_until > clock_timestamp()`,
    `x.old_digest = p_key`,
  ),
  closedShape: mutant(
    LIST,
    `closed day`,
    slots,
    `case when hours is not null then b.minutes end`,
    `b.minutes`,
  ),
  offers: mutant(LIST, `with video`, slots, `when b.video then`, `when false then`),
  hold: mutant(
    ONE,
    `two for one person`,
    visits,
    `and k.state in ('held', 'stuck')
    ), open`,
    `and false
    ), open`,
  ),
  lockTeam: mutant(
    BETWEEN,
    `saved in the meantime`,
    book,
    `  perform weft.lock_team(company);
`,
    ``,
  ),
  preferAgent: mutant(
    WHO,
    `the one of the website`,
    book,
    `p.id is not distinct from k.agent desc,`,
    ``,
  ),
  fewestMeetings: mutant(
    WHO,
    `fewer appointments that day`,
    book,
    `and a.scheduled_local::date = f.local::date and weft.activity_live(a))`,
    `and false)`,
  ),
  fewestHeld: mutant(
    WHO,
    `a held hour counts`,
    book,
    `and x.local::date = f.local::date), p.id limit 1`,
    `and false), p.id limit 1`,
  ),
  holdLeft: mutant(
    STUCK,
    `still held`,
    visits,
    `and k.state in ('held', 'stuck') and k.person not in`,
    `and k.state = 'held' and k.person not in`,
  ),
  heldLeft: mutant(
    GONE,
    `held, left the site`,
    visits,
    `and k.state in ('held', 'stuck') and k.person not in`,
    `and k.state = 'stuck' and k.person not in`,
  ),
  ownPlace: mutant(
    OTHER,
    `its own place`,
    appoint,
    `set state = 'freed' where`,
    `set state = 'held' where`,
  ),
  repeat: mutant(
    SAME,
    `other content`,
    book,
    `case when seen.content = p_content`,
    `case when true`,
  ),
  listed: mutant(EDGE, `off the list`, book, ` where x.starts = p_start`, ` limit 1`),
  notice: mutant(
    EDGE,
    `inside the notice`,
    visits,
    `v.since >= p_now + make_interval(mins => b.notice)`,
    `v.since >= p_now`,
  ),
  lastDay: mutant(
    EDGE,
    `after the last day`,
    visits,
    `least(p_from + p_days - 1, today + b.days_ahead)`,
    `p_from + p_days - 1`,
  ),
  clockAway: mutant(
    CLOCK,
    `spring`,
    moment,
    `to_char(case when d.away < interval '0' then -d.away else d.away end, 'HH24:MI')`,
    `'01:00'`,
  ),
  instant: mutant(
    CLOCK,
    `spring`,
    visits,
    `weft.activity_instant(t.wall, zone)`,
    `(t.wall at time zone zone)`,
  ),
  person: mutant(TWO, `third`, book, `>= 2 then`, `>= 9 then`),
  personPhone: mutant(
    TWO,
    `third`,
    book,
    `weft.duplicate_phone_key(w.details ->> 'phone') = weft.duplicate_phone_key(p_details ->> 'phone')
          or`,
    ``,
  ),
  personEmail: mutant(
    TWO,
    `third of the address`,
    book,
    `
          or w.details ->> 'email' = p_details ->> 'email'`,
    ``,
  ),
  personLive: mutant(TWO, `after a cancellation`, book, ` and weft.activity_live(a) end`, ` end`),
  personOver: mutant(
    TWO,
    `visits that are over`,
    book,
    `case when x.state in ('held', 'stuck') then x.starts > instant`,
    `case when x.state in ('held', 'stuck') then true`,
  ),
  day: mutant(DAY, `over`, book, `>= 30 then`, `>= 99 then`),
  dayWindow: mutant(DAY, `a day later`, book, `and x.made > instant - interval '24 hours'`, ``),
  dayCount: mutant(DAY, `said to the owner`, book, `least(x.unbooked + 1, 1000)`, `x.unbooked`),
  dayNotice: mutant(
    DAY,
    `one notice`,
    book,
    `perform weft.web_notice(person, 'web_limit', k.site_id);`,
    `null;`,
  ),
  daySaid: mutant(
    DAY,
    `said to the owner`,
    keys,
    `b.site_id = s.id and b.made >= weft.web_today(s.id)`,
    `b.site_id = s.id and false`,
  ),
  minute: mutant(MINUTE, `list`, ask, `if not fresh and k.asked >= 120`, `if false`),
  minuteOver: mutant(
    MINUTE,
    `a minute later`,
    ask,
    `if not fresh and k.asked >= 120`,
    `if k.asked >= 120`,
  ),
  video: mutant(
    VIDEO,
    `not offered`,
    book,
    `if p_video and s.video is not true then`,
    `if false then`,
  ),
  videoKept: mutant(VIDEO, `appointment`, appoint, `b.zone, b.video)`, `b.zone, false)`),
  videoMeeting: mutant(VIDEO, `a call`, change, `if prior.kind<>'meeting' then`, `if false then`),
  videoOld: mutant(
    VIDEO,
    `older change`,
    change,
    `replacement.video:=coalesce(replacement.video,false);`,
    ``,
  ),
  videoWord: mutant(
    WORD,
    `video`,
    text,
    `case when p_video then 'Promemoria`,
    `case when false then 'Promemoria`,
  ),
  follows: mutant(FOLLOWS, `the one who follows`, appoint, `c.assignee = any (f.free)`, `false`),
  followsFree: mutant(
    WHY,
    `access`,
    appoint,
    `weft.notification_task_visible(taker, a) is not true`,
    `false`,
  ),
  left: mutant(
    STUCK,
    `left`,
    appoint,
    `when taker not in (select weft.site_people(b.site_id)) then 'person'`,
    ``,
  ),
  closed: mutant(BACK, `closed that day`, appoint, `then 'closed'`, `then null`),
  past: mutant(
    WHY,
    `past`,
    appoint,
    `when b.starts <= weft.web_now() then 'past'`,
    `when false then 'past'`,
  ),
  stuckNotice: mutant(
    STUCK,
    `notice`,
    appoint,
    `perform weft.web_notice(manager, 'web_booking', p_request);`,
    `null;`,
  ),
  stuckOver: mutant(
    STUCK,
    `no notice any more`,
    settle,
    `  delete from weft.notifications n where n.company_id = company and n.kind = 'web_booking' and n.subject_id = b.request;
`,
    ``,
  ),
  settleOnce: mutant(STUCK, `decided already`, settle, `and x.state = 'stuck'`, ``),
  settleReceiver: mutant(
    STUCK,
    `a person who left`,
    settle,
    `if weft.appointment_receiver_allowed(person, p_assignee, a) is not true then`,
    `if false then`,
  ),
  settlePerson: mutant(
    STUCK,
    `an unknown person`,
    settle,
    `if not weft.activity_assignee_allowed(person, p_assignee) then`,
    `if false then`,
  ),
  settleFree: mutant(
    BACK,
    `free`,
    settle,
    `case when p_assignee is null then 'freed' else 'booked' end, reason = null`,
    `case when p_assignee is null then 'held' else 'booked' end, reason = null`,
  ),
  passing: mutant(
    FAULT,
    `waits`,
    appoint,
    `if sqlstate like '40%' or sqlstate like '53%' or sqlstate = '55P03' then raise; end if;`,
    ``,
  ),
  fault: mutant(
    FAULT,
    `a fault that stays`,
    appoint,
    `when sqlstate = 'WFB01' then 'access' else 'failed' end;`,
    `when sqlstate = 'WFB01' then 'access' else 'failed' end; raise;`,
  ),
  worker: mutant(
    STOPPED,
    `the visits after it starts`,
    deliver,
    `  perform weft.web_appoint(r.id);
`,
    ``,
  ),
  oneNotice: mutant(
    SURE,
    `one notice`,
    appoint,
    `if weft.notify_task_assigned(a, null) is not null then`,
    `if weft.notify_task_assigned(a, null) is null then`,
  ),
  nobody: mutant(
    SURE,
    `one notice`,
    notify,
    `if p_actor is null and not exists (select from weft.web_bookings b
         where b.company_id = p_task.company_id and b.activity = p_task.id) or`,
    `if p_actor is null or`,
  ),
  erasedHour: mutant(
    ERASED,
    `free again`,
    free,
    `set state = 'freed', reason = null, person = null, activity = null`,
    `set person = b.person`,
  ),
  exported: mutant(
    ERASED,
    `export`,
    exported,
    `where b.company_id=w.company_id and b.request=w.id`,
    `where false`,
  ),
};
