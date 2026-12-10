// SPDX-License-Identifier: AGPL-3.0-only
"use server";
// The forms of the contacts (slices S14, S15): add a contact, add a note to
// one, change its status.
//
// Every form checks on the server who sends it, whatever the page offered:
// only the person of a full session may send one (requirePerson; a restricted
// session or an anonymous visitor gets 403). The person then acts in their own
// name, with their session, through the action registry of @weft/core, on the
// business pool: the database proves the session, admits the call only when
// one single bundle of that person's roles covers it on its target, places a
// new contact at one of the person's sites, assigned to them, and leaves the
// fact. A refused form comes back to its page with the reason only, never with
// what was typed.
import {
  ActionDeniedError,
  ActionFailedError,
  addContactNote,
  ContactInputError,
  ContactStatusInputError,
  createContact,
  type PersonActor,
  setContactStatus,
} from "@weft/core";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type pg from "pg";
import { instanceCompanyId } from "../../lib/company";
import { readStatusForm } from "../../lib/contact-statuses";
import {
  CONTACTS_PATH,
  type ContactDone,
  type ContactError,
  contactPath,
  NEW_CONTACT_PATH,
  readContactForm,
  readNoteContact,
  readNoteForm,
} from "../../lib/contacts";
import { businessPool } from "../../lib/database";
import { logEvent } from "../../lib/log";
import { refuseRestricted, requirePerson } from "../../lib/visitor";

interface Caller {
  pool: pg.Pool;
  companyId: string;
  actor: PersonActor;
}

/** The person who sends the form, or undefined when the database is not configured. */
async function caller(): Promise<Caller | undefined> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const actor = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) {
    logEvent("contacts.unavailable");
    return undefined;
  }
  return { pool, companyId, actor };
}

/** Why `caught` refused the form; anything else is thrown again. */
function refusal(caught: unknown): ContactError {
  if (caught instanceof ActionDeniedError) {
    if (caught.reason === "disk") return "disk_full";
    if (caught.reason === "disk_stale") return "disk_stale";
    return "denied";
  }
  if (caught instanceof ContactInputError) {
    return caught.problem === "contact" ? "failed" : caught.problem;
  }
  if (caught instanceof ContactStatusInputError) {
    return caught.problem === "status" ? "status" : "failed";
  }
  if (caught instanceof ActionFailedError) {
    // Admitted, then refused by the database under the team lock: the session
    // ended, or the person lost the contact, while the call ran. Nothing was
    // kept, and the answer is the one of a refusal.
    if ((caught.cause as { code?: unknown } | undefined)?.code === "42501") {
      logEvent("contacts.failed", caught);
      return "denied";
    }
    // For example a site that is no longer the person's: nothing was kept.
    logEvent("contacts.failed", caught);
    return "failed";
  }
  throw caught;
}

const newContactRefused = (error: ContactError): never =>
  redirect(`${NEW_CONTACT_PATH}?error=${error}`);

/**
 * Back to the page of `contact`, at the section of the form: the notes answer
 * a refusal with "error", the status with "status", so each section shows only
 * its own.
 */
const backToContact = (
  contact: string,
  answer: { done: ContactDone } | { error: ContactError },
  section: "notes" | "status" = "notes",
): never =>
  redirect(
    "done" in answer
      ? `${contactPath(contact)}?done=${answer.done}#${section}`
      : `${contactPath(contact)}?${section === "notes" ? "error" : "status"}=${answer.error}#${section}`,
  );

/** Adds a contact, assigned to the person who sends the form; then opens its page. */
export async function createContactAction(form: FormData): Promise<void> {
  const who = await caller();
  if (who === undefined) return newContactRefused("unavailable");
  const read = readContactForm(form);
  if (!read.ok) return newContactRefused(read.error);
  let created: string | undefined;
  let error: ContactError = "failed";
  try {
    created = await createContact(who.pool, who.companyId, who.actor, read.value);
  } catch (caught) {
    error = refusal(caught);
  }
  if (created === undefined) return newContactRefused(error);
  redirect(`${contactPath(created)}?done=created`);
}

/** Adds a note to a contact, in the name of the person who sends the form. */
export async function addNoteAction(form: FormData): Promise<void> {
  const who = await caller();
  const contact = readNoteContact(form);
  // A form that names no contact has no page to go back to.
  if (contact === undefined) return redirect(CONTACTS_PATH);
  if (who === undefined) return backToContact(contact, { error: "unavailable" });
  const read = readNoteForm(form);
  if (!read.ok) return backToContact(contact, { error: read.error });
  let error: ContactError | undefined;
  try {
    await addContactNote(who.pool, who.companyId, who.actor, contact, read.value.body);
  } catch (caught) {
    error = refusal(caught);
  }
  return backToContact(contact, error === undefined ? { done: "noted" } : { error });
}

/**
 * Changes the status of a contact, in the name of the person who sends the
 * form. The database decides whether that person may change it: a contact out
 * of their reach is refused as one that does not exist.
 */
export async function setStatusAction(form: FormData): Promise<void> {
  const who = await caller();
  const contact = readNoteContact(form);
  // A form that names no contact has no page to go back to.
  if (contact === undefined) return redirect(CONTACTS_PATH);
  const read = readStatusForm(form);
  if (who === undefined) return backToContact(contact, { error: "unavailable" }, "status");
  if (!read.ok) return backToContact(contact, { error: read.error }, "status");
  let error: ContactError | undefined;
  try {
    await setContactStatus(who.pool, who.companyId, who.actor, contact, read.value.status);
  } catch (caught) {
    error = refusal(caught);
  }
  return backToContact(contact, error === undefined ? { done: "status" } : { error }, "status");
}
