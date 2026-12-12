// SPDX-License-Identifier: AGPL-3.0-only
// What sign-in code may write to the server log: one of our fixed event names
// and, for an error, values from fixed lists, never its message, stack or
// details. Errors from Better Auth, the database driver or Next.js can carry
// request data (an email, a cookie, a statement with its values), and even a
// field shaped like an identifier can hold such data, so a value is printed
// only when it is one we listed:
// - the error's class name, among ERROR_NAMES;
// - its code, among ERROR_CODES: Better Auth's own codes, the PostgreSQL
//   SQLSTATEs and the Node.js network codes sign-in can meet;
// - its HTTP status, an integer between 100 and 599.
// A name or code that is not listed is printed as "other".
// Better Auth's own log lines go through the same filter (betterAuthLog): only
// the level and the codes of the errors it passes are kept, never its message.
import { BASE_ERROR_CODES } from "better-auth";

/** Every event sign-in code logs. */
export const LOG_EVENTS = [
  "appearance.failed",
  "appearance.unavailable",
  "contacts.failed",
  "contacts.session-unavailable",
  "contacts.unavailable",
  "notifications.bell-unavailable",
  "notifications.failed",
  "notifications.unavailable",
  "password-reset.request-unavailable",
  "password-reset.unavailable",
  "plugin_slot.context-release-failed",
  "plugin_slot.invalid",
  "plugin_slot.unavailable",
  "plugin_slot.unknown_component",
  "plugins.failed",
  "plugins.unavailable",
  "proxy.edge-unconfigured",
  "proxy.session-unchecked",
  "settings.disk-unavailable",
  "settings.lockout-unavailable",
  "settings.password-unavailable",
  "setup.sign-in-failed",
  "setup.sign-in-unavailable",
  "sign-in-routes.unavailable",
  "sign-in.unavailable",
  "sign-out.not-configured",
  "sign-out.unavailable",
  "statuses.failed",
  "statuses.unavailable",
  "team.failed",
  "team.unavailable",
  "two-factor.not-configured",
  "two-factor.unavailable",
] as const;
export type LogEvent = (typeof LOG_EVENTS)[number];

/** Error class names printed as they are. */
export const ERROR_NAMES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "AggregateError",
  "APIError",
  "BetterAuthError",
  "BetterCallError",
  "ValidationError",
  "DatabaseError",
  "AuthConfigError",
  "EdgeConfigError",
  "ForbiddenError",
  "ActionFailedError",
  "InstallCodeRefusedError",
  "CompanySetUpError",
  "TwoFactorKeyError",
]);

/** PostgreSQL SQLSTATEs sign-in can meet: connection, access, schema, conflicts, limits. */
const SQLSTATES = [
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08P01",
  "22P02",
  "23502",
  "23503",
  "23505",
  "25P02",
  "28000",
  "28P01",
  "3D000",
  "3F000",
  "40001",
  "40P01",
  "42501",
  "42703",
  "42P01",
  "53300",
  "55P03",
  "57014",
  "57P01",
  "57P03",
];

/** Node.js network and system codes of a database that cannot be reached. */
const NODE_CODES = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
];

/** Error codes printed as they are. */
export const ERROR_CODES: ReadonlySet<string> = new Set([
  ...Object.keys(BASE_ERROR_CODES),
  ...SQLSTATES,
  ...NODE_CODES,
]);

const listed = (set: ReadonlySet<string>, value: unknown) =>
  typeof value === "string" && set.has(value) ? value : "other";

/** The approved fields of an error, as "name=... code=... status=...", or "" when none. */
export function errorCodes(error: unknown): string {
  if (error === null || typeof error !== "object") return "";
  const fields: string[] = [];
  const { name, code, status, statusCode } = error as Record<string, unknown>;
  if (name !== undefined) fields.push(`name=${listed(ERROR_NAMES, name)}`);
  if (code !== undefined) fields.push(`code=${listed(ERROR_CODES, code)}`);
  const http = typeof statusCode === "number" ? statusCode : status;
  if (typeof http === "number" && Number.isInteger(http) && http >= 100 && http <= 599) {
    fields.push(`status=${http}`);
  }
  return fields.join(" ");
}

/** Logs one of our events with the approved codes of `error`. */
export function logEvent(event: LogEvent, error?: unknown): void {
  const shown = (LOG_EVENTS as readonly string[]).includes(event) ? event : "other";
  const codes = errorCodes(error);
  console.error(codes === "" ? `weft: ${shown}` : `weft: ${shown} ${codes}`);
}

const LEVELS = new Set(["debug", "info", "warn", "error"]);

/**
 * Better Auth's logger (`logger.log`): one line per event with its level and
 * the approved codes of any error among the arguments. The message and the
 * other arguments are dropped.
 */
export function betterAuthLog(level: string, _message: string, ...args: unknown[]): void {
  const codes = args.map(errorCodes).filter((each) => each !== "");
  const shown = LEVELS.has(level) ? level : "other";
  console.error([`weft: better-auth.${shown}`, ...codes].join(" "));
}
