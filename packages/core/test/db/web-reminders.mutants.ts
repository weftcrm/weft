// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of what the cancellation of an order does to the reminders of its visits. See record-permission.mutants.ts for the rules.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const VISITS = "withdraws the reminders of a cancelled order, and a visit fixed again has its own";
const LATE = "never queues again a reminder that the gateway refuses after the cancellation";
const HAND = "never queues again a reminder refused after a person removed the visit";
const PAUSED = "keeps the pause of a person when the gateway refuses the reminder later";
const during = (answer: string) =>
  `gives a new visit its own message when the answer for the old one is ${answer} and comes later`;
const before = (answer: string) =>
  `gives a new visit its own message after a reminder that ended as ${answer} before the cancellation`;
const send = "weft.web_reminder_send(text,uuid,jsonb)";
const step = "weft.web_reminder_step(uuid,timestamp with time zone)";
const cases = "weft.conversation_after_sales_trigger()";

export const REMINDER_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  withdraw: mutant(
    VISITS,
    "withdrawn",
    "weft.order_messages(uuid)",
    "m.web_appointment->>'id' in",
    "m.web_appointment->>'none' in",
  ),
  resume: mutant(
    VISITS,
    "goes on",
    cases,
    "state='stopped_activity' and stop_reason='appointment_unscheduled'",
    "false",
  ),
  paused: mutant(
    VISITS,
    "still paused",
    cases,
    "case when paused_before_cancel then 'paused' else 'active' end",
    "'active'",
  ),
  "late-refusal": mutant(
    LATE,
    "refused late",
    send,
    "e.web_message is distinct from ref or e.state<>'active'",
    "e.web_message is distinct from ref",
  ),
  "late-refusal-by-hand": mutant(
    HAND,
    "refused late",
    send,
    "e.web_message is distinct from ref or e.state<>'active'",
    "e.web_message is distinct from ref",
  ),
  "late-refusal-new-visit": mutant(
    during("limited"),
    "the old message",
    send,
    "e.web_message is distinct from ref or e.state<>'active'",
    "e.state<>'active'",
  ),
  "late-reason": mutant(LATE, "refused late", send, "weft.order_reminder_ended(m)", "false"),
  "later-visit": mutant(
    LATE,
    "by hand",
    "weft.order_reminder_ended(weft.conversation_messages)",
    "and x.created_at>m.created_at",
    "",
  ),
  "late-answer": mutant(during("ok"), "the old message", send, " or op='finish'", ""),
  "late-success": mutant(
    during("ok"),
    "the new visit waits",
    send,
    "if e.web_message is distinct from ref then return null; end if;",
    "",
  ),
  "from-nothing": mutant(
    during("lost"),
    "the new visit waits",
    cases,
    "stop_reason=null,web_message=null,",
    "stop_reason=null,",
  ),
  "after-success": mutant(
    before("ok"),
    "the second",
    cases,
    "e.state in ('completed','stopped_channel') or ",
    "",
  ),
  "after-unknown": mutant(
    before("lost"),
    "the second",
    cases,
    "state='paused' and (web_message is null or uncertain_step is null)",
    "state='paused'",
  ),
  "own-message": mutant(
    before("ok"),
    "the second",
    step,
    "or e.after_sales_id is not null and created_at<e.enrolled_at",
    "",
  ),
  "left-in-queue": mutant(
    HAND,
    "its own",
    cases,
    "set delivery_status='failed',web_failure='blocked'",
    "set web_failure=null",
  ),
  "own-pause": mutant(
    "keeps the pause of a person for the reminder of a new visit",
    "paused",
    cases,
    "case when e.paused_before_cancel then 'paused' else 'active' end",
    "'active'",
  ),
  "late-pause": mutant(
    PAUSED,
    "still paused",
    send,
    "e.web_message is distinct from ref or e.state<>'active'",
    "e.web_message is distinct from ref or e.state like 'stopped%'",
  ),
  "late-pause-reason": mutant(
    PAUSED,
    "not sent",
    send,
    "when e.web_message=ref and e.state='paused' then 'limit'",
    "",
  ),
  "late-pause-person": mutant(PAUSED, "still paused", send, "and e.uncertain_step is not null", ""),
  "late-known": mutant(
    "says that a reminder was not sent when the refusal comes after the scheduler gave up",
    "known",
    send,
    "and e.uncertain_step is not null",
    "and false",
  ),
};
