// SPDX-License-Identifier: AGPL-3.0-only

/** A key as the core takes it, in small or capital letters. */
export const KEY =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}";

/**
 * Plain browser JavaScript: the second argument of `weft.propose`, a key that is a UUID and
 * whether a saved quote with other lines may open. The frame and the page around it ask the same.
 */
export const KEYED = `const keyed = (options) =>
  options !== null && typeof options === "object" && !Array.isArray(options) &&
  Object.keys(options).every((name) => name === "key" || name === "open") &&
  typeof options.key === "string" && /^${KEY}$/.test(options.key) &&
  (options.open === undefined || typeof options.open === "boolean");`;
