// SPDX-License-Identifier: AGPL-3.0-only
"use server";
// The forms of Settings that need a full session.
//
// Changing one's own password, and the owner's part, the thresholds of the lock
// and the unlock of an account (S09). Each answers by going back to Settings
// with a fixed reason in the address, never with a value typed. The database
// checks again that the session is open and, for the owner's part, that it is
// the owner's.
//
// The team (S10): add a site, add a person, set the roles and the sites of a
// person. Every form checks on the server who sends it, whatever the page
// offered: only the person of a full session may send one (requirePerson; a
// restricted session or an anonymous visitor gets 403). The person then acts in
// their own name, with their session ({ kind: "user", id, credential }), through
// the action registry of @weft/core, on the business pool: the database proves
// the session, admits the call only when one single bundle of that person's
// roles covers it on its target, and the call leaves its fact. A refused form
// comes back to the page with the reason only, never with what was typed.
//
// The owner's part of the team (S11): reset a person's second factor,
// deactivate or reactivate a person, and turn the second factor of a role on
// or off. They go the same way; the database refuses a change a person makes
// to themselves, and one that would leave the company without an active owner
// who has the second factor.
//
// The disk cap (S13): the owner authorises a larger cap. It goes the same way,
// in the owner's name through the action registry; the database refuses a cap
// that is not larger, or larger than the disk holds by the latest measurement.
// When the instance has reached its cap, a team form that would add records is
// refused with its own reason ("disk_full").
//
// The statuses of the contacts (S15): the owner adds a status or a
// sub-status, renames one or changes its colour, and moves one up or down. They
// go the same way, in the owner's name through the action registry; the type
// of a status never changes, and the database refuses a change of it.
import {
  ActionDeniedError,
  ActionFailedError,
  authoriseDiskCap,
  type Bundle,
  ContactStatusInputError,
  changeSiteKey,
  configureAgenda,
  createContactStatus,
  createCustomRole,
  createPerson,
  createSite,
  deactivatePerson,
  EmailTakenError,
  editContactStatus,
  moveContactStatus,
  type PersonActor,
  reactivatePerson,
  readRoleTemplates,
  resetSecondFactor,
  type SiteHours,
  SiteHoursInputError,
  SiteHoursStaleError,
  type SiteKeyChange,
  SiteKeyStaleError,
  setPersonRoles,
  setPersonSites,
  setRoleSecondFactor,
  setSiteHours,
} from "@weft/core";
import { hashPassword } from "better-auth/crypto";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type pg from "pg";
import { requestTranslator } from "../../i18n/request";
import { SETTINGS_PATH, SIGN_IN_PATH, visitorOf } from "../../lib/access";
import { changeOwnPassword, changeThresholdsAsOwner, unlockAsOwner } from "../../lib/auth";
import { instanceCompanyId } from "../../lib/company";
import {
  readNewStatusForm,
  readStatusEditForm,
  readStatusMoveForm,
  type StatusDone,
  type StatusError,
  statusesAnswer,
} from "../../lib/contact-statuses";
import { businessPool } from "../../lib/database";
import {
  type ChangePasswordError,
  type DiskError,
  type LockoutError,
  readAssignmentForm,
  readChangePasswordForm,
  readDiskCapForm,
  readLockoutForm,
  readPersonChoice,
  readPersonForm,
  readRequirementForm,
  readRoleForm,
  readSiteForm,
  readUnlockForm,
  type TeamDone,
  type TeamError,
} from "../../lib/forms";
import { logEvent } from "../../lib/log";
import { personOf, readSession, refuseRestricted, requirePerson } from "../../lib/visitor";
import type { SiteHoursAnswer } from "./site-hours-texts";
import type { SiteKeyAnswer } from "./site-key-form";

const back = (field: "password" | "lockout" | "disk", value: string): never =>
  redirect(`${SETTINGS_PATH}?${field}=${value}`);

/** The full session of the request, or undefined (anonymous, restricted, or not readable). */
async function fullSession() {
  const session = await readSession(await headers());
  return visitorOf(session) === "full" && session !== null ? session : undefined;
}

/** Changes the password of the person signed in; on success every session closes. */
export async function changeOwnPasswordAction(form: FormData): Promise<void> {
  const refused = (error: ChangePasswordError) => back("password", error);
  let session: Awaited<ReturnType<typeof fullSession>>;
  try {
    session = await fullSession();
  } catch (error) {
    logEvent("settings.password-unavailable", error);
    return refused("unavailable");
  }
  if (session === undefined) return refused("refused");
  const read = readChangePasswordForm(form);
  if (!read.ok) return refused(read.error);
  let result: Awaited<ReturnType<typeof changeOwnPassword>>;
  try {
    result = await changeOwnPassword(session, read.value);
  } catch (error) {
    logEvent("settings.password-unavailable", error);
    return refused("unavailable");
  }
  if (!result.ok) return refused(result.reason === "password" ? "current" : result.reason);
  redirect(`${SIGN_IN_PATH}?password=changed`);
}

/** Runs an owner's change in the name of the person of the request's full session. */
async function asOwner(run: (person: PersonActor) => Promise<LockoutError | "ok">, done: string) {
  let outcome: LockoutError | "ok";
  try {
    const session = await fullSession();
    const person = session === undefined ? undefined : personOf(session);
    outcome = person === undefined ? "refused" : await run(person);
  } catch (error) {
    logEvent("settings.lockout-unavailable", error);
    outcome = "unavailable";
  }
  return back("lockout", outcome === "ok" ? done : outcome);
}

/** The owner changes the thresholds of the lock. */
export async function changeThresholdsAction(form: FormData): Promise<void> {
  const values = readLockoutForm(form);
  if (values === undefined) return back("lockout", "bounds");
  await asOwner(async (person) => {
    const result = await changeThresholdsAsOwner(person, values);
    return result.ok ? "ok" : result.reason;
  }, "saved");
}

/** The owner unlocks an account. */
export async function unlockAction(form: FormData): Promise<void> {
  const user = readUnlockForm(form);
  if (user === undefined) return back("lockout", "refused");
  await asOwner(
    async (person) => ((await unlockAsOwner(person, user)) ? "ok" : "refused"),
    "unlocked",
  );
}

// The team (S10).

const backToTeam = (answer: { done: TeamDone } | { error: TeamError }): never =>
  redirect(
    "done" in answer
      ? `${SETTINGS_PATH}?done=${answer.done}#team`
      : `${SETTINGS_PATH}?error=${answer.error}#team`,
  );

interface Caller {
  pool: pg.Pool;
  companyId: string;
  actor: PersonActor;
}

/** The person who sends the form, in the company of this instance. */
async function caller(): Promise<Caller> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const actor = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) {
    logEvent("team.unavailable");
    return backToTeam({ error: "unavailable" });
  }
  return { pool, companyId, actor };
}

async function attempt(work: () => Promise<unknown>): Promise<TeamError | undefined> {
  let error: TeamError | undefined;
  try {
    await work();
  } catch (caught) {
    if (caught instanceof ActionDeniedError)
      error =
        caught.reason === "disk"
          ? "disk_full"
          : caught.reason === "disk_stale"
            ? "disk_stale"
            : "denied";
    else if (caught instanceof EmailTakenError) error = "taken";
    else if (caught instanceof ActionFailedError) {
      // For example the last owner giving up the role: nothing was kept.
      logEvent("team.failed", caught);
      error = "failed";
    } else throw caught;
  }
  return error;
}

async function answer(done: TeamDone, work: () => Promise<unknown>): Promise<never> {
  const error = await attempt(work);
  return backToTeam(error === undefined ? { done } : { error });
}

export async function addRole(_previous: string | null, form: FormData) {
  const t = await requestTranslator();
  const { pool, companyId, actor } = await caller();
  const read = readRoleForm(form);
  if (!read.ok) return t(`settings.team.error.${read.error}`);
  const templates = await readRoleTemplates(pool, companyId, actor);
  if (!templates.length) return t("settings.team.error.denied");
  const bundles: Bundle[] = [];
  for (const template of templates) {
    const key = [template.resource, template.operation, ...template.fields].join(".");
    const fields = template.fields.filter((field) => form.getAll(key).includes(field));
    if (!fields.length) continue;
    const scope = form.get("scope" + key);
    if (scope !== "all" && scope !== "site" && scope !== "own")
      return t("settings.team.error.choice");
    bundles.push({ ...template, fields, scope });
  }
  if (!bundles.length) return t("settings.team.error.permissions");
  const error = await attempt(() =>
    createCustomRole(pool, companyId, actor, {
      name: read.value.name,
      required: form.has("required"),
      bundles,
    }),
  );
  if (error) return t(`settings.team.error.${error}`);
  return backToTeam({ done: "role" });
}

export async function addSite(form: FormData): Promise<void> {
  const { pool, companyId, actor } = await caller();
  const read = readSiteForm(form);
  if (!read.ok) return backToTeam({ error: read.error });
  return answer("site", () => createSite(pool, companyId, actor, read.value.name));
}

/** Saves the opening hours of a site. A refusal comes back to the form, which keeps what it has. */
export async function saveSiteHoursAction(
  _previous: SiteHoursAnswer,
  change: { site: string; mark: string; data: SiteHours },
): Promise<SiteHoursAnswer> {
  const { pool, companyId, actor } = await caller();
  try {
    await setSiteHours(pool, companyId, actor, change.site, change.mark, change.data);
  } catch (error) {
    if (error instanceof SiteHoursStaleError) return "error.changed";
    if (error instanceof SiteHoursInputError) return `error.${error.problem}`;
    if (error instanceof ActionDeniedError) return "error.denied";
    logEvent("team.failed", error);
    return "error.failed";
  }
  return backToTeam({ done: "hours" });
}

/** Changes the key of the website of a site. A new key comes back once, for the page only. */
export async function siteKeyAction(
  site: string,
  seen: string | null,
  change: SiteKeyChange,
): Promise<SiteKeyAnswer> {
  const { pool, companyId, actor } = await caller();
  let key: string | null;
  try {
    key = await changeSiteKey(pool, companyId, actor, site, seen, change);
  } catch (error) {
    if (error instanceof SiteKeyStaleError) return { error: "changed" };
    if (error instanceof ActionDeniedError) return { error: "denied" };
    logEvent("team.failed", error);
    return { error: "failed" };
  }
  revalidatePath(SETTINGS_PATH);
  return { key };
}

export async function addPerson(form: FormData): Promise<void> {
  const { pool, companyId, actor } = await caller();
  const read = readPersonForm(form);
  if (!read.ok) return backToTeam({ error: read.error });
  const { name, email, password } = read.value;
  return answer("person", () =>
    createPerson(pool, companyId, actor, { name, email }, () => hashPassword(password)),
  );
}

export async function setRoles(form: FormData): Promise<void> {
  const { pool, companyId, actor } = await caller();
  const read = readAssignmentForm(form, "role");
  if (!read.ok) return backToTeam({ error: read.error });
  const { person, ids } = read.value;
  return answer("roles", () => setPersonRoles(pool, companyId, actor, person, ids));
}

export async function setSites(form: FormData): Promise<void> {
  const { pool, companyId, actor } = await caller();
  const read = readAssignmentForm(form, "site");
  if (!read.ok) return backToTeam({ error: read.error });
  const { person, ids } = read.value;
  return answer("sites", () => setPersonSites(pool, companyId, actor, person, ids));
}

// The owner's part of the team (S11).

export async function resetSecondFactorAction(form: FormData): Promise<void> {
  const { pool, companyId, actor } = await caller();
  const read = readPersonChoice(form);
  if (!read.ok) return backToTeam({ error: read.error });
  return answer("reset", () => resetSecondFactor(pool, companyId, actor, read.value.person));
}

export async function deactivateAction(form: FormData): Promise<void> {
  const { pool, companyId, actor } = await caller();
  const read = readPersonChoice(form);
  if (!read.ok) return backToTeam({ error: read.error });
  return answer("deactivated", () => deactivatePerson(pool, companyId, actor, read.value.person));
}

export async function reactivateAction(form: FormData): Promise<void> {
  const { pool, companyId, actor } = await caller();
  const read = readPersonChoice(form);
  if (!read.ok) return backToTeam({ error: read.error });
  return answer("reactivated", () => reactivatePerson(pool, companyId, actor, read.value.person));
}

export async function setRequirementAction(form: FormData): Promise<void> {
  const { pool, companyId, actor } = await caller();
  const read = readRequirementForm(form);
  if (!read.ok) return backToTeam({ error: read.error });
  const { role, required } = read.value;
  return answer("requirement", () => setRoleSecondFactor(pool, companyId, actor, role, required));
}

// The disk cap (S13).

/** The owner authorises a larger disk cap; the database never raises it by itself. */
export async function authoriseDiskCapAction(form: FormData): Promise<void> {
  const capBytes = readDiskCapForm(form);
  if (capBytes === undefined) return back("disk", "bounds");
  let outcome: DiskError | "authorised";
  try {
    const session = await fullSession();
    const person = session === undefined ? undefined : personOf(session);
    const pool = businessPool();
    const companyId = instanceCompanyId();
    if (person === undefined) outcome = "denied";
    else if (pool === undefined || companyId === undefined) outcome = "unavailable";
    else {
      const result = await authoriseDiskCap(pool, companyId, person, capBytes);
      outcome = result.ok ? "authorised" : result.reason;
    }
  } catch (error) {
    logEvent("settings.disk-unavailable", error);
    outcome = "unavailable";
  }
  return back("disk", outcome);
}

// The statuses of the contacts (S15).

const backToStatuses = (answer: { done: StatusDone } | { error: StatusError }): never =>
  redirect(statusesAnswer(answer));

/** Why `caught` refused a form of the statuses; anything else is thrown again. */
function statusRefusal(caught: unknown): StatusError {
  if (caught instanceof ActionDeniedError) {
    if (caught.reason === "disk") return "disk_full";
    if (caught.reason === "disk_stale") return "disk_stale";
    return "denied";
  }
  if (caught instanceof ContactStatusInputError) {
    return caught.problem === "contact" ? "failed" : caught.problem;
  }
  if (caught instanceof ActionFailedError) {
    logEvent("statuses.failed", caught);
    // Admitted, then refused under the team lock: the session ended or the
    // roles changed while the call ran. Nothing was kept.
    return (caught.cause as { code?: unknown } | undefined)?.code === "42501" ? "denied" : "failed";
  }
  throw caught;
}

/**
 * Runs a change of the statuses for the person who sends the form: first who
 * sends it (a full session; 403 otherwise), then the form as `read` reads it,
 * then `work` in that person's name; then goes back to Settings.
 */
async function statusChange<T>(
  form: FormData,
  read: (form: FormData) => { ok: true; value: T } | { ok: false; error: StatusError },
  done: StatusDone,
  work: (pool: pg.Pool, companyId: string, actor: PersonActor, value: T) => Promise<unknown>,
): Promise<never> {
  const requestHeaders = await headers();
  await refuseRestricted(requestHeaders);
  const actor = await requirePerson(requestHeaders);
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) {
    logEvent("statuses.unavailable");
    return backToStatuses({ error: "unavailable" });
  }
  const values = read(form);
  if (!values.ok) return backToStatuses({ error: values.error });
  let error: StatusError | undefined;
  try {
    await work(pool, companyId, actor, values.value);
  } catch (caught) {
    error = statusRefusal(caught);
  }
  return backToStatuses(error === undefined ? { done } : { error });
}

/** The owner adds a status of the first level, or a sub-status that takes its parent's type. */
export async function createStatusAction(form: FormData): Promise<void> {
  return statusChange(form, readNewStatusForm, "created", (pool, companyId, actor, status) =>
    createContactStatus(pool, companyId, actor, status),
  );
}

/** The owner renames a status or changes its colour; its type stays. */
export async function editStatusAction(form: FormData): Promise<void> {
  return statusChange(
    form,
    readStatusEditForm,
    "changed",
    (pool, companyId, actor, { status, label, colour }) =>
      editContactStatus(pool, companyId, actor, status, { label, colour }),
  );
}

/** The owner moves a status one place up or down among its siblings. */
export async function moveStatusAction(form: FormData): Promise<void> {
  return statusChange(
    form,
    readStatusMoveForm,
    "moved",
    (pool, companyId, actor, { status, direction }) =>
      moveContactStatus(pool, companyId, actor, status, direction),
  );
}

export async function agendaOptionAction(form: FormData): Promise<void> {
  return statusChange(
    form,
    () => ({ ok: true, value: null }),
    "configured",
    async (pool, company, actor) => {
      const field = (key: string) => String(form.get(key) ?? "").trim();
      const revision = field("revision") || null;
      const statusId = field("statusId") || null;
      const code = field("code");
      try {
        await configureAgenda(
          pool,
          company,
          actor,
          form.has("restore")
            ? { restore: true, code: code || null, statusId, revision }
            : statusId
              ? { statusId, days: field("days") ? Number(field("days")) : null, revision }
              : { code, en: field("en"), it: field("it"), active: form.has("active"), revision },
        );
      } catch {
        throw new ContactStatusInputError("status");
      }
    },
  );
}
