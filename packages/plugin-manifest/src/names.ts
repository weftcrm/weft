// SPDX-License-Identifier: MIT

/**
 * Names shared by the manifest schema and the validator.
 *
 * Action ids use the same grammar as the core (S03, `packages/core`): at least
 * two dot-separated lowercase segments, at most 120 characters. This package
 * does not import the core. A reference to a core action is that id plus
 * `@` and a version, parsed in `action-ref.ts`.
 */

/**
 * Largest manifest, in bytes of UTF-8. Every check in the code reads this constant.
 * The database has its own copy, `weft.plugin_card_bytes()`, and a test compares them.
 */
export const MAX_MANIFEST_BYTES = 128 * 1024;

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
export const PLUGIN_ID = /^[a-z]{2,63}(?:\.[a-z](?:[a-z0-9]|-(?=[a-z0-9])){0,62}){2,}$/;

/**
 * One field. A `*` anywhere is rejected. A bracket names one line kind
 * (`lines[kind=bottega.shelf].ext`) and does not mean "every kind".
 */
const LINE_KIND = DOTTED_NAME.source.slice(1, -1);
const FIELD_SEGMENT = `[a-z][a-z0-9_]*(?:\\[kind=${LINE_KIND}\\])?`;
export const FIELD_PATH = new RegExp(`^${FIELD_SEGMENT}(?:\\.${FIELD_SEGMENT})*$`);

/** The same pattern, for the JSON Schema document. */
export const FIELD_PATH_PATTERN = FIELD_PATH.source;

/** Named capabilities reserved by the plan. */
export const CAPABILITIES = Object.freeze([
  "sales.products",
  "sales.deals",
  "sales.quotes",
  "sales.orders",
  "tax.regime",
  "conversations.channel",
] as const);
export type CapabilityName = (typeof CAPABILITIES)[number];
export const CAPABILITY_PATTERN = `^(?:${CAPABILITIES.map((name) => name.replaceAll(".", "\\.")).join("|")})(?![\\s\\S])`;

const NUM = "(0|[1-9][0-9]{0,8})";
const PARTIAL = `${NUM}(?:\\.${NUM}(?:\\.${NUM})?)?`;
const FULL = `${NUM}\\.${NUM}\\.${NUM}`;
const LOWER_BOUND = `>=?${FULL}`;
const UPPER_BOUND = `<=?${FULL}`;

/** Plugin version: major.minor.patch, nothing else. */
export const SEMVER_PATTERN = `^${FULL}$`;
export const PROVIDED_VERSION_PATTERN = `^${PARTIAL}$`;

/** `^1`, `1.0.0`, or two comparators such as `>=1.2.0 <2.0.0`. No `*`. */
export const VERSION_RANGE_PATTERN = `^(?:\\^?${PARTIAL}|${LOWER_BOUND} ${UPPER_BOUND})$`;

export const MANIFEST_OPS = ["read", "create", "update", "delete", "link"] as const;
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

/**
 * Minimum risk category by service, ordered by RISKS. The label is a lower
 * bound. A confirmation must also use the action's complete effect list.
 */
export const EFFECT_RISK: Readonly<Record<EffectName, Risk>> = {
  "records.read": "read",
  "records.write": "internal_write",
  "records.delete": "delete",
  "messaging.send": "customer_message",
  "sales.price.set": "pricing",
  "payments.charge": "money",
  "payments.refund": "money",
  "external.unknown": "money",
};

export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type HttpMethod = (typeof METHODS)[number];

export function isDottedName(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_NAME_LENGTH && DOTTED_NAME.test(value);
}

export function isPluginId(value: string): boolean {
  return value.length <= MAX_NAME_LENGTH && PLUGIN_ID.test(value);
}

export function isCapabilityName(value: unknown): value is CapabilityName {
  return includes(CAPABILITIES, value);
}

export function isFieldPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_NAME_LENGTH && FIELD_PATH.test(value);
}

export function includes<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === "string" && list.some((item) => item === value);
}
