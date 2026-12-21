// SPDX-License-Identifier: AGPL-3.0-only
// Reading the forms of the contact statuses (slice S15) and naming a status
// in the interface. Pure checks, so they have unit tests. The checks of a
// value are those of @weft/core (statusLabel, the palette, the types), which
// the database makes again; the pages show a refused form again with the
// reason only, never with the values typed.
import {
  type ContactStatus,
  type ContactStatusColour,
  type ContactStatusDirection,
  ContactStatusInputError,
  isContactStatusColour,
  isContactStatusDirection,
  isContactStatusType,
  type NewContactStatus,
  statusHue,
  statusLabel,
} from "@weft/core";
import type { Translate } from "../i18n/translate";
import { SETTINGS_PATH } from "./access";

/** Where the statuses are managed: a section of Settings. */
export const STATUSES_ANCHOR = "statuses";

/** What a form of the statuses in Settings says when it worked. */
export const STATUS_DONE = ["created", "changed", "moved", "configured"] as const;
export type StatusDone = (typeof STATUS_DONE)[number];

/** Why a form of the statuses in Settings was refused. */
export const STATUS_ERRORS = [
  "denied",
  "status",
  "type",
  "parent",
  "label",
  "colour",
  "direction",
  "failed",
  "disk_full",
  "disk_stale",
  "unavailable",
] as const;
export type StatusError = (typeof STATUS_ERRORS)[number];

type Read<T, E extends string> = { ok: true; value: T } | { ok: false; error: E };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};

/** A uuid of the form in lowercase, or undefined. */
function uuid(form: FormData, name: string): string | undefined {
  const value = text(form, name);
  return UUID.test(value) ? value.toLowerCase() : undefined;
}

/** The address Settings answers a form of the statuses with. */
export function statusesAnswer(answer: { done: StatusDone } | { error: StatusError }): string {
  const value = "done" in answer ? answer.done : answer.error;
  return `${SETTINGS_PATH}?statuses=${value}#${STATUSES_ANCHOR}`;
}

/** The name of a status: the company's own label, or the translated name of a ready one. */
export function statusName(
  t: Translate,
  status: Pick<ContactStatus, "label" | "readyKey">,
): string {
  if (status.label !== null) return status.label;
  return status.readyKey === null ? "" : t(`contacts.status.ready.${status.readyKey}`);
}

/**
 * The statuses as the options of a choice, in their order: a sub-status after
 * its parent, marked so it reads as one.
 */
export function statusOptions(
  t: Translate,
  statuses: readonly ContactStatus[],
): { value: string; label: string }[] {
  return statuses.map((status) => ({
    value: status.id,
    label:
      status.parentId === null
        ? statusName(t, status)
        : t("contacts.status.sub", { name: statusName(t, status) }),
  }));
}

/**
 * The class of the badge of a status, by its colour. A key of the palette
 * before S24b (grey, orange), which a row may still hold while migration 0030
 * runs, is drawn in its new hue (gray, amber).
 */
export function badgeClass(colour: string): string {
  return `badge badge--${statusHue(colour) ?? "gray"}`;
}

/** The contact and the status a form of a contact's page names; or "status" or "failed". */
export function readStatusForm(
  form: FormData,
): Read<{ contact: string; status: string }, "status" | "failed"> {
  const contact = uuid(form, "contact");
  if (contact === undefined) return { ok: false, error: "failed" };
  const status = uuid(form, "status");
  if (status === undefined) return { ok: false, error: "status" };
  return { ok: true, value: { contact, status } };
}

/** The label of a form, as core and the database keep it; or "label". */
function readLabel(form: FormData): Read<string, "label"> {
  try {
    return { ok: true, value: statusLabel(text(form, "label")) };
  } catch (error) {
    if (error instanceof ContactStatusInputError) return { ok: false, error: "label" };
    throw error;
  }
}

/**
 * A new status from the form of Settings: a sub-status of the status the form
 * names as its parent, which gives it its type, or one of the first level of
 * the type the form names; with a label and a colour of the palette. Core
 * checks the parent among the company's statuses again, and the database
 * after it.
 */
export function readNewStatusForm(form: FormData): Read<NewContactStatus, StatusError> {
  const label = readLabel(form);
  if (!label.ok) return label;
  if (label.value === "") return { ok: false, error: "label" };
  const colour = text(form, "colour");
  if (!isContactStatusColour(colour)) return { ok: false, error: "colour" };
  const parent = text(form, "parent");
  if (parent !== "") {
    if (!UUID.test(parent)) return { ok: false, error: "parent" };
    return { ok: true, value: { parentId: parent.toLowerCase(), label: label.value, colour } };
  }
  const type = text(form, "type");
  if (!isContactStatusType(type)) return { ok: false, error: "type" };
  return { ok: true, value: { type, label: label.value, colour } };
}

/**
 * A change of a status from the form of Settings: its label, empty to give a
 * ready status its translated name back, and its colour.
 */
export function readStatusEditForm(
  form: FormData,
): Read<{ status: string; label: string; colour: ContactStatusColour }, StatusError> {
  const status = uuid(form, "status");
  if (status === undefined) return { ok: false, error: "status" };
  const label = readLabel(form);
  if (!label.ok) return label;
  const colour = text(form, "colour");
  if (!isContactStatusColour(colour)) return { ok: false, error: "colour" };
  return { ok: true, value: { status, label: label.value, colour } };
}

/** A move of a status one place up or down from the form of Settings. */
export function readStatusMoveForm(
  form: FormData,
): Read<{ status: string; direction: ContactStatusDirection }, StatusError> {
  const status = uuid(form, "status");
  if (status === undefined) return { ok: false, error: "status" };
  const direction = text(form, "direction");
  if (!isContactStatusDirection(direction)) return { ok: false, error: "direction" };
  return { ok: true, value: { status, direction } };
}
