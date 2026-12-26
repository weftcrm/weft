// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the email of a new contact (0170): one for each guard.
// MUTANT_SUITE=contact-mail scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const mail = "weft.notice_mail(uuid)";
const choice = "weft.notification_choice(uuid,uuid,text)";
const meta = "weft.meta_notice(uuid,text,uuid)";
const preferences = "weft.notification_preferences_for()";
const ASKED = "sends no email until a person asks for it, and then only to that person";
const HOUR = "keeps the limit of every hour, together with the emails of the tasks";
const META = "writes about a contact from Meta, and one email of the queue at a time";
const visit = "weft.visit_choice(uuid,uuid)";
const notice = "weft.web_notice(uuid,text,uuid)";
const VISIT = "sends one email for a visit, when its person asked for either email";
const SAID = "knows whether Weft can send email, as long as the worker says it";

export const MAIL_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  unasked: mutant(ASKED, "off at first", mail, " is not true", " is null"),
  limit: mutant(HOUR, "the last place", mail, "emailsPerHour')::int", "stored')::int"),
  forgotten: mutant(HOUR, "an hour later", mail, "interval '1 hour'", "interval '1 day'"),
  twice: mutant(META, "one email until it leaves", mail, "('pending','sending')", "('sending')"),
  row: mutant(META, "one notice", meta, "if event='meta_queue' then", "if false then"),
  // The table refuses a notice that was read before it was made.
  unread: mutant(META, "the next contact", meta, "read_at=null,", ""),
  booking: mutant(
    "writes once to the people responsible about a booking without an appointment",
    "a booking",
    choice,
    ",'web_booking'",
    "",
  ),
  either: mutant(VISIT, "only the new contacts", visit, "t.email or c.email", "t.email"),
  place: mutant(
    "sends the email of a visit when one place of the hour is left",
    "the last place",
    notice,
    "if not (p_kind in ('web_request','web_queue')",
    "if true or not (p_kind in ('web_request','web_queue')",
  ),
  silent: mutant(
    SAID,
    "silent for too long",
    preferences,
    "interval '15 minutes'",
    "interval '1 day'",
  ),
};
