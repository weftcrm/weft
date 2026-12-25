// SPDX-License-Identifier: AGPL-3.0-only
// Reading the setup, sign-in and settings forms. Pure checks, so they have unit tests; the
// pages show a refused form again with the reason, never with the values typed.
import {
  checkLockoutSettings,
  type LockoutSettings,
  normalizeEmail,
  normalizeInstallCode,
  normalizeResetToken,
} from "@weft/core";
import { z } from "zod";
import { PASSWORD_LENGTH } from "./password";

export const SETUP_ERRORS = [
  "code",
  "name",
  "email",
  "password",
  "confirm",
  "unavailable",
] as const;
export type SetupError = (typeof SETUP_ERRORS)[number];

export const SIGN_IN_ERRORS = ["credentials", "unavailable"] as const;
export type SignInError = (typeof SIGN_IN_ERRORS)[number];

// No "unavailable": a request that could not be queued gets the same answer as
// one that was, so the page tells nothing about the address (S08).
export const FORGOT_PASSWORD_ERRORS = ["email"] as const;
export type ForgotPasswordError = (typeof FORGOT_PASSWORD_ERRORS)[number];

export const RESET_PASSWORD_ERRORS = ["link", "password", "confirm", "unavailable"] as const;
export type ResetPasswordError = (typeof RESET_PASSWORD_ERRORS)[number];

// The change of password in Settings (S09).
export const CHANGE_PASSWORD_ERRORS = [
  "current",
  "password",
  "confirm",
  "locked",
  "stale",
  "refused",
  "unavailable",
] as const;
export type ChangePasswordError = (typeof CHANGE_PASSWORD_ERRORS)[number];

// The owner's part of Settings: the thresholds of the lock and the unlock (S09).
export const LOCKOUT_ERRORS = ["bounds", "refused", "unavailable"] as const;
export type LockoutError = (typeof LOCKOUT_ERRORS)[number];

// The owner's part of Settings: the disk cap of the instance (S13).
export const DISK_ERRORS = [
  "bounds",
  "denied",
  "not_larger",
  "no_room",
  "no_measurement",
  "unavailable",
] as const;
export type DiskError = (typeof DISK_ERRORS)[number];

/** The largest cap the form takes, in GB (1 GB = 1 000 000 000 bytes). */
export const DISK_CAP_FORM_MAX_GB = 1000;

/** A known error key from a query value, or undefined. */
export function errorKey<K extends string>(known: readonly K[], value: unknown): K | undefined {
  return typeof value === "string" && (known as readonly string[]).includes(value)
    ? (value as K)
    : undefined;
}

export interface SetupForm {
  code: string;
  name: string;
  email: string;
  password: string;
}

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};

/**
 * An address Better Auth accepts at sign-in: the same rule, from the same
 * library and version (zod's z.email(), which better-auth 1.7.31 applies in
 * signInEmail), plus the 254-character limit of an address. The setup page
 * checks it before spending the install code, so it never creates an owner who
 * could not sign in.
 */
const EMAIL = z.email();

export function isEmail(value: string): boolean {
  return value.length <= 254 && EMAIL.safeParse(value).success;
}

/**
 * Whether a password has an accepted length. Length is String.length, that is,
 * UTF-16 code units, as Better Auth counts it: "é" counts 1, an emoji outside
 * the Basic Multilingual Plane counts 2.
 */
export function isPasswordLength(password: string): boolean {
  return password.length >= PASSWORD_LENGTH.min && password.length <= PASSWORD_LENGTH.max;
}

/** The setup form, checked; or the first problem, in the order of the form. */
export function readSetupForm(
  form: FormData,
): { ok: true; value: SetupForm } | { ok: false; error: SetupError } {
  const code = text(form, "code");
  const name = text(form, "name").trim();
  const email = normalizeEmail(text(form, "email"));
  const password = text(form, "password");
  if (normalizeInstallCode(code) === undefined) return { ok: false, error: "code" };
  if (name === "" || name.length > 200) return { ok: false, error: "name" };
  if (!isEmail(email)) return { ok: false, error: "email" };
  if (!isPasswordLength(password)) return { ok: false, error: "password" };
  if (text(form, "confirm") !== password) return { ok: false, error: "confirm" };
  return { ok: true, value: { code, name, email, password } };
}

/** The sign-in form: email and password, or nothing usable. */
export function readSignInForm(form: FormData): { email: string; password: string } | undefined {
  const email = normalizeEmail(text(form, "email"));
  const password = text(form, "password");
  if (!isEmail(email) || password === "" || password.length > PASSWORD_LENGTH.max) {
    return undefined;
  }
  return { email, password };
}

/** What a form of the team settings says when it worked. */
export const TEAM_DONE = [
  "role",
  "site",
  "hours",
  "person",
  "roles",
  "sites",
  "reset",
  "deactivated",
  "reactivated",
  "requirement",
] as const;
export type TeamDone = (typeof TEAM_DONE)[number];

/** Why a form of the team settings was refused. */
export const TEAM_ERRORS = [
  "permissions",
  "roleName",
  "denied",
  "name",
  "email",
  "taken",
  "password",
  "confirm",
  "choice",
  "failed",
  "disk_full",
  "disk_stale",
  "unavailable",
] as const;
export type TeamError = (typeof TEAM_ERRORS)[number];

type Read<T> = { ok: true; value: T } | { ok: false; error: TeamError };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readRoleForm(form: FormData): Read<{ name: string }> {
  const name = text(form, "name").trim();
  return name && name.length <= 200
    ? { ok: true, value: { name } }
    : { ok: false, error: "roleName" };
}

/** The name of a new site. */
export function readSiteForm(form: FormData): Read<{ name: string }> {
  const name = text(form, "name").trim();
  if (name === "" || name.length > 200) return { ok: false, error: "name" };
  return { ok: true, value: { name } };
}

/** A new person, with the first password they sign in with; or the first problem. */
export function readPersonForm(
  form: FormData,
): Read<{ name: string; email: string; password: string }> {
  const name = text(form, "name").trim();
  const email = normalizeEmail(text(form, "email"));
  const password = text(form, "password");
  if (name === "" || name.length > 200) return { ok: false, error: "name" };
  if (!isEmail(email)) return { ok: false, error: "email" };
  if (!isPasswordLength(password)) return { ok: false, error: "password" };
  if (text(form, "confirm") !== password) return { ok: false, error: "confirm" };
  return { ok: true, value: { name, email, password } };
}

/**
 * The roles or the sites of one person: the person, and every checked id under
 * `field` ("role" or "site"). None checked is a choice too: it takes them all away.
 */
export function readAssignmentForm(
  form: FormData,
  field: "role" | "site",
): Read<{ person: string; ids: string[] }> {
  const person = text(form, "person");
  const ids = form.getAll(field);
  if (!UUID.test(person)) return { ok: false, error: "choice" };
  if (ids.length > 100) return { ok: false, error: "choice" };
  const chosen: string[] = [];
  for (const id of ids) {
    if (typeof id !== "string" || !UUID.test(id)) return { ok: false, error: "choice" };
    chosen.push(id.toLowerCase());
  }
  return { ok: true, value: { person: person.toLowerCase(), ids: chosen } };
}

/** The person an owner's button of the team names (S11): a reset, a deactivation. */
export function readPersonChoice(form: FormData): Read<{ person: string }> {
  const person = text(form, "person");
  if (!UUID.test(person)) return { ok: false, error: "choice" };
  return { ok: true, value: { person: person.toLowerCase() } };
}

/** Whether a role requires the second factor (S11): the role, and "on" or "off". */
export function readRequirementForm(form: FormData): Read<{ role: string; required: boolean }> {
  const role = text(form, "role");
  const required = text(form, "required");
  if (!UUID.test(role) || (required !== "on" && required !== "off")) {
    return { ok: false, error: "choice" };
  }
  return { ok: true, value: { role: role.toLowerCase(), required: required === "on" } };
}

/** The address of the form that asks for a reset link, or undefined. */
export function readForgotPasswordForm(form: FormData): string | undefined {
  const email = normalizeEmail(text(form, "email"));
  return isEmail(email) ? email : undefined;
}

/**
 * The form of the reset page: the token of the link (which the page sends
 * from memory, never from the address bar), the new password and its repeat;
 * or the first problem.
 */
export function readResetPasswordForm(
  form: FormData,
):
  | { ok: true; value: { token: string; password: string } }
  | { ok: false; error: ResetPasswordError } {
  const token = normalizeResetToken(text(form, "token"));
  const password = text(form, "password");
  if (token === undefined) return { ok: false, error: "link" };
  if (!isPasswordLength(password)) return { ok: false, error: "password" };
  if (text(form, "confirm") !== password) return { ok: false, error: "confirm" };
  return { ok: true, value: { token, password } };
}

/**
 * The form that changes the password in Settings: the current password, the
 * new one and its repeat; or the first problem. The current one is only read
 * here: the core checks it, and counts a wrong one towards the lock.
 */
export function readChangePasswordForm(
  form: FormData,
):
  | { ok: true; value: { current: string; password: string } }
  | { ok: false; error: ChangePasswordError } {
  const current = text(form, "current");
  const password = text(form, "password");
  if (current === "" || current.length > PASSWORD_LENGTH.max)
    return { ok: false, error: "current" };
  if (!isPasswordLength(password)) return { ok: false, error: "password" };
  if (text(form, "confirm") !== password) return { ok: false, error: "confirm" };
  return { ok: true, value: { current, password } };
}

/** A whole number written in decimal digits only, or undefined. */
function wholeNumber(value: string): number | undefined {
  return /^[0-9]{1,4}$/.test(value) ? Number(value) : undefined;
}

/** The thresholds of the lock from the owner's form, within their bounds, or undefined. */
export function readLockoutForm(form: FormData): LockoutSettings | undefined {
  return checkLockoutSettings({
    maxFailures: wholeNumber(text(form, "maxFailures")),
    windowMinutes: wholeNumber(text(form, "windowMinutes")),
    lockMinutes: wholeNumber(text(form, "lockMinutes")),
  });
}

/** The account the owner's unlock button names, or undefined. */
export function readUnlockForm(form: FormData): string | undefined {
  const user = text(form, "user").toLowerCase();
  return UUID.test(user) ? user : undefined;
}

/** The cap the owner authorises, from a whole number of GB, in bytes; or undefined. */
export function readDiskCapForm(form: FormData): number | undefined {
  const gb = wholeNumber(text(form, "capGb"));
  return gb === undefined || gb < 1 || gb > DISK_CAP_FORM_MAX_GB ? undefined : gb * 1_000_000_000;
}
