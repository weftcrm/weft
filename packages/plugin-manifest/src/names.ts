// SPDX-License-Identifier: MIT

/**
 * Names shared by the manifest schema and the validator.
 *
 * Action ids use the same grammar as the core (S03, `packages/core`): at least
 * two dot-separated lowercase segments, at most 120 characters. This package
 * does not import the core. A reference to a core action is that id plus
 * `@` and a version, parsed in `action-ref.ts`.
 */

/** Longest id the core's action log stores. */
export const MAX_NAME_LENGTH = 120;

/** Highest version the core's action log stores: the largest PostgreSQL integer. */
export const MAX_ACTION_VERSION = 2_147_483_647;

/** Paths one connector may name. The schema and the validator use the same limit. */
export const MAX_CONNECTOR_PATHS = 32;

/**
 * A version from 1 to `MAX_ACTION_VERSION`, with no leading zero.
 * Ten-digit values stop at 2147483647. The schema and `parseActionRef` share it.
 */
export const ACTION_VERSION_PATTERN =
  "(?:[1-9][0-9]{0,8}|1[0-9]{9}|20[0-9]{8}|21[0-3][0-9]{7}|214[0-6][0-9]{6}|2147[0-3][0-9]{5}|21474[0-7][0-9]{4}|214748[0-2][0-9]{3}|2147483[0-5][0-9]{2}|21474836[0-3][0-9]|214748364[0-7])";

/**
 * `<id>@<version>` as the schema and the validator both accept it.
 * The id is at most `MAX_NAME_LENGTH` characters, the same limit `parseActionRef` uses.
 */
export const ACTION_REF_PATTERN = `^(?=.{1,${MAX_NAME_LENGTH}}@)[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)+@${ACTION_VERSION_PATTERN}$`;

/** `sales.quote.draft`, `core.system.installed`. One segment is not enough. */
export const DOTTED_NAME = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

/**
 * A plugin id is a reverse-dns name (`com.weft.vendite`): a public suffix and
 * at least two more labels. Capability names are not plugin ids.
 */
export const PLUGIN_ID = /^(?:com|org|net|io|app|dev)(?:\.[a-z][a-z0-9-]*){2,}$/;

/**
 * One field. A `*` anywhere is rejected. A bracket names one line kind
 * (`lines[kind=bottega.shelf].ext`) and does not mean "every kind".
 */
export const FIELD_PATH =
  /^(?!.*\*)[a-z][a-z0-9_]*(?:\[kind=[a-z][a-z0-9_.]*])?(?:\.[a-z][a-z0-9_]*(?:\[kind=[a-z][a-z0-9_.]*])?)*$/;

/** The same pattern, for the JSON Schema document. */
export const FIELD_PATH_PATTERN =
  "^(?!.*\\*)[a-z][a-z0-9_]*(?:\\[kind=[a-z][a-z0-9_.]*\\])?(?:\\.[a-z][a-z0-9_]*(?:\\[kind=[a-z][a-z0-9_.]*\\])?)*$";

/** `sales.quotes`, not `com.weft.vendite`. */
export const CAPABILITY_NAME =
  /^(?!com\.|org\.|net\.|io\.|app\.|dev\.)[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

export const CAPABILITY_PATTERN =
  "^(?!com\\.|org\\.|net\\.|io\\.|app\\.|dev\\.)[a-z][a-z0-9_]*(?:\\.[a-z][a-z0-9_]*)+$";

/** Plugin version: major.minor.patch, nothing else. */
export const SEMVER = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;

const NUM = "(0|[1-9][0-9]{0,8})";
const PARTIAL = `${NUM}(?:\\.${NUM}(?:\\.${NUM})?)?`;
const FULL = `${NUM}\\.${NUM}\\.${NUM}`;
const COMPARATOR = `(?:>=|<=|>|<|=)${FULL}`;

/** `^1`, `1.0.0`, or two comparators such as `>=1.2.0 <2.0.0`. No `*`. */
export const VERSION_RANGE_PATTERN = `^(?:\\^?${PARTIAL}|${COMPARATOR} ${COMPARATOR})$`;

/** A file inside the plugin package. `..` and `*` cannot appear. */
export const RELATIVE_FILE = /^\.\/(?:[a-z0-9][a-z0-9._-]*)(?:\/(?:[a-z0-9][a-z0-9._-]*))*$/;

export const PUBLISHER = /^[a-z][a-z0-9-]{0,62}$/;
export const SIMPLE_ID = /^[a-z][a-z0-9_]{0,62}$/;

export const MANIFEST_OPS = ["read", "create", "update", "delete"] as const;
export type ManifestOp = (typeof MANIFEST_OPS)[number];

export const RISKS = [
  "read",
  "internal_write",
  "customer_message",
  "delete",
  "pricing",
  "money",
] as const;
export type Risk = (typeof RISKS)[number];

/**
 * Effect services from the design (§F.2). Each name is one service.
 * `payments.*` is not accepted: a `*` would admit effects the card does not name.
 */
export const EFFECTS = [
  "records.read",
  "records.write",
  "records.delete",
  "messaging.send",
  "sales.price.set",
  "payments.charge",
  "payments.refund",
  "external.unknown",
] as const;
export type EffectName = (typeof EFFECTS)[number];

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type HttpMethod = (typeof METHODS)[number];

const HTTPS = /^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?(?:\/[a-z0-9._~/-]*)?$/;

export function isDottedName(value: string): boolean {
  return value.length <= MAX_NAME_LENGTH && DOTTED_NAME.test(value);
}

export function isPluginId(value: string): boolean {
  return value.length <= MAX_NAME_LENGTH && PLUGIN_ID.test(value);
}

/** A capability name. A plugin id (`com.weft.vendite`) is not one. */
export function isCapabilityName(value: string): boolean {
  return value.length <= MAX_NAME_LENGTH && CAPABILITY_NAME.test(value) && !PLUGIN_ID.test(value);
}

export function isFieldPath(value: string): boolean {
  return value.length <= MAX_NAME_LENGTH && FIELD_PATH.test(value);
}

/** Version a plugin provides: `1`, `1.0` or `1.0.0`. Not a range, not `*`. */
export function isProvidedVersion(value: string): boolean {
  return new RegExp(`^${PARTIAL}$`).test(value);
}

/**
 * Version a plugin requires, or the Weft engine range.
 * `^1`, `1.0.0`, or two comparators such as `>=1.2.0 <2.0.0`. `*` is rejected.
 */
export function isVersionRange(value: string): boolean {
  return value.length <= 80 && new RegExp(VERSION_RANGE_PATTERN).test(value);
}

export function isRelativeFile(value: string): boolean {
  const bare = value.endsWith("/") ? value.slice(0, -1) : value;
  return bare.length <= MAX_NAME_LENGTH && RELATIVE_FILE.test(bare);
}

/** Five cron fields of a number or `*`, as in `0 16 * * *`. The star is the schedule, not a field grant. */
export function isSchedule(value: string): boolean {
  const fields = value.split(" ");
  if (fields.length !== 5) return false;
  return fields.every((field) => field === "*" || /^[0-9]{1,2}$/.test(field));
}

export function isTimeZone(value: string): boolean {
  return value === "site" || /^[A-Za-z]+(?:\/[A-Za-z_]+)+$/.test(value);
}

export function isConnectorUrl(value: string): boolean {
  if (value === "configured-at-install") return true;
  if (value.length > 300 || value.includes("*") || value.includes("..") || value.includes("@")) {
    return false;
  }
  return HTTPS.test(value);
}

export function includes<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && list.some((item) => item === value);
}
