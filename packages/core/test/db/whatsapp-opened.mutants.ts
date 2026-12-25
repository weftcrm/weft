// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of the trace of WhatsApp (0170): one for each guard.
// MUTANT_SUITE=whatsapp-opened scripts/record-mutants.sh runs them.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const opened = "weft.contact_whatsapp_opened(uuid,uuid)";
const admitted = "weft.audit_admitted_person(text,text,text,integer,text,uuid)";
const request = "weft.person_request(uuid,text)";
const ONCE = "leaves one trace for a person and a contact every two minutes";
const MAY = "is for who reads the phone and may change the contact, in any field";
const REFUSED = "refuses a merged contact, a contact that is not there and a call of somebody else";
const RIGHTS = "is in the export of the person, and leads to nobody after their erasure";

export const WHATSAPP_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  twice: mutant(ONCE, "two clicks", opened, "if exists(", "if false and exists("),
  forever: mutant(
    ONCE,
    "after two minutes",
    opened,
    "f.occurred_at>clock_timestamp()-interval '2 minutes'",
    "true",
  ),
  person: mutant(ONCE, "another person", opened, " and f.actor_name=person::text", ""),
  contact: mutant(ONCE, "another contact", opened, " and f.target_id=p_contact", ""),
  failed: mutant(
    "does not take a failed trace for one that is there",
    "after a failed one",
    opened,
    " and f.outcome='succeeded'",
    "",
  ),
  phone: mutant(MAY, "without the phone", admitted, "'phone'=any(", "'name'=any("),
  follow: mutant(
    MAY,
    "changes nothing",
    admitted,
    "weft.grant_covers(person,'contact','update',array[f.field],c.id,array[c.site_id],c.assignee)",
    "true",
  ),
  merged: mutant(REFUSED, "merged", admitted, "c.merged_into is null and ", ""),
  call: mutant(REFUSED, "no call of its own", opened, "if not found then", "if false then"),
  export: mutant(
    RIGHTS,
    "in the export",
    request,
    "f.action_id='core.contact.whatsapp_opened'",
    "false",
  ),
};
