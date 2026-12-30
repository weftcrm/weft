// SPDX-License-Identifier: AGPL-3.0-only
"use server";
// The forms of the contacts (slices S14 to S16): add a contact, add a note to
// one, change its status; check for duplicates before adding one, merge two
// contacts and undo a merge.
//
// Every form checks on the server who sends it, whatever the page offered:
// only the person of a full session may send one (requirePerson; a restricted
// session or an anonymous visitor gets 403). The person then acts in their own
// name, with their session, through the action registry of @weft/core, on the
// business pool: the database proves the session, admits the call only when
// one single bundle of that person's roles covers it on its target, places a
// new contact at one of the person's sites, assigned to them, and leaves the
// fact. A refused form comes back to its page with the reason only, never with
// what was typed; the forms of the activities and of an appointment answer
// outside the address and keep it.
import { randomUUID } from "node:crypto";
import {
  ACTIVITY_TITLE_LIMIT,
  ActionDeniedError,
  ActionFailedError,
  ActivityInputError,
  activityInput,
  addContactActivity,
  addContactNote,
  appointmentChangeInput,
  ContactInputError,
  ContactStatusInputError,
  canReadContact,
  changeContactAppointment,
  changeContactDetails,
  changeContactTask,
  checkContactDuplicates,
  contactRelationCursor,
  createContact,
  createContactFileCapability,
  type DuplicateProbe,
  handOverContact,
  handOverGroup,
  mergeContacts,
  type PersonActor,
  pluginSettings,
  readAppointments,
  readContactPage,
  readContactSites,
  readContactTake,
  readHandoverGroup,
  removeContactFile,
  revokeContactFileCapability,
  runHostedPlugin,
  SiteBookingError,
  setContactRelation,
  setContactStatus,
  settleSiteBooking,
  takeCard,
  takeContact,
  taskChangeInput,
  unmergeContacts,
} from "@weft/core";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { after } from "next/server";
import type pg from "pg";
import { requestTranslator } from "../../i18n/request";
import { instanceCompanyId } from "../../lib/company";
import { localActivityTime } from "../../lib/contact-log";
import { readStatusForm } from "../../lib/contact-statuses";
import {
  CONTACTS_PATH,
  type ContactDone,
  type ContactError,
  contactListReturn,
  contactPath,
  type DuplicateWarning,
  duplicateWarning,
  type GroupAnswer,
  groupOffer,
  groupResult,
  NEW_CONTACT_PATH,
  readBulkStatusForm,
  readContactFilters,
  readContactForm,
  readDetailsForm,
  readDetailsProbes,
  readDuplicateProbe,
  readGroupForm,
  readHandoverForm,
  readMergeForm,
  readNoteContact,
  readNoteForm,
  readRelationForm,
  type TakeAnswer,
  takeAnswer,
} from "../../lib/contacts";
import { businessPool, pluginHostPool } from "../../lib/database";
import { DAY_LIST, deskReturn, LATE_TASKS } from "../../lib/desk";
import { contactFileError, fileId } from "../../lib/files";
import { logEvent } from "../../lib/log";
import { refuseRestricted, requirePerson } from "../../lib/visitor";
import type { KeptAnswer } from "../../ui/kept-forms";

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

/** The parameter each section of the page of a contact answers a refusal with. */
const REFUSAL_PARAMETER = {
  notes: "error",
  status: "status",
  duplicates: "merge",
  relations: "relation",
  files: "fileError",
  "contact-channels": "handover",
} as const;

/** Keep the list context across a quick action, never an arbitrary return URL. */
function listContext(form: FormData | undefined): string {
  const from = form ? contactListReturn(text(form, "return")) : CONTACTS_PATH;
  return from === CONTACTS_PATH ? "" : `&from=${encodeURIComponent(from)}`;
}

/**
 * Back to the page of `contact`, at the section of the form: the notes answer
 * a refusal with "error", the status with "status", a merge or its undo with
 * "merge", so each section shows only its own.
 */
const backToContact = (
  contact: string,
  answer: { done: ContactDone } | { error: ContactError | "take_stays" },
  section: keyof typeof REFUSAL_PARAMETER = "notes",
  form?: FormData,
): never => {
  const result =
    "done" in answer ? `done=${answer.done}` : `${REFUSAL_PARAMETER[section]}=${answer.error}`;
  redirect(`${contactPath(contact)}?${result}${listContext(form)}#${section}`);
};

/** Adds a contact, assigned to the person who sends the form; then opens its page. */
export async function createContactAction(form: FormData): Promise<void> {
  const who = await caller();
  if (who === undefined) return newContactRefused("unavailable");
  const read = readContactForm(form);
  if (!read.ok) return newContactRefused(read.error);
  let created: string | undefined;
  let error: ContactError = "failed";
  try {
    created = await createContact(who.pool, who.companyId, who.actor, read.value, (fact) => {
      if (!pluginSettings().store) return;
      after(async () => {
        try {
          const jobs = pluginHostPool();
          if (
            jobs &&
            (await runHostedPlugin(who.pool, jobs, { companyId: who.companyId, fact })) !==
              "complete"
          )
            logEvent("plugin_event.failed");
        } catch (error) {
          logEvent("plugin_event.failed", error);
        }
      });
    });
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
  if (who === undefined) return backToContact(contact, { error: "unavailable" }, "notes", form);
  const read = readNoteForm(form);
  if (!read.ok) return backToContact(contact, { error: read.error }, "notes", form);
  let error: ContactError | undefined;
  try {
    await addContactNote(
      who.pool,
      who.companyId,
      who.actor,
      contact,
      read.value.body,
      form.has("restricted")
        ? { subjects: [contact], origin: "note", label: "restricted" }
        : undefined,
    );
  } catch (caught) {
    error = refusal(caught);
  }
  return backToContact(contact, error === undefined ? { done: "noted" } : { error }, "notes", form);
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
  if (who === undefined) return backToContact(contact, { error: "unavailable" }, "status", form);
  if (!read.ok) return backToContact(contact, { error: read.error }, "status", form);
  let error: ContactError | undefined;
  try {
    await setContactStatus(
      who.pool,
      who.companyId,
      who.actor,
      contact,
      read.value.status,
      form.get("deadline") ? `${String(form.get("deadline"))}Z` : undefined,
    );
  } catch (caught) {
    error = refusal(caught);
  }
  return backToContact(
    contact,
    error === undefined ? { done: "status" } : { error },
    "status",
    form,
  );
}

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};

/**
 * Changes the status of the contacts a list form names, in the name of the
 * person who sends it. The database decides each one: a contact out of reach
 * is skipped as one that does not exist. The form comes back to the list.
 */
export async function bulkStatusAction(form: FormData): Promise<void> {
  const back = contactListReturn(text(form, "return"));
  const who = await caller();
  const read = readBulkStatusForm(form);
  const answer = (key: string, value: string): never => {
    const join = back.includes("?") ? "&" : "?";
    // A new token on every submit, so a second change with the same outcome
    // still closes the selection and moves focus.
    redirect(`${back}${join}${key}=${encodeURIComponent(value)}&n=${randomUUID()}`);
  };
  if (who === undefined) return answer("error", "unavailable");
  if (!read.ok) return answer("error", read.error);
  let changed = 0;
  let refused = false;
  for (const contact of read.value.contacts) {
    try {
      await setContactStatus(who.pool, who.companyId, who.actor, contact, read.value.status);
      changed += 1;
    } catch (caught) {
      const reason = refusal(caught);
      // A bad status or a full disk stops the whole batch. One contact the
      // person cannot change is skipped, and the others still go through.
      if (reason === "status" || reason === "disk_full" || reason === "disk_stale") {
        return answer("error", reason);
      }
      refused = true;
    }
  }
  if (!refused) return answer("done", "status");
  return answer("bulk", changed === 0 ? "denied" : "partial");
}

/**
 * What the form of a new contact shows before adding it: the contacts with
 * the same name, email address or phone number that the person sees, and of
 * one they do not see only what their roles let them learn (its site and its
 * assignee). Null when there is nothing to show; the form then adds the
 * contact. The check never stops the creation: the person may add it anyway,
 * and the server decides as for any other contact. Each check costs one unit
 * of the person's budget of checks (@weft/core duplicates.ts). The same check says
 * whether they may take over the contact of a colleague.
 */
export async function checkDuplicatesAction(form: FormData): Promise<DuplicateWarning | null> {
  return duplicatesOf(readDuplicateProbe(form), true);
}

async function duplicatesOf(probe: DuplicateProbe, take = false): Promise<DuplicateWarning | null> {
  const who = await caller();
  if (who === undefined) return null;
  const t = await requestTranslator();
  const [check, places] = await Promise.all([
    checkContactDuplicates(who.pool, who.companyId, who.actor, probe, { take }),
    // Only to say "at another site" or "at your site"; nothing to say without it.
    readContactSites(who.pool, who.companyId, who.actor).catch(() => []),
  ]);
  const warning = duplicateWarning(
    t,
    check,
    places.map((place) => place.name),
  );
  return warning && check.state === "checked" && check.take ? { ...warning, take: true } : warning;
}

/**
 * What the person confirms before taking over the contact with the phone number
 * or email address of the form: who loses it, and how many relatives come along.
 */
export async function offerTakeAction(form: FormData): Promise<TakeAnswer> {
  const t = await requestTranslator();
  const who = await caller();
  if (who === undefined) return { refused: t("contacts.take.denied") };
  return takeAnswer(
    t,
    await readContactTake(who.pool, who.companyId, who.actor, readDuplicateProbe(form)),
  );
}

/**
 * Takes over the contact of the form, from the person the offer named. It ends
 * on the page of the contact, or answers why nothing changed.
 */
export async function takeContactAction(form: FormData): Promise<TakeAnswer> {
  const t = await requestTranslator();
  const who = await caller();
  if (who === undefined) return { refused: t("contacts.take.denied") };
  const result = await takeContact(who.pool, who.companyId, who.actor, readDuplicateProbe(form), {
    seen: { contact: text(form, "takeContact"), family: text(form, "takeFamily") },
    family: form.has("takeRelatives"),
  });
  if (result.state === "taken") return redirect(`${contactPath(result.id)}?done=taken`);
  return takeAnswer(t, result);
}

/**
 * The contacts of one colleague, chosen in the list, for another: first what
 * stops and which ones stay, then, once confirmed, each in a call of its own.
 */
export async function giveGroupAction(form: FormData): Promise<GroupAnswer> {
  const t = await requestTranslator();
  const who = await caller();
  const input = readGroupForm(form);
  if (who === undefined || input === undefined) {
    return { heading: t("contacts.error.failed"), lines: [], stayed: [] };
  }
  const { pool, companyId, actor } = who;
  if (form.get("confirm") !== "1") {
    const view = await readHandoverGroup(pool, companyId, actor, input);
    return groupOffer(t, view, input.to, input.contacts.length);
  }
  const report = (error: unknown) => logEvent("contacts.failed", error);
  return groupResult(t, await handOverGroup(pool, companyId, actor, input, report));
}

/**
 * Hands the contact, alone or with all its relatives, to a colleague. A person who
 * no longer reads the contact goes back to the list: after giving it, or
 * because it passed to someone else first (?moved=, which names who has it).
 */
export async function handOverAction(form: FormData): Promise<void> {
  const who = await caller();
  const contact = readNoteContact(form);
  if (contact === undefined) return redirect(CONTACTS_PATH);
  const refuse = (error: ContactError) =>
    backToContact(contact, { error }, "contact-channels", form);
  if (who === undefined) return refuse("unavailable");
  const input = readHandoverForm(form);
  if (input === undefined) return refuse("failed");
  let error: ContactError | undefined;
  try {
    await handOverContact(who.pool, who.companyId, who.actor, contact, input);
  } catch (caught) {
    error = refusal(caught);
  }
  return leaveOrStay(who, contact, form, error === undefined ? { done: "handed_over" } : { error });
}

export async function takeCardAction(form: FormData): Promise<void> {
  const who = await caller();
  const contact = readNoteContact(form);
  if (!contact) return redirect(CONTACTS_PATH);
  if (!who) return backToContact(contact, { error: "unavailable" }, "contact-channels", form);
  let error: ContactError | undefined;
  try {
    error = await takeCard(who.pool, who.companyId, who.actor, contact, text(form, "takeContact"));
  } catch (caught) {
    error = refusal(caught);
  }
  return leaveOrStay(
    who,
    contact,
    form,
    error ? { error: error === "stays" ? "take_stays" : error } : { done: "taken" },
  );
}

/** Back to the contact or, for a person who no longer reads it, to the list with who has it. */
async function leaveOrStay(
  who: Caller,
  contact: string,
  form: FormData,
  answer: { done: ContactDone } | { error: ContactError | "take_stays" },
): Promise<void> {
  // A session that ended meanwhile reads nothing: the page asks to sign in.
  const readable = await canReadContact(who.pool, who.companyId, who.actor, contact).catch(
    () => true,
  );
  if (readable) return backToContact(contact, answer, "contact-channels", form);
  const back = contactListReturn(text(form, "return"));
  const result = "done" in answer ? "done=handed_over" : `moved=${contact}`;
  redirect(`${back}${back.includes("?") ? "&" : "?"}${result}&n=${randomUUID()}`);
}

/**
 * Corrects the data of the contact. Nothing is written when a colleague changed one of the same
 * fields first, or when one value is not acceptable.
 */
export async function changeDetailsAction(form: FormData): Promise<void> {
  const who = await caller();
  const contact = readNoteContact(form);
  if (contact === undefined) return redirect(CONTACTS_PATH);
  if (who === undefined)
    return backToContact(contact, { error: "unavailable" }, "contact-channels", form);
  let error: ContactError | undefined;
  try {
    await changeContactDetails(who.pool, who.companyId, who.actor, contact, readDetailsForm(form));
  } catch (caught) {
    error = refusal(caught);
  }
  return leaveOrStay(who, contact, form, error === undefined ? { done: "corrected" } : { error });
}

/** The same warning as for a new contact, for the new values only and without the contact itself. */
export async function checkDetailsAction(form: FormData): Promise<DuplicateWarning | null> {
  const contact = contactPath(readNoteContact(form) ?? "");
  const found: DuplicateWarning[] = [];
  for (const probe of readDetailsProbes(form)) {
    const warning = await duplicatesOf(probe);
    if (warning) found.push(warning);
  }
  const seen = new Map(
    found
      .flatMap((warning) => warning.seen)
      .filter(({ href }) => href !== contact)
      .map((item) => [item.href, item]),
  );
  const notes = [...new Set(found.flatMap((warning) => warning.notes))];
  if (seen.size + notes.length === 0) return null;
  const limited = found.every((warning) => warning.limited);
  return { seen: [...seen.values()], notes, ...(limited && { limited }) };
}

/**
 * Merges the contact the form names as absorbed into the contact of the page,
 * in the name of the person who sends it. The database decides: they must read
 * every field of both and one single bundle of theirs must update every field
 * of both; any other case is refused alike, as a contact that does not exist.
 */
export async function mergeAction(form: FormData): Promise<void> {
  const who = await caller();
  const contact = readNoteContact(form);
  if (contact === undefined) return redirect(CONTACTS_PATH);
  if (who === undefined) return backToContact(contact, { error: "unavailable" }, "duplicates");
  const read = readMergeForm(form);
  if (!read.ok) return backToContact(contact, { error: "merge" }, "duplicates");
  let error: ContactError | undefined;
  try {
    await mergeContacts(who.pool, who.companyId, who.actor, contact, read.value.absorbed);
  } catch (caught) {
    error = refusal(caught);
  }
  return backToContact(contact, error === undefined ? { done: "merged" } : { error }, "duplicates");
}

/**
 * Undoes the latest merge into the contact of the page, of the contact the
 * form names as absorbed, under the rules of the merge.
 */
export async function unmergeAction(form: FormData): Promise<void> {
  const who = await caller();
  const contact = readNoteContact(form);
  if (contact === undefined) return redirect(CONTACTS_PATH);
  if (who === undefined) return backToContact(contact, { error: "unavailable" }, "duplicates");
  const read = readMergeForm(form);
  if (!read.ok) return backToContact(contact, { error: "merge" }, "duplicates");
  let error: ContactError | undefined;
  try {
    await unmergeContacts(who.pool, who.companyId, who.actor, contact, read.value.absorbed);
  } catch (caught) {
    error = refusal(caught);
  }
  return backToContact(
    contact,
    error === undefined ? { done: "unmerged" } : { error },
    "duplicates",
  );
}

/** Creates, changes or removes a relation under the caller's grants on both contacts. */
export async function setRelationAction(form: FormData): Promise<void> {
  const who = await caller();
  const contact = readNoteContact(form);
  if (contact === undefined) return redirect(CONTACTS_PATH);
  if (who === undefined) return backToContact(contact, { error: "unavailable" }, "relations");
  const read = readRelationForm(contact, form);
  if (!read.ok) return backToContact(contact, { error: read.error }, "relations");
  let error: ContactError | undefined;
  try {
    await setContactRelation(who.pool, who.companyId, who.actor, contact, read.value);
  } catch (caught) {
    error = refusal(caught);
  }
  return backToContact(
    contact,
    error === undefined ? { done: "relation" } : { error },
    "relations",
  );
}

/** Schedules a call, meeting or task from the contact page. A refusal gives back what was typed. */
export async function addActivityAction(previous: KeptAnswer, form: FormData): Promise<KeptAnswer> {
  const who = await caller();
  const contact = readNoteContact(form);
  if (contact === undefined) return redirect(CONTACTS_PATH);
  const refuse = (problem: string): KeptAnswer => {
    revalidatePath(contactPath(contact));
    const values: Record<string, string> = {};
    for (const name of ["kind", "outcome", "title", "localTime", "assignee"]) {
      const value = form.get(name);
      if (typeof value === "string") values[name] = value.slice(0, 2 * ACTIVITY_TITLE_LIMIT);
    }
    return { attempt: previous.attempt + 1, problem, values };
  };
  if (who === undefined) return refuse("unavailable");
  try {
    const input = activityInput({
      outcome: form.get("outcome"),
      kind: form.get("kind"),
      title: form.get("title"),
      localTime: localActivityTime(form.get("localTime")),
      assignee: form.get("assignee"),
    });
    await addContactActivity(who.pool, who.companyId, who.actor, contact, input);
  } catch (error) {
    return refuse(error instanceof ActivityInputError ? error.problem : refusal(error));
  }
  return redirect(`${contactPath(contact)}?done=activity#activities`);
}

/** Changes one visible task, or reverses its latest change. */
export async function changeTaskAction(form: FormData): Promise<void> {
  const who = await caller();
  const contact = readNoteContact(form);
  if (contact === undefined) return redirect(CONTACTS_PATH);
  const desk = deskReturn(form.get("desk"));
  const back = (answer: string): never =>
    redirect(
      desk
        ? `${desk}${desk.includes("?") ? "&" : "?"}${answer}&task=${contact}#${LATE_TASKS}`
        : `${contactPath(contact)}?${answer}${listContext(form)}#activities`,
    );
  if (who === undefined) return back("activity=unavailable");
  let revision: string;
  try {
    const input = taskChangeInput({
      operation: form.get("operation"),
      task: form.get("task"),
      revision: form.get("revision"),
      title: form.get("title"),
      localTime: localActivityTime(form.get("localTime")),
      assignee: form.get("assignee"),
    });
    revision = await changeContactTask(who.pool, who.companyId, who.actor, contact, input);
  } catch (error) {
    return back(`activity=${error instanceof ActivityInputError ? error.problem : refusal(error)}`);
  }
  return back(`done=task&taskUndo=${revision}`);
}

/** The last refusal of a change to an appointment, with what the person typed. */
export interface AppointmentAnswer {
  readonly attempt: number;
  readonly problem?: string;
  /** The row that was sent; absent for the undo above the list. */
  readonly row?: string;
  readonly contact?: string;
  readonly typed?: string;
  readonly colleague?: string;
}

/**
 * Moves, cancels or closes a call or an appointment, or undoes its last change. A saved change
 * leads to its page. A refused one answers with the typed time, and the page is read again, so
 * that it shows the appointment as it is now.
 */
export async function changeAppointmentAction(
  previous: AppointmentAnswer,
  form: FormData,
): Promise<AppointmentAnswer> {
  const who = await caller();
  const contact = readNoteContact(form);
  if (contact === undefined) return redirect(CONTACTS_PATH);
  const desk = deskReturn(form.get("desk"));
  const back = (answer: string): never =>
    redirect(
      desk
        ? `${desk}${desk.includes("?") ? "&" : "?"}${answer}#${DAY_LIST}`
        : `${contactPath(contact)}?${answer}${listContext(form)}#activities`,
    );
  const refuse = (problem: string): AppointmentAnswer => {
    const row = contactRelationCursor(form.get("row"));
    const typed = form.get("localTime");
    const colleague = contactRelationCursor(form.get("assignee"));
    revalidatePath("/agenda");
    revalidatePath(contactPath(contact));
    return {
      attempt: previous.attempt + 1,
      problem,
      contact,
      ...(row ? { row } : {}),
      ...(typeof typed === "string" ? { typed: typed.slice(0, 40) } : {}),
      ...(colleague ? { colleague } : {}),
    };
  };
  if (who === undefined) return refuse("unavailable");
  let answer: string;
  try {
    const input = appointmentChangeInput({
      operation: form.get("operation"),
      appointment: form.get("appointment"),
      revision: form.get("revision"),
      localTime: localActivityTime(form.get("localTime")),
      outcome: form.get("outcome"),
      assignee: form.get("assignee"),
    });
    const change = await changeContactAppointment(
      who.pool,
      who.companyId,
      who.actor,
      contact,
      input,
    );
    answer = `done=appointment&change=${input.operation}&of=${contact}&appointmentUndo=${change}`;
    if (input.operation === "move") answer += `&to=${input.localTime.slice(0, 10)}`;
    if (desk && input.operation !== "undo") {
      // The row may have left this day, so the notice says what nobody can call back.
      // The change is saved: a read that fails must not say otherwise.
      const states = await readAppointments(who.pool, who.companyId, who.actor, [
        input.appointment,
      ]).catch(() => ({}) as Awaited<ReturnType<typeof readAppointments>>);
      if (states[input.appointment]?.reminded) answer += "&reminded=1";
      if (states[input.appointment]?.kept) answer += "&kept=1";
    }
  } catch (error) {
    return refuse(error instanceof ActivityInputError ? error.problem : refusal(error));
  }
  return back(answer);
}

/** Decides about a booking of the website that has no appointment: a colleague receives it, or its hour is free. */
export async function settleBookingAction(form: FormData): Promise<void> {
  const contact = readNoteContact(form);
  if (contact === undefined) return redirect(CONTACTS_PATH);
  const back = (answer: string): never =>
    redirect(`${contactPath(contact)}?${answer}#website-bookings`);
  const who = await caller();
  const booking = contactRelationCursor(form.get("booking"));
  const given = form.get("assignee");
  const assignee = contactRelationCursor(given);
  if (who === undefined || booking === null) return back("bookingError=failed");
  if (given !== null && assignee === null) return back("bookingError=person");
  try {
    await settleSiteBooking(who.pool, who.companyId, who.actor, contact, booking, assignee);
  } catch (error) {
    const reason =
      error instanceof SiteBookingError
        ? error.problem
        : refusal(error) === "denied"
          ? "denied"
          : "failed";
    return back(`bookingError=${reason}`);
  }
  return back(`bookingDone=${assignee === null ? "freed" : "given"}`);
}

/**
 * Creates a download link for a file on a contact. The token is returned once,
 * in the fragment of the address, and is not written into the page.
 */
export async function createFileLinkAction(form: FormData): Promise<void> {
  const contact = fileId(form.get("contact"));
  const file = fileId(form.get("file"));
  if (contact === undefined || file === undefined) return redirect(CONTACTS_PATH);
  const who = await caller();
  if (who === undefined) return backToContact(contact, { error: "unavailable" }, "files");
  let issued: { fileId: string; capabilityId: string; token: string } | undefined;
  let error: ContactError = "failed";
  try {
    issued = await createContactFileCapability(who.pool, who.companyId, who.actor, contact, file);
  } catch (caught) {
    error = contactFileError(caught);
  }
  if (issued === undefined) return backToContact(contact, { error }, "files");
  redirect(
    `${contactPath(contact)}?done=linked&linked=${issued.fileId}&capability=${issued.capabilityId}#${issued.token}`,
  );
}

/** Removes a file from a contact. The bytes stay until the retention window ends. */
export async function removeFileAction(form: FormData): Promise<void> {
  const contact = fileId(form.get("contact"));
  const file = fileId(form.get("file"));
  if (contact === undefined || file === undefined) return redirect(CONTACTS_PATH);
  const who = await caller();
  if (who === undefined) return backToContact(contact, { error: "unavailable" }, "files");
  let error: ContactError | undefined;
  try {
    await removeContactFile(who.pool, who.companyId, who.actor, contact, file);
  } catch (caught) {
    error = contactFileError(caught);
  }
  return backToContact(contact, error === undefined ? { done: "removed" } : { error }, "files");
}

/** Revokes one download link. A revoked link stays revoked. */
export async function revokeFileCapabilityAction(form: FormData): Promise<void> {
  const contact = fileId(form.get("contact"));
  const file = fileId(form.get("file"));
  const capability = fileId(form.get("capability"));
  if (contact === undefined || file === undefined || capability === undefined) {
    return redirect(CONTACTS_PATH);
  }
  const who = await caller();
  if (who === undefined) return backToContact(contact, { error: "unavailable" }, "files");
  let error: ContactError | undefined;
  try {
    await revokeContactFileCapability(
      who.pool,
      who.companyId,
      who.actor,
      contact,
      file,
      capability,
    );
  } catch (caught) {
    error = contactFileError(caught);
  }
  return backToContact(contact, error === undefined ? { done: "revoked" } : { error }, "files");
}

/** The palette uses the same scoped search as the list. Only send what a result draws. */
export async function findContactsAction(query: string) {
  const who = await caller();
  if (!who || typeof query !== "string") return null;
  const { filters } = readContactFilters({ q: query }, who.actor.id);
  if (!filters.search) return [];
  try {
    const page = await readContactPage(who.pool, who.companyId, who.actor, {
      ...filters,
      limit: 8,
    });
    return page.rows.map(({ id, name, siteName }) => ({ href: contactPath(id), name, siteName }));
  } catch (error) {
    logEvent("contacts.unavailable", error);
    return null;
  }
}
