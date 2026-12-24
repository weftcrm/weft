// SPDX-License-Identifier: AGPL-3.0-only
// Mutants of what the older entries of a plugin may reach (0141), one for each guard. Run them
// with MUTANT_SUITE=older-entries scripts/record-mutants.sh.
import { mutant, type RecordMutant } from "./record-permission.mutants.ts";

const company =
  "weft.company_record_before_access(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid)";
const step =
  "weft.company_record_before_purpose(bytea,text,uuid,text,text,text,text[],jsonb,integer,uuid)";
const note = "weft.contact_record_write(bytea,text,uuid,text,text,text,jsonb,integer,uuid)";
const flow = "weft.plugin_flow(text,uuid,text,jsonb,text,uuid,text,jsonb,jsonb)";
const link = "weft.record_of_contact(uuid,uuid)";
const forget = "weft.forget_write_receipts()";
const digest = "weft.plugin_write_digest(uuid,bytea)";
const held = " perform weft.lock_open_web_session();";

const APART = "keeps the company records of another contact out of an ordinary context";
const SHARED = "keeps a shared record, and one of a contact that was merged";
const NAMES =
  "names another contact only for a person who may write on it, and does not say if it exists";
const REPEAT = "recognises a repeated write from before the update, and one from after";
const FORGET = "forgets the receipts of a contact with the contact";
const ended = (entry: string, fn: string) =>
  mutant(`saves no ${entry} after the session ended`, "saved", fn, held, "");

export const RECORD_MUTANTS: Readonly<Record<string, RecordMutant>> = {
  read: mutant(APART, "read", company, " and weft.record_of_contact(d.id,ctx.target)", ""),
  write: mutant(APART, "write", company, " or not weft.record_of_contact(item.id,ctx.target)", ""),
  ended: mutant(SHARED, "ended", link, "and s.ended_at is null", ""),
  merged: mutant(SHARED, "read", link, "weft.conversation_contact(s.subject_id)", "s.subject_id"),
  name_link: mutant(
    NAMES,
    "link, old version",
    company,
    "and weft.company_contact_allowed(viewer,c,active.restricted,true)",
    "",
  ),
  name_create: mutant(
    NAMES,
    "create",
    "weft.bind_subjects(text,uuid,uuid,jsonb,boolean)",
    "not importing and not",
    "false and not",
  ),
  linked: mutant(
    "reads nothing of a contact that it linked",
    "linked",
    company,
    " and weft.record_of_contact(d.id,ctx.target)",
    "",
  ),
  consent: mutant(
    "tells the consent of its own contact only",
    "other contact",
    "weft.consent_live(bytea,text,uuid,uuid,text)",
    " or p_subject is distinct from p_target",
    "",
  ),
  session_note: ended("note", note),
  session_undo: ended("undo", "weft.plugin_record_undo(bytea,text,uuid,text,text,uuid)"),
  session_step: ended("step", step),
  session_number: ended(
    "number",
    "weft.plugin_number(bytea,text,uuid,text,text,text,uuid,boolean)",
  ),
  session_anchor: ended("anchor", "weft.plugin_anchor(bytea,text,uuid,text,uuid,text,text)"),
  session_flow: ended("flow", flow),
  order: mutant(
    "takes the team before the session for a flow",
    "session free",
    flow,
    "perform weft.lock_team(tenant); perform weft.lock_open_web_session();",
    "perform weft.lock_open_web_session(); perform weft.lock_team(tenant);",
  ),
  salt: mutant(REPEAT, "old repeat", digest, "uuid_send(salt)||", ""),
  repeat: mutant(
    REPEAT,
    "old repeat",
    note,
    "case when r.input_hash=weft.plugin_write_digest(r.salt,hash) then hash end",
    "r.input_hash",
  ),
  forget: mutant(
    FORGET,
    "own",
    forget,
    "or contact=new.id or weft.conversation_contact(contact)=new.id",
    "",
  ),
  forget_merged: mutant(
    FORGET,
    "merged",
    forget,
    " or weft.conversation_contact(contact)=new.id",
    "",
  ),
  forget_old: mutant(FORGET, "old", forget, "contact is null or ", ""),
};
