// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of what the cancellation of an order does to its letter. See record-permission.mutants.ts for the rules.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const ended = "weft.letter_ended(weft.conversation_messages)";
const SLOW =
  "refuses a letter closed as not sent when its slow sender goes on, and lets the next one leave";
const OLDER =
  "never sends an attempt that an older version left in the queue, also when its audit record expired";
const LAST =
  "keeps the unknown result of a letter that was already taken, and refuses it at the last check";

export const LETTER_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  withdraw: mutant(
    "withdraws a letter that waits when another person cancels the order",
    "withdrawn",
    "weft.order_messages(uuid)",
    "m.client_key=(select 'quote-letter:'",
    "m.client_key=(select 'no-letter:'",
  ),
  "let-go": mutant(
    "withdraws a letter in the queue at a certain refusal",
    "withdrawn",
    "weft.quote_letter_release(uuid,uuid)",
    "and delivery_status = 'queued'",
    "and false",
  ),
  "not-named": mutant(
    SLOW,
    "the last check",
    ended,
    "and 'quote-letter:'||l.send_call=m.client_key",
    "",
  ),
  cancelled: mutant(LAST, "the last check", ended, "and not weft.order_cancelled(l.quote_id)", ""),
  claim: mutant(
    "takes no letter of a cancelled order, even one that came back to the queue",
    "the transport",
    "weft.mail_claim(uuid,jsonb)",
    "and not weft.letter_ended(m)",
    "",
  ),
  "claim-older": mutant(
    OLDER,
    "before the cancellation",
    "weft.mail_claim(uuid,jsonb)",
    "and not weft.letter_ended(m)",
    "",
  ),
  "last-check": mutant(
    LAST,
    "the last check",
    "weft.mail_live(uuid,uuid)",
    "and not weft.letter_ended(m)",
    "",
  ),
};
